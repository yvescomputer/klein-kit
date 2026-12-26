// What the agent did, in the words Klein's Computer pane shows under the
// live view. Summarize the action without copying any of its content.

import type { ComputerErrorCode } from "./bridge-protocol.js";

/** One tool call, as the pane's action log shows it. */
export interface ComputerAction {
  chatId: string;
  /** When the call started (ms since the epoch). */
  at: number;
  tool: string;
  /** What happened, as a sentence. */
  text: string;
  ok: boolean;
  /** The user or a rule said no (shown in amber). */
  refused?: boolean;
  error?: ComputerErrorCode;
  ms: number;
  /** Where on the agent desktop it acted, in desktop pixels (a click, a scroll, a drag's end). */
  point?: { x: number; y: number };
  /** What it acted on, in desktop pixels: the window (an element, once element actions arrive). */
  rect?: { x: number; y: number; width: number; height: number };
}

/** Errors that mean "not allowed" rather than "went wrong". */
const REFUSALS: ReadonlySet<ComputerErrorCode> = new Set<ComputerErrorCode>([
  "APP_DENIED",
  "APP_BLOCKED",
  "HANDOFF_REQUIRED",
  "READ_ONLY",
  "DISABLED",
  "BACKGROUND_UNSUPPORTED",
  "APP_SUSPENDED",
  "SITE_DENIED",
  "SITE_BLOCKED",
]);

export function isRefusal(code: ComputerErrorCode | undefined): boolean {
  return code !== undefined && REFUSALS.has(code);
}

const ERROR_WORDS: Partial<Record<ComputerErrorCode, string>> = {
  APP_DENIED: "not allowed",
  APP_BLOCKED: "blocked",
  HANDOFF_REQUIRED: "handed to you",
  READ_ONLY: "the chat is read-only",
  DISABLED: "Klein Computer is off",
  BACKGROUND_UNSUPPORTED: "not possible in the background",
  STOPPED_BY_USER: "stopped",
  USER_HAS_CONTROL: "you had control",
  MISSING_DEPENDENCY: "something is missing",
  DESKTOP_LIMIT: "too many desktops",
  DESKTOP_PAUSED: "the desktop was paused",
  NO_SUCH_WINDOW: "the window is gone",
  NO_SUCH_APP: "no such app",
  INVALID_ARGUMENT: "invalid request",
  TIMEOUT: "no answer",
  APP_SUSPENDED: "it took your focus, so Klein stopped",
  PERMISSION_REQUIRED: "a permission is missing",
  STALE_ELEMENT: "the window changed",
  BROWSER_NOT_CONNECTED: "your browser isn't connected",
  NO_SUCH_TAB: "the tab is gone",
  SITE_DENIED: "not allowed",
  NOT_ALLOWED_YET: "not allowed yet",
  SITE_BLOCKED: "blocked",
};

/** The decision on a step the user's own request covers: no card was shown. */
export const ASKED_FOR = "you asked for it";

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const num = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

/**
 * The sentence for one call. `app` is the name of the app it targeted, when
 * Klein knows it; `answer` is what the user or the settings decided for a
 * card ("approved", "denied", "handed back"...).
 */
export function describeCall(
  tool: string,
  args: Record<string, unknown>,
  outcome: { ok: boolean; error?: ComputerErrorCode; app?: string; answer?: string },
): string {
  const where = outcome.app ? ` in ${outcome.app}` : "";
  const app = outcome.app ?? "an app";
  let sentence: string;
  switch (tool) {
    case "computer_status":
      sentence = "Checked what it can use";
      break;
    case "list_apps":
      sentence = str(args["query"]) ? "Looked for apps" : "Listed the apps";
      break;
    case "launch_app":
      sentence = outcome.ok ? `Opened ${app}` : `Tried to open ${app}`;
      break;
    case "list_windows":
      sentence = "Listed its windows";
      break;
    case "act_and_observe":
      sentence = "Checked the result of an action";
      break;
    case "observe_ui":
      sentence = "Checked the screen for changes";
      break;
    case "get_window_state":
      sentence = `Looked at ${outcome.app ?? "a window"}`;
      break;
    case "click": {
      const button = str(args["button"]);
      const count = num(args["count"]) ?? 1;
      const verb = count >= 3 ? "Triple-clicked" : count === 2 ? "Double-clicked" : button === "right" ? "Right-clicked" : button === "middle" ? "Middle-clicked" : "Clicked";
      const held = str(args["modifiers"])?.match(/^(?:ctrl|control|cmd|command|shift|alt|option|super|meta)(?:\+(?:ctrl|control|cmd|command|shift|alt|option|super|meta))*$/i)?.[0];
      sentence = `${verb}${held ? ` with ${held}` : ""}${where}`;
      break;
    }
    case "type_text":
      sentence = `Typed text${where}`;
      break;
    case "press_key":
    case "browser_press_key":
      sentence = `Pressed keys${where}`;
      break;
    case "scroll": {
      const dy = num(args["dy"]) ?? 0;
      const dx = num(args["dx"]) ?? 0;
      const way = dy > 0 ? "down" : dy < 0 ? "up" : dx > 0 ? "right" : dx < 0 ? "left" : "";
      sentence = `Scrolled ${way ? `${way} ` : ""}${where.trim()}`.trim();
      break;
    }
    case "drag":
      sentence = `Dragged${where}`;
      break;
    case "set_value":
      sentence = `Set a value${where}`;
      break;
    case "perform_action":
      sentence = !args["action"] || args["action"] === "press" ? `Pressed a button${where}` : `Performed an action${where}`;
      break;
    case "paste":
      sentence = `Pasted text${where}`;
      break;
    case "select_text":
      sentence = `${args["selection_type"] === "cursor_before" || args["selection_type"] === "cursor_after" ? "Moved the caret" : "Selected text"}${where}`;
      break;
    case "focus_window":
      sentence = `Switched to ${outcome.app ?? "a window"}`;
      break;
    case "close_window":
      sentence = `${args["force"] === true ? "Killed" : "Closed"} ${outcome.app ?? "a window"}`;
      break;
    case "clipboard":
      sentence = args["action"] === "write" ? "Copied text" : "Read its clipboard";
      break;
    case "wait":
      sentence = str(args["until_title"]) ? "Waited for a window" : `Waited ${num(args["ms"]) ?? 0} ms`;
      break;
    case "confirm_action":
      sentence = outcome.answer === ASKED_FOR ? "Went ahead with a risky step" : "Asked for approval";
      break;
    case "request_handoff":
      sentence = "Handed a step to you";
      break;
    case "browser_tabs":
      sentence = "Listed its browser tabs";
      break;
    case "browser_open":
      sentence = `${outcome.ok ? "Opened" : "Tried to open"} ${outcome.app ?? "a page"} in your browser`;
      break;
    case "browser_navigate":
      sentence = args["action"] === "reload" ? `Reloaded ${outcome.app ?? "a page"}` : `Navigated to ${outcome.app ?? "a page"}`;
      break;
    case "browser_read":
      sentence = `Read ${outcome.app ?? "a page"}`;
      break;
    case "browser_extract":
      sentence = `Read data on ${outcome.app ?? "a page"}`;
      break;
    case "browser_hover":
    case "browser_drag":
      sentence = `${tool === "browser_hover" ? "Hovered" : "Dragged"} on ${outcome.app ?? "a page"}`;
      break;
    case "browser_click":
      sentence = `${num(args["count"]) === 2 ? "Double-clicked" : "Clicked"} on ${outcome.app ?? "a page"}`;
      break;
    case "browser_type":
      sentence = `Typed text${where}`;
      break;
    case "browser_scroll":
      sentence = `Scrolled ${(num(args["dy"]) ?? 0) < 0 ? "up" : "down"}${where}`;
      break;
    case "browser_select":
      sentence = `Chose an option${where}`;
      break;
    case "browser_upload": {
      const count = Array.isArray(args["paths"]) ? args["paths"].length : 0;
      sentence = `${outcome.ok ? "Attached" : "Tried to attach"} ${count === 1 ? "1 file" : `${count} files`}${where}`;
      break;
    }
    case "browser_wait":
      sentence = `Waited${where}`;
      break;
    case "browser_close_tab":
      sentence = `Closed a tab${outcome.app ? ` of ${outcome.app}` : ""}`;
      break;
    default:
      sentence = `Called ${tool}`;
  }
  if (outcome.answer) sentence += ` · ${outcome.answer}`;
  if (!outcome.ok) sentence += ` · ${(outcome.error && ERROR_WORDS[outcome.error]) ?? "failed"}`;
  return sentence;
}
