import { detectProviders } from "@klein-kit/core";
import type { ProviderId } from "@klein-kit/core";
import type { StepDefinition, StepRole } from "./types.js";

/**
 * Preference order per role for "auto" agent selection. Reviews prefer a
 * different provider than the one that produced the work, so the review is
 * genuinely independent.
 */
const ROLE_PREFERENCES: Record<StepRole, ProviderId[]> = {
  plan: ["claude", "codex", "opencode", "cursor", "pi"],
  implement: ["codex", "claude", "opencode", "cursor", "pi"],
  review: ["claude", "codex", "opencode", "pi", "cursor"],
  verify: ["codex", "claude", "opencode", "cursor", "pi"],
  custom: ["claude", "codex", "opencode", "cursor", "pi"],
};

let installedCache: Promise<ProviderId[]> | undefined;

async function installedProviders(): Promise<ProviderId[]> {
  installedCache ??= detectProviders().then((statuses) =>
    statuses.filter((s) => s.installed && s.authenticated !== false).map((s) => s.provider),
  );
  return installedCache;
}

/** Test hook / cache reset. */
export function resetProviderCache(): void {
  installedCache = undefined;
}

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
  const ranked = ROLE_PREFERENCES[step.role].filter((p) => available.includes(p));
  const pool = ranked.length > 0 ? ranked : available;
  const independent = pool.filter((p) => p !== options.avoid);
  return (independent[0] ?? pool[0]) as ProviderId;
}
