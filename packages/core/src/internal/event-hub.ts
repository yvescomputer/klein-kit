import type { AgentEvent, AgentEventOf, AgentEventType } from "../types/events.js";

type Listener = (event: AgentEvent) => void;

/**
 * Multicast event fan-out for a session: any number of concurrent async
 * iterators (session-wide or filtered per turn) plus `on()` listeners.
 * Iterators created after events were published do not replay them.
 */
export class EventHub {
  #listeners = new Set<Listener>();
  #ended = false;

  publish(event: AgentEvent): void {
    if (this.#ended) return;
    for (const listener of [...this.#listeners]) listener(event);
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

    const cleanup = () => this.#listeners.delete(listener);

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
