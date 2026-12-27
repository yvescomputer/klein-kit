import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { _test, claudeActivity, type ActivityContext } from "../src/usage/activity.js";

let dir: string;
let path: string;
let context: ActivityContext;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "klein-usage-"));
  mkdirSync(join(dir, "projects"));
  path = join(dir, "projects", "input.jsonl");
  context = { env: { CLAUDE_CONFIG_DIR: dir }, platform: process.platform, since: 0 };
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  _test.fileCache.clear();
});

function line(id: number, content = "") {
  return JSON.stringify({
    type: "assistant", timestamp: "2026-02-01T12:00:00Z",
    message: { id: String(id), content, usage: { input_tokens: 1 } },
  });
}

it.runIf(process.env.KLEIN_BENCHMARK)("scans a large transcript for usage", async () => {
  const filler = JSON.stringify({ type: "user", content: "Example result. ".repeat(256) }) + "\n";
  for (let i = 0; i < 96; i++) appendFileSync(path, filler.repeat(255) + line(i) + "\n");
  for (let run = 0; run < 3; run++) {
    _test.fileCache.clear();
    const cpu = process.cpuUsage();
    const start = performance.now();
    const result = await claudeActivity(context);
    const usage = process.cpuUsage(cpu);
    console.log("wall ms", performance.now() - start, "CPU ms", (usage.user + usage.system) / 1000);
    expect(result?.days[0]?.input).toBe(96);
  }
}, 30_000);

it.each(["λ", '"usage"'])("keeps a split %s, a long line and the append cursor intact", async (marker) => {
  const chunk = 256 * 1024;
  const first = line(1, "λ");
  // Put the first byte of the marker at the very end of the first read.
  const pad = chunk - Buffer.byteLength(first.slice(0, first.indexOf(marker))) - 2;
  const second = line(2, "x".repeat(3 * chunk));
  const text = " ".repeat(pad) + "\n" + first + "\r\n" + second + "\n" + line(3) + "\n";
  writeFileSync(path, text);
  expect((await claudeActivity(context))?.days[0]?.input).toBe(3);
  const cached = _test.fileCache.get(path)!;
  expect(cached.tailOffset).toBe(Buffer.byteLength(text));
  expect(cached.tailSignature).toEqual(Buffer.from(text).subarray(-64));
  appendFileSync(path, line(4) + "\n");
  expect((await claudeActivity(context))?.days[0]?.input).toBe(4);
  expect(_test.fileCache.get(path)).toBe(cached);
});

it("counts a carried final line once even when a newline arrives later", async () => {
  const pad = 256 * 1024 - 20;
  writeFileSync(path, " ".repeat(pad) + "\n" + line(1));
  expect((await claudeActivity(context))?.days[0]?.input).toBe(1);
  expect(_test.fileCache.get(path)?.tailOffset).toBe(pad + 1);
  appendFileSync(path, "\n" + line(2) + "\n");
  expect((await claudeActivity(context))?.days[0]?.input).toBe(2);
});

it.each(["\r\n", ""])("finds late markers in long lines after skipping tool output, ending with %j", async (eol) => {
  const chunk = 256 * 1024;
  const skipped = JSON.stringify({ type: "user", content: "x".repeat(4 * chunk) }) + "\n";
  // The first read keeps a 64-byte overlap for the next full chunk.
  const pad = 7 * chunk - 6 * 64 - 2 - Buffer.byteLength(skipped) - line(1).indexOf('"usage"');
  const text = skipped + line(1, "x".repeat(pad)) + eol;
  writeFileSync(path, text);
  expect((await claudeActivity(context))?.days[0]?.input).toBe(1);
  expect(_test.fileCache.get(path)?.tailOffset).toBe(eol ? Buffer.byteLength(text) : skipped.length);
  appendFileSync(path, (eol ? "" : "\n") + line(2) + "\n");
  expect((await claudeActivity(context))?.days[0]?.input).toBe(2);
});

it("keeps an early usage marker while skipping a following unterminated tool result", async () => {
  const first = JSON.stringify({ ...JSON.parse(line(1)), padding: "x".repeat(900_000) }) + "\n";
  writeFileSync(path, first + "x".repeat(800_000));
  expect((await claudeActivity(context))?.days[0]?.input).toBe(1);
  expect(_test.fileCache.get(path)?.tailOffset).toBe(Buffer.byteLength(first));
});
