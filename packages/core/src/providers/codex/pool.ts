import { createHash } from "node:crypto";
import type { SpawnOptionsWithoutStdio } from "node:child_process";
import { ProtocolError } from "../../errors.js";
import {
  CodexJsonRpcClient,
  type CodexRequestId,
  type CodexRpcConnection,
  type CodexRpcMessage,
} from "./protocol.js";

const DEFAULT_IDLE_TTL_MS = 120_000;
const INIT_TIMEOUT_MS = 60_000;
const MAX_POOLED_SERVERS = 4;
const RELEASE_TIMEOUT_MS = 10_000;
const RESUME_TIMEOUT_MS = 60_000;
const RESUME_RETRY_MS = 100;

/** Env keys that can change Codex auth, config, or binary/tool behavior. */
const CODEX_ENV_FINGERPRINT_KEYS = [
  "CODEX_HOME",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_ORG_ID",
  "OPENAI_PROJECT_ID",
  "HOME",
  "USERPROFILE",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "PATH",
  "Path",
] as const;

export interface CodexPoolAcquireOptions {
  binary: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Caller's explicit `options.env` overrides, hashed in full so custom vars isolate cleanly. */
  explicitEnv?: Record<string, string>;
  idleTtlMs?: number;
  onSpawn?: (pid: number) => void;
  /** Injectable spawner for tests/benchmarks. */
  spawnClient?: (binary: string, options: SpawnOptionsWithoutStdio) => CodexRpcConnection & { process?: { pid?: number | undefined } };
}

export interface PooledCodexHandle {
  readonly connection: CodexRpcConnection;
  readonly pid: number | undefined;
  readonly reused: boolean;
}

type JsonObject = Record<string, unknown>;

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(record: JsonObject | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" ? value : undefined;
}

function fingerprintCodexServer(
  binary: string,
  env: NodeJS.ProcessEnv,
  explicitEnv?: Record<string, string>,
): string {
  const hash = createHash("sha256");
  hash.update(binary);
  hash.update("\0");
  for (const key of CODEX_ENV_FINGERPRINT_KEYS) {
    hash.update(key);
    hash.update("=");
    hash.update(env[key] ?? "");
    hash.update("\0");
  }
  if (explicitEnv !== undefined) {
    const keys = Object.keys(explicitEnv).sort();
    for (const key of keys) {
      hash.update("E:");
      hash.update(key);
      hash.update("=");
      hash.update(explicitEnv[key] ?? "");
      hash.update("\0");
    }
  }
  return hash.digest("hex");
}

/**
 * One persistent, already-initialized `codex app-server --stdio` shared by
 * multiple concurrent `CodexSession` instances via `threadId` routing.
 */
class SharedCodexServer {
  readonly key: string;
  readonly client: CodexRpcConnection & { process?: { pid?: number | undefined } };
  readonly #idleTtlMs: number;
  readonly #onEvict: (server: SharedCodexServer) => void;

  #initPromise: Promise<unknown> | undefined;
  #initialized = false;
  #dead = false;
  readonly #modelListCache = new Map<string, { value: unknown; expiresAt: number }>();
  #idleTimer: ReturnType<typeof setTimeout> | undefined;

  readonly #sessions = new Set<PooledCodexConnection>();
  readonly #byThread = new Map<string, PooledCodexConnection>();
  readonly #unattached = new Set<PooledCodexConnection>();
  readonly #requestOwners = new Map<string, { id: CodexRequestId; connection: PooledCodexConnection }>();
  /** Threads with a turn running, whoever owns them. */
  readonly #active = new Set<string>();
  /** Threads whose session closed during a turn (a subagent's, say), released once it ends. */
  readonly #leaving = new Set<string>();
  readonly #unsubscribe: Array<() => void>;

  constructor(
    key: string,
    client: CodexRpcConnection & { process?: { pid?: number | undefined } },
    idleTtlMs: number,
    onEvict: (server: SharedCodexServer) => void,
  ) {
    this.key = key;
    this.client = client;
    this.#idleTtlMs = idleTtlMs;
    this.#onEvict = onEvict;
    this.#unsubscribe = [
      client.onMessage((message) => this.#routeMessage(message)),
      client.onInvalidMessage((line) => {
        for (const session of this.#sessions) session.deliverInvalid(line);
      }),
      client.onExit((error, details) => {
        this.#dead = true;
        this.#clearIdleTimer();
        this.#onEvict(this);
        for (const session of [...this.#sessions]) session.deliverExit(error, details);
        this.#sessions.clear();
        this.#byThread.clear();
        this.#unattached.clear();
        this.#requestOwners.clear();
        this.#active.clear();
        this.#leaving.clear();
      }),
    ];
  }

  get pid(): number | undefined {
    return this.client.process?.pid;
  }

  get dead(): boolean {
    return this.#dead;
  }

  get activeCount(): number {
    return this.#sessions.size;
  }

  /** Run the server-level `initialize` + `initialized` handshake once. */
  ensureInitialized(params?: unknown, timeoutMs = INIT_TIMEOUT_MS): Promise<unknown> {
    if (this.#dead) {
      return Promise.reject(new ProtocolError("codex", "shared codex app-server is closed"));
    }
    if (this.#initPromise !== undefined) return this.#initPromise;
    const initParams = params ?? {
      clientInfo: { name: "klein-kit", title: "Klein Kit", version: "1.5.0-next.0" },
      capabilities: { experimentalApi: true, requestAttestation: false },
    };
    const promise = this.client.request("initialize", initParams, timeoutMs).then(
      (result) => {
        this.#initialized = true;
        this.client.notify("initialized");
        return result;
      },
      (error: unknown) => {
        this.#dead = true;
        this.#onEvict(this);
        void this.dispose();
        throw error;
      },
    );
    this.#initPromise = promise;
    return promise;
  }

  get isInitialized(): boolean {
    return this.#initialized;
  }

  /** Cache `model/list` pages across multiplexed sessions for 60s so `#subagentEffort` and `#defaultEffort` are 0ms. */
  async cachedModelList(params: unknown, timeoutMs?: number): Promise<unknown> {
    const cursor = isRecord(params) && typeof params["cursor"] === "string" ? params["cursor"] : "";
    const now = Date.now();
    const hit = this.#modelListCache.get(cursor);
    if (hit !== undefined && hit.expiresAt > now) return hit.value;
    const value = await this.client.request("model/list", params, timeoutMs);
    this.#modelListCache.set(cursor, { value, expiresAt: now + 60_000 });
    return value;
  }

  attach(): PooledCodexConnection {
    this.#clearIdleTimer();
    const connection = new PooledCodexConnection(this);
    this.#sessions.add(connection);
    this.#unattached.add(connection);
    return connection;
  }

  bindThread(threadId: string, connection: PooledCodexConnection): void {
    this.#unattached.delete(connection);
    this.#leaving.delete(threadId);
    this.#byThread.set(threadId, connection);
  }

  /** Before a turn is asked for: the server's own status only follows once it has begun. */
  turnStarting(threadId: string): void {
    this.#active.add(threadId);
  }

  turnEnded(threadId: string): void {
    this.#active.delete(threadId);
    if (this.#leaving.delete(threadId)) this.release(threadId);
  }

  /**
   * Let go of a thread no session owns. The server keeps a subscribed thread,
   * its history and its MCP servers for as long as it runs. During a turn it
   * stays subscribed, so that what the turn asks for is still turned down
   * rather than waited on forever.
   */
  release(threadId: string): void {
    if (this.#dead || this.#byThread.has(threadId)) return;
    if (this.#active.has(threadId)) {
      this.#leaving.add(threadId);
      return;
    }
    // Closing never waits for the answer. A resume sent after this is safe: the
    // server takes the requests for one thread in the order they came.
    void this.client.request("thread/unsubscribe", { threadId }, RELEASE_TIMEOUT_MS).catch(() => undefined);
  }

  /** Resume a thread. While the server is unloading it, it refuses and asks to be tried again. */
  async resume(connection: PooledCodexConnection, threadId: string, params: unknown, timeoutMs = RESUME_TIMEOUT_MS): Promise<unknown> {
    this.bindThread(threadId, connection);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (connection.closed || this.#dead) {
        throw new ProtocolError("codex", "codex app-server connection is closed", { method: "thread/resume" });
      }
      try {
        return await this.client.request("thread/resume", params, Math.max(1, deadline - Date.now()));
      } catch (error) {
        const unloading = error instanceof Error && /is closing; retry/.test(error.message);
        if (!unloading || Date.now() + RESUME_RETRY_MS >= deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, RESUME_RETRY_MS));
      }
    }
  }

  detach(connection: PooledCodexConnection): void {
    this.#sessions.delete(connection);
    this.#unattached.delete(connection);
    for (const [key, owner] of this.#requestOwners) {
      if (owner.connection !== connection) continue;
      this.#requestOwners.delete(key);
      // Left unanswered, it would hold up its turn, and so the thread, for good.
      if (!this.#dead) this.client.respondError(owner.id, -32601, "the session was closed");
    }
    for (const [threadId, owner] of this.#byThread) {
      if (owner !== connection) continue;
      this.#byThread.delete(threadId);
      this.release(threadId);
    }
    if (this.#sessions.size === 0 && !this.#dead) {
      this.#scheduleIdleDispose();
    }
  }

  scheduleIdleIfUnused(): void {
    if (this.#sessions.size === 0 && !this.#dead) {
      this.#scheduleIdleDispose();
    }
  }

  async dispose(): Promise<void> {
    if (this.#dead) return;
    this.#dead = true;
    this.#clearIdleTimer();
    this.#onEvict(this);
    for (const off of this.#unsubscribe) off();
    this.#unsubscribe.length = 0;
    this.#sessions.clear();
    this.#byThread.clear();
    this.#unattached.clear();
    this.#requestOwners.clear();
    this.#active.clear();
    this.#leaving.clear();
    await this.client.close().catch(() => undefined);
  }

  #scheduleIdleDispose(): void {
    this.#clearIdleTimer();
    if (this.#idleTtlMs <= 0) return;
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined;
      if (this.#sessions.size === 0) void this.dispose();
    }, this.#idleTtlMs);
    this.#idleTimer.unref?.();
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer !== undefined) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = undefined;
    }
  }

  #routeMessage(message: CodexRpcMessage): void {
    const method = message.method;
    // Responses (id without method) belong to individual request() promises on
    // CodexJsonRpcClient; never fan them out across unrelated multiplexed sessions.
    if (method === undefined) return;

    const params = isRecord(message.params) ? message.params : undefined;
    const isServerRequest = message.id !== undefined;

    if (isServerRequest && method === "currentTime/read") {
      this.client.respond(message.id!, { currentTimeAt: Math.floor(Date.now() / 1000) });
      return;
    }

    if (method === "serverRequest/resolved") {
      const rpcId = params?.["requestId"];
      if (typeof rpcId === "string" || typeof rpcId === "number") {
        const owner = this.#requestOwners.get(String(rpcId));
        if (owner !== undefined) {
          this.#requestOwners.delete(String(rpcId));
          owner.connection.deliverMessage(message);
          return;
        }
      }
      return;
    }

    const threadId = str(params, "threadId")
      ?? (isRecord(params?.["thread"]) ? str(params["thread"] as JsonObject, "id") : undefined);

    if (threadId !== undefined) {
      if (method === "thread/status/changed") {
        const status = isRecord(params?.["status"]) ? str(params["status"] as JsonObject, "type") : undefined;
        if (status === "active") this.#active.add(threadId);
        else this.turnEnded(threadId);
      }
      let owner = this.#byThread.get(threadId);
      if (owner === undefined && method === "thread/started" && this.#unattached.size === 1) {
        const single = this.#unattached.values().next().value;
        if (single !== undefined) {
          this.bindThread(threadId, single);
          owner = single;
        }
      }
      if (owner !== undefined) {
        this.#trackSubagentThreads(method, params, owner);
        if (isServerRequest) this.#requestOwners.set(String(message.id!), { id: message.id!, connection: owner });
        owner.deliverMessage(message);
        return;
      }
      if (isServerRequest) {
        this.client.respondError(message.id!, -32601, `no active session for thread ${threadId}`);
      }
      return;
    }

    // Global notifications (e.g. account/rateLimits/updated, configWarning) broadcast to all sessions.
    if (!isServerRequest) {
      for (const session of this.#sessions) session.deliverMessage(message);
      return;
    }

    // Unscoped server request: route if exactly one session is attached, else decline.
    if (this.#sessions.size === 1) {
      const only = this.#sessions.values().next().value!;
      this.#requestOwners.set(String(message.id!), { id: message.id!, connection: only });
      only.deliverMessage(message);
    } else {
      this.client.respondError(message.id!, -32601, `unsupported unscoped Codex server request: ${method}`);
    }
  }

  /** Bind spawned subagent thread ids so their notifications route to the parent session. */
  #trackSubagentThreads(method: string, params: JsonObject | undefined, owner: PooledCodexConnection): void {
    if (method !== "item/started" && method !== "item/completed") return;
    const item = isRecord(params?.["item"]) ? (params["item"] as JsonObject) : undefined;
    if (!item) return;
    const type = str(item, "type");
    if (type === "collabAgentToolCall") {
      const ids = item["receiverThreadIds"];
      if (Array.isArray(ids)) {
        for (const id of ids) {
          if (typeof id === "string" && id.length > 0) this.#byThread.set(id, owner);
        }
      }
      const states = item["agentsStates"];
      if (isRecord(states)) {
        for (const id of Object.keys(states)) {
          if (id.length > 0) this.#byThread.set(id, owner);
        }
      }
    } else if (type === "subAgentActivity") {
      const agentThreadId = str(item, "agentThreadId");
      if (agentThreadId) this.#byThread.set(agentThreadId, owner);
    }
  }
}

/**
 * Per-session view over a {@link SharedCodexServer}. Implements the exact
 * {@link CodexRpcConnection} interface so {@link CodexSession} works unchanged.
 */
class PooledCodexConnection implements CodexRpcConnection {
  readonly #server: SharedCodexServer;
  readonly #messageListeners = new Set<(message: CodexRpcMessage) => void>();
  readonly #invalidListeners = new Set<(line: string) => void>();
  readonly #exitListeners = new Set<(error?: string, details?: { stderr?: string }) => void>();
  #closed = false;

  constructor(server: SharedCodexServer) {
    this.#server = server;
  }

  get closed(): boolean {
    return this.#closed;
  }

  async request(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    if (this.#closed || this.#server.dead) {
      throw new ProtocolError("codex", "codex app-server connection is closed", { method });
    }
    if (method === "initialize") {
      return this.#server.ensureInitialized(params, timeoutMs);
    }
    if (method === "model/list") {
      return this.#server.cachedModelList(params, timeoutMs);
    }
    const target = isRecord(params) ? str(params, "threadId") : undefined;
    let result: unknown;
    if (method === "thread/resume" && target) {
      result = await this.#server.resume(this, target, params, timeoutMs);
    } else if (method === "turn/start" && target) {
      this.#server.turnStarting(target);
      try {
        result = await this.#server.client.request(method, params, timeoutMs);
      } catch (error) {
        this.#server.turnEnded(target);
        throw error;
      }
    } else {
      result = await this.#server.client.request(method, params, timeoutMs);
    }
    if (method === "thread/start" || method === "thread/resume" || method === "thread/fork") {
      const response = isRecord(result) ? result : undefined;
      const thread = isRecord(response?.["thread"]) ? (response["thread"] as JsonObject) : undefined;
      const threadId = str(thread, "id") ?? target;
      // Closed while it was starting: nothing will ever own the thread.
      if (threadId && this.#closed) this.#server.release(threadId);
      else if (threadId) this.#server.bindThread(threadId, this);
    }
    return result;
  }

  notify(method: string, params?: unknown): void {
    if (this.#closed || this.#server.dead) return;
    // Shared server already sent `initialized` once when it completed `initialize`.
    if (method === "initialized" && this.#server.isInitialized) return;
    this.#server.client.notify(method, params);
  }

  respond(id: CodexRequestId, result: unknown): void {
    if (this.#closed || this.#server.dead) return;
    this.#server.client.respond(id, result);
  }

  respondError(id: CodexRequestId, code: number, message: string, data?: unknown): void {
    if (this.#closed || this.#server.dead) return;
    this.#server.client.respondError(id, code, message, data);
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

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#server.detach(this);
    this.#messageListeners.clear();
    this.#invalidListeners.clear();
    this.#exitListeners.clear();
  }

  deliverMessage(message: CodexRpcMessage): void {
    if (this.#closed) return;
    for (const listener of this.#messageListeners) listener(message);
  }

  deliverInvalid(line: string): void {
    if (this.#closed) return;
    for (const listener of this.#invalidListeners) listener(line);
  }

  deliverExit(error?: string, details?: { stderr?: string }): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const listener of this.#exitListeners) listener(error, details);
    this.#messageListeners.clear();
    this.#invalidListeners.clear();
    this.#exitListeners.clear();
  }
}

export class CodexServerPool {
  readonly #servers = new Map<string, SharedCodexServer>();
  #exitHookRegistered = false;

  #registerExitHook(): void {
    if (this.#exitHookRegistered || typeof process === "undefined") return;
    this.#exitHookRegistered = true;
    process.once("exit", () => {
      for (const server of this.#servers.values()) {
        const pid = server.pid;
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

  acquire(options: CodexPoolAcquireOptions): PooledCodexHandle {
    const key = fingerprintCodexServer(options.binary, options.env, options.explicitEnv);
    const existing = this.#servers.get(key);
    if (existing !== undefined && !existing.dead) {
      return {
        connection: existing.attach(),
        pid: existing.pid,
        reused: true,
      };
    }
    const server = this.#createServer(key, options);
    return {
      connection: server.attach(),
      pid: server.pid,
      reused: false,
    };
  }

  /** Eagerly boot and `initialize` a shared `codex app-server` for the given env. */
  async warm(options: CodexPoolAcquireOptions): Promise<boolean> {
    const key = fingerprintCodexServer(options.binary, options.env, options.explicitEnv);
    let server = this.#servers.get(key);
    if (server === undefined || server.dead) {
      server = this.#createServer(key, options);
    }
    if (server.pid !== undefined) options.onSpawn?.(server.pid);
    try {
      await server.ensureInitialized();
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
    const servers = [...this.#servers.values()];
    this.#servers.clear();
    await Promise.all(servers.map((server) => server.dispose()));
  }

  #createServer(key: string, options: CodexPoolAcquireOptions): SharedCodexServer {
    this.#registerExitHook();
    if (this.#servers.size >= MAX_POOLED_SERVERS) {
      // Evict the oldest idle server if possible.
      for (const candidate of this.#servers.values()) {
        if (candidate.activeCount === 0) {
          void candidate.dispose();
          break;
        }
      }
    }
    const spawn = options.spawnClient ?? ((bin, opts) => CodexJsonRpcClient.spawn(bin, opts));
    const client = spawn(options.binary, {
      cwd: options.cwd,
      env: options.env,
    });
    const server = new SharedCodexServer(
      key,
      client,
      options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS,
      (evicted) => {
        if (this.#servers.get(evicted.key) === evicted) this.#servers.delete(evicted.key);
      },
    );
    this.#servers.set(key, server);
    return server;
  }
}

export const defaultCodexPool = new CodexServerPool();
