import { open, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import { CLAUDE_CAPABILITIES } from "../providers/claude.js";
import { ClaudeSession, type ClaudeProcess } from "../providers/claude/protocol.js";
import {
  HistoryRecorder,
  timeOf,
  type HistoryAttachment,
  type HistoryInput,
  type SessionHistory,
  type SessionSummary,
} from "./types.js";

type Entry = Record<string, unknown>;

/** Where Claude Code keeps its sessions: one folder per project, one JSONL file per session. */
export function claudeProjectsDir(env: NodeJS.ProcessEnv = process.env): string {
  const config = env["CLAUDE_CONFIG_DIR"]?.trim();
  return join(config ? config : join(homedir(), ".claude"), "projects");
}

const SESSION_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/i;
/** How much of each end of a session file a listing reads; the middle can run to hundreds of megabytes. */
const HEAD_BYTES = 256 * 1024;
const TAIL_BYTES = 256 * 1024;
const MAX_SUMMARY_CACHE = 4_096;
const LIST_CONCURRENCY = 32;
const READ_CHUNK_BYTES = 256 * 1024;

const summaryCache = new Map<string, { size: number; mtimeMs: number; summary: SessionSummary | undefined }>();

/**
 * Every Claude Code session on this machine that has a prompt in it, newest
 * first. Only each file's ends are read: the folder it ran in and its first
 * prompt are at the start, its latest title and activity at the end.
 */
export async function listClaudeSessions(options: { dir?: string } = {}): Promise<SessionSummary[]> {
  const root = options.dir ?? claudeProjectsDir();
  const folders = await readdir(root, { withFileTypes: true }).catch(() => []);
  const files: string[] = [];
  await Promise.all(
    folders
      .filter((folder) => folder.isDirectory())
      .map(async (folder) => {
        const folderPath = join(root, folder.name);
        const names = await readdir(folderPath).catch(() => [] as string[]);
        for (const name of names) if (SESSION_FILE.test(name)) files.push(join(folderPath, name));
      }),
  );
  if (files.length === 0) return [];

  const summaries: SessionSummary[] = [];
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const i = nextIndex++;
      if (i >= files.length) return;
      const summary = await summarizeClaudeSession(files[i]!).catch(() => undefined);
      if (summary !== undefined) summaries.push(summary);
    }
  };
  await Promise.all(Array.from({ length: Math.min(LIST_CONCURRENCY, files.length) }, worker));
  return summaries.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function summarizeClaudeSession(path: string): Promise<SessionSummary | undefined> {
  const info = await stat(path);
  const cached = summaryCache.get(path);
  if (cached !== undefined && cached.size === info.size && cached.mtimeMs === info.mtimeMs) {
    return cached.summary;
  }

  const handle = await open(path, "r");
  let head: Entry[];
  let tail: Entry[];
  try {
    const headLength = Math.min(info.size, HEAD_BYTES);
    const headBuffer = Buffer.allocUnsafe(headLength);
    await handle.read(headBuffer, 0, headLength, 0);
    // A cut-off last line is dropped; a file read whole keeps all of them.
    head = parseLines(headBuffer.toString("utf8"), headLength < info.size, false);
    if (info.size <= HEAD_BYTES) {
      tail = head;
    } else {
      const tailLength = Math.min(info.size - headLength, TAIL_BYTES);
      const tailBuffer = Buffer.allocUnsafe(tailLength);
      await handle.read(tailBuffer, 0, tailLength, info.size - tailLength);
      tail = parseLines(tailBuffer.toString("utf8"), false, true);
    }
  } finally {
    await handle.close();
  }
  const entries = head === tail ? head : [...head, ...tail];
  let cwd: string | undefined;
  let firstPrompt: HistoryInput | undefined;
  let minTime = Infinity;
  let maxTime = info.mtimeMs;
  let hasTime = false;
  let branch: string | undefined;
  let model: string | undefined;

  for (let i = 0; i < head.length; i++) {
    const entry = head[i]!;
    if (entry["isSidechain"] === true) continue;
    if (firstPrompt === undefined) firstPrompt = promptOf(entry);
    if (cwd === undefined) cwd = stringValue(entry["cwd"]);
  }
  if (cwd === undefined && head !== tail) {
    for (let i = 0; i < tail.length; i++) {
      const entry = tail[i]!;
      if (entry["isSidechain"] === true) continue;
      cwd = stringValue(entry["cwd"]);
      if (cwd !== undefined) break;
    }
  }

  let summary: SessionSummary | undefined;
  if (cwd !== undefined && firstPrompt !== undefined) {
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      if (entry["isSidechain"] === true) continue;
      const t = timeOf(entry["timestamp"]);
      if (t !== undefined) {
        hasTime = true;
        if (t < minTime) minTime = t;
        if (t > maxTime) maxTime = t;
      }
    }
    for (let i = tail.length - 1; i >= 0; i--) {
      model = modelOf(tail[i]!);
      if (model !== undefined) break;
    }
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]!;
      if (entry["isSidechain"] === true) continue;
      const b = stringValue(entry["gitBranch"]);
      if (b !== undefined && b !== "HEAD") {
        branch = b;
        break;
      }
    }
    const preview = summaryText(firstPrompt.text);
    const title = titleOf(entries);
    summary = {
      provider: "claude",
      nativeSessionId: basename(path, ".jsonl"),
      cwd,
      title: title ?? (preview || "Untitled"),
      ...(title !== undefined && preview ? { preview } : {}),
      createdAt: hasTime ? minTime : info.birthtimeMs || info.mtimeMs,
      updatedAt: maxTime,
      ...(model !== undefined ? { model } : {}),
      ...(branch !== undefined ? { branch } : {}),
      path,
    };
  }

  if (summaryCache.size >= MAX_SUMMARY_CACHE) summaryCache.clear();
  summaryCache.set(path, { size: info.size, mtimeMs: info.mtimeMs, summary });
  return summary;
}

function parseLines(text: string, dropLast: boolean, dropFirst: boolean): Entry[] {
  const entries: Entry[] = [];
  let start = 0;
  if (dropFirst) {
    const firstNl = text.indexOf("\n");
    if (firstNl < 0) return entries;
    start = firstNl + 1;
  }
  let end = text.length;
  if (dropLast) {
    const lastNl = text.lastIndexOf("\n");
    if (lastNl < start) return entries;
    end = lastNl;
  }
  while (start < end) {
    let nl = text.indexOf("\n", start);
    if (nl < 0 || nl > end) nl = end;
    const parsed = parseEntry(text.slice(start, nl));
    if (parsed !== undefined) entries.push(parsed);
    start = nl + 1;
  }
  return entries;
}

function parseEntry(line: string): Entry | undefined {
  if (!line.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(line);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function readEntries(path: string): Promise<Entry[]> {
  const entries: Entry[] = [];
  const handle = await open(path, "r");
  try {
    const buf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let remainder: Buffer = Buffer.alloc(0);
    let pos = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buf, 0, READ_CHUNK_BYTES, pos);
      if (bytesRead === 0) break;
      pos += bytesRead;
      const slice = buf.subarray(0, bytesRead);
      const combined = remainder.length > 0 ? Buffer.concat([remainder, slice]) : slice;
      let lineStart = 0;
      let nl = combined.indexOf(0x0a, lineStart);
      while (nl >= 0) {
        const lineEnd = nl > lineStart && combined[nl - 1] === 0x0d ? nl - 1 : nl;
        if (lineEnd > lineStart) {
          const entry = parseEntry(combined.toString("utf8", lineStart, lineEnd));
          if (entry !== undefined) entries.push(entry);
        }
        lineStart = nl + 1;
        nl = combined.indexOf(0x0a, lineStart);
      }
      remainder = lineStart < combined.length ? Buffer.from(combined.subarray(lineStart)) : Buffer.alloc(0);
    }
    if (remainder.length > 0) {
      const entry = parseEntry(remainder.toString("utf8"));
      if (entry !== undefined) entries.push(entry);
    }
  } finally {
    await handle.close();
  }
  return entries;
}

/** The title the user gave the session, else the one Claude Code made up, else an old-style summary. */
function titleOf(entries: Entry[]): string | undefined {
  let custom: string | undefined;
  let generated: string | undefined;
  let summary: string | undefined;
  for (const entry of entries) {
    const type = entry["type"];
    if (type === "custom-title") custom = stringValue(entry["customTitle"])?.trim() || custom;
    else if (type === "ai-title") generated = stringValue(entry["aiTitle"])?.trim() || generated;
    else if (type === "summary") summary = stringValue(entry["summary"])?.trim() || summary;
  }
  return custom ?? generated ?? summary;
}

function modelOf(entry: Entry): string | undefined {
  if (entry["type"] !== "assistant" || entry["isSidechain"] === true) return undefined;
  const model = stringValue(record(entry["message"])["model"]);
  return model !== undefined && model !== "<synthetic>" ? model : undefined;
}

// ---- reading a session ------------------------------------------------------

/**
 * Read a Claude Code session back as the events its live stream-json
 * protocol would have produced, translated by the same session class Klein
 * runs, so it reads the way it would have had it run there.
 */
export async function readClaudeSession(path: string): Promise<SessionHistory> {
  const entries = await readEntries(path);
  const nativeSessionId = basename(path, ".jsonl");
  const mainEntries = entries.filter((entry) => entry["isSidechain"] !== true);
  const cwd = mainEntries.map((entry) => stringValue(entry["cwd"])).find((value) => value !== undefined)
    ?? dirname(path);
  const subagents = await loadSubagents(path, entries);
  const replay = new ClaudeReplay(cwd, nativeSessionId, subagents);
  replay.run(activeConversation(mainEntries));
  let minTime = Infinity;
  let maxTime = -Infinity;
  let hasTime = false;
  for (let i = 0; i < mainEntries.length; i++) {
    const t = timeOf(mainEntries[i]!["timestamp"]);
    if (t !== undefined) {
      hasTime = true;
      if (t < minTime) minTime = t;
      if (t > maxTime) maxTime = t;
    }
  }
  const title = titleOf(entries);
  let model: string | undefined;
  for (let i = mainEntries.length - 1; i >= 0; i--) {
    model = modelOf(mainEntries[i]!);
    if (model !== undefined) break;
  }
  const info = await stat(path);
  return {
    provider: "claude",
    nativeSessionId,
    cwd,
    ...(title !== undefined ? { title } : {}),
    ...(model !== undefined ? { model } : {}),
    createdAt: hasTime ? minTime : info.mtimeMs,
    updatedAt: hasTime ? maxTime : info.mtimeMs,
    steps: replay.recorder.steps,
  };
}

/**
 * The conversation as it stands, in the order it was written. Each line
 * names its parent, so the file is a tree: a rewound or edited prompt leaves
 * its old branch behind, and only the branch leading to the latest message
 * is the conversation. Parallel tool calls branch too (each call and each
 * result chains off the one before), so the calls and results of every
 * reply on the branch come back with it. A compaction starts a fresh chain
 * whose first line points back at the old one.
 */
export function activeConversation(entries: Entry[]): Entry[] {
  const byUuid = new Map<string, Entry>();
  for (const entry of entries) {
    const uuid = stringValue(entry["uuid"]);
    if (uuid !== undefined) byUuid.set(uuid, entry);
  }
  let leaf: Entry | undefined;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if ((entry["type"] === "user" || entry["type"] === "assistant") && stringValue(entry["uuid"]) !== undefined) {
      leaf = entry;
      break;
    }
  }
  if (leaf === undefined) return [];
  const kept = new Set<Entry>();
  const seen = new Set<string>();
  for (let entry: Entry | undefined = leaf; entry !== undefined;) {
    const uuid = stringValue(entry["uuid"]);
    if (uuid === undefined || seen.has(uuid)) break;
    seen.add(uuid);
    kept.add(entry);
    const parent: string | undefined = stringValue(entry["parentUuid"]) ?? stringValue(entry["logicalParentUuid"]);
    entry = parent !== undefined ? byUuid.get(parent) : undefined;
  }
  // O(N) indexed worklist expansion: collect sibling content blocks sharing a
  // reply message id and tool_result user entries matching any kept tool_use id.
  const byMessageId = new Map<string, Entry[]>();
  const byToolUseId = new Map<string, Entry[]>();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (kept.has(entry)) continue;
    const type = entry["type"];
    if (type === "assistant") {
      const msgId = stringValue(record(entry["message"])["id"]);
      if (msgId !== undefined) {
        let list = byMessageId.get(msgId);
        if (list === undefined) {
          list = [];
          byMessageId.set(msgId, list);
        }
        list.push(entry);
      }
    } else if (type === "user") {
      const results = toolResults(entry);
      for (let j = 0; j < results.length; j++) {
        const callId = stringValue(results[j]!["tool_use_id"]);
        if (callId !== undefined) {
          let list = byToolUseId.get(callId);
          if (list === undefined) {
            list = [];
            byToolUseId.set(callId, list);
          }
          list.push(entry);
        }
      }
    }
  }

  const worklist: Entry[] = [...kept];
  const expandedMessages = new Set<string>();
  const expandedCalls = new Set<string>();
  for (let head = 0; head < worklist.length; head++) {
    const entry = worklist[head]!;
    if (entry["type"] !== "assistant") continue;
    const message = record(entry["message"]);
    const msgId = stringValue(message["id"]);
    if (msgId !== undefined && !expandedMessages.has(msgId)) {
      expandedMessages.add(msgId);
      const siblings = byMessageId.get(msgId);
      if (siblings !== undefined) {
        for (let j = 0; j < siblings.length; j++) {
          const sibling = siblings[j]!;
          if (!kept.has(sibling)) {
            kept.add(sibling);
            worklist.push(sibling);
          }
        }
      }
    }
    const blocks = arrayValue(message["content"]);
    for (let j = 0; j < blocks.length; j++) {
      const block = record(blocks[j]);
      if (block["type"] !== "tool_use") continue;
      const callId = stringValue(block["id"]);
      if (callId === undefined || expandedCalls.has(callId)) continue;
      expandedCalls.add(callId);
      const matches = byToolUseId.get(callId);
      if (matches !== undefined) {
        for (let k = 0; k < matches.length; k++) {
          const match = matches[k]!;
          if (!kept.has(match)) {
            kept.add(match);
            worklist.push(match);
          }
        }
      }
    }
  }
  // Notes hung off the conversation (the end of a turn, a model swap, a
  // message queued mid-turn) aren't on its chain but belong to it.
  const keptIds = new Set([...kept].map((entry) => stringValue(entry["uuid"])).filter((id) => id !== undefined));
  for (const entry of entries) {
    if (kept.has(entry) || (entry["type"] !== "system" && entry["type"] !== "attachment")) continue;
    const parent = stringValue(entry["parentUuid"]);
    if (parent !== undefined && keptIds.has(parent)) {
      kept.add(entry);
      const uuid = stringValue(entry["uuid"]);
      if (uuid !== undefined) keptIds.add(uuid);
    }
  }
  return entries.filter((entry) => kept.has(entry));
}

/** A subagent's own transcript: what it did, under the tool call that started it. */
interface Subagent {
  toolUseId?: string;
  entries: Entry[];
}

/**
 * Subagent transcripts: newer Claude Code writes each to
 * `<session>/subagents/agent-<id>.jsonl` with a `.meta.json` naming the tool
 * call that started it; older versions wrote them into the session file
 * itself, marked as a side chain. Either way they're found by agent id.
 */
const AGENT_FILE_RE = /^agent-(.+)\.jsonl$/;

async function loadSubagents(path: string, entries: Entry[]): Promise<Map<string, Subagent>> {
  const byAgent = new Map<string, Subagent>();
  const folder = join(dirname(path), basename(path, ".jsonl"), "subagents");
  const names = await readdir(folder).catch(() => [] as string[]);
  const agentFiles: Array<{ agentId: string; name: string }> = [];
  for (const name of names) {
    const agentId = AGENT_FILE_RE.exec(name)?.[1];
    if (agentId !== undefined) agentFiles.push({ agentId, name });
  }
  const loaded = await Promise.all(
    agentFiles.map(async ({ agentId, name }) => {
      const [meta, subEntries] = await Promise.all([
        readFile(join(folder, `agent-${agentId}.meta.json`), "utf8")
          .then((text) => record(JSON.parse(text) as unknown))
          .catch(() => ({}) as Entry),
        readEntries(join(folder, name)).catch(() => [] as Entry[]),
      ]);
      const toolUseId = stringValue(meta["toolUseId"]);
      return { agentId, subagent: { ...(toolUseId !== undefined ? { toolUseId } : {}), entries: subEntries } };
    }),
  );
  for (const { agentId, subagent } of loaded) byAgent.set(agentId, subagent);
  const saved = new Set(byAgent.keys());
  for (const entry of entries) {
    if (entry["isSidechain"] !== true) continue;
    const agentId = stringValue(entry["agentId"]);
    if (agentId === undefined || saved.has(agentId)) continue;
    const subagent = byAgent.get(agentId) ?? { entries: [] };
    subagent.entries.push(entry);
    byAgent.set(agentId, subagent);
  }
  return byAgent;
}

// ---- replay -----------------------------------------------------------------

/** A Claude Code process that never runs: the replay feeds the session its messages directly. */
class IdleClaudeProcess extends EventEmitter implements ClaudeProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = undefined;
  readonly exitCode = 0;
  readonly signalCode = null;
  killed = false;

  constructor() {
    super();
    this.stdin.resume();
  }

  kill(): boolean {
    this.killed = true;
    return true;
  }
}

/** A tool call's saved result, found ahead of time: what an edit replaced, what went to the background. */
interface SavedResult {
  entry: Entry;
  block: Entry;
  structured: unknown;
}

const INTERRUPTED = /^\[Request interrupted by user( for tool use)?\]$/;
const TASK_TAG_RE = {
  "task-id": /<task-id>([\s\S]*?)<\/task-id>/,
  "tool-use-id": /<tool-use-id>([\s\S]*?)<\/tool-use-id>/,
  status: /<status>([\s\S]*?)<\/status>/,
  summary: /<summary>([\s\S]*?)<\/summary>/,
} as const;
/** How long Claude Code lets a command run in the foreground before it makes it a task. */
const FOREGROUND_TASK_MS = 3_000;

class ClaudeReplay extends ClaudeSession {
  readonly recorder: HistoryRecorder;
  readonly #subagents: Map<string, Subagent>;
  /** Subagent transcripts by the tool call that started them. */
  readonly #byTool = new Map<string, Subagent>();
  readonly #results = new Map<string, SavedResult>();
  /** What each file held before the edit being translated, from its saved result. */
  #originals = new Map<string, string | null>();
  /** A slash command waiting to see whether the agent answers it (a local one never reaches it). */
  #command: { text: string; at: number } | undefined;
  readonly #replayed = new Set<Subagent>();
  /** The agent's last reply was an error, held as the translator holds it: it is the turn's failure if nothing follows. */
  #errorReply: { text: string; code: string } | undefined;
  /** The tool row a `!command` opened, until its output arrives. */
  #bash: string | undefined;
  /** Foreground commands that became tasks, until they finish: their descriptions. */
  readonly #foreground = new Map<string, string | undefined>();

  constructor(cwd: string, sessionId: string, subagents: Map<string, Subagent>) {
    super(CLAUDE_CAPABILITIES, { cwd, permissionMode: "ask" }, new IdleClaudeProcess());
    this.recorder = new HistoryRecorder("claude", sessionId);
    this.#subagents = subagents;
    const publish = this.hub.publish.bind(this.hub);
    this.hub.publish = (event) => {
      publish(event);
      this.recorder.record(event);
    };
  }


  protected override readCurrent(path: string): string | null | undefined {
    return this.#originals.has(path) ? this.#originals.get(path) : undefined;
  }

  run(entries: Entry[]): void {
    this.#index(entries);
    for (const [agentId, subagent] of this.#subagents) {
      const toolUseId = subagent.toolUseId ?? this.#agentTool(agentId);
      if (toolUseId !== undefined) this.#byTool.set(toolUseId, subagent);
    }
    for (const subagent of this.#subagents.values()) this.#index(activeConversation(subagent.entries));
    for (const entry of entries) this.#entry(entry);
    this.#flushCommand(false);
    this.#endTurn("completed");
  }

  /**
   * Close the open turn. One whose last word was an error reply (a usage
   * limit, a failed login) failed with it, as its result would have said.
   */
  #endTurn(reason: "completed" | "interrupted", at?: number): void {
    const error = this.#errorReply;
    this.#errorReply = undefined;
    if (error !== undefined && reason === "completed" && this.recorder.turnId !== undefined) {
      this.recorder.endTurn("error", { error: error.text, code: error.code, ...(at !== undefined ? { at } : {}) });
      return;
    }
    this.recorder.endTurn(reason, at !== undefined ? { at } : {});
  }

  /** Each tool call's result by call id, so a call can be read knowing how it went. */
  #index(entries: Entry[]): void {
    for (const entry of entries) {
      for (const block of toolResults(entry)) {
        const id = stringValue(block["tool_use_id"]);
        if (id !== undefined) this.#results.set(id, { entry, block, structured: entry["toolUseResult"] });
      }
    }
  }

  /** The Agent call whose result named this agent, for transcripts saved without a meta file. */
  #agentTool(agentId: string): string | undefined {
    for (const [toolId, result] of this.#results) {
      if (stringValue(record(result.structured)["agentId"]) === agentId) return toolId;
    }
    return undefined;
  }

  #entry(entry: Entry): void {
    const at = timeOf(entry["timestamp"]);
    if (at !== undefined) this.recorder.at = at;
    switch (entry["type"]) {
      case "user":
        this.#user(entry);
        return;
      case "assistant":
        this.#flushCommand(true);
        this.#assistant(entry, undefined);
        return;
      case "system":
        this.#system(entry);
        return;
      case "attachment":
        this.#attachment(entry);
        return;
      default:
        return;
    }
  }

  #user(entry: Entry): void {
    if (toolResults(entry).length > 0) {
      this.#flushCommand(true);
      this.#toolResults(entry, undefined);
      return;
    }
    if (entry["isMeta"] === true || entry["isCompactSummary"] === true || entry["isVisibleInTranscriptOnly"] === true) return;
    const origin = stringValue(record(entry["origin"])["kind"]);
    const content = record(entry["message"])["content"];
    const text = textOf(content).trim();
    if (origin === "task-notification" || /^<task-notification>/.test(text)) {
      this.#flushCommand(false);
      // Delivered while the agent was idle: whatever it does next is its own doing, not a turn of the user's.
      this.#endTurn("completed");
      this.#taskNotification(text);
      return;
    }
    if (origin !== undefined && origin !== "human") return;
    if (INTERRUPTED.test(text)) {
      this.#flushCommand(false);
      this.#endTurn("interrupted");
      return;
    }
    if (/^<(local-command-stdout|local-command-stderr|local-command-caveat)>/.test(text)) {
      // A command Claude Code ran itself; the agent never saw it.
      this.#command = undefined;
      return;
    }
    const at = this.recorder.at;
    const command = /^<command-name>([\s\S]*?)<\/command-name>/.exec(text);
    if (command !== null) {
      this.#flushCommand(false);
      const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim();
      const name = command[1]!.trim();
      this.#command = { text: `${name.startsWith("/") ? name : `/${name}`}${args ? ` ${args}` : ""}`, at };
      return;
    }
    const bash = /^<bash-input>([\s\S]*?)<\/bash-input>$/.exec(text);
    if (bash !== null) {
      this.#flushCommand(false);
      this.#bashMode(bash[1]!, at);
      return;
    }
    if (/^<bash-stdout>/.test(text)) {
      this.#bashOutput(text);
      return;
    }
    const prompt = promptOf(entry);
    if (prompt === undefined) return;
    this.#flushCommand(false);
    this.#endTurn("completed");
    this.recorder.prompt(prompt, at);
  }

  /** A slash command becomes a prompt once the agent is seen answering it; a local one is dropped. */
  #flushCommand(answered: boolean): void {
    const command = this.#command;
    this.#command = undefined;
    if (command === undefined || !answered) return;
    const at = this.recorder.at;
    this.#endTurn("completed");
    this.recorder.prompt({ text: command.text, attachments: [] }, command.at);
    this.recorder.at = at;
  }

  /** `!command` in Claude Code runs it in the shell and shows the agent its output. */
  #bashMode(command: string, at: number): void {
    this.#endTurn("completed");
    this.recorder.prompt({ text: `!${command}`, attachments: [] }, at);
    this.#bash = `bash-${this.recorder.turnId}`;
    this.recorder.record({ type: "tool.started", tool: { id: this.#bash, name: "Bash", kind: "shell", input: { command } } });
  }

  #bashOutput(text: string): void {
    const toolId = this.#bash;
    this.#bash = undefined;
    if (toolId === undefined) return;
    const stdout = /<bash-stdout>([\s\S]*?)<\/bash-stdout>/.exec(text)?.[1] ?? "";
    const stderr = /<bash-stderr>([\s\S]*?)<\/bash-stderr>/.exec(text)?.[1] ?? "";
    const output = [stdout, stderr].filter((part) => part !== "").join("\n");
    if (output) this.recorder.record({ type: "tool.output", toolId, chunk: output });
    this.recorder.record({ type: "tool.completed", toolId, outcome: stderr && !stdout ? "error" : "success" });
    this.#endTurn("completed");
  }

  #assistant(entry: Entry, parent: string | undefined): void {
    const message = record(entry["message"]);
    const blocks = arrayValue(message["content"]).filter(isRecord);
    if (blocks.length === 0) return;
    // An edit's diff is drawn against the file as it was; its result saved that.
    this.#originals = new Map();
    for (const block of blocks) {
      if (block["type"] !== "tool_use") continue;
      const saved = this.#results.get(stringValue(block["id"]) ?? "");
      const structured = record(saved?.structured);
      const file = stringValue(structured["filePath"]);
      if (file !== undefined && "originalFile" in structured) {
        const original = structured["originalFile"];
        this.#originals.set(resolve(this.options.cwd ?? process.cwd(), file), typeof original === "string" ? original : null);
      }
    }
    if (parent === undefined && textOf(message["content"]) !== "") {
      const code = stringValue(entry["error"]);
      this.#errorReply = code !== undefined ? { text: textOf(message["content"]), code } : undefined;
    }
    this.translate({
      type: "assistant",
      message,
      parent_tool_use_id: parent ?? null,
      ...(entry["error"] !== undefined ? { error: entry["error"] } : {}),
      uuid: entry["uuid"],
    });
    for (const block of blocks) {
      if (block["type"] !== "tool_use") continue;
      const id = stringValue(block["id"]);
      if (id === undefined) continue;
      this.#afterCall(id, stringValue(block["name"]) ?? "", record(block["input"]), parent);
    }
  }

  /**
   * What happened between a tool call and its result, as the live stream
   * would have said it: the approval the user gave, the background task it
   * started, and a subagent's own work.
   */
  #afterCall(id: string, name: string, input: Entry, parent: string | undefined): void {
    const saved = this.#results.get(id);
    const structured = record(saved?.structured);
    if (parent === undefined && saved !== undefined) this.#approval(id, name, input, saved);
    const taskType = stringValue(structured["taskType"]);
    const backgroundTask = stringValue(structured["backgroundTaskId"]);
    const finished = saved !== undefined ? timeOf(saved.entry["timestamp"]) : undefined;
    // How long a command took is only known when nobody had to approve it first.
    const approved = stringValue(record(saved?.entry["permissionDecision"])["source"])?.startsWith("user") ?? false;
    if (
      name === "Bash" && parent === undefined && backgroundTask === undefined && saved !== undefined
      && saved.block["is_error"] !== true && !approved
      && finished !== undefined && finished - this.recorder.at >= FOREGROUND_TASK_MS
    ) {
      // A command still running after a few seconds becomes a task Claude
      // Code reports like a background one (so it can be sent there): it ran
      // as a shell card, which settled when the command did. One that failed
      // is reported as a plain call.
      const at = this.recorder.at;
      this.recorder.at = Math.min(at + FOREGROUND_TASK_MS, finished);
      const description = stringValue(input["description"]) ?? stringValue(input["command"]);
      this.translate({
        type: "system",
        subtype: "task_started",
        tool_use_id: id,
        task_type: "local_bash",
        ...(description !== undefined ? { description } : {}),
      });
      this.recorder.at = at;
      this.#foreground.set(id, description);
    }
    if (backgroundTask !== undefined || taskType === "local_workflow") {
      this.#withParent(parent, () => this.translate({
        type: "system",
        subtype: "task_started",
        task_id: backgroundTask ?? stringValue(structured["taskId"]),
        tool_use_id: id,
        task_type: taskType ?? "local_bash",
        description: stringValue(input["description"]) ?? stringValue(structured["summary"]) ?? stringValue(input["command"]),
        ...(stringValue(structured["workflowName"]) !== undefined ? { workflow_name: structured["workflowName"] } : {}),
      }));
    }
    const subagent = this.#byTool.get(id);
    if (subagent !== undefined && !this.#replayed.has(subagent)) {
      this.#replayed.add(subagent);
      const at = this.recorder.at;
      for (const entry of activeConversation(subagent.entries)) this.#subagentEntry(entry, id);
      this.recorder.at = at;
    }
  }

  #subagentEntry(entry: Entry, parent: string): void {
    const at = timeOf(entry["timestamp"]);
    if (at !== undefined) this.recorder.at = at;
    if (entry["type"] === "assistant") this.#assistant(entry, parent);
    else if (entry["type"] === "user" && toolResults(entry).length > 0) this.#toolResults(entry, parent);
  }

  /** Events from a synthesized message land in the subagent they came from. */
  #withParent(parent: string | undefined, run: () => void): void {
    if (parent === undefined) {
      run();
      return;
    }
    const start = this.recorder.steps.length;
    run();
    for (const step of this.recorder.steps.slice(start)) {
      if (step.type === "event" && step.event.subagentId === undefined) step.event.subagentId = parent;
    }
  }

  /**
   * The user answered a prompt for this call: an approval (Claude Code
   * notes who decided), a question (its answers are in the result), or the
   * plan (leaving plan mode is always theirs). The card is put back as it
   * was asked, then settled the way it was.
   */
  #approval(id: string, name: string, input: Entry, saved: SavedResult): void {
    const decision = record(saved.entry["permissionDecision"]);
    const source = stringValue(decision["source"]);
    const asked = name === "AskUserQuestion" || name === "ExitPlanMode" || (source?.startsWith("user") ?? false);
    if (!asked) return;
    const structured = record(saved.structured);
    const denied = saved.block["is_error"] === true
      && (name !== "AskUserQuestion" || structured["answers"] === undefined);
    this.translate({
      type: "control_request",
      request_id: id,
      request: { subtype: "can_use_tool", tool_name: name, input, tool_use_id: id },
    });
    const answers = isRecord(structured["answers"])
      ? Object.fromEntries(Object.entries(structured["answers"]).map(([question, answer]) => [question, [String(answer)]]))
      : undefined;
    this.emit({
      type: "permission.resolved",
      requestId: id,
      behavior: denied || decision["decision"] === "reject" ? "deny" : "allow",
      ...(source === "user_permanent" ? { scope: "session" as const } : source?.startsWith("user") ? { scope: "once" as const } : {}),
      ...(answers !== undefined ? { answers } : {}),
    });
  }

  #toolResults(entry: Entry, parent: string | undefined): void {
    const blocks = toolResults(entry);
    // Results of parallel calls can share a line or come one per line;
    // translated one by one, each keeps its own structured result.
    for (const block of blocks) {
      this.translate({
        type: "user",
        message: { role: "user", content: [block] },
        parent_tool_use_id: parent ?? null,
        ...(entry["toolUseResult"] !== undefined && blocks.length === 1 ? { tool_use_result: entry["toolUseResult"] } : {}),
        uuid: entry["uuid"],
      });
      const id = stringValue(block["tool_use_id"]);
      if (id === undefined || !this.#foreground.has(id)) continue;
      const summary = this.#foreground.get(id);
      this.#foreground.delete(id);
      this.translate({
        type: "system",
        subtype: "task_notification",
        tool_use_id: id,
        status: "completed",
        ...(summary !== undefined ? { summary } : {}),
      });
    }
  }

  #system(entry: Entry): void {
    const subtype = stringValue(entry["subtype"]);
    switch (subtype) {
      case "model_fallback":
      case "model_refusal_fallback":
      case "model_refusal_no_fallback":
        this.translate({ ...entry, type: "system" });
        return;
      case "turn_duration":
        // Claude Code notes when a turn ended; nothing else says so as exactly.
        this.#endTurn("completed", this.recorder.at);
        return;
      default:
        return;
    }
  }

  #attachment(entry: Entry): void {
    const attachment = record(entry["attachment"]);
    if (attachment["type"] !== "queued_command") return;
    const prompt = attachment["prompt"];
    const mode = stringValue(attachment["commandMode"]);
    if (mode === "task-notification") {
      this.#taskNotification(textOf(prompt));
      return;
    }
    if (mode !== "prompt") return;
    // Typed while the agent worked, and taken into the running turn.
    const attachments = imagesOf(prompt);
    const input = { text: stripImageMarkers(textOf(prompt).trim(), attachments.length), attachments };
    const at = timeOf(attachment["timestamp"]) ?? this.recorder.at;
    if (this.recorder.turnId === undefined) this.recorder.prompt(input, at);
    else this.recorder.steer(input, at);
  }

  /** A background task (shell, agent, workflow) reported back. */
  #taskNotification(text: string): void {
    const tag = (name: keyof typeof TASK_TAG_RE) => TASK_TAG_RE[name].exec(text)?.[1]?.trim();
    const taskId = tag("task-id");
    const toolUseId = tag("tool-use-id");
    if (taskId === undefined && toolUseId === undefined) return;
    const status = tag("status");
    const summary = tag("summary");
    this.translate({
      type: "system",
      subtype: "task_notification",
      ...(taskId !== undefined ? { task_id: taskId } : {}),
      ...(toolUseId !== undefined ? { tool_use_id: toolUseId } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(summary !== undefined ? { summary } : {}),
    });
  }
}

// ---- prompts ----------------------------------------------------------------

/** A line the user typed as a prompt: its text without image markers, and its pictures. */
function promptOf(entry: Entry): HistoryInput | undefined {
  if (entry["type"] !== "user" || entry["isMeta"] === true || entry["isCompactSummary"] === true) return undefined;
  if (entry["isVisibleInTranscriptOnly"] === true || toolResults(entry).length > 0) return undefined;
  const origin = stringValue(record(entry["origin"])["kind"]);
  if (origin !== undefined && origin !== "human") return undefined;
  const content = record(entry["message"])["content"];
  const text = textOf(content).trim();
  if (INTERRUPTED.test(text)) return undefined;
  if (/^<(command-name|command-message|local-command-[a-z]+|bash-input|bash-stdout|task-notification)>/.test(text)) return undefined;
  const attachments = imagesOf(content);
  if (!text && attachments.length === 0) return undefined;
  return { text: stripImageMarkers(text, attachments.length), attachments };
}

/** `[Image #1]` stands in the text for a picture that's attached; the picture shows on its own. */
function stripImageMarkers(text: string, images: number): string {
  if (images === 0) return text;
  return text.replace(/ ?\[Image #\d+\] ?/g, (match) => (match.startsWith(" ") && match.endsWith(" ") ? " " : "")).trim();
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  return arrayValue(content)
    .map((block) => (record(block)["type"] === "text" ? stringValue(record(block)["text"]) ?? "" : ""))
    .filter((text) => text !== "")
    .join("\n\n");
}

function imagesOf(content: unknown): HistoryAttachment[] {
  return arrayValue(content).flatMap((value): HistoryAttachment[] => {
    const block = record(value);
    if (block["type"] !== "image") return [];
    const source = record(block["source"]);
    const data = stringValue(source["data"]);
    if (source["type"] === "base64" && data !== undefined) {
      const mediaType = stringValue(source["media_type"]);
      return [{ kind: "image", data, ...(mediaType !== undefined ? { mediaType } : {}) }];
    }
    return [];
  });
}

/** A short line for a list: the start of the prompt, run together. */
function summaryText(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

function toolResults(entry: Entry): Entry[] {
  if (entry["type"] !== "user") return [];
  return arrayValue(record(entry["message"])["content"]).filter(
    (block): block is Entry => isRecord(block) && block["type"] === "tool_result",
  );
}

function record(value: unknown): Entry {
  return isRecord(value) ? value : {};
}

function isRecord(value: unknown): value is Entry {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
