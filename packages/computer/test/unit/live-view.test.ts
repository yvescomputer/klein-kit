// The live view's frame pump without a compositor: frames come from a stub,
// the clock is vitest's. What it must get right is the rate (pane, thumbnail,
// none), taking frames one at a time, and saying why none come.

import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveView } from "../../src/live-view.js";
import type { LiveFrame } from "../../src/service.js";

afterEach(() => {
  vi.useRealTimers();
});

const frame = (n = 0): LiveFrame => ({ image: Buffer.from([0xff, 0xd8, n & 0xff, (n >> 8) & 0xff]), width: 1280, height: 800, pointer: { x: 5, y: 6 } });

/** Ends the pump, letting a frame still being taken finish on the fake clock. */
async function stop(view: LiveView): Promise<void> {
  const done = view.dispose();
  await vi.advanceTimersByTimeAsync(500);
  await done;
}

function pump(options: { takes?: number; fail?: () => boolean; none?: () => boolean; static?: boolean } = {}) {
  const sent: Array<{ chatId: string; seq: number; at: number }> = [];
  const asked: Array<{ chatId: string; width: number }> = [];
  const stalls: Array<[string, string | undefined]> = [];
  let inFlight = 0;
  let overlapped = false;
  let seq = 0;
  const view = new LiveView({
    frame: async (chatId, width) => {
      asked.push({ chatId, width });
      inFlight++;
      if (inFlight > 1) overlapped = true;
      await new Promise((resolve) => setTimeout(resolve, options.takes ?? 30));
      inFlight--;
      if (options.fail?.()) throw new Error("grim timed out");
      return options.none?.() ? undefined : frame(options.static ? 0 : ++seq);
    },
    send: (chatId, _frame, seq) => sent.push({ chatId, seq, at: Date.now() }),
    stalled: (chatId, reason) => stalls.push([chatId, reason]),
    why: async () => "Paused while special:scratchpad is open on your screen",
  });
  return { view, sent, asked, stalls, overlapped: () => overlapped };
}

describe("LiveView", () => {
  it("takes 12 frames a second for the open pane and one for the thumbnail, never two at once", async () => {
    vi.useFakeTimers();
    const { view, sent, asked, overlapped } = pump();
    view.watch({ chatId: "c1", mode: "live", width: 900 });
    await vi.advanceTimersByTimeAsync(3000);
    expect(sent.length).toBeGreaterThanOrEqual(35);
    expect(sent.length).toBeLessThanOrEqual(37);
    expect(asked.at(-1)).toEqual({ chatId: "c1", width: 900 });

    view.watch({ chatId: "c1", mode: "thumbnail", width: 144 });
    const before = sent.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent.length - before).toBeGreaterThanOrEqual(5);
    expect(sent.length - before).toBeLessThanOrEqual(6);
    expect(overlapped()).toBe(false);
    await stop(view);
  });

  it("lowers the rate rather than piling up when frames are slow", async () => {
    vi.useFakeTimers();
    const { view, sent, overlapped } = pump({ takes: 200 });
    view.watch({ chatId: "c1", mode: "live", width: 900 });
    await vi.advanceTimersByTimeAsync(2000);
    expect(sent.length).toBeLessThanOrEqual(10);
    expect(overlapped()).toBe(false);
    await stop(view);
  });

  it("takes nothing while Klein is hidden or nothing is watched, and starts again at once", async () => {
    vi.useFakeTimers();
    const { view, sent } = pump();
    view.watch({ chatId: "c1", mode: "live", width: 900 });
    await vi.advanceTimersByTimeAsync(500);
    view.setVisible(false);
    await vi.advanceTimersByTimeAsync(100);
    const hidden = sent.length;
    await vi.advanceTimersByTimeAsync(3000);
    expect(sent.length).toBe(hidden);
    expect(view.running).toBe(false);
    view.setVisible(true);
    await vi.advanceTimersByTimeAsync(40);
    expect(sent.length).toBe(hidden + 1);
    view.watch(undefined);
    await vi.advanceTimersByTimeAsync(100);
    const unwatched = sent.length;
    await vi.advanceTimersByTimeAsync(2000);
    expect(sent.length).toBe(unwatched);
    await stop(view);
  });

  it("switches from the thumbnail's rate to the pane's without waiting out the second", async () => {
    vi.useFakeTimers();
    const { view, sent } = pump();
    view.watch({ chatId: "c1", mode: "thumbnail", width: 144 });
    await vi.advanceTimersByTimeAsync(100);
    expect(sent).toHaveLength(1);
    view.watch({ chatId: "c2", mode: "live", width: 900 });
    await vi.advanceTimersByTimeAsync(40);
    expect(sent.at(-1)).toMatchObject({ chatId: "c2" });
    await stop(view);
  });

  it("says once why frames stopped, and once that they came back", async () => {
    vi.useFakeTimers();
    let failing = true;
    const { view, stalls, sent } = pump({ fail: () => failing });
    view.watch({ chatId: "c1", mode: "live", width: 900 });
    await vi.advanceTimersByTimeAsync(3500);
    expect(stalls).toEqual([["c1", "Paused while special:scratchpad is open on your screen"]]);
    expect(sent).toHaveLength(0);
    failing = false;
    await vi.advanceTimersByTimeAsync(1100);
    expect(stalls).toEqual([
      ["c1", "Paused while special:scratchpad is open on your screen"],
      ["c1", undefined],
    ]);
    expect(sent.length).toBeGreaterThan(0);
    await stop(view);
  });

  it("waits a second between tries while the chat has no desktop", async () => {
    vi.useFakeTimers();
    const { view, asked, sent } = pump({ none: () => true });
    view.watch({ chatId: "c1", mode: "live", width: 900 });
    await vi.advanceTimersByTimeAsync(3050);
    expect(sent).toHaveLength(0);
    expect(asked.length).toBeLessThanOrEqual(4);
    await stop(view);
  });
});
