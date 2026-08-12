# @klein-kit/client

**Drive remote klein-kit sessions through the exact `AgentSession` API.** Connect to a [`@klein-kit/server`](https://github.com/yvescomputer/klein-kit/tree/main/packages/server) and get back objects implementing [`@klein-kit/core`](https://github.com/yvescomputer/klein-kit/tree/main/packages/core)'s `AgentSession` / `Turn` interfaces — code written against core works unchanged when the agent runs on another machine.

```ts
import { connect } from "@klein-kit/client";

const client = await connect("ws://127.0.0.1:12199", { token });
const session = await client.createAgent({ provider: "codex", cwd: "/repo" });

const models = await session.listModels(); // discovered on the server machine

const turn = session.prompt("fix the failing test");
for await (const event of turn) render(event);       // same AgentEvent stream as core
const result = await turn;
```

- **No third-party runtime dependencies** — uses the global `WebSocket` (browsers, Node ≥ 22); on Node 20/21 pass `webSocket: (url) => new WS(url)` with the `ws` package.
- **Remote workflows** — `client.runWorkflow(def)` dispatches an [`@klein-kit/orchestrate`](https://github.com/yvescomputer/klein-kit/tree/main/packages/orchestrate) workflow to the server and returns a handle synchronously: await it for the result, iterate it for events, `cancel()` it, reattach after a disconnect.
- **Reconnects forever** — exponential backoff (250 ms → 16 s, jittered, reset after 30 s stable); auth failures block instead of burning retries.
- **Turns survive outages** — mirrors reattach with a sequence cursor and replay what they missed; unacknowledged prompts re-send idempotently; results lost past the replay window are recovered from the server's settled-turn history.
- **Attach from anywhere** — `client.attach(sessionId)` mirrors a session another device created; `session.detach()` leaves it running.
- **Permission handlers stay local** — `onPermissionRequest` runs on the client and answers over the wire; without one, requests surface as `permission.requested` events for your UI.
- **Model discovery stays account-aware** — `session.listModels()` runs against the hosted provider account and returns the same normalized catalogue as a local core session.

Wire contract: [`@klein-kit/protocol`](https://github.com/yvescomputer/klein-kit/tree/main/packages/protocol) and `docs/design/remote-protocol.md`.

Full docs: [github.com/yvescomputer/klein-kit](https://github.com/yvescomputer/klein-kit#readme) · MIT © Yves Computer Company
