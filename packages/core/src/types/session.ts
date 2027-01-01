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

/** A picture, video or page that belongs under a reply. */
export interface ReplyMedia {
  id: string;
  title: string;
  /** `page`: a self-contained HTML document. */
  kind: "image" | "video" | "page";
  /** A web address, or a reference only the host that made it can resolve. */
  source: string;
  caption: string;
  /** An image the agent looked at while it worked, not one it chose to show. */
  seen?: true;
  /** Known for images, so a viewer can leave room before they load. */
  width?: number;
  height?: number;
  bytes?: number;
}

export interface TurnResult {
  turnId: string;
  /** What shows under the reply. It stays with the turn after its tool events are gone. */
  media?: ReplyMedia[];
  /** Final assistant text for the turn. */
  text: string;
  stopReason: StopReason;
  /** What stopped the turn, in words, when it ended on a limit (e.g. the context window filled). */
  stopDetail?: string;
  /** Whether telling the agent to go on can get past that limit (it can't past a full context). */
  stopContinuable?: boolean;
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
  /**
   * Effort for this turn and, where the agent keeps it, the ones after.
   * `null` puts back the session's own default once an effort was set;
   * left out, whatever applies already stays.
   */
  reasoningEffort?: ReasoningEffort | null;
  /** Codex Fast mode. False restores standard speed, omitted keeps the thread's tier. */
  fastMode?: boolean;
  /**
   * Turns a Stop left waiting (see {@link InterruptOptions}) go on waiting
   * after this one: for a prompt that isn't the user's own, such as another
   * agent's message.
   */
  keepQueueHeld?: boolean;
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
  /**
   * The server asks the user about its own tool calls, so the agent runs them
   * without an approval prompt of its own (Claude Code: an allow rule for the
   * server's tools; Codex: approval mode "approve"). Only for servers that
   * enforce their own approvals.
   */
  autoApprove?: boolean;
  /** How long one tool call may take, in seconds: longer when the server waits for the user. */
  toolTimeoutSec?: number;
  /** How long the server may take to start, in seconds (Codex). */
  startupTimeoutSec?: number;
}

export interface SessionOptions {
  /** Working directory the agent operates in. Defaults to process.cwd(). */
  cwd?: string;
  /**
   * More folders the agent may read and edit besides `cwd`, as absolute paths
   * (Claude Code: `--add-dir`; Codex: extra sandbox writable roots). Agents
   * without such a setting are told about them in their system prompt.
   */
  additionalDirectories?: string[];
  /** The provider account to run on, by id (see `providerAccounts()`). Left out, the preferred one. */
  account?: string;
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
  /**
   * Called with the agent's process id as soon as it is spawned, before it
   * can connect anywhere. Adapters that run one local process per session
   * (Claude Code, Codex) call it.
   */
  onSpawn?: (pid: number) => void;
  /** Provider-specific session options, passed through untranslated. */
  providerOptions?: unknown;
  /**
   * Runs as each turn starts, before its prompt reaches the agent — e.g. to
   * snapshot the working tree. Errors are ignored, and the prompt waits for
   * it at most a few seconds (unless `beforeTurnTiming` is `"parallel"`).
   */
  beforeTurn?: (turnId: string) => Promise<void>;
  /**
   * Controls whether `beforeTurn` blocks prompt dispatch (`"before-send"`,
   * default) or runs concurrently with `sendNative()` (`"parallel"`) and is
   * awaited before turn completion / settlement.
   */
  beforeTurnTiming?: "before-send" | "parallel";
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
 *
 * It keeps its events until they are iterated, so iterating late misses
 * nothing. To take only the result of a long turn, use `resultOnly(turn)`.
 */
export interface Turn extends AsyncIterable<AgentEvent>, PromiseLike<TurnResult> {
  readonly turnId: string;
  /**
   * Stop this turn: a running turn is interrupted natively; a still-queued
   * turn is removed from the queue (its result rejects).
   */
  interrupt(): Promise<void>;
}

export interface SteerOptions {
  /**
   * Only into the running turn: where the agent can't take the prompt there,
   * it stays queued and the turn goes on, instead of being stopped for it.
   */
  join?: boolean;
}

/** A turn waiting in the session's queue. */
export interface QueuedTurn {
  turnId: string;
  input: UserInput;
  /** Left waiting by a Stop: it won't start by itself (see {@link InterruptOptions}). */
  held?: true;
}

export interface InterruptOptions {
  /**
   * Leave the queue waiting instead of starting its next turn once this one
   * has stopped. Held turns start again, in order, after the next prompt has
   * run, or when one of them is sent with `steer()`. `turn.queued` events say
   * which turns are held and when they no longer are.
   */
  holdQueue?: boolean;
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
   * prompting a busy session never throws. It goes ahead of turns a Stop left
   * waiting, and they follow it.
   */
  prompt(input: UserInput, options?: TurnOptions): Turn;

  readonly lastInput: UserInput | undefined;

  retry(options?: TurnOptions): Turn;

  /** Turns waiting behind the active one, in start order. */
  readonly queuedTurns: readonly QueuedTurn[];

  /**
   * Remove a queued turn before it starts; its result rejects. Returns false
   * when the turn is not in the queue (already started, finished, or unknown).
   * One already steered to the agent but unread is asked back: true then only
   * means asked, and its `turn.failed` says it came back.
   */
  cancelQueued(turnId: string): boolean;

  /**
   * Keep a queued turn from starting, and the ones behind it, e.g. while its
   * words are being changed; `false` lets it go again. Steering or canceling
   * it lets go too. Returns false when the turn is not in the queue.
   */
  holdQueued(turnId: string, held: boolean): Promise<boolean>;

  /**
   * Give a queued turn other input at its place in the queue, and let go of
   * it if it was held. A `turn.queued` event says so again. Returns false,
   * changing nothing, when the turn is not in the queue.
   */
  replaceQueued(turnId: string, input: UserInput): Promise<boolean>;

  /**
   * Send a queued turn's input now instead of after the running turn. Where
   * the agent takes input mid-turn (capabilities.steering "native") it reads
   * it at its next step: a `turn.steered` event says so, and the steered
   * Turn settles with the result of the turn that took it. An agent that
   * finished before reading it runs it as its own turn, next. Elsewhere the
   * running turn is stopped and this one starts next, unless `join` rules
   * that out. With nothing running, a turn a Stop left waiting starts now and
   * the other held ones follow it. Returns false when the turn is not in the
   * queue, or stays there.
   */
  steer(turnId: string, options?: SteerOptions): Promise<boolean>;
  /** Best-effort context for the current turn only. Never queued, retried or sent as a new prompt. */
  advise?(input: string, turnId: string): Promise<boolean>;

  /** Answer a pending permission request by id (alternative to the callback). */
  respond(requestId: string, response: PermissionResponse): Promise<void>;

  /** Stop the in-flight turn. No-op when idle. The next queued turn then starts, unless `holdQueue` is set. */
  interrupt(options?: InterruptOptions): Promise<void>;

  /** Where supported (see capabilities); otherwise throws CapabilityUnsupportedError. */
  listModels(): Promise<ModelInfo[]>;
  setModel(model: string): Promise<void>;
  setPermissionMode(mode: PermissionMode): Promise<void>;
  /** The account it runs on, or will with its next turn. Undefined where the provider has only one. */
  readonly account?: string | undefined;
  /**
   * Run on this account from the next turn on, with the same history. Absent
   * where the provider had only one account when the session started.
   */
  useAccount?(id: string): Promise<void>;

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
