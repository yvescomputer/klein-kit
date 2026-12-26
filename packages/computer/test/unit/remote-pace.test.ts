import { describe, expect, it } from "vitest";
import { Pace, START_BITRATE } from "../../src/remote/pace.js";
import { RecordReader } from "../../src/remote/records.js";

/**
 * Plays a session on a clock of its own: a helper with something new to show
 * 60 times a second, and a link that carries `kbps(now)` one frame after the
 * other and takes `trip` ms there and back besides.
 */
function play(seconds: number, link: { kbps: (now: number) => number; trip: number }) {
  const pace = new Pace();
  const acks: Array<{ seq: number; at: number }> = [];
  const frames: Array<{ at: number; late: number; bitrate: number }> = [];
  const changes: Array<{ at: number; kbps: number }> = [];
  let seq = 0, free = 0, most = 0;
  for (let now = 0; now < seconds * 1000; now++) {
    while (acks[0] && acks[0].at <= now) {
      const kbps = pace.acked(acks.shift()!.seq, now);
      if (kbps !== undefined) changes.push({ at: now, kbps });
    }
    if (now % 16 !== 0 || pace.waiting >= pace.frames) continue;
    const bytes = Math.round((pace.bitrate * 1000) / 8 / 60);
    free = Math.max(free, now) + (bytes * 8) / link.kbps(now);
    pace.sent(++seq, bytes, now);
    acks.push({ seq, at: free + link.trip });
    most = Math.max(most, pace.waiting);
    frames.push({ at: now, late: free + link.trip / 2 - now, bitrate: pace.bitrate });
  }
  const from = (start: number, end = seconds) => frames.filter(({ at }) => at >= start * 1000 && at < end * 1000);
  return { pace, changes, most, from };
}

const worst = (frames: Array<{ late: number }>) => Math.max(...frames.map(({ late }) => late));

describe("Pace", () => {
  it("keeps a slow link's picture fresh and nearly full speed by lowering the bitrate", () => {
    const { pace, changes, from } = play(120, { kbps: () => 3_000, trip: 50 });
    expect(pace.bitrate).toBeLessThanOrEqual(3_000);
    expect(pace.bitrate).toBeGreaterThan(1_500);
    // Settled: hardly later than the trip itself, and 50 frames a second or more.
    expect(worst(from(5))).toBeLessThan(150);
    expect(from(5).length / 115).toBeGreaterThan(50);
    // Every change costs a keyframe, so trying for more gets rarer.
    expect(changes.length).toBeLessThan(12);
  });

  it("never builds up lag on a link that is too slow for any of it", () => {
    const { most, from } = play(20, { kbps: () => 300, trip: 100 });
    expect(most).toBeLessThanOrEqual(8);
    // One frame at the lowest bitrate takes 44 ms here.
    expect(worst(from(10))).toBeLessThan(450);
  });

  it("follows a link that gets worse, and one that recovers", () => {
    const { from } = play(70, { kbps: (now) => (now < 15_000 ? 50_000 : now < 30_000 ? 4_000 : 50_000), trip: 40 });
    expect(from(14, 15).at(-1)!.bitrate).toBeGreaterThan(START_BITRATE);
    expect(worst(from(17, 30))).toBeLessThan(150);
    expect(from(28, 30).at(-1)!.bitrate).toBeLessThanOrEqual(4_000);
    expect(from(69).at(-1)!.bitrate).toBeGreaterThan(START_BITRATE);
  });

  it("fills a long trip with frames, 8 at most, and a short one with few", () => {
    expect(play(5, { kbps: () => 100_000, trip: 80 }).most).toBe(6);
    expect(play(5, { kbps: () => 100_000, trip: 400 }).most).toBe(8);
    expect(play(5, { kbps: () => 100_000, trip: 3 }).pace.frames).toBe(2);
  });

  it("doesn't take a quiet screen for a fast link", () => {
    const pace = new Pace();
    for (let seq = 1; seq <= 200; seq++) {
      pace.sent(seq, 300, seq * 100);
      expect(pace.acked(seq, seq * 100 + 5)).toBeUndefined();
    }
    expect(pace.bitrate).toBe(START_BITRATE);
  });

  describe("on a screen where little happens", () => {
    /** Sends `frames` when the pace lets them out, over a link of `kbps` whose trip is `trip(now)` ms. */
    const send = (pace: Pace, kbps: number, trip: (now: number) => number, frames: Array<{ at: number; bytes: number }>) => {
      const acks: Array<{ seq: number; at: number }> = [];
      const changes: number[] = [];
      let seq = 0, free = 0;
      for (let now = 0; frames.length > 0 || acks.length > 0; now++) {
        while (acks[0] && acks[0].at <= now) {
          const changed = pace.acked(acks.shift()!.seq, now);
          if (changed !== undefined) changes.push(changed);
        }
        if (!frames[0] || frames[0].at > now || pace.waiting >= pace.frames) continue;
        const { bytes } = frames.shift()!;
        free = Math.max(free, now) + (bytes * 8) / kbps;
        pace.sent(++seq, bytes, now);
        acks.push({ seq, at: Math.max(free + trip(now), acks.at(-1)?.at ?? 0) });
      }
      return changes;
    };
    /** A new window: a quarter of a second's worth at once, then finer and finer. */
    const window = (at: number, kbps = START_BITRATE) =>
      [0, 80, 250, 500, 750, 1000].map((after, i) => ({ at: at + after, bytes: (kbps * 1000 * 0.25) / 8 / 3 ** Math.min(i, 3) }));
    /** The whole screen, which every session begins with, and a button that lights up under the pointer. */
    const opening = () => [...window(0), { at: 3_000, bytes: 1_000 }];

    it("knows a slow link from the first picture, so the first new window isn't late", () => {
      for (const [kbps, trip] of [[1_500, 60], [2_500, 100], [4_000, 60]] as const) {
        const pace = new Pace();
        send(pace, kbps, () => trip, opening());
        expect(pace.bitrate).toBeGreaterThan(kbps * 0.5);
        // How long a quarter of a second's worth takes; up to 1.7 s before.
        expect((pace.bitrate * 250) / kbps).toBeLessThan(400);
      }
    });

    it("doesn't take a connection that is only getting going for a slow link", () => {
      for (const trip of [10, 60, 150]) {
        const pace = new Pace();
        // Twice as much with every trip, on a link of 100 Mbit/s.
        const starting = (now: number) => (now < 1_000 ? trip * 5 : trip);
        expect(send(pace, 100_000, starting, opening())).toEqual([]);
      }
    });

    const typing = (from: number, to: number) => Array.from({ length: (to - from) / 100 }, (_, i) => ({ at: from + i * 100, bytes: 2_000 }));

    it("doesn't take a new window's large frame for a full link", () => {
      for (const [kbps, trip] of [[50_000, 10], [20_000, 40], [14_000, 60], [20_000, 150]] as const) {
        const windows = Array.from({ length: 12 }, (_, i) => window(2_000 + i * 3_000)).flat();
        expect(send(new Pace(), kbps, () => trip, windows)).toEqual([]);
      }
      // One that is too slow for them still counts.
      const slow = new Pace();
      send(slow, 4_000, () => 40, Array.from({ length: 12 }, (_, i) => window(2_000 + i * 3_000)).flat());
      expect(slow.bitrate).toBeLessThanOrEqual(4_000);
    });

    it("loses little to a moment of bad Wi-Fi while someone types, and gets it back", () => {
      const pace = new Pace();
      const trip = (now: number) => (now >= 5_000 && now < 6_000 ? 200 : 30);
      const changes = send(pace, 40_000, trip, [...typing(0, 10_000), ...[0, 5, 10].flatMap((s) => window(30_000 + s * 1_000, 6_000))]);
      expect(Math.min(...changes)).toBeGreaterThanOrEqual(START_BITRATE * 0.7);
      expect(pace.bitrate).toBeGreaterThanOrEqual(START_BITRATE);
    });
  });

  it("counts an ack for every frame up to it, and none for a frame it doesn't know", () => {
    const pace = new Pace();
    for (const seq of [0xfffffffe, 0xffffffff, 1]) pace.sent(seq, 100, 0);
    pace.acked(7, 10);
    expect(pace.waiting).toBe(3);
    pace.acked(0xffffffff, 10);
    expect(pace.waiting).toBe(1);
    pace.forget();
    expect(pace.waiting).toBe(0);
  });
});

describe("RecordReader", () => {
  const record = (kind: number, payload: string) => {
    const head = Buffer.alloc(5);
    head[0] = kind;
    head.writeUInt32BE(Buffer.byteLength(payload), 1);
    return Buffer.concat([head, Buffer.from(payload)]);
  };

  it("finds the same records however the pipe cuts them", () => {
    const stream = Buffer.concat([record(2, "{}"), record(1, "a frame"), record(2, ""), record(1, "x".repeat(300))]);
    for (let size = 1; size <= stream.length; size++) {
      const got: string[] = [];
      const reader = new RecordReader((kind, payload) => got.push(`${kind}${payload}`));
      for (let at = 0; at < stream.length; at += size) expect(reader.push(stream.subarray(at, at + size))).toBe(true);
      expect(got).toEqual(["2{}", "1a frame", "2", `1${"x".repeat(300)}`]);
    }
  });

  it("hands out what came in one piece without copying it", () => {
    const stream = record(1, "a frame");
    let payload: Buffer | undefined;
    new RecordReader((_kind, got) => (payload = got)).push(stream);
    expect(payload!.buffer).toBe(stream.buffer);
    expect(payload!.byteOffset).toBe(stream.byteOffset + 5);
  });

  it("refuses what can't be a record", () => {
    const reader = new RecordReader(() => undefined);
    expect(reader.push(Buffer.from("Segmentation fault"))).toBe(false);
    expect(new RecordReader(() => undefined).push(Buffer.from([1, 255, 255, 255, 255]))).toBe(false);
  });
});
