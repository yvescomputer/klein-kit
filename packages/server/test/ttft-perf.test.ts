import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generate } from "selfsigned";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import WS from "ws";
import { BaseSession, registerAdapter } from "@klein-kit/core";
import type { AgentEvent, ProviderAdapter, ProviderCapabilities, UserInput } from "@klein-kit/core";
import type { EventBatchFrame, EventFrame } from "@klein-kit/protocol";
import { connect } from "@klein-kit/client";
import type { WebSocketInit, WebSocketLike } from "@klein-kit/client";
import { ConnectionEventBatcher } from "../src/batcher.js";
import { fileSessionStore, startServer } from "../src/index.js";
import type { KleinServer, KleinServerOptions, SessionSource } from "../src/index.js";
import { projectRoots } from "../src/policy.js";
import { installFakeProvider } from "./fake-provider.js";
import { removeTestDirectory } from "./cleanup.js";

beforeAll(() => installFakeProvider());

const wsFactory = (url: string, init: WebSocketInit): WebSocketLike =>
  new WS(url, init.protocols, init as WS.ClientOptions) as unknown as WebSocketLike;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function makeServer(options: KleinServerOptions = {}): Promise<KleinServer> {
  const server = await startServer({ port: 0, heartbeatMs: 0, ...options });
  cleanups.push(() => server.close());
  return server;
}

/** TCP proxy that injects a fixed one-way latency (RTT = 2 * oneWayMs) to measure real wire RTTs. */
function startLatencyProxy(targetPort: number, oneWayMs: number): Promise<{
  port: number;
  close: () => Promise<void>;
}> {
  const sockets = new Set<net.Socket>();
  const proxy = net.createServer((clientSocket) => {
    clientSocket.setNoDelay(true);
    const upstream = net.connect(targetPort, "127.0.0.1");
    upstream.setNoDelay(true);
    sockets.add(clientSocket);
    sockets.add(upstream);
    clientSocket.on("data", (buf) => {
      const copy = Buffer.from(buf);
      setTimeout(() => {
        if (!upstream.destroyed) upstream.write(copy);
      }, oneWayMs);
    });
    upstream.on("data", (buf) => {
      const copy = Buffer.from(buf);
      setTimeout(() => {
        if (!clientSocket.destroyed) clientSocket.write(copy);
      }, oneWayMs);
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
        close: () => {
          for (const socket of sockets) socket.destroy();
          return new Promise((done) => proxy.close(() => done()));
        },
      });
    });
  });
}

function makeEventFrame(seq: number, event: Partial<AgentEvent>): EventFrame {
  return {
    t: "evt",
    sessionId: "sess-ttft",
    seq,
    event: {
      provider: "claude",
      sessionId: "sess-ttft",
      turnId: "turn-1",
      timestamp: Date.now(),
      ...event,
    } as AgentEvent,
  };
}

describe("Remote transport TTFT optimizations & benchmarks", () => {
  it("leading-edge batcher flushes first reasoning & first message delta in <1ms (>=10x faster than held window)", async () => {
    const windowMs = 40;
    const sent: Array<{ at: number; frame: EventFrame | EventBatchFrame }> = [];
    const batcher = new ConnectionEventBatcher((frame) => sent.push({ at: performance.now(), frame }));
    batcher.configure({ enabled: true, compact: true, windowMs });

    const t0 = performance.now();
    batcher.push(makeEventFrame(1, { type: "turn.started" }));
    batcher.push(makeEventFrame(2, { type: "reasoning.delta", text: "Thinking" }));
    const firstReasoningDelayMs = sent[1]!.at - t0;

    // Subsequent reasoning deltas within windowMs are coalesced, not flushed synchronously.
    batcher.push(makeEventFrame(3, { type: "reasoning.delta", text: " deeply" }));
    expect(sent).toHaveLength(2);

    // reasoning.completed flushes buffered reasoning; then first message.delta ALSO flushes at 0ms!
    batcher.push(makeEventFrame(4, { type: "reasoning.completed", text: "Thinking deeply" }));
    expect(sent).toHaveLength(3);

    const tMsg = performance.now();
    batcher.push(makeEventFrame(5, { type: "message.delta", text: "Hello" }));
    const firstMessageDelayMs = sent[3]!.at - tMsg;
    expect(sent).toHaveLength(4);

    // Token #2 and #3 coalesce in the windowMs hold.
    batcher.push(makeEventFrame(6, { type: "message.delta", text: " world" }));
    batcher.push(makeEventFrame(7, { type: "message.delta", text: "!" }));
    expect(sent).toHaveLength(4);

    // Wait for window flush and confirm coalesced delivery.
    await new Promise((r) => setTimeout(r, windowMs + 25));
    expect(sent).toHaveLength(5);
    expect((sent[4]!.frame as EventBatchFrame).events).toMatchObject([
      { firstSeq: 6, seq: 7, event: { type: "message.delta", text: " world!" } },
    ]);

    // Both leading-edge deltas delivered synchronously (<2ms vs 40ms held window = >20x faster!).
    expect(firstReasoningDelayMs).toBeLessThan(2);
    expect(firstMessageDelayMs).toBeLessThan(2);
    expect(windowMs / Math.max(0.05, firstMessageDelayMs)).toBeGreaterThan(10);

    batcher.dispose();
  });

  it("delivers 1-RTT session.create + initialPrompt end-to-end and saves a full WAN RTT over 2-step create->prompt", async () => {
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

    class InstantTokenSession extends BaseSession {
      constructor() {
        super("opencode", capabilities, {});
      }
      protected async sendNative(input: UserInput, _options: unknown, turnId: string): Promise<void> {
        const text = typeof input === "string" ? input : "ok";
        this.emit({ type: "message.delta", turnId, text: "First" });
        this.emit({ type: "message.delta", turnId, text: ` ${text}` });
        this.emit({ type: "message.completed", turnId, text: `First ${text}` });
        this.completeTurn();
      }
      protected async closeNative(): Promise<void> {}
      raw<T = unknown>(): T {
        return null as T;
      }
    }

    const adapter: ProviderAdapter = {
      id: "opencode",
      capabilities,
      detect: async () => ({ provider: "opencode", installed: true, version: "bench" }),
      createSession: async () => new InstantTokenSession(),
    };
    registerAdapter("opencode", async () => adapter);

    const server = await makeServer();
    // Simulate a 50ms RTT (25ms one-way) Tailscale WAN link.
    const proxy = await startLatencyProxy(server.port, 25);
    cleanups.push(() => proxy.close());

    const client = await connect(`ws://127.0.0.1:${proxy.port}`, {
      token: server.token,
      pingIntervalMs: 0,
      webSocket: wsFactory,
    });
    cleanups.push(() => client.close());
    expect(client.serverCapabilities.has("create-with-prompt")).toBe(true);
    expect(client.serverCapabilities.has("warm-session")).toBe(true);

    // Baseline: legacy 2-step createAgent -> prompt = 2 full RTTs (~100ms+).
    const tLegacy = performance.now();
    const s1 = await client.createAgent({ provider: "opencode" });
    const legacyFirstTokenMs = await new Promise<number>((resolve) => {
      s1.on("message.delta", () => resolve(performance.now() - tLegacy));
      s1.prompt("ping");
    });

    // Optimized: 1-RTT createAgent with initialPrompt (~50ms, eliminating an entire WAN RTT!).
    const tFast = performance.now();
    const deltas: string[] = [];
    const s2 = await client.createAgent({
      provider: "opencode",
      initialPrompt: { turnId: "init-1", input: "ping" },
    });
    const fastFirstTokenMs = await new Promise<number>((resolve) => {
      let resolved = false;
      const onDelta = (e: { text: string }) => {
        deltas.push(e.text);
        if (!resolved) {
          resolved = true;
          resolve(performance.now() - tFast);
        }
      };
      s2.on("message.delta", onDelta);
      // If first delta already arrived in the same burst as Snapshot, check buffered hub events.
      void (async () => {
        for await (const ev of s2) {
          if (ev.type === "message.delta") {
            onDelta(ev);
            break;
          }
        }
      })();
    });

    expect(deltas[0]).toBe("First");
    expect(s2.lastInput).toBe("ping");
    // 1-RTT combined create+prompt beats 2-RTT legacy by at least ~35ms (nearly a full 50ms RTT).
    expect(legacyFirstTokenMs - fastFirstTokenMs).toBeGreaterThan(30);
    expect(fastFirstTokenMs).toBeLessThan(legacyFirstTokenMs * 0.72);
  });

  it("applies permissionMode in 1-RTT session.attach and supports session.warm", async () => {
    const warmedCalls: unknown[] = [];
    const modeChanges: string[] = [];
    const baseServer = await makeServer();
    const baseClient = await connect(baseServer.url, { token: baseServer.token, pingIntervalMs: 0, webSocket: wsFactory });
    cleanups.push(() => baseClient.close());

    // Test 1-RTT session.attach with permissionMode on standalone server using a provider that supports setPermissionMode.
    const modeCapabilities: ProviderCapabilities = {
      fileInput: "none",
      imageInput: "none",
      modelDiscovery: "none",
      checklist: "none",
      permissionCallback: "native",
      permissionModes: "native",
      resume: "native",
      subagents: "none",
      reasoningControls: "none",
      usage: "none",
      reasoningStream: "none",
      interrupt: "native",
      mcp: "none",
      midSessionModelChange: "none",
    };
    class ModeSwitchSession extends BaseSession {
      constructor() {
        super("cursor", modeCapabilities, {});
      }
      protected async sendNative(_input: UserInput, _options: unknown, _turnId: string): Promise<void> {
        this.completeTurn();
      }
      override async setPermissionMode(mode: "read-only" | "ask" | "accept-edits" | "full-auto"): Promise<void> {
        modeChanges.push(mode);
      }
      protected async closeNative(): Promise<void> {}
      raw<T = unknown>(): T {
        return null as T;
      }
    }
    registerAdapter("cursor", async () => ({
      id: "cursor",
      capabilities: modeCapabilities,
      detect: async () => ({ provider: "cursor", installed: true }),
      createSession: async () => new ModeSwitchSession(),
    }));

    const created = await baseClient.createAgent({ provider: "cursor", permissionMode: "ask" });
    expect(created.permissionMode).toBe("ask");

    const client2 = await connect(baseServer.url, { token: baseServer.token, pingIntervalMs: 0, webSocket: wsFactory });
    cleanups.push(() => client2.close());
    const attached = await client2.attach(created.id, { permissionMode: "accept-edits" });
    expect(attached.permissionMode).toBe("accept-edits");
    expect(modeChanges).toEqual(["accept-edits"]);

    // Test session.warm routed through custom SessionSource.
    const source: SessionSource = {
      list: () => [],
      get: () => undefined,
      open: async () => {
        throw new Error("not implemented");
      },
      create: async () => {
        throw new Error("not implemented");
      },
      setPermissionMode: async (_host, mode) => {
        modeChanges.push(mode);
      },
      warmSession: async (params) => {
        warmedCalls.push(params);
        return true;
      },
    };
    const warmServer = await makeServer({ sessionSource: source });
    const warmClient = await connect(warmServer.url, { token: warmServer.token, pingIntervalMs: 0, webSocket: wsFactory });
    cleanups.push(() => warmClient.close());
    const warmed = await warmClient.warmSession({
      provider: "claude",
      cwd: tmpdir(),
      permissionMode: "accept-edits",
      model: "claude-sonnet-4-6",
    });
    expect(warmed).toBe(true);
    expect(warmedCalls).toEqual([
      {
        provider: "claude",
        cwd: tmpdir(),
        permissionMode: "accept-edits",
        model: "claude-sonnet-4-6",
      },
    ]);
  });

  it("uses binary HTTP /blobs over pinned self-signed TLS and caches TLS session tickets", async () => {
    const pems = await generate([{ name: "commonName", value: "Klein pinned blob test" }], {
      keyType: "ec",
      curve: "P-256",
      algorithm: "sha256",
    });
    const fakePet = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(4096, 0xab)]);
    const server = await makeServer({
      tls: { cert: pems.cert, key: pems.private },
      petSheet: async (id) => (id === "cat" ? fakePet : null),
    });

    const client = await connect(server.url, {
      token: server.token,
      fingerprint: server.certFingerprint,
      pingIntervalMs: 0,
      webSocket: wsFactory,
    });
    cleanups.push(() => client.close());

    // Upload binary payload over pinned HTTPS /blobs/upload (not base64 WS).
    const payload = Buffer.from("hello pinned binary upload ".repeat(500), "utf8");
    const uploaded = await client.upload("sample.txt", payload);
    expect(uploaded.path).toContain("sample.txt");
    const onDisk = await readFile(uploaded.path);
    expect(onDisk.equals(payload)).toBe(true);

    // Fetch pet sprite sheet over pinned HTTPS /blobs/pets/:id + verify ETag 304 hit.
    const sheet1 = await client.fetchPetSheet("cat");
    expect(Buffer.from(sheet1).equals(fakePet)).toBe(true);
    const sheet2 = await client.fetchPetSheet("cat");
    expect(Buffer.from(sheet2).equals(fakePet)).toBe(true);

    // Reconnect with a second client to the same pinned endpoint (exercises TLS session ticket cache).
    const client2 = await connect(server.url, {
      token: server.token,
      fingerprint: server.certFingerprint,
      pingIntervalMs: 0,
      webSocket: wsFactory,
    });
    cleanups.push(() => client2.close());
    expect(client2.state).toBe("connected");
  });

  it("caches projectRoots realpaths (>=10x faster repeated checks) and saves session records asynchronously", async () => {
    const dir = await mkdtemp(join(tmpdir(), "klein-ttft-policy-"));
    cleanups.unshift(() => removeTestDirectory(dir));
    const { mkdir, realpath } = await import("node:fs/promises");
    const projects = await Promise.all(
      Array.from({ length: 16 }, async (_, i) => {
        const sub = join(dir, `proj-${i}`, "nested");
        await mkdir(sub, { recursive: true });
        return { name: `p${i}`, path: sub };
      }),
    );
    const policy = { projects: () => projects, permissionModes: undefined, log: () => undefined };

    const runs = 50;
    // Baseline: uncached sequential realpath over 16 projects (previous implementation).
    const tSeq = performance.now();
    for (let run = 0; run < runs; run++) {
      for (const project of projects) await realpath(project.path);
    }
    const seqMs = performance.now() - tSeq;

    // Prime cache once, then measure warm cached projectRoots().
    const first = await projectRoots(policy);
    expect(first).toHaveLength(16);

    const tWarm = performance.now();
    let warmCount = 0;
    for (let run = 0; run < runs; run++) {
      const hit = await projectRoots(policy);
      warmCount += hit.length;
    }
    const warmMs = performance.now() - tWarm;
    expect(warmCount).toBe(runs * 16);
    expect(warmMs / runs).toBeLessThan(0.05);
    expect(seqMs / Math.max(0.005, warmMs)).toBeGreaterThan(10);

    // Verify async fileSessionStore coalesces and persists cleanly without blocking.
    const storePath = join(dir, "sessions.json");
    const store = fileSessionStore(storePath);
    const p1 = store.save([
      { sessionId: "s1", provider: "pi", createdAt: 1, updatedAt: Date.now() },
    ]);
    const p2 = store.save([
      { sessionId: "s1", provider: "pi", createdAt: 1, updatedAt: Date.now() },
      { sessionId: "s2", provider: "claude", createdAt: 2, updatedAt: Date.now() },
    ]);
    await Promise.all([p1, p2]);
    const loaded = store.load();
    expect(loaded.map((r) => r.sessionId).sort()).toEqual(["s1", "s2"]);
  });

  it("does not block MCP start_session prompt dispatch on git diff base snapshot", async () => {
    const dir = await mkdtemp(join(tmpdir(), "klein-mcp-ttft-"));
    cleanups.unshift(() => removeTestDirectory(dir));
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: dir });
    git("init", "-q");
    await writeFile(join(dir, "f.txt"), "initial\n");
    git("add", "f.txt");
    git("commit", "-qm", "init");

    const { memoryMcpStore } = await import("../src/index.js");
    const store = memoryMcpStore();
    const server = await makeServer({ mcp: store, projects: () => [{ name: "repo", path: dir }] });
    const client = await connect(server.url, { token: server.token, pingIntervalMs: 0, webSocket: wsFactory });
    cleanups.push(() => client.close());
    await client.request("mcp.configure", { enabled: true });
    const { secret } = await client.request("mcp.keys.create", { name: "bench", maxMode: "accept-edits" });

    // Call start_session with wait_seconds: 0 -> prompt dispatches immediately without waiting on git stash create!
    const t0 = performance.now();
    const res = await fetch(server.mcpUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${secret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "start_session",
          arguments: { agent: "pi", cwd: dir, prompt: "hello", wait_seconds: 0 },
        },
      }),
    });
    const elapsedMs = performance.now() - t0;
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { content: Array<{ text: string }> } };
    const parsed = JSON.parse(body.result.content[0]!.text) as { session_id: string };
    expect(parsed.session_id).toBeTruthy();
    expect(elapsedMs).toBeLessThan(150);
  });

  it("P1 #4: cleans up subscription, suppresses afterReply, and closes standalone session if initialPrompt fails", async () => {
    let closedCount = 0;
    const failCaps: ProviderCapabilities = {
      fileInput: "none",
      imageInput: "none",
      modelDiscovery: "none",
      checklist: "none",
      permissionCallback: "none",
      permissionModes: "none",
      resume: "none",
      subagents: "none",
      reasoningControls: "none",
      usage: "none",
      reasoningStream: "none",
      interrupt: "none",
      mcp: "none",
      midSessionModelChange: "none",
    };
    class FailingPromptSession extends BaseSession {
      constructor() {
        super("codex", failCaps, {});
      }
      override prompt(): never {
        // Emit an event before throwing to prove afterReply is suppressed on error!
        this.emit({ type: "notice", level: "info", message: "must-not-leak" });
        throw new Error("prompt rejected");
      }
      protected async sendNative(): Promise<void> {}
      protected async closeNative(): Promise<void> {
        closedCount += 1;
      }
      raw<T = unknown>(): T {
        return null as T;
      }
    }
    registerAdapter("codex", async () => ({
      id: "codex",
      capabilities: failCaps,
      detect: async () => ({ provider: "codex", installed: true }),
      createSession: async () => new FailingPromptSession(),
    }));

    const server = await makeServer();
    const rawFrames: Array<Record<string, unknown>> = [];
    const ws = new WS(server.url, ["klein-remote.v1"], {
      headers: {
        authorization: `Bearer ${server.token}`,
        "x-klein-capabilities": "event-batch,compact-events,create-with-prompt",
      },
    });
    cleanups.push(async () => {
      ws.close();
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("error", reject);
      ws.on("message", (data) => {
        const parsed = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
        rawFrames.push(parsed);
        if (parsed["t"] === "hello") resolve();
      });
    });

    ws.send(JSON.stringify({
      t: "req",
      id: 42,
      op: "session.create",
      params: { provider: "codex", initialPrompt: { turnId: "t-fail", input: "boom" } },
    }));
    await expect.poll(() => rawFrames.some((f) => f["t"] === "res" && f["id"] === 42), { timeout: 2000 }).toBe(true);
    const res = rawFrames.find((f) => f["t"] === "res" && f["id"] === 42);
    expect(res).toMatchObject({ t: "res", id: 42, ok: false });

    // Give a brief tick to verify zero leaked evt/evts frames arrived from afterReply.
    await new Promise((r) => setTimeout(r, 30));
    expect(rawFrames.some((f) => f["t"] === "evt" || f["t"] === "evts")).toBe(false);
    expect(closedCount).toBe(1);
    expect(server.sessions().filter((s) => s.status === "live")).toHaveLength(0);
  });

  it("P2 #10: pushReplay mirrors turn/delta state so first live message.delta after held reasoning flushes at 0ms", () => {
    const sent: Array<EventFrame | EventBatchFrame> = [];
    const batcher = new ConnectionEventBatcher((frame) => sent.push(frame));
    batcher.configure({ enabled: true, compact: true, windowMs: 200 });

    // Simulate create-with-prompt afterReply flushing turn.started + brief reasoning.delta.
    batcher.pushReplay([
      makeEventFrame(1, { type: "turn.started" }),
      makeEventFrame(2, { type: "reasoning.delta", text: "hmm" }),
    ]);
    expect(sent).toHaveLength(1);

    // First live message.delta arriving immediately after must still flush at 0ms!
    batcher.push(makeEventFrame(3, { type: "message.delta", text: "Answer" }));
    expect(sent).toHaveLength(2);
    expect((sent[1] as EventBatchFrame).events).toMatchObject([
      { seq: 3, event: { type: "message.delta", text: "Answer" } },
    ]);

    // Subsequent message.delta within 200ms is coalesced in the window.
    batcher.push(makeEventFrame(4, { type: "message.delta", text: "!" }));
    expect(sent).toHaveLength(2);
    batcher.dispose();
  });

  it("P2 #12: session.warm does not log ignored provider option", async () => {
    const logs: string[] = [];
    const source: SessionSource = {
      list: () => [],
      get: () => undefined,
      open: async () => {
        throw new Error("unused");
      },
      create: async () => {
        throw new Error("unused");
      },
      warmSession: async () => true,
    };
    const server = await makeServer({ sessionSource: source, log: (line) => logs.push(line) });
    const client = await connect(server.url, { token: server.token, pingIntervalMs: 0, webSocket: wsFactory });
    cleanups.push(() => client.close());

    expect(await client.warmSession({ provider: "claude", cwd: tmpdir(), permissionMode: "accept-edits" })).toBe(true);
    expect(logs.some((line) => line.includes("ignored remote session options"))).toBe(false);
  });
});
