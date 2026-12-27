# klein-kit

TypeScript SDK for driving locally installed coding agents (Codex App Server, Claude Code, OpenCode, Cursor, Pi, Antigravity) through one unified, protocol-native session API.

## Layout

- `packages/core` — `@klein-kit/core`: normalized types, adapter SPI, provider adapters.
- `packages/orchestrate` — `@klein-kit/orchestrate`: cross-agent pipelines, handoffs, reviews.
- `apps/reference` — reference app (living documentation).
- `docs/research/*.md` — per-provider protocol evidence and provenance; adapter source and public types are normative when research includes alternate implementation approaches.

## Hard rules

- **Zero runtime dependencies in `@klein-kit/core`.** Adapters speak each backend's native protocol directly (JSON-RPC over stdio, NDJSON over stdio, HTTP/SSE). Never add a provider SDK dependency.
- **Protocol fidelity.** Every native message becomes at least one normalized `AgentEvent` with the untouched native payload on `raw`. Unmappable messages become `{ type: "unknown" }` events — never silently dropped.
- **Local auth only.** Adapters inherit the machine's existing provider login. Never require or read API keys; never strip the user's environment (for Claude: spread `process.env`, do not set `ANTHROPIC_API_KEY`).
- **Detection is side-effect free.** `detect()` must not start sessions, consume quota, or write anything.
- ESM only. Relative imports end in `.js`. Strict TS: no `any`, `exactOptionalPropertyTypes` is on (spread optional fields conditionally).
- Tests are fixture-based: recorded/synthetic native protocol messages fed through the adapter's translator. Tests must not spawn real agent binaries or consume quota.

## Commands

- Typecheck: `pnpm --filter @klein-kit/core typecheck` (or `-r` for all)
- Test: `pnpm --filter @klein-kit/core test`

## Adapter shape

Each adapter lives in `packages/core/src/providers/<id>.ts` (plus `<id>/` subdirectory if it needs more files). It exports `create<Id>Adapter(): ProviderAdapter`. Sessions extend `BaseSession` (`src/internal/base-session.ts`), which owns event fan-out, turn lifecycle, task-state folding, and permission plumbing — adapters implement `sendNative`, `respondNative`, `interruptNative`, `closeNative`, `raw`, and translate backend messages into `this.emit(...)` calls.

## Releasing

All `@klein-kit/*` packages share one version.

1. In a pull request, run `pnpm set-version 1.2.3`, or `1.2.3-next.4` for a preview. It updates every manifest and the versions reported in source.
2. After it merges to `main`, tag that commit `v1.2.3` and push the tag.
3. `.github/workflows/release.yml` tests, publishes to npm with provenance and creates the GitHub release. Rerun it if it stops halfway: published packages are skipped.

Previews go to npm's `next` tag, everything else to `latest`. npm accepts this workflow as a trusted publisher, so there is no npm token.
