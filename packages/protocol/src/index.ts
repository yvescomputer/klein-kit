/**
 * klein-remote/1 — the wire protocol between `@klein-kit/server` and
 * `@klein-kit/client`. See docs/design/remote-protocol.md for the contract.
 *
 * Everything here is types plus a handful of constants; there is no runtime
 * behavior. `AgentEvent` and friends travel over the wire exactly as core
 * defines them — the protocol only adds envelopes and sequence numbers.
 */

import type {
  WorkflowDefinition,
  WorkflowEvent,
  WorkflowResult,
} from "@klein-kit/orchestrate";
import type {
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
  SessionOptions,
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

/** WebSocket close code sent when token auth fails. */
export const CLOSE_UNAUTHORIZED = 4401;

/** Core error codes plus transport-level additions. */
export type RemoteErrorCode =
  | KleinErrorCode
  | "NOT_FOUND"
  | "BAD_REQUEST"
  | "UNAUTHORIZED"
  | "CONNECTION_LOST"
  | "INTERNAL";

export interface WireError {
  code: RemoteErrorCode;
  message: string;
  provider?: ProviderId;
  /** Set when code is CAPABILITY_UNSUPPORTED. */
  capability?: string;
}

// ---- frames ---------------------------------------------------------------

/** First frame the server sends on every accepted socket. */
export interface HelloFrame {
  t: "hello";
  protocol: number;
  /** Server package version, informational. */
  version: string;
}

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
  event: AgentEvent;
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

export type ClientFrame = RequestFrame;
export type ServerFrame = HelloFrame | ResponseFrame | EventFrame | WorkflowEventFrame;

// ---- snapshots ------------------------------------------------------------

export type SettledTurn =
  | { turnId: string; input?: UserInput; outcome: "completed"; result: TurnResult }
  | { turnId: string; input?: UserInput; outcome: "failed"; error: ErrorInfo };

/** Full read-model of one hosted session, for attach and gap recovery. */
export interface Snapshot {
  sessionId: string;
  provider: ProviderId;
  capabilities: ProviderCapabilities;
  nativeSessionId?: string;
  /** Latest known model, from session.started / model.changed. */
  model?: string;
  /** False once session.ended was emitted. */
  live: boolean;
  /** Last event seq at snapshot time. */
  seq: number;
  taskState: TaskState;
  usage: Usage;
  /** Turn currently running, if any. Not included in queuedTurns. */
  activeTurnId?: string;
  /** The running turn's input, when it was issued through this server. */
  activeTurnInput?: UserInput;
  queuedTurns: QueuedTurn[];
  pendingPermissions: PermissionRequest[];
  /** Recent settled turns, newest last, for snapshot-mode reattach. */
  settledTurns: SettledTurn[];
}

/** A working directory the server advertises for new sessions. */
export interface ProjectInfo {
  name: string;
  path: string;
}

export interface SessionInfo {
  sessionId: string;
  provider: ProviderId;
  nativeSessionId?: string;
  status: "live" | "ended";
  /** ms since epoch. */
  createdAt: number;
  cwd?: string;
  model?: string;
  lastSeq: number;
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

// ---- operations -------------------------------------------------------------

/**
 * Session options as they travel over the wire: everything in core's
 * SessionOptions except the permission callback (functions don't serialize;
 * permission requests flow to clients as events instead).
 */
export type WireSessionOptions = Omit<SessionOptions, "onPermissionRequest">;

/** Params and result of every operation. Requests carry `params`, replies `result`. */
export interface Ops {
  ping: { params: Record<string, never>; result: Record<string, never> };
  detect: {
    params: { providers?: ProviderId[] };
    result: { statuses: ProviderStatus[] };
  };
  "session.create": {
    params: { provider: ProviderId; options?: WireSessionOptions };
    result: Snapshot;
  };
  "session.resume": {
    params: { provider: ProviderId; nativeSessionId: string; options?: WireSessionOptions };
    result: Snapshot;
  };
  "session.attach": {
    params: { sessionId: string; afterSeq?: number };
    result: { snapshot: Snapshot; replay: "cursor" | "snapshot" };
  };
  "session.detach": {
    params: { sessionId: string };
    result: Record<string, never>;
  };
  "session.list": {
    params: Record<string, never>;
    result: { sessions: SessionInfo[] };
  };
  "session.close": {
    params: { sessionId: string };
    result: Record<string, never>;
  };
  prompt: {
    params: { sessionId: string; turnId: string; input: UserInput; options?: TurnOptions };
    result: { turnId: string; deduped?: boolean };
  };
  cancelQueued: {
    params: { sessionId: string; turnId: string };
    result: { canceled: boolean };
  };
  interrupt: {
    params: { sessionId: string };
    result: Record<string, never>;
  };
  respond: {
    params: { sessionId: string; requestId: string; response: PermissionResponse };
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
  setPermissionMode: {
    params: { sessionId: string; mode: PermissionMode };
    result: Record<string, never>;
  };
  /** Store a client file on the server machine; the path feeds file/image turn parts. */
  upload: {
    params: { name: string; data: string };
    result: { path: string };
  };
  /** Working directories the host offers for new sessions (see KleinServerOptions.projects). */
  "projects.list": {
    params: Record<string, never>;
    result: { projects: ProjectInfo[] };
  };
  "workflow.run": {
    /** workflowId is client-generated; a re-sent run with a known id dedupes. */
    params: {
      workflowId: string;
      definition: WorkflowDefinition;
      options?: { autoProviders?: ProviderId[] };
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
}

export type OpName = keyof Ops;
export type OpParams<O extends OpName> = Ops[O]["params"];
export type OpResult<O extends OpName> = Ops[O]["result"];
