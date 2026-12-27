import { afterEach, describe, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION } from "@klein-kit/protocol";
import { connect } from "../src/index.js";
import { describeSocketFailure } from "../src/errors.js";
import type { WebSocketInit, WebSocketLike } from "../src/index.js";

/** Socket that says hello on the next tick and records what it was given. */
class HelloSocket implements WebSocketLike {
  readyState = 1;
  #listeners = new Map<string, Array<(event: never) => void>>();

  constructor() {
    setTimeout(() => {
      this.#emit("open", undefined);
      this.#emit("message", { data: JSON.stringify({ t: "hello", protocol: PROTOCOL_VERSION, version: "t" }) });
    }, 0);
  }

  send(): void {}

  close(code = 1000, reason = ""): void {
    this.readyState = 3;
    setTimeout(() => this.#emit("close", { code, reason }), 0);
  }

  addEventListener(type: string, listener: (event: never) => void): void {
    const list = this.#listeners.get(type) ?? [];
    list.push(listener);
    this.#listeners.set(type, list);
  }

  #emit(type: string, event: unknown): void {
    for (const listener of this.#listeners.get(type) ?? []) listener(event as never);
  }
}

describe("connect token transport", () => {
  it("hands two-parameter factories a Bearer header and token subprotocol, never a query token", async () => {
    const seen: Array<{ url: string; init: WebSocketInit }> = [];
    const client = await connect("ws://127.0.0.1:1", {
      token: "tök/en+",
      pingIntervalMs: 0,
      webSocket: (url, init) => {
        seen.push({ url, init });
        return new HelloSocket();
      },
    });
    await client.close();
    expect(seen[0]?.url).toBe("ws://127.0.0.1:1/ws");
    expect(seen[0]?.init.headers).toMatchObject({ authorization: "Bearer tök/en+" });
    expect(seen[0]?.init.protocols).toEqual([
      "klein-remote.v1",
      `klein-token.${Buffer.from("tök/en+").toString("base64url")}`,
    ]);
    expect(seen[0]?.init.createConnection).toBeUndefined();
  });

  it("keeps the query token for legacy one-parameter factories", async () => {
    const urls: string[] = [];
    const client = await connect("ws://127.0.0.1:1", {
      token: "abc",
      pingIntervalMs: 0,
      webSocket: (url) => {
        urls.push(url);
        return new HelloSocket();
      },
    });
    await client.close();
    expect(urls[0]).toBe("ws://127.0.0.1:1/ws?token=abc");
  });

  it("refuses fingerprint pinning on a plain ws:// URL", async () => {
    let calls = 0;
    await expect(
      connect("ws://127.0.0.1:1", {
        token: "abc",
        fingerprint: "00".repeat(32),
        webSocket: (_url, _init) => {
          calls += 1;
          return new HelloSocket();
        },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(calls).toBe(0);
  });
});

/** A socket the test drives by hand: nothing happens until it says so. */
class ScriptedSocket implements WebSocketLike {
  readyState = 0;
  closed: number[] = [];
  terminated = false;
  sent: Array<{ id: number; op: string }> = [];
  /** The connection under a `ws` socket; browser sockets have none. */
  _socket?: { bytesRead: number };
  #listeners = new Map<string, Array<(event: never) => void>>();

  send(data: string): void {
    this.sent.push(JSON.parse(data) as { id: number; op: string });
  }

  close(code = 1000): void {
    this.closed.push(code);
  }

  terminate(): void {
    this.terminated = true;
  }

  addEventListener(type: string, listener: (event: never) => void): void {
    const list = this.#listeners.get(type) ?? [];
    list.push(listener);
    this.#listeners.set(type, list);
  }

  emit(type: string, event: unknown): void {
    for (const listener of this.#listeners.get(type) ?? []) listener(event as never);
  }

  hello(): void {
    this.readyState = 1;
    this.emit("message", { data: JSON.stringify({ t: "hello", protocol: PROTOCOL_VERSION, version: "t" }) });
  }

  reply(id: number, result: unknown = {}): void {
    this.emit("message", { data: JSON.stringify({ t: "res", id, ok: true, result }) });
  }
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** connect() against scripted sockets; the first one says hello straight away. */
async function scriptedClient(options: Parameters<typeof connect>[1] = {}, url = "ws://127.0.0.1:1") {
  const sockets: ScriptedSocket[] = [];
  const pending = connect(url, {
    pingIntervalMs: 0,
    ...options,
    webSocket: (_url, _init) => {
      const socket = new ScriptedSocket();
      sockets.push(socket);
      return socket;
    },
  });
  sockets[0]?.hello();
  return { client: await pending, sockets };
}

describe("connection failures", () => {
  it("says why the socket failed instead of 'socket closed (1006)'", async () => {
    const attempt = connect("ws://127.0.0.1:12199", {
      webSocket: (_url, _init) => {
        const socket = new ScriptedSocket();
        setTimeout(() => {
          socket.emit("error", { message: "connect ECONNREFUSED 127.0.0.1:12199", error: { code: "ECONNREFUSED" } });
          socket.emit("close", { code: 1006, reason: "" });
        }, 0);
        return socket;
      },
    });
    await expect(attempt).rejects.toMatchObject({
      code: "CONNECTION_LOST",
      message: "nothing is listening at 127.0.0.1:12199; is klein serve running on that port?",
    });
  });

  it("treats an untrusted certificate on wss:// without a pin as final", () => {
    const failure = describeSocketFailure(
      { code: "DEPTH_ZERO_SELF_SIGNED_CERT", message: "self-signed certificate; if the root CA is installed locally, try…" },
      "wss://box.example:12199/ws",
      false,
    );
    expect(failure.code).toBe("BAD_REQUEST");
    expect(failure.message).toContain("self-signed certificate");
    expect(failure.message).toContain("fingerprint");
  });

  it("names scheme mix-ups and wrong paths", () => {
    expect(describeSocketFailure({ code: "EPROTO", message: "write EPROTO …wrong version number…" }, "wss://h:1/ws", false).message)
      .toBe("h:1 doesn't speak TLS; try ws:// instead of wss://");
    expect(describeSocketFailure({ code: "ECONNRESET", message: "socket hang up" }, "ws://h:1/ws", false).message)
      .toBe("h:1 hung up during the handshake; if it serves TLS, use wss://");
    expect(describeSocketFailure({ message: "Unexpected server response: 404" }, "ws://h:1/nope", false).message)
      .toBe("h:1 answered, but not as a klein server (HTTP 404); check the address");
    expect(describeSocketFailure({ code: "ENOTFOUND", message: "getaddrinfo ENOTFOUND h" }, "ws://h:1/ws", false).code)
      .toBe("CONNECTION_LOST");
  });

  it("drops the socket when hello never comes, and ignores a late one", async () => {
    let socket: ScriptedSocket | undefined;
    const attempt = connect("ws://127.0.0.1:1", {
      helloTimeoutMs: 20,
      pingIntervalMs: 5, // A revived client would start pinging.
      webSocket: (_url, _init) => {
        socket = new ScriptedSocket();
        return socket;
      },
    });
    await expect(attempt).rejects.toMatchObject({ message: "server did not say hello in time" });
    // No closing handshake to wait for: an upgraded socket would linger.
    expect(socket?.terminated).toBe(true);
    socket?.hello(); // Late: must not revive a client nobody holds.
    await tick(30);
    expect(socket?.sent).toEqual([]);
  });

  it("keeps retrying a certificate failure once it has connected before", async () => {
    const { client, sockets } = await scriptedClient({ maxBackoffMs: 1 }, "wss://box.example:1");
    sockets[0]?.emit("close", { code: 1006, reason: "" });
    await tick(20);
    sockets[1]?.emit("error", { message: "self-signed certificate", error: { code: "DEPTH_ZERO_SELF_SIGNED_CERT" } });
    sockets[1]?.emit("close", { code: 1006, reason: "" });
    expect(client.state).toBe("reconnecting");
    expect(client.lastError?.message).toContain("certificate this computer doesn't trust");
    await tick(20);
    expect(sockets.length).toBeGreaterThan(2);
    await client.close();
  });
});

describe("dead links", () => {
  it("drops a socket that stops answering pings without waiting for a close handshake", async () => {
    const { client, sockets } = await scriptedClient({ pingIntervalMs: 15, pingTimeoutMs: 15, maxBackoffMs: 10_000 });
    // Timers on Windows are coarse: wait for it, rather than for a fixed time.
    await expect.poll(() => sockets[0]?.terminated).toBe(true);
    expect(client.state).toBe("reconnecting");
    await client.close();
  });

  it("times out a quick request that gets no answer", async () => {
    const { client } = await scriptedClient({ requestTimeoutMs: 20 });
    await expect(client.request("interrupt", { sessionId: "s" })).rejects.toMatchObject({
      code: "CONNECTION_LOST",
      message: "the server didn't answer in time (interrupt)",
    });
    await client.close();
  });

  it("waits for a reconnect instead of failing a request with 'not connected'", async () => {
    const { client, sockets } = await scriptedClient({ maxBackoffMs: 1 });
    sockets[0]?.emit("close", { code: 1006, reason: "" });
    expect(client.state).toBe("reconnecting");
    const request = client.request("interrupt", { sessionId: "s" });
    await tick(20);
    sockets[1]?.hello();
    const sent = sockets[1]?.sent.find((frame) => frame.op === "interrupt");
    expect(sent).toBeDefined();
    sockets[1]?.reply(sent!.id);
    await expect(request).resolves.toEqual({});
    await client.close();
  });

  it("gives up waiting after reconnectWaitMs", async () => {
    const { client, sockets } = await scriptedClient({ reconnectWaitMs: 20, maxBackoffMs: 10_000 });
    sockets[0]?.emit("close", { code: 1006, reason: "" });
    await expect(client.request("interrupt", { sessionId: "s" })).rejects.toMatchObject({
      message: "still reconnecting to the server; try again in a moment",
    });
    await client.close();
  });

  it("checkNow skips the reconnect backoff", async () => {
    const { client, sockets } = await scriptedClient({ maxBackoffMs: 60_000 });
    sockets[0]?.emit("close", { code: 1006, reason: "" });
    sockets[0]?.emit("close", { code: 1006, reason: "" });
    expect(sockets).toHaveLength(1);
    client.checkNow();
    expect(sockets).toHaveLength(2);
    await client.close();
  });
});

describe("slow links", () => {
  afterEach(() => vi.useRealTimers());

  /** A client with its usual timing, on a clock the test moves. */
  async function slowClient(bytes = true) {
    vi.useFakeTimers();
    const { client, sockets } = await scriptedClient({ pingIntervalMs: 8_000, maxBackoffMs: 60_000 });
    const socket = sockets[0]!;
    if (bytes) socket._socket = { bytesRead: 100 };
    const pings = () => socket.sent.filter((frame) => frame.op === "ping");
    /** Part of a long message comes in every half second. */
    const receive = async (ms: number) => {
      for (let passed = 0; passed < ms; passed += 500) {
        await vi.advanceTimersByTimeAsync(500);
        socket._socket!.bytesRead += 30_000;
      }
    };
    return { client, socket, pings, receive };
  }

  it("keeps a link on which one long message is still arriving", async () => {
    const { client, socket, pings, receive } = await slowClient();
    const history = client.request("session.history", { sessionId: "s" });
    await receive(90_000);
    expect(socket.terminated).toBe(false);
    expect(client.state).toBe("connected");
    // The server hears from us meanwhile: it drops clients that stay silent.
    expect(pings().length).toBeGreaterThanOrEqual(11);
    socket.reply(socket.sent.find((frame) => frame.op === "session.history")!.id, { seq: 1 });
    await expect(history).resolves.toEqual({ seq: 1 });
    await client.close();
  });

  it("notices a link that dies in the middle of a long message without waiting for the next ping", async () => {
    const { client, socket, receive } = await slowClient();
    const history = client.request("session.history", { sessionId: "s" });
    const lost = expect(history).rejects.toMatchObject({ message: "server stopped answering pings" });
    await receive(10_000); // A ping went out at 8 s.
    await vi.advanceTimersByTimeAsync(3_000);
    expect(socket.terminated).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(socket.terminated).toBe(true);
    await lost;
    await client.close();
  });

  it.each([true, false])("notices an idle link that died as fast as ever (bytes known: %s)", async (bytes) => {
    const { client, socket } = await slowClient(bytes);
    await vi.advanceTimersByTimeAsync(11_900);
    expect(socket.terminated).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(socket.terminated).toBe(true);
    await client.close();
  });

  it("goes by whole messages on sockets that don't count bytes", async () => {
    const { client, socket } = await slowClient(false);
    await vi.advanceTimersByTimeAsync(10_000);
    socket.emit("message", { data: JSON.stringify({ t: "projects", projects: [] }) });
    await vi.advanceTimersByTimeAsync(9_000);
    expect(socket.terminated).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(socket.terminated).toBe(true);
    await client.close();
  });

  it("waits for a quick answer queued behind a long message", async () => {
    const { client, socket, receive } = await slowClient();
    let failed = false;
    const list = client.request("session.list", {});
    list.catch(() => { failed = true; });
    await receive(60_000);
    expect(failed).toBe(false);
    socket.reply(socket.sent.find((frame) => frame.op === "session.list")!.id, { sessions: [] });
    await expect(list).resolves.toEqual({ sessions: [] });
    await client.close();
  });

  it("still gives up on a quick request the server forgot, long message or not", async () => {
    const { client, socket, pings, receive } = await slowClient();
    let failure: unknown;
    client.request("session.list", {}).catch((error: unknown) => { failure = error; });
    await receive(25_000);
    expect(failure).toBeUndefined();
    // The long message is through, and so are the answers to pings sent after the request.
    for (const ping of pings()) socket.reply(ping.id);
    await vi.advanceTimersByTimeAsync(0);
    expect(failure).toMatchObject({ message: "the server didn't answer in time (session.list)" });
    expect(socket.terminated).toBe(false);
    await client.close();
  });

  it("fails a quick request with the link when that goes silent", async () => {
    const { client, socket, pings } = await slowClient();
    let failedAt: number | undefined;
    const started = Date.now();
    client.request("session.list", {}).catch(() => { failedAt = Date.now() - started; });
    for (const at of [8_000, 16_000]) {
      await vi.advanceTimersByTimeAsync(at - (Date.now() - started));
      socket.reply(pings().at(-1)!.id);
    }
    await vi.advanceTimersByTimeAsync(10_000);
    expect(failedAt).toBeLessThanOrEqual(22_000);
    expect(socket.terminated).toBe(true);
    await client.close();
  });
});

describe("blocked clients", () => {
  it("rejects parked and new prompts with the reason instead of hanging", async () => {
    const { client, sockets } = await scriptedClient({ maxBackoffMs: 1 });
    sockets[0]?.emit("close", { code: 1006, reason: "" });
    const parked = client.requestPrompt({ sessionId: "s", turnId: "t1", input: "hi" });
    await tick(20);
    sockets[1]?.emit("close", { code: 4401, reason: "" });
    await expect(parked).rejects.toMatchObject({ code: "UNAUTHORIZED", message: "server rejected the token" });
    expect(client.state).toBe("blocked");
    await expect(client.requestPrompt({ sessionId: "s", turnId: "t2", input: "hi" })).rejects.toMatchObject({
      message: "server rejected the token",
    });
    await expect(client.request("interrupt", { sessionId: "s" })).rejects.toMatchObject({
      message: "server rejected the token",
    });
    await client.close();
  });

  it("reports the reason it blocked with the state change", async () => {
    const { client, sockets } = await scriptedClient();
    const reasons: Array<string | undefined> = [];
    client.onStateChange((state, reason) => reasons.push(`${state}: ${reason?.message}`));
    sockets[0]?.emit("message", { data: JSON.stringify({ t: "hello", protocol: 999, version: "t" }) });
    expect(reasons.at(-1)).toMatch(/^blocked: server speaks klein-remote\/999/);
    await client.close();
  });
});

describe("closing offline", () => {
  it("remembers a close made while reconnecting and sends it once back", async () => {
    const { client, sockets } = await scriptedClient({ maxBackoffMs: 1 });
    sockets[0]?.emit("close", { code: 1006, reason: "" });
    const parked = client.requestPrompt({ sessionId: "s", turnId: "t1", input: "hi" });
    await client.requestClose("s");
    await expect(parked).rejects.toMatchObject({ code: "SESSION_CLOSED" });
    await tick(20);
    sockets[1]?.hello();
    await tick();
    expect(sockets[1]?.sent.map((frame) => frame.op)).toEqual(["session.close"]);
    await client.close();
  });
});

/** A live, idle hosted session as the server describes it on attach. */
function idleSnapshot(sessionId: string) {
  return {
    sessionId,
    provider: "pi",
    capabilities: {
      fileInput: "none",
      imageInput: "none",
      modelDiscovery: "none",
      checklist: "native",
      permissionCallback: "native",
      permissionModes: "native",
      resume: "native",
      subagents: "none",
      reasoningControls: "none",
      usage: "native",
      reasoningStream: "none",
      interrupt: "native",
      mcp: "none",
      midSessionModelChange: "none",
    },
    live: true,
    seq: 0,
    taskState: { goal: "", status: "pending", checklist: [], decisions: [], openQuestions: [], filesTouched: [], history: [] },
    usage: {},
    queuedTurns: [],
    pendingPermissions: [],
    settledTurns: [],
  };
}

/** A client with session "s" attached, its first socket already dropped. */
async function offlineSession() {
  const { client, sockets } = await scriptedClient({ maxBackoffMs: 10_000 });
  const attaching = client.attach("s");
  const request = sockets[0]!.sent.find((frame) => frame.op === "session.attach")!;
  sockets[0]!.reply(request.id, { snapshot: idleSnapshot("s"), replay: "snapshot" });
  const session = await attaching;
  sockets[0]!.emit("close", { code: 1006, reason: "" });
  expect(client.state).toBe("reconnecting");
  return { client, sockets, session };
}

describe("sessions while reconnecting", () => {
  it("detaches at once rather than waiting for the server", async () => {
    const { client, session } = await offlineSession();
    const started = Date.now();
    await session.detach();
    expect(Date.now() - started).toBeLessThan(100);
    expect(session.closed).toBe(true);
    await client.close();
  });

  it("Stop withdraws a prompt still waiting for the server", async () => {
    const { client, sockets, session } = await offlineSession();
    const turn = session.prompt("hi");
    const started = Date.now();
    await session.interrupt();
    expect(Date.now() - started).toBeLessThan(100);
    await expect(Promise.resolve(turn)).rejects.toThrow("stopped before it reached the server");
    client.checkNow();
    sockets[1]?.hello();
    await tick();
    expect(sockets[1]?.sent.map((frame) => frame.op)).not.toContain("prompt");
    expect(sockets[1]?.sent.map((frame) => frame.op)).not.toContain("interrupt");
    await client.close();
  });

  it("pipelines client.hello when server advertises capabilities and hydrates compact EventBatchFrame (t: evts)", async () => {
    const socket = new ScriptedSocket();
    const connecting = connect("ws://127.0.0.1:1", {
      token: "t",
      pingIntervalMs: 0,
      webSocket: () => socket,
    });
    socket.readyState = 1;
    socket.emit("message", {
      data: JSON.stringify({
        t: "hello",
        protocol: PROTOCOL_VERSION,
        version: "0.1.0",
        capabilities: ["event-batch", "compact-events"],
      }),
    });
    const client = await connecting;
    expect(client.serverCapabilities.has("event-batch")).toBe(true);
    expect(client.serverCapabilities.has("compact-events")).toBe(true);
    expect(socket.sent[0]).toMatchObject({
      op: "client.hello",
      params: { capabilities: ["event-batch", "compact-events"] },
    });

    const attaching = client.attach("s-1");
    const attachReq = socket.sent.find((frame) => frame.op === "session.attach")!;
    socket.emit("message", {
      data: JSON.stringify({
        t: "res",
        id: attachReq.id,
        ok: true,
        result: {
          replay: "snapshot",
          snapshot: {
            sessionId: "s-1",
            provider: "claude",
            capabilities: {
              fileInput: "none", imageInput: "none", modelDiscovery: "none", checklist: "native",
              permissionCallback: "native", permissionModes: "native", resume: "native", subagents: "none",
              reasoningControls: "none", usage: "native", reasoningStream: "none", interrupt: "native",
              mcp: "none", midSessionModelChange: "none",
            },
            live: true,
            seq: 1,
            taskState: { goal: "", status: "pending", checklist: [], decisions: [], openQuestions: [], filesTouched: [], history: [] },
            usage: {},
            queuedTurns: [],
            pendingPermissions: [],
            settledTurns: [],
          },
        },
      }),
    });
    const session = await attaching;
    const seen: Array<{ text: string; sessionId: string; provider: string }> = [];
    session.on("message.delta", (event) => {
      seen.push({ text: event.text, sessionId: event.sessionId, provider: event.provider });
    });

    socket.emit("message", {
      data: JSON.stringify({
        t: "evts",
        sessionId: "s-1",
        provider: "claude",
        events: [
          { seq: 5, firstSeq: 2, event: { type: "message.delta", turnId: "t1", timestamp: 1234, text: "Hello world" } },
          { seq: 6, event: { type: "message.delta", turnId: "t1", timestamp: 1235, text: "!" } },
        ],
      }),
    });

    expect(seen).toEqual([
      { text: "Hello world", sessionId: "s-1", provider: "claude" },
      { text: "!", sessionId: "s-1", provider: "claude" },
    ]);
    expect(session.lastSeq).toBe(6);
    await client.close();
  });
});
