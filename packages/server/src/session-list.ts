import { createHash } from "node:crypto";
import type { SessionInfo, SessionListChanges } from "@klein-kit/protocol";

/** Versions kept: a client that was away for longer gets the whole list. */
const KEPT = 8;

/** One state of the list. Entries that didn't change are the same strings as in the version before. */
export interface ListVersion {
  etag: string;
  /** The whole list as JSON. */
  json: string;
  /** Each session as JSON, in the list's order. Not the objects: a host may hand out the same ones again, changed. */
  entries: ReadonlyMap<string, string>;
  /** An id is in it twice, so it can't be patched by id. */
  ambiguous: boolean;
}

/**
 * The lists clients were given lately, to tell them only what changed since.
 * With hundreds of chats the list is hundreds of kilobytes, and every turn
 * that starts or ends anywhere changes two or three fields in it.
 */
export class SessionLists {
  readonly #versions = new Map<string, ListVersion>();

  /** The version `sessions` is. */
  version(sessions: readonly SessionInfo[]): ListVersion {
    const last = [...this.#versions.values()].at(-1);
    const entries = new Map<string, string>();
    const parts: string[] = [];
    for (const session of sessions) {
      const json = JSON.stringify(session);
      const before = last?.entries.get(session.sessionId);
      const kept = before === json ? before : json;
      entries.set(session.sessionId, kept);
      parts.push(kept);
    }
    const json = `[${parts.join(",")}]`;
    const etag = createHash("sha256").update(json).digest("base64url").slice(0, 16);
    return this.#versions.get(etag) ?? { etag, json, entries, ambiguous: entries.size !== sessions.length };
  }

  /** Remember a version some client holds now. */
  keep(version: ListVersion): void {
    this.#versions.delete(version.etag);
    this.#versions.set(version.etag, version);
    if (this.#versions.size > KEPT) this.#versions.delete(this.#versions.keys().next().value as string);
  }

  /**
   * What to change in the list `etag` names to get `to`. Undefined when the
   * whole list has to go: that one isn't known any more, the order changed,
   * or nearly everything did.
   */
  changes(etag: string, to: ListVersion): SessionListChanges | undefined {
    const from = this.#versions.get(etag);
    if (!from || from.ambiguous || to.ambiguous) return undefined;
    const removed = [...from.entries.keys()].filter((id) => !to.entries.has(id));
    const stayed = [...from.entries.keys()].filter((id) => to.entries.has(id));
    const added: Array<[number, SessionInfo]> = [];
    const changed: NonNullable<SessionListChanges["changed"]> = [];
    let index = 0;
    let next = 0;
    for (const [sessionId, json] of to.entries) {
      const old = from.entries.get(sessionId);
      if (old === undefined) added.push([index, JSON.parse(json) as SessionInfo]);
      else if (stayed[next++] !== sessionId) return undefined;
      else if (old !== json) changed.push({ sessionId, ...patch(JSON.parse(old) as SessionInfo, JSON.parse(json) as SessionInfo) });
      index++;
    }
    const changes: SessionListChanges = {
      base: etag,
      ...(changed.length > 0 ? { changed } : {}),
      ...(added.length > 0 ? { added } : {}),
      ...(removed.length > 0 ? { removed } : {}),
    };
    return JSON.stringify(changes).length * 2 < to.json.length ? changes : undefined;
  }
}

/** The fields of `to` that differ from `from`, null for those it lacks. */
function patch(from: SessionInfo, to: SessionInfo): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  const old = from as unknown as Record<string, unknown>;
  const now = to as unknown as Record<string, unknown>;
  for (const key of new Set([...Object.keys(old), ...Object.keys(now)])) {
    if (now[key] === undefined) {
      if (old[key] !== undefined) fields[key] = null;
    } else if (JSON.stringify(old[key]) !== JSON.stringify(now[key])) fields[key] = now[key];
  }
  return fields;
}
