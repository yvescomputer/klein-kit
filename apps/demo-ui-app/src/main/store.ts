import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { safeStorage } from "electron";
import type { ProviderId } from "@klein-kit/core";
import { PROJECT_COLORS } from "../shared/ipc.js";
import type {
  ChatSearchHit,
  ChatSummary,
  Layout,
  Project,
  ProjectColor,
  TranscriptMessage,
} from "../shared/ipc.js";

export interface ChatRecord {
  id: string;
  projectId: string;
  connectionId: string;
  provider: ProviderId;
  nativeSessionId?: string;
  title: string;
  model?: string;
  createdAt: number;
  updatedAt: number;
  transcript: TranscriptMessage[];
}

export interface ServerRecord {
  id: string;
  label: string;
  url: string;
  /** base64 of safeStorage-encrypted bytes, or the raw token when unavailable. */
  token: string;
  encrypted: boolean;
}

export interface WindowBounds {
  width: number;
  height: number;
  x?: number;
  y?: number;
}

interface Persisted {
  version: 2;
  projects: Project[];
  chats: ChatRecord[];
  servers: ServerRecord[];
  layout: Layout;
  window?: WindowBounds;
}

/** Pre-projects shape, migrated on first launch of this version. */
interface LegacyEntry {
  id: string;
  provider: ProviderId;
  cwd: string;
  nativeSessionId?: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  transcript: TranscriptMessage[];
}

const EMPTY: Persisted = {
  version: 2,
  projects: [],
  chats: [],
  servers: [],
  layout: { tabs: [] },
};

/**
 * JSON-file workspace store in Electron's userData dir: projects (tab groups),
 * chats, saved servers, and the tab layout to restore on next launch.
 */
export class WorkspaceStore {
  readonly #file: string;
  readonly #legacyFile: string;
  #data: Persisted;
  #saveTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(userDataDir: string) {
    this.#file = join(userDataDir, "workspace.json");
    this.#legacyFile = join(userDataDir, "sessions.json");
    this.#data = this.#load();
  }

  #load(): Persisted {
    try {
      const parsed = JSON.parse(readFileSync(this.#file, "utf8")) as Persisted;
      return {
        ...EMPTY,
        ...parsed,
        layout: parsed.layout ?? { tabs: [] },
      };
    } catch {
      return this.#migrateLegacy();
    }
  }

  /** Fold the flat pre-projects history into one project per distinct cwd. */
  #migrateLegacy(): Persisted {
    let entries: LegacyEntry[];
    try {
      entries = JSON.parse(readFileSync(this.#legacyFile, "utf8")) as LegacyEntry[];
    } catch {
      return structuredClone(EMPTY);
    }
    const migrated: Persisted = structuredClone(EMPTY);
    const byPath = new Map<string, Project>();
    for (const entry of entries) {
      let project = byPath.get(entry.cwd);
      if (!project) {
        project = makeProject(entry.cwd, byPath.size);
        project.createdAt = entry.createdAt;
        project.lastOpenedAt = entry.updatedAt;
        byPath.set(entry.cwd, project);
        migrated.projects.push(project);
      }
      project.lastOpenedAt = Math.max(project.lastOpenedAt, entry.updatedAt);
      migrated.chats.push({
        id: entry.id,
        projectId: project.id,
        connectionId: "local",
        provider: entry.provider,
        ...(entry.nativeSessionId !== undefined
          ? { nativeSessionId: entry.nativeSessionId }
          : {}),
        title: entry.title,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        transcript: entry.transcript,
      });
    }
    return migrated;
  }

  // ---- projects -------------------------------------------------------------

  projects(): Project[] {
    return [...this.#data.projects].sort((a, b) => b.lastOpenedAt - a.lastOpenedAt);
  }

  project(id: string): Project | undefined {
    return this.#data.projects.find((project) => project.id === id);
  }

  /** Existing project for `path`, or a new one with the next palette color. */
  ensureProject(path: string): Project {
    const existing = this.#data.projects.find((project) => project.path === path);
    if (existing) {
      existing.lastOpenedAt = Date.now();
      this.save();
      return existing;
    }
    const created = makeProject(path, this.#data.projects.length);
    this.#data.projects.push(created);
    this.save();
    return created;
  }

  touchProject(id: string): void {
    const project = this.project(id);
    if (!project) return;
    project.lastOpenedAt = Date.now();
    this.save();
  }

  renameProject(id: string, name: string): void {
    const project = this.project(id);
    if (!project) return;
    project.name = name.trim() || basename(project.path) || project.path;
    this.save();
  }

  recolorProject(id: string, color: ProjectColor): void {
    const project = this.project(id);
    if (!project) return;
    project.color = color;
    this.save();
  }

  /** Drops the project, its chats, and any tabs pointing at them. */
  deleteProject(id: string): void {
    this.#data.projects = this.#data.projects.filter((project) => project.id !== id);
    this.#data.chats = this.#data.chats.filter((chat) => chat.projectId !== id);
    this.#data.layout.tabs = this.#data.layout.tabs.filter((tab) => tab.projectId !== id);
    this.save();
  }

  // ---- chats ----------------------------------------------------------------

  chats(): ChatSummary[] {
    return [...this.#data.chats]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((chat) => ({
        id: chat.id,
        projectId: chat.projectId,
        connectionId: chat.connectionId,
        provider: chat.provider,
        title: chat.title,
        ...(chat.model !== undefined ? { model: chat.model } : {}),
        createdAt: chat.createdAt,
        updatedAt: chat.updatedAt,
        messageCount: chat.transcript.length,
      }));
  }

  chat(id: string): ChatRecord | undefined {
    return this.#data.chats.find((chat) => chat.id === id);
  }

  /**
   * Chats whose transcript contains `query`, newest first — one hit per chat,
   * clipped around its first occurrence. Titles are matched in the renderer,
   * which already has them and can rank them as you type.
   */
  searchChats(query: string, limit = 60): ChatSearchHit[] {
    const needle = query.trim().toLowerCase();
    if (!needle) return [];
    const hits: ChatSearchHit[] = [];
    for (const chat of [...this.#data.chats].sort((a, b) => b.updatedAt - a.updatedAt)) {
      if (hits.length >= limit) break;
      for (const message of chat.transcript) {
        const at = message.text.toLowerCase().indexOf(needle);
        if (at < 0) continue;
        hits.push({
          chatId: chat.id,
          role: message.role,
          snippet: clip(message.text, at, needle.length),
        });
        break;
      }
    }
    return hits;
  }

  createChat(input: {
    projectId: string;
    connectionId: string;
    provider: ProviderId;
  }): ChatRecord {
    const now = Date.now();
    const chat: ChatRecord = {
      id: randomUUID(),
      projectId: input.projectId,
      connectionId: input.connectionId,
      provider: input.provider,
      title: "New chat",
      createdAt: now,
      updatedAt: now,
      transcript: [],
    };
    this.#data.chats.push(chat);
    this.save();
    return chat;
  }

  updateChat(id: string, patch: Partial<Omit<ChatRecord, "id">>): void {
    const chat = this.chat(id);
    if (!chat) return;
    Object.assign(chat, patch);
    this.save();
  }

  appendMessage(id: string, message: TranscriptMessage): void {
    const chat = this.chat(id);
    if (!chat || !message.text.trim()) return;
    if (chat.transcript.length === 0 && message.role === "user") {
      chat.title = message.text.length > 64 ? `${message.text.slice(0, 64)}…` : message.text;
    }
    chat.transcript.push(message);
    chat.updatedAt = Date.now();
    this.save();
  }

  deleteChat(id: string): void {
    this.#data.chats = this.#data.chats.filter((chat) => chat.id !== id);
    this.#data.layout.tabs = this.#data.layout.tabs.filter((tab) => tab.chatId !== id);
    this.save();
  }

  // ---- servers --------------------------------------------------------------

  servers(): ServerRecord[] {
    return [...this.#data.servers];
  }

  addServer(input: { label: string; url: string; token: string }): ServerRecord {
    const record: ServerRecord = {
      id: randomUUID(),
      label: input.label.trim() || input.url,
      url: input.url.trim(),
      ...encodeToken(input.token),
    };
    this.#data.servers.push(record);
    this.save();
    return record;
  }

  removeServer(id: string): void {
    this.#data.servers = this.#data.servers.filter((server) => server.id !== id);
    this.save();
  }

  /** Plaintext token for a saved server, decrypting if this OS supports it. */
  serverToken(record: ServerRecord): string {
    if (!record.encrypted) return record.token;
    try {
      return safeStorage.decryptString(Buffer.from(record.token, "base64"));
    } catch {
      return "";
    }
  }

  // ---- layout / window --------------------------------------------------------

  layout(): Layout {
    return this.#data.layout;
  }

  saveLayout(layout: Layout): void {
    this.#data.layout = layout;
    this.save();
  }

  windowBounds(): WindowBounds | undefined {
    return this.#data.window;
  }

  saveWindowBounds(bounds: WindowBounds): void {
    this.#data.window = bounds;
    this.save();
  }

  /** Coalesces the write bursts that streaming turns produce. */
  save(): void {
    if (this.#saveTimer) return;
    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = undefined;
      this.flush();
    }, 200);
    this.#saveTimer.unref?.();
  }

  flush(): void {
    if (this.#saveTimer) {
      clearTimeout(this.#saveTimer);
      this.#saveTimer = undefined;
    }
    try {
      mkdirSync(dirname(this.#file), { recursive: true });
      writeFileSync(this.#file, JSON.stringify(this.#data, null, 2));
    } catch {
      // A read-only userData dir shouldn't take the app down.
    }
  }
}

/** The match with a little room either side, on one line, ellipsed where cut. */
function clip(text: string, at: number, length: number): string {
  const start = Math.max(0, at - 36);
  const end = Math.min(text.length, at + length + 84);
  const body = text.slice(start, end).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "…" : ""}${body}${end < text.length ? "…" : ""}`;
}

function makeProject(path: string, index: number): Project {
  const now = Date.now();
  return {
    id: randomUUID(),
    path,
    name: basename(path) || path,
    color: PROJECT_COLORS[index % PROJECT_COLORS.length] ?? "blue",
    createdAt: now,
    lastOpenedAt: now,
  };
}

function encodeToken(token: string): { token: string; encrypted: boolean } {
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return { token: safeStorage.encryptString(token).toString("base64"), encrypted: true };
    }
  } catch {
    // Fall through to plaintext on platforms without a keychain.
  }
  return { token, encrypted: false };
}
