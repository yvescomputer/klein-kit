import { describe, expect, it } from "vitest";
import {
  CapabilityUnsupportedError,
  NoTurnToRetryError,
  SessionClosedError,
  TurnFailedError,
} from "@klein-kit/core";
import type { AgentEvent, TurnResult } from "@klein-kit/core";
import type { OpName, OpParams, OpResult, Snapshot } from "@klein-kit/protocol";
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

  it("retry throws when this mirror never prompted", () => {
    const session = new RemoteAgentSession(new StubRpc(), makeSnapshot());
    expect(() => session.retry()).toThrow(NoTurnToRetryError);
  });

  it("refuses prompts after session end and forgets itself", () => {
    const rpc = new StubRpc();
    const session = new RemoteAgentSession(rpc, makeSnapshot());
    wire(session, 1, { type: "session.ended", reason: "closed" } as Partial<AgentEvent>);
    expect(() => session.prompt("nope")).toThrow(SessionClosedError);
    expect(rpc.forgotten).toEqual(["s-1"]);
  });

  it("rejects pending turns when the hosted session dies", async () => {
    const session = new RemoteAgentSession(new StubRpc(), makeSnapshot());
    const turn = session.prompt("doomed");
    session.markDead("server restarted");
    await expect(turn).rejects.toBeInstanceOf(TurnFailedError);
  });
});
