/**
 * klein-remote/1 — the wire protocol between `@klein-kit/server` and
 * `@klein-kit/client`. See docs/design/remote-protocol.md for the contract.
 *
 * Everything here is types plus a handful of constants; there is no runtime
 * behavior. `AgentEvent` and friends travel over the wire as core defines
 * them — the protocol only adds envelopes and sequence numbers, and leaves
 * out what {@link EventFrame.event} says.
 */

import type { PairedComputerOps } from "./computer.js";
export type { PairedComputerOps } from "./computer.js";
import type { MachineOps, TerminalInputFrame, TerminalOutputFrame } from "./machines.js";
export * from "./machines.js";
import type { RemoteHandoffsFrame, RemoteOps } from "./remote.js";
export * from "./remote.js";

import type {
  WorkflowDefinition,
  WorkflowEvent,
  WorkflowResult,
} from "@klein-kit/orchestrate";
import type {
  AccountSwitching,
  AgentEvent,
  ErrorInfo,
  KleinErrorCode,
  ModelInfo,
  PermissionMode,
  PermissionRequest,
  PermissionResponse,
  ProviderCapabilities,
  ProviderId,
  ProviderStatus,
  QueuedTurn,
  ReasoningEffort,
  SessionOptions,
  SteerOptions,
  TaskState,
  TurnOptions,
  TurnResult,
  Usage,
  UserInput,
} from "@klein-kit/core";

export const PROTOCOL_VERSION = 1;

/** 0x2FA7 — International Klein Blue, #002FA7. */
export const DEFAULT_PORT = 12199;

export const WS_PATH = "/ws";

/**
 * Streamable HTTP endpoint of the server's MCP host (same listener as
 * {@link WS_PATH}). MCP clients authenticate with an API key minted through
 * the `mcp.keys.create` op, never with the pairing token.
 */
export const MCP_PATH = "/mcp";

/**
 * Authenticated binary HTTP upload endpoint (`POST /blobs/upload?name=<filename>`).
 * Eliminates base64 +33% inflation and WebSocket head-of-line blocking when the
 * server advertises `"http-blobs"` in {@link HelloFrame.capabilities}.
 */
export const BLOB_UPLOAD_PATH = "/blobs/upload";

/**
 * Authenticated binary HTTP pet sprite sheet endpoint (`GET /blobs/pets/<id>`).
 * Supports `If-None-Match` / `304 Not Modified` and raw image bytes when the
 * server advertises `"http-blobs"` in {@link HelloFrame.capabilities}.
 */
export const BLOB_PETS_PREFIX = "/blobs/pets/";

/**
 * HTTP path prefix for the media under a reply (`GET /blobs/media/:id?sessionId=...`):
 * the `media` of a turn's result. Only ids a reply of that session shows are served.
 */
export const BLOB_MEDIA_PREFIX = "/blobs/media/";

/**
 * A file on the server's machine that a reply links to
 * (`GET /blobs/linked?sessionId=...&link=<the link as written>`), when the
 * server advertises `"linked-files"`. Only what a reply of that session links
 * to is served. HTML comes as a page that carries its own content policy.
 * Anything but 200 has a JSON `error` in words.
 */
export const BLOB_LINKED_PATH = "/blobs/linked";

/**
 * Tailscale pair-code exchange endpoint (`POST /pair/exchange`).
 * Exchanges a short-lived human-typable pair code for permanent credentials
 * (`{ name, url, token, fingerprint }`).
 */
export const PAIR_EXCHANGE_PATH = "/pair/exchange";

/**
 * Optional HTTP upgrade header for 0-RTT wire capability activation
 * (comma-separated {@link WireCapability} names).
 */
export const CAPABILITIES_HEADER = "x-klein-capabilities";

/** Optional HTTP upgrade header specifying initial event coalescing window in ms. */
export const BATCH_WINDOW_HEADER = "x-klein-batch-ms";

/** WebSocket close code sent when token auth fails (or the token was rotated). */
export const CLOSE_UNAUTHORIZED = 4401;

/**
 * Subprotocol clients offer (and servers select) on the upgrade. Browsers
 * can't set an Authorization header on a WebSocket, so they carry the token
 * as a second offered subprotocol instead: {@link TOKEN_SUBPROTOCOL_PREFIX}
 * followed by the base64url-encoded UTF-8 token. The server never echoes
 * the token entry back.
 */
export const WS_SUBPROTOCOL = "klein-remote.v1";

export const TOKEN_SUBPROTOCOL_PREFIX = "klein-token.";

/**
 * Binary messages from the server on {@link WS_PATH}, for clients that
 * activated `"zstd"`: byte 0 is one of these, then comes the length of the
 * text in UTF-8 bytes (u32, big endian), then the next piece of a zstd stream,
 * flushed, that unpacks to exactly that text. The text is a frame like any
 * other, and its place is where this message is. `start` begins a new stream;
 * `end` is a byte by itself and lets go of the last one.
 */
export const WIDE_KIND = { end: 0, start: 1, next: 2 } as const;
export const WIDE_HEADER = 5;
/** The stream refers back to at most 2^22 bytes, which both sides keep in memory. */
export const WIDE_WINDOW_LOG = 22;
/** The longest text, in bytes: as much as `ws` accepts by default. */
export const WIDE_MAX_TEXT = 100 * 1024 * 1024;

/** Core error codes plus transport-level additions. */
export type RemoteErrorCode =
  | KleinErrorCode
  | "NOT_FOUND"
  | "BAD_REQUEST"
  | "UNAUTHORIZED"
  | "CONNECTION_LOST"
  /** Client-side only: a request withdrawn (Stop) before it reached the server. */
  | "INTERRUPTED"
  | "TIMEOUT"
  | "INTERNAL";

export interface WireError {
  code: RemoteErrorCode;
  message: string;
  provider?: ProviderId;
  /** Set when code is CAPABILITY_UNSUPPORTED. */
  capability?: string;
}

// ---- frames ---------------------------------------------------------------

/** Optional wire extensions advertised in {@link HelloFrame.capabilities} and activated via `client.hello` or 0-RTT upgrade headers. */
export type WireCapability =
  | "paired-computer"
  /** {@link RemoteOps}, the {@link REMOTE_PATH} socket and, once activated, {@link RemoteHandoffsFrame} pushes. */
  | "remote-control"
  | "machines"
  | "terminal"
  /** `terminal.open` takes `stream`. */
  | "terminal-stream"
  | "event-batch"
  | "compact-events"
  | "etag"
  /** Long texts from the server come as {@link WIDE_KIND} binary messages. */
  | "zstd"
  | "delta-attach"
  | "session-history"
  /** `session.history` takes `ifNoneMatch`. */
  | "history-changes"
  | "http-blobs"
  /** {@link BLOB_LINKED_PATH}. */
  | "linked-files"
  | "push-sync"
  /** {@link SessionsChangedFrame} instead of {@link SessionsFrame}, and `changes` in `session.list`'s result. */
  | "session-list-changes"
  | "create-with-prompt"
  | "warm-session"
  /** `steer` takes `join`. */
  | "steer-join"
  /** `accounts.list`, `accounts.prefer`, `session.setAccount` and the `account` session option. */
  | "accounts";

/** First frame the server sends on every accepted socket. */
export interface HelloFrame {
  t: "hello";
  protocol: number;
  /** Server package version, informational. */
  version: string;
  /** Permission modes clients may use, when the server limits them; absent means all. */
  permissionModes?: PermissionMode[];
  /**
   * Largest decoded `upload` the server accepts, in bytes. A bigger frame
   * closes the socket, so clients check before sending. Absent on older servers.
   */
  maxUploadBytes?: number;
  /**
   * What clients may do to a thread besides running it: the session.update
   * fields (rename, pin, archive), session.delete, session.fork and session.handoff. Absent
   * on servers (or embedding apps) that offer none of them.
   */
  threadActions?: ThreadAction[];
  /**
   * Optional wire protocol extensions this server supports (RFC 7692
   * `permessage-deflate` is negotiated separately at the WebSocket layer).
   * Clients opt in per socket via `client.hello` or 0-RTT upgrade headers. Absent on older servers.
   */
  capabilities?: WireCapability[];
  /**
   * Capabilities already activated on this socket via 0-RTT upgrade headers
   * (`X-Klein-Capabilities`), so the client doesn't need a separate `client.hello` RTT.
   */
  activeCapabilities?: WireCapability[];
}

/** Thread housekeeping a server may offer; see {@link HelloFrame.threadActions}. */
export type ThreadAction = "rename" | "pin" | "archive" | "delete" | "fork" | "handoff";

export interface RequestFrame {
  t: "req";
  /** Client-chosen, unique per socket. */
  id: number;
  op: OpName;
  params?: unknown;
}

export interface ResponseFrame {
  t: "res";
  id: number;
  ok: boolean;
  result?: unknown;
  error?: WireError;
}

/** A hosted session's event, delivered to every attached socket. */
export interface EventFrame {
  t: "evt";
  sessionId: string;
  /** Per-session, monotonically increasing from 1, no gaps within a replay mode. */
  seq: number;
  /**
   * As the session emitted it, but without `raw`, and with the pictures and
   * files in a `tool.completed`'s `result` left out: a string of 4,096 or more
   * characters that is all base64 (or a base64 `data:` URL) arrives as `""`.
   * The rest of `result` is whole, and `changes` in it is never touched.
   */
  event: AgentEvent;
  /**
   * On `turn.started` and `turn.steered`: the turn's input, when it was issued
   * through this server, so clients show prompts sent from other devices.
   */
  input?: UserInput;
}

/**
 * A hosted workflow's event. `workflow.settled` is wire-only: the server
 * appends it after the run finishes so clients can resolve the full
 * WorkflowResult (orchestrate's own completion events don't carry taskState).
 */
export type WireWorkflowEvent =
  | WorkflowEvent
  | { type: "workflow.settled"; result?: WorkflowResult; error?: string };

export interface WorkflowEventFrame {
  t: "wfevt";
  workflowId: string;
  /** Per-workflow, monotonically increasing from 1. */
  seq: number;
  event: WireWorkflowEvent;
}

/**
 * Wire event carried inside an {@link EventBatchFrame}: when `compact-events`
 * is negotiated, `sessionId` and `provider` are omitted and inherited from
 * the enclosing batch frame.
 */
export type CompactAgentEvent = Omit<AgentEvent, "sessionId" | "provider"> & {
  sessionId?: string;
  provider?: ProviderId;
};

/** One event (or coalesced run of consecutive delta events) inside an {@link EventBatchFrame}. */
export interface BatchedEventItem {
  /** Sequence number of this event, or the last event when consecutive deltas were coalesced. */
  seq: number;
  /**
   * Set only when 2+ consecutive events were coalesced into this item: the
   * first `seq` in the merged run (`[firstSeq..seq]`), preserving exact
   * gap detection (`(item.firstSeq ?? item.seq) > lastSeq + 1`).
   */
  firstSeq?: number;
  event: AgentEvent | CompactAgentEvent;
  /**
   * On `turn.started` and `turn.steered`: the turn's input, when it was issued
   * through this server, so clients show prompts sent from other devices.
   */
  input?: UserInput;
}

/**
 * Multiple events for one session delivered in a single WebSocket frame when
 * the client negotiated `"event-batch"` via `client.hello`.
 */
export interface EventBatchFrame {
  t: "evts";
  sessionId: string;
  /** Shared provider for all items in `events` (restores `event.provider` under `compact-events`). */
  provider: ProviderId;
  events: BatchedEventItem[];
}

/**
 * Server-pushed session list update delivered automatically when `"push-sync"`
 * is active, eliminating client polling latency.
 */
export interface SessionsFrame {
  t: "sessions";
  sessions: SessionInfo[];
  etag?: string;
}

/**
 * What to change in a session list the client holds to get the current one.
 * The sessions in both lists are in the same order.
 */
export interface SessionListChanges {
  /** The etag of the list these are changes to. */
  base: string;
  /** Only the fields that differ; null for one the session no longer has. */
  changed?: Array<{ sessionId: string } & { [K in Exclude<keyof SessionInfo, "sessionId">]?: SessionInfo[K] | null }>;
  /** New ones, each with its place in the finished list, lowest first. */
  added?: Array<[index: number, session: SessionInfo]>;
  /** The ids of those that are gone. */
  removed?: string[];
}

/**
 * Takes the place of {@link SessionsFrame} under `"session-list-changes"` when
 * the server knows which list the client has.
 */
export interface SessionsChangedFrame {
  t: "sessions.changed";
  changes: SessionListChanges;
  etag: string;
}

/**
 * Server-pushed project list update delivered automatically when `"push-sync"`
 * is active.
 */
export interface ProjectsFrame {
  t: "projects";
  projects: ProjectInfo[];
  etag?: string;
}

export type ClientFrame = RequestFrame | TerminalInputFrame;
export type ServerFrame =
  | HelloFrame
  | ResponseFrame
  | EventFrame
  | EventBatchFrame
  | WorkflowEventFrame
  | TerminalOutputFrame
  | SessionsFrame
  | SessionsChangedFrame
  | ProjectsFrame
  | RemoteHandoffsFrame;

/** Payload returned by `POST /pair/exchange` when a short Tailscale pair code is accepted. */
export interface PairExchangeResult {
  name: string;
  url: string;
  token: string;
  fingerprint?: string;
}

/** Public presence info returned by `GET /healthz` for Tailscale peer discovery. */
export interface HealthzInfo {
  name: "klein-kit-server";
  protocol: number;
  hostName?: string;
  pairCodeActive?: boolean;
}

// ---- snapshots ------------------------------------------------------------

/** A queued prompt steered into a running turn. */
export interface SteeredTurn {
  turnId: string;
  input?: UserInput;
}

export type SettledTurn = {
  turnId: string;
  input?: UserInput;
  steered?: SteeredTurn[];
  /** The first turn after a provider change, for clients opening from a snapshot. */
  handoff?: { from: ProviderId; to: ProviderId };
} & ({ outcome: "completed"; result: TurnResult } | { outcome: "failed"; error: ErrorInfo });

/** Full read-model of one hosted session, for attach and gap recovery. */
export interface Snapshot {
  sessionId: string;
  provider: ProviderId;
  capabilities: ProviderCapabilities;
  nativeSessionId?: string;
  /** Latest known model, from session.started / model.changed. */
  model?: string;
  /** Latest known permission mode, from creation, session.started and mode.changed. */
  permissionMode?: PermissionMode;
  /** The provider account it runs on, or will with its next turn. Absent where there is only one. */
  account?: string;
  /** False once session.ended was emitted. */
  live: boolean;
  /** Last event seq at snapshot time. */
  seq: number;
  /** Which run of numbers `seq` is from: a host that starts over, such as after a restart, counts anew. */
  epoch?: string;
  taskState: TaskState;
  usage: Usage;
  /** Turn currently running, if any. Not included in queuedTurns. */
  activeTurnId?: string;
  /** The running turn's input, when it was issued through this server. */
  activeTurnInput?: UserInput;
  /** Prompts steered into the running turn, in order. */
  activeTurnSteers?: SteeredTurn[];
  /** When the running turn started, ms since epoch. */
  activeTurnStartedAt?: number;
  queuedTurns: QueuedTurn[];
  pendingPermissions: PermissionRequest[];
  /** Recent settled turns, newest last, for snapshot-mode reattach. */
  settledTurns: SettledTurn[];
  /** The newest of them, where `settledTurns` was left out. */
  lastSettledTurnId?: string;
}

/**
 * One mode of a host's colour theme: the desktop app's palette vocabulary
 * (Omarchy's colors.toml). Colours are `#rrggbb`.
 */
export interface ThemePaletteInfo {
  background: string;
  foreground: string;
  accent?: string;
  sidebar?: string;
  muted?: string;
  popover?: string;
  red?: string;
  orange?: string;
  yellow?: string;
  green?: string;
  cyan?: string;
  blue?: string;
  magenta?: string;
}

/** A colour theme the host has: a palette per mode it comes in. */
export interface ThemeInfo {
  id: string;
  name: string;
  light?: ThemePaletteInfo;
  dark?: ThemePaletteInfo;
}

/** A pet the host has, in Codex's format; its sheet comes from `pets.sheet`. */
export interface PetInfo {
  id: string;
  name: string;
  description: string;
  /** 1: nine state rows (1536x1872). 2: those and two rows of look directions (1536x2288). */
  version: 1 | 2;
  /** Changes whenever the sheet does, so a client can keep a copy until then. */
  updatedAt: number;
}

/**
 * How the host looks: its colour themes and the one in use, light or dark,
 * and its pets and the one on its composer. A host with none (`klein serve`)
 * answers with empty lists.
 */
export interface AppearanceInfo {
  themes: ThemeInfo[];
  /** The id of the theme in use; "" when the host has no themes. */
  theme: string;
  mode: "system" | "light" | "dark";
  pets: PetInfo[];
  /** The id of the host's pet; "" for none. */
  pet: string;
}

/** A working directory the server advertises for new sessions. */
export interface ProjectInfo {
  name: string;
  path: string;
  /** The `projectId` its sessions carry, when the host has one. */
  id?: string;
  /** Kept ahead of the others. The list itself is in the host's own order. */
  pinned?: boolean;
}

/**
 * What makes two clones the same repository, wherever they are: the first
 * commits of its history, and its remotes' URLs without scheme, user, port or
 * ".git" (`github.com/owner/repo`), lowercased. Remotes that are paths on the
 * machine itself are left out.
 */
export interface RepoIdentity {
  roots: string[];
  remotes: string[];
}

/** One subdirectory in an fs.list reply. Files are never listed. */
export interface DirectoryEntry {
  name: string;
  /** Absolute path on the server. */
  path: string;
  /** Contains a `.git` entry. */
  repo?: boolean;
}

export interface DirectoryListing {
  /**
   * The directory listed, absolute with symlinks resolved. Null for the top of
   * a restricted server, whose entries are its project roots.
   */
  path: string | null;
  /**
   * Where "up" leads. Null at the top: the filesystem root, or (on a restricted
   * server) a project root, whose "up" is the project list (`path` omitted).
   */
  parent: string | null;
  /** True when the server only lets sessions run inside its projects. */
  restricted: boolean;
  /** On a restricted server, the project root that contains `path`. */
  root?: string;
  /** The server user's home directory; absent on restricted servers. */
  home?: string;
  /** Subdirectories, sorted by name; hidden ones (dot-prefixed) included. */
  entries: DirectoryEntry[];
  /** The directory had more subdirectories than the server returns. */
  truncated?: boolean;
}

export interface SessionInfo {
  sessionId: string;
  provider: ProviderId;
  nativeSessionId?: string;
  status: "live" | "ended";
  /** A saved conversation that an embedding app can reopen after its agent ends. */
  resumable?: boolean;
  /** ms since epoch. */
  createdAt: number;
  cwd?: string;
  /** Stable project identifier (from desktop workspace or normalized root path), for grouping threads by project. */
  projectId?: string;
  /** Human-readable project name, for grouping threads by project (even across worktrees). */
  projectName?: string;
  model?: string;
  permissionMode?: PermissionMode;
  lastSeq: number;
  /** First prompt issued through this server, one line, for thread lists. */
  title?: string;
  /** True while a turn runs or waits in the queue. */
  busy?: boolean;
  /** Permission requests waiting on an answer. */
  pendingPermissions?: number;
  /** When the session last emitted an event or accepted a prompt, ms since epoch. */
  updatedAt?: number;
  /** Kept at the top of thread lists. */
  pinned?: boolean;
  /** Put away: its agent is stopped and lists fold it into an archive. */
  archived?: boolean;
  /** A subthread: the session whose agent started this one to work for it. */
  startedBy?: string;
}

export interface WorkflowSnapshot {
  workflowId: string;
  name: string;
  goal: string;
  status: "running" | "completed" | "failed" | "canceled";
  /** ms since epoch. */
  startedAt: number;
  /** Last event seq at snapshot time. */
  seq: number;
  /** Present once the run settled without throwing. */
  result?: WorkflowResult;
  /** Present when the run threw (validation aside — that fails workflow.run itself). */
  error?: string;
}

// ---- MCP host ---------------------------------------------------------------

/** An API key for the server's MCP endpoint. The secret itself is never stored or listed. */
export interface McpKeyInfo {
  id: string;
  name: string;
  /** First characters of the secret, to tell keys apart. */
  prefix: string;
  /**
   * Highest permission mode a session started or driven with this key may use
   * (read-only < ask < accept-edits < full-auto).
   */
  maxMode: PermissionMode;
  /** ms since epoch. */
  createdAt: number;
  /** ms since epoch; updated at most once a minute. */
  lastUsedAt?: number;
}

export interface McpStatus {
  /** MCP clients are served; when false the endpoint answers 404. */
  enabled: boolean;
  /** The endpoint as this server binds it: http(s)://host:port/mcp. */
  url: string;
  /**
   * Where MCP clients should reach the endpoint instead, e.g. a reverse proxy
   * with a trusted certificate. Informational: the server only records it.
   */
  publicUrl?: string;
  /** SHA-256 of the server's own certificate, when it speaks TLS. */
  certFingerprint?: string;
  keys: McpKeyInfo[];
}

// ---- remote server settings -------------------------------------------------

/** Desktop Klein settings exposed to paired clients for remote control. */
export interface DesktopRemoteSettings {
  theme: "system" | "light" | "dark";
  colorTheme: string;
  tabLayout: "tabs" | "sidebar";
  petId: string;
  defaultMode: PermissionMode;
  defaultEffort: ReasoningEffort | null;
  notifications: boolean;
  notificationStyle?: "island" | "system";
  composerVimMode: boolean;
  checkpoints: boolean;
  worktreeByDefault: boolean;
  generatedTitles: boolean;
  computerEnabled: boolean;
}

/**
 * Runtime settings of a Klein server (standalone `klein serve` or desktop app).
 * Changes applied via `settings.update` take effect immediately and persist.
 */
export interface ServerSettings {
  /** Whether the host is a headless `klein serve` instance or the Klein desktop app. */
  kind: "server" | "desktop";
  /** Allowed permission modes for remote clients; null means all four are allowed. */
  permissionModes: PermissionMode[] | null;
  /** Close idle sessions after this many ms (0 disables). Standalone server only. */
  idleSessionTimeoutMs?: number;
  /** Keep closed session history for this many ms. Standalone server only. */
  retainClosedMs?: number;
  /** Maximum upload / attachment size in bytes. Standalone server only. */
  maxUploadBytes?: number;
  /** Allowed HTTPS hosts for MCP URL attachments (empty = disabled). Standalone server only. */
  attachAllowHosts?: string[];
  /** Present when the remote host is the Klein desktop app. */
  desktop?: DesktopRemoteSettings;
}

export interface ServerSettingsPatch {
  /** Non-empty subset of allowed modes, or null to allow all four. */
  permissionModes?: PermissionMode[] | null;
  idleSessionTimeoutMs?: number;
  retainClosedMs?: number;
  maxUploadBytes?: number;
  attachAllowHosts?: string[];
  desktop?: Partial<DesktopRemoteSettings>;
}

/** A desktop's saved conversation. */
export interface SessionHistory {
  /** Attach after this point for output not yet represented in the history. */
  seq: number;
  messages: Array<{ role: "user" | "assistant"; text: string; turnId?: string }>;
  /** Optional desktop display rows. Older clients can use messages alone. */
  timeline?: { items: unknown[]; userOffset: number };
}

/**
 * A list put together from one the client has, from front to back: `keep`
 * takes so many rows of that list from an index on, `add` is rows it lacks.
 */
export type ListChanges<T> = Array<{ keep: [from: number, count: number] } | { add: T[] }>;

// ---- operations -------------------------------------------------------------

/**
 * Session options as they travel over the wire: everything in core's
 * SessionOptions except the permission callback (functions don't serialize;
 * permission requests flow to clients as events instead).
 *
 * Servers honor only the pure-data subset — cwd, additionalDirectories,
 * model, reasoningEffort, permissionMode, systemPrompt. Anything that would spawn processes or change
 * their environment (binaryPath, env, mcpServers, providerOptions) is ignored,
 * as are unknown keys. The type stays wide for backward compatibility.
 */
export type WireSessionOptions = Omit<SessionOptions, "onPermissionRequest">;

/**
 * One account of a provider on the server's machine: enough to choose it by.
 * Its sign-in, environment and login command never leave that machine.
 */
export interface WireAccount {
  /** "default" for the CLI's own sign-in. */
  id: string;
  /** Its label, else the address it is signed in with. */
  name: string;
  signedIn?: boolean;
  /** Its usage limit is reached: when the server tries it again, in ms. */
  limitedUntil?: number;
  /** Sessions start on this one unless they are given another. */
  preferred?: true;
}

export interface WireAccounts {
  accounts: WireAccount[];
  /** What happens there once an account is used up. */
  switching: AccountSwitching;
}

/**
 * Initial prompt carried inside `session.create` or `session.resume` when the
 * server advertises `"create-with-prompt"`, eliminating a full network RTT
 * between session creation and first-turn dispatch.
 */
export interface InitialPrompt {
  turnId: string;
  input: UserInput;
  /** Servers honor only model, reasoningEffort and fastMode. */
  options?: TurnOptions;
}

interface PromptParams {
  sessionId: string;
  turnId: string;
  input: UserInput;
  /** Servers honor only model, reasoningEffort and fastMode. */
  options?: TurnOptions;
}

/** Params and result of every operation. Requests carry `params`, replies `result`. */
export interface Ops extends PairedComputerOps, MachineOps, RemoteOps {
  ping: { params: Record<string, never>; result: Record<string, never> };
  /**
   * Activate optional wire extensions advertised in {@link HelloFrame.capabilities}
   * for this socket. Only send when the server advertised `capabilities`.
   */
  "client.hello": {
    params: {
      capabilities: WireCapability[];
      /**
       * Coalescing window in ms for streaming deltas (default 16, clamped to 0..250).
       * Urgent/lifecycle events always flush immediately regardless of this value.
       */
      batchWindowMs?: number;
    };
    result: {
      /** Capabilities actually activated on this connection (intersection). */
      capabilities: WireCapability[];
    };
  };
  detect: {
    params: { providers?: ProviderId[]; force?: boolean };
    result: { statuses: ProviderStatus[] };
  };
  "session.create": {
    params: { provider: ProviderId; options?: WireSessionOptions; initialPrompt?: InitialPrompt };
    result: Snapshot;
  };
  "session.resume": {
    params: {
      provider: ProviderId;
      nativeSessionId: string;
      options?: WireSessionOptions;
      initialPrompt?: InitialPrompt;
    };
    result: Snapshot;
  };
  /**
   * Speculatively pre-warm a standby session or multiplexed provider daemon
   * before the user presses Enter, when the server advertises `"warm-session"`.
   */
  "session.warm": {
    params: {
      provider: ProviderId;
      cwd: string;
      permissionMode?: PermissionMode;
      model?: string;
      reasoningEffort?: ReasoningEffort;
    };
    result: { warmed: boolean };
  };
  /** Read a desktop's persisted conversation without starting or subscribing to its agent. */
  "session.history": {
    /**
     * `ifNoneMatch`, with the `history-changes` capability: the etag of the history the client has, or "" for none.
     * Then the answer has an etag too. With `changes`, `messages` is empty and there is no `timeline`.
     */
    params: { sessionId: string; ifNoneMatch?: string };
    result: SessionHistory & {
      etag?: string;
      changes?: {
        /** The etag of the history these are changes to. */
        base: string;
        messages: ListChanges<SessionHistory["messages"][number]>;
        timeline?: { items: ListChanges<unknown>; userOffset: number };
      };
    };
  };
  "session.attach": {
    params: {
      sessionId: string;
      afterSeq?: number;
      /** The {@link Snapshot.epoch} `afterSeq` belongs to: in another one it means nothing, and the snapshot is sent. */
      epoch?: string;
      /**
       * Optional permission mode to apply as part of attach, eliminating a
       * follow-up `setPermissionMode` RTT on reconnect/reopen.
       */
      permissionMode?: PermissionMode;
      /**
       * Client already holds the session snapshot from an earlier attach: when
       * `replay === "cursor"`, the server omits `settledTurns` (returning `[]`)
       * and heavy `taskState` arrays so reconnects don't resend megabytes.
       */
      cursorOnly?: boolean;
      /**
       * Optional cap on recent `settledTurns` included in a full snapshot
       * (newest N kept; 0 omits all). Absent means all.
       */
      maxSettledTurns?: number;
    };
    result: {
      snapshot: Snapshot;
      replay: "cursor" | "snapshot";
      /** True when `snapshot.settledTurns` was omitted or capped via `cursorOnly` / `maxSettledTurns`. */
      snapshotTrimmed?: boolean;
    };
  };
  "session.detach": {
    params: { sessionId: string };
    result: Record<string, never>;
  };
  "session.list": {
    /** `stopped`: also the sessions whose agent stopped (idle, a restart) that session.attach can bring back. */
    params: { stopped?: boolean; ifNoneMatch?: string };
    /** With `changes`, which are to the list `ifNoneMatch` names, `sessions` is empty. Only under `"session-list-changes"`. */
    result: { sessions: SessionInfo[]; etag?: string; notModified?: boolean; changes?: SessionListChanges };
  };
  "session.close": {
    params: { sessionId: string };
    result: Record<string, never>;
  };
  /**
   * Rename, pin or archive a thread (each field only when the server offers
   * that thread action). Archiving stops its agent; unarchiving doesn't start it.
   */
  "session.update": {
    params: { sessionId: string; title?: string; pinned?: boolean; archived?: boolean };
    result: { session: SessionInfo };
  };
  /** Delete a thread for good: its agent, transcript and what was kept for it. */
  "session.delete": {
    params: { sessionId: string };
    result: Record<string, never>;
  };
  /** A new thread that carries on from this one's whole conversation; attach to it to use it. */
  "session.fork": {
    params: { sessionId: string };
    result: { session: SessionInfo };
  };
  /** Switch an idle thread and send its next prompt together, only when advertised.
   * A separate op keeps older servers from sending the prompt to the old provider. */
  "session.handoff": {
    params: PromptParams & { from: ProviderId; provider: ProviderId; model?: string };
    result: Ops["prompt"]["result"];
  };
  prompt: {
    /** Reject a stale prompt when another client switched this thread in the meantime. */
    params: PromptParams & { expectedProvider?: ProviderId };
    result: { turnId: string; deduped?: boolean };
  };
  cancelQueued: {
    params: { sessionId: string; turnId: string };
    result: { canceled: boolean };
  };
  /** Keep a queued prompt from starting, until released or the client detaches; see AgentSession.holdQueued. */
  holdQueued: {
    params: { sessionId: string; turnId: string; held: boolean };
    result: { queued: boolean };
  };
  /** Give a queued prompt other input at its place; see AgentSession.replaceQueued. */
  replaceQueued: {
    params: { sessionId: string; turnId: string; input: UserInput };
    result: { replaced: boolean };
  };
  /** Send a queued prompt into the running turn now; see AgentSession.steer. */
  steer: {
    params: { sessionId: string; turnId: string } & SteerOptions;
    result: { steered: boolean };
  };
  interrupt: {
    /** `holdQueue` leaves queued turns waiting; servers from before it start the next one. */
    params: { sessionId: string; holdQueue?: boolean };
    result: Record<string, never>;
  };
  respond: {
    params: { sessionId: string; requestId: string; response: PermissionResponse };
    result: Record<string, never>;
  };
  /** Run this session on another of the provider's accounts from its next turn on; see AgentSession.useAccount. */
  "session.setAccount": {
    params: { sessionId: string; account: string };
    result: Record<string, never>;
  };
  /** The provider's accounts on the server's machine that sessions can run on. Starts no agent and uses no quota. */
  "accounts.list": {
    params: { provider: ProviderId };
    result: WireAccounts;
  };
  /** The account the provider's sessions there run on, but for those with one of their own. */
  "accounts.prefer": {
    params: { provider: ProviderId; account: string };
    result: Record<string, never>;
  };
  setModel: {
    params: { sessionId: string; model: string };
    result: Record<string, never>;
  };
  listModels: {
    params: { sessionId: string };
    result: ModelInfo[];
  };
  /**
   * A provider's models without a session of the client's: the server starts
   * a throwaway one, asks it, and closes it. It is never listed or attachable.
   */
  "models.list": {
    params: { provider: ProviderId };
    result: ModelInfo[];
  };
  /** ETag-aware variant of `models.list` returning `{ models, etag, notModified }`. */
  "models.catalog": {
    params: { provider: ProviderId; ifNoneMatch?: string };
    result: { models: ModelInfo[]; etag?: string; notModified?: boolean };
  };
  setPermissionMode: {
    params: { sessionId: string; mode: PermissionMode };
    result: Record<string, never>;
  };
  /** Store a client file on the server machine; the path feeds file/image turn parts. */
  upload: {
    params: { name: string; data: string };
    result: { path: string };
  };
  /** The host's themes and pets, and which it uses (see KleinServerOptions.appearance). */
  "appearance.get": {
    params: { ifNoneMatch?: string };
    result: AppearanceInfo & { etag?: string; notModified?: boolean };
  };
  /** A pet's sprite sheet, PNG or WebP, base64. NOT_FOUND for a pet the host doesn't have. */
  "pets.sheet": {
    params: { id: string; ifNoneMatch?: string };
    result: { data: string; etag?: string; notModified?: boolean };
  };
  /** Working directories the host offers for new sessions (see KleinServerOptions.projects). */
  "projects.list": {
    params: { ifNoneMatch?: string };
    result: { projects: ProjectInfo[]; etag?: string; notModified?: boolean };
  };
  /**
   * Subdirectories of `path` (default: home, or the project roots on a
   * restricted server). Restricted servers refuse paths outside their projects.
   */
  "fs.list": {
    params: { path?: string };
    result: DirectoryListing;
  };
  /** Create one directory, `name`, inside `parent`; same restrictions as fs.list. */
  "fs.mkdir": {
    params: { parent: string; name: string };
    result: { path: string };
  };
  /**
   * Each folder's git identity, in order: null for one that isn't in a
   * repository, or that the server won't show (outside a restricted server's
   * projects). At most 200 paths.
   */
  "fs.repo": {
    params: { paths: string[] };
    result: { repos: Array<RepoIdentity | null> };
  };
  "workflow.run": {
    /** workflowId is client-generated; a re-sent run with a known id dedupes. */
    params: {
      workflowId: string;
      definition: WorkflowDefinition;
      options?: { autoProviders?: ProviderId[]; background?: boolean };
    };
    result: WorkflowSnapshot;
  };
  "workflow.attach": {
    params: { workflowId: string; afterSeq?: number };
    result: { snapshot: WorkflowSnapshot; replay: "cursor" | "snapshot" };
  };
  "workflow.detach": {
    params: { workflowId: string };
    result: Record<string, never>;
  };
  "workflow.cancel": {
    params: { workflowId: string };
    result: Record<string, never>;
  };
  "workflow.list": {
    params: Record<string, never>;
    result: { workflows: WorkflowSnapshot[] };
  };
  /** The MCP host's settings and keys. NOT_FOUND on servers started without one. */
  "mcp.status": {
    params: Record<string, never>;
    result: McpStatus;
  };
  /** Turn the MCP endpoint on or off, or set (null clears) its public URL. */
  "mcp.configure": {
    params: { enabled?: boolean; publicUrl?: string | null };
    result: McpStatus;
  };
  /** Mint an API key. `secret` is returned once and cannot be recovered. */
  "mcp.keys.create": {
    params: { name: string; maxMode?: PermissionMode };
    result: { key: McpKeyInfo; secret: string; status: McpStatus };
  };
  /** Revoke a key; requests carrying it fail from now on. */
  "mcp.keys.revoke": {
    params: { keyId: string };
    result: McpStatus;
  };
  /** Read the remote server's current settings. */
  "settings.get": {
    params: { ifNoneMatch?: string };
    result: ServerSettings & { etag?: string; notModified?: boolean };
  };
  /** Update the remote server's settings live (and persist them when supported). */
  "settings.update": {
    params: ServerSettingsPatch;
    result: ServerSettings;
  };
}

export type OpName = keyof Ops;
export type OpParams<O extends OpName> = Ops[O]["params"];
export type OpResult<O extends OpName> = Ops[O]["result"];

export {
  decodePairCode,
  encodePairCode,
  formatPairCode,
  isLoopbackHost,
  isTailscaleHost,
  isTailscaleIp,
  isTailscaleIpv4,
  PAIR_SECRET_MAX_CUSTOM,
  PAIR_SECRET_MAX_DEFAULT,
} from "./pair-code.js";
export type { DecodedPairCode } from "./pair-code.js";
