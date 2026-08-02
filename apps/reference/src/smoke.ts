/**
 * Live smoke test: one real turn per provider, in a throwaway sandbox dir.
 * Verifies spawn, streaming, tool execution, permissions, usage, and resume id.
 *
 *   pnpm --filter klein-kit-reference smoke            # all installed
 *   pnpm --filter klein-kit-reference smoke codex pi   # subset
 *
 * Uses real quota (one small turn per provider).
 */
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, detectProviders } from "@klein-kit/core";
import type { AgentEventType, ProviderId } from "@klein-kit/core";

const TURN_TIMEOUT_MS = 240_000;
const MARKER = "hi from klein-kit";

interface SmokeResult {
  provider: ProviderId;
  ok: boolean;
  detail: string;
  eventCounts: Partial<Record<AgentEventType, number>>;
  permissionsSeen: number;
  fileVerified: boolean;
  usage: string;
  resumeId: string | undefined;
  ms: number;
}

const requested = process.argv.slice(2) as ProviderId[];
const detected = await detectProviders();
const targets =
  requested.length > 0
    ? requested
    : detected.filter((s) => s.installed).map((s) => s.provider);

const results: SmokeResult[] = [];
for (const provider of targets) {
  results.push(await smoke(provider));
}

console.log("\n=== SMOKE SUMMARY ===");
for (const r of results) {
  console.log(
    `${r.ok ? "PASS" : "FAIL"} ${r.provider.padEnd(9)} ${r.ms}ms ` +
      `perms=${r.permissionsSeen} file=${r.fileVerified ? "yes" : "NO"} ` +
      `usage=${r.usage} resume=${r.resumeId ?? "none"}${r.ok ? "" : ` — ${r.detail}`}`,
  );
  console.log(`      events: ${Object.entries(r.eventCounts).map(([k, v]) => `${k}:${v}`).join(" ")}`);
}
process.exitCode = results.every((r) => r.ok) ? 0 : 1;

async function smoke(provider: ProviderId): Promise<SmokeResult> {
  const started = Date.now();
  const eventCounts: SmokeResult["eventCounts"] = {};
  let permissionsSeen = 0;
  const base: Omit<SmokeResult, "ok" | "detail"> = {
    provider,
    eventCounts,
    permissionsSeen: 0,
    fileVerified: false,
    usage: "-",
    resumeId: undefined,
    ms: 0,
  };
  console.log(`\n--- ${provider} ---`);
  try {
    const cwd = await mkdtemp(join(tmpdir(), `klein-smoke-${provider}-`));
    const session = await createAgent({
      provider,
      cwd,
      permissionMode: "ask",
      onPermissionRequest: (request) => {
        permissionsSeen++;
        console.log(`  [permission] ${request.kind}: ${request.title} -> allow`);
        return { behavior: "allow" };
      },
    });

    try {
      const turn = session.prompt(
        `Create a file named hello.txt in the current directory containing exactly "${MARKER}" and then reply with just DONE.`,
      );
      const watchdog = setTimeout(() => void session.interrupt(), TURN_TIMEOUT_MS);
      for await (const event of turn) {
        eventCounts[event.type] = (eventCounts[event.type] ?? 0) + 1;
        if (event.type === "message.completed") console.log(`  [msg] ${event.text.slice(0, 80)}`);
        if (event.type === "unknown") console.log(`  [unknown] ${String(event.nativeType)}`);
      }
      clearTimeout(watchdog);
      const result = await turn;

      const fileVerified = await readFile(join(cwd, "hello.txt"), "utf8")
        .then((text) => text.includes(MARKER))
        .catch(() => false);

      const usage = session.usage;
      return {
        ...base,
        ok: fileVerified && result.stopReason === "completed",
        detail: fileVerified ? "" : `file missing (stop=${result.stopReason}, text=${result.text.slice(0, 60)})`,
        permissionsSeen,
        fileVerified,
        usage: `${usage.inputTokens ?? "?"}in/${usage.outputTokens ?? "?"}out`,
        resumeId: session.nativeSessionId,
        ms: Date.now() - started,
      };
    } finally {
      await session.close().catch(() => {});
    }
  } catch (error) {
    return {
      ...base,
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
      permissionsSeen,
      ms: Date.now() - started,
    };
  }
}
