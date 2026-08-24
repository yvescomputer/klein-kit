import { describe, expect, it } from "vitest";
import { NoTurnToRetryError } from "../src/errors.js";
import { BaseSession } from "../src/internal/base-session.js";
import { EventHub } from "../src/internal/event-hub.js";
import {
  applyEventToTaskState,
  createTaskState,
  renderTaskState,
} from "../src/types/task-state.js";
import type { AgentEvent } from "../src/types/events.js";
import type {
  PermissionRequest,
  PermissionResponse,
} from "../src/types/permissions.js";
import type { SessionOptions, Turn, TurnOptions, UserInput } from "../src/types/session.js";
import type { ProviderCapabilities } from "../src/types/provider.js";

const caps: ProviderCapabilities = {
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
};

function event(partial: Partial<AgentEvent> & { type: AgentEvent["type"] }): AgentEvent {
  return { provider: "pi", sessionId: "s", timestamp: 0, ...partial } as AgentEvent;
}

describe("EventHub", () => {
  it("multicasts to concurrent iterators and honors stopWhen", async () => {
    const hub = new EventHub();
    const all: AgentEvent[] = [];
    const collecting = (async () => {
      for await (const e of hub.iterate()) all.push(e);
    })();
    const one = (async () => {
      const seen: AgentEvent[] = [];
      for await (const e of hub.iterate({ stopWhen: (ev) => ev.type === "turn.completed" })) {
        seen.push(e);
      }
      return seen;
    })();

    hub.publish(event({ type: "message.delta", text: "a" } as Partial<AgentEvent> & { type: "message.delta" }));
    hub.publish(event({ type: "turn.completed" } as Partial<AgentEvent> & { type: "turn.completed" }));
    hub.publish(event({ type: "message.delta", text: "b" } as Partial<AgentEvent> & { type: "message.delta" }));
    hub.end();

    const seen = await one;
    await collecting;
    expect(seen.map((e) => e.type)).toEqual(["message.delta", "turn.completed"]);
    expect(all).toHaveLength(3);
  });

  it("replays events published before any iterator attached", async () => {
    const hub = new EventHub();
    hub.publish(event({ type: "session.started" } as never));
    hub.publish(event({ type: "notice", level: "info", message: "hi" } as never));

    const seen: string[] = [];
    const iterating = (async () => {
      for await (const e of hub.iterate()) seen.push(e.type);
    })();
    hub.publish(event({ type: "message.delta", text: "x" } as never));
    hub.end();
    await iterating;

    expect(seen).toEqual(["session.started", "notice", "message.delta"]);
    // Replay is claim-once: a later iterator gets only live events.
    const late: string[] = [];
    for await (const e of hub.iterate()) late.push(e.type);
    expect(late).toEqual([]);
  });

  it("on() filters by type and unsubscribes", () => {
    const hub = new EventHub();
    const texts: string[] = [];
    const off = hub.on("message.delta", (e) => texts.push(e.text));
    hub.publish(event({ type: "message.delta", text: "x" } as never));
    off();
    hub.publish(event({ type: "message.delta", text: "y" } as never));
    expect(texts).toEqual(["x"]);
  });
});

describe("TaskState", () => {
  it("folds plan/todo/file events and renders deterministically", () => {
    const state = createTaskState("ship it");
    applyEventToTaskState(state, event({ type: "turn.started" } as never));
    applyEventToTaskState(
      state,
      event({
        type: "checklist.updated",
        source: "plan",
        items: [{ text: "one", status: "in_progress" }],
      } as never),
    );
    applyEventToTaskState(
      state,
      event({
        type: "file.changed",
        changes: [{ path: "a.ts", kind: "create" }],
      } as never),
    );
    applyEventToTaskState(
      state,
      event({
        type: "file.changed",
        changes: [{ path: "a.ts", kind: "modify" }],
      } as never),
    );

    expect(state.status).toBe("in_progress");
    expect(state.filesTouched).toEqual([{ path: "a.ts", kind: "create" }]);
    const doc = renderTaskState(state);
    expect(doc).toContain("# Task\nship it");
    expect(doc).toContain("[~] one");
    expect(doc).toContain("create: a.ts");
  });
});

class TestSession extends BaseSession {
  sent: string[] = [];
  responded: Array<{ request: PermissionRequest; response: PermissionResponse }> = [];
  interrupted = false;

  constructor(options: SessionOptions = {}) {
    super("pi", caps, options);
  }

  protected async sendNative(input: UserInput, _o: TurnOptions, turnId: string): Promise<void> {
    this.sent.push(input as string);
    // Real backends answer asynchronously; without this, turns complete
    // synchronously inside prompt() and queueing is unobservable.
    await new Promise((resolve) => setTimeout(resolve, 0));
    this.emit({ type: "message.delta", text: "hel", turnId });
    this.emit({ type: "message.delta", text: "lo", turnId });
    this.emit({ type: "message.completed", text: "hello", turnId });
    this.emit({ type: "usage.updated", usage: { inputTokens: 10, outputTokens: 5 }, turnId });
    this.completeTurn();
  }

  protected async respondNative(request: PermissionRequest, response: PermissionResponse): Promise<void> {
    this.responded.push({ request, response });
  }

  protected async interruptNative(): Promise<void> {
    this.interrupted = true;
  }

  protected async closeNative(): Promise<void> {}

  raw<T>(): T {
    return this as unknown as T;
  }

  ask(request: PermissionRequest): void {
    this.emit({ type: "permission.requested", request });
  }
}

describe("BaseSession", () => {
  it("runs a turn: streams events, resolves the result, accumulates usage", async () => {
    const session = new TestSession();
    const turn = session.prompt("hi");
    const types: string[] = [];
    for await (const e of turn) types.push(e.type);
    const result = await turn;

    expect(result.text).toBe("hello");
    expect(result.stopReason).toBe("completed");
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 5 });
    expect(session.usage.outputTokens).toBe(5);
    expect(types[0]).toBe("turn.started");
    expect(types.at(-1)).toBe("turn.completed");
    await session.close();
  });

  it("rejects prompts after close", async () => {
    const session = new TestSession();
    await session.prompt("one");
    await session.close();
    expect(() => session.prompt("two")).toThrow(/closed/);
  });

  it("queues a prompt sent while a turn is running and runs turns in order", async () => {
    const session = new TestSession();
    const events: Array<{ type: string; turnId?: string }> = [];
    session.on("turn.queued", (e) => events.push({ type: e.type, turnId: e.turnId }));
    session.on("turn.started", (e) => events.push({ type: e.type, turnId: e.turnId }));

    const first = session.prompt("one");
    const second = session.prompt("two");
    expect(session.queuedTurns).toEqual([{ turnId: second.turnId, input: "two" }]);

    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.text).toBe("hello");
    expect(r2.text).toBe("hello");
    expect(session.sent).toEqual(["one", "two"]);
    expect(session.queuedTurns).toEqual([]);
    expect(events).toEqual([
      { type: "turn.started", turnId: first.turnId },
      { type: "turn.queued", turnId: second.turnId },
      { type: "turn.started", turnId: second.turnId },
    ]);
    await session.close();
  });

  it("retry re-sends the last input as a fresh turn", async () => {
    const session = new TestSession();
    const first = session.prompt("one", { turnId: "t-1", model: "fast" });
    await first;

    const retried = session.retry();
    expect(retried.turnId).not.toBe("t-1");
    await expect(retried).resolves.toMatchObject({ text: "hello" });
    expect(session.sent).toEqual(["one", "one"]);
    expect(session.lastInput).toBe("one");
    await session.close();
  });

  it("retry carries the original turn options and lets overrides win", async () => {
    class RecordingSession extends TestSession {
      options$: TurnOptions[] = [];
      protected override async sendNative(
        input: UserInput,
        options: TurnOptions,
        turnId: string,
      ): Promise<void> {
        this.options$.push(options);
        await super.sendNative(input, options, turnId);
      }
    }
    const session = new RecordingSession();
    await session.prompt("one", { model: "fast", reasoningEffort: "low" });
    await session.retry({ reasoningEffort: "high" });

    expect(session.options$[1]).toMatchObject({ model: "fast", reasoningEffort: "high" });
    expect(session.options$[1]?.turnId).toBeUndefined();
    await session.close();
  });

  it("retry works after a failed turn", async () => {
    class FlakySession extends TestSession {
      attempts = 0;
      protected override async sendNative(
        input: UserInput,
        options: TurnOptions,
        turnId: string,
      ): Promise<void> {
        this.attempts += 1;
        if (this.attempts === 1) throw new Error("backend hiccup");
        await super.sendNative(input, options, turnId);
      }
    }
    const session = new FlakySession();
    await expect(session.prompt("do it")).rejects.toThrow(/backend hiccup/);
    await expect(session.retry()).resolves.toMatchObject({ text: "hello" });
    await session.close();
  });

  it("retry from a settlement callback queues behind older queued turns", async () => {
    class GatedSession extends TestSession {
      gates: Array<() => void> = [];
      protected override async sendNative(
        input: UserInput,
        _o: TurnOptions,
        turnId: string,
      ): Promise<void> {
        this.sent.push(input as string);
        await new Promise<void>((resolve) =>
          this.gates.push(() => {
            this.emit({ type: "message.completed", text: "hello", turnId });
            this.completeTurn();
            resolve();
          }),
        );
      }
      finish(): void {
        this.gates.shift()?.();
      }
    }
    const session = new GatedSession();
    const first = session.prompt("one");
    const second = session.prompt("two");
    let retried: Turn | undefined;
    void first.then(() => {
      retried = session.retry();
    });

    session.finish();
    await first;
    await new Promise((r) => setTimeout(r, 0));
    expect(session.sent).toEqual(["one", "two"]);
    expect(session.queuedTurns.map((queued) => queued.input)).toEqual(["two"]);

    session.finish();
    await second;
    await new Promise((r) => setTimeout(r, 0));
    session.finish();
    await expect(retried).resolves.toMatchObject({ text: "hello" });
    expect(session.sent).toEqual(["one", "two", "two"]);
    await session.close();
  });

  it("retry throws when no turn was ever prompted", async () => {
    const session = new TestSession();
    expect(session.lastInput).toBeUndefined();
    expect(() => session.retry()).toThrow(NoTurnToRetryError);
    await session.close();
  });

  it("cancelQueued removes only the targeted turn; the rest still run", async () => {
    const session = new TestSession();
    const first = session.prompt("one");
    const second = session.prompt("two");
    const third = session.prompt("three");

    expect(session.cancelQueued(second.turnId)).toBe(true);
    expect(session.cancelQueued(second.turnId)).toBe(false);
    await expect(second).rejects.toThrow(/canceled while queued/);

    await expect(first).resolves.toMatchObject({ text: "hello" });
    await expect(third).resolves.toMatchObject({ text: "hello" });
    expect(session.sent).toEqual(["one", "three"]);
    await session.close();
  });

  it("turn.interrupt() on a queued turn cancels it without touching the active turn", async () => {
    const session = new TestSession();
    const first = session.prompt("one");
    const second = session.prompt("two");
    await second.interrupt();

    await expect(second).rejects.toThrow(/canceled while queued/);
    await expect(first).resolves.toMatchObject({ text: "hello" });
    expect(session.interrupted).toBe(false);
    await session.close();
  });

  it("close() settles queued turns too", async () => {
    class SilentSession extends TestSession {
      protected override async sendNative(): Promise<void> {}
    }
    const session = new SilentSession();
    const active = session.prompt("one");
    const queued = session.prompt("two");
    await session.close();
    await expect(active).rejects.toThrow(/session closed/);
    await expect(queued).rejects.toThrow(/session closed before turn started/);
  });

  it("routes permission requests through the handler", async () => {
    const seen: PermissionRequest[] = [];
    const session = new TestSession({
      onPermissionRequest: async (request) => {
        seen.push(request);
        return { behavior: "allow", scope: "session" };
      },
    });
    session.ask({ id: "p1", kind: "shell", title: "run ls", command: "ls" });
    await new Promise((r) => setTimeout(r, 0));

    expect(seen).toHaveLength(1);
    expect(session.responded[0]?.response.behavior).toBe("allow");
    await session.close();
  });

  it("auto-denies in read-only mode without a handler", async () => {
    const session = new TestSession({ permissionMode: "read-only" });
    session.ask({ id: "p2", kind: "file_edit", title: "edit a.ts" });
    await new Promise((r) => setTimeout(r, 0));

    expect(session.responded[0]?.response).toMatchObject({ behavior: "deny" });
    await session.close();
  });

  it("supports respond() for event-driven approval", async () => {
    const session = new TestSession({ permissionMode: "ask" });
    session.ask({ id: "p3", kind: "shell", title: "run tests" });
    await session.respond("p3", { behavior: "allow" });
    expect(session.responded[0]?.request.id).toBe("p3");
    await expect(session.respond("p3", { behavior: "allow" })).rejects.toThrow(/no pending/);
    await session.close();
  });

  it("close() settles an in-flight turn instead of leaving it pending", async () => {
    class SilentSession extends TestSession {
      protected override async sendNative(): Promise<void> {
        // Backend never answers.
      }
    }
    const session = new SilentSession();
    const turn = session.prompt("hi");
    await session.close();
    await expect(turn).rejects.toThrow(/session closed/);
  });

  it("handleBackendExit fails the active turn", async () => {
    class DyingSession extends TestSession {
      protected override async sendNative(): Promise<void> {
        setTimeout(() => this.handleBackendExit("process crashed"), 0);
      }
    }
    const session = new DyingSession();
    await expect(session.prompt("hi")).rejects.toThrow(/process crashed/);
  });
});
