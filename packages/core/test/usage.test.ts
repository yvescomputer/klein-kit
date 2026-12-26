import { describe, expect, it } from "vitest";
import { _test, localDay, summarize } from "../src/usage/activity.js";
import { periodStart } from "../src/usage/index.js";
import { claudePlanName, claudeSpend, claudeWindows, codexUsage, cursorUsage, windowLabel } from "../src/usage/plans.js";

async function* lines(...values: unknown[]): AsyncGenerator<string> {
  for (const value of values) yield JSON.stringify(value);
}

describe("plan windows", () => {
  it("reads Claude's limits list, scoped weekly limits included", () => {
    const windows = claudeWindows({
      five_hour: { utilization: 99, resets_at: "2026-10-07T01:30:00Z" },
      limits: [
        { kind: "session", group: "session", percent: 7, resets_at: "2026-10-07T01:30:00Z" },
        { kind: "weekly_all", group: "weekly", percent: 45, resets_at: "2026-10-10T14:00:00Z" },
        { kind: "weekly_scoped", group: "weekly", percent: 3, scope: { model: { display_name: "Fable" } } },
      ],
    });
    expect(windows).toEqual([
      { id: "five_hour", label: "5-hour limit", usedPercent: 7, resetsAt: Date.parse("2026-10-07T01:30:00Z"), windowMinutes: 300 },
      { id: "seven_day", label: "Weekly limit", usedPercent: 45, resetsAt: Date.parse("2026-10-10T14:00:00Z"), windowMinutes: 10_080 },
      { id: "weekly_scoped:Fable", label: "Weekly limit (Fable)", usedPercent: 3, windowMinutes: 10_080 },
    ]);
  });

  it("falls back to Claude's named windows, skipping empty ones", () => {
    expect(claudeWindows({ five_hour: { utilization: 12 }, seven_day: null, seven_day_opus: { utilization: 40 } })).toEqual([
      { id: "five_hour", label: "5-hour limit", usedPercent: 12, windowMinutes: 300 },
      { id: "seven_day_opus", label: "Weekly limit (Opus)", usedPercent: 40, windowMinutes: 10_080 },
    ]);
  });

  it("names Claude plans and reads extra usage in minor units", () => {
    expect(claudePlanName("max", "default_claude_max_20x")).toBe("Max 20x");
    expect(claudePlanName("pro", "default_claude_pro")).toBe("Pro");
    expect(claudeSpend({ extra_usage: { is_enabled: false, used_credits: 500 } })).toEqual([]);
    expect(claudeSpend({ extra_usage: { is_enabled: true, used_credits: 1250, monthly_limit: 5000, currency: "usd" } })).toEqual([
      { label: "Extra usage this month", used: 12.5, limit: 50, currency: "USD" },
    ]);
  });

  it("reads Codex's buckets, shortest window first, with credits", () => {
    const usage = codexUsage({
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          planType: "prolite",
          primary: { usedPercent: 52, windowDurationMins: 10_080, resetsAt: 1_791_635_431 },
          secondary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1_791_600_000 },
          credits: { hasCredits: true, balance: "120" },
        },
        codex_spark: { limitId: "codex_spark", limitName: "Spark", primary: { usedPercent: 0, windowDurationMins: 10_080 } },
      },
    });
    expect(usage.plan).toBe("Pro Lite");
    expect(usage.windows.map((window) => [window.label, window.usedPercent])).toEqual([
      ["5-hour limit", 10],
      ["Weekly limit", 52],
      ["Weekly limit (Spark)", 0],
    ]);
    expect(usage.windows[1]?.resetsAt).toBe(1_791_635_431_000);
    expect(usage.spend).toEqual([{ label: "Credits left", used: 120, currency: "credits", balance: true }]);
  });

  it("reads Cursor's period as cursor-agent's /usage does", () => {
    const usage = cursorUsage(
      {
        billingCycleEnd: "1793000000000",
        planUsage: { includedSpend: 1000, limit: 2000, autoPercentUsed: 20 },
        spendLimitUsage: { individualUsed: 450, individualLimit: 2000 },
      },
      { planInfo: { planName: "Pro" } },
      undefined,
    );
    expect(usage).toEqual({
      plan: "Pro",
      windows: [
        { id: "included", label: "Included usage", usedPercent: 50, resetsAt: 1_793_000_000_000 },
        { id: "auto", label: "Auto", usedPercent: 20, resetsAt: 1_793_000_000_000 },
      ],
      spend: [{ label: "On-demand this cycle", used: 4.5, limit: 20 }],
    });
    expect(cursorUsage({}, {}, { hardLimit: 2_147_483_647 }).message).toMatch(/dashboard/);
  });

  it("words window lengths", () => {
    expect([300, 10_080, 2_880, 90, undefined].map(windowLabel)).toEqual([
      "5-hour limit",
      "Weekly limit",
      "2-day limit",
      "90-minute limit",
      "Limit",
    ]);
  });
});

describe("local activity", () => {
  const at = Date.parse("2026-10-06T12:00:00Z");

  it("counts a Claude message once, however many content blocks repeat its usage", async () => {
    const usage = { input_tokens: 2, output_tokens: 300, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50 };
    const line = (requestId: string) => ({
      type: "assistant",
      timestamp: new Date(at).toISOString(),
      requestId,
      sessionId: "s1",
      message: { id: "msg_1", usage },
    });
    const calls = await _test.claudeCalls(lines(line("req_1"), line("req_1"), { type: "user", message: { usage } }), "a.jsonl");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ day: localDay(at), session: "s1", input: 2, output: 300, cacheRead: 1000, cacheWrite: 50 });
  });

  it("takes each Codex request as the running total's step, and survives a restart", async () => {
    const event = (total: Record<string, number>, last?: Record<string, number>) => ({
      timestamp: new Date(at).toISOString(),
      type: "event_msg",
      payload: { type: "token_count", info: { total_token_usage: total, ...(last ? { last_token_usage: last } : {}) } },
    });
    const calls = await _test.codexCalls(
      lines(
        event({ input_tokens: 100, cached_input_tokens: 0, output_tokens: 10, total_tokens: 110 }),
        // Repeated unchanged: no request.
        event({ input_tokens: 100, cached_input_tokens: 0, output_tokens: 10, total_tokens: 110 }),
        event({ input_tokens: 250, cached_input_tokens: 100, output_tokens: 30, total_tokens: 280 }),
        event(
          { input_tokens: 40, cached_input_tokens: 0, output_tokens: 5, total_tokens: 45 },
          { input_tokens: 40, cached_input_tokens: 0, output_tokens: 5, total_tokens: 45 },
        ),
      ),
      "rollout.jsonl",
    );
    expect(calls.map(({ input, cacheRead, output }) => [input, cacheRead, output])).toEqual([
      [100, 0, 10],
      [50, 100, 20],
      [40, 0, 5],
    ]);
  });

  it("reads Pi's assistant messages with their cost", async () => {
    const calls = await _test.piCalls(
      lines(
        { type: "session", id: "h" },
        {
          type: "message",
          id: "e1",
          message: { role: "assistant", timestamp: at, usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.25 } } },
        },
      ),
      "pi.jsonl",
    );
    expect(calls).toEqual([
      { key: "e1", day: localDay(at), session: "pi.jsonl", input: 10, output: 5, cacheRead: 0, cacheWrite: 0, costUSD: 0.25 },
    ]);
  });

  it("reads Antigravity's planner responses and usage", async () => {
    const calls = await _test.antigravityCalls(
      lines(
        { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "hello" },
        {
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: new Date(at).toISOString(),
          input_tokens: 1200,
          cache_read_tokens: 400,
          output_tokens: 150,
        },
        {
          id: "step-2",
          timestamp: new Date(at).toISOString(),
          conversation_id: "conv-1",
          usage: { input_tokens: 50, output_tokens: 20, cache_read_tokens: 10, cache_write_tokens: 5, cost: { total: 0.05 } },
        },
      ),
      "/Users/ada/.gemini/antigravity-cli/brain/conv-1/.system_generated/logs/transcript.jsonl",
    );
    expect(calls).toEqual([
      { key: "conv-1:1", day: localDay(at), session: "conv-1", input: 1200, output: 150, cacheRead: 400, cacheWrite: 0 },
      { key: "conv-1:step-2", day: localDay(at), session: "conv-1", input: 50, output: 20, cacheRead: 10, cacheWrite: 5, costUSD: 0.05 },
    ]);
  });

  it("sums calls into days within the period, each key once", () => {
    const since = periodStart(2, at);
    const call = (key: string, day: string, output: number) => ({ key, day, session: key[0]!, input: 1, output, cacheRead: 0, cacheWrite: 0, costUSD: 0.5 });
    const summary = summarize(
      [call("a1", localDay(at), 10), call("a1", localDay(at), 10), call("b1", localDay(at - 86_400_000), 5), call("c1", "2020-01-01", 99)],
      since,
      true,
    );
    expect(summary).toEqual({
      days: [
        { day: localDay(at - 86_400_000), input: 1, output: 5, cacheRead: 0, cacheWrite: 0, costUSD: 0.5 },
        { day: localDay(at), input: 1, output: 10, cacheRead: 0, cacheWrite: 0, costUSD: 0.5 },
      ],
      sessions: 2,
      hasCost: true,
    });
    expect(summarize([], since, false)).toBeUndefined();
  });
});
