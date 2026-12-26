// The native-messaging host: the process a browser starts for the Klein
// extension (chrome.runtime.connectNative("dev.klein.browser")), with Klein's
// own binary as Node. It relays between the browser's framing on stdio (a
// 4-byte length in native byte order, then that much JSON) and the lines of
// Klein's browser socket, and holds no state: when either side goes, it ends,
// and the extension connects again later.
//
// Exported as "@klein-kit/computer/browser-host" for Klein's browser-host.mjs.

import { connect } from "node:net";
import type { Readable, Writable } from "node:stream";
import { LineSplitter } from "./bridge-protocol.js";
import { browserSocketPath, MAX_TO_EXTENSION } from "./browser-hub.js";

/** What the extension may send in one message (screenshots are the large ones). */
const MAX_FROM_EXTENSION = 64 * 1024 * 1024;

/** Splits the browser's length-prefixed messages out of a byte stream in O(N) time. */
export class NativeFrames {
  #chunks: Buffer[] = [];
  #offset = 0;
  #totalLen = 0;

  /** The complete messages in `chunk`; throws RangeError for one larger than Klein takes. */
  push(chunk: Buffer): string[] {
    if (chunk.length > 0) {
      this.#chunks.push(chunk);
      this.#totalLen += chunk.length;
    }
    const messages: string[] = [];
    while (this.#totalLen >= 4) {
      const length = this.#peekUInt32LE();
      if (length > MAX_FROM_EXTENSION) throw new RangeError(`a message of ${length} bytes is more than Klein takes`);
      if (this.#totalLen < 4 + length) break;
      this.#consume(4);
      messages.push(this.#readString(length));
    }
    return messages;
  }

  #peekUInt32LE(): number {
    const head = this.#chunks[0]!;
    if (head.length - this.#offset >= 4) return head.readUInt32LE(this.#offset);
    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    let b3 = 0;
    let chunkIdx = 0;
    let off = this.#offset;
    for (let i = 0; i < 4; i++) {
      while (off >= this.#chunks[chunkIdx]!.length) {
        chunkIdx++;
        off = 0;
      }
      const byte = this.#chunks[chunkIdx]![off++]!;
      if (i === 0) b0 = byte;
      else if (i === 1) b1 = byte;
      else if (i === 2) b2 = byte;
      else b3 = byte;
    }
    return (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
  }

  #consume(n: number): void {
    let left = n;
    this.#totalLen -= n;
    while (left > 0) {
      const head = this.#chunks[0]!;
      const avail = head.length - this.#offset;
      if (left < avail) {
        this.#offset += left;
        return;
      }
      left -= avail;
      this.#chunks.shift();
      this.#offset = 0;
    }
  }

  #readString(n: number): string {
    if (n === 0) return "";
    const head = this.#chunks[0]!;
    const avail = head.length - this.#offset;
    if (avail >= n) {
      const text = head.toString("utf8", this.#offset, this.#offset + n);
      this.#totalLen -= n;
      if (avail === n) {
        this.#chunks.shift();
        this.#offset = 0;
      } else {
        this.#offset += n;
      }
      return text;
    }
    const out = Buffer.allocUnsafe(n);
    let written = 0;
    this.#totalLen -= n;
    while (written < n) {
      const c = this.#chunks[0]!;
      const cAvail = c.length - this.#offset;
      const take = Math.min(cAvail, n - written);
      c.copy(out, written, this.#offset, this.#offset + take);
      written += take;
      if (take === cAvail) {
        this.#chunks.shift();
        this.#offset = 0;
      } else {
        this.#offset += take;
      }
    }
    return out.toString("utf8");
  }
}

/** One message in the browser's framing (single allocation). */
export function nativeFrame(json: string): Buffer {
  const byteLen = Buffer.byteLength(json, "utf8");
  const frame = Buffer.allocUnsafe(4 + byteLen);
  frame.writeUInt32LE(byteLen, 0);
  frame.write(json, 4, byteLen, "utf8");
  return frame;
}

export interface NativeHostOptions {
  input: Readable;
  output: Writable;
  /** Klein's browser socket (default: $XDG_RUNTIME_DIR/klein/browser.sock). */
  socketPath?: string;
  log?: (line: string) => void;
}

/** Relays until either side ends; resolves then. */
export function runNativeHost(options: NativeHostOptions): Promise<void> {
  const path = options.socketPath ?? browserSocketPath();
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = (why?: string) => {
      if (done) return;
      done = true;
      if (why) options.log?.(why);
      socket.destroy();
      resolve();
    };
    const socket = connect(path);
    const pending: string[] = [];
    let open = false;
    socket.setEncoding("utf8");
    socket.once("connect", () => {
      open = true;
      for (const line of pending.splice(0)) socket.write(`${line}\n`);
    });
    socket.on("error", (error) => {
      // Klein isn't running (or is another user's): tell the extension, then end.
      if (!open) options.output.write(nativeFrame(JSON.stringify({ type: "unavailable", message: "Klein is not running." })));
      finish(`klein browser host: ${error.message}`);
    });
    socket.on("close", () => finish());
    const lines = new LineSplitter(MAX_TO_EXTENSION * 2);
    socket.on("data", (chunk: string) => {
      let split: string[];
      try {
        split = lines.push(chunk);
      } catch {
        finish("klein browser host: Klein sent a line too long for the browser");
        return;
      }
      for (const line of split) {
        if (line.trim() && Buffer.byteLength(line) <= MAX_TO_EXTENSION) options.output.write(nativeFrame(line));
      }
    });
    const frames = new NativeFrames();
    options.input.on("data", (chunk: Buffer) => {
      let messages: string[];
      try {
        messages = frames.push(chunk);
      } catch (error) {
        finish(`klein browser host: ${(error as Error).message}`);
        return;
      }
      for (const message of messages) {
        // One line per message: a raw newline in JSON can only be whitespace between tokens.
        const line = message.replace(/\r?\n/g, " ");
        if (open) socket.write(`${line}\n`);
        else pending.push(line);
      }
    });
    options.input.on("end", () => finish());
    options.input.on("error", () => finish());
  });
}
