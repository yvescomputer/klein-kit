import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import {
  buildCursorArgs,
  createCursorAdapter,
  parseCursorModels,
  type CursorRuntime,
} from "./cursor.js";
import { classifyCursorTool, isCursorAssistantDelta } from "./cursor/protocol.js";
import type { AgentEvent } from "../types/events.js";
import type { AgentSession, Turn } from "../types/session.js";

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 42;
  readonly signals: string[] = [];
  /** Models a process that refuses SIGTERM, so only SIGKILL ends it. */
  ignoreTerm = false;
  #closed = false;

  kill(signal = "SIGTERM"): boolean {
    this.signals.push(signal);
    if (this.ignoreTerm && signal === "SIGTERM") return true;
    this.#close(null, signal);
    return true;
  }

  sendJson(value: unknown): void {
    this.stdout.write(`${JSON.stringify(value)}\n`);
  }

  sendLine(value: string): void {
    this.stdout.write(`${value}\n`);
  }

  exitUnexpectedly(code: number): void {
    this.#close(code, null);
  }

  #close(code: number | null, signal: string | null): void {
    if (this.#closed) return;
    this.#closed = true;
    queueMicrotask(() => this.emit("close", code, signal));
  }
}

interface SpawnCall {
  binary: string;
  args: string[];
  options: SpawnOptions;
  child: FakeChild;
}

interface Harness {
  runtime: CursorRuntime;
  calls: SpawnCall[];
  probes: Array<{ binary: string; args: string[] }>;
  child(index?: number): FakeChild;
}

function createHarness(options?: { authOutput?: string }): Harness {
  const calls: SpawnCall[] = [];
  const probes: Array<{ binary: string; args: string[] }> = [];
  const runtime: CursorRuntime = {
    async resolveBinary() {
      return "/fake/bin/agent";
    },
    async probe(binary, args) {
      probes.push({ binary, args });
      if (args[0] === "--version") return "agent 2026.07.31";
      return options?.authOutput;
    },
    spawn(binary, args, spawnOptions) {
      const child = new FakeChild();
      calls.push({ binary, args: [...args], options: spawnOptions, child });
      return child as unknown as ChildProcess;
    },
    async terminateProcessTree(child) {
      const fake = child as unknown as FakeChild;
      fake.kill("SIGTERM");
      if (!fake.ignoreTerm) return;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      fake.kill("SIGKILL");
    },
  };
  return {
    runtime,
    calls,
    probes,
    child(index = 0) {
      const call = calls[index];
      if (!call) throw new Error(`no spawn call at index ${index}`);
      return call.child;
    },
  };
}

async function collect(turn: Turn): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of turn) events.push(event);
  return events;
}

function notices(events: AgentEvent[]): string[] {
  return events.flatMap((event) => (event.type === "notice" ? [event.message] : []));
}

function startSession(
  harness: Harness,
  overrides: Parameters<ReturnType<typeof createCursorAdapter>["createSession"]>[0] = {},
): Promise<AgentSession> {
  return createCursorAdapter(harness.runtime).createSession({
    binaryPath: "/fake/bin/agent",
    permissionMode: "full-auto",
    ...overrides,
  });
}

describe("Cursor stream-json adapter", () => {
  it("parses the account-aware models command output", () => {
    expect(parseCursorModels([
      "\u001b[2KAvailable models",
      "auto - Auto (default)",
      "composer-2.5 - Composer 2.5 (current, default)",
      "Tip: use --model <id> (or /model <id> in interactive mode) to switch.",
    ].join("\n"))).toEqual([
      { id: "auto", displayName: "Auto", isDefault: true },
      { id: "composer-2.5", displayName: "Composer 2.5", isDefault: true },
    ]);
    expect(parseCursorModels("No models available for this account.")).toEqual([]);
    expect(() => parseCursorModels("unexpected output with spaces")).toThrow(/unrecognized/);
  });

  it("parses CRLF-delimited stream-json without leaking carriage returns", async () => {
    const harness = createHarness();
    const session = await startSession(harness, { cwd: "C:\\Work" });
    const turn = session.prompt("hello");
    const child = harness.child();
    child.stdout.write(`${JSON.stringify({
      type: "system",
      subtype: "init",
      cwd: "c:/work",
      session_id: "cursor-crlf",
    })}\r\n`);
    child.stdout.write(`${JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "done",
    })}\r\n`);

    await expect(turn).resolves.toMatchObject({ text: "done", stopReason: "completed" });
    await session.close();
  });

  it("translates documented init, assistant, read, write, usage, and result fixtures", async () => {
    const harness = createHarness();
    const session = await startSession(harness, {
      cwd: "/workspace",
      model: "gpt-5",
      permissionMode: "full-auto",
    });

    const turn = session.prompt("update the file");
    const eventsPromise = collect(turn);
    const child = harness.child();

    child.sendJson({
      type: "system",
      subtype: "init",
      apiKeySource: "login",
      cwd: "/workspace",
      session_id: "cursor-session-1",
      model: "GPT-5",
      permissionMode: "default",
    });
    child.sendJson({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "Reading first." }] },
      session_id: "cursor-session-1",
    });
    child.sendJson({
      type: "tool_call",
      subtype: "started",
      call_id: "read-1",
      tool_call: { readToolCall: { args: { path: "file.txt" } } },
      session_id: "cursor-session-1",
    });
    child.sendJson({
      type: "tool_call",
      subtype: "completed",
      call_id: "read-1",
      tool_call: {
        readToolCall: {
          args: { path: "file.txt" },
          result: {
            success: {
              content: "old content",
              isEmpty: false,
              exceededLimit: false,
              totalLines: 1,
              totalChars: 11,
            },
          },
        },
      },
      session_id: "cursor-session-1",
    });
    child.sendJson({
      type: "tool_call",
      subtype: "started",
      call_id: "write-1",
      tool_call: {
        writeToolCall: { args: { path: "file.txt", fileText: "new content", toolCallId: "write-1" } },
      },
      session_id: "cursor-session-1",
    });
    child.sendJson({
      type: "tool_call",
      subtype: "completed",
      call_id: "write-1",
      tool_call: {
        writeToolCall: {
          args: { path: "file.txt", fileText: "new content", diff: "-old content\n+new content" },
          result: { success: { path: "/workspace/file.txt", linesCreated: 1, fileSize: 11 } },
        },
      },
      session_id: "cursor-session-1",
    });
    // Usage is not part of the documented CLI stream, but is parsed defensively
    // in case Cursor backports the SDK-shaped event.
    child.sendJson({ type: "usage", usage: { inputTokens: 10, outputTokens: 4 } });
    child.sendJson({
      type: "result",
      subtype: "success",
      is_error: false,
      duration_ms: 1234,
      duration_api_ms: 1234,
      result: "Updated file.txt.",
      session_id: "cursor-session-1",
    });

    const result = await turn;
    const events = await eventsPromise;
    expect(session.nativeSessionId).toBe("cursor-session-1");
    expect(result).toMatchObject({
      text: "Updated file.txt.",
      stopReason: "completed",
      filesChanged: [
        { path: "/workspace/file.txt", kind: "modify", diff: "-old content\n+new content" },
      ],
      usage: { inputTokens: 10, outputTokens: 4 },
    });
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "session.started",
          nativeSessionId: "cursor-session-1",
          raw: expect.objectContaining({ type: "system", subtype: "init" }),
        }),
        expect.objectContaining({
          type: "tool.started",
          tool: expect.objectContaining({ id: "read-1", name: "readToolCall", kind: "file_read" }),
        }),
        expect.objectContaining({ type: "tool.output", toolId: "read-1", chunk: "old content" }),
        expect.objectContaining({ type: "tool.completed", toolId: "read-1", outcome: "success" }),
        expect.objectContaining({
          type: "tool.started",
          tool: expect.objectContaining({ id: "write-1", name: "writeToolCall", kind: "file_edit" }),
        }),
        expect.objectContaining({
          type: "file.changed",
          changes: [
            { path: "/workspace/file.txt", kind: "modify", diff: "-old content\n+new content" },
          ],
        }),
        expect.objectContaining({ type: "tool.completed", toolId: "write-1", outcome: "success" }),
        expect.objectContaining({
          type: "usage.updated",
          usage: { inputTokens: 10, outputTokens: 4 },
        }),
        expect.objectContaining({ type: "message.completed", text: "Updated file.txt." }),
      ]),
    );
    // A login-sourced init in the requested workspace has nothing to warn about.
    expect(notices(events)).toEqual([]);
    expect(harness.calls[0]?.args).toEqual([
      "-p",
      "--output-format",
      "stream-json",
      "--stream-partial-output",
      "--workspace",
      "/workspace",
      "--trust",
      "--force",
      "--approve-mcps",
      "--model",
      "gpt-5",
      "update the file",
    ]);
    await session.close();
  });

  it("uses only genuine partial assistant events as deltas", async () => {
    expect(isCursorAssistantDelta({ type: "assistant", timestamp_ms: 1 })).toBe(true);
    expect(
      isCursorAssistantDelta({ type: "assistant", timestamp_ms: 1, model_call_id: "model-1" }),
    ).toBe(false);
    expect(isCursorAssistantDelta({ type: "assistant" })).toBe(false);

    const harness = createHarness();
    const session = await startSession(harness);
    const turn = session.prompt("stream");
    const eventsPromise = collect(turn);
    const child = harness.child();
    child.sendJson({
      type: "assistant",
      timestamp_ms: 1,
      message: { role: "assistant", content: [{ type: "text", text: "real delta" }] },
    });
    child.sendJson({
      type: "assistant",
      timestamp_ms: 2,
      model_call_id: "model-1",
      message: { role: "assistant", content: [{ type: "text", text: "duplicate flush" }] },
    });
    child.sendJson({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "final flush" }] },
    });
    child.sendJson({ type: "result", subtype: "success", is_error: false, result: "authoritative" });

    await turn;
    const events = await eventsPromise;
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "message.delta", text: "real delta" }),
        expect.objectContaining({ type: "unknown", nativeType: "assistant.buffered_flush" }),
        expect.objectContaining({ type: "message.completed", text: "final flush" }),
      ]),
    );
    expect(events).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "message.delta", text: "duplicate flush" }),
      ]),
    );
    await session.close();
  });

  it("keeps each message once without partial output, as Klein runs it", async () => {
    const harness = createHarness();
    const session = await startSession(harness);
    const turn = session.prompt("narrate, run, answer");
    const eventsPromise = collect(turn);
    const child = harness.child();
    // CLI 2026.07.23 without --stream-partial-output: the pre-tool message
    // comes only as a buffered flush, and `result` runs every message together.
    child.sendJson({
      type: "assistant",
      timestamp_ms: 1,
      model_call_id: "model-1",
      message: { role: "assistant", content: [{ type: "text", text: "I'll run it." }] },
    });
    child.sendJson({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "finished" }] },
    });
    child.sendJson({ type: "result", subtype: "success", is_error: false, result: "I'll run it.finished" });

    const result = await turn;
    const events = await eventsPromise;
    expect(events.flatMap((event) => (event.type === "message.completed" ? [event.text] : []))).toEqual([
      "I'll run it.",
      "finished",
    ]);
    expect(result.text).toBe("finished");
    await session.close();
  });

  it("classifies tool variants by substring so new ones still land in the right kind", () => {
    expect(classifyCursorTool("readToolCall")).toBe("file_read");
    expect(classifyCursorTool("lsToolCall")).toBe("file_read");
    expect(classifyCursorTool("writeToolCall")).toBe("file_edit");
    expect(classifyCursorTool("searchReplaceToolCall")).toBe("file_edit");
    expect(classifyCursorTool("globToolCall")).toBe("search");
    expect(classifyCursorTool("bashToolCall")).toBe("shell");
    expect(classifyCursorTool("runTerminalCmdToolCall")).toBe("shell");
    expect(classifyCursorTool("webSearchToolCall")).toBe("web");
    expect(classifyCursorTool("mcpToolCall")).toBe("mcp");
    expect(classifyCursorTool("taskToolCall")).toBe("task");
    expect(classifyCursorTool("brandNewToolCall")).toBe("other");
  });

  it("keeps unknown tool variants generic and reports failure and delete arms", async () => {
    const harness = createHarness();
    const session = await startSession(harness, { cwd: "/workspace" });
    const turn = session.prompt("run checks");
    const eventsPromise = collect(turn);
    const child = harness.child();
    child.sendJson({
      type: "tool_call",
      subtype: "started",
      call_id: "shell-1",
      tool_call: { shellToolCall: { args: { command: "pnpm test" } } },
    });
    child.sendJson({
      type: "tool_call",
      subtype: "completed",
      call_id: "shell-1",
      tool_call: {
        shellToolCall: {
          args: { command: "pnpm test" },
          result: { error: { message: "exit status 1" } },
        },
      },
    });
    child.sendJson({
      type: "tool_call",
      subtype: "completed",
      call_id: "delete-1",
      tool_call: { deleteToolCall: { args: { path: "/workspace/stale.ts" }, result: { success: {} } } },
    });
    child.sendJson({
      type: "tool_call",
      subtype: "started",
      call_id: "new-1",
      tool_call: { brandNewToolCall: { args: { additive: true } } },
    });
    child.sendJson({ type: "result", subtype: "success", is_error: false, result: "done" });

    const result = await turn;
    const events = await eventsPromise;
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "tool.started",
          tool: expect.objectContaining({ name: "shellToolCall", kind: "shell" }),
        }),
        // The failure arm of the result union is undocumented; it must not read as success.
        expect.objectContaining({ type: "tool.output", toolId: "shell-1", chunk: "exit status 1" }),
        expect.objectContaining({ type: "tool.completed", toolId: "shell-1", outcome: "error" }),
        expect.objectContaining({
          type: "tool.started",
          tool: expect.objectContaining({ name: "brandNewToolCall", kind: "other" }),
        }),
      ]),
    );
    expect(result.filesChanged).toEqual([{ path: "/workspace/stale.ts", kind: "delete" }]);
    await session.close();
  });

  it("maps permission presets onto the flags Cursor actually has", () => {
    const argsFor = (permissionMode: "read-only" | "ask" | "accept-edits" | "full-auto") =>
      buildCursorArgs({ cwd: "/workspace", prompt: "task", permissionMode });

    expect(argsFor("full-auto")).toEqual(expect.arrayContaining(["--force", "--approve-mcps"]));
    expect(argsFor("read-only")).toEqual(expect.arrayContaining(["--mode", "ask"]));
    // Print mode writes files with no way to ask first, so "ask" only plans.
    expect(argsFor("ask")).toEqual(expect.arrayContaining(["--mode", "plan"]));
    expect(argsFor("accept-edits")).not.toContain("--mode");
    for (const mode of ["read-only", "ask", "accept-edits"] as const) {
      expect(argsFor(mode)).not.toContain("--force");
    }
    // Every invocation must be explicitly headless and workspace-trusted.
    for (const mode of ["read-only", "ask", "accept-edits", "full-auto"] as const) {
      expect(argsFor(mode)).toEqual(expect.arrayContaining(["-p", "--trust"]));
      expect(argsFor(mode).at(-1)).toBe("task");
    }
  });

  it("builds resume with the = form so the prompt is never read as the chat id", () => {
    const args = buildCursorArgs({
      cwd: "/workspace",
      prompt: "task",
      permissionMode: "full-auto",
      resume: "chat-9",
      streamPartialOutput: true,
    });
    expect(args).toContain("--resume=chat-9");
    expect(args).not.toContain("--resume");
    expect(args.indexOf("--stream-partial-output")).toBe(3);
  });

  it("preserves unknown events and malformed NDJSON without crashing", async () => {
    const harness = createHarness();
    const session = await startSession(harness);
    const turn = session.prompt("tolerate drift");
    const eventsPromise = collect(turn);
    const child = harness.child();
    child.sendLine('{"type": definitely-not-json}');
    child.sendLine("[1, 2, 3]");
    child.sendJson({ type: "future_cursor_event", additive_field: { nested: true } });
    child.sendJson({ type: "system", subtype: "compacted" });
    child.sendJson({ type: "tool_call", subtype: "started", tool_call: { readToolCall: "not-an-object" } });
    child.sendJson({ type: "assistant", message: { role: "assistant", content: [] } });
    child.sendJson({ type: "result", subtype: "success", is_error: false, result: "still alive" });

    const result = await turn;
    const events = await eventsPromise;
    expect(result.text).toBe("still alive");
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "notice",
          level: "warning",
          raw: '{"type": definitely-not-json}',
        }),
        expect.objectContaining({ type: "unknown", raw: '{"type": definitely-not-json}' }),
        expect.objectContaining({ type: "unknown", raw: [1, 2, 3] }),
        expect.objectContaining({
          type: "unknown",
          nativeType: "future_cursor_event",
          raw: { type: "future_cursor_event", additive_field: { nested: true } },
        }),
        expect.objectContaining({ type: "unknown", nativeType: "system.compacted" }),
        expect.objectContaining({ type: "unknown", nativeType: "tool_call.started" }),
        expect.objectContaining({ type: "unknown", nativeType: "assistant" }),
      ]),
    );
    await session.close();
  });

  it("resumes subsequent one-process turns with the init session id", async () => {
    const harness = createHarness();
    const session = await startSession(harness, { cwd: "/workspace" });

    const first = session.prompt("first");
    harness.child().sendJson({
      type: "system",
      subtype: "init",
      cwd: "/workspace",
      session_id: "captured-session",
    });
    harness.child().sendJson({ type: "result", subtype: "success", is_error: false, result: "one" });
    await first;

    const second = session.prompt("second");
    expect(harness.calls).toHaveLength(2);
    expect(harness.calls[1]?.args).toContain("--resume=captured-session");
    harness.child(1).sendJson({ type: "result", subtype: "success", is_error: false, result: "two" });
    await second;
    await session.close();
  });

  it("applies setModel and setPermissionMode to the next turn", async () => {
    const harness = createHarness();
    const session = await startSession(harness, { cwd: "/workspace", model: "gpt-5" });

    const first = session.prompt("first");
    harness.child().sendJson({ type: "result", subtype: "success", is_error: false, result: "one" });
    await first;
    expect(harness.calls[0]?.args).toEqual(expect.arrayContaining(["--model", "gpt-5", "--force"]));

    await session.setModel("composer-2.5");
    await session.setPermissionMode("read-only");
    const second = session.prompt("second");
    const events = collect(second);
    harness.child(1).sendJson({ type: "result", subtype: "success", is_error: false, result: "two" });
    await second;

    expect(harness.calls[1]?.args).toEqual(
      expect.arrayContaining(["--model", "composer-2.5", "--mode", "ask"]),
    );
    expect(harness.calls[1]?.args).not.toContain("--force");
    // What the mode really does is the mode picker's to say, not a notice per chat.
    expect(notices(await events)).toEqual([]);
    await session.close();
  });

  it("reports every session option Cursor print mode cannot honor, once", async () => {
    const harness = createHarness();
    const session = await startSession(harness, {
      permissionMode: "ask",
      onPermissionRequest: () => ({ behavior: "allow" }),
      systemPrompt: "be terse",
      mcpServers: [{ name: "docs", command: "docs-mcp" }],
      reasoningEffort: "high",
      providerOptions: { streamPartialOutput: true, thinking: "high" },
    });

    const first = session.prompt("first");
    const firstEvents = collect(first);
    harness.child().sendJson({ type: "result", subtype: "success", is_error: false, result: "one" });
    await first;

    expect(notices(await firstEvents)).toEqual([
      expect.stringContaining("onPermissionRequest"),
      expect.stringContaining("systemPrompt"),
      expect.stringContaining("mcpServers"),
      expect.stringContaining("reasoningEffort"),
      expect.stringContaining("providerOptions thinking"),
    ]);
    // The recognized provider option still took effect.
    expect(harness.calls[0]?.args).toContain("--stream-partial-output");

    const second = session.prompt("second");
    const secondEvents = collect(second);
    harness.child(1).sendJson({ type: "result", subtype: "success", is_error: false, result: "two" });
    await second;
    expect(notices(await secondEvents)).toEqual([]);
    await session.close();
  });

  it("warns when Cursor lands in another workspace or authenticates from elsewhere", async () => {
    const harness = createHarness();
    const session = await startSession(harness, { cwd: "/workspace" });
    const turn = session.prompt("check init");
    const eventsPromise = collect(turn);
    harness.child().sendJson({
      type: "system",
      subtype: "init",
      cwd: "/somewhere/else",
      apiKeySource: "env",
      session_id: "s-1",
    });
    harness.child().sendJson({ type: "result", subtype: "success", is_error: false, result: "ok" });
    await turn;

    expect(notices(await eventsPromise)).toEqual([
      expect.stringContaining("Cursor initialized in /somewhere/else"),
      expect.stringContaining("authenticated from env"),
    ]);
    await session.close();
  });

  it("refuses a prompt Cursor would hand off to a Cloud Agent", async () => {
    const harness = createHarness();
    const session = await startSession(harness);
    await expect(session.prompt("  & ship this to the cloud")).rejects.toThrow(
      "Cloud Agent handoff",
    );
    expect(harness.calls).toHaveLength(0);
    await session.close();
  });

  it("fails the turn on an error result, and shows the error only as that failure", async () => {
    const harness = createHarness();
    const session = await startSession(harness);
    const events: AgentEvent[] = [];
    for (const type of ["turn.failed", "turn.completed", "notice", "message.completed"] as const) {
      session.on(type, (event) => events.push(event));
    }
    const turn = session.prompt("break something");
    harness.child().sendJson({
      type: "result",
      subtype: "error",
      is_error: true,
      result: "model refused the request",
    });

    await expect(turn).rejects.toThrow("model refused the request");
    expect(events).toEqual([expect.objectContaining({
      type: "turn.failed",
      error: { message: "model refused the request", code: "error" },
    })]);
    await session.close();
  });

  it("kills the process group and completes an interrupted turn", async () => {
    const harness = createHarness();
    const session = await startSession(harness);
    const turn = session.prompt("long task");
    const child = harness.child();

    await turn.interrupt();
    const result = await turn;
    expect(child.signals).toEqual(["SIGTERM"]);
    expect(result.stopReason).toBe("interrupted");
    await session.close();
  });

  it("escalates to SIGKILL when the process ignores SIGTERM", async () => {
    vi.useFakeTimers();
    try {
      const harness = createHarness();
      const session = await startSession(harness);
      session.prompt("stubborn task");
      const child = harness.child();
      child.ignoreTerm = true;

      const closing = session.close();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(child.signals).toEqual(["SIGTERM", "SIGKILL"]);
      await closing;
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails the turn on an unexpected exit but keeps the session usable", async () => {
    const harness = createHarness();
    const session = await startSession(harness);
    const turn = session.prompt("will fail");
    const eventsPromise = collect(turn);
    harness.child().stderr.write("native failure");
    harness.child().exitUnexpectedly(7);

    await expect(Promise.resolve(turn)).rejects.toThrow(
      "Cursor exited with code 7 before a terminal result",
    );
    // Reported once, by the turn, with the stderr that explains it.
    const reports = (await eventsPromise).filter((event) =>
      event.type === "turn.failed" || event.type === "session.error" || event.type === "notice");
    expect(reports).toEqual([
      expect.objectContaining({
        type: "turn.failed",
        error: expect.objectContaining({ message: expect.stringContaining("native failure") }),
      }),
    ]);

    // One process per turn: a crashed turn must not take the session with it.
    const retry = session.prompt("try again");
    harness.child(1).sendJson({ type: "result", subtype: "success", is_error: false, result: "recovered" });
    expect((await retry).text).toBe("recovered");
    await session.close();
  });

  it("shows what a finished run wrote to stderr once, not chunk by chunk", async () => {
    const harness = createHarness();
    const session = await startSession(harness);
    const shown: AgentEvent[] = [];
    session.on("notice", (event) => shown.push(event));
    const turn = session.prompt("noisy");
    const eventsPromise = collect(turn);
    const child = harness.child();
    child.stderr.write("warning: slow network\n");
    child.stderr.write("warning: retrying\n");
    await new Promise((resolve) => setTimeout(resolve, 0));
    child.sendJson({ type: "result", subtype: "success", is_error: false, result: "done" });
    expect((await turn).text).toBe("done");
    expect(notices(await eventsPromise)).toEqual([]);
    // stderr is its own pipe: what lands after the result still belongs to the run.
    child.stderr.write("warning: flushing cache\n");
    await new Promise((resolve) => setTimeout(resolve, 0));
    child.exitUnexpectedly(0);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(notices(shown)).toEqual(["warning: slow network\nwarning: retrying\nwarning: flushing cache"]);
    await session.close();
  });

  it("quotes stderr in an error result's failure instead of showing it again", async () => {
    const harness = createHarness();
    const session = await startSession(harness);
    const events: AgentEvent[] = [];
    for (const type of ["turn.failed", "session.error", "notice"] as const) {
      session.on(type, (event) => events.push(event));
    }
    const turn = session.prompt("break something");
    const child = harness.child();
    child.stderr.write("rate limited\n");
    await new Promise((resolve) => setTimeout(resolve, 0));
    child.sendJson({ type: "result", subtype: "error", is_error: true, result: "request failed" });
    await expect(turn).rejects.toThrow("request failed: rate limited");
    child.exitUnexpectedly(1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(events).toEqual([expect.objectContaining({
      type: "turn.failed",
      error: { message: "request failed: rate limited", code: "error" },
    })]);
    await session.close();
  });

  it("shows a stopped run's stderr once it exits, and a closed session's not at all", async () => {
    const harness = createHarness();
    const session = await startSession(harness);
    const shown: AgentEvent[] = [];
    session.on("notice", (event) => shown.push(event));
    const stopped = session.prompt("long task");
    harness.child().stderr.write("warning: slow network\n");
    await new Promise((resolve) => setTimeout(resolve, 0));
    await stopped.interrupt();
    expect((await stopped).stopReason).toBe("interrupted");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(notices(shown)).toEqual(["warning: slow network"]);

    session.prompt("another long task");
    harness.child(1).stderr.write("warning: shutting down\n");
    await new Promise((resolve) => setTimeout(resolve, 0));
    await session.close();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(notices(shown)).toEqual(["warning: slow network"]);
  });

  it("detects version and side-effect-free auth status", async () => {
    const harness = createHarness({
      authOutput: JSON.stringify({ authenticated: true, authMethod: "login" }),
    });
    const status = await createCursorAdapter(harness.runtime).detect();
    expect(status).toEqual({
      provider: "cursor",
      installed: true,
      path: "/fake/bin/agent",
      version: "2026.07.31",
      authenticated: true,
      authMethod: "login",
    });
    expect(harness.probes.map((entry) => entry.args)).toEqual([
      ["--version"],
      ["status", "--format", "json"],
    ]);
  });

  it("leaves auth undefined when `agent status` returns something unfamiliar", async () => {
    const harness = createHarness({ authOutput: "not json at all" });
    const status = await createCursorAdapter(harness.runtime).detect();
    expect(status.authenticated).toBeUndefined();
    expect(status.installed).toBe(true);

    const loggedOut = createHarness({ authOutput: JSON.stringify({ status: "logged_out" }) });
    const loggedOutStatus = await createCursorAdapter(loggedOut.runtime).detect();
    expect(loggedOutStatus.authenticated).toBe(false);
    expect(loggedOutStatus.notes).toEqual([expect.stringContaining("agent login")]);
  });

  it("reads the logged-out status that CLI 2026.09.28 actually prints", async () => {
    // Recorded verbatim from `cursor-agent status --format json` (2026.09.28-64d2043).
    const recorded = `{
  "status": "unauthenticated",
  "isAuthenticated": false,
  "hasAccessToken": false,
  "hasRefreshToken": false,
  "message": "Not logged in"
}`;
    const status = await createCursorAdapter(createHarness({ authOutput: recorded }).runtime).detect();
    expect(status.authenticated).toBe(false);
    expect(status.notes).toEqual([expect.stringContaining("agent login")]);

    const loggedIn = createHarness({
      authOutput: JSON.stringify({ status: "authenticated", isAuthenticated: true }),
    });
    expect((await createCursorAdapter(loggedIn.runtime).detect()).authenticated).toBe(true);
  });

  it("streams thinking, surfaces retries, and folds result usage (CLI 2026.09 shapes)", async () => {
    // Field layout taken from the 2026.09.28 stream-json emitters.
    const harness = createHarness();
    const session = await startSession(harness, { cwd: "/workspace" });
    const turn = session.prompt("think first");
    const eventsPromise = collect(turn);
    const child = harness.child();
    const sessionId = "cursor-session-2";

    child.sendJson({
      type: "system", subtype: "init", apiKeySource: "login", cwd: "/workspace",
      session_id: sessionId, model: "Auto", permissionMode: "default",
    });
    child.sendJson({
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "think first" }] },
      session_id: sessionId,
    });
    child.sendJson({ type: "retry", subtype: "starting", attempt: 1, is_resume: false, session_id: sessionId, timestamp_ms: 1 });
    child.sendJson({ type: "thinking", subtype: "delta", text: "Let me ", session_id: sessionId, timestamp_ms: 2 });
    child.sendJson({ type: "thinking", subtype: "delta", text: "think.", session_id: sessionId, timestamp_ms: 3 });
    child.sendJson({ type: "thinking", subtype: "completed", session_id: sessionId, timestamp_ms: 4 });
    child.sendJson({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "Done." }] },
      session_id: sessionId,
    });
    child.sendJson({
      type: "result", subtype: "success", duration_ms: 10, duration_api_ms: 10, is_error: false,
      result: "Done.", session_id: sessionId, request_id: "req-1",
      usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 900, cacheWriteTokens: 0 },
    });

    const result = await turn;
    const events = await eventsPromise;
    expect(events.filter((event) => event.type === "reasoning.delta").map((event) =>
      event.type === "reasoning.delta" ? event.text : "")).toEqual(["Let me ", "think."]);
    expect(events.some((event) => event.type === "reasoning.completed")).toBe(true);
    expect(notices(events)).toContain("Cursor is retrying the request (attempt 1)");
    // The CLI's echo of the prompt is not an assistant message.
    expect(events.filter((event) => event.type === "message.completed").map((event) =>
      event.type === "message.completed" ? event.text : "")).not.toContain("think first");
    expect(result.text).toBe("Done.");
    expect(result.usage).toEqual({ inputTokens: 120, outputTokens: 30, cachedInputTokens: 900 });
    await session.close();
  });
});
