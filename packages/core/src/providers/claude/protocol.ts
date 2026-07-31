import { randomUUID } from "node:crypto";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { BaseSession } from "../../internal/base-session.js";
import type { AgentEvent, FileChange, PlanStep, SubagentInfo, TodoItem, ToolKind } from "../../types/events.js";
import type {
  PermissionKind,
  PermissionMode,
  PermissionRequest,
  PermissionResponse,
} from "../../types/permissions.js";
import type {
  SessionOptions,
  StopReason,
  TurnOptions,
  Usage,
  UserInput,
} from "../../types/session.js";

type DistributedOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type ClaudeEvent = DistributedOmit<
  AgentEvent,
  "provider" | "sessionId" | "timestamp" | "turnId"
> & { turnId?: string };

export interface ClaudeProcess {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  killed: boolean;
  kill(signal?: NodeJS.Signals | number): boolean;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
}

export interface ClaudeRawSession {
  child: ClaudeProcess;
  sendControlRequest(
    request: Record<string, unknown>,
  ): Promise<unknown>;
}

interface PendingControl {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

interface ToolRecord {
  name: string;
  input: Record<string, unknown>;
}

const CAPABILITIES = {
  plans: "emulated",
  todos: "native",
  permissionCallback: "native",
  permissionModes: "native",
  resume: "native",
  subagents: "native",
  reasoningControls: "native",
  usage: "native",
  reasoningStream: "native",
  interrupt: "native",
  mcp: "native",
  midSessionModelChange: "native",
} as const;

export class ClaudeSession extends BaseSession {
  readonly #child: ClaudeProcess;
  readonly #pendingControls = new Map<string, PendingControl>();
  readonly #tools = new Map<string, ToolRecord>();
  readonly #subagents = new Map<string, SubagentInfo>();
  readonly #taskToolByTaskId = new Map<string, string>();
  readonly #tasks = new Map<string, TodoItem>();
  readonly #initialization: Promise<unknown>;
  #stdoutBuffer = "";
  #stderrTail = "";
  #closing = false;
  #lastAssistantText: string | undefined;

  constructor(options: SessionOptions, child: ClaudeProcess) {
    super("claude", CAPABILITIES, options);
    this.#child = child;
    this.#wireProcess();
    // The CLI bridge expects this handshake before SDK-style streaming input.
    this.#initialization = this.sendControlRequest({ subtype: "initialize" });
    this.#initialization.catch(() => {});
  }

  raw<T = unknown>(): T {
    return {
      child: this.#child,
      sendControlRequest: (request: Record<string, unknown>) => this.sendControlRequest(request),
    } as T;
  }

  override async setModel(model: string): Promise<void> {
    await this.sendControlRequest({ subtype: "set_model", model });
    this.emit({ type: "model.changed", model, raw: { model } });
  }

  override async setPermissionMode(mode: PermissionMode): Promise<void> {
    await this.sendControlRequest({
      subtype: "set_permission_mode",
      mode: toClaudePermissionMode(mode),
    });
    this.permissionMode = mode;
    this.emit({ type: "mode.changed", mode, raw: { mode } });
  }

  async sendControlRequest(request: Record<string, unknown>): Promise<unknown> {
    const requestId = randomUUID();
    const message = { type: "control_request", request_id: requestId, request };
    const response = new Promise<unknown>((resolve, reject) => {
      this.#pendingControls.set(requestId, { resolve, reject });
    });
    try {
      this.#write(message);
    } catch (error) {
      this.#pendingControls.delete(requestId);
      throw error;
    }
    return response;
  }

  /** Test/protocol entry point: translate one already-parsed stream-json message. */
  translate(message: unknown): void {
    if (!isRecord(message)) {
      this.emit({ type: "unknown", raw: message });
      return;
    }
    const type = stringValue(message["type"]);
    switch (type) {
      case "system":
        this.#translateSystem(message);
        return;
      case "assistant":
        this.#translateAssistant(message);
        return;
      case "user":
        this.#translateUser(message);
        return;
      case "stream_event":
        this.#translateStreamEvent(message);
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
    this.#lastAssistantText = undefined;
    await this.#initialization;
    if (options.model) await this.sendControlRequest({ subtype: "set_model", model: options.model });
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
    const suggestions = arrayValue(
      nativeRequest["permission_suggestions"] ?? nativeRequest["suggestions"],
    );
    const toolUseID = stringValue(nativeRequest["tool_use_id"]);
    const decision = response.behavior === "allow"
      ? {
          behavior: "allow",
          updatedInput: isRecord(response.updatedInput) ? response.updatedInput : input,
          ...(toolUseID !== undefined ? { toolUseID } : {}),
          ...(response.scope === "session" && suggestions.length > 0
            ? { updatedPermissions: suggestions }
            : {}),
        }
      : {
          behavior: "deny",
          message: response.message ?? "Permission denied by user",
          ...(toolUseID !== undefined ? { toolUseID } : {}),
        };
    this.#write({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: request.id,
        response: decision,
      },
    });
  }

  protected async interruptNative(): Promise<void> {
    await this.sendControlRequest({ subtype: "interrupt" });
  }

  protected async closeNative(): Promise<void> {
    this.#closing = true;
    for (const pending of this.#pendingControls.values()) {
      pending.reject(new Error("Claude session closed"));
    }
    this.#pendingControls.clear();
    if (!this.#child.stdin.destroyed) this.#child.stdin.end();
    if (!this.#child.killed) this.#child.kill("SIGTERM");
  }

  #wireProcess(): void {
    this.#child.stdout.setEncoding("utf8");
    this.#child.stderr.setEncoding("utf8");
    this.#child.stdout.on("data", (chunk: string) => this.#consumeStdout(chunk));
    this.#child.stderr.on("data", (chunk: string) => {
      this.#stderrTail = (this.#stderrTail + chunk).slice(-2048);
    });
    this.#child.on("error", (error) => {
      if (!this.#closing) {
        const backendError = new Error(`Failed to spawn Claude Code process: ${error.message}`);
        this.#rejectControls(backendError);
        this.handleBackendExit(backendError.message);
      }
    });
    this.#child.on("exit", (code, signal) => {
      if (this.#closing || this.closed) return;
      const detail = signal
        ? `Claude Code process terminated by signal ${signal}`
        : code && code !== 0
          ? `Claude Code process exited with code ${code}`
          : undefined;
      const stderr = this.#stderrTail.trim();
      const message = detail ? `${detail}${stderr ? `. stderr: ${stderr}` : ""}` : "Claude Code process exited";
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
        this.emit({ type: "unknown", nativeType: "non-json", raw: line });
      }
    }
  }

  #translateSystem(message: Record<string, unknown>): void {
    const subtype = stringValue(message["subtype"]);
    if (subtype === "init") {
      const nativeSessionId = stringValue(message["session_id"]);
      const model = stringValue(message["model"]);
      const mode = stringValue(message["permissionMode"]);
      this.emit({
        type: "session.started",
        ...(nativeSessionId ? { nativeSessionId } : {}),
        ...(model ? { model } : {}),
        ...(mode ? { mode } : {}),
        raw: message,
      });
      return;
    }
    if (subtype === "status") {
      const mode = stringValue(message["permissionMode"]);
      if (mode) this.emit({ type: "mode.changed", mode, raw: message });
      else this.emit({ type: "unknown", nativeType: "system/status", raw: message });
      return;
    }
    if (subtype === "task_started") {
      this.#translateTaskStarted(message);
      return;
    }
    if (subtype === "task_notification") {
      this.#translateTaskNotification(message);
      return;
    }
    if (subtype === "permission_denied") {
      const toolId = stringValue(message["tool_use_id"]);
      if (toolId) {
        this.emit({ type: "tool.completed", toolId, outcome: "error", result: message["message"], raw: message });
      } else {
        this.emit({ type: "unknown", nativeType: "system/permission_denied", raw: message });
      }
      return;
    }
    this.emit({
      type: "unknown",
      ...(subtype ? { nativeType: `system/${subtype}` } : { nativeType: "system" }),
      raw: message,
    });
  }

  #translateAssistant(message: Record<string, unknown>): void {
    const apiMessage = isRecord(message["message"]) ? message["message"] : {};
    const content = arrayValue(apiMessage["content"]);
    const texts: string[] = [];
    const thoughts: string[] = [];
    let emitted = false;
    for (const value of content) {
      if (!isRecord(value)) continue;
      const blockType = stringValue(value["type"]);
      if (blockType === "text") {
        const text = stringValue(value["text"]);
        if (text !== undefined) texts.push(text);
        continue;
      }
      if (blockType === "thinking") {
        const thinking = stringValue(value["thinking"]);
        if (thinking !== undefined) thoughts.push(thinking);
        continue;
      }
      if (blockType === "tool_use") {
        emitted = this.#translateToolUse(value, message) || emitted;
      }
    }
    if (thoughts.length > 0) {
      this.emit({ type: "reasoning.completed", text: thoughts.join(""), raw: message });
      emitted = true;
    }
    if (texts.length > 0) {
      const text = texts.join("");
      this.#lastAssistantText = text;
      this.emit({ type: "message.completed", text, raw: message });
      emitted = true;
    }
    if (!emitted) this.emit({ type: "unknown", nativeType: "assistant", raw: message });
  }

  #translateToolUse(block: Record<string, unknown>, message: Record<string, unknown>): boolean {
    const id = stringValue(block["id"]);
    const name = stringValue(block["name"]);
    if (!id || !name) return false;
    const input = isRecord(block["input"]) ? block["input"] : {};
    this.#tools.set(id, { name, input });
    this.emit({
      type: "tool.started",
      tool: { id, name, kind: classifyTool(name), input },
      raw: message,
    });

    if (name === "Edit" || name === "Write") {
      const changes = fileChangesForTool(name, input);
      if (changes.length > 0) this.emit({ type: "file.changed", changes, raw: message });
    }
    if (name === "TodoWrite") this.#applyLegacyTodos(input, message);
    if (name === "TaskCreate") this.#applyTaskCreate(id, input, message);
    if (name === "TaskUpdate") this.#applyTaskUpdate(input, message);
    if (name === "ExitPlanMode") {
      const plan = planFromUnknown(input["plan"] ?? input["content"]);
      if (plan.length > 0) this.emit({ type: "plan.updated", plan, raw: message });
    }
    if (name === "Task" || name === "Agent") {
      const subagentName = stringValue(input["subagent_type"]);
      const subagentTask = stringValue(input["description"] ?? input["prompt"]);
      const subagent: SubagentInfo = {
        id,
        native: true,
        ...(subagentName !== undefined ? { name: subagentName } : {}),
        ...(subagentTask !== undefined ? { task: subagentTask } : {}),
      };
      this.#subagents.set(id, subagent);
      this.emit({ type: "subagent.started", subagent, raw: message });
    }
    return true;
  }

  #translateUser(message: Record<string, unknown>): void {
    const apiMessage = isRecord(message["message"]) ? message["message"] : {};
    const content = arrayValue(apiMessage["content"]);
    let emitted = false;
    for (const value of content) {
      if (!isRecord(value) || value["type"] !== "tool_result") continue;
      const toolId = stringValue(value["tool_use_id"]);
      if (!toolId) continue;
      const tool = this.#tools.get(toolId);
      const structuredResult = message["tool_use_result"];
      const result = structuredResult ?? value["content"];
      const isError = value["is_error"] === true;
      this.emit({
        type: "tool.completed",
        toolId,
        outcome: isError ? "error" : "success",
        ...(result !== undefined ? { result } : {}),
        raw: message,
      });
      emitted = true;
      if (tool) this.#applyToolResult(toolId, tool, structuredResult, message);
      const subagent = this.#subagents.get(toolId);
      if (subagent) {
        this.emit({
          type: "subagent.completed",
          subagent,
          outcome: isError ? "error" : "success",
          raw: message,
        });
        this.#subagents.delete(toolId);
      }
    }
    if (!emitted) this.emit({ type: "unknown", nativeType: "user", raw: message });
  }

  #translateStreamEvent(message: Record<string, unknown>): void {
    const event = isRecord(message["event"]) ? message["event"] : {};
    if (event["type"] === "content_block_delta" && isRecord(event["delta"])) {
      const delta = event["delta"];
      if (delta["type"] === "text_delta" && typeof delta["text"] === "string") {
        this.emit({ type: "message.delta", text: delta["text"], raw: message });
        return;
      }
      if (delta["type"] === "thinking_delta" && typeof delta["thinking"] === "string") {
        this.emit({ type: "reasoning.delta", text: delta["thinking"], raw: message });
        return;
      }
    }
    this.emit({ type: "unknown", nativeType: `stream_event/${stringValue(event["type"]) ?? "unknown"}`, raw: message });
  }

  #translateResult(message: Record<string, unknown>): void {
    const usage = usageFromResult(message);
    if (Object.keys(usage).length > 0) this.emit({ type: "usage.updated", usage, raw: message });
    const resultText = stringValue(message["result"]);
    if (resultText !== undefined && this.#lastAssistantText === undefined) {
      this.#lastAssistantText = resultText;
      this.emit({ type: "message.completed", text: resultText, raw: message });
    }
    this.completeTurn({ stopReason: stopReasonForResult(message), raw: message });
  }

  #translateControlRequest(message: Record<string, unknown>): void {
    const request = isRecord(message["request"]) ? message["request"] : {};
    if (request["subtype"] !== "can_use_tool") {
      this.emit({ type: "unknown", nativeType: `control_request/${stringValue(request["subtype"]) ?? "unknown"}`, raw: message });
      return;
    }
    const requestId = stringValue(message["request_id"]);
    const toolName = stringValue(request["tool_name"]);
    if (!requestId || !toolName) {
      this.emit({ type: "unknown", nativeType: "control_request/can_use_tool", raw: message });
      return;
    }
    const input = isRecord(request["input"]) ? request["input"] : {};
    const kind = permissionKind(toolName);
    const changes = kind === "file_edit" ? fileChangesForTool(toolName, input) : [];
    const title = stringValue(request["title"] ?? request["display_name"] ?? request["displayName"])
      ?? `${toolName} requires permission`;
    const command = toolName === "Bash" ? stringValue(input["command"]) : undefined;
    const cwd = stringValue(request["cwd"]) ?? this.options.cwd;
    this.emit({
      type: "permission.requested",
      request: {
        id: requestId,
        kind,
        title,
        ...(command !== undefined ? { command } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
        ...(changes.length > 0 ? { changes } : {}),
        raw: message,
      },
      raw: message,
    });
  }

  #translateControlResponse(message: Record<string, unknown>): void {
    const response = isRecord(message["response"]) ? message["response"] : {};
    const requestId = stringValue(response["request_id"] ?? message["request_id"]);
    const pending = requestId ? this.#pendingControls.get(requestId) : undefined;
    if (requestId && pending) {
      this.#pendingControls.delete(requestId);
      if (response["subtype"] === "error") {
        pending.reject(new Error(stringValue(response["error"] ?? response["message"]) ?? "Claude control request failed"));
      } else {
        pending.resolve(response["response"]);
      }
    }
    this.emit({ type: "unknown", nativeType: "control_response", raw: message });
  }

  #translateRateLimit(message: Record<string, unknown>): void {
    const info = isRecord(message["rate_limit_info"]) ? message["rate_limit_info"] : message;
    const status = stringValue(info["status"]);
    this.emit({
      type: "notice",
      level: status === "rejected" ? "error" : status === "allowed_warning" ? "warning" : "info",
      message: status ? `Claude rate limit: ${status}` : "Claude rate-limit status changed",
      raw: message,
    });
  }

  #translateAuthStatus(message: Record<string, unknown>): void {
    const error = stringValue(message["error"]);
    const output = arrayValue(message["output"]).filter((value): value is string => typeof value === "string");
    this.emit({
      type: "notice",
      level: error ? "error" : "info",
      message: error ?? (output.join("\n") || "Claude authentication status changed"),
      raw: message,
    });
  }

  #translateTaskStarted(message: Record<string, unknown>): void {
    const toolId = stringValue(message["tool_use_id"]);
    const taskId = stringValue(message["task_id"]);
    if (toolId && taskId) this.#taskToolByTaskId.set(taskId, toolId);
    const id = toolId ?? taskId;
    if (!id) {
      this.emit({ type: "unknown", nativeType: "system/task_started", raw: message });
      return;
    }
    const existing = this.#subagents.get(id);
    const subagentName = stringValue(message["subagent_type"]);
    const subagentTask = stringValue(message["description"] ?? message["prompt"]);
    const subagent: SubagentInfo = existing ?? {
      id,
      native: true,
      ...(subagentName !== undefined ? { name: subagentName } : {}),
      ...(subagentTask !== undefined ? { task: subagentTask } : {}),
    };
    this.#subagents.set(id, subagent);
    this.emit({ type: "subagent.started", subagent, raw: message });
  }

  #translateTaskNotification(message: Record<string, unknown>): void {
    const taskId = stringValue(message["task_id"]);
    const toolId = stringValue(message["tool_use_id"]) ?? (taskId ? this.#taskToolByTaskId.get(taskId) : undefined);
    if (!toolId) {
      this.emit({ type: "unknown", nativeType: "system/task_notification", raw: message });
      return;
    }
    const subagent = this.#subagents.get(toolId) ?? { id: toolId, native: true };
    const status = stringValue(message["status"]);
    this.emit({
      type: "subagent.completed",
      subagent,
      outcome: status === "stopped" ? "canceled" : status === "failed" ? "error" : "success",
      raw: message,
    });
    this.#subagents.delete(toolId);
  }

  #applyLegacyTodos(input: Record<string, unknown>, raw: Record<string, unknown>): void {
    const todos = todosFromArray(input["todos"]);
    if (todos.length > 0 || Array.isArray(input["todos"])) {
      this.emit({ type: "todo.updated", todos, raw });
    }
  }

  #applyTaskCreate(toolId: string, input: Record<string, unknown>, raw: Record<string, unknown>): void {
    const text = stringValue(input["subject"] ?? input["description"]);
    if (!text) return;
    this.#tasks.set(toolId, { id: toolId, text, status: "pending" });
    this.#emitTasks(raw);
  }

  #applyTaskUpdate(input: Record<string, unknown>, raw: Record<string, unknown>): void {
    const taskId = stringValue(input["taskId"] ?? input["task_id"]);
    if (!taskId) return;
    const prior = this.#tasks.get(taskId);
    const status = normalizeStatus(input["status"]) ?? prior?.status ?? "pending";
    if (input["status"] === "deleted") this.#tasks.delete(taskId);
    else {
      this.#tasks.set(taskId, {
        id: taskId,
        text: stringValue(input["subject"] ?? input["description"]) ?? prior?.text ?? taskId,
        status,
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
    if (tool.name === "TodoWrite" && isRecord(result)) {
      const todos = todosFromArray(result["newTodos"] ?? result["todos"]);
      if (todos.length > 0) this.emit({ type: "todo.updated", todos, raw });
    }
    if (tool.name === "TaskCreate" && isRecord(result) && isRecord(result["task"])) {
      const task = result["task"];
      const taskId = stringValue(task["id"]);
      if (taskId) {
        const pending = this.#tasks.get(toolId);
        this.#tasks.delete(toolId);
        this.#tasks.set(taskId, {
          id: taskId,
          text: stringValue(task["subject"]) ?? pending?.text ?? taskId,
          status: pending?.status ?? "pending",
        });
        this.#emitTasks(raw);
      }
    }
    if (tool.name === "TaskList" && isRecord(result) && Array.isArray(result["tasks"])) {
      this.#tasks.clear();
      for (const value of result["tasks"]) {
        if (!isRecord(value)) continue;
        const id = stringValue(value["id"]);
        const text = stringValue(value["subject"]);
        const status = normalizeStatus(value["status"]);
        if (id && text && status) this.#tasks.set(id, { id, text, status });
      }
      this.#emitTasks(raw);
    }
    if (tool.name === "ExitPlanMode" && isRecord(result)) {
      const plan = planFromUnknown(result["plan"]);
      if (plan.length > 0) this.emit({ type: "plan.updated", plan, raw });
    }
  }

  #emitTasks(raw: Record<string, unknown>): void {
    this.emit({ type: "todo.updated", todos: [...this.#tasks.values()], raw });
  }

  #rejectControls(error: Error): void {
    for (const pending of this.#pendingControls.values()) pending.reject(error);
    this.#pendingControls.clear();
  }

  #write(message: unknown): void {
    if (this.#child.stdin.destroyed || !this.#child.stdin.writable) {
      throw new Error("Cannot write to terminated Claude Code process");
    }
    this.#child.stdin.write(`${JSON.stringify(message)}\n`);
  }
}

function classifyTool(name: string): ToolKind {
  if (name === "Bash") return "shell";
  if (name === "Read") return "file_read";
  if (name === "Edit" || name === "Write") return "file_edit";
  if (name === "Grep" || name === "Glob") return "search";
  if (name === "WebFetch" || name === "WebSearch") return "web";
  if (name.startsWith("mcp__")) return "mcp";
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
  const path = stringValue(input["file_path"] ?? input["path"]);
  if (!path || (name !== "Edit" && name !== "Write")) return [];
  if (name === "Write") return [{ path, kind: "modify" }];
  const oldText = stringValue(input["old_string"]);
  const newText = stringValue(input["new_string"]);
  const diff = oldText !== undefined && newText !== undefined
    ? `--- ${path}\n+++ ${path}\n-${oldText}\n+${newText}`
    : undefined;
  return [{ path, kind: "modify", ...(diff !== undefined ? { diff } : {}) }];
}

function usageFromResult(message: Record<string, unknown>): Usage {
  const native = isRecord(message["usage"]) ? message["usage"] : {};
  const inputTokens = numberValue(native["input_tokens"] ?? native["inputTokens"]);
  const outputTokens = numberValue(native["output_tokens"] ?? native["outputTokens"]);
  const cachedInputTokens = numberValue(
    native["cache_read_input_tokens"] ?? native["cacheReadInputTokens"],
  );
  const costUSD = numberValue(message["total_cost_usd"]);
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(costUSD !== undefined ? { costUSD } : {}),
  };
}

function stopReasonForResult(message: Record<string, unknown>): StopReason {
  const subtype = stringValue(message["subtype"]);
  const terminalReason = stringValue(message["terminal_reason"]);
  if (subtype === "success" && message["is_error"] !== true) return "completed";
  if (
    subtype === "error_max_turns" ||
    subtype === "error_max_budget_usd" ||
    subtype === "error_max_structured_output_retries" ||
    terminalReason === "max_turns" ||
    terminalReason === "budget_exhausted"
  ) return "limit";
  if (terminalReason === "aborted_streaming" || terminalReason === "aborted_tools") return "interrupted";
  return "error";
}

function todosFromArray(value: unknown): TodoItem[] {
  if (!Array.isArray(value)) return [];
  const todos: TodoItem[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const text = stringValue(item["content"] ?? item["subject"] ?? item["text"]);
    const status = normalizeStatus(item["status"]);
    if (!text || !status) continue;
    const id = stringValue(item["id"]);
    todos.push({ ...(id ? { id } : {}), text, status });
  }
  return todos;
}

function planFromUnknown(value: unknown): PlanStep[] {
  if (Array.isArray(value)) {
    return value.flatMap((item) => {
      if (typeof item === "string") return [{ step: item, status: "pending" as const }];
      if (!isRecord(item)) return [];
      const step = stringValue(item["step"] ?? item["text"] ?? item["content"]);
      if (!step) return [];
      return [{ step, status: normalizeStatus(item["status"]) ?? "pending" }];
    });
  }
  if (typeof value !== "string" || !value.trim()) return [];
  const steps: PlanStep[] = [];
  for (const line of value.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:[-*]|\d+[.)])\s+(?:\[([ xX~])\]\s*)?(.+?)\s*$/);
    if (!match?.[2]) continue;
    const marker = match[1];
    steps.push({
      step: match[2],
      status: marker?.toLowerCase() === "x" ? "completed" : marker === "~" ? "in_progress" : "pending",
    });
  }
  return steps.length > 0 ? steps : [{ step: value.trim(), status: "pending" }];
}

function normalizeStatus(value: unknown): TodoItem["status"] | undefined {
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

function toClaudePermissionMode(mode: PermissionMode): string {
  switch (mode) {
    case "read-only": return "plan";
    case "ask": return "default";
    case "accept-edits": return "acceptEdits";
    case "full-auto": return "bypassPermissions";
  }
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

// Keep the actual child-process type checked against the narrower injectable test interface.
const _childProcessCompatibility: ClaudeProcess | undefined = undefined as ChildProcessWithoutNullStreams | undefined;
void _childProcessCompatibility;
