# Claude Agent SDK (TypeScript) — adapter implementation contract

Research target: wrapping `@anthropic-ai/claude-agent-sdk` as one of five local coding-agent
backends, exposing **all** features with full protocol fidelity (no flattening to text), using
the user's **existing local Claude Code subscription login** and never an API key.

## Provenance and method

| Item | Value |
| --- | --- |
| Package | `@anthropic-ai/claude-agent-sdk` |
| Version researched | **0.3.220** (`latest` and `next` dist-tags, published 2026‑07‑25) |
| Bundled Claude Code | **2.1.220** (`package.json` → `claudeCodeVersion`; `manifest.json` → `version`) |
| Bundled CLI build | commit `4073f59596e272f39393db4f96abc5f4b10eff21`, `buildDate` 2026‑07‑24T22:28:51Z |
| Local system CLI | `claude` 2.1.220 (same build as the SDK's bundled binary on this machine) |
| Repo | https://github.com/anthropics/claude-agent-sdk-typescript |
| Docs | https://code.claude.com/docs/en/agent-sdk/ (`platform.claude.com/docs/en/agent-sdk/*` 307‑redirects here) |

**Evidence classes used throughout this document.** Every claim is tagged so you can judge how
much to trust it:

- **[types]** — read directly from the shipped `sdk.d.ts` (307 KB) / `sdk-tools.d.ts` (149 KB).
  This is the strongest evidence: it is the actual compiled contract.
- **[runtime]** — read from the shipped `sdk.mjs` bundle (the real spawn/arg-building code).
- **[observed]** — I ran live queries against this machine's subscription login and captured
  the actual message stream. Reproductions are in
  `/private/tmp/claude-501/.../scratchpad/sdkprobe/` (`smoke.mjs`, `probe2.mjs`–`probe5.mjs`).
- **[docs]** — official documentation prose.
- **[inference]** — my reasoning, not directly stated by any source. Always labelled.

> ⚠️ **Do not trust the rendered docs page over the `.d.ts`.** While researching I fetched
> `https://code.claude.com/docs/en/agent-sdk/typescript` and the page-summarisation produced
> **materially wrong types** — it reported `PermissionResult` as `{approved: boolean}`, a
> fictional `HookEvent` list (`RunBash`, `EditFile`, …), and a fictional `SDKMessage` union
> (`SDKTextMessage`, `SDKToolUseMessage`, …). **None of those exist.** The real shapes are in
> §2/§3 below and come from `sdk.d.ts`. Build the adapter against the `.d.ts`, and treat
> generated summaries of the docs as untrustworthy.

---

## 1. API styles, CLI spawning, and auth resolution

### 1.1 There is exactly one API style: `query()`

**The V2 session API is gone.** `unstable_v2_createSession`, `unstable_v2_resumeSession`,
`unstable_v2_prompt`, and the `SDKSession` / `SDKSessionOptions` types were **removed in
0.3.142**. The docs page for it is retained only as a tombstone for people pinned to 0.2.x
([docs](https://code.claude.com/docs/en/agent-sdk/typescript-v2-preview)). I confirmed the
removal against the shipped package: grepping `sdk.d.ts` for `v2`/`unstable_`/`AgentClient`/
`createClient` returns **zero matches**, and the runtime export list contains no V2 symbols
**[types][runtime]**.

**Do not design the adapter around a V2 client.** Multi-turn is done by passing an
`AsyncIterable<SDKUserMessage>` as the prompt.

```typescript
export declare function query(_params: {
  prompt: string | AsyncIterable<SDKUserMessage>;
  options?: Options;
}): Query;                                  // sdk.d.ts:2587  [types]
```

`Query extends AsyncGenerator<SDKMessage, void>` and additionally carries ~25 control methods
(§7).

### 1.2 Complete runtime export surface (verified by importing the module)

```
AbortError                DirectConnectError        DirectConnectTransport
EXIT_REASONS              HOOK_EVENTS               InMemorySessionStore
ORG_POLICY_LIMIT_PREFIXES SYSTEM_PROMPT_DYNAMIC_BOUNDARY
USAGE_LIMIT_ERROR_PREFIXES USAGE_TRANSITION_PREFIXES USAGE_WARNING_PREFIXES
createSdkMcpServer        deleteSession             filterEscalatingDefaultMode
foldSessionSummary        forkSession               getSessionInfo
getSessionMessages        getSubagentMessages       importSessionToStore
listSessions              listSubagents             parseDirectConnectUrl
query                     renameSession             resolveSettings
startup                   tagSession                tool
```
**[observed]** — `Object.keys(await import('@anthropic-ai/claude-agent-sdk'))`.

Note `startup`, `DirectConnectTransport`, and the session-management functions are **runtime
exports, not just types** — they are usable adapter surface.

### 1.3 `startup()` / `WarmQuery` — pre-warming

Spawning the CLI is expensive (the binary is ~257 MB on darwin-arm64). `startup()` pays that
cost up front:

```typescript
export declare function startup(_params?: {
  options?: Options;
  initializeTimeoutMs?: number;
}): Promise<WarmQuery>;                                     // sdk.d.ts:6757

export declare interface WarmQuery extends AsyncDisposable {
  /** Send a prompt to the pre-warmed subprocess. Can only be called ONCE per WarmQuery. */
  query(prompt: string | AsyncIterable<SDKUserMessage>): Query;
  /** Close the subprocess without sending a prompt. */
  close(): void;
}                                                           // sdk.d.ts:7118  [types]
```

**Adapter note:** one `WarmQuery` = one `Query`. To keep a warm pool you need N handles, and
you must `close()` unused ones or you leak CLI subprocesses. `SDKResultSuccess` carries
`warm_spare_claimed?: boolean` so you can tell whether a warm spare was actually used **[types]**.

### 1.4 How the SDK spawns the CLI

The SDK is a thin process wrapper. It resolves a **native binary** shipped as an
`optionalDependencies` platform package, then spawns it and speaks newline-delimited JSON over
stdin/stdout.

Resolution logic, decompiled from `sdk.mjs` (function `FU`) **[runtime]**:

```js
const PKG = '@anthropic-ai/claude-agent-sdk'
// candidate order:
//   android : `${PKG}-linux-${arch}-android`
//   linux   : preferMusl ? [`${PKG}-linux-${arch}-musl`, `${PKG}-linux-${arch}`]
//                        : [`${PKG}-linux-${arch}`, `${PKG}-linux-${arch}-musl`]
//   other   : [`${PKG}-${platform}-${arch}`]
// each mapped to `${candidate}/claude` (or `/claude.exe` on win32),
// then require.resolve()'d and existsSync()'d; first hit wins, else null.
```

`preferMusl` is detected via `process.report.getReport().header.glibcVersionRuntime === undefined`
**[runtime]**. Verified on this machine **[observed]**:

```
RESOLVED: @anthropic-ai/claude-agent-sdk-darwin-arm64/claude
       -> <cwd>/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude
```

The eight platform packages and their SHA-256 checksums are listed in `manifest.json`.

**The spawn is always in streaming JSON mode.** From the arg builder in `sdk.mjs` **[runtime]**:

```js
let H = ["--output-format","stream-json","--verbose","--input-format","stream-json"]
```

These four flags are **unconditional** — even when you pass a plain `string` prompt. (A string
prompt is written as a single user message and then stdin is closed; see §9.4.)

Whether the resolved path is treated as a native binary or a script is decided by extension
**[runtime]**:

```js
function hxe(e){ return ![".js",".mjs",".tsx",".ts",".jsx"].some(r => e.endsWith(r)) }
// native  -> spawn(binary, [...executableArgs, ...args])
// script  -> spawn(node|bun, [...executableArgs, scriptPath, ...args])
```

Runtime defaults to `bun` if running under Bun, else `node` (`getDefaultExecutable()`).

**There is no fallback to a system `claude` on `PATH`.** If the platform optional dependency is
missing, resolution returns `null` and you get a `ReferenceError` (see §8.3). To use the
system CLI you must pass `pathToClaudeCodeExecutable` explicitly.

### 1.5 Complete option → CLI flag mapping

Transcribed from the `initialize()` arg builder in `sdk.mjs` **[runtime]**. This is the exact
translation layer your adapter sits on top of.

| Option | Emitted flag(s) |
| --- | --- |
| *(always)* | `--output-format stream-json --verbose --input-format stream-json` |
| `thinking:{type:'enabled',budgetTokens:N}` | `--max-thinking-tokens N` |
| `thinking:{type:'enabled'}` (no budget) | `--thinking adaptive` |
| `thinking:{type:'adaptive'}` | `--thinking adaptive` |
| `thinking:{type:'disabled'}` | `--thinking disabled` |
| `thinking.display` (non-disabled) | `--thinking-display <summarized\|omitted>` |
| `effort` | `--effort <level>` |
| `maxTurns` | `--max-turns N` |
| `maxBudgetUsd` | `--max-budget-usd N` |
| `taskBudget` | `--task-budget <total>` |
| `model` | `--model <m>` |
| `agent` | `--agent <name>` |
| `betas` | `--betas a,b` |
| `outputFormat` | `--json-schema <json>` |
| `debugFile` / `debug` | `--debug-file <path>` / `--debug` |
| `canUseTool` | `--permission-prompt-tool stdio` |
| `permissionPromptToolName` | `--permission-prompt-tool <name>` |
| `continue` | `--continue` |
| `resume` | `--resume=<id>` |
| `allowedTools` | `--allowedTools a,b` |
| `disallowedTools` | `--disallowedTools a,b` |
| `tools: []` | `--tools ""` |
| `tools: [..]` | `--tools a,b` |
| `tools: {preset:'claude_code'}` | `--tools default` |
| `mcpServers` | `--mcp-config <json>` |
| `settingSources` | `--setting-sources=a,b` |
| `strictMcpConfig` | `--strict-mcp-config` |
| `permissionMode` | `--permission-mode <mode>` |
| `allowDangerouslySkipPermissions` | `--allow-dangerously-skip-permissions` |
| `fallbackModel` | `--fallback-model <m>` |
| `includeHookEvents` | `--include-hook-events` |
| `includePartialMessages` | `--include-partial-messages` |
| `additionalDirectories` | `--add-dir <p>` (repeated) |
| `plugins[]` | `--plugin-dir <p>` or `--plugin-dir-no-mcp <p>` |
| `forkSession` | `--fork-session` |
| `resumeSessionAt` | `--resume-session-at=<uuid>` |
| `sessionId` | `--session-id=<uuid>` |
| `persistSession: false` | `--no-session-persistence` |
| `managedSettings` | `--managed-settings <json>` |
| `settings` + `extraArgs` | merged and emitted as `--<key> <value>` / `--<key>` when `null` |
| `skills` | folded into `--allowedTools` as `Skill(name)` / `Skill` |

Two validation errors are thrown client-side before spawn **[runtime]**:
- `canUseTool` together with `permissionPromptToolName` →
  `"canUseTool callback cannot be used with permissionPromptToolName. Please use one or the other."`
- `fallbackModel === model` →
  `"Fallback model cannot be the same as the main model..."`

Environment handling at spawn **[runtime]**:
```js
if (!env.CLAUDE_CODE_ENTRYPOINT) env.CLAUDE_CODE_ENTRYPOINT = "sdk-ts"
delete env.NODE_OPTIONS
if (truthy(env.DEBUG_CLAUDE_AGENT_SDK)) env.DEBUG = "1"; else delete env.DEBUG
```

### 1.6 Auth resolution — using the local subscription login (critical)

**The SDK never injects credentials.** There is no `apiKey` option anywhere in `Options`
**[types]**. Authentication is resolved entirely by the spawned CLI, from its own credential
store and from environment variables it inherits.

Credential storage, per platform **[docs, verbatim + observed]**:
- **macOS** — *"credentials are stored in the encrypted macOS Keychain."* Verified on this
  machine: generic-password service **`Claude Code-credentials`**, account = username, exists;
  `~/.claude/.credentials.json` **does not** **[observed]**.
- **Linux** — `~/.claude/.credentials.json`, file mode `0600`.
- **Windows** — `%USERPROFILE%\.claude\.credentials.json`.
- `CLAUDE_CONFIG_DIR` relocates this on Linux/Windows (macOS still uses the Keychain).
- The SDK bundle reads `path.join(configDir, '.credentials.json')` guarded by
  `if (!ANTHROPIC_API_KEY && !CLAUDE_CODE_OAUTH_TOKEN)` **[runtime]** — matching precedence
  levels 3 and 5 above.

**Login expiry matters for a long-lived wrapper.** Claude Code warns *"Your login expires in
3 days · run /login to renew"*, and once expired every request fails with `Login expired ·
Please run /login`. The warning appears **only** when a claude.ai/Console login is the active
credential — not for API keys or cloud providers — so it doubles as another subscription-auth
signal. The docs note a background session that outlives its login *"stops making progress…
and can't recover until you sign in again"* **[docs]**. Surface this in the adapter rather than
letting sessions silently stall.

> **Distribution policy — worth raising with whoever owns this product.** The Agent SDK
> quickstart states: *"Unless previously approved, Anthropic does not allow third party
> developers to offer claude.ai login or rate limits for their products, including agents built
> on the Claude Agent SDK. Please use the API key authentication methods described in this
> document instead."*
> **[docs, [quickstart.md](https://code.claude.com/docs/en/agent-sdk/quickstart)]**
>
> Using **your own** local login in a personal/internal tool is a different situation from
> **shipping a product** that offers claude.ai login to other people. This research brief was
> scoped to "use the user's existing local login", which is the former. If klein-kit is ever
> distributed to third parties as a claude.ai-login-powered product, that needs approval first.
> Flagging because it is a licensing constraint, not a technical one, and it is easy to miss.

The bundle contains this auth-env precedence list **[runtime]**:
```js
["ANTHROPIC_API_KEY","ANTHROPIC_AUTH_TOKEN","CLAUDE_CODE_OAUTH_TOKEN",
 "AWS_BEARER_TOKEN_BEDROCK","ANTHROPIC_FOUNDRY_API_KEY","ANTHROPIC_FOUNDRY_AUTH_TOKEN", ...]
```

#### The authoritative precedence order

The SDK has **no auth resolver of its own** — it spawns the `claude` CLI, so **CLI auth
precedence *is* SDK auth precedence**. The docs confirm this applies to the SDK explicitly:
*"`apiKeyHelper`, `ANTHROPIC_API_KEY`, and `ANTHROPIC_AUTH_TOKEN` apply to the CLI and the
surfaces that wrap it, including the VS Code extension, **the Agent SDK**, and GitHub Actions."*
**[docs, [authentication.md](https://code.claude.com/docs/en/authentication)]**

Order, highest priority first **[docs, verbatim]**:

1. **Cloud provider credentials** — when `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`,
   or `CLAUDE_CODE_USE_FOUNDRY` is set.
2. **`ANTHROPIC_AUTH_TOKEN`** — sent as an `Authorization: Bearer` header.
3. **`ANTHROPIC_API_KEY`** — sent as `X-Api-Key`. *"In non-interactive mode (`-p`), the key is
   always used when present."* → **in SDK context this always wins.**
4. **`apiKeyHelper`** script output (a `settings.json` setting, not an env var).
5. **`CLAUDE_CODE_OAUTH_TOKEN`** — a long-lived token from `claude setup-token`. Note it
   *"takes precedence over keychain-stored credentials"*, so it is **not** the local login.
6. **Subscription OAuth credentials from `/login`** — *"the default for Claude Pro, Max, Team,
   and Enterprise users."* ← **this is the one you want.**

(A signed-in Claude apps gateway session outranks even #1.) The docs state the failure mode
plainly: *"If you have an active Claude subscription but also have `ANTHROPIC_API_KEY` set in
your environment, the API key takes precedence once approved… Run `unset ANTHROPIC_API_KEY` to
fall back to your subscription."*

**So the wrapper's job is simply to ensure none of levels 1–5 are reachable.** That means
scrubbing the env vars *and* never passing a settings file containing `apiKeyHelper`, and
leaving `ANTHROPIC_BASE_URL` unset.

> ⚠️ **Bare/simple mode destroys subscription auth.** `CLAUDE_CODE_SIMPLE=1` (equivalently
> `--bare`) runs a minimal harness where, verbatim, *"**OAuth tokens and keychain credentials
> are not read**, so Anthropic authentication must come from `ANTHROPIC_API_KEY` or an
> `apiKeyHelper`."* A subscription-only wrapper must **never** enable it.
> **[docs, [env-vars.md](https://code.claude.com/docs/en/env-vars)]**

#### The rule your adapter must implement

`Options.env`, **when set, REPLACES the subprocess environment entirely — it is not merged**
with `process.env` **[types, `Options.env` doc comment]**. When omitted, the subprocess
inherits `process.env` wholesale.

That gives you a precise, safe recipe. **To guarantee subscription auth, pass an explicit
`env` with the API-key variables stripped:**

```typescript
function subscriptionOnlyEnv(base = process.env): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {}
  const BANNED = new Set([
    'ANTHROPIC_API_KEY',        // direct API billing
    'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN',  // a *different* (non-local) OAuth identity
    'AWS_BEARER_TOKEN_BEDROCK',
    'ANTHROPIC_FOUNDRY_API_KEY', 'ANTHROPIC_FOUNDRY_AUTH_TOKEN',
    // third-party provider switches — these route away from the subscription entirely:
    'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
    'CLAUDE_CODE_USE_GATEWAY', 'CLAUDE_CODE_USE_MANTLE',
    'CLAUDE_CODE_USE_ANTHROPIC_AWS', 'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
    'ANTHROPIC_BASE_URL',       // redirects first-party traffic
  ])
  for (const [k, v] of Object.entries(base)) if (!BANNED.has(k)) env[k] = v
  return env
}
```

Keep `HOME` (the CLI needs it to find `~/.claude`), `PATH`, and on macOS the Keychain works
via the user session so nothing extra is needed.

#### Verifying which identity was used, at runtime

Two independent signals, both confirmed live **[observed]**:

1. **`system/init` → `apiKeySource`.** With API-key vars stripped, a real run reported:
   ```json
   { "apiKeySource": "none", "model": "claude-opus-5[1m]", "claude_code_version": "2.1.220" }
   ```
   > **Type bug worth guarding against:** `ApiKeySource` is declared as
   > `'user' | 'project' | 'org' | 'temporary' | 'oauth'` (`sdk.d.ts:124`) — **`'none'` is not
   > in the union**, yet it is what the CLI actually emits for subscription auth. Treat
   > `apiKeySource` as an open `string` in your adapter, and treat `'none'` as
   > "subscription/OAuth". **[types vs observed — a genuine discrepancy]**

2. **`query.accountInfo()`** — a control request returning the live identity:
   ```json
   { "email": "…", "organization": "…'s Organization",
     "subscriptionType": "Claude Max", "apiProvider": "firstParty" }
   ```
   `AccountInfo.apiProvider` is the authoritative backend discriminator; it is
   `'firstParty' | 'bedrock' | 'vertex' | 'foundry' | 'anthropicAws' | 'anthropicGoogleCloud' | 'mantle' | 'gateway'`
   **[types]**. **Assert `apiProvider === 'firstParty'` and `subscriptionType` is present** to
   prove you are on the subscription. This is the single best preflight check.

---

## 2. Message and event taxonomy

### 2.1 `SDKMessage` is a 38-member union

`sdk.d.ts:4019` **[types]**. This is far larger than the docs suggest, and full protocol
fidelity means passing all of it through rather than collapsing to text.

```typescript
type SDKMessage =
  | SDKAssistantMessage | SDKUserMessage | SDKUserMessageReplay | SDKResultMessage
  | SDKSystemMessage | SDKPartialAssistantMessage | SDKCompactBoundaryMessage
  | SDKStatusMessage | SDKAPIRetryMessage | SDKControlRequestProgressMessage
  | SDKModelRefusalFallbackMessage | SDKModelRefusalNoFallbackMessage
  | SDKLocalCommandOutputMessage | SDKHookStartedMessage | SDKHookProgressMessage
  | SDKHookResponseMessage | SDKPluginInstallMessage | SDKToolProgressMessage
  | SDKAuthStatusMessage | SDKTaskNotificationMessage | SDKTaskStartedMessage
  | SDKTaskUpdatedMessage | SDKTaskProgressMessage | SDKBackgroundTasksChangedMessage
  | SDKThinkingTokensMessage | SDKSessionStateChangedMessage | SDKWorkerShuttingDownMessage
  | SDKCommandsChangedMessage | SDKNotificationMessage | SDKFilesPersistedEvent
  | SDKToolUseSummaryMessage | SDKMemoryRecallMessage | SDKRateLimitEvent
  | SDKElicitationCompleteMessage | SDKPermissionDeniedMessage | SDKPromptSuggestionMessage
  | SDKMirrorErrorMessage | SDKInformationalMessage | SDKConversationResetMessage
```

**Discrimination is two-level.** Most variants share `type: 'system'` and are distinguished by
`subtype`. Every message carries `uuid` and `session_id` (`SDKUserMessage` has them optional).

| `type` | `subtype`s |
| --- | --- |
| `assistant` | — |
| `user` | — (replay variant adds `isReplay: true`) |
| `result` | `success`, `error_during_execution`, `error_max_turns`, `error_max_budget_usd`, `error_max_structured_output_retries` |
| `stream_event` | — (partial deltas) |
| `tool_progress`, `tool_use_summary`, `prompt_suggestion`, `rate_limit_event`, `auth_status`, `active_goal` | — |
| `system` | `init`, `status`, `compact_boundary`, `api_retry`, `task_started`, `task_updated`, `task_progress`, `task_notification`, `background_tasks_changed`, `thinking_tokens`, `session_state_changed`, `worker_shutting_down`, `commands_changed`, `notification`, `permission_denied`, `plugin_install`, `hook_started`, `hook_progress`, `hook_response`, `mirror_error`, `files_persisted`, `memory_recall`, … |

**Observed stream order** for a trivial one-turn query with `includePartialMessages: true`
**[observed]**:
```
system/init → system/status → stream_event ×3 → rate_limit_event → stream_event
→ assistant → stream_event ×3 → result/success
```
Note `rate_limit_event` and `system/thinking_tokens` interleave freely; a real run of mine
emitted 20 consecutive `system/thinking_tokens` before the first `assistant`.

### 2.2 `system/init` — the session handshake

```typescript
type SDKSystemMessage = {
  type: 'system'; subtype: 'init';
  agents?: string[];
  apiKeySource: ApiKeySource;      // see §1.6 — can actually be 'none'
  betas?: string[];
  claude_code_version: string;
  cwd: string;
  tools: string[];
  mcp_servers: { name: string; status: string }[];
  model: string;
  permissionMode: PermissionMode;
  slash_commands: string[];
  output_style: string;
  skills: string[];
  plugins: { name: string; path: string; version?: string }[];
  fast_mode_state?: FastModeState;
  fast_mode_disabled_reason?: FastModeDisabledReason;
  /** Feature-detect protocol support instead of version-sniffing. Open set. */
  capabilities?: string[];
  uuid: UUID; session_id: string;
}                                                            // sdk.d.ts:4412  [types]
```

**Use `capabilities` for feature detection, never version comparison** — the doc comment says
so explicitly. Observed on 2.1.220 **[observed]**:
```json
["interrupt_receipt_v1", "interrupt_cancel_queued_v1", "msg_lifecycle_v1"]
```
Documented meanings **[types]**: `interrupt_receipt_v1` = the interrupt response carries
`still_queued`; `interrupt_cancel_queued_v1` = the interrupt request honours
`cancel_queued: true`. Older CLIs omit the field entirely.

Real captured init (model aliases resolved, MCP/settings isolated via `settingSources: []`):
```json
{ "apiKeySource": "none", "model": "claude-opus-5[1m]", "claude_code_version": "2.1.220",
  "permissionMode": "default",
  "capabilities": ["interrupt_receipt_v1","interrupt_cancel_queued_v1","msg_lifecycle_v1"],
  "tools": [], "slash_commands_count": 45,
  "agents": ["claude","Explore","general-purpose","Plan","statusline-setup"],
  "output_style": "default", "uuid": "…", "session_id": "…" }
```

### 2.3 `assistant` / `user` — content blocks

```typescript
type SDKAssistantMessage = {
  type: 'assistant';
  message: BetaMessage;                 // Anthropic API shape: content[] of text/thinking/tool_use
  parent_tool_use_id: string | null;    // non-null ⇒ produced inside a subagent
  error?: SDKAssistantMessageError;
  uuid: UUID; session_id: string;
  request_id?: string;
  resumed_from_incomplete_thinking?: true;
  supersedes?: UUID[];                  // refusal-fallback: evict these uuids
  aborted?: true;                       // truncated by interrupt; stop_reason never arrived
  subagent_type?: string;
  task_description?: string;
  timestamp?: string;                   // display only — do NOT sort by this
}                                                            // sdk.d.ts:2854  [types]
```

Three details that matter for a faithful wrapper **[types]**:
- **One API turn can emit several `assistant` messages sharing the same `message.id`.** Key
  your UI on `uuid`, and group by `message.id`.
- **`supersedes`** carries uuids this message replaces (refusal fallback). You must evict the
  named messages, which can include already-delivered `tool_result` frames.
- **`aborted: true`** means content may end mid-word.

`SDKUserMessage` carries the tool results plus a structured side-channel:

```typescript
type SDKUserMessage = {
  type: 'user';
  message: MessageParam;
  parent_tool_use_id: string | null;
  isSynthetic?: boolean;
  /** Structured tool output — the tool's full Output object, NOT the string sent to the model. */
  tool_use_result?: unknown;
  priority?: 'now' | 'next' | 'later';
  shouldQuery?: boolean;   // false ⇒ append to transcript without triggering a turn
  uuid?: UUID; session_id?: string;
  subagent_type?: string; task_description?: string;
}                                                            // sdk.d.ts:4583  [types]
```

**`tool_use_result` is the single most important field for protocol fidelity.** The
`tool_result` content block holds the model-facing *string*; `tool_use_result` holds the
tool's real structured output, typed per tool in `sdk-tools.d.ts`. Confirmed live **[observed]**:

```
TOOL_RESULT for toolu_01He… is_error=true "File does not exist. Note: your current…"
   tool_use_result: "Error: File does not exist. Note: your current working directory is …"
```

The doc comment explicitly says: for the Agent/Task tool, render from `tool_use_result` rather
than parsing the `tool_result` text **[types]**.

### 2.4 `stream_event` — partial deltas

```typescript
type SDKPartialAssistantMessage = {
  type: 'stream_event';
  event: BetaRawMessageStreamEvent;   // raw Anthropic streaming event
  parent_tool_use_id: string | null;
  uuid: UUID; session_id: string;
  ttft_ms?: number;
}                                                            // sdk.d.ts:4150  [types]
```

Requires `includePartialMessages: true`. The `event` is the **unmodified Anthropic streaming
event**, so you get the standard `message_start` / `content_block_start` /
`content_block_delta` / `content_block_stop` / `message_delta` / `message_stop` sequence.
Captured live **[observed]**:

```json
{"type":"message_start","message":{"model":"claude-opus-5","id":"msg_011Cda…","content":[],…}}
{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}
{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"p"}}
{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ong"}}
{"type":"content_block_stop","index":0}
{"type":"message_delta","delta":{"stop_reason":"end_turn",…},"usage":{…}}
{"type":"message_stop"}
```

**Assembly rule [inference, but strongly supported]:** the SDK does **not** de-duplicate. You
receive deltas *and* the final complete `assistant` message for the same content. Render from
`stream_event` for liveness, then **replace** (not append) with the `assistant` message when it
arrives, matching on `uuid`.

### 2.5 Thinking

Thinking arrives as a `thinking` content block inside the normal `assistant` message
(`message.content[].type === 'thinking'`), carrying a `signature`. Observed with a 600-char
signature **[observed]**. Thinking is **on by default** — `Options.thinking` defaults to
`{type:'adaptive'}` on models that support it **[types]**.

Live token estimates arrive separately:
```typescript
type SDKThinkingTokensMessage = {
  type: 'system'; subtype: 'thinking_tokens';
  estimated_tokens: number;         // running total for the current thinking block
  estimated_tokens_delta: number;
  uuid: UUID; session_id: string;
}                                                            // sdk.d.ts:4544  [types]
```
The doc comment warns these are **approximate, for spinners only — not the billed
`output_tokens`** **[types]**.

### 2.6 `result` — usage, cost, and context

```typescript
type SDKResultSuccess = {
  type: 'result'; subtype: 'success';
  duration_ms: number; duration_api_ms: number;
  ttft_ms?: number; ttft_stream_ms?: number; time_to_request_ms?: number;
  user_message_uuid?: string;
  warm_spare_claimed?: boolean;
  is_error: boolean; api_error_status?: number | null;
  num_turns: number;
  result: string;                       // final assistant text
  stop_reason: string | null;
  total_cost_usd: number;
  usage: NonNullableUsage;              // Anthropic BetaUsage, all fields non-nullable
  modelUsage: Record<string, ModelUsage>;
  permission_denials: SDKPermissionDenial[];
  structured_output?: unknown;          // parsed outputFormat result
  deferred_tool_use?: SDKDeferredToolUse;
  terminal_reason?: TerminalReason;
  fast_mode_state?: FastModeState;
  uuid: UUID; session_id: string;
}                                                            // sdk.d.ts:4292  [types]

type SDKResultError = {
  type: 'result';
  subtype: 'error_during_execution' | 'error_max_turns'
         | 'error_max_budget_usd' | 'error_max_structured_output_retries';
  // …same telemetry fields, plus:
  errors: string[];
  // NOTE: no `result` and no `structured_output` field.
}                                                            // sdk.d.ts:4269  [types]
```

`ModelUsage` gives **per-model cost attribution** **[types]**:
```typescript
type ModelUsage = {
  inputTokens: number; outputTokens: number;
  cacheReadInputTokens: number; cacheCreationInputTokens: number;
  webSearchRequests: number;
  costUSD: number;
  contextWindow: number; maxOutputTokens: number;
  canonicalModel?: string;   // pricing-lookup id
  provider?: string;         // 'firstParty' | 'bedrock' | …
}
```

**Cost gotcha, confirmed live [observed].** `total_cost_usd` aggregates *auxiliary* models, not
just the one you selected. A single `opus-5` "say pong" turn reported:

```json
"total_cost_usd": 0.001564,
"modelUsage": {
  "claude-haiku-4-5-20251001": { "costUSD": 0.000589, "provider": "firstParty", … },
  "claude-opus-5[1m]":         { "costUSD": 0.000975, "contextWindow": 1000000, … }
}
```
The Haiku line is background work (title generation / classifiers). If your UI shows "cost of
this turn", read `total_cost_usd`; if it attributes cost to a model, iterate `modelUsage`.
Also note the `modelUsage` **key** is the raw model string (`claude-opus-5[1m]`) while
`canonicalModel` is the pricing id (`claude-opus-5`) — key on the former, display the latter.

`usage` also carries an `iterations[]` array and `service_tier` / `speed` in practice
**[observed]**, beyond what `BetaUsage` documents.

`TerminalReason` (19 values) tells you *why* the loop stopped and is more precise than
`subtype` **[types]**:
```
blocking_limit | rapid_refill_breaker | prompt_too_long | image_error | model_error |
api_error | malformed_tool_use_exhausted | aborted_streaming | aborted_tools |
stop_hook_prevented | hook_stopped | tool_deferred | max_turns | background_requested |
completed | budget_exhausted | structured_output_retry_exhausted |
tool_deferred_unavailable | turn_setup_failed
```

**Context usage is not in the result message** — fetch it with `query.getContextUsage()` (§7).
Live keys **[observed]**: `categories`, `totalTokens`, `maxTokens`, `rawMaxTokens`,
`autocompactSource`, `percentage`, `gridRows`, `model`, `memoryFiles`, `mcpTools`, `agents`,
`autoCompactThreshold`, `isAutoCompactEnabled`, `messageBreakdown`, `apiUsage`.

### 2.7 Rate limits and compaction

```typescript
type SDKRateLimitInfo = {
  status: 'allowed' | 'allowed_warning' | 'rejected';
  resetsAt?: number;
  rateLimitType?: 'five_hour' | 'seven_day' | 'seven_day_opus'
                | 'seven_day_sonnet' | 'seven_day_overage_included' | 'overage';
  utilization?: number;
  overageStatus?: …; isUsingOverage?: boolean;
  errorCode?: 'credits_required'; canUserPurchaseCredits?: boolean;
}                                                            // sdk.d.ts:4250  [types]
```
Delivered as `type: 'rate_limit_event'`. **Highly relevant for a subscription-backed adapter** —
this is how you surface "you've hit your 5-hour limit". The SDK also exports the prefix
constants `USAGE_LIMIT_ERROR_PREFIXES`, `USAGE_WARNING_PREFIXES`,
`USAGE_TRANSITION_PREFIXES`, and `ORG_POLICY_LIMIT_PREFIXES` for classifying error text
**[types]**.

`system/compact_boundary` carries `compact_metadata: { trigger: 'manual'|'auto', pre_tokens,
post_tokens?, duration_ms? }` — the marker that history was compacted **[types]**.

---

## 3. Permissions

### 3.0 Evaluation order — `canUseTool` runs *last*

The CLI evaluates a tool call through six stages, in this order
**[docs, [permissions.md](https://code.claude.com/docs/en/agent-sdk/permissions)]**:

```
1. Hooks (PreToolUse)      →  2. deny rules   →  3. ask rules
4. permission mode         →  5. allow rules  →  6. canUseTool
```

**This single fact explains most of the surprising behaviour in this section.** `canUseTool` is
the *last* stage, so anything resolved earlier never reaches it: allow rules auto-approve
(§3.4), deny rules and mode-based denials short-circuit into an event instead (§3.5), and
PreToolUse hooks pre-empt it entirely (§3.6).

The TypeScript SDK will even tell you when your callback is unreachable — it emits a Node
process warning coded **`CLAUDE_SDK_CAN_USE_TOOL_SHADOWED`** **[docs]**. Listen for it in
development; it is a direct signal that your permission UI is being bypassed by a rule.

### 3.1 `canUseTool` — the real signature

**This is the type the docs page gets wrong.** Ground truth, `sdk.d.ts:206` **[types]**:

```typescript
type CanUseTool = (
  toolName: string,
  input: Record<string, unknown>,
  options: {
    signal: AbortSignal;
    /** Rule updates that would stop this prompt recurring — feed to "always allow". */
    suggestions?: PermissionUpdate[];
    blockedPath?: string;
    decisionReason?: string;
    /** Full prompt sentence from the bridge, e.g. "Claude wants to read foo.txt".
     *  Prefer this over reconstructing from toolName+input. */
    title?: string;
    displayName?: string;      // short noun phrase, e.g. "Read file"
    description?: string;      // human-readable subtitle
    toolUseID: string;
    agentID?: string;          // set when the call came from a subagent
    requestId: string;         // control_request envelope id
    matchedAskRule?: { source: string; toolName: string; ruleContent?: string };
  }
) => Promise<PermissionResult | null>;
```

Three arguments, **not** a single request object. Returning `null` is a special escape hatch:
it means "I already sent the `control_response` out-of-band" and the SDK will skip its own
write. **It fails closed** — an accidental `null` blocks the tool forever, because permission
prompts have no timeout **[types]**.

### 3.2 `PermissionResult`

```typescript
type PermissionResult =
  | { behavior: 'allow';
      updatedInput?: Record<string, unknown>;   // rewrite the tool call
      updatedPermissions?: PermissionUpdate[];  // persist rules ("always allow")
      toolUseID?: string;
      decisionClassification?: PermissionDecisionClassification }
  | { behavior: 'deny';
      message: string;        // REQUIRED — returned to the model as the tool_result
      interrupt?: boolean;    // also halt the turn
      toolUseID?: string;
      decisionClassification?: PermissionDecisionClassification };
                                                             // sdk.d.ts:2114  [types]
```

`decisionClassification` is `'user_temporary' | 'user_permanent' | 'user_reject'` and exists for
telemetry parity — the doc says SDK hosts that prompt real users **should** set it (allow-once
vs always-allow vs deny), otherwise the CLI infers conservatively **[types]**.

### 3.3 `PermissionMode` — six values, not four

```typescript
type PermissionMode = 'default' | 'acceptEdits' | 'bypassPermissions'
                    | 'plan' | 'dontAsk' | 'auto';           // sdk.d.ts:2092  [types]
```
- `default` — prompt for dangerous operations
- `acceptEdits` — auto-accept file edits
- `bypassPermissions` — skip all checks; **requires `allowDangerouslySkipPermissions: true`**
- `plan` — planning mode, no tool execution
- `dontAsk` — never prompt; deny anything not pre-approved
- `auto` — a **model classifier** decides approve/deny

(The docs page lists only four and omits `acceptEdits` and `auto`.)

### 3.4 `PermissionUpdate`

```typescript
type PermissionUpdate =
  | { type: 'addRules'|'replaceRules'|'removeRules';
      rules: PermissionRuleValue[]; behavior: 'allow'|'deny'|'ask';
      destination: PermissionUpdateDestination }
  | { type: 'setMode'; mode: PermissionMode; destination: … }
  | { type: 'addDirectories'|'removeDirectories'; directories: string[]; destination: … };

type PermissionRuleValue = { toolName: string; ruleContent?: string };
type PermissionUpdateDestination =
  'userSettings' | 'projectSettings' | 'localSettings' | 'session' | 'cliArg';
                                                      // sdk.d.ts:2128-2162  [types]
```

**Live example of `suggestions`** — reading `/etc/hostname` from outside the cwd **[observed]**:

```json
{ "toolName": "Read",
  "toolUseID": "toolu_01HeXC8UBoNSteK3eqYVpHpx",
  "requestId": "4f841e0a-4b70-42fe-8e32-60f29d1ea666",
  "displayName": "Read",
  "description": "/etc/hostname",
  "decisionReason": "Path is outside allowed working directories",
  "suggestions": [
    { "type": "addRules", "behavior": "allow", "destination": "session",
      "rules": [{ "toolName": "Read", "ruleContent": "//etc/**" }] },
    { "type": "addRules", "behavior": "allow", "destination": "session",
      "rules": [{ "toolName": "Read", "ruleContent": "//private/etc/**" }] }
  ] }
```

Wire the whole `suggestions` array back as `updatedPermissions` when the user clicks
"always allow" — that is exactly the documented intent **[types]**.

**Important behavioural finding [observed]:** `canUseTool` is **not** called for every tool. In
a run with `tools: ['TodoWrite','Read','Bash']` and `permissionMode: 'default'`, the callback
fired **only** for the out-of-cwd `Read`. Safe/in-scope operations are auto-allowed by rules
before the callback is reached. **Your adapter must not assume `canUseTool` is a complete audit
log of tool calls** — use the message stream (`assistant` → `tool_use`) for that, and
`canUseTool` only for interactive decisions.

### 3.5 Auto-denials arrive as an event, not a callback

When a tool is denied *without* an interactive prompt (auto-mode classifier, `dontAsk`, a deny
rule), `canUseTool` is bypassed and you get:

```typescript
type SDKPermissionDeniedMessage = {
  type: 'system'; subtype: 'permission_denied';
  tool_name: string; tool_use_id: string;
  agent_id?: string;
  decision_reason_type?: string;   // 'classifier' | 'asyncAgent' | 'mode' | 'rule'
  decision_reason?: string;
  message: string;                 // the rejection returned to the model
  uuid: UUID; session_id: string;
}                                                            // sdk.d.ts:4168  [types]
```
The doc comment notes **PreToolUse hook denials bypass `canUseTool` and are *not* covered by
this event either** — so a complete denial picture needs all three sources: the callback, this
event, and your own hook returns. `SDKResultMessage.permission_denials[]` gives the
end-of-turn summary.

### 3.6 Hooks as the alternative interception point

31 hook events **[types]** (`HOOK_EVENTS`, `sdk.d.ts:816`):

```
PreToolUse, PostToolUse, PostToolUseFailure, PostToolBatch, Notification,
UserPromptSubmit, UserPromptExpansion, SessionStart, SessionEnd, Stop, StopFailure,
SubagentStart, SubagentStop, PreCompact, PostCompact, PermissionRequest, PermissionDenied,
Setup, TeammateIdle, TaskCreated, TaskCompleted, Elicitation, ElicitationResult,
ConfigChange, WorktreeCreate, WorktreeRemove, InstructionsLoaded, CwdChanged, FileChanged,
DirectoryAdded, MessageDisplay
```

```typescript
type HookCallback = (
  input: HookInput,
  toolUseID: string | undefined,
  options: { signal: AbortSignal }
) => Promise<HookJSONOutput>;

interface HookCallbackMatcher {
  matcher?: string;      // e.g. tool-name pattern
  hooks: HookCallback[];
  timeout?: number;      // seconds, applies to all hooks in this matcher
}
// Options.hooks?: Partial<Record<HookEvent, HookCallbackMatcher[]>>
```

Every `HookInput` extends `BaseHookInput` **[types]**, which is valuable context:
`session_id`, **`transcript_path`**, `cwd`, `prompt_id?` (joins to OTel `prompt.id`),
`permission_mode?`, `agent_id?`, `agent_type?`, `effort?: { level: string }`.

`PreToolUse` can make permission decisions, which is why it bypasses `canUseTool`:
```typescript
type PreToolUseHookSpecificOutput = {
  hookEventName: 'PreToolUse';
  permissionDecision?: 'allow' | 'deny' | 'ask' | 'defer';   // HookPermissionDecision
  permissionDecisionReason?: string;
  updatedInput?: Record<string, unknown>;
  additionalContext?: string;
};
type SyncHookJSONOutput = {
  continue?: boolean; suppressOutput?: boolean; stopReason?: string;
  decision?: 'approve' | 'block'; systemMessage?: string;
  terminalSequence?: string; reason?: string;
  hookSpecificOutput?: …;
};
type AsyncHookJSONOutput = { async: true; asyncTimeout?: number };
```

Hook lifecycle can be mirrored into the message stream with `includeHookEvents: true`, which
emits `system/hook_started`, `system/hook_progress`, `system/hook_response`. `SessionStart`
and `Setup` are always emitted regardless **[types]**. Verified working live — my
`PreToolUse` callback fired with `(input.tool_name='Read', toolUseID='toolu_01He…')`
**[observed]**.

**Choosing between them [inference].** Use `canUseTool` for the interactive
allow/deny/rewrite decision — it is the one with `suggestions`, `title`, and rule persistence.
Use hooks for observation, mutation of prompts/context, and policy that must apply even to
paths `canUseTool` never sees. They are complementary, not alternatives.

### 3.7 Settings sources

```typescript
type SettingSource = 'user' | 'project' | 'local';        // sdk.d.ts:6626
```
→ `~/.claude/settings.json`, `.claude/settings.json`, `.claude/settings.local.json`.

**Behaviour of `settingSources`** **[types]**:
- **omitted** → all sources load (matches CLI defaults)
- **`[]`** → filesystem settings disabled ("SDK isolation mode")
- must include **`'project'`** for `CLAUDE.md` files to load

Precedence for the `settings` option: it loads into the **"flag settings" layer**, the highest
priority among *user-controlled* settings; `managedSettings` sits above it as a policy tier and
is filtered restrictive-only **[types]**. `resolveSettings()` is exported and returns
`{ effective, provenance }` so you can show the user *where* a setting came from
(`ResolvedSettingSource = SettingSource | 'managed' | 'flag'`).

#### What `settingSources` does *not* control

`settingSources: []` is **not** full isolation. These are read regardless
**[docs, [claude-code-features.md](https://code.claude.com/docs/en/agent-sdk/claude-code-features)]**:

- **Managed policy settings** (enterprise/MDM tier).
- **`~/.claude.json` global config** — *"Always read"*; relocate with `CLAUDE_CONFIG_DIR`.
- **Auto memory** at `~/.claude/projects/<project>/memory/` — disable with
  `autoMemoryEnabled: false` or `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`.
- **claude.ai MCP connectors** — loaded whenever the session authenticates with a claude.ai
  login (i.e. **exactly the auth mode this adapter targets**), though *not* when
  `CLAUDE_CODE_OAUTH_TOKEN` is used. Critically: *"Passing `mcpServers: {}` does not suppress
  the connectors."* Disable via `strictMcpConfig: true`, `disableClaudeAiConnectors: true`, or
  `ENABLE_CLAUDEAI_MCP_SERVERS=false`.

**This is a real cost and reproducibility hazard for a subscription-backed wrapper** — it is
very likely the mechanism behind the 49 827 tokens of unexpected MCP tools I measured in §9.3.
If you want a hermetic session, set `settingSources: []` **and** `strictMcpConfig: true`.

Enterprise note: managed settings can pin `forceLoginMethod` + `forceLoginOrgUUID`, which
*"block sessions authenticated by `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, or
`apiKeyHelper`"* and apply to Agent SDK logins **[docs]** — helpful if you *want* to enforce
subscription-only at the org level.

---

## 4. Plans and todos

**There are no dedicated plan or todo message types.** Both surface as ordinary
`tool_use` / `tool_result` pairs. I verified this by probing for such events and finding none;
the authoritative shapes live in `sdk-tools.d.ts` **[types][observed]**.

### 4.1 Todos — ⚠️ `TodoWrite` is NOT what SDK sessions use

**This is the single most likely thing to get wrong.** Per the CHANGELOG for **0.3.142**
**[docs, verbatim]**:

> "Headless and SDK sessions now use Task tools (`TaskCreate` / `TaskUpdate` / `TaskGet` /
> `TaskList`) instead of `TodoWrite`, deprecated since **0.2.136**."

I independently hit this before finding the changelog entry: across four probes — including one
with `systemPrompt: {type:'preset',preset:'claude_code'}`, `tools:['TodoWrite']`, and an
explicit instruction to call it — **the model never once emitted a `TodoWrite` call**
**[observed]**. That is the deprecation in action, not model reluctance.

**Build the adapter's task/todo view on the Task tools.** They are a richer model than
`TodoWrite`: tasks have stable **ids**, **ownership**, and a **dependency graph**.

```typescript
interface TaskCreateInput {
  subject: string;            // brief title
  description: string;        // what needs to be done
  activeForm?: string;        // present continuous, for spinners ("Running tests")
  metadata?: Record<string, unknown>;
}
interface TaskCreateOutput { task: { id: string; subject: string } }

interface TaskUpdateInput {
  taskId: string;
  subject?: string; description?: string; activeForm?: string;
  status?: 'pending' | 'in_progress' | 'completed' | 'deleted';
  addBlocks?: string[];       // task ids this task blocks
  addBlockedBy?: string[];    // task ids blocking this task
  owner?: string;
  metadata?: Record<string, unknown>;   // key: null deletes the key
}
interface TaskUpdateOutput {
  success: boolean; taskId: string; updatedFields: string[];
  error?: string; statusChange?: { from: string; to: string };
}

interface TaskListInput {}
interface TaskListOutput {
  tasks: { id: string; subject: string;
           status: 'pending'|'in_progress'|'completed';
           owner?: string; blockedBy: string[] }[];
}

interface TaskGetInput { taskId: string }
interface TaskGetOutput {
  task: { id: string; subject: string; description: string;
          status: 'pending'|'in_progress'|'completed';
          blocks: string[]; blockedBy: string[] } | null;
}
```
**[types]** — `sdk-tools.d.ts`.

**Verified live** — a full create → update → list cycle, captured exactly as the types predict
**[observed]**:

```
TOOL_USE TaskCreate {"subject":"write tests","description":"write tests"}
   tool_use_result = {"task":{"id":"1","subject":"write tests"}}
TOOL_USE TaskCreate {"subject":"run CI","description":"run CI"}
   tool_use_result = {"task":{"id":"2","subject":"run CI"}}
TOOL_USE TaskUpdate {"taskId":"1","status":"in_progress"}
   tool_use_result = {"success":true,"taskId":"1","updatedFields":["status"],
                      "statusChange":{"from":"pending","to":"in_progress"}}
TOOL_USE TaskList {}
   tool_use_result = {"tasks":[
       {"id":"1","subject":"write tests","status":"in_progress","blockedBy":[]},
       {"id":"2","subject":"run CI","status":"pending","blockedBy":[]}]}
```

Note task ids are short incrementing **strings** (`"1"`, `"2"`), scoped to the session — not
UUIDs. Don't assume global uniqueness across sessions.

**How the adapter observes task state:** exactly as for any tool — watch `assistant` messages
for `tool_use` blocks named `TaskCreate` / `TaskUpdate` / `TaskGet` / `TaskList`, and read the
typed structured payload from the following `user` message's `tool_use_result`. Unlike
`TodoWrite`, these are **incremental**: `TaskCreate` returns the new id and `TaskUpdate` returns
a `statusChange` delta, so maintain a task map keyed by id rather than replacing a whole list.
`TaskList` gives you a full reconciliation snapshot whenever you need to resync.

There are also matching **hook events** — `TaskCreated` and `TaskCompleted`, each carrying
`task_id`, `task_subject`, `task_description?`, `teammate_name?` **[types]** — which is a
cleaner observation point than parsing tool calls if you only need lifecycle transitions.

**Legacy `TodoWrite`** (still in the type surface, still used by the interactive CLI):

```typescript
interface TodoWriteInput {
  todos: { content: string; status: 'pending'|'in_progress'|'completed'; activeForm: string }[];
}                                                        // sdk-tools.d.ts:814
interface TodoWriteOutput {
  oldTodos: { content: string; status: …; activeForm: string }[];
  newTodos: { content: string; status: …; activeForm: string }[];
}                                                        // sdk-tools.d.ts:3309
```
Its `tool_use_result` gives both old and new lists, so a diff needs no local state. **[inference]**
Support it defensively — a session resumed from an interactive CLI transcript, or a future
behaviour change, could still produce it — but do not build your primary UI on it.

**Escape hatch:** set `CLAUDE_CODE_ENABLE_TASKS=0` in the subprocess env to restore `TodoWrite`
behaviour **[docs]**. Useful if you want one code path across both the SDK and interactive
transcripts, at the cost of losing task ids and dependencies.

### 4.2 Plan mode

Enter with `permissionMode: 'plan'`. In this mode the CLI injects a read-only enforcement
preamble and an ExitPlanMode protocol footer around the workflow body; you can replace the body
with `Options.planModeInstructions` **[types]**:

> "Custom workflow instructions for plan mode. When `permissionMode` is `'plan'`, this string
> replaces the default code-implementation workflow body in the plan-mode system reminder. The
> CLI still wraps it with the read-only enforcement preamble and the ExitPlanMode protocol
> footer."

The plan is delivered when the model calls `ExitPlanMode`:

```typescript
interface ExitPlanModeInput  { allowedPrompts?: …/* deprecated */; [k: string]: unknown }
interface ExitPlanModeOutput { plan: string | null; isAgent: boolean; filePath?: string; … }
                                                    // sdk-tools.d.ts:568, 2998
```
There is also an `EnterPlanModeInput` / `EnterPlanModeOutput` pair (`{}` input) — the model can
re-enter plan mode mid-session **[types]**.

**The approval gate is `canUseTool` on `ExitPlanMode`.** Intercept that tool name, show the
plan to the user, and:
- **approve** → `{ behavior: 'allow' }`, then `query.setPermissionMode('default')` (or
  `acceptEdits`) to let execution proceed;
- **reject** → `{ behavior: 'deny', message: '…feedback…' }`, which keeps the session in plan
  mode and feeds your text back to the model as the tool result.

**Caveat [observed]:** in plan mode with `tools: ['ExitPlanMode','Read','Glob']`, `canUseTool`
was **not** invoked for `Read`/`Glob` — read-only tools are auto-allowed in plan mode. Note
also that `ExitPlanModeOutput.filePath` shows plans get persisted to disk (I observed the CLI
reading `~/.claude/plans/plan-….md`).

`SDKStatusMessage` carries a `permissionMode?` field, so **mode changes are observable in the
stream** — useful for keeping wrapper UI in sync after an approval **[types]**.

---

## 5. Session management

### 5.1 Session identity and lifecycle options

| Option | Meaning |
| --- | --- |
| `sessionId?: string` | Force a specific UUID. Cannot combine with `continue`/`resume` unless `forkSession` is also set. |
| `resume?: string` | Resume a session by id. |
| `continue?: boolean` | Resume the most recent conversation in `cwd`. **Mutually exclusive with `resume`.** |
| `forkSession?: boolean` | With `resume`, branch to a **new** session id instead of continuing. |
| `resumeSessionAt?: string` | Resume only up to and including this message UUID (from `SDKAssistantMessage.uuid`). |
| `persistSession?: boolean` | Default `true`. `false` ⇒ nothing written to `~/.claude/projects/`, not resumable. |
| `title?: string` | Custom title for a new session; on resume the persisted title wins. |
**[types]**

Every message carries `session_id`, so you can capture it from the very first `system/init`.

### 5.2 Where transcripts live

`~/.claude/projects/<encoded-cwd>/*.jsonl`, where the encoding is the absolute working
directory with **every non-alphanumeric character replaced by `-`** (so `/Users/me/proj`
becomes `-Users-me-proj`) **[docs, verbatim]**. Under `$CLAUDE_CONFIG_DIR/projects/…` when that
variable is set. Verified on this machine **[observed]**: 29 project directories, e.g.
`~/.claude/projects/-Users-choki-Dev-Personal-playground-mensa`.

Note the encoding is **lossy and not reversible** — dots, underscores, and slashes all collapse
to `-`, so distinct paths can collide. **[inference]** Don't try to derive the cwd back from a
directory name; use `SDKSessionInfo.cwd`, which carries the real path.

Subagent transcripts are nested **[types]**:
```
~/.claude/projects/<dir>/<sessionId>/subagents/agent-<agentId>.jsonl
```
Background-task output files sit alongside — a live `task_notification` reported
`output_file: /private/tmp/claude-501/<slug>/<sessionId>/tasks/<taskId>.output` **[observed]**.

`BaseHookInput.transcript_path` gives you the transcript path directly inside any hook
**[types]**.

### 5.3 Session APIs (all real runtime exports)

```typescript
listSessions(options?: {
  dir?: string; limit?: number; offset?: number;
  includeWorktrees?: boolean;        // default true
  includeProgrammatic?: boolean;     // default true — includes sdk-ts/sdk-py/sdk-cli sessions
  sessionStore?: SessionStore;
}): Promise<SDKSessionInfo[]>

getSessionInfo(sessionId, options?): Promise<SDKSessionInfo | undefined>
getSessionMessages(sessionId, options?): Promise<SessionMessage[]>   // dir/limit/offset/includeSystemMessages
getSubagentMessages(sessionId, agentId, options?): Promise<SessionMessage[]>
listSubagents(sessionId, options?): Promise<string[]>
forkSession(sessionId, { dir?, upToMessageId?, title? }): Promise<{ sessionId: string }>
renameSession(sessionId, title, options?): Promise<void>
tagSession(sessionId, tag | null, options?): Promise<void>
deleteSession(sessionId, options?): Promise<void>
importSessionToStore(sessionId, store, options?): Promise<void>
resolveSettings(opts?): Promise<ResolvedSettings>
```
**[types]** — signatures at `sdk.d.ts` lines 954, 729, 759, 796, 1009, 700, 2598, 6871, 530, 857, 2654.

```typescript
type SDKSessionInfo = {
  sessionId: string; summary: string; lastModified: number;
  fileSize?: number; customTitle?: string; firstPrompt?: string;
  gitBranch?: string; cwd?: string; tag?: string; createdAt?: number;
}

type SessionMessage = {
  type: 'user' | 'assistant' | 'system';
  uuid: string; session_id: string; message: unknown;
  parent_tool_use_id: string | null;
  parent_agent_id: string | null;   // null for depth-1 subagents and the main session
}
```

Note `forkSession()` **the function** (offline transcript copy with UUID remapping, returns a
new resumable id) is different from `forkSession` **the option** (fork-on-resume). The function
supports `upToMessageId` for branching mid-conversation. Forked sessions start **without undo
history** **[types]**.

**End-to-end lifecycle verified live** **[observed]** — a session was created, inspected
offline, forked, and the fork resumed with context intact:

```
turn1 result: success   session: fb0666f2-87c4-41e1-ac62-643569202aaf

getSessionInfo -> {"sessionId":"fb0666f2-…","summary":"Alpha","lastModified":1785499914883,
                   "fileSize":5221,"customTitle":"Alpha",
                   "firstPrompt":"Reply with the single word: alpha",
                   "gitBranch":"HEAD","cwd":"…/sdkprobe","createdAt":1785499909486}
getSessionMessages -> n=3   (first entry is the user message, with uuid + parent_tool_use_id)
forkSession       -> {"sessionId":"fcc66674-b8bd-459d-aacb-679b1b0680bb"}

resume of fork    -> resumed session_id=fcc66674-…   result: success | "alpha"
```

Two things this confirms: the fork gets a **new** session id, and resuming it **preserves prior
conversational context** (the model correctly recalled "alpha" without being told). Also note
`getSessionInfo` populated `customTitle`/`summary` automatically ("Alpha") — that auto-titling
is the background Haiku call that shows up in `modelUsage` (§2.6).

### 5.4 External transcript mirroring (`@alpha`)

`Options.sessionStore` dual-writes transcript entries to your own store while still writing
locally; `sessionStoreFlush: 'batched' | 'eager'` tunes aggressiveness, `loadTimeoutMs`
(default 60 000) bounds resume materialisation. **Cannot be combined with
`persistSession: false`** — the mirror hook fires only after a successful local write
**[types]**. `InMemorySessionStore` is exported for testing.

---

## 6. Subagents

### 6.1 Defining subagents programmatically

`Options.agents?: Record<string, AgentDefinition>` **[types]**:

```typescript
type AgentDefinition = {
  description: string;              // when to use this agent
  prompt: string;                   // its system prompt
  tools?: string[];                 // omit ⇒ inherit all parent tools
  disallowedTools?: string[];       // supports mcp__server / mcp__server__* / mcp__* specs
  model?: string;                   // alias ('opus','sonnet','haiku','fable') or full id, or 'inherit'
  mcpServers?: AgentMcpServerSpec[];
  skills?: string[];                // preloaded into agent context
  initialPrompt?: string;           // auto-submitted first turn when used as main-thread agent
  maxTurns?: number;
  background?: boolean;             // fire-and-forget background task
  memory?: 'user' | 'project' | 'local';
  effort?: 'low'|'medium'|'high'|'xhigh'|'max' | number;
  permissionMode?: PermissionMode;
  observer?: string;                // agent type auto-spawned as read-only observer
  observerMessage?: string;
  criticalSystemReminder_EXPERIMENTAL?: string;
}                                                            // sdk.d.ts:38
```

`Options.agent?: string` applies an agent definition to the **main thread** instead
(equivalent to the `--agent` CLI flag), inheriting its prompt, tools, and model **[types]**.

`query.supportedAgents()` returns the live list as `AgentInfo[]` (`{name, description, model?}`).
Observed on this machine: `claude`, `Explore`, `general-purpose`, `Plan`, `statusline-setup`
**[observed]**.

### 6.2 How subagent activity appears in the stream

I ran a real subagent delegation with a programmatic `echoer` agent and
`forwardSubagentText: true`. The **complete observed sequence** **[observed]**:

```
assistant | TOOL_USE Agent parent_tool_use_id=null
          {"description":"Echo hello greeting","prompt":"say hello",
           "subagent_type":"echoer","run_in_background":false}

system/task_started | {"task_id":"ab44e721c9bbe7180",
   "tool_use_id":"toolu_013JRfytVZe33MQ2fAKcgxYa",
   "description":"Echo hello greeting","subagent_type":"echoer",
   "task_type":"local_agent","prompt":"say hello", "uuid":…, "session_id":…}

assistant | TEXT parent_tool_use_id=toolu_013JRfytVZe33MQ2fAKcgxYa
                 subagent_type=echoer | "Hello!"

system/task_updated | {"task_id":"ab44e721c9bbe7180",
   "patch":{"status":"completed","end_time":1785499464910}}

system/task_notification | {"task_id":"ab44e721c9bbe7180",
   "tool_use_id":"toolu_013JRfytVZe33MQ2fAKcgxYa","status":"completed",
   "output_file":"…/<sessionId>/tasks/ab44e721c9bbe7180.output",
   "summary":"Hello!","usage":{…}}

user | TOOL_RESULT parent=null  [{"type":"text","text":"Hello!"}, {"type":"text","text":"agentId: …"}]
assistant | TEXT parent_tool_use_id=null | "The echoer agent responded with: **\"Hello!\"**"
result/success
```

**The correlation model** (this is the key thing to get right):

- The tool is named **`Agent`** — renamed from `Task` in Claude Code **v2.1.63**. ⚠️ **Match
  both names.** The old name `Task` still appears in the `system/init` `tools` list and in
  `result.permission_denials[].tool_name` **[docs]**, so a wrapper keying only on `Agent` will
  miss denials and mis-render the available-tools list. `input.subagent_type` names the agent.
- **Nesting depth is capped at 1 as of SDK 0.3.217** (reduced from 5) **[docs]** — a subagent
  you define cannot spawn further subagents by default. Design orchestration as one level of
  fan-out from the main thread.
- **`parent_tool_use_id` is the join key.** Any message with `parent_tool_use_id === <the Agent
  tool_use id>` belongs to that subagent. Main-thread messages have `parent_tool_use_id: null`.
- Subagent messages additionally carry `subagent_type` and `task_description`.
- `task_id` (from `task_started`) is a **different** identifier from `tool_use_id`; both are
  provided on the task events so you can bridge them. `stopTask()` takes the `task_id`.

**`forwardSubagentText` is required for a nested transcript.** Default is `false`, in which case
"only tool_use/tool_result blocks from subagents are emitted (enough for a heartbeat counter)"
**[types]**. Set it to `true` to receive subagent text and thinking.

Related controls:
- `agentProgressSummaries: true` → periodic AI-generated `summary` on `task_progress` events
  (~30 s cadence, forked from the subagent's own context so cost is minimal) **[types]**.
- `SDKToolProgressMessage` carries `subagent_type`, `task_id`, `elapsed_time_seconds`,
  `heartbeat?`, and a `subagent_retry` block (`attempt`, `max_retries`, `error_category`).
- `SDKBackgroundTasksChangedMessage` is a **level** signal with **REPLACE semantics** — swap
  your whole set for its `tasks[]` payload rather than pairing start/stop edges. It is
  per-process, so reset to empty whenever the CLI restarts **[types]**.
- Hooks `SubagentStart` / `SubagentStop` / `TaskCreated` / `TaskCompleted` mirror the lifecycle.
- Offline: `listSubagents(sessionId)` + `getSubagentMessages(sessionId, agentId)`.

---

## 7. Modes and controls

### 7.1 `Query` control methods

All are **control requests** and, per the interface doc, "only supported when streaming
input/output is used" **[types]** (see §9.4 for what that means in practice).

| Method | Notes |
| --- | --- |
| `interrupt()` | → `SDKControlInterruptResponse \| undefined`. With `interrupt_receipt_v1`, returns `still_queued: string[]` — uuids of queued async messages that **will still run**. Older CLIs resolve `undefined`. |
| `setPermissionMode(mode)` | Mid-session mode change. |
| `setModel(model?)` | `undefined` restores the default. |
| `setMaxThinkingTokens(n \| null, display?)` | **Deprecated** — use `Options.thinking`. On Opus 4.6 it degrades to on/off. |
| `applyFlagSettings(settings)` | Merge into the flag settings layer mid-session. Shallow-merges top-level keys; `null` clears a key. `effortLevel` here also accepts `'max'` (session-scoped, never persisted). |
| `setMcpPermissionModeOverride(server, 'default'\|'auto'\|null)` | **Tighten-only** — can never widen privilege. |
| `initializationResult()` | Cached first-connect `SDKControlInitializeResponse`. |
| `reinitialize()` | Forces a **fresh** init; redelivers in-flight `can_use_tool`/`request_user_dialog` requests after a transport gap. Callbacks must be idempotent per `request_id`. |
| `supportedCommands()` / `supportedModels()` / `supportedAgents()` | `SlashCommand[]` / `ModelInfo[]` / `AgentInfo[]`. |
| `mcpServerStatus()` | `McpServerStatus[]`. |
| `getContextUsage()` | Context-window breakdown by category. |
| `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET()` | `/usage` data incl. plan rate limits. **Name will change** — do not depend on it. |
| `accountInfo()` | `AccountInfo` — the auth preflight (§1.6). |
| `readFile(path, {maxBytes?, encoding?})` | Gated by Read permissions; `null` on denial. Default cap 1 MB. |
| `rewindFiles(userMessageId, {dryRun?})` | Requires `enableFileCheckpointing: true`. |
| `seedReadState(path, mtime)` | Tell the CLI a file was already Read (avoids "file not read yet" after a snip). |
| `reloadPlugins()` / `reloadSkills()` | Refresh from disk. |
| `reconnectMcpServer(name)` / `toggleMcpServer(name, enabled)` | Throw on failure. |
| `setMcpServers(record)` | Replace the dynamic MCP set. **Plugin-owned servers are exempt** — `setMcpServers({})` does **not** guarantee zero MCP surface. |
| `streamInput(stream)` | Push an additional `AsyncIterable<SDKUserMessage>`. |
| `stopTask(taskId)` | Emits a `task_notification` with `status:'stopped'`. |
| `backgroundTasks(toolUseId?)` | Background in-flight tasks (the Ctrl+B equivalent). |
| `close()` | Terminate the subprocess and clean up. |

Live-verified in one session: `accountInfo()`, `getContextUsage()`, `supportedModels()`,
`supportedAgents()` all returned correctly **[observed]**. `supportedModels()` returned
`default, opus[1m], claude-fable-5[1m], sonnet, haiku`.

Mutating controls verified in streaming-input mode **[observed]**:

```
setPermissionMode('acceptEdits')  -> OK
interrupt()                       -> {"still_queued":[]}
setModel('sonnet')                -> OK
```

The `interrupt()` return confirms the `interrupt_receipt_v1` contract: on a CLI advertising
that capability you get a **receipt object**, not `undefined`. An empty `still_queued` means no
async user messages survived. **Do not treat a resolved `interrupt()` as "everything stopped"**
without checking that array.

### 7.2 Model, thinking, and effort

```typescript
type ThinkingConfig =
  | { type: 'adaptive'; display?: 'summarized' | 'omitted' }   // default on supporting models
  | { type: 'enabled'; budgetTokens: number }
  | { type: 'disabled' };

type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
```
`effort` "works with adaptive thinking to guide thinking depth"; `high` is described as the
default, `xhigh` as Fable 5 / Opus 4.7+ / Sonnet 5, `max` as Fable 5 / Opus 4.6+ / Sonnet 4.6+
**[types]**.

`ModelInfo` lets you build a capability-aware model picker without hardcoding **[types]**:
`{ value, resolvedModel?, displayName, description, supportsEffort?, supportedEffortLevels?,
supportsAdaptiveThinking?, supportsFastMode?, supportsAutoMode? }`.

Other budget controls: `maxTurns`, `maxBudgetUsd` (→ `error_max_budget_usd` result),
`taskBudget: {total}` (`@alpha`; makes the model aware of its remaining token budget so it can
pace itself), `fallbackModel` (comma-separated list; the primary is retried each user turn).

### 7.3 MCP passthrough

```typescript
type McpServerConfig =
  | { type?: 'stdio'; command: string; args?: string[]; env?: Record<string,string>;
      timeout?: number; alwaysLoad?: boolean }
  | { type: 'sse';  url: string; headers?: …; tools?: McpServerToolPolicy[]; timeout?: …; alwaysLoad?: … }
  | { type: 'http'; url: string; headers?: …; tools?: McpServerToolPolicy[]; timeout?: …; alwaysLoad?: … }
  | McpSdkServerConfigWithInstance;   // { type:'sdk'; name; instance: McpServer } — in-process
                                                     // sdk.d.ts:1068  [types]
```

In-process servers avoid a subprocess entirely:
```typescript
const server = createSdkMcpServer({
  name: 'my-tools', version: '1.0.0', instructions: '…', alwaysLoad: false,
  tools: [ tool('search', 'Search the web', { query: z.string() },
                async ({ query }) => ({ content: [{ type: 'text', text: `…${query}` }] }),
                { annotations: { readOnlyHint: true }, searchHint: '…', alwaysLoad: true }) ],
})
```
`tool()` takes a **Zod raw shape** (peer dep `zod@^4`); peer deps also include
`@modelcontextprotocol/sdk@^1.29.0` and `@anthropic-ai/sdk@>=0.93.0` **[types, package.json]**.

`alwaysLoad: true` forces tools into the prompt instead of deferring them behind tool search,
**and blocks startup** until connected (capped at 5 s) **[types]**. `strictMcpConfig: true`
ignores every other MCP source (`.mcp.json`, user settings, plugins, agent frontmatter).

### 7.4 Structured outputs — verified working

```typescript
outputFormat: {
  type: 'json_schema',
  schema: { type: 'object',
            properties: { city: {type:'string'}, population: {type:'number'} },
            required: ['city','population'], additionalProperties: false },
}
```
Live result **[observed]**:
```
result.subtype        = success
result.result         = "{\"city\":\"Paris\",\"population\":2161000}"
result.structured_output = {"city":"Paris","population":2161000}
```

So: **`result` is the JSON *string*, `structured_output` is the *parsed object*.** Read
`structured_output`. Note the failure mode has its own result subtype,
`error_max_structured_output_retries`, and `SDKResultError` has **no** `structured_output`
field — handle that branch explicitly.

### 7.5 Other notable controls

`enableFileCheckpointing` (enables `rewindFiles`), `sandbox: SandboxSettings` (note:
filesystem/network restrictions come from *permission rules*, not sandbox settings; with
`enabled:true` passed via this option `failIfUnavailable` **defaults to true**),
`plugins: SdkPluginConfig[]` (local only, `skipMcpDiscovery` option),
`skills: string[] | 'all'` (a **context filter, not a sandbox** — unlisted skill files remain
readable via Read/Bash, so never store secrets in them), `toolAliases` (single-hop redirect of
model-emitted tool names, e.g. `{ Bash: 'mcp__workspace__bash' }`), `toolConfig.askUserQuestion.previewFormat: 'markdown'|'html'`,
`promptSuggestions`, `betas: ['context-1m-2025-08-07']`, `onElicitation`, `onUserDialog` +
`supportedDialogKinds` (**fails closed** — a dialog kind not declared is never emitted).

---

## 8. Auth and install detection

### 8.1 Which CLI am I running?

```typescript
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)

function resolveBundledCli(): string | null {
  const PKG = '@anthropic-ai/claude-agent-sdk'
  const { platform, arch } = process
  const ext = platform === 'win32' ? '.exe' : ''
  const preferMusl = platform === 'linux' &&
    (process.report?.getReport() as any)?.header?.glibcVersionRuntime === undefined
  const cands =
    platform === 'android' ? [`${PKG}-linux-${arch}-android`]
    : platform === 'linux' ? (preferMusl ? [`${PKG}-linux-${arch}-musl`, `${PKG}-linux-${arch}`]
                                         : [`${PKG}-linux-${arch}`, `${PKG}-linux-${arch}-musl`])
    : [`${PKG}-${platform}-${arch}`]
  for (const c of cands) {
    try { return require.resolve(`${c}/claude${ext}`) } catch {}
  }
  return null
}
```
Mirrors the SDK's own `FU()` **[runtime]**. Compare against a system CLI via `which claude` +
`claude --version`. The bundled version is also readable statically from the package's
`manifest.json` (`version`, `commit`, per-platform `checksum`/`size`) and from
`package.json.claudeCodeVersion` — **no subprocess needed** **[types/observed]**.

At runtime, `system/init.claude_code_version` tells you which CLI actually started
(`"2.1.220"` here) **[observed]**.

> **Version-skew note.** `manifest.json` carries `sdkCompat.testedWrapperVersions` — for
> 0.3.220 it lists 0.3.181 … 0.3.218 (plus `harnessSchema: 1`). **The bundled CLI is tested
> against a *window* of wrapper versions.** Pin the SDK exactly and treat
> `pathToClaudeCodeExecutable` pointing at an arbitrary system CLI as unsupported unless the
> versions are close. **[types + inference]**

### 8.2 Detecting logged-out state

`accountInfo()` is the reliable check (§1.6), but it requires a spawned query. Cheaper
pre-flight signals:

- macOS: Keychain item service `Claude Code-credentials` exists.
- Linux/other: `~/.claude/.credentials.json` exists.
- Any platform: env `ANTHROPIC_API_KEY` / `CLAUDE_CODE_OAUTH_TOKEN` set (→ *not* the local
  subscription).

In-stream, a logged-out session surfaces as:
- `SDKAuthStatusMessage` — `{ type: 'auth_status', isAuthenticating: boolean, output: string[],
  error?: string }` **[types]**;
- `SDKAssistantMessage.error` = `'authentication_failed'` or `'oauth_org_not_allowed'`
  (from `SDKAssistantMessageError`) **[types]**;
- a `result` with `subtype: 'error_during_execution'`.

**Caution [inference]:** I did not test a logged-out machine — this list is assembled from the
type surface, not observed. Treat the exact ordering as unverified.

### 8.3 Typed error surface

The SDK exports only **two** error classes: `AbortError` (empty subclass of `Error`) and
`DirectConnectError`. Everything else is a **plain `Error` or `ReferenceError` identified by
message string** **[types][runtime]** — there is no rich typed error hierarchy, which is a real
limitation for a wrapper.

Message shapes worth matching (verbatim from `sdk.mjs`) **[runtime]**:

| Condition | Message |
| --- | --- |
| Binary missing | `ReferenceError: Claude Code native binary not found at <p>. Please ensure Claude Code is installed via native installer or specify a valid path with options.pathToClaudeCodeExecutable.` |
| Binary present, won't launch | `Claude Code native binary at <p> exists but failed to launch. This usually means the binary does not match this system's libc — e.g. spawning a musl-linked binary on a glibc Linux host…` |
| Script path missing | `Claude Code executable not found at <p>. Is options.pathToClaudeCodeExecutable set?` |
| Non-zero exit | `Claude Code process exited with code <n>. stderr: <tail>` |
| Signal | `Claude Code process terminated by signal <sig>. stderr: <tail>` |
| Error result | `Claude Code returned an error result: <text>` |
| Aborted | `AbortError: Claude Code process aborted by user` / `Operation aborted` |
| Spawn failure | `Failed to spawn Claude Code process: <msg>` |
| Not ready | `ProcessTransport is not ready for writing` / `Cannot write to terminated process` |

Only the last ~2048 bytes of stderr are retained for the tail (`Nw = 2048`) **[runtime]**.

**Recommendation [inference]:** normalise these into your own typed error union at the adapter
boundary via message matching, and pin the SDK version so the strings don't shift under you.

---

## 9. Gotchas for wrapper implementers

### 9.1 An error result both yields *and* throws  ⚠️ highest-impact

Confirmed live **[observed]**. With `maxTurns: 4` exceeded, the generator yielded
`result/error_max_turns` **and then threw** on the next iteration:

```
RESULT error_max_turns terminal_reason max_turns
Error: Claude Code returned an error result: Reached maximum number of turns (4)
    at Hh.readMessages (…/sdk.mjs:108:21522)
```

The mechanism is in `readMessages()` **[runtime]**: an error result stashes
`lastErrorResultText`, and on stream teardown that text is re-thrown as a new `Error`,
*replacing* the original exit error.

**Therefore: always wrap `for await` in `try/catch`, and treat the error as a duplicate of the
result message you already received rather than a second, independent failure.** A naive
adapter will double-report every `maxTurns` / budget / execution error.

### 9.2 An uncaught SDK error dumps ~1.2 MB of minified source to stderr

`sdk.mjs` is a single-line 1.2 MB bundle, so Node's stack-trace source line *is* the entire
bundle. My terminal received the whole thing on one uncaught throw **[observed]**. Catch
everything at the adapter boundary; never let an SDK error reach a default handler or a log
pipeline.

### 9.3 `Options.env` replaces rather than merges — and inheriting leaks

Two failure modes, both real:

1. **Setting `env` without spreading `process.env`** strips `PATH`/`HOME` and the CLI breaks.
2. **Inheriting `process.env`** (the default) leaks the *parent* Claude Code session when your
   wrapper is itself run from Claude Code. In my own probe run the child inherited
   `CLAUDE_CODE_*` variables and loaded **49 827 tokens of MCP tools** despite
   `settingSources: []`, which pushed one trivial turn to **$0.56** **[observed]**.

**Always pass an explicitly constructed `env`** — scrub `CLAUDE_CODE_*` plus the auth vars from
§1.6. This is both a correctness and a cost issue.

### 9.4 Streaming input mode

The CLI is *always* spawned with `--input-format stream-json` **[runtime]**, so the wire is
always streaming. What varies is whether **you** keep the input side open:

- **`prompt: string`** → the SDK marks the query single-turn (`isSingleUserTurn`) and, on the
  first `result`, calls `transport.endInput()` to close stdin **[runtime]**. Control requests
  are unreliable because the process is already winding down.
- **`prompt: AsyncIterable<SDKUserMessage>`** → stdin stays open until your iterator finishes,
  which is what makes `interrupt()`, `setModel()`, `setPermissionMode()`, and the rest usable.

**For a full-fidelity wrapper, always use the AsyncIterable form**, even for one-shot prompts,
and control the lifetime yourself. The message you must yield:

```typescript
async function* input(): AsyncIterable<SDKUserMessage> {
  yield {
    type: 'user',
    session_id: '',                 // filled in by the SDK
    parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'text', text: '…' }] },
  }
  await keepOpenUntilYouAreDone()   // do NOT return early
}
```
Verified working **[observed]**. Note `SDKUserMessage.uuid`/`session_id` are optional on input
but populated on output.

The SDK also opens a bidirectional channel automatically when any of these are set
(`hasBidirectionalNeeds()`) **[runtime]**: SDK MCP servers, `hooks`, `canUseTool`,
`onElicitation`, `onUserDialog`.

Features the docs list as **unavailable** with a plain string prompt **[docs, verbatim]**:
*"Direct image attachments in messages; Dynamic message queueing; Real-time interruption;
Natural multi-turn conversations."*

> ⚠️ **Errors thrown by your input generator are masked.** *"In the TypeScript SDK, if your
> message generator throws… the stream ends with an error that reads `Claude Code process
> aborted by user` instead of the original error."* **[docs]** Catch and log inside your
> generator, or you will debug a phantom user-cancellation.

### 9.5 The default system prompt is *not* Claude Code's

`systemPrompt` defaults to **undefined**, which means a bare-bones agent — **not** the Claude
Code preset. Consequences I hit live: a model with `tools:['TodoWrite']` and an explicit
instruction to use it **never called TodoWrite**, because nothing in its prompt told it to work
that way **[observed]**.

This landed in **v0.1.0** **[docs, migration guide]**: "The Claude Code system prompt is no
longer included by default, giving you full control over agent behavior." The same release
merged the old `customSystemPrompt` + `appendSystemPrompt` fields into the single
`systemPrompt` field.

Opt in explicitly:
```typescript
systemPrompt: { type: 'preset', preset: 'claude_code' }              // full CC behaviour
systemPrompt: { type: 'preset', preset: 'claude_code', append: '…' } // …plus your rules
```

**`settingSources`, by contrast, defaults to loading everything — and this is a trap for
anyone reading older material.** The v0.1.0 release *also* stopped loading filesystem settings
by default, **but that change was reverted**. Current behaviour, per the migration guide
**[docs, verbatim]**:

> "This default was briefly changed in v0.1.0 and then reverted, so no migration action is
> needed. **Current behavior:** Omitting `settingSources` on `query()` loads user, project, and
> local filesystem settings, matching the CLI."

The shipped `.d.ts` agrees: "When omitted, all sources are loaded (matches CLI defaults). Pass
`[]` to disable filesystem settings (SDK isolation mode). Must include `'project'` to load
CLAUDE.md files." **[types]**

⚠️ Several secondary sources (including a docs summarisation I fetched during this research)
still state the reverted behaviour — "when `settingSources` is omitted the SDK does not load
any filesystem settings." **That is wrong for 0.3.220.** Verify against the `.d.ts`.

**Practical consequence for the adapter:** the two defaults pull in *opposite* directions —
you get the user's real settings, CLAUDE.md, and custom commands, but a minimal system prompt.
For a "behave like the user's local Claude Code" mode set `systemPrompt` to the preset and
leave `settingSources` alone. For a hermetic/CI mode set `settingSources: []` explicitly.

### 9.6 stderr noise and debug files

- `Options.stderr?: (data: string) => void` receives the child's stderr. It is only wired up
  when you provide the callback or set `DEBUG_CLAUDE_AGENT_SDK` **[runtime]**.
- **The SDK auto-injects `--debug-file <path>`** when you set neither `debugFile` nor
  `spawnClaudeCodeProcess` **[runtime]** — debug logs are written to disk by default. Set
  `debugFile` yourself if you care where.
- stderr is drained on a `sdk-exit-after-stderr-drained` event with a 200 ms timer, and the
  retained tail is capped at 2048 bytes **[runtime]**.
- Non-JSON stdout lines are silently skipped (`Non-JSON stdout: …` debug log) rather than
  fatal **[runtime]** — good, since it means stray CLI output won't crash the stream.

### 9.7 Partial-message assembly

Covered in §2.4. Restating the two rules that bite: **(a)** deltas and the final `assistant`
message are both delivered — replace, don't concatenate; **(b)** one API turn may produce
several `assistant` messages sharing `message.id`, each with its own `uuid` and `timestamp`,
and `timestamp` uses the *originating host's clock* so **must not** be used for ordering
**[types]**.

### 9.8 Version scheme and breaking-change posture

Latest is **0.3.220**. Releases are near-daily (54+ versions between 2025‑09 and 2026‑07
**[observed]**), so **pin exactly (`0.3.220`, no `^`)** — see the version-scheme note at the
end of this section for why the patch component is not semver-meaningful.

**Breaking changes by version**, retrieved verbatim from
[CHANGELOG.md](https://raw.githubusercontent.com/anthropics/claude-agent-sdk-typescript/main/CHANGELOG.md)
and the [migration guide](https://code.claude.com/docs/en/agent-sdk/migration-guide) **[docs]**:

**0.3.142**
- *"Removed the v2 session API (`unstable_v2_createSession`, `unstable_v2_resumeSession`,
  `unstable_v2_prompt`, `SDKSession`, `SDKSessionOptions`), deprecated since 0.2.133."*
- *"MCP servers now connect in the background by default; sessions start immediately and slow
  servers report `status: "pending"` in `init` until ready."* → **your adapter must treat
  `system/init.mcp_servers[].status === 'pending'` as normal**, not an error, and refresh via
  `mcpServerStatus()`.
- *"Headless and SDK sessions now use Task tools (`TaskCreate` / `TaskUpdate` / `TaskGet` /
  `TaskList`) instead of `TodoWrite`, deprecated since 0.2.136."* → see §4.1.

**0.3.217** — subagent nesting depth cap reduced **5 → 1**. Directly relevant to §6: an
agent you define can no longer spawn its own subagents by default.

**0.3.162** — native builds **default to Bash `find`/`grep` instead of registering the
`Grep`/`Glob` tools.** ⚠️ For a wrapper this means those searches arrive as *`Bash` calls* and
your permission UI sees `Bash`, not `Grep`. **Name `Grep`/`Glob` explicitly in `tools` or
`allowedTools` to keep them as distinct, interceptable tools.** (The `Options.tools` doc
comment corroborates this **[types]**.)

**0.3.150** — `api_retry` reports `error: 'overloaded'` for HTTP 529 instead of `'rate_limit'`.

**0.3.143** — `@anthropic-ai/sdk` and `@modelcontextprotocol/sdk` moved from `dependencies` to
`peerDependencies` — **your package must depend on them directly.**

**0.2.136** — `TodoWrite` deprecated. **0.2.133** — `unstable_v2_*` deprecated; passing
`'Skill'` in `allowedTools` deprecated in favour of `skills`.

**0.2.119** — ⚠️ **`settingSources` default silently reverted to "load everything" — this is
NOT in the CHANGELOG.** Confirmed by diffing `sdk.d.ts` across published tarballs: 0.2.118 says
*"When omitted or empty, no filesystem settings are loaded (SDK isolation mode)"*; 0.2.119 says
*"When omitted, all sources are loaded (matches CLI defaults)."* **This is the most dangerous
undocumented change for a wrapper** — code written against 0.1.x/early-0.2.x silently starts
loading the user's real settings, CLAUDE.md, and MCP connectors on upgrade. See §9.5.

**0.2.113** — *"**Breaking**: `options.env` once again replaces `process.env` for the CLI
subprocess instead of overlaying it."* (0.2.111 had briefly made it an overlay.) This dates the
behaviour §9.3 depends on — and shows it has flip-flopped, so assert it in a test.

**0.1.57** — added the `tools` option (strict allowlist; `[]` = none;
`{type:'preset',preset:'claude_code'}` = all).

**0.1.0** (the Claude Code SDK → Claude Agent SDK rename)
- `customSystemPrompt` + `appendSystemPrompt` merged into a single `systemPrompt` field.
- *"The Claude Code system prompt is no longer included by default."*
- *"Settings files (`settings.json`, `CLAUDE.md`), slash commands, and subagents are no longer
  loaded automatically."* — **reverted at 0.2.119**; see above and §9.5.
- Package renamed `@anthropic-ai/claude-code` → `@anthropic-ai/claude-agent-sdk`
  (Python: `claude-code-sdk` → `claude-agent-sdk`, `ClaudeCodeOptions` → `ClaudeAgentOptions`).

**Version-scheme confirmation.** The patch number tracks the bundled Claude Code `2.1.N`
exactly — verified across tarballs: `0.2.113`↔`2.1.113`, `0.2.141`↔`2.1.141`,
`0.3.142`↔`2.1.142`, `0.3.220`↔`2.1.220`. The minor bumped at `0.2.141 → 0.3.142` (published
one day apart) purely to signal the breaking removals, while the patch counter kept marching;
the same happened at `0.1.77 → 0.2.0`. `claudeCodeVersion` was added to `package.json` in
0.2.6 for exactly this purpose. **Conclusion: the patch component is a build counter, not a
semver patch — pin exactly.**
- Deprecated but present: `Options.maxThinkingTokens` (→ `thinking`),
  `Query.setMaxThinkingTokens` (→ `thinking`), `'Skill'` in `allowedTools` (→ `skills`),
  `ExitPlanModeInput.allowedPrompts`, `team_name` on task/teammate hook inputs **[types]**.

### 9.9 Assorted sharp edges

- **`ApiKeySource` is missing `'none'`** — the value real subscription sessions emit (§1.6).
  Widen the type in your adapter.
- **`canUseTool` is not a complete tool-call log** (§3.4) and does not see PreToolUse-hook
  denials or auto-denials (§3.5).
- **`setMcpServers({})` does not clear plugin-owned MCP servers** **[types]**.
- **`usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET()`** — the name is the warning.
- **`skills` is a context filter, not a sandbox** — files stay readable via Read/Bash.
- **`worker_shutting_down`** lands in the durable event stream, so a *resumed* session can
  replay a historical one mid-stream. Treat it as a live-tail signal only, and note its
  absence is **not** a dead-host signal **[types]**.
- **`prompt_suggestion` arrives *after* the `result` message** — you must keep iterating past
  `result` to receive it **[types]**.
- **Cost includes auxiliary models** (§2.6) — a "free" turn still bills Haiku for titling.
- **`interrupt()` does not cancel queued messages by default** — check `still_queued`, or pass
  through the `cancel_queued` path advertised by `interrupt_cancel_queued_v1`.
- **Compiled binaries (`bun build --compile`)** need `extractFromBunfs` and an explicit
  `pathToClaudeCodeExecutable`, because `require.resolve` cannot see into `$bunfs` (README).

---

## Appendix — minimal full-fidelity adapter skeleton

```typescript
import { query, type Options, type SDKMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'

const BANNED_ENV = new Set([
  'ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','CLAUDE_CODE_OAUTH_TOKEN',
  'AWS_BEARER_TOKEN_BEDROCK','ANTHROPIC_FOUNDRY_API_KEY','ANTHROPIC_FOUNDRY_AUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK','CLAUDE_CODE_USE_VERTEX','CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_GATEWAY','CLAUDE_CODE_USE_MANTLE','ANTHROPIC_BASE_URL',
])

function cleanEnv(): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (BANNED_ENV.has(k)) continue
    if (k.startsWith('CLAUDE_CODE_')) continue      // don't inherit a parent CC session
    out[k] = v
  }
  return out
}

export function startSession(opts: Partial<Options> = {}) {
  // Streaming input: keeps stdin open so control methods work (§9.4)
  let push!: (m: SDKUserMessage) => void
  let close!: () => void
  const queue: SDKUserMessage[] = []
  let waiter: (() => void) | null = null
  let closed = false
  push = (m) => { queue.push(m); waiter?.(); waiter = null }
  close = () => { closed = true; waiter?.(); waiter = null }

  async function* input(): AsyncIterable<SDKUserMessage> {
    while (!closed || queue.length) {
      if (!queue.length) { await new Promise<void>((r) => (waiter = r)); continue }
      yield queue.shift()!
    }
  }

  const q = query({
    prompt: input(),
    options: {
      env: cleanEnv(),
      systemPrompt: { type: 'preset', preset: 'claude_code' }, // §9.5
      settingSources: ['user', 'project', 'local'],            // §9.5 — needed for CLAUDE.md
      includePartialMessages: true,
      includeHookEvents: true,
      forwardSubagentText: true,                               // §6.2
      permissionMode: 'default',
      canUseTool: async (toolName, input, o) => {
        // o.title / o.displayName / o.suggestions drive the UI (§3.1)
        return { behavior: 'allow', updatedInput: input }
      },
      ...opts,
    },
  })

  async function* stream(): AsyncGenerator<SDKMessage> {
    try {
      for await (const m of q) yield m
    } catch (err) {
      // §9.1 — an error result is yielded AND thrown. Deduplicate here.
      if (!/returned an error result/.test(String((err as Error)?.message))) throw err
    }
  }

  return { query: q, stream, push, close }
}

// Auth preflight (§1.6): assert the local subscription, never an API key.
export async function assertSubscriptionAuth(q: ReturnType<typeof startSession>['query']) {
  const acct = await q.accountInfo()
  if (acct.apiProvider !== 'firstParty' || !acct.subscriptionType) {
    throw new Error(`Expected local subscription auth, got ${JSON.stringify(acct)}`)
  }
  return acct
}
```

---

## Open items / not verified

- **Logged-out behaviour** (§8.2) is derived from types, not observed — I did not log out of
  this machine.
- **`DirectConnectTransport` / `parseDirectConnectUrl` / `DirectConnectError`** are runtime
  exports but undocumented in the public docs; they appear related to the `/bridge` export and
  remote/claude.ai worker sessions. Not investigated in depth.
- **`SessionStore`** (`@alpha`) mirroring was not exercised.
- **Sandbox settings, plugins, elicitation, and `onUserDialog`** were catalogued from types but
  not run.
- **Hook coverage is partial** — only `PreToolUse` was exercised live; the other 30 events are
  documented from types.
</content>
