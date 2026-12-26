// ComputerService on macOS against the real helper binary: the wire between
// the TypeScript backend and klein-computer-mac. Opt-in: set KLEIN_MAC_HELPER to
// the built helper ("dist/native/Klein Computer.app/Contents/MacOS/klein-computer-mac");
// CI's macos-helper job does. It works with or without the permissions (a
// helper started from a test has none of its own) and never launches,
// clicks or types into anything.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resultError } from "../../src/bridge-protocol.js";
import type { ToolResult } from "../../src/bridge-protocol.js";
import { MacHelper } from "../../src/macos/client.js";
import { ComputerService } from "../../src/service.js";
import { DEFAULT_COMPUTER_SETTINGS } from "../../src/settings.js";

const HELPER = process.env.KLEIN_MAC_HELPER;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const json = (result: ToolResult) => JSON.parse((result.content[0] as { text: string }).text) as Record<string, any>;

describe.runIf(HELPER && process.platform === "darwin")("ComputerService with the real macOS helper", () => {
  async function setup() {
    const dir = await mkdtemp(join(tmpdir(), "klein-mac-real-"));
    const helpers: MacHelper[] = [];
    const service = new ComputerService({
      platform: "macos",
      host: () => undefined,
      stateDir: dir,
      homesDir: join(dir, "homes"),
      settings: () => ({ ...DEFAULT_COMPUTER_SETTINGS, enabled: true }),
      // Every card is a yes for this chat: the test only looks.
      ask: async () => "chat",
      remember: () => {},
      audit: null,
      macHelper: () => {
        const helper = new MacHelper({ path: HELPER!, kleinPids: [process.pid], timeoutMs: 20_000 });
        helpers.push(helper);
        return helper;
      },
    });
    cleanups.push(async () => {
      await service.dispose();
      for (const helper of helpers) helper.close("test over", true);
      await rm(dir, { recursive: true, force: true });
    });
    return { service, call: (tool: string, args: Record<string, unknown> = {}) => service.call({ chatId: "chat-real", readOnly: true }, tool, args) };
  }

  it("reports the helper and its permissions", async () => {
    const { service, call } = await setup();
    const support = await service.support();
    expect(support.macos).toMatchObject({ helper: true, accessibility: expect.any(Boolean), screenRecording: expect.any(Boolean) });
    expect(support.hostVersion).toMatch(/^macOS \d+/);
    const status = json(await call("computer_status"));
    expect(status).toMatchObject({ platform: "macos", permissions: { accessibility: support.macos!.accessibility, screen_recording: support.macos!.screenRecording } });
    console.log(`real helper: ${JSON.stringify({ ...support.macos, os: support.hostVersion })}`);
  });

  it("lists the Mac's apps by bundle id, with the policy's verdicts", async () => {
    const { call } = await setup();
    const { apps } = json(await call("list_apps", { query: "textedit" }));
    expect(apps).toContainEqual(expect.objectContaining({ app_id: "com.apple.TextEdit", name: "TextEdit", access: "ask" }));
    const terminal = json(await call("list_apps", { query: "com.apple.terminal" })).apps;
    expect(terminal).toContainEqual(expect.objectContaining({ app_id: "com.apple.Terminal", access: "deny", warn: expect.stringMatching(/shell/) }));
  });

  it("lists the user's windows, and looks at one or says which permission is missing", async () => {
    const { service, call } = await setup();
    const started = Date.now();
    const { windows } = json(await call("list_windows"));
    console.log(`real helper: list_windows: ${windows.length} windows in ${Date.now() - started} ms`);
    for (const window of windows) expect(window.window).toMatch(/^m:\d+$/);
    const support = await service.support();
    // Any window of an app the agent may look at (titles come only once an app is allowed).
    const lookable = (window: Record<string, unknown>) =>
      window.blocked === undefined && window.access !== undefined && window.access !== "deny" && window.access !== "blocked";
    const usable =
      windows.find((window: Record<string, unknown>) => lookable(window) && window.on_screen !== false && window.minimized !== true)
      ?? windows.find(lookable);
    if (usable) {
      // With a screenshot (Accessibility and Screen Recording), and the tree alone (Accessibility only).
      for (const includeScreenshot of [true, false]) {
        const before = Date.now();
        const state = await call("get_window_state", { window: usable.window, include_screenshot: includeScreenshot });
        const said = state.isError ? (state.content[0] as { text: string }).text : "ok";
        console.log(`real helper: get_window_state (screenshot: ${includeScreenshot}) ${said.slice(0, 100)} in ${Date.now() - before} ms`);
        const granted = support.macos!.accessibility && (!includeScreenshot || support.macos!.screenRecording);
        if (!granted) {
          expect(resultError(state), said).toBe("PERMISSION_REQUIRED");
          continue;
        }
        expect(state.isError, said).toBeFalsy();
        expect(json(state)).toMatchObject({ window: usable.window, size: [expect.any(Number), expect.any(Number)] });
        expect(state.content.some((part) => part.type === "image")).toBe(includeScreenshot);
      }
    } else {
      console.log("real helper: no window of an app the agent may look at is listed; skipped the look");
    }
    // A read-only chat may look, never act: checked before the window is even looked up.
    expect(resultError(await call("click", { window: usable?.window ?? windows[0]?.window ?? "m:1", x: 1, y: 1 }))).toBe("READ_ONLY");
  });
});
