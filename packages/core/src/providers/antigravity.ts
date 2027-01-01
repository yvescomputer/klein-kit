import type { ChildProcessWithoutNullStreams, SpawnOptions } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { basename, extname } from "node:path";
import { pathToFileURL } from "node:url";
import type { ProviderAdapter } from "../adapter.js";
import { GEMINI_DIR } from "../accounts.js";
import { ProviderNotAuthenticatedError, ProviderNotInstalledError, ProtocolError } from "../errors.js";
import { ACP_ERRORS, AcpRequestError, AcpStdioClient, type AcpConnection, type AcpId, type AcpMessage } from "../internal/acp.js";
import { BaseSession } from "../internal/base-session.js";
import { additionalDirectories, promptWithDirectories } from "../internal/directories.js";
import { antigravityBinaryFallbacks, mergeEnvironment } from "../internal/platform.js";
import { spawnPipedAgentProcess, terminateProcessTree } from "../internal/process.js";
import { probe, resolveExecutable, whichFirst } from "../internal/which.js";
import type { PermissionMode, PermissionRequest, PermissionResponse } from "../types/permissions.js";
import type { ModelInfo, ProviderCapabilities, ProviderStatus } from "../types/provider.js";
import type {
  McpServerConfig,
  ReasoningEffort,
  SessionOptions,
  TurnOptions,
  Usage,
  UserInput,
  UserInputPart,
} from "../types/session.js";
import {
  AcpUpdateStream,
  addUsage,
  agyMode,
  allowOnce,
  availableModels,
  configOptions,
  findOption,
  isQuestion,
  isRecord,
  mcpCall,
  modelList,
  nearestEffort,
  permissionOutcome,
  permissionRequest,
  promptUsage,
  rec,
  settingsFromConfig,
  str,
  type AcpRecord,
  type ConfigOption,
  type SessionSettings,
  type TranslatedEvent,
} from "./antigravity/protocol.js";
import { AntigravitySubagentTracker, antigravityBrainDir, type TranscriptReader } from "./antigravity/subagents.js";

/**
 * Antigravity through `agy acp`: Google's Agent Client Protocol server, the
 * integration Google supports for clients other than its own. One process
 * per session holds one ACP session; the agent asks for approvals mid-turn,
 * stops on `session/cancel`, and changes model, thinking level and mode live.
 */
export const antigravityCapabilities: ProviderCapabilities = {
  fileInput: "native",
  imageInput: "native",
  modelDiscovery: "native",
  checklist: "native",
  permissionCallback: "native",
  permissionModes: "native",
  resume: "native",
  subagents: "native",
  reasoningControls: "native",
  usage: "native",
  reasoningStream: "native",
  interrupt: "native",
  mcp: "native",
  midSessionModelChange: "native",
  // agy 1.5+: a prompt sent during a turn joins it (older agy: stop and go next).
  steering: "native",
};

/** First start can be slow: agy signs in and loads the account's models. */
const START_TIMEOUT_MS = 90_000;
/** Config changes are answered at once, or not at all. */
const CONFIG_TIMEOUT_MS = 30_000;
/** After `session/cancel`, how long the prompt may take to answer before the agent is ended. */
const CANCEL_GRACE_MS = 15_000;
/** Images agy takes inline; bigger ones go by path. */
const IMAGE_LIMIT = 10 * 1024 * 1024;
/** Text files sent whole; bigger ones go by path. */
const TEXT_LIMIT = 1024 * 1024;

const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
};

/** Environment that would confuse agy when inherited from an Electron host. */
const STRIPPED_ENV = ["ELECTRON_RUN_AS_NODE", "CHROME_CRASHPAD_PIPE_NAME"];

export interface AntigravityRuntime {
  resolveBinary(override?: string): Promise<string | undefined>;
  probe(binary: string, args: string[]): Promise<string | undefined>;
  spawn(binary: string, args: string[], options: Omit<SpawnOptions, "stdio">): ChildProcessWithoutNullStreams;
  terminateProcessTree(child: ChildProcessWithoutNullStreams): Promise<void>;
  readFile?(path: string): Promise<Buffer>;
  /** Override Antigravity's `brain/` directory (tests). */
  brainDir?: string;
  /** Override transcript reader (tests). */
  transcriptReader?: TranscriptReader;
  /** Override subagent transcript poll cadence in ms (tests). */
  subagentPollMs?: number;
  /** Override how long a still swarm takes to count as done, in ms (tests). */
  swarmRestMs?: number;
}

const defaultRuntime: AntigravityRuntime = {
  resolveBinary: resolveAntigravityBinary,
  probe,
  spawn(binary, args, options) {
    return spawnPipedAgentProcess(binary, args, options);
  },
  async terminateProcessTree(child) {
    await terminateProcessTree(child, { graceMs: 1_000, killGraceMs: 2_000 });
  },
};

/** What `raw()` hands out: the ACP connection and the session it runs. */
export interface AntigravityHandle {
  readonly connection: AcpConnection;
  readonly sessionId: string | undefined;
  readonly binary: string;
}

export function createAntigravityAdapter(runtime: AntigravityRuntime = defaultRuntime): ProviderAdapter {
  return {
    id: "antigravity",
    capabilities: antigravityCapabilities,
    async detect() {
      const path = await runtime.resolveBinary();
      if (!path) return { provider: "antigravity", installed: false };

      const status: ProviderStatus = { provider: "antigravity", installed: true, path };
      const version = await runtime.probe(path, ["--version"]);
      const parsed = version?.match(/\d+(?:\.\d+)+/)?.[0];
      if (parsed) status.version = parsed;
      // agy keeps its Google sign-in in the OS keyring; reading that, or
      // starting the ACP server, is not side-effect free. A session that
      // isn't signed in fails with a sign-in hint instead.
      if (parsed && compareVersions(parsed, "1.5.0") < 0) {
        status.notes = ["Antigravity CLI 1.5 or newer is recommended (`agy update`)"];
      }
      return status;
    },
    async createSession(options) {
      const path = await runtime.resolveBinary(options.binaryPath);
      if (!path) {
        throw new ProviderNotInstalledError("antigravity", "install Antigravity CLI (`agy`) or set SessionOptions.binaryPath");
      }
      const env = mergeEnvironment([process.env, options.env]);
      for (const name of STRIPPED_ENV) delete env[name];
      // An added account's folder. Only this flag moves it: agy reads no variable for it.
      const geminiDir = options.env?.[GEMINI_DIR];
      const child = runtime.spawn(path, ["acp", ...(geminiDir ? ["--gemini-dir", geminiDir] : [])], { cwd: options.cwd ?? process.cwd(), env });
      if (child.pid !== undefined) options.onSpawn?.(child.pid);
      const connection = new AcpStdioClient(child, "antigravity", "Antigravity", (process) => runtime.terminateProcessTree(process));
      const session = new AntigravitySession(path, options, connection, runtime, env);
      try {
        await session.start(options.resume);
        return session;
      } catch (error) {
        await session.close();
        throw error;
      }
    },
  };
}

interface PendingPermission {
  rpcId: AcpId;
  params: AcpRecord;
}

/** The prompt(s) of the running turn: a steered prompt joins the one already running. */
interface PromptRun {
  turnId: string;
  outstanding: number;
  usage: Usage;
  cancelTimer?: ReturnType<typeof setTimeout>;
}

/** Exported for protocol tests; normal users go through the adapter. */
export class AntigravitySession extends BaseSession {
  readonly #binary: string;
  readonly #connection: AcpConnection;
  readonly #runtime: AntigravityRuntime;
  readonly #cwd: string;
  readonly #stream: AcpUpdateStream;
  readonly #subagents: AntigravitySubagentTracker;
  readonly #servers: string[];
  readonly #permissions = new Map<string, PendingPermission>();
  /** MCP servers that ask the user themselves: their tools run without agy's approval card. */
  readonly #autoApprove: Set<string>;
  #sessionId: string | undefined;
  #version: string | undefined;
  #promptCaps: AcpRecord = {};
  #configOptions: unknown = undefined;
  #options: ConfigOption[] = [];
  #models: unknown = undefined;
  #modes: AcpRecord | undefined;
  #settings: SessionSettings = {};
  /** Config option values currently in flight or just applied during concurrent setup. */
  #pendingConfig = new Map<string, string>();
  /** The model id Klein asked for, which may be a model-and-level id (`gemini-3.8-flash-high`). */
  #requestedModel: string | undefined;
  /** Last model-and-level id applied via `session/set_model`, cleared when family config updates. */
  #activeLegacyModel: string | undefined;
  #run: PromptRun | undefined;
  /** Usage over the whole session, as BaseSession's snapshot expects. */
  #totals: Usage = {};
  /** `session/load` is replaying history: updates are the past, not this session. */
  #replaying = false;
  /** The system prompt still has to go out with the first prompt (agy can't take it as an append). */
  #systemPromptPending: string | undefined;
  #noticedProviderOptions = false;
  readonly #unsubscribe: Array<() => void>;

  constructor(
    binary: string,
    options: SessionOptions & { resume?: string },
    connection: AcpConnection,
    runtime: AntigravityRuntime = defaultRuntime,
    mergedEnv?: NodeJS.ProcessEnv,
  ) {
    // A copy: what an older agy can't do is this session's, not every session's.
    super("antigravity", { ...antigravityCapabilities }, options);
    this.#binary = binary;
    this.#connection = connection;
    this.#runtime = runtime;
    this.#cwd = options.cwd ?? process.cwd();
    this.#autoApprove = new Set((options.mcpServers ?? []).filter((server) => server.autoApprove).map((server) => server.name));
    this.#servers = (options.mcpServers ?? []).map((server) => server.name);
    const brainDir = runtime.brainDir ?? antigravityBrainDir(mergedEnv ?? mergeEnvironment([process.env, options.env]));
    this.#subagents = new AntigravitySubagentTracker({
      brainDir,
      servers: this.#servers,
      ...(runtime.transcriptReader ? { reader: runtime.transcriptReader } : {}),
      ...(runtime.subagentPollMs !== undefined ? { pollMs: runtime.subagentPollMs } : {}),
      ...(runtime.swarmRestMs !== undefined ? { swarmRestMs: runtime.swarmRestMs } : {}),
      emit: (event) => this.#emit(event),
      turnActive: () => this.turnActive,
    });
    this.#stream = new AcpUpdateStream(this.#servers, {
      onLaunched: (launch) => this.#subagents.registerLaunch(launch),
      onLaunchFailed: (subagentId) => this.#subagents.cancelLaunch(subagentId),
      onKilled: (ids) => this.#subagents.kill(ids),
      onSwarm: () => this.#subagents.swarmCalled(),
    });
    this.#unsubscribe = [
      connection.onMessage((message) => this.#receive(message)),
      connection.onInvalidMessage((line) => this.#invalidLine(line)),
      connection.onExit((error, details) => {
        // Our own close(): its cleanup already settled everything.
        if (this.closed) return;
        this.#subagents.stop();
        this.#endRun();
        this.#stream.abandon((event) => this.#emit(event));
        this.handleBackendExit(error, details);
      }),
    ];
  }

  raw<T = AntigravityHandle>(): T {
    const handle: AntigravityHandle = { connection: this.#connection, sessionId: this.#sessionId, binary: this.#binary };
    return handle as unknown as T;
  }

  /** The agy version this session talks to, from its `initialize` answer. */
  get agentVersion(): string | undefined {
    return this.#version;
  }

  /** Handshake, then a new session, or the saved one (`resume`). */
  async start(resume?: string): Promise<void> {
    const init = await this.#request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "klein", title: "Klein", version: "1.4.0-next.1" },
      },
      START_TIMEOUT_MS,
    );
    const answer = isRecord(init) ? init : {};
    const caps = rec(answer, "agentCapabilities") ?? {};
    this.#promptCaps = rec(caps, "promptCapabilities") ?? {};
    const version = str(rec(answer, "agentInfo") ?? {}, "version")?.replace(/^agy_acp_server_/, "");
    if (version) this.#version = version;
    if (!version || compareVersions(version, "1.5.0") < 0) this.capabilities.steering = "emulated";

    // An account's API key signs in on its own; otherwise agy's own sign-in (`agy`) applies.
    const methods = Array.isArray(answer["authMethods"]) ? answer["authMethods"].filter(isRecord) : [];
    if (this.options.env?.["GEMINI_API_KEY"] && methods.some((method) => str(method, "id") === "gemini-api-key")) {
      await this.#request("authenticate", { methodId: "gemini-api-key" }, START_TIMEOUT_MS);
    }

    const sessionCaps = rec(caps, "sessionCapabilities") ?? rec(caps, "session_capabilities") ?? {};
    const dirs = additionalDirectories(this.options);
    const takesDirs = sessionCaps["additionalDirectories"] !== undefined;
    const systemPrompt = (takesDirs ? this.options.systemPrompt : promptWithDirectories(this.options))?.trim();
    const appends = rec(rec(rec(caps, "_meta") ?? {}, "antigravity") ?? {}, "systemPrompt")?.["append"] === true;
    const params: AcpRecord = {
      cwd: this.#cwd,
      mcpServers: (this.options.mcpServers ?? []).map(acpMcpServer),
      ...(takesDirs && dirs.length > 0 ? { additionalDirectories: dirs } : {}),
      ...(systemPrompt && appends ? { _meta: { antigravity: { systemPrompt: { append: systemPrompt } } } } : {}),
    };

    let state: AcpRecord;
    try {
      if (resume !== undefined) {
        this.#sessionId = resume;
        if (sessionCaps["resume"] !== undefined) {
          state = asRecord(await this.#request("session/resume", { sessionId: resume, ...params }, START_TIMEOUT_MS));
        } else {
          // Loading replays the conversation as updates; they are history, not news.
          this.#replaying = true;
          try {
            state = asRecord(await this.#request("session/load", { sessionId: resume, ...params }, START_TIMEOUT_MS));
          } finally {
            this.#replaying = false;
          }
        }
      } else {
        state = asRecord(await this.#request("session/new", params, START_TIMEOUT_MS));
        const sessionId = str(state, "sessionId");
        if (!sessionId) throw new ProtocolError("antigravity", "Antigravity started a session without an id", state);
        this.#sessionId = sessionId;
        if (systemPrompt && !appends) this.#systemPromptPending = systemPrompt;
      }
    } catch (error) {
      throw signInError(error) ?? error;
    }
    this.#absorbState(state);

    // Run independent post-session setup (subagent tailer init, model, effort, mode)
    // concurrently so startup does not pay 3-4 sequential RPC round-trips.
    const targetModel = this.options.model ?? this.#settings.model;
    const setupTasks: Promise<void>[] = [];
    if (this.#sessionId) setupTasks.push(this.#subagents.init(this.#sessionId, resume !== undefined));
    // A resumed session comes back on the account's default model: put the chat's own back.
    if (this.options.model) setupTasks.push(this.#setModel(this.options.model));
    if (this.options.reasoningEffort) setupTasks.push(this.#setEffort(this.options.reasoningEffort, targetModel));
    setupTasks.push(this.#setMode(agyMode(this.permissionMode, this.#modeIds())));
    await Promise.all(setupTasks);

    const model = this.#currentModel();
    this.#lastAnnounced = { ...this.#settings };
    this.emit({
      type: "session.started",
      nativeSessionId: this.#sessionId,
      ...(model ? { model } : {}),
      mode: this.permissionMode,
      raw: { initialize: init, session: state },
    });
  }

  override async listModels(): Promise<ModelInfo[]> {
    const models = modelList({ configOptions: this.#configOptions, models: this.#models });
    if (models.length === 0) throw new ProtocolError("antigravity", "Antigravity listed no models for this account");
    return models;
  }

  override async setModel(model: string): Promise<void> {
    await this.#setModel(model);
    this.emit({ type: "model.changed", model: this.#currentModel() ?? model });
  }

  override async setPermissionMode(mode: PermissionMode): Promise<void> {
    this.permissionMode = mode;
    await this.#setMode(agyMode(mode, this.#modeIds()));
    this.emit({ type: "mode.changed", mode });
  }

  /** Apply a reasoning effort level live (used by warm standby pool claim). */
  async setEffort(effort: ReasoningEffort): Promise<void> {
    await this.#setEffort(effort);
  }

  /** agy 1.5 takes a prompt mid-turn into the running turn; older agy doesn't. */
  protected override get steerable(): boolean {
    return this.#run !== undefined && this.#version !== undefined && compareVersions(this.#version, "1.5.0") >= 0;
  }

  protected async sendNative(input: UserInput, turnOptions: TurnOptions, turnId: string): Promise<void> {
    this.#subagents.turnStarted();
    if (turnOptions.providerOptions !== undefined && !this.#noticedProviderOptions) {
      this.#noticedProviderOptions = true;
      this.emit({ type: "notice", level: "warning", message: "Antigravity defines no TurnOptions.providerOptions; ignoring them", turnId });
    }
    const configTasks: Promise<void>[] = [];
    const targetModel = turnOptions.model ?? this.#settings.model;
    if (turnOptions.model !== undefined) configTasks.push(this.#setModel(turnOptions.model));
    if (turnOptions.reasoningEffort !== undefined && turnOptions.reasoningEffort !== null) {
      configTasks.push(this.#setEffort(turnOptions.reasoningEffort, targetModel));
    }
    const blocksPromise = this.#blocks(input);
    const [, blocksInitial] = await Promise.all([
      configTasks.length === 0 ? undefined : Promise.all(configTasks),
      blocksPromise,
    ]);
    let blocks = blocksInitial;
    if (this.#systemPromptPending) {
      blocks = [{ type: "text", text: this.#systemPromptPending }, ...blocks];
    }
    if (this.consumeEarlyInterrupt()) {
      this.completeTurn({ stopReason: "interrupted" });
      return;
    }
    this.#systemPromptPending = undefined;
    this.#run = { turnId, outstanding: 0, usage: {} };
    this.#prompt(blocks, this.#run);
  }

  /** Into the running turn: agy answers the running prompt and goes on with this one. */
  protected override get acceptsAdvice(): boolean { return true; }

  protected override async steerNative(input: UserInput, turnId: string): Promise<void> {
    const run = this.#run;
    if (!run) throw new ProtocolError("antigravity", "no turn is running to steer into");
    const blocks = await this.#blocks(input);
    if (this.#run !== run) throw new ProtocolError("antigravity", "the turn ended before the message could join it");
    this.#prompt(blocks, run);
    this.steerTaken(turnId, run.turnId);
  }

  protected async respondNative(request: PermissionRequest, response: PermissionResponse): Promise<void> {
    const pending = this.#permissions.get(request.id);
    if (!pending) throw new Error(`Antigravity is no longer waiting on "${request.id}"`);
    this.#permissions.delete(request.id);
    this.#connection.respond(pending.rpcId, permissionOutcome(pending.params, response));
  }

  protected async interruptNative(): Promise<void> {
    const run = this.#run;
    if (!run || run.cancelTimer) return;
    this.#connection.notify("session/cancel", { sessionId: this.#sessionId });
    // ACP: whatever the cancelled turn was asking about is cancelled with it.
    this.#cancelPermissions();
    // The prompt should answer `cancelled` at once; one that doesn't is stuck,
    // and so is the agent: end it rather than leave Stop hanging.
    run.cancelTimer = setTimeout(() => {
      if (this.#run !== run) return;
      this.#endRun();
      this.#stream.abandon((event) => this.#emit(event));
      this.completeTurn({ stopReason: "interrupted", raw: { cancel: "timeout" } });
      void this.#connection.close();
    }, CANCEL_GRACE_MS);
  }

  protected async closeNative(): Promise<void> {
    this.#subagents.stop();
    this.#cancelPermissions();
    const run = this.#run;
    if (run) {
      this.#endRun();
      this.#stream.abandon((event) => this.#emit(event));
      this.completeTurn({ stopReason: "interrupted", raw: { closed: true } });
    }
    for (const off of this.#unsubscribe) off();
    await this.#connection.close();
  }

  // ---- prompts --------------------------------------------------------------------

  #prompt(blocks: AcpRecord[], run: PromptRun): void {
    run.outstanding += 1;
    this.#connection
      .request("session/prompt", { sessionId: this.#sessionId, prompt: blocks })
      .then(
        (result) => this.#promptAnswered(run, asRecord(result)),
        (error: unknown) => this.#promptFailed(run, error),
      );
  }

  #promptAnswered(run: PromptRun, result: AcpRecord): void {
    if (this.#run !== run) return;
    run.outstanding -= 1;
    const usage = promptUsage(result["usage"]);
    if (usage) run.usage = addUsage(run.usage, usage);
    // A steered prompt took over: the turn goes on until it answers too.
    if (run.outstanding > 0) return;
    this.#endRun();
    this.#stream.flush(result, (event) => this.#emit(event));
    this.#stream.settle();
    if (Object.keys(run.usage).length > 0) {
      this.#totals = addUsage(this.#totals, run.usage);
      this.emit({ type: "usage.updated", usage: this.#totals, raw: result, turnId: run.turnId });
    }
    const stop = str(result, "stopReason");
    switch (stop) {
      case "cancelled":
        this.#stream.abandon((event) => this.#emit(event));
        this.completeTurn({ stopReason: "interrupted", raw: result });
        return;
      case "max_tokens":
        this.completeTurn({
          stopReason: "limit",
          stopDetail: "The reply reached the model's output limit.",
          stopContinuable: true,
          raw: result,
        });
        return;
      case "max_turn_requests":
        this.completeTurn({
          stopReason: "limit",
          stopDetail: "Antigravity reached its limit on steps for one turn.",
          stopContinuable: true,
          raw: result,
        });
        return;
      case "refusal":
        // agy answers `refusal` when the account's quota for the model is used up.
        this.failTurn(
          "Antigravity stopped: this account's quota for the model is used up (or the model refused). Try another model, or wait for the quota to reset.",
          "RESOURCE_EXHAUSTED",
        );
        return;
      default:
        this.completeTurn({ stopReason: "completed", raw: result });
    }
  }

  #promptFailed(run: PromptRun, error: unknown): void {
    if (this.#run !== run) return;
    run.outstanding -= 1;
    if (run.outstanding > 0) {
      this.emit({ type: "notice", level: "warning", message: errorText(error), turnId: run.turnId });
      return;
    }
    this.#endRun();
    this.#stream.abandon((event) => this.#emit(event));
    const signIn = signInError(error);
    const code = error instanceof AcpRequestError ? String(error.rpcCode) : undefined;
    this.failTurn(signIn?.message ?? errorText(error), signIn ? "unauthenticated" : code);
  }

  #endRun(): void {
    const run = this.#run;
    if (!run) return;
    if (run.cancelTimer) clearTimeout(run.cancelTimer);
    this.#run = undefined;
  }

  /** User input as ACP content: images inline, text files embedded, the rest by path. */
  async #blocks(input: UserInput): Promise<AcpRecord[]> {
    if (typeof input === "string") return [{ type: "text", text: input }];
    return Promise.all(input.map((part) => this.#block(part)));
  }

  async #block(part: UserInputPart): Promise<AcpRecord> {
    if (part.type === "text") return { type: "text", text: part.text };
    const read = this.#runtime.readFile ?? ((path: string) => readFile(path));
    const uri = pathToFileURL(part.path).href;
    if (part.type === "image") {
      const mimeType = IMAGE_TYPES[extname(part.path).toLowerCase()];
      if (mimeType && this.#promptCaps["image"] === true && (await sizeOf(part.path, this.#runtime)) <= IMAGE_LIMIT) {
        try {
          const data = (await read(part.path)).toString("base64");
          return { type: "image", mimeType, data, uri };
        } catch {
          // Unreadable here: the agent can still try the path itself.
        }
      }
      return { type: "text", text: `Inspect the image at: ${part.path}` };
    }
    if (this.#promptCaps["embeddedContext"] === true) {
      if (extname(part.path).toLowerCase() === ".pdf") {
        return { type: "resource_link", uri, name: basename(part.path), mimeType: "application/pdf" };
      }
      if ((await sizeOf(part.path, this.#runtime)) <= TEXT_LIMIT) {
        try {
          const bytes = await read(part.path);
          if (!bytes.includes(0)) {
            return { type: "resource", resource: { uri, mimeType: "text/plain", text: bytes.toString("utf8") } };
          }
        } catch {
          // Falls through to the path.
        }
      }
    }
    return { type: "text", text: `Read the file at: ${part.path}` };
  }

  // ---- what agy sends us -----------------------------------------------------------

  #receive(message: AcpMessage): void {
    const params = isRecord(message.params) ? message.params : {};
    if (message.method === "session/update") {
      if (str(params, "sessionId") !== undefined && str(params, "sessionId") !== this.#sessionId && this.#sessionId !== undefined) {
        return;
      }
      const update = rec(params, "update");
      if (!update) {
        this.emit({ type: "unknown", nativeType: "session/update", raw: message });
        return;
      }
      if (this.#replaying) {
        const settings = update["sessionUpdate"] === "config_option_update" ? settingsFromConfig(update["configOptions"]) : undefined;
        if (settings) this.#absorbConfig(update["configOptions"]);
        return;
      }
      if (update["sessionUpdate"] === "config_option_update") this.#absorbConfig(update["configOptions"]);
      const settings = this.#stream.translate(update, message, (event) => this.#emit(event));
      if (settings) this.#noticeSettings(settings, message);
      // A reply agy started on its own (a background command finished) ends with its usage.
      if (update["sessionUpdate"] === "usage_update" && !this.#run) {
        this.#stream.flush(message, (event) => this.#emit(event));
        this.#stream.settle();
      }
      return;
    }
    if (message.id !== undefined && message.method === "session/request_permission") {
      this.#permission(message.id, params, message);
      return;
    }
    if (message.id !== undefined && message.method !== undefined) {
      // fs/* and terminal/* aren't advertised, so agy uses its own tools.
      this.#connection.respondError(message.id, ACP_ERRORS.methodNotFound, `Klein does not implement ${message.method}`);
      this.emit({ type: "unknown", nativeType: message.method, raw: message });
      return;
    }
    this.emit({ type: "unknown", ...(message.method ? { nativeType: message.method } : {}), raw: message });
  }

  #permission(id: AcpId, params: AcpRecord, raw: AcpMessage): void {
    const toolCall = rec(params, "toolCall");
    // The tool call it is about may carry the edit's diff: the tool's row keeps it.
    if (toolCall && !isQuestion(toolCall) && str(toolCall, "toolCallId")) {
      this.#stream.translate({ ...toolCall, sessionUpdate: "tool_call_update", status: "pending" }, raw, (event) =>
        this.#emit(event),
      );
    }
    if (!isQuestion(toolCall)) {
      const server = toolCall ? mcpCall(toolCall, this.#servers)?.server : undefined;
      // Full access: whatever agy's Auto review still asks about runs. Klein's
      // own MCP servers ask the user themselves, so agy needn't ask again.
      if (this.permissionMode === "full-auto" || (server !== undefined && this.#autoApprove.has(server))) {
        this.#connection.respond(id, allowOnce(params));
        return;
      }
    }
    const requestId = `permission-${String(id)}`;
    this.#permissions.set(requestId, { rpcId: id, params });
    this.emit({ type: "permission.requested", request: permissionRequest(requestId, params, this.#cwd, this.#servers), raw });
  }

  #cancelPermissions(): void {
    for (const [requestId, pending] of this.#permissions) {
      this.#connection.respond(pending.rpcId, { outcome: { outcome: "cancelled" } });
      this.withdrawPermission(requestId);
    }
    this.#permissions.clear();
  }

  #invalidLine(line: string): void {
    // A sign-in link agy printed among its messages: the session needs a sign-in.
    const link = /https:\/\/accounts\.google\.com\/\S+/.exec(line)?.[0];
    if (link) {
      this.emit({
        type: "notice",
        level: "warning",
        message: "Antigravity needs you to sign in: run `agy` in a terminal and sign in with Google.",
        raw: line,
      });
      return;
    }
    this.emit({ type: "unknown", nativeType: "non-json", raw: line });
  }

  #emit(event: TranslatedEvent): void {
    this.emit(event);
  }

  // ---- settings: model, thinking level, mode ---------------------------------------

  #absorbState(state: AcpRecord): void {
    if (state["configOptions"] !== undefined) this.#absorbConfig(state["configOptions"]);
    if (state["models"] !== undefined) this.#models = state["models"];
    const modes = rec(state, "modes");
    if (modes) this.#modes = modes;
    if (!this.#settings.model) {
      const current = str(rec(state, "models") ?? {}, "currentModelId");
      if (current) this.#settings.model = current;
    }
  }

  #absorbConfig(value: unknown): void {
    const options = configOptions(value);
    if (options.length === 0) return;
    // Preserve values for sibling config options still in flight so concurrent
    // responses from stateless/independent setters cannot clobber each other.
    const merged = this.#pendingConfig.size > 0
      ? options.map((option) => {
          const pending = this.#pendingConfig.get(option.id);
          return pending !== undefined ? { ...option, currentValue: pending } : option;
        })
      : options;
    this.#configOptions = value;
    this.#options = merged;
    const settings = settingsFromConfig(
      merged.map((option) => ({ id: option.id, category: option.category, currentValue: option.currentValue, options: option.options })),
    );
    if (settings) {
      if (settings.model !== undefined && settings.model !== this.#settings.model) {
        this.#activeLegacyModel = undefined;
      }
      this.#settings = { ...this.#settings, ...settings };
    }
  }

  /** Settings agy changed itself (a slash command, a model fallback): say so. */
  #noticeSettings(settings: SessionSettings, raw: unknown): void {
    const before = this.#lastAnnounced;
    if (settings.model && settings.model !== before.model) {
      this.emit({ type: "model.changed", model: settings.model, raw });
    }
    if (settings.effort && settings.effort !== before.effort) {
      this.emit({ type: "effort.changed", effort: settings.effort, raw });
    }
    if (settings.mode) {
      this.#settings.mode = settings.mode;
      if (this.#modes) this.#modes = { ...this.#modes, currentModeId: settings.mode };
    }
    this.#lastAnnounced = { ...before, ...settings };
  }

  #lastAnnounced: SessionSettings = {};

  #currentModel(): string | undefined {
    return this.#settings.model ?? this.#requestedModel;
  }

  #modeIds(): string[] {
    const option = findOption(this.#options, "mode");
    if (option) return option.options.map((each) => each.value);
    const modes = this.#modes?.["availableModes"];
    return Array.isArray(modes) ? modes.filter(isRecord).map((mode) => str(mode, "id") ?? "").filter(Boolean) : [];
  }

  async #setModel(model: string): Promise<void> {
    this.#requestedModel = model;
    const select = findOption(this.#options, "model");
    const family = select?.options.some((option) => option.value === model);
    if (family && select) {
      this.#activeLegacyModel = undefined;
      if (select.currentValue !== model) await this.#setOption(select.id, model);
      this.#lastAnnounced.model = model;
      return;
    }
    // A model-and-level id (`gemini-3.8-flash-high`), as `agy models` and older chats name them.
    if (availableModels(this.#models).some((each) => each.id === model) || !select) {
      if (this.#settings.model === model || this.#activeLegacyModel === model) {
        this.#lastAnnounced.model = model;
        return;
      }
      const result = await this.#request("session/set_model", { sessionId: this.#sessionId, modelId: model }, CONFIG_TIMEOUT_MS);
      this.#absorbResult(result);
      this.#activeLegacyModel = model;
      this.#settings.model = this.#settings.model ?? model;
      this.#lastAnnounced = { ...this.#lastAnnounced, ...this.#settings };
      return;
    }
    throw new ProtocolError(
      "antigravity",
      `Antigravity has no model "${model}" for this account; available: ${select.options.map((option) => option.value).join(", ")}`,
    );
  }

  async #setEffort(effort: ReasoningEffort, modelOverride?: string): Promise<void> {
    const option = findOption(this.#options, "thought_level");
    if (!option) return;
    // The levels the current model offers, when the account lists them.
    const model = modelOverride ?? this.#settings.model;
    const offered = option.options
      .map((each) => each.value)
      .filter((level) => !model || availableModels(this.#models).length === 0 || availableModels(this.#models).some((each) => each.id === `${model}-${level}`));
    const value = nearestEffort(effort, offered.length > 0 ? offered : option.options.map((each) => each.value));
    if (!value || value === option.currentValue) return;
    await this.#setOption(option.id, value);
    this.#lastAnnounced.effort = value;
  }

  async #setMode(mode: string): Promise<void> {
    const option = findOption(this.#options, "mode");
    if (option) {
      if (option.currentValue !== mode) await this.#setOption(option.id, mode);
      return;
    }
    if (!this.#modes) return;
    if (str(this.#modes, "currentModeId") === mode) return;
    await this.#request("session/set_mode", { sessionId: this.#sessionId, modeId: mode }, CONFIG_TIMEOUT_MS);
    this.#modes = { ...this.#modes, currentModeId: mode };
  }

  async #setOption(configId: string, value: string): Promise<void> {
    this.#pendingConfig.set(configId, value);
    try {
      const result = await this.#request(
        "session/set_config_option",
        { sessionId: this.#sessionId, configId, value },
        CONFIG_TIMEOUT_MS,
      );
      if (!this.#absorbResult(result)) {
        // No options came back: record the change ourselves.
        this.#options = this.#options.map((option) => (option.id === configId ? { ...option, currentValue: value } : option));
        const settings = settingsFromConfig(
          this.#options.map((option) => ({ id: option.id, category: option.category, currentValue: option.currentValue, options: option.options })),
        );
        if (settings) {
      if (settings.model !== undefined && settings.model !== this.#settings.model) {
        this.#activeLegacyModel = undefined;
      }
      this.#settings = { ...this.#settings, ...settings };
    }
      }
    } finally {
      if (this.#pendingConfig.get(configId) === value) this.#pendingConfig.delete(configId);
    }
  }

  /** A config answer that lists the options: true when it did. */
  #absorbResult(result: unknown): boolean {
    if (!isRecord(result) || result["configOptions"] === undefined) return false;
    this.#absorbConfig(result["configOptions"]);
    return this.#options.length > 0;
  }

  #request(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    return this.#connection.request(method, params, timeoutMs);
  }
}

/** Klein's MCP server settings in ACP's shape: stdio, or HTTP for a URL. */
export function acpMcpServer(server: McpServerConfig): AcpRecord {
  if (server.url) return { type: "http", name: server.name, url: server.url, headers: [] };
  return {
    name: server.name,
    command: server.command ?? "",
    args: server.args ?? [],
    env: Object.entries(server.env ?? {}).map(([name, value]) => ({ name, value })),
  };
}

/** A failure that means "sign in first", as Klein's not-signed-in error. */
function signInError(error: unknown): ProviderNotAuthenticatedError | undefined {
  if (!(error instanceof Error)) return undefined;
  const code = error instanceof AcpRequestError ? error.rpcCode : undefined;
  if (code === ACP_ERRORS.authRequired || /authentication required|no browser is available|not signed in|sign in/i.test(error.message)) {
    return new ProviderNotAuthenticatedError("antigravity", "run `agy` in a terminal and sign in with Google, or add a Gemini API key account");
  }
  return undefined;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asRecord(value: unknown): AcpRecord {
  return isRecord(value) ? value : {};
}

async function sizeOf(path: string, runtime: AntigravityRuntime): Promise<number> {
  if (runtime.readFile) return 0;
  try {
    return (await stat(path)).size;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** Compare dotted versions numerically; missing parts count as 0. */
export function compareVersions(left: string, right: string): number {
  const a = left.split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0);
  const b = right.split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

async function resolveAntigravityBinary(override?: string): Promise<string | undefined> {
  // An explicit SessionOptions.binaryPath is an instruction, not another probe
  // hint: never silently fall back to a different installation.
  if (override !== undefined) return resolveExecutable(override);
  const candidates = [process.env["ANTIGRAVITY_CLI_BIN"], "agy", ...antigravityBinaryFallbacks()].filter(
    (candidate): candidate is string => Boolean(candidate),
  );
  return whichFirst(candidates);
}
