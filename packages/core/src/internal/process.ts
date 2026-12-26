import { spawn } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import type {
  ChildProcess,
  ChildProcessWithoutNullStreams,
  SpawnOptions,
} from "node:child_process";
import { resolveCmdShim, type CmdShimTarget } from "./cmd-shim.js";
import { currentPlatform, environmentValue, isWindows, pathForPlatform } from "./platform.js";

export interface ProcessRuntime {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  spawn(command: string, args: string[], options: SpawnOptions): ChildProcess;
  /** Signal `0` only probes whether the target (a process or, negated, a group) exists. */
  kill(pid: number, signal: NodeJS.Signals | 0): void;
  /** Reading a Windows shim is optional: without it, shims route through cmd.exe. */
  readText?(path: string): string | undefined;
  isFile?(path: string): boolean;
}

/** What `prepareSpawn` needs; the file accessors stay optional so POSIX callers can omit them. */
type SpawnContext = Pick<ProcessRuntime, "platform" | "env" | "readText" | "isFile">;

/**
 * The child-process surface `terminateProcessTree` needs. Adapters declare
 * their own narrow process interfaces so tests can fake them; this keeps those
 * usable here without casting away the type system.
 */
export interface TerminableProcess {
  readonly pid?: number | undefined;
  readonly exitCode?: number | null | undefined;
  readonly signalCode?: NodeJS.Signals | null | undefined;
  kill(signal?: NodeJS.Signals | number): boolean;
  once(event: "exit" | "close", listener: () => void): unknown;
  off(event: "exit" | "close", listener: () => void): unknown;
}

export interface SpawnPlan {
  command: string;
  args: string[];
  options: SpawnOptions;
}

const defaultRuntime: ProcessRuntime = {
  platform: currentPlatform.platform,
  env: currentPlatform.env,
  spawn(command, args, options) {
    return spawn(command, args, options);
  },
  kill(pid, signal) {
    process.kill(pid, signal);
  },
  readText(path) {
    try {
      // binaryPath is caller-supplied, so cap the read: a cmd-shim is ~1KB, and
      // anything larger is not a shim we could model anyway.
      if (statSync(path).size > MAX_SHIM_BYTES) return undefined;
      return readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
  },
  isFile(path) {
    try {
      return statSync(path).isFile();
    } catch {
      return false;
    }
  },
};

/** Generous ceiling for a shim file; real ones are around a kilobyte. */
const MAX_SHIM_BYTES = 64 * 1024;
const MAX_SHIM_CACHE = 64;

interface CachedCmdShim {
  mtimeMs: number;
  size: number;
  target: CmdShimTarget | undefined;
}

const cmdShimCache = new Map<string, CachedCmdShim>();

/** Clear cached Windows `.cmd` shim resolutions (primarily for tests). */
export function clearCmdShimCache(): void {
  cmdShimCache.clear();
}

const CMD_META = /([()\][%!^"`<>&|;, *?])/g;
/** cmd.exe has no escape for these: a caret before a newline deletes it. */
const CMD_UNREPRESENTABLE = /[\r\n\0]/;

/**
 * Build a shell-free spawn plan. Windows batch shims are routed through
 * cmd.exe because CreateProcess cannot execute them directly; every argument
 * is escaped before it reaches cmd's parser. PowerShell launchers use -File,
 * keeping user-controlled values out of a command string entirely.
 */
export function prepareSpawn(
  binary: string,
  args: readonly string[],
  options: SpawnOptions,
  runtime: SpawnContext = defaultRuntime,
): SpawnPlan {
  if (!isWindows(runtime.platform)) {
    return { command: binary, args: [...args], options };
  }

  // win32 rules, not the host's: a POSIX extname would read `v1.2\claude` as
  // an extension and route an npm shim straight into CreateProcess.
  const extension = pathForPlatform(runtime.platform).extname(binary).toLowerCase();
  if (extension === ".cmd" || extension === ".bat") {
    // An npm shim exists only to locate an interpreter and hand it a script.
    // Running that pair directly keeps argv byte-exact and skips cmd entirely.
    const shim = readCmdShim(binary, runtime);
    if (shim) return { command: shim.command, args: [...shim.args, ...args], options };

    for (const argument of args) {
      if (!CMD_UNREPRESENTABLE.test(argument)) continue;
      throw new Error(
        `cannot pass an argument containing a newline or NUL byte to the Windows shim ` +
          `"${binary}": it is not an npm shim klein-kit can bypass, so the arguments must ` +
          `go through cmd.exe, which would run everything after the newline as a separate ` +
          `command. Use a single-line value, or point SessionOptions.binaryPath at a ` +
          `native .exe.`,
      );
    }
    // Arguments are escaped twice: cmd resolves one layer of carets before the
    // shim runs, and npm-style shims forward `%*` into a second cmd parse.
    const commandLine = [
      escapeCmdCommand(binary),
      ...args.map((argument) => escapeCmdArgument(argument, true)),
    ].join(" ");
    return {
      command: comspec(runtime),
      args: ["/d", "/s", "/c", `"${commandLine}"`],
      options: { ...options, windowsVerbatimArguments: true },
    };
  }

  if (extension === ".ps1") {
    return {
      command: "powershell.exe",
      args: [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        binary,
        ...args,
      ],
      options,
    };
  }

  return { command: binary, args: [...args], options };
}

/**
 * `windowsVerbatimArguments` joins argv with plain spaces, so a COMSPEC holding
 * whitespace or a quote would corrupt cmd's parse of its own command line.
 * Falling back to the bare name lets CreateProcess resolve it through PATH.
 */
function comspec(runtime: SpawnContext): string {
  const configured = environmentValue(runtime.env, "COMSPEC", runtime.platform);
  return configured && !/[\s"]/.test(configured) ? configured : "cmd.exe";
}

/** Bypass an npm shim when the runtime can read it and the shim shape is one we model. */
function readCmdShim(binary: string, runtime: SpawnContext): CmdShimTarget | undefined {
  const { readText, isFile } = runtime;
  if (!readText || !isFile) return undefined;
  if (runtime === defaultRuntime) {
    let info;
    try {
      info = statSync(binary);
    } catch {
      cmdShimCache.delete(binary);
      return undefined;
    }
    const cached = cmdShimCache.get(binary);
    if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
      return cached.target;
    }
    const target = info.size > MAX_SHIM_BYTES
      ? undefined
      : resolveCmdShim(binary, {
          readText: (path) => {
            if (path === binary) {
              try { return readFileSync(path, "utf8"); } catch { return undefined; }
            }
            return readText(path);
          },
          isFile: (path) => isFile(path),
        });
    if (cmdShimCache.size >= MAX_SHIM_CACHE) {
      const oldest = cmdShimCache.keys().next().value;
      if (oldest !== undefined) cmdShimCache.delete(oldest);
    }
    cmdShimCache.set(binary, { mtimeMs: info.mtimeMs, size: info.size, target });
    return target;
  }
  return resolveCmdShim(binary, {
    readText: (path) => readText(path),
    isFile: (path) => isFile(path),
  });
}

const groupListeners = new Set<(pgid: number) => void>();

/**
 * Hear of every process group a CLI is spawned to lead (POSIX only). The
 * sessions sweep their groups when they close; a host that can die without
 * closing them (a crash, SIGKILL) uses this to reap the groups from outside.
 */
export function onProcessGroup(listener: (pgid: number) => void): () => void {
  groupListeners.add(listener);
  return () => {
    groupListeners.delete(listener);
  };
}

/** Spawn one long-lived CLI in its own POSIX process group. */
export function spawnAgentProcess(
  binary: string,
  args: readonly string[],
  options: SpawnOptions,
  runtime: ProcessRuntime = defaultRuntime,
): ChildProcess {
  const plan = prepareSpawn(binary, args, {
    ...options,
    detached: !isWindows(runtime.platform),
  }, runtime);
  const child = runtime.spawn(plan.command, plan.args, plan.options);
  if (!isWindows(runtime.platform) && child.pid !== undefined) {
    for (const listener of groupListeners) listener(child.pid);
  }
  return child;
}

/** Spawn one long-lived CLI with all three stdio streams piped, hence non-null. */
export function spawnPipedAgentProcess(
  binary: string,
  args: readonly string[],
  options: Omit<SpawnOptions, "stdio">,
  runtime: ProcessRuntime = defaultRuntime,
): ChildProcessWithoutNullStreams {
  const child = spawnAgentProcess(binary, args, {
    ...options,
    stdio: ["pipe", "pipe", "pipe"],
  }, runtime) as ChildProcessWithoutNullStreams;
  // A write racing the child's death raises EPIPE on stdin, and an unheard
  // stream error throws in the host process. The child's `exit` reports it.
  child.stdin.on("error", () => undefined);
  return child;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: NodeJS.Signals | null;
}

/** Run a CLI command without a shell and collect its output. */
export function runCommand(
  binary: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; cwd?: string; timeoutMs?: number } = {},
  runtime: ProcessRuntime = defaultRuntime,
): Promise<CommandResult | undefined> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnAgentProcess(binary, args, {
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        env: options.env ?? runtime.env,
        stdio: ["ignore", "pipe", "pipe"],
      }, runtime);
    } catch {
      resolve(undefined);
      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;
    let timeout: NodeJS.Timeout | undefined;
    const finish = (result: CommandResult | undefined): void => {
      if (settled) return;
      settled = true;
      if (timeout !== undefined) clearTimeout(timeout);
      resolve(result);
    };
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string | Buffer) => { stdout += chunk.toString(); });
    child.stderr?.on("data", (chunk: string | Buffer) => { stderr += chunk.toString(); });
    child.once("error", () => finish(undefined));
    child.once("close", (code, signal) => finish({ stdout, stderr, code, signal }));
    timeout = options.timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          void terminateProcessTree(child, {}, runtime).then(() => finish(undefined));
        }, options.timeoutMs);
    timeout?.unref?.();
  });
}

export interface TerminationOptions {
  /** How long the CLI and its group get to exit after SIGTERM. */
  graceMs?: number;
  /** How long to wait for the exit after SIGKILL before giving up. */
  killGraceMs?: number;
}

const GROUP_POLL_MS = 25;

/**
 * Terminate a CLI and every descendant without invoking an interpolating shell,
 * resolving once the process has exited (or the kill grace ran out).
 *
 * On POSIX the CLI was spawned detached, so it leads its own process group and
 * the whole group is signalled through the negative pid: SIGTERM first, then
 * SIGKILL once the grace period has passed. The group is also checked after the
 * leader exits — a descendant that ignored SIGTERM (an MCP server, a shell the
 * agent started) must not outlive the session just because its parent did.
 */
export async function terminateProcessTree(
  child: TerminableProcess,
  options: TerminationOptions = {},
  runtime: ProcessRuntime = defaultRuntime,
): Promise<void> {
  const graceMs = options.graceMs ?? 1_000;
  const killGraceMs = options.killGraceMs ?? 2_000;

  if (isWindows(runtime.platform)) {
    if (hasExited(child)) return;
    if (child.pid === undefined) {
      safeChildKill(child, "SIGKILL");
      await waitForExit(child, killGraceMs);
      return;
    }
    // Windows has no SIGTERM: `taskkill /F` is the only reliable way to reach
    // descendants, and it is unconditional. Callers close stdin first, so spend
    // the same grace POSIX gets letting the CLI shut itself down and flush.
    if (await waitForExit(child, graceMs)) return;
    if (!(await runTaskkill(child.pid, runtime))) safeChildKill(child, "SIGKILL");
    await waitForExit(child, killGraceMs);
    return;
  }

  const pid = child.pid;
  const groupAlive = (): boolean => pid !== undefined && processGroupAlive(pid, runtime);
  // An exited leader may still have left descendants behind in its group.
  if (hasExited(child) && !groupAlive()) return;

  const deadline = Date.now() + graceMs;
  signalPosixTree(child, "SIGTERM", runtime);
  if (await waitForExit(child, graceMs)) {
    // The leader is gone; give its group what is left of the grace period.
    while (groupAlive() && Date.now() < deadline) await sleep(GROUP_POLL_MS);
    if (groupAlive()) signalPosixTree(child, "SIGKILL", runtime);
    return;
  }
  signalPosixTree(child, "SIGKILL", runtime);
  await waitForExit(child, killGraceMs);
}

/** True while any process is left in the group `pgid` leads. */
function processGroupAlive(pgid: number, runtime: ProcessRuntime): boolean {
  try {
    runtime.kill(-pgid, 0);
    return true;
  } catch {
    // ESRCH: the group is empty. EPERM: it is not ours to signal either way.
    return false;
  }
}

/** Deliberately not unref'd: a caller awaiting close() must see the sweep finish. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeCmdCommand(command: string): string {
  return command.replace(CMD_META, "^$1");
}

/** Windows CRT quoting followed by cmd metacharacter escaping. */
function escapeCmdArgument(value: string, doubleEscapeMeta: boolean): string {
  let argument = value.replace(/(\\*)"/g, "$1$1\\\"");
  argument = argument.replace(/(\\*)$/, "$1$1");
  argument = `"${argument}"`;
  argument = argument.replace(CMD_META, "^$1");
  if (doubleEscapeMeta) argument = argument.replace(CMD_META, "^$1");
  return argument;
}

function runTaskkill(pid: number, runtime: ProcessRuntime): Promise<boolean> {
  return new Promise((resolve) => {
    let killer: ChildProcess;
    try {
      killer = runtime.spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } catch {
      resolve(false);
      return;
    }
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      resolve(true);
    };
    killer.once("error", done);
    killer.once("close", done);
  });
}

function signalPosixTree(
  child: TerminableProcess,
  signal: NodeJS.Signals,
  runtime: ProcessRuntime,
): void {
  if (child.pid !== undefined) {
    try {
      runtime.kill(-child.pid, signal);
      return;
    } catch {
      // A provider override may not have created a process group; fall back.
    }
  }
  safeChildKill(child, signal);
}

function safeChildKill(child: TerminableProcess, signal: NodeJS.Signals): void {
  try {
    child.kill(signal);
  } catch {
    // The process may have exited between the liveness check and signal.
  }
}

function hasExited(child: TerminableProcess): boolean {
  return (child.exitCode !== undefined && child.exitCode !== null)
    || (child.signalCode !== undefined && child.signalCode !== null);
}

function waitForExit(child: TerminableProcess, timeoutMs: number): Promise<boolean> {
  if (hasExited(child)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (exited: boolean): void => {
      clearTimeout(timeout);
      child.off("exit", onExit);
      child.off("close", onExit);
      resolve(exited);
    };
    const onExit = (): void => done(true);
    const timeout = setTimeout(() => done(false), timeoutMs);
    timeout.unref?.();
    child.once("exit", onExit);
    child.once("close", onExit);
  });
}
