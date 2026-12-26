import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { markedProcess } from "../fixtures/marked-process.js";
import {
  AgentDesktop,
  blockingWorkspaces,
  claimDesktopId,
  desktopConfig,
  drawingWorkspace,
  findSpawned,
  hostWindowMove,
  nestedCommand,
  nestedWindowRules,
  parseSize,
  placement,
  releaseDesktopId,
  spawnNested,
} from "../../src/desktop.js";
import { Hypr } from "../../src/hypr.js";
import type { HyprClient, HyprInstance, ShownWorkspaces } from "../../src/hypr.js";
import { luaCall } from "../../src/lua-escape.js";
import { DESKTOP_MARKER, LAUNCH_MARKER, OWNER_MARKER } from "../../src/markers.js";
import { findExecutable, processRef, sleep } from "../../src/proc.js";
import type { Runner, RunResult } from "../../src/proc.js";

const instance = (pid: number, socket: string, n = pid): HyprInstance => ({
  instance: `efb5_${n}_${n}`,
  time: n,
  pid,
  wl_socket: socket,
});

describe("PID discovery", () => {
  it("picks the new instance that carries our marker, whatever its socket", async () => {
    const before = [instance(1975, "wayland-1"), instance(3000, "wayland-2")];
    // Another agent started wayland-3 at the same time; ours took wayland-4.
    const after = [...before, instance(4100, "wayland-3"), instance(4200, "wayland-4")];
    const ours = new Set([4200]);
    expect(await findSpawned(before, after, async (pid) => ours.has(pid))).toEqual(instance(4200, "wayland-4"));
  });

  it("never matches an instance that already existed, even with the marker", async () => {
    const before = [instance(1975, "wayland-1"), instance(3000, "wayland-2")];
    expect(await findSpawned(before, before, async () => true)).toBeUndefined();
  });

  it("ignores a recycled socket name from a dead instance", async () => {
    // wayland-2 belonged to pid 3000 before; now a foreign pid has it.
    const before = [instance(1975, "wayland-1"), instance(3000, "wayland-2")];
    const after = [instance(1975, "wayland-1"), instance(5000, "wayland-2", 7)];
    expect(await findSpawned(before, after, async () => false)).toBeUndefined();
  });
});

describe("the spawn recipe", () => {
  const plan = {
    unset: ["DISPLAY", "HYPRLAND_INSTANCE_SIGNATURE"],
    set: {
      LIBSEAT_BACKEND: "seatd",
      HYPRLAND_NO_SD_VARS: "1",
      HYPRLAND_NO_SD_NOTIFY: "1",
      HYPRLAND_NO_CRASHREPORTER: "1",
      KLEIN_COMPUTER_DESKTOP: "ab12",
    },
  };

  it("execs Hyprland through env with the session stripped and output logged", () => {
    const command = nestedCommand({ env: plan, configPath: "/s/hypr.lua", logPath: "/s/hyprland log", hyprland: "/usr/bin/Hyprland" });
    expect(command).toBe(
      "exec env -u DISPLAY -u HYPRLAND_INSTANCE_SIGNATURE -- LIBSEAT_BACKEND=seatd HYPRLAND_NO_SD_VARS=1 " +
        "HYPRLAND_NO_SD_NOTIFY=1 HYPRLAND_NO_CRASHREPORTER=1 KLEIN_COMPUTER_DESKTOP=ab12 " +
        "/usr/bin/Hyprland --config /s/hypr.lua >'/s/hyprland log' 2>&1",
    );
  });

  it("starts Hyprland with no_new_privs, inside the stripped environment", () => {
    const command = nestedCommand({
      env: { unset: ["DISPLAY"], set: { KLEIN_COMPUTER_DESKTOP: "ab12" } },
      configPath: "/s/hypr.lua",
      logPath: "/s/hyprland.log",
      hyprland: "/usr/bin/Hyprland",
      noNewPrivs: ["/usr/bin/setpriv", "--no-new-privs"],
    });
    expect(command).toBe(
      "exec env -u DISPLAY -- KLEIN_COMPUTER_DESKTOP=ab12 /usr/bin/setpriv --no-new-privs " +
        "/usr/bin/Hyprland --config /s/hypr.lua >/s/hyprland.log 2>&1",
    );
  });

  it("opens the window hidden, unfocused and rendering", () => {
    const rules = nestedWindowRules("special:kleinagent-ab12", 1280, 800);
    expect(rules).toEqual({
      workspace: "special:kleinagent-ab12 silent",
      no_initial_focus: true,
      focus_on_activate: false,
      no_focus: true,
      float: true,
      size: "1280 800",
      render_unfocused: true,
    });
    expect(luaCall("hl.exec_cmd", "exec x", rules)).toContain('workspace = "special:kleinagent-ab12 silent"');
  });

  it("moves a stray host window back by the bare workspace name, without following", async () => {
    const args: string[][] = [];
    const run: Runner = async (_file, argv) => {
      args.push([...argv]);
      return { stdout: Buffer.from("ok"), stderr: "", code: 0 };
    };
    const host = new Hypr("efb5_1_1", { run });
    await host.dispatch("window.move", hostWindowMove("special:kleinagent-ab12", "0x55d0c0ffee"));
    expect(args[0]).toEqual([
      "-i",
      "efb5_1_1",
      "eval",
      'hl.dispatch(hl.dsp.window.move({ workspace = "special:kleinagent-ab12", follow = false, window = "address:0x55d0c0ffee" }))',
    ]);
    // " silent" is exec-rule syntax only; the dispatcher would make it part of the name.
    expect(args[0]!.at(-1)).not.toContain("silent");
  });

  it("finds what the monitors show, by name", async () => {
    const monitors = [
      { name: "DP-1", activeWorkspace: { id: 1, name: "1" }, specialWorkspace: { id: 0, name: "" } },
      { name: "DP-4", activeWorkspace: { id: 4, name: "4" }, specialWorkspace: { id: -98, name: "special:scratchpad" } },
    ];
    const run: Runner = async () => ({ stdout: Buffer.from(JSON.stringify(monitors)), stderr: "", code: 0 });
    const host = new Hypr("efb5_1_1", { run });
    expect(await host.shownWorkspaces()).toEqual({ active: ["1", "4"], special: ["special:scratchpad"] });
    expect(await host.shownSpecialWorkspaces()).toEqual(["special:scratchpad"]);
  });

  it("only offers the measured sizes", () => {
    expect(parseSize("1280x800")).toEqual({ width: 1280, height: 800 });
    expect(parseSize("1920x1080")).toEqual({ width: 1920, height: 1080 });
    expect(() => parseSize("800x600" as never)).toThrow();
  });

  it("writes a bare config with the monitor first", async () => {
    const config = await desktopConfig("1440x900");
    expect(config.split("\n")[0]).toBe('hl.monitor({ output = "", mode = "1440x900", position = "0x0", scale = 1 })');
    expect(config).toContain("animations = { enabled = false }");
    expect(config).toContain("xwayland = { enabled = false }");
    expect(config).toContain("disable_autoreload = true");
    expect(config).not.toMatch(/hl\.exec|exec_cmd|exec-once|hl\.bind|require|dofile/);
  });

  it.skipIf(process.platform !== "linux")("passes Hyprland's own --verify-config", async () => {
    const hyprland = await findExecutable("Hyprland");
    if (!hyprland) return;
    const dir = await mkdtemp(join(tmpdir(), "klein-hypr-"));
    try {
      for (const size of ["1280x800", "1440x900", "1920x1080"] as const) {
        const path = join(dir, `${size}.lua`);
        await writeFile(path, await desktopConfig(size));
        const env = { ...process.env };
        for (const name of ["WAYLAND_DISPLAY", "DISPLAY", "HYPRLAND_INSTANCE_SIGNATURE"]) delete env[name];
        const out = execFileSync(hyprland, ["--verify-config", "--config", path], { env, timeout: 15_000 }).toString();
        expect(out).toContain("config ok");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform !== "linux")("a spawn that goes wrong", () => {
  // A stand-in for the nested compositor under the name Hyprland
  // (the sweep only ends processes called that), carrying the spawn's marker.
  let dir: string;
  let fake: ChildProcess | undefined;
  const marker = { name: DESKTOP_MARKER, value: `t-${randomBytes(4).toString("hex")}` };
  const ok = (stdout = "ok"): RunResult => ({ stdout: Buffer.from(stdout), stderr: "", code: 0 });

  async function startFake(): Promise<number> {
    fake = await markedProcess({ [marker.name]: marker.value }, "Hyprland");
    return fake.pid!;
  }

  const spawnWith = (run: Runner) =>
    spawnNested({
      host: new Hypr("efb5_1_1", { run }),
      configPath: join(dir, "hypr.lua"),
      workspace: "special:kleinagent-t",
      width: 1280,
      height: 800,
      env: { unset: [], set: { [marker.name]: marker.value } },
      marker,
      logPath: join(dir, "hyprland.log"),
      timeoutMs: 2000,
      hypr: { run },
    });

  it("ends what it started when the host's reply is lost", async () => {
    dir = await mkdtemp(join(tmpdir(), "klein-spawn-"));
    try {
      let pid = 0;
      const run: Runner = async (_file, args) => {
        if (args[0] === "instances") return ok("[]");
        // The host ran the command, but hyprctl was killed by its timeout.
        pid = await startFake();
        return { stdout: Buffer.alloc(0), stderr: "", code: null };
      };
      await expect(spawnWith(run)).rejects.toThrow(/hyprctl eval failed/);
      expect(pid).toBeGreaterThan(0);
      // Gone, or a zombie waiting for this process to reap it.
      expect(await processRef(pid)).toBeUndefined();
    } finally {
      fake?.kill("SIGKILL");
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps looking when one listing fails", async () => {
    dir = await mkdtemp(join(tmpdir(), "klein-spawn-"));
    try {
      let pid = 0;
      let listings = 0;
      const run: Runner = async (_file, args) => {
        if (args[0] !== "instances") {
          pid = await startFake();
          return ok();
        }
        listings++;
        if (listings === 1) return ok("[]");
        if (listings === 2) return { stdout: Buffer.alloc(0), stderr: "Couldn't read", code: 1 };
        return ok(JSON.stringify([instance(pid, "wayland-7")]));
      };
      const nested = await spawnWith(run);
      expect(nested).toMatchObject({ pid, socket: "wayland-7" });
      expect(listings).toBeGreaterThanOrEqual(3);
    } finally {
      fake?.kill("SIGKILL");
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("drawing while the user has a special workspace open", () => {
  const own = "special:kleinagent-ab";
  const parking = "kleinagent-ab";

  it("stays on its hidden special workspace while no special workspace is shown", () => {
    expect(drawingWorkspace(own, parking, { active: ["1", "4"], special: [] })).toBe(own);
  });

  it("waits on its hidden regular workspace while one is, which Hyprland 0.56 keeps drawing", () => {
    expect(drawingWorkspace(own, parking, { active: ["1", "4"], special: ["special:scratchpad"] })).toBe(parking);
    expect(drawingWorkspace(own, parking, { active: ["1"], special: ["special:scratchpad", "special:kleinagent-cd"] })).toBe(parking);
  });

  it("stays home while its own special workspace is the one shown (it draws there)", () => {
    expect(drawingWorkspace(own, parking, { active: ["1"], special: [own] })).toBe(own);
  });

  it("goes home once the user lands on its regular workspace, and stays there until the special workspace closes", () => {
    expect(drawingWorkspace(own, parking, { active: ["1", parking], special: ["special:scratchpad"] })).toBe(own);
    expect(drawingWorkspace(own, parking, { active: ["1"], special: ["special:scratchpad"] }, true)).toBe(own);
    expect(drawingWorkspace(own, parking, { active: ["1"], special: ["special:scratchpad"] }, false)).toBe(parking);
  });

  /** One placement of the window on `at`, then what blocks it where it ends up (`moved`: whether the move went through). */
  const place = (at: string, shown: ShownWorkspaces, stayHome: boolean, moved = true, unwatched = false) => {
    const next = placement({ at, own, parking, shown, stayHome, unwatched });
    const now = next.target && moved ? next.target : at;
    return { ...next, blocking: blockingWorkspaces(now, shown), shownToUser: shown.active.includes(now) };
  };
  const scratchpad = "special:scratchpad";

  it("moves its window out of the way and back as the user opens and closes a special workspace", () => {
    let stayHome = false;
    // Nothing special open: home, drawing.
    expect(place(own, { active: ["1"], special: [] }, stayHome)).toEqual({ stayHome: false, blocking: [], shownToUser: false });
    // (1) The scratchpad opens: it waits on its regular workspace and draws.
    let step = place(own, { active: ["1"], special: [scratchpad] }, stayHome);
    expect(step).toEqual({ target: parking, stayHome: false, blocking: [], shownToUser: false });
    // (2) The user lands on that workspace: home, and paused.
    step = place(parking, { active: [parking], special: [scratchpad] }, (stayHome = step.stayHome));
    expect(step).toEqual({ target: own, stayHome: true, blocking: [scratchpad], shownToUser: false });
    // (3) They leave again: it stays home, still paused, so the cycle meets it once.
    step = place(own, { active: ["2"], special: [scratchpad] }, (stayHome = step.stayHome));
    expect(step).toEqual({ stayHome: true, blocking: [scratchpad], shownToUser: false });
    // (4) The scratchpad closes: home, drawing, and the next one parks it again.
    step = place(own, { active: ["2"], special: [] }, (stayHome = step.stayHome));
    expect(step).toEqual({ stayHome: false, blocking: [], shownToUser: false });
    expect(place(own, { active: ["2"], special: [scratchpad] }, step.stayHome).target).toBe(parking);
  });

  it("goes home when the user lands on its regular workspace after it was already parked by an earlier event", () => {
    // Super+Tab held: the event said the user landed there, though by the read they had left.
    expect(place(parking, { active: ["3"], special: [scratchpad] }, true)).toEqual({ target: own, stayHome: true, blocking: [scratchpad], shownToUser: false });
  });

  it("leaves a window that is not on one of its own hidden workspaces where it is", () => {
    // (5) Popped out, or a stray: keepHostWindowHidden's business.
    expect(place("3", { active: ["3"], special: [scratchpad] }, false)).toEqual({ stayHome: false, blocking: [], shownToUser: true });
    expect(place("3", { active: ["1"], special: [] }, false)).toEqual({ stayHome: false, blocking: [], shownToUser: false });
  });

  it("says what still blocks it, or that it is on the user's screen, when the move fails", () => {
    // (6) It could not park: paused by the scratchpad.
    expect(place(own, { active: ["1"], special: [scratchpad] }, false, false)).toMatchObject({ target: parking, blocking: [scratchpad], shownToUser: false });
    // It could not go home while the user is on its regular workspace: on their screen (the desktop then stops as leaked).
    expect(place(parking, { active: [parking], special: [scratchpad] }, false, false)).toMatchObject({ target: own, shownToUser: true });
    // Nor once the special workspace closed while the user was there.
    expect(place(parking, { active: [parking], special: [] }, true, false)).toMatchObject({ target: own, stayHome: false, shownToUser: true });
  });

  it("never parks without the user's say-so, or while nobody needs its frames", () => {
    const shown = { active: ["1"], special: [scratchpad] };
    expect(placement({ at: own, own, parking, shown, stayHome: false, mayPark: false })).toEqual({ stayHome: false });
    // Parked from before (the setting turned off, or its frames no longer wanted): home.
    expect(placement({ at: parking, own, parking, shown, stayHome: false, mayPark: false })).toEqual({ target: own, stayHome: false });
    expect(placement({ at: own, own, parking, shown, stayHome: false, mayPark: true })).toEqual({ target: parking, stayHome: false });
  });

  it("never parks without the host's events, which would send it home", () => {
    expect(place(own, { active: ["1"], special: [scratchpad] }, false, true, true)).toEqual({ stayHome: false, blocking: [scratchpad], shownToUser: false });
    expect(place(parking, { active: ["1"], special: [scratchpad] }, false, true, true)).toEqual({ target: own, stayHome: false, blocking: [scratchpad], shownToUser: false });
  });

  it("is not blocked while its own special workspace is the one shown", () => {
    expect(place(own, { active: ["1"], special: [own] }, false)).toEqual({ stayHome: false, blocking: [], shownToUser: false });
  });
});

describe("desktop ids", () => {
  const freshId = () => `t-${randomBytes(4).toString("hex")}`;
  /** A /proc with nothing in it, so no real process can match. */
  const emptyProc = async () => mkdtemp(join(tmpdir(), "klein-proc-"));

  it("holds an id until its desktop has stopped", async () => {
    const id = freshId();
    const proc = await emptyProc();
    try {
      const claim = await claimDesktopId(id, proc);
      await expect(claimDesktopId(id, proc)).rejects.toThrow(/already running/);
      // Stopping: starts wait for the stop, and only one of them gets the id.
      let finish!: () => void;
      claim.stopped = new Promise<void>((resolve) => {
        finish = () => {
          releaseDesktopId(id, claim);
          resolve();
        };
      });
      let settled = 0;
      const next = [claimDesktopId(id, proc), claimDesktopId(id, proc)].map((p) => p.finally(() => settled++));
      await sleep(30);
      expect(settled).toBe(0);
      finish();
      const results = await Promise.allSettled(next);
      expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
      const winner = results.find((result) => result.status === "fulfilled")!.value;
      // A late release of the old claim does not free the new one.
      releaseDesktopId(id, claim);
      await expect(claimDesktopId(id, proc)).rejects.toThrow(/already running/);
      releaseDesktopId(id, winner);
      releaseDesktopId(id, winner);
      releaseDesktopId(id, await claimDesktopId(id, proc));
    } finally {
      await rm(proc, { recursive: true, force: true });
    }
  });

  it("refuses an id that a running process still carries", async () => {
    const id = freshId();
    const proc = await emptyProc();
    try {
      // Left over from a desktop with that id (another Klein's, or one whose stop failed).
      const dir = join(proc, "4242");
      await mkdir(dir);
      await writeFile(join(dir, "comm"), "Hyprland\n");
      await writeFile(join(dir, "stat"), `4242 (Hyprland) S ${Array.from({ length: 18 }, () => "0").join(" ")} 1000 0\n`);
      await writeFile(join(dir, "environ"), `${DESKTOP_MARKER}=${id}\0${OWNER_MARKER}=7:7\0`);
      await expect(claimDesktopId(id, proc)).rejects.toThrow(/still has running processes \(pid 4242, owner 7:7\)/);
      await rm(dir, { recursive: true });
      // The refusal did not keep the id.
      releaseDesktopId(id, await claimDesktopId(id, proc));
    } finally {
      await rm(proc, { recursive: true, force: true });
    }
  });

  it("checks the id before anything else", async () => {
    await expect(claimDesktopId("../x")).rejects.toThrow(TypeError);
  });
});

describe("waiting for a launch's window", () => {
  const window = (address: string, pid: number) => ({ address, pid, mapped: true }) as HyprClient;

  /** A process carrying `token` as its launch, as an app the desktop started. */
  async function launched(token: string): Promise<ChildProcess> {
    const child = spawn("sleep", ["30"], { env: { ...process.env, [LAUNCH_MARKER]: token }, stdio: "ignore" });
    await new Promise((resolve) => child.once("spawn", resolve));
    return child;
  }

  it.skipIf(process.platform !== "linux")("takes a new window of an earlier launch the app handed this one to", async () => {
    const first = await launched("first");
    const other = await launched("other");
    try {
      const old = window("0xa", first.pid!);
      const handed = window("0xb", first.pid!);
      const unrelated = window("0xc", other.pid!);
      let clients = [old, unrelated];
      // waitForWindow only needs the desktop's windows and its idle clock.
      const desktop = { clients: async () => clients, touch: () => {} };
      const wait = (options?: Parameters<AgentDesktop["waitForWindow"]>[2]) =>
        AgentDesktop.prototype.waitForWindow.call(desktop as unknown as AgentDesktop, { token: "second" }, 300, options);
      await expect(wait()).rejects.toThrow(/did not open a window/);
      // A window that was open before the launch is not its window.
      await expect(wait({ also: ["first"], except: new Set(["0xa", "0xc"]) })).rejects.toThrow(/did not open a window/);
      clients = [old, unrelated, handed];
      expect(await wait({ also: ["first"], except: new Set(["0xa", "0xc"]) })).toBe(handed);
    } finally {
      first.kill();
      other.kill();
    }
  });
});
