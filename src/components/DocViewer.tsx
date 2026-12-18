import React, { useEffect, useRef, useState } from "react";
import * as pdfjsLib from "pdfjs-dist";
import { marked } from "marked";
import DOMPurify from "dompurify";
import {
  FileUp,
  ChevronLeft,
  ChevronRight,
  Crown,
  Eye,
  MessageSquarePlus,
  ZoomIn,
  ZoomOut,
  Maximize2,
  FolderOpen,
  MapPin,
  Trash2,
  Edit3,
  Check,
  Code,
  FileText,
} from "lucide-react";
import type * as Y from "yjs";
import { api, UserInfo } from "../api/client";
import { decryptBytes, encryptBytes } from "../crypto/e2ee";
import type { DocAnnotation, DocLibraryEntry } from "../study/sync";
import { CodeEditor } from "./CodeEditor";
import { useToast } from "./ToastProvider";

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/build/pdf.worker.min.mjs",
  import.meta.url
).toString();

interface DocViewerProps {
  docViewer: Y.Map<any>;
  docLibrary: Y.Array<DocLibraryEntry>;
  annotations: Y.Array<DocAnnotation>;
  codeText: Y.Text;
  codeMeta: Y.Map<any>;
  roomId: string;
  roomKey: CryptoKey;
  keyRing: Map<number, CryptoKey>;
  user: UserInfo;
}

export const DocViewer: React.FC<DocViewerProps> = ({
  docViewer,
  docLibrary,
  annotations,
  codeText,
  codeMeta,
  roomId,
  roomKey,
  keyRing,
  user,
}) => {
  const { toast } = useToast();
  const [editorMode, setEditorMode] = useState<"doc" | "code">("doc");
  const [blobId, setBlobId] = useState<string | null>(null);
  const [filename, setFilename] = useState("");
  const [isMarkdown, setIsMarkdown] = useState(false);
  const [page, setPage] = useState(1);
  const [pageInput, setPageInput] = useState("1");
  const [numPages, setNumPages] = useState(1);
  const [scale, setScale] = useState(1.35);
  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [presenterId, setPresenterId] = useState<string | null>(null);
  const [presenterName, setPresenterName] = useState("");
  const [followGuide, setFollowGuide] = useState(true);
  const [mdHtml, setMdHtml] = useState("");
  const [progress, setProgress] = useState<number | null>(null);
  const [draggingOver, setDraggingOver] = useState(false);

  const [library, setLibrary] = useState<DocLibraryEntry[]>([]);
  const [showLibrary, setShowLibrary] = useState(false);
  const [pinMode, setPinMode] = useState(false);
  const [pendingPin, setPendingPin] = useState<{ x: number; y: number } | null>(null);
  const [noteInput, setNoteInput] = useState("");
  const [pageNotes, setPageNotes] = useState<DocAnnotation[]>([]);
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [editingNoteText, setEditingNoteText] = useState("");

  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const loadedBlobRef = useRef<string | null>(null);
  const renderTaskRef = useRef<pdfjsLib.RenderTask | null>(null);
  const scrollSyncTimerRef = useRef<number | null>(null);
  const programmaticScrollRef = useRef(false);

  const isPresenter = presenterId === user.id;

  // Biblioteca compartida de documentos
  useEffect(() => {
    const syncLib = () => setLibrary(docLibrary.toArray());
    syncLib();
    docLibrary.observe(syncLib);
    return () => docLibrary.unobserve(syncLib);
  }, [docLibrary]);

  // Estado compartido del visor (scroll normalizado 0..1)
  useEffect(() => {
    const syncState = () => {
      const nextBlob = (docViewer.get("blobId") as string) || null;
      const nextName = (docViewer.get("filename") as string) || "";
      const nextIsMd = Boolean(docViewer.get("isMarkdown"));
      const nextPage = Number(docViewer.get("page") || 1);
      const nextPresenter = (docViewer.get("presenterId") as string) || null;
      const nextPresenterName = (docViewer.get("presenterName") as string) || "";
      const nextScrollRatio = Number(docViewer.get("scrollRatio") || 0);

      setBlobId(nextBlob);
      setFilename(nextName);
      setIsMarkdown(nextIsMd);
      setPresenterId(nextPresenter);
      setPresenterName(nextPresenterName);

      if (followGuide && nextPresenter !== user.id) {
        setPage(nextPage);
        setPageInput(String(nextPage));
        if (scrollRef.current) {
          const maxScroll = Math.max(
            0,
            scrollRef.current.scrollHeight - scrollRef.current.clientHeight
          );
          programmaticScrollRef.current = true;
          scrollRef.current.scrollTop = nextScrollRatio * maxScroll;
          requestAnimationFrame(() => {
            programmaticScrollRef.current = false;
          });
        }
      }
    };

    syncState();
    docViewer.observe(syncState);
    return () => docViewer.unobserve(syncState);
  }, [docViewer, followGuide, user.id]);

  // Anotaciones filtradas por documento y página
  useEffect(() => {
    const syncNotes = () => {
      setPageNotes(
        annotations
          .toArray()
          .filter((a) => (!a.blobId || a.blobId === blobId) && a.page === page)
      );
    };
    syncNotes();
    annotations.observe(syncNotes);
    return () => annotations.unobserve(syncNotes);
  }, [annotations, blobId, page]);

  // Atajos de teclado ← / →
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT")
      ) {
        return;
      }
      if (!blobId || isMarkdown) return;
      if (e.key === "ArrowLeft") changePage(page - 1);
      if (e.key === "ArrowRight") changePage(page + 1);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [blobId, isMarkdown, page, numPages, isPresenter]);

  const decryptBlobWithKeyRing = async (packed: Uint8Array): Promise<Uint8Array> => {
    const iv = packed.slice(0, 12);
    const ciphertext = packed.slice(12);
    const keys = [roomKey, ...Array.from(keyRing.values()).filter((k) => k !== roomKey)];
    for (const key of keys) {
      try {
        return await decryptBytes(key, iv, ciphertext);
      } catch {
        // probar siguiente época
      }
    }
    throw new Error("No tienes la llave para descifrar este documento.");
  };

  // Descargar y descifrar el blob activo
  useEffect(() => {
    if (!blobId || loadedBlobRef.current === blobId) return;
    loadedBlobRef.current = blobId;
    setProgress(5);

    let cancelled = false;

    (async () => {
      try {
        const packed = await api.downloadEncryptedBlob(blobId, (pct) => {
          if (!cancelled) setProgress(pct);
        });
        if (cancelled) return;
        const plain = await decryptBlobWithKeyRing(packed);
        if (cancelled) return;

        if (isMarkdown) {
          const text = new TextDecoder().decode(plain);
          const rawHtml = await marked.parse(text);
          if (!cancelled) {
            setMdHtml(DOMPurify.sanitize(rawHtml));
            setPdfDoc(null);
            setNumPages(1);
          }
        } else {
          const loadingTask = pdfjsLib.getDocument({
            data: plain,
            isEvalSupported: false,
          });
          const pdf = await loadingTask.promise;
          if (!cancelled) {
            setPdfDoc(pdf);
            setNumPages(pdf.numPages);
          }
        }
      } catch (err: any) {
        if (!cancelled) {
          loadedBlobRef.current = null;
          toast(err.message || "Error al abrir el documento", "error");
        }
      } finally {
        if (!cancelled) setProgress(null);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [blobId, isMarkdown]);

  // Renderizar página PDF cancelando cualquier render anterior en curso
  useEffect(() => {
    if (!pdfDoc || isMarkdown) return;
    const canvas = canvasRef.current;
    if (!canvas) return;

    let cancelled = false;

    const runRender = async () => {
      if (renderTaskRef.current) {
        try {
          renderTaskRef.current.cancel();
        } catch {
          // ignore
        }
        renderTaskRef.current = null;
      }

      const clamped = Math.max(1, Math.min(page, pdfDoc.numPages));
      const pdfPage = await pdfDoc.getPage(clamped);
      if (cancelled) return;

      const viewport = pdfPage.getViewport({ scale });
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      canvas.width = viewport.width;
      canvas.height = viewport.height;

      const task = pdfPage.render({ canvasContext: ctx, viewport });
      renderTaskRef.current = task;

      try {
        await task.promise;
      } catch (err: any) {
        if (err?.name === "RenderingCancelledException") return;
        throw err;
      } finally {
        if (renderTaskRef.current === task) renderTaskRef.current = null;
      }

      if (cancelled) return;

      // Capa de texto seleccionable
      const textLayer = textLayerRef.current;
      if (textLayer) {
        textLayer.innerHTML = "";
        textLayer.style.width = `${viewport.width}px`;
        textLayer.style.height = `${viewport.height}px`;
        const textContent = await pdfPage.getTextContent();
        if (cancelled) return;
        for (const item of textContent.items as any[]) {
          if (!item.str) continue;
          const tx = pdfjsLib.Util.transform(viewport.transform, item.transform);
          const fontHeight = Math.hypot(tx[2], tx[3]);
          const span = document.createElement("span");
          span.textContent = item.str;
          span.style.left = `${tx[4]}px`;
          span.style.top = `${tx[5] - fontHeight}px`;
          span.style.fontSize = `${fontHeight}px`;
          textLayer.appendChild(span);
        }
      }
    };

    runRender().catch(() => {});

    return () => {
      cancelled = true;
      if (renderTaskRef.current) {
        try {
          renderTaskRef.current.cancel();
        } catch {
          // ignore
        }
      }
    };
  }, [pdfDoc, page, scale, isMarkdown]);

  useEffect(() => {
    return () => {
      if (scrollSyncTimerRef.current !== null) {
        window.clearTimeout(scrollSyncTimerRef.current);
      }
    };
  }, []);

  const uploadFile = async (file: File) => {
    setProgress(1);
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      const { iv, ciphertext } = await encryptBytes(roomKey, buf);
      const packed = new Uint8Array(iv.length + ciphertext.length);
      packed.set(iv, 0);
      packed.set(ciphertext, iv.length);

      const { blobId: newBlobId } = await api.uploadEncryptedBlob(packed, (pct) =>
        setProgress(pct)
      );
      const md = /\.(md|markdown|txt)$/i.test(file.name);

      docViewer.doc?.transact(() => {
        docLibrary.push([
          {
            blobId: newBlobId,
            filename: file.name,
            isMarkdown: md,
            uploadedBy: user.username,
            uploadedAt: Date.now(),
          },
        ]);
        docViewer.set("blobId", newBlobId);
        docViewer.set("filename", file.name);
        docViewer.set("isMarkdown", md);
        docViewer.set("page", 1);
        docViewer.set("scrollRatio", 0);
        docViewer.set("presenterId", user.id);
        docViewer.set("presenterName", user.username);
      });
      setPage(1);
      setPageInput("1");
      toast(`"${file.name}" compartido con cifrado E2EE`, "success");
    } catch (err: any) {
      toast(err.message || "Error subiendo documento", "error");
    } finally {
      setProgress(null);
    }
  };

  const openLibraryDoc = (entry: DocLibraryEntry) => {
    docViewer.doc?.transact(() => {
      docViewer.set("blobId", entry.blobId);
      docViewer.set("filename", entry.filename);
      docViewer.set("isMarkdown", entry.isMarkdown);
      docViewer.set("page", 1);
      docViewer.set("scrollRatio", 0);
      docViewer.set("presenterId", user.id);
      docViewer.set("presenterName", user.username);
    });
    setPage(1);
    setPageInput("1");
    setShowLibrary(false);
  };

  const changePage = (next: number) => {
    const clamped = Math.max(1, Math.min(next, numPages));
    setPage(clamped);
    setPageInput(String(clamped));
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    if (isPresenter) {
      docViewer.doc?.transact(() => {
        docViewer.set("page", clamped);
        docViewer.set("scrollRatio", 0);
      });
    }
  };

  const handleScroll = () => {
    if (!isPresenter || programmaticScrollRef.current || !scrollRef.current) return;
    if (scrollSyncTimerRef.current !== null) return;
    scrollSyncTimerRef.current = window.setTimeout(() => {
      scrollSyncTimerRef.current = null;
      const el = scrollRef.current;
      if (!el) return;
      const maxScroll = Math.max(1, el.scrollHeight - el.clientHeight);
      docViewer.set("scrollRatio", el.scrollTop / maxScroll);
    }, 120);
  };

  const handleFitWidth = async () => {
    if (!pdfDoc || !scrollRef.current) return;
    const pdfPage = await pdfDoc.getPage(page);
    const vp = pdfPage.getViewport({ scale: 1 });
    const avail = Math.max(300, scrollRef.current.clientWidth - 64);
    setScale(Math.max(0.5, Math.min(3, avail / vp.width)));
  };

  const toggleFullscreen = () => {
    if (!containerRef.current) return;
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else {
      containerRef.current.requestFullscreen().catch(() => {});
    }
  };

  const addAnnotation = (e: React.FormEvent) => {
    e.preventDefault();
    if (!noteInput.trim() || !blobId) return;
    annotations.push([
      {
        id: crypto.randomUUID(),
        blobId,
        page,
        x: pendingPin?.x,
        y: pendingPin?.y,
        text: noteInput.trim(),
        color: "var(--text-primary)",
        author: user.username,
        createdAt: Date.now(),
      },
    ]);
    setNoteInput("");
    setPendingPin(null);
    setPinMode(false);
  };

  const deleteAnnotation = (id: string) => {
    const idx = annotations.toArray().findIndex((a) => a.id === id);
    if (idx >= 0) annotations.delete(idx, 1);
  };

  const saveEditedAnnotation = (id: string) => {
    const list = annotations.toArray();
    const idx = list.findIndex((a) => a.id === id);
    if (idx >= 0 && editingNoteText.trim()) {
      const updated = { ...list[idx], text: editingNoteText.trim() };
      annotations.doc?.transact(() => {
        annotations.delete(idx, 1);
        annotations.insert(idx, [updated]);
      });
    }
    setEditingNoteId(null);
  };

  return (
    <div
      ref={containerRef}
      className="doc-viewer"
      onDragOver={(e) => {
        e.preventDefault();
        setDraggingOver(true);
      }}
      onDragLeave={() => setDraggingOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDraggingOver(false);
        const f = e.dataTransfer.files?.[0];
        if (f) uploadFile(f);
      }}
    >
      <div className="doc-header">
        <div className="topbar-group">
          <button
            type="button"
            className={`btn ${editorMode === "code" ? "btn-primary" : ""}`}
            onClick={() =>
              setEditorMode((m) => (m === "doc" ? "code" : "doc"))
            }
            title={
              editorMode === "doc"
                ? "Cambiar a editor de código"
                : "Volver a modo documento"
            }
          >
            {editorMode === "doc" ? <Code size={14} /> : <FileText size={14} />}
            {editorMode === "doc" ? "Modo Código" : "Modo Documento"}
          </button>
          {editorMode === "doc" && (
          <label className="btn btn-primary" style={{ cursor: "pointer" }}>
            <FileUp size={14} /> Subir PDF / MD
            <input
              type="file"
              accept=".pdf,.md,.markdown,.txt"
              style={{ display: "none" }}
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) uploadFile(f);
                e.target.value = "";
              }}
            />
          </label>
          )}

          <button
            className={`btn ${showLibrary ? "btn-active" : ""}`}
            onClick={() => setShowLibrary((v) => !v)}
            title="Biblioteca de documentos de la sala"
          >
            <FolderOpen size={14} /> Archivos ({library.length})
          </button>

          {filename && (
            <span
              style={{
                fontSize: 12.5,
                color: "var(--text-secondary)",
                maxWidth: 180,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
              title={filename}
            >
              {filename}
            </span>
          )}
        </div>

        <div className="topbar-group">
          {!isMarkdown && blobId && (
            <>
              <button
                className="btn btn-icon"
                onClick={() => changePage(page - 1)}
                disabled={page <= 1}
                title="Página anterior (←)"
              >
                <ChevronLeft size={14} />
              </button>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const num = Number(pageInput);
                  if (!Number.isNaN(num)) changePage(num);
                }}
                style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
              >
                <input
                  className="input"
                  value={pageInput}
                  onChange={(e) => setPageInput(e.target.value)}
                  style={{
                    width: 44,
                    padding: "4px 6px",
                    textAlign: "center",
                    fontFamily: "var(--font-mono)",
                    fontSize: 12,
                  }}
                />
                <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>/ {numPages}</span>
              </form>
              <button
                className="btn btn-icon"
                onClick={() => changePage(page + 1)}
                disabled={page >= numPages}
                title="Página siguiente (→)"
              >
                <ChevronRight size={14} />
              </button>

              <div className="divider-v" />

              <button
                className="btn btn-icon"
                onClick={() => setScale((s) => Math.max(0.5, +(s - 0.2).toFixed(2)))}
                title="Alejar"
              >
                <ZoomOut size={14} />
              </button>
              <button
                className="btn"
                style={{ padding: "5px 8px", fontSize: 11.5 }}
                onClick={handleFitWidth}
                title="Ajustar al ancho"
              >
                {Math.round(scale * 100)}%
              </button>
              <button
                className="btn btn-icon"
                onClick={() => setScale((s) => Math.min(3, +(s + 0.2).toFixed(2)))}
                title="Acercar"
              >
                <ZoomIn size={14} />
              </button>

              <button
                className={`btn btn-icon ${pinMode ? "btn-active" : ""}`}
                onClick={() => setPinMode((v) => !v)}
                title="Colocar pin de anotación sobre la página"
              >
                <MapPin size={14} />
              </button>
            </>
          )}

          <button className="btn btn-icon" onClick={toggleFullscreen} title="Pantalla completa">
            <Maximize2 size={14} />
          </button>

          <button
            className={`btn ${isPresenter ? "btn-active" : ""}`}
            onClick={() => {
              docViewer.doc?.transact(() => {
                docViewer.set("presenterId", user.id);
                docViewer.set("presenterName", user.username);
                docViewer.set("page", page);
              });
            }}
          >
            <Crown size={14} /> {isPresenter ? "Eres guía" : "Ser guía"}
          </button>

          {!isPresenter && presenterId && (
            <button
              className={`btn ${followGuide ? "btn-active" : ""}`}
              onClick={() => setFollowGuide((v) => !v)}
            >
              <Eye size={14} /> {followGuide ? `Siguiendo a ${presenterName}` : "Vista libre"}
            </button>
          )}
        </div>
      </div>

      {progress !== null && (
        <div style={{ padding: "6px 14px", background: "var(--bg-subtle)", flexShrink: 0 }}>
          <div className="progress-bar">
            <div className="progress-fill" style={{ width: `${progress}%` }} />
          </div>
        </div>
      )}

      {showLibrary && (
        <div
          style={{
            padding: "10px 14px",
            borderBottom: "var(--glass-border)",
            background: "var(--bg-elevated)",
            display: "flex",
            gap: 8,
            flexWrap: "wrap",
            flexShrink: 0,
          }}
        >
          {library.length === 0 ? (
            <span style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>
              Aún no se han subido documentos en esta sala.
            </span>
          ) : (
            library.map((entry) => (
              <button
                key={entry.blobId}
                className={`btn ${entry.blobId === blobId ? "btn-active" : ""}`}
                onClick={() => openLibraryDoc(entry)}
              >
                {entry.filename}
                <span style={{ fontSize: 11, color: "var(--text-secondary)" }}>
                  ({entry.uploadedBy})
                </span>
              </button>
            ))
          )}
        </div>
      )}

      {editorMode === "code" ? (
        <div className="doc-body">
          <CodeEditor
            roomId={roomId}
            codeText={codeText}
            codeMeta={codeMeta}
            username={user.username}
          />
        </div>
      ) : (
      <div className="doc-body">
        {draggingOver && (
          <div
            style={{
              position: "absolute",
              inset: 12,
              borderRadius: 14,
              border: "2px dashed var(--accent)",
              background: "rgba(255, 255, 255, 0.10)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              zIndex: 30,
              pointerEvents: "none",
              fontSize: 16,
              fontWeight: 500,
            }}
          >
            Suelta tu archivo PDF o Markdown aquí para cifrarlo y compartirlo
          </div>
        )}

        <div ref={scrollRef} className="doc-scroll" onScroll={handleScroll}>
          {!blobId && progress === null && (
            <div style={{ textAlign: "center", marginTop: 72, color: "var(--text-secondary)" }}>
              <p style={{ marginBottom: 6 }}>
                Arrastra un PDF o Markdown aquí, o usa el botón <strong>Subir PDF / MD</strong>.
              </p>
              <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                Se cifra en tu navegador con AES-256-GCM antes de enviarse (máx. 50 MB).
              </span>
            </div>
          )}

          {blobId && !isMarkdown && (
            <div
              className="pdf-page-wrap"
              style={{ cursor: pinMode ? "crosshair" : "default" }}
              onClick={(e) => {
                if (!pinMode) return;
                const rect = e.currentTarget.getBoundingClientRect();
                setPendingPin({
                  x: (e.clientX - rect.left) / rect.width,
                  y: (e.clientY - rect.top) / rect.height,
                });
              }}
            >
              <canvas ref={canvasRef} style={{ display: "block" }} />
              <div
                ref={textLayerRef}
                className="pdf-text-layer"
                style={{ pointerEvents: pinMode ? "none" : "auto" }}
              />
              {pageNotes.map((a, idx) =>
                typeof a.x === "number" && typeof a.y === "number" ? (
                  <div
                    key={a.id}
                    className="pdf-pin"
                    style={{ left: `${a.x * 100}%`, top: `${a.y * 100}%` }}
                    title={`${a.author}: ${a.text}`}
                  >
                    {idx + 1}
                  </div>
                ) : null
              )}
              {pendingPin && (
                <div
                  className="pdf-pin"
                  style={{
                    left: `${pendingPin.x * 100}%`,
                    top: `${pendingPin.y * 100}%`,
                    background: "var(--warning)",
                  }}
                >
                  +
                </div>
              )}
            </div>
          )}

          {blobId && isMarkdown && (
            <div
              className="notes-preview glass-panel"
              style={{ width: "100%", maxWidth: 800, height: "auto", margin: "0 auto", flexShrink: 0 }}
              dangerouslySetInnerHTML={{ __html: mdHtml }}
            />
          )}
        </div>

        {/* Panel lateral de anotaciones */}
        {blobId && (
          <aside
            style={{
              width: 270,
              flexShrink: 0,
              borderLeft: "var(--glass-border)",
              background: "var(--bg-subtle)",
              display: "flex",
              flexDirection: "column",
              padding: 12,
              gap: 10,
              minHeight: 0,
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong style={{ fontSize: 13 }}>Anotaciones (Pág. {page})</strong>
              {pendingPin && (
                <span style={{ fontSize: 11, color: "var(--warning)" }}>Pin listo</span>
              )}
            </div>
            <div
              style={{
                flex: 1,
                minHeight: 0,
                overflowY: "auto",
                display: "flex",
                flexDirection: "column",
                gap: 8,
              }}
            >
              {pageNotes.length === 0 ? (
                <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                  Sin notas en esta página. Activa el botón de pin para anclar una nota a un punto exacto.
                </span>
              ) : (
                pageNotes.map((a, idx) => (
                  <div
                    key={a.id}
                    style={{
                      padding: 8,
                      borderRadius: 8,
                      background: "rgba(255,255,255,0.04)",
                      borderLeft: `3px solid ${a.color}`,
                      fontSize: 12.5,
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        fontSize: 11,
                        color: "var(--text-secondary)",
                        marginBottom: 4,
                      }}
                    >
                      <span>
                        {typeof a.x === "number" ? `#${idx + 1} · ` : ""}
                        {a.author}
                      </span>
                      <div style={{ display: "flex", gap: 4 }}>
                        <button
                          className="btn btn-icon btn-ghost"
                          style={{ padding: 2 }}
                          onClick={() => {
                            setEditingNoteId(a.id);
                            setEditingNoteText(a.text);
                          }}
                          title="Editar"
                        >
                          <Edit3 size={12} />
                        </button>
                        <button
                          className="btn btn-icon btn-ghost"
                          style={{ padding: 2 }}
                          onClick={() => deleteAnnotation(a.id)}
                          title="Eliminar"
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </div>
                    {editingNoteId === a.id ? (
                      <div style={{ display: "flex", gap: 4 }}>
                        <input
                          className="input"
                          style={{ fontSize: 12, padding: "4px 6px" }}
                          value={editingNoteText}
                          onChange={(e) => setEditingNoteText(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") saveEditedAnnotation(a.id);
                          }}
                        />
                        <button
                          className="btn btn-icon btn-primary"
                          style={{ padding: 4 }}
                          onClick={() => saveEditedAnnotation(a.id)}
                        >
                          <Check size={12} />
                        </button>
                      </div>
                    ) : (
                      <div>{a.text}</div>
                    )}
                  </div>
                ))
              )}
            </div>
            <form onSubmit={addAnnotation} style={{ display: "flex", gap: 6 }}>
              <input
                className="input"
                placeholder={pendingPin ? "Nota para el pin..." : "Anotar página..."}
                value={noteInput}
                onChange={(e) => setNoteInput(e.target.value)}
                style={{ fontSize: 12, padding: "7px 9px" }}
              />
              <button type="submit" className="btn btn-icon btn-primary" title="Agregar nota">
                <MessageSquarePlus size={14} />
              </button>
            </form>
          </aside>
        )}
      </div>
      )}
    </div>
  );
};
