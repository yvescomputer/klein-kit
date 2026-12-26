import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertDesktopId, ownerToken, parseOwner } from "../../src/markers.js";
import { ownerAlive, reapOrphans, scanEnv, scanMarked } from "../../src/reaper.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

interface FakeProcess {
  pid: number;
  comm: string;
  env?: Record<string, string>;
  start?: number;
  /** /proc/<pid>/stat state; "Z" for a zombie. */
  state?: string;
}

/** A /proc lookalike: <pid>/{environ,comm,stat}. */
async function fakeProc(processes: FakeProcess[]): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "klein-proc-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "self"));
  for (const p of processes) await writeProcess(root, p);
  return root;
}

async function writeProcess(root: string, p: FakeProcess): Promise<void> {
  const dir = join(root, String(p.pid));
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "comm"), `${p.comm}\n`);
  const fields = [p.state ?? "S", ...Array.from({ length: 18 }, () => "0"), String(p.start ?? 1000), "0"];
  // comm with spaces and parens must not shift the fields.
  await writeFile(join(dir, "stat"), `${p.pid} (${p.comm} (x) y) ${fields.join(" ")}\n`);
  if (p.env) {
    await writeFile(join(dir, "environ"), Object.entries(p.env).map(([k, v]) => `${k}=${v}\0`).join(""));
  }
}

function killer(initiallyAlive: number[]) {
  const alive = new Set(initiallyAlive);
  const signals: Array<[number, NodeJS.Signals]> = [];
  return {
    signals,
    alive: (pid: number) => alive.has(pid),
    kill: (pid: number, sig: NodeJS.Signals) => {
      signals.push([pid, sig]);
      alive.delete(pid);
    },
  };
}

describe("markers", () => {
  it("validates desktop ids", () => {
    for (const ok of ["a", "3f2a9c01", "chat-12"]) expect(() => assertDesktopId(ok)).not.toThrow();
    for (const bad of ["", "-a", "A", "a b", "a/b", "a".repeat(33), 'x"y']) expect(() => assertDesktopId(bad)).toThrow();
  });

  it("parses owner tokens", () => {
    expect(parseOwner("42:9001")).toEqual({ pid: 42, start: "9001" });
    expect(parseOwner("42")).toEqual({ pid: 42 });
    expect(parseOwner("x")).toBeUndefined();
  });

  it("names this process by pid and start time", async () => {
    const root = await fakeProc([{ pid: 77, comm: "klein", start: 12345 }]);
    expect(await ownerToken(77, root)).toBe("77:12345");
    expect(await ownerToken(78, root)).toBe("78");
  });
});

describe("reaper", () => {
  const procs: FakeProcess[] = [
    // Klein, alive.
    { pid: 300, comm: "electron", start: 77 },
    // Desktop A: owner 1 is gone.
    { pid: 100, comm: "Hyprland", env: { KLEIN_COMPUTER_DESKTOP: "a", KLEIN_COMPUTER_OWNER: "1:5" } },
    { pid: 101, comm: "foot", env: { KLEIN_COMPUTER_DESKTOP: "a", KLEIN_COMPUTER_OWNER: "1:5" } },
    // Desktop B: owned by the live Klein.
    { pid: 200, comm: "Hyprland", env: { KLEIN_COMPUTER_DESKTOP: "b", KLEIN_COMPUTER_OWNER: "300:77" } },
    // Desktop C: its owner's pid was recycled by another process.
    { pid: 400, comm: "dbus-daemon", env: { KLEIN_COMPUTER_DESKTOP: "c", KLEIN_COMPUTER_OWNER: "300:76" } },
    // Somebody else's nested Hyprland and an unrelated process: never touched.
    { pid: 500, comm: "Hyprland", env: { WAYLAND_DISPLAY: "wayland-3" } },
    { pid: 600, comm: "zsh", env: { KLEIN_COMPUTER_DESKTOP: "" } },
  ];

  it("finds marked processes only", async () => {
    const root = await fakeProc(procs);
    expect((await scanMarked(root)).map((p) => [p.pid, p.desktop, p.comm])).toEqual([
      [100, "a", "Hyprland"],
      [101, "a", "foot"],
      [200, "b", "Hyprland"],
      [400, "c", "dbus-daemon"],
    ]);
  });

  it("knows a live owner from a dead or recycled one", async () => {
    const root = await fakeProc(procs);
    expect(await ownerAlive("300:77", root)).toBe(true);
    expect(await ownerAlive("300:76", root)).toBe(false);
    expect(await ownerAlive("1:5", root)).toBe(false);
    expect(await ownerAlive(undefined, root)).toBe(false);
  });

  it("ends orphaned desktops, compositors first, and spares live ones", async () => {
    const root = await fakeProc(procs);
    const k = killer([100, 101, 200, 400, 500, 600]);
    const result = await reapOrphans({ procRoot: root, kill: k.kill, alive: k.alive, graceMs: 50 });
    expect(result.desktops).toEqual(["a", "c"]);
    expect(result.killed.sort()).toEqual([100, 101, 400]);
    expect(k.signals[0]).toEqual([100, "SIGTERM"]);
    expect(k.signals.map(([pid]) => pid)).not.toContain(200);
    expect(k.signals.map(([pid]) => pid)).not.toContain(500);
    expect(k.signals.map(([pid]) => pid)).not.toContain(600);
  });

  it("escalates to SIGKILL for processes that ignore SIGTERM", async () => {
    const root = await fakeProc(procs);
    const alive = new Set([101]);
    const signals: Array<[number, NodeJS.Signals]> = [];
    await reapOrphans({
      procRoot: root,
      desktops: ["a"],
      graceMs: 50,
      alive: (pid) => alive.has(pid),
      kill: (pid, sig) => {
        signals.push([pid, sig]);
        if (sig === "SIGKILL") alive.delete(pid);
      },
    });
    expect(signals).toContainEqual([101, "SIGKILL"]);
  });

  it("never signals a pid that was recycled after the scan", async () => {
    const root = await fakeProc(procs);
    // foot (101) exits while its compositor goes down, and an unrelated
    // process gets its pid before the next round of signals.
    const alive = new Set([100, 101]);
    const signals: Array<[number, NodeJS.Signals]> = [];
    await reapOrphans({
      procRoot: root,
      desktops: ["a"],
      graceMs: 50,
      alive: (pid) => alive.has(pid),
      kill: (pid, sig) => {
        signals.push([pid, sig]);
        if (pid !== 100) return;
        alive.delete(100);
        const stat = ["S", ...Array.from({ length: 18 }, () => "0"), "99999", "0"].join(" ");
        writeFileSync(join(root, "101", "stat"), `101 (firefox) ${stat}\n`);
        writeFileSync(join(root, "101", "environ"), "HOME=/home/user\0");
      },
    });
    expect(signals).toEqual([[100, "SIGTERM"]]);
  });

  it("finds processes by any marker and value", async () => {
    const root = await fakeProc([
      { pid: 10, comm: "Hyprland", env: { KLEIN_COMPUTER_TEST_HOST: "t1" } },
      { pid: 11, comm: "Hyprland", env: { KLEIN_COMPUTER_TEST_HOST: "t2" } },
      { pid: 12, comm: "Hyprland", env: { KLEIN_COMPUTER_TEST_HOST: "t1" }, state: "Z" },
    ]);
    expect((await scanEnv("KLEIN_COMPUTER_TEST_HOST", "t1", root)).map((p) => [p.pid, p.start])).toEqual([[10, "1000"]]);
    expect((await scanEnv("KLEIN_COMPUTER_TEST_HOST", undefined, root)).map((p) => p.pid)).toEqual([10, 11]);
    expect(await scanMarked(root)).toEqual([]);
  });

  it("can end a live desktop by id and owner (stop)", async () => {
    const root = await fakeProc(procs);
    const k = killer([200]);
    const result = await reapOrphans({ procRoot: root, desktops: ["b"], owner: "300:77", includeLive: true, kill: k.kill, alive: k.alive });
    expect(result.killed).toEqual([200]);
    const none = await reapOrphans({ procRoot: root, desktops: ["b"], owner: "999:1", includeLive: true, kill: k.kill, alive: k.alive });
    expect(none.killed).toEqual([]);
  });
});
