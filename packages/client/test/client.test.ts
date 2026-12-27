import { describe, expect, it } from "vitest";
import {
  CapabilityUnsupportedError,
  NoTurnToRetryError,
  SessionClosedError,
  TurnFailedError,
} from "@klein-kit/core";
import type { AgentEvent, TurnResult } from "@klein-kit/core";
import type { OpName, OpParams, OpResult, Snapshot, WireCapability } from "@klein-kit/protocol";
import { RemoteAgentSession, RemoteError, reconstructError } from "../src/index.js";
import type { SessionRpc } from "../src/index.js";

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

class StubRpc implements SessionRpc {
  calls: Array<{ op: string; params: unknown }> = [];
  forgotten: string[] = [];

  async request<O extends OpName>(op: O, params: OpParams<O>): Promise<OpResult<O>> {
    this.calls.push({ op, params });
    return {} as OpResult<O>;
  }

  async requestPrompt(params: OpParams<"prompt">): Promise<OpResult<"prompt">> {
    this.calls.push({ op: "prompt", params });
    return { turnId: params.turnId };
  }

  async requestClose(sessionId: string): Promise<void> {
    this.calls.push({ op: "session.close", params: { sessionId } });
  }

  dropParked(): number {
    return 0;
  }

  forget(sessionId: string): void {
    this.forgotten.push(sessionId);
  }
}

function wire(session: RemoteAgentSession, seq: number, event: Partial<AgentEvent>): void {
  session.onWireEvent(seq, {
    provider: "pi",
    sessionId: session.id,
    timestamp: Date.now(),
    ...event,
  } as AgentEvent);
}

describe("reconstructError", () => {
  it("rebuilds core classes from wire errors", () => {
    expect(
      reconstructError({ code: "CAPABILITY_UNSUPPORTED", message: "x", provider: "pi", capability: "mcp" }),
    ).toBeInstanceOf(CapabilityUnsupportedError);
    expect(
      reconstructError({ code: "SESSION_CLOSED", message: "x", provider: "pi" }),
    ).toBeInstanceOf(SessionClosedError);
    expect(
      reconstructError({ code: "NO_TURN_TO_RETRY", message: "x", provider: "pi" }),
    ).toBeInstanceOf(NoTurnToRetryError);
    const remote = reconstructError({ code: "NOT_FOUND", message: "nope" });
    expect(remote).toBeInstanceOf(RemoteError);
    expect((remote as RemoteError).code).toBe("NOT_FOUND");
  });
});

describe("RemoteAgentSession", () => {
  it("switches the live mirror in place before listeners see the new provider", async () => {
    const rpc = new StubRpc();
    const initial = makeSnapshot({
      nativeSessionId: "pi-native", model: "pi-model", permissionMode: "ask",
      usage: { contextWindow: 200_000 },
    });
    const session = new RemoteAgentSession(rpc, initial);
    const turn = session.prompt("original", { model: "pi-model" });
    wire(session, 1, { type: "turn.failed", turnId: turn.turnId, error: { message: "stopped" } });
    await expect(turn).rejects.toThrow("stopped");
    const capabilities = { ...initial.capabilities, fileInput: "native" as const };
    const observed: string[] = [];
    session.on("notice", () => observed.push(session.provider));
    wire(session, 2, {
      type: "notice", provider: "codex", level: "info", message: "Context handoff",
      handoff: { from: "pi", to: "codex", capabilities, model: "gpt", permissionMode: "read-only" },
    });
    expect(observed).toEqual(["codex"]);
    expect(session.id).toBe("s-1");
    expect(session.capabilities).toEqual(capabilities);
    expect(session.model).toBe("gpt");
    expect(session.permissionMode).toBe("read-only");
    expect(session.nativeSessionId).toBeUndefined();
    expect(session.usage).toEqual({});
    expect(session.taskState.status).toBe("pending");
    expect(() => session.retry()).toThrow(NoTurnToRetryError);

    wire(session, 3, { type: "session.started", provider: "codex", nativeSessionId: "new", model: "actual" });
    expect(session.nativeSessionId).toBe("new");
    expect(session.model).toBe("actual");
    expect(session.permissionMode).toBe("read-only");
    wire(session, 4, { type: "mode.changed", provider: "codex", mode: "ask" });
    wire(session, 5, { type: "model.changed", provider: "codex", model: "changed" });
    expect(session.permissionMode).toBe("ask");
    expect(session.model).toBe("changed");
    const next = session.prompt("follow-up");
    expect(rpc.calls.map((call) => call.params)).toMatchObject([
      { expectedProvider: "pi" }, { expectedProvider: "codex" },
    ]);
    wire(session, 6, {
      type: "turn.completed", provider: "codex", turnId: next.turnId,
      result: { turnId: next.turnId, text: "done", stopReason: "completed", filesChanged: [] },
    });
    await expect(next).resolves.toMatchObject({ text: "done" });
  });

  it("announces a handoff lost during reconnect once, retaining the new snapshot's state", () => {
    const session = new RemoteAgentSession(new StubRpc(), makeSnapshot());
    const notices: AgentEvent[] = [];
    session.on("notice", (event) => { if (event.handoff) notices.push(event); });
    const snapshot = makeSnapshot({
      seq: 17, provider: "claude", model: "sonnet", permissionMode: "read-only",
      nativeSessionId: "claude-native", usage: { contextUsed: 150 },
    });
    session.applySnapshot(snapshot, true);
    session.applySnapshot({ ...snapshot, seq: 18 }, true);
    expect(notices).toMatchObject([{
      provider: "claude", key: "klein-context-handoff:pi:claude",
      handoff: { from: "pi", to: "claude", model: "sonnet", permissionMode: "read-only", capabilities: snapshot.capabilities },
    }]);
    expect(session.lastSeq).toBe(18);
    expect(session.provider).toBe("claude");
    expect(session.nativeSessionId).toBe("claude-native");
    expect(session.usage).toEqual({ contextUsed: 150 });
  });

  it("keeps the latest agent while replaying an older handoff on initial attach", () => {
    const snapshot = makeSnapshot({
      seq: 3, provider: "codex", model: "gpt", nativeSessionId: "new", usage: { contextUsed: 50 },
    });
    const session = new RemoteAgentSession(new StubRpc(), snapshot, undefined, { replay: "cursor", afterSeq: 0 });
    wire(session, 1, {
      type: "notice", level: "info", message: "Old switch",
      handoff: { from: "claude", to: "pi", capabilities: snapshot.capabilities },
    });
    wire(session, 2, { type: "session.started", nativeSessionId: "old", model: "old" });
    wire(session, 3, { type: "usage.updated", usage: { contextUsed: 100 } });
    expect(session.provider).toBe("codex");
    expect(session.nativeSessionId).toBe("new");
    expect(session.model).toBe("gpt");
    expect(session.usage).toEqual({ contextUsed: 50 });
  });

  it("folds wire events into the read model and dedupes by seq", () => {
    const session = new RemoteAgentSession(new StubRpc(), makeSnapshot());
    const deltas: string[] = [];
    session.on("message.delta", (event) => deltas.push(event.text));

    wire(session, 1, { type: "message.delta", text: "a" } as Partial<AgentEvent>);
    wire(session, 1, { type: "message.delta", text: "a" } as Partial<AgentEvent>); // duplicate seq
    wire(session, 2, {
      type: "checklist.updated",
      items: [{ text: "step", status: "in_progress" }],
      source: "todo",
    } as Partial<AgentEvent>);

    expect(deltas).toEqual(["a"]);
    expect(session.taskState.checklist).toHaveLength(1);
    expect(session.lastSeq).toBe(2);
  });

  it("keeps what it knows of usage when an update carries only part of it", () => {
    const session = new RemoteAgentSession(new StubRpc(), makeSnapshot({
      usage: { contextWindow: 200_000, costUSD: 0.5, contextUsed: 1_000 },
    }));
    wire(session, 1, { type: "usage.updated", usage: { contextUsed: 9_000 } } as Partial<AgentEvent>);
    expect(session.usage).toEqual({ contextWindow: 200_000, costUSD: 0.5, contextUsed: 9_000 });
  });

  it("settles prompts through wire events", async () => {
    const rpc = new StubRpc();
    const session = new RemoteAgentSession(rpc, makeSnapshot());
    const turn = session.prompt("do it");

    const result: TurnResult = {
      turnId: turn.turnId,
      text: "done",
      stopReason: "completed",
      filesChanged: [],
    };
    wire(session, 1, { type: "turn.started", turnId: turn.turnId } as Partial<AgentEvent>);
    wire(session, 2, { type: "turn.completed", result, turnId: turn.turnId } as Partial<AgentEvent>);

    await expect(turn).resolves.toMatchObject({ text: "done" });
    expect(rpc.calls[0]?.op).toBe("prompt");
  });

  it("fails lost turns on snapshot reset and completes settled ones", async () => {
    const rpc = new StubRpc();
    const session = new RemoteAgentSession(rpc, makeSnapshot());
    const lost = session.prompt("will vanish");
    const won = session.prompt("will settle");

    const wonResult: TurnResult = {
      turnId: won.turnId,
      text: "recovered",
      stopReason: "completed",
      filesChanged: [],
    };
    session.applySnapshot(
      makeSnapshot({
        seq: 50,
        settledTurns: [{ turnId: won.turnId, outcome: "completed", result: wonResult }],
      }),
      true,
    );

    await expect(won).resolves.toMatchObject({ text: "recovered" });
    await expect(lost).rejects.toThrow("result lost during disconnect");
    expect(session.lastSeq).toBe(50);
  });

  it("retry re-sends the last prompt over the wire with a fresh turnId", async () => {
    const rpc = new StubRpc();
    const session = new RemoteAgentSession(rpc, makeSnapshot());
    const first = session.prompt("do it", { model: "fast" });
    wire(session, 1, { type: "turn.started", turnId: first.turnId } as Partial<AgentEvent>);
    wire(session, 2, {
      type: "turn.failed",
      error: { message: "boom" },
      turnId: first.turnId,
    } as Partial<AgentEvent>);
    await expect(first).rejects.toThrow("boom");

    expect(session.lastInput).toBe("do it");
    const retried = session.retry();
    expect(retried.turnId).not.toBe(first.turnId);
    await new Promise((r) => setTimeout(r, 0));

    const call = rpc.calls[1] as { op: string; params: OpParams<"prompt"> };
    expect(call.op).toBe("prompt");
    expect(call.params.input).toBe("do it");
    expect(call.params.turnId).toBe(retried.turnId);
    expect(call.params.options).toMatchObject({ model: "fast", turnId: retried.turnId });
  });

  it.each(["event", "snapshot"])("never retries a queued cancellation delivered by %s", async (source) => {
    const rpc = new StubRpc();
    const session = new RemoteAgentSession(rpc, makeSnapshot());
    const first = session.prompt("keep", { model: "first" });
    wire(session, 1, { type: "turn.started", turnId: first.turnId });
    const second = session.prompt("withdraw", { model: "second" });
    wire(session, 2, { type: "turn.queued", turnId: second.turnId, position: 1 });
    expect(session.cancelQueued(second.turnId)).toBe(true);
    const error = { message: "canceled", code: "QUEUE_CANCELED" };
    if (source === "snapshot") {
      session.applySnapshot(makeSnapshot({
        seq: 3,
        activeTurnId: first.turnId,
        settledTurns: [{ turnId: second.turnId, outcome: "failed", error }],
      }), true);
    } else {
      wire(session, 3, { type: "turn.failed", turnId: second.turnId, error });
    }
    await expect(second).rejects.toThrow("canceled");
    wire(session, 4, { type: "turn.failed", turnId: first.turnId, error: { message: "offline" } });
    await expect(first).rejects.toThrow("offline");
    const retry = session.retry();
    expect(rpc.calls.at(-1)).toMatchObject({
      op: "prompt",
      params: { input: "keep", options: { model: "first", turnId: retry.turnId } },
    });
    wire(session, 5, { type: "turn.completed", turnId: retry.turnId, result: {
      turnId: retry.turnId, text: "done", stopReason: "completed", filesChanged: [],
    } });
    await expect(retry).resolves.toMatchObject({ text: "done" });
  });

  it("retry throws when this mirror never prompted", () => {
    const session = new RemoteAgentSession(new StubRpc(), makeSnapshot());
    expect(() => session.retry()).toThrow(NoTurnToRetryError);
  });

  it("doesn't offer an ambiguous retry when the last outcome is lost on reconnect", async () => {
    const session = new RemoteAgentSession(new StubRpc(), makeSnapshot());
    const first = session.prompt("first");
    wire(session, 1, { type: "turn.failed", turnId: first.turnId, error: { message: "offline" } });
    await expect(first).rejects.toThrow("offline");
    const last = session.prompt("unknown outcome");
    session.applySnapshot(makeSnapshot({ seq: 50 }), true);
    await expect(last).rejects.toThrow("result lost");
    expect(() => session.retry()).toThrow(NoTurnToRetryError);
  });

  it("drops a parked submission interrupted before reaching the server", async () => {
    const rpc = new StubRpc();
    const session = new RemoteAgentSession(rpc, makeSnapshot());
    rpc.requestPrompt = async () => { throw new RemoteError("INTERRUPTED", "not sent"); };
    await expect(session.prompt("withdraw")).rejects.toThrow("not sent");
    expect(() => session.retry()).toThrow(NoTurnToRetryError);
  });

  it("refuses prompts after session end and forgets itself", () => {
    const rpc = new StubRpc();
    const session = new RemoteAgentSession(rpc, makeSnapshot());
    wire(session, 1, { type: "session.ended", reason: "closed" } as Partial<AgentEvent>);
    expect(() => session.prompt("nope")).toThrow(SessionClosedError);
    expect(rpc.forgotten).toEqual(["s-1"]);
  });

  it("surfaces approvals pending at attach as events, and new ones found after a gap", () => {
    const request = { id: "perm-1", kind: "shell" as const, title: "rm -rf build" };
    const session = new RemoteAgentSession(new StubRpc(), makeSnapshot({ pendingPermissions: [request] }));
    const seen: string[] = [];
    session.on("permission.requested", (event) => seen.push(event.request.id));
    const iterated: AgentEvent[] = [];
    const iterator = session[Symbol.asyncIterator]();
    void iterator.next().then((next) => iterated.push(next.value as AgentEvent));

    const later = { id: "perm-2", kind: "shell" as const, title: "ls" };
    session.applySnapshot(makeSnapshot({ seq: 5, pendingPermissions: [request, later] }), true);
    expect(seen).toEqual(["perm-2"]); // perm-1 was published before anyone listened...
    return Promise.resolve().then(() => {
      // ...and the hub held it for the first iterator.
      expect(iterated[0]).toMatchObject({ type: "permission.requested", request: { id: "perm-1" } });
      expect(session.pendingPermissions.map((entry) => entry.id)).toEqual(["perm-1", "perm-2"]);
    });
  });

  it("closes through requestClose so an offline close is not lost", async () => {
    const rpc = new StubRpc();
    const session = new RemoteAgentSession(rpc, makeSnapshot());
    await session.close();
    expect(rpc.calls).toEqual([{ op: "session.close", params: { sessionId: "s-1" } }]);
    expect(session.closed).toBe(true);
  });

  it("rejects pending turns when the hosted session dies", async () => {
    const session = new RemoteAgentSession(new StubRpc(), makeSnapshot());
    const turn = session.prompt("doomed");
    session.markDead("server restarted");
    await expect(turn).rejects.toBeInstanceOf(TurnFailedError);
  });

  it("reports the turn running on the server", () => {
    const session = new RemoteAgentSession(new StubRpc(), makeSnapshot({ activeTurnId: "t-1" }));
    expect(session.activeTurnId).toBe("t-1");
    wire(session, 1, {
      type: "turn.completed",
      turnId: "t-1",
      result: { turnId: "t-1", text: "", stopReason: "completed", filesChanged: [] },
    } as Partial<AgentEvent>);
    expect(session.activeTurnId).toBeUndefined();
  });

  it("reports the turns the server settled", () => {
    const session = new RemoteAgentSession(
      new StubRpc(),
      makeSnapshot({
        settledTurns: [
          {
            turnId: "t-1",
            outcome: "completed",
            result: { turnId: "t-1", text: "", stopReason: "completed", filesChanged: [] },
          },
          { turnId: "t-2", outcome: "failed", error: { message: "boom" } },
        ],
      }),
    );
    expect(session.settledTurnIds).toEqual(["t-1", "t-2"]);
  });

  it("fails pending turns as DETACHED when the client lets go, since they may still finish", async () => {
    const session = new RemoteAgentSession(new StubRpc(), makeSnapshot());
    const failed: AgentEvent[] = [];
    session.on("turn.failed", (event) => failed.push(event));
    const turn = session.prompt("long one");
    session.markDetached("client closed");
    await expect(turn).rejects.toBeInstanceOf(TurnFailedError);
    expect(failed).toMatchObject([{ error: { message: "client closed", code: "DETACHED" } }]);
  });

  it("joins a turn only through a server that promises not to stop it", async () => {
    const session = (serverCapabilities?: ReadonlySet<WireCapability>) => {
      const rpc = Object.assign(new StubRpc(), { serverCapabilities });
      const mirror = new RemoteAgentSession(rpc, makeSnapshot({ activeTurnId: "t-1", queuedTurns: [{ turnId: "t-2", input: "more" }] }));
      return { rpc, mirror };
    };
    const older = session(new Set(["warm-session"]));
    expect(older.mirror.joinsTurns).toBe(false);
    expect(await older.mirror.steer("t-2", { join: true })).toBe(false);
    expect(older.rpc.calls).toEqual([]);
    await older.mirror.steer("t-2");
    expect(older.rpc.calls).toEqual([{ op: "steer", params: { sessionId: older.mirror.id, turnId: "t-2" } }]);
    const current = session(new Set(["steer-join"]));
    expect(current.mirror.joinsTurns).toBe(true);
    await current.mirror.steer("t-2", { join: true });
    expect(current.rpc.calls).toEqual([{ op: "steer", params: { sessionId: current.mirror.id, turnId: "t-2", join: true } }]);
  });

  it("waits for an in-flight prompt RPC before steering it", async () => {
    let releasePrompt!: () => void;
    const promptSent = new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });
    const order: string[] = [];
    class SlowPromptRpc extends StubRpc {
      override async request<O extends OpName>(op: O, params: OpParams<O>): Promise<OpResult<O>> {
        order.push(op);
        if (op === "steer") return { steered: true } as OpResult<O>;
        return super.request(op, params);
      }

      override async requestPrompt(params: OpParams<"prompt">): Promise<OpResult<"prompt">> {
        order.push("prompt:start");
        await promptSent;
        order.push("prompt:ack");
        return super.requestPrompt(params);
      }
    }
    const session = new RemoteAgentSession(new SlowPromptRpc(), makeSnapshot({ activeTurnId: "t-1" }));
    const queued = session.prompt("steer me");
    const steering = session.steer(queued.turnId);
    await Promise.resolve();
    expect(order).toEqual(["prompt:start"]);
    releasePrompt();
    expect(await steering).toBe(true);
    expect(order).toEqual(["prompt:start", "prompt:ack", "steer"]);
  });

  it("edits a queued turn on the server and keeps the new words for retry", async () => {
    class QueueRpc extends StubRpc {
      override async request<O extends OpName>(op: O, params: OpParams<O>): Promise<OpResult<O>> {
        await super.request(op, params);
        return (op === "holdQueued" ? { queued: true } : { replaced: true }) as OpResult<O>;
      }
    }
    const rpc = new QueueRpc();
    const session = new RemoteAgentSession(rpc, makeSnapshot({ activeTurnId: "t-1" }));
    const { turnId } = session.prompt("before");
    wire(session, 1, { type: "turn.queued", turnId, position: 1 });
    expect(await session.holdQueued(turnId, true)).toBe(true);
    expect(await session.replaceQueued(turnId, "after")).toBe(true);
    expect(rpc.calls.slice(1)).toEqual([
      { op: "holdQueued", params: { sessionId: "s-1", turnId, held: true } },
      { op: "replaceQueued", params: { sessionId: "s-1", turnId, input: "after" } },
    ]);
    expect(session.queuedTurns).toEqual([{ turnId, input: "after" }]);
    expect(session.lastInput).toBe("after");

    wire(session, 2, { type: "turn.started", turnId });
    expect(await session.holdQueued(turnId, true)).toBe(false);
    expect(await session.replaceQueued(turnId, "late")).toBe(false);
    expect(rpc.calls).toHaveLength(3);
  });

  it("recovers steered pending turns from activeTurnSteers and settledTurns on snapshot reset", async () => {
    const rpc = new StubRpc();
    const session = new RemoteAgentSession(rpc, makeSnapshot({ activeTurnId: "t-1" }));
    const steeredActive = session.prompt("join active");
    const steeredDone = session.prompt("joined settled");

    const doneResult: TurnResult = {
      turnId: "t-0",
      text: "finished",
      stopReason: "completed",
      filesChanged: [],
    };
    const seen: AgentEvent[] = [];
    session.on("turn.steered", (event) => seen.push(event));

    session.applySnapshot(
      makeSnapshot({
        seq: 20,
        activeTurnId: "t-1",
        activeTurnSteers: [{ turnId: steeredActive.turnId, input: "join active" }],
        settledTurns: [
          {
            turnId: "t-0",
            steered: [{ turnId: steeredDone.turnId, input: "joined settled" }],
            outcome: "completed",
            result: doneResult,
          },
        ],
      }),
      true,
    );

    await expect(steeredDone).resolves.toMatchObject({ text: "finished" });
    expect(seen).toMatchObject([{ type: "turn.steered", turnId: steeredActive.turnId, intoTurnId: "t-1" }]);
    expect(session.steeredTurnIds).toEqual([steeredDone.turnId, steeredActive.turnId]);
    expect(session.inputFor(steeredActive.turnId)).toBe("join active");

    // Once t-1 completes, steeredActive settles with it.
    wire(session, 21, {
      type: "turn.completed",
      turnId: "t-1",
      result: { turnId: "t-1", text: "combined", stopReason: "completed", filesChanged: [] },
    } as Partial<AgentEvent>);
    await expect(steeredActive).resolves.toMatchObject({ text: "combined" });
  });
});
