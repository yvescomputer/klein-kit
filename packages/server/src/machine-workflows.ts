import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTaskState } from "@klein-kit/core";
import type { WorkflowSnapshot } from "@klein-kit/protocol";
import type { MachineHost } from "./machine-host.js";
import { OpError } from "./op-error.js";

interface RecordEntry { cwd: string; snapshot: WorkflowSnapshot }
const MAX_RESULTS = 100;
const MAX_OUTPUT = 64 * 1024;
const clipped = (text: string, limit: number) => text.length > limit ? "…\n" + text.slice(-limit) : text;

/** Live event buffers expire quickly. Retain only a bounded summary, with no
 * provider session, tool inputs, turn transcript or personal account details. */
function compact(input: WorkflowSnapshot): WorkflowSnapshot {
  const { workflowId, seq, status, startedAt, result } = input;
  const goal = clipped(input.goal, 2048);
  const summary: WorkflowSnapshot = {
    workflowId, seq, startedAt, status, goal, name: clipped(input.name, 256),
    ...(input.error && { error: clipped(input.error, 4096) }),
  };
  if (result) {
    const taskState = createTaskState(goal);
    taskState.status = result.taskState.status;
    const steps = Object.values(result.results);
    const limit = Math.max(1, Math.floor(MAX_OUTPUT / Math.max(1, steps.length)));
    const results = Object.fromEntries(steps.map(({ stepId, status, attempts, provider, output, error }) => [stepId, {
      stepId, status, attempts, output: clipped(output, limit), turns: [],
      ...(provider && { provider }), ...(error && { error: clipped(error, Math.min(limit, 2048)) }),
    }]));
    summary.result = { status: result.status, taskState, results };
  }
  return summary;
}

export class BackgroundWorkflows {
  #closed = false;
  #loading?: Promise<void>;
  #writes = Promise.resolve();
  #records = new Map<string, RecordEntry>();
  constructor(readonly machine: MachineHost, readonly log: (message: string) => void) {}

  async #load() {
    const dir = this.machine.options.directory;
    if (!dir) return;
    const file = join(dir, "workflow-results.json");
    const data = await readFile(file, "utf8").catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return "[]";
    });
    const saved = JSON.parse(data) as RecordEntry[];
    if (!Array.isArray(saved)) throw new Error("Invalid saved workflow results.");
    for (const { cwd, snapshot } of saved) {
      if (snapshot.status === "running") {
        snapshot.status = "failed";
        snapshot.error = "The worker restarted before saving the result. Inspect the copy before repeating any completed actions.";
      }
      this.#records.set(snapshot.workflowId, { cwd, snapshot });
    }
  }

  async get(id: string): Promise<WorkflowSnapshot | undefined> {
    this.machine.requireCompute();
    await (this.#loading ??= this.#load());
    const entry = this.#records.get(id);
    if (!entry || entry.snapshot.status === "running") return undefined;
    // Recheck policy after changing the server's allowed projects.
    await this.machine.resolve(entry.cwd);
    return entry.snapshot;
  }

  async begin(id: string, cwd: string | undefined, name: string, goal: string) {
    if (!cwd || !/^[a-zA-Z0-9_-]{8,100}$/.test(id)) throw new OpError("BAD_REQUEST", "Choose a project and a unique background workflow id.");
    const root = await this.machine.resolve(cwd);
    await (this.#loading ??= this.#load());
    if (this.#closed) throw new OpError("CONNECTION_LOST", "Worker is closing.");
    if (this.#records.has(id)) throw new OpError("BAD_REQUEST", "The workflow was already submitted. Reattach to the same id.");
    for (const [key, record] of this.#records) {
      if (this.#records.size < MAX_RESULTS) break;
      if (record.snapshot.status !== "running") this.#records.delete(key);
    }
    if (this.#records.size >= MAX_RESULTS) throw new OpError("BAD_REQUEST", "Too many active workflows.");
    const snapshot = compact({ workflowId: id, status: "running", seq: 0, startedAt: Date.now(), name, goal });
    this.#records.set(id, { cwd: root, snapshot });
    try { await this.#save(); }
    catch (e) { this.#records.delete(id); throw e; }
  }

  finish = (snapshot: WorkflowSnapshot) => {
    if (this.#closed) return;
    const entry = this.#records.get(snapshot.workflowId);
    if (!entry) return;
    entry.snapshot = compact(snapshot);
    void this.#save().catch(() => this.log("Could not save a background workflow result."));
  };

  #save() {
    const dir = this.machine.options.directory;
    if (!dir) return Promise.resolve();
    const writing = this.#writes.then(async () => {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const target = join(dir, "workflow-results.json");
      const temp = target + "." + randomUUID();
      try {
        await writeFile(temp, JSON.stringify([...this.#records.values()]), { flag: "wx", mode: 0o600 });
        await rename(temp, target);
      } finally { await rm(temp, { force: true }).catch(() => {}); }
    });
    this.#writes = writing.catch(() => {});
    return writing;
  }

  close() { this.#closed = true; return this.#writes; }
}
