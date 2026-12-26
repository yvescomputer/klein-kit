import { createConnection } from "node:net";
import { join } from "node:path";
import { luaCall } from "./lua-escape.js";
import type { LuaValue } from "./lua-escape.js";
import { runFile } from "./proc.js";
import type { Runner } from "./proc.js";

/** One entry of `hyprctl instances -j`. */
export interface HyprInstance {
  instance: string;
  time: number;
  pid: number;
  wl_socket: string;
}

/** The fields of `hyprctl -j clients` Klein relies on. */
export interface HyprClient {
  address: string;
  mapped: boolean;
  hidden: boolean;
  at: [number, number];
  size: [number, number];
  workspace: { id: number; name: string };
  floating: boolean;
  /** Shown on every workspace (absent from older Hyprlands). */
  pinned?: boolean;
  /** 0: not fullscreen. */
  fullscreen?: number;
  pid: number;
  class: string;
  title: string;
  initialClass: string;
  initialTitle: string;
  focusHistoryID: number;
  stableId?: string;
}

export interface HyprWorkspaceRef {
  id: number;
  name: string;
}

/** What the monitors of a compositor show (see Hypr.shownWorkspaces). */
export interface ShownWorkspaces {
  /** Each monitor's regular workspace. */
  active: string[];
  /** The special workspaces open on some monitor. */
  special: string[];
}

export class HyprError extends Error {
  constructor(
    message: string,
    readonly instance: string,
  ) {
    super(message);
    this.name = "HyprError";
  }
}

export interface HyprOptions {
  /** hyprctl binary (default: from PATH). */
  hyprctl?: string;
  run?: Runner;
  timeoutMs?: number;
  /** Where the instance's sockets live, for ping() (default $XDG_RUNTIME_DIR). */
  runtimeDir?: string;
}

// <commit>_<epoch>_<random>, as Hyprland names its runtime directory. Never
// a bare number: hyprctl reads `-i 0` as "the first instance in the list",
// which is usually the user's own compositor.
const SIGNATURE = /^[A-Za-z0-9]*_[0-9]+_[0-9]+$/;

/**
 * hyprctl without an implicit instance: HYPRLAND_INSTANCE_SIGNATURE is removed
 * from its environment, so a call that somehow lost its `-i` fails instead of
 * silently landing on the user's compositor.
 */
function hyprctlEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.HYPRLAND_INSTANCE_SIGNATURE;
  return env;
}

/**
 * hyprctl bound to one compositor instance. Every request carries `-i
 * <signature>`; there is no default instance, so "which compositor" is always
 * an explicit decision at the call site (the user's host, an agent desktop,
 * or a test host).
 */
/** Read-only JSON commands safe to dispatch directly on Hyprland's `.socket.sock` without spawning hyprctl. */
const DIRECT_JSON_COMMANDS = new Set(["clients", "monitors", "activewindow", "activeworkspace", "cursorpos", "version"]);

export class Hypr {
  readonly instance: string;
  readonly #hyprctl: string;
  readonly #run: Runner;
  readonly #directSocket: boolean;
  readonly #timeoutMs: number;
  readonly #runtimeDir: string;

  constructor(instance: string, options: HyprOptions = {}) {
    if (!SIGNATURE.test(instance)) throw new TypeError(`not a Hyprland instance signature: ${JSON.stringify(instance)}`);
    this.instance = instance;
    this.#hyprctl = options.hyprctl ?? "hyprctl";
    this.#run = options.run ?? runFile;
    this.#directSocket = options.run === undefined && options.hyprctl === undefined;
    this.#timeoutMs = options.timeoutMs ?? 5000;
    this.#runtimeDir = options.runtimeDir ?? (process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 0}`);
  }

  /** Sends one raw Hyprland IPC request directly over `.socket.sock` (avoids spawning hyprctl). */
  #socketRequest(payload: string): Promise<string> {
    const path = join(this.#runtimeDir, "hypr", this.instance, ".socket.sock");
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let settled = false;
      const socket = createConnection(path, () => socket.end(payload));
      const done = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        if (error) reject(error);
        else resolve(chunks.length === 1 ? chunks[0]!.toString("utf8") : Buffer.concat(chunks).toString("utf8"));
      };
      const timer = setTimeout(() => done(new HyprError(`hypr socket timed out after ${this.#timeoutMs} ms`, this.instance)), this.#timeoutMs);
      socket.on("data", (chunk: Buffer) => chunks.push(chunk));
      socket.once("error", (error) => done(new HyprError(`Couldn't connect to ${path}: ${error.message}`, this.instance)));
      socket.once("end", () => done());
      socket.once("close", () => done());
    });
  }

  /** Raw `hyprctl -i <instance> ...args` output. */
  async request(args: readonly string[]): Promise<string> {
    if (this.#directSocket && args.length === 2 && args[0] === "-j" && DIRECT_JSON_COMMANDS.has(args[1]!)) {
      const out = await this.#socketRequest(`j/${args[1]!}`);
      if (/^(HYPRLAND_INSTANCE_SIGNATURE not set|Couldn't connect to|no such instance)/m.test(out)) {
        throw new HyprError(`hyprctl: ${out.trim()}`, this.instance);
      }
      return out;
    }
    const result = await this.#run(this.#hyprctl, ["-i", this.instance, ...args], {
      env: hyprctlEnv(),
      timeoutMs: this.#timeoutMs,
    });
    const out = result.stdout.toString("utf8");
    if (result.code !== 0) {
      throw new HyprError(`hyprctl ${args[0] ?? ""} failed: ${(result.stderr || out).trim() || `exit ${result.code}`}`, this.instance);
    }
    // hyprctl exits 0 even when it cannot reach the instance.
    if (/^(HYPRLAND_INSTANCE_SIGNATURE not set|Couldn't connect to|no such instance)/m.test(out)) {
      throw new HyprError(`hyprctl: ${out.trim()}`, this.instance);
    }
    return out;
  }

  async json<T>(command: string, ...args: string[]): Promise<T> {
    const out = await this.request(["-j", command, ...args]);
    try {
      return JSON.parse(out) as T;
    } catch {
      throw new HyprError(`hyprctl -j ${command} returned non-JSON: ${out.trim().slice(0, 200)}`, this.instance);
    }
  }

  /** Runs Lua in the compositor. Hyprland answers "ok" or the error text. */
  async eval(lua: string): Promise<void> {
    const out = (await this.request(["eval", lua])).trim();
    if (out !== "ok") throw new HyprError(`hyprctl eval failed: ${out || "no reply"}`, this.instance);
  }

  /** `hl.exec_cmd(command, rules)`: `command` is a shell line built with shellCommand(). */
  exec(command: string, rules?: Record<string, LuaValue>): Promise<void> {
    return this.eval(rules === undefined ? luaCall("hl.exec_cmd", command) : luaCall("hl.exec_cmd", command, rules));
  }

  /** `hl.dispatch(hl.dsp.<name>(args))`, e.g. dispatch("window.move", {...}). */
  dispatch(name: string, args?: Record<string, LuaValue>): Promise<void> {
    const call = args === undefined ? luaCall(`hl.dsp.${name}`) : luaCall(`hl.dsp.${name}`, args);
    return this.eval(`hl.dispatch(${call})`);
  }

  clients(): Promise<HyprClient[]> {
    return this.json<HyprClient[]>("clients");
  }

  /** The focused window, or undefined (hyprctl prints `{}` when there is none). */
  async activeWindow(): Promise<HyprClient | undefined> {
    const window = await this.json<Partial<HyprClient>>("activewindow");
    return window.address ? (window as HyprClient) : undefined;
  }

  activeWorkspace(): Promise<HyprWorkspaceRef> {
    return this.json<HyprWorkspaceRef>("activeworkspace");
  }

  /** The workspaces the monitors show right now, by name. */
  async shownWorkspaces(): Promise<ShownWorkspaces> {
    const monitors = await this.json<Array<{ activeWorkspace?: HyprWorkspaceRef; specialWorkspace?: HyprWorkspaceRef }>>("monitors");
    return {
      active: monitors.flatMap((monitor) => (monitor.activeWorkspace ? [monitor.activeWorkspace.name] : [])),
      special: monitors.flatMap((monitor) => (monitor.specialWorkspace?.id ? [monitor.specialWorkspace.name] : [])),
    };
  }

  /**
   * The special workspaces shown on some monitor right now. While one is,
   * Hyprland 0.56 sends no frames to windows on any other special workspace
   * (shouldRenderWindow counts every special window as rendered while any
   * monitor shows a special workspace, so the render_unfocused timer skips
   * them). Agent desktops move to a hidden regular workspace meanwhile (see
   * AgentDesktop.keepDrawing); a test host cannot.
   */
  async shownSpecialWorkspaces(): Promise<string[]> {
    return (await this.shownWorkspaces()).special;
  }

  /**
   * Whether a window of process `pid` is where the user can see it: mapped,
   * not hidden, on a workspace some monitor shows (its active one, or the
   * special one open on it). undefined when the process has no window here.
   */
  async windowShown(pid: number): Promise<boolean | undefined> {
    const [clients, monitors] = await Promise.all([
      this.clients(),
      this.json<Array<{ activeWorkspace?: { id: number }; specialWorkspace?: { id: number } }>>("monitors"),
    ]);
    const windows = clients.filter((client) => client.pid === pid && client.mapped);
    if (windows.length === 0) return undefined;
    const shown = new Set(monitors.flatMap((monitor) => [monitor.activeWorkspace?.id, monitor.specialWorkspace?.id || undefined]).filter((id) => id !== undefined));
    return windows.some((window) => !window.hidden && shown.has(window.workspace.id));
  }

  cursorPos(): Promise<{ x: number; y: number }> {
    return this.json<{ x: number; y: number }>("cursorpos");
  }

  /**
   * A cheap liveness probe for the watchdog: "version" straight on the
   * instance's command socket, without spawning hyprctl. Hyprland answers it
   * from the same event loop that answers its host's Wayland pings.
   */
  ping(timeoutMs = 1000): Promise<void> {
    const path = join(this.#runtimeDir, "hypr", this.instance, ".socket.sock");
    return new Promise((resolve, reject) => {
      let reply = "";
      let settled = false;
      const socket = createConnection(path, () => socket.end("version"));
      const done = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => done(new HyprError(`no reply within ${timeoutMs} ms`, this.instance)), timeoutMs);
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => (reply += chunk));
      socket.once("error", (error) => done(new HyprError(`ping failed: ${error.message}`, this.instance)));
      socket.once("close", () =>
        done(reply.startsWith("Hyprland") ? undefined : new HyprError(`unexpected ping reply: ${reply.slice(0, 80)}`, this.instance)),
      );
    });
  }

  async version(): Promise<string> {
    return (await this.json<{ version?: string; tag?: string }>("version")).version ?? "";
  }

  /** The instance's event socket (socket2), which streams `name>>data` lines. */
  get eventSocket(): string {
    return join(this.#runtimeDir, "hypr", this.instance, ".socket2.sock");
  }
}

// ---------------------------------------------------------------------------
// An agent desktop's own instance

/**
 * Lua source with string literals and comments blanked out ("" and a space),
 * so that what is left is code. Text inside a quoted argument (an app's argv
 * in hl.exec_cmd) is never mistaken for a call.
 */
export function luaCode(lua: string): string {
  let out = "";
  let i = 0;
  const longBracket = (at: number) => /^\[(=*)\[/.exec(lua.slice(at, at + 64))?.[1];
  const skipLong = (at: number, level: string) => {
    const end = lua.indexOf(`]${level}]`, at + level.length + 2);
    return end < 0 ? lua.length : end + level.length + 2;
  };
  while (i < lua.length) {
    const c = lua[i]!;
    if (c === "-" && lua[i + 1] === "-") {
      const level = longBracket(i + 2);
      if (level !== undefined) i = skipLong(i + 2, level);
      else {
        const newline = lua.indexOf("\n", i);
        i = newline < 0 ? lua.length : newline;
      }
      out += " ";
    } else if (c === "[" && longBracket(i) !== undefined) {
      i = skipLong(i, longBracket(i)!);
      out += '""';
    } else if (c === '"' || c === "'") {
      i++;
      while (i < lua.length && lua[i] !== c && lua[i] !== "\n") i += lua[i] === "\\" ? 2 : 1;
      i++;
      out += '""';
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/**
 * Why a request to an agent desktop's compositor is refused, if it is. A new
 * output of a nested Hyprland is a new window on the user's compositor, where
 * none of the spawn's rules apply: measured, `output create wayland` opened
 * one on the host's visible workspace and focused it. Plugins are native code
 * inside the compositor. So the `output` and `plugin` commands are refused,
 * and so is Lua that reaches hl.monitor, hl.output or hl.plugin, or reaches
 * `hl` (or the globals) other than by a plain `hl.<name>`, which would get
 * round that check. The desktop's one monitor is set in its config file.
 *
 * This only covers requests Klein sends. Processes inside the desktop can
 * reach its socket themselves; the host watcher (leak-watch.ts) catches what
 * they open on the host.
 */
export function desktopRequestRefusal(args: readonly string[]): string | undefined {
  // Another instance, or several commands in one.
  const flag = args.find((arg) => arg === "-i" || arg === "--instance" || arg === "--batch");
  if (flag) return `hyprctl ${flag}`;
  const at = args.findIndex((arg) => !arg.startsWith("-"));
  const command = args[at];
  if (command === "output" || command === "plugin") return `hyprctl ${command}`;
  if (command === "eval" || command === "dispatch") {
    const code = luaCode(args.slice(at + 1).join(" "));
    if (/\bhl\s*\.\s*(monitor|output|plugin)\b/.test(code)) return "Lua that configures outputs or plugins";
    if (/\bhl\b(?!\s*\.\s*[A-Za-z_])|\b(_G|_ENV|load|loadstring|loadfile|dofile|require|rawget|getfenv)\b/.test(code)) {
      return "Lua that reaches hl indirectly";
    }
  }
  return undefined;
}

/**
 * hyprctl for an agent desktop's nested compositor: a Hypr that refuses
 * requests which could put a window on the user's compositor (see
 * desktopRequestRefusal).
 */
export class DesktopHypr extends Hypr {
  override async request(args: readonly string[]): Promise<string> {
    const refused = desktopRequestRefusal(args);
    if (refused) throw new HyprError(`refusing ${refused} on an agent desktop: it could open a window on the user's compositor`, this.instance);
    return super.request(args);
  }
}

/**
 * Every running Hyprland of this user (`hyprctl instances -j`). This is the
 * one hyprctl call that addresses no instance: it only lists sockets.
 */
export async function listInstances(options: HyprOptions = {}): Promise<HyprInstance[]> {
  const run = options.run ?? runFile;
  const result = await run(options.hyprctl ?? "hyprctl", ["instances", "-j"], {
    env: hyprctlEnv(),
    timeoutMs: options.timeoutMs ?? 5000,
  });
  if (result.code !== 0) throw new HyprError(`hyprctl instances failed: ${result.stderr.trim()}`, "");
  const out = result.stdout.toString("utf8").trim();
  if (!out.startsWith("[")) return [];
  return JSON.parse(out) as HyprInstance[];
}

/**
 * The user's own compositor, from Klein's environment. Callers pass the
 * result to `new Hypr()` explicitly; nothing reads it implicitly.
 */
export function hostInstance(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const signature = env.HYPRLAND_INSTANCE_SIGNATURE;
  return signature && SIGNATURE.test(signature) ? signature : undefined;
}
