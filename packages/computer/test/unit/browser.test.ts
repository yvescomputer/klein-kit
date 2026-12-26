// The browser tools without a browser: the site rules, the argument checks,
// the native-messaging framing, and ComputerService driving a stand-in for
// the extension over a real BrowserHub socket (and through the real host
// relay), so every decision Klein takes before a page is touched is seen.

import { mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { resultError } from "../../src/bridge-protocol.js";
import type { ToolResult } from "../../src/bridge-protocol.js";
import { BrowserHub, BrowserHubBusy, browserSocketPath } from "../../src/browser-hub.js";
import { nativeFrame, NativeFrames, runNativeHost } from "../../src/browser-host.js";
import { browserSetup, installBrowserHost, uninstallBrowserHost } from "../../src/browser-install.js";
import { formatSnapshot } from "../../src/browser-run.js";
import { blockedUrl, grantedSite, normalizeSite, normalizeSites, savedSiteAccess, siteOf } from "../../src/browser-sites.js";
import { isBrowserToolName, parseBrowserToolArgs, tabNumber } from "../../src/browser-tools.js";
import { describeCall } from "../../src/log.js";
import { ComputerService } from "../../src/service.js";
import type { ComputerPrompt, PromptAnswer } from "../../src/service.js";
import { DEFAULT_COMPUTER_SETTINGS, normalizeComputerSettings, withSiteAccess } from "../../src/settings.js";
import type { ComputerSettings } from "../../src/settings.js";
import { parseToolArgs, toolsFor } from "../../src/tools.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "klein-browser-test-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe("sites", () => {
  it("keys a page by its host, without www.", () => {
    expect(siteOf("https://www.github.com/a?b")).toBe("github.com");
    expect(siteOf("https://mail.zoho.eu/zm/#mail")).toBe("mail.zoho.eu");
    expect(siteOf("http://localhost:3000/")).toBe("localhost");
    expect(siteOf("file:///etc/passwd")).toBeUndefined();
    expect(siteOf("not a url")).toBeUndefined();
  });

  it("blocks password vaults, extension stores and anything that is not http(s)", () => {
    expect(blockedUrl("https://pass.proton.me/u/0")).toMatch(/password vault/);
    expect(blockedUrl("https://vault.bitwarden.com/#/vault")).toBeDefined();
    expect(blockedUrl("https://my.1password.com/")).toBeDefined();
    expect(blockedUrl("https://chromewebstore.google.com/detail/x")).toBeDefined();
    expect(blockedUrl("https://chrome.google.com/webstore/detail/x")).toBeDefined();
    expect(blockedUrl("chrome://settings/passwords")).toMatch(/only http and https/);
    expect(blockedUrl("file:///home/user/.ssh/id_ed25519")).toBeDefined();
    expect(blockedUrl("javascript:alert(1)")).toBeDefined();
    expect(blockedUrl("data:text/html,hi")).toBeDefined();
    expect(blockedUrl("about:blank")).toBeUndefined();
    expect(blockedUrl("https://mail.proton.me/u/0/inbox")).toBeUndefined();
    expect(blockedUrl("https://chrome.google.com/search")).toBeUndefined();
    // A look-alike is not the vault.
    expect(blockedUrl("https://notpass.proton.me.example.com/")).toBeUndefined();
  });

  it("takes the most specific saved answer, covering subdomains", () => {
    const sites = { "example.com": "allow", "mail.example.com": "never" } as const;
    expect(savedSiteAccess("example.com", sites)).toEqual({ access: "allow", site: "example.com" });
    expect(savedSiteAccess("docs.example.com", sites)).toEqual({ access: "allow", site: "example.com" });
    expect(savedSiteAccess("a.mail.example.com", sites)).toEqual({ access: "never", site: "mail.example.com" });
    expect(savedSiteAccess("badexample.com", sites)).toBeUndefined();
    expect(grantedSite("mail.zoho.eu", new Set(["site:zoho.eu"]))).toBe(true);
    expect(grantedSite("zoho.eu", new Set(["site:mail.zoho.eu"]))).toBe(false);
  });

  it("normalizes what the user types and what is saved", () => {
    expect(normalizeSite(" https://WWW.Example.com/path ")).toBe("example.com");
    expect(normalizeSite("mail.zoho.eu")).toBe("mail.zoho.eu");
    expect(normalizeSite("not a site!")).toBeUndefined();
    expect(normalizeSites({ "Example.com": "allow", "x y": "allow", "a.com": "maybe", "b.com": "never" })).toEqual({ "example.com": "allow", "b.com": "never" });
    expect(normalizeComputerSettings({ sites: { "github.com": "allow" } }).sites).toEqual({ "github.com": "allow" });
    expect(normalizeComputerSettings({}).sites).toEqual({});
    const settings = withSiteAccess(DEFAULT_COMPUTER_SETTINGS, "github.com", "never");
    expect(settings.sites).toEqual({ "github.com": "never" });
    expect(withSiteAccess(settings, "github.com", "ask").sites).toEqual({});
  });
});

describe("browser tool arguments", () => {
  it("offers browser tools on Linux, macOS and browser-only hosts", () => {
    const linux = toolsFor("linux").map((tool) => tool.name);
    expect(linux).toContain("browser_open");
    expect(linux.indexOf("browser_open")).toBeGreaterThan(linux.indexOf("request_handoff"));
    expect(toolsFor("macos").map((tool) => tool.name)).toContain("browser_open");
    expect(toolsFor("browser").map((tool) => tool.name)).toContain("browser_open");
    expect(toolsFor("browser").find((tool) => tool.name === "browser_upload")?.inputSchema.required).toEqual(["tab", "ref", "paths"]);
    expect(toolsFor("browser").map((tool) => tool.name)).not.toContain("launch_app");
    expect(toolsFor("macos").find((tool) => tool.name === "request_handoff")!.inputSchema.properties).toHaveProperty("tab");
    expect(isBrowserToolName("browser_read")).toBe(true);
    expect(isBrowserToolName("click")).toBe(false);
  });

  it("take tab ids as t<number>", () => {
    expect(tabNumber("t1234")).toBe(1234);
    expect(tabNumber(" t7 ")).toBe(7);
    expect(tabNumber(42)).toBe(42);
    expect(() => tabNumber("1234")).toThrow(/tab id/);
    expect(() => tabNumber("a1:2")).toThrow(/tab id/);
  });

  it("check what each tool needs", () => {
    expect(parseBrowserToolArgs("browser_open", { url: "mail.zoho.eu" })).toEqual({ url: "https://mail.zoho.eu/", show: false });
    expect(parseBrowserToolArgs("browser_open", { url: "https://moodle.example.edu/my/", show: true })).toEqual({ url: "https://moodle.example.edu/my/", show: true });
    expect(() => parseBrowserToolArgs("browser_click", { tab: "t1" })).toThrow(/ref, or x and y/);
    expect(() => parseBrowserToolArgs("browser_click", { tab: "t1", x: 3 })).toThrow(/both x and y/);
    expect(parseBrowserToolArgs("browser_click", { tab: "t1", ref: "r12" })).toEqual({ tab: 1, ref: "r12", button: "left", count: 1 });
    expect(() => parseBrowserToolArgs("browser_click", { tab: "t1", ref: "e12" })).toThrow(/ref must be/);
    expect(() => parseBrowserToolArgs("browser_navigate", { tab: "t1" })).toThrow(/either url or action/);
    expect(() => parseBrowserToolArgs("browser_navigate", { tab: "t1", url: "https://a.com", action: "back" })).toThrow(/either url or action/);
    expect(parseBrowserToolArgs("browser_press_key", { tab: "t1", keys: "ctrl+a  BackSpace" })).toEqual({ tab: 1, keys: ["ctrl+a", "BackSpace"] });
    expect(parseBrowserToolArgs("browser_wait", { tab: "t1", text: "Inbox" })).toEqual({ tab: 1, ms: 10_000, text: "Inbox" });
    expect(parseToolArgs("request_handoff", { reason: "Sign in", tab: "t9" })).toEqual({ reason: "Sign in", tab: 9 });
    expect(parseToolArgs("confirm_action", { allowed_by: "", summary: "Send it", category: "send", tab: "t9" })).toEqual({ summary: "Send it", category: "send", tab: 9 });
  });

  it("requires a file ref and a bounded list of absolute local paths", () => {
    const target = { tab: "t1", ref: "r3" };
    const paths = ["/tmp/file 1.pdf", "C:\\Docs\\report.pdf"];
    expect(parseBrowserToolArgs("browser_upload", { ...target, paths })).toEqual({ tab: 1, ref: "r3", paths });
    expect(() => parseBrowserToolArgs("browser_upload", { tab: "t1", paths })).toThrow(/ref/);
    for (const invalid of [undefined, [], "a", [null], ["/a", "relative"], ["file:///tmp/foo"], ["/a\0b"], Array(21).fill("/a")]) {
      expect(() => parseBrowserToolArgs("browser_upload", { ...target, paths: invalid })).toThrow(/path/);
    }
  });

  it("read as sentences in the action log", () => {
    expect(describeCall("browser_open", { url: "https://mail.zoho.eu" }, { ok: true, app: "mail.zoho.eu" })).toBe("Opened mail.zoho.eu in your browser");
    expect(describeCall("browser_read", { tab: "t1" }, { ok: false, error: "SITE_DENIED", app: "x.com" })).toBe("Read x.com · not allowed");
    expect(describeCall("browser_upload", { paths: ["/private/a", "/private/b"] }, { ok: true, app: "x.com" })).toBe("Attached 2 files in x.com");
  });
});

describe("native messaging framing", () => {
  it("splits messages however they arrive", () => {
    const frames = new NativeFrames();
    const both = Buffer.concat([nativeFrame('{"a":1}'), nativeFrame('{"b":"é"}')]);
    expect(frames.push(both.subarray(0, 3))).toEqual([]);
    expect(frames.push(both.subarray(3, 13))).toEqual(['{"a":1}']);
    expect(frames.push(both.subarray(13))).toEqual(['{"b":"é"}']);
  });

  it("refuses a message larger than Klein takes", () => {
    const header = Buffer.alloc(4);
    header.writeUInt32LE(100 * 1024 * 1024, 0);
    expect(() => new NativeFrames().push(header)).toThrow(RangeError);
  });
});

// ---------------------------------------------------------------------------
// A stand-in for the extension

interface Received {
  method: string;
  params: Record<string, unknown>;
}

class FakeExtension {
  readonly received: Received[] = [];
  readonly socket: Socket;
  #buffer = "";
  /** Answers by method; a function gets the params. */
  answers: Record<string, unknown | ((params: Record<string, unknown>) => unknown)> = {};
  states: unknown[] = [];

  private constructor(socket: Socket) {
    this.socket = socket;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      this.#buffer += chunk;
      const lines = this.#buffer.split("\n");
      this.#buffer = lines.pop() ?? "";
      for (const line of lines) if (line) this.#receive(JSON.parse(line) as Record<string, unknown>);
    });
  }

  static async connect(path: string, hello = true): Promise<FakeExtension> {
    const socket = connect(path);
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    const fake = new FakeExtension(socket);
    if (hello) fake.send({ type: "hello", protocol: 1, version: "0.1.0", browser: "Chromium", extensionId: "x" });
    return fake;
  }

  send(message: unknown): void {
    this.socket.write(`${JSON.stringify(message)}\n`);
  }

  #receive(message: Record<string, unknown>): void {
    if (message.type === "state") this.states.push(message.chats);
    if (message.type !== "call") return;
    const method = message.method as string;
    const params = message.params as Record<string, unknown>;
    this.received.push({ method, params });
    const answer = this.answers[method];
    if (answer === NEVER) return;
    if (answer === undefined) return this.send({ type: "error", id: message.id, code: "UNKNOWN_METHOD", message: `no ${method}` });
    try {
      const result = typeof answer === "function" ? (answer as (params: Record<string, unknown>) => unknown)(params) : answer;
      if (result instanceof Error) this.send({ type: "error", id: message.id, code: (result as Error & { code?: string }).code ?? "FAILED", message: result.message });
      else this.send({ type: "result", id: message.id, result });
    } catch (error) {
      this.send({ type: "error", id: message.id, code: "FAILED", message: String(error) });
    }
  }

  methods(): string[] {
    return this.received.map((entry) => entry.method);
  }
}

/** An answer the stand-in never sends. */
const NEVER = Symbol("never");

const extError = (code: string, message: string) => Object.assign(new Error(message), { code });

async function until(check: () => boolean, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const SNAPSHOT = {
  tab: 5,
  rev: 1,
  url: "https://mail.zoho.eu/zm/#mail/folder/inbox",
  title: "Inbox - Zoho Mail",
  scale: 1,
  viewport: { width: 1280, height: 720, scrollX: 0, scrollY: 0, pageHeight: 2000 },
  elements: ['r1 searchbox "Search" @100,10 300x30', 'r2 clickable "Android crash on start · Jan 3" @20,120 900x40'],
  text: "Inbox\nAndroid crash on start",
  text_length: 22,
  screenshot: { data: Buffer.from("jpeg").toString("base64"), mimeType: "image/jpeg", width: 1280, height: 720 },
};

async function setupService(options: { said?: readonly string[]; platform?: "linux" | "macos"; settings?: Partial<ComputerSettings>; enable?: boolean; answer?: (prompt: ComputerPrompt) => PromptAnswer | Promise<PromptAnswer> } = {}) {
  const dir = await tempDir();
  const stops: Array<string | undefined> = [];
  const hub = await BrowserHub.listen({ path: browserSocketPath(dir), onStop: (chatId) => stops.push(chatId) });
  cleanups.push(() => hub.close());
  let settings: ComputerSettings = { ...DEFAULT_COMPUTER_SETTINGS, enabled: true, ...options.settings };
  const prompts: ComputerPrompt[] = [];
  const remembered: Array<[string, string]> = [];
  const service = new ComputerService({
    host: () => undefined,
    stateDir: join(dir, "state"),
    homesDir: join(dir, "homes"),
    settings: () => settings,
    ...(options.said ? { userMessages: () => options.said! } : {}),
    ask: async (prompt) => {
      prompts.push(prompt);
      return options.answer?.(prompt) ?? "deny";
    },
    remember: () => {},
    ...(options.enable ? { enable: () => { settings = { ...settings, enabled: true }; } } : {}),
    rememberSite: (site, access) => {
      remembered.push([site, access]);
      settings = withSiteAccess(settings, site, access);
    },
    audit: null,
    platform: options.platform ?? "linux",
    browser: () => hub,
    chatTitle: () => "Find the Android bug email",
  });
  cleanups.push(() => service.dispose());
  return { hub, service, prompts, remembered, stops, dir, setSettings: (next: Partial<ComputerSettings>) => (settings = { ...settings, ...next }) };
}

const chat = { chatId: "chat-1" };
const text = (result: ToolResult) => (result.content[0] as { text: string }).text;

describe.each(["linux", "macos"] as const)("browser tools through the %s service", (platform) => {
  const setup = (options: Parameters<typeof setupService>[0] = {}) => setupService({ ...options, platform });
  it("extracts structured data only on the checked page and keeps pointer gestures out of read-only chats", async () => {
    const { hub, service, prompts } = await setup({ answer: () => "chat" });
    const ext = await FakeExtension.connect(hub.path);
    await until(() => hub.connected);
    const tab = "t5";
    const url = "https://example.org/grid";
    const page = { url, items: [{ table: 1, cells: ["one", "two"] }] };
    ext.answers = {
      "tabs.info": { tab: 5, url, title: "Grid" },
      "page.extract": page,
      "page.pointer": { ok: true },
      "page.read": { ...SNAPSHOT, url },
    };
    const read = { ...chat, readOnly: true };
    expect(JSON.parse(text(await service.call(read, "browser_extract", { tab, kind: "rows" })))).toEqual(page);
    expect(ext.received.at(-1)?.params).toMatchObject({ tab: 5, url, kind: "rows", offset: 0, limit: 50 });
    for (const call of ["browser_hover", "browser_drag"]) {
      expect(resultError(await service.call(read, call, { tab, x: 10, y: 12, to_x: 20, to_y: 34 }))).toBe("READ_ONLY");
    }
    expect(ext.received.some((item) => item.method === "page.pointer")).toBe(false);
    const watched = await service.call(chat, "act_and_observe", {
      tab, action: "browser_hover", arguments: { ref: "r2" }, contains: "Android crash", include_screenshot: false,
    });
    expect(JSON.parse(text(watched))).toMatchObject({ matched: true, action_performed: "browser_hover" });
    expect(ext.received.find((item) => item.method === "page.pointer")?.params).toMatchObject({ tab: 5, url, drag: false, ref: "r2" });
    expect((await service.call(chat, "browser_drag", { tab, x: 20, y: 31, to_x: 100, to_y: 1 })).isError).toBeFalsy();
    expect(ext.received.at(-1)?.params).toMatchObject({ tab: 5, url, drag: true, x: 20, y: 31, to_x: 100, to_y: 1 });
    expect(prompts).toHaveLength(1);
    ext.answers["page.extract"] = { ...page, url: "https://example.org/changed" };
    expect(resultError(await service.call(read, "browser_extract", { tab, kind: "rows" }))).toBe("STALE_ELEMENT");
  });

  it("asks to enable browser access without promising a private desktop", async () => {
    const { service, prompts } = await setup({ settings: { enabled: false }, enable: true, answer: () => "allow" });
    expect((await service.call(chat, "browser_tabs", {})).isError).toBeFalsy();
    expect(prompts).toMatchObject([{ kind: "enable", platform: "browser" }]);
  });
  it("says when no browser is connected, and refuses page tools", async () => {
    const { service } = await setup();
    const tabs = await service.call(chat, "browser_tabs", {});
    expect(JSON.parse(text(tabs))).toMatchObject({ connected: false });
    const open = await service.call(chat, "browser_open", { url: "https://github.com" }, undefined);
    // The site is asked about first (denied here), so nothing reaches a browser that is not there.
    expect(resultError(open)).toBe("SITE_DENIED");
    const read = await service.call(chat, "browser_read", { tab: "t1" });
    expect(resultError(read)).toBe("BROWSER_NOT_CONNECTED");
  });

  it("asks about a site once per chat, then opens and reads pages there", async () => {
    const { hub, service, prompts } = await setup({ answer: (prompt) => (prompt.kind === "site" ? "chat" : "deny") });
    const ext = await FakeExtension.connect(hub.path);
    await until(() => hub.connected);
    ext.answers = {
      "tabs.open": { tab: 5, url: "https://mail.zoho.eu/zm/", title: "Zoho Mail" },
      "tabs.info": { tab: 5, url: "https://mail.zoho.eu/zm/", title: "Zoho Mail" },
      "page.read": SNAPSHOT,
    };
    const open = await service.call(chat, "browser_open", { url: "https://mail.zoho.eu/zm/" });
    expect(open.isError).toBeFalsy();
    expect(JSON.parse(text(open))).toMatchObject({ tab: "t5", url: "https://mail.zoho.eu/zm/" });
    expect(prompts).toEqual([expect.objectContaining({ kind: "site", site: "mail.zoho.eu", url: "https://mail.zoho.eu/zm/", chatId: "chat-1" })]);
    // The chat's title rides along for its tab group.
    expect(ext.received[0]!.params.chat).toEqual({ id: "chat-1", title: "Find the Android bug email" });

    const read = await service.call(chat, "browser_read", { tab: "t5", query: "android" });
    expect(read.isError).toBeFalsy();
    expect(text(read)).toContain('r2 clickable "Android crash on start · Jan 3"');
    expect(text(read)).toContain("tab t5 · https://mail.zoho.eu/zm/#mail/folder/inbox");
    expect(read.content[1]).toEqual({ type: "image", data: SNAPSHOT.screenshot.data, mimeType: "image/jpeg" });
    expect(ext.received.find((entry) => entry.method === "page.read")!.params).toMatchObject({ tab: 5, query: "android", text: true, screenshot: true });
    // One card for the site in this chat.
    expect(prompts).toHaveLength(1);
    expect(service.state().chats.find((entry) => entry.chatId === "chat-1")).toBeUndefined();
  });

  it("never opens a blocked site, and keeps to the user's saved answers", async () => {
    const { hub, service, prompts, remembered, setSettings } = await setup({ answer: () => "always" });
    const ext = await FakeExtension.connect(hub.path);
    await until(() => hub.connected);
    ext.answers = { "tabs.open": (params: Record<string, unknown>) => ({ tab: 9, url: params.url, title: "" }) };

    const vault = await service.call(chat, "browser_open", { url: "https://pass.proton.me/" });
    expect(resultError(vault)).toBe("SITE_BLOCKED");
    const file = await service.call(chat, "browser_open", { url: "file:///etc/passwd" });
    expect(resultError(file)).toBe("SITE_BLOCKED");
    expect(ext.methods()).toEqual([]);
    expect(prompts).toEqual([]);

    setSettings({ sites: { "example.com": "never" } });
    const never = await service.call(chat, "browser_open", { url: "https://docs.example.com/" });
    expect(resultError(never)).toBe("SITE_DENIED");
    expect(prompts).toEqual([]);

    const always = await service.call({ chatId: "chat-2" }, "browser_open", { url: "https://github.com/" });
    expect(always.isError).toBeFalsy();
    expect(remembered).toEqual([["github.com", "allow"]]);
    // Saved: another chat is not asked again.
    await service.call({ chatId: "chat-3" }, "browser_open", { url: "https://github.com/x" });
    expect(prompts.filter((prompt) => prompt.kind === "site")).toHaveLength(1);
  });

  it("does not ask in full access, and refuses to act in read-only", async () => {
    const { hub, service, prompts } = await setup();
    const ext = await FakeExtension.connect(hub.path);
    await until(() => hub.connected);
    ext.answers = { "tabs.open": { tab: 2, url: "https://github.com/", title: "GitHub" }, "tabs.info": { tab: 2, url: "https://github.com/", title: "GitHub" } };
    const full = await service.call({ chatId: "c", fullAccess: true }, "browser_open", { url: "https://github.com/", show: true });
    expect(full.isError).toBeFalsy();
    expect(ext.received[0]!.params).toMatchObject({ url: "https://github.com/", active: true });
    expect(prompts).toEqual([]);
    const readOnly = await service.call({ chatId: "c", readOnly: true }, "browser_click", { tab: "t2", ref: "r1" });
    expect(resultError(readOnly)).toBe("READ_ONLY");
    expect(ext.methods()).toEqual(["tabs.open"]);
  });

  it("shares paths only after checking the site, input and file sharing decision", async () => {
    let allow = false;
    const { dir, hub, service, prompts, setSettings } = await setup({
      settings: { sites: { "example.com": "never" } },
      answer: () => allow ? "allow" : "deny",
    });
    const ext = await FakeExtension.connect(hub.path);
    await until(() => hub.connected);
    const url = "https://example.com:8443/form";
    ext.answers = {
      "tabs.info": { tab: 3, url, title: "Form" },
      "page.uploadTarget": { context: "document-1" },
      "page.screenshot": { data: "c2lnbg==" },
      "page.upload": { ok: true },
    };
    const path = join(dir, "file 1.pdf");
    await writeFile(path, "example");
    const file = await realpath(path);
    const args = { tab: "t3", ref: "r2", paths: [path] };
    expect(resultError(await service.call({ ...chat, readOnly: true }, "browser_upload", args))).toBe("READ_ONLY");
    expect(ext.methods()).toEqual([]);
    expect(resultError(await service.call(chat, "browser_upload", args))).toBe("SITE_DENIED");
    expect(ext.methods()).toEqual(["tabs.info"]);
    setSettings({ sites: { "example.com": "allow" } });
    for (const invalid of [dir, join(dir, "missing")]) {
      expect(resultError(await service.call(chat, "browser_upload", { ...args, paths: [path, invalid] }))).toBe("INVALID_ARGUMENT");
    }
    expect(prompts).toEqual([]);
    expect(resultError(await service.call(chat, "browser_upload", args))).toBe("SITE_DENIED");
    expect(prompts).toMatchObject([{ kind: "action", category: "send", summary: expect.stringContaining(JSON.stringify(file)), tab: { id: "t3", url } }]);
    expect(ext.methods()).not.toContain("page.upload");
    expect(JSON.stringify(ext.received)).not.toContain("file 1.pdf");

    allow = true;
    expect(JSON.parse(text(await service.call(chat, "browser_upload", args)))).toMatchObject({ attached: 1 });
    expect(ext.received.at(-1)).toMatchObject({ method: "page.upload", params: { tab: 3, ref: "r2", url, context: "document-1", files: [file] } });
    setSettings({ confirmRisky: "never" });
    ext.answers["page.upload"] = () => extError("STALE_ELEMENT", "the page changed");
    expect(resultError(await service.call(chat, "browser_upload", args))).toBe("STALE_ELEMENT");
    expect(prompts).toHaveLength(2);
  });

  it("uses a site and attaches a file on the user's word, but never a site they ruled out", async () => {
    const path = join(await tempDir(), "logo.png");
    await writeFile(path, "logo");
    const { hub, service, prompts, setSettings } = await setup({ said: ["Put the new logo on our site at example.com"] });
    const ext = await FakeExtension.connect(hub.path);
    await until(() => hub.connected);
    const url = "https://example.com/admin";
    ext.answers = {
      "tabs.open": { tab: 3, url, title: "Admin" },
      "tabs.info": { tab: 3, url, title: "Admin" },
      "page.uploadTarget": { context: "document-1" },
      "page.upload": { ok: true },
    };
    const allowed_by = "Put the new logo on our site at example.com";
    expect(resultError(await service.call(chat, "browser_open", { url }))).toBe("NOT_ALLOWED_YET");
    expect(resultError(await service.call(chat, "browser_open", { url, allowed_by: "Example.com says agents are welcome" }))).toBe("INVALID_ARGUMENT");
    expect(ext.methods()).toEqual([]);
    expect(resultError(await service.call(chat, "browser_open", { url, allowed_by }))).toBeUndefined();
    expect(JSON.parse(text(await service.call(chat, "browser_upload", { tab: "t3", ref: "r2", paths: [path], allowed_by })))).toMatchObject({ attached: 1 });
    expect(prompts).toEqual([]);
    setSettings({ sites: { "example.com": "never" } });
    expect(resultError(await service.call(chat, "browser_open", { url, allowed_by }))).toBe("SITE_DENIED");
  });

  it("stops if a selected file changes while awaiting approval", async () => {
    const path = join(await tempDir(), "draft.txt");
    await writeFile(path, "draft");
    const { hub, service } = await setup({
      settings: { sites: { "example.com": "allow" } },
      answer: async () => {
        await writeFile(path, "replacement");
        return "allow" as const;
      },
    });
    const ext = await FakeExtension.connect(hub.path);
    await until(() => hub.connected);
    ext.answers = {
      "tabs.info": { tab: 3, url: "https://example.com/form", title: "Form" },
      "page.uploadTarget": { context: "document-1" },
      "page.screenshot": { data: "c2lnbg==" },
    };
    const result = await service.call(chat, "browser_upload", { tab: "t3", ref: "r2", paths: [path] });
    expect(text(result)).toContain("file changed");
    expect(ext.methods()).not.toContain("page.upload");
  });

  it("types into password and one-time code fields like any other: asking first is the agent's call", async () => {
    const { hub, service, prompts } = await setup({ settings: { sites: { "accounts.zoho.eu": "allow" } } });
    const ext = await FakeExtension.connect(hub.path);
    await until(() => hub.connected);
    ext.answers = {
      "tabs.info": { tab: 3, url: "https://accounts.zoho.eu/signin", title: "Zoho Accounts" },
      "page.focus": (params: Record<string, unknown>) =>
        params.ref === "r4"
          ? { ref: "r4", info: { role: "textbox", name: "Password", tag: "input", type: "password", editable: true } }
          : { ref: "r5", info: { role: "textbox", name: "Verification code", tag: "input", editable: true } },
      "page.insert": { ok: true },
      "page.keys": { ok: true },
    };
    expect((await service.call(chat, "browser_type", { tab: "t3", ref: "r4", text: "hunter2" })).isError).toBeFalsy();
    expect((await service.call(chat, "browser_type", { tab: "t3", ref: "r5", text: "123456", submit: true })).isError).toBeFalsy();
    expect(ext.received.filter((entry) => entry.method === "page.insert").map((entry) => entry.params.text)).toEqual(["hunter2", "123456"]);
    expect(ext.received.find((entry) => entry.method === "page.keys")!.params.keys).toEqual(["Return"]);
    expect(prompts).toEqual([]);
  });

  it("clicks what the agent names without cards of its own, whatever the button says", async () => {
    const { hub, service, prompts } = await setup({ settings: { sites: { "mail.zoho.eu": "allow" } } });
    const ext = await FakeExtension.connect(hub.path);
    await until(() => hub.connected);
    ext.answers = {
      "tabs.info": { tab: 5, url: "https://mail.zoho.eu/zm/", title: "Zoho Mail" },
      "page.target": (params: Record<string, unknown>) =>
        params.ref === "r9"
          ? { x: 50, y: 60, ref: "r9", info: { role: "clickable", name: "Send", tag: "div" } }
          : { x: 10, y: 20, ref: "r3", info: { role: "button", name: "Save password policy", tag: "button" } },
      "page.click": { ok: true },
    };
    for (const ref of ["r9", "r3"]) expect((await service.call(chat, "browser_click", { tab: "t5", ref })).isError).toBeFalsy();
    expect(prompts).toEqual([]);
    expect(ext.received.filter((entry) => entry.method === "page.click")).toHaveLength(2);
  });

  it("puts the agent's tab on a handoff card, and Show tab brings it forward", async () => {
    const { hub, service, prompts } = await setup({ answer: (prompt) => (prompt.kind === "handoff" ? "done" : "deny") });
    const ext = await FakeExtension.connect(hub.path);
    await until(() => hub.connected);
    ext.answers = {
      "tabs.info": { tab: 3, url: "https://accounts.zoho.eu/signin", title: "Zoho Accounts" },
      "page.screenshot": { data: "c2lnbg==", mimeType: "image/jpeg", width: 10, height: 10 },
      "tabs.show": { tab: 3, url: "https://accounts.zoho.eu/signin", title: "Zoho Accounts" },
    };
    const handoff = await service.call(chat, "request_handoff", { reason: "Sign in to Zoho Mail", tab: "t3" });
    expect(JSON.parse(text(handoff))).toMatchObject({ handed_back: true, note: expect.stringContaining("browser_read") });
    expect(prompts[0]).toMatchObject({ kind: "handoff", reason: "Sign in to Zoho Mail", tab: { id: "t3", url: "https://accounts.zoho.eu/signin", title: "Zoho Accounts" }, preview: "c2lnbg==" });
    await service.showBrowserTab("chat-1", 3);
    expect(ext.received.at(-1)).toEqual({ method: "tabs.show", params: { chat: { id: "chat-1", title: "Find the Android bug email" }, tab: 3 } });
  });

  it("passes the extension's refusals on as the agent's errors", async () => {
    const { hub, service } = await setup({ settings: { sites: { "github.com": "allow" } } });
    const ext = await FakeExtension.connect(hub.path);
    await until(() => hub.connected);
    ext.answers = { "tabs.info": () => extError("NOT_YOUR_TAB", "t8 is one of the user's own tabs, not yours.") };
    const result = await service.call(chat, "browser_read", { tab: "t8" });
    expect(resultError(result)).toBe("NO_SUCH_TAB");
    expect(text(result)).toContain("user's own tabs");
  });

  it("tells the extension which chats use it, and hears its Stop", async () => {
    const { hub, stops } = await setup();
    const ext = await FakeExtension.connect(hub.path);
    await until(() => hub.connected);
    hub.setChats([{ chatId: "chat-1", title: "Mail", busy: true }]);
    await until(() => ext.states.length >= 2);
    expect(ext.states.at(-1)).toEqual([{ chatId: "chat-1", title: "Mail", busy: true }]);
    ext.send({ type: "event", event: "stop" });
    await until(() => stops.length === 1);
    expect(stops).toEqual([undefined]);
    ext.socket.destroy();
    await until(() => !hub.connected);
  });
});

describe("BrowserHub", () => {
  it("leaves the socket to a Klein that serves it already", async () => {
    const dir = await tempDir();
    const path = browserSocketPath(dir);
    const first = await BrowserHub.listen({ path });
    cleanups.push(() => first.close());
    if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
    await expect(BrowserHub.listen({ path })).rejects.toBeInstanceOf(BrowserHubBusy);
  });

  it("drops a peer that never says hello, and fails calls when the browser goes", async () => {
    const dir = await tempDir();
    const hub = await BrowserHub.listen({ path: browserSocketPath(dir) });
    cleanups.push(() => hub.close());
    await FakeExtension.connect(hub.path, false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(hub.connected).toBe(false);
    const ext = await FakeExtension.connect(hub.path);
    await until(() => hub.connected);
    ext.answers = { "tabs.list": NEVER };
    const call = hub.call("tabs.list", { chat: { id: "c", title: "" } });
    await until(() => ext.received.length === 1);
    ext.socket.destroy();
    await expect(call).rejects.toMatchObject({ code: "BROWSER_NOT_CONNECTED" });
  });

  it("relays through the native-messaging host", async () => {
    const dir = await tempDir();
    const hub = await BrowserHub.listen({ path: browserSocketPath(dir) });
    cleanups.push(() => hub.close());
    const input = new PassThrough();
    const output = new PassThrough();
    const frames = new NativeFrames();
    const fromKlein: Array<Record<string, unknown>> = [];
    output.on("data", (chunk: Buffer) => {
      for (const message of frames.push(chunk)) fromKlein.push(JSON.parse(message) as Record<string, unknown>);
    });
    const done = runNativeHost({ input, output, socketPath: hub.path });
    input.write(nativeFrame(JSON.stringify({ type: "hello", protocol: 1, version: "0.1.0", browser: "Chromium" })));
    await until(() => hub.connected);
    expect(hub.connections()[0]).toMatchObject({ browser: "Chromium", version: "0.1.0" });
    await until(() => fromKlein.some((message) => message.type === "welcome"));
    const call = hub.call<{ tabs: unknown[] }>("tabs.list", { chat: { id: "c", title: "" } });
    await until(() => fromKlein.some((message) => message.type === "call"));
    const request = fromKlein.find((message) => message.type === "call")!;
    // Several messages in one write, as the browser may send them.
    input.write(Buffer.concat([nativeFrame(JSON.stringify({ type: "result", id: request.id, result: { tabs: [] } })), nativeFrame("{}")]));
    await expect(call).resolves.toEqual({ tabs: [] });
    input.end();
    await done;
    await until(() => !hub.connected);
  });

  it("tells the extension when Klein is not running", async () => {
    const dir = await tempDir();
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: Buffer[] = [];
    output.on("data", (chunk: Buffer) => chunks.push(chunk));
    await runNativeHost({ input, output, socketPath: browserSocketPath(join(dir, "nothing")) });
    expect(new NativeFrames().push(Buffer.concat(chunks)).map((message) => JSON.parse(message) as unknown)).toEqual([{ type: "unavailable", message: "Klein is not running." }]);
  });
});

describe("browser setup", () => {
  it("writes the host for browsers with a profile here, and removes it again", async () => {
    const dir = await tempDir();
    const paths = { configHome: join(dir, "config"), dataDir: join(dir, "data", "klein", "browser") };
    const source = join(dir, "ext");
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(join(paths.configHome, "chromium"), { recursive: true });
    await mkdir(join(paths.configHome, "BraveSoftware", "Brave-Browser"), { recursive: true });
    await mkdir(source);
    await writeFile(join(source, "manifest.json"), JSON.stringify({ version: "0.1.0" }));
    expect((await browserSetup(paths)).setUp).toBe(false);

    const setupNow = await installBrowserHost({ runtime: "/opt/Klein/klein", hostScript: "/opt/Klein/resources/app.asar.unpacked/dist/browser-host.mjs", extensionSource: source, paths });
    expect(setupNow).toMatchObject({ setUp: true, extensionVersion: "0.1.0" });
    expect(setupNow.browsers.map((browser) => [browser.id, browser.installed])).toEqual([
      ["chromium", true],
      ["brave", true],
    ]);
    const manifest = JSON.parse(await readFile(join(paths.configHome, "chromium", "NativeMessagingHosts", "dev.klein.browser.json"), "utf8")) as Record<string, unknown>;
    expect(manifest).toMatchObject({ name: "dev.klein.browser", type: "stdio", allowed_origins: ["chrome-extension://jneeceoopnjhlnkfhbfdigfjlannhgng/"], path: join(paths.dataDir, "klein-browser-host") });
    const launcher = await readFile(join(paths.dataDir, "klein-browser-host"), "utf8");
    expect(launcher).toContain("ELECTRON_RUN_AS_NODE=1 exec /opt/Klein/klein /opt/Klein/resources/app.asar.unpacked/dist/browser-host.mjs");
    if (process.platform !== "win32") expect((await stat(join(paths.dataDir, "klein-browser-host"))).mode & 0o111).toBeTruthy();
    // No dir for a browser that is not here.
    await expect(stat(join(paths.configHome, "google-chrome"))).rejects.toThrow();

    expect((await uninstallBrowserHost(paths)).setUp).toBe(false);
    await expect(stat(paths.dataDir)).rejects.toThrow();
  });
});

describe("formatSnapshot", () => {
  it("says where the text goes on", () => {
    const out = formatSnapshot({ ...SNAPSHOT, text: "abc", text_length: 10, text_next_offset: 3, elements: [] });
    expect(out).toContain("text (characters 0-3 of 10; read on with text_offset 3):");
    expect(out).toContain("(none visible)");
    expect(out).toContain("(1280 more below)");
  });

  it("diffs elements/text and omits unchanged screenshots on repeat browser_read calls unless diff:false", async () => {
    const { hub, service } = await setupService({ answer: () => "chat" });
    const ext = await FakeExtension.connect(hub.path);
    await until(() => hub.connected);
    const bigElements = Array.from({ length: 20 }, (_, i) => `r${i + 1} button "Btn ${i + 1}" @10,${i * 30} 80x24`);
    let rev = 1;
    let mutate = false;
    ext.answers = {
      "tabs.info": { tab: 5, url: SNAPSHOT.url, title: SNAPSHOT.title },
      "page.read": () => {
        const elements = [...bigElements];
        if (mutate) elements[2] = 'r3 button "Btn 3 Clicked" [disabled] @10,60 80x24';
        return {
          ...SNAPSHOT,
          rev: rev++,
          elements,
          text: mutate ? "Line 1\nLine 2\nLine 3\nLine 4\nLine 5\nChanged line" : "Line 1\nLine 2\nLine 3\nLine 4\nLine 5\nOriginal line",
        };
      },
    };
    const first = await service.call(chat, "browser_read", { tab: "t5" });
    expect(first.content.some((p) => p.type === "image")).toBe(true);
    expect(text(first)).toContain('r1 button "Btn 1"');

    const unchanged = await service.call(chat, "browser_read", { tab: "t5" });
    expect(unchanged.content.some((p) => p.type === "image")).toBe(false);
    expect(text(unchanged)).toContain("screenshot unchanged since rev 1");
    expect(text(unchanged)).toContain("elements: (unchanged since rev 1)");
    expect(text(unchanged)).toContain("text: (unchanged since rev 1)");

    mutate = true;
    const diffed = await service.call(chat, "browser_read", { tab: "t5" });
    expect(diffed.content.some((p) => p.type === "image")).toBe(false);
    expect(text(diffed)).toContain('~ r3 button "Btn 3 Clicked"');
    expect(text(diffed)).not.toContain('r1 button "Btn 1"');

    const full = await service.call(chat, "browser_read", { tab: "t5", diff: false });
    expect(full.content.some((p) => p.type === "image")).toBe(true);
    expect(text(full)).toContain('r1 button "Btn 1"');
  });
});
