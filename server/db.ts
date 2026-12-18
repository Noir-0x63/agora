import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

const DATA_DIR = path.resolve(process.env.DATA_DIR || "./data");
export const BLOB_DIR = path.join(DATA_DIR, "blobs");
export const VIDEO_DIR = path.join(DATA_DIR, "videos");

fs.mkdirSync(BLOB_DIR, { recursive: true });
fs.mkdirSync(VIDEO_DIR, { recursive: true });

const dbPath = path.join(DATA_DIR, "study.db");
export const db = new Database(dbPath);

db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

const schemaCandidates = [
  path.resolve(process.cwd(), "server/schema.sql"),
  path.resolve(path.dirname(new URL(import.meta.url).pathname), "../server/schema.sql"),
];
const schemaPath = schemaCandidates.find((p) => fs.existsSync(p));
if (!schemaPath) {
  throw new Error("Could not locate server/schema.sql");
}

db.exec(fs.readFileSync(schemaPath, "utf8"));

// Migración automática si existe una base de datos de una versión anterior
const eventCols = db.prepare("PRAGMA table_info(events)").all() as Array<{ name: string }>;
if (!eventCols.some((c) => c.name === "key_epoch")) {
  db.exec("ALTER TABLE events ADD COLUMN key_epoch INTEGER NOT NULL DEFAULT 1;");
}

// Backfill de room_key_epochs para miembros creados antes de v2
db.exec(`
  INSERT OR IGNORE INTO room_key_epochs (room_id, user_id, key_epoch, wrapped_room_key, key_sender_id)
  SELECT room_id, user_id, key_epoch, wrapped_room_key, key_sender_id FROM room_members;
`);
