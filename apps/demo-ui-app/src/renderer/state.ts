import type { AgentEvent, ModelInfo, PermissionMode, ProviderId } from "@klein-kit/core";
import type { ChatSummary, PersistedTab, Project, TranscriptMessage } from "../shared/ipc.js";
import { applyEvent, nextId, type TimelineItem } from "./timeline.js";

export const PROVIDER_LABELS: Record<ProviderId, string> = {
  codex: "Codex",
  claude: "Claude Code",
  opencode: "OpenCode",
  cursor: "Cursor",
  pi: "Pi",
};

// Vendor words are carried by the brand mark rendered beside the name, so
// repeating them in the label just costs width. "gemini" and "gpt" stay —
// there they name the model family, not only who made it.
const VENDOR_PREFIXES = new Set(["anthropic", "claude", "openai", "google"]);

function modelWord(word: string): string {
  if (/^o\d/.test(word)) return word; // OpenAI writes its reasoning line lowercase.
  if (word === "gpt") return "GPT";
  if (/^\d/.test(word)) return word;
  return word[0]!.toUpperCase() + word.slice(1);
}

/**
 * Model ids arrive in whatever shape the provider uses — namespaced, hyphenated,
 * sometimes date-stamped. Render them the way a person would write them:
 * `anthropic/claude-sonnet-4-5-20250929` → `Sonnet 4.5`, `gpt-5.6-sol` → `GPT-5.6 Sol`.
 */
export function formatModelName(id: string): string {
  const bare = id
    .slice(id.lastIndexOf("/") + 1)
    .replace(/[-_@](\d{8}|latest|preview)$/i, "");
  const parts = bare.split(/[-_]/).filter(Boolean);
  // Keep the vendor word when a bare version number would be left leading it
  // ("claude-3-5-haiku" reads as "Claude 3.5 Haiku", not "3.5 Haiku").
  if (
    parts.length > 1 &&
    VENDOR_PREFIXES.has(parts[0]!.toLowerCase()) &&
    !/^\d/.test(parts[1]!)
  ) {
    parts.shift();
  }

  const words: string[] = [];
  for (const part of parts) {
    const previous = words[words.length - 1];
    if (previous !== undefined && /^\d/.test(part)) {
      // "4-5" is one version number; "gpt 5" is written "GPT-5".
      if (/^\d+(\.\d+)*$/.test(previous)) {
        words[words.length - 1] = `${previous}.${part}`;
        continue;
      }
      if (previous === "GPT") {
        words[words.length - 1] = `${previous}-${part}`;
        continue;
      }
    }
    words.push(modelWord(part));
  }
  return words.join(" ") || id;
}

/** Subsequence match, scored so tighter and earlier matches float up. 0 = no match. */
export function matchScore(query: string, text: string): number {
  if (!query) return 1;
  const haystack = text.toLowerCase();
  let index = -1;
  let gaps = 0;
  for (const char of query.toLowerCase()) {
    const next = haystack.indexOf(char, index + 1);
    if (next === -1) return 0;
    if (index >= 0) gaps += next - index - 1;
    index = next;
  }
  return 1000 - gaps - index;
}

/**
 * `draft` — a new-tab page, no chat yet. `cold` — a restored tab whose chat
 * is not running; activating it resumes the session. `live` — running.
 */
export type TabStatus = "draft" | "cold" | "starting" | "live" | "error";

export interface Tab {
  id: string;
  projectId: string;
  connectionId: string;
  chatId?: string;
  provider?: ProviderId;
  sessionId?: string;
  title: string;
  status: TabStatus;
  error?: string;
  items: TimelineItem[];
  running: boolean;
  ended: boolean;
  /** A background tab finished a turn; cleared when it is activated. */
  unread: boolean;
  mode: PermissionMode;
  model: string | null;
  modelChangeSupported: boolean;
  /** `null` while discovery is running; the custom model field remains available. */
  models: ModelInfo[] | null;
  modelDiscoveryError?: string;
}

let tabCounter = 0;

export function newTabId(): string {
  tabCounter += 1;
  return `tab-${tabCounter}-${Math.random().toString(36).slice(2, 8)}`;
}

export function draftTab(projectId: string, connectionId: string): Tab {
  return {
    id: newTabId(),
    projectId,
    connectionId,
    title: "New chat",
    status: "draft",
    items: [],
    running: false,
    ended: false,
    unread: false,
    mode: "ask",
    model: null,
    modelChangeSupported: false,
    models: [],
  };
}

export function coldTab(persisted: PersistedTab, chat: ChatSummary | undefined): Tab {
  const provider = chat?.provider ?? persisted.provider;
  return {
    id: persisted.id,
    projectId: persisted.projectId,
    connectionId: chat?.connectionId ?? persisted.connectionId,
    ...(chat !== undefined ? { chatId: chat.id } : {}),
    ...(provider !== undefined ? { provider } : {}),
    title: chat?.title ?? "New chat",
    status: chat ? "cold" : "draft",
    items: [],
    running: false,
    ended: false,
    unread: false,
    mode: "ask",
    model: chat?.model ?? null,
    modelChangeSupported: false,
    models: [],
  };
}

export interface TabGroup {
  projectId: string;
  tabs: Tab[];
  /** Index of the group's first tab in the flat list, for reorder math. */
  offset: number;
}

/** Contiguous runs of same-project tabs, the way Chrome renders tab groups. */
export function groupTabs(tabs: Tab[]): TabGroup[] {
  const groups: TabGroup[] = [];
  tabs.forEach((tab, index) => {
    const last = groups[groups.length - 1];
    if (last && last.projectId === tab.projectId) last.tabs.push(tab);
    else groups.push({ projectId: tab.projectId, tabs: [tab], offset: index });
  });
  return groups;
}

/** Insert next to the project's existing tabs so every group stays contiguous. */
export function insertTab(tabs: Tab[], tab: Tab, after?: string): Tab[] {
  const next = [...tabs];
  const anchor = after !== undefined ? next.findIndex((entry) => entry.id === after) : -1;
  if (anchor >= 0 && next[anchor]?.projectId === tab.projectId) {
    next.splice(anchor + 1, 0, tab);
    return next;
  }
  let lastOfProject = -1;
  next.forEach((entry, index) => {
    if (entry.projectId === tab.projectId) lastOfProject = index;
  });
  if (lastOfProject >= 0) next.splice(lastOfProject + 1, 0, tab);
  else next.push(tab);
  return next;
}

/** Move a tab inside its own group; `to` is an index within that group. */
export function reorderWithinGroup(tabs: Tab[], tabId: string, to: number): Tab[] {
  const from = tabs.findIndex((tab) => tab.id === tabId);
  if (from < 0) return tabs;
  const group = groupTabs(tabs).find((entry) => entry.tabs.some((tab) => tab.id === tabId));
  if (!group) return tabs;
  const target = group.offset + Math.max(0, Math.min(group.tabs.length - 1, to));
  if (target === from) return tabs;
  const next = [...tabs];
  const [moved] = next.splice(from, 1);
  if (moved) next.splice(target, 0, moved);
  return next;
}

export function toPersisted(tabs: Tab[]): PersistedTab[] {
  return tabs.map((tab) => ({
    id: tab.id,
    projectId: tab.projectId,
    connectionId: tab.connectionId,
    ...(tab.chatId !== undefined ? { chatId: tab.chatId } : {}),
    ...(tab.provider !== undefined ? { provider: tab.provider } : {}),
  }));
}

/** Fold one session event into a tab: timeline items plus run/model state. */
export function applyToTab(tab: Tab, event: AgentEvent, active: boolean): Tab {
  const next: Tab = { ...tab, items: applyEvent(tab.items, event) };
  switch (event.type) {
    case "session.started":
    case "model.changed":
      if (event.model !== undefined) next.model = event.model;
      break;
    case "turn.started":
      next.running = true;
      break;
    case "turn.completed":
    case "turn.failed":
      next.running = false;
      if (!active) next.unread = true;
      break;
    case "session.error":
      next.running = false;
      break;
    case "session.ended":
      next.running = false;
      next.ended = true;
      break;
    default:
      break;
  }
  return next;
}

/** Same rule the main-process store uses, so tab and history titles agree. */
export function titleFrom(text: string): string {
  return text.length > 64 ? `${text.slice(0, 64)}…` : text;
}

export function seedTimeline(transcript: TranscriptMessage[]): TimelineItem[] {
  return transcript.map((message) =>
    message.role === "user"
      ? { kind: "user", id: nextId(), text: message.text }
      : { kind: "assistant", id: nextId(), text: message.text, streaming: false },
  );
}

export function shortenPath(path: string, homeDir: string): string {
  return homeDir && path.startsWith(homeDir) ? `~${path.slice(homeDir.length)}` : path;
}

export function relativeTime(timestamp: number): string {
  const seconds = Math.round((Date.now() - timestamp) / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return days < 30 ? `${days}d ago` : `${Math.round(days / 30)}mo ago`;
}

export function projectOf(projects: Project[], id: string): Project | undefined {
  return projects.find((project) => project.id === id);
}
