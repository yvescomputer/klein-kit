// ComputerService: what Klein runs behind the bridge. It owns each chat's
// agent desktop, implements the klein-computer tools on it, enforces the
// user's policy (app access, hard blocks, risky actions) with Klein-side
// approvals, and is the kill switch: Stop cancels every call in flight and
// refuses new ones until Resume. The MCP server only forwards; nothing it
// sends is trusted beyond the chat its token stands for.
//
// No Electron here: Klein's main process supplies the approval UI (ask), the
// settings and where state goes; the GUI tests run the same service against
// a hidden test host.

import { createHash, randomBytes } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import { DesktopEntryError, entryIdentity, launchArgv, listDesktopEntries, matchesQuery } from "./apps.js";
import type { DesktopEntry } from "./apps.js";
import { AuditLog, auditArgs } from "./audit.js";
import type { AuditEntry } from "./audit.js";
import { errorResult, resultError, textResult, ToolError } from "./bridge-protocol.js";
import type { ToolResult } from "./bridge-protocol.js";
import { AtspiClient, AtspiError, compactTree } from "./atspi.js";
import type { BrowserHub } from "./browser-hub.js";
import { BrowserRunner } from "./browser-run.js";
import type { BrowserCallContext } from "./browser-run.js";
import { grantedSite, savedSiteAccess, siteGrant } from "./browser-sites.js";
import type { SiteAccess } from "./browser-sites.js";
import { BROWSER_ACTING_TOOLS, isBrowserToolName, parseBrowserToolArgs } from "./browser-tools.js";
import type { BrowserToolArgs, BrowserToolName } from "./browser-tools.js";
import type { AtspiNode } from "./atspi.js";
import { checkDependencies } from "./deps.js";
import type { ComputerSupport, DependencyId } from "./deps.js";
import { AgentDesktop, DesktopError, DesktopPausedError } from "./desktop.js";
import type { AgentDesktopOptions, DesktopExitReason } from "./desktop.js";
import type { Hypr, HyprClient } from "./hypr.js";
import { keyComboArgs, userKey } from "./input.js";
import type { DomKey, PointerButton } from "./input.js";
import { profileHome, writeProfileOwner } from "./isolation.js";
import { ASKED_FOR, describeCall, isRefusal } from "./log.js";
import type { ComputerAction } from "./log.js";
import { checkLaunchArgs, launchUrl } from "./launch-args.js";
import { MacComputer } from "./macos/computer.js";
import type { MacCall, MacHelperLike, MacHelperRole } from "./macos/computer.js";
import { DESKTOP_MARKER, LAUNCH_MARKER } from "./markers.js";
import { captureUserWindow, hostSession, isUserWindow } from "./user-windows.js";
import { keyChord, textChords, usLayout } from "./plugin-keys.js";
import type { Chord } from "./plugin-keys.js";
import { PluginError } from "./plugin.js";
import type { HyprPlugin } from "./plugin.js";
import type { UserSession } from "./user-windows.js";
import { computerPlatform } from "./platform.js";
import type { ComputerPlatform } from "./platform.js";
import { appClass, CLASS_WARNING, decideAccess, grantKey, hardBlock, blockText, sameApp } from "./policy.js";
import type { AppIdentity } from "./policy.js";
import { readEnviron, sleep } from "./proc.js";
import { profileUsers } from "./reaper.js";
import { observe } from "./observe.js";
import { riskDecision } from "./risk.js";
import type { RiskCategory } from "./risk.js";
import type { AccessScope, AppAccess, ComputerSettings } from "./settings.js";
import { userSaid } from "./user-words.js";
import { isMacToolName, isToolName, parseMacToolArgs, parseToolArgs } from "./tools.js";
import type { MacToolArgs, MacToolName, ToolArgs, ToolName } from "./tools.js";

// ---------------------------------------------------------------------------
// What Klein's UI sees

export interface PromptApp {
  id: string;
  name: string;
}

/** Something only the user can decide, shown as a card in the chat; the tool call waits for it. */
export type ComputerPrompt =
  /**
   * First use of an app in this chat: [Deny] [Allow for this chat] [Always
   * allow]. persistable false: a window no installed app accounts for, so
   * there is nothing to save "Always" under (no [Always allow]).
   */
  | {
      id: string;
      chatId: string;
      kind: "access";
      app: PromptApp;
      scope: AccessScope;
      warning?: string;
      detail?: string;
      persistable?: boolean;
      /** "macos": the user's own Mac app, used in the background through the helper. */
      platform?: "macos";
    }
  /** A risky step: [Deny] [Allow]. */
  | { id: string; chatId: string; kind: "action"; category: RiskCategory; summary: string; app?: PromptApp; preview?: string; tab?: PromptTab }
  /** The user's turn (logging in, a CAPTCHA...): [Hand back] or decline. `tab`: it happens in their own browser. */
  | { id: string; chatId: string; kind: "handoff"; reason: string; app?: PromptApp; preview?: string; tab?: PromptTab }
  /**
   * First use of a website in this chat, in the user's own browser: [Deny]
   * [Allow for this chat] [Always allow].
   */
  | { id: string; chatId: string; kind: "site"; site: string; url: string; title?: string }
  /** Klein Computer is off and the agent reached for it: [Not now] [Turn on]. */
  | { id: string; chatId: string; kind: "enable"; platform?: "macos" | "browser" };

/** One of the agent's tabs in the user's browser, as a card shows it. */
export interface PromptTab {
  /** "t1234" */
  id: string;
  url: string;
  title: string;
}

/** deny, or: allow (once), chat (for this chat), always (saved), done (handed back). */
export type PromptAnswer = "deny" | "allow" | "chat" | "always" | "done";

export interface ComputerWindowState {
  window: string;
  app?: string;
  title: string;
}

export interface ChatComputerState {
  /** Actual socket address of a paired client using this desktop. */
  pairedFrom?: string;
  pairedReadOnly?: boolean;
  /** The paired operator has an active, explicitly approved live view. */
  pairedViewing?: boolean;
  /** Desktops attached from this chat. Previews never travel in state. */
  pairedTargets?: { id: string; label: string; approved: boolean; busy: boolean; tool: string; previewAt?: number; desktop?: boolean }[];
  chatId: string;
  /** Computer use is stopped for this chat (or for all). */
  stopped: boolean;
  /** The user paused this chat's agent: its next call waits until they resume it. */
  paused: boolean;
  /**
   * Who drives the agent desktop: the agent, or the user, who took it over
   * in Klein or popped it out onto their screen.
   */
  control: "agent" | "user";
  /** A tool call is running. */
  busy: boolean;
  /** A card waits for the user. */
  waiting: boolean;
  desktop?: {
    id: string;
    size: string;
    width: number;
    height: number;
    windows: ComputerWindowState[];
    /** The user's workspace it is popped out to. */
    poppedOut?: number;
  };
  /** The last thing the agent did, in a few words ("Clicked in Chromium"). */
  lastAction?: string;
  /** The agent has used the user's browser (the Klein extension) in this chat. */
  browser?: boolean;
}

export interface ComputerState {
  /** Stopped for every chat until Resume. */
  paused: boolean;
  chats: ChatComputerState[];
  /**
   * macOS: apps Klein stopped acting on because an action took the user's
   * focus, until the user resumes them (helpers before protocol 2 only).
   */
  suspended?: SuspendedApp[];
}

export interface SuspendedApp {
  pid: number;
  appId?: string;
  /** The app's name, when Klein has seen its windows. */
  name?: string;
  reason: string;
}

/** What the user does over the live view after taking the agent desktop over. */
export type UserInput =
  | { type: "move"; x: number; y: number }
  | { type: "down" | "up"; button: PointerButton }
  | { type: "scroll"; dx: number; dy: number }
  | { type: "key"; key: DomKey };

/** A frame of an agent desktop for Klein's live view. */
export interface LiveFrame {
  /** JPEG, scaled to the width asked for. */
  image: Buffer;
  /** The desktop's own size, which the agent's pointer and the actions' points are in. */
  width: number;
  height: number;
  /** Where the agent's pointer is, if it has one yet. */
  pointer?: { x: number; y: number };
}

export interface ComputerChat {
  /** A paired desktop needs the user present for every confirm_action. */
  paired?: boolean;
  chatId: string;
  /** The calling session is in read-only mode: the agent may look but not act. */
  readOnly?: boolean;
  /**
   * The calling session is in full access: no cards for apps or sites.
   * confirm_action is decided the same in every mode, and blocked or "Never"
   * apps stay so.
   */
  fullAccess?: boolean;
}

export interface ComputerServiceOptions {
  /** The user's compositor; undefined when Hyprland is not running. */
  host: () => Hypr | undefined;
  /**
   * What the user themselves wrote in a chat (never pages, files or other
   * agents), for a call that says they asked for it (`allowed_by`). Without
   * it, every step nobody decided on yet asks.
   */
  userMessages?: (chatId: string) => readonly string[];
  /**
   * The user's own session, for their open windows (default: the host
   * compositor and Klein's environment). Tests pass a stand-in.
   */
  userSession?: () => Promise<UserSession | undefined>;
  /**
   * klein-hypr in the user's Hyprland, when it is loaded (Settings >
   * Computer, experimental): clicks, scrolls and keys in their own windows.
   */
  windowPlugin?: () => HyprPlugin | undefined;
  /** Klein's data dir for computer use (desktops' state, the audit log). */
  stateDir: string;
  /** Persistent agent profiles. */
  homesDir: string;
  inputHelper?: string;
  noNewPrivsHelper?: string;
  settings: () => ComputerSettings;
  /** Shows a card and resolves with the user's answer. `signal` aborts when the call is cancelled. */
  ask: (prompt: ComputerPrompt, signal: AbortSignal) => Promise<PromptAnswer>;
  /** Turns Klein Computer on, after the user said yes to an "enable" card (saved like a Settings change). */
  enable?: () => void;
  /** Saves "Always allow". */
  remember: (appId: string, scope: AccessScope, access: AppAccess) => void;
  onState?: (state: ComputerState) => void;
  /** Every finished call, as the Computer pane's action log shows it. */
  onAction?: (action: ComputerAction) => void;
  /** Installed apps (default: the desktop entries on this machine). */
  apps?: () => Promise<DesktopEntry[]>;
  /** What is installed (default: checkDependencies, cached briefly). */
  support?: () => Promise<ComputerSupport>;
  /** null: no audit log. Default: <stateDir>/audit. */
  audit?: AuditLog | null;
  /** Passed to every AgentDesktop.start (tests point hyprctl elsewhere, shorten timeouts). */
  desktop?: Partial<Omit<AgentDesktopOptions, "host" | "id" | "stateDir" | "homesDir" | "size" | "idleTimeoutMs" | "busy">>;
  /** How long a permission card waits (default 10 min). */
  approvalTimeoutMs?: number;
  /** How long a handoff waits (default 25 min). */
  handoffTimeoutMs?: number;
  /** Where running processes are looked up (tests: a /proc lookalike). */
  procRoot?: string;
  /** Which backend runs: Linux's agent desktops, or the macOS helper on the user's own apps. Default: this OS's. */
  platform?: ComputerPlatform;
  /** macOS: starts a helper (MacHelper); undefined when this build has none. */
  macHelper?: (role: MacHelperRole) => MacHelperLike | undefined;
  /** The connection to the user's browser (the Klein extension), while Klein serves it. */
  browser?: () => BrowserHub | undefined;
  /** A chat's title, for its tab group in the user's browser. */
  chatTitle?: (chatId: string) => string | undefined;
  /** Saves "Always allow" for a website. */
  rememberSite?: (site: string, access: SiteAccess) => void;
}

// ---------------------------------------------------------------------------

/** The model's name for a chat's desktop; one per chat. */
const DESKTOP_REF = "a1";

/** Screenshots for the model are at most this size (Anthropic's recommended computer-use resolution). */
const MAX_IMAGE = { width: 1280, height: 800 };

const STOPPED_MESSAGE =
  "the user stopped Klein Computer. Do not retry: stop using the computer, tell the user, and wait until they resume it.";

const READ_ONLY_MESSAGE =
  "this chat is in read-only mode: you may look (list_apps, list_windows, get_window_state) but not act on the computer. Tell the user; they can switch the chat to another mode.";

/** DESKTOP_PAUSED while `blocking` (special workspaces open on the user's screen) keep the desktop from drawing. */
function pausedError(blocking: readonly string[]): void {
  if (blocking.length === 0) return;
  throw new ToolError(
    "DESKTOP_PAUSED",
    `your agent desktop is paused while the user has a special workspace open on their screen (${blocking.join(", ")}); Hyprland draws no hidden desktop meanwhile. Call wait and try again in a little while; if it persists, tell the user.`,
  );
}

/** Tools that change something on the agent desktop; a read-only chat may not use them. */
const ACTING_TOOLS: ReadonlySet<ToolName> = new Set([
  "launch_app",
  "click",
  "type_text",
  "press_key",
  "scroll",
  "drag",
  "set_value",
  "perform_action",
  "focus_window",
  "close_window",
]);

/** Whether a call changes something on the agent desktop. */
function isActing(tool: ToolName, args: ToolArgs[ToolName]): boolean {
  return ACTING_TOOLS.has(tool) || (tool === "clipboard" && (args as ToolArgs["clipboard"]).action === "write");
}

/** The macOS tools that change something in the user's apps; a read-only chat may not use them. */
const MAC_ACTING_TOOLS: ReadonlySet<MacToolName> = new Set([
  "launch_app",
  "click",
  "type_text",
  "press_key",
  "scroll",
  "drag",
  "set_value",
  "perform_action",
  "paste",
  "select_text",
  "focus_window",
  "close_window",
]);

const NOT_ON_MAC =
  "On macOS the agent works in your own apps, in the background, and never with your mouse or keyboard: there is no agent desktop to take over or pop out. Use the app yourself; the agent waits while you answer its cards.";

/** A desktop id for a chat: stable, short and in the id alphabet whatever the chat id is. */
export function desktopIdFor(chatId: string): string {
  return createHash("sha256").update(chatId).digest("hex").slice(0, 12);
}

/** An app's persistent agent profile name. */
export function profileFor(appId: string): string {
  const name = appId.replace(/[^A-Za-z0-9._-]/g, "-").replace(/\.\.+/g, ".").slice(0, 60);
  return /^[A-Za-z0-9]/.test(name) ? name : `app${name}`;
}

interface AppRecord {
  identity: AppIdentity;
  /** The installed app it is; none for a window known only by its class. */
  entry?: DesktopEntry;
}

/** One access card that parallel calls wait on together; it closes once none of them waits any more. */
interface SharedAsk {
  answer: Promise<PromptAnswer>;
  controller: AbortController;
  waiters: number;
}

/** A rectangle on the desktop. */
interface Area {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Whether a window's rectangle and `area` share a pixel. */
function overlaps(client: HyprClient, area: Area): boolean {
  const [x, y] = client.at;
  const [width, height] = client.size;
  return x < area.x + area.width && area.x < x + width && y < area.y + area.height && area.y < y + height;
}

/** The pixel at a point. */
const pixel = (point: { x: number; y: number }): Area => ({ ...point, width: 1, height: 1 });

/**
 * type_text's text in the parts it is typed in, the keyboard focus checked
 * before each (see ComputerService.#keystrokes): at most `max` characters, and
 * each line on its own, since Return is what most often opens a window.
 */
export function textChunks(text: string, max = 64): string[] {
  const chunks: string[] = [];
  let chunk = "";
  let length = 0;
  for (const char of text) {
    chunk += char;
    length++;
    if (char === "\n" || length >= max) {
      chunks.push(chunk);
      chunk = "";
      length = 0;
    }
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

interface Frame {
  /** The window's rectangle on the desktop, clipped to it. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Screenshot scale (≤ 1); the model's coordinates are in the scaled image. */
  scale: number;
  imageWidth: number;
  imageHeight: number;
}

/** A window the agent named, checked (see ComputerService.#target). */
interface Target {
  window: string;
  desktop: AgentDesktop;
  client: HyprClient;
  /** Every window on its desktop as it was looked up. */
  clients: HyprClient[];
  app: AppRecord;
  frame: Frame;
}

/** Calls this close to the one told about an app or site went out with it: the agent hadn't read the answer yet. */
const TOLD_TOGETHER_MS = 1000;

/** A call in flight. */
interface CallEntry {
  session: ComputerChat;
  /** It changes something (see isActing): a chat that goes read-only ends it. */
  acting: boolean;
  /** When it came in. */
  started: number;
}

/** A tool's own bookkeeping for the audit log. */
interface CallNotes {
  app?: string | undefined;
  /** The app's name, for the action log. */
  appName?: string | undefined;
  /** Where it acted and on what, in desktop pixels, for the live view. */
  point?: { x: number; y: number } | undefined;
  rect?: { x: number; y: number; width: number; height: number } | undefined;
  window?: string | undefined;
  decision?: string | undefined;
  approver?: AuditEntry["approver"] | undefined;
  /** For the audit log: what happened on the way (macOS: waited for the user, gave the focus back, brought a window to the front). */
  note?: string | undefined;
  /** The user's sentence the agent says covers this call (`allowed_by`), unchecked. */
  allowedBy?: string | undefined;
  /** Cards the call has waited on: while one was up, windows may have opened, moved or retiled. */
  asked?: number;
}

class ChatComputer {
  /** closeChat ran: nothing may start a desktop for it any more. */
  closed = false;
  desktop: AgentDesktop | undefined;
  starting: Promise<AgentDesktop> | undefined;
  readonly addresses = new Map<string, string>();
  readonly windowIds = new Map<string, string>();
  nextWindow = 1;
  readonly launches = new Map<string, AppRecord>();
  readonly windowApps = new Map<string, AppRecord>();
  readonly grants = new Set<string>();
  /** Paired sessions cannot reuse local persistent grants. */
  paired = false;
  /** Apps the user said no to in this chat: not asked about again. */
  readonly denied = new Set<string>();
  /** When the agent was told an app or site needs the user's words or a card, by grant key (see ComputerService.#mayQuote). */
  readonly told = new Map<string, number>();
  /** Access cards on screen, by grant key, so parallel calls share one. */
  readonly asking = new Map<string, SharedAsk>();
  /** Calls in flight, with the session each came from (its mode can change while they run). */
  readonly calls = new Map<AbortController, CallEntry>();
  readonly freshProfiles = new Set<string>();
  /** Persistent agent profiles apps were launched with, and on which desktop; until it exits. */
  readonly profiles = new Map<string, AgentDesktop>();
  /** The user paused the agent: calls wait (see untilAgentsTurn). */
  held = false;
  /** The user took the desktop over (or popped it out): calls wait until they hand it back. */
  control: "agent" | "user" = "agent";
  /** Hand back is letting go of the user's input (see handBack): calls wait for it. */
  handingBack: Promise<void> | undefined;
  /** Calls waiting for the agent's turn; each is woken on every change and checks again. */
  readonly turnWaiters = new Set<() => void>();
  /** Which tool each call in flight runs (Take over ends the acting ones). */
  readonly callTools = new Map<AbortController, ToolName | string>();
  waiting = 0;
  lastAction: string | undefined;
  /** Whether its desktop's frames were wanted at the last state change (see ComputerService.#syncFramesWanted). */
  framesWanted = false;
  /**
   * Done once the last to want the desktop's input is done with it: the
   * agent's calls (see ComputerService.#withInput), and the user's input over
   * the live view, in the order it came.
   */
  input: Promise<void> = Promise.resolve();
  /** The accessibility reader of the desktop it has now (see ComputerService.#atspi). */
  atspi: { desktop: AgentDesktop; client: AtspiClient } | undefined;
  /** Each window's latest tree, by window id: stable path-keyed element ids + last full lines for diffs. */
  readonly trees = new Map<
    string,
    {
      rev: number;
      nodesById: Map<string, AtspiNode>;
      pathToId: Map<string, string>;
      nextId: number;
      title: string;
      lines?: Map<string, string>;
      fullRev?: number;
    }
  >();
  /** Per-window last screenshot SHA-256 + rev for deduplicating unchanged frames. */
  readonly screenshots = new Map<string, { hash: string; rev?: number }>();
  nextRev = 1;
  /** The agent has used the user's browser in this chat. */
  usedBrowser = false;

  constructor(readonly chatId: string) {}

  wake(): void {
    for (const waiter of [...this.turnWaiters]) waiter();
  }

  forgetWindows(): void {
    this.addresses.clear();
    this.windowIds.clear();
    this.windowApps.clear();
    this.trees.clear();
    this.screenshots.clear();
  }

  /** The desktop is gone: nobody has control of it any more, and the calls waiting for it go on. */
  desktopGone(): void {
    this.control = "agent";
    void this.atspi?.client.stop();
    this.atspi = undefined;
    this.trees.clear();
    this.screenshots.clear();
    this.wake();
  }
}

function abortReason(signal: AbortSignal): ToolError {
  return signal.reason instanceof ToolError ? signal.reason : new ToolError("STOPPED_BY_USER", "the call was cancelled");
}

/** `promise`, or the abort reason as soon as `signal` aborts (the work itself may finish later). */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(abortReason(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** A call that was stopped meanwhile goes no further (steps that act use ComputerService.#mayAct). */
function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortReason(signal);
}

const delay = (ms: number, signal: AbortSignal) => abortable(sleep(ms), signal);

/** A coordinate the user's pointer may go to: on the desktop. */
const clamp = (value: number, size: number) => Math.max(0, Math.min(size - 1, Math.round(value)));

function toResult(error: unknown, signal: AbortSignal): ToolResult {
  if (signal.aborted) {
    const reason = abortReason(signal);
    return errorResult(reason.code, reason.message);
  }
  if (error instanceof ToolError) return errorResult(error.code, error.message);
  if (error instanceof RangeError) return errorResult("INVALID_ARGUMENT", error.message);
  return errorResult("FAILED", error instanceof Error ? error.message : String(error));
}

/** Tools that name a window, and so may name one of the user's own (u:...). */
const USER_WINDOW_TOOLS: ReadonlySet<ToolName> = new Set([
  "get_window_state",
  "click",
  "type_text",
  "press_key",
  "scroll",
  "drag",
  "set_value",
  "perform_action",
  "focus_window",
  "close_window",
]);

/** What a tool does in the user's own windows instead, when it would need their seat. */
const USER_WINDOW_INSTEAD =
  "In the user's own windows Klein acts only through accessibility (element ids from get_window_state, with click, type_text, set_value and perform_action), never with the pointer, keys, focus or clipboard, which are the user's. Launch your own copy of the app with launch_app, or call request_handoff.";

/** One of the user's windows, as a tool sees it (see ComputerService.#userTarget). */
interface UserTarget {
  window: string;
  session: UserSession;
  client: HyprClient;
  app: AppRecord;
  frame: Frame;
  /** The window the user is using right now. */
  active: boolean;
  /** On a workspace a monitor shows; else its picture may be stale. */
  onScreen: boolean;
}

const DEP_FOR: Partial<Record<ToolName, DependencyId>> = {
  click: "klein-input",
  scroll: "klein-input",
  drag: "klein-input",
  type_text: "wtype",
  press_key: "wtype",
  clipboard: "wl-clipboard",
};

export class ComputerService {
  readonly #options: ComputerServiceOptions;
  readonly #chats = new Map<string, ChatComputer>();
  /**
   * Chats stopped until Resume. Kept apart from #chats: a chat's ChatComputer
   * goes when its last session ends, and the next session's agent must still
   * find it stopped.
   */
  readonly #stopped = new Set<string>();
  /** Chats whose close is still under way (their desktop stopping), by chat id. */
  readonly #closing = new Map<string, Promise<void>>();
  /** Each call's session, by the call's signal, for the read-only check before every step that acts. */
  readonly #sessions = new WeakMap<AbortSignal, ComputerChat>();
  readonly #audit: AuditLog | null;
  /** Last known window titles, by address, for state(). */
  readonly #titles = new Map<string, string>();
  #paused = false;
  /** The chat whose live view is open (see setLiveChat). */
  #liveChat: string | undefined;
  readonly #pairedViews = new Set<string>();
  #support: { at: number; value: Promise<ComputerSupport> } | undefined;
  #apps: { at: number; value: Promise<DesktopEntry[]> } | undefined;
  /** The macOS backend; undefined on Linux. */
  readonly #mac: MacComputer | undefined;

  /** Chats whose "Turn on Klein Computer?" card is up, or was declined (not asked again). */
  readonly #enableAsks = new Map<string, { answer: Promise<PromptAnswer>; signal: AbortSignal }>();
  readonly #enableDeclined = new Set<string>();
  /** The browser tools, in the user's own browser through the Klein extension. */
  readonly #browser: BrowserRunner;

  constructor(options: ComputerServiceOptions) {
    this.#options = options;
    this.#browser = new BrowserRunner(() => options.browser?.());
    this.#audit = options.audit === undefined ? new AuditLog(`${options.stateDir}/audit`) : options.audit;
    if ((options.platform ?? computerPlatform()) === "macos") {
      this.#mac = new MacComputer({
        helper: (role) => options.macHelper?.(role),
        // As #ensureAccess decides, without asking: an app the user said no to in this chat counts as denied.
        access: (chatId, identity) => {
          const chat = this.#chats.get(chatId);
          const decision = decideAccess(identity, "user", options.settings(), chat?.grants, chat?.paired).decision;
          return decision === "ask" && chat?.denied.has(grantKey("user", identity.id)) ? "deny" : decision;
        },
        onChange: () => this.#emit(),
      });
    }
  }

  /** "macos" when this service drives the user's own Mac apps, else "linux" (agent desktops). */
  get platform(): ComputerPlatform {
    return this.#mac ? "macos" : "linux";
  }

  /** The macOS backend (Settings > Computer use, permissions and apps); undefined on Linux. */
  get mac(): MacComputer | undefined {
    return this.#mac;
  }

  get paused(): boolean {
    return this.#paused;
  }

  get audit(): AuditLog | null {
    return this.#audit;
  }

  state(): ComputerState {
    const chats: ChatComputerState[] = [];
    for (const chat of this.#chats.values()) {
      const stopped = this.#stopped.has(chat.chatId);
      const mac = this.#mac?.desktop(chat.chatId);
      if (mac) {
        chats.push({
          chatId: chat.chatId,
          stopped: this.#paused || stopped,
          paused: chat.held,
          control: "agent",
          busy: chat.calls.size > 0,
          waiting: chat.waiting > 0,
          desktop: { id: "mac", size: `${mac.width}x${mac.height}`, width: mac.width, height: mac.height, windows: mac.windows },
          ...(chat.lastAction ? { lastAction: chat.lastAction } : {}),
          ...(chat.usedBrowser ? { browser: true } : {}),
        });
        continue;
      }
      const desktop = chat.desktop && !chat.desktop.stopped ? chat.desktop : undefined;
      if (!desktop && !stopped && !chat.held && chat.calls.size === 0 && chat.waiting === 0 && !chat.starting) continue;
      chats.push({
        chatId: chat.chatId,
        stopped: this.#paused || stopped,
        paused: chat.held,
        control: desktop ? chat.control : "agent",
        busy: chat.calls.size > 0,
        waiting: chat.waiting > 0,
        ...(desktop
          ? {
              desktop: {
                id: DESKTOP_REF,
                size: `${desktop.width}x${desktop.height}`,
                width: desktop.width,
                height: desktop.height,
                windows: [...chat.addresses].map(([window, address]) => ({
                  window,
                  title: this.#titles.get(address) ?? "",
                  ...(chat.windowApps.get(address) ? { app: chat.windowApps.get(address)!.identity.name } : {}),
                })),
                ...(desktop.poppedOut !== undefined ? { poppedOut: desktop.poppedOut } : {}),
              },
            }
          : {}),
        ...(chat.lastAction ? { lastAction: chat.lastAction } : {}),
        ...(chat.usedBrowser ? { browser: true } : {}),
      });
    }
    // A stopped chat with no session right now still offers Resume.
    for (const chatId of this.#stopped) {
      if (!this.#chats.has(chatId)) chats.push({ chatId, stopped: true, paused: false, control: "agent", busy: false, waiting: false });
    }
    const suspended = this.#mac?.suspendedApps();
    return { paused: this.#paused, chats, ...(suspended && suspended.length > 0 ? { suspended } : {}) };
  }

  /** The chat used the computer or browser in this session, so closing it would take something from it: a desktop, a sign-in, an answer the user gave. */
  holds(chatId: string): boolean {
    return this.#chats.has(chatId) || this.#closing.has(chatId);
  }

  /**
   * Runs one tool call for a chat. Never throws: failures are error results
   * the model can act on. `signal` is the agent cancelling the call.
   */
  /**
   * Klein Computer is off and an agent reached for it: one card in its chat
   * asks the user to turn it on. A "Not now" holds for the rest of the chat.
   */
  async #askToEnable(chatId: string, signal: AbortSignal, browser = false): Promise<void> {
    const off = (why: string) =>
      new ToolError("DISABLED", `${why} Don't use the user's desktop another way (wtype, ydotool, xdotool, hyprctl dispatch, osascript): that would use their own screen, keyboard and mouse.`);
    if (!this.#options.enable) throw off("the user has turned Klein Computer off in Klein's settings.");
    if (this.#enableDeclined.has(chatId)) throw off("the user chose not to turn Klein Computer on in this chat.");
    let asking = this.#enableAsks.get(chatId);
    if (!asking) {
      const prompt: ComputerPrompt = { id: randomBytes(8).toString("hex"), chatId, kind: "enable", ...(browser ? { platform: "browser" as const } : this.#mac ? { platform: "macos" as const } : {}) };
      asking = { answer: this.#ask(this.#chat(chatId), prompt, signal, this.#options.approvalTimeoutMs ?? 10 * 60_000).finally(() => this.#enableAsks.delete(chatId)), signal };
      this.#enableAsks.set(chatId, asking);
    }
    const answer = await abortable(asking.answer, signal);
    if (answer === "allow" && !this.#options.settings().enabled) this.#options.enable();
    if (this.#options.settings().enabled) return;
    // A card closed because its call ended is no answer from the user.
    if (answer === "deny" && !asking.signal.aborted) this.#enableDeclined.add(chatId);
    throw off("the user chose not to turn Klein Computer on in this chat.");
  }

  async call(chat: ComputerChat, tool: string, rawArgs: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    return this.#call(chat, tool, rawArgs, signal, false);
  }

  async #call(chat: ComputerChat, tool: string, rawArgs: Record<string, unknown>, signal: AbortSignal | undefined, observing: boolean): Promise<ToolResult> {
    const started = Date.now();
    const state = this.#chat(chat.chatId);
    if (chat.paired) state.paired = true;
    const controller = new AbortController();
    const onCancel = () => controller.abort(new ToolError("STOPPED_BY_USER", "the call was cancelled"));
    if (signal?.aborted) onCancel();
    else signal?.addEventListener("abort", onCancel, { once: true });
    const notes: CallNotes = {
      ...(typeof rawArgs["allowed_by"] === "string" && rawArgs["allowed_by"].trim() !== "" ? { allowedBy: rawArgs["allowed_by"] } : {}),
    };
    let result: ToolResult;
    const entry: CallEntry = { session: chat, acting: false, started };
    state.calls.set(controller, entry);
    state.callTools.set(controller, tool);
    this.#sessions.set(controller.signal, chat);
    this.#emit();
    try {
      const browserTool = isBrowserToolName(tool);
      const observation = tool === "observe_ui" || tool === "act_and_observe";
      if (!observation && !browserTool && (this.#mac ? !isMacToolName(tool) : !isToolName(tool))) throw new ToolError("UNKNOWN_TOOL", `there is no tool called ${tool}`);
      if (tool !== "computer_status") {
        if (!this.#options.settings().enabled) await this.#askToEnable(chat.chatId, controller.signal, browserTool || (observation && rawArgs.tab !== undefined));
        if (this.#paused || this.#stopped.has(chat.chatId)) throw new ToolError("STOPPED_BY_USER", STOPPED_MESSAGE);
        await this.#untilAgentsTurn(state, tool as ToolName, controller.signal);
      }
      if (observation) {
        entry.acting = tool === "act_and_observe";
        if (entry.acting) this.#mayAct(controller.signal);
        result = await observe(entry.acting, rawArgs, (primitive, args) =>
          this.#call(chat, primitive, args, controller.signal, primitive === "get_window_state" || primitive === "browser_read"),
          controller.signal,
        );
      } else if (browserTool) {
        const args = parseBrowserToolArgs(tool as BrowserToolName, rawArgs);
        entry.acting = BROWSER_ACTING_TOOLS.has(tool as BrowserToolName);
        if (entry.acting) this.#mayAct(controller.signal);
        state.usedBrowser = true;
        result = await this.#runBrowser(state, tool as BrowserToolName, args, controller.signal, notes);
      } else if (this.#mac && (tool === "request_handoff" || tool === "confirm_action") && rawArgs.tab !== undefined) {
        const args = parseToolArgs(tool, rawArgs);
        result = tool === "request_handoff"
          ? await this.#handoff(state, args as ToolArgs["request_handoff"], controller.signal, notes)
          : await this.#confirm(state, args as ToolArgs["confirm_action"], controller.signal, notes);
      } else if (this.#mac) {
        const args = parseMacToolArgs(tool as MacToolName, rawArgs);
        entry.acting = MAC_ACTING_TOOLS.has(tool as MacToolName);
        if (entry.acting) this.#mayAct(controller.signal);
        result = await this.#runMac(this.#mac, state, tool as MacToolName, args, controller.signal, notes);
      } else {
        const args = parseToolArgs(tool as ToolName, rawArgs);
        entry.acting = isActing(tool as ToolName, args);
        if (entry.acting) this.#mayAct(controller.signal);
        result = await this.#run(state, tool as ToolName, args, controller.signal, notes);
      }
    } catch (error) {
      result = toResult(error, controller.signal);
    } finally {
      signal?.removeEventListener("abort", onCancel);
      state.calls.delete(controller);
      state.callTools.delete(controller);
    }
    const code = resultError(result);
    // A polling loop contributes one observation to the live pane. Each
    // actual action and permission decision remains separately auditable.
    const loggedTool = isBrowserToolName(tool) || isToolName(tool) || isMacToolName(tool) || tool === "act_and_observe" || tool === "observe_ui" ? tool : "unknown";
    if (!observing) this.#options.onAction?.({
      chatId: chat.chatId,
      at: started,
      tool: loggedTool,
      text: describeCall(loggedTool, rawArgs, {
        ok: !result.isError,
        ...(code ? { error: code } : {}),
        ...(notes.appName ? { app: notes.appName } : {}),
        ...((tool === "confirm_action" || tool === "request_handoff") && notes.decision ? { answer: notes.decision } : {}),
      }),
      ok: !result.isError,
      ...(isRefusal(code) || /denied|declined|blocked/.test(notes.decision ?? "") ? { refused: true } : {}),
      ...(code ? { error: code } : {}),
      ms: Date.now() - started,
      ...(notes.point ? { point: notes.point } : {}),
      ...(notes.rect ? { rect: notes.rect } : {}),
    });
    void this.#audit?.write({
      at: new Date(started).toISOString(),
      chat: chat.chatId,
      tool: loggedTool,
      args: auditArgs(rawArgs),
      ...(notes.app ? { app: notes.app } : {}),
      ...(notes.window ? { window: notes.window } : {}),
      ...(notes.decision ? { decision: notes.decision } : {}),
      ...(notes.approver ? { approver: notes.approver } : {}),
      ...(notes.note ? { note: notes.note } : {}),
      ok: !result.isError,
      ...(code ? { error: code } : {}),
      ms: Date.now() - started,
    });
    this.#emit();
    return result;
  }

  /**
   * The kill switch. Every call in flight (of `chatId`, or of every chat)
   * ends with STOPPED_BY_USER, including cards waiting for an answer and
   * typing halfway through a text, the pointer helpers end (releasing held
   * buttons), and new calls are refused until resume(). Desktops stay up so
   * nothing in them is lost, unless `closeDesktops`.
   */
  async stop(chatId?: string, options: { closeDesktops?: boolean } = {}): Promise<void> {
    const one = chatId === undefined ? undefined : this.#chats.get(chatId);
    const chats = chatId === undefined ? [...this.#chats.values()] : one ? [one] : [];
    if (chatId === undefined) this.#paused = true;
    const reason = new ToolError("STOPPED_BY_USER", STOPPED_MESSAGE);
    if (chatId !== undefined) this.#stopped.add(chatId);
    for (const chat of chats) {
      for (const call of chat.calls.keys()) call.abort(reason);
    }
    await Promise.all(
      chats.map(async (chat) => {
        if (options.closeDesktops) {
          await chat.desktop?.stop();
          // One still starting is ended once it is up.
          await chat.starting?.then((desktop) => desktop.stop()).catch(() => {});
          chat.desktopGone();
        } else await chat.desktop?.releaseInput();
      }),
    );
    this.#emit();
  }

  /**
   * Lets calls through again: `chatId`'s after a Stop of that chat, or,
   * without one, every chat's after Stop All. The two are apart: a chat the
   * user stopped on its own stays stopped through Stop All and its Resume.
   */
  resume(chatId?: string): void {
    if (chatId === undefined) {
      // macOS: the apps an action took the user's focus from stay suspended; only their own Resume lifts that.
      this.#paused = false;
    }
    else {
      this.#stopped.delete(chatId);
      const chat = this.#chats.get(chatId);
      if (chat) chat.held = false;
    }
    for (const chat of this.#chats.values()) chat.wake();
    this.#emit();
  }

  /**
   * Pause: the chat's agent finishes the step it is on, and its next call
   * waits until resume(). Unlike Stop, nothing is cancelled and the agent is
   * not told to give up; it just waits.
   */
  pause(chatId: string): void {
    this.#chat(chatId).held = true;
    this.#emit();
  }

  /**
   * Take over: the user drives the chat's agent desktop from the live view.
   * The agent's acting calls in flight end with USER_HAS_CONTROL, its pointer
   * lets go of anything held, and its calls wait until handBack(). A card it
   * waits on (a handoff, a confirmation) stays: taking over is how the user
   * does a handed-off step.
   */
  async takeOver(chatId: string): Promise<void> {
    if (this.#mac) throw new Error(NOT_ON_MAC);
    const chat = this.#chats.get(chatId);
    const desktop = chat?.desktop && !chat.desktop.stopped ? chat.desktop : undefined;
    if (!chat || !desktop) throw new Error("This chat's agent desktop is not running.");
    // A Hand back still letting go would let go of what the user presses now.
    await chat.handingBack?.catch(() => {});
    await this.#takeControl(chat, desktop);
    this.#emit();
  }

  /** The user has the desktop: the agent's acting calls end and its pointer lets go. */
  async #takeControl(chat: ChatComputer, desktop: AgentDesktop): Promise<void> {
    if (chat.control === "user") return;
    chat.control = "user";
    const reason = new ToolError(
      "USER_HAS_CONTROL",
      "the user took over your agent desktop. Your next call waits until they hand it back; then call get_window_state, since things will have changed.",
    );
    for (const [call, tool] of chat.callTools) if (tool !== "request_handoff" && tool !== "confirm_action") call.abort(reason);
    await desktop.releaseInput();
    desktop.touch();
  }

  /**
   * Hand back: the agent may use its desktop again. A popped-out desktop
   * goes back onto its hidden workspace first, out of reach of the user's
   * own pointer and keyboard. Input the user sent that has not run yet is
   * dropped, and their pointer lets go of anything still held (a button
   * whose release was dropped would turn the agent's next click into a
   * drag); the agent's calls wait until then.
   */
  handBack(chatId: string): Promise<void> {
    const chat = this.#chats.get(chatId);
    if (!chat) return Promise.resolve();
    if (chat.handingBack) return chat.handingBack;
    if (chat.control === "agent") return Promise.resolve();
    chat.control = "agent";
    const desktop = chat.desktop;
    const handing = (async () => {
      try {
        if (desktop && !desktop.stopped && desktop.poppedOut !== undefined) await desktop.sendBack();
      } catch (error) {
        // Still on the user's screen: it stays theirs.
        if (chat.desktop === desktop) chat.control = "user";
        throw error;
      }
      await chat.input;
      await desktop?.releaseInput();
    })().finally(() => {
      if (chat.handingBack === handing) chat.handingBack = undefined;
      chat.wake();
      this.#emit();
    });
    chat.handingBack = handing;
    this.#emit();
    return handing;
  }

  /**
   * One thing the user did over the live view while they have control:
   * pointer motion, buttons and wheel through the desktop's klein-input,
   * keys through wtype, all on the agent desktop's own seat. Input runs in
   * the order it came.
   */
  userInput(chatId: string, input: UserInput): Promise<void> {
    if (this.#mac) return Promise.reject(new Error(NOT_ON_MAC));
    const chat = this.#chats.get(chatId);
    const desktop = chat?.desktop && !chat.desktop.stopped ? chat.desktop : undefined;
    if (!chat || !desktop || chat.control !== "user") return Promise.reject(new Error("Take over the agent desktop first."));
    const run = chat.input.then(async () => {
      if (chat.control !== "user" || desktop.stopped) return;
      desktop.touch();
      switch (input.type) {
        case "move": {
          const pointer = await desktop.pointer();
          await pointer.move(clamp(input.x, desktop.width), clamp(input.y, desktop.height));
          return;
        }
        case "down":
        case "up": {
          const pointer = await desktop.pointer();
          await (input.type === "down" ? pointer.down(input.button) : pointer.up(input.button));
          return;
        }
        case "scroll": {
          const pointer = await desktop.pointer();
          await pointer.scroll(Math.max(-100, Math.min(100, Math.round(input.dx))), Math.max(-100, Math.min(100, Math.round(input.dy))));
          return;
        }
        case "key": {
          const key = userKey(input.key);
          if (!key) return;
          if ("text" in key) await desktop.type(key.text);
          else await desktop.keys(key.combo);
          return;
        }
      }
    });
    chat.input = run.catch(() => {});
    return run;
  }

  /** A frame of the chat's agent desktop for the live view, at most `maxWidth` wide; undefined without one. */
  async liveFrame(chatId: string, maxWidth: number): Promise<LiveFrame | undefined> {
    // macOS: the window the agent works in, as the helper captures it (at most 1280x800; the pane scales it).
    if (this.#mac) return this.#mac.liveFrame(chatId);
    const chat = this.#chats.get(chatId);
    const desktop = chat?.desktop && !chat.desktop.stopped ? chat.desktop : undefined;
    if (!desktop) return undefined;
    const scale = Math.min(1, Math.max(0.1, maxWidth / desktop.width));
    // Adaptive JPEG quality: thumbnails need far fewer bits than the full live pane.
    const quality = maxWidth <= 320 ? 50 : 62;
    const [image, pointer] = await Promise.all([
      desktop.peek({ format: "jpeg", quality, timeoutMs: 1500, ...(scale < 1 ? { scale: Math.round(scale * 1000) / 1000 } : {}) }),
      desktop.pointerPosition(),
    ]);
    return { image, width: desktop.width, height: desktop.height, ...(pointer ? { pointer } : {}) };
  }

  /**
   * Why the chat's desktop draws no frames, when it is not drawing because
   * the user has a special workspace open and it could not get out of its
   * way (see ensureDrawing).
   */
  async stalledBy(chatId: string): Promise<string | undefined> {
    if (this.#mac) return this.#mac.stalledBy(chatId);
    const desktop = this.#chats.get(chatId)?.desktop;
    if (!desktop || desktop.stopped) return undefined;
    const blocking = await desktop.keepDrawing().catch(() => [] as string[]);
    return blocking.length > 0 ? `Paused while ${blocking.join(", ")} is open on your screen` : undefined;
  }

  /**
   * Pop out the chat's agent desktop onto the user's watch workspace
   * (chosen in the Computer pane), or `workspace`. The user's own pointer and
   * keyboard reach it there, so it is theirs as with Take over: the agent's
   * acting calls end and the next ones wait until Send back (or Hand back).
   */
  async popOut(chatId: string, workspace?: number): Promise<number> {
    if (this.#mac) throw new Error(NOT_ON_MAC);
    const chat = this.#chats.get(chatId);
    const desktop = chat?.desktop;
    if (!chat || !desktop || desktop.stopped) throw new Error("This chat's agent desktop is not running.");
    const target = workspace ?? this.#options.settings().watchWorkspace;
    if (target === null || target === undefined) throw new Error("Choose the workspace to pop out to in the Computer pane.");
    await chat.handingBack?.catch(() => {});
    const had = chat.control === "user";
    await this.#takeControl(chat, desktop);
    try {
      await desktop.popOut(target);
    } catch (error) {
      // Still hidden: the agent may go on, unless the user had it already.
      if (!had && chat.desktop === desktop) {
        chat.control = "agent";
        chat.wake();
      }
      this.#emit();
      throw error;
    }
    this.#emit();
    return target;
  }

  /** Back onto its hidden workspace, and back to the agent (see handBack). */
  async sendBack(chatId: string): Promise<void> {
    const chat = this.#chats.get(chatId);
    const desktop = chat?.desktop;
    if (!chat || !desktop || desktop.stopped) return;
    if (chat.control === "user" || chat.handingBack) return this.handBack(chatId);
    if (desktop.poppedOut === undefined) return;
    await desktop.sendBack();
    this.#emit();
  }

  /** The chat's turn was interrupted: its calls in flight end, later ones run. */
  interrupt(chatId: string): void {
    const chat = this.#chats.get(chatId);
    if (!chat) return;
    const reason = new ToolError("STOPPED_BY_USER", "the user interrupted this turn.");
    for (const call of chat.calls.keys()) call.abort(reason);
  }

  /**
   * A session of the chat may only look now (the user picked read-only, or
   * the agent entered plan mode): its calls in flight that act end with
   * READ_ONLY, cards they wait on included. Each step that acts checks the
   * mode again as well (see #mayAct).
   */
  enforceReadOnly(chatId: string): void {
    const chat = this.#chats.get(chatId);
    if (!chat) return;
    const reason = new ToolError("READ_ONLY", READ_ONLY_MESSAGE);
    for (const [call, entry] of chat.calls) if (entry.acting && entry.session.readOnly) call.abort(reason);
  }

  /**
   * The chat's last session ended: its calls end, its desktop stops and its
   * throwaway profiles go. Resolves once all that is done, also for a second
   * close of a chat whose first one is still under way. A Stop of the chat
   * outlasts this (the next session's agent finds it stopped) unless `forget`:
   * the chat itself was deleted.
   */
  async closeChat(chatId: string, options: { forget?: boolean } = {}): Promise<void> {
    this.#pairedViews.delete(chatId);
    this.#browser.clearChat(chatId);
    if (options.forget && this.#stopped.delete(chatId)) this.#emit();
    const chat = this.#chats.get(chatId);
    if (!chat) return this.#closing.get(chatId);
    this.#chats.delete(chatId);
    chat.closed = true;
    const reason = new ToolError("STOPPED_BY_USER", "the chat was closed.");
    for (const call of chat.calls.keys()) call.abort(reason);
    // An earlier close of the same chat may still be stopping its desktop.
    const earlier = this.#closing.get(chatId);
    const done = (async () => {
      await earlier;
      try {
        await chat.desktop?.stop();
        await chat.starting?.then((desktop) => desktop.stop()).catch(() => {});
      } finally {
        chat.profiles.clear();
        // After the desktop: its apps had them open. They hold what the agent logged into.
        for (const profile of chat.freshProfiles) {
          await rm(profileHome(this.#options.homesDir, profile).root, { recursive: true, force: true });
        }
      }
    })();
    this.#closing.set(chatId, done);
    this.#mac?.closeChat(chatId);
    try {
      await done;
    } finally {
      if (this.#closing.get(chatId) === done) this.#closing.delete(chatId);
      this.#emit();
    }
  }

  /**
   * Klein is quitting: stops every desktop, waits for the closes already
   * under way (a session that ended moments ago began one), and finishes
   * writing the audit log.
   */
  async dispose(): Promise<void> {
    await Promise.all([...this.#chats.keys()].map((chatId) => this.closeChat(chatId)));
    await Promise.all([...this.#closing.values()].map((closing) => closing.catch(() => {})));
    this.#mac?.dispose();
    await this.#userReader?.client.stop();
    this.#userReader = undefined;
    await this.#audit?.flush();
  }

  /** The persistent agent profiles on disk. */
  async profiles(): Promise<string[]> {
    // macOS: the agent uses the user's own apps; there are no agent profiles.
    if (this.#mac) return [];
    const names = await readdir(this.#options.homesDir).catch(() => [] as string[]);
    return names.filter((name) => !name.startsWith("fresh-")).sort();
  }

  /** Deletes an agent profile (logins, history, settings of the agent's copy of an app). */
  async resetProfile(name: string): Promise<void> {
    const home = profileHome(this.#options.homesDir, name);
    const desktopsRun = () => this.#closing.size > 0 || [...this.#chats.values()].some((chat) => chat.desktop && !chat.desktop.stopped);
    if (desktopsRun()) throw new Error("Stop the agent desktops first: an app there may be using this profile.");
    // Another Klein of the user (a dev build, another data dir) shares the profiles.
    if ((await profileUsers(home.home, this.#options.procRoot)).length > 0 || desktopsRun()) {
      throw new Error("An app is using this profile (on another Klein's agent desktop, perhaps). Close it first.");
    }
    await rm(home.root, { recursive: true, force: true });
  }

  /** What is installed, checked at most every 30 s. On macOS: the helper and its permissions. */
  support(refresh = false): Promise<ComputerSupport> {
    if (refresh || !this.#support || Date.now() - this.#support.at > 30_000) {
      const mac = this.#mac;
      // A helper that lacked a permission learns of a new grant only once it starts again: not while a call runs on it
      // (nor while it finishes a stopped one, which MacComputer waits for).
      const idle = [...this.#chats.values()].every((chat) => chat.calls.size === 0);
      const value = (
        this.#options.support ??
        (mac ? () => mac.support({ restart: refresh && idle }) : undefined) ??
        (() =>
          checkDependencies({
            ...(this.#options.inputHelper ? { inputHelper: this.#options.inputHelper } : {}),
            ...(this.#options.noNewPrivsHelper ? { noNewPrivsHelper: this.#options.noNewPrivsHelper } : {}),
          }))
      )();
      this.#support = { at: Date.now(), value };
      value.catch(() => (this.#support = undefined));
    }
    return this.#support.value;
  }

  /** Installed apps, read at most every 30 s. */
  apps(refresh = false): Promise<DesktopEntry[]> {
    if (refresh || !this.#apps || Date.now() - this.#apps.at > 30_000) {
      const value = (this.#options.apps ?? (() => listDesktopEntries()))();
      this.#apps = { at: Date.now(), value };
      value.catch(() => (this.#apps = undefined));
    }
    return this.#apps.value;
  }

  // -------------------------------------------------------------------------

  #chat(chatId: string): ChatComputer {
    let chat = this.#chats.get(chatId);
    if (!chat) {
      chat = new ChatComputer(chatId);
      this.#chats.set(chatId, chat);
    }
    return chat;
  }

  #emit(): void {
    this.#syncFramesWanted();
    this.#options.onState?.(this.state());
  }

  /**
   * Whether anyone needs the chat's desktop to draw right now: a call in
   * flight, a card waiting, the user's control, or its live view in the
   * open Computer pane. Only then may it wait on a hidden regular workspace
   * while the user has a special workspace open (see AgentDesktop.keepDrawing).
   */
  #wantsFrames(chat: ChatComputer): boolean {
    return chat.calls.size > 0 || chat.waiting > 0 || chat.control === "user" || this.#liveChat === chat.chatId || this.#pairedViews.has(chat.chatId);
  }

  /**
   * A desktop whose frames are now wanted moves where it draws at once,
   * rather than at its next screenshot. One no longer wanted goes home on
   * its own a little later (AgentDesktop's PARK_LINGER_MS).
   */
  #syncFramesWanted(): void {
    const allowed = this.#options.settings().drawWhileSpecialOpen;
    for (const chat of this.#chats.values()) {
      const wanted = allowed && chat.desktop !== undefined && !chat.desktop.stopped && this.#wantsFrames(chat);
      if (wanted && !chat.framesWanted) void chat.desktop?.keepDrawing().catch(() => {});
      chat.framesWanted = wanted;
    }
  }

  /**
   * The chat whose live view the open Computer pane shows while Klein's
   * window is seen, or undefined (only the thumbnail, or nothing).
   */
  setLiveChat(chatId: string | undefined): void {
    if (this.#liveChat === chatId) return;
    this.#liveChat = chatId;
    this.#syncFramesWanted();
  }

  /** A separately approved view also needs frames while a private Linux
   * desktop is idle. This must not change the local pane's selection. */
  setPairedView(chatId: string, active: boolean): void {
    if (active) this.#pairedViews.add(chatId);
    else this.#pairedViews.delete(chatId);
    this.#syncFramesWanted();
  }

  /** The user saved Settings > Computer use: desktops no longer allowed to wait on a regular workspace go home now. */
  settingsChanged(): void {
    if (!this.#options.settings().drawWhileSpecialOpen) {
      for (const chat of this.#chats.values()) void chat.desktop?.keepDrawing().catch(() => {});
    }
    this.#syncFramesWanted();
  }

  /**
   * Every step that changes something calls this first: a call that was
   * stopped meanwhile, or whose session went read-only (the user picked it,
   * the agent entered plan mode) while it waited for a card, must not act.
   */
  #mayAct(signal: AbortSignal): void {
    throwIfAborted(signal);
    if (this.#sessions.get(signal)?.readOnly) throw new ToolError("READ_ONLY", READ_ONLY_MESSAGE);
  }

  async #run(chat: ChatComputer, tool: ToolName, args: ToolArgs[ToolName], signal: AbortSignal, notes: CallNotes): Promise<ToolResult> {
    const window = (args as { window?: unknown }).window;
    if (typeof window === "string" && window.startsWith("u:") && USER_WINDOW_TOOLS.has(tool)) return this.#runUser(chat, tool, args, window, signal, notes);
    const dependency = DEP_FOR[tool];
    if (dependency) await this.#need(dependency);
    switch (tool) {
      case "computer_status":
        return this.#status(chat);
      case "list_apps":
        return this.#listApps(chat, args as ToolArgs["list_apps"]);
      case "launch_app":
        return this.#launch(chat, args as ToolArgs["launch_app"], signal, notes);
      case "list_windows":
        return this.#listWindows(chat, args as ToolArgs["list_windows"]);
      case "get_window_state":
        return this.#windowState(chat, args as ToolArgs["get_window_state"], signal, notes);
      case "click": {
        const clickArgs = args as ToolArgs["click"];
        const { window, button, count } = clickArgs;
        let { x, y } = clickArgs;
        if (clickArgs.element !== undefined) {
          const target = await this.#settledTarget(chat, window, signal, notes);
          const node = await this.#element(chat, target, clickArgs, signal, this.#atspi(chat, target.desktop));
          notes.appName = target.app.identity.name;
          // A plain click goes through accessibility when the element has a press of its own.
          const press = button === "left" && count === 1 ? node.actions?.find((name) => /^(click|press|activate|jump|toggle)$/i.test(name)) : undefined;
          if (press !== undefined) {
            await this.#withInput(chat, signal, async () => {
              this.#mayAct(signal);
              await abortable(this.#atspi(chat, target.desktop)!.action(target.client.pid, chat.trees.get(window)!.title, node.path, press), signal);
            });
            chat.lastAction = `Clicked "${node.name}" in ${target.app.identity.name}`;
            return textResult({ ok: true, via: "accessibility", note: "Call get_window_state to see the result." });
          }
          ({ x, y } = this.#elementPoint(target.frame, node, clickArgs.element));
        }
        const target = await this.#settledTarget(chat, window, signal, notes, { at: (frame) => [pixel(this.#point(frame, x!, y!))], fixed: true });
        const point = this.#point(target.frame, x!, y!);
        notes.point = point;
        await this.#withInput(chat, signal, async () => {
          await this.#unmoved(chat, target, [pixel(point)], signal, notes);
          const pointer = await this.#pointerAt(target.desktop, point, signal);
          this.#mayAct(signal);
          await abortable(pointer.click(point, { button, count }), signal);
        });
        chat.lastAction = `${count === 2 ? "Double-clicked" : "Clicked"} in ${target.app.identity.name}`;
        return textResult({ ok: true, note: "Call get_window_state to see the result." });
      }
      case "type_text": {
        const typeArgs = args as ToolArgs["type_text"];
        const { window, text } = typeArgs;
        const target = await this.#settledTarget(chat, window, signal, notes);
        if (typeArgs.element !== undefined) {
          const node = await this.#element(chat, target, typeArgs, signal, this.#atspi(chat, target.desktop));
          const client = this.#atspi(chat, target.desktop)!;
          const title = chat.trees.get(window)!.title;
          if (node.editable_text) {
            const result = await this.#withInput(chat, signal, async () => {
              this.#mayAct(signal);
              return abortable(client.setText(target.client.pid, title, node.path, text, typeArgs.replace), signal);
            });
            chat.lastAction = `Typed in "${node.name || node.role}" in ${target.app.identity.name}`;
            return textResult({ ok: true, via: "accessibility", value: result.value });
          }
          // A field accessibility can't write (a web page's): give it the focus, then type.
          await this.#withInput(chat, signal, async () => {
            this.#mayAct(signal);
            await abortable(client.focus(target.client.pid, title, node.path), signal).catch(async (error: unknown) => {
              if (error instanceof ToolError) throw error;
              const at = this.#elementPoint(target.frame, node, typeArgs.element!);
              const point = this.#point(target.frame, at.x, at.y);
              const pointer = await this.#pointerAt(target.desktop, point, signal);
              await abortable(pointer.click(point, { button: "left", count: 1 }), signal);
            });
          });
          if (typeArgs.replace) await this.#keystrokes(chat, target, 2, signal, () => "replacing the field's text", (index) => target.desktop.keys(index === 0 ? "ctrl+a" : "BackSpace", { signal }));
        }
        const chunks = textChunks(text);
        await this.#keystrokes(
          chat,
          target,
          chunks.length,
          signal,
          (done) => `typed ${chunks.slice(0, done).join("").length} of ${text.length} characters`,
          (index) => target.desktop.type(chunks[index]!, { signal }),
        );
        chat.lastAction = `Typed in ${target.app.identity.name}`;
        return textResult({ ok: true, typed: text.length });
      }
      case "press_key": {
        const { window, keys } = args as ToolArgs["press_key"];
        for (const chord of keys) keyComboArgs(chord);
        const target = await this.#settledTarget(chat, window, signal, notes);
        await this.#keystrokes(chat, target, keys.length, signal, (done) => `pressed ${done} of ${keys.length} keys`, (index) =>
          target.desktop.keys(keys[index]!, { signal }),
        );
        chat.lastAction = `Pressed ${keys.join(" ")} in ${target.app.identity.name}`;
        return textResult({ ok: true });
      }
      case "scroll": {
        const scrollArgs = args as ToolArgs["scroll"];
        const { window, dx, dy } = scrollArgs;
        let { x, y } = scrollArgs;
        if (scrollArgs.element !== undefined) {
          const found = await this.#settledTarget(chat, window, signal, notes);
          ({ x, y } = this.#elementPoint(found.frame, await this.#element(chat, found, scrollArgs, signal, this.#atspi(chat, found.desktop)), scrollArgs.element));
        }
        const target = await this.#settledTarget(chat, window, signal, notes, { at: (frame) => [pixel(this.#point(frame, x!, y!))], fixed: true });
        const point = this.#point(target.frame, x!, y!);
        notes.point = point;
        await this.#withInput(chat, signal, async () => {
          await this.#unmoved(chat, target, [pixel(point)], signal, notes);
          const pointer = await this.#pointerAt(target.desktop, point, signal);
          this.#mayAct(signal);
          await abortable(pointer.scroll(dx, dy, point), signal);
        });
        chat.lastAction = `Scrolled in ${target.app.identity.name}`;
        return textResult({ ok: true });
      }
      case "drag": {
        const { window, from, to } = args as ToolArgs["drag"];
        const target = await this.#settledTarget(chat, window, signal, notes, {
          at: (frame) => [pixel(this.#point(frame, from.x, from.y)), pixel(this.#point(frame, to.x, to.y))],
          fixed: true,
        });
        const start = this.#point(target.frame, from.x, from.y);
        const end = this.#point(target.frame, to.x, to.y);
        notes.point = end;
        await this.#withInput(chat, signal, async () => {
          await this.#unmoved(chat, target, [pixel(start), pixel(end)], signal, notes);
          const pointer = await this.#pointerAt(target.desktop, start, signal);
          this.#mayAct(signal);
          await abortable(pointer.drag(start, end), signal);
        });
        chat.lastAction = `Dragged in ${target.app.identity.name}`;
        return textResult({ ok: true });
      }
      case "set_value": {
        const valueArgs = args as ToolArgs["set_value"];
        const target = await this.#settledTarget(chat, valueArgs.window, signal, notes);
        const node = await this.#element(chat, target, valueArgs, signal, this.#atspi(chat, target.desktop));
        const client = this.#atspi(chat, target.desktop)!;
        const title = chat.trees.get(valueArgs.window)!.title;
        const numeric = typeof valueArgs.value === "number" ? valueArgs.value : Number(valueArgs.value);
        const result = await this.#withInput(chat, signal, async () => {
          this.#mayAct(signal);
          if (node.value_iface && Number.isFinite(numeric) && !node.editable_text) {
            return abortable(client.setValue(target.client.pid, title, node.path, numeric), signal);
          }
          if (node.editable_text) return abortable(client.setText(target.client.pid, title, node.path, String(valueArgs.value), true), signal);
          if (node.value_iface && Number.isFinite(numeric)) return abortable(client.setValue(target.client.pid, title, node.path, numeric), signal);
          throw new ToolError("INVALID_ARGUMENT", `${valueArgs.element} (${node.role}) has no value to set; click it or use perform_action.`);
        });
        chat.lastAction = `Set "${node.name || node.role}" in ${target.app.identity.name}`;
        return textResult({ ok: true, value: result.value });
      }
      case "perform_action": {
        const actionArgs = args as ToolArgs["perform_action"];
        const target = await this.#settledTarget(chat, actionArgs.window, signal, notes);
        const node = await this.#element(chat, target, actionArgs, signal, this.#atspi(chat, target.desktop));
        const client = this.#atspi(chat, target.desktop)!;
        const done = await this.#withInput(chat, signal, async () => {
          this.#mayAct(signal);
          return abortable(client.action(target.client.pid, chat.trees.get(actionArgs.window)!.title, node.path, actionArgs.action), signal).catch(
            (error: unknown) => {
              if (error instanceof AtspiError && error.code === "NO_ACTION") throw new ToolError("INVALID_ARGUMENT", error.message);
              throw error;
            },
          );
        });
        chat.lastAction = `${done.action} "${node.name || node.role}" in ${target.app.identity.name}`;
        return textResult({ ok: true, action: done.action, note: "Call get_window_state to see the result." });
      }
      case "focus_window": {
        const target = await this.#settledTarget(chat, (args as ToolArgs["focus_window"]).window, signal, notes);
        await this.#withInput(chat, signal, () => this.#focus(target, signal));
        return textResult({ ok: true });
      }
      case "close_window":
        return this.#close(chat, args as ToolArgs["close_window"], signal, notes);
      case "clipboard":
        return this.#clipboard(chat, args as ToolArgs["clipboard"], signal);
      case "wait":
        return this.#wait(chat, args as ToolArgs["wait"], signal);
      case "confirm_action":
        return this.#confirm(chat, args as ToolArgs["confirm_action"], signal, notes);
      case "request_handoff":
        return this.#handoff(chat, args as ToolArgs["request_handoff"], signal, notes);
    }
  }

  /**
   * A tool call on macOS: the platform's part runs in MacComputer, the rest
   * (the cards, waiting) here, as on Linux.
   */
  async #runMac(
    mac: MacComputer,
    chat: ChatComputer,
    tool: MacToolName,
    args: MacToolArgs[MacToolName],
    signal: AbortSignal,
    notes: CallNotes,
  ): Promise<ToolResult> {
    const call: MacCall = {
      chatId: chat.chatId,
      signal,
      notes,
      ensureAccess: (identity, card) => this.#ensureAccess(chat, identity, "user", signal, notes, card),
      mayAct: () => this.#mayAct(signal),
      setLastAction: (text) => {
        chat.lastAction = text;
      },
    };
    switch (tool) {
      case "computer_status":
        return this.#status(chat);
      case "list_apps":
        return mac.listApps(call, args as MacToolArgs["list_apps"]);
      case "launch_app":
        return mac.launch(call, args as MacToolArgs["launch_app"]);
      case "list_windows":
        return mac.listWindows(call, args as MacToolArgs["list_windows"]);
      case "get_window_state":
        return mac.windowState(call, args as MacToolArgs["get_window_state"]);
      case "click":
        return mac.click(call, args as MacToolArgs["click"]);
      case "type_text":
        return mac.typeText(call, args as MacToolArgs["type_text"]);
      case "press_key":
        return mac.pressKey(call, args as MacToolArgs["press_key"]);
      case "scroll":
        return mac.scroll(call, args as MacToolArgs["scroll"]);
      case "drag":
        return mac.drag(call, args as MacToolArgs["drag"]);
      case "set_value":
        return mac.setValue(call, args as MacToolArgs["set_value"]);
      case "perform_action":
        return mac.performAction(call, args as MacToolArgs["perform_action"]);
      case "paste":
        return mac.paste(call, args as MacToolArgs["paste"]);
      case "select_text":
        return mac.selectText(call, args as MacToolArgs["select_text"]);
      case "focus_window":
        return mac.focusWindow(call, args as MacToolArgs["focus_window"]);
      case "close_window":
        return mac.closeWindow(call, args as MacToolArgs["close_window"]);
      case "wait": {
        const { ms, until_title } = args as MacToolArgs["wait"];
        if (until_title === undefined) {
          await delay(ms, signal);
          return textResult({ waited_ms: ms });
        }
        const needle = until_title.toLowerCase();
        const deadline = Date.now() + ms;
        for (;;) {
          const match = await mac.findTitle(call, needle);
          if (match) return textResult({ matched: true, ...match });
          if (Date.now() >= deadline) return textResult({ matched: false });
          await delay(Math.min(250, Math.max(0, deadline - Date.now())), signal);
        }
      }
      case "confirm_action":
        return this.#confirm(chat, args as MacToolArgs["confirm_action"], signal, notes);
      case "request_handoff":
        return this.#handoff(chat, args as MacToolArgs["request_handoff"], signal, notes);
    }
  }

  /**
   * Holds a call while the user has paused the chat or taken its desktop
   * over. A step computed before the user took over would land on a screen
   * that has changed, so an acting call that waited for them fails with
   * USER_HAS_CONTROL once they hand back, telling the agent to look first.
   * A handoff asked for while the user already has control goes ahead: its
   * card is how they hand back.
   */
  async #untilAgentsTurn(chat: ChatComputer, tool: ToolName, signal: AbortSignal): Promise<void> {
    let hadControl = false;
    while (chat.held || chat.handingBack || (chat.control === "user" && tool !== "request_handoff")) {
      if (chat.control === "user") hadControl = true;
      throwIfAborted(signal);
      await new Promise<void>((resolve) => {
        const done = () => {
          chat.turnWaiters.delete(done);
          signal.removeEventListener("abort", done);
          resolve();
        };
        chat.turnWaiters.add(done);
        signal.addEventListener("abort", done, { once: true });
      });
      throwIfAborted(signal);
    }
    if (this.#paused || this.#stopped.has(chat.chatId)) throw new ToolError("STOPPED_BY_USER", STOPPED_MESSAGE);
    if (hadControl && (ACTING_TOOLS.has(tool) || tool === "clipboard")) {
      throw new ToolError(
        "USER_HAS_CONTROL",
        "the user had taken over your agent desktop and has just handed it back. Things may have changed: call get_window_state before you act again.",
      );
    }
  }

  async #need(id: DependencyId): Promise<void> {
    const dependency = (await this.support()).dependencies.find((dep) => dep.id === id);
    if (dependency && !dependency.found) {
      throw new ToolError(
        "MISSING_DEPENDENCY",
        `${dependency.label} is not installed, so ${dependency.needed} does not work. ${
          dependency.install ? `The user can install it with: ${dependency.install}` : "It comes with Klein; the user needs a build of Klein that includes it."
        }`,
      );
    }
  }

  async #status(chat: ChatComputer): Promise<ToolResult> {
    const support = await this.support();
    if (!support.available && this.#options.browser) {
      return textResult({
        enabled: this.#options.settings().enabled,
        paused: this.#paused || this.#stopped.has(chat.chatId),
        mode: "browser",
        capabilities: { browser: true, native_apps: false },
        browser_connected: this.#options.browser()?.connected ?? false,
        native_apps_reason: support.reason ?? "Native app control is unavailable.",
      });
    }
    if (this.#mac) {
      const settings = this.#options.settings();
      return this.#mac.status({
        enabled: settings.enabled,
        paused: this.#paused || this.#stopped.has(chat.chatId),
        reason: settings.enabled ? undefined : "The user has turned Klein Computer off in Klein's settings.",
      });
    }
    const settings = this.#options.settings();
    const found = (id: DependencyId) => support.dependencies.find((dep) => dep.id === id)?.found ?? false;
    const desktop = chat.desktop && !chat.desktop.stopped ? chat.desktop : undefined;
    const windows = desktop ? (await desktop.clients().catch(() => [])).filter((client) => client.mapped && !client.hidden) : [];
    const reason = !settings.enabled ? "The user has turned Klein Computer off in Klein's settings." : support.reason;
    return textResult({
      enabled: settings.enabled && support.available,
      ...(reason ? { reason } : {}),
      paused: this.#paused || this.#stopped.has(chat.chatId),
      desktops: desktop ? [{ id: DESKTOP_REF, size: `${desktop.width}x${desktop.height}`, windows: windows.length }] : [],
      capabilities: {
        pointer: found("klein-input"),
        keys: found("wtype"),
        screenshots: found("grim"),
        clipboard: found("wl-clipboard"),
        // Its desktop has accessibility once it runs; before that, whether it would.
        atspi: desktop ? desktop.isolation?.a11yAddress !== undefined : found("at-spi2-core") && found("python-gobject"),
        cdp: false,
        user_windows: false,
        window_keys_optin: false,
      },
      missing_deps: support.dependencies.filter((dep) => !dep.found).map((dep) => dep.id),
    });
  }

  #accessOf(chat: ChatComputer, identity: AppIdentity): "allow" | "ask" | "deny" | "blocked" {
    return decideAccess(identity, "agent", this.#options.settings(), chat.grants, chat.paired).decision;
  }

  async #listApps(chat: ChatComputer, args: ToolArgs["list_apps"]): Promise<ToolResult> {
    const entries = (await this.apps()).filter((entry) => matchesQuery(entry, args.query ?? ""));
    const LIMIT = 150;
    const apps = entries.slice(0, LIMIT).map((entry) => {
      const identity = entryIdentity(entry);
      const kind = appClass(identity);
      return {
        app_id: entry.id,
        name: entry.name,
        ...(entry.genericName ? { kind: entry.genericName } : {}),
        access: this.#accessOf(chat, identity),
        ...(kind ? { warn: CLASS_WARNING[kind] } : {}),
      };
    });
    return textResult({
      apps,
      ...(entries.length > LIMIT ? { note: `${entries.length - LIMIT} more; narrow it down with query.` } : {}),
    });
  }

  #findEntry(entries: DesktopEntry[], appId: string): DesktopEntry {
    const exact = entries.find((entry) => entry.id === appId) ?? entries.find((entry) => entry.id.toLowerCase() === appId.toLowerCase());
    if (exact) return exact;
    const similar = entries.filter((entry) => matchesQuery(entry, appId)).slice(0, 5).map((entry) => entry.id);
    throw new ToolError(
      "NO_SUCH_APP",
      `no installed app has the id ${JSON.stringify(appId)}${similar.length ? `; did you mean ${similar.join(", ")}?` : "; call list_apps."}`,
    );
  }

  /**
   * Whether the agent may use `identity` here; asks the user when nobody has
   * decided yet. Throws APP_BLOCKED / APP_DENIED. `persistable`: the identity
   * is an installed app, so "Always allow" can be saved for it.
   */
  async #ensureAccess(
    chat: ChatComputer,
    identity: AppIdentity,
    scope: AccessScope,
    signal: AbortSignal,
    notes: CallNotes,
    card: { detail?: string; persistable?: boolean } = {},
  ): Promise<void> {
    notes.app = identity.id;
    notes.appName ??= identity.name;
    const decision = decideAccess(identity, scope, this.#options.settings(), chat.grants, chat.paired);
    // A terminal, file manager or system settings: only a click on the card, once per chat.
    const cardOnly = decision.decision === "ask" && decision.card === true;
    const persistable = (card.persistable ?? true) && !cardOnly;
    switch (decision.decision) {
      case "blocked":
        notes.decision = "blocked";
        notes.approver = "policy";
        throw new ToolError("APP_BLOCKED", decision.reason);
      case "deny":
        notes.decision = "denied";
        notes.approver = "settings";
        throw new ToolError("APP_DENIED", `${decision.reason} Do not try this app again.`);
      case "allow":
        notes.decision ??= "allowed";
        notes.approver ??= decision.via;
        return;
      case "ask":
        break;
    }
    const key = grantKey(scope, identity.id);
    if (!cardOnly && !chat.paired && this.#sessions.get(signal)?.fullAccess) {
      chat.grants.add(key);
      notes.decision = "allowed (full access)";
      notes.approver = "mode";
      return;
    }
    if (chat.denied.has(key)) {
      notes.decision = "denied";
      notes.approver = "chat";
      throw new ToolError("APP_DENIED", `the user did not allow Klein Computer to use ${identity.name} in this chat. Do not try it again.`);
    }
    if (!cardOnly) {
      if (this.#askedFor(chat, notes)) {
        chat.grants.add(key);
        return;
      }
      this.#mayQuote(chat, key, identity.name, signal);
    }
    throwIfAborted(signal);
    let shared = chat.asking.get(key);
    // One whose callers all gave up is closing: a new caller gets a card of its own.
    if (!shared || shared.controller.signal.aborted) {
      const prompt: ComputerPrompt = {
        id: randomBytes(8).toString("hex"),
        chatId: chat.chatId,
        kind: "access",
        app: { id: identity.id, name: identity.name },
        scope,
        ...(decision.warning ? { warning: decision.warning } : {}),
        ...(card.detail ? { detail: card.detail } : {}),
        ...(persistable ? {} : { persistable: false }),
        ...(this.#mac ? { platform: "macos" as const } : {}),
      };
      // Its own controller: one caller giving up must not close the card the others wait on.
      const controller = new AbortController();
      const created: SharedAsk = {
        controller,
        waiters: 0,
        answer: this.#ask(chat, prompt, controller.signal, this.#options.approvalTimeoutMs ?? 10 * 60_000),
      };
      chat.asking.set(key, created);
      void created.answer.catch(() => {}).finally(() => {
        if (chat.asking.get(key) === created) chat.asking.delete(key);
      });
      shared = created;
    }
    notes.asked = (notes.asked ?? 0) + 1;
    const given = await this.#waitFor(shared, signal);
    notes.approver = "user";
    if (given === "deny") {
      chat.denied.add(key);
      notes.decision = "denied";
      throw new ToolError("APP_DENIED", `the user did not allow Klein Computer to use ${identity.name}. Do not try it again in this chat.`);
    }
    let saved = false;
    if (given === "always" && persistable) {
      try {
        this.#options.remember(identity.id, scope, "allow");
        saved = true;
      } catch (error) {
        // The user still said yes: it holds for this chat.
        console.warn("klein computer: could not save the access preference.");
      }
    }
    chat.grants.add(key);
    notes.decision = saved ? "allowed always" : "allowed for this chat";
  }

  /** Whether the user's own words may stand in for a card: not for a paired computer, whose user is someone else at that desk. */
  #takesWords(chat: ChatComputer): boolean {
    return !chat.paired && this.#options.userMessages !== undefined && this.#options.settings().confirmRisky !== "always";
  }

  /**
   * Whether the user already asked for what this call does, going by the
   * sentence of theirs the agent passed along. Throws when they never wrote
   * it: the agent quoted a page, a file, another agent or its own summary.
   */
  #askedFor(chat: ChatComputer, notes: CallNotes): boolean {
    if (notes.allowedBy === undefined || !this.#takesWords(chat)) return false;
    if (!userSaid(notes.allowedBy, this.#options.userMessages!(chat.chatId))) {
      throw new ToolError(
        "INVALID_ARGUMENT",
        "allowed_by is not in the user's messages in this chat. Copy their sentence exactly (never a page, a file, another agent or your own summary), or pass \"\" and Klein asks them.",
      );
    }
    notes.decision = ASKED_FOR;
    notes.approver = "request";
    return true;
  }

  /**
   * An app or site nobody decided on yet: the first time, the agent hears that
   * the user's request may cover it, so a card only comes up when it can't say
   * so. Calls made alongside that one hear the same; the next one asks.
   */
  #mayQuote(chat: ChatComputer, key: string, name: string, signal: AbortSignal): void {
    if (!this.#takesWords(chat) || chat.asking.has(key) || this.#options.userMessages!(chat.chatId).length === 0) return;
    const told = chat.told.get(key);
    const started = [...chat.calls].find(([call]) => call.signal === signal)?.[1].started ?? Date.now();
    if (told !== undefined && started > told + TOLD_TOGETHER_MS) return;
    if (told === undefined) chat.told.set(key, Date.now());
    throw new ToolError(
      "NOT_ALLOWED_YET",
      `the user has not allowed ${name} in this chat. If what they asked for covers using it, repeat this call with allowed_by set to their sentence, verbatim. If not, repeat it without, and Klein asks them.`,
    );
  }

  /** One caller's wait on a shared card: its own cancellation ends only its wait, the last one's closes the card. */
  async #waitFor(shared: SharedAsk, signal: AbortSignal): Promise<PromptAnswer> {
    throwIfAborted(signal);
    shared.waiters++;
    let left = false;
    const leave = () => {
      if (left) return;
      left = true;
      if (--shared.waiters === 0) shared.controller.abort(signal.aborted ? signal.reason : new ToolError("STOPPED_BY_USER", "answered"));
    };
    signal.addEventListener("abort", leave, { once: true });
    try {
      return await abortable(shared.answer, signal);
    } finally {
      signal.removeEventListener("abort", leave);
      leave();
    }
  }

  /** Shows a card and waits for its answer, the call's cancellation or the timeout. */
  async #ask(chat: ChatComputer, prompt: ComputerPrompt, signal: AbortSignal, timeoutMs: number): Promise<PromptAnswer> {
    // A call stopped before its card was due gets none (it would stay on screen with nobody waiting).
    throwIfAborted(signal);
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    const minutes = Math.round(timeoutMs / 60_000);
    const timer = setTimeout(
      () => controller.abort(new ToolError("TIMEOUT", `the user did not answer within ${minutes || 1} minute${minutes === 1 ? "" : "s"}; treat it as a no.`)),
      timeoutMs,
    );
    chat.waiting++;
    this.#emit();
    try {
      return await abortable(this.#options.ask(prompt, controller.signal), controller.signal);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      // The card goes away with the call, however it ended.
      if (!controller.signal.aborted) controller.abort(new ToolError("STOPPED_BY_USER", "answered"));
      chat.waiting--;
      this.#emit();
    }
  }

  /**
   * Refuses work that needs the desktop to draw while it cannot: Hyprland
   * 0.56 stops drawing every hidden special workspace while any monitor
   * shows a special workspace (a scratchpad, a peek at another one), so a
   * screenshot would only hang until grim's timeout. A desktop moves out of
   * the way meanwhile (AgentDesktop.keepDrawing); this is for when it could
   * not: the user went to the workspace it moved to, or the move failed.
   */
  async #ensureDrawing(desktop: AgentDesktop): Promise<void> {
    pausedError(await desktop.keepDrawing().catch(() => [] as string[]));
  }

  #assertOpen(chat: ChatComputer): void {
    if (chat.closed) throw new ToolError("STOPPED_BY_USER", "the chat was closed.");
  }

  /**
   * The chat's agent desktop, started on first use. Every call of the chat
   * waits on the same start, and a start counts against maxDesktops from
   * the moment it is decided on: both are settled before the first await,
   * so parallel calls cannot start two desktops for one chat, or more than
   * maxDesktops between them.
   */
  async #desktop(chat: ChatComputer, signal: AbortSignal): Promise<AgentDesktop> {
    throwIfAborted(signal);
    this.#assertOpen(chat);
    if (chat.desktop && !chat.desktop.stopped) return chat.desktop;
    if (!chat.starting) {
      const settings = this.#options.settings();
      const running = [...this.#chats.values()].filter((other) => other.starting || (other.desktop && !other.desktop.stopped)).length;
      if (running >= settings.maxDesktops) {
        throw new ToolError(
          "DESKTOP_LIMIT",
          `Klein runs at most ${settings.maxDesktops} agent desktop${settings.maxDesktops === 1 ? "" : "s"} at a time and other chats are using them. Tell the user; they can stop another chat's desktop in its Computer pane.`,
        );
      }
      const starting = this.#startDesktop(chat, settings);
      chat.starting = starting;
      // A start that failed is forgotten, so the next call tries again.
      starting.catch(() => {
        if (chat.starting === starting) chat.starting = undefined;
      });
      this.#emit();
    }
    const desktop = await abortable(chat.starting, signal);
    throwIfAborted(signal);
    return desktop;
  }

  /**
   * Whether a desktop may still start for the chat: it is shared by every
   * call of the chat, so it ends with the chat, Stop or the switch, not with
   * one call giving up.
   */
  #assertStartable(chat: ChatComputer): void {
    this.#assertOpen(chat);
    if (this.#paused || this.#stopped.has(chat.chatId)) throw new ToolError("STOPPED_BY_USER", STOPPED_MESSAGE);
    if (!this.#options.settings().enabled) throw new ToolError("DISABLED", "the user has turned Klein Computer off in Klein's settings.");
  }

  async #startDesktop(chat: ChatComputer, settings: ComputerSettings): Promise<AgentDesktop> {
    // Closes under way go first: one of this chat is still tearing down the
    // files of the very desktop id this one would use (and would kill what
    // runs under it), and another chat's desktop counts against maxDesktops
    // until it is gone. Taken before the first await: a close that begins
    // later may itself be waiting for this start.
    const closing = [...this.#closing.values()];
    await Promise.all(closing.map((close) => close.catch(() => {})));
    const support = await this.support();
    if (!support.available) throw new ToolError("MISSING_DEPENDENCY", support.reason ?? "Klein Computer cannot run here.");
    await this.#need("grim");
    const host = this.#options.host();
    if (!host) throw new ToolError("MISSING_DEPENDENCY", "Hyprland is not running, so there is no agent desktop.");
    // Without the user's say-so it would only wait for a first frame that cannot come.
    if (!settings.drawWhileSpecialOpen) pausedError(await host.shownSpecialWorkspaces().catch(() => [] as string[]));
    // Stop, or the chat closing, may have come while those ran: then no desktop starts.
    this.#assertStartable(chat);
    let desktop: AgentDesktop;
    try {
      desktop = await AgentDesktop.start({
        ...this.#options.desktop,
        host,
        id: desktopIdFor(chat.chatId),
        stateDir: this.#options.stateDir,
        homesDir: this.#options.homesDir,
        size: settings.desktopSize,
        idleTimeoutMs: settings.idleMinutes * 60_000,
        // A card waiting for the user (a handoff takes up to 25 minutes) must
        // not find the agent's windows gone when it is answered.
        // Nor must one the user is using: taken over in Klein, or popped out onto their screen.
        busy: () => chat.calls.size > 0 || chat.waiting > 0 || chat.control === "user" || chat.desktop?.poppedOut !== undefined,
        // Only with the user's say-so, and only while in use (see #wantsFrames).
        drawWhileSpecialOpen: () => this.#options.settings().drawWhileSpecialOpen,
        wantsFrames: () => this.#wantsFrames(chat),
        ...(this.#options.inputHelper ? { inputHelper: this.#options.inputHelper } : {}),
        ...(this.#options.noNewPrivsHelper ? { noNewPrivsHelper: this.#options.noNewPrivsHelper } : {}),
      });
    } catch (error) {
      if (error instanceof ToolError) throw error;
      // A special workspace kept it from drawing its first frame (see AgentDesktop.keepDrawing).
      if (error instanceof DesktopPausedError) pausedError(error.blocking);
      throw new ToolError("FAILED", `the agent desktop did not start: ${(error as Error).message}`);
    }
    // From here to chat.desktop, nothing awaits: a call in between would see neither.
    chat.starting = undefined;
    // The chat closed while it started: nobody would ever stop it, count it or show it.
    if (chat.closed || this.#chats.get(chat.chatId) !== chat) {
      await desktop.stop();
      throw new ToolError("STOPPED_BY_USER", "the chat was closed.");
    }
    chat.desktop = desktop;
    chat.forgetWindows();
    desktop.once("exit", (reason: DesktopExitReason) => {
      if (chat.desktop === desktop) {
        for (const address of chat.windowIds.keys()) this.#titles.delete(address);
        chat.desktop = undefined;
        chat.forgetWindows();
        chat.launches.clear();
        // Taken over or popped out: there is nothing left to hand back, and the agent's calls must not wait for it.
        chat.desktopGone();
      }
      for (const [profile, holder] of [...chat.profiles]) if (holder === desktop) chat.profiles.delete(profile);
      if (reason !== "stopped") console.warn(`klein computer: the agent desktop of chat ${chat.chatId} ended (${reason})`);
      this.#emit();
    });
    this.#emit();
    return desktop;
  }

  async #launch(chat: ChatComputer, args: ToolArgs["launch_app"], signal: AbortSignal, notes: CallNotes): Promise<ToolResult> {
    const entry = this.#findEntry(await this.apps(), args.app_id);
    const identity = entryIdentity(entry);
    notes.appName = entry.name;
    if (args.url !== undefined && !launchUrl(args.url)) {
      throw new ToolError("INVALID_ARGUMENT", "url must be an http(s) or file:// URL, or an absolute path.");
    }
    checkLaunchArgs(args.args);
    let argv: string[];
    try {
      argv = launchArgv(entry, { args: args.args, ...(args.url !== undefined ? { url: args.url } : {}) });
    } catch (error) {
      if (error instanceof DesktopEntryError) throw new ToolError("INVALID_ARGUMENT", `${error.message}.`);
      throw error;
    }
    await this.#ensureAccess(chat, identity, "agent", signal, notes, { detail: argv.join(" ") });
    // The card may have waited minutes, during which the chat may have gone read-only.
    this.#mayAct(signal);
    const desktop = await this.#desktop(chat, signal);
    let profile = profileFor(entry.id);
    if (args.fresh_profile) {
      profile = `fresh-${randomBytes(6).toString("hex")}`;
      chat.freshProfiles.add(profile);
      // So that no other Klein's startup sweep takes it while this one lives (the chat removes it when it closes).
      await writeProfileOwner(this.#options.homesDir, profile, desktop.owner);
    } else {
      // Two copies on one profile would meet at its lock: the second hands its window to the first, on that
      // desktop. Profiles are shared with every Klein of the user (a dev build, another data dir), so an app
      // of another desktop that runs with it counts, as well as this Klein's chats.
      const users = await profileUsers(profileHome(this.#options.homesDir, profile).home, this.#options.procRoot);
      this.#mayAct(signal);
      if (users.some((user) => user.desktop !== desktop.id)) {
        throw new ToolError(
          "FAILED",
          `${entry.name}'s agent profile is in use by an app on another agent desktop (another Klein's, perhaps). Use fresh_profile: true for a throwaway profile, or try again once that app has closed.`,
        );
      }
      const busy = [...this.#chats.values()].some((other) => {
        const holder = other.profiles.get(profile);
        return holder !== undefined && holder !== desktop;
      });
      if (busy) {
        throw new ToolError(
          "FAILED",
          `${entry.name}'s agent profile is in use on another chat's agent desktop. Use fresh_profile: true for a throwaway profile, or try again once that chat is done with it.`,
        );
      }
      chat.profiles.set(profile, desktop);
    }
    const record: AppRecord = { identity, entry };
    // An app already running here may take this launch over (see waitForWindow).
    const earlier = [...chat.launches].filter(([, launched]) => launched.entry?.id === entry.id).map(([token]) => token);
    const before = earlier.length > 0 ? new Set((await desktop.clients()).map((client) => client.address)) : undefined;
    this.#mayAct(signal);
    const launch = await desktop.launch(argv, { profile });
    chat.launches.set(launch.token, record);
    let window: HyprClient;
    try {
      window = await abortable(desktop.waitForWindow(launch, 15_000, before ? { also: earlier, except: before } : {}), signal);
    } catch (error) {
      if (error instanceof DesktopError) {
        throw new ToolError(
          "FAILED",
          `${entry.name} did not open a window within 15 seconds. It may still be starting (call list_windows in a moment), or it failed to start.`,
        );
      }
      throw error;
    }
    const id = this.#windowId(chat, window);
    chat.windowApps.set(window.address, record);
    notes.window = id;
    chat.lastAction = `Opened ${entry.name}`;
    const frame = this.#frame(desktop, window);
    notes.rect = { x: frame.x, y: frame.y, width: frame.width, height: frame.height };
    return textResult({
      window: id,
      app_id: entry.id,
      title: window.title,
      size: [frame.imageWidth, frame.imageHeight],
      profile: args.fresh_profile ? "fresh" : "agent",
      note: "Call get_window_state to see it.",
    });
  }

  #windowId(chat: ChatComputer, client: HyprClient): string {
    this.#titles.set(client.address, client.title);
    let id = chat.windowIds.get(client.address);
    if (!id) {
      id = `${DESKTOP_REF}:${chat.nextWindow++}`;
      chat.windowIds.set(client.address, id);
      chat.addresses.set(id, client.address);
    }
    return id;
  }

  /** Which app a window belongs to: the launch its process came from, else its class. */
  async #appOf(chat: ChatComputer, client: HyprClient): Promise<AppRecord> {
    const known = chat.windowApps.get(client.address);
    if (known) return known;
    const token = (await readEnviron(client.pid))?.get(LAUNCH_MARKER);
    const launched = token ? chat.launches.get(token) : undefined;
    const record = launched ?? (await this.#classApp(client)) ?? {
      identity: { id: "unknown", name: client.title ? `the window "${client.title}"` : "an app" },
    };
    chat.windowApps.set(client.address, record);
    return record;
  }

  /**
   * What a window's own class says it is: the installed app with that
   * StartupWMClass, id or program when there is one (so its kind and the
   * user's setting for it apply), else the bare class. Undefined for a window
   * with no class.
   */
  async #classApp(client: HyprClient): Promise<AppRecord | undefined> {
    const cls = client.initialClass || client.class;
    if (!cls) return undefined;
    const lower = [client.initialClass, client.class].filter(Boolean).map((name) => name.toLowerCase());
    const entries = await this.apps().catch(() => [] as DesktopEntry[]);
    const entry =
      entries.find((candidate) => candidate.wmClass !== undefined && lower.includes(candidate.wmClass.toLowerCase())) ??
      entries.find((candidate) => lower.includes(candidate.id.toLowerCase())) ??
      entries.find((candidate) => lower.includes(entryIdentity(candidate).exec?.toLowerCase() ?? ""));
    if (entry) return { identity: entryIdentity(entry), entry };
    return { identity: { id: cls, name: client.class || cls, wmClass: client.class || cls } };
  }

  async #agentWindows(chat: ChatComputer): Promise<{ desktop: AgentDesktop; clients: HyprClient[] } | undefined> {
    const desktop = chat.desktop && !chat.desktop.stopped ? chat.desktop : undefined;
    if (!desktop) return undefined;
    const clients = (await desktop.clients()).filter((client) => client.mapped && !client.hidden);
    // Windows that closed lose their ids.
    const open = new Set(clients.map((client) => client.address));
    for (const [address, id] of [...chat.windowIds]) {
      if (open.has(address)) continue;
      chat.windowIds.delete(address);
      chat.addresses.delete(id);
      chat.windowApps.delete(address);
      chat.trees.delete(id);
      chat.screenshots.delete(id);
      this.#titles.delete(address);
    }
    for (const client of clients) this.#windowId(chat, client);
    return { desktop, clients };
  }

  /** The user's windows for list_windows: titles only for apps the user allowed (a mail's subject is theirs). */
  async #listUserWindows(chat: ChatComputer): Promise<{ windows: Record<string, unknown>[]; note?: string }> {
    const session = await this.#userSession();
    if (!session) return { windows: [], note: "Klein can't reach the user's windows here." };
    const [clients, active, shown] = await Promise.all([
      this.#userWindows(session),
      session.hypr.activeWindow().catch(() => undefined),
      session.hypr.shownWorkspaces().catch(() => ({ active: [] as string[], special: [] as string[] })),
    ]);
    const windows: Record<string, unknown>[] = [];
    for (const client of clients) {
      const window = `u:${client.address}`;
      const app = (await this.#classApp(client)) ?? { identity: { id: "unknown", name: "an app" } };
      const decision = decideAccess(app.identity, "user", this.#options.settings(), chat.grants, chat.paired).decision;
      const access = decision === "ask" && chat.denied.has(grantKey("user", app.identity.id)) ? "deny" : decision;
      if (access === "blocked") {
        windows.push({ window, app_name: app.identity.name, blocked: "Klein never lets an agent use it" });
      } else if (access === "deny") {
        windows.push({ window, app_id: app.identity.id, app_name: app.identity.name, access });
      } else if (access === "ask") {
        windows.push({ window, app_id: app.identity.id, app_name: app.identity.name, access, note: "Call get_window_state to see this window; Klein asks the user first." });
      } else {
        const frame = this.#userFrame(client);
        const workspace = client.workspace?.name ?? "";
        windows.push({
          window,
          app_id: app.identity.id,
          app_name: app.identity.name,
          title: client.title,
          size: [frame.imageWidth, frame.imageHeight],
          scope: "user",
          in_use_by_user: active?.address === client.address,
          on_screen: shown.active.includes(workspace) || shown.special.includes(workspace),
          access,
        });
      }
    }
    return {
      windows,
      note: "In the user's own windows (u:...) Klein acts only through accessibility, element by element, and never in the one they are using.",
    };
  }

  async #listWindows(chat: ChatComputer, args: ToolArgs["list_windows"]): Promise<ToolResult> {
    const user =
      args.scope === "agent"
        ? undefined
        : await this.#listUserWindows(chat).catch((error: unknown) => {
            if (error instanceof ToolError) throw error;
            return { windows: [] as Record<string, unknown>[], note: "Klein couldn't list the user's windows just now." };
          });
    if (args.scope === "user") return textResult({ windows: user!.windows, ...(user!.note ? { note: user!.note } : {}) });
    const userNote = user?.note;
    const agent = await this.#agentWindows(chat);
    if (!agent) {
      return textResult({
        windows: user?.windows ?? [],
        note: `Your agent desktop is not running; launch_app starts it.${userNote ? ` ${userNote}` : ""}`,
      });
    }
    const active = await agent.desktop.hypr.activeWindow().catch(() => undefined);
    const windows = await Promise.all(
      agent.clients.map(async (client) => {
        const app = await this.#appOf(chat, client);
        const frame = this.#frame(agent.desktop, client);
        return {
          window: this.#windowId(chat, client),
          app_id: app.identity.id,
          title: client.title,
          scope: "agent",
          focused_in_agent_desktop: active?.address === client.address,
          size: [frame.imageWidth, frame.imageHeight],
          stale_possible: false,
        };
      }),
    );
    return textResult({ windows: [...windows, ...(user?.windows ?? [])], ...(userNote ? { note: userNote } : {}) });
  }

  /** A window the agent names, checked: still open, its app not blocked and allowed. */
  async #target(chat: ChatComputer, window: string, signal: AbortSignal, notes: CallNotes): Promise<Target> {
    notes.window = window;
    if (window.startsWith("u:")) {
      throw new ToolError(
        "BACKGROUND_UNSUPPORTED",
        "acting in the user's own windows is not available in this version of Klein. Launch your own copy of the app with launch_app, or call request_handoff.",
      );
    }
    const agent = await this.#agentWindows(chat);
    if (!agent) {
      throw new ToolError("NO_SUCH_WINDOW", `${window} is gone: your agent desktop is not running (it stops when idle). Launch the app again.`);
    }
    const address = chat.addresses.get(window);
    const client = address ? agent.clients.find((entry) => entry.address === address) : undefined;
    if (!client) throw new ToolError("NO_SUCH_WINDOW", `there is no window ${window} any more; call list_windows.`);
    const app = await this.#checkWindow(chat, client, window, signal, notes);
    this.#titles.set(client.address, client.title);
    const frame = this.#frame(agent.desktop, client);
    notes.appName = app.identity.name;
    notes.rect = { x: frame.x, y: frame.y, width: frame.width, height: frame.height };
    return { window, desktop: agent.desktop, client, clients: agent.clients, app, frame };
  }

  /**
   * #target, checked against the desktop as it is when the call acts. A card
   * can be up for minutes, while windows open, close, move and retile: after
   * one, the window and whatever lies over it at `over.at` (see #checkOver)
   * are looked up and checked again; the user's answers stand, so the same
   * card does not come twice. `over.fixed`: the agent's coordinates are for
   * where the window was, so one that moved or changed size meanwhile is
   * refused.
   */
  async #settledTarget(
    chat: ChatComputer,
    window: string,
    signal: AbortSignal,
    notes: CallNotes,
    over?: { at: (frame: Frame) => Area[]; fixed?: boolean },
  ): Promise<Target> {
    let first: Frame | undefined;
    for (let pass = 0; pass < 3; pass++) {
      const asked = notes.asked ?? 0;
      const target = await this.#target(chat, window, signal, notes);
      if (over) {
        const { x, y, width, height } = target.frame;
        if (over.fixed && first && (first.x !== x || first.y !== y || first.width !== width || first.height !== height)) {
          throw new ToolError("FAILED", `${window} moved or changed size while the user decided; call get_window_state again.`);
        }
        first ??= target.frame;
        await this.#checkOver(chat, target, over.at(target.frame), signal, notes);
      }
      if ((notes.asked ?? 0) === asked) return target;
    }
    throw new ToolError("FAILED", `the windows around ${window} kept changing while the user decided; call get_window_state again.`);
  }

  /**
   * Whether the agent may use the window `client` (`window` to the model):
   * not of a blocked app, and its app allowed, asking the user when nobody
   * has decided yet. Its app, from the launch it came from or its class.
   */
  async #checkWindow(chat: ChatComputer, client: HyprClient, window: string, signal: AbortSignal, notes: CallNotes, card: { detail?: string } = {}): Promise<AppRecord> {
    const app = await this.#appOf(chat, client);
    // A window of a blocked app is blocked whatever launched it (a password manager started from a terminal).
    const byClass = await this.#classApp(client);
    const block = byClass && (hardBlock(byClass.identity) ?? hardBlock({ id: client.initialClass || client.class, name: "", wmClass: client.class }));
    if (block) {
      notes.decision = "blocked";
      notes.approver = "policy";
      throw new ToolError("APP_BLOCKED", `${window} is ${blockText(block)}; Klein never lets an agent use it.`);
    }
    await this.#ensureAccess(chat, app.identity, "agent", signal, notes, { persistable: app.entry !== undefined, ...card });
    // A program an allowed app started (a terminal from a file manager's "Open in Terminal") inherits
    // that app's launch, but is its own app: its kind, its setting and the user's say apply to it too.
    if (byClass && !sameApp(app.identity, byClass.identity)) {
      await this.#ensureAccess(chat, byClass.identity, "agent", signal, notes, {
        detail: `A window ${app.identity.name} opened.`,
        persistable: byClass.entry !== undefined,
      });
      notes.app = app.identity.id;
    }
    return app;
  }

  /**
   * Pointer input lands, and a screenshot looks, on a region of the desktop,
   * not on a window: whatever lies over the target there gets the click and
   * shows in the picture (a dialog another program opened, a window of a
   * blocked app). Those windows, floating, pinned or fullscreen ones (tiled
   * ones never overlap), must pass the same checks as the target. `ask`
   * false: none of them may need a card (a card's preview asks nothing).
   */
  async #checkOver(chat: ChatComputer, target: Target, areas: readonly Area[], signal: AbortSignal, notes: CallNotes, ask = true): Promise<void> {
    const over = target.clients.filter(
      (other) =>
        other.address !== target.client.address &&
        (other.floating || other.pinned === true || (other.fullscreen ?? 0) > 0) &&
        (other.pinned === true || other.workspace.id === target.client.workspace.id) &&
        areas.some((area) => overlaps(other, area)),
    );
    const app = notes.app;
    for (const other of over) {
      const id = this.#windowId(chat, other);
      try {
        if (!ask) {
          if (!(await this.#allowedAlready(chat, other))) throw new ToolError("FAILED", `${id} lies over ${target.window} there.`);
          continue;
        }
        await this.#checkWindow(chat, other, id, signal, notes, { detail: `Its window lies over ${target.app.identity.name}'s, where the agent wants to act or look.` });
      } catch (error) {
        if (error instanceof ToolError && (error.code === "APP_BLOCKED" || error.code === "APP_DENIED")) {
          throw new ToolError(error.code, `${id} lies over ${target.window} there: ${error.message}`);
        }
        throw error;
      }
    }
    notes.app = app;
  }

  /** Whether the agent may use `client` without asking anyone: not blocked, and its apps allowed already. */
  async #allowedAlready(chat: ChatComputer, client: HyprClient): Promise<boolean> {
    const byClass = await this.#classApp(client);
    const apps = [(await this.#appOf(chat, client)).identity, ...(byClass ? [byClass.identity] : [])];
    const blocked = hardBlock({ id: client.initialClass || client.class, name: "", wmClass: client.class });
    return !blocked && apps.every((identity) => this.#accessOf(chat, identity) === "allow");
  }

  #frame(desktop: AgentDesktop, client: HyprClient): Frame {
    const x = Math.max(0, Math.min(desktop.width - 1, Math.round(client.at[0])));
    const y = Math.max(0, Math.min(desktop.height - 1, Math.round(client.at[1])));
    const width = Math.max(1, Math.min(desktop.width - x, Math.round(client.size[0])));
    const height = Math.max(1, Math.min(desktop.height - y, Math.round(client.size[1])));
    const scale = Math.min(1, MAX_IMAGE.width / width, MAX_IMAGE.height / height);
    // grim -s truncates the scaled size (1366x768 at 1280/1366 is 1280x719), and the agent sees grim's picture.
    return { x, y, width, height, scale, imageWidth: Math.floor(width * scale), imageHeight: Math.floor(height * scale) };
  }

  /**
   * A point in the window's screenshot, on the desktop: the middle of the
   * pixels a pixel of a scaled-down screenshot stands for (its last one is
   * the window's last).
   */
  #point(frame: Frame, x: number, y: number): { x: number; y: number } {
    if (x >= frame.imageWidth || y >= frame.imageHeight) {
      throw new ToolError("INVALID_ARGUMENT", `${x},${y} is outside the window, whose screenshot is ${frame.imageWidth}x${frame.imageHeight}.`);
    }
    return {
      x: frame.x + Math.min(frame.width - 1, Math.floor((x + 0.5) / frame.scale)),
      y: frame.y + Math.min(frame.height - 1, Math.floor((y + 0.5) / frame.scale)),
    };
  }

  /**
   * The desktop's pointer, about to act at `point`. A move to where the
   * pointer already is (or still is since the desktop started: its middle)
   * is no motion, so the compositor would not tell a window that appeared
   * under it that the pointer entered, and a click there reached nobody
   * (measured with foot). Coming from a pixel away makes it a real motion.
   */
  async #pointerAt(desktop: AgentDesktop, point: { x: number; y: number }, signal: AbortSignal) {
    // Stop has just ended the helper: a stopped call must not start another.
    this.#mayAct(signal);
    const pointer = await desktop.pointer();
    this.#mayAct(signal);
    const at = pointer.position;
    if (!at || (at.x === point.x && at.y === point.y)) {
      await pointer.move(point.x > 0 ? point.x - 1 : point.x + 1, point.y);
    }
    return pointer;
  }

  /** Gives the target the keyboard focus, and makes sure it has it. */
  async #focus(target: Target, signal: AbortSignal): Promise<void> {
    const { desktop, client } = target;
    const active = await desktop.hypr.activeWindow().catch(() => undefined);
    this.#mayAct(signal);
    if (active?.address === client.address) return;
    await desktop.focus(client.address);
    const now = await desktop.hypr.activeWindow().catch(() => undefined);
    if (now?.address !== client.address) {
      throw new ToolError("FAILED", `${target.window} did not take the keyboard focus (it may have closed, or a dialog of its app may hold it); nothing was typed. Call list_windows.`);
    }
  }

  /**
   * Sends keystrokes to the target, `parts` of them one after another (chunks
   * of text, chords). wtype types into whatever window has the focus, so the
   * focus is held meanwhile (a window that opens or asks for it does not get
   * it, see AgentDesktop.holdFocus) and checked before every part: a window
   * that took it anyway (the target closed on a Return and another one got
   * the focus) must be the target's own app and allowed already, or the call
   * stops there, saying how far it got (`progress(parts sent)`).
   */
  async #keystrokes(
    chat: ChatComputer,
    target: Target,
    parts: number,
    signal: AbortSignal,
    progress: (done: number) => string,
    send: (index: number) => Promise<void>,
  ): Promise<void> {
    await this.#withInput(chat, signal, async () => {
      const release = await target.desktop.holdFocus();
      try {
        await this.#focus(target, signal);
        for (let index = 0; index < parts; index++) {
          if (index > 0) await this.#stillFocused(chat, target, progress(index));
          this.#mayAct(signal);
          await send(index);
        }
      } finally {
        await release();
      }
    });
  }

  /**
   * Runs `act`, which sends input to the chat's desktop (keystrokes, the
   * pointer) or moves its focus, once no other call of the chat is doing
   * so. Keystrokes go to whatever window has the focus, and a click focuses
   * what it lands on: a call running in parallel (subagents sharing one MCP
   * server, parallel tool calls, two sessions of one chat) must not click or
   * move the focus between another's focus check and its keystrokes, which
   * the focus hold does not stop (it keeps out windows, not Klein's own
   * input). A call stopped while it waits for its turn does nothing.
   */
  async #withInput<T>(chat: ChatComputer, signal: AbortSignal, act: () => Promise<T>): Promise<T> {
    const before = chat.input;
    let done!: () => void;
    const mine = new Promise<void>((resolve) => (done = resolve));
    chat.input = before.then(() => mine);
    try {
      await abortable(before, signal);
      this.#mayAct(signal);
      return await act();
    } finally {
      done();
    }
  }

  /**
   * A pointer action's window, looked at again once it is the call's turn at
   * the input (see #withInput): another call's typing may have opened, moved
   * or retiled windows while it waited. Its coordinates are for where the
   * window was, and no card may come up now (every other call's input would
   * wait on it), so a window that moved is refused, and one over the target
   * at `areas` must be allowed already.
   */
  async #unmoved(chat: ChatComputer, target: Target, areas: readonly Area[], signal: AbortSignal, notes: CallNotes): Promise<void> {
    const agent = await this.#agentWindows(chat);
    const client = agent?.clients.find((entry) => entry.address === target.client.address);
    if (!agent || !client) throw new ToolError("NO_SUCH_WINDOW", `there is no window ${target.window} any more; call list_windows.`);
    const frame = this.#frame(agent.desktop, client);
    const was = target.frame;
    if (frame.x !== was.x || frame.y !== was.y || frame.width !== was.width || frame.height !== was.height) {
      throw new ToolError("FAILED", `${target.window} moved or changed size before Klein could act; call get_window_state again.`);
    }
    await this.#checkOver(chat, { ...target, client, clients: agent.clients, frame }, areas, signal, notes, false);
  }

  /** See #keystrokes. */
  async #stillFocused(chat: ChatComputer, target: Target, progress: string): Promise<void> {
    const active = await target.desktop.hypr.activeWindow().catch(() => undefined);
    if (active?.address === target.client.address) return;
    if (active?.mapped && !active.hidden) {
      const app = await this.#appOf(chat, active);
      const own = active.pid === target.client.pid || sameApp(app.identity, target.app.identity);
      if (own && (await this.#allowedAlready(chat, active))) return;
      throw new ToolError(
        "FAILED",
        `the keyboard focus moved to ${this.#windowId(chat, active)} (${app.identity.name}) while you typed into ${target.window}, so Klein stopped: ${progress}. Look with get_window_state before you go on.`,
      );
    }
    throw new ToolError("FAILED", `${target.window} lost the keyboard focus while you typed into it, so Klein stopped: ${progress}. Call list_windows.`);
  }

  async #screenshot(desktop: AgentDesktop, frame: Frame, scale = frame.scale): Promise<Buffer> {
    return desktop.screenshot({
      format: "jpeg",
      quality: 75,
      region: { x: frame.x, y: frame.y, width: frame.width, height: frame.height },
      ...(scale < 1 ? { scale } : {}),
    });
  }

  // ---- The user's own windows (Linux) ----------------------------------------------------

  #userSessionPromise: Promise<UserSession | undefined> | undefined;
  #userReader: { key: string; client: AtspiClient } | undefined;

  /** The user's session, looked up once (and again after it failed). */
  #userSession(): Promise<UserSession | undefined> {
    this.#userSessionPromise ??= (this.#options.userSession ?? (() => hostSession(this.#options.host())))().then(
      (session) => {
        if (!session) this.#userSessionPromise = undefined;
        return session;
      },
      () => {
        this.#userSessionPromise = undefined;
        return undefined;
      },
    );
    return this.#userSessionPromise;
  }

  /** A reader on the user's own a11y bus, when it runs (Klein never starts it). */
  async #userAtspi(session: UserSession): Promise<AtspiClient | undefined> {
    const buses = await session.a11y().catch(() => undefined);
    if (!buses) {
      void this.#userReader?.client.stop();
      this.#userReader = undefined;
      return undefined;
    }
    const key = `${buses.busAddress}|${buses.a11yAddress}`;
    if (this.#userReader?.key === key) return this.#userReader.client;
    void this.#userReader?.client.stop();
    const client = new AtspiClient({ stateDir: this.#options.stateDir, ...buses });
    this.#userReader = { key, client };
    return client;
  }

  /** The user's windows Klein may name, with ids u:<address>. */
  async #userWindows(session: UserSession): Promise<HyprClient[]> {
    const clients = await session.hypr.clients();
    const mine: HyprClient[] = [];
    for (const client of clients) {
      if (client.pid !== process.pid && (await isUserWindow(client, this.#options.procRoot))) mine.push(client);
    }
    return mine;
  }

  #userFrame(client: HyprClient): Frame {
    const width = Math.max(1, Math.round(client.size[0]));
    const height = Math.max(1, Math.round(client.size[1]));
    const scale = Math.min(1, MAX_IMAGE.width / width, MAX_IMAGE.height / height);
    return { x: 0, y: 0, width, height, scale, imageWidth: Math.floor(width * scale), imageHeight: Math.floor(height * scale) };
  }

  /** One of the user's windows, checked: still open, and its app allowed for their windows (asking the first time). */
  async #userTarget(chat: ChatComputer, window: string, signal: AbortSignal, notes: CallNotes): Promise<UserTarget> {
    notes.window = window;
    const session = await this.#userSession();
    if (!session) throw new ToolError("BACKGROUND_UNSUPPORTED", `Klein can't reach the user's windows here. ${USER_WINDOW_INSTEAD}`);
    const address = window.slice(2);
    const client = (await this.#userWindows(session)).find((entry) => entry.address === address);
    if (!client) throw new ToolError("NO_SUCH_WINDOW", `there is no window ${window} any more; call list_windows with scope "user".`);
    const app = (await this.#classApp(client)) ?? { identity: { id: "unknown", name: client.title ? `the window "${client.title}"` : "an app" } };
    notes.appName = app.identity.name;
    await this.#ensureAccess(chat, app.identity, "user", signal, notes);
    const [active, shown] = await Promise.all([
      session.hypr.activeWindow().catch(() => undefined),
      session.hypr.shownWorkspaces().catch(() => ({ active: [] as string[], special: [] as string[] })),
    ]);
    const workspace = client.workspace?.name ?? "";
    return {
      window,
      session,
      client,
      app,
      frame: this.#userFrame(client),
      active: active?.address === client.address,
      onScreen: shown.active.includes(workspace) || shown.special.includes(workspace),
    };
  }

  /** A tool on one of the user's windows: accessibility only, never their seat. */
  async #runUser(chat: ChatComputer, tool: ToolName, args: ToolArgs[ToolName], window: string, signal: AbortSignal, notes: CallNotes): Promise<ToolResult> {
    // With klein-hypr loaded, points and keys reach the app alone, not through the user's seat.
    const plugin = this.#options.settings().windowPlugin ? this.#options.windowPlugin?.() : undefined;
    const byPoint =
      tool === "press_key" ||
      ((tool === "click" || tool === "scroll") && (args as { element?: string }).element === undefined) ||
      (tool === "type_text" && (args as ToolArgs["type_text"]).element === undefined);
    if (tool === "drag" || tool === "focus_window" || tool === "close_window") {
      throw new ToolError("BACKGROUND_UNSUPPORTED", `${tool} would use the user's own pointer or focus. ${USER_WINDOW_INSTEAD}`);
    }
    if (byPoint && !plugin) {
      throw new ToolError("BACKGROUND_UNSUPPORTED", `${tool === "press_key" || tool === "type_text" ? "keys" : "a point"} would use the user's own ${tool === "press_key" || tool === "type_text" ? "keyboard" : "pointer"}. ${USER_WINDOW_INSTEAD}`);
    }
    if (tool === "scroll" && !byPoint) throw new ToolError("BACKGROUND_UNSUPPORTED", `scrolling an element would use the user's own pointer; scroll at a point needs Klein's Hyprland plugin. ${USER_WINDOW_INSTEAD}`);
    const target = await this.#userTarget(chat, window, signal, notes);
    const reader = await this.#userAtspi(target.session);
    if (tool === "get_window_state") {
      const state = args as ToolArgs["get_window_state"];
      const readTree = async (): Promise<{ rev?: number; text?: string; diff?: boolean; truncated?: boolean; tree_note?: string }> => {
        if (!state.include_tree) return {};
        if (!reader) {
          return { tree_note: "The user's session has accessibility off, so their windows show no tree; Klein never turns it on. Launch your own copy of the app with launch_app, or call request_handoff." };
        }
        try {
          const read = await abortable(reader.tree(target.client.pid, target.client.title, { maxNodes: 400, ...(state.query ? { query: state.query } : {}) }), signal);
          return this.#formatTree(chat, window, target.client.title, target.frame, read, state.query, state.diff);
        } catch (error) {
          if (error instanceof ToolError) throw error;
          chat.trees.delete(window);
          return { tree_note: "This app shows no accessibility tree (it may have been started without accessibility): you can only look at it." };
        }
      };
      const readShot = async (): Promise<Array<{ data: Buffer; mimeType: string }>> => {
        if (!state.include_screenshot || !target.client.stableId) return [];
        const image = await abortable(
          captureUserWindow(target.session.socket, target.client.stableId, target.frame.scale < 1 ? { scale: target.frame.scale } : {}),
          signal,
        ).catch((error: unknown) => {
          if (error instanceof ToolError) throw error;
          return undefined;
        });
        return image ? [{ data: image, mimeType: "image/jpeg" }] : [];
      };
      const [tree, rawImages] = await Promise.all([readTree(), readShot()]);
      let images = rawImages;
      let screenshotUnchangedSince: number | undefined;
      if (rawImages.length === 1) {
        const hash = createHash("sha256").update(rawImages[0]!.data).digest("hex");
        const prevShot = chat.screenshots.get(window);
        if (state.diff && prevShot?.hash === hash) {
          images = [];
          screenshotUnchangedSince = prevShot.rev;
        } else {
          chat.screenshots.set(window, { hash, ...(tree.rev !== undefined ? { rev: tree.rev } : {}) });
        }
      }
      const details = {
        window,
        app_id: target.app.identity.id,
        title: target.client.title,
        size: [target.frame.imageWidth, target.frame.imageHeight],
        scope: "user",
        in_use_by_user: target.active,
        stale_possible: !target.onScreen,
        ...(tree.rev !== undefined ? { rev: tree.rev } : {}),
        ...(tree.diff ? { diff: true } : {}),
        ...(rawImages.length === 1 && images.length === 0
          ? { screenshot_unchanged: true, ...(screenshotUnchangedSince !== undefined ? { screenshot_since_rev: screenshotUnchangedSince } : {}) }
          : {}),
        ...(tree.tree_note ? { tree_note: tree.tree_note } : {}),
        ...(target.active ? { note: "The user is using this window right now: you can look, but Klein will not act in it until they switch away." } : {}),
      };
      const result = textResult(details, images);
      if (tree.text !== undefined) result.content.splice(1, 0, { type: "text", text: tree.text });
      return result;
    }
    // Acting, element by element; never in the window the user is in.
    if (target.active) {
      throw new ToolError("BACKGROUND_UNSUPPORTED", "the user is using this window right now; Klein won't act in it until they switch away. Wait, or call request_handoff.");
    }
    if (byPoint && plugin) return this.#runPlugin(chat, plugin, tool, args, target, signal, notes);
    const ref = args as { element?: string; rev?: number };
    const node = await this.#element(chat, target, ref, signal, reader);
    const title = chat.trees.get(window)!.title;
    const pid = target.client.pid;
    switch (tool) {
      case "click": {
        const { button, count } = args as ToolArgs["click"];
        const press = button === "left" && count === 1 ? node.actions?.find((name) => /^(click|press|activate|jump|toggle)$/i.test(name)) : undefined;
        if (press === undefined) {
          throw new ToolError("BACKGROUND_UNSUPPORTED", `${ref.element} has no press of its own, and clicking it would take the user's pointer. Try perform_action, or request_handoff.`);
        }
        this.#mayAct(signal);
        await abortable(reader!.action(pid, title, node.path, press), signal);
        chat.lastAction = `Clicked "${node.name}" in your ${target.app.identity.name}`;
        return textResult({ ok: true, via: "accessibility", note: "Call get_window_state to see the result." });
      }
      case "type_text":
      case "set_value": {
        const value = tool === "type_text" ? (args as ToolArgs["type_text"]).text : (args as ToolArgs["set_value"]).value;
        const replace = tool === "set_value" || (args as ToolArgs["type_text"]).replace;
        const numeric = typeof value === "number" ? value : Number(value);
        this.#mayAct(signal);
        let result: { value: string };
        if (node.editable_text) result = await abortable(reader!.setText(pid, title, node.path, String(value), replace), signal);
        else if (tool === "set_value" && node.value_iface && Number.isFinite(numeric)) result = await abortable(reader!.setValue(pid, title, node.path, numeric), signal);
        else {
          throw new ToolError("BACKGROUND_UNSUPPORTED", `${ref.element} takes no text through accessibility (a web page's field, say), and typing would use the user's keyboard. Launch your own copy of the app, or call request_handoff.`);
        }
        chat.lastAction = `Filled "${node.name || node.role}" in your ${target.app.identity.name}`;
        return textResult({ ok: true, via: "accessibility", value: result.value });
      }
      case "perform_action": {
        const { action } = args as ToolArgs["perform_action"];
        this.#mayAct(signal);
        const done = await abortable(reader!.action(pid, title, node.path, action), signal).catch((error: unknown) => {
          if (error instanceof AtspiError && error.code === "NO_ACTION") throw new ToolError("INVALID_ARGUMENT", error.message);
          throw error;
        });
        chat.lastAction = `${done.action} "${node.name || node.role}" in your ${target.app.identity.name}`;
        return textResult({ ok: true, action: done.action, note: "Call get_window_state to see the result." });
      }
      default:
        throw new ToolError("BACKGROUND_UNSUPPORTED", USER_WINDOW_INSTEAD);
    }
  }

  /** A point, a scroll or keys in one of the user's windows, through klein-hypr (never their seat). */
  async #runPlugin(
    chat: ChatComputer,
    plugin: HyprPlugin,
    tool: ToolName,
    args: ToolArgs[ToolName],
    target: UserTarget,
    signal: AbortSignal,
    notes: CallNotes,
  ): Promise<ToolResult> {
    const viaPlugin = async (call: () => Promise<void>) => {
      this.#mayAct(signal);
      await abortable(call(), signal).catch((error: unknown) => {
        if (error instanceof PluginError) throw new ToolError("BACKGROUND_UNSUPPORTED", `Klein's Hyprland plugin wouldn't do it: ${error.message}.`);
        throw error;
      });
    };
    const local = (x: number, y: number) => {
      if (x >= target.frame.imageWidth || y >= target.frame.imageHeight) {
        throw new ToolError("INVALID_ARGUMENT", `${x},${y} is outside the window, whose screenshot is ${target.frame.imageWidth}x${target.frame.imageHeight}.`);
      }
      return { x: (x + 0.5) / target.frame.scale, y: (y + 0.5) / target.frame.scale };
    };
    const name = target.app.identity.name;
    if (tool === "click" || tool === "scroll") {
      const { x, y } = args as { x: number; y: number };
      const point = local(x, y);
      if (tool === "click") {
        const { button, count } = args as ToolArgs["click"];
        await viaPlugin(() => plugin.click(target.client.address, point.x, point.y, button, count));
        chat.lastAction = `Clicked in your ${name}`;
      } else {
        const { dx, dy } = args as ToolArgs["scroll"];
        await viaPlugin(() => plugin.scroll(target.client.address, point.x, point.y, dx, dy));
        chat.lastAction = `Scrolled in your ${name}`;
      }
      return textResult({ ok: true, via: "plugin", note: "Call get_window_state to see the result." });
    }
    // Keys: the app reads them through the user's own keymap, so only a US layout types what was meant.
    const devices = await target.session.hypr.json<{ keyboards?: Array<{ main?: boolean; layout?: string; active_keymap?: string }> }>("devices").catch(() => ({}));
    if (!usLayout(devices)) {
      throw new ToolError("BACKGROUND_UNSUPPORTED", `the user's keyboard layout isn't US, so keys sent to their windows would type the wrong characters. ${USER_WINDOW_INSTEAD}`);
    }
    let chords: Chord[];
    if (tool === "type_text") {
      const typed = textChords((args as ToolArgs["type_text"]).text);
      if (!typed) {
        throw new ToolError("BACKGROUND_UNSUPPORTED", "only plain US-keyboard text can be typed into the user's windows; fill the field by element id (type_text with element) instead.");
      }
      chords = typed;
    } else {
      chords = [];
      for (const chord of (args as ToolArgs["press_key"]).keys) {
        const key = keyChord(chord);
        if (!key) throw new ToolError("INVALID_ARGUMENT", `${chord} isn't a key Klein can press in the user's windows.`);
        chords.push(key);
      }
    }
    for (let start = 0; start < chords.length; start += 200) {
      const batch = chords.slice(start, start + 200);
      await viaPlugin(() => plugin.keys(target.client.address, batch));
    }
    chat.lastAction = `${tool === "type_text" ? "Typed" : "Pressed keys"} in your ${name}`;
    return textResult({ ok: true, via: "plugin" });
  }

  // ---- The semantic layer (accessibility on the agent desktop) ----------------------------

  /** The chat's accessibility reader for `desktop`, or undefined when the desktop has no a11y. */
  #atspi(chat: ChatComputer, desktop: AgentDesktop): AtspiClient | undefined {
    if (chat.atspi?.desktop === desktop) return chat.atspi.client;
    void chat.atspi?.client.stop();
    chat.atspi = undefined;
    const a11yAddress = desktop.isolation?.a11yAddress;
    if (a11yAddress === undefined) return undefined;
    const client = new AtspiClient({
      stateDir: desktop.stateDir,
      busAddress: desktop.isolation.busAddress,
      a11yAddress,
      runtimeDir: desktop.isolation.privateRuntimeDir,
      // So cleanup finds the helper with the desktop it reads.
      env: { [DESKTOP_MARKER]: desktop.id },
    });
    chat.atspi = { desktop, client };
    return client;
  }

  /** A window-coordinate box as screenshot pixels. */
  #toImage(frame: Frame, [x, y, width, height]: [number, number, number, number]): [number, number, number, number] {
    return [Math.round(x * frame.scale), Math.round(y * frame.scale), Math.max(1, Math.round(width * frame.scale)), Math.max(1, Math.round(height * frame.scale))];
  }

  /** Assigns stable path-keyed element IDs, updates chat.trees, and computes a compact diff on repeat full reads. */
  #formatTree(
    chat: ChatComputer,
    window: string,
    title: string,
    frame: Frame,
    tree: { nodes: readonly AtspiNode[]; truncated?: boolean },
    query: string | undefined,
    diff: boolean,
  ): { rev: number; text: string; diff?: boolean; truncated?: boolean; tree_note?: string } {
    const rev = chat.nextRev++;
    const prev = chat.trees.get(window);
    // Preserve prior pathToId/nodesById on query-filtered reads so unqueried elements
    // remain actionable and the next full read keeps stable IDs for diffing.
    const pathToId = query && prev ? new Map(prev.pathToId) : new Map<string, string>();
    const nodesById = query && prev ? new Map(prev.nodesById) : new Map<string, AtspiNode>();
    let nextId = prev?.nextId ?? 0;
    const ids = new Map<AtspiNode, string>();
    const usedIds = new Set<string>();
    for (const node of tree.nodes) {
      const pathKey = node.path.join(".");
      const existingId = prev?.pathToId.get(pathKey);
      const id = existingId && !usedIds.has(existingId) ? existingId : `e${nextId++}`;
      usedIds.add(id);
      ids.set(node, id);
      pathToId.set(pathKey, id);
      nodesById.set(id, node);
    }

    const fullText = compactTree(tree.nodes, (node) => ids.get(node)!, (box) => this.#toImage(frame, box));
    const renderedLines = fullText ? fullText.split("\n") : [];
    const lineMap = new Map<string, string>();
    for (let i = 0; i < tree.nodes.length; i += 1) {
      const id = ids.get(tree.nodes[i]!)!;
      const line = renderedLines[i];
      if (line !== undefined) lineMap.set(id, line);
    }

    let outText = fullText;
    let isDiff = false;
    if (diff && !query && prev?.lines !== undefined && prev.fullRev !== undefined) {
      const added: string[] = [];
      const changed: string[] = [];
      const removed: string[] = [];
      for (const [id, line] of lineMap) {
        const old = prev.lines.get(id);
        if (old === undefined) added.push(`+ ${line}`);
        else if (old !== line) changed.push(`~ ${line}`);
      }
      for (const [id, old] of prev.lines) {
        if (!lineMap.has(id)) removed.push(`- ${old}`);
      }
      const delta = added.length + changed.length + removed.length;
      if (delta === 0) {
        outText = `(no changes since rev ${prev.fullRev})`;
        isDiff = true;
      } else if (delta < Math.ceil(Math.max(1, renderedLines.length) * 0.65)) {
        outText = [
          `(diff from rev ${prev.fullRev}: +${added.length} ~${changed.length} -${removed.length}; pass diff:false for all ${renderedLines.length})`,
          ...added,
          ...changed,
          ...removed,
        ].join("\n");
        isDiff = true;
      }
    }

    // Preserve prior full lines when this read was filtered by `query`.
    chat.trees.set(window, {
      rev,
      nodesById,
      pathToId,
      nextId,
      title,
      ...(!query
        ? { lines: lineMap, fullRev: rev }
        : prev?.lines && prev.fullRev !== undefined
          ? { lines: prev.lines, fullRev: prev.fullRev }
          : {}),
    });

    return {
      rev,
      text: outText,
      ...(isDiff ? { diff: true } : {}),
      ...(tree.truncated ? { truncated: true, tree_note: "The tree was cut short: pass query to find an element." } : {}),
    };
  }

  /** The window's tree for get_window_state, with a new rev (and compact diff on repeat reads); or why there is none. */
  async #tree(
    chat: ChatComputer,
    target: Target,
    query: string | undefined,
    diff: boolean,
    signal: AbortSignal,
  ): Promise<{ rev?: number; text?: string; diff?: boolean; truncated?: boolean; tree_note?: string }> {
    const client = this.#atspi(chat, target.desktop);
    if (!client) return { tree_note: "No accessibility on this desktop (at-spi2-core is missing): use coordinates in the screenshot." };
    try {
      const tree = await abortable(client.tree(target.client.pid, target.client.title, { maxNodes: 400, ...(query ? { query } : {}) }), signal);
      return this.#formatTree(chat, target.window, target.client.title, target.frame, tree, query, diff);
    } catch (error) {
      if (error instanceof ToolError) throw error;
      chat.trees.delete(target.window);
      if (error instanceof AtspiError && error.code === "NO_TREE") {
        return { tree_note: "This app shows no accessibility tree (it may not support accessibility, or is still starting): use coordinates in the screenshot." };
      }
      return { tree_note: `The accessibility tree could not be read (${(error as Error).message}): use coordinates in the screenshot.` };
    }
  }

  /**
   * An element id from the window's latest tree, as the element is now. It
   * fails with STALE_ELEMENT rather than act on something else: an id from
   * an older rev, or one whose element has since changed role or name.
   */
  async #element(
    chat: ChatComputer,
    target: { window: string; client: HyprClient },
    ref: { element?: string; rev?: number },
    signal: AbortSignal,
    reader: AtspiClient | undefined,
  ): Promise<AtspiNode> {
    const stale = (why: string) => new ToolError("STALE_ELEMENT", `${why}: call get_window_state again and use the ids it gives.`);
    const tree = chat.trees.get(target.window);
    if (!tree) throw stale("there are no element ids for this window yet");
    if (ref.rev !== undefined && ref.rev !== tree.rev) throw stale(`rev ${ref.rev} is not this window's latest (${tree.rev})`);
    const node = ref.element ? tree.nodesById.get(ref.element) : undefined;
    if (!node) throw stale(`${ref.element} is not in rev ${tree.rev}`);
    if (!reader) throw stale("accessibility is gone");
    let now: AtspiNode;
    try {
      now = await abortable(reader.describe(target.client.pid, tree.title, node.path), signal);
    } catch (error) {
      if (error instanceof AtspiError) throw stale(`${ref.element} is gone`);
      throw error;
    }
    if (now.role !== node.role || now.name !== node.name) throw stale(`${ref.element} has changed`);
    return { ...now, path: node.path };
  }

  /** An element's middle, in screenshot pixels. */
  #elementPoint(frame: Frame, node: AtspiNode, id: string): { x: number; y: number } {
    if (!node.frame) throw new ToolError("INVALID_ARGUMENT", `${id} has no position on screen; use perform_action, or coordinates.`);
    const [x, y, width, height] = this.#toImage(frame, node.frame);
    return {
      x: Math.min(frame.imageWidth - 1, Math.max(0, x + Math.floor(width / 2))),
      y: Math.min(frame.imageHeight - 1, Math.max(0, y + Math.floor(height / 2))),
    };
  }

  async #windowState(chat: ChatComputer, args: ToolArgs["get_window_state"], signal: AbortSignal, notes: CallNotes): Promise<ToolResult> {
    if (args.include_screenshot) await this.#need("grim");
    // What lies over the window shows in the picture.
    const target = await this.#settledTarget(chat, args.window, signal, notes, args.include_screenshot ? { at: (frame) => [frame] } : undefined);
    const { desktop, client, app, frame } = target;
    const captureShot = async (): Promise<Array<{ data: Buffer; mimeType: string }>> => {
      if (!args.include_screenshot) return [];
      await this.#ensureDrawing(desktop);
      return [{ data: await abortable(this.#screenshot(desktop, frame), signal), mimeType: "image/jpeg" }];
    };
    const [active, pointer, tree, rawImages] = await Promise.all([
      desktop.hypr.activeWindow().catch(() => undefined),
      desktop.pointerPosition(),
      args.include_tree ? this.#tree(chat, target, args.query, args.diff, signal) : Promise.resolve(undefined),
      captureShot(),
    ]);
    let images = rawImages;
    let screenshotUnchangedSince: number | undefined;
    if (rawImages.length === 1) {
      const hash = createHash("sha256").update(rawImages[0]!.data).digest("hex");
      const prevShot = chat.screenshots.get(args.window);
      if (args.diff && prevShot?.hash === hash) {
        images = [];
        screenshotUnchangedSince = prevShot.rev;
      } else {
        chat.screenshots.set(args.window, { hash, ...(tree?.rev !== undefined ? { rev: tree.rev } : {}) });
      }
    }
    const inside =
      pointer &&
      pointer.x >= frame.x &&
      pointer.y >= frame.y &&
      pointer.x < frame.x + frame.width &&
      pointer.y < frame.y + frame.height;
    const info = {
      window: args.window,
      app_id: app.identity.id,
      title: client.title,
      size: [frame.imageWidth, frame.imageHeight],
      focused: active?.address === client.address,
      ...(inside ? { pointer: [Math.floor((pointer.x - frame.x) * frame.scale), Math.floor((pointer.y - frame.y) * frame.scale)] } : {}),
      scope: "agent",
      stale_possible: false,
    };
    const details = {
      ...info,
      ...(tree?.rev !== undefined ? { rev: tree.rev } : {}),
      ...(tree?.diff ? { diff: true } : {}),
      ...(rawImages.length === 1 && images.length === 0
        ? { screenshot_unchanged: true, ...(screenshotUnchangedSince !== undefined ? { screenshot_since_rev: screenshotUnchangedSince } : {}) }
        : {}),
      ...(tree?.tree_note !== undefined ? { tree_note: tree.tree_note } : {}),
    };
    const result = textResult(details, images);
    // The tree as text of its own, between the details and the screenshot.
    if (tree?.text !== undefined) result.content.splice(1, 0, { type: "text", text: tree.text });
    return result;
  }

  async #close(chat: ChatComputer, args: ToolArgs["close_window"], signal: AbortSignal, notes: CallNotes): Promise<ToolResult> {
    const target = await this.#settledTarget(chat, args.window, signal, notes);
    if (args.force) return this.#kill(chat, target.desktop, target.client, target.app.identity.name, signal);
    const before = new Set((await target.desktop.clients()).map((client) => client.address));
    // The focus falls to another window once it closes: not while another call types.
    await this.#withInput(chat, signal, () => target.desktop.close(target.client.address));
    chat.lastAction = `Closed a window of ${target.app.identity.name}`;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      await delay(100, signal);
      const clients = (await target.desktop.clients()).filter((client) => client.mapped);
      if (!clients.some((client) => client.address === target.client.address)) return textResult({ closed: true });
      // The app asked something first (save changes?): that is for the agent to answer, not to kill.
      const dialog = clients.find((client) => !before.has(client.address) && client.pid === target.client.pid);
      if (dialog) {
        return textResult({
          closed: false,
          dialog: this.#windowId(chat, dialog),
          note: "The app opened a dialog instead of closing; look at it with get_window_state.",
        });
      }
    }
    // Never killed here: most apps ask inside the window itself (a browser's
    // "Leave site?", libadwaita's "Save changes?", an Electron modal), which
    // opens no new window, and the kill would take the unsaved work with it.
    return textResult({
      closed: false,
      note: "The window is still open; it may be asking something (look with get_window_state). Call close_window with force: true to kill it.",
    });
  }

  /**
   * close_window with force. Hyprland's kill is SIGKILL to the window's
   * process, which takes every other window of that process with it (a
   * browser, a GApplication, a foot server), so it is refused while the
   * process has another window on the desktop.
   */
  async #kill(chat: ChatComputer, desktop: AgentDesktop, window: HyprClient, name: string, signal: AbortSignal): Promise<ToolResult> {
    const others = (await desktop.clients()).filter(
      (client) => client.mapped && client.pid === window.pid && client.address !== window.address,
    );
    if (others.length > 0) {
      const ids = others.map((client) => this.#windowId(chat, client)).join(", ");
      throw new ToolError(
        "FAILED",
        `killing ${name} would also close ${ids} (the same process). Close those first, or answer what the window asks.`,
      );
    }
    await this.#withInput(chat, signal, () => desktop.hypr.dispatch("window.kill", { window: `address:${window.address}` }));
    chat.lastAction = `Killed ${name}`;
    return textResult({ closed: true, killed: true });
  }

  async #clipboard(chat: ChatComputer, args: ToolArgs["clipboard"], signal: AbortSignal): Promise<ToolResult> {
    const desktop = chat.desktop && !chat.desktop.stopped ? chat.desktop : undefined;
    if (!desktop) {
      if (args.action === "read") return textResult({ text: "", note: "Your agent desktop is not running, so its clipboard is empty." });
      throw new ToolError("NO_SUCH_WINDOW", "your agent desktop is not running; launch an app first.");
    }
    if (args.action === "read") return textResult({ text: await desktop.readClipboard() });
    this.#mayAct(signal);
    await desktop.writeClipboard(args.text ?? "");
    chat.lastAction = "Copied text on the agent desktop";
    return textResult({ ok: true });
  }

  async #wait(chat: ChatComputer, args: ToolArgs["wait"], signal: AbortSignal): Promise<ToolResult> {
    if (args.until_title === undefined) {
      await delay(args.ms, signal);
      return textResult({ waited_ms: args.ms });
    }
    const needle = args.until_title.toLowerCase();
    const deadline = Date.now() + args.ms;
    for (;;) {
      const agent = await this.#agentWindows(chat);
      const match = agent?.clients.find((client) => client.title.toLowerCase().includes(needle));
      if (match) return textResult({ matched: true, window: this.#windowId(chat, match), title: match.title });
      if (Date.now() >= deadline) return textResult({ matched: false });
      await delay(Math.min(100, Math.max(0, deadline - Date.now())), signal);
    }
  }

  /** A small screenshot of a window for a card, when there is one to show. */
  async #preview(chat: ChatComputer, window: string | undefined, signal: AbortSignal, notes: CallNotes) {
    if (!window || window.startsWith("u:")) return {};
    try {
      const target = await this.#target(chat, window, signal, notes);
      // No card for a preview: a window over it that would need one means no preview.
      await this.#checkOver(chat, target, [target.frame], signal, notes, false);
      const image = await this.#screenshot(target.desktop, target.frame, Math.min(0.5, target.frame.scale));
      return { app: { id: target.app.identity.id, name: target.app.identity.name }, preview: image.toString("base64") };
    } catch (error) {
      if (error instanceof ToolError && (error.code === "APP_BLOCKED" || error.code === "APP_DENIED" || error.code === "STOPPED_BY_USER")) throw error;
      return {};
    }
  }

  // ---------------------------------------------------------------------------
  // The user's own browser (browser-run.ts does the browser's part)

  #browserContext(chat: ChatComputer, signal: AbortSignal, notes: CallNotes): BrowserCallContext {
    return {
      chat: { id: chat.chatId, title: this.#options.chatTitle?.(chat.chatId) ?? "" },
      signal,
      notes,
      ensureSite: (site, url, title) => this.#ensureSite(chat, site, url, title, signal, notes),
      approveUpload: async (tab, origin, paths) => {
        const summary = `Give ${origin} immediate access to ${paths.map((path) => JSON.stringify(path)).join(", ")}`;
        return (await this.#approveAction(chat, { tab, category: "send", summary }, signal, notes)) !== "denied";
      },
      mayAct: () => this.#mayAct(signal),
      setLastAction: (text) => {
        chat.lastAction = text;
      },
    };
  }

  #runBrowser(chat: ChatComputer, tool: BrowserToolName, args: BrowserToolArgs[BrowserToolName], signal: AbortSignal, notes: CallNotes): Promise<ToolResult> {
    return this.#browser.run(this.#browserContext(chat, signal, notes), tool, args);
  }

  /**
   * Whether the agent may use `site` in the user's browser; asks the user the
   * first time in a chat, one card for parallel calls. Throws SITE_DENIED.
   */
  async #ensureSite(chat: ChatComputer, site: string, url: string, title: string | undefined, signal: AbortSignal, notes: CallNotes): Promise<void> {
    const saved = savedSiteAccess(site, this.#options.settings().sites);
    if (saved?.access === "never") {
      notes.decision = "denied";
      notes.approver = "settings";
      throw new ToolError("SITE_DENIED", `the user does not let agents use ${saved.site} (Klein's Settings > Computer use). Do not try it again.`);
    }
    if ((!chat.paired && saved?.access === "allow") || grantedSite(site, chat.grants)) {
      notes.decision ??= "allowed";
      notes.approver ??= saved && !chat.paired ? "settings" : "chat";
      return;
    }
    const key = siteGrant(site);
    if (!chat.paired && this.#sessions.get(signal)?.fullAccess) {
      chat.grants.add(key);
      notes.decision = "allowed (full access)";
      notes.approver = "mode";
      return;
    }
    if (chat.denied.has(key)) {
      notes.decision = "denied";
      notes.approver = "chat";
      throw new ToolError("SITE_DENIED", `the user did not allow you to use ${site} in this chat. Do not try it again.`);
    }
    if (this.#askedFor(chat, notes)) {
      chat.grants.add(key);
      return;
    }
    this.#mayQuote(chat, key, site, signal);
    throwIfAborted(signal);
    let shared = chat.asking.get(key);
    if (!shared || shared.controller.signal.aborted) {
      const prompt: ComputerPrompt = { id: randomBytes(8).toString("hex"), chatId: chat.chatId, kind: "site", site, url, ...(title ? { title } : {}) };
      const controller = new AbortController();
      const created: SharedAsk = { controller, waiters: 0, answer: this.#ask(chat, prompt, controller.signal, this.#options.approvalTimeoutMs ?? 10 * 60_000) };
      chat.asking.set(key, created);
      void created.answer.catch(() => {}).finally(() => {
        if (chat.asking.get(key) === created) chat.asking.delete(key);
      });
      shared = created;
    }
    const given = await this.#waitFor(shared, signal);
    notes.approver = "user";
    if (given === "deny") {
      chat.denied.add(key);
      notes.decision = "denied";
      throw new ToolError("SITE_DENIED", `the user did not allow you to use ${site}. Do not try it again in this chat.`);
    }
    let remembered = false;
    if (given === "always") {
      try {
        this.#options.rememberSite?.(site, "allow");
        remembered = this.#options.rememberSite !== undefined;
      } catch (error) {
        console.warn("klein computer: could not save the access preference.");
      }
    }
    chat.grants.add(key);
    notes.decision = remembered ? "allowed always" : "allowed for this chat";
  }

  /** The user's Show tab on a card: the chat's tab, in front in their browser. */
  async showBrowserTab(chatId: string, tab: number): Promise<void> {
    const hub = this.#options.browser?.();
    if (!hub) throw new Error("Klein's browser connection is not running.");
    await hub.call("tabs.show", { chat: { id: chatId, title: this.#options.chatTitle?.(chatId) ?? "" }, tab });
  }

  /** A card's picture: the chat's browser tab when the agent named one, else its window. */
  async #cardPreview(chat: ChatComputer, args: { window?: string; tab?: number }, signal: AbortSignal, notes: CallNotes) {
    if (args.tab !== undefined) {
      const shown = await this.#browser.cardTab(this.#browserContext(chat, signal, notes), args.tab);
      if (!shown) return {};
      return { tab: { id: shown.tab.id, url: shown.tab.url, title: shown.tab.title }, ...(shown.preview ? { preview: shown.preview } : {}) };
    }
    return this.#mac ? await this.#mac.preview(chat.chatId, args.window) : await this.#preview(chat, args.window, signal, notes);
  }

  async #confirm(chat: ChatComputer, args: ToolArgs["confirm_action"], signal: AbortSignal, notes: CallNotes): Promise<ToolResult> {
    const decision = await this.#approveAction(chat, args, signal, notes);
    if (decision === "auto-approved") {
      return textResult({
        approved: true,
        note: notes.approver === "request"
          ? "The user asked for this. Do only what their request covers."
          : "Approved by the user's settings (they chose not to confirm this kind of action).",
      });
    }
    return decision === "approved"
      ? textResult({ approved: true })
      : textResult({ approved: false, note: "The user said no. Do not do it; ask the user what to do instead." });
  }

  async #approveAction(chat: ChatComputer, args: ToolArgs["confirm_action"], signal: AbortSignal, notes: CallNotes): Promise<"approved" | "auto-approved" | "denied"> {
    const settings = this.#options.settings();
    // Uploads give the site immediate access to local files. Other steps
    // are classified by the agent, never inferred from the summary.
    const category = args.category;
    // Full access is not consulted here. It turns off Klein's own gates (app
    // and site cards), but confirm_action is the agent asking
    // the user: answering it in the user's place let an agent say "I'm asking
    // before I submit" and then submit a graded quiz the user never saw.
    // The user's own request is another matter: they did say yes, there.
    const confirm = chat.paired ? "always" : settings.confirmRisky;
    if (riskDecision(category, confirm, false).action === "proceed") {
      notes.decision = "auto-approved";
      notes.approver = "settings";
      return "auto-approved";
    }
    if (riskDecision(category, confirm, true).action === "proceed" && this.#askedFor(chat, notes)) return "auto-approved";
    const shown = await this.#cardPreview(chat, args, signal, notes);
    const answer = await this.#ask(
      chat,
      { id: randomBytes(8).toString("hex"), chatId: chat.chatId, kind: "action", category, summary: args.summary, ...shown },
      signal,
      this.#options.approvalTimeoutMs ?? 10 * 60_000,
    );
    notes.approver = "user";
    notes.decision = answer === "allow" ? "approved" : "denied";
    return answer === "allow" ? "approved" : "denied";
  }

  async #handoff(chat: ChatComputer, args: ToolArgs["request_handoff"], signal: AbortSignal, notes: CallNotes): Promise<ToolResult> {
    const shown = await this.#cardPreview(chat, args, signal, notes);
    const answer = await this.#ask(
      chat,
      { id: randomBytes(8).toString("hex"), chatId: chat.chatId, kind: "handoff", reason: args.reason, ...shown },
      signal,
      this.#options.handoffTimeoutMs ?? 25 * 60_000,
    );
    notes.approver = "user";
    notes.decision = answer === "done" ? "handed back" : "declined";
    chat.lastAction = answer === "done" ? "The user handed control back" : chat.lastAction;
    return answer === "done"
      ? textResult({
          handed_back: true,
          note: `The user handed control back. Call ${args.tab !== undefined ? "browser_read" : "get_window_state"} before you continue: things may have changed.`,
        })
      : textResult({ handed_back: false, note: "The user declined to take over. Do not try this step yourself; ask the user how to proceed." });
  }
}
