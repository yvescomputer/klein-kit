import { createServer as createHttpServer } from "node:http";
import type { IncomingMessage, RequestListener, Server as HttpServer, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createServer as createHttpsServer } from "node:https";
import { createGunzip, createInflate } from "node:zlib";
import {
  X509Certificate,
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { mkdtemp, readdir, rm, stat, unlink, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import {
  accountPreferences, createAgent, describeProviderAccounts, preferProviderAccount, resumeSession, detectProviders, disposeWarmPools, getAdapter, listProviderAccounts, PROVIDER_IDS,
  ProviderNotAuthenticatedError, ProviderNotInstalledError, warmSession,
} from "@klein-kit/core";
import type { AgentSession, ModelInfo, PermissionMode, ProviderId, ReasoningEffort, UserInput } from "@klein-kit/core";
import { validateDefinition } from "@klein-kit/orchestrate";
import {
  BATCH_WINDOW_HEADER,
  BLOB_LINKED_PATH,
  BLOB_MEDIA_PREFIX,
  BLOB_PETS_PREFIX,
  BLOB_UPLOAD_PATH,
  CAPABILITIES_HEADER,
  CLOSE_UNAUTHORIZED,
  DEFAULT_PORT,
  MCP_PATH,
  PAIR_EXCHANGE_PATH,
  PAIR_SECRET_MAX_CUSTOM,
  PAIR_SECRET_MAX_DEFAULT,
  PROTOCOL_VERSION,
  REMOTE_PATH,
  REMOTE_SELF,
  TOKEN_SUBPROTOCOL_PREFIX,
  WS_PATH,
  WS_SUBPROTOCOL,
  decodePairCode,
  encodePairCode,
  isTailscaleIpv4,
} from "@klein-kit/protocol";
import type {
  AttachHostOptions,
  EventSubscriber,
} from "./host.js";
import type {
  AppearanceInfo,
  DesktopRemoteSettings,
  EventFrame,
  HelloFrame,
  InitialPrompt,
  McpStatus,
  OpName,
  OpParams,
  OpResult,
  PairExchangeResult,
  ClientFrame,
  ResponseFrame,
  ServerSettings,
  ServerSettingsPatch,
  ProjectInfo,
  SessionInfo,
  SettledTurn,
  ThreadAction,
  WireCapability,
  WireSessionOptions,
  WorkflowSnapshot,
} from "@klein-kit/protocol";
import { ConnectionEventBatcher } from "./batcher.js";
import { pairedComputer, type PairedComputerHost } from "./paired-computer.js";
import type { RemoteControlHost } from "./remote-control.js";
import { RemoteSockets } from "./remote-sockets.js";
import { standaloneHandoffInput } from "./handoff.js";
import { SessionHost } from "./host.js";
import { linkedFile, linkedFileResponse } from "./linked-files.js";
import { WorkflowHost } from "./workflow-host.js";
import type { MachineOptions } from "./machine-monitor.js";
import { MachineHost } from "./machine-host.js";
import { BackgroundWorkflows } from "./machine-workflows.js";
import type { WorkflowSubscriber } from "./workflow-host.js";
import { WideSender, canCompressWide } from "./wide-compression.js";
import { HistoryVersions } from "./history-versions.js";
import { OpError, toWireError } from "./op-error.js";
import { listDirectory, makeDirectory, MAX_REPO_PATHS, repoIdentities } from "./browse.js";
import { handleMcpRequest } from "./mcp.js";
import type { HostSessionExtra, McpHostContext } from "./mcp.js";
import { DEFAULT_ATTACH_HOSTS, safeName } from "./attachments.js";
import { MAX_RECORDS, memorySessionStore, pruneRecords } from "./session-records.js";
import type { SessionRecord, SessionRecordStore } from "./session-records.js";
import { McpKeyring } from "./mcp-keys.js";
import type { McpStore } from "./mcp-keys.js";
import {
  checkPermissionMode,
  DEFAULT_REMOTE_MODE,
  parsePermissionMode,
  pickTurnOptions,
  pickSessionOptions,
  safestPermissionMode,
  sanitizeSessionOptions,
  sanitizeWorkflow,
} from "./policy.js";
import type { SafeSessionOptions, SessionPolicy } from "./policy.js";
import { SessionLists } from "./session-list.js";

const SERVER_VERSION = "1.5.0-next.0";
/** Wire extensions advertised in HelloFrame.capabilities and activatable via client.hello or 0-RTT headers. */
const SERVER_CAPABILITIES: readonly WireCapability[] = [
  "machines",
  "terminal",
  "terminal-stream",
  "event-batch",
  "compact-events",
  "etag",
  ...(canCompressWide ? ["zstd" as const] : []),
  "delta-attach",
  "http-blobs",
  "linked-files",
  "push-sync",
  "session-list-changes",
  "create-with-prompt",
  "warm-session",
  "steer-join",
  "accounts",
];
const SERVER_CAPABILITY_SET: ReadonlySet<string> = new Set<string>(SERVER_CAPABILITIES);
/** How long a models.list probe may take before its CLI is given up on. */
const MODELS_PROBE_TIMEOUT_MS = 60_000;
/** How long a provider's model list is cached per server instance. */
const MODELS_CACHE_TTL_MS = 10 * 60_000;
const EMPTY_MODELS_CACHE_TTL_MS = 30_000;
/** How long provider detection results are cached per server instance. */
const DETECT_CACHE_TTL_MS = 60_000;
/** How long a generated Tailscale pair code stays valid, ms (10 minutes). */
const PAIR_CODE_TTL_MS = 10 * 60_000;
/** Rate-limit window for failed pair-code attempts per client IP. */
const PAIR_RATE_WINDOW_MS = 5 * 60_000;
const PAIR_MAX_ATTEMPTS_PER_IP = 5;
const PAIR_MAX_TOTAL_FAILURES = 10;
/** Session records are written at most this often (sooner on shutdown). */
const RECORDS_WRITE_INTERVAL_MS = 15_000;

/** Sessions owned by an embedding app; stopping the listener never closes them. */
export interface SessionSource {
  list(): SessionInfo[];
  get(sessionId: string): SessionHost | undefined;
  open(sessionId: string): Promise<SessionHost>;
  history?(sessionId: string): Promise<OpResult<"session.history">>;
  create(provider: ProviderId, options: WireSessionOptions, nativeSessionId?: string): Promise<SessionHost>;
  /** Route prompts through app bookkeeping (attachments, checkpoints, persistence). */
  prompt?(host: SessionHost, params: OpParams<"prompt">): Promise<OpResult<"prompt">>;
  /** The same for a queued prompt's new words. */
  replaceQueued?(host: SessionHost, turnId: string, input: UserInput): Promise<boolean>;
  /** Start a new provider in place and accept the next turn through app bookkeeping. */
  handoff?(host: SessionHost, params: OpParams<"session.handoff">): Promise<OpResult<"session.handoff">>;
  setModel?(host: SessionHost, model: string): Promise<void>;
  setPermissionMode?(host: SessionHost, mode: PermissionMode): Promise<void>;
  /** Left out, the session itself goes over to the account. */
  setAccount?(host: SessionHost, account: string): Promise<void>;
  /** Left out, only sessions started from then on run on the account. */
  preferAccount?(provider: ProviderId, account: string): Promise<void>;
  /**
   * Thread housekeeping the embedding app offers clients (advertised in the
   * hello frame). Each needs its method below: rename, pin and archive go
   * through `update`.
   */
  threadActions?: ThreadAction[];
  update?(sessionId: string, changes: { title?: string; pinned?: boolean; archived?: boolean }): Promise<SessionInfo>;
  delete?(sessionId: string): Promise<void>;
  fork?(sessionId: string): Promise<SessionInfo>;
  /** Speculatively pre-warm a standby session or provider daemon before first prompt. */
  warmSession?(params: OpParams<"session.warm">): Promise<boolean>;
  /** Subscribe to session list/status changes for real-time push-sync to clients. */
  onChange?(listener: (urgent?: boolean) => void): () => void;
}

export interface KleinServerOptions {
  /** Host-owned resource policies, independent of remotely editable settings. */
  machine?: MachineOptions;
  /** Opt-in pairing with an interactive desktop. Headless servers omit this. */
  pairedComputer?: PairedComputerHost;
  /** Lets paired devices see and operate screens. Offered only with `tls`. */
  remoteControl?: RemoteControlHost;
  /** Defaults to 12199 (0x2FA7 — International Klein Blue). 0 picks a free port. */
  port?: number;
  /**
   * Defaults to 127.0.0.1. Bind wider only behind SSH/Tailscale or similar.
   * Several addresses all listen on the same port; `url` names the first.
   */
  host?: string | readonly string[];
  /** Bearer token clients must present. Generated and reported when omitted. */
  token?: string;
  /** Share the embedding app's persisted and running sessions. */
  sessionSource?: SessionSource;
  /** Replay ring buffer size per session. Default 5000. */
  maxBufferedEvents?: number;
  /** Settled-turn history per session, for gap recovery. Default 256. */
  maxSettledTurns?: number;
  /** How long an ended session stays attachable, ms. Default 300 000. */
  retainClosedMs?: number;
  /** WebSocket keepalive ping interval, ms. 0 disables. Default 30 000. */
  heartbeatMs?: number;
  /** Receives one-line log messages. Default: silent. */
  log?: (line: string) => void;
  /** Called with the number of signed-in clients whenever one connects or leaves. */
  onClients?: (count: number) => void;
  /**
   * Working directories advertised to clients for new sessions. When set,
   * it is also an allowlist: every session and workflow cwd must be absolute
   * and resolve (after symlinks) inside one of these paths, or the op fails
   * with BAD_REQUEST. When omitted, clients may pick any cwd on the machine.
   */
  projects?: () => ProjectInfo[];
  /**
   * Folders advertised by projects.list when `projects` is not set: a hint
   * for clients (recent folders, say), never a restriction.
   */
  suggestedProjects?: () => ProjectInfo[];
  /** Called with a session's cwd each time it accepts a prompt, e.g. to keep recent folders. */
  onFolderUsed?: (path: string) => void;
  /**
   * Permission modes remote clients may use (session.create/resume,
   * setPermissionMode, workflows). A session without an explicit mode counts
   * as "accept-edits". Workflow verify steps (raw shell commands) need
   * "full-auto" in the list. Default: all modes.
   */
  permissionModes?: PermissionMode[];
  /**
   * Close a hosted session after it has had no attached clients and no
   * running or queued turn for this long, ms. 0 disables. Default 1 800 000.
   */
  idleSessionTimeoutMs?: number;
  /** Decoded byte cap for client uploads. Default 25 MiB. */
  maxUploadBytes?: number;
  /** Uploads older than this are deleted, ms. Default 86 400 000 (24 h). */
  uploadRetentionMs?: number;
  /** Largest accepted WebSocket message, bytes. Default: base64 upload cap + 1 MiB. */
  maxPayloadBytes?: number;
  /**
   * Enable WebSocket RFC 7692 `permessage-deflate` compression (with sliding
   * context takeover across frames). Default true.
   */
  compression?: boolean;
  /**
   * PEM certificate (chain) and private key. When given the server speaks
   * wss:// and reports the leaf's SHA-256 in `certFingerprint`, which clients
   * can pin (see the client's `fingerprint` option) for self-signed certs.
   */
  tls?: { cert: string | Buffer; key: string | Buffer };
  /** How long close() waits for hosted sessions to shut down, ms. Default 10 000. */
  closeTimeoutMs?: number;
  /**
   * Host an MCP endpoint at {@link MCP_PATH} for MCP clients (Claude, Cursor,
   * ChatGPT…), configured through this store: on/off and API keys, which
   * clients manage with the mcp.* ops. Without it, the endpoint and the ops
   * answer NOT_FOUND.
   */
  mcp?: McpStore;
  /**
   * Folders MCP clients may attach files from by path, besides a session's
   * own folder and the server's projects. Default: none.
   */
  attachDirs?: readonly string[];
  /**
   * Hosts MCP clients may attach files from by URL (https only): exact names,
   * "*.example.com" for subdomains, or "*". Default: S3 presigned links
   * (*.amazonaws.com). An empty list turns URL
   * attachments off.
   */
  attachAllowHosts?: readonly string[];
  /**
   * Where hosted sessions are remembered, so an MCP client can carry on in a
   * session after its agent was closed (idle, or a server restart): the next
   * message resumes the same conversation under the same id. Default: in memory.
   */
  sessionRecords?: SessionRecordStore;
  /**
   * The embedding app's themes and pets, for clients to look the same (the
   * iOS app follows the desktop's). Default: none.
   */
  appearance?: () => AppearanceInfo | Promise<AppearanceInfo>;
  /** A pet's sprite sheet by its id in `appearance`; null when there's no such pet. */
  petSheet?: (id: string) => Promise<Uint8Array | null>;
  /** The file behind an item of a turn result's `media`; asked only for ids the session shows. */
  media?: (id: string) => Promise<Response>;
  /** Makes a linked HTML file a page that is safe to open; its own content policy must come first in it. */
  linkedPage?: (html: string) => string;
  /**
   * Desktop app settings exposed to paired clients via `settings.get` /
   * `settings.update`. Absent on standalone `klein serve`.
   */
  settings?: {
    get: () => DesktopRemoteSettings | Promise<DesktopRemoteSettings>;
    update: (patch: Partial<DesktopRemoteSettings>) => DesktopRemoteSettings | Promise<DesktopRemoteSettings>;
  };
  /** Human-readable name advertised during pair-code exchange and /healthz. Defaults to hostname. */
  name?: string;
  /** Called whenever a client changes settings via `settings.update`, e.g. to persist them. */
  onSettingsChange?: (settings: ServerSettings) => void;
}

export interface ActivePairCode {
  code: string;
  expiresAt: number;
}

export interface KleinServer {
  /** Host-side supervision of paired jobs. Never sent on the wire. */
  readonly machine: MachineHost;
  /** WebSocket endpoint clients connect to (without the token); wss:// with tls. */
  readonly url: string;
  /** Where the MCP endpoint is served (whether or not it is turned on); https:// with tls. */
  readonly mcpUrl: string;
  readonly port: number;
  /** The addresses it listens on, in the order given (see setHosts). */
  readonly hosts: readonly string[];
  /** Clients connected with the current token right now. */
  readonly clients: number;
  /** The current bearer token (see setToken). */
  readonly token: string;
  /** Lowercase hex SHA-256 of the TLS certificate (DER), no colons; undefined without tls. */
  readonly certFingerprint: string | undefined;
  /** Currently active Tailscale pair code, or undefined if none / expired. */
  readonly pairCode: ActivePairCode | undefined;
  /**
   * Generate a fresh short-lived Tailscale pair code (`XXXXX-XXXXX`) for PC/Mac
   * clients to exchange at `POST /pair/exchange`. Uses the server's Tailscale IP
   * (or `overrideIp` for testing).
   */
  createPairCode(overrideIp?: string): ActivePairCode;
  /** Push an updated session list immediately to all `"push-sync"` clients. */
  notifySessionsChanged(urgent?: boolean): void;
  /** Push an updated project list immediately to all `"push-sync"` clients. */
  notifyProjectsChanged(): void;
  /**
   * Replace the bearer token. Every connected client is disconnected with
   * close code 4401, so only holders of the new token can get back in.
   * Hosted sessions keep running.
   */
  setToken(token: string): void;
  /**
   * Listen on these addresses instead, on the same port, e.g. after the
   * network changed. Clients on a dropped address are disconnected; hosted
   * sessions keep running. Rejects, changing nothing, when a new address
   * can't be bound.
   */
  setHosts(hosts: readonly string[]): Promise<void>;
  sessions(): SessionInfo[];
  workflows(): WorkflowSnapshot[];
  /**
   * Stop listening and disconnect clients. Unless closeSessions is false,
   * hosted sessions are closed and awaited (bounded by timeoutMs, default
   * closeTimeoutMs). Resolves once the listener and upload dir are gone.
   * Idempotent.
   */
  close(options?: { closeSessions?: boolean; timeoutMs?: number }): Promise<void>;
}

interface ClientConn {
  computer: ReturnType<typeof pairedComputer>;
  remote: ReturnType<RemoteSockets["connect"]> | undefined;
  /** The handoffs this socket was last told about, as JSON. */
  lastHandoffs: string | undefined;
  socket: WebSocket;
  /** Everything said to this client goes through here, or it could overtake. */
  wide: WideSender;
  /** The address it connected to, so dropping that address can drop it too. */
  host: string | undefined;
  alive: boolean;
  /** What its connection had received at the last heartbeat, unfinished messages included. */
  bytesRead: number;
  /** The TCP or TLS connection under the socket. */
  connection: IncomingMessage["socket"];
  /** Negotiated wire capabilities active on this socket. */
  capabilities: Set<WireCapability>;
  /** Per-connection event batcher & delta coalescer (no-op unless `event-batch` is active). */
  batcher: ConnectionEventBatcher;
  /** session host id → subscriber registered on that host. */
  subscriptions: Map<string, { host: SessionHost; subscriber: EventSubscriber }>;
  /** session id → in-flight async attach so pipelined prompts wait for attach to finish. */
  inFlightAttaches: Map<string, Promise<void>>;
  /** workflow host id → subscriber registered on that host. */
  workflowSubscriptions: Map<string, WorkflowSubscriber>;
  /** Last sessions ETag pushed to this socket (for deduplicating push-sync frames). */
  lastSessionsEtag: string | undefined;
  /** Last projects ETag pushed to this socket (for deduplicating push-sync frames). */
  lastProjectsEtag: string | undefined;
  /** Its socket closed: nothing may subscribe on its behalf any more. */
  closed: boolean;
}

/** Start a klein-remote/1 server that hosts sessions for remote clients. */
export async function startServer(options: KleinServerOptions = {}): Promise<KleinServer> {
  const firstHosts = typeof options.host === "string" ? [options.host] : [...(options.host ?? ["127.0.0.1"])];
  if (firstHosts.length === 0) throw new Error("host must name at least one address");
  let token = options.token ?? randomBytes(24).toString("base64url");
  if (token.length === 0) throw new Error("token must not be empty");
  const limits = {
    maxBufferedEvents: options.maxBufferedEvents ?? 5000,
    maxSettledTurns: options.maxSettledTurns ?? 256,
    retainClosedMs: options.retainClosedMs ?? 300_000,
    idleSessionTimeoutMs: options.idleSessionTimeoutMs ?? 30 * 60_000,
  };
  const log = options.log ?? (() => undefined);
  const policy: SessionPolicy = {
    projects: options.projects,
    permissionModes: options.permissionModes,
    log,
  };
  let uploadCap = options.maxUploadBytes ?? 25 * 1024 * 1024;
  const uploadRetentionMs = options.uploadRetentionMs ?? 24 * 60 * 60_000;
  let maxPayload = options.maxPayloadBytes ?? Math.ceil(uploadCap / 3) * 4 + 1024 * 1024;
  // What the hello advertises: the cap, or less when a smaller frame limit
  // can't carry it as base64 (with room for the rest of the request).
  const currentUploadLimit = (): number =>
    Math.max(0, Math.min(uploadCap, Math.floor((maxPayload - 64 * 1024) / 4) * 3));
  let attachAllowHosts = [...(options.attachAllowHosts ?? DEFAULT_ATTACH_HOSTS)];
  const certFingerprint = options.tls ? fingerprintOf(options.tls.cert) : undefined;
  // Desktop tools carry signed-in app content. Never expose them on a plaintext listener.
  const computerHost = options.tls ? options.pairedComputer : undefined;
  const heartbeatMs = options.heartbeatMs ?? 15_000;
  const remote = options.tls && options.remoteControl ? new RemoteSockets(options.remoteControl, log, heartbeatMs) : undefined;
  const activatable = (capability: string): capability is WireCapability =>
    (SERVER_CAPABILITY_SET.has(capability) && (capability !== "zstd" || options.compression !== false)) || (remote !== undefined && capability === "remote-control");

  const hosts = new Map<string, SessionHost>();
  /**
   * The settled turns of sessions whose agent stopped, until they are brought
   * back: a revived session still has its conversation to show. In memory
   * only, and only for the newest MAX_RECORDS.
   */
  const stoppedTurns = new Map<string, SettledTurn[]>();
  /**
   * Sessions an app closed (session.close): attach leaves those closed. One
   * that stopped by itself, or that an MCP client closed (which send_message
   * picks up again), attach brings back.
   */
  const closedByApp = new Set<string>();
  /** models.list sessions in flight: never hosted, still closed on shutdown. */
  const probes = new Set<AgentSession>();
  const modelsCache = new Map<ProviderId, { models: ModelInfo[]; expiresAt: number }>();
  const modelsInFlight = new Map<ProviderId, Promise<ModelInfo[]>>();
  const detectCache = new Map<string, { statuses: Awaited<ReturnType<typeof detectProviders>>; expiresAt: number }>();
  const detectInFlight = new Map<string, Promise<Awaited<ReturnType<typeof detectProviders>>>>();
  const workflowHosts = new Map<string, WorkflowHost>();
  const conns = new Set<ClientConn>();
  const hostDisplayName = (options.name?.trim() || hostname().replace(/\.local$/i, "") || "Klein");

  /** Active short-lived Tailscale pair code (10 min TTL, rate-limited). */
  let activePairCode: { code: string; secret: number; expiresAt: number; failures: number } | undefined;
  const pairFailuresByIp = new Map<string, { count: number; resetAt: number }>();

  const currentPairCode = (): ActivePairCode | undefined => {
    if (activePairCode === undefined) return undefined;
    if (Date.now() >= activePairCode.expiresAt) {
      activePairCode = undefined;
      return undefined;
    }
    return { code: activePairCode.code, expiresAt: activePairCode.expiresAt };
  };

  /** Cached + single-flight detectProviders so reconnects answer in <1ms instead of respawning CLIs. */
  const cachedDetect = (providers?: ProviderId[], force = false): Promise<Awaited<ReturnType<typeof detectProviders>>> => {
    const key = providers && providers.length > 0 ? [...providers].sort().join(",") : "*";
    if (!force) {
      const hit = detectCache.get(key);
      if (hit !== undefined && hit.expiresAt > Date.now()) return Promise.resolve(hit.statuses);
      const pending = detectInFlight.get(key);
      if (pending !== undefined) return pending;
    }
    const work = detectProviders(providers)
      .then((statuses) => {
        detectCache.set(key, { statuses, expiresAt: Date.now() + DETECT_CACHE_TTL_MS });
        return statuses;
      })
      .finally(() => {
        if (detectInFlight.get(key) === work) detectInFlight.delete(key);
      });
    detectInFlight.set(key, work);
    return work;
  };

  const machine = new MachineHost({
    ...options.machine,
    inUse: (cwd) => {
      const inside = (path: string | undefined) => path === cwd || path?.startsWith(cwd + sep);
      return !!options.machine?.inUse?.(cwd) || listAllSessions(false).some((s) => inside(s.cwd) && s.status === "live") ||
        [...workflowHosts.values()].some((w) => !w.settled && inside(w.cwd));
    },
  }, () => listAllSessions(false).filter((s) => s.busy).length +
    [...workflowHosts.values()].filter((w) => w.status === "running").length, policy);
  const workflowResults = new BackgroundWorkflows(machine, log);
  const workflowStarts = new Map<string, Promise<WorkflowSnapshot>>();
  let sessionsPushTimer: ReturnType<typeof setTimeout> | undefined;
  let sessionsPushMicrotask = false;
  let projectsPushTimer: ReturnType<typeof setTimeout> | undefined;

  const listAllSessions = (includeStopped: boolean): SessionInfo[] => {
    if (options.sessionSource !== undefined) {
      return options.sessionSource.list();
    }
    const hosted = [...hosts.values()].map((entry) => entry.info());
    if (!includeStopped) return hosted;
    refreshRecords();
    const ended = hosted.map((info) =>
      info.status === "ended"
        ? { ...info, resumable: !closedByApp.has(info.sessionId) && records.get(info.sessionId)?.nativeSessionId !== undefined }
        : info);
    const stopped = pruneRecords(records.values())
      .filter((record) => !hosts.has(record.sessionId) && !closedByApp.has(record.sessionId))
      .map((record) => stoppedInfo(record));
    return [...ended, ...stopped];
  };

  const sessionLists = new SessionLists();

  const broadcastSessions = (): void => {
    sessionsPushMicrotask = false;
    if (sessionsPushTimer !== undefined) {
      clearTimeout(sessionsPushTimer);
      sessionsPushTimer = undefined;
    }
    let hasSubscriber = false;
    for (const conn of conns) {
      if (!conn.closed && conn.capabilities.has("push-sync") && conn.socket.readyState === WebSocket.OPEN) {
        hasSubscriber = true;
        break;
      }
    }
    if (!hasSubscriber) return;
    const list = sessionLists.version(listAllSessions(true));
    const { etag } = list;
    let serialized: string | undefined;
    /** By the list a client has. Nearly always they all have the same. */
    const changed = new Map<string, string | undefined>();
    for (const conn of conns) {
      if (conn.closed || !conn.capabilities.has("push-sync") || conn.socket.readyState !== WebSocket.OPEN) continue;
      const base = conn.lastSessionsEtag;
      if (base === etag) continue;
      conn.lastSessionsEtag = etag;
      let frame: string | undefined;
      if (conn.capabilities.has("session-list-changes")) {
        if (base !== undefined && !changed.has(base)) {
          const changes = sessionLists.changes(base, list);
          changed.set(base, changes && JSON.stringify({ t: "sessions.changed", changes, etag }));
        }
        frame = base !== undefined ? changed.get(base) : undefined;
      }
      conn.wide.send(frame ?? (serialized ??= `{"t":"sessions","sessions":${list.json},"etag":${JSON.stringify(etag)}}`));
    }
    sessionLists.keep(list);
  };

  const notifySessionsChanged = (urgent = false): void => {
    if (urgent) {
      if (sessionsPushTimer !== undefined) {
        clearTimeout(sessionsPushTimer);
        sessionsPushTimer = undefined;
      }
      if (sessionsPushMicrotask) return;
      sessionsPushMicrotask = true;
      queueMicrotask(() => {
        if (closing === undefined) broadcastSessions();
      });
      return;
    }
    if (sessionsPushTimer !== undefined || sessionsPushMicrotask) return;
    sessionsPushTimer = setTimeout(() => {
      sessionsPushTimer = undefined;
      if (closing === undefined) broadcastSessions();
    }, 40);
    sessionsPushTimer.unref?.();
  };

  const broadcastProjects = (): void => {
    if (projectsPushTimer !== undefined) {
      clearTimeout(projectsPushTimer);
      projectsPushTimer = undefined;
    }
    let hasSubscriber = false;
    for (const conn of conns) {
      if (!conn.closed && conn.capabilities.has("push-sync") && conn.socket.readyState === WebSocket.OPEN) {
        hasSubscriber = true;
        break;
      }
    }
    if (!hasSubscriber) return;
    const projects = listProjects();
    const projectsJson = JSON.stringify(projects);
    const etag = etagOf(projectsJson);
    let serialized: string | undefined;
    for (const conn of conns) {
      if (conn.closed || !conn.capabilities.has("push-sync") || conn.socket.readyState !== WebSocket.OPEN) continue;
      if (conn.lastProjectsEtag === etag) continue;
      conn.lastProjectsEtag = etag;
      serialized ??= `{"t":"projects","projects":${projectsJson},"etag":${JSON.stringify(etag)}}`;
      conn.wide.send(serialized);
    }
  };

  const notifyProjectsChanged = (): void => {
    if (projectsPushTimer !== undefined) return;
    projectsPushTimer = setTimeout(() => {
      projectsPushTimer = undefined;
      if (closing === undefined) broadcastProjects();
    }, 40);
    projectsPushTimer.unref?.();
  };

  /** Also right after activation, empty or not: a client that reconnects may hold an old list. */
  const pushHandoffs = (conn: ClientConn): void => {
    if (!remote || conn.closed || !conn.capabilities.has("remote-control") || conn.socket.readyState !== WebSocket.OPEN) return;
    const handoffs = JSON.stringify(remote.handoffs());
    if (conn.lastHandoffs === handoffs) return;
    conn.lastHandoffs = handoffs;
    conn.wide.send(`{"t":"remote.handoffs","handoffs":${handoffs}}`);
  };
  const unsubscribeHandoffs = remote && options.remoteControl?.onHandoffs(() => {
    for (const conn of conns) pushHandoffs(conn);
  });
  const requireRemote = (conn: ClientConn): NonNullable<ClientConn["remote"]> => {
    if (!conn.remote) throw new OpError("NOT_FOUND", "This computer doesn't offer remote control.");
    return conn.remote;
  };

  const unsubscribeSourceChanges = options.sessionSource?.onChange?.((urgent) => notifySessionsChanged(urgent));

  const retire = (retired: SessionHost): void => {
    const turns = retired.snapshot().settledTurns;
    if (turns.length > 0 && hosts.get(retired.id) === retired) {
      stoppedTurns.delete(retired.id);
      stoppedTurns.set(retired.id, turns);
      while (stoppedTurns.size > MAX_RECORDS) stoppedTurns.delete(stoppedTurns.keys().next().value as string);
    }
    retired.dispose();
    refreshRecords();
    // A revived session reuses the id: only forget the host that retired.
    if (hosts.get(retired.id) === retired) hosts.delete(retired.id);
    for (const conn of conns) {
      if (conn.subscriptions.get(retired.id)?.host === retired) conn.subscriptions.delete(retired.id);
    }
    notifySessionsChanged(true);
    log(`session ${retired.id} retired`);
  };

  const retireWorkflow = (retired: WorkflowHost): void => {
    retired.dispose();
    workflowHosts.delete(retired.id);
    for (const conn of conns) conn.workflowSubscriptions.delete(retired.id);
    log(`workflow ${retired.id} retired`);
  };

  const getWorkflowHost = (workflowId: unknown): WorkflowHost => {
    const found = typeof workflowId === "string" ? workflowHosts.get(workflowId) : undefined;
    if (!found) throw new OpError("NOT_FOUND", `unknown workflow "${String(workflowId)}"`);
    return found;
  };

  /** The standalone server owns its sessions. An app must offer and implement each action. */
  const source = options.sessionSource;
  const threadActions: ThreadAction[] = source === undefined
    ? ["handoff"]
    : (source.threadActions ?? []).filter((action) => {
        if (action === "delete") return source.delete !== undefined;
        if (action === "fork") return source.fork !== undefined;
        if (action === "handoff") return source.handoff !== undefined;
        return source.update !== undefined;
      });

  const getHost = (sessionId: unknown): SessionHost => {
    const found = typeof sessionId === "string" ? (options.sessionSource?.get(sessionId) ?? hosts.get(sessionId)) : undefined;
    if (!found) throw new OpError("NOT_FOUND", `unknown session "${String(sessionId)}"`);
    return found;
  };

  // The phone can reconnect and resend while the new provider is still starting.
  const handoffs = new Map<SessionHost, { turnId: string; result: Promise<OpResult<"session.handoff">> }>();

  // Uploads land in a private per-server directory (mkdtemp is 0700), are
  // swept once older than uploadRetentionMs, and vanish with close().
  let uploadDirPromise: Promise<string> | undefined;
  const uploadDir = (): Promise<string> => {
    uploadDirPromise ??= mkdtemp(join(tmpdir(), "klein-uploads-"));
    return uploadDirPromise;
  };
  /** Every server-hosted session may read client uploads; Cursor warns on extra dirs so it is left out. */
  const uploadExtraDirs = async (provider: ProviderId): Promise<string[]> =>
    options.sessionSource === undefined && provider !== "cursor" ? [await uploadDir()] : [];
  const sweepUploads = async (): Promise<void> => {
    if (!uploadDirPromise) return;
    const dir = await uploadDirPromise;
    const cutoff = Date.now() - uploadRetentionMs;
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      const path = join(dir, name);
      const info = await stat(path).catch(() => undefined);
      if (info && info.mtimeMs < cutoff) await unlink(path).catch(() => undefined);
    }
  };
  /** Store an upload privately; the name keeps its extension, behind a random prefix. */
  const saveUpload = async (name: string, bytes: Buffer): Promise<string> => {
    const dir = await uploadDir();
    // Basename plus a strict character set: uploads never traverse or collide.
    const safe = safeName(name);
    const path = join(dir, `${randomUUID().slice(0, 8)}-${safe}`);
    await writeFile(path, bytes, { mode: 0o600, flag: "wx" });
    log(`upload saved (${bytes.byteLength} bytes)`);
    return path;
  };
  const uploadSweeper = setInterval(
    () => void sweepUploads().catch(() => undefined),
    Math.max(1000, Math.min(uploadRetentionMs, 60 * 60_000)),
  );
  uploadSweeper.unref?.();

  // ---- session records (resume after an idle close or a restart) ----
  const recordStore = options.sessionRecords ?? memorySessionStore();
  const records = new Map<string, SessionRecord>(
    pruneRecords((() => {
      try {
        return recordStore.load();
      } catch {
        return [];
      }
    })()).map((record) => [record.sessionId, record]),
  );
  let recordsWritten = JSON.stringify(pruneRecords(records.values()));
  let recordsWrittenAt = 0;
  /** Copy what each hosted session is now into its record; `ending` marks live ones as stopped too. */
  const refreshRecords = (ending = false): void => {
    const now = Date.now();
    for (const host of hosts.values()) {
      const previous = records.get(host.id);
      const info = host.info();
      // A fresh provider can take until the first turn to report its own id.
      const nativeSessionId = host.session.nativeSessionId ??
        (previous?.provider === host.session.provider ? previous.nativeSessionId : undefined);
      const ended = !host.live || ending;
      const title = info.title ?? previous?.title;
      records.set(host.id, {
        sessionId: host.id,
        provider: host.session.provider,
        ...(nativeSessionId !== undefined ? { nativeSessionId } : {}),
        ...(host.cwd !== undefined ? { cwd: host.cwd } : {}),
        ...(host.additionalDirectories !== undefined && host.additionalDirectories.length > 0
          ? { additionalDirectories: host.additionalDirectories }
          : {}),
        ...(host.model !== undefined ? { model: host.model } : {}),
        ...(host.reasoningEffort !== undefined ? { reasoningEffort: host.reasoningEffort } : {}),
        ...(host.permissionMode !== undefined ? { permissionMode: host.permissionMode } : {}),
        ...(title !== undefined ? { title } : {}),
        createdAt: previous?.createdAt ?? host.createdAt,
        updatedAt: Math.max(info.updatedAt ?? host.createdAt, previous?.updatedAt ?? 0),
        ...(ended ? { endedAt: previous?.endedAt ?? now } : {}),
      });
    }
  };
  const persistRecords = (force = false): Promise<void> | void => {
    if (!force && Date.now() - recordsWrittenAt < RECORDS_WRITE_INTERVAL_MS) return;
    const list = pruneRecords(records.values());
    const json = JSON.stringify(list);
    if (json === recordsWritten) return;
    recordsWritten = json;
    recordsWrittenAt = Date.now();
    try {
      const pending = recordStore.save(list);
      if (pending !== undefined && typeof (pending as Promise<void>).then === "function") {
        return (pending as Promise<void>).catch(() => {
          recordsWritten = "";
          log("couldn't save session records");
        });
      }
    } catch (error) {
      recordsWritten = "";
      log("couldn't save session records");
    }
  };
  const recordsTimer = setInterval(() => {
    refreshRecords();
    persistRecords(true);
  }, RECORDS_WRITE_INTERVAL_MS);
  recordsTimer.unref?.();

  const hostSession = async (
    provider: ProviderId,
    wireOptions: WireSessionOptions | undefined,
    extra: HostSessionExtra = {},
  ): Promise<SessionHost> => {
    const resume = extra.resume;
    if (await machine.workspaces.owns(wireOptions?.cwd)) machine.requireCompute();
    // Only the pure-data allowlist survives (no binaryPath/env/mcpServers/
    // providerOptions). The permission callback never crosses the wire either:
    // requests stay pending on the hosted session and surface to clients as
    // permission.requested events.
    if (options.sessionSource !== undefined && policy.projects === undefined) {
      // An embedding app may proxy projects on other computers. Keep wire
      // options pure data; that app validates cwd on the computer owning it.
      const picked = pickSessionOptions(wireOptions, log);
      checkPermissionMode(policy, picked.permissionMode);
      if (picked.cwd !== undefined && !isAbsolute(picked.cwd)) throw new OpError("BAD_REQUEST", "cwd must be an absolute path");
      return options.sessionSource.create(provider, { ...picked, permissionMode: picked.permissionMode ?? DEFAULT_REMOTE_MODE }, resume);
    }
    const sessionOptions = await sanitizeSessionOptions(policy, wireOptions);
    if (options.sessionSource !== undefined) return options.sessionSource.create(provider, sessionOptions, resume);
    const spawnOptions = withServerFolders(sessionOptions, extra.extraDirectories);
    const session =
      resume !== undefined
        ? await resumeSession({ ...spawnOptions, provider, sessionId: resume })
        : await createAgent({ ...spawnOptions, provider });
    if (closing !== undefined) {
      await session.close().catch(() => undefined);
      throw new OpError("CONNECTION_LOST", "server shutting down");
    }
    const previous = extra.id !== undefined ? hosts.get(extra.id) : undefined;
    if (previous !== undefined) {
      if (previous.live) {
        // Raced with something that brought it back first: keep that one.
        await session.close().catch(() => undefined);
        return previous;
      }
      previous.dispose();
    }
    // Brought back under its id: with the turns it had settled before it stopped.
    const carried = extra.id !== undefined
      ? (previous !== undefined ? previous.snapshot().settledTurns : stoppedTurns.get(extra.id))
      : undefined;
    if (extra.id !== undefined) {
      stoppedTurns.delete(extra.id);
      // Brought back (an MCP client's send_message): it is open again.
      closedByApp.delete(extra.id);
    }
    const created = new SessionHost(
      session,
      limits,
      {
        ...(extra.id !== undefined ? { id: extra.id } : {}),
        ...(sessionOptions.cwd !== undefined ? { cwd: sessionOptions.cwd } : {}),
        ...(sessionOptions.model !== undefined ? { model: sessionOptions.model } : {}),
        ...(sessionOptions.reasoningEffort !== undefined ? { reasoningEffort: sessionOptions.reasoningEffort } : {}),
        ...(sessionOptions.additionalDirectories !== undefined && sessionOptions.additionalDirectories.length > 0
          ? { additionalDirectories: sessionOptions.additionalDirectories }
          : {}),
        ...(extra.title !== undefined ? { title: extra.title } : {}),
        ...(carried !== undefined && carried.length > 0 ? { settledTurns: carried } : {}),
        permissionMode: sessionOptions.permissionMode ?? DEFAULT_REMOTE_MODE,
        onListChange: (urgent) => notifySessionsChanged(urgent),
        log,
      },
      retire,
    );
    hosts.set(created.id, created);
    log(`session ${resume !== undefined ? "resumed" : "created"} (${provider})`);
    refreshRecords();
    notifySessionsChanged(true);
    return created;
  };

  /** Keep the wire session, its subscribers and its history. Only the provider is new. */
  const standaloneHandoff: NonNullable<SessionSource["handoff"]> = async (target, params) => {
    const previous = target.session;
    const seq = target.lastSeq;
    const permissionMode = target.permissionMode ?? DEFAULT_REMOTE_MODE;
    const { provider, model, turnId, input } = params;
    const ensureCurrent = () => {
      if (closing !== undefined) throw new OpError("CONNECTION_LOST", "server shutting down");
      if (hosts.get(target.id) !== target || closedByApp.has(target.id) || target.session !== previous ||
        target.lastSeq !== seq || !target.handoffReady || (target.permissionMode ?? DEFAULT_REMOTE_MODE) !== permissionMode) {
        throw new OpError("BAD_REQUEST", "the thread changed during the handoff. Try sending again.");
      }
      checkPermissionMode(policy, permissionMode);
    };
    // Use only the current session's folders, checked against today's policy.
    const sessionOptions = await sanitizeSessionOptions(policy, {
      cwd: target.cwd, additionalDirectories: target.additionalDirectories, permissionMode, model,
    });
    const spawnOptions = withServerFolders(sessionOptions, await uploadExtraDirs(provider));
    ensureCurrent();
    const session = await createAgent({ ...spawnOptions, provider });
    try {
      ensureCurrent();
      if (Array.isArray(input) && input.some((part) =>
        (part.type === "image" && session.capabilities.imageInput === "none") ||
        (part.type === "file" && session.capabilities.fileInput === "none"))) {
        throw new OpError("BAD_REQUEST", "the selected agent doesn't support these attachments");
      }
      const nativeInput = standaloneHandoffInput(target.snapshot().settledTurns, input);
      target.rebind(session, {
        permissionMode,
        ...(model !== undefined ? { model } : {}),
        prompt: { turnId, input: nativeInput, displayInput: input, ...(params.options ? { options: params.options } : {}) },
      });
    } catch (error) {
      await session.close().catch(() => undefined);
      throw error;
    }
    void previous.close().catch(() => undefined);
    refreshRecords();
    persistRecords(true);
    return { turnId };
  };

  /** Sessions being brought back, so two messages at once resume it once. */
  const reviving = new Map<string, Promise<SessionHost>>();
  /**
   * Bring back a session whose agent stopped (idle, error, a restart) under
   * its own id, by resuming the agent's conversation. Undefined when there is
   * nothing to resume it from.
   */
  const revive = (sessionId: string): Promise<SessionHost> | undefined => {
    if (options.sessionSource !== undefined) return undefined;
    const pending = reviving.get(sessionId);
    if (pending !== undefined) return pending;
    refreshRecords();
    const record = records.get(sessionId);
    const current = hosts.get(sessionId);
    if (current?.live) return Promise.resolve(current);
    if (record?.nativeSessionId === undefined) return undefined;
    const nativeSessionId = record.nativeSessionId;
    const work = (async () => {
      const adapter = await getAdapter(record.provider);
      if (adapter.capabilities.resume === "none") {
        throw new OpError("BAD_REQUEST", `${record.provider} can't resume a session; start a new one`);
      }
      const revived = await hostSession(
        record.provider,
        {
          ...(record.cwd !== undefined ? { cwd: record.cwd } : {}),
          ...(record.additionalDirectories !== undefined ? { additionalDirectories: record.additionalDirectories } : {}),
          ...(record.model !== undefined ? { model: record.model } : {}),
          ...(record.reasoningEffort !== undefined ? { reasoningEffort: record.reasoningEffort as ReasoningEffort } : {}),
          ...(record.permissionMode !== undefined ? { permissionMode: record.permissionMode } : {}),
        },
        {
          resume: nativeSessionId,
          id: sessionId,
          extraDirectories: await uploadExtraDirs(record.provider),
          ...(record.title !== undefined ? { title: record.title } : {}),
        },
      );
      const updated = records.get(sessionId);
      if (updated !== undefined) {
        const { endedAt: _ended, ...rest } = updated;
        records.set(sessionId, rest);
      }
      log(`session restored (${record.provider})`);
      return revived;
    })().finally(() => reviving.delete(sessionId));
    reviving.set(sessionId, work);
    return work;
  };

  /** A session's host; one whose agent stopped is brought back first, when it can be. */
  const hostOrRevive = async (sessionId: string): Promise<SessionHost> => {
    const found = hosts.get(sessionId);
    if (found?.live || closedByApp.has(sessionId)) return getHost(sessionId);
    const revived = revive(sessionId);
    return revived !== undefined ? await revived : getHost(sessionId);
  };

  /** Configured projects, else suggestions; deduped by path. */
  const listProjects = (): ProjectInfo[] => {
    const seen = new Set<string>();
    return (options.projects?.() ?? options.suggestedProjects?.() ?? []).filter((entry) => {
      if (seen.has(entry.path)) return false;
      seen.add(entry.path);
      return true;
    });
  };

  const accountProvider = (provider: unknown): ProviderId => {
    if (!PROVIDER_IDS.includes(provider as ProviderId)) throw new OpError("BAD_REQUEST", "choose a known provider");
    return provider as ProviderId;
  };

  /** A provider's models, from a throwaway session that never joins `hosts`. */
  const probeModels = async (provider: ProviderId): Promise<ModelInfo[]> => {
    // No list row for other clients to see, and it's closed even when the
    // provider can't list its models.
    const sessionOptions = await sanitizeSessionOptions(policy, {
      permissionMode: safestPermissionMode(policy),
    });
    const session = await createAgent({ ...sessionOptions, provider });
    if (closing !== undefined) {
      // Shut down while the CLI started: nothing would close it later.
      await session.close().catch(() => undefined);
      throw new OpError("CONNECTION_LOST", "server shutting down");
    }
    probes.add(session);
    // A CLI that hangs (waiting for a login, say) would hold its process
    // open for good: give up on it, and the finally closes it.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new OpError("TIMEOUT", `${provider} didn't list its models in time`)),
        MODELS_PROBE_TIMEOUT_MS,
      );
    });
    try {
      return await Promise.race([session.listModels(), timedOut]);
    } finally {
      clearTimeout(timer);
      probes.delete(session);
      await session.close().catch(() => undefined);
    }
  };

  /** Cached + single-flight wrapper around probeModels so repeated models.list calls don't re-spawn CLIs. */
  const cachedModels = (provider: ProviderId): Promise<ModelInfo[]> => {
    const hit = modelsCache.get(provider);
    if (hit !== undefined && hit.expiresAt > Date.now()) return Promise.resolve(hit.models);
    const pending = modelsInFlight.get(provider);
    if (pending !== undefined) return pending;
    const work = probeModels(provider)
      .then((models) => {
        modelsCache.set(provider, {
          models,
          expiresAt: Date.now() + (models.length > 0 ? MODELS_CACHE_TTL_MS : EMPTY_MODELS_CACHE_TTL_MS),
        });
        return models;
      })
      .finally(() => modelsInFlight.delete(provider));
    modelsInFlight.set(provider, work);
    return work;
  };

  // Filled in once the listener knows its port.
  let mcpUrl = "";
  const keyring = options.mcp !== undefined ? new McpKeyring(options.mcp) : undefined;
  const mcpContext: McpHostContext | undefined =
    keyring !== undefined
      ? {
          keyring,
          version: SERVER_VERSION,
          policy,
          log,
          detect: () => cachedDetect(),
          listModels: cachedModels,
          accountKey: async (provider) =>
            (await listProviderAccounts())
              .filter((account) => account.provider === provider && account.enabled)
              .map((account) => account.id)
              .join(","),
          projects: listProjects,
          // Every MCP session may read what MCP clients attach.
          hostSession: async (provider, wireOptions, extra = {}) =>
            hostSession(provider, wireOptions, {
              ...extra,
              ...(options.sessionSource === undefined ? { extraDirectories: await uploadExtraDirs(provider) } : {}),
            }),
          sessions: () =>
            options.sessionSource !== undefined
              ? options.sessionSource.list().map((info) => {
                  const host = options.sessionSource?.get(info.sessionId);
                  return host !== undefined ? { info, host } : { info };
                })
              : [...hosts.values()].map((host) => ({ info: host.info(), host })),
          getHost,
          prompt: async (host, turnId, input, turnOptions) => {
            if (options.sessionSource?.prompt !== undefined) {
              await options.sessionSource.prompt(host, {
                sessionId: host.id,
                turnId,
                input,
                ...(turnOptions !== undefined ? { options: turnOptions } : {}),
              });
            } else {
              host.prompt(turnId, input, turnOptions);
            }
            if (host.cwd !== undefined) options.onFolderUsed?.(host.cwd);
          },
          record: (sessionId) => {
            refreshRecords();
            persistRecords();
            return records.get(sessionId);
          },
          records: () => {
            refreshRecords();
            return pruneRecords(records.values());
          },
          revive,
          attachments: {
            maxBytes: uploadCap,
            maxTotalBytes: uploadCap * 4,
            allowHosts: attachAllowHosts,
            save: saveUpload,
          },
          attachDirs: [...(options.attachDirs ?? [])],
          uploadDir,
          maxBodyBytes: Math.ceil(uploadCap / 3) * 4 + 1024 * 1024,
        }
      : undefined;
  const requireKeyring = (): McpKeyring => {
    if (keyring === undefined) throw new OpError("NOT_FOUND", "this server does not host MCP");
    return keyring;
  };
  const ALL_MODES: readonly PermissionMode[] = ["read-only", "ask", "accept-edits", "full-auto"];
  const MAX_TIMEOUT_MS = 7 * 24 * 60 * 60_000;
  const MIN_UPLOAD_BYTES = 1024 * 1024;
  const MAX_UPLOAD_BYTES = 2048 * 1024 * 1024;

  const getServerSettings = async (): Promise<ServerSettings> => {
    const permissionModes = policy.permissionModes !== undefined ? [...policy.permissionModes] : null;
    if (options.settings !== undefined) {
      return {
        kind: "desktop",
        permissionModes,
        desktop: await options.settings.get(),
      };
    }
    return {
      kind: "server",
      permissionModes,
      idleSessionTimeoutMs: limits.idleSessionTimeoutMs,
      retainClosedMs: limits.retainClosedMs,
      maxUploadBytes: uploadCap,
      attachAllowHosts: [...attachAllowHosts],
    };
  };

  const applyServerSettings = async (raw: unknown): Promise<ServerSettings> => {
    if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) {
      throw new OpError("BAD_REQUEST", "settings.update requires an object");
    }
    const patch = raw as ServerSettingsPatch;

    if (patch.permissionModes !== undefined) {
      if (patch.permissionModes === null) {
        policy.permissionModes = undefined;
      } else {
        if (!Array.isArray(patch.permissionModes) || patch.permissionModes.length === 0) {
          throw new OpError("BAD_REQUEST", "permissionModes must be null or a non-empty list of modes");
        }
        const parsed = new Set(patch.permissionModes.map((mode) => parsePermissionMode(mode)));
        const ordered = ALL_MODES.filter((mode) => parsed.has(mode));
        policy.permissionModes = ordered.length === ALL_MODES.length ? undefined : ordered;
      }
      if (!machine.enabled) machine.terminals.closeAll();
    }

    if (options.settings === undefined) {
      if (patch.idleSessionTimeoutMs !== undefined) {
        if (
          typeof patch.idleSessionTimeoutMs !== "number" ||
          !Number.isFinite(patch.idleSessionTimeoutMs) ||
          patch.idleSessionTimeoutMs < 0 ||
          patch.idleSessionTimeoutMs > MAX_TIMEOUT_MS
        ) {
          throw new OpError("BAD_REQUEST", "idleSessionTimeoutMs must be between 0 and 7 days");
        }
        limits.idleSessionTimeoutMs = Math.round(patch.idleSessionTimeoutMs);
      }
      if (patch.retainClosedMs !== undefined) {
        if (
          typeof patch.retainClosedMs !== "number" ||
          !Number.isFinite(patch.retainClosedMs) ||
          patch.retainClosedMs < 0 ||
          patch.retainClosedMs > MAX_TIMEOUT_MS
        ) {
          throw new OpError("BAD_REQUEST", "retainClosedMs must be between 0 and 7 days");
        }
        limits.retainClosedMs = Math.round(patch.retainClosedMs);
      }
      if (patch.maxUploadBytes !== undefined) {
        if (
          typeof patch.maxUploadBytes !== "number" ||
          !Number.isFinite(patch.maxUploadBytes) ||
          patch.maxUploadBytes < MIN_UPLOAD_BYTES ||
          patch.maxUploadBytes > MAX_UPLOAD_BYTES
        ) {
          throw new OpError("BAD_REQUEST", "maxUploadBytes must be between 1 MiB and 2048 MiB");
        }
        uploadCap = Math.floor(patch.maxUploadBytes);
        if (options.maxPayloadBytes === undefined) {
          maxPayload = Math.ceil(uploadCap / 3) * 4 + 1024 * 1024;
          wss.options.maxPayload = maxPayload;
        }
        if (mcpContext !== undefined) {
          mcpContext.attachments.maxBytes = uploadCap;
          mcpContext.attachments.maxTotalBytes = uploadCap * 4;
          mcpContext.maxBodyBytes = Math.ceil(uploadCap / 3) * 4 + 1024 * 1024;
        }
      }
      if (patch.attachAllowHosts !== undefined) {
        if (
          !Array.isArray(patch.attachAllowHosts) ||
          patch.attachAllowHosts.length > 100 ||
          !patch.attachAllowHosts.every((host) => typeof host === "string")
        ) {
          throw new OpError("BAD_REQUEST", "attachAllowHosts must be a list of host strings");
        }
        attachAllowHosts = [...new Set(patch.attachAllowHosts.map((host) => host.trim()).filter(Boolean))];
        if (mcpContext !== undefined) {
          mcpContext.attachments.allowHosts = attachAllowHosts;
        }
      }
    } else if (patch.desktop !== undefined) {
      if (patch.desktop === null || typeof patch.desktop !== "object" || Array.isArray(patch.desktop)) {
        throw new OpError("BAD_REQUEST", "desktop settings patch must be an object");
      }
      await options.settings.update(patch.desktop);
    }

    const updated = await getServerSettings();
    options.onSettingsChange?.(updated);
    log("settings: updated remotely");
    return updated;
  };

  const mcpStatus = (): McpStatus => {
    const ring = requireKeyring();
    const publicUrl = ring.publicUrl;
    return {
      enabled: ring.enabled,
      url: mcpUrl,
      ...(publicUrl !== undefined ? { publicUrl } : {}),
      ...(certFingerprint !== undefined ? { certFingerprint } : {}),
      keys: ring.keys(),
    };
  };

  const historyVersions = new HistoryVersions();

  const sendFrame = (conn: ClientConn, frame: unknown): void => {
    if (conn.socket.readyState === WebSocket.OPEN) conn.wide.send(JSON.stringify(frame));
  };

  /**
   * Attach synchronously: subscriber registration, snapshot, and replay are
   * computed with no awaits in between, so the event stream has no seams.
   * Frames (replay and live alike) are held until the request's own reply is
   * on the wire — the subscriber buffers until the afterReply flush runs, so
   * a client never sees a session event before the response that attached it.
   */
  const attachConn = (
    conn: ClientConn,
    target: SessionHost,
    afterReply: Array<() => void>,
    afterSeq?: number,
    attachOptions?: AttachHostOptions,
  ): OpResult<"session.attach"> => {
    // The socket closed while the op awaited: its close handler already ran,
    // so a subscriber added now would never be detached, and would keep the
    // session from ever going idle.
    if (conn.closed) return { snapshot: target.snapshot(), replay: "snapshot" };
    const existing = conn.subscriptions.get(target.id);
    if (existing) {
      conn.batcher.flushSession(target.id);
      existing.host.detach(existing.subscriber);
    }
    let ready = false;
    const held: EventFrame[] = [];
    const subscriber: EventSubscriber = (frame) => {
      if (ready) conn.batcher.push(frame);
      else held.push(frame);
    };
    const { snapshot, replay, frames, snapshotTrimmed } = target.attach(subscriber, afterSeq, attachOptions);
    held.push(...frames); // Replay first; nothing live can precede this line.
    conn.subscriptions.set(target.id, { host: target, subscriber });
    afterReply.push(() => {
      ready = true;
      conn.batcher.pushReplay(held.splice(0));
    });
    return { snapshot, replay, ...(snapshotTrimmed ? { snapshotTrimmed: true } : {}) };
  };

  /** Same attach contract as sessions, for workflow hosts. */
  const attachWorkflowConn = (
    conn: ClientConn,
    target: WorkflowHost,
    afterReply: Array<() => void>,
    afterSeq?: number,
  ): { snapshot: WorkflowSnapshot; replay: "cursor" | "snapshot" } => {
    if (conn.closed) return { snapshot: target.snapshot(), replay: "snapshot" };
    const existing = conn.workflowSubscriptions.get(target.id);
    if (existing) target.detach(existing);
    let ready = false;
    const held: unknown[] = [];
    const subscriber: WorkflowSubscriber = (frame) => {
      if (ready) sendFrame(conn, frame);
      else held.push(frame);
    };
    const { snapshot, replay, frames } = target.attach(subscriber, afterSeq);
    held.push(...frames);
    conn.workflowSubscriptions.set(target.id, subscriber);
    afterReply.push(() => {
      ready = true;
      for (const frame of held.splice(0)) sendFrame(conn, frame);
    });
    return { snapshot, replay };
  };

  /**
   * A session started for a client that disconnected while its agent spun
   * up: nobody learned its id, so a retry would start a second one. End it.
   */
  const orphaned = (conn: ClientConn, created: SessionHost): void => {
    if (!conn.closed) return;
    log(`session ${created.id} orphaned by a closed connection; closing it`);
    void created.session.close().catch(() => undefined);
    throw new OpError("CONNECTION_LOST", "the connection closed while the session started");
  };

  const handlers: {
    [O in OpName]: (
      conn: ClientConn,
      params: OpParams<O>,
      afterReply: Array<() => void>,
    ) => Promise<OpResult<O>> | OpResult<O>;
  } = {
    ping: () => ({}),
    "machine.status": () => machine.status(),
    "machine.limits": () => {
      if (!machine.enabled) throw new OpError("BAD_REQUEST", "This host does not share plan limits.");
      return machine.monitor.limits();
    },
    "workspace.info": (_conn, params) => machine.workspaces.request("workspace.info", params),
    "workspace.files": (_conn, params) => machine.workspaces.request("workspace.files", params),
    "workspace.file": (_conn, params) => machine.workspaces.request("workspace.file", params),
    "workspace.capture": (_conn, params) => machine.workspaces.request("workspace.capture", params),
    "workspace.read": (_conn, params) => machine.workspaces.request("workspace.read", params),
    "workspace.write": (_conn, params) => machine.workspaces.request("workspace.write", params),
    "workspace.drop": (_conn, params) => machine.workspaces.request("workspace.drop", params),
    "workspace.checkout": (_conn, params) => machine.workspaces.request("workspace.checkout", params),
    "workspace.add": (_conn, params) => machine.workspaces.request("workspace.add", params),
    "workspace.copy": (_conn, params) => machine.workspaces.request("workspace.copy", params),
    "workspace.list": (_conn, params) => machine.workspaces.request("workspace.list", params),
    "workspace.review": (_conn, params) => machine.workspaces.request("workspace.review", params),
    "workspace.discard": (_conn, params) => machine.workspaces.request("workspace.discard", params),
    "workspace.import": (_conn, params) => machine.workspaces.request("workspace.import", params),
    "workspace.apply": (_conn, params) => machine.workspaces.request("workspace.apply", params),
    "command.run": (_conn, params) => machine.requireCompute().jobs.run(params),
    "command.get": (_conn, params) => machine.requireCompute().jobs.get(params?.id, params?.waitMs),
    "command.list": () => machine.requireCompute().jobs.list(),
    "command.cancel": (_conn, params) => machine.requireCompute().jobs.cancel(params?.id),
    "command.artifact": (_conn, params) => machine.requireCompute().jobs.artifact(params?.id, params?.name),
    "terminal.open": async (conn, params, afterReply) => {
      const opened = await machine.terminals.open(conn, params);
      const { stream } = opened;
      if (stream !== undefined) afterReply.push(() => machine.terminals.start(conn, stream, (frame) => sendFrame(conn, frame)));
      return opened;
    },
    "terminal.read": (conn, params) => machine.terminals.read(conn, params),
    "terminal.write": (conn, params) => machine.terminals.write(conn, params),
    "terminal.resize": (conn, params) => machine.terminals.resize(conn, params),
    "terminal.close": (conn, params) => machine.terminals.close(conn, params),
    "computer.describe": (conn) => conn.computer.describe(),
    "computer.open": (conn, params) => conn.computer.open(params),
    "computer.call": (conn, params) => conn.computer.call(params),
    "computer.view": (conn, params) => conn.computer.view(params),
    "computer.activity": (conn, params) => conn.computer.activity(params),
    "computer.release": (conn, params) => conn.computer.release(params),
    "remote.list": async (conn) => {
      const { computers, handoffs } = await requireRemote(conn).list();
      return {
        computers: computers.map((computer) =>
          computer.id === REMOTE_SELF && certFingerprint !== undefined ? { ...computer, host: certFingerprint } : computer),
        handoffs,
      };
    },
    "remote.open": (conn, params) => requireRemote(conn).open(params),
    "remote.close": (conn, params) => requireRemote(conn).closeSession(params),
    "remote.answer": (conn, params) => requireRemote(conn).answer(params),
    "client.hello": (conn, params, afterReply) => {
      if (!Array.isArray(params?.capabilities)) {
        throw new OpError("BAD_REQUEST", "client.hello requires a capabilities array");
      }
      if (
        params.batchWindowMs !== undefined &&
        (typeof params.batchWindowMs !== "number" || !Number.isFinite(params.batchWindowMs) || params.batchWindowMs < 0)
      ) {
        throw new OpError("BAD_REQUEST", "batchWindowMs must be a non-negative number");
      }
      conn.capabilities.clear();
      for (const cap of params.capabilities) {
        if (typeof cap === "string" && activatable(cap)) conn.capabilities.add(cap);
      }
      conn.batcher.configure({
        enabled: conn.capabilities.has("event-batch"),
        compact: conn.capabilities.has("compact-events"),
        ...(params.batchWindowMs !== undefined ? { windowMs: params.batchWindowMs } : {}),
      });
      afterReply.push(() => {
        conn.wide.enabled = conn.capabilities.has("zstd");
        pushHandoffs(conn);
      });
      return { capabilities: [...conn.capabilities] };
    },
    detect: async (_conn, params) => ({
      statuses: await cachedDetect(params?.providers, params?.force === true),
    }),
    "session.create": async (conn, params, afterReply) => {
      if (typeof params?.provider !== "string") {
        throw new OpError("BAD_REQUEST", "session.create requires a provider");
      }
      const initialPrompt = parseInitialPrompt(params.initialPrompt);
      const release = initialPrompt && await machine.workspaces.owns(params.options?.cwd) ? await machine.reserve() : undefined;
      try {
        const extraDirectories = await uploadExtraDirs(params.provider);
        const created = await hostSession(params.provider, params.options, {
          ...(extraDirectories.length > 0 ? { extraDirectories } : {}),
        });
        if (options.sessionSource === undefined) orphaned(conn, created);
        const { snapshot } = attachConn(conn, created, afterReply);
        if (initialPrompt !== undefined) {
          try {
            if (options.sessionSource?.prompt !== undefined) {
              await options.sessionSource.prompt(created, {
                sessionId: created.id,
                turnId: initialPrompt.turnId,
                input: initialPrompt.input,
                ...(initialPrompt.options !== undefined ? { options: initialPrompt.options } : {}),
              });
            } else {
              created.prompt(initialPrompt.turnId, initialPrompt.input, initialPrompt.options);
            }
            if (created.cwd !== undefined) options.onFolderUsed?.(created.cwd);
          } catch (error) {
            const sub = conn.subscriptions.get(created.id);
            if (sub !== undefined && sub.host === created) {
              sub.host.detach(sub.subscriber);
              conn.subscriptions.delete(created.id);
            }
            if (options.sessionSource === undefined) {
              await created.session.close().catch(() => undefined);
            }
            throw error;
          }
        }
        return snapshot;
      } finally { release?.(); }
    },
    "session.resume": async (conn, params, afterReply) => {
      if (typeof params?.provider !== "string" || typeof params?.nativeSessionId !== "string") {
        throw new OpError("BAD_REQUEST", "session.resume requires provider and nativeSessionId");
      }
      const initialPrompt = parseInitialPrompt(params.initialPrompt);
      // A client that lost track of its hosted session (it restarted, say)
      // resumes by native id: hand it the agent still running that
      // conversation rather than start a second one on the same history.
      const running = [...hosts.values()].find(
        (entry) =>
          entry.live &&
          entry.session.provider === params.provider &&
          entry.session.nativeSessionId === params.nativeSessionId,
      );
      const extraDirectories = running !== undefined ? [] : await uploadExtraDirs(params.provider);
      const resumed =
        running ??
        (await hostSession(params.provider, params.options, {
          resume: params.nativeSessionId,
          ...(extraDirectories.length > 0 ? { extraDirectories } : {}),
        }));
      if (resumed !== running && options.sessionSource === undefined) orphaned(conn, resumed);
      const { snapshot } = attachConn(conn, resumed, afterReply);
      if (initialPrompt !== undefined) {
        let release: (() => void) | undefined;
        try {
          if (await machine.workspaces.owns(resumed.cwd)) {
            machine.requireCompute();
            if (!resumed.info().busy) release = await machine.reserve();
          }
          if (options.sessionSource?.prompt !== undefined) {
            await options.sessionSource.prompt(resumed, {
              sessionId: resumed.id,
              turnId: initialPrompt.turnId,
              input: initialPrompt.input,
              ...(initialPrompt.options !== undefined ? { options: initialPrompt.options } : {}),
            });
          } else {
            resumed.prompt(initialPrompt.turnId, initialPrompt.input, initialPrompt.options);
          }
          if (resumed.cwd !== undefined) options.onFolderUsed?.(resumed.cwd);
        } catch (error) {
          const sub = conn.subscriptions.get(resumed.id);
          if (sub !== undefined && sub.host === resumed) {
            sub.host.detach(sub.subscriber);
            conn.subscriptions.delete(resumed.id);
          }
          if (resumed !== running && options.sessionSource === undefined) {
            await resumed.session.close().catch(() => undefined);
          }
          throw error;
        } finally { release?.(); }
      }
      return snapshot;
    },
    "session.warm": async (_conn, params) => {
      if (typeof params?.provider !== "string" || typeof params?.cwd !== "string") {
        throw new OpError("BAD_REQUEST", "session.warm requires provider and cwd");
      }
      const { provider, ...warmOptions } = params;
      if (options.sessionSource?.warmSession !== undefined) {
        if (policy.projects === undefined) {
          const picked = pickSessionOptions(warmOptions, log);
          checkPermissionMode(policy, picked.permissionMode);
          if (picked.cwd !== undefined && !isAbsolute(picked.cwd)) {
            throw new OpError("BAD_REQUEST", "cwd must be an absolute path");
          }
          const warmed = await options.sessionSource.warmSession({
            provider,
            cwd: picked.cwd ?? params.cwd,
            ...(picked.permissionMode !== undefined ? { permissionMode: picked.permissionMode } : {}),
            ...(picked.model !== undefined ? { model: picked.model } : {}),
            ...(picked.reasoningEffort !== undefined ? { reasoningEffort: picked.reasoningEffort } : {}),
          }).catch(() => false);
          return { warmed };
        }
        const safe = await sanitizeSessionOptions(policy, warmOptions);
        const warmed = await options.sessionSource.warmSession({
          provider,
          cwd: safe.cwd ?? params.cwd,
          ...(safe.permissionMode !== undefined ? { permissionMode: safe.permissionMode } : {}),
          ...(safe.model !== undefined ? { model: safe.model } : {}),
          ...(safe.reasoningEffort !== undefined ? { reasoningEffort: safe.reasoningEffort } : {}),
        }).catch(() => false);
        return { warmed };
      }
      const safe = await sanitizeSessionOptions(policy, warmOptions);
      const extraDirectories = await uploadExtraDirs(provider);
      const spawnOptions = withServerFolders(safe, extraDirectories);
      const warmed = await warmSession({
        ...spawnOptions,
        provider,
        permissionMode: spawnOptions.permissionMode ?? DEFAULT_REMOTE_MODE,
      }).catch(() => false);
      return { warmed: warmed === true };
    },
    "session.history": async (_conn, params) => {
      if (typeof params?.sessionId !== "string" || !options.sessionSource?.history) {
        throw new OpError("BAD_REQUEST", "session.history requires a desktop session id");
      }
      const history = await options.sessionSource.history(params.sessionId);
      return typeof params.ifNoneMatch === "string" ? historyVersions.answer(params.sessionId, history, params.ifNoneMatch) : history;
    },
    "session.attach": (conn, params, afterReply) => {
      if (typeof params?.sessionId !== "string") throw new OpError("BAD_REQUEST", "session.attach requires sessionId");
      let maxSettledTurns: number | undefined;
      if (params.maxSettledTurns !== undefined) {
        if (
          typeof params.maxSettledTurns !== "number" ||
          !Number.isFinite(params.maxSettledTurns) ||
          params.maxSettledTurns < 0
        ) {
          throw new OpError("BAD_REQUEST", "maxSettledTurns must be a non-negative number");
        }
        maxSettledTurns = Math.floor(params.maxSettledTurns);
      }
      const requestedMode = params.permissionMode !== undefined ? parsePermissionMode(params.permissionMode) : undefined;
      if (requestedMode !== undefined) checkPermissionMode(policy, requestedMode);
      const attachOptions: AttachHostOptions | undefined =
        params.cursorOnly === true || maxSettledTurns !== undefined || typeof params.epoch === "string"
          ? {
              ...(typeof params.epoch === "string" ? { epoch: params.epoch } : {}),
              ...(params.cursorOnly === true ? { cursorOnly: true } : {}),
              ...(maxSettledTurns !== undefined ? { maxSettledTurns } : {}),
            }
          : undefined;

      // Fast synchronous path for live sessions with no mode change: guarantees
      // a pipelined `prompt` frame right behind `session.attach` sees the
      // attached subscription immediately with zero microtask interleaving.
      const liveTarget = options.sessionSource !== undefined
        ? options.sessionSource.get(params.sessionId)
        : hosts.get(params.sessionId);
      if (liveTarget?.live && (requestedMode === undefined || liveTarget.permissionMode === requestedMode)) {
        return attachConn(conn, liveTarget, afterReply, params?.afterSeq, attachOptions);
      }

      const sessionId = params.sessionId;
      let releaseAttach!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseAttach = resolve;
      });
      conn.inFlightAttaches.set(sessionId, gate);
      return (async () => {
        try {
          const target = liveTarget?.live
            ? liveTarget
            : options.sessionSource !== undefined
              ? await options.sessionSource.open(sessionId)
              : await hostOrRevive(sessionId);
          if (requestedMode !== undefined && target.permissionMode !== requestedMode) {
            if (options.sessionSource?.setPermissionMode !== undefined) {
              await options.sessionSource.setPermissionMode(target, requestedMode);
            } else {
              await target.session.setPermissionMode(requestedMode);
            }
            target.permissionMode = requestedMode;
          }
          return attachConn(conn, target, afterReply, params?.afterSeq, attachOptions);
        } finally {
          if (conn.inFlightAttaches.get(sessionId) === gate) conn.inFlightAttaches.delete(sessionId);
          releaseAttach();
        }
      })();
    },
    "session.detach": (conn, params) => {
      const target = getHost(params?.sessionId);
      const subscription = conn.subscriptions.get(target.id);
      if (subscription) {
        conn.batcher.flushSession(target.id);
        subscription.host.detach(subscription.subscriber);
        conn.subscriptions.delete(target.id);
      }
      return {};
    },
    "session.list": (conn, params, afterReply) => {
      const sessions = listAllSessions(params?.stopped === true);
      // Pushes are about the list with the stopped ones, so only that one counts as what the client has.
      if (conn.capabilities.has("session-list-changes") && params?.stopped === true && typeof params.ifNoneMatch === "string") {
        const list = sessionLists.version(sessions);
        const { etag } = list;
        const had = conn.lastSessionsEtag;
        const changes = params.ifNoneMatch === etag ? undefined : sessionLists.changes(params.ifNoneMatch, list);
        sessionLists.keep(list);
        afterReply.push(() => {
          // A push that overtook this reply was newer than it.
          if (conn.lastSessionsEtag !== had) notifySessionsChanged();
          conn.lastSessionsEtag = etag;
        });
        if (params.ifNoneMatch === etag) return { sessions: [], etag, notModified: true };
        return changes ? { sessions: [], etag, changes } : { sessions, etag };
      }
      if (!wantEtag(conn, params)) return { sessions };
      const etag = etagOf(sessions);
      if (!conn.capabilities.has("session-list-changes")) conn.lastSessionsEtag = etag;
      if (etagMatches(params?.ifNoneMatch, etag)) return { sessions: [], etag, notModified: true };
      return { sessions, etag };
    },
    "session.close": async (_conn, params) => {
      const closing = getHost(params?.sessionId);
      closedByApp.delete(closing.id);
      closedByApp.add(closing.id);
      while (closedByApp.size > MAX_RECORDS) closedByApp.delete(closedByApp.values().next().value as string);
      await closing.session.close();
      notifySessionsChanged(true);
      return {};
    },
    "session.update": async (_conn, params) => {
      if (typeof params?.sessionId !== "string") throw new OpError("BAD_REQUEST", "session.update requires sessionId");
      const changes: { title?: string; pinned?: boolean; archived?: boolean } = {};
      if (params.title !== undefined) {
        if (typeof params.title !== "string") throw new OpError("BAD_REQUEST", "title must be a string");
        changes.title = params.title.trim().slice(0, 200);
      }
      if (params.pinned !== undefined) changes.pinned = params.pinned === true;
      if (params.archived !== undefined) changes.archived = params.archived === true;
      const wanted: ThreadAction[] = [
        ...(changes.title !== undefined ? ["rename" as const] : []),
        ...(changes.pinned !== undefined ? ["pin" as const] : []),
        ...(changes.archived !== undefined ? ["archive" as const] : []),
      ];
      if (source?.update === undefined || wanted.some((action) => !threadActions.includes(action))) {
        throw new OpError("BAD_REQUEST", "this server can't change that about a thread");
      }
      const session = await source.update(params.sessionId, changes);
      notifySessionsChanged(true);
      return { session };
    },
    "session.delete": async (_conn, params) => {
      if (typeof params?.sessionId !== "string") throw new OpError("BAD_REQUEST", "session.delete requires sessionId");
      if (source?.delete === undefined || !threadActions.includes("delete")) {
        throw new OpError("BAD_REQUEST", "this server doesn't delete threads");
      }
      await source.delete(params.sessionId);
      notifySessionsChanged(true);
      return {};
    },
    "session.fork": async (_conn, params) => {
      if (typeof params?.sessionId !== "string") throw new OpError("BAD_REQUEST", "session.fork requires sessionId");
      if (source?.fork === undefined || !threadActions.includes("fork")) {
        throw new OpError("BAD_REQUEST", "this server doesn't fork threads");
      }
      const session = await source.fork(params.sessionId);
      notifySessionsChanged(true);
      return { session };
    },
    "session.handoff": async (_conn, params) => {
      const handoff = source ? source.handoff?.bind(source) : standaloneHandoff;
      if (!handoff || !threadActions.includes("handoff")) {
        throw new OpError("BAD_REQUEST", "this server doesn't support context handoff");
      }
      const prompt = promptParams(params);
      // Only the selected destination model should apply to the first turn.
      if (prompt.options) delete prompt.options.model;
      const { provider, from, model } = params;
      const { input, turnId } = prompt;
      if (typeof input === "string" ? !input.trim() : !input.some((part) => part.type !== "text" || part.text.trim())) {
        throw new OpError("BAD_REQUEST", "write a message or attach a file before switching agents");
      }
      if (!PROVIDER_IDS.includes(provider) || !PROVIDER_IDS.includes(from) || from === provider ||
        (model !== undefined && (typeof model !== "string" || !model.trim()))) {
        throw new OpError("BAD_REQUEST", "choose a different agent and a valid model");
      }
      const target = getHost(prompt.sessionId);
      if (target.hasAcceptedTurn(turnId)) return { turnId, deduped: true };
      const pending = handoffs.get(target);
      if (pending) {
        if (pending.turnId !== turnId) throw new OpError("BAD_REQUEST", "this thread is already switching agents");
        await pending.result;
        return { turnId, deduped: true };
      }
      const previous = target.session;
      if (previous.provider !== from) throw new OpError("BAD_REQUEST", "this thread's agent changed");
      if (!target.handoffReady) {
        throw new OpError("BAD_REQUEST", "wait for the thread to be idle before switching agents");
      }
      const seq = target.lastSeq;
      const result = cachedDetect([provider]).then(async ([status]) => {
        if (!status?.installed) throw new ProviderNotInstalledError(provider);
        if (status.authenticated === false) throw new ProviderNotAuthenticatedError(provider);
        if (getHost(prompt.sessionId) !== target || target.session !== previous || target.lastSeq !== seq || !target.handoffReady) {
          throw new OpError("BAD_REQUEST", "the thread changed while checking the new agent, try again");
        }
        const release = await machine.workspaces.owns(target.cwd) ? await machine.reserve() : undefined;
        try {
          checkPermissionMode(policy, target.permissionMode);
          if (getHost(prompt.sessionId) !== target || target.session !== previous || target.lastSeq !== seq || !target.handoffReady) {
            throw new OpError("BAD_REQUEST", "the thread changed while reserving capacity");
          }
          return await handoff(target, { ...prompt, from, provider, ...(model !== undefined ? { model } : {}) });
        } finally { release?.(); }
      });
      handoffs.set(target, { turnId, result });
      try {
        const accepted = await result;
        if (target.cwd !== undefined) options.onFolderUsed?.(target.cwd);
        notifySessionsChanged(true);
        return accepted;
      } finally {
        handoffs.delete(target);
      }
    },
    prompt: async (conn, params) => {
      const prompt = promptParams(params);
      const pendingAttach = conn.inFlightAttaches.get(prompt.sessionId);
      if (pendingAttach !== undefined) await pendingAttach;
      const target = getHost(prompt.sessionId);
      if (target.hasAcceptedTurn(prompt.turnId)) return { turnId: prompt.turnId, deduped: true };
      if (handoffs.has(target) || (params.expectedProvider !== undefined && params.expectedProvider !== target.session.provider)) {
        throw new OpError("BAD_REQUEST", "this thread's agent changed. Check the selected agent before sending");
      }
      const isolated = await machine.workspaces.owns(target.cwd);
      if (isolated) machine.requireCompute();
      const release = isolated && !target.info().busy ? await machine.reserve() : undefined;
      try {
        const accepted = options.sessionSource?.prompt !== undefined
          ? await options.sessionSource.prompt(target, {
              ...prompt, ...(params.expectedProvider !== undefined ? { expectedProvider: params.expectedProvider } : {}),
            })
          : target.prompt(prompt.turnId, prompt.input, prompt.options);
        if (target.cwd !== undefined) options.onFolderUsed?.(target.cwd);
        return accepted;
      } finally { release?.(); }
    },
    cancelQueued: (_conn, params) => {
      if (typeof params?.turnId !== "string") {
        throw new OpError("BAD_REQUEST", "cancelQueued requires turnId");
      }
      return { canceled: getHost(params.sessionId).session.cancelQueued(params.turnId) };
    },
    holdQueued: async (conn, params) => {
      if (typeof params?.turnId !== "string" || typeof params.held !== "boolean") {
        throw new OpError("BAD_REQUEST", "holdQueued requires turnId and held");
      }
      const target = getHost(params.sessionId);
      const subscription = conn.subscriptions.get(target.id);
      if (subscription === undefined) throw new OpError("BAD_REQUEST", "attach to the session before holding its queue");
      return { queued: await target.holdQueued(subscription.subscriber, params.turnId, params.held) };
    },
    replaceQueued: async (_conn, params) => {
      if (typeof params?.turnId !== "string" || (typeof params.input !== "string" && !Array.isArray(params.input))) {
        throw new OpError("BAD_REQUEST", "replaceQueued requires turnId and input");
      }
      const target = getHost(params.sessionId);
      const replace = options.sessionSource?.replaceQueued;
      return { replaced: await (replace ? replace(target, params.turnId, params.input) : target.replaceQueued(params.turnId, params.input)) };
    },
    steer: async (_conn, params) => {
      if (typeof params?.turnId !== "string") {
        throw new OpError("BAD_REQUEST", "steer requires turnId");
      }
      return { steered: await getHost(params.sessionId).session.steer(params.turnId, { join: params.join === true }) };
    },
    interrupt: async (_conn, params) => {
      await getHost(params?.sessionId).session.interrupt({ holdQueue: params.holdQueue === true });
      return {};
    },
    respond: async (_conn, params) => {
      if (typeof params?.requestId !== "string" || params.response === undefined) {
        throw new OpError("BAD_REQUEST", "respond requires requestId and response");
      }
      await getHost(params.sessionId).respond(params.requestId, params.response);
      return {};
    },
    setModel: async (_conn, params) => {
      if (typeof params?.model !== "string") {
        throw new OpError("BAD_REQUEST", "setModel requires model");
      }
      const host = getHost(params.sessionId);
      if (options.sessionSource?.setModel !== undefined) await options.sessionSource.setModel(host, params.model);
      else await host.session.setModel(params.model);
      return {};
    },
    "session.setAccount": async (_conn, params) => {
      if (typeof params?.account !== "string") throw new OpError("BAD_REQUEST", "session.setAccount requires account");
      const host = getHost(params.sessionId);
      if (options.sessionSource?.setAccount !== undefined) await options.sessionSource.setAccount(host, params.account);
      else if (host.session.useAccount === undefined) {
        throw new OpError("BAD_REQUEST", "This session started before there was another account. Start a new one to use it.");
      } else await host.session.useAccount(params.account);
      return {};
    },
    "accounts.list": async (_conn, params) => {
      const provider = accountProvider(params?.provider);
      const [accounts, { switching }] = await Promise.all([
        describeProviderAccounts(provider, { ask: false }),
        accountPreferences(),
      ]);
      return {
        accounts: accounts.filter((account) => account.enabled).map(({ id, name, signedIn, limitedUntil, preferred }) => ({
          id,
          name,
          ...(signedIn !== undefined ? { signedIn } : {}),
          ...(limitedUntil !== undefined ? { limitedUntil } : {}),
          ...(preferred !== undefined ? { preferred } : {}),
        })),
        switching,
      };
    },
    "accounts.prefer": async (_conn, params) => {
      const provider = accountProvider(params?.provider);
      if (typeof params.account !== "string") throw new OpError("BAD_REQUEST", "accounts.prefer requires account");
      if (options.sessionSource?.preferAccount !== undefined) await options.sessionSource.preferAccount(provider, params.account);
      else await preferProviderAccount(provider, params.account);
      // Another plan can offer other models.
      modelsCache.delete(provider);
      return {};
    },
    listModels: (_conn, params) => getHost(params?.sessionId).session.listModels(),
    "models.list": async (_conn, params) => {
      if (typeof params?.provider !== "string") {
        throw new OpError("BAD_REQUEST", "models.list requires a provider");
      }
      return cachedModels(params.provider as ProviderId);
    },
    "models.catalog": async (_conn, params) => {
      if (typeof params?.provider !== "string") {
        throw new OpError("BAD_REQUEST", "models.catalog requires a provider");
      }
      const models = await cachedModels(params.provider as ProviderId);
      const etag = etagOf(models);
      if (etagMatches(params?.ifNoneMatch, etag)) return { models: [], etag, notModified: true };
      return { models, etag };
    },
    upload: async (_conn, params) => {
      if (typeof params?.name !== "string" || typeof params?.data !== "string") {
        throw new OpError("BAD_REQUEST", "upload requires name and data");
      }
      const tooLarge = () =>
        new OpError("BAD_REQUEST", `upload exceeds ${Math.floor(uploadCap / 1024 / 1024)} MiB`);
      // Every 4 base64 chars decode to at most 3 bytes (minus up to 2 of
      // padding): reject oversized payloads before allocating the buffer.
      if (Math.ceil(params.data.length / 4) * 3 - 2 > uploadCap) throw tooLarge();
      const bytes = Buffer.from(params.data, "base64");
      if (bytes.byteLength === 0) throw new OpError("BAD_REQUEST", "upload is empty");
      if (bytes.byteLength > uploadCap) throw tooLarge();
      return { path: await saveUpload(params.name, bytes) };
    },
    "appearance.get": async (conn, params) => {
      const info: AppearanceInfo = (await options.appearance?.()) ?? {
        themes: [],
        theme: "",
        mode: "system",
        pets: [],
        pet: "",
      };
      if (!wantEtag(conn, params)) return info;
      const etag = etagOf(info);
      if (etagMatches(params?.ifNoneMatch, etag)) {
        return { themes: [], theme: "", mode: "system", pets: [], pet: "", etag, notModified: true };
      }
      return { ...info, etag };
    },
    "pets.sheet": async (conn, params) => {
      if (typeof params?.id !== "string" || params.id.length > 512) {
        throw new OpError("BAD_REQUEST", "pets.sheet requires an id");
      }
      const sheet = (await options.petSheet?.(params.id)) ?? null;
      if (sheet === null) throw new OpError("NOT_FOUND", `no pet ${params.id}`);
      if (!wantEtag(conn, params)) return { data: Buffer.from(sheet).toString("base64") };
      const etag = etagOf(sheet);
      if (etagMatches(params?.ifNoneMatch, etag)) return { data: "", etag, notModified: true };
      return { data: Buffer.from(sheet).toString("base64"), etag };
    },
    "projects.list": (conn, params) => {
      const projects = listProjects();
      if (!wantEtag(conn, params)) return { projects };
      const etag = etagOf(projects);
      conn.lastProjectsEtag = etag;
      if (etagMatches(params?.ifNoneMatch, etag)) return { projects: [], etag, notModified: true };
      return { projects, etag };
    },
    "fs.list": (_conn, params) => {
      if (params?.path !== undefined && typeof params.path !== "string") {
        throw new OpError("BAD_REQUEST", "fs.list path must be a string");
      }
      return listDirectory(policy, params?.path);
    },
    "fs.repo": async (_conn, params) => {
      const paths: unknown = params?.paths;
      if (!Array.isArray(paths) || !paths.every((path) => typeof path === "string")) {
        throw new OpError("BAD_REQUEST", "fs.repo paths must be a list of strings");
      }
      if (paths.length > MAX_REPO_PATHS) throw new OpError("BAD_REQUEST", `fs.repo takes at most ${MAX_REPO_PATHS} paths`);
      return { repos: await repoIdentities(policy, paths) };
    },
    "fs.mkdir": (_conn, params) => {
      if (typeof params?.parent !== "string" || typeof params?.name !== "string") {
        throw new OpError("BAD_REQUEST", "fs.mkdir requires parent and name");
      }
      return makeDirectory(policy, params.parent, params.name);
    },
    setPermissionMode: async (_conn, params) => {
      if (typeof params?.mode !== "string") {
        throw new OpError("BAD_REQUEST", "setPermissionMode requires mode");
      }
      const target = getHost(params.sessionId);
      const mode = parsePermissionMode(params.mode);
      checkPermissionMode(policy, mode);
      if (options.sessionSource?.setPermissionMode !== undefined) await options.sessionSource.setPermissionMode(target, mode);
      else await target.session.setPermissionMode(mode);
      target.permissionMode = mode;
      return {};
    },
    "workflow.run": async (conn, params, afterReply) => {
      if (typeof params?.workflowId !== "string" || params.definition === undefined) {
        throw new OpError("BAD_REQUEST", "workflow.run requires workflowId and definition");
      }
      const existing = workflowHosts.get(params.workflowId);
      if (existing) return attachWorkflowConn(conn, existing, afterReply).snapshot; // idempotent re-send
      try {
        validateDefinition(params.definition.steps);
      } catch (error) {
        throw new OpError(
          "BAD_REQUEST",
          error instanceof Error ? error.message : String(error),
        );
      }
      const id = params.workflowId;
      const pending = workflowStarts.get(id);
      if (pending) {
        const snapshot = await pending;
        const target = workflowHosts.get(id);
        return target ? attachWorkflowConn(conn, target, afterReply).snapshot : snapshot;
      }
      const work = (async () => {
        const background = params.options?.background === true;
        if (background) {
          const saved = await workflowResults.get(id);
          if (saved) return saved;
        }
        const definition = await sanitizeWorkflow(policy, params.definition);
        const cwd = definition.session?.cwd;
        const reserve = background || await machine.workspaces.owns(cwd);
        const release = reserve ? await machine.reserve() : undefined;
        try {
          if (background) await workflowResults.begin(id, cwd, definition.name, definition.goal);
          if (closing) throw new OpError("CONNECTION_LOST", "server shutting down");
          if (reserve) machine.requireCompute();
          const created = new WorkflowHost(id, definition, params.options, limits, retireWorkflow,
            background ? workflowResults.finish : undefined);
          workflowHosts.set(id, created);
          log("workflow started");
          // Subscribe synchronously before the new workflow's first microtask.
          return attachWorkflowConn(conn, created, afterReply).snapshot;
        } finally { release?.(); }
      })();
      workflowStarts.set(id, work);
      try { return await work; }
      finally { workflowStarts.delete(id); }
    },
    "workflow.attach": async (conn, params, afterReply) => {
      const id = params?.workflowId;
      const pending = workflowStarts.get(id);
      const started = pending && await pending;
      const target = workflowHosts.get(id);
      if (target) return attachWorkflowConn(conn, target, afterReply, params?.afterSeq);
      const snapshot = started ?? (machine.enabled ? await workflowResults.get(id) : undefined);
      if (snapshot) return { snapshot, replay: "snapshot" as const };
      throw new OpError("NOT_FOUND", `unknown workflow "${String(id)}"`);
    },
    "workflow.detach": (conn, params) => {
      const target = getWorkflowHost(params?.workflowId);
      const subscriber = conn.workflowSubscriptions.get(target.id);
      if (subscriber) {
        target.detach(subscriber);
        conn.workflowSubscriptions.delete(target.id);
      }
      return {};
    },
    "workflow.cancel": (_conn, params) => {
      getWorkflowHost(params?.workflowId).cancel();
      return {};
    },
    "workflow.list": () => ({
      workflows: [...workflowHosts.values()].map((entry) => entry.snapshot()),
    }),
    "mcp.status": () => mcpStatus(),
    "mcp.configure": (_conn, params) => {
      requireKeyring().configure({
        ...(params?.enabled !== undefined ? { enabled: params.enabled } : {}),
        ...(params?.publicUrl !== undefined ? { publicUrl: params.publicUrl } : {}),
      });
      log(`mcp: configured (${requireKeyring().enabled ? "on" : "off"})`);
      return mcpStatus();
    },
    "mcp.keys.create": (_conn, params) => {
      const { key, secret } = requireKeyring().create(params?.name, params?.maxMode);
      log(`mcp: key created (up to ${key.maxMode})`);
      return { key, secret, status: mcpStatus() };
    },
    "mcp.keys.revoke": (_conn, params) => {
      if (typeof params?.keyId !== "string") throw new OpError("BAD_REQUEST", "mcp.keys.revoke requires keyId");
      requireKeyring().revoke(params.keyId);
      log("mcp: key revoked");
      return mcpStatus();
    },
    "settings.get": async (conn, params) => {
      const settings = await getServerSettings();
      if (!wantEtag(conn, params)) return settings;
      const etag = etagOf(settings);
      if (etagMatches(params?.ifNoneMatch, etag)) {
        return { kind: settings.kind, permissionModes: null, etag, notModified: true };
      }
      return { ...settings, etag };
    },
    "settings.update": (_conn, params) => applyServerSettings(params),
  };

  const dispatch = async (conn: ClientConn, raw: string): Promise<void> => {
    let frame: ClientFrame;
    try {
      frame = JSON.parse(raw) as ClientFrame;
    } catch {
      return; // Not JSON; nothing to reply to.
    }
    if (frame?.t === "term") {
      machine.terminals.heard(conn, frame);
      return;
    }
    if (frame?.t !== "req" || typeof frame.id !== "number") return;

    let response: ResponseFrame;
    const afterReply: Array<() => void> = [];
    // Own ops only: "constructor" or "toString" must not reach Object.prototype.
    const handler =
      typeof frame.op === "string" && Object.hasOwn(handlers, frame.op) ? handlers[frame.op] : undefined;
    if (!handler) {
      response = {
        t: "res",
        id: frame.id,
        ok: false,
        error: { code: "BAD_REQUEST", message: `unknown op "${String(frame.op)}"` },
      };
    } else {
      try {
        // Params shape is trusted per-op past the guards above; the values
        // came from JSON so they can't be anything exotic.
        const result = await handler(conn, frame.params as never, afterReply);
        response = { t: "res", id: frame.id, ok: true, result };
      } catch (error) {
        response = { t: "res", id: frame.id, ok: false, error: toWireError(error) };
      }
    }
    if (conn.socket.readyState === WebSocket.OPEN) conn.wide.send(JSON.stringify(response));
    // Release frames held by attach subscriptions only after a successful reply
    // is on the wire, so events for a session/workflow never precede the
    // response that attached it or leak after a failed handler.
    if (response.ok) {
      for (const flush of afterReply) flush();
    }
  };

  const handleBlobUpload = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> => {
    if (!checkToken(req, url, token)) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { "content-type": "application/json", allow: "POST" });
      res.end(JSON.stringify({ error: "method not allowed" }));
      return;
    }
    const headerName = req.headers["x-klein-filename"];
    const name = url.searchParams.get("name") ?? (typeof headerName === "string" ? headerName : undefined);
    if (typeof name !== "string" || name.length === 0) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "upload requires name" }));
      return;
    }
    const encoding = (req.headers["content-encoding"] ?? "").toLowerCase().trim();
    if (encoding !== "" && encoding !== "identity" && encoding !== "gzip" && encoding !== "deflate") {
      res.writeHead(415, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: `unsupported content-encoding "${encoding}"` }));
      return;
    }
    let bytes: Buffer;
    try {
      bytes = await readBinaryBody(req, uploadCap, encoding);
    } catch (error) {
      const tooBig = error instanceof PayloadTooLargeError;
      res.writeHead(tooBig ? 413 : 400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      return;
    }
    if (bytes.byteLength === 0) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "upload is empty" }));
      return;
    }
    const path = await saveUpload(name, bytes);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ path }));
  };

  /** `GET` of a file that belongs to a session's replies; `find` says which, if any. */
  const handleReplyFile = async (
    req: IncomingMessage, res: ServerResponse, url: URL, find: (host: SessionHost) => Promise<Response> | undefined,
  ): Promise<void> => {
    const refuse = (status: number, error: string, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify({ error }));
    };
    if (!checkToken(req, url, token)) return refuse(401, "unauthorized");
    if (req.method !== "GET") return refuse(405, "method not allowed", { allow: "GET" });
    const sessionId = url.searchParams.get("sessionId") ?? "";
    const host = options.sessionSource?.get(sessionId) ?? hosts.get(sessionId);
    const file = host && (await find(host));
    if (file === undefined) return refuse(404, "not found");
    res.writeHead(file.status, { ...Object.fromEntries(file.headers), "cache-control": "private, no-store" });
    if (file.body === null) return void res.end();
    await pipeline(file.body, res);
  };
  const handleBlobMedia = (req: IncomingMessage, res: ServerResponse, url: URL, id: string): Promise<void> =>
    handleReplyFile(req, res, url, (host) => (host.shows(id) ? options.media?.(id) : undefined));
  const handleBlobLinked = (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> =>
    handleReplyFile(req, res, url, (host) => {
      const file = linkedFile(url.searchParams.get("link") ?? "");
      return file !== undefined && host.links(file) ? linkedFileResponse(file, host.cwd, options.linkedPage) : undefined;
    });

  const handleBlobPet = async (req: IncomingMessage, res: ServerResponse, url: URL, pathname: string): Promise<void> => {
    if (!checkToken(req, url, token)) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (req.method !== "GET") {
      res.writeHead(405, { "content-type": "application/json", allow: "GET" });
      res.end(JSON.stringify({ error: "method not allowed" }));
      return;
    }
    let id: string;
    try {
      id = decodeURIComponent(pathname.slice(BLOB_PETS_PREFIX.length));
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "invalid pet id encoding" }));
      return;
    }
    if (id.length === 0 || id.length > 512) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "invalid pet id" }));
      return;
    }
    const sheet = (await options.petSheet?.(id)) ?? null;
    if (sheet === null) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: `no pet ${id}` }));
      return;
    }
    const etag = etagOf(sheet);
    const inm = req.headers["if-none-match"];
    if (typeof inm === "string" && etagMatches(inm, etag)) {
      res.writeHead(304, {
        etag: `"${etag}"`,
        "cache-control": "private, max-age=3600",
      });
      res.end();
      return;
    }
    const body = Buffer.from(sheet.buffer, sheet.byteOffset, sheet.byteLength);
    res.writeHead(200, {
      "content-type": detectImageContentType(body),
      "content-length": String(body.byteLength),
      etag: `"${etag}"`,
      "cache-control": "private, max-age=3600",
    });
    res.end(body);
  };

  const handlePairExchange = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== "POST") {
      res.writeHead(405, { "content-type": "application/json", allow: "POST" });
      res.end(JSON.stringify({ error: "method not allowed" }));
      return;
    }
    const remoteIp = req.socket.remoteAddress?.replace(/^::ffff:/, "") ?? "unknown";
    const now = Date.now();
    const rate = pairFailuresByIp.get(remoteIp);
    if (rate !== undefined && now < rate.resetAt && rate.count >= PAIR_MAX_ATTEMPTS_PER_IP) {
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "too many failed pairing attempts; try again later" }));
      return;
    }
    const active = currentPairCode();
    if (active === undefined || activePairCode === undefined) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "no active pair code on this computer; open Remote Access to generate one" }));
      return;
    }
    let bodyText: string;
    try {
      const buf = await readBinaryBody(req, 4096, "");
      bodyText = buf.toString("utf8");
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "invalid pairing request" }));
      return;
    }
    let presentedSecret: number | undefined;
    try {
      const parsed = JSON.parse(bodyText) as { secret?: unknown; code?: unknown };
      if (typeof parsed.secret === "number" && Number.isInteger(parsed.secret)) {
        presentedSecret = parsed.secret;
      } else if (typeof parsed.code === "string") {
        presentedSecret = decodePairCode(parsed.code)?.secret;
      }
    } catch {
      // handled below
    }
    const expectedHash = createHash("sha256").update(String(activePairCode.secret)).digest();
    const presentedHash = createHash("sha256").update(String(presentedSecret ?? -1)).digest();
    const matched = presentedSecret !== undefined && timingSafeEqual(expectedHash, presentedHash);
    if (!matched) {
      const nextCount = rate !== undefined && now < rate.resetAt ? rate.count + 1 : 1;
      pairFailuresByIp.set(remoteIp, { count: nextCount, resetAt: now + PAIR_RATE_WINDOW_MS });
      activePairCode.failures += 1;
      if (activePairCode.failures >= PAIR_MAX_TOTAL_FAILURES) {
        activePairCode = undefined;
      }
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "invalid or expired pair code" }));
      return;
    }
    pairFailuresByIp.delete(remoteIp);
    const localHost = req.socket.localAddress?.replace(/^::ffff:/, "");
    const advertisedHost =
      (localHost && listeners.has(localHost) ? localHost : undefined) ??
      [...listeners.keys()].find((host) => isTailscaleIpv4(host)) ??
      [...listeners.keys()][0] ??
      firstHosts[0]!;
    const result: PairExchangeResult = {
      name: hostDisplayName,
      url: urlFor(advertisedHost),
      token,
      ...(certFingerprint !== undefined ? { fingerprint: certFingerprint } : {}),
    };
    log("pair: code exchanged");
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(result));
  };

  const onRequest: RequestListener = (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const pathname = url.pathname.replace(/\/+$/, "");
    if (pathname === MCP_PATH && mcpContext !== undefined) {
      handleMcpRequest(mcpContext, req, res).catch(() => {
        log("mcp: request failed");
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "internal error" }));
      });
      return;
    }
    if (pathname === PAIR_EXCHANGE_PATH) {
      handlePairExchange(req, res).catch(() => {
        log("pair exchange failed");
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "internal error" }));
      });
      return;
    }
    if (pathname === BLOB_UPLOAD_PATH) {
      handleBlobUpload(req, res, url).catch(() => {
        log("blob upload failed");
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "internal error" }));
      });
      return;
    }
    if (pathname.startsWith(BLOB_MEDIA_PREFIX) || pathname === BLOB_LINKED_PATH) {
      const sent = pathname === BLOB_LINKED_PATH
        ? handleBlobLinked(req, res, url)
        : handleBlobMedia(req, res, url, pathname.slice(BLOB_MEDIA_PREFIX.length));
      sent.catch(() => {
        // Often only a phone that stopped listening.
        if (res.headersSent) res.destroy();
        else res.writeHead(500).end();
      });
      return;
    }
    if (pathname.startsWith(BLOB_PETS_PREFIX)) {
      handleBlobPet(req, res, url, pathname).catch(() => {
        log("blob pet failed");
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "internal error" }));
      });
      return;
    }
    if (req.method === "GET" && pathname === "/healthz") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(
        JSON.stringify({
          name: "klein-kit-server",
          protocol: PROTOCOL_VERSION,
          hostName: hostDisplayName,
          pairCodeActive: currentPairCode() !== undefined,
        }),
      );
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  };
  const createListener = (): HttpServer =>
    options.tls
      ? createHttpsServer({ cert: options.tls.cert, key: options.tls.key }, onRequest)
      : createHttpServer(onRequest);

  const perMessageDeflate =
    options.compression === false
      ? false
      : {
          zlibDeflateOptions: {
            chunkSize: 16 * 1024,
            memLevel: 8,
            level: 1,
          },
          zlibInflateOptions: {
            chunkSize: 16 * 1024,
          },
          clientNoContextTakeover: false,
          serverNoContextTakeover: false,
          serverMaxWindowBits: 15,
          // Let ws negotiate the client window. URLSession offers bare permessage-deflate.
          concurrencyLimit: 10,
          threshold: 2048,
        };

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload,
    perMessageDeflate,
    // Select our subprotocol when offered (browsers insist on an echo); the
    // token-carrying entry is never selected, so it is never reflected.
    handleProtocols: (protocols) => (protocols.has(WS_SUBPROTOCOL) ? WS_SUBPROTOCOL : false),
  });

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    // Set TCP_NODELAY before writing the 101 Switching Protocols response and hello frame.
    (socket as { setNoDelay?: (noDelay?: boolean) => unknown }).setNoDelay?.(true);
    const url = new URL(req.url ?? "/", "http://localhost");
    if (remote && url.pathname === REMOTE_PATH) {
      remote.upgrade(req, socket, head);
      return;
    }
    if (url.pathname !== WS_PATH) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    const authorized = checkToken(req, url, token);
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (!authorized) {
        // Complete the upgrade first so the client can observe a
        // deterministic close code instead of an opaque handshake failure.
        ws.close(CLOSE_UNAUTHORIZED, "unauthorized");
        return;
      }
      wss.emit("connection", ws, req);
    });
  };

  wss.on("connection", (socket: WebSocket, req: IncomingMessage) => {
    // Eliminate Nagle delay (40-200ms) and detect dead Tailscale peers quickly.
    req.socket.setNoDelay?.(true);
    req.socket.setKeepAlive?.(true, 10_000);

    const address = req.socket.remoteAddress?.replace(/^::ffff:/, "") ?? "unknown";
    const readOnly = () => options.permissionModes?.every((mode) => mode === "read-only") === true ||
      policy.permissionModes?.every((mode) => mode === "read-only") === true;
    const conn: ClientConn = {
      computer: pairedComputer(computerHost, address, readOnly),
      remote: remote?.connect(address, readOnly),
      lastHandoffs: undefined,
      socket,
      wide: new WideSender(socket),
      host: req.socket.localAddress?.replace(/^::ffff:/, ""),
      alive: true,
      bytesRead: 0,
      connection: req.socket,
      capabilities: new Set(),
      batcher: new ConnectionEventBatcher((frame) => sendFrame(conn, frame)),
      subscriptions: new Map(),
      inFlightAttaches: new Map(),
      workflowSubscriptions: new Map(),
      lastSessionsEtag: undefined,
      lastProjectsEtag: undefined,
      closed: false,
    };

    // 0-RTT capability activation via upgrade headers so clients don't spend an
    // extra round-trip on client.hello before streaming or receiving push-sync.
    const capHeader = req.headers[CAPABILITIES_HEADER];
    if (typeof capHeader === "string" && capHeader.length > 0) {
      for (const raw of capHeader.split(",")) {
        const cap = raw.trim();
        if (activatable(cap)) conn.capabilities.add(cap);
      }
      const batchHeader = req.headers[BATCH_WINDOW_HEADER];
      const parsedWindow = typeof batchHeader === "string" ? Number(batchHeader) : undefined;
      conn.batcher.configure({
        enabled: conn.capabilities.has("event-batch"),
        compact: conn.capabilities.has("compact-events"),
        ...(parsedWindow !== undefined && Number.isFinite(parsedWindow) && parsedWindow >= 0
          ? { windowMs: parsedWindow }
          : {}),
      });
    }

    conns.add(conn);
    options.onClients?.(conns.size);
    const hello: HelloFrame = {
      t: "hello",
      protocol: PROTOCOL_VERSION,
      version: SERVER_VERSION,
      ...(policy.permissionModes !== undefined ? { permissionModes: [...policy.permissionModes] } : {}),
      maxUploadBytes: currentUploadLimit(),
      ...(threadActions.length > 0 ? { threadActions: [...threadActions] } : {}),
      capabilities: [
        ...SERVER_CAPABILITIES.filter(activatable),
        ...(computerHost ? ["paired-computer" as const] : []),
        ...(remote ? ["remote-control" as const] : []),
        ...(options.sessionSource?.history ? ["session-history" as const, "history-changes" as const] : []),
      ],
      ...(conn.capabilities.size > 0 ? { activeCapabilities: [...conn.capabilities] } : {}),
    };
    conn.wide.send(JSON.stringify(hello));
    conn.wide.enabled = conn.capabilities.has("zstd");
    pushHandoffs(conn);

    socket.on("pong", () => {
      conn.alive = true;
    });
    socket.on("message", (data) => {
      conn.alive = true;
      void dispatch(conn, typeof data === "string" ? data : data.toString("utf8"));
    });
    socket.on("close", () => {
      conn.closed = true;
      machine.terminals.closeAll(conn);
      conn.computer.close();
      conn.remote?.close();
      conn.batcher.dispose();
      conn.wide.close();
      // Detaching arms each session's idle reaper once nobody is left.
      for (const { host, subscriber } of conn.subscriptions.values()) {
        host.detach(subscriber);
      }
      for (const [workflowId, subscriber] of conn.workflowSubscriptions) {
        workflowHosts.get(workflowId)?.detach(subscriber);
      }
      conns.delete(conn);
      options.onClients?.(conns.size);
    });
    socket.on("error", () => undefined);
  });

  /** Close every socket with a code, terminating any that don't finish the handshake. */
  const disconnectAll = (code: number, reason: string): void => {
    for (const conn of [...conns]) {
      conn.closed = true;
      machine.terminals.closeAll(conn);
      conn.computer.close();
      conn.remote?.close();
      conn.wide.afterwards(() => conn.socket.close(code, reason));
      const force = setTimeout(() => conn.socket.terminate(), 1000);
      force.unref?.();
      conn.socket.once("close", () => clearTimeout(force));
    }
  };

  const heartbeat =
    heartbeatMs > 0
      ? setInterval(() => {
          for (const conn of conns) {
            // A long message on a slow link counts as it comes in, not only once it is whole.
            const { bytesRead } = conn.connection;
            if (bytesRead !== conn.bytesRead) conn.alive = true;
            conn.bytesRead = bytesRead;
            if (!conn.alive) {
              conn.socket.terminate();
              continue;
            }
            conn.alive = false;
            conn.socket.ping();
          }
        }, heartbeatMs)
      : undefined;
  heartbeat?.unref?.();

  /** One listener per address, all on the same port. */
  const listeners = new Map<string, HttpServer>();
  const listen = async (host: string, at: number): Promise<HttpServer> => {
    const listener = createListener();
    listener.on("upgrade", onUpgrade);
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(at, host, () => resolve());
    });
    return listener;
  };
  const unlisten = (listener: HttpServer): Promise<void> => {
    const closed = new Promise<void>((resolve) => listener.close(() => resolve()));
    listener.closeAllConnections?.();
    return closed;
  };

  let port = options.port ?? DEFAULT_PORT;
  try {
    for (const host of firstHosts) {
      const listener = await listen(host, port);
      listeners.set(host, listener);
      // Port 0 picks one on the first address; the rest share it.
      const address = listener.address();
      if (typeof address === "object" && address !== null) port = address.port;
    }
  } catch (error) {
    if (heartbeat) clearInterval(heartbeat);
    clearInterval(uploadSweeper);
    clearInterval(recordsTimer);
    unsubscribeHandoffs?.();
    await remote?.shutdown();
    await Promise.all([...listeners.values()].map(unlisten));
    throw error;
  }

  const urlFor = (host: string): string => `${options.tls ? "wss" : "ws"}://${formatHost(host)}:${port}${WS_PATH}`;
  const mcpUrlFor = (host: string): string => `${options.tls ? "https" : "http"}://${formatHost(host)}:${port}${MCP_PATH}`;
  mcpUrl = mcpUrlFor([...listeners.keys()][0] ?? firstHosts[0]!);
  log(`klein-kit server listening on ${[...listeners.keys()].map(urlFor).join(", ")}`);

  let closing: Promise<void> | undefined;
  const shutdown = async (closeOptions?: { closeSessions?: boolean; timeoutMs?: number }): Promise<void> => {
    if (heartbeat) clearInterval(heartbeat);
    if (sessionsPushTimer) clearTimeout(sessionsPushTimer);
    if (projectsPushTimer) clearTimeout(projectsPushTimer);
    unsubscribeSourceChanges?.();
    unsubscribeHandoffs?.();
    clearInterval(uploadSweeper);
    clearInterval(recordsTimer);
    // Every agent stops with the server: remember them as resumable.
    refreshRecords(closeOptions?.closeSessions !== false);
    await persistRecords(true);
    disconnectAll(1001, "server shutting down");
    const screensClosed = remote?.shutdown();
    wss.close();
    machine.workspaces.transfers.clear();
    machine.terminals.shutdown();
    await machine.jobs.close();
    const listenersClosed = Promise.all(
      [...listeners.values()].map((listener) => new Promise<void>((resolve) => listener.close(() => resolve()))),
    );
    for (const entry of workflowHosts.values()) entry.cancel();
    if (closeOptions?.closeSessions !== false) {
      const timeoutMs = closeOptions?.timeoutMs ?? options.closeTimeoutMs ?? 10_000;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          log(`close: hosted sessions still closing after ${timeoutMs} ms; giving up on them`);
          resolve();
        }, timeoutMs);
      });
      await Promise.race([
        Promise.all([
          ...[...[...hosts.values()].map((entry) => entry.session), ...probes].map((session) =>
            session.close().catch(() => undefined),
          ),
          disposeWarmPools().catch(() => undefined),
        ]),
        timedOut,
      ]);
      clearTimeout(timer);
    }
    for (const entry of hosts.values()) entry.dispose();
    hosts.clear();
    for (const entry of workflowHosts.values()) entry.dispose();
    workflowHosts.clear();
    await workflowResults.close();
    await screensClosed;
    for (const conn of conns) conn.socket.terminate();
    for (const listener of listeners.values()) listener.closeAllConnections?.();
    await listenersClosed;
    if (uploadDirPromise) {
      const dir = await uploadDirPromise.catch(() => undefined);
      if (dir !== undefined) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  };

  return {
    get url() {
      return urlFor([...listeners.keys()][0] ?? firstHosts[0]!);
    },
    get mcpUrl() {
      return mcpUrlFor([...listeners.keys()][0] ?? firstHosts[0]!);
    },
    port,
    get hosts() {
      return [...listeners.keys()];
    },
    get clients() {
      return conns.size;
    },
    get token() {
      return token;
    },
    certFingerprint,
    get pairCode() {
      return currentPairCode();
    },
    createPairCode: (overrideIp?: string): ActivePairCode => {
      const ip = overrideIp ?? [...listeners.keys()].find((host) => isTailscaleIpv4(host));
      if (ip === undefined || !isTailscaleIpv4(ip)) {
        throw new Error("Tailscale is required to generate a pair code (no 100.64.0.0/10 address bound).");
      }
      const maxSecret = port === DEFAULT_PORT ? PAIR_SECRET_MAX_DEFAULT : PAIR_SECRET_MAX_CUSTOM;
      const secret = randomBytes(4).readUInt32BE(0) & maxSecret;
      const code = encodePairCode(ip, port, secret);
      const expiresAt = Date.now() + PAIR_CODE_TTL_MS;
      activePairCode = { code, secret, expiresAt, failures: 0 };
      return { code, expiresAt };
    },
    notifySessionsChanged,
    notifyProjectsChanged,
    setToken: (next: string) => {
      if (typeof next !== "string" || next.length === 0) throw new Error("token must not be empty");
      token = next;
      activePairCode = undefined;
      // 4401 tells clients the old token is dead: they stop retrying.
      disconnectAll(CLOSE_UNAUTHORIZED, "token changed");
      log("token changed; disconnected all clients");
    },
    setHosts: async (next: readonly string[]) => {
      if (closing !== undefined) throw new Error("server is closed");
      if (next.length === 0) throw new Error("host must name at least one address");
      const added = new Map<string, HttpServer>();
      try {
        for (const host of next) {
          if (!listeners.has(host) && !added.has(host)) added.set(host, await listen(host, port));
        }
        if (closing !== undefined) throw new Error("server is closed");
      } catch (error) {
        await Promise.all([...added.values()].map(unlisten));
        throw error;
      }
      const dropped = [...listeners].filter(([host]) => !next.includes(host));
      // Rebuilt in the new order, so url follows the first address.
      const kept = new Map(listeners);
      listeners.clear();
      for (const host of next) listeners.set(host, kept.get(host) ?? added.get(host)!);
      for (const [host, listener] of dropped) {
        // Sockets upgraded through it outlive the listener; they'd only time out.
        for (const conn of [...conns]) if (conn.host === host) conn.socket.terminate();
        await unlisten(listener);
      }
      if (added.size > 0 || dropped.length > 0) {
        log(`klein-kit server now listening on ${[...listeners.keys()].map(urlFor).join(", ")}`);
      }
    },
    machine,
    sessions: () => options.sessionSource?.list() ?? [...hosts.values()].map((entry) => entry.info()),
    workflows: () => [...workflowHosts.values()].map((entry) => entry.snapshot()),
    close: (closeOptions?: { closeSessions?: boolean; timeoutMs?: number }) => {
      closing ??= shutdown(closeOptions);
      return closing;
    },
  };
}

/** Server-owned folders (the upload dir) join after the policy check. */
function withServerFolders(options: SafeSessionOptions, extra: string[] = []): SafeSessionOptions {
  const dirs = extra.filter((dir) => !options.additionalDirectories?.includes(dir) && dir !== options.cwd);
  return dirs.length > 0
    ? { ...options, additionalDirectories: [...(options.additionalDirectories ?? []), ...dirs] }
    : options;
}

/** Validate an optional `initialPrompt` attached to `session.create` or `session.resume`. */
function parseInitialPrompt(raw: unknown): InitialPrompt | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new OpError("BAD_REQUEST", "initialPrompt must be an object");
  }
  const source = raw as Partial<InitialPrompt>;
  if (typeof source.turnId !== "string" || !source.turnId.trim()) {
    throw new OpError("BAD_REQUEST", "initialPrompt requires turnId");
  }
  const { turnId, input } = source;
  if (typeof input !== "string") {
    const valid = Array.isArray(input) && input.every((part) => {
      if (part?.type === "text") return typeof part.text === "string";
      return (part?.type === "image" || part?.type === "file") && typeof part.path === "string" && part.path.trim();
    });
    if (!valid) throw new OpError("BAD_REQUEST", "initialPrompt requires text or attachment parts");
  }
  const options = pickTurnOptions(source.options);
  return { turnId, input, ...(options !== undefined ? { options } : {}) };
}

/** Both prompt operations accept the same text and attachment parts, and only safe turn options. */
function promptParams(params: OpParams<"prompt">): OpParams<"prompt"> {
  if (typeof params?.turnId !== "string" || !params.turnId.trim()) {
    throw new OpError("BAD_REQUEST", "prompt requires turnId");
  }
  const { sessionId, turnId, input } = params;
  if (typeof input !== "string") {
    const valid = Array.isArray(input) && input.every((part) => {
      if (part?.type === "text") return typeof part.text === "string";
      return (part?.type === "image" || part?.type === "file") && typeof part.path === "string" && part.path.trim();
    });
    if (!valid) throw new OpError("BAD_REQUEST", "prompt requires text or attachment parts");
  }
  const options = pickTurnOptions(params.options);
  return { sessionId, turnId, input, ...(options !== undefined ? { options } : {}) };
}

function formatHost(host: string): string {
  return host.includes(":") ? `[${host}]` : host;
}

/** Lowercase hex SHA-256 of the leaf certificate's DER encoding. */
function fingerprintOf(cert: string | Buffer): string {
  return new X509Certificate(cert).fingerprint256.replaceAll(":", "").toLowerCase();
}

/**
 * Token from, in order: Authorization: Bearer, the klein-token.<base64url>
 * subprotocol (browsers), or ?token= (legacy clients).
 */
function presentedToken(req: IncomingMessage, url: URL): string | undefined {
  const header = req.headers.authorization;
  if (header?.startsWith("Bearer ")) return header.slice("Bearer ".length);
  const offered = req.headers["sec-websocket-protocol"];
  if (typeof offered === "string") {
    for (const entry of offered.split(",")) {
      const trimmed = entry.trim();
      if (trimmed.startsWith(TOKEN_SUBPROTOCOL_PREFIX)) {
        return Buffer.from(trimmed.slice(TOKEN_SUBPROTOCOL_PREFIX.length), "base64url").toString("utf8");
      }
    }
  }
  return url.searchParams.get("token") ?? undefined;
}

function checkToken(req: IncomingMessage, url: URL, expected: string): boolean {
  const presented = presentedToken(req, url);
  if (presented === undefined) return false;
  // Hash both sides so timingSafeEqual sees equal lengths.
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

/** A stopped session, as session.list reports it from its record. */
function stoppedInfo(record: SessionRecord): SessionInfo {
  return {
    sessionId: record.sessionId,
    provider: record.provider,
    ...(record.nativeSessionId !== undefined ? { nativeSessionId: record.nativeSessionId } : {}),
    status: "ended",
    resumable: record.nativeSessionId !== undefined,
    createdAt: record.createdAt,
    ...(record.cwd !== undefined ? { cwd: record.cwd } : {}),
    ...(record.model !== undefined ? { model: record.model } : {}),
    ...(record.permissionMode !== undefined ? { permissionMode: record.permissionMode } : {}),
    lastSeq: 0,
    ...(record.title !== undefined ? { title: record.title } : {}),
    updatedAt: record.updatedAt,
  };
}

/** Deterministic 96-bit content ETag (URL/header safe, no surrounding quotes). */
function etagOf(value: unknown): string {
  const hash = createHash("sha256");
  if (typeof value === "string") hash.update(value);
  else if (value instanceof Uint8Array) hash.update(value);
  else hash.update(JSON.stringify(value));
  return hash.digest("base64url").slice(0, 16);
}

function wantEtag(conn: ClientConn, params: { ifNoneMatch?: unknown } | undefined): boolean {
  return conn.capabilities.has("etag") || typeof params?.ifNoneMatch === "string";
}

function normalizeEtagToken(raw: string): string {
  const trimmed = raw.trim().replace(/^W\//i, "");
  return trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2
    ? trimmed.slice(1, -1)
    : trimmed;
}

function etagMatches(ifNoneMatch: unknown, etag: string): boolean {
  if (typeof ifNoneMatch !== "string" || ifNoneMatch.length === 0) return false;
  for (const part of ifNoneMatch.split(",")) {
    const token = normalizeEtagToken(part);
    if (token === "*" || token === etag) return true;
  }
  return false;
}

function detectImageContentType(bytes: Buffer): string {
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  if (
    bytes.byteLength >= 12 &&
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "image/webp";
  }
  return "application/octet-stream";
}

class PayloadTooLargeError extends Error {}

function readBinaryBody(req: IncomingMessage, maxBytes: number, encoding: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let decodedSize = 0;
    let rawSize = 0;
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(error);
    };
    const rawLimit = maxBytes + 64 * 1024;
    const tooLarge = () =>
      new PayloadTooLargeError(`upload exceeds ${Math.max(1, Math.floor(maxBytes / 1024 / 1024))} MiB`);

    if (encoding === "gzip" || encoding === "deflate") {
      const decoder = encoding === "gzip" ? createGunzip() : createInflate();
      req.on("data", (chunk: Buffer) => {
        rawSize += chunk.byteLength;
        if (rawSize > rawLimit) {
          decoder.destroy();
          fail(tooLarge());
        }
      });
      req.on("error", (err) => {
        decoder.destroy();
        fail(err);
      });
      decoder.on("data", (chunk: Buffer) => {
        decodedSize += chunk.byteLength;
        if (decodedSize > maxBytes) {
          decoder.destroy();
          fail(tooLarge());
          return;
        }
        chunks.push(chunk);
      });
      decoder.on("end", () => {
        if (settled) return;
        settled = true;
        resolve(Buffer.concat(chunks, decodedSize));
      });
      decoder.on("error", (err) => fail(err));
      req.pipe(decoder);
      return;
    }

    req.on("data", (chunk: Buffer) => {
      decodedSize += chunk.byteLength;
      if (decodedSize > maxBytes) {
        fail(tooLarge());
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, decodedSize));
    });
    req.on("error", (err) => fail(err));
  });
}
