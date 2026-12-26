import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { claimDesktopId, releaseDesktopId, withDesktopId } from "../../src/desktop.js";
import { removeInstanceDir } from "../../src/reaper.js";
import { readDesktopRecord, writeDesktopRecord } from "../../src/markers.js";
import { bridgeSocketName, sweepBridgeSockets, sweepFreshProfiles, sweepStale } from "../../src/sweep.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function temp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

interface FakeProcess {
  pid: number;
  start: number;
  env?: Record<string, string>;
}

/** A /proc lookalike: <pid>/{environ,comm,stat}. */
async function fakeProc(processes: FakeProcess[]): Promise<string> {
  const root = await temp("klein-proc-");
  for (const p of processes) {
    const dir = join(root, String(p.pid));
    await mkdir(dir);
    await writeFile(join(dir, "comm"), "klein\n");
    await writeFile(join(dir, "stat"), `${p.pid} (klein) S ${Array.from({ length: 18 }, () => "0").join(" ")} ${p.start} 0\n`);
    if (p.env) await writeFile(join(dir, "environ"), Object.entries(p.env).map(([k, v]) => `${k}=${v}\0`).join(""));
  }
  return root;
}

const exists = (path: string) => stat(path).then(
  () => true,
  () => false,
);

const INSTANCE = (n: number) => `0123abcd_1791262809_${n}`;

/** A desktop's runtime dir as a Klein made it, plus the files of it elsewhere. */
async function desktop(runtime: string, tmp: string, id: string, owner: string | undefined, hyprland?: { instance: string; pid: number }) {
  const dir = join(runtime, "klein-computer", id);
  await mkdir(join(dir, "rt"), { recursive: true });
  await writeFile(join(dir, "bus"), "");
  if (owner !== undefined) await writeDesktopRecord(dir, { owner, ...(hyprland ? { hyprland } : {}) });
  await mkdir(join(tmp, `klein-computer-${id}-Ab12Cd`));
  if (hyprland) {
    await mkdir(join(runtime, "hypr", hyprland.instance), { recursive: true });
    await writeFile(join(runtime, "hypr", hyprland.instance, "hyprland.log"), "");
  }
  return dir;
}

// Klein Computer runs on Linux; these need POSIX owners and modes.
describe.skipIf(process.platform === "win32")("sweeping up after a Klein that was killed", () => {
  it("removes a dead owner's desktops, with their Hyprland's dir and TMPDIR, and keeps everything still in use", async () => {
    const runtime = await temp("klein-rt-");
    const tmp = await temp("klein-tmp-");
    // 4242 is a live Klein; 77 runs a desktop app whose Klein (5151) is gone.
    const proc = await fakeProc([
      { pid: 4242, start: 1000 },
      { pid: 77, start: 50, env: { KLEIN_COMPUTER_DESKTOP: "busy", KLEIN_COMPUTER_OWNER: "5151:1" } },
    ]);
    const dead = await desktop(runtime, tmp, "dead", "5151:1", { instance: INSTANCE(1), pid: 6000 });
    // The live Klein's pid, but a later process: a recycled pid does not keep a dead Klein's files.
    const recycled = await desktop(runtime, tmp, "recycled", "4242:999");
    const live = await desktop(runtime, tmp, "live", "4242:1000", { instance: INSTANCE(2), pid: 6001 });
    const busy = await desktop(runtime, tmp, "busy", "5151:1");
    // No record yet: a desktop starting right now, unless it is older than that could be.
    const starting = await desktop(runtime, tmp, "starting", undefined);
    const old = await desktop(runtime, tmp, "old", undefined);
    await utimes(old, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));
    // Not Klein's.
    await mkdir(join(runtime, "klein-computer", "Not An Id"));
    await writeFile(join(runtime, "klein-computer", "file"), "");

    const signals: number[] = [];
    const result = await sweepStale({ runtimeDir: runtime, tmpRoot: tmp, procRoot: proc, alive: () => false, kill: (pid) => signals.push(pid), graceMs: 0 });

    expect(result.desktops).toEqual(["dead", "old", "recycled"]);
    for (const dir of [dead, recycled, old]) expect(await exists(dir), dir).toBe(false);
    for (const dir of [live, busy, starting]) expect(await exists(dir), dir).toBe(true);
    expect(await exists(join(runtime, "hypr", INSTANCE(1)))).toBe(false);
    expect(await exists(join(runtime, "hypr", INSTANCE(2)))).toBe(true);
    expect((await readdir(tmp)).sort()).toEqual(["klein-computer-busy-Ab12Cd", "klein-computer-live-Ab12Cd", "klein-computer-starting-Ab12Cd"]);
    expect(await exists(join(runtime, "klein-computer", "Not An Id"))).toBe(true);
    expect(await exists(join(runtime, "klein-computer", "file"))).toBe(true);
    // The orphan was reaped (here nothing is really running, so nothing was signalled), and its files stay while it runs.
    expect(result.reaped).toEqual(["busy"]);
    expect(signals).toEqual([]);
  });

  it("removes a recorded TMPDIR under another temp dir, and TMPDIRs whose desktop left nothing else", async () => {
    const runtime = await temp("klein-rt-");
    const tmp = await temp("klein-tmp-");
    const elsewhere = await temp("klein-tmp-");
    const proc = await fakeProc([{ pid: 77, start: 50, env: { KLEIN_COMPUTER_DESKTOP: "running" } }]);
    // Its Klein ran with another TMPDIR than this one.
    const dir = join(runtime, "klein-computer", "moved");
    await mkdir(dir, { recursive: true });
    const recorded = join(elsewhere, "klein-computer-moved-Xy12Zw");
    await mkdir(recorded);
    await writeDesktopRecord(dir, { owner: "5151:1", tmpDir: recorded });
    // A record may name anything: only a desktop TMPDIR of that id is removed.
    const other = join(runtime, "klein-computer", "liar");
    await mkdir(other, { recursive: true });
    await mkdir(join(elsewhere, "keep-me"));
    await writeDesktopRecord(other, { owner: "5151:1", tmpDir: join(elsewhere, "keep-me") });
    // No runtime dir left (a logout emptied $XDG_RUNTIME_DIR): only TMPDIRs.
    const old = new Date(Date.now() - 120_000);
    for (const name of ["klein-computer-orphan-Ab12Cd", "klein-computer-running-Ab12Cd", "klein-computer-fresh-Ab12Cd", "klein-computer-a-b-Ab12Cd"]) {
      await mkdir(join(tmp, name));
      if (name !== "klein-computer-fresh-Ab12Cd") await utimes(join(tmp, name), old, old);
    }
    await mkdir(join(tmp, "klein-computer-notanid"));

    const result = await sweepStale({ runtimeDir: runtime, tmpRoot: tmp, procRoot: proc, alive: () => false, kill: () => {}, graceMs: 0 });
    expect(result.desktops).toEqual(["liar", "moved"]);
    expect(await exists(recorded)).toBe(false);
    expect(await exists(join(elsewhere, "keep-me"))).toBe(true);
    // Something of "running" still runs; "fresh" may be a desktop starting right now.
    expect(result.tmpDirs).toEqual(["klein-computer-a-b-Ab12Cd", "klein-computer-orphan-Ab12Cd"]);
    expect((await readdir(tmp)).sort()).toEqual(["klein-computer-fresh-Ab12Cd", "klein-computer-notanid", "klein-computer-running-Ab12Cd"]);
  });

  it("leaves a desktop id this Klein holds, and makes a start of it wait while it sweeps one", async () => {
    const runtime = await temp("klein-rt-");
    const tmp = await temp("klein-tmp-");
    const proc = await fakeProc([]);
    const held = await desktop(runtime, tmp, "held", "5151:1");
    const claim = await claimDesktopId("held", proc);
    try {
      const result = await sweepStale({ runtimeDir: runtime, tmpRoot: tmp, procRoot: proc, alive: () => false, kill: () => {}, graceMs: 0 });
      expect(result.desktops).toEqual([]);
      expect(await exists(held)).toBe(true);
    } finally {
      releaseDesktopId("held", claim);
    }
    // A start that comes while the id is swept gets it once the sweep is done.
    let open!: () => void;
    const sweeping = withDesktopId("held", () => new Promise<string>((resolve) => (open = () => resolve("swept"))), proc);
    let started = false;
    const start = claimDesktopId("held", proc).then((claim) => {
      started = true;
      return claim;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(started).toBe(false);
    open();
    expect(await sweeping).toBe("swept");
    releaseDesktopId("held", await start);
    expect(started).toBe(true);
    // An id in use is not swept at all.
    const busy = await claimDesktopId("held", proc);
    expect(await withDesktopId("held", async () => "swept", proc)).toBeUndefined();
    releaseDesktopId("held", busy);
  });

  it("removes throwaway profiles nothing uses", async () => {
    const homes = await temp("klein-homes-");
    const old = new Date(Date.now() - 120_000);
    for (const name of ["fresh-0a1b2c3d4e5f", "fresh-111111111111", "fresh-222222222222", "chromium"]) {
      await mkdir(join(homes, name, "home"), { recursive: true });
      if (name !== "fresh-222222222222") await utimes(join(homes, name), old, old);
    }
    // An app of another Klein still runs on this one.
    const proc = await fakeProc([{ pid: 77, start: 50, env: { HOME: join(homes, "fresh-111111111111", "home") } }]);
    expect(await sweepFreshProfiles(homes, proc)).toEqual(["fresh-0a1b2c3d4e5f"]);
    // In use, made a moment ago (a launch under way), and a persistent profile all stay.
    expect((await readdir(homes)).sort()).toEqual(["chromium", "fresh-111111111111", "fresh-222222222222"]);
    expect((await sweepStale({ runtimeDir: await temp("klein-rt-"), tmpRoot: await temp("klein-tmp-"), homesDir: homes, procRoot: await fakeProc([]), alive: () => false, kill: () => {}, graceMs: 0 })).profiles).toEqual([
      "fresh-111111111111",
    ]);
  });

  it("leaves a throwaway profile to the Klein that made it while that one runs", async () => {
    const homes = await temp("klein-homes-");
    const old = new Date(Date.now() - 120_000);
    // Another Klein's chat made the first; the agent closed the app, the chat goes on. The second's Klein is gone.
    for (const [name, owner] of [["fresh-aaaaaaaaaaaa", "77:50"], ["fresh-bbbbbbbbbbbb", "88:60"]] as const) {
      await mkdir(join(homes, name, "home"), { recursive: true });
      await writeFile(join(homes, name, "klein-owner"), `${owner}\n`);
      if (name === "fresh-aaaaaaaaaaaa") await utimes(join(homes, name), old, old);
    }
    const proc = await fakeProc([{ pid: 77, start: 50 }, { pid: 88, start: 61 }]);
    // A dead owner's goes at once, without the minute a launch under way gets.
    expect(await sweepFreshProfiles(homes, proc)).toEqual(["fresh-bbbbbbbbbbbb"]);
    expect(await readdir(homes)).toEqual(["fresh-aaaaaaaaaaaa"]);
  });

  it("removes dead Kleins' bridge sockets, by pid and start time", async () => {
    const dir = await temp("klein-sock-");
    const proc = await fakeProc([{ pid: 4242, start: 1000 }]);
    for (const name of [
      "computer-4242-1000.sock",
      "computer-4242-999.sock",
      "computer-5151-1.sock",
      "computer-4242.sock",
      "computer-5151.sock",
      "threads-4242-1000.sock",
      "threads-5151-1.sock",
      "other.sock",
    ]) {
      await writeFile(join(dir, name), "");
    }
    expect((await sweepBridgeSockets(dir, proc)).sort()).toEqual([
      "computer-4242-999.sock",
      "computer-5151-1.sock",
      "computer-5151.sock",
      "threads-5151-1.sock",
    ]);
    expect((await readdir(dir)).sort()).toEqual(["computer-4242-1000.sock", "computer-4242.sock", "other.sock", "threads-4242-1000.sock"]);
    expect(await bridgeSocketName(4242, proc)).toBe("computer-4242-1000.sock");
    expect(await bridgeSocketName(5151, proc)).toBe("computer-5151.sock");
    expect(await bridgeSocketName(4242, proc, "threads")).toBe("threads-4242-1000.sock");
  });

  it("never removes an instance dir whose own lock names a live process, or the user's compositor's", async () => {
    const runtime = await temp("klein-rt-");
    const proc = await fakeProc([{ pid: 4242, start: 1000 }]);
    const instance = (n: number) => join(runtime, "hypr", INSTANCE(n));
    for (const n of [1, 2, 3]) await mkdir(instance(n), { recursive: true });
    // A record could name any instance; this one's lock says it is running.
    await writeFile(join(instance(1), "hyprland.lock"), "4242\nwayland-1\n");
    await removeInstanceDir(runtime, INSTANCE(1), 6000, proc);
    expect(await exists(instance(1))).toBe(true);
    // Its lock names a process that is gone.
    await writeFile(join(instance(2), "hyprland.lock"), "6000\nwayland-3\n");
    await removeInstanceDir(runtime, INSTANCE(2), 6000, proc);
    expect(await exists(instance(2))).toBe(false);
    const host = process.env.HYPRLAND_INSTANCE_SIGNATURE;
    process.env.HYPRLAND_INSTANCE_SIGNATURE = INSTANCE(3);
    cleanups.push(async () => {
      if (host === undefined) delete process.env.HYPRLAND_INSTANCE_SIGNATURE;
      else process.env.HYPRLAND_INSTANCE_SIGNATURE = host;
    });
    await removeInstanceDir(runtime, INSTANCE(3), 6000, proc);
    expect(await exists(instance(3))).toBe(true);
  });

  it("reads back what it wrote, and nothing that is not a record", async () => {
    const dir = await temp("klein-rec-");
    expect(await readDesktopRecord(dir)).toBeUndefined();
    await writeDesktopRecord(dir, { owner: "1:2", hyprland: { instance: INSTANCE(1), pid: 3 } });
    expect(await readDesktopRecord(dir)).toEqual({ owner: "1:2", hyprland: { instance: INSTANCE(1), pid: 3 } });
    expect((await stat(join(dir, "owner.json"))).mode & 0o777).toBe(0o600);
    await writeFile(join(dir, "owner.json"), '{"owner":3,"hyprland":{"instance":"x"}}');
    expect(await readDesktopRecord(dir)).toBeUndefined();
    await writeFile(join(dir, "owner.json"), '{"owner":"1:2","hyprland":{"instance":"x"}}');
    expect(await readDesktopRecord(dir)).toEqual({ owner: "1:2" });
  });
});
