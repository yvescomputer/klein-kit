import { BaseSession } from "./internal/base-session.js";
import { resultOnly } from "./result-only.js";
import type { UnstampedEvent } from "./internal/base-session.js";
import type { ProviderAdapter } from "./adapter.js";
import type { AgentSession, SessionOptions, TurnOptions, UserInput } from "./types/session.js";
import type { PermissionMode, PermissionRequest, PermissionResponse } from "./types/permissions.js";
import { accountCooldown, accountEnvironment, coolDownAccount, prepareCodexHistory, providerAccounts, type StoredProviderAccount } from "./accounts.js";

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

type NativeOptions = SessionOptions & { resume?: string; fork?: boolean };
export async function accountSession(
  adapter: ProviderAdapter,
  options: NativeOptions,
  preloadedAccounts?: StoredProviderAccount[],
): Promise<AgentSession> {
  const accounts = (preloadedAccounts ?? await providerAccounts(adapter.id)).filter((account) => account.enabled);
  // Preserve the native API (including steering) when no additional accounts exist.
  if (accounts.length === 1) return adapter.createSession(options);
  const first = accounts.findIndex((account) => accountCooldown(adapter.id, account.id) <= Date.now());
  const session = new AccountSession(adapter, options, accounts, Math.max(0, first));
  try { await session.initialize(); return session; }
  catch (error) { await session.close(); throw error; }
}

/** One stable session and turn queue across account changes; native history is resumed, never replayed. */
export class AccountSession extends BaseSession {
  #child!: AgentSession;
  #index: number;
  #failure: { code?: string; message: string } | undefined;
  #limits: Array<{ usedPercent?: number; resetsAt?: number }> = [];
  #interrupted = false;
  #generation = 0;
  #progress = false;
  #childEnded = false;
  #model: string | undefined;
  #drained: (() => void) | undefined;
  constructor(private adapter: ProviderAdapter, private initial: NativeOptions, private accounts: StoredProviderAccount[], index: number) {
    super(adapter.id, { ...adapter.capabilities, steering: "emulated" }, initial);
    this.#index = index;
    this.#model = initial.model;
  }
  async initialize(resume = this.initial.resume, fork = this.initial.fork, source?: StoredProviderAccount): Promise<void> {
    const tried = new Set<number>();
    while (true) {
      tried.add(this.#index);
      try { await this.#start(resume, fork, source); return; }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!isAccountAuthError(undefined, message)) throw error;
        coolDownAccount(this.provider, this.accounts[this.#index]!.id);
        const next = this.accounts.findIndex((account, index) => !tried.has(index) && accountCooldown(this.provider, account.id) <= Date.now());
        if (next < 0) throw error;
        this.emit({ type: "notice", level: "info", message: `${this.accounts[this.#index]!.name} could not authenticate. Switching to ${this.accounts[next]!.name}.` });
        this.#index = next;
      }
    }
  }
  async #start(resume?: string, fork?: boolean, source?: StoredProviderAccount): Promise<void> {
    const generation = ++this.#generation;
    const account = this.accounts[this.#index]!;
    if (this.provider === "codex" && resume !== undefined) await prepareCodexHistory(resume, account, this.accounts, { ...process.env, ...this.initial.env }, source);
    const providerOptions = this.provider === "claude" && account.id !== "default"
      ? { ...(this.initial.providerOptions as object ?? {}), subscriptionAuth: false, auth: undefined }
      : this.initial.providerOptions;
    const { beforeTurn: _before, onPermissionRequest: _permission, resume: _resume, fork: _fork, ...initial } = this.initial;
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
          // A completed turn overrides any transient session.error emitted earlier in the run.
          this.#failure = undefined;
          this.#drained?.();
          continue;
        }
        if (event.type === "limits.updated") this.#limits = event.limits;
        if (event.type === "tool.started" || event.type === "message.delta") this.#progress = true;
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
    const tried = new Set<string>();
    let nextInput = input;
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
      const resets = this.#limits.filter((limit) => (limit.usedPercent ?? 0) >= 100)
        .map((limit) => limit.resetsAt).filter((at): at is number => at !== undefined)
        .map((at) => at < 1e12 ? at * 1000 : at).filter((at) => at > Date.now());
      coolDownAccount(this.provider, account.id, resets.length ? Math.max(...resets) : undefined);
      const next = this.accounts.findIndex((candidate) => !tried.has(candidate.id) && candidate.enabled && accountCooldown(this.provider, candidate.id) <= Date.now());
      const resume = this.#child.nativeSessionId;
      if (next < 0 || (this.#progress && resume === undefined)) {
        if (failure) this.failTurn(message, terminalFailure?.code);
        else if (result) this.completeTurn(result);
        if (this.#childEnded) this.handleBackendExit(failure ? message : undefined);
        return;
      }
      if (this.#progress) nextInput = "Continue the previous request from where it stopped. The account reached its usage limit. Check the existing conversation and tool results; do not repeat completed actions.";
      ++this.#generation;
      this.withdrawPermissions();
      await this.#child.close();
      if (this.#interrupted || this.closed) { this.completeTurn({ stopReason: "interrupted" }); return; }
      this.#index = next;
      this.#limits = [];
      this.emit({ type: "notice", level: "info", message: `${account.name} ${signedOut ? "could not authenticate" : "reached its usage limit"}. Switching to ${this.accounts[next]!.name}.` });
      try {
        await this.initialize(resume, false, account);
      } catch (error) {
        const initError = error instanceof Error ? error.message : String(error);
        this.handleBackendExit(initError);
        return;
      }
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
