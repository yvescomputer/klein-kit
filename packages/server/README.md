# @klein-kit/server

**Host [`@klein-kit/core`](https://github.com/yvescomputer/klein-kit/tree/main/packages/core) sessions on one machine, drive them from another.** A small WebSocket daemon speaking klein-remote/1: sessions survive client disconnects, events replay by sequence cursor on reconnect, and any number of clients can watch the same session.

```ts
import { startServer } from "@klein-kit/server";

const server = await startServer(); // 127.0.0.1:12199 (0x2FA7 — International Klein Blue)
console.log(server.url, server.token);
```

Or from the repo CLI: `pnpm cli -- serve [--port <n>] [--host <addr>] [--token <secret>]`.

- **Sessions outlive sockets** — fire a turn from a phone, drop off, reattach from a laptop; the turn queue, pending permissions, and task state all live server-side.
- **Cheap reconnects** — per-session event ring buffer (default 5000); clients reattach with `afterSeq` and get exactly the missed events, or a full snapshot when the gap is too large.
- **Idempotent prompts** — turn ids are client-generated; a re-sent prompt after a flaky socket never double-queues.
- **Single bearer token, loopback by default** — reach it from other devices over SSH or Tailscale; failed auth closes the socket with code 4401.
- **Permission flow across the wire** — approval requests fan out to every attached client as events; first answer wins.
- **Full session parity** — remote mirrors can discover and select models through the same `listModels()` / `setModel()` API as local sessions.
- **Workflows too** — [`@klein-kit/orchestrate`](https://github.com/yvescomputer/klein-kit/tree/main/packages/orchestrate) definitions are plain JSON; dispatch one from a phone, let the machine grind, reattach later for the result.

Ended sessions stay attachable for 5 minutes (`retainClosedMs`). The counterpart client is [`@klein-kit/client`](https://github.com/yvescomputer/klein-kit/tree/main/packages/client); the wire contract lives in [`@klein-kit/protocol`](https://github.com/yvescomputer/klein-kit/tree/main/packages/protocol) and `docs/design/remote-protocol.md`.

Full docs: [github.com/yvescomputer/klein-kit](https://github.com/yvescomputer/klein-kit#readme) · MIT © Yves Computer Company
