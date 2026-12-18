import React, { useEffect, useRef, useState } from "react";
import {
  Film,
  FolderOpen,
  Trash2,
  Upload,
  Volume2,
} from "lucide-react";
import type * as Y from "yjs";
import { api, UserInfo } from "../api/client";
import { decryptBytes, encryptBytes } from "../crypto/e2ee";
import type { VideoLibraryEntry } from "../study/sync";
import { useToast } from "./ToastProvider";

interface VideoSyncPanelProps {
  videoPlayer: Y.Map<any>;
  videoLibrary: Y.Array<VideoLibraryEntry>;
  roomKey: CryptoKey;
  keyRing: Map<number, CryptoKey>;
  keyEpoch: number;
  user: UserInfo;
}

const MAX_CLIENT_VIDEO_BYTES = 240 * 1024 * 1024; // 240 MB

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const VideoSyncPanel: React.FC<VideoSyncPanelProps> = ({
  videoPlayer,
  videoLibrary,
  roomKey,
  keyRing,
  keyEpoch,
  user,
}) => {
  const { toast } = useToast();
  const [library, setLibrary] = useState<VideoLibraryEntry[]>(() =>
    videoLibrary.toArray()
  );
  const [showLibrary, setShowLibrary] = useState(false);
  const [activeVideoId, setActiveVideoId] = useState<string | null>(
    () => (videoPlayer.get("videoId") as string) || null
  );
  const [activeEntry, setActiveEntry] = useState<VideoLibraryEntry | null>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<number | null>(null);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const [syncInfo, setSyncInfo] = useState<string>("");

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const loadedVideoIdRef = useRef<string | null>(null);
  const objectUrlRef = useRef<string | null>(null);
  const ignoreEventsUntilRef = useRef<number>(0);
  const suppressSeekRef = useRef<boolean>(false);
  const lastSyncedTimeRef = useRef<number>(0);

  // Sincronizar biblioteca de videos
  useEffect(() => {
    const syncLib = () => setLibrary(videoLibrary.toArray());
    syncLib();
    videoLibrary.observe(syncLib);
    return () => videoLibrary.unobserve(syncLib);
  }, [videoLibrary]);

  // Limpiar ObjectURL al desmontar
  useEffect(() => {
    return () => {
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
        objectUrlRef.current = null;
      }
    };
  }, []);

  // Sincronizar estado de reproducción remoto
  useEffect(() => {
    const applyRemoteState = () => {
      const vid = videoPlayer.get("videoId") as string | undefined;
      setActiveVideoId(vid || null);

      const updatedBy = videoPlayer.get("updatedBy") as string | undefined;
      if (updatedBy) setSyncInfo(`Última acción: ${updatedBy}`);

      const el = videoRef.current;
      if (!el || !vid || loadedVideoIdRef.current !== vid) return;

      const playing = Boolean(videoPlayer.get("playing"));
      const baseTime = Number(videoPlayer.get("currentTime") || 0);
      const updatedAt = Number(videoPlayer.get("updatedAt") || Date.now());
      const rate = Number(videoPlayer.get("playbackRate") || 1);

      const elapsed = playing
        ? Math.max(0, (Date.now() - updatedAt) / 1000) * rate
        : 0;
      const expectedTime = baseTime + elapsed;

      ignoreEventsUntilRef.current = Date.now() + 600;
      if (Math.abs(el.playbackRate - rate) > 0.01) {
        el.playbackRate = rate;
      }
      if (Math.abs(el.currentTime - expectedTime) > 0.75) {
        suppressSeekRef.current = true;
        lastSyncedTimeRef.current = expectedTime;
        el.currentTime = expectedTime;
      }

      if (playing && el.paused) {
        el.play()
          .then(() => setAutoplayBlocked(false))
          .catch(() => setAutoplayBlocked(true));
      } else if (!playing && !el.paused) {
        el.pause();
      }
    };

    applyRemoteState();
    videoPlayer.observe(applyRemoteState);
    return () => videoPlayer.unobserve(applyRemoteState);
  }, [videoPlayer]);

  // Descargar y descifrar el video activo cuando cambia activeVideoId
  useEffect(() => {
    if (!activeVideoId) {
      loadedVideoIdRef.current = null;
      setActiveEntry(null);
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
        objectUrlRef.current = null;
      }
      setVideoUrl(null);
      return;
    }

    const entry = library.find((v) => v.id === activeVideoId) || null;
    setActiveEntry(entry);
    if (!entry || loadedVideoIdRef.current === activeVideoId) return;

    let cancelled = false;
    (async () => {
      try {
        setDownloadProgress(0);
        const encrypted = await api.downloadEncryptedVideo(entry.id, (pct) => {
          if (!cancelled) setDownloadProgress(pct);
        });
        const key = keyRing.get(entry.keyEpoch) ?? roomKey;
        const plain = await decryptBytes(
          key,
          new Uint8Array(entry.iv),
          encrypted
        );
        if (cancelled) return;

        if (objectUrlRef.current) {
          URL.revokeObjectURL(objectUrlRef.current);
        }
        const url = URL.createObjectURL(
          new Blob([plain as BlobPart], {
            type: entry.mimeType || "video/mp4",
          })
        );
        objectUrlRef.current = url;
        loadedVideoIdRef.current = entry.id;
        setVideoUrl(url);
      } catch (err: any) {
        if (!cancelled) {
          toast(err?.message || "No se pudo descifrar el video", "error");
        }
      } finally {
        if (!cancelled) setDownloadProgress(null);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [activeVideoId, library, keyRing, roomKey, toast]);

  const handleUploadVideo = async (file: File) => {
    if (!file.type.startsWith("video/")) {
      toast("Selecciona un archivo de video válido", "error");
      return;
    }
    if (file.size > MAX_CLIENT_VIDEO_BYTES) {
      toast("El video supera el límite máximo de 240 MB", "error");
      return;
    }
    try {
      setUploadProgress(0);
      const plainBytes = new Uint8Array(await file.arrayBuffer());
      const { iv, ciphertext } = await encryptBytes(roomKey, plainBytes);
      const { videoId } = await api.uploadEncryptedVideo(ciphertext, (pct) =>
        setUploadProgress(pct)
      );

      const entry: VideoLibraryEntry = {
        id: videoId,
        filename: file.name,
        mimeType: file.type || "video/mp4",
        size: file.size,
        iv: Array.from(iv),
        keyEpoch,
        uploadedBy: user.username,
        uploadedAt: Date.now(),
      };

      const doc = videoLibrary.doc;
      const commit = () => {
        videoLibrary.push([entry]);
        videoPlayer.set("videoId", entry.id);
        videoPlayer.set("playing", false);
        videoPlayer.set("currentTime", 0);
        videoPlayer.set("playbackRate", 1);
        videoPlayer.set("updatedAt", Date.now());
        videoPlayer.set("updatedBy", user.username);
      };
      if (doc) doc.transact(commit);
      else commit();

      toast(`Video "${file.name}" cifrado y subido`, "success");
    } catch (err: any) {
      toast(err?.message || "Error al subir el video", "error");
    } finally {
      setUploadProgress(null);
    }
  };

  const selectVideo = (entry: VideoLibraryEntry) => {
    const doc = videoPlayer.doc;
    const commit = () => {
      videoPlayer.set("videoId", entry.id);
      videoPlayer.set("playing", false);
      videoPlayer.set("currentTime", 0);
      videoPlayer.set("playbackRate", 1);
      videoPlayer.set("updatedAt", Date.now());
      videoPlayer.set("updatedBy", user.username);
    };
    if (doc) doc.transact(commit);
    else commit();
    setShowLibrary(false);
  };

  const removeVideoFromLibrary = (id: string) => {
    const idx = videoLibrary.toArray().findIndex((v) => v.id === id);
    if (idx === -1) return;
    videoLibrary.delete(idx, 1);
    api.deleteEncryptedVideo(id).catch(() => {});
    if (activeVideoId === id) {
      videoPlayer.delete("videoId");
      videoPlayer.set("playing", false);
      videoPlayer.set("currentTime", 0);
    }
  };

  const broadcastPlayerState = (
    playing: boolean,
    kind: "play" | "pause" | "seek" | "rate"
  ) => {
    if (!videoRef.current || !activeVideoId) return;
    const el = videoRef.current;

    if (kind === "seek" && suppressSeekRef.current) {
      suppressSeekRef.current = false;
      if (Math.abs(el.currentTime - lastSyncedTimeRef.current) < 0.8) {
        return;
      }
    }

    if (Date.now() < ignoreEventsUntilRef.current) {
      const remotePlaying = Boolean(videoPlayer.get("playing"));
      const remoteRate = Number(videoPlayer.get("playbackRate") || 1);
      if (
        (kind === "play" || kind === "pause") &&
        remotePlaying === playing
      ) {
        return;
      }
      if (kind === "rate" && Math.abs(remoteRate - el.playbackRate) < 0.01) {
        return;
      }
    }

    const doc = videoPlayer.doc;
    const commit = () => {
      videoPlayer.set("playing", playing);
      videoPlayer.set("currentTime", el.currentTime);
      videoPlayer.set("playbackRate", el.playbackRate);
      videoPlayer.set("updatedAt", Date.now());
      videoPlayer.set("updatedBy", user.username);
    };
    if (doc) doc.transact(commit);
    else commit();
  };

  const handleVideoLoadedData = () => {
    const el = videoRef.current;
    if (!el) return;
    const playing = Boolean(videoPlayer.get("playing"));
    const baseTime = Number(videoPlayer.get("currentTime") || 0);
    const updatedAt = Number(videoPlayer.get("updatedAt") || Date.now());
    const rate = Number(videoPlayer.get("playbackRate") || 1);
    const elapsed = playing
      ? Math.max(0, (Date.now() - updatedAt) / 1000) * rate
      : 0;
    const expectedTime = baseTime + elapsed;

    ignoreEventsUntilRef.current = Date.now() + 600;
    el.playbackRate = rate;
    if (expectedTime > 0.25) {
      suppressSeekRef.current = true;
      lastSyncedTimeRef.current = expectedTime;
      el.currentTime = expectedTime;
    }
    if (playing) {
      el.play()
        .then(() => setAutoplayBlocked(false))
        .catch(() => setAutoplayBlocked(true));
    }
  };

  const handleForceSyncPlay = () => {
    const el = videoRef.current;
    if (!el) return;
    el.play()
      .then(() => setAutoplayBlocked(false))
      .catch(() => {});
  };

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        width: "100%",
        height: "100%",
        minHeight: 0,
        background: "#0b0d10",
      }}
    >
      {/* Header */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          padding: "10px 14px",
          borderBottom: "1px solid rgba(255,255,255,0.08)",
          background: "rgba(255,255,255,0.02)",
          flexShrink: 0,
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <label className="btn btn-primary" style={{ cursor: "pointer" }}>
            <Upload size={14} /> Subir video
            <input
              type="file"
              accept="video/*"
              style={{ display: "none" }}
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) handleUploadVideo(f);
                e.target.value = "";
              }}
            />
          </label>

          <button
            type="button"
            className={`btn ${showLibrary ? "btn-active" : ""}`}
            onClick={() => setShowLibrary((v) => !v)}
          >
            <FolderOpen size={14} /> Videos ({library.length})
          </button>

          {activeEntry && (
            <span
              style={{
                fontSize: 12.5,
                color: "var(--text-secondary, #a1a1aa)",
                maxWidth: 260,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
              title={activeEntry.filename}
            >
              {activeEntry.filename}
            </span>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 12, color: "var(--text-muted, #71717a)" }}>
          {uploadProgress !== null && <span>Subiendo cifrado: {uploadProgress}%</span>}
          {downloadProgress !== null && <span>Descargando cifrado: {downloadProgress}%</span>}
          {syncInfo && <span>{syncInfo}</span>}
        </div>
      </div>

      {/* Body */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          position: "relative",
          overflow: "hidden",
        }}
      >
        {/* Library Drawer */}
        {showLibrary && (
          <aside
            style={{
              width: 280,
              flexShrink: 0,
              borderRight: "1px solid rgba(255,255,255,0.08)",
              background: "#11141a",
              overflowY: "auto",
              padding: 12,
              display: "flex",
              flexDirection: "column",
              gap: 8,
            }}
          >
            <div style={{ fontSize: 12, fontWeight: 600, color: "#a1a1aa", marginBottom: 4 }}>
              Videos guardados en la sala (E2EE)
            </div>
            {library.length === 0 ? (
              <div style={{ fontSize: 12, color: "#71717a" }}>
                Aún no hay videos subidos.
              </div>
            ) : (
              library.map((item) => {
                const isCurrent = item.id === activeVideoId;
                return (
                  <div
                    key={item.id}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      padding: "8px 10px",
                      borderRadius: 8,
                      background: isCurrent
                        ? "rgba(255,255,255,0.1)"
                        : "rgba(255,255,255,0.03)",
                      border: isCurrent
                        ? "1px solid rgba(255,255,255,0.22)"
                        : "1px solid rgba(255,255,255,0.06)",
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => selectVideo(item)}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        textAlign: "left",
                        background: "transparent",
                        border: "none",
                        color: "#f4f4f5",
                        cursor: "pointer",
                        padding: 0,
                      }}
                    >
                      <div
                        style={{
                          fontSize: 12.5,
                          fontWeight: 500,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {item.filename}
                      </div>
                      <div style={{ fontSize: 11, color: "#71717a", marginTop: 2 }}>
                        {formatBytes(item.size)} · {item.uploadedBy}
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => removeVideoFromLibrary(item.id)}
                      title="Quitar de la lista"
                      style={{
                        background: "transparent",
                        border: "none",
                        color: "#71717a",
                        cursor: "pointer",
                        padding: 4,
                      }}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                );
              })
            )}
          </aside>
        )}

        {/* Video Stage */}
        <div
          style={{
            flex: 1,
            minWidth: 0,
            minHeight: 0,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            padding: 16,
            position: "relative",
          }}
        >
          {autoplayBlocked && (
            <button
              type="button"
              className="btn btn-primary"
              onClick={handleForceSyncPlay}
              style={{
                position: "absolute",
                top: 16,
                zIndex: 5,
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
              }}
            >
              <Volume2 size={14} /> Clic para sincronizar reproducción
            </button>
          )}

          {videoUrl ? (
            <video
              ref={videoRef}
              src={videoUrl}
              controls
              onLoadedData={handleVideoLoadedData}
              onPlay={() => broadcastPlayerState(true, "play")}
              onPause={() => broadcastPlayerState(false, "pause")}
              onSeeked={() =>
                broadcastPlayerState(!videoRef.current?.paused, "seek")
              }
              onRateChange={() =>
                broadcastPlayerState(!videoRef.current?.paused, "rate")
              }
              style={{
                width: "100%",
                height: "100%",
                maxHeight: "100%",
                borderRadius: 10,
                background: "#000",
                outline: "none",
              }}
            />
          ) : (
            <div
              style={{
                textAlign: "center",
                color: "#71717a",
                maxWidth: 360,
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: 10,
              }}
            >
              <Film size={36} strokeWidth={1.5} />
              <div style={{ fontSize: 14, color: "#d4d4d8", fontWeight: 500 }}>
                {downloadProgress !== null
                  ? `Descifrando video (${downloadProgress}%)...`
                  : "Reproductor de video sincronizado (E2EE)"}
              </div>
              <div style={{ fontSize: 12.5, lineHeight: 1.5 }}>
                Sube un video o elige uno guardado en <strong>Videos</strong> para
                reproducirlo sincronizado con toda la sala.
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
