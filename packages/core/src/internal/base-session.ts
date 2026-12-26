import { RetryHistory } from "./retry-history.js";
import { EventHub } from "./event-hub.js";
import {
  CapabilityUnsupportedError,
  NoTurnToRetryError,
  SessionClosedError,
  TurnFailedError,
} from "../errors.js";
import { applyEventToTaskState, createTaskState } from "../types/task-state.js";
import type { TaskState } from "../types/task-state.js";
import type { AgentEvent, AgentEventOf, AgentEventType, FileChange } from "../types/events.js";
import type {
  PermissionMode,
  PermissionRequest,
  PermissionResponse,
} from "../types/permissions.js";
import type { ModelInfo, ProviderCapabilities, ProviderId } from "../types/provider.js";
import type {
  AgentSession,
  QueuedTurn,
  SessionOptions,
  StopReason,
  Turn,
  TurnOptions,
  TurnResult,
  Usage,
  UserInput,
} from "../types/session.js";

/** How much of a dead backend's stderr a failure message quotes. */
const STDERR_TAIL = 2_048;

const PROVIDER_NAMES: Record<ProviderId, string> = {
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  pi: "Pi",
  antigravity: "Antigravity",
  cursor: "Cursor",
};

/**
 * Global Web Crypto (Node >= 20, browsers). Used instead of `node:crypto` so
 * importing core's root stays platform-neutral.
 */
const randomUUID = (): string => globalThis.crypto.randomUUID();

/** How long a turn's prompt waits on the `beforeTurn` hook. */
const BEFORE_TURN_TIMEOUT_MS = 3_000;

/** Event payload before the envelope is stamped on. */
type DistributedOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type UnstampedEvent = DistributedOmit<
  AgentEvent,
  "provider" | "sessionId" | "timestamp" | "turnId"
> & { turnId?: string };

interface ActiveTurn {
  id: string;
  finalText: string;
  filesChanged: FileChange[];
  usage: Usage | undefined;
}

interface PendingPermission {
  request: PermissionRequest;
  /** The turn that asked, if any. */
  turnId: string | undefined;
}

interface PendingTurn {
  turnId: string;
  input: UserInput;
  options: TurnOptions;
}

/**
 * Shared session machinery for all adapters: event fan-out, task-state and
 * usage folding, turn lifecycle, and permission plumbing. Adapters implement
 * the `*Native` methods and translate backend messages into `emit()` calls.
 */
export abstract class BaseSession implements AgentSession {
  readonly provider: ProviderId;
  readonly capabilities: ProviderCapabilities;
  readonly id: string;
  nativeSessionId: string | undefined;

  readonly taskState: TaskState;
  usage: Usage = {};

  protected options: SessionOptions;
  protected readonly hub = new EventHub();
  protected permissionMode: PermissionMode;

  #activeTurn: ActiveTurn | undefined;
  /** The active turn while its prompt waits on `beforeTurn` and hasn't reached the agent. */
  #unsent: string | undefined;
  /** Parallel `beforeTurn` work started concurrently with `sendNative`; awaited before settlement. */
  #beforeTurnPending: { turnId: string; promise: Promise<void>; settled: boolean } | undefined;
  /** Turn currently waiting for parallel `beforeTurn` to finish before emitting completion/failure. */
  #settlingTurn: { id: string; cancel: () => void; flushNow: () => void } | undefined;
  readonly #history = new RetryHistory();
  #queue: PendingTurn[] = [];
  /**
   * Steered turns the agent has been sent but hasn't taken in yet, in order.
   * Nothing else starts meanwhile: the agent may yet run them as turns of
   * their own, ahead of anything queued after them.
   */
  #steering: PendingTurn[] = [];
  /** The active turn's prompt on its way to the agent; a steer waits for it. */
  #sending: Promise<void> | undefined;
  #pendingPermissions = new Map<string, PendingPermission>();
  /** The turn whose prompt is still on its way to the agent, and whether Stop came first. */
  #dispatch: { turnId: string; interrupted: boolean } | undefined;
  #closed = false;
  /** closeNative's run, started by close() or by the backend exiting. */
  #nativeClose: Promise<void> | undefined;

  constructor(provider: ProviderId, capabilities: ProviderCapabilities, options: SessionOptions) {
    this.provider = provider;
    this.capabilities = capabilities;
    this.options = options;
    this.id = randomUUID();
    this.taskState = createTaskState("");
    this.permissionMode =
      options.permissionMode ?? (options.onPermissionRequest ? "ask" : "accept-edits");
  }

  // ---- what adapters implement -------------------------------------------

  /** Send the user turn to the backend and stream resulting events via emit(). */
  protected abstract sendNative(input: UserInput, options: TurnOptions, turnId: string): Promise<void>;
  protected abstract respondNative(request: PermissionRequest, response: PermissionResponse): Promise<void>;
  protected abstract interruptNative(): Promise<void>;
  protected abstract closeNative(): Promise<void>;
  abstract raw<T = unknown>(): T;

  /**
   * Send a steered turn's input into the running turn. Call steerTaken()
   * once the agent has it: into the running turn, or as a turn of its own.
   * A throw puts the turn back at the front of the queue. Steering waits for
   * sendNative, so an adapter that steers must return from it once the
   * prompt is with the agent, not when the turn ends.
   */
  protected async steerNative(_input: UserInput, _turnId: string): Promise<void> {
    throw new CapabilityUnsupportedError(this.provider, "steering");
  }

  /** Whether steer() goes through steerNative right now; otherwise it stops the turn and runs the steered one next. */
  protected get steerable(): boolean {
    return this.capabilities.steering === "native";
  }

  /** Only providers that target an existing turn and acknowledge it synchronously can opt in. */
  protected get acceptsAdvice(): boolean { return false; }

  // ---- event plumbing -----------------------------------------------------

  /**
   * Publish a normalized event. Stamps the envelope, folds task state and
   * usage, and accumulates the active turn's result.
   */
  protected emit(event: UnstampedEvent): void {
    const stamped = {
      ...event,
      provider: this.provider,
      sessionId: this.id,
      timestamp: Date.now(),
      turnId: event.turnId ?? this.#activeTurn?.id,
    } as AgentEvent;

    const type = stamped.type;
    // Hot streaming delta events never affect task state, usage, or turn results.
    if (type !== "message.delta" && type !== "reasoning.delta" && type !== "tool.output") {
      applyEventToTaskState(this.taskState, stamped);

      if (type === "session.started" && stamped.nativeSessionId) {
        this.nativeSessionId = stamped.nativeSessionId;
      } else if (type === "usage.updated") {
        // An update may carry only what changed (Claude's mid-turn context size).
        this.usage = { ...this.usage, ...stamped.usage };
        if (this.#activeTurn && stamped.turnId === this.#activeTurn.id) {
          this.#activeTurn.usage = { ...this.#activeTurn.usage, ...stamped.usage };
        }
      } else if (type === "message.completed") {
        // A subagent's report is not the turn's answer; only top-level text counts.
        if (this.#activeTurn && stamped.turnId === this.#activeTurn.id && stamped.subagentId === undefined) {
          this.#activeTurn.finalText = stamped.text;
        }
      } else if (type === "file.changed") {
        if (this.#activeTurn && stamped.turnId === this.#activeTurn.id) {
          this.#activeTurn.filesChanged.push(...stamped.changes);
        }
      } else if (type === "permission.requested") {
        this.#pendingPermissions.set(stamped.request.id, { request: stamped.request, turnId: stamped.turnId });
        this.#autoRespond(stamped.request).catch((error: unknown) => {
          if (this.#closed) return;
          this.emit({
            type: "notice",
            level: "warning",
            message: `Permission request "${stamped.request.id}" could not be answered automatically: ${error instanceof Error ? error.message : String(error)}`,
          });
        });
      }
    }

    this.hub.publish(stamped);
  }

  /**
   * Rebind per-caller hooks when a pre-warmed standby session is claimed by
   * `createAgent()`. Internal to `@klein-kit/core`.
   */
  claimWarmSession(options: SessionOptions): void {
    this.options = {
      ...this.options,
      ...(options.onPermissionRequest !== undefined ? { onPermissionRequest: options.onPermissionRequest } : {}),
      ...(options.beforeTurn !== undefined ? { beforeTurn: options.beforeTurn } : {}),
      ...(options.beforeTurnTiming !== undefined ? { beforeTurnTiming: options.beforeTurnTiming } : {}),
      ...(options.onSpawn !== undefined ? { onSpawn: options.onSpawn } : {}),
    };
  }

  /** Finish the active turn successfully. Adapters call this on native turn end. */
  protected completeTurn(extra?: {
    stopReason?: StopReason;
    stopDetail?: string;
    stopContinuable?: boolean;
    raw?: unknown;
  }): void {
    const turn = this.#activeTurn;
    if (!turn) return;
    this.#activeTurn = undefined;
    const finalize = (): void => {
      const result: TurnResult = {
        turnId: turn.id,
        text: turn.finalText,
        stopReason: extra?.stopReason ?? "completed",
        ...(extra?.stopDetail !== undefined ? { stopDetail: extra.stopDetail } : {}),
        ...(extra?.stopContinuable === true ? { stopContinuable: true } : {}),
        filesChanged: turn.filesChanged,
        ...(turn.usage !== undefined ? { usage: turn.usage } : {}),
        ...(extra?.raw !== undefined ? { raw: extra.raw } : {}),
      };
      this.emit({ type: "turn.completed", result, turnId: turn.id });
      this.#startNext();
    };
    const pending = this.#beforeTurnPending;
    if (pending !== undefined && pending.turnId === turn.id && !pending.settled) {
      let settled = false;
      const settling = {
        id: turn.id,
        cancel: () => {
          settled = true;
        },
        flushNow: () => {
          if (settled) return;
          settled = true;
          if (this.#settlingTurn === settling) this.#settlingTurn = undefined;
          finalize();
        },
      };
      this.#settlingTurn = settling;
      void pending.promise.finally(() => {
        if (this.#settlingTurn === settling) this.#settlingTurn = undefined;
        if (!settled) {
          settled = true;
          finalize();
        }
      });
      return;
    }
    finalize();
  }

  /** Finish the active turn with an error. */
  protected failTurn(message: string, code?: string): void {
    const turn = this.#activeTurn;
    if (!turn) return;
    this.#activeTurn = undefined;
    const finalize = (): void => {
      this.emit({
        type: "turn.failed",
        error: code !== undefined ? { message, code } : { message },
        turnId: turn.id,
      });
      this.#startNext();
    };
    const pending = this.#beforeTurnPending;
    if (pending !== undefined && pending.turnId === turn.id && !pending.settled && !this.#closed) {
      let settled = false;
      const settling = {
        id: turn.id,
        cancel: () => {
          settled = true;
        },
        flushNow: () => {
          if (settled) return;
          settled = true;
          if (this.#settlingTurn === settling) this.#settlingTurn = undefined;
          finalize();
        },
      };
      this.#settlingTurn = settling;
      void pending.promise.finally(() => {
        if (this.#settlingTurn === settling) this.#settlingTurn = undefined;
        if (!settled) {
          settled = true;
          finalize();
        }
      });
      return;
    }
    finalize();
  }

  // ---- AgentSession -------------------------------------------------------

  prompt(input: UserInput, options: TurnOptions = {}): Turn {
    if (this.#closed) throw new SessionClosedError(this.provider);
    const turnId = options.turnId ?? randomUUID();
    this.#history.submit(turnId, input, options);

    const iterator = this.hub.iterate({
      filter: (event) => event.turnId === turnId || event.type === "session.error",
      stopWhen: (event) =>
        (event.type === "turn.completed" || event.type === "turn.failed" || event.type === "turn.steered") &&
        event.turnId === turnId,
    });

    const result = new Promise<TurnResult>((resolve, reject) => {
      // Steered into a running turn, it settles with that turn.
      let settlesWith = turnId;
      const offSteered = this.hub.on("turn.steered", (event) => {
        if (event.turnId === turnId) settlesWith = event.intoTurnId;
      });
      const offCompleted = this.hub.on("turn.completed", (event) => {
        if (event.turnId !== settlesWith) return;
        cleanup();
        resolve(event.result);
      });
      const offFailed = this.hub.on("turn.failed", (event) => {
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

    if (this.#activeTurn || this.#settlingTurn || this.#queue.length > 0 || this.#steering.length > 0) {
      this.#queue.push({ turnId, input, options });
      this.emit({ type: "turn.queued", position: this.#queue.length, turnId });
    } else {
      this.#beginTurn(turnId, input, options);
    }

    const session = this;
    return {
      turnId,
      [Symbol.asyncIterator]: () => iterator,
      then: (onFulfilled, onRejected) => result.then(onFulfilled, onRejected),
      interrupt: async () => {
        if (!session.cancelQueued(turnId) && session.#activeTurn?.id === turnId) {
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
    const { turnId: _previousTurnId, ...carried } = last.options;
    return this.prompt(last.input, { ...carried, ...options });
  }

  get queuedTurns(): readonly QueuedTurn[] {
    return [...this.#steering, ...this.#queue].map(({ turnId, input }) => ({ turnId, input }));
  }

  cancelQueued(turnId: string): boolean {
    const index = this.#queue.findIndex((turn) => turn.turnId === turnId);
    if (index < 0) return false;
    this.#queue.splice(index, 1);
    this.#history.cancel(turnId);
    this.emit({
      type: "turn.failed",
      error: { message: "canceled while queued", code: "QUEUE_CANCELED" },
      turnId,
    });
    return true;
  }

  async advise(input: string, turnId: string): Promise<boolean> {
    const active = this.#activeTurn;
    if (!active || this.#closed || !this.acceptsAdvice) return false;
    await this.#sending;
    if (active !== this.#activeTurn || this.#closed || !this.steerable || this.#queue.length || this.#steering.length) return false;
    const advisory: PendingTurn = { turnId, input, options: {} };
    this.#steering.push(advisory);
    try {
      await this.steerNative(input, turnId);
      return !this.#steering.includes(advisory);
    } catch {
      return false;
    } finally {
      const index = this.#steering.indexOf(advisory);
      if (index >= 0) {
        this.#steering.splice(index, 1);
        this.#startNext();
      }
    }
  }

  async steer(turnId: string): Promise<boolean> {
    // The running turn's prompt reaches the agent first, or the steer would
    // overtake it. (Stopping it instead copes with a prompt still on its way.)
    if (this.steerable && this.#queue.some((turn) => turn.turnId === turnId)) await this.#sending;
    const index = this.#queue.findIndex((turn) => turn.turnId === turnId);
    if (this.#closed || index < 0) return false;
    const [turn] = this.#queue.splice(index, 1) as [PendingTurn];
    if (this.#activeTurn === undefined || !this.steerable) {
      this.#queue.unshift(turn);
      if (this.#activeTurn === undefined) this.#startNext();
      else await this.interrupt();
      return true;
    }
    this.#steering.push(turn);
    try {
      await this.steerNative(turn.input, turn.turnId);
    } catch (error) {
      if (!this.#closed && this.#steering.includes(turn)) {
        this.emit({
          type: "notice",
          level: "warning",
          message: `Could not steer the agent, so the message stays queued: ${error instanceof Error ? error.message : String(error)}`,
        });
        this.steerDropped(turn.turnId);
      }
    }
    return true;
  }

  /**
   * The agent will not run a steered turn. It fails, with the same code as a
   * queue cancel so clients take it off the queue, and it is not sent again.
   */
  protected steerLost(turnId: string, message: string): boolean {
    const index = this.#steering.findIndex((turn) => turn.turnId === turnId);
    if (this.#closed || index < 0) return false;
    this.#steering.splice(index, 1);
    this.#history.cancel(turnId);
    this.emit({
      type: "turn.failed",
      error: { message, code: "QUEUE_CANCELED" },
      turnId,
    });
    this.#startNext();
    return true;
  }

  /** The agent let go of a steered turn unread: it goes back to the front of the queue. */
  protected steerDropped(turnId: string): void {
    const index = this.#steering.findIndex((turn) => turn.turnId === turnId);
    if (this.#closed || index < 0) return;
    const [turn] = this.#steering.splice(index, 1) as [PendingTurn];
    this.#queue.unshift(turn);
    this.#startNext();
  }

  /**
   * The agent took a steered turn's input: into `intoTurnId` (the running
   * turn when left out), or, with no turn running, as a turn of its own,
   * which starts here without sending anything.
   */
  protected steerTaken(turnId: string, intoTurnId = this.#activeTurn?.id): void {
    const index = this.#steering.findIndex((turn) => turn.turnId === turnId);
    if (index < 0) return;
    const [turn] = this.#steering.splice(index, 1) as [PendingTurn];
    if (intoTurnId !== undefined) {
      this.#history.accepted(turnId);
      this.emit({ type: "turn.steered", intoTurnId, turnId });
      this.#startNext();
    } else if (this.#activeTurn === undefined) {
      this.#beginTurn(turn.turnId, turn.input, turn.options, true);
    }
  }

  /**
   * The agent started a turn nobody prompted, e.g. Claude taking up a
   * background agent's report while idle. It runs like any other turn: the
   * chat shows it working, Stop reaches it, and its end settles it.
   */
  protected adoptOwnTurn(): void {
    if (this.#closed || this.#activeTurn !== undefined) return;
    const turnId = randomUUID();
    this.#activeTurn = { id: turnId, finalText: "", filesChanged: [], usage: undefined };
    this.emit({ type: "turn.started", turnId });
  }

  #beginTurn(turnId: string, input: UserInput, options: TurnOptions, adopted = false): void {
    this.#history.accepted(turnId);
    this.#activeTurn = { id: turnId, finalText: "", filesChanged: [], usage: undefined };
    this.emit({ type: "turn.started", turnId });
    // The agent started it itself (a steered prompt it ran as its own turn).
    if (adopted) return;
    const dispatch = { turnId, interrupted: false };
    this.#dispatch = dispatch;
    const send = (): Promise<void> => this.sendNative(input, options, turnId);
    const hook = this.options.beforeTurn;
    const parallel = this.options.beforeTurnTiming === "parallel";
    let sent: Promise<void>;
    if (hook === undefined) {
      sent = send();
    } else if (parallel) {
      const pending = { turnId, settled: false, promise: Promise.resolve() };
      pending.promise = this.#beforeTurn(hook, turnId).finally(() => {
        pending.settled = true;
        if (this.#beforeTurnPending === pending) this.#beforeTurnPending = undefined;
      });
      this.#beforeTurnPending = pending;
      sent = send();
    } else {
      this.#unsent = turnId;
      sent = this.#beforeTurn(hook, turnId).then(() => {
        if (this.#unsent === turnId) this.#unsent = undefined;
        if (this.#closed || this.#activeTurn?.id !== turnId) return;
        return send();
      });
    }
    const sending = sent
      .catch((error: unknown) => {
        // Stop can start a successor while the previous send is still unwinding.
        if (this.#activeTurn?.id === turnId) this.failTurn(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (this.#dispatch === dispatch) this.#dispatch = undefined;
        if (this.#sending === sending) this.#sending = undefined;
      });
    this.#sending = sending;
  }

  /** The `beforeTurn` hook, bounded so a slow one can't hold the prompt back for long. */
  #beforeTurn(hook: (turnId: string) => Promise<void>, turnId: string): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, BEFORE_TURN_TIMEOUT_MS);
    });
    const run = Promise.resolve()
      .then(() => hook(turnId))
      .catch(() => undefined);
    return Promise.race([run, limit]).finally(() => clearTimeout(timer));
  }

  /** Start the next queued turn once the current one has fully settled. */
  #startNext(): void {
    queueMicrotask(() => {
      if (this.#closed || this.#activeTurn || this.#settlingTurn || this.#steering.length > 0) return;
      const next = this.#queue.shift();
      if (next) this.#beginTurn(next.turnId, next.input, next.options);
    });
  }

  async respond(requestId: string, response: PermissionResponse): Promise<void> {
    if (this.#closed) throw new SessionClosedError(this.provider);
    const pending = this.#pendingPermissions.get(requestId);
    if (!pending) throw new Error(`no pending permission request "${requestId}"`);
    const { request } = pending;
    // Claimed while the answer is in flight, so a second answer can't race it;
    // put back if sending fails, so the request can still be answered.
    this.#pendingPermissions.delete(requestId);
    try {
      await this.respondNative(request, response);
    } catch (error) {
      if (!this.#closed) this.#pendingPermissions.set(requestId, pending);
      throw error;
    }
    this.emit({
      type: "permission.resolved",
      requestId,
      behavior: response.behavior,
      ...(pending.turnId !== undefined ? { turnId: pending.turnId } : {}),
      ...(response.behavior === "allow" && response.scope !== undefined ? { scope: response.scope } : {}),
      ...(response.answers !== undefined ? { answers: maskSecretAnswers(request, response.answers) } : {}),
    });
  }

  async interrupt(): Promise<void> {
    if (this.#closed) return;
    // The agent hasn't seen this turn yet (the beforeTurn hook still holds it),
    // so there is nothing native to stop: end it here and the prompt is never sent.
    if (this.#unsent !== undefined && this.#activeTurn?.id === this.#unsent) {
      this.#unsent = undefined;
      this.completeTurn({ stopReason: "interrupted" });
      return;
    }
    // A Stop that beats the prompt to the agent finds nothing to stop there;
    // sendNative can check consumeEarlyInterrupt() and not send it at all.
    if (this.#dispatch !== undefined && this.#dispatch.turnId === this.#activeTurn?.id) {
      this.#dispatch.interrupted = true;
    }
    await this.interruptNative();
  }

  async setModel(_model: string): Promise<void> {
    throw new CapabilityUnsupportedError(this.provider, "midSessionModelChange");
  }

  async listModels(): Promise<ModelInfo[]> {
    throw new CapabilityUnsupportedError(this.provider, "modelDiscovery");
  }

  async setPermissionMode(_mode: PermissionMode): Promise<void> {
    throw new CapabilityUnsupportedError(this.provider, "permissionModes (mid-session)");
  }

  on<T extends AgentEventType>(type: T, listener: (event: AgentEventOf<T>) => void): () => void {
    return this.hub.on(type, listener);
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<AgentEvent> {
    return this.hub.iterate();
  }

  async close(): Promise<void> {
    // Closed already, by a caller or by the backend exiting: wait for its
    // native cleanup, so a close() that returns means the processes are gone.
    if (this.#closed) {
      await this.#nativeClose?.catch(() => undefined);
      return;
    }
    this.#closed = true;
    try {
      await this.#releaseNative();
    } finally {
      // Settle the active turn, any turn awaiting parallel beforeTurn, and every queued one so no awaited prompt hangs.
      if (this.#settlingTurn !== undefined) {
        const settling = this.#settlingTurn;
        this.#settlingTurn = undefined;
        settling.cancel();
        this.emit({
          type: "turn.failed",
          error: { message: "session closed before turn completed" },
          turnId: settling.id,
        });
      }
      this.failTurn("session closed before turn completed");
      this.#failQueued("session closed before turn started");
      this.withdrawPermissions();
      this.emit({ type: "session.ended", reason: "closed" });
      this.hub.end();
    }
  }

  protected get closed(): boolean {
    return this.#closed;
  }

  /** A turn is running (not merely queued). */
  protected get turnActive(): boolean {
    return this.#activeTurn !== undefined || this.#settlingTurn !== undefined;
  }

  /**
   * True once, when Stop was pressed while sendNative was still getting the
   * prompt ready. Call it right before the prompt goes out: the native
   * interrupt had nothing to stop yet, so the turn should end here instead.
   */
  protected consumeEarlyInterrupt(): boolean {
    const dispatch = this.#dispatch;
    if (dispatch === undefined || !dispatch.interrupted) return false;
    dispatch.interrupted = false;
    return true;
  }

  /**
   * Mark the session dead because the backend went away underneath us. A clean
   * exit between turns is a quiet shutdown; one in the middle of a turn lost
   * that turn, so it is an error even with exit code 0, and the backend's
   * last stderr is the only clue to why. Its native cleanup still runs: a
   * crashed CLI's process group can hold MCP servers or dev servers it
   * started, and nothing else would sweep them.
   */
  protected handleBackendExit(error?: string, details: { stderr?: string } = {}): void {
    if (this.#closed) return;
    const settling = this.#settlingTurn;
    const midTurn = this.#activeTurn !== undefined || settling !== undefined || this.#queue.length > 0 || this.#steering.length > 0;
    this.#closed = true;
    const stderr = details.stderr?.trim().slice(-STDERR_TAIL);
    const message = error
      ?? (midTurn && settling === undefined
        ? `${PROVIDER_NAMES[this.provider]} exited before the turn finished${stderr ? `: ${stderr}` : ""}`
        : undefined);
    // A running or settling turn reports the failure itself; a second report would show it twice.
    if (message && this.#activeTurn === undefined && settling === undefined) {
      this.emit({ type: "session.error", error: { message } });
    }
    if (settling !== undefined) {
      this.#settlingTurn = undefined;
      if (message) {
        settling.cancel();
        this.emit({ type: "turn.failed", error: { message }, turnId: settling.id });
      } else {
        // Backend exited cleanly after the turn already finished natively; emit its pending completion before hub.end().
        settling.flushNow();
      }
    }
    this.failTurn(message ?? `${PROVIDER_NAMES[this.provider]} exited`);
    this.#failQueued(message ?? `${PROVIDER_NAMES[this.provider]} exited`);
    this.withdrawPermissions();
    this.emit({ type: "session.ended", reason: message ? "error" : "exit" });
    this.hub.end();
    void this.#releaseNative().catch(() => undefined);
  }

  /** closeNative, run once however the session ended. */
  #releaseNative(): Promise<void> {
    this.#nativeClose ??= this.closeNative();
    return this.#nativeClose;
  }

  #failQueued(message: string): void {
    for (const { turnId } of [...this.#steering.splice(0), ...this.#queue.splice(0)]) {
      this.emit({ type: "turn.failed", error: { message, code: "QUEUE_CANCELED" }, turnId });
    }
  }

  // ---- permissions --------------------------------------------------------

  /**
   * The agent stopped waiting on a request: Stop cancelled it, a hook settled
   * it, or another client answered. Settles it without answering, so nobody
   * answers into the void; `behavior` says how, when the agent told us, and
   * `scope` how long an allow lasts. False when it was not pending, e.g.
   * because our own answer is on its way.
   */
  protected withdrawPermission(
    requestId: string,
    behavior: "allow" | "deny" | "canceled" = "canceled",
    answers?: Record<string, string[]>,
    scope?: PermissionResponse["scope"],
  ): boolean {
    const pending = this.#pendingPermissions.get(requestId);
    if (!pending) return false;
    this.#pendingPermissions.delete(requestId);
    this.emit({
      type: "permission.resolved",
      requestId,
      behavior,
      ...(behavior === "allow" && scope !== undefined ? { scope } : {}),
      ...(answers !== undefined ? { answers: maskSecretAnswers(pending.request, answers) } : {}),
      ...(pending.turnId !== undefined ? { turnId: pending.turnId } : {}),
    });
    return true;
  }

  /**
   * Settle everything still unanswered: the session is gone, or the adapter
   * knows its agent dropped them. A turn ending settles nothing by itself: a
   * background agent can still be waiting on its request after the turn's
   * result, and most agents withdraw what Stop cut short themselves.
   */
  protected withdrawPermissions(): void {
    for (const requestId of [...this.#pendingPermissions.keys()]) this.withdrawPermission(requestId);
  }

  /**
   * Permission policy: a user handler always wins; otherwise read-only denies,
   * full-auto allows, and the other modes leave the request pending for
   * `respond()`. Full-auto has to allow here too: some agents still ask in
   * their own bypass mode (Claude Code's bypass-immune checks, e.g. an `rm`
   * after a `cd` it cannot follow). A question
   * is never denied for being read-only: answering one changes nothing, and a
   * read-only (planning) session is exactly when an agent asks. Nor is a request
   * that is itself the user's decision, such as leaving plan mode. Adapters
   * should set the closest native policy so auto-approvable actions never
   * surface here.
   */
  async #autoRespond(request: PermissionRequest): Promise<void> {
    const handler = this.options.onPermissionRequest;
    if (handler) {
      const response = await handler(request);
      // Withdrawn, or the session ended, while the handler made up its mind.
      if (this.#pendingPermissions.get(request.id)?.request !== request) return;
      await this.respond(request.id, response);
      return;
    }
    if (
      this.permissionMode === "read-only" &&
      request.kind !== "question" &&
      request.requiresUserInteraction !== true
    ) {
      await this.respond(request.id, {
        behavior: "deny",
        message: "session is read-only",
      });
      return;
    }
    if (
      this.permissionMode === "full-auto" &&
      request.kind !== "question" &&
      request.requiresUserInteraction !== true
    ) {
      await this.respond(request.id, { behavior: "allow" });
    }
  }
}

/** Events travel and get stored; a secret answer goes to the agent, never into one. */
function maskSecretAnswers(
  request: PermissionRequest,
  answers: Record<string, string[]>,
): Record<string, string[]> {
  const masked = { ...answers };
  for (const question of request.questions ?? []) {
    if (question.secret === true && masked[question.id] !== undefined) masked[question.id] = ["••••••"];
  }
  return masked;
}
