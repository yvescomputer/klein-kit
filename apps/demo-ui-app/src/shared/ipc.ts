import type {
  AgentEvent,
  ModelInfo,
  PermissionMode,
  PermissionResponse,
  ProviderId,
  ProviderStatus,
} from "@klein-kit/core";

export interface TranscriptMessage {
  role: "user" | "assistant";
  text: string;
}

/** Tab-group colors. Names map to `--p-*` custom properties in styles.css. */
export const PROJECT_COLORS = [
  "blue",
  "violet",
  "teal",
  "green",
  "amber",
  "rose",
  "slate",
] as const;

export type ProjectColor = (typeof PROJECT_COLORS)[number];

/** A working directory, and the tab group its chats live in. */
export interface Project {
  id: string;
  path: string;
  name: string;
  color: ProjectColor;
  createdAt: number;
  lastOpenedAt: number;
}

/** A stored conversation, without its transcript. */
export interface ChatSummary {
  id: string;
  projectId: string;
  connectionId: string;
  provider: ProviderId;
  title: string;
  model?: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
}

/** A transcript match from a history search: which chat, and the text around the hit. */
export interface ChatSearchHit {
  chatId: string;
  role: "user" | "assistant";
  /** The matching message, clipped around the first occurrence. */
  snippet: string;
}

/** The always-present connection that runs agents in the Electron main process. */
export const LOCAL_CONNECTION_ID = "local";

/** Mirrors @klein-kit/client's ConnectionState, plus "local" never leaving "connected". */
export type ConnectionStatus = "connecting" | "connected" | "reconnecting" | "blocked" | "closed";

/** Where sessions run: this process, or a @klein-kit/server over klein-remote/1. */
export interface ConnectionInfo {
  id: string;
  kind: "local" | "remote";
  label: string;
  url?: string;
  status: ConnectionStatus;
  error?: string;
}

/** One open tab, as persisted between launches. Restored tabs start cold. */
export interface PersistedTab {
  id: string;
  projectId: string;
  connectionId: string;
  chatId?: string;
  provider?: ProviderId;
}

export interface Layout {
  tabs: PersistedTab[];
  activeTabId?: string;
  /** Whether the history sidebar was open when the app last quit. */
  historyOpen?: boolean;
}

/** Everything the renderer needs to paint its first frame. */
export interface Bootstrap {
  homeDir: string;
  platform: NodeJS.Platform;
  projects: Project[];
  chats: ChatSummary[];
  connections: ConnectionInfo[];
  layout: Layout;
}

export interface StartSessionRequest {
  connectionId: string;
  provider: ProviderId;
  projectId: string;
  /** Resume a stored chat instead of starting a fresh one. */
  chatId?: string;
}

export interface StartSessionResult {
  sessionId: string;
  chatId: string;
  connectionId: string;
  projectId: string;
  provider: ProviderId;
  cwd: string;
  title: string;
  transcript: TranscriptMessage[];
  model?: string;
  /** Whether the provider supports changing model mid-session. */
  modelChangeSupported: boolean;
  modelDiscoverySupported: boolean;
}

export interface AddServerRequest {
  label: string;
  url: string;
  token: string;
}

/** Event envelope pushed from main to renderer. `raw` is stripped before IPC. */
export interface EventEnvelope {
  sessionId: string;
  event: AgentEvent;
}

export interface KleinApi {
  bootstrap(): Promise<Bootstrap>;
  detectProviders(connectionId: string): Promise<ProviderStatus[]>;

  /** Opens a folder picker; returns the project for the chosen directory. */
  addProject(): Promise<Project | null>;
  renameProject(id: string, name: string): Promise<void>;
  recolorProject(id: string, color: ProjectColor): Promise<void>;
  /** Removes the project and every chat inside it. */
  deleteProject(id: string): Promise<void>;

  listChats(): Promise<ChatSummary[]>;
  /** Full-text search over stored transcripts; titles are matched in the renderer. */
  searchChats(query: string): Promise<ChatSearchHit[]>;
  renameChat(id: string, title: string): Promise<void>;
  deleteChat(id: string): Promise<void>;

  addServer(request: AddServerRequest): Promise<ConnectionInfo>;
  removeServer(id: string): Promise<void>;
  reconnectServer(id: string): Promise<void>;

  startSession(request: StartSessionRequest): Promise<StartSessionResult>;
  prompt(sessionId: string, text: string): Promise<void>;
  interrupt(sessionId: string): Promise<void>;
  closeSession(sessionId: string): Promise<void>;
  setPermissionMode(sessionId: string, mode: PermissionMode): Promise<void>;
  setModel(sessionId: string, model: string): Promise<void>;
  listModels(sessionId: string): Promise<ModelInfo[]>;
  respondPermission(
    sessionId: string,
    requestId: string,
    response: PermissionResponse,
  ): Promise<void>;

  saveLayout(layout: Layout): Promise<void>;

  onEvent(listener: (envelope: EventEnvelope) => void): () => void;
  onConnection(listener: (info: ConnectionInfo) => void): () => void;
  /** Menu commands: tab shortcuts live in the app menu so macOS doesn't eat ⌘W. */
  onMenuCommand(listener: (command: MenuCommand) => void): () => void;
}

export type MenuCommand =
  | "new-tab"
  | "close-tab"
  | "search"
  | "toggle-history"
  | "open-project"
  | "next-tab"
  | "prev-tab";
