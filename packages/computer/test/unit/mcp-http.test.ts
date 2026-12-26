// The klein-computer MCP server over Streamable HTTP on the loopback
// interface (macOS): what an agent's MCP client sends, and what a web page or
// another host cannot.

import { spawn } from "node:child_process";
import { request } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { errorResult, textResult } from "../../src/bridge-protocol.js";
import type { ToolResult } from "../../src/bridge-protocol.js";
import { MAX_HTTP_BODY, McpHttpServer } from "../../src/mcp-http.js";
import type { McpHttpServerOptions } from "../../src/mcp-http.js";
import { descendsFrom, startedBy } from "../../src/peer.js";
import { MAC_SERVER_INSTRUCTIONS, MAC_TOOL_NAMES, MAC_TOOLS } from "../../src/tools.js";

/** What a token stands for here: a chat, and the agent Klein started for it. */
interface TestBinding {
  chatId: string;
  agentPid?: number;
}

const servers: Array<McpHttpServer<TestBinding>> = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

interface Seen {
  chatId: string;
  tool: string;
  args: Record<string, unknown>;
  signal: AbortSignal;
}

async function start(
  handle?: (seen: Seen) => Promise<ToolResult>,
  keepAliveMs?: number,
  peer?: McpHttpServerOptions<TestBinding>["peer"],
  binding: TestBinding = { chatId: "chat-1" },
) {
  const seen: Seen[] = [];
  const server = await McpHttpServer.listen<TestBinding>({
    name: "klein-computer",
    version: "1.2.3",
    instructions: MAC_SERVER_INSTRUCTIONS,
    tools: MAC_TOOLS,
    ...(keepAliveMs !== undefined ? { keepAliveMs } : {}),
    ...(peer ? { peer } : {}),
    handle: (binding, tool, args, signal) => {
      const entry = { chatId: binding.chatId, tool, args, signal };
      seen.push(entry);
      return handle ? handle(entry) : Promise.resolve(textResult({ ok: true, tool }));
    },
  });
  servers.push(server);
  return { server, seen, binding, token: server.issue(binding) };
}

const rpc = (id: number | undefined, method: string, params: Record<string, unknown> = {}) => ({
  jsonrpc: "2.0",
  ...(id !== undefined ? { id } : {}),
  method,
  params,
});

function post(url: string, body: unknown, accept = "application/json", signal?: AbortSignal) {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: accept },
    body: typeof body === "string" ? body : JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
}

/** A raw request, for headers fetch will not let a test set (Host). */
function raw(port: number, options: { method?: string; path: string; headers?: Record<string, string>; body?: string }): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method: options.method ?? "POST", path: options.path, headers: options.headers }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end(options.body);
  });
}

describe("McpHttpServer", () => {
  it("answers initialize and tools/list with the macOS tools, on 127.0.0.1 only", async () => {
    const { server, token } = await start();
    expect(server.url(token)).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/[A-Za-z0-9_-]{43}$/);
    const init = await post(server.url(token), rpc(1, "initialize", { protocolVersion: "2025-06-18" }));
    expect(init.status).toBe(200);
    expect(await init.json()).toMatchObject({
      id: 1,
      result: { protocolVersion: "2025-06-18", serverInfo: { name: "klein-computer", version: "1.2.3" }, instructions: MAC_SERVER_INSTRUCTIONS },
    });
    expect((await post(server.url(token), rpc(undefined, "notifications/initialized"))).status).toBe(202);
    const list = (await (await post(server.url(token), rpc(2, "tools/list"))).json()) as { result: { tools: Array<{ name: string }> } };
    expect(list.result.tools.map((tool) => tool.name)).toEqual([...MAC_TOOL_NAMES]);
  });

  it("forwards tools/call for the token's chat, as an event stream when the client takes one", async () => {
    const { server, token, seen } = await start();
    const response = await post(server.url(token), rpc(7, "tools/call", { name: "list_windows", arguments: { app_id: "com.apple.TextEdit" } }), "application/json, text/event-stream");
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const body = await response.text();
    expect(body).toMatch(/^event: message\ndata: /);
    const data = JSON.parse(body.split("data: ")[1]!) as { id: number; result: ToolResult };
    expect(data).toMatchObject({ id: 7, result: { content: [{ type: "text", text: JSON.stringify({ ok: true, tool: "list_windows" }) }] } });
    expect(seen.map(({ chatId, tool, args }) => ({ chatId, tool, args }))).toEqual([{ chatId: "chat-1", tool: "list_windows", args: { app_id: "com.apple.TextEdit" } }]);
  });

  it("keeps a waiting stream alive while a call waits for the user", async () => {
    let finish!: (result: ToolResult) => void;
    const { server, token } = await start(() => new Promise((resolve) => (finish = resolve)), 30);
    const response = await post(server.url(token), rpc(1, "tools/call", { name: "confirm_action", arguments: {} }), "text/event-stream");
    const reader = response.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toBe(": waiting\n\n");
    finish(textResult({ approved: true }));
    let rest = "";
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      rest += new TextDecoder().decode(chunk.value);
    }
    expect(rest).toMatch(/event: message\ndata: \{.*"approved\\":true/);
  });

  it("ends a call when its client goes away", async () => {
    const { server, token, seen } = await start(({ signal }) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(errorResult("STOPPED_BY_USER", "gone")))));
    const controller = new AbortController();
    const pending = post(server.url(token), rpc(3, "tools/call", { name: "click", arguments: {} }), "text/event-stream", controller.signal);
    const response = await pending;
    while (seen.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    await response.text().catch(() => undefined);
    for (let tries = 0; !seen[0]!.signal.aborted && tries < 200; tries++) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(seen[0]!.signal.aborted).toBe(true);
  });

  it("ends a token's calls when it is revoked, and answers its later calls UNAUTHORIZED", async () => {
    const { server, token, seen } = await start(({ signal }) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(errorResult("STOPPED_BY_USER", "gone")))));
    const waiting = post(server.url(token), rpc(1, "tools/call", { name: "click", arguments: {} }));
    while (seen.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    server.revoke(token);
    // A cancelled call gets no answer of its own.
    expect((await waiting).status).toBe(202);
    const after = (await (await post(server.url(token), rpc(2, "tools/call", { name: "click", arguments: {} }))).json()) as { result: ToolResult };
    expect(after.result).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/^UNAUTHORIZED: /) }] });
    expect(seen).toHaveLength(1);
  });

  it("refuses web pages, other hosts, other methods and paths, and oversized bodies", async () => {
    const { server, token, seen } = await start();
    const path = new URL(server.url(token)).pathname;
    const call = JSON.stringify(rpc(1, "tools/call", { name: "click", arguments: {} }));
    const json = { "Content-Type": "application/json" };
    // A page in the user's browser always sends an Origin.
    expect(await raw(server.port, { path, headers: { ...json, Origin: "https://evil.example" }, body: call })).toBe(403);
    // DNS rebinding: the page's own host name.
    expect(await raw(server.port, { path, headers: { ...json, Host: `evil.example:${server.port}` }, body: call })).toBe(403);
    expect(await raw(server.port, { method: "GET", path, headers: { Accept: "text/event-stream" } })).toBe(405);
    expect(await raw(server.port, { path, headers: { "Content-Type": "text/plain" }, body: call })).toBe(415);
    expect(await raw(server.port, { path: "/mcp/short", headers: json, body: call })).toBe(404);
    expect(await raw(server.port, { path, headers: json, body: "x".repeat(MAX_HTTP_BODY + 1) })).toBe(413);
    expect((await post(server.url(token), "{nope")).status).toBe(400);
    expect(seen).toEqual([]);
  });

  // lsof finds the client's process; Windows has none, and Klein serves HTTP only on macOS.
  it.skipIf(process.platform === "win32")("serves only connections from Klein's own process tree", async () => {
    const mine = await start(undefined, undefined, startedBy(process.pid));
    expect((await post(mine.server.url(mine.token), rpc(1, "tools/list"))).status).toBe(200);
    // A child of Klein's (an agent) is let in too.
    const child = await new Promise<number>((resolve, reject) => {
      const script = `fetch(process.argv[1], { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }).then((r) => process.exit(r.status === 200 ? 0 : 1), () => process.exit(2))`;
      const node = spawn(process.execPath, ["-e", script, mine.server.url(mine.token)], { stdio: "ignore" });
      node.on("exit", (code) => resolve(code ?? -1));
      node.on("error", reject);
    });
    expect(child).toBe(0);
    // Not Klein's: the token alone gets nothing.
    const stranger = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    try {
      const theirs = await start(undefined, undefined, startedBy(stranger.pid!));
      const refused = await post(theirs.server.url(theirs.token), rpc(1, "tools/call", { name: "list_windows", arguments: {} }));
      expect(refused.status).toBe(403);
      expect(theirs.seen).toEqual([]);
    } finally {
      stranger.kill();
    }
  });

  it.skipIf(process.platform === "win32")("serves a token only to its own agent and what that agent runs, not to the rest of Klein's tree", async () => {
    const binding: TestBinding = { chatId: "chat-1" };
    const mine = await start(undefined, undefined, startedBy<TestBinding>((bound) => bound.agentPid), binding);
    const url = mine.server.url(mine.token);
    const list = rpc(1, "tools/list");
    // The agent is not spawned yet: nobody may use its token, not even Klein itself.
    expect((await post(url, list)).status).toBe(403);
    /** Starts an "agent" that has a child of its own fetch the URL; resolves with the child's exit code (0: served). */
    const fetchScript = `fetch(process.argv[1], { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }).then((r) => process.exit(r.status === 200 ? 0 : r.status === 403 ? 3 : 1), () => process.exit(2))`;
    const agentScript = `const { spawn } = require("node:child_process"); process.stdin.once("data", () => { const child = spawn(process.execPath, ["-e", process.argv[1], process.argv[2]], { stdio: "ignore" }); child.on("exit", (code) => process.exit(code ?? 1)); });`;
    const agent = spawn(process.execPath, ["-e", agentScript, fetchScript, url], { stdio: ["pipe", "ignore", "ignore"] });
    const agentExit = new Promise<number>((resolve, reject) => {
      agent.on("exit", (code) => resolve(code ?? -1));
      agent.on("error", reject);
    });
    try {
      binding.agentPid = agent.pid!;
      // What the agent runs is served.
      agent.stdin!.write("go\n");
      expect(await agentExit).toBe(0);
      // Klein itself, and a process Klein started that is not the agent (the Run panel's commands, a terminal), are not.
      expect((await post(url, list)).status).toBe(403);
      const sibling = await new Promise<number>((resolve, reject) => {
        const node = spawn(process.execPath, ["-e", fetchScript, url], { stdio: "ignore" });
        node.on("exit", (code) => resolve(code ?? -1));
        node.on("error", reject);
      });
      expect(sibling).toBe(3);
      // Once the test process itself is the agent, it is let in: a refusal is never remembered for a connection.
      binding.agentPid = process.pid;
      expect((await post(url, list)).status).toBe(200);
    } finally {
      agent.kill();
    }
  });

  it("tells a process's descendants from the rest", () => {
    const parentOf = new Map([
      [10, 1],
      [20, 10],
      [30, 20],
      [40, 1],
      [50, 50],
    ]);
    expect(descendsFrom(30, 10, parentOf)).toBe(true);
    expect(descendsFrom(10, 10, parentOf)).toBe(true);
    expect(descendsFrom(40, 10, parentOf)).toBe(false);
    expect(descendsFrom(50, 10, parentOf)).toBe(false);
    expect(descendsFrom(99, 10, parentOf)).toBe(false);
  });
});
