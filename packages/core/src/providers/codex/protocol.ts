import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from "node:child_process";
import { ProtocolError } from "../../errors.js";

export type CodexRequestId = string | number;

export interface CodexRpcMessage {
  jsonrpc?: "2.0";
  id?: CodexRequestId;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
  emittedAtMs?: number;
}

export interface CodexRpcConnection {
  request(method: string, params: unknown): Promise<unknown>;
  notify(method: string, params?: unknown): void;
  respond(id: CodexRequestId, result: unknown): void;
  respondError(id: CodexRequestId, code: number, message: string, data?: unknown): void;
  onMessage(listener: (message: CodexRpcMessage) => void): () => void;
  onExit(listener: (error?: string) => void): () => void;
  close(): Promise<void>;
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

/** Minimal NDJSON client for Codex's JSON-RPC-shaped app-server protocol. */
export class CodexJsonRpcClient implements CodexRpcConnection {
  readonly process: ChildProcessWithoutNullStreams;

  #nextId = 1;
  #pending = new Map<CodexRequestId, PendingRequest>();
  #messageListeners = new Set<(message: CodexRpcMessage) => void>();
  #exitListeners = new Set<(error?: string) => void>();
  #stdoutBuffer = "";
  #stderr = "";
  #exited = false;

  constructor(process: ChildProcessWithoutNullStreams) {
    this.process = process;
    process.stdout.setEncoding("utf8");
    process.stderr.setEncoding("utf8");
    process.stdout.on("data", (chunk: string) => this.#read(chunk));
    process.stderr.on("data", (chunk: string) => {
      this.#stderr += chunk;
      if (this.#stderr.length > 16_384) this.#stderr = this.#stderr.slice(-16_384);
    });
    process.on("error", (error) => this.#finish(error.message));
    process.on("exit", (code, signal) => {
      const detail = this.#stderr.trim();
      const abnormal = code !== 0 && code !== null;
      const message = abnormal
        ? `codex app-server exited with code ${String(code)}${detail ? `: ${detail}` : ""}`
        : signal
          ? `codex app-server exited on ${signal}${detail ? `: ${detail}` : ""}`
          : undefined;
      this.#finish(message);
    });
  }

  static spawn(binary: string, options: SpawnOptionsWithoutStdio): CodexJsonRpcClient {
    return new CodexJsonRpcClient(spawn(binary, ["app-server", "--stdio"], {
      ...options,
      stdio: ["pipe", "pipe", "pipe"],
    }));
  }

  request(method: string, params: unknown): Promise<unknown> {
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      try {
        this.#write({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        this.#pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  notify(method: string, params?: unknown): void {
    this.#write(params === undefined
      ? { jsonrpc: "2.0", method }
      : { jsonrpc: "2.0", method, params });
  }

  respond(id: CodexRequestId, result: unknown): void {
    this.#write({ jsonrpc: "2.0", id, result });
  }

  respondError(id: CodexRequestId, code: number, message: string, data?: unknown): void {
    this.#write({
      jsonrpc: "2.0",
      id,
      error: data === undefined ? { code, message } : { code, message, data },
    });
  }

  onMessage(listener: (message: CodexRpcMessage) => void): () => void {
    this.#messageListeners.add(listener);
    return () => this.#messageListeners.delete(listener);
  }

  onExit(listener: (error?: string) => void): () => void {
    this.#exitListeners.add(listener);
    return () => this.#exitListeners.delete(listener);
  }

  async close(): Promise<void> {
    if (this.#exited) return;
    this.process.stdin.end();
    if (await this.#waitForExit(500)) return;
    this.process.kill("SIGTERM");
    if (await this.#waitForExit(500)) return;
    this.process.kill("SIGKILL");
    await this.#waitForExit(500);
  }

  #write(message: CodexRpcMessage): void {
    if (this.#exited || !this.process.stdin.writable) {
      throw new ProtocolError("codex", "codex app-server connection is closed", message);
    }
    this.process.stdin.write(`${JSON.stringify(message)}\n`);
  }

  #read(chunk: string): void {
    this.#stdoutBuffer += chunk;
    for (;;) {
      const newline = this.#stdoutBuffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.#stdoutBuffer.slice(0, newline).trim();
      this.#stdoutBuffer = this.#stdoutBuffer.slice(newline + 1);
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        this.#finish(`codex app-server emitted invalid JSON: ${line.slice(0, 200)}`);
        continue;
      }
      if (!isRpcMessage(parsed)) {
        this.#finish("codex app-server emitted an invalid protocol message");
        continue;
      }
      for (const listener of this.#messageListeners) listener(parsed);
      if (parsed.id === undefined || parsed.method !== undefined) continue;
      const pending = this.#pending.get(parsed.id);
      if (!pending) continue;
      this.#pending.delete(parsed.id);
      if (parsed.error) {
        pending.reject(new ProtocolError("codex", parsed.error.message, parsed));
      } else {
        pending.resolve(parsed.result);
      }
    }
  }

  #finish(error?: string): void {
    if (this.#exited) return;
    this.#exited = true;
    const failure = new ProtocolError("codex", error ?? "codex app-server exited");
    for (const pending of this.#pending.values()) pending.reject(failure);
    this.#pending.clear();
    for (const listener of this.#exitListeners) listener(error);
  }

  #waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.#exited) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        off();
        resolve(false);
      }, timeoutMs);
      const off = this.onExit(() => {
        clearTimeout(timeout);
        resolve(true);
      });
    });
  }
}

function isRpcMessage(value: unknown): value is CodexRpcMessage {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
