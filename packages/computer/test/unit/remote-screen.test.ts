import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeRemoteVideo, type RemoteClientMessage, type RemoteEndReason, type RemoteHostMessage, type RemoteVideoFrame } from "@klein-kit/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createScreenHost } from "../../src/index.js";
import { findWaylandSession } from "../../src/remote/wayland-session.js";
import type { ScreenHost, ScreenOpenOptions, ScreenSession, ScreenSink } from "../../src/remote/types.js";

const helper = fileURLToPath(new URL("../fixtures/fake-screen.mjs", import.meta.url));
const SECRET = "hunter2 Zürich €";
/** The stand-in helper is a script with a `#!` line, and only Linux and Macs share a screen. */
const posix = describe.skipIf(process.platform === "win32");

let dir: string;
let host: ScreenHost;
let logged: string[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "klein-screen-test-"));
  logged = [];
  host = createScreenHost({ helper, platform: "linux", log: (line) => logged.push(line) });
});
afterEach(async () => {
  await host.dispose();
  await rm(dir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until<T>(get: () => T | undefined | false | Promise<T | undefined | false>, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await get();
    if (got) return got;
    if (Date.now() > end) throw new Error("waited in vain");
    await sleep(10);
  }
}

/** Everything the helpers were told, in order. */
const told = async () => (await readFile(join(dir, "told"), "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, any>);
const toldOf = async (t: string) => (await told()).filter((entry) => entry["t"] === t);

/** A viewer: shows what comes, and acknowledges it `delay` ms later unless told not to. */
class Viewer implements ScreenSink {
  frames: Array<RemoteVideoFrame & { at: number }> = [];
  messages: RemoteHostMessage[] = [];
  ended: Array<{ reason: RemoteEndReason; message?: string }> = [];
  acks = true;
  acked = 0;
  most = 0;
  waiting = 0;
  session!: ScreenSession;
  constructor(readonly delay = 0) {}
  video(bytes: Uint8Array) {
    const frame = decodeRemoteVideo(bytes)!;
    this.frames.push({ ...frame, at: performance.now() });
    this.most = Math.max(this.most, this.frames.length - this.acked);
    if (this.acks) setTimeout(() => { this.acked++; this.say({ t: "ack", seq: frame.seq }); }, this.delay);
  }
  message(message: RemoteHostMessage) { this.messages.push(message); }
  end(reason: RemoteEndReason, message?: string) { this.ended.push({ reason, ...(message === undefined ? {} : { message }) }); }
  buffered() { return this.waiting; }
  say(message: RemoteClientMessage) { this.session.message(message); }
  of<T extends RemoteHostMessage["t"]>(t: T) { return this.messages.filter((message) => message.t === t) as Array<Extract<RemoteHostMessage, { t: T }>>; }
}

async function open(options: Partial<ScreenOpenOptions> = {}, env: Record<string, string> = {}, viewer = new Viewer()) {
  viewer.session = await host.open({ session: "s1", viewOnly: false, ...options, env: { FAKE_DIR: dir, ...env } });
  viewer.session.start(viewer);
  return viewer;
}
const showing = async (options?: Partial<ScreenOpenOptions>, env?: Record<string, string>, viewer?: Viewer) => {
  const opened = await open(options, env, viewer);
  await until(() => opened.frames.length > 0);
  return opened;
};

posix("a session", () => {
  it("says hello before anything else, then shows a keyframe and counts frames from 1", async () => {
    const viewer = await open({ display: "TWO" });
    await until(() => viewer.frames.length >= 10);
    expect(viewer.messages[0]).toEqual({
      t: "hello", session: "s1", platform: "linux", display: "TWO", locked: false, viewOnly: false, cursor: false,
      displays: [expect.objectContaining({ id: "ONE" }), expect.objectContaining({ id: "TWO" })],
    });
    expect(viewer.frames[0]).toMatchObject({ seq: 1, keyframe: true, width: 1280, height: 720 });
    expect(viewer.frames.map(({ seq }) => seq)).toEqual(viewer.frames.map((_, i) => i + 1));
    expect((await toldOf("start"))[0]).toEqual({ t: "start", viewOnly: false, nested: false, display: "TWO" });
  });

  it("answers a ping itself", async () => {
    const viewer = await showing();
    viewer.say({ t: "ping", at: 1234.5 });
    expect(viewer.of("pong")).toEqual([{ t: "pong", at: 1234.5 }]);
    expect(await toldOf("ping")).toEqual([]);
  });

  it("stops sending when nothing is acknowledged, and when the network is full", async () => {
    const silent = new Viewer();
    silent.acks = false;
    await showing({}, {}, silent);
    await sleep(300);
    expect(silent.frames).toHaveLength(2);

    const viewer = await showing({}, {}, new Viewer(100));
    await sleep(500);
    viewer.waiting = 10_000_000;
    await sleep(200);
    const before = viewer.frames.length;
    await sleep(500);
    expect(viewer.frames.length - before).toBeLessThanOrEqual(6);
    expect(viewer.frames.length - before).toBeGreaterThan(1);
    viewer.waiting = 0;
    await until(() => viewer.frames.length > before + 20);
  });

  it("covers a round trip with frames, so distance costs no frame rate", async () => {
    const viewer = await showing({}, {}, new Viewer(100));
    await sleep(1500);
    const { length } = viewer.frames.filter(({ at }) => at > performance.now() - 1000);
    expect(length).toBeGreaterThan(40);
    expect(viewer.most).toBeLessThanOrEqual(8);
    expect(viewer.most).toBeGreaterThan(4);
  });

  it("lowers the bitrate when frames queue up", async () => {
    // A link of 2 Mbit/s: each frame waits for the one before.
    const viewer = new Viewer();
    viewer.acks = false;
    let free = 0;
    viewer.video = function (bytes) {
      const { seq } = decodeRemoteVideo(bytes)!;
      this.frames.push({ ...decodeRemoteVideo(bytes)!, at: performance.now() });
      free = Math.max(free, performance.now()) + (bytes.length * 8) / 2_000;
      setTimeout(() => this.say({ t: "ack", seq }), free - performance.now() + 20);
    };
    await showing({}, {}, viewer);
    const last = await until(async () => (await toldOf("bitrate")).find(({ kbps }) => kbps <= 2_000), 8000);
    expect(last["kbps"]).toBeGreaterThan(700);
  });

  it("stops the picture on pause and comes back with a keyframe", async () => {
    const viewer = await showing();
    viewer.say({ t: "pause" });
    const { length } = viewer.frames;
    await sleep(200);
    expect(viewer.frames).toHaveLength(length);
    viewer.say({ t: "resume" });
    await until(() => viewer.frames.length > length + 3);
    expect(viewer.frames[length]).toMatchObject({ keyframe: true, seq: length + 1 });
    expect(await toldOf("pause")).toEqual([]);
  });

  it("shows nothing but a keyframe after refresh, even when acks went missing", async () => {
    const viewer = await showing();
    viewer.acks = false;
    await sleep(100);
    const { length } = viewer.frames;
    viewer.acks = true;
    viewer.say({ t: "refresh" });
    await until(() => viewer.frames.length > length + 5);
    expect(viewer.frames[length]!.keyframe).toBe(true);
  });

  it("only watches when it is view-only", async () => {
    const viewer = await showing({ viewOnly: true });
    for (const message of [
      { t: "key", code: "KeyA", down: true }, { t: "text", id: 1, text: SECRET }, { t: "unlock", id: 2, password: SECRET }, { t: "lock" }, { t: "wake" },
      { t: "move", x: 0, y: 0 }, { t: "button", button: "left", down: true, x: 0, y: 0, clicks: 1 }, { t: "scroll", dx: 0, dy: 1 },
    ] satisfies RemoteClientMessage[]) viewer.say(message);
    viewer.say({ t: "display", id: "TWO" });
    await until(async () => (await toldOf("display")).length > 0);
    expect(new Set((await told()).map(({ t }) => t))).toEqual(new Set([undefined, "start", "bitrate", "credit", "display"]));
    expect(viewer.of("hello")[0]!.viewOnly).toBe(true);
  });

  it("ends by itself after a while without anyone", async () => {
    const viewer = new Viewer();
    viewer.acks = false;
    await showing({ idleMs: 300 }, {}, viewer);
    const beat = setInterval(() => viewer.say({ t: "ping", at: 0 }), 50);
    await until(() => viewer.ended.length > 0);
    clearInterval(beat);
    expect(viewer.ended).toEqual([{ reason: "idle" }]);
    await until(async () => (await toldOf("stop")).length > 0);
  });

  it("ends though the picture moves, unless watching is all it may do", async () => {
    const left = await showing({ idleMs: 300 });
    const watched = await showing({ idleMs: 300, viewOnly: true });
    // Start sending input immediately, so another helper's startup cannot consume the idle window.
    const used = await showing({ idleMs: 300 });
    const hand = setInterval(() => used.say({ t: "move", x: 0.5, y: 0.5 }), 100);
    try {
      await sleep(700);
      expect(left.ended).toEqual([{ reason: "idle" }]);
      expect([...used.ended, ...watched.ended]).toEqual([]);
    } finally {
      clearInterval(hand);
    }
  });

  it("stops its helper when it is closed, and says nothing more", async () => {
    const viewer = await showing();
    const [{ pid }] = (await told()) as [{ pid: number }];
    viewer.session.close();
    const { length } = viewer.frames;
    await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
    expect(await toldOf("stop")).toEqual([{ t: "stop" }]);
    expect(viewer.frames).toHaveLength(length);
    expect(viewer.ended).toEqual([]);
  });

  it("ends with the helper's reason when there is no screen", async () => {
    const viewer = await open({}, { FAKE_UNAVAILABLE: "no-screen" });
    await until(() => viewer.ended.length > 0);
    expect(viewer.ended).toEqual([{ reason: "failed", message: "No display is connected." }]);
    expect(viewer.messages).toEqual([]);
  });
});

posix("held keys and buttons", () => {
  it("are let go of after a second of silence", async () => {
    const viewer = new Viewer();
    viewer.acks = false;
    await showing({}, {}, viewer);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      viewer.say({ t: "key", code: "Backspace", down: true });
      vi.advanceTimersByTime(999);
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(2);
      viewer.say({ t: "refresh" });
    } finally {
      vi.useRealTimers();
    }
    // Wait for the real child to log the marker before inspecting earlier input.
    await until(async () => (await toldOf("refresh")).length > 0);
    const events = (await told()).map(({ t }) => t).filter((t) => ["key", "release", "refresh"].includes(t));
    expect(events).toEqual(["key", "release", "refresh"]);
  });

  it("stay down while the viewer is heard, and nothing is released that isn't held", async () => {
    const viewer = new Viewer();
    viewer.acks = false;
    await showing({}, {}, viewer);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      viewer.say({ t: "button", button: "left", down: true, x: 0.5, y: 0.5, clicks: 1 });
      for (let i = 0; i < 6; i++) {
        vi.advanceTimersByTime(250);
        viewer.say({ t: "ping", at: i });
      }
      viewer.say({ t: "button", button: "left", down: false, x: 0.5, y: 0.5, clicks: 1 });
      vi.advanceTimersByTime(1300);
    } finally {
      vi.useRealTimers();
    }
    // Wait until the real child has processed everything sent before the marker.
    viewer.say({ t: "refresh" });
    await until(async () => (await toldOf("refresh")).length > 0);
    expect(await toldOf("release")).toEqual([]);
  });

  it("are let go of when the viewer goes to the background", async () => {
    const viewer = await showing();
    viewer.say({ t: "key", code: "ShiftLeft", down: true });
    viewer.say({ t: "pause" });
    await until(async () => (await toldOf("release")).length > 0, 500);
  });
});

posix("a helper that dies", () => {
  it("is started once more where the viewer was, with a keyframe", async () => {
    const viewer = await open({}, { FAKE_CRASH: "text" });
    viewer.say({ t: "view", width: 2556, height: 1179, fps: 60 });
    viewer.say({ t: "display", id: "TWO" });
    await until(() => viewer.frames.length > 5);
    viewer.say({ t: "text", id: 7, text: SECRET, secret: true });
    await until(() => viewer.of("stalled").length === 2);
    await until(() => viewer.frames.length > 20);

    const runs = await toldOf("start");
    expect(runs).toHaveLength(2);
    expect(runs[1]).toMatchObject({ display: "TWO" });
    expect((await toldOf("view")).at(-1)).toMatchObject({ width: 2556, height: 1179 });
    expect(await toldOf("view")).toHaveLength(2);
    // The text was told once: whether to type it again is up to the person.
    expect(await toldOf("text")).toHaveLength(1);
    expect(viewer.of("typed")).toEqual([{ t: "typed", id: 7, ok: false, message: expect.any(String) }]);
    expect(viewer.of("stalled")).toEqual([{ t: "stalled", message: expect.any(String) }, { t: "stalled" }]);
    expect(viewer.of("hello")).toHaveLength(1);
    expect(viewer.frames.filter(({ keyframe }) => keyframe)).toHaveLength(2);
    expect(viewer.frames.map(({ seq }) => seq)).toEqual(viewer.frames.map((_, i) => i + 1));
    expect(viewer.ended).toEqual([]);
  });

  it("ends the session when it dies again", async () => {
    const viewer = await open({}, { FAKE_CRASH: "always" });
    await until(() => viewer.ended.length > 0);
    expect(viewer.ended).toEqual([{ reason: "failed", message: expect.stringMatching(/Try again/) }]);
    expect(await toldOf("start")).toHaveLength(2);
  });

  it("ends the session when there is no such program", async () => {
    host = createScreenHost({ helper: join(dir, "missing"), platform: "linux", log: (line) => logged.push(line) });
    const viewer = await open();
    await until(() => viewer.ended.length > 0);
    expect(viewer.ended[0]!.reason).toBe("failed");
  });

  it("never puts what was typed in a log or a message", async () => {
    const viewer = await open({}, { FAKE_CRASH: "text", FAKE_LOCKED: "1" });
    await until(() => viewer.frames.length > 2);
    viewer.say({ t: "unlock", id: 1, password: SECRET });
    viewer.say({ t: "key", code: "KeyQ", down: true });
    viewer.say({ t: "text", id: 2, text: SECRET, secret: true });
    await until(() => viewer.of("typed").length > 0);
    viewer.session.close();
    await host.dispose();
    expect(logged.length).toBeGreaterThan(0);
    for (const line of [...logged, JSON.stringify(viewer.messages), JSON.stringify(viewer.ended)]) {
      expect(line).not.toContain("hunter2");
      expect(line).not.toContain("KeyQ");
    }
  });
});

posix("a screen that was locked", () => {
  const LOCKED = { FAKE_LOCKED: "1" };
  const unlocked = async (env: Record<string, string> = LOCKED) => {
    const first = await showing({}, env);
    first.say({ t: "unlock", id: 1, password: SECRET });
    await until(() => first.of("unlocked").length > 0);
    return first;
  };
  /** Opened, as a device does before its media socket is up. */
  const opened = async (session: string, options: Partial<ScreenOpenOptions> = {}, env: Record<string, string> = LOCKED) => {
    const viewer = new Viewer();
    viewer.session = await host.open({ session, viewOnly: false, ...options, env: { FAKE_DIR: dir, ...env } });
    return viewer;
  };
  /** What the caller does when one connects: ends the others, then starts it. */
  const takeOver = async (next: Viewer, ...others: Viewer[]) => {
    for (const other of others) other.session.close("replaced");
    next.session.start(next);
    await until(() => next.frames.length > 0);
  };
  const locks = async () => (await told()).flatMap(({ t, relock }) => (t === "start" || t === "stop" ? [relock === undefined ? t : `${t} ${relock}`] : []));

  it("is left for the device that takes over to lock again", async () => {
    const first = await unlocked();
    const second = await opened("s2");
    await takeOver(second, first);
    expect(await toldOf("stop")).toEqual([{ t: "stop", relock: false }]);
    expect((await toldOf("start"))[1]).toEqual({ t: "start", viewOnly: false, nested: false, relock: true });
  });

  it.each([["before", 0], ["after", 1]])("isn't forgotten when another attempt, opened %s the one that connects, never does", async (_when, stray) => {
    const first = await unlocked();
    const attempts = [await opened("s2"), await opened("s3")];
    const next = attempts[1 - stray]!;
    await takeOver(next, first, attempts[stray]!);
    expect((await locks()).filter((said) => said !== "stop").sort()).toEqual(["start", "start true", "stop false"]);
    next.session.close();
    await until(async () => (await locks()).at(-1) === "stop");
  });

  it("doesn't leave it to an attempt that stays behind and expires", async () => {
    const first = await unlocked();
    const next = await opened("s2"), late = await opened("s3");
    await takeOver(next, first);
    late.session.close();
    await sleep(100);
    // Nothing locks the screen under the one who uses it.
    expect((await locks()).filter((said) => said === "start true")).toHaveLength(1);
  });

  it("is locked when nobody who could take over ever connects", async () => {
    const first = await unlocked();
    const stray = await opened("s2"), other = await opened("s3");
    first.session.close("replaced");
    stray.session.close();
    await until(async () => (await toldOf("stop")).length === 2);
    expect(await locks()).not.toContain("start true");
    other.session.close();
    await until(async () => (await toldOf("stop")).length === 3);
    expect((await locks()).slice(-2)).toEqual(["start true", "stop"]);
  });

  it("is still to be locked by the next one while the last password is being checked", async () => {
    // Nothing says yet that it is unlocked.
    const first = await showing({}, LOCKED);
    first.say({ t: "text", id: 1, text: SECRET, enter: true });
    await takeOver(await opened("s2"), first);
    expect(await locks()).toEqual(["start", "stop false", "start true"]);
  });

  it("is still to be locked by one that begins before the last has got to it", async () => {
    const env = { ...LOCKED, FAKE_STOP_MS: "300" };
    const first = await unlocked(env);
    first.session.close();
    const next = await opened("s2", {}, env);
    await takeOver(next);
    expect((await toldOf("start"))[1]).toMatchObject({ relock: true });
    next.session.close();
    await sleep(600);
    await takeOver(await opened("s3", {}, env));
    expect((await toldOf("start"))[2]).not.toHaveProperty("relock");
  });

  it("owes nothing for a look: who unlocks it then is sitting there", async () => {
    const first = await showing({}, { ...LOCKED, FAKE_SOMEONE: "1" });
    first.say({ t: "scroll", dx: 0, dy: 3 });
    first.say({ t: "release" });
    first.say({ t: "wake" });
    await until(() => first.of("state").length > 0);
    await takeOver(await opened("s2", {}, { ...LOCKED, FAKE_SOMEONE: "1" }), first);
    expect(await locks()).toEqual(["start", "stop", "start"]);
  });

  it("is still to be locked again after a helper that dies", async () => {
    const viewer = await unlocked({ ...LOCKED, FAKE_CRASH: "text" });
    viewer.say({ t: "text", id: 2, text: "x" });
    await until(async () => (await toldOf("start")).length === 2);
    expect((await toldOf("start")).map(({ relock }) => relock)).toEqual([undefined, true]);
  });

  it("is locked by its own session when nobody takes over", async () => {
    const first = await unlocked();
    const watching = await opened("s2", { viewOnly: true });
    await takeOver(watching, first);
    expect(await toldOf("stop")).toEqual([{ t: "stop" }]);
    expect((await toldOf("start"))[1]).not.toHaveProperty("relock");
  });
});

posix("status", () => {
  const target = () => ({ env: { FAKE_DIR: dir } });

  it("asks the helper once for everyone who wants to know", async () => {
    const [one, two] = await Promise.all([host.status(target()), host.status(target())]);
    expect(await host.status(target())).toEqual(one);
    expect(two).toMatchObject({ platform: "linux", available: true, locked: false });
    expect(one.displays.map(({ id }) => id)).toEqual(["ONE", "TWO"]);
    expect(await told()).toHaveLength(1);
    await host.status({ ...target(), nested: true });
    expect(await told()).toHaveLength(2);
  });

  it("says why there is no screen", async () => {
    expect(await host.status({ env: { FAKE_DIR: dir, FAKE_UNAVAILABLE: "no-screen" } }))
      .toMatchObject({ available: false, unavailable: "no-screen", message: "No display is connected." });
  });

  it("doesn't mind a missing or broken helper", async () => {
    const broken = join(dir, "broken");
    await writeFile(broken, "#!/bin/sh\necho oops\nexit 1\n");
    await chmod(broken, 0o755);
    for (const path of [undefined, join(dir, "missing"), broken]) {
      const other = createScreenHost({ helper: path, platform: "linux" });
      expect(await other.status()).toMatchObject({ platform: "linux", available: false, unavailable: "unsupported", displays: [] });
    }
  });

  it("runs Klein Computer.app's program on a Mac, and prompts only when asked to", async () => {
    host = createScreenHost({ helper, platform: "darwin" });
    expect((await host.status(target())).platform).toBe("macos");
    process.env["FAKE_DIR"] = dir;
    try {
      await host.requestPermissions();
    } finally {
      delete process.env["FAKE_DIR"];
    }
    const viewer = await showing();
    expect(viewer.of("hello")[0]!.platform).toBe("macos");
    expect((await told()).flatMap(({ run }) => (run ? [run] : []))).toEqual([["--remote-screen", "--status"], ["--remote-screen", "--status", "--prompt"], ["--remote-screen"]]);
  });
});

posix("findWaylandSession", () => {
  const sockets: Server[] = [];
  const listen = (path: string) => new Promise<void>((resolve) => sockets.push(createServer().listen(path, resolve)));
  afterEach(() => { for (const server of sockets.splice(0)) server.close(); });

  const systemd = (lines: string) => async () => ({ stdout: Buffer.from(lines), stderr: "", code: 0 });
  const hyprland = async (signature: string, pid: number, socket: string, environ: string) => {
    await mkdir(join(dir, "hypr", signature), { recursive: true });
    await writeFile(join(dir, "hypr", signature, "hyprland.lock"), `${pid}\n${socket}\n`);
    await mkdir(join(dir, "proc", String(pid)), { recursive: true });
    await writeFile(join(dir, "proc", String(pid), "environ"), environ);
    await listen(join(dir, socket));
  };

  it("believes the user's systemd, if that desktop still runs", async () => {
    const run = systemd("LANG=C\nWAYLAND_DISPLAY=wayland-1\nHYPRLAND_INSTANCE_SIGNATURE=abc_1_2\n");
    expect(await findWaylandSession({ XDG_RUNTIME_DIR: dir }, { run })).toBeUndefined();
    await listen(join(dir, "wayland-1"));
    expect(await findWaylandSession({ XDG_RUNTIME_DIR: dir }, { run }))
      .toEqual({ XDG_RUNTIME_DIR: dir, WAYLAND_DISPLAY: "wayland-1", HYPRLAND_INSTANCE_SIGNATURE: "abc_1_2" });
  });

  it("finds the user's Hyprland, not an agent's inside it", async () => {
    await hyprland("a_agent", 11, "wayland-2", "HOME=/x\0WAYLAND_DISPLAY=wayland-1\0KLEIN_COMPUTER_DESKTOP=chat\0");
    await hyprland("b_nested", 12, "wayland-3", "HOME=/x\0WAYLAND_DISPLAY=wayland-1\0");
    const search = { run: systemd(""), procRoot: join(dir, "proc") };
    expect(await findWaylandSession({ XDG_RUNTIME_DIR: dir }, search)).toBeUndefined();
    await hyprland("c_users", 13, "wayland-1", "HOME=/x\0");
    expect(await findWaylandSession({ XDG_RUNTIME_DIR: dir }, search))
      .toEqual({ XDG_RUNTIME_DIR: dir, WAYLAND_DISPLAY: "wayland-1", HYPRLAND_INSTANCE_SIGNATURE: "c_users" });
  });
});
