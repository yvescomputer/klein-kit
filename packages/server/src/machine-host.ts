import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import type { MachineHealth } from "@klein-kit/protocol";
import { WorkspaceHost } from "./workspace-host.js";
import { MachineJobs } from "./machine-jobs.js";
import { MachineTerminals } from "./machine-terminals.js";
import { MachineMonitor, type MachineOptions } from "./machine-monitor.js";
import { OpError } from "./op-error.js";
import { resolveCwd, type SessionPolicy } from "./policy.js";

/** One host per workspace, shared by all controlling clients. */
export class MachineHost {
  readonly monitor: MachineMonitor;
  readonly jobs: MachineJobs;
  readonly terminals: MachineTerminals;
  readonly workspaces: WorkspaceHost;
  #reserved: Set<symbol>;
  #allowFullAuto: boolean;

  constructor(
    readonly options: MachineOptions,
    private readonly activeAgents: () => number,
    private readonly policy: SessionPolicy = { projects: undefined, permissionModes: undefined, log: () => {} },
  ) {
    this.#allowFullAuto = policy.permissionModes?.includes("full-auto") ?? true;
    this.#reserved = options.reservations ?? new Set();
    this.monitor = new MachineMonitor(options);
    this.workspaces = new WorkspaceHost(this, !!policy.projects);
    if (policy.projects) policy.workspaceRoot = (cwd, roots) => this.workspaces.allowedRoot(cwd, roots);
    this.jobs = new MachineJobs({
      ...(options.directory && { directory: options.directory }),
      resolve: (cwd) => this.resolve(cwd),
      reserve: () => this.reserve(),
    });
    this.terminals = new MachineTerminals({
      resolve: async (cwd) => this.resolve(cwd ?? await resolveCwd(this.policy, undefined) ?? homedir()),
      reserve: () => this.reserve(),
      enabled: () => this.enabled,
    });
  }

  get enabled() {
    return this.options.allowCompute?.() === true && this.#allowFullAuto &&
      (this.policy.permissionModes?.includes("full-auto") ?? true);
  }

  requireCompute() {
    if (!this.enabled) throw new OpError("BAD_REQUEST", "Enable background compute on this host and allow full-auto to use this feature.");
    return this;
  }

  async resolve(cwd: string) {
    this.requireCompute();
    if (typeof cwd !== "string" || !isAbsolute(cwd)) throw new OpError("BAD_REQUEST", "Choose an absolute project path.");
    const dir = await resolveCwd(this.policy, cwd);
    if (!dir || !(await stat(dir)).isDirectory()) throw new OpError("BAD_REQUEST", "Choose a project folder.");
    return realpath(dir);
  }

  get agents() { return this.activeAgents() + (this.options.otherAgents?.() ?? 0); }
  get activeCommands() { return this.jobs.active + this.terminals.active; }
  get commands() { return this.activeCommands + (this.options.otherCommands?.() ?? 0); }

  status(): Promise<MachineHealth> {
    return this.monitor.status(this.agents + this.#reserved.size, this.commands, this.enabled);
  }

  async reserve() {
    this.requireCompute();
    const status = await this.status();
    this.requireCompute();
    // Sampled pressure may be shared. Count instantaneous reservations again
    // after the await so simultaneous clients can't grab the last slot twice.
    const cap = this.options.budget?.().maxTasks ?? Math.min(status.cpus, 8);
    if (!status.slots || this.#reserved.size + this.agents + this.commands >= cap) {
      throw new OpError("BAD_REQUEST", status.blocked ?? "Task limit reached");
    }
    const token = Symbol();
    this.#reserved.add(token);
    return () => { this.#reserved.delete(token); };
  }
}
