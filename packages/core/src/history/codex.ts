import { open, stat } from "node:fs/promises";
import { basename } from "node:path";
import type { AgentEvent } from "../types/events.js";
import { mergeEnvironment } from "../internal/platform.js";
import { CODEX_CAPABILITIES } from "../providers/codex.js";
import { CodexJsonRpcClient, type CodexRpcConnection, type CodexRpcMessage } from "../providers/codex/protocol.js";
import { plainReply } from "../providers/codex/directives.js";
import { CodexSession } from "../providers/codex/session.js";
import {
  HistoryRecorder,
  timeOf,
  type HistoryAttachment,
  type HistoryInput,
  type HistoryQuote,
  type SessionHistory,
  type SessionSummary,
} from "./types.js";

type JsonObject = Record<string, unknown>;

/** Threads per thread/list page, and the most pages one listing reads. */
const PAGE_SIZE = 100;
const MAX_PAGES = 50;
const REQUEST_TIMEOUT_MS = 60_000;

/**
 * Codex's saved threads, read through its own app-server: it knows every
 * version of its rollout files, so the turns and items come back as the
 * live protocol has them.
 */
export class CodexHistory {
  readonly #connection: CodexRpcConnection;

  private constructor(connection: CodexRpcConnection) {
    this.#connection = connection;
  }

  /** Start `codex app-server` for reading history; close it when done. */
  static async open(binary: string, options: { cwd?: string; env?: Record<string, string> } = {}): Promise<CodexHistory> {
    const client = CodexJsonRpcClient.spawn(binary, {
      cwd: options.cwd ?? process.cwd(),
      env: mergeEnvironment([process.env, options.env]),
    });
    return CodexHistory.over(client);
  }

  /** Over a connection that is already there (tests, or an embedder's own transport). */
  static async over(connection: CodexRpcConnection): Promise<CodexHistory> {
    try {
      await connection.request("initialize", {
        clientInfo: { name: "klein-kit", title: "Klein Kit", version: "1.4.0-next.1" },
        capabilities: { experimentalApi: true, requestAttestation: false },
      }, REQUEST_TIMEOUT_MS);
      connection.notify("initialized");
    } catch (error) {
      await connection.close().catch(() => undefined);
      throw error;
    }
    return new CodexHistory(connection);
  }

  /** The user's threads (not subagents', not archived ones), newest first. */
  async list(): Promise<SessionSummary[]> {
    const summaries: SessionSummary[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      // By creation, which pages stably: a thread updated meanwhile can't move across a page boundary.
      const response = objectOrEmpty(await this.#connection.request("thread/list", {
        limit: PAGE_SIZE,
        ...(cursor !== undefined ? { cursor } : {}),
      }, REQUEST_TIMEOUT_MS));
      for (const value of arrayValue(response["data"])) {
        const summary = summaryOf(objectOrEmpty(value));
        if (summary !== undefined && !seen.has(summary.nativeSessionId)) {
          seen.add(summary.nativeSessionId);
          summaries.push(summary);
        }
      }
      const next = stringValue(response["nextCursor"]);
      if (next === undefined || next === cursor) break;
      cursor = next;
    }
    return summaries.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** A thread with all its turns, and the threads of the agents it spawned. */
  async read(threadId: string): Promise<SessionHistory> {
    const thread = await this.#thread(threadId);
    const replay = new CodexReplay(thread, (id) => this.#thread(id).catch(() => undefined));
    await replay.run(await itemTimes(stringValue(thread["path"])));
    const name = stringValue(thread["name"])?.trim();
    const createdAt = timeOf(thread["createdAt"]) ?? Date.now();
    const model = stringValue(thread["model"]);
    return {
      provider: "codex",
      nativeSessionId: threadId,
      cwd: stringValue(thread["cwd"]) ?? process.cwd(),
      ...(name ? { title: name } : {}),
      ...(model !== undefined ? { model } : {}),
      createdAt,
      updatedAt: timeOf(thread["updatedAt"]) ?? createdAt,
      steps: replay.recorder.steps,
    };
  }

  async #thread(threadId: string): Promise<JsonObject> {
    const response = objectOrEmpty(await this.#connection.request(
      "thread/read",
      { threadId, includeTurns: true },
      REQUEST_TIMEOUT_MS,
    ));
    const thread = objectOrEmpty(response["thread"]);
    if (stringValue(thread["id"]) === undefined) throw new Error(`Codex has no thread ${threadId}`);
    return thread;
  }

  close(): Promise<void> {
    return this.#connection.close();
  }
}

function summaryOf(thread: JsonObject): SessionSummary | undefined {
  const id = stringValue(thread["id"]);
  const cwd = stringValue(thread["cwd"]);
  if (id === undefined || cwd === undefined || thread["ephemeral"] === true) return undefined;
  // Spawned agents belong to the thread that started them.
  if (stringValue(thread["parentThreadId"]) !== undefined) return undefined;
  const preview = previewText(stringValue(thread["preview"]) ?? "");
  const name = stringValue(thread["name"])?.trim();
  if (!preview && !name) return undefined;
  const createdAt = timeOf(thread["createdAt"]) ?? 0;
  const model = stringValue(thread["model"]);
  const branch = stringValue(objectOrEmpty(thread["gitInfo"])["branch"]);
  const path = stringValue(thread["path"]);
  return {
    provider: "codex",
    nativeSessionId: id,
    cwd,
    title: name || preview,
    ...(name && preview ? { preview } : {}),
    createdAt,
    updatedAt: timeOf(thread["updatedAt"]) ?? createdAt,
    ...(model !== undefined ? { model } : {}),
    ...(branch !== undefined ? { branch } : {}),
    ...(path !== undefined ? { path } : {}),
  };
}

/** The first line of a prompt that says something, without the context blocks clients put ahead of it. */
function previewText(text: string): string {
  const line = unwrapPrompt(text).text.replace(/\s+/g, " ").trim();
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

// ---- replay -----------------------------------------------------------------

/** No app-server behind it: the replay hands the session its notifications. */
const IDLE_CONNECTION: CodexRpcConnection = {
  request: () => Promise.reject(new Error("a replayed Codex thread runs nothing")),
  notify: () => undefined,
  respond: () => undefined,
  respondError: () => undefined,
  onMessage: () => () => undefined,
  onInvalidMessage: () => () => undefined,
  onExit: () => () => undefined,
  close: () => Promise.resolve(),
};

class CodexReplay extends CodexSession {
  readonly recorder: HistoryRecorder;
  readonly #thread: JsonObject;
  readonly #threadId: string;
  readonly #load: (threadId: string) => Promise<JsonObject | undefined>;
  /** Spawned agents' threads already replayed into their cards. */
  readonly #replayed = new Set<string>();
  /** Agents to replay once the item that started them has been translated. */
  #spawned: string[] = [];

  constructor(thread: JsonObject, load: (threadId: string) => Promise<JsonObject | undefined>) {
    super(CODEX_CAPABILITIES, { cwd: stringValue(thread["cwd"]) ?? process.cwd(), permissionMode: "ask" }, IDLE_CONNECTION);
    this.#thread = thread;
    this.#threadId = stringValue(thread["id"]) ?? "";
    this.#load = load;
    this.recorder = new HistoryRecorder("codex", this.#threadId);
    const publish = this.hub.publish.bind(this.hub);
    this.hub.publish = (event) => {
      publish(event);
      this.#published(event);
    };
  }

  /** Every event as the session publishes it, scoped to the subagent it came from. */
  #published(event: AgentEvent): void {
    this.recorder.record(event);
    // A subagent's card now exists; its own thread is read in after the item that started it.
    if (event.type === "subagent.started" && event.subagentId === undefined && !this.#replayed.has(event.subagent.id)) {
      this.#spawned.push(event.subagent.id);
    }
  }

  async run(times: ItemTimes): Promise<void> {
    this.recorder.at = timeOf(this.#thread["createdAt"]) ?? 0;
    // The thread id makes the session tell its own notifications from its agents'.
    this.receive({ method: "thread/started", params: { thread: { id: this.#threadId, model: this.#thread["model"] } } });
    for (const turn of arrayValue(this.#thread["turns"]).map(objectOrEmpty)) await this.#turn(turn, times);
  }

  /** An item's start and end, each translated at the time it happened. */
  #item(original: JsonObject, turnId: string | undefined, times: ItemTimes, threadId?: string): void {
    const text = original["type"] === "agentMessage" ? stringValue(original["text"]) : undefined;
    const item = text !== undefined ? { ...original, text: plainReply(text) } : original;
    const time = times.get(stringValue(item["id"]) ?? "");
    if (time?.started !== undefined) this.recorder.at = time.started;
    this.receive(this.#notification("item/started", { turnId, item }, threadId));
    if (time?.completed !== undefined) this.recorder.at = time.completed;
    this.receive(this.#notification("item/completed", { turnId, item }, threadId));
  }

  async #turn(turn: JsonObject, times: ItemTimes): Promise<void> {
    const turnId = stringValue(turn["id"]);
    const startedAt = timeOf(turn["startedAt"]) ?? this.recorder.at;
    const completedAt = timeOf(turn["completedAt"]);
    this.recorder.at = startedAt;
    let prompted = false;
    for (const item of inStartOrder(arrayValue(turn["items"]).map(objectOrEmpty), times)) {
      const type = stringValue(item["type"]);
      if (type === "userMessage") {
        const input = promptOf(item);
        if (!input.text && input.attachments.length === 0 && input.quotes === undefined) continue;
        const sent = times.get(stringValue(item["id"]) ?? "")?.started;
        // Later ones in the same turn were steered into it.
        if (prompted) this.recorder.steer(input, sent ?? this.recorder.at);
        else this.recorder.prompt(input, sent ?? startedAt, turnId);
        prompted = true;
        continue;
      }
      if (type === "enteredReviewMode" && !prompted) {
        const review = stringValue(item["review"]);
        this.recorder.prompt({ text: review ? `Review ${review}` : "Review", attachments: [] }, startedAt, turnId);
        prompted = true;
        continue;
      }
      if (type === "exitedReviewMode") {
        const review = stringValue(item["review"]);
        if (review) this.receive(this.#notification("item/completed", { item: { type: "agentMessage", id: stringValue(item["id"]), text: plainReply(review) } }));
        continue;
      }
      this.#item(item, turnId, times);
      const at = this.recorder.at;
      await this.#replaySpawned();
      this.recorder.at = at;
    }
    if (completedAt !== undefined) this.recorder.at = completedAt;
    const status = stringValue(turn["status"]);
    if (status === "failed") {
      const error = objectOrEmpty(turn["error"]);
      const info = error["codexErrorInfo"];
      const code = typeof info === "string" ? info : Object.keys(objectOrEmpty(info))[0];
      this.recorder.endTurn("error", {
        error: stringValue(error["message"]) ?? "Codex turn failed",
        ...(code !== undefined ? { code } : {}),
        ...(completedAt !== undefined ? { at: completedAt } : {}),
      });
    } else {
      this.recorder.endTurn(status === "completed" ? "completed" : "interrupted", completedAt !== undefined ? { at: completedAt } : {});
    }
  }

  /** Each agent the last item spawned: its own turns, scoped to its card, and how it ended. */
  async #replaySpawned(): Promise<void> {
    while (this.#spawned.length > 0) {
      const id = this.#spawned.shift()!;
      if (this.#replayed.has(id)) continue;
      this.#replayed.add(id);
      const thread = await this.#load(id);
      if (thread === undefined) continue;
      const times = await itemTimes(stringValue(thread["path"]));
      const at = this.recorder.at;
      // Its task is the first thing it was sent; agents started through the agent tools carry none of their own.
      const task = arrayValue(objectOrEmpty(arrayValue(thread["turns"])[0])["items"])
        .map(objectOrEmpty)
        .find((item) => item["type"] === "userMessage");
      const taskText = task !== undefined ? promptOf(task).text : "";
      if (taskText) this.emit({ type: "subagent.started", subagent: { id, native: true, background: true, task: taskText } });
      for (const turn of arrayValue(thread["turns"]).map(objectOrEmpty)) {
        const turnId = stringValue(turn["id"]);
        this.recorder.at = timeOf(turn["startedAt"]) ?? this.recorder.at;
        for (const item of inStartOrder(arrayValue(turn["items"]).map(objectOrEmpty), times)) {
          // Its task is on its card already.
          if (item["type"] === "userMessage") continue;
          this.#item(item, turnId, times, id);
        }
        this.recorder.at = timeOf(turn["completedAt"]) ?? this.recorder.at;
        this.receive(this.#notification("turn/completed", { turn: { id: turnId, status: turn["status"] } }, id));
      }
      this.recorder.at = at;
    }
  }

  #notification(method: string, params: JsonObject, threadId = this.#threadId): CodexRpcMessage {
    return { method, params: { threadId, ...params } };
  }
}

type ItemTimes = Map<string, { started?: number; completed?: number }>;

const ITEM_COMPLETED_NEEDLE = Buffer.from('"item_completed"');
const ITEM_TIMES_CHUNK = 256 * 1024;
const itemTimesCache = new Map<string, { size: number; mtimeMs: number; times: ItemTimes }>();

/**
 * When each item of a thread started and finished, from its rollout file:
 * app-server returns a turn's items in the order they finished, but a turn
 * running several at once showed them in the order they started.
 */
async function itemTimes(path: string | undefined): Promise<ItemTimes> {
  const times: ItemTimes = new Map();
  if (path === undefined) return times;
  try {
    const info = await stat(path);
    const cached = itemTimesCache.get(path);
    if (cached !== undefined && cached.size === info.size && cached.mtimeMs === info.mtimeMs) {
      return cached.times;
    }
    const handle = await open(path, "r");
    try {
      const buf = Buffer.allocUnsafe(Math.min(ITEM_TIMES_CHUNK, Math.max(info.size, 1)));
      let remainder: Buffer = Buffer.alloc(0);
      let pos = 0;
      const parseRaw = (line: string): void => {
        let payload: JsonObject;
        try {
          payload = objectOrEmpty(objectOrEmpty(JSON.parse(line) as unknown)["payload"]);
        } catch {
          return;
        }
        if (payload["type"] !== "item_completed") return;
        const id = stringValue(objectOrEmpty(payload["item"])["id"]);
        if (id === undefined) return;
        const started = numberValue(payload["started_at_ms"]);
        const completed = numberValue(payload["completed_at_ms"]);
        times.set(id, { ...(started !== undefined ? { started } : {}), ...(completed !== undefined ? { completed } : {}) });
      };

      for (;;) {
        const { bytesRead } = await handle.read(buf, 0, buf.length, pos);
        if (bytesRead === 0) break;
        pos += bytesRead;
        const slice = buf.subarray(0, bytesRead);
        const lastNl = slice.lastIndexOf(0x0a);
        if (lastNl < 0) {
          remainder = remainder.length > 0 ? Buffer.concat([remainder, slice]) : Buffer.from(slice);
          continue;
        }
        const combined = remainder.length > 0 ? Buffer.concat([remainder, slice]) : slice;
        const completeEnd = remainder.length + lastNl + 1;
        const view = completeEnd === combined.length ? combined : combined.subarray(0, completeEnd);
        let hit = view.indexOf(ITEM_COMPLETED_NEEDLE, 0);
        while (hit >= 0) {
          const lineEnd = view.indexOf(0x0a, hit);
          if (lineEnd < 0) break;
          const prevNl = hit > 0 ? view.lastIndexOf(0x0a, hit - 1) : -1;
          const lineStart = prevNl < 0 ? 0 : prevNl + 1;
          const trimmedEnd = lineEnd > lineStart && view[lineEnd - 1] === 0x0d ? lineEnd - 1 : lineEnd;
          if (trimmedEnd > lineStart) parseRaw(view.toString("utf8", lineStart, trimmedEnd));
          if (lineEnd + 1 >= completeEnd) break;
          hit = view.indexOf(ITEM_COMPLETED_NEEDLE, lineEnd + 1);
        }
        remainder = completeEnd < combined.length ? Buffer.from(combined.subarray(completeEnd)) : Buffer.alloc(0);
      }
      if (remainder.length >= ITEM_COMPLETED_NEEDLE.length && remainder.includes(ITEM_COMPLETED_NEEDLE)) {
        parseRaw(remainder.toString("utf8"));
      }
    } finally {
      await handle.close();
    }
    if (itemTimesCache.size >= 512) itemTimesCache.clear();
    itemTimesCache.set(path, { size: info.size, mtimeMs: info.mtimeMs, times });
  } catch {
    // Without the file, the items keep app-server's order and their turn's times.
  }
  return times;
}

/** Items by when they started; one with no recorded start keeps its place after the one before it. */
function inStartOrder(items: JsonObject[], times: ItemTimes): JsonObject[] {
  let last = -Infinity;
  const keyed = items.map((item, index) => {
    const started = times.get(stringValue(item["id"]) ?? "")?.started;
    if (started !== undefined) last = started;
    return { item, index, key: started ?? last };
  });
  return keyed.sort((a, b) => a.key - b.key || a.index - b.index).map((entry) => entry.item);
}

/** What the user sent: what they typed, the files and pictures with it, and the passages it quoted. */
function promptOf(item: JsonObject): HistoryInput {
  const texts: string[] = [];
  const attachments: HistoryAttachment[] = [];
  const quotes: HistoryQuote[] = [];
  for (const part of arrayValue(item["content"]).map(objectOrEmpty)) {
    switch (part["type"]) {
      case "text": {
        const typed = unwrapPrompt(stringValue(part["text"]) ?? "");
        attachments.push(...typed.attachments);
        quotes.push(...(typed.quotes ?? []));
        if (typed.text) texts.push(typed.text);
        break;
      }
      case "image": {
        const url = stringValue(part["url"]);
        const data = url !== undefined ? /^data:([^;,]+);base64,(.*)$/s.exec(url) : null;
        if (data !== null) attachments.push({ kind: "image", mediaType: data[1]!, data: data[2]! });
        break;
      }
      case "localImage": {
        const path = stringValue(part["path"]);
        if (path !== undefined) attachments.push({ kind: "image", path, name: basename(path) });
        break;
      }
      default:
        // Skills and mentions are named in the text already.
        break;
    }
  }
  const text = texts.join("\n\n");
  const images = attachments.some((attachment) => attachment.kind === "image");
  return {
    text: images ? text.replace(/ ?\[Image #\d+\] ?/g, " ").trim() : text,
    attachments,
    ...(quotes.length > 0 ? { quotes } : {}),
  };
}

const REQUEST = /(?:^|\n)## My request(?: for Codex)?:[ \t]*\n?/;

/**
 * The desktop app sends the user's words under `## My request:`, after what
 * it adds: the files they attached or pasted (as `## name: path` lines),
 * passages of earlier replies they annotated, and the state of its browser.
 * Clients also put context ahead in tags of their own. None of that is the
 * user's words; the files and passages are what went with them.
 */
export function unwrapPrompt(raw: string): HistoryInput {
  let text = answersOf(raw);
  const attachments: HistoryAttachment[] = [];
  const quotes: HistoryQuote[] = [];
  const request = REQUEST.exec(text);
  if (request !== null) {
    const preamble = text.slice(0, request.index);
    text = text.slice(request.index + request[0].length);
    for (const section of preamble.split(/\n(?=# )/)) {
      if (!/^\s*# Files (?:mentioned|pasted) by the user:/.test(section)) continue;
      for (const match of section.matchAll(/^## (.+?): (\/.+)$/gm)) {
        const path = match[2]!.trim();
        attachments.push({ kind: IMAGE_FILE.test(path) ? "image" : "file", name: match[1]!.trim(), path });
      }
    }
    const annotated = /<response-annotations>\s*([\s\S]*?)\s*<\/response-annotations>/.exec(preamble);
    if (annotated !== null) {
      try {
        for (const entry of arrayValue(JSON.parse(annotated[1]!) as unknown).map(objectOrEmpty)) {
          const quoted = stringValue(entry["text"]);
          const note = stringValue(entry["annotation"])?.trim();
          if (quoted) quotes.push({ text: quoted, ...(note ? { note } : {}) });
        }
      } catch {
        // Unreadable annotations leave the request as it is.
      }
    }
  }
  return { text: withoutContext(text).trim(), attachments, ...(quotes.length > 0 ? { quotes } : {}) };
}

const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp|bmp|heic|heif|avif)$/i;

/** Context a client wraps in a tag of its own (the browser's state, the time, the environment), wherever it sits. */
function withoutContext(text: string): string {
  return text.replace(/<([a-z][a-z0-9_-]*context)\b[^>]*>[\s\S]*?<\/\1>\s*/gi, "");
}

/** The desktop app sends a reply to the agent's question as its answers in a tag; the answers are what the user said. */
function answersOf(text: string): string {
  const reply = /^\s*<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>\s*$/.exec(text);
  if (reply === null) return text;
  try {
    const answers = arrayValue(JSON.parse(reply[1]!) as unknown)
      .map((entry) => stringValue(objectOrEmpty(entry)["answer"]))
      .filter((answer): answer is string => answer !== undefined && answer.trim() !== "");
    return answers.length > 0 ? answers.join("\n\n") : text;
  } catch {
    return text;
  }
}

function objectOrEmpty(value: unknown): JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : {};
}

function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
