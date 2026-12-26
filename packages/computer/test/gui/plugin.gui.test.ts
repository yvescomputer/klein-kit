// klein-hypr, loaded only into nested Hyprlands: an agent desktop inside the
// hidden test host stands in for the user's session. One window there logs
// every click and key it gets; another has the "user's" focus. The plugin
// sends events to the first alone, and the seat (cursor, focus) never moves.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AgentDesktop, buildPlugin, Hypr, HyprPlugin, PluginError, reapOrphans, selfTest } from "../../src/index.js";
import type { HyprClient, PluginBuild } from "../../src/index.js";
import { buildHelper, guiEnabled, has, seatState, startTestHost, waitFor } from "./harness.js";
import type { TestHost } from "./harness.js";

const source = fileURLToPath(new URL("../../../../apps/klein/native/klein-hypr/klein-hypr.cpp", import.meta.url));
const inputLog = fileURLToPath(new URL("./apps/input-log.py", import.meta.url));

describe.skipIf(!guiEnabled)("klein-hypr in a nested Hyprland", () => {
  let host: TestHost;
  let user: AgentDesktop;
  let hypr: Hypr;
  let build: PluginBuild;
  let plugin: HyprPlugin;
  let target: HyprClient;
  let other: HyprClient;
  let log: string;
  const entries = async () =>
    (await readFile(log, "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);

  beforeAll(async () => {
    host = await startTestHost();
    build = await buildPlugin({ source, outDir: join(host.dir, "plugin") });
    const helper = await buildHelper(join(host.dir, "native"));
    user = await AgentDesktop.start({
      host: host.hypr,
      stateDir: join(host.dir, "user-state"),
      homesDir: join(host.dir, "user-homes"),
      idleTimeoutMs: 0,
      ...(helper ? { inputHelper: helper } : {}),
    });
    // Its own Hyprland handle: plugins are loaded there, never in the user's.
    hypr = new Hypr(user.hypr.instance);
    plugin = new HyprPlugin(hypr, build);
    if (!(await has("foot")) || !(await has("python3"))) return;
    log = join(host.dir, "plugin-input.jsonl");
    target = await user.waitForWindow(await user.launch(["foot", "--app-id=kleinagent-target", "python3", inputLog, log]));
    await waitFor("the logger", async () => (await entries()).some((entry) => entry.ready) || undefined);
    other = await user.waitForWindow(await user.launch(["foot", "--app-id=kleinagent-other"]));
    // The "user" is in the other window, with the pointer over it.
    await user.focus(other.address);
    const pointer = await user.pointer();
    const clamp = (value: number, max: number) => Math.max(0, Math.min(max - 1, Math.round(value)));
    other = (await user.clients()).find((client) => client.address === other.address) ?? other;
    await pointer.move(clamp(other.at[0] + other.size[0] / 2, user.width), clamp(other.at[1] + other.size[1] / 2, user.height));
  });

  afterAll(async () => {
    await plugin?.unload().catch(() => {});
    await user?.stop();
    await reapOrphans({ desktops: user ? [user.id] : [], includeLive: true });
    await host?.stop();
  });

  it("passes its self-test and loads only for this build", async () => {
    await selfTest(build, { hypr });
    expect(await plugin.loaded()).toBe(false);
    await plugin.load();
    expect(await plugin.version()).toBe(`klein-hypr 1 ${build.hash}`);
  });

  it("clicks and types into a background window, and the seat never moves", async ({ skip }) => {
    if (!target) skip();
    const before = await seatState(hypr);
    const grid = (await entries()).find((entry) => entry.size)!.size as [number, number];
    const [w, h] = target.size;
    await plugin.click(target.address, w / 2, h / 2);
    const press = await waitFor("the click", async () => (await entries()).find((entry) => entry.press === true));
    expect(Math.abs(Number(press.col) - grid[0] / 2)).toBeLessThanOrEqual(2);
    expect(Math.abs(Number(press.row) - grid[1] / 2)).toBeLessThanOrEqual(2);
    // a, shift+a, 1, Return (evdev 30, 30, 2, 28).
    await plugin.keys(target.address, [[0, 30], [1, 30], [0, 2], [0, 28]]);
    const typed = await waitFor("the keys", async () => {
      const all = (await entries()).flatMap((entry) => (typeof entry.text === "string" ? [entry.text] : [])).join("");
      return all.includes("\r") ? all : undefined;
    });
    expect(typed).toBe("aA1\r");
    expect(await seatState(hypr)).toEqual(before);
  });

  it("refuses the window that has the user's focus, and one that isn't there", async ({ skip }) => {
    if (!other) skip();
    await expect(plugin.click(other.address, 5, 5)).rejects.toThrow(/keyboard focus|pointer/);
    await expect(plugin.keys("0x1", [[0, 30]])).rejects.toBeInstanceOf(PluginError);
    // Still answering: nothing took the compositor down.
    expect(await hypr.request(["version"])).toMatch(/Hyprland/);
  });

  it("unloads", async () => {
    await plugin.unload();
    expect(await plugin.loaded()).toBe(false);
  });
});
