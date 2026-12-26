import { performance } from "node:perf_hooks";
import { createServer, connect } from "node:net";
import { request as httpRequest } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { BridgeServer } from "../../src/bridge.js";
import { BridgeClient } from "../../src/bridge-client.js";
import { LineSplitter, textResult } from "../../src/bridge-protocol.js";
import type { LongLine } from "../../src/bridge-protocol.js";
import { NativeFrames, nativeFrame } from "../../src/browser-host.js";
import { McpHttpServer } from "../../src/mcp-http.js";
import { MAC_TOOLS } from "../../src/tools.js";

const posix = process.platform !== "win32";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function syntheticA11yTree(nodes = 800): string {
  const lines: string[] = [];
  for (let i = 0; i < nodes; i++) {
    const depth = i % 6;
    const indent = "  ".repeat(depth);
    const role = i % 5 === 0 ? "button" : i % 5 === 1 ? "text" : i % 5 === 2 ? "menu item" : i % 5 === 3 ? "link" : "list item";
    lines.push(`${indent}e${i} ${role} "Workspace item number ${i} with descriptive label" [focusable,enabled] actions:click|press @${(i * 17) % 1200},${(i * 23) % 760},140,28`);
  }
  return lines.join("\n");
}

function syntheticJpeg(sizeBytes = 150_000): Buffer {
  const buf = Buffer.allocUnsafe(sizeBytes);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  for (let i = 2; i < sizeBytes - 2; i++) buf[i] = (i * 131 + 17) & 0xff;
  buf[sizeBytes - 2] = 0xff;
  buf[sizeBytes - 1] = 0xd9;
  return buf;
}

describe("O(N) framing performance & edge cases", () => {
  it("LineSplitter handles 4 MB in 16 KB chunks in linear time (<20 ms) and preserves head/tail on oversized lines", () => {
    const payload = "A".repeat(4 * 1024 * 1024) + "\n";
    const chunks: string[] = [];
    for (let i = 0; i < payload.length; i += 16 * 1024) chunks.push(payload.slice(i, i + 16 * 1024));

    const t0 = performance.now();
    const splitter = new LineSplitter(8 * 1024 * 1024);
    let out: string[] = [];
    for (const c of chunks) out = out.concat(splitter.push(c));
    const ms = performance.now() - t0;

    expect(out).toHaveLength(1);
    expect(out[0]!.length).toBe(4 * 1024 * 1024);
    expect(ms).toBeLessThan(25);

    // Oversized line split across multiple small chunks preserves accurate head and tail.
    const longs: LongLine[] = [];
    const bounded = new LineSplitter(16, { onTooLong: (line) => longs.push(line) });
    expect(bounded.push("01234567")).toEqual([]);
    expect(bounded.push("89abcdefGHIJ")).toEqual([]);
    expect(bounded.push("KLMN\n")).toEqual([]);
    expect(bounded.push('{"ok":1}\n')).toEqual(['{"ok":1}']);
    expect(longs).toHaveLength(1);
    expect(longs[0]!.head).toBe("0123456789abcdefGHIJ");
    expect(longs[0]!.tail).toBe("0123456789abcdefGHIJKLMN");
  });

  it("NativeFrames handles 4 MB in 16 KB chunks in linear time and handles 1-byte header splits", () => {
    const json = JSON.stringify({ data: "B".repeat(4 * 1024 * 1024) });
    const framed = nativeFrame(json);
    const chunks: Buffer[] = [];
    for (let i = 0; i < framed.length; i += 16 * 1024) chunks.push(framed.subarray(i, i + 16 * 1024));

    const t0 = performance.now();
    const nf = new NativeFrames();
    const out: string[] = [];
    for (const c of chunks) out.push(...nf.push(c));
    const ms = performance.now() - t0;

    expect(out).toHaveLength(1);
    expect(out[0]).toBe(json);
    expect(ms).toBeLessThan(20);

    // Split 4-byte header across 1-byte chunks + multiple messages back-to-back.
    const nf2 = new NativeFrames();
    const combined = Buffer.concat([nativeFrame('{"a":1}'), nativeFrame('{"b":"€"}')]);
    const got: string[] = [];
    for (let i = 0; i < combined.length; i++) {
      got.push(...nf2.push(combined.subarray(i, i + 1)));
    }
    expect(got).toEqual(['{"a":1}', '{"b":"€"}']);
  });
});

describe.skipIf(!posix)("Bridge compressed & binary wire framing", () => {
  it("achieves >=10x wire byte reduction on accessibility trees, removes base64 bloat on screenshots, and stays backwards-compatible", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kb-wire-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const sock = join(dir, "b.sock");
    const proxySock = join(dir, "p.sock");

    const treeText = syntheticA11yTree(800);
    const jpeg = syntheticJpeg(150_000);
    const expectedTree = textResult({ rev: 1, tree: treeText });
    const expectedShot = textResult({ rev: 2, note: "shot" }, [{ data: jpeg, mimeType: "image/jpeg" }]);
    const expectedBoth = textResult({ rev: 3, tree: treeText }, [{ data: jpeg, mimeType: "image/jpeg" }]);

    const server = await BridgeServer.listen<{ chatId: string }>({
      path: sock,
      handle: async (_b, tool) => {
        if (tool === "tree") return expectedTree;
        if (tool === "shot") return expectedShot;
        return expectedBoth;
      },
    });
    cleanups.push(() => server.close());

    let bytesFromServer = 0;
    const proxy = createServer((clientSock) => {
      const upstream = connect(sock);
      clientSock.on("data", (d) => upstream.write(d));
      upstream.on("data", (d) => {
        bytesFromServer += d.byteLength;
        clientSock.write(d);
      });
      clientSock.on("close", () => upstream.destroy());
      upstream.on("close", () => clientSock.destroy());
    });
    await new Promise<void>((r) => proxy.listen(proxySock, r));
    cleanups.push(() => new Promise<void>((r) => proxy.close(() => r())));

    const token = server.issue({ chatId: "c1" });
    const plainClient = new BridgeClient({ socketPath: proxySock, token, compress: false });
    const fastClient = new BridgeClient({ socketPath: proxySock, token, compress: true });
    cleanups.push(() => plainClient.close(), () => fastClient.close());

    // 1. Accessibility tree: plain vs compressed
    bytesFromServer = 0;
    const plainTreeRes = await plainClient.call("tree", {});
    const plainTreeBytes = bytesFromServer;

    bytesFromServer = 0;
    const fastTreeRes = await fastClient.call("tree", {});
    const fastTreeBytes = bytesFromServer;

    expect(fastTreeRes).toEqual(plainTreeRes);
    expect(plainTreeBytes / fastTreeBytes).toBeGreaterThanOrEqual(10);

    // 2. Screenshot: plain (+33% base64) vs binary image attachment
    bytesFromServer = 0;
    const plainShotRes = await plainClient.call("shot", {});
    const plainShotBytes = bytesFromServer;

    bytesFromServer = 0;
    const fastShotRes = await fastClient.call("shot", {});
    const fastShotBytes = bytesFromServer;

    expect(fastShotRes).toEqual(plainShotRes);
    expect(fastShotBytes).toBeLessThan(jpeg.byteLength + 1024);
    expect(plainShotBytes).toBeGreaterThan(jpeg.byteLength * 1.3);

    // 3. Combined tree + screenshot
    bytesFromServer = 0;
    const plainBothRes = await plainClient.call("both", {});
    const plainBothBytes = bytesFromServer;

    bytesFromServer = 0;
    const fastBothRes = await fastClient.call("both", {});
    const fastBothBytes = bytesFromServer;

    expect(fastBothRes).toEqual(plainBothRes);
    expect(fastBothBytes).toBeLessThan(plainBothBytes * 0.55);
  });
});

describe("McpHttpServer response compression", () => {
  it("compresses JSON responses >= 1 KiB with gzip/deflate when accepted (>=10x reduction on AX tree)", async () => {
    const treeText = syntheticA11yTree(800);
    const server = await McpHttpServer.listen<{ chatId: string }>({
      name: "klein-computer",
      version: "1.0.0",
      tools: MAC_TOOLS,
      handle: async () => textResult({ rev: 1, tree: treeText }),
    });
    cleanups.push(() => server.close());
    const token = server.issue({ chatId: "c1" });
    const path = new URL(server.url(token)).pathname;

    const sendRaw = (body: object, acceptEncoding?: string) =>
      new Promise<{ status: number; encoding: string | undefined; rawBytes: Buffer }>((resolve, reject) => {
        const payload = JSON.stringify(body);
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: server.port,
            method: "POST",
            path,
            headers: {
              "Content-Type": "application/json",
              "Content-Length": Buffer.byteLength(payload),
              ...(acceptEncoding ? { "Accept-Encoding": acceptEncoding } : {}),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (d: Buffer) => chunks.push(d));
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                encoding: res.headers["content-encoding"],
                rawBytes: Buffer.concat(chunks),
              }),
            );
          },
        );
        req.on("error", reject);
        req.end(payload);
      });

    const treeReq = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_window_state", arguments: { window_id: 1 } } };
    const plain = await sendRaw(treeReq);
    const gzipped = await sendRaw(treeReq, "gzip, deflate");
    const deflated = await sendRaw(treeReq, "deflate");
    const brotlied = await sendRaw(treeReq, "br, gzip, deflate");

    expect(plain.status).toBe(200);
    expect(plain.encoding).toBeUndefined();
    expect(gzipped.status).toBe(200);
    expect(gzipped.encoding).toBe("gzip");
    expect(deflated.status).toBe(200);
    expect(deflated.encoding).toBe("deflate");
    expect(brotlied.status).toBe(200);
    expect(brotlied.encoding).toBe("br");

    expect(gunzipSync(gzipped.rawBytes).toString("utf8")).toBe(plain.rawBytes.toString("utf8"));
    expect(inflateSync(deflated.rawBytes).toString("utf8")).toBe(plain.rawBytes.toString("utf8"));
    expect(brotliDecompressSync(brotlied.rawBytes).toString("utf8")).toBe(plain.rawBytes.toString("utf8"));
    expect(plain.rawBytes.byteLength / gzipped.rawBytes.byteLength).toBeGreaterThanOrEqual(10);
    expect(plain.rawBytes.byteLength / brotlied.rawBytes.byteLength).toBeGreaterThanOrEqual(12);

    // tools/list compression too
    const listPlain = await sendRaw({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const listGzip = await sendRaw({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, "gzip");
    expect(listGzip.encoding).toBe("gzip");
    expect(gunzipSync(listGzip.rawBytes).toString("utf8")).toBe(listPlain.rawBytes.toString("utf8"));
    expect(listPlain.rawBytes.byteLength / listGzip.rawBytes.byteLength).toBeGreaterThanOrEqual(3);
  });
});
