// The frame pump behind Klein's live view of an agent desktop. One chat is
// watched at a time (the one on screen in Klein): at 12 fps while its
// Computer pane is open, at 1 fps while only the small thumbnail above the
// composer shows, and not at all while Klein's window is hidden (or on a
// workspace no monitor shows) or no chat with a desktop is on screen. Frames are taken one after another, never in
// parallel, so a slow screenshot lowers the rate instead of piling up grims.

import type { LiveFrame } from "./service.js";

/** "live": the Computer pane is open; "thumbnail": only the strip above the composer shows. */
export type LiveMode = "live" | "thumbnail";

export interface LiveWatch {
  chatId: string;
  mode: LiveMode;
  /** The width the frame is shown at, in device pixels; frames are taken no wider. */
  width: number;
}

export interface LiveViewStats {
  /** Total non-empty frames returned by `frame()`. */
  captured: number;
  /** Frames forwarded to `send()`. */
  sent: number;
  /** Identical frames skipped by deduplication. */
  skipped: number;
  /** Total image bytes returned by `frame()`. */
  bytesCaptured: number;
  /** Total image bytes forwarded to `send()`. */
  bytesSent: number;
}

export interface LiveViewOptions {
  frame: (chatId: string, maxWidth: number) => Promise<LiveFrame | undefined>;
  send: (chatId: string, frame: LiveFrame, seq: number) => void;
  /**
   * Frames stopped (or came again: undefined). `reason` is said in the pane;
   * by default "No picture from the agent desktop".
   */
  stalled?: (chatId: string, reason: string | undefined) => void;
  /** Why the desktop draws nothing, when known (a special workspace is open). */
  why?: (chatId: string) => Promise<string | undefined>;
  /** Frames a second per mode (default 12 live, 1 thumbnail). */
  fps?: Partial<Record<LiveMode, number>>;
  /**
   * Skip sending frames identical (same bytes, dimensions, and pointer) to the
   * last sent frame for the current watch. Default: true.
   */
  dedupe?: boolean;
  /**
   * Back off capture rate while consecutive frames are identical in live mode,
   * snapping back to full FPS immediately on any change. Default: true.
   */
  adaptiveFps?: boolean;
  /** Minimum frames per second while idle in live mode (default 1). */
  idleFps?: number;
  /** Consecutive identical frames before adaptive FPS backoff begins (default 3). */
  idleThreshold?: number;
}

const FPS: Record<LiveMode, number> = { live: 12, thumbnail: 1 };
const DEFAULT_IDLE_FPS = 1;
const DEFAULT_IDLE_THRESHOLD = 3;
const IDLE_BACKOFF_FACTOR = 1.5;

/** Pause after a failed frame. */
const RETRY_MS = 1000;

function sameFrame(a: LiveFrame, b: LiveFrame): boolean {
  if (a.width !== b.width || a.height !== b.height) return false;
  if (a.pointer?.x !== b.pointer?.x || a.pointer?.y !== b.pointer?.y) return false;
  if (a.image === b.image) return true;
  return a.image.byteLength === b.image.byteLength && a.image.equals(b.image);
}

export class LiveView {
  readonly #options: LiveViewOptions;
  readonly #dedupe: boolean;
  readonly #adaptiveFps: boolean;
  readonly #idleFps: number;
  readonly #idleThreshold: number;
  #watch: LiveWatch | undefined;
  #visible = true;
  #loop: Promise<void> | undefined;
  /** Ends the current wait early (the watch changed or activity resumed). */
  #wake: (() => void) | undefined;
  #seq = 0;
  #stalled = new Map<string, string>();
  #lastSent: { chatId: string; mode: LiveMode; width: number; frame: LiveFrame } | undefined;
  #unchanged = 0;
  #stats: LiveViewStats = { captured: 0, sent: 0, skipped: 0, bytesCaptured: 0, bytesSent: 0 };
  #disposed = false;

  constructor(options: LiveViewOptions) {
    this.#options = options;
    this.#dedupe = options.dedupe ?? true;
    this.#adaptiveFps = options.adaptiveFps ?? true;
    this.#idleFps = Math.max(0.2, options.idleFps ?? DEFAULT_IDLE_FPS);
    this.#idleThreshold = Math.max(1, options.idleThreshold ?? DEFAULT_IDLE_THRESHOLD);
  }

  /** What the renderer shows now; undefined: nothing to show. */
  watch(watch: LiveWatch | undefined): void {
    const changed =
      watch?.chatId !== this.#watch?.chatId ||
      watch?.mode !== this.#watch?.mode ||
      watch?.width !== this.#watch?.width;
    this.#watch = watch;
    if (changed) {
      this.#lastSent = undefined;
      this.#unchanged = 0;
    }
    this.#kick();
  }

  /** Klein's window was hidden, minimized or left on a workspace nobody sees (false), or shown again (true). */
  setVisible(visible: boolean): void {
    const wasVisible = this.#visible;
    this.#visible = visible;
    if (visible && !wasVisible) {
      this.#lastSent = undefined;
      this.#unchanged = 0;
    }
    this.#kick();
  }

  /** Snaps adaptive FPS back to full rate immediately (e.g. after user or agent input). */
  notifyActivity(): void {
    this.#unchanged = 0;
    this.#wake?.();
  }

  get running(): boolean {
    return this.#loop !== undefined;
  }

  /** Something is to be shown (whether or not Klein's window is visible now). */
  get watching(): boolean {
    return this.#watch !== undefined && !this.#disposed;
  }

  /** Cumulative frame capture, send, and byte deduplication stats. */
  get stats(): LiveViewStats {
    return { ...this.#stats };
  }

  dispose(): Promise<void> {
    this.#disposed = true;
    this.#wake?.();
    return this.#loop ?? Promise.resolve();
  }

  #current(): LiveWatch | undefined {
    return this.#disposed || !this.#visible ? undefined : this.#watch;
  }

  #kick(): void {
    this.#wake?.();
    if (this.#loop || !this.#current()) return;
    this.#loop = this.#run().finally(() => {
      this.#loop = undefined;
      // A watch that came while the loop was ending.
      if (this.#current()) this.#kick();
    });
  }

  #intervalMs(mode: LiveMode): number {
    const baseMs = 1000 / (this.#options.fps?.[mode] ?? FPS[mode]);
    if (!this.#adaptiveFps || mode !== "live" || this.#unchanged < this.#idleThreshold) {
      return baseMs;
    }
    const idleMaxMs = Math.max(baseMs, 1000 / this.#idleFps);
    const steps = this.#unchanged - this.#idleThreshold + 1;
    return Math.min(idleMaxMs, Math.round(baseMs * Math.pow(IDLE_BACKOFF_FACTOR, steps)));
  }

  async #run(): Promise<void> {
    for (let watch = this.#current(); watch; watch = this.#current()) {
      const started = Date.now();
      let wait: number;
      try {
        const frame = await this.#options.frame(watch.chatId, watch.width);
        // The watch may have moved on while the frame was taken: it still shows the chat it was for.
        if (frame) {
          const bytes = frame.image.byteLength;
          this.#stats.captured++;
          this.#stats.bytesCaptured += bytes;
          const prev = this.#lastSent;
          const duplicate =
            prev !== undefined &&
            prev.chatId === watch.chatId &&
            prev.mode === watch.mode &&
            prev.width === watch.width &&
            sameFrame(prev.frame, frame);
          if (duplicate) {
            this.#unchanged++;
          } else {
            this.#unchanged = 0;
          }
          if (this.#dedupe && duplicate) {
            this.#stats.skipped++;
          } else {
            this.#lastSent = { chatId: watch.chatId, mode: watch.mode, width: watch.width, frame };
            this.#stats.sent++;
            this.#stats.bytesSent += bytes;
            this.#options.send(watch.chatId, frame, ++this.#seq);
          }
          this.#setStalled(watch.chatId, undefined);
        } else {
          this.#lastSent = undefined;
          this.#unchanged = 0;
        }
        wait = Math.max(0, this.#intervalMs(watch.mode) - (Date.now() - started));
        // No desktop: nothing to show until state says there is one again (a new watch wakes this).
        if (!frame) wait = Math.max(wait, 1000);
      } catch {
        this.#lastSent = undefined;
        this.#unchanged = 0;
        const reason = (await this.#options.why?.(watch.chatId).catch(() => undefined)) ?? "No picture from the agent desktop";
        this.#setStalled(watch.chatId, reason);
        wait = RETRY_MS;
      }
      if (!this.#current()) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, wait);
        function done() {
          clearTimeout(timer);
          resolve();
        }
        this.#wake = done;
      });
      this.#wake = undefined;
    }
  }

  #setStalled(chatId: string, reason: string | undefined): void {
    if (this.#stalled.get(chatId) === reason) return;
    if (reason === undefined) this.#stalled.delete(chatId);
    else this.#stalled.set(chatId, reason);
    this.#options.stalled?.(chatId, reason);
  }
}
