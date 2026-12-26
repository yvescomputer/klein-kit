import { accountEnvironment, providerAccounts } from "../accounts.js";
import { detectProviders } from "../create.js";
import { currentPlatform } from "../internal/platform.js";
import { PROVIDER_IDS, type ProviderId } from "../types/provider.js";
import {
  antigravityActivity,
  claudeActivity,
  codexActivity,
  loadScans,
  opencodeActivity,
  piActivity,
  saveScans,
  type ActivityContext,
} from "./activity.js";
import { claudePlan, codexPlan, cursorPlan, type PlanContext } from "./plans.js";
import type { FetchUsageOptions, LocalActivity, PlanUsage, ProviderUsage, ProviderUsageUpdate } from "./types.js";

export type {
  AccountUsage,
  DailyActivity,
  FetchUsageOptions,
  LocalActivity,
  PlanUsage,
  PlanUsageState,
  ProviderUsage,
  ProviderUsageUpdate,
  UsageSpend,
  UsageWindow,
} from "./types.js";

const NO_PLAN: Record<string, string> = {
  opencode: "OpenCode bills through the model providers you connect to it; their own plans meter it.",
  pi: "Pi bills through the model providers you sign in to; their own plans meter it.",
  antigravity: "Antigravity's CLI doesn't report plan usage.",
};

function plan(provider: ProviderId, path: string | undefined, context: PlanContext): Promise<PlanUsage> {
  switch (provider) {
    case "claude":
      return claudePlan(context);
    case "codex":
      return path !== undefined
        ? codexPlan(path, context)
        : Promise.resolve({ state: "error", windows: [], spend: [], message: "Codex isn't installed." });
    case "cursor":
      return cursorPlan(context);
    default:
      return Promise.resolve({ state: "none", windows: [], spend: [], ...(NO_PLAN[provider] ? { message: NO_PLAN[provider] } : {}) });
  }
}

function activity(provider: ProviderId, context: ActivityContext): Promise<LocalActivity | undefined> {
  switch (provider) {
    case "claude":
      return claudeActivity(context);
    case "codex":
      return codexActivity(context);
    case "pi":
      return piActivity(context);
    case "opencode":
      return opencodeActivity(context);
    case "antigravity":
      return antigravityActivity(context);
    default:
      // cursor-agent keeps its transcripts without token counts.
      return Promise.resolve(undefined);
  }
}

function within<T>(work: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    work.finally(() => clearTimeout(timer)),
    new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(fallback), timeoutMs);
    }),
  ]);
}

/** The first local midnight of a period `days` long that ends today. */
export function periodStart(days: number, now = Date.now()): number {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - (days - 1));
  return start.getTime();
}

/**
 * Every provider's usage at once: the plan's windows and spend as the
 * provider reports them right now, and the period's tokens from the agent's
 * own logs on this machine. Providers answer independently; one that fails
 * says why in its `plan.message` and never holds up the others.
 */
export async function fetchUsage(options: FetchUsageOptions = {}): Promise<ProviderUsage[]> {
  const providers = options.providers ?? [...PROVIDER_IDS];
  const env = options.env ?? currentPlatform.env;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const planContext: PlanContext = { env, timeoutMs, platform: currentPlatform.platform };
  const activityContext: ActivityContext = { env, platform: currentPlatform.platform, since: periodStart(options.days ?? 30) };
  const report = (update: ProviderUsageUpdate) => {
    try {
      options.onUpdate?.(update);
    } catch {
      // A listener's failure is its own; the fetch goes on.
    }
  };
  const { cacheFile } = options;
  const loaded = cacheFile !== undefined && options.activity !== false ? loadScans(cacheFile) : Promise.resolve();
  const usage = Promise.all(
    providers.map(async (provider): Promise<ProviderUsage> => {
      // Logs outlive an uninstalled agent, so they're read without waiting to know whether it's there.
      const local = options.activity === false ? undefined : loaded.then(() => activity(provider, activityContext))
        .catch(() => undefined)
        .then((found) => {
          report({ provider, activity: found ?? null });
          return found;
        });
      const planUsage = detectProviders([provider]).then(async ([status]) => {
        const installed = status?.installed === true;
        report({ provider, installed });
        const accounts = await providerAccounts(provider);
        const usage = await Promise.all(accounts.map(async (stored) => {
          const { env: _env, ...account } = stored;
          const context = account.id === "default" ? planContext : { ...planContext, env: accountEnvironment(stored, env) };
          const read: PlanUsage = installed
            ? await within(plan(provider, status?.path, context), timeoutMs + 5_000, {
              state: "error", windows: [], spend: [], message: "The provider did not answer in time.",
            } satisfies PlanUsage).catch((error: unknown): PlanUsage => ({
              state: "error", windows: [], spend: [], message: error instanceof Error ? error.message : String(error),
            }))
            : { state: "none", windows: [], spend: [] };
          if (account.id === "default") report({ provider, plan: read });
          return { account, plan: read };
        }));
        report({ provider, accounts: usage });
        return { installed, plan: usage[0]!.plan, accounts: usage };
      });
      const [{ installed, plan: read, accounts }, found] = await Promise.all([planUsage, local]);
      return {
        provider,
        installed,
        accounts,
        plan: read,
        ...(found !== undefined ? { activity: found } : {}),
        fetchedAt: Date.now(),
      };
    }),
  );
  // Best effort, and nobody waits for it: without it the next process reads the logs again.
  if (cacheFile !== undefined && options.activity !== false) {
    void usage.then(() => saveScans(cacheFile, activityContext.since)).catch(() => undefined);
  }
  return usage;
}
