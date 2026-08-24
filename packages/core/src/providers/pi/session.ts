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
  ReasoningEffort,
  SessionOptions,
  StopReason,
  TurnOptions,
  UserInput,
  UserInputPart,
} from "../../types/session.js";
import { BaseSession } from "../../internal/base-session.js";
import { mergeEnvironment } from "../../internal/platform.js";
import { spawnPipedAgentProcess, terminateProcessTree } from "../../internal/process.js";
import { ProtocolError } from "../../errors.js";
import { GATE_COMMAND } from "./permission-gate.js";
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

/** Pi's read-only tool set: everything that cannot mutate the workspace. */
const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"];

const IDLE_POLL_ATTEMPTS = 20;
const IDLE_POLL_INTERVAL_MS = 25;

export function buildPiSpawnArgs(
  options: SessionOptions,
  spawnOptions: PiSpawnOptions,
): string[] {
  const args = ["--mode", "rpc"];
  if (spawnOptions.resume) args.push("--session", spawnOptions.resume);
  if (options.model) args.push("--model", options.model);
  if (options.reasoningEffort) args.push("--thinking", thinkingLevel(options.reasoningEffort));
  if (options.systemPrompt) args.push("--append-system-prompt", options.systemPrompt);
  // Read-only withholds the mutating tools outright; the gate extension is the
  // backstop for the remaining modes. `-ne` keeps the user's own extensions out
  // so nothing else writes to the RPC stream.
  if (spawnOptions.permissionMode === "read-only") {
    args.push("--tools", READ_ONLY_TOOLS.join(","));
  }
  args.push("-ne", "-e", spawnOptions.permissionExtensionPath);
  return args;
}

export class PiSession extends BaseSession {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #decoder = new PiJsonLineDecoder();
  readonly #translations: PiTranslationState = createPiTranslationState();
  readonly #pending = new Map<string, PendingCommand>();
  #nextId = 1;
  #stderr = "";
  #expectedExit = false;

  constructor(
    capabilities: ProviderCapabilities,
    options: SessionOptions,
    binary: string,
    spawnOptions: Omit<PiSpawnOptions, "permissionMode">,
  ) {
    super("pi", capabilities, options);
    const args = buildPiSpawnArgs(options, {
      ...spawnOptions,
      permissionMode: this.permissionMode,
    });
    this.#child = spawnPipedAgentProcess(binary, args, {
      cwd: options.cwd ?? process.cwd(),
      env: mergeEnvironment([
        // Startup update/telemetry checks add latency and network I/O a library
        // driving Pi never wants; the user's own setting still wins.
        { PI_OFFLINE: "1" },
        process.env,
        options.env,
        { KLEIN_KIT_PI_PERMISSION_MODE: this.permissionMode },
      ]),
    });
    this.#bindProcess();
  }

  async initialize(): Promise<void> {
    await this.#sendCommand({ type: "get_state" });
    await this.#verifyPermissionGate();
    await this.#sendCommand({ type: "get_session_stats" });
    if (this.options.mcpServers && this.options.mcpServers.length > 0) {
      this.emit({
        type: "notice",
        level: "warning",
        message: "Pi has no native MCP support; mcpServers were not attached",
        raw: { mcpServers: this.options.mcpServers },
      });
    }
  }

  raw<T = unknown>(): T {
    return this.#handle() as T;
  }

  /** `model.changed` is emitted from the response, which carries the resolved model. */
  override async setModel(model: string): Promise<void> {
    const selection = splitModel(model, this.#translations.currentProvider);
    await this.#sendCommand({
      type: "set_model",
      provider: selection.provider,
      modelId: selection.modelId,
    });
  }

  override async listModels(): Promise<ModelInfo[]> {
    return parsePiModels(await this.#sendCommand({ type: "get_available_models" }));
  }

  protected async sendNative(
    input: UserInput,
    options: TurnOptions,
    _turnId: string,
  ): Promise<void> {
    if (options.model) await this.setModel(options.model);
    if (options.reasoningEffort) {
      // `set_thinking_level` answers with no payload, so the request is the
      // only source for the resulting mode.
      const level = thinkingLevel(options.reasoningEffort);
      const response = await this.#sendCommand({ type: "set_thinking_level", level });
      this.emit({ type: "mode.changed", mode: level, raw: response });
    }
    const prompt = await normalizeInput(input);
    await this.#sendCommand({
      type: "prompt",
      message: prompt.message,
      ...(prompt.images.length > 0 ? { images: prompt.images } : {}),
    });
  }

  protected async respondNative(
    request: PermissionRequest,
    response: PermissionResponse,
  ): Promise<void> {
    this.#write({
      type: "extension_ui_response",
      id: request.id,
      value: response.behavior === "allow" ? "Allow" : "Deny",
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
    if (this.#child.exitCode !== null || this.#child.signalCode !== null) return;
    this.#child.stdin.end();
    await terminateProcessTree(this.#child);
  }

  #handle(): PiRpcHandle {
    const session = this;
    return {
      process: this.#child,
      get stderr() {
        return session.#stderr;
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
      this.#stderr = `${this.#stderr}${chunk.toString("utf8")}`.slice(-16_384);
    });
    this.#child.on("error", (error) => {
      this.#rejectPending(error);
      this.handleBackendExit(error.message);
    });
    this.#child.on("exit", (code, signal) => {
      if (this.#expectedExit) return;
      const detail = code === 0
        ? undefined
        : `Pi exited unexpectedly (${signal ? `signal ${signal}` : `code ${code ?? "unknown"}`})${this.#stderr.trim() ? `: ${this.#stderr.trim()}` : ""}`;
      this.#rejectPending(new Error(detail ?? "Pi exited"));
      this.handleBackendExit(detail);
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
    this.#translate(record);
    if (record["type"] === "response") this.#settleResponse(record);
  }

  #translate(record: PiRecord): void {
    for (const translation of translatePiRecord(record, this.#translations)) {
      if (translation.kind === "event") {
        this.emit(translation.event);
      } else if (translation.kind === "complete") {
        void this.#completeWhenIdle(translation.stopReason, translation.raw);
      } else {
        this.emit({
          type: "session.error",
          error: { message: translation.message },
          raw: translation.raw,
        });
        this.failTurn(translation.message);
      }
    }
  }

  /**
   * Every mode but full-auto depends on the injected gate extension, and Pi
   * keeps extension load failures off the RPC stream entirely — so confirm the
   * gate is live rather than silently running each tool unapproved.
   */
  async #verifyPermissionGate(): Promise<void> {
    if (this.permissionMode === "full-auto") return;
    let commands: unknown;
    try {
      const response = await this.#sendCommand({ type: "get_commands" });
      commands = recordValue(response["data"])?.["commands"];
    } catch {
      // Fail closed: an unverifiable gate means tools could run unapproved.
      throw new ProtocolError(
        "pi",
        `Could not confirm the klein-kit permission gate loaded into Pi, so "${this.permissionMode}" cannot be enforced`,
      );
    }
    const loaded = Array.isArray(commands)
      && commands.some((command) => recordValue(command)?.["name"] === GATE_COMMAND);
    if (!loaded) {
      throw new ProtocolError(
        "pi",
        `Pi did not load the klein-kit permission gate, so "${this.permissionMode}" could not be enforced`,
      );
    }
  }

  /**
   * Pi's own comment on `agent_end`: "the run is considered idle later, after all
   * awaited listeners finish". Sending the next prompt before then is rejected
   * with "Agent is already processing", so settle against `get_state` first.
   * (0.80.4+ has an `agent_settled` event; the installed version may not.)
   */
  async #completeWhenIdle(stopReason: StopReason | undefined, raw: unknown): Promise<void> {
    for (let attempt = 0; attempt < IDLE_POLL_ATTEMPTS; attempt += 1) {
      let streaming: boolean;
      try {
        const response = await this.#sendCommand({ type: "get_state" });
        streaming = recordValue(response["data"])?.["isStreaming"] === true;
      } catch {
        break; // The process went away; completing beats hanging the turn.
      }
      if (!streaming) break;
      await new Promise((resolve) => setTimeout(resolve, IDLE_POLL_INTERVAL_MS));
    }
    this.completeTurn({ ...(stopReason ? { stopReason } : {}), raw });
  }

  #settleResponse(response: PiRecord): void {
    const id = typeof response["id"] === "string" ? response["id"] : undefined;
    if (!id) return;
    const pending = this.#pending.get(id);
    if (!pending) return;
    this.#pending.delete(id);
    if (response["success"] === false) {
      pending.reject(new Error(
        typeof response["error"] === "string" ? response["error"] : "Pi rejected an RPC command",
      ));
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
    case "xhigh":
    case "max":
    case "ultra":
      return "xhigh";
  }
}

interface PiImage {
  type: "image";
  data: string;
  mimeType: string;
}

async function normalizeInput(input: UserInput): Promise<{ message: string; images: PiImage[] }> {
  if (typeof input === "string") return { message: input, images: [] };
  const text: string[] = [];
  const images: PiImage[] = [];
  for (const part of input) await appendInputPart(part, text, images);
  return { message: text.join("\n"), images };
}

async function appendInputPart(
  part: UserInputPart,
  text: string[],
  images: PiImage[],
): Promise<void> {
  if (part.type === "text") {
    text.push(part.text);
    return;
  }
  if (part.type === "file") {
    text.push(`Use the file at ${part.path}`);
    return;
  }
  const data = await readFile(part.path);
  images.push({
    type: "image",
    data: data.toString("base64"),
    mimeType: imageMimeType(part.path),
  });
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
