# Cursor headless agent — research for the klein-kit adapter

**Researched:** 2026-07-31. **Method:** web-only. `cursor-agent` / `agent` is **not installed on this machine**, so nothing below was executed locally. Every claim is tagged:

- **[DOC]** — stated in official Cursor documentation or changelog (URL cited).
- **[COMMUNITY]** — from forum threads, third-party adapters, or blog posts. Directionally reliable, not guaranteed current.
- **[INFERENCE]** — my reasoning from the above. Not verified.
- **[UNDOCUMENTED]** — I looked and could not find it. Must be confirmed by running the binary.

> **Docs URL note:** `docs.cursor.com/*` now 308-redirects to `cursor.com/docs/*`. Use the `cursor.com/docs` form; several older deep links (`/cli/reference/models`, `/cli/sandbox`) 404 outright, so the docs site itself is being reorganized. **[DOC]**

---

## 0. Headline: there are now three integration surfaces, not one

This is the single most important finding, and it changes the shape of the adapter.

| Surface | What it is | Reuses machine's Cursor login? | Protocol richness |
|---|---|---|---|
| `agent -p --output-format stream-json` | NDJSON one-way event stream | **Yes** | Medium — no approval callback |
| `agent acp` | JSON-RPC 2.0 over stdio, bidirectional | **Yes** | **Highest** — real permission round-trip |
| `@cursor/sdk` (npm) | Official TypeScript SDK | **No — needs a separate API key** | High, but wrong auth model |

Because klein-kit's stated premise is *"drives locally installed coding agents … reusing the machine's existing Cursor auth"*, **the official SDK is disqualified on auth grounds** despite being the obvious-looking choice. Details in §7 and §8.

---

## 1. Installation and spawn

### Install

```bash
# macOS / Linux / WSL
curl https://cursor.com/install -fsS | bash

# Windows PowerShell
irm 'https://cursor.com/install?win32=true' | iex
```

**[DOC]** — https://cursor.com/docs/cli/overview

### Binary name — this is a live breaking change

As of the **2026-01-08** CLI release: *"the new `agent` command is now the primary CLI entrypoint"* and *"`cursor-agent` remains as a backward-compatible alias."* **[DOC]** — https://cursor.com/changelog/cli-jan-08-2026

The rename already broke downstream packaging: Homebrew's `cursor-cli` cask broke when the symlink target changed between the two names. **[COMMUNITY]** — https://github.com/Homebrew/homebrew-cask/issues/246845

**Adapter requirement:** probe a candidate list — `$CURSOR_AGENT_BIN` → `$CURSOR_AGENT_EXECUTABLE` → `agent` → `cursor-agent` → `~/.local/bin/{agent,cursor-agent}` — and record which one resolved. Both env var names are used in the wild: `CURSOR_AGENT_EXECUTABLE` by the `cursor-acp` adapter **[COMMUNITY]** (https://github.com/roshan-c/cursor-acp), `CURSOR_AGENT_BIN` by the GSD ADR **[COMMUNITY]** (https://github.com/gsd-build/gsd-2/issues/6393). Neither is official; supporting both costs nothing.

### Invocation forms

```bash
agent                          # interactive TUI
agent "your prompt here"       # interactive, seeded with a first instruction
agent -p "prompt"              # non-interactive print mode  ← headless entry point
agent ls                       # list previous conversations
agent resume                   # reopen latest chat
agent --continue               # continue previous session
agent acp                      # JSON-RPC server on stdio
```

**[DOC]** — https://cursor.com/docs/cli/overview, https://cursor.com/docs/cli/reference/parameters

Print mode is also **inferred automatically** when stdout is not a TTY or stdin is piped. **[DOC]** — https://cursor.com/docs/cli/reference/output-format

> **[INFERENCE]** A spawned child process from Node will always have a non-TTY stdout, so print mode may engage even without `-p`. Pass `-p` explicitly anyway — relying on inference means a future change to the detection heuristic silently drops you into TUI mode, which would hang the wrapper.

### Working directory

Two mechanisms, and they are not equivalent:

- `--workspace <path>` — *"Workspace directory to use."* **[DOC]**
- Process `cwd` — *"The CLI defaults to the current working directory."* **[DOC]** — https://cursor.com/docs/cli/using

**[INFERENCE]** Set both: spawn with `cwd` set *and* pass `--workspace`. The `system/init` event echoes back a `cwd` field (§2), so the adapter can assert that the agent landed where it was told and fail loudly if not.

There is also first-class git worktree support, which is unusual among CLI agents and worth exposing:

```
-w, --worktree [name]        # runs in ~/.cursor/worktrees/<reponame>/<name>
--worktree-base <branch>     # defaults to current HEAD
--skip-worktree-setup        # skip .cursor/worktrees.json setup scripts
```

**[DOC]** — https://cursor.com/docs/cli/reference/parameters

---

## 2. Machine-readable output

`--output-format` accepts `text` | `json` | `stream-json`, default `text`, and applies with `--print`. **[DOC]** — https://cursor.com/docs/cli/reference/output-format

### `json` — single object, success only

```json
{
  "type": "result",
  "subtype": "success",
  "is_error": false,
  "duration_ms": 1234,
  "duration_api_ms": 1234,
  "result": "<full assistant text>",
  "session_id": "<uuid>",
  "request_id": "<optional request id>"
}
```

**Trap:** *"On failure, the process exits with a non-zero code and stderr receives an error message — no valid JSON is generated."* **[DOC]** So `--output-format json` is not safe to `JSON.parse` unconditionally. Check exit code first; capture stderr always. `duration_api_ms` is *"currently equal to `duration_ms`"* **[DOC]** — treat it as meaningless.

### `stream-json` — NDJSON, one object per line, `\n`-terminated

**system/init:**
```json
{
  "type": "system",
  "subtype": "init",
  "apiKeySource": "env|flag|login",
  "cwd": "/absolute/path",
  "session_id": "<uuid>",
  "model": "<model display name>",
  "permissionMode": "default"
}
```

`apiKeySource` is directly useful: it tells the wrapper whether the run is authenticated by env var, flag, or stored login — i.e. whether the "reuse machine auth" path actually engaged.

**user:**
```json
{
  "type": "user",
  "message": { "role": "user", "content": [{ "type": "text", "text": "<prompt>" }] },
  "session_id": "<uuid>"
}
```

**assistant** — *"Emitted once per complete assistant message (between tool calls). Each event contains the full text of that message segment."*
```json
{
  "type": "assistant",
  "message": { "role": "assistant", "content": [{ "type": "text", "text": "<complete message text>" }] },
  "session_id": "<uuid>"
}
```

**tool_call started / completed** — the tool identity is the *key name* inside `tool_call`, not a `name` field:
```json
{
  "type": "tool_call",
  "subtype": "started",
  "call_id": "<string id>",
  "tool_call": { "readToolCall": { "args": { "path": "file.txt" } } },
  "session_id": "<uuid>"
}
```
```json
{
  "type": "tool_call",
  "subtype": "completed",
  "call_id": "<string id>",
  "tool_call": {
    "readToolCall": {
      "args": { "path": "file.txt" },
      "result": { "success": { "content": "file contents...", "isEmpty": false, "exceededLimit": false, "totalLines": 54, "totalChars": 1254 } }
    }
  },
  "session_id": "<uuid>"
}
```

**File writes** appear as `writeToolCall`, with a result carrying the resolved absolute path:
```json
{
  "type": "tool_call",
  "subtype": "completed",
  "call_id": "<string id>",
  "tool_call": {
    "writeToolCall": {
      "args": { "path": "file.txt", "fileText": "content...", "toolCallId": "id" },
      "result": { "success": { "path": "/absolute/path", "linesCreated": 19, "fileSize": 942 } }
    }
  },
  "session_id": "<uuid>"
}
```

**result** (terminal): same shape as the `json` format object above.

All of the above **[DOC]** — https://cursor.com/docs/cli/reference/output-format

#### Tool taxonomy — only two variants are officially documented

The docs show **only** `readToolCall` and `writeToolCall`. The rest of the taxonomy is community-observed:

- `shellToolCall`, `bashToolCall` — *both* exist per the cursor-acp adapter, which maps them to "output + exit code" **[COMMUNITY]** (https://github.com/roshan-c/cursor-acp)
- `grepToolCall`, `globToolCall` — carry summaries and file `locations` **[COMMUNITY]** (same source)
- `editToolCall`, `deleteToolCall`, `lsToolCall`, `todoToolCall` — observed via a jq pretty-printer that special-cases `[SHELL] [READ] [EDIT] [GREP] [LS] [GLOB] [TODO] [WRITE] [DELETE]` **[COMMUNITY]** (https://tarq.net/posts/cursor-agent-stream-format/)

**[UNDOCUMENTED]** The exact `args` and `result` schema for every variant except read/write. The `result` union also has a failure arm — the success arm is `{"success": {...}}`, implying `{"error": ...}` or similar, but **the error shape is not documented anywhere I could find.**

**Adapter requirement:** parse `tool_call` by taking `Object.keys(tool_call)[0]` as the variant name and treating the payload as `{args?, result?}` with everything below `args`/`result` kept as opaque JSON. Do not enumerate variants in a closed union — a new tool ships and your parser throws. Map known variants to klein-kit's normalized tool events; pass unknown ones through as a generic `tool_call` with the raw variant name preserved.

### Shell commands and file edits — how they surface

There is no dedicated "file changed" or "command executed" event. Both are *only* visible as tool calls: shell via `shellToolCall`/`bashToolCall`, edits via `writeToolCall`/`editToolCall`. **[DOC]** for write, **[COMMUNITY]** for the rest. If klein-kit wants a normalized "files touched" view it must be reconstructed from tool-call results — `writeToolCall.result.success.path` gives an absolute path, which is the reliable anchor.

### `--stream-partial-output` — the duplication trap

`--stream-partial-output` streams character-level deltas; **only valid with `stream-json`**. **[DOC]**

The docs describe *one* assistant event form. In practice there are **four**, and naive concatenation duplicates text. A user reported this and a Cursor staff member ("Colin") answered:

- **Form 1** — `timestamp_ms`, no `model_call_id` → a genuine **delta**.
- **Form 2** — `timestamp_ms` **and** `model_call_id` → a **buffered copy** flushed before a tool call.
- **Form 3** — `timestamp_ms`, small fragment → delta.
- **Form 4** — **no** `timestamp_ms`, carries the **full cumulative text** → final flush at end of turn.

Staff-recommended rule: **only treat assistant events that have `timestamp_ms` AND lack `model_call_id` as deltas**; skip forms 2 and 4; or ignore streaming entirely and take the final `result` event as authoritative.

**[COMMUNITY, with official staff reply]** — https://forum.cursor.com/t/stream-partial-output-assistant-events-have-multiple-undocumented-forms-how-should-consumers-parse-them/156289

The main docs do now hint at this (`timestamp_ms`: *"Present on streaming deltas and pre-tool-call flushes. Absent on the final flush at the end of a turn"*; `model_call_id`: *"Present only on the buffered flush emitted before a tool call"*) **[DOC]** — but the docs never say out loud that following the simple documented shape double-counts text. This is the #1 correctness bug an adapter will hit.

### Token / usage info

**Not present in CLI stream-json.** The documented event set has no usage or token fields anywhere. **[DOC]** — https://cursor.com/docs/cli/reference/output-format

The **SDK** does emit a `"usage"` event type and `result.usage` with `totalTokens` / `inputTokens` / `outputTokens`. **[DOC]** — https://cursor.com/docs/sdk/typescript

**[INFERENCE]** klein-kit's normalized usage field must be **nullable for the Cursor CLI adapter**. Do not design a core type that assumes every provider reports tokens. The GSD ADR reached the same conclusion, choosing to show usage only as "billed against your plan" without dollar estimates. **[COMMUNITY]**

### Other stream notes

- *"Thinking events are suppressed in print mode."* **[DOC]** — so no reasoning trace via `-p`, unlike the SDK which has a `"thinking"` event type.
- *"Field additions may occur over time in backward-compatible ways"* **[DOC]** — an explicit, documented invitation to parse leniently.
- `call_id` correlates `started` ↔ `completed`. **[DOC]**

---

## 3. Permissions and approval

### Print mode has no approval protocol

This is a hard architectural limit. In `-p` mode the CLI **does not** ask; it either runs the tool or it doesn't, per static config.

- Without `--force`, *"changes are merely suggested"* **[DOC]** — https://cursor.com/docs/cli/headless
- `-f, --force` — *"Force allow commands unless explicitly denied"*; `--yolo` is an alias. **[DOC]** — https://cursor.com/docs/cli/reference/parameters

So the canonical headless invocation is `agent -p --force "…"`. **[DOC]**

**There is no interactive approval callback in stream-json.** The stream is one-way: the CLI writes NDJSON to stdout and never blocks on a wrapper's reply. A wrapper that wants per-tool approval cannot get it from print mode. **[INFERENCE, from the documented event set containing no request/response pair]**

### Static allow/deny lists

Config lives in two files:
- Global: `~/.cursor/cli-config.json`
- Project: `<project>/.cursor/cli.json`

```json
{
  "permissions": {
    "allow": ["Shell(git)", "Read(src/**/*.ts)"],
    "deny": ["Shell(rm)", "Read(.env*)"]
  }
}
```

Five rule types: `Shell(commandBase)`, `Read(pathOrGlob)`, `Write(pathOrGlob)`, `WebFetch(domainOrPattern)`, `Mcp(server:tool)`. Glob wildcards `**`, `*`, `?`. Optional `command:args` form (e.g. `curl:*`). **Deny beats allow.** Relative paths scope to workspace; absolute paths reach outside. **[DOC]** — https://cursor.com/docs/cli/reference/permissions

**[INFERENCE]** `--force` + a project `.cursor/cli.json` deny list is the only static safety mechanism available to a print-mode wrapper. Since deny wins over allow and over `--force` (`"unless explicitly denied"`), klein-kit can synthesize a temporary project config to enforce a caller-supplied deny policy. **Caveat: writing into the user's repo at `<project>/.cursor/cli.json` is intrusive** — it may collide with a committed file. Prefer a dedicated `--workspace` or a worktree if klein-kit needs to inject policy.

### Hooks — the real programmable gate for print mode

`.cursor/hooks.json`, introduced in Cursor 1.7:

```json
{ "version": 1, "hooks": { "beforeShellExecution": [...], "afterFileEdit": [...], "stop": [...] } }
```

Events include `beforeShellExecution`, `beforeMCPExecution`, `beforeReadFile`, `afterFileEdit`, `stop`. Each hook is a separate process receiving structured JSON on stdin; `beforeShellExecution` responds with `permission: "allow" | "deny" | "ask"`, e.g. `{"continue": false, "permission": "deny", "userMessage": "..."}`. **[COMMUNITY]** — https://blog.gitbutler.com/cursor-hooks-deep-dive, https://www.infoq.com/news/2025/10/cursor-hooks

Hook latency was cut 10x via parallel execution in the 2026-01-08 release, and `afterFileEdit` now captures previous file content for diffs. **[DOC]** — https://cursor.com/changelog/cli-jan-08-2026

> **Known bug, treat as a security caveat:** if a `beforeShellExecution` hook returns **malformed JSON** (e.g. unescaped characters in `userMessage`), Cursor **silently allows** the command rather than failing closed. A `permission: "deny"` is bypassed. **[COMMUNITY]** — https://forum.cursor.com/t/beforeshellexecution-hook-malformed-json-response-silently-allows-command-instead-of-blocking/152669
>
> If klein-kit implements approval via a hook shim, that shim **must** serialize with `JSON.stringify` and emit nothing else on stdout. Never hand-build the JSON.

**[INFERENCE]** A hook script that opens a socket back to the klein-kit parent process is the *only* way to get true interactive approval out of print mode. It works, but it's a shim installed on disk — meaningfully more invasive than ACP.

### ACP — the actual approval protocol

`agent acp` speaks **JSON-RPC 2.0 over stdio, newline-delimited, one message per line**. When a tool needs approval the agent sends `session/request_permission`, and the client **must** reply with `allow-once`, `allow-always`, or `reject-once`. *"Failure to respond can block execution."* **[DOC]** — https://cursor.com/docs/cli/acp

That is exactly the bidirectional approval hook the brief asks about. Session modes mirror the CLI (`agent` / `plan` / `ask`). Cursor-specific extension methods:

- Blocking (agent waits): `cursor/ask_question` (multiple choice), `cursor/create_plan` (plan approval)
- Notifications (fire-and-forget): `cursor/update_todos`, `cursor/task` (subagent task completion), `cursor/generate_image`

**[DOC]** — https://cursor.com/docs/cli/acp

Note `acp` is listed in the parameters reference as *"Start ACP server mode (advanced, hidden command)"* **[DOC]** — it's a documented-but-hidden command, so it's semi-supported. Real editors depend on it (JetBrains, Neovim via avante.nvim, Zed) **[DOC]**, which is meaningful pressure against silent breakage.

### Sandbox

Separate axis from permissions. `--sandbox <enabled|disabled>`, plus an `agent sandbox` subcommand tree: `enable`, `disable` (*"disable sandbox mode and use allowlist mode"*), `reset`, and `run <cmd>` with `--allow-paths`, `--readonly-paths`, `--blocked-patterns`, `--network` (default `false`), `--sb-debug`. **[DOC]** — https://cursor.com/docs/cli/reference/parameters

**[UNDOCUMENTED]** The dedicated sandbox docs page 404s (`/cli/sandbox`, `/cli/reference/sandbox`). Default state and the precise `--sandbox` × `--force` × deny-list interaction are **not documented** and must be determined empirically.

Also relevant: `--trust` (*"Trust the workspace without prompting (headless mode only)"*) and `--approve-mcps` (*"Automatically approve all MCP servers"*). **[DOC]** Both are needed for a genuinely unattended run — a first-run workspace-trust prompt will otherwise hang a headless spawn. **[INFERENCE]**

Sudo password prompts are *"masked"* and bypass the model entirely. **[DOC]** — https://cursor.com/docs/cli/overview

---

## 4. Sessions

- `--resume [chatId]` — resume a specific chat. **[DOC]**
- `--continue` — *"alias for `--resume=-1`"*, i.e. the previous session. The `-1` sentinel is documented and worth knowing. **[DOC]**
- `agent ls` — list previous conversations. Confusingly, the parameters reference describes `ls` as *"Resume a chat session"* — a docs copy-paste error; the usage guide says it *"displays previous conversations for selection."* **[DOC]** (both) — https://cursor.com/docs/cli/reference/parameters, https://cursor.com/docs/cli/using
- `agent resume` — reopen the latest chat. **[DOC]**
- `agent create-chat` — *"Create a new empty chat and return its ID."* **[DOC]**

**`create-chat` is the important one for a wrapper.** It lets klein-kit mint a session ID *before* the first prompt, so session identity is owned by the caller rather than scraped from a `system/init` event after the fact. Prefer it. **[INFERENCE]**

Otherwise the session id arrives in `system/init.session_id` and on every subsequent event. **[DOC]**

### Persistence location

**[COMMUNITY]** CLI chats live under `~/.cursor/chats`, including `store.db` SQLite files, and resume via `--resume`. Critically: **IDE chats and CLI chats use separate stores and do not sync** — IDE transcripts live in the editor index, CLI chats in `~/.cursor/chats`. There is an open feature request about exactly this. — https://forum.cursor.com/t/local-ide-agent-chats-and-the-agent-cli-still-use-separate-session-stores/165486

**[UNDOCUMENTED]** Official docs do not state the session storage path or schema. Do not read `~/.cursor/chats/**` directly — treat it as private. Use `ls` / `--resume` / `create-chat`.

**[COMMUNITY]** Reported failure mode: a `sessionId` can be cleared from session metadata on crash-archive, **blocking future resume even though the chat data is still on disk**. — https://github.com/tiann/hapi/issues/820. **[INFERENCE]** klein-kit should persist session IDs in its own store rather than relying on Cursor's ability to enumerate them, and should treat `--resume` failure as recoverable (start fresh + report) rather than fatal.

---

## 5. Models and controls

- `--model <model>` — *"Model to use."* **[DOC]**
- `--list-models` flag, `agent models` command, `/models` slash command — all added 2026-01-08. **[DOC]** — https://cursor.com/changelog/cli-jan-08-2026
- Modes: `--mode <plan|ask>` (agent is default), `--plan` shorthand for `--mode=plan`. **[DOC]**

**[UNDOCUMENTED]** There is **no published list of valid `--model` strings** — the docs page for CLI models 404s. The overview shows `--model "gpt-5"` as an example **[DOC]**; the SDK docs use `composer-2.5` and the router alias `auto-smart` **[DOC]**. The valid set is account-dependent — `agent models` is described as *"List available models for this account."* **[DOC]**

**Adapter requirement:** do **not** hardcode a model enum. Discover at runtime via `agent models` / `--list-models` and validate against that. **[INFERENCE]**

### Reasoning controls

**[UNDOCUMENTED] for the CLI** — no reasoning/effort/thinking flag appears in the parameters reference, and thinking events are suppressed in print mode anyway. **[DOC]**

The **SDK** exposes model params, e.g. the router:
```typescript
model: { id: "auto-smart", params: [{ id: "optimize_for", value: "balanced" }] }  // "cost" | "balanced" | "intelligence"
```
**[DOC]** — https://cursor.com/docs/sdk/typescript

**[COMMUNITY]** A third-party bridge reports mapping thinking controls to Cursor SDK params named `reasoning`, `effort`, `thinking`, and registering context-window variants like `@1m`, `@272k`, `@300k` — and notes that models listing `thinking=no` may still think internally and emit thinking deltas. — https://github.com/fitchmultz/pi-cursor-sdk

**[INFERENCE]** Reasoning control is an SDK-only capability today. klein-kit's Cursor CLI adapter should report `reasoningControl: false` rather than fake it.

---

## 6. Subagents

**Yes, first-class, and file-based.**

**[COMMUNITY, corroborated by an official docs URL]** Subagents are Markdown files in `.cursor/agents/` (project) or `~/.cursor/agents/` (user), with YAML frontmatter: `name`, `description`, `model`, `readonly`, `is_background`. The main agent delegates by emitting **`Task` tool calls** — multiple per message — and each subagent runs with a clean context, returning results for synthesis. Managed interactively via `/agents`. — https://cursor.com/docs/subagents.md (fetched via search index), https://medium.com/@codeandbird/cursor-subagents-complete-guide-5853e8d39176

The **SDK** defines them inline and confirms the same file convention:
```typescript
agents: {
  "code-reviewer": { description: "Expert code reviewer", prompt: "Review for bugs and security issues", model: "inherit" }
}
```
*"Subagents can also be committed to `.cursor/agents/*.md` with frontmatter containing `name`, `description`, and optional `model` fields."* **[DOC]** — https://cursor.com/docs/sdk/typescript

**Protocol visibility:** ACP has a dedicated `cursor/task` notification for *"subagent task completion."* **[DOC]** — https://cursor.com/docs/cli/acp

**[UNDOCUMENTED]** How subagent activity appears in **stream-json**. Presumably a `taskToolCall` variant, but I found no example. **[INFERENCE]** If klein-kit needs subagent visibility, ACP gives it explicitly and print mode probably doesn't — another point for ACP.

---

## 7. Auth

### CLI — reuses machine login ✅

- `agent login` — browser OAuth flow. `NO_OPEN_BROWSER=1` prints the URL instead of launching a browser (**useful for headless/SSH setup**).
- `agent status` / `agent whoami` — auth state; supports `--format json`.
- `agent about --format json` — version, system, and account info.
- `agent logout` — clears stored credentials.
- `--api-key <key>` or `CURSOR_API_KEY` env var for automation.

**[DOC]** — https://cursor.com/docs/cli/reference/authentication, https://cursor.com/docs/cli/reference/parameters

Docs say only that *"your credentials are securely stored locally"* — **[UNDOCUMENTED]** exact file and format. **[COMMUNITY]** consensus is under `~/.cursor/`. — https://docs.docker.com/ai/sandboxes/agents/cursor/

**[UNDOCUMENTED]** Whether the CLI shares credentials with the **Cursor desktop IDE** login, or requires its own `agent login`. Docs never address it. **[INFERENCE]** Given that the two keep *separate session stores* (§4), assume **separate auth too** and require an explicit `agent login`. Verify by running `agent status` on a machine where only the IDE is logged in.

**Adapter requirement:** never read, copy, or store Cursor credentials. Probe `agent status --format json` for a preflight check and surface *"run `agent login`"* if unauthenticated. This is exactly the stance the GSD ADR took: *"Never read/store Cursor OAuth tokens — only check `agent status` or `CURSOR_API_KEY`."* **[COMMUNITY]** — https://github.com/gsd-build/gsd-2/issues/6393

The `system/init.apiKeySource` field (`"env" | "flag" | "login"`) lets the adapter confirm at runtime which credential path was used. **[DOC]**

### SDK — does NOT reuse machine login ❌

`@cursor/sdk` requires an explicit `CURSOR_API_KEY` (user API key from the Cursor Dashboard, or a service-account key from Team settings). **[DOC]** — https://cursor.com/docs/sdk/typescript

A third-party integrator states this bluntly: the SDK *"does **not** reuse Cursor Agent CLI login, Cursor Desktop login, or Cursor subscription/OAuth state."* **[COMMUNITY]** — https://github.com/fitchmultz/pi-cursor-sdk

And billing differs: SDK usage is *"billed based on standard, token-based consumption pricing"* — Composer 2 Standard at $0.50/M input, $2.50/M output **[COMMUNITY]** (https://www.marktechpost.com/2026/04/29/...) — i.e. **metered spend against an API key, not the user's existing subscription seat.**

> **This is the decisive fact for klein-kit.** A user with Cursor installed and logged in can be driven by the CLI with zero additional setup. The SDK would require them to go generate an API key and accept separate token billing. For a tool whose premise is "drive the agents already on your machine," the SDK is the wrong door.

---

## 8. Stability assessment

### Does an official stable SDK exist?

**An official SDK exists; it is not stable, and it solves a different problem.**

- `@cursor/sdk`, TypeScript, announced **2026-04-29**, **public beta**. **[DOC]** — https://cursor.com/blog/typescript-sdk, https://cursor.com/docs/sdk/typescript
- Version **1.0.26** as of research date, last published ~2 days prior. **[COMMUNITY]** — npm listing via search; npmjs.com returned HTTP 403 to direct fetch, so version/download figures are second-hand and should be re-checked with `npm view @cursor/sdk`.
- Requires Node **22.13+** **[DOC]** — a real constraint if klein-kit targets Node 20.
- Genuinely capable: `Agent`/`Run`/`SDKMessage` abstractions, local + cloud + self-hosted runtimes, subagents, MCP, custom tools (local only), typed error hierarchy (`CursorSdkError` with `isRetryable`/`helpUrl`), pluggable stores (`JsonlLocalAgentStore`), `await using` disposal, and a `"usage"` event the CLI lacks. **[DOC]**

A near-daily publish cadence at `1.0.x` two months into public beta is not a frozen API surface. **[INFERENCE]**

### How fast is the CLI protocol churning?

Moderately fast, but with real backward-compatibility discipline:

| Date | Change | Breaking? |
|---|---|---|
| 2026-01-08 | Primary binary renamed `cursor-agent` → `agent`; `models` command added; hooks 10x faster; `Ctrl+D` double-press; `Shift+Enter` newline | Rename mitigated by alias, but **broke Homebrew packaging** **[COMMUNITY]** |
| 2026-01-16 | Plan/Ask modes (`--mode`, `--plan`); Cloud Agent handoff via `&` prefix | Additive |
| ~2026-04-29 | `@cursor/sdk` public beta | New surface |
| ongoing | Docs reorganized; `docs.cursor.com` → `cursor.com/docs`; several deep links now 404 | Docs churn |

**[DOC]** — https://cursor.com/changelog/cli-jan-08-2026, https://cursor.com/changelog/cli-jan-16-2026

Positive signals: `cursor-agent` kept as an alias; docs explicitly promise *"field additions may occur over time in backward-compatible ways"* **[DOC]**; ACP is depended on by JetBrains/Neovim/Zed integrations **[DOC]**, which raises the cost of breaking it.

Negative signals: **there is no dedicated, discoverable CLI changelog** — users have to ask on the forum where to find one **[COMMUNITY]** (https://forum.cursor.com/t/where-to-find-cursor-agent-cli-changelog/146853). Docs lag reality (the four-form assistant event went undocumented until a user filed a thread). Known deterministic bugs exist in `editToolCall` JSON parsing on certain model backends **[COMMUNITY]** (https://forum.cursor.com/t/deterministic-edittoolcall-json-parse-failure-on-cursor-agent-when-anthropic-tool-use-is-served-from-bedrock-vertex-path-succeeds-identically/164927).

### Recommendation

**Build the Cursor adapter on the CLI, not the SDK. Structure it so ACP can become the primary transport.**

1. **Primary transport: `agent -p --output-format stream-json --force`.** Simplest thing that satisfies "local + existing auth." Ship this first.
2. **Design the adapter's internals around a bidirectional transport from day one**, even though print mode is one-way. ACP (`agent acp`) is JSON-RPC 2.0 with `session/request_permission` — real approval, subagent notifications via `cursor/task`, `cursor/ask_question`, plan approval. If klein-kit's core exposes an approval callback for other providers, ACP is the only Cursor path that can honor it. Print mode's alternative (a hooks shim phoning home) is strictly worse.
3. **Do not add `@cursor/sdk` as a dependency.** Wrong auth model (§7), wrong billing, Node 22.13+, public beta with daily releases. Revisit only if Cursor adds credential reuse from `agent login`.
4. **Defensiveness level: high on parsing, low on process management.**
   - Every event: parse as `{type: string, ...unknown}`. Unknown `type` → emit a warning-level passthrough event, never throw. This is the GSD ADR's stance too **[COMMUNITY]**.
   - `tool_call`: dynamic key extraction, open union, opaque payloads (§2).
   - Assistant deltas: implement the staff-recommended filter (`timestamp_ms && !model_call_id`) and make it a **named, tested, documented function** — it is the highest-risk logic in the adapter. Better still, default `--stream-partial-output` **off** and take `result.result` as the authoritative final text; offer deltas as opt-in.
   - **Fixture-driven tests.** Capture real NDJSON transcripts and replay them in CI. This is the only defense against silent schema drift given there's no CLI changelog to watch.
   - Pin nothing, assert everything: check `agent --version` at startup, record it in klein-kit's session metadata so bug reports carry it.
5. **Capability flags matter here.** The Cursor CLI adapter should report `usage: null`, `reasoningControl: false`, `interactiveApproval: false` (print mode) / `true` (ACP). Do not let Cursor's gaps distort the core type system into something lowest-common-denominator — make them explicitly-absent capabilities.

---

## 9. Gotchas

**Parsing**

1. **The assistant-event duplication trap** (§2). The documented shape, naively followed with `--stream-partial-output`, double-counts text. Filter on `timestamp_ms && !model_call_id`. **[COMMUNITY + staff]**
2. **`--output-format json` produces no JSON on failure** — non-zero exit, message on stderr. Never `JSON.parse` without checking exit code. **[DOC]**
3. **`duration_api_ms` is a lie** — *"currently equal to `duration_ms`."* **[DOC]**
4. **Tool identity is a key, not a field.** `tool_call.readToolCall`, not `tool_call.name === "read"`. Only read/write are documented. **[DOC]/[COMMUNITY]**
5. **No token usage in the CLI at all.** **[DOC]**
6. **Thinking is suppressed in print mode.** **[DOC]**
7. `request_id` is optional and may be absent. **[DOC]**

**Process / environment**

8. **Binary name is in transition** — `agent` primary, `cursor-agent` alias. Probe both plus env overrides. Already broke Homebrew. **[DOC]/[COMMUNITY]**
9. **Print mode auto-engages on non-TTY stdout / piped stdin.** Convenient, but pass `-p` explicitly so behavior doesn't depend on a heuristic. **[DOC]**
10. **Workspace trust can block a headless run** — pass `--trust` (headless-only flag). Pair with `--approve-mcps` for genuinely unattended operation. **[DOC]**
11. **First-message latency from MCP startup** — a slow configured MCP server adds 10+ seconds to the first send. **[COMMUNITY]** (https://github.com/fitchmultz/pi-cursor-sdk). Set generous first-turn timeouts; don't treat initial silence as a hang.
12. **User-level config bleeds in.** The CLI picks up `~/.cursor/mcp.json`, `~/.cursor/agents/`, `~/.cursor/cli-config.json`, plus project `.cursor/rules`, `AGENTS.md`, and `CLAUDE.md`. **[DOC]** — https://cursor.com/docs/cli/using. **Reproducibility hazard**: the same prompt behaves differently on two machines. Consider surfacing which config sources were loaded.
13. **`CLAUDE.md` is read by Cursor.** **[DOC]** If klein-kit drives several agents in one repo, instructions intended for one provider leak into another.
14. **Sandbox defaults are undocumented** (page 404s). Determine empirically before relying on `--sandbox`. **[UNDOCUMENTED]**

**Permissions**

15. **Malformed hook JSON fails OPEN, not closed** — a `permission: "deny"` with bad JSON silently allows the command. Always `JSON.stringify`. **[COMMUNITY]**
16. **`--force`/`--yolo` allows everything not explicitly denied.** Deny lists are the only brake. **[DOC]**
17. **Writing `<project>/.cursor/cli.json` to inject policy mutates the user's repo** and may clash with a committed file. **[INFERENCE]**
18. **ACP clients must answer `session/request_permission`** or execution blocks. Any wrapper needs a default-decision timeout. **[DOC]**
19. **Team-level MCP servers from the dashboard are unavailable in ACP mode.** **[DOC]**

**Sessions**

20. **IDE and CLI chats are separate stores and do not sync.** **[COMMUNITY]**
21. **A crash-archive can clear `sessionId`, permanently blocking resume** even with data on disk. Persist session IDs independently. **[COMMUNITY]**
22. **`agent ls` is mis-described in the parameters reference** as "Resume a chat session" — docs bug, it lists. **[DOC]**
23. **`--continue` is literally `--resume=-1`.** **[DOC]**

**Models / auth**

24. **No published `--model` value list**; the models page 404s and the set is account-dependent. Discover via `agent models`. **[UNDOCUMENTED]**
25. **The SDK will not accept your `agent login` session.** Separate API key, separate token billing. **[DOC]/[COMMUNITY]**
26. **`NO_OPEN_BROWSER=1`** is the escape hatch for `agent login` over SSH. **[DOC]**

**Misc**

27. **A leading `&` in a prompt hands the task to a Cloud Agent.** **[DOC]** — https://cursor.com/docs/cli/overview. A user prompt beginning with `&` would silently ship the job to Cursor's cloud. **[INFERENCE]** Escape or reject leading `&` in wrapper-submitted prompts.
28. **Sudo prompts are masked and bypass the model** — they won't appear in the stream, and an interactive sudo prompt in a spawned process will hang. **[DOC]**
29. **`docs.cursor.com` 308-redirects to `cursor.com/docs`**; some deep links are dead. Docs are being reorganized. **[DOC]**

---

## Sources

Official:
- https://cursor.com/docs/cli/overview
- https://cursor.com/docs/cli/using
- https://cursor.com/docs/cli/headless
- https://cursor.com/docs/cli/acp
- https://cursor.com/docs/cli/reference/parameters
- https://cursor.com/docs/cli/reference/output-format
- https://cursor.com/docs/cli/reference/permissions
- https://cursor.com/docs/cli/reference/authentication
- https://cursor.com/docs/subagents.md
- https://cursor.com/docs/sdk/typescript
- https://cursor.com/blog/typescript-sdk
- https://cursor.com/changelog/cli-jan-08-2026
- https://cursor.com/changelog/cli-jan-16-2026

Community:
- https://forum.cursor.com/t/stream-partial-output-assistant-events-have-multiple-undocumented-forms-how-should-consumers-parse-them/156289 (staff reply — delta filtering)
- https://forum.cursor.com/t/beforeshellexecution-hook-malformed-json-response-silently-allows-command-instead-of-blocking/152669
- https://forum.cursor.com/t/local-ide-agent-chats-and-the-agent-cli-still-use-separate-session-stores/165486
- https://forum.cursor.com/t/where-to-find-cursor-agent-cli-changelog/146853
- https://forum.cursor.com/t/deterministic-edittoolcall-json-parse-failure-on-cursor-agent-when-anthropic-tool-use-is-served-from-bedrock-vertex-path-succeeds-identically/164927
- https://github.com/gsd-build/gsd-2/issues/6393 (ADR: CLI vs SDK integration)
- https://github.com/roshan-c/cursor-acp (tool_call variant names)
- https://github.com/fitchmultz/pi-cursor-sdk (SDK auth non-reuse, latency, thinking params)
- https://github.com/Homebrew/homebrew-cask/issues/246845 (rename breakage)
- https://github.com/tiann/hapi/issues/820 (sessionId loss)
- https://tarq.net/posts/cursor-agent-stream-format/ (observed tool tags)
- https://blog.gitbutler.com/cursor-hooks-deep-dive, https://www.infoq.com/news/2025/10/cursor-hooks/ (hooks)
- https://docs.docker.com/ai/sandboxes/agents/cursor/ (~/.cursor config dir)

## Open items requiring a machine with `agent` installed

1. `agent --version`, and whether `cursor-agent` still resolves.
2. Full `tool_call` variant list and each variant's `args`/`result` schema — **especially the failure arm of the `result` union**, which is entirely undocumented.
3. Whether the CLI accepts the desktop IDE's login or needs its own (`agent status` on an IDE-only-logged-in machine).
4. Exact credential file path/format under `~/.cursor/`.
5. `--sandbox` default state and its interaction with `--force` and deny lists.
6. `agent models --json` output shape and the real model ID list.
7. How subagent `Task` calls surface in `stream-json`.
8. A full ACP handshake transcript — `initialize` capabilities, `session/new` params, `session/update` variants.
