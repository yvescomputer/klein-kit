import type { FileChange } from "./events.js";

/**
 * Preset permission modes, translated per provider to the closest native
 * policy. `ask` routes every privileged action through
 * {@link SessionOptions.onPermissionRequest}.
 */
export type PermissionMode = "read-only" | "ask" | "accept-edits" | "full-auto";

export type PermissionKind =
  | "shell"
  | "file_edit"
  | "file_read"
  | "network"
  | "mcp"
  | "other";

/** A normalized approval request raised by the backend mid-turn. */
export interface PermissionRequest {
  /** Use with `session.respond(id, ...)` if not handled by the callback. */
  id: string;
  kind: PermissionKind;
  /** One-line description suitable for showing a user. */
  title: string;
  /** Shell command being requested, when kind is "shell". */
  command?: string;
  cwd?: string;
  /** Proposed file changes, when kind is "file_edit". */
  changes?: FileChange[];
  /** The untouched native request payload. */
  raw?: unknown;
}

export interface PermissionResponse {
  behavior: "allow" | "deny";
  /**
   * How long the decision applies. Providers that can't scope decisions
   * treat everything as "once".
   */
  scope?: "once" | "session";
  /** Optional reason passed back to the agent on deny. */
  message?: string;
  /** Providers that support it apply this modified input instead (e.g. an edited command). */
  updatedInput?: unknown;
}

export type PermissionHandler = (
  request: PermissionRequest,
) => PermissionResponse | Promise<PermissionResponse>;
