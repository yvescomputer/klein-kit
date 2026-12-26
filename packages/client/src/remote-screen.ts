import { CLOSE_UNAUTHORIZED, REMOTE_PATH, WS_PATH, parseRemoteHostMessage } from "@klein-kit/protocol";
import type { RemoteClientMessage, RemoteHostMessage, RemoteOpened } from "@klein-kit/protocol";
import type { WebSocketInit, WebSocketLike } from "./client.js";
import { RemoteError, connectionLost, describeSocketFailure } from "./errors.js";

export interface RemoteScreenClose {
  code: number;
  /** Why, when it wasn't {@link RemoteScreen.close} or an orderly end. */
  error?: Error;
}

/**
 * Another computer's screen, as `remote.open` opened it. Everything arrives
 * in the order the host sent it and is held until its handler is set, so set
 * them all when you get the screen. Each has one handler; setting it again
 * replaces it.
 */
export interface RemoteScreen {
  readonly opened: RemoteOpened;
  /** Bytes given to `send` that haven't left yet: it grows when the link can't keep up. */
  readonly bufferedAmount: number;
  /** Does nothing once the screen is closed. */
  send(message: RemoteClientMessage): void;
  /** Whole wire frames (decodeRemoteVideo reads them), as received: pass them on without a copy. */
  onVideo(handler: (frame: Uint8Array) => void): void;
  /** Checked, and only known fields. `end` is the last message when the host ended the session. */
  onMessage(handler: (message: RemoteHostMessage) => void): void;
  /** Called once, after everything that arrived before. */
  onClose(handler: (close: RemoteScreenClose) => void): void;
  close(): void;
}

/** What the media socket needs from its client. */
export interface RemoteScreenLink {
  /** The control socket's URL. */
  url: string;
  factory: (url: string, init: WebSocketInit) => WebSocketLike;
  /** Opens a TLS connection whose certificate matched the pin; absent when none is set. */
  pinned: (() => Promise<{ destroy(): void }>) | undefined;
  timeoutMs: number;
  /** Holds the screen for as long as it is open. */
  screens: Set<RemoteScreen>;
}

/** The parts of a `ws` socket that browsers lack. */
interface PingableSocket {
  ping?(): void;
  on?(event: "ping" | "pong", listener: () => void): void;
  binaryType?: string;
  bufferedAmount?: number;
  _socket?: { setNoDelay?: (noDelay?: boolean) => void; bytesRead?: number };
}

const HEARTBEAT_MS = 2_500;
const MISSED_HEARTBEATS = 3;
const CLOSE_GRACE_MS = 1_000;
/** What may arrive before the handlers are set. The host waits for acks long before this. */
const MAX_HELD_BYTES = 64 * 1024 * 1024;
/** The longest frame (a keyframe is some hundred kB), and the longest message (a large pointer's picture). */
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_MESSAGE_LENGTH = 3 * 1024 * 1024;

/** The media socket next to the control socket at `wsUrl`, behind the same path prefix, if any. */
export function remoteScreenUrl(wsUrl: string): string {
  const url = new URL(wsUrl);
  // A one-parameter webSocket factory carries the token here; this socket has its ticket instead.
  url.searchParams.delete("token");
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = (path.endsWith(WS_PATH) ? path.slice(0, -WS_PATH.length) : path) + REMOTE_PATH;
  return url.toString();
}

/** Connects to the screen `opened` describes. Resolves once the socket is up, before the host's `hello`. */
export async function connectRemoteScreen(opened: RemoteOpened, link: RemoteScreenLink): Promise<RemoteScreen> {
  const url = remoteScreenUrl(link.url);
  const deadline = Date.now() + link.timeoutMs;
  const tls = await (link.pinned && inTime(link.pinned(), link.timeoutMs));
  let used = false;
  const init: WebSocketInit = {
    protocols: [],
    headers: { authorization: `Bearer ${opened.ticket}` },
    perMessageDeflate: false,
    maxPayload: MAX_FRAME_BYTES,
    ...(tls ? { createConnection: () => { used = true; return tls; } } : {}),
  };
  let socket: WebSocketLike & PingableSocket;
  try {
    socket = link.factory(url, init) as WebSocketLike & PingableSocket;
  } catch (error) {
    tls?.destroy();
    throw error;
  }
  if (socket.binaryType === "blob") socket.binaryType = "arraybuffer";

  return new Promise<RemoteScreen>((resolve, reject) => {
    let state: "connecting" | "open" | "closed" = "connecting";
    let failure: Error | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let missed = 0;
    const drop = (): void => { if (socket.terminate) socket.terminate(); else socket.close(); };

    type Item =
      | { kind: "video"; value: Uint8Array; size: number }
      | { kind: "message"; value: RemoteHostMessage; size: number }
      | { kind: "close"; value: RemoteScreenClose; size: 0 };
    const handlers: { [K in Item["kind"]]?: (value: never) => void } = {};
    const held: Item[] = [];
    let heldBytes = 0;
    let flushing = false;
    const flush = (): void => {
      if (flushing) return;
      flushing = true;
      try {
        while (held.length > 0) {
          const item = held[0]!;
          const handler = handlers[item.kind] as ((value: unknown) => void) | undefined;
          // Once closed, what nobody asked for must not hold back the close.
          if (!handler && (state !== "closed" || item.kind === "close")) return;
          held.shift();
          heldBytes -= item.size;
          handler?.(item.value);
        }
      } finally {
        flushing = false;
      }
    };
    const deliver = (item: Item): void => {
      held.push(item);
      heldBytes += item.size;
      if (heldBytes > MAX_HELD_BYTES) {
        failure = new RemoteError("INTERNAL", "nothing is showing this screen");
        drop();
        return;
      }
      flush();
    };
    // Handlers set one after another in the same go all see everything, in order.
    const handle = (kind: Item["kind"], handler: (value: never) => void): void => {
      handlers[kind] = handler;
      if (held.length > 0) queueMicrotask(flush);
    };

    const timer = setTimeout(() => {
      failure = connectionLost("the screen didn't open in time");
      drop();
      closed(1006);
    }, Math.max(0, deadline - Date.now()));

    const closed = (code: number): void => {
      if (state === "closed") return;
      const connecting = state === "connecting";
      state = "closed";
      clearTimeout(timer);
      clearInterval(heartbeat);
      if (tls && !used) tls.destroy();
      if (code === CLOSE_UNAUTHORIZED) failure ??= connectionLost("the screen's one-time ticket expired; open it again");
      else if (code !== 1000 && code !== 1005) failure ??= connectionLost(`socket closed (${code})`);
      if (connecting) {
        reject(failure ?? connectionLost("the screen closed before it opened"));
        return;
      }
      link.screens.delete(screen);
      deliver({ kind: "close", value: { code, ...(failure ? { error: failure } : {}) }, size: 0 });
    };

    const screen: RemoteScreen = {
      opened,
      get bufferedAmount() {
        return socket.bufferedAmount ?? 0;
      },
      send: (message) => {
        if (state === "open" && socket.readyState === 1) socket.send(JSON.stringify(message));
      },
      onVideo: (handler) => handle("video", handler),
      onMessage: (handler) => handle("message", handler),
      onClose: (handler) => handle("close", handler),
      close: () => {
        if (state === "closed") return;
        socket.close(1000);
        unref(setTimeout(() => { if (state !== "closed") { drop(); closed(1000); } }, CLOSE_GRACE_MS));
      },
    };

    socket.addEventListener("open", () => {
      if (state !== "connecting") return;
      if (tls && !used) {
        failure = new RemoteError("BAD_REQUEST", "webSocket factory ignored init.createConnection; fingerprint not enforced");
        drop();
        closed(1006);
        return;
      }
      state = "open";
      clearTimeout(timer);
      socket._socket?.setNoDelay?.(true);
      // Only `ws` can ping. A `ping` message instead would reach the host's
      // dead man's switch, which must hear from the person's device only.
      if (typeof socket.ping === "function" && typeof socket.on === "function") {
        socket.on("ping", () => { missed = 0; });
        socket.on("pong", () => { missed = 0; });
        let read = socket._socket?.bytesRead ?? 0;
        heartbeat = setInterval(() => {
          // On a slow link one picture can take longer than this to arrive whole.
          const now = socket._socket?.bytesRead ?? 0;
          if (now > read) missed = 0;
          read = now;
          if (missed++ < MISSED_HEARTBEATS) {
            if (socket.readyState === 1) socket.ping!();
            return;
          }
          failure = connectionLost("the other computer stopped answering");
          drop();
          closed(1006);
        }, HEARTBEAT_MS);
        unref(heartbeat);
      }
      link.screens.add(screen);
      resolve(screen);
    });
    socket.addEventListener("message", ({ data }) => {
      missed = 0;
      if (state === "closed") return;
      if (typeof data !== "string") {
        const frame = data instanceof Uint8Array ? data : data instanceof ArrayBuffer ? new Uint8Array(data) : undefined;
        if (frame) deliver({ kind: "video", value: frame, size: frame.byteLength });
        return;
      }
      if (data.length > MAX_MESSAGE_LENGTH) {
        failure = new RemoteError("INTERNAL", "the other computer sent something far too long");
        drop();
        closed(1006);
        return;
      }
      let message: RemoteHostMessage | undefined;
      try {
        message = parseRemoteHostMessage(JSON.parse(data));
      } catch {
        return;
      }
      if (message) deliver({ kind: "message", value: message, size: data.length });
    });
    socket.addEventListener("error", (event) => {
      const detail = event as { message?: unknown; error?: { code?: unknown } };
      if (state !== "connecting" || typeof detail.message !== "string" || !detail.message) return;
      const code = detail.error?.code;
      failure ??= describeSocketFailure(
        { message: detail.message, ...(typeof code === "string" ? { code } : {}) }, url, tls !== undefined,
      );
    });
    socket.addEventListener("close", (event) => closed(event.code));
  });
}

/** `opening`, unless it takes too long: then it is destroyed when it does arrive. */
function inTime<T extends { destroy(): void }>(opening: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      reject(connectionLost("the screen didn't open in time"));
    }, timeoutMs);
    opening.then(
      (socket) => {
        clearTimeout(timer);
        if (late) socket.destroy();
        else resolve(socket);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error as Error);
      },
    );
  });
}

function unref(timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>): void {
  (timer as { unref?: () => void }).unref?.();
}
