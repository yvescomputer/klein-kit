<p align="center">
  <img src="./assets/klein-kit-banner.png" alt="Klein Kit by Yves Computer Co." width="600">
</p>

**One TypeScript SDK for every local coding agent.** klein-kit drives the coding agents already installed and logged in on your machine — Codex, Claude Code, OpenCode, Cursor, Pi, and Antigravity — through a single, protocol-native session API. Build your own AI coding product without picking a vendor or re-implementing six protocols.

Think AI SDK, but for local agent CLIs: no API keys, no cloud proxy. Each adapter spawns the user's own binary and inherits whatever auth is already on the machine (ChatGPT login for Codex, Claude subscription for Claude Code, and so on).

## Packages

| Package | What it is |
|---|---|
| `@klein-kit/core` | Protocol-native clients: unified sessions, streaming events, permissions, checklists, usage, resume. Zero runtime dependencies. |
| `@klein-kit/orchestrate` | Cross-agent workflows: DAG dependencies, task-state handoffs, reviewer loops, verify/repair (CI repair), conflict reconciliation, subagents on every provider. |
| `@klein-kit/react` | React hooks: stream local coding-agent sessions, permissions, checklists, and cross-agent workflows into your UI. |
| `@klein-kit/server` | Host core sessions and workflows over the `klein-remote/1` WebSocket protocol. |
| `@klein-kit/client` | Drive remote sessions through the same `AgentSession` and `Turn` interfaces as core. |
| `@klein-kit/protocol` | Shared wire types and constants for custom remote clients and servers. |
| `@klein-kit/computer` | Background desktop automation on Linux with Hyprland and on macOS. Requires native helpers. |

## Quick start

Install Node.js 20 or later and sign in to at least one supported agent CLI.

```sh
npm install @klein-kit/core
```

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

const models = await session.listModels();
const chosen = await pickModel(models.filter((model) => model.hidden !== true));
if (chosen) await session.setModel(chosen.id);

const turn = session.prompt("Fix the failing test in src/auth.ts");
for await (const event of turn) {
  switch (event.type) {
    case "message.delta":   process.stdout.write(event.text); break;
    case "checklist.updated": renderChecklist(event.items); break;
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

Every native backend message becomes a typed `AgentEvent` — checklists, tool calls with live output, file diffs, permission requests, reasoning streams, token/context usage — with its untouched native payload on `event.raw`. Providers ship one checklist mechanism each (Codex a plan, OpenCode a todo list, Claude either), so all of them arrive as a single `checklist.updated` event carrying `source: "plan" | "todo"` — one subscription renders every provider. Anything klein-kit can't classify still reaches you as an `unknown` event. Per-provider `capabilities` tell you at runtime what's native, emulated, or absent, and `session.raw()` hands you the underlying protocol client when you need provider-only features.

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

Continuity between agents is a structured **task document** (goal, checklist, decisions, files touched, open questions, per-agent history with resumable session ids) kept current from native events and injected at each handoff — no provider can read another's session, so klein-kit carries the state across.

## Reference app

`apps/reference` is living documentation: `pnpm --filter klein-kit-reference start detect`, `pnpm --filter klein-kit-reference start chat codex "..."`, `pnpm --filter klein-kit-reference start pipeline "..."`.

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

## Upgrading to 0.3

Upgrade the Klein Kit packages you use together. The React hooks expect `@klein-kit/core` 0.3.x and the workflow hooks also need `@klein-kit/orchestrate` 0.3.x. Add `"antigravity"` to any exhaustive switch over `ProviderId`.

Core now exposes provider accounts, usage reports, session prewarming, and local Claude and Codex history. Remote clients can use workspace transfers, machine jobs and screen control when the server advertises those capabilities. The wire protocol remains at version 1.

## Known limits

- **Windows** — supported. Executable discovery honors `PATHEXT`, npm `.cmd` shims are read and their interpreter is run directly so arguments stay byte-exact, and process trees are cleaned up with `taskkill`. One edge: a shim that can't be modeled falls back to `cmd.exe`, where arguments containing newlines (e.g. a multi-line `systemPrompt`) are rejected rather than silently truncated.
- **`full-auto` maps to each backend's bypass mode** (e.g. Claude's `bypassPermissions`, Codex `approval_policy: never`). Only expose it in trusted contexts.
- Codex's `ask` mode inherits its sandbox semantics: in-workspace file edits are auto-approved natively and won't reach your permission handler; shell commands outside the sandbox will.
- Provider CLIs change independently. Check `session.capabilities` before enabling optional controls.
