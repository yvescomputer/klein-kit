// The wire between the klein-computer MCP server (one per chat, spawned by
// Claude Code or Codex) and Klein's main process: newline-delimited JSON over
// a unix socket only the user can open (mode 0600 in a 0700 directory).
// Every call carries the chat's token, which Klein issued when it attached
// the server to that chat and revokes when the chat closes.
//
//   MCP server -> Klein   {"token", "id", "tool", "args"}     a tool call
//                         {"token", "cancel": id}              the agent gave up on it
//   Klein -> MCP server   {"id", "result": ToolResult}         always a result; failures have isError
//
// Klein enforces policy and approvals on its side; the MCP process only
// forwards. No Node imports, so the MCP server bundles this alone.

/** The MCP server's name: the agent sees its tools as mcp__klein-computer__<tool>. */
export const MCP_SERVER_NAME = "klein-computer";

/** Where the MCP server finds Klein's bridge socket (an absolute path). */
export const BRIDGE_SOCKET_ENV = "KLEIN_COMPUTER_SOCKET";
/** The chat's token. */
export const BRIDGE_TOKEN_ENV = "KLEIN_COMPUTER_TOKEN";

/** What a call with a token Klein no longer honours is told, unless its server says otherwise. */
export const ACCESS_ENDED =
  "this chat's access to Klein Computer has ended (the chat was closed or Klein restarted). Ask the user to start the chat again.";

/** A request line Klein accepts (a tool call's text, or a type_text payload, fits easily). */
export const MAX_REQUEST_BYTES = 1024 * 1024;
/** A reply line the MCP server accepts (a screenshot is a few hundred KiB of base64). */
export const MAX_REPLY_BYTES = 32 * 1024 * 1024;

/**
 * Typed failures, each with an actionable message for the model. They reach
 * the agent as a tool result with isError and text "<CODE>: <message>".
 */
export type ComputerErrorCode =
  | "BACKGROUND_UNSUPPORTED"
  | "STALE_ELEMENT"
  | "APP_DENIED"
  | "APP_BLOCKED"
  | "HANDOFF_REQUIRED"
  | "STOPPED_BY_USER"
  | "USER_HAS_CONTROL"
  | "MISSING_DEPENDENCY"
  | "KLEIN_NOT_RUNNING"
  | "DESKTOP_LIMIT"
  | "DESKTOP_PAUSED"
  | "NO_SUCH_APP"
  | "NO_SUCH_WINDOW"
  | "INVALID_ARGUMENT"
  | "UNKNOWN_TOOL"
  | "UNAUTHORIZED"
  | "DISABLED"
  | "READ_ONLY"
  | "TIMEOUT"
  /** macOS: an action took the user's focus, pointer or clipboard, so Klein stopped acting on that app until the user resumes. */
  | "APP_SUSPENDED"
  /** macOS: Klein Computer lacks Accessibility or Screen Recording. */
  | "PERMISSION_REQUIRED"
  /** The user's browser has no Klein extension connected. */
  | "BROWSER_NOT_CONNECTED"
  /** A browser tab that is gone, or is the user's own rather than the agent's. */
  | "NO_SUCH_TAB"
  /** The user said no to a website (in this chat, or in Settings). */
  | "SITE_DENIED"
  /** Nobody has allowed this app or site yet: the agent quotes the user's request for it, or calls again to ask them. */
  | "NOT_ALLOWED_YET"
  /** A website or page agents never use (a password vault, a browser page). */
  | "SITE_BLOCKED"
  | "FAILED";

export type ToolContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** An MCP CallToolResult. */
export interface ToolResult {
  content: ToolContent[];
  isError?: boolean;
}

export class ToolError extends Error {
  override name = "ToolError";
  constructor(
    readonly code: ComputerErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export function errorResult(code: ComputerErrorCode, message: string): ToolResult {
  return { content: [{ type: "text", text: `${code}: ${message}` }], isError: true };
}

/** A result whose text is `value` (JSON unless it already is a string), plus any images. */
export function textResult(value: unknown, images: Array<{ data: Buffer | string; mimeType: string }> = []): ToolResult {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return {
    content: [
      { type: "text", text },
      ...images.map(({ data, mimeType }) => ({
        type: "image" as const,
        data: typeof data === "string" ? data : data.toString("base64"),
        mimeType,
      })),
    ],
  };
}

/** What the model is told about a call larger than Klein takes; `over`: only known to be larger than `bytes`. */
export function tooLarge(bytes: number, over = false): string {
  const kib = (value: number) => `${Math.ceil(value / 1024)} KiB`;
  return `this call's arguments are too large (${over ? "over " : ""}${kib(bytes)}; Klein takes at most ${kib(MAX_REQUEST_BYTES)} per call). Send less at once, e.g. type a long text in several type_text calls.`;
}

/** The error code of a result produced by errorResult, if it is one. */
export function resultError(result: ToolResult): ComputerErrorCode | undefined {
  if (!result.isError) return undefined;
  const first = result.content[0];
  return first?.type === "text" ? (/^([A-Z_]+):/.exec(first.text)?.[1] as ComputerErrorCode | undefined) : undefined;
}

/** Magic leading byte for binary compressed bridge reply frames (never valid JSON). */
export const BRIDGE_BINARY_MAGIC = 0x00;
/** Binary frame kind: deflateRaw-compressed JSON BridgeReply. */
export const BRIDGE_FRAME_DEFLATE = 1;
/** Binary frame kind: deflateRaw-compressed JSON metadata + raw binary image attachments. */
export const BRIDGE_FRAME_BINARY_IMAGES = 2;

export interface BridgeCall {
  token: string;
  id: string;
  tool: string;
  args: Record<string, unknown>;
  /** Optional wire encoding supported by the client for replies. */
  enc?: "deflate";
}

export interface BridgeCancel {
  token: string;
  cancel: string;
}

export type BridgeRequest = BridgeCall | BridgeCancel;

export interface BridgeReply {
  id: string;
  result: ToolResult;
}

const ID = /^[A-Za-z0-9_.:-]{1,64}$/;
const TOOL = /^[a-z_]{1,64}$/;

/** Parses and checks one request line; throws a TypeError for anything malformed. */
export function parseBridgeRequest(line: string): BridgeRequest {
  const value = JSON.parse(line) as unknown;
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError("a request must be an object");
  const message = value as Record<string, unknown>;
  if (typeof message.token !== "string" || message.token.length === 0 || message.token.length > 256) {
    throw new TypeError("missing token");
  }
  if (message.cancel !== undefined) {
    if (typeof message.cancel !== "string" || !ID.test(message.cancel)) throw new TypeError("bad cancel id");
    return { token: message.token, cancel: message.cancel };
  }
  if (typeof message.id !== "string" || !ID.test(message.id)) throw new TypeError("bad id");
  if (typeof message.tool !== "string" || !TOOL.test(message.tool)) throw new TypeError("bad tool name");
  const args = message.args ?? {};
  if (args === null || typeof args !== "object" || Array.isArray(args)) throw new TypeError("args must be an object");
  const enc = message.enc === "deflate" ? "deflate" : undefined;
  return { token: message.token, id: message.id, tool: message.tool, args: args as Record<string, unknown>, ...(enc ? { enc } : {}) };
}

/** Parses one reply line; throws a TypeError for anything malformed. */
export function parseBridgeReply(line: string): BridgeReply {
  const value = JSON.parse(line) as Partial<BridgeReply> | null;
  if (value === null || typeof value !== "object" || typeof value.id !== "string") throw new TypeError("bad reply");
  const result = value.result;
  if (!result || !Array.isArray(result.content)) throw new TypeError("bad reply result");
  return { id: value.id, result };
}

/** The two ends of a line too long to keep: enough to find a JSON-RPC id, which a client puts first or last. */
export interface LongLine {
  head: string;
  tail: string;
}

const HEAD = 4096;
const TAIL = 256;

/**
 * Splits a byte stream into lines. A line longer than `maxBytes` (counted in
 * UTF-16 units, never more than its bytes) is never buffered whole, so a peer
 * that never sends a newline cannot make the other side buffer without
 * bound. Without `onTooLong` such a line is an error (RangeError). With it,
 * the line is skipped up to its newline and `onTooLong` gets its ends, so the
 * lines after it still arrive.
 */
export class LineSplitter {
  #chunks: string[] = [];
  #bufferedLen = 0;
  readonly #maxBytes: number;
  readonly #onTooLong: ((line: LongLine) => void) | undefined;
  /** The start of the line being skipped, while its newline has not come yet. */
  #skipping: LongLine | undefined;

  constructor(maxBytes: number, options: { onTooLong?: (line: LongLine) => void } = {}) {
    this.#maxBytes = maxBytes;
    this.#onTooLong = options.onTooLong;
  }

  /** The complete lines in `chunk` (plus what was buffered before it). */
  push(chunk: string): string[] {
    let pos = 0;
    const len = chunk.length;
    if (this.#skipping) {
      const end = chunk.indexOf("\n");
      if (end < 0) {
        this.#skipping.tail = appendTail(this.#skipping.tail, chunk);
        return [];
      }
      this.#skipping.tail = appendTail(this.#skipping.tail, chunk.slice(0, end));
      const line = this.#skipping;
      this.#skipping = undefined;
      this.#onTooLong?.(line);
      pos = end + 1;
    }
    const kept: string[] = [];
    while (pos < len) {
      const nl = chunk.indexOf("\n", pos);
      if (nl < 0) {
        const rem = pos === 0 ? chunk : chunk.slice(pos);
        if (this.#bufferedLen + rem.length > this.#maxBytes) {
          const start = this.#captureEnds(rem);
          this.#chunks.length = 0;
          this.#bufferedLen = 0;
          this.#tooLong(undefined);
          this.#skipping = start;
        } else if (rem.length > 0) {
          this.#chunks.push(rem);
          this.#bufferedLen += rem.length;
        }
        break;
      }
      const part = chunk.slice(pos, nl);
      const totalLen = this.#bufferedLen + part.length;
      if (totalLen > this.#maxBytes) {
        const ends = this.#captureEnds(part);
        this.#chunks.length = 0;
        this.#bufferedLen = 0;
        this.#tooLong(ends);
      } else {
        let line: string;
        if (this.#chunks.length === 0) {
          line = part;
        } else {
          if (part.length > 0) this.#chunks.push(part);
          line = this.#chunks.join("");
          this.#chunks.length = 0;
          this.#bufferedLen = 0;
        }
        if (line.length > 0 && line.trim().length > 0) kept.push(line);
      }
      pos = nl + 1;
    }
    return kept;
  }

  #captureEnds(extra: string): LongLine {
    let head = "";
    for (let i = 0; i < this.#chunks.length && head.length < HEAD; i++) {
      const c = this.#chunks[i]!;
      head += c.length <= HEAD - head.length ? c : c.slice(0, HEAD - head.length);
    }
    if (head.length < HEAD && extra.length > 0) {
      head += extra.length <= HEAD - head.length ? extra : extra.slice(0, HEAD - head.length);
    }

    let tail = extra.length >= TAIL ? extra.slice(-TAIL) : extra;
    for (let i = this.#chunks.length - 1; i >= 0 && tail.length < TAIL; i--) {
      const c = this.#chunks[i]!;
      const need = TAIL - tail.length;
      tail = (c.length <= need ? c : c.slice(-need)) + tail;
    }
    return { head, tail };
  }

  #tooLong(line: LongLine | undefined): void {
    if (!this.#onTooLong) {
      this.#chunks.length = 0;
      this.#bufferedLen = 0;
      throw new RangeError(`line longer than ${this.#maxBytes} bytes`);
    }
    // undefined: an unfinished line, reported once its newline comes.
    if (line) this.#onTooLong(line);
  }
}

function appendTail(current: string, added: string): string {
  if (added.length >= TAIL) return added.slice(-TAIL);
  if (current.length + added.length <= TAIL) return current + added;
  return (current + added).slice(-TAIL);
}
