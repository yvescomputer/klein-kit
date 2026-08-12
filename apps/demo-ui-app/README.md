# demo-ui-app

Desktop chat for klein-kit coding agents (Codex, Claude Code, OpenCode, Cursor, Pi), with Chrome-style tabs grouped by project — and the same tabs can run agents locally or on a remote [`@klein-kit/server`](../../packages/server).

## Run

```sh
pnpm install
pnpm --filter demo-ui-app start
```

## Tabs and projects

- **A tab is a chat.** Tabs are grouped by **project** (a working directory), the way Chrome groups tabs: a colored chip per project, click it to collapse the group, right-click it to rename, recolor, or close the whole group.
- Tabs drag to reorder inside their group, close with the middle button, and show a spinner while their agent is working plus a dot when a background turn finishes.
- The strip and the open chats are restored on launch. A restored tab stays cold until you click it, then resumes its session through the provider's native session id.
- `⌘T` new tab · `⌘W` close tab · `⌘1`–`⌘9` jump to a tab · `⌃Tab` cycle · `⌘B` chat history · `⌘K` search every chat, project and command · `⌘O` open a folder as a project.

## History

`⌘B` opens the chat switcher on the left: every stored chat, grouped by project and newest first, with the running tab's spinner and the current chat highlighted. Click one to open it — in its existing tab if it has one, otherwise a new tab that resumes the session.

Typing filters titles as you type and, from two characters on, folds in a full-text scan of stored transcripts from the main process, showing the matching line with the hit marked. `↑`/`↓` and `↩` move and open; `Esc` clears the query, then closes the panel. Right-click a row to rename or delete the chat. The panel's open/closed state is restored on the next launch, alongside the tabs.

## Connections

Every tab runs on a connection, picked on the new-tab page:

- **Local** — agents run inside this app through `@klein-kit/core`.
- **A server** — `@klein-kit/client` drives a `@klein-kit/server` over klein-remote/1. Sessions live on that machine and keep running when the app quits; the toolbar dot shows connected / reconnecting / rejected.

Start one with `cd apps/cli && npx tsx src/main.ts serve`, then paste its url and token into **Connections** (the toolbar's server icon). Tokens are stored with Electron's `safeStorage` when the OS provides a keychain.

## The chat itself

Streams the normalized klein-kit event feed: markdown assistant messages, collapsed reasoning, one-line tool calls (expandable), subagent cards, live checklists, and inline permission prompts. Permission mode and model live in the composer; the model picker loads the active account's catalogue through `session.listModels()` and keeps a custom-id escape hatch. Permission requests are answered with `session.respond()`, which behaves identically for local and remote sessions.

## Architecture

- `src/main` — Electron main process. `connections.ts` hides the local/remote split behind one `AgentSession`-shaped interface; `store.ts` persists projects, chats, servers, tab layout, and window bounds to `workspace.json` in `userData` (migrating the old `sessions.json` on first launch); `main.ts` owns sessions, IPC, and the app menu.
- `src/preload.ts` — `contextBridge` surface (`window.klein`).
- `src/renderer` — React. `state.ts` holds the tab model and event folding, `tabs.tsx` the strip, `history.tsx` the chat switcher, `chat.tsx` one conversation (every tab stays mounted, so switching keeps scroll and drafts), `composer.tsx` shiori's pearl input.

Dev helpers: `DEMO_SCREENSHOT=/path.png` captures the window and quits; `DEMO_FIXTURE=1` renders a static two-project workspace with every item kind.
