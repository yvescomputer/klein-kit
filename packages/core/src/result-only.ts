import type { Turn, TurnResult } from "./types/session.js";

/**
 * The result of a turn whose own events nobody will iterate, because they are
 * read from the session or not needed. A turn queues its events for whoever
 * iterates it, however late, so an unread one keeps every tool output in
 * memory until it ends. This closes that queue; the session's iterators and
 * `on()` listeners still get everything.
 */
export function resultOnly(turn: Turn): Promise<TurnResult> {
  void turn[Symbol.asyncIterator]?.().return?.().catch(() => undefined);
  return Promise.resolve(turn);
}
