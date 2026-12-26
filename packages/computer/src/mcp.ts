// A minimal MCP server: the stdio JSON-RPC that Claude Code and Codex speak to
// their MCP servers, enough for a tools-only server. initialize, ping,
// tools/list, tools/call (text and image content) and
// notifications/cancelled; anything else is "method not found". Messages are
// one JSON object per line. No Node imports and no dependencies: it is
// bundled into Klein's computer-mcp.mjs, which forwards every call to Klein.

import { errorResult, tooLarge } from "./bridge-protocol.js";
import type { LongLine, ToolResult } from "./bridge-protocol.js";
import type { ToolDefinition } from "./tools.js";

/** Newest first; the client's version is echoed when it is one of these. */
export const MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;

// JSON-RPC error codes.
export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;

export type JsonRpcId = string | number;

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: JsonRpcId | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export interface McpServerOptions {
  name: string;
  version: string;
  instructions?: string;
  tools: readonly ToolDefinition<string>[];
  /** Runs a tool; it should resolve with an error result rather than throw. */
  call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult>;
  /** Writes one message (a response or a batch of them). */
  send(message: JsonRpcResponse | JsonRpcResponse[]): void;
}

const isId = (value: unknown): value is JsonRpcId =>
  typeof value === "string" || (typeof value === "number" && Number.isFinite(value));

/** Strip redundant validation bounds & `additionalProperties: false` from wire schemas (parsers enforce all bounds). */
function compactWireSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "additionalProperties" && value === false) continue;
    if (key === "maxLength" || key === "maxItems" || key === "minimum" || key === "maximum") continue;
    if (key === "properties" && value !== null && typeof value === "object" && !Array.isArray(value)) {
      const props: Record<string, unknown> = {};
      for (const [propKey, propVal] of Object.entries(value as Record<string, unknown>)) {
        props[propKey] =
          propVal !== null && typeof propVal === "object" && !Array.isArray(propVal)
            ? compactWireSchema(propVal as Record<string, unknown>)
            : propVal;
      }
      out[key] = props;
    } else if (key === "items" && value !== null && typeof value === "object" && !Array.isArray(value)) {
      out[key] = compactWireSchema(value as Record<string, unknown>);
    } else {
      out[key] = value;
    }
  }
  return out;
}

export class McpServer {
  readonly #options: McpServerOptions;
  readonly #toolNames: Set<string>;
  readonly #toolsList: Array<{
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    annotations: ToolDefinition<string>["annotations"] & { title: string };
  }>;
  /** Calls in flight, by request id, so notifications/cancelled can end them. */
  readonly #inflight = new Map<string, AbortController>();
  #protocolVersion: string = MCP_PROTOCOL_VERSIONS[0];

  constructor(options: McpServerOptions) {
    this.#options = options;
    this.#toolNames = new Set(options.tools.map((tool) => tool.name));
    this.#toolsList = options.tools.map(({ name, title, description, inputSchema, annotations }) => ({
      name,
      description,
      inputSchema: compactWireSchema(inputSchema as unknown as Record<string, unknown>),
      // Omit false boolean hints & duplicate top-level title on the wire to save tokens; keep annotations.title and active (true) hints.
      annotations: {
        title,
        ...(annotations.readOnlyHint ? { readOnlyHint: true } : {}),
        ...(annotations.destructiveHint ? { destructiveHint: true } : {}),
        ...(annotations.idempotentHint ? { idempotentHint: true } : {}),
        ...(annotations.openWorldHint ? { openWorldHint: true } : {}),
      },
    }));
  }

  get protocolVersion(): string {
    return this.#protocolVersion;
  }

  /** One line from the client. */
  receive(line: string): Promise<void> {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.#options.send(errorResponse(null, PARSE_ERROR, "Parse error"));
      return Promise.resolve();
    }
    return this.handle(message);
  }

  /** One parsed message, or a batch of them (answered with one array). */
  async handle(message: unknown): Promise<void> {
    const response = await this.respond(message);
    if (response) this.#options.send(response);
  }

  /**
   * The answer to one parsed message or batch, instead of sending it: an
   * HTTP transport writes it into the request's own response. Undefined for
   * notifications and cancelled calls.
   */
  async respond(message: unknown): Promise<JsonRpcResponse | JsonRpcResponse[] | undefined> {
    if (Array.isArray(message)) {
      if (message.length === 0) return errorResponse(null, INVALID_REQUEST, "Empty batch");
      const responses = (await Promise.all(message.map((entry) => this.#dispatch(entry)))).filter(
        (response): response is JsonRpcResponse => response !== undefined,
      );
      return responses.length > 0 ? responses : undefined;
    }
    return this.#dispatch(message);
  }

  /** Ends the call with this request id, as notifications/cancelled would (its client went away). */
  cancel(id: JsonRpcId): void {
    const key = String(id);
    this.#inflight.get(key)?.abort();
    this.#inflight.delete(key);
  }

  /**
   * A line too long to read (see LineSplitter). It is answered when its id
   * can be found at either end, where clients put it, so the agent's call
   * fails with a reason instead of waiting out its timeout.
   */
  tooLong(line: LongLine, maxBytes: number): void {
    const id = longLineId(line);
    if (id === undefined) return;
    this.#options.send(
      /"method"\s*:\s*"tools\/call"/.test(line.head)
        ? okResponse(id, errorResult("INVALID_ARGUMENT", tooLarge(maxBytes, true)))
        : errorResponse(id, INVALID_REQUEST, "Request too large"),
    );
  }

  /** Ends every call in flight (the client went away). */
  abortAll(): void {
    for (const controller of this.#inflight.values()) controller.abort();
    this.#inflight.clear();
  }

  async #dispatch(message: unknown): Promise<JsonRpcResponse | undefined> {
    if (message === null || typeof message !== "object") return errorResponse(null, INVALID_REQUEST, "Invalid request");
    const { jsonrpc, id, method, params } = message as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
    // A response to a request of ours: this server sends none.
    if (method === undefined && ("result" in message || "error" in message)) return undefined;
    const requestId = isId(id) ? id : null;
    if (jsonrpc !== "2.0" || typeof method !== "string") return errorResponse(requestId, INVALID_REQUEST, "Invalid request");
    const notification = id === undefined;
    if (!notification && requestId === null) return errorResponse(null, INVALID_REQUEST, "Invalid request id");
    const p = params !== null && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};

    if (notification) {
      if (method === "notifications/cancelled" && isId(p.requestId)) {
        const key = String(p.requestId);
        this.#inflight.get(key)?.abort();
        this.#inflight.delete(key);
      }
      // notifications/initialized and anything else: nothing to do.
      return undefined;
    }

    switch (method) {
      case "initialize": {
        const requested = typeof p.protocolVersion === "string" ? p.protocolVersion : undefined;
        this.#protocolVersion =
          requested && (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested) ? requested : MCP_PROTOCOL_VERSIONS[0];
        return okResponse(requestId!, {
          protocolVersion: this.#protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: this.#options.name, version: this.#options.version },
          ...(this.#options.instructions ? { instructions: this.#options.instructions } : {}),
        });
      }
      case "ping":
        return okResponse(requestId!, {});
      case "tools/list":
        return okResponse(requestId!, { tools: this.#toolsList });
      case "tools/call":
        return this.#call(requestId!, p);
      default:
        return errorResponse(requestId, METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  }

  async #call(id: JsonRpcId, params: Record<string, unknown>): Promise<JsonRpcResponse | undefined> {
    const name = params.name;
    if (typeof name !== "string" || !this.#toolNames.has(name)) {
      return errorResponse(id, INVALID_PARAMS, `Unknown tool: ${typeof name === "string" ? name : "(none)"}`);
    }
    const args = params.arguments ?? {};
    if (args === null || typeof args !== "object" || Array.isArray(args)) {
      return errorResponse(id, INVALID_PARAMS, "arguments must be an object");
    }
    const key = String(id);
    const controller = new AbortController();
    this.#inflight.set(key, controller);
    try {
      const result = await this.#options.call(name, args as Record<string, unknown>, controller.signal);
      // A cancelled request gets no response (MCP cancellation).
      if (controller.signal.aborted) return undefined;
      return okResponse(id, result);
    } catch (error) {
      if (controller.signal.aborted) return undefined;
      return okResponse(id, {
        content: [{ type: "text", text: `FAILED: ${error instanceof Error ? error.message : String(error)}` }],
        isError: true,
      } satisfies ToolResult);
    } finally {
      if (this.#inflight.get(key) === controller) this.#inflight.delete(key);
    }
  }
}

const ID_VALUE = String.raw`("(?:[^"\\]|\\.){1,64}"|-?\d{1,15})`;
/** The id as the first key, or the second after "jsonrpc". */
const ID_FIRST = new RegExp(String.raw`^\s*\{\s*(?:"jsonrpc"\s*:\s*"2\.0"\s*,\s*)?"id"\s*:\s*${ID_VALUE}\s*,`);
/** The id as the last key of the message (the MCP TypeScript SDK puts it after the params). */
const ID_LAST = new RegExp(String.raw`"id"\s*:\s*${ID_VALUE}\s*\}\s*$`);

function longLineId(line: LongLine): JsonRpcId | undefined {
  const literal = ID_FIRST.exec(line.head)?.[1] ?? ID_LAST.exec(line.tail)?.[1];
  if (literal === undefined) return undefined;
  try {
    const id = JSON.parse(literal) as unknown;
    return isId(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

function okResponse(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

function errorResponse(id: JsonRpcId | null, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}
