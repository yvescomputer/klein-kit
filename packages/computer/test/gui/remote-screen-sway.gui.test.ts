// What klein-screen does on Sway rather than Hyprland, on a headless one with a
// runtime directory of its own. Runs only with KLEIN_GUI_TESTS=1.

import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeRemoteVideo, type RemoteClientMessage, type RemoteHostMessage } from "@klein-kit/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createScreenHost } from "../../src/index.js";
import type { ScreenHost, ScreenSession } from "../../src/index.js";
import { runFile, sleep } from "../../src/proc.js";
import { buildHelper, has, waitFor } from "./harness.js";

const possible = process.env["KLEIN_GUI_TESTS"] === "1" && process.platform === "linux" && await has("sway") && await has("ffmpeg");

describe.skipIf(!possible)("a Sway screen under remote control", () => {
  let dir: string;
  let sway: ChildProcess;
  let screens: ScreenHost;
  let env: Record<string, string>;
  let session: ScreenSession | undefined;

  const swaymsg = async (...args: string[]) => {
    const ipc = (await readdir(dir)).find((name) => name.startsWith("sway-ipc"))!;
    const { code, stdout } = await runFile("swaymsg", ["-s", join(dir, ipc), ...args], { env: { ...process.env, ...env } });
    expect([args, code, stdout.toString()]).toEqual([args, 0, expect.any(String)]);
  };
  const open = async (display?: string) => {
    const messages: RemoteHostMessage[] = [];
    let frames = 0;
    const opened = session = await screens.open({ session: "sway", viewOnly: false, env, ...(display !== undefined ? { display } : {}) });
    const say = (message: RemoteClientMessage) => opened.message(message);
    opened.start({
      video: (bytes) => { frames++; say({ t: "ack", seq: decodeRemoteVideo(bytes)!.seq }); },
      message: (message) => messages.push(message), end: () => undefined, buffered: () => 0,
    });
    say({ t: "view", width: 1280, height: 720 });
    await waitFor("a picture", async () => frames > 0 || undefined);
    return { say, messages, frames: () => frames, hello: messages[0] as Extract<RemoteHostMessage, { t: "hello" }> };
  };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "klein-sway-"));
    await writeFile(join(dir, "config"), "output * resolution 1280x720\nxwayland disable\n");
    const base: Record<string, string> = { ...process.env as Record<string, string>, XDG_RUNTIME_DIR: dir };
    for (const name of ["WAYLAND_DISPLAY", "DISPLAY", "HYPRLAND_INSTANCE_SIGNATURE", "SWAYSOCK", "DBUS_SESSION_BUS_ADDRESS"]) delete base[name];
    sway = spawn("sway", ["-c", join(dir, "config")], {
      env: { ...base, WLR_BACKENDS: "headless", WLR_LIBINPUT_NO_DEVICES: "1", WLR_RENDERER: "pixman", WLR_NO_HARDWARE_CURSORS: "1" }, stdio: "ignore",
    });
    const socket = await waitFor("sway", async () => (await readdir(dir)).find((name) => /^wayland-\d+$/.test(name)));
    await waitFor("its control socket", async () => (await readdir(dir)).find((name) => name.startsWith("sway-ipc")));
    env = { XDG_RUNTIME_DIR: dir, WAYLAND_DISPLAY: socket, KLEIN_SCREEN_LOCK: "true", KLEIN_SCREEN_ENCODER: "libx264" };
    const built = (await buildHelper(join(dir, "native")))!;
    screens = createScreenHost({ helper: built.replace(/klein-input$/, "klein-screen") });
  });
  afterEach(() => session?.close());
  afterAll(async () => {
    await screens?.dispose();
    const gone = new Promise((resolve) => sway.once("exit", resolve));
    sway.kill();
    await gone;
    await rm(dir, { recursive: true, force: true });
  });

  it("calls a display that doesn't say what it is by its connector", async () => {
    const { displays } = await screens.status({ env });
    expect(displays.map(({ id, name }) => [id, name])).toEqual([["HEADLESS-1", "HEADLESS-1"]]);
  });

  it("never draws a pointer twice that it couldn't look at when it started", async () => {
    await swaymsg("create_output");
    await swaymsg("seat", "-", "cursor", "set", "100", "100");
    // On the other display then. The viewer would draw its own over the one Sway puts in the picture.
    const { hello } = await open("HEADLESS-2");
    await swaymsg("output", "HEADLESS-2", "unplug");
    expect(hello).toMatchObject({ display: "HEADLESS-2", cursor: false });
  });

  it("rests while no display is connected, though an encoder was just starting", async () => {
    const { say, frames } = await open();
    // Another frame rate takes a new encoder, as another bitrate does.
    say({ t: "view", width: 1280, height: 720, fps: 30 });
    await sleep(20);
    await swaymsg("output", "HEADLESS-1", "unplug");
    await sleep(4_000);
    const before = await cpuSeconds(dir);
    await sleep(2_000);
    expect((await cpuSeconds(dir)) - before).toBeLessThan(0.2);
    const seen = frames();
    await swaymsg("create_output");
    await waitFor("the picture's return", async () => frames() > seen || undefined);
  });
});

/** Of every process of the helper built in `dir`. */
async function cpuSeconds(dir: string): Promise<number> {
  let total = 0;
  for (const name of await readdir("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const program = (await readFile(`/proc/${name}/cmdline`, "utf8").catch(() => "")).split("\0")[0];
    if (program !== join(dir, "native", "klein-screen")) continue;
    const stat = await readFile(`/proc/${name}/stat`, "utf8").catch(() => "");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (stat) total += (Number(fields[11]) + Number(fields[12])) / 100;
  }
  return total;
}
