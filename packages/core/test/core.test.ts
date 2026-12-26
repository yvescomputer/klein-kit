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

  it("lets go of an iterator once stopWhen ends it, iterated or not", async () => {
    const hub = new EventHub();
    const turn = hub.iterate({ stopWhen: (ev) => ev.type === "turn.completed" });
    expect(hub.listenerCount).toBe(1);
    hub.publish(event({ type: "message.delta", text: "a" } as never));
    hub.publish(event({ type: "turn.completed" } as never));
    expect(hub.listenerCount).toBe(0);

    // Whoever still holds it can read what it collected.
    const seen: string[] = [];
    for await (const e of turn) seen.push(e.type);
    expect(seen).toEqual(["message.delta", "turn.completed"]);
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

describe("TaskState status", () => {
  const fold = (...events: AgentEvent[]) => {
    const state = createTaskState("goal");
    for (const e of events) applyEventToTaskState(state, e);
    return state.status;
  };

  it("is not blocked by a queued prompt cancelled before it ran", () => {
    expect(fold(
      event({ type: "turn.started" } as never),
      event({ type: "turn.failed", error: { message: "canceled while queued", code: "QUEUE_CANCELED" } } as never),
      event({ type: "turn.completed" } as never),
    )).toBe("in_progress");
  });

  it("is blocked by a failed turn until the next one starts", () => {
    const failed = event({ type: "turn.failed", error: { message: "rate limited" } } as never);
    expect(fold(event({ type: "turn.started" } as never), failed)).toBe("blocked");
    expect(fold(event({ type: "turn.started" } as never), failed, event({ type: "turn.started" } as never)))
      .toBe("in_progress");
  });

  it("keeps an orchestrator's verdict when another turn starts", () => {
    const state = createTaskState("goal");
    state.status = "completed";
    applyEventToTaskState(state, event({ type: "turn.started" } as never));
    expect(state.status).toBe("completed");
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

  it("keeps no listener per turn once turns nobody iterates have settled", async () => {
    const session = new TestSession();
    const hub = (session as unknown as { hub: EventHub }).hub;
    const baseline = hub.listenerCount;
    for (let i = 0; i < 5; i += 1) await session.prompt(`turn ${i}`);
    expect(hub.listenerCount).toBe(baseline);
    await session.close();
  });

  it("folds a partial usage update into what the session already knows", async () => {
    class ClaudeLikeSession extends TestSession {
      protected override async sendNative(_input: UserInput, _o: TurnOptions, turnId: string): Promise<void> {
        await new Promise((resolve) => setTimeout(resolve, 0));
        // Mid-turn, only the context size; the full set comes with the result.
        this.emit({ type: "usage.updated", usage: { contextUsed: 9_000 }, turnId });
        this.emit({ type: "usage.updated", usage: { inputTokens: 10, contextWindow: 200_000, costUSD: 0.5 }, turnId });
        this.completeTurn();
      }
    }
    const session = new ClaudeLikeSession();
    const first = await session.prompt("one");
    expect(first.usage).toEqual({ contextUsed: 9_000, inputTokens: 10, contextWindow: 200_000, costUSD: 0.5 });

    const seen: Array<typeof session.usage> = [];
    session.on("usage.updated", () => seen.push({ ...session.usage }));
    await session.prompt("two");
    // The next turn's first update keeps the window and cost the last one reported.
    expect(seen[0]).toEqual({ contextUsed: 9_000, inputTokens: 10, contextWindow: 200_000, costUSD: 0.5 });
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

  it("runs beforeTurn before each prompt reaches the agent, queued ones included", async () => {
    const order: string[] = [];
    class OrderedSession extends TestSession {
      protected override async sendNative(input: UserInput, options: TurnOptions, turnId: string): Promise<void> {
        order.push(`send ${input as string}`);
        await super.sendNative(input, options, turnId);
      }
    }
    const session = new OrderedSession({
      beforeTurn: async (turnId) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        order.push(`before ${turnId}`);
      },
    });
    const first = session.prompt("one", { turnId: "t-1" });
    const second = session.prompt("two", { turnId: "t-2" });
    await Promise.all([first, second]);
    expect(order).toEqual(["before t-1", "send one", "before t-2", "send two"]);
    await session.close();
  });

  it("sends the prompt even when beforeTurn fails", async () => {
    const session = new TestSession({
      beforeTurn: () => Promise.reject(new Error("snapshot failed")),
    });
    await expect(session.prompt("one")).resolves.toMatchObject({ text: "hello" });
    expect(session.sent).toEqual(["one"]);
    await session.close();
  });

  it("a Stop while beforeTurn runs ends the turn without sending the prompt", async () => {
    let release: () => void = () => undefined;
    const session = new TestSession({
      beforeTurn: () => new Promise<void>((resolve) => (release = resolve)),
    });
    const turn = session.prompt("one", { turnId: "t-1" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await turn.interrupt();
    await expect(turn).resolves.toMatchObject({ turnId: "t-1", stopReason: "interrupted" });
    release();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(session.sent).toEqual([]);
    expect(session.interrupted).toBe(false);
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

  it("retry never replays a canceled prompt or its options after two removals", async () => {
    class Capturing extends TestSession {
      models: (string | undefined)[] = [];
      protected override async sendNative(input: UserInput, options: TurnOptions, id: string): Promise<void> {
        this.models.push(options.model);
        return super.sendNative(input, options, id);
      }
    }
    const session = new Capturing();
    const first = session.prompt("keep", { model: "one" });
    const second = session.prompt("withdraw", { model: "two" });
    const third = session.prompt("withdraw too", { model: "three" });
    await second.interrupt();
    await expect(second).rejects.toThrow("canceled");
    expect(session.lastInput).toBe("withdraw too");
    await third.interrupt();
    await expect(third).rejects.toThrow("canceled");
    await first;
    await session.retry();
    expect(session.sent).toEqual(["keep", "keep"]);
    expect(session.models).toEqual(["one", "one"]);
    await session.close();
  });

  it("isolates a successor from the stopped turn's late usage and send failure", async () => {
    let rejectFirst!: (error: Error) => void;
    class LateResponse extends TestSession {
      protected override async sendNative(input: UserInput): Promise<void> {
        if (input === "first") return new Promise((_, reject) => { rejectFirst = reject; });
      }
      protected override async interruptNative(): Promise<void> {
        this.completeTurn({ stopReason: "interrupted" });
      }
      finish(staleId: string): void {
        this.emit({ type: "usage.updated", usage: { inputTokens: 42 } });
        this.emit({ type: "usage.updated", usage: { inputTokens: 9, outputTokens: 3 }, turnId: staleId });
        this.emit({ type: "message.completed", text: "done" });
        this.completeTurn();
      }
    }
    const session = new LateResponse();
    const first = session.prompt("first");
    const next = session.prompt("second");
    await first.interrupt();
    await expect(first).resolves.toMatchObject({ stopReason: "interrupted" });
    rejectFirst(new Error("previous transfer stopped"));
    await Promise.resolve();
    session.finish(first.turnId);
    const result = await next;
    expect(result.text).toBe("done");
    expect(result.usage).toEqual({ inputTokens: 42 });
    await session.close();
  });

  it("keeps a delayed background approval associated with the requesting turn", async () => {
    const session = new TestSession({ permissionMode: "ask" });
    const first = session.prompt("first");
    session.ask({ id: "background", title: "Review change", kind: "file_edit" });
    await first;
    const next = session.prompt("second");
    const ids: (string | undefined)[] = [];
    session.on("permission.resolved", (event) => ids.push(event.turnId));
    await session.respond("background", { behavior: "deny" });
    expect(ids).toEqual([first.turnId]);
    await next;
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

  describe("steer", () => {
    /** Turns run until finish(); steered input waits until take() or drop(). */
    class SteerSession extends BaseSession {
      sent: string[] = [];
      steeredInput: string[] = [];
      interrupted = false;
      steerError: Error | undefined;

      constructor(steering: "native" | "emulated" = "native") {
        super("pi", { ...caps, steering }, {});
      }

      // Turns left running when a test closes the session reject; nobody awaits them.
      override prompt(input: UserInput, options?: TurnOptions): Turn {
        const turn = super.prompt(input, options);
        Promise.resolve(turn).catch(() => undefined);
        return turn;
      }

      protected async sendNative(input: UserInput): Promise<void> {
        this.sent.push(input as string);
      }

      protected override async steerNative(input: UserInput): Promise<void> {
        if (this.steerError !== undefined) throw this.steerError;
        this.steeredInput.push(input as string);
      }

      protected async respondNative(): Promise<void> {}

      protected async interruptNative(): Promise<void> {
        this.interrupted = true;
        this.completeTurn({ stopReason: "interrupted" });
      }

      protected async closeNative(): Promise<void> {}

      raw<T>(): T {
        return this as unknown as T;
      }

      finish(text = "done"): void {
        this.emit({ type: "message.completed", text });
        this.completeTurn();
      }

      take(turnId: string, intoTurnId?: string): void {
        this.steerTaken(turnId, ...(intoTurnId !== undefined ? [intoTurnId] : []));
      }

      drop(turnId: string): void {
        this.steerDropped(turnId);
      }
    }

    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

    it("sends a queued prompt into the running turn, which answers both", async () => {
      const session = new SteerSession();
      const steered: Array<{ turnId?: string; intoTurnId: string }> = [];
      session.on("turn.steered", (e) => steered.push({ turnId: e.turnId, intoTurnId: e.intoTurnId }));
      const first = session.prompt("one");
      const second = session.prompt("two");
      await tick();

      expect(await session.steer(second.turnId)).toBe(true);
      expect(session.steeredInput).toEqual(["two"]);
      // Sent, but not yet read: it is still waiting, just not behind the turn.
      expect(session.queuedTurns.map((turn) => turn.turnId)).toEqual([second.turnId]);

      session.take(second.turnId);
      expect(steered).toEqual([{ turnId: second.turnId, intoTurnId: first.turnId }]);
      expect(session.queuedTurns).toEqual([]);

      session.finish("both");
      await expect(first).resolves.toMatchObject({ text: "both", turnId: first.turnId });
      await expect(second).resolves.toMatchObject({ text: "both", turnId: first.turnId });
      expect(session.sent).toEqual(["one"]);
      await session.close();
    });

    it("only adds optional advice to a running native turn and leaves retry and interruption alone", async () => {
      class Targeted extends SteerSession {
        protected override get acceptsAdvice() { return true; }
        protected override async steerNative(input: UserInput, id = "info") {
          await super.steerNative(input);
          this.take(id);
        }
      }
      const session = new Targeted();
      expect(await session.advise("load", "idle")).toBe(false);
      const first = session.prompt("original");
      expect(await session.advise("load", "info")).toBe(true);
      session.steerError = new Error("turn ended");
      expect(await session.advise("load", "late")).toBe(false);
      expect(session.queuedTurns).toEqual([]);
      expect(session.interrupted).toBe(false);
      session.finish();
      await first;
      session.retry();
      await tick();
      expect(session.sent).toEqual(["original", "original"]);
      await session.close();
      const emulated = new Targeted("emulated");
      emulated.prompt("original");
      expect(await emulated.advise("load", "info")).toBe(false);
      expect(emulated.interrupted).toBe(false);
      await emulated.close();
    });

    it("starts a steered prompt the agent ran after its turn as the next turn, without sending it again", async () => {
      const session = new SteerSession();
      const first = session.prompt("one");
      const second = session.prompt("two");
      const third = session.prompt("three");
      await tick();
      await session.steer(second.turnId);

      session.finish();
      await first;
      await tick();
      // The agent has "two" and runs it before anything queued after it.
      expect(session.sent).toEqual(["one"]);

      session.take(second.turnId);
      session.finish("two done");
      await expect(second).resolves.toMatchObject({ text: "two done", turnId: second.turnId });
      await tick();
      expect(session.sent).toEqual(["one", "three"]);
      session.finish();
      await third;
      await session.close();
    });

    it("puts a prompt the agent refused back at the front of the queue", async () => {
      const session = new SteerSession();
      const notices: string[] = [];
      session.on("notice", (e) => notices.push(e.message));
      const first = session.prompt("one");
      const second = session.prompt("two");
      const third = session.prompt("three");
      await tick();
      session.steerError = new Error("no turn to steer");

      expect(await session.steer(third.turnId)).toBe(true);
      expect(session.queuedTurns.map((turn) => turn.turnId)).toEqual([third.turnId, second.turnId]);
      expect(notices).toEqual(["Could not steer the agent, so the message stays queued: no turn to steer"]);

      session.finish();
      await first;
      await tick();
      expect(session.sent).toEqual(["one", "three"]);
      await session.close();
    });

    it("puts a steered prompt the agent dropped back at the front of the queue", async () => {
      const session = new SteerSession();
      session.prompt("one");
      const second = session.prompt("two");
      await tick();
      await session.steer(second.turnId);
      session.drop(second.turnId);
      expect(session.queuedTurns.map((turn) => turn.turnId)).toEqual([second.turnId]);
      session.finish();
      await tick();
      expect(session.sent).toEqual(["one", "two"]);
      await session.close();
    });

    it("without native steering, stops the running turn and runs the steered prompt next", async () => {
      const session = new SteerSession("emulated");
      const first = session.prompt("one");
      const second = session.prompt("two");
      const third = session.prompt("three");
      await tick();

      expect(await session.steer(third.turnId)).toBe(true);
      expect(session.interrupted).toBe(true);
      await expect(first).resolves.toMatchObject({ stopReason: "interrupted" });
      await tick();
      expect(session.sent).toEqual(["one", "three"]);
      expect(session.queuedTurns.map((turn) => turn.turnId)).toEqual([second.turnId]);
      await session.close();
    });

    it("returns false for a turn that isn't queued", async () => {
      const session = new SteerSession();
      const first = session.prompt("one");
      await tick();
      expect(await session.steer(first.turnId)).toBe(false);
      expect(await session.steer("nope")).toBe(false);
      await session.close();
    });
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

  it("drops a turn's unanswered approvals once its adapter withdraws them", async () => {
    let answer: ((response: PermissionResponse) => void) | undefined;
    class AskingSession extends TestSession {
      protected override async sendNative(_input: UserInput, _o: TurnOptions, turnId: string): Promise<void> {
        await new Promise((resolve) => setTimeout(resolve, 0));
        this.emit({ type: "permission.requested", request: { id: "p4", kind: "shell", title: "run" }, turnId });
        this.emit({ type: "permission.requested", request: { id: "p5", kind: "shell", title: "run" }, turnId });
        // As adapters do for what a stopped turn left open (a turn's end alone settles nothing).
        this.withdrawPermissions();
        this.completeTurn({ stopReason: "interrupted" });
      }
    }
    const session = new AskingSession({
      onPermissionRequest: (request) =>
        new Promise((resolve) => {
          if (request.id === "p5") answer = resolve;
        }),
    });
    await session.prompt("hi");
    await expect(session.respond("p4", { behavior: "allow" })).rejects.toThrow(/no pending/);
    // A handler that answers after the turn ended is ignored, not sent on.
    answer?.({ behavior: "allow" });
    await new Promise((r) => setTimeout(r, 0));
    expect(session.responded).toEqual([]);
    await session.close();
  });

  it("leaves a question for the user even in read-only mode", async () => {
    const session = new TestSession({ permissionMode: "read-only" });
    session.ask({
      id: "q1",
      kind: "question",
      title: "Which one?",
      questions: [{ id: "which", question: "Which one?", options: [{ label: "A" }, { label: "B" }] }],
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(session.responded).toEqual([]);

    const resolved = new Promise((resolve) => session.on("permission.resolved", resolve));
    await session.respond("q1", { behavior: "allow", answers: { which: ["B"] } });
    expect(await resolved).toMatchObject({ requestId: "q1", behavior: "allow", answers: { which: ["B"] } });
    await session.close();
  });

  it("keeps a request answerable when sending the answer fails", async () => {
    class FlakySession extends TestSession {
      failures = 1;
      protected override async respondNative(request: PermissionRequest, response: PermissionResponse): Promise<void> {
        if (this.failures-- > 0) throw new Error("socket closed");
        await super.respondNative(request, response);
      }
    }
    const session = new FlakySession({ permissionMode: "ask" });
    session.ask({ id: "p4", kind: "shell", title: "run tests" });
    await expect(session.respond("p4", { behavior: "allow" })).rejects.toThrow("socket closed");
    await session.respond("p4", { behavior: "allow" });
    expect(session.responded.map(({ request }) => request.id)).toEqual(["p4"]);
    await session.close();
  });

  it("settles a request the agent withdraws, and answers nothing for it", async () => {
    class WithdrawingSession extends TestSession {
      withdraw(requestId: string): boolean {
        return this.withdrawPermission(requestId);
      }
    }
    const session = new WithdrawingSession({ permissionMode: "ask" });
    const resolved: AgentEvent[] = [];
    session.on("permission.resolved", (e) => resolved.push(e));
    session.ask({ id: "w1", kind: "shell", title: "run make" });
    expect(session.withdraw("w1")).toBe(true);
    expect(session.withdraw("w1")).toBe(false);
    expect(resolved).toEqual([expect.objectContaining({ requestId: "w1", behavior: "canceled" })]);
    await expect(session.respond("w1", { behavior: "allow" })).rejects.toThrow(/no pending/);
    expect(session.responded).toEqual([]);
    await session.close();
  });

  it("says how long a withdrawn request's allow lasts, and nothing of it for a deny", async () => {
    class WithdrawingSession extends TestSession {
      withdraw(requestId: string, behavior: "allow" | "deny", scope: "once" | "session"): boolean {
        return this.withdrawPermission(requestId, behavior, undefined, scope);
      }
    }
    const session = new WithdrawingSession({ permissionMode: "ask" });
    const resolved: AgentEvent[] = [];
    session.on("permission.resolved", (e) => resolved.push(e));
    session.ask({ id: "s1", kind: "shell", title: "run make" });
    session.ask({ id: "s2", kind: "shell", title: "run make" });
    session.withdraw("s1", "allow", "session");
    session.withdraw("s2", "deny", "session");
    expect(resolved).toEqual([
      expect.objectContaining({ requestId: "s1", behavior: "allow", scope: "session" }),
      expect.not.objectContaining({ scope: expect.anything() }),
    ]);
    expect(resolved[1]).toMatchObject({ requestId: "s2", behavior: "deny" });
    await session.close();
  });

  it("settles every unanswered request when the session ends", async () => {
    const session = new TestSession({ permissionMode: "ask" });
    const order: string[] = [];
    session.on("permission.resolved", (e) => order.push(`${e.requestId}:${e.behavior}`));
    session.on("session.ended", () => order.push("ended"));
    session.ask({ id: "c1", kind: "shell", title: "run make" });
    session.ask({ id: "c2", kind: "file_edit", title: "edit a.ts" });
    await session.close();
    expect(order).toEqual(["c1:canceled", "c2:canceled", "ended"]);
    await expect(session.respond("c1", { behavior: "allow" })).rejects.toThrow(/closed/);
  });

  it("drops a handler's answer to a request withdrawn while it decided", async () => {
    let decide: (response: PermissionResponse) => void = () => undefined;
    class WithdrawingSession extends TestSession {
      withdraw(requestId: string): boolean {
        return this.withdrawPermission(requestId);
      }
    }
    const session = new WithdrawingSession({
      onPermissionRequest: () => new Promise((resolve) => { decide = resolve; }),
    });
    const notices: AgentEvent[] = [];
    session.on("notice", (e) => notices.push(e));
    session.ask({ id: "h1", kind: "shell", title: "run make" });
    session.withdraw("h1");
    decide({ behavior: "allow" });
    await new Promise((r) => setTimeout(r, 0));
    expect(session.responded).toEqual([]);
    expect(notices).toEqual([]);
    await session.close();
  });

  it("reports an automatic answer that fails instead of rejecting unheard", async () => {
    class BrokenPipeSession extends TestSession {
      protected override async respondNative(): Promise<void> {
        throw new Error("Cannot write to terminated process");
      }
    }
    const session = new BrokenPipeSession({ permissionMode: "read-only" });
    const notices: AgentEvent[] = [];
    session.on("notice", (e) => notices.push(e));
    session.ask({ id: "r1", kind: "file_edit", title: "edit a.ts" });
    await new Promise((r) => setTimeout(r, 0));
    expect(notices).toEqual([expect.objectContaining({
      level: "warning",
      message: expect.stringContaining("Cannot write to terminated process"),
    })]);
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

  it("treats a clean exit in the middle of a turn as an error, and quotes the backend's stderr", async () => {
    class QuittingSession extends TestSession {
      protected override async sendNative(): Promise<void> {
        setTimeout(() => this.handleBackendExit(undefined, { stderr: "config.toml: bad key\n" }), 0);
      }
    }
    const session = new QuittingSession();
    const ended: AgentEvent[] = [];
    const errors: AgentEvent[] = [];
    session.on("session.ended", (event) => ended.push(event));
    session.on("session.error", (event) => errors.push(event));
    session.on("turn.failed", (event) => errors.push(event));
    await expect(session.prompt("hi")).rejects.toThrow("Pi exited before the turn finished: config.toml: bad key");
    expect(ended).toEqual([expect.objectContaining({ reason: "error" })]);
    // The failed turn is the one report; a session.error beside it would show twice.
    expect(errors).toEqual([expect.objectContaining({ type: "turn.failed" })]);
  });

  it("keeps a clean exit between turns quiet", async () => {
    class IdleExitSession extends TestSession {
      exit(): void {
        this.handleBackendExit(undefined, { stderr: "bye" });
      }
    }
    const session = new IdleExitSession();
    await session.prompt("hi");
    const events: AgentEvent[] = [];
    session.on("session.error", (event) => events.push(event));
    session.on("session.ended", (event) => events.push(event));
    session.exit();
    expect(events).toEqual([expect.objectContaining({ type: "session.ended", reason: "exit" })]);
  });

  it("lets an adapter drop a prompt that Stop beat to the backend", async () => {
    let release = (): void => undefined;
    class SlowStartSession extends TestSession {
      protected override async sendNative(_input: UserInput, _o: TurnOptions, turnId: string): Promise<void> {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        if (this.consumeEarlyInterrupt()) {
          this.completeTurn({ stopReason: "interrupted" });
          return;
        }
        this.sent.push(turnId);
        this.completeTurn();
      }
    }
    const session = new SlowStartSession();
    const turn = session.prompt("hi");
    await session.interrupt();
    release();
    await expect(turn).resolves.toMatchObject({ stopReason: "interrupted" });
    expect(session.sent).toEqual([]);
    // A Stop with nothing being dispatched is the backend's to handle, and later turns run.
    await session.interrupt();
    const next = session.prompt("again");
    await new Promise((resolve) => setTimeout(resolve, 0));
    release();
    await expect(next).resolves.toMatchObject({ stopReason: "completed" });
  });

  it("still runs native cleanup when the backend exits on its own", async () => {
    let cleaned = 0;
    class CrashingSession extends TestSession {
      protected override async closeNative(): Promise<void> {
        cleaned += 1;
      }
      crash(): void {
        this.handleBackendExit("process crashed");
      }
    }
    const session = new CrashingSession();
    session.crash();
    // Klein never closes a crashed session: the exit alone has to clean up.
    await Promise.resolve();
    expect(cleaned).toBe(1);
    await session.close();
    expect(cleaned).toBe(1);
  });

  it("a second close waits for the first one's cleanup", async () => {
    let finish!: () => void;
    let cleaned = false;
    class SlowSession extends TestSession {
      protected override async closeNative(): Promise<void> {
        await new Promise<void>((resolve) => (finish = resolve));
        cleaned = true;
      }
    }
    const session = new SlowSession();
    const first = session.close();
    let secondDone = false;
    const second = session.close().then(() => (secondDone = true));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(secondDone).toBe(false);
    finish();
    await Promise.all([first, second]);
    expect(cleaned).toBe(true);
  });
});

describe("resumeSession", () => {
  it("refuses to fork where the provider can't, instead of resuming the original", async () => {
    const { registerAdapter } = await import("../src/adapter.js");
    const { resumeSession } = await import("../src/create.js");
    let created: (SessionOptions & { resume?: string; fork?: boolean }) | undefined;
    registerAdapter("pi", async () => ({
      id: "pi",
      capabilities: caps,
      detect: async () => ({ provider: "pi", installed: true }),
      createSession: async (options) => {
        created = options;
        throw new Error("not under test");
      },
    }));
    await expect(resumeSession({ provider: "pi", sessionId: "s-1", fork: true })).rejects.toMatchObject({
      code: "CAPABILITY_UNSUPPORTED",
    });
    expect(created).toBeUndefined();
    await expect(resumeSession({ provider: "pi", sessionId: "s-1" })).rejects.toThrow("not under test");
    expect(created).toMatchObject({ resume: "s-1" });
    expect(created).not.toHaveProperty("fork");
  });
});
