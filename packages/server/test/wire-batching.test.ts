import net from "node:net";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import WS from "ws";
import { BaseSession, registerAdapter } from "@klein-kit/core";
import type { AgentEvent, ProviderAdapter, ProviderCapabilities } from "@klein-kit/core";
import type { EventBatchFrame, EventFrame, HelloFrame, ServerFrame } from "@klein-kit/protocol";
import { connect } from "@klein-kit/client";
import type { KleinServer, KleinServerOptions } from "../src/index.js";
import { startServer } from "../src/index.js";
import { ConnectionEventBatcher, coalesceSessionFrames, stripWireRaw } from "../src/batcher.js";
import { installFakeProvider } from "./fake-provider.js";

beforeAll(() => installFakeProvider());

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function makeServer(options: KleinServerOptions = {}): Promise<KleinServer> {
  const server = await startServer({ port: 0, heartbeatMs: 0, ...options });
  cleanups.push(() => server.close());
  return server;
}

function makeEventFrame(seq: number, event: Partial<AgentEvent>, input?: string): EventFrame {
  return {
    t: "evt",
    sessionId: "sess-1",
    seq,
    event: {
      provider: "claude",
      sessionId: "sess-1",
      turnId: "turn-1",
      timestamp: 1_700_000_000_000 + seq,
      ...event,
    } as AgentEvent,
    ...(input !== undefined ? { input } : {}),
  };
}

function startTcpProxy(targetPort: number): Promise<{
  port: number;
  reset: () => void;
  stats: () => { c2s: number; s2c: number; total: number };
  close: () => Promise<void>;
}> {
  let c2s = 0;
  let s2c = 0;
  const sockets = new Set<net.Socket>();
  const proxy = net.createServer((clientSocket) => {
    clientSocket.setNoDelay(true);
    const upstream = net.connect(targetPort, "127.0.0.1");
    upstream.setNoDelay(true);
    sockets.add(clientSocket);
    sockets.add(upstream);
    clientSocket.on("data", (buf) => {
      c2s += buf.byteLength;
      upstream.write(buf);
    });
    upstream.on("data", (buf) => {
      s2c += buf.byteLength;
      clientSocket.write(buf);
    });
    const cleanup = () => {
      clientSocket.destroy();
      upstream.destroy();
      sockets.delete(clientSocket);
      sockets.delete(upstream);
    };
    clientSocket.on("error", cleanup);
    upstream.on("error", cleanup);
    clientSocket.on("close", cleanup);
    upstream.on("close", cleanup);
  });
  return new Promise((resolve) => {
    proxy.listen(0, "127.0.0.1", () => {
      const address = proxy.address() as net.AddressInfo;
      resolve({
        port: address.port,
        reset: () => {
          c2s = 0;
          s2c = 0;
        },
        stats: () => ({ c2s, s2c, total: c2s + s2c }),
        close: () => {
          for (const socket of sockets) socket.destroy();
          return new Promise((done) => proxy.close(() => done()));
        },
      });
    });
  });
}

describe("wire batcher & coalescing", () => {
  it.each(["live", "replay"])("preserves provider boundaries across a round trip in compact %s batches", (mode) => {
    const sent: Array<EventFrame | EventBatchFrame> = [];
    const batcher = new ConnectionEventBatcher((frame) => sent.push(frame));
    batcher.configure({ enabled: true, compact: true, windowMs: 200 });
    const frames = [
      makeEventFrame(1, { type: "message.delta", text: "old" }),
      makeEventFrame(2, { type: "message.delta", text: "new", provider: "codex" }),
      makeEventFrame(3, { type: "message.delta", text: " reply", provider: "codex" }),
      makeEventFrame(4, { type: "message.delta", text: "back" }),
    ];
    if (mode === "replay") batcher.pushReplay(frames);
    else {
      for (const frame of frames) batcher.push(frame);
      batcher.flushSession("sess-1");
    }
    expect(sent).toMatchObject([
      { provider: "claude", events: [{ seq: 1, event: { text: "old" } }] },
      { provider: "codex", events: [{ firstSeq: 2, seq: 3, event: { text: "new reply" } }] },
      { provider: "claude", events: [{ seq: 4, event: { text: "back" } }] },
    ]);
    batcher.dispose();
  });

  it("strips event.raw with zero copy when already absent", () => {
    const clean = makeEventFrame(1, { type: "message.delta", text: "hi" }).event;
    expect(stripWireRaw(clean)).toBe(clean);

    const dirty = makeEventFrame(2, {
      type: "message.delta",
      text: "hi",
      raw: { huge: "payload".repeat(100) },
    }).event;
    const stripped = stripWireRaw(dirty);
    expect(stripped).not.toBe(dirty);
    expect("raw" in stripped).toBe(false);
    expect(stripped).toMatchObject({ type: "message.delta", text: "hi" });
  });

  it("coalesces consecutive deltas, tool outputs, usage, diffs, and checklists with exact firstSeq..seq", () => {
    const frames: EventFrame[] = [
      makeEventFrame(1, { type: "turn.started" }, "prompt text"),
      makeEventFrame(2, { type: "reasoning.delta", text: "Think " }),
      makeEventFrame(3, { type: "reasoning.delta", text: "hard." }),
      makeEventFrame(4, { type: "tool.output", toolId: "t1", chunk: "line1\n" }),
      makeEventFrame(5, { type: "tool.output", toolId: "t1", chunk: "line2\n" }),
      makeEventFrame(6, { type: "tool.output", toolId: "t2", chunk: "other\n" }),
      makeEventFrame(7, { type: "usage.updated", usage: { inputTokens: 100 } }),
      makeEventFrame(8, { type: "usage.updated", usage: { outputTokens: 42 } }),
      makeEventFrame(9, { type: "turn.diff", diff: "diff-v1" }),
      makeEventFrame(10, { type: "turn.diff", diff: "diff-v2" }),
      makeEventFrame(11, { type: "checklist.updated", source: "todo", items: [{ text: "a", status: "pending" }] }),
      makeEventFrame(12, { type: "checklist.updated", source: "todo", items: [{ text: "a", status: "completed" }] }),
      makeEventFrame(13, { type: "message.delta", text: "Hello " }),
      makeEventFrame(14, { type: "message.delta", text: "world" }),
      makeEventFrame(15, { type: "message.delta", text: "!", subagentId: "sub-1" }),
      makeEventFrame(16, { type: "message.delta", text: "?", subagentId: "sub-1" }),
    ];

    const compact = coalesceSessionFrames(frames, true);
    expect(compact).toHaveLength(9);

    // Unmerged item omits firstSeq and keeps input
    expect(compact[0]).toMatchObject({ seq: 1, input: "prompt text" });
    expect(compact[0]!.firstSeq).toBeUndefined();
    expect("sessionId" in compact[0]!.event).toBe(false);
    expect("provider" in compact[0]!.event).toBe(false);

    // Merged reasoning.delta: [2..3]
    expect(compact[1]).toMatchObject({ seq: 3, firstSeq: 2, event: { type: "reasoning.delta", text: "Think hard." } });
    // Merged tool.output for t1: [4..5], separate t2: 6
    expect(compact[2]).toMatchObject({ seq: 5, firstSeq: 4, event: { type: "tool.output", toolId: "t1", chunk: "line1\nline2\n" } });
    expect(compact[3]).toMatchObject({ seq: 6, event: { type: "tool.output", toolId: "t2", chunk: "other\n" } });
    expect(compact[3]!.firstSeq).toBeUndefined();
    // Merged usage.updated: [7..8]
    expect(compact[4]).toMatchObject({ seq: 8, firstSeq: 7, event: { type: "usage.updated", usage: { inputTokens: 100, outputTokens: 42 } } });
    // Latest turn.diff wins: [9..10]
    expect(compact[5]).toMatchObject({ seq: 10, firstSeq: 9, event: { type: "turn.diff", diff: "diff-v2" } });
    // Latest checklist wins: [11..12]
    expect(compact[6]).toMatchObject({ seq: 12, firstSeq: 11, event: { type: "checklist.updated", items: [{ text: "a", status: "completed" }] } });
    // Separate subagentId boundary preserved: [13..14] and [15..16]
    expect(compact[7]).toMatchObject({ seq: 14, firstSeq: 13, event: { type: "message.delta", text: "Hello world" } });
    expect(compact[8]).toMatchObject({ seq: 16, firstSeq: 15, event: { type: "message.delta", text: "!?", subagentId: "sub-1" } });

    // Non-compact preserves sessionId & provider on each item
    const full = coalesceSessionFrames(frames.slice(0, 3), false);
    expect(full[1]!.event).toMatchObject({ sessionId: "sess-1", provider: "claude", text: "Think hard." });
  });

  it("flushes first delta immediately (0ms TTFT) and flushes buffered deltas on urgent events", () => {
    const sent: Array<EventFrame | EventBatchFrame> = [];
    const batcher = new ConnectionEventBatcher((frame) => sent.push(frame));
    batcher.configure({ enabled: true, compact: true, windowMs: 200 });

    // First delta of a turn flushes immediately at 0ms (leading-edge TTFT optimization).
    batcher.push(makeEventFrame(1, { type: "message.delta", text: "first " }));
    expect(sent).toHaveLength(1);
    expect((sent[0] as EventBatchFrame).events).toMatchObject([{ seq: 1, event: { type: "message.delta", text: "first " } }]);

    // Back-to-back deltas within windowMs are coalesced and held in the 200ms window.
    batcher.push(makeEventFrame(2, { type: "message.delta", text: "part1 " }));
    batcher.push(makeEventFrame(3, { type: "message.delta", text: "part2" }));
    expect(sent).toHaveLength(1);

    // Urgent event flushes immediately together with buffered deltas.
    batcher.push(makeEventFrame(4, { type: "turn.completed", result: { turnId: "turn-1", text: "first part1 part2", stopReason: "end_turn" } }));
    expect(sent).toHaveLength(2);
    const batch = sent[1] as EventBatchFrame;
    expect(batch.t).toBe("evts");
    expect(batch.events).toHaveLength(2);
    expect(batch.events[0]).toMatchObject({ seq: 3, firstSeq: 2, event: { type: "message.delta", text: "part1 part2" } });
    expect(batch.events[1]).toMatchObject({ seq: 4, event: { type: "turn.completed" } });

    batcher.dispose();
  });
});

describe("wire compression, capability negotiation, and backwards compatibility", () => {
  it("accepts the bare permessage-deflate offer sent by Apple URLSession", async () => {
    const server = await makeServer();
    const ws = new WS(server.url, {
      headers: { authorization: `Bearer ${server.token}` },
      perMessageDeflate: { clientMaxWindowBits: false },
    });
    try {
      const hello = await new Promise<HelloFrame>((resolve, reject) => {
        ws.once("message", (data) => resolve(JSON.parse(data.toString()) as HelloFrame));
        ws.once("error", reject);
      });
      expect(ws.extensions).toContain("permessage-deflate");
      expect(hello.t).toBe("hello");
    } finally {
      ws.close();
    }
  });

  it("negotiates RFC 7692 permessage-deflate by default and honors compression: false", async () => {
    const compressed = await makeServer();
    const ws1 = new WS(compressed.url, ["klein-remote.v1"], {
      headers: { authorization: `Bearer ${compressed.token}` },
      perMessageDeflate: true,
    });
    await new Promise<void>((resolve, reject) => {
      ws1.once("open", () => resolve());
      ws1.once("error", reject);
    });
    expect(ws1.extensions).toContain("permessage-deflate");
    ws1.close();

    const plain = await makeServer({ compression: false });
    const ws2 = new WS(plain.url, ["klein-remote.v1"], {
      headers: { authorization: `Bearer ${plain.token}` },
      perMessageDeflate: true,
    });
    await new Promise<void>((resolve, reject) => {
      ws2.once("open", () => resolve());
      ws2.once("error", reject);
    });
    expect(ws2.extensions).not.toContain("permessage-deflate");
    ws2.close();
  });

  it("keeps full backwards compatibility for legacy clients that never call client.hello", async () => {
    const server = await makeServer();
    const ws = new WS(server.url, ["klein-remote.v1"], {
      headers: { authorization: `Bearer ${server.token}` },
    });
    const received: ServerFrame[] = [];
    const nextFrame = (match: (f: ServerFrame) => boolean): Promise<ServerFrame> =>
      new Promise((resolve) => {
        const existing = received.find(match);
        if (existing) {
          resolve(existing);
          return;
        }
        const onMsg = (raw: WS.RawData) => {
          const parsed = JSON.parse(raw.toString("utf8")) as ServerFrame;
          if (match(parsed)) {
            ws.off("message", onMsg);
            resolve(parsed);
          }
        };
        ws.on("message", onMsg);
      });
    ws.on("message", (raw) => received.push(JSON.parse(raw.toString("utf8")) as ServerFrame));

    const hello = (await nextFrame((f) => f.t === "hello")) as HelloFrame;
    expect(hello.capabilities).toEqual(expect.arrayContaining(["event-batch", "compact-events"]));

    // Do NOT send client.hello — create a session and run a prompt like an older client.
    ws.send(JSON.stringify({ t: "req", id: 1, op: "session.create", params: { provider: "pi" } }));
    const created = (await nextFrame((f) => f.t === "res" && f.id === 1)) as { result: { sessionId: string } };
    ws.send(JSON.stringify({ t: "req", id: 2, op: "prompt", params: { sessionId: created.result.sessionId, turnId: "t-legacy", input: "hello" } }));
    await nextFrame((f) => f.t === "evt" && f.event.type === "turn.completed");

    // Legacy client receives only t: "evt" frames, never t: "evts".
    expect(received.some((f) => f.t === "evts")).toBe(false);
    expect(received.some((f) => f.t === "evt" && f.event.type === "message.delta")).toBe(true);
    ws.close();
  });

  it("achieves >= 15x real TCP wire byte reduction on 1,000 realistic unique streaming deltas", async () => {
    // Load real non-repeating TypeScript source text so compression gains are honest (not artificial repeated tokens)
    const sourceText = readFileSync(fileURLToPath(new URL("../src/server.ts", import.meta.url)), "utf8");
    const uniqueChunks: string[] = [];
    for (let i = 0; i < 1000; i++) {
      const start = (i * 12) % (sourceText.length - 12);
      uniqueChunks.push(sourceText.slice(start, start + 12));
    }

    const capabilities: ProviderCapabilities = {
      fileInput: "native",
      imageInput: "native",
      modelDiscovery: "none",
      checklist: "native",
      permissionCallback: "native",
      permissionModes: "native",
      resume: "native",
      subagents: "none",
      reasoningControls: "none",
      usage: "native",
      reasoningStream: "native",
      interrupt: "native",
      mcp: "none",
      midSessionModelChange: "none",
    };

    class StreamBenchSession extends BaseSession {
      constructor() {
        super("claude", capabilities, {});
      }
      protected async sendNative(input: string | readonly unknown[], _options: unknown, turnId: string): Promise<void> {
        const withRaw = typeof input === "string" && input.includes("with-raw");
        let full = "";
        for (let i = 0; i < uniqueChunks.length; i++) {
          const chunk = uniqueChunks[i]!;
          const kind = i < 200 ? "reasoning.delta" : i < 350 ? "tool.output" : "message.delta";
          const raw = withRaw
            ? {
                type: "stream_event",
                uuid: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
                session_id: this.id,
                parent_tool_use_id: null,
                event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: chunk } },
              }
            : undefined;
          if (kind === "reasoning.delta") {
            this.emit({ type: "reasoning.delta", turnId, text: chunk, ...(raw !== undefined ? { raw } : {}) });
          } else if (kind === "tool.output") {
            this.emit({ type: "tool.output", turnId, toolId: "bash-1", chunk, ...(raw !== undefined ? { raw } : {}) });
          } else {
            full += chunk;
            this.emit({ type: "message.delta", turnId, text: chunk, ...(raw !== undefined ? { raw } : {}) });
          }
          if (i % 50 === 49) await new Promise((r) => setTimeout(r, 1));
        }
        this.emit({ type: "message.completed", turnId, text: full });
        this.completeTurn();
      }
      protected async closeNative(): Promise<void> {}
      raw<T = unknown>(): T {
        return null as T;
      }
    }

    const benchAdapter: ProviderAdapter = {
      id: "claude",
      capabilities,
      detect: async () => ({ provider: "claude", installed: true, version: "bench" }),
      createSession: async () => new StreamBenchSession(),
    };
    registerAdapter("claude", async () => benchAdapter);

    // 1. Baseline: compression off + legacy client (batchWindowMs: false) — still has raw stripped by SessionHost,
    // so compute exact unoptimized legacy baseline for apples-to-apples comparison too.
    const plainServer = await makeServer({ compression: false });
    const plainProxy = await startTcpProxy(plainServer.port);
    cleanups.push(() => plainProxy.close());
    const plainClient = await connect(`ws://127.0.0.1:${plainProxy.port}`, {
      token: plainServer.token,
      pingIntervalMs: 0,
      compression: false,
      batchWindowMs: false,
      webSocket: (url, init) => new WS(url, init.protocols, init),
    });
    cleanups.push(() => plainClient.close());
    const plainSession = await plainClient.createAgent({ provider: "claude" });
    plainProxy.reset();
    let plainText = "";
    let plainEvents = 0;
    const plainTurn = plainSession.prompt("stream-with-raw");
    for await (const e of plainTurn) {
      plainEvents++;
      if (e.type === "message.delta") plainText += e.text;
    }
    const plainResult = await plainTurn;
    const plainStats = plainProxy.stats();

    // 2. Optimized: default server (permessage-deflate + event-batch + compact-events + raw stripping)
    const optServer = await makeServer();
    const optProxy = await startTcpProxy(optServer.port);
    cleanups.push(() => optProxy.close());
    const optClient = await connect(`ws://127.0.0.1:${optProxy.port}`, {
      token: optServer.token,
      pingIntervalMs: 0,
      webSocket: (url, init) => new WS(url, init.protocols, init),
    });
    cleanups.push(() => optClient.close());
    expect(optClient.serverCapabilities.has("event-batch")).toBe(true);
    expect(optClient.serverCapabilities.has("compact-events")).toBe(true);

    const optSession = await optClient.createAgent({ provider: "claude" });
    optProxy.reset();
    let optText = "";
    let optEvents = 0;
    const optTurn = optSession.prompt("stream-with-raw");
    for await (const e of optTurn) {
      optEvents++;
      if (e.type === "message.delta") optText += e.text;
    }
    const optResult = await optTurn;
    const optStats = optProxy.stats();

    // Exact functional equivalence!
    expect(optText).toBe(plainText);
    expect(optText).toBe(optResult.text);
    expect(optResult.text).toBe(plainResult.text);
    expect(optSession.lastSeq).toBe(plainSession.lastSeq);

    // Massive wire byte reduction (>= 15x even on completely unique source code text without counting raw!)
    const ratio = plainStats.total / optStats.total;
    expect(plainEvents).toBeGreaterThan(1000);
    expect(optEvents).toBeLessThan(100);
    expect(ratio).toBeGreaterThan(15);
  });
});
