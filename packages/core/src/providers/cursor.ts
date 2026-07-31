import { spawn } from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { access, constants } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { BaseSession } from "../internal/base-session.js";
import { CapabilityUnsupportedError, ProviderNotInstalledError } from "../errors.js";
import { probe, which } from "../internal/which.js";
import type { ProviderAdapter } from "../adapter.js";
import type { FileChange, ToolKind } from "../types/events.js";
import type { PermissionRequest, PermissionResponse } from "../types/permissions.js";
import type { ProviderCapabilities, ProviderStatus } from "../types/provider.js";
import type {
  SessionOptions,
  TurnOptions,
  Usage,
  UserInput,
  UserInputPart,
} from "../types/session.js";

/**
 * Cursor print mode is a one-way, one-process-per-turn protocol. In
 * particular, it cannot stop for an interactive permission callback and the
 * CLI does not report token usage or reasoning. The non-full-auto permission
 * presets are therefore best-effort emulations using Cursor's non-force/ask
 * behavior; project allow/deny files are deliberately not rewritten.
 */
export const cursorCapabilities: ProviderCapabilities = {
  plans: "none",
  todos: "none",
  permissionCallback: "none",
  permissionModes: "emulated",
  resume: "native",
  subagents: "none",
  reasoningControls: "none",
  usage: "none",
  reasoningStream: "none",
  interrupt: "native",
  mcp: "none",
  midSessionModelChange: "none",
};

type CursorSignal = "SIGTERM" | "SIGKILL";

export interface CursorRuntime {
  resolveBinary(override?: string): Promise<string | undefined>;
  probe(binary: string, args: string[]): Promise<string | undefined>;
  spawn(binary: string, args: string[], options: SpawnOptions): ChildProcess;
  signalProcessGroup(child: ChildProcess, signal: CursorSignal): void;
}

export interface CursorProcessHandle {
  readonly child: ChildProcess;
  readonly binary: string;
  readonly args: readonly string[];
  readonly turnId: string;
}

interface MutableCursorProcessHandle extends CursorProcessHandle {
  expectedExit: boolean;
  terminalReceived: boolean;
  stderr: string;
  readonly exited: Promise<void>;
  resolveExited(): void;
}

type NativeRecord = Record<string, unknown>;
type CursorEventEmitter = (event: CursorUnstampedEvent) => void;

type CursorUnstampedEvent =
  | { type: "session.started"; nativeSessionId?: string; model?: string; mode?: string; raw: unknown }
  | { type: "message.delta"; text: string; raw: unknown }
  | { type: "message.completed"; text: string; raw: unknown }
  | {
      type: "tool.started";
      tool: { id: string; name: string; kind: ToolKind; input: unknown; title?: string };
      raw: unknown;
    }
  | { type: "tool.output"; toolId: string; chunk: string; raw: unknown }
  | {
      type: "tool.completed";
      toolId: string;
      outcome: "success" | "error" | "canceled";
      result?: unknown;
      raw: unknown;
    }
  | { type: "file.changed"; changes: FileChange[]; raw: unknown }
  | { type: "usage.updated"; usage: Usage; raw: unknown }
  | { type: "notice"; level: "info" | "warning" | "error"; message: string; raw?: unknown }
  | { type: "unknown"; nativeType?: string; raw: unknown };

const defaultRuntime: CursorRuntime = {
  resolveBinary: resolveCursorBinary,
  probe,
  spawn(binary, args, options) {
    return spawn(binary, args, options);
  },
  signalProcessGroup(child, signal) {
    if (child.pid !== undefined && process.platform !== "win32") {
      try {
        process.kill(-child.pid, signal);
        return;
      } catch {
        // The process may not have become a group leader; fall back to the
        // ordinary ChildProcess signal below.
      }
    }
    try {
      child.kill(signal);
    } catch {
      // Exiting between the liveness check and kill is harmless.
    }
  },
};

export function createCursorAdapter(runtime: CursorRuntime = defaultRuntime): ProviderAdapter {
  return {
    id: "cursor",
    capabilities: cursorCapabilities,
    async detect() {
      const path = await runtime.resolveBinary();
      if (!path) return { provider: "cursor", installed: false };

      const version = await runtime.probe(path, ["--version"]);
      const status: ProviderStatus = { provider: "cursor", installed: true, path };
      if (version) status.version = version.replace(/^(?:cursor-agent|agent)\s*/i, "");

      // Cursor documents `status --format json` as an auth-only, side-effect
      // free command. Its JSON fields are not documented, so only recognized
      // shapes are folded; an unfamiliar response intentionally leaves auth
      // undefined instead of guessing.
      const authOutput = await runtime.probe(path, ["status", "--format", "json"]);
      if (authOutput) applyAuthenticationStatus(status, authOutput);
      return status;
    },
    async createSession(options) {
      const path = await runtime.resolveBinary(options.binaryPath);
      if (!path) {
        throw new ProviderNotInstalledError(
          "cursor",
          "install Cursor CLI (`agent`) or set SessionOptions.binaryPath",
        );
      }
      return new CursorSession(path, options, runtime);
    },
  };
}

/** Staff-documented guard against Cursor's partial-output duplication trap. */
export function isCursorAssistantDelta(event: Readonly<NativeRecord>): boolean {
  return typeof event["timestamp_ms"] === "number" && !("model_call_id" in event);
}

/** Exported for fixture tests and protocol debugging; normal users use the adapter. */
export class CursorSession extends BaseSession {
  readonly #binary: string;
  readonly #runtime: CursorRuntime;
  #current: MutableCursorProcessHandle | undefined;
  #configurationNoticesEmitted = false;

  constructor(
    binary: string,
    options: SessionOptions & { resume?: string },
    runtime: CursorRuntime = defaultRuntime,
  ) {
    super("cursor", cursorCapabilities, options);
    this.#binary = binary;
    this.#runtime = runtime;
    if (options.resume) this.nativeSessionId = options.resume;
  }

  raw<T = CursorProcessHandle | undefined>(): T {
    return this.#current as unknown as T;
  }

  protected async sendNative(
    input: UserInput,
    turnOptions: TurnOptions,
    turnId: string,
  ): Promise<void> {
    const promptText = renderUserInput(input);
    if (promptText.trimStart().startsWith("&")) {
      throw new Error(
        "Cursor treats a leading '&' as a Cloud Agent handoff; klein-kit refuses to submit it implicitly",
      );
    }

    this.#emitConfigurationNotices(turnId, turnOptions);
    const cwd = this.options.cwd ?? process.cwd();
    const args = buildCursorArgs({
      cwd,
      prompt: promptText,
      permissionMode: this.permissionMode,
      ...(turnOptions.model ?? this.options.model
        ? { model: turnOptions.model ?? this.options.model }
        : {}),
      ...(this.nativeSessionId ? { resume: this.nativeSessionId } : {}),
    });
    const child = this.#runtime.spawn(this.#binary, args, {
      cwd,
      env: { ...process.env, ...this.options.env },
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const run = createProcessHandle(child, this.#binary, args, turnId);
    this.#current = run;

    let stdoutBuffer = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string | Buffer) => {
      stdoutBuffer += chunk.toString();
      const lines = stdoutBuffer.split("\n");
      stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) this.#consumeLine(line, run);
    });

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string | Buffer) => {
      const text = chunk.toString();
      run.stderr += text;
      this.emit({
        type: "notice",
        level: "warning",
        message: text.trim() || "Cursor wrote an empty stderr chunk",
        raw: text,
        turnId,
      });
    });

    child.once("error", (error) => {
      if (run.expectedExit || run.terminalReceived) return;
      run.expectedExit = true;
      this.handleBackendExit(`Cursor failed to start: ${error.message}`);
    });

    child.once("close", (code, signal) => {
      if (stdoutBuffer.trim()) this.#consumeLine(stdoutBuffer, run);
      run.resolveExited();
      if (this.#current === run) this.#current = undefined;
      if (run.expectedExit || run.terminalReceived || this.closed) return;

      const detail = run.stderr.trim();
      const exit = signal ? `signal ${signal}` : `code ${String(code)}`;
      this.handleBackendExit(
        `Cursor exited with ${exit} before a terminal result${detail ? `: ${detail}` : ""}`,
      );
    });
  }

  protected async respondNative(
    _request: PermissionRequest,
    _response: PermissionResponse,
  ): Promise<void> {
    throw new CapabilityUnsupportedError("cursor", "permissionCallback in print mode");
  }

  protected async interruptNative(): Promise<void> {
    const run = this.#current;
    if (!run || run.terminalReceived) return;
    run.expectedExit = true;
    this.#runtime.signalProcessGroup(run.child, "SIGTERM");
    this.completeTurn({ stopReason: "interrupted", raw: { signal: "SIGTERM" } });
    await this.#waitForExitOrKill(run);
  }

  protected async closeNative(): Promise<void> {
    const run = this.#current;
    if (!run) return;
    run.expectedExit = true;
    if (!run.terminalReceived) {
      this.completeTurn({ stopReason: "interrupted", raw: { signal: "SIGTERM", closed: true } });
    }
    this.#runtime.signalProcessGroup(run.child, "SIGTERM");
    await this.#waitForExitOrKill(run);
  }

  async #waitForExitOrKill(run: MutableCursorProcessHandle): Promise<void> {
    const exited = await Promise.race([
      run.exited.then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 1_000)),
    ]);
    if (exited) return;
    this.#runtime.signalProcessGroup(run.child, "SIGKILL");
    await Promise.race([
      run.exited,
      new Promise<void>((resolve) => setTimeout(resolve, 250)),
    ]);
  }

  #consumeLine(line: string, run: MutableCursorProcessHandle): void {
    if (!line.trim()) return;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      this.emit({
        type: "notice",
        level: "warning",
        message: "Cursor emitted malformed stream-json; preserved as an unknown event",
        raw: line,
        turnId: run.turnId,
      });
      this.emit({ type: "unknown", raw: line, turnId: run.turnId });
      return;
    }

    if (!isRecord(raw)) {
      this.emit({ type: "unknown", raw, turnId: run.turnId });
      return;
    }

    translateCursorEvent(raw, (event) => this.emit({ ...event, turnId: run.turnId }), {
      cwd: this.options.cwd ?? process.cwd(),
      onResult: (result) => {
        run.terminalReceived = true;
        this.completeTurn({
          stopReason: result["is_error"] === true ? "error" : "completed",
          raw: result,
        });
      },
    });
  }

  #emitConfigurationNotices(turnId: string, turnOptions: TurnOptions): void {
    if (turnOptions.reasoningEffort) {
      this.emit({
        type: "notice",
        level: "warning",
        message: "Cursor print mode does not support reasoning-effort controls; ignoring the turn override",
        turnId,
      });
    }
    if (turnOptions.providerOptions !== undefined) {
      this.emit({
        type: "notice",
        level: "warning",
        message: "Cursor providerOptions are not defined for the unstable print protocol; ignoring them",
        turnId,
      });
    }
    if (this.#configurationNoticesEmitted) return;
    this.#configurationNoticesEmitted = true;

    const notices: string[] = [];
    if (this.permissionMode === "read-only") {
      notices.push(
        "Cursor print mode has no enforceable read-only flag; --mode ask is a behavioral approximation, not a security boundary",
      );
    } else if (this.permissionMode === "ask") {
      notices.push(
        "Cursor print mode cannot request interactive approvals; running without --force so changes remain suggestions",
      );
    } else if (this.permissionMode === "accept-edits") {
      notices.push(
        "Cursor cannot auto-accept edits while separately gating shell commands; running without --force",
      );
    }
    if (this.options.onPermissionRequest) {
      notices.push("Cursor print mode cannot invoke onPermissionRequest callbacks");
    }
    if (this.options.systemPrompt) {
      notices.push("Cursor CLI has no documented system-prompt flag; ignoring systemPrompt");
    }
    if (this.options.mcpServers?.length) {
      notices.push("Cursor print mode cannot attach per-session MCP servers; ignoring mcpServers");
    }
    if (this.options.reasoningEffort) {
      notices.push("Cursor CLI has no reasoning-effort flag; ignoring reasoningEffort");
    }
    if (this.options.providerOptions !== undefined) {
      notices.push("Cursor providerOptions are not defined for the unstable print protocol; ignoring them");
    }
    for (const message of notices) {
      this.emit({ type: "notice", level: "warning", message, turnId });
    }
  }
}

export function buildCursorArgs(options: {
  cwd: string;
  prompt: string;
  permissionMode: "read-only" | "ask" | "accept-edits" | "full-auto";
  model?: string;
  resume?: string;
}): string[] {
  const args = ["-p", "--output-format", "stream-json", "--workspace", options.cwd, "--trust"];
  if (options.permissionMode === "full-auto") {
    args.push("--force", "--approve-mcps");
  } else if (options.permissionMode === "read-only") {
    args.push("--mode", "ask");
  }
  if (options.model) args.push("--model", options.model);
  if (options.resume) args.push("--resume", options.resume);
  args.push(options.prompt);
  return args;
}

export function translateCursorEvent(
  raw: NativeRecord,
  emit: CursorEventEmitter,
  context: { cwd: string; onResult(result: NativeRecord): void },
): void {
  const type = stringField(raw, "type");
  switch (type) {
    case "system": {
      if (raw["subtype"] !== "init") {
        emit({ type: "unknown", nativeType: nativeType(raw), raw });
        return;
      }
      const sessionId = stringField(raw, "session_id");
      const model = stringField(raw, "model");
      const mode = stringField(raw, "permissionMode");
      emit({
        type: "session.started",
        ...(sessionId ? { nativeSessionId: sessionId } : {}),
        ...(model ? { model } : {}),
        ...(mode ? { mode } : {}),
        raw,
      });
      const nativeCwd = stringField(raw, "cwd");
      if (nativeCwd && nativeCwd !== context.cwd) {
        emit({
          type: "notice",
          level: "warning",
          message: `Cursor initialized in ${nativeCwd}, not requested workspace ${context.cwd}`,
          raw,
        });
      }
      return;
    }
    case "assistant": {
      const text = assistantText(raw);
      if (text === undefined) {
        emit({ type: "unknown", nativeType: "assistant", raw });
        return;
      }
      if (isCursorAssistantDelta(raw)) {
        emit({ type: "message.delta", text, raw });
      } else if ("timestamp_ms" in raw && "model_call_id" in raw) {
        // Preserve the documented duplicate pre-tool flush without appending it.
        emit({ type: "unknown", nativeType: "assistant.buffered_flush", raw });
      } else {
        emit({ type: "message.completed", text, raw });
      }
      return;
    }
    case "tool_call":
      translateToolCall(raw, emit);
      return;
    case "usage": {
      const usage = extractUsage(raw["usage"] ?? raw);
      if (Object.keys(usage).length === 0) {
        emit({ type: "unknown", nativeType: "usage", raw });
      } else {
        emit({ type: "usage.updated", usage, raw });
      }
      return;
    }
    case "result": {
      const text = stringField(raw, "result");
      if (text !== undefined) emit({ type: "message.completed", text, raw });
      const usage = extractUsage(raw["usage"]);
      if (Object.keys(usage).length > 0) emit({ type: "usage.updated", usage, raw });
      if (raw["is_error"] === true) {
        emit({
          type: "notice",
          level: "error",
          message: text ?? "Cursor returned an error result",
          raw,
        });
      }
      context.onResult(raw);
      return;
    }
    default:
      emit({
        type: "unknown",
        ...(type ? { nativeType: nativeType(raw) } : {}),
        raw,
      });
  }
}

function translateToolCall(raw: NativeRecord, emit: CursorEventEmitter): void {
  const toolCall = recordField(raw, "tool_call");
  const variant = toolCall ? Object.keys(toolCall)[0] : undefined;
  const payload = variant && toolCall ? toolCall[variant] : undefined;
  if (!variant || !isRecord(payload)) {
    emit({ type: "unknown", nativeType: nativeType(raw), raw });
    return;
  }

  const callId = stringField(raw, "call_id") ?? stringField(payload, "toolCallId") ?? `cursor-${Date.now()}`;
  const subtype = stringField(raw, "subtype");
  const args = payload["args"] ?? payload;
  const kind = classifyCursorTool(variant);
  if (subtype === "started") {
    emit({
      type: "tool.started",
      tool: { id: callId, name: variant, kind, input: args },
      raw,
    });
    return;
  }
  if (subtype !== "completed") {
    emit({ type: "unknown", nativeType: `tool_call.${subtype ?? "unknown"}`, raw });
    return;
  }

  const result = payload["result"];
  const output = toolOutput(result);
  if (output !== undefined) emit({ type: "tool.output", toolId: callId, chunk: output, raw });
  emit({
    type: "tool.completed",
    toolId: callId,
    outcome: toolOutcome(result),
    ...(result !== undefined ? { result } : {}),
    raw,
  });

  if (kind === "file_edit") {
    const change = extractFileChange(variant, payload);
    if (change) emit({ type: "file.changed", changes: [change], raw });
  }
}

function classifyCursorTool(variant: string): ToolKind {
  const name = variant.toLowerCase();
  if (name === "shelltoolcall" || name === "bashtoolcall") return "shell";
  if (name === "readtoolcall" || name === "lstoolcall") return "file_read";
  if (name === "writetoolcall" || name === "edittoolcall" || name === "deletetoolcall") {
    return "file_edit";
  }
  if (name === "greptoolcall" || name === "globtoolcall") return "search";
  if (name.includes("web")) return "web";
  if (name.includes("mcp")) return "mcp";
  if (name.includes("task")) return "task";
  return "other";
}

function extractFileChange(variant: string, payload: NativeRecord): FileChange | undefined {
  const args = isRecord(payload["args"]) ? payload["args"] : undefined;
  const result = isRecord(payload["result"]) ? payload["result"] : undefined;
  const success = result && isRecord(result["success"]) ? result["success"] : undefined;
  const path =
    stringField(success, "path") ??
    stringField(args, "path") ??
    stringField(args, "filePath") ??
    stringField(payload, "path");
  if (!path) return undefined;

  const lower = variant.toLowerCase();
  const kind: FileChange["kind"] =
    lower === "deletetoolcall"
      ? "delete"
      : success?.["isNewFile"] === true || args?.["isNewFile"] === true
        ? "create"
        : "modify";
  const diff = findDiff(success) ?? findDiff(result) ?? findDiff(args) ?? findDiff(payload);
  return { path, kind, ...(diff ? { diff } : {}) };
}

function findDiff(value: NativeRecord | undefined): string | undefined {
  if (!value) return undefined;
  return (
    stringField(value, "diff") ??
    stringField(value, "unifiedDiff") ??
    stringField(value, "patch")
  );
}

function toolOutcome(result: unknown): "success" | "error" | "canceled" {
  if (!isRecord(result)) return "success";
  if ("success" in result) return "success";
  if ("canceled" in result || "cancelled" in result) return "canceled";
  if ("error" in result || "failure" in result || result["is_error"] === true) return "error";
  return "success";
}

function toolOutput(result: unknown): string | undefined {
  if (result === undefined) return undefined;
  if (typeof result === "string") return result;
  if (isRecord(result)) {
    const success = isRecord(result["success"]) ? result["success"] : undefined;
    const source = success ?? result;
    const direct =
      stringField(source, "content") ??
      stringField(source, "output") ??
      stringField(source, "stdout") ??
      stringField(source, "message");
    if (direct !== undefined) return direct;
  }
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
}

function assistantText(raw: NativeRecord): string | undefined {
  const message = recordField(raw, "message");
  if (!message) return undefined;
  if (typeof message["content"] === "string") return message["content"];
  if (!Array.isArray(message["content"])) return undefined;
  const parts: string[] = [];
  for (const part of message["content"]) {
    if (!isRecord(part) || part["type"] !== "text" || typeof part["text"] !== "string") continue;
    parts.push(part["text"]);
  }
  return parts.length > 0 ? parts.join("") : undefined;
}

function extractUsage(value: unknown): Usage {
  if (!isRecord(value)) return {};
  const usage: Usage = {};
  assignNumber(usage, "inputTokens", numberField(value, "inputTokens") ?? numberField(value, "input_tokens"));
  assignNumber(usage, "outputTokens", numberField(value, "outputTokens") ?? numberField(value, "output_tokens"));
  assignNumber(
    usage,
    "cachedInputTokens",
    numberField(value, "cachedInputTokens") ?? numberField(value, "cached_input_tokens"),
  );
  assignNumber(
    usage,
    "reasoningTokens",
    numberField(value, "reasoningTokens") ?? numberField(value, "reasoning_tokens"),
  );
  assignNumber(usage, "contextUsed", numberField(value, "contextUsed") ?? numberField(value, "context_used"));
  assignNumber(
    usage,
    "contextWindow",
    numberField(value, "contextWindow") ?? numberField(value, "context_window"),
  );
  assignNumber(usage, "costUSD", numberField(value, "costUSD") ?? numberField(value, "cost_usd"));
  return usage;
}

function assignNumber<K extends keyof Usage>(target: Usage, key: K, value: number | undefined): void {
  if (value !== undefined) target[key] = value;
}

function renderUserInput(input: UserInput): string {
  if (typeof input === "string") return input;
  return input.map(renderUserInputPart).join("\n");
}

function renderUserInputPart(part: UserInputPart): string {
  if (part.type === "text") return part.text;
  // The CLI has no documented attachment flag in print mode. Keeping the
  // path explicit lets Cursor read it through its normal workspace tools.
  return part.type === "file" ? `Read the file at: ${part.path}` : `Inspect the image at: ${part.path}`;
}

function createProcessHandle(
  child: ChildProcess,
  binary: string,
  args: string[],
  turnId: string,
): MutableCursorProcessHandle {
  let resolveExited = (): void => undefined;
  const exited = new Promise<void>((resolve) => {
    resolveExited = resolve;
  });
  return {
    child,
    binary,
    args,
    turnId,
    expectedExit: false,
    terminalReceived: false,
    stderr: "",
    exited,
    resolveExited,
  };
}

async function resolveCursorBinary(override?: string): Promise<string | undefined> {
  // An explicit SessionOptions.binaryPath is an instruction, not another
  // probe hint: never silently fall back to a different installation.
  if (override !== undefined) return resolveExecutable(override);

  const candidates = [
    process.env["CURSOR_AGENT_BIN"],
    process.env["CURSOR_AGENT_EXECUTABLE"],
    "agent",
    "cursor-agent",
    join(homedir(), ".local", "bin", "agent"),
    join(homedir(), ".local", "bin", "cursor-agent"),
  ].filter((candidate): candidate is string => Boolean(candidate));

  for (const candidate of new Set(candidates)) {
    const resolved = await resolveExecutable(candidate);
    if (resolved) return resolved;
  }
  return undefined;
}

async function resolveExecutable(candidate: string): Promise<string | undefined> {
  if (isAbsolute(candidate) || candidate.includes("/")) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      return undefined;
    }
  }
  return which(candidate);
}

function applyAuthenticationStatus(status: ProviderStatus, output: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return;
  }
  if (!isRecord(parsed)) return;
  const authenticated =
    booleanField(parsed, "authenticated") ??
    booleanField(parsed, "loggedIn") ??
    booleanField(parsed, "logged_in") ??
    authFromStatusString(stringField(parsed, "status"));
  if (authenticated !== undefined) status.authenticated = authenticated;
  const authMethod =
    stringField(parsed, "authMethod") ??
    stringField(parsed, "auth_method") ??
    stringField(parsed, "apiKeySource");
  if (authMethod) status.authMethod = authMethod;
  if (authenticated === false) status.notes = ["Run `agent login` to authenticate Cursor CLI."];
}

function authFromStatusString(value: string | undefined): boolean | undefined {
  if (!value) return undefined;
  const normalized = value.toLowerCase();
  if (["authenticated", "logged_in", "logged-in", "ok"].includes(normalized)) return true;
  if (["unauthenticated", "logged_out", "logged-out"].includes(normalized)) return false;
  return undefined;
}

function nativeType(raw: NativeRecord): string {
  const type = stringField(raw, "type") ?? "unknown";
  const subtype = stringField(raw, "subtype");
  return subtype ? `${type}.${subtype}` : type;
}

function isRecord(value: unknown): value is NativeRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function recordField(record: NativeRecord | undefined, key: string): NativeRecord | undefined {
  const value = record?.[key];
  return isRecord(value) ? value : undefined;
}

function stringField(record: NativeRecord | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" ? value : undefined;
}

function numberField(record: NativeRecord, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanField(record: NativeRecord, key: string): boolean | undefined {
  const value = record[key];
  return typeof value === "boolean" ? value : undefined;
}
