#!/usr/bin/env node
// A stand-in for klein-computer-mac with a small Mac behind it: apps,
// windows, a frontmost app the user works in (acting there "waits" for them
// to pause and says so in a note), a hard-blocked password manager, menus
// that open over a window, a clipboard that paste puts back, tree diffs, and
// the refusals and suspensions (as helpers before protocol 2 sent them) the
// real helper answers with.
// It speaks the real protocol (macos/protocol.ts), one request at a time and
// in order, with {"cancel": id} read while a request runs, so
// ComputerService's macOS backend runs against it on every OS.
//
// When stdin ends it finishes what it has, then exits, as the real helper does.
//
// FAKE_MAC_LOG: a file each request is appended to, as a JSON line.
// FAKE_MAC_ANSWERS: a file each answer is appended to, so a test sees answers Klein no longer reads.
// FAKE_MAC_AX=0: no Accessibility permission. FAKE_MAC_SCREEN=0: no Screen Recording.
// FAKE_MAC_AX=later: granted after the helper started (hello says no, status yes).
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const JPEG =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAT/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAABf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AIADg9//2Q==";

const accessibility = process.env.FAKE_MAC_AX !== "0";
const accessibilityAtStart = accessibility && process.env.FAKE_MAC_AX !== "later";
const screenRecording = process.env.FAKE_MAC_SCREEN !== "0";
const FRONTMOST = 505;
// The app in front: Safari's until focus_window brings another one forward.
let frontmost = FRONTMOST;

const apps = [
  { app_id: "com.apple.TextEdit", name: "TextEdit", path: "/System/Applications/TextEdit.app", pids: [501] },
  { app_id: "com.apple.Terminal", name: "Terminal", path: "/System/Applications/Utilities/Terminal.app", pids: [502] },
  { app_id: "com.1password.1password", name: "1Password", path: "/Applications/1Password.app", pids: [503], block_reason: "password-manager", blocked: "a password manager or the keychain" },
  { app_id: "com.apple.Safari", name: "Safari", path: "/Applications/Safari.app", pids: [FRONTMOST] },
  { app_id: "com.apple.Notes", name: "Notes", path: "/System/Applications/Notes.app", pids: [] },
];

const windows = new Map([
  [101, { pid: 501, app_id: "com.apple.TextEdit", app_name: "TextEdit", title: "Untitled", x: 100, y: 100, width: 800, height: 600 }],
  [102, { pid: 502, app_id: "com.apple.Terminal", app_name: "Terminal", title: "zsh", x: 0, y: 0, width: 2560, height: 1600 }],
  [103, { pid: 503, app_id: "com.1password.1password", app_name: "1Password", title: "Bank login", x: 0, y: 0, width: 900, height: 700, blocked: true }],
  [105, { pid: FRONTMOST, app_id: "com.apple.Safari", app_name: "Safari", title: "Apple", x: 0, y: 0, width: 1200, height: 800 }],
]);

let rev = 0;
let nextPid = 600;
let nextWindow = 200;
// pid -> reason, as the real helper keeps them: in memory, handed over in hello.
const suspended = new Map();
const text = new Map();
// window id -> the context menu open over it.
const menus = new Map();
// window id -> [location, length] of the selection in its text area.
const selections = new Map();
// window id -> its tree's lines at the last get_window_state, by element id, for diffs.
const lastTree = new Map();
// The user's clipboard, which paste must leave as it found it.
let clipboard = "the user's own clipboard";
// Requests Klein cancelled, and what each running one waits on to notice.
const cancelled = new Set();
const onCancel = new Map();
const cancellation = (id) => (cancelled.has(id) ? Promise.resolve() : new Promise((resolve) => onCancel.set(id, resolve)));

const reply = (value) => {
  if (process.env.FAKE_MAC_ANSWERS) appendFileSync(process.env.FAKE_MAC_ANSWERS, `${JSON.stringify(value)}\n`);
  process.stdout.write(`${JSON.stringify(value)}\n`);
};
const fail = (id, code, message, data) => reply({ id, ok: false, error: { code, message, ...(data ? { data } : {}) } });
const shot = (window) => {
  const scale = Math.min(1, 1280 / window.width, 800 / window.height);
  return { width: Math.round(window.width * scale), height: Math.round(window.height * scale) };
};
const appOf = (pid) => apps.find((app) => app.pids.includes(pid));

function listed(id, window) {
  const app = appOf(window.pid);
  if (window.blocked) {
    return { window_id: id, pid: window.pid, app_id: window.app_id, app_name: window.app_name, block_reason: app.block_reason, blocked: app.blocked };
  }
  return {
    window_id: id,
    pid: window.pid,
    app_id: window.app_id,
    app_name: window.app_name,
    title: window.title,
    x: window.x,
    y: window.y,
    width: window.width,
    height: window.height,
    on_screen: true,
    minimized: false,
    frontmost_app: window.pid === frontmost,
    ...(window.app_id === "com.apple.Terminal" ? { app_class: "terminal" } : {}),
  };
}

/** The target window of an acting command, or an error already sent. */
function target(id, args, { act = true } = {}) {
  const window = windows.get(args.window_id);
  if (!window) return void fail(id, "NO_SUCH_WINDOW", `there is no window ${args.window_id} any more; call list_windows`);
  if (window.blocked) return void fail(id, "APP_BLOCKED", `${window.app_name} is a password manager or the keychain; Klein never lets an agent use it.`);
  if (!accessibility) return void fail(id, "PERMISSION_REQUIRED", "Klein Computer needs the Accessibility permission");
  if (act && suspended.has(window.pid)) {
    return void fail(id, "APP_SUSPENDED", `Klein stopped acting on ${window.app_name}: ${suspended.get(window.pid)}`, {
      pid: window.pid,
      app_id: window.app_id,
      reason: suspended.get(window.pid),
    });
  }
  return window;
}

/** What the helper says after acting in the app the user is using: it waited for them to pause. */
const pause = (window) => (window.pid === frontmost ? { note: `Waited 1.6 s for the user to pause in ${window.app_name}.` } : {});

/** A window's tree, one line per element, with the menu open over it after the window's own. */
function treeLines(id, window, size) {
  const value = text.get(id) ?? "";
  const lines = [
    ["e0", `e0 window "${window.title}" @0,0,${size.width},${size.height}`],
    ["e1", `  e1 text area = "${value}" @10,40,${size.width - 20},${size.height - 60}`],
    ["e2", `  e2 button "Send" @${size.width - 80},10,60,24 actions=press`],
  ];
  const menu = menus.get(id);
  if (menu) {
    lines.push(
      ["e3", `menu (open) @${menu.x},${menu.y},160,60`],
      ["e4", `  e4 menu item "Copy" @${menu.x},${menu.y + 4},160,24 actions=press`],
      ["e5", `  e5 menu item "Paste" @${menu.x},${menu.y + 30},160,24 actions=press`],
    );
  }
  return lines;
}

/**
 * The tree as a diff from the window's last one, as the real helper sends it, or undefined for the whole tree.
 * Only from the rev the asking chat last read (`since`): one helper serves every chat.
 */
function diffed(id, lines, since) {
  const before = lastTree.get(id);
  if (!before || before.rev !== since) return undefined;
  const now = new Map(lines);
  const changes = [];
  let added = 0;
  let removed = 0;
  let changed = 0;
  for (const [key, line] of lines) {
    if (!before.lines.has(key)) {
      changes.push(`+ ${line.trim()}`);
      added += 1;
    } else if (before.lines.get(key) !== line) {
      changes.push(`~ ${line.trim()}`);
      changed += 1;
    }
  }
  for (const key of before.lines.keys()) {
    if (!now.has(key)) {
      changes.push(`- ${key}`);
      removed += 1;
    }
  }
  if (changes.length === 0) return `(no changes since rev ${before.rev})`;
  return [`(diff from rev ${before.rev}: ${added} added, ${removed} removed, ${changed} changed; pass diff: false for the whole tree)`, ...changes].join("\n");
}

async function handle(line) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return fail(null, "INVALID_ARGUMENT", "request is not JSON");
  }
  const { id, cmd, args = {} } = request;
  if (process.env.FAKE_MAC_LOG) appendFileSync(process.env.FAKE_MAC_LOG, `${JSON.stringify({ cmd, args, pid: process.pid })}\n`);
  switch (cmd) {
    case "hello":
      for (const entry of args.suspended ?? []) suspended.set(entry.pid, entry.reason);
      return reply({ id, ok: true, result: { protocol: 2, version: "fake", pid: process.pid, macos: "15.0", accessibility: accessibilityAtStart, screen_recording: screenRecording } });
    case "status":
      return reply({ id, ok: true, result: { protocol: 2, version: "fake", accessibility, screen_recording: screenRecording, suspended: [...suspended.keys()] } });
    case "request_permission":
      return reply({ id, ok: true, result: { granted: args.permission === "accessibility" ? accessibility : screenRecording } });
    case "resume":
      if (args.pid === undefined) suspended.clear();
      else suspended.delete(args.pid);
      return reply({ id, ok: true, result: { protocol: 2, version: "fake", accessibility, screen_recording: screenRecording, suspended: [...suspended.keys()] } });
    case "list_apps": {
      const query = (args.query ?? "").toLowerCase();
      const found = apps
        .filter((app) => !query || app.app_id.toLowerCase().includes(query) || app.name.toLowerCase().includes(query))
        .map(({ pids, ...app }) => ({ ...app, running: pids.length > 0, pids }));
      return reply({ id, ok: true, result: { apps: found } });
    }
    case "launch_app": {
      const app = apps.find((entry) => entry.app_id === args.app_id);
      if (!app) return fail(id, "NO_SUCH_APP", `no app ${args.app_id}`);
      if (app.block_reason) return fail(id, "APP_BLOCKED", `${app.name} is ${app.blocked}`);
      let pid = app.pids[0];
      if (pid === undefined) {
        pid = nextPid++;
        app.pids.push(pid);
      }
      const window = nextWindow++;
      windows.set(window, { pid, app_id: app.app_id, app_name: app.name, title: args.url ?? app.name, x: 50, y: 50, width: 1000, height: 700 });
      return reply({ id, ok: true, result: { pid, app_id: app.app_id, windows: [window] } });
    }
    case "list_windows": {
      const found = [...windows]
        .filter(([, window]) => (args.pid === undefined || window.pid === args.pid) && (args.app_id === undefined || window.app_id === args.app_id))
        .map(([key, window]) => listed(key, window));
      return reply({ id, ok: true, result: { windows: found } });
    }
    case "get_window_state": {
      const window = target(id, args, { act: false });
      if (!window) return;
      if (args.include_screenshot !== false && !screenRecording) return fail(id, "PERMISSION_REQUIRED", "Klein Computer needs the Screen Recording permission");
      const size = shot(window);
      rev += 1;
      const lines = treeLines(args.window_id, window, size);
      const diff = args.include_tree !== false && args.diff !== false && !args.query ? diffed(args.window_id, lines, args.since_rev) : undefined;
      if (args.include_tree !== false) lastTree.set(args.window_id, { rev, lines: new Map(lines) });
      const menu = menus.get(args.window_id);
      const selection = selections.get(args.window_id);
      const value = text.get(args.window_id) ?? "";
      return reply({
        id,
        ok: true,
        result: {
          window_id: args.window_id,
          pid: window.pid,
          app_id: window.app_id,
          title: window.title,
          width: size.width,
          height: size.height,
          minimized: false,
          on_screen: true,
          frontmost_app: window.pid === frontmost,
          ...(args.include_tree !== false
            ? { rev, tree: diff ?? lines.map(([, line]) => line).join("\n"), truncated: false, ...(diff ? { diff: true } : {}), focused: lines[1][1].trim() }
            : {}),
          ...(selection && selection[1] > 0 ? { selected_text: value.slice(selection[0], selection[0] + selection[1]) } : {}),
          ...(args.include_screenshot !== false ? { screenshot: JPEG, mime_type: "image/jpeg" } : {}),
          ...(menu
            ? { transient: [{ kind: "menu", x: menu.x, y: menu.y, width: 160, height: 60, ...(args.include_screenshot !== false ? { screenshot: JPEG, mime_type: "image/jpeg" } : {}) }] }
            : {}),
        },
      });
    }
    case "click": {
      if (args.element === "e99") return new Promise(() => {}); // An action that never ends, cancelled or not.
      const window = target(id, args);
      if (!window) return;
      if (args.element === "e98") {
        // An action that runs until Klein cancels it, and took the user's focus meanwhile: the guard's tail still reports it.
        await cancellation(id);
        // The after-check takes a moment (the settle and the after-sample): a helper killed meanwhile never answers.
        await new Promise((resolve) => setTimeout(resolve, 100));
        const reason = `${window.app_name} came to the front`;
        suspended.set(window.pid, reason);
        return fail(id, "APP_SUSPENDED", `Klein stopped acting on ${window.app_name}: ${reason}`, { pid: window.pid, app_id: window.app_id, reason });
      }
      // A right click opens the context menu where it clicked; a menu item closes it.
      if (args.button === "right") menus.set(args.window_id, { x: args.x ?? 10, y: args.y ?? 10 });
      else if (args.element === "e4" || args.element === "e5") menus.delete(args.window_id);
      const events = args.button !== "left" || args.modifiers !== undefined || args.hold_ms !== undefined || !args.element;
      return reply({ id, ok: true, result: { route: events ? "events" : "accessibility", action: events ? undefined : "AXPress", ...pause(window) } });
    }
    case "type_text": {
      const window = target(id, args);
      if (!window) return;
      if (args.text.includes("STEAL")) {
        // The typing opened something that came to the front.
        const reason = `${window.app_name} came to the front`;
        suspended.set(window.pid, reason);
        return fail(id, "APP_SUSPENDED", `Klein stopped acting on ${window.app_name}: ${reason}`, { pid: window.pid, app_id: window.app_id, reason });
      }
      text.set(args.window_id, args.replace ? args.text : (text.get(args.window_id) ?? "") + args.text);
      return reply({ id, ok: true, result: { route: "accessibility", verified: true, ...pause(window) } });
    }
    case "press_key": {
      const window = target(id, args);
      if (!window) return;
      // The app closes the window, as Cmd+W does; Escape closes an open menu.
      if (/^cmd\+w$/i.test(args.keys)) windows.delete(args.window_id);
      if (/^escape$/i.test(args.keys)) menus.delete(args.window_id);
      if (/^cmd\+v$/i.test(args.keys)) text.set(args.window_id, (text.get(args.window_id) ?? "") + clipboard);
      return reply({ id, ok: true, result: { route: "events", ...pause(window) } });
    }
    case "scroll": {
      const window = target(id, args);
      if (!window) return;
      return reply({ id, ok: true, result: { route: "events", changed: true, ...pause(window) } });
    }
    case "drag": {
      const window = target(id, args);
      if (!window) return;
      const from = args.from_element ?? (args.from_x !== undefined && args.from_y !== undefined);
      const to = args.to_element ?? (args.to_x !== undefined && args.to_y !== undefined);
      if (!from || !to) return fail(id, "INVALID_ARGUMENT", "a drag needs both ends");
      return reply({ id, ok: true, result: { route: "events", changed: true, ...pause(window) } });
    }
    case "paste": {
      const window = target(id, args);
      if (!window) return;
      // Through the clipboard, which is the user's again afterwards.
      const before = clipboard;
      clipboard = args.text;
      text.set(args.window_id, (text.get(args.window_id) ?? "") + clipboard);
      clipboard = before;
      return reply({ id, ok: true, result: { route: "events", restored: true, verified: true, ...pause(window) } });
    }
    case "select_text": {
      const window = target(id, args);
      if (!window) return;
      const value = text.get(args.window_id) ?? "";
      const needle = `${args.prefix ?? ""}${args.text}${args.suffix ?? ""}`;
      const found = value.indexOf(needle);
      if (found < 0) return fail(id, "FAILED", "that text is not in the element");
      const start = found + (args.prefix ?? "").length;
      const range =
        args.selection_type === "cursor_before" ? [start, 0] : args.selection_type === "cursor_after" ? [start + args.text.length, 0] : [start, args.text.length];
      selections.set(args.window_id, range);
      return reply({ id, ok: true, result: { route: "accessibility", range, ...pause(window) } });
    }
    case "focus_window": {
      const window = target(id, args);
      if (!window) return;
      frontmost = window.pid;
      return reply({ id, ok: true, result: { route: "accessibility", activated: true } });
    }
    case "set_value": {
      const window = target(id, args);
      if (!window) return;
      text.set(args.window_id, String(args.value));
      return reply({ id, ok: true, result: { route: "accessibility", verified: true } });
    }
    case "perform_action": {
      const window = target(id, args);
      if (!window) return;
      if (/^(show menu|AXShowMenu)$/i.test(args.action)) menus.set(args.window_id, { x: 20, y: 60 });
      return reply({ id, ok: true, result: { route: "accessibility", action: args.action, ...pause(window) } });
    }
    case "close_window": {
      const window = target(id, args);
      if (!window) return;
      windows.delete(args.window_id);
      return reply({ id, ok: true, result: { route: "accessibility", closed: true } });
    }
    default:
      return fail(id, "UNKNOWN_COMMAND", `unknown command ${cmd}`);
  }
}

const lines = createInterface({ input: process.stdin });
const queue = [];
let busy = false;
async function drain() {
  if (busy) return;
  busy = true;
  while (queue.length > 0) await handle(queue.shift());
  busy = false;
}
lines.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {}
  if (message && typeof message === "object" && "cancel" in message && !("cmd" in message)) {
    // Read at once, like the real helper's reader thread; never answered.
    if (process.env.FAKE_MAC_LOG) appendFileSync(process.env.FAKE_MAC_LOG, `${JSON.stringify({ cmd: "cancel", args: { id: message.cancel }, pid: process.pid })}\n`);
    cancelled.add(message.cancel);
    onCancel.get(message.cancel)?.();
    return;
  }
  queue.push(line);
  void drain();
});
// stdin ended: nothing more comes, and the process exits once the request under way is done.
lines.on("close", () => {});
