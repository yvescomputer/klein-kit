// ComputerService on macOS, against a fake helper process (fixtures/fake-mac.mjs)
// that speaks the real protocol: the tools, the user's say about each app,
// Stop, read-only, suspensions, the audit log, the action log and the live
// view, end to end through MacHelper. Runs on every OS.

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { AuditLog } from "../../src/audit.js";
import { resultError } from "../../src/bridge-protocol.js";
import type { ToolResult } from "../../src/bridge-protocol.js";
import { MacHelper } from "../../src/macos/client.js";
import { OBSERVATION_TOOLS } from "../../src/observation-tools.js";
import { BROWSER_TOOLS } from "../../src/browser-tools.js";
import type { ComputerAction } from "../../src/log.js";
import { ComputerService } from "../../src/service.js";
import type { ComputerPrompt, ComputerState, PromptAnswer } from "../../src/service.js";
import { DEFAULT_COMPUTER_SETTINGS } from "../../src/settings.js";
import type { AccessScope, AppAccess, ComputerSettings } from "../../src/settings.js";
import { MAC_SERVER_INSTRUCTIONS, MAC_TOOL_NAMES, MAC_TOOLS, toolsFor, TOOLS } from "../../src/tools.js";

const fake = fileURLToPath(new URL("../fixtures/fake-mac.mjs", import.meta.url));
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Setup {
  settings?: Partial<ComputerSettings>;
  answer?: (prompt: ComputerPrompt, signal: AbortSignal) => Promise<PromptAnswer> | PromptAnswer;
  env?: Record<string, string>;
  helper?: boolean;
}

async function setup(options: Setup = {}) {
  const dir = await mkdtemp(join(tmpdir(), "klein-mac-service-"));
  const log = join(dir, "helper.jsonl");
  let settings: ComputerSettings = { ...DEFAULT_COMPUTER_SETTINGS, enabled: true, ...options.settings };
  const prompts: ComputerPrompt[] = [];
  const remembered: Array<[string, AccessScope, AppAccess]> = [];
  const actions: ComputerAction[] = [];
  const states: ComputerState[] = [];
  const helpers: MacHelper[] = [];
  const audit = new AuditLog(join(dir, "audit"));
  const service = new ComputerService({
    platform: "macos",
    host: () => undefined,
    stateDir: dir,
    homesDir: join(dir, "homes"),
    settings: () => settings,
    ask: async (prompt, signal) => {
      prompts.push(prompt);
      return (await options.answer?.(prompt, signal)) ?? "deny";
    },
    remember: (appId, scope, access) => {
      remembered.push([appId, scope, access]);
      settings = { ...settings, apps: { ...settings.apps, [appId]: { ...settings.apps[appId], [scope]: access } } };
    },
    onAction: (action) => actions.push(action),
    onState: (state) => states.push(state),
    audit,
    macHelper:
      options.helper === false
        ? () => undefined
        : () => {
            const helper = new MacHelper({
              path: process.execPath,
              args: [fake],
              env: { ...process.env, FAKE_MAC_LOG: log, ...options.env },
              kleinPids: [process.pid],
              timeoutMs: 5000,
              cancelGraceMs: 300,
            });
            helpers.push(helper);
            return helper;
          },
  });
  cleanups.push(async () => {
    await service.dispose();
    for (const helper of helpers) helper.close("test over", true);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const chat = { chatId: "chat-1" };
  const call = (tool: string, args: Record<string, unknown> = {}, signal?: AbortSignal, who = chat) => service.call(who, tool, args, signal);
  /** The commands the helpers received, in order. */
  const received = async () =>
    (await readFile(log, "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { cmd: string; args: Record<string, unknown> });
  return { service, call, prompts, remembered, actions, states, audit, received, dir, chat, setSettings: (next: Partial<ComputerSettings>) => (settings = { ...settings, ...next }) };
}

const text = (result: ToolResult) => (result.content[0] as { text: string }).text;
const json = (result: ToolResult) => JSON.parse(text(result)) as Record<string, any>;
const allow = (answer: PromptAnswer) => () => answer;

describe("the macOS tools", () => {
  it("are their own list: paste and select_text instead of the agent desktop's clipboard", () => {
    expect(MAC_TOOLS.map((tool) => tool.name)).toEqual([...MAC_TOOL_NAMES]);
    expect(toolsFor("macos").map((tool) => tool.name)).toEqual(expect.arrayContaining([...MAC_TOOL_NAMES, "browser_open", "browser_read"]));
    expect(toolsFor("linux")).toEqual([...TOOLS, ...BROWSER_TOOLS, ...OBSERVATION_TOOLS]);
    expect(MAC_TOOL_NAMES).not.toContain("clipboard");
    for (const tool of ["drag", "paste", "select_text", "focus_window"]) expect(MAC_TOOL_NAMES).toContain(tool);
    // Both act on elements from the accessibility tree.
    expect(TOOLS.map((tool) => tool.name)).toContain("set_value");
    // Nothing tells the agent it may not act in the app the user is using, or open menus.
    const said = JSON.stringify(MAC_TOOLS) + MAC_SERVER_INSTRUCTIONS;
    expect(said).not.toMatch(/will not (act|click)|Right clicks and pop-up menus are refused|Menus are refused|Copy, cut and paste are refused/);
    expect(MAC_TOOLS.find((tool) => tool.name === "focus_window")?.description).toMatch(/only when background input does not work/);
  });
});

describe("ComputerService on macOS", () => {
  it("checks the result of a single action using a fresh full tree, ignoring changing revision numbers", async () => {
    const { call, received, actions, prompts } = await setup({ answer: allow("chat") });
    const view = { window: "m:101", include_screenshot: false };
    const first = json(await call("observe_ui", view));
    expect(first).toMatchObject({ matched: true, polls: 1 });
    const same = json(await call("observe_ui", { ...view, after: first.observation, timeout_ms: 0 }));
    expect(same).toMatchObject({ matched: false, observation: first.observation });
    const changed = await call("act_and_observe", {
      ...view, after: first.observation, action: "type_text", arguments: { text: "Check this" },
      contains: "CHECK THIS", stable_ms: 25, include_screenshot: true,
    });
    expect(json(changed)).toMatchObject({ matched: true, action_performed: "type_text" });
    expect(json(changed).observation).not.toBe(first.observation);
    expect(changed.content.at(-1)).toMatchObject({ type: "image" });
    expect((await received()).filter((step) => step.cmd === "type_text")).toHaveLength(1);
    expect((await received()).filter((step) => step.cmd === "get_window_state" && step.args.include_screenshot)).toHaveLength(1);
    expect(prompts).toHaveLength(1);
    expect(actions.map((action) => action.tool)).toEqual(["observe_ui", "observe_ui", "type_text", "act_and_observe"]);
  });

  it("validates the entire observation before acting and keeps read-only and app gates", async () => {
    const { call, received, service } = await setup();
    const edit = { window: "m:101", action: "type_text", arguments: { text: "not sent" } };
    for (const invalid of [
      { timeout_ms: -1 }, { tab: "t5" }, { contains: "" }, { action: "act_and_observe" }, { action: "browser_click" },
      { arguments: { window: "m:102", text: "not sent" } }, { stable_ms: 10000 }, { after: "old" },
    ]) expect(resultError(await call("act_and_observe", { ...edit, ...invalid }))).toBe("INVALID_ARGUMENT");
    expect(resultError(await service.call({ chatId: "read", readOnly: true }, "act_and_observe", edit))).toBe("READ_ONLY");
    expect(resultError(await call("act_and_observe", edit))).toBe("APP_DENIED");
    expect((await received()).filter((step) => step.cmd === "type_text")).toHaveLength(0);
  });

  it("stops watching immediately when a chat closes and never starts another read", async () => {
    const { service, call, received } = await setup({ answer: allow("chat") });
    const watching = call("observe_ui", { window: "m:101", contains: "not present", timeout_ms: 20000 });
    await expect.poll(async () => (await received()).some((item) => item.cmd === "get_window_state")).toBe(true);
    await service.closeChat("chat-1");
    expect(resultError(await watching)).toBe("STOPPED_BY_USER");
    expect(service.state().chats).toEqual([]);
  });

  it("reports an observation failure without repeating a completed action", async () => {
    const { call, received } = await setup({ answer: allow("chat"), env: { FAKE_MAC_SCREEN: "0" } });
    const checked = await call("act_and_observe", { window: "m:101", action: "type_text", arguments: { text: "Hello" } });
    expect(resultError(checked)).toBe("PERMISSION_REQUIRED");
    expect(checked.content.at(-1)).toMatchObject({ type: "text", text: expect.stringContaining("Do not repeat") });
    expect((await received()).filter((step) => step.cmd === "type_text")).toHaveLength(1);
  });

  it("reports the helper's permissions in computer_status and in support()", async () => {
    const { call, service } = await setup({ env: { FAKE_MAC_SCREEN: "0" } });
    const status = json(await call("computer_status"));
    expect(status).toMatchObject({
      enabled: true,
      platform: "macos",
      permissions: { accessibility: true, screen_recording: false },
      capabilities: { accessibility: true, screenshots: false, drag: true, clipboard: true, menus: true },
    });
    const support = await service.support(true);
    expect(support).toMatchObject({ available: true, macos: { helper: true, accessibility: true, screenRecording: false } });
    expect(support.reason).toMatch(/Screen Recording/);
  });

  it("is unavailable without Accessibility, and says so", async () => {
    const { service } = await setup({ env: { FAKE_MAC_AX: "0" } });
    const support = await service.support();
    expect(support.available).toBe(false);
    expect(support.reason).toMatch(/needs the Accessibility permission/);
  });

  it("says when this build has no helper", async () => {
    const { call, service } = await setup({ helper: false });
    expect((await service.support()).macos).toEqual({ helper: false, accessibility: false, screenRecording: false });
    expect(resultError(await call("list_windows"))).toBe("MISSING_DEPENDENCY");
  });

  it("refuses the agent desktop's tools, Take over and Pop out", async () => {
    const { call, service } = await setup();
    expect(resultError(await call("clipboard", { action: "read" }))).toBe("UNKNOWN_TOOL");
    await expect(service.takeOver("chat-1")).rejects.toThrow(/your own apps/);
    await expect(service.popOut("chat-1", 2)).rejects.toThrow(/your own apps/);
    expect(service.platform).toBe("macos");
    expect(await service.profiles()).toEqual([]);
  });

  it("lists the user's windows, titles only for apps the user allowed", async () => {
    const { call, setSettings } = await setup({ settings: { apps: { "com.apple.Safari": { user: "never" } } } });
    const { windows } = json(await call("list_windows"));
    expect(windows).toEqual([
      // Not answered for yet: that it is open, and how to ask, not what it shows.
      {
        window: "m:101",
        app_id: "com.apple.TextEdit",
        app_name: "TextEdit",
        access: "ask",
        note: "Call get_window_state to see this window; Klein asks the user first.",
      },
      { window: "m:102", app_id: "com.apple.Terminal", app_name: "Terminal", access: "ask", note: expect.any(String) },
      { window: "m:103", app_name: "1Password", blocked: "a password manager or the keychain" },
      // An app the user said Never to: that it is open, not what it shows.
      { window: "m:105", app_id: "com.apple.Safari", app_name: "Safari", access: "deny" },
    ]);
    expect(JSON.stringify(windows)).not.toContain("Bank login");
    expect(JSON.stringify(windows)).not.toContain("Untitled");
    setSettings({ allowTerminals: true, apps: { "com.apple.Terminal": { user: "allow" }, "com.apple.TextEdit": { user: "allow" } } });
    // 2560x1600 points: its screenshot is 1280x800, the space the agent's coordinates are in.
    expect(json(await call("list_windows", { app_id: "com.apple.Terminal" })).windows).toEqual([
      expect.objectContaining({ window: "m:102", title: "zsh", size: [1280, 800], access: "allow" }),
    ]);
    expect(json(await call("list_windows", { app_id: "com.apple.TextEdit" })).windows).toEqual([
      expect.objectContaining({ window: "m:101", title: "Untitled", size: [800, 600], in_use_by_user: false, access: "allow" }),
    ]);
  });

  it("asks before the first look at an app, and Always allow is saved for the user's own windows", async () => {
    const { call, prompts, remembered, received, actions } = await setup({ answer: allow("always") });
    const result = await call("get_window_state", { window: "m:101" });
    expect(result.isError).toBeFalsy();
    expect(prompts).toEqual([
      expect.objectContaining({ kind: "access", scope: "user", platform: "macos", app: { id: "com.apple.TextEdit", name: "TextEdit" } }),
    ]);
    expect(remembered).toEqual([["com.apple.TextEdit", "user", "allow"]]);
    expect(json(result)).toMatchObject({ window: "m:101", app_id: "com.apple.TextEdit", title: "Untitled", size: [800, 600], rev: 1, in_use_by_user: false });
    // The tree as text of its own, then the screenshot.
    expect(result.content.map((part) => part.type)).toEqual(["text", "text", "image"]);
    expect((result.content[1] as { text: string }).text).toMatch(/^e0 window "Untitled"/);
    expect(result.content[2]).toMatchObject({ type: "image", mimeType: "image/jpeg" });
    // Asked once: the next look goes straight through.
    await call("get_window_state", { window: "m:101", include_screenshot: false });
    expect(prompts).toHaveLength(1);
    expect((await received()).filter((entry) => entry.cmd === "get_window_state")).toHaveLength(2);
    expect(actions.map((action) => action.text)).toEqual(["Looked at TextEdit", "Looked at TextEdit"]);
  });

  it("never sends anything to an app the user denied, and asks no more in that chat", async () => {
    const { call, prompts, received } = await setup({ answer: allow("deny") });
    expect(resultError(await call("get_window_state", { window: "m:101" }))).toBe("APP_DENIED");
    expect(resultError(await call("type_text", { window: "m:101", text: "hi" }))).toBe("APP_DENIED");
    expect(prompts).toHaveLength(1);
    expect((await received()).map((entry) => entry.cmd)).not.toContain("get_window_state");
    expect((await received()).map((entry) => entry.cmd)).not.toContain("type_text");
  });

  it("asks before a terminal whatever is saved for it, and keeps blocked apps off whatever the settings say", async () => {
    const { call, prompts } = await setup({ answer: allow("chat"), settings: { apps: { "com.1password.1password": { user: "allow" }, "com.apple.Terminal": { user: "allow" } } } });
    expect(resultError(await call("get_window_state", { window: "m:103" }))).toBe("APP_BLOCKED");
    expect(resultError(await call("launch_app", { app_id: "com.1password.1password" }))).toBe("APP_BLOCKED");
    expect(prompts).toEqual([]);
    expect((await call("get_window_state", { window: "m:102" })).isError).toBeFalsy();
    expect(prompts[0]).toMatchObject({ app: { id: "com.apple.Terminal" }, persistable: false, warning: expect.stringMatching(/shell/) });
  });

  it("acts through the helper: elements, points, keys, values and actions", async () => {
    const { call, received, actions } = await setup({ settings: { apps: { "com.apple.TextEdit": { user: "allow" } } } });
    await call("get_window_state", { window: "m:101" });
    expect(json(await call("click", { window: "m:101", element: "e2", rev: 1 }))).toMatchObject({ ok: true, route: "accessibility" });
    expect(json(await call("click", { window: "m:101", x: 30, y: 50, count: 2 }))).toMatchObject({ ok: true, route: "events" });
    expect(json(await call("type_text", { window: "m:101", text: "hello", element: "e1" }))).toMatchObject({ ok: true, typed: 5, verified: true });
    expect(json(await call("press_key", { window: "m:101", keys: "cmd+a Delete" }))).toEqual({ ok: true });
    expect(json(await call("scroll", { window: "m:101", x: 10, y: 10, dy: 3 }))).toMatchObject({ ok: true, changed: true });
    expect(json(await call("set_value", { window: "m:101", element: "e1", value: "replaced" }))).toMatchObject({ ok: true, verified: true });
    expect(json(await call("perform_action", { window: "m:101", element: "e2", action: "press" }))).toMatchObject({ ok: true });
    const sent = (await received()).filter((entry) => !["hello", "list_windows", "get_window_state"].includes(entry.cmd));
    expect(sent).toEqual([
      { cmd: "click", args: { window_id: 101, element: "e2", rev: 1, button: "left", count: 1 }, pid: expect.any(Number) },
      { cmd: "click", args: { window_id: 101, x: 30, y: 50, button: "left", count: 2 }, pid: expect.any(Number) },
      { cmd: "type_text", args: { window_id: 101, text: "hello", element: "e1" }, pid: expect.any(Number) },
      { cmd: "press_key", args: { window_id: 101, keys: "cmd+a" }, pid: expect.any(Number) },
      { cmd: "press_key", args: { window_id: 101, keys: "Delete" }, pid: expect.any(Number) },
      { cmd: "scroll", args: { window_id: 101, x: 10, y: 10, dx: 0, dy: 3 }, pid: expect.any(Number) },
      { cmd: "set_value", args: { window_id: 101, element: "e1", value: "replaced" }, pid: expect.any(Number) },
      { cmd: "perform_action", args: { window_id: 101, element: "e2", action: "press" }, pid: expect.any(Number) },
    ]);
    expect(actions.map((action) => action.text)).toEqual([
      "Looked at TextEdit",
      "Clicked in TextEdit",
      "Double-clicked in TextEdit",
      'Typed text in TextEdit',
      "Pressed keys in TextEdit",
      "Scrolled down in TextEdit",
      'Set a value in TextEdit',
      "Pressed a button in TextEdit",
    ]);
    // Where it clicked, in the window's screenshot pixels, for the live view's ripple.
    expect(actions[2]).toMatchObject({ point: { x: 30, y: 50 } });
  });

  it("checks arguments before anything reaches the helper", async () => {
    const { call, received } = await setup({ settings: { apps: { "com.apple.TextEdit": { user: "allow" } } } });
    expect(resultError(await call("click", { window: "a1:1", x: 1, y: 1 }))).toBe("INVALID_ARGUMENT");
    expect(resultError(await call("click", { window: "m:101" }))).toBe("INVALID_ARGUMENT");
    expect(resultError(await call("click", { window: "m:101", x: 4 }))).toBe("INVALID_ARGUMENT");
    expect(resultError(await call("set_value", { window: "m:101", value: "x" }))).toBe("INVALID_ARGUMENT");
    expect(resultError(await call("launch_app", { app_id: "com.apple.TextEdit", args: ["--renderer-cmd-prefix=/bin/sh"] }))).toBe("INVALID_ARGUMENT");
    expect(resultError(await call("click", { window: "m:101", x: 1, y: 1, modifiers: "cmd+hyper" }))).toBe("INVALID_ARGUMENT");
    expect(resultError(await call("click", { window: "m:101", x: 1, y: 1, hold_ms: 6000 }))).toBe("INVALID_ARGUMENT");
    expect(resultError(await call("drag", { window: "m:101", from_x: 1, from_y: 1, to_x: 5 }))).toBe("INVALID_ARGUMENT");
    expect(resultError(await call("drag", { window: "m:101", from_element: "x1", to_x: 5, to_y: 5 }))).toBe("INVALID_ARGUMENT");
    expect(resultError(await call("paste", { window: "m:101", text: "" }))).toBe("INVALID_ARGUMENT");
    expect(resultError(await call("paste", { window: "m:101", text: "x", format: "rtf" }))).toBe("INVALID_ARGUMENT");
    expect(resultError(await call("select_text", { window: "m:101", text: "x" }))).toBe("INVALID_ARGUMENT");
    expect(resultError(await call("select_text", { window: "m:101", element: "e1", text: "x", selection_type: "word" }))).toBe("INVALID_ARGUMENT");
    expect(resultError(await call("scroll", { window: "m:101", element: "e1", dy: 1, unit: "screen" }))).toBe("INVALID_ARGUMENT");
    expect(text(await call("get_window_state", {}))).toMatch(/pass window .* or app_id/);
    expect((await received()).map((entry) => entry.cmd)).toEqual([]);
  });

  it("acts in the app the user is using too, once they pause, and says it waited", async () => {
    const { call, received, audit, dir } = await setup({ settings: { apps: { "com.apple.Safari": { user: "allow" } } } });
    const state = json(await call("get_window_state", { window: "m:105" }));
    expect(state).toMatchObject({ in_use_by_user: true, note: expect.stringMatching(/waits for them to pause/) });
    const typed = json(await call("type_text", { window: "m:105", text: "x", element: "e1" }));
    expect(typed).toMatchObject({ ok: true, note: "Waited 1.6 s for the user to pause in Safari." });
    // Several chords: every note the helper sent.
    expect(json(await call("press_key", { window: "m:105", keys: "Down cmd+v" })).note).toBe(
      "Waited 1.6 s for the user to pause in Safari. Waited 1.6 s for the user to pause in Safari.",
    );
    expect((await received()).filter((entry) => entry.cmd === "press_key").map((entry) => entry.args.keys)).toEqual(["Down", "cmd+v"]);
    await audit.flush();
    const lines = (await readFile(join(dir, "audit", "chat-1.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    expect(lines.find((line) => line.tool === "type_text")).toMatchObject({ note: "Waited for the user to pause." });
  });

  it("opens menus and right clicks, which then show up in get_window_state with their own pictures", async () => {
    const { call, received, actions } = await setup({ settings: { apps: { "com.apple.TextEdit": { user: "allow" } } } });
    await call("get_window_state", { window: "m:101" });
    expect(json(await call("click", { window: "m:101", x: 200, y: 120, button: "right" }))).toMatchObject({ ok: true, route: "events" });
    const open = await call("get_window_state", { window: "m:101" });
    expect(json(open)).toMatchObject({ diff: true, open: ["menu @200,120,160,60"] });
    // Only what changed: the menu's lines, under the header.
    expect((open.content[1] as { text: string }).text).toBe(
      [
        "(diff from rev 1: 3 added, 0 removed, 0 changed; pass diff: false for the whole tree)",
        "+ menu (open) @200,120,160,60",
        '+ e4 menu item "Copy" @200,124,160,24 actions=press',
        '+ e5 menu item "Paste" @200,150,160,24 actions=press',
      ].join("\n"),
    );
    // The window's picture, then the menu's, placed in the window's.
    expect(open.content.map((part) => part.type)).toEqual(["text", "text", "image", "text", "image"]);
    expect((open.content[3] as { text: string }).text).toBe("menu at 200,120 size 160×60 in this window's screenshot pixels:");
    // An item by its element id closes it; diff: false sends the whole tree.
    await call("click", { window: "m:101", element: "e5" });
    const whole = await call("get_window_state", { window: "m:101", diff: false, include_screenshot: false });
    expect(json(whole)).not.toHaveProperty("diff");
    expect((whole.content[1] as { text: string }).text).toMatch(/^e0 window "Untitled"/);
    expect((await call("get_window_state", { window: "m:101", include_screenshot: false })).content[1]).toMatchObject({ text: "(no changes since rev 3)" });
    expect(json(await call("perform_action", { window: "m:101", element: "e1", action: "show menu" }))).toMatchObject({ ok: true });
    expect(json(await call("get_window_state", { window: "m:101", include_screenshot: false }))).toMatchObject({ open: ["menu @20,60,160,60"] });
    expect(json(await call("press_key", { window: "m:101", keys: "Escape" }))).toEqual({ ok: true });
    const sent = (await received()).filter((entry) => entry.cmd === "get_window_state").map((entry) => entry.args);
    expect(sent[0]).toEqual({ window_id: 101, include_screenshot: true, include_tree: true });
    expect(sent[2]).toEqual({ window_id: 101, include_screenshot: false, include_tree: true, diff: false, since_rev: 2 });
    expect(actions.map((action) => action.text)).toContain("Right-clicked in TextEdit");
  });

  it("diffs each chat's tree from what that chat read, never from another chat's look", async () => {
    const { call } = await setup({ settings: { apps: { "com.apple.TextEdit": { user: "allow" } } } });
    const other = { chatId: "chat-2" };
    await call("get_window_state", { window: "m:101", include_screenshot: false });
    // chat-2 has not seen this window: the whole tree, though the helper has one to diff from.
    const first = await call("get_window_state", { window: "m:101", include_screenshot: false }, undefined, other);
    expect(json(first)).not.toHaveProperty("diff");
    expect((first.content[1] as { text: string }).text).toMatch(/^e0 window "Untitled"/);
    // chat-1's baseline moved on with chat-2's look, so chat-1 gets the whole tree too, then diffs again.
    expect(json(await call("get_window_state", { window: "m:101", include_screenshot: false }))).not.toHaveProperty("diff");
    expect((await call("get_window_state", { window: "m:101", include_screenshot: false })).content[1]).toMatchObject({ text: "(no changes since rev 3)" });
  });

  it("drags, pastes, selects text and clicks with keys held", async () => {
    const { call, received, actions, service } = await setup({ settings: { apps: { "com.apple.TextEdit": { user: "allow" } } } });
    expect(json(await call("drag", { window: "m:101", from_x: 10, from_y: 20, to_element: "e2", rev: 1, modifiers: "Option" }))).toMatchObject({
      ok: true,
      route: "events",
      changed: true,
    });
    expect(json(await call("drag", { window: "m:101", from_element: "e1", to_x: 300, to_y: 40, hold_ms: 400 }))).toMatchObject({ ok: true });
    // The live view's cursor is where the last drag let go.
    expect(await service.liveFrame("chat-1", 640)).toMatchObject({ pointer: { x: 300, y: 40 } });
    expect(json(await call("paste", { window: "m:101", text: "# Plan\n\nfirst, then second", format: "md", element: "e1" }))).toMatchObject({
      ok: true,
      pasted: 26,
      restored: true,
    });
    expect(json(await call("select_text", { window: "m:101", element: "e1", text: "second", prefix: "then " }))).toMatchObject({ ok: true, range: [20, 6] });
    expect(json(await call("get_window_state", { window: "m:101", include_screenshot: false }))).toMatchObject({
      selected_text: "second",
      focused: expect.stringMatching(/^e1 text area/),
    });
    expect(json(await call("select_text", { window: "m:101", element: "e1", text: "first", selection_type: "cursor_after" }))).toMatchObject({ range: [13, 0] });
    expect(resultError(await call("select_text", { window: "m:101", element: "e1", text: "third" }))).toBe("FAILED");
    expect(json(await call("click", { window: "m:101", element: "e2", modifiers: "shift+Command" }))).toMatchObject({ ok: true, route: "events" });
    expect(json(await call("scroll", { window: "m:101", element: "e1", dy: 2, unit: "page" }))).toMatchObject({ ok: true });
    const sent = (await received()).filter((entry) => !["hello", "list_windows", "get_window_state"].includes(entry.cmd)).map(({ cmd, args }) => ({ cmd, args }));
    expect(sent).toEqual([
      { cmd: "drag", args: { window_id: 101, from_x: 10, from_y: 20, to_element: "e2", rev: 1, modifiers: "alt" } },
      { cmd: "drag", args: { window_id: 101, from_element: "e1", to_x: 300, to_y: 40, hold_ms: 400 } },
      { cmd: "paste", args: { window_id: 101, text: "# Plan\n\nfirst, then second", format: "md", element: "e1" } },
      { cmd: "select_text", args: { window_id: 101, element: "e1", text: "second", prefix: "then " } },
      { cmd: "select_text", args: { window_id: 101, element: "e1", text: "first", selection_type: "cursor_after" } },
      { cmd: "select_text", args: { window_id: 101, element: "e1", text: "third" } },
      { cmd: "click", args: { window_id: 101, element: "e2", button: "left", count: 1, modifiers: "shift+cmd" } },
      { cmd: "scroll", args: { window_id: 101, element: "e1", dx: 0, dy: 2, unit: "page" } },
    ]);
    expect(actions.map((action) => action.text)).toEqual([
      "Dragged in TextEdit",
      "Dragged in TextEdit",
      'Pasted text in TextEdit',
      'Selected text in TextEdit',
      "Looked at TextEdit",
      'Moved the caret in TextEdit',
      'Selected text in TextEdit · failed',
      "Clicked with shift+Command in TextEdit",
      "Scrolled down in TextEdit",
    ]);
  });

  it("brings a window to the front only when asked to, and the audit log says so", async () => {
    const { call, audit, dir } = await setup({ settings: { apps: { "com.apple.TextEdit": { user: "allow" } } } });
    expect(json(await call("focus_window", { window: "m:101" }))).toMatchObject({ ok: true, activated: true, note: expect.stringMatching(/in front of the user now/) });
    expect(json(await call("list_windows", { app_id: "com.apple.TextEdit" })).windows[0]).toMatchObject({ in_use_by_user: true });
    await audit.flush();
    const lines = (await readFile(join(dir, "audit", "chat-1.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    expect(lines[0]).toMatchObject({ tool: "focus_window", window: "m:101", ok: true, note: expect.stringMatching(/Brought the window to the front/) });
  });

  it("looks at an app by its bundle id: its front window, opening the app in the background first", async () => {
    const { call, prompts, received } = await setup({ answer: allow("chat"), settings: { apps: { "com.apple.TextEdit": { user: "allow" } } } });
    expect(json(await call("get_window_state", { app_id: "com.apple.TextEdit", include_screenshot: false }))).toMatchObject({ window: "m:101", title: "Untitled" });
    expect((await received()).map((entry) => entry.cmd)).not.toContain("launch_app");
    // Notes is not running: it opens, after the user's say, and its new window is the one.
    expect(json(await call("get_window_state", { app_id: "com.apple.notes" }))).toMatchObject({ window: "m:200", app_id: "com.apple.Notes" });
    expect(prompts).toEqual([expect.objectContaining({ kind: "access", app: { id: "com.apple.Notes", name: "Notes" } })]);
    expect((await received()).find((entry) => entry.cmd === "launch_app")?.args).toEqual({ app_id: "com.apple.Notes" });
    expect(resultError(await call("get_window_state", { app_id: "com.1password.1password" }))).toBe("APP_BLOCKED");
    expect(resultError(await call("get_window_state", { app_id: "com.example.nothing" }))).toBe("NO_SUCH_APP");
  });

  it("launches an app in the background after asking, and opens its window for the agent", async () => {
    const { call, prompts, received } = await setup({ answer: allow("chat") });
    const url = pathToFileURL("/Users/me/todo.txt").href;
    const launched = json(await call("launch_app", { app_id: "com.apple.notes", url: "/Users/me/todo.txt" }));
    expect(launched).toMatchObject({ app_id: "com.apple.Notes", windows: ["m:200"] });
    expect(prompts[0]).toMatchObject({ kind: "access", scope: "user", app: { id: "com.apple.Notes", name: "Notes" }, detail: `Notes ${url}` });
    expect((await received()).find((entry) => entry.cmd === "launch_app")?.args).toEqual({ app_id: "com.apple.Notes", url });
    // Allowed for the chat: its window needs no second card.
    expect((await call("get_window_state", { window: "m:200" })).isError).toBeFalsy();
    expect(prompts).toHaveLength(1);
    expect(resultError(await call("launch_app", { app_id: "com.example.nothing" }))).toBe("NO_SUCH_APP");
  });

  it("opens a window in the app the user is using too", async () => {
    const { call, prompts, received } = await setup({ settings: { apps: { "com.apple.Safari": { user: "allow" } } } });
    expect(json(await call("launch_app", { app_id: "com.apple.Safari", url: "https://example.com" }))).toMatchObject({ app_id: "com.apple.Safari", windows: ["m:200"] });
    expect(prompts).toHaveLength(0);
    expect((await received()).find((entry) => entry.cmd === "launch_app")?.args).toEqual({ app_id: "com.apple.Safari", url: "https://example.com" });
  });

  it("lets a read-only chat look but not act", async () => {
    const { call, received } = await setup({ settings: { apps: { "com.apple.TextEdit": { user: "allow" } } } });
    const reader = { chatId: "chat-ro", readOnly: true };
    expect((await call("get_window_state", { window: "m:101" }, undefined, reader)).isError).toBeFalsy();
    for (const [tool, args] of [
      ["click", { window: "m:101", x: 1, y: 1 }],
      ["type_text", { window: "m:101", text: "x" }],
      ["set_value", { window: "m:101", element: "e1", value: "x" }],
      ["launch_app", { app_id: "com.apple.TextEdit" }],
      ["drag", { window: "m:101", from_x: 1, from_y: 1, to_x: 9, to_y: 9 }],
      ["paste", { window: "m:101", text: "x" }],
      ["select_text", { window: "m:101", element: "e1", text: "x" }],
      ["focus_window", { window: "m:101" }],
      // Looking at an app that is not running would open it.
      ["get_window_state", { app_id: "com.apple.Notes" }],
    ] as const) {
      expect(resultError(await call(tool, args, undefined, reader))).toBe("READ_ONLY");
    }
    const cmds = (await received()).map((entry) => entry.cmd);
    for (const cmd of ["click", "drag", "paste", "select_text", "focus_window", "launch_app"]) expect(cmds).not.toContain(cmd);
  });

  it("Stop ends an action under way at once, kills the helper, and refuses until Resume", async () => {
    const { call, service, received } = await setup({ settings: { apps: { "com.apple.TextEdit": { user: "allow" } } } });
    await call("list_windows");
    const started = Date.now();
    const stuck = call("click", { window: "m:101", element: "e99" });
    // The click has reached the helper (it never answers it).
    while (!(await received()).some((entry) => entry.cmd === "click")) await new Promise((resolve) => setTimeout(resolve, 10));
    await service.stop("chat-1");
    expect(resultError(await stuck)).toBe("STOPPED_BY_USER");
    expect(Date.now() - started).toBeLessThan(3000);
    expect(resultError(await call("list_windows"))).toBe("STOPPED_BY_USER");
    service.resume("chat-1");
    // A fresh helper answers.
    expect(json(await call("list_windows")).windows.length).toBeGreaterThan(0);
    const pids = new Set((await received()).filter((entry) => entry.cmd === "hello").map((entry) => (entry as { pid?: number }).pid));
    expect(pids.size).toBe(2);
  });

  it("keeps an app an action took the user's focus from suspended, across helper restarts and Resume All, until its own Resume", async () => {
    const { call, service, received } = await setup({ settings: { apps: { "com.apple.TextEdit": { user: "allow" } } } });
    const stolen = await call("type_text", { window: "m:101", text: "STEAL" });
    expect(resultError(stolen)).toBe("APP_SUSPENDED");
    expect(text(stolen)).toMatch(/TextEdit came to the front/);
    expect(service.state().suspended).toEqual([{ pid: 501, appId: "com.apple.TextEdit", name: "TextEdit", reason: "TextEdit came to the front" }]);
    // A Stop the helper cannot honor in time kills it; the next one is told about the suspension.
    const stuck = call("click", { window: "m:101", element: "e99" });
    while (!(await received()).some((entry) => entry.cmd === "click")) await new Promise((resolve) => setTimeout(resolve, 10));
    await service.stop("chat-1");
    expect(resultError(await stuck)).toBe("STOPPED_BY_USER");
    service.resume("chat-1");
    expect(resultError(await call("type_text", { window: "m:101", text: "again" }))).toBe("APP_SUSPENDED");
    const hellos = (await received()).filter((entry) => entry.cmd === "hello");
    expect(hellos.length).toBe(2);
    expect(hellos.at(-1)?.args).toMatchObject({ suspended: [{ pid: 501, reason: "TextEdit came to the front" }] });
    // Resume All (and a chat's Resume after Stop All) leaves it suspended.
    await service.stop();
    service.resume();
    expect(service.state().suspended).toHaveLength(1);
    expect(resultError(await call("type_text", { window: "m:101", text: "again" }))).toBe("APP_SUSPENDED");
    expect((await received()).map((entry) => entry.cmd)).not.toContain("resume");
    // Its own Resume lifts it.
    await service.mac!.resume(501);
    expect(service.state().suspended).toBeUndefined();
    expect((await received()).find((entry) => entry.cmd === "resume")?.args).toEqual({ pid: 501 });
    expect((await call("type_text", { window: "m:101", text: "ok" })).isError).toBeFalsy();
  });

  it("a Stop in one chat leaves another chat's call alone", async () => {
    const { call, service, received } = await setup({ settings: { apps: { "com.apple.TextEdit": { user: "allow" } } } });
    await call("list_windows");
    // chat-1's click never ends; chat-2's typing waits behind it for the one helper.
    const stuck = call("click", { window: "m:101", element: "e99" });
    while (!(await received()).some((entry) => entry.cmd === "click")) await new Promise((resolve) => setTimeout(resolve, 10));
    const typing = call("type_text", { window: "m:101", text: "hello" }, undefined, { chatId: "chat-2" });
    await service.stop("chat-1");
    expect(resultError(await stuck)).toBe("STOPPED_BY_USER");
    // It ran, once, on the helper started after the stuck one was killed.
    expect(json(await typing)).toMatchObject({ ok: true, typed: 5 });
    const log = await received();
    expect(log.filter((entry) => entry.cmd === "type_text")).toHaveLength(1);
    expect(log.find((entry) => entry.cmd === "cancel")).toBeDefined();
  });

  it("a call stopped while it waits for the helper never reaches it, and nothing is killed", async () => {
    const { call, service, received } = await setup({ settings: { apps: { "com.apple.TextEdit": { user: "allow" } } } });
    await call("list_windows");
    const first = call("click", { window: "m:101", element: "e98" }, undefined, { chatId: "chat-2" });
    while (!(await received()).some((entry) => entry.cmd === "click")) await new Promise((resolve) => setTimeout(resolve, 10));
    const queued = call("type_text", { window: "m:101", text: "never" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await service.stop("chat-1");
    expect(resultError(await queued)).toBe("STOPPED_BY_USER");
    await service.stop("chat-2");
    await first;
    const log = await received();
    expect(log.map((entry) => entry.cmd)).not.toContain("type_text");
    expect(log.filter((entry) => entry.cmd === "hello")).toHaveLength(1);
  });

  it("a Stop during an action lets the helper finish its check: the app it took the focus from stays suspended", async () => {
    const { call, service, received } = await setup({ settings: { apps: { "com.apple.TextEdit": { user: "allow" } } } });
    await call("list_windows");
    const stopped = call("click", { window: "m:101", element: "e98" });
    while (!(await received()).some((entry) => entry.cmd === "click")) await new Promise((resolve) => setTimeout(resolve, 10));
    await service.stop("chat-1");
    expect(resultError(await stopped)).toBe("STOPPED_BY_USER");
    // The helper's answer came after the call ended; the suspension in it still counts.
    for (let tries = 0; !service.state().suspended && tries < 100; tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(service.state().suspended).toEqual([{ pid: 501, appId: "com.apple.TextEdit", name: "TextEdit", reason: "TextEdit came to the front" }]);
    service.resume("chat-1");
    expect(resultError(await call("click", { window: "m:101", element: "e2" }))).toBe("APP_SUSPENDED");
    // The helper was not killed: it answered the cancel.
    expect((await received()).filter((entry) => entry.cmd === "hello")).toHaveLength(1);
  });

  it("a permission re-check right after a Stop waits for the helper's check: the suspension still counts", async () => {
    const { call, service, received } = await setup({ settings: { apps: { "com.apple.TextEdit": { user: "allow" } } }, env: { FAKE_MAC_SCREEN: "0" } });
    await call("list_windows");
    const stopped = call("click", { window: "m:101", element: "e98" });
    while (!(await received()).some((entry) => entry.cmd === "click")) await new Promise((resolve) => setTimeout(resolve, 10));
    await service.stop("chat-1");
    expect(resultError(await stopped)).toBe("STOPPED_BY_USER");
    // Settings > Computer's Check, with Screen Recording still missing: the call has ended, the helper's check has not.
    expect((await service.support(true)).macos).toMatchObject({ screenRecording: false });
    for (let tries = 0; !service.state().suspended && tries < 100; tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(service.state().suspended).toEqual([{ pid: 501, appId: "com.apple.TextEdit", name: "TextEdit", reason: "TextEdit came to the front" }]);
    service.resume("chat-1");
    expect(resultError(await call("click", { window: "m:101", element: "e2" }))).toBe("APP_SUSPENDED");
    // Once it is idle, a re-check starts it again; the new helper is handed the suspension.
    await service.support(true);
    expect(resultError(await call("click", { window: "m:101", element: "e2" }))).toBe("APP_SUSPENDED");
    const hellos = (await received()).filter((entry) => entry.cmd === "hello");
    expect(hellos).toHaveLength(2);
    expect(hellos[1]?.args).toMatchObject({ suspended: [{ pid: 501, reason: "TextEdit came to the front" }] });
  });

  it("Klein quitting during an action lets the helper finish its check before it exits", async () => {
    const answers = join(await mkdtemp(join(tmpdir(), "klein-mac-answers-")), "answers.jsonl");
    const { call, service, received } = await setup({ settings: { apps: { "com.apple.TextEdit": { user: "allow" } } }, env: { FAKE_MAC_ANSWERS: answers } });
    await call("list_windows");
    const running = call("click", { window: "m:101", element: "e98" });
    while (!(await received()).some((entry) => entry.cmd === "click")) await new Promise((resolve) => setTimeout(resolve, 10));
    // closeChat aborts the click, and the helpers' final close follows in the same tick.
    await service.dispose();
    expect(resultError(await running)).toBe("STOPPED_BY_USER");
    // The helper was not killed in the middle: it answered the cancelled click with what its check found.
    // dispose() signals the helper over a pipe. Its process can write the
    // command log after the caller has already received STOPPED_BY_USER.
    const cancellationId = async () => (await received()).find((entry) => entry.cmd === "cancel")?.args.id;
    await expect.poll(cancellationId, { timeout: 2000 }).toBeDefined();
    const cancelled = await cancellationId();
    let answer: { id: number; ok: boolean; error?: { code: string } } | undefined;
    for (let tries = 0; !answer && tries < 200; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      answer = (await readFile(answers, "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { id: number; ok: boolean; error?: { code: string } })
        .find((entry) => entry.id === cancelled);
    }
    expect(answer).toMatchObject({ ok: false, error: { code: "APP_SUSPENDED" } });
    await rm(dirname(answers), { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("hides what an app the user said no to in this chat shows, in list_windows and wait", async () => {
    const { call, prompts } = await setup({ answer: allow("deny") });
    expect(resultError(await call("click", { window: "m:101", x: 1, y: 1 }))).toBe("APP_DENIED");
    const { windows } = json(await call("list_windows"));
    expect(windows.find((window: { window: string }) => window.window === "m:101")).toEqual({ window: "m:101", app_id: "com.apple.TextEdit", app_name: "TextEdit", access: "deny" });
    expect(json(await call("list_apps", { query: "textedit" })).apps).toEqual([expect.objectContaining({ app_id: "com.apple.TextEdit", access: "deny" })]);
    expect(json(await call("wait", { until_title: "untitled", ms: 300 }))).toEqual({ matched: false });
    // Another chat was not asked yet.
    expect(json(await call("list_windows", {}, undefined, { chatId: "chat-2" })).windows[0]).toEqual(
      expect.objectContaining({ window: "m:101", access: "ask" }),
    );
    expect(prompts).toHaveLength(1);
  });

  it("shows the window the agent last acted on, whatever the tool, and moves on when it closes", async () => {
    const { call, service } = await setup({ answer: allow("chat") });
    await call("list_windows");
    expect(json(await call("set_value", { window: "m:101", element: "e1", value: "x" }))).toMatchObject({ ok: true });
    expect(service.state().chats).toEqual([
      expect.objectContaining({ chatId: "chat-1", desktop: expect.objectContaining({ id: "mac", windows: [{ window: "m:101", app: "TextEdit", title: "Untitled" }] }) }),
    ]);
    await call("launch_app", { app_id: "com.apple.Notes" });
    expect(json(await call("type_text", { window: "m:200", text: "hi" }))).toMatchObject({ ok: true });
    expect(service.state().chats[0]?.desktop).toMatchObject({ width: 1000, height: 700 });
    // Closing the window it shows: the view goes back to the other one.
    expect(json(await call("close_window", { window: "m:200" }))).toEqual({ closed: true });
    expect(service.state().chats[0]?.desktop).toMatchObject({ width: 800, height: 600, windows: [{ window: "m:101", app: "TextEdit", title: "Untitled" }] });
    expect(await service.liveFrame("chat-1", 640)).toMatchObject({ width: 800, height: 600 });
  });

  it("forgets a window once a full listing no longer has it", async () => {
    const { call, service } = await setup({ settings: { apps: { "com.apple.TextEdit": { user: "allow" } } } });
    expect(json(await call("press_key", { window: "m:101", keys: "cmd+w" }))).toEqual({ ok: true });
    expect(service.state().chats[0]?.desktop).toBeDefined();
    // A listing of one app says nothing about the others.
    await call("list_windows", { app_id: "com.apple.Safari" });
    expect(service.state().chats[0]?.desktop).toBeDefined();
    await call("list_windows");
    expect(service.state().chats.find((chat) => chat.chatId === "chat-1")?.desktop).toBeUndefined();
  });

  it("sees a permission the user granted after the helper started, without restarting it", async () => {
    const { service, received } = await setup({ env: { FAKE_MAC_AX: "later" } });
    expect(await service.support(true)).toMatchObject({ available: true, macos: { accessibility: true, screenRecording: true } });
    expect((await received()).map((entry) => entry.cmd)).toEqual(["hello", "status"]);
  });

  it("shows the window the agent works in, live, with where it pointed", async () => {
    const { call, service, states } = await setup({ settings: { apps: { "com.apple.TextEdit": { user: "allow" } } } });
    expect(await service.liveFrame("chat-1", 640)).toBeUndefined();
    await call("click", { window: "m:101", x: 30, y: 50 });
    const frame = await service.liveFrame("chat-1", 640);
    expect(frame).toMatchObject({ width: 800, height: 600, pointer: { x: 30, y: 50 } });
    expect(frame!.image.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    expect(states.at(-1)?.chats).toEqual([
      expect.objectContaining({
        chatId: "chat-1",
        control: "agent",
        desktop: { id: "mac", size: "800x600", width: 800, height: 600, windows: [{ window: "m:101", app: "TextEdit", title: "Untitled" }] },
        lastAction: "Clicked in TextEdit",
      }),
    ]);
  });

  it("shows no frame of an app the user has since set to Never", async () => {
    const { call, service, setSettings } = await setup({ settings: { apps: { "com.apple.TextEdit": { user: "allow" } } } });
    await call("get_window_state", { window: "m:101", include_screenshot: false });
    expect(await service.liveFrame("chat-1", 640)).toBeDefined();
    setSettings({ apps: { "com.apple.TextEdit": { user: "never" } } });
    expect(await service.liveFrame("chat-1", 640)).toBeUndefined();
  });

  it("previews the window in a confirmation card only when the agent may see it", async () => {
    const { call, prompts } = await setup({
      settings: { apps: { "com.apple.TextEdit": { user: "allow" } } },
      answer: (prompt) => (prompt.kind === "action" ? "allow" : "deny"),
    });
    await call("list_windows");
    expect(json(await call("confirm_action", { allowed_by: "", summary: "Send it", category: "send", window: "m:101" }))).toEqual({ approved: true });
    expect(prompts[0]).toMatchObject({ kind: "action", app: { id: "com.apple.TextEdit", name: "TextEdit" }, preview: expect.stringMatching(/^\/9j\//) });
    await call("confirm_action", { allowed_by: "", summary: "Send it", category: "send", window: "m:105" });
    expect(prompts[1]).toMatchObject({ app: { id: "com.apple.Safari" } });
    expect(prompts[1]).not.toHaveProperty("preview");
    await call("confirm_action", { allowed_by: "", summary: "Send it", category: "send", window: "m:103" });
    expect(prompts[2]).not.toHaveProperty("app");
  });

  it("writes every call to the audit log", async () => {
    const { call, audit, dir } = await setup({ settings: { apps: { "com.apple.TextEdit": { user: "allow" } } } });
    await call("type_text", { window: "m:101", text: "secret plans" });
    await call("get_window_state", { window: "m:103" });
    await audit.flush();
    const lines = (await readFile(join(dir, "audit", "chat-1.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    expect(lines).toEqual([
      expect.objectContaining({ tool: "type_text", app: "com.apple.TextEdit", window: "m:101", decision: "allowed", approver: "settings", ok: true }),
      expect.objectContaining({ tool: "get_window_state", window: "m:103", ok: false, error: "APP_BLOCKED" }),
    ]);
  });

  it("waits for a window title only among the apps the user allowed", async () => {
    const { call, setSettings } = await setup({ settings: { apps: { "com.apple.Safari": { user: "never" } } } });
    // TextEdit isn't answered for yet: its title can't be probed.
    expect(json(await call("wait", { until_title: "untitled", ms: 300 }))).toEqual({ matched: false });
    setSettings({ apps: { "com.apple.Safari": { user: "never" }, "com.apple.TextEdit": { user: "allow" } } });
    expect(json(await call("wait", { until_title: "untitled", ms: 500 }))).toEqual({ matched: true, window: "m:101", title: "Untitled" });
    expect(json(await call("wait", { until_title: "apple", ms: 300 }))).toEqual({ matched: false });
    expect(json(await call("wait", { until_title: "bank", ms: 300 }))).toEqual({ matched: false });
  });

  it("closes a window and forgets it", async () => {
    const { call, service } = await setup({ settings: { apps: { "com.apple.TextEdit": { user: "allow" } } } });
    await call("get_window_state", { window: "m:101" });
    expect(json(await call("close_window", { window: "m:101" }))).toEqual({ closed: true });
    expect(service.state().chats[0]?.desktop).toBeUndefined();
    expect(resultError(await call("get_window_state", { window: "m:101" }))).toBe("NO_SUCH_WINDOW");
  });

  it("omits identical screenshots on repeat get_window_state calls unless diff:false", async () => {
    const { call } = await setup({ settings: { apps: { "com.apple.TextEdit": { user: "allow" } } } });
    const first = await call("get_window_state", { window: "m:101" });
    expect(first.content.some((p) => p.type === "image")).toBe(true);
    const second = await call("get_window_state", { window: "m:101" });
    expect(second.content.some((p) => p.type === "image")).toBe(false);
    expect(json(second)).toMatchObject({ screenshot_unchanged: true });
    const forced = await call("get_window_state", { window: "m:101", diff: false });
    expect(forced.content.some((p) => p.type === "image")).toBe(true);
    expect(json(forced)).not.toHaveProperty("screenshot_unchanged");
  });
});
