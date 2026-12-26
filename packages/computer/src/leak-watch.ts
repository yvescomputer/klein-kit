// Defense in depth for the promise the spawn's window rules cannot keep on
// their own: an agent desktop never puts a window on the user's screen. The
// rules (hidden special workspace, no focus, render unfocused) apply to the
// window the nested Hyprland opens at spawn; Hyprland drops an exec rule
// soon after. A later window from the same compositor (a new output) or one
// an agent app opens on the user's display by path lands on the user's
// visible workspace, focused (measured with `output create wayland`).
//
// So while a Klein process runs agent desktops on a compositor, it listens to
// that compositor's event socket (one connection per compositor, shared by
// its desktops) and moves any window that comes from a desktop, other than
// the desktop's own, to the desktop's hidden workspace the moment it opens.
// What the desktop does about it (log, and stop on a repeat) is up to it.
// The same connection tells the desktops when the host's monitors start or
// stop showing a special workspace, which decides where their own window
// has to sit to keep drawing (AgentDesktop.keepDrawing). Hyprland drops a
// reader that falls behind: the watcher then tells the desktops it is blind
// (onWatchLost), connects again by itself until it can, and tells them when
// it sees again (onWatchRestored).

import { createConnection } from "node:net";
import type { Socket } from "node:net";
import type { Hypr, ShownWorkspaces } from "./hypr.js";
import { luaCall } from "./lua-escape.js";
import { DESKTOP_MARKER, OWNER_MARKER } from "./markers.js";
import { readEnviron } from "./proc.js";

/**
 * The move of a desktop's window back to its hidden workspace. Unlike an
 * exec rule, the dispatcher takes no " silent" suffix (it would become part
 * of the workspace name); follow = false is what keeps the user's view where
 * it is.
 */
export function hostWindowMove(workspace: string, address: string) {
  return { workspace, follow: false, window: `address:${address}` };
}

/**
 * Lua that moves a window to `workspace` without following it and makes it
 * unfocusable and rendering while hidden, as the spawn's rules would have.
 */
export function hideWindowLua(workspace: string, address: string): string {
  const target = `address:${address}`;
  return [
    `hl.dispatch(${luaCall("hl.dsp.window.move", hostWindowMove(workspace, address))})`,
    ...["no_focus", "render_unfocused"].map(
      (prop) => `hl.dispatch(${luaCall("hl.dsp.window.set_prop", { prop, value: "1", window: target })})`,
    ),
  ].join("; ");
}

/**
 * Lua for Pop out, which the user asked for: a desktop's window moves to a
 * workspace of theirs without following it (they switch there themselves)
 * and becomes focusable, so their own pointer and keyboard can use it.
 * hideWindowLua undoes it.
 */
export function showWindowLua(workspace: number, address: string): string {
  if (!Number.isInteger(workspace) || workspace < 1) throw new RangeError(`not a workspace number: ${workspace}`);
  const target = `address:${address}`;
  return [
    `hl.dispatch(${luaCall("hl.dsp.window.move", { workspace, follow: false, window: target })})`,
    `hl.dispatch(${luaCall("hl.dsp.window.set_prop", { prop: "no_focus", value: "0", window: target })})`,
  ].join("; ");
}

/** A window that came from an agent desktop but is not its own host window. */
export interface HostLeak {
  /** On the host, "0x...". */
  address: string;
  pid: number;
  /** Where it opened, before it was moved. */
  workspace: string;
  class: string;
  title: string;
  /** Whether the move to the hidden workspace went through. */
  moved: boolean;
}

export interface WatchedDesktop {
  readonly id: string;
  readonly owner: string;
  /** The nested compositor's pid. */
  readonly pid: number;
  /** Its hidden workspace on the host (special:kleinagent-<id>). */
  readonly workspace: string;
  /** Its own window on the host, the one window it is meant to have there. */
  readonly hostAddress: string;
  onLeak(leak: HostLeak): void;
  /**
   * What the host's monitors show may have changed: a special workspace
   * opened or closed, a workspace was switched to or moved, a monitor came
   * or went (see AgentDesktop.keepDrawing). Once per burst of such events,
   * with the events and one read of what the monitors show, shared by every
   * desktop of the host.
   */
  onShownChange?(events: readonly HostEvent[], shown: Promise<ShownWorkspaces>): void;
  /**
   * The watcher lost the host's event socket: from now on nothing tells the
   * desktop what the monitors show, nor catches its stray windows, until
   * onWatchRestored. Also when the desktop is added while it is lost.
   */
  onWatchLost?(): void;
  /**
   * The watcher connected again (it keeps trying, at most once per
   * WatchHostOptions.retryMs); events it missed meanwhile are gone.
   */
  onWatchRestored?(): void;
}

/** One line of the host's event socket, `name>>data`. */
export interface HostEvent {
  name: string;
  data: string;
}

/** Host events after which a monitor may show other workspaces than before. */
const SHOWN_CHANGES = new Set(["activespecial", "workspace", "moveworkspace", "monitoradded", "monitorremoved"]);

/** One desktop's share of the watch on its host. */
export interface HostWatch {
  /** Starts guarding `desktop`'s windows, until release(). */
  add(desktop: WatchedDesktop): void;
  /** Safe to call more than once; the last one closes the connection. */
  release(): void;
}

/** Pause between attempts to connect again after the event socket was lost (see WatchHostOptions). */
const RETRY_MS = 10_000;

class HostWatcher {
  readonly desktops = new Set<WatchedDesktop>();
  /** The first connection: rejects if there is none. */
  readonly ready: Promise<void>;
  users = 0;
  /** Released by its last desktop (or it never connected): done for good. */
  closed = false;
  /** Lost the event socket and not connected again yet. */
  lost = false;
  readonly #host: Hypr;
  readonly #retryMs: number;
  #socket: Socket;
  /** When the last connection was attempted, for the pause between attempts. */
  #attemptedAt = 0;
  #retry: NodeJS.Timeout | undefined;
  /** The SHOWN_CHANGES events since the last onShownChange. */
  #shownChanges: HostEvent[] = [];

  constructor(host: Hypr, retryMs: number) {
    this.#host = host;
    this.#retryMs = retryMs;
    const socket = this.#connect();
    this.#socket = socket;
    this.ready = new Promise((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    // Without a first connection there is nothing to watch: the desktops waiting on `ready` say so.
    this.ready.catch(() => this.close());
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.#retry);
    this.#socket.destroy();
    if (watchers.get(this.#host.instance) === this) watchers.delete(this.#host.instance);
  }

  #connect(): Socket {
    this.#attemptedAt = Date.now();
    const socket = createConnection(this.#host.eventSocket);
    let connected = false;
    socket.once("connect", () => {
      connected = true;
      if (this.lost && !this.closed) this.#restored();
    });
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      if (socket !== this.#socket) return;
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        this.#onEvent(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
      }
    });
    // Each error is followed by "close".
    socket.on("error", () => {});
    socket.once("close", () => {
      if (this.closed || socket !== this.#socket) return;
      // Hyprland drops a reader that falls behind; the compositor may well still be there.
      if (connected) this.#lost();
      // An attempt to connect again failed: the next one comes after the pause.
      else if (this.lost) this.#retryLater();
      // The first connection failed: `ready` rejects.
    });
    return socket;
  }

  #lost(): void {
    this.lost = true;
    this.#shownChanges = [];
    if (this.desktops.size > 0) console.warn(`klein computer: lost the event socket of ${this.#host.instance}; connecting again`);
    for (const desktop of [...this.desktops]) desktop.onWatchLost?.();
    this.#retryLater();
  }

  /** Connects again once the pause since the last attempt is over, and keeps trying until it does. */
  #retryLater(): void {
    const wait = Math.max(0, this.#attemptedAt + this.#retryMs - Date.now());
    this.#retry = setTimeout(() => {
      this.#retry = undefined;
      if (this.closed) return;
      this.#socket.destroy();
      this.#socket = this.#connect();
    }, wait);
    this.#retry.unref();
  }

  #restored(): void {
    this.lost = false;
    if (this.desktops.size > 0) console.warn(`klein computer: watching ${this.#host.instance} again`);
    for (const desktop of [...this.desktops]) desktop.onWatchRestored?.();
  }

  #onEvent(line: string): void {
    const split = line.indexOf(">>");
    if (split < 0 || this.desktops.size === 0) return;
    const name = line.slice(0, split);
    if (SHOWN_CHANGES.has(name)) {
      // A burst (a workspace switch sends several) shares one read of the monitors.
      if (this.#shownChanges.push({ name, data: line.slice(split + 2) }) === 1) setImmediate(() => this.#onShownChanges());
      return;
    }
    if (name !== "openwindow") return;
    // openwindow>>ADDRESS,WORKSPACE,CLASS,TITLE (the title may contain commas)
    const [address = "", workspace = "", cls = "", ...title] = line.slice(split + 2).split(",");
    void this.#check(`0x${address}`, workspace, cls, title.join(",")).catch((error: unknown) => {
      console.warn(`klein computer: could not check host window 0x${address}: ${(error as Error).message}`);
    });
  }

  #onShownChanges(): void {
    const events = this.#shownChanges;
    this.#shownChanges = [];
    if (this.closed || this.desktops.size === 0) return;
    const shown = this.#host.shownWorkspaces();
    // Each desktop handles a failed read; this is for when there is none left to.
    shown.catch(() => {});
    for (const desktop of this.desktops) desktop.onShownChange?.(events, shown);
  }

  async #check(address: string, workspace: string, cls: string, title: string): Promise<void> {
    const client = (await this.#host.clients()).find((c) => c.address === address);
    if (!client) return;
    const desktop = await this.#desktopOf(client.pid);
    if (!desktop || desktop.hostAddress === address) return;
    let moved = true;
    try {
      await this.#host.eval(hideWindowLua(desktop.workspace, address));
    } catch (error) {
      moved = false;
      console.warn(`klein computer: could not hide ${address} of agent desktop ${desktop.id}: ${(error as Error).message}`);
    }
    desktop.onLeak({ address, pid: client.pid, workspace, class: cls, title, moved });
  }

  /** The watched desktop a host window's process belongs to: its compositor, or a process carrying its marker. */
  async #desktopOf(pid: number): Promise<WatchedDesktop | undefined> {
    for (const desktop of this.desktops) if (desktop.pid === pid) return desktop;
    const env = await readEnviron(pid);
    const id = env?.get(DESKTOP_MARKER);
    if (!id) return undefined;
    for (const desktop of this.desktops) if (desktop.id === id && desktop.owner === env?.get(OWNER_MARKER)) return desktop;
    return undefined;
  }
}

const watchers = new Map<string, HostWatcher>();

export interface WatchHostOptions {
  /**
   * After the event socket is lost, the pause between attempts to connect
   * again (default 10 s; the first one comes at once unless the last attempt
   * was more recent). Taken by the call that opens the host's watch.
   */
  retryMs?: number;
}

/**
 * Joins (or opens) this process's watch on `host`'s new windows. It needs
 * the host's event socket to begin with; once it has had it, it connects
 * again by itself whenever it is lost.
 */
export async function watchHost(host: Hypr, options: WatchHostOptions = {}): Promise<HostWatch> {
  let watcher = watchers.get(host.instance);
  if (!watcher || watcher.closed) {
    watcher = new HostWatcher(host, options.retryMs ?? RETRY_MS);
    watchers.set(host.instance, watcher);
  }
  // Counted before the await, so a release in between cannot close it under us.
  watcher.users++;
  let desktop: WatchedDesktop | undefined;
  let released = false;
  const lease: HostWatch = {
    add(added) {
      desktop = added;
      watcher.desktops.add(added);
      // A desktop joins late (after its spawn): it missed the loss, but must know.
      if (watcher.lost || watcher.closed) {
        queueMicrotask(() => {
          if ((watcher.lost || watcher.closed) && watcher.desktops.has(added)) added.onWatchLost?.();
        });
      }
    },
    release() {
      if (released) return;
      released = true;
      if (desktop) watcher.desktops.delete(desktop);
      if (--watcher.users === 0) watcher.close();
    },
  };
  try {
    await watcher.ready;
  } catch (error) {
    lease.release();
    throw new Error(`cannot watch ${host.instance} for stray windows: ${(error as Error).message}`);
  }
  return lease;
}
