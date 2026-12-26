// One computer's screen, driven by a person elsewhere. ScreenHost runs the
// native helper, paces video against the viewer's acks and owns what is held
// down; who may do this, and the wire, are the caller's business.

import type { RemoteClientMessage, RemoteDisplay, RemoteEndReason, RemoteHostMessage, RemotePlatform, RemoteUnavailable } from "@klein-kit/protocol";

/** Matches the server's RemoteSink, so a session can be a RemoteChannel as it is. */
export interface ScreenSink {
  video(frame: Uint8Array): void;
  message(message: RemoteHostMessage): void;
  end(reason: RemoteEndReason, message?: string): void;
  buffered(): number;
}

export interface ScreenSession {
  start(sink: ScreenSink): void;
  message(message: RemoteClientMessage): void;
  close(reason?: RemoteEndReason): void;
}

export interface ScreenStatus {
  platform: RemotePlatform;
  available: boolean;
  unavailable?: RemoteUnavailable;
  message?: string;
  locked?: boolean;
  displays: RemoteDisplay[];
}

/** Which desktop: the user's own, or an agent's nested one (Linux). */
export interface ScreenTarget {
  /** Extra environment for the helper: WAYLAND_DISPLAY, XDG_RUNTIME_DIR, HYPRLAND_INSTANCE_SIGNATURE. */
  env?: Record<string, string>;
  /** Never locks, unlocks or changes display power: an agent's desktop. */
  nested?: boolean;
}

export interface ScreenOpenOptions extends ScreenTarget {
  session: string;
  display?: string;
  viewOnly: boolean;
  /** Ends the session after this long without input, or an ack when it is view-only (default 10 min). */
  idleMs?: number;
}

export interface ScreenHost {
  /** Cheap enough to ask on every list: cached for a few seconds, never prompts. */
  status(target?: ScreenTarget): Promise<ScreenStatus>;
  open(options: ScreenOpenOptions): Promise<ScreenSession>;
  /** macOS: opens the system's permission prompts for what is missing. Only on a click in Klein on that Mac. */
  requestPermissions(): Promise<void>;
  dispose(): Promise<void>;
}

export interface ScreenHostOptions {
  /** Linux: dist/native/klein-screen. macOS: Klein Computer.app's executable. */
  helper: string | undefined;
  platform?: NodeJS.Platform;
  /** Helper diagnostics. Never input. */
  log?: (line: string) => void;
}
