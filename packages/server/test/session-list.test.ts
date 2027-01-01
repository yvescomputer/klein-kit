import { afterEach, describe, expect, it } from "vitest";
import WS from "ws";
import { connect } from "@klein-kit/client";
import type { KleinClient } from "@klein-kit/client";
import type { ServerFrame, SessionInfo } from "@klein-kit/protocol";
import { applyListChanges } from "../../client/src/session-list.js";
import { startServer } from "../src/index.js";
import type { SessionSource } from "../src/index.js";
import { SessionLists } from "../src/session-list.js";

const session = (n: number, more: Partial<SessionInfo> = {}): SessionInfo => ({
  sessionId: `s${n}`, provider: "codex", status: "ended", createdAt: n, lastSeq: 1, title: `Chat ${n}, about something`, cwd: `/work/${n}`, ...more,
});

describe("SessionLists", () => {
  const between = (from: SessionInfo[], to: SessionInfo[]) => {
    const lists = new SessionLists();
    const old = lists.version(from);
    lists.keep(old);
    return lists.changes(old.etag, lists.version(to));
  };
  const many = Array.from({ length: 30 }, (_, n) => session(n));

  it("says which fields changed, appeared and went", () => {
    const from = many.with(4, session(4, { busy: true, model: "a" }));
    const to = many.with(4, session(4, { busy: false, pinned: true }));
    const changes = between(from, to)!;
    expect(changes.changed).toEqual([{ sessionId: "s4", busy: false, pinned: true, model: null }]);
    expect(applyListChanges(from, changes)).toEqual(to);
  });

  it("gets every mix of new, gone and changed sessions right", () => {
    let seed = 5;
    const random = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
    let next = 1000;
    for (let round = 0; round < 300; round++) {
      let to = many.filter(() => random(6) > 0).map((entry) => (random(5) ? entry : { ...entry, lastSeq: random(99), ...(random(2) ? { pinned: true } : {}) }));
      for (let n = random(4); n > 0; n--) to = to.toSpliced(random(to.length + 1), 0, session(next++));
      const changes = between(many, to);
      expect(changes).toBeDefined();
      // As it arrives.
      expect(applyListChanges(many, JSON.parse(JSON.stringify(changes)))).toEqual(to);
    }
  });

  it("gives up on another order, an unknown list, and a list with an id twice", () => {
    expect(between(many, many.toReversed())).toBeUndefined();
    expect(between(many, [...many, many[0]!])).toBeUndefined();
    const lists = new SessionLists();
    expect(lists.changes("never", lists.version(many))).toBeUndefined();
  });

  it("notices changes in objects the host hands out again", () => {
    const live = many.map((entry) => ({ ...entry }));
    const lists = new SessionLists();
    const old = lists.version(live);
    lists.keep(old);
    live[2]!.busy = true;
    expect(lists.changes(old.etag, lists.version(live))?.changed).toEqual([{ sessionId: "s2", busy: true }]);
  });

  it("forgets old lists", () => {
    const lists = new SessionLists();
    const first = lists.version(many);
    lists.keep(first);
    for (let n = 0; n < 8; n++) lists.keep(lists.version(many.with(0, session(0, { lastSeq: 100 + n }))));
    expect(lists.changes(first.etag, lists.version(many.with(1, session(1, { lastSeq: 7 }))))).toBeUndefined();
  });
});

describe("the session list over the wire", () => {
  const cleanups: Array<() => unknown> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  async function host() {
    let sessions = Array.from({ length: 50 }, (_, n) => session(n));
    const listeners = new Set<(urgent?: boolean) => void>();
    const sessionSource = {
      list: () => sessions, get: () => undefined, open: async () => { throw new Error("no"); }, create: async () => { throw new Error("no"); },
      onChange: (listener: (urgent?: boolean) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    } as unknown as SessionSource;
    const server = await startServer({ port: 0, heartbeatMs: 0, compression: false, sessionSource });
    cleanups.push(() => server.close());
    return {
      server,
      get sessions() { return sessions; },
      set(next: SessionInfo[], tell = true) {
        sessions = next;
        if (tell) for (const listener of listeners) listener(true);
      },
    };
  }

  /** A client, what the server sent it, and the lists it told about. */
  async function device(url: string, token: string, without: string[] = []) {
    const frames: ServerFrame[] = [];
    const sockets: WS[] = [];
    const client: KleinClient = await connect(url, {
      token, pingIntervalMs: 0,
      webSocket: (to, init) => {
        const names = init.headers["x-klein-capabilities"]!.split(",").filter((name) => !without.includes(name));
        const socket = new WS(to, init.protocols, { ...init, headers: { ...init.headers, "x-klein-capabilities": names.join(",") } } as WS.ClientOptions);
        socket.on("message", (data) => {
          frames.push(JSON.parse(String(data)) as ServerFrame);
        });
        sockets.push(socket);
        return socket as never;
      },
    });
    cleanups.push(() => client.close());
    const lists: SessionInfo[][] = [];
    client.onSessions((list) => lists.push(list));
    return { client, frames, lists, sockets, pushes: () => frames.filter(({ t }) => t.startsWith("sessions")) };
  }
  const until = async (check: () => boolean) => {
    for (let n = 0; !check(); n++) {
      if (n > 300) throw new Error("it never happened");
      await new Promise((done) => setTimeout(done, 10));
    }
  };

  it("pushes only what changed", async () => {
    const desk = await host();
    const { client, lists, pushes } = await device(desk.server.url, desk.server.token);
    await client.listSessions({ stopped: true });
    desk.set(desk.sessions.with(7, session(7, { busy: true })));
    await until(() => lists.length === 1);
    desk.set([session(99), ...desk.sessions.slice(0, 20), ...desk.sessions.slice(21)]);
    await until(() => lists.length === 2);
    expect(lists[0]![7]!.busy).toBe(true);
    expect(lists[1]).toEqual(desk.sessions);
    expect(pushes().map(({ t }) => t)).toEqual(["sessions.changed", "sessions.changed"]);
    expect(JSON.stringify(pushes()).length).toBeLessThan(700);
    expect(await client.listSessions({ stopped: true })).toEqual(desk.sessions);
  });

  it("catches up after a reconnect with what changed meanwhile", async () => {
    const desk = await host();
    const { client, frames, lists, sockets } = await device(desk.server.url, desk.server.token);
    await client.listSessions({ stopped: true });
    desk.set(desk.sessions.with(7, session(7, { busy: true })));
    await until(() => lists.length === 1);
    frames.length = 0;
    sockets[0]!.terminate();
    desk.set(desk.sessions.with(8, session(8, { busy: true })), false);
    await until(() => lists.length === 2);
    expect(lists[1]).toEqual(desk.sessions);
    expect(JSON.stringify(frames.filter(({ t }) => t === "res")).length).toBeLessThan(400);
  });

  it("is right again when a push is about a list the client doesn't have", async () => {
    const desk = await host();
    const { client, lists, sockets } = await device(desk.server.url, desk.server.token);
    await client.listSessions({ stopped: true });
    sockets[0]!.emit("message", Buffer.from(JSON.stringify({ t: "sessions.changed", etag: "x", changes: { base: "other", removed: ["s1"] } })), false);
    desk.set(desk.sessions.with(3, session(3, { busy: true })));
    await until(() => lists.at(-1)?.[3]?.busy === true);
    expect(lists.at(-1)).toEqual(desk.sessions);
  });

  it("stays right when lists and pushes cross", async () => {
    const desk = await host();
    const { client, lists } = await device(desk.server.url, desk.server.token);
    for (let n = 0; n < 200; n++) {
      desk.set(desk.sessions.with(n % 50, session(n % 50, { lastSeq: 1000 + n })));
      if (n % 3 === 0) void client.listSessions({ stopped: true });
      if (n % 7 === 0) await new Promise((done) => setImmediate(done));
    }
    await until(() => JSON.stringify(lists.at(-1)) === JSON.stringify(desk.sessions));
    expect(await client.listSessions({ stopped: true })).toEqual(desk.sessions);
  });

  it("gives an older client whole lists", async () => {
    const desk = await host();
    const { client, lists, pushes } = await device(desk.server.url, desk.server.token, ["session-list-changes"]);
    // The client would ask for it with client.hello too, as the server offers it.
    await client.request("client.hello", { capabilities: ["push-sync"] });
    await client.listSessions({ stopped: true });
    desk.set(desk.sessions.with(7, session(7, { busy: true })));
    await until(() => lists.length === 1);
    expect(pushes().map(({ t }) => t)).toEqual(["sessions"]);
    expect(lists[0]).toEqual(desk.sessions);
  });
});
