import { describe, expect, it } from "vitest";
import type { AgentEvent, PermissionMode, ProviderId, Turn, TurnOptions, UserInput } from "@klein-kit/core";
import type { EventFrame } from "@klein-kit/protocol";
import { SessionHost } from "../src/index.js";
import { FakeSession } from "./fake-provider.js";

const limits = { maxBufferedEvents: 100, maxSettledTurns: 10, retainClosedMs: 60_000 };

const picture = "iVBORw0KGgo+/8AA".repeat(500) + "==";
/** What each agent's tool results look like with a picture in them, and what is left of them. */
const pictureResults: Array<[string, unknown, unknown]> = [
  ["Claude reading an image",
    { type: "image", file: { base64: picture, type: "image/png", originalSize: 6000 } },
    { type: "image", file: { base64: "", type: "image/png", originalSize: 6000 } }],
  ["Claude calling an MCP tool",
    [{ type: "text", text: "Clicked" }, { type: "image", source: { type: "base64", media_type: "image/jpeg", data: picture } }],
    [{ type: "text", text: "Clicked" }, { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "" } }]],
  ["Codex calling an MCP tool",
    { type: "mcpToolCall", status: "completed", result: { content: [{ type: "image", data: picture, mimeType: "image/png" }] } },
    { type: "mcpToolCall", status: "completed", result: { content: [{ type: "image", data: "", mimeType: "image/png" }] } }],
  ["Codex calling a dynamic tool",
    { type: "dynamicToolCall", contentItems: [{ type: "inputImage", imageUrl: `data:image/png;base64,${picture}` }] },
    { type: "dynamicToolCall", contentItems: [{ type: "inputImage", imageUrl: "" }] }],
  ["a bare string", picture, ""],
];
/** Results that must arrive as they are. */
const wholeResults: Array<[string, unknown]> = [
  ["long text", { stdout: "npm test\n".repeat(2000), stderr: "", exitCode: 1 }],
  ["text around a picture", `see data:image/png;base64,${picture} here`],
  ["an edit's changes, even all base64", { changes: [{ path: "a.txt", kind: "create", diff: picture }], output: "ok" }],
  ["short tokens", { id: "a".repeat(4095), url: "data:,x" }],
  ["odd values", { none: null, flag: false, n: 3, list: [undefined, [], {}] }],
  ["null", null],
  ["nothing", undefined],
];

/** A fake that reports modes the way providers do, as the given provider. */
class ModeSession extends FakeSession {
  constructor(override readonly provider: ProviderId = "pi") {
    super({});
  }

  report(type: "session.started" | "mode.changed", native: string): void {
    // Some native names aren't part of the normalized mode union.
    const mode = native as PermissionMode;
    if (type === "session.started") this.emit({ type, mode });
    else this.emit({ type, mode });
  }
}

function makeHost(): { host: SessionHost; frames: EventFrame[] } {
  const host = new SessionHost(new FakeSession({}), limits, {}, () => undefined);
  const frames: EventFrame[] = [];
  host.attach((frame) => frames.push(frame));
  return { host, frames };
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  expect(check()).toBe(true);
}

describe("SessionHost", () => {
  it.each(pictureResults)("leaves the picture out of a tool result, live and replayed: %s", (_name, result, left) => {
    const { host, frames } = makeHost();
    const before = structuredClone(result);
    const cursor = host.lastSeq;
    const event: AgentEvent = {
      type: "tool.completed", toolId: "t", outcome: "success", result, provider: "pi", sessionId: host.id, timestamp: 1, raw: undefined,
    };
    host.receive(event);
    expect(frames.at(-1)).toMatchObject({ seq: cursor + 1, event: { type: "tool.completed", toolId: "t", outcome: "success", timestamp: 1 } });
    expect((frames.at(-1)!.event as { result: unknown }).result).toEqual(left);
    expect(host.attach(() => undefined, cursor).frames).toEqual([frames.at(-1)]);
    // The app that hosts the session goes on to use the event it passed in.
    expect((event as { result: unknown }).result).toBe(result);
    expect(result).toEqual(before);
    host.dispose();
  });

  it.each(wholeResults)("sends the rest of a tool result as it is: %s", (_name, result) => {
    const { host, frames } = makeHost();
    host.receive({ type: "tool.completed", toolId: "t", outcome: "error", result, provider: "pi", sessionId: host.id, timestamp: 1, raw: undefined });
    expect((frames.at(-1)!.event as { result: unknown }).result).toBe(result);
    host.dispose();
  });

  it("reports stream failures to the session without logging provider content", async () => {
    class BrokenStream extends ModeSession {
      override async *[Symbol.asyncIterator](): AsyncIterableIterator<AgentEvent> {
        throw new Error("private prompt echoed by the provider");
      }
    }
    const logs: string[] = [];
    const host = new SessionHost(new BrokenStream(), limits, { log: (line) => logs.push(line) }, () => undefined);
    const frames: EventFrame[] = [];
    host.attach((frame) => frames.push(frame));
    await until(() => !host.live);
    expect(JSON.stringify(frames)).toContain("private prompt");
    expect(logs).toEqual(["session event stream failed"]);
    host.dispose();
  });

  it("moves an existing subscription to a fresh agent and ignores the old pump's late events", async () => {
    const first = new ModeSession();
    const host = new SessionHost(first, limits, { permissionMode: "ask" }, () => undefined);
    const frames: EventFrame[] = [];
    host.attach((frame) => frames.push(frame));
    const next = new ModeSession("codex");
    host.prompt("one", "first");
    expect(host.handoffReady).toBe(false); // Accepted before turn.started is pumped.
    expect(() => host.rebind(next)).toThrow("finish");
    await until(() => host.handoffReady);
    const cursor = host.lastSeq;
    host.rebind(next, {
      prompt: { turnId: "two", input: "second", displayInput: "shown", options: { reasoningEffort: "high" } },
    });
    first.report("mode.changed", "full-auto");
    await first.close();
    await until(() => host.snapshot().settledTurns.length === 2);
    expect(host.session).toBe(next);
    expect(host.info()).toMatchObject({ sessionId: first.id, provider: "codex", status: "live", permissionMode: "ask" });
    expect(host.reasoningEffort).toBe("high");
    expect(host.snapshot().settledTurns).toMatchObject([
      { turnId: "one", input: "first" },
      { turnId: "two", input: "shown", handoff: { from: "pi", to: "codex" } },
    ]);
    expect(host.prompt("one", "duplicate")).toEqual({ turnId: "one", deduped: true });
    const replay = host.attach(() => undefined, cursor);
    expect(replay.frames).toEqual(frames.slice(cursor));
    expect(replay.frames[0]?.event).toMatchObject({
      type: "notice", key: "klein-context-handoff:pi:codex",
      handoff: { from: "pi", to: "codex", capabilities: next.capabilities, permissionMode: "ask" },
    });
    expect(replay.frames.every(({ sessionId, event }) => sessionId === first.id && event.sessionId === first.id)).toBe(true);
    expect(replay.frames.some(({ event }) => event.type === "session.ended" || event.type === "mode.changed")).toBe(false);
    await next.close();
    await until(() => !host.live);
    host.dispose();
  });

  it("keeps the old pump after a synchronous rejection and ignores its late failure after a switch", async () => {
    let fail!: (error: Error) => void;
    class BrokenStream extends ModeSession {
      override async *[Symbol.asyncIterator](): AsyncIterableIterator<AgentEvent> {
        await new Promise<never>((_, reject) => { fail = reject; });
      }
    }
    const original = new BrokenStream();
    const host = new SessionHost(original, limits, {}, () => undefined);
    const closed = new ModeSession("codex");
    await closed.close();
    const prompt = { turnId: "retry", input: "hello", displayInput: "hello" };
    expect(() => host.rebind(closed, { prompt })).toThrow();
    expect(host.session).toBe(original);
    expect(host.lastSeq).toBe(0);
    expect(host.hasAcceptedTurn("retry")).toBe(false);
    const fresh = new ModeSession("codex");
    host.rebind(fresh, { prompt });
    fail(new Error("old stream failed"));
    await until(() => host.snapshot().settledTurns.length === 1);
    expect(host.live).toBe(true);
    expect(host.session).toBe(fresh);
    await original.close();
    await fresh.close();
    host.dispose();
  });

  it("waits for background work and approvals and records the switch on the first actual turn", async () => {
    const original = new ModeSession();
    const next = new ModeSession("codex");
    const host = new SessionHost(original, limits, {
      externalEvents: true, id: "chat", permissionMode: "ask", model: "old", reasoningEffort: "high",
    }, () => undefined);
    const base = { provider: host.session.provider, sessionId: host.id, timestamp: Date.now(), raw: undefined };
    const subagent = { id: "job", native: true, background: true };
    host.receive({ ...base, type: "subagent.started", subagent });
    expect(host.hasBackgroundWork).toBe(true);
    expect(() => host.rebind(next)).toThrow("finish");
    host.receive({ ...base, type: "subagent.completed", subagent, outcome: "success" });
    expect(host.handoffReady).toBe(true);
    host.receive({ ...base, type: "permission.requested", request: { id: "perm", title: "Allow?", kind: "other" } });
    expect(() => host.rebind(next)).toThrow("finish");
    host.receive({ ...base, type: "permission.resolved", requestId: "perm", behavior: "deny" });
    host.rebind(next, { permissionMode: "read-only" });
    expect(host.snapshot()).toMatchObject({ sessionId: "chat", provider: "codex", permissionMode: "read-only" });
    expect(host.model).toBeUndefined();
    expect(host.reasoningEffort).toBeUndefined();
    const sent = { ...base, provider: next.provider, turnId: "first" };
    host.receive({ ...sent, type: "turn.started" }, "Hello");
    expect(() => host.rebind(original)).toThrow("finish");
    host.receive({ ...sent, type: "turn.failed", turnId: "queued", error: { message: "canceled", code: "QUEUE_CANCELED" } });
    host.receive({ ...sent, type: "turn.failed", error: { message: "failed" } });
    host.receive({ ...sent, type: "turn.started", turnId: "retry" }, "Retry");
    host.receive({ ...sent, type: "turn.failed", turnId: "retry", error: { message: "failed" } });
    expect(host.snapshot().settledTurns.map((turn) => turn.handoff)).toEqual([
      undefined, { from: "pi", to: "codex" }, undefined,
    ]);
    host.dispose();
    await original.close();
    await next.close();
  });

  it("doesn't expose injected context in the title, snapshot or replay", async () => {
    class HeldSession extends FakeSession {
      protected override async sendNative(): Promise<void> {}
      finish(): void { this.completeTurn(); }
    }
    const session = new HeldSession({});
    const host = new SessionHost(session, limits, {}, () => undefined);
    host.prompt("first", "HIDDEN Hello", undefined, "Hello");
    host.prompt("queued", "HIDDEN More", undefined, "More");
    await until(() => host.snapshot().activeTurnId === "first");
    expect(host.info().title).toBe("Hello");
    expect(host.snapshot()).toMatchObject({ activeTurnInput: "Hello", queuedTurns: [{ input: "More" }] });
    session.finish();
    await until(() => host.snapshot().activeTurnId === "queued");
    session.finish();
    await until(() => host.snapshot().settledTurns.length === 2);
    expect(JSON.stringify(host.attach(() => undefined, 0))).not.toContain("HIDDEN");
    host.dispose();
    await session.close();
  });

  it("closes the event queue of every turn it accepts, since it reads the session", async () => {
    const closed: string[] = [];
    class WatchedSession extends FakeSession {
      override prompt(input: UserInput, options?: TurnOptions): Turn {
        const turn = super.prompt(input, options);
        const events = turn[Symbol.asyncIterator]();
        const close = events.return!.bind(events);
        events.return = async () => {
          closed.push(turn.turnId);
          return close();
        };
        return turn;
      }
    }
    const host = new SessionHost(new WatchedSession({}), limits, {}, () => undefined);
    const frames: EventFrame[] = [];
    host.attach((frame) => frames.push(frame));
    host.prompt("one", "hello");
    host.prompt("two", "again");
    expect(closed).toEqual(["one", "two"]);
    await until(() => frames.filter((frame) => frame.event.type === "turn.completed").length === 2);
    host.dispose();
  });

  it("carries the prompt on turn.started frames, live and replayed", async () => {
    const { host, frames } = makeHost();
    host.prompt("turn-1", "hello from the desktop");
    await until(() => frames.some((frame) => frame.event.type === "turn.completed"));

    const started = frames.find((frame) => frame.event.type === "turn.started");
    expect(started?.input).toBe("hello from the desktop");
    expect(frames.filter((frame) => frame.input !== undefined)).toHaveLength(1);

    const replayed = host.attach(() => undefined, 0).frames;
    expect(replayed.find((frame) => frame.event.type === "turn.started")?.input).toBe(
      "hello from the desktop",
    );
    host.dispose();
  });

  it("reports when the running turn started, and forgets it once it settles", async () => {
    const { host, frames } = makeHost();
    const before = Date.now();
    host.prompt("turn-1", "slow:60");
    await until(() => frames.some((frame) => frame.event.type === "turn.started"));

    const running = host.snapshot();
    expect(running.activeTurnId).toBe("turn-1");
    expect(running.activeTurnStartedAt).toBeGreaterThanOrEqual(before);
    expect(running.activeTurnStartedAt).toBeLessThanOrEqual(Date.now());

    await until(() => frames.some((frame) => frame.event.type === "turn.completed"));
    expect(host.snapshot().activeTurnStartedAt).toBeUndefined();
    host.dispose();
  });

  it("reports the permission mode it was created with, and follows mode changes", async () => {
    const session = new ModeSession();
    const host = new SessionHost(session, limits, { permissionMode: "ask" }, () => undefined);
    const frames: EventFrame[] = [];
    host.attach((frame) => frames.push(frame));
    expect(host.snapshot().permissionMode).toBe("ask");
    expect(host.info().permissionMode).toBe("ask");

    session.report("mode.changed", "full-auto");
    await until(() => frames.some((frame) => frame.event.type === "mode.changed"));
    expect(host.snapshot().permissionMode).toBe("full-auto");
    expect(host.info().permissionMode).toBe("full-auto");
    host.dispose();
  });

  it("maps Claude's native mode names to Klein's, and ignores ones it doesn't know", async () => {
    const session = new ModeSession("claude");
    const host = new SessionHost(session, limits, {}, () => undefined);
    const frames: EventFrame[] = [];
    host.attach((frame) => frames.push(frame));

    session.report("session.started", "plan");
    await until(() => host.snapshot().permissionMode === "read-only");
    session.report("mode.changed", "acceptEdits");
    await until(() => host.snapshot().permissionMode === "accept-edits");
    session.report("mode.changed", "bypassPermissions");
    await until(() => host.snapshot().permissionMode === "full-auto");
    session.report("mode.changed", "default");
    await until(() => host.snapshot().permissionMode === "ask");
    session.report("mode.changed", "somethingNew");
    await until(() => frames.filter((frame) => frame.event.type === "mode.changed").length === 4);
    expect(host.snapshot().permissionMode).toBe("ask");
    host.dispose();
  });

  it("keeps the created mode when another provider reports a native name", async () => {
    // Cursor's system/init says "default" on every turn, whatever it was launched with.
    const session = new ModeSession("cursor");
    const host = new SessionHost(session, limits, { permissionMode: "full-auto" }, () => undefined);
    const frames: EventFrame[] = [];
    host.attach((frame) => frames.push(frame));

    session.report("session.started", "default");
    await until(() => frames.filter((frame) => frame.event.type === "session.started").length === 2);
    expect(host.snapshot().permissionMode).toBe("full-auto");
    expect(host.info().permissionMode).toBe("full-auto");
    host.dispose();
  });

  it("titles an attachment-only thread by the uploaded file's own name", async () => {
    const { host, frames } = makeHost();
    host.prompt("turn-1", [
      { type: "image", path: "/tmp/klein-uploads-Xy12ab/1a2b3c4d-Photo.jpg" },
      { type: "file", path: "C:\\Temp\\klein-uploads-Qz9\\0f0f0f0f-notes.txt" },
    ]);
    await until(() => frames.some((frame) => frame.event.type === "turn.completed"));
    expect(host.info().title).toBe("Photo.jpg notes.txt");

    // A server-side path keeps its name whole, prefix-like or not.
    const other = makeHost();
    other.host.prompt("turn-1", [{ type: "file", path: "/srv/data/deadbeef-report.csv" }]);
    expect(other.host.info().title).toBe("deadbeef-report.csv");
    host.dispose();
    other.host.dispose();
  });

  it("keeps steered prompts on activeTurnSteers and settledTurns for snapshot recovery", async () => {
    class NativeSteerSession extends FakeSession {
      #finish: (() => void) | undefined;

      protected override get steerable(): boolean {
        return true;
      }

      protected override async sendNative(_input: string | readonly unknown[], _options: unknown, _turnId: string): Promise<void> {
        // Native-steering adapters return once the prompt is dispatched, not when the turn ends.
        this.#finish = () => this.completeTurn();
      }

      protected override async steerNative(_input: string | readonly unknown[], turnId: string): Promise<void> {
        this.steerTaken(turnId);
      }

      finish(): void {
        this.#finish?.();
      }
    }
    const session = new NativeSteerSession({});
    const host = new SessionHost(session, limits, {}, () => undefined);
    const frames: EventFrame[] = [];
    host.attach((frame) => frames.push(frame));

    host.prompt("t1", "first task");
    await until(() => frames.some((frame) => frame.event.type === "turn.started" && frame.event.turnId === "t1"));
    host.prompt("t2", "actually focus on tests");
    await until(() => frames.some((frame) => frame.event.type === "turn.queued" && frame.event.turnId === "t2"));
    expect(await session.steer("t2")).toBe(true);
    await until(() => frames.some((frame) => frame.event.type === "turn.steered" && frame.event.turnId === "t2"));

    expect(frames.find((frame) => frame.event.type === "turn.steered")?.input).toBe("actually focus on tests");
    expect(host.snapshot().activeTurnSteers).toEqual([{ turnId: "t2", input: "actually focus on tests" }]);

    session.finish();
    await until(() => frames.some((frame) => frame.event.type === "turn.completed" && frame.event.turnId === "t1"));
    expect(host.snapshot().activeTurnSteers).toBeUndefined();
    expect(host.snapshot().settledTurns).toMatchObject([
      {
        turnId: "t1",
        input: "first task",
        steered: [{ turnId: "t2", input: "actually focus on tests" }],
        outcome: "completed",
      },
    ]);
    host.dispose();
  });
});
