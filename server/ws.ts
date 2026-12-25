import type http from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { db } from "./db.js";
import { getSessionFromRequest } from "./auth.js";

interface RoomClient {
  ws: WebSocket;
  userId: string;
  username: string;
  inVoice: boolean;
  muted: boolean;
  isAlive: boolean;
}

const rooms = new Map<string, Set<RoomClient>>();

const EPHEMERAL_TYPES = new Set([
  "cursor",
  "rtc_offer",
  "rtc_answer",
  "rtc_ice",
  "voice_state",
  "typing",
  "notes_presence",
]);

const PERSISTENT_TYPES = new Set([
  "chat",
  "sticker",
  "image",
  "chat_action",
  "crdt_update",
  "doc_share",
]);

function broadcastPresence(roomId: string): void {
  const clients = rooms.get(roomId);
  if (!clients) return;
  const peers = Array.from(clients).map((c) => ({
    userId: c.userId,
    username: c.username,
    inVoice: c.inVoice,
    muted: c.muted,
  }));
  const payload = JSON.stringify({ type: "room_peers", roomId, peers });
  for (const c of clients) {
    if (c.ws.readyState === WebSocket.OPEN) {
      c.ws.send(payload);
    }
  }
}

export function notifyRoomKeyRotated(roomId: string, kickedUserId?: string): void {
  const clients = rooms.get(roomId);
  if (!clients) return;
  for (const c of clients) {
    if (c.ws.readyState !== WebSocket.OPEN) continue;
    if (kickedUserId && c.userId === kickedUserId) {
      c.ws.send(JSON.stringify({ type: "kicked", roomId }));
      c.ws.close(4003, "Removed from room");
    } else {
      c.ws.send(JSON.stringify({ type: "key_rotated", roomId }));
    }
  }
}

export function disconnectUserFromRoom(roomId: string, userId: string): void {
  const clients = rooms.get(roomId);
  if (!clients) return;
  for (const c of clients) {
    if (c.userId === userId && c.ws.readyState === WebSocket.OPEN) {
      c.ws.close(4003, "Left room");
    }
  }
}

export function notifyRoomDeleted(roomId: string): void {
  const clients = rooms.get(roomId);
  if (!clients) return;
  for (const c of clients) {
    if (c.ws.readyState === WebSocket.OPEN) {
      c.ws.send(JSON.stringify({ type: "room_deleted", roomId }));
      c.ws.close(4004, "Room deleted");
    }
  }
  rooms.delete(roomId);
}

export function setupWebSocketServer(server: http.Server): WebSocketServer {
  const wss = new WebSocketServer({
    server,
    path: "/ws",
    maxPayload: 2 * 1024 * 1024, // 2 MB max por mensaje WS
  });

  // Heartbeat para detectar conexiones muertas
  const heartbeat = setInterval(() => {
    for (const [roomId, set] of rooms.entries()) {
      for (const client of set) {
        if (!client.isAlive) {
          client.ws.terminate();
          set.delete(client);
          continue;
        }
        client.isAlive = false;
        client.ws.ping();
      }
      if (set.size === 0) {
        rooms.delete(roomId);
      }
    }
  }, 25_000);

  wss.on("close", () => clearInterval(heartbeat));

  wss.on("connection", (ws, req) => {
    let session;
    try {
      session = getSessionFromRequest(req);
    } catch {
      ws.close(4001, "Unauthorized");
      return;
    }
    if (!session) {
      ws.close(4001, "Unauthorized");
      return;
    }

    const url = new URL(req.url || "/ws", `http://${req.headers.host || "localhost"}`);
    const roomId = url.searchParams.get("roomId");
    if (!roomId) {
      ws.close(4000, "Missing roomId");
      return;
    }

    const membership = db
      .prepare("SELECT key_epoch FROM room_members WHERE room_id = ? AND user_id = ?")
      .get(roomId, session.userId) as { key_epoch: number } | undefined;
    if (!membership) {
      ws.close(4003, "Forbidden");
      return;
    }

    if (!rooms.has(roomId)) {
      rooms.set(roomId, new Set());
    }

    const client: RoomClient = {
      ws,
      userId: session.userId,
      username: session.username,
      inVoice: false,
      muted: false,
      isAlive: true,
    };

    ws.on("pong", () => {
      client.isAlive = true;
    });

    rooms.get(roomId)!.add(client);
    broadcastPresence(roomId);

    ws.on("message", (raw) => {
      let msg: Record<string, any>;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (!msg || typeof msg.type !== "string") return;

      if (msg.type === "ping") {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "pong" }));
        }
        return;
      }

      // Revalidar membresía activa antes de procesar eventos efímeros o persistentes
      const activeMembership = db
        .prepare("SELECT key_epoch FROM room_members WHERE room_id = ? AND user_id = ?")
        .get(roomId, session.userId) as { key_epoch: number } | undefined;
      if (!activeMembership) {
        ws.close(4003, "Forbidden");
        return;
      }

      // 1. Eventos efímeros (puntero láser, señalización WebRTC, estado de voz, typing, presencia de notas)
      if (EPHEMERAL_TYPES.has(msg.type)) {
        if (msg.type === "voice_state") {
          client.inVoice = Boolean(msg.inVoice);
          client.muted = Boolean(msg.muted);
          broadcastPresence(roomId);
          return;
        }

        for (const peer of rooms.get(roomId) || []) {
          if (peer.ws === ws || peer.ws.readyState !== WebSocket.OPEN) continue;
          if (msg.targetUserId && peer.userId !== msg.targetUserId) continue;
          peer.ws.send(
            JSON.stringify({
              ...msg,
              fromUserId: session.userId,
              fromUsername: session.username,
            })
          );
        }
        return;
      }

      // 2. Eventos persistentes cifrados
      if (PERSISTENT_TYPES.has(msg.type)) {
        if (!Array.isArray(msg.iv) || !Array.isArray(msg.ciphertext)) return;

        const keyEpoch = Number(msg.keyEpoch || activeMembership.key_epoch || 1);

        const now = Date.now();
        const info = db
          .prepare(
            `INSERT INTO events (room_id, sender_id, event_type, key_epoch, iv, ciphertext, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            roomId,
            session.userId,
            msg.type,
            keyEpoch,
            Buffer.from(msg.iv),
            Buffer.from(msg.ciphertext),
            now
          );

        const outbound = JSON.stringify({
          ...msg,
          id: Number(info.lastInsertRowid),
          keyEpoch,
          senderId: session.userId,
          senderUsername: session.username,
          createdAt: now,
        });

        for (const peer of rooms.get(roomId) || []) {
          if (peer.ws !== ws && peer.ws.readyState === WebSocket.OPEN) {
            peer.ws.send(outbound);
          }
        }
      }
    });

    ws.on("close", () => {
      const set = rooms.get(roomId);
      if (!set) return;
      set.delete(client);
      if (set.size === 0) {
        rooms.delete(roomId);
      } else {
        broadcastPresence(roomId);
      }
    });
  });

  return wss;
}
