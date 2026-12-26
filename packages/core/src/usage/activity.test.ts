import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { _test, antigravityActivity, localDay } from "./activity.js";

async function* lines(...values: unknown[]): AsyncGenerator<string> {
  for (const value of values) {
    if (typeof value === "string") yield value;
    else yield JSON.stringify(value);
  }
}

describe("antigravityActivity", () => {
  const at = Date.parse("2026-10-14T08:00:00Z");
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "antigravity-activity-test-"));
    _test.fileCache.clear();
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    _test.fileCache.clear();
  });

  describe("parsing sample transcript.jsonl lines", () => {
    it("parses standard Antigravity PLANNER_RESPONSE lines with top-level tokens", async () => {
      const line1 = {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "Refactor activity tracker",
      };
      const line2 = {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(at).toISOString(),
        input_tokens: 4500,
        cache_read_tokens: 1200,
        output_tokens: 350,
      };
      const line3 = {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: "Tool executed",
      };
      const line4 = {
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(at + 60_000).toISOString(),
        input_tokens: 5200,
        cache_read_tokens: 3000,
        output_tokens: 180,
      };

      const path = `/mock/brain/conv-abc-123/.system_generated/logs/transcript.jsonl`;
      const calls = await _test.antigravityCalls(lines(line1, line2, line3, line4), path);

      expect(calls).toEqual([
        {
          key: "conv-abc-123:1",
          day: localDay(at),
          session: "conv-abc-123",
          input: 4500,
          output: 350,
          cacheRead: 1200,
          cacheWrite: 0,
        },
        {
          key: "conv-abc-123:3",
          day: localDay(at + 60_000),
          session: "conv-abc-123",
          input: 5200,
          output: 180,
          cacheRead: 3000,
          cacheWrite: 0,
        },
      ]);
    });

    it("parses nested usage object with cache write tokens and cost", async () => {
      const line = {
        step_index: 5,
        type: "PLANNER_RESPONSE",
        created_at: new Date(at).toISOString(),
        usage: {
          input_tokens: 800,
          output_tokens: 250,
          cache_read_tokens: 100,
          cache_write_tokens: 50,
          cost: { total: 0.042 },
        },
      };

      const path = `/mock/brain/conv-456/.system_generated/logs/transcript.jsonl`;
      const calls = await _test.antigravityCalls(lines(line), path);

      expect(calls).toEqual([
        {
          key: "conv-456:5",
          day: localDay(at),
          session: "conv-456",
          input: 800,
          output: 250,
          cacheRead: 100,
          cacheWrite: 50,
          costUSD: 0.042,
        },
      ]);
    });

    it("extracts conversation id from explicit fields or fallback path", async () => {
      const lineWithConvId = {
        step_index: 1,
        created_at: new Date(at).toISOString(),
        conversation_id: "explicit-session-id",
        input_tokens: 10,
        output_tokens: 20,
      };
      const lineWithSessionId = {
        step_index: 2,
        created_at: new Date(at).toISOString(),
        sessionId: "session-field-id",
        input_tokens: 30,
        output_tokens: 40,
      };

      const calls1 = await _test.antigravityCalls(lines(lineWithConvId), "/random/path/transcript.jsonl");
      expect(calls1[0]?.session).toBe("explicit-session-id");
      expect(calls1[0]?.key).toBe("explicit-session-id:1");

      const calls2 = await _test.antigravityCalls(lines(lineWithSessionId), "/random/path/transcript.jsonl");
      expect(calls2[0]?.session).toBe("session-field-id");
      expect(calls2[0]?.key).toBe("session-field-id:2");

      const lineFallback = {
        step_index: 1,
        created_at: new Date(at).toISOString(),
        input_tokens: 10,
        output_tokens: 20,
      };
      const calls3 = await _test.antigravityCalls(lines(lineFallback), "/fallback/unmatched/transcript.jsonl");
      expect(calls3[0]?.session).toBe("/fallback/unmatched/transcript.jsonl");
    });

    it("deduplicates records with the same key within a file", async () => {
      const step = {
        step_index: 1,
        created_at: new Date(at).toISOString(),
        input_tokens: 100,
        output_tokens: 50,
      };

      const calls = await _test.antigravityCalls(
        lines(step, step),
        "/mock/brain/conv-1/.system_generated/logs/transcript.jsonl",
      );
      expect(calls).toHaveLength(1);
    });

    it("supports various timestamp formats (ISO, epoch seconds, epoch ms)", async () => {
      const lineIso = {
        step_index: 1,
        created_at: new Date(at).toISOString(),
        input_tokens: 10,
        output_tokens: 10,
      };
      const lineSec = {
        step_index: 2,
        timestamp: Math.floor(at / 1000),
        input_tokens: 20,
        output_tokens: 20,
      };
      const lineMs = {
        step_index: 3,
        timestamp: at,
        input_tokens: 30,
        output_tokens: 30,
      };

      const calls = await _test.antigravityCalls(
        lines(lineIso, lineSec, lineMs),
        "/mock/brain/conv-time/.system_generated/logs/transcript.jsonl",
      );
      expect(calls).toHaveLength(3);
      expect(calls[0]?.day).toBe(localDay(at));
      expect(calls[1]?.day).toBe(localDay(at));
      expect(calls[2]?.day).toBe(localDay(at));
    });
  });

  describe("caching behavior on unmodified files", () => {
    it("caches parsed calls and avoids re-reading unmodified files", async () => {
      const convDir = join(tempDir, "brain", "conv-cache-test", ".system_generated", "logs");
      mkdirSync(convDir, { recursive: true });
      const transcriptPath = join(convDir, "transcript.jsonl");

      const line = JSON.stringify({
        step_index: 1,
        created_at: new Date(at).toISOString(),
        input_tokens: 1000,
        output_tokens: 200,
        cache_read_tokens: 300,
      });
      writeFileSync(transcriptPath, `${line}\n`, "utf8");

      const context = {
        env: { ANTIGRAVITY_APP_DATA_DIR: tempDir },
        platform: process.platform,
        since: at - 3_600_000,
      };

      const result1 = await antigravityActivity(context);
      expect(result1).toBeDefined();
      expect(result1?.sessions).toBe(1);
      expect(result1?.days[0]?.input).toBe(1000);
      expect(result1?.days[0]?.output).toBe(200);

      // Verify that file is cached in fileCache
      const cached = _test.fileCache.get(transcriptPath);
      expect(cached).toBeDefined();
      expect(cached?.calls).toHaveLength(1);

      // Mutate the cache entry to verify result2 comes from cache
      cached!.calls = [
        {
          key: "conv-cache-test:1",
          day: localDay(at),
          session: "conv-cache-test",
          input: 9999,
          output: 8888,
          cacheRead: 0,
          cacheWrite: 0,
        },
      ];

      const result2 = await antigravityActivity(context);
      expect(result2?.days[0]?.input).toBe(9999);
      expect(result2?.days[0]?.output).toBe(8888);

      // Now modify the file: change mtime and append new line
      const line2 = JSON.stringify({
        step_index: 2,
        created_at: new Date(at + 1000).toISOString(),
        input_tokens: 500,
        output_tokens: 100,
      });
      writeFileSync(transcriptPath, `${line}\n${line2}\n`, "utf8");
      // Advance mtime by 5 seconds
      const futureSec = Math.floor((Date.now() + 5000) / 1000);
      utimesSync(transcriptPath, futureSec, futureSec);

      const result3 = await antigravityActivity(context);
      expect(result3?.days[0]?.input).toBe(1500);
      expect(result3?.days[0]?.output).toBe(300);
    });
  });

  describe("handling missing or empty brain directory gracefully", () => {
    it("returns undefined when brain directory does not exist", async () => {
      const context = {
        env: { ANTIGRAVITY_APP_DATA_DIR: join(tempDir, "does-not-exist") },
        platform: process.platform,
        since: at - 3_600_000,
      };
      const result = await antigravityActivity(context);
      expect(result).toBeUndefined();
    });

    it("returns undefined when brain directory is empty", async () => {
      const brainDir = join(tempDir, "brain");
      mkdirSync(brainDir, { recursive: true });
      const context = {
        env: { ANTIGRAVITY_APP_DATA_DIR: tempDir },
        platform: process.platform,
        since: at - 3_600_000,
      };
      const result = await antigravityActivity(context);
      expect(result).toBeUndefined();
    });

    it("returns undefined when session directory has no transcript.jsonl", async () => {
      const logsDir = join(tempDir, "brain", "session-empty", ".system_generated", "logs");
      mkdirSync(logsDir, { recursive: true });
      const context = {
        env: { ANTIGRAVITY_APP_DATA_DIR: tempDir },
        platform: process.platform,
        since: at - 3_600_000,
      };
      const result = await antigravityActivity(context);
      expect(result).toBeUndefined();
    });

    it("ignores transcript files older than since", async () => {
      const logsDir = join(tempDir, "brain", "session-old", ".system_generated", "logs");
      mkdirSync(logsDir, { recursive: true });
      const transcript = join(logsDir, "transcript.jsonl");
      writeFileSync(
        transcript,
        JSON.stringify({
          step_index: 1,
          created_at: new Date(at - 100_000_000).toISOString(),
          input_tokens: 100,
          output_tokens: 50,
        }) + "\n",
      );
      const pastSec = Math.floor((at - 100_000_000) / 1000);
      utimesSync(transcript, pastSec, pastSec);

      const context = {
        env: { ANTIGRAVITY_APP_DATA_DIR: tempDir },
        platform: process.platform,
        since: at,
      };
      const result = await antigravityActivity(context);
      expect(result).toBeUndefined();
    });

    it("resolves ANTIGRAVITY_APP_DATA_DIR when directly pointing to brain directory", async () => {
      const brainDir = join(tempDir, "brain");
      const logsDir = join(brainDir, "session-direct", ".system_generated", "logs");
      mkdirSync(logsDir, { recursive: true });
      const transcript = join(logsDir, "transcript.jsonl");
      writeFileSync(
        transcript,
        JSON.stringify({
          step_index: 1,
          created_at: new Date(at).toISOString(),
          input_tokens: 100,
          output_tokens: 50,
        }) + "\n",
      );

      const context = {
        env: { ANTIGRAVITY_APP_DATA_DIR: brainDir },
        platform: process.platform,
        since: at - 3600_000,
      };
      const result = await antigravityActivity(context);
      expect(result).toBeDefined();
      expect(result?.sessions).toBe(1);
    });
  });

  describe("handling corrupt or malformed lines without crashing", () => {
    it("skips non-JSON, truncated, or primitive lines", async () => {
      const calls = await _test.antigravityCalls(
        lines(
          "",
          "   ",
          "not valid json {{{",
          "{ truncated json",
          "null",
          "123",
          "true",
          "\"string only\"",
          "[]",
          // Valid line after corrupt ones
          {
            step_index: 1,
            created_at: new Date(at).toISOString(),
            input_tokens: 777,
            output_tokens: 333,
          },
        ),
        "/mock/brain/conv-corrupt/.system_generated/logs/transcript.jsonl",
      );

      expect(calls).toHaveLength(1);
      expect(calls[0]?.input).toBe(777);
      expect(calls[0]?.output).toBe(333);
    });

    it("skips lines with missing or unparseable timestamps", async () => {
      const calls = await _test.antigravityCalls(
        lines(
          { step_index: 1, input_tokens: 100, output_tokens: 50 },
          { step_index: 2, created_at: "not-a-date", input_tokens: 100, output_tokens: 50 },
          { step_index: 3, created_at: null, input_tokens: 100, output_tokens: 50 },
        ),
        "/mock/brain/conv-notime/.system_generated/logs/transcript.jsonl",
      );
      expect(calls).toHaveLength(0);
    });

    it("sanitizes invalid or negative token counts to zero and skips lines with zero total tokens", async () => {
      const calls = await _test.antigravityCalls(
        lines(
          {
            step_index: 1,
            created_at: new Date(at).toISOString(),
            input_tokens: -50,
            output_tokens: NaN,
            cache_read_tokens: "ten thousand",
          },
          {
            step_index: 2,
            created_at: new Date(at).toISOString(),
            input_tokens: 100,
            output_tokens: -10,
          },
        ),
        "/mock/brain/conv-invalid-counts/.system_generated/logs/transcript.jsonl",
      );

      expect(calls).toHaveLength(1);
      expect(calls[0]?.input).toBe(100);
      expect(calls[0]?.output).toBe(0);
    });
  });

  describe("fetchUsage integration", () => {
    it("reports Antigravity activity via fetchUsage", async () => {
      const logsDir = join(tempDir, "brain", "fetch-usage-test", ".system_generated", "logs");
      mkdirSync(logsDir, { recursive: true });
      const transcript = join(logsDir, "transcript.jsonl");
      // fetchUsage looks back from now (7 days), so this one can't use the fixed date.
      writeFileSync(
        transcript,
        JSON.stringify({
          step_index: 1,
          created_at: new Date(Date.now() - 60_000).toISOString(),
          input_tokens: 2500,
          output_tokens: 500,
          cache_read_tokens: 1000,
        }) + "\n",
      );

      const { fetchUsage } = await import("./index.js");
      const usage = await fetchUsage({
        providers: ["antigravity"],
        env: { ANTIGRAVITY_APP_DATA_DIR: tempDir },
        days: 7,
      });

      expect(usage).toHaveLength(1);
      const antigravity = usage[0];
      expect(antigravity?.provider).toBe("antigravity");
      expect(antigravity?.activity?.sessions).toBe(1);
      expect(antigravity?.activity?.days[0]?.input).toBe(2500);
      expect(antigravity?.activity?.days[0]?.output).toBe(500);
      expect(antigravity?.activity?.days[0]?.cacheRead).toBe(1000);
    });
  });
});
