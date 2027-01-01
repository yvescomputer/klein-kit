import { constants, createZstdCompress } from "node:zlib";
import type { ZstdCompress } from "node:zlib";
import { WIDE_HEADER, WIDE_KIND, WIDE_WINDOW_LOG } from "@klein-kit/protocol";

/** Older Node versions can't. */
export const canCompressWide = typeof createZstdCompress === "function";

/** Shorter texts, such as a few words of a reply or a key's echo, go as they are: they come out smaller with the socket's own compression. */
const MIN_BYTES = 512;
/** Compressing holds about 7 MB, and the client's side 10. Both are let go after this long without use. */
const IDLE_MS = 60_000;

/** What this needs of a `ws` socket. */
interface Socket {
  send(data: string | Uint8Array, options: { compress?: boolean; binary?: boolean }): void;
  terminate(): void;
}

/**
 * Sends texts over one socket, in order. Once `start`ed, long ones go through
 * one zstd stream that still knows the last 4 MB it sent. The socket's own
 * compression only knows 32 KB, and most of what Klein sends twice (a
 * command's output in its result, a turn's diff, a file in an edit and again
 * in its approval) is further apart than that.
 */
export class WideSender {
  #stream: ZstdCompress | undefined;
  #pieces: Buffer[] = [];
  #queue: string[] = [];
  #busy = false;
  #then: (() => void) | undefined;
  #on = false;
  #closed = false;
  #idle: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly socket: Socket, private readonly idleMs = IDLE_MS) {}

  /** Whether the client reads it. Turned off, it takes effect with the next text. */
  set enabled(on: boolean) {
    this.#on = on && canCompressWide;
  }

  send(text: string): void {
    if (this.#closed) return;
    if (this.#busy) this.#queue.push(text);
    else this.#pass(text);
  }

  /** Runs once everything sent so far is with the socket: now, if it is. */
  afterwards(then: () => void): void {
    if (this.#busy) this.#then = then;
    else then();
  }

  close(): void {
    this.#closed = true;
    this.#queue = [];
    clearTimeout(this.#idle);
    this.#stream?.destroy();
    this.#stream = undefined;
  }

  #pass(text: string): void {
    // A text has at least as many bytes as characters, and at most three times as many.
    if (!this.#on || (text.length < MIN_BYTES && (text.length * 3 < MIN_BYTES || Buffer.byteLength(text) < MIN_BYTES))) {
      this.socket.send(text, {});
      return;
    }
    const bytes = Buffer.from(text);
    const fresh = this.#stream === undefined;
    const stream = this.#stream ??= this.#open();
    clearTimeout(this.#idle);
    this.#busy = true;
    stream.write(bytes);
    stream.flush(constants.ZSTD_e_flush, () => {
      if (this.#closed) return;
      const header = Buffer.alloc(WIDE_HEADER);
      header[0] = fresh ? WIDE_KIND.start : WIDE_KIND.next;
      header.writeUInt32BE(bytes.length, 1);
      this.socket.send(Buffer.concat([header, ...this.#pieces]), { compress: false, binary: true });
      this.#pieces = [];
      this.#idle = setTimeout(() => this.#rest(), this.idleMs);
      this.#idle.unref?.();
      this.#busy = false;
      while (!this.#busy && this.#queue.length > 0) this.#pass(this.#queue.shift()!);
      if (!this.#busy) {
        const then = this.#then;
        this.#then = undefined;
        then?.();
      }
    });
  }

  #open(): ZstdCompress {
    const stream = createZstdCompress({
      params: {
        [constants.ZSTD_c_compressionLevel]: 5,
        [constants.ZSTD_c_windowLog]: WIDE_WINDOW_LOG,
        // Else it only finds the last few hundred kilobytes again, however large the window.
        [constants.ZSTD_c_enableLongDistanceMatching]: 1,
      },
    });
    stream.on("data", (piece: Buffer) => this.#pieces.push(piece));
    // Without its stream the client can't read on: it reconnects and catches up.
    stream.on("error", () => {
      if (this.#closed) return;
      this.close();
      this.socket.terminate();
    });
    return stream;
  }

  #rest(): void {
    if (this.#busy || this.#closed) return;
    this.#stream?.destroy();
    this.#stream = undefined;
    this.socket.send(Buffer.from([WIDE_KIND.end]), { compress: false, binary: true });
  }
}
