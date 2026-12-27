import { execFile, spawn, type ChildProcess, type ExecFileException } from "node:child_process";
import { EventEmitter } from "node:events";
import { Worker } from "node:worker_threads";

export interface CommandOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  input?: string | undefined;
  /** Runs in a process group of its own; `kill` then reaches everything it started. */
  detached?: boolean;
  /** Bytes of stdout worth passing on; the command keeps running, the rest is dropped. */
  maxStdout?: number;
}

export interface ExecOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeout: number;
  maxBuffer?: number;
}

type ExecDone = (error: ExecFileException | null, stdout: string, stderr: string) => void;

type Job = { id: number; file: string; args: string[] } & (
  | { kind: "stream"; options: CommandOptions }
  | { kind: "exec"; options: ExecOptions }
);

type Reply = { id: number } & (
  | { type: "begin" }
  | { type: "stdout" | "stderr"; chunk: Uint8Array }
  | { type: "error"; error: { message: string; code?: string } }
  | { type: "close"; code: number | null; signal: NodeJS.Signals | null }
  | { type: "done"; error: ({ message: string } & Partial<ExecFileException>) | null; stdout: string; stderr: string }
);

interface Pending {
  job: Job;
  begun: boolean;
  reply(message: Reply): void;
  /** Start it on this thread instead. */
  direct(): void;
}

/**
 * Starting a process on Linux forks this one first, which copies its page
 * tables: 5-15 ms for a session host of 1 GB, and everything on the calling
 * thread waits. The thread below takes that wait instead. Forks still hold up
 * the whole process for a moment each, so between two of them it leaves a gap
 * for the main thread to get its turn.
 *
 * "begin" is sent before a command starts: one that was never announced can
 * safely be started again if the thread dies.
 */
const THREAD_SOURCE = `
const { parentPort } = require("node:worker_threads");
const { execFile, spawn } = require("node:child_process");
const GAP_MS = 1;
const queue = [];
const running = new Map();
let busy = false;

// An error's own fields (code, killed, signal...); its message isn't one that is copied along.
const plain = (error) => ({ ...error, message: error.message });

function pass(id, type, chunk) {
  // Small chunks may share their memory with others, and are copied.
  const whole = chunk.byteLength === chunk.buffer.byteLength;
  parentPort.postMessage({ id, type, chunk }, whole ? [chunk.buffer] : []);
}

function stream({ id, file, args, options }) {
  const { input, maxStdout = Infinity, ...rest } = options;
  const child = spawn(file, args, { ...rest, windowsHide: true });
  running.set(id, () => {
    if (options.detached && child.pid !== undefined) process.kill(-child.pid, "SIGTERM");
    else child.kill("SIGTERM");
  });
  let room = maxStdout;
  child.stdout.on("data", (chunk) => {
    if (room <= 0) return;
    room -= chunk.length;
    pass(id, "stdout", chunk);
  });
  child.stderr.on("data", (chunk) => pass(id, "stderr", chunk));
  child.on("error", (error) => parentPort.postMessage({ id, type: "error", error: plain(error) }));
  child.on("close", (code, signal) => {
    running.delete(id);
    parentPort.postMessage({ id, type: "close", code, signal });
  });
  child.stdin.on("error", () => undefined);
  child.stdin.end(input ?? "");
}

function exec({ id, file, args, options }) {
  execFile(file, args, { ...options, windowsHide: true }, (error, stdout, stderr) => {
    parentPort.postMessage({ id, type: "done", error: error && plain(error), stdout, stderr });
  });
}

function next() {
  const job = queue.shift();
  busy = job !== undefined;
  if (!busy) return;
  parentPort.postMessage({ id: job.id, type: "begin" });
  try {
    if (job.kind === "exec") exec(job);
    else stream(job);
  } catch (error) {
    parentPort.postMessage({ id: job.id, type: "error", error: plain(error) });
  }
  setTimeout(next, GAP_MS);
}

parentPort.on("message", (message) => {
  if (message.kill === undefined) {
    queue.push(message);
    if (!busy) next();
    return;
  }
  const waiting = queue.findIndex((job) => job.id === message.kill);
  if (waiting >= 0) {
    queue.splice(waiting, 1);
    parentPort.postMessage({ id: message.kill, type: "close", code: null, signal: "SIGTERM" });
    return;
  }
  try {
    running.get(message.kill)?.();
  } catch {
    // Already gone.
  }
});
`;

/** Starts commands on a thread of their own, or on this one when that thread is not to be had. */
export class CommandThread {
  readonly #pending = new Map<number, Pending>();
  #worker: Worker | undefined;
  #broken: boolean;
  #nextId = 1;

  /** Only Linux forks: macOS and Windows start processes without copying this one. */
  constructor(enabled = process.platform === "linux") {
    this.#broken = !enabled;
  }

  start(file: string, args: string[], options: CommandOptions): Command {
    const id = this.#nextId++;
    const command = new Command(() => this.#worker?.postMessage({ kill: id }));
    const job: Job = { id, kind: "stream", file, args, options: { ...options, env: { ...options.env } } };
    this.#submit({
      job,
      begun: false,
      reply: (message) => command.receive(message),
      direct: () => command.startHere(file, args, options),
    });
    return command;
  }

  /** `execFile`, with the same limits, errors and results. */
  exec(file: string, args: string[], options: ExecOptions, done: ExecDone): void {
    const id = this.#nextId++;
    const job: Job = { id, kind: "exec", file, args, options: { ...options, env: { ...options.env } } };
    this.#submit({
      job,
      begun: false,
      reply: (message) => {
        if (message.type === "done") {
          done(message.error && Object.assign(new Error(message.error.message), message.error), message.stdout, message.stderr);
        } else if (message.type === "error") {
          done(Object.assign(new Error(message.error.message), message.error), "", "");
        }
      },
      direct: () => {
        execFile(file, args, { ...options, windowsHide: true }, done);
      },
    });
  }

  /** End the thread as a crash would; for tests. */
  async stop(): Promise<void> {
    await this.#worker?.terminate();
  }

  #submit(pending: Pending): void {
    const worker = this.#thread();
    if (worker === undefined) {
      pending.direct();
      return;
    }
    // Someone is waiting for this command: the thread keeps the process up until it is done.
    if (this.#pending.size === 0) worker.ref();
    this.#pending.set(pending.job.id, pending);
    worker.postMessage(pending.job);
  }

  #thread(): Worker | undefined {
    if (this.#broken || this.#worker !== undefined) return this.#worker;
    try {
      const worker = new Worker(THREAD_SOURCE, { eval: true, name: "klein-commands", execArgv: [] });
      worker.on("message", (message: Reply) => this.#receive(message));
      // "exit" follows every error.
      worker.on("error", () => undefined);
      worker.on("exit", () => this.#lost());
      worker.unref();
      this.#worker = worker;
    } catch {
      this.#broken = true;
    }
    return this.#worker;
  }

  #receive(message: Reply): void {
    const pending = this.#pending.get(message.id);
    if (pending === undefined) return;
    if (message.type === "begin") {
      pending.begun = true;
      return;
    }
    if (message.type === "close" || message.type === "done" || message.type === "error") {
      this.#pending.delete(message.id);
      if (this.#pending.size === 0) this.#worker?.unref();
    }
    pending.reply(message);
  }

  /** The thread is gone: what it had not begun starts here, the rest has failed. */
  #lost(): void {
    this.#broken = true;
    this.#worker = undefined;
    const left = [...this.#pending.values()];
    this.#pending.clear();
    for (const pending of left) {
      const fail = (message: string) => pending.reply({ id: pending.job.id, type: "error", error: { message } });
      if (pending.begun) {
        fail("the thread running it stopped");
        continue;
      }
      try {
        pending.direct();
      } catch (error) {
        fail((error as Error).message);
      }
    }
  }
}

/** A started command: "stdout" and "stderr" chunks, then "close" with the exit code, or "error" when it could not run. */
export class Command extends EventEmitter<{
  stdout: [Buffer];
  stderr: [Buffer];
  error: [NodeJS.ErrnoException];
  close: [number | null, NodeJS.Signals | null];
}> {
  readonly #killThere: () => void;
  #child: ChildProcess | undefined;
  #detached = false;
  #killed = false;

  constructor(killThere: () => void) {
    super();
    this.#killThere = killThere;
  }

  /** SIGTERM, to the whole group for a detached command. */
  kill(): void {
    this.#killed = true;
    if (this.#child === undefined) return this.#killThere();
    try {
      if (this.#detached && this.#child.pid !== undefined) process.kill(-this.#child.pid, "SIGTERM");
      else this.#child.kill("SIGTERM");
    } catch {
      // Already gone.
    }
  }

  /** @internal */
  receive(message: Reply): void {
    if (message.type === "stdout" || message.type === "stderr") {
      const { buffer, byteOffset, byteLength } = message.chunk;
      this.emit(message.type, Buffer.from(buffer as ArrayBuffer, byteOffset, byteLength));
    } else if (message.type === "close") this.emit("close", message.code, message.signal);
    else if (message.type === "error") this.emit("error", Object.assign(new Error(message.error.message), message.error));
  }

  /** @internal */
  startHere(file: string, args: string[], options: CommandOptions): void {
    if (this.#killed) {
      this.emit("close", null, "SIGTERM");
      return;
    }
    const { input, maxStdout: _, detached = false, ...rest } = options;
    const child = spawn(file, args, { ...rest, detached, windowsHide: true });
    this.#child = child;
    this.#detached = detached;
    child.stdout.on("data", (chunk: Buffer) => this.emit("stdout", chunk));
    child.stderr.on("data", (chunk: Buffer) => this.emit("stderr", chunk));
    child.on("error", (error) => this.emit("error", error));
    child.on("close", (code, signal) => this.emit("close", code, signal));
    // A command that exits before reading its input must not crash the app.
    child.stdin.on("error", () => undefined);
    child.stdin.end(input ?? "");
  }
}

/** The one thread this process starts its short commands on. */
export const commands = new CommandThread();
