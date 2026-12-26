// The klein-computer MCP server inside Klein, over MCP's Streamable HTTP
// transport on the loopback interface: how agents reach Klein Computer on
// macOS. There Klein.app ships with Electron's RunAsNode fuse off (so nothing
// can turn it into a Node shell that passes the helper's launcher check), so
// Klein's binary cannot run computer-mcp.mjs for an agent as it does on Linux.
// Claude Code and Codex speak this transport themselves, so Klein serves the
// tools in-process: one URL per chat, http://127.0.0.1:<port>/mcp/<token>,
// the token standing for that chat as a bridge token does (see bridge.ts).
//
// Only what a local agent sends is answered: a POST of JSON to a token's
// path, with Host 127.0.0.1:<port> (no DNS rebinding) and no Origin (no web
// page), and, with `peer` (Klein on macOS: peer.ts), over a connection whose
// client is the agent that token was issued to, or a process it started. The
// token is in the agent's argv, which any process of the user's can read;
// Klein Computer's macOS permissions must not go to whichever one does. A
// call's answer comes as a server-sent event when the client takes them,
// after a comment every 15 s, so a card waiting minutes for the user does not
// run into the client's timeouts; otherwise as plain JSON. A client that goes
// away ends its calls in flight.

import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { brotliCompressSync, constants as zlibConstants, deflateSync, gzipSync } from "node:zlib";
import { ACCESS_ENDED, errorResult, MAX_REQUEST_BYTES } from "./bridge-protocol.js";
import type { ToolResult } from "./bridge-protocol.js";
import { McpServer } from "./mcp.js";
import type { JsonRpcId, JsonRpcResponse } from "./mcp.js";
import type { ToolDefinition } from "./tools.js";

/** The largest body read: a call is held to MAX_REQUEST_BYTES, with room for the JSON-RPC envelope. */
export const MAX_HTTP_BODY = 2 * MAX_REQUEST_BYTES;

export interface McpHttpServerOptions<T> {
  name: string;
  version: string;
  instructions?: string;
  tools: readonly ToolDefinition<string>[];
  /** Runs one tool call for the chat `binding` stands for; resolves with a result (errors included). */
  handle(binding: T, tool: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult>;
  /** What a call with a revoked or unknown token is told (default ACCESS_ENDED). */
  ended?: string;
  /** Default 0: a free port. */
  port?: number;
  /** How often a waiting event stream gets a comment (default 15 s). */
  keepAliveMs?: number;
  /** Whether a connection's client may use the token `binding` stands for (asked once per connection and token), e.g. startedBy(). */
  peer?: (socket: Socket, binding: T) => Promise<boolean>;
}

interface Issued<T> {
  binding: T;
  server: McpServer;
}

const TOKEN_PATH = /^\/mcp\/([A-Za-z0-9_-]{43})$/;
const digest = (token: string) => createHash("sha256").update(token).digest("hex");

/** The request ids in a message or batch: the calls an answer is owed for. */
function requestIds(message: unknown): JsonRpcId[] {
  const entries = Array.isArray(message) ? message : [message];
  return entries.flatMap((entry) => {
    if (entry === null || typeof entry !== "object" || !("method" in entry)) return [];
    const id = (entry as { id?: unknown }).id;
    return typeof id === "string" || (typeof id === "number" && Number.isFinite(id)) ? [id] : [];
  });
}

export class McpHttpServer<T> {
  readonly #options: McpHttpServerOptions<T>;
  readonly #server: Server;
  /** Keyed by the token's SHA-256, so lookups never compare secrets byte by byte. */
  readonly #tokens = new Map<string, Issued<T>>();
  readonly #sockets = new Set<Socket>();
  /** Each connection's `peer` approvals, by token digest. */
  readonly #peers = new WeakMap<Socket, Map<string, Promise<boolean>>>();
  /** Answers every call of a token that is no longer valid. */
  readonly #revoked: McpServer;
  #port = 0;
  #hostIpv4 = "";
  #hostLocalhost = "";

  private constructor(options: McpHttpServerOptions<T>, server: Server) {
    this.#options = options;
    this.#server = server;
    this.#revoked = this.#mcp(() =>
      Promise.resolve(
        errorResult("UNAUTHORIZED", options.ended ?? ACCESS_ENDED),
      ),
    );
    server.on("request", (request: IncomingMessage, response: ServerResponse) => void this.#serve(request, response));
    server.on("connection", (socket: Socket) => {
      this.#sockets.add(socket);
      socket.once("close", () => this.#sockets.delete(socket));
    });
  }

  static async listen<T>(options: McpHttpServerOptions<T>): Promise<McpHttpServer<T>> {
    const server = createServer();
    // Only the request itself is timed; an answer may take as long as the user does.
    server.requestTimeout = 30_000;
    server.headersTimeout = 10_000;
    const http = new McpHttpServer(options, server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.port ?? 0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    http.#port = (server.address() as AddressInfo).port;
    http.#hostIpv4 = `127.0.0.1:${http.#port}`;
    http.#hostLocalhost = `localhost:${http.#port}`;
    server.unref();
    return http;
  }

  get port(): number {
    return this.#port;
  }

  /** The URL an agent's MCP config names for `token`. */
  url(token: string): string {
    return `http://127.0.0.1:${this.#port}/mcp/${token}`;
  }

  /** A new token for `binding` (one chat's MCP server). */
  issue(binding: T): string {
    const token = randomBytes(32).toString("base64url");
    this.#tokens.set(digest(token), { binding, server: this.#mcp((tool, args, signal) => this.#options.handle(binding, tool, args, signal)) });
    return token;
  }

  /** Revokes a token and ends its calls in flight. */
  revoke(token: string): void {
    const key = digest(token);
    const issued = this.#tokens.get(key);
    this.#tokens.delete(key);
    issued?.server.abortAll();
  }

  bindings(): T[] {
    return [...this.#tokens.values()].map((issued) => issued.binding);
  }

  async close(): Promise<void> {
    for (const issued of this.#tokens.values()) issued.server.abortAll();
    this.#tokens.clear();
    for (const socket of this.#sockets) socket.destroy();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  #peerAllowed(socket: Socket, key: string, binding: T): Promise<boolean> {
    const check = this.#options.peer;
    if (!check) return Promise.resolve(true);
    let answers = this.#peers.get(socket);
    if (!answers) {
      answers = new Map();
      this.#peers.set(socket, answers);
    }
    let allowed = answers.get(key);
    if (!allowed) {
      // A refusal is asked again next time: the token's agent may not have been known yet.
      allowed = check(socket, binding)
        .catch(() => false)
        .then((ok) => {
          if (!ok) answers.delete(key);
          return ok;
        });
      answers.set(key, allowed);
    }
    return allowed;
  }

  #mcp(call: (tool: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<ToolResult>): McpServer {
    return new McpServer({
      name: this.#options.name,
      version: this.#options.version,
      ...(this.#options.instructions !== undefined ? { instructions: this.#options.instructions } : {}),
      tools: this.#options.tools,
      call,
      // Answers go into each request's own response (McpServer.respond).
      send: () => {},
    });
  }

  async #serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const refuse = (status: number, text: string, headers: Record<string, string> = {}) => {
      if (!response.headersSent) response.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", ...headers });
      response.end(`${text}\n`);
      request.resume();
    };
    // A web page can reach a loopback port too: it always sends an Origin, and
    // a DNS rebinding one names its own host.
    const host = request.headers.host;
    if (host !== this.#hostIpv4 && host !== this.#hostLocalhost) return refuse(403, "Forbidden");
    if (request.headers.origin !== undefined) return refuse(403, "Forbidden");
    const path = TOKEN_PATH.exec(request.url ?? "");
    if (!path) return refuse(404, "Not found");
    // GET would open a stream for messages from the server, which this one never sends.
    if (request.method !== "POST") return refuse(405, "Method not allowed", { Allow: "POST" });
    if (!/^application\/json\b/i.test(request.headers["content-type"] ?? "")) return refuse(415, "Send application/json");
    const key = digest(path[1]!);
    const issued = this.#tokens.get(key);
    // A token no longer valid only ever hears so; a valid one serves only its own agent.
    if (issued && !(await this.#peerAllowed(request.socket, key, issued.binding))) {
      return refuse(403, `Forbidden: ${this.#options.name} serves this chat's tools only to the agent Klein started for it`);
    }
    const server = issued?.server ?? this.#revoked;

    let body: string;
    try {
      body = await readBody(request, MAX_HTTP_BODY);
    } catch {
      return refuse(413, "Request too large");
    }
    let message: unknown;
    try {
      message = JSON.parse(body);
    } catch {
      return json(response, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    }

    const ids = requestIds(message);
    if (ids.length === 0) {
      // Notifications (initialized, cancelled) and responses: accepted, nothing to answer.
      await server.respond(message);
      response.writeHead(202).end();
      return;
    }
    let answered = false;
    // The agent went away (its session ended, or it gave up on the call): its calls end too.
    response.once("close", () => {
      if (!answered) for (const id of ids) server.cancel(id);
    });
    const stream = /\btext\/event-stream\b/i.test(request.headers.accept ?? "");
    let keepAlive: NodeJS.Timeout | undefined;
    if (stream) {
      response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      response.flushHeaders();
      keepAlive = setInterval(() => response.write(": waiting\n\n"), this.#options.keepAliveMs ?? 15_000);
    }
    let answer: JsonRpcResponse | JsonRpcResponse[] | undefined;
    try {
      answer = await server.respond(message);
    } finally {
      clearInterval(keepAlive);
      answered = true;
    }
    if (response.destroyed) return;
    if (!stream) {
      if (answer === undefined) response.writeHead(202).end();
      else json(response, 200, answer, request.headers["accept-encoding"]);
      return;
    }
    if (answer !== undefined) response.write(`event: message\ndata: ${JSON.stringify(answer)}\n\n`);
    response.end();
  }
}

const HTTP_COMPRESS_THRESHOLD = 1024;
const BROTLI_OPTS = { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } };

function chooseEncoding(acceptEncoding: string | string[] | undefined): "br" | "gzip" | "deflate" | undefined {
  if (!acceptEncoding) return undefined;
  const header = Array.isArray(acceptEncoding) ? acceptEncoding.join(",") : acceptEncoding;
  if (/\bbr\b/i.test(header)) return "br";
  if (/\bgzip\b/i.test(header)) return "gzip";
  if (/\bdeflate\b/i.test(header)) return "deflate";
  return undefined;
}

function json(response: ServerResponse, status: number, value: unknown, acceptEncoding?: string | string[]): void {
  const text = JSON.stringify(value);
  const raw = Buffer.from(text, "utf8");
  const encoding = raw.byteLength >= HTTP_COMPRESS_THRESHOLD ? chooseEncoding(acceptEncoding) : undefined;
  if (encoding) {
    const compressed =
      encoding === "br"
        ? brotliCompressSync(raw, BROTLI_OPTS)
        : encoding === "gzip"
          ? gzipSync(raw, { level: 4 })
          : deflateSync(raw, { level: 4 });
    if (compressed.byteLength < raw.byteLength) {
      response.writeHead(status, {
        "Content-Type": "application/json",
        "Content-Encoding": encoding,
        Vary: "Accept-Encoding",
        "Content-Length": compressed.byteLength,
      });
      response.end(compressed);
      return;
    }
  }
  response.writeHead(status, { "Content-Type": "application/json", "Content-Length": raw.byteLength });
  response.end(raw);
}

function readBody(request: IncomingMessage, max: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > max) {
        request.removeAllListeners("data");
        reject(new Error("too large"));
        return;
      }
      chunks.push(chunk);
    });
    request.once("end", () => {
      if (chunks.length === 0) resolve("");
      else if (chunks.length === 1) resolve(chunks[0]!.toString("utf8"));
      else resolve(Buffer.concat(chunks, size).toString("utf8"));
    });
    request.once("error", reject);
  });
}
