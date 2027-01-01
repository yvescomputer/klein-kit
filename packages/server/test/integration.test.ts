import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CapabilityUnsupportedError, SessionClosedError } from "@klein-kit/core";
import type { AgentEvent } from "@klein-kit/core";
import { KleinClient, RemoteError, connect } from "@klein-kit/client";
import type { WebSocketLike } from "@klein-kit/client";
import { workflow } from "@klein-kit/orchestrate";
import type { SettledTurn } from "@klein-kit/protocol";
import { SessionHost, startServer } from "../src/index.js";
import type { KleinServer, KleinServerOptions } from "../src/index.js";
import { FakeSession, installFakeProvider } from "./fake-provider.js";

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

  it("steers a queued prompt: an agent that can't take it mid-turn stops the turn and runs it next", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    const session = await client.createAgent({ provider: "pi" });

    const first = session.prompt("slow:5000");
    const queued = eventPromise(session, "turn.queued");
    const second = session.prompt("second");
    const third = session.prompt("third");
    await queued;
    const started: string[] = [];
    session.on("turn.started", (event) => started.push(event.turnId ?? ""));
    expect(await session.steer(third.turnId)).toBe(true);

    const [r1, r2, r3] = await Promise.all([first, second, third]);
    expect(r1.stopReason).toBe("interrupted");
    expect(r3.text).toBe("echo: third");
    expect(r2.text).toBe("echo: second");
    expect(started).toEqual([third.turnId, second.turnId]);
    expect(await session.steer(second.turnId)).toBe(false);
  });

  it("holds a queued prompt while it is edited, and tells other clients the new words", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    const session = await client.createAgent({ provider: "pi" });
    const watching = await makeClient(server);
    const other = await watching.attach(session.id);

    const first = session.prompt("slow:60");
    const second = session.prompt("second");
    const third = session.prompt("third");
    expect(await session.holdQueued(second.turnId, true)).toBe(true);
    await first;
    await sleep(30);
    expect(session.queuedTurns.map((turn) => turn.turnId)).toEqual([second.turnId, third.turnId]);

    const started = eventPromise(other, "turn.started");
    expect(await session.replaceQueued(second.turnId, "second, edited")).toBe(true);
    expect((await second).text).toBe("echo: second, edited");
    expect((await third).text).toBe("echo: third");
    expect((await started).turnId).toBe(second.turnId);
    expect((other as unknown as { inputFor(turnId: string): unknown }).inputFor(second.turnId)).toBe("second, edited");
    expect(await session.replaceQueued(second.turnId, "late")).toBe(false);
  });

  it("lets go of a held prompt when the client that held it leaves", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    const session = await client.createAgent({ provider: "pi" });
    const watching = await makeClient(server);
    const other = await watching.attach(session.id);
    const first = session.prompt("slow:40");
    const second = session.prompt("second");
    for (const turn of [first, second]) void Promise.resolve(turn).catch(() => undefined);
    await session.holdQueued(second.turnId, true);
    await eventPromise(other, "turn.completed");
    const started = eventPromise(other, "turn.started");
    await client.close();
    expect((await started).turnId).toBe(second.turnId);
  });

  it("leaves a prompt that may only join the turn queued where the agent can't take it mid-turn", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    const session = await client.createAgent({ provider: "pi" });
    expect(session.joinsTurns).toBe(true);

    const first = session.prompt("slow:300");
    const second = session.prompt("second");
    expect(await session.steer(second.turnId, { join: true })).toBe(false);
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.stopReason).toBe("completed");
    expect(r2.text).toBe("echo: second");
  });

  it("holds the queue on a client's Stop for every client, until the next message", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    const session = await client.createAgent({ provider: "pi" });

    const first = session.prompt("slow:5000");
    const queued = eventPromise(session, "turn.queued");
    const second = session.prompt("second");
    await queued;
    await session.interrupt({ holdQueue: true });
    expect((await first).stopReason).toBe("interrupted");
    expect(session.queuedTurns).toEqual([{ turnId: second.turnId, input: "second", held: true }]);
    expect(session.lastInput).toBe("slow:5000");

    const other = await (await makeClient(server)).attach(session.id);
    expect(other.queuedTurns).toEqual([{ turnId: second.turnId, input: "second", held: true }]);
    expect((await client.listSessions()).find((info) => info.sessionId === session.id)?.busy).toBe(false);

    const started: string[] = [];
    session.on("turn.started", (event) => started.push(event.turnId ?? ""));
    const report = session.prompt("report", { keepQueueHeld: true });
    expect((await report).text).toBe("echo: report");
    expect(session.queuedTurns).toHaveLength(1);
    const third = session.prompt("third");
    expect((await second).text).toBe("echo: second");
    expect(started).toEqual([report.turnId, third.turnId, second.turnId]);
    expect(session.lastInput).toBe("second");
  });

  it("starts the next queued prompt for a client that doesn't ask to hold them", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    const session = await client.createAgent({ provider: "pi" });

    const first = session.prompt("slow:5000");
    const queued = eventPromise(session, "turn.queued");
    const second = session.prompt("second");
    await queued;
    await session.interrupt();
    expect((await first).stopReason).toBe("interrupted");
    expect((await second).text).toBe("echo: second");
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

  it("drops an unanswered approval when its turn is interrupted", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    const session = await client.createAgent({ provider: "pi", permissionMode: "ask" });

    const requested = eventPromise(session, "permission.requested");
    const turn = session.prompt("ask: deploy");
    const { request } = (await requested) as Extract<AgentEvent, { type: "permission.requested" }>;
    await turn.interrupt();
    expect((await turn).stopReason).toBe("interrupted");
    const listed = (await client.listSessions()).find((s) => s.sessionId === session.id)!;
    expect(listed.pendingPermissions).toBe(0);
    await expect(session.respond(request.id, { behavior: "allow" })).rejects.toThrow();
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

  it("lists sessions with a title and live activity for thread lists", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    const session = await client.createAgent({ provider: "pi" });

    const fresh = (await client.listSessions()).find((s) => s.sessionId === session.id)!;
    expect(fresh.title).toBeUndefined();
    expect(fresh.busy).toBe(false);
    expect(fresh.pendingPermissions).toBe(0);

    const requested = eventPromise(session, "permission.requested");
    const turn = session.prompt("ask:   run the\n  migration  ");
    const { request } = (await requested) as Extract<AgentEvent, { type: "permission.requested" }>;
    const waiting = (await client.listSessions()).find((s) => s.sessionId === session.id)!;
    expect(waiting.title).toBe("ask: run the migration");
    expect(waiting.busy).toBe(true);
    expect(waiting.pendingPermissions).toBe(1);
    expect(waiting.updatedAt).toBeGreaterThanOrEqual(waiting.createdAt);

    await session.respond(request.id, { behavior: "allow", scope: "once" });
    await turn;
    await session.prompt(`second ${"x".repeat(200)}`);
    const settled = (await client.listSessions()).find((s) => s.sessionId === session.id)!;
    expect(settled.title).toBe("ask: run the migration"); // the first prompt names the thread
    expect(settled.busy).toBe(false);
    expect(settled.pendingPermissions).toBe(0);
  });

  it("titles a thread from attachment names when the prompt has no text", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    const session = await client.createAgent({ provider: "pi" });
    await session.prompt([{ type: "image", path: "/tmp/uploads/ab12-screenshot.png" }]);
    const listed = (await client.listSessions()).find((s) => s.sessionId === session.id)!;
    expect(listed.title).toBe("ab12-screenshot.png");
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
    let outageUntil = 0;
    const factory = (url: string): WebSocketLike => {
      const WS = (globalThis as { WebSocket: new (u: string) => WebSocketLike }).WebSocket;
      const socket = new WS(url);
      if (Date.now() < outageUntil) {
        // Simulate an outage lasting longer than the turn so the 1-event replay buffer overflows
        // even with 0ms first-reconnect retry.
        setTimeout(() => socket.close(), 0);
      }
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
    outageUntil = Date.now() + 80;
    sockets.at(-1)?.close(); // Turn finishes while we're gone; buffer holds 1 event.

    const result = await turn; // Settled from snapshot.settledTurns on reattach.
    expect(result.text).toBe("slept");
    expect(notices.some((m) => m.includes("replay window"))).toBe(true);
  });

  it("doesn't claim events were missed when the host started over and nothing ran meanwhile", async () => {
    const agents: FakeSession[] = [];
    let host: SessionHost | undefined;
    // Like the desktop app after a restart: same thread, its saved turns, and events numbered from the start.
    const start = (settledTurns: SettledTurn[]) => {
      const agent = new FakeSession({});
      agents.push(agent);
      host?.dispose();
      host = new SessionHost(agent, { maxBufferedEvents: 50, maxSettledTurns: 10, retainClosedMs: 0 },
        { id: "thread", settledTurns, initialSeq: 1 }, () => undefined);
    };
    start([]);
    const nowhere = () => Promise.reject(new Error("not here"));
    const server = await makeServer({
      sessionSource: { list: () => [], get: () => host, open: async () => host!, create: nowhere },
    });
    const sockets: WebSocketLike[] = [];
    const client = await makeClient(server, {
      webSocket: (url: string): WebSocketLike => {
        const WS = (globalThis as { WebSocket: new (u: string) => WebSocketLike }).WebSocket;
        const socket = new WS(url);
        sockets.push(socket);
        return socket;
      },
    });
    const session = await client.attach("thread");
    const notices: string[] = [];
    session.on("notice", (event) => notices.push(event.message));
    await session.prompt("one");
    await session.prompt("two");
    const before = session.lastSeq;

    const restart = async (settledTurns: SettledTurn[]) => {
      start(settledTurns);
      const count = sockets.length;
      sockets.at(-1)?.close();
      await vi.waitFor(() => expect(sockets.length).toBeGreaterThan(count));
      await vi.waitFor(() => expect(session.settledTurnIds).toHaveLength(settledTurns.length), { timeout: 5_000 });
    };
    const saved = host!.snapshot().settledTurns;
    expect(saved).toHaveLength(2);
    await restart(saved);
    expect(session.lastSeq).toBeLessThan(before);
    expect(notices).toEqual([]);

    // A turn someone else ran while this client was away is worth saying.
    const result = { turnId: "elsewhere", text: "done", stopReason: "completed" as const, filesChanged: [] };
    await restart([...saved, { turnId: "elsewhere", outcome: "completed", result }]);
    expect(notices).toEqual([expect.stringContaining("some events were missed")]);
    for (const agent of agents) await agent.close();
  });

  it("doesn't take a cursor from before a restart for one of its own", async () => {
    const limits = { maxBufferedEvents: 50, maxSettledTurns: 10, retainClosedMs: 0 };
    const make = () => {
      const agent = new FakeSession({});
      cleanups.push(() => agent.close());
      return new SessionHost(agent, limits, { id: "thread" }, () => undefined);
    };
    const before = make();
    before.session.prompt("one");
    await vi.waitFor(() => expect(before.snapshot().settledTurns).toHaveLength(1));
    const { seq, epoch } = before.snapshot();
    const after = make();
    after.session.prompt("two");
    after.session.prompt("three");
    await vi.waitFor(() => expect(after.lastSeq).toBeGreaterThan(seq));
    // The number alone fits, and would skip what came first.
    expect(after.attach(() => undefined, seq).replay).toBe("cursor");
    expect(after.attach(() => undefined, seq, { epoch: epoch! }).replay).toBe("snapshot");
    expect(after.attach(() => undefined, seq, { epoch: after.epoch }).replay).toBe("cursor");
  });

  it("knows the last turn when it attached with a cursor", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    const session = await client.createAgent({ provider: "pi" });
    const { turnId } = await session.prompt("one");
    const { snapshot, replay } = await client.request("session.attach", { sessionId: session.id, afterSeq: session.lastSeq, cursorOnly: true });
    expect(replay).toBe("cursor");
    expect(snapshot.settledTurns).toEqual([]);
    expect(snapshot.lastSettledTurnId).toBe(turnId);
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

  it("resumes a still-running session by attaching to it, not by starting a second agent", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    const session = await client.createAgent({ provider: "pi" });
    const native = session.nativeSessionId;
    expect(native).toBeDefined();

    const other = await makeClient(server);
    const resumed = await other.resumeSession({ provider: "pi", sessionId: native! });
    expect(resumed.id).toBe(session.id);
    expect(server.sessions()).toHaveLength(1);
  });

  it("ends a session closed while the connection was down once it is back", async () => {
    const server = await makeServer();
    const sockets: WebSocketLike[] = [];
    const factory = (url: string): WebSocketLike => {
      const WS = (globalThis as { WebSocket: new (u: string) => WebSocketLike }).WebSocket;
      const socket = new WS(url);
      sockets.push(socket);
      return socket;
    };
    const client = await makeClient(server, { webSocket: factory, maxBackoffMs: 200 });
    const session = await client.createAgent({ provider: "pi", permissionMode: "ask" });
    const asked = eventPromise(session, "permission.requested");
    void session.prompt("ask: wait for me").then(
      () => undefined,
      () => undefined,
    );
    await asked; // Busy: the idle reaper would never close this one.

    const dropped = new Promise<void>((resolve) => {
      const off = client.onStateChange((state) => {
        if (state !== "reconnecting") return;
        off();
        resolve();
      });
    });
    sockets.at(-1)?.close();
    await dropped;
    await session.close(); // Resolves offline; the close waits for the connection.

    for (let i = 0; i < 50 && server.sessions()[0]?.status === "live"; i++) await sleep(20);
    expect(server.sessions()[0]?.status).toBe("ended");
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

  it("replays what a session did after a saved cursor when a new client attaches", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    const session = await client.createAgent({ provider: "pi" });
    const sessionId = session.id;
    const cursor = session.lastSeq;
    await session.prompt("while you were away");
    await client.close();

    const client2 = await makeClient(server);
    const reattached = await client2.attach(sessionId, { afterSeq: cursor });
    expect(reattached.replay).toBe("cursor");
    const seen: AgentEvent[] = [];
    const completed = new Promise<void>((resolve) => {
      void (async () => {
        for await (const event of reattached) {
          seen.push(event);
          if (event.type === "turn.completed") resolve();
        }
      })();
    });
    await completed;
    const text = seen.find((event) => event.type === "message.completed");
    expect(text).toMatchObject({ text: "echo: while you were away" });

    const client3 = await makeClient(server);
    const fresh = await client3.attach(sessionId);
    expect(fresh.replay).toBeUndefined();
  });

  it("starts from the snapshot, and says so, when the cursor is past the server's replay window", async () => {
    const server = await makeServer({ maxBufferedEvents: 2 });
    const client = await makeClient(server);
    const session = await client.createAgent({ provider: "pi" });
    const sessionId = session.id;
    await session.prompt("one");
    await session.prompt("two");
    await client.close();

    const client2 = await makeClient(server);
    const reattached = await client2.attach(sessionId, { afterSeq: 1 });
    expect(reattached.replay).toBe("snapshot");
  });

  it("uploads files within the server's cap and grants hosted sessions access to the upload folder", async () => {
    const server = await makeServer({ maxUploadBytes: 64 });
    const client = await makeClient(server);
    expect(client.maxUploadBytes).toBe(64);
    await expect(client.upload("big.bin", new Uint8Array(65))).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining("exceeds"),
    });
    // Oversized upload was refused before sending, so the connection stays open.
    expect(client.state).toBe("connected");

    const { path } = await client.upload("shot.png", new TextEncoder().encode("png-bytes"));
    const session = await client.createAgent({ provider: "pi" });
    const result = await session.prompt([
      { type: "text", text: "describe" },
      { type: "image", path },
    ]);
    expect(result.text).toBe(`echo: describe ${path}`);
  });

  it("steers a queued prompt even when called right after prompt() before turn.queued returns", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    const session = await client.createAgent({ provider: "pi" });

    const first = session.prompt("slow:5000");
    await eventPromise(session, "turn.started");
    const second = session.prompt("second");
    const third = session.prompt("third");
    // Steer immediately without waiting for turn.queued to round-trip from the server.
    expect(await session.steer(third.turnId)).toBe(true);

    const [r1, r2, r3] = await Promise.all([first, second, third]);
    expect(r1.stopReason).toBe("interrupted");
    expect(r3.text).toBe("echo: third");
    expect(r2.text).toBe("echo: second");
  });

  it("exposes wire prompt inputs to another attached client", async () => {
    const server = await makeServer();
    const clientA = await makeClient(server);
    const clientB = await makeClient(server);
    const sessionA = await clientA.createAgent({ provider: "pi" });
    const sessionB = await clientB.attach(sessionA.id);

    const started = eventPromise(sessionB, "turn.started");
    const turn = sessionA.prompt("from client A");
    const event = await started;
    expect(sessionB.inputFor(event.turnId!)).toBe("from client A");
    await turn;
  });

  it("serves the host's appearance and pet sheets", async () => {
    const sheet = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const appearance = {
      themes: [{ id: "nord", name: "Nord", dark: { background: "#2e3440", foreground: "#eceff4", accent: "#88c0d0" } }],
      theme: "nord",
      mode: "dark" as const,
      pets: [{ id: "klein:miku", name: "Miku", description: "", version: 1 as const, updatedAt: 5 }],
      pet: "klein:miku",
    };
    const server = await makeServer({
      appearance: () => appearance,
      petSheet: async (id) => (id === "klein:miku" ? sheet : null),
    });
    const client = await makeClient(server);
    expect(await client.request("appearance.get", {})).toEqual(appearance);
    const { data } = await client.request("pets.sheet", { id: "klein:miku" });
    expect(new Uint8Array(Buffer.from(data, "base64"))).toEqual(sheet);
    await expect(client.request("pets.sheet", { id: "klein:gone" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("answers appearance.get with nothing when the host has no themes or pets", async () => {
    const server = await makeServer();
    const client = await makeClient(server);
    expect(await client.request("appearance.get", {})).toEqual({ themes: [], theme: "", mode: "system", pets: [], pet: "" });
    await expect(client.request("pets.sheet", { id: "x" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
