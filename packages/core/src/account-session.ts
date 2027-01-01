import { BaseSession } from "./internal/base-session.js";
import { resultOnly } from "./result-only.js";
import type { UnstampedEvent } from "./internal/base-session.js";
import type { ProviderAdapter } from "./adapter.js";
import type { AgentSession, SessionOptions, TurnOptions, UserInput } from "./types/session.js";
import type { PermissionMode, PermissionRequest, PermissionResponse } from "./types/permissions.js";
import type { AccountSwitch } from "./types/events.js";
import { accountCooldown, accountEnvironment, accountPreferences, coolDownAccount, loadAccountCooldowns, prepareCodexHistory, providerAccounts, refreshAccountProfile, type StoredProviderAccount } from "./accounts.js";
import { planResetsAt } from "./usage/plans.js";

/** Only account/request quotas qualify. Context, output, budget and tool limits never do. */
export function isAccountLimit(code: string | undefined, message: string): boolean {
  if (/context|token.?limit|max.?tokens|budget|turn.?limit/i.test(code ?? "")) return false;
  return /^(?:rate_limit(?:_error|_exceeded)?|usageLimitExceeded|quota_exceeded|insufficient_quota|429|RESOURCE_EXHAUSTED)$/i.test(code ?? "")
    || /(?:rate[ _-]?limit(?:ed| exceeded| reached)?|usage limit (?:reached|exceeded)|quota (?:exceeded|exhausted)|exceeded.{0,30}(?:usage|quota)|too many requests|you.ve hit your (?:usage )?limit|out of (?:usage|credits)|insufficient[_ ](?:quota|credits)|credit balance.{0,15}too low|resource.{0,20}exhausted|\b429\b)/i.test(message);
}

function isAccountAuthError(code: string | undefined, message: string): boolean {
  return /^(?:authentication_failed|not_authenticated|unauthorized|invalid_api_key|401|403)$/i.test(code ?? "")
    || /not (?:signed|logged) in|not authenticated|authentication (?:required|failed)|invalid (?:api[ _-]key|credentials)|please (?:log|sign) in|no (?:api[ _-]key|credentials)/i.test(message);
}

/**
 * What to send a session whose turn stopped at a limit halfway, once it runs
 * on another account: the history is there, so nothing is done twice.
 */
export const CONTINUE_AFTER_LIMIT = "Continue the previous request from where it stopped. The account reached its usage limit. Check the existing conversation and tool results; do not repeat completed actions.";

/** A plan that is used up, not a moment's "too many requests". */
const isPlanLimit = (code: string | undefined, message: string): boolean =>
  /usageLimitExceeded|quota|RESOURCE_EXHAUSTED/i.test(code ?? "")
  || /usage limit|hit your|quota|out of (?:usage|credits)|insufficient|credit balance|exhausted/i.test(message);

/** "Resets in 2h 15m", "retry after 40s": how some providers say it, with no event for it. */
export function saidResetsAt(message: string, now = Date.now()): number | undefined {
  const said = /\b(?:resets?|retry|try again|available)\s+(?:again\s+)?(?:in|after)\s+((?:\d+(?:\.\d+)?\s*[a-z]+[\s,]*(?:and\s+)?)+)/i.exec(message)?.[1];
  if (said === undefined) return undefined;
  const units: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };
  let total = 0;
  for (const [, count, unit] of said.matchAll(/(\d+(?:\.\d+)?)\s*(s|m|h|d)(?=ec|in|r|ay|our|\b|\d)/gi)) total += Number(count) * units[unit!.toLowerCase()]!;
  return total > 0 ? now + total : undefined;
}

/** A used-up plan whose reset nobody says: long enough not to try it on every message. */
const UNKNOWN_RESET_MS = 15 * 60_000;
const ASK_PLAN_MS = 4_000;

interface ReportedLimit { usedPercent?: number; resetsAt?: number }

/** When the account's limit lifts: what its events said, what the message said, else what its plan says. */
async function limitLiftsAt(
  adapter: ProviderAdapter, options: SessionOptions, account: StoredProviderAccount,
  limits: readonly ReportedLimit[], message: string, planned: boolean,
): Promise<number | undefined> {
  const reported = limits.filter((limit) => (limit.usedPercent ?? 0) >= 100)
    .map((limit) => limit.resetsAt).filter((at): at is number => at !== undefined)
    .map((at) => at < 1e12 ? at * 1000 : at).filter((at) => at > Date.now());
  if (reported.length > 0) return Math.max(...reported);
  const said = saidResetsAt(message);
  if (said !== undefined || !planned) return said;
  const binary = (await adapter.detect().catch(() => undefined))?.path;
  return planResetsAt(adapter.id, accountEnvironment(account, { ...process.env, ...options.env }), binary, ASK_PLAN_MS).catch(() => undefined);
}

/** The only account there is has nothing to switch to, but one added once it is used up should be the one in use. */
function noteLimits(session: AgentSession, adapter: ProviderAdapter, options: SessionOptions, account: StoredProviderAccount): void {
  let limits: readonly ReportedLimit[] = [];
  session.on("limits.updated", (event) => { limits = event.limits; });
  session.on("turn.failed", ({ error }) => {
    if (!isAccountLimit(error.code, error.message) || !isPlanLimit(error.code, error.message)) return;
    void limitLiftsAt(adapter, options, account, limits, error.message, true)
      .then((at) => coolDownAccount(adapter.id, account.id, at ?? Date.now() + UNKNOWN_RESET_MS), () => undefined);
  });
}

type NativeOptions = SessionOptions & { resume?: string; fork?: boolean };
export async function accountSession(
  adapter: ProviderAdapter,
  options: NativeOptions,
  preloadedAccounts?: StoredProviderAccount[],
): Promise<AgentSession> {
  await loadAccountCooldowns();
  const { switching, use } = await accountPreferences();
  const { account: asked, ...rest } = options;
  const enabled = (preloadedAccounts ?? await providerAccounts(adapter.id)).filter((account) => account.enabled);
  const preferred = enabled.find((account) => account.id === asked) ?? enabled.find((account) => account.id === use[adapter.id]);
  // The preferred one is tried first, then the others in their order.
  const accounts = preferred === undefined ? enabled : [preferred, ...enabled.filter((account) => account !== preferred)];
  // Preserve the native API (including steering) when no additional accounts exist.
  if (accounts.length === 1) {
    const session = await adapter.createSession(rest);
    noteLimits(session, adapter, rest, accounts[0]!);
    return session;
  }
  const first = switching === "manual" ? 0 : accounts.findIndex((account) => accountCooldown(adapter.id, account.id) <= Date.now());
  const session = new AccountSession(adapter, options, accounts, Math.max(0, first));
  try { await session.initialize(); return session; }
  catch (error) { await session.close(); throw error; }
}

/** One stable session and turn queue across account changes; native history is resumed, never replayed. */
export class AccountSession extends BaseSession {
  #child!: AgentSession;
  #index: number;
  #failure: { code?: string; message: string } | undefined;
  #limits: ReportedLimit[] = [];
  #interrupted = false;
  #generation = 0;
  #progress = false;
  #childEnded = false;
  #model: string | undefined;
  /** The agent did something here, so there is a history to go on from. */
  #established = false;
  /** A turn the agent started itself, such as a background agent's report. */
  #own: string | undefined;
  /** Started on another account than the first: said with the first message, once someone listens. */
  #announce = false;
  #drained: (() => void) | undefined;
  /** Chosen for the next turn. */
  #chosen: string | undefined;
  constructor(private adapter: ProviderAdapter, private initial: NativeOptions, private accounts: StoredProviderAccount[], index: number) {
    super(adapter.id, { ...adapter.capabilities, steering: "emulated" }, initial);
    this.#index = index;
    this.#announce = index > 0;
    this.#model = initial.model;
  }
  get account(): string { return this.#chosen ?? this.accounts[this.#index]!.id; }
  async useAccount(id: string): Promise<void> {
    await this.#readAccounts();
    if (!this.accounts.some((account) => account.id === id)) throw new Error("Account not found");
    this.#chosen = id;
  }
  /** Go over to the account chosen since the last turn. */
  async #goToChosen(): Promise<void> {
    const chosen = this.accounts.findIndex((account) => account.id === this.#chosen);
    this.#chosen = undefined;
    if (chosen < 0 || chosen === this.#index) return;
    this.#announce = false;
    await this.#switchTo(chosen, accountCooldown(this.provider, this.accounts[this.#index]!.id) > Date.now() ? "limit" : "chosen");
  }
  async initialize(resume = this.initial.resume, fork = this.initial.fork, source?: StoredProviderAccount): Promise<void> {
    const tried = new Set<number>();
    while (true) {
      tried.add(this.#index);
      try { await this.#start(resume, fork, source); return; }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!isAccountAuthError(undefined, message) || (await accountPreferences()).switching === "manual") throw error;
        coolDownAccount(this.provider, this.accounts[this.#index]!.id);
        const next = this.accounts.findIndex((account, index) => !tried.has(index) && accountCooldown(this.provider, account.id) <= Date.now());
        if (next < 0) throw error;
        this.#announceSwitch(this.accounts[this.#index]!, this.accounts[next]!, "signed-out");
        this.#index = next;
      }
    }
  }
  #announceSwitch(from: StoredProviderAccount, to: StoredProviderAccount, reason: AccountSwitch["reason"]): void {
    this.#announce = false;
    const resetsAt = reason === "limit" ? accountCooldown(this.provider, from.id) : 0;
    this.emit({
      type: "notice",
      level: "info",
      message: reason === "chosen" ? `Using ${to.name}.`
        : `Using ${to.name}. ${from.name} ${reason === "limit" ? "reached its usage limit" : "is signed out"}.`,
      accountSwitch: {
        from: { id: from.id, name: from.name },
        to: { id: to.id, name: to.name },
        reason,
        // A short pause is ours, not something the provider said.
        ...(resetsAt > Date.now() + 2 * 60_000 && !this.#guessed.has(from.id) ? { resetsAt } : {}),
      },
    });
  }
  /** An account may have been added or given a label since this began. */
  async #readAccounts(): Promise<void> {
    const latest = await providerAccounts(this.provider).catch(() => []);
    const names = new Map(latest.map(({ id, name }) => [id, name]));
    const known = new Set(this.accounts.map(({ id }) => id));
    this.accounts = [
      ...this.accounts.map((account) => ({ ...account, name: names.get(account.id) ?? account.name })),
      // The CLI's own is only missing where it was left out on purpose.
      ...latest.filter((account) => account.enabled && account.id !== "default" && !known.has(account.id)),
    ];
  }
  /** Accounts whose reset nobody said. */
  #guessed = new Set<string>();
  /** The first account that isn't waiting for its limit, the preferred one first. */
  #free(tried: ReadonlySet<string> = new Set()): number {
    return this.accounts.findIndex((candidate) => !tried.has(candidate.id) && accountCooldown(this.provider, candidate.id) <= Date.now());
  }
  /** Go on under another account, from the same history where there is one. */
  async #switchTo(next: number, reason: AccountSwitch["reason"]): Promise<void> {
    const from = this.accounts[this.#index]!;
    const resume = this.#child.nativeSessionId;
    ++this.#generation;
    this.withdrawPermissions();
    await this.#child.close();
    if (this.closed) return;
    this.#index = next;
    this.#limits = [];
    this.#announceSwitch(from, this.accounts[next]!, reason);
    try {
      await this.initialize(resume, resume === undefined ? this.initial.fork : false, from);
    } catch (error) {
      // Nothing was said yet, so there may be no history to find: start it as it was first started.
      if (this.#established || this.closed) throw error;
      await this.initialize();
    }
  }
  async #start(resume?: string, fork?: boolean, source?: StoredProviderAccount): Promise<void> {
    const generation = ++this.#generation;
    const account = this.accounts[this.#index]!;
    await refreshAccountProfile(account);
    if (this.provider === "codex" && resume !== undefined) await prepareCodexHistory(resume, account, this.accounts, { ...process.env, ...this.initial.env }, source);
    const providerOptions = this.provider === "claude" && account.id !== "default"
      ? { ...(this.initial.providerOptions as object ?? {}), subscriptionAuth: false, auth: undefined }
      : this.initial.providerOptions;
    const { beforeTurn: _before, onPermissionRequest: _permission, resume: _resume, fork: _fork, account: _account, ...initial } = this.initial;
    const child = await this.adapter.createSession({
      ...initial,
      ...(this.#model !== undefined ? { model: this.#model } : {}),
      permissionMode: this.permissionMode,
      providerOptions,
      env: accountEnvironment(account, { ...process.env, ...this.initial.env }),
      ...(resume !== undefined ? { resume } : {}),
      ...(fork !== undefined ? { fork } : {}),
    });
    if (this.closed || generation !== this.#generation) { await child.close(); return; }
    this.#childEnded = false;
    this.#child = child;
    this.nativeSessionId = child.nativeSessionId ?? resume;
    void this.#pump(child, generation, account);
  }
  async #pump(child: AgentSession, generation: number, account: StoredProviderAccount): Promise<void> {
    try {
      for await (const event of child) {
        if (generation !== this.#generation || this.closed) break;
        if (event.type === "session.ended") {
          this.#childEnded = true;
          this.#drained?.();
          if (!this.turnActive) this.handleBackendExit(event.reason === "error" ? "The provider exited." : undefined);
          continue;
        }
        // Nobody prompted this one: it runs like any other turn, so the chat shows it and Stop reaches it.
        if (event.type === "turn.started" && !this.turnActive) { this.#own = event.turnId; this.adoptOwnTurn(); continue; }
        if (this.#own !== undefined && (event.type === "turn.failed" || event.type === "turn.completed") && event.turnId === this.#own) {
          this.#own = undefined;
          if (event.type === "turn.failed") this.failTurn(event.error.message, event.error.code);
          else this.completeTurn(event.result);
          continue;
        }
        if (event.type === "turn.failed") {
          this.#failure = event.error;
          this.#drained?.();
          continue;
        }
        if (event.type === "session.error") {
          if (!this.turnActive) this.emit({ type: "session.error", error: event.error });
          this.#failure = event.error;
          continue;
        }
        if (event.type === "turn.completed") {
          this.#established = true;
          // A completed turn overrides any transient session.error emitted earlier in the run.
          this.#failure = undefined;
          this.#drained?.();
          continue;
        }
        if (event.type === "limits.updated") this.#limits = event.limits;
        if (event.type === "tool.started" || event.type === "message.delta") this.#progress = this.#established = true;
        if (event.type === "model.changed") this.#model = event.model;
        if (["turn.started", "turn.queued", "turn.steered", "permission.resolved"].includes(event.type)) continue;
        const { provider: _provider, sessionId: _session, timestamp: _timestamp, turnId: _turn, ...payload } = event;
        this.emit(this.#forAccount(payload as UnstampedEvent, account));
      }
    } catch (error) {
      if (!this.closed && generation === this.#generation) this.emit({ type: "notice", level: "warning", message: String(error) });
    } finally {
      if (generation === this.#generation) this.#drained?.();
    }
  }
  /** MCP sign-ins are kept per account, so what a server's state holds for is the account it ran on. */
  #forAccount(event: UnstampedEvent, { id, name }: StoredProviderAccount): UnstampedEvent {
    if (id === "default") return event;
    if (event.type === "mcp.connected") return { ...event, account: { id, name } };
    return event.type === "notice" && event.mcp ? { ...event, mcp: { ...event.mcp, account: { id, name } } } : event;
  }
  protected async sendNative(input: UserInput, options: TurnOptions, _turnId: string): Promise<void> {
    this.#interrupted = false;
    await this.#readAccounts();
    const { switching } = await accountPreferences();
    try {
      await this.#goToChosen();
    } catch (error) {
      this.handleBackendExit(error instanceof Error ? error.message : String(error));
      return;
    }
    const tried = new Set<string>();
    let nextInput = input;
    // Another chat may have found out already that this account is used up.
    if (switching === "automatic" && accountCooldown(this.provider, this.accounts[this.#index]!.id) > Date.now()) {
      const free = this.#free();
      if (free >= 0) await this.#switchTo(free, "limit");
    } else if (this.#announce) {
      const first = this.accounts[0]!;
      if (accountCooldown(this.provider, first.id) > Date.now()) this.#announceSwitch(first, this.accounts[this.#index]!, "limit");
    }
    this.#announce = false;
    while (!this.closed) {
      if (this.consumeEarlyInterrupt() || this.#interrupted) { this.completeTurn({ stopReason: "interrupted" }); return; }
      this.#failure = undefined;
      this.#progress = false;
      const account = this.accounts[this.#index]!;
      tried.add(account.id);
      let result: Awaited<ReturnType<AgentSession["prompt"]>> | undefined;
      let failure: unknown;
      const drained = new Promise<void>((resolve) => { this.#drained = resolve; });
      let sent = false;
      try { const turn = this.#child.prompt(nextInput, options); sent = true; result = await resultOnly(turn); } catch (error) { failure = error; }
      if (sent) await drained;
      this.#drained = undefined;
      const terminalFailure = this.#failure as { code?: string; message: string } | undefined;
      const message = terminalFailure?.message ?? (failure instanceof Error ? failure.message : result?.stopDetail ?? "");
      const limited = isAccountLimit(terminalFailure?.code, message);
      const signedOut = isAccountAuthError(terminalFailure?.code, message);
      if ((!limited && !signedOut) || this.#interrupted || this.closed) {
        if (failure) this.failTurn(message || String(failure), terminalFailure?.code);
        else if (result) this.completeTurn(result);
        if (this.#childEnded) this.handleBackendExit(failure ? message : undefined);
        return;
      }
      const planned = limited && isPlanLimit(terminalFailure?.code, message);
      const resetsAt = limited ? await limitLiftsAt(this.adapter, this.initial, account, this.#limits, message, planned) : undefined;
      if (planned && resetsAt === undefined) this.#guessed.add(account.id); else this.#guessed.delete(account.id);
      coolDownAccount(this.provider, account.id, resetsAt ?? (planned ? Date.now() + UNKNOWN_RESET_MS : undefined));
      // Read again: the turn may have taken hours.
      const next = (await accountPreferences()).switching === "manual" ? -1 : this.#free(tried);
      if (this.#interrupted || this.closed) { this.completeTurn({ stopReason: "interrupted" }); return; }
      if (next < 0 || (this.#progress && this.#child.nativeSessionId === undefined)) {
        if (planned) this.leaveQueueWaiting();
        if (failure) this.failTurn(message, terminalFailure?.code);
        else if (result) this.completeTurn(result);
        if (this.#childEnded) this.handleBackendExit(failure ? message : undefined);
        return;
      }
      if (this.#progress) nextInput = CONTINUE_AFTER_LIMIT;
      try {
        await this.#switchTo(next, signedOut && !limited ? "signed-out" : "limit");
      } catch (error) {
        this.handleBackendExit(error instanceof Error ? error.message : String(error));
        return;
      }
      if (this.#interrupted || this.closed) { this.completeTurn({ stopReason: "interrupted" }); return; }
    }
  }
  protected async respondNative(request: PermissionRequest, response: PermissionResponse): Promise<void> { await this.#child.respond(request.id, response); }
  protected async interruptNative(): Promise<void> { this.#interrupted = true; await this.#child?.interrupt(); }
  protected async closeNative(): Promise<void> { ++this.#generation; this.#drained?.(); await this.#child?.close(); }
  override async listModels() { return this.#child.listModels(); }
  override async setModel(model: string): Promise<void> { await this.#child.setModel(model); this.#model = model; }
  override async setPermissionMode(mode: PermissionMode): Promise<void> { await this.#child.setPermissionMode(mode); this.permissionMode = mode; }
  raw<T = unknown>(): T { return this.#child.raw<T>(); }
}
