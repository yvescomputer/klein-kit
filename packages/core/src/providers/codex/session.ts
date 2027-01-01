import { BaseSession } from "../../internal/base-session.js";
import { plainReply } from "./directives.js";
import { additionalDirectories, promptWithDirectories } from "../../internal/directories.js";
import type { UnstampedEvent } from "../../internal/base-session.js";
import { ProtocolError } from "../../errors.js";
import type { ChecklistItem, FileChange, McpServerProblem, RateLimit, SubagentInfo, ToolInvocation } from "../../types/events.js";
import type {
  PermissionMode,
  PermissionQuestion,
  PermissionRequest,
  PermissionResponse,
} from "../../types/permissions.js";
import type { ModelInfo, ProviderCapabilities } from "../../types/provider.js";
import type { McpServerConfig, SessionOptions, TurnOptions, UserInput } from "../../types/session.js";
import type { CodexRequestId, CodexRpcConnection, CodexRpcMessage } from "./protocol.js";

type JsonObject = Record<string, unknown>;

/** Fail visibly instead of looping forever if app-server returns a broken cursor chain. */
const MAX_MODEL_LIST_PAGES = 100;
/**
 * An app-server that never answers its handshake (stuck on a keyring or an
 * auth prompt) fails the start, and createSession closes it, instead of
 * hanging there for the life of the app.
 */
const START_TIMEOUT_MS = 60_000;
/** How long close() waits on a graceful `turn/interrupt` before forcing teardown. */
const CLOSE_INTERRUPT_TIMEOUT_MS = 2_000;

/** What a spawned agent's effort is when its spawn names none (else it's the parent's). */
const SUBAGENT_EFFORT_KEY = "agents.default_subagent_reasoning_effort";

/**
 * The same policy in the two shapes app-server wants: `thread/start` and
 * `thread/resume` take `sandbox: SandboxMode`, while `turn/start` and
 * `thread/settings/update` take `sandboxPolicy: SandboxPolicy`. Sending the
 * wrong one is silently ignored and the thread runs with default permissions.
 */
interface NativePolicy {
  approvalPolicy: "untrusted" | "on-request" | "never";
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  sandboxPolicy:
    | { type: "readOnly"; networkAccess: false }
    | {
        type: "workspaceWrite";
        writableRoots: string[];
        networkAccess: false;
        excludeTmpdirEnvVar: false;
        excludeSlashTmp: false;
      }
    | { type: "dangerFullAccess" };
}

export class CodexSession extends BaseSession {
  readonly #connection: CodexRpcConnection;
  readonly #cwd: string;
  /** Where the workspace-write sandbox lets the agent write: its cwd and the session's additional folders. */
  readonly #roots: string[];
  /** Latest proposed changes per fileChange item; the approval request carries none. */
  readonly #fileChanges = new Map<string, FileChange[]>();
  readonly #rateLimits = new Map<string, RateLimit>();
  readonly #emittedFileChanges = new Set<string>();
  readonly #streamedToolOutput = new Set<string>();
  /** Threads spawned as collab subagents; their events are scoped, not dropped. */
  readonly #subagentThreads = new Set<string>();
  /** Subagents whose card has its outcome; a later close must not overwrite it. */
  readonly #settledSubagents = new Set<string>();
  /** Each subagent's latest reply, the summary when its own turn ends. */
  readonly #subagentReplies = new Map<string, string>();
  #scopedSubagentId: string | undefined;
  /** The effort turns run at now, as far as this session set or was told it. */
  #effort: string | undefined;
  /**
   * The agents an Ultra turn delegated to, as one workflow. It is open while
   * the turn runs or any of them works, so a turn that follows while they
   * still do adds to it.
   */
  #ultra: { info: SubagentInfo; working: Set<string> } | undefined;
  /** Which Ultra run each of its agents belongs to, for what is said of one after that run ended. */
  readonly #ultraAgents = new Map<string, SubagentInfo>();
  /** Subagents that reported back, so a later turn of theirs is known for a new start. */
  readonly #doneSubagents = new Set<string>();
  /** A named permission profile excludes `sandbox`/`sandboxPolicy` on every call. */
  readonly #permissionProfile: boolean;
  #nativeTurnId: string | undefined;
  #sdkTurnId: string | undefined;
  /**
   * Native turns an `error` already failed. Their `turn/completed` follows,
   * by which time the next queued prompt may be running; it must not fail too.
   */
  readonly #settledNativeTurns = new Set<string>();
  /** Reasoning items whose summary has begun a section, so the next one starts a paragraph. */
  readonly #reasoningSections = new Set<string>();
  /**
   * JSON-RPC id of each server request still waiting on us, to the permission
   * request it became: a command approval goes by its approvalId instead.
   */
  readonly #permissionIds = new Map<string, string>();
  #turnStart: Promise<unknown> | undefined;
  #sessionStarted = false;
  /** Each MCP server's state as last reported, so a repeat stays quiet. */
  readonly #reportedMcp = new Map<string, "connected" | McpServerProblem["problem"]>();
  #unsubscribe: Array<() => void>;
  /** The thread's model, and the model and effort it started with. */
  #model: string | undefined;
  #startModel: string | undefined;
  #startEffort: string | undefined;
  /** An effort was sent; `turn/start` keeps it for the turns after. */
  #effortApplied = false;
  /** Cached raw `model/list` entries for this connection so `#defaultEffort()` is 0ms. */
  #cachedRawModels: JsonObject[] | undefined;

  constructor(
    capabilities: ProviderCapabilities,
    options: SessionOptions,
    connection: CodexRpcConnection,
  ) {
    super("codex", capabilities, options);
    this.#connection = connection;
    this.#cwd = options.cwd ?? process.cwd();
    this.#roots = [this.#cwd, ...additionalDirectories(options)];
    this.#permissionProfile = objectOrEmpty(options.providerOptions)["permissions"] !== undefined;
    this.#unsubscribe = [
      connection.onMessage((message) => this.receive(message)),
      connection.onInvalidMessage((line) => this.#unknown(line, "non-json")),
      connection.onExit((error, details) => this.handleBackendExit(error, details)),
    ];
  }

  /** Start a thread, go on in `resume`'s, or (with `fork`) in a copy of it. */
  async initialize(resume?: string, fork = false): Promise<void> {
    await this.#connection.request("initialize", {
      clientInfo: { name: "klein-kit", title: "Klein Kit", version: "1.4.0" },
      capabilities: { experimentalApi: true, requestAttestation: false },
    }, START_TIMEOUT_MS);
    this.#connection.notify("initialized");

    const rawProviderOptions = objectOrEmpty(this.options.providerOptions);
    const textOnly = rawProviderOptions["textOnly"] === true;
    const { textOnly: _textOnly, ...providerOptions } = rawProviderOptions;
    const config: JsonObject = { ...objectOrEmpty(providerOptions["config"]) };
    if (this.options.reasoningEffort !== undefined) {
      config["model_reasoning_effort"] = this.options.reasoningEffort;
    }
    if (!textOnly && this.options.mcpServers !== undefined) {
      config["mcp_servers"] = mcpServerConfig(this.options.mcpServers);
    }
    if (!textOnly) {
      const subagents = await this.#subagentEffort(config);
      if (subagents !== undefined) config[SUBAGENT_EFFORT_KEY] = subagents;
      // The thread takes a sandbox mode, not a policy: its writable roots come from config.
      if (this.#roots.length > 1) {
        config["sandbox_workspace_write"] = {
          ...objectOrEmpty(config["sandbox_workspace_write"]),
          writable_roots: this.#roots.slice(1),
        };
      }
    }

    const policy = nativePolicy(this.permissionMode, this.#roots);
    const instructions = textOnly ? this.options.systemPrompt : promptWithDirectories(this.options);
    const common: JsonObject = {
      ...providerOptions,
      cwd: this.#cwd,
      approvalPolicy: policy.approvalPolicy,
      ...(this.#permissionProfile ? {} : { sandbox: policy.sandbox }),
      ...(this.options.model !== undefined ? { model: this.options.model } : {}),
      ...(textOnly && resume === undefined
        ? {
            ephemeral: true,
            isolatedDynamicTools: true,
            ...(instructions !== undefined ? { baseInstructions: instructions } : {}),
          }
        : instructions !== undefined
          ? { developerInstructions: instructions }
          : {}),
      ...(Object.keys(config).length > 0 ? { config } : {}),
    };
    const method = resume === undefined ? "thread/start" : fork ? "thread/fork" : "thread/resume";
    const startParams = resume === undefined
      ? common
      // Nothing here reads history; paginated threads deprecate full hydration.
      : { ...common, threadId: resume, excludeTurns: true };
    let rawResponse: unknown;
    try {
      rawResponse = await this.#connection.request(method, startParams, START_TIMEOUT_MS);
    } catch (error) {
      // Older codex app-servers don't know `isolatedDynamicTools`; fall back gracefully.
      if (textOnly && resume === undefined && startParams["isolatedDynamicTools"] === true) {
        const { isolatedDynamicTools: _isolated, baseInstructions, ...fallback } = startParams;
        rawResponse = await this.#connection.request(
          method,
          { ...fallback, ...(baseInstructions !== undefined ? { developerInstructions: baseInstructions } : {}) },
          START_TIMEOUT_MS,
        );
      } else {
        throw error;
      }
    }
    const response = objectOrEmpty(rawResponse);
    const nativeSessionId = stringValue(objectOrEmpty(response["thread"])["id"]) ?? (fork ? undefined : resume);
    if (!nativeSessionId) throw new Error("codex thread response did not include a thread id");
    this.#model = this.#startModel = stringValue(response["model"]);
    this.#startEffort = stringValue(response["reasoningEffort"]);
    this.#effort = this.#startEffort ?? this.options.reasoningEffort;
    this.#emitSessionStarted(nativeSessionId, response, stringValue(response["model"]));
  }

  raw<T = unknown>(): T {
    return this.#connection as T;
  }

  override async setModel(model: string): Promise<void> {
    await this.#connection.request("thread/settings/update", {
      threadId: this.#requireThread(),
      model,
    });
    this.#model = model;
    this.emit({ type: "model.changed", model });
  }

  override async listModels(): Promise<ModelInfo[]> {
    const [models, configured] = await Promise.all([this.#listedModels(), this.#configuredDefaults()]);
    const listed = withConfiguredDefault(models, configured.model);
    if (configured.serviceTier === undefined) return listed;
    const fast = isFastTier(configured.serviceTier);
    return listed.map((model) => ({ ...model, defaultFastMode: fast && model.supportsFastMode !== false }));
  }

  /**
   * A thread inherits the project's model and service tier from config.toml,
   * even when model/list advertises different defaults. Session overrides
   * take precedence over both.
   */
  async #configuredDefaults(): Promise<{ model: string | undefined; serviceTier: string | undefined }> {
    const options = objectOrEmpty(this.options.providerOptions);
    const own = objectOrEmpty(options["config"]);
    let config: JsonObject = {};
    try {
      const response = objectOrEmpty(await this.#connection.request("config/read", { cwd: this.#cwd }));
      config = objectOrEmpty(response["config"]);
    } catch {
      // Older app-servers only have model/list.
    }
    return {
      model: stringValue(own["model"]) || stringValue(config["model"]) || undefined,
      serviceTier: options["serviceTier"] === null
        ? "default"
        : stringValue(options["serviceTier"]) ?? stringValue(own["service_tier"]) ?? stringValue(config["service_tier"]),
    };
  }

  async #listedModels(): Promise<ModelInfo[]> {
    const rawEntries = await this.#fetchRawModels(true);
    return parseCodexModels({ data: rawEntries });
  }

  async #fetchRawModels(forceRefresh = false): Promise<JsonObject[]> {
    if (!forceRefresh && this.#cachedRawModels !== undefined) return this.#cachedRawModels;
    const rawEntries: JsonObject[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    for (let page = 0; page < MAX_MODEL_LIST_PAGES; page += 1) {
      const response = objectOrEmpty(await this.#connection.request(
        "model/list",
        cursor === undefined ? {} : { cursor },
      ));
      // Validate shape through parseCodexModels so malformed pages still throw ProtocolError.
      parseCodexModels(response);
      if (Array.isArray(response["data"])) {
        for (const item of response["data"]) rawEntries.push(objectOrEmpty(item));
      }

      const nextCursor = response["nextCursor"];
      if (nextCursor == null) {
        this.#cachedRawModels = rawEntries;
        return rawEntries;
      }
      if (typeof nextCursor !== "string" || nextCursor.length === 0) {
        throw new ProtocolError("codex", "Codex model/list returned an invalid nextCursor");
      }
      if (seenCursors.has(nextCursor)) {
        throw new ProtocolError("codex", "Codex model/list repeated a pagination cursor");
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    throw new ProtocolError(
      "codex",
      `Codex model/list exceeded ${MAX_MODEL_LIST_PAGES} pages`,
    );
  }

  /**
   * Codex gives a spawned agent its parent's effort, so the level a chat picks
   * (at the start or for a turn) would run every subagent too. They're held at
   * the level the thread would have without one of ours: the user's
   * configured effort, else the model's default. Nothing when the user's
   * config, or the caller's, already says what subagents get.
   */
  async #subagentEffort(overrides: JsonObject): Promise<string | undefined> {
    if (overrides[SUBAGENT_EFFORT_KEY] !== undefined) return undefined;
    if (objectOrEmpty(overrides["agents"])["default_subagent_reasoning_effort"] !== undefined) return undefined;
    try {
      const read = objectOrEmpty(objectOrEmpty(await this.#connection.request("config/read", { cwd: this.#cwd }))["config"]);
      if (stringValue(objectOrEmpty(read["agents"])["default_subagent_reasoning_effort"]) !== undefined) return undefined;
      return stringValue(read["model_reasoning_effort"])
        ?? await this.#modelDefaultEffort(this.options.model ?? stringValue(read["model"]));
    } catch {
      // An app-server without config/read: subagents keep the parent's effort.
      return undefined;
    }
  }

  /**
   * The effort the thread ran at before one was set: what it started with
   * while it's still on that model, else the current model's own default.
   * A model model/list doesn't describe (a custom id) falls back to the
   * starting effort, then to the default model's, so a reset always names a level.
   */
  async #defaultEffort(): Promise<string | undefined> {
    if (this.#startEffort !== undefined && this.#model === this.#startModel) return this.#startEffort;
    return await this.#modelDefaultEffort(this.#model, this.#startEffort);
  }

  /**
   * A model's default effort from model/list; for one it doesn't describe,
   * `orElse`, then the default model's.
   */
  async #modelDefaultEffort(model: string | undefined, orElse?: string): Promise<string | undefined> {
    const entries = await this.#fetchRawModels();
    const entry = entries.find((listed) =>
      model === undefined
        ? listed["isDefault"] === true
        : stringValue(listed["model"] ?? listed["id"]) === model);
    const own = entry !== undefined ? stringValue(entry["defaultReasoningEffort"]) : undefined;
    if (own !== undefined) return own;
    const flagged = entries.find((listed) => listed["isDefault"] === true);
    const fallback = flagged !== undefined ? stringValue(flagged["defaultReasoningEffort"]) : undefined;
    return orElse ?? fallback;
  }

  override async setPermissionMode(mode: PermissionMode): Promise<void> {
    const policy = nativePolicy(mode, this.#roots);
    // Taken before the round trip: turn/start carries its own policy, so a
    // prompt sent while the update is in flight must already use the new mode.
    const previous = this.permissionMode;
    this.permissionMode = mode;
    try {
      await this.#connection.request("thread/settings/update", {
        threadId: this.#requireThread(),
        approvalPolicy: policy.approvalPolicy,
        ...(this.#permissionProfile ? {} : { sandboxPolicy: policy.sandboxPolicy }),
      });
    } catch (error) {
      if (this.permissionMode === mode) this.permissionMode = previous;
      throw error;
    }
    this.emit({ type: "mode.changed", mode });
  }

  /** Public for fixture tests and embedders supplying their own transport. */
  receive(message: CodexRpcMessage): void {
    const method = message.method;
    if (method === undefined) {
      this.#unknown(message, message.error ? "response.error" : "response");
      return;
    }
    if (message.id === undefined) this.#receiveNotification(method, message);
    else this.#receiveServerRequest(method, message.id, message);
  }

  protected async sendNative(
    input: UserInput,
    options: TurnOptions,
    turnId: string,
  ): Promise<void> {
    const threadId = this.#requireThread();
    this.#sdkTurnId = turnId;
    const providerOptions = objectOrEmpty(options.providerOptions);
    const policy = nativePolicy(this.permissionMode, this.#roots);
    const profile = this.#permissionProfile || providerOptions["permissions"] !== undefined;
    // The default is the model this turn runs on.
    if (options.model !== undefined) this.#model = options.model;
    // An effort lasts for the turns after it too, and `null` isn't a reset:
    // going back to the default means naming the default.
    const effort = options.reasoningEffort === null
      ? (this.#effortApplied ? await this.#defaultEffort() : undefined)
      : options.reasoningEffort;
    const started = this.#connection.request("turn/start", {
      ...providerOptions,
      threadId,
      input: nativeUserInput(input),
      approvalPolicy: policy.approvalPolicy,
      ...(profile ? {} : { sandboxPolicy: policy.sandboxPolicy }),
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(effort !== undefined ? { effort } : {}),
      // Omission preserves the thread's tier, whereas null explicitly clears it.
      ...(options.fastMode !== undefined ? { serviceTier: options.fastMode ? "priority" : null } : {}),
    });
    if (effort !== undefined) {
      this.#effortApplied = options.reasoningEffort !== null;
      this.#effort = effort;
    }
    this.#turnStart = started;
    try {
      const turn = objectOrEmpty(objectOrEmpty(await started)["turn"]);
      this.#nativeTurnId = stringValue(turn["id"]) ?? this.#nativeTurnId;
    } catch (error) {
      this.#sdkTurnId = undefined;
      throw error;
    } finally {
      if (this.#turnStart === started) this.#turnStart = undefined;
    }
  }

  protected override get acceptsAdvice(): boolean { return true; }

  protected override async steerNative(input: UserInput, turnId: string): Promise<void> {
    const threadId = this.#requireThread();
    // The native turn id, which turn/steer must name, exists once turn/start has answered.
    await this.#turnStart?.catch(() => undefined);
    const into = this.#sdkTurnId;
    const expectedTurnId = this.#nativeTurnId;
    if (into === undefined || expectedTurnId === undefined) throw new Error("no Codex turn is running");
    await this.#connection.request("turn/steer", { threadId, input: nativeUserInput(input), expectedTurnId });
    // Accepted input is the turn's to answer: it goes on until it has read it.
    this.steerTaken(turnId, into);
  }

  protected async respondNative(
    request: PermissionRequest,
    response: PermissionResponse,
  ): Promise<void> {
    const raw = objectOrEmpty(request.raw);
    const id = raw["id"];
    const method = stringValue(raw["method"]);
    const params = objectOrEmpty(raw["params"]);
    if ((typeof id !== "string" && typeof id !== "number") || !method) {
      throw new Error("invalid Codex permission request payload");
    }
    this.#permissionIds.delete(String(id));

    switch (method) {
      case "item/commandExecution/requestApproval":
      case "item/fileChange/requestApproval":
        this.#connection.respond(id, { decision: approvalDecision(params, response) });
        return;
      case "item/permissions/requestApproval": {
        // A negotiation, not a yes/no: hand back the profile we are willing to grant.
        if (isObject(response.updatedInput)) {
          this.#connection.respond(id, response.updatedInput);
          return;
        }
        const requested = objectOrEmpty(params["permissions"]);
        const permissions: JsonObject = {};
        if (response.behavior === "allow") {
          if (requested["network"] != null) permissions["network"] = requested["network"];
          if (requested["fileSystem"] != null) permissions["fileSystem"] = requested["fileSystem"];
        }
        this.#connection.respond(id, {
          permissions,
          scope: response.scope === "session" ? "session" : "turn",
        });
        return;
      }
      case "item/tool/requestUserInput": {
        const answers: JsonObject = {};
        if (response.behavior === "allow") {
          for (const [questionId, picks] of Object.entries(response.answers ?? {})) {
            answers[questionId] = { answers: picks };
          }
        }
        this.#connection.respond(id, isObject(response.updatedInput)
          ? response.updatedInput
          : { answers });
        return;
      }
      case "mcpServer/elicitation/request":
        this.#connection.respond(id, isObject(response.updatedInput)
          ? response.updatedInput
          : {
              action: response.behavior === "allow" ? "accept" : "decline",
              content: response.behavior === "allow" && response.answers !== undefined
                ? elicitationContent(params, response.answers)
                : null,
              _meta: null,
            });
        return;
      case "execCommandApproval":
      case "applyPatchApproval":
        this.#connection.respond(id, { decision: legacyDecision(response) });
        return;
      default:
        this.#connection.respondError(id, -32601, `unsupported Codex server request: ${method}`);
    }
  }

  protected async interruptNative(): Promise<void> {
    // interrupt() can land before turn/start resolves, and the native turn id
    // only exists once it has; app-server requires both ids.
    await this.#turnStart?.catch(() => undefined);
    await this.#interruptTurn();
  }

  protected async closeNative(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.#interruptTurn(CLOSE_INTERRUPT_TIMEOUT_MS),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, CLOSE_INTERRUPT_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
    } catch {
      // The turn may have completed between the local check and the request.
    } finally {
      clearTimeout(timer);
    }
    for (const off of this.#unsubscribe) off();
    this.#unsubscribe = [];
    await this.#connection.close();
  }

  async #interruptTurn(timeoutMs?: number): Promise<void> {
    const threadId = this.nativeSessionId;
    const turnId = this.#nativeTurnId;
    if (!threadId || !turnId) return;
    await this.#connection.request("turn/interrupt", { threadId, turnId }, timeoutMs);
  }

  #requireThread(): string {
    const threadId = this.nativeSessionId;
    if (!threadId) throw new Error("codex thread is not initialized");
    return threadId;
  }

  #receiveServerRequest(method: string, id: CodexRequestId, message: CodexRpcMessage): void {
    if (method === "currentTime/read") {
      this.#unknown(message, method);
      this.#connection.respond(id, { currentTimeAt: Math.floor(Date.now() / 1000) });
      return;
    }

    const request = this.#permissionRequest(method, id, objectOrEmpty(message.params), message);
    if (request) {
      this.#permissionIds.set(String(id), request.id);
      this.emit({ type: "permission.requested", request, raw: message });
      return;
    }

    // Every unanswered server request blocks the agent, so default-deny the rest.
    this.#unknown(message, method);
    this.#connection.respondError(id, -32601, `unsupported Codex server request: ${method}`);
  }

  #permissionRequest(
    method: string,
    id: CodexRequestId,
    params: JsonObject,
    raw: CodexRpcMessage,
  ): PermissionRequest | undefined {
    switch (method) {
      case "item/commandExecution/requestApproval":
        return compact({
          // Concurrent approvals can share one itemId, so route on approvalId.
          id: stringValue(params["approvalId"]) ?? String(id),
          kind: "shell" as const,
          title: stringValue(params["reason"]) ?? "Allow Codex to run this command?",
          command: stringValue(params["command"]),
          cwd: stringValue(params["cwd"]),
          raw,
        });
      case "item/fileChange/requestApproval": {
        // The request carries no diff; correlate with the item we have seen.
        const itemId = stringValue(params["itemId"]);
        return compact({
          id: String(id),
          kind: "file_edit" as const,
          title: stringValue(params["reason"]) ?? "Allow Codex to apply these file changes?",
          changes: itemId ? this.#fileChanges.get(itemId) : undefined,
          raw,
        });
      }
      case "item/permissions/requestApproval":
        return compact({
          id: String(id),
          kind: permissionKind(params["permissions"]),
          title: stringValue(params["reason"]) ?? "Allow Codex additional permissions?",
          cwd: stringValue(params["cwd"]),
          raw,
        });
      case "item/tool/requestUserInput": {
        const questions = userInputQuestions(params);
        if (questions.length === 0) {
          return { id: String(id), kind: "other", title: "Codex needs user input", raw };
        }
        return {
          id: String(id),
          kind: "question",
          title: questions.length === 1 ? "Codex has a question" : "Codex has some questions",
          questions,
          requiresUserInteraction: true,
          raw,
        };
      }
      case "mcpServer/elicitation/request":
        return this.#elicitationRequest(id, params, raw);
      case "execCommandApproval":
        return compact({
          id: stringValue(params["approvalId"]) ?? String(id),
          kind: "shell" as const,
          title: stringValue(params["reason"]) ?? "Allow Codex to run this command?",
          // v1 carries argv where v2 carries a command line.
          command: arrayValue(params["command"]).filter(isString).map(shellQuote).join(" ") || undefined,
          cwd: stringValue(params["cwd"]),
          raw,
        });
      case "applyPatchApproval":
        return {
          id: String(id),
          kind: "file_edit",
          title: stringValue(params["reason"]) ?? "Allow Codex to apply this patch?",
          raw,
        };
      default:
        return undefined;
    }
  }

  /**
   * An MCP server asking for input. A form becomes questions, one per field;
   * a URL or verification request is shown and accepted or declined as is.
   */
  #elicitationRequest(id: CodexRequestId, params: JsonObject, raw: CodexRpcMessage): PermissionRequest {
    const server = stringValue(params["serverName"]);
    const message = stringValue(params["message"]) ?? stringValue(params["title"]);
    const title = message ?? `${server ?? "An MCP server"} needs your input`;
    const questions = elicitationQuestions(params);
    if (questions.length > 0) {
      return { id: String(id), kind: "question", title, questions, requiresUserInteraction: true, raw };
    }
    // Accepting means the user went and did it (visited the URL), so it is
    // never something to allow for the whole chat.
    return compact({
      id: String(id),
      kind: "mcp" as const,
      title,
      detail: stringValue(params["url"]) ?? stringValue(params["description"]),
      requiresUserInteraction: true,
      raw,
    });
  }

  /** Every emit inside a scoped block carries the owning subagent's id. */
  protected override emit(event: UnstampedEvent): void {
    super.emit(
      this.#scopedSubagentId !== undefined
        ? { ...event, subagentId: this.#scopedSubagentId }
        : event,
    );
  }

  #receiveNotification(method: string, message: CodexRpcMessage): void {
    const params = objectOrEmpty(message.params);
    // Codex stopped waiting on a request (Stop, or the turn ended): settle its
    // card. Request ids belong to the connection, whichever thread asked.
    if (method === "serverRequest/resolved") {
      const rpcId = params["requestId"];
      const requestId = typeof rpcId === "string" || typeof rpcId === "number"
        ? this.#permissionIds.get(String(rpcId))
        : undefined;
      if (requestId !== undefined) this.#permissionIds.delete(String(rpcId));
      if (requestId === undefined || !this.withdrawPermission(requestId)) this.#unknown(message, method);
      return;
    }
    // Spawned subagents are real threads sharing this connection; folding their
    // events into our turn state would corrupt it, but their item-level
    // activity is still worth surfacing — scoped to the subagent's id.
    if (!this.#ownThread(params)) {
      const threadId = stringValue(params["threadId"]);
      if (threadId !== undefined && this.#subagentThreads.has(threadId)) {
        this.#receiveSubagentNotification(method, params, message, threadId);
      } else {
        this.#unknown(message, method);
      }
      return;
    }

    switch (method) {
      case "thread/started": {
        // app-server can announce the thread before answering thread/start; the
        // thread object carries the resolved model, so the event loses nothing.
        const thread = objectOrEmpty(params["thread"]);
        const threadId = stringValue(thread["id"]);
        if (threadId && !this.#sessionStarted) {
          this.#emitSessionStarted(threadId, message, stringValue(thread["model"]));
        }
        else this.#unknown(message, method);
        return;
      }
      case "turn/started":
        // BaseSession already emitted turn.started when prompt() began; a
        // second lifecycle event would double-count turns. Keep the native
        // frame observable without duplicating the lifecycle.
        this.#nativeTurnId = stringValue(objectOrEmpty(params["turn"])["id"]) ?? this.#nativeTurnId;
        this.emit({ type: "unknown", nativeType: "turn/started", raw: message });
        return;
      case "turn/diff/updated":
        this.emit({
          type: "turn.diff",
          diff: stringValue(params["diff"]) ?? "",
          raw: message,
        });
        return;
      case "account/rateLimits/updated":
        this.#rateLimitsUpdated(params, message);
        return;
      case "turn/completed": {
        const turn = objectOrEmpty(params["turn"]);
        const status = stringValue(turn["status"]);
        const nativeId = stringValue(turn["id"]);
        // The end of a turn that already failed, or of one that isn't ours any
        // more: the ids now belong to whichever prompt runs next.
        if (
          nativeId !== undefined &&
          (this.#settledNativeTurns.delete(nativeId) ||
            (this.#nativeTurnId !== undefined && nativeId !== this.#nativeTurnId))
        ) {
          this.#unknown(message, method);
          return;
        }
        const active = this.#sdkTurnId !== undefined;
        this.#nativeTurnId = undefined;
        this.#sdkTurnId = undefined;
        if (active) this.#endUltra(message);
        if (status === "failed") {
          this.#failTurn(objectOrEmpty(turn["error"]), message, "Codex turn failed");
        } else if (!active) {
          this.#unknown(message, method);
        } else {
          this.completeTurn({
            stopReason: status === "interrupted" ? "interrupted" : "completed",
            raw: message,
          });
        }
        return;
      }
      case "item/agentMessage/delta":
        this.emit({ type: "message.delta", text: stringValue(params["delta"]) ?? "", raw: message });
        return;
      case "item/reasoning/textDelta":
      case "item/reasoning/summaryTextDelta":
        this.emit({ type: "reasoning.delta", text: stringValue(params["delta"]) ?? "", raw: message });
        return;
      case "item/reasoning/summaryPartAdded":
        this.#summaryPartAdded(params, message, stringValue(params["itemId"]));
        return;
      case "turn/plan/updated":
        // Always the full list, never a delta — replace rather than merge.
        this.emit({
          type: "checklist.updated",
          items: planSteps(params["plan"]),
          source: "plan",
          raw: message,
        });
        return;
      case "item/commandExecution/outputDelta":
      case "item/fileChange/outputDelta": {
        const itemId = stringValue(params["itemId"]) ?? "unknown";
        this.#streamedToolOutput.add(itemId);
        this.emit({
          type: "tool.output",
          toolId: itemId,
          chunk: stringValue(params["delta"]) ?? "",
          raw: message,
        });
        return;
      }
      case "command/exec/outputDelta":
      case "process/outputDelta":
        this.emit({
          type: "tool.output",
          toolId: stringValue(params["processId"] ?? params["processHandle"]) ?? "unknown",
          chunk: decodeBase64(stringValue(params["deltaBase64"]) ?? ""),
          raw: message,
        });
        return;
      case "process/exited":
        this.emit({
          type: "tool.completed",
          toolId: stringValue(params["processHandle"]) ?? "unknown",
          outcome: numberValue(params["exitCode"]) === 0 ? "success" : "error",
          result: params,
          raw: message,
        });
        return;
      case "item/fileChange/patchUpdated": {
        // A proposal, not an applied edit: it feeds the approval prompt and
        // item/completed emits file.changed once the patch actually lands.
        const itemId = stringValue(params["itemId"]);
        if (itemId) this.#fileChanges.set(itemId, fileChanges(params["changes"]));
        return;
      }
      case "item/mcpToolCall/progress": {
        const toolId = stringValue(params["itemId"]) ?? "unknown";
        this.#streamedToolOutput.add(toolId);
        this.emit({ type: "tool.output", toolId, chunk: stringValue(params["message"]) ?? "", raw: message });
        return;
      }
      case "item/started":
        this.#itemStarted(objectOrEmpty(params["item"]), message);
        return;
      case "item/completed":
        this.#itemCompleted(objectOrEmpty(params["item"]), message);
        return;
      case "thread/tokenUsage/updated": {
        const usage = objectOrEmpty(params["tokenUsage"]);
        const total = objectOrEmpty(usage["total"]);
        // `total` sums every request the thread ever made; what fills the
        // context is the last request alone, as Codex's own TUI measures it.
        const last = objectOrEmpty(usage["last"]);
        this.emit({
          type: "usage.updated",
          usage: compact({
            inputTokens: numberValue(total["inputTokens"]),
            outputTokens: numberValue(total["outputTokens"]),
            cachedInputTokens: numberValue(total["cachedInputTokens"]),
            reasoningTokens: numberValue(total["reasoningOutputTokens"]),
            contextUsed: numberValue(last["totalTokens"]) ?? numberValue(last["inputTokens"]),
            contextWindow: numberValue(usage["modelContextWindow"]),
          }),
          raw: message,
        });
        return;
      }
      case "model/rerouted": {
        const model = stringValue(params["toModel"]);
        if (model) this.emit({ type: "model.changed", model, raw: message });
        else this.#unknown(message, method);
        return;
      }
      case "error": {
        const error = objectOrEmpty(params["error"]);
        // willRetry means app-server is still working and the turn is alive.
        if (params["willRetry"] === true) {
          this.emit({
            type: "notice",
            level: "warning",
            message: stringValue(error["message"]) ?? "Codex reported an error",
            raw: message,
          });
          return;
        }
        const nativeId = stringValue(params["turnId"]);
        if (nativeId !== undefined) this.#settledNativeTurns.add(nativeId);
        this.#nativeTurnId = undefined;
        this.#sdkTurnId = undefined;
        this.#endUltra(message);
        this.#failTurn(error, message, "Codex reported an error");
        return;
      }
      case "warning":
      case "guardianWarning":
        this.emit({
          type: "notice",
          level: "warning",
          message: stringValue(params["message"]) ?? method,
          raw: message,
        });
        return;
      case "mcpServer/startupStatus/updated":
        this.#mcpStartupStatus(params, message);
        return;
      case "configWarning":
      case "deprecationNotice":
        this.emit({
          type: "notice",
          level: "warning",
          message: [stringValue(params["summary"]), stringValue(params["details"])]
            .filter(isString)
            .join(": ") || method,
          raw: message,
        });
        return;
      default:
        this.#unknown(message, method);
    }
  }

  /**
   * Item-level activity from a subagent thread, translated with every event
   * scoped to that subagent. Turn lifecycle, plan, and usage notifications for
   * foreign threads stay out — they belong to the subagent's own turn, and
   * folding them here would corrupt this session's state. Item ids are
   * namespaced by thread: Codex numbers items per thread, so raw ids collide.
   */
  #receiveSubagentNotification(
    method: string,
    params: JsonObject,
    message: CodexRpcMessage,
    threadId: string,
  ): void {
    const scopedId = (id: unknown): string => `${threadId}:${stringValue(id) ?? "unknown"}`;
    this.#scopedSubagentId = threadId;
    try {
      switch (method) {
        case "item/agentMessage/delta":
          this.emit({ type: "message.delta", text: stringValue(params["delta"]) ?? "", raw: message });
          return;
        case "item/reasoning/textDelta":
        case "item/reasoning/summaryTextDelta":
          this.emit({ type: "reasoning.delta", text: stringValue(params["delta"]) ?? "", raw: message });
          return;
        case "item/reasoning/summaryPartAdded":
          this.#summaryPartAdded(params, message, scopedId(params["itemId"]));
          return;
        case "item/commandExecution/outputDelta":
        case "item/fileChange/outputDelta": {
          const toolId = scopedId(params["itemId"]);
          this.#streamedToolOutput.add(toolId);
          this.emit({ type: "tool.output", toolId, chunk: stringValue(params["delta"]) ?? "", raw: message });
          return;
        }
        case "item/mcpToolCall/progress":
          this.emit({
            type: "tool.output",
            toolId: scopedId(params["itemId"]),
            chunk: stringValue(params["message"]) ?? "",
            raw: message,
          });
          return;
        case "item/started":
          this.#itemStarted({ ...objectOrEmpty(params["item"]), id: scopedId(objectOrEmpty(params["item"])["id"]) }, message);
          return;
        case "item/completed": {
          const item = objectOrEmpty(params["item"]);
          const reply = item["type"] === "agentMessage" ? stringValue(item["text"]) : undefined;
          if (reply) this.#subagentReplies.set(threadId, reply);
          this.#itemCompleted({ ...item, id: scopedId(item["id"]) }, message);
          return;
        }
        case "turn/started":
          this.#scopedSubagentId = undefined;
          this.#subagentTurnStarted(threadId, message);
          return;
        case "turn/completed":
          // The card itself is the parent's, not scoped to the agent it reports on.
          this.#scopedSubagentId = undefined;
          this.#subagentTurnCompleted(threadId, params, message);
          return;
        default:
          this.#unknown(message, method);
      }
    } finally {
      this.#scopedSubagentId = undefined;
    }
  }

  /**
   * Rate-limit pushes are sparse rolling updates: null means "unknown", never
   * "cleared", so values merge into the last snapshot instead of replacing it.
   */
  #rateLimitsUpdated(params: JsonObject, raw: CodexRpcMessage): void {
    const snapshot = objectOrEmpty(params["rateLimits"] ?? params);
    for (const name of ["primary", "secondary"] as const) {
      const value = snapshot[name];
      if (value === null || typeof value !== "object") continue;
      const window = objectOrEmpty(value);
      const merged: RateLimit = { ...this.#rateLimits.get(name), name };
      const usedPercent = numberValue(window["usedPercent"]);
      const windowMinutes = numberValue(window["windowDurationMins"]);
      const resetsAt = numberValue(window["resetsAt"]);
      if (usedPercent !== undefined) merged.usedPercent = usedPercent;
      if (windowMinutes !== undefined) merged.windowMinutes = windowMinutes;
      if (resetsAt !== undefined) merged.resetsAt = resetsAt;
      this.#rateLimits.set(name, merged);
    }
    this.emit({ type: "limits.updated", limits: [...this.#rateLimits.values()], raw });
  }

  /**
   * Each summary section opens with its own `**Heading**`; a blank line before
   * every one after the first keeps them from running into the last sentence.
   */
  #summaryPartAdded(params: JsonObject, raw: CodexRpcMessage, itemId: string | undefined): void {
    if (itemId === undefined) {
      this.#unknown(raw, "item/reasoning/summaryPartAdded");
      return;
    }
    if (this.#reasoningSections.has(itemId) || (numberValue(params["summaryIndex"]) ?? 0) > 0) {
      this.emit({ type: "reasoning.delta", text: "\n\n", raw });
    }
    this.#reasoningSections.add(itemId);
  }

  #itemStarted(item: JsonObject, raw: CodexRpcMessage): void {
    const type = stringValue(item["type"]);
    if (type === "reasoning") {
      this.emit({ type: "reasoning.started", raw });
      return;
    }
    const tool = toolFromItem(item);
    if (!tool) {
      this.#unknown(raw, `item/started:${type ?? "unknown"}`);
      return;
    }
    if (type === "fileChange") this.#fileChanges.set(tool.id, fileChanges(item["changes"]));
    this.emit({ type: "tool.started", tool, raw });
    if (type === "collabAgentToolCall") {
      for (const id of arrayValue(item["receiverThreadIds"]).filter(isString)) this.#startSubagent(id, item, raw);
    }
  }

  #startSubagent(id: string, item: JsonObject, raw: CodexRpcMessage): void {
    this.#subagentThreads.add(id);
    // Agents started through the agent tools are known by their path, e.g. /root/review_storage.
    const name = stringValue(item["agentPath"])?.split("/").filter(Boolean).pop()?.replace(/_/g, " ");
    const model = stringValue(item["model"]);
    const workflow = this.#scopedSubagentId === undefined ? this.#joinUltra(id, raw) : undefined;
    this.emit({
      type: "subagent.started",
      // A spawned agent outlives the turn that spawned it unless something waits on it.
      subagent: compact({ id, name, task: stringValue(item["prompt"]) ?? undefined, native: true, background: true, model }),
      ...(workflow !== undefined ? { subagentId: workflow } : {}),
      raw,
    });
  }

  /** At Ultra the agents a turn starts are one workflow, opened by the first. Returns its id. */
  #joinUltra(agent: string, raw: CodexRpcMessage): string | undefined {
    if (this.#ultra === undefined) {
      if (this.#effort !== "ultra") return undefined;
      const info: SubagentInfo = { id: `ultra:${agent}`, native: true, background: true, kind: "workflow", workflow: { type: "ultra" } };
      this.#ultra = { info, working: new Set() };
      this.emit({ type: "subagent.started", subagent: info, raw });
    }
    this.#ultra.working.add(agent);
    this.#ultraAgents.set(agent, this.#ultra.info);
    return this.#ultra.info.id;
  }

  /** One agent's outcome, and the Ultra run's own when it was the last one at work. */
  #subagentDone(id: string, outcome: "success" | "error" | "canceled", summary: string | undefined, raw: CodexRpcMessage): void {
    const workflow = this.#ultraAgents.get(id)?.id;
    this.#doneSubagents.add(id);
    this.emit({
      type: "subagent.completed",
      subagent: compact({ id, native: true }),
      outcome,
      ...(summary ? { summary } : {}),
      ...(workflow !== undefined ? { subagentId: workflow } : {}),
      raw,
    });
    this.#ultra?.working.delete(id);
    // While the turn runs it may still delegate more.
    if (!this.turnActive) this.#endUltra(raw);
  }

  /** An agent's first turn is its start, which is known. One after it reported back is the follow-up it was sent. */
  #subagentTurnStarted(id: string, raw: CodexRpcMessage): void {
    if (!this.#doneSubagents.delete(id)) {
      this.#unknown(raw, "turn/started");
      return;
    }
    this.#settledSubagents.delete(id);
    const workflow = this.#ultraAgents.get(id);
    if (workflow !== undefined && this.#ultra === undefined) {
      this.#ultra = { info: workflow, working: new Set() };
      this.emit({ type: "subagent.updated", subagent: workflow, state: "running", raw });
    }
    if (workflow !== undefined && this.#ultra?.info === workflow) this.#ultra.working.add(id);
    this.emit({
      type: "subagent.updated",
      subagent: { id, native: true, background: true },
      state: "running",
      ...(workflow !== undefined ? { subagentId: workflow.id } : {}),
      raw,
    });
  }

  #endUltra(raw: unknown): void {
    const ultra = this.#ultra;
    if (ultra === undefined || ultra.working.size > 0) return;
    this.#ultra = undefined;
    this.emit({ type: "subagent.completed", subagent: ultra.info, outcome: "success", raw });
  }

  /**
   * Agents started through the agent tools report as activity items rather
   * than collab calls: one when the agent starts, one each time it is
   * messaged, stopped or done. Starting one opens its card, so its own
   * thread's activity lands there; its turns ending settle it.
   */
  #subagentActivity(item: JsonObject, raw: CodexRpcMessage): void {
    const id = stringValue(item["agentThreadId"]);
    if (id === undefined) {
      this.#unknown(raw, "item/completed:subAgentActivity");
      return;
    }
    const kind = stringValue(item["kind"]);
    // An agent messaging the thread that started it names that thread, which is no subagent of anyone's.
    if (kind === "started" && id !== this.nativeSessionId && !this.#subagentThreads.has(id)) {
      this.#startSubagent(id, item, raw);
    } else if (kind === "interrupted" && this.#subagentThreads.has(id) && !this.#settledSubagents.has(id)) {
      this.#settledSubagents.add(id);
      this.#subagentDone(id, "canceled", undefined, raw);
    } else {
      this.#unknown(raw, "item/completed:subAgentActivity");
    }
  }

  /**
   * The agent's own turn ending is its outcome, whether or not the parent
   * ever waits on it. Unlike a collab call's final state, it does not settle
   * the card for good: a wait's report, or a later turn, can still refine it.
   */
  #subagentTurnCompleted(threadId: string, params: JsonObject, raw: CodexRpcMessage): void {
    if (this.#settledSubagents.has(threadId)) return;
    const status = stringValue(objectOrEmpty(params["turn"])["status"]);
    const outcome = status === "completed"
      ? "success"
      : status === "failed"
        ? "error"
        : status === "interrupted"
          ? "canceled"
          : undefined;
    if (outcome === undefined) return;
    this.#subagentDone(threadId, outcome, this.#subagentReplies.get(threadId), raw);
  }

  /**
   * A collab call ends long before the agent it names does: spawnAgent
   * completes once the thread exists. The agent is done only when a call
   * (usually a wait) reports it in a final state, or closes it.
   */
  #collabCompleted(item: JsonObject, raw: CodexRpcMessage): void {
    const states = objectOrEmpty(item["agentsStates"]);
    const ids = new Set([...arrayValue(item["receiverThreadIds"]).filter(isString), ...Object.keys(states)]);
    for (const id of ids) {
      // spawnAgent's started item can carry no receiver yet; the new thread shows up here.
      if (!this.#subagentThreads.has(id)) this.#startSubagent(id, item, raw);
      if (this.#settledSubagents.has(id)) continue;
      const state = objectOrEmpty(states[id]);
      const outcome = subagentOutcome(stringValue(state["status"]))
        ?? (item["tool"] === "closeAgent" ? "canceled" : undefined);
      if (outcome === undefined) continue;
      this.#settledSubagents.add(id);
      this.#subagentDone(id, outcome, stringValue(state["message"]), raw);
    }
  }

  #itemCompleted(item: JsonObject, raw: CodexRpcMessage): void {
    const type = stringValue(item["type"]);
    if (type === "agentMessage") {
      this.emit({ type: "message.completed", text: plainReply(stringValue(item["text"]) ?? ""), raw });
      return;
    }
    if (type === "reasoning") {
      this.#reasoningSections.delete(stringValue(item["id"]) ?? "");
      // Two independent streams: raw content and the summary. Never interleave.
      const content = arrayValue(item["content"]).filter(isString);
      const summary = arrayValue(item["summary"]).filter(isString);
      const text = content.length > 0 ? content.join("") : summary.join("\n\n");
      this.emit({ type: "reasoning.completed", ...(text ? { text } : {}), raw });
      return;
    }
    if (type === "subAgentActivity") {
      this.#subagentActivity(item, raw);
      return;
    }
    const tool = toolFromItem(item);
    if (!tool) {
      this.#unknown(raw, `item/completed:${type ?? "unknown"}`);
      return;
    }
    const status = stringValue(item["status"]);
    if (type === "commandExecution") {
      const output = stringValue(item["aggregatedOutput"]);
      if (output && !this.#streamedToolOutput.has(tool.id)) {
        this.emit({ type: "tool.output", toolId: tool.id, chunk: output, raw });
      }
    }
    if (type === "fileChange") {
      const changes = fileChanges(item["changes"]);
      this.#fileChanges.set(tool.id, changes);
      // A declined or failed patch never reached the working tree.
      if (status === "completed" && !this.#emittedFileChanges.has(tool.id)) {
        this.#emittedFileChanges.add(tool.id);
        this.emit({ type: "file.changed", changes, raw });
      }
    }
    if (type === "mcpToolCall" && status === "failed") {
      // A failed MCP call says why only in its error.
      const error = stringValue(objectOrEmpty(item["error"])["message"]);
      if (error) this.emit({ type: "tool.output", toolId: tool.id, chunk: error, raw });
    }
    if (type === "mcpToolCall" && status === "completed") {
      // What the tool answered, as Claude Code's rows show it: its text.
      const text = arrayValue(objectOrEmpty(item["result"])["content"])
        .map(objectOrEmpty)
        .filter((part) => part["type"] === "text")
        .map((part) => stringValue(part["text"]) ?? "")
        .filter(Boolean)
        .join("\n");
      // On a line of its own after any progress it reported.
      if (text) this.emit({ type: "tool.output", toolId: tool.id, chunk: this.#streamedToolOutput.has(tool.id) ? `\n${text}` : text, raw });
    }
    const outcome = toolOutcome(status);
    this.emit({ type: "tool.completed", toolId: tool.id, outcome, result: item, raw });
    if (type === "collabAgentToolCall") this.#collabCompleted(item, raw);
  }

  /**
   * Report a native `TurnError` as the turn's failure, which the user already
   * sees; a notice too would show it twice. With no turn left to fail (its
   * `turn/completed` after the turn ended), the notice is all there is.
   */
  #failTurn(error: JsonObject, raw: CodexRpcMessage, fallback: string): void {
    const message = stringValue(error["message"]) ?? fallback;
    if (!this.turnActive) {
      this.emit({ type: "notice", level: "error", message, raw });
      return;
    }
    this.failTurn(message, errorCode(error["codexErrorInfo"]));
  }

  /**
   * A server from the session's options that failed to start would otherwise
   * just leave the agent without its tools. The user's own servers from
   * config.toml are Codex's to report. `cancelled` means startup was cut short
   * (usually the turn was stopped), so it isn't a failure and a later one still counts.
   */
  #mcpStartupStatus(params: JsonObject, raw: CodexRpcMessage): void {
    const name = stringValue(params["name"]);
    const status = stringValue(params["status"]);
    if (name === undefined || (status !== "failed" && status !== "ready")) return;
    if (!this.options.mcpServers?.some((server) => server.name === name)) return;
    const state = status === "ready"
      ? "connected"
      : params["failureReason"] === "reauthenticationRequired" ? "sign-in" : "failed";
    if (this.#reportedMcp.get(name) === state) return;
    this.#reportedMcp.set(name, state);
    if (state === "connected") {
      this.emit({ type: "mcp.connected", server: name, raw });
      return;
    }
    const message = state === "sign-in"
      ? `MCP server "${name}" needs you to sign in again`
      : `MCP server "${name}" failed to start`;
    const error = stringValue(params["error"]);
    this.emit({
      type: "notice",
      level: "warning",
      message: error ? `${message}: ${error}` : message,
      mcp: { server: name, problem: state },
      raw,
    });
  }

  #ownThread(params: JsonObject): boolean {
    const threadId = stringValue(params["threadId"]);
    return threadId === undefined
      || this.nativeSessionId === undefined
      || threadId === this.nativeSessionId;
  }

  #emitSessionStarted(nativeSessionId: string, raw: unknown, model?: string): void {
    if (this.#sessionStarted) return;
    this.#sessionStarted = true;
    this.emit({
      type: "session.started",
      nativeSessionId,
      ...(model !== undefined ? { model } : {}),
      mode: this.permissionMode,
      raw,
    });
  }

  #unknown(raw: unknown, nativeType?: string): void {
    this.emit({
      type: "unknown",
      ...(nativeType !== undefined ? { nativeType } : {}),
      raw,
    });
  }
}

function isFastTier(tier: unknown): boolean {
  return tier === "priority" || tier === "fast";
}

export function parseCodexModels(value: unknown): ModelInfo[] {
  const response = objectOrEmpty(value);
  if (!Array.isArray(response["data"])) {
    throw new ProtocolError("codex", "Codex model/list response did not include data");
  }
  return response["data"].map((entry, index): ModelInfo => {
    const model = objectOrEmpty(entry);
    const id = stringValue(model["model"] ?? model["id"]);
    if (!id) throw new ProtocolError("codex", `Codex model at index ${index} has no id`);
    const efforts = Array.isArray(model["supportedReasoningEfforts"])
      ? model["supportedReasoningEfforts"].flatMap((effort) => {
          const name = stringValue(objectOrEmpty(effort)["reasoningEffort"]);
          return name === undefined ? [] : [name];
        })
      : [];
    const modalities = Array.isArray(model["inputModalities"])
      ? model["inputModalities"].filter((item): item is string => typeof item === "string")
      : [];
    const description = stringValue(model["description"]);
    const defaultEffort = stringValue(model["defaultReasoningEffort"]);
    const tiers = model["serviceTiers"];
    const legacyTiers = model["additionalSpeedTiers"];
    const supportsFastMode = Array.isArray(tiers) || Array.isArray(legacyTiers)
      ? arrayValue(tiers).some((tier) => isFastTier(objectOrEmpty(tier)["id"])) || arrayValue(legacyTiers).some(isFastTier)
      : undefined;
    const defaultTier = stringValue(model["defaultServiceTier"]);
    return {
      id,
      displayName: stringValue(model["displayName"]) ?? id,
      ...(description !== undefined ? { description } : {}),
      ...(model["isDefault"] === true ? { isDefault: true } : {}),
      ...(model["hidden"] === true ? { hidden: true } : {}),
      ...(model["upgrade"] != null ? { status: "deprecated" as const } : {}),
      ...(efforts.length > 0 ? { reasoningEfforts: efforts } : {}),
      ...(defaultEffort !== undefined ? { defaultReasoningEffort: defaultEffort } : {}),
      ...(supportsFastMode !== undefined ? { supportsFastMode } : {}),
      ...(defaultTier !== undefined ? { defaultFastMode: supportsFastMode !== false && isFastTier(defaultTier) } : {}),
      ...(modalities.length > 0 ? { supportsImages: modalities.includes("image") } : {}),
    };
  });
}

/**
 * Moves the default flag to the model Codex is configured to run. A
 * configured model model/list hides or doesn't know is still listed, since
 * every chat that doesn't pick one runs it.
 */
export function withConfiguredDefault(models: ModelInfo[], configured: string | undefined): ModelInfo[] {
  if (configured === undefined) return models;
  const unflagged = models.map(({ isDefault: _flag, ...model }) => model);
  const index = unflagged.findIndex((model) => model.id === configured);
  if (index === -1) return [...unflagged, { id: configured, displayName: configured, isDefault: true }];
  const { hidden: _hidden, ...model } = unflagged[index]!;
  return unflagged.map((other, at) => (at === index ? { ...model, isDefault: true } : other));
}

/** `roots`: the folders the workspace-write sandbox lets the agent write, its cwd first. */
function nativePolicy(mode: PermissionMode, roots: string[]): NativePolicy {
  if (mode === "read-only") {
    // "never": with no escalation path, a command the sandbox refuses just
    // fails back to the agent. On "on-request" it would ask to escalate, and
    // the automatic read-only denial of that request cancels the whole turn.
    return {
      approvalPolicy: "never",
      sandbox: "read-only",
      sandboxPolicy: { type: "readOnly", networkAccess: false },
    };
  }
  if (mode === "full-auto") {
    // "never" is the only policy that stops app-server asking, but it also
    // removes the escalation path around sandbox denials (e.g. the read-only
    // `.git` carve-out of workspace-write) — so full-auto drops the sandbox
    // instead of silently making those commands impossible.
    return {
      approvalPolicy: "never",
      sandbox: "danger-full-access",
      sandboxPolicy: { type: "dangerFullAccess" },
    };
  }
  // "on-request" lets Codex edit and run sandboxed commands in the workspace
  // unasked, which is accept-edits; "untrusted" asks before every patch and
  // every command not known to be safe. Both keep the workspace writable, so
  // an approved edit can land.
  return {
    approvalPolicy: mode === "ask" ? "untrusted" : "on-request",
    sandbox: "workspace-write",
    sandboxPolicy: {
      type: "workspaceWrite",
      writableRoots: roots,
      networkAccess: false,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    },
  };
}

/** request_user_input's questions; answers are keyed by question id. */
function userInputQuestions(params: JsonObject): PermissionQuestion[] {
  const questions: PermissionQuestion[] = [];
  for (const value of arrayValue(params["questions"])) {
    const entry = objectOrEmpty(value);
    const id = stringValue(entry["id"]);
    const question = stringValue(entry["question"]);
    if (!id || !question) continue;
    const options = choices(arrayValue(entry["options"]).map((option) => {
      const record = objectOrEmpty(option);
      return { label: stringValue(record["label"]), description: stringValue(record["description"]) };
    }));
    questions.push(compact({
      id,
      header: stringValue(entry["header"]) || undefined,
      question,
      options,
      // With no options the only answer is a typed one.
      allowOther: entry["isOther"] === true || options.length === 0 ? true : undefined,
      secret: entry["isSecret"] === true ? true : undefined,
    }));
  }
  return questions;
}

/** An elicitation form's fields as questions, keyed by field name. */
function elicitationQuestions(params: JsonObject): PermissionQuestion[] {
  if (params["mode"] !== undefined && params["mode"] !== "form") return [];
  const schema = objectOrEmpty(params["requestedSchema"]);
  const required = arrayValue(schema["required"]).filter(isString);
  const questions: PermissionQuestion[] = [];
  for (const [id, value] of Object.entries(objectOrEmpty(schema["properties"]))) {
    const field = objectOrEmpty(value);
    const enumerated = elicitationChoices(field);
    const options = field["type"] === "boolean"
      ? [{ label: "Yes" }, { label: "No" }]
      : enumerated.map(({ label }) => ({ label }));
    questions.push(compact({
      id,
      header: stringValue(field["title"]) && stringValue(field["description"]) ? stringValue(field["title"]) : undefined,
      question: stringValue(field["description"]) ?? stringValue(field["title"]) ?? id,
      options,
      multiSelect: field["type"] === "array" ? true : undefined,
      allowOther: options.length === 0 ? true : undefined,
      optional: required.includes(id) ? undefined : true,
      numeric: field["type"] === "integer" ? "integer" as const : field["type"] === "number" ? "number" as const : undefined,
    }));
  }
  return questions;
}

/** An enum field's choices: the value sent back, and the label shown for it. */
function elicitationChoices(field: JsonObject): { value: string; label: string }[] {
  const items = objectOrEmpty(field["items"]);
  const titled = arrayValue(field["oneOf"] ?? field["anyOf"] ?? items["anyOf"] ?? items["oneOf"]);
  if (titled.length > 0) {
    return titled.flatMap((option) => {
      const record = objectOrEmpty(option);
      const value = stringValue(record["const"]);
      return value === undefined ? [] : [{ value, label: stringValue(record["title"]) ?? value }];
    });
  }
  const values = arrayValue(field["enum"] ?? items["enum"]).filter(isString);
  const names = arrayValue(field["enumNames"]);
  return values.map((value, index) => ({ value, label: stringValue(names[index]) ?? value }));
}

/** The answered form, each field converted back to the type its schema asks for. */
function elicitationContent(params: JsonObject, answers: Record<string, string[]>): JsonObject {
  const properties = objectOrEmpty(objectOrEmpty(params["requestedSchema"])["properties"]);
  const content: JsonObject = {};
  for (const [id, picks] of Object.entries(answers)) {
    const field = objectOrEmpty(properties[id]);
    const choices = elicitationChoices(field);
    const values = picks.map((pick) => choices.find((choice) => choice.label === pick)?.value ?? pick);
    const first = values[0];
    if (first === undefined) continue;
    switch (field["type"]) {
      case "boolean":
        content[id] = first === "Yes";
        break;
      case "number":
      case "integer": {
        const number = Number(first);
        if (Number.isFinite(number)) content[id] = number;
        break;
      }
      case "array":
        content[id] = values;
        break;
      default:
        content[id] = first;
    }
  }
  return content;
}

function choices(
  options: { label: string | undefined; description: string | undefined }[],
): PermissionQuestion["options"] {
  return options.flatMap(({ label, description }) =>
    label ? [{ label, ...(description ? { description } : {}) }] : []);
}

/** Quote one argv element for display, so a joined command reads as what will run. */
function shellQuote(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`;
}

function nativeUserInput(input: UserInput): JsonObject[] {
  const parts = typeof input === "string" ? [{ type: "text" as const, text: input }] : input;
  return parts.map((part) => {
    if (part.type === "text") return { type: "text", text: part.text, text_elements: [] };
    if (part.type === "image") return { type: "localImage", path: part.path };
    // A `mention` names an app or plugin; app-server drops one that points at
    // a file, so the model would never see it. Name the path, as the TUI does.
    return { type: "text", text: `File: ${part.path}`, text_elements: [] };
  });
}

function mcpServerConfig(servers: McpServerConfig[]): JsonObject {
  const result: JsonObject = {};
  for (const server of servers) {
    // Codex wants a command or a URL for every server; one with neither would fail the thread.
    if (!server.command && !server.url) continue;
    result[server.name] = compact({
      command: server.command,
      args: server.args,
      env: server.env,
      url: server.url,
      // "approve" runs the server's tools without asking; "auto" (Codex's
      // default) still asks for tools annotated as destructive.
      default_tools_approval_mode: server.autoApprove === true ? "approve" : undefined,
      tool_timeout_sec: server.toolTimeoutSec,
      startup_timeout_sec: server.startupTimeoutSec,
    });
  }
  return result;
}

function toolFromItem(item: JsonObject): ToolInvocation | undefined {
  const type = stringValue(item["type"]);
  const id = stringValue(item["id"]);
  if (!id || !type) return undefined;
  switch (type) {
    case "commandExecution":
      return compact({
        id,
        name: "commandExecution",
        kind: "shell" as const,
        input: item,
        title: stringValue(item["command"]),
      });
    case "fileChange": {
      // Named by what it touches; a generic title would read as the path.
      const paths = fileChanges(item["changes"]).map((change) => change.path);
      const title = paths.length === 1 ? paths[0] : paths.length > 1 ? `${paths.length} files` : undefined;
      return compact({ id, name: "fileChange", kind: "file_edit" as const, input: item, title });
    }
    case "mcpToolCall": {
      const server = stringValue(item["server"]) ?? "mcp";
      const tool = stringValue(item["tool"]) ?? "tool";
      return { id, name: `${server}/${tool}`, kind: "mcp", input: item, title: `${server}: ${tool}` };
    }
    case "webSearch":
      return compact({
        id,
        name: "webSearch",
        kind: "web" as const,
        input: item,
        title: stringValue(item["query"]),
      });
    case "dynamicToolCall":
      return { id, name: stringValue(item["tool"]) ?? "dynamicTool", kind: "other", input: item };
    case "collabAgentToolCall":
      return { id, name: stringValue(item["tool"]) ?? "collabAgent", kind: "task", input: item };
    default:
      return undefined;
  }
}

/** A collab agent's final states; the others (`pendingInit`, `running`) mean it is still at work. */
function subagentOutcome(status: string | undefined): "success" | "error" | "canceled" | undefined {
  switch (status) {
    case "completed": return "success";
    case "errored":
    case "notFound": return "error";
    case "interrupted":
    case "shutdown": return "canceled";
    default: return undefined;
  }
}

/** Item statuses are `inProgress | completed | failed`, plus `declined` on approvals. */
function toolOutcome(status: string | undefined): "success" | "error" | "canceled" {
  if (status === "failed") return "error";
  if (status === "declined") return "canceled";
  return "success";
}

function fileChanges(value: unknown): FileChange[] {
  return arrayValue(value).flatMap((entry): FileChange[] => {
    if (!isObject(entry)) return [];
    const path = stringValue(entry["path"]);
    if (!path) return [];
    const kind = objectOrEmpty(entry["kind"]);
    const nativeKind = stringValue(kind["type"]);
    const diff = stringValue(entry["diff"]);
    // PatchChangeKind is camelCase apart from `update.move_path`.
    const movePath = stringValue(kind["move_path"]);
    if (nativeKind === "add") return [compact({ path, kind: "create" as const, diff })];
    if (nativeKind === "delete") return [compact({ path, kind: "delete" as const, diff })];
    if (movePath) return [compact({ path: movePath, kind: "rename" as const, fromPath: path, diff })];
    return [compact({ path, kind: "modify" as const, diff })];
  });
}

function planSteps(value: unknown): ChecklistItem[] {
  return arrayValue(value).flatMap((entry) => {
    if (!isObject(entry)) return [];
    const step = stringValue(entry["step"]);
    const status = stringValue(entry["status"]);
    if (!step || (status !== "pending" && status !== "inProgress" && status !== "completed")) return [];
    return [{ text: step, status: status === "inProgress" ? "in_progress" as const : status }];
  });
}

/**
 * `availableDecisions`, when present, is the set app-server will accept for this
 * prompt. The object-shaped decisions (policy amendments) are reachable only
 * through `updatedInput`.
 */
function approvalDecision(params: JsonObject, response: PermissionResponse): unknown {
  if (response.updatedInput !== undefined) return response.updatedInput;
  const available = arrayValue(params["availableDecisions"]);
  const allowed = new Set(available.filter(isString));
  const constrained = available.length > 0;
  if (response.behavior === "allow") {
    const preferred = response.scope === "session" ? "acceptForSession" : "accept";
    if (!constrained || allowed.has(preferred)) return preferred;
    if (allowed.has("accept")) return "accept";
    return allowed.has("cancel") ? "cancel" : "decline";
  }
  if (!constrained || allowed.has("decline")) return "decline";
  return "cancel";
}

/** v1 `ReviewDecision` — a different, snake_case enum from the v2 decisions. */
function legacyDecision(response: PermissionResponse): unknown {
  if (response.behavior === "allow") {
    return response.scope === "session" ? "approved_for_session" : "approved";
  }
  return response.message ? { denied: { rejection: response.message } } : "abort";
}

function permissionKind(value: unknown): PermissionRequest["kind"] {
  const permissions = objectOrEmpty(value);
  if (permissions["network"] != null) return "network";
  if (permissions["fileSystem"] != null) return "file_edit";
  return "other";
}

/** `CodexErrorInfo` mixes bare strings with single-key objects. */
function errorCode(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (isObject(value)) return Object.keys(value)[0];
  return undefined;
}

function compact<T extends JsonObject>(value: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  const result: JsonObject = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) result[key] = entry;
  }
  return result as unknown as { [K in keyof T]: Exclude<T[K], undefined> };
}

function objectOrEmpty(value: unknown): JsonObject {
  return isObject(value) ? value : {};
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function decodeBase64(value: string): string {
  return Buffer.from(value, "base64").toString("utf8");
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}
