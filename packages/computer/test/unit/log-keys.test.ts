// The pane's action sentences, and the keys a user types over a taken-over
// live view: what reaches wtype for each key the browser reports.

import { describe, expect, it } from "vitest";
import { keyComboArgs, userKey } from "../../src/input.js";
import { describeCall, isRefusal } from "../../src/log.js";

describe("describeCall", () => {
  it.each<[string, Record<string, unknown>, Parameters<typeof describeCall>[2], string]>([
    ["launch_app", { app_id: "chromium" }, { ok: true, app: "Chromium" }, "Opened Chromium"],
    ["launch_app", { app_id: "foot" }, { ok: false, error: "APP_DENIED", app: "Foot" }, "Tried to open Foot · not allowed"],
    ["get_window_state", { window: "a1:1" }, { ok: true, app: "Foot" }, "Looked at Foot"],
    ["click", { window: "a1:1", x: 1, y: 2 }, { ok: true, app: "Foot" }, "Clicked in Foot"],
    ["click", { button: "right", count: 1 }, { ok: true, app: "Files" }, "Right-clicked in Files"],
    ["click", { count: 2 }, { ok: true }, "Double-clicked"],
    ["type_text", { text: "hello\nworld" }, { ok: true, app: "Foot" }, 'Typed text in Foot'],
    ["type_text", { text: "x".repeat(60) }, { ok: true }, "Typed text"],
    ["press_key", { keys: ["ctrl+l", "Return"] }, { ok: true, app: "Chromium" }, "Pressed keys in Chromium"],
    ["press_key", { keys: "Return" }, { ok: true, app: "Foot" }, "Pressed keys in Foot"],
    ["scroll", { dy: 3 }, { ok: true, app: "Chromium" }, "Scrolled down in Chromium"],
    ["scroll", { dy: -1 }, { ok: true }, "Scrolled up"],
    ["drag", {}, { ok: true, app: "Files" }, "Dragged in Files"],
    ["click", { modifiers: "cmd" }, { ok: true, app: "Safari" }, "Clicked with cmd in Safari"],
    ["paste", { text: "# Plan\n\nfirst" }, { ok: true, app: "Notes" }, 'Pasted text in Notes'],
    ["select_text", { text: "second" }, { ok: true, app: "Notes" }, 'Selected text in Notes'],
    ["select_text", { text: "second", selection_type: "cursor_after" }, { ok: true }, 'Moved the caret'],
    ["close_window", { force: true }, { ok: true, app: "Foot" }, "Killed Foot"],
    ["clipboard", { action: "write", text: "abc" }, { ok: true }, 'Copied text'],
    ["clipboard", { action: "read" }, { ok: true }, "Read its clipboard"],
    ["wait", { ms: 500 }, { ok: true }, "Waited 500 ms"],
    ["wait", { ms: 500, until_title: "Inbox" }, { ok: true }, 'Waited for a window'],
    ["confirm_action", { summary: "Send the mail" }, { ok: true, answer: "approved" }, 'Asked for approval · approved'],
    ["request_handoff", { reason: "Log in" }, { ok: true, answer: "handed back" }, 'Handed a step to you · handed back'],
    ["click", {}, { ok: false, error: "STOPPED_BY_USER", app: "Foot" }, "Clicked in Foot · stopped"],
    ["click", {}, { ok: false, error: "USER_HAS_CONTROL", app: "Foot" }, "Clicked in Foot · you had control"],
    ["click", {}, { ok: false }, "Clicked · failed"],
    ["computer_status", {}, { ok: true }, "Checked what it can use"],
  ])("%s %j", (tool, args, outcome, sentence) => {
    expect(describeCall(tool, args, outcome)).toBe(sentence);
  });

  it("tells refusals from failures", () => {
    expect(isRefusal("APP_DENIED")).toBe(true);
    expect(isRefusal("APP_BLOCKED")).toBe(true);
    expect(isRefusal("READ_ONLY")).toBe(true);
    expect(isRefusal("FAILED")).toBe(false);
    expect(isRefusal("STOPPED_BY_USER")).toBe(false);
    expect(isRefusal(undefined)).toBe(false);
  });
});

describe("userKey", () => {
  it.each<[Parameters<typeof userKey>[0], ReturnType<typeof userKey>]>([
    [{ key: "a" }, { text: "a" }],
    [{ key: "A", shift: true }, { text: "A" }],
    [{ key: "é" }, { text: "é" }],
    [{ key: "✓" }, { text: "✓" }],
    [{ key: "😀" }, { text: "😀" }],
    [{ key: " " }, { text: " " }],
    [{ key: "?", shift: true }, { text: "?" }],
    [{ key: "Enter" }, { combo: "Return" }],
    [{ key: "Backspace" }, { combo: "BackSpace" }],
    [{ key: "ArrowLeft" }, { combo: "Left" }],
    [{ key: "Tab", shift: true }, { combo: "shift+Tab" }],
    [{ key: "PageDown" }, { combo: "Page_Down" }],
    [{ key: "F5" }, { combo: "F5" }],
    [{ key: "l", ctrl: true }, { combo: "ctrl+l" }],
    [{ key: "T", ctrl: true, shift: true }, { combo: "ctrl+shift+t" }],
    [{ key: "Delete", ctrl: true, alt: true }, { combo: "ctrl+alt+Delete" }],
    [{ key: "/", ctrl: true }, { combo: "ctrl+/" }],
    [{ key: "+", ctrl: true }, { combo: "ctrl+plus" }],
    [{ key: "Tab", alt: true }, { combo: "alt+Tab" }],
    [{ key: "s", meta: true }, { combo: "super+s" }],
    // Nothing to type: a modifier on its own, a dead key, a media key.
    [{ key: "Shift", shift: true }, undefined],
    [{ key: "Control", ctrl: true }, undefined],
    [{ key: "Dead" }, undefined],
    [{ key: "AudioVolumeUp" }, undefined],
    [{ key: " ", ctrl: true }, { combo: "ctrl+space" }],
    [{ key: " ", ctrl: true, shift: true }, { combo: "ctrl+shift+space" }],
    // A chord on a character without a keysym name: the physical key, with Shift.
    [{ key: "!", code: "Digit1", ctrl: true, shift: true }, { combo: "ctrl+shift+1" }],
    [{ key: "_", code: "Minus", ctrl: true, shift: true }, { combo: "ctrl+shift+minus" }],
    [{ key: "é", code: "Digit2", ctrl: true }, { combo: "ctrl+2" }],
    [{ key: "ф", code: "KeyA", ctrl: true }, { combo: "ctrl+a" }],
    // Without the physical key there is nothing to send.
    [{ key: "!", ctrl: true, shift: true }, undefined],
  ])("%j", (event, expected) => {
    expect(userKey(event)).toEqual(expected);
  });

  it("only ever hands wtype chords it accepts", () => {
    for (const key of ["a", "Enter", "F12", "ArrowUp", "/", "+", "Home"]) {
      const result = userKey({ key, ctrl: true });
      if (result && "combo" in result) expect(() => keyComboArgs(result.combo)).not.toThrow();
    }
  });
});
