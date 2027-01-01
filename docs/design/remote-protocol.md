# klein-remote/1 — wire protocol for `@klein-kit/server` and `@klein-kit/client`

The 0.3 packages still use protocol version 1. This document covers the original session protocol. See the [wire types](../../packages/protocol/src/index.ts) for the complete current contract, including optional capabilities negotiated through `client.hello` or upgrade headers.

## Goals

- Run klein-kit sessions on one machine, drive them from another. `@klein-kit/client`
  returns objects that implement the core `AgentSession` / `Turn` interfaces, so code
  written against `@klein-kit/core` works unchanged against a remote server.
- Sessions are owned by the server and survive client disconnects. A phone can fire a
  turn, drop off, and a laptop can reattach and watch the same session.
- Reconnects are cheap: sequence-numbered events with bounded replay, full-snapshot
  fallback when the gap is too large.

## Optional features

- [Machine operations](../../packages/protocol/src/machines.ts) cover workspace transfers, jobs and terminals. The host controls access to compute.
- [Screen control](../../packages/protocol/src/remote.ts) uses a separate media socket on hosts that enable it.
- [Pairing codes](../../packages/protocol/src/pair-code.ts) let a client exchange a short-lived code for credentials.

### Streamed terminals

A server with `terminal-stream` takes `stream: true` in `terminal.open` and answers with a number, `stream`, that stands for the terminal on this socket. From then on neither side asks or confirms:

```json
{ "t": "term", "n": 3, "data": "ls\r" }                  client → server, what was typed
{ "t": "term", "n": 3, "data": "ls\r\n" }               server → client, output
{ "t": "term", "n": 3, "used": 9120 }                    client → server, how much output it used since it last said so
{ "t": "term", "n": 3, "data": "", "exitCode": 0 }       server → client, the last one; or "error"
```

The server keeps at most 256 K characters on their way or unused, and stops reading from the shell when its own buffer is full too. A client says what it used at least every 8 K characters, and something at least every 15 seconds: the server closes a terminal it heard nothing of for 45. Resizing and closing are requests as before. Without `stream`, output is read with `terminal.read`.

### Opening a saved chat again

`session.history` returns a desktop's saved conversation. With `history-changes` a client can name the one it has: `{ sessionId, ifNoneMatch }`, `""` for none. The answer then has an `etag`, and if the server still knows which rows that history had, `changes` in place of the rows:

```json
{ "seq": 812, "messages": [], "etag": "…", "changes": { "base": "…",
  "messages": [{ "keep": [0, 300] }, { "add": [{ "role": "user", "text": "…" }] }],
  "timeline": { "userOffset": 0, "items": [{ "keep": [0, 40] }, { "keep": [44, 1306] }, { "add": [{ }] }] } } }
```

Each list is put together from front to back: `keep` takes so many rows from an index of the client's list, `add` brings new ones. The server remembers hashes of the rows, not the rows, for 50,000 rows over all chats.

### What changed in the session list

With `push-sync` the server pushes the whole session list whenever something in it changes. A client that also activates `session-list-changes` gets `{ "t": "sessions.changed", "changes", "etag" }` instead, as long as the server knows which list the client has: the last one pushed, or the one named by `ifNoneMatch` in `session.list` with `stopped: true`. `changes.base` is that list's etag. A client that holds another list drops the frame and asks for `session.list`. The server remembers the last eight lists; for an older one, or when the order changed, it sends everything.

## Transport

The session socket carries JSON text frames.

### Compressed texts

`permessage-deflate` is on where both sides offer it, but it only refers back 32 KB. To clients that activated `zstd` the server sends texts of 512 bytes or more as binary messages instead:

| Bytes | |
| --- | --- |
| 0 | 1: a new zstd stream begins. 2: the last one goes on. 0: nothing follows, and the stream is over |
| 1 to 4 | Length of the text in UTF-8 bytes, big endian |
| 5 and on | The stream's next piece, flushed. It unpacks to exactly this text |

The text is a frame as if it had come by itself, in this place among the others. The stream's window is 2^22 bytes. Clients give up on the connection, and on `zstd`, when a piece unpacks to more than it said or the text is longer than 100 MB. The server ends the stream after a minute without use, so neither side holds its memory. Nothing a client sends is compressed this way.

- Endpoint: `ws://host:port/ws`. Default port **12199** (`0x2FA7` — International
  Klein Blue, `#002FA7`).
- `GET /healthz` answers `{ "name": "klein-kit-server", "protocol": 1 }`.
- Send the token through the `Authorization: Bearer` header or the `klein-token.` WebSocket subprotocol. Legacy clients can use `?token=`. Failed auth closes the socket with code **4401**.
- On accept, the server sends `{ "t": "hello", "protocol": 1, "version": "<pkg>" }`
  before anything else. Clients must reject a `protocol` they don't speak.
- Server pings every 30 s and terminates unresponsive sockets. Idle clients may send
  a `ping` op; there is no client-side WS ping in browsers.

Ordering: frames on one socket are strictly ordered; events for one session are
delivered in ascending `seq` with no gaps (except an explicit snapshot reset).

## Framing

Client → server (request):

```json
{ "t": "req", "id": 7, "op": "prompt", "params": { ... } }
```

`id` is a client-chosen number, unique per socket. Every request gets exactly one reply:

```json
{ "t": "res", "id": 7, "ok": true, "result": { ... } }
{ "t": "res", "id": 7, "ok": false, "error": { "code": "SESSION_CLOSED", "message": "...", "provider": "codex", "capability": null } }
```

Server → client (session event, only for sessions this socket is attached to):

```json
{ "t": "evt", "sessionId": "…", "seq": 42, "event": { /* AgentEvent, verbatim */ } }
```

`event` is the core `AgentEvent` exactly as the hosted session emitted it — same
envelope (`provider`, `sessionId`, `turnId`, `timestamp`, `raw`). The wire adds only
`seq`.

## Error codes

`error.code` is a core `KleinErrorCode` (`PROVIDER_NOT_INSTALLED`,
`PROVIDER_NOT_AUTHENTICATED`, `CAPABILITY_UNSUPPORTED`, `SESSION_CLOSED`,
`TURN_FAILED`, `PROTOCOL_ERROR`) or one of the transport-level additions:
`NOT_FOUND` (unknown sessionId/requestId), `BAD_REQUEST`, `UNAUTHORIZED`,
`CONNECTION_LOST` (client-side only), `INTERNAL` (unexpected server failure).
The client rethrows core error classes by code, so `catch (e instanceof
CapabilityUnsupportedError)` works remotely. `error.capability` carries the
capability name when the code is `CAPABILITY_UNSUPPORTED`.

## Operations

| op | params | result |
|---|---|---|
| `ping` | `{}` | `{}` |
| `detect` | `{ providers? }` | `{ statuses: ProviderStatus[] }` |
| `session.create` | `{ provider, options? }` | `Snapshot` (auto-attaches) |
| `session.resume` | `{ provider, nativeSessionId, options? }` | `Snapshot` (native resume; auto-attaches) |
| `session.attach` | `{ sessionId, afterSeq?, epoch? }` | `{ snapshot, replay }`. `epoch` is the snapshot's that `afterSeq` came with: a server that started over numbers its events anew and answers with a snapshot. |
| `session.detach` | `{ sessionId }` | `{}` |
| `session.list` | `{}` | `{ sessions: SessionInfo[] }` |
| `session.close` | `{ sessionId }` | `{}` — closes the hosted session for everyone |
| `prompt` | `{ sessionId, turnId, input, options? }` | `{ turnId, deduped? }` |
| `cancelQueued` | `{ sessionId, turnId }` | `{ canceled: boolean }` |
| `interrupt` | `{ sessionId }` | `{}` |
| `respond` | `{ sessionId, requestId, response }` | `{}` |
| `setModel` | `{ sessionId, model }` | `{}` |
| `session.setAccount` | `{ sessionId, account }` | `{}`. From the next turn on. With the `accounts` capability, like the two below. |
| `accounts.list` | `{ provider }` | `{ accounts, switching }`: id, name and standing of the accounts in use there, never their sign-in. |
| `accounts.prefer` | `{ provider, account }` | `{}`. For sessions without an account of their own. |
| `listModels` | `{ sessionId }` | `ModelInfo[]` |
| `setPermissionMode` | `{ sessionId, mode }` | `{}` |

`session.create`/`session.resume` params mirror core's `CreateAgentOptions` /
`ResumeSessionOptions` minus `onPermissionRequest` (functions don't serialize —
permission flow below). `cwd`, `env`, `binaryPath` refer to the **server** machine.

### Snapshot

```ts
interface Snapshot {
  sessionId: string;          // hosted session's core id; the client mirror adopts it
  provider: ProviderId;
  capabilities: ProviderCapabilities;
  nativeSessionId?: string;
  model?: string;             // latest known, from session.started / model.changed
  live: boolean;              // false once session.ended was emitted
  seq: number;                // last event seq at snapshot time
  taskState: TaskState;
  usage: Usage;
  activeTurnId?: string;      // running turn, excluded from queuedTurns
  queuedTurns: QueuedTurn[];
  pendingPermissions: PermissionRequest[];
  settledTurns: SettledTurn[]; // ring of recent results, for gap recovery
}
type SettledTurn =
  | { turnId: string; outcome: "completed"; result: TurnResult }
  | { turnId: string; outcome: "failed"; error: ErrorInfo };
```

### Attach & replay

Every session keeps a ring buffer of its stamped events (`maxBufferedEvents`,
default 5000) with a monotonically increasing per-session `seq` starting at 1.

- `afterSeq` provided and the buffer still covers `afterSeq + 1 …`: reply
  `{ snapshot, replay: "cursor" }`, then send the missed events as ordinary `evt`
  frames (original `seq`s), then live events. Nothing is lost.
- Otherwise: reply `{ snapshot, replay: "snapshot" }`. The client must rebuild its
  read model from the snapshot; the event gap is unrecoverable. Clients surface a
  synthetic `notice` (warning) event so UIs can say "some output was missed".

Subscription registration and snapshot construction happen atomically on the server
(single-threaded), so no event can fall between snapshot and stream.

### Prompt idempotency

`turnId` is generated by the **client** (UUID) and passed to the hosted session via
core `TurnOptions.turnId`. The server remembers every accepted `turnId` per session;
a re-sent `prompt` with a known id replies `{ turnId, deduped: true }` and queues
nothing. Clients therefore re-send prompts whose reply never arrived after a
reconnect, safely.

### Permissions

The hosted session is created **without** a server-side permission handler, so
`ask`-mode requests stay pending on the server. `permission.requested` events flow to
all attached clients; whichever answers first wins via `respond`. A second `respond`
for the same request fails with `NOT_FOUND`; clients treat that as benign.
A client-side `onPermissionRequest` handler is invoked by the client mirror and its
answer forwarded automatically (the mirror also defaults `permissionMode` to `"ask"`
when a handler is supplied, matching core).

### Session lifecycle

- Hosted sessions outlive sockets. `session.detach` (or dropping the socket) never
  interrupts a turn.
- After a session ends (`session.ended`), the server keeps its record, buffer, and
  snapshot for `retainClosedMs` (default 5 min) so late clients can catch up, then
  drops it. `session.list` reports `status: "live" | "ended"`.
- `close()` on a client mirror sends `session.close` — it ends the hosted session for
  every client, matching core semantics. Use `detach()` (client extension) to leave a
  session running.

## Workflows

`@klein-kit/orchestrate` workflows run server-side through the same socket.
Definitions are plain JSON, so they travel as-is; every `WorkflowEvent`
(including per-step tagged agent events) streams back as a `wfevt` frame with
its own per-workflow `seq`, using the same ring buffer, attach/replay, and
retention machinery as sessions.

| op | params | result |
|---|---|---|
| `workflow.run` | `{ workflowId, definition, options? }` | `WorkflowSnapshot` (auto-attaches) |
| `workflow.attach` | `{ workflowId, afterSeq? }` | `{ snapshot, replay }` |
| `workflow.detach` | `{ workflowId }` | `{}` |
| `workflow.cancel` | `{ workflowId }` | `{}` — aborts; in-flight turns interrupted |
| `workflow.list` | `{}` | `{ workflows: WorkflowSnapshot[] }` |

- `workflowId` is **client-generated**; re-sending `workflow.run` with a known
  id replies with the current snapshot instead of double-running.
- The definition is validated before the run starts; invalid definitions fail
  `workflow.run` with `BAD_REQUEST`.
- After the run settles, the server appends a wire-only
  `{ type: "workflow.settled", result?, error? }` event — orchestrate's own
  completion events don't carry the full `WorkflowResult`.
- A canceled run may still settle with partial results (orchestrate semantics);
  the snapshot's `status: "canceled"` is the authoritative signal.
- Client API: `client.runWorkflow(def)` returns a handle **synchronously**
  (like core's `prompt()`): await it for the `WorkflowResult`, iterate it for
  events, `cancel()`/`detach()` it. Sessions the workflow's agents open on the
  server are not individually attachable in v1.

## Ordering guarantees

Two rules make the stream seam-free:

1. **Server**: subscriber registration, snapshot, and replay computation are
   one synchronous step, and all frames for an attach are held until the
   request's own reply is on the wire — a client never sees an event for a
   session/workflow before the response that introduced it.
2. **Client**: frames can still arrive in the same network burst as the reply
   (processed synchronously, before the reply's await continuation runs), so
   workflow mirrors are registered before their request is sent, and session
   events without a mirror are buffered and drained on adoption, deduped by
   seq.

## Client reconnect rules

The connection supervisor is the only retry owner; the transport makes exactly one
attempt per session handle.

1. Exponential backoff 250 ms → 16 s (×2, full jitter), retry forever on transient
   failures. A connection stable for 30 s resets the ladder.
2. `UNAUTHORIZED` / protocol mismatch → state `blocked`; no timer-burning retries
   until `connect()` is called again with new credentials.
3. On reconnect: re-`session.attach` every mirrored session with `afterSeq =
   lastSeq`, then re-send unacknowledged prompts (idempotent by `turnId`).
4. In-flight non-prompt requests at disconnect reject with `CONNECTION_LOST`; turns
   are settled by replayed events, not by request replies.
5. `session.attach` → `NOT_FOUND` (server restarted, retention expired): the mirror
   emits `session.error` + `session.ended` locally and fails pending turns.
6. On `replay: "snapshot"`, local pending turns are settled from
   `snapshot.settledTurns`; a pending turn absent from settled, queued, and active
   state fails with `TURN_FAILED` ("result lost during disconnect").
7. Transport failure ≠ domain failure: a failed request never tears down the socket,
   and a socket drop never marks mirrors dead (only rule 5 does).

## Core changes this protocol relies on

1. `TurnOptions.turnId?: string` — caller-supplied turn id (BaseSession uses it
   instead of generating one) so client-issued ids match server events.
2. `BaseSession` uses the global `crypto.randomUUID()` instead of `node:crypto`, so
   core's root import graph is browser-safe (adapters stay lazy dynamic imports).

## Pairing links

Servers advertise themselves to mobile clients as a `klein://connect` URI,
rendered as a QR code by `klein serve` and by the desktop app's
"Connect Mobile Device" dialog:

```
klein://connect?url=<ws endpoint>&token=<bearer token>&name=<human label>
```

`url` and `token` are required; `name` is a display label (typically the
hostname). Clients that register the `klein` URL scheme also pair when the
code is scanned by the system camera.

## Future work

- Scoped tokens; WS tickets so tokens stay out of URLs.
- Buffered delivery mode for low-power clients (flush deltas at interaction
  boundaries).
- Optional SQLite event persistence for server-restart survival.
