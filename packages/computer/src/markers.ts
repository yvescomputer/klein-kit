import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { processStartTime } from "./proc.js";

/**
 * Set on every process of an agent desktop (the nested Hyprland, everything
 * launched in it, and its private bus). The value is the desktop id. The
 * reaper and stop() find a desktop's processes by it, and it is the only
 * thing that makes a process Klein's to kill.
 */
export const DESKTOP_MARKER = "KLEIN_COMPUTER_DESKTOP";

/** Which Klein process owns the desktop: "<pid>:<start time>" (see ownerToken). */
export const OWNER_MARKER = "KLEIN_COMPUTER_OWNER";

/** Set per launch so a window can be traced back to the launch that made it. */
export const LAUNCH_MARKER = "KLEIN_COMPUTER_LAUNCH";

const DESKTOP_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

export function isDesktopId(id: string): boolean {
  return DESKTOP_ID.test(id);
}

/** Desktop ids end up in workspace names, paths and env values. */
export function assertDesktopId(id: string): void {
  if (!isDesktopId(id)) throw new TypeError(`invalid desktop id ${JSON.stringify(id)} (a-z, 0-9, -; at most 32)`);
}

/**
 * This process as an owner: its pid plus its start time, so the reaper can
 * tell a live owner from a recycled pid.
 */
export async function ownerToken(pid = process.pid, procRoot = "/proc"): Promise<string> {
  const start = await processStartTime(pid, procRoot);
  return start === undefined ? String(pid) : `${pid}:${start}`;
}

export function parseOwner(token: string): { pid: number; start?: string } | undefined {
  const match = /^(\d+)(?::(\d+))?$/.exec(token);
  if (!match) return undefined;
  return match[2] === undefined ? { pid: Number(match[1]) } : { pid: Number(match[1]), start: match[2] };
}

/** In each desktop's runtime dir: who owns it, and its TMPDIR and nested Hyprland once they exist. */
export const DESKTOP_RECORD = "owner.json";

/** What a later Klein needs to clean up after a desktop whose Klein was killed (see sweep.ts). */
export interface DesktopRecord {
  /** The owning Klein's token, "<pid>:<start time>" (see ownerToken). */
  owner: string;
  /** The desktop's TMPDIR, which need not be under the sweeping Klein's temp dir. */
  tmpDir?: string;
  hyprland?: { instance: string; pid: number };
}

export async function writeDesktopRecord(runtimeDir: string, record: DesktopRecord): Promise<void> {
  await writeFile(join(runtimeDir, DESKTOP_RECORD), `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

/** The record in a desktop's runtime dir, or undefined when there is none (or it is not one). */
export async function readDesktopRecord(runtimeDir: string): Promise<DesktopRecord | undefined> {
  try {
    const value = JSON.parse(await readFile(join(runtimeDir, DESKTOP_RECORD), "utf8")) as Partial<DesktopRecord> | null;
    if (!value || typeof value.owner !== "string") return undefined;
    const hyprland = value.hyprland;
    return {
      owner: value.owner,
      ...(typeof value.tmpDir === "string" ? { tmpDir: value.tmpDir } : {}),
      ...(hyprland && typeof hyprland.instance === "string" && Number.isInteger(hyprland.pid)
        ? { hyprland: { instance: hyprland.instance, pid: hyprland.pid } }
        : {}),
    };
  } catch {
    return undefined;
  }
}
