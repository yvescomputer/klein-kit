import { randomUUID } from "node:crypto";
import type {
  AgentEvent,
  AgentSession,
  PermissionMode,
  PermissionRequest,
  PermissionResponse,
  ProviderId,
  ReplyMedia,
  Turn,
  TurnOptions,
  UserInput,
} from "@klein-kit/core";
import { mayWakeLater, resultOnly } from "@klein-kit/core";
import type { EventFrame, SettledTurn, SessionInfo, Snapshot, SteeredTurn } from "@klein-kit/protocol";
import { stripResultData, stripWireRaw } from "./batcher.js";
import { linksTo } from "./linked-files.js";
import { OpError } from "./op-error.js";

export interface HostLimits {
  maxBufferedEvents: number;
  maxSettledTurns: number;
  retainClosedMs: number;
  /**
   * Close a live session once it has had no attached subscribers and nothing
   * to do for this long, ms. 0 or undefined disables.
   */
  idleSessionTimeoutMs?: number;
}

/** Turn ids remembered for prompt dedupe; older ids age out. */
const MAX_ACCEPTED_TURN_IDS = 256;

/** Longest thread title reported in SessionInfo. */
const MAX_TITLE_LENGTH = 120;

/**
 * An attachment's name as its sender picked it. Uploads are stored in a
 * `klein-uploads-*` folder under an eight-hex-digit prefix, which is dropped.
 */
function attachmentName(path: string): string {
  const parts = path.split(/[\\/]/);
  const name = parts.pop() ?? "";
  const folder = parts.pop() ?? "";
  return folder.startsWith("klein-uploads-") ? name.replace(/^[0-9a-f]{8}-(?=.)/, "") : name;
}

/** One-line title from a prompt: its text parts, else its attachment names. */
function titleOf(input: UserInput): string | undefined {
  const text =
    typeof input === "string"
      ? input
      : input
          .map((part) => (part.type === "text" ? part.text : ""))
          .join(" ")
          .trim() ||
        input
          .map((part) => (part.type === "text" ? "" : attachmentName(part.path)))
          .join(" ");
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length === 0) return undefined;
  return line.length > MAX_TITLE_LENGTH ? `${line.slice(0, MAX_TITLE_LENGTH - 1)}…` : line;
}

/**
 * Klein's id for a mode a provider reports. Most report Klein's own ids;
 * Claude reports its native names on session.started and on mode changes
 * made inside the CLI. Other providers' native names (Cursor says "default"
 * on every turn, whatever it was launched with) say nothing about the mode.
 * Undefined for a mode with no Klein counterpart.
 */
function permissionModeOf(mode: string, provider: ProviderId): PermissionMode | undefined {
  switch (mode) {
    case "read-only":
    case "ask":
    case "accept-edits":
    case "full-auto":
      return mode;
  }
  if (provider !== "claude") return undefined;
  switch (mode) {
    case "plan":
      return "read-only";
    case "default":
      return "ask";
    case "acceptEdits":
      return "accept-edits";
    case "bypassPermissions":
      return "full-auto";
    default:
      return undefined;
  }
}

export type EventSubscriber = (frame: EventFrame) => void;

export interface AttachHostOptions {
  /** Omit settledTurns and heavy taskState arrays when `replay === "cursor"`. */
  cursorOnly?: boolean;
  /** Cap recent settledTurns returned in a snapshot (newest N kept; 0 omits all). */
  maxSettledTurns?: number;
  /** The numbering `afterSeq` is from; left out, it is taken for this host's. */
  epoch?: string;
}

interface BufferedEvent {
  seq: number;
  event: AgentEvent;
  /** A turn.started's or turn.steered's prompt, carried on its frame. */
  input?: UserInput;
}

/**
 * One hosted session: owns the sequence counter, the replay ring buffer, and
 * the server-side read model (pending permissions, settled turns, active
 * turn). The hosted core session keeps running whether or not any socket is
 * attached.
 */
export class SessionHost {
  #session: AgentSession;
  readonly #externalEvents: boolean;
  readonly createdAt: number;
  readonly #id: string;
  readonly cwd: string | undefined;
  model: string | undefined;
  /** The effort set at start or by a later turn; undefined is the agent's default. */
  reasoningEffort: string | undefined;
  permissionMode: PermissionMode | undefined;
  /** Extra folders the session was given at start (what a resume needs again). */
  readonly additionalDirectories: string[] | undefined;
  live = true;
  /** Another host for the same session numbers its events on its own. */
  readonly epoch: string = randomUUID();

  #seq = 0;
  /** O(1) circular ring buffer for replay events (eliminates O(N) Array.shift()). */
  #ring: Array<BufferedEvent | undefined> = [];
  #ringHead = 0;
  #ringSize = 0;
  #limits: HostLimits;
  #subscribers = new Set<EventSubscriber>();
  #pendingPermissions = new Map<string, PermissionRequest>();
  #background = new Set<string>();
  /** The agent set itself something to wake up for, which closing it would lose. */
  #wakes = false;
  #settledTurns: SettledTurn[] = [];
  /** Inputs of accepted turns, kept until the turn settles. */
  #turnInputs = new Map<string, UserInput>();
  /** Queued turns each subscriber keeps from starting. */
  #holds = new Map<EventSubscriber, Set<string>>();
  #acceptedTurnIds = new Set<string>();
  #activeTurnId: string | undefined;
  #activeTurnStartedAt: number | undefined;
  #activeTurnSteers: SteeredTurn[] = [];
  #pendingHandoff: SettledTurn["handoff"];
  #title: string | undefined;
  #updatedAt: number;
  #onRetired: (host: SessionHost) => void;
  #onListChange: ((urgent: boolean) => void) | undefined;
  #retireTimer: ReturnType<typeof setTimeout> | undefined;
  #idleTimer: ReturnType<typeof setTimeout> | undefined;
  #log: (line: string) => void;
  #respondPermission: ((request: PermissionRequest, response: PermissionResponse) => boolean) | undefined;

  constructor(
    session: AgentSession,
    limits: HostLimits,
    options: {
      cwd?: string; model?: string; reasoningEffort?: string; permissionMode?: PermissionMode;
      additionalDirectories?: string[];
      log?: (line: string) => void;
      /** Embedding apps can feed events from their existing pump and seed saved history. */
      externalEvents?: boolean;
      /** Handle approvals owned by the embedding app; false delegates to the session. */
      respondPermission?: (request: PermissionRequest, response: PermissionResponse) => boolean;
      /** Called when list-visible session metadata changes (status, busy, permissions, title, model). */
      onListChange?: (urgent: boolean) => void;
      id?: string;
      createdAt?: number;
      updatedAt?: number;
      title?: string;
      settledTurns?: SettledTurn[];
      initialSeq?: number;
    },
    onRetired: (host: SessionHost) => void,
  ) {
    this.#session = session;
    this.#externalEvents = options.externalEvents === true;
    this.#id = options.id ?? session.id;
    this.createdAt = options.createdAt ?? Date.now();
    this.#updatedAt = options.updatedAt ?? this.createdAt;
    this.#title = options.title;
    this.#settledTurns = [...(options.settledTurns ?? [])];
    this.#seq = options.initialSeq ?? 0;
    this.#limits = limits;
    this.cwd = options.cwd;
    this.model = options.model;
    this.reasoningEffort = options.reasoningEffort;
    this.permissionMode = options.permissionMode;
    this.additionalDirectories = options.additionalDirectories;
    this.#log = options.log ?? (() => undefined);
    this.#respondPermission = options.respondPermission;
    this.#onListChange = options.onListChange;
    this.#onRetired = onRetired;
    this.#startPump(session);
    this.#refreshIdle();
  }

  get id(): string {
    return this.#id;
  }

  get session(): AgentSession {
    return this.#session;
  }

  /**
   * Switch the agent behind an idle thread, preserving subscribers, replay
   * cursor, dedupe ids and history. The caller closes the previous session
   * once the replacement is bound. Embedded apps manage their own event pumps.
   */
  rebind(session: AgentSession, options: {
    model?: string;
    permissionMode?: PermissionMode;
    /** A standalone server can dispatch the first prompt as part of the switch. */
    prompt?: { turnId: string; input: UserInput; options?: TurnOptions; displayInput: UserInput };
  } = {}): void {
    const from = this.session.provider;
    const to = session.provider;
    if (!this.live || from === to) {
      throw new OpError("BAD_REQUEST", "This session can't switch agents.");
    }
    if (!this.handoffReady) {
      throw new OpError("BAD_REQUEST", "Wait for this chat to finish its work before switching agents.");
    }
    // Attach before dispatch so the host receives even synchronous start events.
    // A synchronous rejection leaves the original session and cursor intact.
    const { prompt } = options;
    if (prompt && this.hasAcceptedTurn(prompt.turnId)) throw new OpError("BAD_REQUEST", "turn already accepted");
    this.#startPump(session);
    if (prompt) {
      const turn = session.prompt(prompt.input, { ...prompt.options, turnId: prompt.turnId });
      this.#accept(prompt.turnId, turn, prompt.displayInput);
    }
    this.#clearIdle();
    this.#wakes = false;
    this.#session = session;
    this.model = options.model;
    this.permissionMode = options.permissionMode ?? this.permissionMode;
    this.reasoningEffort = prompt?.options?.reasoningEffort ?? undefined;
    this.#pendingHandoff = { from, to };
    if (!prompt) this.#refreshIdle();
    this.#onEvent({
      type: "notice", level: "info", provider: to, sessionId: this.id, timestamp: Date.now(), raw: undefined,
      key: `klein-context-handoff:${from}:${to}`,
      message: `Context handoff · ${from} → ${to}`,
      handoff: {
        from, to, capabilities: session.capabilities,
        ...(this.model !== undefined ? { model: this.model } : {}),
        ...(this.permissionMode !== undefined ? { permissionMode: this.permissionMode } : {}),
      },
    });
    this.#onListChange?.(true);
  }

  get lastSeq(): number {
    return this.#seq;
  }

  /** Where a new viewer can pick up the running turn, including its earlier output. */
  activeReplay(): { turnId: string; afterSeq: number } | undefined {
    const turnId = this.#activeTurnId;
    if (turnId === undefined) return undefined;
    for (let i = this.#ringSize - 1; i >= 0; i--) {
      const { event, seq } = this.#ringAt(i);
      if (event.type === "turn.started" && event.turnId === turnId) return { turnId, afterSeq: seq - 1 };
    }
    return undefined;
  }

  #startPump(session: AgentSession): void {
    if (this.#externalEvents) return;
    void this.#pump(session).catch((error: unknown) => {
      if (this.session === session) this.#onPumpFailure(error);
    });
  }

  async #pump(session: AgentSession): Promise<void> {
    // The session iterator replays events buffered before attach (e.g. the
    // startup handshake) and ends when the session's hub ends.
    for await (const event of session) {
      if (this.session !== session) break; // The previous agent may still be shutting down.
      this.#onEvent(event);
    }
  }

  /** The event stream broke: surface it, end the host, release the session. */
  #onPumpFailure(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.#log("session event stream failed");
    if (this.live) {
      const base = { provider: this.session.provider, sessionId: this.id, timestamp: Date.now(), raw: undefined };
      try {
        this.#onEvent({ ...base, type: "session.error", error: { message } });
        this.#onEvent({ ...base, type: "session.ended", reason: "error" });
      } catch {
        // A subscriber threw; the host is ending regardless.
        this.live = false;
        this.#scheduleRetire();
      }
    }
    void this.session.close().catch(() => undefined);
  }

  /** True while a turn runs or is up next. Turns a Stop left waiting are neither. */
  get busy(): boolean {
    return this.#activeTurnId !== undefined || this.session.queuedTurns.some((turn) => !turn.held);
  }

  get hasBackgroundWork(): boolean {
    return this.#background.size > 0;
  }

  /** Includes the gap between accepting a prompt and pumping its turn.started. */
  get handoffReady(): boolean {
    return this.live && !this.busy && this.session.queuedTurns.length === 0 && !this.hasBackgroundWork && this.#pendingPermissions.size === 0 && this.#turnInputs.size === 0;
  }

  get subscriberCount(): number {
    return this.#subscribers.size;
  }

  /** Nobody watches it, and closing it would stop nothing: no turn, question, background work or wake-up to come. */
  get #idle(): boolean {
    return this.handoffReady && this.#subscribers.size === 0 && !this.#wakes;
  }

  /** (Re)arm or cancel the idle reaper to match the current state. */
  #refreshIdle(): void {
    const timeout = this.#limits.idleSessionTimeoutMs ?? 0;
    const idle = timeout > 0 && this.#idle;
    if (!idle) {
      this.#clearIdle();
      return;
    }
    if (this.#idleTimer) return;
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined;
      if (!this.#idle) return;
      this.#log(`session ${this.id} idle for ${timeout} ms; closing`);
      void this.session.close().catch(() => undefined);
    }, timeout);
    this.#idleTimer.unref?.();
  }

  #clearIdle(): void {
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#idleTimer = undefined;
  }

  /** Feed an event from the app's pump, with its prompt before app bookkeeping removes it. */
  receive(event: AgentEvent, input?: UserInput): void {
    if (input !== undefined && event.turnId !== undefined) this.#turnInputs.set(event.turnId, input);
    this.#onEvent(event);
  }

  #ringPush(entry: BufferedEvent): void {
    const cap = this.#limits.maxBufferedEvents;
    if (cap <= 0) return;
    if (this.#ring.length < cap) {
      this.#ring.push(entry);
      this.#ringSize = this.#ring.length;
      return;
    }
    if (this.#ringSize < cap) {
      this.#ring[(this.#ringHead + this.#ringSize) % cap] = entry;
      this.#ringSize += 1;
      return;
    }
    // Full: overwrite oldest slot and advance head in O(1).
    this.#ring[this.#ringHead] = entry;
    this.#ringHead = (this.#ringHead + 1) % cap;
  }

  #ringAt(index: number): BufferedEvent {
    const cap = this.#ring.length;
    return this.#ring[(this.#ringHead + index) % cap]!;
  }

  #onEvent(event: AgentEvent): void {
    const seq = ++this.#seq;
    this.#updatedAt = Date.now();
    const stripped = stripResultData(stripWireRaw(event));
    // A resumed or replaced agent has its own local id. Every frame, including
    // its inner event, belongs to the original public thread.
    const wireEvent = stripped.sessionId === this.id ? stripped : { ...stripped, sessionId: this.id };
    const input =
      (wireEvent.type === "turn.started" || wireEvent.type === "turn.steered") && wireEvent.turnId !== undefined
        ? this.#turnInputs.get(wireEvent.turnId)
        : undefined;
    this.#ringPush({ seq, event: wireEvent, ...(input !== undefined ? { input } : {}) });

    let listChanged: boolean | "urgent" = false;
    switch (event.type) {
      case "session.started":
        if (event.model !== undefined) this.model = event.model;
        if (event.mode !== undefined) {
          this.permissionMode = permissionModeOf(event.mode, this.session.provider) ?? this.permissionMode;
        }
        listChanged = true;
        break;
      case "model.changed":
        this.model = event.model;
        listChanged = true;
        break;
      case "mode.changed":
        this.permissionMode = permissionModeOf(event.mode, this.session.provider) ?? this.permissionMode;
        listChanged = true;
        break;
      case "permission.requested":
        this.#pendingPermissions.set(event.request.id, event.request);
        listChanged = "urgent";
        break;
      case "permission.resolved":
        this.#pendingPermissions.delete(event.requestId);
        this.#refreshIdle();
        listChanged = "urgent";
        break;
      case "subagent.started":
        if (event.subagentId === undefined && event.subagent.background) this.#background.add(event.subagent.id);
        this.#refreshIdle();
        break;
      case "subagent.updated":
        // One that reported back was sent a follow-up, or a resting swarm woke.
        if (event.state === "running" && event.subagentId === undefined && event.subagent.background) {
          this.#background.add(event.subagent.id);
          this.#refreshIdle();
        }
        break;
      case "subagent.completed":
        if (event.subagentId === undefined) this.#background.delete(event.subagent.id);
        this.#refreshIdle();
        break;
      case "tool.started":
        if (mayWakeLater(event)) this.#wakes = true;
        break;
      case "turn.started":
        if (event.turnId !== undefined) {
          this.#activeTurnId = event.turnId;
          this.#activeTurnStartedAt = event.timestamp;
        }
        this.#clearIdle();
        listChanged = true;
        break;
      case "turn.steered":
        // Its turn's settling says how it went; keep the prompt with that turn so snapshots don't lose it.
        if (event.turnId !== undefined) {
          const steeredInput = this.#takeInput(event.turnId);
          this.#activeTurnSteers.push({
            turnId: event.turnId,
            ...(steeredInput !== undefined ? { input: steeredInput } : {}),
          });
        }
        break;
      case "turn.completed": {
        // A turn's end settles nothing by itself (a background agent may still
        // be waiting): the session reports each settled request as resolved.
        const settledInput = this.#takeInput(event.result.turnId);
        this.#settle({
          turnId: event.result.turnId,
          ...(settledInput !== undefined ? { input: settledInput } : {}),
          ...this.#finishTurn(event.result.turnId),
          outcome: "completed",
          result: event.result,
        });
        this.#refreshIdle();
        listChanged = "urgent";
        break;
      }
      case "turn.failed": {
        if (event.turnId !== undefined) {
          const settledInput = this.#takeInput(event.turnId);
          this.#settle({
            turnId: event.turnId,
            ...(settledInput !== undefined ? { input: settledInput } : {}),
            ...this.#finishTurn(event.turnId),
            outcome: "failed",
            error: event.error,
          });
        }
        this.#refreshIdle();
        listChanged = "urgent";
        break;
      }
      case "session.ended":
        this.live = false;
        this.#pendingPermissions.clear();
        this.#background.clear();
        this.#wakes = false;
        this.#clearIdle();
        this.#scheduleRetire();
        listChanged = "urgent";
        break;
      default:
        break;
    }

    const frame = this.#frame({ seq, event: wireEvent, ...(input !== undefined ? { input } : {}) });
    if (this.#subscribers.size === 1) {
      for (const subscriber of this.#subscribers) subscriber(frame);
    } else if (this.#subscribers.size > 1) {
      for (const subscriber of [...this.#subscribers]) subscriber(frame);
    }
    if (listChanged !== false) this.#onListChange?.(listChanged === "urgent");
  }

  #frame({ seq, event, input }: BufferedEvent): EventFrame {
    return { t: "evt", sessionId: this.id, seq, event, ...(input !== undefined ? { input } : {}) };
  }

  /** A queued cancellation mustn't consume a running turn's handoff or steers. */
  #finishTurn(turnId: string): Pick<SettledTurn, "handoff" | "steered"> {
    if (turnId !== this.#activeTurnId) return {};
    const handoff = this.#pendingHandoff;
    const steered = this.#activeTurnSteers;
    this.#pendingHandoff = undefined;
    this.#activeTurnId = undefined;
    this.#activeTurnStartedAt = undefined;
    this.#activeTurnSteers = [];
    return {
      ...(handoff !== undefined ? { handoff } : {}),
      ...(steered.length > 0 ? { steered } : {}),
    };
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
    this.#clearIdle();
    this.#subscribers.clear();
  }

  /** Media found for turns that settled before it was kept with them. */
  restoreMedia(byTurn: ReadonlyMap<string, ReplyMedia[]>): void {
    this.#settledTurns = this.#settledTurns.map((turn) => {
      const media = turn.outcome === "completed" && !turn.result.media ? byTurn.get(turn.turnId) : undefined;
      return media?.length && turn.outcome === "completed" ? { ...turn, result: { ...turn.result, media } } : turn;
    });
  }

  /** Whether a reply of this session shows `id`: what a client may download. */
  shows(id: string): boolean {
    return this.#settledTurns.some((turn) => turn.outcome === "completed" && turn.result.media?.some((media) => media.id === id));
  }

  /** Whether the agent links to `file` in anything it said that a client may still show. */
  links(file: string): boolean {
    if (this.#settledTurns.some((turn) => turn.outcome === "completed" && linksTo(turn.result.text, file))) return true;
    // What it says on the way to a reply is only in the buffer.
    for (let i = 0; i < this.#ringSize; i++) {
      const { event } = this.#ringAt(i);
      if (event.type === "message.completed" && linksTo(event.text, file)) return true;
    }
    return linksTo(this.activity().text ?? "", file);
  }

  snapshot(options?: { minimal?: boolean; maxSettledTurns?: number }): Snapshot {
    if (options?.minimal === true) {
      return {
        sessionId: this.id,
        provider: this.session.provider,
        capabilities: this.session.capabilities,
        ...(this.session.nativeSessionId !== undefined
          ? { nativeSessionId: this.session.nativeSessionId }
          : {}),
        ...(this.model !== undefined ? { model: this.model } : {}),
        ...(this.permissionMode !== undefined ? { permissionMode: this.permissionMode } : {}),
        ...(this.session.account !== undefined ? { account: this.session.account } : {}),
        live: this.live,
        seq: this.#seq,
        epoch: this.epoch,
        taskState: {
          goal: this.session.taskState.goal,
          status: this.session.taskState.status,
          checklist: [],
          decisions: [],
          openQuestions: [],
          filesTouched: [],
          history: [],
        },
        usage: this.session.usage,
        ...(this.#activeTurnId !== undefined ? { activeTurnId: this.#activeTurnId } : {}),
        ...(this.#activeTurnStartedAt !== undefined
          ? { activeTurnStartedAt: this.#activeTurnStartedAt }
          : {}),
        queuedTurns: [],
        pendingPermissions: [],
        settledTurns: [],
        ...(this.#settledTurns.length > 0 ? { lastSettledTurnId: this.#settledTurns.at(-1)!.turnId } : {}),
      };
    }
    const activeInput =
      this.#activeTurnId !== undefined ? this.#turnInputs.get(this.#activeTurnId) : undefined;
    const cap = options?.maxSettledTurns;
    const settledTurns =
      cap === undefined
        ? [...this.#settledTurns]
        : cap <= 0
          ? []
          : this.#settledTurns.slice(-cap);
    return {
      sessionId: this.id,
      provider: this.session.provider,
      capabilities: this.session.capabilities,
      ...(this.session.nativeSessionId !== undefined
        ? { nativeSessionId: this.session.nativeSessionId }
        : {}),
      ...(this.model !== undefined ? { model: this.model } : {}),
      ...(this.permissionMode !== undefined ? { permissionMode: this.permissionMode } : {}),
      ...(this.session.account !== undefined ? { account: this.session.account } : {}),
      live: this.live,
      seq: this.#seq,
      epoch: this.epoch,
      taskState: this.session.taskState,
      usage: this.session.usage,
      ...(this.#activeTurnId !== undefined ? { activeTurnId: this.#activeTurnId } : {}),
      ...(activeInput !== undefined ? { activeTurnInput: activeInput } : {}),
      ...(this.#activeTurnSteers.length > 0 ? { activeTurnSteers: [...this.#activeTurnSteers] } : {}),
      ...(this.#activeTurnStartedAt !== undefined
        ? { activeTurnStartedAt: this.#activeTurnStartedAt }
        : {}),
      queuedTurns: this.session.queuedTurns.map((turn) => ({
        turnId: turn.turnId, input: this.#turnInputs.get(turn.turnId) ?? turn.input,
        ...(turn.held ? { held: turn.held } : {}),
      })),
      pendingPermissions: [...this.#pendingPermissions.values()],
      settledTurns,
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
      ...(this.permissionMode !== undefined ? { permissionMode: this.permissionMode } : {}),
      lastSeq: this.#seq,
      ...(this.#title !== undefined ? { title: this.#title } : {}),
      busy: this.live && this.busy,
      pendingPermissions: this.#pendingPermissions.size,
      updatedAt: this.#updatedAt,
    };
  }

  /**
   * What the running turn has produced so far, from the replay buffer: its
   * latest assistant text and the tools it called, newest last.
   */
  activity(maxTools = 5): { text?: string; tools: string[] } {
    const turnId = this.#activeTurnId;
    if (turnId === undefined) return { tools: [] };
    let text = "";
    let finished = false; // The next delta starts a new message.
    const tools: string[] = [];
    for (let i = 0; i < this.#ringSize; i++) {
      const { event } = this.#ringAt(i);
      if (event.turnId !== turnId || event.subagentId !== undefined) continue;
      if (event.type === "message.delta") {
        if (finished) text = "";
        finished = false;
        text += event.text;
      } else if (event.type === "message.completed") {
        text = event.text;
        finished = true;
      } else if (event.type === "tool.started") {
        tools.push(event.tool.title ?? event.tool.name);
      }
    }
    return { ...(text.trim() ? { text: text.trim() } : {}), tools: tools.slice(-maxTools) };
  }

  /**
   * Register a subscriber and compute the replay in one synchronous step —
   * no event can fall between the snapshot and the live stream.
   */
  attach(
    subscriber: EventSubscriber,
    afterSeq?: number,
    options?: AttachHostOptions,
  ): { snapshot: Snapshot; replay: "cursor" | "snapshot"; frames: EventFrame[]; snapshotTrimmed?: boolean } {
    this.#subscribers.add(subscriber);
    this.#clearIdle();

    const first = this.#ringSize > 0 ? this.#ringAt(0) : undefined;
    const covered =
      afterSeq !== undefined &&
      (options?.epoch === undefined || options.epoch === this.epoch) &&
      afterSeq <= this.#seq &&
      (afterSeq >= this.#seq || (first !== undefined && first.seq <= afterSeq + 1));

    if (!covered) {
      const cap = options?.maxSettledTurns;
      const trimmed = cap !== undefined && cap < this.#settledTurns.length;
      const snapshot = this.snapshot(cap !== undefined ? { maxSettledTurns: cap } : undefined);
      return { snapshot, replay: "snapshot", frames: [], ...(trimmed ? { snapshotTrimmed: true } : {}) };
    }

    const minimal = options?.cursorOnly === true;
    const cap = options?.maxSettledTurns;
    const trimmed = minimal || (cap !== undefined && cap < this.#settledTurns.length);
    const snapshot = minimal
      ? this.snapshot({ minimal: true })
      : this.snapshot(cap !== undefined ? { maxSettledTurns: cap } : undefined);

    const frames: EventFrame[] = [];
    if (this.#ringSize > 0 && afterSeq < this.#seq) {
      // Binary search for the first entry with seq > afterSeq: O(log N + K).
      let lo = 0;
      let hi = this.#ringSize;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (this.#ringAt(mid).seq <= afterSeq) lo = mid + 1;
        else hi = mid;
      }
      for (let i = lo; i < this.#ringSize; i++) {
        frames.push(this.#frame(this.#ringAt(i)));
      }
    }
    return { snapshot, replay: "cursor", frames, ...(trimmed ? { snapshotTrimmed: true } : {}) };
  }

  /** Hold a queued prompt for `subscriber`: one that leaves can't let go of it any more, so detaching does. */
  holdQueued(subscriber: EventSubscriber, turnId: string, held: boolean): Promise<boolean> {
    const holds = this.#holds.get(subscriber) ?? new Set();
    if (held) this.#holds.set(subscriber, holds.add(turnId));
    else holds.delete(turnId);
    return this.session.holdQueued(turnId, held);
  }

  /** `displayInput` as for `prompt`. */
  replaceQueued(turnId: string, input: UserInput, displayInput: UserInput = input): Promise<boolean> {
    if (this.#turnInputs.has(turnId) && this.session.queuedTurns.some((turn) => turn.turnId === turnId)) {
      this.#turnInputs.set(turnId, displayInput);
    }
    return this.session.replaceQueued(turnId, input);
  }

  detach(subscriber: EventSubscriber): void {
    this.#subscribers.delete(subscriber);
    for (const turnId of this.#holds.get(subscriber) ?? []) void this.session.holdQueued(turnId, false);
    this.#holds.delete(subscriber);
    this.#refreshIdle();
  }

  hasAcceptedTurn(turnId: string): boolean {
    return this.#acceptedTurnIds.has(turnId);
  }

  prompt(
    turnId: string,
    input: UserInput,
    options?: TurnOptions,
    /** The user's prompt, without context the embedding app prepended for the agent. */
    displayInput: UserInput = input,
  ): { turnId: string; deduped?: boolean } {
    if (this.#acceptedTurnIds.has(turnId)) return { turnId, deduped: true };
    const turn = this.session.prompt(input, { ...options, turnId });
    this.#accept(turnId, turn, displayInput);
    this.#clearIdle(); // turn.started / turn.completed re-evaluate from here.
    this.#onListChange?.(false);
    return { turnId };
  }

  #accept(turnId: string, turn: Turn, displayInput: UserInput): void {
    this.#acceptedTurnIds.add(turnId);
    if (this.#acceptedTurnIds.size > MAX_ACCEPTED_TURN_IDS) {
      const oldest = this.#acceptedTurnIds.values().next().value;
      if (oldest !== undefined) this.#acceptedTurnIds.delete(oldest);
    }
    this.#turnInputs.set(turnId, displayInput);
    this.#title ??= titleOf(displayInput);
    this.#updatedAt = Date.now();
    // The outcome travels as turn.completed / turn.failed events; the local
    // promise must not surface as an unhandled rejection.
    void resultOnly(turn).catch(() => undefined);
  }

  async respond(requestId: string, response: PermissionResponse): Promise<void> {
    const request = this.#pendingPermissions.get(requestId);
    if (request === undefined) {
      throw new OpError("NOT_FOUND", `no pending permission request "${requestId}"`);
    }
    if (this.#respondPermission?.(request, response)) return;
    await this.session.respond(requestId, response);
  }
}
