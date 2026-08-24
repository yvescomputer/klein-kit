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

/**
 * Global Web Crypto (Node >= 20, browsers). Used instead of `node:crypto` so
 * importing core's root stays platform-neutral.
 */
const randomUUID = (): string => globalThis.crypto.randomUUID();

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

  protected readonly options: SessionOptions;
  protected readonly hub = new EventHub();
  protected permissionMode: PermissionMode;

  #activeTurn: ActiveTurn | undefined;
  #lastPrompt: { input: UserInput; options: TurnOptions } | undefined;
  #queue: PendingTurn[] = [];
  #pendingPermissions = new Map<string, PermissionRequest>();
  #closed = false;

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

    applyEventToTaskState(this.taskState, stamped);

    if (stamped.type === "session.started" && stamped.nativeSessionId) {
      this.nativeSessionId = stamped.nativeSessionId;
    }
    if (stamped.type === "usage.updated") {
      this.usage = stamped.usage;
      if (this.#activeTurn) this.#activeTurn.usage = stamped.usage;
    }
    if (this.#activeTurn && stamped.turnId === this.#activeTurn.id) {
      // A subagent's report is not the turn's answer; only top-level text counts.
      if (stamped.type === "message.completed" && stamped.subagentId === undefined) {
        this.#activeTurn.finalText = stamped.text;
      }
      if (stamped.type === "file.changed") this.#activeTurn.filesChanged.push(...stamped.changes);
    }
    if (stamped.type === "permission.requested") {
      this.#pendingPermissions.set(stamped.request.id, stamped.request);
      void this.#autoRespond(stamped.request);
    }

    this.hub.publish(stamped);
  }

  /** Finish the active turn successfully. Adapters call this on native turn end. */
  protected completeTurn(extra?: { stopReason?: StopReason; raw?: unknown }): void {
    const turn = this.#activeTurn;
    if (!turn) return;
    this.#activeTurn = undefined;
    const result: TurnResult = {
      turnId: turn.id,
      text: turn.finalText,
      stopReason: extra?.stopReason ?? "completed",
      filesChanged: turn.filesChanged,
      ...(turn.usage !== undefined ? { usage: turn.usage } : {}),
      ...(extra?.raw !== undefined ? { raw: extra.raw } : {}),
    };
    this.emit({ type: "turn.completed", result, turnId: turn.id });
    this.#startNext();
  }

  /** Finish the active turn with an error. */
  protected failTurn(message: string, code?: string): void {
    const turn = this.#activeTurn;
    if (!turn) return;
    this.#activeTurn = undefined;
    this.emit({
      type: "turn.failed",
      error: code !== undefined ? { message, code } : { message },
      turnId: turn.id,
    });
    this.#startNext();
  }

  // ---- AgentSession -------------------------------------------------------

  prompt(input: UserInput, options: TurnOptions = {}): Turn {
    if (this.#closed) throw new SessionClosedError(this.provider);
    this.#lastPrompt = { input, options };
    const turnId = options.turnId ?? randomUUID();

    const iterator = this.hub.iterate({
      filter: (event) => event.turnId === turnId || event.type === "session.error",
      stopWhen: (event) =>
        (event.type === "turn.completed" || event.type === "turn.failed") &&
        event.turnId === turnId,
    });

    const result = new Promise<TurnResult>((resolve, reject) => {
      const offCompleted = this.hub.on("turn.completed", (event) => {
        if (event.turnId !== turnId) return;
        cleanup();
        resolve(event.result);
      });
      const offFailed = this.hub.on("turn.failed", (event) => {
        if (event.turnId !== turnId) return;
        cleanup();
        reject(new TurnFailedError(this.provider, event.error.message));
      });
      const cleanup = () => {
        offCompleted();
        offFailed();
      };
    });

    if (this.#activeTurn || this.#queue.length > 0) {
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
    return this.#lastPrompt?.input;
  }

  retry(options: TurnOptions = {}): Turn {
    if (this.#closed) throw new SessionClosedError(this.provider);
    const last = this.#lastPrompt;
    if (!last) throw new NoTurnToRetryError(this.provider);
    const { turnId: _previousTurnId, ...carried } = last.options;
    return this.prompt(last.input, { ...carried, ...options });
  }

  get queuedTurns(): readonly QueuedTurn[] {
    return this.#queue.map(({ turnId, input }) => ({ turnId, input }));
  }

  cancelQueued(turnId: string): boolean {
    const index = this.#queue.findIndex((turn) => turn.turnId === turnId);
    if (index < 0) return false;
    this.#queue.splice(index, 1);
    this.emit({
      type: "turn.failed",
      error: { message: "canceled while queued", code: "QUEUE_CANCELED" },
      turnId,
    });
    return true;
  }

  #beginTurn(turnId: string, input: UserInput, options: TurnOptions): void {
    this.#activeTurn = { id: turnId, finalText: "", filesChanged: [], usage: undefined };
    this.emit({ type: "turn.started", turnId });
    void this.sendNative(input, options, turnId).catch((error: unknown) => {
      this.failTurn(error instanceof Error ? error.message : String(error));
    });
  }

  /** Start the next queued turn once the current one has fully settled. */
  #startNext(): void {
    queueMicrotask(() => {
      if (this.#closed || this.#activeTurn) return;
      const next = this.#queue.shift();
      if (next) this.#beginTurn(next.turnId, next.input, next.options);
    });
  }

  async respond(requestId: string, response: PermissionResponse): Promise<void> {
    const request = this.#pendingPermissions.get(requestId);
    if (!request) throw new Error(`no pending permission request "${requestId}"`);
    this.#pendingPermissions.delete(requestId);
    await this.respondNative(request, response);
    this.emit({
      type: "permission.resolved",
      requestId,
      behavior: response.behavior,
    });
  }

  async interrupt(): Promise<void> {
    if (this.#closed) return;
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
    if (this.#closed) return;
    this.#closed = true;
    try {
      await this.closeNative();
    } finally {
      // Settle the active turn and every queued one so no awaited prompt hangs.
      this.failTurn("session closed before turn completed");
      this.#failQueued("session closed before turn started");
      this.emit({ type: "session.ended", reason: "closed" });
      this.hub.end();
    }
  }

  protected get closed(): boolean {
    return this.#closed;
  }

  /** Mark the session dead because the backend went away underneath us. */
  protected handleBackendExit(error?: string): void {
    if (this.#closed) return;
    this.#closed = true;
    if (error) this.emit({ type: "session.error", error: { message: error } });
    this.failTurn(error ?? "backend exited");
    this.#failQueued(error ?? "backend exited");
    this.emit({ type: "session.ended", reason: error ? "error" : "exit" });
    this.hub.end();
  }

  #failQueued(message: string): void {
    for (const { turnId } of this.#queue.splice(0)) {
      this.emit({ type: "turn.failed", error: { message, code: "QUEUE_CANCELED" }, turnId });
    }
  }

  // ---- permissions --------------------------------------------------------

  /**
   * Permission policy: a user handler always wins; otherwise read-only denies
   * and every other mode leaves the request pending for `respond()`. Adapters
   * should set the closest native policy so auto-approvable actions never
   * surface here.
   */
  async #autoRespond(request: PermissionRequest): Promise<void> {
    const handler = this.options.onPermissionRequest;
    if (handler) {
      const response = await handler(request);
      await this.respond(request.id, response);
      return;
    }
    if (this.permissionMode === "read-only") {
      await this.respond(request.id, {
        behavior: "deny",
        message: "session is read-only",
      });
    }
  }
}
