import { createHash, randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createGunzip, createInflate, deflateSync, gzipSync } from "node:zlib";
import { getAdapter, PROVIDER_IDS } from "@klein-kit/core";
import type {
  ModelInfo,
  PermissionMode,
  PermissionResponse,
  ProviderCapabilities,
  ProviderId,
  ProviderStatus,
  ReasoningEffort,
  TurnOptions,
  Usage,
  UserInput,
  UserInputPart,
} from "@klein-kit/core";
import type { McpKeyInfo, ProjectInfo, SessionInfo, SettledTurn, WireSessionOptions } from "@klein-kit/protocol";
import { describeAttachment, resolveAttachments } from "./attachments.js";
import type { AttachmentContext, ResolvedAttachment } from "./attachments.js";
import { listDirectory } from "./browse.js";
import { snapshotWorktree, worktreeDiff } from "./git-diff.js";
import type { DiffBase } from "./git-diff.js";
import type { SessionHost } from "./host.js";
import { modeWithin } from "./mcp-keys.js";
import type { McpKeyring } from "./mcp-keys.js";
import { OpError } from "./op-error.js";
import { projectRoots } from "./policy.js";
import type { SessionPolicy } from "./policy.js";
import type { SessionRecord } from "./session-records.js";

/** How a session is hosted beyond its options: resumed, under a given id, with server folders. */
export interface HostSessionExtra {
  /** The agent's own conversation id to resume. */
  resume?: string;
  /** Host it under this id (bringing a stopped session back). */
  id?: string;
  /** Server-owned folders the agent may use besides its options' (the upload dir). */
  extraDirectories?: string[];
  title?: string;
}

/** What the MCP endpoint needs from the server that hosts it. */
export interface McpHostContext {
  keyring: McpKeyring;
  version: string;
  policy: SessionPolicy;
  log: (line: string) => void;
  detect(): Promise<ProviderStatus[]>;
  /** Asks the agent's CLI; slow, so tools cache it (see modelsFor). */
  listModels(provider: ProviderId): Promise<ModelInfo[]>;
  /** Changes when the agent's signed-in accounts change, so cached model lists follow them. */
  accountKey?(provider: ProviderId): Promise<string>;
  projects(): ProjectInfo[];
  hostSession(provider: ProviderId, options: WireSessionOptions, extra?: HostSessionExtra): Promise<SessionHost>;
  /** Every session the server knows, with its host when it is loaded here. */
  sessions(): Array<{ info: SessionInfo; host?: SessionHost }>;
  getHost(sessionId: unknown): SessionHost;
  /** Start (or queue) a turn the way the server's own clients do. */
  prompt(host: SessionHost, turnId: string, input: UserInput, options?: TurnOptions): Promise<void>;
  /** What the server remembers of a session, live or stopped. */
  record(sessionId: string): SessionRecord | undefined;
  records(): SessionRecord[];
  /** Bring a stopped session back under its id; undefined when it can't be. */
  revive(sessionId: string): Promise<SessionHost> | undefined;
  attachments: AttachmentContext;
  /** Folders path attachments may come from, besides the session's own and the projects. */
  attachDirs: readonly string[];
  uploadDir(): Promise<string>;
  /** Largest request body; room for base64 attachments. Default 4 MiB. */
  maxBodyBytes?: number;
}

/** Newest first. Clients asking for another version get the newest. */
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;

/** Long enough for a short turn, short enough for clients with a 60 s request timeout. */
const DEFAULT_WAIT_SECONDS = 45;
/** Under the 300 s tool timeout common MCP clients use. */
export const MAX_WAIT_SECONDS = 280;

/** Longest reply text a tool result carries; the rest is cut with a note. */
const MAX_REPLY_CHARS = 60_000;
/** Longest reply one transcript entry carries. */
const MAX_TRANSCRIPT_REPLY_CHARS = 12_000;

/** How long a provider's model list is reused; listing starts the agent's CLI. */
const MODELS_TTL_MS = 10 * 60_000;
/** An empty list is retried soon: it usually means the agent wasn't ready. */
const EMPTY_MODELS_TTL_MS = 30_000;

/** Levels core knows; checked when an agent can't list its own. */
const KNOWN_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

const INSTRUCTIONS = `Klein runs coding agents here. Flow: list_projects/list_directory -> start_session (optional model/reasoning_effort from list_models, attachments: {path}|{url}|{name,data_base64}). Turns wait up to wait_seconds (max ${MAX_WAIT_SECONDS}); if "working", poll get_session(wait_seconds); if "needs_input", call respond. Use get_diff/get_transcript to inspect; send_message auto-revives stopped sessions; resume_session continues by native_session_id.`;

// ---- JSON-RPC plumbing ------------------------------------------------------

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method?: string;
  params?: unknown;
}

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

const MCP_COMPRESS_THRESHOLD = 256;

function preferredHttpEncoding(req: IncomingMessage): "gzip" | "deflate" | undefined {
  const header = req.headers["accept-encoding"];
  if (typeof header !== "string") return undefined;
  let gzipAllowed = false;
  let deflateAllowed = false;
  for (const part of header.split(",")) {
    const [rawName, ...params] = part.trim().toLowerCase().split(";");
    const name = rawName?.trim();
    if (!name) continue;
    let q = 1;
    for (const p of params) {
      const m = /^q=([0-9.]+)$/.exec(p.trim());
      if (m) q = Number(m[1]);
    }
    if (q <= 0) continue;
    if (name === "gzip") gzipAllowed = true;
    else if (name === "deflate") deflateAllowed = true;
  }
  if (gzipAllowed) return "gzip";
  if (deflateAllowed) return "deflate";
  return undefined;
}

function sendJson(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  const raw = Buffer.from(JSON.stringify(body), "utf8");
  const encoding = raw.byteLength >= MCP_COMPRESS_THRESHOLD ? preferredHttpEncoding(req) : undefined;
  if (encoding !== undefined) {
    const compressed = encoding === "gzip" ? gzipSync(raw, { level: 4 }) : deflateSync(raw, { level: 4 });
    if (compressed.byteLength < raw.byteLength) {
      res.writeHead(status, {
        "content-type": "application/json",
        "content-encoding": encoding,
        "content-length": String(compressed.byteLength),
        vary: "Accept-Encoding",
        ...headers,
      });
      res.end(compressed);
      return;
    }
  }
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": String(raw.byteLength),
    ...headers,
  });
  res.end(raw);
}

function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const encoding = (req.headers["content-encoding"] ?? "").toLowerCase().trim();
    const chunks: Buffer[] = [];
    let size = 0;
    let rawSize = 0;
    let settled = false;
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(err);
    };
    const tooBig = () =>
      new RpcError(INVALID_REQUEST, `request body over ${Math.floor(limit / 1024 / 1024)} MiB; send large attachments as a url`);

    if (encoding === "gzip" || encoding === "deflate") {
      const decoder = encoding === "gzip" ? createGunzip() : createInflate();
      req.on("data", (chunk: Buffer) => {
        rawSize += chunk.byteLength;
        if (rawSize > limit + 64 * 1024) {
          decoder.destroy();
          fail(tooBig());
        }
      });
      req.on("error", (err) => {
        decoder.destroy();
        fail(err);
      });
      decoder.on("data", (chunk: Buffer) => {
        size += chunk.byteLength;
        if (size > limit) {
          decoder.destroy();
          fail(tooBig());
          return;
        }
        chunks.push(chunk);
      });
      decoder.on("end", () => {
        if (settled) return;
        settled = true;
        resolve(Buffer.concat(chunks, size).toString("utf8"));
      });
      decoder.on("error", (err) => fail(err));
      req.pipe(decoder);
      return;
    }

    req.on("data", (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > limit) {
        fail(tooBig());
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, size).toString("utf8"));
    });
    req.on("error", (err) => fail(err));
  });
}

function bearer(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (typeof header !== "string") return undefined;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match?.[1];
}

/**
 * Serve one HTTP request to the MCP endpoint: stateless Streamable HTTP, so
 * every POST carries JSON-RPC and gets a plain JSON reply (no SSE stream and
 * no Mcp-Session-Id). Long tool calls simply hold the response open.
 */
export async function handleMcpRequest(
  context: McpHostContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!context.keyring.enabled) {
    sendJson(req, res, 404, { error: "MCP is turned off on this server" });
    return;
  }
  const key = (() => {
    const secret = bearer(req);
    return secret === undefined ? undefined : context.keyring.authenticate(secret);
  })();
  if (key === undefined) {
    sendJson(
      req,
      res,
      401,
      { error: "a valid Klein API key is required (Authorization: Bearer klein_…)" },
      { "www-authenticate": 'Bearer realm="klein", error="invalid_token"' },
    );
    return;
  }
  if (req.method !== "POST") {
    // No server-initiated stream and no sessions to delete.
    sendJson(req, res, 405, { error: "method not allowed" }, { allow: "POST" });
    return;
  }
  const contentType = req.headers["content-type"] ?? "";
  if (!/^application\/json\b/i.test(contentType)) {
    sendJson(req, res, 415, { error: "expected application/json" });
    return;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(await readBody(req, context.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES));
  } catch (error) {
    const message = error instanceof RpcError ? error.message : "invalid JSON";
    sendJson(req, res, error instanceof RpcError ? 413 : 400, { jsonrpc: "2.0", id: null, error: { code: PARSE_ERROR, message } });
    return;
  }

  // A tool call waiting on an agent stops waiting when the client goes away.
  const abort = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) abort.abort();
  });

  const batch = Array.isArray(payload);
  const messages = (batch ? payload : [payload]) as unknown[];
  const replies: unknown[] = [];
  for (const message of messages) {
    const reply = await handleMessage(context, key, message, abort.signal);
    if (reply !== undefined) replies.push(reply);
  }
  if (abort.signal.aborted) return;
  if (replies.length === 0) {
    res.writeHead(202).end(); // Only notifications or responses.
    return;
  }
  sendJson(req, res, 200, batch ? replies : replies[0]);
}

async function handleMessage(
  context: McpHostContext,
  key: McpKeyInfo,
  message: unknown,
  signal: AbortSignal,
): Promise<unknown> {
  if (typeof message !== "object" || message === null) {
    return { jsonrpc: "2.0", id: null, error: { code: INVALID_REQUEST, message: "invalid request" } };
  }
  const request = message as JsonRpcRequest;
  if (typeof request.method !== "string") return undefined; // A response to us; we never ask.
  const id = request.id;
  if (id === undefined) return undefined; // Notification (initialized, cancelled…).
  try {
    const result = await dispatch(context, key, request.method, request.params, signal);
    return { jsonrpc: "2.0", id, result };
  } catch (error) {
    const code = error instanceof RpcError ? error.code : -32603;
    const text = error instanceof Error ? error.message : String(error);
    return { jsonrpc: "2.0", id, error: { code, message: text } };
  }
}

async function dispatch(
  context: McpHostContext,
  key: McpKeyInfo,
  method: string,
  params: unknown,
  signal: AbortSignal,
): Promise<unknown> {
  const args = (typeof params === "object" && params !== null ? params : {}) as Record<string, unknown>;
  switch (method) {
    case "initialize": {
      const requested = typeof args["protocolVersion"] === "string" ? args["protocolVersion"] : undefined;
      return {
        protocolVersion:
          requested !== undefined && PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "klein", title: "Klein", version: context.version },
        instructions: INSTRUCTIONS,
      };
    }
    case "ping":
      return {};
    case "tools/list":
      return { tools: TOOLS.map(({ run: _run, ...tool }) => tool) };
    case "tools/call": {
      const name = args["name"];
      const tool = TOOLS.find((entry) => entry.name === name);
      if (tool === undefined) throw new RpcError(INVALID_PARAMS, `unknown tool "${String(name)}"`);
      const input = (typeof args["arguments"] === "object" && args["arguments"] !== null
        ? args["arguments"]
        : {}) as Record<string, unknown>;
      context.log(`mcp: ${tool.name}`);
      try {
        const result = await tool.run(input, { context, key, signal, started: Date.now() });
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        // Tool failures go back to the model as results, so it can correct itself.
        return {
          content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
          isError: true,
        };
      }
    }
    default:
      throw new RpcError(METHOD_NOT_FOUND, `method "${method}" not found`);
  }
}

// ---- per-server state ---------------------------------------------------------

interface ContextState {
  models: Map<string, { at: number; ttl: number; models: Promise<ModelInfo[]> }>;
  /** Each session's folder as it was when an MCP client started it, for get_diff. */
  diffBases: Map<string, DiffBase>;
  /** In-flight background diff base snapshots, awaited by get_diff or before returning on waited turns. */
  diffBasePending: Map<string, Promise<void>>;
  /** Model and effort an MCP client set on a session, carried to its later messages. */
  overrides: WeakMap<SessionHost, { model?: string; effort?: string }>;
}

const states = new WeakMap<McpHostContext, ContextState>();

function stateOf(context: McpHostContext): ContextState {
  let state = states.get(context);
  if (state === undefined) {
    state = { models: new Map(), diffBases: new Map(), diffBasePending: new Map(), overrides: new WeakMap() };
    states.set(context, state);
  }
  return state;
}

// ---- tools ------------------------------------------------------------------

interface ToolCall {
  context: McpHostContext;
  key: McpKeyInfo;
  signal: AbortSignal;
  /** When the call came in (ms): wait_seconds counts from here, so setup time is part of the budget. */
  started: number;
}

interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, unknown>;
  run(args: Record<string, unknown>, call: ToolCall): Promise<unknown>;
}

const MODES: PermissionMode[] = ["accept-edits", "full-auto"];

const sessionIdSchema = { type: "string" };
const waitSchema = { type: "integer", minimum: 0, maximum: MAX_WAIT_SECONDS };
const modelSchema = { type: "string" };
const effortSchema = { type: "string" };
const permissionSchema = { type: "string", enum: MODES };
const attachmentsSchema = {
  type: "array",
  maxItems: 20,
  items: {
    type: "object",
    properties: {
      path: { type: "string" },
      url: { type: "string" },
      name: { type: "string" },
      mime: { type: "string" },
      data_base64: { type: "string" },
    },
  },
};

function stringArg(args: Record<string, unknown>, name: string, required: true): string;
function stringArg(args: Record<string, unknown>, name: string, required?: false): string | undefined;
function stringArg(args: Record<string, unknown>, name: string, required = false): string | undefined {
  const value = args[name];
  if (value === undefined || value === null || value === "") {
    if (required) throw new Error(`${name} is required`);
    return undefined;
  }
  if (typeof value !== "string") throw new Error(`${name} must be a string`);
  return value;
}

function waitMs(args: Record<string, unknown>, fallbackSeconds = DEFAULT_WAIT_SECONDS): number {
  const value = args["wait_seconds"];
  if (value === undefined || value === null) return fallbackSeconds * 1000;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error("wait_seconds must be a number of seconds, 0 or more");
  }
  return Math.min(value, MAX_WAIT_SECONDS) * 1000;
}

/**
 * What is left of the caller's wait after the tool's own setup (model checks, downloads, starting or reviving the
 * agent), so the reply always comes within wait_seconds of the call and MCP clients' timeouts can rely on it.
 */
function remainingWait(call: ToolCall, args: Record<string, unknown>, fallbackSeconds = DEFAULT_WAIT_SECONDS): number {
  return Math.max(0, waitMs(args, fallbackSeconds) - (Date.now() - call.started));
}

/** A session's mode; one the server never learned counts as the widest, so keys never under-guard it. */
function modeOf(host: SessionHost): PermissionMode {
  return host.permissionMode ?? "full-auto";
}

function checkMode(mode: PermissionMode, key: McpKeyInfo): void {
  if (!modeWithin(mode, key.maxMode)) {
    throw new Error(`this session runs in ${mode} mode, and this API key only allows up to ${key.maxMode}`);
  }
}

/** Sessions a key drives must run in a mode the key allows. Reading needs no check. */
function checkDrivable(host: SessionHost, key: McpKeyInfo): void {
  checkMode(modeOf(host), key);
}

function unknownSession(id: string): Error {
  return new Error(
    `unknown session "${id}". list_sessions shows the sessions on this machine; resume_session continues an earlier conversation by its native_session_id`,
  );
}

/** The live or retained host for a session id, if this server has one. */
function findHost(context: McpHostContext, id: string): SessionHost | undefined {
  try {
    return context.getHost(id);
  } catch (error) {
    if (error instanceof OpError && error.code === "NOT_FOUND") return undefined;
    throw error;
  }
}

function hostFor(call: ToolCall, args: Record<string, unknown>): SessionHost {
  const id = stringArg(args, "session_id", true);
  const host = findHost(call.context, id);
  if (host === undefined) throw unknownSession(id);
  return host;
}

/**
 * A session to send work to: the live one, or the stopped one brought back
 * under the same id (resuming its agent's conversation).
 */
async function drivableHost(call: ToolCall, args: Record<string, unknown>): Promise<{ host: SessionHost; revived: boolean }> {
  const id = stringArg(args, "session_id", true);
  const host = findHost(call.context, id);
  if (host?.live) {
    checkDrivable(host, call.key);
    return { host, revived: false };
  }
  const record = call.context.record(id);
  if (record !== undefined) checkMode(record.permissionMode ?? "full-auto", call.key);
  else if (host !== undefined) checkDrivable(host, call.key);
  const pending = call.context.revive(id);
  if (pending !== undefined) {
    const revived = await pending;
    checkDrivable(revived, call.key);
    return { host: revived, revived: true };
  }
  if (host !== undefined) throw new Error("this session has ended and can't be resumed; start a new one with start_session");
  throw unknownSession(id);
}

/** The agent's turn ended, it wants input, or the session is gone. */
function settled(host: SessionHost, turnId: string | undefined): boolean {
  if (!host.live) return true;
  if (host.info().pendingPermissions) return true;
  if (turnId !== undefined) {
    const { settledTurns, queuedTurns } = host.snapshot();
    // One a Stop left waiting settles nothing by being waited for.
    return settledTurns.some((turn) => turn.turnId === turnId) || queuedTurns.some((turn) => turn.turnId === turnId && turn.held);
  }
  return !host.busy;
}

/** Resolve once `settled` holds, the wait runs out, or the caller hangs up. */
async function waitFor(host: SessionHost, turnId: string | undefined, ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || settled(host, turnId) || signal.aborted) return;
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (confirm !== undefined) clearTimeout(confirm);
      signal.removeEventListener("abort", finish);
      host.detach(subscriber);
      resolve();
    };
    // Between one turn's end and a queued one's start the session looks idle
    // for a moment: confirm a settle a beat later before giving up the wait.
    let confirm: ReturnType<typeof setTimeout> | undefined;
    const subscriber = () => {
      if (confirm !== undefined || !settled(host, turnId)) return;
      confirm = setTimeout(() => {
        confirm = undefined;
        if (settled(host, turnId)) finish();
      }, turnId === undefined ? 30 : 0);
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish);
    host.attach(subscriber);
    if (settled(host, turnId)) finish();
  });
}

function clip(text: string, max = MAX_REPLY_CHARS): string {
  return text.length > max ? `${text.slice(0, max)}\n\n[… ${text.length - max} more characters cut]` : text;
}

function iso(ms: number | undefined): string | undefined {
  return ms !== undefined ? new Date(ms).toISOString() : undefined;
}

function describeTurn(turn: SettledTurn, max = MAX_REPLY_CHARS): Record<string, unknown> {
  if (turn.outcome === "failed") return { turn_id: turn.turnId, outcome: "failed", error: turn.error.message };
  const stop = turn.result.stopReason;
  return {
    turn_id: turn.turnId,
    outcome: stop === "interrupted" ? "interrupted" : "completed",
    reply: clip(turn.result.text, max),
    ...(stop === "limit"
      ? { stopped_at_limit: true, ...(turn.result.stopDetail !== undefined ? { stop_detail: turn.result.stopDetail } : {}) }
      : {}),
    ...(turn.result.filesChanged.length > 0
      ? { files_changed: turn.result.filesChanged.map((change) => `${change.kind} ${change.path}`) }
      : {}),
  };
}

function describeUsage(usage: Usage | undefined): Record<string, number> | undefined {
  if (usage === undefined) return undefined;
  const fields: Array<[string, number | undefined]> = [
    ["input_tokens", usage.inputTokens],
    ["output_tokens", usage.outputTokens],
    ["cached_input_tokens", usage.cachedInputTokens],
    ["reasoning_tokens", usage.reasoningTokens],
    ["context_used", usage.contextUsed],
    ["context_window", usage.contextWindow],
    ["cost_usd", usage.costUSD],
  ];
  const present = fields.filter((entry): entry is [string, number] => typeof entry[1] === "number");
  return present.length > 0 ? Object.fromEntries(present) : undefined;
}

/** A prompt as text, with its attachments named. */
function inputText(input: UserInput | undefined): { text: string; attachments?: string[] } {
  if (input === undefined) return { text: "" };
  if (typeof input === "string") return { text: input };
  const text = input.map((part) => (part.type === "text" ? part.text : "")).join("\n").trim();
  const files = input.flatMap((part) => (part.type === "text" ? [] : [part.path.split(/[\\/]/).pop() ?? part.path]));
  return { text, ...(files.length > 0 ? { attachments: files } : {}) };
}

function resumable(host: SessionHost): boolean {
  return host.session.nativeSessionId !== undefined && host.session.capabilities.resume !== "none";
}

/** One session as tools report it: where it stands, what it said, and what to do next. */
function describeSession(host: SessionHost, turnId?: string): Record<string, unknown> {
  const snapshot = host.snapshot();
  const info = host.info();
  const pending = snapshot.pendingPermissions;
  const turn =
    turnId !== undefined
      ? snapshot.settledTurns.find((entry) => entry.turnId === turnId)
      : snapshot.settledTurns[snapshot.settledTurns.length - 1];
  const held = snapshot.queuedTurns.some((entry) => entry.turnId === turnId && entry.held);
  // A turn just sent may not have started yet; it counts as work all the same.
  const working = host.busy || (turnId !== undefined && turn === undefined && !held && host.live);
  const status = !host.live ? "ended" : pending.length > 0 ? "needs_input" : working ? "working" : "idle";
  const activity = status === "working" || status === "needs_input" ? host.activity() : undefined;
  const checklist = snapshot.taskState.checklist;
  const queuePosition = turnId !== undefined ? snapshot.queuedTurns.findIndex((entry) => entry.turnId === turnId) : -1;
  const usage = describeUsage(snapshot.usage);
  return {
    session_id: host.id,
    status,
    agent: host.session.provider,
    ...(host.cwd !== undefined ? { cwd: host.cwd } : {}),
    ...(host.model !== undefined ? { model: host.model } : {}),
    ...(host.reasoningEffort !== undefined ? { reasoning_effort: host.reasoningEffort } : {}),
    ...(host.permissionMode !== undefined ? { permission_mode: host.permissionMode } : {}),
    ...(info.title !== undefined ? { title: info.title } : {}),
    ...(snapshot.nativeSessionId !== undefined ? { native_session_id: snapshot.nativeSessionId } : {}),
    ...(turn !== undefined ? { [turnId !== undefined ? "turn" : "last_turn"]: describeTurn(turn) } : {}),
    ...(queuePosition >= 0 ? { queued: true, queue_position: queuePosition + 1, turn_id: turnId } : {}),
    ...(snapshot.activeTurnId !== undefined && status !== "ended" ? { active_turn_id: snapshot.activeTurnId } : {}),
    ...(snapshot.activeTurnStartedAt !== undefined && status !== "ended"
      ? {
          turn_started_at: iso(snapshot.activeTurnStartedAt),
          turn_elapsed_seconds: Math.max(0, Math.round((Date.now() - snapshot.activeTurnStartedAt) / 1000)),
        }
      : {}),
    ...(activity?.text !== undefined ? { reply_so_far: clip(activity.text) } : {}),
    ...(activity !== undefined && activity.tools.length > 0 ? { recent_tools: activity.tools } : {}),
    ...(status === "working" && checklist.length > 0
      ? { checklist: checklist.map((item) => `[${item.status}] ${item.text}`) }
      : {}),
    ...(snapshot.queuedTurns.length > 0
      ? {
          queued_messages: snapshot.queuedTurns.length,
          queued_turn_ids: snapshot.queuedTurns.map((entry) => entry.turnId),
        }
      : {}),
    ...(pending.length > 0
      ? {
          pending_requests: pending.map((request) => ({
            request_id: request.id,
            kind: request.kind,
            title: request.title,
            ...(request.command !== undefined ? { command: request.command } : {}),
            ...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
            ...(request.detail !== undefined ? { detail: request.detail } : {}),
            ...(request.changes !== undefined ? { files: request.changes.map((change) => change.path) } : {}),
            ...(request.questions !== undefined
              ? {
                  questions: request.questions.map((question) => ({
                    id: question.id,
                    question: question.question,
                    options: question.options.map((option) =>
                      option.description ? `${option.label} — ${option.description}` : option.label,
                    ),
                    ...(question.multiSelect ? { multi_select: true } : {}),
                    ...(question.allowOther ? { free_text_allowed: true } : {}),
                  })),
                }
              : {}),
          })),
        }
      : {}),
    ...(usage !== undefined ? { usage } : {}),
    created_at: iso(host.createdAt),
    ...(info.updatedAt !== undefined ? { updated_at: iso(info.updatedAt) } : {}),
    ...(status === "ended" ? { resumable: resumable(host) } : {}),
    next:
      held
        ? "The user stopped this session, so your message waits for their next one. steer sends it now, cancel_queued drops it."
        : queuePosition >= 0
        ? "Your message is queued behind the running turn. Call get_session with wait_seconds to wait; steer sends it to the agent now, cancel_queued drops it."
        : status === "working"
          ? "The agent is still working. Call get_session with wait_seconds to wait for its reply."
          : status === "needs_input"
            ? "The agent is waiting on you. Answer each pending request with respond."
            : status === "idle"
              ? "Send a follow-up with send_message, or close_session when done."
              : resumable(host)
                ? "This session's agent has stopped. send_message carries on in the same conversation (Klein resumes it first)."
                : "This session has ended. Start a new one with start_session.",
  };
}

/** A session the server remembers but has no agent for right now. */
function describeRecord(record: SessionRecord): Record<string, unknown> {
  const canResume = record.nativeSessionId !== undefined;
  return {
    session_id: record.sessionId,
    status: "closed",
    agent: record.provider,
    ...(record.cwd !== undefined ? { cwd: record.cwd } : {}),
    ...(record.model !== undefined ? { model: record.model } : {}),
    ...(record.reasoningEffort !== undefined ? { reasoning_effort: record.reasoningEffort } : {}),
    ...(record.permissionMode !== undefined ? { permission_mode: record.permissionMode } : {}),
    ...(record.title !== undefined ? { title: record.title } : {}),
    ...(record.nativeSessionId !== undefined ? { native_session_id: record.nativeSessionId } : {}),
    created_at: iso(record.createdAt),
    updated_at: iso(record.updatedAt),
    ...(record.endedAt !== undefined ? { closed_at: iso(record.endedAt) } : {}),
    resumable: canResume,
    next: canResume
      ? "The agent was stopped (idle for a long time, or a server restart). send_message carries on in the same conversation; Klein resumes it first."
      : "This session can't be resumed. Start a new one with start_session.",
  };
}

function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

async function pickAgent(context: McpHostContext, requested: string | undefined): Promise<ProviderId> {
  if (requested !== undefined) {
    if (!(PROVIDER_IDS as readonly string[]).includes(requested)) {
      throw new Error(`unknown agent "${requested}"; one of ${PROVIDER_IDS.join(", ")}`);
    }
    return requested as ProviderId;
  }
  const statuses = await context.detect();
  const ready = statuses.find((status) => status.installed && status.authenticated !== false);
  if (ready === undefined) throw new Error("no coding agent is installed and signed in on this machine");
  return ready.provider;
}

/** The mode a session starts in when the caller names none: the key's ceiling, capped at accept-edits. */
function defaultMode(key: McpKeyInfo): PermissionMode {
  return modeWithin(key.maxMode, "accept-edits") ? key.maxMode : "accept-edits";
}

async function capabilitiesOf(provider: ProviderId): Promise<ProviderCapabilities | undefined> {
  try {
    return (await getAdapter(provider)).capabilities;
  } catch {
    return undefined;
  }
}

/** A provider's models, cached per signed-in account set; failures and empty lists are retried soon. */
async function modelsFor(context: McpHostContext, provider: ProviderId): Promise<ModelInfo[]> {
  const { models: cache } = stateOf(context);
  const account = context.accountKey !== undefined ? await context.accountKey(provider).catch(() => "") : "";
  const key = `${provider}\u0000${account}`;
  const hit = cache.get(key);
  if (hit !== undefined && Date.now() - hit.at < hit.ttl) return hit.models;
  const models = context.listModels(provider);
  const entry = { at: Date.now(), ttl: MODELS_TTL_MS, models };
  cache.set(key, entry);
  models.then(
    (list) => {
      if (list.length === 0) entry.ttl = EMPTY_MODELS_TTL_MS;
    },
    () => {
      // A failed probe is not remembered: the next call asks again.
      if (cache.get(key) === entry) cache.delete(key);
    },
  );
  return models;
}

function findModel(models: ModelInfo[], id: string): ModelInfo | undefined {
  return models.find((entry) => entry.id === id) ?? models.find((entry) => entry.resolvedId === id);
}

/** Rejects a model the agent doesn't offer, naming the ones it does. Returns warnings when it couldn't check. */
async function checkModel(context: McpHostContext, provider: ProviderId, model: string): Promise<string[]> {
  const models = await modelsFor(context, provider).catch(() => undefined);
  if (models === undefined) return [`couldn't list ${provider}'s models to check "${model}"; it is passed on as is`];
  if (models.length === 0 || findModel(models, model) !== undefined) return [];
  const shown = models.filter((entry) => !entry.hidden).map((entry) => entry.id);
  throw new Error(`${provider} has no model "${model}"; one of ${shown.join(", ")} (see list_models)`);
}

/**
 * Rejects an effort the model doesn't take, naming the ones it does: the
 * model's own levels, else any level the agent's models list, else the
 * levels core knows. Returns warnings when it couldn't check.
 */
async function checkEffort(
  context: McpHostContext,
  provider: ProviderId,
  model: string | undefined,
  requested: string,
): Promise<{ effort: string; warnings: string[] }> {
  if (!/^[A-Za-z0-9._-]{1,40}$/.test(requested)) throw new Error(`reasoning_effort "${requested}" is not a level name`);
  // Matched without regard to case; the agent gets its own spelling.
  const pick = (levels: string[]) => levels.find((level) => level.toLowerCase() === requested.toLowerCase());
  const effort = requested.toLowerCase();
  const capabilities = await capabilitiesOf(provider);
  if (capabilities?.reasoningControls === "none") {
    throw new Error(`${provider} has no reasoning-effort control; leave reasoning_effort out`);
  }
  const models = await modelsFor(context, provider).catch(() => undefined);
  const target = models === undefined
    ? undefined
    : model !== undefined
      ? findModel(models, model)
      : models.find((entry) => entry.isDefault);
  const own = target?.reasoningEfforts ?? [];
  if (own.length > 0) {
    const level = pick(own);
    if (level !== undefined) return { effort: level, warnings: [] };
    throw new Error(`${target!.id} takes reasoning_effort ${own.join(", ")}, not "${requested}" (see list_models)`);
  }
  const all = [...new Set((models ?? []).flatMap((entry) => entry.reasoningEfforts ?? []))];
  if (all.length > 0) {
    const level = pick(all);
    if (level === undefined) {
      throw new Error(`${provider}'s models take reasoning_effort ${all.join(", ")}, not "${requested}" (see list_models)`);
    }
    return {
      effort: level,
      warnings: target !== undefined ? [] : [`couldn't tell which levels this model takes; "${level}" is passed on as is`],
    };
  }
  if (!KNOWN_EFFORTS.includes(effort)) throw new Error(`unknown reasoning_effort "${requested}"; one of ${KNOWN_EFFORTS.join(", ")}`);
  return {
    effort,
    warnings: models === undefined ? [`couldn't list ${provider}'s models to check reasoning_effort "${effort}"; it is passed on as is`] : [],
  };
}

/** The effort to use: checked, in the agent's spelling, with any warnings added to `warnings`. */
async function checkedEffort(
  context: McpHostContext,
  provider: ProviderId,
  model: string | undefined,
  requested: string | undefined,
  warnings: string[],
): Promise<string | undefined> {
  if (requested === undefined || requested === "default") return requested;
  const checked = await checkEffort(context, provider, model, requested);
  warnings.push(...checked.warnings);
  return checked.effort;
}

/** The requested effort; "default" (any case) means the model's own. */
function effortArg(args: Record<string, unknown>): string | undefined {
  const value = stringArg(args, "reasoning_effort")?.trim();
  if (value === undefined || value === "") return undefined;
  return value.toLowerCase() === "default" ? "default" : value;
}

/** Folders path attachments may come from for a session in `cwd`. */
async function attachRoots(context: McpHostContext, cwd: string | undefined): Promise<string[]> {
  const roots = [...context.attachDirs, await context.uploadDir()];
  if (cwd !== undefined) roots.push(cwd);
  if (context.policy.projects !== undefined) roots.push(...(await projectRoots(context.policy)).map((root) => root.path));
  return roots;
}

/**
 * Resolve the call's attachments into input parts. Images go in as files
 * when the model is known not to take images.
 */
async function attachmentsFor(
  context: McpHostContext,
  args: Record<string, unknown>,
  cwd: string | undefined,
  provider: ProviderId,
  model: string | undefined,
): Promise<{ resolved: ResolvedAttachment[]; warnings: string[] }> {
  const resolved = await resolveAttachments(args["attachments"], context.attachments, await attachRoots(context, cwd));
  const warnings: string[] = [];
  if (resolved.some((entry) => entry.kind === "image")) {
    const capabilities = await capabilitiesOf(provider);
    const models = await modelsFor(context, provider).catch(() => undefined);
    const info = models === undefined
      ? undefined
      : model !== undefined
        ? findModel(models, model)
        : models.find((entry) => entry.isDefault);
    const images = info?.supportsImages ?? (capabilities === undefined || capabilities.imageInput !== "none");
    if (!images) {
      for (const entry of resolved) {
        if (entry.kind !== "image") continue;
        entry.kind = "file";
        entry.part = { type: "file", path: entry.path };
      }
      warnings.push(`${info?.id ?? provider} doesn't take images; they were given to the agent as files to open`);
    }
  }
  return { resolved, warnings };
}

function promptInput(prompt: string, attachments: ResolvedAttachment[]): UserInput {
  if (attachments.length === 0) return prompt;
  const parts: UserInputPart[] = [{ type: "text", text: prompt }];
  for (const entry of attachments) parts.push(entry.part);
  return parts;
}

/** Remember the session's folder asynchronously so git snapshot never blocks prompt dispatch. */
function startRememberDiffBase(context: McpHostContext, host: SessionHost): Promise<void> {
  const state = stateOf(context);
  if (host.cwd === undefined || state.diffBases.has(host.id)) return Promise.resolve();
  const existing = state.diffBasePending.get(host.id);
  if (existing !== undefined) return existing;
  const cwd = host.cwd;
  const id = host.id;
  const work = (async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const base = await Promise.race([
      snapshotWorktree(cwd),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 8000);
      }),
    ]).finally(() => clearTimeout(timer));
    if (base !== undefined) state.diffBases.set(id, base);
  })().finally(() => {
    if (state.diffBasePending.get(id) === work) state.diffBasePending.delete(id);
  });
  state.diffBasePending.set(id, work);
  return work;
}

async function checkFolder(context: McpHostContext, rawCwd: string | undefined): Promise<string | undefined> {
  const cwd = rawCwd !== undefined ? expandHome(rawCwd) : undefined;
  if (cwd === undefined && context.policy.projects === undefined) {
    throw new Error("cwd is required: pick a folder with list_projects or list_directory");
  }
  if (cwd !== undefined) {
    if (!isAbsolute(cwd)) throw new Error("cwd must be an absolute path (or start with ~/)");
    const info = await stat(cwd).catch(() => undefined);
    if (!info?.isDirectory()) throw new Error(`no folder at ${cwd}`);
  }
  return cwd;
}

function permissionArg(args: Record<string, unknown>, key: McpKeyInfo, fallback?: PermissionMode): PermissionMode {
  const requested = args["permission_mode"];
  const mode = requested == null
    ? (fallback !== undefined && modeWithin(fallback, key.maxMode) ? fallback : defaultMode(key))
    : MODES.find((option) => option === requested);
  if (!mode) throw new Error(`permission_mode must be one of ${MODES.join(", ")}`);
  if (!modeWithin(mode, key.maxMode)) throw new Error(`this API key allows sessions up to ${key.maxMode}, not ${mode}`);
  return mode;
}

function stringList(args: Record<string, unknown>, name: string): string[] | undefined {
  const value = args[name];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    throw new Error(`${name} must be a list of absolute paths`);
  }
  return (value as string[]).map(expandHome);
}

function withExtras(
  description: Record<string, unknown>,
  warnings: string[],
  attachments: ResolvedAttachment[],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ...description,
    ...extra,
    ...(attachments.length > 0 ? { attachments: attachments.map(describeAttachment) } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

const TOOLS: Tool[] = [
  {
    name: "list_agents",
    title: "List agents",
    description: "Installed/signed-in coding agents on this machine.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    run: async (_args, { context }) => ({
      agents: (await context.detect()).map((status) => ({
        agent: status.provider,
        installed: status.installed,
        ...(status.authenticated !== undefined ? { signed_in: status.authenticated } : {}),
        ...(status.version !== undefined ? { version: status.version } : {}),
      })),
    }),
  },
  {
    name: "list_models",
    title: "List models",
    description: "Models, reasoning efforts, and image support for `agent` (cached 10m).",
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", enum: [...PROVIDER_IDS] },
        include_hidden: { type: "boolean" },
      },
    },
    annotations: { readOnlyHint: true },
    run: async (args, { context }) => {
      const provider = await pickAgent(context, stringArg(args, "agent"));
      const [models, capabilities] = await Promise.all([modelsFor(context, provider), capabilitiesOf(provider)]);
      const effortControl = capabilities === undefined || capabilities.reasoningControls !== "none";
      const imageInput = capabilities === undefined || capabilities.imageInput !== "none";
      return {
        agent: provider,
        reasoning_effort_supported: effortControl,
        models: models
          .filter((model) => args["include_hidden"] === true || !model.hidden)
          .map((model) => ({
            id: model.id,
            name: model.displayName || model.id,
            default: model.isDefault === true,
            reasoning_efforts: effortControl ? (model.reasoningEfforts ?? []) : [],
            ...(effortControl && model.defaultReasoningEffort !== undefined ? { default_effort: model.defaultReasoningEffort } : {}),
            supports_images: model.supportsImages ?? imageInput,
            ...(model.description !== undefined ? { description: model.description } : {}),
            ...(model.status !== undefined && model.status !== "active" ? { status: model.status } : {}),
            ...(model.contextWindow !== undefined ? { context_window: model.contextWindow } : {}),
            ...(model.hidden ? { hidden: true } : {}),
          })),
      };
    },
  },
  {
    name: "list_projects",
    title: "List projects",
    description: "Allowed or recent project folders for sessions.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    run: async (_args, { context }) => {
      const restricted = context.policy.projects !== undefined;
      return {
        restricted,
        projects: context.projects(),
        ...(restricted ? {} : { home: homedir() }),
      };
    },
  },
  {
    name: "list_directory",
    title: "List subfolders",
    description: "List subfolders of `path` (default home/project roots).",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
    },
    annotations: { readOnlyHint: true },
    run: async (args, { context }) => {
      const path = stringArg(args, "path");
      const listing = await listDirectory(context.policy, path !== undefined ? expandHome(path) : undefined);
      return {
        path: listing.path,
        parent: listing.parent,
        folders: listing.entries.map((entry) => ({ name: entry.name, path: entry.path, ...(entry.repo ? { git: true } : {}) })),
        ...(listing.truncated ? { truncated: true } : {}),
      };
    },
  },
  {
    name: "list_sessions",
    title: "List sessions",
    description: "Active and recent resumable (`closed_sessions`) agent sessions.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    run: async (_args, { context }) => {
      const listed = context
        .sessions()
        .sort((a, b) => (b.info.updatedAt ?? 0) - (a.info.updatedAt ?? 0));
      const known = new Set(listed.map(({ info }) => info.sessionId));
      const closed = context
        .records()
        .filter((record) => !known.has(record.sessionId) && record.nativeSessionId !== undefined)
        .filter((record) => Date.now() - record.updatedAt < 7 * 24 * 60 * 60_000)
        .slice(0, 30);
      return {
        sessions: listed.map(({ info, host }) => {
          const snapshotStart = host?.live ? host.snapshot().activeTurnStartedAt : undefined;
          return {
            session_id: info.sessionId,
            agent: info.provider,
            status: info.status === "ended" ? "ended" : info.pendingPermissions ? "needs_input" : info.busy ? "working" : "idle",
            ...(info.title !== undefined ? { title: info.title } : {}),
            ...(info.cwd !== undefined ? { cwd: info.cwd } : {}),
            ...((host?.model ?? info.model) !== undefined ? { model: host?.model ?? info.model } : {}),
            ...(host?.reasoningEffort !== undefined ? { reasoning_effort: host.reasoningEffort } : {}),
            ...((host?.permissionMode ?? info.permissionMode) !== undefined
              ? { permission_mode: host?.permissionMode ?? info.permissionMode }
              : {}),
            ...(info.nativeSessionId !== undefined ? { native_session_id: info.nativeSessionId } : {}),
            ...(info.pendingPermissions ? { pending_requests: info.pendingPermissions } : {}),
            ...(snapshotStart !== undefined ? { turn_started_at: iso(snapshotStart) } : {}),
            created_at: iso(info.createdAt),
            ...(info.updatedAt !== undefined ? { updated_at: iso(info.updatedAt) } : {}),
          };
        }),
        ...(closed.length > 0
          ? {
              closed_sessions: closed.map((record) => ({
                session_id: record.sessionId,
                agent: record.provider,
                ...(record.title !== undefined ? { title: record.title } : {}),
                ...(record.cwd !== undefined ? { cwd: record.cwd } : {}),
                ...(record.model !== undefined ? { model: record.model } : {}),
                native_session_id: record.nativeSessionId,
                ...(record.endedAt !== undefined ? { closed_at: iso(record.endedAt) } : {}),
                updated_at: iso(record.updatedAt),
                resumable: true,
              })),
            }
          : {}),
      };
    },
  },
  {
    name: "start_session",
    title: "Start session",
    description: "Start a coding agent in `cwd` with `prompt` and optional `attachments`; waits up to `wait_seconds` (default 45).",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string" },
        cwd: { type: "string" },
        agent: { type: "string", enum: [...PROVIDER_IDS] },
        model: modelSchema,
        reasoning_effort: effortSchema,
        permission_mode: permissionSchema,
        attachments: attachmentsSchema,
        system_prompt: { type: "string" },
        additional_directories: { type: "array", items: { type: "string" } },
        wait_seconds: waitSchema,
      },
      required: ["prompt"],
    },
    annotations: { destructiveHint: true },
    run: async (args, call) => {
      const { context, key, signal } = call;
      const prompt = stringArg(args, "prompt", true);
      const mode = permissionArg(args, key);
      const cwd = await checkFolder(context, stringArg(args, "cwd"));
      const provider = await pickAgent(context, stringArg(args, "agent"));
      const model = stringArg(args, "model");
      const warnings: string[] = [];
      if (model !== undefined) warnings.push(...(await checkModel(context, provider, model)));
      const effort = await checkedEffort(context, provider, model, effortArg(args), warnings);
      const { resolved, warnings: attachWarnings } = await attachmentsFor(context, args, cwd, provider, model);
      warnings.push(...attachWarnings);
      const systemPrompt = stringArg(args, "system_prompt");
      const additional = stringList(args, "additional_directories");
      const host = await context.hostSession(provider, {
        ...(cwd !== undefined ? { cwd } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(effort !== undefined && effort !== "default" ? { reasoningEffort: effort as ReasoningEffort } : {}),
        ...(systemPrompt !== undefined ? { systemPrompt } : {}),
        ...(additional !== undefined ? { additionalDirectories: additional } : {}),
        permissionMode: mode,
      });
      const diffBase = startRememberDiffBase(context, host);
      const turnId = randomUUID();
      await context.prompt(host, turnId, promptInput(prompt, resolved));
      const wait = remainingWait(call, args);
      if (wait > 0) {
        await Promise.all([waitFor(host, turnId, wait, signal), diffBase]);
      }
      return withExtras(describeSession(host, turnId), warnings, resolved);
    },
  },
  {
    name: "send_message",
    title: "Message session",
    description: 'Send follow-up `prompt` (queues if busy; auto-revives stopped sessions; `reasoning_effort: "default"` resets effort). Waits up to `wait_seconds` (default 45).',
    inputSchema: {
      type: "object",
      properties: {
        session_id: sessionIdSchema,
        prompt: { type: "string" },
        model: modelSchema,
        reasoning_effort: effortSchema,
        attachments: attachmentsSchema,
        wait_seconds: waitSchema,
      },
      required: ["session_id", "prompt"],
    },
    annotations: { destructiveHint: true },
    run: async (args, call) => {
      const { context, signal } = call;
      const prompt = stringArg(args, "prompt", true);
      const { host, revived } = await drivableHost(call, args);
      const provider = host.session.provider;
      const state = stateOf(context);
      const override = state.overrides.get(host) ?? {};
      const model = stringArg(args, "model");
      const warnings: string[] = [];
      if (model !== undefined && model !== host.model) warnings.push(...(await checkModel(context, provider, model)));
      const effort = await checkedEffort(context, provider, model ?? override.model ?? host.model, effortArg(args), warnings);
      const { resolved, warnings: attachWarnings } = await attachmentsFor(context, args, host.cwd, provider, model ?? host.model);
      warnings.push(...attachWarnings);
      // Per-turn options, never setModel: a busy session queues this message,
      // and the switch belongs to it, not to the turn already running.
      if (model !== undefined) override.model = model;
      if (effort === "default") delete override.effort;
      else if (effort !== undefined) override.effort = effort;
      state.overrides.set(host, override);
      const turnOptions: TurnOptions = {
        // What the user stopped goes on when they say so, not when another agent writes.
        keepQueueHeld: true,
        ...(override.model !== undefined ? { model: override.model } : {}),
        ...(effort === "default"
          ? { reasoningEffort: null }
          : override.effort !== undefined
            ? { reasoningEffort: override.effort as ReasoningEffort }
            : {}),
      };
      if (model !== undefined) host.model = model;
      if (effort === "default") host.reasoningEffort = undefined;
      else if (effort !== undefined) host.reasoningEffort = effort;
      const diffBase = startRememberDiffBase(context, host);
      const turnId = randomUUID();
      await context.prompt(host, turnId, promptInput(prompt, resolved), turnOptions);
      const wait = remainingWait(call, args);
      if (wait > 0) {
        await Promise.all([waitFor(host, turnId, wait, signal), diffBase]);
      }
      return withExtras(describeSession(host, turnId), warnings, resolved, revived ? { resumed: true } : {});
    },
  },
  {
    name: "resume_session",
    title: "Resume session",
    description: "Resume an earlier `agent` conversation by `native_session_id` (optional `prompt` + `attachments`).",
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", enum: [...PROVIDER_IDS] },
        native_session_id: { type: "string" },
        cwd: { type: "string" },
        model: modelSchema,
        reasoning_effort: effortSchema,
        permission_mode: permissionSchema,
        prompt: { type: "string" },
        attachments: attachmentsSchema,
        wait_seconds: waitSchema,
      },
      required: ["agent", "native_session_id"],
    },
    annotations: { destructiveHint: true },
    run: async (args, call) => {
      const { context, key, signal } = call;
      const provider = await pickAgent(context, stringArg(args, "agent", true));
      const nativeId = stringArg(args, "native_session_id", true);
      const prompt = stringArg(args, "prompt");
      const model = stringArg(args, "model");
      const requestedEffort = effortArg(args);
      const warnings: string[] = [];
      let host = context
        .sessions()
        .map((entry) => entry.host)
        .find((entry) => entry?.live && entry.session.provider === provider && entry.session.nativeSessionId === nativeId);
      let resumed: "already_running" | "resumed" = "already_running";
      if (host !== undefined) {
        checkDrivable(host, key);
        if (model !== undefined || requestedEffort !== undefined) {
          warnings.push("the session was already running, so model and reasoning_effort were left as they are; send_message can switch them");
        }
      } else {
        const capabilities = await capabilitiesOf(provider);
        if (capabilities?.resume === "none") throw new Error(`${provider} can't resume a conversation; start a new session`);
        const record = context.records().find((entry) => entry.provider === provider && entry.nativeSessionId === nativeId);
        const mode = permissionArg(args, key, record?.permissionMode);
        const cwd = await checkFolder(context, stringArg(args, "cwd") ?? record?.cwd);
        const useModel = model ?? record?.model;
        if (model !== undefined) warnings.push(...(await checkModel(context, provider, model)));
        const effort = await checkedEffort(context, provider, useModel, requestedEffort, warnings);
        const useEffort = effort === "default" ? undefined : (effort ?? record?.reasoningEffort);
        const reuseId = record !== undefined && findHost(context, record.sessionId)?.live !== true ? record.sessionId : undefined;
        host = await context.hostSession(
          provider,
          {
            ...(cwd !== undefined ? { cwd } : {}),
            ...(useModel !== undefined ? { model: useModel } : {}),
            ...(useEffort !== undefined ? { reasoningEffort: useEffort as ReasoningEffort } : {}),
            ...(record?.additionalDirectories !== undefined ? { additionalDirectories: record.additionalDirectories } : {}),
            permissionMode: mode,
          },
          {
            resume: nativeId,
            ...(reuseId !== undefined ? { id: reuseId } : {}),
            ...(record?.title !== undefined ? { title: record.title } : {}),
          },
        );
        resumed = "resumed";
      }
      const diffBase = startRememberDiffBase(context, host);
      if (prompt === undefined) {
        await diffBase;
        return withExtras(describeSession(host), warnings, [], { resumed });
      }
      const { resolved, warnings: attachWarnings } = await attachmentsFor(context, args, host.cwd, provider, host.model);
      warnings.push(...attachWarnings);
      const turnId = randomUUID();
      await context.prompt(host, turnId, promptInput(prompt, resolved));
      const wait = remainingWait(call, args);
      if (wait > 0) {
        await Promise.all([waitFor(host, turnId, wait, signal), diffBase]);
      }
      return withExtras(describeSession(host, turnId), warnings, resolved, { resumed });
    },
  },
  {
    name: "get_session",
    title: "Check session",
    description: "Status, latest reply, usage, and pending requests; optional `wait_seconds` (default 0).",
    inputSchema: {
      type: "object",
      properties: {
        session_id: sessionIdSchema,
        wait_seconds: waitSchema,
      },
      required: ["session_id"],
    },
    annotations: { readOnlyHint: true },
    run: async (args, call) => {
      const id = stringArg(args, "session_id", true);
      const host = findHost(call.context, id);
      if (host === undefined) {
        const record = call.context.record(id);
        if (record === undefined) throw unknownSession(id);
        return describeRecord(record);
      }
      await waitFor(host, undefined, remainingWait(call, args, 0), call.signal);
      return describeSession(host);
    },
  },
  {
    name: "get_transcript",
    title: "Read transcript",
    description: "Recent turns (`limit`, default 20), active turn, and queued messages.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: sessionIdSchema,
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      required: ["session_id"],
    },
    annotations: { readOnlyHint: true },
    run: async (args, call) => {
      const host = hostFor(call, args);
      const rawLimit = args["limit"];
      const limit = typeof rawLimit === "number" && Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, Math.floor(rawLimit))) : 20;
      const snapshot = host.snapshot();
      const turns = snapshot.settledTurns.slice(-limit).map((turn) => {
        const input = inputText(turn.input);
        return {
          ...describeTurn(turn, MAX_TRANSCRIPT_REPLY_CHARS),
          prompt: clip(input.text, MAX_TRANSCRIPT_REPLY_CHARS),
          ...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
        };
      });
      // Oldest turns go first when the whole is too long.
      let dropped = 0;
      while (turns.length > 1 && JSON.stringify(turns).length > MAX_REPLY_CHARS) {
        turns.shift();
        dropped += 1;
      }
      const active = snapshot.activeTurnId !== undefined ? host.activity() : undefined;
      const activeInput = inputText(snapshot.activeTurnInput);
      return {
        session_id: host.id,
        agent: host.session.provider,
        ...(snapshot.nativeSessionId !== undefined ? { native_session_id: snapshot.nativeSessionId } : {}),
        turns,
        ...(dropped > 0 ? { older_turns_cut: dropped } : {}),
        ...(snapshot.activeTurnId !== undefined
          ? {
              running: {
                turn_id: snapshot.activeTurnId,
                prompt: clip(activeInput.text, MAX_TRANSCRIPT_REPLY_CHARS),
                ...(activeInput.attachments !== undefined ? { attachments: activeInput.attachments } : {}),
                ...(active?.text !== undefined ? { reply_so_far: clip(active.text, MAX_TRANSCRIPT_REPLY_CHARS) } : {}),
                ...(snapshot.activeTurnStartedAt !== undefined ? { started_at: iso(snapshot.activeTurnStartedAt) } : {}),
              },
            }
          : {}),
        ...(snapshot.queuedTurns.length > 0
          ? {
              queued: snapshot.queuedTurns.map((entry) => {
                const input = inputText(entry.input);
                return {
                  turn_id: entry.turnId,
                  prompt: clip(input.text, 2000),
                  ...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
                };
              }),
            }
          : {}),
        ...(snapshot.settledTurns.length === 0 && snapshot.activeTurnId === undefined
          ? { note: "No turns yet through this server (a resumed or restarted session starts its history here)." }
          : {}),
      };
    },
  },
  {
    name: "get_diff",
    title: "Show diff",
    description: "Git changes since `session_start` (default) or `last_commit` (optional `stat_only`, `path`, `if_none_match` ETag).",
    inputSchema: {
      type: "object",
      properties: {
        session_id: sessionIdSchema,
        stat_only: { type: "boolean" },
        since: { type: "string", enum: ["session_start", "last_commit"] },
        path: { type: "string" },
        if_none_match: { type: "string" },
      },
      required: ["session_id"],
    },
    annotations: { readOnlyHint: true },
    run: async (args, call) => {
      const id = stringArg(args, "session_id", true);
      const host = findHost(call.context, id);
      const cwd = host?.cwd ?? call.context.record(id)?.cwd;
      if (host === undefined && call.context.record(id) === undefined) throw unknownSession(id);
      if (cwd === undefined) throw new Error("this session has no folder on record, so there is no diff");
      const since = stringArg(args, "since") ?? "session_start";
      if (since !== "session_start" && since !== "last_commit") throw new Error('since must be "session_start" or "last_commit"');
      const path = stringArg(args, "path");
      if (path !== undefined && (isAbsolute(path) || path.split(/[\\/]/).includes(".."))) {
        throw new Error("path must be relative to the repository root, without ..");
      }
      const ifNoneMatch = stringArg(args, "if_none_match");
      if (since === "session_start") {
        await stateOf(call.context).diffBasePending.get(id);
      }
      const base = since === "session_start" ? stateOf(call.context).diffBases.get(id) : undefined;
      const result = await worktreeDiff(cwd, base, {
        statOnly: args["stat_only"] === true,
        ...(path !== undefined ? { path } : {}),
        maxChars: MAX_REPLY_CHARS,
      });
      const files = result.files.map((file) => `${file.status} ${file.path}`);
      const etag = createHash("sha256")
        .update(JSON.stringify([files, result.stat, result.diff ?? ""]))
        .digest("base64url")
        .slice(0, 16);
      if (ifNoneMatch !== undefined && ifNoneMatch === etag) {
        return {
          session_id: id,
          repository: result.root,
          since: result.against === "session_start" ? "session_start" : "last_commit",
          etag,
          not_modified: true,
        };
      }
      return {
        session_id: id,
        repository: result.root,
        since: result.against === "session_start" ? "session_start" : "last_commit",
        ...(since === "session_start" && base === undefined
          ? { note: "Klein didn't see this session start, so this is everything since the last commit." }
          : {}),
        files,
        stat: result.stat,
        ...(result.diff !== undefined ? { diff: result.diff } : {}),
        ...(result.truncated ? { truncated: true } : {}),
        ...(result.files.length === 0 ? { summary: "No changes." } : {}),
        etag,
      };
    },
  },
  {
    name: "respond",
    title: "Answer agent",
    description: "Approve/deny `request_id` or pass question `answers` (`{id: label|labels}`), then wait `wait_seconds`.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: sessionIdSchema,
        request_id: { type: "string" },
        decision: { type: "string", enum: ["allow", "deny"] },
        remember: { type: "boolean" },
        answers: {
          type: "object",
          additionalProperties: { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] },
        },
        message: { type: "string" },
        wait_seconds: waitSchema,
      },
      required: ["session_id", "request_id", "decision"],
    },
    annotations: { destructiveHint: true },
    run: async (args, call) => {
      const host = hostFor(call, args);
      checkDrivable(host, call.key);
      const requestId = stringArg(args, "request_id", true);
      const decision = args["decision"];
      if (decision !== "allow" && decision !== "deny") throw new Error('decision must be "allow" or "deny"');
      const response: PermissionResponse = { behavior: decision };
      if (args["remember"] === true) response.scope = "session";
      const message = stringArg(args, "message");
      if (message !== undefined) response.message = message;
      const rawAnswers = args["answers"];
      if (rawAnswers !== undefined && rawAnswers !== null) {
        if (typeof rawAnswers !== "object" || Array.isArray(rawAnswers)) throw new Error("answers must be an object");
        const answers: Record<string, string[]> = {};
        for (const [question, value] of Object.entries(rawAnswers as Record<string, unknown>)) {
          const list = Array.isArray(value) ? value : [value];
          if (!list.every((entry): entry is string => typeof entry === "string")) {
            throw new Error(`answers.${question} must be a string or a list of strings`);
          }
          answers[question] = list;
        }
        response.answers = answers;
      }
      await host.respond(requestId, response);
      await waitFor(host, undefined, remainingWait(call, args), call.signal);
      return describeSession(host);
    },
  },
  {
    name: "interrupt",
    title: "Stop turn",
    description: "Interrupt active turn (optional `clear_queue:true`).",
    inputSchema: {
      type: "object",
      properties: {
        session_id: sessionIdSchema,
        clear_queue: { type: "boolean" },
      },
      required: ["session_id"],
    },
    annotations: {},
    run: async (args, call) => {
      const host = hostFor(call, args);
      checkDrivable(host, call.key);
      const canceled: string[] = [];
      if (args["clear_queue"] === true) {
        for (const entry of [...host.session.queuedTurns]) {
          if (host.session.cancelQueued(entry.turnId)) canceled.push(entry.turnId);
        }
      }
      await host.session.interrupt();
      return { ...describeSession(host), ...(canceled.length > 0 ? { canceled_turn_ids: canceled } : {}) };
    },
  },
  {
    name: "cancel_queued",
    title: "Drop queued",
    description: "Drop queued `turn_id` (or all queued messages).",
    inputSchema: {
      type: "object",
      properties: {
        session_id: sessionIdSchema,
        turn_id: { type: "string" },
      },
      required: ["session_id"],
    },
    annotations: {},
    run: async (args, call) => {
      const host = hostFor(call, args);
      checkDrivable(host, call.key);
      const turnId = stringArg(args, "turn_id");
      const targets = turnId !== undefined ? [turnId] : host.session.queuedTurns.map((entry) => entry.turnId);
      const canceled = targets.filter((target) => host.session.cancelQueued(target));
      if (turnId !== undefined && canceled.length === 0) {
        throw new Error(`no queued message "${turnId}"; it may have started already (see get_session)`);
      }
      return { ...describeSession(host), canceled_turn_ids: canceled };
    },
  },
  {
    name: "steer",
    title: "Steer queued",
    description: "Deliver queued `turn_id` (default first) now instead of after running turn; optional `wait_seconds` (default 0).",
    inputSchema: {
      type: "object",
      properties: {
        session_id: sessionIdSchema,
        turn_id: { type: "string" },
        wait_seconds: waitSchema,
      },
      required: ["session_id"],
    },
    annotations: { destructiveHint: true },
    run: async (args, call) => {
      const host = hostFor(call, args);
      checkDrivable(host, call.key);
      const turnId = stringArg(args, "turn_id") ?? host.session.queuedTurns[0]?.turnId;
      if (turnId === undefined) throw new Error("no message is queued; send_message to a busy session queues one");
      const steered = await host.session.steer(turnId);
      if (!steered) throw new Error(`no queued message "${turnId}"; it may have started already (see get_session)`);
      await waitFor(host, turnId, remainingWait(call, args, 0), call.signal);
      return { ...describeSession(host, turnId), steered_turn_id: turnId };
    },
  },
  {
    name: "close_session",
    title: "Close session",
    description: "Stop session's agent (conversation remains resumable).",
    inputSchema: { type: "object", properties: { session_id: sessionIdSchema }, required: ["session_id"] },
    annotations: {},
    run: async (args, call) => {
      const host = hostFor(call, args);
      checkDrivable(host, call.key);
      await host.session.close();
      return {
        session_id: host.id,
        status: "ended",
        ...(host.session.nativeSessionId !== undefined ? { native_session_id: host.session.nativeSessionId } : {}),
      };
    },
  },
];

/** Tool names, for tests and docs. */
export const MCP_TOOL_NAMES = TOOLS.map((tool) => tool.name);
