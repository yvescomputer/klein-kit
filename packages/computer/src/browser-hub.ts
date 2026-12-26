// Klein's end of the browser extension: a unix socket in $XDG_RUNTIME_DIR/klein
// (0700, the socket 0600) that the native-messaging host (browser-host.ts)
// connects to once the extension starts it. Messages are JSON, one per line:
//
//   extension -> Klein  {type:"hello", protocol, version, extensionId, browser, userAgent}
//                       {type:"result", id, result} | {type:"error", id, code, message}
//                       {type:"event", event:"stop", chatId?}
//   Klein -> extension  {type:"welcome"} {type:"state", chats}
//                       {type:"call", id, method, params} {type:"cancel", id}
//
// Only a browser with the extension can start the host (Chrome checks its
// manifest's allowed_origins), and only the user's own processes can reach
// the socket. What arrives is page content, which the agent reads as such;
// nothing the extension sends is an instruction to Klein beyond its answers
// and the user's Stop.
//
// One Klein serves the socket at a time: a second one (a development build)
// finds it answering and leaves it to the first.

import { chmod, mkdir, rm } from "node:fs/promises";
import { connect, createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { join } from "node:path";
import { homedir } from "node:os";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { LineSplitter, ToolError } from "./bridge-protocol.js";
import type { ComputerErrorCode } from "./bridge-protocol.js";

/** The native-messaging host's name, as the extension asks for it. */
export const BROWSER_HOST_NAME = "dev.klein.browser";
/** The extension's id, fixed by the key in its manifest; the only one allowed to start the host. */
export const BROWSER_EXTENSION_ID = "jneeceoopnjhlnkfhbfdigfjlannhgng";
/** The protocol this Klein speaks with the extension. */
export const BROWSER_PROTOCOL = 1;

/** Screenshots come this way; nothing else is close. */
const MAX_LINE = 64 * 1024 * 1024;
/** The largest message Chrome delivers to an extension from its host. */
export const MAX_TO_EXTENSION = 1024 * 1024;
const HELLO_TIMEOUT_MS = 10_000;
const DEFAULT_CALL_TIMEOUT_MS = 60_000;

/** As isolation.ts's realRuntimeDir, without what that module pulls in (the host bundles this). */
function runtimeDirOf(env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform === "win32") return homedir();
  if (process.platform === "darwin") return `/tmp/klein-${process.getuid!()}`;
  return env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 0}`;
}

function windowsPipeId(): string {
  // Keep the unpredictable endpoint in the user's profile. A different user
  // must not be able to impersonate Klein by pre-creating a predictable pipe.
  // It survives Disconnect, so reinstalling the extension reaches this hub.
  const dir = join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "Klein");
  const path = join(dir, "browser-pipe-id");
  mkdirSync(dir, { recursive: true });
  try {
    writeFileSync(path, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const id = readFileSync(path, "utf8").trim();
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Klein's browser endpoint file is invalid.");
  return id;
}

export function browserSocketPath(runtimeDir?: string): string {
  if (process.platform === "win32") {
    const id = runtimeDir === undefined ? windowsPipeId() : createHash("sha256").update(runtimeDir).digest("hex");
    return `\\\\.\\pipe\\klein-browser-${id}`;
  }
  return join(runtimeDir ?? runtimeDirOf(), "klein", "browser.sock");
}

const isPipe = (path: string) => path.startsWith("\\\\.\\pipe\\");

/** A browser with the extension, as Settings shows it. */
export interface BrowserConnection {
  id: number;
  /** "Chromium", "Google Chrome", "Brave"... */
  browser: string;
  /** The extension's version. */
  version: string;
  protocol: number;
  userAgent?: string;
  /** When it connected (ms since the epoch). */
  since: number;
}

/** A chat as the extension's popup lists it. */
export interface BrowserChat {
  chatId: string;
  title: string;
  busy: boolean;
}

export interface BrowserHubOptions {
  path: string;
  /** The user pressed Stop in the extension: every chat (no id), or one. */
  onStop?: (chatId?: string) => void;
  /** A browser connected or went away. */
  onChange?: () => void;
  log?: (line: string) => void;
}

/** Another Klein serves the browser socket. */
export class BrowserHubBusy extends Error {
  override name = "BrowserHubBusy";
}

/** What the extension's error codes mean to the agent. */
const CODES: Record<string, ComputerErrorCode> = {
  NO_SUCH_TAB: "NO_SUCH_TAB",
  NOT_YOUR_TAB: "NO_SUCH_TAB",
  STALE_ELEMENT: "STALE_ELEMENT",
  PAGE_BLOCKED: "SITE_BLOCKED",
  INVALID_ARGUMENT: "INVALID_ARGUMENT",
  TIMEOUT: "TIMEOUT",
  UNKNOWN_METHOD: "FAILED",
  DEBUGGER_REFUSED: "FAILED",
};

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

class Peer {
  info: BrowserConnection | undefined;
  readonly pending = new Map<number, Pending>();
  readonly splitter = new LineSplitter(MAX_LINE);

  constructor(
    readonly id: number,
    readonly socket: Socket,
  ) {}

  send(message: unknown): void {
    const line = JSON.stringify(message);
    if (Buffer.byteLength(line) > MAX_TO_EXTENSION) throw new ToolError("INVALID_ARGUMENT", "that is too much to send to the browser at once.");
    if (!this.socket.destroyed) this.socket.write(`${line}\n`);
  }
}

/** Is something answering on `path`? */
function answering(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path);
    const done = (alive: boolean) => {
      socket.destroy();
      resolve(alive);
    };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    setTimeout(() => done(false), 1000).unref();
  });
}

export class BrowserHub {
  readonly path: string;
  readonly #server: Server;
  readonly #options: BrowserHubOptions;
  readonly #peers = new Set<Peer>();
  #nextPeer = 1;
  #nextCall = 1;
  #chats: BrowserChat[] = [];
  #closed = false;

  private constructor(server: Server, options: BrowserHubOptions) {
    this.#server = server;
    this.#options = options;
    this.path = options.path;
    server.on("connection", (socket) => this.#accept(socket));
  }

  /** Serves `options.path`; throws BrowserHubBusy when another Klein does already. */
  static async listen(options: BrowserHubOptions): Promise<BrowserHub> {
    const dir = join(options.path, "..");
    if (!isPipe(options.path)) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700);
    }
    if (await answering(options.path)) throw new BrowserHubBusy(`another Klein serves ${options.path}`);
    if (!isPipe(options.path)) await rm(options.path, { force: true });
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.path, () => {
        server.off("error", reject);
        resolve();
      });
    });
    if (!isPipe(options.path)) await chmod(options.path, 0o600);
    return new BrowserHub(server, options);
  }

  /** The browsers connected now, the most recent first. */
  connections(): BrowserConnection[] {
    return [...this.#peers]
      .map((peer) => peer.info)
      .filter((info): info is BrowserConnection => info !== undefined)
      .sort((a, b) => b.since - a.since);
  }

  get connected(): boolean {
    return this.connections().length > 0;
  }

  /** The chats the extension's popup lists. */
  setChats(chats: BrowserChat[]): void {
    const same = chats.length === this.#chats.length && chats.every((chat, at) => chat.chatId === this.#chats[at]!.chatId && chat.title === this.#chats[at]!.title && chat.busy === this.#chats[at]!.busy);
    if (same) return;
    this.#chats = chats;
    for (const peer of this.#peers) if (peer.info) this.#trySend(peer, { type: "state", chats });
  }

  /**
   * Runs one method in the browser that connected last. Rejects with a
   * ToolError: BROWSER_NOT_CONNECTED, the extension's own failure, TIMEOUT,
   * or the signal's reason.
   */
  call<T = unknown>(method: string, params: Record<string, unknown>, signal?: AbortSignal, timeoutMs = DEFAULT_CALL_TIMEOUT_MS): Promise<T> {
    const peer = [...this.#peers].filter((entry) => entry.info).sort((a, b) => b.info!.since - a.info!.since)[0];
    if (!peer) return Promise.reject(notConnected());
    if (signal?.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new ToolError("STOPPED_BY_USER", "the call was cancelled"));
    const id = this.#nextCall++;
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        this.#trySend(peer, { type: "cancel", id });
        settle();
        reject(signal!.reason instanceof Error ? signal!.reason : new ToolError("STOPPED_BY_USER", "the call was cancelled"));
      };
      const settle = () => {
        clearTimeout(entry.timer);
        peer.pending.delete(id);
        signal?.removeEventListener("abort", onAbort);
      };
      const entry: Pending = {
        resolve: (value) => {
          settle();
          resolve(value as T);
        },
        reject: (error) => {
          settle();
          reject(error);
        },
        timer: setTimeout(() => {
          this.#trySend(peer, { type: "cancel", id });
          settle();
          reject(new ToolError("TIMEOUT", `the browser did not answer within ${Math.round(timeoutMs / 1000)} s.`));
        }, timeoutMs),
      };
      peer.pending.set(id, entry);
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        peer.send({ type: "call", id, method, params });
      } catch (error) {
        settle();
        reject(error as Error);
      }
    });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const peer of this.#peers) peer.socket.destroy();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
    if (!isPipe(this.path)) await rm(this.path, { force: true });
  }

  #trySend(peer: Peer, message: unknown): void {
    try {
      peer.send(message);
    } catch {
      // Too large or gone: nothing to tell.
    }
  }

  #accept(socket: Socket): void {
    const peer = new Peer(this.#nextPeer++, socket);
    this.#peers.add(peer);
    socket.setEncoding("utf8");
    const hello = setTimeout(() => {
      if (!peer.info) socket.destroy();
    }, HELLO_TIMEOUT_MS);
    socket.on("data", (chunk: string) => {
      let lines: string[];
      try {
        lines = peer.splitter.push(chunk);
      } catch {
        socket.destroy();
        return;
      }
      for (const line of lines) {
        if (!line.trim()) continue;
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        this.#receive(peer, message);
      }
    });
    const gone = () => {
      clearTimeout(hello);
      if (!this.#peers.delete(peer)) return;
      for (const pending of [...peer.pending.values()]) pending.reject(new ToolError("BROWSER_NOT_CONNECTED", "the browser went away (it was closed, or the extension was turned off or reloaded)."));
      if (peer.info) {
        this.#options.log?.(`browser disconnected: ${peer.info.browser}`);
        this.#options.onChange?.();
      }
    };
    socket.on("close", gone);
    socket.on("error", gone);
  }

  #receive(peer: Peer, value: unknown): void {
    if (value === null || typeof value !== "object") return;
    const message = value as Record<string, unknown>;
    if (!peer.info) {
      if (message.type !== "hello") return;
      peer.info = {
        id: peer.id,
        browser: typeof message.browser === "string" ? message.browser.slice(0, 60) : "Browser",
        version: typeof message.version === "string" ? message.version.slice(0, 20) : "?",
        protocol: typeof message.protocol === "number" ? message.protocol : 0,
        ...(typeof message.userAgent === "string" ? { userAgent: message.userAgent.slice(0, 300) } : {}),
        since: Date.now(),
      };
      this.#trySend(peer, { type: "welcome", protocol: BROWSER_PROTOCOL });
      this.#trySend(peer, { type: "state", chats: this.#chats });
      this.#options.log?.(`browser connected: ${peer.info.browser}, extension ${peer.info.version}`);
      this.#options.onChange?.();
      return;
    }
    switch (message.type) {
      case "result":
      case "error": {
        const pending = typeof message.id === "number" ? peer.pending.get(message.id) : undefined;
        if (!pending) return;
        if (message.type === "result") pending.resolve(message.result);
        else {
          const code = typeof message.code === "string" ? message.code : "FAILED";
          const text = typeof message.message === "string" ? message.message.slice(0, 2000) : "the browser could not do it";
          pending.reject(new ToolError(CODES[code] ?? "FAILED", text));
        }
        return;
      }
      case "event":
        if (message.event === "stop") this.#options.onStop?.(typeof message.chatId === "string" ? message.chatId : undefined);
        return;
    }
  }
}

function notConnected(): ToolError {
  return new ToolError(
    "BROWSER_NOT_CONNECTED",
    "the user's browser is not connected: the Klein extension is not installed or not running there. Ask the user to set it up in Klein's Settings > Computer use > Your browser.",
  );
}
