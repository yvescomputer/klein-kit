import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  buildCursorArgs,
  createCursorAdapter,
  isCursorAssistantDelta,
  type CursorRuntime,
} from "./cursor.js";
import type { AgentEvent } from "../types/events.js";
import type { Turn } from "../types/session.js";

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 42;
  readonly signals: string[] = [];
  #closed = false;

  kill(signal = "SIGTERM"): boolean {
    this.signals.push(signal);
    if (!this.#closed) {
      this.#closed = true;
      queueMicrotask(() => this.emit("close", null, signal));
    }
    return true;
  }

  sendJson(value: unknown): void {
    this.stdout.write(`${JSON.stringify(value)}\n`);
  }

  sendLine(value: string): void {
    this.stdout.write(`${value}\n`);
  }

  exitUnexpectedly(code: number): void {
    this.#closed = true;
    this.emit("close", code, null);
  }
}

interface SpawnCall {
  binary: string;
  args: string[];
  options: SpawnOptions;
  child: FakeChild;
}

function createHarness(options?: { authOutput?: string }): {
  runtime: CursorRuntime;
  calls: SpawnCall[];
  probes: Array<{ binary: string; args: string[] }>;
} {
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
    signalProcessGroup(child, signal) {
      (child as unknown as FakeChild).kill(signal);
    },
  };
  return { runtime, calls, probes };
}

async function collect(turn: Turn): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of turn) events.push(event);
  return events;
}

describe("Cursor stream-json adapter", () => {
  it("translates documented init, assistant, read, write, usage, and result fixtures", async () => {
    const harness = createHarness();
    const adapter = createCursorAdapter(harness.runtime);
    const session = await adapter.createSession({
      cwd: "/workspace",
      model: "gpt-5",
      permissionMode: "full-auto",
      binaryPath: "/fake/bin/agent",
    });

    const turn = session.prompt("update the file");
    const eventsPromise = collect(turn);
    const child = harness.calls[0]?.child;
    expect(child).toBeDefined();

    child?.sendJson({
      type: "system",
      subtype: "init",
      apiKeySource: "login",
      cwd: "/workspace",
      session_id: "cursor-session-1",
      model: "GPT-5",
      permissionMode: "default",
    });
    child?.sendJson({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "Reading first." }] },
      session_id: "cursor-session-1",
    });
    child?.sendJson({
      type: "tool_call",
      subtype: "started",
      call_id: "read-1",
      tool_call: { readToolCall: { args: { path: "file.txt" } } },
      session_id: "cursor-session-1",
    });
    child?.sendJson({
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
    child?.sendJson({
      type: "tool_call",
      subtype: "started",
      call_id: "write-1",
      tool_call: {
        writeToolCall: { args: { path: "file.txt", fileText: "new content", toolCallId: "write-1" } },
      },
      session_id: "cursor-session-1",
    });
    child?.sendJson({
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
    // Usage is not part of the documented CLI stream, but is parsed
    // defensively in case Cursor adds the SDK-shaped event in the future.
    child?.sendJson({ type: "usage", usage: { inputTokens: 10, outputTokens: 4 } });
    child?.sendJson({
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
        {
          path: "/workspace/file.txt",
          kind: "modify",
          diff: "-old content\n+new content",
        },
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
            {
              path: "/workspace/file.txt",
              kind: "modify",
              diff: "-old content\n+new content",
            },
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
    expect(harness.calls[0]?.args).toEqual([
      "-p",
      "--output-format",
      "stream-json",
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
    const session = await createCursorAdapter(harness.runtime).createSession({
      binaryPath: "/fake/bin/agent",
      permissionMode: "full-auto",
    });
    const turn = session.prompt("stream");
    const eventsPromise = collect(turn);
    const child = harness.calls[0]?.child;
    child?.sendJson({
      type: "assistant",
      timestamp_ms: 1,
      message: { role: "assistant", content: [{ type: "text", text: "real delta" }] },
    });
    child?.sendJson({
      type: "assistant",
      timestamp_ms: 2,
      model_call_id: "model-1",
      message: { role: "assistant", content: [{ type: "text", text: "duplicate flush" }] },
    });
    child?.sendJson({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "final flush" }] },
    });
    child?.sendJson({ type: "result", subtype: "success", is_error: false, result: "authoritative" });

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

  it("classifies community-observed shell tools and keeps new tool variants generic", async () => {
    const harness = createHarness();
    const session = await createCursorAdapter(harness.runtime).createSession({
      binaryPath: "/fake/bin/agent",
      permissionMode: "full-auto",
    });
    const turn = session.prompt("run checks");
    const eventsPromise = collect(turn);
    const child = harness.calls[0]?.child;
    child?.sendJson({
      type: "tool_call",
      subtype: "started",
      call_id: "shell-1",
      tool_call: { shellToolCall: { args: { command: "pnpm test" } } },
    });
    child?.sendJson({
      type: "tool_call",
      subtype: "completed",
      call_id: "shell-1",
      tool_call: {
        shellToolCall: {
          args: { command: "pnpm test" },
          result: { success: { output: "all passed", exitCode: 0 } },
        },
      },
    });
    child?.sendJson({
      type: "tool_call",
      subtype: "started",
      call_id: "new-1",
      tool_call: { brandNewToolCall: { args: { additive: true } } },
    });
    child?.sendJson({ type: "result", subtype: "success", is_error: false, result: "done" });

    await turn;
    const events = await eventsPromise;
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "tool.started",
          tool: expect.objectContaining({ name: "shellToolCall", kind: "shell" }),
        }),
        expect.objectContaining({ type: "tool.output", toolId: "shell-1", chunk: "all passed" }),
        expect.objectContaining({
          type: "tool.started",
          tool: expect.objectContaining({ name: "brandNewToolCall", kind: "other" }),
        }),
      ]),
    );
    await session.close();
  });

  it("adds --force only for full-auto permission mode", () => {
    const argsFor = (permissionMode: "read-only" | "ask" | "accept-edits" | "full-auto") =>
      buildCursorArgs({ cwd: "/workspace", prompt: "task", permissionMode });

    expect(argsFor("full-auto")).toContain("--force");
    expect(argsFor("read-only")).not.toContain("--force");
    expect(argsFor("ask")).not.toContain("--force");
    expect(argsFor("accept-edits")).not.toContain("--force");
    expect(argsFor("read-only")).toEqual(
      expect.arrayContaining(["--mode", "ask"]),
    );
  });

  it("preserves unknown events and malformed NDJSON without crashing", async () => {
    const harness = createHarness();
    const session = await createCursorAdapter(harness.runtime).createSession({
      binaryPath: "/fake/bin/agent",
      permissionMode: "full-auto",
    });
    const turn = session.prompt("tolerate drift");
    const eventsPromise = collect(turn);
    const child = harness.calls[0]?.child;
    child?.sendLine('{"type": definitely-not-json}');
    child?.sendJson({ type: "future_cursor_event", additive_field: { nested: true } });
    child?.sendJson({ type: "result", subtype: "success", is_error: false, result: "still alive" });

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
        expect.objectContaining({
          type: "unknown",
          nativeType: "future_cursor_event",
          raw: { type: "future_cursor_event", additive_field: { nested: true } },
        }),
      ]),
    );
    await session.close();
  });

  it("resumes subsequent one-process turns with the init session id", async () => {
    const harness = createHarness();
    const session = await createCursorAdapter(harness.runtime).createSession({
      binaryPath: "/fake/bin/agent",
      cwd: "/workspace",
      permissionMode: "full-auto",
    });

    const first = session.prompt("first");
    harness.calls[0]?.child.sendJson({
      type: "system",
      subtype: "init",
      cwd: "/workspace",
      session_id: "captured-session",
    });
    harness.calls[0]?.child.sendJson({ type: "result", subtype: "success", is_error: false, result: "one" });
    await first;

    const second = session.prompt("second");
    expect(harness.calls).toHaveLength(2);
    expect(harness.calls[1]?.args).toContain("--resume");
    const resumeIndex = harness.calls[1]?.args.indexOf("--resume") ?? -1;
    expect(harness.calls[1]?.args[resumeIndex + 1]).toBe("captured-session");
    harness.calls[1]?.child.sendJson({ type: "result", subtype: "success", is_error: false, result: "two" });
    await second;
    await session.close();
  });

  it("kills the process group and completes an interrupted turn", async () => {
    const harness = createHarness();
    const session = await createCursorAdapter(harness.runtime).createSession({
      binaryPath: "/fake/bin/agent",
      permissionMode: "full-auto",
    });
    const turn = session.prompt("long task");
    const child = harness.calls[0]?.child;

    await turn.interrupt();
    const result = await turn;
    expect(child?.signals).toEqual(["SIGTERM"]);
    expect(result.stopReason).toBe("interrupted");
    await session.close();
  });

  it("routes an unexpected process exit through the backend-exit failure path", async () => {
    const harness = createHarness();
    const session = await createCursorAdapter(harness.runtime).createSession({
      binaryPath: "/fake/bin/agent",
      permissionMode: "full-auto",
    });
    const turn = session.prompt("will fail");
    const eventsPromise = collect(turn);
    const resultPromise = Promise.resolve(turn);
    harness.calls[0]?.child.stderr.write("native failure");
    harness.calls[0]?.child.exitUnexpectedly(7);

    await expect(resultPromise).rejects.toThrow("Cursor exited with code 7 before a terminal result");
    const events = await eventsPromise;
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "session.error",
          error: expect.objectContaining({
            message: expect.stringContaining("native failure"),
          }),
        }),
        expect.objectContaining({ type: "turn.failed" }),
      ]),
    );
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
});
