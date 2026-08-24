import { randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import { BaseSession } from "../../internal/base-session.js";
import { terminateProcessTree, type TerminableProcess } from "../../internal/process.js";
import { ProtocolError } from "../../errors.js";
import type { ChecklistItem, FileChange, SubagentInfo, ToolKind } from "../../types/events.js";
import type {
  PermissionKind,
  PermissionMode,
  PermissionRequest,
  PermissionResponse,
} from "../../types/permissions.js";
import type { ModelInfo, ProviderCapabilities } from "../../types/provider.js";
import type {
  SessionOptions,
  StopReason,
  TurnOptions,
  Usage,
  UserInput,
} from "../../types/session.js";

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
  readonly #pendingControls = new Map<string, PendingControl>();
  readonly #tools = new Map<string, ToolRecord>();
  readonly #pendingFileChanges = new Map<string, FileChange[]>();
  readonly #subagents = new Map<string, SubagentInfo>();
  /** task_started bridges the task id used by task events to the Agent tool_use id. */
  readonly #subagentToolByTaskId = new Map<string, string>();
  readonly #tasks = new Map<string, ChecklistItem>();
  readonly #ready: Promise<InitializationResult>;
  #stdoutBuffer = "";
  #stderrTail = "";
  #model: string | undefined;
  #lastMessageText: string | undefined;
  #closing = false;

  constructor(capabilities: ProviderCapabilities, options: SessionOptions, child: ClaudeProcess) {
    super("claude", capabilities, options);
    this.#child = child;
    this.#wireProcess();
    // The CLI expects this handshake before it accepts streaming input, but a CLI
    // that refuses it still streams — a failed handshake must not fail every turn.
    this.#ready = this.sendControlRequest({ subtype: "initialize" }).then(
      (response): InitializationResult => ({ ok: true, response }),
      (error: unknown): InitializationResult => ({
        ok: false,
        error: error instanceof Error ? error : new Error(String(error)),
      }),
    );
  }

  raw<T = unknown>(): T {
    return {
      child: this.#child,
      sendControlRequest: (request: Record<string, unknown>) => this.sendControlRequest(request),
    } as T;
  }

  override async setModel(model: string): Promise<void> {
    await this.sendControlRequest({ subtype: "set_model", model });
    this.#model = model;
    this.emit({ type: "model.changed", model, raw: { model } });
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
      case "rate_limit_event":
        this.#translateRateLimit(message);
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
    await this.#ready;
    if (options.model) await this.setModel(options.model);
    if (options.reasoningEffort) {
      await this.sendControlRequest({
        subtype: "apply_flag_settings",
        settings: { effortLevel: options.reasoningEffort },
      });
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
    const decision = response.behavior === "allow"
      ? {
          behavior: "allow",
          updatedInput: isRecord(response.updatedInput) ? response.updatedInput : input,
          decisionClassification: persistent ? "user_permanent" : "user_temporary",
          ...(toolUseID !== undefined ? { toolUseID } : {}),
          // "always allow" persists the rules the CLI itself suggested.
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

  protected async interruptNative(): Promise<void> {
    const response = await this.sendControlRequest({ subtype: "interrupt" });
    // interrupt_receipt_v1: queued async messages named here keep running.
    const stillQueued = isRecord(response) ? arrayValue(response["still_queued"]) : [];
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
    this.#rejectControls(new Error("Claude session closed"));
    if (!this.#child.stdin.destroyed) this.#child.stdin.end();
    // `killed` only means a signal was requested; it does not prove the child
    // or its descendants exited, so always run the process-tree backstop.
    await terminateProcessTree(this.#child);
  }

  // ---- process plumbing ----------------------------------------------------

  #wireProcess(): void {
    this.#child.stdout.setEncoding("utf8");
    this.#child.stderr.setEncoding("utf8");
    this.#child.stdout.on("data", (chunk: string) => this.#consumeStdout(chunk));
    this.#child.stderr.on("data", (chunk: string) => {
      this.#stderrTail = (this.#stderrTail + chunk).slice(-2048);
    });
    this.#child.on("error", (error) => {
      if (this.#closing) return;
      const message = `Failed to spawn Claude Code process: ${error.message}`;
      this.#rejectControls(new Error(message));
      this.handleBackendExit(message);
    });
    this.#child.on("exit", (code, signal) => {
      if (this.#closing || this.closed) return;
      const detail = signal
        ? `Claude Code process terminated by signal ${signal}`
        : code
          ? `Claude Code process exited with code ${code}`
          : undefined;
      const stderr = this.#stderrTail.trim();
      const message = detail
        ? `${detail}${stderr ? `. stderr: ${stderr}` : ""}`
        : "Claude Code process exited";
      this.#rejectControls(new Error(message));
      this.handleBackendExit(detail ? message : undefined);
    });
  }

  #consumeStdout(chunk: string): void {
    this.#stdoutBuffer += chunk;
    for (;;) {
      const newline = this.#stdoutBuffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.#stdoutBuffer.slice(0, newline).trim();
      this.#stdoutBuffer = this.#stdoutBuffer.slice(newline + 1);
      if (!line) continue;
      try {
        this.translate(JSON.parse(line) as unknown);
      } catch {
        // Stray non-JSON output is normal on this transport; surface it, never throw.
        this.emit({ type: "unknown", nativeType: "non-json", raw: line });
      }
    }
  }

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

  #translateSystem(message: Record<string, unknown>): void {
    const subtype = stringValue(message["subtype"]);
    switch (subtype) {
      case "init": {
        const nativeSessionId = stringValue(message["session_id"]);
        const model = stringValue(message["model"]);
        const mode = stringValue(message["permissionMode"]);
        this.#model = model;
        this.emit({
          type: "session.started",
          ...(nativeSessionId ? { nativeSessionId } : {}),
          ...(model ? { model } : {}),
          ...(mode ? { mode } : {}),
          raw: message,
        });
        return;
      }
      case "status": {
        const mode = stringValue(message["permissionMode"]);
        if (mode) this.emit({ type: "mode.changed", mode, raw: message });
        else this.emit({ type: "unknown", nativeType: "system/status", raw: message });
        return;
      }
      case "task_started":
        this.#translateTaskStarted(message);
        return;
      case "task_notification":
        this.#translateTaskNotification(message);
        return;
      case "permission_denied": {
        // An auto-denial (deny rule, mode, or classifier) never reaches can_use_tool.
        const toolId = stringValue(message["tool_use_id"]);
        if (toolId) {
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
    if (texts.length > 0) {
      const text = texts.join("");
      if (parent === undefined) this.#lastMessageText = text;
      this.emit({ type: "message.completed", text, raw: message, ...scope });
      emitted = true;
    }
    if (!emitted) this.emit({ type: "unknown", nativeType: "assistant", raw: message, ...scope });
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
    const changes = fileChangesForTool(name, input);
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
        this.emit({ type: "file.changed", changes: pendingChanges, raw: message, ...scope });
      }

      const tool = this.#tools.get(toolId);
      if (tool && parent === undefined) this.#applyToolResult(toolId, tool, structuredResult, message);
      const subagent = this.#subagents.get(toolId);
      if (subagent) {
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
    const scope = parent !== undefined ? { subagentId: parent } : {};
    const event = isRecord(message["event"]) ? message["event"] : {};
    if (event["type"] === "content_block_delta" && isRecord(event["delta"])) {
      const delta = event["delta"];
      if (delta["type"] === "text_delta" && typeof delta["text"] === "string") {
        this.emit({ type: "message.delta", text: delta["text"], raw: message, ...scope });
        return;
      }
      if (delta["type"] === "thinking_delta" && typeof delta["thinking"] === "string") {
        this.emit({ type: "reasoning.delta", text: delta["thinking"], raw: message, ...scope });
        return;
      }
    }
    this.emit({
      type: "unknown",
      nativeType: `stream_event/${stringValue(event["type"]) ?? "unknown"}`,
      raw: message,
      ...scope,
    });
  }

  #translateResult(message: Record<string, unknown>): void {
    const usage = usageFromResult(message, this.#model);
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
      this.failTurn(errorTextForResult(message), stringValue(message["subtype"]));
      return;
    }
    this.completeTurn({ stopReason, raw: message });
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
    const kind = permissionKind(toolName);
    const changes = kind === "file_edit" ? fileChangesForTool(toolName, input) : [];
    // The bridge's own prompt sentence beats anything reconstructed from name+input.
    const title = stringValue(request["title"] ?? request["display_name"] ?? request["displayName"])
      ?? `${toolName} requires permission`;
    const command = toolName === "Bash" ? stringValue(input["command"]) : undefined;
    const cwd = stringValue(request["cwd"]) ?? this.options.cwd;
    return {
      id: requestId,
      kind,
      title,
      ...(command !== undefined ? { command } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(changes.length > 0 ? { changes } : {}),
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

  #translateRateLimit(message: Record<string, unknown>): void {
    const info = isRecord(message["rate_limit_info"]) ? message["rate_limit_info"] : message;
    const status = stringValue(info["status"]);
    if (status === "allowed") {
      this.emit({ type: "unknown", nativeType: "rate_limit_event", raw: message });
      return;
    }
    this.emit({
      type: "notice",
      level: status === "rejected" ? "error" : status === "allowed_warning" ? "warning" : "info",
      message: status ? `Claude rate limit: ${status}` : "Claude rate-limit status changed",
      raw: message,
    });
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
    info: { name?: string; task?: string },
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
  }

  #translateTaskNotification(message: Record<string, unknown>): void {
    const taskId = stringValue(message["task_id"]);
    const toolId = stringValue(message["tool_use_id"])
      ?? (taskId ? this.#subagentToolByTaskId.get(taskId) : undefined);
    if (!toolId) {
      this.emit({ type: "unknown", nativeType: "system/task_notification", raw: message });
      return;
    }
    const subagent = this.#subagents.get(toolId) ?? { id: toolId, native: true };
    const status = stringValue(message["status"]);
    const summary = stringValue(message["summary"]);
    this.emit({
      type: "subagent.completed",
      subagent,
      outcome: status === "stopped" ? "canceled" : status === "failed" ? "error" : "success",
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
  if (name === "Edit" || name === "Write" || name === "NotebookEdit") return "file_edit";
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

function fileChangesForTool(name: string, input: Record<string, unknown>): FileChange[] {
  if (name !== "Edit" && name !== "Write") return [];
  const path = stringValue(input["file_path"] ?? input["path"]);
  if (!path) return [];
  const oldText = stringValue(input["old_string"]);
  const newText = stringValue(input["new_string"]);
  const diff = oldText !== undefined && newText !== undefined
    ? `--- ${path}\n+++ ${path}\n-${oldText}\n+${newText}`
    : undefined;
  return [{ path, kind: "modify", ...(diff !== undefined ? { diff } : {}) }];
}

/** The model-facing text of a tool_result content payload. */
function toolResultText(content: unknown): string | undefined {
  if (typeof content === "string") return content || undefined;
  const texts = arrayValue(content)
    .map((block) => (isRecord(block) && block["type"] === "text" ? stringValue(block["text"]) : undefined))
    .filter((text): text is string => text !== undefined);
  return texts.length > 0 ? texts.join("\n") : undefined;
}

/** Reads a subagent's name and task from either the Agent tool input or a task event. */
function subagentInfoFrom(source: Record<string, unknown>): { name?: string; task?: string } {
  const name = stringValue(source["subagent_type"]);
  const task = stringValue(source["description"] ?? source["prompt"]);
  return {
    ...(name !== undefined ? { name } : {}),
    ...(task !== undefined ? { task } : {}),
  };
}

function permissionSuggestions(request: Record<string, unknown>): Record<string, unknown> {
  const suggestions = arrayValue(
    request["permission_suggestions"] ?? request["suggestions"],
  );
  return suggestions.length > 0 ? { updatedPermissions: suggestions } : {};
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
  const modelUsage = isRecord(message["modelUsage"]) && model !== undefined
    ? message["modelUsage"][model]
    : undefined;
  const contextWindow = isRecord(modelUsage)
    ? numberValue(modelUsage["contextWindow"])
    : undefined;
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
