import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountSession, accountSession, isAccountLimit, saidResetsAt } from "../src/account-session.js";
import { accountCooldown, accountEnvironment, accountLimits, accountPreferences, addProviderAccount, preferProviderAccount, setAccountSwitching, coolDownAccount, prepareCodexHistory, providerAccounts, refreshAccountProfile, listProviderAccounts, removeProviderAccount, updateProviderAccount, type StoredProviderAccount } from "../src/accounts.js";
import { BaseSession } from "../src/internal/base-session.js";
import { CLAUDE_CAPABILITIES } from "../src/providers/claude.js";
import type { ProviderAdapter } from "../src/adapter.js";
import type { SessionOptions, TurnOptions, UserInput } from "../src/types/session.js";
import type { PermissionRequest, PermissionResponse } from "../src/types/permissions.js";
import type { AgentEvent } from "../src/types/events.js";

const sessions: AccountSession[] = [];
const folders: string[] = [];
const previous = process.env["KLEIN_ACCOUNTS_DIR"];
// A limit nobody gave a reset for is looked up in the plan: never the real one here.
beforeEach(async () => {
  const directory = await mkdtemp(join(tmpdir(), "klein-accounts-")); folders.push(directory);
  process.env["KLEIN_ACCOUNTS_DIR"] = directory;
  vi.stubEnv("CLAUDE_CONFIG_DIR", "/nonexistent/claude");
  vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("no network in tests"); }));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.all(sessions.splice(0).map((session) => session.close()));
  await Promise.all(folders.splice(0).map((directory) => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })));
  if (previous === undefined) delete process.env["KLEIN_ACCOUNTS_DIR"]; else process.env["KLEIN_ACCOUNTS_DIR"] = previous;
});
class FakeSession extends BaseSession {
  inputs: UserInput[] = [];
  constructor(options: SessionOptions, private run: (session: FakeSession) => void) {
    super("claude", CLAUDE_CAPABILITIES, options);
    this.nativeSessionId = "native-history";
  }
  protected async sendNative(input: UserInput) { this.inputs.push(input); this.run(this); }
  fail(message = "usage limit reached", code = "usageLimitExceeded") { this.failTurn(message, code); }
  succeed() { this.emit({ type: "message.completed", text: "done" }); this.completeTurn(); }
  mcp() {
    this.emit({ type: "notice", level: "warning", message: "Sign in", mcp: { server: "acme-docs", problem: "sign-in" } });
    this.emit({ type: "mcp.connected", server: "acme-docs" });
    this.succeed();
  }
  limits(resetsAt: number) { this.emit({ type: "limits.updated", limits: [{ name: "five_hour", usedPercent: 100, resetsAt }] }); }
  wake() { this.adoptOwnTurn(); this.succeed(); }
  progress() { this.emit({ type: "tool.started", tool: { id: "write", name: "Write", kind: "file_edit", input: {} } }); }
  contextLimit() { this.completeTurn({ stopReason: "limit", stopDetail: "context window full" }); }
  protected async respondNative(_request: PermissionRequest, _response: PermissionResponse) {}
  protected async interruptNative() { this.completeTurn({ stopReason: "interrupted" }); }
  protected async closeNative() {}
  raw<T>(): T { return this as T; }
}
async function harness(runs: Array<(session: FakeSession) => void>, { failResume = false } = {}) {
  const children: FakeSession[] = [];
  const options: Array<SessionOptions & { resume?: string; fork?: boolean }> = [];
  const accounts: StoredProviderAccount[] = runs.map((_, index) => ({ id: crypto.randomUUID(), provider: "claude", name: `Account ${index + 1}`, enabled: true, env: { ACCOUNT: String(index) } }));
  const adapter: ProviderAdapter = {
    id: "claude", capabilities: CLAUDE_CAPABILITIES,
    async detect() { return { provider: "claude", installed: true }; },
    async createSession(next) {
      options.push(next);
      if (failResume && next.resume !== undefined) throw new Error("No conversation found");
      const child = new FakeSession(next, runs[Number(next.env?.["ACCOUNT"])]!);
      children.push(child);
      return child;
    },
  };
  const session = new AccountSession(adapter, {}, accounts, 0);
  sessions.push(session);
  await session.initialize();
  return { session, children, options, accounts, adapter };
}
describe("provider accounts", () => {
  it("copies Codex native history and its fork ancestor without touching credentials", async () => {
    const directory = await mkdtemp(join(tmpdir(), "klein-history-")); folders.push(directory);
    const original = join(directory, "original");
    const target = join(directory, "target");
    const id = crypto.randomUUID();
    const ancestor = crypto.randomUUID();
    await mkdir(join(original, "sessions", "2026"), { recursive: true });
    const relative = join("sessions", "2026", `rollout-${id}.jsonl`);
    const parent = join("sessions", "2026", `rollout-${ancestor}.jsonl`);
    await writeFile(join(original, relative), JSON.stringify({ type: "session_meta", payload: { id, forked_from_id: ancestor } }));
    await writeFile(join(original, parent), JSON.stringify({ type: "session_meta", payload: { id: ancestor } }));
    await writeFile(join(original, "auth.json"), "private-source-credentials");
    const source: StoredProviderAccount = { id: "source", name: "Source", provider: "codex", enabled: true, env: { CODEX_HOME: original } };
    const destination: StoredProviderAccount = { ...source, id: "destination", env: { CODEX_HOME: target } };
    await prepareCodexHistory(id, destination, [source, destination], {}, source);
    expect(await readFile(join(target, relative), "utf8")).toContain(id);
    expect(await readFile(join(target, parent), "utf8")).toContain(ancestor);
    await expect(stat(join(target, "auth.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("says which added account an MCP server's state belongs to", async () => {
    const { session } = await harness([(child) => child.mcp()]);
    const seen: unknown[] = [];
    session.on("notice", (event) => seen.push(event.mcp?.account?.name));
    session.on("mcp.connected", (event) => seen.push(event.account?.name));
    await session.prompt("hi");
    expect(seen).toEqual(["Account 1", "Account 1"]);
  });
  it("reads each Claude account's own plan without returning credentials", async () => {
    const directory = await mkdtemp(join(tmpdir(), "klein-account-usage-")); folders.push(directory);
    process.env["KLEIN_ACCOUNTS_DIR"] = join(directory, "accounts");
    const original = join(directory, "default");
    const work = join(directory, "work");
    for (const [path, token] of [[original, "default-token"], [work, "work-token"]]) {
      await mkdir(path!, { recursive: true });
      await writeFile(join(path!, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: token } }));
    }
    await addProviderAccount({ provider: "claude", name: "Work", env: { CLAUDE_CONFIG_DIR: work } });
    const { registerAdapter } = await import("../src/adapter.js");
    registerAdapter("claude", async () => ({ id: "claude", capabilities: CLAUDE_CAPABILITIES, async detect() { return { provider: "claude", installed: true }; }, async createSession() { throw new Error("not used"); } }));
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => new Response(JSON.stringify({ five_hour: { utilization: init.headers.authorization === "Bearer default-token" ? 95 : 12 } }), { status: 200 })));
    const { fetchUsage } = await import("../src/usage/index.js");
    const [usage] = await fetchUsage({ providers: ["claude"], env: { HOME: directory, CLAUDE_CONFIG_DIR: original } });
    expect(usage?.accounts?.map((entry) => [entry.account.name, entry.plan.windows[0]?.usedPercent])).toEqual([["Default account", 95], ["Work", 12]]);
    expect(JSON.stringify(usage)).not.toContain("token");
    expect(JSON.stringify(usage)).not.toContain("CLAUDE_CONFIG_DIR");
  });
  it("resumes native history on quota exhaustion, keeps one turn, and advances the queue", async () => {
    const { session, children, options } = await harness([(child) => child.fail(), (child) => child.succeed()]);
    const events: AgentEvent[] = [];
    session.on("turn.failed", (event) => events.push(event));
    session.on("notice", (event) => events.push(event));
    const first = session.prompt("task");
    const second = session.prompt("next");
    expect(await first).toMatchObject({ turnId: first.turnId, text: "done" });
    expect(await second).toMatchObject({ turnId: second.turnId, text: "done" });
    expect(options[1]?.resume).toBe("native-history");
    expect(children[1]?.inputs).toEqual(["task", "next"]);
    expect(events.filter((event) => event.type === "turn.failed")).toHaveLength(0);
    expect(events.filter((event) => event.type === "notice")).toHaveLength(1);
    expect(options.every((option) => option.onPermissionRequest === undefined)).toBe(true);
  });
  it("continues after partial tool execution instead of replaying the original action", async () => {
    const { session, children } = await harness([(child) => { child.progress(); child.fail(); }, (child) => child.succeed()]);
    await session.prompt("make a payment");
    expect(children[1]?.inputs[0]).toContain("do not repeat completed actions");
  });
  it("attempts every account at most once and reports the final failure", async () => {
    const { session, children } = await harness([(child) => child.fail(), (child) => child.fail()]);
    await expect(session.prompt("task")).rejects.toThrow("usage limit reached");
    expect(children).toHaveLength(2);
  });
  it("skips an unauthenticated default account without treating permission errors as auth failures", async () => {
    const { session, children } = await harness([(child) => child.fail("Please sign in", "authentication_failed"), (child) => child.succeed()]);
    expect(await session.prompt("task")).toMatchObject({ text: "done" });
    expect(children).toHaveLength(2);
  });
  it("does not switch for context limits or ordinary errors", async () => {
    const context = await harness([(child) => child.contextLimit(), (child) => child.succeed()]);
    expect(await context.session.prompt("task")).toMatchObject({ stopReason: "limit" });
    expect(context.children).toHaveLength(1);
    const error = await harness([(child) => child.fail("permission denied", "forbidden"), (child) => child.succeed()]);
    await expect(error.session.prompt("task")).rejects.toThrow("permission denied");
    expect(error.children).toHaveLength(1);
  });
  it("honors Stop without advancing to another account", async () => {
    const { session, children } = await harness([() => {}, (child) => child.succeed()]);
    const turn = session.prompt("task");
    await session.interrupt();
    expect(await turn).toMatchObject({ stopReason: "interrupted" });
    expect(children).toHaveLength(1);
  });
  it("does not mistake context and output error codes for account exhaustion", () => {
    expect(isAccountLimit("context_length_exceeded", "token limit reached")).toBe(false);
    expect(isAccountLimit("usageLimitExceeded", "limit")).toBe(true);
    expect(isAccountLimit(undefined, "429 Too Many Requests")).toBe(true);
    expect(isAccountLimit(undefined, "max output tokens reached")).toBe(false);
  });
  it("serializes account updates, protects stored secrets, and removes metadata without deleting profiles", async () => {
    const directory = await mkdtemp(join(tmpdir(), "klein-accounts-")); folders.push(directory);
    process.env["KLEIN_ACCOUNTS_DIR"] = directory;
    const [one, two] = await Promise.all([
      addProviderAccount({ provider: "cursor", name: "Work", env: { CURSOR_API_KEY: "secret-one" } }),
      addProviderAccount({ provider: "cursor", name: "Personal", env: { CURSOR_API_KEY: "secret-two" } }),
    ]);
    expect(JSON.stringify(await listProviderAccounts())).not.toContain("secret");
    expect(await listProviderAccounts()).toHaveLength(2);
    // Windows reports synthesized mode bits rather than NTFS permissions.
    if (process.platform !== "win32") expect((await stat(join(directory, "accounts.json"))).mode & 0o777).toBe(0o600);
    expect(await readFile(join(directory, "accounts.json"), "utf8")).toContain("secret-one");
    await updateProviderAccount(one.id, false);
    expect((await listProviderAccounts())[0]?.enabled).toBe(false);
    await removeProviderAccount(two.id);
    expect(await listProviderAccounts()).toHaveLength(1);
  });
  it("clears inherited credentials when selecting a profile", () => {
    const env = accountEnvironment({ id: "work", name: "Work", provider: "claude", enabled: true, env: { CLAUDE_CONFIG_DIR: "/profiles/work" } }, { ANTHROPIC_API_KEY: "other-account", CLAUDE_CODE_OAUTH_TOKEN: "other-token" });
    expect(env["ANTHROPIC_API_KEY"]).toBe("");
    expect(env["CLAUDE_CODE_OAUTH_TOKEN"]).toBe("");
    expect(env["CLAUDE_CONFIG_DIR"]).toBe("/profiles/work");
  });

  it("keeps the completed reply when a transient session.error occurs earlier in the turn", async () => {
    const { session, children } = await harness([
      (child) => {
        // Transient error mid-turn (e.g. rate-limit warning) before the turn succeeds.
        child["emit"]({ type: "session.error", error: { message: "429 Too Many Requests", code: "429" } });
        setTimeout(() => child.succeed(), 5);
      },
      (child) => child.succeed(),
    ]);
    const result = await session.prompt("hello");
    expect(result).toMatchObject({ text: "done", stopReason: "completed" });
    expect(children).toHaveLength(1);
  });

  it("ends the AccountSession cleanly when the last account exits with a rate limit", async () => {
    const { session } = await harness([
      (child) => {
        child["handleBackendExit"]("429 Too Many Requests");
      },
      (child) => {
        child["handleBackendExit"]("429 Too Many Requests");
      },
    ]);
    let endedReason: string | undefined;
    session.on("session.ended", (event) => { endedReason = event.reason; });
    await expect(session.prompt("task")).rejects.toThrow("429 Too Many Requests");
    expect(endedReason).toBe("error");
  });

  it("ends the AccountSession cleanly when switching to the next account fails to initialize", async () => {
    let calls = 0;
    const accounts: StoredProviderAccount[] = [
      { id: crypto.randomUUID(), provider: "claude", name: "Account 1", enabled: true, env: { ACCOUNT: "0" } },
      { id: crypto.randomUUID(), provider: "claude", name: "Account 2", enabled: true, env: { ACCOUNT: "1" } },
    ];
    const adapter: ProviderAdapter = {
      id: "claude",
      capabilities: CLAUDE_CAPABILITIES,
      async detect() { return { provider: "claude", installed: true }; },
      async createSession(next) {
        calls += 1;
        if (calls === 1) return new FakeSession(next, (child) => child.fail("usage limit reached", "usageLimitExceeded"));
        throw new Error("spawn EACCES");
      },
    };
    const session = new AccountSession(adapter, {}, accounts, 0);
    sessions.push(session);
    await session.initialize();
    let endedReason: string | undefined;
    session.on("session.ended", (event) => { endedReason = event.reason; });
    await expect(session.prompt("task")).rejects.toThrow("spawn EACCES");
    expect(endedReason).toBe("error");
    // Session is closed (so Klein shows Resume rather than sending to closed Account 1).
    expect(() => session.prompt("next")).toThrow("session is closed");
  });

  it("unwinds sendNative cleanly when closed mid-turn", async () => {
    const { session } = await harness([() => {}, (child) => child.succeed()]);
    let sendSettled = false;
    const origSend = session["sendNative"].bind(session);
    session["sendNative"] = (...args) => origSend(...args).finally(() => { sendSettled = true; });
    const turn = session.prompt("stuck");
    const rejected = expect(turn).rejects.toThrow("session closed before turn completed");
    await session.close();
    await rejected;
    await new Promise((r) => setTimeout(r, 10));
    expect(sendSettled).toBe(true);
  });

  it("says which account it goes on with, why, and until when", async () => {
    const resetsAt = Math.round(Date.now() / 1000) + 7_200;
    const { session } = await harness([(child) => { child.limits(resetsAt); child.fail(); }, (child) => child.succeed()]);
    const switches: unknown[] = [];
    session.on("notice", (event) => switches.push(event.accountSwitch));
    await session.prompt("task");
    expect(switches).toEqual([expect.objectContaining({ from: expect.objectContaining({ name: "Account 1" }), to: expect.objectContaining({ name: "Account 2" }), reason: "limit", resetsAt: resetsAt * 1000 })]);
  });
  it("names the accounts as they are called now", async () => {
    const directory = await mkdtemp(join(tmpdir(), "klein-names-")); folders.push(directory);
    process.env["KLEIN_ACCOUNTS_DIR"] = directory;
    const { session, accounts } = await harness([(child) => child.fail(), (child) => child.succeed()]);
    await writeFile(join(directory, "accounts.json"), JSON.stringify([{ ...accounts[1]!, label: "Work" }]));
    const seen: string[] = [];
    session.on("notice", (event) => { if (event.accountSwitch) seen.push(event.accountSwitch.to.name); });
    await session.prompt("hello");
    expect(seen).toEqual(["Work"]);
  });
  it("doesn't make up a reset nobody gave, nor try the account on the next message", async () => {
    const { session, children } = await harness([(child) => child.fail(), (child) => child.succeed()]);
    const switches: Array<{ from: { id: string }; resetsAt?: number } | undefined> = [];
    session.on("notice", (event) => switches.push(event.accountSwitch));
    await session.prompt("task");
    expect(switches).toHaveLength(1);
    expect(switches[0]).not.toHaveProperty("resetsAt");
    expect(accountCooldown("claude", switches[0]!.from.id)).toBeGreaterThan(Date.now() + 10 * 60_000);
    await session.prompt("next");
    expect(children).toHaveLength(2);
  });
  it("leaves an account another chat found used up, before sending anything to it", async () => {
    const { session, children, accounts } = await harness([(child) => child.succeed(), (child) => child.succeed()]);
    await session.prompt("one");
    coolDownAccount("claude", accounts[0]!.id, Date.now() + 3_600_000);
    await session.prompt("two");
    expect(children[0]!.inputs).toEqual(["one"]);
    expect(children[1]!.inputs).toEqual(["two"]);
  });
  it("says so with the first message of a chat that starts on another account", async () => {
    const accounts = [0, 1].map((index): StoredProviderAccount => ({ id: crypto.randomUUID(), provider: "claude", name: ["Work", "Personal"][index]!, enabled: true, env: { ACCOUNT: String(index) } }));
    coolDownAccount("claude", accounts[0]!.id, Date.now() + 3_600_000);
    const used: Array<string | undefined> = [];
    const adapter: ProviderAdapter = {
      id: "claude", capabilities: CLAUDE_CAPABILITIES, async detect() { return { provider: "claude", installed: true }; },
      async createSession(options) { used.push(options.env?.["ACCOUNT"]); return new FakeSession(options, (child) => child.succeed()); },
    };
    const session = await accountSession(adapter, {}, accounts) as AccountSession;
    sessions.push(session);
    const said: string[] = [];
    session.on("notice", (event) => said.push(event.message));
    await session.prompt("one");
    await session.prompt("two");
    expect(used).toEqual(["1"]);
    expect(said).toEqual(["Using Personal. Work reached its usage limit."]);
  });
  it("starts over on the next account when there is no history yet to resume", async () => {
    const { session, children, options } = await harness([(child) => child.fail(), (child) => child.succeed()], { failResume: true });
    await session.prompt("task");
    expect(options.map((option) => option.resume)).toEqual([undefined, "native-history", undefined]);
    expect(children.at(-1)!.inputs).toEqual(["task"]);
  });
  it("shows a turn the agent starts by itself", async () => {
    const { session, children } = await harness([(child) => child.succeed(), (child) => child.succeed()]);
    await session.prompt("task");
    const seen: string[] = [];
    session.on("turn.started", () => seen.push("started"));
    session.on("turn.completed", () => seen.push("completed"));
    children[0]!.wake();
    await vi.waitFor(() => expect(seen).toEqual(["started", "completed"]));
    expect(session.turnActive).toBe(false);
  });
  it("reads a reset out of a provider's own words", () => {
    const minute = 60_000;
    expect(saidResetsAt("Quota exhausted. Resets in 2h15m.", 0)).toBe(135 * minute);
    expect(saidResetsAt("Limit reached, resets in 1 day and 2 hours", 0)).toBe(26 * 60 * minute);
    expect(saidResetsAt("Too many requests, retry after 40 seconds", 0)).toBe(40_000);
    expect(saidResetsAt("usage limit reached", 0)).toBeUndefined();
  });
  it("stops at the limit when switching is manual, and goes on with the account chosen then", async () => {
    await setAccountSwitching("manual");
    const { session, children, options, accounts } = await harness([(child) => { child.progress(); child.fail(); }, (child) => child.succeed()]);
    const switches: unknown[] = [];
    session.on("notice", (event) => { if (event.accountSwitch) switches.push([event.accountSwitch.to.name, event.accountSwitch.reason]); });
    await expect(session.prompt("task")).rejects.toThrow("usage limit");
    expect(children).toHaveLength(1);
    expect((await accountLimits("claude")).has(accounts[0]!.id)).toBe(true);
    expect(session.account).toBe(accounts[0]!.id);

    await session.useAccount(accounts[1]!.id);
    expect(session.account).toBe(accounts[1]!.id);
    expect(await session.prompt("go on")).toMatchObject({ text: "done" });
    expect(options[1]?.resume).toBe("native-history");
    expect(children[1]?.inputs).toEqual(["go on"]);
    expect(switches).toEqual([["Account 2", "limit"]]);
  });
  it("keeps queued messages for when the turn has gone on", async () => {
    await setAccountSwitching("manual");
    const { session, children, accounts } = await harness([(child) => child.fail(), (child) => child.succeed()]);
    const first = session.prompt("first");
    const second = session.prompt("second");
    await expect(first).rejects.toThrow("usage limit");
    expect(session.queuedTurns).toMatchObject([{ input: "second", held: true }]);
    await session.useAccount(accounts[1]!.id);
    await session.prompt("go on");
    expect(await second).toMatchObject({ text: "done" });
    expect(children[1]?.inputs).toEqual(["go on", "second"]);
  });
  it("leaves a used-up account alone only when switching is automatic", async () => {
    await setAccountSwitching("manual");
    const { session, children, accounts } = await harness([(child) => child.succeed(), (child) => child.succeed()]);
    coolDownAccount("claude", accounts[0]!.id, Date.now() + 3_600_000);
    await session.prompt("mine to try");
    expect(children).toHaveLength(1);
  });
  it("stays with the account in use when going over to manual", async () => {
    const work = await addProviderAccount({ provider: "claude", name: "Work", env: { ACCOUNT: "work" } });
    await addProviderAccount({ provider: "codex", name: "Spare", env: { ACCOUNT: "spare" } });
    await writeFile(join(process.env["KLEIN_ACCOUNTS_DIR"]!, "limits.json"), JSON.stringify({ "claude:default": Date.now() + 3_600_000 }));
    await setAccountSwitching("manual");
    expect(await accountPreferences()).toEqual({ switching: "manual", use: { claude: work.id } });
    // Chosen again, it changes nothing.
    await preferProviderAccount("claude", "default");
    await setAccountSwitching("manual");
    expect((await accountPreferences()).use).toEqual({ claude: "default" });
  });
  it("says that an account was chosen, and changes nothing until the next turn", async () => {
    const { session, children, accounts } = await harness([(child) => child.succeed(), (child) => child.succeed()]);
    const switches: unknown[] = [];
    session.on("notice", (event) => switches.push([event.message, event.accountSwitch?.reason]));
    await session.useAccount(accounts[1]!.id);
    await session.useAccount(accounts[0]!.id);
    await session.prompt("one");
    expect(children).toHaveLength(1);
    await session.useAccount(accounts[1]!.id);
    await session.prompt("two");
    expect(children[1]?.inputs).toEqual(["two"]);
    expect(switches).toEqual([["Using Account 2.", "chosen"]]);
    await expect(session.useAccount("gone")).rejects.toThrow("Account not found");
  });
  it("starts on the account it is given, else the preferred one", async () => {
    const work = await addProviderAccount({ provider: "claude", name: "Work", env: { ACCOUNT: "work" } });
    const spare = await addProviderAccount({ provider: "claude", name: "Spare", env: { ACCOUNT: "spare" } });
    const { adapter, children, options } = await harness([(child) => child.succeed()]);
    const start = async (account?: string) => {
      const session = await accountSession({ ...adapter, async createSession(next) {
        options.push(next);
        const child = new FakeSession(next, (one) => one.succeed());
        children.push(child);
        return child;
      } }, account !== undefined ? { account } : {}) as AccountSession;
      sessions.push(session);
      return session;
    };
    const open = await start();
    const given = await start(spare.id);
    expect([open.account, given.account]).toEqual(["default", spare.id]);
    expect(options.at(-1)).not.toHaveProperty("account");

    await preferProviderAccount("claude", work.id);
    await open.prompt("hi");
    expect(open.account).toBe("default");
    expect((await start()).account).toBe(work.id);

    // One that was turned off can't be the preferred one.
    await updateProviderAccount(work.id, { enabled: false });
    expect((await start()).account).toBe("default");
    await expect(preferProviderAccount("claude", work.id)).rejects.toThrow("Account not found");
    expect(await accountPreferences()).toEqual({ switching: "automatic", use: { claude: work.id } });
  });
  it("remembers that the only account is used up, for when a second one is added", async () => {
    const context = await harness([(child) => { child.limits(Date.now() + 3_600_000); child.fail(); }]);
    const adapter = context.adapter;
    const session = await accountSession(adapter, { env: { ACCOUNT: "0" } }, context.accounts); sessions.push(session as AccountSession);
    expect(session).not.toBeInstanceOf(AccountSession);
    await session.prompt("hello").then(() => undefined, () => undefined);
    await vi.waitFor(() => expect(accountCooldown("claude", context.accounts[0]!.id)).toBeGreaterThan(Date.now() + 3_000_000));
  });
  it("keeps the limits another process wrote, and drops the ones that are over", async () => {
    const directory = await mkdtemp(join(tmpdir(), "klein-limits-")); folders.push(directory);
    process.env["KLEIN_ACCOUNTS_DIR"] = directory;
    const later = Date.now() + 3_600_000;
    await writeFile(join(directory, "limits.json"), JSON.stringify({ "pi:elsewhere": later, "pi:over": Date.now() - 1 }));
    coolDownAccount("pi", "here", later + 1);
    await vi.waitFor(async () => expect(JSON.parse(await readFile(join(directory, "limits.json"), "utf8")))
      .toEqual({ "pi:elsewhere": later, "pi:here": later + 1 }));
    expect([...await accountLimits("pi")].sort()).toEqual([["elsewhere", later], ["here", later + 1]]);
  });
  it("labels accounts, the CLI's own included, and falls back to the address", async () => {
    const directory = await mkdtemp(join(tmpdir(), "klein-labels-")); folders.push(directory);
    process.env["KLEIN_ACCOUNTS_DIR"] = directory;
    const added = await addProviderAccount({ provider: "codex", env: { CODEX_HOME: join(directory, "codex") }, enabled: false });
    expect(added).toMatchObject({ name: "Account 2", enabled: false });
    await updateProviderAccount(added.id, { enabled: true, email: "work@example.com" });
    await updateProviderAccount("default", { email: "me@example.com" }, "codex");
    expect((await providerAccounts("codex")).map((account) => account.name)).toEqual(["me@example.com", "work@example.com"]);
    await updateProviderAccount(added.id, { label: " Work " });
    await updateProviderAccount("default", { label: "Personal" }, "codex");
    expect((await providerAccounts("codex")).map((account) => account.name)).toEqual(["Personal", "Work"]);
    expect((await providerAccounts("claude")).map((account) => account.name)).toEqual(["Default account"]);
    expect(await listProviderAccounts()).toMatchObject([{ name: "Work", label: "Work", email: "work@example.com" }]);
    await updateProviderAccount(added.id, { label: "" });
    expect((await listProviderAccounts())[0]).toMatchObject({ name: "work@example.com" });
  });
  it("gives an account the user's chats and setup, and nothing of their sign-in", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "klein-profile-"))); folders.push(directory);
    process.env["KLEIN_ACCOUNTS_DIR"] = join(directory, "accounts");
    const original = join(directory, "claude");
    vi.stubEnv("CLAUDE_CONFIG_DIR", original);
    vi.stubEnv("GROK_HOME", join(directory, "grok"));
    await mkdir(join(original, "skills"), { recursive: true });
    await writeFile(join(original, "CLAUDE.md"), "be brief");
    await writeFile(join(original, ".credentials.json"), "secret");
    await writeFile(join(original, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "me@example.com" }, mcpServers: { docs: { command: "docs" } } }));
    const { id, loginCommand } = await addProviderAccount({ provider: "claude" });
    const home = join(directory, "accounts", id);
    expect(loginCommand).toContain("claude auth login");
    expect(await realpath(join(home, "projects"))).toBe(join(original, "projects"));
    expect(await readFile(join(home, "CLAUDE.md"), "utf8")).toBe("be brief");
    await expect(stat(join(home, ".credentials.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(JSON.parse(await readFile(join(home, ".claude.json"), "utf8"))).toEqual({ mcpServers: { docs: { command: "docs" } } });
    // Signed in and set up further since: the sign-in stays, what is new goes along.
    await writeFile(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "work@example.com" } }));
    await writeFile(join(original, "settings.json"), "{}");
    const [, account] = await providerAccounts("claude");
    await refreshAccountProfile(account!);
    expect((await lstat(join(home, "settings.json"))).isSymbolicLink()).toBe(true);
    expect(JSON.parse(await readFile(join(home, ".claude.json"), "utf8"))).toMatchObject({ oauthAccount: { emailAddress: "work@example.com" }, mcpServers: { docs: {} } });
    // SpaceXSI's program gets a folder of its own too.
    await writeFile(join(directory, "grok", "auth.json"), "secret").catch(async () => { await mkdir(join(directory, "grok")); await writeFile(join(directory, "grok", "auth.json"), "secret"); });
    const grok = await addProviderAccount({ provider: "cursor" });
    expect(grok.loginCommand).toContain("GROK_HOME=");
    await expect(stat(join(directory, "accounts", grok.id, "auth.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});
