// Input for an agent desktop: the pointer through the persistent klein-input
// helper (apps/klein/native/klein-input), keys and text through wtype. Both
// talk only to the desktop's own Wayland socket, so the user's cursor and
// keyboard focus are never involved.

import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import type { Interface } from "node:readline";
import { helperEnv } from "./isolation.js";
import { runFile } from "./proc.js";
import type { Runner } from "./proc.js";
import { assertAgentSocket } from "./socket.js";

export type PointerButton = "left" | "right" | "middle" | "back" | "forward";

export type PointerCommand =
  | { type: "move"; x: number; y: number }
  | { type: "down" | "up"; button?: PointerButton }
  | { type: "click"; button?: PointerButton; count?: number }
  | { type: "scroll"; dx: number; dy: number }
  | { type: "drag"; from: { x: number; y: number }; to: { x: number; y: number }; button?: PointerButton };

const BUTTONS = new Set<string>(["left", "right", "middle", "back", "forward"]);

function int(value: number, name: string, min: number, max: number): string {
  if (!Number.isInteger(value) || value < min || value > max) throw new RangeError(`${name} must be an integer in ${min}..${max}`);
  return String(value);
}

function button(value: PointerButton | undefined): string {
  const name = value ?? "left";
  if (!BUTTONS.has(name)) throw new RangeError(`unknown button ${JSON.stringify(name)}`);
  return name;
}

/**
 * One line of klein-input's stdin protocol. Values are validated here (the
 * helper validates again), so nothing from a model reaches the helper
 * unchecked. `width`/`height` bound coordinates to the desktop.
 */
export function pointerLine(command: PointerCommand, width = 65535, height = 65535): string {
  const x = (value: number) => int(value, "x", 0, width - 1);
  const y = (value: number) => int(value, "y", 0, height - 1);
  switch (command.type) {
    case "move":
      return `move ${x(command.x)} ${y(command.y)}`;
    case "down":
    case "up":
      return `${command.type} ${button(command.button)}`;
    case "click":
      return `click ${button(command.button)} ${int(command.count ?? 1, "count", 1, 3)}`;
    case "scroll":
      return `scroll ${int(command.dx, "dx", -100, 100)} ${int(command.dy, "dy", -100, 100)}`;
    case "drag":
      return `drag ${x(command.from.x)} ${y(command.from.y)} ${x(command.to.x)} ${y(command.to.y)} ${button(command.button)}`;
  }
}

export class InputError extends Error {
  override name = "InputError";
}

interface Pending {
  resolve: () => void;
  reject: (error: Error) => void;
}

export interface PointerOptions {
  /** How long the helper may take to connect and print "ready" (default 3 s). */
  timeoutMs?: number;
  /**
   * How long one command may take before the helper is considered stuck
   * (default 5 s; clicks and drags get another second for their pauses).
   */
  commandTimeoutMs?: number;
  userSockets?: string[];
}

/** The last bit of the helper's stderr, for error messages. */
function stderrTail(child: ChildProcessWithoutNullStreams): () => string {
  let tail = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => (tail = (tail + chunk).slice(-500)));
  return () => tail.trim();
}

/**
 * A running klein-input bound to one agent desktop. Commands are answered in
 * order ("ok" / "err ..."), so each call resolves once the compositor has
 * processed it. Calls are serialized: a click at a point (move, then click)
 * is never split by another caller's move.
 */
export class Pointer {
  readonly width: number;
  readonly height: number;
  /** Where the agent's pointer was last put, for drawing it in the live view. */
  position: { x: number; y: number } | undefined;
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #lines: Interface;
  readonly #pending: Pending[] = [];
  readonly #commandTimeoutMs: number;
  #queue: Promise<unknown> = Promise.resolve();
  #closed: Error | undefined;
  /** Settles once the helper has exited and its output is drained. */
  readonly #gone: Promise<void>;

  private constructor(
    child: ChildProcessWithoutNullStreams,
    lines: Interface,
    size: { width: number; height: number },
    stderr: () => string,
    commandTimeoutMs: number,
  ) {
    this.#child = child;
    this.#lines = lines;
    this.width = size.width;
    this.height = size.height;
    this.#commandTimeoutMs = commandTimeoutMs;
    lines.on("line", (line) => {
      const pending = this.#pending.shift();
      if (!pending) return;
      if (line === "ok") pending.resolve();
      else pending.reject(new InputError(line.replace(/^err /, "klein-input: ")));
    });
    // "close", not "exit": it comes after stdout is drained, so a last "ok"
    // (or the helper's last word) is never lost.
    this.#gone = new Promise((resolve) =>
      child.once("close", (code, sig) => {
        const detail = stderr();
        this.#fail(new InputError(`klein-input exited (${sig ?? code})${detail ? `: ${detail}` : ""}`));
        resolve();
      }),
    );
  }

  /** Starts the helper on `socket` and waits for its "ready W H". */
  static async start(helper: string, socket: string, options: PointerOptions = {}): Promise<Pointer> {
    assertAgentSocket(socket, options.userSockets);
    const child = spawn(helper, [], { env: helperEnv(socket), stdio: ["pipe", "pipe", "pipe"] });
    const lines = createInterface({ input: child.stdout });
    const stderr = stderrTail(child);
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => fail(new InputError("klein-input did not become ready")), options.timeoutMs ?? 3000);
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.kill("SIGKILL");
        reject(error);
      };
      child.once("error", (error) => fail(new InputError(`cannot run klein-input: ${error.message}`)));
      // After stdout has drained: an "err ..." it printed on the way out wins (below).
      child.once("close", (code, sig) => {
        const detail = stderr();
        fail(new InputError(`klein-input exited (${sig ?? code}) before it was ready${detail ? `: ${detail}` : ""}`));
      });
      child.stdin.on("error", () => {});
      lines.once("line", (line) => {
        const ready = /^ready (\d+) (\d+)$/.exec(line);
        if (!ready) return fail(new InputError(line.replace(/^err /, "klein-input: ")));
        settled = true;
        clearTimeout(timer);
        child.removeAllListeners("close");
        child.removeAllListeners("error");
        const size = { width: Number(ready[1]), height: Number(ready[2]) };
        resolve(new Pointer(child, lines, size, stderr, options.commandTimeoutMs ?? 5000));
      });
    });
  }

  get pid(): number | undefined {
    return this.#child.pid;
  }

  get closed(): boolean {
    return this.#closed !== undefined;
  }

  send(command: PointerCommand): Promise<void> {
    return this.#exclusive(() => this.#send(command));
  }

  move(x: number, y: number): Promise<void> {
    return this.send({ type: "move", x, y });
  }

  /** Moves (when given a point) and clicks, as one operation. */
  click(at?: { x: number; y: number }, options: { button?: PointerButton; count?: number } = {}): Promise<void> {
    return this.#exclusive(async () => {
      if (at) await this.#send({ type: "move", x: at.x, y: at.y });
      await this.#send({ type: "click", ...options });
    });
  }

  down(button?: PointerButton): Promise<void> {
    return this.send(button ? { type: "down", button } : { type: "down" });
  }

  up(button?: PointerButton): Promise<void> {
    return this.send(button ? { type: "up", button } : { type: "up" });
  }

  /** Wheel steps; positive dy scrolls down. Moves there first, as one operation, when given a point. */
  scroll(dx: number, dy: number, at?: { x: number; y: number }): Promise<void> {
    return this.#exclusive(async () => {
      if (at) await this.#send({ type: "move", x: at.x, y: at.y });
      await this.#send({ type: "scroll", dx, dy });
    });
  }

  drag(from: { x: number; y: number }, to: { x: number; y: number }, button?: PointerButton): Promise<void> {
    return this.send(button ? { type: "drag", from, to, button } : { type: "drag", from, to });
  }

  /** Ends the helper; it releases any held buttons on the way out. */
  async close(): Promise<void> {
    this.#child.stdin.end();
    const timer = setTimeout(() => this.#child.kill("SIGKILL"), 1000);
    await this.#gone;
    clearTimeout(timer);
  }

  /** Runs `operation` after every operation queued before it has settled. */
  #exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(operation, operation);
    this.#queue = result.catch(() => undefined);
    return result;
  }

  async #send(command: PointerCommand): Promise<void> {
    if (this.#closed) throw this.#closed;
    const line = pointerLine(command, this.width, this.height);
    const timeoutMs = this.#commandTimeoutMs + (command.type === "click" || command.type === "drag" ? 1000 : 0);
    await new Promise<void>((resolve, reject) => {
      // A helper stuck in a roundtrip means the compositor is stuck; end it,
      // which fails everything pending, and the desktop starts a new one.
      const timer = setTimeout(() => {
        this.#fail(new InputError(`klein-input did not answer "${line}" within ${timeoutMs} ms`));
        this.#child.kill("SIGKILL");
      }, timeoutMs);
      this.#pending.push({
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.#child.stdin.write(`${line}\n`);
    });
    if (command.type === "move") this.position = { x: command.x, y: command.y };
    if (command.type === "drag") this.position = { ...command.to };
  }

  #fail(error: Error): void {
    this.#closed ??= error;
    this.#lines.close();
    for (const pending of this.#pending.splice(0)) pending.reject(error);
  }
}

// ---------------------------------------------------------------------------
// Keyboard (wtype)

const MODIFIERS: Record<string, string> = {
  ctrl: "ctrl",
  control: "ctrl",
  shift: "shift",
  alt: "alt",
  option: "alt",
  altgr: "altgr",
  super: "logo",
  logo: "logo",
  meta: "logo",
  win: "logo",
  cmd: "logo",
  command: "logo",
};

// Friendly names models use, mapped to XKB keysym names.
const KEY_ALIASES: Record<string, string> = {
  enter: "Return",
  return: "Return",
  esc: "Escape",
  escape: "Escape",
  tab: "Tab",
  space: "space",
  backspace: "BackSpace",
  delete: "Delete",
  del: "Delete",
  insert: "Insert",
  home: "Home",
  end: "End",
  pageup: "Page_Up",
  pagedown: "Page_Down",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  menu: "Menu",
  plus: "plus",
  minus: "minus",
  "-": "minus",
  "=": "equal",
  "/": "slash",
  "\\": "backslash",
  ".": "period",
  ",": "comma",
  ";": "semicolon",
  "'": "apostrophe",
  "`": "grave",
  "[": "bracketleft",
  "]": "bracketright",
};

/** An XKB keysym name ("a", "Page_Down", "XF86AudioPlay"; never a bare "_"). */
const KEYSYM = /^[A-Za-z0-9][A-Za-z0-9_]*$/;

/**
 * wtype arguments for a chord like "ctrl+shift+t", "alt+Tab" or "Return":
 * press the modifiers, type the key, release the modifiers in reverse.
 */
export function keyComboArgs(combo: string): string[] {
  const parts = combo.split("+").map((part) => part.trim());
  // "ctrl++" means ctrl and the plus key.
  if (combo.endsWith("++")) parts.splice(-2, 2, "plus");
  const key = parts.pop();
  if (!key) throw new RangeError(`empty key combo ${JSON.stringify(combo)}`);
  const mods = parts.map((part) => {
    const mod = MODIFIERS[part.toLowerCase()];
    if (!mod) throw new RangeError(`unknown modifier ${JSON.stringify(part)} in ${JSON.stringify(combo)}`);
    return mod;
  });
  const keysym = KEY_ALIASES[key.toLowerCase()] ?? (/^f([1-9]|1[0-9]|2[0-4])$/i.test(key) ? key.toUpperCase() : key);
  if (!KEYSYM.test(keysym)) throw new RangeError(`unknown key ${JSON.stringify(key)} (use an XKB keysym name)`);
  const args: string[] = [];
  for (const mod of mods) args.push("-M", mod);
  args.push("-k", keysym);
  for (const mod of [...mods].reverse()) args.push("-m", mod);
  return args;
}

export interface KeyboardOptions {
  wtype?: string;
  run?: Runner;
  /** Delay between keystrokes in ms (wtype -d). */
  delayMs?: number;
  timeoutMs?: number;
  userSockets?: string[];
  /** Ends wtype at once, e.g. halfway through a long text when the user stops the agent. */
  signal?: AbortSignal;
}

async function wtype(socket: string, args: string[], input: string | undefined, options: KeyboardOptions): Promise<void> {
  assertAgentSocket(socket, options.userSockets);
  const run = options.run ?? runFile;
  const result = await run(options.wtype ?? "wtype", args, {
    env: helperEnv(socket),
    timeoutMs: options.timeoutMs ?? 15000,
    ...(input === undefined ? {} : { input }),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (options.signal?.aborted) throw new InputError("wtype was stopped");
  if (result.code !== 0) throw new InputError(`wtype failed: ${result.stderr.trim() || `exit ${result.code}`}`);
}

/** Types unicode text into the desktop's focused window (read from stdin, so no text is ever an option). */
export async function typeText(socket: string, text: string, options: KeyboardOptions = {}): Promise<void> {
  if (text.length === 0) return;
  const args = options.delayMs ? ["-d", String(Math.max(0, Math.round(options.delayMs))), "-"] : ["-"];
  await wtype(socket, args, text, options);
}

/** Presses one chord, e.g. "ctrl+l" or "Return". */
export async function pressKeys(socket: string, combo: string, options: KeyboardOptions = {}): Promise<void> {
  await wtype(socket, keyComboArgs(combo), undefined, options);
}

// ---------------------------------------------------------------------------
// The user's keys, when they take over an agent desktop in Klein

/** A key press as the browser reports it (KeyboardEvent.key, .code and its modifiers). */
export interface DomKey {
  key: string;
  /** The physical key ("Digit1", "KeyA"), for a chord whose key is no keysym (Ctrl+Shift+1 reports "!"). */
  code?: string;
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
  meta?: boolean;
}

/** KeyboardEvent.key names that are not characters, as XKB keysyms. */
const DOM_KEYSYMS: Record<string, string> = {
  Enter: "Return",
  Backspace: "BackSpace",
  Tab: "Tab",
  Escape: "Escape",
  Delete: "Delete",
  Insert: "Insert",
  Home: "Home",
  End: "End",
  PageUp: "Page_Up",
  PageDown: "Page_Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ContextMenu: "Menu",
  " ": "space",
};

/** KeyboardEvent.code names of the US layout's punctuation keys, as XKB keysyms (letters and digits are worked out). */
const DOM_CODES: Record<string, string> = {
  Space: "space",
  Minus: "minus",
  Equal: "equal",
  BracketLeft: "bracketleft",
  BracketRight: "bracketright",
  Backslash: "backslash",
  Semicolon: "semicolon",
  Quote: "apostrophe",
  Backquote: "grave",
  Comma: "comma",
  Period: "period",
  Slash: "slash",
  IntlBackslash: "less",
};

/** The keysym of the physical key `code` on a US layout ("Digit1" is "1"), if it has one. */
function codeKeysym(code: string): string | undefined {
  const letter = /^Key([A-Z])$/.exec(code);
  if (letter) return letter[1]!.toLowerCase();
  const digit = /^Digit([0-9])$/.exec(code);
  if (digit) return digit[1];
  return DOM_CODES[code];
}

/** Modifiers on their own type nothing; they ride along with the next key. */
const DOM_MODIFIERS = new Set(["Shift", "Control", "Alt", "AltGraph", "Meta", "Super", "Hyper", "CapsLock", "NumLock", "Fn"]);

/**
 * What a key the user pressed over the live view types on the agent desktop:
 * text for a character (wtype types any Unicode), a chord such as
 * "ctrl+shift+t" or "Return" for the rest, or undefined for a key that has
 * no keysym (a lone modifier, a dead key, a media key). A chord whose key
 * is a character with no keysym name ("!" from Ctrl+Shift+1, "é" on a
 * French layout) is sent as the physical key, with Shift.
 */
export function userKey(event: DomKey): { text: string } | { combo: string } | undefined {
  const { key } = event;
  if (DOM_MODIFIERS.has(key) || key === "Dead" || key === "Unidentified") return undefined;
  const chord = event.ctrl || event.alt || event.meta;
  // A character typed as is: the layout already applied Shift (and AltGr).
  if ([...key].length === 1 && !chord) return { text: key };
  const named = DOM_KEYSYMS[key] ?? (/^F([1-9]|1[0-9]|2[0-4])$/.test(key) ? key : undefined);
  const base = named ?? ([...key].length === 1 ? key.toLowerCase() : undefined);
  const physical = event.code ? codeKeysym(event.code) : undefined;
  // [keysym, whether Shift goes with it]: a shifted character already has Shift in it.
  const candidates: Array<[string, boolean]> = [];
  if (base !== undefined) candidates.push([base === "+" ? "plus" : base, named !== undefined || /^[a-z]$/.test(base)]);
  if (chord && physical !== undefined) candidates.push([physical, true]);
  for (const [keysym, shifted] of candidates) {
    const mods = [event.ctrl && "ctrl", event.alt && "alt", event.meta && "super", event.shift && shifted && "shift"].filter(
      (mod): mod is string => typeof mod === "string",
    );
    const combo = [...mods, keysym].join("+");
    try {
      keyComboArgs(combo);
      return { combo };
    } catch {
      // Not a keysym: try the physical key.
    }
  }
  return undefined;
}
