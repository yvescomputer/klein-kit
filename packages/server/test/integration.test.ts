import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { CapabilityUnsupportedError, SessionClosedError } from "@klein-kit/core";
import type { AgentEvent } from "@klein-kit/core";
import { KleinClient, RemoteError, connect } from "@klein-kit/client";
import type { WebSocketLike } from "@klein-kit/client";
import { workflow } from "@klein-kit/orchestrate";
import { startServer } from "../src/index.js";
import type { KleinServer, KleinServerOptions } from "../src/index.js";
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

async function makeClient(
  server: KleinServer,
  options: Parameters<typeof connect>[1] = {},
): Promise<KleinClient> {
  const client = await connect(`ws://127.0.0.1:${server.port}`, {
    token: server.token,
    pingIntervalMs: 0,
    ...options,
  });
  cleanups.push(() => client.close());
  return client;
}

function eventPromise(
  session: { on: (type: never, fn: (event: never) => void) => () => void },
  type: AgentEvent["type"],
): Promise<AgentEvent> {
  return new Promise((resolve) => {
    const off = session.on(type as never, ((event: AgentEvent) => {
      off();
      resolve(event);
    }) as never);
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForStatus(
  client: KleinClient,
  workflowId: string,
  statuses: string[],
): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const listed = await client.listWorkflows();
    const status = listed.find((w) => w.workflowId === workflowId)?.status;
    if (status !== undefined && statuses.includes(status)) return;
    await sleep(20);
  }
  throw new Error(`workflow ${workflowId} never reached ${statuses.join("/")}`);
}

describe("klein-remote/1 integration", () => {
  it("detects providers over the wire", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    const statuses = await client.detect(["pi"]);
    expect(statuses).toEqual([{ provider: "pi", installed: true, version: "fake" }]);
  });

  it("streams a turn end to end with matching turnIds", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    const session = await client.createAgent({ provider: "pi" });

    const turn = session.prompt("hi there");
    const events: AgentEvent[] = [];
    for await (const event of turn) events.push(event);
    const result = await turn;

    expect(result.text).toBe("echo: hi there");
    expect(result.turnId).toBe(turn.turnId);
    expect(events.some((e) => e.type === "message.delta")).toBe(true);
    expect(events.every((e) => e.turnId === turn.turnId)).toBe(true);
    // Read model folded from the same stream.
    expect(session.taskState.checklist).toHaveLength(1);
    expect(session.usage.outputTokens).toBe("echo: hi there".length);
    expect(session.nativeSessionId).toMatch(/^fake-native-/);
  });

  it("queues a second prompt and runs both in order", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    const session = await client.createAgent({ provider: "pi" });

    const first = session.prompt("slow:120");
    const queued = eventPromise(session, "turn.queued");
    const second = session.prompt("second");
    await queued;
    expect(session.queuedTurns.map((q) => q.turnId)).toEqual([second.turnId]);

    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.text).toBe("slept");
    expect(r2.text).toBe("echo: second");
    expect(session.queuedTurns).toHaveLength(0);
  });

  it("routes permission requests through a client-side handler", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    const seen: string[] = [];
    const session = await client.createAgent({
      provider: "pi",
      onPermissionRequest: (request) => {
        seen.push(request.title);
        return { behavior: "allow" };
      },
    });
    const result = await session.prompt("ask: rm -rf /tmp/x");
    expect(result.text).toBe("permission allow");
    expect(seen).toEqual(["rm -rf /tmp/x"]);
  });

  it("supports manual permission responses via respond()", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    const session = await client.createAgent({ provider: "pi", permissionMode: "ask" });

    const requested = eventPromise(session, "permission.requested");
    const turn = session.prompt("ask: deploy");
    const event = (await requested) as Extract<AgentEvent, { type: "permission.requested" }>;
    expect(session.pendingPermissions).toHaveLength(1);
    await session.respond(event.request.id, { behavior: "deny" });
    const result = await turn;
    expect(result.text).toBe("permission deny");
    expect(session.pendingPermissions).toHaveLength(0);
  });

  it("interrupts a running turn", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    const session = await client.createAgent({ provider: "pi" });

    const started = eventPromise(session, "turn.started");
    const turn = session.prompt("slow:5000");
    await started;
    await turn.interrupt();
    const result = await turn;
    expect(result.stopReason).toBe("interrupted");
  });

  it("fans events out to a second attached client", async () => {
    const server = await makeServer();
    const clientA = await makeClient(server);
    const clientB = await makeClient(server);
    const sessionA = await clientA.createAgent({ provider: "pi" });

    const listed = await clientB.listSessions();
    expect(listed.map((s) => s.sessionId)).toContain(sessionA.id);

    const sessionB = await clientB.attach(sessionA.id);
    const completed = eventPromise(sessionB, "message.completed");
    await sessionA.prompt("hello");
    const event = (await completed) as Extract<AgentEvent, { type: "message.completed" }>;
    expect(event.text).toBe("echo: hello");
    await sleep(20);
    expect(sessionB.taskState.checklist).toHaveLength(1);
  });

  it("closing from one client ends the session for all", async () => {
    const server = await makeServer();
    const clientA = await makeClient(server);
    const clientB = await makeClient(server);
    const sessionA = await clientA.createAgent({ provider: "pi" });
    const sessionB = await clientB.attach(sessionA.id);

    const ended = eventPromise(sessionB, "session.ended");
    await sessionA.close();
    await ended;
    expect(() => sessionB.prompt("nope")).toThrow(SessionClosedError);
    expect(server.sessions()[0]?.status).toBe("ended");
  });

  it("rebuilds core error classes across the wire", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    const session = await client.createAgent({ provider: "pi" });
    await expect(session.setModel("bigger")).rejects.toBeInstanceOf(CapabilityUnsupportedError);
    const failed = session.prompt("fail: boom");
    await expect(failed).rejects.toThrow("boom");
  });

  it("discovers models through the remote session contract", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    const session = await client.createAgent({ provider: "pi" });
    await expect(session.listModels()).resolves.toEqual([
      { id: "fake-1", displayName: "Fake One", isDefault: true },
    ]);
  });

  it("rejects a bad token with a blocked client", async () => {
    const server = await makeServer();
    await expect(
      connect(`ws://127.0.0.1:${server.port}`, { token: "wrong", pingIntervalMs: 0 }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("dedupes prompts by turnId", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    const session = await client.createAgent({ provider: "pi" });

    const params = { sessionId: session.id, turnId: "turn-dup-1", input: "hi" };
    const first = await client.request("prompt", params);
    const second = await client.request("prompt", params);
    expect(first).toEqual({ turnId: "turn-dup-1" });
    expect(second).toEqual({ turnId: "turn-dup-1", deduped: true });
  });

  it("reconnects and settles a turn that ran during the outage", async () => {
    const server = await makeServer();
    const sockets: WebSocketLike[] = [];
    const factory = (url: string): WebSocketLike => {
      const WS = (globalThis as { WebSocket: new (u: string) => WebSocketLike }).WebSocket;
      const socket = new WS(url);
      sockets.push(socket);
      return socket;
    };
    const client = await makeClient(server, { webSocket: factory });
    const states: string[] = [];
    client.onStateChange((state) => states.push(state));

    const session = await client.createAgent({ provider: "pi" });
    const started = eventPromise(session, "turn.started");
    const turn = session.prompt("slow:400");
    await started;

    sockets.at(-1)?.close(); // Simulate a dropped connection mid-turn.
    const result = await turn; // Settles via replay or live events after reattach.
    expect(result.text).toBe("slept");
    expect(states).toContain("reconnecting");
    expect(states.at(-1)).toBe("connected");
  });

  it("falls back to a snapshot when the replay window is exceeded", async () => {
    const server = await makeServer({ maxBufferedEvents: 1 });
    const sockets: WebSocketLike[] = [];
    const factory = (url: string): WebSocketLike => {
      const WS = (globalThis as { WebSocket: new (u: string) => WebSocketLike }).WebSocket;
      const socket = new WS(url);
      sockets.push(socket);
      return socket;
    };
    const client = await makeClient(server, { webSocket: factory });
    const session = await client.createAgent({ provider: "pi" });

    const notices: string[] = [];
    session.on("notice", (event) => notices.push(event.message));

    const started = eventPromise(session, "turn.started");
    const turn = session.prompt("slow:30");
    await started;
    sockets.at(-1)?.close(); // Turn finishes while we're gone; buffer holds 1 event.

    const result = await turn; // Settled from snapshot.settledTurns on reattach.
    expect(result.text).toBe("slept");
    expect(notices.some((m) => m.includes("replay window"))).toBe(true);
  });

  it("expires ended sessions after the retention window", async () => {
    const server = await makeServer({ retainClosedMs: 40 });
    const client = await makeClient(server);
    const session = await client.createAgent({ provider: "pi" });
    const sessionId = session.id;
    await session.close();
    await sleep(120);
    expect(server.sessions()).toHaveLength(0);
    await expect(client.attach(sessionId)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("runs a workflow remotely and streams its events", async () => {
    const server = await makeServer();
    const client = await makeClient(server);

    const def = workflow("remote-demo", "echo something")
      .step("a", "custom", { prompt: "say hi", agent: { provider: "pi" } })
      .build();
    const run = client.runWorkflow(def);

    const types: string[] = [];
    run.on((event) => types.push(event.type));
    const result = await run;

    expect(result.status).toBe("completed");
    expect(result.results["a"]?.output).toContain("echo:");
    expect(types).toContain("step.started");
    expect(types).toContain("step.completed");
    expect(types).toContain("agent"); // tagged per-step agent events
    expect(types.at(-1)).toBe("workflow.settled");
    expect(run.status).toBe("completed");
  });

  it("lets a second client attach to a running workflow", async () => {
    const server = await makeServer();
    const clientA = await makeClient(server);
    const clientB = await makeClient(server);

    const def = workflow("shared", "slow work")
      .step("a", "custom", { prompt: "slow:250", agent: { provider: "pi" } })
      .build();
    const run = clientA.runWorkflow(def);
    await sleep(30); // let the run request land

    const listed = await clientB.listWorkflows();
    expect(listed.map((w) => w.workflowId)).toContain(run.workflowId);

    const mirrored = clientB.attachWorkflow(run.workflowId);
    const [a, b] = await Promise.all([run, mirrored]);
    expect(a.status).toBe("completed");
    expect(b.status).toBe("completed");
  });

  it("cancels a running workflow", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    const def = workflow("doomed", "never finishes")
      .step("a", "custom", { prompt: "slow:60000", agent: { provider: "pi" } })
      .build();
    const run = client.runWorkflow(def);
    await new Promise((resolve) => setTimeout(resolve, 50)); // let the step start
    await run.cancel();
    await run.then(
      () => undefined,
      () => undefined, // aborted runs may settle either way; status is authoritative
    );
    await waitForStatus(client, run.workflowId, ["canceled"]);
  });

  it("rejects an invalid workflow definition up front", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    const bad = workflow("bad", "x")
      .step("a", "custom", { prompt: "p", agent: { provider: "pi" } })
      .build();
    bad.steps[0]!.dependsOn = ["ghost"]; // corrupt after build; server must catch it
    await expect(client.runWorkflow(bad)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("resolves a workflow result across a reconnect", async () => {
    const server = await makeServer();
    const sockets: WebSocketLike[] = [];
    const factory = (url: string): WebSocketLike => {
      const WS = (globalThis as { WebSocket: new (u: string) => WebSocketLike }).WebSocket;
      const socket = new WS(url);
      sockets.push(socket);
      return socket;
    };
    const client = await makeClient(server, { webSocket: factory });
    const def = workflow("survivor", "keeps going")
      .step("a", "custom", { prompt: "slow:400", agent: { provider: "pi" } })
      .build();
    const run = client.runWorkflow(def);
    await new Promise((resolve) => setTimeout(resolve, 30));
    sockets.at(-1)?.close(); // Drop mid-run; the workflow keeps executing.
    const result = await run;
    expect(result.status).toBe("completed");
  });

  it("keeps hosted sessions alive when a client merely disconnects", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    const session = await client.createAgent({ provider: "pi" });
    const sessionId = session.id;
    await client.close();

    expect(server.sessions()[0]?.status).toBe("live");
    const client2 = await makeClient(server);
    const reattached = await client2.attach(sessionId);
    const result = await reattached.prompt("still here");
    expect(result.text).toBe("echo: still here");
  });
});
