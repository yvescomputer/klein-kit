import { tmpdir } from "node:os";
import { generate } from "selfsigned";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import WS from "ws";
import {
  DEFAULT_PORT,
  decodePairCode,
  encodePairCode,
  formatPairCode,
  isTailscaleHost,
  isTailscaleIpv4,
} from "@klein-kit/protocol";
import { connect, exchangePairCode } from "@klein-kit/client";
import type { WebSocketInit, WebSocketLike } from "@klein-kit/client";
import { startServer } from "../src/index.js";
import type { KleinServer } from "../src/index.js";
import { installFakeProvider } from "./fake-provider.js";

beforeAll(() => installFakeProvider());

const factory = (url: string, init: WebSocketInit): WebSocketLike =>
  new WS(url, init.protocols, init as WS.ClientOptions) as unknown as WebSocketLike;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

describe("Tailscale Pair Codes", () => {
  it("encodes and decodes default-port 10-char and custom-port 13-char Tailscale codes", () => {
    const code10 = encodePairCode("100.101.102.103", DEFAULT_PORT, 0x5a3c1f);
    expect(code10).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
    const decoded10 = decodePairCode(code10);
    expect(decoded10).toEqual({
      ip: "100.101.102.103",
      port: DEFAULT_PORT,
      secret: 0x5a3c1f,
      formatted: code10,
    });

    // Tolerates lowercase, spaces, missing dash, and Crockford O/I/L typos
    expect(decodePairCode(`  ${code10.toLowerCase().replace("-", " ")}  `)).toEqual(decoded10);

    const code13 = encodePairCode("100.127.255.254", 44123, 0x1abcde);
    expect(code13).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(decodePairCode(code13)).toEqual({
      ip: "100.127.255.254",
      port: 44123,
      secret: 0x1abcde,
      formatted: code13,
    });

    // Single-character corruption is caught by CRC checksum
    const corrupted = (code10[0] === "A" ? "B" : "A") + code10.slice(1);
    expect(decodePairCode(corrupted)).toBeUndefined();

    // Non-Tailscale IPs are rejected
    expect(() => encodePairCode("192.168.1.20", DEFAULT_PORT, 123)).toThrow(/Tailscale/);
    expect(isTailscaleIpv4("100.64.0.1")).toBe(true);
    expect(isTailscaleIpv4("192.168.1.1")).toBe(false);
    expect(isTailscaleHost("my-mac.tail1234.ts.net")).toBe(true);
    expect(isTailscaleHost("192.168.1.1")).toBe(false);
    expect(formatPairCode("h7k4m9p2rx")).toBe("H7K4M-9P2RX");
  });

  it("exchanges a pair code over /pair/exchange, enforces rate limits, and clears on token rotation", async () => {
    const server: KleinServer = await startServer({
      host: "127.0.0.1",
      port: 0,
      heartbeatMs: 0,
      name: "Studio-Mac",
    });
    cleanups.push(() => server.close());

    const active = server.createPairCode("100.64.42.9");
    expect(active.expiresAt).toBeGreaterThan(Date.now());

    // Wrong code fails with 401
    const wrong = encodePairCode("100.64.42.9", server.port, (decodePairCode(active.code)!.secret ^ 1));
    await expect(
      exchangePairCode(wrong, { hostOverride: "127.0.0.1", insecure: true }),
    ).rejects.toThrow(/invalid or expired/i);

    // Valid code exchanges cleanly for permanent credentials
    const exchanged = await exchangePairCode(active.code, {
      hostOverride: "127.0.0.1",
      insecure: true,
    });
    expect(exchanged).toEqual({
      name: "Studio-Mac",
      url: server.url,
      token: server.token,
    });

    // Token rotation invalidates the active pair code immediately
    server.setToken("fresh-rotated-token-xyz");
    expect(server.pairCode).toBeUndefined();
    await expect(
      exchangePairCode(active.code, { hostOverride: "127.0.0.1", insecure: true }),
    ).rejects.toThrow(/no active pair code/i);
  });

  it("exchanges a pair code over real HTTPS TLS and verifies the leaf certificate fingerprint", async () => {
    const pems = await generate([{ name: "commonName", value: "Klein test server" }], {
      keyType: "ec",
      curve: "P-256",
      algorithm: "sha256",
    });
    const server: KleinServer = await startServer({
      host: "127.0.0.1",
      port: 0,
      heartbeatMs: 0,
      name: "Omarchy-Box",
      tls: { cert: pems.cert, key: pems.private },
    });
    cleanups.push(() => server.close());

    const active = server.createPairCode("100.101.102.103");
    const exchanged = await exchangePairCode(active.code, { hostOverride: "127.0.0.1" });
    expect(exchanged).toEqual({
      name: "Omarchy-Box",
      url: server.url,
      token: server.token,
      fingerprint: server.certFingerprint,
    });
  });
});

describe("0-RTT capabilities, push-sync, and circular ring buffer replay", () => {
  it("activates capabilities at 0-RTT via headers and pushes session/project updates in real time", async () => {
    const dir = tmpdir();
    let projects = [{ name: "klein", path: dir }];
    const server = await startServer({
      host: "127.0.0.1",
      port: 0,
      heartbeatMs: 0,
      projects: () => projects,
    });
    cleanups.push(() => server.close());

    const client = await connect(server.url, { token: server.token, webSocket: factory });
    cleanups.push(() => client.close());
    expect(client.serverCapabilities.has("push-sync")).toBe(true);

    const pushedSessions: Array<Array<{ sessionId: string }>> = [];
    const pushedProjects: Array<Array<{ name: string; path: string }>> = [];
    client.onSessions((list) => pushedSessions.push(list));
    client.onProjects((list) => pushedProjects.push(list));

    // Creating a session triggers an immediate push-sync broadcast (<50ms)
    const session = await client.createAgent({ provider: "pi", cwd: dir });
    await expect.poll(() => pushedSessions.length, { timeout: 2000 }).toBeGreaterThanOrEqual(1);
    expect(pushedSessions.at(-1)?.some((s) => s.sessionId === session.id)).toBe(true);

    // Updating projects triggers a push-sync ProjectsFrame
    projects = [...projects, { name: "web", path: process.cwd() }];
    server.notifyProjectsChanged();
    await expect.poll(() => pushedProjects.length, { timeout: 2000 }).toBeGreaterThanOrEqual(1);
    expect(pushedProjects.at(-1)).toEqual(projects);
  });

  it("handles circular ring buffer wraparound with exact binary-search cursor replay", async () => {
    const server = await startServer({
      host: "127.0.0.1",
      port: 0,
      heartbeatMs: 0,
      maxBufferedEvents: 12,
    });
    cleanups.push(() => server.close());

    const client = await connect(server.url, { token: server.token, webSocket: factory, batchWindowMs: 0 });
    cleanups.push(() => client.close());

    const session = await client.createAgent({ provider: "pi" });
    // Emit several turns so the 12-slot ring buffer wraps around multiple times
    for (let i = 0; i < 6; i++) {
      await session.prompt(`turn ${i}`);
    }
    const lastSeq = session.lastSeq;
    expect(lastSeq).toBeGreaterThan(12);

    // Attach a second client from lastSeq - 4 (inside wrapped ring) -> exact cursor replay!
    const client2 = await connect(server.url, { token: server.token, webSocket: factory });
    cleanups.push(() => client2.close());
    const attached = await client2.attach(session.id, { afterSeq: lastSeq - 4 });
    expect(attached.replay).toBe("cursor");
    await expect.poll(() => attached.lastSeq, { timeout: 2000 }).toBe(lastSeq);

    // Attach from seq 1 (evicted from 12-slot ring) -> falls back cleanly to snapshot!
    const client3 = await connect(server.url, { token: server.token, webSocket: factory });
    cleanups.push(() => client3.close());
    const fallback = await client3.attach(session.id, { afterSeq: 1 });
    expect(fallback.replay).toBe("snapshot");
  });
});
