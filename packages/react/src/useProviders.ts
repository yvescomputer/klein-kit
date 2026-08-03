import { useCallback, useEffect, useState } from "react";
import { detectProviders } from "@klein-kit/core";
import type { ProviderId, ProviderStatus } from "@klein-kit/core";
import { describe } from "./store.js";

export interface UseProvidersResult {
  providers: ProviderStatus[];
  /** Installed and not known to be logged out — the sensible menu contents. */
  available: ProviderStatus[];
  loading: boolean;
  error: string | undefined;
  refresh: () => void;
}

/**
 * Probe the machine for installed coding agents. Detection is side-effect
 * free, so this is safe to run on mount to populate a provider picker.
 */
export function useProviders(only?: ProviderId[]): UseProvidersResult {
  const [providers, setProviders] = useState<ProviderStatus[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | undefined>(undefined);
  const [nonce, setNonce] = useState(0);

  const key = only?.join(",");
  useEffect(() => {
    let disposed = false;
    setLoading(true);
    void detectProviders(key ? (key.split(",") as ProviderId[]) : undefined).then(
      (result) => {
        if (disposed) return;
        setProviders(result);
        setError(undefined);
        setLoading(false);
      },
      (cause: unknown) => {
        if (disposed) return;
        setError(describe(cause));
        setLoading(false);
      },
    );
    return () => {
      disposed = true;
    };
  }, [key, nonce]);

  const refresh = useCallback(() => setNonce((n) => n + 1), []);

  return {
    providers,
    available: providers.filter((p) => p.installed && p.authenticated !== false),
    loading,
    error,
    refresh,
  };
}
