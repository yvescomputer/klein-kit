// Klein's end of the bridge (see bridge-protocol.ts): a unix socket in
// $XDG_RUNTIME_DIR/klein (0700), itself 0600, that only accepts calls bearing
// a token Klein issued to one chat. The token decides which chat a call acts
// for; revoking it (the chat closed) ends that chat's calls in flight.

import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import {
  ACCESS_ENDED,
  BRIDGE_BINARY_MAGIC,
  BRIDGE_FRAME_BINARY_IMAGES,
  BRIDGE_FRAME_DEFLATE,
  errorResult,
  LineSplitter,
  MAX_REQUEST_BYTES,
  parseBridgeRequest,
} from "./bridge-protocol.js";
import type { BridgeReply, ToolResult } from "./bridge-protocol.js";
import { realRuntimeDir } from "./isolation.js";
import { bridgeSocketName, sweepBridgeSockets, type BridgeKind } from "./sweep.js";

/**
 * This Klein's bridge socket for one kind of server: $XDG_RUNTIME_DIR/klein/
 * <kind>-<pid>-<start time>.sock (computer for Klein Computer, threads for the
 * thread tools, visualize for Klein Visualizations, sites for Klein Sites). One per process, so a
 * second Klein (a development build, a test instance) never takes over
 * another's socket. Sockets of Klein processes that are gone are removed on
 * the way (see sweepBridgeSockets).
 */
export async function bridgeSocketPath(
  runtimeDir = realRuntimeDir(),
  pid = process.pid,
  kind: BridgeKind = "computer",
): Promise<string> {
  const dir = join(runtimeDir, "klein");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  await sweepBridgeSockets(dir);
  return join(dir, await bridgeSocketName(pid, "/proc", kind));
}

export interface BridgeServerOptions<T> {
  path: string;
  /** What a call with a revoked or unknown token is told (default ACCESS_ENDED). */
  ended?: string;
  /** Runs one tool call for the chat `binding` stands for; resolves with a result (errors included). */
  handle(binding: T, tool: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult>;
}

interface Issued<T> {
  binding: T;
  /** Calls in flight under this token, ended when it is revoked. */
  calls: Set<AbortController>;
}

const digest = (token: string) => createHash("sha256").update(token).digest("hex");
const COMPRESS_THRESHOLD = 1024;
const BINARY_IMAGE_THRESHOLD = 1024;

/**
 * Encodes a bridge reply for a client that advertised `enc: "deflate"`.
 * - Replies with large base64 images use binary image attachments (eliminating +33% base64 bloat) + deflateRaw metadata.
 * - Large text/JSON replies (>= 1 KiB) use a single deflateRaw binary frame (typically 10x-18x smaller).
 * - Small replies remain plain newline-delimited JSON.
 */
function encodeReply(message: BridgeReply, compress: boolean): string | Buffer {
  if (!compress) return `${JSON.stringify(message)}\n`;

  const content = message.result.content;
  let hasLargeImage = false;
  for (let i = 0; i < content.length; i++) {
    const item = content[i]!;
    if (item.type === "image" && item.data.length >= BINARY_IMAGE_THRESHOLD) {
      hasLargeImage = true;
      break;
    }
  }

  if (hasLargeImage) {
    const images: Buffer[] = [];
    const strippedContent = content.map((item) => {
      if (item.type === "image" && item.data.length >= BINARY_IMAGE_THRESHOLD) {
        const idx = images.length;
        images.push(Buffer.from(item.data, "base64"));
        return { type: "image", bin: idx, mimeType: item.mimeType };
      }
      return item;
    });
    const metaJson = JSON.stringify({
      id: message.id,
      result: { ...message.result, content: strippedContent },
    });
    const metaDeflated = deflateRawSync(Buffer.from(metaJson, "utf8"), { level: 4 });
    let totalBody = 4 + metaDeflated.length + 4;
    for (const img of images) totalBody += 4 + img.length;
    const frame = Buffer.allocUnsafe(6 + totalBody);
    frame[0] = BRIDGE_BINARY_MAGIC;
    frame[1] = BRIDGE_FRAME_BINARY_IMAGES;
    frame.writeUInt32BE(totalBody, 2);
    let offset = 6;
    frame.writeUInt32BE(metaDeflated.length, offset);
    offset += 4;
    metaDeflated.copy(frame, offset);
    offset += metaDeflated.length;
    frame.writeUInt32BE(images.length, offset);
    offset += 4;
    for (const img of images) {
      frame.writeUInt32BE(img.length, offset);
      offset += 4;
      img.copy(frame, offset);
      offset += img.length;
    }
    return frame;
  }

  const json = JSON.stringify(message);
  if (json.length >= COMPRESS_THRESHOLD) {
    const raw = Buffer.from(json, "utf8");
    const deflated = deflateRawSync(raw, { level: 4 });
    if (deflated.length + 6 < raw.length) {
      const frame = Buffer.allocUnsafe(6 + deflated.length);
      frame[0] = BRIDGE_BINARY_MAGIC;
      frame[1] = BRIDGE_FRAME_DEFLATE;
      frame.writeUInt32BE(deflated.length, 2);
      deflated.copy(frame, 6);
      return frame;
    }
  }
  return `${json}\n`;
}

export class BridgeServer<T> {
  readonly path: string;
  readonly #server: Server;
  readonly #handle: BridgeServerOptions<T>["handle"];
  readonly #ended: string;
  /** Keyed by the token's SHA-256, so lookups never compare secrets byte by byte. */
  readonly #tokens = new Map<string, Issued<T>>();
  readonly #sockets = new Set<Socket>();

  private constructor(options: BridgeServerOptions<T>, server: Server) {
    this.path = options.path;
    this.#server = server;
    this.#handle = options.handle;
    this.#ended = options.ended ?? ACCESS_ENDED;
    server.on("connection", (socket) => this.#serve(socket));
  }

  static async listen<T>(options: BridgeServerOptions<T>): Promise<BridgeServer<T>> {
    await rm(options.path, { force: true });
    const server = createServer();
    const bridge = new BridgeServer(options, server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.path, () => {
        server.off("error", reject);
        resolve();
      });
    });
    // The directory is already 0700; this is the second lock.
    await chmod(options.path, 0o600);
    server.unref();
    return bridge;
  }

  /** A new token for `binding` (one chat's MCP server). */
  issue(binding: T): string {
    const token = randomBytes(32).toString("base64url");
    this.#tokens.set(digest(token), { binding, calls: new Set() });
    return token;
  }

  /** Revokes a token and ends its calls in flight. */
  revoke(token: string): void {
    const key = digest(token);
    const issued = this.#tokens.get(key);
    this.#tokens.delete(key);
    for (const call of issued?.calls ?? []) call.abort();
  }

  /** Revokes every token whose binding matches. */
  revokeWhere(match: (binding: T) => boolean): void {
    for (const [key, issued] of [...this.#tokens]) {
      if (!match(issued.binding)) continue;
      this.#tokens.delete(key);
      for (const call of issued.calls) call.abort();
    }
  }

  bindings(): T[] {
    return [...this.#tokens.values()].map((issued) => issued.binding);
  }

  async close(): Promise<void> {
    this.revokeWhere(() => true);
    for (const socket of this.#sockets) socket.destroy();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
    await rm(this.path, { force: true });
  }

  #serve(socket: Socket): void {
    this.#sockets.add(socket);
    socket.setEncoding("utf8");
    const splitter = new LineSplitter(MAX_REQUEST_BYTES);
    // This connection's calls by id: the MCP server numbers them per connection.
    const calls = new Map<string, AbortController>();
    const reply = (message: BridgeReply, compress = false) => {
      if (!socket.destroyed) socket.write(encodeReply(message, compress));
    };
    socket.on("data", (chunk: string) => {
      let lines: string[];
      try {
        lines = splitter.push(chunk);
      } catch {
        socket.destroy();
        return;
      }
      for (const line of lines) {
        let request;
        try {
          request = parseBridgeRequest(line);
        } catch {
          // Not a client of ours; nothing worth answering.
          socket.destroy();
          return;
        }
        const issued = this.#tokens.get(digest(request.token));
        if ("cancel" in request) {
          if (issued) calls.get(request.cancel)?.abort();
          continue;
        }
        const compress = request.enc === "deflate";
        if (!issued) {
          reply(
            {
              id: request.id,
              result: errorResult("UNAUTHORIZED", this.#ended),
            },
            compress,
          );
          continue;
        }
        if (calls.has(request.id)) continue;
        const controller = new AbortController();
        calls.set(request.id, controller);
        issued.calls.add(controller);
        void this.#handle(issued.binding, request.tool, request.args, controller.signal)
          .catch((error: unknown) => errorResult("FAILED", error instanceof Error ? error.message : String(error)))
          .then((result) => {
            calls.delete(request.id);
            issued.calls.delete(controller);
            reply({ id: request.id, result }, compress);
          });
      }
    });
    const end = () => {
      this.#sockets.delete(socket);
      // The MCP server went away (its agent ended): nobody waits for these any more.
      for (const call of calls.values()) call.abort();
      calls.clear();
    };
    socket.on("close", end);
    socket.on("error", () => socket.destroy());
  }
}
