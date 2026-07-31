/** Identifiers for the coding-agent backends klein-kit can drive. */
export type ProviderId = "codex" | "claude" | "opencode" | "cursor" | "pi";

export const PROVIDER_IDS: readonly ProviderId[] = [
  "codex",
  "claude",
  "opencode",
  "cursor",
  "pi",
];

/** Result of probing the local machine for a provider. */
export interface ProviderStatus {
  provider: ProviderId;
  installed: boolean;
  /** Absolute path of the binary or entry module that will be used. */
  path?: string;
  version?: string;
  /**
   * Whether the provider has working credentials.
   * `undefined` means detection could not determine it without side effects.
   */
  authenticated?: boolean;
  /** Auth method in use when known (e.g. "chatgpt", "subscription", "api-key"). */
  authMethod?: string;
  /** Human-readable notes from detection (never required for programmatic use). */
  notes?: string[];
}

/** Degree of support a provider has for a feature. */
export type Support = "native" | "emulated" | "none";

/**
 * What a provider can do, as klein-kit exposes it.
 *
 * "native" means the underlying protocol carries the feature and klein-kit
 * translates it faithfully; "emulated" means klein-kit reconstructs it on top
 * of primitives the protocol does have; "none" means calls relying on it
 * throw {@link CapabilityUnsupportedError}.
 */
export interface ProviderCapabilities {
  /** Structured plan updates (step list with statuses). */
  plans: Support;
  /** Structured todo-list updates. */
  todos: Support;
  /** Per-request permission interception (not just preset modes). */
  permissionCallback: Support;
  /** Preset permission modes. */
  permissionModes: Support;
  /** Resuming a persisted session by id. */
  resume: Support;
  /** Spawning subagents within a session. */
  subagents: Support;
  /** Reasoning-effort / thinking controls. */
  reasoningControls: Support;
  /** Token/context-usage reporting. */
  usage: Support;
  /** Streamed reasoning content. */
  reasoningStream: Support;
  /** Interrupting a running turn. */
  interrupt: Support;
  /** Attaching MCP servers. */
  mcp: Support;
  /** Changing model mid-session. */
  midSessionModelChange: Support;
}
