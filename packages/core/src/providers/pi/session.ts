import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import type { ProviderCapabilities } from "../../types/provider.js";
import type { PermissionRequest, PermissionResponse } from "../../types/permissions.js";
import type {
  ReasoningEffort,
  SessionOptions,
  TurnOptions,
  UserInput,
  UserInputPart,
} from "../../types/session.js";
import { BaseSession } from "../../internal/base-session.js";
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
}

export function buildPiSpawnArgs(
  options: SessionOptions,
  spawnOptions: PiSpawnOptions,
): string[] {
  const args = ["--mode", "rpc"];
  if (spawnOptions.resume) args.push("--session", spawnOptions.resume);
  if (options.model) args.push("--model", options.model);
  if (options.reasoningEffort) args.push("--thinking", thinkingLevel(options.reasoningEffort));
  if (options.systemPrompt) args.push("--append-system-prompt", options.systemPrompt);
  args.push("-ne", "-e", spawnOptions.permissionExtensionPath);
  return args;
}

export class PiSession extends BaseSession {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #decoder = new PiJsonLineDecoder();
  readonly #translations: PiTranslationState = createPiTranslationState();
  readonly #pending = new Map<string, PendingCommand>();
  readonly #permissionModeValue: string;
  #nextId = 1;
  #stderr = "";
  #expectedExit = false;

  constructor(
    capabilities: ProviderCapabilities,
    options: SessionOptions,
    binary: string,
    spawnOptions: PiSpawnOptions,
  ) {
    super("pi", capabilities, options);
    this.#permissionModeValue = options.permissionMode
      ?? (options.onPermissionRequest ? "ask" : "accept-edits");
    const args = buildPiSpawnArgs(options, spawnOptions);
    this.#child = spawn(binary, args, {
      cwd: options.cwd ?? process.cwd(),
      env: {
        ...process.env,
        ...options.env,
        KLEIN_KIT_PI_PERMISSION_MODE: this.#permissionModeValue,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.#bindProcess();
  }

  async initialize(): Promise<void> {
    await this.#sendCommand({ type: "get_state" });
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

  override async setModel(model: string): Promise<void> {
    const selection = splitModel(model, this.#translations.currentProvider);
    const response = await this.#sendCommand({
      type: "set_model",
      provider: selection.provider,
      modelId: selection.modelId,
    });
    this.#translations.currentProvider = selection.provider;
    this.emit({ type: "model.changed", model, raw: response });
  }

  protected async sendNative(
    input: UserInput,
    options: TurnOptions,
    _turnId: string,
  ): Promise<void> {
    if (options.model) await this.setModel(options.model);
    if (options.reasoningEffort) {
      const response = await this.#sendCommand({
        type: "set_thinking_level",
        level: thinkingLevel(options.reasoningEffort),
      });
      this.emit({
        type: "mode.changed",
        mode: thinkingLevel(options.reasoningEffort),
        raw: response,
      });
    }
    const prompt = await normalizeInput(input);
    await this.#sendCommand({
      type: "prompt",
      message: prompt.message,
      ...(prompt.images.length > 0 ? { images: prompt.images } : {}),
    });
  }

  protected async respondNative(
    _request: PermissionRequest,
    response: PermissionResponse,
  ): Promise<void> {
    this.#write({
      type: "extension_ui_response",
      id: _request.id,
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
    this.#child.kill("SIGTERM");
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
        this.completeTurn({
          ...(translation.stopReason ? { stopReason: translation.stopReason } : {}),
          raw: translation.raw,
        });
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
    case "low": return "low";
    case "medium": return "medium";
    case "high": return "high";
    case "max": return "xhigh";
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
