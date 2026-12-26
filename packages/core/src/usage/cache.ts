import { randomBytes } from "node:crypto";
import { open, readFile, rename, rm } from "node:fs/promises";
import { setImmediate as breathe } from "node:timers/promises";

/**
 * What the activity scanner read from each log, kept in one file between
 * runs, so a new process reads only what was added since. One JSON line per
 * log: ids, days and token counts, never a conversation. Safe to delete.
 */

/** One model call: its dedupe key, its local day, and its tokens. */
export interface CallRecord {
  key: string;
  day: string;
  session: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUSD?: number;
}

export interface CachedFile {
  size: number;
  mtimeMs: number;
  calls: CallRecord[];
  ino?: number;
  tailOffset?: number;
  tailSignature?: Buffer;
  ownCalls?: CallRecord[];
  parserState?: unknown;
  /** Which parser read it, and what that parser needs beside `calls` to go on; unset once restored. */
  parser?: string;
  savedState?: unknown;
}

/** Raise when a parser or this format changes, so older results are read again. */
const VERSION = 1;
/** Bytes read from logs that make saving worth it. */
const SAVE_AFTER_BYTES = 32 * 1024 * 1024;
const WRITE_BYTES = 1024 * 1024;

/** Days are local, so results from another time zone don't count. */
const header = (): string => JSON.stringify({ version: VERSION, zone: Intl.DateTimeFormat().resolvedOptions().timeZone });

let unsavedBytes = 0;
export const noteRead = (bytes: number): void => void (unsavedBytes += bytes);

const loads = new Map<string, Promise<void>>();

/** Put what an earlier run saved into `cache`, once per process. */
export function loadActivityCache(file: string, cache: Map<string, CachedFile>): Promise<void> {
  let load = loads.get(file);
  if (load === undefined) loads.set(file, (load = read(file, cache).catch(() => undefined)));
  return load;
}

async function read(file: string, cache: Map<string, CachedFile>): Promise<void> {
  const lines = (await readFile(file, "utf8")).split("\n");
  if (lines[0] !== header()) return;
  let since = performance.now();
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i]) continue;
    const [path, parser, size, mtimeMs, ino, tailOffset, signature, savedState, sessions, rows] = JSON.parse(lines[i]!) as SavedLine;
    if (cache.has(path)) continue;
    const calls = rows.map(([key, day, session, input, output, cacheRead, cacheWrite, costUSD]): CallRecord => ({
      key, day, session: sessions[session]!, input, output, cacheRead, cacheWrite, ...(costUSD !== undefined ? { costUSD } : {}),
    }));
    cache.set(path, {
      size, mtimeMs, ino, tailOffset, tailSignature: Buffer.from(signature, "base64"), calls, ownCalls: calls, parser, savedState,
    });
    // The session host relays agents on this thread.
    if (performance.now() - since > 4) {
      await breathe();
      since = performance.now();
    }
  }
}

type SavedLine = [
  path: string, parser: string, size: number, mtimeMs: number, ino: number, tailOffset: number, signature: string, state: unknown,
  sessions: string[],
  calls: Array<[key: string, day: string, session: number, input: number, output: number, cacheRead: number, cacheWrite: number, costUSD?: number]>,
];

let saving: Promise<void> | undefined;

/** Save `cache` when enough was read since the last time; logs untouched since `since` are let go. */
export function saveActivityCache(
  file: string,
  cache: Map<string, CachedFile>,
  since: number,
  stateOf: (entry: CachedFile) => unknown,
): Promise<void> {
  if (unsavedBytes < SAVE_AFTER_BYTES) return Promise.resolve();
  return (saving ??= write(file, cache, since, stateOf).finally(() => (saving = undefined)));
}

async function write(file: string, cache: Map<string, CachedFile>, since: number, stateOf: (entry: CachedFile) => unknown): Promise<void> {
  const read = unsavedBytes;
  const temp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const handle = await open(temp, "wx", 0o600);
  try {
    let batch = `${header()}\n`;
    for (const [path, entry] of [...cache]) {
      const { parser, size, mtimeMs, ino, tailOffset, tailSignature, calls } = entry;
      if (mtimeMs < since || parser === undefined || ino === undefined || tailOffset === undefined || entry.ownCalls !== calls) continue;
      const sessions = new Map<string, number>();
      const rows = calls.map((call) => {
        if (!sessions.has(call.session)) sessions.set(call.session, sessions.size);
        const row = [call.key, call.day, sessions.get(call.session)!, call.input, call.output, call.cacheRead, call.cacheWrite];
        return call.costUSD === undefined ? row : [...row, call.costUSD];
      });
      batch += `${JSON.stringify([
        path, parser, size, mtimeMs, ino, tailOffset, tailSignature?.toString("base64") ?? "", stateOf(entry) ?? null, [...sessions.keys()], rows,
      ])}\n`;
      if (batch.length < WRITE_BYTES) continue;
      const ready = batch;
      batch = "";
      await handle.appendFile(ready);
    }
    await handle.appendFile(batch);
    await handle.close();
    await rename(temp, file);
    unsavedBytes -= read;
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export const _test = {
  reset: () => (loads.clear(), (unsavedBytes = 0)),
  /** Have the next save happen whatever was read. */
  due: () => (unsavedBytes = SAVE_AFTER_BYTES),
  SAVE_AFTER_BYTES,
};
