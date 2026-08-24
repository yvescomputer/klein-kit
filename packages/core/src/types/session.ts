import type { AgentEvent, AgentEventOf, AgentEventType, FileChange } from "./events.js";
import type { PermissionHandler, PermissionMode, PermissionResponse } from "./permissions.js";
import type { ModelInfo, ProviderCapabilities, ProviderId } from "./provider.js";
import type { TaskState } from "./task-state.js";

/** Token/context accounting, normalized. All fields optional — providers report what they report. */
export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  reasoningTokens?: number;
  /** Tokens currently occupying the context window. */
  contextUsed?: number;
  contextWindow?: number;
  costUSD?: number;
}

export type StopReason = "completed" | "interrupted" | "error" | "limit";

export interface TurnResult {
  turnId: string;
  /** Final assistant text for the turn. */
  text: string;
  stopReason: StopReason;
  usage?: Usage;
  filesChanged: FileChange[];
  /** Native result payload, untranslated. */
  raw?: unknown;
}

/** Normalized and provider-native effort levels currently reported by supported agents. */
export type ReasoningEffort =
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | "ultra";

/** Content going into a turn. Strings are shorthand for a single text part. */
export type UserInput = string | UserInputPart[];

export type UserInputPart =
  | { type: "text"; text: string }
  | { type: "file"; path: string }
  | { type: "image"; path: string };

export interface TurnOptions {
  /**
   * Advanced: supply the turn id instead of letting the session generate one.
   * Must be unique for the session's lifetime. Remote transports use this so
   * ids handed out on one machine match events stamped on another, and to
   * make prompt retries idempotent.
   */
  turnId?: string;
  /** Override the session model for this turn, where supported. */
  model?: string;
  reasoningEffort?: ReasoningEffort;
  /** Provider-specific per-turn options, passed through untranslated. */
  providerOptions?: unknown;
}

export interface McpServerConfig {
  name: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** For HTTP/SSE servers. */
  url?: string;
}

export interface SessionOptions {
  /** Working directory the agent operates in. Defaults to process.cwd(). */
  cwd?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  /** Defaults to "ask" when a handler is given, otherwise "accept-edits". */
  permissionMode?: PermissionMode;
  /** Receives every approval request the backend raises. */
  onPermissionRequest?: PermissionHandler;
  /** Appended to the provider's own system prompt where supported. */
  systemPrompt?: string;
  mcpServers?: McpServerConfig[];
  /** Extra environment for the spawned process. */
  env?: Record<string, string>;
  /** Override the binary/entry discovered by detection. */
  binaryPath?: string;
  /** Provider-specific session options, passed through untranslated. */
  providerOptions?: unknown;
}

/**
 * A running or queued turn: iterate it for this turn's events, await it for
 * the result.
 *
 * ```ts
 * const turn = session.prompt("fix the failing test");
 * for await (const event of turn) render(event);
 * const result = await turn;
 * ```
 */
export interface Turn extends AsyncIterable<AgentEvent>, PromiseLike<TurnResult> {
  readonly turnId: string;
  /**
   * Stop this turn: a running turn is interrupted natively; a still-queued
   * turn is removed from the queue (its result rejects).
   */
  interrupt(): Promise<void>;
}

/** A turn waiting in the session's queue. */
export interface QueuedTurn {
  turnId: string;
  input: UserInput;
}

/**
 * A live session with one local coding agent.
 *
 * Iterating the session yields every event for its lifetime (all turns,
 * plus out-of-turn events). Iterating a {@link Turn} yields only that turn's.
 */
export interface AgentSession extends AsyncIterable<AgentEvent> {
  readonly provider: ProviderId;
  /** klein-kit session id (process-local). */
  readonly id: string;
  /** The backend's persistent session/thread id once known; use it to resume later. */
  readonly nativeSessionId: string | undefined;
  readonly capabilities: ProviderCapabilities;
  /** Live task document, maintained from plan/todo/tool/file events. */
  readonly taskState: TaskState;
  /** Latest cumulative usage snapshot. */
  readonly usage: Usage;

  /**
   * Send user input; returns immediately with a streaming {@link Turn}.
   * If a turn is already running, the new turn is queued (a `turn.queued`
   * event fires) and starts automatically when its predecessors settle —
   * prompting a busy session never throws.
   */
  prompt(input: UserInput, options?: TurnOptions): Turn;

  readonly lastInput: UserInput | undefined;

  retry(options?: TurnOptions): Turn;

  /** Turns waiting behind the active one, in start order. */
  readonly queuedTurns: readonly QueuedTurn[];

  /**
   * Remove a queued turn before it starts; its result rejects. Returns false
   * when the turn is not in the queue (already started, finished, or unknown).
   */
  cancelQueued(turnId: string): boolean;

  /** Answer a pending permission request by id (alternative to the callback). */
  respond(requestId: string, response: PermissionResponse): Promise<void>;

  /** Stop the in-flight turn. No-op when idle. */
  interrupt(): Promise<void>;

  /** Where supported (see capabilities); otherwise throws CapabilityUnsupportedError. */
  listModels(): Promise<ModelInfo[]>;
  setModel(model: string): Promise<void>;
  setPermissionMode(mode: PermissionMode): Promise<void>;

  /** Subscribe to one event type; returns an unsubscribe function. */
  on<T extends AgentEventType>(type: T, listener: (event: AgentEventOf<T>) => void): () => void;

  /**
   * The native client underneath (e.g. the JSON-RPC connection, the HTTP
   * client). Typed per adapter; escape hatch for provider-only features.
   */
  raw<T = unknown>(): T;

  /** End the session and release the underlying process/connection. */
  close(): Promise<void>;
}
