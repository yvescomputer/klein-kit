import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from "node:child_process";
import { ProtocolError } from "../../errors.js";
import { spawnAgentProcess, terminateProcessTree } from "../../internal/process.js";

export type CodexRequestId = string | number;

/**
 * One app-server message. The transport is JSON-RPC 2.0-shaped NDJSON, but
 * app-server omits `jsonrpc` on the wire and stamps notifications with
 * `emittedAtMs` — so neither field may be required on receipt.
 */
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
  /** Stdout lines that were not framed messages (a panic, a stray log line). */
  onInvalidMessage(listener: (line: string) => void): () => void;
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
  #invalidListeners = new Set<(line: string) => void>();
  #exitListeners = new Set<(error?: string) => void>();
  #stdoutBuffer = "";
  #stderr = "";
  #finished = false;

  constructor(process: ChildProcessWithoutNullStreams) {
    this.process = process;
    process.stdout.setEncoding("utf8");
    process.stderr.setEncoding("utf8");
    process.stdout.on("data", (chunk: string) => this.#read(chunk));
    process.stderr.on("data", (chunk: string) => {
      this.#stderr = (this.#stderr + chunk).slice(-16_384);
    });
    // A write racing the child's death raises EPIPE on stdin; `exit` reports it.
    process.stdin.on("error", () => undefined);
    process.on("error", (error) => this.#finish(error.message));
    process.on("exit", (code, signal) => {
      const detail = this.#stderr.trim();
      const suffix = detail ? `: ${detail}` : "";
      if (code !== null && code !== 0) {
        this.#finish(`codex app-server exited with code ${String(code)}${suffix}`);
      } else if (signal) {
        this.#finish(`codex app-server exited on ${signal}${suffix}`);
      } else {
        this.#finish();
      }
    });
  }

  static spawn(binary: string, options: SpawnOptionsWithoutStdio): CodexJsonRpcClient {
    return new CodexJsonRpcClient(spawnAgentProcess(binary, ["app-server", "--stdio"], {
      ...options,
      stdio: ["pipe", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams);
  }

  request(method: string, params: unknown): Promise<unknown> {
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      if (!this.#write({ jsonrpc: "2.0", id, method, params })) {
        reject(new ProtocolError("codex", "codex app-server connection is closed", { method }));
        return;
      }
      this.#pending.set(id, { resolve, reject });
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

  onInvalidMessage(listener: (line: string) => void): () => void {
    this.#invalidListeners.add(listener);
    return () => this.#invalidListeners.delete(listener);
  }

  onExit(listener: (error?: string) => void): () => void {
    this.#exitListeners.add(listener);
    return () => this.#exitListeners.delete(listener);
  }

  /** Escalates stdin EOF → SIGTERM → SIGKILL so no app-server outlives its session. */
  async close(): Promise<void> {
    if (this.#exited) {
      this.#finish();
      return;
    }
    if (this.process.stdin.writable) this.process.stdin.end();
    if (await this.#waitForExit(500)) return;
    await terminateProcessTree(this.process, { graceMs: 1_000, killGraceMs: 500 });
    this.#finish();
  }

  get #exited(): boolean {
    return this.process.exitCode !== null || this.process.signalCode !== null;
  }

  /** False when the message could not be handed to the child. */
  #write(message: CodexRpcMessage): boolean {
    if (this.#exited || !this.process.stdin.writable) return false;
    this.process.stdin.write(`${JSON.stringify(message)}\n`);
    return true;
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
        parsed = undefined;
      }
      // A stray log line or a panic must not take the connection down with it.
      if (!isRpcMessage(parsed)) {
        for (const listener of this.#invalidListeners) listener(line);
        continue;
      }
      for (const listener of this.#messageListeners) listener(parsed);
      // Server requests carry an id too; only id-without-method is a response.
      if (parsed.id === undefined || parsed.method !== undefined) continue;
      const pending = this.#pending.get(parsed.id);
      if (!pending) continue;
      this.#pending.delete(parsed.id);
      if (parsed.error) pending.reject(new ProtocolError("codex", parsed.error.message, parsed));
      else pending.resolve(parsed.result);
    }
  }

  #finish(error?: string): void {
    if (this.#finished) return;
    this.#finished = true;
    const failure = new ProtocolError("codex", error ?? "codex app-server exited");
    for (const pending of this.#pending.values()) pending.reject(failure);
    this.#pending.clear();
    for (const listener of this.#exitListeners) listener(error);
  }

  #waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.#exited) return Promise.resolve(true);
    return new Promise((resolve) => {
      const settle = (exited: boolean): void => {
        clearTimeout(timer);
        this.process.off("exit", onExit);
        resolve(exited);
      };
      const timer = setTimeout(() => settle(false), timeoutMs);
      const onExit = (): void => settle(true);
      this.process.once("exit", onExit);
    });
  }
}

function isRpcMessage(value: unknown): value is CodexRpcMessage {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
