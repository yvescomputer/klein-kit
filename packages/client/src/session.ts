import {
  EventHub,
  NoTurnToRetryError,
  SessionClosedError,
  TurnFailedError,
  applyEventToTaskState,
  createTaskState,
} from "@klein-kit/core";
import type {
  AgentEvent,
  AgentEventOf,
  AgentEventType,
  AgentSession,
  ErrorInfo,
  ModelInfo,
  PermissionHandler,
  PermissionMode,
  PermissionRequest,
  PermissionResponse,
  ProviderCapabilities,
  ProviderId,
  QueuedTurn,
  TaskState,
  Turn,
  TurnOptions,
  TurnResult,
  Usage,
  UserInput,
} from "@klein-kit/core";
import type { OpName, OpParams, OpResult, Snapshot } from "@klein-kit/protocol";
import { RemoteError } from "./errors.js";

/** Events the mirror may synthesize locally, pre-envelope. Distributes over the union. */
type DistributedOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type SynthesizedEvent = DistributedOmit<
  Extract<
    AgentEvent,
    { type: "turn.completed" | "turn.failed" | "session.error" | "session.ended" | "notice" }
  >,
  "provider" | "sessionId" | "timestamp"
>;

/** The slice of the client the session mirror talks through. */
export interface SessionRpc {
  request<O extends OpName>(op: O, params: OpParams<O>): Promise<OpResult<O>>;
  /** Like request("prompt", …) but parked and re-sent across reconnects. */
  requestPrompt(params: OpParams<"prompt">): Promise<OpResult<"prompt">>;
  /** Drop the mirror from the client's registry. */
  forget(sessionId: string): void;
}

/**
 * A remote session mirror: implements the full core AgentSession interface by
 * folding the server's event stream into a local read model. The hosted
 * session lives on the server and survives this mirror's disconnects.
 */
export class RemoteAgentSession implements AgentSession {
  readonly provider: ProviderId;
  readonly id: string;
  readonly capabilities: ProviderCapabilities;
  nativeSessionId: string | undefined;
  readonly taskState: TaskState;
  usage: Usage = {};

  /** Last event sequence number folded in; the reattach cursor. */
  lastSeq = 0;

  #rpc: SessionRpc;
  #hub = new EventHub();
  #handler: PermissionHandler | undefined;
  #queued: QueuedTurn[] = [];
  #activeTurnId: string | undefined;
  #pendingPermissions = new Map<string, PermissionRequest>();
  /** Turns this mirror issued or adopted that have not settled yet. */
  #pendingTurns = new Map<string, { input: UserInput }>();
  #lastPrompt: { input: UserInput; options: TurnOptions } | undefined;
  #closed = false;

  constructor(rpc: SessionRpc, snapshot: Snapshot, handler?: PermissionHandler) {
    this.#rpc = rpc;
    this.#handler = handler;
    this.provider = snapshot.provider;
    this.id = snapshot.sessionId;
    this.capabilities = snapshot.capabilities;
    this.taskState = createTaskState("");
    this.applySnapshot(snapshot, false);
    // A snapshot of an already-ended session still allows reading state, but
    // no new turns.
    if (!snapshot.live) this.#closed = true;
    // Requests that were pending when we attached deserve the same handler
    // treatment as live ones.
    if (handler) {
      for (const request of snapshot.pendingPermissions) void this.#runHandler(request);
    }
  }

  // ---- read model ----------------------------------------------------------

  get queuedTurns(): readonly QueuedTurn[] {
    return this.#queued;
  }

  /** Permission requests currently awaiting an answer on the server. */
  get pendingPermissions(): readonly PermissionRequest[] {
    return [...this.#pendingPermissions.values()];
  }

  /**
   * Replace the read model from a snapshot. `reset` marks an unrecoverable
   * event gap: pending turns are settled from the snapshot's history and a
   * warning notice is emitted.
   */
  applySnapshot(snapshot: Snapshot, reset: boolean): void {
    this.nativeSessionId = snapshot.nativeSessionId;
    this.usage = snapshot.usage;
    this.lastSeq = snapshot.seq;
    this.#activeTurnId = snapshot.activeTurnId;
    this.#queued = [...snapshot.queuedTurns];
    this.#pendingPermissions = new Map(
      snapshot.pendingPermissions.map((request) => [request.id, request]),
    );
    Object.assign(this.taskState, structuredClone(snapshot.taskState));

    if (!reset) return;

    const settled = new Map(snapshot.settledTurns.map((turn) => [turn.turnId, turn]));
    for (const [turnId] of [...this.#pendingTurns]) {
      const outcome = settled.get(turnId);
      if (outcome) {
        if (outcome.outcome === "completed") {
          this.#publish({ type: "turn.completed", result: outcome.result, turnId });
        } else {
          this.#publish({ type: "turn.failed", error: outcome.error, turnId });
        }
        this.#pendingTurns.delete(turnId);
        continue;
      }
      const stillRunning =
        snapshot.activeTurnId === turnId ||
        snapshot.queuedTurns.some((queued) => queued.turnId === turnId);
      if (!stillRunning) {
        this.#failTurnLocally(turnId, {
          message: "result lost during disconnect",
          code: "RESULT_LOST",
        });
      }
    }
    this.#publish({
      type: "notice",
      level: "warning",
      message: "reconnected past the server's replay window; some events were missed",
    });
    if (!snapshot.live) this.#endLocally();
  }

  /** Fold one live/replayed wire event. Duplicate seqs (replay overlap) are dropped. */
  onWireEvent(seq: number, event: AgentEvent): void {
    if (seq <= this.lastSeq) return;
    this.lastSeq = seq;

    applyEventToTaskState(this.taskState, event);
    switch (event.type) {
      case "session.started":
        if (event.nativeSessionId !== undefined) this.nativeSessionId = event.nativeSessionId;
        break;
      case "usage.updated":
        this.usage = event.usage;
        break;
      case "turn.queued":
        if (event.turnId !== undefined && !this.#queued.some((q) => q.turnId === event.turnId)) {
          this.#queued.push({
            turnId: event.turnId,
            input: this.#pendingTurns.get(event.turnId)?.input ?? "",
          });
        }
        break;
      case "turn.started":
        this.#activeTurnId = event.turnId;
        this.#dropQueued(event.turnId);
        break;
      case "turn.completed":
        if (this.#activeTurnId === event.turnId) this.#activeTurnId = undefined;
        if (event.turnId !== undefined) this.#pendingTurns.delete(event.turnId);
        break;
      case "turn.failed":
        if (this.#activeTurnId === event.turnId) this.#activeTurnId = undefined;
        this.#dropQueued(event.turnId);
        if (event.turnId !== undefined) this.#pendingTurns.delete(event.turnId);
        break;
      case "permission.requested":
        this.#pendingPermissions.set(event.request.id, event.request);
        if (this.#handler) void this.#runHandler(event.request);
        break;
      case "permission.resolved":
        this.#pendingPermissions.delete(event.requestId);
        break;
      default:
        break;
    }

    if (event.type === "session.ended") {
      // The server settles turns before ending; anything still pending here
      // was lost mid-flight.
      this.#failAllPending("session ended");
      this.#hub.publish(event);
      this.#endLocally();
      return;
    }
    this.#hub.publish(event);
  }

  /** The hosted session is gone (server restarted or retention expired). */
  markDead(message: string): void {
    if (this.#closed && this.#pendingTurns.size === 0) return;
    this.#publish({ type: "session.error", error: { message } });
    this.#failAllPending(message);
    this.#publish({ type: "session.ended", reason: "error" });
    this.#endLocally();
  }

  /** The client was closed locally; the hosted session keeps running. */
  markDetached(reason: string): void {
    if (this.#closed) return;
    this.#failAllPending(reason);
    this.#endLocally();
  }

  // ---- AgentSession --------------------------------------------------------

  prompt(input: UserInput, options: TurnOptions = {}): Turn {
    if (this.#closed) throw new SessionClosedError(this.provider);
    this.#lastPrompt = { input, options };
    const turnId = options.turnId ?? globalThis.crypto.randomUUID();

    const iterator = this.#hub.iterate({
      filter: (event) => event.turnId === turnId || event.type === "session.error",
      stopWhen: (event) =>
        (event.type === "turn.completed" || event.type === "turn.failed") &&
        event.turnId === turnId,
    });

    const result = new Promise<TurnResult>((resolve, reject) => {
      const offCompleted = this.#hub.on("turn.completed", (event) => {
        if (event.turnId !== turnId) return;
        cleanup();
        resolve(event.result);
      });
      const offFailed = this.#hub.on("turn.failed", (event) => {
        if (event.turnId !== turnId) return;
        cleanup();
        reject(new TurnFailedError(this.provider, event.error.message));
      });
      const cleanup = () => {
        offCompleted();
        offFailed();
      };
    });

    this.#pendingTurns.set(turnId, { input });
    void this.#rpc
      .requestPrompt({ sessionId: this.id, turnId, input, options: { ...options, turnId } })
      .catch((error: unknown) => {
        this.#failTurnLocally(turnId, {
          message: error instanceof Error ? error.message : String(error),
          ...(error instanceof RemoteError ? { code: error.code } : {}),
        });
      });

    const session = this;
    return {
      turnId,
      [Symbol.asyncIterator]: () => iterator,
      then: (onFulfilled, onRejected) => result.then(onFulfilled, onRejected),
      interrupt: async () => {
        if (session.#queued.some((queued) => queued.turnId === turnId)) {
          session.cancelQueued(turnId);
        } else if (session.#activeTurnId === turnId) {
          await session.interrupt();
        }
      },
    };
  }

  get lastInput(): UserInput | undefined {
    return this.#lastPrompt?.input;
  }

  retry(options: TurnOptions = {}): Turn {
    if (this.#closed) throw new SessionClosedError(this.provider);
    const last = this.#lastPrompt;
    if (!last) throw new NoTurnToRetryError(this.provider);
    const { turnId: _previousTurnId, ...carried } = last.options;
    return this.prompt(last.input, { ...carried, ...options });
  }

  /**
   * Optimistic remote cancel: returns true when the turn was still queued in
   * the local mirror and a cancel was sent. If the server started the turn in
   * the meantime, the turn simply proceeds and settles through its events.
   */
  cancelQueued(turnId: string): boolean {
    if (!this.#queued.some((queued) => queued.turnId === turnId)) return false;
    void this.#rpc
      .request("cancelQueued", { sessionId: this.id, turnId })
      .catch(() => undefined);
    return true;
  }

  async respond(requestId: string, response: PermissionResponse): Promise<void> {
    await this.#rpc.request("respond", { sessionId: this.id, requestId, response });
  }

  async interrupt(): Promise<void> {
    if (this.#closed) return;
    await this.#rpc.request("interrupt", { sessionId: this.id });
  }

  async setModel(model: string): Promise<void> {
    await this.#rpc.request("setModel", { sessionId: this.id, model });
  }

  async listModels(): Promise<ModelInfo[]> {
    return this.#rpc.request("listModels", { sessionId: this.id });
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    await this.#rpc.request("setPermissionMode", { sessionId: this.id, mode });
  }

  on<T extends AgentEventType>(type: T, listener: (event: AgentEventOf<T>) => void): () => void {
    return this.#hub.on(type, listener);
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<AgentEvent> {
    return this.#hub.iterate();
  }

  /** The connection underneath — typed per transport, mirroring core's escape hatch. */
  raw<T = unknown>(): T {
    return this.#rpc as T;
  }

  /** End the hosted session on the server, for every attached client. */
  async close(): Promise<void> {
    if (this.#closed) return;
    try {
      await this.#rpc.request("session.close", { sessionId: this.id });
    } finally {
      if (!this.#closed) {
        this.#failAllPending("session closed before turn completed");
        this.#publish({ type: "session.ended", reason: "closed" });
        this.#endLocally();
      }
    }
  }

  /** Stop mirroring but leave the hosted session running on the server. */
  async detach(): Promise<void> {
    if (this.#closed) return;
    await this.#rpc.request("session.detach", { sessionId: this.id }).catch(() => undefined);
    this.markDetached("detached from remote session");
  }

  // ---- internals -----------------------------------------------------------

  async #runHandler(request: PermissionRequest): Promise<void> {
    const handler = this.#handler;
    if (!handler) return;
    try {
      const response = await handler(request);
      await this.respond(request.id, response);
    } catch {
      // Another client answered first, or the connection dropped; the
      // request either resolved elsewhere or will resurface on reattach.
    }
  }

  #dropQueued(turnId: string | undefined): void {
    if (turnId === undefined) return;
    const index = this.#queued.findIndex((queued) => queued.turnId === turnId);
    if (index >= 0) this.#queued.splice(index, 1);
  }

  #failTurnLocally(turnId: string, error: ErrorInfo): void {
    if (!this.#pendingTurns.has(turnId)) return;
    this.#pendingTurns.delete(turnId);
    this.#dropQueued(turnId);
    this.#publish({ type: "turn.failed", error, turnId });
  }

  #failAllPending(message: string): void {
    for (const turnId of [...this.#pendingTurns.keys()]) {
      this.#failTurnLocally(turnId, { message });
    }
  }

  #endLocally(): void {
    this.#closed = true;
    this.#hub.end();
    this.#rpc.forget(this.id);
  }

  /** Publish a locally synthesized event (no wire seq; never bumps lastSeq). */
  #publish(event: SynthesizedEvent): void {
    const stamped = {
      ...event,
      provider: this.provider,
      sessionId: this.id,
      timestamp: Date.now(),
    } as AgentEvent;
    applyEventToTaskState(this.taskState, stamped);
    this.#hub.publish(stamped);
  }
}
