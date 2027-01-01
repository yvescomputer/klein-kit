import type { SessionInfo, SessionListChanges } from "@klein-kit/protocol";

/** `sessions` with `changes` made to it, which must be to this very list. Sessions that didn't change stay the same objects. */
export function applyListChanges(sessions: readonly SessionInfo[], changes: SessionListChanges): SessionInfo[] {
  const removed = new Set(changes.removed);
  const changed = new Map(changes.changed?.map((fields) => [fields.sessionId, fields]));
  const next = sessions.filter(({ sessionId }) => !removed.has(sessionId)).map((session) => {
    const fields = changed.get(session.sessionId);
    if (!fields) return session;
    return Object.fromEntries(Object.entries({ ...session, ...fields }).filter(([, value]) => value !== null)) as unknown as SessionInfo;
  });
  // In the list's order, so each index is right once those before it are in.
  for (const [index, session] of changes.added ?? []) next.splice(index, 0, session);
  return next;
}
