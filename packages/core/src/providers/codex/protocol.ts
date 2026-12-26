import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from "node:child_process";
import { ProtocolError } from "../../errors.js";
import { LineSplitter, TailBuffer } from "../../internal/line-splitter.js";
import { spawnPipedAgentProcess, terminateProcessTree } from "../../internal/process.js";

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
  /** `timeoutMs` gives up on an answer that never comes, rather than waiting for the process to exit. */
  request(method: string, params: unknown, timeoutMs?: number): Promise<unknown>;
  notify(method: string, params?: unknown): void;
  respond(id: CodexRequestId, result: unknown): void;
  respondError(id: CodexRequestId, code: number, message: string, data?: unknown): void;
  onMessage(listener: (message: CodexRpcMessage) => void): () => void;
  /** Stdout lines that were not framed messages (a panic, a stray log line). */
  onInvalidMessage(listener: (line: string) => void): () => void;
  /** `details.stderr` is the tail the process left, for a clean exit the error can't quote. */
  onExit(listener: (error?: string, details?: { stderr?: string }) => void): () => void;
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
  #exitListeners = new Set<(error?: string, details?: { stderr?: string }) => void>();
  readonly #stdoutSplitter = new LineSplitter();
  readonly #stderr = new TailBuffer(16_384);
  #finished = false;

  constructor(process: ChildProcessWithoutNullStreams) {
    this.process = process;
    process.stdout.setEncoding("utf8");
    process.stderr.setEncoding("utf8");
    process.stdout.on("data", (chunk: string) => this.#read(chunk));
    process.stderr.on("data", (chunk: string) => {
      this.#stderr.append(chunk);
    });
    // A write racing the child's death raises EPIPE on stdin; `exit` reports it.
    process.stdin.on("error", () => undefined);
    process.on("error", (error) => this.#finish(error.message));
    process.on("exit", (code, signal) => {
      const detail = this.#stderr.toString().trim();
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
    return new CodexJsonRpcClient(
      spawnPipedAgentProcess(binary, ["app-server", "--stdio"], options),
    );
  }

  request(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      if (!this.#write({ jsonrpc: "2.0", id, method, params })) {
        reject(new ProtocolError("codex", "codex app-server connection is closed", { method }));
        return;
      }
      const timer = timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
          this.#pending.delete(id);
          reject(new ProtocolError(
            "codex",
            `codex app-server did not answer ${method} within ${timeoutMs / 1000}s`,
            { method },
          ));
        }, timeoutMs);
      this.#pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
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

  onExit(listener: (error?: string, details?: { stderr?: string }) => void): () => void {
    this.#exitListeners.add(listener);
    return () => this.#exitListeners.delete(listener);
  }

  /** Escalates stdin EOF → SIGTERM → SIGKILL so no app-server outlives its session. */
  async close(): Promise<void> {
    if (!this.#exited && this.process.stdin.writable) this.process.stdin.end();
    if (!this.#exited) await this.#waitForExit(500);
    // Runs even after a clean exit: it sweeps descendants (MCP servers, shells)
    // left in the app-server's process group, and resolves once it is gone.
    await terminateProcessTree(this.process, { graceMs: 1_000, killGraceMs: 2_000 });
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
    this.#stdoutSplitter.push(chunk, this.#onLine);
  }

  readonly #onLine = (raw: string): void => {
    const line = raw.trim();
    if (!line) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      parsed = undefined;
    }
    // A stray log line or a panic must not take the connection down with it.
    if (!isRpcMessage(parsed)) {
      for (const listener of this.#invalidListeners) listener(line);
      return;
    }
    for (const listener of this.#messageListeners) listener(parsed);
    // Server requests carry an id too; only id-without-method is a response.
    if (parsed.id === undefined || parsed.method !== undefined) return;
    const pending = this.#pending.get(parsed.id);
    if (!pending) return;
    this.#pending.delete(parsed.id);
    if (parsed.error) pending.reject(new ProtocolError("codex", parsed.error.message, parsed));
    else pending.resolve(parsed.result);
  };

  #finish(error?: string): void {
    if (this.#finished) return;
    this.#finished = true;
    const failure = new ProtocolError("codex", error ?? "codex app-server exited");
    for (const pending of this.#pending.values()) pending.reject(failure);
    this.#pending.clear();
    const stderr = this.#stderr.toString();
    for (const listener of this.#exitListeners) listener(error, { stderr });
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
