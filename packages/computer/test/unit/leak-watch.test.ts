import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Hypr } from "../../src/hypr.js";
import type { HyprClient, ShownWorkspaces } from "../../src/hypr.js";
import { hideWindowLua, showWindowLua, watchHost } from "../../src/leak-watch.js";
import type { HostEvent, HostLeak, WatchedDesktop } from "../../src/leak-watch.js";
import { DESKTOP_MARKER, OWNER_MARKER } from "../../src/markers.js";
import { sleep } from "../../src/proc.js";
import type { Runner } from "../../src/proc.js";

const SIG = "efb5_1791219888_42";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const client = (address: string, pid: number, workspace = "1"): HyprClient => ({
  address,
  mapped: true,
  hidden: false,
  at: [0, 0],
  size: [100, 100],
  workspace: { id: 1, name: workspace },
  floating: true,
  pid,
  class: "aquamarine",
  title: "",
  initialClass: "aquamarine",
  initialTitle: "",
  focusHistoryID: 0,
});

/** A host compositor stand-in: an event socket Klein connects to, and a fake hyprctl. */
async function fakeHost(clients: HyprClient[], evalReply = "ok") {
  // macOS's temp dir is too deep for a unix socket path (104 bytes there).
  const runtimeDir = await mkdtemp(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "klein-watch-"));
  cleanups.push(() => rm(runtimeDir, { recursive: true, force: true }));
  await mkdir(join(runtimeDir, "hypr", SIG), { recursive: true });
  const connections: Socket[] = [];
  const path = join(runtimeDir, "hypr", SIG, ".socket2.sock");
  let server: Server | undefined;
  /** Hyprland is up: its event socket takes connections. */
  const listen = async () => {
    server = createServer((socket) => connections.push(socket));
    await new Promise<void>((resolve) => server!.listen(path, resolve));
  };
  /** The event socket goes (and its file with it), dropping every reader. */
  const unlisten = async () => {
    const closing = server;
    server = undefined;
    connections.forEach((socket) => socket.destroy());
    await new Promise<void>((resolve) => (closing ? closing.close(() => resolve()) : resolve()));
  };
  await listen();
  cleanups.push(unlisten);
  const evals: string[] = [];
  let monitorReads = 0;
  const monitors = [{ name: "DP-4", activeWorkspace: { id: 3, name: "3" }, specialWorkspace: { id: -98, name: "special:scratchpad" } }];
  const run: Runner = async (_file, args) => {
    if (args.includes("eval")) evals.push(args.at(-1)!);
    if (args.includes("monitors")) {
      monitorReads++;
      return { stdout: Buffer.from(JSON.stringify(monitors)), stderr: "", code: 0 };
    }
    return { stdout: Buffer.from(args.includes("clients") ? JSON.stringify(clients) : evalReply), stderr: "", code: 0 };
  };
  const send = (line: string) => connections.at(-1)!.write(`${line}\n`);
  const open = () => connections.filter((socket) => !socket.destroyed && !socket.readableEnded);
  return { host: new Hypr(SIG, { run, runtimeDir }), evals, send, connections, open, listen, unlisten, monitorReads: () => monitorReads };
}

const desktop = (leaks: HostLeak[], extra: Partial<WatchedDesktop> = {}): WatchedDesktop => ({
  id: "ab",
  owner: "1:1",
  pid: 100,
  workspace: "special:kleinagent-ab",
  hostAddress: "0xaaa",
  onLeak: (leak) => leaks.push(leak),
  ...extra,
});

async function until(check: () => boolean, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await sleep(5);
  }
}

describe.skipIf(process.platform === "win32")("the host watcher", () => {
  it("moves any other window of a desktop off the user's screen", async () => {
    const fake = await fakeHost([client("0xaaa", 100, "special:kleinagent-ab"), client("0xbbb", 100), client("0xccc", 200)]);
    const watch = await watchHost(fake.host);
    cleanups.push(() => watch.release());
    const leaks: HostLeak[] = [];
    watch.add(desktop(leaks));
    await until(() => fake.connections.length === 1);
    // The desktop's own window and the user's own windows are left alone.
    fake.send("openwindow>>aaa,special:kleinagent-ab,aquamarine,aquamarine - WAYLAND-1");
    fake.send("openwindow>>ccc,1,foot,user's terminal");
    fake.send("activewindowv2>>bbb");
    fake.send("openwindow>>bbb,1,aquamarine,aquamarine - WAYLAND-2, with a comma");
    await until(() => leaks.length === 1);
    await sleep(50);
    expect(leaks).toEqual([
      { address: "0xbbb", pid: 100, workspace: "1", class: "aquamarine", title: "aquamarine - WAYLAND-2, with a comma", moved: true },
    ]);
    expect(fake.evals).toEqual([hideWindowLua("special:kleinagent-ab", "0xbbb")]);
  });

  it("tells its desktops when what the host's monitors show may have changed, once per burst", async () => {
    const fake = await fakeHost([]);
    const watch = await watchHost(fake.host);
    const other = await watchHost(fake.host);
    cleanups.push(() => watch.release(), () => other.release());
    const changes: Array<{ desktop: string; events: HostEvent[]; shown: ShownWorkspaces }> = [];
    const onShownChange = (desktop: string) => (events: readonly HostEvent[], shown: Promise<ShownWorkspaces>) =>
      void shown.then((read) => changes.push({ desktop, events: [...events], shown: read }));
    watch.add(desktop([], { onShownChange: onShownChange("ab") }));
    other.add(desktop([], { id: "cd", pid: 101, workspace: "special:kleinagent-cd", hostAddress: "0xccc", onShownChange: onShownChange("cd") }));
    await until(() => fake.connections.length === 1);
    const sent = [
      "activewindowv2>>bbb",
      "createworkspace>>special:scratchpad",
      "activespecial>>special:scratchpad,DP-4",
      "activespecialv2>>-98,special:scratchpad,DP-4",
      "workspace>>3",
      "moveworkspace>>3,DP-1",
      "monitoradded>>HDMI-A-1",
      "monitorremoved>>HDMI-A-1",
      "activespecial>>,DP-4",
    ];
    // One write, as a workspace switch's events arrive: one burst.
    fake.connections[0]!.write(sent.map((line) => `${line}\n`).join(""));
    await until(() => changes.length === 2);
    await sleep(50);
    const events = [
      { name: "activespecial", data: "special:scratchpad,DP-4" },
      { name: "workspace", data: "3" },
      { name: "moveworkspace", data: "3,DP-1" },
      { name: "monitoradded", data: "HDMI-A-1" },
      { name: "monitorremoved", data: "HDMI-A-1" },
      { name: "activespecial", data: ",DP-4" },
    ];
    const shown = { active: ["3"], special: ["special:scratchpad"] };
    expect(changes).toEqual([
      { desktop: "ab", events, shown },
      { desktop: "cd", events, shown },
    ]);
    // The desktops share one read of the monitors.
    expect(fake.monitorReads()).toBe(1);
    expect(fake.evals).toEqual([]);
  });

  it("tells its desktops when it loses the host's event socket, connects again, and tells them it is back", async () => {
    const fake = await fakeHost([]);
    const watch = await watchHost(fake.host, { retryMs: 100 });
    cleanups.push(() => watch.release());
    const told: string[] = [];
    const changes: HostEvent[][] = [];
    watch.add(
      desktop([], {
        onWatchLost: () => told.push("lost"),
        onWatchRestored: () => told.push("restored"),
        onShownChange: (events) => changes.push([...events]),
      }),
    );
    await until(() => fake.connections.length === 1);
    // Hyprland drops a reader that falls behind.
    fake.connections[0]!.destroy();
    await until(() => told.length === 1);
    expect(told).toEqual(["lost"]);
    // It connects again by itself, and the desktop hears the host again.
    await until(() => fake.connections.length === 2 && told.length === 2);
    expect(told).toEqual(["lost", "restored"]);
    fake.send("activespecial>>special:scratchpad,DP-4");
    await until(() => changes.length === 1);
    expect(changes).toEqual([[{ name: "activespecial", data: "special:scratchpad,DP-4" }]]);
  });

  it("keeps trying to connect again while the host's event socket is gone", async () => {
    const fake = await fakeHost([]);
    const watch = await watchHost(fake.host, { retryMs: 50 });
    cleanups.push(() => watch.release());
    const told: string[] = [];
    watch.add(desktop([], { onWatchLost: () => told.push("lost"), onWatchRestored: () => told.push("restored") }));
    await until(() => fake.connections.length === 1);
    // The socket is gone for a while: the first attempts fail (ENOENT).
    await fake.unlisten();
    await until(() => told.length === 1);
    await sleep(300);
    expect(told).toEqual(["lost"]);
    expect(fake.connections).toHaveLength(1);
    // Once it is back, a later attempt gets through.
    await fake.listen();
    await until(() => told.length === 2);
    expect(told).toEqual(["lost", "restored"]);
    expect(fake.connections).toHaveLength(2);
  });

  it("tells a desktop that joins while the event socket is lost", async () => {
    // A desktop takes its share of the watch as it starts, and joins once its window is up, maybe after the loss.
    const fake = await fakeHost([]);
    const watch = await watchHost(fake.host, { retryMs: 60_000 });
    cleanups.push(() => watch.release());
    await until(() => fake.connections.length === 1);
    fake.connections[0]!.destroy();
    await sleep(50);
    const told: string[] = [];
    watch.add(desktop([], { onWatchLost: () => told.push("lost") }));
    await until(() => told.length === 1);
    expect(told).toEqual(["lost"]);
  });

  it("is no loss when released", async () => {
    const fake = await fakeHost([]);
    const lost: string[] = [];
    const watch = await watchHost(fake.host, { retryMs: 50 });
    watch.add(desktop([], { onWatchLost: () => lost.push("ab") }));
    await until(() => fake.connections.length === 1);
    watch.release();
    await until(() => fake.open().length === 0);
    await sleep(150);
    expect(lost).toEqual([]);
    // Nor does it connect again.
    expect(fake.connections).toHaveLength(1);
  });

  it("hides with one eval: move without following, then no focus and render unfocused", () => {
    expect(hideWindowLua("special:kleinagent-ab", "0xbbb")).toBe(
      'hl.dispatch(hl.dsp.window.move({ workspace = "special:kleinagent-ab", follow = false, window = "address:0xbbb" })); ' +
        'hl.dispatch(hl.dsp.window.set_prop({ prop = "no_focus", value = "1", window = "address:0xbbb" })); ' +
        'hl.dispatch(hl.dsp.window.set_prop({ prop = "render_unfocused", value = "1", window = "address:0xbbb" }))',
    );
  });

  it("pops out with one eval: to a numbered workspace without following, focusable", () => {
    expect(showWindowLua(3, "0xbbb")).toBe(
      'hl.dispatch(hl.dsp.window.move({ workspace = 3, follow = false, window = "address:0xbbb" })); ' +
        'hl.dispatch(hl.dsp.window.set_prop({ prop = "no_focus", value = "0", window = "address:0xbbb" }))',
    );
    for (const bad of [0, -1, 2.5, Number.NaN]) expect(() => showWindowLua(bad, "0xbbb")).toThrow(RangeError);
  });

  it("reports a window it could not move", async () => {
    const fake = await fakeHost([client("0xbbb", 100)], "error: no such window");
    const watch = await watchHost(fake.host);
    cleanups.push(() => watch.release());
    const leaks: HostLeak[] = [];
    watch.add(desktop(leaks));
    await until(() => fake.connections.length === 1);
    fake.send("openwindow>>bbb,1,aquamarine,x");
    await until(() => leaks.length === 1);
    expect(leaks[0]!.moved).toBe(false);
  });

  it("shares one connection per host and closes it with the last desktop", async () => {
    const fake = await fakeHost([]);
    const first = await watchHost(fake.host);
    const second = await watchHost(fake.host);
    first.add(desktop([]));
    second.add(desktop([], { id: "cd", pid: 101, hostAddress: "0xddd" }));
    await sleep(50);
    expect(fake.connections).toHaveLength(1);
    first.release();
    first.release();
    await sleep(50);
    expect(fake.open()).toHaveLength(1);
    second.release();
    await until(() => fake.open().length === 0);
    // A later desktop opens a new one.
    const third = await watchHost(fake.host);
    cleanups.push(() => third.release());
    await until(() => fake.connections.length === 2);
  });

  it("refuses to start without the host's event socket", async () => {
    const host = new Hypr(SIG, { runtimeDir: join(tmpdir(), "klein-no-such-runtime-dir") });
    await expect(watchHost(host)).rejects.toThrow(/cannot watch/);
    // Nothing is left behind for a later desktop to reuse.
    await expect(watchHost(host)).rejects.toThrow(/cannot watch/);
  });

  it.skipIf(process.platform !== "linux")("finds a desktop's other processes by their marker", async () => {
    // An agent app that connected to the user's display by path.
    const app = spawn("sleep", ["30"], { env: { ...process.env, [DESKTOP_MARKER]: "ab", [OWNER_MARKER]: "1:1" }, stdio: "ignore" });
    const stranger = spawn("sleep", ["30"], { env: { ...process.env, [DESKTOP_MARKER]: "ab", [OWNER_MARKER]: "2:2" }, stdio: "ignore" });
    cleanups.push(() => void app.kill("SIGKILL"));
    cleanups.push(() => void stranger.kill("SIGKILL"));
    await sleep(50);
    const fake = await fakeHost([client("0xeee", app.pid!), client("0xfff", stranger.pid!)]);
    const watch = await watchHost(fake.host);
    cleanups.push(() => watch.release());
    const leaks: HostLeak[] = [];
    watch.add(desktop(leaks));
    await until(() => fake.connections.length === 1);
    // Another Klein's desktop with the same id is that Klein's business.
    fake.send("openwindow>>fff,1,foot,other");
    fake.send("openwindow>>eee,1,foot,agent app");
    await until(() => leaks.length === 1);
    await sleep(50);
    expect(leaks.map((leak) => leak.address)).toEqual(["0xeee"]);
  });
});
