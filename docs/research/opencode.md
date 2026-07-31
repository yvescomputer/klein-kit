# OpenCode server protocol & SDK — implementation contract for the klein-kit adapter

**Research date:** 2026-07-31
**Local binary under test:** `opencode 1.3.0` (`/Users/choki/.bun/bin/opencode` → `../install/global/node_modules/opencode-ai/bin/opencode`)
**Primary source:** the live OpenAPI 3.1.1 document served at `GET /doc` by `opencode serve`, captured from a real server started on `127.0.0.1:47331` in `/Users/choki/Dev/Yves/klein-kit`. 87 paths, 153 component schemas, `info.version` = `0.0.3`.
**Secondary source:** the vendored SDK at `/Users/choki/.config/opencode/node_modules/@opencode-ai/sdk` — **version 1.3.0, exactly matching the binary**. Its `dist/` is readable JS + `.d.ts`, so every SDK claim below is read from real type definitions rather than docs prose.
**Tertiary:** live end-to-end runs against the free `opencode/north-mini-code-free` model, with the full SSE stream captured to disk.

Every claim is tagged:

- **[SPEC]** — read from the `/doc` OpenAPI document of the running v1.3.0 server.
- **[OBSERVED]** — reproduced live against the running server; JSON shown is real captured output.
- **[SDK]** — read from the vendored `@opencode-ai/sdk@1.3.0` type definitions or implementation source.
- **[CLI]** — from `opencode --help` / subcommand output.
- **[INFERENCE]** — my reasoning, not directly verified. Treat as a hypothesis to confirm.

> **Verification status note.** Sections 1–10 below are grounded in the local v1.3.0 install, which is authoritative *for the version we will actually spawn*. I did **not** successfully corroborate against `opencode.ai/docs` or the `sst/opencode` GitHub repo — see §10.1, which explains why that matters and exactly which claims are therefore single-sourced.

---

## 1. Spawning the server

### 1.1 CLI surface

**[CLI]** `opencode serve --help`:

```
opencode serve
starts a headless opencode server

Options:
      --print-logs   print logs to stderr                                    [boolean]
      --log-level    log level        [string] [choices: "DEBUG","INFO","WARN","ERROR"]
      --port         port to listen on                          [number] [default: 0]
      --hostname     hostname to listen on            [string] [default: "127.0.0.1"]
      --mdns         enable mDNS service discovery (defaults hostname to 0.0.0.0)
                                                              [boolean] [default: false]
      --mdns-domain  custom domain name for mDNS service   [string] [default: "opencode.local"]
      --cors         additional domains to allow for CORS        [array] [default: []]
```

`--port 0` is the default and means "pick a free port". For a programmatic adapter, **pass an explicit port or parse the startup line** (§1.2).

### 1.2 Readiness detection — the exact contract

**[OBSERVED]** With no `--print-logs`, the server writes exactly two lines to **stdout** and nothing to stderr:

```
Warning: OPENCODE_SERVER_PASSWORD is not set; server is unsecured.
opencode server listening on http://127.0.0.1:47333
```

**[SDK]** `dist/server.js` — this is the official readiness algorithm, reproduced verbatim:

```js
const args = [`serve`, `--hostname=${options.hostname}`, `--port=${options.port}`]
if (options.config?.logLevel) args.push(`--log-level=${options.config.logLevel}`)
const proc = spawn(`opencode`, args, {
  signal: options.signal,
  env: { ...process.env, OPENCODE_CONFIG_CONTENT: JSON.stringify(options.config ?? {}) },
})
// ...
proc.stdout?.on("data", (chunk) => {
  output += chunk.toString()
  for (const line of output.split("\n")) {
    if (line.startsWith("opencode server listening")) {
      const match = line.match(/on\s+(https?:\/\/[^\s]+)/)
      if (!match) throw new Error(`Failed to parse server url from output: ${line}`)
      clearTimeout(id); resolve(match[1]); return
    }
  }
})
```

SDK defaults: `hostname: "127.0.0.1"`, `port: 4096`, `timeout: 5000`.

**Recommended for klein-kit:** do not rely on stdout parsing alone. It is brittle (the warning line ordering, log interleaving when `--print-logs` is on). Use a **hybrid**: bind an explicit port, then poll `GET /global/health` until it returns `{"healthy":true,"version":"1.3.0"}`. **[OBSERVED]** health was reachable ~750ms after spawn (3 polls at 250ms) on a warm cache; the very first run of a new version performs a one-time SQLite migration and takes longer:

```
Performing one time database migration, may take a few minutes...
INFO service=db path=/Users/choki/.local/share/opencode/opencode.db opening database
INFO service=db count=9 mode=bundled applying migrations
Database migration complete.
```

**[INFERENCE]** Budget a generous first-start timeout (60s+) and a short steady-state one (5–10s). The 5000ms SDK default will fail on a cold migration.

### 1.3 Process management — a real trap

**[OBSERVED]** `/Users/choki/.bun/bin/opencode` is **not** the real binary. It is a 4.6 KB Node.js shim that `spawnSync`s the actual 96 MB binary with `stdio: "inherit"`:

```js
const result = childProcess.spawnSync(target, process.argv.slice(2), { stdio: "inherit" })
```

**[OBSERVED]** Consequence: killing the shim PID **does not kill the server**. I killed the spawned PID and the real process survived:

```
$ kill $PID; pgrep -fl "opencode serve"
97484 /Users/choki/.bun/install/global/node_modules/opencode-ai/bin/.opencode serve --port 47333 ...
```

Three mitigations, in order of preference:

1. **[OBSERVED]** The shim honours `OPENCODE_BIN_PATH`: `const envPath = process.env.OPENCODE_BIN_PATH; if (envPath) run(envPath)`. Better still, spawn the resolved binary directly — on this machine `/Users/choki/.bun/install/global/node_modules/opencode-ai/bin/.opencode` (a sibling `.opencode` cache file the shim prefers), falling back to `node_modules/opencode-darwin-arm64/bin/opencode`.
2. Spawn with `detached: true` and kill the **process group** (`process.kill(-pid, 'SIGTERM')`).
3. As a backstop, call `POST /global/dispose` (**[SPEC]** "Clean up and dispose all OpenCode instances") before killing.

**[SDK]** Note the official `close()` is just `proc.kill()` — it inherits this bug. This alone is a good reason to write our own spawn logic.

**[SDK]** The shim's binary resolution walks parent `node_modules` looking for `opencode-<platform>-<arch>`, with AVX2/musl/baseline variants on x64+Linux. Our adapter should not reimplement this; prefer resolving once via `OPENCODE_BIN_PATH` or accepting a user-supplied path, and treat `opencode` on `PATH` as the fallback.

### 1.4 Config injection at spawn

**[SDK]** `createOpencodeServer` passes the entire config object as a JSON env var:

```js
env: { ...process.env, OPENCODE_CONFIG_CONTENT: JSON.stringify(options.config ?? {}) }
```

This is the clean way to inject per-run configuration (agents, permissions, model defaults) **without touching the user's `opencode.json`** — important for klein-kit's "reuse the machine's existing auth/config" requirement, since env-injected config is layered on rather than replacing on-disk config. **[INFERENCE]** the precedence is that `OPENCODE_CONFIG_CONTENT` merges over the file-based config; I did not test merge semantics, so verify before relying on partial overrides.

### 1.5 Should we use the official JS SDK?

**Recommendation: depend on the SDK for its generated *types*, but drive the wire ourselves.** Reasons:

- **[SDK]** The default entrypoint (`@opencode-ai/sdk` → `dist/gen/`) is **stale relative to the server it ships with**. Its `SessionPromptData` declares `path: { id: string }` and `url: "/session/{id}/message"`, but the live v1.3.0 server serves `/session/{sessionID}/message`. It also lacks the `workspace` query param, `format`, and `variant`. This v1 surface appears to be a frozen compatibility shim.
- **[SDK]** The **`@opencode-ai/sdk/v2` subpath is the one that matches the live server exactly** — `path: { sessionID: string }`, `url: "/session/{sessionID}/message"`, plus `workspace`, `format`, `variant`. Use v2 or nothing.
- **[SDK]** v1 and v2 have **incompatible call conventions**. v1 is hey-api standard (`{ path, query, body }` envelopes); v2 is flat:
  ```ts
  // v1 (dist/gen/sdk.gen.d.ts)
  create<ThrowOnError extends boolean = false>(options?: Options<SessionCreateData, ThrowOnError>)
  // → client.session.create({ body: { title }, query: { directory } })

  // v2 (dist/v2/gen/sdk.gen.d.ts) — flat params, second arg for transport options
  prompt<ThrowOnError extends boolean = false>(parameters: {
      sessionID: string; directory?: string; workspace?: string;
      messageID?: string; model?: { providerID: string; modelID: string };
      agent?: string; noReply?: boolean; tools?: { [key: string]: boolean };
      format?: OutputFormat; system?: string; variant?: string;
      parts?: Array<TextPartInput | FilePartInput | AgentPartInput | SubtaskPartInput>;
  }, options?: Options<never, ThrowOnError>)
  ```
- **[SDK]** Both return a hey-api `RequestResult<...>` — a `{ data, error }` envelope by default, throwing only when the `ThrowOnError` type param is `true`. Full fidelity error handling therefore means checking `error` on every call.
- The SDK's `createOpencodeServer` has the process-orphan bug (§1.3) and a too-short default timeout.

Since klein-kit wants *full protocol fidelity* and pins its own behaviour, raw `fetch` against the documented paths plus **types vendored/generated from the live `/doc`** gives us the most control. Generating our own types from `/doc` at build time also protects us from the v1/v2 split.

**[SDK]** For reference, the v2 client entrypoints:

```ts
// @opencode-ai/sdk/v2
export declare function createOpencodeClient(config?: Config & {
    directory?: string;
    experimental_workspaceID?: string;
}): OpencodeClient;

export declare function createOpencodeServer(options?: {
    hostname?: string; port?: number; signal?: AbortSignal;
    timeout?: number; config?: Config;
}): Promise<{ url: string; close(): void }>;

export declare function createOpencode(options?: ServerOptions): Promise<{
    client: OpencodeClient; server: { url: string; close(): void };
}>;
```

**[SDK]** v2 `OpencodeClient` namespaces: `global, auth, project, pty, config, tool, experimental, worktree, session, part, permission, question, provider, find, file, event, mcp, control, tui, instance, path, vcs, command, app, lsp, formatter`.

### 1.6 Server authentication

**[OBSERVED]** When `OPENCODE_SERVER_PASSWORD` is set, **every** endpoint (including `/global/health`) requires HTTP Basic auth:

```
HTTP/1.1 401 Unauthorized
WWW-Authenticate: Basic realm="Secure Area"
```

**[OBSERVED]** The username is the literal string **`opencode`**; the password is the env var value. I brute-forced the candidate set to confirm:

```
user='opencode' -> 200
user='admin' -> 401   user='user' -> 401    user='' -> 401
user='<the password>' -> 401                user='<unix username>' -> 401
```

So: `Authorization: Basic base64("opencode:" + password)`. Bearer tokens and an `x-opencode-password` header both 401.

**[INFERENCE]** klein-kit should generate a random password per spawned server and pass it via env — this prevents other local processes from driving our agent session, which matters because the server is otherwise completely unauthenticated on localhost.

### 1.7 Version

**[OBSERVED]** `GET /global/health` → `{"healthy":true,"version":"1.3.0"}`. `healthy` is `const: true` in the schema **[SPEC]**, so it is a liveness probe, not a health signal — a degraded server would presumably fail to respond rather than report `false`.

---

## 2. Full API surface — sessions, messages, parts

### 2.1 Endpoint index

**[SPEC]** All 87 paths from `/doc`, grouped. Query params `directory` and `workspace` are accepted on nearly every instance-scoped route (see §10.4).

**Sessions**

| Method | Path | operationId |
|---|---|---|
| GET | `/session` | `session.list` |
| POST | `/session` | `session.create` |
| GET | `/session/status` | `session.status` |
| GET | `/session/{sessionID}` | `session.get` |
| PATCH | `/session/{sessionID}` | `session.update` |
| DELETE | `/session/{sessionID}` | `session.delete` |
| POST | `/session/{sessionID}/message` | `session.prompt` |
| GET | `/session/{sessionID}/message` | `session.messages` |
| GET | `/session/{sessionID}/message/{messageID}` | `session.message` |
| DELETE | `/session/{sessionID}/message/{messageID}` | `session.deleteMessage` |
| PATCH | `/session/{sessionID}/message/{messageID}/part/{partID}` | `part.update` |
| DELETE | `/session/{sessionID}/message/{messageID}/part/{partID}` | `part.delete` |
| POST | `/session/{sessionID}/prompt_async` | `session.prompt_async` |
| POST | `/session/{sessionID}/command` | `session.command` |
| POST | `/session/{sessionID}/shell` | `session.shell` |
| POST | `/session/{sessionID}/abort` | `session.abort` |
| POST | `/session/{sessionID}/fork` | `session.fork` |
| GET | `/session/{sessionID}/children` | `session.children` |
| POST | `/session/{sessionID}/revert` | `session.revert` |
| POST | `/session/{sessionID}/unrevert` | `session.unrevert` |
| POST | `/session/{sessionID}/summarize` | `session.summarize` |
| POST | `/session/{sessionID}/init` | `session.init` |
| POST | `/session/{sessionID}/share` | `session.share` |
| DELETE | `/session/{sessionID}/share` | `session.unshare` |
| GET | `/session/{sessionID}/todo` | `session.todo` |
| GET | `/session/{sessionID}/diff` | `session.diff` |
| POST | `/session/{sessionID}/permissions/{permissionID}` | `permission.respond` *(deprecated, see §4)* |

**Events / permissions / questions:** `GET /event`, `GET /global/event`, `GET /permission`, `POST /permission/{requestID}/reply`, `GET /question`, `POST /question/{requestID}/reply`, `POST /question/{requestID}/reject`.

**Config / providers / auth:** `GET|PATCH /config`, `GET /config/providers`, `GET|PATCH /global/config`, `GET /provider`, `GET /provider/auth`, `POST /provider/{providerID}/oauth/authorize`, `POST /provider/{providerID}/oauth/callback`, `PUT|DELETE /auth/{providerID}`.

**Discovery:** `GET /agent`, `GET /command`, `GET /skill`, `GET /experimental/tool`, `GET /experimental/tool/ids`, `GET /experimental/resource`.

**Project / VCS / workspace:** `GET /project`, `GET /project/current`, `PATCH /project/{projectID}`, `POST /project/git/init`, `GET /path`, `GET /vcs`, `GET|POST /experimental/workspace`, `DELETE /experimental/workspace/{id}`, `GET|POST|DELETE /experimental/worktree`, `POST /experimental/worktree/reset`, `GET /experimental/session`.

**Files:** `GET /file`, `GET /file/content`, `GET /file/status`, `GET /find`, `GET /find/file`, `GET /find/symbol`.

**Infra:** `GET /global/health`, `POST /global/dispose`, `POST /global/upgrade`, `POST /instance/dispose`, `POST /log`, `GET /lsp`, `GET /formatter`, `GET|POST /mcp`, `POST /mcp/{name}/connect|disconnect`, MCP auth routes, `GET|POST|PUT|DELETE /pty*`, and 13 `/tui/*` routes (only useful when driving an attached TUI — irrelevant for a headless adapter).

### 2.2 Session object

**[SPEC]** `Session`, required `id, slug, projectID, directory, title, version, time`:

```jsonc
{
  "id": "ses_...",              // pattern ^ses.*
  "slug": "kind-planet",        // human-readable, auto-generated
  "projectID": "global",
  "workspaceID": "wrk_...",     // optional
  "directory": "/Users/choki/Dev/Yves/klein-kit",
  "parentID": "ses_...",        // present only on subagent/child sessions
  "title": "klein-kit probe",
  "version": "1.3.0",           // opencode version that created it
  "summary": { "additions": 0, "deletions": 0, "files": 0, "diffs": [FileDiff] },
  "share": { "url": "https://opncd.ai/share/..." },
  "permission": PermissionRuleset,
  "revert": { "messageID": "msg_...", "partID": "prt_...", "snapshot": "<git sha>", "diff": "<unified diff>" },
  "time": { "created": 1785498977929, "updated": ..., "compacting": ..., "archived": ... }
}
```

Times are **epoch milliseconds**. Note `time.archived` — archiving is soft-delete, distinct from `DELETE /session/{id}`.

**[OBSERVED]** `POST /session` with `{"title":"klein-kit probe","permission":[{"permission":"bash","pattern":"*","action":"ask"}]}`:

```json
{"id":"ses_047f7b977ffel7GUem3j932jWE","slug":"kind-planet","version":"1.3.0",
 "projectID":"global","directory":"/Users/choki/Dev/Yves/klein-kit","title":"klein-kit probe",
 "permission":[{"permission":"bash","pattern":"*","action":"ask"}],
 "time":{"created":1785498977929,"updated":1785498977929}}
```

**[SPEC]** Create body: `{ parentID?, title?, permission?: PermissionRuleset, workspaceID? }` — all optional. Per-session permission rulesets are the modern replacement for the deprecated per-prompt `tools` map.

**[SPEC]** `GET /session` query: `directory, workspace, roots (boolean), start, search, limit`. `roots=true` **[INFERENCE]** filters to top-level sessions (excluding subagent children) — name-based inference, untested.

**[SPEC]** `PATCH /session/{id}` body is only `{ title?, time?: { archived? } }`.

### 2.3 Sending messages — sync vs async

Two endpoints take the identical body; they differ only in what they return.

**[SPEC]** Shared request body:

```jsonc
{
  "messageID": "msg_...",                                  // optional, client-assigned id
  "model": { "providerID": "opencode", "modelID": "north-mini-code-free" },
  "agent": "build",
  "noReply": false,
  "system": "…",                                           // system prompt override
  "variant": "…",                                          // see §7.4
  "format": { "type": "text" } | { "type": "json_schema", "schema": {...}, "retryCount": 2 },
  "tools": { "bash": false },                              // @deprecated — use session permission
  "parts": [ TextPartInput | FilePartInput | AgentPartInput | SubtaskPartInput ]   // REQUIRED
}
```

The `tools` field carries an explicit deprecation string in the spec: *"tools and permissions have been merged, you can set permissions on the session itself now"*. **Use `permission` on the session instead.**

**`POST /session/{sessionID}/message` (sync)** — **[SPEC]** returns `200 { info: AssistantMessage, parts: Part[] }`.

**[OBSERVED] This is the single most important fidelity trap.** A prompt that calls tools produces **multiple** assistant messages, but the sync response contains **only the final one**. In my run, the server produced two assistant messages:

```
assistant msg_fb80aaed0001rxc53mBCIdFBDP  finish=tool-calls   ← tool call lives here
assistant msg_fb80abfcc0018WkrzfD4tLuOFy  finish=stop         ← ONLY THIS is returned
```

The returned message contained `step-start, reasoning, text("PARENTOK"), step-finish, patch` — the `task` tool call was invisible. **An adapter that only reads the sync response will silently drop all tool activity, and will under-report token usage** (each assistant message carries its own `tokens`/`cost`).

**`POST /session/{sessionID}/prompt_async`** — **[SPEC]/[SDK]** returns **`204` with an empty body** (`SessionPromptAsyncResponses = { 204: void }`). **[OBSERVED]** confirmed `HTTP=204`, empty body.

**Recommendation for klein-kit:** use **`prompt_async` + the SSE stream** as the primary path. It is the only way to get full fidelity, it gives streaming deltas, and it avoids a long-held HTTP connection. Reconstruct the turn from events; use `GET /session/{id}/message` as a reconciliation/backfill source.

### 2.4 Input part types

**[SPEC]**

```jsonc
// TextPartInput  (required: type, text)
{ "type": "text", "text": "…", "id": "prt_…", "synthetic": false, "ignored": false,
  "time": { "start": 0, "end": 0 }, "metadata": {} }

// FilePartInput  (required: type, mime, url)
{ "type": "file", "mime": "image/png", "filename": "a.png", "url": "…",
  "source": FilePartSource }

// AgentPartInput (required: type, name) — the @-mention form
{ "type": "agent", "name": "plan",
  "source": { "value": "@plan", "start": 0, "end": 5 } }

// SubtaskPartInput (required: type, prompt, description, agent)
{ "type": "subtask", "prompt": "…", "description": "…", "agent": "general",
  "model": { "providerID": "…", "modelID": "…" }, "command": "…" }
```

**[SPEC]** `FilePartSource` is a union of `FileSource` (`{text, type:"file", path}`), `SymbolSource` (adds `range`, `name`, `kind`), and `ResourceSource` (`{text, type:"resource", clientName, uri}` — for MCP resources). All carry `text: { value, start, end }` marking the mention span in the prompt.

**[INFERENCE]** `FilePartInput.url` likely accepts both `file://` paths and `data:` URIs (the `mime` field and the base64 `encoding` on `FileContent` point that way), but I did not test attachment upload.

### 2.5 Output part types — the full union

**[SPEC]** `Part = TextPart | SubtaskPart | ReasoningPart | FilePart | ToolPart | StepStartPart | StepFinishPart | SnapshotPart | PatchPart | AgentPart | RetryPart | CompactionPart`.

All parts share `{ id: "prt_…", sessionID, messageID, type }`.

| Type | Distinguishing fields |
|---|---|
| `text` | `text`, `synthetic?`, `ignored?`, `time{start,end?}`, `metadata?` |
| `reasoning` | `text`, `time{start,end?}` (required), `metadata?` |
| `file` | `mime`, `url`, `filename?`, `source?` |
| `tool` | `callID`, `tool`, `state: ToolState`, `metadata?` |
| `step-start` | `snapshot?` (git sha) |
| `step-finish` | `reason`, `cost`, `tokens`, `snapshot?` |
| `snapshot` | `snapshot` (git sha) |
| `patch` | `hash`, `files: string[]` |
| `agent` | `name`, `source?` |
| `subtask` | `prompt`, `description`, `agent`, `model?`, `command?` |
| `compaction` | `auto: boolean`, `overflow?: boolean` |
| `retry` | `attempt`, `error: APIError`, `time{created}` |

`retry` and `compaction` are easy to miss and both matter: `retry` surfaces transient provider failures mid-turn, and `compaction` marks automatic context compaction (`auto: true`) vs. explicit summarize.

### 2.6 Tool state machine

**[SPEC]** `ToolState = ToolStatePending | ToolStateRunning | ToolStateCompleted | ToolStateError`, discriminated on `status`:

```jsonc
{ "status": "pending",   "input": {}, "raw": "" }                        // required: status, input, raw
{ "status": "running",   "input": {…}, "title"?, "metadata"?, "time": { "start": … } }
{ "status": "completed", "input": {…}, "output": "…", "title": "…", "metadata": {…},
  "time": { "start": …, "end": …, "compacted"? }, "attachments"?: FilePart[] }
{ "status": "error",     "input": {…}, "error": "…", "metadata"?, "time": { "start": …, "end": … } }
```

Only `pending` carries `raw` (the partial, not-yet-parsed argument text). `completed` requires `output`, `title`, and `metadata`. `completed.time.compacted` marks a tool result that was later dropped from context by compaction.

**[OBSERVED]** A real bash tool progressing through every state. Note the part `id` and `callID` are **stable across all transitions** — that is the correlation key:

```json
{"type":"tool","callID":"bash_mq4g8cjqgznp","tool":"bash","state":{"status":"pending","input":{},"raw":""}}

{"type":"tool","callID":"bash_mq4g8cjqgznp","tool":"bash","state":{"status":"running",
  "input":{"command":"echo klein-probe-ok","description":"Echo probe verification message"},
  "time":{"start":1785498988894}}}

// intermediate running updates stream partial output via metadata.output
{"state":{"status":"running","metadata":{"output":"","description":"…"},"time":{"start":1785498997939}}}
{"state":{"status":"running","metadata":{"output":"klein-probe-ok\n","description":"…"},"time":{"start":1785498997944}}}

{"type":"tool","callID":"bash_mq4g8cjqgznp","tool":"bash","state":{"status":"completed",
  "input":{"command":"echo klein-probe-ok","description":"Echo probe verification message"},
  "output":"klein-probe-ok\n","title":"Echo probe verification message",
  "metadata":{"output":"klein-probe-ok\n","exit":0,"description":"…","truncated":false},
  "time":{"start":1785498988894,"end":1785498997945}}}
```

Two practical notes: **(a)** `bash` reports its exit code in `state.metadata.exit`, and streams incremental output through `metadata.output` on repeated `running` updates — so live command output is available without waiting for completion. **(b)** `metadata.truncated` flags output clipping.

**[OBSERVED]** `running.time.start` is **not stable** — it was `1785498988894` at first, then `1785498997939` after the permission was granted (the clock restarts when the tool actually begins executing). Do not use it as an identity key; use `callID`.

### 2.7 Token usage and cost

**[SPEC]** On `AssistantMessage` (both `cost` and `tokens` are **required**):

```jsonc
"cost": 0,                       // USD, number
"tokens": { "total"?: 12435, "input": 12279, "output": 156, "reasoning": 121,
            "cache": { "read": 0, "write": 0 } }
```

Required within `tokens`: `input`, `output`, `reasoning`, `cache`. `total` is optional — **[OBSERVED]** it is absent on the initial message and populated later, so treat it as nullable and prefer summing.

`StepFinishPart` carries the **same** `cost`/`tokens` shape per step. **[OBSERVED]** the step-finish figures and the enclosing message's figures matched exactly for single-step messages (`total:12435, input:12279, output:156, reasoning:121`).

**Correct aggregation for a user turn:** sum across every `AssistantMessage` whose `parentID` is that user message — *not* just the final one. **[OBSERVED]** my two-message turn was `12435 + 12418 = 24853` total tokens; reading only the sync response would have reported `12418`.

**[OBSERVED]** `cost` was `0` throughout because the model was a free tier. **[SPEC]** per-model pricing is available from `/config/providers` (`Model.cost.{input,output,cache:{read,write},experimentalOver200K}`, USD per million tokens **[INFERENCE]** — the unit is not stated in the schema; `{"input":1,"output":3.2}` for GLM-5 is consistent with per-million).

### 2.8 Message objects

**[SPEC]** `Message = UserMessage | AssistantMessage`, discriminated on `role`.

`UserMessage` — required `id, sessionID, role, time{created}, agent, model`:
```jsonc
{ "id":"msg_…", "sessionID":"ses_…", "role":"user", "time":{"created":…},
  "agent":"build", "model":{"providerID":"…","modelID":"…"},
  "format"?: OutputFormat, "system"?: "…", "variant"?: "…",
  "tools"?: { "<name>": true },
  "summary"?: { "title"?, "body"?, "diffs": FileDiff[] } }
```

Note `UserMessage.summary.diffs` — **[OBSERVED]** the server attaches the full set of file diffs produced by the turn to the *user* message, and updates it incrementally as the turn progresses. This is how you get "what did this turn change" without diffing yourself.

`AssistantMessage` — required `id, sessionID, role, time, parentID, modelID, providerID, mode, agent, path, cost, tokens`:
```jsonc
{ "id":"msg_…", "sessionID":"ses_…", "role":"assistant",
  "time":{"created":…, "completed"?:…},
  "parentID":"msg_…",             // the USER message this responds to
  "modelID":"north-mini-code-free", "providerID":"opencode",
  "mode":"build", "agent":"build",
  "path":{"cwd":"…","root":"…"},
  "cost":0, "tokens":{…},
  "finish"?: "tool-calls" | "stop" | …,
  "summary"?: boolean,            // true if this message IS a compaction summary
  "structured"?: any,             // populated when format=json_schema
  "variant"?: "…",
  "error"?: ProviderAuthError | UnknownError | MessageOutputLengthError
          | MessageAbortedError | StructuredOutputError | ContextOverflowError | APIError }
```

`parentID` on an assistant message points at the **user message**, not at a previous assistant message — this is how you group a multi-message turn. **[OBSERVED]** both assistant messages in my run shared `parentID: msg_fb80846c500189VD6KZqZPRZvU`.

**[OBSERVED]** `finish` values seen: `"tool-calls"` (more work follows) and `"stop"` (turn complete). **[INFERENCE]** the field is typed as a bare `string` in the spec, so treat it as an open enum and do not exhaustively switch on it — other provider finish reasons (`length`, `content-filter`) are likely to appear.

**[SPEC]** Error variants all share `{ name: "<ConstName>", data: {…} }`:

| `name` | `data` |
|---|---|
| `APIError` | `{ message, statusCode?, isRetryable, responseHeaders?, responseBody?, metadata? }` |
| `ProviderAuthError` | `{ providerID, message }` |
| `MessageAbortedError` | `{ message }` |
| `MessageOutputLengthError` | `{}` |
| `ContextOverflowError` | `{ message, responseBody? }` |
| `StructuredOutputError` | `{ message, retries }` |
| `UnknownError` | `{ message }` |

`APIError.isRetryable` is the signal for whether a retry is worthwhile.

### 2.9 Reading messages back

**[SPEC]** `GET /session/{sessionID}/message?limit=&before=` → `[{ info: Message, parts: Part[] }]` — cursor pagination via `before`.
`GET /session/{sessionID}/message/{messageID}` → a single `{ info, parts }`.

**[SPEC]** `PATCH .../part/{partID}` accepts a full `Part` and `DELETE` removes one; `DELETE .../message/{messageID}` removes a message. Its description carries a warning worth propagating to klein-kit users: *"This does not revert any file changes that may have been made while processing the message."*

---

## 3. Event stream (SSE)

### 3.1 Transport

**[SPEC]** `GET /event` → `200 text/event-stream`, schema `Event`. Query: `directory`, `workspace`.
**[SPEC]** `GET /global/event` → schema `GlobalEvent` = `{ directory: string, payload: Event }` — the same events, wrapped with the originating directory. Use this when driving multiple directories from one server.

**[OBSERVED]** The framing is **bare `data:` lines with no `event:` and no `id:` field**:

```
data: {"type":"server.connected","properties":{}}\n
\n
data: {"type":"session.created","properties":{...}}\n
\n
```

Three consequences:

1. The event type lives **inside the JSON** (`.type`), not in the SSE `event:` field. A client using `EventSource` must listen on the default `message` handler and parse.
2. **No `id:` field means no `Last-Event-ID` resume.** Reconnection cannot replay missed events (§10.3).
3. Every frame has the uniform shape `{ "type": "<name>", "properties": {…} }`.

**[OBSERVED]** `server.connected` is always the first frame, emitted immediately on connect.
**[OBSERVED]** `server.heartbeat` arrives every **10 seconds** exactly (measured: connect at `…261.30`, heartbeats at `…271.31`, `…281.32`).

> **[OBSERVED] Spec gap:** `server.heartbeat` is **not present in the OpenAPI `Event` union** — I saw 3 of them in a 25s capture and 3 more during the prompt run, but the schema lists no such variant. Any generated discriminated union will fail to parse it. Our adapter must tolerate unknown event types.

### 3.2 Full event taxonomy

**[SPEC]** The `Event` union has 45 members. Below, grouped, with payload shapes (all wrapped in `properties`):

**Session lifecycle**
| Type | `properties` |
|---|---|
| `session.created` | `{ info: Session }` |
| `session.updated` | `{ info: Session }` |
| `session.deleted` | `{ info: Session }` |
| `session.idle` | `{ sessionID }` |
| `session.status` | `{ sessionID, status: SessionStatus }` |
| `session.error` | `{ sessionID?, error? }` — **both optional** |
| `session.diff` | `{ sessionID, diff: FileDiff[] }` |
| `session.compacted` | `{ sessionID }` |

**[SPEC]** `SessionStatus` is a union: `{type:"idle"}` | `{type:"busy"}` | `{type:"retry", attempt, message, next}`. The `retry` variant carries `next` (**[INFERENCE]** epoch ms of the next attempt) — useful for surfacing backoff to a UI.

**[SPEC]** Note `session.error` has **no required fields** — `sessionID` and `error` are both optional, so a global error can arrive unattached to any session. Handle that case.

**Messages & parts**
| Type | `properties` |
|---|---|
| `message.updated` | `{ info: Message }` |
| `message.removed` | `{ sessionID, messageID }` |
| `message.part.updated` | `{ part: Part }` |
| `message.part.delta` | `{ sessionID, messageID, partID, field, delta }` |
| `message.part.removed` | `{ sessionID, messageID, partID }` |

**Permissions & questions:** `permission.asked` (`properties` **is** a `PermissionRequest`), `permission.replied` (`{sessionID, requestID, reply}`), `question.asked` (`properties` **is** a `QuestionRequest`), `question.replied` (`{sessionID, requestID, answers}`), `question.rejected` (`{sessionID, requestID}`).

> Note the shape irregularity: for `permission.asked` and `question.asked` (and `project.updated`), `properties` **is** the object itself rather than a wrapper containing it. Most other events wrap in `info`/named keys.

**Todos:** `todo.updated` → `{ sessionID, todos: Todo[] }`.

**Files / VCS / tooling:** `file.edited` (`{file}`), `file.watcher.updated` (`{file, event: "add"|"change"|"unlink"}`), `vcs.branch.updated` (`{branch?}`), `lsp.updated` (`{}`), `lsp.client.diagnostics` (`{serverID, path}`), `mcp.tools.changed` (`{server}`), `mcp.browser.open.failed` (`{mcpName, url}`), `command.executed` (`{name, sessionID, arguments, messageID}`), `formatter`-related state is polled not pushed.

**Server / install / project:** `server.connected` (`{}`), `server.instance.disposed` (`{directory}`), `global.disposed` (`{}`), `installation.updated` (`{version}`), `installation.update-available` (`{version}`), `project.updated` (`Project`), `workspace.ready` (`{name}`), `workspace.failed` (`{message}`), `worktree.ready` (`{name, branch}`), `worktree.failed` (`{message}`).

**PTY:** `pty.created`/`pty.updated` (`{info: Pty}`), `pty.exited` (`{id, exitCode}`), `pty.deleted` (`{id}`).

**TUI (ignore for headless):** `tui.prompt.append`, `tui.command.execute`, `tui.toast.show`, `tui.session.select`.

**Undocumented but real:** `server.heartbeat` (`{}`) — see §3.1.

### 3.3 Correlating events to sessions

There is **no uniform `sessionID` field**. The location varies by event, which is the main integration hazard. Extraction rules:

1. `properties.sessionID` — most session-scoped events.
2. `properties.info.sessionID` — `message.updated`.
3. `properties.part.sessionID` — `message.part.updated`.
4. `properties.info.id` — `session.created` / `session.updated` / `session.deleted` (the id **is** the session).
5. Nothing at all — `server.*`, `installation.*`, `lsp.*`, `file.watcher.*`, `mcp.*`, `vcs.*`.

**[OBSERVED]** Verified by classifying a real 2-session capture (parent + subagent child); every frame resolved correctly with these rules:

```
   64 message.part.delta      CHILD        32 message.part.delta      PARENT
    7 message.part.updated    CHILD        12 message.part.updated    PARENT
    6 message.updated         CHILD         7 message.updated         PARENT
    1 session.created         CHILD         1 session.created         PARENT
    1 session.idle            CHILD         1 session.idle            PARENT
    4 session.status          CHILD         5 session.status          PARENT
    1 server.connected        (none)        3 server.heartbeat        (none)
```

**Crucially, subagent sessions stream on the same `/event` connection as their parent.** One subscription per server+directory is sufficient; filter by `sessionID` and use `Session.parentID` to attribute child activity.

### 3.4 Streaming text: `updated` then `delta`

**[OBSERVED]** The pattern for streaming a text or reasoning part is: one `message.part.updated` creating the part with **empty** `text`, then a run of `message.part.delta` frames, then a final `message.part.updated` with the complete text.

```
data: {"type":"message.part.updated","properties":{"part":{"id":"prt_fb8085244001vjomJpttyBYVtE",
  "sessionID":"ses_…","messageID":"msg_…","type":"reasoning","text":"","time":{"start":1785498980932}}}}

data: {"type":"message.part.delta","properties":{"sessionID":"ses_…","messageID":"msg_…",
  "partID":"prt_fb8085244001vjomJpttyBYVtE","field":"text","delta":"The"}}
data: {"type":"message.part.delta","properties":{…,"delta":" user"}}
data: {"type":"message.part.delta","properties":{…,"delta":" wants"}}
```

`field` names the target property (`"text"` in every frame I saw); `delta` is the string to append. Deltas dominate volume — 222 of 275 frames in the first capture, 96 of ~170 in the second. **[INFERENCE]** an adapter that only wants final values can ignore `message.part.delta` entirely and rely on the terminal `message.part.updated`, at the cost of losing streaming.

### 3.5 Turn completion — which signal to trust

**[OBSERVED]** At the end of a turn the server emits, in order:

```
data: {"type":"session.status","properties":{"sessionID":"ses_…","status":{"type":"idle"}}}
data: {"type":"session.idle","properties":{"sessionID":"ses_…"}}
```

**Use `session.idle` as the completion signal.** `session.status` with `busy` is emitted repeatedly and redundantly throughout (6 times in one turn), so it is a poor edge trigger.

**[OBSERVED]** Caution: `session.idle` fires **per session**, and a subagent goes idle before its parent. When a turn spawns subagents you will see multiple `session.idle` frames; only the one matching your root `sessionID` ends your turn.

**[OBSERVED]** `GET /session/status` returns a map of sessionID → `SessionStatus`, but it returned `{}` when everything was idle — i.e. **only non-idle sessions are listed**. Absence means idle; do not expect an explicit `{"type":"idle"}` entry when polling.

---

## 4. Permissions

### 4.1 Configuring

**[SPEC]** Two related shapes.

`PermissionRuleset` (runtime, on a `Session`, and returned by `GET /agent`) is an **array**:
```jsonc
[ { "permission": "bash", "pattern": "*", "action": "allow" | "deny" | "ask" } ]
```

`PermissionConfig` (in `opencode.json`) is an **object** keyed by tool, and is far more forgiving:
```jsonc
"permission": {
  "read": "allow",                                  // PermissionActionConfig
  "bash": { "git push *": "ask", "*": "allow" },    // PermissionObjectConfig: pattern → action
  "edit": "ask",
  "external_directory": "ask",
  "webfetch": "deny"
}
// …or a bare string applying to everything:
"permission": "ask"
```

**[SPEC]** Known permission keys with pattern support (`PermissionRuleConfig`): `read, edit, glob, grep, list, bash, task, external_directory, lsp, skill`. Keys that take only an action (`PermissionActionConfig`): `todowrite, todoread, question, webfetch, websearch, codesearch, doom_loop`. `additionalProperties` allows arbitrary extra keys (e.g. MCP tools).

**[OBSERVED]** The live `build` agent ruleset shows additional runtime-only permission names not in the config schema: `plan_enter` and `plan_exit` (see §7.3), plus a wildcard `{"permission":"*","pattern":"*","action":"allow"}` base rule. Rules are evaluated with **later entries overriding earlier ones** **[INFERENCE]** — the observed ruleset starts with `*:allow` and then narrows (`read *.env → ask`), which only makes sense under last-match-wins.

**[OBSERVED]** Real ruleset excerpt from `GET /agent` for `build`:

```json
[{"permission":"*","action":"allow","pattern":"*"},
 {"permission":"doom_loop","action":"ask","pattern":"*"},
 {"permission":"external_directory","pattern":"*","action":"ask"},
 {"permission":"external_directory","pattern":"/Users/choki/.claude/skills/codex/*","action":"allow"},
 {"permission":"read","pattern":"*","action":"allow"},
 {"permission":"read","pattern":"*.env","action":"ask"},
 {"permission":"read","pattern":"*.env.example","action":"allow"},
 {"permission":"question","action":"allow","pattern":"*"},
 {"permission":"plan_enter","action":"allow","pattern":"*"}]
```

Note the `*.env → ask` / `*.env.example → allow` pair — a good illustration of narrowing precedence.

### 4.2 The request

**[SPEC]** `PermissionRequest`, required `id, sessionID, permission, patterns, metadata, always`:

```jsonc
{ "id": "per_…",              // pattern ^per.*
  "sessionID": "ses_…",
  "permission": "bash",
  "patterns": ["echo klein-probe-ok"],   // what is being requested
  "always": ["echo *"],                  // the rule that "always" would install
  "metadata": {},
  "tool": { "messageID": "msg_…", "callID": "bash_…" } }
```

**[OBSERVED]** A real request, from both `GET /permission` and the `permission.asked` event (identical payloads):

```json
{"id":"per_fb8087174001g0CpdRjNHWr3qh","permission":"bash",
 "patterns":["echo klein-probe-ok"],"always":["echo *"],"metadata":{},
 "sessionID":"ses_047f7b977ffel7GUem3j932jWE",
 "tool":{"messageID":"msg_fb80846cf001kvcF2XhuLQqZYw","callID":"bash_mq4g8cjqgznp"}}
```

The `tool.callID` links the permission request to the exact `ToolPart` that is blocked — that is how a UI highlights the pending call. The `always` field is what makes a meaningful "always allow" button: it shows the user the *generalised* rule (`echo *`) they'd be installing, not the literal command.

### 4.3 Responding

**[SPEC]** Two endpoints, same semantics:

- **`POST /permission/{requestID}/reply`** — body `{ "reply": "once"|"always"|"reject", "message"?: string }`. **Preferred.**
- **`POST /session/{sessionID}/permissions/{permissionID}`** — body `{ "response": "once"|"always"|"reject" }`. **[SDK]** marked `@deprecated` in the v2 client.

Note the field name differs (`reply` vs `response`) — a real footgun.

**[OBSERVED]** Full round trip:

```
$ curl -X POST .../permission/per_fb8087174001g0CpdRjNHWr3qh/reply -d '{"reply":"once"}'
true    HTTP=200
```

and the resulting event:

```json
{"type":"permission.replied","properties":{"sessionID":"ses_…",
  "requestID":"per_fb8087174001g0CpdRjNHWr3qh","reply":"once"}}
```

**[OBSERVED]** After the reply, the blocked tool resumed and completed normally (`bash` → `exit: 0`). The `message` field on the reply body is **[INFERENCE]** a rejection reason passed back to the model; untested.

**[SPEC]** `GET /permission` lists all pending requests across sessions — essential for recovering state after an SSE reconnect (§10.3).

### 4.4 Semantics of the three replies

- `once` — allow this single invocation. **[OBSERVED]** verified end-to-end.
- `always` — **[INFERENCE]** allow and persist the generalised rule from `PermissionRequest.always` into the session ruleset. Not tested.
- `reject` — **[INFERENCE]** deny; the tool call presumably transitions to `ToolStateError`. Not tested.

### 4.5 Questions — a separate, parallel mechanism

Distinct from permissions: the agent asking the *user* a structured question (the `question` tool).

**[SPEC]** `QuestionRequest` (`id` matches `^que.*`):
```jsonc
{ "id":"que_…", "sessionID":"ses_…",
  "questions":[ { "question":"Complete question", "header":"Very short label (max 30 chars)",
                  "options":[{"label":"…","description":"…"}],
                  "multiple"?: false, "custom"?: true } ],
  "tool": { "messageID":"msg_…", "callID":"…" } }
```

Reply with `POST /question/{requestID}/reply` body `{ "answers": QuestionAnswer[] }` where **`QuestionAnswer` is itself `string[]`** — so `answers` is an array-of-arrays, one inner array per question, containing the selected labels. Or `POST /question/{requestID}/reject`. List pending via `GET /question`.

**[OBSERVED]** The `build` agent's ruleset contains **both** `{"permission":"question","action":"deny"}` and a later `{"permission":"question","action":"allow"}`; under last-wins the effective state is allow.

---

## 5. Plans and todos

### 5.1 Todo tools and data

**[OBSERVED]** `GET /experimental/tool/ids` returns the complete built-in tool list:

```json
["invalid","question","bash","read","glob","grep","edit","write","task",
 "webfetch","todowrite","todoread","websearch","codesearch","skill","apply_patch"]
```

**[SPEC]** `Todo` is minimal, and notably **all three fields are typed as bare `string`** with the enum only in the description:

```jsonc
{ "content": "Brief description of the task",
  "status":  "pending|in_progress|completed|cancelled",   // description only, not an enum
  "priority":"high|medium|low" }                          // description only, not an enum
```

Treat `status` and `priority` as open strings; do not generate a strict union.

### 5.2 Observing todo state

Three ways, all verified:

**[OBSERVED]** 1. The `todo.updated` event, fired the moment `todowrite` runs (before the tool part even reaches `completed`):
```json
{"type":"todo.updated","properties":{"sessionID":"ses_…",
  "todos":[{"content":"probe","status":"pending","priority":"medium"}]}}
```

**[OBSERVED]** 2. `GET /session/{sessionID}/todo` → `[{"content":"probe","status":"pending","priority":"medium"}]`.

**[OBSERVED]** 3. The `todowrite` `ToolPart` itself, whose `state.metadata.todos` mirrors the list and whose `title` is a summary:
```json
{"status":"completed","input":{"todos":[{"content":"probe","status":"pending","priority":"medium"}]},
 "output":"[\n  {\n    \"content\": \"probe\",\n    \"status\": \"pending\",\n    \"priority\": \"medium\"\n  }\n]",
 "title":"1 todos","metadata":{"todos":[…],"truncated":false},
 "time":{"start":1785498987198,"end":1785498987201}}
```

**Recommendation:** subscribe to `todo.updated` — it is the earliest and cleanest signal, and it is emitted even when the tool part is filtered out.

**[OBSERVED]** Subagent sessions have `todowrite`/`todoread` **denied** by default (§8.2), so todos are a root-session concept.

### 5.3 Plan mode

**[OBSERVED]** `plan` is a built-in **primary** agent: `{"name":"plan","mode":"primary","native":true,"description":"Plan mode. Disallows all edit tools."}`.

Switch to it per-message with `"agent": "plan"` in the prompt body, or per-session as the default agent.

**[OBSERVED]** Plan/build transitions are themselves permission-gated via the runtime-only permissions `plan_enter` and `plan_exit` seen in the `build` ruleset. **[INFERENCE]** the agent can request to leave plan mode and that surfaces as a normal `permission.asked` with `permission: "plan_enter"`/`"plan_exit"` — inferred from the naming and their presence in the ruleset; not observed firing.

---

## 6. Session persistence, resume, continuity

### 6.1 Where sessions live — this changed

**[OBSERVED]** In v1.3.0, sessions are stored in **SQLite**, not the JSON tree that older documentation describes:

```
/Users/choki/.local/share/opencode/
├── log/
├── opencode.db          ← sessions, messages, parts
├── opencode.db-shm
├── opencode.db-wal
├── snapshot/            ← git-object snapshots for revert
└── storage/             ← legacy JSON (migrated from)
```

**[OBSERVED]** The migration is explicit in the startup log: `Performing one time database migration` → `service=json-migration storage directory does not exist, skipping migration` → `sqlite-migration:done`.

**[OBSERVED]** `GET /path` reports the canonical locations:
```json
{"home":"/Users/choki","state":"/Users/choki/.local/state/opencode",
 "config":"/Users/choki/.config/opencode",
 "worktree":"/Users/choki/Dev/Yves/klein-kit","directory":"/Users/choki/Dev/Yves/klein-kit"}
```

**Do not read the DB directly.** Use the HTTP API; the storage format is clearly still in flux.

### 6.2 Resume

Sessions persist across server restarts and are addressed by `id`. Resume = `GET /session/{id}` + `GET /session/{id}/message`, then `POST .../prompt_async` to continue. There is no "open"/"attach" call.

**[CLI]** The CLI equivalents are `opencode --continue` (last session), `opencode --session <id>`, and `opencode --fork` (fork instead of continuing).

**[SPEC]** `GET /experimental/session` lists sessions **across all projects** (`GlobalSession` = `Session` + `project: ProjectSummary|null`), with `roots`, `cursor`, `search`, `limit`, `archived` params. **[OBSERVED]** it returned my sessions annotated with `"project":{"id":"global","worktree":"/Users/choki/Dev/Yves/klein-kit"}`.

### 6.3 Forking

**[SPEC]** `POST /session/{sessionID}/fork` body `{ messageID? }` → a new `Session`. Omitting `messageID` forks the whole session.

**[OBSERVED]**
```json
{"id":"ses_047f48d73ffe6xKZG3PGNaTGJ4","slug":"witty-canyon","projectID":"global",
 "directory":"/Users/choki/Dev/Yves/klein-kit","title":"subtask probe (fork #1)",
 "time":{"created":1785499185805,"updated":1785499185805}}
```

The server auto-titles forks `"<original title> (fork #N)"`. Note the fork has **no `parentID`** — forks are independent roots, unlike subagent children. `GET /session/{id}/children` will not find them.

### 6.4 Revert / unrevert — destructive, handle with care

**[SPEC]** `POST /session/{sessionID}/revert` body `{ messageID, partID? }` → `Session`; `POST .../unrevert` restores everything.

**[OBSERVED]** Revert writes the resulting state onto `Session.revert`:

```json
"revert": { "messageID":"msg_fb80aaece001DXGUb7o2nNc4za",
            "snapshot":"dfc969df70d4551d2dfc371713648dcbd0c32afc",
            "diff":"diff --git a/packages/core/src/create.ts b/packages/core/src/create.ts\ndeleted file mode 100644\n…" }
```

and `unrevert` clears it back to `null`.

> **[OBSERVED] This mutates the real working tree.** Reverting deleted `packages/core/src/create.ts` from disk; `unrevert` restored it (verified: 55 lines, matching the diff). Revert is implemented via git snapshots of the **whole worktree**, taken at each `step-start`/`step-finish`.
>
> **The danger:** the snapshot is worktree-wide, not scoped to files the session touched. **[OBSERVED]** my probe session's `patch` part claimed `packages/core/src/create.ts` and `packages/core/src/types/session.ts` even though the session only ran `echo` and `todowrite` — those files were modified concurrently by *other* work in the repo. Reverting such a session would roll back **unrelated concurrent changes**. klein-kit must treat revert as a destructive, explicitly-confirmed operation and should warn when other processes may be writing to the worktree.

**[SPEC]** `Config.snapshot` — *"Enable or disable snapshot tracking. When false, filesystem snapshots are not recorded and undoing or reverting is unavailable."* Setting `snapshot: false` via `OPENCODE_CONFIG_CONTENT` is the way to opt out of this behaviour entirely.

### 6.5 Sharing — publishes to the public internet

**[SPEC]** `POST /session/{sessionID}/share` → `Session` (now with `share.url`); `DELETE` to unshare.

**[OBSERVED]** Sharing is immediate, requires no confirmation, and produces a **public URL on a third-party host**:

```json
{"id":"ses_047f5516dffek9SFwIoMlzSC8t", …,
 "summary":{"additions":55,"deletions":0,"files":1},
 "share":{"url":"https://opncd.ai/share/oMlzSC8t"}}
```

Because `Session.summary.diffs` and the message history contain full file contents, **sharing uploads source code off the machine**. I unshared immediately (`DELETE` → `share` becomes `null`) and verified removal. klein-kit must never call this without explicit user intent, and should surface it as an outward-facing publish action.

**[SPEC]** `Config.share` controls policy globally: `'manual'` (share only via explicit command), `'auto'`, or `'disabled'`. Setting `share: "disabled"` in injected config is a good safety default for programmatic use.

### 6.6 Compaction

**[SPEC]** `POST /session/{sessionID}/summarize` body `{ providerID, modelID, auto?: false }` → `boolean`. Emits `session.compacted` (`{sessionID}`) and produces a `CompactionPart` (`{auto, overflow?}`) plus an `AssistantMessage` with `summary: true`. `Session.time.compacting` marks an in-progress compaction. **[SPEC]** `Config.compaction.auto` (default true) enables automatic compaction on context exhaustion.

---

## 7. Agents, modes, model selection

### 7.1 Built-in agents

**[OBSERVED]** `GET /agent` on a stock install returns 7:

| name | mode | native | hidden | purpose |
|---|---|---|---|---|
| `build` | primary | ✓ | | "The default agent. Executes tools based on configured permissions." |
| `plan` | primary | ✓ | | "Plan mode. Disallows all edit tools." |
| `general` | subagent | ✓ | | "General-purpose agent for researching complex questions and executing multi-step tasks." |
| `explore` | subagent | ✓ | | "Fast agent specialized for exploring codebases…" |
| `compaction` | primary | ✓ | ✓ | conversation summarisation (carries its own prompt) |
| `summary` | primary | ✓ | ✓ | internal |
| `title` | primary | ✓ | ✓ | session title generation |

**Filter out `hidden: true` agents** when presenting choices — they are internal machinery.

**[SPEC]** `Agent` (required `name, mode, permission, options`):
```jsonc
{ "name":"build", "description"?:"…", "mode":"subagent"|"primary"|"all",
  "native"?:true, "hidden"?:false, "color"?:"…", "prompt"?:"…",
  "temperature"?:0.2, "topP"?:0.9, "variant"?:"…",
  "model"?:{ "providerID":"…", "modelID":"…" },
  "permission": PermissionRuleset, "options":{}, "steps"?: 40 }
```

`mode` gates usability: `primary` = selectable as the driving agent, `subagent` = only invocable via `task`/`@`, `all` = both.

### 7.2 Custom agents

**[SPEC]** `Config.agent` is a map of name → `AgentConfig`:

```jsonc
"agent": {
  "reviewer": {
    "model": "anthropic/claude-sonnet-4-6",      // NOTE: a STRING here
    "variant": "…",                              // "Default model variant for this agent"
    "temperature": 0.2, "top_p": 0.9,
    "prompt": "You are a code reviewer…",
    "description": "Description of when to use the agent",
    "mode": "subagent",
    "hidden": false,                             // hide from @ autocomplete
    "color": "#FF5733",                          // hex or primary|secondary|accent|success|warning|error|info
    "steps": 40,                                 // "Maximum agentic iterations before forcing text-only response"
    "permission": PermissionConfig,
    "disable": false,
    "options": { … },                            // free-form passthrough — see §7.4
    "tools": { "edit": false },                  // @deprecated → use permission
    "maxSteps": 40                               // @deprecated → use steps
  }
}
```

**Type inconsistency worth encoding carefully:** `AgentConfig.model` is a **string** (`"provider/model"`), while `Agent.model` (runtime) and the prompt-body `model` are **objects** `{providerID, modelID}`. Our adapter must convert between the two forms.

**[SPEC]** `Config.mode` is the deprecated predecessor of `Config.agent`.

**[INFERENCE]** Markdown-file-based agent definitions (`.opencode/agent/*.md`) are widely used in OpenCode but are **not** visible in the OpenAPI schema, which only exposes the JSON form. I could not verify the markdown path — confirm against the docs before relying on it.

### 7.3 Selecting an agent per message

Three mechanisms, all **[SPEC]**:

1. `"agent": "plan"` in the prompt body — the direct route.
2. An `AgentPartInput` in `parts`: `{"type":"agent","name":"plan","source":{"value":"@plan","start":0,"end":5}}` — the @-mention form, carrying the source span.
3. `"agent"` on `SubtaskPartInput` — targets the subagent only (§8).

### 7.4 Model selection, variants, and provider passthrough

**[SPEC]** In a prompt body, always the object form:
```jsonc
"model": { "providerID": "opencode", "modelID": "north-mini-code-free" }
```
In config files, always the string form: `"model": "anthropic/claude-sonnet-4-6"` (`Config.model`, `Config.small_model` — *"Small model to use for tasks like title generation"*).

**[SPEC]** `Model` exposes rich capability data, which is how klein-kit should gate features:
```jsonc
{ "id":"glm-5", "providerID":"zhipuai", "name":"GLM-5", "family":"glm",
  "api":{ "id":"glm-5", "url":"https://open.bigmodel.cn/api/paas/v4", "npm":"@ai-sdk/openai-compatible" },
  "status":"active",                                  // alpha|beta|deprecated|active
  "cost":{ "input":1, "output":3.2, "cache":{"read":0.2,"write":0}, "experimentalOver200K"?:{…} },
  "limit":{ "context":204800, "output":131072, "input"?:… },
  "capabilities":{ "temperature":true, "reasoning":true, "attachment":false, "toolcall":true,
                   "input":{"text":true,"audio":false,"image":false,"video":false,"pdf":false},
                   "output":{…},
                   "interleaved":{"field":"reasoning_content"} },   // or boolean
  "release_date":"2026-02-11",
  "options":{}, "headers":{}, "variants":{} }
```

`capabilities.toolcall` and `capabilities.attachment` are the two to check before offering tool use or file attachments. `capabilities.interleaved` describes how the provider surfaces reasoning (`reasoning_content` vs `reasoning_details`).

**Variants** are OpenCode's reasoning-effort mechanism. **[SPEC]** `Model.variants` is `{ [variantName]: { …arbitrary } }`, and `variant?: string` appears on the prompt body, `UserMessage`, `AssistantMessage`, `Agent`, and `AgentConfig`. **[SPEC]** `ProviderConfig…variants[name].disabled` allows disabling one. **[OBSERVED]** every model on this machine had `"variants": {}` — no live example to confirm the naming convention (e.g. whether `"high"`/`"low"` are the conventional keys).

**[SPEC]** Raw provider passthrough is via `options`, which appears at three levels — `ProviderConfig.options` (with known keys `apiKey`, `baseURL`, `enterpriseUrl`), per-`Model.options`, and `AgentConfig.options` — all typed `additionalProperties: {}`. **[INFERENCE]** this is the escape hatch for provider-specific params (Anthropic `thinking` budgets, OpenAI `reasoning_effort`); the exact merge order is untested.

`temperature` and `top_p` are set on the **agent**, not per message — there is no `temperature` field on the prompt body. To vary temperature per call, klein-kit must define agents (via injected config) rather than pass it inline.

---

## 8. Subagents

### 8.1 Two invocation paths

**Path A — the `task` tool.** The model calls it itself; it appears in `/experimental/tool/ids`.

**Path B — a `SubtaskPartInput` in the prompt.** The client *forces* a subagent invocation:

```json
{"type":"subtask","agent":"general","description":"probe subagent",
 "prompt":"Reply with exactly the word SUBOK. Do not use any tools."}
```

**[OBSERVED]** Path B is **desugared by the server into a Path A `task` tool call**. Sending the subtask part produced this in the first assistant message:

```json
{"type":"tool","callID":"01KYW0NBPG0HKHC9WF2FF021GV","tool":"task",
 "state":{"status":"completed",
   "input":{"prompt":"Reply with exactly the word SUBOK. Do not use any tools.",
            "description":"probe subagent","subagent_type":"general"},
   "output":"task_id: ses_047f5512dffe21jcx8ZH44v3WD (…"}}
```

Note the input key is **`subagent_type`**, not `agent`, inside the tool call. And critically: **`state.output` begins with `task_id: ses_…`** — that string is the machine-readable link from the tool call to the child session.

### 8.2 Parent/child relationship

**[OBSERVED]** `GET /session/{parent}/children` after the run:

```json
[{"id":"ses_047f5512dffe21jcx8ZH44v3WD","slug":"silent-eagle","projectID":"global",
  "directory":"/Users/choki/Dev/Yves/klein-kit",
  "parentID":"ses_047f5516dffek9SFwIoMlzSC8t",
  "title":"probe subagent (@general subagent)",
  "summary":{"additions":0,"deletions":0,"files":0},
  "permission":[{"permission":"todowrite","pattern":"*","action":"deny"},
                {"permission":"todoread","pattern":"*","action":"deny"},
                {"permission":"task","pattern":"*","action":"deny"}],
  "time":{"created":1785499135698,"updated":1785499140062}}]
```

Four things to encode:

1. `parentID` is set (forks, by contrast, have none — §6.3).
2. Title convention: `"<description> (@<agent> subagent)"`.
3. The child inherits a ruleset that **denies `todowrite`, `todoread`, and `task`** — subagents cannot manage todos or spawn further subagents. This caps recursion at one level by default.
4. The child shares the parent's `directory` and `projectID`.

**[OBSERVED]** The child's messages carry `agent: "general"` and are fully readable via the normal `GET /session/{childID}/message`:

```
user      msg_fb80aaed3001B813sOO9tsC0y0  agent=general    text: "Reply with exactly the word SUBOK…"
assistant msg_fb80aaed5001ZqBHZ0qrQ2a7g7  agent=general  finish=stop
    step-start / reasoning / text("SUBOK") / step-finish
```

### 8.3 Event attribution

**[OBSERVED]** Child sessions emit on the **same `/event` stream** as the parent (§3.3) — 64 delta frames for the child interleaved with 32 for the parent, all on one connection. To build a nested view: filter events by `sessionID`, resolve unknown session IDs via `GET /session/{id}`, and attach to the parent through `parentID` (or match the `task_id:` prefix in the `task` tool's output).

**[OBSERVED]** The child's `session.idle` fires *before* the parent's — do not treat the first `session.idle` as turn completion.

---

## 9. Auth and config detection

### 9.1 Config file locations

**[OBSERVED]** From the startup log, the server probes three filenames in the global config dir, in this order:

```
service=config path=/Users/choki/.config/opencode/config.json  loading
service=config path=/Users/choki/.config/opencode/opencode.json loading
service=config path=/Users/choki/.config/opencode/opencode.jsonc loading
```

**[OBSERVED]** `GET /path` gives the resolved dirs: `config: /Users/choki/.config/opencode`, `state: /Users/choki/.local/state/opencode`, `home`, `worktree`, `directory`.

**[INFERENCE]** Project-level `opencode.json`/`opencode.jsonc` in the working directory are also loaded and merged over global (this is the near-universal pattern and matches `GET /config` returning the merged result), but I did not verify the project-level path or the merge order.

**[SDK]** `OPENCODE_CONFIG_CONTENT` injects config as a JSON string via env (§1.4).
**[OBSERVED]** `OPENCODE_SERVER_PASSWORD` enables Basic auth (§1.6).
**[OBSERVED]** `OPENCODE_BIN_PATH` overrides binary resolution in the npm shim (§1.3).

### 9.2 Reading and writing config

**[SPEC]** `GET /config` (merged, instance-scoped) and `GET /global/config`, both with `PATCH` counterparts taking a `Config`.

**[OBSERVED]** `GET /config` on this machine returned only the populated keys:
```json
{"$schema":"https://opencode.ai/config.json",
 "provider":{"ollama":{"name":"Ollama (local)","npm":"@ai-sdk/openai-compatible",
   "models":{…},"options":{"baseURL":"http://localhost:11434/v1"}}},
 "agent":{},"mode":{},"plugin":[],"command":{},"username":"choki"}
```

**[SPEC]** Full `Config` top-level keys: `$schema, logLevel, server, command, skills, watcher, plugin, snapshot, share, autoshare (dep), autoupdate, disabled_providers, enabled_providers, model, small_model, default_agent, username, mode (dep), agent, provider, mcp, formatter, lsp, instructions, layout (dep), permission, tools, enterprise, compaction, experimental`.

Ones that matter for a programmatic host: `share` (set `"disabled"`), `snapshot` (set `false` to disable worktree snapshots), `autoupdate` (`false` to stop the server self-upgrading), `default_agent`, `enabled_providers`/`disabled_providers`, `instructions` (extra instruction files), `skills.paths`.

### 9.3 Enumerating providers and models

**[SPEC]** `GET /config/providers` → `{ providers: Provider[], default: { [providerID]: modelID } }` — **only configured/usable providers**.
**[SPEC]** `GET /provider` → `{ all: […], default: {…}, connected: string[] }` — the full catalogue plus a `connected` list.

**[OBSERVED]** `GET /provider` returned **176 providers** in `all` (the entire models.dev catalogue — `openrouter` alone had 335 models, `nano-gpt` 617), but:

```json
"connected": ["opencode", "ollama"]
```

**`connected` is the field that matters.** `all` is a catalogue, not a capability list.

**[OBSERVED]** `GET /config/providers` returned exactly those two, with their models:
```
opencode -> ['north-mini-code-free','ling-3.0-flash-free','laguna-s-2.1-free',
             'deepseek-v4-flash-free','mimo-v2.5-free','big-pickle','nemotron-3-ultra-free']
ollama   -> ['gpt-oss:20b','llama3.2:latest','llama3.1:latest','qwen2.5-coder:14b',
             'wizard-vicuna-uncensored:13b','deepseek-r1:32b','llama3.2-vision:latest']
DEFAULT: {"opencode":"big-pickle","ollama":"llama3.2:latest"}
```

**[SPEC]** `Provider.source` ∈ `env|config|custom|api` tells you *why* a provider is present. **[OBSERVED]** `ollama` had `source: "config"` (from `opencode.json`), everything else `"custom"`.

### 9.4 Credentials

**[CLI]** `opencode auth list` (aliased from `opencode providers list`):

```
┌  Credentials ~/.local/share/opencode/auth.json
│
└  0 credentials
```

So credentials live in **`~/.local/share/opencode/auth.json`**, separate from config.

**[SPEC]** `Auth = OAuth | ApiAuth | WellKnownAuth`:
```jsonc
{ "type":"api", "key":"…" }
{ "type":"oauth", "refresh":"…", "access":"…", "expires":1234567890,
  "accountId"?:"…", "enterpriseUrl"?:"…" }
{ "type":"wellknown", "key":"…", "token":"…" }
```
Managed via `PUT /auth/{providerID}` and `DELETE /auth/{providerID}`. OAuth flows: `GET /provider/auth` lists methods, then `POST /provider/{providerID}/oauth/authorize` → `{url, method: "auto"|"code", instructions}` → `POST /provider/{providerID}/oauth/callback`.

**[OBSERVED]** `GET /provider/auth` describes interactive prompts declaratively, which lets a GUI render a login flow:
```json
{"openai":[{"type":"oauth","label":"ChatGPT Pro/Plus (browser)"},
           {"type":"oauth","label":"ChatGPT Pro/Plus (headless)"},
           {"type":"api","label":"Manually enter API Key"}],
 "github-copilot":[{"type":"oauth","label":"Login with GitHub Copilot",
   "prompts":[{"type":"select","key":"deploymentType","message":"Select GitHub deployment type",
               "options":[{"label":"GitHub.com","value":"github.com","hint":"Public"},
                          {"label":"GitHub Enterprise","value":"enterprise","hint":"Data residency or self-hosted"}]},
              {"type":"text","key":"enterpriseUrl","message":"Enter your GitHub Enterprise URL or domain",
               "when":{"key":"deploymentType","op":"eq","value":"enterprise"}}]}]}
```

### 9.5 Detecting "no provider configured"

**This machine is the illustrative case: `auth.json` has 0 credentials, yet two providers are connected and usable.** So credential count is the wrong test — `opencode` (Zen) ships a public API key (`"options":{"apiKey":"public"}`, with free models costing `{"input":0,"output":0}`), and `ollama` needs no credential at all.

**Recommended detection sequence:**
1. `GET /config/providers`. If `providers` is empty → nothing configured.
2. Otherwise pick a model: prefer `Config.model`, else `default[providerID]` for a connected provider, else the first model whose `capabilities.toolcall` is true and `status` is `active`.
3. Confirm at runtime — an unusable credential surfaces as a `ProviderAuthError` (`{providerID, message}`) on the assistant message or a `session.error` event, not at configuration time.

**[SPEC]** Also check `Model.status`: skip `deprecated`, and flag `alpha`/`beta`.

---

## 10. Gotchas

### 10.1 Version churn is extreme — and this is the biggest open risk

**[OBSERVED]** `npm view opencode-ai versions` returns **10,520 published versions**. The local install is `1.3.0`; npm `latest` is **`1.18.10`**. The OpenAPI document self-reports an unrelated `info.version` of `0.0.3`, so it cannot be used to detect API compatibility.

Everything in this document is verified against **1.3.0**. Given ~15 minor versions of drift to current `latest`, endpoint shapes may well have moved. Concretely:

- **Pin behaviour to `GET /global/health`'s `version`** and refuse to run against untested majors/minors.
- **Fetch `/doc` at startup** and validate that the endpoints we depend on exist, rather than assuming.
- Prefer **generating types from the live `/doc`** over vendoring a snapshot.

> **Single-sourcing caveat.** I was unable to corroborate any of this against `opencode.ai/docs` or the `sst/opencode` repository — the delegated web research did not return in time, so §1–§9 rest entirely on the local v1.3.0 install (its `/doc`, its vendored SDK, and live runs). That is authoritative for the binary klein-kit will spawn, and I consider the **[OBSERVED]** and **[SPEC]** claims solid. But it means I have **no independent confirmation** of: which of these endpoints are considered stable vs. internal, whether v1.3.0 predates a documented breaking change, the markdown-agent-definition path (§7.2), project-level config precedence (§9.1), and the intended semantics of `always`/`reject` replies (§4.4) and variants (§7.4). Re-run the doc research before finalising the adapter.

### 10.2 The v1/v2 SDK split

Restating §1.5 because it is the easiest way to ship a broken adapter: `@opencode-ai/sdk` (default export) targets `/session/{id}/…`; the **live server serves `/session/{sessionID}/…`**. Only `@opencode-ai/sdk/v2` matches. The two also differ in call convention (envelope vs flat). If you import the default entrypoint and it "mostly works", you are on a stale surface that omits `workspace`, `format`, and `variant`.

### 10.3 SSE reconnect loses events irrecoverably

**[OBSERVED]** Frames carry no `id:` field, so `Last-Event-ID` replay is impossible. Any dropped connection is a permanent gap in the stream.

Reconciliation strategy after reconnect:
1. `GET /session/{id}/message` — rebuild message/part state (authoritative).
2. `GET /session/{id}/todo` — todos.
3. `GET /permission` and `GET /question` — recover pending prompts that fired during the gap. **Without this step the agent deadlocks**, waiting on a permission whose `permission.asked` event you never saw.
4. `GET /session/status` — determine whether anything is still running (empty map ⇒ all idle).

Use the 10s `server.heartbeat` as a liveness detector: no frame for ~25–30s ⇒ reconnect.

### 10.4 Multi-directory and worktrees

**[OBSERVED]** One server handles many directories via the `?directory=` query param, spinning up an instance per directory on demand (`service=default directory=… creating instance` in the log). `?workspace=` scopes similarly.

Two rough edges:

**[OBSERVED]** No validation — a nonexistent path returns `200`:
```
GET /path?directory=/nonexistent-xyz
→ {"home":"…","worktree":"/","directory":"/nonexistent-xyz"}   HTTP=200
```

**[OBSERVED]** For a non-git directory, `worktree` silently degrades to `"/"`:
```
GET /path?directory=/Users/choki/Dev/Yves     (not a git repo)
→ {"worktree":"/","directory":"/Users/choki/Dev/Yves"}
```
Since revert/snapshot are worktree-scoped, a `worktree` of `/` is dangerous. **Validate that `worktree` is a sane prefix of `directory` before enabling snapshot-dependent features**, and consider `POST /project/git/init` to establish a real repo.

**[SPEC]** Git worktrees proper: `POST /experimental/worktree` (`{name?, startCommand?}`), `GET` (list), `DELETE` (`{directory}`), `POST /experimental/worktree/reset`. Events: `worktree.ready {name, branch}`, `worktree.failed {message}`. Workspaces are the newer abstraction: `POST/GET /experimental/workspace`, `DELETE /experimental/workspace/{id}`, `Workspace {id: wrk_…, type, branch, name, directory, extra, projectID}`, with `workspace.ready`/`workspace.failed`. **[OBSERVED]** both lists were empty here; untested beyond the schema. Being under `/experimental/`, expect churn.

### 10.5 Endpoint duplication and deprecation

- Permission replies: `POST /permission/{requestID}/reply` (`{reply}`) vs the **[SDK]**-deprecated `POST /session/{sessionID}/permissions/{permissionID}` (`{response}`). Different field names; use the former.
- Session listing: `GET /session` (per-directory) vs `GET /experimental/session` (cross-project, richer paging).
- Config: `GET /config` (instance/merged) vs `GET /global/config`.
- Deprecated config fields: `autoshare`→`share`, `mode`→`agent`, `maxSteps`→`steps`, `tools`→`permission`, `layout` (ignored).
- **[SPEC]** `OpencodeClient` v1 exposes the permission endpoint under the auto-generated name `postSessionIdPermissionsPermissionId` — a sign that route lacked an `operationId` at generation time and is not a stable surface.

### 10.6 Miscellaneous

- **ID prefixes** are load-bearing and regex-validated in the schema: `ses_`, `msg_`, `prt_`, `per_`, `que_`, `pty_`, `wrk_`. Useful for cheap client-side routing.
- **Timestamps** are epoch **milliseconds** everywhere.
- **`Todo.status`/`priority`** are `string`, not enums (§5.1) — don't generate strict unions.
- **`AssistantMessage.finish`** is `string`, not an enum (§2.8) — same caution.
- **`server.heartbeat`** is missing from the `Event` union (§3.1) — parsers must tolerate unknown types.
- **Empty `/session/status`** means all idle (§3.5), not "no sessions".
- **`GET /skill`** returns the **entire SKILL.md content** inline for every skill — potentially megabytes. **[OBSERVED]** it enumerated skills from `~/.claude/skills`, `~/.agents/skills`, and `~/.config/opencode/skills`, i.e. OpenCode reads Claude Code's skill directories.
- **`POST /log`** lets the client write into the server's log (`{service, level, message, extra}`) — handy for correlating adapter and server logs.
- **CORS/mDNS**: `--cors <domains…>` and `--mdns` (which **flips the default hostname to `0.0.0.0`**, exposing the server on the LAN — combine with `OPENCODE_SERVER_PASSWORD` or avoid).
- **`opencode attach <url>`** **[CLI]** connects a TUI to an already-running server — useful for debugging a klein-kit-spawned server interactively.
- **Cleanup**: `POST /instance/dispose` (one directory) and `POST /global/dispose` (everything) before killing the process.

---

## Appendix A — Minimal end-to-end flow (recommended shape)

```
1.  spawn: <resolved-binary> serve --port <p> --hostname 127.0.0.1
    env: OPENCODE_SERVER_PASSWORD=<random>, OPENCODE_CONFIG_CONTENT={"share":"disabled",…}
    (spawn detached; kill the process group, not the shim — §1.3)
2.  poll GET /global/health until {"healthy":true,"version":"1.3.0"}   (§1.2)
3.  GET /doc            → validate required endpoints exist            (§10.1)
4.  GET /config/providers → choose {providerID, modelID}               (§9.3/9.5)
5.  GET /agent          → filter hidden, choose primary agent          (§7.1)
6.  OPEN GET /event     (SSE) BEFORE prompting                         (§3)
7.  POST /session       {title, permission:[…]}          → ses_…       (§2.2)
8.  POST /session/{id}/prompt_async {model, agent, parts:[…]} → 204    (§2.3)
9.  consume events:
      message.updated        → message metadata, tokens, cost, finish
      message.part.updated   → parts (tool state machine, patches)
      message.part.delta     → streaming text/reasoning
      todo.updated           → plan state
      permission.asked       → POST /permission/{requestID}/reply {reply}
      question.asked         → POST /question/{requestID}/reply {answers}
      session.error          → surface error (note: fields optional)
      session.idle (matching ROOT sessionID) → turn complete           (§3.5, §8.3)
10. GET /session/{id}/message → reconcile; sum tokens across ALL
    assistant messages sharing the user message's parentID             (§2.7)
11. teardown: POST /instance/dispose → kill process group
```

## Appendix B — Artifacts

Captured to the session scratchpad (`/private/tmp/claude-501/-Users-choki-Dev-Yves-klein-kit/952bd0c2-9d9b-4e23-bb39-7610f360239a/scratchpad/`), and worth copying into the repo if we want them as fixtures:

- `openapi.json` — the full 145 KB OpenAPI 3.1.1 document from `GET /doc` (87 paths, 153 schemas).
- `sse1.txt` — 275-frame SSE capture: todowrite + bash with a permission round trip.
- `sse2.txt` — SSE capture of a subagent (`subtask` → `task` → child session), parent and child interleaved.
- `provider.json`, `cfgprov.json` — provider catalogue and connected-provider output.

## Appendix C — Cleanup performed

For transparency, this research mutated real state; all of it was reverted:

- Four probe sessions created and **deleted** (`DELETE /session/{id}` → `true` each; `GET /session` → `[]`).
- One session was **shared**, producing the public URL `https://opncd.ai/share/oMlzSC8t`. This published session content — including the contents of `packages/core/src/types/session.ts` — to a third-party host. I **unshared** it immediately (`DELETE .../share`; `share` field verified `null`). Because content may have been cached or indexed in that window, this is noted rather than treated as fully undone. Sharing should never be exercised again without explicit user intent (§6.5).
- One session was **reverted**, which deleted `packages/core/src/create.ts` from the working tree; `unrevert` restored it. Verified intact afterwards (`create.ts` 55 lines, `types/session.ts` 134 lines) (§6.4).
- Three `opencode serve` processes started on ports 47331–47333; all confirmed terminated (`pgrep -fl "opencode serve"` → none; all three ports refuse connections).
