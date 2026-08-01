# klein-kit

**One TypeScript SDK for every local coding agent.** klein-kit drives the coding agents already installed and logged in on your machine — Codex, Claude Code, OpenCode, Cursor, and Pi — through a single, protocol-native session API. Build your own AI coding product without picking a vendor or re-implementing five protocols.

Think AI SDK, but for local agent CLIs: no API keys, no cloud proxy. Each adapter spawns the user's own binary and inherits whatever auth is already on the machine (ChatGPT login for Codex, Claude subscription for Claude Code, and so on).

## Packages

| Package | What it is |
|---|---|
| `@klein-kit/core` | Protocol-native clients: unified sessions, streaming events, permissions, plans/todos, usage, resume. Zero runtime dependencies. |
| `@klein-kit/orchestrate` | Cross-agent workflows: DAG dependencies, task-state handoffs, reviewer loops, verify/repair (CI repair), conflict reconciliation, subagents on every provider. |

## Quick start

```ts
import { createAgent, detectProviders } from "@klein-kit/core";

// What's installed and logged in on this machine?
console.log(await detectProviders());

const session = await createAgent({
  provider: "codex",
  permissionMode: "ask",
  onPermissionRequest: async (req) => {
    // Your UI decides. req carries the native payload on req.raw.
    return { behavior: req.kind === "shell" ? "deny" : "allow" };
  },
});

const turn = session.prompt("Fix the failing test in src/auth.ts");
for await (const event of turn) {
  switch (event.type) {
    case "message.delta":   process.stdout.write(event.text); break;
    case "plan.updated":    renderPlan(event.plan); break;
    case "tool.started":    console.log(`→ ${event.tool.name}`); break;
    case "usage.updated":   showContextMeter(event.usage); break;
  }
}
const result = await turn; // { text, usage, filesChanged, stopReason }

// Resume later, even after your app restarts:
const id = session.nativeSessionId;
```

### Message queueing

Prompting a busy session never throws — the turn is queued and starts when its predecessors settle. `turn.queued` events, `session.queuedTurns`, and `session.cancelQueued(turnId)` give a UI everything it needs for a send-while-streaming input box; `turn.interrupt()` on a queued turn cancels just that turn.

```ts
const first = session.prompt("run the tests");
const followUp = session.prompt("now fix whatever failed"); // queued, runs next
```

### Protocol fidelity, not lowest common denominator

Every backend message becomes a typed `AgentEvent` — plans, todos, tool calls with live output, file diffs, permission requests, reasoning streams, token/context usage — with the untouched native payload always on `event.raw`. Anything klein-kit can't classify still reaches you as an `unknown` event. Per-provider `capabilities` tell you at runtime what's native, emulated, or absent, and `session.raw()` hands you the underlying protocol client when you need provider-only features.

### Cross-agent workflows

```ts
import { workflow, runWorkflow } from "@klein-kit/orchestrate";

const def = workflow("dark-mode", "Add a dark-mode toggle to settings")
  .plan("plan", { agent: { provider: "claude" } })       // Claude plans
  .implement("impl", { agent: { provider: "codex" },     // Codex implements
                       dependsOn: ["plan"] })
  .verify("tests", "pnpm test", { retries: 2 })          // failing tests → repair agent → re-run
  .review("review", "impl", { agent: "auto", retries: 1 }) // independent reviewer; REVISE loops back
  .build();                                              // plain JSON — serialize it, ship it

await runWorkflow(def, { onEvent: (e) => render(e) });
```

Continuity between agents is a structured **task document** (goal, plan, todos, decisions, files touched, open questions, per-agent history with resumable session ids) kept current from native events and injected at each handoff — no provider can read another's session, so klein-kit carries the state across.

## Reference app

`apps/reference` is living documentation: `pnpm start detect`, `pnpm start chat codex "..."`, `pnpm start pipeline "..."`.

## Tiny CLI

Start an interactive coding-agent session with the first installed provider:

```sh
pnpm cli
```

Or send an initial task and choose a provider:

```sh
pnpm cli -- --provider codex "fix the failing tests"
```

Use `--cwd`, `--mode`, and `--help` for the remaining options. The CLI asks before privileged actions by default.

Inside the interactive CLI, use `/switch claude` (or any installed provider) to change agents. Each provider's conversation stays live while parked, so switching back restores its session. Use `/model opus` to change that provider's model; model selections are remembered separately for every provider. Run `/providers` to see availability and `/new` to reset only the active conversation.

## Status

Early. Protocol research for each provider lives in `docs/research/` — each adapter is built against that contract, with fixture-based tests that replay recorded protocol traffic. The Cursor adapter is the most defensive of the five (headless Cursor churns fastest); OpenCode is pinned behaviorally to v1.3.0 quirks documented in research.
