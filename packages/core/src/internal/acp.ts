import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { ProtocolError } from "../errors.js";
import type { ProviderId } from "../types/provider.js";
import { LineSplitter, TailBuffer } from "./line-splitter.js";
import { terminateProcessTree } from "./process.js";

/**
 * A minimal Agent Client Protocol (ACP v1) client: JSON-RPC 2.0 framed as
 * NDJSON over an agent's stdio. Both sides send requests: we ask the agent to
 * start sessions and run prompts; it asks us for permission, and streams
 * `session/update` notifications. Provider-neutral, so any ACP agent can
 * ride on it; the adapter owns the meaning of each method.
 */
export type AcpId = string | number;

export interface AcpMessage {
  jsonrpc?: "2.0";
  id?: AcpId;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: AcpErrorObject;
}

export interface AcpErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

/** A JSON-RPC error answer, kept whole so callers can branch on its code. */
export class AcpRequestError extends ProtocolError {
  readonly rpcCode: number;
  readonly rpcData: unknown;

  constructor(provider: ProviderId, method: string, error: AcpErrorObject) {
    super(provider, acpErrorText(error), { method, error });
    this.rpcCode = error.code;
    this.rpcData = error.data;
  }
}

/** JSON-RPC's own codes, plus ACP's "authentication required". */
export const ACP_ERRORS = {
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  authRequired: -32000,
} as const;

export interface AcpConnection {
  /** `timeoutMs` gives up on an answer that never comes, rather than waiting for the process to exit. */
  request(method: string, params: unknown, timeoutMs?: number): Promise<unknown>;
  notify(method: string, params?: unknown): void;
  respond(id: AcpId, result: unknown): void;
  respondError(id: AcpId, code: number, message: string, data?: unknown): void;
  /** Requests and notifications the agent sends us (never responses to our own requests). */
  onMessage(listener: (message: AcpMessage) => void): () => void;
  /** Stdout lines that were not framed messages (a panic, a stray log line). */
  onInvalidMessage(listener: (line: string) => void): () => void;
  /** Stderr as it arrives: ACP agents log there, and auth prompts land there too. */
  onStderr(listener: (text: string) => void): () => void;
  /** `details.stderr` is the tail the process left, for a clean exit the error can't quote. */
  onExit(listener: (error?: string, details?: { stderr?: string }) => void): () => void;
  /** The agent's process id, when it has one. */
  readonly pid: number | undefined;
  close(): Promise<void>;
}

interface PendingRequest {
  method: string;
  resolve(value: unknown): void;
  reject(error: Error): void;
}

/** How much stderr is kept for a failure to quote. */
const STDERR_LIMIT = 16_384;

/** NDJSON JSON-RPC over a spawned ACP agent's stdio. */
export class AcpStdioClient implements AcpConnection {
  readonly process: ChildProcessWithoutNullStreams;
  readonly #provider: ProviderId;
  readonly #label: string;
  readonly #terminate: (child: ChildProcessWithoutNullStreams) => Promise<void>;

  #nextId = 1;
  #pending = new Map<AcpId, PendingRequest>();
  #messageListeners = new Set<(message: AcpMessage) => void>();
  #invalidListeners = new Set<(line: string) => void>();
  #stderrListeners = new Set<(text: string) => void>();
  #exitListeners = new Set<(error?: string, details?: { stderr?: string }) => void>();
  #stdoutSplitter = new LineSplitter();
  #stderr = new TailBuffer(STDERR_LIMIT);
  #finished = false;
  #closing = false;

  constructor(
    process: ChildProcessWithoutNullStreams,
    provider: ProviderId,
    label: string,
    terminate: (child: ChildProcessWithoutNullStreams) => Promise<void> = (child) =>
      terminateProcessTree(child, { graceMs: 1_000, killGraceMs: 2_000 }),
  ) {
    this.process = process;
    this.#provider = provider;
    this.#label = label;
    this.#terminate = terminate;
    process.stdout.setEncoding("utf8");
    process.stderr.setEncoding("utf8");
    process.stdout.on("data", (chunk: string) => this.#read(chunk));
    process.stderr.on("data", (chunk: string) => {
      this.#stderr.append(chunk);
      for (const listener of this.#stderrListeners) listener(chunk);
    });
    // A write racing the child's death raises EPIPE on stdin; `exit` reports it.
    process.stdin.on("error", () => undefined);
    process.on("error", (error) => this.#finish(`${label} failed to start: ${error.message}`));
    process.on("exit", (code, signal) => {
      // Whatever it printed last may still be in the buffer.
      this.#flush();
      const detail = this.#stderr.toString().trim().slice(-2_048);
      const suffix = detail ? `: ${detail}` : "";
      if (this.#closing) this.#finish();
      else if (code !== null && code !== 0) this.#finish(`${label} exited with code ${String(code)}${suffix}`);
      else if (signal) this.#finish(`${label} exited on ${signal}${suffix}`);
      else this.#finish();
    });
  }

  get pid(): number | undefined {
    return this.process.pid;
  }

  request(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs === undefined
          ? undefined
          : setTimeout(() => {
              this.#pending.delete(id);
              reject(
                new ProtocolError(this.#provider, `${this.#label} did not answer ${method} within ${timeoutMs / 1000}s`, {
                  method,
                }),
              );
            }, timeoutMs);
      this.#pending.set(id, {
        method,
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      // Registered first: an answer can come back before write() returns.
      if (!this.#write({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) })) {
        this.#pending.get(id)?.reject(new ProtocolError(this.#provider, `${this.#label} connection is closed`, { method }));
        this.#pending.delete(id);
      }
    });
  }

  notify(method: string, params?: unknown): void {
    this.#write(params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params });
  }

  respond(id: AcpId, result: unknown): void {
    this.#write({ jsonrpc: "2.0", id, result: result ?? null });
  }

  respondError(id: AcpId, code: number, message: string, data?: unknown): void {
    this.#write({ jsonrpc: "2.0", id, error: data === undefined ? { code, message } : { code, message, data } });
  }

  onMessage(listener: (message: AcpMessage) => void): () => void {
    this.#messageListeners.add(listener);
    return () => this.#messageListeners.delete(listener);
  }

  onInvalidMessage(listener: (line: string) => void): () => void {
    this.#invalidListeners.add(listener);
    return () => this.#invalidListeners.delete(listener);
  }

  onStderr(listener: (text: string) => void): () => void {
    this.#stderrListeners.add(listener);
    return () => this.#stderrListeners.delete(listener);
  }

  onExit(listener: (error?: string, details?: { stderr?: string }) => void): () => void {
    this.#exitListeners.add(listener);
    return () => this.#exitListeners.delete(listener);
  }

  /** Escalates stdin EOF → SIGTERM → SIGKILL so no agent outlives its session. */
  async close(): Promise<void> {
    this.#closing = true;
    if (!this.#exited && this.process.stdin.writable) this.process.stdin.end();
    if (!this.#exited) await this.#waitForExit(500);
    // Runs even after a clean exit: it sweeps descendants (MCP servers, shells)
    // left in the agent's process group, and resolves once it is gone.
    await this.#terminate(this.process);
    this.#finish();
  }

  get #exited(): boolean {
    return this.process.exitCode !== null || this.process.signalCode !== null;
  }

  /** False when the message could not be handed to the child. */
  #write(message: AcpMessage): boolean {
    if (this.#finished || this.#exited || !this.process.stdin.writable) return false;
    this.process.stdin.write(`${JSON.stringify(message)}\n`);
    return true;
  }

  #read(chunk: string): void {
    this.#stdoutSplitter.push(chunk, this.#onLine);
  }

  #flush(): void {
    this.#stdoutSplitter.flush((rest) => {
      if (rest.trim()) this.#line(rest);
    });
  }

  readonly #onLine = (raw: string): void => {
    this.#line(raw);
  };

  #line(raw: string): void {
    const line = raw.trim();
    if (!line) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      parsed = undefined;
    }
    // A stray log line or a panic must not take the connection down with it.
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      for (const listener of this.#invalidListeners) listener(line);
      return;
    }
    const message = parsed as AcpMessage;
    // A response: an id, and no method. Everything else is the agent talking to us.
    if (message.method === undefined && message.id !== undefined) {
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      if (message.error) pending.reject(new AcpRequestError(this.#provider, pending.method, message.error));
      else pending.resolve(message.result);
      return;
    }
    for (const listener of this.#messageListeners) listener(message);
  }

  #finish(error?: string): void {
    if (this.#finished) return;
    this.#finished = true;
    const failure = new ProtocolError(this.#provider, error ?? `${this.#label} exited`);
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

function acpErrorText(error: AcpErrorObject): string {
  const data = error.data;
  const detail =
    typeof data === "string"
      ? data
      : typeof data === "object" && data !== null && typeof (data as Record<string, unknown>)["details"] === "string"
        ? ((data as Record<string, unknown>)["details"] as string)
        : undefined;
  return detail && !error.message.includes(detail) ? `${error.message}: ${detail}` : error.message;
}
