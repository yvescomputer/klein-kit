import type { AgentEvent, ProviderId, Usage, UserInput } from "@klein-kit/core";
import type { BatchedEventItem, CompactAgentEvent, EventBatchFrame, EventFrame } from "@klein-kit/protocol";

export const DEFAULT_BATCH_WINDOW_MS = 8;
export const MAX_BATCH_WINDOW_MS = 250;
const MAX_PENDING_CHARS = 64 * 1024;
const MAX_PENDING_ITEMS = 256;

/**
 * Strip the untouched native `raw` payload from an event before it crosses
 * the wire. Returns the original object untouched when `raw` is already absent
 * (zero allocation on the hot path).
 */
export function stripWireRaw(event: AgentEvent): AgentEvent {
  if (event.raw === undefined) return event;
  const { raw: _raw, ...rest } = event;
  return rest as AgentEvent;
}

/** A picture or file in base64 is longer than this; ids, keys and hashes aren't. */
const MIN_DATA_CHARS = 4096;

function isData(text: string): boolean {
  if (text.length < MIN_DATA_CHARS) return false;
  const url = text.startsWith("data:") ? text.indexOf(";base64,") : -1;
  return !/[^A-Za-z0-9+/=_-]/.test(url < 0 ? text : text.slice(url + ";base64,".length));
}

/** `value` with "" for each picture or file in it: `value` itself when there is none, else a copy of what changed. */
function withoutData(value: unknown): unknown {
  if (typeof value === "string") return isData(value) ? "" : value;
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    let copy: unknown[] | undefined;
    for (let i = 0; i < value.length; i++) {
      const next = withoutData(value[i]);
      if (next !== value[i]) (copy ??= value.slice())[i] = next;
    }
    return copy ?? value;
  }
  const record = value as Record<string, unknown>;
  let copy: Record<string, unknown> | undefined;
  for (const key of Object.keys(record)) {
    // An edit's `changes` are what clients draw its diff from.
    if (key === "changes") continue;
    const next = withoutData(record[key]);
    if (next !== record[key]) (copy ??= { ...record })[key] = next;
  }
  return copy ?? record;
}

/**
 * Empty the pictures and files (screenshots, an image or PDF it read) out of
 * a tool's native result before it is kept for replay and crosses the wire.
 * No Klein client reads them, and they can be most of a session's bytes.
 * Never changes `event`: an embedding app still uses it.
 */
export function stripResultData(event: AgentEvent): AgentEvent {
  if (event.type !== "tool.completed" || event.result === undefined) return event;
  const result = withoutData(event.result);
  return result === event.result ? event : { ...event, result };
}

/**
 * Omit `sessionId` and `provider` (plus `raw`) from an event carried inside
 * an {@link EventBatchFrame} when the client negotiated `"compact-events"`.
 */
function compactWireEvent(event: AgentEvent): CompactAgentEvent {
  const { sessionId: _sessionId, provider: _provider, raw: _raw, ...rest } = event;
  return rest as CompactAgentEvent;
}

function isCoalescable(event: AgentEvent): boolean {
  switch (event.type) {
    case "message.delta":
    case "reasoning.delta":
    case "tool.output":
    case "usage.updated":
    case "turn.diff":
    case "checklist.updated":
      return true;
    default:
      return false;
  }
}

interface PendingEntry {
  firstSeq: number;
  lastSeq: number;
  event: AgentEvent;
  input: UserInput | undefined;
  /** Accumulated text/chunk pieces for O(N) coalescing without quadratic string copies. */
  chunks: string[] | undefined;
}

function tryCoalesce(prev: PendingEntry, next: EventFrame): number | undefined {
  if (prev.input !== undefined || next.input !== undefined) return undefined;
  const a = prev.event;
  const b = next.event;
  if (a.type !== b.type || a.turnId !== b.turnId || a.subagentId !== b.subagentId || a.provider !== b.provider) {
    return undefined;
  }
  switch (a.type) {
    case "message.delta": {
      const nextText = (b as Extract<AgentEvent, { type: "message.delta" }>).text;
      if (prev.chunks === undefined) prev.chunks = [a.text, nextText];
      else prev.chunks.push(nextText);
      prev.lastSeq = next.seq;
      prev.event = { ...a, timestamp: b.timestamp };
      return nextText.length;
    }
    case "reasoning.delta": {
      const nextText = (b as Extract<AgentEvent, { type: "reasoning.delta" }>).text;
      if (prev.chunks === undefined) prev.chunks = [a.text, nextText];
      else prev.chunks.push(nextText);
      prev.lastSeq = next.seq;
      prev.event = { ...a, timestamp: b.timestamp };
      return nextText.length;
    }
    case "tool.output": {
      const nb = b as Extract<AgentEvent, { type: "tool.output" }>;
      if (a.toolId !== nb.toolId) return undefined;
      if (prev.chunks === undefined) prev.chunks = [a.chunk, nb.chunk];
      else prev.chunks.push(nb.chunk);
      prev.lastSeq = next.seq;
      prev.event = { ...a, timestamp: nb.timestamp };
      return nb.chunk.length;
    }
    case "usage.updated": {
      const nb = b as Extract<AgentEvent, { type: "usage.updated" }>;
      const merged: Usage = { ...a.usage, ...nb.usage };
      prev.lastSeq = next.seq;
      prev.event = { ...nb, usage: merged };
      return 0;
    }
    case "turn.diff": {
      const nb = b as Extract<AgentEvent, { type: "turn.diff" }>;
      prev.lastSeq = next.seq;
      prev.event = nb;
      return nb.diff.length - a.diff.length;
    }
    case "checklist.updated": {
      const nb = b as Extract<AgentEvent, { type: "checklist.updated" }>;
      if (a.source !== nb.source) return undefined;
      prev.lastSeq = next.seq;
      prev.event = nb;
      return 0;
    }
    default:
      return undefined;
  }
}

function materialize(entry: PendingEntry, compact: boolean): BatchedEventItem {
  let event = entry.event;
  if (entry.chunks !== undefined) {
    const joined = entry.chunks.join("");
    if (event.type === "message.delta" || event.type === "reasoning.delta") {
      event = { ...event, text: joined };
    } else if (event.type === "tool.output") {
      event = { ...event, chunk: joined };
    }
  }
  const wireEvent = compact ? compactWireEvent(event) : stripWireRaw(event);
  return {
    seq: entry.lastSeq,
    ...(entry.firstSeq < entry.lastSeq ? { firstSeq: entry.firstSeq } : {}),
    event: wireEvent,
    ...(entry.input !== undefined ? { input: entry.input } : {}),
  };
}

function entryCharWeight(event: AgentEvent): number {
  switch (event.type) {
    case "message.delta":
    case "reasoning.delta":
      return event.text.length;
    case "tool.output":
      return event.chunk.length;
    case "turn.diff":
      return event.diff.length;
    default:
      return 0;
  }
}

/**
 * Coalesce an ordered sequence of frames for one session into an array of
 * {@link BatchedEventItem}s, preserving exact `[firstSeq..seq]` ranges.
 */
export function coalesceSessionFrames(
  frames: readonly EventFrame[],
  compact: boolean,
): BatchedEventItem[] {
  const entries: PendingEntry[] = [];
  for (const frame of frames) {
    const clean = stripWireRaw(frame.event);
    const cleanFrame = clean === frame.event ? frame : { ...frame, event: clean };
    const last = entries[entries.length - 1];
    if (last !== undefined && tryCoalesce(last, cleanFrame) !== undefined) continue;
    entries.push({
      firstSeq: frame.seq,
      lastSeq: frame.seq,
      event: clean,
      input: frame.input,
      chunks: undefined,
    });
  }
  return entries.map((entry) => materialize(entry, compact));
}

function isLeadingEdgeDelta(event: AgentEvent): boolean {
  return event.type === "message.delta" || event.type === "reasoning.delta";
}

interface SessionLeadingState {
  lastDeltaFlushAt: number;
  awaitingFirstMessage: boolean;
  awaitingFirstReasoning: boolean;
}

interface SessionQueue {
  provider: ProviderId;
  entries: PendingEntry[];
  bufferedChars: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  microtaskScheduled: boolean;
}

/**
 * Per-connection event batcher & delta coalescer.
 *
 * When `"event-batch"` is inactive (older clients), frames pass through as
 * individual `t: "evt"` frames with zero buffering. When active, the first
 * streaming delta of a turn (or any delta after an idle gap >= `windowMs`)
 * flushes immediately with 0 ms hold for minimal TTFT, while consecutive
 * back-to-back deltas are coalesced within `windowMs` (default 8 ms) and sent
 * in `t: "evts"` frames. Urgent/lifecycle events always flush immediately.
 */
export class ConnectionEventBatcher {
  #enabled = false;
  #compact = false;
  #windowMs = DEFAULT_BATCH_WINDOW_MS;
  #queues = new Map<string, SessionQueue>();
  #leading = new Map<string, SessionLeadingState>();
  #disposed = false;
  readonly #send: (frame: EventFrame | EventBatchFrame) => void;

  constructor(send: (frame: EventFrame | EventBatchFrame) => void) {
    this.#send = send;
  }

  configure(options: { enabled: boolean; compact: boolean; windowMs?: number }): void {
    this.#enabled = options.enabled;
    this.#compact = options.compact;
    if (options.windowMs !== undefined) {
      this.#windowMs = Math.max(0, Math.min(MAX_BATCH_WINDOW_MS, Math.round(options.windowMs)));
    }
  }

  get enabled(): boolean {
    return this.#enabled;
  }

  get compact(): boolean {
    return this.#compact;
  }

  get windowMs(): number {
    return this.#windowMs;
  }

  /** Push one live session event frame. */
  push(frame: EventFrame): void {
    if (this.#disposed) return;
    if (!this.#enabled) {
      const clean = stripWireRaw(frame.event);
      this.#send(clean === frame.event ? frame : { ...frame, event: clean });
      return;
    }

    const clean = stripWireRaw(frame.event);
    const cleanFrame = clean === frame.event ? frame : { ...frame, event: clean };
    const leadingState = this.#leadingState(frame.sessionId);
    if (clean.type === "turn.started") {
      leadingState.awaitingFirstMessage = true;
      leadingState.awaitingFirstReasoning = true;
      leadingState.lastDeltaFlushAt = 0;
    } else if (clean.type === "turn.completed" || clean.type === "turn.failed") {
      leadingState.awaitingFirstMessage = false;
      leadingState.awaitingFirstReasoning = false;
      leadingState.lastDeltaFlushAt = 0;
    }

    let queue = this.#queues.get(frame.sessionId);
    if (queue && queue.provider !== clean.provider) {
      this.flushSession(frame.sessionId);
      queue = undefined;
    }
    if (queue === undefined) {
      queue = {
        provider: clean.provider,
        entries: [],
        bufferedChars: 0,
        timer: undefined,
        microtaskScheduled: false,
      };
      this.#queues.set(frame.sessionId, queue);
    }

    const last = queue.entries[queue.entries.length - 1];
    const added = last !== undefined ? tryCoalesce(last, cleanFrame) : undefined;
    if (added !== undefined) {
      queue.bufferedChars += added;
    } else {
      queue.entries.push({
        firstSeq: frame.seq,
        lastSeq: frame.seq,
        event: clean,
        input: frame.input,
        chunks: undefined,
      });
      queue.bufferedChars += entryCharWeight(clean);
    }

    let flushLeadingEdge = false;
    if (added === undefined && queue.entries.length === 1 && isLeadingEdgeDelta(clean)) {
      const idleElapsed =
        leadingState.lastDeltaFlushAt === 0 ||
        (this.#windowMs > 0 && Date.now() - leadingState.lastDeltaFlushAt >= this.#windowMs);
      if (clean.type === "message.delta" && (leadingState.awaitingFirstMessage || idleElapsed)) {
        leadingState.awaitingFirstMessage = false;
        flushLeadingEdge = true;
      } else if (clean.type === "reasoning.delta" && (leadingState.awaitingFirstReasoning || idleElapsed)) {
        leadingState.awaitingFirstReasoning = false;
        flushLeadingEdge = true;
      }
    }

    if (
      flushLeadingEdge ||
      !isCoalescable(clean) ||
      queue.bufferedChars >= MAX_PENDING_CHARS ||
      queue.entries.length >= MAX_PENDING_ITEMS
    ) {
      this.flushSession(frame.sessionId);
      if (clean.type === "session.ended") this.#leading.delete(frame.sessionId);
      return;
    }

    this.#scheduleFlush(frame.sessionId, queue);
  }

  /** Flush a batch of replay/held frames immediately after an attach reply. */
  pushReplay(frames: readonly EventFrame[]): void {
    if (this.#disposed || frames.length === 0) return;
    if (!this.#enabled) {
      for (const frame of frames) {
        const clean = stripWireRaw(frame.event);
        this.#send(clean === frame.event ? frame : { ...frame, event: clean });
      }
      return;
    }

    // Mirror turn & leading-edge delta state from replayed/held frames so a
    // create-with-prompt or resume that already emitted turn.started (and/or a
    // brief reasoning burst) still flushes the first live message.delta at 0ms.
    const now = Date.now();
    for (const frame of frames) {
      const event = frame.event;
      if (event.type === "session.ended") {
        this.#leading.delete(frame.sessionId);
        continue;
      }
      const state = this.#leadingState(frame.sessionId);
      if (event.type === "turn.started") {
        state.awaitingFirstMessage = true;
        state.awaitingFirstReasoning = true;
        state.lastDeltaFlushAt = 0;
      } else if (event.type === "reasoning.delta") {
        state.awaitingFirstReasoning = false;
        state.lastDeltaFlushAt = now;
      } else if (event.type === "message.delta") {
        state.awaitingFirstMessage = false;
        state.lastDeltaFlushAt = now;
      } else if (event.type === "turn.completed" || event.type === "turn.failed") {
        state.awaitingFirstMessage = false;
        state.awaitingFirstReasoning = false;
        state.lastDeltaFlushAt = 0;
      }
    }

    // Compact events inherit the batch's provider. A replay may cross
    // several handoffs, including a switch back to the original agent.
    for (let start = 0; start < frames.length;) {
      const { sessionId, event: { provider } } = frames[start]!;
      let end = start + 1;
      while (end < frames.length && frames[end]!.event.provider === provider) end++;
      const group = start === 0 && end === frames.length ? frames : frames.slice(start, end);
      const items = coalesceSessionFrames(group, this.#compact);
      for (let offset = 0; offset < items.length; offset += MAX_PENDING_ITEMS) {
        const slice = items.slice(offset, offset + MAX_PENDING_ITEMS);
        this.#send({ t: "evts", sessionId, provider, events: slice });
      }
      start = end;
    }
  }

  /** Immediately flush any buffered events for `sessionId`. */
  flushSession(sessionId: string): void {
    const queue = this.#queues.get(sessionId);
    if (queue === undefined) return;
    if (queue.timer !== undefined) {
      clearTimeout(queue.timer);
      queue.timer = undefined;
    }
    queue.microtaskScheduled = false;
    if (queue.entries.length === 0) {
      this.#queues.delete(sessionId);
      return;
    }
    const entries = queue.entries.splice(0);
    const provider = queue.provider;
    queue.bufferedChars = 0;
    this.#queues.delete(sessionId);
    if (this.#disposed) return;

    if (entries.some((entry) => isLeadingEdgeDelta(entry.event))) {
      this.#leadingState(sessionId).lastDeltaFlushAt = Date.now();
    }

    const events = entries.map((entry) => materialize(entry, this.#compact));
    this.#send({
      t: "evts",
      sessionId,
      provider,
      events,
    });
  }

  /** Cancel all pending timers and drop queued batches (on socket close). */
  dispose(): void {
    this.#disposed = true;
    for (const queue of this.#queues.values()) {
      if (queue.timer !== undefined) clearTimeout(queue.timer);
    }
    this.#queues.clear();
    this.#leading.clear();
  }

  #leadingState(sessionId: string): SessionLeadingState {
    let state = this.#leading.get(sessionId);
    if (state === undefined) {
      state = { lastDeltaFlushAt: 0, awaitingFirstMessage: false, awaitingFirstReasoning: false };
      this.#leading.set(sessionId, state);
    }
    return state;
  }

  #scheduleFlush(sessionId: string, queue: SessionQueue): void {
    if (this.#windowMs === 0) {
      if (queue.microtaskScheduled) return;
      queue.microtaskScheduled = true;
      queueMicrotask(() => {
        if (!this.#disposed) this.flushSession(sessionId);
      });
      return;
    }
    if (queue.timer !== undefined) return;
    queue.timer = setTimeout(() => {
      queue.timer = undefined;
      if (!this.#disposed) this.flushSession(sessionId);
    }, this.#windowMs);
    queue.timer.unref?.();
  }
}
