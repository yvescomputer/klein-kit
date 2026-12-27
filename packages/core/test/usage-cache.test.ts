import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { _test, claudeActivity, codexActivity, loadScans, saveScans } from "../src/usage/activity.js";
import { _test as cache } from "../src/usage/cache.js";

vi.mock("node:fs/promises", async (load) => {
  const fs = await load<typeof import("node:fs/promises")>();
  return { ...fs, open: vi.fn(fs.open) };
});

let dir: string;
let file: string;
const since = Date.now() - 86_400_000;
const at = new Date().toISOString();
const claudeLog = () => join(dir, "projects", "p", "a.jsonl");
const codexLog = () => join(dir, "sessions", "b.jsonl");
const claude = () => claudeActivity({ env: { CLAUDE_CONFIG_DIR: dir }, platform: process.platform, since });
const codex = () => codexActivity({ env: { CODEX_HOME: dir }, platform: process.platform, since });
const said = (id: string, input: number) =>
  `${JSON.stringify({ type: "assistant", timestamp: at, requestId: id, sessionId: "s", message: { id, usage: { input_tokens: input, output_tokens: 1 } } })}\n`;
const total = (input: number) =>
  `${JSON.stringify({ timestamp: at, payload: { type: "token_count", info: { total_token_usage: { input_tokens: input, output_tokens: 0, total_tokens: input } } } })}\n`;
/** A new process: nothing in memory. */
const restart = async () => {
  _test.fileCache.clear();
  cache.reset();
  await loadScans(file);
};
/** Change a log's words without changing its size or time: only a scan that reads it again notices. */
const disguise = (path: string, from: string, to: string) => {
  const { atime, mtime } = statSync(path);
  writeFileSync(path, readFileSync(path, "utf8").replaceAll(from, to));
  utimesSync(path, atime, mtime);
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "klein-usage-cache-"));
  file = join(dir, "usage-cache.jsonl");
  mkdirSync(join(dir, "projects", "p"), { recursive: true });
  mkdirSync(join(dir, "sessions"));
  _test.fileCache.clear();
  cache.reset();
  writeFileSync(claudeLog(), said("m1", 100) + '{"text":"PRIVATE"}\n' + said("m2", 200));
  writeFileSync(codexLog(), total(1000) + total(1500));
  // Whole seconds, which `disguise` can put back exactly.
  const now = Math.floor(Date.now() / 1000);
  for (const log of [claudeLog(), codexLog()]) utimesSync(log, now, now);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const input = async (read: typeof claude) => (await read())?.days[0]?.input;

it("reads nothing again after a restart, and goes on where each log ended", async () => {
  expect([await input(claude), await input(codex)]).toEqual([300, 1500]);
  cache.due();
  await saveScans(file, since);
  await restart();
  disguise(claudeLog(), '"input_tokens":100', '"input_tokens":999');
  disguise(codexLog(), "1000", "3000");
  expect([await input(claude), await input(codex)]).toEqual([300, 1500]);

  // Repeats a message it already counted, then a new one; Codex's totals keep running.
  appendFileSync(claudeLog(), said("m2", 200) + said("m3", 5));
  appendFileSync(codexLog(), total(1700));
  expect([await input(claude), await input(codex)]).toEqual([305, 1700]);

  // Saved again from restored entries, some of which were never scanned since.
  cache.reset();
  writeFileSync(join(dir, "projects", "p", "c.jsonl"), said("m4", 10) + "x".repeat(cache.SAVE_AFTER_BYTES) + "\n");
  expect(await input(claude)).toBe(315);
  await saveScans(file, since);
  await restart();
  appendFileSync(codexLog(), total(1800));
  expect([await input(claude), await input(codex)]).toEqual([315, 1800]);
});

it("reads a log again when it was rewritten", async () => {
  await claude();
  cache.due();
  await saveScans(file, since);
  await restart();
  writeFileSync(claudeLog(), said("new", 7) + "y".repeat(cache.SAVE_AFTER_BYTES + 9_000_000) + "\n");
  expect(await input(claude)).toBe(7);
});

it("keeps only counts, readable by the user alone, and writes nothing when little was read", async () => {
  await claude();
  cache.due();
  await saveScans(file, since);
  expect(readFileSync(file, "utf8")).not.toContain("PRIVATE");
  if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  const before = statSync(file).mtimeMs;
  appendFileSync(claudeLog(), said("m3", 5));
  await claude();
  await saveScans(file, since);
  expect(statSync(file).mtimeMs).toBe(before);
});

it("counts nothing twice across saves before, during and after an incremental scan", async () => {
  await codex();
  const snapshot = async (phase: string) => {
    cache.due();
    await saveScans(file + phase, since);
  };
  await snapshot(".before");
  appendFileSync(codexLog(), total(1700) + total(1800) + "x".repeat(300_000) + "\n" + total(1900));

  // Pause the real reader after the first chunk has changed the counts,
  // before the cursor catches up. Disk speed should not decide which saves run.
  const calls = _test.fileCache.get(codexLog())!.calls;
  const previous = calls.length;
  const handle = await open(codexLog(), "r");
  const read = handle.read.bind(handle);
  vi.mocked(open).mockResolvedValueOnce(handle);
  let saved = false;
  vi.spyOn(handle, "read").mockImplementation(async (...args) => {
    if (!saved && calls.length > previous) {
      saved = true;
      await snapshot(".during");
    }
    return read(...args);
  });
  expect(await input(codex)).toBe(1900);
  expect(saved).toBe(true);
  expect(readFileSync(file + ".during", "utf8")).not.toContain("b.jsonl");
  await snapshot(".after");
  for (const phase of [".before", ".during", ".after"]) {
    _test.fileCache.clear();
    cache.reset();
    await loadScans(file + phase);
    expect(await input(codex)).toBe(1900);
  }
});

it.each(["", "{", '{"version":0}\nnonsense', undefined])("starts over from a damaged or older file (%j)", async (text) => {
  await claude();
  cache.due();
  await saveScans(file, since);
  const good = readFileSync(file, "utf8");
  writeFileSync(file, text ?? good.slice(0, -40));
  await restart();
  expect(await input(claude)).toBe(300);
});
