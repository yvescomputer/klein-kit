import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import type { ModelInfo, ProviderCapabilities } from "../../types/provider.js";
import type {
  PermissionMode,
  PermissionRequest,
  PermissionResponse,
} from "../../types/permissions.js";
import type {
  McpServerConfig,
  ReasoningEffort,
  SessionOptions,
  StopReason,
  TurnOptions,
  UserInput,
  UserInputPart,
} from "../../types/session.js";
import { BaseSession } from "../../internal/base-session.js";
import { promptWithDirectories } from "../../internal/directories.js";
import { TailBuffer } from "../../internal/line-splitter.js";
import { mergeEnvironment } from "../../internal/platform.js";
import { spawnPipedAgentProcess, terminateProcessTree } from "../../internal/process.js";
import { ProtocolError } from "../../errors.js";
import { ALLOW, ALLOW_FOR_CHAT, GATE_COMMAND, MCP_COMMAND, MCP_SERVERS_ENV, MODE_COMMAND } from "./permission-gate.js";
import type { PiMcpServer } from "./permission-gate.js";
import {
  PiJsonLineDecoder,
  createPiTranslationState,
  recordValue,
  translatePiRecord,
} from "./protocol.js";
import type { PiRecord, PiTranslationState } from "./protocol.js";

export interface PiRpcHandle {
  readonly process: ChildProcessWithoutNullStreams;
  readonly stderr: string;
  send(command: PiRecord): Promise<PiRecord>;
  write(frame: PiRecord): void;
}

interface PendingCommand {
  resolve: (response: PiRecord) => void;
  reject: (error: Error) => void;
}

interface PiSpawnOptions {
  resume?: string;
  permissionExtensionPath: string;
  permissionMode: PermissionMode;
}

const IDLE_POLL_ATTEMPTS = 20;
const IDLE_POLL_INTERVAL_MS = 25;

function isPiTextOnly(providerOptions: unknown): boolean {
  return typeof providerOptions === "object" && providerOptions !== null && (providerOptions as Record<string, unknown>)["textOnly"] === true;
}

function isPiEphemeral(providerOptions: unknown): boolean {
  return typeof providerOptions === "object" && providerOptions !== null && (providerOptions as Record<string, unknown>)["ephemeral"] === true;
}

export function buildPiSpawnArgs(
  options: SessionOptions,
  spawnOptions: PiSpawnOptions,
): string[] {
  const textOnly = isPiTextOnly(options.providerOptions);
  const args = ["--mode", "rpc"];
  if (spawnOptions.resume) args.push("--session", spawnOptions.resume);
  else if (textOnly || isPiEphemeral(options.providerOptions)) args.push("--no-session");
  if (options.model) args.push("--model", options.model);
  if (options.reasoningEffort) args.push("--thinking", thinkingLevel(options.reasoningEffort));
  else if (textOnly) args.push("--thinking", "off");
  if (textOnly) {
    // Strip Pi's coding prompt, all tools, MCP, skills, prompt templates, and CLAUDE.md/AGENTS.md.
    args.push(
      "--system-prompt", options.systemPrompt ?? "You are a concise assistant.",
      "--no-tools", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-context-files", "-ne",
    );
    return args;
  }
  const systemPrompt = promptWithDirectories(options);
  if (systemPrompt) args.push("--append-system-prompt", systemPrompt);
  // The gate extension enforces every mode, and in read-only also hides the
  // mutating tools; `--tools` would drop them for good, so a chat could never
  // leave read-only. `-ne` keeps the user's own extensions out so nothing else
  // writes to the RPC stream.
  args.push("-ne", "-e", spawnOptions.permissionExtensionPath);
  // MCP servers attach through Pi's built-in MCP support (Pi 1.1+) with deferred
  // tool loading via `builtin:tool-search`, avoiding upfront schema bloat & startup wait.
  if (options.mcpServers && options.mcpServers.length > 0) {
    args.push("-e", "builtin:mcp", "-e", "builtin:tool-search");
  }
  return args;
}

/** The session's MCP servers in Pi's config shape, for the gate to register (see MCP_SERVERS_ENV). */
export function piMcpServers(servers: readonly McpServerConfig[]): PiMcpServer[] {
  return servers.flatMap((server): PiMcpServer[] => {
    // Defer MCP tool schemas behind Pi's built-in `tool_search` so unused servers cost ~0 tokens
    // upfront and never delay the first prompt waiting for server handshakes.
    const shared = {
      exposure: "deferred",
      ...(server.toolTimeoutSec !== undefined ? { timeout: server.toolTimeoutSec } : {}),
    };
    const config =
      server.url !== undefined
        ? { url: server.url, ...shared }
        : server.command !== undefined
          ? { command: server.command, ...(server.args ? { args: server.args } : {}), ...(server.env ? { env: server.env } : {}), ...shared }
          : undefined;
    return config === undefined ? [] : [{ name: server.name, config, ...(server.autoApprove ? { autoApprove: true } : {}) }];
  });
}

export class PiSession extends BaseSession {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #decoder = new PiJsonLineDecoder();
  readonly #translations: PiTranslationState = createPiTranslationState();
  readonly #pending = new Map<string, PendingCommand>();
  #nextId = 1;
  readonly #stderr = new TailBuffer(16_384);
  #expectedExit = false;
  readonly #resumed: boolean;
  /** The thinking level Pi started with, put back when an effort set since goes back to Auto. */
  #startThinking: string | undefined;
  #currentThinking: string | undefined;
  #currentModel: string | undefined;
  #effortApplied = false;
  #gateVerified = false;
  #sawSettled = false;
  #settledWaiter: (() => void) | undefined;

  constructor(
    capabilities: ProviderCapabilities,
    options: SessionOptions,
    binary: string,
    spawnOptions: Omit<PiSpawnOptions, "permissionMode">,
  ) {
    super("pi", capabilities, options);
    this.#resumed = spawnOptions.resume !== undefined;
    this.#currentModel = options.model;
    this.#currentThinking = options.reasoningEffort ? thinkingLevel(options.reasoningEffort) : undefined;
    this.#effortApplied = options.reasoningEffort !== undefined;
    const args = buildPiSpawnArgs(options, {
      ...spawnOptions,
      permissionMode: this.permissionMode,
    });
    const textOnly = isPiTextOnly(options.providerOptions);
    this.#child = spawnPipedAgentProcess(binary, args, {
      cwd: options.cwd ?? process.cwd(),
      env: mergeEnvironment([
        // Startup update/telemetry checks add latency and network I/O a library
        // driving Pi never wants; the user's own setting still wins.
        { PI_OFFLINE: "1" },
        process.env,
        options.env,
        textOnly
          ? {}
          : {
              KLEIN_KIT_PI_PERMISSION_MODE: this.permissionMode,
              ...(options.mcpServers && options.mcpServers.length > 0
                ? { [MCP_SERVERS_ENV]: JSON.stringify(piMcpServers(options.mcpServers)) }
                : {}),
            },
      ]),
    });
    if (this.#child.pid !== undefined) options.onSpawn?.(this.#child.pid);
    this.#bindProcess();
  }

  async initialize(): Promise<void> {
    const textOnly = isPiTextOnly(this.options.providerOptions);
    const needGate = !textOnly && this.permissionMode !== "full-auto";
    const needMcp = !textOnly && Boolean(this.options.mcpServers && this.options.mcpServers.length > 0);
    // Pipeline get_state and a single get_commands concurrently (deduping gate + MCP checks).
    const statePromise = this.#sendCommand({ type: "get_state" });
    const commandsPromise = needGate || needMcp
      ? this.#sendCommand({ type: "get_commands" }).then(
          (response) => ({ ok: true as const, response }),
          (error: unknown) => ({ ok: false as const, error }),
        )
      : undefined;

    const [state, commandsOutcome] = await Promise.all([statePromise, commandsPromise]);
    const stateData = recordValue(state["data"]);
    const thinking = stateData?.["thinkingLevel"];
    if (typeof thinking === "string") {
      this.#startThinking = thinking;
      this.#currentThinking = thinking;
    }
    const model = recordValue(stateData?.["model"]);
    const modelId = typeof model?.["id"] === "string" ? model["id"] : undefined;
    const modelProvider = typeof model?.["provider"] === "string" ? model["provider"] : undefined;
    if (modelId) {
      this.#currentModel = modelProvider ? `${modelProvider}/${modelId}` : modelId;
    }

    if (commandsOutcome !== undefined) {
      if (needGate) {
        if (!commandsOutcome.ok) {
          throw new ProtocolError(
            "pi",
            `Could not confirm the klein-kit permission gate loaded into Pi, so "${this.permissionMode}" cannot be enforced`,
          );
        }
        const names = commandNames(commandsOutcome.response);
        if (!names.includes(GATE_COMMAND) || !names.includes(MODE_COMMAND)) {
          throw new ProtocolError(
            "pi",
            `Pi did not load the klein-kit permission gate, so "${this.permissionMode}" could not be enforced`,
          );
        }
        this.#gateVerified = true;
      }
      if (needMcp) {
        const names = commandsOutcome.ok ? commandNames(commandsOutcome.response) : [];
        if (!names.includes(MCP_COMMAND)) {
          this.emit({
            type: "notice",
            level: "warning",
            message: "This Pi can't attach MCP servers (that needs Pi 1.1 or later); mcpServers were not attached",
            raw: { mcpServers: this.options.mcpServers },
          });
        }
      }
    }

    // Fresh sessions have 0 usage; on resumed sessions fetch prior stats asynchronously
    // so initialize() and the first prompt never block on an extra round-trip.
    if (this.#resumed) {
      void this.#sendCommand({ type: "get_session_stats" }).catch(() => undefined);
    }
  }

  raw<T = unknown>(): T {
    return this.#handle() as T;
  }

  /** `model.changed` is emitted from the response, which carries the resolved model. */
  override async setModel(model: string): Promise<void> {
    const selection = splitModel(model, this.#translations.currentProvider);
    const response = await this.#sendCommand({
      type: "set_model",
      provider: selection.provider,
      modelId: selection.modelId,
    });
    const data = recordValue(response["data"]);
    const resolvedId = typeof data?.["id"] === "string" ? data["id"] : selection.modelId;
    const resolvedProvider = typeof data?.["provider"] === "string" ? data["provider"] : selection.provider;
    this.#currentModel = `${resolvedProvider}/${resolvedId}`;
  }

  /** Apply a reasoning effort level live (used by warm standby pool claim). */
  async setEffort(effort: ReasoningEffort | null): Promise<void> {
    const level = effort
      ? thinkingLevel(effort)
      : this.#effortApplied
        ? this.#startThinking
        : undefined;
    if (level === undefined || level === this.#currentThinking) return;
    await this.#sendCommand({ type: "set_thinking_level", level });
    this.#currentThinking = level;
    this.#effortApplied = effort !== null;
  }

  override async listModels(): Promise<ModelInfo[]> {
    return parsePiModels(await this.#sendCommand({ type: "get_available_models" }));
  }

  /**
   * The gate takes the new mode through its own command, which Pi runs at
   * once, mid-turn too. Its presence is confirmed first: an unknown command
   * would go to the model as a prompt.
   */
  override async setPermissionMode(mode: PermissionMode): Promise<void> {
    await this.#verifyPermissionGate(true);
    const response = await this.#sendCommand({ type: "prompt", message: `/${MODE_COMMAND} ${mode}` });
    if (recordValue(response["data"])?.["disposition"] !== "handled") {
      throw new ProtocolError("pi", "Pi's klein-kit permission gate did not take the new mode");
    }
    this.permissionMode = mode;
    this.emit({ type: "mode.changed", mode, raw: response });
  }

  protected async sendNative(
    input: UserInput,
    options: TurnOptions,
    _turnId: string,
  ): Promise<void> {
    this.#sawSettled = false;
    const modelPromise = options.model !== undefined && !this.#isSameModel(options.model)
      ? this.setModel(options.model)
      : undefined;
    const promptPromise = normalizeInput(input);
    const [, prompt] = await Promise.all([modelPromise, promptPromise]);
    // Stop came while the model or attachments were being prepared: Pi's abort
    // found no run, so the prompt must not start one.
    if (this.consumeEarlyInterrupt()) {
      this.completeTurn({ stopReason: "interrupted" });
      return;
    }
    // The level is session state: Auto (null) puts back the one Pi started with.
    const level = options.reasoningEffort
      ? thinkingLevel(options.reasoningEffort)
      : options.reasoningEffort === null && this.#effortApplied
        ? this.#startThinking
        : undefined;
    let thinkingCommand: Promise<PiRecord> | undefined;
    if (level !== undefined && level !== this.#currentThinking) {
      // Pipeline `set_thinking_level` directly ahead of `prompt` on Pi's FIFO
      // stdin so prompt dispatch never stalls on an extra round-trip + get_state.
      thinkingCommand = this.#sendCommand({ type: "set_thinking_level", level });
      this.#currentThinking = level;
      this.#effortApplied = options.reasoningEffort !== null;
    }
    const promptCommand = this.#sendCommand({
      type: "prompt",
      message: prompt.message,
      ...(prompt.images.length > 0 ? { images: prompt.images } : {}),
    });
    if (thinkingCommand !== undefined) {
      await thinkingCommand;
      // Read back the clamped level asynchronously without blocking prompt dispatch.
      void this.#sendCommand({ type: "get_state" }).then(
        (state) => {
          const applied = recordValue(state["data"])?.["thinkingLevel"];
          const resolved = typeof applied === "string" ? applied : level!;
          this.#currentThinking = resolved;
          this.emit({ type: "effort.changed", effort: resolved, raw: state });
        },
        () => undefined,
      );
    }
    const response = await promptCommand;
    // "handled": an extension command or input handler consumed the prompt and
    // no run started, so no agent_end will ever arrive to finish this turn.
    if (recordValue(response["data"])?.["disposition"] === "handled") {
      this.completeTurn({ raw: response });
    }
  }

  #isSameModel(model: string): boolean {
    if (this.#currentModel === undefined) return false;
    if (model === this.#currentModel) return true;
    const provider = this.#translations.currentProvider;
    return provider !== undefined && `${provider}/${model}` === this.#currentModel;
  }

  protected async respondNative(
    request: PermissionRequest,
    response: PermissionResponse,
  ): Promise<void> {
    this.#write({
      type: "extension_ui_response",
      id: request.id,
      value: response.behavior !== "allow" ? "Deny" : response.scope === "session" ? ALLOW_FOR_CHAT : ALLOW,
    });
  }

  protected async interruptNative(): Promise<void> {
    await this.#sendCommand({ type: "abort" });
  }

  protected async closeNative(): Promise<void> {
    this.#expectedExit = true;
    for (const pending of this.#pending.values()) {
      pending.reject(new Error("Pi session closed"));
    }
    this.#pending.clear();
    const running = this.#child.exitCode === null && this.#child.signalCode === null;
    if (running && this.#child.stdin.writable) {
      // Closing stdin is Pi's documented orderly shutdown; the process-tree
      // termination below is the backstop and also reaps stray descendants.
      this.#child.stdin.end();
      await waitForChildExit(this.#child, 500);
    }
    await terminateProcessTree(this.#child);
  }

  #handle(): PiRpcHandle {
    const session = this;
    return {
      process: this.#child,
      get stderr() {
        return session.#stderr.toString();
      },
      send(command) {
        return session.#sendCommand(command);
      },
      write(frame) {
        session.#write(frame);
      },
    };
  }

  #bindProcess(): void {
    this.#child.stdout.on("data", (chunk: Buffer) => {
      for (const line of this.#decoder.push(chunk)) this.#consumeLine(line);
    });
    this.#child.stdout.on("end", () => {
      for (const line of this.#decoder.end()) this.#consumeLine(line);
    });
    this.#child.stderr.on("data", (chunk: Buffer) => {
      this.#stderr.append(chunk.toString("utf8"));
    });
    this.#child.on("error", (error) => {
      this.#rejectPending(error);
      this.handleBackendExit(error.message);
    });
    this.#child.on("exit", (code, signal) => {
      if (this.#expectedExit) return;
      const stderr = this.#stderr.toString();
      const detail = code === 0
        ? undefined
        : `Pi exited unexpectedly (${signal ? `signal ${signal}` : `code ${code ?? "unknown"}`})${stderr.trim() ? `: ${stderr.trim()}` : ""}`;
      this.#rejectPending(new Error(detail ?? "Pi exited"));
      this.handleBackendExit(detail, { stderr });
    });
  }

  #consumeLine(line: string): void {
    if (line.length === 0) return;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      this.emit({ type: "unknown", nativeType: "invalid_json", raw: line });
      return;
    }
    const record = recordValue(raw);
    if (!record) {
      this.emit({ type: "unknown", nativeType: "non_object", raw });
      return;
    }
    if (record["type"] === "agent_start") {
      this.#sawSettled = false;
    } else if (record["type"] === "agent_settled") {
      this.#sawSettled = true;
      const wake = this.#settledWaiter;
      this.#settledWaiter = undefined;
      wake?.();
    }
    this.#translate(record);
    if (record["type"] === "response") this.#settleResponse(record);
  }

  #translate(record: PiRecord): void {
    for (const translation of translatePiRecord(record, this.#translations)) {
      if (translation.kind === "event") {
        this.emit(translation.event);
      } else if (translation.kind === "complete") {
        void this.#completeWhenIdle(translation.stopReason, translation.raw);
      } else if (this.turnActive) {
        // Only the turn reports the failure; with no turn to fail, the session does.
        this.withdrawPermissions();
        this.failTurn(translation.message);
      } else {
        this.emit({ type: "session.error", error: { message: translation.message }, raw: translation.raw });
      }
    }
  }

  async #verifyPermissionGate(always = false): Promise<void> {
    if (this.#gateVerified || (this.permissionMode === "full-auto" && !always)) return;
    let names: (string | undefined)[];
    try {
      const response = await this.#sendCommand({ type: "get_commands" });
      names = commandNames(response);
    } catch {
      // Fail closed: an unverifiable gate means tools could run unapproved.
      throw new ProtocolError(
        "pi",
        `Could not confirm the klein-kit permission gate loaded into Pi, so "${this.permissionMode}" cannot be enforced`,
      );
    }
    if (!names.includes(GATE_COMMAND) || !names.includes(MODE_COMMAND)) {
      throw new ProtocolError(
        "pi",
        `Pi did not load the klein-kit permission gate, so "${this.permissionMode}" could not be enforced`,
      );
    }
    this.#gateVerified = true;
  }

  /**
   * Pi's own comment on `agent_end`: "the run is considered idle later, after all
   * awaited listeners finish". Sending the next prompt before then is rejected
   * with "Agent is already processing", so settle against `agent_settled`
   * (Pi 0.80.4+) or `get_state` polling on older releases.
   */
  async #completeWhenIdle(stopReason: StopReason | undefined, raw: unknown): Promise<void> {
    for (let attempt = 0; attempt < IDLE_POLL_ATTEMPTS && !this.#sawSettled; attempt += 1) {
      let streaming: boolean;
      try {
        const response = await this.#sendCommand({ type: "get_state" });
        streaming = recordValue(response["data"])?.["isStreaming"] === true;
      } catch {
        break; // The process went away; completing beats hanging the turn.
      }
      if (!streaming || this.#sawSettled) break;
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer);
          if (this.#settledWaiter === done) this.#settledWaiter = undefined;
          resolve();
        };
        this.#settledWaiter = done;
        const timer = setTimeout(done, IDLE_POLL_INTERVAL_MS);
      });
    }
    this.#sawSettled = false;
    // Nothing outlives the run that asked, and Pi never says a dialog is moot.
    if (this.turnActive) this.withdrawPermissions();
    this.completeTurn({
      ...(stopReason ? { stopReason } : {}),
      // Pi's only limit stop is the model's output cap ("length"); the next reply can pick up from there.
      ...(stopReason === "limit"
        ? { stopDetail: "The reply hit the model's output limit and was cut short.", stopContinuable: true }
        : {}),
      raw,
    });
  }

  #settleResponse(response: PiRecord): void {
    const id = typeof response["id"] === "string" ? response["id"] : undefined;
    const pending = id !== undefined ? this.#pending.get(id) : undefined;
    const error = response["success"] === false
      ? typeof response["error"] === "string" ? response["error"] : "Pi rejected an RPC command"
      : undefined;
    if (!pending) {
      // Nobody waits to hear of this rejection, so the session reports it,
      // unless it is closing: close rejected every caller already.
      if (error !== undefined && !this.closed) this.emit({ type: "session.error", error: { message: error }, raw: response });
      return;
    }
    this.#pending.delete(id as string);
    if (error !== undefined) {
      pending.reject(new Error(error));
      return;
    }
    pending.resolve(response);
  }

  #sendCommand(command: PiRecord): Promise<PiRecord> {
    const id = `klein-${this.#nextId++}`;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      try {
        this.#write({ ...command, id });
      } catch (error) {
        this.#pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  #write(frame: PiRecord): void {
    if (!this.#child.stdin.writable) throw new Error("Pi RPC stdin is not writable");
    this.#child.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  #rejectPending(error: Error): void {
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
  }
}

function waitForChildExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      child.off("exit", done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    child.once("exit", done);
  });
}

export function parsePiModels(value: unknown): ModelInfo[] {
  const response = recordValue(value);
  const data = recordValue(response?.["data"]);
  if (!data || !Array.isArray(data["models"])) {
    throw new ProtocolError("pi", "Pi get_available_models response is malformed");
  }
  return data["models"].map((entry, index): ModelInfo => {
    const model = recordValue(entry);
    if (!model) throw new ProtocolError("pi", `Pi model at index ${index} is malformed`);
    const provider = typeof model["provider"] === "string" ? model["provider"] : undefined;
    const modelId = typeof model["id"] === "string" ? model["id"] : undefined;
    if (!provider || !modelId) {
      throw new ProtocolError("pi", `Pi model at index ${index} has no provider/id`);
    }
    return {
      id: `${provider}/${modelId}`,
      displayName: typeof model["name"] === "string" ? model["name"] : modelId,
      provider,
      ...(typeof model["contextWindow"] === "number"
        ? { contextWindow: model["contextWindow"] }
        : {}),
    };
  });
}

function splitModel(
  model: string,
  currentProvider: string | undefined,
): { provider: string; modelId: string } {
  const separator = model.indexOf("/");
  if (separator > 0 && separator < model.length - 1) {
    return { provider: model.slice(0, separator), modelId: model.slice(separator + 1) };
  }
  if (!currentProvider) {
    throw new Error(`Pi requires a provider for mid-session model selection: use "provider/${model}"`);
  }
  return { provider: currentProvider, modelId: model };
}

function thinkingLevel(effort: ReasoningEffort): string {
  switch (effort) {
    case "none": return "off";
    case "minimal": return "minimal";
    case "low": return "low";
    case "medium": return "medium";
    case "high": return "high";
    case "xhigh": return "xhigh";
    // Pi 0.80.4+ has "max" above xhigh (only on models that support it).
    case "max":
    case "ultra":
      return "max";
  }
}

interface PiImage {
  type: "image";
  data: string;
  mimeType: string;
}

function commandNames(response: PiRecord): (string | undefined)[] {
  const commands = recordValue(response["data"])?.["commands"];
  return Array.isArray(commands)
    ? commands.map((command) => {
        const name = recordValue(command)?.["name"];
        return typeof name === "string" ? name : undefined;
      })
    : [];
}

async function normalizeInput(input: UserInput): Promise<{ message: string; images: PiImage[] }> {
  if (typeof input === "string") return { message: input, images: [] };
  const resolved = await Promise.all(
    input.map(async (part): Promise<{ kind: "text"; text: string } | { kind: "image"; image: PiImage }> => {
      if (part.type === "text") return { kind: "text", text: part.text };
      if (part.type === "file") return { kind: "text", text: `Use the file at ${part.path}` };
      const data = await readFile(part.path);
      return {
        kind: "image",
        image: {
          type: "image",
          data: data.toString("base64"),
          mimeType: imageMimeType(part.path),
        },
      };
    }),
  );
  const text: string[] = [];
  const images: PiImage[] = [];
  for (const item of resolved) {
    if (item.kind === "text") text.push(item.text);
    else images.push(item.image);
  }
  return { message: text.join("\n"), images };
}

function imageMimeType(path: string): string {
  switch (extname(path).toLowerCase()) {
    case ".jpg":
    case ".jpeg": return "image/jpeg";
    case ".gif": return "image/gif";
    case ".webp": return "image/webp";
    default: return "image/png";
  }
}
