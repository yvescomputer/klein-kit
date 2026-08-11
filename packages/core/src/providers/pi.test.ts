import { describe, expect, it } from "vitest";
import type { SessionOptions } from "../types/session.js";
import {
  PiJsonLineDecoder,
  PERMISSION_PREFIX,
  createPiTranslationState,
  translatePiRecord,
} from "./pi/protocol.js";
import type { PiRecord, PiTranslation, PiTranslationState } from "./pi/protocol.js";
import { buildPiSpawnArgs, parsePiModels } from "./pi/session.js";
import permissionGate, { GATE_COMMAND } from "./pi/permission-gate.js";
import type { PiToolCallHandler } from "./pi/permission-gate.js";

describe("Pi JSON/RPC framing", () => {
  it("normalizes get_available_models responses", () => {
    expect(parsePiModels({
      type: "response",
      success: true,
      data: { models: [{ provider: "anthropic", id: "claude-sonnet-4-6", contextWindow: 200_000 }] },
    })).toEqual([{
      id: "anthropic/claude-sonnet-4-6",
      displayName: "claude-sonnet-4-6",
      provider: "anthropic",
      contextWindow: 200_000,
    }]);
    expect(() => parsePiModels({ data: {} })).toThrow(/malformed/);
  });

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
      permissionMode: "accept-edits",
    })).toEqual([
      "--mode", "rpc",
      "--session", "019fb807-8b1c-73ab-99b9-7deffce49b7d",
      "--model", "openai-codex/gpt-5.5",
      "--thinking", "xhigh",
      "--append-system-prompt", "Keep changes focused.",
      "-ne", "-e", "/adapter/permission-gate.js",
    ]);
  });

  it("withholds the mutating tools in read-only mode", () => {
    expect(buildPiSpawnArgs({}, {
      permissionExtensionPath: "/adapter/permission-gate.js",
      permissionMode: "read-only",
    })).toEqual([
      "--mode", "rpc",
      "--tools", "read,grep,find,ls",
      "-ne", "-e", "/adapter/permission-gate.js",
    ]);
  });
});

describe("Pi native event translation", () => {
  it("translates session identity, assistant text, and reasoning", () => {
    const state = createPiTranslationState();
    const stateFixture = {
      id: "1",
      type: "response",
      command: "get_state",
      success: true,
      data: {
        sessionId: "019fb807-8b1c-73ab-99b9-7deffce49b7d",
        thinkingLevel: "high",
        model: { provider: "openai-codex", id: "gpt-5.5", contextWindow: 272_000 },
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
      assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Inspecting" },
    }, state)[0]).toMatchObject({ type: "reasoning.delta", text: "Inspecting" });
    expect(events({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: "Inspecting files" },
    }, state)[0]).toMatchObject({ type: "reasoning.completed", text: "Inspecting files" });
    expect(events({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "Hello" },
    }, state)[0]).toMatchObject({ type: "message.delta", text: "Hello" });
    expect(events({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "Hello world" }] },
    }, state)).toContainEqual(
      expect.objectContaining({ type: "message.completed", text: "Hello world" }),
    );
  });

  // Pi emits one turn_start/turn_end pair per LLM call, so a tool-using run
  // produces several before it settles. Completing on turn_end ended the klein-kit
  // turn while Pi was still working, and the next prompt was then rejected with
  // "Agent is already processing".
  it("ends the turn on agent_end, not on the turn_end of each LLM call", () => {
    const state = createPiTranslationState();
    const toolUseTurn = translatePiRecord({
      type: "turn_end",
      message: { role: "assistant", content: [], stopReason: "toolUse" },
      toolResults: [{ role: "toolResult", toolCallId: "call_1" }],
    }, state);
    expect(toolUseTurn.every((translation) => translation.kind === "event")).toBe(true);

    translatePiRecord({
      type: "turn_end",
      message: { role: "assistant", content: [{ type: "text", text: "Done" }], stopReason: "stop" },
      toolResults: [],
    }, state);
    expect(translatePiRecord({
      type: "agent_end",
      messages: [
        { role: "assistant", content: [{ type: "text", text: "Done" }], stopReason: "stop" },
        { role: "toolResult", toolCallId: "call_1", isError: false },
      ],
    }, state)).toEqual([
      expect.objectContaining({ kind: "complete", stopReason: "completed" }),
    ]);
  });

  it("fails the turn from an agent_end that arrives without a turn_end", () => {
    // Pi's run-failure path emits agent_end directly, carrying only the failure.
    expect(translatePiRecord({
      type: "agent_end",
      messages: [{
        role: "assistant",
        content: [{ type: "text", text: "" }],
        stopReason: "error",
        errorMessage: "529 overloaded_error: Overloaded",
      }],
    }, createPiTranslationState())).toEqual([
      { kind: "fail", message: "529 overloaded_error: Overloaded", raw: expect.anything() },
    ]);
  });

  it("reports an aborted run as an interrupted turn", () => {
    const state = createPiTranslationState();
    expect(events({
      type: "message_update",
      message: { role: "assistant", errorMessage: "Aborted by user" },
      assistantMessageEvent: {
        type: "error",
        reason: "aborted",
        error: { role: "assistant", stopReason: "aborted", errorMessage: "Aborted by user" },
      },
    }, state)[0]).toMatchObject({
      type: "notice",
      level: "warning",
      message: "Aborted by user",
    });
    expect(translatePiRecord({ type: "agent_end", messages: [] }, state)).toEqual([
      expect.objectContaining({ kind: "complete", stopReason: "interrupted" }),
    ]);
  });

  it("keeps the last text message as the turn's final text", () => {
    const state = createPiTranslationState();
    // A tool-call-only assistant message has no text; emitting "" for it would
    // clobber the final text BaseSession folds into the turn result.
    expect(events({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "call_1", name: "bash" }],
        stopReason: "toolUse",
      },
    }, state).some((piEvent) => piEvent.type === "message.completed")).toBe(false);
    expect(events({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "thinking", thinking: "hidden" }, { type: "text", text: "All set" }],
        stopReason: "stop",
      },
    }, state)).toContainEqual(
      expect.objectContaining({ type: "message.completed", text: "All set" }),
    );
  });

  it("streams accumulated tool output as deltas and records edits", () => {
    const state = createPiTranslationState();
    expect(events({
      type: "tool_execution_start",
      toolCallId: "call_edit",
      toolName: "edit",
      args: { path: "src/index.ts", edits: [{ oldText: "one", newText: "two" }] },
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

    expect(events({
      type: "tool_execution_end",
      toolCallId: "call_edit",
      toolName: "edit",
      result: {
        content: [{ type: "text", text: "first second" }],
        details: { diff: "-one\n+two" },
      },
      isError: false,
    }, state)).toEqual(expect.arrayContaining([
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

  it("takes the tool name and args from the start event when the end omits them", () => {
    const state = createPiTranslationState();
    events({
      type: "tool_execution_start",
      toolCallId: "call_write",
      toolName: "write",
      args: { path: "src/new.ts", content: "export {};" },
    }, state);
    expect(events({
      type: "tool_execution_end",
      toolCallId: "call_write",
      result: { content: [] },
      isError: false,
    }, state)).toContainEqual(
      expect.objectContaining({
        type: "file.changed",
        changes: [{ path: "src/new.ts", kind: "create" }],
      }),
    );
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
        contextUsage: { tokens: 170, contextWindow: 200_000, percent: 0.085 },
      },
    }, state)[0]).toMatchObject({
      type: "usage.updated",
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        cachedInputTokens: 50,
        contextUsed: 170,
        contextWindow: 200_000,
        costUSD: 0.1,
      },
    });

    expect(events({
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
          totalTokens: 187,
          cost: { input: 0.01, output: 0.02, cacheRead: 0.001, cacheWrite: 0, total: 0.031 },
        },
      },
    }, state)).toContainEqual(
      expect.objectContaining({
        type: "usage.updated",
        usage: {
          inputTokens: 110,
          outputTokens: 25,
          cachedInputTokens: 52,
          // Spend accumulates; context occupancy is the latest snapshot.
          contextUsed: 187,
          contextWindow: 200_000,
          costUSD: 0.131,
        },
      }),
    );
  });

  it("reports the resolved model once per set_model, from the response", () => {
    const state = createPiTranslationState();
    expect(events({
      id: "klein-3",
      type: "response",
      command: "set_model",
      success: true,
      data: { id: "claude-sonnet-4-20250514", provider: "anthropic", contextWindow: 200_000 },
    }, state)).toEqual([
      expect.objectContaining({
        type: "model.changed",
        model: "anthropic/claude-sonnet-4-20250514",
      }),
    ]);
    expect(state.currentProvider).toBe("anthropic");
  });

  it("surfaces a rejected command without ending the session", () => {
    expect(events({
      id: "klein-2",
      type: "response",
      command: "set_model",
      success: false,
      error: "Model not found: invalid/model",
    }, createPiTranslationState())).toEqual([
      expect.objectContaining({
        type: "session.error",
        error: { message: "Model not found: invalid/model" },
      }),
    ]);
  });

  it("maps the emulated extension approval bridge without claiming native approval", () => {
    const state = createPiTranslationState();
    expect(events({
      type: "extension_ui_request",
      id: "approval-1",
      method: "select",
      title: `${PERMISSION_PREFIX}${JSON.stringify({
        toolName: "bash",
        input: { command: "git status" },
      })}`,
      options: ["Allow", "Deny"],
    }, state)[0]).toMatchObject({
      type: "permission.requested",
      request: { id: "approval-1", kind: "shell", command: "git status" },
    });

    expect(events({
      type: "extension_ui_request",
      id: "approval-2",
      method: "select",
      title: `${PERMISSION_PREFIX}${JSON.stringify({
        toolName: "write",
        input: { path: "src/index.ts", content: "export {};" },
      })}`,
      options: ["Allow", "Deny"],
    }, state)[0]).toMatchObject({
      type: "permission.requested",
      request: {
        id: "approval-2",
        kind: "file_edit",
        changes: [{ path: "src/index.ts", kind: "create" }],
      },
    });
  });

  it("ignores the fire-and-forget UI methods that expect no reply", () => {
    // Third-party extensions emit these unsolicited, ahead of any response.
    const state = createPiTranslationState();
    for (const fixture of [
      {
        type: "extension_ui_request",
        id: "a",
        method: "setStatus",
        statusKey: "effort",
        statusText: "high",
      },
      { type: "extension_ui_request", id: "b", method: "notify", message: "hi" },
      { type: "extension_ui_request", id: "c", method: "select", title: "Pick", options: ["a"] },
    ]) {
      expect(events(fixture, state)[0]).toMatchObject({ type: "unknown" });
    }
  });

  it("surfaces documented but unmapped native events as unknown", () => {
    const state = createPiTranslationState();
    for (const fixture of [
      { type: "agent_start" },
      { type: "turn_start" },
      { type: "queue_update", steering: [], followUp: [] },
      { type: "message_update", assistantMessageEvent: { type: "toolcall_delta", delta: "{}" } },
      {
        type: "message_update",
        assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "Hi" },
      },
    ]) {
      expect(events(fixture, state)[0]).toMatchObject({ type: "unknown" });
    }
  });
});

describe("Pi permission gate extension", () => {
  it("applies each permission mode to Pi's blocking tool hook", async () => {
    expect(await gate("full-auto", "bash", { command: "rm -rf build" })).toEqual({ asked: false });
    expect(await gate("read-only", "read", { path: "src/index.ts" })).toEqual({ asked: false });
    expect(await gate("read-only", "grep", { pattern: "TODO" })).toEqual({ asked: false });
    expect(await gate("read-only", "write", { path: "src/index.ts" })).toMatchObject({
      blocked: true,
      asked: false,
    });
    expect(await gate("accept-edits", "edit", { path: "src/index.ts" })).toEqual({ asked: false });
    expect(await gate("accept-edits", "bash", { command: "npm test" })).toMatchObject({
      asked: true,
    });
    expect(await gate("ask", "edit", { path: "src/index.ts" })).toMatchObject({ asked: true });
  });

  it("blocks rather than hanging when no approval UI is connected", async () => {
    expect(await gate("ask", "bash", { command: "npm test" }, { hasUI: false })).toMatchObject({
      blocked: true,
      asked: false,
    });
  });

  it("encodes the approval so the adapter can translate it back", async () => {
    const asked = await gate("ask", "bash", { command: "git status" });
    const request = events(
      { type: "extension_ui_request", id: "approval-9", method: "select", title: asked.title },
      createPiTranslationState(),
    )[0];
    expect(request).toMatchObject({
      type: "permission.requested",
      request: { kind: "shell", command: "git status" },
    });
  });

  it("denies the tool call when the client answers anything but Allow", async () => {
    expect(await gate("ask", "bash", { command: "npm test" }, { choice: "Deny" })).toMatchObject({
      blocked: true,
    });
    expect(await gate("ask", "bash", { command: "npm test" }, { choice: undefined })).toMatchObject({
      blocked: true,
    });
  });
});

interface GateOutcome {
  asked: boolean;
  blocked?: true;
  reason?: string;
  title?: string;
}

/** Drives the extension the way Pi does: register the hook, then fire one tool call. */
async function gate(
  mode: string,
  toolName: string,
  input: unknown,
  options: { hasUI?: boolean; choice?: string | undefined } = {},
): Promise<GateOutcome> {
  const previous = process.env["KLEIN_KIT_PI_PERMISSION_MODE"];
  process.env["KLEIN_KIT_PI_PERMISSION_MODE"] = mode;
  let handler: PiToolCallHandler | undefined;
  const registered: string[] = [];
  try {
    permissionGate({
      on: (_event, toolCallHandler) => { handler = toolCallHandler; },
      registerCommand: (name) => { registered.push(name); },
    });
  } finally {
    if (previous === undefined) delete process.env["KLEIN_KIT_PI_PERMISSION_MODE"];
    else process.env["KLEIN_KIT_PI_PERMISSION_MODE"] = previous;
  }
  if (!handler) throw new Error("the gate registered no tool_call handler");
  // The adapter refuses to start a gated session unless it finds this command.
  expect(registered).toContain(GATE_COMMAND);

  let title: string | undefined;
  const result = await handler({ toolName, input }, {
    hasUI: options.hasUI ?? true,
    ui: {
      select: async (dialogTitle) => {
        title = dialogTitle;
        return "choice" in options ? options.choice : "Allow";
      },
    },
  });
  return {
    asked: title !== undefined,
    ...(result ? { blocked: true as const, reason: result.reason } : {}),
    ...(title !== undefined ? { title } : {}),
  };
}

function events(record: PiRecord, state: PiTranslationState) {
  return translatePiRecord(record, state)
    .filter((translation): translation is Extract<PiTranslation, { kind: "event" }> =>
      translation.kind === "event")
    .map((translation) => translation.event);
}
