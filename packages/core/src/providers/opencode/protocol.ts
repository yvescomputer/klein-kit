import type { AgentEvent, ChecklistItem, FileChange, SubagentInfo, ToolKind } from "../../types/events.js";
import type {
  PermissionKind,
  PermissionMode,
  PermissionQuestion,
  PermissionRequest,
  PermissionResponse,
} from "../../types/permissions.js";
import type { StopReason } from "../../types/session.js";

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
  readonly startedTools: Set<string>;
  readonly toolOutputs: Map<string, string>;
  readonly messageUsage: Map<string, UsageSnapshot>;
  readonly children: Map<string, SubagentInfo>;
  readonly completedChildren: Set<string>;
  readonly seenPermissions: Set<string>;
  readonly seenQuestions: Set<string>;
  /** Role per message id, from `message.updated`: user text parts are not replies. */
  readonly messageRoles: Map<string, string>;
  /** Edit tools in flight, the root's or a subagent's; their `file.edited` echo is reported by the tool part. */
  readonly runningEditTools: Set<string>;
  /** Each subagent's latest finished reply, which becomes its card's summary. */
  readonly childReplies: Map<string, string>;
  /** Last usage total emitted, so a new zero-token message does not re-announce it. */
  lastUsage: UsageSnapshot | undefined;
  /**
   * The run has already ended the turn. OpenCode reports one failure (or a
   * Stop) twice, as `session.error` and on the message, and then goes idle;
   * those trailers must not end the next queued turn too. Cleared once the
   * next prompt is under way.
   */
  turnSettled: boolean;
  /** The failure that settled the turn, so its second report is recognized. */
  settledError: string | undefined;
  /**
   * A prompt was posted and its run has not shown up yet. A run that fails
   * before storing the user message reports only a `session.error`, which
   * must fail this turn rather than pass for the last run's trailer.
   */
  awaitingRun: boolean;
  /** The newest prompt's message id: an error on a reply to an older one is stale. */
  latestPrompt: string | undefined;
}

export interface OpencodeTranslation {
  events: TranslatedOpencodeEvent[];
  turn?:
    | { kind: "complete"; stopReason?: StopReason; raw: unknown }
    | { kind: "fail"; message: string; raw: unknown };
  /** A request OpenCode no longer waits on, and how it was settled. */
  settled?: {
    requestId: string;
    behavior: "allow" | "deny";
    answers?: Record<string, string[]>;
    /** How long a permission's allow lasts: "always" holds for the whole chat. */
    scope?: "once" | "session";
  };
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
    startedTools: new Set(),
    toolOutputs: new Map(),
    messageUsage: new Map(),
    children: new Map(),
    completedChildren: new Set(),
    seenPermissions: new Set(),
    seenQuestions: new Set(),
    messageRoles: new Map(),
    runningEditTools: new Set(),
    childReplies: new Map(),
    lastUsage: undefined,
    turnSettled: false,
    settledError: undefined,
    awaitingRun: false,
    latestPrompt: undefined,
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
export const OPENCODE_ALWAYS_ASK_PERMISSION: OpencodePermissionConfig = {
  bash: "ask",
  edit: "ask",
};

export function arbitrateOpencodePermission(
  mode: PermissionMode,
  kind: PermissionKind,
): "allow" | "deny" | undefined {
  // Only the user can answer a question, whatever the mode.
  if (kind === "question") return undefined;
  if (mode === "full-auto") return "allow";
  if (mode === "read-only" && (kind === "shell" || kind === "file_edit")) return "deny";
  if (mode === "accept-edits" && kind === "file_edit") return "allow";
  return undefined;
}

interface OpencodePermissionReply {
  path: string;
  body: { reply: "once" | "always" | "reject"; message?: string };
}

/**
 * `POST /permission/{requestID}/reply` rather than the deprecated
 * session-scoped route: it is keyed only by request id, so it also answers
 * requests raised by subagent sessions. `message` reaches the model verbatim
 * in the rejected tool call's error.
 */
export function opencodePermissionResponseRequest(
  permissionId: string,
  response: PermissionResponse,
): OpencodePermissionReply {
  const reply = response.behavior === "deny"
    ? "reject"
    : response.scope === "session" ? "always" : "once";
  return {
    path: `/permission/${encodeURIComponent(permissionId)}/reply`,
    body: { reply, ...(response.message !== undefined ? { message: response.message } : {}) },
  };
}

interface OpencodeQuestionReply {
  path: string;
  body?: { answers: string[][] };
}

/**
 * A question is answered on its own route: the picked labels per question, in
 * the order asked, or a rejection, which the model sees as the user declining.
 */
export function opencodeQuestionResponseRequest(
  request: PermissionRequest,
  response: PermissionResponse,
): OpencodeQuestionReply {
  const id = encodeURIComponent(request.id);
  if (response.behavior === "deny") return { path: `/question/${id}/reject` };
  return {
    path: `/question/${id}/reply`,
    body: { answers: (request.questions ?? []).map((question) => response.answers?.[question.id] ?? []) },
  };
}

/**
 * Zero-quadratic stateful SSE frame decoder. Scans only newly arriving bytes
 * and accumulates incomplete lines in a chunk array so multi-megabyte SSE
 * payloads arriving in small chunks stay strictly O(N).
 */
export class SseFrameDecoder {
  readonly #lineParts: string[] = [];
  readonly #dataLines: string[] = [];
  #pendingCr = false;

  push(chunk: string): string[] {
    const frames: string[] = [];
    if (chunk.length === 0) return frames;

    let pos = 0;
    if (this.#pendingCr) {
      this.#pendingCr = false;
      this.#finishLine(frames);
      if (chunk.charCodeAt(0) === 10) pos = 1;
    }

    const trailingCr = chunk.length > pos && chunk.charCodeAt(chunk.length - 1) === 13;
    const limit = trailingCr ? chunk.length - 1 : chunk.length;

    // Fast path: no CR in this chunk (standard LF-delimited SSE).
    if (chunk.indexOf("\r", pos) < 0 || chunk.indexOf("\r", pos) >= limit) {
      let nl = chunk.indexOf("\n", pos);
      while (nl >= 0 && nl < limit) {
        this.#consumeSegment(chunk, pos, nl, frames);
        pos = nl + 1;
        nl = chunk.indexOf("\n", pos);
      }
      if (pos < limit) {
        this.#lineParts.push(pos === 0 && limit === chunk.length ? chunk : chunk.slice(pos, limit));
      }
    } else {
      let start = pos;
      for (let i = pos; i < limit; i++) {
        const code = chunk.charCodeAt(i);
        if (code === 10) {
          this.#consumeSegment(chunk, start, i, frames);
          start = i + 1;
        } else if (code === 13) {
          this.#consumeSegment(chunk, start, i, frames);
          if (i + 1 < limit && chunk.charCodeAt(i + 1) === 10) i++;
          start = i + 1;
        }
      }
      if (start < limit) {
        this.#lineParts.push(chunk.slice(start, limit));
      }
    }

    if (trailingCr) this.#pendingCr = true;
    return frames;
  }

  #consumeSegment(chunk: string, start: number, end: number, frames: string[]): void {
    if (this.#lineParts.length === 0) {
      if (start === end) {
        this.#emitFrame(frames);
      } else {
        this.#handleLine(chunk.slice(start, end));
      }
      return;
    }
    if (end > start) this.#lineParts.push(chunk.slice(start, end));
    this.#finishLine(frames);
  }

  #finishLine(frames: string[]): void {
    if (this.#lineParts.length === 0) {
      this.#emitFrame(frames);
      return;
    }
    const line = this.#lineParts.length === 1 ? this.#lineParts[0]! : this.#lineParts.join("");
    this.#lineParts.length = 0;
    if (line.length === 0) this.#emitFrame(frames);
    else this.#handleLine(line);
  }

  #handleLine(line: string): void {
    if (line.startsWith("data:")) {
      this.#dataLines.push(line.charCodeAt(5) === 32 ? line.slice(6) : line.slice(5));
    }
  }

  #emitFrame(frames: string[]): void {
    if (this.#dataLines.length === 0) return;
    const payload = this.#dataLines.length === 1 ? this.#dataLines[0]! : this.#dataLines.join("\n");
    this.#dataLines.length = 0;
    if (payload) frames.push(payload);
  }
}

/**
 * Split accumulated SSE bytes into complete frames' `data` payloads, returning
 * the unconsumed tail. OpenCode sends bare `data:` lines with no `event:` or
 * `id:` field, so the payload is the whole frame.
 */
export function splitSseFrames(pending: string): { data: string[]; rest: string } {
  // Keep a terminal CR buffered: it may be the first byte of CRLF split across
  // two chunks. Normalizing it early would turn the following LF into a second
  // newline and falsely end the frame.
  const trailingCarriageReturn = pending.endsWith("\r");
  const complete = trailingCarriageReturn ? pending.slice(0, -1) : pending;
  const normalized = complete.includes("\r")
    ? complete.replaceAll("\r\n", "\n").replaceAll("\r", "\n")
    : complete;

  let sep = normalized.indexOf("\n\n");
  if (sep < 0) {
    return { data: [], rest: trailingCarriageReturn ? `${normalized}\r` : normalized };
  }

  const data: string[] = [];
  let start = 0;
  while (sep >= 0) {
    const payload = extractSseData(normalized, start, sep);
    if (payload) data.push(payload);
    start = sep + 2;
    sep = normalized.indexOf("\n\n", start);
  }
  const tail = start < normalized.length ? normalized.slice(start) : "";
  return { data, rest: trailingCarriageReturn ? `${tail}\r` : tail };
}

function extractSseData(text: string, frameStart: number, frameEnd: number): string {
  let lineStart = frameStart;
  let first: string | undefined;
  let parts: string[] | undefined;
  while (lineStart <= frameEnd) {
    let lineEnd = text.indexOf("\n", lineStart);
    if (lineEnd < 0 || lineEnd > frameEnd) lineEnd = frameEnd;
    if (
      lineEnd - lineStart >= 5
      && text.charCodeAt(lineStart) === 100 // 'd'
      && text.startsWith("data:", lineStart)
    ) {
      const valueStart = lineEnd - lineStart >= 6 && text.charCodeAt(lineStart + 5) === 32
        ? lineStart + 6
        : lineStart + 5;
      const value = text.slice(valueStart, lineEnd);
      if (first === undefined) {
        first = value;
      } else {
        if (parts === undefined) parts = [first];
        parts.push(value);
      }
    }
    if (lineEnd === frameEnd) break;
    lineStart = lineEnd + 1;
  }
  if (parts !== undefined) return parts.join("\n");
  return first ?? "";
}

/** The server's readiness line on stdout; the port is chosen by the OS (`--port=0`). */
export function parseOpencodeServerUrl(stdout: string): string | undefined {
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("opencode server listening")) continue;
    const match = line.match(/on\s+(https?:\/\/\S+)/);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

/** `GET /session/status` lists only non-idle sessions; absence means idle. */
export function opencodeSessionBusy(status: unknown, sessionId: string): boolean {
  if (!isRecord(status)) return false;
  const entry = status[sessionId];
  return entry !== undefined && !(isRecord(entry) && entry["type"] === "idle");
}

/**
 * `GET /permission` after an SSE reconnect. Requests whose `permission.asked`
 * frame arrived before the gap are already pending with the caller, so only
 * unseen ids are surfaced — an unanswered request deadlocks the turn.
 */
export function translateOpencodePermissions(
  raw: unknown,
  state: OpencodeTranslatorState,
): OpencodeTranslation {
  if (!Array.isArray(raw)) return { events: [] };
  const events: TranslatedOpencodeEvent[] = [];
  for (const entry of raw) {
    if (isRecord(entry)) events.push(...translatePermission(entry, entry, state));
  }
  return { events };
}

/** `GET /question` after an SSE reconnect, for the same reason as permissions. */
export function translateOpencodeQuestions(
  raw: unknown,
  state: OpencodeTranslatorState,
): OpencodeTranslation {
  if (!Array.isArray(raw)) return { events: [] };
  const events: TranslatedOpencodeEvent[] = [];
  for (const entry of raw) {
    if (isRecord(entry)) events.push(...translateQuestion(entry, entry, state));
  }
  return { events };
}

const OPENCODE_EDIT_TOOLS = new Set(["edit", "write", "patch", "apply_patch"]);
const OPENCODE_SEARCH_TOOLS = new Set(["grep", "glob", "codesearch"]);
const OPENCODE_WEB_TOOLS = new Set(["webfetch", "websearch"]);

export function classifyOpencodeTool(name: string): ToolKind {
  const normalized = name.toLowerCase();
  if (normalized === "bash") return "shell";
  if (OPENCODE_EDIT_TOOLS.has(normalized)) return "file_edit";
  if (normalized === "read") return "file_read";
  if (OPENCODE_SEARCH_TOOLS.has(normalized)) return "search";
  if (OPENCODE_WEB_TOOLS.has(normalized)) return "web";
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

function translateKnownEvent(
  nativeType: string,
  properties: Record<string, unknown>,
  raw: unknown,
  state: OpencodeTranslatorState,
): OpencodeTranslation {
  switch (nativeType) {
    // A subagent's activity fills its card; a session we never saw start (a
    // subagent's own subagent) stays out, as does its usage.
    case "message.part.updated": {
      const part = properties["part"];
      if (hasDifferentSession(part, state.rootSessionId)) {
        const child = childSession(part, state);
        if (child === undefined) {
          return { events: [{ type: "unknown", nativeType: "child.message.part.updated", raw }] };
        }
        return { events: scoped(translatePart(part, raw, state, child), child) };
      }
      return { events: translatePart(properties["part"], raw, state) };
    }
    case "message.part.delta":
      if (hasDifferentSession(properties, state.rootSessionId)) {
        const child = childSession(properties, state);
        if (child === undefined) {
          return { events: [{ type: "unknown", nativeType: "child.message.part.delta", raw }] };
        }
        return { events: scoped(translatePartDelta(properties, raw, state), child) };
      }
      return { events: translatePartDelta(properties, raw, state) };
    case "message.updated": {
      const info = properties["info"];
      if (hasDifferentSession(info, state.rootSessionId)) {
        // Only the role: it keeps the subagent's prompt out of its replies.
        const id = isRecord(info) ? stringValue(info["id"]) : undefined;
        const role = isRecord(info) ? stringValue(info["role"]) : undefined;
        if (id && role) state.messageRoles.set(id, role);
        return { events: [{ type: "unknown", nativeType: "child.message.updated", raw }] };
      }
      return translateMessageInfo(properties["info"], raw, state);
    }
    // Not filtered by session: subagents share this stream, and a request left
    // unanswered blocks the tool call — and with it the whole turn.
    case "permission.asked":
      return { events: translatePermission(properties, raw, state) };
    case "question.asked":
    case "question.v2.asked":
      return { events: translateQuestion(properties, raw, state) };
    // Answered, by us or another client attached to the server, or dropped.
    // Ours is settled already; any other request's card has nobody waiting.
    case "permission.replied":
    case "question.replied":
    case "question.v2.replied":
    case "question.rejected":
    case "question.v2.rejected": {
      const requestId = stringValue(properties["requestID"]);
      if (!requestId) return { events: [] };
      const rejected = nativeType.endsWith(".rejected") || properties["reply"] === "reject";
      // Answers come back in the order asked, which is how the questions are keyed.
      const answers = Array.isArray(properties["answers"])
        ? Object.fromEntries(properties["answers"].map((picks, index) => [String(index), stringArray(picks)]))
        : undefined;
      const scope = nativeType === "permission.replied" && !rejected
        ? (properties["reply"] === "always" ? "session" : "once")
        : undefined;
      return {
        events: [],
        settled: {
          requestId,
          behavior: rejected ? "deny" : "allow",
          ...(answers !== undefined ? { answers } : {}),
          ...(scope !== undefined ? { scope } : {}),
        },
      };
    }
    case "session.status":
      return { events: translateSessionStatus(properties, raw, state) };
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
      // The root session's own edit tool reports this change (with its diff)
      // when it completes; only edits nothing else reports — a subagent's —
      // surface from here, or the turn would list the file twice.
      if (typeof file !== "string" || state.runningEditTools.size > 0) {
        return { events: [{ type: "unknown", nativeType, raw }] };
      }
      return { events: [{ type: "file.changed", changes: [{ path: file, kind: "modify" }], raw }] };
    }
    default:
      return { events: [{ type: "unknown", nativeType, raw }] };
  }
}

function translatePart(
  value: unknown,
  raw: unknown,
  state: OpencodeTranslatorState,
  child?: string,
): TranslatedOpencodeEvent[] {
  if (!isRecord(value) || typeof value["type"] !== "string") {
    return [{ type: "unknown", nativeType: "message.part.updated", raw }];
  }
  const part = value;
  const partType = stringValue(part["type"]) as string;
  const partId = stringValue(part["id"]);
  if (partId) state.partTypes.set(partId, partType);

  // OpenCode streams the user's own prompt as a text part too; it is not a reply.
  const messageId = stringValue(part["messageID"]);
  if (messageId && state.messageRoles.get(messageId) === "user") {
    return [{ type: "unknown", nativeType: `user.part.${partType}`, raw }];
  }

  switch (partType) {
    case "text": {
      const events = translateTextPart(part, partId, raw, state, false);
      for (const event of events) {
        if (child !== undefined && event.type === "message.completed") state.childReplies.set(child, event.text);
      }
      return events;
    }
    case "reasoning":
      return translateTextPart(part, partId, raw, state, true);
    case "tool":
      return translateToolPart(part, raw, state);
    // file, subtask, step-start, step-finish, snapshot, patch, agent, retry
    // and compaction are native markers with no normalized equivalent.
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
  // A part is created with empty text and then filled by message.part.delta;
  // the creating frame carries no content of its own.
  if (!completed && text.length === 0) return [];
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
  /** One started event per callID: `running` repeats for every output chunk. */
  const started = (): void => {
    if (translatorState.startedTools.has(callId)) return;
    translatorState.startedTools.add(callId);
    events.push({ type: "tool.started", tool, raw });
  };
  if (kind === "file_edit") {
    if (status === "pending" || status === "running") translatorState.runningEditTools.add(callId);
    else translatorState.runningEditTools.delete(callId);
  }

  if (status === "pending" || status === "running") {
    // `pending` always carries an empty input; the first `running` frame is
    // where the arguments show up, so hold the started event until then.
    if (status === "running" || (isRecord(input) && Object.keys(input).length > 0)) started();
    const output = isRecord(toolState["metadata"])
      ? stringValue(toolState["metadata"]["output"])
      : undefined;
    const chunk = output === undefined ? undefined : newOutputChunk(callId, output, translatorState);
    if (chunk !== undefined) events.push({ type: "tool.output", toolId: callId, chunk, raw });
    return events;
  }

  if (status === "completed") {
    started();
    const output = stringValue(toolState["output"]);
    const chunk = output === undefined ? undefined : newOutputChunk(callId, output, translatorState);
    translatorState.toolOutputs.delete(callId);
    if (chunk !== undefined) events.push({ type: "tool.output", toolId: callId, chunk, raw });
    events.push({ type: "tool.completed", toolId: callId, outcome: "success", result: toolState, raw });

    if (kind === "file_edit") {
      const changes = fileChangesFromTool(toolState);
      if (changes.length > 0) events.push({ type: "file.changed", changes, raw });
    }
    if (name.toLowerCase() === "todowrite") events.push(todoEvent(todosFromTool(toolState), raw));
    return events;
  }

  if (status === "error") {
    started();
    // The error is all a failed tool has to say; it follows whatever output streamed.
    const error = stringValue(toolState["error"]);
    const hadOutput = Boolean(translatorState.toolOutputs.get(callId));
    translatorState.toolOutputs.delete(callId);
    if (error) {
      const chunk = hadOutput ? `\n${error}` : error;
      events.push({ type: "tool.output", toolId: callId, chunk, raw });
    }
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
  if (!hadPrevious) return output;
  const chunk = rollingTailDelta(previous, output);
  return chunk.length > 0 ? chunk : undefined;
}

/**
 * Extract only the newly appended suffix when a tool reports a rolling tail
 * window of its output. Fast-paths pure growth and anchored tail shifts, then
 * falls back to O(N) KMP suffix-prefix matching so repetitive output stays linear.
 */
function rollingTailDelta(previous: string, next: string): string {
  if (previous.length === 0) return next;
  if (next === previous) return "";
  if (next.startsWith(previous)) return next.slice(previous.length);

  const anchorLen = Math.min(64, next.length);
  if (anchorLen >= 16) {
    const pos = previous.indexOf(next.slice(0, anchorLen), 1);
    if (pos > 0) {
      const overlap = previous.length - pos;
      if (overlap <= next.length && next.startsWith(previous.slice(pos))) {
        return next.slice(overlap);
      }
    }
  }

  const maxOverlap = Math.min(previous.length, next.length);
  if (maxOverlap < 2) return next;

  const lps = new Int32Array(maxOverlap);
  let k = 0;
  for (let i = 1; i < maxOverlap; i += 1) {
    const ch = next.charCodeAt(i);
    while (k > 0 && next.charCodeAt(k) !== ch) k = lps[k - 1]!;
    if (next.charCodeAt(k) === ch) k += 1;
    lps[i] = k;
  }

  let matched = 0;
  for (let i = previous.length - maxOverlap; i < previous.length; i += 1) {
    const ch = previous.charCodeAt(i);
    while (matched > 0 && (matched === maxOverlap || next.charCodeAt(matched) !== ch)) {
      matched = lps[matched - 1]!;
    }
    if (next.charCodeAt(matched) === ch) matched += 1;
  }

  const lineAligned = matched >= 4 && previous.length > matched && previous.charCodeAt(previous.length - matched - 1) === 10;
  const significant = matched >= 16 || lineAligned || (matched >= 2 && matched * 2 >= maxOverlap);
  return significant ? next.slice(matched) : next;
}

function translateMessageInfo(
  value: unknown,
  raw: unknown,
  state: OpencodeTranslatorState,
): OpencodeTranslation {
  if (!isRecord(value)) return { events: [{ type: "unknown", nativeType: "message.updated", raw }] };
  const role = stringValue(value["role"]);
  const infoId = stringValue(value["id"]);
  // A user message never seen before is the next prompt: the last run is over.
  if (infoId && role === "user" && !state.messageRoles.has(infoId)) {
    settle(state, false);
    state.latestPrompt = infoId;
  }
  if (infoId && role) state.messageRoles.set(infoId, role);
  if (role !== "assistant") {
    return { events: [{ type: "unknown", nativeType: "message.updated", raw }] };
  }

  const events: TranslatedOpencodeEvent[] = [];
  const messageId = stringValue(value["id"]);
  const snapshot = usageSnapshot(value);
  if (messageId && snapshot) {
    const previous = state.messageUsage.get(messageId);
    if (!previous || !sameUsage(previous, snapshot)) {
      state.messageUsage.set(messageId, snapshot);
      const usage = updateAggregateUsage(state, previous, snapshot);
      // A freshly created message reports zero tokens; the total is unchanged.
      if (!state.lastUsage || !sameUsage(state.lastUsage, usage)) {
        state.lastUsage = usage;
        events.push({ type: "usage.updated", usage, raw });
      }
    }
  }

  const parent = stringValue(value["parentID"]);
  const stale = parent !== undefined && state.latestPrompt !== undefined && parent !== state.latestPrompt;
  if (value["error"] !== undefined && !stale) {
    const turn = runEnded(value["error"], raw, state);
    if (turn !== undefined) return { events, turn };
  }
  if (events.length === 0) events.push({ type: "unknown", nativeType: "message.updated", raw });
  return { events };
}

/**
 * How the run's error ends the turn, the first time it is reported. An abort
 * is the interrupt we asked for, not a failure. The turn's failure is the
 * error's only report: a `session.error` event beside it would show it twice.
 */
function runEnded(
  error: unknown,
  raw: unknown,
  state: OpencodeTranslatorState,
): OpencodeTranslation["turn"] {
  const aborted = isRecord(error) && error["name"] === "MessageAbortedError";
  const message = aborted ? undefined : errorMessage(error);
  if (state.turnSettled) return undefined;
  settle(state, true, message);
  return aborted
    ? { kind: "complete", stopReason: "interrupted", raw }
    : { kind: "fail", message: message as string, raw };
}

function settle(state: OpencodeTranslatorState, settled: boolean, error?: string): void {
  state.turnSettled = settled;
  state.settledError = error;
  state.awaitingRun = false;
}

function translatePermission(
  properties: Record<string, unknown>,
  raw: unknown,
  state: OpencodeTranslatorState,
): TranslatedOpencodeEvent[] {
  const id = stringValue(properties["id"]);
  const permission = stringValue(properties["permission"]);
  if (!id || !permission) return [{ type: "unknown", nativeType: "permission.asked", raw }];
  if (state.seenPermissions.has(id)) return [];
  state.seenPermissions.add(id);

  const patterns = stringArray(properties["patterns"]);
  const metadata = isRecord(properties["metadata"]) ? properties["metadata"] : {};
  // Patterns are relative to the project worktree (which is `/` outside a git
  // repo); the edit tool's metadata carries the absolute path and the diff.
  const filepath = stringValue(metadata["filepath"]);
  const diff = stringValue(metadata["diff"]);
  const changes: FileChange[] = filepath !== undefined
    ? [{ path: filepath, kind: "modify", ...(diff !== undefined ? { diff } : {}) }]
    : patterns.map((path) => ({ path, kind: "modify" as const }));
  const request: PermissionRequest = {
    id,
    kind: classifyPermission(permission),
    title: patterns.length > 0 ? `${permission}: ${patterns.join(", ")}` : permission,
    ...(permission === "bash" && patterns[0] !== undefined ? { command: patterns[0] } : {}),
    ...(permission === "edit" && changes.length > 0 ? { changes } : {}),
    raw: properties,
  };
  return [{ type: "permission.requested", request, raw }];
}

/** `question.asked`: the question tool waits for the user, so it is a question card. */
function translateQuestion(
  properties: Record<string, unknown>,
  raw: unknown,
  state: OpencodeTranslatorState,
): TranslatedOpencodeEvent[] {
  const id = stringValue(properties["id"]);
  const questions: PermissionQuestion[] = [];
  for (const [index, value] of (Array.isArray(properties["questions"]) ? properties["questions"] : []).entries()) {
    if (!isRecord(value)) continue;
    const question = stringValue(value["question"]);
    if (!question) continue;
    const header = stringValue(value["header"]);
    const options = (Array.isArray(value["options"]) ? value["options"] : []).flatMap((option) => {
      const label = isRecord(option) ? stringValue(option["label"]) : undefined;
      if (!label) return [];
      const description = isRecord(option) ? stringValue(option["description"]) : undefined;
      return [{ label, ...(description ? { description } : {}) }];
    });
    questions.push({
      // Answers go back in the order asked, so the position is the key.
      id: String(index),
      ...(header ? { header } : {}),
      question,
      options,
      ...(value["multiple"] === true ? { multiSelect: true } : {}),
      // A typed answer is allowed unless the tool says otherwise.
      ...(value["custom"] !== false || options.length === 0 ? { allowOther: true } : {}),
    });
  }
  if (!id || questions.length === 0) return [{ type: "unknown", nativeType: "question.asked", raw }];
  if (state.seenQuestions.has(id)) return [];
  state.seenQuestions.add(id);
  const request: PermissionRequest = {
    id,
    kind: "question",
    title: questions.length === 1 ? "OpenCode has a question" : "OpenCode has some questions",
    questions,
    requiresUserInteraction: true,
    raw: properties,
  };
  return [{ type: "permission.requested", request, raw }];
}

const OPENCODE_READ_PERMISSIONS = new Set(["read", "glob", "grep", "list", "external_directory"]);
const OPENCODE_NETWORK_PERMISSIONS = new Set(["webfetch", "websearch", "codesearch"]);

function classifyPermission(permission: string): PermissionKind {
  const key = permission.toLowerCase();
  if (key === "bash") return "shell";
  if (OPENCODE_EDIT_TOOLS.has(key)) return "file_edit";
  if (OPENCODE_READ_PERMISSIONS.has(key)) return "file_read";
  if (OPENCODE_NETWORK_PERMISSIONS.has(key)) return "network";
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
  if (sessionId === state.rootSessionId) {
    // The idle that follows a failure or a Stop; the turn already ended.
    if (state.turnSettled) return { events: [{ type: "unknown", nativeType: "session.idle", raw }] };
    settle(state, true);
    return { events: [], turn: { kind: "complete", raw } };
  }
  if (sessionId) {
    const child = state.children.get(sessionId);
    if (child && !state.completedChildren.has(sessionId)) {
      state.completedChildren.add(sessionId);
      const summary = state.childReplies.get(sessionId);
      return {
        events: [{
          type: "subagent.completed",
          subagent: child,
          outcome: "success",
          ...(summary !== undefined ? { summary } : {}),
          raw,
        }],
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
  const turn = runEnded(properties["error"], raw, state);
  if (turn !== undefined) return { events: [], turn };
  // Already settled: the same failure's second report, or a Stop's; anything
  // else went wrong outside a turn and is still worth showing.
  const aborted = isRecord(properties["error"]) && properties["error"]["name"] === "MessageAbortedError";
  if (aborted || message === state.settledError) {
    return { events: [{ type: "unknown", nativeType: "session.error", raw }] };
  }
  // The posted prompt failed before its run began (an unknown model, say).
  if (state.awaitingRun) {
    settle(state, true, message);
    return { events: [], turn: { kind: "fail", message, raw } };
  }
  return { events: [{ type: "session.error", error: { message }, raw }] };
}

/**
 * The root session's live status. `busy` after the run settled means the next
 * prompt is running; `retry` is OpenCode backing off from a provider error,
 * which otherwise looks like a turn that hangs.
 */
function translateSessionStatus(
  properties: Record<string, unknown>,
  raw: unknown,
  state: OpencodeTranslatorState,
): TranslatedOpencodeEvent[] {
  const status = isRecord(properties["status"]) ? properties["status"] : {};
  if (properties["sessionID"] !== state.rootSessionId) {
    return [{ type: "unknown", nativeType: "session.status", raw }];
  }
  if (status["type"] === "busy" && state.turnSettled) settle(state, false);
  if (status["type"] !== "retry") return [{ type: "unknown", nativeType: "session.status", raw }];
  const attempt = typeof status["attempt"] === "number" ? status["attempt"] : undefined;
  const next = typeof status["next"] === "number" ? status["next"] : undefined;
  const wait = next !== undefined ? Math.round((next - Date.now()) / 1_000) : 0;
  return [{
    type: "notice",
    level: "warning",
    message: `${stringValue(status["message"]) ?? "Provider error"}; retrying`
      + `${wait > 0 ? ` in ${wait}s` : ""}${attempt !== undefined ? ` (attempt ${attempt})` : ""}`,
    key: "opencode-retry",
    raw,
  }];
}

function todoEvent(value: unknown, raw: unknown): TranslatedOpencodeEvent {
  const todos = Array.isArray(value) ? value.map(todoItem).filter(isDefined) : [];
  return { type: "checklist.updated", items: todos, source: "todo", raw };
}

function todoItem(value: unknown): ChecklistItem | undefined {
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

function fileChangesFromTool(toolState: Record<string, unknown>): FileChange[] {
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
  return [{ path, kind: "modify", ...(diff !== undefined ? { diff } : {}) }];
}

function fileChangesFromPatch(patch: string): FileChange[] {
  const changes = new Map<string, FileChange>();
  for (const line of patch.split(/\r?\n/)) {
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

const runningUsageTotals = new WeakMap<OpencodeTranslatorState, UsageSnapshot>();

function updateAggregateUsage(
  state: OpencodeTranslatorState,
  previous: UsageSnapshot | undefined,
  next: UsageSnapshot,
): UsageSnapshot {
  let total = runningUsageTotals.get(state);
  if (total === undefined) {
    total = aggregateUsage(state.messageUsage);
    runningUsageTotals.set(state, total);
    return { ...total };
  }
  total.inputTokens += next.inputTokens - (previous?.inputTokens ?? 0);
  total.outputTokens += next.outputTokens - (previous?.outputTokens ?? 0);
  total.cachedInputTokens += next.cachedInputTokens - (previous?.cachedInputTokens ?? 0);
  total.reasoningTokens += next.reasoningTokens - (previous?.reasoningTokens ?? 0);
  total.costUSD += next.costUSD - (previous?.costUSD ?? 0);
  return { ...total };
}

function aggregateUsage(messages: Map<string, UsageSnapshot>): UsageSnapshot {
  const usage: UsageSnapshot = {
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

/** The subagent session an event belongs to, when it is one we track. */
function childSession(value: unknown, state: OpencodeTranslatorState): string | undefined {
  const sessionId = isRecord(value) ? stringValue(value["sessionID"]) : undefined;
  return sessionId !== undefined && state.children.has(sessionId) ? sessionId : undefined;
}

function scoped(events: TranslatedOpencodeEvent[], subagentId: string): TranslatedOpencodeEvent[] {
  return events.map((event) => (event.type === "unknown" ? event : { ...event, subagentId }));
}

function hasDifferentSession(value: unknown, rootSessionId: string): boolean {
  return isRecord(value)
    && typeof value["sessionID"] === "string"
    && value["sessionID"] !== rootSessionId;
}

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined;
}
