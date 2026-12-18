import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type http from "node:http";
import { db, BLOB_DIR, VIDEO_DIR } from "./db.js";
import {
  clearSessionCookie,
  createSessionToken,
  getSessionFromRequest,
  hashPassword,
  setSessionCookie,
  verifyPassword,
} from "./auth.js";
import { notifyRoomDeleted, notifyRoomKeyRotated } from "./ws.js";
import { executeInPodman, isSupportedLanguage } from "./executor.js";

const MAX_BLOB_BYTES = 50 * 1024 * 1024; // 50 MB
const MAX_VIDEO_BYTES = 250 * 1024 * 1024; // 250 MB
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

async function readJsonBody<T = Record<string, any>>(req: http.IncomingMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > 4 * 1024 * 1024) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? (JSON.parse(raw) as T) : ({} as T));
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

export async function handleApiRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<boolean> {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const pathname = url.pathname;
  const method = req.method || "GET";

  if (!pathname.startsWith("/api/")) return false;

  try {
    // ── Blobs cifrados (PDFs, Markdown, imágenes, stickers, avatares) ──
    if (method === "POST" && pathname === "/api/blobs") {
      const session = getSessionFromRequest(req);
      if (!session) {
        sendJson(res, 401, { error: "Unauthorized" });
        return true;
      }

      const blobId = crypto.randomUUID();
      const targetPath = path.join(BLOB_DIR, blobId);
      const out = fs.createWriteStream(targetPath);
      let size = 0;
      let aborted = false;

      req.on("data", (chunk: Buffer) => {
        if (aborted) return;
        size += chunk.length;
        if (size > MAX_BLOB_BYTES) {
          aborted = true;
          out.destroy();
          fs.rmSync(targetPath, { force: true });
          if (!res.headersSent) {
            res.writeHead(413, { "Content-Type": "text/plain" }).end("Blob too large");
          }
          req.destroy();
        }
      });

      req.pipe(out);
      out.on("finish", () => {
        if (!aborted && !res.headersSent) {
          sendJson(res, 201, { blobId, size });
        }
      });
      out.on("error", () => {
        fs.rmSync(targetPath, { force: true });
        if (!res.headersSent) sendJson(res, 500, { error: "Upload failed" });
      });
      return true;
    }

    if (method === "GET" && pathname.startsWith("/api/blobs/")) {
      const session = getSessionFromRequest(req);
      if (!session) {
        sendJson(res, 401, { error: "Unauthorized" });
        return true;
      }
      const id = path.basename(pathname.slice("/api/blobs/".length));
      if (!UUID_RE.test(id)) {
        sendJson(res, 400, { error: "Invalid blob ID" });
        return true;
      }
      const filePath = path.join(BLOB_DIR, id);
      if (!fs.existsSync(filePath)) {
        sendJson(res, 404, { error: "Blob not found" });
        return true;
      }
      const stat = fs.statSync(filePath);
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(stat.size),
        "Cache-Control": "private, max-age=31536000, immutable",
      });
      fs.createReadStream(filePath).pipe(res);
      return true;
    }

    if (method === "DELETE" && pathname.startsWith("/api/videos/")) {
      const session = getSessionFromRequest(req);
      if (!session) {
        sendJson(res, 401, { error: "Unauthorized" });
        return true;
      }
      const id = path.basename(pathname.slice("/api/videos/".length));
      if (!UUID_RE.test(id)) {
        sendJson(res, 400, { error: "Invalid video ID" });
        return true;
      }
      const filePath = path.join(VIDEO_DIR, id);
      fs.rmSync(filePath, { force: true });
      sendJson(res, 200, { ok: true });
      return true;
    }

    // Videos cifrados persistentes en VIDEO_DIR
    if (method === "POST" && pathname === "/api/videos") {
      const session = getSessionFromRequest(req);
      if (!session) {
        sendJson(res, 401, { error: "Unauthorized" });
        return true;
      }

      const videoId = crypto.randomUUID();
      const targetPath = path.join(VIDEO_DIR, videoId);
      const out = fs.createWriteStream(targetPath);
      let size = 0;
      let aborted = false;

      req.on("data", (chunk: Buffer) => {
        if (aborted) return;
        size += chunk.length;
        if (size > MAX_VIDEO_BYTES) {
          aborted = true;
          req.unpipe(out);
          out.destroy();
          fs.rmSync(targetPath, { force: true });
          if (!res.headersSent) {
            res.writeHead(413, { "Content-Type": "text/plain" }).end("Video too large");
          }
          req.destroy();
        }
      });

      req.pipe(out);
      out.on("finish", () => {
        if (!aborted && !res.headersSent) {
          sendJson(res, 201, { videoId, size });
        }
      });
      out.on("error", () => {
        fs.rmSync(targetPath, { force: true });
        if (!res.headersSent) sendJson(res, 500, { error: "Upload failed" });
      });
      return true;
    }

    if (method === "GET" && pathname.startsWith("/api/videos/")) {
      const session = getSessionFromRequest(req);
      if (!session) {
        sendJson(res, 401, { error: "Unauthorized" });
        return true;
      }
      const id = path.basename(pathname.slice("/api/videos/".length));
      if (!UUID_RE.test(id)) {
        sendJson(res, 400, { error: "Invalid video ID" });
        return true;
      }
      const filePath = path.join(VIDEO_DIR, id);
      if (!fs.existsSync(filePath)) {
        sendJson(res, 404, { error: "Video not found" });
        return true;
      }
      const stat = fs.statSync(filePath);
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(stat.size),
        "Cache-Control": "private, max-age=31536000, immutable",
      });
      fs.createReadStream(filePath).pipe(res);
      return true;
    }

    if (method === "DELETE" && pathname.startsWith("/api/videos/")) {
      const session = getSessionFromRequest(req);
      if (!session) {
        sendJson(res, 401, { error: "Unauthorized" });
        return true;
      }
      const id = path.basename(pathname.slice("/api/videos/".length));
      if (!UUID_RE.test(id)) {
        sendJson(res, 400, { error: "Invalid video ID" });
        return true;
      }
      const filePath = path.join(VIDEO_DIR, id);
      fs.rmSync(filePath, { force: true });
      sendJson(res, 200, { ok: true });
      return true;
    }

    // ── Autenticación ──
    if (method === "POST" && pathname === "/api/auth/register") {
      const body = await readJsonBody<{
        username?: string;
        password?: string;
        publicKeyJwk?: string;
      }>(req);

      const username = body.username?.trim();
      const password = body.password;
      const publicKeyJwk = body.publicKeyJwk;

      if (!username || username.length < 2 || username.length > 32) {
        sendJson(res, 400, { error: "El usuario debe tener entre 2 y 32 caracteres." });
        return true;
      }
      if (!password || password.length < 8) {
        sendJson(res, 400, { error: "La contraseña debe tener al menos 8 caracteres." });
        return true;
      }
      if (!publicKeyJwk) {
        sendJson(res, 400, { error: "Falta la llave pública ECDH." });
        return true;
      }

      const existing = db.prepare("SELECT id FROM users WHERE username = ?").get(username);
      if (existing) {
        sendJson(res, 409, { error: "Ese nombre de usuario ya existe." });
        return true;
      }

      const userId = crypto.randomUUID();
      const passwordHash = hashPassword(password);
      const createdAt = Date.now();

      db.prepare(
        `INSERT INTO users (id, username, password_hash, public_key_jwk, created_at)
         VALUES (?, ?, ?, ?, ?)`
      ).run(userId, username, passwordHash, publicKeyJwk, createdAt);

      const token = createSessionToken(userId, username);
      setSessionCookie(req, res, token);
      sendJson(res, 201, {
        user: { id: userId, username, publicKeyJwk, avatarBlobId: null, createdAt },
      });
      return true;
    }

    if (method === "POST" && pathname === "/api/auth/login") {
      const body = await readJsonBody<{
        username?: string;
        password?: string;
      }>(req);

      const username = body.username?.trim();
      const password = body.password || "";
      if (!username || !password) {
        sendJson(res, 400, { error: "Usuario y contraseña requeridos." });
        return true;
      }

      const user = db
        .prepare(
          "SELECT id, username, password_hash, avatar_blob_id, public_key_jwk, created_at FROM users WHERE username = ?"
        )
        .get(username) as
        | {
            id: string;
            username: string;
            password_hash: string;
            avatar_blob_id: string | null;
            public_key_jwk: string;
            created_at: number;
          }
        | undefined;

      if (!user || !verifyPassword(password, user.password_hash)) {
        sendJson(res, 401, { error: "Credenciales inválidas." });
        return true;
      }

      const token = createSessionToken(user.id, user.username);
      setSessionCookie(req, res, token);
      sendJson(res, 200, {
        user: {
          id: user.id,
          username: user.username,
          avatarBlobId: user.avatar_blob_id,
          publicKeyJwk: user.public_key_jwk,
          createdAt: user.created_at,
        },
      });
      return true;
    }

    if (method === "POST" && pathname === "/api/auth/logout") {
      clearSessionCookie(req, res);
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (method === "GET" && pathname === "/api/auth/me") {
      const session = getSessionFromRequest(req);
      if (!session) {
        sendJson(res, 401, { error: "Unauthorized" });
        return true;
      }
      const user = db
        .prepare(
          "SELECT id, username, avatar_blob_id, public_key_jwk, created_at FROM users WHERE id = ?"
        )
        .get(session.userId) as
        | {
            id: string;
            username: string;
            avatar_blob_id: string | null;
            public_key_jwk: string;
            created_at: number;
          }
        | undefined;
      if (!user) {
        clearSessionCookie(req, res);
        sendJson(res, 401, { error: "Unauthorized" });
        return true;
      }
      sendJson(res, 200, {
        user: {
          id: user.id,
          username: user.username,
          avatarBlobId: user.avatar_blob_id,
          publicKeyJwk: user.public_key_jwk,
          createdAt: user.created_at,
        },
      });
      return true;
    }

    // Rutas protegidas
    const session = getSessionFromRequest(req);
    if (!session) {
      sendJson(res, 401, { error: "Unauthorized" });
      return true;
    }

    // ── Perfil: cambiar contraseña / avatar ──
    if (method === "PATCH" && pathname === "/api/auth/password") {
      const body = await readJsonBody<{ currentPassword?: string; newPassword?: string }>(req);
      if (!body.currentPassword || !body.newPassword || body.newPassword.length < 8) {
        sendJson(res, 400, { error: "La nueva contraseña debe tener al menos 8 caracteres." });
        return true;
      }
      const row = db
        .prepare("SELECT password_hash FROM users WHERE id = ?")
        .get(session.userId) as { password_hash: string } | undefined;
      if (!row || !verifyPassword(body.currentPassword, row.password_hash)) {
        sendJson(res, 401, { error: "Contraseña actual incorrecta." });
        return true;
      }
      db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(
        hashPassword(body.newPassword),
        session.userId
      );
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (method === "PATCH" && pathname === "/api/auth/avatar") {
      const body = await readJsonBody<{ avatarBlobId?: string | null }>(req);
      if (body.avatarBlobId && !UUID_RE.test(body.avatarBlobId)) {
        sendJson(res, 400, { error: "ID de avatar inválido" });
        return true;
      }
      db.prepare("UPDATE users SET avatar_blob_id = ? WHERE id = ?").run(
        body.avatarBlobId || null,
        session.userId
      );
      sendJson(res, 200, { ok: true, avatarBlobId: body.avatarBlobId || null });
      return true;
    }

    // ── Buscar usuarios para invitar ──
    if (method === "GET" && pathname === "/api/users/search") {
      const q = (url.searchParams.get("q") || "").trim();
      if (q.length < 1) {
        sendJson(res, 200, { users: [] });
        return true;
      }
      const rows = db
        .prepare(
          "SELECT id, username, public_key_jwk FROM users WHERE username LIKE ? AND id != ? LIMIT 8"
        )
        .all(`${q}%`, session.userId) as Array<{
        id: string;
        username: string;
        public_key_jwk: string;
      }>;
      sendJson(res, 200, {
        users: rows.map((u) => ({
          id: u.id,
          username: u.username,
          publicKeyJwk: u.public_key_jwk,
        })),
      });
      return true;
    }

    if (method === "GET" && pathname === "/api/users/lookup") {
      const username = url.searchParams.get("username")?.trim();
      if (!username) {
        sendJson(res, 400, { error: "username requerido" });
        return true;
      }
      const user = db
        .prepare("SELECT id, username, public_key_jwk FROM users WHERE username = ?")
        .get(username) as { id: string; username: string; public_key_jwk: string } | undefined;
      if (!user) {
        sendJson(res, 404, { error: "Usuario no encontrado" });
        return true;
      }
      sendJson(res, 200, {
        user: {
          id: user.id,
          username: user.username,
          publicKeyJwk: user.public_key_jwk,
        },
      });
      return true;
    }

    // ── Configuración ICE / STUN / TURN ──
    if (method === "GET" && pathname === "/api/rtc-config") {
      const iceServers: Array<{ urls: string | string[]; username?: string; credential?: string }> = [
        { urls: "stun:stun.l.google.com:19302" },
      ];
      if (process.env.TURN_URL && process.env.TURN_USER && process.env.TURN_PASS) {
        iceServers.push({
          urls: process.env.TURN_URL,
          username: process.env.TURN_USER,
          credential: process.env.TURN_PASS,
        });
      }
      sendJson(res, 200, { iceServers });
      return true;
    }

    // ── Salas de Estudio ──
    if (method === "GET" && pathname === "/api/rooms") {
      const rows = db
        .prepare(
          `SELECT r.id, r.name, r.owner_id, r.created_at,
                  rm.wrapped_room_key, rm.key_sender_id, rm.key_epoch,
                  sender.public_key_jwk AS sender_public_key_jwk,
                  (SELECT COUNT(*) FROM room_members m2 WHERE m2.room_id = r.id) AS member_count
           FROM room_members rm
           JOIN rooms r ON r.id = rm.room_id
           JOIN users sender ON sender.id = rm.key_sender_id
           WHERE rm.user_id = ?
           ORDER BY r.created_at DESC`
        )
        .all(session.userId);
      sendJson(res, 200, { rooms: rows });
      return true;
    }

    if (method === "POST" && pathname === "/api/rooms") {
      const body = await readJsonBody<{ name?: string; wrappedRoomKey?: string }>(req);
      const name = body.name?.trim();
      const wrappedRoomKey = body.wrappedRoomKey;
      if (!name || !wrappedRoomKey) {
        sendJson(res, 400, { error: "Nombre de sala y llave envuelta requeridos" });
        return true;
      }

      const roomId = crypto.randomUUID();
      const now = Date.now();

      const createTx = db.transaction(() => {
        db.prepare("INSERT INTO rooms (id, name, owner_id, created_at) VALUES (?, ?, ?, ?)").run(
          roomId,
          name,
          session.userId,
          now
        );
        db.prepare(
          `INSERT INTO room_members (room_id, user_id, wrapped_room_key, key_sender_id, key_epoch)
           VALUES (?, ?, ?, ?, 1)`
        ).run(roomId, session.userId, wrappedRoomKey, session.userId);
        db.prepare(
          `INSERT INTO room_key_epochs (room_id, user_id, key_epoch, wrapped_room_key, key_sender_id)
           VALUES (?, ?, 1, ?, ?)`
        ).run(roomId, session.userId, wrappedRoomKey, session.userId);
      });
      createTx();

      sendJson(res, 201, {
        room: {
          id: roomId,
          name,
          owner_id: session.userId,
          created_at: now,
          wrapped_room_key: wrappedRoomKey,
          key_sender_id: session.userId,
          key_epoch: 1,
          member_count: 1,
        },
      });
      return true;
    }

    const roomMatch = pathname.match(/^\/api\/rooms\/([^/]+)$/);
    if (roomMatch) {
      const roomId = roomMatch[1];

      if (method === "GET") {
        const membership = db
          .prepare(
            `SELECT r.id, r.name, r.owner_id, r.created_at,
                    rm.wrapped_room_key, rm.key_sender_id, rm.key_epoch,
                    sender.public_key_jwk AS sender_public_key_jwk
             FROM room_members rm
             JOIN rooms r ON r.id = rm.room_id
             JOIN users sender ON sender.id = rm.key_sender_id
             WHERE rm.room_id = ? AND rm.user_id = ?`
          )
          .get(roomId, session.userId);

        if (!membership) {
          sendJson(res, 404, { error: "Sala no encontrada o sin acceso" });
          return true;
        }

        const members = db
          .prepare(
            `SELECT u.id, u.username, u.avatar_blob_id, u.public_key_jwk, rm.key_epoch
             FROM room_members rm
             JOIN users u ON u.id = rm.user_id
             WHERE rm.room_id = ?`
          )
          .all(roomId);

        const keyEpochs = db
          .prepare(
            `SELECT rke.key_epoch, rke.wrapped_room_key, rke.key_sender_id,
                    sender.public_key_jwk AS sender_public_key_jwk
             FROM room_key_epochs rke
             JOIN users sender ON sender.id = rke.key_sender_id
             WHERE rke.room_id = ? AND rke.user_id = ?
             ORDER BY rke.key_epoch ASC`
          )
          .all(roomId, session.userId);

        sendJson(res, 200, { room: membership, members, keyEpochs });
        return true;
      }

      if (method === "PATCH") {
        const room = db.prepare("SELECT owner_id FROM rooms WHERE id = ?").get(roomId) as
          | { owner_id: string }
          | undefined;
        if (!room || room.owner_id !== session.userId) {
          sendJson(res, 403, { error: "Solo el creador puede renombrar la sala." });
          return true;
        }
        const body = await readJsonBody<{ name?: string }>(req);
        const name = body.name?.trim();
        if (!name) {
          sendJson(res, 400, { error: "Nombre inválido." });
          return true;
        }
        db.prepare("UPDATE rooms SET name = ? WHERE id = ?").run(name, roomId);
        sendJson(res, 200, { ok: true, name });
        return true;
      }

      if (method === "DELETE") {
        const room = db.prepare("SELECT owner_id FROM rooms WHERE id = ?").get(roomId) as
          | { owner_id: string }
          | undefined;
        if (!room || room.owner_id !== session.userId) {
          sendJson(res, 403, { error: "Solo el creador puede eliminar la sala." });
          return true;
        }
        db.prepare("DELETE FROM rooms WHERE id = ?").run(roomId);
        notifyRoomDeleted(roomId);
        sendJson(res, 200, { ok: true });
        return true;
      }
    }

    const leaveMatch = pathname.match(/^\/api\/rooms\/([^/]+)\/leave$/);
    if (method === "POST" && leaveMatch) {
      const roomId = leaveMatch[1];
      const room = db.prepare("SELECT owner_id FROM rooms WHERE id = ?").get(roomId) as
        | { owner_id: string }
        | undefined;
      if (!room) {
        sendJson(res, 404, { error: "Sala no encontrada" });
        return true;
      }
      if (room.owner_id === session.userId) {
        sendJson(res, 400, { error: "Eres el creador; elimina la sala si deseas cerrarla." });
        return true;
      }
      db.prepare("DELETE FROM room_members WHERE room_id = ? AND user_id = ?").run(
        roomId,
        session.userId
      );
      db.prepare("DELETE FROM room_key_epochs WHERE room_id = ? AND user_id = ?").run(
        roomId,
        session.userId
      );
      sendJson(res, 200, { ok: true });
      return true;
    }

    const membersMatch = pathname.match(/^\/api\/rooms\/([^/]+)\/members$/);
    if (method === "POST" && membersMatch) {
      const roomId = membersMatch[1];
      const isMember = db
        .prepare("SELECT key_epoch FROM room_members WHERE room_id = ? AND user_id = ?")
        .get(roomId, session.userId) as { key_epoch: number } | undefined;

      if (!isMember) {
        sendJson(res, 403, { error: "No perteneces a esta sala" });
        return true;
      }

      const body = await readJsonBody<{ targetUserId?: string; wrappedRoomKey?: string }>(req);
      if (!body.targetUserId || !body.wrappedRoomKey) {
        sendJson(res, 400, { error: "targetUserId y wrappedRoomKey requeridos" });
        return true;
      }

      const addTx = db.transaction(() => {
        db.prepare(
          `INSERT INTO room_members (room_id, user_id, wrapped_room_key, key_sender_id, key_epoch)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(room_id, user_id) DO UPDATE SET
             wrapped_room_key = excluded.wrapped_room_key,
             key_sender_id = excluded.key_sender_id,
             key_epoch = excluded.key_epoch`
        ).run(roomId, body.targetUserId, body.wrappedRoomKey, session.userId, isMember.key_epoch);

        db.prepare(
          `INSERT INTO room_key_epochs (room_id, user_id, key_epoch, wrapped_room_key, key_sender_id)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(room_id, user_id, key_epoch) DO UPDATE SET
             wrapped_room_key = excluded.wrapped_room_key,
             key_sender_id = excluded.key_sender_id`
        ).run(roomId, body.targetUserId, isMember.key_epoch, body.wrappedRoomKey, session.userId);
      });
      addTx();

      sendJson(res, 200, { ok: true });
      return true;
    }

    const rotateMatch = pathname.match(/^\/api\/rooms\/([^/]+)\/rotate-key$/);
    if (method === "POST" && rotateMatch) {
      const roomId = rotateMatch[1];
      const room = db.prepare("SELECT owner_id FROM rooms WHERE id = ?").get(roomId) as
        | { owner_id: string }
        | undefined;

      if (!room || room.owner_id !== session.userId) {
        sendJson(res, 403, {
          error: "Solo el creador de la sala puede rotar la llave o expulsar miembros.",
        });
        return true;
      }

      const body = await readJsonBody<{
        kickUserId?: string;
        members?: Array<{ userId: string; wrappedRoomKey: string }>;
        newEpoch?: number;
        snapshot?: { iv: number[]; ciphertext: number[] };
      }>(req);

      if (!Array.isArray(body.members) || typeof body.newEpoch !== "number") {
        sendJson(res, 400, { error: "Datos de rotación inválidos" });
        return true;
      }

      const rotateTx = db.transaction(() => {
        if (body.kickUserId && body.kickUserId !== session.userId) {
          db.prepare("DELETE FROM room_members WHERE room_id = ? AND user_id = ?").run(
            roomId,
            body.kickUserId
          );
          db.prepare("DELETE FROM room_key_epochs WHERE room_id = ? AND user_id = ?").run(
            roomId,
            body.kickUserId
          );
        }

        const updateStmt = db.prepare(
          `UPDATE room_members
           SET wrapped_room_key = ?, key_sender_id = ?, key_epoch = ?
           WHERE room_id = ? AND user_id = ?`
        );
        const epochStmt = db.prepare(
          `INSERT INTO room_key_epochs (room_id, user_id, key_epoch, wrapped_room_key, key_sender_id)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(room_id, user_id, key_epoch) DO UPDATE SET
             wrapped_room_key = excluded.wrapped_room_key,
             key_sender_id = excluded.key_sender_id`
        );

        for (const m of body.members!) {
          updateStmt.run(m.wrappedRoomKey, session.userId, body.newEpoch, roomId, m.userId);
          epochStmt.run(roomId, m.userId, body.newEpoch, m.wrappedRoomKey, session.userId);
        }

        if (body.snapshot && Array.isArray(body.snapshot.iv) && Array.isArray(body.snapshot.ciphertext)) {
          db.prepare(
            `INSERT INTO events (room_id, sender_id, event_type, key_epoch, iv, ciphertext, created_at)
             VALUES (?, ?, 'crdt_update', ?, ?, ?, ?)`
          ).run(
            roomId,
            session.userId,
            body.newEpoch,
            Buffer.from(body.snapshot.iv),
            Buffer.from(body.snapshot.ciphertext),
            Date.now()
          );
        }
      });

      rotateTx();
      notifyRoomKeyRotated(roomId, body.kickUserId);
      sendJson(res, 200, { ok: true });
      return true;
    }

    const eventsMatch = pathname.match(/^\/api\/rooms\/([^/]+)\/events$/);
    if (method === "GET" && eventsMatch) {
      const roomId = eventsMatch[1];
      const isMember = db
        .prepare("SELECT 1 FROM room_members WHERE room_id = ? AND user_id = ?")
        .get(roomId, session.userId);

      if (!isMember) {
        sendJson(res, 403, { error: "Forbidden" });
        return true;
      }

      const scope = url.searchParams.get("scope") || "all"; // 'all' | 'crdt' | 'chat'
      const afterId = Number(url.searchParams.get("afterId") || "0");
      const beforeId = Number(url.searchParams.get("beforeId") || "0");
      const limit = Math.min(Number(url.searchParams.get("limit") || "500"), 5000);

      const typeFilter =
        scope === "crdt"
          ? "AND e.event_type = 'crdt_update'"
          : scope === "chat"
          ? "AND e.event_type IN ('chat', 'sticker', 'image', 'chat_action')"
          : "";

      let rows: Array<{
        id: number;
        sender_id: string;
        sender_username: string;
        event_type: string;
        key_epoch: number;
        iv: Buffer;
        ciphertext: Buffer;
        created_at: number;
      }>;

      let hasMore = false;

      if (beforeId > 0) {
        rows = db
          .prepare(
            `SELECT e.id, e.sender_id, u.username AS sender_username,
                    e.event_type, e.key_epoch, e.iv, e.ciphertext, e.created_at
             FROM events e
             JOIN users u ON u.id = e.sender_id
             WHERE e.room_id = ? AND e.id < ? ${typeFilter}
             ORDER BY e.id DESC
             LIMIT ?`
          )
          .all(roomId, beforeId, limit + 1) as any;
        hasMore = rows.length > limit;
        if (hasMore) rows = rows.slice(0, limit);
        rows.reverse();
      } else if (scope === "chat" && afterId === 0) {
        // Últimos N mensajes de chat en orden cronológico
        rows = db
          .prepare(
            `SELECT e.id, e.sender_id, u.username AS sender_username,
                    e.event_type, e.key_epoch, e.iv, e.ciphertext, e.created_at
             FROM events e
             JOIN users u ON u.id = e.sender_id
             WHERE e.room_id = ? ${typeFilter}
             ORDER BY e.id DESC
             LIMIT ?`
          )
          .all(roomId, limit + 1) as any;
        hasMore = rows.length > limit;
        if (hasMore) rows = rows.slice(0, limit);
        rows.reverse();
      } else {
        rows = db
          .prepare(
            `SELECT e.id, e.sender_id, u.username AS sender_username,
                    e.event_type, e.key_epoch, e.iv, e.ciphertext, e.created_at
             FROM events e
             JOIN users u ON u.id = e.sender_id
             WHERE e.room_id = ? AND e.id > ? ${typeFilter}
             ORDER BY e.id ASC
             LIMIT ?`
          )
          .all(roomId, afterId, limit) as any;
        hasMore = rows.length === limit;
      }

      const events = rows.map((r) => ({
        id: r.id,
        senderId: r.sender_id,
        senderUsername: r.sender_username,
        type: r.event_type,
        keyEpoch: r.key_epoch,
        iv: Array.from(r.iv),
        ciphertext: Array.from(r.ciphertext),
        createdAt: r.created_at,
      }));

      sendJson(res, 200, { events, hasMore });
      return true;
    }

    // Ejecutar código en sandbox Podman
    const execMatch = pathname.match(/^\/api\/rooms\/([^/]+)\/execute$/);
    if (execMatch && method === "POST") {
      const session = getSessionFromRequest(req);
      if (!session) {
        sendJson(res, 401, { error: "Not authenticated" });
        return true;
      }
      const roomId = execMatch[1];
      const member = db
        .prepare("SELECT 1 FROM room_members WHERE room_id = ? AND user_id = ?")
        .get(roomId, session.userId);
      if (!member) {
        sendJson(res, 403, { error: "Not a member of this room" });
        return true;
      }
      const body = await readJsonBody<{ language?: string; code?: string }>(req);
      const language = (body.language || "").toLowerCase().trim();
      const code = typeof body.code === "string" ? body.code : "";
      if (!isSupportedLanguage(language)) {
        sendJson(res, 400, { error: "Unsupported language" });
        return true;
      }
      if (!code.trim()) {
        sendJson(res, 400, { error: "Empty code" });
        return true;
      }
      try {
        const result = await executeInPodman(language, code);
        sendJson(res, 200, result);
      } catch (err: any) {
        const status = typeof err?.status === "number" ? err.status : 500;
        sendJson(res, status, { error: err?.message || "Execution failed" });
      }
      return true;
    }

    sendJson(res, 404, { error: "Not found" });
    return true;
  } catch (err: any) {
    if (!res.headersSent) {
      sendJson(res, 500, { error: err?.message || "Internal error" });
    }
    return true;
  }
}
