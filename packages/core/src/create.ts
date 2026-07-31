import { getAdapter, registeredProviders } from "./adapter.js";
import type { AgentSession, SessionOptions } from "./types/session.js";
import type { ProviderId, ProviderStatus } from "./types/provider.js";
import { ProviderNotInstalledError } from "./errors.js";

export interface CreateAgentOptions extends SessionOptions {
  provider: ProviderId;
}

/** Start a fresh session with a locally installed coding agent. */
export async function createAgent(options: CreateAgentOptions): Promise<AgentSession> {
  const { provider, ...sessionOptions } = options;
  const adapter = await getAdapter(provider);
  return adapter.createSession(sessionOptions);
}

export interface ResumeSessionOptions extends SessionOptions {
  provider: ProviderId;
  /** The backend's persistent session id (AgentSession.nativeSessionId). */
  sessionId: string;
}

/** Resume a persisted session using the provider's native resume mechanism. */
export async function resumeSession(options: ResumeSessionOptions): Promise<AgentSession> {
  const { provider, sessionId, ...sessionOptions } = options;
  const adapter = await getAdapter(provider);
  return adapter.createSession({ ...sessionOptions, resume: sessionId });
}

/**
 * Probe the machine for every registered provider: installed, version, auth.
 * Side-effect free — safe to call at app startup.
 */
export async function detectProviders(
  providers?: ProviderId[],
): Promise<ProviderStatus[]> {
  const ids = providers ?? registeredProviders();
  return Promise.all(
    ids.map(async (id): Promise<ProviderStatus> => {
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
    }),
  );
}
