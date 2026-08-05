import type {
  AgentEvent,
  AgentSession,
  CreateAgentOptions,
  PermissionHandler,
  ProviderId,
  ProviderStatus,
  ResumeSessionOptions,
} from "@klein-kit/core";
import {
  CLOSE_UNAUTHORIZED,
  PROTOCOL_VERSION,
  WS_PATH,
} from "@klein-kit/protocol";
import type {
  OpName,
  OpParams,
  OpResult,
  ServerFrame,
  SessionInfo,
} from "@klein-kit/protocol";
import { RemoteError, connectionLost, reconstructError } from "./errors.js";
import { RemoteAgentSession } from "./session.js";
import type { SessionRpc } from "./session.js";
import { RemoteWorkflowMirror } from "./workflow.js";
import type { RemoteWorkflowRun, WorkflowRpc } from "./workflow.js";
import type { WorkflowDefinition } from "@klein-kit/orchestrate";
import type { WorkflowSnapshot } from "@klein-kit/protocol";

export type ConnectionState = "connecting" | "connected" | "reconnecting" | "blocked" | "closed";

/** Minimal WebSocket surface; satisfied by browsers, Node >= 22, and `ws`. */
export interface WebSocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "close", listener: (event: { code: number; reason: string }) => void): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
}

export interface ConnectOptions {
  /** Bearer token the server printed/was given at startup. */
  token?: string;
  /**
   * WebSocket factory for platforms without a global WebSocket (Node 20/21):
   * `webSocket: (url) => new WS(url)` with `import WS from "ws"`.
   */
  webSocket?: (url: string) => WebSocketLike;
  /** Liveness ping cadence while connected, ms. 0 disables. Default 30 000. */
  pingIntervalMs?: number;
  /** Time a ping may take before the socket is declared dead. Default 10 000. */
  pingTimeoutMs?: number;
  /** Reconnect backoff ceiling, ms. Default 16 000. */
  maxBackoffMs?: number;
  /** How long the server has to say hello after the socket opens. Default 10 000. */
  helloTimeoutMs?: number;
}

export interface RemoteCreateAgentOptions extends Omit<CreateAgentOptions, "onPermissionRequest"> {
  onPermissionRequest?: PermissionHandler;
}

export interface RemoteResumeSessionOptions
  extends Omit<ResumeSessionOptions, "onPermissionRequest"> {
  onPermissionRequest?: PermissionHandler;
}

export interface AttachOptions {
  onPermissionRequest?: PermissionHandler;
}

/** A remote session as handed out by the client: core AgentSession plus detach. */
export interface RemoteSession extends AgentSession {
  /** Reattach cursor — last event seq folded into this mirror. */
  readonly lastSeq: number;
  readonly pendingPermissions: readonly import("@klein-kit/core").PermissionRequest[];
  /** Stop mirroring but leave the hosted session running on the server. */
  detach(): Promise<void>;
}

interface PendingRequest {
  op: OpName;
  resolve: (value: never) => void;
  reject: (error: Error) => void;
}

interface ParkedPrompt {
  params: OpParams<"prompt">;
  resolve: (value: OpResult<"prompt">) => void;
  reject: (error: Error) => void;
}

const BACKOFF_BASE_MS = 250;
const STABLE_RESET_MS = 30_000;

/**
 * Connect to a @klein-kit/server. Resolves once the hello handshake
 * completes; afterwards the client reconnects forever on transient failures
 * (exponential backoff, 250 ms → 16 s, jittered, reset after 30 s stable),
 * reattaching every live mirror with its seq cursor and re-sending
 * unacknowledged prompts (idempotent by turnId).
 */
export async function connect(url: string, options: ConnectOptions = {}): Promise<KleinClient> {
  const client = new KleinClient(url, options);
  await client.start();
  return client;
}

export interface RunWorkflowOptions {
  /** Providers allowed for "auto" step selection, probed on the server. */
  autoProviders?: ProviderId[];
  /** Client-generated id; re-sending with the same id never double-runs. */
  workflowId?: string;
}

export class KleinClient implements SessionRpc, WorkflowRpc {
  readonly url: string;

  #options: ConnectOptions;
  #wsUrl: string;
  #factory: (url: string) => WebSocketLike;
  #state: ConnectionState = "connecting";
  #stateListeners = new Set<(state: ConnectionState) => void>();

  #socket: WebSocketLike | undefined;
  /** Bumped per socket so stale event listeners can be ignored. */
  #generation = 0;
  #helloSeen = false;

  #nextId = 1;
  #pending = new Map<number, PendingRequest>();
  #parkedPrompts: ParkedPrompt[] = [];
  #sessions = new Map<string, RemoteAgentSession>();
  #workflows = new Map<string, RemoteWorkflowMirror>();
  /**
   * Events for sessions we haven't adopted yet. A network burst can deliver
   * the frames right behind the reply that introduces the session — all
   * within one synchronous dispatch, before the reply's await continuation
   * runs — so unroutable frames are held and drained on adoption.
   */
  #orphanFrames = new Map<string, Array<{ seq: number; event: AgentEvent }>>();

  #attempt = 0;
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  #stableTimer: ReturnType<typeof setTimeout> | undefined;
  #pingTimer: ReturnType<typeof setInterval> | undefined;
  #closedByUser = false;

  constructor(url: string, options: ConnectOptions) {
    this.url = url;
    this.#options = options;
    this.#wsUrl = buildWsUrl(url, options.token);
    this.#factory = options.webSocket ?? defaultFactory;
  }

  // ---- connection lifecycle ------------------------------------------------

  get state(): ConnectionState {
    return this.#state;
  }

  onStateChange(listener: (state: ConnectionState) => void): () => void {
    this.#stateListeners.add(listener);
    return () => this.#stateListeners.delete(listener);
  }

  #setState(state: ConnectionState): void {
    if (this.#state === state) return;
    this.#state = state;
    for (const listener of [...this.#stateListeners]) listener(state);
  }

  /** First connection attempt; rejects instead of retrying so bad addresses/tokens fail fast. */
  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.#openSocket(resolve, (error) => {
        this.#setState(error instanceof RemoteError && error.code === "UNAUTHORIZED" ? "blocked" : "closed");
        reject(error);
      });
    });
  }

  #openSocket(onReady?: () => void, onFail?: (error: Error) => void): void {
    const generation = ++this.#generation;
    this.#helloSeen = false;
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      if (onFail) onFail(error);
      else this.#scheduleReconnect(error);
    };
    const ready = (): void => {
      if (settled) return;
      settled = true;
      onReady?.();
    };

    let socket: WebSocketLike;
    try {
      socket = this.#factory(this.#wsUrl);
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    this.#socket = socket;

    const helloTimer = setTimeout(() => {
      if (!this.#helloSeen && this.#generation === generation) {
        socket.close();
        fail(connectionLost("server did not say hello in time"));
      }
    }, this.#options.helloTimeoutMs ?? 10_000);
    unref(helloTimer);

    socket.addEventListener("open", () => {
      // Connected at the TCP/WS level; wait for hello before trusting it.
    });
    socket.addEventListener("message", (event) => {
      if (this.#generation !== generation) return;
      const text = typeof event.data === "string" ? event.data : String(event.data);
      let frame: ServerFrame;
      try {
        frame = JSON.parse(text) as ServerFrame;
      } catch {
        return;
      }
      if (frame.t === "hello") {
        clearTimeout(helloTimer);
        if (frame.protocol !== PROTOCOL_VERSION) {
          this.#closedByUser = true; // No point retrying a protocol mismatch.
          socket.close();
          this.#setState("blocked");
          fail(new RemoteError("BAD_REQUEST", `server speaks klein-remote/${frame.protocol}, this client speaks /${PROTOCOL_VERSION}`));
          return;
        }
        this.#helloSeen = true;
        this.#onConnected();
        ready();
        return;
      }
      this.#onFrame(frame);
    });
    socket.addEventListener("close", (event) => {
      if (this.#generation !== generation) return;
      clearTimeout(helloTimer);
      if (event.code === CLOSE_UNAUTHORIZED) {
        this.#setState("blocked");
        const error = new RemoteError("UNAUTHORIZED", "server rejected the token");
        this.#rejectInFlight(error);
        fail(error);
        return;
      }
      fail(connectionLost(`socket closed (${event.code})`));
      this.#handleDisconnect(`socket closed (${event.code})`);
    });
    socket.addEventListener("error", () => {
      // The close event follows and carries the useful information.
    });
  }

  #onConnected(): void {
    this.#setState("connected");
    if (this.#stableTimer) clearTimeout(this.#stableTimer);
    this.#stableTimer = setTimeout(() => {
      this.#attempt = 0;
    }, STABLE_RESET_MS);
    unref(this.#stableTimer);
    this.#startPing();
    void this.#reattachAndResend();
  }

  async #reattachAndResend(): Promise<void> {
    for (const mirror of [...this.#sessions.values()]) {
      try {
        const { snapshot, replay } = await this.request("session.attach", {
          sessionId: mirror.id,
          afterSeq: mirror.lastSeq,
        });
        if (replay === "snapshot") mirror.applySnapshot(snapshot, true);
      } catch (error) {
        if (error instanceof RemoteError && error.code === "NOT_FOUND") {
          mirror.markDead("hosted session no longer exists on the server");
        }
        // CONNECTION_LOST here means we are already reconnecting again;
        // the next successful attach will pick the mirror up.
      }
    }
    for (const mirror of [...this.#workflows.values()]) {
      if (mirror.pendingRun) {
        // The run request never got a reply; re-send it (idempotent by id).
        this.#sendWorkflowRun(mirror);
        continue;
      }
      try {
        const { snapshot, replay } = await this.request("workflow.attach", {
          workflowId: mirror.workflowId,
          afterSeq: mirror.lastSeq,
        });
        mirror.applyAttach(snapshot, replay);
      } catch (error) {
        if (error instanceof RemoteError && error.code === "NOT_FOUND") {
          mirror.markDead("hosted workflow no longer exists on the server");
        }
      }
    }
    const parked = this.#parkedPrompts.splice(0);
    for (const prompt of parked) {
      this.#send("prompt", prompt.params, prompt.resolve, prompt.reject);
    }
  }

  #handleDisconnect(reason: string): void {
    this.#stopPing();
    this.#orphanFrames.clear(); // Reattach re-syncs; stale frames are useless.
    if (this.#stableTimer) clearTimeout(this.#stableTimer);
    this.#rejectInFlight(connectionLost(reason));
    if (this.#closedByUser) return;
    this.#scheduleReconnect(connectionLost(reason));
  }

  /** Reject non-prompt in-flight requests; park prompts for idempotent re-send. */
  #rejectInFlight(error: Error): void {
    for (const [id, pending] of [...this.#pending]) {
      this.#pending.delete(id);
      pending.reject(error);
    }
  }

  #scheduleReconnect(_cause: Error): void {
    if (this.#closedByUser || this.#state === "blocked" || this.#state === "closed") return;
    if (this.#reconnectTimer) return;
    this.#setState("reconnecting");
    const backoff = Math.min(this.#options.maxBackoffMs ?? 16_000, BACKOFF_BASE_MS * 2 ** this.#attempt);
    const delay = backoff * (0.5 + Math.random() * 0.5);
    this.#attempt += 1;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      if (this.#closedByUser) return;
      this.#openSocket();
    }, delay);
    unref(this.#reconnectTimer);
  }

  #startPing(): void {
    const interval = this.#options.pingIntervalMs ?? 30_000;
    if (interval <= 0) return;
    this.#pingTimer = setInterval(() => {
      const generation = this.#generation;
      const timeout = setTimeout(() => {
        if (this.#generation === generation && this.#state === "connected") {
          this.#socket?.close(4000, "ping timeout");
        }
      }, this.#options.pingTimeoutMs ?? 10_000);
      unref(timeout);
      void this.request("ping", {}).then(
        () => clearTimeout(timeout),
        () => clearTimeout(timeout),
      );
    }, interval);
    unref(this.#pingTimer);
  }

  #stopPing(): void {
    if (this.#pingTimer) clearInterval(this.#pingTimer);
    this.#pingTimer = undefined;
  }

  // ---- frames ---------------------------------------------------------------

  #onFrame(frame: ServerFrame): void {
    if (frame.t === "res") {
      const pending = this.#pending.get(frame.id);
      if (!pending) return;
      this.#pending.delete(frame.id);
      if (frame.ok) {
        pending.resolve(frame.result as never);
      } else {
        pending.reject(
          frame.error
            ? reconstructError(frame.error)
            : new RemoteError("INTERNAL", "malformed error reply"),
        );
      }
      return;
    }
    if (frame.t === "evt") {
      const mirror = this.#sessions.get(frame.sessionId);
      if (mirror) {
        mirror.onWireEvent(frame.seq, frame.event);
        return;
      }
      let held = this.#orphanFrames.get(frame.sessionId);
      if (!held) {
        held = [];
        this.#orphanFrames.set(frame.sessionId, held);
        // Bound the number of unknown sessions we hold frames for.
        if (this.#orphanFrames.size > 64) {
          const oldest = this.#orphanFrames.keys().next().value;
          if (oldest !== undefined) this.#orphanFrames.delete(oldest);
        }
      }
      held.push({ seq: frame.seq, event: frame.event });
      if (held.length > 512) held.shift();
      return;
    }
    if (frame.t === "wfevt") {
      // Workflow mirrors are pre-registered before their request is sent,
      // so an unroutable workflow frame belongs to nobody we care about.
      this.#workflows.get(frame.workflowId)?.onWireEvent(frame.seq, frame.event);
    }
  }

  // ---- SessionRpc ------------------------------------------------------------

  request<O extends OpName>(op: O, params: OpParams<O>): Promise<OpResult<O>> {
    return new Promise<OpResult<O>>((resolve, reject) => {
      if (this.#state === "closed" || this.#closedByUser) {
        reject(connectionLost("client is closed"));
        return;
      }
      if (this.#state !== "connected" || !this.#socket) {
        reject(connectionLost("not connected"));
        return;
      }
      this.#send(op, params, resolve as (value: never) => void, reject);
    });
  }

  /** Prompts survive reconnects: parked while offline, re-sent after reattach. */
  requestPrompt(params: OpParams<"prompt">): Promise<OpResult<"prompt">> {
    return new Promise<OpResult<"prompt">>((resolve, reject) => {
      if (this.#state === "closed" || this.#closedByUser) {
        reject(connectionLost("client is closed"));
        return;
      }
      if (this.#state !== "connected" || !this.#socket) {
        this.#parkedPrompts.push({ params, resolve, reject });
        return;
      }
      this.#send("prompt", params, resolve as (value: never) => void, (error) => {
        // A connection loss parks the prompt instead of failing the turn.
        if (error instanceof RemoteError && error.code === "CONNECTION_LOST" && !this.#closedByUser) {
          this.#parkedPrompts.push({ params, resolve, reject });
          return;
        }
        reject(error);
      });
    });
  }

  #send<O extends OpName>(
    op: O,
    params: OpParams<O>,
    resolve: (value: never) => void,
    reject: (error: Error) => void,
  ): void {
    const socket = this.#socket;
    if (!socket || this.#state !== "connected") {
      reject(connectionLost("not connected"));
      return;
    }
    const id = this.#nextId++;
    this.#pending.set(id, { op, resolve, reject });
    try {
      socket.send(JSON.stringify({ t: "req", id, op, params }));
    } catch (error) {
      this.#pending.delete(id);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  forget(sessionId: string): void {
    this.#sessions.delete(sessionId);
  }

  forgetWorkflow(workflowId: string): void {
    this.#workflows.delete(workflowId);
  }

  // ---- public API -------------------------------------------------------------

  async detect(providers?: ProviderId[]): Promise<ProviderStatus[]> {
    const { statuses } = await this.request("detect", providers ? { providers } : {});
    return statuses;
  }

  /** Start a session on the server. Mirrors core's createAgent. */
  async createAgent(options: RemoteCreateAgentOptions): Promise<RemoteSession> {
    const { provider, onPermissionRequest, ...wire } = options;
    if (onPermissionRequest && wire.permissionMode === undefined) wire.permissionMode = "ask";
    const snapshot = await this.request("session.create", { provider, options: wire });
    return this.#adopt(snapshot, onPermissionRequest);
  }

  /** Resume a provider-persisted session on the server. Mirrors core's resumeSession. */
  async resumeSession(options: RemoteResumeSessionOptions): Promise<RemoteSession> {
    const { provider, sessionId, onPermissionRequest, ...wire } = options;
    if (onPermissionRequest && wire.permissionMode === undefined) wire.permissionMode = "ask";
    const snapshot = await this.request("session.resume", {
      provider,
      nativeSessionId: sessionId,
      options: wire,
    });
    return this.#adopt(snapshot, onPermissionRequest);
  }

  /** Attach to a session another client (or a previous run) created. */
  async attach(sessionId: string, options: AttachOptions = {}): Promise<RemoteSession> {
    const existing = this.#sessions.get(sessionId);
    if (existing) return existing;
    const { snapshot } = await this.request("session.attach", { sessionId });
    return this.#adopt(snapshot, options.onPermissionRequest);
  }

  async listSessions(): Promise<SessionInfo[]> {
    const { sessions } = await this.request("session.list", {});
    return sessions;
  }

  /**
   * Run an @klein-kit/orchestrate workflow on the server. Returns the handle
   * synchronously (like core's prompt()): await it for the WorkflowResult,
   * iterate it for live events. The run keeps executing (and is
   * reattachable) if this client disconnects.
   */
  runWorkflow(definition: WorkflowDefinition, options: RunWorkflowOptions = {}): RemoteWorkflowRun {
    const workflowId = options.workflowId ?? globalThis.crypto.randomUUID();
    const mirror = new RemoteWorkflowMirror(this, workflowId, {
      name: definition.name,
      goal: definition.goal,
    });
    // Registered before the request is even sent, so frames arriving in the
    // same network burst as the reply are folded, never dropped.
    this.#workflows.set(workflowId, mirror);
    mirror.pendingRun = {
      workflowId,
      definition,
      ...(options.autoProviders !== undefined
        ? { options: { autoProviders: options.autoProviders } }
        : {}),
    };
    this.#sendWorkflowRun(mirror);
    return mirror;
  }

  #sendWorkflowRun(mirror: RemoteWorkflowMirror): void {
    const params = mirror.pendingRun;
    if (!params) return;
    void this.request("workflow.run", params).then(
      (snapshot) => mirror.applyAttach(snapshot, "snapshot"),
      (error: unknown) => {
        // A lost connection retries via pendingRun on the next reattach.
        if (error instanceof RemoteError && error.code === "CONNECTION_LOST") return;
        mirror.markFailed(error instanceof Error ? error : new Error(String(error)));
      },
    );
  }

  /** Attach to a workflow another client (or a previous run) started. */
  attachWorkflow(workflowId: string): RemoteWorkflowRun {
    const existing = this.#workflows.get(workflowId);
    if (existing) return existing;
    const mirror = new RemoteWorkflowMirror(this, workflowId, { name: "", goal: "" });
    this.#workflows.set(workflowId, mirror);
    void this.request("workflow.attach", { workflowId }).then(
      ({ snapshot, replay }) => mirror.applyAttach(snapshot, replay),
      (error: unknown) => {
        if (error instanceof RemoteError && error.code === "CONNECTION_LOST") return;
        mirror.markFailed(error instanceof Error ? error : new Error(String(error)));
      },
    );
    return mirror;
  }

  async listWorkflows(): Promise<WorkflowSnapshot[]> {
    const { workflows } = await this.request("workflow.list", {});
    return workflows;
  }

  #adopt(
    snapshot: OpResult<"session.create">,
    handler: PermissionHandler | undefined,
  ): RemoteSession {
    const mirror = new RemoteAgentSession(this, snapshot, handler);
    this.#sessions.set(mirror.id, mirror);
    // Deliver frames that raced ahead of the adopting reply; seqs at or
    // below the snapshot are dropped by the mirror's cursor.
    const held = this.#orphanFrames.get(mirror.id);
    if (held) {
      this.#orphanFrames.delete(mirror.id);
      for (const { seq, event } of held) mirror.onWireEvent(seq, event);
    }
    return mirror;
  }

  /** Close the connection. Hosted sessions keep running on the server. */
  async close(): Promise<void> {
    this.#closedByUser = true;
    this.#setState("closed");
    if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
    if (this.#stableTimer) clearTimeout(this.#stableTimer);
    this.#stopPing();
    this.#rejectInFlight(connectionLost("client closed"));
    for (const parked of this.#parkedPrompts.splice(0)) {
      parked.reject(connectionLost("client closed"));
    }
    for (const mirror of [...this.#sessions.values()]) {
      mirror.markDetached("client closed");
    }
    this.#sessions.clear();
    for (const mirror of [...this.#workflows.values()]) {
      mirror.markDead("client closed");
    }
    this.#workflows.clear();
    this.#socket?.close(1000, "client closed");
    this.#socket = undefined;
  }
}

function buildWsUrl(url: string, token: string | undefined): string {
  let normalized = url;
  if (!/^[a-z+]+:\/\//i.test(normalized)) normalized = `ws://${normalized}`;
  const parsed = new URL(normalized);
  if (parsed.protocol === "http:") parsed.protocol = "ws:";
  if (parsed.protocol === "https:") parsed.protocol = "wss:";
  if (parsed.pathname === "/" || parsed.pathname === "") parsed.pathname = WS_PATH;
  if (token !== undefined) parsed.searchParams.set("token", token);
  return parsed.toString();
}

function defaultFactory(url: string): WebSocketLike {
  const WS = (globalThis as { WebSocket?: new (url: string) => WebSocketLike }).WebSocket;
  if (!WS) {
    throw new Error(
      "no global WebSocket (Node < 22?) — pass options.webSocket, e.g. " +
        'webSocket: (url) => new WS(url) with `import WS from "ws"`',
    );
  }
  return new WS(url);
}

function unref(timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>): void {
  (timer as { unref?: () => void }).unref?.();
}
