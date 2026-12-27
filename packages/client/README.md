# @klein-kit/client

**Drive remote klein-kit sessions through the exact `AgentSession` API.** Connect to a [`@klein-kit/server`](https://github.com/yvescomputer/klein-kit/tree/main/packages/server) and get back objects implementing [`@klein-kit/core`](https://github.com/yvescomputer/klein-kit/tree/main/packages/core)'s `AgentSession` / `Turn` interfaces — code written against core works unchanged when the agent runs on another machine.

```ts
import { connect } from "@klein-kit/client";

const client = await connect("ws://127.0.0.1:12199", { token });
const session = await client.createAgent({ provider: "codex", cwd: "/repo" });

const turn = session.prompt("fix the failing test");
for await (const event of turn) render(event);       // same AgentEvent stream as core
const result = await turn;
```

- **No third-party runtime dependencies** — uses the global `WebSocket` (browsers, Node ≥ 22); on Node 20/21 pass `webSocket: (url, init) => new WS(url, init.protocols, init)` with the `ws` package.
- **Token stays out of URLs** — two-parameter factories receive `init.headers` (`Authorization: Bearer …`) and `init.protocols` (`klein-remote.v1` plus a `klein-token.…` subprotocol, which is how the global `WebSocket` carries it). One-parameter factories still get `?token=` for compatibility.
- **Certificate pinning** — for a `wss://` server with a self-signed certificate, pass `fingerprint: server.certFingerprint` (hex SHA-256; colons/case ignored) together with a `ws` factory. The client opens the TLS connection itself and checks the pin before the handshake or token is sent; a mismatch fails with `UNAUTHORIZED` and blocks reconnects. Node only.
- **Remote workflows** — `client.runWorkflow(def)` dispatches an [`@klein-kit/orchestrate`](https://github.com/yvescomputer/klein-kit/tree/main/packages/orchestrate) workflow to the server and returns a handle synchronously: await it for the result, iterate it for events, `cancel()` it, reattach after a disconnect.
- **Reconnects forever** — exponential backoff (250 ms → 16 s, jittered, reset after 30 s stable); auth failures block instead of burning retries.
- **Turns survive outages** — mirrors reattach with a sequence cursor and replay what they missed; unacknowledged prompts re-send idempotently; results lost past the replay window are recovered from the server's settled-turn history.
- **Attach from anywhere** — `client.attach(sessionId)` mirrors a session another device created; `session.detach()` leaves it running.
- **Tool results come without their pictures** — in a hosted session's `tool.completed`, a string in `result` that is 4,096 or more characters of base64 (a screenshot, an image or PDF the agent read) arrives as `""`. Everything else in `result` is as the agent sent it.
- **Screens** — `client.openRemoteScreen({ computer: "self" })` opens a screen on servers with the `remote-control` capability and returns `{ opened, send, onVideo, onMessage, onClose, close }`; video frames arrive as the host sent them. `client.onRemoteHandoffs()` follows agents waiting for a person. Needs a `webSocket` factory that sends headers, such as `ws`.
- **Permission handlers stay local** — `onPermissionRequest` runs on the client and answers over the wire; without one, requests surface as `permission.requested` events for your UI.

Wire contract: [`@klein-kit/protocol`](https://github.com/yvescomputer/klein-kit/tree/main/packages/protocol) and `docs/design/remote-protocol.md`.

Full docs: [github.com/yvescomputer/klein-kit](https://github.com/yvescomputer/klein-kit#readme) · MIT © Yves Computer Company
