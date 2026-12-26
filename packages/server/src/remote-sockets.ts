import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, WebSocket } from "ws";
import {
  CLOSE_UNAUTHORIZED, REMOTE_TICKET_MS, WS_SUBPROTOCOL, isRemoteViewMessage, parseRemoteClientMessage,
} from "@klein-kit/protocol";
import type { RemoteEndReason, RemoteHandoff, RemoteOpened, RemoteOps } from "@klein-kit/protocol";
import { OpError } from "./op-error.js";
import type { RemoteChannel, RemoteClient, RemoteControlHost, RemoteSink } from "./remote-control.js";

/** The longest `text`, every character escaped as \uXXXX, and room to spare. */
const MAX_MESSAGE_BYTES = 32 * 1024;
/**
 * Far above a person's hands (a 120 Hz pointer with an ack per frame is about
 * 250 messages a second), with room for what piled up while a phone had no
 * signal. Past it the socket is read more slowly; nothing is ever dropped,
 * because a dropped character is a wrong password.
 */
const MESSAGES_PER_SECOND = 2_000;
const MESSAGE_BURST = 8_000;
const BYTES_PER_SECOND = 256 * 1024;
const BYTE_BURST = 4 * 1024 * 1024;
/** This many malformed messages at once end the session; two a second are forgiven. */
const MALFORMED_BURST = 20;
const MALFORMED_PER_SECOND = 2;
/** A channel that ignores buffered() must not fill this computer's memory. */
const MAX_BUFFERED_BYTES = 64 * 1024 * 1024;
/** Silent for this many heartbeats: gone. Counted, not timed, so a computer that slept isn't fooled. */
const HEARTBEAT_MS = 2_500;
const MISSED_HEARTBEATS = 3;
/** The same while a picture is on its way out: the ping waits behind it, and on a slow link that takes time. */
const MISSED_WHILE_SENDING = 8;
/** How long the last bytes, `end` among them, may take to leave. */
const CLOSE_GRACE_MS = 5_000;
const CLOSE_POLICY = 1008;
/** Open or waiting for their media socket, per control socket. */
const MAX_SESSIONS = 8;

interface Pulse {
  outbox: Outbox;
  /** Heartbeats since it was last heard. */
  missed: number;
  /** The outbox's `sent` at the last heartbeat, if something was waiting in it. */
  stuckAt: number | undefined;
}

interface Session {
  id: string;
  owner: object;
  /** Later opens have higher numbers. */
  order: number;
  /** What it shows: the same for two sessions that would share one screen. */
  target: string;
  device: string | undefined;
  deviceId: string | undefined;
  viewOnly: boolean;
  readOnly: () => boolean;
  channel: RemoteChannel;
  /** SHA-256 of the unspent ticket. */
  ticket: Buffer | undefined;
  expiry: ReturnType<typeof setTimeout> | undefined;
  socket: WebSocket | undefined;
  outbox: Outbox | undefined;
  ended: boolean;
}

const sha256 = (text: string): Buffer => createHash("sha256").update(text).digest();

const text = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;

/**
 * Remote control's part of the server: the `remote.*` operations and the media
 * socket. Log lines never say more than that a screen opened or closed.
 */
export class RemoteSockets {
  readonly #host: RemoteControlHost;
  readonly #log: (line: string) => void;
  readonly #sessions = new Map<string, Session>();
  readonly #heartbeat: ReturnType<typeof setInterval> | undefined;
  /** Media sockets, including the ones still saying goodbye. */
  readonly #sockets = new Map<WebSocket, Pulse>();
  #orders = 0;
  /** No compression: the video is compressed already, and input must not reveal itself by its size. */
  readonly #wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_MESSAGE_BYTES,
    perMessageDeflate: false,
    handleProtocols: (protocols) => (protocols.has(WS_SUBPROTOCOL) ? WS_SUBPROTOCOL : false),
  });

  constructor(host: RemoteControlHost, log: (line: string) => void, heartbeatMs: number) {
    this.#host = host;
    this.#log = log;
    if (heartbeatMs > 0) {
      this.#heartbeat = setInterval(() => this.#beat(), Math.min(heartbeatMs, HEARTBEAT_MS));
      this.#heartbeat.unref?.();
    }
  }

  handoffs(): RemoteHandoff[] {
    return this.#host.handoffs();
  }

  /** The `remote.*` operations as one control socket may use them. */
  connect(address: string, readOnly: () => boolean) {
    const abort = new AbortController();
    const client: RemoteClient = { address, readOnly, signal: abort.signal };
    const owned = (): Session[] => [...this.#sessions.values()].filter((session) => session.owner === client);
    let opening = 0;
    return {
      /** The control socket is gone, and everything it opened with it. */
      close: (): void => {
        if (abort.signal.aborted) return;
        abort.abort();
        for (const session of owned()) this.#finish(session, "closed");
      },
      list: (): Promise<RemoteOps["remote.list"]["result"]> => this.#host.list(client),
      open: async (raw: unknown): Promise<RemoteOpened> => {
        const params = openParams(raw);
        const viewOnly = params.viewOnly === true || readOnly();
        if (owned().length + opening >= MAX_SESSIONS) {
          throw new OpError("BAD_REQUEST", "Too many screens are open. Close one and try again.");
        }
        opening++;
        let opened: Awaited<ReturnType<RemoteControlHost["open"]>>;
        try {
          opened = await this.#host.open(client, { ...params, ...(viewOnly ? { viewOnly } : {}) });
        } finally {
          opening--;
        }
        if (abort.signal.aborted) {
          this.#close(opened.channel, "closed");
          throw new OpError("CONNECTION_LOST", "The connection closed.");
        }
        const ticket = randomBytes(32).toString("base64url");
        const { computer, handoff } = opened;
        const session: Session = {
          id: randomUUID(),
          owner: client,
          order: ++this.#orders,
          target: JSON.stringify([computer.id, handoff?.target === "agent" ? handoff.id : null]),
          device: params.device,
          deviceId: params.deviceId,
          viewOnly: viewOnly || opened.viewOnly,
          readOnly,
          channel: opened.channel,
          ticket: sha256(ticket),
          expiry: undefined,
          socket: undefined,
          outbox: undefined,
          ended: false,
        };
        session.expiry = setTimeout(() => this.#finish(session, "closed"), REMOTE_TICKET_MS);
        session.expiry.unref?.();
        this.#sessions.set(session.id, session);
        return { session: session.id, ticket, computer, ...(handoff ? { handoff } : {}) };
      },
      /** Closing what has already ended, or never was this client's, changes nothing. */
      closeSession: (params: unknown): Record<string, never> => {
        const id = (params as { session?: unknown } | undefined)?.session;
        if (!text(id, 128)) throw new OpError("BAD_REQUEST", "remote.close requires a session.");
        const session = this.#sessions.get(id);
        if (session?.owner === client) this.#finish(session, "closed");
        return {};
      },
      answer: (raw: unknown): RemoteOps["remote.answer"]["result"] => this.#host.answer(client, answerParams(raw)),
    };
  }

  /** An upgrade request on REMOTE_PATH. */
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.#wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("error", () => undefined);
      // Spent only once the upgrade succeeded, and before anything else can run.
      const session = this.#redeem(req.headers.authorization);
      if (!session) {
        ws.close(CLOSE_UNAUTHORIZED, "unauthorized");
        return;
      }
      this.#attach(session, ws);
    });
  }

  /** Ends every session, and resolves when their goodbyes are out or `graceMs` passed. */
  async shutdown(graceMs = 1_000): Promise<void> {
    if (this.#heartbeat) clearInterval(this.#heartbeat);
    for (const session of [...this.#sessions.values()]) this.#finish(session, "closed");
    this.#wss.close();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all([...this.#sockets.keys()].map((ws) => new Promise<void>((resolve) => ws.once("close", () => resolve())))),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, graceMs); }),
    ]);
    clearTimeout(timer);
    for (const ws of this.#sockets.keys()) ws.terminate();
  }

  /** The session a ticket opens, which spends it. Compares against every ticket, in constant time. */
  #redeem(authorization: string | undefined): Session | undefined {
    if (!authorization?.startsWith("Bearer ")) return undefined;
    const presented = sha256(authorization.slice("Bearer ".length));
    let found: Session | undefined;
    for (const session of this.#sessions.values()) {
      if (session.ticket && timingSafeEqual(session.ticket, presented)) found = session;
    }
    if (!found) return undefined;
    found.ticket = undefined;
    clearTimeout(found.expiry);
    return found;
  }

  #attach(session: Session, ws: WebSocket): void {
    session.socket = ws;
    const outbox = session.outbox = new Outbox(ws);
    const pulse: Pulse = { outbox, missed: 0, stuckAt: undefined };
    this.#sockets.set(ws, pulse);
    const alive = (): void => { pulse.missed = 0; };
    ws.on("ping", alive);
    ws.on("pong", alive);
    ws.on("close", () => {
      this.#sockets.delete(ws);
      this.#finish(session, "closed");
    });

    // Before start, so the old session has let go when the new one takes hold.
    for (const other of [...this.#sessions.values()]) {
      if (other !== session && replaces(session, other)) this.#finish(other, "replaced");
    }

    const messages = new Bucket(MESSAGE_BURST, MESSAGES_PER_SECOND);
    const bytes = new Bucket(BYTE_BURST, BYTES_PER_SECOND);
    const malformed = new Bucket(MALFORMED_BURST, MALFORMED_PER_SECOND);
    ws.on("message", (data, binary) => {
      alive();
      if (session.ended) return;
      const raw = data as Buffer;
      const wait = Math.max(messages.take(1), bytes.take(raw.byteLength));
      if (wait > 0 && !ws.isPaused) {
        ws.pause();
        setTimeout(() => { alive(); ws.resume(); }, wait).unref?.();
      }
      const message = binary ? undefined : parse(raw);
      if (!message) {
        if (malformed.take(1) > 0) this.#finish(session, "failed", "This device sent something Klein couldn't read.", CLOSE_POLICY);
        return;
      }
      if (!session.viewOnly && session.readOnly()) {
        // Its owner just made this server read-only: what is held down must not stay down.
        session.viewOnly = true;
        this.#deliver(session, () => session.channel.message({ t: "release" }));
      }
      if (session.viewOnly && !isRemoteViewMessage(message)) return;
      this.#deliver(session, () => session.channel.message(message));
    });

    this.#log("remote: screen opened");
    const send = (data: Uint8Array | string): void => {
      if (session.ended) return;
      outbox.send(data);
      if (outbox.waiting > MAX_BUFFERED_BYTES) {
        this.#finish(session, "failed");
        ws.terminate();
      }
    };
    const sink: RemoteSink = {
      video: send,
      message: (message) => {
        // A relay passes on what it hears; an `end` is one however it arrives.
        if (message.t === "end") return this.#finish(session, message.reason, message.message);
        send(JSON.stringify(message));
      },
      end: (reason, message) => this.#finish(session, reason, message),
      buffered: () => outbox.waiting,
    };
    this.#deliver(session, () => session.channel.start(sink));
  }

  /** Runs a channel's code. What it throws could quote what was typed, so it goes nowhere. */
  #deliver(session: Session, run: () => void): void {
    if (session.ended) return;
    try {
      run();
    } catch {
      this.#log("remote: a screen failed");
      this.#finish(session, "failed");
    }
  }

  #close(channel: RemoteChannel, reason: RemoteEndReason): void {
    try {
      channel.close(reason);
    } catch {
      this.#log("remote: a screen failed to close");
    }
  }

  /** The one way a session ends, whoever ends it. */
  #finish(session: Session, reason: RemoteEndReason, message?: string, code = 1000): void {
    if (session.ended) return;
    session.ended = true;
    session.ticket = undefined;
    clearTimeout(session.expiry);
    this.#sessions.delete(session.id);
    const ws = session.socket;
    if (ws) {
      if (ws.readyState === WebSocket.OPEN) {
        session.outbox!.send(JSON.stringify({ t: "end", reason, ...(message !== undefined ? { message } : {}) }), () => ws.close(code));
        ws.resume();
        const force = setTimeout(() => ws.terminate(), CLOSE_GRACE_MS);
        force.unref?.();
        ws.once("close", () => clearTimeout(force));
      }
      this.#log("remote: screen closed");
    }
    this.#close(session.channel, reason);
  }

  #beat(): void {
    for (const [ws, pulse] of this.#sockets) {
      const { waiting, sent } = pulse.outbox;
      // The network was full and took more: someone is receiving, however slowly.
      if (pulse.stuckAt !== undefined && sent > pulse.stuckAt) pulse.missed = 0;
      pulse.stuckAt = waiting > 0 ? sent : undefined;
      if (pulse.missed >= (waiting > 0 ? MISSED_WHILE_SENDING : MISSED_HEARTBEATS)) {
        ws.terminate();
        continue;
      }
      pulse.missed++;
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    }
  }
}

/**
 * Whether `next`, now connected, ends `other`. One pair of hands per screen:
 * a new controller takes over from the last. And one session per device: a
 * phone that changed networks comes back before anyone notices it left.
 */
function replaces(next: Session, other: Session): boolean {
  if (next.target !== other.target) return false;
  // Two phones can have the same name, so that only counts where one of them has no id.
  const sameDevice = next.deviceId !== undefined && other.deviceId !== undefined
    ? next.deviceId === other.deviceId
    : next.device !== undefined && next.device === other.device;
  if (!other.socket) return sameDevice && other.order < next.order;
  return sameDevice || (!next.viewOnly && !other.viewOnly);
}

/**
 * Gives the socket one frame at a time. Handed several, Node reports none of
 * them as gone until all are, which would make `waiting` useless for pacing.
 */
class Outbox {
  readonly #queue: Array<{ data: Uint8Array | string; then: (() => void) | undefined }> = [];
  #sending = false;
  /** Bytes the network hasn't taken yet. */
  waiting = 0;
  /** Bytes it has. */
  sent = 0;
  constructor(readonly ws: WebSocket) {}

  send(data: Uint8Array | string, then?: () => void): void {
    this.#queue.push({ data, then });
    this.waiting += data.length;
    this.#next();
  }

  #next(): void {
    const item = this.#sending ? undefined : this.#queue.shift();
    if (!item) return;
    this.#sending = true;
    this.ws.send(item.data, { binary: typeof item.data !== "string" }, () => {
      this.#sending = false;
      this.waiting -= item.data.length;
      this.sent += item.data.length;
      this.#next();
    });
    item.then?.();
  }
}

/** A token bucket that may go into debt: `take` says how long until it is paid, in ms. */
class Bucket {
  #level: number;
  #at = performance.now();
  constructor(readonly burst: number, readonly perSecond: number) {
    this.#level = burst;
  }
  take(amount: number): number {
    const now = performance.now();
    this.#level = Math.min(this.burst, this.#level + ((now - this.#at) / 1000) * this.perSecond) - amount;
    this.#at = now;
    return this.#level < 0 ? Math.ceil((-this.#level / this.perSecond) * 1000) : 0;
  }
}

function parse(raw: Buffer) {
  try {
    return parseRemoteClientMessage(JSON.parse(raw.toString("utf8")));
  } catch {
    return undefined;
  }
}

function openParams(raw: unknown): RemoteOps["remote.open"]["params"] {
  const p = (raw ?? {}) as Record<string, unknown>;
  const { computer, display, handoff, viewOnly, device, deviceId } = p;
  if (!text(computer, 256)) throw new OpError("BAD_REQUEST", "remote.open requires a computer.");
  if (display !== undefined && !text(display, 128)) throw new OpError("BAD_REQUEST", "Invalid display.");
  if (handoff !== undefined && !text(handoff, 128)) throw new OpError("BAD_REQUEST", "Invalid handoff.");
  if (viewOnly !== undefined && typeof viewOnly !== "boolean") throw new OpError("BAD_REQUEST", "viewOnly must be true or false.");
  if (device !== undefined && typeof device !== "string") throw new OpError("BAD_REQUEST", "Invalid device name.");
  if (deviceId !== undefined && !text(deviceId, 128)) throw new OpError("BAD_REQUEST", "Invalid device id.");
  // People name their phones anything; the host shows this on one line, in one direction.
  const oneLine = device?.replace(/[\p{Cc}\u200e\u200f\u2028-\u202e\u2066-\u2069]+/gu, " ").trim();
  const name = oneLine && [...oneLine.slice(0, 200)].slice(0, 64).join("").trim();
  return {
    computer,
    ...(display !== undefined ? { display } : {}),
    ...(handoff !== undefined ? { handoff } : {}),
    ...(viewOnly !== undefined ? { viewOnly } : {}),
    ...(name ? { device: name } : {}),
    ...(deviceId !== undefined ? { deviceId } : {}),
  };
}

function answerParams(raw: unknown): RemoteOps["remote.answer"]["params"] {
  const { handoff, answer, note } = (raw ?? {}) as Record<string, unknown>;
  if (!text(handoff, 128)) throw new OpError("BAD_REQUEST", "remote.answer requires a handoff.");
  if (answer !== "done" && answer !== "declined") throw new OpError("BAD_REQUEST", "answer must be done or declined.");
  if (note !== undefined && (typeof note !== "string" || note.length > 4000)) throw new OpError("BAD_REQUEST", "The note is too long.");
  return { handoff, answer, ...(note ? { note } : {}) };
}
