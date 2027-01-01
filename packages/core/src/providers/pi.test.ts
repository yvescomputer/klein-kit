import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { SessionOptions } from "../types/session.js";
import {
  PiJsonLineDecoder,
  PERMISSION_PREFIX,
  createPiTranslationState,
  translatePiRecord,
} from "./pi/protocol.js";
import type { PiRecord, PiTranslation, PiTranslationState } from "./pi/protocol.js";
import { PiSession, buildPiSpawnArgs, parsePiModels, piMcpServers } from "./pi/session.js";
import { PI_CAPABILITIES } from "./pi.js";
import { asarUnpackedPath } from "../internal/platform.js";
import permissionGate, { ALLOW_FOR_CHAT, GATE_COMMAND, MCP_COMMAND, MCP_SERVERS_ENV, MODE_COMMAND, READ_ONLY_TOOLS } from "./pi/permission-gate.js";
import type { PiExtensionApi, PiToolCallHandler } from "./pi/permission-gate.js";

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
      "--thinking", "max",
      "--append-system-prompt", "Keep changes focused.",
      "-ne", "-e", "/adapter/permission-gate.js",
    ]);
  });

  it("leaves read-only to the gate, so the chat can leave it again", () => {
    expect(buildPiSpawnArgs({}, {
      permissionExtensionPath: "/adapter/permission-gate.js",
      permissionMode: "read-only",
    })).toEqual([
      "--mode", "rpc",
      "-ne", "-e", "/adapter/permission-gate.js",
    ]);
  });
});

describe("Pi permission gate path", () => {
  it("points Pi at the unpacked copy when the app is packed into app.asar", () => {
    expect(asarUnpackedPath(
      "/opt/Klein/resources/app.asar/node_modules/@klein-kit/core/dist/providers/pi/permission-gate.js",
    )).toBe(
      "/opt/Klein/resources/app.asar.unpacked/node_modules/@klein-kit/core/dist/providers/pi/permission-gate.js",
    );
    expect(asarUnpackedPath(
      "C:\\Program Files\\Klein\\resources\\app.asar\\node_modules\\@klein-kit\\core\\dist\\providers\\pi\\permission-gate.js",
    )).toBe(
      "C:\\Program Files\\Klein\\resources\\app.asar.unpacked\\node_modules\\@klein-kit\\core\\dist\\providers\\pi\\permission-gate.js",
    );
  });

  it("leaves a path outside any archive alone", () => {
    expect(asarUnpackedPath("/work/klein/packages/core/dist/providers/pi/permission-gate.js"))
      .toBe("/work/klein/packages/core/dist/providers/pi/permission-gate.js");
    expect(asarUnpackedPath("/work/app.asar.unpacked/gate.js")).toBe("/work/app.asar.unpacked/gate.js");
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
    });
    // A thinking level is not a permission mode.
    expect(started).not.toHaveProperty("mode");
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

  it("emits only new bytes when rolling tail output drops earlier lines", () => {
    const state = createPiTranslationState();
    events({ type: "tool_execution_start", toolCallId: "bash_1", toolName: "bash", args: { command: "build" } }, state);

    const TAIL = 4_096;
    let buf = "";
    let emitted = "";
    let expected = "";
    for (let i = 0; i < 60; i++) {
      const line = `step-${String(i).padStart(4, "0")} ${"a".repeat(180)}\n`;
      expected += line;
      buf += line;
      if (buf.length > TAIL) buf = buf.slice(buf.length - TAIL);
      for (const ev of events({
        type: "tool_execution_update",
        toolCallId: "bash_1",
        partialResult: { content: [{ type: "text", text: buf }] },
      }, state)) {
        if (ev.type === "tool.output") emitted += ev.chunk;
      }
    }
    // Identical repeat emits no duplicate output.
    expect(events({
      type: "tool_execution_update",
      toolCallId: "bash_1",
      partialResult: { content: [{ type: "text", text: buf }] },
    }, state).filter((ev) => ev.type === "tool.output")).toEqual([]);

    // Final result with rolling tail + one extra trailing line emits only that trailing line.
    const trailing = "done!\n";
    const finalBuf = (buf + trailing).slice(-TAIL);
    expected += trailing;
    for (const ev of events({
      type: "tool_execution_end",
      toolCallId: "bash_1",
      toolName: "bash",
      result: { content: [{ type: "text", text: finalBuf }] },
      isError: false,
    }, state)) {
      if (ev.type === "tool.output") emitted += ev.chunk;
    }
    expect(emitted).toBe(expected);
  });

  it("handles repetitive rolling tails and unrelated replacements without dropping characters", () => {
    const state = createPiTranslationState();
    events({ type: "tool_execution_start", toolCallId: "rep", toolName: "bash", args: {} }, state);
    const base = `${"a".repeat(120)}b`;
    const next = `${"a".repeat(100)}bcde`;
    events({ type: "tool_execution_update", toolCallId: "rep", partialResult: { content: [{ type: "text", text: base }] } }, state);
    expect(events({
      type: "tool_execution_update",
      toolCallId: "rep",
      partialResult: { content: [{ type: "text", text: next }] },
    }, state)).toContainEqual(expect.objectContaining({ type: "tool.output", toolId: "rep", chunk: "cde" }));

    // Unrelated short replacement with 1-char boundary coincidence must not drop 'o'.
    events({ type: "tool_execution_start", toolCallId: "swap", toolName: "bash", args: {} }, state);
    events({ type: "tool_execution_update", toolCallId: "swap", partialResult: { content: [{ type: "text", text: "hello" }] } }, state);
    expect(events({
      type: "tool_execution_update",
      toolCallId: "swap",
      partialResult: { content: [{ type: "text", text: "orange" }] },
    }, state)).toContainEqual(expect.objectContaining({ type: "tool.output", toolId: "swap", chunk: "orange" }));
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

  it("leaves a rejected command to whoever sent it", () => {
    expect(events({
      id: "klein-2",
      type: "response",
      command: "set_model",
      success: false,
      error: "Model not found: invalid/model",
    }, createPiTranslationState())).toEqual([
      expect.objectContaining({ type: "unknown", nativeType: "response.rejected" }),
    ]);
  });

  it("reports a failed generation once, through the turn it fails", () => {
    const state = createPiTranslationState();
    expect(events({
      type: "message_update",
      message: { role: "assistant", errorMessage: "No API key found for anthropic" },
      assistantMessageEvent: {
        type: "error",
        reason: "error",
        error: { role: "assistant", stopReason: "error", errorMessage: "No API key found for anthropic" },
      },
    }, state)).toEqual([expect.objectContaining({ type: "unknown" })]);
    expect(translatePiRecord({ type: "agent_end", messages: [] }, state)).toEqual([
      expect.objectContaining({ kind: "fail", message: "No API key found for anthropic" }),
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

  it("keeps the turn open across an agent_end that announces a retry", () => {
    const state = createPiTranslationState();
    const failed = {
      role: "assistant",
      content: [],
      stopReason: "error",
      errorMessage: "529 overloaded",
    };
    expect(translatePiRecord({ type: "agent_end", messages: [failed], willRetry: true }, state))
      .toEqual([expect.objectContaining({ kind: "event", event: expect.objectContaining({ type: "unknown" }) })]);
    // The retried run succeeds; only its agent_end finishes the turn.
    expect(translatePiRecord({
      type: "agent_end",
      messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" }],
      willRetry: false,
    }, state)).toEqual([expect.objectContaining({ kind: "complete", stopReason: "completed" })]);
  });

  it("reports thinking level changes as effort changes, not mode changes", () => {
    expect(events({ type: "thinking_level_changed", level: "max" }, createPiTranslationState())[0])
      .toMatchObject({ type: "effort.changed", effort: "max" });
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

/** Raw RPC stdout recorded from pi 0.99.2 writing a file (system prompt text trimmed). */
describe("Pi recorded 0.99.2 stream", () => {
  const records = readFileSync(
    new URL("../../test/fixtures/pi-0.99.2-write-file.jsonl", import.meta.url),
    "utf8",
  ).split("\n").filter(Boolean).map((line) => JSON.parse(line) as PiRecord);

  it("normalizes a real tool-using run into one completed turn", () => {
    const state = createPiTranslationState();
    const translations = records.flatMap((record) => translatePiRecord(record, state));
    const normalized = translations.flatMap((translation) =>
      translation.kind === "event" ? [translation.event] : []);
    const ends = translations.filter((translation) => translation.kind !== "event");

    expect(ends).toEqual([expect.objectContaining({ kind: "complete", stopReason: "completed" })]);
    expect(normalized.find((event) => event.type === "session.started")).toMatchObject({
      model: "fake/fake-model",
    });
    expect(normalized.filter((event) => event.type === "reasoning.completed"))
      .toEqual([expect.objectContaining({ text: "Need to write the file." })]);
    expect(normalized.find((event) => event.type === "tool.started")).toMatchObject({
      tool: { id: "call_1", name: "write", kind: "file_edit" },
    });
    expect(normalized.filter((event) => event.type === "file.changed"))
      .toEqual([expect.objectContaining({ changes: [{ path: "ok.txt", kind: "create" }] })]);
    const completed = normalized.filter((event) => event.type === "message.completed");
    expect(completed.at(-1)).toMatchObject({ text: "ok" });
    // The transcript's system and user messages are not assistant replies.
    expect(completed).toHaveLength(1);
    expect(normalized.filter((event) => event.type === "usage.updated").at(-1))
      .toMatchObject({ usage: { inputTokens: 200, outputTokens: 10 } });
  });
});

describe("Pi RPC session against a scripted pi", () => {
  /**
   * A pi that answers every command at once, but set_model only after
   * `slowModelMs`; it logs each command. With `rejectOnClose`, a set_model
   * still in flight when stdin closes is rejected on the way out.
   */
  function scriptedPi(slowModelMs = 0, promptError?: string, askThenStop = false, rejectOnClose = false) {
    const directory = mkdtempSync(join(tmpdir(), "klein-fake-pi-"));
    const binary = join(directory, "pi");
    const log = join(directory, "commands.log");
    writeFileSync(log, "");
    writeFileSync(binary, `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
let buffer = "";
let modelInFlight;
const reply = (id, command, data) =>
  process.stdout.write(JSON.stringify({ id, type: "response", command, success: true, ...(data ? { data } : {}) }) + "\\n");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\\n")) >= 0) {
    const command = JSON.parse(buffer.slice(0, newline));
    buffer = buffer.slice(newline + 1);
    appendFileSync(${JSON.stringify(log)}, JSON.stringify(command) + "\\n");
    if (command.type === "get_state") reply(command.id, "get_state", { sessionId: "fake-session", thinkingLevel: "off", isStreaming: false });
    else if (command.type === "get_commands") reply(command.id, "get_commands", { commands: [{ name: "${GATE_COMMAND}" }, { name: "${MODE_COMMAND}" }] });
    else if (command.type === "get_session_stats") reply(command.id, "get_session_stats", { tokens: {}, cost: 0 });
    else if (command.type === "prompt" && ${JSON.stringify(promptError ?? null)} !== null && !command.message.startsWith("/")) {
      process.stdout.write(JSON.stringify({ id: command.id, type: "response", command: "prompt", success: false, error: ${JSON.stringify(promptError ?? "")} }) + "\\n");
      process.stdout.write(JSON.stringify({ id: "stray", type: "response", command: "steer", success: false, error: "nobody asked" }) + "\\n");
    }
    else if (command.type === "prompt" && ${askThenStop} && !command.message.startsWith("/")) {
      // The gate asks; the run is stopped before anyone answers.
      reply(command.id, "prompt");
      const title = ${JSON.stringify(PERMISSION_PREFIX)} + JSON.stringify({ toolName: "bash", input: { command: "make" } });
      process.stdout.write(JSON.stringify({ type: "extension_ui_request", id: "ask-1", method: "select", title, options: ["Allow", "Deny"] }) + "\\n");
      setTimeout(() => process.stdout.write(JSON.stringify({ type: "agent_end", messages: [{ role: "assistant", content: [], stopReason: "aborted" }] }) + "\\n"), 20);
    }
    else if (command.type === "prompt") reply(command.id, "prompt", { disposition: "handled" });
    else if (command.type === "set_model") {
      modelInFlight = command.id;
      setTimeout(() => reply(command.id, "set_model", { provider: "fake", id: command.modelId }), ${slowModelMs});
    }
    else reply(command.id, command.type);
  }
});
process.stdin.on("end", () => {
  if (${rejectOnClose} && modelInFlight) {
    process.stdout.write(JSON.stringify({ id: modelInFlight, type: "response", command: "set_model", success: false, error: "Model not found" }) + "\\n");
  }
  process.exit(0);
});
`);
    chmodSync(binary, 0o755);
    const commands = () => readFileSync(log, "utf8").split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; message?: string });
    return { directory, binary, commands };
  }

  it.skipIf(process.platform === "win32")(
    "finishes a turn whose prompt an extension handled without starting a run",
    async () => {
      const { directory, binary } = scriptedPi();
      const session = new PiSession(PI_CAPABILITIES, { cwd: directory }, binary, {
        permissionExtensionPath: join(directory, "gate.js"),
      });
      await session.initialize();
      const result = await session.prompt("/my-extension-command");
      expect(result.stopReason).toBe("completed");
      await session.close();
      const child = session.raw<{ process: { exitCode: number | null; signalCode: string | null } }>().process;
      expect(child.exitCode ?? child.signalCode).not.toBeNull();
    },
  );

  it.skipIf(process.platform === "win32")(
    "changes the gate's mode in a running chat, even one that started in full-auto",
    async () => {
      const { directory, binary, commands } = scriptedPi();
      const session = new PiSession(PI_CAPABILITIES, { cwd: directory, permissionMode: "full-auto" }, binary, {
        permissionExtensionPath: join(directory, "gate.js"),
      });
      await session.initialize();
      const changed: string[] = [];
      session.on("mode.changed", (event) => changed.push(event.mode));
      await session.setPermissionMode("ask");
      await session.setPermissionMode("read-only");
      expect(changed).toEqual(["ask", "read-only"]);
      // A full-auto chat never checked for the gate at startup; it does before relying on it.
      expect(commands().map((command) => command.type)).toContain("get_commands");
      expect(commands().filter((command) => command.type === "prompt").map((command) => command.message)).toEqual([
        `/${MODE_COMMAND} ask`,
        `/${MODE_COMMAND} read-only`,
      ]);
      await session.close();
    },
  );

  it.skipIf(process.platform === "win32")(
    "reports a rejected prompt once, as its turn's failure",
    async () => {
      const { directory, binary } = scriptedPi(0, "No API key found for anthropic");
      const session = new PiSession(PI_CAPABILITIES, { cwd: directory }, binary, {
        permissionExtensionPath: join(directory, "gate.js"),
      });
      await session.initialize();
      const errors: string[] = [];
      session.on("turn.failed", (event) => errors.push(`turn: ${event.error.message}`));
      session.on("session.error", (event) => errors.push(`session: ${event.error.message}`));
      session.on("notice", (event) => errors.push(`notice: ${event.message}`));
      await expect(session.prompt("hello")).rejects.toThrow("No API key found for anthropic");
      await new Promise((resolve) => setTimeout(resolve, 20));
      // A rejection nobody is waiting for still shows, from the session.
      expect([...errors].sort()).toEqual(["session: nobody asked", "turn: No API key found for anthropic"]);
      await session.close();
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not report a rejection that arrives while the session closes",
    async () => {
      const { directory, binary } = scriptedPi(60_000, undefined, false, true);
      const session = new PiSession(PI_CAPABILITIES, { cwd: directory }, binary, {
        permissionExtensionPath: join(directory, "gate.js"),
      });
      await session.initialize();
      const errors: string[] = [];
      session.on("session.error", (event) => errors.push(event.error.message));
      const turn = session.prompt("hello", { model: "fake/missing" });
      const settled = Promise.resolve(turn).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 20));
      await session.close();
      await settled;
      // Close already rejected the set_model; its late answer is nobody's news.
      expect(errors).toEqual([]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "settles a gate dialog its run left open when the run ends",
    async () => {
      const { directory, binary } = scriptedPi(0, undefined, true);
      const session = new PiSession(PI_CAPABILITIES, { cwd: directory }, binary, {
        permissionExtensionPath: join(directory, "gate.js"),
      });
      await session.initialize();
      const seen: string[] = [];
      session.on("permission.requested", (event) => seen.push(`asked ${event.request.id}`));
      session.on("permission.resolved", (event) => seen.push(`${event.behavior} ${event.requestId}`));
      session.on("turn.completed", (event) => seen.push(`completed ${event.result.stopReason}`));
      await session.prompt("build it");
      expect(seen).toEqual(["asked ask-1", "canceled ask-1", "completed interrupted"]);
      await session.close();
    },
  );

  it.skipIf(process.platform === "win32")(
    "never sends a prompt that was stopped while the model was still being set",
    async () => {
      const { directory, binary, commands } = scriptedPi(150);
      const session = new PiSession(PI_CAPABILITIES, { cwd: directory }, binary, {
        permissionExtensionPath: join(directory, "gate.js"),
      });
      await session.initialize();
      const turn = session.prompt("long job", { model: "fake/other" });
      await new Promise((resolve) => setTimeout(resolve, 20));
      await session.interrupt();
      expect(await turn).toEqual(expect.objectContaining({ stopReason: "interrupted" }));
      expect(commands().map((command) => command.type)).toEqual(
        expect.arrayContaining(["set_model", "abort"]),
      );
      expect(commands().some((command) => command.type === "prompt")).toBe(false);
      await session.close();
    },
  );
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

  it("stops asking about a tool the user allowed for this chat", async () => {
    const asked: string[] = [];
    const handler = gateHandler("ask", (title) => {
      asked.push(title);
      return asked.length === 1 ? ALLOW_FOR_CHAT : "Deny";
    });
    expect(await handler("bash", { command: "npm test" })).toBeUndefined();
    expect(await handler("bash", { command: "npm run build" })).toBeUndefined();
    expect(asked).toHaveLength(1);
    // Only that tool: another one still asks, and is denied here.
    expect(await handler("write", { path: "a.ts", content: "" })).toMatchObject({ block: true });
    expect(asked).toHaveLength(2);
  });

  it("changes mode at runtime, hiding the mutating tools only while read-only", async () => {
    const { pi, toolCall, sessionStart, commands } = loadGate("read-only");
    await sessionStart?.();
    expect(pi.active).toEqual(READ_ONLY_TOOLS);
    const changeMode = commands.get(MODE_COMMAND);
    const ask = async (toolName: string) => {
      let asked = false;
      const result = await toolCall({ toolName, input: {} }, {
        hasUI: true,
        ui: { select: async () => { asked = true; return "Allow"; } },
      });
      return { asked, blocked: result !== undefined };
    };
    expect(await ask("bash")).toEqual({ asked: false, blocked: true });

    await changeMode?.("ask");
    expect(pi.active).toEqual(["read", "bash", "edit", "write"]);
    expect(await ask("bash")).toEqual({ asked: true, blocked: false });

    await changeMode?.("full-auto");
    expect(await ask("bash")).toEqual({ asked: false, blocked: false });
    // Nonsense leaves the mode alone.
    await changeMode?.("sideways");
    expect(await ask("bash")).toEqual({ asked: false, blocked: false });

    await changeMode?.("read-only");
    expect(pi.active).toEqual(READ_ONLY_TOOLS);
    expect(await ask("edit")).toEqual({ asked: false, blocked: true });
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

describe("Pi MCP servers", () => {
  it("loads Pi's built-in MCP and tool-search extensions only when there are servers", () => {
    const gatePath = "/gate.js";
    const base = { permissionExtensionPath: gatePath, permissionMode: "ask" as const };
    expect(buildPiSpawnArgs({}, base)).not.toContain("builtin:mcp");
    expect(buildPiSpawnArgs({}, base)).not.toContain("builtin:tool-search");
    const args = buildPiSpawnArgs({ mcpServers: [{ name: "klein", url: "http://127.0.0.1:1/mcp/t" }] }, base);
    expect(args.slice(-6)).toEqual(["-e", gatePath, "-e", "builtin:mcp", "-e", "builtin:tool-search"]);
  });

  it("hands servers over in Pi's config shape with deferred exposure", () => {
    expect(
      piMcpServers([
        { name: "klein", url: "http://127.0.0.1:1/mcp/t", autoApprove: true, toolTimeoutSec: 1800 },
        { name: "files", command: "node", args: ["s.mjs"] },
        { name: "nothing" },
      ]),
    ).toEqual([
      { name: "klein", config: { url: "http://127.0.0.1:1/mcp/t", exposure: "deferred", timeout: 1800 }, autoApprove: true },
      { name: "files", config: { command: "node", args: ["s.mjs"], exposure: "deferred" } },
    ]);
  });

  it("strips tools, MCP, skills, templates, context files, and session persistence for textOnly sessions", () => {
    const args = buildPiSpawnArgs(
      {
        model: "haiku",
        systemPrompt: "Title this chat.",
        mcpServers: [{ name: "klein", url: "http://127.0.0.1:1/mcp/t" }],
        providerOptions: { ephemeral: true, textOnly: true },
      },
      { permissionExtensionPath: "/gate.js", permissionMode: "read-only" },
    );
    expect(args).toEqual([
      "--mode", "rpc",
      "--no-session",
      "--model", "haiku",
      "--thinking", "off",
      "--system-prompt", "Title this chat.",
      "--no-tools", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-context-files", "-ne",
    ]);
  });

  it("registers them with Pi and lets an auto-approved server's tools through without asking", async () => {
    const previous = process.env[MCP_SERVERS_ENV];
    process.env[MCP_SERVERS_ENV] = JSON.stringify([
      { name: "klein-tasks", config: { url: "http://x" }, autoApprove: true },
      { name: "other", config: { url: "http://y" } },
    ]);
    const registered: string[] = [];
    try {
      const { toolCall, commands } = loadGate("ask", undefined, (name) => registered.push(name));
      expect(registered).toEqual(["klein-tasks", "other"]);
      expect(commands.has(MCP_COMMAND)).toBe(true);
      let asked = 0;
      const context = { hasUI: true, ui: { select: async () => { asked += 1; return "Allow"; } } };
      expect(await toolCall({ toolName: "mcp__klein_tasks__start_task", input: {} }, context)).toBeUndefined();
      expect(asked).toBe(0);
      await toolCall({ toolName: "mcp__other__delete", input: {} }, context);
      expect(asked).toBe(1);
    } finally {
      if (previous === undefined) delete process.env[MCP_SERVERS_ENV];
      else process.env[MCP_SERVERS_ENV] = previous;
    }
  });

  it("says nothing was attached on a Pi without MCP support", () => {
    const previous = process.env[MCP_SERVERS_ENV];
    process.env[MCP_SERVERS_ENV] = JSON.stringify([{ name: "klein", config: { url: "http://x" } }]);
    try {
      const { commands } = loadGate("ask");
      expect(commands.has(MCP_COMMAND)).toBe(false);
    } finally {
      if (previous === undefined) delete process.env[MCP_SERVERS_ENV];
      else process.env[MCP_SERVERS_ENV] = previous;
    }
  });
});

interface GateOutcome {
  asked: boolean;
  blocked?: true;
  reason?: string;
  title?: string;
}

/** Load the gate into a stand-in for Pi, the way Pi does: hooks, commands and the active tool set. */
function loadGate(
  mode: string,
  defaultTools = ["read", "bash", "edit", "write"],
  registerMcpServer?: (name: string, config: Record<string, unknown>) => void,
) {
  const previous = process.env["KLEIN_KIT_PI_PERMISSION_MODE"];
  process.env["KLEIN_KIT_PI_PERMISSION_MODE"] = mode;
  let toolCall: PiToolCallHandler | undefined;
  let sessionStart: (() => Promise<void>) | undefined;
  const commands = new Map<string, (args: string) => Promise<void>>();
  const pi = {
    active: [...defaultTools],
    on(event: string, handler: unknown) {
      if (event === "tool_call") toolCall = handler as PiToolCallHandler;
      if (event === "session_start") sessionStart = handler as () => Promise<void>;
    },
    registerCommand(name: string, options: { handler: (args: string) => Promise<void> }) {
      commands.set(name, options.handler);
    },
    getActiveTools() {
      return [...pi.active];
    },
    setActiveTools(names: string[]) {
      pi.active = [...names];
    },
    ...(registerMcpServer !== undefined ? { registerMcpServer } : {}),
  };
  try {
    permissionGate(pi as PiExtensionApi);
  } finally {
    if (previous === undefined) delete process.env["KLEIN_KIT_PI_PERMISSION_MODE"];
    else process.env["KLEIN_KIT_PI_PERMISSION_MODE"] = previous;
  }
  if (!toolCall) throw new Error("the gate registered no tool_call handler");
  return { pi, toolCall, sessionStart, commands };
}

/** One gate instance (one Pi process), answering each dialog with `answer`. */
function gateHandler(mode: string, answer: (title: string) => string | undefined) {
  const { toolCall } = loadGate(mode);
  return (toolName: string, input: unknown) =>
    toolCall({ toolName, input }, { hasUI: true, ui: { select: async (title) => answer(title) } });
}

/** Drives the extension the way Pi does: register the hook, then fire one tool call. */
async function gate(
  mode: string,
  toolName: string,
  input: unknown,
  options: { hasUI?: boolean; choice?: string | undefined } = {},
): Promise<GateOutcome> {
  const { toolCall: handler, commands } = loadGate(mode);
  // The adapter refuses to start a gated session unless it finds these commands.
  expect([...commands.keys()]).toEqual(expect.arrayContaining([GATE_COMMAND, MODE_COMMAND]));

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
