import * as Y from "yjs";
import { encryptBytes, decryptBytes } from "../crypto/e2ee";
import type { ReconnectingSocket } from "./wsClient";

export interface StrokePoint {
  x: number;
  y: number;
  p?: number; // presión 0..1
}

export type WhiteboardItemType =
  | "pen"
  | "highlighter"
  | "line"
  | "rect"
  | "ellipse"
  | "arrow"
  | "text";

export interface WhiteboardItem {
  id: string;
  kind: WhiteboardItemType;
  points: StrokePoint[];
  color: string;
  width: number;
  opacity?: number;
  text?: string;
}

export interface DocLibraryEntry {
  blobId: string;
  filename: string;
  isMarkdown: boolean;
  uploadedBy: string;
  uploadedAt: number;
}

export interface DocAnnotation {
  id: string;
  blobId: string;
  page: number;
  x?: number; // 0..1 pin opcional sobre la página
  y?: number; // 0..1 pin opcional sobre la página
  text: string;
  color: string;
  author: string;
  createdAt: number;
}

export interface FlashcardItem {
  id: string;
  front: string;
  back: string;
}

export interface VideoLibraryEntry {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  iv: number[];
  keyEpoch: number;
  uploadedBy: string;
  uploadedAt: number;
}

export interface StudyRoomState {
  doc: Y.Doc;
  strokes: Y.Array<WhiteboardItem>;
  docViewer: Y.Map<any>;
  codeText: Y.Text;
  codeMeta: Y.Map<any>;
  videoPlayer: Y.Map<any>;
  videoLibrary: Y.Array<VideoLibraryEntry>;
  docLibrary: Y.Array<DocLibraryEntry>;
  annotations: Y.Array<DocAnnotation>;
  notes: Y.Text;
  pomodoro: Y.Map<any>;
  flashcards: Y.Array<FlashcardItem>;
  applyEncryptedUpdate: (
    iv: number[],
    ciphertext: number[],
    keyEpoch?: number
  ) => Promise<void>;
  updateActiveKey: (newKey: CryptoKey, newEpoch: number) => void;
  setKeyRing: (keys: Map<number, CryptoKey>) => void;
  destroy: () => void;
}

export function createStudySync(
  initialKey: CryptoKey,
  initialEpoch: number,
  initialKeyRing: Map<number, CryptoKey>,
  ws: ReconnectingSocket,
  roomId: string
): StudyRoomState {
  const doc = new Y.Doc();
  let activeKey = initialKey;
  let activeEpoch = initialEpoch;
  let keyRing = new Map<number, CryptoKey>(initialKeyRing);
  keyRing.set(initialEpoch, initialKey);

  const onLocalUpdate = async (update: Uint8Array, origin: unknown) => {
    if (origin === "remote" || origin === "history") return;
    if (!ws.isOpen()) return;
    const { iv, ciphertext } = await encryptBytes(activeKey, update);
    ws.send({
      type: "crdt_update",
      roomId,
      keyEpoch: activeEpoch,
      iv: Array.from(iv),
      ciphertext: Array.from(ciphertext),
    });
  };

  doc.on("update", onLocalUpdate);

  const applyEncryptedUpdate = async (
    iv: number[],
    ciphertext: number[],
    keyEpoch?: number,
    origin = "remote"
  ) => {
    const candidateKeys: CryptoKey[] = [];
    if (keyEpoch && keyRing.has(keyEpoch)) {
      candidateKeys.push(keyRing.get(keyEpoch)!);
    }
    if (!candidateKeys.includes(activeKey)) {
      candidateKeys.push(activeKey);
    }
    for (const k of keyRing.values()) {
      if (!candidateKeys.includes(k)) candidateKeys.push(k);
    }

    for (const key of candidateKeys) {
      try {
        const plain = await decryptBytes(key, new Uint8Array(iv), new Uint8Array(ciphertext));
        Y.applyUpdate(doc, plain, origin);
        return;
      } catch {
        // Probar siguiente llave del llavero
      }
    }
  };

  const unsubscribe = ws.onMessage(async (msg) => {
    if (msg.type !== "crdt_update" || msg.roomId !== roomId) return;
    await applyEncryptedUpdate(msg.iv, msg.ciphertext, msg.keyEpoch, "remote");
  });

  return {
    doc,
    strokes: doc.getArray<WhiteboardItem>("whiteboard_strokes"),
    docViewer: doc.getMap("doc_viewer"),
    codeText: doc.getText("code_editor"),
    codeMeta: doc.getMap("code_meta"),
    videoPlayer: doc.getMap("video_player"),
    videoLibrary: doc.getArray<VideoLibraryEntry>("video_library"),
    docLibrary: doc.getArray<DocLibraryEntry>("doc_library"),
    annotations: doc.getArray<DocAnnotation>("doc_annotations"),
    notes: doc.getText("shared_notes"),
    pomodoro: doc.getMap("pomodoro"),
    flashcards: doc.getArray<FlashcardItem>("flashcards"),
    applyEncryptedUpdate: (iv, ciphertext, keyEpoch) =>
      applyEncryptedUpdate(iv, ciphertext, keyEpoch, "history"),
    updateActiveKey: (newKey, newEpoch) => {
      activeKey = newKey;
      activeEpoch = newEpoch;
      keyRing.set(newEpoch, newKey);
    },
    setKeyRing: (keys) => {
      keyRing = new Map(keys);
      keyRing.set(activeEpoch, activeKey);
    },
    destroy: () => {
      doc.off("update", onLocalUpdate);
      unsubscribe();
      doc.destroy();
    },
  };
}
