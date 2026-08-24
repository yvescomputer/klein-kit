import { registerBuiltinAdapters } from "./providers/index.js";

registerBuiltinAdapters();

export { createAgent, resumeSession, detectProviders } from "./create.js";
export type { CreateAgentOptions, ResumeSessionOptions } from "./create.js";

export type { ProviderAdapter } from "./adapter.js";
export { registerAdapter, getAdapter, registeredProviders } from "./adapter.js";

export {
  KleinError,
  ProviderNotInstalledError,
  ProviderNotAuthenticatedError,
  CapabilityUnsupportedError,
  SessionClosedError,
  NoTurnToRetryError,
  TurnFailedError,
  ProtocolError,
} from "./errors.js";
export type { KleinErrorCode } from "./errors.js";

export { PROVIDER_IDS } from "./types/provider.js";
export type {
  ProviderId,
  ProviderStatus,
  ProviderCapabilities,
  ModelInfo,
  Support,
} from "./types/provider.js";

export type {
  AgentEvent,
  AgentEventType,
  AgentEventOf,
  EventBase,
  ChecklistItem,
  ChecklistItemStatus,
  ChecklistSource,
  ToolInvocation,
  ToolKind,
  FileChange,
  FileChangeKind,
  SubagentInfo,
  ErrorInfo,
  RateLimit,
} from "./types/events.js";

export type {
  PermissionMode,
  PermissionKind,
  PermissionRequest,
  PermissionResponse,
  PermissionHandler,
} from "./types/permissions.js";

export type {
  AgentSession,
  QueuedTurn,
  SessionOptions,
  Turn,
  TurnOptions,
  TurnResult,
  StopReason,
  Usage,
  UserInput,
  UserInputPart,
  ReasoningEffort,
  McpServerConfig,
} from "./types/session.js";

export {
  createTaskState,
  applyEventToTaskState,
  renderTaskState,
} from "./types/task-state.js";
export type { TaskState, HandoffRecord } from "./types/task-state.js";

export { BaseSession } from "./internal/base-session.js";
export { EventHub } from "./internal/event-hub.js";
