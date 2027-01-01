# What the wire costs

`wire.mjs` runs the real server and the real client, each in its own process, over TLS with a pinned certificate. Between them sits a TCP proxy that counts every byte in both directions, TLS and WebSocket framing included. Connecting isn't counted, apart from the `reconnect` scenario.

```sh
pnpm build
pnpm --filter @klein-kit/server bench:wire
```

It takes under a minute. All data is made up or comes from this repository's own documents and source, with a fixed seed, and no text is used twice unless the protocol sends it twice.

| Option | |
| --- | --- |
| `--only chat-list,idle` | Some of the scenarios |
| `--kit <checkout>` | Measure another built checkout with the same script |
| `--server <checkout>`, `--client <checkout>` | An old server with a new client, or the other way round |
| `--jobs 4` | Scenarios at the same time |
| `--json <file>` | Write the results to a file |
| `--dump <directory>` | Keep what the server said, one JSON string per line |

`up` and `down` are bytes from the client's side. `p50` and `p95` are milliseconds: from key press to echo and reply for `terminal-typing`, and from the server's event to the client's for `agent-turn`. CPU and memory are for the whole process, so compare them rather than read them alone.

To compare two versions, measure both with the script from one checkout. The made-up chats are cut from that checkout's files, so another checkout's script measures slightly different text.

Not covered: screen video, which is H.264 already and passes through untouched, and pictures in replies, which travel as plain HTTP downloads.
