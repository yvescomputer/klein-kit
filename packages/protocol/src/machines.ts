import type { ProviderId, UsageWindow } from "@klein-kit/core";

/** Limits on accepting *new* background work, evaluated by the target host. */
export interface MachineBudget {
  /** No concurrent task limit when omitted. */
  maxTasks?: number;
  maxCpuPercent?: number;
  reserveMemoryGB?: number;
  minBatteryPercent?: number;
  onlyIdle?: boolean;
  paused?: boolean;
  /** Start hour inclusive, end exclusive, in the host's clock. Can span midnight. */
  hours?: [number, number];
  /** Pause when a locally configured application is running. Never report process names. */
  pauseApps?: string[];
}

export interface MachineGpu {
  name: string;
  totalMB?: number;
  freeMB?: number;
  utilization?: number;
}

export type MachinePressure = "available" | "busy" | "overloaded";
export type ThermalState = "nominal" | "fair" | "serious" | "critical" | "unknown";

export interface MachineHealth {
  sampledAt: number;
  platform: string;
  arch: string;
  cpus: number;
  cpuPercent?: number;
  load1?: number;
  memoryTotal: number;
  memoryAvailable: number;
  swapUsed?: number;
  swapTotal?: number;
  memoryStallPercent?: number;
  batteryPercent?: number;
  onBattery?: boolean;
  lowPower?: boolean;
  thermal?: ThermalState;
  idleSeconds?: number;
  gpus?: MachineGpu[];
  pressure: MachinePressure;
  reasons: string[];
  agents: number;
  commands: number;
  /** Zero when blocked, Number.MAX_SAFE_INTEGER when unlimited (v1 requires a finite number). */
  slots: number;
  blocked?: string;
  /** Capabilities actually permitted by the operator and current mode policy. */
  compute: boolean;
  specialties: string[];
  tools: string[];
}

/** Minimal usage data. Account names, credentials, logs and billing stay on the host. */
export interface MachineLimit {
  provider: ProviderId;
  windows: UsageWindow[];
  state: string;
  fetchedAt: number;
}

export interface CommandRequest {
  /** Opaque client-generated id, reused on reconnect. */
  id: string;
  cwd: string;
  command: string;
  timeoutMs?: number;
  /** Only these relative file names can be downloaded as results. */
  artifacts?: string[];
}

export interface CommandSummary {
  id: string;
  cwd: string;
  executable: string;
  status: "running" | "completed" | "failed" | "timed-out" | "canceled" | "interrupted";
  startedAt: number;
  endedAt?: number;
  exitCode?: number;
  artifacts: string[];
}
export interface CommandResult extends CommandSummary {
  /** Bounded combined stdout/stderr tail. */
  output: string;
  truncated: boolean;
}

export interface CommandArtifact {
  name: string;
  data: string;
}

export interface TerminalSize {
  cols: number;
  rows: number;
}

/**
 * Output of a terminal opened with `stream`, as it comes. The server sends no
 * more than {@link TERMINAL_WINDOW} characters ahead of what the client said
 * it used. `exitCode` or `error` is the last thing it says about it.
 */
export interface TerminalOutputFrame {
  t: "term";
  /** What `terminal.open` answered as `stream`. */
  n: number;
  data: string;
  exitCode?: number;
  error?: string;
}

/** From the client, without a reply: what was typed, and how much output it used since it last said so. */
export interface TerminalInputFrame {
  t: "term";
  n: number;
  data?: string;
  used?: number;
}

/** UTF-16 units of output that may be on their way or unread. */
export const TERMINAL_WINDOW = 256 * 1024;
/** A client says what it used at least this often, in UTF-16 units: with less unsaid the server never waits for it. */
export const TERMINAL_USED_EVERY = 8 * 1024;
/** A server closes a stream it hasn't heard of for three times this long, ms. Anything sent about it counts. */
export const TERMINAL_ALIVE_MS = 15_000;

/** A shell belongs to the authenticated socket that opened it. Reads wait for
 * output, giving the renderer control over how fast it consumes the stream. */
export interface TerminalOps {
  /** `stream` (with the `terminal-stream` capability): output arrives as {@link TerminalOutputFrame} and isn't read. */
  "terminal.open": { params: TerminalSize & { cwd?: string; stream?: boolean }; result: { id: string; shell: string; cwd: string; stream?: number } };
  "terminal.read": { params: { id: string }; result: { data: string; exitCode?: number } };
  "terminal.write": { params: { id: string; data: string }; result: {} };
  "terminal.resize": { params: TerminalSize & { id: string }; result: {} };
  "terminal.close": { params: { id: string }; result: {} };
}

export interface MachineOps extends WorkspaceOps, TerminalOps {
  "machine.status": { params: Record<string, never>; result: MachineHealth };
  "machine.limits": { params: Record<string, never>; result: MachineLimit[] };
  "command.run": { params: CommandRequest; result: CommandResult };
  "command.get": { params: { id: string; waitMs?: number }; result: CommandResult };
  "command.list": { params: Record<string, never>; result: CommandSummary[] };
  "command.cancel": { params: { id: string }; result: CommandResult };
  "command.artifact": { params: { id: string; name: string }; result: CommandArtifact };
}

/** What is in a project now, separate from its identity or connection. */
export interface WorkingCopyInfo {
  head?: string;
  branch?: string;
  tree?: string;
  dirty: number;
}

export interface WorkspaceSnapshot {
  tree: string;
  /** Optional basis at the receiver. The pack omits objects already there. */
  basis?: string;
  head?: string;
  branch?: string;
  omitted: number;
  bytes: number;
  /** Present when the pack must be read in chunks. */
  transfer?: string;
  /** Individually approved ignored files, outside the Git object database. */
  extras?: WorkspaceFile[];
}

/** One file that travels beside the snapshot, never through Git. */
export interface WorkspaceFile {
  path: string;
  /** Base64. */
  data: string;
}

/** A chat's or command's own Git worktree, in the host's private folder. */
export interface IsolatedWorkspace {
  id: string;
  cwd: string;
  branch: string;
  base: string;
  tree: string;
  createdAt: number;
  project?: string;
}

export interface WorkspaceReview {
  from: string;
  to: string;
  files: string[];
  conflicts: string[];
  patch: string;
  truncated: boolean;
  commits?: string[];
}

export interface WorkspaceOps {
  "workspace.files": { params: { cwd: string; path: string }; result: { entries: { name: string; folder: boolean }[]; truncated: boolean } };
  "workspace.file": { params: { cwd: string; path: string; offset: number }; result: { data: string; size: number; modified: number } };
  "workspace.info": { params: { cwd: string }; result: WorkingCopyInfo };
  "workspace.capture": {
    params: { cwd: string; basis?: string; extras?: string[] };
    result: WorkspaceSnapshot;
  };
  "workspace.read": { params: { transfer: string; offset: number }; result: { data: string } };
  "workspace.drop": { params: { transfer: string }; result: Record<string, never> };
  "workspace.write": { params: { transfer: string; offset: number; data: string }; result: { offset: number } };
  "workspace.checkout": {
    params: { project?: string; snapshot: WorkspaceSnapshot; cached?: string };
    result: IsolatedWorkspace;
  };
  /** Put approved files into a worktree that exists already. One that is there is kept. */
  "workspace.add": { params: { id: string; files: WorkspaceFile[] }; result: { added: string[] } };
  /** Copy what a snapshot of `cwd` on the same host leaves out: files that look like secrets, and the ignored ones the .gitignore-style patterns pick. */
  "workspace.copy": { params: { id: string; cwd: string; patterns: string[] }; result: { copied: string[]; failed: string[] } };
  "workspace.list": { params: { id?: string }; result: IsolatedWorkspace[] };
  "workspace.review": { params: { id: string }; result: WorkspaceReview };
  "workspace.discard": { params: { id: string }; result: Record<string, never> };
  "workspace.import": { params: { cwd: string; snapshot: WorkspaceSnapshot; from: string }; result: WorkspaceReview };
  "workspace.apply": { params: { cwd: string; from: string; to: string }; result: WorkspaceReview };
}
