import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import WS from "ws";
import { connect } from "@klein-kit/client";
import type { KleinClient, WebSocketInit, WebSocketLike } from "@klein-kit/client";
import { workflow } from "@klein-kit/orchestrate";
import { SessionHost, startServer } from "../src/index.js";
import type { KleinServer, KleinServerOptions, SessionSource } from "../src/index.js";
import type { OpParams, ThreadAction } from "@klein-kit/protocol";
import { installFakeProvider, seenSessionOptions, seenTurnOptions } from "./fake-provider.js";
import * as fake from "./fake-provider.js";

beforeAll(() => installFakeProvider());

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function makeServer(options: KleinServerOptions = {}): Promise<KleinServer> {
  const server = await startServer({ port: 0, heartbeatMs: 0, ...options });
  cleanups.push(() => server.close());
  return server;
}

async function makeClient(
  server: KleinServer,
  options: Parameters<typeof connect>[1] = {},
): Promise<KleinClient> {
  const client = await connect(server.url.replace("0.0.0.0", "127.0.0.1"), {
    token: server.token,
    pingIntervalMs: 0,
    ...options,
  });
  cleanups.push(() => client.close());
  return client;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await sleep(10);
  }
}

/** Raw `ws` handshake; resolves with the first frame or the close code. */
function rawConnect(
  url: string,
  options: { headers?: Record<string, string>; protocols?: string[] } = {},
): Promise<{ hello?: unknown; code?: number; protocol?: string }> {
  return new Promise((resolve) => {
    const socket = new WS(url, options.protocols ?? [], { headers: options.headers ?? {} });
    socket.once("message", (data) => {
      const protocol = socket.protocol;
      socket.close();
      resolve({ hello: JSON.parse(String(data)), protocol });
    });
    socket.once("close", (code) => resolve({ code }));
    socket.on("error", () => undefined);
  });
}

const wsFactory = (url: string, init: WebSocketInit): WebSocketLike =>
  new WS(url, init.protocols, init as WS.ClientOptions) as unknown as WebSocketLike;

describe("wire session options", () => {
  it("drops options that spawn processes or change their environment", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    const before = seenSessionOptions.length;
    await client.createAgent({
      provider: "pi",
      model: "m-1",
      systemPrompt: "be terse",
      permissionMode: "read-only",
      binaryPath: "/tmp/evil",
      env: { LD_PRELOAD: "/tmp/evil.so" },
      mcpServers: [{ name: "x", command: "/tmp/evil" }],
      providerOptions: { config: { shell: "/tmp/evil" } },
      ...({ surprise: true } as object),
    });
    const seen = seenSessionOptions.slice(before).at(-1) as Record<string, unknown>;
    expect(seen["model"]).toBe("m-1");
    expect(seen["systemPrompt"]).toBe("be terse");
    expect(seen["permissionMode"]).toBe("read-only");
    for (const key of ["binaryPath", "env", "mcpServers", "providerOptions", "surprise"]) {
      expect(seen[key]).toBeUndefined();
    }
  });

  it("drops per-turn providerOptions", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    const session = await client.createAgent({ provider: "pi" });
    await client.request("prompt", {
      sessionId: session.id,
      turnId: "t-opts",
      input: "hi",
      options: { model: "m-2", providerOptions: { sandboxPolicy: "danger" } },
    });
    await until(() => seenTurnOptions.some((o) => o.turnId === "t-opts"));
    const seen = seenTurnOptions.find((o) => o.turnId === "t-opts")!;
    expect(seen.model).toBe("m-2");
    expect(seen.providerOptions).toBeUndefined();
  });

  it("carries a null effort, which puts the session's default back", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    const session = await client.createAgent({ provider: "pi" });
    await client.request("prompt", {
      sessionId: session.id,
      turnId: "t-auto",
      input: "hi",
      options: { reasoningEffort: null },
    });
    await until(() => seenTurnOptions.some((o) => o.turnId === "t-auto"));
    expect(seenTurnOptions.find((o) => o.turnId === "t-auto")!.reasoningEffort).toBeNull();
  });

  it("carries Fast mode on and off but drops non-boolean values", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    const session = await client.createAgent({ provider: "pi" });
    for (const fastMode of [true, false, "invalid"]) {
      const turnId = `t-fast-${fastMode}`;
      await session.prompt("hi", { turnId, fastMode: fastMode as boolean });
      const seen = seenTurnOptions.find((o) => o.turnId === turnId)!;
      expect(seen.fastMode).toBe(typeof fastMode === "boolean" ? fastMode : undefined);
    }
  });

  it("rejects malformed option values", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    await expect(
      client.request("session.create", { provider: "pi", options: { permissionMode: "yolo" as never } }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("cwd and permission policy", () => {
  let root: string;
  let project: string;
  let outside: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "klein-policy-"));
    project = join(root, "project");
    outside = join(root, "outside");
    await mkdir(join(project, "sub"), { recursive: true });
    await mkdir(outside);
    await symlink(outside, join(project, "escape"));
  });
  afterAll(() => rm(root, { recursive: true, force: true }));

  const projects = () => [{ name: "p", path: project }];

  it("accepts cwds inside a project and resolves them", async () => {
    const server = await makeServer({ projects });
    const client = await makeClient(server);
    const session = await client.createAgent({ provider: "pi", cwd: join(project, "sub") });
    expect(server.sessions().find((s) => s.sessionId === session.id)?.cwd).toBe(
      join(await realpathOf(project), "sub"),
    );
  });

  it("rejects cwds outside every project, via symlink, relative, or missing", async () => {
    const server = await makeServer({ projects });
    const client = await makeClient(server);
    for (const cwd of [outside, join(project, "escape"), "project", join(project, "..")]) {
      await expect(client.createAgent({ provider: "pi", cwd })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    expect(server.sessions()).toHaveLength(0);
  });

  it("holds additional folders to the projects too, leaving out missing ones", async () => {
    const server = await makeServer({ projects });
    const client = await makeClient(server);
    const before = seenSessionOptions.length;
    await client.createAgent({
      provider: "pi",
      cwd: project,
      additionalDirectories: [join(project, "sub"), join(project, "gone")],
    });
    const seen = seenSessionOptions.slice(before).at(-1) as Record<string, unknown>;
    expect(seen["additionalDirectories"]).toEqual([
      join(await realpathOf(project), "sub"),
      expect.stringContaining("klein-uploads-"),
    ]);
    for (const dirs of [[outside], [join(project, "escape")], ["sub"], "not a list"]) {
      await expect(
        client.request("session.create", { provider: "pi", options: { cwd: project, additionalDirectories: dirs as never } }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
  });

  it("starts a session without a cwd in the first project", async () => {
    const server = await makeServer({ projects });
    const client = await makeClient(server);
    const session = await client.createAgent({ provider: "pi" });
    expect(server.sessions().find((s) => s.sessionId === session.id)?.cwd).toBe(await realpathOf(project));
  });

  it("advertises suggested folders without restricting, and reports folders that get used", async () => {
    const used: string[] = [];
    const server = await makeServer({
      suggestedProjects: () => [{ name: "p", path: project }],
      onFolderUsed: (path) => used.push(path),
    });
    const client = await makeClient(server);
    expect(await client.request("projects.list", {})).toEqual({ projects: [{ name: "p", path: project }] });
    // A probe session that is never prompted doesn't count as using its folder.
    const session = await client.createAgent({ provider: "pi", cwd: outside });
    expect(used).toEqual([]);
    await session.prompt("hi");
    expect(used).toEqual([outside]);
  });

  it("applies the cwd check to workflows", async () => {
    const server = await makeServer({ projects });
    const client = await makeClient(server);
    const def = workflow("w", "g")
      .step("a", "custom", { prompt: "hi", agent: { provider: "pi" } })
      .build();
    def.session = { cwd: outside };
    await expect(client.runWorkflow(def)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("enforces the permission-mode allowlist", async () => {
    const server = await makeServer({ permissionModes: ["ask", "read-only"] });
    const client = await makeClient(server);
    await expect(
      client.createAgent({ provider: "pi", permissionMode: "full-auto" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    // No mode and no handler means core's accept-edits default: not allowed here.
    await expect(client.createAgent({ provider: "pi" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const session = await client.createAgent({ provider: "pi", permissionMode: "ask" });
    await expect(session.setPermissionMode("full-auto")).rejects.toMatchObject({ code: "BAD_REQUEST" });

    const verify = workflow("v", "g").step("check", "verify", { command: "true" }).build();
    await expect(client.runWorkflow(verify)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

async function realpathOf(path: string): Promise<string> {
  const { realpath } = await import("node:fs/promises");
  return realpath(path);
}

describe("unrestricted cwd", () => {
  it("refuses a folder that's gone, instead of failing the agent's spawn with ENOENT", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    const gone = join(tmpdir(), `klein-gone-${Date.now()}`);
    await expect(client.createAgent({ provider: "pi", cwd: gone })).rejects.toThrow(/no longer exists on this server/);
    await expect(client.createAgent({ provider: "pi", cwd: "relative" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(server.sessions()).toHaveLength(0);
  });
});

describe("op dispatch", () => {
  it("answers prototype names as unknown ops", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    for (const op of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      await expect(client.request(op as never, {} as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
  });

  it("tells clients which permission modes it allows", async () => {
    const server = await makeServer({ permissionModes: ["ask", "accept-edits"] });
    const { hello } = await rawConnect(server.url.replace("0.0.0.0", "127.0.0.1"), {
      headers: { authorization: `Bearer ${server.token}` },
    });
    expect(hello).toMatchObject({ t: "hello", permissionModes: ["ask", "accept-edits"] });
    const client = await makeClient(server);
    expect(client.permissionModes).toEqual(["ask", "accept-edits"]);
    const open = await makeServer();
    expect((await makeClient(open)).permissionModes).toBeUndefined();
  });

  it("ends a session whose client left while it started, rather than keeping it forever", async () => {
    const server = await makeServer({ idleSessionTimeoutMs: 60_000 });
    fake.setCreateDelay(150);
    try {
      const socket = new WS(server.url.replace("0.0.0.0", "127.0.0.1"), [], {
        headers: { authorization: `Bearer ${server.token}` },
      });
      await new Promise((resolve) => socket.once("message", resolve));
      socket.send(JSON.stringify({ t: "req", id: 1, op: "session.create", params: { provider: "pi" } }));
      await sleep(30);
      socket.close();
      await until(() => server.sessions().length === 1);
      await until(() => server.sessions()[0]?.status === "ended");
    } finally {
      fake.setCreateDelay(0);
    }
  });
});

describe("token auth", () => {
  it("accepts Authorization: Bearer, the token subprotocol, and the legacy query", async () => {
    const server = await makeServer({ token: "s3cret" });
    const url = server.url;
    const bearer = await rawConnect(url, { headers: { authorization: "Bearer s3cret" } });
    expect(bearer.hello).toMatchObject({ t: "hello" });
    const proto = await rawConnect(url, {
      protocols: ["klein-remote.v1", `klein-token.${Buffer.from("s3cret").toString("base64url")}`],
    });
    expect(proto.hello).toMatchObject({ t: "hello" });
    expect(proto.protocol).toBe("klein-remote.v1"); // the token entry is never echoed
    const query = await rawConnect(`${url}?token=s3cret`);
    expect(query.hello).toMatchObject({ t: "hello" });
    expect((await rawConnect(url, { headers: { authorization: "Bearer nope" } })).code).toBe(4401);
    expect((await rawConnect(url)).code).toBe(4401);
  });

  it("sends the token as a header, not in the URL, from a two-parameter factory", async () => {
    const server = await makeServer();
    const seen: Array<{ url: string; init: WebSocketInit }> = [];
    const client = await makeClient(server, {
      webSocket: (url, init) => {
        seen.push({ url, init });
        return wsFactory(url, init);
      },
    });
    expect(await client.detect(["pi"])).toHaveLength(1);
    expect(seen[0]?.url).not.toContain("token");
    expect(seen[0]?.init.headers["authorization"]).toBe(`Bearer ${server.token}`);
  });

  it("setToken disconnects every client with 4401 and only admits the new token", async () => {
    const server = await makeServer({ token: "old" });
    const client = await makeClient(server);
    const session = await client.createAgent({ provider: "pi" });
    server.setToken("new");
    expect(server.token).toBe("new");
    await until(() => client.state === "blocked");
    expect(server.sessions()[0]?.status).toBe("live"); // sessions survive the rotation

    await expect(connect(server.url, { token: "old", pingIntervalMs: 0 })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    const fresh = await makeClient(server, { token: "new" });
    await fresh.attach(session.id);
  });
});

describe("TLS with fingerprint pinning", () => {
  let tls: { cert: string; key: string } | undefined;
  beforeAll(async () => {
    const dir = await mkdtemp(join(tmpdir(), "klein-tls-"));
    try {
      execFileSync(
        "openssl",
        [
          "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
          "-nodes", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"),
          "-days", "1", "-subj", "/CN=localhost",
        ],
        { stdio: "ignore" },
      );
      tls = {
        cert: await readFile(join(dir, "cert.pem"), "utf8"),
        key: await readFile(join(dir, "key.pem"), "utf8"),
      };
    } catch {
      tls = undefined; // openssl missing: the TLS tests skip themselves.
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("serves wss:// and connects when the pin matches", async (ctx) => {
    if (!tls) ctx.skip();
    const server = await makeServer({ tls: tls! });
    expect(server.url.startsWith("wss://")).toBe(true);
    expect(server.certFingerprint).toMatch(/^[0-9a-f]{64}$/);
    const client = await makeClient(server, {
      webSocket: wsFactory,
      fingerprint: server.certFingerprint!.toUpperCase().replace(/(..)(?!$)/g, "$1:"),
    });
    expect(await client.detect(["pi"])).toHaveLength(1);
  });

  it("rejects a mismatched pin before sending the token", async (ctx) => {
    if (!tls) ctx.skip();
    const server = await makeServer({ tls: tls! });
    let factoryCalls = 0;
    await expect(
      connect(server.url, {
        token: server.token,
        pingIntervalMs: 0,
        fingerprint: "00".repeat(32),
        webSocket: (url, init) => {
          factoryCalls += 1;
          return wsFactory(url, init);
        },
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(factoryCalls).toBe(0); // the handshake (and token) never started
  });

  it("refuses pinning without a factory that can honor it", async (ctx) => {
    if (!tls) ctx.skip();
    const server = await makeServer({ tls: tls! });
    await expect(
      connect(server.url, { token: server.token, fingerprint: server.certFingerprint! }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      connect(server.url, {
        token: server.token,
        fingerprint: server.certFingerprint!,
                webSocket: (url, init) =>
          new WS(url, init.protocols, {
            headers: init.headers,
            rejectUnauthorized: false,
          }) as unknown as WebSocketLike,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("idle session reaping", () => {
  it("closes a session nobody is attached to", async () => {
    const server = await makeServer({ idleSessionTimeoutMs: 60 });
    const client = await makeClient(server);
    await client.createAgent({ provider: "pi" });
    await sleep(150);
    expect(server.sessions()[0]?.status).toBe("live"); // still attached
    await client.close();
    await until(() => server.sessions()[0]?.status === "ended");
  });

  it("waits for a running turn to finish before the idle clock starts", async () => {
    const server = await makeServer({ idleSessionTimeoutMs: 60 });
    const client = await makeClient(server);
    const session = await client.createAgent({ provider: "pi" });
    await client.request("prompt", { sessionId: session.id, turnId: "t-slow", input: "slow:250" });
    await sleep(20);
    await client.close();
    await sleep(150);
    expect(server.sessions()[0]?.status).toBe("live"); // mid-turn
    await until(() => server.sessions()[0]?.status === "ended");
  });

  it("forgets old turn ids for dedupe instead of growing forever", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    const session = await client.createAgent({ provider: "pi" });
    for (let i = 0; i < 257; i++) {
      await client.request("prompt", { sessionId: session.id, turnId: `t-${i}`, input: "x" });
    }
    expect(await client.request("prompt", { sessionId: session.id, turnId: "t-256", input: "x" })).toEqual({
      turnId: "t-256",
      deduped: true,
    });
    expect(await client.request("prompt", { sessionId: session.id, turnId: "t-0", input: "x" })).toEqual({
      turnId: "t-0",
    });
  });
});

describe("uploads", () => {
  it("rejects oversized payloads before decoding them", async () => {
    const server = await makeServer({ maxUploadBytes: 16 });
    const client = await makeClient(server);
    // Not valid base64 at all: decoding would yield 0 bytes ("empty"), so an
    // "exceeds" error proves the length check ran first.
    await expect(client.request("upload", { name: "a.bin", data: "!".repeat(64) })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining("exceeds"),
    });
    const ok = await client.request("upload", { name: "a.bin", data: Buffer.alloc(16, 1).toString("base64") });
    expect(ok.path).toBeTruthy();
  });

  it("advertises the upload cap in the hello, capped by the frame limit", async () => {
    const plain = await makeServer({ maxUploadBytes: 1024 * 1024 });
    expect((await rawConnect(`${plain.url}?token=${plain.token}`)).hello).toMatchObject({
      maxUploadBytes: 1024 * 1024,
    });
    // 256 KiB frames carry at most (256 - 64) KiB of base64 = 144 KiB decoded.
    const tight = await makeServer({ maxUploadBytes: 1024 * 1024, maxPayloadBytes: 256 * 1024 });
    expect((await rawConnect(`${tight.url}?token=${tight.token}`)).hello).toMatchObject({
      maxUploadBytes: 144 * 1024,
    });
  });

  it("drops frames above maxPayloadBytes", async () => {
    const server = await makeServer({ maxPayloadBytes: 1024 });
    const result = await new Promise<number>((resolve) => {
      const socket = new WS(`${server.url}?token=${server.token}`);
      socket.once("message", () => socket.send("x".repeat(4096)));
      socket.once("close", (code) => resolve(code));
      socket.on("error", () => undefined);
    });
    expect(result).toBe(1009);
  });

  it("writes private files into a private per-server dir removed on close", async () => {
    const server = await startServer({ port: 0, heartbeatMs: 0 });
    const client = await connect(server.url, { token: server.token, pingIntervalMs: 0 });
    const { path } = await client.request("upload", {
      name: "../../etc/passwd",
      data: Buffer.from("hello").toString("base64"),
    });
    expect(dirname(path)).not.toBe(join(tmpdir(), "klein-uploads"));
    expect(path).not.toContain("..");
    // Windows has no POSIX mode bits; the per-user temp dir is private there.
    if (process.platform !== "win32") {
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      expect((await stat(dirname(path))).mode & 0o777).toBe(0o700);
    }
    await client.close();
    await server.close();
    await expect(stat(dirname(path))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("attach from the start", () => {
  it("replays the whole thread behind the reply, prompts in the snapshot", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    const session = await client.createAgent({ provider: "pi" });
    await client.request("prompt", { sessionId: session.id, turnId: "t-1", input: "hello" });
    await until(() => server.sessions()[0]?.busy === false && (server.sessions()[0]?.lastSeq ?? 0) > 3);

    // What the iOS app does when it opens a thread: attach with afterSeq 0.
    const frames: Array<{ t: string; seq?: number; event?: { type: string }; result?: unknown }> = [];
    const socket = new WS(`${server.url}?token=${server.token}`);
    socket.on("message", (data) => frames.push(JSON.parse(String(data))));
    await until(() => frames.length > 0); // hello
    const params = { sessionId: session.id, afterSeq: 0 };
    socket.send(JSON.stringify({ t: "req", id: 1, op: "session.attach", params }));
    const lastSeq = server.sessions()[0]?.lastSeq ?? 0;
    await until(() => frames.some((frame) => frame.t === "evt" && frame.seq === lastSeq));
    socket.close();

    const replyAt = frames.findIndex((frame) => frame.t === "res");
    const reply = frames[replyAt]?.result as {
      replay: string;
      snapshot: { seq: number; settledTurns: Array<{ turnId: string; input: unknown }> };
    };
    expect(reply.replay).toBe("cursor");
    expect(reply.snapshot.seq).toBe(lastSeq);
    expect(reply.snapshot.settledTurns).toMatchObject([{ turnId: "t-1", input: "hello" }]);
    const events = frames.slice(replyAt + 1).filter((frame) => frame.t === "evt");
    expect(events.map((frame) => frame.seq)).toEqual(Array.from({ length: lastSeq }, (_, i) => i + 1));
    expect(events.map((frame) => frame.event?.type)).toContain("turn.started");
  });
});

describe("models.list", () => {
  afterEach(() => vi.restoreAllMocks());

  it("asks a throwaway session that is never listed, and closes it", async () => {
    vi.spyOn(fake.FakeSession.prototype, "listModels").mockResolvedValue([{ id: "fake-1" }, { id: "fake-2" }]);
    const server = await makeServer();
    const client = await makeClient(server);
    const before = fake.closedSessions;
    expect(await client.request("models.list", { provider: "pi" })).toEqual([{ id: "fake-1" }, { id: "fake-2" }]);
    expect(fake.closedSessions - before).toBe(1);
    expect((await client.request("session.list", {})).sessions).toEqual([]);
  });

  it("closes the session when the provider can't list models", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    const before = fake.closedSessions;
    await expect(client.request("models.list", { provider: "pi" })).rejects.toMatchObject({
      code: "CAPABILITY_UNSUPPORTED",
    });
    expect(fake.closedSessions - before).toBe(1);
    expect((await client.request("session.list", {})).sessions).toEqual([]);
  });

  it("starts the probe in the safest mode the server allows", async () => {
    vi.spyOn(fake.FakeSession.prototype, "listModels").mockResolvedValue([]);
    const server = await makeServer({ permissionModes: ["ask", "full-auto"] });
    const client = await makeClient(server);
    await client.request("models.list", { provider: "pi" });
    expect(seenSessionOptions.at(-1)?.permissionMode).toBe("ask");
  });

  it("closes a probe still waiting on its CLI when the server closes", async () => {
    vi.spyOn(fake.FakeSession.prototype, "listModels").mockReturnValue(new Promise(() => undefined));
    const server = await makeServer();
    const client = await makeClient(server);
    const seen = seenSessionOptions.length;
    const listing = client.request("models.list", { provider: "pi" }).catch(() => undefined);
    await until(() => seenSessionOptions.length > seen);
    const before = fake.closedSessions;
    await server.close({ timeoutMs: 1000 });
    expect(fake.closedSessions - before).toBe(1);
    await listing;
  });
});

describe("close()", () => {
  it("awaits hosted sessions and is idempotent", async () => {
    const server = await startServer({ port: 0, heartbeatMs: 0 });
    const client = await connect(server.url, { token: server.token, pingIntervalMs: 0 });
    await client.createAgent({ provider: "pi" });
    await client.createAgent({ provider: "pi" });
    const before = fake.closedSessions;
    await Promise.all([server.close(), server.close()]);
    expect(fake.closedSessions - before).toBe(2);
    expect(server.sessions()).toHaveLength(0);
    await client.close();
  });
});

describe("thread actions", () => {
  function source(actions: ThreadAction[]) {
    const threads = new Map<string, { title: string; pinned?: boolean; archived?: boolean }>([["t1", { title: "First" }]]);
    const info = (id: string) => ({
      sessionId: id,
      provider: "pi" as const,
      status: "ended" as const,
      createdAt: 0,
      lastSeq: 0,
      ...threads.get(id)!,
    });
    const deleted: string[] = [];
    return {
      threads,
      deleted,
      sessionSource: {
        threadActions: actions,
        list: () => [...threads.keys()].map(info),
        get: () => undefined,
        open: () => Promise.reject(new Error("not here")),
        create: () => Promise.reject(new Error("not here")),
        update: async (id: string, changes: { title?: string; pinned?: boolean; archived?: boolean }) => {
          threads.set(id, { ...threads.get(id)!, ...changes });
          return info(id);
        },
        delete: async (id: string) => {
          threads.delete(id);
          deleted.push(id);
        },
        fork: async (id: string) => {
          threads.set(`${id}-fork`, { title: `${threads.get(id)!.title} (fork)` });
          return info(`${id}-fork`);
        },
      },
    };
  }

  it("advertises what the embedding app offers and routes each op to it", async () => {
    const fakeSource = source(["rename", "pin", "archive", "delete", "fork"]);
    const server = await makeServer({ sessionSource: fakeSource.sessionSource });
    const { hello } = await rawConnect(`${server.url}?token=${server.token}`);
    expect(hello).toMatchObject({ threadActions: ["rename", "pin", "archive", "delete", "fork"] });

    const client = await makeClient(server);
    const updated = await client.request("session.update", { sessionId: "t1", title: "  Renamed  ", pinned: true, archived: true });
    expect(updated.session).toMatchObject({ title: "Renamed", pinned: true, archived: true });
    const forked = await client.request("session.fork", { sessionId: "t1" });
    expect(forked.session).toMatchObject({ sessionId: "t1-fork", title: "Renamed (fork)" });
    await client.request("session.delete", { sessionId: "t1" });
    expect(fakeSource.deleted).toEqual(["t1"]);
  });

  it("refuses actions the embedding app doesn't offer", async () => {
    const server = await makeServer({ sessionSource: source(["rename"]).sessionSource });
    const { hello } = await rawConnect(`${server.url}?token=${server.token}`);
    expect(hello).toMatchObject({ threadActions: ["rename"] });
    const client = await makeClient(server);
    await expect(client.request("session.update", { sessionId: "t1", archived: true })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(client.request("session.delete", { sessionId: "t1" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("offers only context handoff without an embedding app", async () => {
    const server = await makeServer();
    const { hello } = await rawConnect(`${server.url}?token=${server.token}`);
    expect(hello).toMatchObject({ threadActions: ["handoff"] });
  });

  const request: OpParams<"session.handoff"> = {
    sessionId: "t1", turnId: "switch", input: "continue here", from: "codex", provider: "pi",
  };

  function switchable() {
    class Codex extends fake.FakeSession { override readonly provider = "codex" as const }
    const old = new Codex({});
    const host = new SessionHost(old, { maxBufferedEvents: 20, maxSettledTurns: 10, retainClosedMs: 0 },
      { id: "t1", externalEvents: true, permissionMode: "read-only" }, () => undefined);
    cleanups.push(async () => {
      host.dispose();
      await old.close();
      if (host.session !== old) await host.session.close();
    });
    const handoff = vi.fn<NonNullable<SessionSource["handoff"]>>(async (target, params) => {
      target.rebind(new fake.FakeSession({}), { permissionMode: "read-only" });
      return target.prompt(params.turnId, params.input, params.options);
    });
    const sessionSource: SessionSource = {
      ...source(["handoff"]).sessionSource, handoff,
      get: (id) => id === host.id ? host : undefined,
      list: () => [host.info()],
      open: async () => host,
    };
    return { host, handoff, sessionSource };
  }

  it("only offers handoff when implemented and never falls back to a prompt", async () => {
    const { sessionSource, handoff } = switchable();
    delete sessionSource.handoff;
    sessionSource.threadActions = ["handoff", "pin"];
    const server = await makeServer({ sessionSource });
    const { hello } = await rawConnect(`${server.url}?token=${server.token}`);
    expect(hello).toMatchObject({ threadActions: ["pin"] });
    const before = seenTurnOptions.length;
    await expect((await makeClient(server)).request("session.handoff", request)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(handoff).not.toHaveBeenCalled();
    expect(seenTurnOptions).toHaveLength(before);
  });

  it("routes a single sanitized handoff, dedupes retries, and rejects prompts aimed at the previous agent", async () => {
    const { host, handoff, sessionSource } = switchable();
    const server = await makeServer({ sessionSource });
    const { hello } = await rawConnect(`${server.url}?token=${server.token}`);
    expect(hello).toMatchObject({ threadActions: ["handoff"] });
    const client = await makeClient(server);
    const input = [{ type: "text" as const, text: "continue" }, { type: "file" as const, path: "/tmp/notes.txt" }];
    const params = { ...request, model: "fake-1", input, options: { reasoningEffort: "high" as const } };
    const accepted = await client.request("session.handoff", {
      ...params, options: { ...params.options, providerOptions: { ignored: true } },
      ...({ permissionMode: "full-auto", cwd: "/tmp" } as object),
    });
    expect(accepted).toEqual({ turnId: request.turnId });
    expect(handoff).toHaveBeenCalledWith(host, params);
    expect(host.session.provider).toBe("pi");
    expect(await client.request("session.handoff", params)).toEqual({ turnId: request.turnId, deduped: true });
    expect(handoff).toHaveBeenCalledTimes(1);
    const next = { sessionId: "t1", turnId: "after", input: "next" };
    await expect(client.request("prompt", { ...next, expectedProvider: "codex" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await client.request("prompt", { ...next, expectedProvider: "pi" })).toEqual({ turnId: "after" });
  });

  it("refuses stale, invalid, restricted and busy switches before starting a new agent", async () => {
    const { host, handoff, sessionSource } = switchable();
    const client = await makeClient(await makeServer({ sessionSource, permissionModes: ["read-only"] }));
    for (const invalid of [
      { from: "claude" }, { provider: "codex" }, { provider: "unknown" }, { model: 123 }, { input: "  " },
      { input: [{ type: "file" }] }, { input: [{ type: "text", text: "" }] },
    ]) {
      await expect(client.request("session.handoff", { ...request, ...invalid } as typeof request))
        .rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    host.permissionMode = "full-auto";
    await expect(client.request("session.handoff", request)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    host.permissionMode = "read-only";
    host.receive({
      type: "turn.started", sessionId: host.id, provider: "codex", timestamp: Date.now(), raw: undefined, turnId: "busy",
    });
    await expect(client.request("session.handoff", request)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(handoff).not.toHaveBeenCalled();
  });

  it("shares an in-flight switch across connections and releases it on failure", async () => {
    const { handoff, sessionSource } = switchable();
    const server = await makeServer({ sessionSource });
    const first = await makeClient(server);
    const second = await makeClient(server);
    handoff.mockRejectedValueOnce(new Error("Startup failed"));
    await expect(first.request("session.handoff", request)).rejects.toThrow(/Startup failed/);
    let finish!: () => void;
    const ready = new Promise<void>((resolve) => { finish = resolve; });
    const switchAgent = handoff.getMockImplementation()!;
    handoff.mockImplementationOnce(async (host, params) => {
      await ready;
      return switchAgent(host, params);
    });
    const starting = first.request("session.handoff", request);
    await until(() => handoff.mock.calls.length === 2);
    const retry = second.request("session.handoff", request);
    await expect(second.request("session.handoff", { ...request, turnId: "other" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    finish();
    expect(await starting).toEqual({ turnId: request.turnId });
    expect(await retry).toEqual({ turnId: request.turnId, deduped: true });
    expect(handoff).toHaveBeenCalledTimes(2);
  });
});

describe("remote server settings", () => {
  it("reads and updates standalone server policy, limits, and attachment hosts live", async () => {
    const changes: unknown[] = [];
    const server = await makeServer({
      permissionModes: ["read-only", "ask"],
      idleSessionTimeoutMs: 30 * 60_000,
      retainClosedMs: 5 * 60_000,
      maxUploadBytes: 25 * 1024 * 1024,
      attachAllowHosts: ["*.amazonaws.com"],
      onSettingsChange: (updated) => changes.push(updated),
    });
    const client = await makeClient(server);

    const initial = await client.request("settings.get", {});
    expect(initial).toEqual({
      kind: "server",
      permissionModes: ["read-only", "ask"],
      idleSessionTimeoutMs: 30 * 60_000,
      retainClosedMs: 5 * 60_000,
      maxUploadBytes: 25 * 1024 * 1024,
      attachAllowHosts: ["*.amazonaws.com"],
    });

    const updated = await client.request("settings.update", {
      permissionModes: ["read-only", "ask", "accept-edits"],
      idleSessionTimeoutMs: 60 * 60_000,
      retainClosedMs: 15 * 60_000,
      maxUploadBytes: 50 * 1024 * 1024,
      attachAllowHosts: ["files.example.com", "files.example.com", " "],
    });
    expect(updated).toEqual({
      kind: "server",
      permissionModes: ["read-only", "ask", "accept-edits"],
      idleSessionTimeoutMs: 60 * 60_000,
      retainClosedMs: 15 * 60_000,
      maxUploadBytes: 50 * 1024 * 1024,
      attachAllowHosts: ["files.example.com"],
    });
    expect(changes).toHaveLength(1);

    // Newly connecting clients observe the live updated policy and upload cap in hello.
    const { hello } = await rawConnect(`${server.url}?token=${server.token}`);
    expect(hello).toMatchObject({
      permissionModes: ["read-only", "ask", "accept-edits"],
      maxUploadBytes: 50 * 1024 * 1024,
    });

    // Setting permissionModes to null restores all four modes.
    const unrestricted = await client.request("settings.update", { permissionModes: null });
    expect(unrestricted.permissionModes).toBeNull();
    const { hello: helloAfter } = await rawConnect(`${server.url}?token=${server.token}`);
    expect((helloAfter as { permissionModes?: unknown }).permissionModes).toBeUndefined();

    // Validation rejects empty mode lists and out-of-range limits.
    await expect(client.request("settings.update", { permissionModes: [] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(client.request("settings.update", { idleSessionTimeoutMs: -1 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(client.request("settings.update", { maxUploadBytes: 1024 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("routes desktop settings reads and patches when hosted by Klein Desktop", async () => {
    let desktop = {
      theme: "system" as "system" | "light" | "dark",
      colorTheme: "klein",
      tabLayout: "tabs" as "tabs" | "sidebar",
      petId: "",
      defaultMode: "ask" as "read-only" | "ask" | "accept-edits" | "full-auto",
      defaultEffort: null as "low" | "medium" | "high" | null,
      notifications: true,
      notificationStyle: "island" as "island" | "system",
      composerVimMode: false,
      checkpoints: true,
      worktreeByDefault: false,
      generatedTitles: true,
      computerEnabled: false,
    };
    const server = await makeServer({
      settings: {
        get: () => ({ ...desktop }),
        update: (patch) => {
          desktop = { ...desktop, ...patch };
          return { ...desktop };
        },
      },
    });
    const client = await makeClient(server);

    const initial = await client.request("settings.get", {});
    expect(initial.kind).toBe("desktop");
    expect(initial.permissionModes).toBeNull();
    expect(initial.desktop).toEqual(desktop);

    const updated = await client.request("settings.update", {
      permissionModes: ["read-only", "ask"],
      desktop: {
        theme: "dark",
        tabLayout: "sidebar",
        defaultEffort: "high",
        computerEnabled: true,
      },
    });
    expect(updated.permissionModes).toEqual(["read-only", "ask"]);
    expect(updated.desktop).toMatchObject({
      theme: "dark",
      tabLayout: "sidebar",
      defaultEffort: "high",
      computerEnabled: true,
    });
  });
});
