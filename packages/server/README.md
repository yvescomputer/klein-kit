# @klein-kit/server

**Host [`@klein-kit/core`](https://github.com/yvescomputer/klein-kit/tree/main/packages/core) sessions on one machine, drive them from another.** A small WebSocket daemon speaking klein-remote/1: sessions survive client disconnects, events replay by sequence cursor on reconnect, and any number of clients can watch the same session.

```ts
import { startServer } from "@klein-kit/server";

const server = await startServer(); // 127.0.0.1:12199 (0x2FA7 — International Klein Blue)
console.log(server.url, server.token);
```

Or run its `klein` command: `klein serve [--project <path>] [--port <n>] [--host <addr>]` (from the repo: `node packages/server/dist/cli.js serve`; see `--help`). The Klein desktop app's own `klein` command runs `klein serve` too, and also opens folders in the app.

- **Sessions outlive sockets** — fire a turn from a phone, drop off, reattach from a laptop; the turn queue, pending permissions, and task state all live server-side.
- **Cheap reconnects** — per-session event ring buffer (default 5000); clients reattach with `afterSeq` and get exactly the missed events, or a full snapshot when the gap is too large.
- **Idempotent prompts** — turn ids are client-generated; a re-sent prompt after a flaky socket never double-queues.
- **Single bearer token, loopback by default** — reach it from other devices over SSH, Tailscale, or TLS with a pinned certificate; failed auth closes the socket with code 4401.
- **Permission flow across the wire** — approval requests fan out to every attached client as events; first answer wins.
- **Workflows too** — [`@klein-kit/orchestrate`](https://github.com/yvescomputer/klein-kit/tree/main/packages/orchestrate) definitions are plain JSON; dispatch one from a phone, let the machine grind, reattach later for the result.

## Hardening options

```ts
const server = await startServer({
  host: "0.0.0.0",
  projects: () => [{ name: "app", path: "/home/me/app" }], // also the cwd allowlist
  permissionModes: ["read-only", "ask", "accept-edits"],   // no full-auto remotely
  idleSessionTimeoutMs: 30 * 60_000,                       // default; 0 disables
  tls: { cert: certPem, key: keyPem },                     // wss://
});
console.log(server.certFingerprint); // pin this on the client
server.setToken(newToken);           // rotates and kicks every client (close 4401)
await server.close();                // awaits hosted sessions (closeTimeoutMs, default 10 s)
```

- **Session options are allowlisted.** Remote `session.create`/`session.resume` honor only `cwd`, `additionalDirectories`, `model`, `reasoningEffort`, `permissionMode`, and `systemPrompt`. The server ignores and logs `binaryPath`, `env`, `mcpServers`, `providerOptions`, and unknown keys. It also filters workflow definitions. Per-turn options keep only `model`, `reasoningEffort`, and `fastMode`. For Codex, set `fastMode` to `true` for Fast, `false` for standard speed, or omit it to keep the thread’s current speed.
- **`projects` restricts cwd.** When set, every session/workflow cwd must be absolute and resolve (after symlinks) inside one of the projects, otherwise the op fails with `BAD_REQUEST`; the resolved path is what the session gets. Without `projects`, any cwd is accepted — token holders get the whole disk.
- **`permissionModes`** limits the modes clients may pick (create/resume, `setPermissionMode`, workflows). A session without an explicit mode counts as `accept-edits`. Workflow `verify` steps run raw shell commands and need `full-auto` in the list.
- **Token transport.** Clients may present the token as `Authorization: Bearer <token>`, as a `klein-token.<base64url(token)>` WebSocket subprotocol next to `klein-remote.v1` (browsers), or as `?token=` (legacy). Bad tokens and `setToken()` rotations close the socket with 4401.
- **TLS.** With `tls` the server listens on `wss://` and exposes `certFingerprint` (lowercase hex SHA-256 of the certificate DER, no colons) so clients can pin a self-signed certificate.
- **`models.list { provider }`** answers a provider's models without a client session: the server asks a throwaway session (in the safest allowed mode) that is never listed or attachable, and always closes it.
- **Context handoff.** When the paired desktop or standalone server advertises `handoff` in `hello.threadActions`, use `session.handoff` with the next prompt's `sessionId`, `turnId`, `input` and optional `options`, plus `from` (current provider), `provider` (destination) and optional `model`. The thread must be idle. Retry with the same turn ID after a disconnect. Ordinary `prompt` calls can include `expectedProvider` to reject delivery if another device has switched agents.
- **Idle reaping.** A hosted session with no attached clients and nothing left to do is closed after `idleSessionTimeoutMs` (default 30 min). A turn in flight, an open approval, a background command or sub-agent postpones the clock until it settles; an agent that scheduled its own wake-up is left running.
- **Uploads** go to a private `mkdtemp` directory (0700, files 0600) that is removed on `close()`; files older than `uploadRetentionMs` (default 24 h) are swept. Oversized uploads (`maxUploadBytes`, default 25 MiB) are rejected from the base64 length before decoding, and WebSocket frames are capped at `maxPayloadBytes` (default: the base64-encoded upload cap + 1 MiB). The hello frame advertises the effective cap as `maxUploadBytes`, so clients can refuse a file before sending a frame that would close the socket.

Ended sessions stay attachable for 5 minutes (`retainClosedMs`). The counterpart client is [`@klein-kit/client`](https://github.com/yvescomputer/klein-kit/tree/main/packages/client); the wire contract lives in [`@klein-kit/protocol`](https://github.com/yvescomputer/klein-kit/tree/main/packages/protocol) and `docs/design/remote-protocol.md`.

## Machines

Check the `machines` capability before requesting `machine.status`.
Interactive terminals, background commands and worktrees for a chat or command require explicit host
opt-in (`klein serve --compute` or `machine.allowCompute` on an embedded
server) and full-auto availability. They allow paired clients to run shell
commands under the server account. See the [remote compute guide](https://github.com/yvescomputer/klein/blob/081170ddfdcf6841edabb0c5f396d09f275adc2d/docs/remote-compute.md)
and [machine operations](https://github.com/yvescomputer/klein-kit/blob/v1.4.0-next.1/packages/protocol/src/machines.ts).

Check for the separate `terminal` capability before calling `terminal.open`
with `cols`, `rows` and an optional absolute `cwd`. Keep one `terminal.read`
pending on the same socket and render each `data` chunk in order. An empty
chunk can be a heartbeat. A final chunk with `exitCode` ends the stream.
Use `terminal.write` for input (at most 32,768 UTF-16 code units per call),
`terminal.resize` when the grid changes and `terminal.close` when done.
All four take the returned `id`. An open shell uses one task slot, and
its data stays out of the command log. Disconnects and abandoned readers
end the shell. Open a fresh session after reconnecting.

## Remote control

With `remoteControl` (a `RemoteControlHost`) and `tls`, paired devices can see
and operate this computer's screen. The host decides which screens exist and
who may open them; the server advertises `remote-control`, hands out tickets
and carries video and input on a second WebSocket at `/remote`. A ticket opens
one connection within 15 seconds and dies with the control socket that asked
for it. View-only sessions can't send input. Messages are never logged.
See the [wire format](https://github.com/yvescomputer/klein-kit/blob/v1.4.0-next.1/packages/protocol/src/remote.ts), the
[host interface](https://github.com/yvescomputer/klein-kit/blob/v1.4.0-next.1/packages/server/src/remote-control.ts) and the
[internals](https://github.com/yvescomputer/klein/blob/081170ddfdcf6841edabb0c5f396d09f275adc2d/docs/remote-control-internals.md).

Full docs: [github.com/yvescomputer/klein-kit](https://github.com/yvescomputer/klein-kit#readme) · MIT © Yves Computer Company
