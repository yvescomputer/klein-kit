import type { AgentEvent, ChecklistItem, ChecklistItemStatus, FileChange } from "./events.js";
import type { ProviderId } from "./provider.js";

/**
 * The portable task document that makes cross-agent handoffs possible.
 *
 * No backend can import another backend's session, so continuity lives here:
 * sessions keep their TaskState current from native plan/todo/tool/file
 * events, and a handoff injects the rendered document into the next agent.
 */
export interface TaskState {
  /** What the task is trying to achieve. Set by the caller, refined by agents. */
  goal: string;
  status: "pending" | "in_progress" | "blocked" | "completed" | "failed";
  /** The agent's own checklist, replaced wholesale by each update. */
  checklist: ChecklistItem[];
  /** Notable decisions made along the way, newest last. */
  decisions: string[];
  /** Questions a later agent (or the user) still needs to answer. */
  openQuestions: string[];
  filesTouched: FileChange[];
  /** Which agents have worked on this task, in order. */
  history: HandoffRecord[];
}

export interface HandoffRecord {
  provider: ProviderId;
  /** Native session id, so the segment can be resumed in its own backend. */
  nativeSessionId?: string;
  role: string;
  /** Final assistant text of the segment's last turn. */
  summary?: string;
  startedAt: number;
  endedAt?: number;
}

export function createTaskState(goal: string): TaskState {
  return {
    goal,
    status: "pending",
    checklist: [],
    decisions: [],
    openQuestions: [],
    filesTouched: [],
    history: [],
  };
}

/**
 * Fold one session event into the task document. Mutates and returns `state`;
 * sessions call this internally, orchestrators can call it for emulation.
 */
export function applyEventToTaskState(state: TaskState, event: AgentEvent): TaskState {
  switch (event.type) {
    case "turn.started":
      if (state.status === "pending") state.status = "in_progress";
      break;
    case "checklist.updated":
      // A subagent's own checklist never replaces the session's task document;
      // its file changes still fold in below because they hit the same tree.
      if (event.subagentId === undefined) state.checklist = event.items;
      break;
    case "file.changed":
      for (const change of event.changes) upsertFileChange(state.filesTouched, change);
      break;
    case "turn.failed":
    case "session.error":
      state.status = "blocked";
      break;
    default:
      break;
  }
  return state;
}

function upsertFileChange(list: FileChange[], change: FileChange): void {
  const existing = list.find((c) => c.path === change.path);
  if (!existing) {
    list.push({ ...change });
    return;
  }
  // A later delete wins; create followed by modify stays create.
  if (change.kind === "delete") existing.kind = "delete";
  else if (existing.kind !== "create") existing.kind = change.kind;
  if (change.diff) existing.diff = change.diff;
}

/**
 * Render the document as markdown for injection into the next agent's prompt.
 * Deterministic and diff-friendly: same state, same output.
 */
export function renderTaskState(state: TaskState): string {
  const lines: string[] = [`# Task\n${state.goal}`, `\nStatus: ${state.status}`];

  if (state.history.length > 0) {
    lines.push("\n## Work so far");
    for (const h of state.history) {
      const summary = h.summary ? ` — ${h.summary}` : "";
      lines.push(`- ${h.role} (${h.provider})${summary}`);
    }
  }
  if (state.checklist.length > 0) {
    lines.push("\n## Checklist");
    for (const item of state.checklist) lines.push(`- [${marker(item.status)}] ${item.text}`);
  }
  if (state.decisions.length > 0) {
    lines.push("\n## Decisions");
    for (const d of state.decisions) lines.push(`- ${d}`);
  }
  if (state.filesTouched.length > 0) {
    lines.push("\n## Files touched");
    for (const f of state.filesTouched) lines.push(`- ${f.kind}: ${f.path}`);
  }
  if (state.openQuestions.length > 0) {
    lines.push("\n## Open questions");
    for (const q of state.openQuestions) lines.push(`- ${q}`);
  }
  return lines.join("\n");
}

function marker(status: ChecklistItemStatus): string {
  return status === "completed" ? "x" : status === "in_progress" ? "~" : " ";
}
