import type { ProviderId } from "./provider.js";
import type { PermissionRequest } from "./permissions.js";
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
}

export interface ErrorInfo {
  message: string;
  /** Stable machine-readable code when one exists. */
  code?: string;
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
  | (EventBase & { type: "session.started"; nativeSessionId?: string; model?: string; mode?: string })
  | (EventBase & { type: "session.ended"; reason: "closed" | "exit" | "error" })
  | (EventBase & { type: "session.error"; error: ErrorInfo })
  | (EventBase & { type: "turn.started" })
  | (EventBase & { type: "turn.queued"; position: number })
  | (EventBase & { type: "turn.completed"; result: TurnResult })
  | (EventBase & { type: "turn.failed"; error: ErrorInfo })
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
      behavior: "allow" | "deny";
    })
  | (EventBase & { type: "usage.updated"; usage: Usage })
  | (EventBase & { type: "subagent.started"; subagent: SubagentInfo })
  | (EventBase & {
      type: "subagent.completed";
      subagent: SubagentInfo;
      outcome: "success" | "error" | "canceled";
      /** The subagent's final report, when the protocol delivers one. */
      summary?: string;
    })
  | (EventBase & { type: "mode.changed"; mode: string })
  | (EventBase & { type: "model.changed"; model: string })
  | (EventBase & { type: "notice"; level: "info" | "warning" | "error"; message: string })
  | (EventBase & { type: "unknown"; nativeType?: string });

export type AgentEventType = AgentEvent["type"];

/** Narrow an event union member by its `type`. */
export type AgentEventOf<T extends AgentEventType> = Extract<AgentEvent, { type: T }>;
