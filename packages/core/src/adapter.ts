import type { AgentSession, SessionOptions } from "./types/session.js";
import type { ProviderCapabilities, ProviderId, ProviderStatus } from "./types/provider.js";

/**
 * The SPI each provider adapter implements. Everything user-facing goes
 * through {@link AgentSession}; adapters only translate.
 *
 * Adapter contract:
 * - Every native message becomes at least one normalized event, with the
 *   native payload on `raw`. Unmappable messages become `unknown` events.
 * - Detection must be side-effect free (no sessions started, no quota used).
 * - `resume` receives the provider's own persistent session/thread id.
 */
export interface ProviderAdapter {
  readonly id: ProviderId;
  readonly capabilities: ProviderCapabilities;
  detect(): Promise<ProviderStatus>;
  createSession(options: SessionOptions & { resume?: string }): Promise<AgentSession>;
}

type AdapterLoader = () => Promise<ProviderAdapter>;

const loaders = new Map<ProviderId, AdapterLoader>();
const cache = new Map<ProviderId, Promise<ProviderAdapter>>();

/** Register a lazy adapter loader. Called by the built-in providers module. */
export function registerAdapter(id: ProviderId, loader: AdapterLoader): void {
  loaders.set(id, loader);
  cache.delete(id);
}

export function getAdapter(id: ProviderId): Promise<ProviderAdapter> {
  const loader = loaders.get(id);
  if (!loader) throw new Error(`no adapter registered for provider "${id}"`);
  let adapter = cache.get(id);
  if (!adapter) {
    adapter = loader();
    cache.set(id, adapter);
  }
  return adapter;
}

export function registeredProviders(): ProviderId[] {
  return [...loaders.keys()];
}
