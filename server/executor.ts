import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export type SupportedLanguage = "python" | "javascript" | "java" | "c" | "cpp";

export interface ExecutionResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  language: SupportedLanguage;
}

export class ExecutionInputError extends Error {
  status = 400;
}

export class ExecutionBusyError extends Error {
  status = 429;
}

interface LanguageSpec {
  filename: string;
  buildCommand: (filename: string, className?: string) => string[];
}

const LANGUAGE_SPECS: Record<SupportedLanguage, LanguageSpec> = {
  python: {
    filename: "main.py",
    buildCommand: (f) => ["python3", "-u", `/code/${f}`],
  },
  javascript: {
    filename: "main.js",
    buildCommand: (f) => ["node", `/code/${f}`],
  },
  java: {
    filename: "Main.java",
    buildCommand: (f, cls = "Main") => [
      "sh",
      "-c",
      `javac -d /work /code/${f} && java -cp /work ${cls}`,
    ],
  },
  c: {
    filename: "main.c",
    buildCommand: (f) => [
      "sh",
      "-c",
      `gcc /code/${f} -O2 -o /work/main && /work/main`,
    ],
  },
  cpp: {
    filename: "main.cpp",
    buildCommand: (f) => [
      "sh",
      "-c",
      `g++ /code/${f} -O2 -std=c++17 -o /work/main && /work/main`,
    ],
  },
};

const RUNNER_IMAGE = process.env.COHORT_RUNNER_IMAGE || "cohort-runner";
const MAX_CODE_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES = 64 * 1024;
const EXECUTION_TIMEOUT_MS = 10_000;
const MAX_CONCURRENT_EXECUTIONS = 3;
const MAX_QUEUE_SIZE = 10;

let activeExecutions = 0;
const waitQueue: Array<() => void> = [];

function acquireSlot(): Promise<void> {
  if (activeExecutions < MAX_CONCURRENT_EXECUTIONS) {
    activeExecutions++;
    return Promise.resolve();
  }
  if (waitQueue.length >= MAX_QUEUE_SIZE) {
    return Promise.reject(
      new ExecutionBusyError("Execution queue is full, try again shortly")
    );
  }
  return new Promise((resolve) => {
    waitQueue.push(() => {
      activeExecutions++;
      resolve();
    });
  });
}

function releaseSlot(): void {
  activeExecutions = Math.max(0, activeExecutions - 1);
  const next = waitQueue.shift();
  if (next) next();
}

export function isSupportedLanguage(lang: string): lang is SupportedLanguage {
  return Object.prototype.hasOwnProperty.call(LANGUAGE_SPECS, lang);
}

function prepareJavaTarget(code: string): {
  filename: string;
  className: string;
  source: string;
} {
  const publicClassMatch = code.match(
    /^\s*public\s+(?:final\s+|abstract\s+)?class\s+([A-Za-z_]\w*)/m
  );
  if (publicClassMatch) {
    const className = publicClassMatch[1];
    return { filename: `${className}.java`, className, source: code };
  }

  const anyClassMatch = code.match(
    /^\s*(?:final\s+|abstract\s+)?(?:class|interface|enum|record)\s+([A-Za-z_]\w*)/m
  );
  if (anyClassMatch) {
    const className = anyClassMatch[1];
    return { filename: `${className}.java`, className, source: code };
  }

  const lines = code.split("\n");
  const imports: string[] = [];
  const body: string[] = [];
  for (const line of lines) {
    if (/^\s*import\s+/.test(line) || /^\s*package\s+/.test(line)) {
      imports.push(line);
    } else {
      body.push(line);
    }
  }
  const source = `${imports.join("\n")}\npublic class Main {\n${body.join("\n")}\n}\n`;
  return { filename: "Main.java", className: "Main", source };
}

export async function executeInPodman(
  language: SupportedLanguage,
  code: string
): Promise<ExecutionResult> {
  if (Buffer.byteLength(code, "utf8") > MAX_CODE_BYTES) {
    throw new ExecutionInputError(
      `Code exceeds maximum size of ${MAX_CODE_BYTES} bytes`
    );
  }

  const spec = LANGUAGE_SPECS[language];
  await acquireSlot();

  const execId = crypto.randomUUID();
  const containerName = `cohort-exec-${execId}`;
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "cohort-exec-"));
  const startTime = Date.now();

  try {
    await fs.chmod(tempDir, 0o755);

    let filename = spec.filename;
    let className: string | undefined;
    let source = code;

    if (language === "java") {
      const target = prepareJavaTarget(code);
      filename = target.filename;
      className = target.className;
      source = target.source;
    }

    const filePath = path.join(tempDir, filename);
    await fs.writeFile(filePath, source, { encoding: "utf8", mode: 0o444 });

    const args = [
      "run",
      "--rm",
      "--name",
      containerName,
      "--network=none",
      "--read-only",
      "--tmpfs",
      "/work:rw,nosuid,size=64m",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--pids-limit=64",
      "--memory=256m",
      "--cpus=1",
      "--user=10000:10000",
      "-v",
      `${tempDir}:/code:ro`,
      RUNNER_IMAGE,
      ...spec.buildCommand(filename, className),
    ];

    return await new Promise<ExecutionResult>((resolve) => {
      const child = spawn("podman", args, {
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let timedOut = false;
      let settled = false;

      const appendChunk = (
        chunk: Buffer,
        current: string,
        currentBytes: number
      ): { text: string; bytes: number } => {
        if (currentBytes >= MAX_OUTPUT_BYTES) {
          return { text: current, bytes: currentBytes };
        }
        const remaining = MAX_OUTPUT_BYTES - currentBytes;
        const slice = chunk.subarray(0, remaining);
        const suffix =
          chunk.length > remaining ? "\n...[output truncated]" : "";
        return {
          text: current + slice.toString("utf8") + suffix,
          bytes: currentBytes + slice.length,
        };
      };

      child.stdout.on("data", (chunk: Buffer) => {
        const res = appendChunk(chunk, stdout, stdoutBytes);
        stdout = res.text;
        stdoutBytes = res.bytes;
      });

      child.stderr.on("data", (chunk: Buffer) => {
        const res = appendChunk(chunk, stderr, stderrBytes);
        stderr = res.text;
        stderrBytes = res.bytes;
      });

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
        const killer = spawn("podman", ["rm", "-f", containerName], {
          stdio: "ignore",
        });
        killer.on("error", () => {});
      }, EXECUTION_TIMEOUT_MS);

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          stdout,
          stderr: stderr || `Runner error: ${err.message}`,
          exitCode: 1,
          timedOut: false,
          durationMs: Date.now() - startTime,
          language,
        });
      });

      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          stdout,
          stderr,
          exitCode: code,
          timedOut,
          durationMs: Date.now() - startTime,
          language,
        });
      });
    });
  } finally {
    releaseSlot();
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}
