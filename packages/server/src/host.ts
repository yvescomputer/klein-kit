import type {
  AgentEvent,
  AgentSession,
  PermissionRequest,
  PermissionResponse,
  TurnOptions,
  UserInput,
} from "@klein-kit/core";
import type { EventFrame, SettledTurn, SessionInfo, Snapshot } from "@klein-kit/protocol";
import { OpError } from "./op-error.js";

export interface HostLimits {
  maxBufferedEvents: number;
  maxSettledTurns: number;
  retainClosedMs: number;
}

export type EventSubscriber = (frame: EventFrame) => void;

interface BufferedEvent {
  seq: number;
  event: AgentEvent;
}

/**
 * One hosted session: owns the sequence counter, the replay ring buffer, and
 * the server-side read model (pending permissions, settled turns, active
 * turn). The hosted core session keeps running whether or not any socket is
 * attached.
 */
export class SessionHost {
  readonly session: AgentSession;
  readonly createdAt = Date.now();
  readonly cwd: string | undefined;
  model: string | undefined;
  live = true;

  #seq = 0;
  #buffer: BufferedEvent[] = [];
  #limits: HostLimits;
  #subscribers = new Set<EventSubscriber>();
  #pendingPermissions = new Map<string, PermissionRequest>();
  #settledTurns: SettledTurn[] = [];
  /** Inputs of accepted turns, kept until the turn settles. */
  #turnInputs = new Map<string, UserInput>();
  #acceptedTurnIds = new Set<string>();
  #activeTurnId: string | undefined;
  #onRetired: (host: SessionHost) => void;
  #retireTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    session: AgentSession,
    limits: HostLimits,
    options: { cwd?: string; model?: string },
    onRetired: (host: SessionHost) => void,
  ) {
    this.session = session;
    this.#limits = limits;
    this.cwd = options.cwd;
    this.model = options.model;
    this.#onRetired = onRetired;
    void this.#pump();
  }

  get id(): string {
    return this.session.id;
  }

  get lastSeq(): number {
    return this.#seq;
  }

  async #pump(): Promise<void> {
    // The session iterator replays events buffered before attach (e.g. the
    // startup handshake) and ends when the session's hub ends.
    for await (const event of this.session) {
      this.#onEvent(event);
    }
  }

  #onEvent(event: AgentEvent): void {
    const seq = ++this.#seq;
    this.#buffer.push({ seq, event });
    if (this.#buffer.length > this.#limits.maxBufferedEvents) this.#buffer.shift();

    switch (event.type) {
      case "session.started":
        if (event.model !== undefined) this.model = event.model;
        break;
      case "model.changed":
        this.model = event.model;
        break;
      case "permission.requested":
        this.#pendingPermissions.set(event.request.id, event.request);
        break;
      case "permission.resolved":
        this.#pendingPermissions.delete(event.requestId);
        break;
      case "turn.started":
        if (event.turnId !== undefined) this.#activeTurnId = event.turnId;
        break;
      case "turn.completed": {
        if (event.turnId === this.#activeTurnId) this.#activeTurnId = undefined;
        const input = this.#takeInput(event.result.turnId);
        this.#settle({
          turnId: event.result.turnId,
          ...(input !== undefined ? { input } : {}),
          outcome: "completed",
          result: event.result,
        });
        break;
      }
      case "turn.failed":
        if (event.turnId === this.#activeTurnId) this.#activeTurnId = undefined;
        if (event.turnId !== undefined) {
          const input = this.#takeInput(event.turnId);
          this.#settle({
            turnId: event.turnId,
            ...(input !== undefined ? { input } : {}),
            outcome: "failed",
            error: event.error,
          });
        }
        break;
      case "session.ended":
        this.live = false;
        this.#scheduleRetire();
        break;
      default:
        break;
    }

    const frame: EventFrame = { t: "evt", sessionId: this.id, seq, event };
    for (const subscriber of [...this.#subscribers]) subscriber(frame);
  }

  #settle(turn: SettledTurn): void {
    this.#settledTurns.push(turn);
    if (this.#settledTurns.length > this.#limits.maxSettledTurns) this.#settledTurns.shift();
  }

  #takeInput(turnId: string): UserInput | undefined {
    const input = this.#turnInputs.get(turnId);
    this.#turnInputs.delete(turnId);
    return input;
  }

  #scheduleRetire(): void {
    if (this.#retireTimer) return;
    this.#retireTimer = setTimeout(() => this.#onRetired(this), this.#limits.retainClosedMs);
    this.#retireTimer.unref?.();
  }

  /** Cancel the retention timer on shutdown so nothing fires post-close. */
  dispose(): void {
    if (this.#retireTimer) clearTimeout(this.#retireTimer);
    this.#subscribers.clear();
  }

  snapshot(): Snapshot {
    const activeInput =
      this.#activeTurnId !== undefined ? this.#turnInputs.get(this.#activeTurnId) : undefined;
    return {
      sessionId: this.id,
      provider: this.session.provider,
      capabilities: this.session.capabilities,
      ...(this.session.nativeSessionId !== undefined
        ? { nativeSessionId: this.session.nativeSessionId }
        : {}),
      ...(this.model !== undefined ? { model: this.model } : {}),
      live: this.live,
      seq: this.#seq,
      taskState: this.session.taskState,
      usage: this.session.usage,
      ...(this.#activeTurnId !== undefined ? { activeTurnId: this.#activeTurnId } : {}),
      ...(activeInput !== undefined ? { activeTurnInput: activeInput } : {}),
      queuedTurns: [...this.session.queuedTurns],
      pendingPermissions: [...this.#pendingPermissions.values()],
      settledTurns: [...this.#settledTurns],
    };
  }

  info(): SessionInfo {
    return {
      sessionId: this.id,
      provider: this.session.provider,
      ...(this.session.nativeSessionId !== undefined
        ? { nativeSessionId: this.session.nativeSessionId }
        : {}),
      status: this.live ? "live" : "ended",
      createdAt: this.createdAt,
      ...(this.cwd !== undefined ? { cwd: this.cwd } : {}),
      ...(this.model !== undefined ? { model: this.model } : {}),
      lastSeq: this.#seq,
    };
  }

  /**
   * Register a subscriber and compute the replay in one synchronous step —
   * no event can fall between the snapshot and the live stream.
   */
  attach(
    subscriber: EventSubscriber,
    afterSeq?: number,
  ): { snapshot: Snapshot; replay: "cursor" | "snapshot"; frames: EventFrame[] } {
    this.#subscribers.add(subscriber);
    const snapshot = this.snapshot();

    const first = this.#buffer[0];
    const covered =
      afterSeq !== undefined &&
      afterSeq <= this.#seq &&
      (afterSeq >= this.#seq || (first !== undefined && first.seq <= afterSeq + 1));
    if (!covered) return { snapshot, replay: "snapshot", frames: [] };

    const frames: EventFrame[] = [];
    for (const { seq, event } of this.#buffer) {
      if (seq > afterSeq) frames.push({ t: "evt", sessionId: this.id, seq, event });
    }
    return { snapshot, replay: "cursor", frames };
  }

  detach(subscriber: EventSubscriber): void {
    this.#subscribers.delete(subscriber);
  }

  prompt(
    turnId: string,
    input: UserInput,
    options?: TurnOptions,
  ): { turnId: string; deduped?: boolean } {
    if (this.#acceptedTurnIds.has(turnId)) return { turnId, deduped: true };
    this.#acceptedTurnIds.add(turnId);
    this.#turnInputs.set(turnId, input);
    const turn = this.session.prompt(input, { ...options, turnId });
    // The outcome travels as turn.completed / turn.failed events; the local
    // promise must not surface as an unhandled rejection.
    void Promise.resolve(turn).then(
      () => undefined,
      () => undefined,
    );
    return { turnId };
  }

  async respond(requestId: string, response: PermissionResponse): Promise<void> {
    if (!this.#pendingPermissions.has(requestId)) {
      throw new OpError("NOT_FOUND", `no pending permission request "${requestId}"`);
    }
    try {
      await this.session.respond(requestId, response);
    } catch (error) {
      // Another client can win the race between our check and the call.
      throw new OpError(
        "NOT_FOUND",
        error instanceof Error ? error.message : String(error),
      );
    }
  }
}
