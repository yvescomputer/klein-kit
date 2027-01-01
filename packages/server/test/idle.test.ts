import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@klein-kit/core";
import { SessionHost } from "../src/host.js";
import { FakeSession } from "./fake-provider.js";

const IDLE_MS = 30 * 60_000;

describe("closing a session nobody watches", () => {
  let host: SessionHost;
  let session: FakeSession;

  const receive = (event: Partial<AgentEvent> & { type: AgentEvent["type"] }) =>
    host.receive({ provider: "pi", sessionId: session.id, timestamp: Date.now(), ...event } as AgentEvent);
  const idle = () => vi.advanceTimersByTimeAsync(IDLE_MS + 1);

  beforeEach(() => {
    vi.useFakeTimers();
    session = new FakeSession({ provider: "pi" } as never);
    vi.spyOn(session, "close").mockResolvedValue();
    host = new SessionHost(
      session,
      { maxBufferedEvents: 10, maxSettledTurns: 10, retainClosedMs: 0, idleSessionTimeoutMs: IDLE_MS },
      { externalEvents: true },
      () => undefined,
    );
  });
  afterEach(() => {
    host.dispose();
    vi.useRealTimers();
  });

  it("closes it once there is nothing left to do", async () => {
    await idle();
    expect(session.close).toHaveBeenCalledOnce();
  });

  it("keeps it while a background command or sub-agent runs", async () => {
    receive({ type: "subagent.started", subagent: { id: "shell-1", description: "npm run dev", background: true } } as never);
    receive({ type: "turn.completed", result: { turnId: "t-1", text: "", stopReason: "completed" } } as never);
    await idle();
    expect(session.close).not.toHaveBeenCalled();
    // The clock starts when it is over, not when the turn was.
    receive({ type: "subagent.completed", subagent: { id: "shell-1" } } as never);
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    expect(session.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(session.close).toHaveBeenCalledOnce();
  });

  it("keeps it again once a swarm that rested wakes", async () => {
    const swarm = { id: "swarm-1", native: true, background: true };
    receive({ type: "subagent.started", subagent: swarm } as never);
    receive({ type: "subagent.completed", subagent: swarm } as never);
    receive({ type: "subagent.updated", subagent: swarm, state: "running" } as never);
    await idle();
    expect(session.close).not.toHaveBeenCalled();
    receive({ type: "subagent.completed", subagent: swarm } as never);
    await idle();
    expect(session.close).toHaveBeenCalledOnce();
  });

  it("keeps it while a question waits for its answer", async () => {
    receive({ type: "permission.requested", request: { id: "p", kind: "shell", title: "rm" } });
    receive({ type: "turn.completed", result: { turnId: "t-1", text: "", stopReason: "completed" } } as never);
    await idle();
    expect(session.close).not.toHaveBeenCalled();
    receive({ type: "permission.resolved", requestId: "p", behavior: "deny" });
    await idle();
    expect(session.close).toHaveBeenCalledOnce();
  });

  it("keeps an agent that set itself a time to wake up", async () => {
    receive({ type: "tool.started", tool: { id: "tool-1", name: "ScheduleWakeup", input: {} } } as never);
    receive({ type: "turn.completed", result: { turnId: "t-1", text: "", stopReason: "completed" } } as never);
    await idle();
    expect(session.close).not.toHaveBeenCalled();
  });
});
