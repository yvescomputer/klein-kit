// How much video may be on its way, and how good it may be. Both come from
// one thing: how long after a frame left its ack came back.

/** kbit/s. */
export const START_BITRATE = 10_000;
const MIN_BITRATE = 800;
const MAX_BITRATE = 40_000;

const MIN_FRAMES = 2;
const MAX_FRAMES = 8;

/** Extra delay, ms, that says frames queue up somewhere, and that says they don't. */
const QUEUED = 35;
const CLEAR = 20;
/** The round trip without a queue is the shortest seen in this long, ms. */
const BASE_WINDOW = 30_000;
/** A new bitrate means a new encoder and a keyframe on Linux: not often, and only for something. */
const LOWER_EVERY = 1_000;
const RAISE_EVERY = 4_000;
/** How long to believe a link that turned out full; twice as long each time trying more fails. */
const FULL_FOR = 15_000;
const FULL_FOR_MOST = 4 * 60_000;
/** Sizes as ms of video at the bitrate: less than this on its way says little about the link, and one frame this large a lot. */
const LITTLE = 10;
const LARGE = 50;
/** What TCP sends before it has heard back, bytes. It doubles with every round trip. */
const FIRST_WINDOW = 14_600;

interface Sent {
  seq: number;
  at: number;
  bytes: number;
  /** What had been delivered when it left, and when that was. */
  delivered: number;
  deliveredAt: number;
}

export class Pace {
  #sent: Sent[] = [];
  #delivered = 0;
  #deliveredAt = 0;
  /** Shortest round trips, one per third of the window. */
  #bases: Array<{ since: number; rtt: number }> = [];
  #rtt = 0;
  /** One entry per ack of the last two seconds. */
  #rates: Array<{
    at: number;
    /** kbit/s that arrived while the frame was on its way, and how many bytes that were. */
    kbps: number;
    load: number;
    /** Acknowledged now. */
    bytes: number;
    /** The frame itself, and the least kbit/s the link must have for it to have come that soon. */
    size: number;
    carried: number;
  }> = [];
  /** The first large frame, until a little one by itself shows what the trip alone takes; then it says how fast the link is. */
  #first: { bytes: number; rtt: number } | "measured" | undefined;
  #queuedSince: number | undefined;
  #changedAt = 0;
  #raisedAt = -Infinity;
  #fullUntil = 0;
  #fullFor = FULL_FOR;
  bitrate = START_BITRATE;
  fps = 60;

  /** Frames sent and not acknowledged. */
  get waiting(): number {
    return this.#sent.length;
  }

  /** How many frames may be on their way at once: about a round trip's worth. */
  get frames(): number {
    const trip = Math.ceil((this.#base() ?? 0) / (1000 / this.fps)) + 1;
    return Math.min(MAX_FRAMES, Math.max(MIN_FRAMES, trip));
  }

  sent(seq: number, bytes: number, now: number): void {
    if (this.#sent.length === 0) this.#deliveredAt = now;
    this.#sent.push({ seq, at: now, bytes, delivered: this.#delivered, deliveredAt: this.#deliveredAt });
  }

  /** The new bitrate when it should change. An ack stands for every frame up to it. */
  acked(seq: number, now: number): number | undefined {
    const index = this.#sent.findIndex((frame) => frame.seq === seq);
    if (index < 0) return undefined;
    const done = this.#sent.splice(0, index + 1);
    const frame = done.at(-1)!;
    for (const one of done) this.#delivered += one.bytes;
    this.#deliveredAt = now;
    const rtt = now - frame.at;
    this.#rtt = this.#rtt === 0 ? rtt : this.#rtt * 0.8 + rtt * 0.2;
    const last = this.#bases.at(-1);
    if (!last || now - last.since > BASE_WINDOW / 3) this.#bases = [...this.#bases.slice(-2), { since: now, rtt }];
    else last.rtt = Math.min(last.rtt, rtt);
    const load = this.#delivered - frame.delivered;
    const late = rtt - this.#base()!;
    this.#rates.push({
      at: now, kbps: (load * 8) / Math.max(1, now - frame.deliveredAt), load,
      bytes: done.reduce((sum, one) => sum + one.bytes, 0), size: frame.bytes, carried: (frame.bytes * 8) / Math.max(1, late),
    });
    while (this.#rates[0]!.at < now - 2_000) this.#rates.shift();
    return this.#measureFirst(frame.bytes, load, rtt, now) ?? this.#adapt(now, late);
  }

  /** So that a slow link doesn't have to meet its first new window to be found out. */
  #measureFirst(size: number, load: number, rtt: number, now: number): number | undefined {
    if (this.#first === "measured") return undefined;
    if (!this.#first) {
      if ((size * 8) / this.bitrate >= LARGE) this.#first = { bytes: size, rtt };
      return undefined;
    }
    if ((load * 8) / this.bitrate >= LITTLE) return undefined;
    const { bytes, rtt: took } = this.#first;
    this.#first = "measured";
    const trip = this.#base()!;
    // A new connection takes some trips to get going, however fast the link.
    const kbps = (bytes * 8) / Math.max(1, took - trip * (1 + Math.log2(1 + bytes / FIRST_WINDOW)));
    return kbps < this.bitrate ? this.#change(kbps * 0.8, now) : undefined;
  }

  /** Forgets what is on its way: the viewer lost it, or went away. */
  forget(): void {
    this.#sent = [];
    this.#queuedSince = undefined;
  }

  #base(): number | undefined {
    return this.#bases.length > 0 ? Math.min(...this.#bases.map(({ rtt }) => rtt)) : undefined;
  }

  #adapt(now: number, late: number): number | undefined {
    if (this.#changedAt === 0) this.#changedAt = now;
    const video = (bytes: number) => (bytes * 8) / this.bitrate;
    const span = now - this.#rates[0]!.at;
    const busy = span > 1_000 && video(this.#rates.reduce((sum, { bytes }) => sum + bytes, 0)) > span * 0.6;
    const queue = this.#rtt - this.#base()!;
    if (queue <= QUEUED) this.#queuedSince = undefined;
    else {
      this.#queuedSince ??= now;
      if (now - this.#queuedSince < 300 || now - this.#changedAt < LOWER_EVERY) return undefined;
      // Only the last moment counts: before it, the link may have been a better one.
      const lately = this.#rates.filter(({ at }) => at > now - 400);
      if (!busy) {
        // A new window is one large frame, and takes a while on a link that is fast enough. How long says how fast it is.
        const large = lately.filter(({ size }) => video(size) >= LARGE);
        if (large.length > 0 ? large.some(({ carried }) => carried >= this.bitrate) : late <= CLEAR) return undefined;
      }
      this.#fullFor = now - this.#raisedAt < 2 * RAISE_EVERY ? Math.min(FULL_FOR_MOST, this.#fullFor * 2) : this.#fullUntil > now ? this.#fullFor : FULL_FOR;
      this.#fullUntil = now + this.#fullFor;
      this.#raisedAt = -Infinity;
      // What a still screen or a typed letter takes says nothing about what the link could: then one step at a time.
      const measured = lately.filter(({ load }) => video(load) >= LITTLE);
      const managed = measured.length > 0 ? Math.max(...measured.map(({ kbps }) => kbps)) : Infinity;
      return this.#change(Math.min(this.bitrate * 0.85, managed * 0.8), now);
    }
    if (queue > CLEAR || now < this.#fullUntil || now - this.#changedAt < RAISE_EVERY) return undefined;
    // A quiet screen says nothing about what the link could carry. But one
    // large frame that came quickly does, and gives back what a bad moment took.
    const proven = this.bitrate < START_BITRATE && this.#rates.some(({ size, carried }) => video(size) >= LARGE && carried > this.bitrate * 2);
    if (!busy && !proven) return undefined;
    this.#raisedAt = now;
    return this.#change(this.bitrate * 1.4, now);
  }

  #change(to: number, now: number): number | undefined {
    const next = Math.round(Math.min(MAX_BITRATE, Math.max(MIN_BITRATE, to)) / 100) * 100;
    if (next === this.bitrate) return undefined;
    this.#changedAt = now;
    this.#queuedSince = undefined;
    return (this.bitrate = next);
  }
}
