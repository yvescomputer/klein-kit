import { open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SubagentInfo } from "../../types/events.js";
import {
  isRecord,
  managedSubagentKill,
  str,
  subagentInfoFromInput,
  toolInvocationFromTranscript,
  type AcpRecord,
  type LaunchedSubagent,
  type TranslatedEmit,
} from "./protocol.js";
import { JsonLinesTail } from "../../internal/transcript.js";
import { parsePost, SwarmRosterFile, swarmDir, WorkerRun, type SwarmMember, type SwarmPost } from "./swarm.js";

/** Default cadence for tailing Antigravity parent/child transcripts while subagents run. */
const DEFAULT_POLL_MS = 350;

/**
 * How long a swarm is still before it counts as done. A post wakes a worker a
 * moment before the worker's transcript says so.
 */
const DEFAULT_SWARM_REST_MS = 3000;

/** Tools that spawn a background Antigravity subagent with its own transcript. */
const SUBAGENT_TOOLS = new Set(["invoke_subagent", "start_subagent"]);

/** Incremental byte-slice reader for `transcript.jsonl`, injectable for tests. */
export interface TranscriptReader {
  size(path: string): Promise<number | undefined>;
  readFrom(path: string, offset: number): Promise<{ bytes: Buffer; nextOffset: number } | undefined>;
}

export const defaultTranscriptReader: TranscriptReader = {
  async size(path: string): Promise<number | undefined> {
    try {
      return (await stat(path)).size;
    } catch {
      return undefined;
    }
  },
  async readFrom(path: string, offset: number): Promise<{ bytes: Buffer; nextOffset: number } | undefined> {
    let info;
    try {
      info = await stat(path);
    } catch {
      return undefined;
    }
    if (info.size <= offset) return undefined;
    const length = info.size - offset;
    const handle = await open(path, "r");
    try {
      const buffer = Buffer.allocUnsafe(length);
      let readTotal = 0;
      while (readTotal < length) {
        const { bytesRead } = await handle.read(buffer, readTotal, length - readTotal, offset + readTotal);
        if (bytesRead === 0) break;
        readTotal += bytesRead;
      }
      if (readTotal === 0) return undefined;
      return { bytes: buffer.subarray(0, readTotal), nextOffset: offset + readTotal };
    } finally {
      await handle.close();
    }
  },
};

/** Locate Antigravity's `brain/` directory, honoring `ANTIGRAVITY_APP_DATA_DIR`. */
export function antigravityBrainDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env["ANTIGRAVITY_APP_DATA_DIR"]?.trim();
  if (configured) {
    return basename(configured) === "brain" ? configured : join(configured, "brain");
  }
  return join(homedir(), ".gemini", "antigravity-cli", "brain");
}

export function transcriptPathFor(brainDir: string, conversationId: string): string {
  return join(brainDir, conversationId, ".system_generated", "logs", "transcript.jsonl");
}

/**
 * Antigravity writes tool call arguments in `transcript.jsonl` as a map of
 * JSON-encoded strings (e.g. `{ Path: "\"/work/a.ts\"", StartLine: "1" }`).
 * Unwrap each entry back into its native value, falling back to the raw string.
 */
export function parseTranscriptArgs(raw: unknown): AcpRecord {
  if (!isRecord(raw)) return {};
  const out: AcpRecord = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "string") {
      out[key] = value;
      continue;
    }
    try {
      out[key] = JSON.parse(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

/** Extract `{ conversationId, transcriptPath }` from an `invoke_subagent` `GENERIC` step. */
export function parseCreatedSubagent(content: string): { conversationId: string; transcriptPath?: string } | undefined {
  const marker = "Created the following subagent:";
  const idx = content.indexOf(marker);
  if (idx < 0) return undefined;
  const start = content.indexOf("{", idx + marker.length);
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  let end = -1;
  for (let i = start; i < content.length; i++) {
    const ch = content[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  if (end < 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(content.slice(start, end + 1));
    if (!isRecord(parsed)) return undefined;
    const conversationId = str(parsed, "conversationId")?.trim();
    if (!conversationId) return undefined;
    const uri = str(parsed, "logAbsoluteUri")?.trim();
    let transcriptPath: string | undefined;
    if (uri) {
      if (uri.startsWith("file://")) {
        try {
          transcriptPath = fileURLToPath(uri);
        } catch {
          transcriptPath = undefined;
        }
      } else {
        transcriptPath = uri;
      }
    }
    return { conversationId, ...(transcriptPath ? { transcriptPath } : {}) };
  } catch {
    return undefined;
  }
}

/** Parse `[Message] ... sender=<id> ... content=<text>` entries from a `SYSTEM_MESSAGE` step. */
export function parseSystemMessages(content: string): Array<{ sender: string; content: string }> {
  const blocks: string[] = [];
  const tagRe = /<SYSTEM_MESSAGE>([\s\S]*?)<\/SYSTEM_MESSAGE>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(content)) !== null) {
    if (match[1]) blocks.push(match[1]);
  }
  if (blocks.length === 0) blocks.push(content);

  const messages: Array<{ sender: string; content: string }> = [];
  for (const block of blocks) {
    const parts = block.trim().split(/(?=^\[Message\]\s)/m);
    for (const part of parts) {
      const m = /^\[Message\][^\n]*?\bsender=([^\s\]]+)[^\n]*?\bcontent=([\s\S]*)$/.exec(part.trim());
      if (m?.[1] !== undefined && m[2] !== undefined) {
        messages.push({ sender: m[1].trim(), content: m[2].trim() });
      }
    }
  }
  return messages;
}

/** Strip Antigravity's leading `Created At:` / `Completed At:` lines from tool outputs. */
export function stripToolTimestamps(content: string): string {
  return content.replace(/^(?:(?:Created|Completed) At:[^\n]*\r?\n)+/, "").trimEnd();
}

/** Incrementally reads complete JSONL records from a single transcript file without tearing partial lines. */
class TranscriptTailer {
  readonly path: string;
  #offset: number;
  #remainder: Buffer = Buffer.alloc(0);

  constructor(path: string, initialOffset = 0) {
    this.path = path;
    this.#offset = initialOffset;
  }

  async readLines(reader: TranscriptReader): Promise<AcpRecord[]> {
    const slice = await reader.readFrom(this.path, this.#offset);
    if (!slice || slice.bytes.length === 0) return [];
    this.#offset = slice.nextOffset;
    const combined = this.#remainder.length > 0 ? Buffer.concat([this.#remainder, slice.bytes]) : slice.bytes;
    const lastNewline = combined.lastIndexOf(0x0a);
    if (lastNewline < 0) {
      this.#remainder = combined;
      return [];
    }
    const text = combined.subarray(0, lastNewline).toString("utf8");
    this.#remainder = combined.subarray(lastNewline + 1);
    const records: AcpRecord[] = [];
    for (const rawLine of text.split("\n")) {
      const line = rawLine.trim();
      if (!line) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (isRecord(parsed)) records.push(parsed);
      } catch {
        // Skip malformed or partially written lines.
      }
    }
    return records;
  }
}

type PendingChildCall =
  | { kind: "tool"; toolId: string; killTarget?: string[] | "all" }
  | { kind: "subagent"; nested: TrackedSubagent }
  | { kind: "skip" };

interface TrackedSubagent {
  subagentId: string;
  info: SubagentInfo;
  parentSubagentId?: string;
  parentConversationId?: string;
  conversationId?: string;
  tailer?: TranscriptTailer;
  pendingCalls: PendingChildCall[];
  lastStepStatus?: string;
  settled: boolean;
  /** Set for a swarm's worker, which sleeps and wakes rather than reporting back once. */
  worker?: SwarmWorker;
}

interface SwarmWorker {
  run: WorkerRun;
  /** What the session last heard: not yet of it, or how it stands. */
  told: "nothing" | "running" | "waiting" | "done";
  /** The last thing it said, for a worker that never posted. */
  reply?: string;
}

/** Calls that only move a swarm along: what they post is on its board, and waiting is a state. */
const SWARM_TALK = new Set(["post_message", "swarm_wait"]);

interface Swarm {
  info: SubagentInfo;
  roster: SwarmRosterFile;
  board: JsonLinesTail;
  /** By the worker's name: what it was asked, and what it posted last. */
  briefs: Map<string, string>;
  lastPosts: Map<string, string>;
  /** By conversation: a name can be given again after its worker was killed. */
  members: Map<string, TrackedSubagent>;
  /** What the session last heard: not yet of it, at work, or done for now. */
  told: "nothing" | "running" | "done";
  /** When something last happened in it. */
  movedAt: number;
}

interface ParentToolCall {
  name: string;
  role?: string;
  typeName?: string;
  prompt?: string;
}

export interface AntigravitySubagentTrackerOptions {
  brainDir: string;
  servers?: readonly string[];
  reader?: TranscriptReader;
  pollMs?: number;
  emit: TranslatedEmit;
  /** Whether the session's own agent, a swarm's coordinator, is in a turn. */
  turnActive?: () => boolean;
  swarmRestMs?: number;
}

/**
 * Tracks Antigravity background subagents by tailing the parent session's and
 * each child subagent's live `transcript.jsonl`.
 *
 * `agy acp` announces `invoke_subagent` as a tool call that completes as soon
 * as the subagent is launched, and does not stream the subagent's own tool
 * calls or completion back over ACP. Antigravity does, however, write both the
 * parent transcript (with each child's `conversationId`, `logAbsoluteUri`, and
 * final `<SYSTEM_MESSAGE>` report) and each child's transcript live to disk.
 *
 * Polling starts lazily on the first `invoke_subagent` call and stops as soon
 * as no tracked subagents remain active.
 */
export class AntigravitySubagentTracker {
  readonly #brainDir: string;
  readonly #servers: readonly string[];
  readonly #reader: TranscriptReader;
  readonly #pollMs: number;
  readonly #emit: TranslatedEmit;

  #parentSessionId: string | undefined;
  #parentTailer: TranscriptTailer | undefined;
  #parentPendingCalls: ParentToolCall[] = [];

  /** ACP `invoke_subagent` launches waiting to be bound to a `conversationId` from the parent transcript. */
  #unbound: LaunchedSubagent[] = [];
  /** All currently running subagents (direct and nested), keyed by Klein `subagentId`. */
  readonly #active = new Map<string, TrackedSubagent>();
  /** Bound subagents (active or settled), keyed by Antigravity `conversationId`. */
  readonly #byConversationId = new Map<string, TrackedSubagent>();
  /** Conversation ids killed before their transcript binding arrived. */
  readonly #pendingKills = new Set<string>();

  readonly #turnActive: () => boolean;
  readonly #swarmRestMs: number;
  /** Set once the coordinator called `swarm`, or for the one a resumed session has. */
  #swarm: Swarm | undefined;
  #swarmCalled = false;

  #timer: ReturnType<typeof setTimeout> | undefined;
  #polling = false;
  #stopped = false;

  constructor(options: AntigravitySubagentTrackerOptions) {
    this.#brainDir = options.brainDir;
    this.#servers = options.servers ?? [];
    this.#reader = options.reader ?? defaultTranscriptReader;
    this.#pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    this.#emit = options.emit;
    this.#turnActive = options.turnActive ?? (() => false);
    this.#swarmRestMs = options.swarmRestMs ?? DEFAULT_SWARM_REST_MS;
  }

  /** The coordinator used its `swarm` tool. */
  swarmCalled(): void {
    this.#swarmCalled = true;
    this.#openSwarm();
    this.#ensurePolling();
  }

  /** A turn began: it may wake the swarm of an earlier one. */
  turnStarted(): void {
    if (this.#swarm !== undefined) this.#ensurePolling();
  }

  /** Bind this tracker to the parent ACP session id; skips pre-existing history on resume. */
  async init(parentSessionId: string, resume: boolean): Promise<void> {
    this.#parentSessionId = parentSessionId;
    const path = transcriptPathFor(this.#brainDir, parentSessionId);
    const initialOffset = resume ? ((await this.#reader.size(path)) ?? 0) : 0;
    this.#parentTailer = new TranscriptTailer(path, initialOffset);
    if (resume) await this.#resumeSwarm(parentSessionId);
    else if (this.#swarmCalled) this.#openSwarm();
    if (this.#busy()) this.#ensurePolling();
  }

  /** Register a background subagent launched over ACP. */
  registerLaunch(launch: LaunchedSubagent): void {
    if (this.#stopped) return;
    if (this.#active.has(launch.subagentId)) return;
    const tracked: TrackedSubagent = {
      subagentId: launch.subagentId,
      info: launch.info,
      ...(this.#parentSessionId ? { parentConversationId: this.#parentSessionId } : {}),
      pendingCalls: [],
      settled: false,
    };
    this.#active.set(launch.subagentId, tracked);
    this.#unbound.push(launch);
    this.#ensurePolling();
  }

  /** Remove a launch that failed before spawning. */
  cancelLaunch(subagentId: string): void {
    this.#unbound = this.#unbound.filter((entry) => entry.subagentId !== subagentId);
    const tracked = this.#active.get(subagentId);
    if (tracked) {
      tracked.settled = true;
      this.#active.delete(subagentId);
    }
    if (!this.#busy()) this.#clearTimer();
  }

  /** Mark killed subagents as canceled (called when `manage_subagents` kills them). */
  kill(target: string[] | "all", raw?: unknown): void {
    if (target === "all") {
      for (const tracked of [...this.#active.values()]) {
        if (tracked.parentSubagentId === undefined) {
          this.#settle(tracked, "canceled", undefined, raw);
        }
      }
      this.#unbound = [];
      return;
    }
    for (const conversationId of target) {
      const tracked = this.#byConversationId.get(conversationId);
      if (tracked && !tracked.settled) {
        this.#settle(tracked, "canceled", undefined, raw);
      } else {
        this.#pendingKills.add(conversationId);
      }
    }
  }

  /** Run one poll pass across the parent and active child transcripts. */
  async pollOnce(): Promise<void> {
    if (this.#stopped || this.#polling) return;
    this.#polling = true;
    try {
      if (this.#parentTailer) {
        const lines = await this.#parentTailer.readLines(this.#reader);
        for (const entry of lines) {
          await this.#processParentLine(entry);
        }
      }
      // Tail all active bound children (including any nested children discovered during this pass).
      const visited = new Set<string>();
      let progressed = true;
      while (progressed && !this.#stopped) {
        progressed = false;
        for (const tracked of [...this.#active.values()]) {
          if (tracked.settled || !tracked.tailer || visited.has(tracked.subagentId)) continue;
          visited.add(tracked.subagentId);
          progressed = true;
          await this.#tailChild(tracked);
        }
      }
      // After the workers' steps: who sleeps is read from those.
      await this.#readSwarm();
    } finally {
      this.#polling = false;
      if (!this.#busy()) this.#clearTimer();
    }
  }

  /** Stop polling and drop timers (called on session close / process exit). */
  stop(): void {
    this.#stopped = true;
    this.#clearTimer();
    this.#active.clear();
    this.#unbound = [];
  }

  #ensurePolling(): void {
    if (this.#stopped || this.#timer !== undefined || this.#pollMs <= 0) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.pollOnce().finally(() => {
        if (!this.#stopped && this.#busy()) this.#ensurePolling();
      });
    }, this.#pollMs);
    this.#timer.unref?.();
  }

  /** Whether there is anything left to read for. */
  #busy(): boolean {
    // A swarm's sleeping workers stay tracked, for when they wake.
    for (const tracked of this.#active.values()) if (tracked.worker === undefined) return true;
    return this.#swarm !== undefined && (this.#swarm.told === "running" || this.#turnActive());
  }

  #openSwarm(): Swarm | undefined {
    if (this.#swarm !== undefined || this.#parentSessionId === undefined) return this.#swarm;
    const dir = swarmDir(this.#brainDir, this.#parentSessionId);
    this.#swarm = {
      info: {
        id: `swarm:${this.#parentSessionId}`,
        native: true,
        background: true,
        kind: "workflow",
        workflow: { type: "swarm" },
      },
      roster: new SwarmRosterFile(dir),
      board: new JsonLinesTail(join(dir, "board.jsonl")),
      briefs: new Map(),
      lastPosts: new Map(),
      members: new Map(),
      told: "nothing",
      movedAt: Date.now(),
    };
    return this.#swarm;
  }

  /** Picks up the swarm of a resumed session where it is: what happened in it before is history. */
  async #resumeSwarm(parentSessionId: string): Promise<void> {
    const found = new SwarmRosterFile(swarmDir(this.#brainDir, parentSessionId)).read();
    if (found === undefined || found.roster.members.length === 0) return;
    const swarm = this.#openSwarm();
    if (swarm === undefined) return;
    if (found.roster.title !== undefined) swarm.info = { ...swarm.info, name: found.roster.title };
    this.#readPosts(swarm);
    for (const member of found.roster.members) {
      const path = transcriptPathFor(this.#brainDir, member.conversationId);
      const tracked = this.#addMember(swarm, member, (await this.#reader.size(path)) ?? 0);
      if (member.killed) {
        tracked.settled = true;
        this.#active.delete(tracked.subagentId);
      }
    }
  }

  async #readSwarm(): Promise<void> {
    const swarm = this.#swarm;
    if (swarm === undefined || this.#stopped) return;
    // The posts first: a worker's brief is among them.
    const posts = this.#readPosts(swarm);
    const changed = swarm.roster.read();
    if (changed !== undefined) {
      const { title, members } = changed.roster;
      if (title !== undefined && title !== swarm.info.name) {
        swarm.info = { ...swarm.info, name: title };
        if (swarm.told !== "nothing") this.#emit({ type: "subagent.updated", subagent: swarm.info, raw: changed.raw });
      }
      for (const member of members) await this.#readMember(swarm, member, changed.raw);
    }
    // Posts can be there a moment before the roster; they wait for a swarm to belong to.
    if (posts.length > 0) this.#wakeSwarm(swarm, posts[0]!.line);
    for (const { post, line } of posts) {
      this.#emit({
        type: "workflow.message",
        author: `@${post.author}`,
        text: post.text,
        at: post.at,
        ...(post.briefFor !== undefined ? { brief: true as const } : {}),
        subagentId: swarm.info.id,
        raw: line,
      });
    }
    this.#restSwarm(swarm);
  }

  #readPosts(swarm: Swarm): { post: SwarmPost; line: AcpRecord }[] {
    return swarm.board.read().flatMap((line) => {
      const post = parsePost(line);
      if (post === undefined) return [];
      if (post.briefFor !== undefined) swarm.briefs.set(post.briefFor, post.text);
      else swarm.lastPosts.set(post.author, post.text);
      return [{ post, line }];
    });
  }

  async #readMember(swarm: Swarm, member: SwarmMember, raw: AcpRecord): Promise<void> {
    let tracked = swarm.members.get(member.conversationId);
    if (tracked === undefined) {
      tracked = this.#addMember(swarm, member, 0);
      this.#wakeWorker(swarm, tracked, raw);
      await this.#tailChild(tracked);
    } else if (member.model !== undefined && member.model !== tracked.info.model) {
      tracked.info = { ...tracked.info, model: member.model };
      if (tracked.worker?.told !== "nothing") {
        this.#emit({ type: "subagent.updated", subagent: tracked.info, subagentId: swarm.info.id, raw });
      }
    }
    if (!member.killed || tracked.settled) return;
    const { told, run } = tracked.worker ?? {};
    if (told === "nothing" || told === "done") {
      tracked.settled = true;
      this.#active.delete(tracked.subagentId);
      return;
    }
    // Workers are killed when their work is done as well as to stop them.
    this.#settle(tracked, run?.waiting === true ? "success" : "canceled", workerSummary(swarm, tracked), raw);
  }

  #addMember(swarm: Swarm, member: SwarmMember, offset: number): TrackedSubagent {
    const task = swarm.briefs.get(member.name);
    const info: SubagentInfo = {
      id: `${swarm.info.id}:${member.conversationId}`,
      name: `@${member.name}`,
      ...(task !== undefined ? { task } : {}),
      native: true,
      ...(member.model !== undefined ? { model: member.model } : {}),
    };
    const tracked: TrackedSubagent = {
      subagentId: info.id,
      info,
      parentSubagentId: swarm.info.id,
      conversationId: member.conversationId,
      tailer: new TranscriptTailer(transcriptPathFor(this.#brainDir, member.conversationId), offset),
      pendingCalls: [],
      settled: false,
      worker: { run: new WorkerRun(), told: "nothing" },
    };
    swarm.members.set(member.conversationId, tracked);
    this.#active.set(info.id, tracked);
    this.#byConversationId.set(member.conversationId, tracked);
    return tracked;
  }

  #wakeSwarm(swarm: Swarm, raw: unknown): void {
    swarm.movedAt = Date.now();
    if (swarm.told === "nothing") this.#emit({ type: "subagent.started", subagent: swarm.info, raw });
    else if (swarm.told === "done") this.#emit({ type: "subagent.updated", subagent: swarm.info, state: "running", raw });
    swarm.told = "running";
  }

  #wakeWorker(swarm: Swarm, tracked: TrackedSubagent, raw: unknown): void {
    this.#wakeSwarm(swarm, raw);
    const { worker, info } = tracked;
    if (worker === undefined) return;
    if (worker.told === "nothing") {
      this.#emit({ type: "subagent.started", subagent: info, subagentId: swarm.info.id, raw });
    } else if (worker.told !== "running") {
      this.#emit({ type: "subagent.updated", subagent: info, state: "running", subagentId: swarm.info.id, raw });
    }
    worker.told = "running";
  }

  /**
   * The swarm is done for now once everyone sleeps and the coordinator's turn
   * is over. Nobody says so: it can be woken again by the next turn.
   */
  #restSwarm(swarm: Swarm): void {
    if (swarm.told !== "running" || this.#turnActive()) return;
    if (Date.now() - swarm.movedAt < this.#swarmRestMs) return;
    const awake = [...swarm.members.values()].filter((member) => !member.settled && member.worker?.told !== "done");
    if (awake.some((member) => member.worker?.told === "running")) return;
    const raw = { swarm: swarm.info.id, state: "resting" };
    for (const member of awake) {
      if (member.worker === undefined || member.worker.told === "nothing") continue;
      member.worker.told = "done";
      const summary = workerSummary(swarm, member);
      this.#emit({
        type: "subagent.completed",
        subagent: member.info,
        outcome: "success",
        ...(summary !== undefined ? { summary } : {}),
        subagentId: swarm.info.id,
        raw,
      });
    }
    swarm.told = "done";
    this.#emit({ type: "subagent.completed", subagent: swarm.info, outcome: "success", raw });
  }

  #clearTimer(): void {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
  }

  async #processParentLine(entry: AcpRecord): Promise<void> {
    const type = str(entry, "type");
    if (type === "PLANNER_RESPONSE") {
      const calls = Array.isArray(entry["tool_calls"]) ? entry["tool_calls"].filter(isRecord) : [];
      this.#parentPendingCalls = calls.map((call) => {
        const name = str(call, "name") ?? "tool";
        const args = parseTranscriptArgs(call["args"]);
        const role = (str(args, "Role") ?? str(args, "role"))?.trim();
        const typeName = (str(args, "TypeName") ?? str(args, "type_name"))?.trim();
        const prompt = (str(args, "Prompt") ?? str(args, "prompt") ?? str(args, "Task") ?? str(args, "task"))?.trim();
        return {
          name,
          ...(role ? { role } : {}),
          ...(typeName ? { typeName } : {}),
          ...(prompt ? { prompt } : {}),
        };
      });
      return;
    }
    if (type === "GENERIC") {
      const call = this.#parentPendingCalls.shift();
      const content = str(entry, "content") ?? "";
      const created = parseCreatedSubagent(content);
      if (!created) return;
      if (this.#byConversationId.has(created.conversationId)) return;
      this.#bindParentSubagent(created.conversationId, created.transcriptPath, call, entry);
      return;
    }
    if (type === "SYSTEM_MESSAGE") {
      const content = str(entry, "content") ?? "";
      for (const message of parseSystemMessages(content)) {
        const tracked = this.#byConversationId.get(message.sender);
        if (!tracked || tracked.settled || tracked.parentSubagentId !== undefined) continue;
        // Flush any final child transcript steps before closing the subagent card.
        await this.#tailChild(tracked);
        const outcome = completionOutcome(tracked, message.content);
        this.#settle(tracked, outcome, message.content, entry);
      }
    }
  }

  #bindParentSubagent(
    conversationId: string,
    transcriptPath: string | undefined,
    call: ParentToolCall | undefined,
    raw: AcpRecord,
  ): void {
    const matchIndex = findLaunchMatch(this.#unbound, call);
    let tracked: TrackedSubagent | undefined;
    if (matchIndex >= 0) {
      const [launch] = this.#unbound.splice(matchIndex, 1);
      if (launch) tracked = this.#active.get(launch.subagentId);
    }
    if (!tracked) {
      // A subagent launched internally without a preceding ACP invoke_subagent tool call.
      const name = call?.role || call?.typeName;
      const task = call?.prompt;
      const info: SubagentInfo = {
        id: conversationId,
        native: true,
        background: true,
        ...(name ? { name } : {}),
        ...(task ? { task } : {}),
      };
      tracked = {
        subagentId: conversationId,
        info,
        ...(this.#parentSessionId ? { parentConversationId: this.#parentSessionId } : {}),
        pendingCalls: [],
        settled: false,
      };
      this.#active.set(conversationId, tracked);
      this.#emit({ type: "subagent.started", subagent: info, raw });
    }
    this.#attachConversation(tracked, conversationId, transcriptPath, raw);
  }

  #attachConversation(
    tracked: TrackedSubagent,
    conversationId: string,
    transcriptPath: string | undefined,
    raw: unknown,
  ): void {
    tracked.conversationId = conversationId;
    tracked.tailer = new TranscriptTailer(transcriptPath ?? transcriptPathFor(this.#brainDir, conversationId), 0);
    this.#byConversationId.set(conversationId, tracked);
    if (this.#pendingKills.delete(conversationId)) {
      this.#settle(tracked, "canceled", undefined, raw);
    }
  }

  async #tailChild(tracked: TrackedSubagent): Promise<void> {
    if (!tracked.tailer || tracked.settled) return;
    const lines = await tracked.tailer.readLines(this.#reader);
    const { worker } = tracked;
    if (worker !== undefined && this.#swarm !== undefined && lines.length > 0) this.#wakeWorker(this.#swarm, tracked, lines[0]);
    for (const entry of lines) {
      if (tracked.settled) break;
      worker?.run.step(entry);
      await this.#processChildLine(tracked, entry);
    }
    if (worker?.told === "running" && worker.run.waiting) {
      worker.told = "waiting";
      this.#emit({
        type: "subagent.updated",
        subagent: tracked.info,
        state: "waiting",
        ...(tracked.parentSubagentId !== undefined ? { subagentId: tracked.parentSubagentId } : {}),
        raw: lines.at(-1),
      });
    }
  }

  async #processChildLine(tracked: TrackedSubagent, entry: AcpRecord): Promise<void> {
    const status = str(entry, "status");
    if (status) tracked.lastStepStatus = status;
    const type = str(entry, "type");
    const stepIndex = typeof entry["step_index"] === "number" ? entry["step_index"] : 0;

    if (type === "PLANNER_RESPONSE") {
      const thinking = str(entry, "thinking")?.trim();
      if (thinking) {
        this.#emit({ type: "reasoning.completed", text: thinking, subagentId: tracked.subagentId, raw: entry });
      }
      const calls = Array.isArray(entry["tool_calls"]) ? entry["tool_calls"].filter(isRecord) : [];
      const content = str(entry, "content")?.trim();
      // Intermediate narration before tool calls belongs in the subagent's timeline;
      // final post-send_message wrap-up text ("Sent X to parent") is redundant with the summary.
      if (content && calls.length > 0) {
        this.#emit({ type: "message.completed", text: content, subagentId: tracked.subagentId, raw: entry });
      }
      if (content && calls.length === 0 && tracked.worker !== undefined) tracked.worker.reply = content;
      for (let i = 0; i < calls.length; i++) {
        const call = calls[i]!;
        const name = str(call, "name") ?? "tool";
        if (tracked.worker !== undefined && SWARM_TALK.has(name)) {
          tracked.pendingCalls.push({ kind: "skip" });
          continue;
        }
        const input = parseTranscriptArgs(call["args"]);
        const toolId = `${tracked.subagentId}:s${stepIndex}:c${i}`;

        if (SUBAGENT_TOOLS.has(name)) {
          const info = subagentInfoFromInput(toolId, input, true, name);
          const nested: TrackedSubagent = {
            subagentId: toolId,
            info,
            parentSubagentId: tracked.subagentId,
            ...(tracked.conversationId ? { parentConversationId: tracked.conversationId } : {}),
            pendingCalls: [],
            settled: false,
          };
          this.#active.set(toolId, nested);
          tracked.pendingCalls.push({ kind: "subagent", nested });
          this.#emit({ type: "subagent.started", subagent: info, subagentId: tracked.subagentId, raw: entry });
          continue;
        }
        // Reporting back to the parent becomes the subagent's summary, not an extra tool row.
        if (name === "send_message" && tracked.parentConversationId && str(input, "Recipient") === tracked.parentConversationId) {
          tracked.pendingCalls.push({ kind: "skip" });
          continue;
        }
        const tool = toolInvocationFromTranscript(toolId, name, input, this.#servers);
        const killTarget = name === "manage_subagents" ? managedSubagentKill(input) : undefined;
        tracked.pendingCalls.push({ kind: "tool", toolId, ...(killTarget !== undefined ? { killTarget } : {}) });
        this.#emit({ type: "tool.started", tool, subagentId: tracked.subagentId, raw: entry });
      }
      return;
    }

    if (type === "GENERIC") {
      const pending = tracked.pendingCalls.shift();
      if (!pending || pending.kind === "skip") return;
      const rawContent = str(entry, "content") ?? "";
      const outcome = stepOutcome(status);

      if (pending.kind === "subagent") {
        if (outcome !== "success") {
          this.#settle(pending.nested, outcome, stripToolTimestamps(rawContent) || undefined, entry);
          return;
        }
        const created = parseCreatedSubagent(rawContent);
        if (created && !this.#byConversationId.has(created.conversationId)) {
          this.#attachConversation(pending.nested, created.conversationId, created.transcriptPath, entry);
        }
        return;
      }

      const cleaned = stripToolTimestamps(rawContent);
      if (cleaned) {
        this.#emit({ type: "tool.output", toolId: pending.toolId, chunk: cleaned, subagentId: tracked.subagentId, raw: entry });
      }
      this.#emit({
        type: "tool.completed",
        toolId: pending.toolId,
        outcome,
        subagentId: tracked.subagentId,
        raw: entry,
      });
      if (pending.killTarget !== undefined && outcome === "success") {
        this.#killNested(tracked.subagentId, pending.killTarget, entry);
      }
      return;
    }

    if (type === "SYSTEM_MESSAGE") {
      const content = str(entry, "content") ?? "";
      for (const message of parseSystemMessages(content)) {
        const child = this.#byConversationId.get(message.sender);
        if (!child || child.settled || child.parentSubagentId !== tracked.subagentId) continue;
        await this.#tailChild(child);
        const outcome = completionOutcome(child, message.content);
        this.#settle(child, outcome, message.content, entry);
      }
    }
  }

  #killNested(parentSubagentId: string, target: string[] | "all", raw: unknown): void {
    if (target === "all") {
      for (const child of [...this.#active.values()]) {
        if (child.parentSubagentId === parentSubagentId) {
          this.#settle(child, "canceled", undefined, raw);
        }
      }
      return;
    }
    for (const conversationId of target) {
      const child = this.#byConversationId.get(conversationId);
      if (child && !child.settled && child.parentSubagentId === parentSubagentId) {
        this.#settle(child, "canceled", undefined, raw);
      }
    }
  }

  #settle(
    tracked: TrackedSubagent,
    outcome: "success" | "error" | "canceled",
    summary: string | undefined,
    raw: unknown,
  ): void {
    if (tracked.settled) return;
    tracked.settled = true;
    this.#active.delete(tracked.subagentId);
    this.#unbound = this.#unbound.filter((entry) => entry.subagentId !== tracked.subagentId);

    // Close any still-open tools inside this subagent so no spinner sticks.
    const toolOutcome = outcome === "canceled" ? "canceled" : "success";
    for (const pending of tracked.pendingCalls) {
      if (pending.kind === "tool") {
        this.#emit({
          type: "tool.completed",
          toolId: pending.toolId,
          outcome: toolOutcome,
          subagentId: tracked.subagentId,
          raw,
        });
      }
    }
    tracked.pendingCalls = [];

    // Killing a subagent also terminates its active descendants.
    if (outcome === "canceled") {
      for (const child of [...this.#active.values()]) {
        if (child.parentSubagentId === tracked.subagentId) {
          this.#settle(child, "canceled", undefined, raw);
        }
      }
    }

    this.#emit({
      type: "subagent.completed",
      subagent: tracked.info,
      outcome,
      ...(summary ? { summary } : {}),
      ...(tracked.parentSubagentId !== undefined ? { subagentId: tracked.parentSubagentId } : {}),
      raw,
    });

    if (!this.#busy()) this.#clearTimer();
  }
}

function workerSummary(swarm: Swarm, { info, worker }: TrackedSubagent): string | undefined {
  return swarm.lastPosts.get(info.name?.slice(1) ?? "") ?? worker?.reply;
}

function findLaunchMatch(unbound: readonly LaunchedSubagent[], call: ParentToolCall | undefined): number {
  if (unbound.length === 0) return -1;
  if (call?.role && call.prompt) {
    const exact = unbound.findIndex((entry) => entry.role === call.role && entry.prompt === call.prompt);
    if (exact >= 0) return exact;
  }
  if (call?.prompt) {
    const byPrompt = unbound.findIndex((entry) => entry.prompt === call.prompt);
    if (byPrompt >= 0) return byPrompt;
  }
  if (call?.role) {
    const byRole = unbound.findIndex((entry) => entry.role === call.role);
    if (byRole >= 0) return byRole;
  }
  return 0;
}

function stepOutcome(status: string | undefined): "success" | "error" | "canceled" {
  const upper = status?.toUpperCase();
  if (upper === "ERROR" || upper === "FAILED") return "error";
  if (upper === "CANCELLED" || upper === "CANCELED") return "canceled";
  return "success";
}

function completionOutcome(tracked: TrackedSubagent, message: string): "success" | "error" | "canceled" {
  const fromStep = stepOutcome(tracked.lastStepStatus);
  if (fromStep !== "success") return fromStep;
  if (/^subagent (?:was )?(?:killed|cancelled|canceled)\b/i.test(message)) return "canceled";
  return "success";
}
