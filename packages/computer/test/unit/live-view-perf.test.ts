import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveView } from "../../src/live-view.js";
import type { LiveFrame } from "../../src/service.js";

afterEach(() => {
  vi.useRealTimers();
});

function syntheticJpeg(sizeBytes: number, seed = 1): Buffer {
  const buf = Buffer.allocUnsafe(sizeBytes);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  for (let i = 2; i < sizeBytes - 2; i++) buf[i] = (i * 131 + seed) & 0xff;
  buf[sizeBytes - 2] = 0xff;
  buf[sizeBytes - 1] = 0xd9;
  return buf;
}

async function stop(view: LiveView): Promise<void> {
  const done = view.dispose();
  await vi.advanceTimersByTimeAsync(1500);
  await done;
}

describe("LiveView deduplication & adaptive FPS", () => {
  it("deduplicates identical frames and backs off capture FPS when idle (>10x wire reduction)", async () => {
    vi.useFakeTimers();
    const staticJpeg = syntheticJpeg(60_000, 1);

    // Baseline (dedupe off, adaptive off)
    let baseSent = 0;
    let baseBytes = 0;
    const baseline = new LiveView({
      dedupe: false,
      adaptiveFps: false,
      frame: async (): Promise<LiveFrame> => {
        await new Promise((r) => setTimeout(r, 15));
        return { image: staticJpeg, width: 1280, height: 800, pointer: { x: 100, y: 100 } };
      },
      send: (_chatId, f) => {
        baseSent++;
        baseBytes += f.image.byteLength;
      },
    });
    baseline.watch({ chatId: "c1", mode: "live", width: 900 });
    await vi.advanceTimersByTimeAsync(10_000);
    await stop(baseline);

    // Optimized (default dedupe + adaptiveFps)
    let optSent = 0;
    let optBytes = 0;
    const optimized = new LiveView({
      frame: async (): Promise<LiveFrame> => {
        await new Promise((r) => setTimeout(r, 15));
        return { image: Buffer.from(staticJpeg), width: 1280, height: 800, pointer: { x: 100, y: 100 } };
      },
      send: (_chatId, f) => {
        optSent++;
        optBytes += f.image.byteLength;
      },
    });
    optimized.watch({ chatId: "c1", mode: "live", width: 900 });
    await vi.advanceTimersByTimeAsync(10_000);
    await stop(optimized);

    expect(baseSent).toBeGreaterThanOrEqual(115);
    expect(optSent).toBe(1);
    expect(optimized.stats.captured).toBeLessThan(25);
    expect(optimized.stats.skipped).toBe(optimized.stats.captured - 1);
    expect(baseBytes / optBytes).toBeGreaterThanOrEqual(100);
  });

  it("achieves >=10x wire reduction on a realistic mixed agent workload (30s: 2s motion + 28s reading/thinking)", async () => {
    vi.useFakeTimers();
    const staticJpeg = syntheticJpeg(60_000, 1);
    const startAt = Date.now();
    let tick = 0;

    let optSent = 0;
    let optBytes = 0;
    const optimized = new LiveView({
      frame: async (): Promise<LiveFrame> => {
        tick++;
        const elapsed = Date.now() - startAt;
        await new Promise((r) => setTimeout(r, 15));
        const active = (elapsed >= 0 && elapsed < 1000) || (elapsed >= 15_000 && elapsed < 16_000);
        const img = active ? syntheticJpeg(60_000, tick) : staticJpeg;
        return { image: img, width: 1280, height: 800, pointer: { x: 100, y: 100 } };
      },
      send: (_chatId, f) => {
        optSent++;
        optBytes += f.image.byteLength;
      },
    });
    optimized.watch({ chatId: "c1", mode: "live", width: 900 });
    await vi.advanceTimersByTimeAsync(30_000);
    await stop(optimized);

    // Without dedupe, 30s at 12fps = ~360 frames (~21.6 MB). With dedupe + adaptive FPS: ~20-26 frames.
    const baselineBytes = 360 * 60_000;
    expect(optSent).toBeLessThan(35);
    expect(baselineBytes / optBytes).toBeGreaterThanOrEqual(10);
  });

  it("sends immediately when pointer moves, resolution changes, visibility restores, or notifyActivity is called", async () => {
    vi.useFakeTimers();
    const img = syntheticJpeg(4096, 7);
    let pointer = { x: 10, y: 20 };
    const sent: Array<{ chatId: string; seq: number; pointer?: { x: number; y: number } }> = [];

    const view = new LiveView({
      frame: async (): Promise<LiveFrame> => {
        await new Promise((r) => setTimeout(r, 10));
        return { image: img, width: 1280, height: 800, pointer: { ...pointer } };
      },
      send: (chatId, frame, seq) => sent.push({ chatId, seq, ...(frame.pointer ? { pointer: frame.pointer } : {}) }),
    });

    view.watch({ chatId: "c1", mode: "live", width: 900 });
    await vi.advanceTimersByTimeAsync(500);
    expect(sent).toHaveLength(1);

    // Moving the pointer triggers a send even with identical image bytes.
    pointer = { x: 50, y: 60 };
    await vi.advanceTimersByTimeAsync(300);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.pointer).toEqual({ x: 50, y: 60 });

    // Let it back off to idle (1 fps).
    await vi.advanceTimersByTimeAsync(5000);
    const beforeActivity = sent.length;
    expect(beforeActivity).toBe(2);

    // notifyActivity wakes immediately and snaps back to 12fps.
    pointer = { x: 75, y: 80 };
    view.notifyActivity();
    await vi.advanceTimersByTimeAsync(30);
    expect(sent.length).toBe(3);

    // Changing width (e.g. pane resized or mode switched) resends immediately.
    view.watch({ chatId: "c1", mode: "live", width: 1200 });
    await vi.advanceTimersByTimeAsync(30);
    expect(sent.length).toBe(4);

    // Hiding and showing Klein resends immediately.
    view.setVisible(false);
    await vi.advanceTimersByTimeAsync(50);
    view.setVisible(true);
    await vi.advanceTimersByTimeAsync(30);
    expect(sent.length).toBe(5);

    await stop(view);
  });
});
