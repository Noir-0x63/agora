import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  PencilRuler,
  FileText,
  NotebookPen,
  Layers,
  MessageSquare,
  Users,
  WifiOff,
  RefreshCw,
  Film,
  Phone,
} from "lucide-react";
import { api, EncryptedEventRecord, RoomMemberRecord, RoomRecord, UserInfo } from "../api/client";
import { StoredIdentity } from "../crypto/keyStore";
import { decryptJson, unwrapRoomKey } from "../crypto/e2ee";
import { createStudySync, StudyRoomState } from "../study/sync";
import { PeerConnStatus, PeerVoiceInfo, VoiceMeshManager } from "../study/webrtc";
import { ConnectionState, ReconnectingSocket } from "../study/wsClient";
import { sounds } from "../study/sounds";
import { Whiteboard } from "./Whiteboard";
import { DocViewer } from "./DocViewer";
import { NotesEditor } from "./NotesEditor";
import { FlashcardsPanel } from "./FlashcardsPanel";
import { VideoSyncPanel } from "./VideoSyncPanel";
import { PomodoroTimer } from "./PomodoroTimer";
import { ChatPanel, DecryptedChatMessage } from "./ChatPanel";
import { VoiceBar } from "./VoiceBar";
import { RoomSettingsModal } from "./RoomSettingsModal";
import { useToast } from "./ToastProvider";

interface StudyRoomProps {
  initialRoom: RoomRecord;
  initialRoomKey: CryptoKey;
  user: UserInfo;
  identity: StoredIdentity;
  onExit: () => void;
}

type TabKey = "whiteboard" | "doc" | "notes" | "flashcards" | "video";

function applyChatActionToList(
  list: DecryptedChatMessage[],
  action: {
    action: "react" | "edit" | "delete";
    targetMsgId: string;
    emoji?: string;
    text?: string;
  },
  actorUsername: string,
  actorUserId: string
): DecryptedChatMessage[] {
  return list.map((m) => {
    if (m.id !== action.targetMsgId) return m;
    if (action.action === "delete") {
      if (m.senderId !== actorUserId) return m;
      return { ...m, deleted: true, text: undefined };
    }
    if (action.action === "edit" && action.text) {
      if (m.senderId !== actorUserId) return m;
      return { ...m, text: action.text, edited: true };
    }
    if (action.action === "react" && action.emoji) {
      const prevReactions = { ...(m.reactions || {}) };
      const users = new Set(prevReactions[action.emoji] || []);
      if (users.has(actorUsername)) users.delete(actorUsername);
      else users.add(actorUsername);
      prevReactions[action.emoji] = Array.from(users);
      return { ...m, reactions: prevReactions };
    }
    return m;
  });
}

export const StudyRoom: React.FC<StudyRoomProps> = ({
  initialRoom,
  initialRoomKey,
  user,
  identity,
  onExit,
}) => {
  const { toast } = useToast();
  const [room, setRoom] = useState<RoomRecord>(initialRoom);
  const [roomKey, setRoomKey] = useState<CryptoKey>(initialRoomKey);
  const [keyRing, setKeyRing] = useState<Map<number, CryptoKey>>(
    () => new Map([[initialRoom.key_epoch || 1, initialRoomKey]])
  );
  const [members, setMembers] = useState<RoomMemberRecord[]>([]);
  const [tab, setTab] = useState<TabKey>("whiteboard");
  const [chatOpen, setChatOpen] = useState(() => window.innerWidth > 900);
  const [unreadCount, setUnreadCount] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);

  const [ws, setWs] = useState<ReconnectingSocket | null>(null);
  const [connState, setConnState] = useState<ConnectionState>("connecting");
  const [studyState, setStudyState] = useState<StudyRoomState | null>(null);
  const [messages, setMessages] = useState<DecryptedChatMessage[]>([]);
  const [hasMoreHistory, setHasMoreHistory] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [oldestChatEventId, setOldestChatEventId] = useState<number | null>(null);

  const [peers, setPeers] = useState<PeerVoiceInfo[]>([]);
  const [typingMap, setTypingMap] = useState<Map<string, { username: string; ts: number }>>(
    new Map()
  );

  // Estado de voz
  const [inVoice, setInVoice] = useState(false);
  const [muted, setMuted] = useState(false);
  const [deafened, setDeafened] = useState(false);
  const [pttMode, setPttMode] = useState(false);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const [speakingIds, setSpeakingIds] = useState<Set<string>>(new Set());
  const [connStatuses, setConnStatuses] = useState<Map<string, PeerConnStatus>>(new Map());

  const voiceRef = useRef<VoiceMeshManager | null>(null);
  const syncRef = useRef<StudyRoomState | null>(null);
  const roomKeyRef = useRef<CryptoKey>(initialRoomKey);
  const keyRingRef = useRef<Map<number, CryptoKey>>(keyRing);
  const chatOpenRef = useRef(chatOpen);
  const prevVoiceCountRef = useRef(0);
  const latestEventIdRef = useRef(0);
  const hasLoadedOnceRef = useRef(false);

  roomKeyRef.current = roomKey;
  keyRingRef.current = keyRing;
  chatOpenRef.current = chatOpen;

  const decryptWithKeyRing = useCallback(
    async <T,>(iv: number[], ciphertext: number[], epoch?: number): Promise<T | null> => {
      const candidates: CryptoKey[] = [];
      if (epoch && keyRingRef.current.has(epoch)) {
        candidates.push(keyRingRef.current.get(epoch)!);
      }
      if (!candidates.includes(roomKeyRef.current)) {
        candidates.push(roomKeyRef.current);
      }
      for (const k of keyRingRef.current.values()) {
        if (!candidates.includes(k)) candidates.push(k);
      }
      for (const k of candidates) {
        try {
          return await decryptJson<T>(k, iv, ciphertext);
        } catch {
          // probar siguiente época
        }
      }
      return null;
    },
    []
  );

  const refreshRoomMeta = useCallback(
    async (overrideKey?: CryptoKey, overrideEpoch?: number) => {
      const data = await api.getRoom(room.id);
      setRoom(data.room);
      setMembers(data.members);

      const nextRing = new Map<number, CryptoKey>(keyRingRef.current);
      for (const ep of data.keyEpochs || []) {
        if (nextRing.has(ep.key_epoch)) continue;
        try {
          const k = await unwrapRoomKey(
            ep.wrapped_room_key,
            identity.privateKey,
            ep.sender_public_key_jwk
          );
          nextRing.set(ep.key_epoch, k);
        } catch {
          // ignorar época no descifrable
        }
      }

      if (overrideKey && overrideEpoch) {
        nextRing.set(overrideEpoch, overrideKey);
        setKeyRing(nextRing);
        setRoomKey(overrideKey);
        syncRef.current?.setKeyRing(nextRing);
        syncRef.current?.updateActiveKey(overrideKey, overrideEpoch);
        return;
      }

      const currentEpoch = data.room.key_epoch || 1;
      let active = nextRing.get(currentEpoch);
      if (!active) {
        const senderPub = data.room.sender_public_key_jwk || identity.publicKeyJwk;
        active = await unwrapRoomKey(
          data.room.wrapped_room_key,
          identity.privateKey,
          senderPub
        );
        nextRing.set(currentEpoch, active);
      }

      setKeyRing(nextRing);
      setRoomKey(active);
      syncRef.current?.setKeyRing(nextRing);
      syncRef.current?.updateActiveKey(active, currentEpoch);
    },
    [room.id, identity]
  );

  const decodeEventsBatch = useCallback(
    async (
      events: EncryptedEventRecord[],
      sync: StudyRoomState
    ): Promise<{
      chatMsgs: DecryptedChatMessage[];
      actions: Array<{ action: any; username: string; senderId: string }>;
    }> => {
      const chatMsgs: DecryptedChatMessage[] = [];
      const actions: Array<{ action: any; username: string; senderId: string }> = [];

      for (const ev of events) {
        if (ev.id > latestEventIdRef.current) latestEventIdRef.current = ev.id;
        if (ev.type === "crdt_update") {
          await sync.applyEncryptedUpdate(ev.iv, ev.ciphertext, ev.keyEpoch);
        } else if (ev.type === "chat" || ev.type === "sticker" || ev.type === "image") {
          const payload = await decryptWithKeyRing<any>(ev.iv, ev.ciphertext, ev.keyEpoch);
          if (payload) {
            chatMsgs.push({
              id: payload.msgId || String(ev.id),
              eventId: ev.id,
              senderId: ev.senderId,
              senderUsername: ev.senderUsername,
              type: ev.type,
              text: payload.text,
              stickerId: payload.stickerId,
              blobId: payload.blobId,
              mimeType: payload.mimeType,
              replyTo: payload.replyTo,
              createdAt: ev.createdAt,
            });
          }
        } else if (ev.type === "chat_action") {
          const payload = await decryptWithKeyRing<any>(ev.iv, ev.ciphertext, ev.keyEpoch);
          if (payload) {
            actions.push({ action: payload, username: ev.senderUsername, senderId: ev.senderId });
          }
        }
      }
      return { chatMsgs, actions };
    },
    [decryptWithKeyRing]
  );

  // Conectar WebSocket resiliente + Yjs + carga inicial separada (CRDT completo + chat paginado)
  useEffect(() => {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new ReconnectingSocket(
      `${proto}//${location.host}/ws?roomId=${encodeURIComponent(room.id)}`
    );
    setWs(socket);

    const unsubState = socket.onStateChange((st) => setConnState(st));

    const sync = createStudySync(
      roomKeyRef.current,
      room.key_epoch || 1,
      keyRingRef.current,
      socket,
      room.id
    );
    syncRef.current = sync;
    setStudyState(sync);

    let active = true;
    hasLoadedOnceRef.current = false;
    latestEventIdRef.current = 0;

    (async () => {
      try {
        await refreshRoomMeta();
        // 1) Cargar todos los deltas CRDT para reconstruir pizarra, PDF, notas, pomodoro y flashcards
        const crdtRes = await api.getRoomEvents(room.id, { scope: "crdt", limit: 5000 });
        if (!active) return;
        await decodeEventsBatch(crdtRes.events, sync);

        // 2) Cargar últimos 100 eventos de chat para paginación real
        const chatRes = await api.getRoomEvents(room.id, { scope: "chat", limit: 100 });
        if (!active) return;
        setHasMoreHistory(chatRes.hasMore);
        if (chatRes.events.length > 0) {
          setOldestChatEventId(chatRes.events[0].id);
        }

        const { chatMsgs, actions } = await decodeEventsBatch(chatRes.events, sync);
        let finalMsgs = chatMsgs;
        for (const a of actions) {
          finalMsgs = applyChatActionToList(finalMsgs, a.action, a.username, a.senderId);
        }
        if (active) {
          setMessages(finalMsgs);
          hasLoadedOnceRef.current = true;
        }
      } catch {
        // ignore
      }
    })();

    // Catch-up automático si el WebSocket se reconecta tras una caída de red
    const unsubOpen = socket.onOpen(async () => {
      if (!hasLoadedOnceRef.current || latestEventIdRef.current === 0) return;
      try {
        const missed = await api.getRoomEvents(room.id, {
          scope: "all",
          afterId: latestEventIdRef.current,
          limit: 1000,
        });
        if (!active || missed.events.length === 0) return;
        const { chatMsgs, actions } = await decodeEventsBatch(missed.events, sync);
        if (chatMsgs.length > 0 || actions.length > 0) {
          setMessages((prev) => {
            const existingIds = new Set(prev.map((m) => m.id));
            let merged = [...prev, ...chatMsgs.filter((m) => !existingIds.has(m.id))];
            for (const a of actions) {
              merged = applyChatActionToList(merged, a.action, a.username, a.senderId);
            }
            return merged;
          });
        }
      } catch {
        // ignore
      }
    });

    const unsubMsg = socket.onMessage(async (msg) => {
      if (typeof msg.id === "number" && msg.id > latestEventIdRef.current) {
        latestEventIdRef.current = msg.id;
      }

      if (msg.type === "room_peers") {
        const nextPeers = (msg.peers || []) as PeerVoiceInfo[];
        setPeers(nextPeers);
        const voicePeers = nextPeers.filter((p) => p.inVoice);
        if (voiceRef.current && voicePeers.length !== prevVoiceCountRef.current) {
          if (voicePeers.length > prevVoiceCountRef.current) sounds.voiceJoin();
          else if (voicePeers.length < prevVoiceCountRef.current) sounds.voiceLeave();
        }
        prevVoiceCountRef.current = voicePeers.length;
        voiceRef.current?.pruneDisconnectedPeers(new Set(voicePeers.map((p) => p.userId)));
      } else if (msg.type === "typing" && msg.roomId === room.id) {
        setTypingMap((prev) => {
          const next = new Map(prev);
          if (msg.isTyping) {
            next.set(msg.fromUserId, { username: msg.fromUsername || "Par", ts: Date.now() });
          } else {
            next.delete(msg.fromUserId);
          }
          return next;
        });
      } else if (msg.type === "chat" || msg.type === "sticker" || msg.type === "image") {
        const payload = await decryptWithKeyRing<any>(msg.iv, msg.ciphertext, msg.keyEpoch);
        if (!payload) return;
        const incoming: DecryptedChatMessage = {
          id: payload.msgId || String(msg.id || crypto.randomUUID()),
          eventId: msg.id,
          senderId: msg.senderId,
          senderUsername: msg.senderUsername || "Par",
          type: msg.type,
          text: payload.text,
          stickerId: payload.stickerId,
          blobId: payload.blobId,
          mimeType: payload.mimeType,
          replyTo: payload.replyTo,
          createdAt: msg.createdAt || Date.now(),
        };
        setMessages((prev) =>
          prev.some((m) => m.id === incoming.id) ? prev : [...prev, incoming]
        );
        if (!chatOpenRef.current) {
          setUnreadCount((c) => c + 1);
          sounds.chatPing();
        }
      } else if (msg.type === "chat_action") {
        const payload = await decryptWithKeyRing<any>(msg.iv, msg.ciphertext, msg.keyEpoch);
        if (payload) {
          setMessages((prev) => applyChatActionToList(prev, payload, msg.senderUsername || "Par", msg.senderId || ""));
        }
      } else if (msg.type === "rtc_offer" || msg.type === "rtc_answer" || msg.type === "rtc_ice") {
        await voiceRef.current?.handleSignal(msg);
      } else if (msg.type === "key_rotated") {
        toast("La llave de cifrado de la sala fue rotada", "info");
        await refreshRoomMeta();
      } else if (msg.type === "kicked") {
        toast("Has sido removido de esta sala.", "warning");
        onExit();
      } else if (msg.type === "room_deleted") {
        toast("El creador eliminó esta sala.", "info");
        onExit();
      }
    });

    const typingCleaner = window.setInterval(() => {
      const now = Date.now();
      setTypingMap((prev) => {
        let changed = false;
        const next = new Map(prev);
        for (const [k, v] of next.entries()) {
          if (now - v.ts > 3500) {
            next.delete(k);
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }, 1500);

    return () => {
      active = false;
      window.clearInterval(typingCleaner);
      unsubState();
      unsubOpen();
      unsubMsg();
      voiceRef.current?.leaveVoice();
      voiceRef.current = null;
      sync.destroy();
      syncRef.current = null;
      socket.close();
    };
  }, [room.id]);

  // Atajos globales de voz: M para mute y Espacio para Push-to-Talk
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (!inVoice) return;

      if (e.key.toLowerCase() === "m" && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        handleToggleMute();
      } else if (pttMode && e.code === "Space" && !e.repeat) {
        e.preventDefault();
        voiceRef.current?.setMuted(false);
        setMuted(false);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (inVoice && pttMode && e.code === "Space") {
        voiceRef.current?.setMuted(true);
        setMuted(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [inVoice, muted, pttMode]);

  const handleLoadMoreHistory = async () => {
    if (!oldestChatEventId || !syncRef.current || loadingHistory) return;
    setLoadingHistory(true);
    try {
      const { events, hasMore } = await api.getRoomEvents(room.id, {
        scope: "chat",
        beforeId: oldestChatEventId,
        limit: 100,
      });
      setHasMoreHistory(hasMore);
      if (events.length > 0) setOldestChatEventId(events[0].id);
      const { chatMsgs, actions } = await decodeEventsBatch(events, syncRef.current);
      setMessages((prev) => {
        const existingIds = new Set(prev.map((m) => m.id));
        let merged = [...chatMsgs.filter((m) => !existingIds.has(m.id)), ...prev];
        for (const a of actions) {
          merged = applyChatActionToList(merged, a.action, a.username, a.senderId);
        }
        return merged;
      });
    } catch {
      toast("Error al cargar mensajes anteriores", "error");
    } finally {
      setLoadingHistory(false);
    }
  };

  const handleJoinVoice = async (inputDeviceId?: string) => {
    if (!ws || !ws.isOpen()) {
      toast("Espera a reconectar para entrar a voz", "warning");
      return;
    }
    try {
      const { iceServers } = await api.getRtcConfig();
      const mgr = new VoiceMeshManager(ws, user.id, iceServers, {
        onSpeakingChange: setSpeakingIds,
        onStatusChange: setConnStatuses,
        onAutoplayBlocked: () => setAutoplayBlocked(true),
      });
      voiceRef.current = mgr;
      await mgr.joinVoice(peers, inputDeviceId);
      sounds.voiceJoin();
      setInVoice(true);
      setMuted(false);
      setDeafened(false);
    } catch (err: any) {
      toast(
        "No se pudo iniciar la llamada de voz: " + (err.message || "verifica el micrófono"),
        "error"
      );
    }
  };

  const handleLeaveVoice = () => {
    voiceRef.current?.leaveVoice();
    voiceRef.current = null;
    sounds.voiceLeave();
    setInVoice(false);
    setMuted(false);
    setDeafened(false);
    setPttMode(false);
    setAutoplayBlocked(false);
  };

  const handleToggleMute = () => {
    const next = !muted;
    voiceRef.current?.setMuted(next);
    setMuted(next);
  };

  const handleToggleDeafen = () => {
    const next = !deafened;
    voiceRef.current?.setDeafened(next);
    setDeafened(next);
    if (next) setMuted(true);
  };

  const handleTogglePtt = () => {
    const next = !pttMode;
    setPttMode(next);
    if (next) {
      voiceRef.current?.setMuted(true);
      setMuted(true);
      toast("Push-to-Talk activado: mantén Espacio para hablar", "info");
    }
  };

  const onlineUserIds = useMemo(() => new Set(peers.map((p) => p.userId)), [peers]);
  const typingUsers = useMemo(
    () => Array.from(typingMap.values()).map((t) => t.username),
    [typingMap]
  );

  // Líder determinista para transiciones automáticas del Pomodoro (evita doble cambio multi-cliente)
  const isPomodoroLeader = useMemo(() => {
    if (peers.length === 0) return true;
    const sortedIds = peers.map((p) => p.userId).sort();
    return sortedIds[0] === user.id;
  }, [peers, user.id]);

  return (
    <div className="study-layout">
      <header className="study-topbar">
        <div className="topbar-group">
          <button className="btn btn-icon btn-ghost" onClick={onExit} title="Volver al lobby">
            <ArrowLeft size={15} />
          </button>
          <strong style={{ fontSize: 14 }}>{room.name}</strong>
          <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
            ({peers.length} en línea)
          </span>
        </div>

        <nav className="topbar-group">
          <button
            className={`btn ${tab === "whiteboard" ? "btn-active" : "btn-ghost"}`}
            onClick={() => setTab("whiteboard")}
          >
            <PencilRuler size={14} /> <span className="tab-label">Pizarra</span>
          </button>
          <button
            className={`btn ${tab === "doc" ? "btn-active" : "btn-ghost"}`}
            onClick={() => setTab("doc")}
          >
            <FileText size={14} /> <span className="tab-label">Documento</span>
          </button>
          <button
            className={`btn ${tab === "notes" ? "btn-active" : "btn-ghost"}`}
            onClick={() => setTab("notes")}
          >
            <NotebookPen size={14} /> <span className="tab-label">Notas</span>
          </button>
          <button
            className={`btn ${tab === "flashcards" ? "btn-active" : "btn-ghost"}`}
            onClick={() => setTab("flashcards")}
          >
            <Layers size={14} /> <span className="tab-label">Flashcards</span>
          </button>
          <button
            className={`btn ${tab === "video" ? "btn-active" : "btn-ghost"}`}
            onClick={() => {
              setTab("video");
              setChatOpen(true);
              setUnreadCount(0);
            }}
          >
            <Film size={14} /> <span className="tab-label">Video</span>
          </button>
        </nav>

        <div className="topbar-group">
          {studyState && (
            <PomodoroTimer pomodoroMap={studyState.pomodoro} isLeader={isPomodoroLeader} />
          )}
          {!inVoice && (
            <button
              className="btn btn-icon"
              onClick={() => handleJoinVoice()}
              title="Unirse a voz P2P"
            >
              <Phone size={15} />
            </button>
          )}
          <button className="btn" onClick={() => setSettingsOpen(true)} title="Sala y miembros">
            <Users size={14} /> {members.length || 1}
          </button>
          <button
            className={`btn btn-icon ${chatOpen ? "btn-active" : ""}`}
            onClick={() => {
              setChatOpen((v) => {
                if (!v) setUnreadCount(0);
                return !v;
              });
            }}
            title="Chat"
            style={{ position: "relative" }}
          >
            <MessageSquare size={15} />
            {!chatOpen && unreadCount > 0 && (
              <span className="badge" style={{ position: "absolute", top: -6, right: -6 }}>
                {unreadCount > 99 ? "99+" : unreadCount}
              </span>
            )}
          </button>
        </div>
      </header>

      {/* Banner de estado de red */}
      {connState !== "connected" && (
        <div className={`conn-banner ${connState === "offline" ? "offline" : ""}`}>
          {connState === "offline" ? <WifiOff size={14} /> : <RefreshCw size={14} />}
          <span>
            {connState === "offline"
              ? "Sin conexión a internet. Los cambios se sincronizarán al volver."
              : connState === "reconnecting"
              ? "Reconectando a la sala cifrada..."
              : "Conectando a la sala..."}
          </span>
        </div>
      )}

      <div className="study-main">
        <main className="study-stage">
          {studyState && ws && tab === "whiteboard" && (
            <Whiteboard strokes={studyState.strokes} ws={ws} roomId={room.id} />
          )}
          {studyState && tab === "doc" && (
            <DocViewer
              docViewer={studyState.docViewer}
              codeText={studyState.codeText}
              codeMeta={studyState.codeMeta}
              roomId={room.id}
              docLibrary={studyState.docLibrary}
              annotations={studyState.annotations}
              roomKey={roomKey}
              keyRing={keyRing}
              user={user}
            />
          )}
          {studyState && ws && tab === "notes" && (
            <NotesEditor notesText={studyState.notes} ws={ws} roomId={room.id} />
          )}
          {studyState && tab === "flashcards" && (
            <FlashcardsPanel flashcards={studyState.flashcards} roomId={room.id} />
          )}
          {studyState && tab === "video" && (
            <VideoSyncPanel
              videoPlayer={studyState.videoPlayer}
              videoLibrary={studyState.videoLibrary}
              roomKey={roomKey}
              keyRing={keyRing}
              keyEpoch={room.key_epoch || 1}
              user={user}
            />
          )}

          <VoiceBar
            inVoice={inVoice}
            muted={muted}
            deafened={deafened}
            pttMode={pttMode}
            autoplayBlocked={autoplayBlocked}
            myUserId={user.id}
            peers={peers}
            speakingIds={speakingIds}
            connStatuses={connStatuses}
            onJoinVoice={handleJoinVoice}
            onLeaveVoice={handleLeaveVoice}
            onToggleMute={handleToggleMute}
            onToggleDeafen={handleToggleDeafen}
            onTogglePtt={handleTogglePtt}
            onSwitchInput={(id) => voiceRef.current?.switchInputDevice(id)}
            onSwitchOutput={(id) => voiceRef.current?.setOutputDevice(id)}
            onPeerVolume={(peerId, vol) => voiceRef.current?.setPeerVolume(peerId, vol)}
            onResumeAudio={async () => {
              await voiceRef.current?.resumeBlockedAudio();
              setAutoplayBlocked(false);
            }}
          />
        </main>

        {chatOpen && ws && (
          <ChatPanel
            messages={messages}
            hasMoreHistory={hasMoreHistory}
            loadingHistory={loadingHistory}
            onLoadMore={handleLoadMoreHistory}
            roomKey={roomKey}
            keyEpoch={room.key_epoch || 1}
            keyRing={keyRing}
            ws={ws}
            roomId={room.id}
            myUserId={user.id}
            myUsername={user.username}
            typingUsers={typingUsers}
            onLocalSend={(m) => setMessages((prev) => [...prev, m])}
            onLocalAction={(action, username) =>
              setMessages((prev) => applyChatActionToList(prev, action, username))
            }
            onClose={() => setChatOpen(false)}
          />
        )}
      </div>

      {settingsOpen && (
        <RoomSettingsModal
          room={room}
          members={members}
          onlineUserIds={onlineUserIds}
          roomKey={roomKey}
          yDoc={studyState?.doc || null}
          user={user}
          identity={identity}
          onUpdated={refreshRoomMeta}
          onRoomClosed={onExit}
          onClose={() => setSettingsOpen(false)}
        />
      )}
    </div>
  );
};
