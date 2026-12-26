import { createHash } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { ProtocolError } from "../../errors.js";
import { SseFrameDecoder } from "./protocol.js";

const DEFAULT_IDLE_TTL_MS = 120_000;
const MAX_POOLED_SERVERS = 4;
const EVENT_STREAM_RETRIES = 3;
const EVENT_STREAM_RETRY_DELAY_MS = 250;

const OPENCODE_ENV_FINGERPRINT_KEYS = [
  "HOME",
  "USERPROFILE",
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_CONFIG_CONTENT",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "OPENROUTER_API_KEY",
  "PATH",
  "Path",
] as const;

export interface OpencodeRequestClient {
  fetch(path: string, init?: RequestInit): Promise<Response>;
  json(path: string, init?: RequestInit): Promise<unknown>;
}

export interface StartedOpencodeServer {
  childProcess: ChildProcess;
  baseUrl: string;
  stderr(): string;
}

export interface OpencodeSseSubscriber {
  readonly rootSessionId: string;
  onParsedEvent(parsed: unknown): void;
  onInvalidFrame(raw: string): void;
  onReconnectNotice(message: string): void;
  onReconcile(): Promise<void>;
  onBackendExit(detail?: string, stderr?: string): void;
}

export interface OpencodePoolAcquireOptions {
  binary: string;
  cwd: string;
  configJson: string;
  permissionJson: string;
  env: NodeJS.ProcessEnv;
  explicitEnv?: Record<string, string>;
  idleTtlMs?: number;
  onSpawn?: (pid: number) => void;
  startServer: () => Promise<{ server: StartedOpencodeServer; request: OpencodeRequestClient }>;
  terminateProcess: (child: ChildProcess) => Promise<void>;
}

export interface SharedOpencodeLease {
  readonly server: StartedOpencodeServer;
  readonly request: OpencodeRequestClient;
  readonly reused: boolean;
  subscribe(subscriber: OpencodeSseSubscriber): Promise<() => void>;
  /** Arm idle TTL if session setup failed before `subscribe()` was reached. */
  releaseIfUnused(): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" ? value : undefined;
}

function fingerprintOpencodeServer(options: OpencodePoolAcquireOptions): string {
  const hash = createHash("sha256");
  hash.update(options.binary);
  hash.update("\0");
  hash.update(options.cwd);
  hash.update("\0");
  hash.update(options.configJson);
  hash.update("\0");
  hash.update(options.permissionJson);
  hash.update("\0");
  for (const key of OPENCODE_ENV_FINGERPRINT_KEYS) {
    hash.update(key);
    hash.update("=");
    hash.update(options.env[key] ?? "");
    hash.update("\0");
  }
  if (options.explicitEnv !== undefined) {
    for (const key of Object.keys(options.explicitEnv).sort()) {
      hash.update("E:");
      hash.update(key);
      hash.update("=");
      hash.update(options.explicitEnv[key] ?? "");
      hash.update("\0");
    }
  }
  return hash.digest("hex");
}

class SharedOpencodeServer {
  readonly key: string;
  readonly server: StartedOpencodeServer;
  readonly request: OpencodeRequestClient;
  readonly #terminate: (child: ChildProcess) => Promise<void>;
  readonly #idleTtlMs: number;
  readonly #onEvict: (server: SharedOpencodeServer) => void;

  readonly #eventAbort = new AbortController();
  readonly #subscribers = new Map<string, OpencodeSseSubscriber>();
  readonly #childToRoot = new Map<string, string>();
  readonly #requestToRoot = new Map<string, string>();
  #streamReady: Promise<void> | undefined;
  #eventLoop: Promise<void> | undefined;
  #idleTimer: ReturnType<typeof setTimeout> | undefined;
  #dead = false;

  constructor(
    key: string,
    server: StartedOpencodeServer,
    request: OpencodeRequestClient,
    terminate: (child: ChildProcess) => Promise<void>,
    idleTtlMs: number,
    onEvict: (server: SharedOpencodeServer) => void,
  ) {
    this.key = key;
    this.server = server;
    this.request = request;
    this.#terminate = terminate;
    this.#idleTtlMs = idleTtlMs;
    this.#onEvict = onEvict;

    server.childProcess.once("exit", (code, signal) => {
      if (this.#dead) return;
      const stderr = server.stderr().trim().slice(-2_048);
      const detail = code === 0
        ? undefined
        : `OpenCode server exited${code !== null ? ` with code ${code}` : ""}${signal ? ` (${signal})` : ""}`
          + `${stderr ? `: ${stderr}` : ""}`;
      this.#notifyDead(detail, stderr);
    });
    server.childProcess.once("error", (error) => {
      if (!this.#dead) this.#notifyDead(error.message);
    });
    // Always arm idle eviction immediately in case acquire() fails before subscribe().
    this.scheduleIdleIfUnused();
  }

  get dead(): boolean {
    return this.#dead
      || this.server.childProcess.exitCode !== null
      || this.server.childProcess.signalCode !== null;
  }

  get activeCount(): number {
    return this.#subscribers.size;
  }

  ensureEventStream(): Promise<void> {
    if (this.#dead) {
      return Promise.reject(new ProtocolError("opencode", "OpenCode pooled server is closed"));
    }
    if (this.#streamReady !== undefined) return this.#streamReady;
    this.#streamReady = this.#openEventStream().then((stream) => {
      this.#eventLoop = this.#runEventStream(stream).catch((error: unknown) => {
        if (!this.#dead) {
          this.#notifyDead(
            `OpenCode event loop crashed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      });
    }, (error: unknown) => {
      this.#streamReady = undefined;
      throw error;
    });
    return this.#streamReady;
  }

  async subscribe(subscriber: OpencodeSseSubscriber): Promise<() => void> {
    this.#clearIdleTimer();
    this.#subscribers.set(subscriber.rootSessionId, subscriber);
    try {
      await this.ensureEventStream();
    } catch (error) {
      this.#subscribers.delete(subscriber.rootSessionId);
      this.scheduleIdleIfUnused();
      throw error;
    }
    return () => {
      if (this.#subscribers.get(subscriber.rootSessionId) === subscriber) {
        this.#subscribers.delete(subscriber.rootSessionId);
      }
      for (const [child, root] of this.#childToRoot) {
        if (root === subscriber.rootSessionId) this.#childToRoot.delete(child);
      }
      for (const [reqId, root] of this.#requestToRoot) {
        if (root === subscriber.rootSessionId) this.#requestToRoot.delete(reqId);
      }
      this.scheduleIdleIfUnused();
    };
  }

  scheduleIdleIfUnused(): void {
    if (this.#subscribers.size === 0 && !this.#dead) {
      this.#clearIdleTimer();
      if (this.#idleTtlMs <= 0) return;
      this.#idleTimer = setTimeout(() => {
        this.#idleTimer = undefined;
        if (this.#subscribers.size === 0) void this.dispose();
      }, this.#idleTtlMs);
      this.#idleTimer.unref?.();
    }
  }

  async dispose(): Promise<void> {
    if (this.#dead) return;
    this.#dead = true;
    this.#clearIdleTimer();
    this.#onEvict(this);
    this.#eventAbort.abort();
    this.#subscribers.clear();
    this.#childToRoot.clear();
    this.#requestToRoot.clear();
    const child = this.server.childProcess;
    if (child.exitCode === null && child.signalCode === null) {
      try {
        await this.request.json("/global/dispose", {
          method: "POST",
          body: "{}",
          signal: AbortSignal.timeout(2_000),
        });
      } catch {
        // Process termination below is the cleanup backstop.
      }
    }
    await this.#terminate(child);
    await this.#eventLoop?.catch(() => undefined);
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer !== undefined) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = undefined;
    }
  }

  #notifyDead(detail?: string, stderr?: string): void {
    if (this.#dead) return;
    this.#dead = true;
    this.#clearIdleTimer();
    this.#onEvict(this);
    this.#eventAbort.abort();
    const subs = [...this.#subscribers.values()];
    this.#subscribers.clear();
    this.#childToRoot.clear();
    this.#requestToRoot.clear();
    for (const sub of subs) sub.onBackendExit(detail, stderr);
  }

  async #openEventStream(): Promise<ReadableStream<Uint8Array>> {
    const response = await this.request.fetch("/event", { signal: this.#eventAbort.signal });
    if (!response.ok || !response.body) {
      throw new ProtocolError(
        "opencode",
        `OpenCode event subscription failed: HTTP ${response.status}`,
      );
    }
    return response.body;
  }

  async #runEventStream(initial: ReadableStream<Uint8Array>): Promise<void> {
    let stream = initial;
    for (let attempt = 1; ; attempt += 1) {
      const failure = await this.#consumeEventStream(stream).then(
        () => "the stream ended",
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
      if (this.#dead || this.#eventAbort.signal.aborted) return;

      if (attempt > EVENT_STREAM_RETRIES) {
        this.#notifyDead(`OpenCode event stream failed: ${failure}`);
        await this.#terminate(this.server.childProcess);
        return;
      }
      const notice = `OpenCode event stream dropped (${failure}); reconnecting.`
        + " Frames carry no id, so events during the gap are unrecoverable.";
      for (const sub of this.#subscribers.values()) sub.onReconnectNotice(notice);
      try {
        await delay(EVENT_STREAM_RETRY_DELAY_MS, this.#eventAbort.signal);
        stream = await this.#openEventStream();
      } catch (error) {
        if (this.#dead || this.#eventAbort.signal.aborted) return;
        this.#notifyDead(
          `OpenCode event stream could not be reopened: ${error instanceof Error ? error.message : String(error)}`,
        );
        await this.#terminate(this.server.childProcess);
        return;
      }
      await Promise.all([...this.#subscribers.values()].map((sub) => sub.onReconcile()));
    }
  }

  async #consumeEventStream(stream: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const sse = new SseFrameDecoder();
    const onAbort = () => {
      void reader.cancel().catch(() => undefined);
    };
    if (this.#eventAbort.signal.aborted) {
      onAbort();
      reader.releaseLock();
      return;
    }
    this.#eventAbort.signal.addEventListener("abort", onAbort, { once: true });
    try {
      while (true) {
        const item = await reader.read();
        if (item.done) break;
        const text = decoder.decode(item.value, { stream: true });
        for (const frame of sse.push(text)) this.#dispatchFrame(frame);
      }
      const tail = decoder.decode();
      if (tail) {
        for (const frame of sse.push(tail)) this.#dispatchFrame(frame);
      }
    } finally {
      this.#eventAbort.signal.removeEventListener("abort", onAbort);
      reader.releaseLock();
    }
  }

  #resolveRoot(sessionId: string | undefined): string | undefined {
    if (!sessionId) return undefined;
    if (this.#subscribers.has(sessionId)) return sessionId;
    return this.#childToRoot.get(sessionId);
  }

  #dispatchFrame(data: string): void {
    if (this.#subscribers.size === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data) as unknown;
    } catch {
      for (const sub of this.#subscribers.values()) sub.onInvalidFrame(data);
      return;
    }

    if (!isRecord(parsed) || typeof parsed["type"] !== "string" || !isRecord(parsed["properties"])) {
      for (const sub of this.#subscribers.values()) sub.onParsedEvent(parsed);
      return;
    }

    const type = parsed["type"];
    const props = parsed["properties"];

    // Bind child subagent sessions to their parent root session.
    if (type === "session.created" || type === "session.updated") {
      const info = isRecord(props["info"]) ? props["info"] : undefined;
      const id = str(info, "id");
      const parentId = str(info, "parentID");
      const root = this.#resolveRoot(parentId) ?? this.#resolveRoot(id);
      if (id && parentId && root !== undefined && id !== root) {
        this.#childToRoot.set(id, root);
      }
      if (root !== undefined) {
        this.#subscribers.get(root)?.onParsedEvent(parsed);
      }
      return;
    }

    if (type === "permission.asked" || type === "question.asked" || type === "question.v2.asked") {
      const reqId = str(props, "id");
      const sid = str(props, "sessionID");
      const root = this.#resolveRoot(sid);
      if (root !== undefined) {
        if (reqId) this.#requestToRoot.set(reqId, root);
        this.#subscribers.get(root)?.onParsedEvent(parsed);
      } else if (this.#subscribers.size === 1) {
        const only = this.#subscribers.values().next().value!;
        if (reqId) this.#requestToRoot.set(reqId, only.rootSessionId);
        only.onParsedEvent(parsed);
      }
      return;
    }

    if (
      type === "permission.replied"
      || type === "question.replied"
      || type === "question.v2.replied"
      || type === "question.rejected"
      || type === "question.v2.rejected"
    ) {
      const reqId = str(props, "requestID");
      const root = reqId ? this.#requestToRoot.get(reqId) : undefined;
      if (root !== undefined) {
        this.#requestToRoot.delete(reqId!);
        this.#subscribers.get(root)?.onParsedEvent(parsed);
        return;
      }
      for (const sub of this.#subscribers.values()) sub.onParsedEvent(parsed);
      return;
    }

    const part = isRecord(props["part"]) ? props["part"] : undefined;
    const info = isRecord(props["info"]) ? props["info"] : undefined;
    const sessionId = str(props, "sessionID") ?? str(part, "sessionID") ?? str(info, "sessionID");
    if (sessionId !== undefined) {
      const root = this.#resolveRoot(sessionId);
      if (root !== undefined) this.#subscribers.get(root)?.onParsedEvent(parsed);
      return;
    }

    // Session-unscoped events (e.g. file.edited): deliver to active subscribers.
    for (const sub of this.#subscribers.values()) sub.onParsedEvent(parsed);
  }
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolvePromise();
    }, ms);
    const onAbort = () => {
      clearTimeout(timeout);
      rejectPromise(new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class OpencodeServerPool {
  readonly #servers = new Map<string, SharedOpencodeServer>();
  readonly #starting = new Map<string, Promise<SharedOpencodeServer>>();
  #exitHookRegistered = false;

  #registerExitHook(): void {
    if (this.#exitHookRegistered || typeof process === "undefined") return;
    this.#exitHookRegistered = true;
    process.once("exit", () => {
      for (const shared of this.#servers.values()) {
        const pid = shared.server.childProcess.pid;
        if (pid === undefined) continue;
        try {
          if (process.platform !== "win32") process.kill(-pid, "SIGTERM");
          else process.kill(pid, "SIGTERM");
        } catch {
          try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ }
        }
      }
      this.#servers.clear();
    });
  }

  async acquire(options: OpencodePoolAcquireOptions): Promise<SharedOpencodeLease> {
    const key = fingerprintOpencodeServer(options);
    const existing = this.#servers.get(key);
    if (existing !== undefined && !existing.dead) {
      return {
        server: existing.server,
        request: existing.request,
        reused: true,
        subscribe: (sub) => existing.subscribe(sub),
        releaseIfUnused: () => existing.scheduleIdleIfUnused(),
      };
    }
    const server = await this.#getOrStart(key, options);
    return {
      server: server.server,
      request: server.request,
      reused: false,
      subscribe: (sub) => server.subscribe(sub),
      releaseIfUnused: () => server.scheduleIdleIfUnused(),
    };
  }

  /** Eagerly boot `opencode serve` and open its shared `/event` SSE stream. */
  async warm(options: OpencodePoolAcquireOptions): Promise<boolean> {
    const key = fingerprintOpencodeServer(options);
    try {
      const existing = this.#servers.get(key);
      const server = existing !== undefined && !existing.dead
        ? existing
        : await this.#getOrStart(key, options);
      if (existing !== undefined && !existing.dead && server.server.childProcess.pid !== undefined) {
        options.onSpawn?.(server.server.childProcess.pid);
      }
      await server.ensureEventStream();
      server.scheduleIdleIfUnused();
      return !server.dead;
    } catch {
      return false;
    }
  }

  get size(): number {
    return this.#servers.size;
  }

  async disposeAll(): Promise<void> {
    const pending = [...this.#starting.values()];
    this.#starting.clear();
    const settled = await Promise.all(pending.map((p) => p.catch(() => undefined)));
    const servers = new Set<SharedOpencodeServer>(this.#servers.values());
    for (const s of settled) if (s) servers.add(s);
    this.#servers.clear();
    await Promise.all([...servers].map((server) => server.dispose()));
  }

  async #getOrStart(key: string, options: OpencodePoolAcquireOptions): Promise<SharedOpencodeServer> {
    const existing = this.#servers.get(key);
    if (existing !== undefined && !existing.dead) return existing;
    const inflight = this.#starting.get(key);
    if (inflight !== undefined) return inflight;

    const work = (async (): Promise<SharedOpencodeServer> => {
      this.#registerExitHook();
      if (this.#servers.size >= MAX_POOLED_SERVERS) {
        for (const candidate of this.#servers.values()) {
          if (candidate.activeCount === 0) {
            void candidate.dispose();
            break;
          }
        }
      }
      const { server, request } = await options.startServer();
      const shared = new SharedOpencodeServer(
        key,
        server,
        request,
        options.terminateProcess,
        options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS,
        (evicted) => {
          if (this.#servers.get(evicted.key) === evicted) this.#servers.delete(evicted.key);
        },
      );
      this.#servers.set(key, shared);
      return shared;
    })().finally(() => {
      if (this.#starting.get(key) === work) this.#starting.delete(key);
    });

    this.#starting.set(key, work);
    return work;
  }
}

export const defaultOpencodePool = new OpencodeServerPool();
