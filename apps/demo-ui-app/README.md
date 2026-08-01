# demo-ui-app

Ultra-minimal Electron desktop chat for klein-kit coding agents (Codex, Claude Code, OpenCode, Cursor, Pi).

## Run

```sh
pnpm install
pnpm --filter demo-ui-app start
```

## What it does

- Detects installed providers on launch; pick one and a working directory to start a session.
- Streams the normalized klein-kit event feed: markdown assistant messages, collapsed reasoning, one-line tool calls (expandable), subagent cards, live plan/todo checklists, and inline permission prompts (Allow/Deny).
- Permission mode selector in the composer (`read-only` / `ask` / `accept-edits` / `full-auto`).
- Top right: new chat, and a session-history popup backed by a JSON store in Electron `userData`; picking an entry resumes via the provider's native session id.

## Architecture

- `src/main` — Electron main process. Owns the klein-kit sessions, pumps every `AgentEvent` to the renderer over IPC (`raw` stripped), bridges permission callbacks, persists history.
- `src/preload.ts` — `contextBridge` surface (`window.klein`).
- `src/renderer` — React. `timeline.ts` folds events into renderable items; the composer replicates shiori's pearl input (compact/multiline morph, inverted circular send button).

Dev helpers: `DEMO_SCREENSHOT=/path.png` captures the window and quits; `DEMO_FIXTURE=1` renders a static timeline with every item kind.
