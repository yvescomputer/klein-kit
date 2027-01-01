import { constants, createZstdCompress } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import WS from "ws";
import { connect } from "@klein-kit/client";
import { WIDE_KIND } from "@klein-kit/protocol";
import { WideReceiver, canReadWide } from "../../client/src/wide-compression.js";
import { startServer } from "../src/index.js";
import type { KleinServerOptions, SessionSource } from "../src/index.js";
import { WideSender, canCompressWide } from "../src/wide-compression.js";

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
/** Text that doesn't shrink much, in scripts of one to four bytes a character. */
function noise(length: number, seed: number): string {
  let state = seed + 1;
  let text = "";
  while (text.length < length) {
    state = (state * 48271) % 2147483647;
    text += state % 40 === 0 ? "🖥️" : state % 17 === 0 ? "ク" : state % 11 === 0 ? "é" : String.fromCharCode(32 + (state % 90));
  }
  return text;
}

describe.runIf(canCompressWide && canReadWide)("wide compression", () => {
  function pair(idleMs?: number) {
    const messages: Array<string | Uint8Array> = [];
    const texts: string[] = [];
    let failed = 0;
    let terminated = 0;
    const receiver = new WideReceiver((text) => texts.push(text), () => { failed++; });
    const sender = new WideSender({
      send: (data) => { messages.push(data); receiver.receive(data); },
      terminate: () => { terminated++; },
    }, idleMs);
    sender.enabled = true;
    const sent = async (count: number) => { for (let n = 0; texts.length < count; n++) { if (n > 500) throw new Error(`only ${texts.length}`); await sleep(5); } };
    return { sender, receiver, messages, texts, sent, get failed() { return failed; }, get terminated() { return terminated; } };
  }

  it("delivers every text whole and in order, whatever their lengths", async () => {
    const { sender, texts, messages, sent } = pair();
    const lengths = [1, 511, 512, 513, 3, 70_000, 2, 16_384, 65_536, 400, 300_000, 1, 1, 9_000, 5_000_000, 20, 600];
    const expected = Array.from({ length: 170 }, (_, n) => noise(n === 99 ? 9_000_000 : lengths[n % lengths.length]! % 400_000 + 1, n));
    for (const [n, text] of expected.entries()) {
      sender.send(text);
      if (n % 9 === 0) await sleep(1);
    }
    await sent(expected.length);
    expect(texts.every((text, n) => text === expected[n])).toBe(true);
    expect(messages.some((message) => typeof message === "string")).toBe(true);
    expect(messages.some((message) => typeof message !== "string")).toBe(true);
  }, 20_000);

  it("knows what it sent long before", async () => {
    const { sender, messages, sent } = pair();
    const long = noise(600_000, 1);
    sender.send(long);
    sender.send(noise(900_000, 2));
    sender.send(`{"again":"${long}"}`);
    await sent(3);
    expect(messages[2]!.length).toBeLessThan(2_000);
  });

  it("lets go of its memory when nothing is sent, and starts again", async () => {
    const { sender, messages, texts, sent } = pair(30);
    sender.send(noise(2_000, 1));
    await sent(1);
    await sleep(80);
    expect(messages.at(-1)).toEqual(Buffer.from([WIDE_KIND.end]));
    sender.send("short");
    sender.send(noise(2_000, 1));
    await sent(3);
    expect((messages.at(-1) as Uint8Array)[0]).toBe(WIDE_KIND.start);
    expect(texts).toEqual([noise(2_000, 1), "short", noise(2_000, 1)]);
  });

  it("runs what should follow after everything before it", async () => {
    const { sender, receiver, texts } = pair();
    sender.send(noise(500_000, 1));
    sender.send("last");
    await new Promise<void>((done) => sender.afterwards(done));
    await new Promise<void>((done) => receiver.afterwards(done));
    expect(texts).toHaveLength(2);
  });

  it("stops at data that unpacks to more than it said, cut short or broken", async () => {
    const packed = async (text: Buffer) => {
      const stream = createZstdCompress();
      const pieces: Buffer[] = [];
      stream.on("data", (piece: Buffer) => pieces.push(piece));
      stream.write(text);
      await new Promise<void>((done) => stream.flush(constants.ZSTD_e_flush, () => done()));
      return Buffer.concat(pieces);
    };
    const message = (kind: number, length: number, data: Buffer) => {
      const header = Buffer.alloc(5);
      header[0] = kind;
      header.writeUInt32BE(length, 1);
      return Buffer.concat([header, data]);
    };
    const bomb = await packed(Buffer.alloc(300 * 1024 * 1024));
    expect(bomb.length).toBeLessThan(100_000);
    const bad = [
      message(WIDE_KIND.start, 1_000, bomb),
      message(WIDE_KIND.start, 300 * 1024 * 1024, bomb),
      message(WIDE_KIND.next, 1_000, await packed(Buffer.alloc(1_000))),
      message(WIDE_KIND.start, 1_000, Buffer.from("not zstd at all, not at all")),
      message(9, 1_000, await packed(Buffer.alloc(1_000))),
      message(WIDE_KIND.start, 0, Buffer.alloc(0)),
      Buffer.from([WIDE_KIND.start]),
      Buffer.alloc(0),
    ];
    for (const data of bad) {
      const it = pair();
      const before = process.memoryUsage().rss;
      it.receiver.receive(data);
      it.receiver.receive("after");
      for (let n = 0; it.failed === 0 && n < 200; n++) await sleep(5);
      expect(it.failed).toBe(1);
      expect(it.texts).toEqual([]);
      expect(process.memoryUsage().rss - before).toBeLessThan(60 * 1024 * 1024);
    }
  }, 20_000);
});

describe.runIf(canCompressWide && canReadWide)("wide compression over the wire", () => {
  const cleanups: Array<() => unknown> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
  const text = noise(200_000, 5);

  async function open(server: KleinServerOptions, change: (capabilities: string[]) => string[] | undefined = (all) => all, compression = true) {
    const sessionSource = {
      list: () => [], get: () => undefined, open: async () => { throw new Error("no"); }, create: async () => { throw new Error("no"); },
      history: async () => ({ seq: 1, messages: [{ role: "user", text }] }),
    } as unknown as SessionSource;
    const host = await startServer({ port: 0, heartbeatMs: 0, sessionSource, ...server });
    cleanups.push(() => host.close());
    let binary = 0;
    const sockets: WS[] = [];
    const client = await connect(host.url, {
      token: host.token, pingIntervalMs: 0, compression,
      webSocket: (url, { headers, ...init }) => {
        const { "x-klein-capabilities": asked, ...others } = headers;
        const capabilities = change(asked!.split(","));
        const socket = new WS(url, init.protocols, { ...init, headers: capabilities ? { ...others, "x-klein-capabilities": capabilities.join(",") } : others } as WS.ClientOptions);
        socket.on("message", (_data, isBinary) => { if (isBinary) binary++; });
        sockets.push(socket);
        return socket as never;
      },
    });
    cleanups.push(() => client.close());
    const read = async () => (await client.request("session.history", { sessionId: "s" })).messages[0]!.text;
    return { host, client, sockets, read, binary: () => binary };
  }

  it("is used from the start when asked for with the connection", async () => {
    const { client, read, binary, sockets } = await open({});
    expect(await read()).toBe(text);
    expect(binary()).toBe(1);
    const back = new Promise<void>((done) => client.onStateChange((state) => { if (state === "connected") done(); }));
    sockets[0]!.terminate();
    await back;
    expect(await read()).toBe(text);
    expect(binary()).toBe(2);
  });

  it("is used once client.hello asked for it", async () => {
    const { client, read, binary } = await open({}, () => undefined);
    await client.request("ping", {});
    expect(await read()).toBe(text);
    expect(binary()).toBe(1);
  });

  it("stays off when either side doesn't want compression", async () => {
    const quiet = await open({ compression: false });
    expect(quiet.client.serverCapabilities.has("zstd")).toBe(false);
    expect(await quiet.read()).toBe(text);
    expect(quiet.binary()).toBe(0);
    const plain = await open({}, undefined, false);
    expect(await plain.read()).toBe(text);
    expect(plain.binary()).toBe(0);
  });

  it("gives an older client only text", async () => {
    const { host } = await open({});
    const older = new WS(host.url, { headers: { authorization: `Bearer ${host.token}`, "x-klein-capabilities": "event-batch,compact-events" } });
    cleanups.push(() => older.terminate());
    const got: boolean[] = [];
    older.on("message", (_data, isBinary) => got.push(isBinary));
    await new Promise((done) => older.once("open", done));
    older.send(JSON.stringify({ t: "req", id: 1, op: "session.history", params: { sessionId: "s" } }));
    while (got.length < 2) await sleep(5);
    expect(got).toEqual([false, false]);
  });

  it("reconnects without it after something it couldn't read", async () => {
    const { client, read, sockets, binary } = await open({});
    const back = new Promise<void>((done) => client.onStateChange((state) => { if (state === "connected") done(); }));
    sockets[0]!.emit("message", Buffer.from([7, 0, 0, 0, 9, 1, 2, 3]), true);
    await back;
    const before = binary();
    expect(await read()).toBe(text);
    expect(binary()).toBe(before);
  });
});
