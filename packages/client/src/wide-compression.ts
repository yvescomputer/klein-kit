import type { ZstdDecompress } from "node:zlib";
import { WIDE_HEADER, WIDE_KIND, WIDE_MAX_TEXT, WIDE_WINDOW_LOG } from "@klein-kit/protocol";

type Zlib = typeof import("node:zlib");

/** Node's zlib where it has zstd: not in browsers, and not in older Node versions. */
const zlib = ((globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process?.getBuiltinModule?.("node:zlib")) as Zlib | undefined;

export const canReadWide = typeof zlib?.createZstdDecompress === "function";

/**
 * Puts what one socket receives back in order as texts: some come as they
 * are, others out of the server's zstd stream, which takes a moment.
 */
export class WideReceiver {
  #stream: ZstdDecompress | undefined;
  #queue: Array<string | Uint8Array> = [];
  /** The text being unpacked. */
  #text: { length: number; got: number; pieces: Uint8Array[] } | undefined;
  #closed = false;
  #then: (() => void) | undefined;

  /** `fail` is called once, for data this can't read. */
  constructor(private readonly deliver: (text: string) => void, private readonly fail: () => void) {}

  receive(data: string | Uint8Array): void {
    if (this.#closed) return;
    if (this.#text) this.#queue.push(data);
    else this.#take(data);
  }

  /** Runs once everything received so far is delivered: now, if it is. */
  afterwards(then: () => void): void {
    if (this.#text) this.#then = then;
    else then();
  }

  close(): void {
    this.#closed = true;
    this.#queue = [];
    this.#text = undefined;
    this.#stream?.destroy();
    this.#stream = undefined;
  }

  #take(data: string | Uint8Array): void {
    if (typeof data === "string") return this.deliver(data);
    const kind = data[0];
    if (kind === WIDE_KIND.end || kind === WIDE_KIND.start) {
      this.#stream?.destroy();
      this.#stream = undefined;
      if (kind === WIDE_KIND.end) return;
      this.#open();
    }
    const length = data.byteLength > WIDE_HEADER ? new DataView(data.buffer, data.byteOffset).getUint32(1) : 0;
    if (!this.#stream || (kind !== WIDE_KIND.start && kind !== WIDE_KIND.next) || length === 0 || length > WIDE_MAX_TEXT) return this.#broken();
    this.#text = { length, got: 0, pieces: [] };
    this.#stream.write(data.subarray(WIDE_HEADER));
  }

  #open(): void {
    const stream = zlib!.createZstdDecompress({ params: { [zlib!.constants.ZSTD_d_windowLogMax]: WIDE_WINDOW_LOG } });
    this.#stream = stream;
    stream.on("data", (piece: Uint8Array) => {
      const text = this.#text;
      if (this.#stream !== stream) return;
      // More than it said, however little that is: nothing may unpack without an end.
      if (!text || text.got + piece.byteLength > text.length) return this.#broken();
      text.got += piece.byteLength;
      text.pieces.push(piece);
      if (text.got === text.length) this.#finish(text.pieces);
    });
    stream.on("error", () => { if (this.#stream === stream) this.#broken(); });
  }

  #finish(pieces: Uint8Array[]): void {
    const decoder = new TextDecoder();
    const whole = pieces.length === 1 ? decoder.decode(pieces[0]) : pieces.map((piece) => decoder.decode(piece, { stream: true })).join("") + decoder.decode();
    this.#text = undefined;
    this.deliver(whole);
    while (!this.#text && !this.#closed && this.#queue.length > 0) this.#take(this.#queue.shift()!);
    if (!this.#text) {
      const then = this.#then;
      this.#then = undefined;
      then?.();
    }
  }

  #broken(): void {
    if (this.#closed) return;
    const then = this.#then;
    this.close();
    if (then) then();
    else this.fail();
  }
}
