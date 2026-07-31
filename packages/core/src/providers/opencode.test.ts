import { describe, expect, it } from "vitest";
import {
  createOpencodeTranslatorState,
  opencodePermissionConfig,
  opencodePermissionResponseRequest,
  parseOpencodeModel,
  translateOpencodeEvent,
  translateOpencodeMessage,
} from "./opencode/protocol.js";

const rootSessionId = "ses_root";

function event(type: string, properties: Record<string, unknown>) {
  return { type, properties };
}

describe("OpenCode protocol translation", () => {
  it("parses provider/model strings at the first slash", () => {
    expect(parseOpencodeModel("anthropic/claude-sonnet-4-6")).toEqual({
      providerID: "anthropic",
      modelID: "claude-sonnet-4-6",
    });
    expect(parseOpencodeModel("openrouter/vendor/model")).toEqual({
      providerID: "openrouter",
      modelID: "vendor/model",
    });
    expect(() => parseOpencodeModel("missing-provider-separator")).toThrow(/provider\/model/);
  });

  it("maps every permission mode to OpenCode's inline permission config", () => {
    expect(opencodePermissionConfig("read-only")).toEqual({ bash: "deny", edit: "deny" });
    expect(opencodePermissionConfig("ask")).toEqual({ bash: "ask", edit: "ask" });
    expect(opencodePermissionConfig("accept-edits")).toEqual({ bash: "ask", edit: "allow" });
    expect(opencodePermissionConfig("full-auto")).toBe("allow");
  });

  it("maps permission responses to the deprecated session reply endpoint", () => {
    expect(opencodePermissionResponseRequest("ses_a/b", "per_1", {
      behavior: "allow",
    })).toEqual({
      path: "/session/ses_a%2Fb/permissions/per_1",
      body: { response: "once" },
    });
    expect(opencodePermissionResponseRequest(rootSessionId, "per_2", {
      behavior: "allow",
      scope: "session",
    }).body).toEqual({ response: "always" });
    expect(opencodePermissionResponseRequest(rootSessionId, "per_3", {
      behavior: "deny",
      message: "not safe",
    }).body).toEqual({ response: "reject" });
  });

  it("streams and completes text and reasoning parts from SSE fixtures", () => {
    const state = createOpencodeTranslatorState(rootSessionId);
    const textStart = event("message.part.updated", {
      part: {
        id: "prt_text",
        sessionID: rootSessionId,
        messageID: "msg_1",
        type: "text",
        text: "",
        time: { start: 100 },
      },
    });
    expect(translateOpencodeEvent(textStart, state).events).toEqual([
      { type: "message.delta", text: "", raw: textStart },
    ]);

    const textDelta = event("message.part.delta", {
      sessionID: rootSessionId,
      messageID: "msg_1",
      partID: "prt_text",
      field: "text",
      delta: "hello",
    });
    expect(translateOpencodeEvent(textDelta, state).events).toEqual([
      { type: "message.delta", text: "hello", raw: textDelta },
    ]);

    const textEnd = event("message.part.updated", {
      part: {
        id: "prt_text",
        sessionID: rootSessionId,
        messageID: "msg_1",
        type: "text",
        text: "hello",
        time: { start: 100, end: 110 },
      },
    });
    expect(translateOpencodeEvent(textEnd, state).events).toEqual([
      { type: "message.completed", text: "hello", raw: textEnd },
    ]);

    const reasoningStart = event("message.part.updated", {
      part: {
        id: "prt_reason",
        sessionID: rootSessionId,
        messageID: "msg_1",
        type: "reasoning",
        text: "",
        time: { start: 100 },
      },
    });
    translateOpencodeEvent(reasoningStart, state);
    const reasoningDelta = event("message.part.delta", {
      sessionID: rootSessionId,
      messageID: "msg_1",
      partID: "prt_reason",
      field: "text",
      delta: "thinking",
    });
    expect(translateOpencodeEvent(reasoningDelta, state).events[0]).toMatchObject({
      type: "reasoning.delta",
      text: "thinking",
      raw: reasoningDelta,
    });
  });

  it("translates tool state, incremental output, file diffs, and todos", () => {
    const state = createOpencodeTranslatorState(rootSessionId);
    const pending = event("message.part.updated", {
      part: {
        id: "prt_bash",
        sessionID: rootSessionId,
        messageID: "msg_1",
        type: "tool",
        callID: "bash_1",
        tool: "bash",
        state: { status: "pending", input: {}, raw: "" },
      },
    });
    expect(translateOpencodeEvent(pending, state).events[0]).toMatchObject({
      type: "tool.started",
      tool: { id: "bash_1", name: "bash", kind: "shell" },
      raw: pending,
    });

    const running = event("message.part.updated", {
      part: {
        id: "prt_bash",
        type: "tool",
        callID: "bash_1",
        tool: "bash",
        state: {
          status: "running",
          input: { command: "printf ok" },
          metadata: { output: "ok", description: "Print ok" },
          time: { start: 101 },
        },
      },
    });
    expect(translateOpencodeEvent(running, state).events).toEqual([
      {
        type: "tool.started",
        tool: {
          id: "bash_1",
          name: "bash",
          kind: "shell",
          input: { command: "printf ok" },
          title: "Print ok",
        },
        raw: running,
      },
      { type: "tool.output", toolId: "bash_1", chunk: "ok", raw: running },
    ]);

    const edit = event("message.part.updated", {
      part: {
        id: "prt_edit",
        type: "tool",
        callID: "edit_1",
        tool: "edit",
        state: {
          status: "completed",
          input: { filePath: "src/a.ts" },
          output: "done",
          title: "Edit src/a.ts",
          metadata: { diff: "@@ -1 +1 @@\n-old\n+new" },
          time: { start: 100, end: 110 },
        },
      },
    });
    expect(translateOpencodeEvent(edit, state).events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "tool.completed", toolId: "edit_1", outcome: "success" }),
      {
        type: "file.changed",
        changes: [{ path: "src/a.ts", kind: "modify", diff: "@@ -1 +1 @@\n-old\n+new" }],
        raw: edit,
      },
    ]));

    const patchText = "*** Begin Patch\n*** Add File: src/new.ts\n+export {};\n*** End Patch";
    const applyPatch = event("message.part.updated", {
      part: {
        id: "prt_patch",
        type: "tool",
        callID: "patch_1",
        tool: "apply_patch",
        state: {
          status: "completed",
          input: { patchText },
          output: "",
          title: "Apply patch",
          metadata: {},
          time: { start: 100, end: 110 },
        },
      },
    });
    expect(translateOpencodeEvent(applyPatch, state).events).toEqual(expect.arrayContaining([
      { type: "tool.output", toolId: "patch_1", chunk: "", raw: applyPatch },
      {
        type: "file.changed",
        changes: [{ path: "src/new.ts", kind: "create", diff: patchText }],
        raw: applyPatch,
      },
    ]));

    const todo = event("message.part.updated", {
      part: {
        id: "prt_todo",
        type: "tool",
        callID: "todo_1",
        tool: "todowrite",
        state: {
          status: "completed",
          input: { todos: [{ content: "Implement", status: "in_progress", priority: "high" }] },
          output: "[]",
          title: "1 todos",
          metadata: { todos: [{ content: "Implement", status: "in_progress", priority: "high" }] },
          time: { start: 100, end: 110 },
        },
      },
    });
    expect(translateOpencodeEvent(todo, state).events).toEqual(expect.arrayContaining([
      { type: "todo.updated", todos: [{ text: "Implement", status: "in_progress" }], raw: todo },
    ]));
  });

  it("maps permission requests with the native payload intact", () => {
    const state = createOpencodeTranslatorState(rootSessionId);
    const raw = event("permission.asked", {
      id: "per_1",
      sessionID: rootSessionId,
      permission: "bash",
      patterns: ["echo klein-probe-ok"],
      always: ["echo *"],
      metadata: {},
      tool: { messageID: "msg_1", callID: "bash_1" },
    });
    expect(translateOpencodeEvent(raw, state).events).toEqual([
      {
        type: "permission.requested",
        request: {
          id: "per_1",
          kind: "shell",
          title: "bash: echo klein-probe-ok",
          command: "echo klein-probe-ok",
          raw: raw.properties,
        },
        raw,
      },
    ]);
  });

  it("translates the plain message JSON response and aggregates usage", () => {
    const state = createOpencodeTranslatorState(rootSessionId);
    const response = {
      info: {
        id: "msg_assistant",
        sessionID: rootSessionId,
        role: "assistant",
        parentID: "msg_user",
        cost: 0.25,
        tokens: {
          input: 100,
          output: 20,
          reasoning: 5,
          cache: { read: 10, write: 0 },
        },
      },
      parts: [{
        id: "prt_final",
        sessionID: rootSessionId,
        messageID: "msg_assistant",
        type: "text",
        text: "done",
        time: { start: 100, end: 110 },
      }],
    };
    expect(translateOpencodeMessage(response, state).events).toEqual([
      {
        type: "usage.updated",
        usage: {
          inputTokens: 100,
          outputTokens: 20,
          cachedInputTokens: 10,
          reasoningTokens: 5,
          costUSD: 0.25,
        },
        raw: response,
      },
      { type: "message.completed", text: "done", raw: response },
    ]);
  });

  it("tracks child sessions and completes only the root turn on root session.idle", () => {
    const state = createOpencodeTranslatorState(rootSessionId);
    const childCreated = event("session.created", {
      info: {
        id: "ses_child",
        parentID: rootSessionId,
        title: "probe subagent (@general subagent)",
      },
    });
    expect(translateOpencodeEvent(childCreated, state).events[0]).toMatchObject({
      type: "subagent.started",
      subagent: { id: "ses_child", name: "general", native: true },
    });

    const childIdle = event("session.idle", { sessionID: "ses_child" });
    expect(translateOpencodeEvent(childIdle, state)).toEqual({
      events: [{
        type: "subagent.completed",
        subagent: {
          id: "ses_child",
          name: "general",
          task: "probe subagent (@general subagent)",
          native: true,
        },
        outcome: "success",
        raw: childIdle,
      }],
    });

    const rootIdle = event("session.idle", { sessionID: rootSessionId });
    expect(translateOpencodeEvent(rootIdle, state)).toEqual({
      events: [],
      turn: { kind: "complete", raw: rootIdle },
    });
  });

  it("does not fold interleaved child text or usage into the root turn", () => {
    const state = createOpencodeTranslatorState(rootSessionId);
    const childText = event("message.part.updated", {
      part: {
        id: "prt_child",
        sessionID: "ses_child",
        messageID: "msg_child",
        type: "text",
        text: "SUBOK",
        time: { start: 100, end: 110 },
      },
    });
    expect(translateOpencodeEvent(childText, state).events).toEqual([
      { type: "unknown", nativeType: "child.message.part.updated", raw: childText },
    ]);

    const childMessage = event("message.updated", {
      info: {
        id: "msg_child",
        sessionID: "ses_child",
        role: "assistant",
        cost: 1,
        tokens: { input: 10, output: 2, reasoning: 1, cache: { read: 0, write: 0 } },
      },
    });
    expect(translateOpencodeEvent(childMessage, state).events).toEqual([
      { type: "unknown", nativeType: "child.message.updated", raw: childMessage },
    ]);
    expect(state.messageUsage.size).toBe(0);
  });

  it("surfaces every documented non-normalized part and undocumented event as unknown", () => {
    const state = createOpencodeTranslatorState(rootSessionId);
    for (const type of [
      "file",
      "subtask",
      "step-start",
      "step-finish",
      "snapshot",
      "patch",
      "agent",
      "retry",
      "compaction",
    ]) {
      const raw = event("message.part.updated", { part: { id: `prt_${type}`, type } });
      expect(translateOpencodeEvent(raw, state).events).toEqual([
        { type: "unknown", nativeType: `part.${type}`, raw },
      ]);
    }
    const heartbeat = event("server.heartbeat", {});
    expect(translateOpencodeEvent(heartbeat, state).events).toEqual([
      { type: "unknown", nativeType: "server.heartbeat", raw: heartbeat },
    ]);
  });
});
