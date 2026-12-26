// Klein Computer's macOS backend: the klein-computer tools on the user's own
// apps, through the helper (client.ts). ComputerService runs everything that
// does not depend on the platform around it (the kill switch, Pause,
// read-only, the app approvals, confirm_action and request_handoff, the audit
// log and the action log); this is what it calls for the rest.
//
// Windows are the user's own: the agent names them "m:<CGWindowID>". Each
// is checked before anything reaches it: the helper's hard blocks first (a
// password manager, Klein itself), then the user's say about its app (asked
// in the chat when nobody has decided yet). The helper refuses blocked apps on
// its own as well, waits for the user to pause before it acts in the app they
// are using, and gives back the focus an action took (helpers before protocol
// 2 suspended that app instead, which Klein still honors).
//
// Two helper processes run: one for the agents' calls (every chat's, one at
// a time), and one for the live view's frames and the cards' previews. A
// helper works on one request at a time, so frames taken through the first
// would hold up the agents' actions; a capture needs none of its state.

import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { ToolError, textResult } from "../bridge-protocol.js";
import type { ComputerErrorCode, ToolResult } from "../bridge-protocol.js";
import type { ComputerSupport } from "../deps.js";
import { checkLaunchArgs, launchUrl } from "../launch-args.js";
import { appClass, CLASS_WARNING } from "../policy.js";
import type { AppIdentity } from "../policy.js";
import { macWindowNumber } from "../tools.js";
import type { MacToolArgs } from "../tools.js";
import { MacHelperError } from "./client.js";
import type { CallOptions } from "./client.js";
import { macBlockText } from "./policy.js";
import { isBlockedMacWindow } from "./protocol.js";
import type { MacApp, MacCommand, MacCommands, MacHello, MacSuspension, MacUserWindow, MacWindow } from "./protocol.js";

/** What the backend needs of a helper (MacHelper; a fake in tests). */
export interface MacHelperLike {
  hello(): Promise<MacHello>;
  call<C extends MacCommand>(command: C, args: MacCommands[C]["args"], options?: CallOptions): Promise<MacCommands[C]["result"]>;
  close(reason?: string, final?: boolean): void;
  readonly suspended: MacSuspension[];
  /** Whether it is working on a request, a stopped one included (its after-check may still suspend the app). */
  readonly busy: boolean;
  /** Set by MacComputer: the helper reported an app it suspended, even in an answer nobody waited for. */
  onSuspend?: (() => void) | undefined;
}

/** "act": the agent's calls; "view": the live view's frames and the cards' previews. */
export type MacHelperRole = "act" | "view";

export interface MacComputerOptions {
  /** Starts a helper; undefined when this build of Klein has none. */
  helper: (role: MacHelperRole) => MacHelperLike | undefined;
  /** The user's say about an app in a chat, without asking (see decideAccess). */
  access: (chatId: string, identity: AppIdentity) => "allow" | "ask" | "deny" | "blocked";
  /** Something the UI shows changed (an app was suspended or resumed). */
  onChange?: () => void;
}

/** What a tool call brings from ComputerService. */
export interface MacCall {
  chatId: string;
  signal: AbortSignal;
  notes: {
    app?: string | undefined;
    appName?: string | undefined;
    window?: string | undefined;
    point?: { x: number; y: number } | undefined;
    rect?: { x: number; y: number; width: number; height: number } | undefined;
    /** For the audit log: what the helper said it did on the way (waited for the user, gave the focus back). */
    note?: string | undefined;
  };
  /** Whether the user lets the agent use the app, asking in the chat when nobody has decided; throws APP_BLOCKED / APP_DENIED. */
  ensureAccess(identity: AppIdentity, card?: { detail?: string; persistable?: boolean }): Promise<void>;
  /** Every step that changes something calls this first (stopped meanwhile, or gone read-only). */
  mayAct(): void;
  setLastAction(text: string): void;
}

/** A window as Klein last saw it in list_windows. */
interface WindowFacts {
  id: number;
  pid: number;
  appId: string | null;
  appName: string | null;
  title: string | null;
  /** Its screenshot's size (the space the agent's coordinates are in). */
  width: number;
  height: number;
  /** A hard block, in words. */
  blocked?: string;
}

interface MacChat {
  /** The windows the agent used in this chat, by id ("m:4127"), for the Computer pane. */
  readonly windows: Map<string, number>;
  /** The window the live view shows: the last one the agent looked at or acted on. */
  current: string | undefined;
  /** Where the agent last clicked, scrolled or dropped in it, in its screenshot's pixels. */
  pointer: { x: number; y: number } | undefined;
  /** Why the live view got no frame, when it did not. */
  stalled: string | undefined;
  /** Per window id, the rev of the last tree this chat read whole or as a diff: what its next diff is from. */
  readonly revs: Map<number, number>;
  /** Per window id, the SHA-256 of the last screenshot sent to this chat, to skip identical frames. */
  readonly screenshotHashes: Map<number, { hash: string; rev?: number }>;
}

/** The window as the pane's state shows it. */
export interface MacDesktopState {
  width: number;
  height: number;
  windows: { window: string; app?: string; title: string }[];
}

const MAX_SHOT = { width: 1280, height: 800 };

/** A window's screenshot size, as the helper computes it (ShotGeometry): its size in points, scaled down to fit 1280x800. */
export function shotSize(width: number, height: number): { width: number; height: number } {
  const w = Math.max(width, 1);
  const h = Math.max(height, 1);
  const scale = Math.min(1, MAX_SHOT.width / w, MAX_SHOT.height / h);
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
}

const windowRef = (id: number) => `m:${id}`;

/** The helper's note for the agent, then Klein's own, as one `note`, or nothing. */
function noted(...parts: (string | undefined)[]): { note?: string } {
  const text = parts.filter((part) => part !== undefined && part !== "").join(" ");
  return text ? { note: text } : {};
}

/** A Mac app as Klein's policy and settings know it: by bundle id, or by process when it has none. */
export function macIdentity(appId: string | null, name: string | null, pid?: number): AppIdentity {
  const id = appId ?? (pid !== undefined ? `pid:${pid}` : "unknown");
  return { id, name: name ?? appId ?? "an app", platform: "macos" };
}

const HELPER_CODES: Partial<Record<MacHelperError["code"], ComputerErrorCode>> = {
  INVALID_ARGUMENT: "INVALID_ARGUMENT",
  NO_SUCH_APP: "NO_SUCH_APP",
  NO_SUCH_WINDOW: "NO_SUCH_WINDOW",
  STALE_ELEMENT: "STALE_ELEMENT",
  APP_BLOCKED: "APP_BLOCKED",
  APP_SUSPENDED: "APP_SUSPENDED",
  BACKGROUND_UNSUPPORTED: "BACKGROUND_UNSUPPORTED",
  HANDOFF_REQUIRED: "HANDOFF_REQUIRED",
  PERMISSION_REQUIRED: "PERMISSION_REQUIRED",
  TIMEOUT: "TIMEOUT",
};

/** A helper failure as the agent gets it. */
function toolError(error: unknown): unknown {
  if (!(error instanceof MacHelperError)) return error;
  const code = HELPER_CODES[error.code] ?? "FAILED";
  if (code === "PERMISSION_REQUIRED") {
    return new ToolError(code, `${error.message}. Tell the user: they can grant it to Klein Computer in Klein's Settings > Computer use.`);
  }
  if (error.code === "UNKNOWN_COMMAND") {
    return new ToolError(code, `${error.message}: this Klein Computer helper is older than Klein. Tell the user to reinstall Klein.`);
  }
  return new ToolError(code, error.message);
}

export class MacComputer {
  readonly #options: MacComputerOptions;
  readonly #chats = new Map<string, MacChat>();
  readonly #windows = new Map<number, WindowFacts>();
  #act: MacHelperLike | undefined;
  #view: MacHelperLike | undefined;
  #disposed = false;
  /** The last hello, for Settings and computer_status. */
  #hello: MacHello | undefined;

  constructor(options: MacComputerOptions) {
    this.#options = options;
  }

  // ---- Klein's side ------------------------------------------------------------------

  /** Whether the helper is there and has its permissions (asks it; starts it if needed). */
  async support(options: { restart?: boolean } = {}): Promise<ComputerSupport> {
    const helper = this.#helper("act");
    if (!helper) {
      return {
        available: false,
        reason: "This build of Klein has no Klein Computer helper (Klein Computer.app). Reinstall Klein, or build it with `node native/build-native.mjs`.",
        dependencies: [],
        macos: { helper: false, accessibility: false, screenRecording: false },
      };
    }
    // Screen Recording granted after the helper started counts only once it starts again (Accessibility it reads live, below).
    // Not while it works on a request, a stopped one included: the next helper would start before that request's after-check says what it suspended.
    if (options.restart && this.#hello && !this.#hello.screen_recording && !helper.busy) {
      helper.close("checking Klein Computer's permissions again");
      this.#view?.close("checking Klein Computer's permissions again");
    }
    let hello: MacHello;
    try {
      hello = await helper.hello();
    } catch (error) {
      return {
        available: false,
        reason: `Klein Computer's helper did not start: ${(error as Error).message}`,
        dependencies: [],
        macos: { helper: true, accessibility: false, screenRecording: false },
      };
    }
    // The hello is from when the helper started: ask again for what was missing then, in case the user granted it since.
    if (!hello.accessibility || !hello.screen_recording) {
      try {
        const live = await helper.call("status", {}, { timeoutMs: 5000 });
        hello = { ...hello, accessibility: live.accessibility, screen_recording: live.screen_recording };
      } catch {
        // The hello's answer stands.
      }
    }
    this.#hello = hello;
    const missing = [!hello.accessibility ? "Accessibility" : undefined, !hello.screen_recording ? "Screen Recording" : undefined].filter(Boolean);
    return {
      available: hello.accessibility,
      ...(missing.length > 0
        ? {
            reason: hello.accessibility
              ? "Klein Computer has no Screen Recording permission, so agents cannot see windows. Grant it below."
              : `Klein Computer needs the ${missing.join(" and ")} permission${missing.length === 1 ? "" : "s"}. Grant ${missing.length === 1 ? "it" : "them"} below.`,
          }
        : {}),
      hostVersion: `macOS ${hello.macos}`,
      dependencies: [],
      macos: { helper: true, accessibility: hello.accessibility, screenRecording: hello.screen_recording, version: hello.version },
    };
  }

  /** Shows macOS's own prompt for a permission (from Settings > Computer use, button only). */
  async requestPermission(permission: "accessibility" | "screen_recording"): Promise<boolean> {
    const helper = this.#helper("act");
    if (!helper) throw new Error("This build of Klein has no Klein Computer helper.");
    return (await helper.call("request_permission", { permission })).granted;
  }

  /** Apps Klein stopped acting on because an action took the user's focus, until the user resumes them. */
  suspended(): MacSuspension[] {
    return this.#act?.suspended ?? [];
  }

  /** suspended(), with the apps' names where Klein has seen their windows, for the UI. */
  suspendedApps(): { pid: number; appId?: string; name?: string; reason: string }[] {
    return this.suspended().map((entry) => {
      const name = [...this.#windows.values()].find((facts) => facts.pid === entry.pid)?.appName ?? undefined;
      return { pid: entry.pid, ...(entry.app_id ? { appId: entry.app_id } : {}), ...(name ? { name } : {}), reason: entry.reason };
    });
  }

  /** Lets Klein act on a suspended app again (`pid`), or on all of them. */
  async resume(pid?: number): Promise<void> {
    const helper = this.#act;
    if (!helper || helper.suspended.length === 0) return;
    await helper.call("resume", pid === undefined ? {} : { pid });
    this.#options.onChange?.();
  }

  /** Apps for Settings > Computer use. */
  async apps(): Promise<MacApp[]> {
    const helper = this.#helper("act");
    if (!helper) return [];
    return (await helper.call("list_apps", {})).apps;
  }

  /** The chat's window for the Computer pane, once the agent has used one. */
  desktop(chatId: string): MacDesktopState | undefined {
    const chat = this.#chats.get(chatId);
    const current = chat?.current !== undefined ? this.#windows.get(macWindowNumber(chat.current)) : undefined;
    if (!chat || !current) return undefined;
    return {
      width: current.width,
      height: current.height,
      windows: [...chat.windows].map(([window, id]) => {
        const facts = this.#windows.get(id);
        return { window, title: facts?.title ?? "", ...(facts?.appName ? { app: facts.appName } : {}) };
      }),
    };
  }

  /** A frame of the window the chat's agent works in, with where it last pointed. */
  async liveFrame(chatId: string): Promise<{ image: Buffer; width: number; height: number; pointer?: { x: number; y: number } } | undefined> {
    const chat = this.#chats.get(chatId);
    const window = chat?.current;
    const facts = window !== undefined ? this.#windows.get(macWindowNumber(window)) : undefined;
    if (!chat || !window || !facts || facts.blocked) return undefined;
    // The user may have said Never since: the view shows only what the agent may see.
    if (this.#options.access(chatId, macIdentity(facts.appId, facts.appName, facts.pid)) !== "allow") return undefined;
    const helper = this.#helper("view");
    if (!helper) return undefined;
    try {
      // No settling: the view helper knows nothing of the agent's actions, and a frame mid-load is still a frame.
      const state = await helper.call("get_window_state", { window_id: facts.id, include_tree: false, include_screenshot: true, settle: false }, { timeoutMs: 5000 });
      chat.stalled = undefined;
      if (!state.screenshot) return undefined;
      return {
        image: Buffer.from(state.screenshot, "base64"),
        width: state.width,
        height: state.height,
        ...(chat.pointer ? { pointer: chat.pointer } : {}),
      };
    } catch (error) {
      if (error instanceof MacHelperError && error.code === "NO_SUCH_WINDOW") {
        this.#forget(facts.id);
        return undefined;
      }
      chat.stalled = error instanceof MacHelperError && error.code === "PERMISSION_REQUIRED" ? "Klein Computer has no Screen Recording permission" : "No picture of the window";
      throw error;
    }
  }

  /** Why the chat's live view has no picture, when known. */
  stalledBy(chatId: string): string | undefined {
    return this.#chats.get(chatId)?.stalled;
  }

  /** A small screenshot of a window for a card, when the agent may see it already. */
  async preview(chatId: string, window: string | undefined): Promise<{ app?: { id: string; name: string }; preview?: string }> {
    if (window === undefined) return {};
    try {
      const facts = this.#windows.get(macWindowNumber(window)) ?? (await this.#refresh(), this.#windows.get(macWindowNumber(window)));
      if (!facts || facts.blocked) return {};
      const identity = macIdentity(facts.appId, facts.appName, facts.pid);
      const app = { id: identity.id, name: identity.name };
      if (this.#options.access(chatId, identity) !== "allow") return { app };
      const helper = this.#helper("view");
      const state = await helper?.call("get_window_state", { window_id: facts.id, include_tree: false, include_screenshot: true, settle: false }, { timeoutMs: 5000 });
      return state?.screenshot ? { app, preview: state.screenshot } : { app };
    } catch {
      return {};
    }
  }

  closeChat(chatId: string): void {
    this.#chats.delete(chatId);
  }

  /** Klein is quitting: both helpers end for good. */
  dispose(): void {
    this.#disposed = true;
    this.#act?.close("Klein is quitting", true);
    this.#view?.close("Klein is quitting", true);
  }

  // ---- The tools ---------------------------------------------------------------------

  async status(base: { enabled: boolean; paused: boolean; reason?: string | undefined }): Promise<ToolResult> {
    const support = await this.support();
    const ax = support.macos?.accessibility ?? false;
    const screen = support.macos?.screenRecording ?? false;
    const reason = base.reason ?? support.reason;
    // Protocol 2 opens menus, drags and pastes; an older helper refuses them.
    const v2 = (this.#hello?.protocol ?? 0) >= 2;
    return textResult({
      enabled: base.enabled && support.available,
      ...(reason ? { reason } : {}),
      paused: base.paused,
      platform: "macos",
      ...(support.hostVersion ? { os: support.hostVersion } : {}),
      permissions: { accessibility: ax, screen_recording: screen },
      capabilities: {
        accessibility: ax,
        screenshots: screen,
        background_clicks_and_keys: ax,
        drag: ax && v2,
        clipboard: ax && v2,
        menus: ax && v2,
      },
      suspended_apps: this.suspended().map((entry) => ({ pid: entry.pid, app_id: entry.app_id ?? null, reason: entry.reason })),
    });
  }

  async listApps(call: MacCall, args: MacToolArgs["list_apps"]): Promise<ToolResult> {
    const apps = (await this.#call(call, "list_apps", args.query !== undefined ? { query: args.query } : {})).apps;
    const LIMIT = 150;
    return textResult({
      apps: apps.slice(0, LIMIT).map((app) => {
        const identity = macIdentity(app.app_id, app.name);
        const kind = appClass(identity);
        return {
          app_id: app.app_id,
          name: app.name,
          running: app.running,
          access: app.block_reason ? "blocked" : this.#options.access(call.chatId, identity),
          ...(kind ? { warn: CLASS_WARNING[kind] } : {}),
        };
      }),
      ...(apps.length > LIMIT ? { note: `${apps.length - LIMIT} more; narrow it down with query.` } : {}),
    });
  }

  async launch(call: MacCall, args: MacToolArgs["launch_app"]): Promise<ToolResult> {
    if (args.url !== undefined && !launchUrl(args.url)) throw new ToolError("INVALID_ARGUMENT", "url must be an http(s) or file:// URL, or an absolute path.");
    checkLaunchArgs(args.args, "Klein opens the user's own app; it takes no other switches.");
    const apps = (await this.#call(call, "list_apps", { query: args.app_id })).apps;
    const app = apps.find((candidate) => candidate.app_id.toLowerCase() === args.app_id.toLowerCase());
    if (!app) {
      const similar = apps.slice(0, 5).map((candidate) => candidate.app_id);
      throw new ToolError(
        "NO_SUCH_APP",
        `no app on this Mac has the bundle id ${JSON.stringify(args.app_id)}${similar.length ? `; did you mean ${similar.join(", ")}?` : "; call list_apps."}`,
      );
    }
    call.notes.appName = app.name;
    if (app.block_reason) {
      throw new ToolError("APP_BLOCKED", `${app.name} is ${macBlockText(app.block_reason)}; Klein never lets an agent use it.`);
    }
    const url = args.url === undefined ? undefined : /^[a-z][a-z0-9+.-]*:\/\//i.test(args.url) ? args.url : pathToFileURL(args.url).href;
    const identity = macIdentity(app.app_id, app.name);
    await call.ensureAccess(identity, { detail: [app.name, ...(url ? [url] : []), ...args.args].join(" ") });
    call.mayAct();
    const launched = await this.#call(call, "launch_app", { app_id: app.app_id, ...(args.args.length > 0 ? { args: args.args } : {}), ...(url ? { url } : {}) });
    call.notes.note = launched.note;
    const windows = (await this.#call(call, "list_windows", { pid: launched.pid })).windows;
    this.#remember(windows);
    const ids = launched.windows.map(windowRef);
    const chat = this.#chat(call.chatId);
    for (const id of launched.windows) if (this.#windows.has(id)) chat.windows.set(windowRef(id), id);
    const first = launched.windows.find((id) => this.#windows.has(id));
    if (first !== undefined) {
      chat.current = windowRef(first);
      call.notes.window = windowRef(first);
    }
    call.setLastAction(`Opened ${app.name}`);
    return textResult({
      app_id: app.app_id,
      windows: ids,
      ...(launched.note ? { note: `${launched.note} Call get_window_state to see it.` } : { note: ids.length > 0 ? "Call get_window_state to see it." : "It opened no window yet; call list_windows in a moment." }),
    });
  }

  async listWindows(call: MacCall, args: MacToolArgs["list_windows"]): Promise<ToolResult> {
    const windows = (await this.#call(call, "list_windows", args.app_id !== undefined ? { app_id: args.app_id } : {})).windows;
    this.#remember(windows, args.app_id === undefined);
    return textResult({
      windows: windows.map((window) => {
        const id = windowRef(window.window_id);
        if (isBlockedMacWindow(window) || window.block_reason) {
          return { window: id, app_name: window.app_name, blocked: window.blocked ?? "Klein never lets an agent use it" };
        }
        const identity = macIdentity(window.app_id, window.app_name, window.pid);
        const access = this.#options.access(call.chatId, identity);
        // An app the user said no to: that it is open, not what it shows.
        if (access === "deny" || access === "blocked") return { window: id, app_id: window.app_id, app_name: window.app_name, access };
        // One they haven't answered for yet: no title either (a mail's subject, a
        // contact's name) until get_window_state has asked them.
        if (access !== "allow") {
          return {
            window: id,
            app_id: window.app_id,
            app_name: window.app_name,
            access,
            note: "Call get_window_state to see this window; Klein asks the user first.",
          };
        }
        const size = shotSize(window.width, window.height);
        return {
          window: id,
          app_id: window.app_id,
          app_name: window.app_name,
          title: window.title ?? "",
          size: [size.width, size.height],
          on_screen: window.on_screen,
          minimized: window.minimized,
          in_use_by_user: window.frontmost_app,
          access,
        };
      }),
    });
  }

  async windowState(call: MacCall, args: MacToolArgs["get_window_state"]): Promise<ToolResult> {
    const window = args.window ?? (await this.#appWindow(call, args.app_id!));
    const facts = await this.#target(call, window);
    const chatState = this.#chat(call.chatId);
    const since = chatState.revs.get(facts.id);
    const state = await this.#call(call, "get_window_state", {
      window_id: facts.id,
      include_screenshot: args.include_screenshot,
      include_tree: args.include_tree,
      ...(args.query !== undefined ? { query: args.query } : {}),
      ...(!args.diff ? { diff: false } : {}),
      ...(!args.settle ? { settle: false } : {}),
      ...(since !== undefined ? { since_rev: since } : {}),
    });
    // A query shows part of the tree; the next diff is still from the last whole one this chat read.
    if (state.rev !== undefined && state.tree !== undefined && args.query === undefined) chatState.revs.set(facts.id, state.rev);
    facts.width = state.width;
    facts.height = state.height;
    if (state.title !== null) facts.title = state.title;
    this.#use(call, window);
    call.notes.rect = { x: 0, y: 0, width: state.width, height: state.height };
    const transient = state.transient ?? [];
    let omitScreenshot = false;
    let screenshotSinceRev: number | undefined;
    if (state.screenshot) {
      const hash = createHash("sha256").update(state.screenshot).digest("hex");
      const prevShot = chatState.screenshotHashes.get(facts.id);
      if (args.diff !== false && transient.length === 0 && prevShot?.hash === hash) {
        omitScreenshot = true;
        screenshotSinceRev = prevShot.rev;
      } else {
        chatState.screenshotHashes.set(facts.id, { hash, ...(state.rev !== undefined ? { rev: state.rev } : {}) });
      }
    }
    const info = {
      window,
      app_id: state.app_id,
      title: state.title ?? "",
      size: [state.width, state.height],
      ...(state.rev !== undefined ? { rev: state.rev } : {}),
      ...(state.diff ? { diff: true } : {}),
      ...(omitScreenshot ? { screenshot_unchanged: true, ...(screenshotSinceRev !== undefined ? { screenshot_since_rev: screenshotSinceRev } : {}) } : {}),
      ...(state.waited_ms ? { waited_ms: state.waited_ms } : {}),
      on_screen: state.on_screen,
      minimized: state.minimized,
      in_use_by_user: state.frontmost_app,
      ...(state.focused !== undefined ? { focused: state.focused } : {}),
      ...(state.selected_text ? { selected_text: state.selected_text } : {}),
      ...(transient.length > 0 ? { open: transient.map((entry) => `${entry.kind} @${entry.x},${entry.y},${entry.width},${entry.height}`) } : {}),
      ...(state.truncated ? { truncated: true } : {}),
      ...noted(
        state.truncated ? "The tree was cut short; pass query to find an element." : undefined,
        state.frontmost_app ? "The user is using this app right now: Klein waits for them to pause before each action." : undefined,
      ),
    };
    const result = textResult(info, state.screenshot && !omitScreenshot ? [{ data: state.screenshot, mimeType: state.mime_type ?? "image/jpeg" }] : []);
    if (state.tree !== undefined) result.content.splice(1, 0, { type: "text", text: state.tree });
    // Menus and popovers are windows of their own: each comes as its own picture, placed in the window's.
    for (const entry of transient) {
      if (!entry.screenshot) continue;
      result.content.push(
        { type: "text", text: `${entry.kind} at ${entry.x},${entry.y} size ${entry.width}×${entry.height} in this window's screenshot pixels:` },
        { type: "image", data: entry.screenshot, mimeType: entry.mime_type ?? "image/jpeg" },
      );
    }
    return result;
  }

  async click(call: MacCall, args: MacToolArgs["click"]): Promise<ToolResult> {
    const facts = await this.#target(call, args.window);
    call.mayAct();
    const result = await this.#call(call, "click", {
      window_id: facts.id,
      ...this.#element(args),
      ...(args.x !== undefined && args.y !== undefined ? { x: args.x, y: args.y } : {}),
      button: args.button,
      count: args.count,
      ...this.#held(args),
    });
    this.#pointAt(call, args);
    const verb = args.count === 2 ? "Double-clicked" : args.button === "right" ? "Right-clicked" : "Clicked";
    call.setLastAction(`${verb} in ${facts.appName ?? "an app"}`);
    return textResult({ ok: true, route: result.route, ...this.#noted(call, result.note) });
  }

  async typeText(call: MacCall, args: MacToolArgs["type_text"]): Promise<ToolResult> {
    const facts = await this.#target(call, args.window);
    call.mayAct();
    const result = await this.#call(call, "type_text", { window_id: facts.id, text: args.text, ...this.#element(args), ...(args.replace ? { replace: true } : {}) });
    this.#use(call, args.window);
    call.setLastAction(`Typed in ${facts.appName ?? "an app"}`);
    return textResult({
      ok: true,
      typed: args.text.length,
      route: result.route,
      ...(result.verified !== undefined ? { verified: result.verified } : {}),
      ...this.#noted(call, result.note),
    });
  }

  async pressKey(call: MacCall, args: MacToolArgs["press_key"]): Promise<ToolResult> {
    const facts = await this.#target(call, args.window);
    const notes: (string | undefined)[] = [];
    for (const [index, keys] of args.keys.entries()) {
      call.mayAct();
      try {
        notes.push((await this.#call(call, "press_key", { window_id: facts.id, keys, ...this.#element(args) })).note);
      } catch (error) {
        if (index === 0 || !(error instanceof ToolError) || call.signal.aborted) throw error;
        throw new ToolError(error.code, `${error.message} (Klein had pressed ${index} of ${args.keys.length} keys: ${args.keys.slice(0, index).join(" ")})`);
      }
    }
    this.#use(call, args.window);
    call.setLastAction(`Pressed ${args.keys.join(" ")} in ${facts.appName ?? "an app"}`);
    return textResult({ ok: true, ...this.#noted(call, notes) });
  }

  async scroll(call: MacCall, args: MacToolArgs["scroll"]): Promise<ToolResult> {
    const facts = await this.#target(call, args.window);
    call.mayAct();
    const result = await this.#call(call, "scroll", {
      window_id: facts.id,
      ...this.#element(args),
      ...(args.x !== undefined && args.y !== undefined ? { x: args.x, y: args.y } : {}),
      dx: args.dx,
      dy: args.dy,
      ...(args.unit === "page" ? { unit: "page" as const } : {}),
    });
    this.#pointAt(call, args);
    call.setLastAction(`Scrolled in ${facts.appName ?? "an app"}`);
    return textResult({ ok: true, route: result.route, ...(result.changed !== undefined ? { changed: result.changed } : {}), ...this.#noted(call, result.note) });
  }

  async drag(call: MacCall, args: MacToolArgs["drag"]): Promise<ToolResult> {
    const facts = await this.#target(call, args.window);
    call.mayAct();
    const result = await this.#call(call, "drag", {
      window_id: facts.id,
      ...("element" in args.from ? { from_element: args.from.element } : { from_x: args.from.x, from_y: args.from.y }),
      ...("element" in args.to ? { to_element: args.to.element } : { to_x: args.to.x, to_y: args.to.y }),
      ...(args.rev !== undefined ? { rev: args.rev } : {}),
      ...this.#held(args),
    });
    // The live view's cursor ends where the drag let go.
    this.#pointAt(call, { window: args.window, ...("element" in args.to ? {} : args.to) });
    call.setLastAction(`Dragged in ${facts.appName ?? "an app"}`);
    return textResult({
      ok: true,
      route: result.route,
      ...(result.changed !== undefined ? { changed: result.changed } : {}),
      ...this.#noted(call, result.note, "Call get_window_state to see the result."),
    });
  }

  async setValue(call: MacCall, args: MacToolArgs["set_value"]): Promise<ToolResult> {
    const facts = await this.#target(call, args.window);
    call.mayAct();
    const result = await this.#call(call, "set_value", { window_id: facts.id, ...this.#element(args), element: args.element, value: args.value });
    this.#use(call, args.window);
    call.setLastAction(`Set a value in ${facts.appName ?? "an app"}`);
    return textResult({
      ok: true,
      route: result.route,
      ...(result.verified !== undefined ? { verified: result.verified } : {}),
      ...(result.value !== undefined ? { value: result.value } : {}),
      ...this.#noted(call, result.note),
    });
  }

  async performAction(call: MacCall, args: MacToolArgs["perform_action"]): Promise<ToolResult> {
    const facts = await this.#target(call, args.window);
    call.mayAct();
    const result = await this.#call(call, "perform_action", { window_id: facts.id, ...this.#element(args), element: args.element, action: args.action });
    this.#use(call, args.window);
    call.setLastAction(`${args.action === "press" ? "Pressed a button" : `Did "${args.action}"`} in ${facts.appName ?? "an app"}`);
    return textResult({ ok: true, route: result.route, ...this.#noted(call, result.note, "Call get_window_state to see the result.") });
  }

  async paste(call: MacCall, args: MacToolArgs["paste"]): Promise<ToolResult> {
    const facts = await this.#target(call, args.window);
    call.mayAct();
    const result = await this.#call(call, "paste", { window_id: facts.id, text: args.text, format: args.format, ...this.#element(args) });
    this.#use(call, args.window);
    call.setLastAction(`Pasted in ${facts.appName ?? "an app"}`);
    return textResult({
      ok: true,
      pasted: args.text.length,
      route: result.route,
      ...(result.verified !== undefined ? { verified: result.verified } : {}),
      ...(result.restored !== undefined ? { restored: result.restored } : {}),
      ...this.#noted(call, result.note, result.restored === false && !result.note ? "The user's clipboard could not be put back as it was." : undefined),
    });
  }

  async selectText(call: MacCall, args: MacToolArgs["select_text"]): Promise<ToolResult> {
    const facts = await this.#target(call, args.window);
    call.mayAct();
    const result = await this.#call(call, "select_text", {
      window_id: facts.id,
      ...this.#element(args),
      element: args.element,
      text: args.text,
      ...(args.prefix !== undefined ? { prefix: args.prefix } : {}),
      ...(args.suffix !== undefined ? { suffix: args.suffix } : {}),
      ...(args.selection_type !== "text" ? { selection_type: args.selection_type } : {}),
    });
    this.#use(call, args.window);
    call.setLastAction(`${args.selection_type === "text" ? "Selected text" : "Moved the caret"} in ${facts.appName ?? "an app"}`);
    return textResult({ ok: true, route: result.route, ...(result.range ? { range: result.range } : {}), ...this.#noted(call, result.note) });
  }

  /** The escape hatch: the one tool that brings a window in front of the user, on purpose. */
  async focusWindow(call: MacCall, args: MacToolArgs["focus_window"]): Promise<ToolResult> {
    const facts = await this.#target(call, args.window);
    call.mayAct();
    const result = await this.#call(call, "focus_window", { window_id: facts.id });
    this.#use(call, args.window);
    call.setLastAction(`Brought ${facts.appName ?? "an app"} to the front`);
    const info = noted(result.note, result.activated === false ? undefined : "It is in front of the user now; Klein does not switch back.");
    // The audit log says so: the agent changed what the user sees.
    call.notes.note = `Brought the window to the front at the agent's request.${result.note ? ` ${result.note}` : ""}`;
    return textResult({ ok: true, route: result.route, ...(result.activated !== undefined ? { activated: result.activated } : {}), ...info });
  }

  async closeWindow(call: MacCall, args: MacToolArgs["close_window"]): Promise<ToolResult> {
    const facts = await this.#target(call, args.window);
    call.mayAct();
    const result = await this.#call(call, "close_window", { window_id: facts.id });
    call.setLastAction(`Closed a window of ${facts.appName ?? "an app"}`);
    if (result.closed) {
      this.#forget(facts.id);
      return textResult({ closed: true, ...this.#noted(call, result.note) });
    }
    return textResult({ closed: false, ...this.#noted(call, result.note, "The window is still open; it may be asking something (look with get_window_state).") });
  }

  /** wait's until_title: a window of an app the agent may see whose title contains it. */
  async findTitle(call: MacCall, needle: string): Promise<{ window: string; title: string } | undefined> {
    const windows = (await this.#call(call, "list_windows", {})).windows;
    this.#remember(windows, true);
    for (const window of windows) {
      if (isBlockedMacWindow(window) || window.block_reason || !window.title?.toLowerCase().includes(needle)) continue;
      // Only apps the user allowed: waiting on a title must not probe what the others show.
      if (this.#options.access(call.chatId, macIdentity(window.app_id, window.app_name, window.pid)) !== "allow") continue;
      return { window: windowRef(window.window_id), title: window.title };
    }
    return undefined;
  }

  // ---- Inside ------------------------------------------------------------------------

  #helper(role: MacHelperRole): MacHelperLike | undefined {
    if (this.#disposed) return undefined;
    if (role === "act") {
      if (!this.#act) {
        this.#act = this.#options.helper("act");
        if (this.#act) this.#act.onSuspend = () => this.#options.onChange?.();
      }
      return this.#act;
    }
    return (this.#view ??= this.#options.helper("view"));
  }

  #chat(chatId: string): MacChat {
    let chat = this.#chats.get(chatId);
    if (!chat) {
      chat = { windows: new Map(), current: undefined, pointer: undefined, stalled: undefined, revs: new Map(), screenshotHashes: new Map() };
      this.#chats.set(chatId, chat);
    }
    return chat;
  }

  /**
   * One helper command for an agent's call. Every chat's calls share the act
   * helper, which takes them one at a time (MacHelper queues them). Stop (the
   * call's signal) ends this call at once: dropped if still queued, cancelled
   * in the helper if under way. Other chats' calls carry on.
   */
  async #call<C extends MacCommand>(call: MacCall, command: C, args: MacCommands[C]["args"]): Promise<MacCommands[C]["result"]> {
    const helper = this.#helper("act");
    if (!helper) {
      throw new ToolError("MISSING_DEPENDENCY", "this build of Klein has no Klein Computer helper (Klein Computer.app); the user needs a build of Klein that includes it.");
    }
    try {
      return await helper.call(command, args, { signal: call.signal });
    } catch (error) {
      if (error instanceof MacHelperError) {
        if (error.code === "NO_SUCH_WINDOW" && "window_id" in (args as object)) this.#forget((args as { window_id: number }).window_id);
      }
      throw toolError(error);
    }
  }

  /** What a list_windows showed. `complete`: every window on the Mac was listed, so one missing from it has closed. */
  #remember(windows: MacWindow[], complete = false): void {
    if (complete) {
      const open = new Set(windows.map((window) => window.window_id));
      for (const id of [...this.#windows.keys()]) if (!open.has(id)) this.#forget(id);
    }
    for (const window of windows) {
      if (isBlockedMacWindow(window) || !("x" in window)) {
        this.#windows.set(window.window_id, {
          id: window.window_id,
          pid: window.pid,
          appId: window.app_id,
          appName: window.app_name,
          title: null,
          width: 1,
          height: 1,
          blocked: window.blocked ?? "an app Klein never lets an agent use",
        });
        continue;
      }
      const size = shotSize(window.width, window.height);
      const known = this.#windows.get(window.window_id);
      this.#windows.set(window.window_id, {
        id: window.window_id,
        pid: window.pid,
        appId: window.app_id,
        appName: window.app_name,
        title: window.title,
        // get_window_state's own size wins while the window keeps its size in points.
        width: known && !known.blocked && Math.abs(known.width - size.width) <= 1 ? known.width : size.width,
        height: known && !known.blocked && Math.abs(known.height - size.height) <= 1 ? known.height : size.height,
        ...(window.block_reason ? { blocked: window.blocked ?? macBlockText(window.block_reason) } : {}),
      });
    }
  }

  async #refresh(call?: MacCall): Promise<void> {
    const windows = call
      ? (await this.#call(call, "list_windows", {})).windows
      : await this.#helper("act")?.call("list_windows", {}).then((listed) => listed.windows);
    if (windows) this.#remember(windows, true);
  }

  #forget(id: number): void {
    this.#windows.delete(id);
    for (const chat of this.#chats.values()) {
      chat.windows.delete(windowRef(id));
      chat.revs.delete(id);
      chat.screenshotHashes.delete(id);
      if (chat.current === windowRef(id)) {
        // The live view moves to another window the chat used, if one is still open.
        chat.current = [...chat.windows.keys()].at(-1);
        chat.pointer = undefined;
      }
    }
  }

  /**
   * A window the agent names, checked: still open, not of a blocked app, and
   * its app allowed (asking the user when nobody has decided yet). A window
   * keeps its process, so what Klein saw of it holds while it is open.
   */
  async #target(call: MacCall, window: string): Promise<WindowFacts> {
    call.notes.window = window;
    const id = macWindowNumber(window);
    if (!this.#windows.has(id)) await this.#refresh(call);
    const facts = this.#windows.get(id);
    if (!facts) throw new ToolError("NO_SUCH_WINDOW", `there is no window ${window} any more; call list_windows.`);
    call.notes.appName = facts.appName ?? undefined;
    if (facts.blocked) {
      call.notes.app = facts.appId ?? undefined;
      throw new ToolError("APP_BLOCKED", `${window} is ${facts.blocked}; Klein never lets an agent use it.`);
    }
    await call.ensureAccess(macIdentity(facts.appId, facts.appName, facts.pid), { persistable: facts.appId !== null });
    // The card may have waited minutes; the window may be gone.
    if (!this.#windows.has(id)) throw new ToolError("NO_SUCH_WINDOW", `there is no window ${window} any more; call list_windows.`);
    return facts;
  }

  /** The window becomes the one the chat's live view shows. */
  #use(call: MacCall, window: string): void {
    const chat = this.#chat(call.chatId);
    chat.windows.set(window, macWindowNumber(window));
    if (chat.current !== window) chat.pointer = undefined;
    chat.current = window;
  }

  #pointAt(call: MacCall, args: { window: string; x?: number; y?: number }): void {
    this.#use(call, args.window);
    if (args.x === undefined || args.y === undefined) return;
    const point = { x: args.x, y: args.y };
    this.#chat(call.chatId).pointer = point;
    call.notes.point = point;
  }

  #element(args: { element?: string; rev?: number }): { element?: string; rev?: number } {
    return { ...(args.element !== undefined ? { element: args.element } : {}), ...(args.rev !== undefined ? { rev: args.rev } : {}) };
  }

  #held(args: { modifiers?: string; hold_ms?: number }): { modifiers?: string; hold_ms?: number } {
    return { ...(args.modifiers !== undefined ? { modifiers: args.modifiers } : {}), ...(args.hold_ms !== undefined ? { hold_ms: args.hold_ms } : {}) };
  }

  /** A result's `note`: the helper's (kept for the audit log too), then Klein's own. */
  #noted(call: MacCall, helper: string | undefined | (string | undefined)[], own?: string): { note?: string } {
    const said = noted(...(Array.isArray(helper) ? helper : [helper])).note;
    if (said) call.notes.note = said;
    return noted(said, own);
  }

  /**
   * get_window_state's app_id: that app's front window, its largest if the
   * front one is a palette. An app that is not running opens in the
   * background first, after the user's say, as launch_app does.
   */
  async #appWindow(call: MacCall, appId: string): Promise<string> {
    const apps = (await this.#call(call, "list_apps", { query: appId })).apps;
    const app = apps.find((candidate) => candidate.app_id.toLowerCase() === appId.toLowerCase());
    if (!app) throw new ToolError("NO_SUCH_APP", `no app on this Mac has the bundle id ${JSON.stringify(appId)}; call list_apps.`);
    call.notes.appName = app.name;
    if (app.block_reason) throw new ToolError("APP_BLOCKED", `${app.name} is ${macBlockText(app.block_reason)}; Klein never lets an agent use it.`);
    let windows = app.running ? (await this.#call(call, "list_windows", { app_id: app.app_id })).windows : [];
    let usable = windows.filter((window): window is MacUserWindow => !isBlockedMacWindow(window) && !window.block_reason);
    if (usable.length === 0) {
      // Opening it acts: a read-only chat is refused before the user gets a card for it.
      call.mayAct();
      await call.ensureAccess(macIdentity(app.app_id, app.name), { detail: app.name });
      call.mayAct();
      const launched = await this.#call(call, "launch_app", { app_id: app.app_id });
      call.setLastAction(`Opened ${app.name}`);
      windows = (await this.#call(call, "list_windows", { pid: launched.pid })).windows;
      usable = windows.filter((window): window is MacUserWindow => !isBlockedMacWindow(window) && !window.block_reason);
      if (usable.length === 0) throw new ToolError("NO_SUCH_WINDOW", `${app.name} opened no window yet; call get_window_state again in a moment.`);
    }
    this.#remember(windows);
    // list_windows goes front to back: the first window in view that is not a palette or a panel's sliver.
    const shown = usable.filter((window) => window.on_screen && !window.minimized);
    const pick = shown.find((window) => window.width >= 200 && window.height >= 150) ?? [...(shown.length > 0 ? shown : usable)].sort((a, b) => b.width * b.height - a.width * a.height)[0]!;
    return windowRef(pick.window_id);
  }
}
