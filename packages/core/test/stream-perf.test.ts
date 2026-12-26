import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { LineSplitter, TailBuffer } from "../src/internal/line-splitter.js";
import { EventHub } from "../src/internal/event-hub.js";
import { SseFrameDecoder, splitSseFrames } from "../src/providers/opencode/protocol.js";
import { PiJsonLineDecoder } from "../src/providers/pi/protocol.js";
import { applyEventToTaskState, createTaskState } from "../src/types/task-state.js";
import type { AgentEvent } from "../src/types/events.js";

function ev(partial: Partial<AgentEvent> & { type: AgentEvent["type"] }): AgentEvent {
  return { provider: "claude", sessionId: "s1", timestamp: 0, ...partial } as AgentEvent;
}

describe("LineSplitter & TailBuffer", () => {
  it("handles partial lines across many chunks, bursts, CRLF, and flush", () => {
    const splitter = new LineSplitter();
    const lines: string[] = [];
    splitter.push("hel", (l) => lines.push(l));
    splitter.push("lo\nworld\r\n", (l) => lines.push(l));
    splitter.push("a\nb\nc", (l) => lines.push(l));
    expect(lines).toEqual(["hello", "world\r", "a", "b"]);
    splitter.flush((l) => lines.push(l));
    expect(lines).toEqual(["hello", "world\r", "a", "b", "c"]);
  });

  it("collects lines with optional CR stripping without quadratic overhead", () => {
    const splitter = new LineSplitter();
    const first = splitter.pushCollect("line1\r\nline2\r", true);
    expect(first).toEqual(["line1"]);
    const second = splitter.pushCollect("\nline3\npartial", true);
    expect(second).toEqual(["line2", "line3"]);
    expect(splitter.takeRemainder(true)).toBe("partial");
    expect(splitter.takeRemainder(true)).toBeUndefined();
  });

  it("splits a 4MB line across 1,024 chunks in linear time", () => {
    const splitter = new LineSplitter();
    const chunk = "a".repeat(4_096);
    const received: string[] = [];
    const t0 = performance.now();
    splitter.push('{"data":"', (l) => received.push(l));
    for (let i = 0; i < 1_024; i++) splitter.push(chunk, (l) => received.push(l));
    splitter.push('"}\n', (l) => received.push(l));
    const elapsed = performance.now() - t0;

    expect(received).toHaveLength(1);
    expect(received[0]!.length).toBe(4_096 * 1_024 + 11);
    expect(elapsed).toBeLessThan(100);
  });

  it("PiJsonLineDecoder decodes 4MB chunked line in linear time", () => {
    const dec = new PiJsonLineDecoder();
    const chunk = Buffer.alloc(4_096, 0x78);
    const t0 = performance.now();
    dec.push(Buffer.from('{"text":"'));
    for (let i = 0; i < 1_024; i++) dec.push(chunk);
    const lines = dec.push(Buffer.from('"}\n'));
    const elapsed = performance.now() - t0;

    expect(lines).toHaveLength(1);
    expect(lines[0]!.length).toBe(4_096 * 1_024 + 11);
    expect(elapsed).toBeLessThan(100);
  });

  it("TailBuffer retains only the latest N characters across many small appends", () => {
    const tail = new TailBuffer(16);
    for (let i = 0; i < 100; i++) tail.append(`-${String(i).padStart(2, "0")}`);
    const out = tail.toString();
    expect(out.length).toBe(16);
    expect(out).toBe("4-95-96-97-98-99");

    tail.append("0123456789abcdefghij");
    expect(tail.toString()).toBe("456789abcdefghij");
    tail.clear();
    expect(tail.toString()).toBe("");
  });
});

describe("SseFrameDecoder", () => {
  it("matches splitSseFrames across split CRLF, bare CR, and multi-line data fields", () => {
    const chunks = [
      "data: first\r",
      "\n\r",
      "\n",
      "event: ignored\ndata: line1\ndata:line2\n\n",
      ": comment\rdata: bare-cr\r\r",
      "data: split",
      "-payload\n\n",
    ];

    const decoder = new SseFrameDecoder();
    const streamed: string[] = [];
    for (const chunk of chunks) streamed.push(...decoder.push(chunk));

    let pending = "";
    const reference: string[] = [];
    for (const chunk of chunks) {
      pending += chunk;
      const res = splitSseFrames(pending);
      reference.push(...res.data);
      pending = res.rest;
    }

    expect(streamed).toEqual(["first", "line1\nline2", "bare-cr", "split-payload"]);
    expect(streamed).toEqual(reference);
  });

  it("decodes a 4MB chunked SSE payload in linear time", {
    // A descheduled Windows worker can miss this wall-clock limit. Only
    // retry the timing assertion. Correctness failures remain immediate.
    retry: { count: process.platform === "win32" ? 2 : 0, condition: /Wall-clock limit/ },
  }, () => {
    const decoder = new SseFrameDecoder();
    const chunk = "b".repeat(4_096);
    const t0 = performance.now();
    expect(decoder.push("data: ")).toEqual([]);
    for (let i = 0; i < 1_024; i++) expect(decoder.push(chunk)).toEqual([]);
    const frames = decoder.push("\n\n");
    const elapsed = performance.now() - t0;

    expect(frames).toHaveLength(1);
    expect(frames[0]!.length).toBe(4_096 * 1_024);
    expect(elapsed, "Wall-clock limit").toBeLessThan(100);
  });
});

describe("EventHub performance & semantics", () => {
  it("drains 25,000 queued burst events in O(N) time and handles unsubscribe during publish", async () => {
    const hub = new EventHub();
    let deltaCalls = 0;
    let completedCalls = 0;
    const offDelta = hub.on("message.delta", () => {
      deltaCalls++;
      if (deltaCalls === 1) offOther();
    });
    const offOther = hub.on("message.delta", () => {
      deltaCalls += 1000;
    });
    hub.on("turn.completed", () => {
      completedCalls++;
    });

    const iter = hub.iterate();
    const t0 = performance.now();
    for (let i = 0; i < 25_000; i++) {
      hub.publish(ev({ type: "message.delta", text: "x" } as never));
    }
    hub.publish(ev({ type: "turn.completed" } as never));
    hub.end();

    let iterCount = 0;
    for await (const _ of iter) iterCount++;
    const elapsed = performance.now() - t0;

    offDelta();
    expect(iterCount).toBe(25_001);
    // Second listener was in the first publish's snapshot (same semantics as [...set]), then removed.
    expect(deltaCalls).toBe(25_000 + 1000);
    expect(completedCalls).toBe(1);
    expect(elapsed).toBeLessThan(250);
  });

  it("caps pre-attach pending buffer at 1024 events", async () => {
    const hub = new EventHub();
    for (let i = 0; i < 1500; i++) {
      hub.publish(ev({ type: "message.delta", text: String(i) } as never));
    }
    const iter = hub.iterate();
    hub.end();
    const seen: string[] = [];
    for await (const e of iter) {
      if (e.type === "message.delta") seen.push(e.text);
    }
    expect(seen).toHaveLength(1024);
    expect(seen[0]).toBe("476");
    expect(seen.at(-1)).toBe("1499");
  });
});

describe("TaskState indexed file changes", () => {
  it("preserves create/modify/delete precedence across 2,000 files", () => {
    const state = createTaskState("refactor");
    for (let i = 0; i < 2_000; i++) {
      applyEventToTaskState(
        state,
        ev({ type: "file.changed", changes: [{ path: `src/f${i}.ts`, kind: i % 2 === 0 ? "create" : "modify" }] } as never),
      );
    }
    // Modify after create stays create; delete overrides create.
    applyEventToTaskState(
      state,
      ev({ type: "file.changed", changes: [{ path: "src/f0.ts", kind: "modify", diff: "+a" }] } as never),
    );
    applyEventToTaskState(
      state,
      ev({ type: "file.changed", changes: [{ path: "src/f2.ts", kind: "delete" }] } as never),
    );
    expect(state.filesTouched).toHaveLength(2_000);
    expect(state.filesTouched[0]).toEqual({ path: "src/f0.ts", kind: "create", diff: "+a" });
    expect(state.filesTouched[2]).toEqual({ path: "src/f2.ts", kind: "delete" });
  });
});
