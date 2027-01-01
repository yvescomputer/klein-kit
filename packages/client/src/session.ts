import {
  EventHub,
  NoTurnToRetryError,
  RetryHistory,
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
  InterruptOptions,
  ModelInfo,
  PermissionHandler,
  PermissionMode,
  PermissionRequest,
  PermissionResponse,
  ProviderCapabilities,
  ProviderId,
  QueuedTurn,
  SteerOptions,
  TaskState,
  Turn,
  TurnOptions,
  TurnResult,
  Usage,
  UserInput,
} from "@klein-kit/core";
import type { InitialPrompt, OpName, OpParams, OpResult, Snapshot, WireCapability } from "@klein-kit/protocol";
import { RemoteError } from "./errors.js";

/** Events the mirror may synthesize locally, pre-envelope. Distributes over the union. */
type DistributedOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type SynthesizedEvent = DistributedOmit<
  Extract<
    AgentEvent,
    {
      type:
        | "turn.completed"
        | "turn.failed"
        | "turn.steered"
        | "session.error"
        | "session.ended"
        | "notice"
        | "permission.requested";
    }
  >,
  "provider" | "sessionId" | "timestamp"
>;

/** More events than an agent sends by starting up: past a gap this wide, something ran. */
const QUIET_GAP = 1_000;

/** The slice of the client the session mirror talks through. */
export interface SessionRpc {
  /** What the server said it can do in its last hello. */
  readonly serverCapabilities?: ReadonlySet<WireCapability>;
  /** `wait: false` fails at once while reconnecting instead of waiting for the link. */
  request<O extends OpName>(op: O, params: OpParams<O>, options?: { wait?: boolean }): Promise<OpResult<O>>;
  /** Like request("prompt", …) but parked and re-sent across reconnects. */
  requestPrompt(params: OpParams<"prompt">): Promise<OpResult<"prompt">>;
  /** Like request("session.close", …) but remembered and sent after a reconnect. */
  requestClose(sessionId: string): Promise<void>;
  /** Withdraw the session's prompts still parked for the connection; returns how many. */
  dropParked(sessionId: string): number;
  /** Drop the mirror from the client's registry. */
  forget(sessionId: string): void;
}

/**
 * A remote session mirror: implements the full core AgentSession interface by
 * folding the server's event stream into a local read model. The hosted
 * session lives on the server and survives this mirror's disconnects.
 */
export class RemoteAgentSession implements AgentSession {
  #provider: ProviderId;
  readonly id: string;
  #capabilities: ProviderCapabilities;
  #model: string | undefined;
  #permissionMode: PermissionMode | undefined;
  #account: string | undefined;
  nativeSessionId: string | undefined;
  readonly taskState: TaskState;
  usage: Usage = {};

  /** Last event sequence number folded in; the reattach cursor. */
  lastSeq = 0;
  /** The server's numbering that `lastSeq` is from, when it says: keep the two together. */
  epoch: string | undefined;
  /** An initial cursor replay can cross several older agents on its way to this snapshot. */
  #snapshotSeq = 0;
  /** How an attach with a cursor caught up; see RemoteSession.replay. */
  readonly replay: "cursor" | "snapshot" | undefined;

  #rpc: SessionRpc;
  #hub = new EventHub();
  #handler: PermissionHandler | undefined;
  #queued: QueuedTurn[] = [];
  #activeTurnId: string | undefined;
  #settledTurnIds: string[] = [];
  #steeredTurnIds: string[] = [];
  /** Turns whose end this mirror knows of, bounded. */
  #seenTurns = new Set<string>();
  #pendingPermissions = new Map<string, PermissionRequest>();
  /** Wire inputs carried on turn.started / turn.steered frames, bounded. */
  #eventInputs = new Map<string, UserInput>();
  /** Turns this mirror issued or adopted that have not settled yet. */
  #pendingTurns = new Map<string, { input: UserInput; sent: Promise<unknown> }>();
  readonly #history = new RetryHistory();
  #closed = false;

  /**
   * `caughtUp` is set when attached with a cursor: on "cursor", the events
   * after `afterSeq` follow and are published as they arrive.
   */
  constructor(
    rpc: SessionRpc,
    snapshot: Snapshot,
    handler?: PermissionHandler,
    caughtUp?: { replay: "cursor" | "snapshot"; afterSeq: number },
  ) {
    this.#rpc = rpc;
    this.#handler = handler;
    this.#provider = snapshot.provider;
    this.id = snapshot.sessionId;
    this.#capabilities = snapshot.capabilities;
    this.taskState = createTaskState("");
    this.replay = caughtUp?.replay;
    this.applySnapshot(snapshot, false);
    if (caughtUp?.replay === "cursor") this.lastSeq = Math.min(caughtUp.afterSeq, snapshot.seq);
    // A snapshot of an already-ended session still allows reading state, but
    // no new turns.
    if (!snapshot.live) {
      this.#closed = true;
      return;
    }
    // Requests that were pending when we attached deserve the same treatment
    // as live ones: surfaced as events, and handed to the handler.
    for (const request of snapshot.pendingPermissions) this.#surfacePermission(request);
  }

  // ---- read model ----------------------------------------------------------

  get provider(): ProviderId {
    return this.#provider;
  }

  get capabilities(): ProviderCapabilities {
    return this.#capabilities;
  }

  get model(): string | undefined {
    return this.#model;
  }

  get permissionMode(): PermissionMode | undefined {
    return this.#permissionMode;
  }

  get account(): string | undefined {
    return this.#account;
  }

  get queuedTurns(): readonly QueuedTurn[] {
    return this.#queued;
  }

  /** The turn running on the server right now, if any. */
  get activeTurnId(): string | undefined {
    return this.#activeTurnId;
  }

  /**
   * Turns the server reported settled in the last snapshot; a reattached
   * mirror replays nothing, so these may have run while it was away.
   */
  get settledTurnIds(): readonly string[] {
    return this.#settledTurnIds;
  }

  /** Turns the server reported steered into a running or settled turn. */
  get steeredTurnIds(): readonly string[] {
    return this.#steeredTurnIds;
  }

  /** The server can put a prompt into the running turn without ever stopping the turn for it (`steer` with `join`). */
  get joinsTurns(): boolean {
    return this.#rpc.serverCapabilities?.has("steer-join") === true;
  }

  /** Input carried on a wire event frame (turn.started / turn.steered) for `turnId`, when present. */
  inputFor(turnId: string): UserInput | undefined {
    return this.#eventInputs.get(turnId);
  }

  /** Permission requests currently awaiting an answer on the server. */
  get pendingPermissions(): readonly PermissionRequest[] {
    return [...this.#pendingPermissions.values()];
  }

  /** No more turns: the hosted session ended, or this mirror was closed or detached. */
  get closed(): boolean {
    return this.#closed;
  }

  /**
   * Replace the read model from a snapshot. `reset` marks an unrecoverable
   * event gap: pending turns are settled from the snapshot's history and a
   * warning notice is emitted.
   */
  applySnapshot(snapshot: Snapshot, reset: boolean): void {
    const from = this.#provider;
    const missed = reset && this.#missedEvents(snapshot);
    this.#provider = snapshot.provider;
    this.#capabilities = snapshot.capabilities;
    this.#model = snapshot.model;
    this.#permissionMode = snapshot.permissionMode;
    this.#account = snapshot.account;
    if (from !== this.#provider) this.#history.clear();
    this.#snapshotSeq = snapshot.seq;
    this.nativeSessionId = snapshot.nativeSessionId;
    this.usage = snapshot.usage;
    this.lastSeq = snapshot.seq;
    this.epoch = snapshot.epoch;
    this.#activeTurnId = snapshot.activeTurnId;
    this.#queued = [...snapshot.queuedTurns];
    for (const turn of this.#queued) this.#history.hold(turn.turnId, turn.held === true);
    this.#settledTurnIds = snapshot.settledTurns.map((turn) => turn.turnId);
    for (const turnId of this.#settledTurnIds) this.#see(turnId);
    if (snapshot.lastSettledTurnId !== undefined) this.#see(snapshot.lastSettledTurnId);
    const activeSteers = snapshot.activeTurnSteers ?? [];
    const steeredIds = new Set<string>();
    for (const turn of snapshot.settledTurns) {
      if (turn.input !== undefined) this.#rememberInput(turn.turnId, turn.input);
      for (const steer of turn.steered ?? []) {
        steeredIds.add(steer.turnId);
        if (steer.input !== undefined) this.#rememberInput(steer.turnId, steer.input);
      }
    }
    if (snapshot.activeTurnId !== undefined && snapshot.activeTurnInput !== undefined) {
      this.#rememberInput(snapshot.activeTurnId, snapshot.activeTurnInput);
    }
    for (const steer of activeSteers) {
      steeredIds.add(steer.turnId);
      if (steer.input !== undefined) this.#rememberInput(steer.turnId, steer.input);
    }
    this.#steeredTurnIds = [...steeredIds];
    const known = this.#pendingPermissions;
    this.#pendingPermissions = new Map(
      snapshot.pendingPermissions.map((request) => [request.id, request]),
    );
    const ts = snapshot.taskState;
    this.taskState.goal = ts.goal;
    this.taskState.status = ts.status;
    this.taskState.checklist = ts.checklist.length > 0 ? ts.checklist.slice() : [];
    this.taskState.decisions = ts.decisions.length > 0 ? ts.decisions.slice() : [];
    this.taskState.openQuestions = ts.openQuestions.length > 0 ? ts.openQuestions.slice() : [];
    this.taskState.filesTouched = ts.filesTouched.length > 0 ? ts.filesTouched.slice() : [];
    this.taskState.history = ts.history.length > 0 ? ts.history.slice() : [];

    if (!reset) return;

    // The switch itself fell outside the replay window. Tell observers before
    // surfacing any permissions or turn results from the new session.
    if (from !== snapshot.provider) {
      const { provider: to, capabilities, permissionMode, model } = snapshot;
      this.#publish({
        type: "notice", level: "info",
        key: `klein-context-handoff:${from}:${to}`,
        message: `Context handoff · ${from} → ${to}`,
        handoff: {
          from, to, capabilities,
          ...(permissionMode !== undefined ? { permissionMode } : {}),
          ...(model !== undefined ? { model } : {}),
        },
      });
    }

    // Requests raised while we were away have no event left to replay.
    for (const request of snapshot.pendingPermissions) {
      if (!known.has(request.id)) this.#surfacePermission(request);
    }

    const settled = new Map<string, Snapshot["settledTurns"][number]>();
    for (const turn of snapshot.settledTurns) {
      settled.set(turn.turnId, turn);
      for (const steer of turn.steered ?? []) settled.set(steer.turnId, turn);
    }
    const activeSteerIds = new Set(activeSteers.map((steer) => steer.turnId));
    for (const [turnId] of [...this.#pendingTurns]) {
      const outcome = settled.get(turnId);
      if (outcome) {
        if (outcome.outcome === "failed" && outcome.error.code === "QUEUE_CANCELED") this.#history.cancel(turnId);
        else this.#history.accepted(turnId);
        if (outcome.outcome === "completed") {
          this.#publish({ type: "turn.completed", result: outcome.result, turnId });
        } else {
          this.#publish({ type: "turn.failed", error: outcome.error, turnId });
        }
        this.#pendingTurns.delete(turnId);
        continue;
      }
      if (activeSteerIds.has(turnId) || snapshot.activeTurnId === turnId) this.#history.accepted(turnId);
      if (activeSteerIds.has(turnId) && snapshot.activeTurnId !== undefined) {
        this.#publish({ type: "turn.steered", turnId, intoTurnId: snapshot.activeTurnId });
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
    if (missed) {
      this.#publish({
        type: "notice",
        level: "warning",
        message: "reconnected past the server's replay window; some events were missed",
      });
    }
    if (!snapshot.live) this.#endLocally();
  }

  /** Fold one live/replayed wire event. Duplicate seqs (replay overlap) are dropped. */
  onWireEvent(seq: number, event: AgentEvent, input?: UserInput): void {
    if (seq <= this.lastSeq) return;
    this.lastSeq = seq;
    if (input !== undefined && event.turnId !== undefined) this.#rememberInput(event.turnId, input);

    // Keep publishing the initial replay, but its earlier agents can't
    // overwrite the identity and usage the attach snapshot already supplied.
    const live = seq > this.#snapshotSeq;
    if (live || event.provider === this.provider) applyEventToTaskState(this.taskState, event);
    switch (event.type) {
      case "notice":
        if (live && event.handoff && event.subagentId === undefined) {
          this.#provider = event.handoff.to;
          this.#capabilities = event.handoff.capabilities;
          this.#model = event.handoff.model;
          this.#permissionMode = event.handoff.permissionMode;
          this.#account = undefined;
          this.nativeSessionId = undefined;
          this.#history.clear();
          this.usage = {};
          Object.assign(this.taskState, createTaskState(""));
        }
        if (live && event.accountSwitch && event.subagentId === undefined) this.#account = event.accountSwitch.to.id;
        break;
      case "session.started":
        if (live && event.subagentId === undefined) {
          this.nativeSessionId = event.nativeSessionId ?? this.nativeSessionId;
          this.#model = event.model ?? this.#model;
          this.#permissionMode = event.mode ?? this.#permissionMode;
          if (event.steering !== undefined) this.#capabilities = { ...this.#capabilities, steering: event.steering };
        }
        break;
      case "model.changed":
        if (live && event.subagentId === undefined) this.#model = event.model;
        break;
      case "mode.changed":
        if (live && event.subagentId === undefined) this.#permissionMode = event.mode;
        break;
      case "usage.updated":
        if (live) this.usage = { ...this.usage, ...event.usage };
        break;
      case "turn.queued":
        if (event.turnId !== undefined) {
          const { turnId } = event;
          const index = this.#queued.findIndex((q) => q.turnId === turnId);
          const known = this.#queued[index];
          const queued: QueuedTurn = {
            turnId,
            input: known?.input ?? this.#pendingTurns.get(turnId)?.input ?? "",
            ...(event.held ? { held: event.held } : {}),
          };
          if (known === undefined) this.#queued.push(queued);
          else this.#queued[index] = queued;
          this.#history.hold(turnId, queued.held === true);
        }
        break;
      case "turn.started":
        if (event.turnId !== undefined) this.#history.accepted(event.turnId);
        this.#activeTurnId = event.turnId;
        this.#dropQueued(event.turnId);
        break;
      case "turn.completed":
        if (event.turnId !== undefined) this.#history.accepted(event.turnId);
        if (this.#activeTurnId === event.turnId) this.#activeTurnId = undefined;
        if (event.turnId !== undefined) this.#pendingTurns.delete(event.turnId);
        this.#see(event.turnId);
        break;
      case "turn.steered":
        if (event.turnId !== undefined) this.#history.accepted(event.turnId);
        this.#see(event.turnId);
        // Settled from here on by the turn it joined.
        this.#dropQueued(event.turnId);
        if (event.turnId !== undefined) {
          if (!this.#steeredTurnIds.includes(event.turnId)) this.#steeredTurnIds.push(event.turnId);
          this.#pendingTurns.delete(event.turnId);
        }
        break;
      case "turn.failed":
        if (event.turnId !== undefined) {
          if (event.error.code === "QUEUE_CANCELED") this.#history.cancel(event.turnId);
          else this.#history.accepted(event.turnId);
        }
        if (this.#activeTurnId === event.turnId) this.#activeTurnId = undefined;
        this.#dropQueued(event.turnId);
        if (event.turnId !== undefined) this.#pendingTurns.delete(event.turnId);
        this.#see(event.turnId);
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

  /** Track an initial prompt dispatched atomically with `session.create` / `session.resume`. */
  adoptInitialPrompt(initialPrompt: InitialPrompt): void {
    const options = initialPrompt.options ?? {};
    this.#history.submit(initialPrompt.turnId, initialPrompt.input, options);
    this.#rememberInput(initialPrompt.turnId, initialPrompt.input);
    if (!this.#settledTurnIds.includes(initialPrompt.turnId)) {
      this.#pendingTurns.set(initialPrompt.turnId, {
        input: initialPrompt.input,
        sent: Promise.resolve({ turnId: initialPrompt.turnId }),
      });
    }
  }

  /** The hosted session is gone (server restarted or retention expired). */
  markDead(message: string): void {
    if (this.#closed && this.#pendingTurns.size === 0) return;
    this.#publish({ type: "session.error", error: { message } });
    this.#failAllPending(message);
    this.#publish({ type: "session.ended", reason: "error" });
    this.#endLocally();
  }

  /**
   * The client was closed locally; the hosted session keeps running. Pending
   * turns fail with code DETACHED, since they may still finish on the server.
   */
  markDetached(reason: string): void {
    if (this.#closed) return;
    this.#failAllPending(reason, "DETACHED");
    this.#endLocally();
  }

  // ---- AgentSession --------------------------------------------------------

  prompt(input: UserInput, options: TurnOptions = {}): Turn {
    if (this.#closed) throw new SessionClosedError(this.provider);
    const turnId = options.turnId ?? globalThis.crypto.randomUUID();
    this.#history.submit(turnId, input, options);

    const iterator = this.#hub.iterate({
      filter: (event) => event.turnId === turnId || event.type === "session.error",
      stopWhen: (event) =>
        (event.type === "turn.completed" || event.type === "turn.failed" || event.type === "turn.steered") &&
        event.turnId === turnId,
    });

    const result = new Promise<TurnResult>((resolve, reject) => {
      // Steered into a running turn, it settles with that turn.
      let settlesWith = turnId;
      const offSteered = this.#hub.on("turn.steered", (event) => {
        if (event.turnId === turnId) settlesWith = event.intoTurnId;
      });
      const offCompleted = this.#hub.on("turn.completed", (event) => {
        if (event.turnId !== settlesWith) return;
        cleanup();
        resolve(event.result);
      });
      const offFailed = this.#hub.on("turn.failed", (event) => {
        if (event.turnId !== settlesWith) return;
        cleanup();
        reject(new TurnFailedError(this.provider, event.error.message));
      });
      const cleanup = () => {
        offSteered();
        offCompleted();
        offFailed();
      };
    });

    const sent = this.#rpc
      // Keep the intended provider even when this prompt waits for a reconnect.
      .requestPrompt({ sessionId: this.id, expectedProvider: this.provider, turnId, input, options: { ...options, turnId } })
      .catch((error: unknown) => {
        this.#failTurnLocally(turnId, {
          message: error instanceof Error ? error.message : String(error),
          ...(error instanceof RemoteError ? { code: error.code } : {}),
        });
      });
    this.#pendingTurns.set(turnId, { input, sent });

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
    return this.#history.latest?.input;
  }

  retry(options: TurnOptions = {}): Turn {
    if (this.#closed) throw new SessionClosedError(this.provider);
    const last = this.#history.latest;
    if (!last) throw new NoTurnToRetryError(this.provider);
    const { turnId: _previousTurnId, keepQueueHeld: _keep, ...carried } = last.options;
    return this.prompt(last.input, { ...carried, ...options });
  }

  /**
   * Optimistic remote cancel: returns true when the turn was still queued in
   * the local mirror (or on its way to the queue while another turn runs) and
   * a cancel was sent. If the server started the turn in the meantime, the
   * turn simply proceeds and settles through its events.
   */
  cancelQueued(turnId: string): boolean {
    if (this.#closed) return false;
    if (this.#queued.some((queued) => queued.turnId === turnId)) {
      void this.#rpc
        .request("cancelQueued", { sessionId: this.id, turnId })
        .catch(() => undefined);
      return true;
    }
    const pending = this.#activeTurnId !== undefined && this.#activeTurnId !== turnId
      ? this.#pendingTurns.get(turnId)
      : undefined;
    if (pending === undefined) return false;
    void pending.sent.then(() => {
      if (this.#closed || this.#activeTurnId === turnId) return;
      return this.#rpc.request("cancelQueued", { sessionId: this.id, turnId }).catch(() => undefined);
    });
    return true;
  }

  /** False when the turn isn't queued here, or the server had already started it. */
  async steer(turnId: string, { join = false }: SteerOptions = {}): Promise<boolean> {
    // An older server would pass over `join` and might stop the turn.
    if ((join && !this.joinsTurns) || !(await this.#stillQueued(turnId))) return false;
    const { steered } = await this.#rpc.request("steer", { sessionId: this.id, turnId, ...(join ? { join } : {}) });
    return steered;
  }

  async holdQueued(turnId: string, held: boolean): Promise<boolean> {
    if (!(await this.#stillQueued(turnId))) return false;
    return (await this.#rpc.request("holdQueued", { sessionId: this.id, turnId, held })).queued;
  }

  async replaceQueued(turnId: string, input: UserInput): Promise<boolean> {
    if (!(await this.#stillQueued(turnId))) return false;
    const { replaced } = await this.#rpc.request("replaceQueued", { sessionId: this.id, turnId, input });
    if (replaced) {
      this.#history.replace(turnId, input);
      this.#queued = this.#queued.map((queued) => (queued.turnId === turnId ? { ...queued, input } : queued));
      const pending = this.#pendingTurns.get(turnId);
      if (pending !== undefined) pending.input = input;
    }
    return replaced;
  }

  /** Whether the server has the turn waiting, as far as is known here. */
  async #stillQueued(turnId: string): Promise<boolean> {
    if (this.#closed || this.#activeTurnId === turnId) return false;
    if (!this.#queued.some((queued) => queued.turnId === turnId)) {
      // A prompt just queued may still be on the wire ahead of its turn.queued
      // frame: wait for the server to accept it before asking about it.
      const pending = this.#pendingTurns.get(turnId);
      if (pending === undefined) return false;
      await pending.sent;
      if (
        this.#closed ||
        this.#activeTurnId === turnId ||
        (!this.#queued.some((queued) => queued.turnId === turnId) && !this.#pendingTurns.has(turnId))
      ) {
        return false;
      }
    }
    return true;
  }

  async respond(requestId: string, response: PermissionResponse): Promise<void> {
    await this.#rpc.request("respond", { sessionId: this.id, requestId, response });
  }

  /**
   * Prompts still waiting for the connection are withdrawn first (their
   * turns fail as not sent); with nothing running on the server, that's
   * all there is to stop.
   */
  async interrupt(options: InterruptOptions = {}): Promise<void> {
    if (this.#closed) return;
    const withdrawn = this.#rpc.dropParked(this.id);
    if (withdrawn > 0 && this.#activeTurnId === undefined) return;
    await this.#rpc.request("interrupt", {
      sessionId: this.id, ...(options.holdQueue === true ? { holdQueue: true } : {}),
    });
  }

  async setModel(model: string): Promise<void> {
    await this.#rpc.request("setModel", { sessionId: this.id, model });
  }

  async useAccount(id: string): Promise<void> {
    if (this.#rpc.serverCapabilities?.has("accounts") !== true) {
      throw new RemoteError("BAD_REQUEST", "This server runs an older version that can't switch accounts. Update it and try again.");
    }
    await this.#rpc.request("session.setAccount", { sessionId: this.id, account: id });
    this.#account = id;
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

  /**
   * End the hosted session on the server, for every attached client. Closed
   * while the connection is down, it ends once the connection is back.
   */
  async close(): Promise<void> {
    if (this.#closed) return;
    try {
      await this.#rpc.requestClose(this.id);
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
    // Offline there's nothing to tell: the server dropped this connection's
    // subscriptions when it closed. Don't hold up a quit waiting for it.
    await this.#rpc.request("session.detach", { sessionId: this.id }, { wait: false }).catch(() => undefined);
    this.markDetached("detached from remote session");
  }

  // ---- internals -----------------------------------------------------------

  /** A pending request this mirror never saw arrive: publish it, and let the handler answer. */
  #surfacePermission(request: PermissionRequest): void {
    this.#publish({ type: "permission.requested", request });
    if (this.#handler) void this.#runHandler(request);
  }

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

  #see(turnId: string | undefined): void {
    if (turnId === undefined) return;
    this.#seenTurns.delete(turnId);
    this.#seenTurns.add(turnId);
    if (this.#seenTurns.size > 256) this.#seenTurns.delete(this.#seenTurns.values().next().value as string);
  }

  /**
   * A server that restarted, or started the session's agent again, numbers its
   * events anew and can't replay from an old cursor. That alone loses nothing:
   * only a turn that ran meanwhile does.
   */
  #missedEvents(snapshot: Snapshot): boolean {
    const last = snapshot.settledTurns.at(-1)?.turnId;
    return (
      this.#activeTurnId !== undefined ||
      snapshot.activeTurnId !== undefined ||
      (last !== undefined && !this.#seenTurns.has(last)) ||
      snapshot.seq > this.lastSeq + QUIET_GAP
    );
  }

  #rememberInput(turnId: string, input: UserInput): void {
    this.#eventInputs.delete(turnId);
    this.#eventInputs.set(turnId, input);
    if (this.#eventInputs.size > 256) {
      const oldest = this.#eventInputs.keys().next().value;
      if (oldest !== undefined) this.#eventInputs.delete(oldest);
    }
  }

  #dropQueued(turnId: string | undefined): void {
    if (turnId === undefined) return;
    const index = this.#queued.findIndex((queued) => queued.turnId === turnId);
    if (index >= 0) this.#queued.splice(index, 1);
  }

  #failTurnLocally(turnId: string, error: ErrorInfo): void {
    if (!this.#pendingTurns.has(turnId)) return;
    // A withdrawn prompt can fall back to the previous submission. A lost
    // result is ambiguous, so don't offer to retry either message blindly.
    if (error.code === "INTERRUPTED" || error.code === "QUEUE_CANCELED") {
      this.#history.cancel(turnId);
    } else {
      this.#history.accepted(turnId);
      if (error.code === "RESULT_LOST") this.#history.cancel(turnId);
    }
    this.#pendingTurns.delete(turnId);
    this.#dropQueued(turnId);
    this.#publish({ type: "turn.failed", error, turnId });
  }

  #failAllPending(message: string, code?: string): void {
    for (const turnId of [...this.#pendingTurns.keys()]) {
      this.#failTurnLocally(turnId, code !== undefined ? { message, code } : { message });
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
