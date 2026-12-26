// Separate entry point so the ordinary test suite never starts a real agent.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, PROVIDER_IDS } from "../../dist/index.js";
import { cases, evaluate } from "./agent-quality.mjs";

const [mode, provider, model, extra] = process.argv.slice(2);
if (mode !== "--live" || !PROVIDER_IDS.includes(provider) || !model || extra !== undefined) {
  console.error("Usage: node test/evals/live.mjs --live PROVIDER MODEL");
  process.exitCode = 2;
} else {
  for (const scenario of cases) {
    let status = "provider-error";
    const cwd = await mkdtemp(join(tmpdir(), "klein-eval-"));
    let session;
    let timer;
    try {
      session = await createAgent({
        cwd, provider, model,
        permissionMode: "read-only",
        onPermissionRequest: () => ({ behavior: "deny" }),
      });
      status = await Promise.race([
        evaluate(session, scenario),
        new Promise(resolve => { timer = setTimeout(() => resolve("timeout"), 120_000); }),
      ]);
    } catch {
      // Never print provider errors or task content.
    } finally {
      clearTimeout(timer);
      if (session) await session.close().catch(() => { status = "close-error"; });
      await rm(cwd, { recursive: true, force: true });
    }
    console.log(JSON.stringify({ provider, scenario: scenario.id, status }));
    if (status !== "pass") process.exitCode = 1;
  }
}
