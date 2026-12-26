import { createHash } from "node:crypto";
import { createServer as createHttpsServer } from "node:https";
import { connect as tcpConnect, createServer as createTcpServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import type { Duplex } from "node:stream";
import { connect as tlsConnect } from "node:tls";
import { generate } from "selfsigned";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import WS from "ws";
import { connect } from "@klein-kit/client";
import type { ConnectOptions, KleinClient, RemoteScreen, WebSocketInit, WebSocketLike } from "@klein-kit/client";
import { REMOTE_TICKET_MS, encodeRemoteVideo } from "@klein-kit/protocol";
import type { RemoteClientMessage, RemoteHandoff, RemoteHostMessage, RemoteOpened } from "@klein-kit/protocol";
import { OpError, startServer } from "../src/index.js";
import type { KleinServer, KleinServerOptions, RemoteChannel, RemoteClient, RemoteControlHost, RemoteSink } from "../src/index.js";

const SECRET = "hunter2-correct-horse";
const HELLO: RemoteHostMessage = {
  t: "hello", session: "s", platform: "linux", displays: [], display: "d", locked: false, viewOnly: false, cursor: true,
};

let tls: { cert: string; key: string };
beforeAll(async () => {
  const pems = await generate([{ name: "commonName", value: "Klein test server" }], {
    keyType: "ec", curve: "P-256", algorithm: "sha256",
  });
  tls = { cert: pems.cert, key: pems.private };
});

const cleanups: Array<() => unknown> = [];
/** Everything every server in the test logged. */
let logged: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  const lines = logged.join("\n");
  logged = [];
  expect(lines).not.toContain(SECRET);
  expect(lines).not.toContain("KeyQ");
});

class FakeChannel implements RemoteChannel {
  readonly got: RemoteClientMessage[] = [];
  readonly closes: Array<string | undefined> = [];
  starts = 0;
  sink!: RemoteSink;
  onStart: (() => void) | undefined;
  onClose: (() => void) | undefined;
  onMessage: ((message: RemoteClientMessage) => void) | undefined;
  start(sink: RemoteSink): void {
    this.starts++;
    this.sink = sink;
    sink.message(HELLO);
    this.onStart?.();
  }
  message(message: RemoteClientMessage): void {
    this.got.push(message);
    this.onMessage?.(message);
  }
  close(reason?: string): void {
    this.closes.push(reason);
    this.onClose?.();
  }
}

class FakeHost implements RemoteControlHost {
  readonly channels: FakeChannel[] = [];
  readonly clients: RemoteClient[] = [];
  readonly opens: unknown[] = [];
  readonly answers: unknown[] = [];
  /** Which channel started and closed when. */
  readonly order: string[] = [];
  waiting: RemoteHandoff[] = [];
  listeners = new Set<() => void>();
  viewOnly = false;
  gate: Promise<void> | undefined;
  openHandoff: RemoteHandoff | undefined;
  async list() {
    return { computers: [{ id: "self", name: "Fake", available: true }], handoffs: this.waiting };
  }
  async open(client: RemoteClient, params: { computer: string; viewOnly?: boolean }) {
    this.clients.push(client);
    this.opens.push(params);
    await this.gate;
    if (params.computer === "off") throw new OpError("BAD_REQUEST", "Remote control is off on that computer.");
    const channel = new FakeChannel();
    const index = this.channels.push(channel) - 1;
    channel.onStart = () => this.order.push(`start ${index}`);
    channel.onClose = () => this.order.push(`close ${index}`);
    return {
      computer: { id: params.computer, name: "Fake", available: true },
      viewOnly: this.viewOnly || params.viewOnly === true,
      channel,
      ...(this.openHandoff ? { handoff: this.openHandoff } : {}),
    };
  }
  answer(_client: RemoteClient, params: unknown) {
    this.answers.push(params);
    return { accepted: true };
  }
  handoffs() {
    return this.waiting;
  }
  onHandoffs(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  setHandoffs(handoffs: RemoteHandoff[]) {
    this.waiting = handoffs;
    for (const listener of this.listeners) listener();
  }
}

async function serve(host: RemoteControlHost, options: KleinServerOptions = {}): Promise<KleinServer> {
  const server = await startServer({
    port: 0, heartbeatMs: 0, token: "control-token", tls, remoteControl: host, log: (line) => logged.push(line), ...options,
  });
  cleanups.push(() => server.close());
  return server;
}

const wsFactory = (url: string, init: WebSocketInit): WebSocketLike =>
  new WS(url, init.protocols, init as WS.ClientOptions) as unknown as WebSocketLike;

async function dial(server: KleinServer, options: ConnectOptions = {}, url = server.url): Promise<KleinClient> {
  const client = await connect(url, {
    token: server.token, fingerprint: server.certFingerprint!, webSocket: wsFactory, pingIntervalMs: 0, ...options,
  });
  cleanups.push(() => client.close());
  return client;
}

/** A bare media socket, as an iPhone would open it. */
function media(server: KleinServer, headers: Record<string, string>, path = "/remote", protocols: string[] = []): WS {
  const ws = new WS(`wss://127.0.0.1:${server.port}${path}`, protocols, { rejectUnauthorized: false, headers });
  ws.on("error", () => undefined);
  cleanups.push(() => ws.terminate());
  return ws;
}
const withTicket = (server: KleinServer, opened: RemoteOpened) => media(server, { authorization: `Bearer ${opened.ticket}` });
const closeCode = (ws: WS) => new Promise<number>((resolve) => ws.once("close", (code) => resolve(code)));
const opens = (ws: WS) => new Promise<void>((resolve, reject) => {
  ws.once("open", () => resolve());
  ws.once("close", () => reject(new Error("closed")));
});
const until = (check: () => unknown, timeout = 3000) => vi.waitFor(() => { if (!check()) throw new Error("not yet"); }, { timeout, interval: 5 });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A network between a client and `target`, which can go dead without closing anything. */
async function wire(target: number) {
  const pairs: Array<[Socket, Socket]> = [];
  const listener = createTcpServer((socket) => {
    const upstream = tcpConnect(network.target, "127.0.0.1");
    for (const end of [socket, upstream]) end.on("error", () => { socket.destroy(); upstream.destroy(); });
    socket.pipe(upstream).pipe(socket);
    pairs.push([socket, upstream]);
  });
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    for (const end of pairs.flat()) end.destroy();
    listener.close();
  });
  const network = {
    target,
    url: `wss://127.0.0.1:${(listener.address() as AddressInfo).port}`,
    /** The `index`th connection made goes silent both ways. */
    cut(index: number): void {
      const [socket, upstream] = pairs[index]!;
      socket.unpipe(upstream);
      upstream.unpipe(socket);
      socket.pause();
      upstream.pause();
    },
  };
  return network;
}

/** Collects everything a screen says, in order. */
function record(screen: RemoteScreen) {
  const log: Array<Uint8Array | RemoteHostMessage | { closed: number; error?: Error }> = [];
  screen.onVideo((frame) => log.push(frame));
  screen.onMessage((message) => log.push(message));
  screen.onClose(({ code, error }) => log.push({ closed: code, ...(error ? { error } : {}) }));
  return log;
}
const frame = (seq: number, size = 100) =>
  encodeRemoteVideo({ seq, keyframe: seq === 1, time: seq, width: 1920, height: 1080, data: new Uint8Array(size).fill(seq) });
const handoff = (id: string, more: Partial<RemoteHandoff> = {}): RemoteHandoff => ({
  id, computer: "self", computerName: "Fake", reason: "Sign in", target: "screen", createdAt: 1, ...more,
});

describe("offering remote control", () => {
  it("is offered only with a host and TLS", async () => {
    const host = new FakeHost();
    const plain = await serve(host, { tls: undefined });
    const client = await connect(plain.url, { token: plain.token, pingIntervalMs: 0 });
    cleanups.push(() => client.close());
    expect(client.serverCapabilities.has("remote-control")).toBe(false);
    await expect(client.request("remote.open", { computer: "self" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(client.request("remote.list", {})).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(host.opens).toEqual([]);

    const without = await dial(await serve(host, { remoteControl: undefined }));
    expect(without.serverCapabilities.has("remote-control")).toBe(false);
    const withIt = await dial(await serve(host));
    expect(withIt.serverCapabilities.has("remote-control")).toBe(true);
    expect((await withIt.request("remote.list", {})).computers[0]?.id).toBe("self");
  });

  it("refuses malformed parameters before the host sees them, and passes on only known ones", async () => {
    const host = new FakeHost();
    const client = await dial(await serve(host));
    const bad = [
      {}, null, { computer: "" }, { computer: 4 }, { computer: "x".repeat(300) }, { computer: "self", display: 1 },
      { computer: "self", handoff: {} }, { computer: "self", viewOnly: "yes" }, { computer: "self", device: 7 },
      { computer: "self", deviceId: 7 }, { computer: "self", deviceId: "x".repeat(200) },
    ];
    for (const params of bad) {
      await expect(client.request("remote.open", params as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    for (const params of [{}, { handoff: "h", answer: "maybe" }, { handoff: "h", answer: "done", note: 5 }]) {
      await expect(client.request("remote.answer", params as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    await expect(client.request("remote.close", {} as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(host.opens).toEqual([]);
    expect(host.answers).toEqual([]);

    await client.request("remote.open", { computer: "self", device: " Ada's\n\u202eiPhone ", deviceId: "d1", extra: 1 } as never);
    expect(host.opens).toEqual([{ computer: "self", device: "Ada's iPhone", deviceId: "d1" }]);
    expect(host.clients[0]?.address).toBe("127.0.0.1");
    expect(await client.request("remote.answer", { handoff: "h", answer: "done" })).toEqual({ accepted: true });
    await expect(client.request("remote.open", { computer: "off" })).rejects.toThrow("Remote control is off on that computer.");
  });
});

describe("tickets", () => {
  it("open one connection, once", async () => {
    const host = new FakeHost();
    const server = await serve(host);
    const client = await dial(server);
    const opened = await client.request("remote.open", { computer: "self" });
    expect(Buffer.from(opened.ticket, "base64url")).toHaveLength(32);
    const first = withTicket(server, opened);
    await opens(first);
    expect(await closeCode(withTicket(server, opened))).toBe(4401);
    expect(first.readyState).toBe(WS.OPEN);
    expect(host.channels[0]!.starts).toBe(1);
    expect(host.channels[0]!.closes).toEqual([]);
  });

  it("are the only thing that opens a screen, and only as a bearer token", async () => {
    const host = new FakeHost();
    const server = await serve(host);
    const client = await dial(server);
    const { ticket } = await client.request("remote.open", { computer: "self" });
    const encoded = Buffer.from(ticket).toString("base64url");
    const attempts = [
      media(server, {}),
      media(server, { authorization: `Bearer ${server.token}` }),
      media(server, { authorization: "Bearer " }),
      media(server, { authorization: ticket }),
      media(server, { authorization: `Bearer ${ticket}x` }),
      media(server, {}, `/remote?token=${ticket}`),
      media(server, {}, "/remote", ["klein-remote.v1", `klein-token.${encoded}`]),
    ];
    expect(await Promise.all(attempts.map(closeCode))).toEqual(attempts.map(() => 4401));
    expect(host.channels[0]!.starts).toBe(0);
    // None of that spent it, and it is no key to the control socket either.
    expect(await closeCode(media(server, { authorization: `Bearer ${ticket}` }, "/ws"))).toBe(4401);
    await opens(media(server, { authorization: `Bearer ${ticket}` }));
    expect(host.channels[0]!.starts).toBe(1);
  });

  it("expire unused, which closes the channel once", async () => {
    const host = new FakeHost();
    const server = await serve(host);
    const client = await dial(server);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const opened = await client.request("remote.open", { computer: "self" });
    vi.advanceTimersByTime(REMOTE_TICKET_MS - 1);
    expect(host.channels[0]!.closes).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(host.channels[0]!.closes).toEqual(["closed"]);
    vi.useRealTimers();
    expect(await closeCode(withTicket(server, opened))).toBe(4401);
    await client.request("remote.close", { session: opened.session });
    await client.close();
    await pause(30);
    expect(host.channels[0]!.closes).toEqual(["closed"]);
    expect(host.channels[0]!.starts).toBe(0);
  });

  it("die with the control socket that asked, and belong to it alone", async () => {
    const host = new FakeHost();
    const server = await serve(host);
    const [a, b] = [await dial(server), await dial(server)];
    const opened = await a.request("remote.open", { computer: "self" });
    await b.request("remote.close", { session: opened.session });
    await b.close();
    await pause(30);
    expect(host.channels[0]!.closes).toEqual([]);
    expect(host.clients[0]!.signal.aborted).toBe(false);
    await a.close();
    await until(() => host.channels[0]!.closes.length);
    expect(host.clients[0]!.signal.aborted).toBe(true);
    expect(await closeCode(withTicket(server, opened))).toBe(4401);
    expect(host.channels[0]!.closes).toEqual(["closed"]);
  });

  it("close a channel that was still opening when its client left", async () => {
    const host = new FakeHost();
    const server = await serve(host);
    const client = await dial(server);
    let release!: () => void;
    host.gate = new Promise((resolve) => { release = resolve; });
    const pending = client.request("remote.open", { computer: "self" }).catch(() => "failed");
    await until(() => host.opens.length);
    await client.close();
    await until(() => host.clients[0]!.signal.aborted);
    release();
    expect(await pending).toBe("failed");
    await until(() => host.channels[0]?.closes.length);
    expect(host.channels[0]!.closes).toEqual(["closed"]);
  });

  it("aren't issued without end", async () => {
    const host = new FakeHost();
    const client = await dial(await serve(host));
    for (let i = 0; i < 8; i++) await client.request("remote.open", { computer: `c${i}` });
    await expect(client.request("remote.open", { computer: "c8" })).rejects.toThrow(/Too many/);
    expect(host.channels).toHaveLength(8);
  });
});

describe("the media socket", () => {
  it("carries input up and video down, in order, to handlers set after the fact", async () => {
    const host = new FakeHost();
    const client = await dial(await serve(host));
    const screen = await client.openRemoteScreen({ computer: "self" });
    const channel = host.channels[0]!;
    await until(() => channel.starts);
    for (let seq = 1; seq <= 50; seq++) {
      channel.sink.video(frame(seq, seq * 1000));
      if (seq % 10 === 0) channel.sink.message({ t: "pong", at: seq });
    }
    await pause(100); // All of it arrives before anyone listens.
    const log = record(screen);
    await until(() => log.length === 56);
    expect(log[0]).toEqual(HELLO);
    const order = log.slice(1).map((item) => (item instanceof Uint8Array ? Buffer.from(item).readUInt32BE(4) : (item as { at: number }).at));
    expect(order).toEqual(Array.from({ length: 50 }, (_, i) => ((i + 1) % 10 === 0 ? [i + 1, i + 1] : [i + 1])).flat());
    expect(Buffer.from(log[50 + 4] as Uint8Array).equals(frame(50, 50_000))).toBe(true);

    const typed: RemoteClientMessage[] = [
      { t: "text", id: 1, text: SECRET, secret: true }, { t: "key", code: "KeyQ", down: true }, { t: "key", code: "KeyQ", down: false },
      { t: "move", x: 0.5, y: 0.25 }, { t: "unlock", id: 2, password: SECRET },
    ];
    for (const message of typed) screen.send(message);
    await until(() => channel.got.length === typed.length);
    expect(channel.got).toEqual(typed);
  });

  it("keeps up with a 120 Hz pointer and a backlog after an outage, losing nothing", async () => {
    const host = new FakeHost();
    const client = await dial(await serve(host));
    const screen = await client.openRemoteScreen({ computer: "self" });
    const total = 12_000; // Past the burst allowance, so the server has to slow the socket down.
    for (let seq = 0; seq < total; seq++) screen.send({ t: "ack", seq });
    const channel = host.channels[0]!;
    await until(() => channel.got.length === total, 8000);
    expect(channel.got.every((message, i) => message.t === "ack" && message.seq === i)).toBe(true);
    expect(channel.closes).toEqual([]);
  }, 12_000);

  it("lets a view-only session look and nothing else, whoever decided it is one", async () => {
    const input: RemoteClientMessage[] = [
      { t: "move", x: 0, y: 0 }, { t: "button", button: "left", down: true, x: 0, y: 0, clicks: 1 }, { t: "scroll", dx: 1, dy: 1 },
      { t: "key", code: "KeyQ", down: true }, { t: "text", id: 1, text: SECRET }, { t: "release" }, { t: "wake" },
      { t: "unlock", id: 1, password: SECRET }, { t: "lock" },
    ];
    const cases: Array<[Partial<FakeHost>, KleinServerOptions, { viewOnly?: boolean }]> = [
      [{}, {}, { viewOnly: true }],
      [{ viewOnly: true }, {}, {}],
      [{}, { permissionModes: ["read-only"] }, { viewOnly: false }],
    ];
    for (const [hostOptions, options, params] of cases) {
      const host = Object.assign(new FakeHost(), hostOptions);
      const client = await dial(await serve(host, options));
      const screen = await client.openRemoteScreen({ computer: "self", ...params });
      for (const message of input) screen.send(message);
      screen.send({ t: "refresh" });
      await until(() => host.channels[0]!.got.length);
      expect(host.channels[0]!.got).toEqual([{ t: "refresh" }]);
      expect((host.opens[0] as { viewOnly?: boolean }).viewOnly).toBe(hostOptions.viewOnly ? undefined : true);
    }
  });

  it("lets go of what is held when the server turns read-only under a session", async () => {
    const host = new FakeHost();
    const client = await dial(await serve(host));
    const screen = await client.openRemoteScreen({ computer: "self" });
    screen.send({ t: "key", code: "KeyQ", down: true });
    await until(() => host.channels[0]!.got.length === 1);
    await client.request("settings.update", { permissionModes: ["read-only"] } as never);
    screen.send({ t: "ping", at: 1 });
    screen.send({ t: "text", id: 1, text: SECRET });
    screen.send({ t: "ping", at: 2 });
    await until(() => host.channels[0]!.got.length === 4);
    expect(host.channels[0]!.got.slice(1)).toEqual([{ t: "release" }, { t: "ping", at: 1 }, { t: "ping", at: 2 }]);
  });

  it("ignores a malformed message, and ends the session after a burst of them", async () => {
    const host = new FakeHost();
    const server = await serve(host);
    const client = await dial(server);
    const ws = withTicket(server, await client.request("remote.open", { computer: "self" }));
    const messages: string[] = [];
    ws.on("message", (data) => messages.push(String(data)));
    await opens(ws);
    for (const bad of [`{"t":"text","text":"${SECRET}"`, "null", "[]", '{"t":"nope"}', '{"t":"key","code":"KeyQ"}', Buffer.from([1, 2])]) ws.send(bad);
    ws.send('{"t":"refresh","extra":1}');
    const channel = host.channels[0]!;
    await until(() => channel.got.length);
    expect(channel.got).toEqual([{ t: "refresh" }]);
    expect(channel.closes).toEqual([]);
    const code = closeCode(ws);
    for (let i = 0; i < 30; i++) ws.send(`{"t":"text","text":"${SECRET}"}`);
    ws.send('{"t":"refresh"}');
    expect(await code).toBe(1008);
    expect(channel.closes).toEqual(["failed"]);
    expect(channel.got).toHaveLength(1);
    expect(messages.join()).not.toContain(SECRET);
    expect(JSON.parse(messages.at(-1)!)).toMatchObject({ t: "end", reason: "failed" });
  });

  it("takes the longest text there may be, and refuses a bigger message", async () => {
    const host = new FakeHost();
    const server = await serve(host);
    const client = await dial(server);
    const ws = withTicket(server, await client.request("remote.open", { computer: "self" }));
    await opens(ws);
    ws.send(`{"t":"text","id":1,"text":"${"\\u00e9".repeat(4096)}"}`);
    await until(() => host.channels[0]!.got.length);
    expect(host.channels[0]!.got[0]).toMatchObject({ text: "\u00e9".repeat(4096) });
    const code = closeCode(ws);
    ws.send(" ".repeat(40_000));
    expect(await code).toBe(1009);
    await until(() => host.channels[0]!.closes.length);
    expect(host.channels[0]!.closes).toEqual(["closed"]);
  });

  it("says how much a slow viewer hasn't taken, and gives up on a channel that doesn't care", async () => {
    const host = new FakeHost();
    const server = await serve(host);
    const client = await dial(server);
    const ws = withTicket(server, await client.request("remote.open", { computer: "self" }));
    await opens(ws);
    const { sink, closes } = host.channels[0]!;
    await until(() => sink.buffered() === 0);
    ws.pause();
    for (let i = 1; i <= 240; i++) sink.video(frame(i, 100_000));
    await pause(200);
    const stuck = sink.buffered();
    expect(stuck).toBeGreaterThan(4_000_000);
    expect(stuck).toBeLessThan(24_000_000); // What did leave no longer counts.
    ws.resume();
    await until(() => sink.buffered() === 0);
    ws.pause();
    for (let i = 1; i <= 90 && closes.length === 0; i++) sink.video(frame(i, 1024 * 1024));
    expect(closes).toEqual(["failed"]);
  });

  it("gives up on one that only talks, too", async () => {
    const host = new FakeHost();
    const server = await serve(host);
    const ws = withTicket(server, await (await dial(server)).request("remote.open", { computer: "self" }));
    await opens(ws);
    const { sink, closes } = host.channels[0]!;
    ws.pause();
    const message = "x".repeat(1024 * 1024);
    for (let i = 1; i <= 90 && closes.length === 0; i++) sink.message({ t: "stalled", message });
    expect(closes).toEqual(["failed"]);
  });

  it("isn't compressed", async () => {
    const host = new FakeHost();
    const server = await serve(host);
    const client = await dial(server);
    const { ticket } = await client.request("remote.open", { computer: "self" });
    const ws = new WS(`wss://127.0.0.1:${server.port}/remote`, [], {
      rejectUnauthorized: false, headers: { authorization: `Bearer ${ticket}` }, perMessageDeflate: true,
    });
    cleanups.push(() => ws.terminate());
    await opens(ws);
    expect(ws.extensions).toBe("");
  });
});

describe("how a session ends", () => {
  async function session(options: KleinServerOptions = {}) {
    const host = new FakeHost();
    const server = await serve(host, options);
    const client = await dial(server);
    const screen = await client.openRemoteScreen({ computer: "self" });
    const channel = host.channels[0]!;
    await until(() => channel.starts);
    return { host, server, client, screen, channel, log: record(screen) };
  }
  type Setup = Awaited<ReturnType<typeof session>>;

  const ways: Array<[string, (s: Setup) => unknown, string]> = [
    ["the viewer closes it", ({ screen }) => screen.close(), "closed"],
    ["remote.close", ({ client, screen }) => client.request("remote.close", { session: screen.opened.session }), "closed"],
    ["the client closes", ({ client }) => client.close(), "closed"],
    ["the server shuts down", ({ server }) => server.close(), "closed"],
    ["the token changes", ({ server }) => server.setToken("another"), "closed"],
    ["the channel ends", ({ channel }) => channel.sink.end("stopped", "Stopped at the computer."), "stopped"],
    ["the channel passes on an end", ({ channel }) => channel.sink.message({ t: "end", reason: "off" }), "off"],
  ];
  it.each(ways)("%s: the channel closes exactly once", async (_name, act, reason) => {
    const s = await session();
    await act(s);
    await until(() => s.channel.closes.length && s.log.some((item) => "closed" in item));
    s.channel.sink.end("failed");
    s.channel.sink.video(frame(1));
    s.screen.close();
    await s.client.close();
    await s.server.close();
    expect(s.channel.closes).toEqual([reason]);
    expect(s.log.filter((item) => "closed" in item)).toHaveLength(1);
    expect(s.log.filter((item) => "t" in item && item.t === "end").length).toBeLessThanOrEqual(1);
    if (!["the viewer closes it", "the client closes"].includes(_name)) {
      expect(s.log.at(-2)).toMatchObject({ t: "end", reason });
      expect(s.log.at(-1)).toEqual({ closed: 1000 });
    }
  });

  it("delivers everything sent before the end, then the end, then closes", async () => {
    const { channel, log } = await session();
    for (let seq = 1; seq <= 20; seq++) channel.sink.video(frame(seq, 300_000));
    channel.sink.end("idle", "Nobody was there.");
    channel.sink.message({ t: "stalled" });
    await until(() => "closed" in log.at(-1)!);
    expect(log.filter((item) => item instanceof Uint8Array)).toHaveLength(20);
    expect(log.slice(-2)).toEqual([{ t: "end", reason: "idle", message: "Nobody was there." }, { closed: 1000 }]);
  });

  it("survives a channel that throws, without repeating what it said", async () => {
    const { channel, log, screen, client } = await session();
    channel.onMessage = (message) => { throw new Error(`can't type ${JSON.stringify(message)}`); };
    screen.send({ t: "text", id: 1, text: SECRET });
    await until(() => channel.closes.length);
    await until(() => "closed" in log.at(-1)!);
    expect(channel.closes).toEqual(["failed"]);
    expect(JSON.stringify(log)).not.toContain(SECRET);
    await client.request("remote.list", {}); // The server is fine.
  });

  it("notices a phone that vanished without a word", async () => {
    const host = new FakeHost();
    const server = await serve(host, { heartbeatMs: 40 });
    const client = await dial(server);
    const alive = withTicket(server, await client.request("remote.open", { computer: "self", device: "A", viewOnly: true }));
    await opens(alive);
    const gone = withTicket(server, await client.request("remote.open", { computer: "self", device: "B", viewOnly: true }));
    await opens(gone);
    gone.pause(); // Reads nothing, answers no ping, and never says goodbye.
    await until(() => host.channels[1]!.closes.length);
    await pause(200);
    expect(host.channels[1]!.closes).toEqual(["closed"]);
    expect(host.channels[0]!.closes).toEqual([]);
  });

  it("is patient with a phone on a slow link, as long as the picture still gets through", async () => {
    const host = new FakeHost();
    const server = await serve(host, { heartbeatMs: 60 });
    const client = await dial(server);
    const { ticket } = await client.request("remote.open", { computer: "self" });
    // Answers no pings, as if they were still stuck behind the video.
    const ws = new WS(`wss://127.0.0.1:${server.port}/remote`, [], {
      rejectUnauthorized: false, headers: { authorization: `Bearer ${ticket}` }, autoPong: false,
    });
    ws.on("error", () => undefined);
    let received = 0;
    ws.on("message", (data) => { received += (data as Buffer).byteLength; });
    await opens(ws);
    const channel = host.channels[0]!;
    let sent = 0;
    const show = () => channel.sink.video(frame(++sent, 1024 * 1024));
    while (sent < 40) show();
    ws.pause();
    const started = performance.now();
    const trickle = setInterval(() => {
      // How much a slice lets through is up to the system: keep the link busy long enough on a fast one.
      while (performance.now() - started < 500 && channel.sink.buffered() < 20 * 1024 * 1024) show();
      ws.resume();
      setImmediate(() => ws.pause());
    }, 25);
    cleanups.push(() => clearInterval(trickle));
    await until(() => channel.sink.buffered() === 0 || channel.closes.length, 15_000);
    expect(channel.closes).toEqual([]);
    expect(performance.now() - started).toBeGreaterThan(400); // Longer than silence is forgiven.
    clearInterval(trickle);
    ws.resume();
    await until(() => received > sent * 1024 * 1024);
    await until(() => channel.closes.length); // Then it really is silent.
  }, 25_000);

  it("tells the viewer when the host vanished", async () => {
    const host = new FakeHost();
    const server = await serve(host);
    const network = await wire(server.port);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const [near, far] = [await dial(server), await dial(server, {}, network.url)];
    const log = record(await near.openRemoteScreen({ computer: "a" }));
    const other = record(await far.openRemoteScreen({ computer: "b" }));
    await until(() => log.length && other.length);
    network.cut(1); // The media socket.
    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(2_500);
      await pause(30); // Real pongs come back to the healthy one.
    }
    await until(() => other.length === 2);
    expect(other.at(-1)).toMatchObject({ closed: 1006, error: { code: "CONNECTION_LOST" } });
    expect(log).toHaveLength(1);
  });
});

describe("coming back and taking over", () => {
  async function two(first: object, second: object) {
    const host = new FakeHost();
    const server = await serve(host);
    const [a, b] = [await dial(server), await dial(server)];
    const one = record(await a.openRemoteScreen({ computer: "self", ...first }));
    await until(() => host.channels[0]!.starts);
    await b.request("remote.open", { computer: "self", ...second }); // Asking alone disturbs nobody.
    await pause(30);
    expect(host.channels[0]!.closes).toEqual([]);
    await b.openRemoteScreen({ computer: "self", ...second });
    await until(() => host.channels[2]!.starts);
    return { host, one };
  }

  it("ends the old session of a phone that changed networks, before the new one starts", async () => {
    const { host, one } = await two({ device: "Phone", viewOnly: true }, { device: "Phone", viewOnly: true });
    expect(host.channels[0]!.closes).toEqual(["replaced"]);
    expect(host.channels[1]!.closes).toEqual(["replaced"]); // The ticket it never used.
    expect(host.channels[2]!.closes).toEqual([]);
    expect(host.order).toEqual(["start 0", "close 0", "close 1", "start 2"]);
    await until(() => "closed" in one.at(-1)!);
    expect(one.at(-2)).toEqual({ t: "end", reason: "replaced" });
  });

  it("tells two phones of the same name apart by their ids", async () => {
    const { host } = await two({ device: "iPhone", deviceId: "a", viewOnly: true }, { device: "iPhone", deviceId: "b", viewOnly: true });
    expect(host.channels[0]!.closes).toEqual([]);
    const again = await two({ device: "iPhone", deviceId: "a", viewOnly: true }, { device: "Ada's iPhone", deviceId: "a", viewOnly: true });
    expect(again.host.channels[0]!.closes).toEqual(["replaced"]);
  });

  it("gives the screen to a second device that takes control", async () => {
    const { host } = await two({ device: "Phone" }, { device: "Tablet" });
    expect(host.channels.map((channel) => channel.closes)).toEqual([["replaced"], ["replaced"], []]);
  });

  it("lets someone watch next to whoever is in control", async () => {
    const { host } = await two({ device: "Phone" }, { device: "Tablet", viewOnly: true });
    expect(host.channels[0]!.closes).toEqual([]);
    expect(host.channels[2]!.closes).toEqual([]);
  });

  it("keeps an agent's desktop apart from the computer's own screen", async () => {
    const host = new FakeHost();
    const client = await dial(await serve(host));
    await client.openRemoteScreen({ computer: "self", device: "Phone" });
    host.openHandoff = handoff("h1", { target: "agent" });
    await client.openRemoteScreen({ computer: "self", device: "Phone", handoff: "h1" });
    await until(() => host.channels[1]!.starts);
    expect(host.channels[0]!.closes).toEqual([]);
  });
});

describe("handoffs", () => {
  it("reach a client on connecting, on every change, and after a reconnect", async () => {
    const host = new FakeHost();
    host.waiting = [handoff("one")];
    const server = await serve(host);
    const sockets: WS[] = [];
    const client = await dial(server, { webSocket: (url, init) => {
      const ws = wsFactory(url, init);
      sockets.push(ws as unknown as WS);
      return ws;
    } });
    await pause(50); // Even when it only listens later.
    const seen: string[][] = [];
    const off = client.onRemoteHandoffs((handoffs) => seen.push(handoffs.map(({ id }) => id)));
    expect(seen).toEqual([["one"]]);
    host.setHandoffs([handoff("one"), handoff("two")]);
    host.setHandoffs([handoff("one"), handoff("two")]); // Nothing new to say.
    await until(() => seen.length === 2);
    client.onStateChange((state) => { if (state === "reconnecting") host.setHandoffs([]); });
    sockets[0]!.terminate();
    await until(() => seen.length === 3);
    expect(seen).toEqual([["one"], ["one", "two"], []]);
    off();
    host.setHandoffs([handoff("three")]);
    await pause(30);
    expect(seen).toHaveLength(3);
    await server.close();
    expect(host.listeners.size).toBe(0);
  });

  it("reach only sockets that activated the capability", async () => {
    const host = new FakeHost();
    host.waiting = [handoff("one")];
    const server = await serve(host);
    const ws = media(server, { authorization: `Bearer ${server.token}` }, "/ws");
    const frames: Array<{ t: string }> = [];
    ws.on("message", (data) => frames.push(JSON.parse(String(data)) as { t: string }));
    await until(() => frames.length);
    host.setHandoffs([handoff("two")]);
    await pause(30);
    expect(frames.map(({ t }) => t)).toEqual(["hello"]);
    ws.send(JSON.stringify({ t: "req", id: 1, op: "client.hello", params: { capabilities: ["remote-control"] } }));
    await until(() => frames.length === 3);
    expect(frames[1]).toMatchObject({ t: "res", ok: true, result: { capabilities: ["remote-control"] } });
    expect(frames[2]).toMatchObject({ t: "remote.handoffs", handoffs: [{ id: "two" }] });
  });
});

describe("the client", () => {
  it("checks the pin on the media socket too, before the ticket leaves", async () => {
    const host = new FakeHost();
    const server = await serve(host);
    const other = await generate([{ name: "commonName", value: "Someone else" }], { keyType: "ec", curve: "P-256", algorithm: "sha256" });
    const heard: string[] = [];
    const impostor = createHttpsServer({ cert: other.cert, key: other.private });
    impostor.on("secureConnection", (socket) => socket.on("data", (data) => heard.push(String(data))));
    await new Promise<void>((resolve) => impostor.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => { impostor.closeAllConnections(); impostor.close(); });
    const network = await wire(server.port); // Honest at first.
    const client = await dial(server, {}, network.url);
    network.target = (impostor.address() as AddressInfo).port;
    await expect(client.openRemoteScreen({ computer: "self" })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(heard).toEqual([]);
    await until(() => host.channels[0]!.closes.length); // It told the host nobody is coming.
  });

  it("goes through a proxy's path prefix", async () => {
    const host = new FakeHost();
    const server = await serve(host);
    const paths: string[] = [];
    const proxy = createHttpsServer(tls);
    proxy.on("upgrade", (req, socket: Duplex, head) => {
      paths.push(req.url!);
      const upstream = tlsConnect({ host: "127.0.0.1", port: server.port, rejectUnauthorized: false }, () => {
        const lines = [`GET ${req.url!.replace(/^\/my\/klein/, "")} HTTP/1.1`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
        upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
        upstream.write(head);
        upstream.pipe(socket).pipe(upstream);
      });
      upstream.on("error", () => socket.destroy());
      socket.on("error", () => upstream.destroy());
      cleanups.push(() => upstream.destroy());
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => proxy.close());
    const client = await dial(server, {}, `wss://127.0.0.1:${(proxy.address() as AddressInfo).port}/my/klein/ws`);
    const log = record(await client.openRemoteScreen({ computer: "self" }));
    await until(() => log.length);
    expect(log[0]).toEqual(HELLO);
    expect(paths).toEqual(["/my/klein/ws", "/my/klein/remote"]);
  });

  it("says why it can't open a screen", async () => {
    const host = new FakeHost();
    const server = await serve(host);
    const legacy = await serve(host, { tls: undefined, remoteControl: undefined });
    const plain = await connect(legacy.url, { token: legacy.token, webSocket: (url: string) => new WS(url) as unknown as WebSocketLike, pingIntervalMs: 0 });
    cleanups.push(() => plain.close());
    await expect(plain.openRemoteScreen({ computer: "self" })).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // A factory that dials by itself, past the pin.
    let calls = 0;
    const rogue = await dial(server, { webSocket: (url, init) => {
      calls++;
      if (calls === 1) return wsFactory(url, init);
      return new WS(url, [], { headers: init.headers, rejectUnauthorized: false }) as unknown as WebSocketLike;
    } });
    await expect(rogue.openRemoteScreen({ computer: "self" })).rejects.toThrow(/fingerprint not enforced/);
    await until(() => host.channels[0]!.closes.length);
    expect(host.channels[0]!.closes).toHaveLength(1);
  });

  it("hears only what a host may say, whatever it sends", async () => {
    const host = new FakeHost();
    const client = await dial(await serve(host));
    const log = record(await client.openRemoteScreen({ computer: "self" }));
    await until(() => log.length === 1);
    const { sink } = host.channels[0]!;
    const display = { id: "a", name: "A", width: 100, height: 50, scale: 1, primary: true };
    const image = { t: "cursor-image", id: "a", png: "iVBORw0K", width: 24, height: 24, hotX: 4, hotY: 3 };
    for (const bad of [
      { ...HELLO, displays: undefined }, { ...HELLO, platform: 7 }, { ...HELLO, locked: "no" }, { t: "displays", displays: {}, display: "a" },
      { t: "state", locked: 1 }, { t: "cursor", x: "0", y: 0, visible: true }, { ...image, png: "!!!!" }, { ...image, png: "AAAAA" },
      { ...image, png: "A".repeat(2_100_000) }, { ...image, width: "24px" }, { t: "typed", id: "1", ok: true }, { t: "toString" }, { t: {} }, 4, [],
    ]) sink.message(bad as never);
    expect(host.channels[0]!.closes).toEqual([]);
    for (const good of [
      { ...HELLO, displays: [display, { ...display, width: 0 }, null, { ...display, id: {} }], extra: { a: 1 } }, { ...image, extra: 1 },
      { t: "stalled", message: { a: 1 } }, { t: "stalled", message: "x".repeat(5_000) }, { t: "cursor", x: 0.5, y: 1, visible: false, image: 7 },
      { t: "state", locked: true, secure: true, asleep: "yes" }, { t: "unlocked", id: 1, ok: false, message: "No." },
    ]) sink.message(good as never);
    await until(() => log.length === 8);
    expect(log.slice(1)).toEqual([
      { ...HELLO, displays: [display] }, image, { t: "stalled" }, { t: "stalled", message: "x".repeat(1_000) },
      { t: "cursor", x: 0.5, y: 1, visible: false }, { t: "state", locked: true, secure: true }, { t: "unlocked", id: 1, ok: false, message: "No." },
    ]);
  });

  it("leaves a host that says far too much at once", async () => {
    const host = new FakeHost();
    const client = await dial(await serve(host));
    const log = record(await client.openRemoteScreen({ computer: "self" }));
    await until(() => log.length === 1);
    host.channels[0]!.sink.message({ t: "stalled", message: "x".repeat(4 * 1024 * 1024) });
    await until(() => "closed" in log.at(-1)!);
    expect(log.at(-1)).toMatchObject({ error: expect.objectContaining({ message: expect.stringContaining("too long") }) });
    await until(() => host.channels[0]!.closes.length);
  });

  it("shows bytes that can't leave", async () => {
    const host = new FakeHost();
    const client = await dial(await serve(host));
    const screen = await client.openRemoteScreen({ computer: "self" });
    expect(screen.bufferedAmount).toBe(0);
    for (let i = 0; i < 2000; i++) screen.send({ t: "text", id: i, text: "x".repeat(4096) });
    expect(screen.bufferedAmount).toBeGreaterThan(1_000_000);
  });
});

describe("a relay", () => {
  /** Offers another server's screens, as Klein does for a computer it is paired with. */
  class RelayHost extends FakeHost {
    relayed: Uint8Array[] = [];
    constructor(readonly upstream: KleinClient) {
      super();
    }
    override async open(_client: RemoteClient, params: { computer: string; viewOnly?: boolean; device?: string }) {
      const screen = await this.upstream.openRemoteScreen({ ...params, computer: "self" });
      const channel: RemoteChannel = {
        start: (sink) => {
          screen.onVideo((bytes) => { this.relayed.push(bytes); sink.video(bytes); });
          screen.onMessage((message) => sink.message(message));
          screen.onClose(() => sink.end("failed", "The connection to that computer was lost."));
        },
        message: (message) => screen.send(message),
        close: () => screen.close(),
      };
      return { computer: { ...screen.opened.computer, id: params.computer }, viewOnly: params.viewOnly === true, channel: channel as FakeChannel };
    }
  }

  async function chain() {
    const host = new FakeHost();
    const far = await serve(host);
    const relay = new RelayHost(await dial(far));
    const near = await serve(relay);
    const phone = await dial(near);
    const screen = await phone.openRemoteScreen({ computer: "mac", device: "Phone" });
    await until(() => host.channels[0]!.starts);
    return { host, far, relay, near, phone, screen, channel: host.channels[0]!, log: record(screen) };
  }

  it("passes video, input and the end through two servers unchanged", async () => {
    const { host, relay, screen, channel, log } = await chain();
    const digest = createHash("sha256");
    for (let seq = 1; seq <= 60; seq++) {
      const bytes = frame(seq, 50_000 + seq);
      digest.update(bytes);
      channel.sink.video(bytes);
    }
    screen.send({ t: "text", id: 7, text: SECRET, secret: true });
    await until(() => channel.got.length && log.length === 61);
    expect(host.opens).toEqual([{ computer: "self", device: "Phone" }]);
    expect(channel.got).toEqual([{ t: "text", id: 7, text: SECRET, secret: true }]);
    const received = createHash("sha256");
    for (const item of log.slice(1)) received.update(item as Uint8Array);
    expect(received.digest("hex")).toBe(digest.digest("hex"));
    expect(relay.relayed).toHaveLength(60);
    channel.sink.end("stopped", "Stopped at the computer.");
    await until(() => "closed" in log.at(-1)!);
    expect(log.slice(-2)).toEqual([{ t: "end", reason: "stopped", message: "Stopped at the computer." }, { closed: 1000 }]);
    expect(channel.closes).toEqual(["stopped"]);
  });

  it("lets go at the far end when the phone leaves", async () => {
    const { phone, channel } = await chain();
    await phone.close();
    await until(() => channel.closes.length);
    expect(channel.closes).toEqual(["closed"]);
  });

  it("tells the phone when the far computer goes away", async () => {
    const { far, log } = await chain();
    await far.close();
    await until(() => "closed" in log.at(-1)!);
    expect(log.at(-2)).toMatchObject({ t: "end", reason: "closed" });
  });
});
