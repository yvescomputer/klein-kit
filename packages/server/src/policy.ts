import { realpath, stat } from "node:fs/promises";
import { isAbsolute, sep } from "node:path";
import type {
  PermissionMode,
  ReasoningEffort,
  SessionOptions,
  TurnOptions,
} from "@klein-kit/core";
import type { WorkflowDefinition } from "@klein-kit/orchestrate";
import { OpError } from "./op-error.js";

const PERMISSION_MODES: readonly PermissionMode[] = ["read-only", "ask", "accept-edits", "full-auto"];

/**
 * Session options a remote client may set. Everything here is pure data;
 * options that spawn processes or shape their environment (binaryPath, env,
 * mcpServers, providerOptions) are deliberately absent.
 */
const STRING_SESSION_KEYS = ["cwd", "model", "reasoningEffort", "systemPrompt", "account"] as const;

export type SafeSessionOptions = Pick<
  SessionOptions,
  "cwd" | "additionalDirectories" | "model" | "reasoningEffort" | "permissionMode" | "systemPrompt" | "account"
>;

/** What core picks when no mode is given and no permission callback exists. */
export const DEFAULT_REMOTE_MODE: PermissionMode = "accept-edits";

export interface SessionPolicy {
  workspaceRoot?: (cwd: string, roots: readonly { path: string }[]) => Promise<string | undefined>;
  /** Allowed working-directory roots; undefined means unrestricted. */
  projects: (() => Array<{ name: string; path: string }>) | undefined;
  /** Allowed permission modes; undefined means all. */
  permissionModes: readonly PermissionMode[] | undefined;
  log: (line: string) => void;
}

/**
 * Rebuild wire session options from the allowlist. Unknown or forbidden keys
 * are dropped (and logged) rather than rejected, so older clients that still
 * send them keep working.
 */
export function pickSessionOptions(raw: unknown, log: (line: string) => void): SafeSessionOptions {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new OpError("BAD_REQUEST", "session options must be an object");
  }
  const source = raw as Record<string, unknown>;
  const picked: SafeSessionOptions = {};
  for (const key of STRING_SESSION_KEYS) {
    const value = source[key];
    if (value === undefined) continue;
    if (typeof value !== "string") throw new OpError("BAD_REQUEST", `session option ${key} must be a string`);
    if (key === "reasoningEffort") picked.reasoningEffort = value as ReasoningEffort;
    else picked[key] = value;
  }
  if (source["permissionMode"] !== undefined) {
    picked.permissionMode = parsePermissionMode(source["permissionMode"]);
  }
  const dirs = source["additionalDirectories"];
  if (dirs !== undefined) {
    if (!Array.isArray(dirs) || !dirs.every((dir) => typeof dir === "string")) {
      throw new OpError("BAD_REQUEST", "session option additionalDirectories must be a list of paths");
    }
    picked.additionalDirectories = dirs as string[];
  }
  const dropped = Object.keys(source).filter(
    (key) =>
      key !== "permissionMode" &&
      key !== "additionalDirectories" &&
      !(STRING_SESSION_KEYS as readonly string[]).includes(key),
  );
  if (dropped.length > 0) log(`ignored remote session options (${dropped.length})`);
  return picked;
}

/** Per-turn options a remote client may set; providerOptions never crosses. */
export function pickTurnOptions(raw: unknown): TurnOptions | undefined {
  if (raw === undefined || raw === null || typeof raw !== "object") return undefined;
  const source = raw as Record<string, unknown>;
  const picked: TurnOptions = {};
  if (typeof source["model"] === "string") picked.model = source["model"];
  if (typeof source["fastMode"] === "boolean") picked.fastMode = source["fastMode"];
  if (typeof source["reasoningEffort"] === "string") {
    picked.reasoningEffort = source["reasoningEffort"] as ReasoningEffort;
  } else if (source["reasoningEffort"] === null) {
    // Back to the session's default effort.
    picked.reasoningEffort = null;
  }
  if (source["keepQueueHeld"] === true) picked.keepQueueHeld = true;
  return picked;
}

export function parsePermissionMode(value: unknown): PermissionMode {
  if (typeof value !== "string" || !(PERMISSION_MODES as readonly string[]).includes(value)) {
    throw new OpError("BAD_REQUEST", `unknown permission mode "${String(value)}"`);
  }
  return value as PermissionMode;
}

/** The most restrictive mode the policy allows, for sessions that never get a prompt. */
export function safestPermissionMode(policy: SessionPolicy): PermissionMode {
  return PERMISSION_MODES.find((mode) => policy.permissionModes?.includes(mode) ?? true) ?? "read-only";
}

export function checkPermissionMode(policy: SessionPolicy, mode: PermissionMode | undefined): void {
  const effective = mode ?? DEFAULT_REMOTE_MODE;
  if (policy.permissionModes !== undefined && !policy.permissionModes.includes(effective)) {
    throw new OpError("BAD_REQUEST", `permission mode "${effective}" is not allowed on this server`);
  }
}

/**
 * With projects configured, a session cwd must be absolute and resolve
 * (symlinks included) inside one of them; the resolved path is returned so
 * the session runs where the check looked. No cwd means the first project,
 * so clients that only probe (model lists) need not pick one. Without
 * projects, any existing folder passes unchanged — the server trusts token
 * holders with the whole disk — but a missing one is refused here, or the
 * agent's spawn fails with an ENOENT that blames the agent's binary.
 */
export async function resolveCwd(policy: SessionPolicy, cwd: string | undefined): Promise<string | undefined> {
  if (policy.projects === undefined) {
    if (cwd === undefined) return undefined;
    if (!isAbsolute(cwd)) throw new OpError("BAD_REQUEST", "cwd must be an absolute path");
    const info = await stat(cwd).catch(() => undefined);
    if (info === undefined) throw new OpError("BAD_REQUEST", missingFolder(cwd));
    if (!info.isDirectory()) throw new OpError("BAD_REQUEST", `"${cwd}" is not a folder`);
    return cwd;
  }
  if (cwd === undefined) {
    const [first] = await projectRoots(policy);
    if (first === undefined) throw new OpError("BAD_REQUEST", "none of the server's projects exist on disk");
    return first.path;
  }
  if (!isAbsolute(cwd)) throw new OpError("BAD_REQUEST", "cwd must be an absolute path");
  let resolved: string;
  try {
    resolved = await realpath(cwd);
  } catch {
    throw new OpError("BAD_REQUEST", missingFolder(cwd));
  }
  if ((await containingRoot(policy, resolved)) !== undefined) return resolved;
  throw new OpError("BAD_REQUEST", `cwd "${cwd}" is outside the server's projects`);
}

function missingFolder(cwd: string): string {
  return `The folder ${cwd} no longer exists on this server.`;
}

/** How long resolved project root realpaths stay cached per SessionPolicy. */
const PROJECT_ROOTS_CACHE_TTL_MS = 5_000;

const projectRootsCache = new WeakMap<
  SessionPolicy,
  { raw: Array<{ name: string; path: string }>; expiresAt: number; roots: Array<{ name: string; path: string }> }
>();

function sameProjectList(
  a: readonly { name: string; path: string }[],
  b: readonly { name: string; path: string }[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.path !== b[i]!.path || a[i]!.name !== b[i]!.name) return false;
  }
  return true;
}

/** Project roots with symlinks resolved; projects that vanished from disk are skipped. */
export async function projectRoots(policy: SessionPolicy): Promise<Array<{ name: string; path: string }>> {
  const raw = policy.projects?.() ?? [];
  if (raw.length === 0) return [];
  const now = Date.now();
  const cached = projectRootsCache.get(policy);
  if (cached !== undefined && cached.expiresAt > now && sameProjectList(cached.raw, raw)) {
    return cached.roots;
  }
  const resolved = await Promise.all(
    raw.map(async (project) => {
      try {
        return { name: project.name, path: await realpath(project.path) };
      } catch {
        return undefined; // A project that vanished from disk grants nothing.
      }
    }),
  );
  const roots = resolved.filter((entry): entry is { name: string; path: string } => entry !== undefined);
  projectRootsCache.set(policy, {
    raw: raw.map((project) => ({ name: project.name, path: project.path })),
    expiresAt: Date.now() + PROJECT_ROOTS_CACHE_TTL_MS,
    roots,
  });
  return roots;
}

function findContainingRoot(
  roots: readonly { name: string; path: string }[],
  resolved: string,
): string | undefined {
  for (const root of roots) {
    if (resolved === root.path || resolved.startsWith(root.path.endsWith(sep) ? root.path : root.path + sep)) {
      return root.path;
    }
  }
  return undefined;
}

/** The resolved project root that contains `resolved` (itself already resolved), if any. */
export async function containingRoot(policy: SessionPolicy, resolved: string): Promise<string | undefined> {
  const roots = await projectRoots(policy);
  return findContainingRoot(roots, resolved) ?? policy.workspaceRoot?.(resolved, roots);
}

/** Allowlist, cwd, and permission-mode checks for one session's options. */
export async function sanitizeSessionOptions(
  policy: SessionPolicy,
  raw: unknown,
): Promise<SafeSessionOptions> {
  const picked = pickSessionOptions(raw, policy.log);
  checkPermissionMode(policy, picked.permissionMode);
  const cwd = await resolveCwd(policy, picked.cwd);
  if (cwd !== undefined) picked.cwd = cwd;
  if (picked.additionalDirectories !== undefined) {
    picked.additionalDirectories = await resolveAdditional(policy, picked.additionalDirectories);
  }
  return picked;
}

/**
 * A session's additional folders under the same rule as its cwd: absolute,
 * and inside the server's projects when it has any (resolved, symlinks
 * included). One that is gone from disk is left out rather than failing the
 * session, as a project's other folder may come and go.
 */
export async function resolveAdditional(policy: SessionPolicy, dirs: readonly string[]): Promise<string[]> {
  if (dirs.length === 0) return [];
  for (const dir of dirs) {
    if (!isAbsolute(dir)) throw new OpError("BAD_REQUEST", "additional folders must be absolute paths");
  }
  const roots = policy.projects !== undefined ? await projectRoots(policy) : undefined;
  const checked = await Promise.all(
    dirs.map(async (dir) => {
      const real = await realpath(dir).catch(() => undefined);
      if (real === undefined || !(await stat(real).catch(() => undefined))?.isDirectory()) {
        policy.log("left out missing additional folder");
        return undefined;
      }
      if (roots !== undefined && findContainingRoot(roots, real) === undefined) {
        throw new OpError("BAD_REQUEST", `folder "${dir}" is outside the server's projects`);
      }
      return roots !== undefined ? real : dir;
    }),
  );
  return checked.filter((dir): dir is string => dir !== undefined);
}

/**
 * Apply the session policy to a workflow definition: run-level and per-step
 * session options go through the same allowlist, and every step's effective
 * cwd must pass the project check. Verify steps run shell commands directly,
 * so they are refused unless full-auto is an allowed mode.
 */
export async function sanitizeWorkflow(
  policy: SessionPolicy,
  definition: WorkflowDefinition,
): Promise<WorkflowDefinition> {
  const base = await sanitizeSessionOptions(policy, definition.session);
  const steps = [];
  for (const step of definition.steps) {
    if (step.role === "verify" && policy.permissionModes !== undefined && !policy.permissionModes.includes("full-auto")) {
      throw new OpError("BAD_REQUEST", `verify step "${step.id}" runs a shell command; full-auto is not allowed on this server`);
    }
    if (step.agent === "auto" || typeof step.agent !== "object" || step.agent === null) {
      steps.push(step);
      continue;
    }
    const own = pickSessionOptions(step.agent.session, policy.log);
    const merged = { ...base, ...own };
    checkPermissionMode(policy, merged.permissionMode);
    if (own.cwd !== undefined) {
      const resolved = await resolveCwd(policy, own.cwd);
      if (resolved !== undefined) own.cwd = resolved;
    }
    if (own.additionalDirectories !== undefined) {
      own.additionalDirectories = await resolveAdditional(policy, own.additionalDirectories);
    }
    steps.push({
      ...step,
      agent: {
        provider: step.agent.provider,
        ...(typeof step.agent.model === "string" ? { model: step.agent.model } : {}),
        ...(typeof step.agent.reasoningEffort === "string"
          ? { reasoningEffort: step.agent.reasoningEffort }
          : {}),
        session: own,
      },
    });
  }
  return { ...definition, session: base, steps };
}
