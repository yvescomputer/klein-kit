import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { environmentValue, opencodeAuthPath, pathForPlatform, piAgentDirectory, userHome } from "../internal/platform.js";
import { loadActivityCache, noteRead, saveActivityCache, type CachedFile, type CallRecord } from "./cache.js";
import type { DailyActivity, LocalActivity } from "./types.js";
import { homedir } from "node:os";

/**
 * Token use per local day, read from each agent's own session logs: Claude
 * Code's and Codex's JSONL transcripts, Pi's session files, and OpenCode's
 * SQLite store. The logs are large (gigabytes for a busy month) and append-
 * mostly, so:
 * - Each file's parsed calls and parser state are cached per path; pure appends
 *   are verified via inode + tail-byte signature and scanned incrementally from
 *   the last complete newline offset instead of re-reading from byte 0.
 * - Raw chunks are scanned at the Buffer byte level before UTF-8 decoding, so
 *   non-matching lines (multi-MB tool outputs, diffs) never allocate JS strings.
 * - With a cache file, those results outlive the process (cache.ts).
 * - Directory traversal and file scans run with bounded concurrency.
 */

type Json = Record<string, unknown>;

export interface ActivityContext {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  /** Epoch ms of the period's first local midnight. */
  since: number;
}

interface LineParser<S> {
  name: string;
  createState(): S;
  /** What `restore` needs beside the calls to go on where a scan ended. */
  save?(state: S): unknown;
  restore(calls: CallRecord[], saved: unknown): S;
  pushLine(line: string, path: string, state: S, out: CallRecord[]): void;
}

const fileCache = new Map<string, CachedFile>();
const SCAN_CHUNK_BYTES = 256 * 1024;
const TAIL_SIG_BYTES = 64;
const MAX_CONCURRENT_SCANS = 12;

const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const record = (value: unknown): Json => (isRecord(value) ? value : {});
const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);
const str = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

// Fast DST-exact localDay cache: stores [dayStartMs, dayEndMs, "YYYY-MM-DD"].
let cachedDayStart = 0;
let cachedDayEnd = 0;
let cachedDayLabel = "";
const dayWindowCache: Array<{ start: number; end: number; label: string }> = [];
const MAX_DAY_WINDOWS = 40;

/** YYYY-MM-DD in local time. */
export function localDay(at: number): string {
  if (at >= cachedDayStart && at < cachedDayEnd) return cachedDayLabel;
  for (let i = 0; i < dayWindowCache.length; i++) {
    const win = dayWindowCache[i]!;
    if (at >= win.start && at < win.end) {
      cachedDayStart = win.start;
      cachedDayEnd = win.end;
      cachedDayLabel = win.label;
      return win.label;
    }
  }
  const date = new Date(at);
  const year = date.getFullYear();
  const month = date.getMonth();
  const day = date.getDate();
  const m = month + 1;
  const label = `${year}-${m < 10 ? "0" : ""}${m}-${day < 10 ? "0" : ""}${day}`;
  const start = new Date(year, month, day, 0, 0, 0, 0).getTime();
  const end = new Date(year, month, day + 1, 0, 0, 0, 0).getTime();
  cachedDayStart = start;
  cachedDayEnd = end;
  cachedDayLabel = label;
  if (dayWindowCache.length >= MAX_DAY_WINDOWS) dayWindowCache.shift();
  dayWindowCache.push({ start, end, label });
  return label;
}

function timestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
  if (typeof value === "string") {
    const at = Date.parse(value);
    return Number.isFinite(at) ? at : undefined;
  }
  return undefined;
}

interface ScannedFileInfo {
  path: string;
  size: number;
  mtimeMs: number;
  ino: number;
}

async function collectJsonlFiles(
  dir: string,
  since: number,
  out: ScannedFileInfo[],
  filter?: (name: string, isDirectory: boolean) => boolean,
): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  const subdirs: string[] = [];
  const filePaths: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (filter && !filter(entry.name, true)) continue;
      subdirs.push(path);
    } else if (entry.isFile()) {
      const match = filter ? filter(entry.name, false) : entry.name.endsWith(".jsonl");
      if (match) filePaths.push(path);
    }
  }
  await Promise.all([
    ...subdirs.map((sub) => collectJsonlFiles(sub, since, out, filter)),
    ...filePaths.map(async (path) => {
      try {
        const info = await stat(path);
        if (info.mtimeMs >= since) {
          out.push({ path, size: info.size, mtimeMs: info.mtimeMs, ino: info.ino });
        }
      } catch {
        // Gone since the listing.
      }
    }),
  ]);
}

function bufferMatchesAny(buf: Buffer, start: number, end: number, needles: readonly Buffer[]): boolean {
  const len = end - start;
  const sub = start === 0 && end === buf.length ? buf : buf.subarray(start, end);
  for (let i = 0; i < needles.length; i++) {
    const needle = needles[i]!;
    if (needle.length <= len && sub.indexOf(needle) >= 0) return true;
  }
  return false;
}

/**
 * Scan raw bytes of `path` starting at `startOffset` in 256KB chunks using
 * needle-first native `Buffer.indexOf` scanning: jumps directly to lines
 * containing a target byte needle without scanning or decoding non-matching
 * lines (multi-MB tool outputs, diffs, etc.). Returns the exact byte offset of
 * the last complete newline processed plus a tail signature for future
 * incremental appends.
 */
async function scanRange<S>(
  handle: Awaited<ReturnType<typeof open>>,
  path: string,
  startOffset: number,
  fileSize: number,
  needles: readonly Buffer[],
  parser: LineParser<S>,
  state: S,
  out: CallRecord[],
): Promise<{ tailOffset: number; tailSignature: Buffer }> {
  const bytesToRead = fileSize - startOffset;
  const chunkSize = Math.min(SCAN_CHUNK_BYTES, Math.max(bytesToRead, 1));
  const readBuf = Buffer.allocUnsafe(chunkSize);
  let pos = startOffset;
  let carried = 0;
  let lastCompleteOffset = startOffset;
  let lastSig = Buffer.alloc(0);

  // A single tool result can span many chunks. Keep only the overlap needed
  // for split markers and the append signature. Read the whole line back
  // only if it contains a usage marker.
  const overlap = Math.max(TAIL_SIG_BYTES, ...needles.map((needle) => needle.length - 1));
  let longLine = false;
  let matched = false;
  const parseLongLine = async (end: number) => {
    const line = Buffer.allocUnsafe(end - lastCompleteOffset);
    let offset = 0;
    while (offset < line.length) {
      const { bytesRead } = await handle.read(line, offset, line.length - offset, lastCompleteOffset + offset);
      if (!bytesRead) return; // Truncated during the scan.
      offset += bytesRead;
    }
    const trimmed = line[line.length - 1] === 0x0d ? line.length - 1 : line.length;
    parser.pushLine(line.toString("utf8", 0, trimmed), path, state, out);
  };

  const captureSig = (buf: Buffer, endIdx: number): void => {
    const sigLen = Math.min(TAIL_SIG_BYTES, endIdx);
    if (sigLen > 0) {
      lastSig = Buffer.from(buf.subarray(endIdx - sigLen, endIdx));
    }
  };

  const singleNeedle = needles.length === 1 ? needles[0]! : undefined;
  const nextNeedlePos = singleNeedle === undefined ? new Int32Array(needles.length) : undefined;

  while (pos < fileSize) {
    const toRead = Math.min(chunkSize - carried, fileSize - pos);
    const { bytesRead } = await handle.read(readBuf, carried, toRead, pos);
    if (bytesRead === 0) break;
    const chunkStart = pos - carried;
    const chunk = readBuf.subarray(0, carried + bytesRead);
    pos += bytesRead;
    carried = 0;
    const lastNlInChunk = chunk.lastIndexOf(0x0a);

    if (lastNlInChunk < 0) {
      if (pos === fileSize && !longLine) {
        carried = chunk.length;
        break;
      }
      matched ||= bufferMatchesAny(chunk, 0, chunk.length, needles);
      if (pos === fileSize) {
        if (matched) await parseLongLine(pos);
        break;
      }
      longLine = true;
      carried = Math.min(overlap, chunk.length, chunkSize - 1);
      chunk.copy(readBuf, 0, chunk.length - carried);
      continue;
    }

    let start = 0;
    if (longLine) {
      const end = chunk.indexOf(0x0a);
      if (matched || bufferMatchesAny(chunk, 0, end, needles)) await parseLongLine(chunkStart + end);
      start = end + 1;
      longLine = false;
      matched = false;
    }
    const completeView = chunk.subarray(start, lastNlInChunk + 1);
    const completeEnd = completeView.length;
    let searchFrom = 0;

    if (singleNeedle !== undefined) {
      let hit = completeView.indexOf(singleNeedle, searchFrom);
      while (hit >= 0) {
        const lineEnd = completeView.indexOf(0x0a, hit);
        if (lineEnd < 0) break;
        const prevNl = hit > 0 ? completeView.lastIndexOf(0x0a, hit - 1) : -1;
        const lineStart = prevNl < 0 ? 0 : prevNl + 1;
        const trimmedEnd = lineEnd > lineStart && completeView[lineEnd - 1] === 0x0d ? lineEnd - 1 : lineEnd;
        if (trimmedEnd > lineStart) {
          parser.pushLine(completeView.toString("utf8", lineStart, trimmedEnd), path, state, out);
        }
        searchFrom = lineEnd + 1;
        if (searchFrom >= completeEnd) break;
        hit = completeView.indexOf(singleNeedle, searchFrom);
      }
    } else {
      const cachedPos = nextNeedlePos!;
      cachedPos.fill(-2);
      while (searchFrom < completeEnd) {
        let earliest = -1;
        for (let i = 0; i < needles.length; i++) {
          let p = cachedPos[i]!;
          if (p === -2 || (p >= 0 && p < searchFrom)) {
            p = completeView.indexOf(needles[i]!, searchFrom);
            cachedPos[i] = p;
          }
          if (p >= 0 && (earliest < 0 || p < earliest)) earliest = p;
        }
        if (earliest < 0) break;
        const lineEnd = completeView.indexOf(0x0a, earliest);
        if (lineEnd < 0) break;
        const prevNl = earliest > 0 ? completeView.lastIndexOf(0x0a, earliest - 1) : -1;
        const lineStart = prevNl < 0 ? 0 : prevNl + 1;
        const trimmedEnd = lineEnd > lineStart && completeView[lineEnd - 1] === 0x0d ? lineEnd - 1 : lineEnd;
        if (trimmedEnd > lineStart) {
          parser.pushLine(completeView.toString("utf8", lineStart, trimmedEnd), path, state, out);
        }
        searchFrom = lineEnd + 1;
      }
    }

    lastCompleteOffset = chunkStart + lastNlInChunk + 1;
    captureSig(chunk, lastNlInChunk + 1);

    // Carry ordinary partial lines directly. For long tails leave room to
    // make progress even if the next read still has no newline.
    const tail = chunk.subarray(lastNlInChunk + 1);
    carried = tail.length;
    if (carried > chunkSize / 2 && pos < fileSize) {
      longLine = true;
      matched = bufferMatchesAny(tail, 0, carried, needles);
      carried = Math.min(overlap, carried);
    }
    tail.copy(readBuf, 0, tail.length - carried);
  }

  if (carried > 0 && bufferMatchesAny(readBuf, 0, carried, needles)) {
    const end = readBuf[carried - 1] === 0x0d ? carried - 1 : carried;
    parser.pushLine(readBuf.toString("utf8", 0, end), path, state, out);
  }

  return { tailOffset: lastCompleteOffset, tailSignature: lastSig };
}

async function scanFile<S>(
  file: ScannedFileInfo,
  needles: readonly Buffer[],
  parser: LineParser<S>,
): Promise<CallRecord[]> {
  const cached = fileCache.get(file.path);
  if (cached !== undefined && cached.size === file.size && cached.mtimeMs === file.mtimeMs) {
    return cached.calls;
  }

  const handle = await open(file.path, "r");
  try {
    // Incremental append fast path: file grew, same inode, cache was not externally mutated,
    // and we have a complete newline offset + tail signature to prove prefix integrity.
    if (
      cached !== undefined
      && file.size > cached.size
      && cached.ino === file.ino
      && cached.ownCalls === cached.calls
      && cached.tailOffset !== undefined
      && cached.tailOffset > 0
      && cached.tailOffset <= file.size
      && cached.tailSignature !== undefined
      && cached.tailSignature.length > 0
      && (cached.parserState !== undefined || cached.savedState !== undefined)
      && (cached.parser === undefined || cached.parser === parser.name)
    ) {
      const sigLen = cached.tailSignature.length;
      const checkBuf = Buffer.allocUnsafe(sigLen);
      const { bytesRead } = await handle.read(checkBuf, 0, sigLen, cached.tailOffset - sigLen);
      if (bytesRead === sigLen && checkBuf.equals(cached.tailSignature)) {
        // Only if the prior scan ended cleanly on a newline (no unterminated trailing line),
        // we can append directly to cached.calls; otherwise tailOffset is before the last partial
        // line, so we only use incremental append when cached.tailOffset === cached.size.
        if (cached.tailOffset === cached.size) {
          const state = (cached.parserState ??= parser.restore(cached.calls, cached.savedState)) as S;
          cached.savedState = undefined;
          noteRead(file.size - cached.size);
          // Until the offsets below catch up with `calls`, it isn't one to save or go on from.
          fileCache.delete(file.path);
          const { tailOffset, tailSignature } = await scanRange(
            handle,
            file.path,
            cached.tailOffset,
            file.size,
            needles,
            parser,
            state,
            cached.calls,
          );
          cached.size = file.size;
          cached.mtimeMs = file.mtimeMs;
          cached.tailOffset = tailOffset;
          if (tailSignature.length > 0) cached.tailSignature = tailSignature;
          fileCache.set(file.path, cached);
          return cached.calls;
        }
      }
    }

    // Full scan from byte 0.
    const state = parser.createState();
    const calls: CallRecord[] = [];
    noteRead(file.size);
    const { tailOffset, tailSignature } = await scanRange(
      handle,
      file.path,
      0,
      file.size,
      needles,
      parser,
      state,
      calls,
    );
    fileCache.set(file.path, {
      size: file.size,
      mtimeMs: file.mtimeMs,
      calls,
      ino: file.ino,
      tailOffset,
      tailSignature,
      ownCalls: calls,
      parserState: state,
      parser: parser.name,
    });
    return calls;
  } finally {
    await handle.close();
  }
}

/**
 * Every call in every file of `dirs` touched since `since`. `needles` are raw
 * UTF-8 byte substrings the interesting lines carry, checked before UTF-8 decode.
 */
async function scan<S>(
  dirs: string[],
  since: number,
  needles: readonly Buffer[],
  parser: LineParser<S>,
  filter?: (name: string, isDirectory: boolean) => boolean,
): Promise<CallRecord[]> {
  const files: ScannedFileInfo[] = [];
  await Promise.all(dirs.map((dir) => collectJsonlFiles(dir, since, files, filter)));
  if (files.length === 0) return [];

  const results: CallRecord[][] = new Array(files.length);
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const i = nextIndex++;
      if (i >= files.length) return;
      try {
        results[i] = await scanFile(files[i]!, needles, parser);
      } catch {
        results[i] = [];
      }
    }
  };
  const concurrency = Math.min(MAX_CONCURRENT_SCANS, files.length);
  await Promise.all(Array.from({ length: concurrency }, worker));

  const calls: CallRecord[] = [];
  for (let i = 0; i < results.length; i++) {
    const batch = results[i];
    if (batch !== undefined) {
      for (let j = 0; j < batch.length; j++) calls.push(batch[j]!);
    }
  }
  return calls;
}

function parseLine(line: string): Json | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) ? value : undefined;
  } catch {
    // A line still being written.
    return undefined;
  }
}

// ── Per-provider incremental line parsers ────────────────────────────────

const claudeParser: LineParser<Set<string>> = {
  name: "claude",
  createState: () => new Set<string>(),
  restore: (calls) => new Set(calls.map((call) => call.key)),
  pushLine(line, path, seen, calls) {
    const entry = parseLine(line);
    if (entry?.["type"] !== "assistant") return;
    const message = record(entry["message"]);
    const usage = message["usage"];
    const at = timestamp(entry["timestamp"]);
    if (!isRecord(usage) || at === undefined) return;
    const key = `${str(message["id"]) ?? ""}:${str(entry["requestId"]) ?? str(entry["uuid"]) ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    calls.push({
      key,
      day: localDay(at),
      session: str(entry["sessionId"]) ?? path,
      input: count(usage["input_tokens"]),
      output: count(usage["output_tokens"]),
      cacheRead: count(usage["cache_read_input_tokens"]),
      cacheWrite: count(usage["cache_creation_input_tokens"]),
    });
  },
};

/** Claude Code writes one line per content block, each repeating the message's usage: key by message and request. */
async function claudeCalls(lines: AsyncIterable<string>, path: string): Promise<CallRecord[]> {
  const calls: CallRecord[] = [];
  const state = claudeParser.createState();
  for await (const line of lines) claudeParser.pushLine(line, path, state, calls);
  return calls;
}

interface CodexParserState {
  previous: Json | undefined;
  index: number;
}

const codexParser: LineParser<CodexParserState> = {
  name: "codex",
  createState: () => ({ previous: undefined, index: 0 }),
  save: ({ previous }) => previous,
  restore: (calls, previous) => ({ previous: isRecord(previous) ? previous : undefined, index: calls.length }),
  pushLine(line, path, state, calls) {
    const entry = parseLine(line);
    const payload = record(entry?.["payload"]);
    if (payload["type"] !== "token_count") return;
    const info = record(payload["info"]);
    const total = info["total_token_usage"];
    const at = timestamp(entry?.["timestamp"]);
    if (!isRecord(total) || at === undefined) return;
    const prev = state.previous;
    const step = (field: string) => count(total[field]) - count(prev?.[field]);
    // A total that went down started over (a compacted or forked thread): this request is the last one.
    const restarted = step("total_tokens") < 0;
    const use = restarted ? record(info["last_token_usage"]) : undefined;
    const delta = (field: string) => (use !== undefined ? count(use[field]) : Math.max(0, step(field)));
    const input = delta("input_tokens");
    const cached = delta("cached_input_tokens");
    const output = delta("output_tokens");
    const cacheWrite = delta("cache_write_input_tokens");
    state.previous = total;
    if (input + output + cacheWrite === 0) return;
    calls.push({
      key: `${path}:${state.index++}`,
      day: localDay(at),
      session: path,
      input: Math.max(0, input - cached),
      output,
      cacheRead: cached,
      cacheWrite,
    });
  },
};

/**
 * Codex logs the thread's running total after each request (and sometimes
 * repeats it unchanged): a request's use is the total's step. Its input
 * counts the cached part too.
 */
async function codexCalls(lines: AsyncIterable<string>, path: string): Promise<CallRecord[]> {
  const calls: CallRecord[] = [];
  const state = codexParser.createState();
  for await (const line of lines) codexParser.pushLine(line, path, state, calls);
  return calls;
}

const piParser: LineParser<Record<string, never>> = {
  name: "pi",
  createState: () => ({}),
  restore: () => ({}),
  pushLine(line, path, _state, calls) {
    const entry = parseLine(line);
    if (entry?.["type"] !== "message") return;
    const message = record(entry["message"]);
    const usage = message["usage"];
    if (message["role"] !== "assistant" || !isRecord(usage)) return;
    const at = timestamp(message["timestamp"]) ?? timestamp(entry["timestamp"]);
    if (at === undefined) return;
    const cost = record(usage["cost"])["total"];
    calls.push({
      key: str(entry["id"]) ?? `${path}:${calls.length}`,
      day: localDay(at),
      session: path,
      input: count(usage["input"]),
      output: count(usage["output"]),
      cacheRead: count(usage["cacheRead"]),
      cacheWrite: count(usage["cacheWrite"]),
      costUSD: count(cost),
    });
  },
};

/** Pi's session entries; a fork copies its parent's entries, ids and all. */
async function piCalls(lines: AsyncIterable<string>, path: string): Promise<CallRecord[]> {
  const calls: CallRecord[] = [];
  for await (const line of lines) piParser.pushLine(line, path, {}, calls);
  return calls;
}

const BRAIN_CONV_RE = /(?:^|[\\/])brain[\\/]([^\\/]+)/;
const SYS_CONV_RE = /([^\\/]+)[\\/]\.system_generated[\\/]/;

function conversationFromPath(path: string): string | undefined {
  const match = BRAIN_CONV_RE.exec(path);
  if (match) return match[1];
  const sysMatch = SYS_CONV_RE.exec(path);
  if (sysMatch) return sysMatch[1];
  return undefined;
}

interface AntigravityParserState {
  seen: Set<string>;
  pathSession: string | undefined;
  pathResolved: boolean;
}

const antigravityParser: LineParser<AntigravityParserState> = {
  name: "antigravity",
  createState: () => ({ seen: new Set<string>(), pathSession: undefined, pathResolved: false }),
  restore: (calls) => ({ seen: new Set(calls.map((call) => call.key)), pathSession: undefined, pathResolved: false }),
  pushLine(line, path, state, calls) {
    const entry = parseLine(line);
    if (entry === undefined) return;
    const usage = isRecord(entry["usage"]) ? entry["usage"] : {};
    const input =
      count(usage["input_tokens"]) ||
      count(usage["inputTokens"]) ||
      count(usage["input"]) ||
      count(entry["input_tokens"]) ||
      count(entry["inputTokens"]) ||
      count(entry["input"]);
    const output =
      count(usage["output_tokens"]) ||
      count(usage["outputTokens"]) ||
      count(usage["output"]) ||
      count(entry["output_tokens"]) ||
      count(entry["outputTokens"]) ||
      count(entry["output"]);
    const cacheRead =
      count(usage["cache_read_tokens"]) ||
      count(usage["cacheRead"]) ||
      count(usage["cache_read_input_tokens"]) ||
      count(usage["cached_input_tokens"]) ||
      count(entry["cache_read_tokens"]) ||
      count(entry["cacheRead"]) ||
      count(entry["cache_read_input_tokens"]) ||
      count(entry["cached_input_tokens"]);
    const cacheWrite =
      count(usage["cache_write_tokens"]) ||
      count(usage["cacheWrite"]) ||
      count(usage["cache_creation_input_tokens"]) ||
      count(usage["cache_write_input_tokens"]) ||
      count(entry["cache_write_tokens"]) ||
      count(entry["cacheWrite"]) ||
      count(entry["cache_creation_input_tokens"]) ||
      count(entry["cache_write_input_tokens"]);
    const costVal = isRecord(usage["cost"])
      ? usage["cost"]["total"]
      : isRecord(entry["cost"])
        ? entry["cost"]["total"]
        : (usage["costUSD"] ?? usage["cost_usd"] ?? usage["cost"] ?? entry["costUSD"] ?? entry["cost_usd"] ?? entry["cost"]);
    const costUSD = count(costVal);

    if (input + output + cacheRead + cacheWrite === 0 && costUSD === 0) return;
    const at = timestamp(entry["created_at"]) ?? timestamp(entry["timestamp"]) ?? timestamp(usage["timestamp"]);
    if (at === undefined) return;

    if (!state.pathResolved) {
      state.pathResolved = true;
      state.pathSession = conversationFromPath(path) ?? path;
    }
    const session =
      str(entry["conversation_id"]) ??
      str(entry["conversationId"]) ??
      str(entry["session_id"]) ??
      str(entry["sessionId"]) ??
      state.pathSession!;
    const id =
      str(entry["id"]) ??
      str(entry["step_id"]) ??
      (entry["step_index"] !== undefined ? String(entry["step_index"]) : undefined);
    const key = id !== undefined ? `${session}:${id}` : `${path}:${calls.length}`;
    if (state.seen.has(key)) return;
    state.seen.add(key);

    calls.push({
      key,
      day: localDay(at),
      session,
      input,
      output,
      cacheRead,
      cacheWrite,
      ...(costUSD > 0 ? { costUSD } : {}),
    });
  },
};

/** Antigravity's transcript steps; model calls report their tokens on PLANNER_RESPONSE or usage. */
async function antigravityCalls(lines: AsyncIterable<string>, path: string): Promise<CallRecord[]> {
  const calls: CallRecord[] = [];
  const state = antigravityParser.createState();
  for await (const line of lines) antigravityParser.pushLine(line, path, state, calls);
  return calls;
}

interface SqliteModule {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => {
    prepare(sql: string): { all(...params: unknown[]): unknown[] };
    close(): void;
  };
}

let sqliteModulePromise: Promise<SqliteModule | undefined> | undefined;
const opencodeDbCache = new Map<string, { sig: string; calls: CallRecord[] }>();

/** OpenCode keeps messages in SQLite; node:sqlite reads it where the runtime has it (Node 22.5+). */
async function opencodeCalls(context: ActivityContext): Promise<CallRecord[] | undefined> {
  const path = pathForPlatform(context.platform);
  const file = path.join(path.dirname(opencodeAuthPath({ ...context, home: homedir })), "opencode.db");
  const [dbInfo, walInfo] = await Promise.all([
    stat(file).catch(() => undefined),
    stat(`${file}-wal`).catch(() => undefined),
  ]);
  if (dbInfo === undefined) return undefined;

  const sig = `${context.since}:${dbInfo.size}:${dbInfo.mtimeMs}:${walInfo?.size ?? 0}:${walInfo?.mtimeMs ?? 0}`;
  const cached = opencodeDbCache.get(file);
  if (cached !== undefined && cached.sig === sig) return cached.calls;

  sqliteModulePromise ??= (import("node:sqlite" as string) as Promise<SqliteModule>).catch(() => undefined);
  const sqlite = await sqliteModulePromise;
  if (sqlite === undefined) return undefined;

  const db = new sqlite.DatabaseSync(file, { readOnly: true });
  try {
    const rows = db
      .prepare(
        `select id, session_id as session, time_created as at,
           json_extract(data, '$.tokens.input') as input,
           json_extract(data, '$.tokens.output') as output,
           json_extract(data, '$.tokens.reasoning') as reasoning,
           json_extract(data, '$.tokens.cache.read') as cacheRead,
           json_extract(data, '$.tokens.cache.write') as cacheWrite,
           json_extract(data, '$.cost') as cost
         from message
         where time_created >= ? and json_extract(data, '$.role') = 'assistant'`,
      )
      .all(context.since);
    const calls = rows.filter(isRecord).map((row) => ({
      key: String(row["id"]),
      day: localDay(Number(row["at"])),
      session: String(row["session"]),
      input: count(row["input"]),
      output: count(row["output"]) + count(row["reasoning"]),
      cacheRead: count(row["cacheRead"]),
      cacheWrite: count(row["cacheWrite"]),
      costUSD: count(row["cost"]),
    }));
    opencodeDbCache.set(file, { sig, calls });
    return calls;
  } finally {
    db.close();
  }
}

/** Calls into days, each counted once across files, within the period. */
export function summarize(calls: CallRecord[], since: number, hasCost: boolean): LocalActivity | undefined {
  const first = localDay(since);
  const days = new Map<string, DailyActivity>();
  const sessions = new Set<string>();
  const seen = new Set<string>();
  for (const call of calls) {
    if (call.day < first || seen.has(call.key)) continue;
    seen.add(call.key);
    if (call.input + call.output + call.cacheRead + call.cacheWrite === 0 && !call.costUSD) continue;
    sessions.add(call.session);
    let day = days.get(call.day);
    if (day === undefined) {
      day = { day: call.day, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...(hasCost ? { costUSD: 0 } : {}) };
      days.set(call.day, day);
    }
    day.input += call.input;
    day.output += call.output;
    day.cacheRead += call.cacheRead;
    day.cacheWrite += call.cacheWrite;
    if (hasCost) day.costUSD = (day.costUSD ?? 0) + (call.costUSD ?? 0);
  }
  if (days.size === 0) return undefined;
  return {
    days: [...days.values()].sort((a, b) => (a.day < b.day ? -1 : 1)),
    sessions: sessions.size,
    hasCost,
  };
}

function home(context: ActivityContext): string {
  return userHome({ ...context, home: homedir });
}

const USAGE_NEEDLES = [Buffer.from('"usage"')];
const CODEX_NEEDLES = [Buffer.from('"token_count"')];
const ANTIGRAVITY_NEEDLES = [
  Buffer.from("tokens"),
  Buffer.from("PLANNER_RESPONSE"),
  Buffer.from('"usage"'),
];

export async function claudeActivity(context: ActivityContext): Promise<LocalActivity | undefined> {
  const path = pathForPlatform(context.platform);
  const configured = environmentValue(context.env, "CLAUDE_CONFIG_DIR", context.platform);
  // Newer installs may live under XDG config; both are read when neither is configured.
  const dirs = configured
    ? configured.split(",").map((dir) => path.join(dir.trim(), "projects"))
    : [path.join(home(context), ".claude", "projects"), path.join(home(context), ".config", "claude", "projects")];
  return summarize(await scan(dirs, context.since, USAGE_NEEDLES, claudeParser), context.since, false);
}

export async function codexActivity(context: ActivityContext): Promise<LocalActivity | undefined> {
  const path = pathForPlatform(context.platform);
  const root = environmentValue(context.env, "CODEX_HOME", context.platform) || path.join(home(context), ".codex");
  const dirs = [path.join(root, "sessions"), path.join(root, "archived_sessions")];
  return summarize(await scan(dirs, context.since, CODEX_NEEDLES, codexParser), context.since, false);
}

export async function piActivity(context: ActivityContext): Promise<LocalActivity | undefined> {
  const path = pathForPlatform(context.platform);
  const dir = environmentValue(context.env, "PI_CODING_AGENT_SESSION_DIR", context.platform)
    || path.join(piAgentDirectory({ ...context, home: homedir }), "sessions");
  return summarize(await scan([dir], context.since, USAGE_NEEDLES, piParser), context.since, true);
}

export async function opencodeActivity(context: ActivityContext): Promise<LocalActivity | undefined> {
  const calls = await opencodeCalls(context);
  return calls === undefined ? undefined : summarize(calls, context.since, true);
}

export async function antigravityActivity(context: ActivityContext): Promise<LocalActivity | undefined> {
  const path = pathForPlatform(context.platform);
  const configured = environmentValue(context.env, "ANTIGRAVITY_APP_DATA_DIR", context.platform);
  let baseDir: string;
  if (configured) {
    if (path.basename(configured) === "brain") {
      baseDir = configured;
    } else {
      const sub = path.join(configured, "brain");
      try {
        const info = await stat(sub);
        baseDir = info.isDirectory() ? sub : configured;
      } catch {
        baseDir = configured;
      }
    }
  } else {
    baseDir = path.join(home(context), ".gemini", "antigravity-cli", "brain");
  }

  const calls = await scan(
    [baseDir],
    context.since,
    ANTIGRAVITY_NEEDLES,
    antigravityParser,
    (name, isDir) => (isDir ? name !== "chunks" : name.endsWith(".jsonl") && !name.endsWith("_full.jsonl")),
  );
  return summarize(calls, context.since, calls.some((c) => c.costUSD !== undefined));
}

const PARSERS = [claudeParser, codexParser, piParser, antigravityParser] as ReadonlyArray<LineParser<unknown>>;

export const loadScans = (file: string): Promise<void> => loadActivityCache(file, fileCache);

export function saveScans(file: string, since: number): Promise<void> {
  return saveActivityCache(file, fileCache, since, (entry) =>
    entry.parserState === undefined ? entry.savedState : PARSERS.find(({ name }) => name === entry.parser)?.save?.(entry.parserState));
}

export const _test = { claudeCalls, codexCalls, piCalls, antigravityCalls, fileCache };
