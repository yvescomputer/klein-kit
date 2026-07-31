import { describe, expect, it } from "vitest";
import type { SessionOptions } from "../types/session.js";
import {
  PiJsonLineDecoder,
  PERMISSION_PREFIX,
  classifyPiTool,
  createPiTranslationState,
  translatePiRecord,
} from "./pi/protocol.js";
import type { PiRecord, PiTranslation } from "./pi/protocol.js";
import { buildPiSpawnArgs } from "./pi/session.js";

describe("Pi JSON/RPC framing", () => {
  it("splits only on LF and preserves Unicode line separators inside JSON strings", () => {
    const decoder = new PiJsonLineDecoder();
    const input = Buffer.from(
      '{"type":"message_update","value":"a\u2028b\u2029c"}\r\n{"type":"agent_end"}\n',
    );
    const split = Math.floor(input.length / 2);
    expect([
      ...decoder.push(input.subarray(0, split)),
      ...decoder.push(input.subarray(split)),
      ...decoder.end(),
    ]).toEqual([
      '{"type":"message_update","value":"a\u2028b\u2029c"}',
      '{"type":"agent_end"}',
    ]);
  });
});

describe("Pi spawn construction", () => {
  it("uses RPC mode and Pi's native session resume mechanism", () => {
    const options: SessionOptions = {
      cwd: "/work/project",
      model: "openai-codex/gpt-5.5",
      reasoningEffort: "max",
      systemPrompt: "Keep changes focused.",
    };
    expect(buildPiSpawnArgs(options, {
      resume: "019fb807-8b1c-73ab-99b9-7deffce49b7d",
      permissionExtensionPath: "/adapter/permission-gate.js",
    })).toEqual([
      "--mode", "rpc",
      "--session", "019fb807-8b1c-73ab-99b9-7deffce49b7d",
      "--model", "openai-codex/gpt-5.5",
      "--thinking", "xhigh",
      "--append-system-prompt", "Keep changes focused.",
      "-ne", "-e", "/adapter/permission-gate.js",
    ]);
  });
});

describe("Pi native event translation", () => {
  it("translates session identity, assistant text, reasoning, and turn completion", () => {
    const state = createPiTranslationState();
    const stateFixture = {
      id: "1",
      type: "response",
      command: "get_state",
      success: true,
      data: {
        sessionId: "019fb807-8b1c-73ab-99b9-7deffce49b7d",
        thinkingLevel: "high",
        model: { provider: "openai-codex", id: "gpt-5.5" },
      },
    };
    const started = events(stateFixture, state)[0];
    expect(started).toMatchObject({
      type: "session.started",
      nativeSessionId: "019fb807-8b1c-73ab-99b9-7deffce49b7d",
      model: "openai-codex/gpt-5.5",
      mode: "high",
    });
    expect(started?.raw).toBe(stateFixture);

    events({ type: "message_start", message: { role: "assistant", content: [] } }, state);
    expect(events({
      type: "message_update",
      message: { role: "assistant" },
      assistantMessageEvent: { type: "thinking_delta", delta: "Inspecting" },
    }, state)[0]).toMatchObject({ type: "reasoning.delta", text: "Inspecting" });
    expect(events({
      type: "message_update",
      message: { role: "assistant" },
      assistantMessageEvent: { type: "thinking_end", content: "Inspecting files" },
    }, state)[0]).toMatchObject({ type: "reasoning.completed", text: "Inspecting files" });
    expect(events({
      type: "message_update",
      message: { role: "assistant" },
      assistantMessageEvent: { type: "text_delta", delta: "Hello" },
    }, state)[0]).toMatchObject({ type: "message.delta", text: "Hello" });
    expect(events({
      type: "message_update",
      message: { role: "assistant" },
      assistantMessageEvent: { type: "text_end", content: "Hello world" },
    }, state)[0]).toMatchObject({ type: "message.completed", text: "Hello world" });
    expect(translatePiRecord({
      type: "turn_end",
      message: { role: "assistant", stopReason: "stop" },
      toolResults: [],
    }, state)).toEqual([
      expect.objectContaining({ kind: "complete", stopReason: "completed" }),
    ]);
  });

  it("classifies tools, streams accumulated output as deltas, and records edits", () => {
    const state = createPiTranslationState();
    expect(classifyPiTool("bash")).toBe("shell");
    expect(classifyPiTool("read")).toBe("file_read");
    expect(classifyPiTool("edit")).toBe("file_edit");
    expect(classifyPiTool("grep")).toBe("search");

    expect(events({
      type: "tool_execution_start",
      toolCallId: "call_edit",
      toolName: "edit",
      args: { path: "src/index.ts", oldText: "one", newText: "two" },
    }, state)[0]).toMatchObject({
      type: "tool.started",
      tool: { id: "call_edit", name: "edit", kind: "file_edit" },
    });
    expect(events({
      type: "tool_execution_update",
      toolCallId: "call_edit",
      toolName: "edit",
      args: {},
      partialResult: { content: [{ type: "text", text: "first" }] },
    }, state)[0]).toMatchObject({ type: "tool.output", toolId: "call_edit", chunk: "first" });
    expect(events({
      type: "tool_execution_update",
      toolCallId: "call_edit",
      toolName: "edit",
      args: {},
      partialResult: { content: [{ type: "text", text: "first second" }] },
    }, state)[0]).toMatchObject({ type: "tool.output", toolId: "call_edit", chunk: " second" });

    const completed = events({
      type: "tool_execution_end",
      toolCallId: "call_edit",
      toolName: "edit",
      result: {
        content: [{ type: "text", text: "first second" }],
        details: { diff: "-one\n+two" },
      },
      isError: false,
    }, state);
    expect(completed).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: "tool.completed",
        toolId: "call_edit",
        outcome: "success",
      }),
      expect.objectContaining({
        type: "file.changed",
        changes: [{ path: "src/index.ts", kind: "modify", diff: "-one\n+two" }],
      }),
    ]));
  });

  it("maps session and per-message token usage plus dollar cost", () => {
    const state = createPiTranslationState();
    expect(events({
      id: "stats",
      type: "response",
      command: "get_session_stats",
      success: true,
      data: {
        tokens: { input: 100, output: 20, cacheRead: 50, cacheWrite: 0, total: 170 },
        cost: 0.1,
        contextUsage: { tokens: 80, contextWindow: 200_000, percent: 0.04 },
      },
    }, state)[0]).toMatchObject({
      type: "usage.updated",
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        cachedInputTokens: 50,
        contextUsed: 80,
        contextWindow: 200_000,
        costUSD: 0.1,
      },
    });

    const messageEvents = events({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Done" }],
        stopReason: "stop",
        usage: {
          input: 10,
          output: 5,
          cacheRead: 2,
          cacheWrite: 0,
          cost: { input: 0.01, output: 0.02, cacheRead: 0.001, cacheWrite: 0, total: 0.031 },
        },
      },
    }, state);
    expect(messageEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "message.completed", text: "Done" }),
      expect.objectContaining({
        type: "usage.updated",
        usage: {
          inputTokens: 110,
          outputTokens: 25,
          cachedInputTokens: 52,
          contextUsed: 80,
          contextWindow: 200_000,
          costUSD: 0.131,
        },
      }),
    ]));
  });

  it("maps the emulated extension approval bridge without claiming native approval", () => {
    const state = createPiTranslationState();
    const permission = events({
      type: "extension_ui_request",
      id: "approval-1",
      method: "select",
      title: `${PERMISSION_PREFIX}${JSON.stringify({
        toolName: "bash",
        input: { command: "git status" },
      })}`,
      options: ["Allow", "Deny"],
    }, state)[0];
    expect(permission).toMatchObject({
      type: "permission.requested",
      request: {
        id: "approval-1",
        kind: "shell",
        command: "git status",
      },
    });
  });

  it("surfaces documented but unmapped native events as unknown", () => {
    const state = createPiTranslationState();
    for (const fixture of [
      { type: "agent_start" },
      { type: "agent_end", messages: [] },
      { type: "turn_start" },
      { type: "queue_update", steering: [], followUp: [] },
      {
        type: "message_update",
        assistantMessageEvent: { type: "toolcall_delta", delta: "{}" },
      },
    ]) {
      expect(events(fixture, state)[0]).toMatchObject({ type: "unknown" });
    }
  });
});

function events(record: PiRecord, state: ReturnType<typeof createPiTranslationState>) {
  return translatePiRecord(record, state)
    .filter((translation): translation is Extract<PiTranslation, { kind: "event" }> =>
      translation.kind === "event")
    .map((translation) => translation.event);
}
