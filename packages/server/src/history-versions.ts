import { createHash } from "node:crypto";
import type { ListChanges, OpResult, SessionHistory } from "@klein-kit/protocol";

/** Rows remembered over all histories, about 40 bytes each. The ones asked for longest ago go first. */
const MAX_ROWS = 50_000;

interface Version {
  messages: string[];
  items: string[] | undefined;
}

const digest = (text: string): string => createHash("sha256").update(text).digest("base64url").slice(0, 16);

/**
 * Which rows the histories clients were given had, by their hashes, so that
 * opening a chat again sends only the rows that are new to them. Rows can go
 * from the middle too: a desktop drops old tool calls from very long chats.
 */
export class HistoryVersions {
  readonly #versions = new Map<string, Version>();
  #rows = 0;

  /** `history`, or what to change in the one `etag` names to get it. */
  answer(sessionId: string, history: SessionHistory, etag: string): OpResult<"session.history"> {
    const version: Version = {
      messages: history.messages.map((row) => digest(JSON.stringify(row))),
      items: history.timeline?.items.map((row) => digest(JSON.stringify(row) ?? "")),
    };
    const next = digest(JSON.stringify([version.messages, version.items]));
    const base = this.#versions.get(`${sessionId}\0${etag}`);
    this.#keep(`${sessionId}\0${next}`, version);
    if (!base) return { ...history, etag: next };
    const { seq, timeline } = history;
    return {
      seq,
      messages: [],
      etag: next,
      changes: {
        base: etag,
        messages: changes(base.messages, version.messages, history.messages),
        ...(timeline && version.items
          ? { timeline: { items: changes(base.items ?? [], version.items, timeline.items), userOffset: timeline.userOffset } }
          : {}),
      },
    };
  }

  #keep(key: string, version: Version): void {
    const size = ({ messages, items }: Version): number => messages.length + (items?.length ?? 0);
    const had = this.#versions.get(key);
    if (had) this.#rows -= size(had);
    this.#versions.delete(key);
    this.#versions.set(key, version);
    this.#rows += size(version);
    for (const [oldest, old] of this.#versions) {
      if (this.#rows <= MAX_ROWS) break;
      this.#versions.delete(oldest);
      this.#rows -= size(old);
    }
  }
}

/** How to put `rows`, whose hashes are `to`, together from a list with the hashes `from`. */
function changes<T>(from: readonly string[], to: readonly string[], rows: readonly T[]): ListChanges<T> {
  const places = new Map(from.map((hash, index) => [hash, index]));
  const out: ListChanges<T> = [];
  /** Where the client's list goes on after the last row taken from it. */
  let next = 0;
  for (const [index, hash] of to.entries()) {
    const place = from[next] === hash ? next : places.get(hash);
    const last = out.at(-1);
    if (place === undefined) {
      if (last && "add" in last) last.add.push(rows[index]!);
      else out.push({ add: [rows[index]!] });
      continue;
    }
    if (last && "keep" in last && place === next) last.keep[1]++;
    else out.push({ keep: [place, 1] });
    next = place + 1;
  }
  return out;
}
