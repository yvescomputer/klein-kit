import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { CodexJsonRpcClient } from "../providers/codex/protocol.js";
import { currentPlatform, environmentValue, mergeEnvironment, pathForPlatform, userHome } from "../internal/platform.js";
import { runCommand } from "../internal/process.js";
import type { ProviderId } from "../types/provider.js";
import type { PlanUsage, UsageSpend, UsageWindow } from "./types.js";

/**
 * Each provider's plan meter, read the way its own CLI reads it: Claude
 * Code's OAuth usage endpoint, Codex's app server, Cursor's dashboard RPCs.
 * Nothing here refreshes or rewrites a token: the agents own their sign-ins,
 * and a refresh that rotated one would sign the agent out.
 */

type Json = Record<string, unknown>;

interface Context {
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  platform: NodeJS.Platform;
}

const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const record = (value: unknown): Json => (isRecord(value) ? value : {});
const num = (value: unknown): number | undefined => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  // Protobuf JSON writes 64-bit integers as strings.
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return undefined;
};
const str = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

function failed(message: string): PlanUsage {
  return { state: "error", windows: [], spend: [], message };
}

function signedOut(message: string): PlanUsage {
  return { state: "signed-out", windows: [], spend: [], message };
}

function errorText(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return "The request timed out.";
    return error.message;
  }
  return String(error);
}

export function home(context: Context): string {
  return userHome({ platform: context.platform, env: context.env, home: homedir });
}

async function readJson(path: string): Promise<Json | undefined> {
  try {
    return record(JSON.parse(await readFile(path, "utf8")));
  } catch {
    return undefined;
  }
}

/** A macOS keychain item's secret, as the agents store their sign-ins there. */
async function keychain(service: string, context: Context): Promise<string | undefined> {
  if (context.platform !== "darwin") return undefined;
  const result = await runCommand("security", ["find-generic-password", "-s", service, "-w"], {
    env: context.env,
    timeoutMs: 5_000,
  });
  return result?.code === 0 ? result.stdout.trim() || undefined : undefined;
}

/** A window's length in words: 300 minutes is the 5-hour limit, 10080 the weekly one. */
export function windowLabel(minutes: number | undefined): string {
  if (minutes === undefined) return "Limit";
  if (minutes === 10_080) return "Weekly limit";
  if (minutes % 1_440 === 0) return `${minutes / 1_440}-day limit`;
  if (minutes % 60 === 0) return `${minutes / 60}-hour limit`;
  return `${minutes}-minute limit`;
}

const titleCase = (text: string): string =>
  text
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((word) => word[0]!.toUpperCase() + word.slice(1))
    .join(" ");

async function fetchJson(url: string, init: RequestInit, context: Context): Promise<{ status: number; body: unknown }> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(context.timeoutMs) });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON: an error page, kept as text for the message.
  }
  return { status: response.status, body };
}

// ── Claude Code ──────────────────────────────────────────────────────────

const CLAUDE_KINDS: Record<string, { id: string; label: string; minutes?: number }> = {
  session: { id: "five_hour", label: "5-hour limit", minutes: 300 },
  weekly_all: { id: "seven_day", label: "Weekly limit", minutes: 10_080 },
};

/** "max" on the 20x tier is "Max 20x", as claude.ai names it. */
export function claudePlanName(subscription: string | undefined, tier: string | undefined): string | undefined {
  if (subscription === undefined) return undefined;
  const multiple = /(\d+x)$/i.exec(tier ?? "")?.[1];
  return `${titleCase(subscription)}${multiple !== undefined ? ` ${multiple.toLowerCase()}` : ""}`;
}

/** The OAuth usage endpoint's reply as windows. The `limits` list is the current shape; the named fields came first. */
export function claudeWindows(body: Json): UsageWindow[] {
  const resets = (value: unknown): number | undefined => {
    const at = typeof value === "string" ? Date.parse(value) : NaN;
    return Number.isFinite(at) ? at : undefined;
  };
  const limits = Array.isArray(body["limits"]) ? body["limits"].filter(isRecord) : [];
  if (limits.length > 0) {
    return limits.flatMap((limit, index): UsageWindow[] => {
      const percent = num(limit["percent"]);
      if (percent === undefined) return [];
      const kind = str(limit["kind"]) ?? `limit_${index}`;
      const known = CLAUDE_KINDS[kind];
      const scope = record(limit["scope"]);
      const scoped = str(record(scope["model"])["display_name"]) ?? str(record(scope["surface"])["display_name"]);
      const group = str(limit["group"]);
      const label = known?.label
        ?? (group === "weekly" ? `Weekly limit${scoped !== undefined ? ` (${scoped})` : ""}` : `${titleCase(kind)}${scoped !== undefined ? ` (${scoped})` : ""}`);
      const resetsAt = resets(limit["resets_at"]);
      const minutes = known?.minutes ?? (group === "weekly" ? 10_080 : undefined);
      return [{
        id: scoped !== undefined ? `${kind}:${scoped}` : (known?.id ?? kind),
        label,
        usedPercent: percent,
        ...(resetsAt !== undefined ? { resetsAt } : {}),
        ...(minutes !== undefined ? { windowMinutes: minutes } : {}),
      }];
    });
  }
  const named: Array<[string, string, number]> = [
    ["five_hour", "5-hour limit", 300],
    ["seven_day", "Weekly limit", 10_080],
    ["seven_day_opus", "Weekly limit (Opus)", 10_080],
    ["seven_day_sonnet", "Weekly limit (Sonnet)", 10_080],
  ];
  return named.flatMap(([id, label, minutes]): UsageWindow[] => {
    const window = body[id];
    if (!isRecord(window)) return [];
    const percent = num(window["utilization"]);
    if (percent === undefined) return [];
    const resetsAt = resets(window["resets_at"]);
    return [{ id, label, usedPercent: percent, windowMinutes: minutes, ...(resetsAt !== undefined ? { resetsAt } : {}) }];
  });
}

/** Extra usage (pay-as-you-go past the plan), in the account's currency's minor units. */
export function claudeSpend(body: Json): UsageSpend[] {
  const extra = record(body["extra_usage"]);
  if (extra["is_enabled"] !== true) return [];
  const scale = 10 ** (num(extra["decimal_places"]) ?? 2);
  const used = num(extra["used_credits"]);
  const limit = num(extra["monthly_limit"]);
  if (used === undefined) return [];
  return [{
    label: "Extra usage this month",
    used: used / scale,
    ...(limit !== undefined ? { limit: limit / scale } : {}),
    ...(str(extra["currency"]) !== undefined ? { currency: str(extra["currency"])!.toUpperCase() } : {}),
  }];
}

export async function claudePlan(context: Context): Promise<PlanUsage> {
  if (environmentValue(context.env, "ANTHROPIC_API_KEY", context.platform) && !environmentValue(context.env, "CLAUDE_CODE_OAUTH_TOKEN", context.platform)) {
    return { state: "none", windows: [], spend: [], message: "Claude Code uses an API key here, billed per token in the Claude Console." };
  }
  const path = pathForPlatform(context.platform);
  const configDir = environmentValue(context.env, "CLAUDE_CONFIG_DIR", context.platform) || path.join(home(context), ".claude");
  let stored = await readJson(path.join(configDir, ".credentials.json"));
  if (stored === undefined) {
    const explicit = environmentValue(context.env, "CLAUDE_CONFIG_DIR", context.platform);
    const service = explicit ? `Claude Code-credentials-${createHash("sha256").update(configDir).digest("hex").slice(0, 8)}` : "Claude Code-credentials";
    const secret = await keychain(service, context);
    try {
      stored = secret !== undefined ? record(JSON.parse(secret)) : undefined;
    } catch {
      stored = undefined;
    }
  }
  const oauth = record(stored?.["claudeAiOauth"]);
  const token = environmentValue(context.env, "CLAUDE_CODE_OAUTH_TOKEN", context.platform) || str(oauth["accessToken"]);
  if (token === undefined) {
    if (environmentValue(context.env, "ANTHROPIC_API_KEY", context.platform)) {
      return { state: "none", windows: [], spend: [], message: "Claude Code uses an API key here, billed per token in the Claude Console." };
    }
    return signedOut("Not signed in to a Claude plan. Run claude and /login.");
  }
  const plan = claudePlanName(str(oauth["subscriptionType"]), str(oauth["rateLimitTier"]));
  const expiresAt = num(oauth["expiresAt"]);
  if (!environmentValue(context.env, "CLAUDE_CODE_OAUTH_TOKEN", context.platform) && expiresAt !== undefined && expiresAt < Date.now()) {
    return { ...signedOut("Claude Code's sign-in has expired. It renews the next time Claude Code runs."), ...(plan ? { plan } : {}) };
  }
  try {
    const { status, body } = await fetchJson(
      "https://api.anthropic.com/api/oauth/usage",
      { headers: { authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20", accept: "application/json" } },
      context,
    );
    if (status === 401 || status === 403) {
      return { ...signedOut("Claude didn't accept the sign-in. Run claude and /login."), ...(plan ? { plan } : {}) };
    }
    if (status !== 200 || !isRecord(body)) return failed(`Claude answered ${status}.`);
    return { state: "ok", ...(plan ? { plan } : {}), windows: claudeWindows(body), spend: claudeSpend(body) };
  } catch (error) {
    return failed(errorText(error));
  }
}

// ── Codex ────────────────────────────────────────────────────────────────

const CODEX_PLANS: Record<string, string> = {
  prolite: "Pro Lite",
  plus: "Plus",
  pro: "Pro",
  free: "Free",
  team: "Team",
  business: "Business",
  enterprise: "Enterprise",
  edu: "Edu",
};

export function codexPlanName(planType: string | undefined): string | undefined {
  if (planType === undefined || planType === "unknown") return undefined;
  return CODEX_PLANS[planType.toLowerCase()] ?? titleCase(planType);
}

/** `account/rateLimits/read` as windows and credits. */
export function codexUsage(result: Json): Pick<PlanUsage, "windows" | "spend"> & { plan?: string } {
  const byId = record(result["rateLimitsByLimitId"]);
  const snapshots = Object.keys(byId).length > 0 ? Object.values(byId).filter(isRecord) : [record(result["rateLimits"])];
  const windows: UsageWindow[] = [];
  const spend: UsageSpend[] = [];
  let plan: string | undefined;
  for (const snapshot of snapshots) {
    const limitId = str(snapshot["limitId"]) ?? "codex";
    // The main bucket is unnamed; a model's own bucket carries its name.
    const suffix = str(snapshot["limitName"]);
    plan ??= codexPlanName(str(snapshot["planType"]));
    for (const slot of ["primary", "secondary"] as const) {
      const window = snapshot[slot];
      if (!isRecord(window)) continue;
      const percent = num(window["usedPercent"]);
      if (percent === undefined) continue;
      const minutes = num(window["windowDurationMins"]);
      const resets = num(window["resetsAt"]);
      windows.push({
        id: `${limitId}:${slot}`,
        label: `${windowLabel(minutes)}${suffix !== undefined ? ` (${suffix})` : ""}`,
        usedPercent: percent,
        ...(resets !== undefined ? { resetsAt: resets < 1e12 ? resets * 1000 : resets } : {}),
        ...(minutes !== undefined ? { windowMinutes: minutes } : {}),
      });
    }
    const credits = record(snapshot["credits"]);
    const balance = num(credits["balance"]);
    if (spend.length === 0 && credits["hasCredits"] === true && balance !== undefined) {
      spend.push({ label: "Credits left", used: balance, currency: "credits", balance: true });
    }
  }
  // Shorter windows first, as the limits bite in that order.
  windows.sort((a, b) => (a.windowMinutes ?? Infinity) - (b.windowMinutes ?? Infinity));
  return { windows, spend, ...(plan !== undefined ? { plan } : {}) };
}

export async function codexPlan(binary: string, context: Context): Promise<PlanUsage> {
  let client: CodexJsonRpcClient | undefined;
  try {
    client = CodexJsonRpcClient.spawn(binary, { cwd: home(context), env: mergeEnvironment([context.env]) });
    const exited = new Promise<never>((_resolve, reject) => {
      client!.onExit((error, details) => reject(new Error(details?.stderr?.trim() || error || "Codex exited.")));
    });
    const ask = (method: string, params?: unknown) =>
      Promise.race([client!.request(method, params, context.timeoutMs), exited]);
    await ask("initialize", { clientInfo: { name: "klein-kit", title: "Klein Kit", version: "1.5.0-next.0" } });
    client.notify("initialized");
    const account = record(await ask("account/read", {}));
    const kind = str(record(account["account"])["type"]);
    if (kind === undefined) return signedOut("Not signed in to Codex. Run codex login.");
    if (kind === "apiKey") {
      return { state: "none", windows: [], spend: [], message: "Codex uses an API key here, billed per token by the OpenAI Platform." };
    }
    const usage = codexUsage(record(await ask("account/rateLimits/read")));
    const plan = usage.plan ?? codexPlanName(str(record(account["account"])["planType"]));
    return { state: "ok", windows: usage.windows, spend: usage.spend, ...(plan !== undefined ? { plan } : {}) };
  } catch (error) {
    return failed(errorText(error));
  } finally {
    await client?.close().catch(() => undefined);
  }
}

// ── Cursor ───────────────────────────────────────────────────────────────

/** Where cursor-agent keeps its sign-in: a file, or on macOS the keychain. */
async function cursorToken(context: Context): Promise<string | undefined> {
  const path = pathForPlatform(context.platform);
  const file = context.platform === "win32"
    ? path.join(environmentValue(context.env, "APPDATA", context.platform) || path.join(home(context), "AppData", "Roaming"), "Cursor", "auth.json")
    : context.platform === "darwin"
      ? path.join(home(context), ".cursor", "auth.json")
      : path.join(environmentValue(context.env, "XDG_CONFIG_HOME", context.platform) || path.join(home(context), ".config"), "cursor", "auth.json");
  return str((await readJson(file))?.["accessToken"]) ?? (await keychain("cursor-access-token", context));
}

function jwtExpiry(token: string): number | undefined {
  try {
    const payload = record(JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")));
    const exp = num(payload["exp"]);
    return exp !== undefined ? exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/** GetCurrentPeriodUsage, GetPlanInfo and GetHardLimit, read the way cursor-agent's /usage reads them. */
export function cursorUsage(current: Json, planInfo: Json, hardLimit: Json | undefined): Omit<PlanUsage, "state"> {
  const info = record(planInfo["planInfo"]);
  const plan = str(info["planName"]);
  const end = num(current["billingCycleEnd"]) || num(info["billingCycleEnd"]);
  const resetsAt = end !== undefined && end > 0 ? end : undefined;
  const reset = resetsAt !== undefined ? { resetsAt } : {};
  const windows: UsageWindow[] = [];
  const usage = current["planUsage"];
  if (isRecord(usage)) {
    const included = num(usage["includedSpend"]) ?? 0;
    const limit = num(usage["limit"]) ?? 0;
    const total = num(usage["totalPercentUsed"]) ?? (limit > 0 ? (included / limit) * 100 : 0);
    windows.push({ id: "included", label: "Included usage", usedPercent: total, ...reset });
    const auto = num(usage["autoPercentUsed"]);
    const api = num(usage["apiPercentUsed"]);
    if (auto !== undefined) windows.push({ id: "auto", label: "Auto", usedPercent: auto, ...reset });
    if (api !== undefined) windows.push({ id: "api", label: "Named models", usedPercent: api, ...reset });
  }
  const spend: UsageSpend[] = [];
  const limits = record(current["spendLimitUsage"]);
  const used = (num(limits["individualUsed"]) ?? 0) / 100;
  const individual = num(limits["individualLimit"]);
  const hard = hardLimit !== undefined && hardLimit["noUsageBasedAllowed"] !== true ? num(hardLimit["hardLimit"]) : undefined;
  const cap = individual !== undefined && individual > 0
    ? individual / 100
    : hard !== undefined && hard > 0 && hard < 2_147_483_647 ? hard : undefined;
  if (used > 0 || cap !== undefined) spend.push({ label: "On-demand this cycle", used, ...(cap !== undefined ? { limit: cap } : {}) });
  return {
    ...(plan !== undefined ? { plan } : {}),
    windows,
    spend,
    ...(windows.length === 0 ? { message: "Cursor shows this plan's usage on its dashboard only." } : {}),
  };
}

export async function cursorPlan(context: Context): Promise<PlanUsage> {
  if (environmentValue(context.env, "CURSOR_API_KEY", context.platform) && !environmentValue(context.env, "CURSOR_ACCESS_TOKEN", context.platform)) {
    return { state: "none", windows: [], spend: [], message: "Cursor API keys do not expose plan limits. Check this account in the Cursor dashboard." };
  }
  const token = environmentValue(context.env, "CURSOR_ACCESS_TOKEN", context.platform) || (await cursorToken(context));
  if (token === undefined) return signedOut("Not signed in to Cursor. Run cursor-agent login.");
  const expiry = jwtExpiry(token);
  if (expiry !== undefined && expiry < Date.now()) {
    return signedOut("Cursor's sign-in has expired. It renews the next time cursor-agent runs.");
  }
  const endpoint = (environmentValue(context.env, "CURSOR_API_ENDPOINT", context.platform) || "https://api2.cursor.sh").replace(/\/+$/, "");
  const call = (method: string) =>
    fetchJson(
      `${endpoint}/aiserver.v1.DashboardService/${method}`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "connect-protocol-version": "1" },
        body: "{}",
      },
      context,
    );
  try {
    const [current, planInfo, hardLimit] = await Promise.all([
      call("GetCurrentPeriodUsage"),
      call("GetPlanInfo").catch(() => undefined),
      call("GetHardLimit").catch(() => undefined),
    ]);
    if (current.status === 401 || current.status === 403) return signedOut("Cursor didn't accept the sign-in. Run cursor-agent login.");
    if (current.status !== 200 || !isRecord(current.body)) return failed(`Cursor answered ${current.status}.`);
    const ok = (reply: typeof planInfo) => (reply?.status === 200 && isRecord(reply.body) ? reply.body : undefined);
    return { state: "ok", ...cursorUsage(current.body, ok(planInfo) ?? {}, ok(hardLimit)) };
  } catch (error) {
    return failed(errorText(error));
  }
}

export type { Context as PlanContext };

/** When an account that ran into its limit can be used again. Undefined where the provider doesn't say. */
export async function planResetsAt(provider: ProviderId, env: NodeJS.ProcessEnv, binary: string | undefined, timeoutMs: number): Promise<number | undefined> {
  const context: Context = { env, timeoutMs, platform: currentPlatform.platform };
  const plan = provider === "claude" ? await claudePlan(context)
    : provider === "codex" && binary !== undefined ? await codexPlan(binary, context) : undefined;
  const spent = (plan?.windows ?? []).filter((window) => window.usedPercent >= 100)
    .flatMap((window) => window.resetsAt !== undefined && window.resetsAt > Date.now() ? [window.resetsAt] : []);
  return spent.length > 0 ? Math.max(...spent) : undefined;
}
