// The wire between Klein and the macOS helper (klein-computer-mac): one JSON
// object per line over the helper's stdin and stdout.
//
//   Klein -> helper   {"id": 7, "cmd": "click", "args": {...}}
//   helper -> Klein   {"id": 7, "ok": true, "result": {...}}
//                     {"id": 7, "ok": true, "result": {"route": "events", "note": "Waited 2.1 s for the user to pause in Safari."}}
//                     {"id": 7, "ok": false, "error": {"code": "BACKGROUND_UNSUPPORTED", "message": "..."}}
//                     {"id": 7, "ok": false, "error": {"code": "APP_SUSPENDED", "message": "...", "data": {"pid": 412, ...}}}
//   Klein -> helper   {"cancel": 7}   (Stop: end request 7 at the next safe point; never answered itself)
//
// The helper answers every request exactly once, in order. A line it cannot
// parse gets an answer with id null. Klein writes a request only once the
// one before is answered, so a cancel is the only line that comes while the
// helper works on one; it still answers a cancelled request. The Swift side of this file is
// apps/klein/native/klein-computer-mac/Sources/KleinComputerCore/Protocol.swift;
// test/unit/macos-client.test.ts fails when the error codes or the versions differ.
//
// Version 2 acts in any app the user allowed, the one they are using too (the
// helper first waits for them to pause typing and clicking), opens menus,
// right-clicks, drags and pastes, and gives focus back instead of suspending
// an app. Every action's result may carry a `note` for the agent.

export const MAC_PROTOCOL_VERSION = 2;

/** The helper's typed failures, named like Klein Computer's other errors so they reach the agent unchanged. */
export const MAC_ERROR_CODES = [
  "INVALID_ARGUMENT",
  "UNKNOWN_COMMAND",
  "NO_SUCH_APP",
  "NO_SUCH_WINDOW",
  "STALE_ELEMENT",
  "APP_BLOCKED",
  "APP_SUSPENDED",
  "BACKGROUND_UNSUPPORTED",
  "HANDOFF_REQUIRED",
  "PERMISSION_REQUIRED",
  "TIMEOUT",
  "FAILED",
] as const;

export type MacErrorCode = (typeof MAC_ERROR_CODES)[number];

export function isMacErrorCode(value: unknown): value is MacErrorCode {
  return typeof value === "string" && (MAC_ERROR_CODES as readonly string[]).includes(value);
}

/**
 * An app an action took the user's focus from. Nothing reaches it until the
 * user resumes. It comes with APP_SUSPENDED errors, and MacHelper hands it to
 * every helper it starts. Helpers since protocol 2 give the focus back instead
 * and never suspend; this stays for older ones.
 */
export interface MacSuspension {
  pid: number;
  app_id?: string | null;
  reason: string;
}

export type MacBlockReason = "klein" | "agent-app" | "password-manager" | "auth-prompt" | "lock-screen" | "launcher";
export type MacAppClass = "terminal" | "file-manager" | "system-settings";

export interface MacPermissions {
  /** Granted to the helper ("Klein Computer"); checked without prompting. */
  accessibility: boolean;
  screen_recording: boolean;
}

export interface MacHello extends MacPermissions {
  protocol: number;
  version: string;
  pid: number;
  macos: string;
}

export interface MacStatus extends MacPermissions {
  protocol: number;
  version: string;
  /** Apps an action took the user's focus from; nothing reaches them until `resume`. Always empty since protocol 2. */
  suspended: number[];
}

/** The suspension an APP_SUSPENDED error describes, or undefined when its data is missing or malformed. */
export function macSuspension(data: Record<string, unknown> | undefined): MacSuspension | undefined {
  const pid = data?.pid;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return undefined;
  const reason = typeof data?.reason === "string" ? data.reason : "an earlier action took the user's focus";
  const appId = typeof data?.app_id === "string" ? data.app_id : null;
  return { pid, app_id: appId, reason };
}

/** Present on apps and windows Klein's policy treats specially, so the UI never offers a blocked one. */
export interface MacPolicyFields {
  app_class?: MacAppClass;
  block_reason?: MacBlockReason;
  /** Readable block reason ("a password manager or the keychain"). */
  blocked?: string;
}

export interface MacApp extends MacPolicyFields {
  /** The bundle identifier. */
  app_id: string;
  name: string;
  path: string | null;
  running: boolean;
  pids: number[];
}

/**
 * A hard-blocked app's window (Klein, a password manager, the keychain...):
 * that it exists and why it is off limits. Its title and frame never leave the helper.
 */
export interface MacBlockedWindow extends MacPolicyFields {
  window_id: number;
  pid: number;
  app_id: string | null;
  app_name: string | null;
  block_reason: MacBlockReason;
  blocked: string;
  title?: never;
}

export type MacWindow = MacUserWindow | MacBlockedWindow;

export function isBlockedMacWindow(window: MacWindow): window is MacBlockedWindow {
  return window.block_reason !== undefined && !("x" in window);
}

export interface MacUserWindow extends MacPolicyFields {
  window_id: number;
  pid: number;
  app_id: string | null;
  app_name: string | null;
  title: string | null;
  /** Global points, top-left origin. */
  x: number;
  y: number;
  width: number;
  height: number;
  on_screen: boolean;
  minimized: boolean;
  /** The app is the user's frontmost app: the helper waits for them to pause before it acts in it. */
  frontmost_app: boolean;
}

export interface MacWindowState {
  window_id: number;
  pid: number;
  app_id: string | null;
  title: string | null;
  /** Screenshot size in pixels (at most 1280x800); x and y in actions are in this space. */
  width: number;
  height: number;
  minimized: boolean;
  on_screen: boolean;
  frontmost_app: boolean;
  /** Element ids ("e12") in `tree` are valid for this rev. */
  rev?: number;
  tree?: string;
  truncated?: boolean;
  /** Base64 JPEG. */
  screenshot?: string;
  mime_type?: "image/jpeg";
  /** `tree` holds only what changed since the window's previous get_window_state (see MacCommands). */
  diff?: boolean;
  /** How long the helper waited for the app to settle after the last action, or to finish loading. */
  waited_ms?: number;
  /** The focused element's tree line, when it is in this window. */
  focused?: string;
  /** The selected text (at most 2000 characters; never from a secure field). */
  selected_text?: string;
  /** Menus, popovers and sheets open over the window; their elements are in `tree` after the window's own. */
  transient?: MacTransient[];
}

/** UI open over a window: x, y, width and height in the window's screenshot pixels (x and y may be negative). */
export interface MacTransient {
  kind: "menu" | "popover" | "sheet" | "window";
  x: number;
  y: number;
  width: number;
  height: number;
  /** Base64 JPEG of just that UI. */
  screenshot?: string;
  mime_type?: "image/jpeg";
}

export interface MacActionResult {
  route: "accessibility" | "events";
  action?: string;
  /** The field read back the text it was given. */
  verified?: boolean;
  position?: number;
  value?: number | null;
  closed?: boolean;
  /** scroll and drag: whether the window looked different afterwards. */
  changed?: boolean;
  /** paste: whether the user's clipboard was put back as it was. */
  restored?: boolean;
  /** select_text: the selection, as [location, length] in the element's value. */
  range?: [number, number];
  /** focus_window: whether the app came to the front. */
  activated?: boolean;
  /** For the agent: one or more sentences ("Waited 2.1 s for the user to pause in Safari."). */
  note?: string;
}

type ElementRef = { window_id: number; element: string; rev?: number };
type PointOrElement = { window_id: number; element?: string; rev?: number; x?: number; y?: number };
/** Keys held during a click or drag ("cmd", "cmd+shift"), and how long the button stays down. */
type Held = { modifiers?: string; hold_ms?: number };

/** Every command, its arguments and its result. */
export interface MacCommands {
  /** `suspended`: the apps Klein keeps suspended, which the new helper must keep refusing. */
  hello: { args: { klein_pids?: number[]; suspended?: MacSuspension[] }; result: MacHello };
  status: { args: Record<string, never>; result: MacStatus };
  /** Shows macOS's prompt; only from an explicit button in Settings > Computer. */
  request_permission: { args: { permission: "accessibility" | "screen_recording" }; result: { granted: boolean } };
  resume: { args: { pid?: number }; result: MacStatus };
  list_apps: { args: { query?: string }; result: { apps: MacApp[] } };
  launch_app: {
    args: { app_id: string; args?: string[]; url?: string };
    result: { pid: number; app_id: string; windows: number[]; note?: string };
  };
  list_windows: { args: { pid?: number; app_id?: string }; result: { windows: MacWindow[] } };
  /**
   * `diff` (default true): `tree` holds only what changed since this window's
   * previous call, one line each ("+ <line>", "- e12", "~ <line>") under a
   * header line, or the whole tree when there was none or most of it changed.
   * Element ids stay the same for the same element across calls. `settle`
   * (default true): first wait until the app is quiet after the last action
   * and done loading (at most about 5 s).
   */
  get_window_state: {
    args: { window_id: number; include_screenshot?: boolean; include_tree?: boolean; query?: string; max_nodes?: number;
      diff?: boolean;
      settle?: boolean;
      /** The rev this chat last read whole or as a diff; the helper diffs only from that (one helper serves every chat). */
      since_rev?: number;
    };
    result: MacWindowState;
  };
  /** With modifiers, hold_ms, or a right or middle button, the click goes as posted events, not AXPress. */
  click: { args: PointOrElement & Held & { button?: "left" | "right" | "middle"; count?: number }; result: MacActionResult };
  /** Each end is a point or an element (its middle); `rev` is the elements' rev. */
  drag: {
    args: { window_id: number; from_x?: number; from_y?: number; from_element?: string; to_x?: number; to_y?: number; to_element?: string; rev?: number } & Held;
    result: MacActionResult;
  };
  type_text: { args: { window_id: number; text: string; element?: string; rev?: number; replace?: boolean }; result: MacActionResult };
  press_key: { args: { window_id: number; keys: string; element?: string; rev?: number }; result: MacActionResult };
  /** `unit: "page"` scrolls by most of the scroll area's (or the window's) height or width per step. */
  scroll: { args: PointOrElement & { dx?: number; dy?: number; unit?: "line" | "page" }; result: MacActionResult };
  set_value: { args: ElementRef & { value: string | number | boolean }; result: MacActionResult };
  perform_action: { args: ElementRef & { action: string }; result: MacActionResult };
  /** Through the clipboard (cmd+v, or the app's Edit > Paste), which is put back afterwards. */
  paste: {
    args: { window_id: number; text: string; format: "text" | "md" | "html"; element?: string; rev?: number };
    result: MacActionResult;
  };
  /** Selects `text` in the element's value (prefix and suffix tell repeats apart), or puts the caret before or after it. */
  select_text: {
    args: ElementRef & { text: string; prefix?: string; suffix?: string; selection_type?: "text" | "cursor_before" | "cursor_after" };
    result: MacActionResult;
  };
  /** Brings the window and its app to the front (the one command that does). */
  focus_window: { args: { window_id: number }; result: MacActionResult };
  close_window: { args: { window_id: number }; result: MacActionResult };
}

export type MacCommand = keyof MacCommands;

export interface MacErrorBody {
  code: MacErrorCode;
  message: string;
  /** Structured details; APP_SUSPENDED carries a MacSuspension. */
  data?: Record<string, unknown>;
}

export type MacResponse =
  | { id: number | string | null; ok: true; result: unknown }
  | { id: number | string | null; ok: false; error: MacErrorBody };

/** Parses one line from the helper, or throws when it is not a response. */
export function parseMacResponse(line: string): MacResponse {
  const value: unknown = JSON.parse(line);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("a response must be an object");
  const record = value as Record<string, unknown>;
  const id = record.id;
  if (id !== null && typeof id !== "number" && typeof id !== "string") throw new Error("a response needs an id");
  if (record.ok === true) return { id, ok: true, result: record.result };
  if (record.ok === false) {
    const error = record.error as Record<string, unknown> | undefined;
    const message = typeof error?.message === "string" ? error.message : "the macOS helper failed";
    const body: MacErrorBody = { code: isMacErrorCode(error?.code) ? error.code : "FAILED", message };
    const data = error?.data;
    if (typeof data === "object" && data !== null && !Array.isArray(data)) body.data = data as Record<string, unknown>;
    return { id, ok: false, error: body };
  }
  throw new Error("a response needs ok: true or false");
}
