import type { AgentEvent, AgentEventOf, AgentEventType } from "../types/events.js";

type Listener = (event: AgentEvent) => void;

/**
 * Multicast event fan-out for a session: any number of concurrent async
 * iterators (session-wide or filtered per turn) plus `on()` listeners.
 *
 * Events published while no iterator is attached (e.g. a session's startup
 * handshake, before the caller starts consuming) are buffered and replayed
 * into iterators as they attach — each buffered event is delivered to the
 * first iterator whose filter accepts it. Live events are never replayed.
 *
 * Performance characteristics:
 * - `on(type, fn)` subscriptions are indexed by event type in O(1), so high-
 *   frequency delta events never invoke listeners for unrelated event types.
 * - Snapshot arrays are cached with copy-on-write invalidation, avoiding
 *   per-publish `[...set]` allocations on steady-state streams.
 * - Iterator and pre-attach queues use an O(1) head-pointer queue instead of
 *   `Array.prototype.shift()`, avoiding O(N^2) drain under event bursts.
 */
export class EventHub {
  #typed = new Map<AgentEventType, Set<Listener>>();
  #typedSnapshots = new Map<AgentEventType, Listener[]>();
  #typedCount = 0;

  #iterators = new Set<Listener>();
  #iteratorsSnapshot: Listener[] | undefined;

  #iteratorCount = 0;
  #pending: (AgentEvent | undefined)[] = [];
  #pendingHead = 0;
  #ended = false;

  publish(event: AgentEvent): void {
    if (this.#ended) return;

    const typedSet = this.#typed.get(event.type);
    if (typedSet !== undefined && typedSet.size > 0) {
      let snap = this.#typedSnapshots.get(event.type);
      if (snap === undefined) {
        snap = [...typedSet];
        this.#typedSnapshots.set(event.type, snap);
      }
      for (let i = 0; i < snap.length; i++) snap[i]!(event);
    }

    if (this.#iterators.size > 0) {
      let snap = this.#iteratorsSnapshot;
      if (snap === undefined) {
        snap = [...this.#iterators];
        this.#iteratorsSnapshot = snap;
      }
      for (let i = 0; i < snap.length; i++) snap[i]!(event);
    }

    if (this.#iteratorCount === 0) {
      this.#pending.push(event);
      const pendingLen = this.#pending.length - this.#pendingHead;
      if (pendingLen > MAX_PENDING) {
        this.#pending[this.#pendingHead++] = undefined;
        if (this.#pendingHead >= 256 && this.#pendingHead * 2 >= this.#pending.length) {
          this.#pending = this.#pending.slice(this.#pendingHead);
          this.#pendingHead = 0;
        }
      }
    }
  }

  /** Live listeners: `on()` subscriptions plus iterators still taking events. */
  get listenerCount(): number {
    return this.#typedCount + this.#iterators.size;
  }

  /** Close the hub: all iterators finish once their queues drain. */
  end(): void {
    this.#ended = true;
    if (this.#iterators.size > 0) {
      const snap = this.#iteratorsSnapshot ?? [...this.#iterators];
      this.#iterators.clear();
      this.#iteratorsSnapshot = undefined;
      for (let i = 0; i < snap.length; i++) snap[i]!(END);
    }
    this.#typed.clear();
    this.#typedSnapshots.clear();
    this.#typedCount = 0;
  }

  on<T extends AgentEventType>(type: T, fn: (event: AgentEventOf<T>) => void): () => void {
    const listener = fn as Listener;
    let set = this.#typed.get(type);
    if (set === undefined) {
      set = new Set();
      this.#typed.set(type, set);
    }
    if (!set.has(listener)) {
      set.add(listener);
      this.#typedCount++;
      this.#typedSnapshots.delete(type);
    }
    return () => {
      const current = this.#typed.get(type);
      if (current !== undefined && current.delete(listener)) {
        this.#typedCount--;
        this.#typedSnapshots.delete(type);
        if (current.size === 0) this.#typed.delete(type);
      }
    };
  }

  /**
   * Async iterator over events, optionally filtered. Ends when the hub ends
   * or `stopWhen` returns true for a delivered event (that event is included).
   */
  iterate(options?: {
    filter?: (event: AgentEvent) => boolean;
    stopWhen?: (event: AgentEvent) => boolean;
  }): AsyncIterableIterator<AgentEvent> {
    const queue: (AgentEvent | undefined)[] = [];
    let head = 0;
    let notify: (() => void) | undefined;
    let done = this.#ended;
    const filter = options?.filter;
    const stopWhen = options?.stopWhen;

    // Claim buffered pre-attach events this iterator's filter accepts.
    if (this.#pendingHead < this.#pending.length) {
      const remaining: AgentEvent[] = [];
      for (let i = this.#pendingHead; i < this.#pending.length; i++) {
        const event = this.#pending[i]!;
        if (!done && (!filter || filter(event))) {
          queue.push(event);
          if (stopWhen?.(event)) done = true;
        } else {
          remaining.push(event);
        }
      }
      this.#pending = remaining;
      this.#pendingHead = 0;
    }
    this.#iteratorCount++;

    const listener: Listener = (event) => {
      if (done) return;
      if (event === END) {
        done = true;
      } else if (!filter || filter(event)) {
        queue.push(event);
        if (stopWhen?.(event)) done = true;
      } else {
        return;
      }
      // A finished iterator takes nothing more, so the hub lets go of it: a
      // turn nobody iterates then keeps its events alive only as long as the
      // caller keeps the iterator, not until the session ends.
      if (done && this.#iterators.delete(listener)) {
        this.#iteratorsSnapshot = undefined;
      }
      if (notify !== undefined) {
        const wake = notify;
        notify = undefined;
        wake();
      }
    };
    if (!done) {
      this.#iterators.add(listener);
      this.#iteratorsSnapshot = undefined;
    }

    let cleaned = false;
    const cleanup = () => {
      if (!cleaned) {
        cleaned = true;
        this.#iteratorCount--;
        if (this.#iterators.delete(listener)) {
          this.#iteratorsSnapshot = undefined;
        }
      }
    };

    const iterator: AsyncIterableIterator<AgentEvent> = {
      [Symbol.asyncIterator]: () => iterator,
      next: async () => {
        while (head === queue.length) {
          if (done) {
            cleanup();
            return { done: true, value: undefined };
          }
          await new Promise<void>((resolve) => {
            notify = resolve;
          });
        }
        const value = queue[head] as AgentEvent;
        queue[head++] = undefined;
        if (head === queue.length) {
          queue.length = 0;
          head = 0;
        } else if (head >= 1024 && head * 2 >= queue.length) {
          queue.splice(0, head);
          head = 0;
        }
        return { done: false, value };
      },
      return: async () => {
        // Nothing more will arrive: what it already took can still be read, then it ends.
        done = true;
        cleanup();
        notify?.();
        notify = undefined;
        return { done: true, value: undefined };
      },
    };
    return iterator;
  }
}

/** Sentinel delivered to listeners when the hub ends. */
const END = { type: "__end__" } as unknown as AgentEvent;

/** Cap on buffered pre-attach events; oldest are dropped beyond this. */
const MAX_PENDING = 1024;
