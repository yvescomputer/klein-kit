import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { inputParts, opencodeMcpConfig, parseOpencodeModels } from "./opencode.js";
import {
  arbitrateOpencodePermission,
  createOpencodeTranslatorState,
  OPENCODE_ALWAYS_ASK_PERMISSION,
  opencodePermissionResponseRequest,
  opencodeQuestionResponseRequest,
  opencodeSessionBusy,
  parseOpencodeModel,
  parseOpencodeServerUrl,
  splitSseFrames,
  translateOpencodeEvent,
  translateOpencodePermissions,
  translateOpencodeQuestions,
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
    // Only the user answers a question, in every mode.
    expect(arbitrateOpencodePermission("full-auto", "question")).toBeUndefined();
    expect(arbitrateOpencodePermission("read-only", "question")).toBeUndefined();
  });

  it("sends every attached file as text/plain so OpenCode reads it, and images as images", () => {
    // Resolved the way the session does, so the drive letter on Windows matches.
    const url = (path: string) => pathToFileURL(resolve("/repo", path)).href;
    expect(inputParts([
      { type: "text", text: "summarize" },
      { type: "file", path: "src/main.ts" },
      { type: "file", path: "notes.md" },
      { type: "image", path: "/abs/shot.png" },
      { type: "image", path: "/abs/logo.svg" },
    ], "/repo")).toEqual([
      { type: "text", text: "summarize" },
      { type: "file", mime: "text/plain", filename: "main.ts", url: url("src/main.ts") },
      { type: "file", mime: "text/plain", filename: "notes.md", url: url("notes.md") },
      { type: "file", mime: "image/png", filename: "shot.png", url: url("/abs/shot.png") },
      { type: "file", mime: "text/plain", filename: "logo.svg", url: url("/abs/logo.svg") },
    ]);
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

  it("reports a failed tool's error as its output", () => {
    const state = createOpencodeTranslatorState(rootSessionId);
    const part = (status: Record<string, unknown>) =>
      event("message.part.updated", {
        part: { id: "prt_bash", type: "tool", callID: "bash_1", tool: "bash", state: status },
      });
    translateOpencodeEvent(
      part({ status: "running", input: { command: "make" }, metadata: { output: "cc main.c" }, time: { start: 1 } }),
      state,
    );
    const failed = part({ status: "error", input: { command: "make" }, error: "exit status 2", time: { start: 1, end: 2 } });
    expect(translateOpencodeEvent(failed, state).events.filter((event) => event.type === "tool.output")).toEqual([
      { type: "tool.output", toolId: "bash_1", chunk: "\nexit status 2", raw: failed },
    ]);

    const lone = event("message.part.updated", {
      part: { id: "prt_read", type: "tool", callID: "read_1", tool: "read", state: { status: "error", input: {}, error: "no such file" } },
    });
    expect(translateOpencodeEvent(lone, state).events.filter((event) => event.type === "tool.output")).toEqual([
      { type: "tool.output", toolId: "read_1", chunk: "no such file", raw: lone },
    ]);
  });

  it("emits only new bytes when rolling tool output drops earlier lines and frees completed output", () => {
    const state = createOpencodeTranslatorState(rootSessionId);
    const update = (toolState: Record<string, unknown>) =>
      translateOpencodeEvent(
        event("message.part.updated", {
          part: { id: "prt_tail", type: "tool", callID: "tail_1", tool: "bash", state: toolState },
        }),
        state,
      ).events;

    const TAIL = 4_096;
    let buf = "";
    let emitted = "";
    let expected = "";
    for (let i = 0; i < 60; i++) {
      const line = `step-${String(i).padStart(4, "0")} ${"z".repeat(180)}\n`;
      expected += line;
      buf += line;
      if (buf.length > TAIL) buf = buf.slice(buf.length - TAIL);
      for (const ev of update({ status: "running", input: { command: "test" }, metadata: { output: buf } })) {
        if (ev.type === "tool.output") emitted += ev.chunk;
      }
    }
    const trailing = "all passed\n";
    const finalBuf = (buf + trailing).slice(-TAIL);
    expected += trailing;
    for (const ev of update({ status: "completed", input: { command: "test" }, output: finalBuf })) {
      if (ev.type === "tool.output") emitted += ev.chunk;
    }
    expect(emitted).toBe(expected);
    expect(state.toolOutputs.has("tail_1")).toBe(false);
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

  it("reports which requests OpenCode stopped waiting on, and how they were settled", () => {
    const state = createOpencodeTranslatorState(rootSessionId);
    const settled = (type: string, properties: Record<string, unknown>) =>
      translateOpencodeEvent(event(type, { sessionID: rootSessionId, ...properties }), state);
    expect(settled("permission.replied", { requestID: "per_1", reply: "always" })).toMatchObject({
      events: [{ type: "unknown", nativeType: "permission.replied" }],
      settled: { requestId: "per_1", behavior: "allow", scope: "session" },
    });
    // "always" lasts the whole chat, so the card must not say "Allowed once".
    expect(settled("permission.replied", { requestID: "per_3", reply: "once" }).settled)
      .toEqual({ requestId: "per_3", behavior: "allow", scope: "once" });
    expect(settled("permission.replied", { requestID: "per_2", reply: "reject" }).settled)
      .toEqual({ requestId: "per_2", behavior: "deny" });
    expect(settled("question.replied", { requestID: "que_1", answers: [["Yes"], ["a", "b"]] }).settled)
      .toEqual({ requestId: "que_1", behavior: "allow", answers: { "0": ["Yes"], "1": ["a", "b"] } });
    expect(settled("question.v2.rejected", { requestID: "que_2" }).settled)
      .toEqual({ requestId: "que_2", behavior: "deny" });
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
    // The turn's failure is the error's one report: no session.error beside it.
    expect(translateOpencodeEvent(failed, state)).toEqual({
      events: [],
      turn: { kind: "fail", message: "no key", raw: failed },
    });

    translateOpencodeEvent(event("message.updated", {
      info: { id: "msg_next", sessionID: rootSessionId, role: "user" },
    }), state);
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

  /** What opencode 1.18.x publishes on Stop: the error first, then idle, then the message. */
  function stopFrames(error: Record<string, unknown>) {
    return [
      event("session.error", { sessionID: rootSessionId, error }),
      event("session.status", { sessionID: rootSessionId, status: { type: "idle" } }),
      event("session.idle", { sessionID: rootSessionId }),
      event("message.updated", {
        info: { id: "msg_a", sessionID: rootSessionId, role: "assistant", error },
      }),
    ];
  }

  it("ends a stopped turn once, as interrupted, from the first of its reports", () => {
    const state = createOpencodeTranslatorState(rootSessionId);
    const translations = stopFrames({ name: "MessageAbortedError", data: { message: "Aborted" } })
      .map((frame) => translateOpencodeEvent(frame, state));
    expect(translations.flatMap((translation) => translation.turn ? [translation.turn] : []))
      .toEqual([expect.objectContaining({ kind: "complete", stopReason: "interrupted" })]);
    expect(translations.flatMap((translation) => translation.events)
      .filter((event) => event.type === "session.error" || event.type === "notice")).toEqual([]);
  });

  it("fails a turn once when OpenCode reports one error twice", () => {
    const state = createOpencodeTranslatorState(rootSessionId);
    const error = { name: "APIError", data: { message: "overloaded", isRetryable: false } };
    const translations = stopFrames(error).map((frame) => translateOpencodeEvent(frame, state));
    expect(translations.flatMap((translation) => translation.turn ? [translation.turn] : []))
      .toEqual([expect.objectContaining({ kind: "fail", message: "overloaded" })]);
    expect(translations.flatMap((translation) => translation.events)
      .filter((event) => event.type === "session.error")).toEqual([]);
  });

  it("lets the next prompt end its own turn after a stopped one", () => {
    const state = createOpencodeTranslatorState(rootSessionId);
    for (const frame of stopFrames({ name: "MessageAbortedError", data: { message: "Aborted" } })) {
      translateOpencodeEvent(frame, state);
    }
    // The queued prompt starts: its user message, then the run goes busy.
    translateOpencodeEvent(event("message.updated", {
      info: { id: "msg_q", sessionID: rootSessionId, role: "user" },
    }), state);
    translateOpencodeEvent(event("session.status", {
      sessionID: rootSessionId,
      status: { type: "busy" },
    }), state);
    expect(translateOpencodeEvent(event("session.idle", { sessionID: rootSessionId }), state).turn)
      .toEqual(expect.objectContaining({ kind: "complete" }));
  });

  it("ignores the stopped reply's late error once the next prompt has begun", () => {
    const state = createOpencodeTranslatorState(rootSessionId);
    const user = (id: string) => event("message.updated", { info: { id, sessionID: rootSessionId, role: "user" } });
    translateOpencodeEvent(user("msg_u1"), state);
    translateOpencodeEvent(event("session.error", {
      sessionID: rootSessionId,
      error: { name: "MessageAbortedError", data: { message: "Aborted" } },
    }), state);
    translateOpencodeEvent(user("msg_u2"), state);
    const late = event("message.updated", {
      info: {
        id: "msg_a1",
        sessionID: rootSessionId,
        role: "assistant",
        parentID: "msg_u1",
        error: { name: "MessageAbortedError", data: { message: "Aborted" } },
      },
    });
    expect(translateOpencodeEvent(late, state).turn).toBeUndefined();
  });

  it("still shows an error that arrives after the turn already ended", () => {
    const state = createOpencodeTranslatorState(rootSessionId);
    translateOpencodeEvent(event("session.idle", { sessionID: rootSessionId }), state);
    const late = event("session.error", {
      sessionID: rootSessionId,
      error: { name: "UnknownError", data: { message: "snapshot failed" } },
    });
    expect(translateOpencodeEvent(late, state)).toEqual({
      events: [{ type: "session.error", error: { message: "snapshot failed" }, raw: late }],
    });
  });

  it("fails the next prompt when its run errors before it begins", () => {
    const state = createOpencodeTranslatorState(rootSessionId);
    translateOpencodeEvent(event("session.idle", { sessionID: rootSessionId }), state);
    // The session posts the next prompt; OpenCode fails it before storing it.
    state.awaitingRun = true;
    const failed = event("session.error", {
      sessionID: rootSessionId,
      error: { name: "UnknownError", data: { message: "Model not found: nope/nope" } },
    });
    expect(translateOpencodeEvent(failed, state)).toEqual({
      events: [],
      turn: { kind: "fail", message: "Model not found: nope/nope", raw: failed },
    });
    // Its idle is a trailer, not another turn's end.
    expect(translateOpencodeEvent(event("session.idle", { sessionID: rootSessionId }), state).turn)
      .toBeUndefined();
  });

  it("does not take the last run's trailers for the next prompt's failure", () => {
    const state = createOpencodeTranslatorState(rootSessionId);
    const [stopError] = stopFrames({ name: "MessageAbortedError", data: { message: "Aborted" } });
    translateOpencodeEvent(stopError!, state);
    state.awaitingRun = true;
    for (const frame of stopFrames({ name: "MessageAbortedError", data: { message: "Aborted" } })) {
      expect(translateOpencodeEvent(frame, state).turn).toBeUndefined();
    }
  });

  it("shows OpenCode's retries as one updating warning", () => {
    const state = createOpencodeTranslatorState(rootSessionId);
    const retry = event("session.status", {
      sessionID: rootSessionId,
      status: { type: "retry", attempt: 2, message: "Provider is overloaded", next: Date.now() + 4_600 },
    });
    expect(translateOpencodeEvent(retry, state).events).toEqual([{
      type: "notice",
      level: "warning",
      message: "Provider is overloaded; retrying in 5s (attempt 2)",
      key: "opencode-retry",
      raw: retry,
    }]);
    const child = event("session.status", {
      sessionID: "ses_child",
      status: { type: "retry", attempt: 1, message: "x", next: 0 },
    });
    expect(translateOpencodeEvent(child, state).events).toEqual([
      { type: "unknown", nativeType: "session.status", raw: child },
    ]);
  });

  it("asks OpenCode's questions as a question card and answers in order", () => {
    const state = createOpencodeTranslatorState(rootSessionId);
    const asked = event("question.asked", {
      id: "que_1",
      sessionID: rootSessionId,
      questions: [
        {
          question: "Which database?",
          header: "Database",
          options: [{ label: "Postgres", description: "Relational" }, { label: "SQLite", description: "File" }],
        },
        { question: "Which features?", header: "Features", options: [{ label: "Auth", description: "" }], multiple: true, custom: false },
      ],
      tool: { messageID: "msg_a", callID: "call_1" },
    });
    const events = translateOpencodeEvent(asked, state).events;
    expect(events).toEqual([{
      type: "permission.requested",
      request: {
        id: "que_1",
        kind: "question",
        title: "OpenCode has some questions",
        questions: [
          {
            id: "0",
            header: "Database",
            question: "Which database?",
            options: [{ label: "Postgres", description: "Relational" }, { label: "SQLite", description: "File" }],
            allowOther: true,
          },
          { id: "1", header: "Features", question: "Which features?", options: [{ label: "Auth" }], multiSelect: true },
        ],
        requiresUserInteraction: true,
        raw: asked.properties,
      },
      raw: asked,
    }]);
    // A reconnect lists it again; it is already with the user.
    expect(translateOpencodeQuestions([asked.properties], state).events).toEqual([]);

    const request = events[0]?.type === "permission.requested" ? events[0].request : undefined;
    expect(request && opencodeQuestionResponseRequest(request, {
      behavior: "allow",
      answers: { "1": ["Auth"], "0": ["SQLite"] },
    })).toEqual({ path: "/question/que_1/reply", body: { answers: [["SQLite"], ["Auth"]] } });
    expect(request && opencodeQuestionResponseRequest(request, { behavior: "deny" }))
      .toEqual({ path: "/question/que_1/reject" });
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

  it("fills a subagent's card with its own activity, never the root turn's", () => {
    const state = createOpencodeTranslatorState(rootSessionId);
    translateOpencodeEvent(event("session.created", {
      info: { id: "ses_child", parentID: rootSessionId, title: "probe (@general subagent)" },
    }), state);
    // The subagent's prompt is a user message: not a reply.
    translateOpencodeEvent(event("message.updated", {
      info: { id: "msg_child_prompt", sessionID: "ses_child", role: "user" },
    }), state);
    const prompt = event("message.part.updated", {
      part: { id: "prt_prompt", sessionID: "ses_child", messageID: "msg_child_prompt", type: "text", text: "probe" },
    });
    expect(translateOpencodeEvent(prompt, state).events).toEqual([
      { type: "unknown", nativeType: "user.part.text", raw: prompt },
    ]);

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
      { type: "message.completed", text: "SUBOK", raw: childText, subagentId: "ses_child" },
    ]);
    const childTool = event("message.part.updated", {
      part: {
        id: "prt_tool",
        sessionID: "ses_child",
        messageID: "msg_child",
        type: "tool",
        callID: "call_child",
        tool: "read",
        state: { status: "running", input: { filePath: "/repo/a.ts" } },
      },
    });
    expect(translateOpencodeEvent(childTool, state).events).toEqual([
      expect.objectContaining({ type: "tool.started", subagentId: "ses_child" }),
    ]);

    // Its summary is its last reply.
    expect(translateOpencodeEvent(event("session.idle", { sessionID: "ses_child" }), state).events)
      .toEqual([expect.objectContaining({ type: "subagent.completed", summary: "SUBOK" })]);

    // A session nobody announced (a subagent's own subagent) stays out.
    const stranger = event("message.part.updated", {
      part: { id: "prt_x", sessionID: "ses_grandchild", messageID: "msg_x", type: "text", text: "hi" },
    });
    expect(translateOpencodeEvent(stranger, state).events).toEqual([
      { type: "unknown", nativeType: "child.message.part.updated", raw: stranger },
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

/**
 * Real SSE frames recorded from `opencode serve` 1.18.31 for "Create a file
 * ok.txt containing the word ok" in ask mode (plugin/catalog noise removed).
 */
describe("OpenCode recorded 1.18.31 stream", () => {
  const frames = readFileSync(
    new URL("../../test/fixtures/opencode-1.18.31-write-file.jsonl", import.meta.url),
    "utf8",
  ).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
  const root = (frames[0]?.["properties"] as Record<string, unknown>)["sessionID"] as string;

  function replay() {
    const state = createOpencodeTranslatorState(root);
    return frames.map((frame) => translateOpencodeEvent(frame, state));
  }

  it("does not mistake the user's echoed prompt for the assistant's reply", () => {
    const completed = replay().flatMap((translation) => translation.events)
      .filter((event) => event.type === "message.completed");
    expect(completed.map((event) => event.type === "message.completed" && event.text))
      .toEqual(["Created `ok.txt`."]);
  });

  it("reports the written file exactly once, with its absolute path", () => {
    const changes = replay().flatMap((translation) => translation.events)
      .flatMap((event) => event.type === "file.changed" ? event.changes : []);
    expect(changes).toHaveLength(1);
    expect(changes[0]?.path).toMatch(/^\/tmp\/klein-e2e-opencode-[^/]+\/ok\.txt$/);
  });

  it("emits usage only when the running total changes", () => {
    const usage = replay().flatMap((translation) => translation.events)
      .filter((event) => event.type === "usage.updated")
      .map((event) => event.type === "usage.updated" && event.usage);
    expect(usage).toEqual([
      { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, costUSD: 0 },
      { inputTokens: 8878, outputTokens: 53, cachedInputTokens: 1939, reasoningTokens: 0, costUSD: 0 },
      { inputTokens: 8900, outputTokens: 59, cachedInputTokens: 12807, reasoningTokens: 0, costUSD: 0 },
    ]);
  });

  it("carries the absolute path and diff on the edit permission request", () => {
    const request = replay().flatMap((translation) => translation.events)
      .find((event) => event.type === "permission.requested");
    expect(request?.type === "permission.requested" && request.request).toMatchObject({
      kind: "file_edit",
      changes: [{ path: expect.stringMatching(/^\/tmp\/.*\/ok\.txt$/), kind: "modify", diff: expect.stringContaining("+ok") }],
    });
  });

  it("completes the root turn on the root session's idle frame", () => {
    const turns = replay().flatMap((translation) => translation.turn ? [translation.turn] : []);
    expect(turns).toEqual([expect.objectContaining({ kind: "complete" })]);
  });

  it("names the request settled by OpenCode's echo of the reply", () => {
    const settled = replay().flatMap((translation) => translation.settled ? [translation.settled] : []);
    expect(settled).toEqual([{ requestId: "per_0f423667c001Z6SM5hBufaHIe9", behavior: "allow", scope: "once" }]);
  });
});

describe("OpenCode MCP config", () => {
  it("maps URL servers to remote and commands to local", () => {
    expect(
      opencodeMcpConfig([
        { name: "klein", url: "http://127.0.0.1:4000/mcp/t", autoApprove: true },
        { name: "files", command: "node", args: ["server.mjs"], env: { TOKEN: "x" } },
        { name: "broken" },
      ]),
    ).toEqual({
      klein: { type: "remote", url: "http://127.0.0.1:4000/mcp/t", enabled: true },
      files: { type: "local", command: ["node", "server.mjs"], environment: { TOKEN: "x" }, enabled: true },
    });
  });
});
