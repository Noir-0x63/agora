export interface UserInfo {
  id: string;
  username: string;
  publicKeyJwk: string;
  avatarBlobId?: string | null;
  createdAt?: number;
}

export interface RoomRecord {
  id: string;
  name: string;
  owner_id: string;
  created_at: number;
  wrapped_room_key: string;
  key_sender_id: string;
  key_epoch: number;
  sender_public_key_jwk?: string;
  member_count?: number;
}

export interface RoomMemberRecord {
  id: string;
  username: string;
  avatar_blob_id?: string | null;
  public_key_jwk: string;
  key_epoch: number;
}

export interface RoomKeyEpochRecord {
  key_epoch: number;
  wrapped_room_key: string;
  key_sender_id: string;
  sender_public_key_jwk: string;
}

export interface EncryptedEventRecord {
  id: number;
  senderId: string;
  senderUsername: string;
  type: "chat" | "sticker" | "image" | "chat_action" | "crdt_update" | "doc_share";
  keyEpoch: number;
  iv: number[];
  ciphertext: number[];
  createdAt: number;
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers || {}),
    },
    ...init,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Error ${res.status}`);
  }
  return data as T;
}

export const api = {
  me: () => apiJson<{ user: UserInfo }>("/api/auth/me"),

  register: (username: string, password: string, publicKeyJwk: string) =>
    apiJson<{ user: UserInfo }>("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({ username, password, publicKeyJwk }),
    }),

  login: (username: string, password: string) =>
    apiJson<{ user: UserInfo }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ username, password }),
    }),

  logout: () => apiJson<{ ok: boolean }>("/api/auth/logout", { method: "POST" }),

  changePassword: (currentPassword: string, newPassword: string) =>
    apiJson<{ ok: boolean }>("/api/auth/password", {
      method: "PATCH",
      body: JSON.stringify({ currentPassword, newPassword }),
    }),

  updateAvatar: (avatarBlobId: string | null) =>
    apiJson<{ ok: boolean; avatarBlobId: string | null }>("/api/auth/avatar", {
      method: "PATCH",
      body: JSON.stringify({ avatarBlobId }),
    }),

  searchUsers: (q: string) =>
    apiJson<{ users: UserInfo[] }>(`/api/users/search?q=${encodeURIComponent(q)}`),

  lookupUser: (username: string) =>
    apiJson<{ user: UserInfo }>(`/api/users/lookup?username=${encodeURIComponent(username)}`),

  listRooms: () => apiJson<{ rooms: RoomRecord[] }>("/api/rooms"),

  createRoom: (name: string, wrappedRoomKey: string) =>
    apiJson<{ room: RoomRecord }>("/api/rooms", {
      method: "POST",
      body: JSON.stringify({ name, wrappedRoomKey }),
    }),

  getRoom: (roomId: string) =>
    apiJson<{
      room: RoomRecord;
      members: RoomMemberRecord[];
      keyEpochs: RoomKeyEpochRecord[];
    }>(`/api/rooms/${roomId}`),

  renameRoom: (roomId: string, name: string) =>
    apiJson<{ ok: boolean; name: string }>(`/api/rooms/${roomId}`, {
      method: "PATCH",
      body: JSON.stringify({ name }),
    }),

  deleteRoom: (roomId: string) =>
    apiJson<{ ok: boolean }>(`/api/rooms/${roomId}`, {
      method: "DELETE",
    }),

  leaveRoom: (roomId: string) =>
    apiJson<{ ok: boolean }>(`/api/rooms/${roomId}/leave`, {
      method: "POST",
    }),

  addRoomMember: (roomId: string, targetUserId: string, wrappedRoomKey: string) =>
    apiJson<{ ok: boolean }>(`/api/rooms/${roomId}/members`, {
      method: "POST",
      body: JSON.stringify({ targetUserId, wrappedRoomKey }),
    }),

  rotateRoomKey: (
    roomId: string,
    payload: {
      kickUserId?: string;
      members: Array<{ userId: string; wrappedRoomKey: string }>;
      newEpoch: number;
      snapshot?: { iv: number[]; ciphertext: number[] };
    }
  ) =>
    apiJson<{ ok: boolean }>(`/api/rooms/${roomId}/rotate-key`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  getRoomEvents: (
    roomId: string,
    opts?: { scope?: "all" | "crdt" | "chat"; afterId?: number; beforeId?: number; limit?: number }
  ) => {
    const params = new URLSearchParams();
    if (opts?.scope) params.set("scope", opts.scope);
    if (opts?.afterId) params.set("afterId", String(opts.afterId));
    if (opts?.beforeId) params.set("beforeId", String(opts.beforeId));
    if (opts?.limit) params.set("limit", String(opts.limit));
    return apiJson<{ events: EncryptedEventRecord[]; hasMore: boolean }>(
      `/api/rooms/${roomId}/events?${params.toString()}`
    );
  },

  getRtcConfig: () => apiJson<{ iceServers: RTCIceServer[] }>("/api/rtc-config"),

  uploadEncryptedBlob(
    bytes: Uint8Array,
    onProgress?: (pct: number) => void
  ): Promise<{ blobId: string }> {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "/api/blobs");
      xhr.withCredentials = true;
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      if (onProgress) {
        xhr.upload.onprogress = (ev) => {
          if (ev.lengthComputable) {
            onProgress(Math.round((ev.loaded / ev.total) * 100));
          }
        };
      }
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            resolve(JSON.parse(xhr.responseText));
          } catch {
            reject(new Error("Respuesta inválida del servidor"));
          }
        } else {
          reject(new Error(xhr.responseText || `Error ${xhr.status}`));
        }
      };
      xhr.onerror = () => reject(new Error("Error de red al subir archivo"));
      xhr.send(bytes);
    });
  },

  async downloadEncryptedBlob(
    blobId: string,
    onProgress?: (pct: number) => void
  ): Promise<Uint8Array> {
    const res = await fetch(`/api/blobs/${encodeURIComponent(blobId)}`, {
      credentials: "include",
    });
    if (!res.ok) {
      throw new Error("No se pudo descargar el blob cifrado");
    }
    const contentLength = Number(res.headers.get("content-length") || "0");
    if (!res.body || !contentLength || !onProgress) {
      return new Uint8Array(await res.arrayBuffer());
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        received += value.length;
        onProgress(Math.min(100, Math.round((received / contentLength) * 100)));
      }
    }
    const out = new Uint8Array(received);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.length;
    }
    return out;
  },

  async uploadEncryptedVideo(
    bytes: Uint8Array,
    onProgress?: (pct: number) => void
  ): Promise<{ videoId: string; size: number }> {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "/api/videos");
      xhr.withCredentials = true;
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      if (onProgress) {
        xhr.upload.onprogress = (ev) => {
          if (ev.lengthComputable) {
            onProgress(Math.round((ev.loaded / ev.total) * 100));
          }
        };
      }
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            resolve(JSON.parse(xhr.responseText));
          } catch {
            reject(new Error("Respuesta inválida del servidor"));
          }
        } else {
          reject(new Error(xhr.responseText || `Error ${xhr.status}`));
        }
      };
      xhr.onerror = () => reject(new Error("Error de red al subir video"));
      xhr.send(new Blob([bytes as BlobPart]));
    });
  },

  async downloadEncryptedVideo(
    videoId: string,
    onProgress?: (pct: number) => void
  ): Promise<Uint8Array> {
    const res = await fetch(`/api/videos/${encodeURIComponent(videoId)}`, {
      credentials: "include",
    });
    if (!res.ok) {
      throw new Error("No se pudo descargar el video cifrado");
    }
    const contentLength = Number(res.headers.get("content-length") || "0");
    if (!res.body || !contentLength || !onProgress) {
      return new Uint8Array(await res.arrayBuffer());
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        received += value.length;
        onProgress(Math.min(100, Math.round((received / contentLength) * 100)));
      }
    }
    const out = new Uint8Array(received);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.length;
    }
    return out;
  },

  async deleteEncryptedVideo(videoId: string): Promise<{ ok: boolean }> {
    return apiJson(`/api/videos/${encodeURIComponent(videoId)}`, {
      method: "DELETE",
    });
  },

  async executeCode(
    roomId: string,
    language: string,
    code: string
  ): Promise<{
    stdout: string;
    stderr: string;
    exitCode: number | null;
    timedOut: boolean;
    durationMs: number;
    language: string;
  }> {
    return apiJson(`/api/rooms/${encodeURIComponent(roomId)}/execute`, {
      method: "POST",
      body: JSON.stringify({ language, code }),
    });
  },
};
