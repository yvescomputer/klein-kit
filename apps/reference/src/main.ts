/**
 * klein-kit reference app — living documentation.
 *
 * Usage:
 *   pnpm start detect                       # probe installed agents
 *   pnpm start chat <provider> "<prompt>"   # one streamed session
 *   pnpm start pipeline "<goal>"            # plan -> implement -> review across agents
 */
import { createAgent, detectProviders } from "@klein-kit/core";
import type { AgentEvent, ProviderId } from "@klein-kit/core";
import { runWorkflow, workflow } from "@klein-kit/orchestrate";

const [command, ...rest] = process.argv.slice(2);

switch (command) {
  case "detect":
    await detect();
    break;
  case "chat":
    await chat(rest[0] as ProviderId, rest.slice(1).join(" "));
    break;
  case "pipeline":
    await pipeline(rest.join(" "));
    break;
  default:
    console.log("commands: detect | chat <provider> <prompt> | pipeline <goal>");
}

async function detect(): Promise<void> {
  for (const status of await detectProviders()) {
    const auth =
      status.authenticated === undefined ? "" : status.authenticated ? " (logged in)" : " (logged OUT)";
    console.log(
      status.installed
        ? `✓ ${status.provider} ${status.version ?? ""}${auth} — ${status.path}`
        : `✗ ${status.provider} not installed`,
    );
  }
}

async function chat(provider: ProviderId, prompt: string): Promise<void> {
  const session = await createAgent({
    provider,
    permissionMode: "ask",
    onPermissionRequest: async (request) => {
      // A real app would prompt the user; the reference app allows and logs.
      console.log(`\n[permission] ${request.kind}: ${request.title} -> allow`);
      return { behavior: "allow" };
    },
  });

  const turn = session.prompt(prompt);
  for await (const event of turn) render(event);
  const result = await turn;
  console.log(`\n\n[done] stop=${result.stopReason} files=${result.filesChanged.length}`);
  if (result.usage) {
    console.log(`[usage] in=${result.usage.inputTokens ?? "?"} out=${result.usage.outputTokens ?? "?"}`);
  }
  console.log(`[resume] ${session.provider}:${session.nativeSessionId ?? "n/a"}`);
  await session.close();
}

function render(event: AgentEvent): void {
  switch (event.type) {
    case "message.delta":
      process.stdout.write(event.text);
      break;
    case "reasoning.delta":
      process.stdout.write(`\x1b[2m${event.text}\x1b[0m`);
      break;
    case "plan.updated":
      console.log("\n[plan]", event.plan.map((p) => `${p.status === "completed" ? "✓" : "·"} ${p.step}`).join(" | "));
      break;
    case "todo.updated":
      console.log("\n[todos]", event.todos.map((t) => `${t.status === "completed" ? "✓" : "·"} ${t.text}`).join(" | "));
      break;
    case "tool.started":
      console.log(`\n[tool:${event.tool.kind}] ${event.tool.title ?? event.tool.name}`);
      break;
    case "file.changed":
      console.log(`\n[files] ${event.changes.map((c) => `${c.kind} ${c.path}`).join(", ")}`);
      break;
    case "usage.updated":
      if (event.usage.contextUsed && event.usage.contextWindow) {
        process.stdout.write(
          `\r\x1b[2m[context ${Math.round((100 * event.usage.contextUsed) / event.usage.contextWindow)}%]\x1b[0m`,
        );
      }
      break;
    default:
      break;
  }
}

async function pipeline(goal: string): Promise<void> {
  const def = workflow("reference-pipeline", goal)
    .plan("plan")
    .implement("impl", { dependsOn: ["plan"] })
    .review("review", "impl", { retries: 1 })
    .build();

  const result = await runWorkflow(def, {
    onEvent: (event) => {
      switch (event.type) {
        case "step.started":
          console.log(`\n=== ${event.stepId} -> ${event.provider} (attempt ${event.attempt})`);
          break;
        case "review.verdict":
          console.log(`[review] ${event.verdict.verdict}`);
          break;
        case "agent":
          if (event.event.type === "message.delta") process.stdout.write(event.event.text);
          break;
        default:
          break;
      }
    },
  });

  console.log(`\n\nworkflow ${result.status}`);
  for (const step of Object.values(result.results)) {
    console.log(`- ${step.stepId}: ${step.status} (${step.provider ?? "-"})`);
  }
}
