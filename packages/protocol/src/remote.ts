/**
 * Remote control: a person operating a computer's real screen from another
 * device. Not to be confused with `computer.*` (agents using apps).
 *
 * Control plane: the `remote.*` operations on the ordinary authenticated
 * socket. Data plane: a second WebSocket on {@link REMOTE_PATH}, opened with
 * the single-use ticket from `remote.open` as its bearer token. Binary frames
 * on it are video (host to client only, see {@link encodeRemoteVideo}); text
 * frames are one JSON message each: {@link RemoteClientMessage} up,
 * {@link RemoteHostMessage} down.
 *
 * The host only offers any of this over TLS, and only after its owner turned
 * remote control on at that computer. Nothing typed is ever logged.
 */

export const REMOTE_PATH = "/remote";
/** A ticket is good for one connection within this long. */
export const REMOTE_TICKET_MS = 15_000;
/** Longest `text`, in UTF-16 units. */
export const REMOTE_TEXT_LIMIT = 4096;
/** The computer that answers the request, as opposed to one it relays to. */
export const REMOTE_SELF = "self";

export type RemotePlatform = "macos" | "linux" | "windows";

/** Why a computer's screen can't be opened now. */
export type RemoteUnavailable =
  /** Its owner hasn't turned remote control on there. */
  | "off"
  /** macOS: Screen Recording or Accessibility isn't granted to Klein Computer. */
  | "permission"
  /** This OS or desktop session isn't supported, or a helper is missing. */
  | "unsupported"
  /** No graphical session or display. */
  | "no-screen"
  /** Relayed computers only: not connected, or its Klein is too old. */
  | "offline";

export interface RemoteDisplay {
  id: string;
  name: string;
  /** Logical size (points), which has the display's aspect ratio. */
  width: number;
  height: number;
  /** Physical pixels per point. */
  scale: number;
  primary: boolean;
}

export interface RemoteComputer {
  /** {@link REMOTE_SELF}, or the id of a computer the host is paired with. */
  id: string;
  name: string;
  /** Its server's certificate, SHA-256 in lowercase hex: the same computer whichever way it is reached. */
  host?: string;
  platform?: RemotePlatform;
  available: boolean;
  unavailable?: RemoteUnavailable;
  /** What to do about `unavailable`, for people. */
  message?: string;
  locked?: boolean;
}

/** An agent waits for a person to do one step on a computer's screen. */
export interface RemoteHandoff {
  id: string;
  /** The chat whose agent asked. */
  sessionId?: string;
  chatTitle?: string;
  /** As in {@link RemoteComputer.id}. */
  computer: string;
  computerName: string;
  /** What the agent needs done, in its own words. */
  reason: string;
  /** "agent": the chat's private desktop instead of the real screen. */
  target: "screen" | "agent";
  createdAt: number;
  /** Someone has the screen open for it. */
  active?: boolean;
}

export interface RemoteOpened {
  session: string;
  ticket: string;
  computer: RemoteComputer;
  handoff?: RemoteHandoff;
}

export interface RemoteOps {
  "remote.list": { params: Record<string, never>; result: { computers: RemoteComputer[]; handoffs: RemoteHandoff[] } };
  "remote.open": {
    params: {
      computer: string;
      display?: string;
      /** Opens what this handoff is about; `computer` must match it. */
      handoff?: string;
      viewOnly?: boolean;
      /** The controlling device's name, shown on the host ("Ada's iPhone"). */
      device?: string;
      /**
       * Random, made up by the device once and kept: tells it from another one
       * of the same name. Never shown. Without it the name has to do.
       */
      deviceId?: string;
    };
    result: RemoteOpened;
  };
  "remote.close": { params: { session: string }; result: Record<string, never> };
  "remote.answer": {
    params: { handoff: string; answer: "done" | "declined"; note?: string };
    result: { accepted: boolean };
  };
}

/** Pushed on the control socket to clients that activated "remote-control", whenever handoffs change. */
export interface RemoteHandoffsFrame {
  t: "remote.handoffs";
  handoffs: RemoteHandoff[];
}

// ---- client to host ---------------------------------------------------------

export type RemoteButton = "left" | "right" | "middle";

/** Positions are fractions of the display, 0..1, from its top left. */
export type RemoteClientMessage =
  /** Frame `seq` was decoded and shown; paces the encoder. */
  | { t: "ack"; seq: number }
  | { t: "ping"; at: number }
  /** What the viewer can show, in physical pixels. The host never sends more than the display has. */
  | { t: "view"; width: number; height: number; fps?: number }
  | { t: "display"; id: string }
  /** The viewer went to the background, or came back (which sends a keyframe). */
  | { t: "pause" }
  | { t: "resume" }
  /** The decoder lost its place: send a keyframe. */
  | { t: "refresh" }
  | { t: "move"; x: number; y: number }
  | { t: "button"; button: RemoteButton; down: boolean; x: number; y: number; clicks: number }
  /** Content points; positive dy scrolls down. */
  | { t: "scroll"; dx: number; dy: number; phase?: "begin" | "change" | "end" | "momentum" | "momentum-end" }
  /**
   * A key by W3C KeyboardEvent.code ("KeyZ", "MetaLeft", "F5"), named after
   * what it types on a US keyboard. The host presses whichever key types that
   * character in its own layout, so Command-Z is Undo on a German Mac too.
   * For keys that act (Return, arrows) and chords; characters go as `text`.
   */
  | { t: "key"; code: string; down: boolean }
  /** Text typed as is, whatever the host's keyboard layout. `secret` is never logged or echoed (nothing is), and never rewrites the clipboard. Answered by `typed`. */
  | { t: "text"; id: number; text: string; enter?: boolean; secret?: boolean }
  /** Lets go of every key and button this session holds. */
  | { t: "release" }
  /** Turns the displays on. */
  | { t: "wake" }
  /** Wakes, types the password at the lock screen and presses Return. Answered by `unlocked`. */
  | { t: "unlock"; id: number; password: string }
  | { t: "lock" };

// ---- host to client ---------------------------------------------------------

export type RemoteEndReason =
  /** Someone pressed Stop at the computer. */
  | "stopped"
  /** Another device took over. */
  | "replaced"
  /** Remote control was turned off there. */
  | "off"
  | "idle"
  /** The handoff it was opened for ended. */
  | "handoff-ended"
  | "failed"
  | "closed";

export type RemoteHostMessage =
  /** Always the first message. */
  | {
      t: "hello";
      session: string;
      platform: RemotePlatform;
      displays: RemoteDisplay[];
      display: string;
      locked: boolean;
      viewOnly: boolean;
      /** false: the pointer is drawn into the video and `cursor` never comes. */
      cursor: boolean;
    }
  | { t: "displays"; displays: RemoteDisplay[]; display: string }
  | { t: "state"; locked: boolean; /** A password field or prompt has the keyboard, when the host can tell. */ secure?: boolean; asleep?: boolean }
  /** Where the pointer is, unless this client just put it there. `image` names a `cursor-image`. */
  | { t: "cursor"; x: number; y: number; visible: boolean; image?: string }
  /** PNG, base64; size and hotspot in the display's points. */
  | { t: "cursor-image"; id: string; png: string; width: number; height: number; hotX: number; hotY: number }
  | { t: "typed"; id: number; ok: boolean; message?: string }
  | { t: "unlocked"; id: number; ok: boolean; message?: string }
  | { t: "pong"; at: number }
  /** No picture for now, and why; absent `message`: it's back. */
  | { t: "stalled"; message?: string }
  | { t: "end"; reason: RemoteEndReason; message?: string };

// ---- video ------------------------------------------------------------------

/** Byte 0 of a binary frame. */
export const REMOTE_VIDEO = 1;
export const REMOTE_VIDEO_HEADER = 16;

export interface RemoteVideoFrame {
  /** Starts at 1, goes up by one per frame, wraps at 2^32. */
  seq: number;
  keyframe: boolean;
  /** Host clock, ms, truncated to 32 bits: only differences mean anything. */
  time: number;
  width: number;
  height: number;
  /** One H.264 access unit, Annex B, no B-frames. Keyframes start with their SPS and PPS. */
  data: Uint8Array;
}

/**
 * Header, big endian: u8 kind (1), u8 flags (bit 0 keyframe), u8 codec
 * (0 H.264), u8 0, u32 seq, u32 time, u16 width, u16 height.
 */
export function encodeRemoteVideo(frame: RemoteVideoFrame): Uint8Array {
  const out = new Uint8Array(REMOTE_VIDEO_HEADER + frame.data.byteLength);
  const view = new DataView(out.buffer);
  out[0] = REMOTE_VIDEO;
  out[1] = frame.keyframe ? 1 : 0;
  view.setUint32(4, frame.seq >>> 0);
  view.setUint32(8, frame.time >>> 0);
  view.setUint16(12, frame.width);
  view.setUint16(14, frame.height);
  out.set(frame.data, REMOTE_VIDEO_HEADER);
  return out;
}

/** Undefined for anything that isn't a video frame this version knows. `data` is a view, not a copy. */
export function decodeRemoteVideo(bytes: Uint8Array): RemoteVideoFrame | undefined {
  if (bytes.byteLength <= REMOTE_VIDEO_HEADER || bytes[0] !== REMOTE_VIDEO || bytes[2] !== 0) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    seq: view.getUint32(4),
    keyframe: (bytes[1]! & 1) !== 0,
    time: view.getUint32(8),
    width: view.getUint16(12),
    height: view.getUint16(14),
    data: bytes.subarray(REMOTE_VIDEO_HEADER),
  };
}

// ---- validation -------------------------------------------------------------

const BUTTONS = new Set(["left", "right", "middle"]);
const PHASES = new Set(["begin", "change", "end", "momentum", "momentum-end"]);
/** The shape of a KeyboardEvent.code; hosts ignore the ones they have no key for. */
const CODE = /^[A-Z][A-Za-z0-9]{0,31}$/;

const finite = (value: unknown, limit: number): value is number =>
  typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= limit;
const count = (value: unknown, max: number): value is number => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= max;
const unit = (value: number) => Math.min(1, Math.max(0, value));

/** A client's message with only known fields, or undefined when it is malformed. */
export function parseRemoteClientMessage(value: unknown): RemoteClientMessage | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const m = value as Record<string, unknown>;
  switch (m["t"]) {
    case "pause": case "resume": case "refresh": case "release": case "wake": case "lock":
      return { t: m["t"] };
    case "ack":
      return count(m["seq"], 0xffffffff) ? { t: "ack", seq: m["seq"] } : undefined;
    case "ping":
      return finite(m["at"], Number.MAX_SAFE_INTEGER) ? { t: "ping", at: m["at"] } : undefined;
    case "view":
      if (!count(m["width"], 16384) || !count(m["height"], 16384) || m["width"] < 16 || m["height"] < 16) return undefined;
      return { t: "view", width: m["width"], height: m["height"], ...(count(m["fps"], 120) && m["fps"] > 0 ? { fps: m["fps"] } : {}) };
    case "display":
      return typeof m["id"] === "string" && m["id"].length <= 128 ? { t: "display", id: m["id"] } : undefined;
    case "move":
      return finite(m["x"], 10) && finite(m["y"], 10) ? { t: "move", x: unit(m["x"]), y: unit(m["y"]) } : undefined;
    case "button":
      if (!BUTTONS.has(m["button"] as string) || typeof m["down"] !== "boolean" || !finite(m["x"], 10) || !finite(m["y"], 10)) return undefined;
      return {
        t: "button", button: m["button"] as RemoteButton, down: m["down"], x: unit(m["x"]), y: unit(m["y"]),
        clicks: count(m["clicks"], 3) && m["clicks"] > 0 ? m["clicks"] : 1,
      };
    case "scroll":
      if (!finite(m["dx"], 10_000) || !finite(m["dy"], 10_000)) return undefined;
      return {
        t: "scroll", dx: m["dx"], dy: m["dy"],
        ...(PHASES.has(m["phase"] as string) ? { phase: m["phase"] as "begin" } : {}),
      };
    case "key":
      return typeof m["code"] === "string" && CODE.test(m["code"]) && typeof m["down"] === "boolean"
        ? { t: "key", code: m["code"], down: m["down"] } : undefined;
    case "text":
      if (!count(m["id"], 0xffffffff) || typeof m["text"] !== "string" || m["text"].length > REMOTE_TEXT_LIMIT) return undefined;
      return {
        t: "text", id: m["id"], text: m["text"],
        ...(m["enter"] === true ? { enter: true } : {}), ...(m["secret"] === true ? { secret: true } : {}),
      };
    case "unlock":
      if (!count(m["id"], 0xffffffff) || typeof m["password"] !== "string" || !m["password"] || m["password"].length > 1024) return undefined;
      return { t: "unlock", id: m["id"], password: m["password"] };
    default:
      return undefined;
  }
}

const PLATFORMS = new Set(["macos", "linux", "windows"]);
const UNAVAILABLE = new Set(["off", "permission", "unsupported", "no-screen", "offline"]);
const END_REASONS = new Set(["stopped", "replaced", "off", "idle", "handoff-ended", "failed", "closed"]);
/** A 512x512 pointer, uncompressed. */
const PNG_LIMIT = 2 * 1024 * 1024;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

const word = (value: unknown, max: number): value is string => typeof value === "string" && value.length <= max;
/** What a person reads: cut rather than refused. */
const words = (value: unknown): { message?: string } => (typeof value === "string" ? { message: value.slice(0, 1000) } : {});
const flag = <K extends string>(m: Record<string, unknown>, key: K): { [P in K]?: boolean } =>
  (typeof m[key] === "boolean" ? { [key]: m[key] } : {}) as { [P in K]?: boolean };

/** Leaves out what can't be a display. */
function parseDisplays(value: unknown): RemoteDisplay[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.slice(0, 64).flatMap((entry: unknown) => {
    const { id, name, width, height, scale, primary } = (entry ?? {}) as Record<string, unknown>;
    if (!word(id, 128) || typeof name !== "string") return [];
    if (!finite(width, 65_536) || !finite(height, 65_536) || !finite(scale, 100) || width <= 0 || height <= 0 || scale <= 0) return [];
    return [{ id, name: name.slice(0, 256), width, height, scale, primary: primary === true }];
  });
}

/** Another computer's word about its screen with only known fields, or undefined when it is malformed. */
export function parseRemoteComputer(value: unknown): RemoteComputer | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const m = value as Record<string, unknown>;
  if (!word(m["id"], 256) || typeof m["name"] !== "string" || typeof m["available"] !== "boolean") return undefined;
  return {
    id: m["id"], name: m["name"].slice(0, 256), available: m["available"], ...words(m["message"]), ...flag(m, "locked"),
    ...(word(m["host"], 256) ? { host: m["host"] } : {}),
    ...(PLATFORMS.has(m["platform"] as string) ? { platform: m["platform"] as RemotePlatform } : {}),
    ...(UNAVAILABLE.has(m["unavailable"] as string) ? { unavailable: m["unavailable"] as RemoteUnavailable } : {}),
  };
}

/** A host's message with only known fields, or undefined when it is malformed. For whoever shows or relays another computer's screen. */
export function parseRemoteHostMessage(value: unknown): RemoteHostMessage | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const m = value as Record<string, unknown>;
  switch (m["t"]) {
    case "hello": {
      const displays = parseDisplays(m["displays"]);
      if (!displays || !word(m["session"], 128) || !word(m["display"], 128) || !PLATFORMS.has(m["platform"] as string)) return undefined;
      if (typeof m["locked"] !== "boolean" || typeof m["viewOnly"] !== "boolean") return undefined;
      return {
        t: "hello", session: m["session"], platform: m["platform"] as RemotePlatform, displays, display: m["display"],
        locked: m["locked"], viewOnly: m["viewOnly"], cursor: m["cursor"] !== false,
      };
    }
    case "displays": {
      const displays = parseDisplays(m["displays"]);
      return displays && word(m["display"], 128) ? { t: "displays", displays, display: m["display"] } : undefined;
    }
    case "state":
      return typeof m["locked"] === "boolean" ? { t: "state", locked: m["locked"], ...flag(m, "secure"), ...flag(m, "asleep") } : undefined;
    case "cursor":
      if (!finite(m["x"], 10) || !finite(m["y"], 10) || typeof m["visible"] !== "boolean") return undefined;
      return { t: "cursor", x: m["x"], y: m["y"], visible: m["visible"], ...(word(m["image"], 128) ? { image: m["image"] } : {}) };
    case "cursor-image":
      if (!word(m["id"], 128) || !word(m["png"], PNG_LIMIT) || m["png"].length % 4 !== 0 || !BASE64.test(m["png"])) return undefined;
      if (!finite(m["width"], 4096) || !finite(m["height"], 4096) || !finite(m["hotX"], 4096) || !finite(m["hotY"], 4096)) return undefined;
      return { t: "cursor-image", id: m["id"], png: m["png"], width: m["width"], height: m["height"], hotX: m["hotX"], hotY: m["hotY"] };
    case "typed":
    case "unlocked":
      return count(m["id"], 0xffffffff) && typeof m["ok"] === "boolean" ? { t: m["t"], id: m["id"], ok: m["ok"], ...words(m["message"]) } : undefined;
    case "pong":
      return finite(m["at"], Number.MAX_SAFE_INTEGER) ? { t: "pong", at: m["at"] } : undefined;
    case "stalled":
      return { t: "stalled", ...words(m["message"]) };
    case "end":
      return { t: "end", reason: END_REASONS.has(m["reason"] as string) ? m["reason"] as RemoteEndReason : "closed", ...words(m["message"]) };
    default:
      return undefined;
  }
}

/** Messages a view-only session may send. */
export function isRemoteViewMessage(message: RemoteClientMessage): boolean {
  switch (message.t) {
    case "ack": case "ping": case "view": case "display": case "pause": case "resume": case "refresh":
      return true;
    default:
      return false;
  }
}
