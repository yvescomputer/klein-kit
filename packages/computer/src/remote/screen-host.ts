import { spawn, type ChildProcessByStdio } from "node:child_process";
import { access, constants } from "node:fs/promises";
import type { Readable, Writable } from "node:stream";
import {
  isRemoteViewMessage,
  type RemoteClientMessage,
  type RemoteDisplay,
  type RemoteEndReason,
  type RemoteHostMessage,
  type RemotePlatform,
  type RemoteUnavailable,
} from "@klein-kit/protocol";
import { runFile, stopChild } from "../proc.js";
import { Pace } from "./pace.js";
import { MESSAGE_RECORD, RecordReader, VIDEO_RECORD } from "./records.js";
import type { ScreenHost, ScreenHostOptions, ScreenOpenOptions, ScreenSession, ScreenSink, ScreenStatus, ScreenTarget } from "./types.js";
import { findWaylandSession } from "./wayland-session.js";

const STATUS_FRESH_MS = 3_000;
const STATUS_TIMEOUT_MS = 6_000;
/** Someone reads and answers macOS's prompts meanwhile. */
const PROMPT_TIMEOUT_MS = 120_000;
const IDLE_MS = 10 * 60_000;
/** Silence after which nothing may stay held; viewers speak every 250 ms while they hold something. */
const SILENCE_MS = 1_000;
/** A helper says its status first, at once. */
const STATUS_WAIT_MS = 10_000;
/** Seeing a password through and locking the screen again may take this long; keys are let go of at once. */
const STOP_GRACE_MS = 20_000;
/** After this long without trouble, another crash is a new one. */
const HEALTHY_MS = 60_000;
/** Bytes the network hasn't taken: with more than this, one frame at a time. */
const FULL = 256 * 1024;

const NO_HELPER = "Klein can't share this computer's screen.";
const BROKEN = "This computer's screen stopped answering. Try again.";

/** The helper's own first word (see docs/remote-control-internals.md). */
interface HelperStatus {
  t: "status";
  platform: RemotePlatform;
  available: boolean;
  unavailable?: RemoteUnavailable;
  message?: string;
  locked: boolean;
  displays: RemoteDisplay[];
  /** Linux: the display it starts with, and whether it can tell the pointer from the picture. */
  display?: string;
  cursor?: boolean;
}

type HelperMessage = HelperStatus | { t: "fatal"; message?: string } | RemoteHostMessage;
type HelperCommand =
  | RemoteClientMessage
  /** `relock`: this session takes over from one that owed the screen its lock. */
  | { t: "start"; display?: string; viewOnly: boolean; nested: boolean; relock?: true }
  | { t: "credit"; n: number }
  | { t: "bitrate"; kbps: number }
  /** `relock: false`: the session taking over does it. */
  | { t: "stop"; relock?: false };

/** What it takes a person to do. A window left open somewhere acknowledges frames for ever. */
const BY_HAND = new Set<string>(["move", "button", "scroll", "key", "text", "unlock", "lock", "wake", "display", "resume"]);
/** What can unlock a screen. As klein-screen has it: whoever wakes it to look hasn't typed anything. */
const UNLOCKING = new Set<string>(["key", "button", "text", "unlock"]);
const PASSED_ON = new Set<string>(["displays", "state", "cursor", "cursor-image", "typed", "unlocked", "stalled"]);

/** Runs klein-screen (Linux) or Klein Computer.app (macOS) for the people who control this computer. */
export function createScreenHost(options: ScreenHostOptions): ScreenHost {
  const platform = options.platform ?? process.platform;
  const log = options.log ?? (() => undefined);
  const { helper } = options;
  const args = platform === "darwin" ? ["--remote-screen"] : [];
  const cache = new Map<string, { at: number; status: Promise<ScreenStatus> }>();
  const sessions = new Set<Session>();
  /**
   * Screens (by targetKey) that a replaced session left unlocked. Which of the
   * opened ones takes over shows only when it begins: a phone that lost its
   * network may have opened several, and most never connect.
   */
  const owed = new Set<string>();
  /** Sessions that ended and may still be locking their screen. */
  const leaving = new Set<Session>();
  let disposed = false;

  /** Someone who can take this screen over is still to connect. */
  const awaited = (key: string) => [...sessions].some((session) => session.takesOver && targetKey(session.options) === key);

  const environment = async (target: ScreenTarget): Promise<NodeJS.ProcessEnv> => {
    const env = { ...process.env };
    // Another desktop's name would only mislead a helper sent elsewhere.
    if (target.env) delete env["HYPRLAND_INSTANCE_SIGNATURE"];
    else if (platform === "linux" && !env["WAYLAND_DISPLAY"]) Object.assign(env, await findWaylandSession(env));
    return { ...env, ...target.env };
  };

  const unavailable = (): ScreenStatus => ({
    platform: platform === "darwin" ? "macos" : platform === "win32" ? "windows" : "linux",
    available: false, unavailable: "unsupported", message: NO_HELPER, displays: [],
  });

  const ask = async (target: ScreenTarget): Promise<ScreenStatus> => {
    if (!helper || !await access(helper, constants.X_OK).then(() => true, () => false)) return unavailable();
    const result = await runFile(helper, [...args, "--status"], { env: await environment(target), timeoutMs: STATUS_TIMEOUT_MS });
    const status = readStatus(result.stdout);
    if (!status) {
      log(`the screen helper gave no status (code ${result.code})`);
      return unavailable();
    }
    return {
      platform: status.platform, available: status.available, locked: status.locked, displays: status.displays ?? [],
      ...(status.unavailable !== undefined ? { unavailable: status.unavailable } : {}),
      ...(status.message !== undefined ? { message: status.message } : {}),
    };
  };

  return {
    status(target = {}) {
      const key = targetKey(target);
      const now = Date.now();
      const known = cache.get(key);
      if (known && now - known.at < STATUS_FRESH_MS) return known.status;
      for (const [other, { at }] of cache) if (now - at >= STATUS_FRESH_MS) cache.delete(other);
      const status = ask(target).catch(() => {
        log("the screen helper didn't start");
        return unavailable();
      });
      cache.set(key, { at: now, status });
      return status;
    },

    async open(open) {
      if (!helper) throw new Error(NO_HELPER);
      const env = await environment(open);
      if (disposed) throw new Error("Klein is quitting.");
      const key = targetKey(open);
      const session: Session = new Session(open, () => spawn(helper, args, { env, stdio: ["pipe", "pipe", "pipe"] }), log, {
        ended: () => {
          sessions.delete(session);
          cache.delete(key);
        },
        locks: () => {
          leaving.add(session);
          void session.gone.then(() => leaving.delete(session));
        },
        leaveLock: () => {
          if (!awaited(key)) return false;
          owed.add(key);
          return true;
        },
        takeLock: () => owed.delete(key) || [...leaving].some((other) => targetKey(other.options) === key),
        lastLock: () => !awaited(key) && owed.delete(key),
      });
      sessions.add(session);
      return session;
    },

    async requestPermissions() {
      if (platform !== "darwin" || !helper) return;
      await runFile(helper, [...args, "--status", "--prompt"], { timeoutMs: PROMPT_TIMEOUT_MS }).catch(() => log("the permission prompts didn't open"));
      cache.clear();
    },

    async dispose() {
      disposed = true;
      const open = [...sessions];
      for (const session of open) session.finish("closed");
      // One that still locks the screen finishes by itself.
      await Promise.race([Promise.all(open.map((session) => session.gone)), new Promise((resolve) => setTimeout(resolve, 2_000).unref())]);
    },
  };
}

const targetKey = ({ env, nested }: ScreenTarget) => JSON.stringify([nested === true, Object.entries(env ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))]);

function readStatus(stdout: Buffer): HelperStatus | undefined {
  let status: HelperStatus | undefined;
  const read = (json: string) => {
    const message = parse(json);
    if (message?.t === "status") status = message;
  };
  if (stdout[0] === MESSAGE_RECORD) new RecordReader((kind, payload) => { if (kind === MESSAGE_RECORD) read(payload.toString("utf8")); }).push(stdout);
  else read(stdout.toString("utf8"));
  return status;
}

function parse(json: string): HelperMessage | undefined {
  try {
    const value = JSON.parse(json) as HelperMessage | null;
    return value && typeof value.t === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

type Helper = ChildProcessByStdio<Writable, Readable, Readable>;

/** What a session asks of the others on its screen. */
interface Others {
  ended(): void;
  /** It ended and locks the screen itself, which takes a moment. */
  locks(): void;
  /** Leaves the lock it owes to whoever takes over. False: nobody will. */
  leaveLock(): boolean;
  /** Beginning: whether the one before left the lock to this one, or hasn't got to it yet. */
  takeLock(): boolean;
  /** Ending without having begun: whether a lock was left, and nobody else is there to take it. */
  lastLock(): boolean;
}

class Session implements ScreenSession {
  #child: Helper;
  #sink: ScreenSink | undefined;
  #ended = false;
  #status: HelperStatus | undefined;
  #statusTimer: NodeJS.Timeout | undefined;
  /** Where the viewer looks, for a helper that has to start over. */
  #display: string | undefined;
  #view: Extract<RemoteClientMessage, { t: "view" }> | undefined;

  readonly #pace = new Pace();
  /** Frames the helper may still send. */
  #credit = 0;
  #seq = 0;
  #paused = false;
  /** The viewer can't use anything before the next keyframe. */
  #needsKey = true;
  /** The viewer was told that a crash cost it the picture. */
  #stalled = false;

  /** What is down, to know whether silence matters. Let go of as soon as it does. */
  readonly #held = new Set<string>();
  /** Texts and unlocks without an answer yet: only their ids. */
  readonly #asked = new Map<number, "typed" | "unlocked">();
  #heardAt = 0;
  #activeAt = 0;
  #silence: NodeJS.Timeout | undefined;
  #idle: NodeJS.Timeout | undefined;

  #locked = false;
  /** The screen was locked, here or before the takeover, and someone typed at it. */
  #owesLock = false;

  #startedAt = 0;
  #crashed = false;
  #restarted = false;
  /** The current helper has exited for good. */
  readonly gone: Promise<void>;
  #left!: () => void;

  constructor(
    readonly options: ScreenOpenOptions,
    readonly spawnHelper: () => Helper,
    readonly log: (line: string) => void,
    readonly others: Others,
  ) {
    this.#display = options.display;
    this.gone = new Promise((resolve) => (this.#left = resolve));
    // Before the viewer has connected: by then it's up.
    this.#child = this.#run();
  }

  /** Opened to control this screen, but not begun. */
  get takesOver(): boolean {
    return !this.#ended && !this.#sink && !this.options.viewOnly;
  }

  // ---- ScreenSession -----------------------------------------------------------------

  start(sink: ScreenSink): void {
    if (this.#sink) return;
    this.#sink = sink;
    if (this.#ended) return sink.end("closed");
    this.#heardAt = this.#activeAt = performance.now();
    this.#watchIdle();
    this.#begin();
  }

  message(message: RemoteClientMessage): void {
    if (this.#ended || !this.#sink || (this.options.viewOnly && !isRemoteViewMessage(message))) return;
    const now = performance.now();
    this.#heardAt = now;
    if (message.t === "ping") return this.#sink.message({ t: "pong", at: message.at });
    // Watching is all there is to do in a view-only one.
    if (this.options.viewOnly || BY_HAND.has(message.t)) this.#activeAt = now;
    switch (message.t) {
      case "ack": {
        const kbps = this.#pace.acked(message.seq, now);
        if (kbps !== undefined) this.#send({ t: "bitrate", kbps });
        return this.#grant();
      }
      case "pause":
        this.#paused = true;
        this.#needsKey = true;
        this.#pace.forget();
        return this.#release();
      case "resume":
      case "refresh":
        if (message.t === "resume") this.#paused = false;
        this.#refresh();
        return this.#grant();
      case "view":
        this.#view = message;
        this.#pace.fps = Math.min(60, message.fps ?? 60);
        break;
      case "display":
        this.#display = message.id;
        break;
      case "move":
        // The next one says it all again.
        if (this.#child.stdin.writableNeedDrain) return;
        break;
      case "key":
        this.#hold(message.code, message.down);
        break;
      case "button":
        this.#hold(message.button, message.down);
        break;
      case "release":
        this.#held.clear();
        break;
      case "text":
        this.#asked.set(message.id, "typed");
        break;
      case "unlock":
        this.#asked.set(message.id, "unlocked");
        break;
    }
    if (this.#locked && UNLOCKING.has(message.t)) this.#owesLock = true;
    this.#send(message);
  }

  close(reason: RemoteEndReason = "closed"): void {
    this.finish(reason);
  }

  // ---- the end -------------------------------------------------------------------------

  /** Ends the session; tells the viewer only what it doesn't know already. */
  finish(reason: RemoteEndReason, message?: string, tell = false): void {
    if (this.#ended) return;
    this.#ended = true;
    clearTimeout(this.#silence);
    clearTimeout(this.#idle);
    clearTimeout(this.#statusTimer);
    // Even if it is locked now: what was typed last may still be on its way to unlocking it.
    const handedOver = this.#owesLock && reason === "replaced" && this.others.leaveLock();
    if (!this.#sink && this.others.lastLock()) {
      this.#owesLock = true;
      if (this.#crashed) this.#child = this.#run();
      this.#send({ t: "start", viewOnly: false, nested: this.options.nested === true, relock: true });
    }
    this.#stop(this.#child, handedOver);
    if (this.#owesLock && !handedOver) this.others.locks();
    this.others.ended();
    if (tell) this.#sink?.end(reason, message);
  }

  #stop(child: Helper, handedOver: boolean): void {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return this.#left();
    child.stdin.end(`${JSON.stringify({ t: "stop", ...(handedOver ? { relock: false } : {}) } satisfies HelperCommand)}\n`);
    const timer = setTimeout(() => void stopChild(child), STOP_GRACE_MS);
    timer.unref();
    child.once("exit", () => clearTimeout(timer));
  }

  // ---- the helper ------------------------------------------------------------------------

  #run(): Helper {
    const child = this.spawnHelper();
    const reader = new RecordReader((kind, payload) => {
      if (this.#ended || child !== this.#child) return;
      if (kind === VIDEO_RECORD) this.#video(payload);
      else this.#heard(payload);
    });
    child.stdout.on("data", (chunk: Buffer) => {
      if (reader.push(chunk)) return;
      this.log("the screen helper sent something unreadable");
      child.stdout.removeAllListeners("data").resume();
      child.kill("SIGTERM");
    });
    let line = "";
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      const lines = (line + text).split("\n");
      line = lines.pop()!.slice(-500);
      for (const said of lines) if (said.trim()) this.log(said.slice(0, 500));
    });
    // What fails here also ends the process, or the process has ended.
    child.stdin.on("error", () => undefined);
    let over = false;
    const exited = (how: string) => {
      if (over) return;
      over = true;
      this.#exited(child, how);
    };
    child.once("error", () => exited("didn't start"));
    child.once("close", (code, signal) => exited(`ended (${signal ?? code})`));
    return child;
  }

  #begin(): void {
    this.#startedAt = performance.now();
    if (this.#crashed) return this.#restart();
    // After a crash too: whoever locks the screen then may not have done so yet, and a new helper that finds it open owes nothing.
    if (!this.options.viewOnly && this.others.takeLock()) this.#owesLock = true;
    this.#send({
      t: "start", viewOnly: this.options.viewOnly, nested: this.options.nested === true,
      ...(this.#display !== undefined ? { display: this.#display } : {}),
      ...(this.#owesLock ? { relock: true } : {}),
    });
    this.#send({ t: "bitrate", kbps: this.#pace.bitrate });
    if (this.#view) this.#send(this.#view);
    this.#statusTimer = setTimeout(() => this.finish("failed", BROKEN, true), STATUS_WAIT_MS);
    this.#grant();
  }

  #exited(child: Helper, how: string): void {
    if (this.#ended) return this.#left();
    if (child !== this.#child) return;
    this.log(`the screen helper ${how}`);
    clearTimeout(this.#statusTimer);
    this.#crashed = true;
    // Opened and not begun: nobody misses it before `start`.
    if (this.#sink) this.#restart();
  }

  /** Once: a helper that keeps failing is no use. */
  #restart(): void {
    if (this.#restarted && performance.now() - this.#startedAt < HEALTHY_MS) {
      this.finish("failed", BROKEN, true);
      return this.#left();
    }
    this.#restarted = true;
    this.#crashed = false;
    this.#held.clear();
    clearTimeout(this.#silence);
    // Whether these arrived, only the person can see.
    for (const [id, t] of this.#asked) this.#sink!.message({ t, id, ok: false, message: "The connection to the screen restarted. Check what was typed." });
    this.#asked.clear();
    if (this.#status) this.#stall("Reconnecting to the screen.");
    this.#credit = 0;
    this.#needsKey = true;
    this.#pace.forget();
    this.#child = this.#run();
    this.#begin();
  }

  #send(command: HelperCommand): void {
    if (this.#child.stdin.writable) this.#child.stdin.write(`${JSON.stringify(command)}\n`);
  }

  #heard(payload: Buffer): void {
    const message = parse(payload.toString("utf8"));
    if (!message) return this.log("the screen helper sent an unreadable message");
    if (message.t === "status") return this.#hello(message);
    if (message.t === "fatal") return this.finish("failed", typeof message.message === "string" ? message.message : BROKEN, true);
    if (!PASSED_ON.has(message.t) || !this.#status) return;
    if (message.t === "state") this.#locked = message.locked;
    else if (message.t === "displays") this.#display = message.display;
    else if (message.t === "typed" || message.t === "unlocked") this.#asked.delete(message.id);
    this.#sink?.message(message);
  }

  #hello(status: HelperStatus): void {
    clearTimeout(this.#statusTimer);
    if (!status.available) return this.finish("failed", status.message ?? NO_HELPER, true);
    const again = this.#status !== undefined;
    this.#status = status;
    this.#locked = status.locked;
    const { displays } = status;
    const chosen = status.display ?? displays.find(({ id }) => id === this.#display)?.id ?? (displays.find(({ primary }) => primary) ?? displays[0])?.id ?? "";
    // The viewer may have switched since it was started.
    this.#display ??= chosen;
    if (again) {
      this.#sink?.message({ t: "displays", displays, display: chosen });
      this.#sink?.message({ t: "state", locked: status.locked });
      return;
    }
    this.#sink?.message({
      t: "hello", session: this.options.session, platform: status.platform, displays, display: chosen,
      locked: status.locked, viewOnly: this.options.viewOnly, cursor: status.cursor ?? true,
    });
  }

  // ---- video ---------------------------------------------------------------------------------

  #video(frame: Buffer): void {
    this.#credit = Math.max(0, this.#credit - 1);
    const keyframe = (frame[1]! & 1) !== 0;
    if (this.#paused || !this.#status || (this.#needsKey && !keyframe)) return this.#grant();
    this.#needsKey = false;
    // One count for the viewer, whatever was left out and whichever helper sent it.
    this.#seq = this.#seq === 0xffffffff ? 1 : this.#seq + 1;
    frame.writeUInt32BE(this.#seq, 4);
    this.#pace.sent(this.#seq, frame.length, performance.now());
    this.#sink!.video(frame);
    if (this.#stalled) this.#stall();
    this.#grant();
  }

  #stall(message?: string): void {
    this.#stalled = message !== undefined;
    this.#sink!.message({ t: "stalled", ...(message !== undefined ? { message } : {}) });
  }

  #refresh(): void {
    this.#needsKey = true;
    // It may never have seen what it was sent, and so never acknowledge it.
    this.#pace.forget();
    this.#send({ t: "refresh" });
  }

  /** Lets the helper send as many frames as a round trip needs, and no more. */
  #grant(): void {
    if (this.#ended || this.#paused || !this.#sink) return;
    const { waiting, frames } = this.#pace;
    // Never none: the next ack is what brings us back here.
    const n = (this.#sink.buffered() > FULL ? 1 : frames) - waiting - this.#credit;
    if (n <= 0) return;
    this.#credit += n;
    this.#send({ t: "credit", n });
  }

  // ---- what is held, and silence ------------------------------------------------------------------

  #hold(what: string, down: boolean): void {
    if (down) this.#held.add(what);
    else this.#held.delete(what);
    if (this.#held.size > 0) this.#watchSilence();
  }

  #watchSilence(): void {
    clearTimeout(this.#silence);
    this.#silence = setTimeout(() => {
      if (this.#held.size === 0) return;
      if (performance.now() - this.#heardAt >= SILENCE_MS) this.#release();
      else this.#watchSilence();
    }, Math.max(0, this.#heardAt + SILENCE_MS - performance.now()) + 1);
  }

  #release(): void {
    if (this.#held.size === 0) return;
    this.#held.clear();
    this.#send({ t: "release" });
  }

  #watchIdle(): void {
    const limit = this.options.idleMs ?? IDLE_MS;
    this.#idle = setTimeout(() => {
      if (performance.now() - this.#activeAt >= limit) this.finish("idle", undefined, true);
      else this.#watchIdle();
    }, Math.max(0, this.#activeAt + limit - performance.now()) + 1);
    this.#idle.unref();
  }
}
