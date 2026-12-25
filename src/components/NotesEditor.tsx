import React, { useEffect, useRef, useState } from "react";
import * as Y from "yjs";
import { marked } from "marked";
import katex from "katex";
import DOMPurify from "dompurify";
import {
  Bold,
  Italic,
  Code,
  Heading2,
  List,
  Sigma,
  Undo2,
  Redo2,
  Download,
  Printer,
  Columns2,
  FileCode2,
  Eye,
} from "lucide-react";
import type { ReconnectingSocket } from "../study/wsClient";
import { useToast } from "./ToastProvider";

interface NotesEditorProps {
  notesText: Y.Text;
  ws: ReconnectingSocket;
  roomId: string;
}

export function renderMarkdownWithLatex(source: string): string {
  const mathTokens: string[] = [];

  // Extraer bloques $$...$$ y en línea $...$ antes de Markdown para que _ * \\ no se corrompan
  const protectedDisplay = source.replace(/\$\$([\s\S]+?)\$\$/g, (_, expr) => {
    const idx = mathTokens.length;
    try {
      mathTokens.push(
        katex.renderToString(expr.trim(), {
          displayMode: true,
          throwOnError: false,
          trust: false,
        })
      );
    } catch {
      mathTokens.push(expr);
    }
    return `@@KATEX_TOKEN_${idx}@@`;
  });

  const protectedAll = protectedDisplay.replace(/\$([^\n$]+?)\$/g, (_, expr) => {
    const idx = mathTokens.length;
    try {
      mathTokens.push(
        katex.renderToString(expr.trim(), {
          displayMode: false,
          throwOnError: false,
          trust: false,
        })
      );
    } catch {
      mathTokens.push(expr);
    }
    return `@@KATEX_TOKEN_${idx}@@`;
  });

  const rawHtml = marked.parse(protectedAll, { async: false }) as string;
  const combinedHtml = rawHtml.replace(/@@KATEX_TOKEN_(\d+)@@/g, (_, idxStr) => {
    return mathTokens[Number(idxStr)] ?? "";
  });

  // Sanitizar SIEMPRE como paso final para impedir escape de atributos o mXSS tras sustituir KaTeX
  return DOMPurify.sanitize(combinedHtml);
}

export const NotesEditor: React.FC<NotesEditorProps> = ({ notesText, ws, roomId }) => {
  const { toast } = useToast();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const undoManagerRef = useRef<Y.UndoManager | null>(null);

  const [value, setValue] = useState(() => notesText.toString());
  const [viewMode, setViewMode] = useState<"split" | "editor" | "preview">("split");
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  const [activeEditors, setActiveEditors] = useState<Map<string, { username: string; ts: number }>>(
    new Map()
  );
  const lastPresenceSent = useRef(0);

  useEffect(() => {
    const um = new Y.UndoManager(notesText, { captureTimeout: 400 });
    undoManagerRef.current = um;
    const syncFlags = () => {
      setCanUndo(um.undoStack.length > 0);
      setCanRedo(um.redoStack.length > 0);
    };
    syncFlags();
    um.on("stack-item-added", syncFlags);
    um.on("stack-item-popped", syncFlags);
    um.on("stack-cleared", syncFlags);
    return () => {
      um.destroy();
      undoManagerRef.current = null;
    };
  }, [notesText]);

  // Preservar posición del cursor ante cambios remotos
  useEffect(() => {
    const observer = (ev: Y.YTextEvent) => {
      const ta = textareaRef.current;
      const nextText = notesText.toString();
      if (!ta || ev.transaction.local) {
        setValue(nextText);
        return;
      }

      let selStart = ta.selectionStart;
      let selEnd = ta.selectionEnd;
      let idx = 0;

      for (const delta of ev.delta) {
        if (delta.retain) {
          idx += delta.retain;
        } else if (delta.insert) {
          const insLen = typeof delta.insert === "string" ? delta.insert.length : 1;
          if (idx <= selStart) selStart += insLen;
          if (idx <= selEnd) selEnd += insLen;
          idx += insLen;
        } else if (delta.delete) {
          const delLen = delta.delete;
          if (idx < selStart) selStart = Math.max(idx, selStart - delLen);
          if (idx < selEnd) selEnd = Math.max(idx, selEnd - delLen);
        }
      }

      setValue(nextText);
      requestAnimationFrame(() => {
        if (document.activeElement === ta) {
          ta.setSelectionRange(selStart, selEnd);
        }
      });
    };

    setValue(notesText.toString());
    notesText.observe(observer);
    return () => notesText.unobserve(observer);
  }, [notesText]);

  // Presencia de compañeros editando notas
  useEffect(() => {
    const unsub = ws.onMessage((msg) => {
      if (msg.type === "notes_presence" && msg.roomId === roomId) {
        setActiveEditors((prev) => {
          const next = new Map(prev);
          next.set(msg.fromUserId, { username: msg.fromUsername || "Par", ts: Date.now() });
          return next;
        });
      }
    });
    const timer = window.setInterval(() => {
      const now = Date.now();
      setActiveEditors((prev) => {
        let changed = false;
        const next = new Map(prev);
        for (const [k, v] of next.entries()) {
          if (now - v.ts > 4000) {
            next.delete(k);
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }, 1500);
    return () => {
      unsub();
      window.clearInterval(timer);
    };
  }, [ws, roomId]);

  const applyLocalTextDiff = (next: string) => {
    const current = notesText.toString();
    if (next === current) return;

    let start = 0;
    while (start < current.length && start < next.length && current[start] === next[start]) {
      start++;
    }
    let endCurrent = current.length;
    let endNext = next.length;
    while (
      endCurrent > start &&
      endNext > start &&
      current[endCurrent - 1] === next[endNext - 1]
    ) {
      endCurrent--;
      endNext--;
    }

    notesText.doc?.transact(() => {
      if (endCurrent > start) notesText.delete(start, endCurrent - start);
      if (endNext > start) notesText.insert(start, next.slice(start, endNext));
    });
    setValue(next);

    const now = Date.now();
    if (now - lastPresenceSent.current > 1500) {
      lastPresenceSent.current = now;
      ws.send({ type: "notes_presence", roomId });
    }
  };

  const wrapSelection = (before: string, after = before, placeholder = "texto") => {
    const ta = textareaRef.current;
    if (!ta) return;
    const start = ta.selectionStart;
    const end = ta.selectionEnd;
    const selected = value.slice(start, end) || placeholder;
    const next = value.slice(0, start) + before + selected + after + value.slice(end);
    applyLocalTextDiff(next);
    requestAnimationFrame(() => {
      ta.focus();
      ta.setSelectionRange(start + before.length, start + before.length + selected.length);
    });
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
      e.preventDefault();
      if (e.shiftKey) undoManagerRef.current?.redo();
      else undoManagerRef.current?.undo();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") {
      e.preventDefault();
      undoManagerRef.current?.redo();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b") {
      e.preventDefault();
      wrapSelection("**");
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "i") {
      e.preventDefault();
      wrapSelection("*");
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      const ta = e.currentTarget;
      const start = ta.selectionStart;
      const end = ta.selectionEnd;
      const next = value.slice(0, start) + "  " + value.slice(end);
      applyLocalTextDiff(next);
      requestAnimationFrame(() => ta.setSelectionRange(start + 2, start + 2));
    }
  };

  const exportMarkdown = () => {
    const blob = new Blob([value], { type: "text/markdown;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `notas-estudio-${new Date().toISOString().slice(0, 10)}.md`;
    a.click();
    URL.revokeObjectURL(a.href);
    toast("Notas exportadas en formato Markdown", "success");
  };

  const printNotes = () => {
    const win = window.open("", "_blank");
    if (!win) return;
    win.document.write(`<!doctype html><html><head><title>Notas de estudio</title>
      <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.css">
      <style>body{font-family:Inter,system-ui,sans-serif;max-width:760px;margin:40px auto;line-height:1.65;color:#111;padding:0 20px;}pre{background:#f3f4f6;padding:12px;border-radius:6px;}</style>
      </head><body>${renderMarkdownWithLatex(value)}</body></html>`);
    win.document.close();
    win.focus();
    setTimeout(() => win.print(), 250);
  };

  const editorsList = Array.from(activeEditors.values()).map((e) => e.username);

  return (
    <div className="notes-shell">
      <div className="notes-toolbar">
        <div className="topbar-group">
          <button
            className="btn btn-icon btn-ghost"
            disabled={!canUndo}
            onClick={() => undoManagerRef.current?.undo()}
            title="Deshacer (Ctrl+Z)"
          >
            <Undo2 size={14} />
          </button>
          <button
            className="btn btn-icon btn-ghost"
            disabled={!canRedo}
            onClick={() => undoManagerRef.current?.redo()}
            title="Rehacer (Ctrl+Y)"
          >
            <Redo2 size={14} />
          </button>
          <div className="divider-v" />
          <button
            className="btn btn-icon btn-ghost"
            onClick={() => wrapSelection("**")}
            title="Negrita (Ctrl+B)"
          >
            <Bold size={14} />
          </button>
          <button
            className="btn btn-icon btn-ghost"
            onClick={() => wrapSelection("*")}
            title="Cursiva (Ctrl+I)"
          >
            <Italic size={14} />
          </button>
          <button
            className="btn btn-icon btn-ghost"
            onClick={() => wrapSelection("## ", "", "Subtítulo")}
            title="Encabezado"
          >
            <Heading2 size={14} />
          </button>
          <button
            className="btn btn-icon btn-ghost"
            onClick={() => wrapSelection("- ", "", "Elemento")}
            title="Lista"
          >
            <List size={14} />
          </button>
          <button
            className="btn btn-icon btn-ghost"
            onClick={() => wrapSelection("`", "`", "código")}
            title="Código"
          >
            <Code size={14} />
          </button>
          <button
            className="btn btn-icon btn-ghost"
            onClick={() => wrapSelection("\n$$\n", "\n$$\n", "E = mc^2")}
            title="Fórmula LaTeX"
          >
            <Sigma size={14} />
          </button>
        </div>

        <div className="topbar-group">
          {editorsList.length > 0 && (
            <span style={{ fontSize: 11.5, color: "var(--accent)", marginRight: 6 }}>
              Editando: {editorsList.join(", ")}
            </span>
          )}

          <button
            className={`btn btn-icon ${viewMode === "editor" ? "btn-active" : "btn-ghost"}`}
            onClick={() => setViewMode("editor")}
            title="Solo editor"
          >
            <FileCode2 size={14} />
          </button>
          <button
            className={`btn btn-icon ${viewMode === "split" ? "btn-active" : "btn-ghost"}`}
            onClick={() => setViewMode("split")}
            title="Vista dividida"
          >
            <Columns2 size={14} />
          </button>
          <button
            className={`btn btn-icon ${viewMode === "preview" ? "btn-active" : "btn-ghost"}`}
            onClick={() => setViewMode("preview")}
            title="Solo vista previa"
          >
            <Eye size={14} />
          </button>

          <div className="divider-v" />

          <button className="btn btn-icon btn-ghost" onClick={exportMarkdown} title="Descargar .md">
            <Download size={14} />
          </button>
          <button
            className="btn btn-icon btn-ghost"
            onClick={printNotes}
            title="Imprimir / Guardar PDF"
          >
            <Printer size={14} />
          </button>
        </div>
      </div>

      <div className={`notes-split mode-${viewMode}`}>
        {viewMode !== "preview" && (
          <textarea
            ref={textareaRef}
            className="notes-editor"
            value={value}
            onChange={(e) => applyLocalTextDiff(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={
              "# Notas de estudio colaborativas\n\nSoporta **Markdown** y fórmulas LaTeX como $E = mc^2$ o:\n\n$$\n\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}\n$$"
            }
          />
        )}
        {viewMode !== "editor" && (
          <div
            className="notes-preview"
            dangerouslySetInnerHTML={{ __html: renderMarkdownWithLatex(value) }}
          />
        )}
      </div>
    </div>
  );
};
