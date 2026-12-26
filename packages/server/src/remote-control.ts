import type {
  RemoteClientMessage, RemoteEndReason, RemoteHandoff, RemoteHostMessage, RemoteOps, RemoteOpened,
} from "@klein-kit/protocol";

/** Who is asking: one authenticated control socket. */
export interface RemoteClient {
  /** The peer's IP address, for the host's own indicator and log. */
  address: string;
  /** This server only allows looking (every permitted mode is read-only). */
  readOnly: () => boolean;
  /** Aborted when the control socket closes; its sessions end with it. */
  signal: AbortSignal;
}

/** What a channel sends to the device controlling it. */
export interface RemoteSink {
  /** One whole binary wire frame (header included). Sent without a copy: never reuse the buffer. */
  video(frame: Uint8Array): void;
  message(message: RemoteHostMessage): void;
  /** The last thing a channel says; the socket closes after it. Sends `{ t: "end" }`. */
  end(reason: RemoteEndReason, message?: string): void;
  /** Bytes accepted but not yet on the wire, for pacing. */
  buffered(): number;
}

/** One open screen: a local one, or a relay to another computer's. */
export interface RemoteChannel {
  /** Called once, when the media socket is up. The first message is `hello`. */
  start(sink: RemoteSink): void;
  /** Already validated, and already filtered when view-only. */
  message(message: RemoteClientMessage): void;
  /** Lets go of every held key and button. Safe to call twice. */
  close(reason?: RemoteEndReason): void;
}

/**
 * What the application provides to offer remote control. Ops reject with OpError.
 *
 * The server closes every channel `open` returns exactly once, including one
 * whose viewer never connects. When a viewer connects, the server first ends
 * ("replaced") an earlier session on the same screen if both can control it or
 * both come from the same device, so `open` needn't refuse a second one.
 */
export interface RemoteControlHost {
  list(client: RemoteClient): Promise<RemoteOps["remote.list"]["result"]>;
  open(
    client: RemoteClient,
    params: RemoteOps["remote.open"]["params"],
  ): Promise<Omit<RemoteOpened, "session" | "ticket"> & { viewOnly: boolean; channel: RemoteChannel }>;
  answer(client: RemoteClient, params: RemoteOps["remote.answer"]["params"]): RemoteOps["remote.answer"]["result"];
  handoffs(): RemoteHandoff[];
  /** Tells the server handoffs changed; returns the unsubscribe. */
  onHandoffs(listener: () => void): () => void;
}
