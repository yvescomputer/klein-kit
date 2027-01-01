import { copyFile, lstat, mkdir, open, readdir, readFile, rename, stat, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { ProviderId } from "./types/provider.js";
import { PROVIDER_IDS } from "./types/provider.js";

export interface ProviderAccount {
  /** "default" for the CLI's own sign-in, which every provider has one of. */
  id: string;
  provider: ProviderId;
  /** What to call it: its label, else the address it is signed in with. */
  name: string;
  /** The user's own word for it, such as "Work". */
  label?: string;
  /** The address it was last seen signed in with. */
  email?: string;
  enabled: boolean;
  /** A command to sign into an isolated CLI profile. Contains no credentials. */
  loginCommand?: string;
}
export interface AddProviderAccount {
  provider: ProviderId;
  /** The label. Left out, the account goes by its address once it is signed in. */
  name?: string;
  /** Advanced: account-specific credential environment, never returned by listProviderAccounts. */
  env?: Record<string, string>;
  /** False keeps it out of use until updateProviderAccount() enables it, e.g. once its sign-in finished. */
  enabled?: boolean;
}
export interface StoredProviderAccount extends ProviderAccount { env: Record<string, string> }

/** Set for an added Google account: the folder its `agy` keeps its sign-in in, which only a flag can move. */
export const GEMINI_DIR = "KLEIN_GEMINI_DIR";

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
/** One write in this folder at a time. */
function inTurn<T>(fn: () => Promise<T>): Promise<T> {
  const work = writing.then(async () => {
    await mkdir(root(), { recursive: true, mode: 0o700 });
    return fn();
  });
  writing = work.catch(() => undefined);
  return work;
}
function mutate<T>(fn: (accounts: StoredProviderAccount[]) => Promise<T>): Promise<T> {
  return inTurn(async () => {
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
}
const called = (account: StoredProviderAccount): StoredProviderAccount =>
  ({ ...account, name: account.label ?? account.email ?? account.name });
const publicAccount = (account: StoredProviderAccount): ProviderAccount => {
  const { env: _env, ...rest } = called(account);
  return rest;
};

/** Labels and addresses of the CLIs' own sign-ins, which aren't in the accounts file: older versions would take them for added ones. */
type OwnAccounts = Partial<Record<ProviderId, { label?: string; email?: string }>>;
const ownFile = () => join(root(), "own.json");
async function readOwn(): Promise<OwnAccounts> {
  try {
    const value: unknown = JSON.parse(await readFile(ownFile(), "utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as OwnAccounts : {};
  } catch {
    return {};
  }
}
/** What happens once an account is used up: the next one takes over, or the turn stops and the user says with which to go on. */
export type AccountSwitching = "automatic" | "manual";
export interface AccountPreferences {
  switching: AccountSwitching;
  /** The account a session starts on unless it is given one. Left out, the CLI's own. */
  use: Partial<Record<ProviderId, string>>;
}
const preferencesFile = () => join(root(), "preferences.json");
/** Read anew each time: a session asks when it matters, and may run in another process than the settings. */
export async function accountPreferences(): Promise<AccountPreferences> {
  let saved: Partial<AccountPreferences> | undefined;
  try { saved = JSON.parse(await readFile(preferencesFile(), "utf8")) as Partial<AccountPreferences>; } catch { /* None yet. */ }
  const use = typeof saved?.use === "object" && saved.use !== null ? saved.use : {};
  return {
    switching: saved?.switching === "manual" ? "manual" : "automatic",
    use: Object.fromEntries(Object.entries(use).filter(([, id]) => typeof id === "string")),
  };
}
function prefer(change: (preferences: AccountPreferences) => void | Promise<void>): Promise<void> {
  return inTurn(async () => {
    const preferences = await accountPreferences();
    await change(preferences);
    const temporary = `${preferencesFile()}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(preferences, null, 2), { mode: 0o600 });
    await rename(temporary, preferencesFile());
  });
}
/** Going over to manual stays with the accounts in use then, not with ones that are used up. */
export async function setAccountSwitching(switching: AccountSwitching): Promise<void> {
  if (switching !== "automatic" && switching !== "manual") throw new Error("Choose automatic or manual.");
  await prefer(async (preferences) => {
    if (switching === "manual" && preferences.switching !== "manual") {
      for (const provider of new Set((await readAccounts()).map((account) => account.provider))) {
        const accounts = (await providerAccounts(provider)).filter((account) => account.enabled);
        const limits = await accountLimits(provider);
        const isFree = ({ id }: StoredProviderAccount) => (limits.get(id) ?? 0) <= Date.now();
        const preferred = accounts.find((account) => account.id === preferences.use[provider]) ?? accounts[0]!;
        const inUse = isFree(preferred) ? preferred : accounts.find(isFree);
        if (inUse !== undefined && inUse.id !== preferred.id) preferences.use[provider] = inUse.id;
      }
    }
    preferences.switching = switching;
  });
}
/** The account new sessions of this provider start on. Open ones stay where they are: see `session.useAccount()`. */
export async function preferProviderAccount(provider: ProviderId, id: string): Promise<void> {
  if (!(await providerAccounts(provider)).some((account) => account.id === id && account.enabled)) throw new Error("Account not found");
  await prefer((preferences) => { preferences.use[provider] = id; });
}
export async function listProviderAccounts(): Promise<ProviderAccount[]> {
  return (await readAccounts()).map(publicAccount);
}
const quote = (value: string) => process.platform === "win32"
  ? `'${value.replaceAll("'", "''")}'` : `'${value.replaceAll("'", "'\\''")}'`;

interface ProfileSpec {
  /** The variable that moves the CLI's folder. */
  variable: string;
  /** The folder of the CLI's own sign-in, which the profile borrows from. */
  original: () => string;
  /** Folders with saved chats: made when missing, so a chat goes on under any account. */
  histories: string[];
  /** Settings, instructions and skills: the agent behaves the same under any account. Never a sign-in. */
  shared: string[];
  command: (directory: string) => string;
  env?: (directory: string) => Record<string, string>;
}

const PROFILES: Partial<Record<ProviderId, ProfileSpec>> = {
  claude: {
    variable: "CLAUDE_CONFIG_DIR",
    original: () => process.env["CLAUDE_CONFIG_DIR"] || join(homedir(), ".claude"),
    histories: ["projects"],
    shared: ["settings.json", "CLAUDE.md", "agents", "commands", "hooks", "output-styles", "plugins", "rules", "skills", "file-history", "plans", "tasks"],
    command: () => "claude auth login",
  },
  codex: {
    variable: "CODEX_HOME",
    original: () => process.env["CODEX_HOME"] || join(homedir(), ".codex"),
    // Copied chat by chat instead: see prepareCodexHistory.
    histories: [],
    shared: ["config.toml", "AGENTS.md", "AGENTS.override.md", "plugins", "prompts", "rules", "skills"],
    command: () => "codex login",
  },
  // Cursor's CLI became Grok's: one program, which keeps everything in GROK_HOME.
  cursor: {
    variable: "GROK_HOME",
    original: () => process.env["GROK_HOME"] || join(homedir(), ".grok"),
    histories: ["sessions", join("agent-host", "sessions"), join("agent-host", "session-leases"), join("agent-host", "session-writers")],
    shared: ["config.toml", "AGENTS.md", "agents", "commands", "hooks", "plugins", "rules", "skills"],
    command: () => "agent login",
  },
  // Google's sign-in is one keyring entry for the whole computer unless agy is told to keep it in a file.
  antigravity: {
    variable: GEMINI_DIR,
    original: () => join(homedir(), ".gemini"),
    histories: ["conversations", "brain", "media_cas", "implicit"].map((name) => join("antigravity-cli", name)),
    shared: ["GEMINI.md", "skills", join("antigravity-cli", "settings.json"), join("config", "mcp_config.json"), join("config", "plugins"), join("config", "skills")],
    command: (directory) => `agy acp --login --gemini-dir ${quote(directory)}`,
    env: (directory) => ({
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
      ANTIGRAVITY_APP_DATA_DIR: join(directory, "antigravity-cli"),
    }),
  },
  pi: {
    variable: "PI_CODING_AGENT_DIR",
    original: () => process.env["PI_CODING_AGENT_DIR"] || join(homedir(), ".pi", "agent"),
    histories: ["sessions"],
    shared: ["settings.json", "AGENTS.md", "extensions", "prompts", "skills"],
    command: () => "pi",
  },
};

/** The providers whose accounts are a sign-in of their own; the others take a key. */
export const SIGN_IN_ACCOUNT_PROVIDERS = Object.keys(PROFILES) as ProviderId[];

const isThere = (path: string) => lstat(path).then(() => true, () => false);

async function link(source: string, target: string): Promise<void> {
  // Whatever is there stays: the CLI may have put a file of its own in the link's place.
  if (await isThere(target)) return;
  const info = await stat(source).catch(() => undefined);
  if (info === undefined) return;
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  try {
    await symlink(source, target, process.platform === "win32" ? (info.isDirectory() ? "junction" : "file") : undefined);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
    // Windows links files only for some people. The copy is from now; the next start doesn't replace it.
    if (info.isDirectory()) throw error;
    await copyFile(source, target);
  }
}

/** Claude Code keeps the user's MCP servers next to the sign-in, in one file: only the servers go along. */
async function shareClaudeServers(directory: string): Promise<void> {
  const own = process.env["CLAUDE_CONFIG_DIR"];
  const read = async (path: string): Promise<Record<string, unknown> | undefined> => {
    try {
      const value: unknown = JSON.parse(await readFile(path, "utf8"));
      return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
    } catch (error) {
      // One that can't be read is left alone; one that isn't there yet can be written.
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? {} : undefined;
    }
  };
  const servers = (await read(join(own || homedir(), ".claude.json")))?.["mcpServers"];
  const target = join(directory, ".claude.json");
  const config = await read(target);
  if (servers === undefined || config === undefined || JSON.stringify(config["mcpServers"]) === JSON.stringify(servers)) return;
  const temporary = `${target}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify({ ...config, mcpServers: servers }, null, 2), { mode: 0o600 });
  await rename(temporary, target);
}

/** The folder Klein made for this account; undefined for a key or a profile of the user's own. */
function profileDirectory(account: StoredProviderAccount): string | undefined {
  const variable = PROFILES[account.provider]?.variable;
  const directory = variable !== undefined ? account.env[variable] : undefined;
  return directory !== undefined && directory === join(root(), account.id) ? directory : undefined;
}

async function shareSetup(provider: ProviderId, directory: string): Promise<void> {
  const spec = PROFILES[provider]!;
  const original = spec.original();
  for (const name of spec.histories) await mkdir(join(original, name), { recursive: true });
  for (const name of [...spec.histories, ...spec.shared]) await link(join(original, name), join(directory, name));
  if (provider === "claude") await shareClaudeServers(directory);
}

/** Bring a profile up to date before it is used: what was set up since then goes along. */
export async function refreshAccountProfile(account: StoredProviderAccount): Promise<void> {
  const directory = profileDirectory(account);
  // Best effort: an agent without one of its skills is better than none.
  if (directory !== undefined) await shareSetup(account.provider, directory).catch(() => undefined);
}

/** Chats and settings are shared, while each CLI owns and refreshes its own credentials. */
async function profile(provider: ProviderId, directory: string): Promise<{ env: Record<string, string>; loginCommand: string }> {
  const spec = PROFILES[provider];
  if (spec === undefined) throw new Error("This provider needs credential environment variables. Enter them below.");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await shareSetup(provider, directory);
  const env = { [spec.variable]: directory, ...spec.env?.(directory) };
  const assignment = Object.entries(env)
    .map(([key, value]) => process.platform === "win32" ? `$env:${key}=${quote(value)}; ` : `${key}=${quote(value)} `).join("");
  return { env, loginCommand: `${assignment}${spec.command(directory)}` };
}
export async function addProviderAccount(input: AddProviderAccount): Promise<ProviderAccount> {
  if (!PROVIDER_IDS.includes(input.provider) || (input.name !== undefined && typeof input.name !== "string")) throw new Error("Choose a provider and account name.");
  const label = input.name?.trim();
  const env = input.env;
  if (env !== undefined && (typeof env !== "object" || env === null || Array.isArray(env)
    || Object.entries(env).some(([key, value]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== "string" || value.includes("\0")))) throw new Error("Credential environment must be an object of string values.");
  return mutate(async (accounts) => {
    const id = randomUUID();
    const credentials = env !== undefined && Object.keys(env).length > 0 ? { env } : await profile(input.provider, join(root(), id));
    // Relative profile paths are resolved against the project by CLIs and cannot identify an account reliably.
    for (const key of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME", GEMINI_DIR, "PI_CODING_AGENT_DIR"]) {
      if (credentials.env[key] && !isAbsolute(credentials.env[key]!)) throw new Error(`${key} must be an absolute path.`);
    }
    const nth = accounts.filter((entry) => entry.provider === input.provider).length + 2;
    const account: StoredProviderAccount = { id, provider: input.provider, name: label || `Account ${nth}`, ...(label ? { label } : {}), enabled: input.enabled !== false, ...credentials };
    accounts.push(account);
    return publicAccount(account);
  });
}
export interface ProviderAccountChange {
  enabled?: boolean;
  /** An empty one takes the label away. */
  label?: string;
  email?: string;
}
function describe(account: { label?: string; email?: string }, { label, email }: ProviderAccountChange): void {
  if (label !== undefined) {
    if (label.trim()) account.label = label.trim(); else delete account.label;
  }
  if (email !== undefined) {
    if (email.trim()) account.email = email.trim(); else delete account.email;
  }
}
/** Turn an account on or off, or label it. The CLI's own sign-in ("default") needs its provider, and is always on. */
export async function updateProviderAccount(id: string, change: boolean | ProviderAccountChange, provider?: ProviderId): Promise<void> {
  const next = typeof change === "object" && change !== null ? change : { enabled: change };
  if (next.enabled !== undefined && typeof next.enabled !== "boolean") throw new Error("enabled must be a boolean");
  for (const text of [next.label, next.email]) {
    if (text !== undefined && typeof text !== "string") throw new Error("Enter a label.");
  }
  await mutate(async (accounts) => {
    if (id === "default") {
      if (provider === undefined || !PROVIDER_IDS.includes(provider)) throw new Error("Account not found");
      const own = await readOwn();
      describe(own[provider] ??= {}, next);
      const temporary = `${ownFile()}.${randomUUID()}.tmp`;
      await writeFile(temporary, JSON.stringify(own, null, 2), { mode: 0o600 });
      await rename(temporary, ownFile());
      return;
    }
    const account = accounts.find((entry) => entry.id === id);
    if (!account) throw new Error("Account not found");
    if (next.enabled !== undefined) account.enabled = next.enabled;
    describe(account, next);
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
  const [added, own] = await Promise.all([readAccounts(), readOwn()]);
  return [
    { id: "default", provider, name: "Default account", enabled: true, env: {}, ...own[provider] },
    ...added.filter((account) => account.provider === provider),
  ].map(called);
}

const cooldowns = new Map<string, number>();
const limitsFile = () => join(root(), "limits.json");
let limitsRead: { path: string; done: Promise<void> } | undefined;
let limitsWriting: Promise<void> = Promise.resolve();

/** The limits still standing, by `provider:account`, as any process here last wrote them. */
async function readLimits(path = limitsFile()): Promise<Record<string, number>> {
  try {
    const saved: unknown = JSON.parse(await readFile(path, "utf8"));
    if (typeof saved !== "object" || saved === null) return {};
    return Object.fromEntries(Object.entries(saved).filter((entry): entry is [string, number] => typeof entry[1] === "number" && entry[1] > Date.now()));
  } catch {
    return {};
  }
}

/** Limits outlast Klein: a week's one is still used up after a restart. */
export function loadAccountCooldowns(): Promise<void> {
  const path = limitsFile();
  if (limitsRead?.path !== path) {
    limitsRead = {
      path,
      done: readLimits(path).then((saved) => {
        for (const [key, until] of Object.entries(saved)) if (!cooldowns.has(key)) cooldowns.set(key, until);
      }),
    };
  }
  return limitsRead.done;
}
export const accountCooldown = (provider: ProviderId, id: string): number => cooldowns.get(`${provider}:${id}`) ?? 0;
/** When each used-up account of a provider can be used again. Read anew: its agents may run in another process. */
export async function accountLimits(provider: ProviderId): Promise<Map<string, number>> {
  const limits = new Map<string, number>();
  for (const [key, until] of [...Object.entries(await readLimits()), ...cooldowns]) {
    if (key.startsWith(`${provider}:`) && until > Date.now()) limits.set(key.slice(provider.length + 1), until);
  }
  return limits;
}
export function coolDownAccount(provider: ProviderId, id: string, until = Date.now() + 60_000): void {
  const key = `${provider}:${id}`;
  cooldowns.set(key, until);
  const path = limitsFile();
  const temporary = `${path}.${randomUUID()}.tmp`;
  limitsWriting = limitsWriting.then(async () => {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(temporary, JSON.stringify({ ...await readLimits(path), [key]: until }), { mode: 0o600 });
    await rename(temporary, path);
  }).catch(() => undefined);
}

/** Explicit profiles must not inherit credentials for a different account. */
export function accountEnvironment(account: StoredProviderAccount, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = Object.fromEntries(Object.entries(base).filter((entry): entry is [string, string] => entry[1] !== undefined));
  if (account.id !== "default") {
    const credentials: Partial<Record<ProviderId, string[]>> = {
      claude: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_USE_GATEWAY", "CLAUDE_CODE_USE_MANTLE", "CLAUDE_CODE_USE_ANTHROPIC_AWS", "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD", "CLAUDE_CODE_SIMPLE", "ANTHROPIC_BASE_URL", "AWS_BEARER_TOKEN_BEDROCK", "ANTHROPIC_FOUNDRY_API_KEY", "ANTHROPIC_FOUNDRY_AUTH_TOKEN"],
      cursor: ["CURSOR_API_KEY", "CURSOR_ACCESS_TOKEN", "XAI_API_KEY", "GROK_AUTH", "GROK_AUTH_PATH"],
      antigravity: ["GEMINI_API_KEY", "GOOGLE_API_KEY", "AGY_ADC_AUTH"],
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
