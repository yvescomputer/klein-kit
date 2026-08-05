# @klein-kit/protocol

**Wire types and constants for klein-remote/1** — the WebSocket protocol between [`@klein-kit/server`](https://github.com/yvescomputer/klein-kit/tree/main/packages/server) and [`@klein-kit/client`](https://github.com/yvescomputer/klein-kit/tree/main/packages/client). Types only (frames, operations, snapshots, error codes) plus a handful of constants; `AgentEvent` and friends travel over the wire exactly as [`@klein-kit/core`](https://github.com/yvescomputer/klein-kit/tree/main/packages/core) defines them.

You only need this package directly when implementing your own client or server for the protocol. The human-readable contract lives in [`docs/design/remote-protocol.md`](https://github.com/yvescomputer/klein-kit/blob/main/docs/design/remote-protocol.md).

Default port: **12199** (`0x2FA7` — International Klein Blue, `#002FA7`).

Full docs: [github.com/yvescomputer/klein-kit](https://github.com/yvescomputer/klein-kit#readme) · MIT © Yves Computer Company
