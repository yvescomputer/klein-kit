import { StringDecoder } from "node:string_decoder";
import type { FileChange, ToolInvocation } from "../../types/events.js";
import type { PermissionRequest } from "../../types/permissions.js";
import type { StopReason, Usage } from "../../types/session.js";

export type PiRecord = Record<string, unknown>;

export type PiNormalizedEvent =
  | { type: "session.started"; nativeSessionId?: string; model?: string; mode?: string; raw: unknown }
  | { type: "session.error"; error: { message: string }; raw: unknown }
  | { type: "message.delta"; text: string; raw: unknown }
  | { type: "message.completed"; text: string; raw: unknown }
  | { type: "reasoning.delta"; text: string; raw: unknown }
  | { type: "reasoning.completed"; text?: string; raw: unknown }
  | { type: "tool.started"; tool: ToolInvocation; raw: unknown }
  | { type: "tool.output"; toolId: string; chunk: string; raw: unknown }
  | {
      type: "tool.completed";
      toolId: string;
      outcome: "success" | "error" | "canceled";
      result?: unknown;
      raw: unknown;
    }
  | { type: "file.changed"; changes: FileChange[]; raw: unknown }
  | { type: "permission.requested"; request: PermissionRequest; raw: unknown }
  | { type: "usage.updated"; usage: Usage; raw: unknown }
  | { type: "model.changed"; model: string; raw: unknown }
  | { type: "mode.changed"; mode: string; raw: unknown }
  | { type: "notice"; level: "info" | "warning" | "error"; message: string; raw: unknown }
  | { type: "unknown"; nativeType?: string; raw: unknown };

export type PiTranslation =
  | { kind: "event"; event: PiNormalizedEvent }
  | { kind: "complete"; stopReason?: StopReason; raw: unknown }
  | { kind: "fail"; message: string; raw: unknown };

export interface PiTranslationState {
  /** Assistant text accumulated from deltas; the fallback when `message_end` carries no content. */
  text: string;
  /** Current thinking block, reset at each `thinking_start`. */
  reasoning: string;
  usage: Usage;
  currentProvider: string | undefined;
  contextWindow: number | undefined;
  /** `get_state` is polled per turn; only the first one opens the session. */
  sessionAnnounced: boolean;
  pendingStopReason: StopReason | undefined;
  pendingError: string | undefined;
  toolOutput: Map<string, string>;
  toolCalls: Map<string, { name: string; args: PiRecord | undefined }>;
}

export function createPiTranslationState(): PiTranslationState {
  return {
    text: "",
    reasoning: "",
    usage: {},
    currentProvider: undefined,
    contextWindow: undefined,
    sessionAnnounced: false,
    pendingStopReason: undefined,
    pendingError: undefined,
    toolOutput: new Map(),
    toolCalls: new Map(),
  };
}

/** Strict LF-only framing. Node readline is not valid for Pi's RPC protocol. */
export class PiJsonLineDecoder {
  readonly #decoder = new StringDecoder("utf8");
  #buffer = "";

  push(chunk: Uint8Array): string[] {
    this.#buffer += this.#decoder.write(chunk);
    return this.#takeLines();
  }

  end(chunk?: Uint8Array): string[] {
    if (chunk) this.#buffer += this.#decoder.end(chunk);
    else this.#buffer += this.#decoder.end();
    const lines = this.#takeLines();
    if (this.#buffer.length > 0) {
      lines.push(stripCarriageReturn(this.#buffer));
      this.#buffer = "";
    }
    return lines;
  }

  #takeLines(): string[] {
    const lines: string[] = [];
    let newline = this.#buffer.indexOf("\n");
    while (newline !== -1) {
      lines.push(stripCarriageReturn(this.#buffer.slice(0, newline)));
      this.#buffer = this.#buffer.slice(newline + 1);
      newline = this.#buffer.indexOf("\n");
    }
    return lines;
  }
}

function stripCarriageReturn(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

export function classifyPiTool(name: string): ToolInvocation["kind"] {
  const normalized = name.toLowerCase();
  if (["bash", "shell", "exec", "execute"].includes(normalized)) return "shell";
  if (["read", "read_file", "cat"].includes(normalized)) return "file_read";
  if (["edit", "write", "apply_patch", "patch"].includes(normalized)) return "file_edit";
  if (["grep", "find", "ls", "search", "rg", "glob"].includes(normalized)) return "search";
  if (normalized.includes("web") || normalized.includes("fetch")) return "web";
  if (normalized.includes("mcp")) return "mcp";
  if (normalized.includes("task") || normalized.includes("agent")) return "task";
  return "other";
}

export function translatePiRecord(
  raw: PiRecord,
  state: PiTranslationState,
): PiTranslation[] {
  const type = stringValue(raw["type"]);
  switch (type) {
    case "response":
      return translateResponse(raw, state);
    case "session":
      return [event(sessionStarted(raw, raw))];
    case "agent_start":
      state.pendingStopReason = undefined;
      state.pendingError = undefined;
      return [unknown(raw, type)];
    case "message_start":
      state.text = "";
      state.reasoning = "";
      return [unknown(raw, type)];
    case "message_update":
      return translateMessageUpdate(raw, state);
    case "message_end":
      return translateMessageEnd(raw, state);
    case "tool_execution_start":
      return translateToolStart(raw, state);
    case "tool_execution_update":
      return translateToolUpdate(raw, state);
    case "tool_execution_end":
      return translateToolEnd(raw, state);
    // A pi "turn" is one LLM call: a tool-using run emits several before it
    // settles. Only `agent_end` ends the klein-kit turn.
    case "turn_end":
      recordStop(state, stopReasonFromMessage(recordValue(raw["message"])));
      return [unknown(raw, type)];
    case "agent_end": {
      recordStop(state, stopReasonFromMessage(lastAssistantMessage(raw["messages"])));
      const stopReason = state.pendingStopReason;
      const error = state.pendingError;
      state.pendingStopReason = undefined;
      state.pendingError = undefined;
      if (stopReason === "error") {
        return [{ kind: "fail", message: error ?? "Pi turn failed", raw }];
      }
      return [{ kind: "complete", ...(stopReason ? { stopReason } : {}), raw }];
    }
    case "extension_ui_request":
      return translateExtensionUiRequest(raw);
    case "extension_error":
      return [
        event({
          type: "notice",
          level: "error",
          message: `Pi extension error: ${stringValue(raw["error"]) ?? "unknown error"}`,
          raw,
        }),
      ];
    case "auto_retry_start":
      return [
        event({
          type: "notice",
          level: "warning",
          message: `Pi retry ${numberValue(raw["attempt"]) ?? "?"}/${numberValue(raw["maxAttempts"]) ?? "?"}: ${stringValue(raw["errorMessage"]) ?? "request failed"}`,
          raw,
        }),
      ];
    case "auto_retry_end":
      return [
        event({
          type: "notice",
          level: booleanValue(raw["success"]) ? "info" : "error",
          message: booleanValue(raw["success"])
            ? `Pi retry ${numberValue(raw["attempt"]) ?? "?"} succeeded`
            : `Pi retries ended: ${stringValue(raw["finalError"]) ?? "request failed"}`,
          raw,
        }),
      ];
    case "compaction_start":
    case "compaction_end":
      return [
        event({
          type: "notice",
          level: type === "compaction_end" && stringValue(raw["errorMessage"]) ? "error" : "info",
          message: type === "compaction_start"
            ? `Pi context compaction started (${stringValue(raw["reason"]) ?? "unknown"})`
            : `Pi context compaction ended (${stringValue(raw["reason"]) ?? "unknown"})`,
          raw,
        }),
      ];
    default:
      return [unknown(raw, type)];
  }
}

function translateResponse(raw: PiRecord, state: PiTranslationState): PiTranslation[] {
  if (raw["success"] === false) {
    return [
      event({
        type: "session.error",
        error: { message: stringValue(raw["error"]) ?? "Pi rejected an RPC command" },
        raw,
      }),
    ];
  }
  const command = stringValue(raw["command"]);
  const data = recordValue(raw["data"]);
  if (command === "get_state" && data) {
    rememberModel(state, recordValue(data["model"]));
    if (state.sessionAnnounced) return [unknown(raw, "response")];
    state.sessionAnnounced = true;
    return [event(sessionStarted(data, raw))];
  }
  if (command === "get_session_stats" && data) {
    state.usage = usageFromStats(data);
    if (state.usage.contextWindow !== undefined) state.contextWindow = state.usage.contextWindow;
    return [event({ type: "usage.updated", usage: { ...state.usage }, raw })];
  }
  // `set_model` answers with the resolved Model; `set_thinking_level` answers with
  // no data at all, so the session emits `mode.changed` from the requested level.
  if (command === "set_model" && data) {
    rememberModel(state, data);
    const model = modelLabel(data);
    if (model) return [event({ type: "model.changed", model, raw })];
  }
  return [unknown(raw, "response")];
}

function rememberModel(state: PiTranslationState, model: PiRecord | undefined): void {
  if (!model) return;
  state.currentProvider = stringValue(model["provider"]) ?? state.currentProvider;
  state.contextWindow = numberValue(model["contextWindow"]) ?? state.contextWindow;
}

function modelLabel(model: PiRecord | undefined): string | undefined {
  const id = stringValue(model?.["id"]);
  if (!id) return undefined;
  const provider = stringValue(model?.["provider"]);
  return provider ? `${provider}/${id}` : id;
}

function sessionStarted(data: PiRecord, raw: unknown): PiNormalizedEvent {
  const displayModel = modelLabel(recordValue(data["model"]));
  const nativeSessionId = stringValue(data["sessionId"]) ?? stringValue(data["id"]);
  const mode = stringValue(data["thinkingLevel"]);
  return {
    type: "session.started",
    ...(nativeSessionId ? { nativeSessionId } : {}),
    ...(displayModel ? { model: displayModel } : {}),
    ...(mode ? { mode } : {}),
    raw,
  };
}

function translateMessageUpdate(raw: PiRecord, state: PiTranslationState): PiTranslation[] {
  const update = recordValue(raw["assistantMessageEvent"]);
  const updateType = stringValue(update?.["type"]);
  if (!update || !updateType) return [unknown(raw, "message_update")];
  switch (updateType) {
    case "text_delta": {
      const delta = stringValue(update["delta"]) ?? "";
      state.text += delta;
      return [event({ type: "message.delta", text: delta, raw })];
    }
    case "thinking_start":
      state.reasoning = "";
      return [unknown(raw, `message_update.${updateType}`)];
    case "thinking_delta": {
      const delta = stringValue(update["delta"]) ?? "";
      state.reasoning += delta;
      return [event({ type: "reasoning.delta", text: delta, raw })];
    }
    case "thinking_end": {
      const text = stringValue(update["content"]) ?? state.reasoning;
      state.reasoning = "";
      return [event({ type: "reasoning.completed", ...(text ? { text } : {}), raw })];
    }
    case "error": {
      // `error` carries the failed AssistantMessage, not a string.
      const reason = stringValue(update["reason"]);
      const aborted = reason === "aborted";
      state.pendingStopReason = aborted ? "interrupted" : "error";
      state.pendingError = stringValue(recordValue(update["error"])?.["errorMessage"])
        ?? stringValue(recordValue(raw["message"])?.["errorMessage"])
        ?? `Pi generation ${reason ?? "failed"}`;
      return [event({
        type: "notice",
        level: aborted ? "warning" : "error",
        message: state.pendingError,
        raw,
      })];
    }
    case "done":
      recordStop(state, stopReason(stringValue(update["reason"])));
      return [unknown(raw, `message_update.${updateType}`)];
    default:
      return [unknown(raw, `message_update.${updateType}`)];
  }
}

function translateMessageEnd(raw: PiRecord, state: PiTranslationState): PiTranslation[] {
  const message = recordValue(raw["message"]);
  if (!message) return [unknown(raw, "message_end")];
  const translations: PiTranslation[] = [];
  recordStop(state, stopReasonFromMessage(message));

  if (stringValue(message["role"]) === "assistant") {
    // Tool-call-only messages carry no text; emitting "" would clobber the
    // turn's final text on the way through BaseSession.
    const text = textFromMessage(message) ?? (state.text || undefined);
    if (text !== undefined) {
      state.text = text;
      translations.push(event({ type: "message.completed", text, raw }));
    }
  }
  const nativeUsage = recordValue(message["usage"]);
  if (nativeUsage) {
    state.usage = addUsage(state.usage, usageFromAssistant(nativeUsage, state));
    translations.push(event({ type: "usage.updated", usage: { ...state.usage }, raw }));
  }
  if (translations.length === 0) translations.push(unknown(raw, "message_end"));
  return translations;
}

function translateToolStart(raw: PiRecord, state: PiTranslationState): PiTranslation[] {
  const id = stringValue(raw["toolCallId"]);
  const name = stringValue(raw["toolName"]);
  if (!id || !name) return [unknown(raw, "tool_execution_start")];
  state.toolCalls.set(id, { name, args: recordValue(raw["args"]) });
  return [
    event({
      type: "tool.started",
      tool: { id, name, kind: classifyPiTool(name), input: raw["args"] },
      raw,
    }),
  ];
}

function translateToolUpdate(raw: PiRecord, state: PiTranslationState): PiTranslation[] {
  const id = stringValue(raw["toolCallId"]);
  if (!id) return [unknown(raw, "tool_execution_update")];
  const accumulated = textFromToolResult(raw["partialResult"]);
  if (accumulated === undefined) return [unknown(raw, "tool_execution_update")];
  const previous = state.toolOutput.get(id) ?? "";
  const chunk = accumulated.startsWith(previous) ? accumulated.slice(previous.length) : accumulated;
  state.toolOutput.set(id, accumulated);
  return [event({ type: "tool.output", toolId: id, chunk, raw })];
}

function translateToolEnd(raw: PiRecord, state: PiTranslationState): PiTranslation[] {
  const id = stringValue(raw["toolCallId"]);
  const storedCall = id ? state.toolCalls.get(id) : undefined;
  const name = stringValue(raw["toolName"]) ?? storedCall?.name;
  if (!id || !name) return [unknown(raw, "tool_execution_end")];
  const result = raw["result"];
  const translations: PiTranslation[] = [];
  const finalOutput = textFromToolResult(result);
  const previous = state.toolOutput.get(id) ?? "";
  if (finalOutput !== undefined && finalOutput !== previous) {
    translations.push(
      event({
        type: "tool.output",
        toolId: id,
        chunk: finalOutput.startsWith(previous) ? finalOutput.slice(previous.length) : finalOutput,
        raw,
      }),
    );
  }
  state.toolOutput.delete(id);
  state.toolCalls.delete(id);
  const isError = booleanValue(raw["isError"]) ?? false;
  translations.push(
    event({
      type: "tool.completed",
      toolId: id,
      outcome: isError ? "error" : "success",
      ...(result !== undefined ? { result } : {}),
      raw,
    }),
  );
  if (!isError && classifyPiTool(name) === "file_edit") {
    const change = fileChangeFromTool(name, recordValue(raw["args"]) ?? storedCall?.args, result);
    if (change) translations.push(event({ type: "file.changed", changes: [change], raw }));
  }
  return translations;
}

function translateExtensionUiRequest(raw: PiRecord): PiTranslation[] {
  const title = stringValue(raw["title"]);
  const id = stringValue(raw["id"]);
  if (!title?.startsWith(PERMISSION_PREFIX) || !id) {
    return [unknown(raw, "extension_ui_request")];
  }
  const encoded = title.slice(PERMISSION_PREFIX.length);
  let details: PiRecord | undefined;
  try {
    details = recordValue(JSON.parse(encoded));
  } catch {
    return [unknown(raw, "extension_ui_request")];
  }
  const toolName = stringValue(details?.["toolName"]) ?? "unknown";
  const input = recordValue(details?.["input"]);
  const kind = classifyPiTool(toolName);
  const command = kind === "shell" ? stringValue(input?.["command"]) : undefined;
  const change = kind === "file_edit" ? fileChangeFromTool(toolName, input, undefined) : undefined;
  const request: PermissionRequest = {
    id,
    kind: permissionKind(kind),
    title: command ? `Run ${command}` : `Allow Pi tool ${toolName}`,
    ...(command ? { command } : {}),
    ...(change ? { changes: [change] } : {}),
    raw,
  };
  return [event({ type: "permission.requested", request, raw })];
}

function permissionKind(kind: ToolInvocation["kind"]): PermissionRequest["kind"] {
  switch (kind) {
    case "shell": return "shell";
    case "file_edit": return "file_edit";
    // Pi's grep/find/ls read the filesystem just as `read` does.
    case "file_read":
    case "search": return "file_read";
    case "web": return "network";
    case "mcp": return "mcp";
    default: return "other";
  }
}

export const PERMISSION_PREFIX = "__KLEIN_KIT_PI_PERMISSION__";

function fileChangeFromTool(
  name: string,
  args: PiRecord | undefined,
  result: unknown,
): FileChange | undefined {
  const path = stringValue(args?.["path"])
    ?? stringValue(args?.["filePath"])
    ?? stringValue(args?.["file_path"]);
  if (!path) return undefined;
  const details = recordValue(recordValue(result)?.["details"]);
  const diff = stringValue(details?.["diff"]);
  return {
    path,
    kind: name.toLowerCase() === "write" ? "create" : "modify",
    ...(diff ? { diff } : {}),
  };
}

function recordStop(state: PiTranslationState, stop: PiStop | undefined): void {
  if (stop?.reason) state.pendingStopReason = stop.reason;
  if (stop?.error) state.pendingError = stop.error;
}

/**
 * `agent_end.messages` is every message the run produced, so the final entry is
 * often a tool result; the outcome lives on the last assistant message.
 */
function lastAssistantMessage(messages: unknown): PiRecord | undefined {
  if (!Array.isArray(messages)) return undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = recordValue(messages[index]);
    if (message && stringValue(message["role"]) === "assistant") return message;
  }
  return undefined;
}

interface PiStop {
  reason?: StopReason;
  error?: string;
}

/** Pi's `StopReason` is `stop | length | toolUse | error | aborted`. */
function stopReason(value: string | undefined): PiStop | undefined {
  switch (value) {
    case "stop":
    case "toolUse": return { reason: "completed" };
    case "length": return { reason: "limit" };
    case "aborted": return { reason: "interrupted" };
    case "error": return { reason: "error", error: "Pi turn failed" };
    default: return undefined;
  }
}

function stopReasonFromMessage(message: PiRecord | undefined): PiStop | undefined {
  if (!message) return undefined;
  const stop = stopReason(stringValue(message["stopReason"]));
  if (!stop) return undefined;
  const error = stringValue(message["errorMessage"]) ?? stop.error;
  return { ...stop, ...(error ? { error } : {}) };
}

/**
 * Per-message token counts are cumulative spend; the same message's total is
 * also what Pi treats as the context occupancy of the request that produced it.
 */
function usageFromAssistant(usage: PiRecord, state: PiTranslationState): Usage {
  const cost = recordValue(usage["cost"]);
  const input = numberValue(usage["input"]);
  const output = numberValue(usage["output"]);
  const cacheRead = numberValue(usage["cacheRead"]);
  const cacheWrite = numberValue(usage["cacheWrite"]);
  const total = numberValue(usage["totalTokens"])
    ?? sum(input, output, cacheRead, cacheWrite);
  return compactUsage({
    inputTokens: input,
    outputTokens: output,
    cachedInputTokens: cacheRead,
    contextUsed: total,
    contextWindow: state.contextWindow,
    costUSD: numberValue(cost?.["total"]),
  });
}

function sum(...values: (number | undefined)[]): number | undefined {
  const present = values.filter((value): value is number => value !== undefined);
  return present.length > 0 ? present.reduce((left, right) => left + right, 0) : undefined;
}

function usageFromStats(stats: PiRecord): Usage {
  const tokens = recordValue(stats["tokens"]);
  const context = recordValue(stats["contextUsage"]);
  return compactUsage({
    inputTokens: numberValue(tokens?.["input"]),
    outputTokens: numberValue(tokens?.["output"]),
    cachedInputTokens: numberValue(tokens?.["cacheRead"]),
    contextUsed: numberValue(context?.["tokens"]),
    contextWindow: numberValue(context?.["contextWindow"]),
    costUSD: numberValue(stats["cost"]),
  });
}

function addUsage(total: Usage, addition: Usage): Usage {
  return compactUsage({
    inputTokens: addOptional(total.inputTokens, addition.inputTokens),
    outputTokens: addOptional(total.outputTokens, addition.outputTokens),
    cachedInputTokens: addOptional(total.cachedInputTokens, addition.cachedInputTokens),
    reasoningTokens: addOptional(total.reasoningTokens, addition.reasoningTokens),
    contextUsed: addition.contextUsed ?? total.contextUsed,
    contextWindow: addition.contextWindow ?? total.contextWindow,
    costUSD: addOptional(total.costUSD, addition.costUSD),
  });
}

function addOptional(left: number | undefined, right: number | undefined): number | undefined {
  if (left === undefined && right === undefined) return undefined;
  return (left ?? 0) + (right ?? 0);
}

interface UsageCandidates {
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  cachedInputTokens?: number | undefined;
  reasoningTokens?: number | undefined;
  contextUsed?: number | undefined;
  contextWindow?: number | undefined;
  costUSD?: number | undefined;
}

function compactUsage(usage: UsageCandidates): Usage {
  return Object.fromEntries(
    Object.entries(usage).filter((entry): entry is [string, number] => entry[1] !== undefined),
  ) as Usage;
}

/** Undefined when the message has no text parts at all (e.g. tool calls only). */
function textFromMessage(message: PiRecord): string | undefined {
  const content = message["content"];
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const parts = content
    .map((part) => recordValue(part))
    .filter((part): part is PiRecord => part !== undefined && part["type"] === "text");
  if (parts.length === 0) return undefined;
  return parts.map((part) => stringValue(part["text"]) ?? "").join("");
}

function textFromToolResult(value: unknown): string | undefined {
  const result = recordValue(value);
  const content = result?.["content"];
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  return content
    .map((part) => recordValue(part))
    .filter((part): part is PiRecord => part !== undefined && part["type"] === "text")
    .map((part) => stringValue(part["text"]) ?? "")
    .join("");
}

function event(eventValue: PiNormalizedEvent): PiTranslation {
  return { kind: "event", event: eventValue };
}

function unknown(raw: unknown, nativeType: string | undefined): PiTranslation {
  return event({ type: "unknown", ...(nativeType ? { nativeType } : {}), raw });
}

export function recordValue(value: unknown): PiRecord | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as PiRecord
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanValue(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}
