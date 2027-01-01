import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { accountEnvironment, accountLimits, accountPreferences, GEMINI_DIR, providerAccounts, updateProviderAccount, type ProviderAccount, type StoredProviderAccount } from "./accounts.js";
import { detectProviders } from "./create.js";
import { currentPlatform, mergeEnvironment, userHome } from "./internal/platform.js";
import { runCommand } from "./internal/process.js";
import type { ProviderId } from "./types/provider.js";

/** Who an account is signed in as. `signedIn` is undefined where its CLI wouldn't say. */
export interface AccountIdentity {
  signedIn?: boolean;
  email?: string;
  /** Claude's organization or ChatGPT's workspace: one address can have several, each with limits of its own. */
  plan?: string;
}

const TIMEOUT_MS = 10_000;
const EMAIL_RE = /[^\s"'<>()[\],:;]+@[^\s"'<>()[\],:;]+\.[a-z]{2,}/i;

function parse(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}
const found = (signedIn: unknown, email: unknown, plan?: unknown): AccountIdentity => ({
  ...(typeof signedIn === "boolean" ? { signedIn } : {}),
  ...(signedIn !== false && typeof email === "string" && EMAIL_RE.test(email) ? { email: EMAIL_RE.exec(email)![0] } : {}),
  ...(signedIn !== false && typeof plan === "string" && plan !== "" ? { plan } : {}),
});

/** The address in Codex's ID token: read, never checked, and only ever shown. */
function tokenEmail(token: unknown): unknown {
  const body = typeof token === "string" ? token.split(".")[1] : undefined;
  return body !== undefined ? parse(Buffer.from(body, "base64url").toString("utf8"))["email"] : undefined;
}

async function readIdentity(account: StoredProviderAccount, binary: string, base: NodeJS.ProcessEnv): Promise<AccountIdentity> {
  const env = mergeEnvironment([account.id === "default" ? base : accountEnvironment(account, base)]);
  const run = (args: string[]) => runCommand(binary, args, { env, timeoutMs: TIMEOUT_MS });
  switch (account.provider) {
    case "claude": {
      // Leaves with 1 when signed out and still prints its answer.
      const answer = parse((await run(["auth", "status", "--json"]))?.stdout ?? "");
      return found(answer["loggedIn"], answer["email"], answer["orgId"]);
    }
    case "codex": {
      const home = env["CODEX_HOME"] || join(userHome({ platform: currentPlatform.platform, env, home: currentPlatform.home }), ".codex");
      const auth = parse(await readFile(join(home, "auth.json"), "utf8").catch(() => ""));
      const tokens = auth["tokens"] as Record<string, unknown> | null | undefined;
      if (tokens || auth["OPENAI_API_KEY"]) return found(true, tokenEmail(tokens?.["id_token"]), tokens?.["account_id"]);
      // Codex can keep its sign-in in the system's keyring, which only it reads.
      const status = await run(["login", "status"]);
      return status === undefined ? {} : { signedIn: status.code === 0 };
    }
    case "cursor": {
      const text = (await run(["status", "--format", "json"]))?.stdout ?? "";
      const answer = parse(text);
      return found(answer["isAuthenticated"], text);
    }
    case "antigravity": {
      const directory = account.env[GEMINI_DIR];
      if (directory !== undefined) {
        const saved = parse(await readFile(join(directory, "antigravity-cli", "antigravity-oauth-token"), "utf8").catch(() => ""));
        return found(saved["token"] !== undefined, saved["id_token_email"]);
      }
      if (account.env["GEMINI_API_KEY"]) return { signedIn: true };
      const status = await run(["login", "--status"]);
      // Before 1.6 there was no such command, and it says nothing of use.
      return status?.code === 0 ? found(true, status.stdout) : /not signed in/i.test(`${status?.stdout ?? ""}${status?.stderr ?? ""}`) ? { signedIn: false } : {};
    }
    default:
      return {};
  }
}

/** Ask an account's CLI who it is signed in as. Starts no session and uses no quota. */
export async function accountIdentity(provider: ProviderId, id: string): Promise<AccountIdentity> {
  const [accounts, [status]] = await Promise.all([providerAccounts(provider), detectProviders([provider])]);
  const account = accounts.find((entry) => entry.id === id);
  if (account === undefined || status?.installed !== true || status.path === undefined) return {};
  const identity = await readIdentity(account, status.path, process.env).catch((): AccountIdentity => ({}));
  // Remembered, so a chat that switches can name both accounts without asking again.
  if (identity.email !== undefined && identity.email !== account.email) {
    await updateProviderAccount(id, { email: identity.email }, provider).catch(() => undefined);
  }
  return identity;
}

/** An account and how it stands now. */
export interface ProviderAccountStatus extends ProviderAccount {
  signedIn?: boolean;
  /** Its usage limit is reached: when Klein tries it again, in ms. */
  limitedUntil?: number;
  /** Sessions start on this one unless they are given another. */
  preferred?: true;
}

/**
 * Every account of a provider, the CLI's own sign-in first, with who each is
 * signed in as. With `ask: false` no CLI is started for that: it answers at
 * once, from what was last seen.
 */
export async function describeProviderAccounts(provider: ProviderId, { ask = true }: { ask?: boolean } = {}): Promise<ProviderAccountStatus[]> {
  const [accounts, limits, { use }] = await Promise.all([providerAccounts(provider), accountLimits(provider), accountPreferences()]);
  const preferred = accounts.find((account) => account.enabled && account.id === use[provider]) ?? accounts[0];
  return Promise.all(accounts.map(async ({ env: _env, ...account }) => {
    const { signedIn, email }: AccountIdentity = ask ? await accountIdentity(provider, account.id) : {};
    const limitedUntil = limits.get(account.id);
    return {
      ...account,
      ...(email !== undefined ? { email, name: account.label ?? email } : {}),
      ...(signedIn !== undefined ? { signedIn } : {}),
      ...(limitedUntil !== undefined ? { limitedUntil } : {}),
      ...(account.id === preferred?.id ? { preferred: true as const } : {}),
    };
  }));
}
