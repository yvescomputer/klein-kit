import { spawn } from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { access, constants } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { ProviderAdapter } from "../adapter.js";
import { CapabilityUnsupportedError, ProviderNotInstalledError } from "../errors.js";
import { BaseSession } from "../internal/base-session.js";
import { probe, which } from "../internal/which.js";
import type { PermissionMode, PermissionRequest, PermissionResponse } from "../types/permissions.js";
import type { ProviderCapabilities, ProviderStatus } from "../types/provider.js";
import type { SessionOptions, TurnOptions, UserInput, UserInputPart } from "../types/session.js";
import { isRecord, translateCursorEvent, type CursorRecord } from "./cursor/protocol.js";

/**
 * Cursor print mode is a one-way, one-process-per-turn protocol: it cannot
 * stop for an approval callback, and it reports neither token usage nor
 * reasoning. Everything klein-kit layers on top of that — interrupting a turn,
 * changing model or permission mode between turns — is reconstructed from the
 * process lifecycle, hence "emulated". The non-full-auto permission presets
 * are behavioral approximations built from Cursor's non-force/ask behavior;
 * project allow/deny files are deliberately never rewritten.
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
  interrupt: "emulated",
  mcp: "none",
  midSessionModelChange: "emulated",
};

/** How long a terminated turn gets to exit before SIGTERM escalates to SIGKILL. */
const TERMINATE_GRACE_MS = 1_000;
const KILL_GRACE_MS = 250;
/** Cap on retained stderr; it is only ever used to annotate a failure message. */
const STDERR_LIMIT = 8_192;

type CursorSignal = "SIGTERM" | "SIGKILL";

export interface CursorRuntime {
  resolveBinary(override?: string): Promise<string | undefined>;
  probe(binary: string, args: string[]): Promise<string | undefined>;
  spawn(binary: string, args: string[], options: SpawnOptions): ChildProcess;
  signalProcessGroup(child: ChildProcess, signal: CursorSignal): void;
}

/** Per-turn options Cursor understands. Anything else is reported and ignored. */
export interface CursorProviderOptions {
  /**
   * Pass `--stream-partial-output` to get character-level `message.delta`
   * events. Off by default: the partial stream has four undocumented assistant
   * shapes and the terminal `result` is authoritative either way.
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
  stderr = "";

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

  appendStderr(text: string): void {
    this.stderr = (this.stderr + text).slice(-STDERR_LIMIT);
  }
}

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
        // Not a group leader after all; fall through to the plain signal.
      }
    }
    try {
      child.kill(signal);
    } catch {
      // Exiting between the liveness check and the kill is harmless.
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

      const status: ProviderStatus = { provider: "cursor", installed: true, path };
      const version = await runtime.probe(path, ["--version"]);
      if (version) {
        status.version =
          version.match(/\d+(?:\.\d+)+/)?.[0] ??
          version.replace(/^(?:cursor-)?agent\s*/i, "").trim();
      }

      // `status --format json` is documented as auth-only and side-effect free.
      // Its fields are not documented, so only recognized shapes are folded; an
      // unfamiliar response leaves `authenticated` undefined instead of guessing.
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
  #noticedMode: PermissionMode | undefined;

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
      ...(this.#providerOptions.streamPartialOutput ? { streamPartialOutput: true } : {}),
    });
    const child = this.#runtime.spawn(this.#binary, args, {
      cwd: this.#cwd,
      env: { ...process.env, ...this.options.env },
      detached: process.platform !== "win32",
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
    let buffer = "";

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string | Buffer) => {
      buffer += chunk.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) this.#consumeLine(line, run);
    });

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string | Buffer) => {
      const text = chunk.toString();
      run.appendStderr(text);
      const message = text.trim();
      if (message) {
        this.emit({ type: "notice", level: "warning", message, raw: text, turnId: run.turnId });
      }
    });

    child.once("error", (error) => {
      this.#handleExit(run, `Cursor failed to start: ${error.message}`);
    });

    child.once("close", (code, signal) => {
      this.#consumeLine(buffer, run);
      buffer = "";
      run.markExited();
      this.#forget(run);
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
    const detail = run.stderr.trim();
    const message = detail ? `${reason}: ${detail}` : reason;
    this.emit({ type: "session.error", error: { message }, turnId: run.turnId });
    this.failTurn(message);
  }

  #forget(run: CursorRun): void {
    this.#runs.delete(run);
    if (this.#run === run) this.#run = undefined;
  }

  /** Signal the whole process group, escalating to SIGKILL, and forget the run. */
  async #terminate(run: CursorRun): Promise<void> {
    this.#forget(run);
    run.expectedExit = true;
    this.#runtime.signalProcessGroup(run.child, "SIGTERM");
    if (await settledWithin(run.exited, TERMINATE_GRACE_MS)) return;
    this.#runtime.signalProcessGroup(run.child, "SIGKILL");
    await settledWithin(run.exited, KILL_GRACE_MS);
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
        onResult: (result: CursorRecord) => {
          run.terminalReceived = true;
          this.completeTurn({
            stopReason: result["is_error"] === true ? "error" : "completed",
            raw: result,
          });
        },
      },
    );
  }

  /** Say once per session — and again whenever the mode changes — what Cursor cannot honor. */
  #emitNotices(turnId: string, turnOptions: TurnOptions): void {
    const notices: string[] = [];
    if (turnOptions.reasoningEffort) notices.push(NO_REASONING_CONTROL);
    notices.push(...unsupportedProviderOptions(turnOptions.providerOptions, "TurnOptions"));

    if (this.#noticedMode !== this.permissionMode) {
      this.#noticedMode = this.permissionMode;
      const modeNotice = PERMISSION_MODE_NOTICES[this.permissionMode];
      if (modeNotice) notices.push(modeNotice);
    }

    if (!this.#noticedSession) {
      this.#noticedSession = true;
      if (this.options.onPermissionRequest) {
        notices.push("Cursor print mode cannot invoke onPermissionRequest callbacks");
      }
      if (this.options.systemPrompt) {
        notices.push("Cursor CLI has no documented system-prompt flag; ignoring systemPrompt");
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

const NO_REASONING_CONTROL =
  "Cursor print mode has no reasoning-effort flag and suppresses thinking; ignoring reasoningEffort";

const PERMISSION_MODE_NOTICES: Partial<Record<PermissionMode, string>> = {
  "read-only":
    "Cursor print mode has no enforceable read-only flag; --mode ask is a behavioral approximation, not a security boundary",
  ask: "Cursor print mode cannot request interactive approvals; running without --force so changes remain suggestions",
  "accept-edits":
    "Cursor cannot auto-accept edits while separately gating shell commands; running without --force",
};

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
  if (options.streamPartialOutput) args.push("--stream-partial-output");
  // `--trust` keeps a first-run workspace-trust prompt from hanging the spawn.
  args.push("--workspace", options.cwd, "--trust");
  if (options.permissionMode === "full-auto") {
    args.push("--force", "--approve-mcps");
  } else if (options.permissionMode === "read-only") {
    args.push("--mode", "ask");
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
  if (!isRecord(value)) return {};
  return typeof value["streamPartialOutput"] === "boolean"
    ? { streamPartialOutput: value["streamPartialOutput"] }
    : {};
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

/** Resolve when `promise` settles, or with `false` once `ms` elapses. Never leaks the timer. */
function settledWithin(promise: Promise<void>, ms: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    timer.unref?.();
    void promise.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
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
  if (isAbsolute(candidate) || /[\\/]/.test(candidate)) {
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
