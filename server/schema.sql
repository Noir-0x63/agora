PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,                  -- UUIDv4/v7 inmutable
  username TEXT UNIQUE NOT NULL COLLATE NOCASE,
  password_hash TEXT NOT NULL,          -- scrypt
  avatar_blob_id TEXT,
  public_key_jwk TEXT NOT NULL,         -- Llave pública ECDH P-256
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS room_members (
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  wrapped_room_key TEXT NOT NULL,       -- Llave AES actual de la sala cifrada con ECDH
  key_sender_id TEXT NOT NULL,          -- Quién envolvió la llave
  key_epoch INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (room_id, user_id)
);

-- Historial de llaves por época para que los miembros que permanecen sigan descifrando el pasado tras una rotación
CREATE TABLE IF NOT EXISTS room_key_epochs (
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key_epoch INTEGER NOT NULL,
  wrapped_room_key TEXT NOT NULL,
  key_sender_id TEXT NOT NULL,
  PRIMARY KEY (room_id, user_id, key_epoch)
);

-- Historial cifrado: mensajes de texto, imágenes, stickers, acciones de chat y deltas/snapshots CRDT
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  sender_id TEXT NOT NULL REFERENCES users(id),
  event_type TEXT NOT NULL,             -- 'chat' | 'sticker' | 'image' | 'chat_action' | 'crdt_update' | 'doc_share'
  key_epoch INTEGER NOT NULL DEFAULT 1,
  iv BLOB NOT NULL,                     -- 12 bytes
  ciphertext BLOB NOT NULL,             -- Payload cifrado (el servidor no puede leerlo)
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_room_time ON events(room_id, id DESC);

CREATE TABLE IF NOT EXISTS videos (
  id TEXT PRIMARY KEY,
  uploader_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (uploader_id) REFERENCES users(id) ON DELETE CASCADE
);
