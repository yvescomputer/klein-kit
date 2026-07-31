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
  text: string;
  reasoning: string;
  textCompleted: boolean;
  usage: Usage;
  currentProvider: string | undefined;
  pendingStopReason: StopReason | undefined;
  pendingError: string | undefined;
  toolOutput: Map<string, string>;
  toolCalls: Map<string, { name: string; args: PiRecord | undefined }>;
}

export function createPiTranslationState(): PiTranslationState {
  return {
    text: "",
    reasoning: "",
    textCompleted: false,
    usage: {},
    currentProvider: undefined,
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
    case "message_start":
      state.text = "";
      state.reasoning = "";
      state.textCompleted = false;
      state.pendingStopReason = undefined;
      state.pendingError = undefined;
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
    case "turn_end": {
      const stop = stopReasonFromMessage(recordValue(raw["message"]));
      if (stop?.reason) state.pendingStopReason = stop.reason;
      if (stop?.error) state.pendingError = stop.error;
      if (state.pendingStopReason === "error") {
        return [{ kind: "fail", message: state.pendingError ?? "Pi turn failed", raw }];
      }
      return [
        {
          kind: "complete",
          ...(state.pendingStopReason ? { stopReason: state.pendingStopReason } : {}),
          raw,
        },
      ];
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
    const model = recordValue(data["model"]);
    state.currentProvider = stringValue(model?.["provider"]);
    return [event(sessionStarted(data, raw))];
  }
  if (command === "get_session_stats" && data) {
    state.usage = usageFromStats(data);
    return [event({ type: "usage.updated", usage: { ...state.usage }, raw })];
  }
  if (command === "set_model") {
    const model = stringValue(data?.["modelId"]) ?? stringValue(data?.["id"]);
    if (model) return [event({ type: "model.changed", model, raw })];
  }
  if (command === "set_thinking_level") {
    const mode = stringValue(data?.["thinkingLevel"]) ?? stringValue(data?.["level"]);
    if (mode) return [event({ type: "mode.changed", mode, raw })];
  }
  return [unknown(raw, "response")];
}

function sessionStarted(data: PiRecord, raw: unknown): PiNormalizedEvent {
  const model = recordValue(data["model"]);
  const modelId = stringValue(model?.["id"]);
  const provider = stringValue(model?.["provider"]);
  const displayModel = modelId ? (provider ? `${provider}/${modelId}` : modelId) : undefined;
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
    case "text_end": {
      const text = stringValue(update["content"]) ?? state.text;
      state.text = text;
      state.textCompleted = true;
      return [event({ type: "message.completed", text, raw })];
    }
    case "thinking_delta": {
      const delta = stringValue(update["delta"]) ?? "";
      state.reasoning += delta;
      return [event({ type: "reasoning.delta", text: delta, raw })];
    }
    case "thinking_end": {
      const text = stringValue(update["content"]) ?? state.reasoning;
      state.reasoning = text;
      return [event({ type: "reasoning.completed", ...(text ? { text } : {}), raw })];
    }
    case "error": {
      const reason = stringValue(update["reason"]);
      state.pendingStopReason = reason === "aborted" ? "interrupted" : "error";
      state.pendingError = stringValue(update["error"])
        ?? stringValue(update["errorMessage"])
        ?? stringValue(recordValue(raw["message"])?.["errorMessage"])
        ?? `Pi generation ${reason ?? "failed"}`;
      return [event({ type: "notice", level: "error", message: state.pendingError, raw })];
    }
    case "done": {
      const reason = stringValue(update["reason"]);
      if (reason === "length") state.pendingStopReason = "limit";
      return [unknown(raw, `message_update.${updateType}`)];
    }
    default:
      return [unknown(raw, `message_update.${updateType}`)];
  }
}

function translateMessageEnd(raw: PiRecord, state: PiTranslationState): PiTranslation[] {
  const message = recordValue(raw["message"]);
  if (!message) return [unknown(raw, "message_end")];
  const translations: PiTranslation[] = [];
  const stop = stopReasonFromMessage(message);
  if (stop?.reason) state.pendingStopReason = stop.reason;
  if (stop?.error) state.pendingError = stop.error;

  if (stringValue(message["role"]) === "assistant") {
    const text = textFromMessage(message) ?? state.text;
    state.text = text;
    state.textCompleted = true;
    translations.push(event({ type: "message.completed", text, raw }));
  }
  const nativeUsage = recordValue(message["usage"]);
  if (nativeUsage) {
    state.usage = addUsage(state.usage, usageFromAssistant(nativeUsage));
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
  const request: PermissionRequest = {
    id,
    kind: kind === "shell" ? "shell" : kind === "file_edit" ? "file_edit" : kind === "file_read" ? "file_read" : "other",
    title: `Allow Pi tool ${toolName}`,
    ...(command ? { command } : {}),
    raw,
  };
  return [event({ type: "permission.requested", request, raw })];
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

function stopReasonFromMessage(
  message: PiRecord | undefined,
): { reason?: StopReason; error?: string } | undefined {
  if (!message) return undefined;
  const stopReason = stringValue(message["stopReason"]);
  if (stopReason === "length") return { reason: "limit" };
  if (stopReason === "aborted") {
    const error = stringValue(message["errorMessage"]);
    return { reason: "interrupted", ...(error ? { error } : {}) };
  }
  if (stopReason === "error") {
    return { reason: "error", error: stringValue(message["errorMessage"]) ?? "Pi turn failed" };
  }
  if (stopReason === "stop" || stopReason === "toolUse") return { reason: "completed" };
  return undefined;
}

function usageFromAssistant(usage: PiRecord): Usage {
  const cost = recordValue(usage["cost"]);
  return compactUsage({
    inputTokens: numberValue(usage["input"]),
    outputTokens: numberValue(usage["output"]),
    cachedInputTokens: numberValue(usage["cacheRead"]),
    costUSD: numberValue(cost?.["total"]),
  });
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

function textFromMessage(message: PiRecord): string | undefined {
  const content = message["content"];
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  return content
    .map((part) => recordValue(part))
    .filter((part): part is PiRecord => part !== undefined && part["type"] === "text")
    .map((part) => stringValue(part["text"]) ?? "")
    .join("");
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
