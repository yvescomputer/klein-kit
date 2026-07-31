import type { AgentEvent, FileChange, SubagentInfo, TodoItem, ToolKind } from "../../types/events.js";
import type {
  PermissionKind,
  PermissionMode,
  PermissionRequest,
  PermissionResponse,
} from "../../types/permissions.js";
import type { Usage } from "../../types/session.js";

type WithoutEnvelope<T> = T extends unknown
  ? Omit<T, "provider" | "sessionId" | "timestamp" | "turnId">
  : never;

export type TranslatedOpencodeEvent = WithoutEnvelope<AgentEvent>;

interface UsageSnapshot {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  reasoningTokens: number;
  costUSD: number;
}

export interface OpencodeTranslatorState {
  readonly rootSessionId: string;
  readonly partTypes: Map<string, string>;
  readonly completedParts: Map<string, string>;
  readonly toolOutputs: Map<string, string>;
  readonly messageUsage: Map<string, UsageSnapshot>;
  readonly children: Map<string, SubagentInfo>;
  readonly completedChildren: Set<string>;
}

export interface OpencodeTranslation {
  events: TranslatedOpencodeEvent[];
  turn?: { kind: "complete"; raw: unknown } | { kind: "fail"; message: string; raw: unknown };
}

export interface OpencodeModel {
  providerID: string;
  modelID: string;
}

export type OpencodePermissionConfig =
  | "allow"
  | {
      bash: "allow" | "ask" | "deny";
      edit: "allow" | "ask" | "deny";
    };

export function createOpencodeTranslatorState(rootSessionId: string): OpencodeTranslatorState {
  return {
    rootSessionId,
    partTypes: new Map(),
    completedParts: new Map(),
    toolOutputs: new Map(),
    messageUsage: new Map(),
    children: new Map(),
    completedChildren: new Set(),
  };
}

/** OpenCode prompt bodies use an object even though config uses "provider/model". */
export function parseOpencodeModel(model: string): OpencodeModel {
  const separator = model.indexOf("/");
  if (separator <= 0 || separator === model.length - 1) {
    throw new Error(`OpenCode model must be in "provider/model" form, received "${model}"`);
  }
  return { providerID: model.slice(0, separator), modelID: model.slice(separator + 1) };
}

/** Native permission policy injected into both OpenCode-supported env/config surfaces. */
export function opencodePermissionConfig(mode: PermissionMode): OpencodePermissionConfig {
  switch (mode) {
    case "read-only":
      return { bash: "deny", edit: "deny" };
    case "ask":
      return { bash: "ask", edit: "ask" };
    case "accept-edits":
      return { bash: "ask", edit: "allow" };
    case "full-auto":
      return "allow";
  }
}

export function opencodePermissionResponse(response: PermissionResponse): "once" | "always" | "reject" {
  if (response.behavior === "deny") return "reject";
  return response.scope === "session" ? "always" : "once";
}

export function opencodePermissionResponseRequest(
  sessionId: string,
  permissionId: string,
  response: PermissionResponse,
): { path: string; body: { response: "once" | "always" | "reject" } } {
  return {
    path: `/session/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(permissionId)}`,
    body: { response: opencodePermissionResponse(response) },
  };
}

export function classifyOpencodeTool(name: string): ToolKind {
  const normalized = name.toLowerCase();
  if (normalized === "bash") return "shell";
  if (["edit", "write", "patch", "apply_patch"].includes(normalized)) return "file_edit";
  if (normalized === "read") return "file_read";
  if (["grep", "glob", "codesearch"].includes(normalized)) return "search";
  if (["webfetch", "websearch"].includes(normalized)) return "web";
  if (normalized === "task") return "task";
  if (normalized.startsWith("mcp")) return "mcp";
  return "other";
}

export function translateOpencodeEvent(
  raw: unknown,
  state: OpencodeTranslatorState,
): OpencodeTranslation {
  if (!isRecord(raw) || typeof raw["type"] !== "string" || !isRecord(raw["properties"])) {
    return { events: [{ type: "unknown", raw }] };
  }

  const nativeType = raw["type"];
  const properties = raw["properties"];
  const translation = translateKnownEvent(nativeType, properties, raw, state);
  if (translation.events.length === 0 && translation.turn === undefined) {
    translation.events.push({ type: "unknown", nativeType, raw });
  }
  return translation;
}

/** Translate the plain JSON returned by POST /session/{id}/message. */
export function translateOpencodeMessage(
  raw: unknown,
  state: OpencodeTranslatorState,
): OpencodeTranslation {
  if (!isRecord(raw)) return { events: [{ type: "unknown", raw }] };
  const events: TranslatedOpencodeEvent[] = [];
  let turn: OpencodeTranslation["turn"];

  if (isRecord(raw["info"])) {
    const infoTranslation = translateMessageInfo(raw["info"], raw, state);
    events.push(...infoTranslation.events);
    turn = infoTranslation.turn;
  }
  if (Array.isArray(raw["parts"])) {
    for (const part of raw["parts"]) events.push(...translatePart(part, raw, state));
  }
  if (events.length === 0 && turn === undefined) events.push({ type: "unknown", raw });
  return turn === undefined ? { events } : { events, turn };
}

function translateKnownEvent(
  nativeType: string,
  properties: Record<string, unknown>,
  raw: unknown,
  state: OpencodeTranslatorState,
): OpencodeTranslation {
  switch (nativeType) {
    case "message.part.updated": {
      const part = properties["part"];
      if (hasDifferentSession(part, state.rootSessionId)) {
        return { events: [{ type: "unknown", nativeType: "child.message.part.updated", raw }] };
      }
      return { events: translatePart(properties["part"], raw, state) };
    }
    case "message.part.delta":
      if (hasDifferentSession(properties, state.rootSessionId)) {
        return { events: [{ type: "unknown", nativeType: "child.message.part.delta", raw }] };
      }
      return { events: translatePartDelta(properties, raw, state) };
    case "message.updated": {
      const info = properties["info"];
      if (hasDifferentSession(info, state.rootSessionId)) {
        return { events: [{ type: "unknown", nativeType: "child.message.updated", raw }] };
      }
      return translateMessageInfo(properties["info"], raw, state);
    }
    case "permission.asked":
      if (hasDifferentSession(properties, state.rootSessionId)) {
        return { events: [{ type: "unknown", nativeType: "permission.asked", raw }] };
      }
      return { events: translatePermission(properties, raw) };
    case "todo.updated":
      if (hasDifferentSession(properties, state.rootSessionId)) {
        return { events: [{ type: "unknown", nativeType: "todo.updated", raw }] };
      }
      return { events: [todoEvent(properties["todos"], raw)] };
    case "session.created":
    case "session.updated":
      return { events: translateSessionInfo(properties["info"], nativeType, raw, state) };
    case "session.idle":
      return translateSessionIdle(properties, raw, state);
    case "session.error":
      return translateSessionError(properties, raw, state);
    case "session.diff":
      if (hasDifferentSession(properties, state.rootSessionId)) {
        return { events: [{ type: "unknown", nativeType, raw }] };
      }
      return { events: translateFileDiffs(properties["diff"], raw, nativeType) };
    case "file.edited": {
      const file = properties["file"];
      return typeof file === "string"
        ? { events: [{ type: "file.changed", changes: [{ path: file, kind: "modify" }], raw }] }
        : { events: [{ type: "unknown", nativeType, raw }] };
    }
    default:
      return { events: [{ type: "unknown", nativeType, raw }] };
  }
}

function translatePart(
  value: unknown,
  raw: unknown,
  state: OpencodeTranslatorState,
): TranslatedOpencodeEvent[] {
  if (!isRecord(value) || typeof value["type"] !== "string") {
    return [{ type: "unknown", nativeType: "message.part.updated", raw }];
  }
  const part = value;
  const partType = stringValue(part["type"]) as string;
  const partId = stringValue(part["id"]);
  if (partId) state.partTypes.set(partId, partType);

  switch (partType) {
    case "text":
      return translateTextPart(part, partId, raw, state, false);
    case "reasoning":
      return translateTextPart(part, partId, raw, state, true);
    case "tool":
      return translateToolPart(part, raw, state);
    // These are meaningful native markers without a normalized equivalent.
    case "file":
    case "subtask":
    case "step-start":
    case "step-finish":
    case "snapshot":
    case "patch":
    case "agent":
    case "retry":
    case "compaction":
      return [{ type: "unknown", nativeType: `part.${partType}`, raw }];
    default:
      return [{ type: "unknown", nativeType: `part.${partType}`, raw }];
  }
}

function translateTextPart(
  part: Record<string, unknown>,
  partId: string | undefined,
  raw: unknown,
  state: OpencodeTranslatorState,
  reasoning: boolean,
): TranslatedOpencodeEvent[] {
  const text = stringValue(part["text"]) ?? "";
  const time = isRecord(part["time"]) ? part["time"] : undefined;
  const completed = (time !== undefined && typeof time["end"] === "number") || text.length > 0;

  if (completed && partId) {
    if (state.completedParts.get(partId) === text) return [];
    state.completedParts.set(partId, text);
  }
  if (reasoning) {
    return completed
      ? [{ type: "reasoning.completed", ...(text ? { text } : {}), raw }]
      : [{ type: "reasoning.delta", text, raw }];
  }
  return completed
    ? [{ type: "message.completed", text, raw }]
    : [{ type: "message.delta", text, raw }];
}

function translatePartDelta(
  properties: Record<string, unknown>,
  raw: unknown,
  state: OpencodeTranslatorState,
): TranslatedOpencodeEvent[] {
  const partId = stringValue(properties["partID"]);
  const delta = stringValue(properties["delta"]);
  if (!partId || delta === undefined || properties["field"] !== "text") {
    return [{ type: "unknown", nativeType: "message.part.delta", raw }];
  }
  const partType = state.partTypes.get(partId);
  if (partType === "reasoning") return [{ type: "reasoning.delta", text: delta, raw }];
  if (partType === "text") return [{ type: "message.delta", text: delta, raw }];
  return [{ type: "unknown", nativeType: "message.part.delta", raw }];
}

function translateToolPart(
  part: Record<string, unknown>,
  raw: unknown,
  translatorState: OpencodeTranslatorState,
): TranslatedOpencodeEvent[] {
  const callId = stringValue(part["callID"]) ?? stringValue(part["id"]);
  const name = stringValue(part["tool"]);
  const toolState = isRecord(part["state"]) ? part["state"] : undefined;
  if (!callId || !name || !toolState || typeof toolState["status"] !== "string") {
    return [{ type: "unknown", nativeType: "part.tool", raw }];
  }

  const kind = classifyOpencodeTool(name);
  const input = toolState["input"] ?? {};
  const title = stringValue(toolState["title"])
    ?? (isRecord(toolState["metadata"])
      ? stringValue(toolState["metadata"]["description"])
      : undefined);
  const tool = {
    id: callId,
    name,
    kind,
    input,
    ...(title !== undefined ? { title } : {}),
  };
  const status = toolState["status"];
  const events: TranslatedOpencodeEvent[] = [];

  if (status === "pending" || status === "running") {
    events.push({ type: "tool.started", tool, raw });
    const output = isRecord(toolState["metadata"])
      ? stringValue(toolState["metadata"]["output"])
      : undefined;
    const chunk = output === undefined ? undefined : newOutputChunk(callId, output, translatorState);
    if (chunk !== undefined) events.push({ type: "tool.output", toolId: callId, chunk, raw });
    return events;
  }

  if (status === "completed") {
    const output = stringValue(toolState["output"]);
    const chunk = output === undefined ? undefined : newOutputChunk(callId, output, translatorState);
    if (chunk !== undefined) events.push({ type: "tool.output", toolId: callId, chunk, raw });
    events.push({ type: "tool.completed", toolId: callId, outcome: "success", result: toolState, raw });

    if (kind === "file_edit") {
      const changes = fileChangesFromTool(name, toolState);
      if (changes.length > 0) events.push({ type: "file.changed", changes, raw });
    }
    if (name.toLowerCase() === "todowrite") events.push(todoEvent(todosFromTool(toolState), raw));
    return events;
  }

  if (status === "error") {
    events.push({ type: "tool.completed", toolId: callId, outcome: "error", result: toolState, raw });
    return events;
  }

  return [{ type: "unknown", nativeType: `tool.${status}`, raw }];
}

function newOutputChunk(
  callId: string,
  output: string,
  state: OpencodeTranslatorState,
): string | undefined {
  const hadPrevious = state.toolOutputs.has(callId);
  const previous = state.toolOutputs.get(callId) ?? "";
  state.toolOutputs.set(callId, output);
  if (hadPrevious && output === previous) return undefined;
  return output.startsWith(previous) ? output.slice(previous.length) : output;
}

function translateMessageInfo(
  value: unknown,
  raw: unknown,
  state: OpencodeTranslatorState,
): OpencodeTranslation {
  if (!isRecord(value)) return { events: [{ type: "unknown", nativeType: "message.updated", raw }] };
  if (value["role"] !== "assistant") {
    return { events: [{ type: "unknown", nativeType: "message.updated", raw }] };
  }

  const events: TranslatedOpencodeEvent[] = [];
  const messageId = stringValue(value["id"]);
  const snapshot = usageSnapshot(value);
  if (messageId && snapshot) {
    const previous = state.messageUsage.get(messageId);
    if (!previous || !sameUsage(previous, snapshot)) {
      state.messageUsage.set(messageId, snapshot);
      events.push({ type: "usage.updated", usage: aggregateUsage(state.messageUsage), raw });
    }
  }

  if (value["error"] !== undefined) {
    const message = errorMessage(value["error"]);
    events.push({ type: "session.error", error: { message }, raw });
    return { events, turn: { kind: "fail", message, raw } };
  }
  if (events.length === 0) events.push({ type: "unknown", nativeType: "message.updated", raw });
  return { events };
}

function translatePermission(
  properties: Record<string, unknown>,
  raw: unknown,
): TranslatedOpencodeEvent[] {
  const id = stringValue(properties["id"]);
  const permission = stringValue(properties["permission"]);
  if (!id || !permission) return [{ type: "unknown", nativeType: "permission.asked", raw }];

  const patterns = stringArray(properties["patterns"]);
  const request: PermissionRequest = {
    id,
    kind: classifyPermission(permission),
    title: patterns.length > 0 ? `${permission}: ${patterns.join(", ")}` : permission,
    ...(permission === "bash" && patterns[0] !== undefined ? { command: patterns[0] } : {}),
    ...(permission === "edit" && patterns.length > 0
      ? { changes: patterns.map((path) => ({ path, kind: "modify" as const })) }
      : {}),
    raw: properties,
  };
  return [{ type: "permission.requested", request, raw }];
}

function classifyPermission(permission: string): PermissionKind {
  const key = permission.toLowerCase();
  if (key === "bash") return "shell";
  if (["edit", "write", "patch", "apply_patch"].includes(key)) return "file_edit";
  if (["read", "glob", "grep", "list", "external_directory"].includes(key)) return "file_read";
  if (["webfetch", "websearch", "codesearch"].includes(key)) return "network";
  if (key.startsWith("mcp")) return "mcp";
  return "other";
}

function translateSessionInfo(
  value: unknown,
  nativeType: string,
  raw: unknown,
  state: OpencodeTranslatorState,
): TranslatedOpencodeEvent[] {
  if (!isRecord(value) || typeof value["id"] !== "string") {
    return [{ type: "unknown", nativeType, raw }];
  }
  const sessionId = value["id"];
  if (sessionId === state.rootSessionId && nativeType === "session.created") {
    return [{ type: "session.started", nativeSessionId: sessionId, raw }];
  }
  if (value["parentID"] !== state.rootSessionId || state.children.has(sessionId)) {
    return [{ type: "unknown", nativeType, raw }];
  }

  const title = stringValue(value["title"]);
  const nameMatch = title?.match(/\(@([^\s)]+) subagent\)/);
  const subagent: SubagentInfo = {
    id: sessionId,
    native: true,
    ...(nameMatch?.[1] ? { name: nameMatch[1] } : {}),
    ...(title ? { task: title } : {}),
  };
  state.children.set(sessionId, subagent);
  return [{ type: "subagent.started", subagent, raw }];
}

function translateSessionIdle(
  properties: Record<string, unknown>,
  raw: unknown,
  state: OpencodeTranslatorState,
): OpencodeTranslation {
  const sessionId = stringValue(properties["sessionID"]);
  if (sessionId === state.rootSessionId) return { events: [], turn: { kind: "complete", raw } };
  if (sessionId) {
    const child = state.children.get(sessionId);
    if (child && !state.completedChildren.has(sessionId)) {
      state.completedChildren.add(sessionId);
      return {
        events: [{ type: "subagent.completed", subagent: child, outcome: "success", raw }],
      };
    }
  }
  return { events: [{ type: "unknown", nativeType: "session.idle", raw }] };
}

function translateSessionError(
  properties: Record<string, unknown>,
  raw: unknown,
  state: OpencodeTranslatorState,
): OpencodeTranslation {
  const message = errorMessage(properties["error"]);
  const sessionId = stringValue(properties["sessionID"]);
  if (sessionId && sessionId !== state.rootSessionId) {
    const child = state.children.get(sessionId);
    if (child && !state.completedChildren.has(sessionId)) {
      state.completedChildren.add(sessionId);
      return {
        events: [{ type: "subagent.completed", subagent: child, outcome: "error", raw }],
      };
    }
    return { events: [{ type: "unknown", nativeType: "session.error", raw }] };
  }
  return {
    events: [{ type: "session.error", error: { message }, raw }],
    turn: { kind: "fail", message, raw },
  };
}

function todoEvent(value: unknown, raw: unknown): TranslatedOpencodeEvent {
  const todos = Array.isArray(value) ? value.map(todoItem).filter(isDefined) : [];
  return { type: "todo.updated", todos, raw };
}

function todoItem(value: unknown): TodoItem | undefined {
  if (!isRecord(value)) return undefined;
  const text = stringValue(value["content"]) ?? stringValue(value["text"]);
  if (!text) return undefined;
  const statusValue = stringValue(value["status"]);
  const status = statusValue === "in_progress"
    ? "in_progress"
    : statusValue === "completed" || statusValue === "cancelled"
      ? "completed"
      : "pending";
  return { text, status, ...(typeof value["id"] === "string" ? { id: value["id"] } : {}) };
}

function todosFromTool(toolState: Record<string, unknown>): unknown {
  const metadata = isRecord(toolState["metadata"]) ? toolState["metadata"] : undefined;
  if (metadata && Array.isArray(metadata["todos"])) return metadata["todos"];
  const input = isRecord(toolState["input"]) ? toolState["input"] : undefined;
  return input?.["todos"];
}

function translateFileDiffs(
  value: unknown,
  raw: unknown,
  nativeType: string,
): TranslatedOpencodeEvent[] {
  if (!Array.isArray(value)) return [{ type: "unknown", nativeType, raw }];
  const changes = value.map(fileChangeFromDiff).filter(isDefined);
  return changes.length > 0
    ? [{ type: "file.changed", changes, raw }]
    : [{ type: "unknown", nativeType, raw }];
}

function fileChangeFromDiff(value: unknown): FileChange | undefined {
  if (!isRecord(value)) return undefined;
  const path = stringValue(value["file"])
    ?? stringValue(value["path"])
    ?? stringValue(value["after"])
    ?? stringValue(value["before"]);
  if (!path) return undefined;
  const status = stringValue(value["status"]);
  const kind = status === "added" || status === "create"
    ? "create"
    : status === "deleted" || status === "delete"
      ? "delete"
      : "modify";
  const diff = stringValue(value["diff"]);
  return { path, kind, ...(diff !== undefined ? { diff } : {}) };
}

function fileChangesFromTool(name: string, toolState: Record<string, unknown>): FileChange[] {
  const input = isRecord(toolState["input"]) ? toolState["input"] : {};
  const metadata = isRecord(toolState["metadata"]) ? toolState["metadata"] : {};
  if (Array.isArray(metadata["files"])) {
    const changes = metadata["files"].map(fileChangeFromDiff).filter(isDefined);
    if (changes.length > 0) return changes;
  }
  const path = stringValue(input["filePath"])
    ?? stringValue(input["filepath"])
    ?? stringValue(input["path"])
    ?? stringValue(input["file"]);
  if (!path) {
    const patch = stringValue(input["patchText"])
      ?? stringValue(input["patch"])
      ?? stringValue(input["diff"]);
    return patch === undefined ? [] : fileChangesFromPatch(patch);
  }
  const diff = stringValue(metadata["diff"]);
  return [{
    path,
    kind: name.toLowerCase() === "write" ? "modify" : "modify",
    ...(diff !== undefined ? { diff } : {}),
  }];
}

function fileChangesFromPatch(patch: string): FileChange[] {
  const changes = new Map<string, FileChange>();
  for (const line of patch.split("\n")) {
    const marker = line.match(/^\*\*\* (Add|Update|Delete) File: (.+)$/);
    if (marker?.[1] && marker[2]) {
      const kind = marker[1] === "Add" ? "create" : marker[1] === "Delete" ? "delete" : "modify";
      changes.set(marker[2], { path: marker[2], kind, diff: patch });
      continue;
    }
    const unified = line.match(/^\+\+\+ b\/(.+)$/);
    if (unified?.[1] && unified[1] !== "/dev/null") {
      changes.set(unified[1], { path: unified[1], kind: "modify", diff: patch });
    }
  }
  return [...changes.values()];
}

function usageSnapshot(info: Record<string, unknown>): UsageSnapshot | undefined {
  if (!isRecord(info["tokens"])) return undefined;
  const tokens = info["tokens"];
  const cache = isRecord(tokens["cache"]) ? tokens["cache"] : {};
  return {
    inputTokens: numberValue(tokens["input"]),
    outputTokens: numberValue(tokens["output"]),
    reasoningTokens: numberValue(tokens["reasoning"]),
    cachedInputTokens: numberValue(cache["read"]),
    costUSD: numberValue(info["cost"]),
  };
}

function sameUsage(left: UsageSnapshot, right: UsageSnapshot): boolean {
  return left.inputTokens === right.inputTokens
    && left.outputTokens === right.outputTokens
    && left.cachedInputTokens === right.cachedInputTokens
    && left.reasoningTokens === right.reasoningTokens
    && left.costUSD === right.costUSD;
}

function aggregateUsage(messages: Map<string, UsageSnapshot>): Usage {
  const usage: Required<Pick<Usage,
    "inputTokens" | "outputTokens" | "cachedInputTokens" | "reasoningTokens" | "costUSD">> = {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    reasoningTokens: 0,
    costUSD: 0,
  };
  for (const message of messages.values()) {
    usage.inputTokens += message.inputTokens;
    usage.outputTokens += message.outputTokens;
    usage.cachedInputTokens += message.cachedInputTokens;
    usage.reasoningTokens += message.reasoningTokens;
    usage.costUSD += message.costUSD;
  }
  return usage;
}

function errorMessage(value: unknown): string {
  if (isRecord(value)) {
    if (isRecord(value["data"]) && typeof value["data"]["message"] === "string") {
      return value["data"]["message"];
    }
    if (typeof value["message"] === "string") return value["message"];
    if (typeof value["name"] === "string") return value["name"];
  }
  return value === undefined ? "OpenCode session failed" : String(value);
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberValue(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasDifferentSession(value: unknown, rootSessionId: string): boolean {
  return isRecord(value)
    && typeof value["sessionID"] === "string"
    && value["sessionID"] !== rootSessionId;
}

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined;
}
