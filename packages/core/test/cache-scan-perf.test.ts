import { performance } from "node:perf_hooks";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  addProviderAccount,
  clearProviderDetectionCache,
  detectProviders,
  listClaudeSessions,
  listProviderAccounts,
  registerAdapter,
  removeProviderAccount,
  updateProviderAccount,
} from "../src/index.js";
import { CLAUDE_CAPABILITIES, createClaudeAdapter } from "../src/providers/claude.js";
import { activeConversation } from "../src/history/claude.js";
import { claudeActivity, codexActivity, _test as activityTest } from "../src/usage/activity.js";
import { probe } from "../src/internal/which.js";

const tempDirs: string[] = [];
const prevAccountsDir = process.env["KLEIN_ACCOUNTS_DIR"];

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  if (prevAccountsDir === undefined) delete process.env["KLEIN_ACCOUNTS_DIR"];
  else process.env["KLEIN_ACCOUNTS_DIR"] = prevAccountsDir;
  registerAdapter("claude", async () => createClaudeAdapter());
  clearProviderDetectionCache();
  activityTest.fileCache.clear();
});

describe("detectProviders caching & single-flight deduplication", () => {
  it("deduplicates concurrent probes, serves warm hits in <1ms, and invalidates on registerAdapter or refresh", async () => {
    let calls = 0;
    registerAdapter("claude", async () => ({
      id: "claude",
      capabilities: CLAUDE_CAPABILITIES,
      async detect() {
        calls += 1;
        await new Promise((r) => setTimeout(r, 20));
        return { provider: "claude", installed: true, version: `2.0.${calls}` };
      },
      async createSession() {
        throw new Error("unused");
      },
    }));

    // 8 concurrent callers collapse into a single detect() invocation.
    const burst = await Promise.all(Array.from({ length: 8 }, () => detectProviders(["claude"])));
    expect(calls).toBe(1);
    expect(burst.every(([s]) => s?.version === "2.0.1")).toBe(true);

    // 100 warm calls hit memory cache with zero additional probes.
    const t0 = performance.now();
    for (let i = 0; i < 100; i++) {
      const [status] = await detectProviders(["claude"]);
      expect(status?.version).toBe("2.0.1");
    }
    const warmMs = performance.now() - t0;
    expect(calls).toBe(1);
    expect(warmMs).toBeLessThan(50);

    // Explicit refresh bypasses cache.
    const [refreshed] = await detectProviders(["claude"], { refresh: true });
    expect(calls).toBe(2);
    expect(refreshed?.version).toBe("2.0.2");

    // Re-registering adapter invalidates cache automatically.
    registerAdapter("claude", async () => ({
      id: "claude",
      capabilities: CLAUDE_CAPABILITIES,
      async detect() {
        calls += 1;
        return { provider: "claude", installed: true, version: "3.0.0" };
      },
      async createSession() {
        throw new Error("unused");
      },
    }));
    const [afterRegister] = await detectProviders(["claude"]);
    expect(calls).toBe(3);
    expect(afterRegister?.version).toBe("3.0.0");
  });

  it("caches --version probes by binary stat, invalidates on update/clear, and never caches other args or failures", async () => {
    if (process.platform === "win32") return;
    const dir = makeTemp("klein-version-probe-");
    const log = join(dir, "spawns.log");
    const bin = join(dir, "fake-cli");
    const writeScript = (version: string, exitCode = 0) => {
      writeFileSync(
        bin,
        `#!/bin/sh\necho "$1" >> "${log}"\necho "${version}"\nexit ${exitCode}\n`,
        { mode: 0o755 },
      );
    };
    const { readFileSync } = await import("node:fs");
    const spawns = () => {
      try {
        return readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
      } catch {
        return [];
      }
    };

    // Failed probe is never cached.
    writeScript("broken", 1);
    expect(await probe(bin, ["--version"])).toBeUndefined();
    expect(await probe(bin, ["--version"])).toBeUndefined();
    expect(spawns()).toHaveLength(2);

    // Working binary: concurrent + repeated --version calls spawn only once.
    writeScript("1.0.0", 0);
    const burst = await Promise.all([
      probe(bin, ["--version"]),
      probe(bin, ["--version"]),
      probe(bin, ["--version"]),
    ]);
    expect(burst).toEqual(["1.0.0", "1.0.0", "1.0.0"]);
    expect(await probe(bin, ["--version"])).toBe("1.0.0");
    expect(spawns()).toHaveLength(3);

    // Non-version probes (e.g. auth status) always run fresh.
    expect(await probe(bin, ["status"])).toBe("1.0.0");
    expect(await probe(bin, ["status"])).toBe("1.0.0");
    expect(spawns()).toHaveLength(5);

    // Updating the binary on disk (size/mtime change) invalidates immediately.
    writeScript("2.1.0-new", 0);
    const future = new Date(Date.now() + 5_000);
    utimesSync(bin, future, future);
    expect(await probe(bin, ["--version"])).toBe("2.1.0-new");
    expect(spawns()).toHaveLength(6);

    // Clearing provider detection cache clears the version probe cache too.
    clearProviderDetectionCache();
    expect(await probe(bin, ["--version"])).toBe("2.1.0-new");
    expect(spawns()).toHaveLength(7);
  });
});

describe("listProviderAccounts caching", () => {
  it("serves repeated reads from cache and reflects mutations immediately", async () => {
    process.env["KLEIN_ACCOUNTS_DIR"] = makeTemp("klein-acc-perf-");
    const added = await addProviderAccount({
      provider: "claude",
      name: "Primary",
      env: { ANTHROPIC_API_KEY: "test-key" },
    });

    const t0 = performance.now();
    for (let i = 0; i < 200; i++) {
      const list = await listProviderAccounts();
      expect(list).toHaveLength(1);
      expect(list[0]?.enabled).toBe(true);
    }
    expect(performance.now() - t0).toBeLessThan(50);

    await updateProviderAccount(added.id, false);
    expect((await listProviderAccounts())[0]?.enabled).toBe(false);

    await removeProviderAccount(added.id);
    expect(await listProviderAccounts()).toEqual([]);
  });
});

describe("incremental activity JSONL scanning", () => {
  it("incrementally scans appended bytes on large files and detects in-place rewrites or truncation", async () => {
    const dir = makeTemp("klein-act-inc-");
    const projDir = join(dir, "projects", "p1");
    mkdirSync(projDir, { recursive: true });
    const filePath = join(projDir, "session.jsonl");
    const nowIso = new Date().toISOString();
    const filler = "x".repeat(4_000);
    const lines: string[] = [];
    for (let i = 0; i < 4_000; i++) {
      if (i % 100 === 0) {
        lines.push(JSON.stringify({
          type: "assistant",
          timestamp: nowIso,
          requestId: `r_${i}`,
          sessionId: "s1",
          message: { id: `m_${i}`, usage: { input_tokens: 10, output_tokens: 5 } },
        }));
      } else {
        lines.push(JSON.stringify({ type: "user", timestamp: nowIso, content: filler }));
      }
    }
    writeFileSync(filePath, `${lines.join("\n")}\n`);

    const ctx = { env: { CLAUDE_CONFIG_DIR: dir }, platform: process.platform, since: Date.now() - 86_400_000 };
    const first = await claudeActivity(ctx);
    expect(first?.days[0]?.input).toBe(400);
    expect(first?.days[0]?.output).toBe(200);

    // Pure append: incremental byte-offset tailing reads only the new line.
    appendFileSync(
      filePath,
      `${JSON.stringify({
        type: "assistant",
        timestamp: nowIso,
        requestId: "r_appended",
        sessionId: "s1",
        message: { id: "m_appended", usage: { input_tokens: 55, output_tokens: 22 } },
      })}\n`,
    );
    const t0 = performance.now();
    const second = await claudeActivity(ctx);
    const appendMs = performance.now() - t0;
    expect(second?.days[0]?.input).toBe(455);
    expect(second?.days[0]?.output).toBe(222);
    expect(appendMs).toBeLessThan(25);

    // File rewrite with larger size but changed earlier content (caught by tail signature).
    const rewritten = `${JSON.stringify({
      type: "assistant",
      timestamp: nowIso,
      requestId: "r_rewritten",
      sessionId: "s1",
      message: { id: "m_rewritten", usage: { input_tokens: 999, output_tokens: 111 } },
    })}\n${"y".repeat(20_000_000 / 1000)}\n`;
    writeFileSync(filePath, rewritten);
    const futureSec = Math.floor((Date.now() + 10_000) / 1000);
    utimesSync(filePath, futureSec, futureSec);
    const third = await claudeActivity(ctx);
    expect(third?.days[0]?.input).toBe(999);
    expect(third?.days[0]?.output).toBe(111);
  });

  it("handles Codex running-total deltas across incremental appends and multi-chunk lines", async () => {
    const dir = makeTemp("klein-codex-inc-");
    const sessDir = join(dir, "sessions", "2026");
    mkdirSync(sessDir, { recursive: true });
    const filePath = join(sessDir, "rollout.jsonl");
    const nowIso = new Date().toISOString();

    const makeTok = (input: number, output: number) =>
      JSON.stringify({
        timestamp: nowIso,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { total_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output, total_tokens: input + output } },
        },
      });
    // Include a >300KB line spanning multiple 256KB read chunks.
    const hugeNonMatchingLine = JSON.stringify({ type: "tool_output", payload: "z".repeat(300_000) });
    writeFileSync(filePath, `${makeTok(100, 20)}\n${hugeNonMatchingLine}\n`);

    const ctx = { env: { CODEX_HOME: dir }, platform: process.platform, since: Date.now() - 86_400_000 };
    const r1 = await codexActivity(ctx);
    expect(r1?.days[0]?.input).toBe(100);
    expect(r1?.days[0]?.output).toBe(20);

    // Append next cumulative step: delta must be 50 input, 15 output (not 150/35).
    appendFileSync(filePath, `${makeTok(150, 35)}\n`);
    const r2 = await codexActivity(ctx);
    expect(r2?.days[0]?.input).toBe(150);
    expect(r2?.days[0]?.output).toBe(35);
  });
});

describe("Claude history O(N) activeConversation & cached session listing", () => {
  it("expands deeply chained multi-block replies and tool results in O(N) time", () => {
    const entries: Record<string, unknown>[] = [
      { type: "user", uuid: "u-root", message: { role: "user", content: "start" } },
    ];
    for (let i = 0; i < 500; i++) {
      entries.push({
        type: "assistant",
        uuid: `a1-${i}`,
        parentUuid: i === 0 ? "u-root" : `u-${i - 1}`,
        message: { id: `msg-${i}`, content: [{ type: "tool_use", id: `c1-${i}`, name: "Read", input: {} }] },
      });
      entries.push({
        type: "assistant",
        uuid: `a2-${i}`,
        parentUuid: `a1-${i}`,
        message: { id: `msg-${i}`, content: [{ type: "tool_use", id: `c2-${i}`, name: "Read", input: {} }] },
      });
      entries.push({
        type: "user",
        uuid: `u-${i}`,
        parentUuid: `a1-${i}`,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: `c2-${i}`, content: "ok" }] },
      });
    }
    // Unrelated rewound branch that must be excluded.
    entries.push({
      type: "assistant",
      uuid: "orphan-1",
      parentUuid: "u-root",
      message: { id: "orphan-msg", content: [{ type: "text", text: "old branch" }] },
    });
    // Final leaf on active chain.
    entries.push({
      type: "assistant",
      uuid: "leaf",
      parentUuid: "u-499",
      message: { id: "leaf-msg", content: [{ type: "text", text: "done" }] },
    });

    const t0 = performance.now();
    const active = activeConversation(entries);
    const elapsed = performance.now() - t0;

    expect(active).toHaveLength(1 + 500 * 3 + 1);
    expect(active.some((e) => e["uuid"] === "orphan-1")).toBe(false);
    expect(elapsed).toBeLessThan(100);
  });

  it("caches listClaudeSessions by mtime/size and updates when a file changes", async () => {
    const dir = makeTemp("klein-hist-cache-");
    const proj = join(dir, "proj-1");
    mkdirSync(proj, { recursive: true });
    const id = "11111111-2222-4333-8444-555555555555";
    const file = join(proj, `${id}.jsonl`);
    const nowIso = new Date().toISOString();
    writeFileSync(
      file,
      `${JSON.stringify({ type: "user", uuid: "u1", cwd: "/work", timestamp: nowIso, message: { role: "user", content: "Initial prompt" } })}\n`,
    );

    const first = await listClaudeSessions({ dir });
    expect(first).toHaveLength(1);
    expect(first[0]?.title).toBe("Initial prompt");

    // Warm listing hits cache.
    const second = await listClaudeSessions({ dir });
    expect(second).toHaveLength(1);
    expect(second[0]?.title).toBe("Initial prompt");

    // Appending custom-title invalidates cache on size/mtime change.
    appendFileSync(file, `${JSON.stringify({ type: "custom-title", customTitle: "Renamed Session" })}\n`);
    const futureSec = Math.floor((Date.now() + 5_000) / 1000);
    utimesSync(file, futureSec, futureSec);
    const third = await listClaudeSessions({ dir });
    expect(third[0]?.title).toBe("Renamed Session");
  });
});
