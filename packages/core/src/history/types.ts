import { randomUUID } from "node:crypto";
import type { UnstampedEvent } from "../internal/base-session.js";
import type { AgentEvent, FileChange } from "../types/events.js";
import type { StopReason } from "../types/session.js";

/** The agents whose saved sessions can be read back. */
export type HistoryProvider = "claude" | "codex";

/** A picture or file that went with a prompt: inline bytes, or a file the agent was pointed at. */
export interface HistoryAttachment {
  kind: "image" | "file";
  /** What the user called it, when the session says. */
  name?: string;
  mediaType?: string;
  /** Base64 bytes, when the session kept the file itself. */
  data?: string;
  /** A file on this machine, when the session only kept where it was. */
  path?: string;
}

/** A passage of an earlier reply the prompt quoted, with what the user said about it. */
export interface HistoryQuote {
  text: string;
  note?: string;
}

/** What the user sent: the words they typed, and what went with them. */
export interface HistoryInput {
  text: string;
  attachments: HistoryAttachment[];
  quotes?: HistoryQuote[];
}

/**
 * One step of a session read back from the agent's own history, in order:
 * the user's prompts and the messages they sent into a running turn, and
 * between them the events the agent's live protocol would have produced,
 * stamped with the times the history recorded.
 */
export type HistoryStep =
  | ({ type: "prompt"; turnId: string; at: number } & HistoryInput)
  /** Sent while a turn ran, and taken into it. */
  | ({ type: "steer"; turnId: string; at: number } & HistoryInput)
  | { type: "event"; event: AgentEvent };

/** A whole saved session, ready to be shown as a chat and resumed. */
export interface SessionHistory {
  provider: HistoryProvider;
  /** What resuming the session takes: Claude Code's session id, Codex's thread id. */
  nativeSessionId: string;
  /** The folder the session ran in. */
  cwd: string;
  /** The session's own title, when it has one (set by the user or the agent). */
  title?: string;
  /** The model the session last ran on. */
  model?: string;
  createdAt: number;
  updatedAt: number;
  steps: HistoryStep[];
}

/** A saved session as listed, before it is read in full. */
export interface SessionSummary {
  provider: HistoryProvider;
  nativeSessionId: string;
  cwd: string;
  /** The session's own title, or its first prompt. */
  title: string;
  /** The first prompt, when the title is something else. */
  preview?: string;
  createdAt: number;
  updatedAt: number;
  model?: string;
  branch?: string;
  /** Where the session is kept on disk, when it is a file. */
  path?: string;
}

/**
 * Collects a replayed session's steps. Turns are opened and closed here, not
 * by the session that translates the history: nothing runs, so its own turn
 * bookkeeping never starts.
 */
export class HistoryRecorder {
  readonly steps: HistoryStep[] = [];
  /** When the history line being translated was written. */
  at = 0;
  #turn: { id: string; text: string; files: FileChange[]; lastAt: number } | undefined;

  constructor(readonly provider: HistoryProvider, readonly sessionId: string) {}

  get turnId(): string | undefined {
    return this.#turn?.id;
  }

  prompt(input: HistoryInput, at: number, turnId: string = randomUUID()): string {
    this.endTurn("completed");
    this.at = at;
    this.steps.push({ type: "prompt", turnId, at, ...input });
    this.#turn = { id: turnId, text: "", files: [], lastAt: at };
    this.record({ type: "turn.started", turnId });
    return turnId;
  }

  steer(input: HistoryInput, at: number): void {
    this.steps.push({ type: "steer", turnId: randomUUID(), at, ...input });
    if (this.#turn !== undefined) this.#turn.lastAt = Math.max(this.#turn.lastAt, at);
  }

  /** Close the open turn the way it ended, at the last time it was seen working unless told otherwise. */
  endTurn(stopReason: StopReason, options: { at?: number; error?: string; code?: string; raw?: unknown } = {}): void {
    const turn = this.#turn;
    if (turn === undefined) return;
    this.#turn = undefined;
    const at = this.at;
    this.at = options.at ?? turn.lastAt;
    if (stopReason === "error") {
      this.record({
        type: "turn.failed",
        turnId: turn.id,
        error: { message: options.error ?? "The turn failed", ...(options.code !== undefined ? { code: options.code } : {}) },
      });
    } else {
      this.record({
        type: "turn.completed",
        turnId: turn.id,
        result: {
          turnId: turn.id,
          text: turn.text,
          stopReason,
          filesChanged: turn.files,
          ...(options.raw !== undefined ? { raw: options.raw } : {}),
        },
      });
    }
    this.at = at;
  }

  /**
   * Stamp a translated event with the time its history line was written and
   * the turn it belongs to, and keep it, folding what that turn's result needs.
   */
  record(event: UnstampedEvent | AgentEvent): AgentEvent {
    const { turnId: own, ...rest } = event;
    const turnId = own ?? this.#turn?.id;
    const stamped = {
      ...rest,
      provider: this.provider,
      sessionId: this.sessionId,
      timestamp: this.at,
      ...(turnId !== undefined ? { turnId } : {}),
    } as AgentEvent;
    const turn = this.#turn;
    if (turn !== undefined && stamped.turnId === turn.id) {
      turn.lastAt = Math.max(turn.lastAt, this.at);
      if (stamped.type === "message.completed" && stamped.subagentId === undefined) turn.text = stamped.text;
      if (stamped.type === "file.changed") turn.files.push(...stamped.changes);
    }
    this.steps.push({ type: "event", event: stamped });
    return stamped;
  }
}

/** Milliseconds for an ISO date or epoch value, or undefined when it isn't one. */
export function timeOf(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
  if (typeof value !== "string") return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}
