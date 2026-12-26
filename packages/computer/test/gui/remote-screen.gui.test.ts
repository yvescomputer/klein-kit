// Remote control of a Linux desktop through the real klein-screen: the test
// host plays the user's desktop, a GTK window on it writes down what reaches
// it, and what the viewer gets is decoded with ffmpeg. Runs only with
// KLEIN_GUI_TESTS=1 (`pnpm test:gui`).
//
// KLEIN_SCREEN_LOCK is set for every helper: without it, one that thinks it
// owes a screen its lock would ask the user's own session for it.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { readdir, readFile, readlink, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeRemoteVideo, type RemoteClientMessage, type RemoteEndReason, type RemoteHostMessage, type RemoteVideoFrame } from "@klein-kit/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createScreenHost, shellCommand } from "../../src/index.js";
import type { ScreenHost, ScreenOpenOptions, ScreenSession, ScreenSink, ScreenTarget } from "../../src/index.js";
import { realRuntimeDir } from "../../src/isolation.js";
import { sleep } from "../../src/proc.js";
import { HostGuard } from "./host-guard.js";
import { buildHelper, guiEnabled, has, startTestHost, waitFor } from "./harness.js";
import type { TestHost } from "./harness.js";

const apps = fileURLToPath(new URL("./apps/", import.meta.url));
const lockable = await has("qs");
const TEXT = "Zürich pässwörd ~!@#$%^&*()_+{}|:<>? €";

class Viewer implements ScreenSink {
  frames: RemoteVideoFrame[] = [];
  messages: RemoteHostMessage[] = [];
  ended: RemoteEndReason | undefined;
  session!: ScreenSession;
  video(bytes: Uint8Array) {
    const frame = decodeRemoteVideo(bytes)!;
    this.frames.push(frame);
    this.say({ t: "ack", seq: frame.seq });
  }
  message(message: RemoteHostMessage) { this.messages.push(message); }
  end(reason: RemoteEndReason) { this.ended = reason; }
  buffered() { return 0; }
  say(message: RemoteClientMessage) { this.session.message(message); }
  of<T extends RemoteHostMessage["t"]>(t: T) { return this.messages.filter((message) => message.t === t) as Array<Extract<RemoteHostMessage, { t: T }>>; }
  /** The last frame once nothing new has come for a while. */
  async still() {
    for (let seen = -1; seen !== this.frames.length || seen === 0; await sleep(400)) seen = this.frames.length;
    return this.frames.at(-1)!;
  }
}

/** Decodes everything a viewer got and returns the last picture's RGB. */
function decode(frames: RemoteVideoFrame[]) {
  const { width, height } = frames.at(-1)!;
  const start = frames.map(({ keyframe }) => keyframe).lastIndexOf(true);
  const { stdout, stderr } = spawnSync("ffmpeg", ["-v", "warning", "-f", "h264", "-i", "-", "-vf", "scale=in_color_matrix=bt709:in_range=tv", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], {
    input: Buffer.concat(frames.slice(start).map(({ data }) => data)), maxBuffer: 2 ** 31,
  });
  const size = width * height * 3;
  const last = stdout.subarray(stdout.length - size);
  return {
    width, height, count: stdout.length / size, warnings: stderr.toString(),
    at: (x: number, y: number) => [...last.subarray((Math.floor(y * height) * width + Math.floor(x * width)) * 3).subarray(0, 3)],
  };
}

describe.skipIf(!guiEnabled || !await has("ffmpeg"))("a Linux screen under remote control", () => {
  let host: TestHost;
  let guard: HostGuard;
  let screens: ScreenHost;
  let target: ScreenTarget;
  let helper: string;
  const logged: string[] = [];
  const viewers: Viewer[] = [];
  const probe = () => join(host.dir, "probe.log");
  const heard = async (path = probe()) => (await readFile(path, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, any>);
  const since = async (from: number) => (await heard()).slice(from);

  const open = async (options: Partial<ScreenOpenOptions> = {}) => {
    const viewer = new Viewer();
    viewer.session = await screens.open({ session: "gui", viewOnly: false, ...target, ...options });
    viewer.session.start(viewer);
    viewers.push(viewer);
    viewer.say({ t: "view", width: 1600, height: 1000 });
    await waitFor("a picture", async () => viewer.frames.length > 0 || undefined);
    return viewer;
  };

  beforeAll(async () => {
    host = await startTestHost();
    guard = await HostGuard.start(host.realHost);
    helper = join(dirname((await buildHelper(join(host.dir, "native")))!), "klein-screen");
    target = {
      nested: true,
      env: {
        XDG_RUNTIME_DIR: realRuntimeDir(), WAYLAND_DISPLAY: host.socket, HYPRLAND_INSTANCE_SIGNATURE: host.instance,
        KLEIN_SCREEN_LOCK: "true", KLEIN_SCREEN_STATS: "1",
      },
    };
    screens = createScreenHost({ helper, log: (line) => logged.push(line) });
    await host.hypr.exec(shellCommand(["python3", join(apps, "remote-probe.py"), probe()]));
    await waitFor("the probe", async () => (await heard()).some(({ ready }) => ready) || undefined, 15_000);
  });
  afterEach(() => { for (const viewer of viewers.splice(0)) viewer.session.close(); });
  afterAll(async () => {
    await screens?.dispose();
    // Hyprland 0.57 crashes when it exits within half a second of a capture.
    await sleep(800);
    const own = host && (await host.realHost.clients()).find(({ pid }) => pid === host.pid);
    const violations = await guard?.violations(own ? [own.address] : []);
    guard?.stop();
    await host?.stop();
    expect(violations).toEqual([]);
  });

  it("reports the display", async () => {
    expect(await screens.status(target)).toEqual({
      platform: "linux", available: true, locked: false,
      displays: [{ id: expect.any(String), name: expect.any(String), width: 1600, height: 1000, scale: 1, primary: true }],
    });
  });

  it("says so when the compositor draws the pointer into the picture", async () => {
    // As Hyprland does on some machines, and the test host always.
    const viewer = await open();
    expect(viewer.of("hello")[0]!.cursor).toBe(false);
    viewer.say({ t: "move", x: 0.2, y: 0.2 });
    await sleep(300);
    expect(viewer.of("cursor")).toEqual([]);
    // The user's pointer may be an animated one; from here on, only what a test does changes the picture.
    await host.hypr.eval("hl.config({ cursor = { invisible = true } })");
  });

  it("shows the desktop at the right size and in the right colours, and follows a new size", async () => {
    const viewer = await open();
    await viewer.still();
    const full = decode(viewer.frames);
    expect(full).toMatchObject({ width: 1600, height: 1000, warnings: "" });
    const close = (picture: typeof full, x: number, y: number, rgb: number[]) =>
      picture.at(x, y).forEach((value, i) => expect(Math.abs(value - rgb[i]!)).toBeLessThanOrEqual(4));
    const check = (picture: typeof full) => {
      close(picture, 0.1, 0.1, [255, 0, 0]);
      close(picture, 0.9, 0.1, [0, 255, 0]);
      close(picture, 0.1, 0.9, [0, 0, 255]);
      close(picture, 0.9, 0.9, [128, 128, 128]);
      // Right up to where they meet.
      close(picture, 0.495, 0.1, [255, 0, 0]);
      close(picture, 0.505, 0.1, [0, 255, 0]);
    };
    check(full);

    viewer.say({ t: "view", width: 800, height: 800 });
    await waitFor("the new size", async () => viewer.frames.at(-1)!.width === 800 || undefined);
    await viewer.still();
    const small = decode(viewer.frames);
    expect(small).toMatchObject({ width: 800, height: 500, warnings: "" });
    check(small);

    // A viewer that lost its place gets the whole picture again, though nothing changes on screen.
    const before = viewer.frames.length;
    viewer.say({ t: "refresh" });
    await waitFor("a keyframe", async () => viewer.frames.length > before || undefined);
    expect(viewer.frames[before]!.keyframe).toBe(true);
  });

  it("types exactly what it was given, and presses keys and chords", async () => {
    const viewer = await open();
    viewer.say({ t: "text", id: 1, text: TEXT, secret: true, enter: true });
    await waitFor("the answer", async () => viewer.of("typed").length > 0 || undefined);
    expect(viewer.of("typed")).toEqual([{ t: "typed", id: 1, ok: true }]);
    const entered = await waitFor("Return", async () => (await heard()).find((entry) => "enter" in entry));
    expect(entered["enter"]).toBe(TEXT);

    for (const down of [true, false]) viewer.say({ t: "key", code: "ControlLeft", down });
    viewer.say({ t: "key", code: "ControlLeft", down: true });
    for (const down of [true, false]) viewer.say({ t: "key", code: "KeyA", down });
    viewer.say({ t: "key", code: "ControlLeft", down: false });
    for (const down of [true, false]) viewer.say({ t: "key", code: "Backspace", down });
    await waitFor("an empty field", async () => (await heard()).filter((entry) => "text" in entry).at(-1)?.["text"] === "" || undefined);
    expect(logged.join("\n")).not.toContain("rich");
  });

  it("clicks at the point, drags, and scrolls like a finger", async () => {
    const viewer = await open();
    const from = (await heard()).length;
    viewer.say({ t: "button", button: "left", down: true, x: 0.25, y: 0.125, clicks: 1 });
    viewer.say({ t: "move", x: 0.75, y: 0.875 });
    viewer.say({ t: "button", button: "left", down: false, x: 0.75, y: 0.875, clicks: 1 });
    viewer.say({ t: "button", button: "right", down: true, x: 0.5, y: 0.2, clicks: 1 });
    viewer.say({ t: "button", button: "right", down: false, x: 0.5, y: 0.2, clicks: 1 });
    viewer.say({ t: "scroll", dx: 0, dy: 30, phase: "begin" });
    viewer.say({ t: "scroll", dx: 0, dy: 60, phase: "change" });
    viewer.say({ t: "scroll", dx: 0, dy: 0, phase: "end" });
    await waitFor("the end of the scroll", async () => (await since(from)).some(({ scrolled }) => scrolled) || undefined);
    const got = await since(from);
    const press = got.find((entry) => entry["button"] === 1 && entry["down"])!;
    expect([press["x"], press["y"]].map(Math.round)).toEqual([400, 125]);
    const right = got.find((entry) => entry["button"] === 3 && entry["down"])!;
    expect([right["x"], right["y"]].map(Math.round)).toEqual([800, 200]);
    expect(got.some((entry) => entry["move"] && Math.round(entry["move"][0]) === 1200 && Math.round(entry["move"][1]) === 875)).toBe(true);
    const scrolls = got.filter((entry) => entry["scroll"]);
    expect(scrolls.every(({ unit }) => unit === 1)).toBe(true);
    expect(scrolls.reduce((sum, entry) => sum + entry["scroll"][1], 0)).toBeCloseTo(90, 0);
  });

  it("lets go of a held key when the helper is killed, and carries on", async () => {
    const viewer = await open();
    const from = (await heard()).length;
    viewer.say({ t: "key", code: "KeyJ", down: true });
    await waitFor("the key", async () => (await since(from)).some(({ key, down }) => key === "j" && down) || undefined);
    const beat = setInterval(() => viewer.say({ t: "ping", at: 0 }), 200);
    const before = viewer.frames.length;
    // The process with the compositor's connection, not the parent that watches over it.
    for (const pid of await running(helper)) if ((await running(helper, pid)).length === 0) process.kill(pid, "SIGKILL");
    await waitFor("its release", async () => (await since(from)).some(({ key, down }) => key === "j" && down === false) || undefined, 2_000);
    await waitFor("a new picture", async () => viewer.frames.slice(before).some(({ keyframe }) => keyframe) || undefined);
    clearInterval(beat);
    expect(viewer.ended).toBeUndefined();
  });

  it("only watches when it is view-only", async () => {
    const viewer = await open({ viewOnly: true });
    const from = (await heard()).length;
    viewer.say({ t: "text", id: 1, text: "nope" });
    viewer.say({ t: "button", button: "left", down: true, x: 0.3, y: 0.3, clicks: 1 });
    await sleep(500);
    expect(await since(from)).toEqual([]);
  });

  it("wakes a sleeping display", async () => {
    const viewer = await open({ nested: false });
    await viewer.still();
    await host.hypr.dispatch("dpms", { action: "off" });
    await waitFor("sleep", async () => viewer.of("state").at(-1)?.asleep || undefined);
    const before = viewer.frames.length;
    viewer.say({ t: "wake" });
    await waitFor("the picture", async () => (viewer.of("state").at(-1)!.asleep === false && viewer.frames.length > before) || undefined);
  });

  it("switches displays, and keeps up with one that moves", async () => {
    await host.hypr.request(["output", "create", "headless", "KLEIN-TWO"]);
    const viewer = await open();
    const all = await waitFor("two displays", async () => (viewer.of("displays").at(-1) ?? viewer.of("hello")[0])!.displays.find(({ id }) => id === "KLEIN-TWO"));
    expect(all.width).toBe(1600);
    const moving = join(host.dir, "moving.log");
    await host.hypr.exec(shellCommand(["python3", join(apps, "remote-probe.py"), moving, "--moving", "KLEIN-TWO"]));
    await waitFor("something moving", async () => (await heard(moving)).length > 0 || undefined, 15_000);
    viewer.say({ t: "display", id: "KLEIN-TWO" });
    await waitFor("the other display", async () => viewer.of("displays").at(-1)?.display === "KLEIN-TWO" || undefined);
    await sleep(1500);
    const from = { frames: viewer.frames.length, lines: logged.length, cpu: await cpuSeconds(helper), at: performance.now() };
    await sleep(5000);
    const seconds = (performance.now() - from.at) / 1000;
    const late = logged.slice(from.lines).flatMap((line) => /, ([\d.]+) ms after its capture/.exec(line)?.slice(1).map(Number) ?? []).sort((a, b) => a - b);
    const bytes = viewer.frames.slice(from.frames).reduce((sum, { data }) => sum + data.length, 0);
    const fps = (viewer.frames.length - from.frames) / seconds;
    const [p50, p95] = [0.5, 0.95].map((q) => late[Math.floor(late.length * q)]!);
    const { helper: own, ffmpeg } = await cpuSeconds(helper);
    console.log(
      `1600x1000, everything moving: ${fps.toFixed(1)} fps, ${((bytes * 8) / seconds / 1e6).toFixed(1)} Mbit/s, capture to packet ${p50} ms (p95 ${p95} ms), ` +
        `CPU of one core: klein-screen ${(((own - from.cpu.helper) / seconds) * 100).toFixed(0)} %, ffmpeg ${(((ffmpeg - from.cpu.ffmpeg) / seconds) * 100).toFixed(0)} %`,
    );
    expect(fps).toBeGreaterThan(20);
    expect(p50).toBeLessThan(50);
    expect(decode(viewer.frames).warnings).toBe("");

    // Its cable is pulled: the session goes on, on the one that is left.
    await host.hypr.request(["output", "remove", "KLEIN-TWO"]);
    await waitFor("the first display", async () => viewer.of("displays").at(-1)!.displays.length === 1 || undefined);
    await waitFor("its picture", async () => decode(viewer.frames).at(0.1, 0.1)[0]! > 250 || undefined);
    expect(viewer.ended).toBeUndefined();

    // And nothing moves: next to no work.
    await viewer.still();
    const quiet = { cpu: await cpuSeconds(helper), frames: viewer.frames.length };
    await sleep(3000);
    const after = await cpuSeconds(helper);
    const idle = ((after.helper + after.ffmpeg - quiet.cpu.helper - quiet.cpu.ffmpeg) / 3) * 100;
    console.log(`a still screen: ${viewer.frames.length - quiet.frames} frames in 3 s, ${idle.toFixed(1)} % of one core`);
    expect(idle).toBeLessThan(5);
  });

  describe.skipIf(!lockable)("that is locked", () => {
    let locker: ChildProcess | undefined;
    let again: string;
    const own = () => ({ nested: false, env: { ...target.env, KLEIN_SCREEN_LOCK: `touch ${again}` } });
    const locked = async () => (await screens.status({ ...own(), env: { ...own().env, TRY: String(Date.now()) } })).locked;
    const lockedAgain = () => readFile(again).then(() => true, () => undefined);
    const lock = async (checkMs: number) => {
      again = join(host.dir, `locked-again-${checkMs}`);
      const env = {
        PATH: process.env["PATH"], HOME: host.dir, ...target.env, DBUS_SESSION_BUS_ADDRESS: host.busAddress,
        TEST_LOCK_PASSWORD: TEXT, TEST_LOCK_MS: String(checkMs),
      };
      locker = spawn("qs", ["-p", join(apps, "test-lock.qml")], { env, stdio: "ignore" });
      await waitFor("the lock", async () => { await sleep(500); return (await locked()) || undefined; });
    };
    afterEach(async () => {
      const gone = locker?.exitCode === null && new Promise((resolve) => locker!.once("exit", resolve));
      locker?.kill();
      await gone;
    });

    it("unlocks with the password, soon says so when it is wrong, and locks again at the end", async () => {
      await lock(1);
      const viewer = await open(own());
      expect(viewer.of("hello")[0]!.locked).toBe(true);
      viewer.say({ t: "unlock", id: 1, password: "wrong" });
      const asked = performance.now();
      const wrong = await waitFor("no", async () => viewer.of("unlocked")[0], 15_000);
      expect(wrong).toEqual({ t: "unlocked", id: 1, ok: false, message: expect.stringContaining("password") });
      expect(performance.now() - asked).toBeLessThan(4_500);
      viewer.say({ t: "unlock", id: 2, password: TEXT });
      const right = await waitFor("yes", async () => viewer.of("unlocked")[1], 15_000);
      expect(right).toEqual({ t: "unlocked", id: 2, ok: true });
      expect(viewer.of("state").at(-1)!.locked).toBe(false);
      viewer.session.close();
      await waitFor("the lock's return", lockedAgain);
      expect(logged.join("\n")).not.toContain("rich");
    });

    it("starts a lock screen that crashed once more", async () => {
      await lock(1);
      const crashed = join(host.dir, "lock-crashed");
      const { nested, env } = own();
      const viewer = await open({ nested, env: { ...env, KLEIN_SCREEN_LOCK: `test -e ${crashed} && touch ${again} || touch ${crashed}` } });
      viewer.say({ t: "unlock", id: 1, password: TEXT });
      expect(await waitFor("yes", async () => viewer.of("unlocked")[0], 15_000)).toEqual({ t: "unlocked", id: 1, ok: true });
      await rm(again, { force: true });
      viewer.session.close();
      await waitFor("the lock's return", lockedAgain, 15_000);
    });

    it("locks again when the session ends while the password is still being checked", async () => {
      await lock(1_500);
      const viewer = await open(own());
      // What was left in the field.
      for (const down of [true, false]) viewer.say({ t: "key", code: "Escape", down });
      viewer.say({ t: "text", id: 1, text: TEXT, secret: true, enter: true });
      await waitFor("the answer", async () => viewer.of("typed")[0]);
      viewer.session.close();
      await sleep(300);
      expect(await locked()).toBe(true);
      expect(await lockedAgain()).toBeUndefined();
      await waitFor("the lock's return", lockedAgain);
    });
  });
});

/** Running processes of this helper program, or only the children of one. */
async function running(program: string, parent?: number): Promise<number[]> {
  const found: number[] = [];
  for (const name of await readdir("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    // Not readable for a process that hides its memory: its command line still is.
    const args = (await readFile(`/proc/${name}/cmdline`, "utf8").catch(() => "")).split("\0");
    if (args[0] !== program) continue;
    if (parent !== undefined && (await parentOf(Number(name))) !== parent) continue;
    found.push(Number(name));
  }
  return found;
}

async function parentOf(pid: number): Promise<number | undefined> {
  const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
  return stat ? Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]) : undefined;
}

async function cpuSeconds(program: string): Promise<{ helper: number; ffmpeg: number }> {
  const of = async (pid: number) => {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return stat ? (Number(fields[11]) + Number(fields[12])) / 100 : 0;
  };
  const helpers = await running(program);
  let ffmpeg = 0;
  for (const name of await readdir("/proc")) {
    if (/^\d+$/.test(name) && helpers.includes((await parentOf(Number(name))) ?? -1) && /ffmpeg$/.test(await readlink(`/proc/${name}/exe`).catch(() => ""))) ffmpeg += await of(Number(name));
  }
  return { helper: (await Promise.all(helpers.map(of))).reduce((a, b) => a + b, 0), ffmpeg };
}
