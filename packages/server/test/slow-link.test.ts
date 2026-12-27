import { randomBytes } from "node:crypto";
import { connect as dial, createServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import WS from "ws";
import { connect } from "@klein-kit/client";
import type { WebSocketInit, WebSocketLike } from "@klein-kit/client";
import { startServer } from "../src/index.js";
import type { KleinServerOptions, SessionSource } from "../src/index.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function serve(options: KleinServerOptions) {
  const server = await startServer({ host: "127.0.0.1", port: 0, ...options });
  cleanups.push(() => server.close());
  return server;
}

/** Lets `bytes` through every 10 ms from the server to the client, until cut: then nothing more, both ways. */
async function slowLink(port: number, bytes: number) {
  const link = { port: 0, dead: false, connections: 0 };
  const sockets = new Set<Socket>();
  const listener = createServer((near) => {
    link.connections++;
    const far = dial({ port, host: "127.0.0.1" });
    const waiting: Buffer[] = [];
    near.on("data", (data) => { if (!link.dead) far.write(data); });
    far.on("data", (data) => { waiting.push(data); far.pause(); });
    const timer = setInterval(() => {
      if (link.dead) return;
      const next = waiting.shift();
      if (!next) return void far.resume();
      near.write(next.subarray(0, bytes));
      if (next.length > bytes) waiting.unshift(next.subarray(bytes));
    }, 10);
    for (const [socket, other] of [[near, far], [far, near]] as const) {
      sockets.add(socket);
      socket.on("error", () => undefined);
      socket.on("close", () => { clearInterval(timer); other.destroy(); });
    }
  });
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  link.port = (listener.address() as AddressInfo).port;
  cleanups.push(() => { for (const socket of sockets) socket.destroy(); listener.close(); });
  return link;
}

/** Text that compression can't make short. */
const LONG = randomBytes(450_000).toString("base64");

/** A client on a slow link, with one long chat to open. It takes more than a second. */
async function longChat(options: KleinServerOptions = {}) {
  const source: SessionSource = {
    list: () => [], get: () => undefined,
    open: () => Promise.reject(new Error("no")), create: () => Promise.reject(new Error("no")),
    history: () => Promise.resolve({ seq: 1, messages: [], timeline: { items: [{ id: "a", kind: "assistant", text: LONG }] } } as never),
  };
  const server = await serve({ sessionSource: source, ...options });
  const link = await slowLink(server.port, 4_000);
  const client = await connect(`ws://127.0.0.1:${link.port}`, {
    token: server.token, pingIntervalMs: 80, pingTimeoutMs: 200,
    webSocket: (url: string, init: WebSocketInit) => new WS(url, init.protocols, init as WS.ClientOptions) as unknown as WebSocketLike,
  });
  cleanups.push(() => client.close());
  return { client, link };
}

describe("a long message on a slow link", () => {
  it("arrives over one connection, however long the pings wait behind it", async () => {
    const { client, link } = await longChat({ heartbeatMs: 200 });
    const states: string[] = [];
    client.onStateChange((state) => states.push(state));
    const { timeline } = await client.request("session.history", { sessionId: "s" });
    expect(JSON.stringify(timeline).length).toBeGreaterThan(LONG.length);
    expect(states).toEqual([]);
    expect(link.connections).toBe(1);
  }, 20_000);

  it("is given up when the link dies halfway", async () => {
    const { client, link } = await longChat({ heartbeatMs: 0 });
    const history = client.request("session.history", { sessionId: "s" });
    const lost = expect(history).rejects.toMatchObject({ code: "CONNECTION_LOST" });
    await sleep(500);
    link.dead = true;
    const cut = performance.now();
    await lost;
    expect(performance.now() - cut).toBeLessThan(1_000);
  }, 20_000);

  it("counts for the server while it comes in, and no longer", async () => {
    const server = await serve({ heartbeatMs: 100 });
    const open = async () => {
      const ws = new WS(server.url, [], { headers: { authorization: `Bearer ${server.token}` }, autoPong: false });
      ws.on("error", () => undefined);
      cleanups.push(() => ws.terminate());
      await new Promise((resolve) => ws.once("message", resolve));
      return ws;
    };
    const [sending, silent] = [await open(), await open()];
    const replies: string[] = [];
    sending.on("message", (data) => replies.push(String(data)));
    // One message in small pieces, over many heartbeats, answering no ping meanwhile.
    const text = Buffer.from(JSON.stringify({ t: "req", id: 1, op: "ping", params: { pad: "x".repeat(2_000) } }));
    const header = Buffer.from([0x81, 0x80 | 126, text.length >> 8, text.length & 0xff, 0, 0, 0, 0]);
    const connection = (sending as unknown as { _socket: Socket })._socket;
    const whole = Buffer.concat([header, text]);
    const step = Math.ceil(whole.length / 40);
    for (let at = 0; at < whole.length; at += step) {
      connection.write(whole.subarray(at, at + step));
      await sleep(25);
    }
    await expect.poll(() => replies).toHaveLength(1);
    expect(silent.readyState).toBe(WS.CLOSED);
    await expect.poll(() => sending.readyState, { timeout: 3_000 }).toBe(WS.CLOSED);
  }, 20_000);
});
