import { createHash } from "node:crypto";
import { getAdapter, onAdapterRegistered } from "../adapter.js";
import type { AgentSession, McpServerConfig, ReasoningEffort, SessionOptions } from "../types/session.js";
import type { PermissionMode } from "../types/permissions.js";
import type { ProviderId } from "../types/provider.js";
import { BaseSession } from "./base-session.js";
import { additionalDirectories } from "./directories.js";
import { defaultCodexPool } from "../providers/codex/pool.js";
import { defaultOpencodePool } from "../providers/opencode/pool.js";

const MAX_STANDBY_SESSIONS = 2;
const STANDBY_IDLE_TTL_MS = 120_000;

/** Providers that pre-warm full standby sessions in the standby pool. */
const STANDBY_PROVIDERS = new Set<ProviderId>(["claude", "pi", "antigravity"]);

export interface WarmSessionOptions {
  provider: ProviderId;
  cwd?: string;
  additionalDirectories?: string[];
  permissionMode?: PermissionMode;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  mcpServers?: McpServerConfig[];
  systemPrompt?: string;
  appendSystemPrompt?: string;
  env?: Record<string, string>;
  accountId?: string;
  binaryPath?: string;
  executablePath?: string;
  onSpawn?: (pid: number) => void;
  providerOptions?: unknown;
}

interface StandbyEntry {
  readonly key: string;
  readonly provider: ProviderId;
  readonly createdAt: number;
  readonly initialModel: string | undefined;
  readonly initialEffort: ReasoningEffort | undefined;
  readonly initialMode: PermissionMode;
  readonly ready: Promise<AgentSession | undefined>;
  session: AgentSession | undefined;
  dead: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  offEnded: (() => void) | undefined;
}

interface LiveEffortSession {
  setEffort(effort: ReasoningEffort | null): Promise<void>;
}

interface ReadyWaitSession {
  waitUntilReady(): Promise<void>;
}

const standbyPool = new Map<string, StandbyEntry>();
let exitHookRegistered = false;

onAdapterRegistered((id) => {
  // Evict standby entries when tests or hosts replace an adapter loader.
  for (const [key, entry] of standbyPool) {
    if (entry.provider === id) {
      standbyPool.delete(key);
      void disposeEntry(entry);
    }
  }
});

function registerExitHook(): void {
  if (exitHookRegistered || typeof process === "undefined") return;
  exitHookRegistered = true;
  process.once("exit", () => {
    for (const entry of standbyPool.values()) {
      clearEntryTimer(entry);
      const pid = extractPid(entry.session);
      if (pid !== undefined) tryKill(pid);
    }
    standbyPool.clear();
  });
}

function tryKill(pid: number): void {
  try {
    if (process.platform !== "win32") process.kill(-pid, "SIGTERM");
    else process.kill(pid, "SIGTERM");
  } catch {
    try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ }
  }
}

function extractPid(session: AgentSession | undefined): number | undefined {
  if (!session) return undefined;
  try {
    const raw = session.raw<Record<string, unknown>>();
    if (!raw || typeof raw !== "object") return undefined;
    const child = (raw["child"] ?? raw["process"] ?? raw["childProcess"]) as { pid?: unknown } | undefined;
    if (child && typeof child.pid === "number") return child.pid;
    const conn = raw["connection"] as { pid?: unknown } | undefined;
    if (conn && typeof conn.pid === "number") return conn.pid;
  } catch {
    // ignore
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isWarmPoolDisabled(providerOptions: unknown): boolean {
  return isRecord(providerOptions) && providerOptions["disableWarmPool"] === true;
}

function normalizedSystemPrompt(options: { systemPrompt?: string; appendSystemPrompt?: string }): string | undefined {
  return options.systemPrompt ?? options.appendSystemPrompt;
}

function normalizedBinaryPath(options: { binaryPath?: string; executablePath?: string }): string | undefined {
  return options.binaryPath ?? options.executablePath;
}

function normalizeMcpForKey(servers: readonly McpServerConfig[] | undefined): unknown[] {
  if (!servers || servers.length === 0) return [];
  return [...servers]
    .map((s) => ({
      name: s.name,
      command: s.command ?? "",
      args: s.args ?? [],
      env: s.env ? Object.entries(s.env).sort(([a], [b]) => a.localeCompare(b)) : [],
      url: s.url ?? "",
      autoApprove: s.autoApprove === true,
      toolTimeoutSec: s.toolTimeoutSec ?? null,
      startupTimeoutSec: s.startupTimeoutSec ?? null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function normalizeProviderBootOptions(provider: ProviderId, providerOptions: unknown): unknown {
  if (!isRecord(providerOptions)) return null;
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(providerOptions).sort()) {
    if (key === "disableWarmPool") continue;
    copy[key] = providerOptions[key];
  }
  return Object.keys(copy).length === 0 ? null : { provider, ...copy };
}

/**
 * Strict config key for standby session matching. Excludes `model`,
 * `permissionMode`, and `reasoningEffort` because those patch live on claim.
 */
export function warmStandbyKey(
  options: WarmSessionOptions | (SessionOptions & { provider: ProviderId }),
): string {
  const hash = createHash("sha256");
  const cwd = options.cwd ?? process.cwd();
  const binary = normalizedBinaryPath(options as WarmSessionOptions) ?? "";
  const sysPrompt = normalizedSystemPrompt(options as WarmSessionOptions) ?? "";
  const dirs = additionalDirectories({
    cwd,
    ...(options.additionalDirectories !== undefined ? { additionalDirectories: options.additionalDirectories } : {}),
  });
  const envEntries = options.env
    ? Object.entries(options.env).sort(([a], [b]) => a.localeCompare(b))
    : [];
  const accountId = "accountId" in options ? (options.accountId ?? "") : "";
  const payload = {
    provider: options.provider,
    cwd,
    binary,
    dirs,
    sysPrompt,
    mcp: normalizeMcpForKey(options.mcpServers),
    env: envEntries,
    accountId,
    boot: normalizeProviderBootOptions(options.provider, options.providerOptions),
  };
  hash.update(JSON.stringify(payload));
  return `${options.provider}:${hash.digest("hex")}`;
}

function clearEntryTimer(entry: StandbyEntry): void {
  if (entry.timer !== undefined) {
    clearTimeout(entry.timer);
    entry.timer = undefined;
  }
}

async function disposeEntry(entry: StandbyEntry): Promise<void> {
  entry.dead = true;
  clearEntryTimer(entry);
  entry.offEnded?.();
  entry.offEnded = undefined;
  const session = entry.session ?? await entry.ready.catch(() => undefined);
  if (session) {
    await session.close().catch(() => undefined);
  }
}

function scheduleStandbyEviction(entry: StandbyEntry): void {
  clearEntryTimer(entry);
  entry.timer = setTimeout(() => {
    entry.timer = undefined;
    if (standbyPool.get(entry.key) === entry) {
      standbyPool.delete(entry.key);
      void disposeEntry(entry);
    }
  }, STANDBY_IDLE_TTL_MS);
  entry.timer.unref?.();
}

function evictOverflowIfNeeded(): void {
  while (standbyPool.size >= MAX_STANDBY_SESSIONS) {
    const oldestKey = standbyPool.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = standbyPool.get(oldestKey);
    standbyPool.delete(oldestKey);
    if (oldest) void disposeEntry(oldest);
  }
}

/**
 * Eagerly pre-warm a provider's standby session or multiplexed daemon.
 * Never throws; returns `true` when warmed or already warm.
 */
export async function warmSession(options: WarmSessionOptions): Promise<boolean> {
  if (isWarmPoolDisabled(options.providerOptions)) return false;
  registerExitHook();

  const binaryPath = normalizedBinaryPath(options);
  const systemPrompt = normalizedSystemPrompt(options);
  const cwd = options.cwd ?? process.cwd();

  try {
    if (options.provider === "codex") {
      const { warmCodexServer } = await import("../providers/codex.js");
      return await warmCodexServer({
        cwd,
        ...(binaryPath !== undefined ? { binaryPath } : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
        ...(options.onSpawn !== undefined ? { onSpawn: options.onSpawn } : {}),
      });
    }

    if (options.provider === "opencode") {
      const { warmOpencodeServer } = await import("../providers/opencode.js");
      return await warmOpencodeServer({
        cwd,
        ...(binaryPath !== undefined ? { binaryPath } : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
        ...(options.mcpServers !== undefined ? { mcpServers: options.mcpServers } : {}),
        ...(options.onSpawn !== undefined ? { onSpawn: options.onSpawn } : {}),
        ...(options.providerOptions !== undefined ? { providerOptions: options.providerOptions } : {}),
      });
    }

    if (options.provider === "cursor") {
      // Cursor `-p` spawns per prompt; warm the adapter module + binary lookup cache.
      const adapter = await getAdapter("cursor");
      const { resolveExecutable, whichFirst } = await import("./which.js");
      const { cursorBinaryFallbacks } = await import("./platform.js");
      const resolved = binaryPath !== undefined
        ? await resolveExecutable(binaryPath)
        : await whichFirst([
            process.env["CURSOR_AGENT_BIN"],
            process.env["CURSOR_AGENT_EXECUTABLE"],
            "agent",
            "cursor-agent",
            ...cursorBinaryFallbacks(),
          ]);
      return Boolean(adapter && resolved);
    }

    if (!STANDBY_PROVIDERS.has(options.provider)) return false;

    const key = warmStandbyKey(options);
    const existing = standbyPool.get(key);
    if (existing !== undefined && !existing.dead) {
      // Refresh LRU position + TTL.
      standbyPool.delete(key);
      standbyPool.set(key, existing);
      scheduleStandbyEviction(existing);
      const session = await existing.ready;
      return session !== undefined && !existing.dead;
    }

    evictOverflowIfNeeded();

    const initialMode: PermissionMode = options.permissionMode ?? "accept-edits";
    const adapter = await getAdapter(options.provider);
    const sessionOptions: SessionOptions = {
      cwd,
      permissionMode: initialMode,
      ...(options.additionalDirectories !== undefined ? { additionalDirectories: options.additionalDirectories } : {}),
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(options.reasoningEffort !== undefined ? { reasoningEffort: options.reasoningEffort } : {}),
      ...(options.mcpServers !== undefined ? { mcpServers: options.mcpServers } : {}),
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(binaryPath !== undefined ? { binaryPath } : {}),
      ...(options.onSpawn !== undefined ? { onSpawn: options.onSpawn } : {}),
      ...(options.providerOptions !== undefined ? { providerOptions: options.providerOptions } : {}),
    };

    const entry: StandbyEntry = {
      key,
      provider: options.provider,
      createdAt: Date.now(),
      initialModel: options.model,
      initialEffort: options.reasoningEffort,
      initialMode,
      ready: Promise.resolve(undefined),
      session: undefined,
      dead: false,
      timer: undefined,
      offEnded: undefined,
    };

    const ready = (async (): Promise<AgentSession | undefined> => {
      try {
        const session = await adapter.createSession(sessionOptions);
        if (entry.dead) {
          await session.close().catch(() => undefined);
          return undefined;
        }
        // For Claude, await the `initialize` control handshake so claiming is 0ms.
        if (hasReadyWait(session)) {
          await session.waitUntilReady();
        }
        if (entry.dead) {
          await session.close().catch(() => undefined);
          return undefined;
        }
        entry.session = session;
        entry.offEnded = session.on("session.ended", () => {
          entry.dead = true;
          clearEntryTimer(entry);
          if (standbyPool.get(key) === entry) standbyPool.delete(key);
        });
        scheduleStandbyEviction(entry);
        return session;
      } catch {
        entry.dead = true;
        if (standbyPool.get(key) === entry) standbyPool.delete(key);
        return undefined;
      }
    })();

    (entry as { ready: Promise<AgentSession | undefined> }).ready = ready;
    standbyPool.set(key, entry);
    const session = await ready;
    return session !== undefined && !entry.dead;
  } catch {
    return false;
  }
}

/**
 * Claim a matching pre-warmed standby session for `createAgent()`, patching
 * `model`, `permissionMode`, and `reasoningEffort` live if changed since warm-up.
 */
export async function claimWarmStandbySession(
  options: SessionOptions & { provider: ProviderId },
): Promise<AgentSession | undefined> {
  if (!STANDBY_PROVIDERS.has(options.provider)) return undefined;
  if (isWarmPoolDisabled(options.providerOptions)) return undefined;

  const key = warmStandbyKey(options);
  const entry = standbyPool.get(key);
  if (entry === undefined || entry.dead) return undefined;

  // Reject if warmed with an explicit model while caller requests the provider's default model.
  if (entry.initialModel !== undefined && options.model === undefined) return undefined;
  // Reject if warmed with an explicit effort while caller requests default/auto and provider cannot reset effort to null.
  if (
    entry.initialEffort !== undefined
    && options.reasoningEffort === undefined
    && options.provider === "antigravity"
  ) {
    return undefined;
  }

  // Claim ownership immediately so concurrent createAgent() calls never share one standby.
  standbyPool.delete(key);
  clearEntryTimer(entry);
  entry.offEnded?.();
  entry.offEnded = undefined;

  const session = entry.session ?? await entry.ready.catch(() => undefined);
  if (!session || entry.dead) return undefined;

  // Rebind per-caller hooks (permission handler, beforeTurn, beforeTurnTiming, onSpawn).
  if (session instanceof BaseSession) {
    session.claimWarmSession(options);
  }
  const pid = extractPid(session);
  if (pid !== undefined) options.onSpawn?.(pid);

  const desiredMode: PermissionMode =
    options.permissionMode ?? (options.onPermissionRequest ? "ask" : "accept-edits");

  const patches: Promise<void>[] = [];
  if (options.model !== undefined && options.model !== entry.initialModel) {
    patches.push(session.setModel(options.model));
  }
  if (desiredMode !== entry.initialMode) {
    patches.push(session.setPermissionMode(desiredMode));
  }
  if (options.reasoningEffort !== undefined && options.reasoningEffort !== entry.initialEffort && hasLiveEffort(session)) {
    patches.push(session.setEffort(options.reasoningEffort));
  } else if (entry.initialEffort !== undefined && options.reasoningEffort === undefined && hasLiveEffort(session)) {
    patches.push(session.setEffort(null));
  }

  if (patches.length > 0) {
    try {
      await Promise.all(patches);
    } catch {
      await session.close().catch(() => undefined);
      return undefined;
    }
  }
  return session;
}

/** Shut down all warm standby sessions and multiplexed provider daemons cleanly. */
export async function disposeWarmPools(): Promise<void> {
  const entries = [...standbyPool.values()];
  standbyPool.clear();
  await Promise.all([
    ...entries.map((entry) => disposeEntry(entry)),
    defaultCodexPool.disposeAll(),
    defaultOpencodePool.disposeAll(),
  ]);
}

/** Visible for tests/benchmarks. */
export function warmStandbyPoolSize(): number {
  return standbyPool.size;
}

function hasLiveEffort(session: AgentSession): session is AgentSession & LiveEffortSession {
  return typeof (session as unknown as Partial<LiveEffortSession>).setEffort === "function";
}

function hasReadyWait(session: AgentSession): session is AgentSession & ReadyWaitSession {
  return typeof (session as unknown as Partial<ReadyWaitSession>).waitUntilReady === "function";
}
