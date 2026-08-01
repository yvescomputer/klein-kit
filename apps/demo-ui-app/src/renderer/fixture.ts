import { nextId, type TimelineItem } from "./timeline.js";

/** Static timeline used by `DEMO_FIXTURE=1` to preview every item kind without a backend. */
export function fixtureItems(): TimelineItem[] {
  return [
    { kind: "user", id: nextId(), text: "Add retry logic to the fetch helper and run the tests." },
    {
      kind: "reasoning",
      id: nextId(),
      text: "The helper lives in src/lib/fetch.ts. I should wrap the request in an exponential backoff loop and make the retry count configurable.",
      streaming: false,
    },
    {
      kind: "plan",
      id: nextId(),
      steps: [
        { text: "Read the current fetch helper", status: "completed" },
        { text: "Add exponential backoff with jitter", status: "in_progress" },
        { text: "Run the test suite", status: "pending" },
      ],
    },
    {
      kind: "tool",
      id: nextId(),
      toolId: "t1",
      name: "Read",
      toolKind: "file_read",
      title: "src/lib/fetch.ts",
      input: { path: "src/lib/fetch.ts" },
      output: "",
      status: "success",
    },
    {
      kind: "tool",
      id: nextId(),
      toolId: "t2",
      name: "Edit",
      toolKind: "file_edit",
      title: "src/lib/fetch.ts",
      input: { path: "src/lib/fetch.ts" },
      output: "",
      status: "success",
    },
    {
      kind: "subagent",
      id: nextId(),
      subId: "s1",
      name: "Explore",
      task: "Find every call site of fetchJson across the repo",
      native: true,
      status: "success",
      startedAt: 0,
      endedAt: 12400,
    },
    {
      kind: "permission",
      id: nextId(),
      request: {
        id: "p1",
        kind: "shell",
        title: "Run command",
        command: "pnpm vitest run --reporter dot",
      },
    },
    {
      kind: "tool",
      id: nextId(),
      toolId: "t3",
      name: "Bash",
      toolKind: "shell",
      title: "pnpm vitest run",
      input: { command: "pnpm vitest run" },
      output: " ✓ fetch.test.ts (8 tests) 412ms\n\n Test Files  1 passed (1)\n      Tests  8 passed (8)",
      status: "running",
    },
    {
      kind: "assistant",
      id: nextId(),
      text: "Retries are in. The helper now backs off exponentially with jitter:\n\n```ts\nfor (let attempt = 0; attempt <= retries; attempt++) {\n  try {\n    return await fetchJson(url, init);\n  } catch (error) {\n    if (attempt === retries) throw error;\n    await sleep(2 ** attempt * 250 + Math.random() * 100);\n  }\n}\n```\n\nKey changes:\n\n- `retries` defaults to **3**, configurable per call\n- Aborts are *never* retried\n- All 8 tests pass",
      streaming: true,
    },
  ];
}
