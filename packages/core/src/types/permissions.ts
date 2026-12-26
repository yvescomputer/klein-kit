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
  /** The agent is asking the user something; answer with `answers`, not Allow. */
  | "question"
  | "other";

/** One thing an agent asks the user, with the choices it offers. */
export interface PermissionQuestion {
  /** Key for this question's entry in {@link PermissionResponse.answers}. */
  id: string;
  /** A short label for the question, when the agent gives one. */
  header?: string;
  question: string;
  options: { label: string; description?: string }[];
  /** More than one option may be picked. */
  multiSelect?: boolean;
  /** A typed answer is accepted too; with no options it is the only way to answer. */
  allowOther?: boolean;
  /** The typed answer is a secret (a password or token) and should be masked. */
  secret?: boolean;
  /** May be left unanswered (e.g. a form field the server doesn't require); otherwise every question needs an answer. */
  optional?: boolean;
  /** The typed answer must be a number, or a whole number, to be sent. */
  numeric?: "number" | "integer";
}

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
  /** What else is being approved, in short: a URL, a path, a query, or tool arguments. */
  detail?: string;
  /** A base64-encoded JPEG showing a computer action in context. */
  preview?: string;
  /** What the agent is asking, when kind is "question". */
  questions?: PermissionQuestion[];
  /**
   * A one-tap Allow would skip what the agent needs from the user: the card is
   * the interaction, so offer the answer (or Deny), not Allow.
   */
  requiresUserInteraction?: boolean;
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
  /**
   * Answers to a "question" request, keyed by {@link PermissionQuestion.id}:
   * the picked option labels, or the typed text. Each provider builds its own
   * reply from these; `updatedInput` still wins when both are given.
   */
  answers?: Record<string, string[]>;
}

export type PermissionHandler = (
  request: PermissionRequest,
) => PermissionResponse | Promise<PermissionResponse>;
