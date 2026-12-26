import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

export interface RunResult {
  stdout: Buffer;
  stderr: string;
  /** null when the process was killed (timeout or signal). */
  code: number | null;
}

export interface RunOptions {
  env?: NodeJS.ProcessEnv;
  input?: string | Buffer;
  timeoutMs?: number;
  /** Kills the program (SIGKILL) when aborted, e.g. wtype halfway through a text when the user presses Stop. */
  signal?: AbortSignal;
}

/** Runs a program (never through a shell) and collects its output. */
export type Runner = (file: string, args: readonly string[], options?: RunOptions) => Promise<RunResult>;

export const runFile: Runner = (file, args, options = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(file, args, { env: options.env ?? process.env, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timer: NodeJS.Timeout | undefined;
    if (options.timeoutMs !== undefined) timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs);
    const abort = () => child.kill("SIGKILL");
    if (options.signal?.aborted) abort();
    else options.signal?.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      resolve({ stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8"), code });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(options.input);
  });

/** Parses a NUL-separated /proc/<pid>/environ blob. */
export function parseEnviron(blob: Buffer | string): Map<string, string> {
  const env = new Map<string, string>();
  for (const entry of blob.toString("utf8").split("\0")) {
    const eq = entry.indexOf("=");
    if (eq > 0) env.set(entry.slice(0, eq), entry.slice(eq + 1));
  }
  return env;
}

/** A process's environment, or undefined when it is gone or not ours. */
export async function readEnviron(pid: number, procRoot = "/proc"): Promise<Map<string, string> | undefined> {
  try {
    return parseEnviron(await readFile(join(procRoot, String(pid), "environ")));
  } catch {
    return undefined;
  }
}

/**
 * The process start time in clock ticks since boot (field 22 of
 * /proc/<pid>/stat). Together with the pid it names a process uniquely, so a
 * recycled pid is never mistaken for the original.
 */
export async function processStartTime(pid: number, procRoot = "/proc"): Promise<string | undefined> {
  return (await readStat(pid, procRoot))?.start;
}

/** Like processStartTime, but undefined for a zombie too: it has exited and only waits to be reaped. */
export async function liveStartTime(pid: number, procRoot = "/proc"): Promise<string | undefined> {
  const stat = await readStat(pid, procRoot);
  return stat && stat.state !== "Z" && stat.state !== "X" ? stat.start : undefined;
}

async function readStat(pid: number, procRoot: string): Promise<{ state: string; start: string } | undefined> {
  try {
    const stat = await readFile(join(procRoot, String(pid), "stat"), "utf8");
    // comm (field 2) may contain spaces and parentheses; fields resume after the last ')'.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return fields[19] === undefined ? undefined : { state: fields[0] ?? "", start: fields[19] };
  } catch {
    return undefined;
  }
}

/** A process pinned by its start time, so it is never confused with a later one that reuses the pid. */
export interface ProcessRef {
  pid: number;
  start: string;
}

/** The running process `pid` names right now, or undefined. */
export async function processRef(pid: number, procRoot = "/proc"): Promise<ProcessRef | undefined> {
  const start = await liveStartTime(pid, procRoot);
  return start === undefined ? undefined : { pid, start };
}

/** Whether `ref` is still running (not exited, not replaced by a recycled pid). */
export async function isRunning(ref: ProcessRef, procRoot = "/proc"): Promise<boolean> {
  return (await liveStartTime(ref.pid, procRoot)) === ref.start;
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function signal(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(pid, sig);
  } catch {
    // Already gone.
  }
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * SIGTERM, then SIGKILL whatever is still running after `graceMs`. Each
 * process is checked again before every signal, so a pid that was recycled
 * in the meantime is never signalled. Only pass processes Klein identified
 * moments ago (by marker or as its own child); for older pids use
 * terminateProcesses with the start time recorded back then.
 */
export async function terminate(pids: readonly number[], graceMs = 3000, procRoot = "/proc"): Promise<void> {
  const refs = await Promise.all(pids.map((pid) => processRef(pid, procRoot)));
  await terminateProcesses(
    refs.filter((ref): ref is ProcessRef => ref !== undefined),
    graceMs,
    procRoot,
  );
}

export async function terminateProcesses(refs: readonly ProcessRef[], graceMs = 3000, procRoot = "/proc"): Promise<void> {
  const running = async () => (await Promise.all(refs.map(async (ref) => ((await isRunning(ref, procRoot)) ? ref : undefined)))).filter(
    (ref): ref is ProcessRef => ref !== undefined,
  );
  for (const ref of await running()) signal(ref.pid, "SIGTERM");
  const deadline = Date.now() + graceMs;
  let left = await running();
  while (left.length > 0 && Date.now() < deadline) {
    await sleep(25);
    left = await running();
  }
  for (const ref of await running()) signal(ref.pid, "SIGKILL");
}

/**
 * Ends a process Klein spawned itself. The ChildProcess knows when its child
 * has exited (with a code or by a signal) and been reaped, after which its pid
 * may belong to anything; so this never signals by pid.
 */
export async function stopChild(child: ChildProcess, graceMs = 2000): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), graceMs);
  await exited;
  clearTimeout(timer);
}

/** Resolves a program name against PATH (absolute paths are checked as-is). */
export async function findExecutable(name: string, path = process.env.PATH ?? ""): Promise<string | undefined> {
  const candidates = isAbsolute(name) ? [name] : path.split(delimiter).filter(Boolean).map((dir) => join(dir, name));
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Keep looking.
    }
  }
  return undefined;
}
