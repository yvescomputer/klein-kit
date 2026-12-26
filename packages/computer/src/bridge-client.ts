// The MCP server's end of the bridge (see bridge-protocol.ts). It connects
// to Klein on the first call and again after Klein restarted; while Klein is
// not there every call returns KLEIN_NOT_RUNNING instead of failing the
// agent's tool call outright.

import { createConnection } from "node:net";
import type { Socket } from "node:net";
import { inflateRawSync } from "node:zlib";
import {
  BRIDGE_BINARY_MAGIC,
  BRIDGE_FRAME_BINARY_IMAGES,
  BRIDGE_FRAME_DEFLATE,
  errorResult,
  MAX_REPLY_BYTES,
  MAX_REQUEST_BYTES,
  parseBridgeReply,
  tooLarge,
} from "./bridge-protocol.js";
import type { BridgeReply, BridgeRequest, ToolContent, ToolResult } from "./bridge-protocol.js";

const NOT_RUNNING =
  "Klein is not running, so its computer tools are unavailable. Tell the user; they come back once Klein runs and the chat is started again.";

export interface BridgeClientOptions {
  socketPath: string;
  token: string;
  /** What the agent is told while Klein is not there (default: about its computer tools). */
  notRunning?: string;
  /** Negotiate deflate/binary reply framing with Klein (default: true). */
  compress?: boolean;
  /** For tests. */
  connect?: (path: string) => Socket;
}

/**
 * O(N) hybrid stream decoder for bridge replies: reads both plain newline-delimited
 * JSON lines and length-prefixed binary compressed/attachment frames starting with 0x00.
 */
class BridgeReplyReader {
  #chunks: Buffer[] = [];
  #offset = 0;
  #totalLen = 0;
  readonly #maxBytes: number;

  constructor(maxBytes: number) {
    this.#maxBytes = maxBytes;
  }

  push(chunk: Buffer): BridgeReply[] {
    if (chunk.length > 0) {
      this.#chunks.push(chunk);
      this.#totalLen += chunk.length;
    }
    const replies: BridgeReply[] = [];
    while (this.#totalLen > 0) {
      const firstByte = this.#peekByte();
      if (firstByte === BRIDGE_BINARY_MAGIC) {
        if (this.#totalLen < 6) break;
        const header = this.#peekBytes(6);
        const kind = header[1]!;
        const bodyLen = header.readUInt32BE(2);
        if (bodyLen > this.#maxBytes) throw new RangeError(`binary reply longer than ${this.#maxBytes} bytes`);
        if (this.#totalLen < 6 + bodyLen) break;
        this.#consume(6);
        const body = this.#readBytes(bodyLen);
        replies.push(decodeBinaryReply(kind, body, this.#maxBytes));
      } else {
        const nlPos = this.#indexOfByte(0x0a);
        if (nlPos < 0) {
          if (this.#totalLen > this.#maxBytes) throw new RangeError(`line longer than ${this.#maxBytes} bytes`);
          break;
        }
        if (nlPos > this.#maxBytes) throw new RangeError(`line longer than ${this.#maxBytes} bytes`);
        const lineBuf = this.#readBytes(nlPos);
        this.#consume(1); // skip '\n'
        const line = lineBuf.toString("utf8").trim();
        if (line.length > 0) {
          try {
            replies.push(parseBridgeReply(line));
          } catch {
            // A malformed reply cannot be matched to a call; its caller gets KLEIN_NOT_RUNNING on close.
          }
        }
      }
    }
    return replies;
  }

  #peekByte(): number {
    return this.#chunks[0]![this.#offset]!;
  }

  #peekBytes(n: number): Buffer {
    const head = this.#chunks[0]!;
    if (head.length - this.#offset >= n) return head.subarray(this.#offset, this.#offset + n);
    const out = Buffer.allocUnsafe(n);
    let written = 0;
    let chunkIdx = 0;
    let off = this.#offset;
    while (written < n) {
      const c = this.#chunks[chunkIdx]!;
      const avail = c.length - off;
      const take = Math.min(avail, n - written);
      c.copy(out, written, off, off + take);
      written += take;
      chunkIdx++;
      off = 0;
    }
    return out;
  }

  #indexOfByte(byte: number): number {
    let seen = 0;
    for (let i = 0; i < this.#chunks.length; i++) {
      const c = this.#chunks[i]!;
      const start = i === 0 ? this.#offset : 0;
      const idx = c.indexOf(byte, start);
      if (idx >= 0) return seen + (idx - start);
      seen += c.length - start;
    }
    return -1;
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

  #readBytes(n: number): Buffer {
    if (n === 0) return Buffer.alloc(0);
    const head = this.#chunks[0]!;
    const avail = head.length - this.#offset;
    if (avail >= n) {
      const slice = head.subarray(this.#offset, this.#offset + n);
      this.#totalLen -= n;
      if (avail === n) {
        this.#chunks.shift();
        this.#offset = 0;
      } else {
        this.#offset += n;
      }
      return slice;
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
    return out;
  }
}

function decodeBinaryReply(kind: number, body: Buffer, maxBytes: number): BridgeReply {
  if (kind === BRIDGE_FRAME_DEFLATE) {
    const raw = inflateRawSync(body, { maxOutputLength: maxBytes });
    return parseBridgeReply(raw.toString("utf8"));
  }
  if (kind === BRIDGE_FRAME_BINARY_IMAGES) {
    if (body.length < 8) throw new TypeError("truncated binary image frame");
    const metaLen = body.readUInt32BE(0);
    if (4 + metaLen + 4 > body.length) throw new TypeError("truncated binary image metadata");
    const metaRaw = inflateRawSync(body.subarray(4, 4 + metaLen), { maxOutputLength: maxBytes });
    const parsed = JSON.parse(metaRaw.toString("utf8")) as Partial<BridgeReply> | null;
    if (parsed === null || typeof parsed !== "object" || typeof parsed.id !== "string" || !parsed.result || !Array.isArray(parsed.result.content)) {
      throw new TypeError("bad binary reply metadata");
    }
    let offset = 4 + metaLen;
    const count = body.readUInt32BE(offset);
    offset += 4;
    const images: string[] = [];
    for (let i = 0; i < count; i++) {
      if (offset + 4 > body.length) throw new TypeError("truncated image length");
      const imgLen = body.readUInt32BE(offset);
      offset += 4;
      if (offset + imgLen > body.length) throw new TypeError("truncated image payload");
      images.push(body.subarray(offset, offset + imgLen).toString("base64"));
      offset += imgLen;
    }
    const content: ToolContent[] = parsed.result.content.map((item) => {
      const rec = item as unknown as { type?: string; bin?: number; mimeType?: string };
      if (rec.type === "image" && typeof rec.bin === "number") {
        const data = images[rec.bin];
        if (data === undefined || typeof rec.mimeType !== "string") throw new TypeError("missing binary image attachment");
        return { type: "image", data, mimeType: rec.mimeType };
      }
      return item;
    });
    return {
      id: parsed.id,
      result: { ...parsed.result, content },
    };
  }
  throw new TypeError(`unknown binary bridge frame kind: ${kind}`);
}

export class BridgeClient {
  readonly #options: BridgeClientOptions;
  readonly #compress: boolean;
  #socket: Promise<Socket> | undefined;
  #nextId = 1;
  readonly #pending = new Map<string, (result: ToolResult) => void>();

  constructor(options: BridgeClientOptions) {
    this.#options = options;
    this.#compress = options.compress ?? true;
  }

  /** Runs a tool in Klein. Never rejects: failures are error results. */
  async call(tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    if (signal?.aborted) return errorResult("STOPPED_BY_USER", "the call was cancelled");
    const id = String(this.#nextId++);
    const payload: BridgeRequest = this.#compress
      ? { token: this.#options.token, id, tool, args, enc: "deflate" }
      : { token: this.#options.token, id, tool, args };
    const line = JSON.stringify(payload);
    // Klein drops a connection that sends a longer line, and every other call on it would fail with it.
    const size = Buffer.byteLength(line);
    if (size > MAX_REQUEST_BYTES) return errorResult("INVALID_ARGUMENT", tooLarge(size));
    let socket: Socket;
    try {
      socket = await this.#connected();
    } catch {
      return errorResult("KLEIN_NOT_RUNNING", this.#options.notRunning ?? NOT_RUNNING);
    }
    return new Promise<ToolResult>((resolve) => {
      const onAbort = () => {
        this.#write(socket, JSON.stringify({ token: this.#options.token, cancel: id } satisfies BridgeRequest));
        settle(errorResult("STOPPED_BY_USER", "the call was cancelled"));
      };
      const settle = (result: ToolResult) => {
        if (!this.#pending.delete(id)) return;
        signal?.removeEventListener("abort", onAbort);
        resolve(result);
      };
      this.#pending.set(id, settle);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#write(socket, line);
    });
  }

  close(): void {
    void this.#socket?.then((socket) => socket.destroy()).catch(() => {});
    this.#socket = undefined;
  }

  #write(socket: Socket, line: string): void {
    if (!socket.destroyed) socket.write(`${line}\n`);
  }

  #connected(): Promise<Socket> {
    this.#socket ??= new Promise<Socket>((resolve, reject) => {
      const socket = (this.#options.connect ?? ((path) => createConnection(path)))(this.#options.socketPath);
      const reader = new BridgeReplyReader(MAX_REPLY_BYTES);
      socket.once("connect", () => resolve(socket));
      socket.on("data", (chunk: Buffer | string) => {
        const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        let replies: BridgeReply[];
        try {
          replies = reader.push(buf);
        } catch {
          socket.destroy();
          return;
        }
        for (const reply of replies) {
          this.#pending.get(reply.id)?.(reply.result);
        }
      });
      socket.on("error", (error) => {
        reject(error);
        socket.destroy();
      });
      socket.on("close", () => {
        this.#socket = undefined;
        for (const settle of [...this.#pending.values()]) settle(errorResult("KLEIN_NOT_RUNNING", this.#options.notRunning ?? NOT_RUNNING));
      });
    });
    return this.#socket;
  }
}
