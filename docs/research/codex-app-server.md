# Codex App Server Protocol — Implementation Contract

**Target version:** `codex-cli 0.146.0` (binary at `/Users/choki/.bun/bin/codex`, verified `codex --version`).
**Date of research:** 2026-07-31.

## How this document was produced

The single most important discovery: **the installed binary can emit its own complete protocol
definition.** Two undocumented-in-help-text-but-present subcommands exist:

```bash
codex app-server generate-ts          --out ./ts     --experimental
codex app-server generate-json-schema --out ./schema --experimental
```

These emit ts-rs–generated TypeScript bindings and a JSON Schema bundle for the *exact installed
build*. That output (~72k lines) is the authority for everything below; every type signature quoted
here is copied verbatim from it. Claims are additionally corroborated against a live `initialize`
handshake against the running binary, and against the official docs at
<https://developers.openai.com/codex/app-server> (redirects 308 → <https://learn.chatgpt.com/docs/app-server>)
and the repo README at
<https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md>.

**Recommendation for the SDK: do not hand-write these types.** Run `generate-ts` as a build step (or
vendor its output and pin it), because the protocol surface is large (~130 client methods, ~70 server
notifications, 11 server-initiated requests) and moves fast. Hand-maintained types will drift.

Items labelled **[inference]** are my reasoning, not something a source states.

---

## 1. Spawning and speaking to it

### Command

```bash
codex app-server            # stdio is the default transport
codex app-server --stdio    # explicit, equivalent to --listen stdio://
```

`--listen` accepts `stdio://` (default), `unix://`, `unix://PATH`, `ws://IP:PORT`, or `off`
(`codex app-server --help`). For an SDK that spawns the local binary, **use stdio**; the README marks
WebSocket transport "experimental / unsupported".

Useful spawn flags, all from `codex app-server --help`:

- `-c, --config <key=value>` — override any `~/.codex/config.toml` value; dotted paths supported, value parsed as TOML.
- `--enable <FEATURE>` / `--disable <FEATURE>` — sugar for `-c features.<name>=true|false`.
- `--strict-config` — error on unrecognized config keys instead of ignoring them.
- `--analytics-default-enabled` — opt analytics *on* by default. Analytics are **off by default for app-server**; only first-party integrations (the VS Code extension) pass this. **An SDK should not pass it.**

### Transport framing — the critical gotcha

The protocol is *JSON-RPC 2.0–shaped*, one message per line (NDJSON) over stdin/stdout, but **the
`"jsonrpc": "2.0"` field is omitted on the wire in both directions.** The README states framing
"omit[s] the standard `"jsonrpc":"2.0"` header on the wire", and my live capture confirms it.

This is the single most likely thing to break an SDK built on an off-the-shelf JSON-RPC library:
strict implementations will reject every inbound message for a missing `jsonrpc` member. Write a
minimal framer instead of pulling in `json-rpc-2.0` or similar.

Verbatim first line of stdout from the live probe:

```json
{"id":1,"result":{"userAgent":"klein-kit-probe/0.146.0 (Mac OS 27.0.0; arm64) ghostty/1.3.1 (klein-kit-probe; 0.0.1)","codexHome":"/Users/choki/.codex","platformFamily":"unix","platformOs":"macos"}}
```

Note: no `jsonrpc` member. Sending `"jsonrpc":"2.0"` on *outbound* messages is accepted (my probe sent
it and was answered), so it is tolerated inbound but never produced outbound. **[inference]** The
safest posture is to send it (harmless, matches spec) and never require it on receipt.

Message shapes:

| Kind | Shape |
| --- | --- |
| Client request | `{"id": <string\|number>, "method": "...", "params": {...}}` |
| Response (ok) | `{"id": ..., "result": {...}}` |
| Response (err) | `{"id": ..., "error": {"code": <int>, "message": "...", "data": ...}}` |
| Notification | `{"method": "...", "params": {...}, "emittedAtMs": <int>}` |

`RequestId = string | number` (`ts/RequestId.ts`), so an SDK may use either; integers are simplest.

**Second framing gotcha:** server notifications carry a non-JSON-RPC extra top-level member,
`emittedAtMs`. From `ServerNotificationEnvelope.ts`:

> `emitted_at_ms` records when app-server emitted the notification, before it is fanned out to
> individual connections. Optional so clients can decode notifications from older app-server
> versions. Current app-server versions always populate it.

A strict JSON-RPC validator will also reject on this unknown member. It is genuinely useful — it is
the emission timestamp *before* fan-out, so it is the right clock for ordering across connections.

### Initialization handshake

Mandatory, and enforced: the server rejects any request issued before `initialize`, and returns an
"Already initialized" error on a repeated `initialize` on the same connection (README).

```jsonc
// 1. client → server
{"id":1,"method":"initialize","params":{
  "clientInfo":{"name":"klein-kit","title":"Klein Kit","version":"0.1.0"},
  "capabilities":{"experimentalApi":true,"requestAttestation":false}
}}

// 2. server → client
{"id":1,"result":{
  "userAgent":"klein-kit/0.146.0 (Mac OS 27.0.0; arm64) ghostty/1.3.1 (klein-kit; 0.1.0)",
  "codexHome":"/Users/choki/.codex",
  "platformFamily":"unix",
  "platformOs":"macos"
}}

// 3. client → server (notification, no id)
{"method":"initialized"}
```

Types (`InitializeParams.ts`, `InitializeCapabilities.ts`, `ClientInfo.ts`, `InitializeResponse.ts`):

```ts
type InitializeParams = { clientInfo: ClientInfo, capabilities: InitializeCapabilities | null }
type ClientInfo = { name: string, title: string | null, version: string }

type InitializeCapabilities = {
  experimentalApi: boolean,              // opt into experimental methods AND fields
  requestAttestation: boolean,           // opt into `attestation/generate` server requests
  mcpServerOpenaiFormElicitation?: boolean,
  optOutNotificationMethods?: Array<string> | null,  // exact method names to suppress, e.g. "thread/started"
}

type InitializeResponse = {
  userAgent: string,
  codexHome: AbsolutePathBuf,   // absolute path to server's $CODEX_HOME
  platformFamily: string,       // "unix" | "windows"
  platformOs: string,           // "macos" | "linux" | "windows"
}
```

`ClientNotification` has exactly one variant — `{"method":"initialized"}` — so that is the entire
client-notification surface.

### Version negotiation — there isn't one

**There is no `protocolVersion` field anywhere in the handshake.** Unlike MCP, `initialize` carries no
version number and the response returns none. Negotiation is capability-based (`experimentalApi`) plus
out-of-band version sniffing.

Practical consequences for an SDK:

- Get the CLI version from `codex --version` (prints `codex-cli 0.146.0`) before spawning, and gate features on it.
- `InitializeResponse.userAgent` embeds the server version (`.../0.146.0 (...)`) and can be parsed as a cross-check. **[inference]** — the field is documented as a user-agent string, not as a version-negotiation channel, but it is the only version signal on the wire.
- `codex app-server daemon version` "Print[s] local CLI and running app-server versions as JSON" (`--help`) but only works against a *running managed daemon*; against a cold machine it fails: `Error: failed to connect to /Users/choki/.codex/app-server-control/app-server-control.sock`. Not usable as a general version probe.

**`experimentalApi: true` changes the schema, not just the method list.** The generator flag is
`--experimental` and its help says "Include experimental methods **and fields**". So opting in adds
fields to otherwise-stable types. **[inference]** For a fidelity-focused SDK, set
`experimentalApi: true` and generate types with `--experimental`, but keep the two in lockstep —
generating with `--experimental` while initializing without it (or vice versa) yields types that do
not match the wire.

### Optional: daemon and proxy

`codex app-server daemon {bootstrap,start,restart,stop,version,enable-remote-control,disable-remote-control}`
manages a long-lived shared server; `codex app-server proxy [--sock PATH]` proxies stdio bytes to that
daemon's control socket. **[inference]** For a spawn-per-client SDK this is unnecessary complexity —
spawn `codex app-server --stdio` directly and own the process lifetime. The daemon exists for
SSH/remote-control scenarios.

---

## 2. Request and notification taxonomy

### 2.1 Client → server requests

The complete `ClientRequest` union (`ts/ClientRequest.ts`), grouped. This is the full list — ~130
methods.

**Thread lifecycle**
`thread/start`, `thread/resume`, `thread/fork`, `thread/archive`, `thread/unarchive`, `thread/delete`,
`thread/unsubscribe`, `thread/read`, `thread/list`, `thread/loaded/list`, `thread/search`,
`thread/searchOccurrences`, `thread/turns/list`, `thread/items/list`, `thread/inject_items`,
`thread/rollback` *(deprecated)*, `thread/compact/start`, `thread/name/set`, `thread/metadata/update`,
`thread/settings/update`, `thread/memoryMode/set`, `memory/reset`, `thread/shellCommand`,
`thread/approveGuardianDeniedAction`, `thread/increment_elicitation`, `thread/decrement_elicitation`,
`thread/goal/{set,get,clear}`, `thread/backgroundTerminals/{list,clean,terminate}`

**Turn lifecycle**
`turn/start`, `turn/steer`, `turn/interrupt`

**Review**
`review/start`

**Realtime (voice)**
`thread/realtime/{start,appendAudio,appendText,appendSpeech,stop,listVoices}`

**Models / capabilities / modes**
`model/list`, `modelProvider/capabilities/read`, `collaborationMode/list`, `permissionProfile/list`,
`experimentalFeature/list`, `experimentalFeature/enablement/set`

**Account & auth**
`account/read`, `account/login/start`, `account/login/cancel`, `account/logout`,
`account/rateLimits/read`, `account/rateLimitResetCredit/consume`, `account/usage/read`,
`account/workspaceMessages/read`, `account/sendAddCreditsNudgeEmail`, `getAuthStatus` *(legacy)*

**MCP**
`mcpServerStatus/list`, `mcpServer/tool/call`, `mcpServer/resource/read`, `mcpServer/oauth/login`,
`config/mcpServer/reload`

**Skills / hooks / plugins / apps**
`skills/list`, `skills/config/write`, `skills/extraRoots/set`, `hooks/list`,
`plugin/{list,installed,read,install,uninstall,skill/read}`,
`plugin/share/{save,updateTargets,list,checkout,delete}`,
`marketplace/{add,remove,upgrade}`, `app/{read,list,installed}`

**Direct execution (outside the agent loop)**
`command/exec`, `command/exec/{write,terminate,resize}`,
`process/{spawn,writeStdin,kill,resizePty}`

**Filesystem**
`fs/{readFile,writeFile,createDirectory,getMetadata,readDirectory,remove,copy,watch,unwatch}`

**Config**
`config/read`, `config/value/write`, `config/batchWrite`, `configRequirements/read`

**Environments**
`environment/{add,info,status}`

**Misc**
`fuzzyFileSearch`, `fuzzyFileSearch/{sessionStart,sessionUpdate,sessionStop}`,
`getConversationSummary` *(legacy)*, `gitDiffToRemote`, `feedback/upload`,
`windowsSandbox/{setupStart,readiness}`, `externalAgentConfig/{detect,import,...}`,
`remoteControl/*`, `mock/experimentalMethod` *(test-only)*

### 2.2 Server → client requests (server-initiated, expect a response)

Complete `ServerRequest` union (`ts/ServerRequest.ts`) — 11 methods. **An SDK must answer all of
these or the agent will hang.**

| Method | Params type | Purpose |
| --- | --- | --- |
| `item/commandExecution/requestApproval` | `CommandExecutionRequestApprovalParams` | Approve a shell command |
| `item/fileChange/requestApproval` | `FileChangeRequestApprovalParams` | Approve a patch |
| `item/permissions/requestApproval` | `PermissionsRequestApprovalParams` | Approve a permissions escalation |
| `item/tool/requestUserInput` | `ToolRequestUserInputParams` | Agent asks the user a structured question |
| `item/tool/call` | `DynamicToolCallParams` | Server invokes a client-registered dynamic tool |
| `mcpServer/elicitation/request` | `McpServerElicitationRequestParams` | Downstream MCP server elicitation |
| `account/chatgptAuthTokens/refresh` | `ChatgptAuthTokensRefreshParams` | Ask client to refresh ChatGPT tokens |
| `attestation/generate` | `AttestationGenerateParams` | Only if `requestAttestation: true` |
| `currentTime/read` | `CurrentTimeReadParams` | Ask client for wall-clock time |
| `applyPatchApproval` | `ApplyPatchApprovalParams` | **Legacy v1** patch approval |
| `execCommandApproval` | `ExecCommandApprovalParams` | **Legacy v1** exec approval |

The last two are the v1 conversation-era approvals and are covered in §3.4.

### 2.3 Server → client notifications

Complete `ServerNotification` union — ~70 methods. Every one carries `emittedAtMs`.

**Thread lifecycle:** `thread/started`, `thread/status/changed`, `thread/closed`, `thread/archived`,
`thread/unarchived`, `thread/deleted`, `thread/name/updated`, `thread/settings/updated`,
`thread/goal/updated`, `thread/goal/cleared`, `thread/compacted` *(deprecated)*,
`thread/environment/connected`, `thread/environment/disconnected`, `thread/tokenUsage/updated`

**Turn lifecycle:** `turn/started`, `turn/completed`, `turn/diff/updated`, `turn/plan/updated`,
`turn/moderationMetadata`

**Item lifecycle & streaming:** `item/started`, `item/completed`, `item/agentMessage/delta`,
`item/reasoning/textDelta`, `item/reasoning/summaryTextDelta`, `item/reasoning/summaryPartAdded`,
`item/plan/delta`, `item/commandExecution/outputDelta`, `item/commandExecution/terminalInteraction`,
`item/fileChange/outputDelta`, `item/fileChange/patchUpdated`, `item/mcpToolCall/progress`,
`item/autoApprovalReview/started`, `item/autoApprovalReview/completed`

**Raw passthrough:** `rawResponseItem/completed`, `rawResponse/completed` (only when
`experimentalRawEvents: true`)

**Account:** `account/updated`, `account/rateLimits/updated`, `account/login/completed`

**Direct exec:** `command/exec/outputDelta`, `process/outputDelta`, `process/exited`

**MCP / plugins / skills:** `mcpServer/startupStatus/updated`, `mcpServer/oauthLogin/completed`,
`skills/changed`, `app/list/updated`, `hook/started`, `hook/completed`

**Model:** `model/rerouted`, `model/verification`, `model/safetyBuffering/updated`

**Diagnostics:** `error`, `warning`, `guardianWarning`, `configWarning`, `deprecationNotice`,
`serverRequest/resolved`, `fs/changed`, `windows/worldWritableWarning`,
`windowsSandbox/setupCompleted`

**Realtime:** `thread/realtime/{started,itemAdded,transcript/delta,transcript/done,outputAudio/delta,sdp,error,closed}`

**Fuzzy search:** `fuzzyFileSearch/sessionUpdated`, `fuzzyFileSearch/sessionCompleted`

**Remote control / import:** `remoteControl/status/changed`,
`externalAgentConfig/import/{progress,completed}`

### 2.4 The item model — where full fidelity lives

Everything the agent produces is a `ThreadItem`, an internally-tagged union on `type`
(`v2/ThreadItem.ts`). **This is the type an SDK must not flatten.** Full variant list:

```ts
type ThreadItem =
  | { type: "userMessage", id, clientId: string | null, content: Array<UserInput> }
  | { type: "hookPrompt", id, fragments: Array<HookPromptFragment> }
  | { type: "agentMessage", id, text: string, phase: MessagePhase | null,
      memoryCitation: MemoryCitation | null }
  | { type: "plan", id, text: string }
  | { type: "reasoning", id, summary: Array<string>, content: Array<string> }
  | { type: "commandExecution", id,
      pluginId: string | null, scriptPath: string | null,
      command: string, cwd: LegacyAppPathString, processId: string | null,
      source: CommandExecutionSource, status: CommandExecutionStatus,
      commandActions: Array<CommandAction>,
      aggregatedOutput: string | null, exitCode: number | null, durationMs: number | null }
  | { type: "fileChange", id, changes: Array<FileUpdateChange>, status: PatchApplyStatus }
  | { type: "mcpToolCall", id, server: string, tool: string, status: McpToolCallStatus,
      arguments: JsonValue, appContext: McpToolCallAppContext | null,
      mcpAppResourceUri?: string /* deprecated, use appContext.resourceUri */,
      pluginId: string | null, result: McpToolCallResult | null,
      error: McpToolCallError | null, durationMs: number | null }
  | { type: "dynamicToolCall", id, namespace: string | null, tool: string, arguments: JsonValue,
      status: DynamicToolCallStatus, contentItems: ... | null,
      success: boolean | null, durationMs: number | null }
  | { type: "collabAgentToolCall", id, tool: CollabAgentTool, status: CollabAgentToolCallStatus,
      senderThreadId: string, receiverThreadIds: Array<string>, prompt: string | null,
      model: string | null, reasoningEffort: ReasoningEffort | null,
      agentsStates: { [threadId: string]: CollabAgentState } }
  | { type: "subAgentActivity", id, kind: SubAgentActivityKind,
      agentThreadId: string, agentPath: string }
  | ({ type: "webSearch" } & WebSearchItem)
  | { type: "imageView", id, path: LegacyAppPathString }
  | ({ type: "sleep" } & SleepItem)
  | ({ type: "imageGeneration" } & ImageGenerationItem)
  | { type: "enteredReviewMode", id, review: string }
  | { type: "exitedReviewMode", id, review: string }
  | { type: "contextCompaction", id }
```

**Watch the four `&`-intersection variants** (`webSearch`, `sleep`, `imageGeneration`, and note
`fileChange`/`plan` are plain). `webSearch`, `sleep`, and `imageGeneration` splice their fields in from
a separate type rather than declaring them inline, so a naive codegen that only reads the inline object
literal will silently drop `query`, `action`, `results`, `durationMs`, etc.

```ts
type WebSearchItem = { id: string, query: string, action: WebSearchAction | null,
                       results: Array<JsonValue> | null }   // opaque JSON by design
type WebSearchAction = { type: "search", query: string | null, queries: Array<string> | null }
                     | { type: "openPage", url: string | null }
                     | { type: "findInPage", url: string | null, pattern: string | null }
                     | { type: "other" }
type SleepItem = { id: string, durationMs: number }          // from the interruptible clock.sleep tool
type ImageGenerationItem = { id: string, status: string, revisedPrompt: string | null,
                             result: string, savedPath?: AbsolutePathBuf }
```

`WebSearchItem.results` is deliberately `Array<JsonValue>` — the comment says results "stay as opaque
JSON at the extension/app-server boundary so new result fields and result types can pass through
without a Codex release." **An SDK should preserve it verbatim, not parse it.** Same reasoning applies
to `McpToolCallResult.content` / `structuredContent` / `_meta`.

Supporting enums:

```ts
type CommandExecutionStatus = "inProgress" | "completed" | "failed" | "declined"
type CommandExecutionSource = "agent" | "userShell" | "unifiedExecStartup" | "unifiedExecInteraction"
type PatchApplyStatus       = "inProgress" | "completed" | "failed" | "declined"
type McpToolCallStatus      = "inProgress" | "completed" | "failed"

type FileUpdateChange = { path: string, kind: PatchChangeKind, diff: string }
type PatchChangeKind  = { type: "add" } | { type: "delete" }
                      | { type: "update", move_path: string | null }   // snake_case! see §9

type CommandAction = { type: "read", command: string, name: string, path: AbsolutePathBuf }
                   | { type: "listFiles", command: string, path: string | null }
                   | { type: "search", command: string, query: string | null, path: string | null }
                   | { type: "unknown", command: string }
```

`CommandAction` is a best-effort parse of a shell command into intent — a single command may pipe
several together, hence the array. Useful for rendering "Read `foo.ts`" instead of raw shell.

### 2.5 Streaming lifecycle

An item's life is: `item/started` → zero or more typed delta notifications → `item/completed`. The
envelopes:

```ts
type ItemStartedNotification   = { item: ThreadItem, threadId, turnId, startedAtMs: number }
type ItemCompletedNotification = { item: ThreadItem, threadId, turnId, completedAtMs: number }
```

Both carry the **whole item**, so `item/completed` alone is sufficient to build final state — deltas
are a latency optimization, not the source of truth. **[inference]** For a "wait for result" API path,
ignore deltas entirely and read `item/completed` + `turn/completed`; for a streaming UI, apply deltas
and reconcile against `item/completed`.

Delta payloads, all keyed by `(threadId, turnId, itemId)`:

```ts
type AgentMessageDeltaNotification            = { threadId, turnId, itemId, delta: string }
type ReasoningTextDeltaNotification           = { threadId, turnId, itemId, delta, contentIndex: number }
type ReasoningSummaryTextDeltaNotification    = { threadId, turnId, itemId, delta, summaryIndex: number }
type CommandExecutionOutputDeltaNotification  = { threadId, turnId, itemId, delta: string }
type PlanDeltaNotification                    = { threadId, turnId, itemId, delta: string }
type FileChangePatchUpdatedNotification       = { threadId, turnId, itemId, changes: Array<FileUpdateChange> }
type McpToolCallProgressNotification          = { threadId, turnId, itemId, message: string }
```

Two indexing subtleties: reasoning has **two independent delta streams** — raw text (`contentIndex`,
maps to `ThreadItem.reasoning.content[]`) and summary (`summaryIndex`, maps to `.summary[]`). They must
be accumulated into separate arrays; concatenating them into one string loses the model's structure.

**`item/plan/delta` is explicitly not accumulable.** Its doc comment:

> EXPERIMENTAL - proposed plan streaming deltas for plan items. Clients should not assume concatenated
> deltas match the completed plan item content.

So render plan deltas as ephemeral progress, then replace wholesale with `item/completed`.

### 2.6 Plan / todo updates

Two distinct mechanisms, easy to conflate:

- **`item/plan/delta` + `plan` item** — the model's free-text plan prose.
- **`turn/plan/updated`** — the structured todo list:

```ts
type TurnPlanUpdatedNotification = { threadId, turnId, explanation: string | null,
                                     plan: Array<TurnPlanStep> }
type TurnPlanStep       = { step: string, status: TurnPlanStepStatus }
type TurnPlanStepStatus = "pending" | "inProgress" | "completed"
```

`turn/plan/updated` is the todo-list equivalent and sends the **full list each time** (not a delta), so
replace rather than merge.

### 2.7 Turn-level diff

```ts
// Notification that the turn-level unified diff has changed.
// Contains the latest aggregated diff across all file changes in the turn.
type TurnDiffUpdatedNotification = { threadId, turnId, diff: string }
```

A ready-made aggregated unified diff for the whole turn — cheaper than stitching `fileChange` items.

### 2.8 Token usage and context

```ts
type ThreadTokenUsageUpdatedNotification = { threadId, turnId, tokenUsage: ThreadTokenUsage }
type ThreadTokenUsage = { total: TokenUsageBreakdown, last: TokenUsageBreakdown,
                          modelContextWindow: number | null }
type TokenUsageBreakdown = { totalTokens, inputTokens, cachedInputTokens,
                             cacheWriteInputTokens, outputTokens, reasoningOutputTokens: number }
```

`total` is cumulative for the thread; `last` is the most recent request. Context-usage percentage is
`total.totalTokens / modelContextWindow` **[inference]** — no percentage field is provided.

### 2.9 Rate limits

Read on demand via `account/rateLimits/read`, and pushed via `account/rateLimits/updated`:

```ts
type RateLimitSnapshot = {
  limitId: string | null, limitName: string | null,
  primary: RateLimitWindow | null, secondary: RateLimitWindow | null,
  credits: CreditsSnapshot | null,
  individualLimit: SpendControlLimitSnapshot | null,
  spendControlReached: boolean | null,   // null = unavailable, NOT "false"
  planType: PlanType | null,
  rateLimitReachedType: RateLimitReachedType | null,
}
type RateLimitWindow = { usedPercent: number, windowDurationMins: number | null,
                         resetsAt: number | null }
```

**The push notification is sparse and must be merged, not assigned.** Its doc comment:

> Sparse rolling rate-limit update. Clients should merge available values into the most recent
> `account/rateLimits/read` response or refetch that snapshot. Nullable account metadata may be
> unavailable in a rolling update and does not clear a previously observed value.

So `null` means "unknown", never "cleared". An SDK that does `state = notification.rateLimits` will
erase known values.

### 2.10 Errors

```ts
type ErrorNotification = { error: TurnError, willRetry: boolean, threadId, turnId }
type TurnError = { message: string, codexErrorInfo: CodexErrorInfo | null,
                   additionalDetails: string | null }

type CodexErrorInfo =
  | "contextWindowExceeded" | "sessionBudgetExceeded" | "usageLimitExceeded"
  | "serverOverloaded" | "cyberPolicy"
  | { httpConnectionFailed: { httpStatusCode: number | null } }
  | { responseStreamConnectionFailed: { httpStatusCode: number | null } }
  | "internalServerError" | "unauthorized" | "badRequest"
  | "threadRollbackFailed" | "sandboxError"
  | { responseStreamDisconnected: { httpStatusCode: number | null } }
  | { responseTooManyFailedAttempts: { httpStatusCode: number | null } }
  | { activeTurnNotSteerable: { turnKind: NonSteerableTurnKind } }
  | "other"
```

**`willRetry: true` means the error is informational** — the server is retrying and the turn is still
alive. An SDK must not reject a pending promise on `error` without checking `willRetry`; doing so
produces spurious failures on transient 5xx. Note `CodexErrorInfo` is a *mixed* union of bare strings
and single-key objects, which needs a discriminator helper rather than a plain switch.

---

## 3. Approvals, policies, and sandboxing

### 3.1 Approval policy

```ts
type AskForApproval =
  | "untrusted"
  | "on-request"
  | { granular: { sandbox_approval: boolean, rules: boolean, skill_approval: boolean,
                  request_permissions: boolean, mcp_elicitations: boolean } }
  | "never"
```

Note two things the CLI help does not tell you:

1. **There is no `on-failure` variant** in 0.146.0. `codex --help` lists only `untrusted`,
   `on-request`, `never`. If the SDK exposes `on-failure` (present in older Codex releases) it will be
   rejected. Treat it as removed.
2. **There is a fourth, object-shaped `granular` variant** with five independent toggles, absent from
   all CLI help and docs. A full-fidelity SDK should expose it. Note its fields are **`snake_case`**
   while the surrounding protocol is camelCase (see §9).

CLI-documented semantics (`codex --help`):

- `untrusted` — only run "trusted" commands (`ls`, `cat`, `sed`) without asking; escalate anything else.
- `on-request` — the model decides when to ask.
- `never` — never ask; execution failures are returned to the model immediately.

### 3.2 Sandbox — and a params asymmetry that will bite you

Two different types describe sandboxing, and **which one you send depends on the method**:

```ts
type SandboxMode = "read-only" | "workspace-write" | "danger-full-access"   // the simple 3-value form

type SandboxPolicy =
  | { type: "dangerFullAccess" }
  | { type: "readOnly", networkAccess: boolean }
  | { type: "externalSandbox", networkAccess: NetworkAccess }
  | { type: "workspaceWrite", writableRoots: Array<AbsolutePathBuf>, networkAccess: boolean,
      excludeTmpdirEnvVar: boolean, excludeSlashTmp: boolean }
```

| Method | Field | Type |
| --- | --- | --- |
| `thread/start` | `sandbox` | `SandboxMode` |
| `thread/resume` | `sandbox` | `SandboxMode` |
| `thread/fork` | `sandbox` | `SandboxMode` |
| `turn/start` | **`sandboxPolicy`** | **`SandboxPolicy`** |
| `thread/settings/update` | **`sandboxPolicy`** | **`SandboxPolicy`** |

So the field is named differently *and* typed differently depending on the call. Sending
`{"sandbox": "workspace-write"}` to `turn/start` is silently ignored (unknown field), and sending
`{"sandboxPolicy": {...}}` to `thread/start` likewise. Note also the *responses* (`ThreadStartResponse`
etc.) always return the rich `SandboxPolicy`, never `SandboxMode`. **This is the highest-risk
inconsistency in the protocol for an SDK author.**

Also note the kebab-case (`"read-only"`) vs camelCase (`"readOnly"`) split between the two types — see §9.

### 3.3 Permission profiles (the newer mechanism)

```
permissions?: string | null   // named profile id; CANNOT be combined with `sandbox`/`sandboxPolicy`
```

Present on `thread/start`, `thread/resume`, `thread/fork`, `turn/start`, `thread/settings/update`. IDs
come from `permissionProfile/list`, and resolve to `[permissions.<id>]` blocks in `config.toml` or
built-ins like `:workspace`. Responses report which one won:

```ts
type ActivePermissionProfile = { id: string, extends: string | null }
```

The README notes `sandbox` is "still accepted" but superseded by `permissions`. **The two are mutually
exclusive — an SDK must enforce that at the type level**, since sending both is an error rather than a
precedence rule.

### 3.4 Approval request/response shapes

**Command execution** (`item/commandExecution/requestApproval`):

```ts
type CommandExecutionRequestApprovalParams = {
  threadId, turnId, itemId: string,
  startedAtMs: number,
  approvalId?: string | null,          // null for normal shell approvals; a UUID for
                                       // zsh-exec-bridge subcommands where several
                                       // callbacks share one itemId
  environmentId: string | null,
  reason?: string | null,              // e.g. "needs network access"
  networkApprovalContext?: NetworkApprovalContext | null,
  command?: string | null,
  cwd?: LegacyAppPathString | null,
  commandActions?: Array<CommandAction> | null,
  additionalPermissions?: AdditionalPermissionProfile | null,
  proposedExecpolicyAmendment?: ExecPolicyAmendment | null,
  proposedNetworkPolicyAmendments?: Array<NetworkPolicyAmendment> | null,
  availableDecisions?: Array<CommandExecutionApprovalDecision> | null,
}

type CommandExecutionApprovalDecision =
  | "accept" | "acceptForSession"
  | { acceptWithExecpolicyAmendment: { execpolicy_amendment: ExecPolicyAmendment } }
  | { applyNetworkPolicyAmendment: { network_policy_amendment: NetworkPolicyAmendment } }
  | "decline" | "cancel"

type ExecPolicyAmendment = Array<string>
```

**Route on `approvalId`, not `itemId`.** When non-null, several concurrent approvals share one
`itemId`, so an `itemId`-keyed map will drop or misroute callbacks.

**Honour `availableDecisions` when present** — it is the server telling you which decisions are legal
for this specific prompt. Offering `acceptWithExecpolicyAmendment` when it is absent is invalid.
**[inference]** When the field is `null`/absent, fall back to the basic `accept`/`decline`/`cancel`.

Example exchange:

```jsonc
// server → client
{"id":42,"method":"item/commandExecution/requestApproval","params":{
  "threadId":"019fb806-2975-7c92-8f47-e25761af41c6",
  "turnId":"019fb806-3a11-7000-9000-000000000001",
  "itemId":"item_7","startedAtMs":1785498894012,
  "approvalId":null,"environmentId":null,
  "reason":"Command may modify files outside the workspace",
  "command":"rm -rf build","cwd":"/Users/me/project",
  "commandActions":[{"type":"unknown","command":"rm -rf build"}],
  "availableDecisions":["accept","acceptForSession","decline","cancel"]
}}

// client → server
{"id":42,"result":{"decision":"acceptForSession"}}
```

**File change** (`item/fileChange/requestApproval`):

```ts
type FileChangeRequestApprovalParams = {
  threadId, turnId, itemId: string, startedAtMs: number,
  reason?: string | null,
  grantRoot?: string | null,   // [UNSTABLE] agent asking to allow writes under this root
                               // for the session ("unclear if this is honored today")
}
type FileChangeApprovalDecision = "accept" | "acceptForSession" | "decline" | "cancel"
```

```jsonc
{"id":43,"result":{"decision":"accept"}}
```

Note the request does **not** carry the diff — correlate via `itemId` against the `fileChange` item
from `item/started` / `item/fileChange/patchUpdated` to show the user what they are approving.

**Permissions escalation** (`item/permissions/requestApproval`):

```ts
type PermissionsRequestApprovalParams = {
  threadId, turnId, itemId, environmentId: string | null,
  startedAtMs: number, cwd: AbsolutePathBuf,
  reason: string | null, permissions: RequestPermissionProfile,
}
type PermissionsRequestApprovalResponse = {
  permissions: GrantedPermissionProfile,     // you may grant LESS than requested
  scope: PermissionGrantScope,               // "turn" | "session"
  strictAutoReview?: boolean,                // review every later command this turn
}
```

This is a negotiation, not a yes/no: the client returns the profile it is willing to grant.

**Structured user input** (`item/tool/requestUserInput`), experimental:

```ts
type ToolRequestUserInputParams = { threadId, turnId, itemId,
                                    questions: Array<ToolRequestUserInputQuestion>,
                                    autoResolutionMs: number | null }
type ToolRequestUserInputResponse = { answers: { [questionId: string]: ToolRequestUserInputAnswer } }
```

`autoResolutionMs` is a deadline after which the server resolves on its own. **[inference]** An SDK
should surface it so a UI can show a countdown, and should still answer promptly.

**Legacy v1 approvals** — `execCommandApproval` / `applyPatchApproval` use the older shapes keyed by
`conversationId` + `callId`:

```ts
type ExecCommandApprovalParams  = { conversationId: ThreadId, callId: string,
                                    approvalId: string | null, command: Array<string>,
                                    cwd: string, reason: string | null,
                                    parsedCmd: Array<ParsedCommand> }
type ApplyPatchApprovalParams   = { conversationId: ThreadId, callId: string,
                                    fileChanges: { [path: string]: FileChange },
                                    reason: string | null, grantRoot: string | null }
type ReviewDecision = "approved"
                    | { approved_execpolicy_amendment: { proposed_execpolicy_amendment: ExecPolicyAmendment } }
                    | "approved_for_session"
                    | { network_policy_amendment: { network_policy_amendment: NetworkPolicyAmendment } }
                    | { denied: { rejection: string } }
                    | "timed_out" | "abort"
```

Note `command` is `Array<string>` (argv) in v1 but a single `string` in v2, and the v1 decision enum
is entirely different (`approved`/`abort` vs `accept`/`cancel`) and **snake_case**. **[inference]**
These fire only for v1-era code paths; a v2-only SDK should still implement them defensively — an
unanswered server request hangs the agent — even if just to return `abort`.

### 3.5 Where policy is set

Policy is settable at four levels, each overriding the last:

1. **Process** — `codex app-server -c approval_policy=... -c sandbox_mode=...`, or `~/.codex/config.toml`.
2. **Thread** — `thread/start` / `thread/resume` / `thread/fork`: `approvalPolicy`, `sandbox`, `permissions`, `approvalsReviewer`.
3. **Turn** — `turn/start`: `approvalPolicy`, `sandboxPolicy`, `permissions`, `approvalsReviewer`.
4. **Live** — `thread/settings/update` between turns.

**Critical semantic:** turn-level overrides are **sticky, not per-turn.** Every override field on
`turn/start` is documented as "Override X for this turn **and subsequent turns**." There is no way to
scope a change to exactly one turn — to restore, you must explicitly set it back. An SDK offering a
per-call `sandbox` option must either document this leak or snapshot-and-restore around the call.

### 3.6 Approval routing

```ts
type ApprovalsReviewer = "user" | "auto_review" | "guardian_subagent"
```

> Configures who approval requests are routed to for review. Examples include sandbox escapes, blocked
> network access, MCP approval prompts, and ARC escalations. Defaults to `user`. `auto_review` uses a
> carefully prompted subagent to gather relevant context and apply a risk-based decision framework
> before approving or denying the request.

With `auto_review` or `guardian_subagent`, approvals are decided by a subagent and the client sees
`item/autoApprovalReview/started` / `.../completed` instead of being asked. Note the values are
**snake_case** while the rest of the enum family is camelCase. Related: `guardianWarning`
notifications and `thread/approveGuardianDeniedAction` (a human override of a guardian denial).

---

## 4. Threads: persistence, resume, fork, listing

### 4.1 Where sessions live

Verified on disk:

```
~/.codex/sessions/<YYYY>/<MM>/<DD>/rollout-<ISO8601>-<uuid>.jsonl
# e.g. ~/.codex/sessions/2026/07/31/rollout-2026-07-31T14-53-59-019fb806-2975-7c92-8f47-e25761af41c6.jsonl
~/.codex/session_index.jsonl    # {"id":"...","thread_name":"Run task","updated_at":"2026-07-31T11:54:07.818668Z"}
~/.codex/archived_sessions/     # archived rollouts
~/.codex/state_5.sqlite         # thread state DB (see useStateDbOnly)
```

Thread IDs are **UUIDv7** (`ThreadId.ts`: "Codex-generated thread IDs are UUIDv7, and some use cases
rely on that") — so they sort lexicographically by creation time, which is handy for cursors. Turn IDs
are UUIDv7 too.

**[inference]** An SDK should treat these paths as read-only diagnostics and go through
`thread/list` / `thread/read`; the layout is internal and `Thread.path` is explicitly marked
`[UNSTABLE]`.

### 4.2 Resume

```ts
// Three ways to resume:
//   1. By thread_id: load from disk by id.
//   2. By history: instantiate from memory.
//   3. By path: load from disk by path.
// For non-running threads, precedence is: history > non-empty path > thread_id.
// If thread_id identifies a RUNNING thread, app-server rejoins it and treats a
// non-empty path as a consistency check. Empty-string paths are treated as absent.
// Prefer thread_id whenever possible.
type ThreadResumeParams = {
  threadId: string,
  history?: Array<ResponseItem> | null,  // [UNSTABLE] FOR CODEX CLOUD - DO NOT USE
  path?: string | null,                  // [UNSTABLE]
  // config overrides: model, modelProvider, serviceTier, cwd, runtimeWorkspaceRoots,
  // approvalPolicy, approvalsReviewer, sandbox, permissions, config,
  // baseInstructions, developerInstructions, personality
  excludeTurns?: boolean,
  initialTurnsPage?: ThreadResumeInitialTurnsPageParams | null,
}
```

**Resume doubles as "attach to a live thread".** If the id names a thread that is already running
(e.g. started by the TUI), resume rejoins it rather than replaying it. That makes `thread/resume` the
mechanism for a second client attaching to an in-flight session — worth exposing deliberately.

`ThreadResumeResponse` adds pagination bootstrapping absent from start/fork:

```ts
{ thread, model, modelProvider, serviceTier, cwd, runtimeWorkspaceRoots, instructionSources,
  approvalPolicy, approvalsReviewer, sandbox: SandboxPolicy, activePermissionProfile,
  reasoningEffort, multiAgentMode /* deprecated */,
  initialTurnsPage: TurnsPage | null,
  turnsBackwardsCursor: string | null,   // pass as `cursor` to thread/turns/list with sortDirection:"desc"
  itemsBackwardsCursor: string | null }
```

For large threads, `excludeTurns: true` + `thread/turns/list` avoids a huge single response.

### 4.3 Fork

```ts
type ThreadForkParams = {
  threadId: string,
  lastTurnId?: string | null,    // fork THROUGH this turn, inclusive; turn must not be in progress
  beforeTurnId?: string | null,  // fork BEFORE this turn, exclusive; cannot combine with lastTurnId
  path?: string | null,          // [UNSTABLE]
  // ...same config overrides as resume, plus:
  ephemeral?: boolean,
  threadSource?: ThreadSource | null,
  excludeTurns?: boolean,
  deferGoalContinuation?: boolean,
}
```

`lastTurnId` and `beforeTurnId` are mutually exclusive, and `lastTurnId` requires the turn to be
complete. Forking creates a new thread whose `forkedFromId` points back at the source.

### 4.4 Listing and reading

`thread/list` is richer than a simple list — it supports cursor pagination, sorting, and filters
including `cwd`, `searchTerm`, `archived`, `isPinned`, `sourceKinds`, and crucially
`parentThreadId` / `ancestorThreadId` (mutually exclusive) for finding spawned subagents at depth.

```ts
type ThreadSortKey  = "created_at" | "updated_at" | "recency_at"   // snake_case values!
type SortDirection  = "asc" | "desc"
type ThreadSourceKind = "cli" | "vscode" | "exec" | "appServer" | "subAgent" | "subAgentReview"
                      | "subAgentCompact" | "subAgentThreadSpawn" | "subAgentOther" | "unknown"
```

Two behavioural notes from the field docs: `sourceKinds` "when omitted or empty, defaults to
**interactive** sources" — so subagent threads are hidden unless you ask for them. And
`useStateDbOnly: true` skips the JSONL scan-and-repair pass, which is much faster but may return
staler metadata.

`ThreadListResponse` returns both `nextCursor` and a `backwardsCursor` for reversing direction.

Live `thread/list` response element (captured, abridged):

```json
{"id":"019fb806-2975-7c92-8f47-e25761af41c6","extra":null,
 "sessionId":"019fb806-2975-7c92-8f47-e25761af41c6","forkedFromId":null,"parentThreadId":null,
 "preview":"run","ephemeral":false,"isPinned":false,"historyMode":"legacy","modelProvider":"openai",
 "createdAt":1785498839,"updatedAt":1785498899,"recencyAt":1785498840,
 "status":{"type":"notLoaded"},
 "path":"/Users/choki/.codex/sessions/2026/07/31/rollout-2026-07-31T14-53-59-019fb806-....jsonl",
 "cwd":"/Users/choki/Dev/SaaS/skript","cliVersion":"0.146.0-alpha.9.2","source":"vscode",
 "canAcceptDirectInput":null,"threadSource":null,"agentNickname":null,"agentRole":null,
 "gitInfo":{...}}
```

Note `cliVersion` reads `0.146.0-alpha.9.2` while `codex --version` reports `0.146.0` — the recorded
build string is more precise than the user-facing one.

`Thread.turns` is **only populated** on `thread/resume`, `thread/rollback`, `thread/fork`, and
`thread/read` (with `includeTurns: true`); everywhere else it is an empty array. Do not treat an empty
`turns` as "no history".

`ThreadStatus` distinguishes stored from live:

```ts
type ThreadStatus = { type: "notLoaded" } | { type: "idle" } | { type: "systemError" }
                  | { type: "active", activeFlags: Array<ThreadActiveFlag> }
type ThreadActiveFlag = "waitingOnApproval" | "waitingOnUserInput"
```

`activeFlags` tells you the agent is blocked on *you*, which is exactly the signal a UI needs.

### 4.5 Lifecycle management

`thread/archive`, `thread/unarchive`, `thread/delete` (all `{threadId}`), `thread/name/set`,
`thread/compact/start` (compact context), `thread/inject_items` (append raw Responses API items to
model-visible history), and `thread/unsubscribe` (stop receiving notifications without ending the
thread — important for a multi-thread SDK that wants to detach).

`thread/rollback` is **deprecated and will be removed**; its own doc warns it only edits history and
"does not revert local file changes... Clients are responsible for reverting these changes." Avoid.

`ephemeral: true` on `thread/start` runs without persisting to disk (mirrors `codex exec --ephemeral`).

---

## 5. Models, reasoning, and modes

### 5.1 Model selection

`model/list` returns the catalogue. Live-captured entry:

```json
{"id":"gpt-5.6-sol","model":"gpt-5.6-sol","upgrade":null,"upgradeInfo":null,
 "displayName":"GPT-5.6-Sol","description":"Latest frontier agentic coding model.","hidden":false,
 "supportedReasoningEfforts":[
   {"reasoningEffort":"low","description":"Fast responses with lighter reasoning"},
   {"reasoningEffort":"medium","description":"Balances speed and reasoning depth for everyday tasks"},
   {"reasoningEffort":"high","description":"Greater reasoning depth for complex problems"},
   {"reasoningEffort":"xhigh","description":"Extra high reasoning depth for complex problems"},
   {"reasoningEffort":"max","description":"Maximum reasoning depth for the hardest problems"},
   {"reasoningEffort":"ultra","description":"Maximum reasoning with automatic task delegation"}],
 "defaultReasoningEffort":"low","inputModalities":["text","image"],
 "supportsPersonality":false,"additionalSpeedTiers":["fast"],
 "serviceTiers":[{"id":"priority","name":"Fast","description":"1.5x speed, increased usage"}],
 "defaultServiceTier":null,"isDefault":true}
```

Models available on this install: `gpt-5.6-sol` (default), `gpt-5.6-terra`, `gpt-5.6-luna`, `gpt-5.5`,
`gpt-5.4` (→ upgrade to terra), `gpt-5.4-mini` (→ luna), `gpt-5.3-codex-spark`.

Deprecated models carry `upgrade` + `upgradeInfo.migrationMarkdown` with user-facing copy, e.g. for
`gpt-5.4`: *"GPT-5.4 will be deprecated soon — Codex now uses GPT-5.6 Terra in place of GPT-5.4."*
**[inference]** An SDK should surface `upgradeInfo` rather than silently remapping, since the server
does not auto-migrate the request.

`ModelListParams` supports `includeHidden: true` to reveal models hidden from the default picker.

### 5.2 Reasoning effort — do not hardcode an enum

```ts
// ts/ReasoningEffort.ts
export type ReasoningEffort = string;
```

**`ReasoningEffort` is an open string, not an enum.** Valid values are per-model and come from
`Model.supportedReasoningEfforts`. Observed set: `low`, `medium`, `high`, `xhigh`, `max`, `ultra` — but
`ultra` and `max` only exist on the 5.6 family; `gpt-5.3-codex-spark` tops out at `xhigh`. Hardcoding a
union type would break on the next model release *and* would wrongly accept `ultra` for models that
reject it. Validate against `model/list` at runtime instead.

`ultra` is special: it is "Maximum reasoning with automatic task delegation", and per the deprecation
notes on `multiAgentMode`, **`effort: "ultra"` is now the supported way to get proactive multi-agent
behaviour**.

### 5.3 Summary, verbosity, personality

```ts
type ReasoningSummary = "auto" | "concise" | "detailed" | "none"
type Personality = "none" | "friendly" | "pragmatic"   // only if Model.supportsPersonality
```

`supportsPersonality` is `false` on the 5.6 family and `true` on 5.5/5.4 — check before sending.

### 5.4 Collaboration modes

```ts
type CollaborationMode = { mode: ModeKind, settings: Settings }
type ModeKind = "plan" | "default"
```

Experimental. Its doc on `turn/start`: "Takes precedence over model, reasoning_effort, and developer
instructions if set." Within it, `developer_instructions: null` means "use the built-in instructions
for the selected mode". Enumerate available modes via `collaborationMode/list`. This is the protocol
equivalent of plan mode.

### 5.5 Per-turn overrides

All of these are settable on `turn/start` — and remember from §3.5 that **they persist to subsequent
turns**:

`model`, `serviceTier`, `effort`, `summary`, `personality`, `cwd`, `runtimeWorkspaceRoots`,
`approvalPolicy`, `approvalsReviewer`, `sandboxPolicy`, `permissions`, `collaborationMode`,
`outputSchema`, `environments`.

`outputSchema` is a JSON Schema constraining the final assistant message — the protocol equivalent of
`codex exec --output-schema`, and the right way to get structured results.

`additionalContext` injects client-side context with a trust label:

```ts
type AdditionalContextEntry = { value: string, kind: AdditionalContextKind }
type AdditionalContextKind  = "untrusted" | "application"
```

Mark anything user- or web-derived `untrusted`; this is a prompt-injection boundary, so the SDK should
default to `untrusted` for caller-supplied text rather than `application`.

---

## 6. Subagents and multi-agent

Subagents are first-class in 0.146.0 (`multi_agent` is a **stable, enabled** feature per
`codex features list`).

### 6.1 Collab tool calls

```ts
type ThreadItem = ... | { type: "collabAgentToolCall", id: string,
  tool: CollabAgentTool, status: CollabAgentToolCallStatus,
  senderThreadId: string, receiverThreadIds: Array<string>,
  prompt: string | null, model: string | null, reasoningEffort: ReasoningEffort | null,
  agentsStates: { [threadId: string]: CollabAgentState } }

type CollabAgentTool   = "spawnAgent" | "sendInput" | "resumeAgent" | "wait" | "closeAgent"
type CollabAgentStatus = "pendingInit" | "running" | "interrupted" | "completed"
                       | "errored" | "shutdown" | "notFound"
type CollabAgentState  = { status: CollabAgentStatus, message: string | null }
type CollabAgentToolCallStatus = "inProgress" | "completed" | "failed"
```

So agents genuinely spawn and message other agents, and the parent thread's item stream narrates it.
`receiverThreadIds` for a `spawnAgent` call is "the newly spawned agent".

### 6.2 Subagent activity and identity

```ts
type ThreadItem = ... | { type: "subAgentActivity", id, kind: SubAgentActivityKind,
                          agentThreadId: string, agentPath: string }
type SubAgentActivityKind = "started" | "interacted" | "interrupted"

type SubAgentSource = "review" | "compact"
  | { thread_spawn: { parent_thread_id: ThreadId, depth: number, agent_path: AgentPath | null,
                      agent_nickname: string | null, agent_role: string | null } }
  | "memory_consolidation" | { other: string }

type SessionSource = "cli" | "vscode" | "exec" | "mcp" | { custom: string }
                   | { internal: InternalSessionSource } | { subagent: SubAgentSource } | "unknown"
```

Subagent threads are **real threads** with their own ids, discoverable via `thread/list` with
`parentThreadId` / `ancestorThreadId` and `sourceKinds` including the `subAgent*` kinds. `Thread` also
carries `parentThreadId`, `agentNickname`, and `agentRole`. Note `SubAgentSource.thread_spawn` tracks
`depth`, so nesting is arbitrary.

**Review and compaction are themselves subagents** (`"review"`, `"compact"` variants), which explains
why they appear as separate thread sources.

### 6.3 Review as a distinct turn type

```ts
type ReviewStartParams = { threadId: string, target: ReviewTarget,
                           delivery?: ReviewDelivery | null }
type ReviewTarget = { type: "uncommittedChanges" }
                  | { type: "baseBranch", branch: string }
                  | { type: "commit", sha: string, title: string | null }
                  | { type: "custom", instructions: string }
type ReviewDelivery = "inline" | "detached"   // detached runs on a NEW thread
type ReviewStartResponse = { turn: Turn, reviewThreadId: string }
```

`review/start` is a peer of `turn/start`, not a flavour of it. With `delivery: "detached"`,
`reviewThreadId` is a **different thread** from the one you passed in — an SDK must subscribe to that
id to receive the review's events, which is easy to get wrong. Review boundaries are also visible
inline as `enteredReviewMode` / `exitedReviewMode` items.

Reviews are **not steerable**: `NonSteerableTurnKind = "review" | "compact"`, surfaced as the
`activeTurnNotSteerable` error.

### 6.4 Deprecated multi-agent knobs

`multiAgentMode` (`{custom: string} | "explicitRequestOnly" | "proactive"`) appears on `thread/start`,
`turn/start`, and `thread/settings/update`, but every occurrence is marked:

> @deprecated Ignored. Use `effort: "ultra"` for proactive multi-agent behavior.

and responses always return `explicitRequestOnly`. Do not expose it. (`multi_agent_mode` also shows as
`removed` in `codex features list`.)

---

## 7. Authentication

### 7.1 Storage

`~/.codex/auth.json`, mode `0600`. Verified structure (values redacted):

```jsonc
{
  "auth_mode": "chatgpt",           // snake_case keys in this file
  "OPENAI_API_KEY": null,           // populated for API-key auth
  "tokens": {
    "id_token":      "<jwt, ~2177 chars>",
    "access_token":  "<jwt, ~1729 chars>",
    "refresh_token": "<~211 chars>",
    "account_id":    "bd34dffc-a8e2-45b1-bcee-64520fe7886e"
  },
  "last_refresh": "2026-07-23T19:08:29.029179Z"
}
```

**An SDK must never read or copy this file.** Use the protocol; the file layout is internal and
contains live credentials.

### 7.2 Detecting login state

Three options, best first:

1. **`account/read`** (protocol, preferred) — live-captured:

```jsonc
// → {"id":2,"method":"account/read","params":{}}
{"id":2,"result":{"account":{"type":"chatgpt","email":"user@example.com","planType":"pro"},
                  "requiresOpenaiAuth":true}}
```

```ts
type GetAccountResponse = { account: Account | null, requiresOpenaiAuth: boolean }
type Account = { type: "apiKey" }
             | { type: "chatgpt", email: string | null, planType: PlanType }
             | { type: "amazonBedrock", usesCodexManagedCredentials: boolean }
```

`account: null` with `requiresOpenaiAuth: true` means **not logged in**.

2. **`getAuthStatus`** (legacy v1) — `{includeToken, refreshToken}` → `{authMethod, authToken, requiresOpenaiAuth}`. Can force a token refresh. Prefer `account/read` unless you need the token.

3. **`codex login status`** (CLI, no server needed) — prints `Logged in using ChatGPT` (verified). Exit code is the cheap pre-flight check before spawning.

```ts
type AuthMode = "apikey" | "chatgpt" | "chatgptAuthTokens" | "headers"
              | "agentIdentity" | "personalAccessToken" | "bedrockApiKey"
type PlanType = "free" | "go" | "plus" | "pro" | "prolite" | "team"
              | "self_serve_business_usage_based" | "business" | "ent26"
              | "enterprise_cbp_usage_based" | "enterprise" | "edu" | "unknown"
```

`AuthMode` has seven variants — considerably more than the ChatGPT/API-key dichotomy, including
Bedrock and agent-identity. Treat unknown values as opaque rather than switching exhaustively.

### 7.3 Login/logout over the protocol

`account/login/start` → `account/login/cancel` → `account/login/completed` notification;
`account/logout`. Also `account/updated` fires on any auth change, so an SDK can react to the user
logging out in another window rather than polling.

CLI equivalents: `codex login` (browser), `codex login --with-api-key` (stdin),
`codex login --with-access-token` (stdin), `codex login --device-auth`, `codex logout`.

### 7.4 Token refresh is a client responsibility

`account/chatgptAuthTokens/refresh` is a **server → client request**. In some configurations the server
asks the *client* to supply refreshed ChatGPT tokens. A headless SDK that doesn't implement it should
return an error promptly rather than hang. **[inference]** — the schema shows the direction and params
but not which deployments trigger it; for a locally-spawned CLI that manages its own `auth.json`, it is
unlikely to fire.

---

## 8. Interrupts

```ts
type TurnInterruptParams   = { threadId: string, turnId: string }
type TurnInterruptResponse = Record<string, never>   // {}
```

```jsonc
{"id":9,"method":"turn/interrupt","params":{"threadId":"019fb806-...","turnId":"019fb807-..."}}
{"id":9,"result":{}}
```

Both ids are required, so **the SDK must retain `turnId`** from the `turn/start` response
(`{turn: Turn}` — id is at `result.turn.id`) or from `turn/started`. The turn then completes with
`turn/completed` carrying `status: "interrupted"`:

```ts
type TurnStatus = "completed" | "interrupted" | "failed" | "inProgress"
```

**Interrupt is not the same as steering.** `turn/steer` injects new input into a *running* turn:

```ts
type TurnSteerParams   = { threadId: string, clientUserMessageId?: string | null,
                           input: Array<UserInput>, responsesapiClientMetadata?, additionalContext?,
                           expectedTurnId: string }   // REQUIRED precondition
type TurnSteerResponse = { turnId: string }
```

`expectedTurnId` is a required compare-and-swap: the request fails if it is not the currently active
turn, which prevents steering a turn that finished while the message was in flight. Steering a review
or compaction turn fails with `activeTurnNotSteerable`.

Other cancellation surfaces: `command/exec/terminate` and `process/kill` for direct execution, and
`thread/backgroundTerminals/terminate` for background shells.

**[inference]** On SDK teardown, interrupt active turns and wait for `turn/completed` before killing
the child process; SIGKILL alone risks leaving a partially written rollout JSONL.

---

## 9. Gotchas

A checklist of things that will cost time. Ordered roughly by how likely each is to bite.

1. **No `jsonrpc` field on the wire.** Off-the-shelf JSON-RPC libraries reject every message. Write a small framer. (README + verified live.)

2. **Notifications carry an extra top-level `emittedAtMs`.** Also breaks strict validators. It is the pre-fan-out emission timestamp — the correct clock for ordering.

3. **`sandbox` vs `sandboxPolicy` asymmetry (§3.2).** `thread/start|resume|fork` take `sandbox: SandboxMode` (kebab-case strings); `turn/start` and `thread/settings/update` take `sandboxPolicy: SandboxPolicy` (a camelCase tagged union). Responses always return `SandboxPolicy`. Wrong field = silently ignored, agent runs with default permissions. **Highest-risk item here.**

4. **Turn-level overrides are sticky.** Every `turn/start` override says "and subsequent turns". There is no true per-turn scope; snapshot and restore if you need one.

5. **Mixed casing conventions.** Mostly camelCase, but with snake_case pockets: `AskForApproval.granular.{sandbox_approval, rules, skill_approval, ...}`; `PatchChangeKind.update.move_path`; `ApprovalsReviewer` values `auto_review` / `guardian_subagent`; `ThreadSortKey` values `created_at` / `updated_at` / `recency_at`; `SandboxMode` values `read-only` / `workspace-write` (kebab) vs `SandboxPolicy` tags `readOnly` / `workspaceWrite` (camel); all of v1 `ReviewDecision`; and `auth.json` keys. Do not apply a blanket case transform — use the generated types.

6. **`ReasoningEffort` is `string`, not an enum (§5.2).** Values are per-model from `model/list`. Hardcoding breaks on new models and wrongly accepts `ultra`/`max` for models that reject them.

7. **`CodexErrorInfo` and several decision enums are mixed unions** of bare strings and single-key objects. Needs a discriminator helper, not a `switch`.

8. **`error` notifications with `willRetry: true` are not failures.** Rejecting on them produces spurious errors during normal transient-5xx retries.

9. **Rate-limit updates are sparse merges (§2.9).** Assigning the notification over stored state erases known values; `null` means "unknown", not "cleared".

10. **`item/plan/delta` deltas do not concatenate** into the final plan content (explicit in the schema doc). Replace from `item/completed`.

11. **Reasoning has two independent delta streams** (`contentIndex` for content, `summaryIndex` for summary). Merging them corrupts the structure.

12. **Route command approvals on `approvalId` when non-null**, not `itemId` — several concurrent approvals can share one `itemId` under the zsh-exec bridge.

13. **Honour `availableDecisions`** on approval requests instead of always offering the full decision set.

14. **`Thread.turns` is only populated** on `resume`/`fork`/`rollback`/`read(includeTurns:true)`. Empty elsewhere by design, not "no history".

15. **`thread/list` hides subagent threads by default** — `sourceKinds` "defaults to interactive sources" when omitted.

16. **Detached reviews run on a different thread id** (`ReviewStartResponse.reviewThreadId`). Subscribe to it or you will see nothing.

17. **Reviews and compactions are not steerable** → `activeTurnNotSteerable`.

18. **`permissions` and `sandbox`/`sandboxPolicy` are mutually exclusive** — an error, not a precedence rule. Enforce in the type system.

19. **`experimentalApi` changes fields, not just methods.** Keep the `initialize` capability and the `generate-ts --experimental` flag in lockstep or your types will not match the wire.

20. **Answer every server request.** All 11 `ServerRequest` methods block the agent until answered, including ones you may not expect (`currentTime/read`, `account/chatgptAuthTokens/refresh`, and the two legacy v1 approvals). Implement a default-deny fallback for unknown methods rather than ignoring them.

21. **`codex proto` no longer exists in 0.146.0.** Verified: `codex help proto` → `error: unrecognized subcommand 'proto'`, and it is absent from `codex --help`'s subcommand list. The historical progression is `codex proto` → `codex mcp-server` → `codex app-server`. Do not target it.

22. **`codex app-server` is NOT MCP.** Several third-party write-ups describe app-server as "MCP over stdio" — that is wrong, and conflates it with the separate `codex mcp-server` subcommand (which *is* real MCP). App-server speaks this bespoke protocol. Verified: the `initialize` response returns `{userAgent, codexHome, platformFamily, platformOs}`, not MCP's `{protocolVersion, capabilities, serverInfo}`.

23. **v1/v2 dual surface.** Legacy v1 methods (`getConversationSummary`, `getAuthStatus`, `applyPatchApproval`, `execCommandApproval`) coexist with v2 and use `conversationId`/`callId` instead of `threadId`/`turnId`/`itemId`. Build on v2; keep v1 approval handlers as defensive stubs.

24. **Deprecated members to avoid:** `thread/rollback`, `multiAgentMode`, `thread/compacted` notification (use the `contextCompaction` item), `Model.additionalSpeedTiers` (use `serviceTiers`), `mcpToolCall.mcpAppResourceUri` (use `appContext.resourceUri`).

25. **`--analytics-default-enabled` exists but is for first-party clients only.** Analytics are off by default for app-server; a third-party SDK should not pass it.

26. **`thread/shellCommand` bypasses the sandbox.** Its doc: "This runs unsandboxed with full access rather than inheriting the thread sandbox policy." If exposed at all, gate it loudly.

27. **`ExecPolicyAmendment = Array<string>`** — an unhelpfully opaque type. Treat as pass-through when relaying an `acceptWithExecpolicyAmendment` decision.

28. **Feature flags shift the surface.** `codex features list` shows ~100 flags across `stable`/`experimental`/`under development`/`removed`/`deprecated`. Several relevant ones are enabled by default here (`multi_agent`, `unified_exec`, `shell_tool`, `hooks`, `plugins`, `skill_search`, `computer_use`, `image_generation`), while `memories`, `multi_agent_v2`, and `secret_auth_storage` are stable-but-off. Behaviour differs across machines; do not assume a feature is present because it exists in the schema.

29. **`AskForApproval` has no `on-failure`** in 0.146.0 (removed), but does have an undocumented object-shaped `granular` variant.

30. **`cliVersion` in thread records is more precise than `codex --version`** (`0.146.0-alpha.9.2` vs `0.146.0`). Use `--version` for gating, not exact-match comparisons against recorded values.

---

## Appendix A — Minimal end-to-end flow

```jsonc
// 1. handshake
→ {"id":1,"method":"initialize","params":{"clientInfo":{"name":"klein-kit","title":null,"version":"0.1.0"},
                                          "capabilities":{"experimentalApi":true,"requestAttestation":false}}}
← {"id":1,"result":{"userAgent":"...","codexHome":"/Users/me/.codex","platformFamily":"unix","platformOs":"macos"}}
→ {"method":"initialized"}

// 2. start a thread
→ {"id":2,"method":"thread/start","params":{
     "model":"gpt-5.6-sol","cwd":"/Users/me/project",
     "approvalPolicy":"on-request","sandbox":"workspace-write"}}
← {"id":2,"result":{"thread":{"id":"019fb8...","status":{"type":"idle"},...},
                    "model":"gpt-5.6-sol","approvalPolicy":"on-request",
                    "sandbox":{"type":"workspaceWrite","writableRoots":["/Users/me/project"],
                               "networkAccess":false,"excludeTmpdirEnvVar":false,"excludeSlashTmp":false},
                    "reasoningEffort":"low",...}}
← {"method":"thread/started","params":{"thread":{...}},"emittedAtMs":1785498894012}

// 3. start a turn
→ {"id":3,"method":"turn/start","params":{
     "threadId":"019fb8...",
     "input":[{"type":"text","text":"Add a health check endpoint","text_elements":[]}],
     "effort":"high","summary":"auto"}}
← {"id":3,"result":{"turn":{"id":"019fb9...","status":"inProgress","items":[],"itemsView":"full",...}}}

// 4. stream
← {"method":"turn/started","params":{"threadId":"...","turn":{...}},"emittedAtMs":...}
← {"method":"item/started","params":{"threadId":"...","turnId":"...","startedAtMs":...,
                                     "item":{"type":"reasoning","id":"item_1","summary":[],"content":[]}}}
← {"method":"item/reasoning/summaryTextDelta","params":{"threadId":"...","turnId":"...","itemId":"item_1",
                                                        "delta":"Looking at","summaryIndex":0}}
← {"method":"item/completed","params":{...,"item":{"type":"reasoning","id":"item_1",...}}}
← {"method":"item/started","params":{...,"item":{"type":"commandExecution","id":"item_2",
                                                 "command":"ls src","status":"inProgress",...}}}

// 5. approval (server-initiated)
← {"id":101,"method":"item/commandExecution/requestApproval","params":{
     "threadId":"...","turnId":"...","itemId":"item_2","startedAtMs":...,
     "command":"ls src","cwd":"/Users/me/project",
     "availableDecisions":["accept","acceptForSession","decline","cancel"]}}
→ {"id":101,"result":{"decision":"accept"}}

← {"method":"item/commandExecution/outputDelta","params":{...,"itemId":"item_2","delta":"main.ts\n"}}
← {"method":"item/completed","params":{...,"item":{"type":"commandExecution","id":"item_2",
                                                   "status":"completed","exitCode":0,
                                                   "aggregatedOutput":"main.ts\n","durationMs":42}}}
← {"method":"item/agentMessage/delta","params":{...,"itemId":"item_3","delta":"I'll add"}}
← {"method":"item/completed","params":{...,"item":{"type":"agentMessage","id":"item_3","text":"I'll add ..."}}}
← {"method":"turn/diff/updated","params":{"threadId":"...","turnId":"...","diff":"--- a/src/main.ts\n+++ ..."}}
← {"method":"thread/tokenUsage/updated","params":{"threadId":"...","turnId":"...",
     "tokenUsage":{"total":{"totalTokens":12043,...},"last":{...},"modelContextWindow":272000}}}
← {"method":"turn/completed","params":{"threadId":"...","turn":{"id":"019fb9...","status":"completed",
                                                                "durationMs":8123,...}}}

// 6. interrupt (if needed)
→ {"id":4,"method":"turn/interrupt","params":{"threadId":"019fb8...","turnId":"019fb9..."}}
← {"id":4,"result":{}}
```

## Appendix B — Regenerating the contract

```bash
codex app-server generate-ts          --out packages/codex-protocol/src/generated --experimental
codex app-server generate-json-schema --out packages/codex-protocol/schema        --experimental
```

`generate-ts` also accepts `-p, --prettier <PRETTIER_BIN>` to format output. Both accept
`--enable`/`--disable` for feature flags, so the generated surface reflects the flag set — pin flags in
CI to keep output deterministic.

Layout: root-level files are shared/v1 types; `v2/` holds the modern thread-based API;
`serde_json/` holds `JsonValue`. The JSON Schema bundle additionally emits
`codex_app_server_protocol.schemas.json` (691 KB) and `codex_app_server_protocol.v2.schemas.json`
(591 KB) as single-file bundles suitable for runtime validation.

## Sources

- Installed binary `codex-cli 0.146.0` — `codex --version`, `codex --help`, `codex app-server --help`, `codex app-server generate-ts --help`, `codex app-server generate-json-schema --help`, `codex login --help`, `codex login status`, `codex resume --help`, `codex fork --help`, `codex exec --help`, `codex features list`.
- Generated protocol bindings from that binary (`generate-ts --experimental`, `generate-json-schema --experimental`) — authoritative for all type signatures quoted above.
- Live `initialize` / `account/read` / `model/list` / `thread/list` handshake against `codex app-server --stdio`.
- On-disk inspection of `~/.codex/auth.json`, `~/.codex/sessions/`, `~/.codex/session_index.jsonl`.
- [Codex App Server — official docs](https://developers.openai.com/codex/app-server) (308 → [learn.chatgpt.com/docs/app-server](https://learn.chatgpt.com/docs/app-server))
- [openai/codex — codex-rs/app-server/README.md](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md)
- [openai/codex — codex-rs/app-server](https://github.com/openai/codex/tree/main/codex-rs/app-server)
- [openai/codex — codex_mcp_interface.md](https://github.com/openai/codex/blob/main/codex-rs/docs/codex_mcp_interface.md) (the separate `codex mcp-server` surface, for contrast)
