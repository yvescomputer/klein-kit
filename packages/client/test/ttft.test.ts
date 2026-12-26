import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION } from "@klein-kit/protocol";
import { connect } from "../src/index.js";
import type { WebSocketLike } from "../src/index.js";

class ScriptedSocket implements WebSocketLike {
  readyState = 1;
  sent: Array<{ id: number; op: string; params: Record<string, unknown> }> = [];
  #listeners = new Map<string, Array<(event: never) => void>>();

  send(data: string): void {
    this.sent.push(JSON.parse(data) as { id: number; op: string; params: Record<string, unknown> });
  }
  close(): void {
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
  hello(capabilities: string[] = []): void {
    this.emit("message", {
      data: JSON.stringify({
        t: "hello",
        protocol: PROTOCOL_VERSION,
        version: "0.2.0",
        capabilities,
        activeCapabilities: capabilities,
      }),
    });
  }
  reply(id: number, result: unknown): void {
    this.emit("message", { data: JSON.stringify({ t: "res", id, ok: true, result }) });
  }
}

function makeSnapshot(sessionId: string, permissionMode: "ask" | "accept-edits" = "ask") {
  return {
    sessionId,
    provider: "pi",
    permissionMode,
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

describe("KleinClient TTFT protocol extensions & backwards compatibility", () => {
  it("sends initialPrompt inside session.create in 1 RTT when server advertises create-with-prompt", async () => {
    const socket = new ScriptedSocket();
    const pending = connect("ws://127.0.0.1:1", {
      pingIntervalMs: 0,
      webSocket: () => socket,
    });
    socket.hello(["event-batch", "compact-events", "delta-attach", "http-blobs", "push-sync", "create-with-prompt", "warm-session"]);
    const client = await pending;

    const creating = client.createAgent({
      provider: "pi",
      cwd: "/tmp",
      initialPrompt: { turnId: "t-1", input: "hello world" },
    });
    expect(socket.sent).toHaveLength(1);
    expect(socket.sent[0]).toMatchObject({
      op: "session.create",
      params: { provider: "pi", initialPrompt: { turnId: "t-1", input: "hello world" } },
    });
    socket.reply(socket.sent[0]!.id, makeSnapshot("s-1"));
    const session = await creating;
    expect(session.lastInput).toBe("hello world");
    // No second prompt RPC was sent!
    expect(socket.sent).toHaveLength(1);
    await client.close();
  });

  it("falls back cleanly to create -> prompt on legacy servers without create-with-prompt", async () => {
    const socket = new ScriptedSocket();
    const pending = connect("ws://127.0.0.1:1", {
      pingIntervalMs: 0,
      webSocket: () => socket,
    });
    socket.hello([]); // Legacy server with no capabilities
    const client = await pending;

    const creating = client.createAgent({
      provider: "pi",
      cwd: "/tmp",
      initialPrompt: { turnId: "t-legacy", input: "hello legacy" },
    });
    expect(socket.sent).toHaveLength(1);
    expect(socket.sent[0]!.params.initialPrompt).toBeUndefined();
    socket.reply(socket.sent[0]!.id, makeSnapshot("s-legacy"));
    const session = await creating;
    expect(session.lastInput).toBe("hello legacy");
    expect(socket.sent).toHaveLength(2);
    expect(socket.sent[1]).toMatchObject({
      op: "prompt",
      params: { sessionId: "s-legacy", turnId: "t-legacy", input: "hello legacy" },
    });
    await client.close();
  });

  it("pipelines parked prompts immediately behind session.attach on reconnect (0 extra RTT)", async () => {
    const sockets: ScriptedSocket[] = [];
    const pending = connect("ws://127.0.0.1:1", {
      pingIntervalMs: 0,
      webSocket: () => {
        const s = new ScriptedSocket();
        sockets.push(s);
        return s;
      },
    });
    sockets[0]!.hello(["event-batch", "compact-events", "delta-attach", "http-blobs", "push-sync", "create-with-prompt", "warm-session"]);
    const client = await pending;

    const creating = client.createAgent({ provider: "pi" });
    sockets[0]!.reply(sockets[0]!.sent[0]!.id, makeSnapshot("s-pipe"));
    const session = await creating;

    // Drop socket and queue a prompt while offline.
    sockets[0]!.emit("close", { code: 1006, reason: "" });
    const turn = session.prompt("after drop");
    void Promise.resolve(turn).catch(() => undefined);
    // Wait for 0ms immediate reconnect timer to open socket #2.
    await new Promise((r) => setTimeout(r, 15));
    expect(sockets).toHaveLength(2);

    sockets[1]!.hello(["event-batch", "compact-events", "delta-attach", "http-blobs", "push-sync", "create-with-prompt", "warm-session"]);
    // Both session.attach AND prompt are sent synchronously in the same burst (before attach replies!).
    const ops = sockets[1]!.sent.map((frame) => frame.op);
    expect(ops).toEqual(["session.attach", "prompt"]);
    expect(sockets[1]!.sent[1]!.params).toMatchObject({
      sessionId: "s-pipe",
      turnId: turn.turnId,
      input: "after drop",
    });
    await client.close();
  });

  it("returns false for warmSession on legacy servers and sends session.warm on modern servers", async () => {
    const legacySocket = new ScriptedSocket();
    const p1 = connect("ws://127.0.0.1:1", { pingIntervalMs: 0, webSocket: () => legacySocket });
    legacySocket.hello([]);
    const legacyClient = await p1;
    expect(await legacyClient.warmSession({ provider: "claude", cwd: "/tmp" })).toBe(false);
    expect(legacySocket.sent).toHaveLength(0);
    await legacyClient.close();

    const modernSocket = new ScriptedSocket();
    const p2 = connect("ws://127.0.0.1:1", { pingIntervalMs: 0, webSocket: () => modernSocket });
    modernSocket.hello(["event-batch", "compact-events", "delta-attach", "http-blobs", "push-sync", "create-with-prompt", "warm-session"]);
    const modernClient = await p2;
    const warming = modernClient.warmSession({ provider: "claude", cwd: "/tmp", permissionMode: "accept-edits" });
    expect(modernSocket.sent[0]).toMatchObject({
      op: "session.warm",
      params: { provider: "claude", cwd: "/tmp", permissionMode: "accept-edits" },
    });
    modernSocket.reply(modernSocket.sent[0]!.id, { warmed: true });
    expect(await warming).toBe(true);
    await modernClient.close();
  });
});
