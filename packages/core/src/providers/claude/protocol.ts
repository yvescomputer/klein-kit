import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { BaseSession } from "../../internal/base-session.js";
import { LineSplitter, TailBuffer } from "../../internal/line-splitter.js";
import { terminateProcessTree, type TerminableProcess } from "../../internal/process.js";
import { ProtocolError } from "../../errors.js";
import { ClaudeWorkflowTracker } from "./workflows.js";
import type { ChecklistItem, FileChange, RateLimit, SubagentInfo, ToolKind } from "../../types/events.js";
import type {
  PermissionKind,
  PermissionMode,
  PermissionQuestion,
  PermissionRequest,
  PermissionResponse,
} from "../../types/permissions.js";
import type { ModelInfo, ProviderCapabilities } from "../../types/provider.js";
import type {
  ReasoningEffort,
  SessionOptions,
  SteerOptions,
  StopReason,
  TurnOptions,
  Usage,
  UserInput,
} from "../../types/session.js";

/** How long a prompt meant for the running turn waits to hear whether the CLI takes it there; less than a remote op may take. */
const INIT_WAIT_MS = 5_000;

/** The slice of the spawned CLI process the session drives; lets tests inject a fake. */
export interface ClaudeProcess extends TerminableProcess {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  killed: boolean;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: "error", listener: (error: Error) => void): this;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
}

/** What `session.raw()` returns: the child plus the control-protocol escape hatch. */
export interface ClaudeRawSession {
  child: ClaudeProcess;
  sendControlRequest(request: Record<string, unknown>): Promise<unknown>;
}

interface PendingControl {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

interface ToolRecord {
  name: string;
  input: Record<string, unknown>;
}

type InitializationResult =
  | { ok: true; response: unknown }
  | { ok: false; error: Error };

/**
 * Translates Claude Code's stream-json protocol: NDJSON messages on stdout,
 * user turns and control responses on stdin, and a bidirectional control
 * channel carrying permission prompts, interrupts, and mode changes.
 */
export class ClaudeSession extends BaseSession {
  readonly #child: ClaudeProcess;
  readonly #onCleanup: (() => Promise<void>) | undefined;
  readonly #pendingControls = new Map<string, PendingControl>();
  readonly #tools = new Map<string, ToolRecord>();
  readonly #pendingFileChanges = new Map<string, FileChange[]>();
  /** Auto-denied tools whose denial is already their output; the model-facing tool_result repeats it. */
  readonly #deniedTools = new Set<string>();
  readonly #subagents = new Map<string, SubagentInfo>();
  /** task_started bridges the task id used by task events to the Agent tool_use id. */
  readonly #subagentToolByTaskId = new Map<string, string>();
  /** The agents inside each running workflow script. */
  readonly #workflows = new ClaudeWorkflowTracker({
    emit: (event) => this.emit(event),
    assistant: (line, agent) => this.#translateAssistant(line, agent),
    toolResult: (line, agent) => this.#translateUser(line, agent),
  });
  readonly #tasks = new Map<string, ChecklistItem>();
  /** Rate-limit windows by type; each event reports one, so they merge. */
  readonly #rateLimits = new Map<string, RateLimit>();
  /** The last rate-limit status announced, so an unchanged one stays quiet. */
  #rateLimitStatus: string | undefined;
  readonly #ready: Promise<InitializationResult>;
  readonly #stdoutSplitter = new LineSplitter();
  readonly #stderrTail = new TailBuffer(2048);
  #model: string | undefined;
  #lastMessageText: string | undefined;
  /** The effort applied to the flag settings, where it stays until cleared. */
  #effort: ReasoningEffort | undefined;
  /**
   * The CLI gives every subagent the session's effort, so the picker's level
   * would run them all. While one of ours is applied they're held at the
   * session's own level (what they'd get without it), read once per model.
   */
  #ownEffort: { model: string | undefined; level: string | undefined } | undefined;
  /** The model asked for (at spawn or by setModel), which the own effort above goes with. */
  #askedModel: string | undefined;
  /** The level CLAUDE_CODE_SUBAGENT_EFFORT holds subagents at, when it's set. */
  #subagentEffort: string | undefined;
  /**
   * The CLI's own error reply (an auth failure, a usage limit), held back: the
   * result fails the turn with the same text, which is enough to show it once.
   */
  #errorReply: { text: string; code: string } | undefined;
  /** Tokens in the context window as of the latest top-level API call. */
  #contextUsed: number | undefined;
  #closing = false;
  /** Each MCP server's state as last reported, so init repeats stay quiet. */
  readonly #reportedMcp = new Map<string, string>();
  /** The CLI reports what becomes of messages sent mid-turn (msg_lifecycle_v1), which steering follows. */
  #lifecycle = false;
  /** Resolves with the CLI's first `init`, which says the two capabilities around it. */
  #initArrived: () => void = () => undefined;
  readonly #init = new Promise<void>((resolve) => { this.#initArrived = resolve; });
  /** The CLI can make a running turn take a queued message, or stop for it (interrupt_send_now_v1). */
  #sendNow = false;
  /**
   * A background task reported back while no turn ran: the CLI takes the
   * report up as a turn of its own, which its next output starts.
   */
  #wakeable = false;
  /** Steered turns by the uuid their message went with, until the CLI is done with them. */
  readonly #steers = new Map<string, string>();
  /** send_now was asked and has not been answered, by steered turn id. */
  readonly #sendNowInFlight = new Set<string>();
  /** send_now stopped the running turn; this message runs after it, not inside it. */
  readonly #runAfter = new Set<string>();
  /** `started` arrived while send_now, or the turn it stopped, was still open. */
  readonly #earlyStart = new Set<string>();
  /** Already taken or dropped, so a late lifecycle frame can't start it twice. */
  readonly #steerSettled = new Set<string>();
  /** send_now found nothing queued yet; retried once the `queued` frame arrives. */
  readonly #retrySendNow = new Set<string>();
  readonly #sawQueued = new Set<string>();
  /** Steered turns the user took back before the CLI read them. */
  readonly #withdrawn = new Set<string>();

  constructor(
    capabilities: ProviderCapabilities,
    options: SessionOptions,
    child: ClaudeProcess,
    onCleanup?: () => Promise<void>,
  ) {
    super("claude", { ...capabilities }, options);
    this.#child = child;
    this.#onCleanup = onCleanup;
    this.#askedModel = options.model;
    this.#model = options.model;
    this.#wireProcess();
    // The CLI expects this handshake before it accepts streaming input, but a CLI
    // that refuses it still streams — a failed handshake must not fail every turn.
    this.#ready = this.sendControlRequest({ subtype: "initialize" }).then(
      async (response): Promise<InitializationResult> => {
        // Not --effort: the session's own level is read before ours goes on,
        // for its subagents. A failure here is retried by the first turn's.
        const effort = options.reasoningEffort;
        if (effort) await this.#applyEffort(effort).catch(() => undefined);
        return { ok: true, response };
      },
      (error: unknown): InitializationResult => ({
        ok: false,
        error: error instanceof Error ? error : new Error(String(error)),
      }),
    );
  }

  /**
   * Run the session at `effort`, and keep its subagents at the level they'd
   * get without it (an agent's own effort, or one the Agent call names, still
   * wins over that).
   */
  async #applyEffort(effort: ReasoningEffort): Promise<void> {
    const own = await this.#readOwnEffort();
    const settings: Record<string, unknown> = { effortLevel: effort };
    if (own !== undefined && own !== this.#subagentEffort) {
      settings["env"] = { CLAUDE_CODE_SUBAGENT_EFFORT: own };
    }
    await this.sendControlRequest({ subtype: "apply_flag_settings", settings });
    this.#effort = effort;
    if (own !== undefined) this.#subagentEffort = own;
  }

  /** Back to the CLI's own effort, for the session and its subagents alike. */
  async #clearEffort(): Promise<void> {
    // Flag settings merge, so an effort stays until it's cleared: a null
    // key is dropped, and the CLI's own default applies again.
    await this.sendControlRequest({
      subtype: "apply_flag_settings",
      settings: {
        effortLevel: null,
        ...(this.#subagentEffort !== undefined ? { env: { CLAUDE_CODE_SUBAGENT_EFFORT: null } } : {}),
      },
    });
    this.#effort = undefined;
    this.#subagentEffort = undefined;
  }

  /** The session's effort without ours (settings, else the model's default), or undefined if the CLI won't say. */
  async #readOwnEffort(): Promise<string | undefined> {
    if (this.#ownEffort !== undefined && this.#ownEffort.model === this.#askedModel) return this.#ownEffort.level;
    // Ours would hide it: the model changed under an applied effort.
    if (this.#effort !== undefined) await this.#clearEffort();
    let level: string | undefined;
    try {
      const settings = await this.sendControlRequest({ subtype: "get_settings" });
      const applied = isRecord(settings) && isRecord(settings["applied"]) ? settings["applied"] : undefined;
      level = applied !== undefined ? stringValue(applied["effort"]) : undefined;
    } catch {
      // An older CLI without get_settings: its subagents keep the session's effort.
    }
    this.#ownEffort = { model: this.#askedModel, level };
    return level;
  }

  /** Wait for the initial `initialize` control handshake (used by warm standby pool). */
  async waitUntilReady(): Promise<void> {
    await this.#ready;
  }

  /** Apply or clear a reasoning effort level via control channel, skipping no-ops. */
  async setEffort(effort: ReasoningEffort | null): Promise<void> {
    if (effort === null) {
      if (this.#effort === undefined) return;
      await this.#clearEffort();
      return;
    }
    if (effort === this.#effort) return;
    await this.#applyEffort(effort);
  }

  raw<T = unknown>(): T {
    return {
      child: this.#child,
      sendControlRequest: (request: Record<string, unknown>) => this.sendControlRequest(request),
    } as T;
  }

  override async setModel(model: string): Promise<void> {
    await this.sendControlRequest({ subtype: "set_model", model });
    const changed = model !== this.#askedModel;
    this.#askedModel = model;
    this.#model = model;
    this.emit({ type: "model.changed", model, raw: { model } });
    // Subagents follow the new model's own level, not the old one's.
    if (changed && this.#effort !== undefined) await this.#applyEffort(this.#effort);
  }

  override async listModels(): Promise<ModelInfo[]> {
    const initialized = await this.#ready;
    if (!initialized.ok) {
      throw new ProtocolError(
        "claude",
        "Claude model discovery is unavailable",
        initialized.error,
      );
    }
    return parseClaudeModels(initialized.response);
  }

  override async setPermissionMode(mode: PermissionMode): Promise<void> {
    try {
      await this.sendControlRequest({
        subtype: "set_permission_mode",
        mode: toClaudePermissionMode(mode),
      });
    } catch (error) {
      if (mode === "full-auto" && /dangerously-skip-permissions/i.test(String(error))) {
        // CLI predates --allow-dangerously-skip-permissions at launch, or the
        // session was spawned by an older klein-kit build without it.
        throw new ProtocolError(
          "claude",
          "this Claude Code process cannot escalate to full-auto mid-session; " +
            "start the session with permissionMode \"full-auto\" (or resume it: " +
            "resumeSession({ provider: \"claude\", sessionId, permissionMode: \"full-auto\" }))",
          error,
        );
      }
      throw error;
    }
    this.permissionMode = mode;
    this.emit({ type: "mode.changed", mode, raw: { mode } });
  }

  /** Send a control request and resolve with the CLI's `response` payload. */
  async sendControlRequest(request: Record<string, unknown>): Promise<unknown> {
    const requestId = randomUUID();
    const response = new Promise<unknown>((resolve, reject) => {
      this.#pendingControls.set(requestId, { resolve, reject });
    });
    try {
      this.#write({ type: "control_request", request_id: requestId, request });
    } catch (error) {
      this.#pendingControls.delete(requestId);
      throw error;
    }
    return response;
  }

  /**
   * A file's text as it is before an edit tool runs, for the diff a Write
   * shows: null when there is no file, undefined when it can't be told. A
   * replay of a saved transcript answers from what the transcript recorded.
   */
  protected readCurrent(path: string): string | null | undefined {
    return currentContent(path);
  }

  /** Translate one already-parsed stream-json message into normalized events. */
  translate(message: unknown): void {
    if (!isRecord(message)) {
      this.emit({ type: "unknown", raw: message });
      return;
    }
    const type = stringValue(message["type"]);
    // Messages produced inside a subagent arrive parented to the Agent/Task
    // tool_use id; that id scopes every event derived from them.
    const parent = stringValue(message["parent_tool_use_id"]);
    if (this.#wakeable) this.#adoptWake(type, message, parent);
    switch (type) {
      case "system":
        this.#translateSystem(message);
        return;
      case "assistant":
        this.#translateAssistant(message, parent);
        return;
      case "user":
        this.#translateUser(message, parent);
        return;
      case "stream_event":
        this.#translateStreamEvent(message, parent);
        return;
      case "result":
        this.#translateResult(message);
        return;
      case "control_request":
        this.#translateControlRequest(message);
        return;
      case "control_response":
        this.#translateControlResponse(message);
        return;
      case "control_cancel_request": {
        // The CLI stopped waiting on a request it sent, e.g. a can_use_tool that Stop cut short.
        const requestId = stringValue(message["request_id"]);
        if (requestId === undefined || !this.withdrawPermission(requestId)) {
          this.emit({ type: "unknown", nativeType: type, raw: message });
        }
        return;
      }
      case "rate_limit_event":
        this.#translateRateLimit(message);
        return;
      case "command_lifecycle":
        if (!this.#translateLifecycle(message)) this.emit({ type: "unknown", nativeType: type, raw: message });
        return;
      case "auth_status":
        this.#translateAuthStatus(message);
        return;
      default:
        this.emit({ type: "unknown", ...(type ? { nativeType: type } : {}), raw: message });
    }
  }

  protected async sendNative(
    input: UserInput,
    options: TurnOptions,
    _turnId: string,
  ): Promise<void> {
    this.#lastMessageText = undefined;
    this.#errorReply = undefined;
    await this.#ready;
    if (options.model !== undefined && options.model !== this.#model) {
      await this.setModel(options.model);
    }
    if (options.reasoningEffort !== undefined) {
      await this.setEffort(options.reasoningEffort);
    }
    // Stop came while the CLI was starting up: its interrupt found nothing to
    // stop, so the prompt must not go out at all.
    if (this.consumeEarlyInterrupt()) {
      this.completeTurn({ stopReason: "interrupted" });
      return;
    }
    this.#write({
      type: "user",
      session_id: this.nativeSessionId ?? "",
      parent_tool_use_id: null,
      message: { role: "user", content: toClaudeContent(input) },
    });
  }

  protected async respondNative(
    request: PermissionRequest,
    response: PermissionResponse,
  ): Promise<void> {
    const native = isRecord(request.raw) ? request.raw : {};
    const nativeRequest = isRecord(native["request"]) ? native["request"] : {};
    const input = isRecord(nativeRequest["input"]) ? nativeRequest["input"] : {};
    const toolUseID = stringValue(nativeRequest["tool_use_id"]);
    const persistent = response.scope === "session";
    // AskUserQuestion reads its answers from its own input, keyed by question
    // text; several picks travel as one comma-separated string.
    const answered = response.answers !== undefined
      ? {
          ...input,
          answers: Object.fromEntries(
            Object.entries(response.answers).map(([question, picks]) => [question, picks.join(", ")]),
          ),
        }
      : input;
    const decision = response.behavior === "allow"
      ? {
          behavior: "allow",
          updatedInput: isRecord(response.updatedInput) ? response.updatedInput : answered,
          decisionClassification: persistent ? "user_permanent" : "user_temporary",
          ...(toolUseID !== undefined ? { toolUseID } : {}),
          // "Allow for this chat" applies the rules the CLI itself suggested,
          // to this session only.
          ...(persistent ? permissionSuggestions(nativeRequest) : {}),
        }
      : {
          behavior: "deny",
          message: response.message ?? "Permission denied by user",
          decisionClassification: "user_reject",
          ...(toolUseID !== undefined ? { toolUseID } : {}),
        };
    this.#write({
      type: "control_response",
      response: { subtype: "success", request_id: request.id, response: decision },
    });
  }

  protected override get steerable(): boolean {
    return super.steerable && this.#lifecycle;
  }

  /** The CLI lists what it can do as its first turn starts. */
  protected override async steeringKnown(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>((resolve) => { timer = setTimeout(resolve, INIT_WAIT_MS); });
    await Promise.race([this.#init, limit]).finally(() => clearTimeout(timer));
  }

  /**
   * With `join`, priority "next": the running turn reads the message after the
   * tool it is running, and one that ends first is followed by a turn for it.
   * Otherwise hand it to the CLI at priority "now". A CLI that advertises
   * send_now is then asked to make the running turn take it, or to stop so
   * the message runs next. command_lifecycle says which happened. Without
   * that capability the message only waits out the turn.
   */
  protected override async steerNative(input: UserInput, turnId: string, { join = false }: SteerOptions = {}): Promise<void> {
    const uuid = randomUUID();
    this.#steers.set(uuid, turnId);
    // Given back earlier, by a Stop or to be edited: this is a new start for it.
    this.#steerSettled.delete(turnId);
    this.#withdrawn.delete(turnId);
    try {
      this.#write({
        type: "user",
        uuid,
        priority: join ? "next" : "now",
        session_id: this.nativeSessionId ?? "",
        parent_tool_use_id: null,
        message: { role: "user", content: toClaudeContent(input) },
      });
    } catch (error) {
      this.#steers.delete(uuid);
      throw error;
    }
    if (this.#sendNow && !join) void this.#askSendNow(uuid, turnId);
  }

  protected override withdrawSteer(turnId: string): boolean {
    const uuid = [...this.#steers].find(([, steered]) => steered === turnId)?.[0];
    if (uuid === undefined) return false;
    this.#withdrawn.add(turnId);
    void this.sendControlRequest({ subtype: "cancel_async_message", message_uuid: uuid }).then(
      (response) => {
        if (isRecord(response) && response["cancelled"] === true) this.#finishWithdrawal(uuid, turnId);
        else this.#withdrawn.delete(turnId); // Read already: the turn takes it.
      },
      () => this.#withdrawn.delete(turnId),
    );
    return true;
  }

  /** The CLI let go of a message the user took back: off the queue, and not sent again. */
  #finishWithdrawal(uuid: string, turnId: string): void {
    this.#steers.delete(uuid);
    if (this.#steerSettled.has(turnId)) return;
    this.#steerSettled.add(turnId);
    this.#runAfter.delete(turnId);
    this.#earlyStart.delete(turnId);
    this.#sendNowInFlight.delete(turnId);
    this.steerLost(turnId, "canceled while queued");
  }

  /**
   * interrupt send_now, named for this message. `stopped` means the running
   * turn is ending for it, so a `started` that arrives first must not be
   * folded into that turn. `nothing_waiting` means the message was not in
   * the queue yet; one retry follows its `queued` frame.
   */
  async #askSendNow(uuid: string, turnId: string, retried = false): Promise<void> {
    if (this.#steerSettled.has(turnId)) return;
    // Set before the await: a `started` frame can arrive while the request is in flight.
    this.#sendNowInFlight.add(turnId);
    let outcome: string | undefined;
    try {
      const response = await this.sendControlRequest({
        subtype: "interrupt",
        send_now: true,
        message_uuid: uuid,
      });
      outcome = isRecord(response) ? stringValue(response["send_now"]) : undefined;
    } catch (error) {
      this.#sendNowInFlight.delete(turnId);
      if (this.closed || this.#steerSettled.has(turnId)) return;
      if (this.#earlyStart.has(turnId)) this.#takeSteered(turnId);
      this.emit({
        type: "notice",
        level: "warning",
        message: `Couldn't ask Claude to take the message now: ${error instanceof Error ? error.message : String(error)}`,
      });
      return;
    }
    this.#sendNowInFlight.delete(turnId);
    if (this.#steerSettled.has(turnId)) return;
    if (outcome === "stopped") {
      this.#runAfter.add(turnId);
      if (!this.turnActive) this.#takeSteered(turnId);
      return;
    }
    if (outcome === "nothing_waiting" && !retried) {
      if (this.#sawQueued.has(uuid)) void this.#askSendNow(uuid, turnId, true);
      else this.#retrySendNow.add(uuid);
      return;
    }
    if (this.#earlyStart.has(turnId)) this.#takeSteered(turnId);
  }

  /** The CLI's first output after a report that came in while idle starts the turn it runs for it. */
  #adoptWake(type: string | undefined, message: Record<string, unknown>, parent: string | undefined): void {
    if (this.turnActive) {
      this.#wakeable = false;
      return;
    }
    const starts =
      (type === "system" && stringValue(message["subtype"]) === "init") ||
      ((type === "assistant" || type === "stream_event") && parent === undefined);
    if (!starts || this.#steers.size > 0) return;
    this.#wakeable = false;
    this.#lastMessageText = undefined;
    this.#errorReply = undefined;
    this.adoptOwnTurn();
  }

  /** Fold the message into the running turn, or start it as its own once that turn is gone. */
  #takeSteered(turnId: string): void {
    if (this.#steerSettled.has(turnId)) return;
    this.#steerSettled.add(turnId);
    this.#runAfter.delete(turnId);
    this.#earlyStart.delete(turnId);
    this.#sendNowInFlight.delete(turnId);
    // A fresh turn must not inherit the one that just ended, or its result text is swallowed.
    if (!this.turnActive) {
      this.#lastMessageText = undefined;
      this.#errorReply = undefined;
    }
    this.steerTaken(turnId);
  }

  /** The CLI will not run it. Drop it off the queue instead of sending it again. */
  #loseSteered(turnId: string, message: string): void {
    if (this.#steerSettled.has(turnId)) return;
    this.#steerSettled.add(turnId);
    this.#runAfter.delete(turnId);
    this.#earlyStart.delete(turnId);
    this.#sendNowInFlight.delete(turnId);
    if (!this.steerLost(turnId, message)) return;
    this.emit({ type: "notice", level: "warning", message });
  }

  /** A turn send_now stopped has ended; the message it made way for starts now. */
  #finishStoppedSteers(): void {
    for (const turnId of [...this.#runAfter]) this.#takeSteered(turnId);
  }

  /** The CLI let go of it: back on the queue to be sent again. A late send_now answer must not adopt it. */
  #returnSteered(uuid: string, turnId: string): void {
    // One the user took back is theirs again, also when a Stop asked for it too.
    if (this.#withdrawn.has(turnId)) return this.#finishWithdrawal(uuid, turnId);
    if (!this.#steers.delete(uuid) || this.#steerSettled.has(turnId)) return;
    this.#steerSettled.add(turnId);
    this.#runAfter.delete(turnId);
    this.#earlyStart.delete(turnId);
    this.#sendNowInFlight.delete(turnId);
    this.steerDropped(turnId);
  }

  protected override recallSteer(turnId: string): void {
    const uuid = [...this.#steers].find(([, steered]) => steered === turnId)?.[0];
    if (uuid === undefined) return;
    void this.sendControlRequest({ subtype: "cancel_async_message", message_uuid: uuid }).then(
      (response) => {
        if (isRecord(response) && response["cancelled"] === true) this.#returnSteered(uuid, turnId);
      },
      // A CLI that can't be asked runs the message as its next turn.
      () => undefined,
    );
  }

  protected async interruptNative(): Promise<void> {
    const response = await this.sendControlRequest({ subtype: "interrupt" });
    // interrupt_receipt_v1: queued async messages named here keep running.
    // A steered one does too, as the next turn, which is what steering it means.
    const stillQueued = (isRecord(response) ? arrayValue(response["still_queued"]) : []).filter(
      (uuid) => typeof uuid !== "string" || !this.#steers.has(uuid),
    );
    if (stillQueued.length > 0) {
      this.emit({
        type: "notice",
        level: "warning",
        message: `interrupt left ${stillQueued.length} queued message(s) running`,
        raw: response,
      });
    }
  }

  protected async closeNative(): Promise<void> {
    this.#closing = true;
    this.#workflows.stop();
    this.#rejectControls(new Error("Claude session closed"));
    if (!this.#child.stdin.destroyed) this.#child.stdin.end();
    // `killed` only means a signal was requested; it does not prove the child
    // or its descendants exited, so always run the process-tree backstop.
    try {
      await terminateProcessTree(this.#child);
    } finally {
      await this.#onCleanup?.();
    }
  }

  // ---- process plumbing ----------------------------------------------------

  #wireProcess(): void {
    this.#child.stdout.setEncoding("utf8");
    this.#child.stderr.setEncoding("utf8");
    this.#child.stdout.on("data", (chunk: string) => this.#consumeStdout(chunk));
    this.#child.stderr.on("data", (chunk: string) => {
      this.#stderrTail.append(chunk);
    });
    this.#child.on("error", (error) => {
      if (this.#closing) return;
      const message = `Failed to spawn Claude Code process: ${error.message}`;
      this.#rejectControls(new Error(message));
      this.handleBackendExit(message);
      void this.#onCleanup?.();
    });
    this.#child.on("exit", (code, signal) => {
      this.#workflows.stop();
      if (this.#closing || this.closed) return;
      const detail = signal
        ? `Claude Code process terminated by signal ${signal}`
        : code
          ? `Claude Code process exited with code ${code}`
          : undefined;
      const stderr = this.#stderrTail.toString().trim();
      const message = detail
        ? `${detail}${stderr ? `. stderr: ${stderr}` : ""}`
        : "Claude Code process exited";
      this.#rejectControls(new Error(message));
      this.handleBackendExit(detail ? message : undefined, { stderr });
      void this.#onCleanup?.();
    });
  }

  #consumeStdout(chunk: string): void {
    this.#stdoutSplitter.push(chunk, this.#consumeLine);
  }

  readonly #consumeLine = (raw: string): void => {
    const line = raw.trim();
    if (!line) return;
    try {
      this.translate(JSON.parse(line) as unknown);
    } catch {
      // Stray non-JSON output is normal on this transport; surface it, never throw.
      this.emit({ type: "unknown", nativeType: "non-json", raw: line });
    }
  };

  #rejectControls(error: Error): void {
    for (const pending of this.#pendingControls.values()) pending.reject(error);
    this.#pendingControls.clear();
  }

  #write(message: unknown): void {
    if (!this.#writeIfOpen(message)) {
      throw new Error("Cannot write to terminated Claude Code process");
    }
  }

  /** Returns false instead of throwing when stdin is already gone. */
  #writeIfOpen(message: unknown): boolean {
    if (this.#child.stdin.destroyed || !this.#child.stdin.writable) return false;
    this.#child.stdin.write(`${JSON.stringify(message)}\n`);
    return true;
  }

  // ---- message translation -------------------------------------------------

  /**
   * init lists each MCP server's state. One from the session's options that
   * failed would otherwise just leave the agent without its tools; the user's
   * own servers (and claude.ai connectors) are Claude Code's to report.
   */
  #reportMcpStatus(message: Record<string, unknown>): void {
    const servers = Array.isArray(message["mcp_servers"]) ? message["mcp_servers"] : [];
    for (const entry of servers) {
      if (entry === null || typeof entry !== "object") continue;
      const name = stringValue((entry as Record<string, unknown>)["name"]);
      const status = stringValue((entry as Record<string, unknown>)["status"]);
      if (name === undefined || (status !== "failed" && status !== "needs-auth" && status !== "connected")) continue;
      if (!this.options.mcpServers?.some((server) => server.name === name)) continue;
      if (this.#reportedMcp.get(name) === status) continue;
      this.#reportedMcp.set(name, status);
      if (status === "connected") {
        this.emit({ type: "mcp.connected", server: name, raw: message });
        continue;
      }
      this.emit({
        type: "notice",
        level: "warning",
        message: status === "needs-auth"
          ? `MCP server "${name}" needs you to sign in`
          : `MCP server "${name}" failed to start`,
        mcp: { server: name, problem: status === "needs-auth" ? "sign-in" : "failed" },
        raw: message,
      });
    }
  }

  /** A steered message's progress through the CLI's queue; false when it isn't one of ours. */
  #translateLifecycle(message: Record<string, unknown>): boolean {
    const uuid = stringValue(message["command_uuid"]);
    const turnId = uuid !== undefined ? this.#steers.get(uuid) : undefined;
    if (uuid === undefined || turnId === undefined) return false;
    switch (stringValue(message["state"])) {
      case "queued":
        this.#sawQueued.add(uuid);
        // The first send_now raced the enqueue and found nothing; ask once more.
        if (this.#retrySendNow.delete(uuid)) void this.#askSendNow(uuid, turnId, true);
        break;
      case "started":
        // While send_now is unanswered, or the turn it stopped is still open, this
        // is not yet a fold: that turn's result has to land first.
        if (this.#sendNowInFlight.has(turnId) || (this.#runAfter.has(turnId) && this.turnActive)) {
          this.#earlyStart.add(turnId);
          break;
        }
        this.#takeSteered(turnId);
        break;
      case "cancelled":
        this.#returnSteered(uuid, turnId);
        break;
      case "completed":
        this.#steers.delete(uuid);
        // A fold reports completed before the turn's result, and may skip `started`.
        // One that send_now stopped the turn for is still waiting on that result.
        if (this.#steerSettled.has(turnId) || this.#runAfter.has(turnId) || this.#sendNowInFlight.has(turnId)) break;
        if (this.turnActive) this.#takeSteered(turnId);
        else this.#loseSteered(turnId, "Claude finished the steered message before Klein could follow it");
        break;
      case "refused":
        this.#steers.delete(uuid);
        this.#loseSteered(turnId, "Claude declined the steered message");
        break;
      case "discarded":
        this.#steers.delete(uuid);
        this.#loseSteered(turnId, "Claude dropped the steered message before running it");
        break;
      default:
        break;
    }
    return true;
  }

  #translateSystem(message: Record<string, unknown>): void {
    const subtype = stringValue(message["subtype"]);
    switch (subtype) {
      case "init": {
        const capabilities = arrayValue(message["capabilities"]);
        if (capabilities.includes("msg_lifecycle_v1")) this.#lifecycle = true;
        if (capabilities.includes("interrupt_send_now_v1")) this.#sendNow = true;
        // An older CLI can only be stopped for a steered prompt.
        const steering = this.#lifecycle ? undefined : "emulated";
        if (steering !== undefined) this.capabilities.steering = steering;
        this.#initArrived();
        const nativeSessionId = stringValue(message["session_id"]);
        const model = stringValue(message["model"]);
        const mode = fromClaudePermissionMode(stringValue(message["permissionMode"]));
        this.#model = model;
        this.emit({
          type: "session.started",
          ...(nativeSessionId ? { nativeSessionId } : {}),
          ...(model ? { model } : {}),
          ...(mode ? { mode } : {}),
          ...(steering ? { steering } : {}),
          raw: message,
        });
        this.#reportMcpStatus(message);
        return;
      }
      case "status": {
        // The CLI changes mode on its own too, e.g. leaving plan mode after ExitPlanMode.
        const mode = fromClaudePermissionMode(stringValue(message["permissionMode"]));
        if (mode) {
          this.permissionMode = mode;
          this.emit({ type: "mode.changed", mode, raw: message });
        } else {
          this.emit({ type: "unknown", nativeType: "system/status", raw: message });
        }
        return;
      }
      case "task_started":
        this.#translateTaskStarted(message);
        return;
      case "task_progress":
        this.#translateTaskProgress(message);
        return;
      case "task_notification":
        if (!this.turnActive) this.#wakeable = true;
        this.#translateTaskNotification(message);
        return;
      case "api_retry":
        this.#translateApiRetry(message);
        return;
      case "model_fallback":
      case "model_refusal_fallback":
      case "model_refusal_no_fallback":
        this.#translateFallback(subtype, message);
        return;
      case "permission_denied": {
        // An auto-denial (deny rule, mode, or classifier) never reaches can_use_tool.
        const toolId = stringValue(message["tool_use_id"]);
        if (toolId) {
          const reason = stringValue(message["message"]);
          if (reason) {
            this.#deniedTools.add(toolId);
            this.emit({ type: "tool.output", toolId, chunk: reason, raw: message });
          }
          this.emit({
            type: "tool.completed",
            toolId,
            outcome: "error",
            result: message["message"],
            raw: message,
          });
        } else {
          this.emit({ type: "unknown", nativeType: "system/permission_denied", raw: message });
        }
        return;
      }
      default:
        this.emit({
          type: "unknown",
          nativeType: subtype ? `system/${subtype}` : "system",
          raw: message,
        });
    }
  }

  #translateAssistant(message: Record<string, unknown>, parent?: string): void {
    const scope = parent !== undefined ? { subagentId: parent } : {};
    const apiMessage = isRecord(message["message"]) ? message["message"] : {};
    const texts: string[] = [];
    const thoughts: string[] = [];
    let emitted = false;
    for (const value of arrayValue(apiMessage["content"])) {
      if (!isRecord(value)) continue;
      switch (stringValue(value["type"])) {
        case "text": {
          const text = stringValue(value["text"]);
          if (text !== undefined) texts.push(text);
          break;
        }
        case "thinking": {
          const thinking = stringValue(value["thinking"]);
          if (thinking !== undefined) thoughts.push(thinking);
          break;
        }
        case "tool_use":
          emitted = this.#translateToolUse(value, message, parent) || emitted;
          break;
        default:
          break;
      }
    }
    if (thoughts.length > 0) {
      this.emit({ type: "reasoning.completed", text: thoughts.join(""), raw: message, ...scope });
      emitted = true;
    }
    // Each API call's usage is the whole prompt it was sent, so it measures
    // how full the context is right now. The result message only carries
    // totals summed over the turn's calls, which overstate it.
    const contextUsed = parent === undefined ? contextTokens(apiMessage["usage"]) : undefined;
    if (contextUsed !== undefined && contextUsed !== this.#contextUsed) {
      this.#contextUsed = contextUsed;
      this.emit({ type: "usage.updated", usage: { contextUsed }, raw: message });
      emitted = true;
    }
    if (texts.length > 0) {
      const text = texts.join("");
      if (parent === undefined) this.#lastMessageText = text;
      const code = parent === undefined ? stringValue(message["error"]) : undefined;
      if (code !== undefined) {
        this.#errorReply = { text, code };
      } else {
        this.#flushErrorReply(message);
        this.emit({ type: "message.completed", text, raw: message, ...scope });
        emitted = true;
      }
    }
    if (!emitted) this.emit({ type: "unknown", nativeType: "assistant", raw: message, ...scope });
  }

  /** An error reply the turn recovered from is still worth seeing, as a warning. */
  #flushErrorReply(raw: Record<string, unknown>): void {
    const reply = this.#errorReply;
    if (reply === undefined) return;
    this.#errorReply = undefined;
    this.emit({ type: "notice", level: "warning", message: reply.text, raw });
  }

  #translateToolUse(
    block: Record<string, unknown>,
    message: Record<string, unknown>,
    parent?: string,
  ): boolean {
    const scope = parent !== undefined ? { subagentId: parent } : {};
    const id = stringValue(block["id"]);
    const name = stringValue(block["name"]);
    if (!id || !name) return false;
    const input = isRecord(block["input"]) ? block["input"] : {};
    this.#tools.set(id, { name, input });
    this.emit({
      type: "tool.started",
      tool: { id, name, kind: classifyTool(name), input },
      raw: message,
      ...scope,
    });

    // Edits are only proposals until the tool result confirms they ran —
    // a denied or failed Edit/Write must not appear as an applied change.
    const changes = fileChangesForTool(name, input, this.options.cwd, (path) => this.readCurrent(path));
    if (changes.length > 0) this.#pendingFileChanges.set(id, changes);

    switch (name) {
      case "TodoWrite": {
        // A subagent's todo list is its own; it must not clobber the session's.
        if (parent !== undefined) break;
        const todos = todosFromArray(input["todos"]);
        if (Array.isArray(input["todos"])) {
          this.emit({ type: "checklist.updated", items: todos, source: "todo", raw: message });
        }
        break;
      }
      case "TaskCreate":
        if (parent === undefined) this.#applyTaskCreate(id, input, message);
        break;
      case "TaskUpdate":
        if (parent === undefined) this.#applyTaskUpdate(input, message);
        break;
      case "ExitPlanMode":
        if (parent === undefined) this.#emitPlan(input["plan"] ?? input["content"], message);
        break;
      case "Task":
      case "Agent":
        this.#startSubagent(id, subagentInfoFrom(input), message, parent);
        break;
      default:
        break;
    }
    return true;
  }

  #translateUser(message: Record<string, unknown>, parent?: string): void {
    const scope = parent !== undefined ? { subagentId: parent } : {};
    const apiMessage = isRecord(message["message"]) ? message["message"] : {};
    let emitted = false;
    for (const value of arrayValue(apiMessage["content"])) {
      if (!isRecord(value) || value["type"] !== "tool_result") continue;
      const toolId = stringValue(value["tool_use_id"]);
      if (!toolId) continue;
      // tool_use_result carries the tool's structured output; content only the model-facing text.
      const structuredResult = message["tool_use_result"];
      const result = structuredResult ?? value["content"];
      const isError = value["is_error"] === true;
      // Claude streams no output while a tool runs; the result is all of it.
      // An auto-denial already gave its reason as the output.
      const denied = this.#deniedTools.delete(toolId);
      const output = denied ? undefined : toolOutputText(value["content"], structuredResult);
      if (output !== undefined) this.emit({ type: "tool.output", toolId, chunk: output, raw: message, ...scope });
      this.emit({
        type: "tool.completed",
        toolId,
        outcome: isError ? "error" : "success",
        ...(result !== undefined ? { result } : {}),
        raw: message,
        ...scope,
      });
      emitted = true;

      const pendingChanges = this.#pendingFileChanges.get(toolId);
      this.#pendingFileChanges.delete(toolId);
      if (pendingChanges && !isError) {
        this.emit({ type: "file.changed", changes: appliedChanges(pendingChanges, structuredResult), raw: message, ...scope });
      }

      const tool = this.#tools.get(toolId);
      if (tool && parent === undefined) this.#applyToolResult(toolId, tool, structuredResult, message);
      const subagent = this.#subagents.get(toolId);
      // A background agent's result only says it launched, as does a
      // background shell's; each reports back later in a task_notification,
      // which completes the card.
      const launched =
        (isRecord(structuredResult) && structuredResult["status"] === "async_launched") || subagent?.kind === "shell";
      if (subagent && launched && !isError) {
        const taskId = isRecord(structuredResult) ? stringValue(structuredResult["agentId"]) : undefined;
        if (taskId) this.#subagentToolByTaskId.set(taskId, toolId);
        const transcripts = isRecord(structuredResult) ? stringValue(structuredResult["transcriptDir"]) : undefined;
        if (transcripts !== undefined) this.#workflows.transcripts(toolId, transcripts);
        if (!subagent.background) {
          const background = { ...subagent, background: true };
          this.#subagents.set(toolId, background);
          this.emit({ type: "subagent.started", subagent: background, raw: message, ...scope });
        }
      } else if (subagent) {
        const summary = toolResultText(value["content"]);
        this.emit({
          type: "subagent.completed",
          subagent,
          outcome: isError ? "error" : "success",
          ...(summary !== undefined ? { summary } : {}),
          raw: message,
          ...scope,
        });
        this.#subagents.delete(toolId);
      }
    }
    if (!emitted) this.emit({ type: "unknown", nativeType: "user", raw: message, ...scope });
  }

  #translateStreamEvent(message: Record<string, unknown>, parent?: string): void {
    const event = message["event"];
    if (isRecord(event)) {
      if (event["type"] === "content_block_delta") {
        const delta = event["delta"];
        if (isRecord(delta)) {
          if (delta["type"] === "text_delta" && typeof delta["text"] === "string") {
            if (parent !== undefined) {
              this.emit({ type: "message.delta", text: delta["text"], raw: message, subagentId: parent });
            } else {
              this.emit({ type: "message.delta", text: delta["text"], raw: message });
            }
            return;
          }
          if (delta["type"] === "thinking_delta" && typeof delta["thinking"] === "string") {
            if (parent !== undefined) {
              this.emit({ type: "reasoning.delta", text: delta["thinking"], raw: message, subagentId: parent });
            } else {
              this.emit({ type: "reasoning.delta", text: delta["thinking"], raw: message });
            }
            return;
          }
        }
      }
      const eventType = stringValue(event["type"]) ?? "unknown";
      this.emit(
        parent !== undefined
          ? { type: "unknown", nativeType: `stream_event/${eventType}`, raw: message, subagentId: parent }
          : { type: "unknown", nativeType: `stream_event/${eventType}`, raw: message },
      );
      return;
    }
    this.emit(
      parent !== undefined
        ? { type: "unknown", nativeType: "stream_event/unknown", raw: message, subagentId: parent }
        : { type: "unknown", nativeType: "stream_event/unknown", raw: message },
    );
  }

  #translateResult(message: Record<string, unknown>): void {
    const usage = {
      ...usageFromResult(message, this.#model),
      ...(this.#contextUsed !== undefined ? { contextUsed: this.#contextUsed } : {}),
    };
    if (Object.keys(usage).length > 0) this.emit({ type: "usage.updated", usage, raw: message });

    // `result` is the turn's authoritative final text; re-emit it only when the
    // assistant stream ended on something else (subagent output, a bare tool call).
    const finalText = stringValue(message["result"]);
    if (finalText !== undefined && finalText !== this.#lastMessageText) {
      this.#lastMessageText = finalText;
      this.emit({ type: "message.completed", text: finalText, raw: message });
    }

    const stopReason = stopReasonForResult(message);
    if (stopReason === "error") {
      // The reply's code (authentication_failed, billing_error, …) says more than the result's subtype.
      const code = this.#errorReply?.code ?? stringValue(message["subtype"]);
      this.#errorReply = undefined;
      this.failTurn(errorTextForResult(message), code);
      this.#finishStoppedSteers();
      return;
    }
    this.#flushErrorReply(message);
    const limit = stopReason === "limit" ? limitDetail(message) : undefined;
    this.completeTurn({
      stopReason,
      ...(limit !== undefined ? { stopDetail: limit.detail } : {}),
      ...(limit?.continuable === true ? { stopContinuable: true } : {}),
      raw: message,
    });
    this.#finishStoppedSteers();
  }

  #translateControlRequest(message: Record<string, unknown>): void {
    const request = isRecord(message["request"]) ? message["request"] : {};
    const subtype = stringValue(request["subtype"]);
    const requestId = stringValue(message["request_id"]);
    const toolName = stringValue(request["tool_name"]);
    if (subtype === "can_use_tool" && requestId && toolName) {
      this.emit({
        type: "permission.requested",
        request: this.#permissionRequest(requestId, toolName, request, message),
        raw: message,
      });
      return;
    }
    // Inbound requests have no timeout: the CLI blocks until answered, so refuse
    // anything this adapter cannot serve rather than stalling the session.
    if (requestId) {
      this.#writeIfOpen({
        type: "control_response",
        response: {
          subtype: "error",
          request_id: requestId,
          error: `klein-kit cannot serve control request "${subtype ?? "unknown"}"`,
        },
      });
    }
    this.emit({
      type: "unknown",
      nativeType: `control_request/${subtype ?? "unknown"}`,
      raw: message,
    });
  }

  #permissionRequest(
    requestId: string,
    toolName: string,
    request: Record<string, unknown>,
    message: Record<string, unknown>,
  ): PermissionRequest {
    const input = isRecord(request["input"]) ? request["input"] : {};
    const questions = toolName === "AskUserQuestion" ? askedQuestions(input) : [];
    const kind = questions.length > 0 ? "question" : permissionKind(toolName);
    const changes = kind === "file_edit" ? fileChangesForTool(toolName, input, this.options.cwd, (path) => this.readCurrent(path)) : [];
    // The bridge's own prompt sentence beats anything reconstructed from name+input.
    const title = stringValue(request["title"] ?? request["display_name"] ?? request["displayName"])
      ?? (kind === "question"
        ? questions.length === 1 ? "Claude has a question" : "Claude has some questions"
        : toolName === "ExitPlanMode"
          ? "Ready to leave plan mode?"
          : `${toolName} requires permission`);
    const command = toolName === "Bash" ? stringValue(input["command"]) : undefined;
    const detail = command === undefined && changes.length === 0 && kind !== "question"
      ? permissionDetail(toolName, request, input)
      : undefined;
    const cwd = stringValue(request["cwd"]) ?? this.options.cwd;
    return {
      id: requestId,
      kind,
      title,
      ...(command !== undefined ? { command } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(changes.length > 0 ? { changes } : {}),
      ...(detail !== undefined ? { detail } : {}),
      ...(questions.length > 0 ? { questions } : {}),
      // Leaving plan mode is the user's call in every mode, read-only included.
      ...(request["requires_user_interaction"] === true || toolName === "ExitPlanMode"
        ? { requiresUserInteraction: true }
        : {}),
      raw: message,
    };
  }

  #translateControlResponse(message: Record<string, unknown>): void {
    const response = isRecord(message["response"]) ? message["response"] : {};
    const requestId = stringValue(response["request_id"] ?? message["request_id"]);
    const pending = requestId ? this.#pendingControls.get(requestId) : undefined;
    if (requestId && pending) {
      this.#pendingControls.delete(requestId);
      if (response["subtype"] === "error") {
        pending.reject(
          new Error(
            stringValue(response["error"] ?? response["message"])
              ?? "Claude control request failed",
          ),
        );
      } else {
        pending.resolve(response["response"]);
      }
    }
    this.emit({ type: "unknown", nativeType: "control_response", raw: message });
  }

  /**
   * Each event reports one usage window: it fills the usage meter, and a
   * change of status (nearing the limit, hitting it) is said once, in words.
   */
  #translateRateLimit(message: Record<string, unknown>): void {
    const info = isRecord(message["rate_limit_info"]) ? message["rate_limit_info"] : message;
    const status = stringValue(info["status"]);
    const type = stringValue(info["rateLimitType"]);
    const windows = isRecord(info["unifiedWindows"]) ? info["unifiedWindows"] : {};
    const reported: [string, Record<string, unknown>][] = Object.entries(windows)
      .flatMap(([name, value]) => (isRecord(value) ? [[name, value] as [string, Record<string, unknown>]] : []));
    if (type !== undefined && !(type in windows)) reported.push([type, info]);
    for (const [name, window] of reported) {
      const utilization = numberValue(window["utilization"]);
      const resetsAt = numberValue(window["resetsAt"]);
      const windowMinutes = RATE_LIMIT_WINDOWS[name];
      const merged: RateLimit = { ...this.#rateLimits.get(name), name };
      if (utilization !== undefined) merged.usedPercent = utilization * 100;
      if (windowMinutes !== undefined) merged.windowMinutes = windowMinutes;
      if (resetsAt !== undefined) merged.resetsAt = resetsAt;
      this.#rateLimits.set(name, merged);
    }
    if (reported.length > 0) {
      this.emit({ type: "limits.updated", limits: [...this.#rateLimits.values()], raw: message });
    }

    const previous = this.#rateLimitStatus;
    this.#rateLimitStatus = status;
    if (status === previous || (status !== "allowed_warning" && status !== "rejected")) {
      if (reported.length === 0) this.emit({ type: "unknown", nativeType: "rate_limit_event", raw: message });
      return;
    }
    const limit = type !== undefined ? this.#rateLimits.get(type) : undefined;
    const name = RATE_LIMIT_NAMES[type ?? ""] ?? "usage limit";
    const resets = resetsIn(numberValue(info["resetsAt"]) ?? limit?.resetsAt);
    this.emit({
      type: "notice",
      level: status === "rejected" ? "error" : "warning",
      message: status === "rejected"
        ? `Claude's ${name} is used up${resets ? `; it resets in ${resets}` : ""}.`
        : `${limit?.usedPercent !== undefined ? `${Math.floor(limit.usedPercent)}% of` : "Nearing"} Claude's ${name}`
          + `${limit?.usedPercent !== undefined ? " used" : ""}${resets ? `; it resets in ${resets}` : ""}.`,
      raw: message,
    });
  }

  /** The CLI backing off from an API error; without a word the turn just looks stuck. */
  #translateApiRetry(message: Record<string, unknown>): void {
    const attempt = numberValue(message["attempt"]);
    const max = numberValue(message["max_retries"]);
    const delay = numberValue(message["retry_delay_ms"]);
    const status = numberValue(message["error_status"]);
    const reason = message["error"] === "overloaded"
      ? "is overloaded"
      : message["error"] === "rate_limit"
        ? "is rate limiting requests"
        : isRecord(message["no_response"])
          ? "isn't responding"
          : "returned an error";
    this.emit({
      type: "notice",
      level: "warning",
      message: `Claude's API ${reason}${status !== undefined ? ` (${status})` : ""}; retrying`
        + `${delay !== undefined && delay >= 1_000 ? ` in ${Math.round(delay / 1_000)}s` : ""}`
        + `${attempt !== undefined ? ` (attempt ${attempt}${max !== undefined ? ` of ${max}` : ""})` : ""}`,
      key: "claude-retry",
      raw: message,
    });
  }

  /**
   * The CLI answered on another model than the one picked: a refusal retried
   * on the fallback (which, session-wide, becomes the chat's model), a refusal
   * with no retry, or a failing model swapped out for this turn only.
   */
  #translateFallback(subtype: string, message: Record<string, unknown>): void {
    const original = stringValue(message["original_model"]) ?? "The model";
    const fallback = stringValue(message["fallback_model"]) ?? "a fallback model";
    // Only model_fallback and the no-fallback refusal carry display text; a
    // refusal's own explanation, when the API gave one, says the most.
    const content = stringValue(message["content"]) || undefined;
    const explanation = stringValue(message["api_refusal_explanation"]) || undefined;
    let text: string;
    if (subtype === "model_fallback") {
      text = content ?? `${original} failed; ${fallback} answered instead`;
    } else if (subtype === "model_refusal_no_fallback") {
      text = explanation ?? content ?? `${original} declined to answer`;
    } else {
      text = explanation
        ?? (message["direction"] === "revert"
          ? `Back on ${original}`
          : `${original} declined; ${fallback} answered instead`);
    }
    this.emit({ type: "notice", level: "warning", message: text, raw: message });
    if (subtype !== "model_refusal_fallback" || message["scope"] === "local") return;
    const model = message["direction"] === "revert" ? original : fallback;
    if (model === undefined || model === this.#model) return;
    this.#model = model;
    this.emit({ type: "model.changed", model, raw: message });
  }

  #translateAuthStatus(message: Record<string, unknown>): void {
    const error = stringValue(message["error"]);
    const output = arrayValue(message["output"]).filter(
      (value): value is string => typeof value === "string",
    );
    this.emit({
      type: "notice",
      level: error ? "error" : "info",
      message: error ?? (output.join("\n") || "Claude authentication status changed"),
      raw: message,
    });
  }

  // ---- subagents -----------------------------------------------------------

  #startSubagent(
    id: string,
    info: SubagentDetails,
    raw: Record<string, unknown>,
    parent?: string,
  ): void {
    const subagent: SubagentInfo = this.#subagents.get(id) ?? { id, native: true, ...info };
    this.#subagents.set(id, subagent);
    this.emit({
      type: "subagent.started",
      subagent,
      raw,
      ...(parent !== undefined ? { subagentId: parent } : {}),
    });
  }

  #translateTaskStarted(message: Record<string, unknown>): void {
    const toolId = stringValue(message["tool_use_id"]);
    const taskId = stringValue(message["task_id"]);
    if (toolId && taskId) this.#subagentToolByTaskId.set(taskId, toolId);
    const id = toolId ?? taskId;
    if (!id) {
      this.emit({ type: "unknown", nativeType: "system/task_started", raw: message });
      return;
    }
    this.#startSubagent(id, subagentInfoFrom(message), message);
    if (this.#subagents.get(id)?.kind === "workflow") this.#workflows.start(id);
  }

  /** How far a background task is. Only a workflow's says more than that it is still running. */
  #translateTaskProgress(message: Record<string, unknown>): void {
    const taskId = stringValue(message["task_id"]);
    const id = stringValue(message["tool_use_id"]) ?? (taskId ? this.#subagentToolByTaskId.get(taskId) : undefined);
    const subagent = id !== undefined ? this.#subagents.get(id) : undefined;
    if (subagent?.kind !== "workflow") {
      this.emit({ type: "unknown", nativeType: "system/task_progress", raw: message });
      return;
    }
    this.#subagents.set(subagent.id, this.#workflows.progress(subagent, message));
  }

  #translateTaskNotification(message: Record<string, unknown>): void {
    const taskId = stringValue(message["task_id"]);
    const toolId = stringValue(message["tool_use_id"])
      ?? (taskId ? this.#subagentToolByTaskId.get(taskId) : undefined);
    if (!toolId) {
      this.emit({ type: "unknown", nativeType: "system/task_notification", raw: message });
      return;
    }
    // A notification for a subagent whose tool result already completed it
    // (a foreground agent) has nothing left to say.
    const subagent = this.#subagents.get(toolId);
    if (!subagent) {
      if (taskId) this.#subagentToolByTaskId.delete(taskId);
      this.emit({ type: "unknown", nativeType: "system/task_notification", raw: message });
      return;
    }
    const status = stringValue(message["status"]);
    const summary = stringValue(message["summary"]);
    const outcome = status === "stopped" ? "canceled" : status === "failed" ? "error" : "success";
    if (subagent.kind === "workflow") this.#workflows.finish(subagent, message, outcome);
    this.emit({
      type: "subagent.completed",
      subagent,
      outcome,
      ...(summary !== undefined ? { summary } : {}),
      raw: message,
    });
    this.#subagents.delete(toolId);
    if (taskId) this.#subagentToolByTaskId.delete(taskId);
  }

  // ---- tasks, todos, plans -------------------------------------------------

  /**
   * SDK sessions drive todos through the Task tools (TodoWrite is deprecated),
   * which are incremental: a task map keyed by id is folded into each snapshot.
   */
  #applyTaskCreate(
    toolId: string,
    input: Record<string, unknown>,
    raw: Record<string, unknown>,
  ): void {
    const text = stringValue(input["subject"] ?? input["description"]);
    if (!text) return;
    // Keyed by tool id until TaskCreate's result reveals the real task id.
    this.#tasks.set(toolId, { id: toolId, text, status: "pending" });
    this.#emitTasks(raw);
  }

  #applyTaskUpdate(input: Record<string, unknown>, raw: Record<string, unknown>): void {
    const taskId = stringValue(input["taskId"] ?? input["task_id"]);
    if (!taskId) return;
    const prior = this.#tasks.get(taskId);
    if (input["status"] === "deleted") {
      this.#tasks.delete(taskId);
    } else {
      this.#tasks.set(taskId, {
        id: taskId,
        text: stringValue(input["subject"] ?? input["description"]) ?? prior?.text ?? taskId,
        status: normalizeStatus(input["status"]) ?? prior?.status ?? "pending",
      });
    }
    this.#emitTasks(raw);
  }

  #applyToolResult(
    toolId: string,
    tool: ToolRecord,
    result: unknown,
    raw: Record<string, unknown>,
  ): void {
    if (!isRecord(result)) return;
    switch (tool.name) {
      case "TodoWrite": {
        const todos = todosFromArray(result["newTodos"] ?? result["todos"]);
        if (todos.length > 0) {
          this.emit({ type: "checklist.updated", items: todos, source: "todo", raw });
        }
        return;
      }
      case "TaskCreate": {
        const task = isRecord(result["task"]) ? result["task"] : undefined;
        const taskId = task ? stringValue(task["id"]) : undefined;
        if (!task || !taskId) return;
        const optimistic = this.#tasks.get(toolId);
        this.#tasks.delete(toolId);
        this.#tasks.set(taskId, {
          id: taskId,
          text: stringValue(task["subject"]) ?? optimistic?.text ?? taskId,
          status: optimistic?.status ?? "pending",
        });
        this.#emitTasks(raw);
        return;
      }
      case "TaskGet": {
        const task = isRecord(result["task"]) ? result["task"] : undefined;
        if (task) this.#upsertTask(task, raw);
        return;
      }
      case "TaskList": {
        // A full snapshot: reconcile rather than merge.
        this.#tasks.clear();
        for (const value of arrayValue(result["tasks"])) {
          if (isRecord(value)) this.#upsertTask(value, undefined);
        }
        this.#emitTasks(raw);
        return;
      }
      case "ExitPlanMode":
        this.#emitPlan(result["plan"], raw);
        return;
      default:
        return;
    }
  }

  #upsertTask(task: Record<string, unknown>, raw: Record<string, unknown> | undefined): void {
    const id = stringValue(task["id"]);
    const text = stringValue(task["subject"]);
    const status = normalizeStatus(task["status"]);
    if (!id || !text || !status) return;
    this.#tasks.set(id, { id, text, status });
    if (raw) this.#emitTasks(raw);
  }

  #emitTasks(raw: Record<string, unknown>): void {
    this.emit({
      type: "checklist.updated",
      items: [...this.#tasks.values()],
      source: "todo",
      raw,
    });
  }

  #emitPlan(value: unknown, raw: Record<string, unknown>): void {
    const plan = planFromUnknown(value);
    if (plan.length > 0) {
      this.emit({ type: "checklist.updated", items: plan, source: "plan", raw });
    }
  }
}

// ---- pure translation helpers ----------------------------------------------

function classifyTool(name: string): ToolKind {
  if (name === "Bash" || name === "BashOutput" || name === "KillShell") return "shell";
  if (name === "Read" || name === "NotebookRead") return "file_read";
  if (name === "Edit" || name === "MultiEdit" || name === "Write" || name === "NotebookEdit") return "file_edit";
  if (name === "Grep" || name === "Glob") return "search";
  if (name === "WebFetch" || name === "WebSearch") return "web";
  if (name.startsWith("mcp__")) return "mcp";
  // Renamed from Task in Claude Code 2.1.63; both names still appear in the stream.
  if (name === "Task" || name === "Agent") return "task";
  return "other";
}

function permissionKind(name: string): PermissionKind {
  const kind = classifyTool(name);
  if (kind === "web") return "network";
  if (kind === "shell" || kind === "file_edit" || kind === "file_read" || kind === "mcp") return kind;
  return "other";
}

/** Past this, an overwritten file's old content isn't read to show what Write replaces. */
const WRITE_DIFF_LIMIT = 256 * 1024;

/**
 * What an edit tool proposes, as a unified diff: Edit and MultiEdit replace
 * old_string with new_string (positions unknown, so each hunk claims line 1),
 * Write puts down its whole content, as a new file when none is there yet.
 * A Write over an existing file shows the old content going too; one too big
 * or unreadable to compare gets no diff, rather than one that reads like an
 * append.
 */
function fileChangesForTool(
  name: string,
  input: Record<string, unknown>,
  cwd: string | undefined,
  read: (path: string) => string | null | undefined,
): FileChange[] {
  if (name !== "Edit" && name !== "MultiEdit" && name !== "Write") return [];
  const path = stringValue(input["file_path"] ?? input["path"]);
  if (!path) return [];
  if (name === "Write") {
    const content = typeof input["content"] === "string" ? input["content"] : undefined;
    const current = read(resolve(cwd ?? process.cwd(), path));
    const created = current === null;
    const before = current ?? "";
    // Nothing on either side (an empty new file) is headers alone, with no empty hunk.
    const diff = content === undefined || current === undefined
      ? undefined
      : unifiedDiff(created ? "/dev/null" : path, path, before === content ? [] : [hunkLines(before, content)]);
    return [{ path, kind: created ? "create" : "modify", ...(diff !== undefined ? { diff } : {}) }];
  }
  const edits = name === "MultiEdit" ? arrayValue(input["edits"]).filter(isRecord) : [input];
  const hunks = edits.flatMap((edit) => {
    const before = edit["old_string"];
    const after = edit["new_string"];
    return typeof before === "string" && typeof after === "string" ? [hunkLines(before, after)] : [];
  });
  return [{ path, kind: "modify", ...(hunks.length > 0 ? { diff: unifiedDiff(path, path, hunks) } : {}) }];
}

/** A file's text; null when there is no file, undefined when it is too big or can't be read. */
function currentContent(path: string): string | null | undefined {
  try {
    const stats = statSync(path);
    if (!stats.isFile() || stats.size > WRITE_DIFF_LIMIT) return undefined;
    return readFileSync(path, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
  }
}

/** One hunk replacing `before` with `after`, every line prefixed; an empty side counts from line 0. */
function hunkLines(before: string, after: string): string[] {
  const lines = (text: string, sign: string) =>
    text === "" ? [] : text.replace(/\n$/, "").split("\n").map((line) => `${sign}${line}`);
  const removed = lines(before, "-");
  const added = lines(after, "+");
  const start = (count: number) => (count > 0 ? 1 : 0);
  return [`@@ -${start(removed.length)},${removed.length} +${start(added.length)},${added.length} @@`, ...removed, ...added];
}

function unifiedDiff(from: string, to: string, hunks: string[][]): string {
  return [`--- ${from}`, `+++ ${to}`, ...hunks.flat()].join("\n");
}

/**
 * Proposed changes as they landed: Write's structured result says whether it
 * created the file or replaced it, and an edit's structuredPatch carries the
 * real hunks, line numbers and all.
 */
function appliedChanges(changes: FileChange[], result: unknown): FileChange[] {
  if (!isRecord(result)) return changes;
  const kind = result["type"] === "create" ? "create" as const : result["type"] === "update" ? "modify" as const : undefined;
  const hunks = arrayValue(result["structuredPatch"]).filter(isRecord).flatMap((hunk) => {
    const lines = arrayValue(hunk["lines"]).filter((line): line is string => typeof line === "string");
    const numbers = [hunk["oldStart"], hunk["oldLines"], hunk["newStart"], hunk["newLines"]];
    if (!numbers.every((value) => typeof value === "number")) return [];
    const [oldStart, oldLines, newStart, newLines] = numbers as number[];
    return [[`@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`, ...lines]];
  });
  return changes.map((change) => ({
    ...change,
    ...(kind !== undefined ? { kind } : {}),
    // A new file's structuredPatch is empty: the diff built from its content stands.
    ...(hunks.length > 0 && changes.length === 1
      ? { diff: unifiedDiff(kind === "create" ? "/dev/null" : change.path, change.path, hunks) }
      : {}),
  }));
}

/** The model-facing text of a tool_result content payload. */
function toolResultText(content: unknown): string | undefined {
  if (typeof content === "string") return content || undefined;
  const texts = arrayValue(content)
    .map((block) => (isRecord(block) && block["type"] === "text" ? stringValue(block["text"]) : undefined))
    .filter((text): text is string => text !== undefined);
  return texts.length > 0 ? texts.join("\n") : undefined;
}

/**
 * A tool result as text for the timeline: the model-facing content (a string,
 * or text blocks with images marked), else the structured result — a shell's
 * stdout and stderr, or the payload as JSON. Errors read the same way.
 */
function toolOutputText(content: unknown, structured: unknown): string | undefined {
  if (typeof content === "string") {
    if (content !== "") return unwrapToolError(content);
  } else {
    const parts: string[] = [];
    for (const block of arrayValue(content)) {
      if (!isRecord(block)) continue;
      if (block["type"] === "image") parts.push("[image]");
      const text = block["type"] === "text" ? stringValue(block["text"]) : undefined;
      if (text) parts.push(text);
    }
    if (parts.length > 0) return unwrapToolError(parts.join("\n"));
  }
  if (typeof structured === "string") return structured || undefined;
  if (isRecord(structured)) {
    const streams = [stringValue(structured["stdout"]), stringValue(structured["stderr"])].filter(
      (text): text is string => text !== undefined && text !== "",
    );
    if (streams.length > 0) return streams.join("\n");
  }
  if (structured === undefined || structured === null) return undefined;
  return JSON.stringify(structured, null, 2);
}

/** A failed tool's message without the `<tool_use_error>` tags Claude wraps it in for the model. */
function unwrapToolError(text: string): string {
  return /^\s*<tool_use_error>([\s\S]*)<\/tool_use_error>\s*$/.exec(text)?.[1]?.trim() ?? text;
}

/**
 * Reads a subagent's name and task from either the Agent tool input or a task
 * event. A task event also starts background shells and workflows; those say
 * so, and a shell always outlives its turn.
 */
type SubagentDetails = Pick<SubagentInfo, "name" | "task" | "background" | "kind" | "workflow">;

function subagentInfoFrom(source: Record<string, unknown>): SubagentDetails {
  const taskType = stringValue(source["task_type"]);
  const kind = taskType === "local_bash" ? "shell" : taskType === "local_workflow" ? "workflow" : undefined;
  const name = stringValue(source["subagent_type"]) ?? (kind === "workflow" ? stringValue(source["workflow_name"]) : undefined);
  const task = stringValue(source["description"] ?? source["prompt"]);
  return {
    ...(name !== undefined ? { name } : {}),
    ...(task !== undefined ? { task } : {}),
    ...(source["run_in_background"] === true || kind === "shell" ? { background: true } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(kind === "workflow" ? { workflow: { type: "workflow" as const } } : {}),
  };
}

/** Claude's usage windows, by `rateLimitType`. */
const RATE_LIMIT_WINDOWS: Record<string, number> = {
  five_hour: 300,
  seven_day: 10_080,
  seven_day_opus: 10_080,
  seven_day_sonnet: 10_080,
  seven_day_overage_included: 10_080,
};

const RATE_LIMIT_NAMES: Record<string, string> = {
  five_hour: "5-hour limit",
  seven_day: "weekly limit",
  seven_day_opus: "weekly Opus limit",
  seven_day_sonnet: "weekly Sonnet limit",
  seven_day_overage_included: "weekly included-models limit",
  overage: "extra usage",
};

/** "2h", "35m" or "3 days" until a reset given in epoch seconds. */
function resetsIn(resetsAt: number | undefined): string | undefined {
  if (resetsAt === undefined) return undefined;
  const minutes = Math.round((resetsAt * 1_000 - Date.now()) / 60_000);
  if (!Number.isFinite(minutes) || minutes < 0) return undefined;
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.round(hours / 24)} days`;
}

const CONTEXT_FULL = "The context window is full. Compact the chat (/compact) or start a new one.";
const MAX_TURNS = { detail: "Claude stopped at its maximum number of turns.", continuable: true };
const BUDGET = { detail: "Claude stopped at the spending limit." };

/**
 * What each limit says, and whether going on can help: past the turn cap it
 * can, but a full context or a spent budget would stop the next turn too.
 */
const LIMIT_DETAILS: Record<string, { detail: string; continuable?: boolean }> = {
  prompt_too_long: { detail: CONTEXT_FULL },
  blocking_limit: { detail: CONTEXT_FULL },
  max_turns: MAX_TURNS,
  error_max_turns: MAX_TURNS,
  budget_exhausted: BUDGET,
  error_max_budget_usd: BUDGET,
  error_max_structured_output_retries: { detail: "Claude stopped after too many tries at a structured answer." },
};

/** Why a turn stopped on a limit, in words; the result names it in `terminal_reason` or `subtype`. */
function limitDetail(message: Record<string, unknown>): { detail: string; continuable?: boolean } {
  return LIMIT_DETAILS[stringValue(message["terminal_reason"]) ?? ""]
    ?? LIMIT_DETAILS[stringValue(message["subtype"]) ?? ""]
    ?? { detail: "Claude stopped at a limit." };
}

/**
 * The CLI's suggested rules, scoped to this session. It mostly suggests
 * `localSettings`, which would write .claude/settings.local.json and allow the
 * rule in every later chat and terminal session in the project.
 */
function permissionSuggestions(request: Record<string, unknown>): Record<string, unknown> {
  const suggestions = arrayValue(
    request["permission_suggestions"] ?? request["suggestions"],
  ).map((suggestion) => (isRecord(suggestion) ? { ...suggestion, destination: "session" } : suggestion));
  return suggestions.length > 0 ? { updatedPermissions: suggestions } : {};
}

/** AskUserQuestion's questions; answers are keyed by question text. */
function askedQuestions(input: Record<string, unknown>): PermissionQuestion[] {
  const questions: PermissionQuestion[] = [];
  for (const value of arrayValue(input["questions"])) {
    if (!isRecord(value)) continue;
    const question = stringValue(value["question"]);
    if (!question) continue;
    const header = stringValue(value["header"]);
    const options = arrayValue(value["options"]).flatMap((option) => {
      const label = isRecord(option) ? stringValue(option["label"]) : undefined;
      if (!label) return [];
      const description = isRecord(option) ? stringValue(option["description"]) : undefined;
      return [{ label, ...(description ? { description } : {}) }];
    });
    questions.push({
      id: question,
      question,
      ...(header ? { header } : {}),
      options,
      ...(value["multiSelect"] === true ? { multiSelect: true } : {}),
      // The CLI's own dialog always offers a typed answer besides the choices.
      allowOther: true,
    });
  }
  return questions;
}

/** Past this, tool arguments on an approval card are clamped. */
const DETAIL_LIMIT = 300;

/** The one argument that says what a tool is about to touch: a path, URL, query or skill. */
function permissionDetail(
  toolName: string,
  request: Record<string, unknown>,
  input: Record<string, unknown>,
): string | undefined {
  const blocked = stringValue(request["blocked_path"]);
  if (blocked) return blocked;
  for (const key of ["url", "query", "file_path", "path", "notebook_path", "skill", "pattern"]) {
    const value = stringValue(input[key]);
    if (value) return value;
  }
  if (toolName.startsWith("mcp__") && Object.keys(input).length > 0) {
    const json = JSON.stringify(input);
    return json.length > DETAIL_LIMIT ? `${json.slice(0, DETAIL_LIMIT - 1)}…` : json;
  }
  return stringValue(request["description"]) || undefined;
}

/** Prompt size of one API call: fresh input plus what was written to and read from the cache, plus the reply. */
function contextTokens(value: unknown): number | undefined {
  if (!isRecord(value)) return undefined;
  const parts = [
    value["input_tokens"],
    value["cache_creation_input_tokens"],
    value["cache_read_input_tokens"],
    value["output_tokens"],
  ].map(numberValue);
  if (parts.every((part) => part === undefined)) return undefined;
  return parts.reduce<number>((sum, part) => sum + (part ?? 0), 0);
}

function usageFromResult(message: Record<string, unknown>, model: string | undefined): Usage {
  const native = isRecord(message["usage"]) ? message["usage"] : {};
  const inputTokens = numberValue(native["input_tokens"] ?? native["inputTokens"]);
  const outputTokens = numberValue(native["output_tokens"] ?? native["outputTokens"]);
  const cachedInputTokens = numberValue(
    native["cache_read_input_tokens"] ?? native["cacheReadInputTokens"],
  );
  // total_cost_usd aggregates auxiliary models too; modelUsage is keyed by the raw model string.
  const costUSD = numberValue(message["total_cost_usd"]);
  const allUsage = isRecord(message["modelUsage"]) ? message["modelUsage"] : {};
  const modelUsage = model !== undefined ? allUsage[model] : undefined;
  // The key is the raw model string, which needn't match the id we were told
  // (aliases, `[1m]` suffixes); failing an exact match, the main model is the
  // one with the largest window — auxiliary ones are small.
  const contextWindow = isRecord(modelUsage)
    ? numberValue(modelUsage["contextWindow"])
    : Object.values(allUsage)
        .map((entry) => (isRecord(entry) ? numberValue(entry["contextWindow"]) : undefined))
        .reduce<number | undefined>(
          (max, value) => (value === undefined ? max : Math.max(max ?? 0, value)),
          undefined,
        );
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(costUSD !== undefined ? { costUSD } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  };
}

/** `terminal_reason` is more precise than `subtype`; prefer it where they disagree. */
function stopReasonForResult(message: Record<string, unknown>): StopReason {
  const subtype = stringValue(message["subtype"]);
  const terminalReason = stringValue(message["terminal_reason"]);
  if (terminalReason === "aborted_streaming" || terminalReason === "aborted_tools") {
    return "interrupted";
  }
  if (
    subtype === "error_max_turns" ||
    subtype === "error_max_budget_usd" ||
    subtype === "error_max_structured_output_retries" ||
    terminalReason === "max_turns" ||
    terminalReason === "budget_exhausted" ||
    terminalReason === "blocking_limit" ||
    terminalReason === "prompt_too_long"
  ) return "limit";
  if (subtype === "success" && message["is_error"] !== true) return "completed";
  return "error";
}

function errorTextForResult(message: Record<string, unknown>): string {
  const errors = arrayValue(message["errors"]).filter(
    (value): value is string => typeof value === "string",
  );
  if (errors.length > 0) return errors.join("; ");
  const result = stringValue(message["result"]);
  if (result) return result;
  const terminalReason = stringValue(message["terminal_reason"]);
  return terminalReason ? `Claude turn failed: ${terminalReason}` : "Claude turn failed";
}

function todosFromArray(value: unknown): ChecklistItem[] {
  const todos: ChecklistItem[] = [];
  for (const item of arrayValue(value)) {
    if (!isRecord(item)) continue;
    const text = stringValue(item["content"] ?? item["subject"] ?? item["text"]);
    const status = normalizeStatus(item["status"]);
    if (!text || !status) continue;
    const id = stringValue(item["id"]);
    todos.push({ ...(id ? { id } : {}), text, status });
  }
  return todos;
}

/** ExitPlanMode delivers markdown, but older/agent variants deliver step arrays. */
function planFromUnknown(value: unknown): ChecklistItem[] {
  if (Array.isArray(value)) {
    return value.flatMap((item) => {
      if (typeof item === "string") return [{ text: item, status: "pending" as const }];
      if (!isRecord(item)) return [];
      const text = stringValue(item["step"] ?? item["text"] ?? item["content"]);
      if (!text) return [];
      return [{ text, status: normalizeStatus(item["status"]) ?? "pending" }];
    });
  }
  if (typeof value !== "string" || !value.trim()) return [];
  const steps: ChecklistItem[] = [];
  for (const line of value.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:[-*]|\d+[.)])\s+(?:\[([ xX~])\]\s*)?(.+?)\s*$/);
    if (!match?.[2]) continue;
    const marker = match[1];
    steps.push({
      text: match[2],
      status: marker?.toLowerCase() === "x" ? "completed" : marker === "~" ? "in_progress" : "pending",
    });
  }
  return steps.length > 0 ? steps : [{ text: value.trim(), status: "pending" }];
}

function normalizeStatus(value: unknown): ChecklistItem["status"] | undefined {
  if (value === "pending" || value === "in_progress" || value === "completed") return value;
  return undefined;
}

function toClaudeContent(input: UserInput): Array<Record<string, unknown>> {
  if (typeof input === "string") return [{ type: "text", text: input }];
  return input.map((part) => {
    if (part.type === "text") return { type: "text", text: part.text };
    if (part.type === "file") return { type: "text", text: `File: ${part.path}` };
    return { type: "text", text: `Image: ${part.path}` };
  });
}

export function toClaudePermissionMode(mode: PermissionMode): string {
  switch (mode) {
    case "read-only": return "plan";
    case "ask": return "default";
    case "accept-edits": return "acceptEdits";
    case "full-auto": return "bypassPermissions";
  }
}

/** The CLI's mode name in Klein's terms; undefined for modes Klein has no name for (e.g. dontAsk). */
export function fromClaudePermissionMode(mode: string | undefined): PermissionMode | undefined {
  switch (mode) {
    case "plan": return "read-only";
    case "default": return "ask";
    case "acceptEdits": return "accept-edits";
    case "bypassPermissions": return "full-auto";
    default: return undefined;
  }
}

export function parseClaudeModels(value: unknown): ModelInfo[] {
  if (!isRecord(value) || !Array.isArray(value["models"])) {
    throw new ProtocolError("claude", "Claude initialize response did not include a model list");
  }
  return value["models"].map((entry, index): ModelInfo => {
    if (!isRecord(entry)) {
      throw new ProtocolError("claude", `Claude model at index ${index} is not an object`);
    }
    const id = stringValue(entry["value"] ?? entry["id"]);
    if (!id) {
      throw new ProtocolError("claude", `Claude model at index ${index} has no value`);
    }
    const efforts = arrayValue(entry["supportedEffortLevels"]).filter(
      (effort): effort is string => typeof effort === "string",
    );
    const description = stringValue(entry["description"]);
    const resolvedId = stringValue(entry["resolvedModel"]);
    return {
      id,
      displayName: stringValue(entry["displayName"] ?? entry["name"]) ?? id,
      ...(description !== undefined ? { description } : {}),
      ...(resolvedId !== undefined ? { resolvedId } : {}),
      ...(id === "default" ? { isDefault: true } : {}),
      ...(efforts.length > 0 ? { reasoningEfforts: efforts } : {}),
    };
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
