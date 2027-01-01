import type { ProviderCapabilities, ProviderId, Support } from "./provider.js";
import type { PermissionMode, PermissionRequest } from "./permissions.js";
import type { TurnResult, Usage } from "./session.js";

/** Fields shared by every normalized event. */
export interface EventBase {
  provider: ProviderId;
  /** klein-kit session id (stable within a process; see `nativeSessionId` for resume). */
  sessionId: string;
  /** Turn the event belongs to, when it happened inside a turn. */
  turnId?: string;
  /** When the SDK observed the event (ms since epoch). */
  timestamp: number;
  /**
   * The untouched native payload this event was derived from.
   * Protocol fidelity contract: adapters must always populate this.
   */
  raw?: unknown;
  /**
   * Set when the event happened inside a subagent rather than the session's
   * own agent; holds the `SubagentInfo.id` of the closest enclosing subagent.
   */
  subagentId?: string;
}

export type ChecklistItemStatus = "pending" | "in_progress" | "completed";

export interface ChecklistItem {
  /** Stable id when the provider supplies one; absent for plan-style lists. */
  id?: string;
  text: string;
  status: ChecklistItemStatus;
}

/**
 * Which native mechanism produced a checklist. Providers ship exactly one of
 * these — Codex a plan, OpenCode a todo list, Claude either — so klein-kit
 * normalizes them to one event and records the origin here.
 */
export type ChecklistSource = "plan" | "todo";

/** Broad classification of a tool invocation; `name` keeps the native name. */
export type ToolKind =
  | "shell"
  | "file_read"
  | "file_edit"
  | "search"
  | "web"
  | "mcp"
  | "task"
  | "other";

export interface ToolInvocation {
  /** Correlates tool.started / tool.output / tool.completed. */
  id: string;
  /** Native tool name (e.g. "Bash", "apply_patch", "webfetch"). */
  name: string;
  kind: ToolKind;
  /** Native input payload, untranslated. */
  input: unknown;
  /** Short human-readable description when the protocol provides one. */
  title?: string;
}

export type FileChangeKind = "create" | "modify" | "delete" | "rename";

export interface FileChange {
  path: string;
  kind: FileChangeKind;
  /** Unified diff when the protocol provides one. */
  diff?: string;
  /** For renames. */
  fromPath?: string;
}

export interface SubagentInfo {
  id: string;
  /** Agent/subagent name when named (e.g. a Claude agent definition). */
  name?: string;
  /** The task the subagent was given. */
  task?: string;
  /** True when the provider ran the subagent natively, false when klein-kit emulated it. */
  native: boolean;
  /** Runs in the background: it can outlive the turn that started it, and reports back later. */
  background?: boolean;
  /**
   * What runs, when it isn't an agent: a background shell command, or a
   * workflow script. Unset for an agent.
   */
  kind?: "shell" | "workflow";
  /** The model it runs on, when the provider says. */
  model?: string;
  /** Set when `kind` is "workflow": what sort of run it is. Its agents are subagents scoped to it. */
  workflow?: WorkflowInfo;
  /** For an agent of a workflow with phases: which one it belongs to, as an index into `WorkflowInfo.phases`. */
  phase?: number;
}

/**
 * Several agents a provider runs as one piece of work. Every provider's own
 * form of it arrives the same way: a subagent of kind "workflow", whose agents
 * are subagents started with its id as their `subagentId`.
 */
export interface WorkflowInfo {
  /** A Claude Code workflow script, an Antigravity swarm, or the agents Codex delegates to at Ultra effort. */
  type: "workflow" | "swarm" | "ultra";
  /** The phases it declared, in order. Absent where the provider has none (swarms and Ultra). */
  phases?: WorkflowPhase[];
}

export interface WorkflowPhase {
  title: string;
  detail?: string;
}

/**
 * Where a subagent that hasn't finished is: not started yet, at work, or
 * asleep until another agent calls on it.
 */
export type SubagentState = "queued" | "running" | "waiting";

export interface ErrorInfo {
  message: string;
  /** Stable machine-readable code when one exists. */
  code?: string;
}

/** The added provider account a session ran on; absent for the agent's own sign-in. */
export interface McpAccount {
  id: string;
  name: string;
}

/** Why one of the session's own MCP servers isn't connected. */
export interface McpServerProblem {
  /** Its name in `SessionOptions.mcpServers`. */
  server: string;
  problem: "sign-in" | "failed";
  account?: McpAccount;
}

/** One provider rate-limit window, normalized. Values are as reported. */
export interface RateLimit {
  /** Window identity (e.g. "primary", "secondary"). */
  name: string;
  usedPercent?: number;
  windowMinutes?: number;
  /** When the window resets, in the provider's own clock/units. */
  resetsAt?: number;
}

/**
 * The normalized event stream. Every variant carries `raw` with the native
 * payload; nothing the backend says is dropped — anything that doesn't map
 * onto a variant below is surfaced as `{ type: "unknown" }`.
 */
export type AgentEvent =
  | (EventBase & {
      type: "session.started";
      nativeSessionId?: string;
      model?: string;
      mode?: PermissionMode;
      /** Set when the agent turned out to take a steered prompt another way than its capabilities said. */
      steering?: Support;
    })
  | (EventBase & { type: "session.ended"; reason: "closed" | "exit" | "error" })
  | (EventBase & { type: "session.error"; error: ErrorInfo })
  | (EventBase & { type: "turn.started" })
  /**
   * The turn waits in the queue. Repeated for a turn already there when a Stop
   * leaves it waiting (`held`), when it is no longer held, and when the agent
   * had it for the running turn and let go of it unread (`returned`).
   */
  | (EventBase & { type: "turn.queued"; position: number; held?: true; returned?: true })
  | (EventBase & { type: "turn.completed"; result: TurnResult })
  | (EventBase & { type: "turn.failed"; error: ErrorInfo })
  /**
   * A queued prompt went into the running turn rather than waiting for it to
   * end (see AgentSession.steer). `turnId` is the steered prompt's own id;
   * `intoTurnId` is the turn that took it, which goes on to answer it.
   */
  | (EventBase & { type: "turn.steered"; intoTurnId: string })
  | (EventBase & { type: "message.delta"; text: string })
  | (EventBase & { type: "message.completed"; text: string })
  | (EventBase & { type: "reasoning.started" })
  | (EventBase & { type: "reasoning.delta"; text: string })
  | (EventBase & { type: "reasoning.completed"; text?: string })
  /** Cumulative diff of the turn's working-tree changes so far. */
  | (EventBase & { type: "turn.diff"; diff: string })
  /** Current rate-limit state; sparse provider pushes arrive pre-merged. */
  | (EventBase & { type: "limits.updated"; limits: RateLimit[] })
  /** The task checklist, in full — providers resend the whole list, never a delta. */
  | (EventBase & {
      type: "checklist.updated";
      items: ChecklistItem[];
      source: ChecklistSource;
    })
  | (EventBase & { type: "tool.started"; tool: ToolInvocation })
  | (EventBase & { type: "tool.output"; toolId: string; chunk: string })
  | (EventBase & {
      type: "tool.completed";
      toolId: string;
      outcome: "success" | "error" | "canceled";
      /** Native result payload, untranslated. */
      result?: unknown;
    })
  | (EventBase & { type: "file.changed"; changes: FileChange[] })
  | (EventBase & { type: "permission.requested"; request: PermissionRequest })
  | (EventBase & {
      type: "permission.resolved";
      requestId: string;
      /**
       * "canceled": nobody answered; the agent withdrew the request, or its
       * turn or session ended first.
       */
      behavior: "allow" | "deny" | "canceled";
      /** How long an allow applies, as the response asked. */
      scope?: "once" | "session";
      /** What the user answered, for a "question" request. */
      answers?: Record<string, string[]>;
    })
  /** Fold into what is known: an update may carry only the fields that changed. */
  | (EventBase & { type: "usage.updated"; usage: Usage })
  | (EventBase & {
      type: "subagent.started";
      subagent: SubagentInfo;
      /** Unset means running. */
      state?: SubagentState;
    })
  /**
   * Something about a subagent changed. Fold it into what is known: only
   * what changed needs to be there. A `state` on one that had completed means it is
   * at work again.
   */
  | (EventBase & {
      type: "subagent.updated";
      subagent: SubagentInfo;
      state?: SubagentState;
      /** Totals so far, as the provider counts them. */
      usage?: { tokens?: number; toolCalls?: number };
    })
  /** An agent wrote on the board its workflow shares (swarms); scoped to the workflow. */
  | (EventBase & { type: "workflow.message"; author: string; text: string; at: number; brief?: true })
  | (EventBase & {
      type: "subagent.completed";
      subagent: SubagentInfo;
      outcome: "success" | "error" | "canceled";
      /** The subagent's final report, when the protocol delivers one. */
      summary?: string;
    })
  | (EventBase & { type: "mode.changed"; mode: PermissionMode })
  /** The provider's own reasoning level changed (e.g. Pi's thinking level), in its words. */
  | (EventBase & { type: "effort.changed"; effort: string })
  | (EventBase & { type: "model.changed"; model: string })
  | (EventBase & {
      type: "notice";
      level: "info" | "warning" | "error";
      message: string;
      /** A hosted thread switched agents in place. Attached clients keep their cursor. */
      handoff?: {
        from: ProviderId;
        to: ProviderId;
        capabilities: ProviderCapabilities;
        permissionMode?: PermissionMode;
        model?: string;
      };
      /**
       * Notices with the same key are one status that changes (e.g. retry
       * progress): a newer one replaces the last instead of adding a row.
       */
      key?: string;
      /**
       * Set when the notice says that one of the session's `mcpServers` didn't
       * connect. Each session says so once, until the server connects or its
       * problem changes; an app with many sessions can use this to say it once.
       */
      mcp?: McpServerProblem;
      /** Set when the session goes on under another of the user's accounts: say which, and why. */
      accountSwitch?: AccountSwitch;
    })
  /** One of the session's `mcpServers` connected: at its start, or again after a problem. */
  | (EventBase & { type: "mcp.connected"; server: string; account?: McpAccount })
  | (EventBase & { type: "unknown"; nativeType?: string });

/** The session now runs on `to`, because `from` is used up or signed out, or because the user chose it. */
export interface AccountSwitch {
  from: { id: string; name: string };
  to: { id: string; name: string };
  reason: "limit" | "signed-out" | "chosen";
  /** When `from` can be used again, in epoch milliseconds, where the provider says. */
  resetsAt?: number;
}

export type AgentEventType = AgentEvent["type"];

/** Narrow an event union member by its `type`. */
export type AgentEventOf<T extends AgentEventType> = Extract<AgentEvent, { type: T }>;
