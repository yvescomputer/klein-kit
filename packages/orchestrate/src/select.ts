import { detectProviders } from "@klein-kit/core";
import type { ProviderId } from "@klein-kit/core";
import type { StepDefinition, StepRole } from "./types.js";

/**
 * Preference order per role for "auto" agent selection. Reviews prefer a
 * different provider than the one that produced the work, so the review is
 * genuinely independent.
 */
const ROLE_PREFERENCES: Record<StepRole, ProviderId[]> = {
  plan: ["claude", "codex", "opencode", "cursor", "pi", "antigravity"],
  implement: ["codex", "claude", "opencode", "cursor", "pi", "antigravity"],
  review: ["claude", "codex", "opencode", "pi", "cursor", "antigravity"],
  verify: ["codex", "claude", "opencode", "cursor", "pi", "antigravity"],
  custom: ["claude", "codex", "opencode", "cursor", "pi", "antigravity"],
};

/**
 * Installed, signed-in providers, probed fresh on every call: a run memoizes
 * it for its own steps, so an agent set up (or signed out) between runs is
 * seen by the next one.
 */
export async function installedProviders(): Promise<ProviderId[]> {
  const statuses = await detectProviders();
  return statuses.filter((s) => s.installed && s.authenticated !== false).map((s) => s.provider);
}

/** @deprecated Detection is no longer cached across runs; kept for compatibility. */
export function resetProviderCache(): void {}

export async function selectAgent(
  step: StepDefinition,
  options: {
    allowed?: ProviderId[];
    /** Provider that produced the step under review, for independence. */
    avoid?: ProviderId;
  } = {},
): Promise<ProviderId> {
  if (step.agent !== "auto") return step.agent.provider;
  const available = options.allowed ?? (await installedProviders());
  if (available.length === 0) {
    throw new Error("no installed coding agents available for auto selection");
  }
  const availableSet = new Set(available);
  const prefs = ROLE_PREFERENCES[step.role];
  let fallback: ProviderId | undefined;
  for (let i = 0; i < prefs.length; i++) {
    const provider = prefs[i]!;
    if (!availableSet.has(provider)) continue;
    if (provider !== options.avoid) return provider;
    fallback ??= provider;
  }
  if (fallback !== undefined) return fallback;
  for (let i = 0; i < available.length; i++) {
    if (available[i] !== options.avoid) return available[i]!;
  }
  return available[0] as ProviderId;
}
