import { describe, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION } from "@klein-kit/protocol";
import type { AgentEvent, PermissionRequest, TurnResult } from "@klein-kit/core";
import type { OpName, OpParams, OpResult, Snapshot, WireCapability } from "@klein-kit/protocol";
import { connect, RemoteAgentSession } from "../src/index.js";
import type { SessionRpc, WebSocketLike } from "../src/index.js";

function makeSnapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    sessionId: "s-1",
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
    taskState: {
      goal: "",
      status: "pending",
      checklist: [],
      decisions: [],
      openQuestions: [],
      filesTouched: [],
      history: [],
    },
    usage: {},
    queuedTurns: [],
    pendingPermissions: [],
    settledTurns: [],
    ...overrides,
  };
}

class BurstSocket implements WebSocketLike {
  readyState = 0;
  terminated = false;
  sent: Array<{ id: number; op: string; params: Record<string, unknown> }> = [];
  #listeners = new Map<string, Array<(event: never) => void>>();

  send(data: string): void {
    this.sent.push(JSON.parse(data) as { id: number; op: string; params: Record<string, unknown> });
  }

  close(): void {
    this.readyState = 3;
  }

  terminate(): void {
    this.terminated = true;
    this.readyState = 3;
  }

  addEventListener(type: string, listener: (event: never) => void): void {
    const list = this.#listeners.get(type) ?? [];
    list.push(listener);
    this.#listeners.set(type, list);
  }

  emit(type: string, event: unknown): void {
    for (const listener of this.#listeners.get(type) ?? []) listener(event as never);
  }

  hello(capabilities: WireCapability[] = ["create-with-prompt", "delta-attach"]): void {
    this.readyState = 1;
    this.emit("message", {
      data: JSON.stringify({
        t: "hello",
        protocol: PROTOCOL_VERSION,
        version: "t",
        capabilities,
        activeCapabilities: capabilities,
      }),
    });
  }

  reply(id: number, result: unknown = {}): void {
    this.emit("message", { data: JSON.stringify({ t: "res", id, ok: true, result }) });
  }

  event(sessionId: string, seq: number, event: Partial<AgentEvent>): void {
    this.emit("message", {
      data: JSON.stringify({
        t: "evt",
        sessionId,
        seq,
        event: { provider: "pi", sessionId, timestamp: Date.now(), ...event },
      }),
    });
  }
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

describe("reconnect integrity and wake recovery", () => {
  it("re-parks a resent prompt if the connection drops a second time before ack", async () => {
    const sockets: BurstSocket[] = [];
    const pending = connect("ws://127.0.0.1:1", {
      pingIntervalMs: 0,
      maxBackoffMs: 5,
      webSocket: (_url, _init) => {
        const s = new BurstSocket();
        sockets.push(s);
        return s;
      },
    });
    sockets[0]!.hello();
    const client = await pending;

    const createP = client.createAgent({ provider: "pi" });
    const createReq = sockets[0]!.sent.find((f) => f.op === "session.create")!;
    sockets[0]!.reply(createReq.id, makeSnapshot({ seq: 1 }));
    const session = await createP;

    // Disconnect #1, then user submits a prompt while offline.
    sockets[0]!.emit("close", { code: 1006, reason: "" });
    const turn = session.prompt("survive two drops");
    let failed: unknown;
    turn.then(() => undefined, (err) => { failed = err; });

    // Reconnect #1: prompt is re-sent, then socket drops AGAIN before server replies!
    await expect.poll(() => sockets.length).toBeGreaterThanOrEqual(2);
    sockets[1]!.hello();
    await expect.poll(() => sockets[1]!.sent.some((f) => f.op === "prompt")).toBe(true);
    sockets[1]!.emit("close", { code: 1006, reason: "" });
    await tick(20);
    expect(failed).toBeUndefined();

    // Reconnect #2: prompt MUST still be re-sent and succeed!
    await expect.poll(() => sockets.length).toBeGreaterThanOrEqual(3);
    sockets[2]!.hello();
    await expect.poll(() => sockets[2]!.sent.some((f) => f.op === "prompt")).toBe(true);
    const attachReq = sockets[2]!.sent.find((f) => f.op === "session.attach")!;
    const promptReq = sockets[2]!.sent.find((f) => f.op === "prompt")!;
    sockets[2]!.reply(attachReq.id, { snapshot: makeSnapshot({ seq: 1 }), replay: "cursor" });
    sockets[2]!.reply(promptReq.id, { turnId: turn.turnId });
    const result: TurnResult = { turnId: turn.turnId, text: "survived", stopReason: "completed", filesChanged: [] };
    sockets[2]!.event("s-1", 2, { type: "turn.started", turnId: turn.turnId });
    sockets[2]!.event("s-1", 3, { type: "turn.completed", turnId: turn.turnId, result });

    await expect(turn).resolves.toMatchObject({ text: "survived" });
    await client.close();
  });

  it("does not fail a parked prompt with RESULT_LOST when reconnect falls back to snapshot replay", async () => {
    const sockets: BurstSocket[] = [];
    const pending = connect("ws://127.0.0.1:1", {
      pingIntervalMs: 0,
      maxBackoffMs: 5,
      webSocket: (_url, _init) => {
        const s = new BurstSocket();
        sockets.push(s);
        return s;
      },
    });
    sockets[0]!.hello();
    const client = await pending;

    const createP = client.createAgent({ provider: "pi" });
    sockets[0]!.reply(sockets[0]!.sent.find((f) => f.op === "session.create")!.id, makeSnapshot({ seq: 5 }));
    const session = await createP;

    sockets[0]!.emit("close", { code: 1006, reason: "" });
    const turn = session.prompt("run after long gap");
    let failed: unknown;
    turn.then(() => undefined, (err) => { failed = err; });

    await expect.poll(() => sockets.length).toBeGreaterThanOrEqual(2);
    sockets[1]!.hello();
    await expect.poll(() => sockets[1]!.sent.some((f) => f.op === "prompt")).toBe(true);
    const attachReq = sockets[1]!.sent.find((f) => f.op === "session.attach")!;
    const promptReq = sockets[1]!.sent.find((f) => f.op === "prompt")!;

    // Server returns snapshot replay (gap past ring buffer) taken BEFORE the pipelined prompt ran.
    sockets[1]!.reply(attachReq.id, { snapshot: makeSnapshot({ seq: 6000 }), replay: "snapshot" });
    sockets[1]!.reply(promptReq.id, { turnId: turn.turnId });
    await tick(10);
    expect(failed).toBeUndefined();

    const result: TurnResult = { turnId: turn.turnId, text: "ran fine", stopReason: "completed", filesChanged: [] };
    sockets[1]!.event("s-1", 6001, { type: "turn.started", turnId: turn.turnId });
    sockets[1]!.event("s-1", 6002, { type: "turn.completed", turnId: turn.turnId, result });
    await expect(turn).resolves.toMatchObject({ text: "ran fine" });
    await client.close();
  });

  it("applies snapshot replay synchronously before events in the same TCP burst (revived session with lower seq)", async () => {
    const sockets: BurstSocket[] = [];
    const pending = connect("ws://127.0.0.1:1", {
      pingIntervalMs: 0,
      maxBackoffMs: 5,
      webSocket: (_url, _init) => {
        const s = new BurstSocket();
        sockets.push(s);
        return s;
      },
    });
    sockets[0]!.hello();
    const client = await pending;

    const createP = client.createAgent({ provider: "pi" });
    sockets[0]!.reply(sockets[0]!.sent.find((f) => f.op === "session.create")!.id, makeSnapshot({ seq: 50 }));
    const session = await createP;
    const seen: string[] = [];
    session.on("message.delta", (e) => seen.push(e.text));

    sockets[0]!.emit("close", { code: 1006, reason: "" });
    const turn = session.prompt("revive me");
    await expect.poll(() => sockets.length).toBeGreaterThanOrEqual(2);
    sockets[1]!.hello();
    await expect.poll(() => sockets[1]!.sent.some((f) => f.op === "prompt")).toBe(true);
    const attachReq = sockets[1]!.sent.find((f) => f.op === "session.attach")!;
    const promptReq = sockets[1]!.sent.find((f) => f.op === "prompt")!;

    // Revived session restarts at seq=0; attach reply and live events arrive synchronously in one burst.
    const result: TurnResult = { turnId: turn.turnId, text: "hello", stopReason: "completed", filesChanged: [] };
    sockets[1]!.reply(attachReq.id, { snapshot: makeSnapshot({ seq: 0 }), replay: "snapshot" });
    sockets[1]!.reply(promptReq.id, { turnId: turn.turnId });
    sockets[1]!.event("s-1", 1, { type: "turn.started", turnId: turn.turnId });
    sockets[1]!.event("s-1", 2, { type: "message.delta", turnId: turn.turnId, text: "hello" });
    sockets[1]!.event("s-1", 3, { type: "turn.completed", turnId: turn.turnId, result });

    await expect(turn).resolves.toMatchObject({ text: "hello" });
    expect(seen).toEqual(["hello"]);
    expect(session.lastSeq).toBe(3);
    await client.close();
  });

  it("emits permission.resolved for approvals that disappeared during a snapshot-replay reconnect", () => {
    const req: PermissionRequest = { id: "perm-1", kind: "bash", title: "Run command" };
    const rpc: SessionRpc = {
      request: async <O extends OpName>() => ({}) as OpResult<O>,
      requestPrompt: async (p: OpParams<"prompt">) => ({ turnId: p.turnId }),
      requestClose: async () => undefined,
      dropParked: () => 0,
      forget: () => undefined,
    };
    const session = new RemoteAgentSession(rpc, makeSnapshot({ seq: 1, pendingPermissions: [req] }));
    const resolved: Array<{ requestId: string; behavior: string }> = [];
    session.on("permission.resolved", (e) => resolved.push({ requestId: e.requestId, behavior: e.behavior }));

    // Server moved past replay window and perm-1 is no longer pending.
    session.applySnapshot(makeSnapshot({ seq: 6000, pendingPermissions: [] }), true);
    expect(session.pendingPermissions).toEqual([]);
    expect(resolved).toEqual([{ requestId: "perm-1", behavior: "canceled" }]);
  });

  it("sends session.attach before requests waiting on reconnect", async () => {
    const sockets: BurstSocket[] = [];
    const pending = connect("ws://127.0.0.1:1", {
      pingIntervalMs: 0,
      maxBackoffMs: 5,
      webSocket: (_url, _init) => {
        const s = new BurstSocket();
        sockets.push(s);
        return s;
      },
    });
    sockets[0]!.hello();
    const client = await pending;

    const createP = client.createAgent({ provider: "pi" });
    sockets[0]!.reply(sockets[0]!.sent.find((f) => f.op === "session.create")!.id, makeSnapshot({ seq: 1 }));
    await createP;

    sockets[0]!.emit("close", { code: 1006, reason: "" });
    const waiting = client.request("holdQueued", { sessionId: "s-1", turnId: "t-1", held: true });

    await expect.poll(() => sockets.length).toBeGreaterThanOrEqual(2);
    sockets[1]!.hello();

    const ops = sockets[1]!.sent.map((f) => f.op);
    const attachIndex = ops.indexOf("session.attach");
    const holdIndex = ops.indexOf("holdQueued");
    expect(attachIndex).toBeGreaterThanOrEqual(0);
    expect(holdIndex).toBeGreaterThan(attachIndex);

    sockets[1]!.reply(sockets[1]!.sent[attachIndex]!.id, { snapshot: makeSnapshot({ seq: 1 }), replay: "cursor" });
    sockets[1]!.reply(sockets[1]!.sent[holdIndex]!.id, { queued: true });
    await expect(waiting).resolves.toEqual({ queued: true });
    await client.close();
  });

  it("keeps a healthy slow dial alive when checkNow() runs every 100 ms during a 400 ms dial", async () => {
    const sockets: BurstSocket[] = [];
    const pending = connect("ws://127.0.0.1:1", {
      pingIntervalMs: 0,
      helloTimeoutMs: 6_000,
      maxBackoffMs: 10_000,
      webSocket: (_url, _init) => {
        const s = new BurstSocket();
        sockets.push(s);
        return s;
      },
    });
    sockets[0]!.hello();
    const client = await pending;

    sockets[0]!.emit("close", { code: 1006, reason: "" });
    await expect.poll(() => sockets.length).toBe(2);
    expect(client.state).toBe("reconnecting");

    // Repeated focus/checkNow bursts every 100 ms while a 400 ms dial is still connecting.
    for (let i = 0; i < 4; i++) {
      await tick(100);
      client.checkNow();
      expect(sockets[1]!.terminated).toBe(false);
      expect(sockets.length).toBe(2);
    }

    // First reconnect dial completes cleanly without ever being canceled.
    sockets[1]!.hello();
    expect(client.state).toBe("connected");
    expect(sockets.length).toBe(2);
    await client.close();
  });

  it("aborts a stuck in-flight reconnect dial once it has hung past 1.5 s when checkNow() runs after wake", async () => {
    const sockets: BurstSocket[] = [];
    const pending = connect("ws://127.0.0.1:1", {
      pingIntervalMs: 0,
      helloTimeoutMs: 6_000,
      maxBackoffMs: 10_000,
      webSocket: (_url, _init) => {
        const s = new BurstSocket();
        sockets.push(s);
        return s;
      },
    });
    sockets[0]!.hello();
    const client = await pending;

    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    try {
      // Drop the link: client immediately opens sockets[1], which hangs (never says hello).
      sockets[0]!.emit("close", { code: 1006, reason: "" });
      await expect.poll(() => sockets.length).toBe(2);
      expect(client.state).toBe("reconnecting");

      // Early checkNow (< 1.5 s) leaves the dial alone.
      nowSpy.mockReturnValue(baseNow + 1_000);
      client.checkNow();
      expect(sockets[1]!.terminated).toBe(false);
      expect(sockets.length).toBe(2);

      // After sleep (>= 1.5 s), checkNow() aborts stuck sockets[1] and dials sockets[2] immediately.
      nowSpy.mockReturnValue(baseNow + 1_500);
      client.checkNow();
      expect(sockets[1]!.terminated).toBe(true);
      expect(sockets.length).toBe(3);
      sockets[2]!.hello();
      expect(client.state).toBe("connected");
    } finally {
      nowSpy.mockRestore();
      await client.close();
    }
  });
});
