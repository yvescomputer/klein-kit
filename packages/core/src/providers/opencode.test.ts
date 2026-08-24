import { describe, expect, it } from "vitest";
import { parseOpencodeModels } from "./opencode.js";
import {
  arbitrateOpencodePermission,
  createOpencodeTranslatorState,
  OPENCODE_ALWAYS_ASK_PERMISSION,
  opencodePermissionResponseRequest,
  opencodeSessionBusy,
  parseOpencodeModel,
  parseOpencodeServerUrl,
  splitSseFrames,
  translateOpencodeEvent,
  translateOpencodePermissions,
} from "./opencode/protocol.js";

const rootSessionId = "ses_root";

function event(type: string, properties: Record<string, unknown>) {
  return { type, properties };
}

describe("OpenCode protocol translation", () => {
  it("normalizes only configured provider models", () => {
    expect(parseOpencodeModels({
      default: { anthropic: "claude-sonnet-4-6" },
      providers: [{
        id: "anthropic",
        models: {
          "claude-sonnet-4-6": {
            id: "claude-sonnet-4-6",
            name: "Claude Sonnet 4.6",
            status: "active",
            limit: { context: 200_000 },
            capabilities: { input: { image: true } },
            variants: { high: {}, max: {} },
          },
        },
      }],
    })).toEqual([{
      id: "anthropic/claude-sonnet-4-6",
      displayName: "Claude Sonnet 4.6",
      provider: "anthropic",
      isDefault: true,
      status: "active",
      reasoningEfforts: ["high", "max"],
      contextWindow: 200_000,
      supportsImages: true,
    }]);
    expect(() => parseOpencodeModels({ providers: [] })).toThrow(/malformed/);
  });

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

  it("holds the server in ask mode and arbitrates each request per the current mode", () => {
    expect(OPENCODE_ALWAYS_ASK_PERMISSION).toEqual({ bash: "ask", edit: "ask" });

    expect(arbitrateOpencodePermission("full-auto", "shell")).toBe("allow");
    expect(arbitrateOpencodePermission("full-auto", "network")).toBe("allow");
    expect(arbitrateOpencodePermission("read-only", "shell")).toBe("deny");
    expect(arbitrateOpencodePermission("read-only", "file_edit")).toBe("deny");
    expect(arbitrateOpencodePermission("read-only", "network")).toBeUndefined();
    expect(arbitrateOpencodePermission("accept-edits", "file_edit")).toBe("allow");
    expect(arbitrateOpencodePermission("accept-edits", "shell")).toBeUndefined();
    expect(arbitrateOpencodePermission("ask", "shell")).toBeUndefined();
    expect(arbitrateOpencodePermission("ask", "file_edit")).toBeUndefined();
  });

  it("answers permissions on the request-scoped reply endpoint", () => {
    expect(opencodePermissionResponseRequest("per_1", { behavior: "allow" })).toEqual({
      path: "/permission/per_1/reply",
      body: { reply: "once" },
    });
    expect(opencodePermissionResponseRequest("per_2", {
      behavior: "allow",
      scope: "session",
    }).body).toEqual({ reply: "always" });
    // The message reaches the model in the rejected tool call's error.
    expect(opencodePermissionResponseRequest("per/3", {
      behavior: "deny",
      message: "not safe",
    })).toEqual({
      path: "/permission/per%2F3/reply",
      body: { reply: "reject", message: "not safe" },
    });
  });

  it("splits SSE frames across chunk boundaries and line endings", () => {
    const first = splitSseFrames('data: {"type":"server.connected","properties":{}}\n\ndata: {"ty');
    expect(first.data).toEqual(['{"type":"server.connected","properties":{}}']);
    expect(splitSseFrames(`${first.rest}pe":"session.idle"}\n\n`).data)
      .toEqual(['{"type":"session.idle"}']);

    expect(splitSseFrames("data: a\r\ndata: b\r\n\r\n").data).toEqual(["a\nb"]);
    const splitCrLf = splitSseFrames("data: split\r");
    expect(splitCrLf.data).toEqual([]);
    expect(splitSseFrames(`${splitCrLf.rest}\n\r\n`).data).toEqual(["split"]);
    expect(splitSseFrames(": keep-alive\n\ndata:{}\n\n").data).toEqual(["{}"]);
    expect(splitSseFrames('data: {"partial":').data).toEqual([]);
  });

  it("reads the server url from the readiness line", () => {
    const stdout = "Warning: OPENCODE_SERVER_PASSWORD is not set; server is unsecured.\n"
      + "opencode server listening on http://127.0.0.1:47333\n";
    expect(parseOpencodeServerUrl(stdout)).toBe("http://127.0.0.1:47333");
    expect(parseOpencodeServerUrl("Performing one time database migration\n")).toBeUndefined();
  });

  it("reads busy state from the sparse session status map", () => {
    expect(opencodeSessionBusy({}, rootSessionId)).toBe(false);
    expect(opencodeSessionBusy({ [rootSessionId]: { type: "busy" } }, rootSessionId)).toBe(true);
    expect(opencodeSessionBusy({ ses_other: { type: "busy" } }, rootSessionId)).toBe(false);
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
    // The part is created empty and filled by deltas, so it produces no text
    // event of its own — but the frame is still surfaced, never dropped.
    expect(translateOpencodeEvent(textStart, state).events).toEqual([
      { type: "unknown", nativeType: "message.part.updated", raw: textStart },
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
    // `pending` carries an empty input, so the started event waits for the
    // arguments that arrive with `running`.
    expect(translateOpencodeEvent(pending, state).events).toEqual([
      { type: "unknown", nativeType: "message.part.updated", raw: pending },
    ]);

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

    // Every further output chunk repeats the running state; started fires once
    // and the output is diffed against what was already reported.
    const moreOutput = event("message.part.updated", {
      part: {
        id: "prt_bash",
        type: "tool",
        callID: "bash_1",
        tool: "bash",
        state: {
          status: "running",
          input: { command: "printf ok" },
          metadata: { output: "ok then more", description: "Print ok" },
          time: { start: 101 },
        },
      },
    });
    expect(translateOpencodeEvent(moreOutput, state).events).toEqual([
      { type: "tool.output", toolId: "bash_1", chunk: " then more", raw: moreOutput },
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
      {
        type: "checklist.updated",
        source: "todo",
        items: [{ text: "Implement", status: "in_progress" }],
        raw: todo,
      },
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

  it("sums usage across every assistant message of a turn", () => {
    const state = createOpencodeTranslatorState(rootSessionId);
    const assistant = (id: string, input: number) => event("message.updated", {
      info: {
        id,
        sessionID: rootSessionId,
        role: "assistant",
        parentID: "msg_user",
        cost: 0.25,
        tokens: { input, output: 20, reasoning: 5, cache: { read: 10, write: 0 } },
      },
    });

    const first = assistant("msg_a", 100);
    expect(translateOpencodeEvent(first, state).events).toEqual([{
      type: "usage.updated",
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        cachedInputTokens: 10,
        reasoningTokens: 5,
        costUSD: 0.25,
      },
      raw: first,
    }]);

    // The same message is re-sent as its parts stream; only changes count.
    expect(translateOpencodeEvent(first, state).events).toEqual([
      { type: "unknown", nativeType: "message.updated", raw: first },
    ]);

    const second = assistant("msg_b", 50);
    expect(translateOpencodeEvent(second, state).events[0]).toMatchObject({
      type: "usage.updated",
      usage: { inputTokens: 150, outputTokens: 40, costUSD: 0.5 },
    });
  });

  it("fails the turn on a provider error but not on an abort", () => {
    const state = createOpencodeTranslatorState(rootSessionId);
    const failed = event("message.updated", {
      info: {
        id: "msg_a",
        sessionID: rootSessionId,
        role: "assistant",
        error: { name: "ProviderAuthError", data: { providerID: "opencode", message: "no key" } },
      },
    });
    expect(translateOpencodeEvent(failed, state)).toEqual({
      events: [{ type: "session.error", error: { message: "no key" }, raw: failed }],
      turn: { kind: "fail", message: "no key", raw: failed },
    });

    const aborted = event("message.updated", {
      info: {
        id: "msg_b",
        sessionID: rootSessionId,
        role: "assistant",
        error: { name: "MessageAbortedError", data: { message: "aborted" } },
      },
    });
    expect(translateOpencodeEvent(aborted, state)).toEqual({
      events: [],
      turn: { kind: "complete", stopReason: "interrupted", raw: aborted },
    });
  });

  it("surfaces subagent permission requests and recovers pending ones after a reconnect", () => {
    const state = createOpencodeTranslatorState(rootSessionId);
    const childAsk = event("permission.asked", {
      id: "per_child",
      sessionID: "ses_child",
      permission: "edit",
      patterns: ["src/a.ts"],
      always: ["src/*"],
      metadata: {},
    });
    // A request left unanswered blocks the subagent, and with it the turn.
    expect(translateOpencodeEvent(childAsk, state).events).toEqual([{
      type: "permission.requested",
      request: {
        id: "per_child",
        kind: "file_edit",
        title: "edit: src/a.ts",
        changes: [{ path: "src/a.ts", kind: "modify" }],
        raw: childAsk.properties,
      },
      raw: childAsk,
    }]);

    const pending = [childAsk.properties, {
      id: "per_missed",
      sessionID: rootSessionId,
      permission: "bash",
      patterns: ["echo hi"],
      always: ["echo *"],
      metadata: {},
    }];
    const recovered = translateOpencodePermissions(pending, state).events;
    expect(recovered).toEqual([
      expect.objectContaining({
        type: "permission.requested",
        request: expect.objectContaining({ id: "per_missed", kind: "shell" }),
      }),
    ]);
    expect(translateOpencodePermissions(pending, state).events).toEqual([]);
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
