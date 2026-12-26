import type { AgentEventOf, AgentEventType, FileChange, ToolKind } from "../../types/events.js";
import type { Usage } from "../../types/session.js";
import { pathsEqual } from "../../internal/platform.js";

/**
 * One parsed `stream-json` line. Cursor documents that *"field additions may
 * occur over time in backward-compatible ways"*, so every field below is read
 * defensively and nothing is required. See `docs/research/cursor.md` §2.
 */
export type CursorRecord = Record<string, unknown>;

type Unstamped<T extends AgentEventType> = Omit<
  AgentEventOf<T>,
  "provider" | "sessionId" | "timestamp" | "turnId"
>;

/** What the translator produces: normalized events minus the envelope BaseSession stamps on. */
export type CursorEvent =
  | (Unstamped<"session.started"> & { raw: unknown })
  | (Unstamped<"message.delta"> & { raw: unknown })
  | (Unstamped<"message.completed"> & { raw: unknown })
  | (Unstamped<"reasoning.delta"> & { raw: unknown })
  | (Unstamped<"reasoning.completed"> & { raw: unknown })
  | (Unstamped<"tool.started"> & { raw: unknown })
  | (Unstamped<"tool.output"> & { raw: unknown })
  | (Unstamped<"tool.completed"> & { raw: unknown })
  | (Unstamped<"file.changed"> & { raw: unknown })
  | (Unstamped<"usage.updated"> & { raw: unknown })
  | Unstamped<"notice">
  | (Unstamped<"unknown"> & { raw: unknown });

export type CursorEmit = (event: CursorEvent) => void;

/**
 * What one turn's assistant records have said so far. Without
 * `--stream-partial-output` there are no deltas and each assistant record is
 * a whole message: the one before a tool call is the only carrier of that
 * text. And `result` repeats the turn's messages run together, so only what
 * follows them there is news: text no assistant record carried.
 */
export interface CursorTurnText {
  /** Deltas arrived since the last whole message, so a flush repeats them. */
  streamed: boolean;
  /** The whole messages emitted this turn, run together as `result` runs them. */
  said: string;
}

export function createCursorTurnText(): CursorTurnText {
  return { streamed: false, said: "" };
}

export interface CursorTranslateContext {
  /** Workspace klein-kit asked for; `system/init` echoing a different one is a notice. */
  cwd: string;
  /** The turn's text so far; one per turn, shared by all its records. */
  text: CursorTurnText;
  /** Receives the terminal `result` record so the session can end the turn. */
  onResult(result: CursorRecord): void;
}

/**
 * Cursor emits four assistant-event shapes and only one is a genuine delta;
 * concatenating the others double-counts the turn's text. The rule below is
 * the one Cursor staff published: a delta has `timestamp_ms` and no
 * `model_call_id`. Buffered pre-tool flushes carry both, and the end-of-turn
 * flush carries neither. `docs/research/cursor.md` §2.
 */
export function isCursorAssistantDelta(event: Readonly<CursorRecord>): boolean {
  return typeof event["timestamp_ms"] === "number" && !("model_call_id" in event);
}

/** Translate one native record. Never throws: anything unrecognized becomes `unknown`. */
export function translateCursorEvent(
  raw: CursorRecord,
  emit: CursorEmit,
  context: CursorTranslateContext,
): void {
  switch (stringField(raw, "type")) {
    case "system":
      translateInit(raw, emit, context);
      return;
    case "assistant":
      translateAssistant(raw, emit, context.text);
      return;
    case "tool_call":
      translateToolCall(raw, emit);
      return;
    case "usage": {
      const usage = extractUsage(recordField(raw, "usage") ?? raw);
      emit(hasUsage(usage) ? { type: "usage.updated", usage, raw } : unknownEvent(raw));
      return;
    }
    case "result":
      translateResult(raw, emit, context);
      return;
    case "thinking":
      translateThinking(raw, emit);
      return;
    case "retry":
      translateRetry(raw, emit);
      return;
    default:
      emit(unknownEvent(raw));
  }
}

/**
 * `thinking` records (CLI 2026.09+): `delta` carries text, `completed` carries
 * none — the block's text is only the concatenated deltas.
 */
function translateThinking(raw: CursorRecord, emit: CursorEmit): void {
  const subtype = stringField(raw, "subtype");
  const text = stringField(raw, "text");
  if (subtype === "delta" && text !== undefined) {
    emit({ type: "reasoning.delta", text, raw });
    return;
  }
  if (subtype === "completed") {
    emit({ type: "reasoning.completed", raw });
    return;
  }
  emit(unknownEvent(raw));
}

/** `retry` records: `starting` (with `attempt`) and `resuming` from a checkpoint. */
function translateRetry(raw: CursorRecord, emit: CursorEmit): void {
  const subtype = stringField(raw, "subtype");
  const attempt = typeof raw["attempt"] === "number" ? ` (attempt ${String(raw["attempt"])})` : "";
  if (subtype === "starting" || subtype === "resuming") {
    emit({
      type: "notice",
      level: "warning",
      message: subtype === "starting"
        ? `Cursor is retrying the request${attempt}`
        : "Cursor is resuming the turn from a checkpoint after a failure",
      raw,
    });
    return;
  }
  emit(unknownEvent(raw));
}

function translateInit(raw: CursorRecord, emit: CursorEmit, context: CursorTranslateContext): void {
  if (raw["subtype"] !== "init") {
    emit(unknownEvent(raw));
    return;
  }
  const nativeSessionId = stringField(raw, "session_id");
  const model = stringField(raw, "model");
  // init's permissionMode is Cursor's own ("default" in print mode), not a
  // Klein mode; it stays in raw.
  emit({
    type: "session.started",
    ...(nativeSessionId ? { nativeSessionId } : {}),
    ...(model ? { model } : {}),
    raw,
  });

  const nativeCwd = stringField(raw, "cwd");
  if (nativeCwd && !pathsEqual(nativeCwd, context.cwd)) {
    emit({
      type: "notice",
      level: "warning",
      message: `Cursor initialized in ${nativeCwd}, not the requested workspace ${context.cwd}`,
      raw,
    });
  }
  // klein-kit's premise is that the run reuses the machine's `agent login`;
  // say so out loud when Cursor reports it authenticated some other way.
  const apiKeySource = stringField(raw, "apiKeySource");
  if (apiKeySource && apiKeySource !== "login") {
    emit({
      type: "notice",
      level: "warning",
      message: `Cursor authenticated from ${apiKeySource}, not the machine's stored login`,
      raw,
    });
  }
}

function translateAssistant(raw: CursorRecord, emit: CursorEmit, state: CursorTurnText): void {
  const text = assistantText(raw);
  if (text === undefined) {
    emit(unknownEvent(raw));
    return;
  }
  if (isCursorAssistantDelta(raw)) {
    state.streamed = true;
    emit({ type: "message.delta", text, raw });
    return;
  }
  if ("timestamp_ms" in raw && state.streamed) {
    // Buffered pre-tool flush: the deltas around it already carried this text.
    emit({ type: "unknown", nativeType: "assistant.buffered_flush", raw });
    return;
  }
  // The end-of-turn flush, or without partial output a pre-tool message.
  state.streamed = false;
  state.said += text;
  emit({ type: "message.completed", text, raw });
}

function translateResult(
  raw: CursorRecord,
  emit: CursorEmit,
  context: CursorTranslateContext,
): void {
  const text = stringField(raw, "result");
  // An error result's text is the turn's failure, not a reply.
  if (text !== undefined && raw["is_error"] !== true) {
    const said = context.text.said;
    const rest = said && text.startsWith(said) ? text.slice(said.length) : text;
    if (rest.trim()) emit({ type: "message.completed", text: rest, raw });
  }
  const usage = extractUsage(recordField(raw, "usage"));
  if (hasUsage(usage)) emit({ type: "usage.updated", usage, raw });
  context.onResult(raw);
}

function translateToolCall(raw: CursorRecord, emit: CursorEmit): void {
  // Tool identity is the key inside `tool_call`, not a field, and the variant
  // set is open — a new tool must pass through, not break the parser.
  const toolCall = recordField(raw, "tool_call");
  const variant = toolCall && Object.keys(toolCall)[0];
  const payload = variant === undefined ? undefined : toolCall?.[variant];
  if (!variant || !isRecord(payload)) {
    emit(unknownEvent(raw));
    return;
  }

  const args = recordField(payload, "args");
  const toolId = toolCallId(raw, payload, args, variant);
  const kind = classifyCursorTool(variant);
  const subtype = stringField(raw, "subtype");
  if (subtype === "started") {
    emit({ type: "tool.started", tool: { id: toolId, name: variant, kind, input: args ?? payload }, raw });
    return;
  }
  if (subtype !== "completed") {
    emit(unknownEvent(raw));
    return;
  }

  const result = payload["result"];
  const output = toolOutput(result);
  if (output !== undefined) emit({ type: "tool.output", toolId, chunk: output, raw });
  const outcome = toolOutcome(result);
  emit({
    type: "tool.completed",
    toolId,
    outcome,
    ...(result !== undefined ? { result } : {}),
    raw,
  });

  // A canceled or failed edit never reached the working tree.
  if (kind === "file_edit" && outcome === "success") {
    const change = extractFileChange(variant, payload, args);
    if (change) emit({ type: "file.changed", changes: [change], raw });
  }
}

function toolCallId(
  raw: CursorRecord,
  payload: CursorRecord,
  args: CursorRecord | undefined,
  variant: string,
): string {
  return (
    stringField(raw, "call_id") ??
    stringField(payload, "toolCallId") ??
    stringField(args, "toolCallId") ??
    // Last resort: the variant name at least correlates started ↔ completed
    // for the call in flight, which a generated id never would.
    `cursor-${variant}`
  );
}

/**
 * Only `readToolCall` and `writeToolCall` are documented; the rest of the
 * taxonomy is community-observed and still growing, so classify by substring
 * rather than an exact table. Order matters — `searchReplaceToolCall` is an
 * edit, not a search.
 */
const TOOL_KINDS: ReadonlyArray<readonly [RegExp, ToolKind]> = [
  [/mcp/, "mcp"],
  [/task|subagent|agent/, "task"],
  [/web|fetch/, "web"],
  [/write|edit|patch|replace|delete|remove|create|move|rename/, "file_edit"],
  [/read|^ls|list/, "file_read"],
  [/grep|glob|search|find/, "search"],
  [/shell|bash|command|terminal|exec|run/, "shell"],
];

export function classifyCursorTool(variant: string): ToolKind {
  const name = variant.toLowerCase();
  for (const [pattern, kind] of TOOL_KINDS) {
    if (pattern.test(name)) return kind;
  }
  return "other";
}

function extractFileChange(
  variant: string,
  payload: CursorRecord,
  args: CursorRecord | undefined,
): FileChange | undefined {
  const result = recordField(payload, "result");
  const success = recordField(result, "success");
  const path =
    stringField(success, "path") ??
    stringField(args, "path") ??
    stringField(args, "filePath") ??
    stringField(payload, "path");
  if (!path) return undefined;

  const name = variant.toLowerCase();
  const kind: FileChange["kind"] = /delete|remove/.test(name)
    ? "delete"
    : /move|rename/.test(name)
      ? "rename"
      : success?.["isNewFile"] === true || args?.["isNewFile"] === true
        ? "create"
        : "modify";
  const fromPath =
    kind === "rename" ? (stringField(args, "oldPath") ?? stringField(args, "from")) : undefined;
  const diff = findDiff(success) ?? findDiff(result) ?? findDiff(args) ?? findDiff(payload);
  return {
    path,
    kind,
    ...(fromPath ? { fromPath } : {}),
    ...(diff ? { diff } : {}),
  };
}

function findDiff(value: CursorRecord | undefined): string | undefined {
  return (
    stringField(value, "diff") ??
    stringField(value, "unifiedDiff") ??
    stringField(value, "patch")
  );
}

/**
 * The failure arm of the `result` union is undocumented, so recognize the
 * failure markers first and only fall through to success — a masked error is
 * worse than an over-reported one.
 */
function toolOutcome(result: unknown): "success" | "error" | "canceled" {
  if (!isRecord(result)) return "success";
  if ("canceled" in result || "cancelled" in result) return "canceled";
  if ("error" in result || "failure" in result) return "error";
  if (result["is_error"] === true || result["success"] === false) return "error";
  return "success";
}

function toolOutput(result: unknown): string | undefined {
  if (result === undefined) return undefined;
  if (typeof result === "string") return result;
  if (isRecord(result)) {
    const arm = recordField(result, "success") ?? recordField(result, "error") ?? result;
    const text =
      stringField(arm, "content") ??
      stringField(arm, "output") ??
      stringField(arm, "stdout") ??
      stringField(arm, "message");
    if (text !== undefined) return text;
  }
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
}

function assistantText(raw: CursorRecord): string | undefined {
  const content = recordField(raw, "message")?.["content"];
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const part of content) {
    if (isRecord(part) && part["type"] === "text" && typeof part["text"] === "string") {
      parts.push(part["text"]);
    }
  }
  return parts.length > 0 ? parts.join("") : undefined;
}

/**
 * The terminal `result` carries `usage` (CLI 2026.09+: `inputTokens`,
 * `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, with input already net
 * of cache). The SDK's spellings are accepted as well.
 */
const USAGE_FIELDS: ReadonlyArray<readonly [keyof Usage, readonly string[]]> = [
  ["inputTokens", ["inputTokens", "input_tokens", "promptTokens", "prompt_tokens"]],
  ["outputTokens", ["outputTokens", "output_tokens", "completionTokens", "completion_tokens"]],
  ["cachedInputTokens", ["cachedInputTokens", "cached_input_tokens", "cacheReadTokens"]],
  ["reasoningTokens", ["reasoningTokens", "reasoning_tokens"]],
  ["contextUsed", ["contextUsed", "context_used"]],
  ["contextWindow", ["contextWindow", "context_window"]],
  ["costUSD", ["costUSD", "cost_usd"]],
];

export function extractUsage(value: unknown): Usage {
  if (!isRecord(value)) return {};
  const usage: Usage = {};
  for (const [key, aliases] of USAGE_FIELDS) {
    for (const alias of aliases) {
      const found = numberField(value, alias);
      if (found !== undefined) {
        assignUsage(usage, key, found);
        break;
      }
    }
  }
  return usage;
}

function assignUsage<K extends keyof Usage>(usage: Usage, key: K, value: number): void {
  usage[key] = value;
}

function hasUsage(usage: Usage): boolean {
  return Object.keys(usage).length > 0;
}

function unknownEvent(raw: CursorRecord): CursorEvent {
  const nativeType = describeNativeType(raw);
  return { type: "unknown", ...(nativeType ? { nativeType } : {}), raw };
}

function describeNativeType(raw: CursorRecord): string | undefined {
  const type = stringField(raw, "type");
  const subtype = stringField(raw, "subtype");
  if (!type) return subtype;
  return subtype ? `${type}.${subtype}` : type;
}

export function isRecord(value: unknown): value is CursorRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function recordField(record: CursorRecord | undefined, key: string): CursorRecord | undefined {
  const value = record?.[key];
  return isRecord(value) ? value : undefined;
}

function stringField(record: CursorRecord | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" ? value : undefined;
}

function numberField(record: CursorRecord, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
