# Pi coding agent — research for a klein-kit adapter

Research date: 2026-07-31. Every claim below is either (a) output from the locally installed
binary, (b) a quote from the docs shipped inside the installed package, or (c) a cited URL.
Inferences are labelled **[inference]**.

---

## 1. Identity

| Field | Value |
|---|---|
| Binary | `/Users/choki/.bun/bin/pi` → symlink to `../install/global/node_modules/@earendil-works/pi-coding-agent/dist/cli.js` |
| npm package | `@earendil-works/pi-coding-agent` |
| Installed version | **0.74.0** (dated 2026-05-07 in the bundled CHANGELOG) |
| Latest on npm | **0.83.0** (registry.npmjs.org, fetched 2026-07-31) |
| Repo | `https://github.com/earendil-works/pi` — "AI agent toolkit: unified LLM API, agent loop, TUI, coding agent CLI", MIT, ~81k stars |
| Author | Mario Zechner |
| Runtime | `#!/usr/bin/env node` script, `"type": "module"`, requires Node >= 20.6.0 |

`pi --version` → `0.74.0`.

This is the project formerly known as **pi-mono** under `badlogic/`, then `earendil-works/pi-mono`,
now `earendil-works/pi`. The 0.74.0 changelog entry is literally the rename:

> Updated repository links and package references for the move to `earendil-works/pi-mono` and `@earendil-works/*` package scopes.

Older references to `@mariozechner/pi-coding-agent` are the pre-rename package name. The 0.73.1
entry describes the self-update path for that rename. Note the doc links inside the installed
package still point at `github.com/earendil-works/pi-mono`, which now redirects.

**Monorepo siblings installed alongside it** (all `^0.74.0`):
`@earendil-works/pi-agent-core` (agent loop), `@earendil-works/pi-ai` (unified multi-provider LLM
API), `@earendil-works/pi-tui` (terminal UI).

### Design philosophy — critical for adapter scoping

From `README.md` ("Philosophy") and `docs/usage.md` ("Design Principles"), pi **deliberately omits**
features the other providers have:

> **No MCP.** … **No sub-agents.** … **No permission popups.** Run in a container, or build your own confirmation flow with extensions … **No plan mode.** … **No built-in to-dos.** … **No background bash.** Use tmux.

> It intentionally does not include built-in MCP, sub-agents, permission popups, plan mode, to-dos, or background bash. You can build or install those workflows as extensions or packages.

Everything absent from the core is reachable through the extension system, and the package ships
working examples for most of it (see §4 and §7).

---

## 2. Programmatic driving

Pi offers **three** integration surfaces. This is the richest of the providers surveyed.

`pi --help` lists:

```
--mode <mode>    Output mode: text (default), json, or rpc
--print, -p      Non-interactive mode: process prompt and exit
```

### 2a. `--mode rpc` — bidirectional JSON-RPC over stdio (recommended)

The headline feature. Full duplex: commands in on stdin, events + responses out on stdout, one
JSON object per line. Unlike a one-shot print mode, the process stays alive and is steerable.

**Verified live** (zero LLM cost — none of these commands hit a model):

```console
$ printf '{"id":"1","type":"get_state"}\n{"id":"2","type":"get_session_stats"}\n' \
    | pi --mode rpc --no-session
```

Actual output (abridged, real machine output):

```json
{"id":"1","type":"response","command":"get_state","success":true,"data":{"model":{"id":"gpt-5.5","name":"GPT-5.5","api":"openai-codex-responses","provider":"openai-codex","baseUrl":"https://chatgpt.com/backend-api","reasoning":true,"thinkingLevelMap":{"xhigh":"xhigh","minimal":"low"},"input":["text","image"],"cost":{"input":5,"output":30,"cacheRead":0.5,"cacheWrite":0},"contextWindow":272000,"maxTokens":128000},"thinkingLevel":"xhigh","isStreaming":false,"isCompacting":false,"steeringMode":"one-at-a-time","followUpMode":"one-at-a-time","sessionId":"019fb807-8b1c-73ab-99b9-7deffce49b7d","autoCompactionEnabled":true,"messageCount":0,"pendingMessageCount":0}}
{"id":"2","type":"response","command":"get_session_stats","success":true,"data":{"sessionId":"019fb807-...","userMessages":0,"assistantMessages":0,"toolCalls":0,"toolResults":0,"totalMessages":0,"tokens":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0},"cost":0,"contextUsage":{"tokens":0,"contextWindow":272000,"percent":0}}}
```

**Framing is strict LF-delimited JSONL.** `docs/rpc.md` calls this out explicitly and it is a real
trap:

> In particular, Node `readline` is not protocol-compliant for RPC mode because it also splits on `U+2028` and `U+2029`, which are valid inside JSON strings.

Clients must split on `\n` only and strip a trailing `\r`. The docs ship a correct
`StringDecoder`-based reader.

Every command accepts an optional `id`; the matching response echoes it. Events never carry an `id`.

**Full command set (0.74.0)**, from `docs/rpc.md`:

- *Prompting*: `prompt`, `steer`, `follow_up`, `abort`, `new_session`
- *State*: `get_state`, `get_messages`
- *Model*: `set_model`, `cycle_model`, `get_available_models`
- *Thinking*: `set_thinking_level`, `cycle_thinking_level`
- *Queue modes*: `set_steering_mode`, `set_follow_up_mode`
- *Compaction*: `compact`, `set_auto_compaction`
- *Retry*: `set_auto_retry`, `abort_retry`
- *Bash*: `bash`, `abort_bash`
- *Session*: `get_session_stats`, `export_html`, `switch_session`, `fork`, `clone`,
  `get_fork_messages`, `get_last_assistant_text`, `set_session_name`
- *Commands*: `get_commands`

Newer versions add `get_entries`, `get_tree` (0.80.3), `get_available_thinking_levels` (0.81.0) —
see §10.

Prompting example:

```json
{"id":"req-1","type":"prompt","message":"Hello, world!"}
{"id":"req-1","type":"response","command":"prompt","success":true}
```

Important semantics: `success: true` means *accepted/queued*, not *completed*.

> `success: true` means the prompt was accepted, queued, or handled immediately. `success: false` means the prompt was rejected before acceptance. Failures after acceptance are reported through the normal event and message stream, not as a second `response` for the same request id.

While streaming, a bare `prompt` is rejected — you must pass `streamingBehavior: "steer"` or
`"followUp"`, or use the dedicated `steer` / `follow_up` commands.

- `steer` — delivered after the current assistant turn finishes its tool calls, before the next LLM call.
- `followUp` — delivered only once the agent fully stops.

Both are queue-mode configurable (`all` vs `one-at-a-time`, default `one-at-a-time`).

Images are supported on `prompt`/`steer`/`follow_up` as
`{"type":"image","data":"<base64>","mimeType":"image/png"}`.

### 2b. `--mode json` — one-shot event stream

```bash
pi --mode json "Your prompt"
```

Emits every session event as a JSON line and exits. Confirmed from `dist/modes/print-mode.js` that
this routes through `runPrintMode`, i.e. **json mode is print mode** — `-p` is not needed, and the
process terminates after the prompt(s).

Source of the emitter (`dist/modes/print-mode.js`):

```js
unsubscribe = session.subscribe((event) => {
    if (mode === "json") {
        writeRawStdout(`${JSON.stringify(event)}\n`);
    }
});
// ...
if (mode === "json") {
    const header = session.sessionManager.getHeader();
    if (header) { writeRawStdout(`${JSON.stringify(header)}\n`); }
}
```

First line is the session header, then raw events:

```json
{"type":"session","version":3,"id":"uuid","timestamp":"...","cwd":"/path"}
{"type":"agent_start"}
{"type":"turn_start"}
{"type":"message_start","message":{"role":"assistant","content":[],...}}
{"type":"message_update","message":{...},"assistantMessageEvent":{"type":"text_delta","delta":"Hello",...}}
{"type":"message_end","message":{...}}
{"type":"turn_end","message":{...},"toolResults":[]}
{"type":"agent_end","messages":[...]}
```

Two verified caveats, both from the source above:
- The header line is emitted **only if `getHeader()` is truthy** — with `--no-session` there may be
  no header. Do not assume line 1 is the header.
- **Exit code is not error-aware in json mode.** The `exitCode = 1` branch is guarded by
  `if (mode === "text")`. In json mode the process exits 0 even when the assistant's `stopReason`
  is `"error"` or `"aborted"`. Detect failure from the event stream, never from the exit status.

### 2c. In-process SDK (`import`)

The package `main`/`types` point at `dist/index.js` / `dist/index.d.ts`, and `docs/sdk.md` documents
a first-class embedding API.

```typescript
import { AuthStorage, createAgentSession, ModelRegistry, SessionManager } from "@earendil-works/pi-coding-agent";

const authStorage = AuthStorage.create();
const modelRegistry = ModelRegistry.create(authStorage);

const { session } = await createAgentSession({
  sessionManager: SessionManager.inMemory(),
  authStorage,
  modelRegistry,
});

session.subscribe((event) => {
  if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
    process.stdout.write(event.assistantMessageEvent.delta);
  }
});

await session.prompt("What files are in the current directory?");
```

The docs are explicit about when to pick which:

> The SDK is preferred when: you want type safety; you're in the same Node.js process; you need direct access to agent state; you want to customize tools/extensions programmatically.
> RPC mode is preferred when: you're integrating from another language; you want process isolation; you're building a language-agnostic client.

**A typed subprocess client ships in the package**: `RpcClient` is exported from the package root
(verified in `dist/index.d.ts` line 22, re-exported from `./modes/index.js`). It spawns pi in RPC
mode and wraps every command as a promise-returning method — `prompt`, `steer`, `followUp`, `abort`,
`getState`, `setModel`, `cycleModel`, `getAvailableModels`, `setThinkingLevel`, `compact`, `bash`,
`getSessionStats`, `exportHtml`, `switchSession`, `fork`, `clone`, `getForkMessages`,
`getLastAssistantText`, `setSessionName`, plus `onEvent(listener)` and `getStderr()`.

`RpcClientOptions` = `{ cliPath?, cwd?, env?, provider?, model?, args? }`.

**[inference]** `RpcClient` is a near-exact reference implementation of the adapter klein-kit needs.
Even if we don't depend on it, its `.d.ts` is the authoritative shape to mirror.

---

## 3. Event taxonomy

Both `--mode json` and `--mode rpc` emit the same `AgentSessionEvent` union.

```typescript
type AgentSessionEvent =
  | AgentEvent
  | { type: "queue_update"; steering: readonly string[]; followUp: readonly string[] }
  | { type: "compaction_start"; reason: "manual" | "threshold" | "overflow" }
  | { type: "compaction_end"; reason: ...; result: CompactionResult | undefined; aborted: boolean; willRetry: boolean; errorMessage?: string }
  | { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
  | { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string };

type AgentEvent =
  | { type: "agent_start" }
  | { type: "agent_end"; messages: AgentMessage[] }
  | { type: "turn_start" }
  | { type: "turn_end"; message: AgentMessage; toolResults: ToolResultMessage[] }
  | { type: "message_start"; message: AgentMessage }
  | { type: "message_update"; message: AgentMessage; assistantMessageEvent: AssistantMessageEvent }
  | { type: "message_end"; message: AgentMessage }
  | { type: "tool_execution_start"; toolCallId: string; toolName: string; args: any }
  | { type: "tool_execution_update"; toolCallId: string; toolName: string; args: any; partialResult: any }
  | { type: "tool_execution_end"; toolCallId: string; toolName: string; result: any; isError: boolean };
```

RPC mode adds `extension_error` and the `extension_ui_request` channel (§4).

### Streaming deltas

`message_update.assistantMessageEvent` carries the fine-grained delta. Types:

| Type | Description |
|---|---|
| `start` | Message generation started |
| `text_start` / `text_delta` / `text_end` | Assistant text |
| `thinking_start` / `thinking_delta` / `thinking_end` | **Reasoning content** |
| `toolcall_start` / `toolcall_delta` / `toolcall_end` | Tool call (end includes full `toolCall`) |
| `done` | reason: `"stop"`, `"length"`, `"toolUse"` |
| `error` | reason: `"aborted"`, `"error"` |

Text streaming looks like:

```json
{"type":"message_update","message":{...},"assistantMessageEvent":{"type":"text_start","contentIndex":0,"partial":{...}}}
{"type":"message_update","message":{...},"assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"Hello","partial":{...}}}
{"type":"message_update","message":{...},"assistantMessageEvent":{"type":"text_end","contentIndex":0,"content":"Hello world","partial":{...}}}
```

Reasoning/thinking is a **first-class streamed content type** (`thinking_delta`), not a side channel.

### Tool events

Built-in tools are `read`, `bash`, `edit`, `write` (from `--help`), plus `grep`, `find`, `ls`
available via the `readOnlyTools` set.

```json
{"type":"tool_execution_start","toolCallId":"call_abc123","toolName":"bash","args":{"command":"ls -la"}}
{"type":"tool_execution_update","toolCallId":"call_abc123","toolName":"bash","args":{"command":"ls -la"},"partialResult":{"content":[{"type":"text","text":"partial output so far..."}],"details":{"truncation":null,"fullOutputPath":null}}}
{"type":"tool_execution_end","toolCallId":"call_abc123","toolName":"bash","result":{"content":[{"type":"text","text":"total 48\n..."}],"details":{...}},"isError":false}
```

Correlate on `toolCallId`. Note the update semantics:

> The `partialResult` in `tool_execution_update` contains the accumulated output so far (not just the delta), allowing clients to simply replace their display on each update.

### Errors

Three distinct error channels, which an adapter must unify:

1. **Command rejection** — `{"type":"response","command":"set_model","success":false,"error":"Model not found: invalid/model"}`
2. **Run failure** — surfaced in the message stream as `AssistantMessage.stopReason: "error" | "aborted"` with `errorMessage`, and as an `error` delta.
3. **Extension failure** — `{"type":"extension_error","extensionPath":"...","event":"tool_call","error":"..."}`

Transient failures are auto-retried and observable:

```json
{"type":"auto_retry_start","attempt":1,"maxAttempts":3,"delayMs":2000,"errorMessage":"529 {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}"}
{"type":"auto_retry_end","success":false,"attempt":3,"finalError":"529 overloaded_error: Overloaded"}
```

### Token usage and cost

Best-in-class among the providers surveyed. Every `AssistantMessage` embeds per-message usage
*including computed dollar cost*:

```json
"usage": {
  "input": 100, "output": 50, "cacheRead": 0, "cacheWrite": 0,
  "cost": {"input": 0.0003, "output": 0.00075, "cacheRead": 0, "cacheWrite": 0, "total": 0.00105}
}
```

And `get_session_stats` gives session rollups plus live context-window pressure:

```json
{"sessionFile":"...","sessionId":"abc123","userMessages":5,"assistantMessages":5,"toolCalls":12,
 "toolResults":12,"totalMessages":22,
 "tokens":{"input":50000,"output":10000,"cacheRead":40000,"cacheWrite":5000,"total":105000},
 "cost":0.45,
 "contextUsage":{"tokens":60000,"contextWindow":200000,"percent":30}}
```

Caveat from the docs: `contextUsage` is omitted when no model/context window is available, and
`contextUsage.tokens`/`percent` are `null` immediately after compaction until a fresh assistant
response supplies usage.

---

## 4. Permissions / approvals — the interesting part

**Core pi has no approval protocol.** "No permission popups" is an explicit non-goal. Out of the box
every tool call executes immediately: it is effectively YOLO-only.

**But a full approval protocol is achievable, and I verified it end-to-end.**

The mechanism has two halves:

**(a) The `tool_call` extension hook can block.** From `docs/extensions.md`:

> Fired after `tool_execution_start`, before the tool executes. **Can block.**
> `event.input` is mutable. Mutate it in place to patch tool arguments before execution.
> - Mutations to `event.input` affect the actual tool execution
> - Return values from `tool_call` only control blocking via `{ block: true, reason?: string }`

Errors here fail safe: "`tool_call` errors block the tool (fail-safe)".

**(b) Extension dialogs are bridged onto the RPC wire.** From `docs/rpc.md`:

> **Dialog methods** (`select`, `confirm`, `input`, `editor`): emit an `extension_ui_request` on stdout and block until the client sends back an `extension_ui_response` on stdin with the matching `id`.

The package ships `examples/extensions/permission-gate.ts` that combines exactly these:

```typescript
pi.on("tool_call", async (event, ctx) => {
	if (event.toolName !== "bash") return undefined;
	const command = event.input.command as string;
	const isDangerous = dangerousPatterns.some((p) => p.test(command));
	if (isDangerous) {
		if (!ctx.hasUI) {
			return { block: true, reason: "Dangerous command blocked (no UI for confirmation)" };
		}
		const choice = await ctx.ui.select(`⚠️ Dangerous command:\n\n  ${command}\n\nAllow?`, ["Yes", "No"]);
		if (choice !== "Yes") return { block: true, reason: "Blocked by user" };
	}
	return undefined;
});
```

Note `ctx.hasUI` is **`true`** in RPC mode ("because the dialog and fire-and-forget methods are
functional via the extension UI sub-protocol"), so this gate prompts rather than hard-blocks.

### Verified live round-trip (zero LLM cost)

I wrote a throwaway extension registering a command that opens a `select` dialog, launched
`pi --mode rpc --no-session -ne -e <ext>`, sent `{"type":"prompt","message":"/approvetest"}`, and
answered the dialog from the client. Real transcript:

```
OUT> {"type":"extension_ui_request","id":"91f913b4-0e8c-4c3c-9ff2-08500c92194e","method":"select","title":"Allow dangerous command?","options":["Allow","Block"]}
IN < {"type":"extension_ui_response","id":"91f913b4-0e8c-4c3c-9ff2-08500c92194e","value":"Block"}
OUT> {"type":"extension_ui_request","id":"c3b0a072-...","method":"notify","message":"RESULT_WAS=Block","notifyType":"warning"}
OUT> {"id":"1","type":"response","command":"prompt","success":true}
```

The extension received `"Block"` from the client. **The approval channel is real and works.**

Response shapes: `{"type":"extension_ui_response","id":"...","value":"Allow"}` for
select/input/editor, `{"...","confirmed":true}` for confirm, `{"...","cancelled":true}` to dismiss
any dialog. Dialogs may carry a `timeout` (ms) after which pi auto-resolves — the client need not
track it.

Fire-and-forget UI methods that also arrive as `extension_ui_request` but expect **no** reply:
`notify`, `setStatus`, `setWidget`, `setTitle`, `set_editor_text`. A client must tolerate and ignore
these. (My very first live RPC test emitted an unsolicited `setStatus` from an installed
third-party extension before any response — see §10.)

**[inference]** klein-kit can therefore ship its own bundled permission-gate extension, inject it
with `-e <path>`, and expose a *real* approval API for pi — matching the other adapters. The
approval granularity is whatever we write into the extension (per-tool, per-path, per-command
pattern), which is strictly more flexible than a fixed built-in policy. The cost is that we own the
policy code.

Related shipped examples worth mining: `protected-paths.ts`, `confirm-destructive.ts`,
`timed-confirm.ts`, `dirty-repo-guard.ts`, `sandbox/`.

---

## 5. Sessions

Persistent by default, and unusually powerful: sessions are **trees**, not linear logs.

### CLI surface

```
--continue, -c         Continue previous session
--resume, -r           Select a session to resume
--session <path|id>    Use specific session file or partial UUID
--fork <path|id>       Fork specific session file or partial UUID into a new session
--session-dir <dir>    Directory for session storage and lookup
--no-session           Don't save session (ephemeral)
```

### Storage

```
~/.pi/agent/sessions/--<path-with-slashes-as-dashes>--/<timestamp>_<uuid>.jsonl
```

Verified on this machine:

```
/Users/choki/.pi/agent/sessions/
├── --Users-choki--
├── --Users-choki-Dev-SaaS-shiori--
├── --Users-choki-Dev-uni-analysis--
└── --Users-choki-Dev-Yves-klein-kit--
```

Overridable via `PI_CODING_AGENT_SESSION_DIR` or `--session-dir`. Agent dir via
`PI_CODING_AGENT_DIR` (default `~/.pi/agent`).

### File format

JSONL. Line 1 is a header (metadata, not part of the tree); every subsequent entry has
`id` (8-char hex), `parentId` (null for root), and ISO `timestamp`.

```json
{"type":"session","version":3,"id":"uuid","timestamp":"2024-12-03T14:00:00.000Z","cwd":"/path/to/project"}
{"type":"message","id":"a1b2c3d4","parentId":null,"timestamp":"...","message":{"role":"user","content":"Hello"}}
{"type":"message","id":"b2c3d4e5","parentId":"a1b2c3d4","timestamp":"...","message":{"role":"assistant","content":[{"type":"text","text":"Hi!"}],"provider":"anthropic","model":"claude-sonnet-4-5","usage":{...},"stopReason":"stop"}}
```

Entry types: `session`, `message`, `model_change`, `thinking_level_change`, `compaction`,
`branch_summary`, `custom`, `custom_message`, `label`, `session_info`.

Session versions: v1 linear (legacy), v2 tree, **v3 current** (renamed `hookMessage` → `custom`).
Older files auto-migrate on load.

`AgentMessage` union: `UserMessage | AssistantMessage | ToolResultMessage | BashExecutionMessage |
CustomMessage | BranchSummaryMessage | CompactionSummaryMessage`.

### Branching

The tree model gives capabilities the other providers lack: `/tree` (navigate and continue from any
prior point *in the same file*), `/fork` (new file from an earlier user message), `/clone`
(duplicate active branch). Over RPC: `fork`, `clone`, `switch_session`, `get_fork_messages`,
`new_session` (with optional `parentSession` lineage).

`buildSessionContext()` walks leaf→root to produce the LLM message list, splicing in compaction
summaries and branch summaries.

### Compaction

Automatic when context fills, or manual. Observable via `compaction_start` / `compaction_end` with
`reason: "manual" | "threshold" | "overflow"`. On `overflow` success, `willRetry: true` and pi
re-runs the prompt itself. Toggle with `set_auto_compaction`.

---

## 6. Models, controls, and auth

### Provider/model selection

```
--provider <name>       Provider name (default: google)
--model <pattern>       Model pattern or ID (supports "provider/id" and optional ":<thinking>")
--models <patterns>     Comma-separated model patterns for Ctrl+P cycling (globs, fuzzy)
--thinking <level>      off, minimal, low, medium, high, xhigh
--list-models [search]  List available models
```

Model IDs support inline thinking: `--model sonnet:high`, `--model openai/gpt-4o`.

Over RPC: `set_model {provider, modelId}`, `cycle_model`, `get_available_models`,
`set_thinking_level {level}`, `cycle_thinking_level`.

A `Model` object:

```json
{"id":"claude-sonnet-4-20250514","name":"Claude Sonnet 4","api":"anthropic-messages",
 "provider":"anthropic","baseUrl":"https://api.anthropic.com","reasoning":true,
 "input":["text","image"],"contextWindow":200000,"maxTokens":16384,
 "cost":{"input":3.0,"output":15.0,"cacheRead":0.3,"cacheWrite":3.75}}
```

Thinking levels: `off | minimal | low | medium | high | xhigh` (`xhigh` is OpenAI codex-max only).
Models may carry a `thinkingLevelMap` remapping levels per provider — seen live on gpt-5.5:
`"thinkingLevelMap":{"xhigh":"xhigh","minimal":"low"}`.

### Auth — directly relevant to "reuse the machine's existing auth"

Pi maintains **its own credential store** at `~/.pi/agent/auth.json` (mode `0600`), which holds both
API keys and **OAuth subscription tokens**, auto-refreshed.

> Pi supports subscription-based providers via OAuth … Use `/login` in interactive mode, then select a provider: ChatGPT Plus/Pro (Codex), Claude Pro/Max, GitHub Copilot. … Tokens are stored in `~/.pi/agent/auth.json` and auto-refresh when expired.

Verified structure on this machine (values redacted to type + length):

```
/openai-codex/type => "oauth"     /openai-codex/{access,refresh,expires,accountId}
/anthropic/type    => "oauth"     /anthropic/{access,refresh,expires}
/github-copilot/type => "oauth"   /github-copilot/{access,refresh,expires}
```

So this machine already has three live subscription logins inside pi's own store.

Resolution priority (`docs/sdk.md`):
1. Runtime overrides (`setRuntimeApiKey`, not persisted)
2. Stored credentials in `auth.json` (API keys or OAuth tokens)
3. Environment variables (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, …)
4. Fallback resolver for custom providers from `models.json`

`--help` enumerates ~30 provider env vars (Anthropic, OpenAI, Azure, DeepSeek, Gemini, Groq,
Cerebras, xAI, Fireworks, OpenRouter, Vercel AI Gateway, ZAI, Mistral, MiniMax, Moonshot, OpenCode,
Kimi, Cloudflare, Xiaomi, AWS Bedrock, …).

**Cost gotcha worth flagging to users**, quoted from `docs/providers.md`:

> Anthropic subscription auth is active for Claude Pro/Max accounts. Third-party harness usage draws from [extra usage] and is billed per token, not against Claude plan limits.

Current machine defaults (`~/.pi/agent/settings.json`):

```json
{"lastChangelogVersion":"0.74.0","defaultProvider":"openai-codex","defaultModel":"gpt-5.5",
 "defaultThinkingLevel":"xhigh","packages":["https://github.com/ricardofrantz/pi-effort"]}
```

Settings merge global `~/.pi/agent/settings.json` with project `<cwd>/.pi/settings.json`
(project wins).

---

## 7. Subagents

**No native concept.** Explicitly rejected:

> **No sub-agents.** There's many ways to do this. Spawn pi instances via tmux, or build your own with extensions, or install a package that does it your way.

However the package **ships a complete subagent extension example** at
`examples/extensions/subagent/` (34k `index.ts` + `agents.ts` + four agent definitions + three
workflow prompt templates). Its README describes:

> - **Isolated context**: Each subagent runs in a separate `pi` process
> - **Streaming output**: See tool calls and progress as they happen
> - **Parallel streaming**: All parallel tasks stream updates simultaneously
> - **Usage tracking**: Shows turns, tokens, cost, and context usage per agent
> - **Abort support**: Ctrl+C propagates to kill subagent processes

Sample agents: `scout.md` (fast recon), `planner.md`, `reviewer.md`, `worker.md`. Workflow presets
chain them (`implement.md` = scout → planner → worker).

**[inference]** For klein-kit this is a non-issue and arguably an advantage: orchestration is
klein-kit's own job (`@klein-kit/orchestrate`), and pi's model of "a subagent is just another pi
process" maps cleanly onto spawning more adapter instances. We should *not* try to surface a native
pi subagent API, because there isn't one.

---

## 8. Extensibility

Extensions are TypeScript files loaded via `jiti`, discovered from `~/.pi/agent/extensions/`,
`.pi/extensions/`, settings-declared packages, or explicit `-e <path>` (repeatable). `--no-extensions`
/ `-ne` disables discovery while still honouring explicit `-e`. This combination — `-ne -e ours` —
gives klein-kit a **hermetic, reproducible extension environment**, which I used in the live test above.

The `ExtensionAPI` surface (from `docs/extensions.md` ToC) includes `pi.on(event, handler)`,
`pi.registerTool`, `pi.registerCommand`, `pi.registerFlag`, `pi.registerShortcut`,
`pi.registerProvider` / `unregisterProvider`, `pi.sendMessage`, `pi.sendUserMessage`,
`pi.appendEntry`, `pi.setSessionName`, `pi.setLabel`, `pi.getActiveTools` / `setActiveTools`,
`pi.setModel`, `pi.get/setThinkingLevel`, `pi.exec`, `pi.events` (cross-extension bus).

Hookable events include `tool_call` (can block, can mutate args), `tool_result` (can rewrite
results, middleware-chained), `user_bash` (can intercept/replace the bash backend — used by the
`ssh.ts` and `sandbox/` examples), `input` (can transform user input),
`before_agent_start`, `before_provider_request`, `session_before_switch` / `_fork` / `_compact`,
and model/thinking-level events.

Custom tools via `defineTool({ name, label, description, parameters: Type.Object({...}), execute })`
using `typebox` schemas — passed as `customTools: [...]` in the SDK, or `pi.registerTool()` in an
extension. Extensions can also **override built-in tools** by registering the same name.

**CLI tool filtering** (no extension needed) is a cheap sandbox:

```
--no-tools, -nt              Disable all tools
--no-builtin-tools, -nbt     Disable built-ins, keep extension tools
--tools, -t <tools>          Comma-separated allowlist
```

e.g. `pi --tools read,grep,find,ls -p "Review the code in src/"` for a read-only run.

Other injection points: `--system-prompt`, `--append-system-prompt` (repeatable, text or file),
`--skill`, `--prompt-template`, `--no-context-files` (disable AGENTS.md/CLAUDE.md discovery).
Pi reads **both** `AGENTS.md` and `CLAUDE.md`.

`get_commands` over RPC enumerates available `/commands` with their source
(`extension` | `prompt` | `skill`).

---

## 9. Honest assessment and recommendation

### How complete can a klein-kit adapter be?

**The most complete of any provider surveyed, with one asterisk.** Feature-by-feature:

| Capability | Pi support | Adapter completeness |
|---|---|---|
| Streaming assistant text | `text_delta` | Full |
| Streaming reasoning | `thinking_delta` | Full — first-class |
| Tool calls + args + results | `tool_execution_*` + `toolCallId` correlation | Full, incl. *streaming partial results* |
| Token usage | Per-message `usage`, incl. cache read/write | Full |
| **Cost in dollars** | Computed per message and per session | Full — better than most |
| Context-window pressure | `contextUsage` | Full |
| Errors | 3 channels, all structured | Full |
| Abort | `abort`, `abort_bash`, `abort_retry` | Full |
| Mid-run steering | `steer` / `follow_up` with queue modes | Full — rare capability |
| Session resume | `--continue`, `--session`, `switch_session` | Full |
| Session branching/forking | Tree model, `fork`/`clone`/`get_fork_messages` | Full — exceeds other providers |
| Model + reasoning control at runtime | `set_model`, `set_thinking_level` (+ cycle) | Full |
| Custom tools | `defineTool` / `registerTool` | Full (requires extension injection) |
| **Approvals** | None built in; buildable via `tool_call` + dialog bridge | **Full, but we author the policy** ← asterisk |
| Subagents | None native | N/A — klein-kit orchestrates instead |
| MCP | None native | Not available without writing an extension |

The asterisk: approvals are the one place where klein-kit must *ship code into* pi (a bundled
permission-gate extension) rather than merely observe a protocol. I verified this works. It is more
labour than the other adapters but yields *more* control, not less.

MCP is the one genuine capability gap versus other providers, and it is ideological — pi will not
add it.

### Spawn-CLI vs import-library

**Recommendation: spawn the CLI in `--mode rpc`.** Reasons, in order of weight:

1. **The SDK API is churning; the RPC protocol is not.** Between the installed 0.74.0 and current
   0.83.0 the SDK took at least two breaking changes — 0.80.8 replaced
   `CreateAgentSessionOptions.authStorage` / `modelRegistry` with an async `modelRuntime` option and
   made `ModelRegistry.refresh()` return a promise; 0.80.0 moved pi-ai's global API to a
   `@earendil-works/pi-ai/compat` entrypoint slated for removal. Over the same range the RPC changes
   were purely **additive** (`get_entries`, `get_tree`, `get_available_thinking_levels`,
   `agent_settled`, `bash_execution_update`). A wire protocol that only gains commands is a far
   better contract to build on than a TypeScript API mid-refactor. Every SDK snippet quoted in §2c
   is already stale against 0.83.0.
2. **Auth reuse is free.** Spawning the user's own `pi` binary picks up `~/.pi/agent/auth.json`,
   settings, skills, and extensions with zero credential handling on our side. Importing the library
   means constructing an `AuthStorage`/`ModelRuntime` ourselves and tracking that API as it moves.
3. **Version independence.** Users have whatever pi they have (0.74.0 here, 0.83.0 upstream).
   A subprocess tolerates that spread; a library import pins us to one dependency version that must
   match the user's global install or duplicate it.
4. **Process isolation and abort.** Killing a subprocess is a reliable hard stop; an in-process
   agent loop is not.
5. **Consistency.** klein-kit's other adapters spawn CLIs. One integration shape is easier to
   maintain and reason about.

Concrete plan: model the adapter on the shipped `RpcClient` (`dist/modes/rpc/rpc-client.d.ts`) —
copy its method surface, don't import it — and launch with
`pi --mode rpc [--session-dir …] [-ne -e <klein-kit-gate.ts>]`.

Use `--mode json` only for genuinely fire-and-forget one-shots; it cannot steer, cannot approve, and
lies about exit codes.

Reserve the in-process SDK for a possible future `pi-embedded` variant. It is genuinely good — but
it is the moving target.

---

## 10. Gotchas

1. **`--mode json` always exits 0.** The `exitCode = 1` path in `dist/modes/print-mode.js` is
   guarded by `if (mode === "text")`. A failed run in json mode is indistinguishable by exit status.
   Parse `stopReason` from the stream.
2. **Never use Node `readline` on the RPC stream.** It splits on `U+2028`/`U+2029`, which are legal
   inside JSON strings, so it will corrupt records. Split on `\n` only; strip trailing `\r`.
3. **Unsolicited `extension_ui_request` frames arrive before anything you asked for.** My first live
   RPC invocation emitted a `setStatus` from an installed third-party extension (`pi-effort`) as the
   very first stdout line, ahead of any command response. Clients must ignore unknown
   fire-and-forget UI methods rather than treat line 1 as a response. Use `-ne` for determinism.
4. **`prompt` responds on *acceptance*, not completion.** `success: true` fires immediately. There is
   no second response when the run finishes — you must watch for `agent_end` (or `agent_settled` on
   ≥ 0.80.4). Do not await the command response as if it were the result.
5. **Installed version lags npm.** 0.74.0 local vs 0.83.0 published. Several documented-here
   behaviours are 0.74.0-specific and several newer commands are unavailable. Probe capability with
   `pi --version` and degrade gracefully; do not assume `get_entries` / `get_tree` /
   `get_available_thinking_levels` / `agent_settled` exist.
6. **Docs drift from the wire in ≥ 1 place.** `docs/rpc.md` documents `get_commands` entries as flat
   `{name, description, source, location, path}`. The actual 0.74.0 response nests provenance in a
   `sourceInfo` object: `{"name":"effort","description":"…","source":"extension","sourceInfo":{"path":"…","source":"https://github.com/…","scope":"user","origin":"package","baseDir":"…"}}`.
   Trust the wire, not the prose. **[inference]** other response shapes may drift similarly; validate
   defensively.
7. **The `./hooks` export subpath is broken in this build.** `package.json` declares
   `"./hooks": {"import": "./dist/core/hooks/index.js"}` but `dist/core/hooks/` does not exist in the
   installed package. Importing `@earendil-works/pi-coding-agent/hooks` will fail. (The root `.`
   export is fine, and `RpcClient` *is* exported from it.)
8. **The default provider in `--help` is `google`, but real behaviour follows settings.** This
   machine resolves to `openai-codex` / `gpt-5.5` / `xhigh` from `settings.json`. Always pass
   `--provider`/`--model` explicitly if the adapter needs determinism.
9. **Bash-command output reaches the LLM late.** The RPC `bash` command creates a
   `BashExecutionMessage` that emits **no event** and is only folded into context on the *next*
   `prompt`. Don't expect a tool-execution event for it.
10. **Claude Pro/Max via pi bills as API extra usage**, not against plan limits (quoted in §6).
    Worth surfacing to klein-kit users who assume subscription auth means subscription pricing.
11. **`sessionFile` is absent from `get_state` under `--no-session`** (confirmed live — the field
    was simply missing, not null). Treat all `get_state` fields as optional.
12. **Tool-call preflight is sequential but execution is parallel.** Per `docs/extensions.md`,
    sibling tool calls are preflighted through `tool_call` one at a time, then run concurrently, and
    "`tool_call` is not guaranteed to see sibling tool results from that same assistant message".
    `tool_result` and `tool_execution_end` may interleave out of source order. An approval UI must
    handle several concurrent pending approvals.
13. **Session-replacement invalidates subscriptions.** After `newSession()`/`switchSession()`/
    `fork()`, `runtime.session` is a *new object*; SDK consumers must re-subscribe and re-bind
    extensions. Over RPC this is handled internally, which is another argument for RPC.
14. **Startup does network I/O by default** (update checks, package update checks, telemetry). Set
    `PI_OFFLINE=1` (or `--offline`) and/or `PI_SKIP_VERSION_CHECK` for hermetic/CI runs.
15. **`--fork`/`--session` accept partial UUIDs**, which is convenient interactively but ambiguous
    programmatically. Always pass full paths from the adapter.

---

## Sources

- Local binary and package: `/Users/choki/.bun/bin/pi`,
  `/Users/choki/.bun/install/global/node_modules/@earendil-works/pi-coding-agent/`
  (`package.json`, `README.md`, `CHANGELOG.md`, `dist/index.d.ts`,
  `dist/modes/rpc/rpc-client.d.ts`, `dist/modes/print-mode.js`, `dist/main.js`)
- Bundled docs: `docs/rpc.md`, `docs/json.md`, `docs/sdk.md`, `docs/sessions.md`,
  `docs/session-format.md`, `docs/providers.md`, `docs/extensions.md`, `docs/usage.md`
- Bundled examples: `examples/extensions/permission-gate.ts`, `examples/extensions/subagent/`,
  `examples/sdk/`
- Live CLI runs: `pi --version`, `pi --help`, `pi --mode rpc --no-session` (get_state,
  get_session_stats, get_commands), and a verified extension-UI approval round-trip
- Local config: `~/.pi/agent/{auth.json (structure only), settings.json, sessions/}`
- https://registry.npmjs.org/@earendil-works/pi-coding-agent/latest (version 0.83.0)
- https://github.com/earendil-works/pi
- https://raw.githubusercontent.com/earendil-works/pi/main/packages/coding-agent/CHANGELOG.md
- https://mariozechner.at/posts/2025-11-30-pi-coding-agent/ (design rationale, cited in README)
