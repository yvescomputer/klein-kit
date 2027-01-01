import { registerBuiltinAdapters } from "./providers/index.js";

registerBuiltinAdapters();

export {
  createAgent,
  resumeSession,
  detectProviders,
  clearProviderDetectionCache,
  warmSession,
  disposeWarmPools,
} from "./create.js";
export type { CreateAgentOptions, ResumeSessionOptions, WarmSessionOptions } from "./create.js";

export { resultOnly } from "./result-only.js";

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
  SubagentState,
  WorkflowInfo,
  WorkflowPhase,
  ErrorInfo,
  AccountSwitch,
  McpAccount,
  McpServerProblem,
  RateLimit,
} from "./types/events.js";

export type {
  PermissionMode,
  PermissionKind,
  PermissionQuestion,
  PermissionRequest,
  PermissionResponse,
  PermissionHandler,
} from "./types/permissions.js";

export type {
  AgentSession,
  InterruptOptions,
  QueuedTurn,
  SteerOptions,
  SessionOptions,
  Turn,
  TurnOptions,
  ReplyMedia,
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
export { onProcessGroup } from "./internal/process.js";
export { RetryHistory } from "./internal/retry-history.js";
export { EventHub } from "./internal/event-hub.js";

export { fetchUsage, periodStart } from "./usage/index.js";
export type {
  AccountUsage,
  DailyActivity,
  FetchUsageOptions,
  LocalActivity,
  PlanUsage,
  PlanUsageState,
  ProviderUsage,
  ProviderUsageUpdate,
  UsageSpend,
  UsageWindow,
} from "./usage/index.js";

export { listClaudeSessions, readClaudeSession, summarizeClaudeSession, claudeProjectsDir } from "./history/claude.js";
export { CodexHistory } from "./history/codex.js";
export type {
  HistoryAttachment,
  HistoryInput,
  HistoryQuote,
  HistoryProvider,
  HistoryStep,
  SessionHistory,
  SessionSummary,
} from "./history/types.js";

export { listProviderAccounts, addProviderAccount, updateProviderAccount, removeProviderAccount, providerAccounts, accountEnvironment, accountPreferences, setAccountSwitching, preferProviderAccount, SIGN_IN_ACCOUNT_PROVIDERS } from "./accounts.js";
export type { ProviderAccount, AddProviderAccount, ProviderAccountChange, StoredProviderAccount, AccountPreferences, AccountSwitching } from "./accounts.js";
export { CONTINUE_AFTER_LIMIT, isAccountLimit } from "./account-session.js";
export { accountIdentity, describeProviderAccounts } from "./account-identity.js";
export type { AccountIdentity, ProviderAccountStatus } from "./account-identity.js";
export { WAKE_TOOLS, mayWakeLater } from "./wakes.js";
