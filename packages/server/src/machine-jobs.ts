import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { setPriority } from "node:os";
import type { CommandArtifact, CommandRequest, CommandResult, CommandSummary } from "@klein-kit/protocol";
import { OpError } from "./op-error.js";

const MAX_LOG = 256 * 1024;
const MAX_RECORDS = 100;
const MAX_ARTIFACT = 16 * 1024 ** 2;
const MAX_TIMEOUT = 24 * 60 * 60_000;
const ID = /^[a-zA-Z0-9_-]{8,100}$/;

/** Keep Klein credentials and Electron control flags out of jobs and terminals. */
export function commandEnvironment() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(KLEIN_|ELECTRON_|NODE_OPTIONS$)/i.test(key)) delete env[key];
  return env;
}

function check(test: unknown, message: string): asserts test {
  if (!test) throw new OpError("BAD_REQUEST", message);
}

function checkPath(name: string) {
  check(typeof name === "string" && name.length > 0 && name.length < 4096 && !isAbsolute(name) &&
    !/[\x00-\x1f:\\]/.test(name) && !name.split("/").some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git"),
    "Choose a relative artifact file inside the project.");
}

type Job = {
  key: string;
  result: CommandResult;
  terminal?: Promise<void>;
  cancel?: (reason: "canceled" | "timed-out") => void;
};

function exposed(result: CommandResult): CommandResult {
  return { ...result, artifacts: [...result.artifacts] };
}

interface JobsOptions {
  directory?: string;
  /** Resolve and enforce the host's own restrictions on every access. */
  resolve: (cwd: string) => Promise<string>;
  /** Hold one slot through spawn, including parallel requests from different sockets. */
  reserve: () => Promise<() => void>;
}

/**
 * Owns the child independently of the socket that started it. The write-ahead
 * record prevents a reconnect or a restart from re-running an ambiguous command.
 */
export class MachineJobs {
  #entries = new Map<string, Job>();
  #pending = new Map<string, Promise<Job>>();
  #closed = false;
  #loading: Promise<void> | undefined;
  #writes = Promise.resolve();

  constructor(private readonly options: JobsOptions) {}

  get active(): number {
    let n = 0;
    for (const job of this.#entries.values()) if (job.result.status === "running") n++;
    return n;
  }

  #ready(): Promise<void> {
    return this.#loading ??= this.#load();
  }

  async #load() {
    const dir = this.options.directory;
    if (!dir) return;
    const data = await readFile(join(dir, "jobs.json"), "utf8").catch((error) => {
      if (error.code === "ENOENT") return "[]";
      throw error;
    });
    for (const { key, result } of JSON.parse(data) as Job[]) {
      if (result.status === "running") {
        result.status = "interrupted";
        result.output += "\nThe host restarted. Verify the outcome before retrying.";
      }
      this.#entries.set(result.id, { key, result });
    }
  }

  #save() {
    const dir = this.options.directory;
    if (!dir) return Promise.resolve();
    const write = this.#writes.then(async () => {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const temporary = join(dir, randomUUID() + ".tmp");
      const data = [...this.#entries.values()].map(({ key, result }) => ({ key, result }));
      try {
        await writeFile(temporary, JSON.stringify(data), { mode: 0o600, flag: "wx" });
        await rename(temporary, join(dir, "jobs.json"));
      } finally {
        await rm(temporary, { force: true }).catch(() => {});
      }
    });
    this.#writes = write.catch(() => {});
    return write;
  }

  async run(request: CommandRequest): Promise<CommandResult> {
    check(typeof request?.id === "string" && ID.test(request.id), "Invalid job id.");
    check(typeof request.command === "string" && request.command.trim() && !request.command.includes("\0") && request.command.length <= 64_000,
      "Enter a command of up to 64,000 characters.");
    check(typeof request.cwd === "string" && isAbsolute(request.cwd), "Choose an absolute working directory.");
    const { id, command, timeoutMs = 30 * 60_000, artifacts = [] } = request;
    check(Number.isSafeInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= MAX_TIMEOUT, "Timeout must be between 1 ms and 24 hours.");
    check(Array.isArray(artifacts) && artifacts.length <= 16, "Choose at most 16 artifact files.");
    for (const name of artifacts) checkPath(name);
    await this.#ready();
    const cwd = await this.options.resolve(request.cwd);
    const key = createHash("sha256").update(JSON.stringify([cwd, command, timeoutMs, artifacts])).digest("hex");
    let work = this.#pending.get(id);
    if (!work) {
      const existing = this.#entries.get(id);
      work = existing ? Promise.resolve(existing) : this.#start({ id, command, cwd, artifacts, timeoutMs }, key);
      this.#pending.set(id, work);
    }
    try {
      const job = await work;
      check(key === job.key, "This job id already belongs to a different command.");
      return exposed(job.result);
    } finally {
      if (this.#pending.get(id) === work) this.#pending.delete(id);
    }
  }

  async #start({ id, cwd, command, artifacts, timeoutMs }: Required<CommandRequest>, key: string): Promise<Job> {
    const release = await this.options.reserve();
    try {
      check(!this.#closed, "The command host has stopped.");
      for (const [old, job] of this.#entries) {
        if (this.#entries.size < MAX_RECORDS) break;
        if (job.result.status !== "running") this.#entries.delete(old);
      }
      check(this.#entries.size < MAX_RECORDS, "Too many active commands.");
      const result: CommandResult = {
        id, cwd, executable: /^\s*([\w./+-]{1,64})(?:\s|$)/.exec(command)?.[1] ?? "shell",
        startedAt: Date.now(), status: "running", artifacts: [...artifacts], output: "", truncated: false,
      };
      const job: Job = { key, result };
      this.#entries.set(id, job);
      try {
        await this.#save();
        await this.options.resolve(cwd);
        check(!this.#closed, "The command host has stopped.");
        this.#spawn(job, command, timeoutMs);
      } catch (error) {
        result.status = "failed";
        result.endedAt = Date.now();
        result.output = error instanceof Error ? error.message : "Could not launch the command.";
        await this.#save().catch(() => {});
        throw error;
      }
      return job;
    } finally { release(); }
  }

  #spawn(job: Job, command: string, timeoutMs: number) {
    const { result } = job;
    const windows = process.platform === "win32";
    const env = commandEnvironment();
    // Let Node apply cmd.exe's /s /c quoting. Passing command as a normal
    // argv entry escapes its nested quotes and can turn a script into a no-op.
    const child = spawn(command, {
      shell: windows ? "cmd.exe" : "/bin/sh",
      cwd: result.cwd, env, detached: !windows, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    });
    if (child.pid) try { setPriority(child.pid, 10); } catch { /* already stopped, or unsupported */ }
    const append = (data: string) => {
      result.output += data;
      if (result.output.length > MAX_LOG) {
        result.truncated = true;
        result.output = result.output.slice(-MAX_LOG);
      }
    };
    child.stdout.setEncoding("utf8").on("data", append);
    child.stderr.setEncoding("utf8").on("data", append);
    const kill = (force: boolean) => {
      if (!child.pid) return;
      try {
        if (windows) {
          const tree = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
          tree.on("error", () => child.kill());
        } else process.kill(-child.pid, force ? "SIGKILL" : "SIGTERM");
      } catch { /* already gone */ }
    };
    let reason: "canceled" | "timed-out" | undefined;
    let forceTimer: NodeJS.Timeout | undefined;
    job.cancel = (why) => {
      if (reason) return;
      reason = why;
      kill(false);
      forceTimer = setTimeout(() => {
        kill(true);
        child.stdout.destroy();
        child.stderr.destroy();
      }, 1500);
      forceTimer.unref();
    };
    const timer = setTimeout(() => job.cancel?.("timed-out"), timeoutMs);
    timer.unref();
    job.terminal = new Promise<void>((resolve) => {
      child.once("error", (error) => append(error.message));
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        clearTimeout(forceTimer);
        delete job.cancel;
        if (code !== null) result.exitCode = code;
        if (signal) append(`\nStopped by ${signal}.`);
        result.status = reason ?? (code === 0 ? "completed" : "failed");
        result.endedAt = Date.now();
        void this.#save().catch(() => append("\nCould not save this result to disk.")).finally(resolve);
      });
    });
  }

  async #lookup(id: string): Promise<Job> {
    await this.#ready();
    const job = await this.#pending.get(id) ?? this.#entries.get(id);
    if (!job) throw new OpError("NOT_FOUND", "No such command on this machine.");
    await this.options.resolve(job.result.cwd);
    return job;
  }

  async get(id: string, waitMs = 0): Promise<CommandResult> {
    check(Number.isFinite(waitMs) && waitMs >= 0 && waitMs <= 15_000, "Wait must be at most 15 seconds.");
    const job = await this.#lookup(id);
    if (waitMs && job.terminal && job.result.status === "running") {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([job.terminal, new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs); })]);
      clearTimeout(timer);
    }
    return exposed(job.result);
  }

  async list(): Promise<CommandSummary[]> {
    await this.#ready();
    const list = await Promise.all([...this.#entries.values()].reverse().map(async ({ result }) => {
      try {
        await this.options.resolve(result.cwd);
        const { output, truncated, ...summary } = exposed(result);
        return summary;
      } catch { return undefined; }
    }));
    return list.filter((item) => item !== undefined);
  }

  async cancel(id: string): Promise<CommandResult> {
    const job = await this.#lookup(id);
    job.cancel?.("canceled");
    await job.terminal;
    return exposed(job.result);
  }

  async artifact(id: string, name: string): Promise<CommandArtifact> {
    const { result } = await this.#lookup(id);
    checkPath(name);
    check(result.status !== "running" && result.artifacts.includes(name), "This artifact is not available.");
    const root = await realpath(result.cwd);
    const path = await realpath(join(root, name));
    const sub = relative(root, path);
    check(sub !== ".." && !sub.startsWith(".." + sep) && !isAbsolute(sub) && !sub.split(sep).includes(".git"), "Artifact outside project.");
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = await file.stat();
      check(stat.isFile() && stat.size <= MAX_ARTIFACT, "Choose a regular file of at most 16 MiB.");
      const buffer = Buffer.alloc(stat.size);
      const { bytesRead } = await file.read(buffer);
      check(bytesRead === stat.size, "The artifact changed. Try again.");
      return { name, data: buffer.toString("base64") };
    } finally { await file.close(); }
  }

  async close() {
    this.#closed = true;
    await Promise.allSettled(this.#pending.values());
    await Promise.all([...this.#entries.values()].map((job) => {
      job.cancel?.("canceled");
      return job.terminal;
    }));
    await this.#writes;
  }
}
