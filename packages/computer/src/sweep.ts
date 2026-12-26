// What a Klein that ended without cleaning up (SIGKILLed, crashed, the
// machine lost power mid-session) leaves behind: its agent desktops' runtime
// dirs in $XDG_RUNTIME_DIR/klein-computer (the private bus socket, the apps'
// runtime dir), their nested Hyprlands' instance dirs, their TMPDIRs, the
// throwaway agent profiles of its chats and its bridge socket. Its
// supervisor ends the processes, but nothing removes the files, which pile
// up in the user's small runtime tmpfs, and in a throwaway profile, the
// logins the agent made. The next Klein sweeps them at startup.
//
// Each is judged by the owner recorded with it, a pid and that process's
// start time, so a dead Klein's pid recycled by some other process does not
// keep its files forever. Nothing a live process may still use is touched:
// a desktop's files stay while any process carries its marker, a profile's
// while any process has it as HOME, and what is not recorded yet is left
// alone for a minute. A desktop id is held while its files are judged and
// removed, so a desktop of this Klein starting with it waits.

import { lstat, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { withDesktopId } from "./desktop.js";
import { profileHome, readProfileOwner, realRuntimeDir, removeTmpDirs } from "./isolation.js";
import { isDesktopId, readDesktopRecord } from "./markers.js";
import { isAlive, liveStartTime, processStartTime } from "./proc.js";
import { ownerAlive, reapOrphans, removeInstanceDir, scanEnv } from "./reaper.js";
import type { ReapOptions } from "./reaper.js";

/** Something not recorded yet (a desktop's runtime dir, a TMPDIR, a profile) is being made right now, for this long at most. */
const UNRECORDED_GRACE_MS = 60_000;

/** A desktop's TMPDIR: klein-computer-<id>-XXXXXX (see privateTmpDir). Ids contain "-", the suffix does not. */
const TMP_DIR = /^klein-computer-([a-z0-9][a-z0-9-]*)-[A-Za-z0-9]{6}$/;

/** A directory of this user's, or undefined. */
async function ownDir(path: string) {
  const info = await lstat(path).catch(() => undefined);
  return info?.isDirectory() && info.uid === process.getuid?.() ? info : undefined;
}

/**
 * Bridge sockets: <kind>-<pid>-<start time>.sock (<kind>-<pid>.sock from
 * older Kleins), the kind being the server's: computer, threads, visualize, sites, ui, checklist.
 */
const SOCKET_NAME = /^(?:computer|threads|visualize|sites|ui|checklist)-(\d+)(?:-(\d+))?\.sock$/;

/** Which server a bridge socket is for. */
export type BridgeKind = "computer" | "threads" | "visualize" | "sites" | "ui" | "checklist";

/** The name of the bridge socket of process `pid`, pinned to its start time when it has one. */
export async function bridgeSocketName(pid = process.pid, procRoot = "/proc", kind: BridgeKind = "computer"): Promise<string> {
  const start = await processStartTime(pid, procRoot);
  return start === undefined ? `${kind}-${pid}.sock` : `${kind}-${pid}-${start}.sock`;
}

/**
 * Removes the bridge sockets in `dir` ($XDG_RUNTIME_DIR/klein) whose Klein
 * is gone: its pid not running, or running a later process than the one that
 * made it. Returns the names removed.
 */
export async function sweepBridgeSockets(dir: string, procRoot = "/proc"): Promise<string[]> {
  const removed: string[] = [];
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const match = SOCKET_NAME.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    const start = match[2];
    if (start === undefined) {
      // No start time to check (an older Klein's, or a system without /proc): only a pid that is gone counts.
      if ((await liveStartTime(pid, procRoot)) !== undefined || (procRoot === "/proc" && isAlive(pid))) continue;
    } else if ((await liveStartTime(pid, procRoot)) === start) continue;
    await rm(join(dir, name), { force: true });
    removed.push(name);
  }
  return removed;
}

export interface SweepOptions extends Pick<ReapOptions, "kill" | "alive" | "graceMs"> {
  /** The real runtime dir (default $XDG_RUNTIME_DIR). */
  runtimeDir?: string;
  /** Where desktops' TMPDIRs are (default the system temp dir). */
  tmpRoot?: string;
  /** The agent profiles, whose throwaway ones (fresh-*) are swept; none when not given. */
  homesDir?: string;
  procRoot?: string;
}

export interface SweepResult {
  /** Desktops whose processes were ended (their owner had died, and their supervisor with it). */
  reaped: string[];
  /** Desktops whose files were removed. */
  desktops: string[];
  /** TMPDIRs removed whose desktop left no other trace. */
  tmpDirs: string[];
  /** Throwaway agent profiles removed. */
  profiles: string[];
  /** Bridge sockets removed. */
  sockets: string[];
}

/**
 * Cleans up after Klein processes that are gone: first the agent desktops
 * still running without an owner (its supervisor died with it), then the
 * files of every desktop whose owner is gone and that nothing runs any
 * more, TMPDIRs no desktop accounts for, throwaway profiles nothing uses,
 * then dead Kleins' bridge sockets.
 */
export async function sweepStale(options: SweepOptions = {}): Promise<SweepResult> {
  const runtimeDir = options.runtimeDir ?? realRuntimeDir();
  const tmpRoot = options.tmpRoot ?? tmpdir();
  const procRoot = options.procRoot ?? "/proc";
  const reaped = await reapOrphans({
    procRoot,
    ...(options.kill ? { kill: options.kill } : {}),
    ...(options.alive ? { alive: options.alive } : {}),
    ...(options.graceMs !== undefined ? { graceMs: options.graceMs } : {}),
  });
  const root = join(runtimeDir, "klein-computer");
  const desktops: string[] = [];
  for (const id of await readdir(root).catch(() => [] as string[])) {
    if (!isDesktopId(id)) continue;
    const dir = join(root, id);
    if (!(await ownDir(dir))) continue;
    // Held meanwhile: a desktop of this Klein starting with the id (a chat's id is fixed) waits for it,
    // and none of it may be running anywhere (a live process carries its marker), or the claim fails.
    const removed = await withDesktopId(
      id,
      async () => {
        // Read once the id is held: a start that came first has rewritten it.
        const info = await ownDir(dir);
        if (!info) return false;
        const record = await readDesktopRecord(dir);
        if (record ? await ownerAlive(record.owner, procRoot) : Date.now() - info.mtimeMs < UNRECORDED_GRACE_MS) return false;
        if (record?.hyprland) await removeInstanceDir(runtimeDir, record.hyprland.instance, record.hyprland.pid, procRoot);
        if (record?.tmpDir) await removeRecordedTmpDir(record.tmpDir, id);
        await removeTmpDirs(tmpRoot, id);
        await rm(dir, { recursive: true, force: true });
        return true;
      },
      procRoot,
    );
    if (removed) desktops.push(id);
  }
  const tmpDirs = await sweepTmpDirs({ tmpRoot, runtimeDir, procRoot });
  const profiles = options.homesDir === undefined ? [] : await sweepFreshProfiles(options.homesDir, procRoot);
  const sockets = await sweepBridgeSockets(join(runtimeDir, "klein"), procRoot);
  return { reaped: reaped.desktops, desktops: desktops.sort(), tmpDirs, profiles, sockets: sockets.sort() };
}

/** A TMPDIR a record names, if it is one: a klein-computer-<id>-XXXXXX directory of this user's. */
async function removeRecordedTmpDir(path: string, id: string): Promise<void> {
  const match = TMP_DIR.exec(basename(path));
  if (match?.[1] !== id || !(await ownDir(path))) return;
  await removeTmpDirs(dirname(path), id);
}

/**
 * Removes the desktop TMPDIRs under `tmpRoot` that no desktop accounts for:
 * no runtime dir of that id (whose record decides, see sweepStale), nothing
 * running with its marker, and older than a desktop start. A Klein killed
 * and then a logout (which empties $XDG_RUNTIME_DIR, not /tmp) leaves those;
 * so does a killed GUI test run. Returns the names removed.
 */
export async function sweepTmpDirs(options: { tmpRoot?: string; runtimeDir?: string; procRoot?: string } = {}): Promise<string[]> {
  const tmpRoot = options.tmpRoot ?? tmpdir();
  const root = join(options.runtimeDir ?? realRuntimeDir(), "klein-computer");
  const procRoot = options.procRoot ?? "/proc";
  const removed: string[] = [];
  for (const name of await readdir(tmpRoot).catch(() => [] as string[])) {
    const id = TMP_DIR.exec(name)?.[1];
    if (id === undefined || !isDesktopId(id)) continue;
    const info = await ownDir(join(tmpRoot, name));
    if (!info || Date.now() - info.mtimeMs < UNRECORDED_GRACE_MS) continue;
    const gone = await withDesktopId(
      id,
      async () => {
        if (await lstat(join(root, id)).then(() => true, () => false)) return false;
        await rm(join(tmpRoot, name), { recursive: true, force: true });
        return true;
      },
      procRoot,
    );
    if (gone) removed.push(name);
  }
  return removed.sort();
}

/**
 * Removes the throwaway agent profiles (fresh-*) in `homesDir` that nothing
 * uses: a chat deletes its own when it closes, but not when Klein is
 * killed, and Settings does not list them. The profiles are shared by every
 * Klein of the user (a dev build, another data dir), so one whose recorded
 * owner still runs stays (its chat may launch there again), as does one that
 * any live process has as HOME, and one with no owner made in the last
 * minute (a launch under way). Returns the names removed.
 */
export async function sweepFreshProfiles(homesDir: string, procRoot = "/proc"): Promise<string[]> {
  const removed: string[] = [];
  for (const name of await readdir(homesDir).catch(() => [] as string[])) {
    if (!name.startsWith("fresh-")) continue;
    let home: ReturnType<typeof profileHome>;
    try {
      home = profileHome(homesDir, name);
    } catch {
      continue;
    }
    const info = await ownDir(home.root);
    if (!info) continue;
    // The Klein whose chat made it removes it itself.
    const owner = await readProfileOwner(home.root);
    if (owner === undefined ? Date.now() - info.mtimeMs < UNRECORDED_GRACE_MS : await ownerAlive(owner, procRoot)) continue;
    if ((await scanEnv("HOME", home.home, procRoot)).length > 0) continue;
    await rm(home.root, { recursive: true, force: true });
    removed.push(name);
  }
  return removed.sort();
}
