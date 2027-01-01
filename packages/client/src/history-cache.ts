import type { ListChanges, OpResult, SessionHistory } from "@klein-kit/protocol";

/** Characters of JSON kept, over all chats. */
const MAX_CHARS = 16 * 1024 * 1024;

interface Held {
  etag: string;
  messages: string[];
  items: string[] | undefined;
  size: number;
}

/**
 * The histories of chats opened lately, so that opening one again only needs
 * what is new in it. Rows are kept as JSON: whoever got them may change them.
 */
export class HistoryCache {
  readonly #held = new Map<string, Held>();
  #size = 0;

  etag(sessionId: string): string | undefined {
    return this.#held.get(sessionId)?.etag;
  }

  /** The whole history an answer stands for. Undefined when it builds on one that isn't here any more. */
  take(sessionId: string, answer: OpResult<"session.history">): SessionHistory | undefined {
    const { seq, messages, timeline, etag, changes } = answer;
    if (etag === undefined) return { seq, messages, ...(timeline ? { timeline } : {}) };
    if (!changes) {
      this.#keep(sessionId, etag, messages.map((row) => JSON.stringify(row)), timeline?.items.map((row) => JSON.stringify(row) ?? "null"));
      return { seq, messages, ...(timeline ? { timeline } : {}) };
    }
    const held = this.#held.get(sessionId);
    if (held?.etag !== changes.base) return undefined;
    const rows = apply(held.messages, changes.messages);
    const items = changes.timeline && apply(held.items ?? [], changes.timeline.items);
    this.#keep(sessionId, etag, rows, items);
    return {
      seq,
      messages: JSON.parse(`[${rows.join(",")}]`) as SessionHistory["messages"],
      ...(items && changes.timeline
        ? { timeline: { items: JSON.parse(`[${items.join(",")}]`) as unknown[], userOffset: changes.timeline.userOffset } }
        : {}),
    };
  }

  forget(sessionId: string): void {
    const held = this.#held.get(sessionId);
    if (!held) return;
    this.#held.delete(sessionId);
    this.#size -= held.size;
  }

  clear(): void {
    this.#held.clear();
    this.#size = 0;
  }

  #keep(sessionId: string, etag: string, messages: string[], items: string[] | undefined): void {
    this.forget(sessionId);
    let size = 0;
    for (const row of messages) size += row.length;
    for (const row of items ?? []) size += row.length;
    if (size > MAX_CHARS) return;
    this.#held.set(sessionId, { etag, messages, items, size });
    this.#size += size;
    for (const oldest of this.#held.keys()) {
      if (this.#size <= MAX_CHARS) break;
      this.forget(oldest);
    }
  }
}

function apply(rows: readonly string[], changes: ListChanges<unknown>): string[] {
  return changes.flatMap((change) => "keep" in change
    ? rows.slice(change.keep[0], change.keep[0] + change.keep[1])
    : change.add.map((row) => JSON.stringify(row) ?? "null"));
}
