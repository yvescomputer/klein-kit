import type {
  AgentEvent,
  PermissionMode,
  PermissionResponse,
  ProviderId,
  ProviderStatus,
} from "@klein-kit/core";

export interface TranscriptMessage {
  role: "user" | "assistant";
  text: string;
}

export interface HistoryEntry {
  id: string;
  provider: ProviderId;
  cwd: string;
  nativeSessionId?: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  transcript: TranscriptMessage[];
}

export interface StartSessionRequest {
  provider: ProviderId;
  cwd: string;
  /** Resume a stored conversation by history id. */
  historyId?: string;
}

export interface StartSessionResult {
  sessionId: string;
  provider: ProviderId;
  cwd: string;
  historyId: string;
  transcript: TranscriptMessage[];
  /** Whether the provider supports changing model mid-session. */
  modelChangeSupported: boolean;
}

/** Event envelope pushed from main to renderer. `raw` is stripped before IPC. */
export interface EventEnvelope {
  sessionId: string;
  event: AgentEvent;
}

export interface KleinApi {
  appInfo(): Promise<{ homeDir: string }>;
  detectProviders(): Promise<ProviderStatus[]>;
  startSession(request: StartSessionRequest): Promise<StartSessionResult>;
  prompt(sessionId: string, text: string): Promise<void>;
  interrupt(sessionId: string): Promise<void>;
  closeSession(sessionId: string): Promise<void>;
  setPermissionMode(sessionId: string, mode: PermissionMode): Promise<void>;
  setModel(sessionId: string, model: string): Promise<void>;
  respondPermission(
    sessionId: string,
    requestId: string,
    response: PermissionResponse,
  ): Promise<void>;
  listHistory(): Promise<HistoryEntry[]>;
  deleteHistory(id: string): Promise<void>;
  pickFolder(): Promise<string | null>;
  onEvent(listener: (envelope: EventEnvelope) => void): () => void;
}
