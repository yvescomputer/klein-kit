import http from "node:http";
import net from "node:net";
import { readFile } from "node:fs/promises";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import WS from "ws";
import { connect } from "@klein-kit/client";
import type { AppearanceInfo } from "@klein-kit/protocol";
import { memoryMcpStore, startServer } from "../src/index.js";
import type { KleinServer, KleinServerOptions } from "../src/index.js";
import { FakeSession, installFakeProvider } from "./fake-provider.js";

beforeAll(() => installFakeProvider());

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function makeServer(options: KleinServerOptions = {}): Promise<KleinServer> {
  const server = await startServer({ port: 0, heartbeatMs: 0, ...options });
  cleanups.push(() => server.close());
  return server;
}

function startTcpProxy(targetPort: number): Promise<{
  port: number;
  reset: () => void;
  stats: () => { c2s: number; s2c: number; total: number };
  close: () => Promise<void>;
}> {
  let c2s = 0;
  let s2c = 0;
  const sockets = new Set<net.Socket>();
  const proxy = net.createServer((clientSocket) => {
    clientSocket.setNoDelay(true);
    const upstream = net.connect(targetPort, "127.0.0.1");
    upstream.setNoDelay(true);
    sockets.add(clientSocket);
    sockets.add(upstream);
    clientSocket.on("data", (buf) => {
      c2s += buf.byteLength;
      upstream.write(buf);
    });
    upstream.on("data", (buf) => {
      s2c += buf.byteLength;
      clientSocket.write(buf);
    });
    const cleanup = () => {
      clientSocket.destroy();
      upstream.destroy();
      sockets.delete(clientSocket);
      sockets.delete(upstream);
    };
    clientSocket.on("error", cleanup);
    upstream.on("error", cleanup);
    clientSocket.on("close", cleanup);
    upstream.on("close", cleanup);
  });
  return new Promise((resolve) => {
    proxy.listen(0, "127.0.0.1", () => {
      const address = proxy.address() as net.AddressInfo;
      resolve({
        port: address.port,
        reset: () => {
          c2s = 0;
          s2c = 0;
        },
        stats: () => ({ c2s, s2c, total: c2s + s2c }),
        close: () => {
          for (const socket of sockets) socket.destroy();
          return new Promise((done) => proxy.close(() => done()));
        },
      });
    });
  });
}

function makeFakePng(sizeBytes: number): Buffer {
  const buf = Buffer.alloc(sizeBytes);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  for (let i = 8; i < sizeBytes; i++) {
    buf[i] = (((i * 2654435761) >>> 24) ^ ((i * 2246822519) >>> 16)) & 0xff;
  }
  return buf;
}

function makeAppearance(themeName = "nord"): AppearanceInfo {
  return {
    theme: themeName,
    mode: "dark",
    pet: "cat-1",
    themes: Array.from({ length: 12 }, (_, i) => ({
      id: `theme-${i}`,
      name: `Theme ${i}`,
      light: { background: "#ffffff", foreground: "#111111", accent: "#002fa7", sidebar: "#f5f5f5", muted: "#888888", popover: "#fafafa", red: "#cc241d", orange: "#d65d0e", yellow: "#d79921", green: "#98971a", cyan: "#689d6a", blue: "#458588", magenta: "#b16286" },
      dark: { background: "#111111", foreground: "#eeeeee", accent: "#3b82f6", sidebar: "#1a1a1a", muted: "#777777", popover: "#222222", red: "#fb4934", orange: "#fe8019", yellow: "#fabd2f", green: "#b8bb26", cyan: "#8ec07c", blue: "#83a598", magenta: "#d3869b" },
    })),
    pets: [
      { id: "cat-1", name: "Pixel Cat", description: "Desk companion", version: 2, updatedAt: 1_730_000_000_000 },
    ],
  };
}

describe("ETag conditional sync & models.list caching", () => {
  it("supports ifNoneMatch / notModified on session.list, projects.list, appearance.get, settings.get, and pets.sheet", async () => {
    let currentTheme = "nord";
    const png = makeFakePng(4096);
    const server = await makeServer({
      appearance: () => makeAppearance(currentTheme),
      petSheet: async (id) => (id === "cat-1" ? png : null),
      suggestedProjects: () => [{ name: "klein", path: "/work/klein" }],
    });
    const client = await connect(server.url, {
      token: server.token,
      pingIntervalMs: 0,
      webSocket: (url, init) => new WS(url, init.protocols, init),
    });
    cleanups.push(() => client.close());

    // Raw request without ifNoneMatch stays backwards-compatible (no etag injected)
    expect(await client.request("projects.list", {})).toEqual({
      projects: [{ name: "klein", path: "/work/klein" }],
    });

    // Conditional request with ifNoneMatch: "" returns etag, then repeat hits notModified
    const p1 = await client.request("projects.list", { ifNoneMatch: "" });
    expect(p1.etag).toBeTypeOf("string");
    expect(p1.notModified).toBeUndefined();
    const p2 = await client.request("projects.list", { ifNoneMatch: p1.etag! });
    expect(p2).toEqual({ projects: [], etag: p1.etag, notModified: true });

    // appearance.get returns notModified until theme changes
    const a1 = await client.request("appearance.get", { ifNoneMatch: "" });
    expect(a1.theme).toBe("nord");
    const a2 = await client.request("appearance.get", { ifNoneMatch: a1.etag! });
    expect(a2.notModified).toBe(true);
    expect(a2.themes).toEqual([]);
    currentTheme = "solarized";
    const a3 = await client.request("appearance.get", { ifNoneMatch: a1.etag! });
    expect(a3.notModified).toBeUndefined();
    expect(a3.theme).toBe("solarized");
    expect(a3.etag).not.toBe(a1.etag);

    // settings.get returns notModified until settings.update changes it
    const s1 = await client.request("settings.get", { ifNoneMatch: "" });
    const s2 = await client.request("settings.get", { ifNoneMatch: s1.etag! });
    expect(s2.notModified).toBe(true);
    await client.request("settings.update", { idleSessionTimeoutMs: 60_000 });
    const s3 = await client.request("settings.get", { ifNoneMatch: s1.etag! });
    expect(s3.notModified).toBeUndefined();
    expect(s3.idleSessionTimeoutMs).toBe(60_000);

    // pets.sheet returns notModified with empty data string
    const pet1 = await client.request("pets.sheet", { id: "cat-1", ifNoneMatch: "" });
    expect(Buffer.from(pet1.data, "base64").equals(png)).toBe(true);
    const pet2 = await client.request("pets.sheet", { id: "cat-1", ifNoneMatch: pet1.etag! });
    expect(pet2).toEqual({ data: "", etag: pet1.etag, notModified: true });

    // KleinClient ETag-cached helpers invalidate cleanly on server changes
    const list1 = await client.listSessions();
    expect(list1).toEqual([]);
    const created = await client.createAgent({ provider: "pi" });
    const list2 = await client.listSessions();
    expect(list2.map((s) => s.sessionId)).toEqual([created.id]);
    await created.detach();
  });

  it("caches models.list per server with single-flight deduplication and exposes models.catalog ETag", async () => {
    const spy = vi.spyOn(FakeSession.prototype, "listModels").mockResolvedValue([
      { id: "m1", displayName: "Model 1" },
      { id: "m2", displayName: "Model 2" },
    ]);
    const server = await makeServer();
    const client = await connect(server.url, {
      token: server.token,
      pingIntervalMs: 0,
      webSocket: (url, init) => new WS(url, init.protocols, init),
    });
    cleanups.push(() => client.close());

    // 10 concurrent calls coalesce into a SINGLE provider probe!
    const concurrent = await Promise.all(
      Array.from({ length: 10 }, () => client.request("models.list", { provider: "pi" })),
    );
    expect(spy).toHaveBeenCalledTimes(1);
    expect(concurrent[0]).toHaveLength(2);

    // models.catalog returns etag and hits notModified without re-probing
    const c1 = await client.request("models.catalog", { provider: "pi", ifNoneMatch: "" });
    expect(c1.models).toHaveLength(2);
    expect(c1.etag).toBeTruthy();
    const c2 = await client.request("models.catalog", { provider: "pi", ifNoneMatch: c1.etag! });
    expect(c2).toEqual({ models: [], etag: c1.etag, notModified: true });
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe("incremental session.attach (delta-attach)", () => {
  it("omits settledTurns on cursorOnly cursor replay, keeps full snapshot on gap, and honors maxSettledTurns", async () => {
    const server = await makeServer({ maxBufferedEvents: 20 });
    const client = await connect(server.url, {
      token: server.token,
      pingIntervalMs: 0,
      webSocket: (url, init) => new WS(url, init.protocols, init),
    });
    cleanups.push(() => client.close());

    const session = await client.createAgent({ provider: "pi" });
    for (let i = 0; i < 6; i++) {
      await session.prompt(`turn ${i} ${"payload ".repeat(20)}`);
    }
    const seqAfter6 = session.lastSeq;
    await session.detach();

    // Cursor replay with cursorOnly: true omits settledTurns!
    const cursorRes = await client.request("session.attach", {
      sessionId: session.id,
      afterSeq: seqAfter6,
      cursorOnly: true,
    });
    expect(cursorRes.replay).toBe("cursor");
    expect(cursorRes.snapshotTrimmed).toBe(true);
    expect(cursorRes.snapshot.settledTurns).toEqual([]);
    await client.request("session.detach", { sessionId: session.id });

    // Gap (afterSeq=1 fell off 20-event ring) with cursorOnly: true STILL returns full settledTurns!
    const gapRes = await client.request("session.attach", {
      sessionId: session.id,
      afterSeq: 1,
      cursorOnly: true,
    });
    expect(gapRes.replay).toBe("snapshot");
    expect(gapRes.snapshot.settledTurns).toHaveLength(6);
    await client.request("session.detach", { sessionId: session.id });

    // maxSettledTurns caps full snapshot to newest 2 turns
    const cappedRes = await client.request("session.attach", {
      sessionId: session.id,
      maxSettledTurns: 2,
    });
    expect(cappedRes.snapshotTrimmed).toBe(true);
    expect(cappedRes.snapshot.settledTurns).toHaveLength(2);
    expect(cappedRes.snapshot.settledTurns[1]?.input).toContain("turn 5");
  });
});

describe("binary HTTP blob endpoints (/blobs/upload & /blobs/pets/:id)", () => {
  it("uploads raw binary & gzipped files via HTTP and fetches pet sheets with 304 Not Modified", async () => {
    const png = makeFakePng(64 * 1024);
    const server = await makeServer({
      maxUploadBytes: 256 * 1024,
      petSheet: async (id) => (id === "cat-1" ? png : null),
    });
    const proxy = await startTcpProxy(server.port);
    cleanups.push(() => proxy.close());
    const client = await connect(`ws://127.0.0.1:${proxy.port}`, {
      token: server.token,
      pingIntervalMs: 0,
      webSocket: (url, init) => new WS(url, init.protocols, init),
    });
    cleanups.push(() => client.close());
    expect(client.serverCapabilities.has("http-blobs")).toBe(true);

    // 1. Compressible JSON upload uses gzip over HTTP -> massive wire reduction!
    const jsonBytes = Buffer.from(JSON.stringify({ rows: Array.from({ length: 400 }, (_, i) => ({ id: i, msg: "repeated log entry for compression test" })) }));
    proxy.reset();
    const up1 = await client.upload("logs.json", jsonBytes);
    const jsonStats = proxy.stats();
    expect((await readFile(up1.path)).equals(jsonBytes)).toBe(true);
    expect(jsonStats.c2s).toBeLessThan(jsonBytes.byteLength / 10);

    // 2. Binary PNG upload avoids +33% base64 bloat
    proxy.reset();
    const up2 = await client.upload("sheet.png", png);
    const pngStats = proxy.stats();
    expect((await readFile(up2.path)).equals(png)).toBe(true);
    expect(pngStats.c2s).toBeLessThan(png.byteLength + 1024);

    // 3. Pet sheet: initial fetch raw binary, 4 repeat fetches get 304 Not Modified (~150 bytes each)
    proxy.reset();
    const fetched1 = await client.fetchPetSheet("cat-1");
    expect(Buffer.from(fetched1).equals(png)).toBe(true);
    const firstFetchBytes = proxy.stats().total;
    expect(firstFetchBytes).toBeLessThan(png.byteLength + 1024);

    proxy.reset();
    for (let i = 0; i < 4; i++) {
      const cached = await client.fetchPetSheet("cat-1");
      expect(Buffer.from(cached).equals(png)).toBe(true);
    }
    const repeatFetchBytes = proxy.stats().total;
    expect(repeatFetchBytes).toBeLessThan(2048);

    // 4. Rejects unauthorized and zip-bomb uploads over HTTP
    const unauth = await fetch(`http://127.0.0.1:${server.port}/blobs/pets/cat-1`);
    expect(unauth.status).toBe(401);

    const bomb = gzipSync(Buffer.alloc(512 * 1024, 0x41)); // > 256 KiB cap when inflated
    const bombRes = await fetch(`http://127.0.0.1:${server.port}/blobs/upload?name=bomb.txt`, {
      method: "POST",
      headers: { authorization: `Bearer ${server.token}`, "content-encoding": "gzip" },
      body: bomb,
    });
    expect(bombRes.status).toBe(413);
  });
});

describe("MCP HTTP gzip/deflate compression & wire byte reductions", () => {
  it("compresses large MCP HTTP responses with gzip (>= 10x reduction) and decodes gzipped requests", async () => {
    const server = await makeServer({ mcp: memoryMcpStore() });
    const proxy = await startTcpProxy(server.port);
    cleanups.push(() => proxy.close());
    const client = await connect(`ws://127.0.0.1:${server.port}`, {
      token: server.token,
      pingIntervalMs: 0,
      webSocket: (url, init) => new WS(url, init.protocols, init),
    });
    cleanups.push(() => client.close());

    await client.request("mcp.configure", { enabled: true });
    const { secret } = await client.request("mcp.keys.create", { name: "bench" });
    const session = await client.createAgent({ provider: "pi" });
    for (let i = 0; i < 25; i++) {
      await session.prompt(`refactor module ${i} with clean code ${"x".repeat(400)}`);
    }

    const reqBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "get_transcript", arguments: { session_id: session.id, limit: 25 } },
    });

    const postMcp = (acceptEncoding: string, compressReq = false) =>
      new Promise<{ status: number; encoding: string | undefined; rawBody: Buffer }>((resolve, reject) => {
        const bodyBuf = compressReq ? gzipSync(Buffer.from(reqBody)) : Buffer.from(reqBody);
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: proxy.port,
            path: "/mcp",
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${secret}`,
              "accept-encoding": acceptEncoding,
              ...(compressReq ? { "content-encoding": "gzip" } : {}),
              "content-length": bodyBuf.byteLength,
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                encoding: res.headers["content-encoding"],
                rawBody: Buffer.concat(chunks),
              }),
            );
          },
        );
        req.on("error", reject);
        req.end(bodyBuf);
      });

    proxy.reset();
    const plain = await postMcp("identity");
    const plainBytes = proxy.stats().total;
    expect(plain.status).toBe(200);
    expect(plain.encoding).toBeUndefined();

    proxy.reset();
    const zipped = await postMcp("gzip, deflate", true);
    const zippedBytes = proxy.stats().total;
    expect(zipped.status).toBe(200);
    expect(zipped.encoding).toBe("gzip");
    expect(JSON.parse(gunzipSync(zipped.rawBody).toString("utf8"))).toEqual(
      JSON.parse(plain.rawBody.toString("utf8")),
    );
    expect(plainBytes / zippedBytes).toBeGreaterThan(10);
  });
});
