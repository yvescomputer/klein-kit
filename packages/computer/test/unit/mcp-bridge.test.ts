import { createConnection } from "node:net";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { BridgeClient } from "../../src/bridge-client.js";
import { errorResult, LineSplitter, MAX_REQUEST_BYTES, parseBridgeRequest, resultError, textResult } from "../../src/bridge-protocol.js";
import type { LongLine } from "../../src/bridge-protocol.js";
import type { ToolResult } from "../../src/bridge-protocol.js";
import { BridgeServer, bridgeSocketPath } from "../../src/bridge.js";
import type { BridgeServerOptions } from "../../src/bridge.js";
import { bridgeSocketName } from "../../src/sweep.js";
import { INVALID_PARAMS, INVALID_REQUEST, McpServer, METHOD_NOT_FOUND, PARSE_ERROR } from "../../src/mcp.js";
import type { JsonRpcResponse } from "../../src/mcp.js";
import { MAX_CLIENT_LINE, runStdioServer } from "../../src/mcp-server.js";
import { TOOLS } from "../../src/tools.js";

const posix = process.platform !== "win32";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function tempDir(): Promise<string> {
  // Short: it holds a unix socket.
  const dir = await mkdtemp(join(tmpdir(), "kb-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function mcp(call?: McpServerCall) {
  const sent: Array<JsonRpcResponse | JsonRpcResponse[]> = [];
  const server = new McpServer({
    name: "klein-computer",
    version: "1.2.3",
    instructions: "be careful",
    tools: TOOLS,
    call: call ?? (async (name, args) => textResult({ name, args })),
    send: (message) => sent.push(message),
  });
  return { server, sent };
}
type McpServerCall = ConstructorParameters<typeof McpServer>[0]["call"];

const request = (id: number | string, method: string, params?: unknown) => ({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });

describe("MCP framing", () => {
  it("initializes with the client's protocol version when it knows it, else its newest", async () => {
    const { server, sent } = mcp();
    await server.handle(request(1, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "claude" } }));
    expect(sent.pop()).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "klein-computer", version: "1.2.3" },
        instructions: "be careful",
      },
    });
    await server.handle(request(2, "initialize", { protocolVersion: "1999-01-01" }));
    expect((sent.pop() as JsonRpcResponse).result).toMatchObject({ protocolVersion: "2025-06-18" });
  });

  it("lists the tools with their schemas and annotations", async () => {
    const { server, sent } = mcp();
    await server.handle(request("a", "tools/list"));
    const { tools } = (sent.pop() as JsonRpcResponse).result as { tools: Array<{ name: string; inputSchema: unknown; annotations: { title: string } }> };
    expect(tools.map((tool) => tool.name)).toEqual(TOOLS.map((tool) => tool.name));
    expect(tools.find((tool) => tool.name === "get_window_state")?.annotations).toMatchObject({ title: "Get window state", readOnlyHint: true });
    expect(tools.every((tool) => (tool.inputSchema as { type: string }).type === "object")).toBe(true);
  });

  it("forwards tools/call and returns text and image content", async () => {
    const { server, sent } = mcp(async (name, args) => textResult({ name, args }, [{ data: Buffer.from("jpeg"), mimeType: "image/jpeg" }]));
    await server.handle(request(7, "tools/call", { name: "get_window_state", arguments: { window: "a1:1" } }));
    expect(sent.pop()).toEqual({
      jsonrpc: "2.0",
      id: 7,
      result: {
        content: [
          { type: "text", text: '{"name":"get_window_state","args":{"window":"a1:1"}}' },
          { type: "image", data: Buffer.from("jpeg").toString("base64"), mimeType: "image/jpeg" },
        ],
      },
    });
  });

  it("turns a throwing tool into an error result, and refuses unknown tools as a protocol error", async () => {
    const { server, sent } = mcp(async () => {
      throw new Error("boom");
    });
    await server.handle(request(1, "tools/call", { name: "click", arguments: {} }));
    expect((sent.pop() as JsonRpcResponse).result).toEqual({ content: [{ type: "text", text: "FAILED: boom" }], isError: true });
    await server.handle(request(2, "tools/call", { name: "rm_rf" }));
    expect((sent.pop() as JsonRpcResponse).error).toEqual({ code: INVALID_PARAMS, message: "Unknown tool: rm_rf" });
    await server.handle(request(3, "tools/call", { name: "click", arguments: [1] }));
    expect((sent.pop() as JsonRpcResponse).error?.code).toBe(INVALID_PARAMS);
  });

  it("answers bad input with JSON-RPC errors and notifications with nothing", async () => {
    const { server, sent } = mcp();
    await server.receive("{not json");
    expect(sent.pop()).toEqual({ jsonrpc: "2.0", id: null, error: { code: PARSE_ERROR, message: "Parse error" } });
    await server.handle({ id: 1, method: "ping" });
    expect((sent.pop() as JsonRpcResponse).error?.code).toBe(INVALID_REQUEST);
    await server.handle(request(2, "resources/list"));
    expect((sent.pop() as JsonRpcResponse).error?.code).toBe(METHOD_NOT_FOUND);
    await server.handle(request(3, "ping"));
    expect(sent.pop()).toEqual({ jsonrpc: "2.0", id: 3, result: {} });
    await server.handle({ jsonrpc: "2.0", method: "notifications/initialized" });
    await server.handle({ jsonrpc: "2.0", id: 9, result: {} });
    await server.handle({ jsonrpc: "2.0", method: "some/unknown/notification" });
    expect(sent).toEqual([]);
  });

  it("answers a batch with one array, leaving out its notifications", async () => {
    const { server, sent } = mcp();
    await server.handle([request(1, "ping"), { jsonrpc: "2.0", method: "notifications/initialized" }, request(2, "ping")]);
    expect(sent).toEqual([
      [
        { jsonrpc: "2.0", id: 1, result: {} },
        { jsonrpc: "2.0", id: 2, result: {} },
      ],
    ]);
    await server.handle([]);
    expect((sent.pop() as JsonRpcResponse).error?.code).toBe(INVALID_REQUEST);
  });

  it("aborts a call on notifications/cancelled and sends no response for it", async () => {
    let seen: AbortSignal | undefined;
    const { server, sent } = mcp(
      (_name, _args, signal) =>
        new Promise<ToolResult>((resolve) => {
          seen = signal;
          signal.addEventListener("abort", () => resolve(errorResult("STOPPED_BY_USER", "cancelled")));
        }),
    );
    const call = server.handle(request(5, "tools/call", { name: "wait", arguments: { ms: 5000 } }));
    await server.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 5, reason: "user" } });
    await call;
    expect(seen?.aborted).toBe(true);
    expect(sent).toEqual([]);
  });
});

describe("bridge socket", () => {
  it.skipIf(!posix)("lives in a 0700 dir, is 0600, and sweeps sockets of Klein processes that are gone", async () => {
    const runtime = await tempDir();
    await mkdir(join(runtime, "klein"), { recursive: true, mode: 0o755 });
    const parent = await bridgeSocketName(process.ppid);
    await writeFile(join(runtime, "klein", "computer-999999999.sock"), "");
    await writeFile(join(runtime, "klein", "computer-999999999-1.sock"), "");
    // A live pid, but not the process that made the socket.
    await writeFile(join(runtime, "klein", `computer-${process.ppid}-1.sock`), "");
    await writeFile(join(runtime, "klein", parent), "");
    const path = await bridgeSocketPath(runtime);
    expect(path).toBe(join(runtime, "klein", await bridgeSocketName()));
    // Pinned to its start time where /proc tells it (Linux, where Klein Computer runs).
    expect(path).toMatch(new RegExp(`computer-${process.pid}${process.platform === "linux" ? "-\\d+" : ""}\\.sock$`));
    expect((await stat(join(runtime, "klein"))).mode & 0o777).toBe(0o700);
    for (const gone of ["computer-999999999.sock", "computer-999999999-1.sock", `computer-${process.ppid}-1.sock`]) {
      await expect(stat(join(runtime, "klein", gone)), gone).rejects.toThrow();
    }
    // A live Klein's socket stays.
    expect((await stat(join(runtime, "klein", parent))).isFile()).toBe(true);
    const bridge = await BridgeServer.listen({ path, handle: async () => textResult("ok") });
    cleanups.push(() => bridge.close());
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });
});

async function startBridge(handle: BridgeServerOptions<{ chatId: string }>["handle"]) {
  const path = await bridgeSocketPath(await tempDir());
  const bridge = await BridgeServer.listen<{ chatId: string }>({ path, handle });
  cleanups.push(() => bridge.close());
  return bridge;
}

describe.skipIf(!posix)("bridge auth", () => {
  it("runs a call for the chat its token stands for", async () => {
    const seen: Array<[string, string, unknown]> = [];
    const bridge = await startBridge(async (binding, tool, args) => {
      seen.push([binding.chatId, tool, args]);
      return textResult("done");
    });
    const one = new BridgeClient({ socketPath: bridge.path, token: bridge.issue({ chatId: "chat-1" }) });
    const two = new BridgeClient({ socketPath: bridge.path, token: bridge.issue({ chatId: "chat-2" }) });
    cleanups.push(() => one.close(), () => two.close());
    expect(await one.call("computer_status", {})).toEqual(textResult("done"));
    expect(await two.call("click", { x: 1 })).toEqual(textResult("done"));
    expect(seen).toEqual([
      ["chat-1", "computer_status", {}],
      ["chat-2", "click", { x: 1 }],
    ]);
  });

  it("refuses unknown and revoked tokens, and ends a revoked token's calls in flight", async () => {
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    const bridge = await startBridge(
      (_binding, tool, _args, signal) =>
        new Promise<ToolResult>((resolve) => {
          if (tool !== "wait") return resolve(textResult("ok"));
          started();
          signal.addEventListener("abort", () => resolve(errorResult("STOPPED_BY_USER", "revoked")));
        }),
    );
    const stranger = new BridgeClient({ socketPath: bridge.path, token: "guessed" });
    cleanups.push(() => stranger.close());
    expect(resultError(await stranger.call("computer_status", {}))).toBe("UNAUTHORIZED");

    const token = bridge.issue({ chatId: "c" });
    const client = new BridgeClient({ socketPath: bridge.path, token });
    cleanups.push(() => client.close());
    const waiting = client.call("wait", { ms: 10_000 });
    await running;
    bridge.revoke(token);
    expect(resultError(await waiting)).toBe("STOPPED_BY_USER");
    expect(resultError(await client.call("computer_status", {}))).toBe("UNAUTHORIZED");
    expect(bridge.bindings()).toEqual([]);
  });

  it("passes a cancel through to the call and drops the connection on garbage", async () => {
    let aborted = false;
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    const bridge = await startBridge(
      (_binding, _tool, _args, signal) =>
        new Promise<ToolResult>((resolve) => {
          started();
          signal.addEventListener("abort", () => {
            aborted = true;
            resolve(errorResult("STOPPED_BY_USER", "cancelled"));
          });
        }),
    );
    const client = new BridgeClient({ socketPath: bridge.path, token: bridge.issue({ chatId: "c" }) });
    cleanups.push(() => client.close());
    const controller = new AbortController();
    const call = client.call("wait", {}, controller.signal);
    await running;
    controller.abort();
    expect(resultError(await call)).toBe("STOPPED_BY_USER");
    await expect.poll(() => aborted).toBe(true);

    const raw = createConnection(bridge.path);
    const closed = new Promise<void>((resolve) => raw.once("close", () => resolve()));
    raw.write("this is not json\n");
    await closed;

    const flood = createConnection(bridge.path);
    const floodClosed = new Promise<void>((resolve) => flood.once("close", () => resolve()));
    flood.on("error", () => {});
    flood.write("x".repeat(1024 * 1024 + 10));
    await floodClosed;
  });

  it("says Klein is not running when there is no bridge, or when it goes away mid-call", async () => {
    const dir = await tempDir();
    const nobody = new BridgeClient({ socketPath: join(dir, "nothing.sock"), token: "t" });
    expect(resultError(await nobody.call("computer_status", {}))).toBe("KLEIN_NOT_RUNNING");

    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    const bridge = await startBridge(() => {
      started();
      return new Promise<ToolResult>(() => {});
    });
    const client = new BridgeClient({ socketPath: bridge.path, token: bridge.issue({ chatId: "c" }) });
    cleanups.push(() => client.close());
    const call = client.call("wait", {});
    await running;
    await bridge.close();
    expect(resultError(await call)).toBe("KLEIN_NOT_RUNNING");
  });
});

describe.skipIf(!posix)("call size", () => {
  it("refuses a call larger than Klein takes without dropping the calls in flight beside it", async () => {
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => (finish = resolve));
    const seen: string[] = [];
    const bridge = await startBridge(async (_binding, tool) => {
      seen.push(tool);
      if (tool === "wait") {
        started();
        await finished;
      }
      return textResult("done");
    });
    const client = new BridgeClient({ socketPath: bridge.path, token: bridge.issue({ chatId: "c" }) });
    cleanups.push(() => client.close());
    const waiting = client.call("wait", { ms: 100 });
    await running;
    const huge = await client.call("type_text", { window: "a1:1", text: "x".repeat(MAX_REQUEST_BYTES) });
    expect(resultError(huge)).toBe("INVALID_ARGUMENT");
    expect((huge.content[0] as { text: string }).text).toMatch(/too large \(1025 KiB; Klein takes at most 1024 KiB per call\).*several type_text calls/);
    // Measured in bytes as sent: three-byte characters count three times.
    expect(resultError(await client.call("type_text", { window: "a1:1", text: "€".repeat(MAX_REQUEST_BYTES / 3 + 1) }))).toBe("INVALID_ARGUMENT");
    finish();
    expect(await waiting).toEqual(textResult("done"));
    expect(await client.call("computer_status", {})).toEqual(textResult("done"));
    expect(seen).toEqual(["wait", "computer_status"]);
  });
});

describe("bridge protocol", () => {
  it("parses calls and cancels, refusing anything else", () => {
    expect(parseBridgeRequest('{"token":"t","id":"1","tool":"click","args":{"x":1}}')).toEqual({ token: "t", id: "1", tool: "click", args: { x: 1 } });
    expect(parseBridgeRequest('{"token":"t","id":"1","tool":"click"}')).toEqual({ token: "t", id: "1", tool: "click", args: {} });
    expect(parseBridgeRequest('{"token":"t","cancel":"1"}')).toEqual({ token: "t", cancel: "1" });
    for (const bad of ["[]", "null", '{"id":"1","tool":"x"}', '{"token":"t","id":"1","tool":"../x"}', '{"token":"t","id":"a b","tool":"x"}', '{"token":"t","id":"1","tool":"x","args":[1]}']) {
      expect(() => parseBridgeRequest(bad), bad).toThrow();
    }
  });

  it("splits lines across chunks and refuses an endless one", () => {
    const splitter = new LineSplitter(10);
    expect(splitter.push('{"a"')).toEqual([]);
    expect(splitter.push(':1}\n\n{"b":2}\n{')).toEqual(['{"a":1}', '{"b":2}']);
    expect(() => splitter.push("x".repeat(11))).toThrow(RangeError);
    expect(() => new LineSplitter(4).push("12345\n")).toThrow(RangeError);
  });

  it("skips a line that is too long up to its newline, and reports its ends, when asked to", () => {
    const long: LongLine[] = [];
    const splitter = new LineSplitter(10, { onTooLong: (line) => long.push(line) });
    expect(splitter.push('{"a":1}\n0123456789abc')).toEqual(['{"a":1}']);
    expect(long).toEqual([]);
    // The rest of the long line is never buffered, however much of it comes.
    expect(splitter.push("d".repeat(1000))).toEqual([]);
    expect(splitter.push('xyz\n{"b":2}\n')).toEqual(['{"b":2}']);
    expect(long).toHaveLength(1);
    expect(long[0]!.head).toBe("0123456789abc");
    expect(long[0]!.tail.endsWith("dddxyz")).toBe(true);
    // One that comes whole in a chunk.
    expect(splitter.push('{"c":3}\n0123456789ab\n{"d":4}\n')).toEqual(['{"c":3}', '{"d":4}']);
    expect(long[1]).toEqual({ head: "0123456789ab", tail: "0123456789ab" });
  });
});

describe.skipIf(!posix)("the stdio server end to end", () => {
  it("serves MCP on stdio and forwards calls to Klein with the chat's token", async () => {
    const seen: Array<[string, string, unknown]> = [];
    const bridge = await startBridge(async (binding, tool, args) => {
      seen.push([binding.chatId, tool, args]);
      return textResult({ ok: true }, [{ data: Buffer.from([0xff, 0xd8]), mimeType: "image/jpeg" }]);
    });
    const input = new PassThrough();
    const output = new PassThrough();
    const lines: string[] = [];
    output.setEncoding("utf8");
    output.on("data", (chunk: string) => lines.push(...chunk.split("\n").filter(Boolean)));
    const done = runStdioServer({
      input,
      output,
      env: { KLEIN_COMPUTER_SOCKET: bridge.path, KLEIN_COMPUTER_TOKEN: bridge.issue({ chatId: "chat-9" }) },
      version: "0.0.0",
    });
    input.write(`${JSON.stringify(request(1, "initialize", { protocolVersion: "2025-06-18" }))}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    // Split mid-message, as a pipe may deliver it.
    const call = JSON.stringify(request(2, "tools/call", { name: "launch_app", arguments: { app_id: "foot" } }));
    input.write(call.slice(0, 20));
    input.write(`${call.slice(20)}\n`);
    await expect.poll(() => lines.length).toBe(2);
    const responses = lines.map((line) => JSON.parse(line) as JsonRpcResponse);
    expect(responses[0]?.result).toMatchObject({ serverInfo: { name: "klein-computer" } });
    expect(responses[1]).toEqual({
      jsonrpc: "2.0",
      id: 2,
      result: {
        content: [
          { type: "text", text: '{"ok":true}' },
          { type: "image", data: Buffer.from([0xff, 0xd8]).toString("base64"), mimeType: "image/jpeg" },
        ],
      },
    });
    expect(seen).toEqual([["chat-9", "launch_app", { app_id: "foot" }]]);
    input.end();
    await done;
  });

  it("serves another of Klein's servers on its own variables, tools and wording", async () => {
    const seen: string[] = [];
    const path = await bridgeSocketPath(await tempDir(), process.pid, "threads");
    expect(path).toMatch(/[/\\]threads-\d+(-\d+)?\.sock$/);
    const bridge = await BridgeServer.listen<{ chatId: string }>({
      path,
      ended: "access to the threads has ended.",
      handle: async (_binding, tool) => {
        seen.push(tool);
        return textResult("listed");
      },
    });
    cleanups.push(() => bridge.close());
    const input = new PassThrough();
    const output = new PassThrough();
    const lines: string[] = [];
    output.setEncoding("utf8");
    output.on("data", (chunk: string) => lines.push(...chunk.split("\n").filter(Boolean)));
    const tool = { name: "list_threads", title: "List threads", description: "Lists them.", inputSchema: { type: "object" }, annotations: {} } as const;
    const done = runStdioServer({
      input,
      output,
      env: { KLEIN_THREADS_SOCKET: bridge.path, KLEIN_THREADS_TOKEN: bridge.issue({ chatId: "c" }), KLEIN_COMPUTER_SOCKET: "/nowhere" },
      version: "0.0.0",
      server: { name: "klein-threads", instructions: "Threads.", tools: [tool], socketEnv: "KLEIN_THREADS_SOCKET", tokenEnv: "KLEIN_THREADS_TOKEN", notRunning: "no Klein" },
    });
    input.write(`${JSON.stringify(request(1, "initialize", { protocolVersion: "2025-06-18" }))}\n`);
    input.write(`${JSON.stringify(request(2, "tools/list", {}))}\n`);
    input.write(`${JSON.stringify(request(3, "tools/call", { name: "list_threads", arguments: {} }))}\n`);
    input.write(`${JSON.stringify(request(4, "tools/call", { name: "launch_app", arguments: {} }))}\n`);
    await expect.poll(() => lines.length).toBe(4);
    const responses = new Map(lines.map((line) => JSON.parse(line) as JsonRpcResponse).map((response) => [response.id, response]));
    expect(responses.get(1)?.result).toMatchObject({ serverInfo: { name: "klein-threads" }, instructions: "Threads." });
    expect((responses.get(2)?.result as { tools: Array<{ name: string }> }).tools.map((entry) => entry.name)).toEqual(["list_threads"]);
    expect(responses.get(3)?.result).toEqual(textResult("listed"));
    expect(responses.get(4)?.error?.code).toBe(INVALID_PARAMS);
    expect(seen).toEqual(["list_threads"]);
    // A token it no longer honours hears the server's own words.
    const stale = new BridgeClient({ socketPath: bridge.path, token: "revoked", notRunning: "no Klein" });
    cleanups.push(async () => stale.close());
    expect(await stale.call("list_threads", {})).toEqual(errorResult("UNAUTHORIZED", "access to the threads has ended."));
    input.end();
    await done;
    await bridge.close();
    expect(await stale.call("list_threads", {})).toEqual(errorResult("KLEIN_NOT_RUNNING", "no Klein"));
  });

  it("answers a request too long to read by its id, and reads the next one", async () => {
    const bridge = await startBridge(async () => textResult("done"));
    const input = new PassThrough();
    const output = new PassThrough();
    const lines: string[] = [];
    output.setEncoding("utf8");
    output.on("data", (chunk: string) => lines.push(...chunk.split("\n").filter(Boolean)));
    const logged: string[] = [];
    const done = runStdioServer({
      input,
      output,
      env: { KLEIN_COMPUTER_SOCKET: bridge.path, KLEIN_COMPUTER_TOKEN: bridge.issue({ chatId: "c" }) },
      version: "0.0.0",
      log: (line) => logged.push(line),
    });
    const text = "x".repeat(MAX_CLIENT_LINE);
    // The id last, as the MCP TypeScript SDK sends it, in pieces as a pipe delivers them.
    const last = JSON.stringify({ method: "tools/call", params: { name: "type_text", arguments: { window: "a1:1", text, id: 99 } }, jsonrpc: "2.0", id: 5 });
    for (let at = 0; at < last.length; at += 65_536) input.write(last.slice(at, at + 65_536));
    input.write("\n");
    // The id first.
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: "six", method: "tools/call", params: { name: "type_text", arguments: { window: "a1:1", text } } })}\n`);
    // Over what Klein takes, though short enough to read: refused before it gets there.
    input.write(`${JSON.stringify(request(7, "tools/call", { name: "type_text", arguments: { window: "a1:1", text: text.slice(0, MAX_REQUEST_BYTES) } }))}\n`);
    input.write(`${JSON.stringify(request(8, "tools/call", { name: "computer_status", arguments: {} }))}\n`);
    await expect.poll(() => lines.length).toBe(4);
    const responses = new Map(lines.map((line) => JSON.parse(line) as JsonRpcResponse).map((response) => [response.id, response]));
    for (const id of [5, "six", 7]) expect(resultError(responses.get(id)!.result as ToolResult), String(id)).toBe("INVALID_ARGUMENT");
    expect(((responses.get(5)!.result as ToolResult).content[0] as { text: string }).text).toMatch(/over 2048 KiB/);
    expect(responses.get(8)!.result).toEqual(textResult("done"));
    expect(logged).toHaveLength(2);
    input.end();
    await done;
  });

  it("drops a request too long to read whose id it cannot find, and answers other long ones with an error", () => {
    const { server, sent } = mcp();
    server.tooLong({ head: '{"method":"tools/call","params":{"arguments":{"id":3,"text":"xxx', tail: 'xxx"}}}' }, 10);
    expect(sent).toEqual([]);
    server.tooLong({ head: '{"jsonrpc":"2.0","id":4,"method":"resources/read","params":{"x":"', tail: 'xx"}}' }, 10);
    expect(sent).toEqual([{ jsonrpc: "2.0", id: 4, error: { code: INVALID_REQUEST, message: "Request too large" } }]);
  });

  it("still answers without Klein, with every tool saying so", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const lines: string[] = [];
    output.setEncoding("utf8");
    output.on("data", (chunk: string) => lines.push(...chunk.split("\n").filter(Boolean)));
    const done = runStdioServer({ input, output, env: {}, version: "0.0.0" });
    input.write(`${JSON.stringify(request(1, "tools/call", { name: "computer_status", arguments: {} }))}\n`);
    await expect.poll(() => lines.length).toBe(1);
    expect(resultError((JSON.parse(lines[0]!) as { result: ToolResult }).result)).toBe("KLEIN_NOT_RUNNING");
    input.end();
    await done;
  });
});
