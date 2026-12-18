import React, { useEffect, useMemo, useRef, useState } from "react";
import { Play, Loader2, Terminal, Trash2, FileCode2 } from "lucide-react";
import type * as Y from "yjs";
import { api } from "../api/client";
import { useToast } from "./ToastProvider";

export type CodeLanguage = "python" | "javascript" | "java" | "c" | "cpp";

interface CodeExecutionOutput {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  language: string;
  runBy: string;
  at: number;
}

interface CodeEditorProps {
  roomId: string;
  codeText: Y.Text;
  codeMeta: Y.Map<any>;
  username: string;
}

const KEYWORDS: Record<CodeLanguage, Set<string>> = {
  python: new Set([
    "def", "class", "if", "elif", "else", "for", "while", "break", "continue",
    "return", "import", "from", "as", "try", "except", "finally", "with",
    "lambda", "pass", "raise", "yield", "in", "is", "not", "and", "or",
    "True", "False", "None", "async", "await",
  ]),
  javascript: new Set([
    "const", "let", "var", "function", "return", "if", "else", "for", "while",
    "break", "continue", "switch", "case", "default", "try", "catch", "finally",
    "throw", "new", "class", "extends", "import", "export", "from", "async",
    "await", "true", "false", "null", "undefined", "typeof", "instanceof",
  ]),
  java: new Set([
    "public", "private", "protected", "class", "interface", "extends",
    "implements", "static", "final", "void", "int", "double", "float",
    "boolean", "char", "long", "String", "if", "else", "for", "while",
    "return", "new", "try", "catch", "finally", "throw", "throws", "import",
    "package", "true", "false", "null", "this", "super",
  ]),
  c: new Set([
    "int", "char", "float", "double", "void", "long", "short", "unsigned",
    "signed", "struct", "typedef", "enum", "if", "else", "for", "while",
    "do", "switch", "case", "break", "continue", "return", "sizeof", "const",
    "static", "NULL",
  ]),
  cpp: new Set([
    "int", "char", "float", "double", "void", "long", "bool", "auto", "class",
    "struct", "public", "private", "protected", "namespace", "using",
    "template", "typename", "if", "else", "for", "while", "do", "switch",
    "case", "break", "continue", "return", "new", "delete", "const", "static",
    "virtual", "override", "true", "false", "nullptr", "std",
  ]),
};

function highlightCode(code: string, lang: CodeLanguage): React.ReactNode[] {
  const kw = KEYWORDS[lang];
  const commentPrefix = lang === "python" ? "#" : "//";
  const tokenRe =
    lang === "python"
      ? /(#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]\w*\b)/g
      : /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]\w*\b)/g;

  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = tokenRe.exec(code)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(code.slice(lastIndex, match.index));
    }
    const tok = match[0];
    let color: string | undefined;

    if (tok.startsWith(commentPrefix) || tok.startsWith("/*")) {
      color = "#8b949e";
    } else if (
      tok.startsWith('"') ||
      tok.startsWith("'") ||
      tok.startsWith("`")
    ) {
      color = "#a5d6ff";
    } else if (/^\d/.test(tok)) {
      color = "#79c0ff";
    } else if (kw.has(tok)) {
      color = "#ff7b72";
    } else if (code[match.index + tok.length] === "(") {
      color = "#d2a8ff";
    }

    nodes.push(
      color ? (
        <span key={key++} style={{ color }}>
          {tok}
        </span>
      ) : (
        tok
      )
    );
    lastIndex = match.index + tok.length;
  }

  if (lastIndex < code.length) {
    nodes.push(code.slice(lastIndex));
  }
  return nodes;
}

const FILENAMES: Record<CodeLanguage, string> = {
  python: "main.py",
  javascript: "main.js",
  java: "Main.java",
  c: "main.c",
  cpp: "main.cpp",
};

export function detectLanguage(code: string): CodeLanguage {
  const s = code.trim();
  if (!s) return "python";

  if (
    /\bpublic\s+class\s+\w+/.test(s) ||
    /\bpublic\s+static\s+void\s+main\s*\(/.test(s) ||
    /\bimport\s+java\./.test(s) ||
    /\bSystem\.out\.print/.test(s)
  ) {
    return "java";
  }
  if (
    /#include\s*<(iostream|vector|string|algorithm|bits\/stdc\+\+\.h|cstdio|cstdlib|cmath|cstring)>/.test(
      s
    ) ||
    /\bstd::(cout|cin|endl|vector|string)\b/.test(s) ||
    /\busing\s+namespace\s+std\s*;/.test(s)
  ) {
    return "cpp";
  }
  if (
    /#include\s*<(stdio|stdlib|string|math)\.h>/.test(s) ||
    /\bprintf\s*\(/.test(s)
  ) {
    return "c";
  }
  if (
    /\b(console\.log|const\s+\w+\s*=|let\s+\w+\s*=|function\s+\w+\s*\(|=>)/.test(
      s
    )
  ) {
    return "javascript";
  }
  if (
    /^\s*(def\s+\w+\s*\(|import\s+\w+|from\s+\w+\s+import|print\s*\(|if\s+__name__\s*==)/m.test(
      s
    )
  ) {
    return "python";
  }
  return "python";
}

function applyTextDiff(yText: Y.Text, nextValue: string): void {
  const prevValue = yText.toString();
  if (prevValue === nextValue) return;

  let start = 0;
  while (
    start < prevValue.length &&
    start < nextValue.length &&
    prevValue[start] === nextValue[start]
  ) {
    start++;
  }

  let prevEnd = prevValue.length;
  let nextEnd = nextValue.length;
  while (
    prevEnd > start &&
    nextEnd > start &&
    prevValue[prevEnd - 1] === nextValue[nextEnd - 1]
  ) {
    prevEnd--;
    nextEnd--;
  }

  const doc = yText.doc;
  const apply = () => {
    if (prevEnd > start) {
      yText.delete(start, prevEnd - start);
    }
    if (nextEnd > start) {
      yText.insert(start, nextValue.slice(start, nextEnd));
    }
  };

  if (doc) {
    doc.transact(apply);
  } else {
    apply();
  }
}

export const CodeEditor: React.FC<CodeEditorProps> = ({
  roomId,
  codeText,
  codeMeta,
  username,
}) => {
  const { toast } = useToast();
  const [code, setCode] = useState(() => codeText.toString());
  const [selectedLang, setSelectedLang] = useState<string>(
    () => (codeMeta.get("language") as string) || "auto"
  );
  const [running, setRunning] = useState(false);
  const [output, setOutput] = useState<CodeExecutionOutput | null>(
    () => (codeMeta.get("lastOutput") as CodeExecutionOutput | undefined) || null
  );
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const gutterRef = useRef<HTMLDivElement | null>(null);
  const highlightRef = useRef<HTMLPreElement | null>(null);

  useEffect(() => {
    setCode(codeText.toString());
    const syncText = (_event: any, tr: Y.Transaction) => {
      if (tr.local) return;
      const el = textareaRef.current;
      const selStart = el?.selectionStart ?? 0;
      const selEnd = el?.selectionEnd ?? 0;
      const next = codeText.toString();
      setCode(next);
      if (el && document.activeElement === el) {
        requestAnimationFrame(() => {
          const max = next.length;
          el.selectionStart = Math.min(selStart, max);
          el.selectionEnd = Math.min(selEnd, max);
        });
      }
    };
    codeText.observe(syncText);
    return () => codeText.unobserve(syncText);
  }, [codeText]);

  useEffect(() => {
    const syncMeta = () => {
      const lang = codeMeta.get("language");
      if (typeof lang === "string") setSelectedLang(lang);
      const lastOutput = codeMeta.get("lastOutput") as
        | CodeExecutionOutput
        | undefined;
      setOutput(lastOutput || null);
    };
    syncMeta();
    codeMeta.observe(syncMeta);
    return () => codeMeta.unobserve(syncMeta);
  }, [codeMeta]);

  const detectedLang = useMemo(() => detectLanguage(code), [code]);
  const effectiveLang: CodeLanguage =
    selectedLang === "auto"
      ? detectedLang
      : (selectedLang as CodeLanguage);

  const lineCount = useMemo(
    () => Math.max(1, code.split("\n").length),
    [code]
  );

  const handleCodeChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const next = e.target.value;
    setCode(next);
    applyTextDiff(codeText, next);
  };

  const handleScroll = () => {
    if (!textareaRef.current) return;
    if (gutterRef.current) {
      gutterRef.current.scrollTop = textareaRef.current.scrollTop;
    }
    if (highlightRef.current) {
      highlightRef.current.scrollTop = textareaRef.current.scrollTop;
      highlightRef.current.scrollLeft = textareaRef.current.scrollLeft;
    }
  };

  const handleLangChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const val = e.target.value;
    setSelectedLang(val);
    codeMeta.set("language", val);
  };

  const handleRun = async () => {
    if (!code.trim() || running) return;
    setRunning(true);
    try {
      const res = await api.executeCode(roomId, effectiveLang, code);
      const entry: CodeExecutionOutput = {
        ...res,
        runBy: username,
        at: Date.now(),
      };
      codeMeta.set("lastOutput", entry);
      setOutput(entry);
    } catch (err: any) {
      toast(err?.message || "Error al ejecutar código", "error");
    } finally {
      setRunning(false);
    }
  };

  const handleClearOutput = () => {
    codeMeta.delete("lastOutput");
    setOutput(null);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      handleRun();
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      const el = e.currentTarget;
      const current = el.value;
      const start = el.selectionStart;
      const end = el.selectionEnd;
      const next = current.slice(0, start) + "  " + current.slice(end);
      setCode(next);
      applyTextDiff(codeText, next);
      requestAnimationFrame(() => {
        el.selectionStart = el.selectionEnd = start + 2;
      });
    }
  };

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        width: "100%",
        height: "100%",
        minHeight: 0,
        background: "#0d1117",
        color: "#e6edf3",
      }}
    >
      {/* IDE Topbar */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          padding: "8px 14px",
          background: "#161b22",
          borderBottom: "1px solid rgba(255,255,255,0.08)",
          flexShrink: 0,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              padding: "4px 10px",
              borderRadius: 6,
              background: "#0d1117",
              border: "1px solid rgba(255,255,255,0.1)",
              fontSize: 12,
              fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
              color: "#c9d1d9",
            }}
          >
            <FileCode2 size={13} />
            <span>{FILENAMES[effectiveLang]}</span>
          </div>

          <select
            value={selectedLang}
            onChange={handleLangChange}
            style={{
              background: "#0d1117",
              color: "#e6edf3",
              border: "1px solid rgba(255,255,255,0.12)",
              borderRadius: 6,
              padding: "4px 8px",
              fontSize: 12,
              outline: "none",
              cursor: "pointer",
            }}
          >
            <option value="auto">Auto ({detectedLang})</option>
            <option value="python">Python</option>
            <option value="javascript">JavaScript (Node)</option>
            <option value="java">Java (Main)</option>
            <option value="c">C (gcc)</option>
            <option value="cpp">C++ (g++)</option>
          </select>
        </div>

        <button
          type="button"
          onClick={handleRun}
          disabled={running || !code.trim()}
          className="btn btn-primary"
          title="Ejecutar (Ctrl+Enter)"
          style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
        >
          {running ? (
            <Loader2 size={14} className="spin" />
          ) : (
            <Play size={14} />
          )}
          {running ? "Ejecutando..." : "Ejecutar"}
        </button>
      </div>

      {/* Editor + Gutter */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          position: "relative",
          overflow: "hidden",
        }}
      >
        <div
          ref={gutterRef}
          aria-hidden="true"
          style={{
            width: 48,
            padding: "14px 8px 14px 0",
            textAlign: "right",
            fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
            fontSize: 13.5,
            lineHeight: 1.6,
            color: "#484f58",
            background: "#0d1117",
            borderRight: "1px solid rgba(255,255,255,0.06)",
            userSelect: "none",
            overflow: "hidden",
            flexShrink: 0,
          }}
        >
          {Array.from({ length: lineCount }, (_, i) => (
            <div key={i}>{i + 1}</div>
          ))}
        </div>

        <div
          style={{
            flex: 1,
            position: "relative",
            minWidth: 0,
            minHeight: 0,
            overflow: "hidden",
          }}
        >
          <pre
            ref={highlightRef}
            aria-hidden="true"
            style={{
              position: "absolute",
              inset: 0,
              boxSizing: "border-box",
              margin: 0,
              padding: "14px 16px",
              fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
              fontSize: 13.5,
              lineHeight: 1.6,
              tabSize: 2,
              whiteSpace: "pre",
              overflow: "hidden",
              pointerEvents: "none",
              color: "#e6edf3",
            }}
          >
            {code ? highlightCode(code + "\n", effectiveLang) : " "}
          </pre>

          <textarea
            ref={textareaRef}
            value={code}
            onChange={handleCodeChange}
            onScroll={handleScroll}
            onKeyDown={handleKeyDown}
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            autoCorrect="off"
            placeholder={`// Escribe código en ${effectiveLang}...\n// Ctrl+Enter para ejecutar · Tab para indentar`}
            style={{
              position: "relative",
              zIndex: 1,
              boxSizing: "border-box",
              width: "100%",
              height: "100%",
              resize: "none",
              background: "transparent",
              color: "transparent",
              caretColor: "#e6edf3",
              border: "none",
              outline: "none",
              padding: "14px 16px",
              fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
              fontSize: 13.5,
              lineHeight: 1.6,
              tabSize: 2,
              whiteSpace: "pre",
              overflow: "auto",
            }}
          />
        </div>
      </div>

      {/* Terminal Output */}
      {output && (
        <div
          style={{
            height: 190,
            flexShrink: 0,
            borderTop: "1px solid rgba(255,255,255,0.1)",
            background: "#090c10",
            display: "flex",
            flexDirection: "column",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              padding: "6px 14px",
              background: "#161b22",
              borderBottom: "1px solid rgba(255,255,255,0.06)",
              fontSize: 11,
              color: "#8b949e",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <Terminal size={13} />
              <span style={{ fontWeight: 600, letterSpacing: 0.4 }}>TERMINAL</span>
              <span>·</span>
              <span>{output.language}</span>
              <span
                style={{
                  padding: "1px 6px",
                  borderRadius: 4,
                  background:
                    output.exitCode === 0
                      ? "rgba(46, 160, 67, 0.2)"
                      : "rgba(248, 81, 73, 0.2)",
                  color: output.exitCode === 0 ? "#3fb950" : "#f85149",
                }}
              >
                exit {output.exitCode ?? "?"}
              </span>
              <span>{output.durationMs}ms</span>
              <span>por {output.runBy}</span>
              {output.timedOut && (
                <span style={{ color: "#f85149", fontWeight: 600 }}>
                  TIMEOUT
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={handleClearOutput}
              title="Limpiar salida"
              style={{
                background: "transparent",
                border: "none",
                color: "#8b949e",
                cursor: "pointer",
                padding: 2,
              }}
            >
              <Trash2 size={13} />
            </button>
          </div>
          <pre
            style={{
              flex: 1,
              margin: 0,
              padding: "10px 14px",
              overflow: "auto",
              fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
              fontSize: 12.5,
              lineHeight: 1.5,
              whiteSpace: "pre-wrap",
              wordBreak: "break-word",
            }}
          >
            {output.stdout ? (
              <span style={{ color: "#7ee787" }}>{output.stdout}</span>
            ) : null}
            {output.stderr ? (
              <span style={{ color: "#ff7b72" }}>
                {output.stdout ? "\n" : ""}
                {output.stderr}
              </span>
            ) : null}
            {!output.stdout && !output.stderr ? (
              <span style={{ color: "#8b949e" }}>(sin salida)</span>
            ) : null}
          </pre>
        </div>
      )}
    </div>
  );
};
