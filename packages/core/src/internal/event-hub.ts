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
 */
export class EventHub {
  #listeners = new Set<Listener>();
  #iteratorCount = 0;
  #pending: AgentEvent[] = [];
  #ended = false;

  publish(event: AgentEvent): void {
    if (this.#ended) return;
    for (const listener of [...this.#listeners]) listener(event);
    if (this.#iteratorCount === 0) {
      this.#pending.push(event);
      if (this.#pending.length > MAX_PENDING) this.#pending.shift();
    }
  }

  /** Close the hub: all iterators finish once their queues drain. */
  end(): void {
    this.#ended = true;
    for (const listener of [...this.#listeners]) listener(END);
    this.#listeners.clear();
  }

  on<T extends AgentEventType>(type: T, fn: (event: AgentEventOf<T>) => void): () => void {
    const listener: Listener = (event) => {
      if (event !== END && event.type === type) fn(event as AgentEventOf<T>);
    };
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * Async iterator over events, optionally filtered. Ends when the hub ends
   * or `stopWhen` returns true for a delivered event (that event is included).
   */
  iterate(options?: {
    filter?: (event: AgentEvent) => boolean;
    stopWhen?: (event: AgentEvent) => boolean;
  }): AsyncIterableIterator<AgentEvent> {
    const queue: AgentEvent[] = [];
    let notify: (() => void) | undefined;
    let done = this.#ended;

    // Claim buffered pre-attach events this iterator's filter accepts.
    const remaining: AgentEvent[] = [];
    for (const event of this.#pending) {
      if (!done && (!options?.filter || options.filter(event))) {
        queue.push(event);
        if (options?.stopWhen?.(event)) done = true;
      } else {
        remaining.push(event);
      }
    }
    this.#pending = remaining;
    this.#iteratorCount++;

    const listener: Listener = (event) => {
      if (done) return;
      if (event === END) {
        done = true;
      } else if (!options?.filter || options.filter(event)) {
        queue.push(event);
        if (options?.stopWhen?.(event)) done = true;
      } else {
        return;
      }
      notify?.();
      notify = undefined;
    };
    this.#listeners.add(listener);

    let cleaned = false;
    const cleanup = () => {
      if (!cleaned) {
        cleaned = true;
        this.#iteratorCount--;
        this.#listeners.delete(listener);
      }
    };

    const iterator: AsyncIterableIterator<AgentEvent> = {
      [Symbol.asyncIterator]: () => iterator,
      next: async () => {
        while (queue.length === 0) {
          if (done) {
            cleanup();
            return { done: true, value: undefined };
          }
          await new Promise<void>((resolve) => {
            notify = resolve;
          });
        }
        const value = queue.shift() as AgentEvent;
        return { done: false, value };
      },
      return: async () => {
        cleanup();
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
