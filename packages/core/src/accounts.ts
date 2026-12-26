import { copyFile, mkdir, open, readdir, readFile, rename, stat, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { ProviderId } from "./types/provider.js";
import { PROVIDER_IDS } from "./types/provider.js";

export interface ProviderAccount {
  id: string;
  provider: ProviderId;
  name: string;
  enabled: boolean;
  /** A command to sign into an isolated CLI profile. Contains no credentials. */
  loginCommand?: string;
}
export interface AddProviderAccount {
  provider: ProviderId;
  name: string;
  /** Advanced: account-specific credential environment, never returned by listProviderAccounts. */
  env?: Record<string, string>;
}
export interface StoredProviderAccount extends ProviderAccount { env: Record<string, string> }

const root = () => process.env["KLEIN_ACCOUNTS_DIR"] || join(homedir(), ".klein", "accounts");
const file = () => join(root(), "accounts.json");
let writing: Promise<unknown> = Promise.resolve();
const ACCOUNTS_CACHE_TTL_MS = 5_000;
let accountsCache: {
  path: string;
  mtimeMs: number;
  size: number;
  checkedAt: number;
  accounts: StoredProviderAccount[];
} | undefined;
let accountsInFlight: { path: string; promise: Promise<StoredProviderAccount[]> } | undefined;

async function readAccountsFromDisk(target: string): Promise<StoredProviderAccount[]> {
  try {
    const info = await stat(target);
    if (
      accountsCache !== undefined
      && accountsCache.path === target
      && accountsCache.mtimeMs === info.mtimeMs
      && accountsCache.size === info.size
    ) {
      accountsCache.checkedAt = Date.now();
      return accountsCache.accounts;
    }
    const value: unknown = JSON.parse(await readFile(target, "utf8"));
    if (!Array.isArray(value)) throw new Error("Invalid provider accounts file");
    const accounts = value as StoredProviderAccount[];
    accountsCache = { path: target, mtimeMs: info.mtimeMs, size: info.size, checkedAt: Date.now(), accounts };
    return accounts;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      accountsCache = { path: target, mtimeMs: -1, size: -1, checkedAt: Date.now(), accounts: [] };
      return [];
    }
    throw error;
  }
}

async function readAccounts(bypassTtl = false): Promise<StoredProviderAccount[]> {
  const target = file();
  const now = Date.now();
  if (
    !bypassTtl
    && accountsCache !== undefined
    && accountsCache.path === target
    && now - accountsCache.checkedAt < ACCOUNTS_CACHE_TTL_MS
  ) {
    return accountsCache.accounts;
  }
  if (!bypassTtl && accountsInFlight !== undefined && accountsInFlight.path === target) {
    return accountsInFlight.promise;
  }
  const promise = readAccountsFromDisk(target).finally(() => {
    if (accountsInFlight?.promise === promise) accountsInFlight = undefined;
  });
  if (!bypassTtl) accountsInFlight = { path: target, promise };
  return promise;
}
function mutate<T>(fn: (accounts: StoredProviderAccount[]) => Promise<T>): Promise<T> {
  const work = writing.then(async () => {
    await mkdir(root(), { recursive: true, mode: 0o700 });
    const target = file();
    // Clone so callers mutating `accounts` never corrupt any previously cached snapshot on error.
    const accounts = (await readAccounts(true)).map((entry) => ({ ...entry, env: { ...entry.env } }));
    const result = await fn(accounts);
    const temporary = `${target}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(accounts, null, 2), { mode: 0o600 });
    await rename(temporary, target);
    const info = await stat(target).catch(() => undefined);
    accountsCache = {
      path: target,
      mtimeMs: info?.mtimeMs ?? -1,
      size: info?.size ?? -1,
      checkedAt: Date.now(),
      accounts,
    };
    return result;
  });
  writing = work.catch(() => undefined);
  return work;
}
const publicAccount = ({ env: _env, ...account }: StoredProviderAccount): ProviderAccount => account;
export async function listProviderAccounts(): Promise<ProviderAccount[]> {
  return (await readAccounts()).map(publicAccount);
}
const quote = (value: string) => process.platform === "win32"
  ? `'${value.replaceAll("'", "''")}'` : `'${value.replaceAll("'", "'\\''")}'`;

/** Keep native transcripts shared, while each CLI owns and refreshes its own credentials. */
async function profile(provider: ProviderId, directory: string): Promise<{ env: Record<string, string>; loginCommand: string }> {
  const specs = {
    claude: { variable: "CLAUDE_CONFIG_DIR", original: process.env["CLAUDE_CONFIG_DIR"] || join(homedir(), ".claude"), histories: ["projects"], command: "claude auth login" },
    codex: { variable: "CODEX_HOME", original: process.env["CODEX_HOME"] || join(homedir(), ".codex"), histories: [], command: "codex login" },
    pi: { variable: "PI_CODING_AGENT_DIR", original: process.env["PI_CODING_AGENT_DIR"] || join(homedir(), ".pi", "agent"), histories: ["sessions"], command: "pi" },
  };
  if (!(provider in specs)) throw new Error("This provider needs credential environment variables. Enter them below.");
  const spec = specs[provider as keyof typeof specs];
  await mkdir(directory, { recursive: true, mode: 0o700 });
  for (const name of spec.histories) {
    const target = join(spec.original, name);
    await mkdir(target, { recursive: true });
    await symlink(target, join(directory, name), process.platform === "win32" ? "junction" : "dir");
  }
  const assignment = process.platform === "win32" ? `$env:${spec.variable}=${quote(directory)}; ` : `${spec.variable}=${quote(directory)} `;
  return { env: { [spec.variable]: directory }, loginCommand: `${assignment}${spec.command}` };
}
export async function addProviderAccount(input: AddProviderAccount): Promise<ProviderAccount> {
  if (!PROVIDER_IDS.includes(input.provider) || typeof input.name !== "string" || !input.name.trim()) throw new Error("Choose a provider and account name.");
  const env = input.env;
  if (env !== undefined && (typeof env !== "object" || env === null || Array.isArray(env)
    || Object.entries(env).some(([key, value]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== "string" || value.includes("\0")))) throw new Error("Credential environment must be an object of string values.");
  return mutate(async (accounts) => {
    const id = randomUUID();
    const credentials = env !== undefined && Object.keys(env).length > 0 ? { env } : await profile(input.provider, join(root(), id));
    // Relative profile paths are resolved against the project by CLIs and cannot identify an account reliably.
    for (const key of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR"]) {
      if (credentials.env[key] && !isAbsolute(credentials.env[key]!)) throw new Error(`${key} must be an absolute path.`);
    }
    const account = { id, provider: input.provider, name: input.name.trim(), enabled: true, ...credentials };
    accounts.push(account);
    return publicAccount(account);
  });
}
export async function updateProviderAccount(id: string, enabled: boolean): Promise<void> {
  if (typeof enabled !== "boolean") throw new Error("enabled must be a boolean");
  await mutate(async (accounts) => {
    const account = accounts.find((entry) => entry.id === id);
    if (!account) throw new Error("Account not found");
    account.enabled = enabled;
  });
}
export async function removeProviderAccount(id: string): Promise<void> {
  await mutate(async (accounts) => {
    const index = accounts.findIndex((entry) => entry.id === id);
    if (index >= 0) accounts.splice(index, 1);
    // Keep the CLI profile on disk: removing an account must never delete transcripts.
  });
}
export async function providerAccounts(provider: ProviderId): Promise<StoredProviderAccount[]> {
  return [
    { id: "default", provider, name: "Default account", enabled: true, env: {} },
    ...(await readAccounts()).filter((account) => account.provider === provider),
  ];
}

const cooldowns = new Map<string, number>();
export const accountCooldown = (provider: ProviderId, id: string): number => cooldowns.get(`${provider}:${id}`) ?? 0;
export function coolDownAccount(provider: ProviderId, id: string, until = Date.now() + 60_000): void {
  cooldowns.set(`${provider}:${id}`, until);
}

/** Explicit profiles must not inherit credentials for a different account. */
export function accountEnvironment(account: StoredProviderAccount, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = Object.fromEntries(Object.entries(base).filter((entry): entry is [string, string] => entry[1] !== undefined));
  if (account.id !== "default") {
    const credentials: Partial<Record<ProviderId, string[]>> = {
      claude: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_USE_GATEWAY", "CLAUDE_CODE_USE_MANTLE", "CLAUDE_CODE_USE_ANTHROPIC_AWS", "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD", "CLAUDE_CODE_SIMPLE", "ANTHROPIC_BASE_URL", "AWS_BEARER_TOKEN_BEDROCK", "ANTHROPIC_FOUNDRY_API_KEY", "ANTHROPIC_FOUNDRY_AUTH_TOKEN"],
      cursor: ["CURSOR_API_KEY", "CURSOR_ACCESS_TOKEN"],
      codex: ["OPENAI_API_KEY", "CODEX_API_KEY"],
    };
    for (const key of credentials[account.provider] ?? []) env[key] = "";
  }
  return { ...env, ...account.env };
}

const ROLLOUT_FILE_RE = /\.jsonl(?:\.zst)?$/;
const UUID_RE = /[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/gi;
const SESSION_ID_RE = /^[a-f0-9-]{36}$/i;

/** Read only the first line of a potentially huge JSONL rollout file. */
async function readFirstLine(path: string): Promise<string> {
  const handle = await open(path, "r");
  try {
    const chunkSize = 8_192;
    const buf = Buffer.allocUnsafe(chunkSize);
    const chunks: Buffer[] = [];
    let offset = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buf, 0, chunkSize, offset);
      if (bytesRead === 0) break;
      const slice = buf.subarray(0, bytesRead);
      const nl = slice.indexOf(0x0a);
      if (nl >= 0) {
        if (chunks.length === 0) return slice.subarray(0, nl).toString("utf8");
        chunks.push(Buffer.from(slice.subarray(0, nl)));
        return Buffer.concat(chunks).toString("utf8");
      }
      chunks.push(Buffer.from(slice));
      offset += bytesRead;
    }
    return chunks.length === 0 ? "" : Buffer.concat(chunks).toString("utf8");
  } finally {
    await handle.close();
  }
}

/** Codex rejects symlinked rollout paths for forks. Copy only the resumed history into its new home. */
export async function prepareCodexHistory(sessionId: string, target: StoredProviderAccount, accounts: StoredProviderAccount[], base: NodeJS.ProcessEnv, source?: StoredProviderAccount): Promise<void> {
  if (!SESSION_ID_RE.test(sessionId)) return;
  const home = (account: StoredProviderAccount) => account.env["CODEX_HOME"] || base["CODEX_HOME"] || join(homedir(), ".codex");
  const targetHome = home(target);
  const sourceHomes = [...new Set((source ? [source] : accounts).map(home))];
  if (sourceHomes.length === 1 && sourceHomes[0] === targetHome) return;
  const candidates: Array<{ root: string; relative: string }> = [];
  await Promise.all(sourceHomes.flatMap((root) => ["sessions", "archived_sessions"].map(async (folder) => {
    let entries: string[];
    try { entries = await readdir(join(root, folder), { recursive: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    for (const entry of entries) {
      if (ROLLOUT_FILE_RE.test(entry)) candidates.push({ root, relative: join(folder, entry) });
    }
  })));
  const copied = new Set<string>();
  const copy = async (id: string): Promise<void> => {
    if (copied.has(id)) return;
    copied.add(id);
    // Filter by id BEFORE stat() so we issue O(1) stat syscalls instead of O(all rollouts).
    const matches = candidates.filter((file) => file.relative.includes(id));
    if (matches.length === 0) return;
    let found: { root: string; relative: string; modified: number } | undefined;
    if (matches.length === 1) {
      const only = matches[0]!;
      found = { root: only.root, relative: only.relative, modified: 0 };
    } else {
      const stats = await Promise.all(matches.map(async (file) => {
        const info = await stat(join(file.root, file.relative)).catch(() => undefined);
        return info ? { root: file.root, relative: file.relative, modified: info.mtimeMs } : undefined;
      }));
      for (const item of stats) {
        if (item !== undefined && (found === undefined || item.modified > found.modified)) found = item;
      }
    }
    if (!found) return;
    const from = join(found.root, found.relative);
    const to = join(targetHome, found.relative);
    if (from !== to) { await mkdir(dirname(to), { recursive: true }); await copyFile(from, to); }
    if (from.endsWith(".jsonl")) {
      // Fork metadata references ancestor rollout ids; keep those available too.
      const firstLine = await readFirstLine(from);
      for (const ancestor of firstLine.match(UUID_RE) ?? []) await copy(ancestor);
    }
  };
  await copy(sessionId);
}
