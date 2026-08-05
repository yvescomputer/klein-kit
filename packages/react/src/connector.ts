import { createAgent, detectProviders, resumeSession } from "@klein-kit/core";
import type {
  AgentSession,
  CreateAgentOptions,
  ProviderId,
  ProviderStatus,
  ResumeSessionOptions,
} from "@klein-kit/core";

/**
 * Where sessions come from. The default runs agents in this process via
 * @klein-kit/core; a `KleinClient` from @klein-kit/client satisfies this
 * interface as-is, so `connector: client` drives agents on a remote
 * @klein-kit/server instead — same hooks, same UI.
 *
 * Keep the connector referentially stable across renders (a KleinClient
 * instance is; an inline object literal is not) — changing it restarts the
 * session, like changing `provider`.
 */
export interface SessionConnector {
  createAgent(options: CreateAgentOptions): Promise<AgentSession>;
  resumeSession(options: ResumeSessionOptions): Promise<AgentSession>;
  /** Optional; lets useProviders() probe through the same connector. */
  detect?(providers?: ProviderId[]): Promise<ProviderStatus[]>;
}

/** Runs agents in this process — the default when no connector is given. */
export const localConnector: SessionConnector = {
  createAgent,
  resumeSession,
  detect: (providers) => detectProviders(providers),
};
