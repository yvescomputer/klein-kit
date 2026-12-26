// The user's own open windows on Linux. Klein finds them on the user's
// compositor, sees one window at a time (grim -T, which reads that window's
// pixels and nothing else), and acts on them only through accessibility:
// pressing a button or filling a field is a call to that one app. Nothing
// here touches the user's seat: no pointer, no keys, no focus, no clipboard.
//
// The user's accessibility bus is only read. If it is not running Klein never
// starts it (asking for its address would), and Klein never turns
// accessibility on: apps the user started without it have no tree, and the
// agent is told so.

import { helperEnv } from "./isolation.js";
import type { Hypr, HyprClient } from "./hypr.js";
import { listInstances } from "./hypr.js";
import { readEnviron, runFile } from "./proc.js";
import type { Runner } from "./proc.js";
import { DESKTOP_MARKER } from "./markers.js";

/** The user's session as Klein reaches it (a test passes a stand-in). */
export interface UserSession {
  hypr: Hypr;
  /** The compositor's Wayland socket, for one-window captures. */
  socket: string;
  /** The session's buses for reading accessibility, or undefined when it isn't running. */
  a11y(): Promise<A11yBuses | undefined>;
}

export interface A11yBuses {
  busAddress: string;
  a11yAddress: string;
  runtimeDir: string;
}

/** The user's session on their own compositor, from Klein's environment. */
export async function hostSession(hypr: Hypr | undefined, env: NodeJS.ProcessEnv = process.env, run: Runner = runFile): Promise<UserSession | undefined> {
  if (!hypr) return undefined;
  const instance = (await listInstances().catch(() => [])).find((entry) => entry.instance === hypr.instance);
  const socket = instance?.wl_socket ?? env["WAYLAND_DISPLAY"];
  if (!socket) return undefined;
  return { hypr, socket, a11y: () => userA11yBuses(env, run) };
}

/**
 * The user's a11y bus, if it already runs. NameHasOwner first: GetAddress
 * would activate the bus (through the user's systemd) when it doesn't.
 */
export async function userA11yBuses(env: NodeJS.ProcessEnv = process.env, run: Runner = runFile): Promise<A11yBuses | undefined> {
  const busAddress = env["DBUS_SESSION_BUS_ADDRESS"];
  const runtimeDir = env["XDG_RUNTIME_DIR"];
  if (!busAddress || !runtimeDir) return undefined;
  const call = (dest: string, path: string, method: string, ...args: string[]) =>
    run("dbus-send", ["--session", "--print-reply", `--dest=${dest}`, path, method, ...args], { env, timeoutMs: 3000 }).catch(() => undefined);
  const owner = await call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus.NameHasOwner", "string:org.a11y.Bus");
  if (owner?.code !== 0 || !/boolean true/.test(owner.stdout.toString())) return undefined;
  const reply = await call("org.a11y.Bus", "/org/a11y/bus", "org.a11y.Bus.GetAddress");
  const a11yAddress = reply?.code === 0 ? /string "([^"]+)"/.exec(reply.stdout.toString())?.[1] : undefined;
  return a11yAddress ? { busAddress, a11yAddress, runtimeDir } : undefined;
}

/** Workspaces Klein's agent desktops and test hosts live on, hidden or parked. */
const KLEIN_WORKSPACE = /^(special:)?klein(agent|test)/;

/**
 * Whether a window on the user's compositor is one of theirs: shown and
 * mapped, and not an agent desktop's or test host's own window (a nested
 * compositor carrying Klein's desktop marker).
 */
export async function isUserWindow(client: HyprClient, procRoot = "/proc"): Promise<boolean> {
  if (!client.mapped || client.hidden) return false;
  if (KLEIN_WORKSPACE.test(client.workspace?.name ?? "")) return false;
  if (client.class === "aquamarine" && (await readEnviron(client.pid, procRoot))?.has(DESKTOP_MARKER)) return false;
  return true;
}

/** Where a capture of one window comes from: grim's toplevel capture, by the window's stable id. */
export interface WindowCaptureOptions {
  quality?: number;
  /** grim -s: e.g. 0.5 to fit 1280x800. */
  scale?: number;
  run?: Runner;
  grim?: string;
  timeoutMs?: number;
}

/**
 * One window of the user's, as a JPEG: grim -T reads that window's own
 * buffer (ext-image-copy-capture), whatever covers it. It is the only call
 * Klein makes on the user's display, and it only reads.
 */
export async function captureUserWindow(socket: string, stableId: string, options: WindowCaptureOptions = {}): Promise<Buffer> {
  if (!/^[0-9a-fA-F]+$/.test(stableId)) throw new Error(`not a window's stable id: ${stableId}`);
  const run = options.run ?? runFile;
  const args = ["-T", stableId, "-t", "jpeg", "-q", String(options.quality ?? 75)];
  if (options.scale !== undefined && options.scale < 1) args.push("-s", String(options.scale));
  args.push("-");
  const result = await run(options.grim ?? "grim", args, { env: helperEnv(socket), timeoutMs: options.timeoutMs ?? 5000 });
  if (result.code !== 0 || result.stdout.length === 0) {
    throw new Error(result.code === null ? "grim timed out" : `grim failed: ${result.stderr.trim() || `exit ${result.code}`}`);
  }
  return result.stdout;
}
