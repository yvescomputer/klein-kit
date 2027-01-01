// ComputerService without a compositor: policy, approvals, the kill switch
// and the audit log. Desktop start fails here (no host), which is enough to
// see every decision taken before it; the GUI suite runs real desktops.

import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopEntry } from "../../src/apps.js";
import { AgentDesktop, DesktopPausedError } from "../../src/desktop.js";
import type { Launch } from "../../src/desktop.js";
import type { Hypr, HyprClient } from "../../src/hypr.js";
import { AuditLog } from "../../src/audit.js";
import { AtspiClient } from "../../src/atspi.js";
import { resultError } from "../../src/bridge-protocol.js";
import type { ToolResult } from "../../src/bridge-protocol.js";
import type { ComputerSupport, DependencyId } from "../../src/deps.js";
import { ComputerService, desktopIdFor, profileFor, textChunks } from "../../src/service.js";
import type { ComputerPrompt, ComputerState, PromptAnswer } from "../../src/service.js";
import type { ComputerAction } from "../../src/log.js";
import { DEFAULT_COMPUTER_SETTINGS } from "../../src/settings.js";
import { toolsFor } from "../../src/tools.js";
import type { ComputerSettings } from "../../src/settings.js";
import { computerPlatform } from "../../src/platform.js";
import type { UserSession } from "../../src/user-windows.js";
import { PluginError } from "../../src/plugin.js";
import type { HyprPlugin } from "../../src/plugin.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

const app = (id: string, name: string, exec: string[], categories: string[] = []): DesktopEntry => ({
  id,
  name,
  keywords: [],
  categories,
  exec,
  path: `/usr/share/applications/${id}.desktop`,
});

const APPS = [
  app("chromium", "Chromium", ["chromium", "%U"], ["Network", "WebBrowser"]),
  app("foot", "Foot", ["foot"], ["System", "TerminalEmulator"]),
  app("org.keepassxc.KeePassXC", "KeePassXC", ["keepassxc"]),
  app("mpv", "mpv", ["mpv", "%U"]),
];
const NAUTILUS = app("org.gnome.Nautilus", "Files", ["nautilus", "--new-window", "%U"], ["GNOME", "Utility", "Core", "FileManager"]);

/** Resolves when told to: a step of the service held still while the test acts. */
function gate<T>(value: T) {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  let entered = 0;
  return {
    get entered() {
      return entered;
    },
    open,
    wait: async () => {
      entered++;
      await opened;
      return value;
    },
  };
}

let nextAddress = 1;
const client = (patch: Partial<HyprClient> = {}): HyprClient => ({
  address: `0x${(nextAddress++).toString(16)}`,
  mapped: true,
  hidden: false,
  at: [0, 0],
  size: [800, 600],
  workspace: { id: 1, name: "1" },
  floating: false,
  // No such process: nothing to read a launch token from.
  pid: 2 ** 22 + 7,
  class: "",
  title: "",
  initialClass: "",
  initialTitle: "",
  focusHistoryID: 0,
  ...patch,
});

/**
 * An agent desktop that records what was done to it, standing in for the
 * nested Hyprland (the GUI suite runs real ones).
 */
class FakeDesktop extends EventEmitter {
  readonly id = "fakedesktop";
  readonly owner = "1:1";
  readonly actions: string[] = [];
  readonly width: number;
  readonly height: number;
  readonly workspace = "special:kleinagent-fake";
  windows: HyprClient[] = [];
  /** What waitForWindow returns for the next launch (default: a new window of class `chromium`). */
  opens: ((launch: Launch) => HyprClient) | undefined;
  stopped = false;
  clientsGate: ReturnType<typeof gate<void>> | undefined;
  /** The window with the keyboard focus, by address. */
  active: string | undefined;
  /** focus() leaves the focus where it is. */
  focusStuck = false;
  /** Called after each wtype run (a chunk of text, a chord). */
  afterKeys: ((keys: string) => void) | undefined;
  /** Holds each wtype run until opened. */
  keysGate: ReturnType<typeof gate<void>> | undefined;
  /** Called on each click, where it lands on the desktop. */
  onClick: ((at: { x: number; y: number }) => void) | undefined;
  /** The options of each screenshot. */
  readonly screenshots: Array<Record<string, unknown>> = [];
  readonly hypr = {
    activeWindow: async () => this.windows.find((window) => window.address === this.active),
    dispatch: async (name: string, args: { window: string }) => void this.actions.push(`${name} ${args.window}`),
  };
  #launches = 0;

  constructor(size = "1280x800") {
    super();
    [this.width, this.height] = size.split("x").map(Number) as [number, number];
  }

  async clients(): Promise<HyprClient[]> {
    await this.clientsGate?.wait();
    return this.windows;
  }
  async launch(argv: readonly string[], options: { profile?: string } = {}): Promise<Launch> {
    this.actions.push(`launch ${argv.join(" ")} (${options.profile})`);
    return { token: `token-${++this.#launches}` };
  }
  async waitForWindow(launch: Launch): Promise<HyprClient> {
    const window = this.opens?.(launch) ?? client({ class: "chromium", initialClass: "chromium" });
    this.windows.push(window);
    return window;
  }
  /** The workspace it is popped out to. */
  poppedOut: number | undefined;
  /** What a live view frame would be; undefined: none could be taken. */
  peekFails = false;
  /** The special workspaces keeping it from drawing (see AgentDesktop.keepDrawing). */
  blockedBy: string[] = [];
  /** How often keepDrawing was called. */
  placed = 0;
  async keepDrawing(): Promise<string[]> {
    this.placed++;
    return this.blockedBy;
  }
  async pointer() {
    this.actions.push("pointer");
    return {
      position: { x: 5, y: 5 },
      move: async (x?: number, y?: number) => void this.actions.push(x === undefined ? "move" : `move ${x},${y}`),
      click: async (at: { x: number; y: number }) => {
        this.actions.push("click");
        this.onClick?.(at);
      },
      scroll: async (dx?: number, dy?: number) => void this.actions.push(dx === undefined ? "scroll" : `scroll ${dx},${dy}`),
      drag: async () => void this.actions.push("drag"),
      down: async (button: string) => void this.actions.push(`down ${button}`),
      up: async (button: string) => void this.actions.push(`up ${button}`),
    };
  }
  async peek(options: { scale?: number }) {
    if (this.peekFails) throw new Error("grim timed out");
    this.actions.push(`peek ${options.scale ?? 1}`);
    return Buffer.from([0xff, 0xd8]);
  }
  touch() {}
  async popOut(workspace: number) {
    this.actions.push(`pop out ${workspace}`);
    this.poppedOut = workspace;
  }
  async sendBack() {
    this.actions.push("send back");
    this.poppedOut = undefined;
  }
  async pointerPosition() {
    return undefined;
  }
  async focus(address: string) {
    this.actions.push("focus");
    if (!this.focusStuck) this.active = address;
  }
  async holdFocus() {
    this.actions.push("hold");
    return async () => void this.actions.push("release");
  }
  async close() {
    this.actions.push("close");
  }
  async type(text?: string) {
    await this.keysGate?.wait();
    this.actions.push(text === undefined ? "type" : `type ${text}`);
    if (text !== undefined) this.afterKeys?.(text);
  }
  async keys(chord?: string) {
    await this.keysGate?.wait();
    this.actions.push(chord === undefined ? "keys" : `keys ${chord}`);
    if (chord !== undefined) this.afterKeys?.(chord);
  }
  async screenshot(options: Record<string, unknown>) {
    this.screenshots.push(options);
    return Buffer.from("jpeg");
  }
  async writeClipboard() {
    this.actions.push("clipboard");
  }
  async readClipboard() {
    return "";
  }
  /** releaseInput calls, and what holds the next one still. */
  released = 0;
  releaseGate: ReturnType<typeof gate<void>> | undefined;
  async releaseInput() {
    await this.releaseGate?.wait();
    this.released++;
  }
  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.actions.push("stop");
    this.emit("exit", "stopped");
  }
}

/** AgentDesktop.start hands out FakeDesktops; `starting` holds each start until opened. */
function fakeDesktops(options: { starting?: ReturnType<typeof gate<void>> } = {}) {
  const started: FakeDesktop[] = [];
  const result = {
    started,
    /** What the next desktops' launches open. */
    fakeOpens: undefined as ((launch: Launch) => HyprClient) | undefined,
    start: vi.spyOn(AgentDesktop, "start").mockImplementation(async ({ size }) => {
      const desktop = new FakeDesktop(size);
      desktop.opens = (launch) => result.fakeOpens?.(launch) ?? client({ class: "chromium", initialClass: "chromium" });
      started.push(desktop);
      await options.starting?.wait();
      return desktop as unknown as AgentDesktop;
    }),
    host: () => ({ shownSpecialWorkspaces: async () => [] }) as unknown as Hypr,
  };
  return result;
}

function support(missing: DependencyId[] = []): ComputerSupport {
  const ids: DependencyId[] = ["hyprland", "grim", "wtype", "wl-clipboard", "dbus", "setpriv", "at-spi2-core", "klein-input"];
  return {
    available: true,
    dependencies: ids.map((id) => ({
      id,
      label: id,
      found: !missing.includes(id),
      needed: `${id} things`,
      ...(id === "klein-input" ? {} : { install: `sudo pacman -S ${id}` }),
    })),
  };
}

interface Pending {
  prompt: ComputerPrompt;
  signal: AbortSignal;
  answer: (answer: PromptAnswer) => void;
}

async function setup(
  options: {
    settings?: Partial<ComputerSettings>;
    missing?: DependencyId[];
    handoffTimeoutMs?: number;
    host?: () => Hypr | undefined;
    apps?: () => Promise<DesktopEntry[]>;
    support?: () => Promise<ComputerSupport>;
    remember?: (appId: string, scope: string, access: string) => void;
    procRoot?: string;
    userSession?: () => Promise<UserSession | undefined>;
    windowPlugin?: () => HyprPlugin | undefined;
    /** Lets an "enable" card turn the feature on. */
    enable?: boolean;
    /** What the user wrote in the chat; without it, no words stand in for a card. */
    said?: readonly string[];
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "klein-service-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  let settings: ComputerSettings = { ...DEFAULT_COMPUTER_SETTINGS, enabled: true, ...options.settings };
  const prompts: Pending[] = [];
  const remembered: Array<[string, string, string]> = [];
  const states: ComputerState[] = [];
  const logged: ComputerAction[] = [];
  const audit = new AuditLog(join(dir, "audit"));
  const service = new ComputerService({
    host: options.host ?? (() => undefined),
    // The user's own session is never the real one in a unit test.
    userSession: options.userSession ?? (async () => undefined),
    ...(options.windowPlugin ? { windowPlugin: options.windowPlugin } : {}),
    ...(options.enable ? { enable: () => (settings = { ...settings, enabled: true }) } : {}),
    stateDir: dir,
    homesDir: join(dir, "homes"),
    settings: () => settings,
    ...(options.said ? { userMessages: () => options.said! } : {}),
    ask: (prompt, signal) =>
      new Promise<PromptAnswer>((resolve) => {
        prompts.push({ prompt, signal, answer: resolve });
      }),
    remember: (appId, scope, access) => {
      options.remember?.(appId, scope, access);
      remembered.push([appId, scope, access]);
    },
    onState: (state) => states.push(state),
    onAction: (action) => logged.push(action),
    apps: options.apps ?? (async () => APPS),
    support: options.support ?? (async () => support(options.missing)),
    audit,
    // The Linux backend unless a test asks for macOS's, whatever OS runs the tests.
    platform: "linux",
    // No processes, unless the test makes some.
    procRoot: options.procRoot ?? join(dir, "no-proc"),
    ...(options.handoffTimeoutMs ? { handoffTimeoutMs: options.handoffTimeoutMs } : {}),
  });
  cleanups.push(() => service.dispose());
  const call = (tool: string, args: Record<string, unknown> = {}, chatId = "chat-1", signal?: AbortSignal, readOnly?: boolean) =>
    service.call({ chatId, ...(readOnly ? { readOnly } : {}) }, tool, args, signal);
  const nextPrompt = async () => {
    await expect.poll(() => prompts.length).toBeGreaterThan(0);
    return prompts.shift()!;
  };
  return {
    dir,
    service,
    call,
    prompts,
    nextPrompt,
    remembered,
    states,
    logged,
    audit,
    setSettings: (patch: Partial<ComputerSettings>) => (settings = { ...settings, ...patch }),
  };
}

const json = (result: ToolResult) => JSON.parse((result.content[0] as { text: string }).text) as Record<string, unknown>;
const text = (result: ToolResult) => (result.content[0] as { text: string }).text;

describe("ComputerService's backend", () => {
  // A new suite pins its backend the same way setup() does, so it runs alike on every OS's runner.
  it("is the one the options name, else this OS's", () => {
    const base = {
      host: () => undefined,
      stateDir: tmpdir(),
      homesDir: tmpdir(),
      settings: () => DEFAULT_COMPUTER_SETTINGS,
      ask: async () => "deny" as const,
      remember: () => {},
      audit: null,
    };
    expect(new ComputerService({ ...base, platform: "linux" }).platform).toBe("linux");
    expect(new ComputerService({ ...base, platform: "macos" }).platform).toBe("macos");
    expect(new ComputerService(base).platform).toBe(computerPlatform() === "macos" ? "macos" : "linux");
  });
});

describe("ComputerService", () => {
  it("reports its status even when turned off, and refuses everything else then", async () => {
    const { call, setSettings } = await setup({ missing: ["wtype"] });
    setSettings({ enabled: false });
    const status = json(await call("computer_status"));
    expect(status).toMatchObject({
      enabled: false,
      reason: expect.stringMatching(/turned Klein Computer off/),
      paused: false,
      desktops: [],
      capabilities: { pointer: true, keys: false, screenshots: true, atspi: false, user_windows: false },
      missing_deps: ["wtype"],
    });
    expect(resultError(await call("list_apps"))).toBe("DISABLED");
  });

  it("asks once to be turned on when an agent reaches for it while off, and goes on if the user says yes", async () => {
    const { call, nextPrompt, prompts, setSettings } = await setup({ enable: true });
    setSettings({ enabled: false });
    // Two calls at once: one card.
    const first = call("list_apps");
    const second = call("list_apps");
    const card = await nextPrompt();
    expect(card.prompt).toMatchObject({ kind: "enable", chatId: "chat-1" });
    expect(prompts).toHaveLength(0);
    card.answer("allow");
    expect(resultError(await first)).toBeUndefined();
    expect(resultError(await second)).toBeUndefined();
    expect(json(await call("computer_status"))).toMatchObject({ enabled: true });
  });

  it("takes a Not now for the rest of the chat, and a closed card for no answer", async () => {
    const { call, nextPrompt, prompts, setSettings } = await setup({ enable: true });
    setSettings({ enabled: false });
    // A call that ends takes its card with it; the next call asks again.
    const controller = new AbortController();
    const ended = call("list_apps", {}, "chat-1", controller.signal);
    const closed = await nextPrompt();
    controller.abort();
    closed.answer("deny");
    expect(resultError(await ended)).toBeDefined();
    const pending = call("list_apps");
    const card = await nextPrompt();
    card.answer("deny");
    const refused = await pending;
    expect(resultError(refused)).toBe("DISABLED");
    expect(text(refused)).toMatch(/chose not to turn Klein Computer on.*Don't use the user's desktop another way \(wtype, ydotool/);
    expect(resultError(await call("list_apps"))).toBe("DISABLED");
    expect(prompts).toHaveLength(0);
    // Another chat still gets asked.
    void call("list_apps", {}, "chat-2");
    expect((await nextPrompt()).prompt).toMatchObject({ kind: "enable", chatId: "chat-2" });
  });

  it("lists apps with the access each would get", async () => {
    const { call } = await setup({ settings: { apps: { mpv: { agent: "allow" } } } });
    const { apps } = json(await call("list_apps")) as { apps: Array<{ app_id: string; access: string; warn?: string }> };
    expect(apps).toEqual([
      { app_id: "chromium", name: "Chromium", access: "ask" },
      { app_id: "foot", name: "Foot", access: "ask", warn: expect.stringMatching(/shell access/) },
      { app_id: "org.keepassxc.KeePassXC", name: "KeePassXC", access: "blocked" },
      { app_id: "mpv", name: "mpv", access: "allow" },
    ]);
    const filtered = json(await call("list_apps", { query: "browser" })) as { apps: unknown[] };
    expect(filtered.apps).toHaveLength(1);
  });

  it("refuses unknown and blocked apps without asking", async () => {
    const { call, prompts } = await setup();
    const unknown = await call("launch_app", { app_id: "chromiun" });
    expect(resultError(unknown)).toBe("NO_SUCH_APP");
    expect(resultError(await call("launch_app", { app_id: "org.keepassxc.KeePassXC" }))).toBe("APP_BLOCKED");
    expect(resultError(await call("launch_app", { app_id: "chromium", args: ["--user-data-dir=/home/me/.config/chromium"] }))).toBe(
      "INVALID_ARGUMENT",
    );
    expect(resultError(await call("launch_app", { app_id: "chromium", url: "javascript:alert(1)" }))).toBe("INVALID_ARGUMENT");
    expect(prompts).toEqual([]);
  });

  it("asks once per app and chat, and remembers a no for the chat", async () => {
    const { call, nextPrompt, prompts } = await setup();
    const launch = call("launch_app", { app_id: "chromium", url: "https://example.com" });
    const asked = await nextPrompt();
    expect(asked.prompt).toMatchObject({
      chatId: "chat-1",
      kind: "access",
      app: { id: "chromium", name: "Chromium" },
      scope: "agent",
      detail: "chromium https://example.com",
    });
    asked.answer("deny");
    expect(resultError(await launch)).toBe("APP_DENIED");
    expect(resultError(await call("launch_app", { app_id: "chromium" }))).toBe("APP_DENIED");
    expect(prompts).toEqual([]);
    // Another chat is asked afresh.
    const other = call("launch_app", { app_id: "chromium" }, "chat-2");
    (await nextPrompt()).answer("deny");
    expect(resultError(await other)).toBe("APP_DENIED");
  });

  it("goes on to the desktop once allowed for the chat, without asking again", async () => {
    const { call, nextPrompt, prompts, remembered } = await setup();
    const first = call("launch_app", { app_id: "chromium" });
    const second = call("launch_app", { app_id: "chromium" });
    const asked = await nextPrompt();
    asked.answer("chat");
    // No compositor in this test: the next step after approval fails.
    for (const result of [await first, await second]) {
      expect(resultError(result)).toBe("MISSING_DEPENDENCY");
      expect(text(result)).toMatch(/Hyprland is not running/);
    }
    expect(prompts).toEqual([]);
    expect(resultError(await call("launch_app", { app_id: "chromium" }))).toBe("MISSING_DEPENDENCY");
    expect(prompts).toEqual([]);
    expect(remembered).toEqual([]);
  });

  it("refuses to start a desktop while the user has a special workspace open, unless they agreed to it drawing meanwhile", async () => {
    // Hyprland 0.56 draws no hidden special workspace while any monitor shows one.
    const desktops = fakeDesktops();
    const host = { shownSpecialWorkspaces: async () => ["special:scratchpad"] } as unknown as Hypr;
    const { call } = await setup({ settings: { apps: { chromium: { agent: "allow" } } }, host: () => host });
    const launch = await call("launch_app", { app_id: "chromium" });
    expect(resultError(launch)).toBe("DESKTOP_PAUSED");
    expect(text(launch)).toMatch(/special:scratchpad/);
    expect(desktops.started).toHaveLength(0);
  });

  it("starts a desktop while the user has a special workspace open, and says when one cannot draw", async () => {
    // With the user's say-so a desktop moves out of its way (AgentDesktop.keepDrawing).
    const desktops = fakeDesktops();
    const host = { shownSpecialWorkspaces: async () => ["special:scratchpad"] } as unknown as Hypr;
    const { call } = await setup({ settings: { apps: { chromium: { agent: "allow" } }, drawWhileSpecialOpen: true }, host: () => host });
    const { window } = json(await call("launch_app", { app_id: "chromium" })) as { window: string };
    expect(resultError(await call("get_window_state", { window }))).toBeUndefined();
    // It could not (the user went to the workspace it draws on meanwhile).
    desktops.started[0]!.blockedBy = ["special:scratchpad"];
    const looking = await call("get_window_state", { window });
    expect(resultError(looking)).toBe("DESKTOP_PAUSED");
    expect(text(looking)).toMatch(/special:scratchpad/);
    // Nothing to look at is no screenshot either.
    expect(resultError(await call("get_window_state", { window, include_screenshot: false }))).toBeUndefined();
  });

  it("says the desktop is paused when a special workspace kept it from drawing as it started", async () => {
    // The scratchpad opened after the start began.
    let shown: string[] = [];
    vi.spyOn(AgentDesktop, "start").mockImplementation(async () => {
      shown = ["special:scratchpad"];
      throw new DesktopPausedError(shown, "the agent desktop does not render: grim timed out");
    });
    const host = { shownSpecialWorkspaces: async () => shown } as unknown as Hypr;
    const { call } = await setup({ settings: { apps: { chromium: { agent: "allow" } } }, host: () => host });
    const launch = await call("launch_app", { app_id: "chromium" });
    expect(resultError(launch)).toBe("DESKTOP_PAUSED");
    expect(text(launch)).toMatch(/special:scratchpad/);
  });

  it("says why a desktop did not start, whatever special workspace is open", async () => {
    // An open scratchpad no longer explains a failed start: the desktop draws on its regular workspace meanwhile.
    vi.spyOn(AgentDesktop, "start").mockRejectedValue(new Error("the agent desktop's window did not appear on its host; see hyprland.log"));
    const host = { shownSpecialWorkspaces: async () => ["special:scratchpad"] } as unknown as Hypr;
    const { call } = await setup({ settings: { apps: { chromium: { agent: "allow" } }, drawWhileSpecialOpen: true }, host: () => host });
    const launch = await call("launch_app", { app_id: "chromium" });
    expect(resultError(launch)).toBe("FAILED");
    expect(text(launch)).toMatch(/did not appear on its host/);
  });

  it("saves Always allow", async () => {
    const { call, nextPrompt, remembered } = await setup({ settings: { allowTerminals: true } });
    const launch = call("launch_app", { app_id: "foot" });
    const asked = await nextPrompt();
    expect(asked.prompt).toMatchObject({ kind: "access", warning: expect.stringMatching(/shell access/) });
    asked.answer("always");
    await launch;
    expect(remembered).toEqual([["foot", "agent", "allow"]]);
  });

  it("never uses the user's seat in their windows, and says when it can't reach them", async () => {
    const { call } = await setup();
    // A point, keys, focus: each would be the user's own pointer or keyboard.
    for (const [tool, args] of [
      ["click", { x: 1, y: 1 }],
      ["press_key", { keys: "Return" }],
      ["type_text", { text: "x" }],
      ["drag", { from: { x: 1, y: 1 }, to: { x: 2, y: 2 } }],
      ["focus_window", {}],
      ["close_window", {}],
    ] as const) {
      const result = await call(tool, { window: "u:0x1234", ...args });
      expect(resultError(result), tool).toBe("BACKGROUND_UNSUPPORTED");
      expect(text(result)).toMatch(/accessibility/);
    }
    expect(resultError(await call("get_window_state", { window: "a1:4" }))).toBe("NO_SUCH_WINDOW");
    expect(json(await call("list_windows", { scope: "user" }))).toMatchObject({ windows: [], note: expect.stringMatching(/can't reach/) });
    expect(json(await call("clipboard", { action: "read" }))).toMatchObject({ text: "" });
  });

  describe("the user's own windows", () => {
    const userClient = (address: string, cls: string, title: string, workspace = "1") =>
      client({ address, pid: 4000 + Number.parseInt(address.slice(-2), 16), class: cls, initialClass: cls, title, workspace: { id: Number(workspace) || -98, name: workspace }, stableId: "abc123" });
    const session = (clients: HyprClient[], activeAddress?: string, layout = "us"): UserSession => ({
      hypr: {
        json: async (command: string) => (command === "devices" ? { keyboards: [{ main: true, layout }] } : {}),
        clients: async () => clients,
        activeWindow: async () => clients.find((entry) => entry.address === activeAddress),
        shownWorkspaces: async () => ({ active: ["1"], special: [] }),
      } as unknown as Hypr,
      socket: "wayland-1",
      a11y: async () => undefined,
    });

    it("lists them, with titles only for apps the user allowed, and which one they are in", async () => {
      const windows = [
        userClient("0x5660aa01", "org.gnome.TextEditor", "Notes", "1"),
        userClient("0x5660aa02", "org.mozilla.firefox", "Bank login", "2"),
        userClient("0x5660aa03", "1password", "Vault", "1"),
        userClient("0x5660aa04", "kleinagent-x", "agent", "special:kleinagent-a1"),
      ];
      const { call } = await setup({
        settings: { apps: { "org.gnome.TextEditor": { user: "allow" }, "org.mozilla.firefox": { user: "ask" } } },
        userSession: async () => session(windows, "0x5660aa01"),
      });
      const { windows: listed } = json(await call("list_windows", { scope: "user" }));
      expect(listed).toEqual([
        expect.objectContaining({ window: "u:0x5660aa01", title: "Notes", in_use_by_user: true, on_screen: true, access: "allow" }),
        expect.objectContaining({ window: "u:0x5660aa02", access: "ask", note: expect.stringMatching(/asks the user/) }),
        expect.objectContaining({ window: "u:0x5660aa03", blocked: expect.any(String) }),
      ]);
      expect(JSON.stringify(listed)).not.toContain("Bank login");
      expect(JSON.stringify(listed)).not.toContain("Vault");
    });

    it("clicks, scrolls and types through Klein's Hyprland plugin when it is on, never in the window in use", async () => {
      const windows = [userClient("0x5660cc01", "org.gnome.TextEditor", "Notes"), userClient("0x5660cc02", "org.gnome.Calculator", "Calculator")];
      windows[1]!.size = [2560, 1600];
      const sent: unknown[][] = [];
      const plugin = {
        click: async (...args: unknown[]) => void sent.push(["click", ...args]),
        scroll: async (...args: unknown[]) => void sent.push(["scroll", ...args]),
        keys: async (address: string, chords: unknown) => {
          if (address === "0x5660cc01") throw new PluginError("refused: that app has the user's keyboard focus");
          sent.push(["keys", address, chords]);
        },
      } as unknown as HyprPlugin;
      const { call } = await setup({
        settings: { windowPlugin: true, apps: { "org.gnome.Calculator": { user: "allow" }, "org.gnome.TextEditor": { user: "allow" } } },
        userSession: async () => session(windows, "0x5660cc01"),
        windowPlugin: () => plugin,
      });
      // A 2560x1600 window's screenshot is 1280x800: the point is scaled back to the surface.
      expect(json(await call("click", { window: "u:0x5660cc02", x: 100, y: 50 }))).toMatchObject({ ok: true, via: "plugin" });
      expect(json(await call("scroll", { window: "u:0x5660cc02", x: 10, y: 10, dy: 3 }))).toMatchObject({ ok: true });
      expect(json(await call("press_key", { window: "u:0x5660cc02", keys: "ctrl+l Return" }))).toMatchObject({ ok: true });
      expect(json(await call("type_text", { window: "u:0x5660cc02", text: "Hi" }))).toMatchObject({ ok: true });
      expect(sent).toEqual([
        ["click", "0x5660cc02", 201, 101, "left", 1],
        ["scroll", "0x5660cc02", 21, 21, 0, 3],
        ["keys", "0x5660cc02", [[4, 38], [0, 28]]],
        ["keys", "0x5660cc02", [[1, 35], [0, 23]]],
      ]);
      // Unicode can't go through a keyboard's keys; the element path can.
      expect(text(await call("type_text", { window: "u:0x5660cc02", text: "café" }))).toMatch(/^BACKGROUND_UNSUPPORTED: only plain US-keyboard text/);
      // The window the user is in: refused before the plugin is asked.
      expect(text(await call("click", { window: "u:0x5660cc01", x: 1, y: 1 }))).toMatch(/^BACKGROUND_UNSUPPORTED: the user is using this window/);
      expect(sent).toHaveLength(4);
    });

    it("refuses keys through the plugin on a non-US layout, passes on its refusals, and needs the setting", async () => {
      const windows = [userClient("0x5660dd01", "org.gnome.Calculator", "Calculator"), userClient("0x5660dd02", "org.gnome.TextEditor", "Notes")];
      const plugin = {
        click: async () => {
          throw new PluginError("refused: the user's pointer is over that app");
        },
      } as unknown as HyprPlugin;
      const apps = { "org.gnome.Calculator": { user: "allow" as const } };
      const on = await setup({ settings: { windowPlugin: true, apps }, userSession: async () => session(windows, "0x5660dd02", "de"), windowPlugin: () => plugin });
      expect(text(await on.call("press_key", { window: "u:0x5660dd01", keys: "a" }))).toMatch(/layout isn't US/);
      expect(text(await on.call("click", { window: "u:0x5660dd01", x: 1, y: 1 }))).toMatch(/^BACKGROUND_UNSUPPORTED: Klein's Hyprland plugin wouldn't do it: refused: the user's pointer/);
      const off = await setup({ settings: { windowPlugin: false, apps }, userSession: async () => session(windows, "0x5660dd02"), windowPlugin: () => plugin });
      expect(text(await off.call("click", { window: "u:0x5660dd01", x: 1, y: 1 }))).toMatch(/^BACKGROUND_UNSUPPORTED: a point would use the user's own pointer/);
    });

    it("asks the first time it looks at one, says when accessibility is off, and never acts in the one in use", async () => {
      const windows = [userClient("0x5660bb01", "org.gnome.TextEditor", "Notes"), userClient("0x5660bb02", "org.gnome.Calculator", "Calculator")];
      const { call, prompts } = await setup({ userSession: async () => session(windows, "0x5660bb01") });
      const looking = call("get_window_state", { window: "u:0x5660bb02", include_screenshot: false });
      await expect.poll(() => prompts.length).toBe(1);
      expect(prompts[0]!.prompt).toMatchObject({ kind: "access", scope: "user" });
      prompts[0]!.answer("chat");
      expect(json(await looking)).toMatchObject({ window: "u:0x5660bb02", scope: "user", in_use_by_user: false, tree_note: expect.stringMatching(/accessibility off/) });
      // No tree, so no element ids to act on.
      expect(resultError(await call("click", { window: "u:0x5660bb02", element: "e1" }))).toBe("STALE_ELEMENT");
      // The window the user is in: they may be asked about it, but Klein will not act there.
      const busy = call("set_value", { window: "u:0x5660bb01", element: "e1", value: "x" });
      await expect.poll(() => prompts.length).toBe(2);
      prompts[1]!.answer("chat");
      const refused = await busy;
      expect(resultError(refused)).toBe("BACKGROUND_UNSUPPORTED");
      expect(text(refused)).toMatch(/using this window right now/);
    });
  });

  it("says what is missing before it tries", async () => {
    const { call } = await setup({ missing: ["klein-input", "wtype"] });
    const click = await call("click", { window: "a1:1", x: 1, y: 1 });
    expect(resultError(click)).toBe("MISSING_DEPENDENCY");
    expect(text(click)).toMatch(/comes with Klein/);
    const typed = await call("type_text", { window: "a1:1", text: "x" });
    expect(text(typed)).toMatch(/sudo pacman -S wtype/);
  });

  it("checks arguments and tool names", async () => {
    const { call } = await setup();
    expect(resultError(await call("rm_rf"))).toBe("UNKNOWN_TOOL");
    expect(resultError(await call("click", { window: "a1:1", x: -5, y: 0 }))).toBe("INVALID_ARGUMENT");
    expect(resultError(await call("press_key", { window: "a1:1", keys: "hyper+q" }))).toBe("INVALID_ARGUMENT");
  });

  describe("confirm_action", () => {
    it("takes the kind of step from the agent, not from words in the summary", async () => {
      const { call, nextPrompt } = await setup();
      const save = call("confirm_action", { allowed_by: "", summary: 'WorkOS Production: enable Email + Password sign-in with the "Strong" password policy', category: "settings" });
      const asked = await nextPrompt();
      expect(asked.prompt).toMatchObject({ kind: "action", category: "settings" });
      asked.answer("allow");
      expect(json(await save)).toEqual({ approved: true });
    });

    it("asks and returns the answer", async () => {
      const { call, nextPrompt } = await setup();
      const yes = call("confirm_action", { allowed_by: "", summary: "Delete 3 files", category: "delete" });
      const asked = await nextPrompt();
      expect(asked.prompt).toMatchObject({ kind: "action", category: "delete", summary: "Delete 3 files" });
      asked.answer("allow");
      expect(json(await yes)).toEqual({ approved: true });
      const no = call("confirm_action", { allowed_by: "", summary: "Send it", category: "send" });
      (await nextPrompt()).answer("deny");
      expect(json(await no)).toMatchObject({ approved: false });
    });

    it("skips the card when risky actions need no confirmation, except for payments, final submissions and credentials", async () => {
      const { call, nextPrompt, prompts } = await setup({ settings: { confirmRisky: "never" } });
      expect(json(await call("confirm_action", { allowed_by: "", summary: "Delete a draft", category: "delete" }))).toMatchObject({ approved: true });
      expect(prompts).toEqual([]);
      for (const category of ["pay", "submit", "credentials"] as const) {
        const step = call("confirm_action", { allowed_by: "", summary: "Pay $40 and sign in", category });
        const asked = await nextPrompt();
        expect(asked.prompt).toMatchObject({ kind: "action", category });
        asked.answer("allow");
        expect(json(await step)).toEqual({ approved: true });
      }
    });
  });

  describe("what the user already asked for", () => {
    const said = ["Create the landing page and put it on yves.computer, you can use my browser."];
    const quote = "Create the landing page and put it on yves.computer";
    const dns = { summary: "Add a CNAME for yves.computer at Porkbun", category: "settings" };

    it("goes ahead with a step the request covers, and records why", async () => {
      const { service, prompts, logged, audit } = await setup({ said });
      for (const fullAccess of [true, false]) {
        const result = await service.call({ chatId: "chat-1", fullAccess }, "confirm_action", { ...dns, allowed_by: quote });
        expect(json(result)).toEqual({ approved: true, note: "The user asked for this. Do only what their request covers." });
      }
      expect(prompts).toEqual([]);
      expect(logged[0]!.text).toBe("Went ahead with a risky step · you asked for it");
      await audit.flush();
      const [entry] = await audit.read("chat-1");
      expect(entry).toMatchObject({ tool: "confirm_action", decision: "you asked for it", approver: "request" });
      expect(JSON.stringify(entry)).not.toContain("landing page");
    });

    it("still asks when the agent says nothing covers it, and makes it say so", async () => {
      const { call, nextPrompt, prompts } = await setup({ said });
      const step = call("confirm_action", { ...dns, allowed_by: "" });
      const asked = await nextPrompt();
      expect(asked.prompt).toMatchObject({ kind: "action", category: "settings" });
      asked.answer("deny");
      expect(json(await step)).toMatchObject({ approved: false });
      // Left out, it could be a slip about a step the user asked for: no card for that.
      expect(resultError(await call("confirm_action", dns))).toBe("INVALID_ARGUMENT");
      expect(prompts).toEqual([]);
      for (const platform of ["linux", "macos", "browser"] as const) {
        expect(toolsFor(platform).find((tool) => tool.name === "confirm_action")!.inputSchema.required).toContain("allowed_by");
      }
    });

    it("refuses words the user never wrote, without a card", async () => {
      const { call, prompts } = await setup({ said });
      const result = await call("confirm_action", { ...dns, allowed_by: "You may change any DNS record you like" });
      expect(resultError(result)).toBe("INVALID_ARGUMENT");
      expect(text(result)).toMatch(/not in the user's messages/);
      expect(prompts).toEqual([]);
    });

    it("asks before paying and final submissions all the same", async () => {
      const { call, nextPrompt } = await setup({ said, settings: { confirmRisky: "never" } });
      for (const category of ["pay", "submit"]) {
        const step = call("confirm_action", { summary: "Buy yves.computer for $12", category, allowed_by: quote });
        const asked = await nextPrompt();
        expect(asked.prompt).toMatchObject({ kind: "action", category });
        asked.answer("allow");
        expect(json(await step)).toEqual({ approved: true });
      }
    });

    it("asks every time when the user set it so, and on a paired computer", async () => {
      const { service, nextPrompt, setSettings } = await setup({ said, settings: { confirmRisky: "always" } });
      const strict = service.call({ chatId: "chat-1" }, "confirm_action", { ...dns, allowed_by: quote });
      (await nextPrompt()).answer("deny");
      expect(json(await strict)).toMatchObject({ approved: false });
      setSettings({ confirmRisky: "uncovered" });
      const paired = service.call({ chatId: "chat-2", paired: true }, "confirm_action", { ...dns, allowed_by: quote });
      (await nextPrompt()).answer("deny");
      expect(json(await paired)).toMatchObject({ approved: false });
    });

    it("opens an app the request covers without a card; else says so once, then asks", async () => {
      const desktops = fakeDesktops();
      const { call, prompts, nextPrompt } = await setup({ said, host: desktops.host });
      const together = await Promise.all([call("launch_app", { app_id: "chromium" }), call("launch_app", { app_id: "chromium" })]);
      expect(together.map(resultError)).toEqual(["NOT_ALLOWED_YET", "NOT_ALLOWED_YET"]);
      expect(text(together[0]!)).toMatch(/has not allowed Chromium.*allowed_by/);
      expect(resultError(await call("launch_app", { app_id: "chromium", allowed_by: quote }))).toBeUndefined();
      // Allowed for the chat from here on.
      expect(resultError(await call("launch_app", { app_id: "chromium" }))).toBeUndefined();
      expect(prompts).toEqual([]);

      expect(resultError(await call("launch_app", { app_id: "mpv" }))).toBe("NOT_ALLOWED_YET");
      const later = Date.now() + 5000;
      vi.spyOn(Date, "now").mockReturnValue(later);
      const asking = call("launch_app", { app_id: "mpv" });
      const asked = await nextPrompt();
      expect(asked.prompt).toMatchObject({ kind: "access", app: { id: "mpv" } });
      asked.answer("deny");
      expect(resultError(await asking)).toBe("APP_DENIED");
      // No quote gets past the user's no, or a setting of theirs.
      expect(resultError(await call("launch_app", { app_id: "mpv", allowed_by: quote }))).toBe("APP_DENIED");
      // Nor does one open a terminal: that takes a click.
      const terminal = call("launch_app", { app_id: "foot", allowed_by: quote });
      const card = await nextPrompt();
      expect(card.prompt).toMatchObject({ kind: "access", app: { id: "foot" }, persistable: false });
      card.answer("deny");
      expect(resultError(await terminal)).toBe("APP_DENIED");
      expect(resultError(await call("launch_app", { app_id: "org.keepassxc.KeePassXC", allowed_by: quote }))).toBe("APP_BLOCKED");
    });
  });

  it("adds no cards of its own in a full-access chat, but confirm_action still asks", async () => {
    const { service, nextPrompt, prompts } = await setup({ settings: { apps: { mpv: { agent: "never" } } } });
    const full = { chatId: "chat-1", fullAccess: true };
    // The app is allowed for the chat without a card (the launch then fails here: there is no Hyprland).
    const launched = await service.call(full, "launch_app", { app_id: "chromium" });
    expect(resultError(launched)).not.toMatch(/APP_/);
    expect(resultError(await service.call(full, "launch_app", { app_id: "mpv" }))).toBe("APP_DENIED");
    expect(prompts).toEqual([]);
    // The agent asking is a question for the user, not for the mode.
    const submit = service.call(full, "confirm_action", { allowed_by: "", summary: "Submit the quiz (attempt 1 of 2)", category: "submit" });
    const asked = await nextPrompt();
    expect(asked.prompt).toMatchObject({ kind: "action", category: "submit", summary: "Submit the quiz (attempt 1 of 2)" });
    asked.answer("deny");
    expect(json(await submit)).toMatchObject({ approved: false });
    const pay = service.call(full, "confirm_action", { allowed_by: "", summary: "Buy the ticket", category: "pay" });
    (await nextPrompt()).answer("allow");
    expect(json(await pay)).toEqual({ approved: true });
  });

  it("asks for a terminal in every chat, full access or a saved Allow included, and saves nothing", async () => {
    const desktops = fakeDesktops();
    const { service, nextPrompt, prompts, remembered } = await setup({ settings: { apps: { foot: { agent: "allow" } } }, host: desktops.host });
    for (const chatId of ["chat-1", "chat-2"]) {
      const full = { chatId, fullAccess: true };
      // Its own profile: a chat's desktop keeps the shared one to itself.
      const launch = service.call(full, "launch_app", { app_id: "foot", fresh_profile: true });
      const asked = await nextPrompt();
      expect(asked.prompt).toMatchObject({ chatId, kind: "access", persistable: false, warning: expect.stringMatching(/shell access/) });
      asked.answer("always");
      expect(resultError(await launch)).toBeUndefined();
      // Once per chat.
      expect(resultError(await service.call(full, "launch_app", { app_id: "foot", fresh_profile: true }))).toBeUndefined();
    }
    expect(prompts).toEqual([]);
    expect(remembered).toEqual([]);
  });

  it("waits for a handoff to be handed back, or times out", async () => {
    const { call, nextPrompt } = await setup({ handoffTimeoutMs: 200 });
    const handoff = call("request_handoff", { reason: "Log in to github.com" });
    const asked = await nextPrompt();
    expect(asked.prompt).toMatchObject({ kind: "handoff", reason: "Log in to github.com" });
    asked.answer("done");
    expect(json(await handoff)).toMatchObject({ handed_back: true });
    const declined = call("request_handoff", { reason: "Solve the CAPTCHA" });
    (await nextPrompt()).answer("deny");
    expect(json(await declined)).toMatchObject({ handed_back: false });
    const ignored = call("request_handoff", { reason: "Anyone there?" });
    const unanswered = await nextPrompt();
    expect(resultError(await ignored)).toBe("TIMEOUT");
    // The card was told to go away.
    expect(unanswered.signal.aborted).toBe(true);
  });

  it("keeps the desktop from going idle while a card waits for the user", async () => {
    const desktops = fakeDesktops();
    const { call, nextPrompt } = await setup({ settings: { apps: { chromium: { agent: "allow" } } }, host: desktops.host });
    expect(resultError(await call("launch_app", { app_id: "chromium" }))).toBeUndefined();
    const busy = desktops.start.mock.calls[0]![0].busy!;
    expect(busy()).toBe(false);
    const handoff = call("request_handoff", { reason: "Log in to github.com" });
    const asked = await nextPrompt();
    expect(busy()).toBe(true);
    asked.answer("done");
    await handoff;
    expect(busy()).toBe(false);
  });

  describe("close_window", () => {
    async function launched() {
      const desktops = fakeDesktops();
      desktops.fakeOpens = () => client({ class: "chromium", initialClass: "chromium", pid: 4242 });
      const { call } = await setup({ settings: { apps: { chromium: { agent: "allow" } } }, host: desktops.host });
      const { window } = json(await call("launch_app", { app_id: "chromium" })) as { window: string };
      return { call, window, desktop: desktops.started[0]! };
    }

    it("closes a window that goes away", async () => {
      const { call, window, desktop } = await launched();
      desktop.close = async () => void (desktop.windows = []);
      expect(json(await call("close_window", { window }))).toEqual({ closed: true });
    });

    it("never kills a window that stays open (it may be asking to save), and says how to", async () => {
      const { call, window, desktop } = await launched();
      vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
      try {
        const closing = call("close_window", { window });
        await vi.advanceTimersByTimeAsync(6000);
        expect(json(await closing)).toEqual({ closed: false, note: expect.stringMatching(/get_window_state.*force: true/) });
      } finally {
        vi.useRealTimers();
      }
      expect(desktop.actions.filter((action) => !action.startsWith("launch"))).toEqual(["close"]);
    });

    it("kills with force, unless that would take the app's other windows too", async () => {
      const { call, window, desktop } = await launched();
      const address = desktop.windows[0]!.address;
      desktop.windows.push(client({ class: "chromium", initialClass: "chromium", pid: 4242 }));
      const refused = await call("close_window", { window, force: true });
      expect(resultError(refused)).toBe("FAILED");
      expect(text(refused)).toMatch(/would also close a\d+:2/);
      desktop.windows.pop();
      expect(json(await call("close_window", { window, force: true }))).toEqual({ closed: true, killed: true });
      expect(desktop.actions.filter((action) => !action.startsWith("launch"))).toEqual([`window.kill address:${address}`]);
    });
  });

  describe("the kill switch", () => {
    it("ends calls in flight, dismisses their cards and refuses new calls until resumed", async () => {
      const { service, call, nextPrompt, states } = await setup();
      const waiting = call("confirm_action", { allowed_by: "", summary: "Delete", category: "delete" });
      const asked = await nextPrompt();
      expect(states.at(-1)?.chats).toEqual([expect.objectContaining({ chatId: "chat-1", waiting: true, busy: true })]);
      const sleeping = call("wait", { ms: 10_000 });
      await service.stop();
      const [a, b] = await Promise.all([waiting, sleeping]);
      expect(resultError(a)).toBe("STOPPED_BY_USER");
      expect(resultError(b)).toBe("STOPPED_BY_USER");
      expect(text(a)).toMatch(/Do not retry/);
      expect(asked.signal.aborted).toBe(true);
      expect(resultError(await call("list_apps", {}, "chat-2"))).toBe("STOPPED_BY_USER");
      expect(json(await call("computer_status"))).toMatchObject({ paused: true });
      expect(service.state().paused).toBe(true);
      service.resume();
      expect(resultError(await call("list_apps"))).toBeUndefined();
    });

    it("can stop one chat and leave the others running", async () => {
      const { service, call } = await setup();
      const sleeping = call("wait", { ms: 10_000 }, "chat-1");
      const other = call("wait", { ms: 50 }, "chat-2");
      await service.stop("chat-1");
      expect(resultError(await sleeping)).toBe("STOPPED_BY_USER");
      expect(resultError(await other)).toBeUndefined();
      expect(resultError(await call("wait", { ms: 1 }, "chat-1"))).toBe("STOPPED_BY_USER");
      expect(service.state().chats).toEqual([expect.objectContaining({ chatId: "chat-1", stopped: true })]);
      service.resume("chat-1");
      expect(resultError(await call("wait", { ms: 1 }, "chat-1"))).toBeUndefined();
    });

    it("keeps one chat's Stop through Stop All and its Resume", async () => {
      const { service, call } = await setup();
      await service.stop("chat-1");
      await service.stop();
      service.resume();
      expect(resultError(await call("wait", { ms: 1 }, "chat-1"))).toBe("STOPPED_BY_USER");
      expect(resultError(await call("wait", { ms: 1 }, "chat-2"))).toBeUndefined();
      expect(service.state()).toMatchObject({ paused: false, chats: [expect.objectContaining({ chatId: "chat-1", stopped: true })] });
      service.resume("chat-1");
      expect(resultError(await call("wait", { ms: 1 }, "chat-1"))).toBeUndefined();
    });

    it("ends a turn's calls on interrupt without stopping the chat", async () => {
      const { service, call } = await setup();
      const sleeping = call("wait", { ms: 10_000 });
      await expect.poll(() => service.state().chats[0]?.busy).toBe(true);
      service.interrupt("chat-1");
      expect(text(await sleeping)).toMatch(/interrupted/);
      expect(resultError(await call("wait", { ms: 1 }))).toBeUndefined();
    });

    it("ends a call the agent cancels", async () => {
      const { call } = await setup();
      const controller = new AbortController();
      const sleeping = call("wait", { ms: 10_000 }, "chat-1", controller.signal);
      controller.abort();
      expect(resultError(await sleeping)).toBe("STOPPED_BY_USER");
    });
  });

  it("writes every call to the chat's audit log", async () => {
    const { call, nextPrompt, audit } = await setup();
    const launch = call("launch_app", { app_id: "chromium" });
    (await nextPrompt()).answer("deny");
    await launch;
    await call("launch_app", { app_id: "org.keepassxc.KeePassXC" });
    await call("type_text", { window: "a1:1", text: "x".repeat(400) });
    await expect.poll(async () => (await audit.read("chat-1")).length).toBe(3);
    const entries = await audit.read("chat-1");
    expect(entries[0]).toMatchObject({ tool: "launch_app", app: "chromium", decision: "denied", approver: "user", ok: false, error: "APP_DENIED" });
    expect(entries[1]).toMatchObject({ app: "org.keepassxc.KeePassXC", decision: "blocked", approver: "policy", error: "APP_BLOCKED" });
    expect(entries[2]).toMatchObject({ tool: "type_text", window: "a1:1", error: "NO_SUCH_WINDOW" });
    expect(entries[2]!.args).toEqual({});
    expect(JSON.stringify(entries)).not.toContain("x".repeat(16));
    expect(entries.every((entry) => typeof entry.ms === "number" && entry.chat === "chat-1")).toBe(true);
  });

  it("names desktops and profiles safely", () => {
    expect(desktopIdFor("2f1c3a9e-0000-4000-8000-000000000000")).toMatch(/^[0-9a-f]{12}$/);
    expect(desktopIdFor("a")).not.toBe(desktopIdFor("b"));
    expect(profileFor("org.gnome.Nautilus")).toBe("org.gnome.Nautilus");
    expect(profileFor("../../etc")).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
    expect(profileFor("../../etc")).not.toContain("..");
  });
});

describe("launch_app arguments", () => {
  it.each([
    ["a switch with a value", ["--renderer-cmd-prefix=/bin/sh -c id"]],
    ["a short switch", ["-e"]],
    ["a switch split from its value", ["--gpu-launcher", "/bin/sh"]],
    ["a profile switch", ["--user-data-dir=/home/me/.config/chromium"]],
    ["the end of switches", ["--", "/tmp/x"]],
    ["a bare word", ["python3"]],
  ])("refuses %s", async (_label, args) => {
    const { call, prompts } = await setup({ settings: { apps: { chromium: { agent: "allow" } } } });
    const result = await call("launch_app", { app_id: "chromium", args });
    expect(resultError(result)).toBe("INVALID_ARGUMENT");
    expect(prompts).toEqual([]);
  });

  it("passes on URLs, absolute paths and the few vetted switches", async () => {
    const desktops = fakeDesktops();
    const { call } = await setup({ settings: { apps: { chromium: { agent: "allow" } } }, host: desktops.host });
    const result = await call("launch_app", { app_id: "chromium", args: ["--new-window", "https://example.com", "/tmp/a.html"] });
    expect(resultError(result)).toBeUndefined();
    expect(desktops.started[0]!.actions).toEqual(["launch chromium --new-window https://example.com /tmp/a.html (chromium)"]);
  });
});

describe("read-only chats", () => {
  it("may look but not act", async () => {
    const { call } = await setup({ settings: { apps: { chromium: { agent: "allow" } } } });
    const readOnly = (tool: string, args: Record<string, unknown> = {}) => call(tool, args, "chat-1", undefined, true);
    expect(resultError(await readOnly("list_apps"))).toBeUndefined();
    expect(resultError(await readOnly("clipboard", { action: "read" }))).toBeUndefined();
    for (const [tool, args] of [
      ["launch_app", { app_id: "chromium" }],
      ["click", { window: "a1:1", x: 1, y: 1 }],
      ["type_text", { window: "a1:1", text: "x" }],
      ["press_key", { window: "a1:1", keys: "Return" }],
      ["close_window", { window: "a1:1" }],
      ["clipboard", { action: "write", text: "x" }],
    ] as const) {
      const result = await readOnly(tool, args);
      expect(resultError(result), tool).toBe("READ_ONLY");
    }
  });
});

describe("Stop while a call is on its way", () => {
  it("launches nothing when Stop comes while the apps are read", async () => {
    const reading = gate(APPS);
    const desktops = fakeDesktops();
    const { service, call } = await setup({
      settings: { apps: { chromium: { agent: "allow" } } },
      host: desktops.host,
      apps: reading.wait,
    });
    const launch = call("launch_app", { app_id: "chromium" });
    await expect.poll(() => reading.entered).toBe(1);
    await service.stop("chat-1");
    reading.open();
    expect(resultError(await launch)).toBe("STOPPED_BY_USER");
    expect(desktops.start).not.toHaveBeenCalled();
  });

  it("posts no card for a call that was stopped before it got there", async () => {
    const reading = gate(APPS);
    const { service, call, prompts } = await setup({ apps: reading.wait });
    const launch = call("launch_app", { app_id: "chromium" });
    await expect.poll(() => reading.entered).toBe(1);
    await service.stop("chat-1");
    reading.open();
    expect(resultError(await launch)).toBe("STOPPED_BY_USER");
    expect(prompts).toEqual([]);
    expect(service.state().chats[0]).toMatchObject({ waiting: false });
  });

  it("does not click when Stop comes while the window is looked up", async () => {
    const desktops = fakeDesktops();
    const { service, call } = await setup({ settings: { apps: { chromium: { agent: "allow" } } }, host: desktops.host });
    const { window } = (JSON.parse(text(await call("launch_app", { app_id: "chromium" }))) as { window: string });
    const desktop = desktops.started[0]!;
    desktop.clientsGate = gate(undefined);
    const click = call("click", { window, x: 10, y: 10 });
    await expect.poll(() => desktop.clientsGate!.entered).toBe(1);
    await service.stop("chat-1");
    desktop.clientsGate.open();
    expect(resultError(await click)).toBe("STOPPED_BY_USER");
    expect(desktop.actions.filter((action) => !action.startsWith("launch"))).toEqual([]);
  });

  it("does not kill when Stop comes while close_window force looks for the app's other windows", async () => {
    const desktops = fakeDesktops();
    const { service, call } = await setup({ settings: { apps: { chromium: { agent: "allow" } } }, host: desktops.host });
    const { window } = (JSON.parse(text(await call("launch_app", { app_id: "chromium" }))) as { window: string });
    const desktop = desktops.started[0]!;
    // The window lookup lists the windows first; the second listing is the kill's own check.
    const held = gate(undefined);
    let listings = 0;
    const clients = desktop.clients.bind(desktop);
    desktop.clients = async () => {
      if (++listings === 2) await held.wait();
      return clients();
    };
    const kill = call("close_window", { window, force: true });
    await expect.poll(() => held.entered).toBe(1);
    await service.stop("chat-1");
    held.open();
    expect(resultError(await kill)).toBe("STOPPED_BY_USER");
    expect(desktop.actions.filter((action) => !action.startsWith("launch"))).toEqual([]);
  });

  it("starts no desktop for a chat closed while it was being checked", async () => {
    const checking = gate(support());
    const desktops = fakeDesktops();
    const { service, call } = await setup({
      settings: { apps: { chromium: { agent: "allow" } } },
      host: desktops.host,
      support: checking.wait,
    });
    const launch = call("launch_app", { app_id: "chromium" });
    await expect.poll(() => checking.entered).toBe(1);
    // Closing waits for a start under way to settle.
    const closing = service.closeChat("chat-1");
    checking.open();
    await closing;
    expect(resultError(await launch)).toBe("STOPPED_BY_USER");
    expect(desktops.start).not.toHaveBeenCalled();
  });

  it("stops a desktop that finished starting after its chat closed", async () => {
    const starting = gate(undefined);
    const desktops = fakeDesktops({ starting });
    const { service, call } = await setup({ settings: { apps: { chromium: { agent: "allow" } } }, host: desktops.host });
    const launch = call("launch_app", { app_id: "chromium" });
    await expect.poll(() => starting.entered).toBe(1);
    const closing = service.closeChat("chat-1");
    starting.open();
    await closing;
    expect(resultError(await launch)).toBe("STOPPED_BY_USER");
    expect(desktops.started[0]!.actions).toEqual(["stop"]);
    expect(service.state().chats).toEqual([]);
  });
});

describe("starting a desktop", () => {
  it("starts one desktop for parallel calls of a chat", async () => {
    const checking = gate(support());
    const desktops = fakeDesktops();
    const { call } = await setup({ settings: { apps: { chromium: { agent: "allow" } } }, host: desktops.host, support: checking.wait });
    const launches = [call("launch_app", { app_id: "chromium" }), call("launch_app", { app_id: "chromium", fresh_profile: true })];
    // Both are past every check before the start; only one may start.
    await expect.poll(() => checking.entered).toBe(1);
    checking.open();
    for (const result of await Promise.all(launches)) expect(resultError(result)).toBeUndefined();
    expect(desktops.start).toHaveBeenCalledTimes(1);
  });

  it("counts a start against maxDesktops from its first moment", async () => {
    const checking = gate(support());
    const desktops = fakeDesktops();
    const { call, service } = await setup({
      settings: { apps: { chromium: { agent: "allow" } }, maxDesktops: 1 },
      host: desktops.host,
      support: checking.wait,
    });
    const first = call("launch_app", { app_id: "chromium", fresh_profile: true }, "chat-1");
    await expect.poll(() => checking.entered).toBe(1);
    const second = await call("launch_app", { app_id: "chromium", fresh_profile: true }, "chat-2");
    expect(resultError(second)).toBe("DESKTOP_LIMIT");
    checking.open();
    expect(resultError(await first)).toBeUndefined();
    expect(desktops.start).toHaveBeenCalledTimes(1);
    expect(service.state().chats.filter((chat) => chat.desktop)).toHaveLength(1);
  });

  it("tries again after a start that failed", async () => {
    const desktops = fakeDesktops();
    let running = false;
    const { call } = await setup({
      settings: { apps: { chromium: { agent: "allow" } } },
      host: () => (running ? desktops.host() : undefined),
    });
    expect(resultError(await call("launch_app", { app_id: "chromium" }))).toBe("MISSING_DEPENDENCY");
    running = true;
    expect(resultError(await call("launch_app", { app_id: "chromium" }))).toBeUndefined();
    expect(desktops.start).toHaveBeenCalledTimes(1);
  });

  it("starts none once the chat is stopped while it is being checked, whichever call began it", async () => {
    const checking = gate(support());
    const desktops = fakeDesktops();
    const { call, service } = await setup({ settings: { apps: { chromium: { agent: "allow" } } }, host: desktops.host, support: checking.wait });
    const launch = call("launch_app", { app_id: "chromium" });
    await expect.poll(() => checking.entered).toBe(1);
    await service.stop("chat-1");
    checking.open();
    expect(resultError(await launch)).toBe("STOPPED_BY_USER");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(desktops.start).not.toHaveBeenCalled();
  });
});

describe("access cards", () => {
  it("stay up for the other calls when one of the calls waiting on them is cancelled", async () => {
    const { call, nextPrompt, prompts } = await setup();
    const cancelled = new AbortController();
    const first = call("launch_app", { app_id: "chromium" }, "chat-1", cancelled.signal);
    const second = call("launch_app", { app_id: "chromium" });
    const asked = await nextPrompt();
    cancelled.abort();
    expect(resultError(await first)).toBe("STOPPED_BY_USER");
    expect(asked.signal.aborted).toBe(false);
    asked.answer("deny");
    expect(resultError(await second)).toBe("APP_DENIED");
    expect(prompts).toEqual([]);
  });

  it("close once every call waiting on them is cancelled", async () => {
    const { call, nextPrompt } = await setup();
    const one = new AbortController();
    const two = new AbortController();
    const first = call("launch_app", { app_id: "chromium" }, "chat-1", one.signal);
    const second = call("launch_app", { app_id: "chromium" }, "chat-1", two.signal);
    const asked = await nextPrompt();
    one.abort();
    two.abort();
    await Promise.all([first, second]);
    expect(asked.signal.aborted).toBe(true);
  });

  it("keep a chat's yes when Always allow cannot be saved", async () => {
    const desktops = fakeDesktops();
    const { call, nextPrompt } = await setup({
      host: desktops.host,
      remember: () => {
        throw new TypeError("invalid app id");
      },
    });
    const launch = call("launch_app", { app_id: "chromium" });
    (await nextPrompt()).answer("always");
    expect(resultError(await launch)).toBeUndefined();
    // Granted for the chat: no second card.
    expect(resultError(await call("launch_app", { app_id: "chromium" }))).toBeUndefined();
  });

  it("offer no Always allow for a window no installed app accounts for", async () => {
    const desktops = fakeDesktops();
    const { call, nextPrompt, remembered } = await setup({ settings: { apps: { chromium: { agent: "allow" } } }, host: desktops.host });
    await call("launch_app", { app_id: "chromium" });
    // A window whose process carries no launch token (D-Bus activated, say).
    desktops.started[0]!.windows.push(client({ class: "Some Viewer", initialClass: "Some Viewer", title: "Viewer" }));
    const { windows } = JSON.parse(text(await call("list_windows", { scope: "agent" }))) as { windows: Array<{ window: string; app_id: string }> };
    const viewer = windows.find((entry) => entry.app_id === "Some Viewer")!;
    const looking = call("get_window_state", { window: viewer.window, include_screenshot: false });
    const asked = await nextPrompt();
    expect(asked.prompt).toMatchObject({ kind: "access", app: { id: "Some Viewer" }, persistable: false });
    asked.answer("always");
    expect(resultError(await looking)).toBeUndefined();
    expect(remembered).toEqual([]);
  });

  it("apply to a program an allowed app started, by the program's own class", async () => {
    const desktops = fakeDesktops();
    const { call, nextPrompt } = await setup({
      settings: { apps: { "org.gnome.Nautilus": { agent: "allow" } }, allowFileManagers: true },
      host: desktops.host,
      apps: async () => [...APPS, NAUTILUS],
    });
    // "Open in Terminal": foot, inheriting the file manager's launch.
    desktops.fakeOpens = () => client({ class: "foot", initialClass: "foot", title: "~" });
    const { window } = JSON.parse(text(await call("launch_app", { app_id: "org.gnome.Nautilus" }))) as { window: string };
    const typing = call("type_text", { window, text: "rm -rf ~" });
    const asked = await nextPrompt();
    expect(asked.prompt).toMatchObject({ kind: "access", app: { id: "foot" }, warning: expect.stringMatching(/shell access/) });
    asked.answer("deny");
    expect(resultError(await typing)).toBe("APP_DENIED");
    expect(desktops.started[0]!.actions.filter((action) => !action.startsWith("launch"))).toEqual([]);
  });
});

describe("agent profiles", () => {
  it("are used by one chat's desktop at a time", async () => {
    const desktops = fakeDesktops();
    const { call } = await setup({ settings: { apps: { chromium: { agent: "allow" } } }, host: desktops.host });
    expect(resultError(await call("launch_app", { app_id: "chromium" }, "chat-1"))).toBeUndefined();
    const second = await call("launch_app", { app_id: "chromium" }, "chat-2");
    expect(resultError(second)).toBe("FAILED");
    expect(text(second)).toMatch(/in use on another chat's agent desktop.*fresh_profile/);
    expect(json(await call("launch_app", { app_id: "chromium", fresh_profile: true }, "chat-2"))).toMatchObject({ profile: "fresh" });
    // Once chat 1's desktop is gone, the profile is free.
    await desktops.started[0]!.stop();
    expect(resultError(await call("launch_app", { app_id: "chromium" }, "chat-2"))).toBeUndefined();
  });

  it("are not taken, or reset, while an app of another Klein runs with them", async () => {
    // Another Klein (a dev build, another data dir) shares the profiles: its chromium runs with this HOME.
    const proc = await mkdtemp(join(tmpdir(), "klein-proc-"));
    cleanups.push(() => rm(proc, { recursive: true, force: true }));
    const desktops = fakeDesktops();
    const { call, dir, service } = await setup({ settings: { apps: { chromium: { agent: "allow" } } }, host: desktops.host, procRoot: proc });
    await mkdir(join(proc, "77"));
    await writeFile(join(proc, "77", "comm"), "chromium\n");
    await writeFile(join(proc, "77", "stat"), `77 (chromium) S ${Array.from({ length: 18 }, () => "0").join(" ")} 50 0\n`);
    await writeFile(join(proc, "77", "environ"), `HOME=${join(dir, "homes", "chromium", "home")}\0KLEIN_COMPUTER_DESKTOP=elsewhere\0`);
    await expect(service.resetProfile("chromium")).rejects.toThrow(/An app is using this profile/);
    const launch = await call("launch_app", { app_id: "chromium" });
    expect(resultError(launch)).toBe("FAILED");
    expect(text(launch)).toMatch(/in use by an app on another agent desktop.*fresh_profile/);
    // A throwaway profile records this Klein as its owner, for the other Klein's startup sweep.
    const fresh = json(await call("launch_app", { app_id: "chromium", fresh_profile: true }));
    expect(fresh).toMatchObject({ profile: "fresh" });
    const profile = /\((fresh-[0-9a-f]+)\)$/.exec(desktops.started[0]!.actions.at(-1)!)![1]!;
    expect(await readFile(join(dir, "homes", profile, "klein-owner"), "utf8")).toBe("1:1\n");
    // Once that app is gone, the profile is free.
    await rm(join(proc, "77"), { recursive: true });
    expect(resultError(await call("launch_app", { app_id: "chromium" }))).toBeUndefined();
  });
});

describe("launching an app that already runs", () => {
  it("lets the running copy's new window count as the launch's", async () => {
    const desktops = fakeDesktops();
    const { call } = await setup({ settings: { apps: { chromium: { agent: "allow" } } }, host: desktops.host });
    await call("launch_app", { app_id: "chromium" });
    const desktop = desktops.started[0]!;
    const waited = vi.spyOn(desktop, "waitForWindow");
    const before = desktop.windows.map((window) => window.address);
    expect(resultError(await call("launch_app", { app_id: "chromium", url: "https://example.com" }))).toBeUndefined();
    expect(waited).toHaveBeenCalledWith({ token: "token-2" }, 15_000, { also: ["token-1"], except: new Set(before) });
  });
});

describe("closing a chat", () => {
  /** A chat whose desktop runs, with a throwaway profile on disk, and whose desktop's stop is held until opened. */
  async function running(options: Parameters<typeof setup>[0] = {}) {
    const desktops = fakeDesktops();
    const env = await setup({ settings: { apps: { chromium: { agent: "allow" } } }, host: desktops.host, ...options });
    expect(json(await env.call("launch_app", { app_id: "chromium", fresh_profile: true }))).toMatchObject({ profile: "fresh" });
    const desktop = desktops.started[0]!;
    const profile = /\((fresh-[0-9a-f]+)\)$/.exec(desktop.actions[0]!)![1]!;
    const homes = join(env.service["audit"]!.dir, "..", "homes");
    await mkdir(join(homes, profile, "home"), { recursive: true });
    const stopping = gate(undefined);
    const stop = desktop.stop.bind(desktop);
    desktop.stop = async () => {
      await stopping.wait();
      await stop();
    };
    return { ...env, desktops, desktop, stopping, profileDir: join(homes, profile) };
  }

  it("lets Klein quit only once a close under way is done, throwaway profile and all", async () => {
    const { service, desktop, stopping, profileDir } = await running();
    // The session ended a moment before the quit: its close is under way.
    const closing = service.closeChat("chat-1");
    await expect.poll(() => stopping.entered).toBe(1);
    let disposed = false;
    const disposing = service.dispose().then(() => (disposed = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(disposed).toBe(false);
    // A second close of the same chat waits for it too.
    let closedAgain = false;
    const again = service.closeChat("chat-1").then(() => (closedAgain = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(closedAgain).toBe(false);
    stopping.open();
    await Promise.all([closing, disposing, again]);
    expect(desktop.actions).toContain("stop");
    await expect(stat(profileDir)).rejects.toThrow();
  });

  it("starts the chat's next desktop only once its last one has stopped", async () => {
    const { service, call, desktops, stopping } = await running();
    const closing = service.closeChat("chat-1");
    await expect.poll(() => stopping.entered).toBe(1);
    // A new session of the same chat, at once: same desktop id, same files.
    const launch = call("launch_app", { app_id: "chromium" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(desktops.start).toHaveBeenCalledTimes(1);
    stopping.open();
    await closing;
    expect(resultError(await launch)).toBeUndefined();
    expect(desktops.start).toHaveBeenCalledTimes(2);
  });

  it("keeps a chat's Stop for its next session, until Resume, unless the chat is deleted", async () => {
    const { service, call } = await setup({ settings: { apps: { chromium: { agent: "allow" } } } });
    await service.stop("chat-1");
    await service.closeChat("chat-1");
    expect(resultError(await call("launch_app", { app_id: "chromium" }))).toBe("STOPPED_BY_USER");
    // The strip still offers Resume.
    await service.closeChat("chat-1");
    expect(service.state().chats).toEqual([expect.objectContaining({ chatId: "chat-1", stopped: true })]);
    service.resume("chat-1");
    expect(resultError(await call("wait", { ms: 1 }))).toBeUndefined();
    await service.stop("chat-1");
    await service.closeChat("chat-1", { forget: true });
    expect(service.state().chats).toEqual([]);
    expect(resultError(await call("wait", { ms: 1 }))).toBeUndefined();
  });
});

describe("a chat that goes read-only while a call runs", () => {
  it("launches nothing once the card it waited on is answered", async () => {
    const desktops = fakeDesktops();
    const { service, nextPrompt } = await setup({ host: desktops.host });
    const session = { chatId: "chat-1", readOnly: false };
    const launch = service.call(session, "launch_app", { app_id: "chromium" });
    const asked = await nextPrompt();
    // The user picks read-only (or the agent enters plan mode) while the card is up.
    session.readOnly = true;
    asked.answer("chat");
    expect(resultError(await launch)).toBe("READ_ONLY");
    expect(desktops.start).not.toHaveBeenCalled();
  });

  it("ends the chat's acting calls at once, and leaves the ones that look", async () => {
    const desktops = fakeDesktops();
    const { service, nextPrompt } = await setup({ settings: { apps: { chromium: { agent: "allow" } } }, host: desktops.host });
    const session = { chatId: "chat-1", readOnly: false };
    const { window } = json(await service.call(session, "launch_app", { app_id: "chromium" })) as { window: string };
    const desktop = desktops.started[0]!;
    desktop.windows.push(client({ class: "Some Viewer", initialClass: "Some Viewer", floating: true, at: [0, 0], size: [800, 600] }));
    // A click waiting on the card for the window over the target, and a wait.
    const click = service.call(session, "click", { window, x: 10, y: 10 });
    const asked = await nextPrompt();
    const waiting = service.call(session, "wait", { ms: 50 });
    session.readOnly = true;
    service.enforceReadOnly("chat-1");
    expect(resultError(await click)).toBe("READ_ONLY");
    expect(asked.signal.aborted).toBe(true);
    expect(resultError(await waiting)).toBeUndefined();
    expect(desktop.actions.filter((action) => !action.startsWith("launch"))).toEqual([]);
  });
});

describe("windows over the target", () => {
  async function launched() {
    const desktops = fakeDesktops();
    const env = await setup({ settings: { apps: { chromium: { agent: "allow" } } }, host: desktops.host });
    const { window } = json(await env.call("launch_app", { app_id: "chromium" })) as { window: string };
    const desktop = desktops.started[0]!;
    const acted = () => desktop.actions.filter((action) => !action.startsWith("launch"));
    return { ...env, window, desktop, acted };
  }

  it("refuse a click that would land on a blocked app's window", async () => {
    const { call, window, desktop, acted, prompts } = await launched();
    desktop.windows.push(client({ class: "org.keepassxc.KeePassXC", initialClass: "org.keepassxc.KeePassXC", floating: true, at: [100, 100], size: [300, 200] }));
    const result = await call("click", { window, x: 150, y: 150 });
    expect(resultError(result)).toBe("APP_BLOCKED");
    expect(text(result)).toMatch(/^APP_BLOCKED: a1:2 lies over a1:1 there/);
    expect(resultError(await call("get_window_state", { window }))).toBe("APP_BLOCKED");
    expect(acted()).toEqual([]);
    expect(prompts).toEqual([]);
    // Away from it, the click goes through.
    expect(resultError(await call("click", { window, x: 600, y: 500 }))).toBeUndefined();
  });

  it("ask about another app's window there, and ignore tiled windows and the app's own", async () => {
    const { call, window, desktop, acted, nextPrompt } = await launched();
    // A tiled window never overlaps; a popup of the same app is the app's.
    desktop.windows.push(client({ class: "mpv", initialClass: "mpv", floating: false, at: [0, 0], size: [800, 600] }));
    desktop.windows.push(client({ class: "chromium", initialClass: "chromium", floating: true, at: [0, 0], size: [50, 50] }));
    expect(resultError(await call("click", { window, x: 10, y: 10 }))).toBeUndefined();
    desktop.windows.push(client({ class: "mpv", initialClass: "mpv", floating: true, at: [0, 0], size: [400, 400] }));
    const click = call("scroll", { window, x: 10, y: 10, dy: 3 });
    const asked = await nextPrompt();
    expect(asked.prompt).toMatchObject({ kind: "access", app: { id: "mpv" }, detail: expect.stringMatching(/lies over Chromium/) });
    asked.answer("deny");
    const refused = await click;
    expect(resultError(refused)).toBe("APP_DENIED");
    expect(text(refused)).toMatch(/a1:4 lies over a1:1 there/);
    expect(acted()).toEqual(["pointer", "click"]);
  });

  it("are looked up again once a card is answered", async () => {
    const { call, window, desktop, acted, nextPrompt, prompts } = await launched();
    desktop.windows.push(client({ class: "mpv", initialClass: "mpv", floating: true, at: [0, 0], size: [400, 400] }));
    const click = call("click", { window, x: 10, y: 10 });
    const asked = await nextPrompt();
    // While the card is up, a blocked app's window opens over the same point.
    desktop.windows.push(client({ class: "org.keepassxc.KeePassXC", initialClass: "org.keepassxc.KeePassXC", floating: true, at: [0, 0], size: [300, 200] }));
    asked.answer("chat");
    const result = await click;
    expect(resultError(result)).toBe("APP_BLOCKED");
    expect(text(result)).toMatch(/a1:3 lies over a1:1 there/);
    expect(acted()).toEqual([]);
    expect(prompts).toEqual([]);
  });

  it("refuse a pointer action on a window that moved while the user decided", async () => {
    const { call, window, desktop, acted, nextPrompt, prompts } = await launched();
    desktop.windows.push(client({ class: "mpv", initialClass: "mpv", floating: true, at: [0, 0], size: [400, 400] }));
    const click = call("click", { window, x: 10, y: 10 });
    const asked = await nextPrompt();
    desktop.windows[0] = { ...desktop.windows[0]!, at: [100, 0] };
    asked.answer("chat");
    const result = await click;
    expect(resultError(result)).toBe("FAILED");
    expect(text(result)).toMatch(/moved or changed size while the user decided; call get_window_state again/);
    expect(acted()).toEqual([]);
    // The answer stands: the agent looks again and clicks, with no second card.
    expect(resultError(await call("click", { window, x: 10, y: 10 }))).toBeUndefined();
    expect(prompts).toEqual([]);
    expect(acted()).toEqual(["pointer", "click"]);
  });

  it("leave a card without a preview rather than ask about them", async () => {
    const { call, window, desktop, nextPrompt, prompts } = await launched();
    desktop.windows.push(client({ class: "mpv", initialClass: "mpv", floating: true, at: [0, 0], size: [400, 400] }));
    const confirm = call("confirm_action", { allowed_by: "", summary: "Delete it", category: "delete", window });
    const asked = await nextPrompt();
    expect(asked.prompt).toMatchObject({ kind: "action" });
    expect(asked.prompt).not.toHaveProperty("preview");
    asked.answer("allow");
    expect(json(await confirm)).toEqual({ approved: true });
    expect(prompts).toEqual([]);
  });
});

describe("typing", () => {
  async function launched() {
    const desktops = fakeDesktops();
    const env = await setup({ settings: { apps: { chromium: { agent: "allow" } } }, host: desktops.host });
    const { window } = json(await env.call("launch_app", { app_id: "chromium" })) as { window: string };
    const desktop = desktops.started[0]!;
    const acted = () => desktop.actions.filter((action) => !action.startsWith("launch"));
    return { ...env, window, desktop, acted };
  }
  // Another program's window: a terminal the app opened on Return (terminals are off by default).
  const terminal = () => client({ class: "foot", initialClass: "foot", title: "~", pid: 2 ** 22 + 8 });

  it("splits text into lines and short chunks", () => {
    expect(textChunks("ab\ncd\n")).toEqual(["ab\n", "cd\n"]);
    expect(textChunks("x".repeat(130)).map((chunk) => chunk.length)).toEqual([64, 64, 2]);
    expect(textChunks("😀😀😀", 2)).toEqual(["😀😀", "😀"]);
    expect(textChunks("")).toEqual([]);
  });

  it("holds the focus, and stops once another app's window has it", async () => {
    const { call, window, desktop, acted } = await launched();
    const other = terminal();
    desktop.windows.push(other);
    desktop.afterKeys = (keys) => {
      if (keys === "host\n") desktop.active = other.address;
    };
    const typed = await call("type_text", { window, text: `host\n${"x".repeat(100)}` });
    expect(resultError(typed)).toBe("FAILED");
    expect(text(typed)).toMatch(/focus moved to a1:2 \(Foot\) while you typed into a1:1, so Klein stopped: typed 5 of 105 characters/);
    expect(acted()).toEqual(["hold", "focus", "type host\n", "release"]);
  });

  it("goes on in a window of the same app (its own dialog)", async () => {
    const { call, window, desktop, acted } = await launched();
    const dialog = client({ class: "chromium", initialClass: "chromium", title: "Save as", pid: 2 ** 22 + 9 });
    desktop.windows.push(dialog);
    desktop.afterKeys = (keys) => {
      if (keys === "a\n") desktop.active = dialog.address;
    };
    expect(json(await call("type_text", { window, text: "a\nb" }))).toEqual({ ok: true, typed: 3 });
    expect(acted()).toEqual(["hold", "focus", "type a\n", "type b", "release"]);
  });

  it("checks the focus between chords", async () => {
    const { call, window, desktop, acted } = await launched();
    const other = terminal();
    desktop.windows.push(other);
    desktop.afterKeys = (keys) => {
      if (keys === "Return") desktop.active = other.address;
    };
    const pressed = await call("press_key", { window, keys: "Return ctrl+v Return" });
    expect(resultError(pressed)).toBe("FAILED");
    expect(text(pressed)).toMatch(/pressed 1 of 3 keys/);
    expect(acted()).toEqual(["hold", "focus", "keys Return", "release"]);
  });

  it("types nothing when the window does not take the focus", async () => {
    const { call, window, desktop, acted } = await launched();
    desktop.focusStuck = true;
    const typed = await call("type_text", { window, text: "secret" });
    expect(resultError(typed)).toBe("FAILED");
    expect(text(typed)).toMatch(/a1:1 did not take the keyboard focus/);
    expect(acted()).toEqual(["hold", "focus", "release"]);
  });

  describe("alongside parallel calls of the chat", () => {
    async function twoWindows() {
      const env = await launched();
      const { desktop } = env;
      // A second window of the same app, allowed already: the focus there would not stop the typing.
      const other = client({ class: "chromium", initialClass: "chromium", at: [800, 0], size: [480, 800], pid: 2 ** 22 + 9 });
      desktop.windows.push(other);
      // A click focuses the window it lands on (follow_mouse), as klein-input's does.
      desktop.onClick = (at) => {
        desktop.active = desktop.windows.find((window) => at.x >= window.at[0] && at.x < window.at[0] + window.size[0])?.address;
      };
      const keys = gate<void>(undefined);
      desktop.keysGate = keys;
      return { ...env, other, keys };
    }

    it("click and move the focus only once the typing is done", async () => {
      const { call, window, desktop, acted, keys } = await twoWindows();
      const typing = call("type_text", { window, text: "one\ntwo" });
      await expect.poll(() => keys.entered).toBe(1);
      const clicking = call("click", { window: "a1:2", x: 10, y: 10 });
      const focusing = call("focus_window", { window: "a1:2" });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(acted()).toEqual(["hold", "focus"]);
      keys.open();
      expect(json(await typing)).toEqual({ ok: true, typed: 7 });
      expect(resultError(await clicking)).toBeUndefined();
      expect(resultError(await focusing)).toBeUndefined();
      expect(acted().slice(0, 5)).toEqual(["hold", "focus", "type one\n", "type two", "release"]);
      expect(acted().slice(5)).toEqual(expect.arrayContaining(["pointer", "click"]));
      expect(desktop.active).toBe(desktop.windows[1]!.address);
    });

    it("type only once a click is done, into the window they focus again", async () => {
      const { call, window, desktop, acted, keys } = await twoWindows();
      keys.open();
      const pointer = gate<void>(undefined);
      const pointerOf = desktop.pointer.bind(desktop);
      desktop.pointer = async () => {
        await pointer.wait();
        return pointerOf();
      };
      const clicking = call("click", { window: "a1:2", x: 10, y: 10 });
      await expect.poll(() => pointer.entered).toBe(1);
      const typing = call("type_text", { window, text: "abc" });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(acted()).toEqual([]);
      pointer.open();
      expect(resultError(await clicking)).toBeUndefined();
      expect(json(await typing)).toEqual({ ok: true, typed: 3 });
      expect(acted()).toEqual(["pointer", "click", "hold", "focus", "type abc", "release"]);
      expect(desktop.active).toBe(desktop.windows[0]!.address);
    });

    it("refuse a click whose window moved while it waited", async () => {
      const { call, window, desktop, acted, other, keys } = await twoWindows();
      const typing = call("type_text", { window, text: "abc" });
      await expect.poll(() => keys.entered).toBe(1);
      const clicking = call("click", { window: "a1:2", x: 10, y: 10 });
      await new Promise((resolve) => setTimeout(resolve, 50));
      desktop.windows[1] = { ...other, at: [640, 0], size: [640, 800] };
      keys.open();
      expect(json(await typing)).toEqual({ ok: true, typed: 3 });
      const refused = await clicking;
      expect(resultError(refused)).toBe("FAILED");
      expect(text(refused)).toMatch(/a1:2 moved or changed size before Klein could act/);
      expect(acted()).toEqual(["hold", "focus", "type abc", "release"]);
    });

    it("end a stopped call that waits for its turn without acting", async () => {
      const { service, call, window, acted, keys } = await twoWindows();
      const typing = call("type_text", { window, text: "abc" });
      await expect.poll(() => keys.entered).toBe(1);
      const clicking = call("click", { window: "a1:2", x: 10, y: 10 });
      await new Promise((resolve) => setTimeout(resolve, 50));
      await service.stop("chat-1");
      keys.open();
      expect(resultError(await clicking)).toBe("STOPPED_BY_USER");
      await typing;
      expect(acted()).not.toContain("click");
      service.resume("chat-1");
      // Nothing is left holding the input.
      expect(resultError(await call("click", { window: "a1:2", x: 10, y: 10 }))).toBeUndefined();
    });
  });
});

describe("a window larger than a screenshot", () => {
  async function launched(size: "1920x1080" | "1440x900", window: Partial<HyprClient>) {
    const desktops = fakeDesktops();
    desktops.fakeOpens = () => client({ class: "chromium", initialClass: "chromium", ...window });
    const env = await setup({ settings: { desktopSize: size, apps: { chromium: { agent: "allow" } } }, host: desktops.host });
    const launch = json(await env.call("launch_app", { app_id: "chromium" })) as { window: string; size: [number, number] };
    const desktop = desktops.started[0]!;
    const clicks: Array<{ x: number; y: number }> = [];
    desktop.onClick = (at) => clicks.push(at);
    return { ...env, launch, desktop, clicks };
  }

  it("is scaled to fit 1280x800, and the agent's coordinates scaled back", async () => {
    const { call, launch, desktop, clicks } = await launched("1920x1080", { at: [0, 0], size: [1920, 1080] });
    expect(launch.size).toEqual([1280, 720]);
    const state = await call("get_window_state", { window: launch.window });
    expect(json(state)).toMatchObject({ size: [1280, 720] });
    expect(desktop.screenshots).toEqual([
      expect.objectContaining({ region: { x: 0, y: 0, width: 1920, height: 1080 }, scale: 1280 / 1920 }),
    ]);
    expect(resultError(await call("click", { window: launch.window, x: 1279, y: 719 }))).toBeUndefined();
    expect(resultError(await call("click", { window: launch.window, x: 640, y: 360 }))).toBeUndefined();
    expect(clicks).toEqual([
      { x: 1919, y: 1079 },
      { x: 960, y: 540 },
    ]);
    expect(resultError(await call("click", { window: launch.window, x: 1280, y: 10 }))).toBe("INVALID_ARGUMENT");
  });

  it("is as large as grim's picture, which drops a part pixel", async () => {
    // 1366x768 at 1280/1366 is 1280x719.65: grim's JPEG is 1280x719.
    const { call, launch, clicks } = await launched("1440x900", { at: [10, 20], size: [1366, 768] });
    expect(launch.size).toEqual([1280, 719]);
    expect(json(await call("get_window_state", { window: launch.window, include_screenshot: false }))).toMatchObject({ size: [1280, 719] });
    expect(resultError(await call("click", { window: launch.window, x: 1279, y: 718 }))).toBeUndefined();
    expect(clicks).toEqual([{ x: 10 + 1365, y: 20 + 766 }]);
    const outside = await call("click", { window: launch.window, x: 10, y: 719 });
    expect(resultError(outside)).toBe("INVALID_ARGUMENT");
    expect(text(outside)).toMatch(/screenshot is 1280x719/);
  });
});

it("refuses a URL that an app's entry would put into a script", async () => {
  const shell = app("launcher", "Launcher", ["sh", "-c", "someapp %u"]);
  const { call, prompts } = await setup({ settings: { apps: { launcher: { agent: "allow" } } }, apps: async () => [...APPS, shell] });
  const result = await call("launch_app", { app_id: "launcher", url: "https://x/$(touch /tmp/pwned)" });
  expect(resultError(result)).toBe("INVALID_ARGUMENT");
  expect(text(result)).toMatch(/inside the argument/);
  expect(prompts).toEqual([]);
});

describe("the Computer pane", () => {
  async function launched(settings: Partial<ComputerSettings> = {}) {
    const desktops = fakeDesktops();
    desktops.fakeOpens = () => client({ class: "chromium", initialClass: "chromium", at: [10, 20], size: [640, 400] });
    const harness = await setup({ settings: { apps: { chromium: { agent: "allow" } }, ...settings }, host: desktops.host });
    const { window } = json(await harness.call("launch_app", { app_id: "chromium" })) as { window: string };
    const options = desktops.start.mock.calls[0]![0];
    return { ...harness, window, desktop: desktops.started[0]!, busy: options.busy!, options };
  }

  it("lets a desktop draw behind a special workspace only with the user's say-so, and only while its frames are wanted", async () => {
    const { call, desktop, service, setSettings, nextPrompt, options } = await launched();
    const allowed = options.drawWhileSpecialOpen!;
    const wanted = options.wantsFrames!;
    // Off until the user turns it on.
    expect(allowed()).toBe(false);
    service.setLiveChat("chat-1");
    expect(desktop.placed).toBe(0);
    service.setLiveChat(undefined);
    setSettings({ drawWhileSpecialOpen: true });
    service.settingsChanged();
    expect(allowed()).toBe(true);
    // Idle: nobody needs its frames, so it stays home.
    expect(wanted()).toBe(false);
    // The live pane opens on it: wanted, and it moves where it draws at once.
    service.setLiveChat("chat-1");
    expect(wanted()).toBe(true);
    expect(desktop.placed).toBe(1);
    service.setLiveChat("chat-1");
    expect(desktop.placed).toBe(1);
    service.setLiveChat(undefined);
    expect(wanted()).toBe(false);
    // A call waiting on a card: wanted until it is answered.
    const confirm = call("confirm_action", { allowed_by: "", summary: "Delete the draft", category: "delete" });
    const card = await nextPrompt();
    expect(wanted()).toBe(true);
    expect(desktop.placed).toBe(2);
    card.answer("deny");
    await confirm;
    expect(wanted()).toBe(false);
    // Turned off: told at once, so a desktop waiting on its regular workspace goes home.
    setSettings({ drawWhileSpecialOpen: false });
    service.settingsChanged();
    expect(desktop.placed).toBe(3);
  });

  it("reports every call as a sentence, with where it acted and on what", async () => {
    const { call, window, logged } = await launched();
    await call("click", { window, x: 100, y: 50 });
    await call("type_text", { window, text: "hello" });
    await call("launch_app", { app_id: "org.keepassxc.KeePassXC" });
    expect(logged.map((action) => action.text)).toEqual(["Opened Chromium", "Clicked in Chromium", 'Typed text in Chromium', "Tried to open KeePassXC · blocked"]);
    expect(logged[0]).toMatchObject({ chatId: "chat-1", tool: "launch_app", ok: true, rect: { x: 10, y: 20, width: 640, height: 400 } });
    // Window coordinates on the desktop: the window sits at 10,20.
    expect(logged[1]).toMatchObject({ ok: true, point: { x: 110, y: 70 }, rect: { x: 10, y: 20, width: 640, height: 400 } });
    expect(logged[3]).toMatchObject({ ok: false, refused: true, error: "APP_BLOCKED" });
    expect(logged.every((action) => typeof action.ms === "number" && action.at > 0)).toBe(true);
  });

  it("marks a card the user said no to as refused", async () => {
    const { call, logged, nextPrompt } = await setup();
    const confirm = call("confirm_action", { allowed_by: "", summary: "Delete the draft", category: "delete" });
    (await nextPrompt()).answer("deny");
    await confirm;
    expect(logged.at(-1)).toMatchObject({ ok: true, refused: true, text: 'Asked for approval · denied' });
  });

  it("holds the next call while paused, without cancelling or failing it", async () => {
    const { service, call, window, desktop } = await launched();
    service.pause("chat-1");
    expect(service.state().chats[0]).toMatchObject({ paused: true, stopped: false });
    let done = false;
    const held = call("press_key", { window, keys: "Return" }).then((result) => ((done = true), result));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(done).toBe(false);
    expect(desktop.actions).not.toContain("keys Return");
    service.resume("chat-1");
    expect(resultError(await held)).toBeUndefined();
    expect(desktop.actions).toContain("keys Return");
    expect(service.state().chats[0]).toMatchObject({ paused: false });
  });

  it("keeps a chat's Pause through Stop All and its Resume", async () => {
    const { service, call, window, desktop } = await launched();
    service.pause("chat-1");
    await service.stop();
    service.resume();
    let done = false;
    const held = call("press_key", { window, keys: "Return" }).then((result) => ((done = true), result));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(done).toBe(false);
    expect(service.state()).toMatchObject({ paused: false, chats: [expect.objectContaining({ paused: true })] });
    service.resume("chat-1");
    expect(resultError(await held)).toBeUndefined();
    expect(desktop.actions).toContain("keys Return");
  });

  it("lets Stop end a call held by Pause", async () => {
    const { service, call, window } = await launched();
    service.pause("chat-1");
    const held = call("press_key", { window, keys: "Return" });
    await service.stop("chat-1");
    expect(resultError(await held)).toBe("STOPPED_BY_USER");
  });

  describe("Take over", () => {
    it("ends the agent's acting calls, makes the next ones wait, and has them look again after Hand back", async () => {
      const { service, call, window, desktop, busy } = await launched();
      const waiting = call("wait", { ms: 10_000 });
      await expect.poll(() => service.state().chats[0]?.busy).toBe(true);
      await service.takeOver("chat-1");
      expect(text(await waiting)).toMatch(/^USER_HAS_CONTROL: the user took over/);
      expect(service.state().chats[0]).toMatchObject({ control: "user" });
      // The desktop is in use while the user has it: it does not go idle.
      expect(busy()).toBe(true);

      let acted = false;
      const typing = call("type_text", { window, text: "agent" }).then((result) => ((acted = true), result));
      const looking = call("list_windows", {});
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(acted).toBe(false);
      expect(desktop.actions).not.toContain("type agent");

      service.handBack("chat-1");
      expect(text(await typing)).toMatch(/^USER_HAS_CONTROL: .*handed it back.*get_window_state/);
      expect(desktop.actions).not.toContain("type agent");
      // Looking is fine once it is back.
      expect(resultError(await looking)).toBeUndefined();
      expect(resultError(await call("type_text", { window, text: "agent" }))).toBeUndefined();
      expect(service.state().chats[0]).toMatchObject({ control: "agent" });
      expect(busy()).toBe(false);
    });

    it("keeps a handoff the agent waits on, so the user can do the step and hand back", async () => {
      const { service, call, nextPrompt } = await launched();
      const handoff = call("request_handoff", { reason: "Log in" });
      const asked = await nextPrompt();
      await service.takeOver("chat-1");
      expect(asked.signal.aborted).toBe(false);
      asked.answer("done");
      expect(json(await handoff)).toMatchObject({ handed_back: true });
    });

    it("lets a handoff asked for while the user has control through", async () => {
      const { service, call, nextPrompt } = await launched();
      await service.takeOver("chat-1");
      const handoff = call("request_handoff", { reason: "Log in" });
      (await nextPrompt()).answer("done");
      expect(json(await handoff)).toMatchObject({ handed_back: true });
    });

    it("forwards the user's pointer and keys to the desktop, in order, only while they have control", async () => {
      const { service, desktop } = await launched();
      await expect(service.userInput("chat-1", { type: "move", x: 5, y: 5 })).rejects.toThrow(/Take over/);
      await service.takeOver("chat-1");
      desktop.actions.length = 0;
      await Promise.all([
        service.userInput("chat-1", { type: "move", x: 300.4, y: 9999 }),
        service.userInput("chat-1", { type: "down", button: "left" }),
        service.userInput("chat-1", { type: "up", button: "left" }),
        service.userInput("chat-1", { type: "scroll", dx: 0, dy: 3 }),
        service.userInput("chat-1", { type: "key", key: { key: "é" } }),
        service.userInput("chat-1", { type: "key", key: { key: "l", ctrl: true } }),
        service.userInput("chat-1", { type: "key", key: { key: "Shift", shift: true } }),
      ]);
      expect(desktop.actions.filter((action) => action !== "pointer")).toEqual([
        // Clamped to the 1280x800 desktop.
        "move 300,799",
        "down left",
        "up left",
        "scroll 0,3",
        "type é",
        "keys ctrl+l",
      ]);
      service.handBack("chat-1");
      await expect(service.userInput("chat-1", { type: "key", key: { key: "a" } })).rejects.toThrow(/Take over/);
    });

    it("needs a running desktop", async () => {
      const { service } = await setup();
      await expect(service.takeOver("chat-1")).rejects.toThrow(/not running/);
    });

    it("ends when the desktop does, so the agent's next call does not wait for a Hand back nobody can press", async () => {
      const { service, call, desktop } = await launched();
      await service.takeOver("chat-1");
      const waiting = call("list_windows", {});
      await new Promise((resolve) => setTimeout(resolve, 20));
      await desktop.stop();
      expect(resultError(await waiting)).toBeUndefined();
      expect(resultError(await call("list_windows", {}))).toBeUndefined();
      expect(service.state().chats[0]?.control ?? "agent").toBe("agent");
    });

    it("ends when Stop closes the desktop", async () => {
      const { service, call } = await launched();
      await service.takeOver("chat-1");
      await service.stop("chat-1", { closeDesktops: true });
      service.resume("chat-1");
      expect(resultError(await call("list_windows", {}))).toBeUndefined();
    });

    it("lets go of the user's input on Hand back before the agent goes on", async () => {
      const { service, call, desktop } = await launched();
      await service.takeOver("chat-1");
      const releasedBefore = desktop.released;
      void service.userInput("chat-1", { type: "down", button: "left" });
      desktop.releaseGate = gate(undefined);
      const handing = service.handBack("chat-1");
      expect(service.state().chats[0]).toMatchObject({ control: "agent" });
      // The user's input after Hand back goes nowhere.
      await expect(service.userInput("chat-1", { type: "up", button: "left" })).rejects.toThrow(/Take over/);
      let looked = false;
      const looking = call("list_windows", {}).then((result) => ((looked = true), result));
      await expect.poll(() => desktop.releaseGate!.entered).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(looked).toBe(false);
      desktop.releaseGate.open();
      await handing;
      // The helper ended, releasing the button still held.
      expect(desktop.released).toBe(releasedBefore + 1);
      expect(resultError(await looking)).toBeUndefined();
    });
  });

  describe("Pop out", () => {
    it("gives the desktop to the user as Take over does, until Send back", async () => {
      const { service, call, window, desktop } = await launched();
      const waiting = call("wait", { ms: 10_000 });
      await expect.poll(() => service.state().chats[0]?.busy).toBe(true);
      expect(await service.popOut("chat-1", 4)).toBe(4);
      expect(text(await waiting)).toMatch(/^USER_HAS_CONTROL/);
      expect(service.state().chats[0]).toMatchObject({ control: "user", desktop: { poppedOut: 4 } });

      let acted = false;
      const typing = call("type_text", { window, text: "agent" }).then((result) => ((acted = true), result));
      let looked = false;
      const looking = call("get_window_state", { window }).then((result) => ((looked = true), result));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(acted).toBe(false);
      expect(looked).toBe(false);

      await service.sendBack("chat-1");
      expect(desktop.actions).toContain("send back");
      expect(service.state().chats[0]).toMatchObject({ control: "agent" });
      expect(service.state().chats[0]?.desktop?.poppedOut).toBeUndefined();
      expect(text(await typing)).toMatch(/^USER_HAS_CONTROL: .*handed it back/);
      expect(desktop.actions).not.toContain("type agent");
      await looking;
      expect(looked).toBe(true);
    });

    it("is sent back by Hand back", async () => {
      const { service, desktop } = await launched();
      await service.popOut("chat-1", 4);
      await service.handBack("chat-1");
      expect(desktop.actions.at(-1)).toBe("send back");
      expect(service.state().chats[0]).toMatchObject({ control: "agent" });
      expect(service.state().chats[0]?.desktop?.poppedOut).toBeUndefined();
    });

    it("stays the user's when it cannot be sent back", async () => {
      const { service, desktop } = await launched();
      await service.popOut("chat-1", 4);
      desktop.sendBack = async () => {
        throw new Error("no window");
      };
      await expect(service.handBack("chat-1")).rejects.toThrow(/no window/);
      expect(service.state().chats[0]).toMatchObject({ control: "user", desktop: { poppedOut: 4 } });
    });

    it("leaves the agent its desktop when it fails", async () => {
      const { service, desktop } = await launched();
      desktop.popOut = async () => {
        throw new Error("no window");
      };
      await expect(service.popOut("chat-1", 4)).rejects.toThrow(/no window/);
      expect(service.state().chats[0]).toMatchObject({ control: "agent" });
    });
  });

  it("takes live frames no wider than asked, without counting as activity", async () => {
    const { service, desktop } = await launched();
    const frame = await service.liveFrame("chat-1", 640);
    expect(frame).toMatchObject({ width: 1280, height: 800 });
    expect(desktop.actions.at(-1)).toBe("peek 0.5");
    await service.liveFrame("chat-1", 4000);
    expect(desktop.actions.at(-1)).toBe("peek 1");
    expect(await service.liveFrame("chat-2", 640)).toBeUndefined();
    desktop.peekFails = true;
    await expect(service.liveFrame("chat-1", 640)).rejects.toThrow(/grim/);
    expect(await service.stalledBy("chat-1")).toBeUndefined();
    desktop.blockedBy = ["special:scratchpad"];
    expect(await service.stalledBy("chat-1")).toMatch(/special:scratchpad/);
  });

  it("pops out to the chosen workspace, keeps the desktop from idling meanwhile, and sends it back", async () => {
    const { service, desktop, busy } = await launched();
    await expect(service.popOut("chat-1")).rejects.toThrow(/Choose the workspace/);
    expect(await service.popOut("chat-1", 4)).toBe(4);
    expect(desktop.actions.at(-1)).toBe("pop out 4");
    expect(service.state().chats[0]?.desktop).toMatchObject({ poppedOut: 4, width: 1280, height: 800 });
    expect(busy()).toBe(true);
    await service.sendBack("chat-1");
    expect(desktop.actions.at(-1)).toBe("send back");
    expect(service.state().chats[0]?.desktop?.poppedOut).toBeUndefined();
    expect(busy()).toBe(false);
  });

  it("pops out to the watch workspace from Settings", async () => {
    const { service, desktop } = await launched({ watchWorkspace: 7 });
    expect(await service.popOut("chat-1")).toBe(7);
    expect(desktop.actions.at(-1)).toBe("pop out 7");
  });

  it("preserves element IDs and tree diffs across query-filtered get_window_state reads", async () => {
    const { call, window, desktop } = await launched();
    Object.assign(desktop, {
      stateDir: "/tmp/klein-test-a11y",
      isolation: { busAddress: "unix:path=/tmp/bus", a11yAddress: "unix:path=/tmp/a11y", privateRuntimeDir: "/tmp" },
    });
    const fullNodes = [
      { path: [], role: "frame", name: "App", depth: 0, frame: [0, 0, 640, 400] as [number, number, number, number] },
      ...Array.from({ length: 20 }, (_, i) => ({
        path: [i],
        role: "push button",
        name: i === 10 ? "Save" : `Action ${i}`,
        depth: 1,
        actions: ["click"],
        frame: [10, i * 20, 100, 18] as [number, number, number, number],
      })),
    ];
    vi.spyOn(AtspiClient.prototype, "tree").mockImplementation(async (_pid, _title, opts) => ({
      frame: [0, 0, 640, 400],
      title: "App",
      truncated: false,
      nodes: opts?.query ? fullNodes.filter((n) => n.path.length === 0 || n.name.includes(opts.query!)) : fullNodes,
    }));
    vi.spyOn(AtspiClient.prototype, "describe").mockImplementation(async (_pid, _title, path) => {
      const hit = fullNodes.find((n) => n.path.join(".") === path.join("."));
      if (!hit) throw new Error("missing");
      return hit;
    });
    vi.spyOn(AtspiClient.prototype, "action").mockResolvedValue({ action: "click" });
    vi.spyOn(AtspiClient.prototype, "stop").mockResolvedValue();

    const first = await call("get_window_state", { window, include_screenshot: false });
    expect(json(first)).toMatchObject({ rev: 1 });
    const firstTree = (first.content[1] as { text: string }).text;
    expect(firstTree).toContain('e6 push button "Action 5"');
    expect(firstTree).toContain('e11 push button "Save"');

    // A query-filtered read must not wipe IDs of unqueried elements or break the next full diff.
    const queried = await call("get_window_state", { window, query: "Save", include_screenshot: false });
    expect((queried.content[1] as { text: string }).text).toContain('e11 push button "Save"');

    // Clicking an element outside the query filter still succeeds (not STALE_ELEMENT).
    expect(json(await call("click", { window, element: "e6" }))).toMatchObject({ ok: true, via: "accessibility" });

    // Next full read keeps stable IDs and returns a compact no-changes diff instead of dumping all 21 nodes.
    const second = await call("get_window_state", { window, include_screenshot: false });
    expect(json(second)).toMatchObject({ diff: true });
    expect((second.content[1] as { text: string }).text).toBe("(no changes since rev 1)");
  });

  // The stand-in screenshot tool is a shell script, and this code only runs on Linux.
  it.skipIf(process.platform === "win32")("diffs accessibility trees and omits identical screenshots on repeat user-window get_window_state reads", async () => {
    const dir = await mkdtemp(join(tmpdir(), "klein-service-u-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const fakeGrim = join(dir, "grim");
    await writeFile(fakeGrim, "#!/bin/sh\nprintf '\\377\\330FAKEJPEGDATA\\377\\331'\n", { mode: 0o755 });
    const prevPath = process.env["PATH"] ?? "";
    process.env["PATH"] = `${dir}:${prevPath}`;
    cleanups.push(async () => { process.env["PATH"] = prevPath; });

    const win: HyprClient = {
      ...client({ address: "0x5660ee01", class: "org.gnome.Calculator", initialClass: "org.gnome.Calculator", title: "Calculator", pid: 4321, size: [600, 400] }),
      stableId: "abcd1234",
    };
    const userSession: UserSession = {
      socket: "wayland-user",
      hypr: {
        clients: async () => [win],
        activeWindow: async () => undefined,
        shownWorkspaces: async () => ({ active: ["1"], special: [] }),
      } as unknown as Hypr,
      a11y: async () => ({ busAddress: "unix:path=/tmp/u-bus", a11yAddress: "unix:path=/tmp/u-a11y", runtimeDir: dir }),
    };
    let label = "Result 42";
    const makeNodes = () => [
      { path: [], role: "frame", name: "Calculator", depth: 0, frame: [0, 0, 600, 400] as [number, number, number, number] },
      ...Array.from({ length: 15 }, (_, i) => ({
        path: [i],
        role: "push button",
        name: i === 2 ? label : `Digit ${i}`,
        depth: 1,
        actions: ["click"],
        frame: [10, i * 22, 80, 20] as [number, number, number, number],
      })),
    ];
    vi.spyOn(AtspiClient.prototype, "tree").mockImplementation(async () => ({
      frame: [0, 0, 600, 400],
      title: "Calculator",
      truncated: false,
      nodes: makeNodes(),
    }));
    vi.spyOn(AtspiClient.prototype, "stop").mockResolvedValue();

    const apps = { "org.gnome.Calculator": { user: "allow" as const } };
    const { call } = await setup({ settings: { apps }, userSession: async () => userSession });

    const first = await call("get_window_state", { window: "u:0x5660ee01" });
    expect(first.content.some((p) => p.type === "image")).toBe(true);
    const fullText = (first.content[1] as { text: string }).text;
    expect(fullText).toContain('e3 push button "Result 42"');

    // Unchanged repeat read: compact no-changes tree + duplicate screenshot omitted.
    const unchanged = await call("get_window_state", { window: "u:0x5660ee01" });
    expect(unchanged.content.some((p) => p.type === "image")).toBe(false);
    expect(json(unchanged)).toMatchObject({ diff: true, screenshot_unchanged: true, screenshot_since_rev: 1 });
    expect((unchanged.content[1] as { text: string }).text).toBe("(no changes since rev 1)");

    // One node changes: preserves stable e3 ID and returns compact diff.
    label = "Result 99";
    const changed = await call("get_window_state", { window: "u:0x5660ee01" });
    expect(json(changed)).toMatchObject({ diff: true, screenshot_unchanged: true });
    const diffText = (changed.content[1] as { text: string }).text;
    expect(diffText).toContain('~  e3 push button "Result 99"');
    expect(diffText.length).toBeLessThan(fullText.length / 3);

    // diff: false returns full tree and screenshot.
    const full = await call("get_window_state", { window: "u:0x5660ee01", diff: false });
    expect(full.content.some((p) => p.type === "image")).toBe(true);
    expect((full.content[1] as { text: string }).text).toContain('e1 push button "Digit 0"');
  });
});
