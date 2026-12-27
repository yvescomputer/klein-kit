import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, realpath, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { connect } from "@klein-kit/client";
import { fileMcpStore, McpKeyring, memoryMcpStore, memorySessionStore, startServer } from "../src/index.js";
import type { KleinServer, KleinServerOptions } from "../src/index.js";
import { installFakeProvider, seenInputs, seenSessionOptions, seenTurnOptions, setModelCalls, setModelSupport } from "./fake-provider.js";
import { removeTestDirectory } from "./cleanup.js";

beforeAll(() => installFakeProvider());

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(options: KleinServerOptions = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "klein-mcp-")));
  cleanups.unshift(() => removeTestDirectory(dir));
  const server = await startServer({ port: 0, heartbeatMs: 0, mcp: memoryMcpStore(), ...options });
  cleanups.push(() => server.close());
  const client = await connect(`ws://127.0.0.1:${server.port}`, { token: server.token, pingIntervalMs: 0 });
  cleanups.push(() => client.close());
  return { dir, server, client };
}

let rpcId = 0;

async function rpc(server: KleinServer, key: string | undefined, method: string, params?: unknown) {
  const response = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(key !== undefined ? { authorization: `Bearer ${key}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, ...(params !== undefined ? { params } : {}) }),
  });
  return { status: response.status, body: response.status === 200 ? ((await response.json()) as any) : undefined };
}

async function callTool(server: KleinServer, key: string, name: string, args: Record<string, unknown>) {
  const { body } = await rpc(server, key, "tools/call", { name, arguments: args });
  const text = body.result.content[0].text as string;
  return { isError: body.result.isError === true, text, value: body.result.isError ? undefined : JSON.parse(text) };
}

describe("MCP host", () => {
  it("is off until turned on, and needs an API key, never the pairing token", async () => {
    const { server, client } = await setup();
    expect((await rpc(server, undefined, "ping")).status).toBe(404);
    const status = await client.request("mcp.configure", { enabled: true });
    expect(status).toMatchObject({ enabled: true, url: `http://127.0.0.1:${server.port}/mcp`, keys: [] });
    expect((await rpc(server, undefined, "ping")).status).toBe(401);
    expect((await rpc(server, server.token, "ping")).status).toBe(401);
    expect((await rpc(server, "klein_nope", "ping")).status).toBe(401);

    const { secret, key } = await client.request("mcp.keys.create", { name: "laptop", maxMode: "accept-edits" });
    expect(secret.startsWith(key.prefix)).toBe(true);
    const init = await rpc(server, secret, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    expect(init.body.result).toMatchObject({ protocolVersion: "2025-06-18", serverInfo: { name: "klein" } });
    const tools = await rpc(server, secret, "tools/list");
    expect(tools.body.result.tools.map((tool: { name: string }) => tool.name)).toContain("start_session");

    const listed = await client.request("mcp.status", {});
    expect(listed.keys).toHaveLength(1);
    expect(listed.keys[0]!.lastUsedAt).toBeTypeOf("number");
    expect(JSON.stringify(listed)).not.toContain(secret);

    await client.request("mcp.keys.revoke", { keyId: key.id });
    expect((await rpc(server, secret, "ping")).status).toBe(401);
  });

  it("starts a session, waits for the reply, and takes follow-ups", async () => {
    const { server, client, dir } = await setup();
    await client.request("mcp.configure", { enabled: true });
    const { secret } = await client.request("mcp.keys.create", { name: "agent" });

    const started = await callTool(server, secret, "start_session", { agent: "pi", cwd: dir, prompt: "hello" });
    expect(started.value).toMatchObject({
      status: "idle",
      agent: "pi",
      cwd: dir,
      permission_mode: "accept-edits",
      turn: { outcome: "completed", reply: "echo: hello" },
    });
    const sessionId = started.value.session_id as string;

    // The session is an ordinary hosted one: the Klein app sees it too.
    expect((await client.listSessions()).map((session) => session.sessionId)).toContain(sessionId);

    const followUp = await callTool(server, secret, "send_message", { session_id: sessionId, prompt: "again" });
    expect(followUp.value.turn.reply).toBe("echo: again");

    const slow = await callTool(server, secret, "send_message", {
      session_id: sessionId,
      prompt: "slow:300",
      wait_seconds: 0,
    });
    expect(slow.value.status).toBe("working");
    const done = await callTool(server, secret, "get_session", { session_id: sessionId, wait_seconds: 5 });
    expect(done.value).toMatchObject({ status: "idle", last_turn: { reply: "slept" } });

    await callTool(server, secret, "close_session", { session_id: sessionId });
    const sessions = await callTool(server, secret, "list_sessions", {});
    expect(sessions.value.sessions.find((entry: { session_id: string }) => entry.session_id === sessionId).status).toBe(
      "ended",
    );
  });

  it("lists an agent's models, and starts and switches sessions on them", async () => {
    setModelSupport(true);
    cleanups.push(async () => setModelSupport(false));
    setModelCalls.length = 0;
    const { server, client, dir } = await setup();
    await client.request("mcp.configure", { enabled: true });
    const { secret } = await client.request("mcp.keys.create", { name: "agent" });

    const listed = await callTool(server, secret, "list_models", { agent: "pi" });
    expect(listed.value).toEqual({
      agent: "pi",
      reasoning_effort_supported: true,
      models: [
        {
          id: "fake-1",
          name: "Fake 1",
          default: true,
          reasoning_efforts: ["low", "high", "max"],
          default_effort: "high",
          supports_images: true,
        },
        { id: "fake-2", name: "Fake 2", default: false, reasoning_efforts: [], supports_images: false },
      ],
    });
    const all = await callTool(server, secret, "list_models", { agent: "pi", include_hidden: true });
    expect(all.value.models.map((model: { id: string }) => model.id)).toContain("fake-old");

    const wrong = await callTool(server, secret, "start_session", { agent: "pi", cwd: dir, prompt: "hi", model: "gpt-9" });
    expect(wrong.isError).toBe(true);
    expect(wrong.text).toContain("fake-1, fake-2");

    const started = await callTool(server, secret, "start_session", { agent: "pi", cwd: dir, prompt: "hi", model: "fake-2" });
    expect(started.value.status).toBe("idle");
    const switched = await callTool(server, secret, "send_message", {
      session_id: started.value.session_id,
      prompt: "again",
      model: "fake-1",
    });
    expect(switched.value).toMatchObject({ model: "fake-1", turn: { reply: "echo: again" } });
    // A per-turn switch, never a setModel under a running turn.
    expect(setModelCalls).toHaveLength(0);
    expect(seenTurnOptions.at(-1)).toMatchObject({ model: "fake-1" });
  });

  it("surfaces approvals and answers them", async () => {
    const { server, client, dir } = await setup();
    await client.request("mcp.configure", { enabled: true });
    const { secret } = await client.request("mcp.keys.create", { name: "asker", maxMode: "ask" });

    const started = await callTool(server, secret, "start_session", { agent: "pi", cwd: dir, prompt: "ask: rm -rf build" });
    expect(started.value).toMatchObject({ status: "needs_input", permission_mode: "ask" });
    const [request] = started.value.pending_requests;
    expect(request).toMatchObject({ kind: "shell", command: "rm -rf build" });

    const answered = await callTool(server, secret, "respond", {
      session_id: started.value.session_id,
      request_id: request.request_id,
      decision: "deny",
      message: "not now",
    });
    expect(answered.value).toMatchObject({ status: "idle", last_turn: { reply: "permission deny" } });
  });

  it("caps permission modes by key, for new and existing sessions", async () => {
    const { server, client, dir } = await setup();
    await client.request("mcp.configure", { enabled: true });
    const { secret } = await client.request("mcp.keys.create", { name: "reader", maxMode: "read-only" });

    const refused = await callTool(server, secret, "start_session", {
      agent: "pi",
      cwd: dir,
      prompt: "hi",
      permission_mode: "full-auto",
    });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/up to read-only/);

    for (const permission_mode of ["ask", "read-only"]) {
      const retired = await callTool(server, secret, "start_session", { agent: "pi", cwd: dir, prompt: "hi", permission_mode });
      expect(retired.isError).toBe(true);
      expect(retired.text).toContain("permission_mode must be one of accept-edits, full-auto");
    }
    // An existing key still imposes its original restriction when no mode is specified.
    const reading = await callTool(server, secret, "start_session", { agent: "pi", cwd: dir, prompt: "hi" });
    expect(reading.value.permission_mode).toBe("read-only");

    // A session someone else started in a wider mode can be read, not driven.
    const desktop = await client.createAgent({ provider: "pi", cwd: dir, permissionMode: "full-auto" });
    const read = await callTool(server, secret, "get_session", { session_id: desktop.id });
    expect(read.value.permission_mode).toBe("full-auto");
    const driven = await callTool(server, secret, "send_message", { session_id: desktop.id, prompt: "hi" });
    expect(driven.isError).toBe(true);
    expect(driven.text).toMatch(/full-auto/);
  });

  it("refuses folders outside a restricted server's projects", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "klein-mcp-proj-")));
    cleanups.unshift(() => removeTestDirectory(dir));
    const { server, client } = await setup({ projects: () => [{ name: "proj", path: dir }] });
    await client.request("mcp.configure", { enabled: true });
    const { secret } = await client.request("mcp.keys.create", { name: "k" });
    const outside = await callTool(server, secret, "start_session", { agent: "pi", cwd: tmpdir(), prompt: "hi" });
    expect(outside.isError).toBe(true);
    expect(outside.text).toMatch(/outside/);
    const projects = await callTool(server, secret, "list_projects", {});
    expect(projects.value).toMatchObject({ restricted: true, projects: [{ name: "proj", path: dir }] });
  });

  it("answers NOT_FOUND on servers without an MCP host", async () => {
    const server = await startServer({ port: 0, heartbeatMs: 0 });
    cleanups.push(() => server.close());
    const client = await connect(`ws://127.0.0.1:${server.port}`, { token: server.token, pingIntervalMs: 0 });
    cleanups.push(() => client.close());
    await expect(client.request("mcp.status", {})).rejects.toThrow(/does not host MCP/);
    expect((await rpc(server, "klein_x", "ping")).status).toBe(404);
  });

  it("persists hashed keys to a file and picks up outside edits", async () => {
    const dir = await mkdtemp(join(tmpdir(), "klein-mcp-store-"));
    cleanups.unshift(() => removeTestDirectory(dir));
    const path = join(dir, "mcp.json");
    const { server, client } = await setup({ mcp: fileMcpStore(path) });
    await client.request("mcp.configure", { enabled: true, publicUrl: "https://klein.example.ts.net/mcp" });
    const { secret } = await client.request("mcp.keys.create", { name: "file" });
    const raw = await readFile(path, "utf8");
    expect(raw).not.toContain(secret);
    expect(JSON.parse(raw)).toMatchObject({ enabled: true, publicUrl: "https://klein.example.ts.net/mcp" });

    // Another process (`klein mcp off`) edits the file; the running server follows.
    const other = fileMcpStore(path);
    await new Promise((resolve) => setTimeout(resolve, 20));
    other.save({ ...other.load(), enabled: false });
    expect((await rpc(server, secret, "ping")).status).toBe(404);
  });
});

/** A 1×1 transparent PNG. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

async function ready(options: KleinServerOptions = {}, maxMode = "accept-edits") {
  const context = await setup(options);
  await context.client.request("mcp.configure", { enabled: true });
  const { secret } = await context.client.request("mcp.keys.create", { name: "bot", maxMode: maxMode as never });
  const call = (name: string, args: Record<string, unknown>) => callTool(context.server, secret, name, args);
  return { ...context, secret, call };
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("MCP reasoning effort", () => {
  it("checks efforts against the model's own levels, and accepts max", async () => {
    setModelSupport(true);
    cleanups.push(async () => setModelSupport(false));
    const { call, dir } = await ready();

    const max = await call("start_session", { agent: "pi", cwd: dir, prompt: "hi", reasoning_effort: "max" });
    expect(max.value).toMatchObject({ status: "idle", reasoning_effort: "max" });
    expect(seenSessionOptions.at(-1)).toMatchObject({ reasoningEffort: "max" });

    const bad = await call("start_session", { agent: "pi", cwd: dir, prompt: "hi", model: "fake-1", reasoning_effort: "ultra" });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("low, high, max");

    // Upper case is a typo worth forgiving.
    const upper = await call("start_session", { agent: "pi", cwd: dir, prompt: "hi", reasoning_effort: "LOW" });
    expect(upper.value.reasoning_effort).toBe("low");
  });

  it("switches model and effort per message, keeps them, and resets with default", async () => {
    setModelSupport(true);
    cleanups.push(async () => setModelSupport(false));
    setModelCalls.length = 0;
    const { call, dir } = await ready();
    const started = await call("start_session", { agent: "pi", cwd: dir, prompt: "hi", model: "fake-2" });
    const id = started.value.session_id as string;

    const bad = await call("send_message", { session_id: id, prompt: "x", model: "fake-1", reasoning_effort: "medium" });
    expect(bad.isError).toBe(true);
    expect(bad.text).toMatch(/fake-1 takes reasoning_effort low, high, max/);

    const switched = await call("send_message", { session_id: id, prompt: "one", model: "fake-1", reasoning_effort: "low" });
    expect(switched.value).toMatchObject({ model: "fake-1", reasoning_effort: "low", turn: { reply: "echo: one" } });
    expect(seenTurnOptions.at(-1)).toMatchObject({ model: "fake-1", reasoningEffort: "low" });

    await call("send_message", { session_id: id, prompt: "two" });
    expect(seenTurnOptions.at(-1)).toMatchObject({ model: "fake-1", reasoningEffort: "low" });

    const reset = await call("send_message", { session_id: id, prompt: "three", reasoning_effort: "default" });
    expect(seenTurnOptions.at(-1)?.reasoningEffort).toBeNull();
    expect(reset.value.reasoning_effort).toBeUndefined();

    // Busy: the switch rides on the queued message, not the running turn.
    await call("send_message", { session_id: id, prompt: "slow:300", wait_seconds: 0 });
    const queued = await call("send_message", { session_id: id, prompt: "after", model: "fake-2", wait_seconds: 0 });
    expect(queued.value).toMatchObject({ status: "working", queued: true, queue_position: 1 });
    expect(queued.value.turn_id).toBeTypeOf("string");
    const done = await call("get_session", { session_id: id, wait_seconds: 5 });
    expect(done.value).toMatchObject({ status: "idle", last_turn: { reply: "echo: after" } });
    expect(seenTurnOptions.at(-1)).toMatchObject({ model: "fake-2" });
    expect(setModelCalls).toHaveLength(0);
  });

  it("refuses effort for agents without effort control", async () => {
    const { call, dir } = await ready();
    const refused = await call("start_session", { agent: "cursor", cwd: dir, prompt: "hi", reasoning_effort: "high" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/cursor has no reasoning-effort control/);
  });

  it("advertises waits under the 300 s client timeout and the new tools", async () => {
    const { server, secret } = await ready();
    const { body } = await rpc(server, secret, "tools/list");
    const tools = body.result.tools as Array<{ name: string; description: string; inputSchema: any }>;
    const names = tools.map((tool) => tool.name);
    for (const name of ["resume_session", "get_diff", "get_transcript", "cancel_queued", "steer", "interrupt", "list_models"]) {
      expect(names).toContain(name);
    }
    const start = tools.find((tool) => tool.name === "start_session")!;
    expect(start.inputSchema.properties.wait_seconds.maximum).toBe(280);
    expect(start.inputSchema.properties.reasoning_effort.enum).toBeUndefined();
    expect(start.inputSchema.properties.attachments.type).toBe("array");
    const send = tools.find((tool) => tool.name === "send_message")!;
    expect(Object.keys(send.inputSchema.properties)).toEqual(
      expect.arrayContaining(["reasoning_effort", "model", "attachments"]),
    );
    for (const tool of tools) expect(tool.description.length).toBeGreaterThan(30);
  });
});

describe("MCP attachments", () => {
  it("takes base64 images and files, and files by path from the session's folder", async () => {
    setModelSupport(true);
    cleanups.push(async () => setModelSupport(false));
    const { call, dir } = await ready();
    await writeFile(join(dir, "notes.txt"), "remember the milk");
    const started = await call("start_session", {
      agent: "pi",
      cwd: dir,
      prompt: "look",
      attachments: [
        { name: "shot.png", data_base64: PNG.toString("base64") },
        { name: "log", mime: "text/plain", data_base64: `data:text/plain;base64,${Buffer.from("boom").toString("base64")}` },
        { path: join(dir, "notes.txt") },
      ],
    });
    expect(started.isError).toBe(false);
    expect(started.value.attachments).toMatchObject([
      { name: "shot.png", kind: "image", bytes: PNG.length, mime: "image/png" },
      { name: "log", kind: "file", bytes: 4 },
      { name: "notes.txt", kind: "file", path: join(dir, "notes.txt") },
    ]);
    const input = seenInputs.at(-1) as Array<{ type: string; text?: string; path?: string }>;
    expect(input[0]).toEqual({ type: "text", text: "look" });
    expect(input[1]!.type).toBe("image");
    expect(await readFile(input[1]!.path!)).toEqual(PNG);
    expect(input[2]!.type).toBe("file");
    expect(input[2]!.path!.endsWith(".txt")).toBe(true); // An extension from the type.
    expect(await readFile(input[2]!.path!, "utf8")).toBe("boom");
    expect(input[3]).toEqual({ type: "file", path: join(dir, "notes.txt") });
    // The agent may read the upload folder.
    expect(seenSessionOptions.at(-1)?.additionalDirectories?.some((path) => input[1]!.path!.startsWith(path))).toBe(true);

    // Follow-ups take attachments too; a model without image input gets them as files.
    const followUp = await call("send_message", {
      session_id: started.value.session_id,
      prompt: "and this",
      model: "fake-2",
      attachments: [{ name: "again.png", data_base64: PNG.toString("base64") }],
    });
    expect(followUp.value.attachments[0]).toMatchObject({ kind: "file" });
    expect(followUp.value.warnings[0]).toMatch(/doesn't take images/);
    expect((seenInputs.at(-1) as Array<{ type: string }>)[1]!.type).toBe("file");
  });

  it("refuses paths outside the allowed folders, bad base64 and oversized files", async () => {
    const outside = await realpath(await mkdtemp(join(tmpdir(), "klein-outside-")));
    cleanups.unshift(() => removeTestDirectory(outside));
    await writeFile(join(outside, "secret.txt"), "no");
    const { call, dir } = await ready({ maxUploadBytes: 1024 });

    const escaped = await call("start_session", { agent: "pi", cwd: dir, prompt: "x", attachments: [{ path: join(outside, "secret.txt") }] });
    expect(escaped.isError).toBe(true);
    expect(escaped.text).toMatch(/outside the folders attachments may come from/);

    const unnamed = await call("start_session", { agent: "pi", cwd: dir, prompt: "x", attachments: [{ data_base64: "aGk=" }] });
    expect(unnamed.text).toMatch(/name is required/);
    const garbage = await call("start_session", { agent: "pi", cwd: dir, prompt: "x", attachments: [{ name: "a", data_base64: "!!!" }] });
    expect(garbage.text).toMatch(/not valid base64/);
    const big = await call("start_session", {
      agent: "pi",
      cwd: dir,
      prompt: "x",
      attachments: [{ name: "big.bin", data_base64: Buffer.alloc(4096).toString("base64") }],
    });
    expect(big.text).toMatch(/over the 1 KiB limit/);
    const both = await call("start_session", { agent: "pi", cwd: dir, prompt: "x", attachments: [{ path: "/a", url: "https://b" }] });
    expect(both.text).toMatch(/exactly one of/);
  });

  it("allows attach dirs, and downloads URLs only from allowed hosts", async () => {
    const shared = await realpath(await mkdtemp(join(tmpdir(), "klein-attach-")));
    cleanups.unshift(() => removeTestDirectory(shared));
    await writeFile(join(shared, "spec.md"), "# spec");
    let requests = 0;
    const web = createServer((req, res) => {
      requests += 1;
      if (req.url === "/redirect") {
        res.writeHead(302, { location: "https://elsewhere.example.com/x.png" }).end();
        return;
      }
      if (req.url === "/gone") {
        res.writeHead(403).end();
        return;
      }
      res.writeHead(200, { "content-type": "image/png" }).end(PNG);
    });
    await new Promise<void>((resolve) => web.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => web.close(() => resolve())));
    const base = `http://127.0.0.1:${(web.address() as AddressInfo).port}`;

    const strict = await ready();
    const refused = await strict.call("start_session", {
      agent: "pi",
      cwd: strict.dir,
      prompt: "x",
      attachments: [{ url: `${base}/shot.png?X-Amz-Signature=secret` }],
    });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/can't come from 127\.0\.0\.1; allowed hosts: \*\.amazonaws\.com \(/);
    expect(refused.text).not.toContain("secret");
    expect(requests).toBe(0);
    const http = await strict.call("start_session", {
      agent: "pi",
      cwd: strict.dir,
      prompt: "x",
      attachments: [{ url: "http://bucket.s3.eu-north-1.amazonaws.com/a.png" }],
    });
    expect(http.text).toMatch(/must use https/);

    const open = await ready({ attachAllowHosts: ["127.0.0.1"], attachDirs: [shared] });
    const fetched = await open.call("start_session", {
      agent: "pi",
      cwd: open.dir,
      prompt: "x",
      attachments: [{ url: `${base}/shot.png?sig=1` }, { path: join(shared, "spec.md") }],
    });
    expect(fetched.isError).toBe(false);
    expect(fetched.value.attachments).toMatchObject([
      { name: "shot.png", kind: "image", mime: "image/png", bytes: PNG.length },
      { name: "spec.md", kind: "file" },
    ]);
    const redirected = await open.call("start_session", { agent: "pi", cwd: open.dir, prompt: "x", attachments: [{ url: `${base}/redirect` }] });
    expect(redirected.text).toMatch(/can't come from elsewhere\.example\.com/);
    const expired = await open.call("start_session", { agent: "pi", cwd: open.dir, prompt: "x", attachments: [{ url: `${base}/gone` }] });
    expect(expired.text).toMatch(/HTTP 403 \(a presigned link may have expired\)/);
  });
});

describe("MCP session lifecycle", () => {
  it("reports native ids, usage and turn timing", async () => {
    const { call, dir } = await ready();
    const started = await call("start_session", { agent: "pi", cwd: dir, prompt: "hello" });
    expect(started.value.native_session_id).toMatch(/^fake-native-/);
    expect(started.value.usage).toMatchObject({ input_tokens: 5 });
    expect(started.value.created_at).toBeTypeOf("string");
    const slow = await call("send_message", { session_id: started.value.session_id, prompt: "slow:300", wait_seconds: 0 });
    await sleep(30);
    const working = await call("get_session", { session_id: slow.value.session_id });
    expect(working.value.status).toBe("working");
    expect(working.value.turn_started_at).toBeTypeOf("string");
    expect(working.value.turn_elapsed_seconds).toBeTypeOf("number");
    const listed = await call("list_sessions", {});
    expect(listed.value.sessions[0]).toMatchObject({ native_session_id: started.value.native_session_id, status: "working" });
  });

  it("resumes a closed conversation by native id, under the same session id", async () => {
    const { call, dir } = await ready();
    const started = await call("start_session", { agent: "pi", cwd: dir, prompt: "hello", reasoning_effort: "high" });
    const id = started.value.session_id as string;
    const native = started.value.native_session_id as string;
    const closed = await call("close_session", { session_id: id });
    expect(closed.value).toMatchObject({ status: "ended", native_session_id: native });

    const resumed = await call("resume_session", { agent: "pi", native_session_id: native, prompt: "back" });
    expect(resumed.value).toMatchObject({
      session_id: id,
      resumed: "resumed",
      status: "idle",
      cwd: dir,
      native_session_id: native,
      turn: { reply: "echo: back" },
    });
    expect(seenSessionOptions.at(-1)).toMatchObject({ resume: native, cwd: dir, reasoningEffort: "high" });

    // Still running: the same session comes back, no second agent.
    const again = await call("resume_session", { agent: "pi", native_session_id: native });
    expect(again.value).toMatchObject({ session_id: id, resumed: "already_running" });

    // A conversation Klein never saw needs a folder.
    const unknown = await call("resume_session", { agent: "pi", native_session_id: "other" });
    expect(unknown.text).toMatch(/cwd is required/);
    const fresh = await call("resume_session", { agent: "pi", native_session_id: "other", cwd: dir });
    expect(fresh.value).toMatchObject({ resumed: "resumed", native_session_id: "other" });
  });

  it("brings an idle-closed session back on the next message", async () => {
    const { call, dir, client } = await ready({ idleSessionTimeoutMs: 60, retainClosedMs: 60 });
    const started = await call("start_session", { agent: "pi", cwd: dir, prompt: "hello" });
    const id = started.value.session_id as string;
    // Idle-closed, then retired.
    await expect.poll(async () => (await call("get_session", { session_id: id })).value.status, { timeout: 4_000 }).toBe("closed");
    const gone = await call("get_session", { session_id: id });
    expect(gone.value).toMatchObject({ session_id: id, status: "closed", resumable: true, native_session_id: started.value.native_session_id });
    const listed = await call("list_sessions", {});
    expect(listed.value.closed_sessions).toEqual(
      expect.arrayContaining([expect.objectContaining({ session_id: id, resumable: true })]),
    );

    // Once back it stays: on a slow machine it could idle out again before its status is read.
    await client.request("settings.update", { idleSessionTimeoutMs: 0 });
    const back = await call("send_message", { session_id: id, prompt: "again" });
    expect(back.value).toMatchObject({ session_id: id, resumed: true, status: "idle", turn: { reply: "echo: again" } });
    expect(seenSessionOptions.at(-1)).toMatchObject({ resume: started.value.native_session_id });
  });

  it("lets an app open an MCP session that stopped: listed when asked, brought back by attach, conversation kept", async () => {
    const { call, dir, client } = await ready({ idleSessionTimeoutMs: 60, retainClosedMs: 60 });
    const started = await call("start_session", { agent: "pi", cwd: dir, prompt: "hello", title: "Fix the bug" });
    const id = started.value.session_id as string;
    expect((await client.listSessions()).map((info) => info.sessionId)).toContain(id);
    await sleep(250); // Idle-closed, then retired.

    // Only live ones, unless the app asks for the stopped ones too.
    expect((await client.listSessions()).map((info) => info.sessionId)).not.toContain(id);
    const listed = (await client.listSessions({ stopped: true })).find((info) => info.sessionId === id);
    expect(listed).toMatchObject({ sessionId: id, provider: "pi", status: "ended", resumable: true, cwd: dir });

    const { snapshot } = await client.request("session.attach", { sessionId: id });
    expect(snapshot).toMatchObject({ sessionId: id, live: true });
    expect(snapshot.settledTurns).toEqual([
      expect.objectContaining({ input: "hello", outcome: "completed", result: expect.objectContaining({ text: "echo: hello" }) }),
    ]);
    expect(seenSessionOptions.at(-1)).toMatchObject({ resume: started.value.native_session_id });
    // The MCP client carries on in the same session, with its turns still there.
    const transcript = await call("get_transcript", { session_id: id });
    expect(transcript.value.turns.map((turn: { prompt: string }) => turn.prompt)).toEqual(["hello"]);
  });

  it("leaves a session an app closed closed on attach, until its MCP client carries on", async () => {
    const { call, dir, client } = await ready({ idleSessionTimeoutMs: 60_000, retainClosedMs: 60 });
    const started = await call("start_session", { agent: "pi", cwd: dir, prompt: "hello" });
    const id = started.value.session_id as string;
    await client.request("session.close", { sessionId: id });
    await sleep(150); // Retired.
    expect((await client.listSessions({ stopped: true })).map((info) => info.sessionId)).not.toContain(id);
    await expect(client.request("session.attach", { sessionId: id })).rejects.toMatchObject({ code: "NOT_FOUND" });

    const back = await call("send_message", { session_id: id, prompt: "again" });
    expect(back.value).toMatchObject({ session_id: id, resumed: true, turn: { reply: "echo: again" } });
    const { snapshot } = await client.request("session.attach", { sessionId: id });
    expect(snapshot).toMatchObject({ sessionId: id, live: true });
    expect(snapshot.settledTurns.map((turn) => turn.input)).toEqual(["hello", "again"]);
  });

  it("brings sessions back after a server restart", async () => {
    const records = memorySessionStore();
    const first = await ready({ sessionRecords: records });
    const started = await first.call("start_session", { agent: "pi", cwd: first.dir, prompt: "hello", model: "fake-1" });
    const id = started.value.session_id as string;
    await first.server.close();
    expect(records.load()).toEqual([
      expect.objectContaining({ sessionId: id, nativeSessionId: started.value.native_session_id, cwd: first.dir, endedAt: expect.any(Number) }),
    ]);

    const second = await ready({ sessionRecords: records });
    const back = await second.call("send_message", { session_id: id, prompt: "again" });
    expect(back.value).toMatchObject({ session_id: id, resumed: true, turn: { reply: "echo: again" } });
    expect(seenSessionOptions.at(-1)).toMatchObject({ resume: started.value.native_session_id, cwd: first.dir, model: "fake-1" });
  });

  it("keys can't bring back a session above their mode", async () => {
    const records = memorySessionStore();
    const first = await ready({ sessionRecords: records }, "full-auto");
    const started = await first.call("start_session", { agent: "pi", cwd: first.dir, prompt: "hi", permission_mode: "full-auto" });
    await first.server.close();
    const second = await ready({ sessionRecords: records }, "read-only");
    const refused = await second.call("send_message", { session_id: started.value.session_id, prompt: "x" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/full-auto/);
  });

  it("queues, steers, cancels and interrupts", async () => {
    const { call, dir } = await ready();
    const started = await call("start_session", { agent: "pi", cwd: dir, prompt: "slow:2000", wait_seconds: 0 });
    const id = started.value.session_id as string;
    await sleep(20);
    const first = await call("send_message", { session_id: id, prompt: "queued one", wait_seconds: 0 });
    const second = await call("send_message", { session_id: id, prompt: "queued two", wait_seconds: 0 });
    expect(second.value).toMatchObject({ queued: true, queue_position: 2, queued_messages: 2 });

    const canceled = await call("cancel_queued", { session_id: id, turn_id: first.value.turn_id });
    expect(canceled.value.canceled_turn_ids).toEqual([first.value.turn_id]);
    expect(canceled.value.queued_messages).toBe(1);
    const missing = await call("cancel_queued", { session_id: id, turn_id: "nope" });
    expect(missing.text).toMatch(/no queued message "nope"/);

    const steered = await call("steer", { session_id: id, wait_seconds: 5 });
    expect(steered.value).toMatchObject({ steered_turn_id: second.value.turn_id, turn: { reply: "echo: queued two" } });

    await call("send_message", { session_id: id, prompt: "slow:2000", wait_seconds: 0 });
    await sleep(20);
    await call("send_message", { session_id: id, prompt: "never", wait_seconds: 0 });
    const stopped = await call("interrupt", { session_id: id, clear_queue: true });
    expect(stopped.value.canceled_turn_ids).toHaveLength(1);
    const after = await call("get_session", { session_id: id, wait_seconds: 5 });
    expect(after.value).toMatchObject({ status: "idle", last_turn: { outcome: "interrupted" } });
    expect(after.value.queued_messages).toBeUndefined();
  });

  it("returns the transcript with prompts, replies and attachments", async () => {
    const { call, dir } = await ready();
    const started = await call("start_session", {
      agent: "pi",
      cwd: dir,
      prompt: "first",
      attachments: [{ name: "a.png", data_base64: PNG.toString("base64") }],
    });
    const id = started.value.session_id as string;
    await call("send_message", { session_id: id, prompt: "second" });
    const transcript = await call("get_transcript", { session_id: id });
    expect(transcript.value.turns).toHaveLength(2);
    expect(transcript.value.turns[0]).toMatchObject({ prompt: "first", outcome: "completed" });
    expect(transcript.value.turns[0].attachments[0]).toMatch(/a\.png$/);
    expect(transcript.value.turns[1]).toMatchObject({ prompt: "second", reply: "echo: second" });
    const last = await call("get_transcript", { session_id: id, limit: 1 });
    expect(last.value.turns.map((turn: { prompt: string }) => turn.prompt)).toEqual(["second"]);
  });

  it("diffs the session's repository since it started", async () => {
    const { call, dir } = await ready();
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: dir });
    git("init", "-q");
    await writeFile(join(dir, "a.txt"), "one\n");
    git("add", "a.txt");
    git("commit", "-qm", "init");
    await writeFile(join(dir, "before.txt"), "untracked before the session\n");

    const started = await call("start_session", { agent: "pi", cwd: dir, prompt: "edit" });
    const id = started.value.session_id as string;
    await writeFile(join(dir, "a.txt"), "one\nchanged\n");
    await writeFile(join(dir, "b.txt"), "brand new\n");

    const diff = await call("get_diff", { session_id: id });
    expect(diff.value).toMatchObject({ since: "session_start", files: ["M a.txt", "A b.txt"] });
    expect(diff.value.diff).toContain("+changed");
    expect(diff.value.diff).toContain("+brand new");
    expect(diff.value.diff).not.toContain("untracked before");
    const statOnly = await call("get_diff", { session_id: id, stat_only: true });
    expect(statOnly.value.diff).toBeUndefined();
    expect(statOnly.value.stat).toContain("a.txt");
    const all = await call("get_diff", { session_id: id, since: "last_commit" });
    expect(all.value.files).toEqual(expect.arrayContaining(["A before.txt", "A b.txt", "M a.txt"]));
    const narrowed = await call("get_diff", { session_id: id, path: "b.txt" });
    expect(narrowed.value.files).toEqual(["A b.txt"]);
    const escape = await call("get_diff", { session_id: id, path: "../x" });
    expect(escape.text).toMatch(/without \.\./);

    const plain = await realpath(await mkdtemp(join(tmpdir(), "klein-plain-")));
    cleanups.unshift(() => removeTestDirectory(plain));
    const elsewhere = await call("start_session", { agent: "pi", cwd: plain, prompt: "x" });
    const none = await call("get_diff", { session_id: elsewhere.value.session_id });
    expect(none.text).toMatch(/not inside a git repository/);
  });

  it("points lost sessions at resume_session", async () => {
    const { call } = await ready();
    const lost = await call("send_message", { session_id: "nope", prompt: "x" });
    expect(lost.isError).toBe(true);
    expect(lost.text).toMatch(/resume_session/);
  });
});

describe("MCP key store", () => {
  it("never undoes another process's key change when recording a key's use", async () => {
    const dir = await mkdtemp(join(tmpdir(), "klein-mcp-race-"));
    cleanups.unshift(() => removeTestDirectory(dir));
    const path = join(dir, "mcp.json");
    const server = new McpKeyring(fileMcpStore(path));
    server.configure({ enabled: true });
    const { secret } = server.create("laptop");
    const before = await stat(path);
    expect(server.keys()).toHaveLength(1);

    // `klein mcp create-key` in another process, landing within the same mtime tick.
    const cli = new McpKeyring(fileMcpStore(path));
    const { key: added } = cli.create("phone");
    await utimes(path, before.atime, before.mtime);

    expect(server.authenticate(secret)?.name).toBe("laptop");
    const names = new McpKeyring(fileMcpStore(path)).keys().map((key) => key.name);
    expect(names).toEqual(["laptop", "phone"]);
    expect(names).toContain(added.name);
  });
});
