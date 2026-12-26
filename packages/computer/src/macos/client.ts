// Klein's side of the macOS helper: starts "Klein Computer.app"'s binary as a
// child process and sends it requests as JSON lines, matching answers by id.
//
// The helper works on one request at a time, so Klein queues them here and
// writes the next only once the one before is answered: every chat's calls
// share one helper, and a request that never reached it can always be taken
// back. Stopping a call that is still queued just drops it. Stopping the one
// under way asks the helper to cancel it ({"cancel": id}): it stops between
// typed keys, and still checks the user's seat afterwards, giving the focus
// back and suspending the app when the action took it. Only a helper that
// does not answer within cancelGraceMs is killed; so is one that times out or
// crashes. The requests queued behind go to the next helper, which starts at
// once; they never ran, so nothing is done twice.
//
// close() (Klein quitting, or a permission re-check that starts it again) is
// gentle in the same way: it cancels the request under way and ends the
// helper's stdin, so the helper finishes that request, after-check included,
// and exits by itself. Only one still running after cancelGraceMs is killed,
// on a timer that never keeps Klein from exiting. A SIGTERM straight away
// would end it between an action and the check that gives the focus back.
//
// Start it from Klein's main process: a signed helper refuses any other
// parent (Launcher.swift). Apps a violation suspended are kept here, outside
// the helper, and handed to every helper this starts, so a restart never
// lifts a suspension; only `resume` does. A helper let go by close() is still
// read until it exits, for suspensions only: the after-check of the request
// it was finishing may find that the action took the user's focus.

import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { LineSplitter } from "../bridge-protocol.js";
import { macSuspension, parseMacResponse } from "./protocol.js";
import type { MacCommand, MacCommands, MacErrorCode, MacHello, MacSuspension } from "./protocol.js";

const MAX_HELPER_LINE = 64 * 1024 * 1024;

export const MAC_HELPER_BUNDLE = "Klein Computer.app";
export const MAC_HELPER_EXECUTABLE = "klein-computer-mac";

export class MacHelperError extends Error {
  constructor(
    readonly code: MacErrorCode,
    message: string,
    /** The helper's structured details (APP_SUSPENDED: pid, app_id, reason). */
    readonly data?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "MacHelperError";
  }

  /** For APP_SUSPENDED: which app, and why. */
  get suspension(): MacSuspension | undefined {
    return this.code === "APP_SUSPENDED" ? macSuspension(this.data) : undefined;
  }
}

/**
 * Where the helper lives: Klein.app/Contents/Helpers/Klein Computer.app in a
 * packaged app (resourcesPath is Contents/Resources), else the development
 * build in apps/klein/dist/native. Returns the first that exists.
 */
export function findMacHelper(places: { resourcesPath?: string; appDir?: string }): string | undefined {
  const inBundle = (base: string) => join(base, MAC_HELPER_BUNDLE, "Contents", "MacOS", MAC_HELPER_EXECUTABLE);
  const candidates: string[] = [];
  if (places.resourcesPath) candidates.push(inBundle(join(places.resourcesPath, "..", "Helpers")));
  if (places.appDir) candidates.push(inBundle(join(places.appDir, "dist", "native")));
  return candidates.find((path) => existsSync(path));
}

export interface MacHelperOptions {
  /** The helper executable (findMacHelper). */
  path: string;
  args?: readonly string[];
  env?: NodeJS.ProcessEnv;
  /** Per-request limit, from when the helper gets it; default 30 s. */
  timeoutMs?: number;
  /** How long a cancelled request has to end before the helper is killed; default 4 s (the AX timeout, the settle and the after-sample). */
  cancelGraceMs?: number;
  /** Klein's own processes, which the helper hard-blocks whatever they are called (development builds run as "Electron"). */
  kleinPids?: readonly number[];
  /** The helper's stderr, line by line. */
  onLog?: (line: string) => void;
}

export interface CallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** One request, from the call until its answer (or until Klein gave up on the helper). */
interface Job {
  id: number;
  command: string;
  line: string;
  timeoutMs: number;
  resolve: (value: unknown) => void;
  reject: (error: MacHelperError) => void;
  /** The caller has its outcome; a late answer only records its suspension. */
  done: boolean;
  signal?: AbortSignal | undefined;
  onAbort?: () => void;
  /** The request's time limit, once the helper has it. */
  timer?: NodeJS.Timeout;
  /** After a cancel: when the helper is killed if it has not answered. */
  grace?: NodeJS.Timeout;
}

export class MacHelper {
  readonly #options: MacHelperOptions;
  #child: ChildProcessWithoutNullStreams | undefined;
  #hello: Promise<MacHello> | undefined;
  /** Whether this child answered its hello: one that dies before it is not restarted for the queue. */
  #greeted = false;
  /** Requests not yet written, oldest first. */
  #queue: Job[] = [];
  /** The request the helper is working on. */
  #running: Job | undefined;
  #nextId = 1;
  #stdout = new LineSplitter(MAX_HELPER_LINE);
  #stderr = "";
  #closed = false;
  #suspended = new Map<number, MacSuspension>();
  /** Called when the helper reports an app it suspended, whether or not anyone still waits for that answer. */
  onSuspend: (() => void) | undefined;

  constructor(options: MacHelperOptions) {
    this.#options = options;
  }

  /** The helper's hello: protocol, version, permissions. Starts it if needed. */
  hello(): Promise<MacHello> {
    this.#start();
    return this.#hello as Promise<MacHello>;
  }

  /** Sends one command and waits for its answer. Failures reject with MacHelperError. */
  async call<C extends MacCommand>(command: C, args: MacCommands[C]["args"], options: CallOptions = {}): Promise<MacCommands[C]["result"]> {
    if (this.#closed) throw new MacHelperError("FAILED", "Klein Computer's macOS helper was closed");
    await this.hello();
    const result = (await this.#send(command, args, options)) as MacCommands[C]["result"];
    if (command === "resume") {
      const pid = (args as MacCommands["resume"]["args"]).pid;
      if (pid === undefined) this.#suspended.clear();
      else this.#suspended.delete(pid);
    }
    return result;
  }

  /** Apps Klein stopped acting on until the user resumes (Settings > Computer shows them, with Resume). */
  get suspended(): MacSuspension[] {
    return [...this.#suspended.values()];
  }

  /**
   * Fails every request, queued or under way, and lets the helper go: it
   * finishes the one under way (cancelled) and exits. The next call starts a
   * new one, unless `final`.
   */
  close(reason = "Klein Computer stopped", final = false): void {
    if (final) this.#closed = true;
    const running = this.#running;
    // A cancelled one had its cancel written when it was stopped.
    if (running && !running.done) this.#child?.stdin.write(`${JSON.stringify({ cancel: running.id })}\n`);
    this.#release();
    this.#failAll(new MacHelperError("FAILED", reason), false);
  }

  get running(): boolean {
    return this.#child !== undefined;
  }

  /** Whether the helper is working on a request, a stopped one included (it still has its after-check to do). */
  get busy(): boolean {
    return this.#running !== undefined;
  }

  #start(): void {
    if (this.#child || this.#closed) return;
    this.#stdout = new LineSplitter(MAX_HELPER_LINE);
    this.#stderr = "";
    this.#greeted = false;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(this.#options.path, [...(this.#options.args ?? [])], {
        stdio: ["pipe", "pipe", "pipe"],
        env: this.#options.env ?? process.env,
      });
    } catch (error) {
      const missing = this.#missing(error);
      this.#hello = Promise.reject(missing);
      this.#hello.catch(() => {});
      this.#failAll(missing, false);
      return;
    }
    this.#child = child;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.#onStdout(child, chunk));
    child.stderr.on("data", (chunk: string) => this.#onStderr(chunk));
    child.stdin.on("error", () => {});
    child.on("error", (error) => {
      if (this.#child === child) this.#restart(this.#missing(error));
    });
    child.on("exit", (code, signal) => {
      if (this.#child !== child) return;
      const detail = this.#stderr.trim().split("\n").pop();
      const how = signal ? `was killed (${signal})` : `exited (${code})`;
      this.#restart(new MacHelperError("FAILED", `Klein Computer's macOS helper ${how}${detail ? `: ${detail}` : ""}`));
    });
    const helloArgs: MacCommands["hello"]["args"] = {};
    if (this.#options.kleinPids) helloArgs.klein_pids = [...this.#options.kleinPids];
    if (this.#suspended.size > 0) helloArgs.suspended = this.suspended;
    // Ahead of everything queued: the requests a restart carries over go to this helper after it.
    const hello = this.#send("hello", helloArgs, {}, true).then((value) => {
      if (this.#child === child) this.#greeted = true;
      return value as MacHello;
    });
    this.#hello = hello;
    hello.catch(() => {});
  }

  #missing(error: unknown): MacHelperError {
    const text = error instanceof Error ? error.message : String(error);
    return new MacHelperError("FAILED", `Klein Computer's macOS helper could not start (${this.#options.path}): ${text}`);
  }

  #send(command: string, args: unknown, options: CallOptions, first = false): Promise<unknown> {
    if (this.#closed) return Promise.reject(new MacHelperError("FAILED", "Klein Computer's macOS helper was closed"));
    if (options.signal?.aborted) return Promise.reject(new MacHelperError("FAILED", "stopped"));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const job: Job = {
        id,
        command,
        line: `${JSON.stringify({ id, cmd: command, args })}\n`,
        timeoutMs: options.timeoutMs ?? this.#options.timeoutMs ?? 30_000,
        resolve,
        reject,
        done: false,
        signal: options.signal,
      };
      if (options.signal) {
        job.onAbort = () => this.#abort(job);
        options.signal.addEventListener("abort", job.onAbort, { once: true });
      }
      if (first) this.#queue.unshift(job);
      else this.#queue.push(job);
      // The helper went away since the caller's hello: this starts the next one, whose hello goes first.
      this.#start();
      this.#pump();
    });
  }

  /** Writes the next queued request, once the helper is free. */
  #pump(): void {
    const child = this.#child;
    if (!child || this.#running) return;
    // Calls stopped while queued are already gone; this skips any left.
    let job: Job | undefined;
    while (this.#queue.length > 0) {
      const candidate = this.#queue.shift()!;
      if (!candidate.done) {
        job = candidate;
        break;
      }
    }
    if (!job) return;
    this.#running = job;
    job.timer = setTimeout(() => this.#timeout(job), job.timeoutMs);
    child.stdin.write(job.line);
  }

  /** The caller has its outcome: no more timer, no more abort listener. */
  #finish(job: Job): void {
    job.done = true;
    clearTimeout(job.timer);
    if (job.onAbort) job.signal?.removeEventListener("abort", job.onAbort);
  }

  #abort(job: Job): void {
    if (job.done) return;
    this.#finish(job);
    job.reject(new MacHelperError("FAILED", "stopped"));
    if (job !== this.#running) {
      // It never reached the helper.
      this.#queue = this.#queue.filter((queued) => queued !== job);
      return;
    }
    // Under way: the helper stops it at the next chance and still gives the user's focus back if the action took it.
    this.#child?.stdin.write(`${JSON.stringify({ cancel: job.id })}\n`);
    job.grace = setTimeout(() => {
      if (this.#running === job) this.#restart(new MacHelperError("FAILED", `the macOS helper was restarted: it did not stop ${job.command}`));
    }, this.#options.cancelGraceMs ?? 4000);
  }

  #timeout(job: Job): void {
    if (this.#running !== job || job.done) return;
    this.#finish(job);
    job.reject(new MacHelperError("TIMEOUT", `the macOS helper did not answer ${job.command} within ${Math.round(job.timeoutMs / 1000)} s`));
    this.#restart(new MacHelperError("FAILED", `the macOS helper was restarted after ${job.command} timed out`));
  }

  #onStdout(child: ChildProcessWithoutNullStreams, chunk: string): void {
    if (this.#child !== child) return;
    let lines: string[];
    try {
      lines = this.#stdout.push(chunk);
    } catch {
      this.#restart(new MacHelperError("FAILED", "the macOS helper wrote a line larger than Klein takes"));
      return;
    }
    for (const raw of lines) {
      const line = raw.trim();
      if (line) this.#onLine(line);
      if (this.#child !== child) return;
    }
  }

  #onLine(line: string): void {
    let response: ReturnType<typeof parseMacResponse>;
    try {
      response = parseMacResponse(line);
    } catch {
      this.#restart(new MacHelperError("FAILED", `the macOS helper wrote something that is not a response: ${line.slice(0, 200)}`));
      return;
    }
    const error = this.#recordSuspension(response);
    // id null: the helper could not read a request. Klein only sends well-formed lines, so it is the one under way.
    const job = this.#running;
    const id = response.id === null ? job?.id : typeof response.id === "number" ? response.id : Number(response.id);
    if (!job || id !== job.id) return;
    this.#running = undefined;
    clearTimeout(job.grace);
    if (!job.done) {
      this.#finish(job);
      if (error) job.reject(error);
      else job.resolve((response as { result: unknown }).result);
    }
    this.#pump();
  }

  /**
   * An app the action took the user's focus from stays suspended, even when
   * nobody waits for this answer any more, or for this helper. Returns the
   * answer's error, if it is one.
   */
  #recordSuspension(response: ReturnType<typeof parseMacResponse>): MacHelperError | undefined {
    if (response.ok) return undefined;
    const error = new MacHelperError(response.error.code, response.error.message, response.error.data);
    const suspension = error.suspension;
    if (suspension) {
      this.#suspended.set(suspension.pid, suspension);
      this.onSuspend?.();
    }
    return error;
  }

  #onStderr(chunk: string): void {
    this.#stderr = (this.#stderr + chunk).slice(-4096);
    if (!this.#options.onLog) return;
    for (const line of chunk.split("\n")) if (line.trim()) this.#options.onLog(line);
  }

  /** Ends this child: the request under way fails, and what is queued goes to a new helper. */
  #restart(error: MacHelperError): void {
    // One that never got as far as its hello would only fail again.
    if (!this.#greeted) {
      this.#failAll(error);
      return;
    }
    this.#kill();
    const running = this.#running;
    this.#running = undefined;
    if (running) {
      clearTimeout(running.grace);
      if (!running.done) {
        this.#finish(running);
        running.reject(error);
      }
    }
    if (this.#queue.some((job) => !job.done)) {
      this.#start();
      this.#pump();
    }
  }

  /** Ends this child and fails every request. */
  #failAll(error: MacHelperError, kill = true): void {
    if (kill) this.#kill();
    const jobs = [...(this.#running ? [this.#running] : []), ...this.#queue];
    this.#running = undefined;
    this.#queue = [];
    for (const job of jobs) {
      clearTimeout(job.grace);
      if (job.done) continue;
      this.#finish(job);
      job.reject(error);
    }
  }

  /** Forgets this child, which is then no longer answered or restarted. */
  #detach(): ChildProcessWithoutNullStreams | undefined {
    const child = this.#child;
    this.#child = undefined;
    this.#hello = undefined;
    this.#greeted = false;
    return child && child.exitCode === null && child.signalCode === null ? child : undefined;
  }

  /** For a helper that has to go now (timed out, wrote garbage, did not stop in time). */
  #kill(): void {
    this.#detach()?.kill("SIGTERM");
  }

  /**
   * Ends this child's stdin: the helper finishes the request under way, with
   * its after-check, and exits. One that is still there after cancelGraceMs is
   * killed; the timer is unref'd, so a quitting Klein never waits for it (the
   * helper then sees stdin end, and exits after the request all the same).
   * Until it exits, its answers are read for suspensions only.
   */
  #release(): void {
    // What it wrote so far, an answer's first half perhaps, is its own.
    const pending = this.#stdout;
    this.#stdout = new LineSplitter(MAX_HELPER_LINE);
    const child = this.#detach();
    if (!child) return;
    child.stdout.on("data", (chunk: string) => {
      let lines: string[];
      try {
        lines = pending.push(chunk);
      } catch {
        return;
      }
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        let suspension: MacSuspension | undefined;
        try {
          suspension = this.#recordSuspension(parseMacResponse(line))?.suspension;
        } catch {
          // Nobody waits for this helper's answers any more.
        }
        // The helper that took over had its hello already: it must refuse that app too, from its next request on.
        if (suspension && this.#child) this.#send("hello", { suspended: [suspension] }, {}, true).catch(() => {});
      }
    });
    child.stdin.end();
    const kill = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    }, this.#options.cancelGraceMs ?? 4000);
    kill.unref();
    child.once("exit", () => clearTimeout(kill));
  }
}
