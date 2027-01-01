import { afterEach, describe, expect, it } from "vitest";
import WS from "ws";
import { connect } from "@klein-kit/client";
import type { SessionHistory } from "@klein-kit/protocol";
import { HistoryCache } from "../../client/src/history-cache.js";
import { HistoryVersions } from "../src/history-versions.js";
import { startServer } from "../src/index.js";
import type { SessionSource } from "../src/index.js";

const tool = (n: number) => ({ id: `t${n}`, kind: "tool", output: `output ${n} `.repeat(20) });
const history = (from: number, to: number): SessionHistory => ({
  seq: to,
  messages: Array.from({ length: to }, (_, n) => ({ role: n % 2 ? "assistant" : "user", text: `message ${n}`, turnId: `turn-${n >> 1}` })),
  timeline: { items: Array.from({ length: to - from }, (_, n) => tool(from + n)), userOffset: from },
});

describe("history changes", () => {
  /** The same way over the wire every time: what the client ends up with, and how long the answer was. */
  function pair() {
    const versions = new HistoryVersions();
    const cache = new HistoryCache();
    return {
      versions, cache,
      open(now: SessionHistory, id = "s") {
        const answer = JSON.stringify(versions.answer(id, now, cache.etag(id) ?? ""));
        return { got: cache.take(id, JSON.parse(answer)), length: answer.length };
      },
    };
  }

  it("sends only the rows that are new", () => {
    const { open } = pair();
    expect(open(history(0, 200)).got).toEqual(history(0, 200));
    const again = open(history(0, 202));
    expect(again.got).toEqual(history(0, 202));
    expect(again.length).toBeLessThan(1_200);
    expect(open(history(0, 202)).length).toBeLessThan(250);
  });

  it("copes with rows dropped from the front and the middle, changed, moved and repeated", () => {
    const { open } = pair();
    let seed = 3;
    const random = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
    let items: unknown[] = Array.from({ length: 120 }, (_, n) => tool(n));
    for (let round = 0; round < 200; round++) {
      items = items.filter(() => random(20) > 0).map((item) => (random(25) ? item : { ...(item as object), status: round }));
      if (random(4) === 0) items = [...items.slice(40), ...items.slice(0, 40)];
      if (random(4) === 0) items.push(items[random(items.length)]);
      for (let n = random(12); n > 0; n--) items.splice(random(items.length + 1), 0, tool(1_000 + random(5_000)));
      const now: SessionHistory = { ...history(0, 30 + round), timeline: { items, userOffset: round } };
      expect(open(now).got).toEqual(now);
    }
  });

  it("handles a timeline that appears or goes", () => {
    const { open } = pair();
    const { timeline: _timeline, ...bare } = history(0, 10);
    for (const now of [bare, history(0, 10), bare, history(2, 12)]) expect(open(now).got).toEqual(now);
  });

  it("isn't confused when whoever got a history changes it", () => {
    const { open } = pair();
    const first = open(history(0, 50)).got!;
    (first.timeline!.items[3] as { output: string }).output = "changed here";
    first.messages.length = 0;
    expect(open(history(0, 51)).got).toEqual(history(0, 51));
  });

  it("forgets on either side without harm", () => {
    const { open, cache, versions } = pair();
    open(history(0, 50));
    cache.forget("s");
    expect(open(history(0, 51)).got).toEqual(history(0, 51));
    for (let n = 0; n < 12; n++) versions.answer(`other ${n}`, { seq: 0, messages: Array.from({ length: 5_000 }, () => ({ role: "user", text: "x" })) }, "");
    const whole = open(history(0, 52));
    expect(whole.got).toEqual(history(0, 52));
    expect(whole.length).toBeGreaterThan(8_000);
  });

  it("asks again when the answer builds on a history that isn't there any more", () => {
    const { open, cache, versions } = pair();
    open(history(0, 20));
    const late = versions.answer("s", history(0, 22), cache.etag("s")!);
    open(history(0, 24));
    expect(cache.take("s", late)).toBeUndefined();
    expect(open(history(0, 26)).got).toEqual(history(0, 26));
  });
});

describe("session.history over the wire", () => {
  const cleanups: Array<() => unknown> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  async function desk(hide: boolean) {
    let now = history(0, 300);
    const sessionSource = {
      list: () => [], get: () => undefined, open: async () => { throw new Error("no"); }, create: async () => { throw new Error("no"); },
      history: async () => now,
    } as unknown as SessionSource;
    const server = await startServer({ port: 0, heartbeatMs: 0, compression: false, sessionSource });
    cleanups.push(() => server.close());
    let received = 0;
    const sockets: WS[] = [];
    const client = await connect(server.url, {
      token: server.token, pingIntervalMs: 0,
      webSocket: (url, init) => {
        const socket = new WS(url, init.protocols, init as WS.ClientOptions);
        const listen = socket.addEventListener.bind(socket) as (type: string, listener: (event: { data: unknown }) => void) => void;
        socket.addEventListener = ((type: string, listener: (event: { data: unknown }) => void) => listen(type, type !== "message" ? listener : (event) => {
          received += String(event.data).length;
          listener({ data: hide ? String(event.data).replace(/,"history-changes"/, "") : event.data });
        })) as never;
        sockets.push(socket);
        return socket as never;
      },
    });
    cleanups.push(() => client.close());
    return { client, sockets, set: (next: SessionHistory) => { now = next; }, bytes: () => { const all = received; received = 0; return all; } };
  }

  it("sends what is new, also after a reconnect and to two who ask at once", async () => {
    const { client, sockets, set, bytes } = await desk(false);
    expect(await client.sessionHistory("s")).toEqual(history(0, 300));
    expect(bytes()).toBeGreaterThan(50_000);
    const dropped = new Promise<void>((done) => client.onStateChange((state) => { if (state === "reconnecting") done(); }));
    sockets[0]!.terminate();
    await dropped;
    bytes();
    set(history(0, 302));
    expect(await Promise.all([client.sessionHistory("s"), client.sessionHistory("s")])).toEqual([history(0, 302), history(0, 302)]);
    expect(bytes()).toBeLessThan(5_000);
    set(history(1, 303));
    expect(await client.sessionHistory("s")).toEqual(history(1, 303));
  });

  it("gets all of it from a server that doesn't know this, and gives all of it to a client that doesn't", async () => {
    const { client, set, bytes } = await desk(true);
    await client.sessionHistory("s");
    set(history(0, 302));
    bytes();
    expect(await client.sessionHistory("s")).toEqual(history(0, 302));
    expect(bytes()).toBeGreaterThan(50_000);
    expect(await client.request("session.history", { sessionId: "s" })).toEqual(history(0, 302));
  });
});
