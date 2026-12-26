import type { ChildProcess, SpawnOptions } from "node:child_process";
import type { ProviderAdapter } from "../adapter.js";
import { CapabilityUnsupportedError, ProviderNotInstalledError, ProtocolError } from "../errors.js";
import { BaseSession } from "../internal/base-session.js";
import { LineSplitter, TailBuffer } from "../internal/line-splitter.js";
import { additionalDirectories } from "../internal/directories.js";
import { cursorBinaryFallbacks, mergeEnvironment } from "../internal/platform.js";
import { spawnAgentProcess, terminateProcessTree } from "../internal/process.js";
import { probe, resolveExecutable, whichFirst } from "../internal/which.js";
import type { PermissionMode, PermissionRequest, PermissionResponse } from "../types/permissions.js";
import type { ModelInfo, ProviderCapabilities, ProviderStatus } from "../types/provider.js";
import type { SessionOptions, TurnOptions, UserInput, UserInputPart } from "../types/session.js";
import { createCursorTurnText, isRecord, translateCursorEvent, type CursorRecord } from "./cursor/protocol.js";

/**
 * Cursor print mode is a one-way, one-process-per-turn protocol: it cannot
 * stop for an approval callback. It streams thinking and reports token usage
 * on the terminal `result`, but offers no reasoning-effort control. Everything klein-kit layers on top of that — interrupting a turn,
 * changing model or permission mode between turns — is reconstructed from the
 * process lifecycle, hence "emulated". The non-full-auto permission presets
 * are behavioral approximations built from Cursor's non-force/ask behavior;
 * project allow/deny files are deliberately never rewritten.
 */
export const cursorCapabilities: ProviderCapabilities = {
  fileInput: "emulated",
  imageInput: "emulated",
  modelDiscovery: "native",
  checklist: "none",
  permissionCallback: "none",
  permissionModes: "emulated",
  resume: "native",
  subagents: "none",
  reasoningControls: "none",
  usage: "native",
  reasoningStream: "native",
  interrupt: "emulated",
  mcp: "none",
  midSessionModelChange: "emulated",
  // Stops the running turn and sends the steered prompt next.
  steering: "emulated",
};

/** Cap on retained stderr: a failure quotes it, a finished run shows it once. */
const STDERR_LIMIT = 8_192;

export interface CursorRuntime {
  resolveBinary(override?: string): Promise<string | undefined>;
  probe(binary: string, args: string[]): Promise<string | undefined>;
  spawn(binary: string, args: string[], options: SpawnOptions): ChildProcess;
  terminateProcessTree(child: ChildProcess): Promise<void>;
}

/** Per-turn options Cursor understands. Anything else is reported and ignored. */
export interface CursorProviderOptions {
  /**
   * Pass `--stream-partial-output` to get character-level `message.delta`
   * events. Enabled by default for low TTFT; pass `false` to opt out and wait
   * for whole-message flushes.
   */
  streamPartialOutput?: boolean;
}

const CURSOR_PROVIDER_OPTION_KEYS = new Set<string>(["streamPartialOutput"]);

export interface CursorProcessHandle {
  readonly child: ChildProcess;
  readonly binary: string;
  readonly args: readonly string[];
  readonly turnId: string;
}

/** One `agent -p` process: a Cursor turn is exactly one of these. */
class CursorRun implements CursorProcessHandle {
  readonly exited: Promise<void>;
  readonly markExited: () => void;
  /** Set once we ourselves ended the process, so its exit is not a failure. */
  expectedExit = false;
  /** Set once the terminal `result` arrived, so a clean exit is not a failure. */
  terminalReceived = false;
  #stderr = new TailBuffer(STDERR_LIMIT);
  /** What the turn's assistant records have said, so `result` doesn't say it twice. */
  readonly text = createCursorTurnText();

  constructor(
    readonly child: ChildProcess,
    readonly binary: string,
    readonly args: readonly string[],
    readonly turnId: string,
  ) {
    let markExited = (): void => undefined;
    this.exited = new Promise<void>((resolve) => {
      markExited = resolve;
    });
    this.markExited = markExited;
  }

  get stderr(): string {
    return this.#stderr.toString();
  }

  set stderr(value: string) {
    this.#stderr.clear();
    if (value) this.#stderr.append(value);
  }

  appendStderr(text: string): void {
    this.#stderr.append(text);
  }
}

const defaultRuntime: CursorRuntime = {
  resolveBinary: resolveCursorBinary,
  probe,
  spawn(binary, args, options) {
    return spawnAgentProcess(binary, args, options);
  },
  async terminateProcessTree(child) {
    await terminateProcessTree(child);
  },
};

export function createCursorAdapter(runtime: CursorRuntime = defaultRuntime): ProviderAdapter {
  return {
    id: "cursor",
    capabilities: cursorCapabilities,
    async detect() {
      const path = await runtime.resolveBinary();
      if (!path) return { provider: "cursor", installed: false };

      const status: ProviderStatus = { provider: "cursor", installed: true, path };
      // Run version and auth probes concurrently — they are independent CLIs.
      const [version, authOutput] = await Promise.all([
        runtime.probe(path, ["--version"]),
        // `status --format json` is documented as auth-only and side-effect free.
        // Its fields are not documented, so only recognized shapes are folded; an
        // unfamiliar response leaves `authenticated` undefined instead of guessing.
        runtime.probe(path, ["status", "--format", "json"]),
      ]);
      if (version) {
        status.version =
          version.match(/\d+(?:\.\d+)+/)?.[0] ??
          version.replace(/^(?:cursor-)?agent\s*/i, "").trim();
      }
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

/** Exported for fixture tests and protocol debugging; normal users use the adapter. */
export class CursorSession extends BaseSession {
  readonly #binary: string;
  readonly #runtime: CursorRuntime;
  readonly #cwd: string;
  readonly #providerOptions: CursorProviderOptions;
  /** Every process still alive, so close() cannot leak one that outlived its turn. */
  readonly #runs = new Set<CursorRun>();
  #model: string | undefined;
  #run: CursorRun | undefined;
  #noticedSession = false;

  constructor(
    binary: string,
    options: SessionOptions & { resume?: string },
    runtime: CursorRuntime = defaultRuntime,
  ) {
    super("cursor", cursorCapabilities, options);
    this.#binary = binary;
    this.#runtime = runtime;
    this.#cwd = options.cwd ?? process.cwd();
    this.#providerOptions = parseProviderOptions(options.providerOptions);
    this.#model = options.model;
    if (options.resume) this.nativeSessionId = options.resume;
  }

  raw<T = CursorProcessHandle | undefined>(): T {
    return this.#run as unknown as T;
  }

  /** Applies to the next turn: each turn spawns its own `agent -p` process. */
  override async setModel(model: string): Promise<void> {
    this.#model = model;
    this.emit({ type: "model.changed", model });
  }

  override async listModels(): Promise<ModelInfo[]> {
    const output = await this.#runtime.probe(this.#binary, ["models"]);
    if (output === undefined) {
      throw new ProtocolError("cursor", "Cursor failed to list models for this account");
    }
    return parseCursorModels(output);
  }

  /** Applies to the next turn, with the same caveats as the preset it maps to. */
  override async setPermissionMode(mode: PermissionMode): Promise<void> {
    this.permissionMode = mode;
    this.emit({ type: "mode.changed", mode });
  }

  protected async sendNative(
    input: UserInput,
    turnOptions: TurnOptions,
    turnId: string,
  ): Promise<void> {
    const prompt = renderUserInput(input);
    if (prompt.trimStart().startsWith("&")) {
      throw new Error(
        "Cursor treats a leading '&' as a Cloud Agent handoff; klein-kit refuses to submit it implicitly",
      );
    }

    this.#emitNotices(turnId, turnOptions);

    const model = turnOptions.model ?? this.#model;
    const args = buildCursorArgs({
      cwd: this.#cwd,
      prompt,
      permissionMode: this.permissionMode,
      ...(model ? { model } : {}),
      ...(this.nativeSessionId ? { resume: this.nativeSessionId } : {}),
      ...(this.#providerOptions.streamPartialOutput === false ? { streamPartialOutput: false } : {}),
    });
    const child = this.#runtime.spawn(this.#binary, args, {
      cwd: this.#cwd,
      env: mergeEnvironment([process.env, this.options.env]),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const run = new CursorRun(child, this.#binary, args, turnId);
    this.#runs.add(run);
    this.#run = run;
    this.#attach(run);
  }

  protected async respondNative(
    _request: PermissionRequest,
    _response: PermissionResponse,
  ): Promise<void> {
    throw new CapabilityUnsupportedError("cursor", "permissionCallback in print mode");
  }

  protected async interruptNative(): Promise<void> {
    const run = this.#run;
    if (!run || run.terminalReceived) return;
    this.completeTurn({ stopReason: "interrupted", raw: { signal: "SIGTERM" } });
    await this.#terminate(run);
  }

  protected async closeNative(): Promise<void> {
    const run = this.#run;
    if (run && !run.terminalReceived) {
      this.completeTurn({ stopReason: "interrupted", raw: { signal: "SIGTERM", closed: true } });
    }
    await Promise.all([...this.#runs].map((live) => this.#terminate(live)));
  }

  #attach(run: CursorRun): void {
    const { child } = run;
    const splitter = new LineSplitter();
    const onLine = (line: string): void => {
      this.#consumeLine(stripCarriageReturn(line), run);
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string | Buffer) => {
      splitter.push(typeof chunk === "string" ? chunk : chunk.toString(), onLine);
    });

    // Kept, not shown as it comes: a failed run quotes it in its error, and
    // one that finishes shows it once, as a single warning, when it closes.
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string | Buffer) => run.appendStderr(typeof chunk === "string" ? chunk : chunk.toString()));

    child.once("error", (error) => {
      this.#handleExit(run, `Cursor failed to start: ${error.message}`);
    });

    child.once("close", (code, signal) => {
      splitter.flush(onLine);
      run.markExited();
      this.#forget(run);
      // Only now: stderr is a separate pipe, so some can land after the result.
      if (run.terminalReceived || run.expectedExit) this.#showStderr(run);
      const exit = signal ? `signal ${signal}` : `code ${String(code)}`;
      this.#handleExit(run, `Cursor exited with ${exit} before a terminal result`);
    });
  }

  /**
   * One process per turn means a dead process is a failed turn, not a dead
   * session: the next prompt spawns a fresh process and resumes the same chat.
   */
  #handleExit(run: CursorRun, reason: string): void {
    if (run.expectedExit || run.terminalReceived || this.closed) return;
    run.expectedExit = true;
    const message = this.#withStderr(run, reason);
    // Only the turn reports the failure; with no turn to fail, the session does.
    if (this.turnActive) this.failTurn(message);
    else this.emit({ type: "session.error", error: { message }, turnId: run.turnId });
  }

  /** Quote what stderr has so far in a failure; it is shown only this once. */
  #withStderr(run: CursorRun, message: string): string {
    const detail = run.stderr.trim();
    run.stderr = "";
    return detail ? `${message}: ${detail}` : message;
  }

  #showStderr(run: CursorRun): void {
    const message = run.stderr.trim();
    if (!message || this.closed) return;
    this.emit({ type: "notice", level: "warning", message, raw: run.stderr, turnId: run.turnId });
    run.stderr = "";
  }

  #forget(run: CursorRun): void {
    this.#runs.delete(run);
    if (this.#run === run) this.#run = undefined;
  }

  /** Terminate the whole process tree and forget the run. */
  async #terminate(run: CursorRun): Promise<void> {
    this.#forget(run);
    run.expectedExit = true;
    await this.#runtime.terminateProcessTree(run.child);
  }

  #consumeLine(line: string, run: CursorRun): void {
    if (!line.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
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
    if (!isRecord(parsed)) {
      this.emit({ type: "unknown", raw: parsed, turnId: run.turnId });
      return;
    }

    translateCursorEvent(
      parsed,
      (event) => {
        this.emit({ ...event, turnId: run.turnId });
      },
      {
        cwd: this.#cwd,
        text: run.text,
        onResult: (result: CursorRecord) => {
          run.terminalReceived = true;
          // An error result is a failed turn, like any other provider's: it
          // carries Retry, and the error shows once, as the turn's, with
          // whatever stderr said quoted in it.
          if (result["is_error"] === true) {
            const text = typeof result["result"] === "string" ? result["result"].trim() : "";
            this.failTurn(
              this.#withStderr(run, text || "Cursor returned an error result"),
              typeof result["subtype"] === "string" ? result["subtype"] : undefined,
            );
            return;
          }
          this.completeTurn({ stopReason: "completed", raw: result });
        },
      },
    );
  }

  /**
   * Say once per session what Cursor cannot honor. What each permission mode
   * really does in print mode is no news on every new chat: Klein says it in
   * its mode picker, and `buildCursorArgs` documents it.
   */
  #emitNotices(turnId: string, turnOptions: TurnOptions): void {
    const notices: string[] = [];
    if (turnOptions.reasoningEffort) notices.push(NO_REASONING_CONTROL);
    notices.push(...unsupportedProviderOptions(turnOptions.providerOptions, "TurnOptions"));

    if (!this.#noticedSession) {
      this.#noticedSession = true;
      if (this.options.onPermissionRequest) {
        notices.push("Cursor print mode cannot invoke onPermissionRequest callbacks");
      }
      if (this.options.systemPrompt) {
        notices.push("Cursor CLI has no documented system-prompt flag; ignoring systemPrompt");
      }
      if (additionalDirectories(this.options).length > 0) {
        notices.push("Cursor CLI works in one workspace folder; ignoring additionalDirectories");
      }
      if (this.options.mcpServers?.length) {
        notices.push("Cursor print mode cannot attach per-session MCP servers; ignoring mcpServers");
      }
      if (this.options.reasoningEffort) notices.push(NO_REASONING_CONTROL);
      notices.push(...unsupportedProviderOptions(this.options.providerOptions, "SessionOptions"));
    }

    for (const message of notices) {
      this.emit({ type: "notice", level: "warning", message, turnId });
    }
  }
}

const ANSI_SEQUENCE = /\x1B\[[0-?]*[ -/]*[@-~]/g;

export function parseCursorModels(output: string): ModelInfo[] {
  const lines = output
    .replace(ANSI_SEQUENCE, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) {
    throw new ProtocolError("cursor", "Cursor model output was empty");
  }
  if (lines.some((line) => line === "No models available for this account.")) return [];

  const models: ModelInfo[] = [];
  for (const line of lines) {
    if (line === "Loading models…" || line === "Available models") {
      continue;
    }
    if (line.startsWith("Tip: use ")) break;
    const flagsMatch = line.match(/\s+\(((?:current|default)(?:,\s*(?:current|default))*)\)$/);
    const withoutFlags = flagsMatch ? line.slice(0, flagsMatch.index).trimEnd() : line;
    const separator = withoutFlags.indexOf(" - ");
    const id = (separator === -1 ? withoutFlags : withoutFlags.slice(0, separator)).trim();
    const displayName = (separator === -1 ? id : withoutFlags.slice(separator + 3)).trim();
    if (!id || /\s/.test(id)) {
      throw new ProtocolError("cursor", `Cursor returned an unrecognized model line: ${line}`);
    }
    const flags = new Set((flagsMatch?.[1] ?? "").split(/,\s*/).filter(Boolean));
    models.push({
      id,
      displayName: displayName || id,
      ...(flags.has("default") ? { isDefault: true } : {}),
    });
  }
  if (models.length === 0) {
    throw new ProtocolError("cursor", "Cursor model output contained no recognizable models");
  }
  return models;
}

const NO_REASONING_CONTROL =
  "Cursor print mode has no reasoning-effort flag; ignoring reasoningEffort";

/**
 * Print mode cannot stop to ask, so each preset is the nearest behavior:
 * read-only is `--mode ask`, which asks Cursor not to change anything but is
 * no security boundary; ask is plan mode, which proposes changes without
 * applying them; accept-edits applies edits and refuses the commands Cursor
 * would ask about (no `--force`); full-auto forces everything through.
 */
export function buildCursorArgs(options: {
  cwd: string;
  prompt: string;
  permissionMode: PermissionMode;
  model?: string;
  resume?: string;
  streamPartialOutput?: boolean;
}): string[] {
  // `-p` is passed explicitly: print mode is also inferred from a non-TTY
  // stdout, and relying on that heuristic risks silently landing in the TUI.
  const args = ["-p", "--output-format", "stream-json"];
  if (options.streamPartialOutput !== false) args.push("--stream-partial-output");
  // `--trust` keeps a first-run workspace-trust prompt from hanging the spawn.
  args.push("--workspace", options.cwd, "--trust");
  if (options.permissionMode === "full-auto") {
    args.push("--force", "--approve-mcps");
  } else if (options.permissionMode === "read-only") {
    args.push("--mode", "ask");
  } else if (options.permissionMode === "ask") {
    // Print mode writes files with no way to ask first; plan mode only proposes.
    args.push("--mode", "plan");
  }
  if (options.model) args.push("--model", options.model);
  // `--resume [chatId]` takes an *optional* value; the `=` form (which Cursor
  // documents via `--continue` being `--resume=-1`) keeps the parser from
  // reading the prompt as the chat id.
  if (options.resume) args.push(`--resume=${options.resume}`);
  args.push(options.prompt);
  return args;
}

function parseProviderOptions(value: unknown): CursorProviderOptions {
  if (!isRecord(value)) return { streamPartialOutput: true };
  return {
    streamPartialOutput: typeof value["streamPartialOutput"] === "boolean"
      ? value["streamPartialOutput"]
      : true,
  };
}

function unsupportedProviderOptions(value: unknown, source: string): string[] {
  if (value === undefined) return [];
  if (!isRecord(value)) return [`Cursor ${source}.providerOptions must be an object; ignoring them`];
  const unknownKeys = Object.keys(value).filter((key) => !CURSOR_PROVIDER_OPTION_KEYS.has(key));
  if (unknownKeys.length === 0) return [];
  return [`Cursor does not define ${source}.providerOptions ${unknownKeys.join(", ")}; ignoring them`];
}

function renderUserInput(input: UserInput): string {
  if (typeof input === "string") return input;
  return input.map(renderUserInputPart).join("\n");
}

function renderUserInputPart(part: UserInputPart): string {
  if (part.type === "text") return part.text;
  // Print mode has no documented attachment flag. Naming the path lets Cursor
  // pick the file up through its ordinary workspace tools.
  return part.type === "file" ? `Read the file at: ${part.path}` : `Inspect the image at: ${part.path}`;
}

async function resolveCursorBinary(override?: string): Promise<string | undefined> {
  // An explicit SessionOptions.binaryPath is an instruction, not another probe
  // hint: never silently fall back to a different installation.
  if (override !== undefined) return resolveExecutable(override);

  // `agent` became the primary entrypoint in 2026-01; `cursor-agent` is the
  // backward-compatible alias. Neither env var is official, but both are used
  // in the wild and supporting them costs nothing.
  const candidates = [
    process.env["CURSOR_AGENT_BIN"],
    process.env["CURSOR_AGENT_EXECUTABLE"],
    "agent",
    "cursor-agent",
    ...cursorBinaryFallbacks(),
  ].filter((candidate): candidate is string => Boolean(candidate));

  return whichFirst(candidates);
}

function stripCarriageReturn(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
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
    booleanField(parsed, "isAuthenticated") ??
    booleanField(parsed, "authenticated") ??
    booleanField(parsed, "loggedIn") ??
    booleanField(parsed, "logged_in") ??
    authFromStatusString(parsed["status"]);
  if (authenticated !== undefined) status.authenticated = authenticated;

  const authMethod =
    stringField(parsed, "authMethod") ??
    stringField(parsed, "auth_method") ??
    stringField(parsed, "apiKeySource");
  if (authMethod) status.authMethod = authMethod;
  if (authenticated === false) status.notes = ["Run `agent login` to authenticate Cursor CLI."];
}

function authFromStatusString(value: unknown): boolean | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.toLowerCase();
  if (["authenticated", "logged_in", "logged-in", "ok"].includes(normalized)) return true;
  if (["unauthenticated", "logged_out", "logged-out"].includes(normalized)) return false;
  return undefined;
}

function stringField(record: CursorRecord, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

function booleanField(record: CursorRecord, key: string): boolean | undefined {
  const value = record[key];
  return typeof value === "boolean" ? value : undefined;
}
