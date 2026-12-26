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
 * - `resume` receives the provider's own persistent session/thread id;
 *   with `fork`, the session starts from a copy of it (only adapters whose
 *   capabilities say `fork: "native"` are asked to).
 */
export interface ProviderAdapter {
  readonly id: ProviderId;
  readonly capabilities: ProviderCapabilities;
  detect(): Promise<ProviderStatus>;
  createSession(options: SessionOptions & { resume?: string; fork?: boolean }): Promise<AgentSession>;
}

type AdapterLoader = () => Promise<ProviderAdapter>;

const loaders = new Map<ProviderId, AdapterLoader>();
const cache = new Map<ProviderId, Promise<ProviderAdapter>>();
const registerListeners = new Set<(id: ProviderId) => void>();

/** Internal hook notified when an adapter loader is replaced. */
export function onAdapterRegistered(listener: (id: ProviderId) => void): () => void {
  registerListeners.add(listener);
  return () => registerListeners.delete(listener);
}

/** Register a lazy adapter loader. Called by the built-in providers module. */
export function registerAdapter(id: ProviderId, loader: AdapterLoader): void {
  loaders.set(id, loader);
  cache.delete(id);
  for (const listener of registerListeners) listener(id);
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
