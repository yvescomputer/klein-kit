// Finds and ends agent desktops whose Klein is gone. A desktop's processes
// all carry KLEIN_COMPUTER_DESKTOP (and KLEIN_COMPUTER_OWNER) in their
// environment; nothing without that marker is ever signalled, so other
// agents' nested Hyprlands and the user's own processes are safe. Only this
// user's processes are visible (/proc/<pid>/environ is private), which is
// also exactly the set Klein could have started.

import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { DESKTOP_MARKER, OWNER_MARKER, parseOwner } from "./markers.js";
import { isAlive, isRunning, liveStartTime, readEnviron, signal, sleep } from "./proc.js";
import type { ProcessRef } from "./proc.js";

export interface MarkedProcess extends ProcessRef {
  desktop: string;
  owner: string | undefined;
  /** The executable name (/proc/<pid>/comm), e.g. "Hyprland". */
  comm: string;
}

/** Every process of this user that belongs to an agent desktop. */
export async function scanMarked(procRoot = "/proc"): Promise<MarkedProcess[]> {
  return scanEnv(DESKTOP_MARKER, undefined, procRoot);
}

/**
 * Every running process whose environment has `name` (set to `value`, when
 * given). `desktop` is the variable's value; for DESKTOP_MARKER that is the
 * desktop id.
 */
export async function scanEnv(name: string, value?: string, procRoot = "/proc"): Promise<MarkedProcess[]> {
  let entries: string[];
  try {
    entries = await readdir(procRoot);
  } catch {
    return [];
  }
  const found: MarkedProcess[] = [];
  await Promise.all(
    entries
      .filter((entry) => /^\d+$/.test(entry))
      .map(async (entry) => {
        const pid = Number(entry);
        const env = await readEnviron(pid, procRoot);
        const marker = env?.get(name);
        if (!marker || (value !== undefined && marker !== value)) return;
        const [comm, start] = await Promise.all([
          readFile(join(procRoot, entry, "comm"), "utf8").catch(() => ""),
          liveStartTime(pid, procRoot),
        ]);
        if (start === undefined) return;
        found.push({ pid, start, desktop: marker, owner: env?.get(OWNER_MARKER), comm: comm.trim() });
      }),
  );
  return found.sort((a, b) => a.pid - b.pid);
}

/**
 * The running processes that have `home` as HOME: the apps using an agent
 * profile, of any Klein. `desktop` is the agent desktop each runs on (its
 * DESKTOP_MARKER), undefined for a process of none.
 */
export async function profileUsers(home: string, procRoot = "/proc"): Promise<Array<{ pid: number; desktop: string | undefined }>> {
  const found = await scanEnv("HOME", home, procRoot);
  return Promise.all(found.map(async ({ pid }) => ({ pid, desktop: (await readEnviron(pid, procRoot))?.get(DESKTOP_MARKER) })));
}

/** Whether the Klein process named by an owner token is still the same, running process. */
export async function ownerAlive(token: string | undefined, procRoot = "/proc"): Promise<boolean> {
  const owner = token === undefined ? undefined : parseOwner(token);
  if (!owner) return false;
  const start = await liveStartTime(owner.pid, procRoot);
  if (start === undefined) return false;
  return owner.start === undefined || owner.start === start;
}

export interface ReapOptions {
  procRoot?: string;
  /** Only processes of these desktops (default: every desktop with a dead owner). */
  desktops?: readonly string[];
  /** Also reap desktops whose owner is alive (used by stop() for its own desktop). */
  includeLive?: boolean;
  /** Only processes carrying exactly this owner token. */
  owner?: string;
  graceMs?: number;
  kill?: (pid: number, sig: NodeJS.Signals) => void;
  alive?: (pid: number) => boolean;
}

export interface ReapResult {
  desktops: string[];
  killed: number[];
}

/**
 * Ends orphaned agent desktops: compositors first (their apps lose their
 * display and exit on their own), then whatever is left, then SIGKILL after a
 * grace period. Removing a dead desktop's host window also removes its
 * special:kleinagent-<id> workspace, so the user's compositor needs no other
 * cleanup.
 */
export async function reapOrphans(options: ReapOptions = {}): Promise<ReapResult> {
  const procRoot = options.procRoot ?? "/proc";
  const kill = options.kill ?? signal;
  const alive = options.alive ?? isAlive;
  const marked = await scanMarked(procRoot);
  const owners = new Map<string, boolean>();
  const victims: MarkedProcess[] = [];
  for (const entry of marked) {
    if (options.desktops && !options.desktops.includes(entry.desktop)) continue;
    if (options.owner !== undefined && entry.owner !== options.owner) continue;
    if (!options.includeLive) {
      const key = entry.owner ?? "";
      if (!owners.has(key)) owners.set(key, await ownerAlive(entry.owner, procRoot));
      if (owners.get(key)) continue;
    }
    victims.push(entry);
  }
  if (victims.length === 0) return { desktops: [], killed: [] };

  // Every signal goes to the process that was scanned, never to a pid that
  // was recycled since: each one is checked again right before it is sent.
  const send = async (entries: readonly MarkedProcess[], sig: NodeJS.Signals) => {
    for (const entry of entries) {
      if (alive(entry.pid) && (await isRunning(entry, procRoot))) kill(entry.pid, sig);
    }
  };
  const compositors = victims.filter((entry) => entry.comm === "Hyprland");
  await send(compositors, "SIGTERM");
  if (compositors.length > 0) await waitGone(compositors, alive, 1000);
  await send(victims, "SIGTERM");
  await waitGone(victims, alive, options.graceMs ?? 2000);
  await send(victims, "SIGKILL");
  return {
    desktops: [...new Set(victims.map((entry) => entry.desktop))].sort(),
    killed: victims.map((entry) => entry.pid),
  };
}

async function waitGone(processes: readonly MarkedProcess[], alive: (pid: number) => boolean, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (processes.some((entry) => alive(entry.pid)) && Date.now() < deadline) await sleep(25);
}

/**
 * Removes the runtime directory a dead nested Hyprland leaves behind in
 * $XDG_RUNTIME_DIR/hypr (it keeps its log there after SIGTERM, and a SIGKILL
 * leaves its sockets too). Only the named instance's directory, and only once
 * nothing runs it: neither `pid` (a zombie that its host has not reaped yet
 * counts as gone) nor the process its own lock file names. The user's own
 * compositor's is never removed, whatever `instance` and `pid` say.
 */
export async function removeInstanceDir(runtimeDir: string, instance: string, pid: number, procRoot = "/proc"): Promise<void> {
  if (!/^[A-Za-z0-9]*_[0-9]+_[0-9]+$/.test(instance) || instance === process.env.HYPRLAND_INSTANCE_SIGNATURE) return;
  if ((await liveStartTime(pid, procRoot)) !== undefined) return;
  const dir = join(runtimeDir, "hypr", instance);
  // hyprland.lock: the instance's pid, then its socket name.
  const locked = Number((await readFile(join(dir, "hyprland.lock"), "utf8").catch(() => "")).split("\n")[0]);
  if (Number.isInteger(locked) && locked > 0 && (await liveStartTime(locked, procRoot)) !== undefined) return;
  await rm(dir, { recursive: true, force: true });
}
