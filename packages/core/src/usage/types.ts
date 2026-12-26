import type { ProviderAccount } from "../accounts.js";
import type { ProviderId } from "../types/provider.js";

/** One plan window the provider meters, such as Claude's 5-hour limit or Codex's weekly one. */
export interface UsageWindow {
  /** Stable within a provider (e.g. "five_hour", "primary"). */
  id: string;
  /** In words, e.g. "5-hour limit", "Weekly limit (Fable)". */
  label: string;
  usedPercent: number;
  /** When the window resets, in epoch milliseconds. */
  resetsAt?: number;
  windowMinutes?: number;
}

/** Money spent beyond, or instead of, the plan's windows: on-demand usage, credits. */
export interface UsageSpend {
  label: string;
  /** In `currency`, which defaults to USD. */
  used: number;
  limit?: number;
  currency?: string;
  /** The balance is all there is (prepaid credits): `used` is what's left. */
  balance?: boolean;
}

export type PlanUsageState =
  /** The provider answered. */
  | "ok"
  /** No credentials, or they expired: signing in again in the agent fixes it. */
  | "signed-out"
  /** The agent has no plan of its own to meter (it bills through other providers). */
  | "none"
  | "error";

/** What the provider says about the account's plan right now. */
export interface PlanUsage {
  state: PlanUsageState;
  /** The plan's name as the provider sells it ("Max 20x", "Pro"). */
  plan?: string;
  windows: UsageWindow[];
  spend: UsageSpend[];
  /** Why the plan couldn't be read, or what to do about it. */
  message?: string;
}

/** One local day's tokens, from the agent's own session logs. */
export interface DailyActivity {
  /** YYYY-MM-DD in local time. */
  day: string;
  /** Uncached input. */
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Only where the agent records it (OpenCode, Pi). */
  costUSD?: number;
}

export interface LocalActivity {
  /** Days with any use, oldest first. Days without use are left out. */
  days: DailyActivity[];
  /** Sessions with any use in the period. */
  sessions: number;
  /** Whether the agent records costs, so a missing cost means $0, not unknown. */
  hasCost: boolean;
}

export interface AccountUsage {
  account: ProviderAccount;
  plan: PlanUsage;
}

export interface ProviderUsage {
  accounts?: AccountUsage[];
  provider: ProviderId;
  installed: boolean;
  plan: PlanUsage;
  /** Undefined when the agent keeps no logs Klein can read, or none in the period. */
  activity?: LocalActivity;
  /** Epoch milliseconds. */
  fetchedAt: number;
}

/**
 * One piece of a provider's usage as it comes in: whether it's installed
 * first, then its plan and its activity, each on its own as soon as it's
 * read. `activity: null` means the logs were read and hold nothing.
 */
export interface ProviderUsageUpdate {
  accounts?: AccountUsage[];
  provider: ProviderId;
  installed?: boolean;
  plan?: PlanUsage;
  activity?: LocalActivity | null;
}

export interface FetchUsageOptions {
  /** Defaults to every built-in provider. */
  providers?: ProviderId[];
  /** False leaves the agents' logs unread, for when only the plans matter. */
  activity?: boolean;
  /** A file to keep the logs' token counts in, so the next process reads only what was added. */
  cacheFile?: string;
  /** How many days of local activity to read, today included. Default 30. */
  days?: number;
  env?: NodeJS.ProcessEnv;
  /** Per provider, for the network and the agent's own process. Default 15s. */
  timeoutMs?: number;
  /** Called with each piece as it's read, so a page can show it before the slowest provider answers. */
  onUpdate?: (update: ProviderUsageUpdate) => void;
}
