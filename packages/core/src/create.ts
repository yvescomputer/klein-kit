import { accountSession } from "./account-session.js";
import { providerAccounts } from "./accounts.js";
import { getAdapter, onAdapterRegistered, registeredProviders } from "./adapter.js";
import type { AgentSession, SessionOptions } from "./types/session.js";
import type { ProviderId, ProviderStatus } from "./types/provider.js";
import { CapabilityUnsupportedError, ProviderNotInstalledError } from "./errors.js";
import { clearWhichCache } from "./internal/which.js";
import {
  claimWarmStandbySession,
  disposeWarmPools,
  warmSession,
  type WarmSessionOptions,
} from "./internal/warm-pool.js";

export { warmSession, disposeWarmPools };
export type { WarmSessionOptions };

export interface CreateAgentOptions extends SessionOptions {
  provider: ProviderId;
}

/** Start a fresh session with a locally installed coding agent. */
export async function createAgent(options: CreateAgentOptions): Promise<AgentSession> {
  const { provider, ...sessionOptions } = options;
  const [adapter, accounts] = await Promise.all([
    getAdapter(provider),
    providerAccounts(provider),
  ]);
  const enabled = accounts.filter((account) => account.enabled);
  if (enabled.length === 1) {
    const claimed = await claimWarmStandbySession(options);
    if (claimed !== undefined) return claimed;
  }
  return accountSession(adapter, sessionOptions, accounts);
}

export interface ResumeSessionOptions extends SessionOptions {
  provider: ProviderId;
  /** The backend's persistent session id (AgentSession.nativeSessionId). */
  sessionId: string;
  /**
   * Start a new session from a copy of this one's history instead of going
   * on in it: the original is left as it was. Throws where the provider
   * can't (see ProviderCapabilities.fork).
   */
  fork?: boolean;
}

/** Resume a persisted session using the provider's native resume mechanism. */
export async function resumeSession(options: ResumeSessionOptions): Promise<AgentSession> {
  const { provider, sessionId, fork, ...sessionOptions } = options;
  const [adapter, accounts] = await Promise.all([
    getAdapter(provider),
    providerAccounts(provider),
  ]);
  // Resuming instead would add to the very session that was to be left alone.
  if (fork === true && adapter.capabilities.fork !== "native") {
    throw new CapabilityUnsupportedError(provider, "forking a session");
  }
  return accountSession(
    adapter,
    { ...sessionOptions, resume: sessionId, ...(fork === true ? { fork } : {}) },
    accounts,
  );
}

const DETECT_TTL_MS = 10_000;

interface CachedDetection {
  fingerprint: string;
  status: ProviderStatus;
  expiresAt: number;
}

const detectionCache = new Map<ProviderId, CachedDetection>();
const detectionInFlight = new Map<string, Promise<ProviderStatus>>();

onAdapterRegistered((id) => {
  detectionCache.delete(id);
  for (const key of detectionInFlight.keys()) {
    if (key.startsWith(`${id}\0`)) detectionInFlight.delete(key);
  }
});

/** Clear cached provider detection results (forces fresh CLI probing on next detectProviders). */
export function clearProviderDetectionCache(provider?: ProviderId): void {
  if (provider !== undefined) {
    detectionCache.delete(provider);
    for (const key of detectionInFlight.keys()) {
      if (key.startsWith(`${provider}\0`)) detectionInFlight.delete(key);
    }
  } else {
    detectionCache.clear();
    detectionInFlight.clear();
  }
  clearWhichCache();
}

const ENV_FINGERPRINT_KEYS = [
  "PATH",
  "Path",
  "PATHEXT",
  "HOME",
  "USERPROFILE",
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "CURSOR_AGENT_BIN",
  "CURSOR_AGENT_EXECUTABLE",
  "PI_CODING_AGENT_DIR",
  "ANTIGRAVITY_APP_DATA_DIR",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GROQ_API_KEY",
  "CEREBRAS_API_KEY",
  "DEEPSEEK_API_KEY",
  "MISTRAL_API_KEY",
  "OPENROUTER_API_KEY",
  "XAI_API_KEY",
] as const;

function detectEnvFingerprint(): string {
  let out = "";
  const env = process.env;
  for (let i = 0; i < ENV_FINGERPRINT_KEYS.length; i++) {
    const key = ENV_FINGERPRINT_KEYS[i]!;
    const val = env[key];
    // For API keys only presence matters; avoid retaining secret values in cache keys.
    if (key.endsWith("_API_KEY")) {
      out += val ? "1\0" : "\0";
    } else {
      out += `${val ?? ""}\0`;
    }
  }
  return out;
}

async function detectOne(id: ProviderId, fingerprint: string, refresh: boolean): Promise<ProviderStatus> {
  if (!refresh) {
    const cached = detectionCache.get(id);
    if (cached !== undefined && cached.fingerprint === fingerprint && cached.expiresAt > Date.now()) {
      return cached.status;
    }
  }

  const flightKey = `${id}\0${fingerprint}`;
  const pending = !refresh ? detectionInFlight.get(flightKey) : undefined;
  if (pending !== undefined) return pending;

  const work = (async (): Promise<ProviderStatus> => {
    try {
      const adapter = await getAdapter(id);
      return await adapter.detect();
    } catch (error) {
      if (error instanceof ProviderNotInstalledError) {
        return { provider: id, installed: false };
      }
      return {
        provider: id,
        installed: false,
        notes: [error instanceof Error ? error.message : String(error)],
      };
    }
  })().then((status) => {
    detectionCache.set(id, { fingerprint, status, expiresAt: Date.now() + DETECT_TTL_MS });
    if (detectionInFlight.get(flightKey) === work) detectionInFlight.delete(flightKey);
    return status;
  });

  if (!refresh) detectionInFlight.set(flightKey, work);
  return work;
}

/**
 * Probe the machine for every registered provider: installed, version, auth.
 * Side-effect free — safe to call at app startup. Results are cached briefly
 * with single-flight deduplication across concurrent callers; pass
 * `{ refresh: true }` or call `clearProviderDetectionCache()` to bypass.
 */
export async function detectProviders(
  providers?: ProviderId[],
  options?: { refresh?: boolean },
): Promise<ProviderStatus[]> {
  const ids = providers ?? registeredProviders();
  const fingerprint = detectEnvFingerprint();
  const refresh = options?.refresh === true;
  return Promise.all(ids.map((id) => detectOne(id, fingerprint, refresh)));
}
