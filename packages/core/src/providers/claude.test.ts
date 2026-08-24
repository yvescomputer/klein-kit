import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentEvent } from "../types/events.js";
import type { SessionOptions } from "../types/session.js";
import { buildClaudeArgs, buildClaudeEnv, CLAUDE_CAPABILITIES } from "./claude.js";
import {
  ClaudeSession,
  parseClaudeModels,
  type ClaudeProcess,
  type ClaudeRawSession,
} from "./claude/protocol.js";

class FakeClaudeProcess extends EventEmitter implements ClaudeProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killed = false;

  kill(signal: NodeJS.Signals | number = "SIGTERM"): boolean {
    this.killed = true;
    queueMicrotask(() => this.emit("exit", null, typeof signal === "string" ? signal : null));
    return true;
  }

  /** Deliver one native stream-json message. */
  send(message: unknown): void {
    this.stdout.write(`${JSON.stringify(message)}\n`);
  }
}

interface Harness {
  child: FakeClaudeProcess;
  session: ClaudeSession;
  /** Everything the adapter has written to the CLI's stdin, parsed. */
  written(): unknown[];
  events: AgentEvent[];
}

/** Spawn a session against a fake CLI and answer the initialize handshake. */
async function startSession(
  options: SessionOptions = {},
  initialize: "success" | "error" = "success",
): Promise<Harness> {
  const child = new FakeClaudeProcess();
  const chunks: string[] = [];
  child.stdin.setEncoding("utf8");
  child.stdin.on("data", (chunk: string) => chunks.push(chunk));
  const session = new ClaudeSession(CLAUDE_CAPABILITIES, options, child);
  const events: AgentEvent[] = [];
  void (async () => {
    for await (const event of session) events.push(event);
  })();

  await nextTick();
  const handshake = parseWrites(chunks)[0] as { request_id?: string; request?: unknown };
  expect(handshake.request).toEqual({ subtype: "initialize" });
  expect(handshake.request_id).toBeTypeOf("string");
  child.send({
    type: "control_response",
    response: initialize === "success"
      ? { subtype: "success", request_id: handshake.request_id, response: { commands: [], models: [] } }
      : { subtype: "error", request_id: handshake.request_id, error: "unknown control request" },
  });
  await nextTick();

  return { child, session, written: () => parseWrites(chunks), events };
}

const originalEnv = { ...process.env };

afterEach(() => {
  for (const name of Object.keys(process.env)) {
    if (!(name in originalEnv)) delete process.env[name];
  }
  Object.assign(process.env, originalEnv);
});

describe("Claude CLI setup", () => {
  it("normalizes the account model catalogue from initialize", () => {
    expect(parseClaudeModels({ models: [{
      value: "fable",
      resolvedModel: "claude-fable-5-20260801",
      displayName: "Fable",
      description: "Frontier coding model",
      supportedEffortLevels: ["high", "max"],
    }] })).toEqual([{
      id: "fable",
      resolvedId: "claude-fable-5-20260801",
      displayName: "Fable",
      description: "Frontier coding model",
      reasoningEfforts: ["high", "max"],
    }]);
    expect(() => parseClaudeModels({ commands: [] })).toThrow(/model list/);
  });

  it("builds streaming, resume, MCP, effort, and permission arguments", () => {
    const args = buildClaudeArgs({
      model: "opus",
      reasoningEffort: "high",
      systemPrompt: "Be precise",
      permissionMode: "full-auto",
      resume: "session-123",
      mcpServers: [
        { name: "local", command: "node", args: ["server.mjs"], env: { A: "1" } },
        { name: "remote", url: "https://mcp.example.test" },
      ],
    });

    expect(args).toEqual(expect.arrayContaining([
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--print",
      "--verbose",
      "--include-partial-messages",
      "--permission-prompt-tool", "stdio",
      "--model", "opus",
      "--effort", "high",
      "--append-system-prompt", "Be precise",
      "--permission-mode", "bypassPermissions",
      "--allow-dangerously-skip-permissions",
    ]));
    expect(flagValue(args, "--resume")).toBe("session-123");
    expect(JSON.parse(flagValue(args, "--mcp-config") ?? "{}")).toEqual({
      mcpServers: {
        local: { type: "stdio", command: "node", args: ["server.mjs"], env: { A: "1" } },
        remote: { type: "http", url: "https://mcp.example.test" },
      },
    });
  });

  it("maps permission modes and omits resume when there is nothing to resume", () => {
    expect(flagValue(buildClaudeArgs({ permissionMode: "read-only" }), "--permission-mode")).toBe("plan");
    expect(flagValue(buildClaudeArgs({ permissionMode: "ask" }), "--permission-mode")).toBe("default");
    expect(flagValue(buildClaudeArgs({}), "--permission-mode")).toBe("acceptEdits");
    // A handler implies "ask" even when no mode was named.
    const withHandler = buildClaudeArgs({ onPermissionRequest: () => ({ behavior: "allow" }) });
    expect(flagValue(withHandler, "--permission-mode")).toBe("default");
    // Reachability flag is always present so setPermissionMode("full-auto")
    // works mid-session; the launch mode still governs enforcement.
    expect(withHandler).toContain("--allow-dangerously-skip-permissions");
    expect(buildClaudeArgs({})).not.toContain("--resume");
  });

  it("inherits auth by default and strips every credential override on request", () => {
    process.env["ANTHROPIC_API_KEY"] = "parent-api";
    process.env["ANTHROPIC_AUTH_TOKEN"] = "parent-auth";
    process.env["CLAUDE_CODE_OAUTH_TOKEN"] = "parent-oauth";
    process.env["CLAUDE_CODE_USE_BEDROCK"] = "1";
    process.env["ANTHROPIC_BASE_URL"] = "https://proxy.example.test";

    const inherited = buildClaudeEnv({ env: { ANTHROPIC_API_KEY: "option-api", EXTRA: "yes" } });
    expect(inherited["ANTHROPIC_API_KEY"]).toBe("option-api");
    expect(inherited["ANTHROPIC_AUTH_TOKEN"]).toBe("parent-auth");
    expect(inherited["CLAUDE_CODE_USE_BEDROCK"]).toBe("1");
    expect(inherited["EXTRA"]).toBe("yes");
    expect(inherited["PATH"]).toBe(process.env["PATH"]);

    const subscription = buildClaudeEnv({
      env: { ANTHROPIC_API_KEY: "option-api", EXTRA: "yes" },
      providerOptions: { subscriptionAuth: true },
    });
    for (const name of [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CLAUDE_CODE_USE_BEDROCK",
      "ANTHROPIC_BASE_URL",
    ]) {
      expect(subscription[name]).toBeUndefined();
    }
    expect(subscription["EXTRA"]).toBe("yes");
    expect(subscription["PATH"]).toBe(process.env["PATH"]);
  });
});

describe("Claude stream-json translation", () => {
  it("exposes initialization models and reports an unavailable handshake", async () => {
    const available = await startSession();
    await expect(available.session.listModels()).resolves.toEqual([]);
    await available.session.close();

    const unavailable = await startSession({}, "error");
    await expect(unavailable.session.listModels()).rejects.toThrow(/discovery is unavailable/);
    await unavailable.session.close();
  });

  it("translates a full turn, responds to permissions, and assembles the result", async () => {
    const { child, session, written, events } = await startSession({
      permissionMode: "ask",
      onPermissionRequest: () => ({
        behavior: "allow",
        updatedInput: { command: "echo safe" },
      }),
    });

    const turn = session.prompt("make the change");

    child.send({
      type: "system",
      subtype: "init",
      session_id: "claude-session-1",
      model: "claude-sonnet-5",
      permissionMode: "default",
      capabilities: ["interrupt_receipt_v1"],
    });
    child.send({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "inspect" } },
    });
    child.send({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "Done" } },
    });
    child.send({
      type: "assistant",
      parent_tool_use_id: null,
      message: {
        content: [
          { type: "thinking", thinking: "inspected", signature: "sig" },
          { type: "text", text: "Done" },
          {
            type: "tool_use",
            id: "edit-1",
            name: "Edit",
            input: { file_path: "src/a.ts", old_string: "a", new_string: "b" },
          },
        ],
      },
    });
    child.send({
      type: "user",
      parent_tool_use_id: null,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "edit-1", content: "ok" }] },
      tool_use_result: { success: true },
    });
    child.send({
      type: "control_request",
      request_id: "permission-1",
      request: {
        subtype: "can_use_tool",
        tool_name: "Bash",
        input: { command: "echo unsafe" },
        title: "Run a command",
        tool_use_id: "bash-1",
      },
    });
    child.send({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "Done",
      total_cost_usd: 0.012,
      usage: { input_tokens: 120, output_tokens: 30, cache_read_input_tokens: 40 },
      modelUsage: { "claude-sonnet-5": { costUSD: 0.012, contextWindow: 200_000 } },
    });

    const result = await turn;
    await nextTick();

    expect(session.nativeSessionId).toBe("claude-session-1");
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "message.delta", text: "Done" }),
      expect.objectContaining({ type: "reasoning.delta", text: "inspect" }),
      expect.objectContaining({ type: "reasoning.completed", text: "inspected" }),
      expect.objectContaining({ type: "message.completed", text: "Done" }),
      expect.objectContaining({
        type: "tool.started",
        tool: expect.objectContaining({ id: "edit-1", name: "Edit", kind: "file_edit" }),
      }),
      expect.objectContaining({ type: "tool.completed", toolId: "edit-1", outcome: "success" }),
      expect.objectContaining({
        type: "file.changed",
        changes: [expect.objectContaining({ path: "src/a.ts", kind: "modify" })],
      }),
      expect.objectContaining({
        type: "permission.requested",
        request: expect.objectContaining({
          id: "permission-1",
          kind: "shell",
          title: "Run a command",
          command: "echo unsafe",
        }),
      }),
      expect.objectContaining({ type: "permission.resolved", requestId: "permission-1", behavior: "allow" }),
    ]));
    // `result.result` repeats the final assistant text; it must not double-render.
    expect(events.filter((event) => event.type === "message.completed")).toHaveLength(1);

    expect(result).toEqual(expect.objectContaining({
      text: "Done",
      stopReason: "completed",
      filesChanged: [expect.objectContaining({ path: "src/a.ts" })],
      usage: {
        inputTokens: 120,
        outputTokens: 30,
        cachedInputTokens: 40,
        costUSD: 0.012,
        contextWindow: 200_000,
      },
      raw: expect.objectContaining({ type: "result", subtype: "success" }),
    }));

    const writes = written();
    expect(writes[1]).toEqual(expect.objectContaining({
      type: "user",
      parent_tool_use_id: null,
      message: { role: "user", content: [{ type: "text", text: "make the change" }] },
    }));
    expect(writes).toContainEqual({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "permission-1",
        response: {
          behavior: "allow",
          updatedInput: { command: "echo safe" },
          decisionClassification: "user_temporary",
          toolUseID: "bash-1",
        },
      },
    });

    await session.close();
    expect(child.killed).toBe(true);
  });

  it("fails the turn on an error result and reports the native subtype", async () => {
    const { child, session, events } = await startSession();

    const turn = session.prompt("break something");
    child.send({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: ["tool loop exhausted", "giving up"],
      total_cost_usd: 0.004,
      usage: { input_tokens: 10, output_tokens: 2 },
    });

    await expect(turn).rejects.toThrow("tool loop exhausted; giving up");
    await nextTick();

    expect(events).toContainEqual(expect.objectContaining({
      type: "turn.failed",
      error: { message: "tool loop exhausted; giving up", code: "error_during_execution" },
    }));
    // Usage still lands even though the turn failed.
    expect(session.usage).toEqual({ inputTokens: 10, outputTokens: 2, costUSD: 0.004 });
    expect(events.some((event) => event.type === "turn.completed")).toBe(false);
    await session.close();
  });

  it("prefers terminal_reason over subtype when classifying how a turn stopped", async () => {
    const { child, session } = await startSession();

    const interrupted = session.prompt("start");
    child.send({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      terminal_reason: "aborted_streaming",
      result: "partial",
    });
    expect(await interrupted).toEqual(expect.objectContaining({
      stopReason: "interrupted",
      text: "partial",
    }));

    const limited = session.prompt("again");
    child.send({ type: "result", subtype: "error_max_turns", is_error: true, terminal_reason: "max_turns" });
    expect(await limited).toEqual(expect.objectContaining({ stopReason: "limit" }));

    await session.close();
  });

  it("correlates subagent lifecycle across tool ids and task ids", async () => {
    const { child, session, events } = await startSession();

    const turn = session.prompt("delegate");
    child.send({
      type: "assistant",
      parent_tool_use_id: null,
      message: {
        content: [{
          type: "tool_use",
          id: "agent-1",
          name: "Agent",
          input: { subagent_type: "Explore", description: "inspect repository", prompt: "look around" },
        }],
      },
    });
    // task_started is the only message carrying both identifiers.
    child.send({
      type: "system",
      subtype: "task_started",
      task_id: "task-abc",
      tool_use_id: "agent-1",
      subagent_type: "Explore",
      description: "inspect repository",
    });
    // Tools the subagent runs arrive as assistant messages parented to the Agent call.
    child.send({
      type: "assistant",
      parent_tool_use_id: "agent-1",
      subagent_type: "Explore",
      message: {
        content: [{ type: "tool_use", id: "grep-1", name: "Grep", input: { pattern: "TODO" } }],
      },
    });
    // task_notification carries only the task id, so it must resolve through the bridge.
    child.send({
      type: "system",
      subtype: "task_notification",
      task_id: "task-abc",
      status: "completed",
      summary: "found it",
    });
    child.send({ type: "result", subtype: "success", is_error: false, result: "delegated" });
    await turn;
    await nextTick();

    const started = events.filter((event) => event.type === "subagent.started");
    expect(started).toEqual([
      expect.objectContaining({
        subagent: { id: "agent-1", native: true, name: "Explore", task: "inspect repository" },
      }),
      // task_started re-announces the same subagent rather than inventing a second one.
      expect.objectContaining({ subagent: expect.objectContaining({ id: "agent-1" }) }),
    ]);
    expect(events.filter((event) => event.type === "subagent.completed")).toEqual([
      expect.objectContaining({
        subagent: expect.objectContaining({ id: "agent-1", name: "Explore" }),
        outcome: "success",
        summary: "found it",
      }),
    ]);
    // The subagent's own tool call is scoped to it, not the parent's turn.
    expect(events).toContainEqual(expect.objectContaining({
      type: "tool.started",
      subagentId: "agent-1",
      tool: expect.objectContaining({ id: "grep-1", name: "Grep", kind: "search" }),
    }));

    await session.close();
  });

  it("scopes a subagent's messages and results and reports its final text", async () => {
    const { child, session, events } = await startSession();

    const turn = session.prompt("delegate");
    child.send({
      type: "assistant",
      parent_tool_use_id: null,
      message: {
        content: [{
          type: "tool_use",
          id: "agent-2",
          name: "Agent",
          input: { subagent_type: "Explore", description: "map the repo" },
        }],
      },
    });
    child.send({
      type: "assistant",
      parent_tool_use_id: "agent-2",
      message: { content: [{ type: "text", text: "inner progress note" }] },
    });
    child.send({
      type: "user",
      parent_tool_use_id: "agent-2",
      message: {
        content: [{ type: "tool_result", tool_use_id: "inner-tool-1", content: "ok" }],
      },
    });
    // The Agent tool's own result closes the subagent and carries its report.
    child.send({
      type: "user",
      parent_tool_use_id: null,
      message: {
        content: [{
          type: "tool_result",
          tool_use_id: "agent-2",
          content: [{ type: "text", text: "Repo mapped: 3 packages." }],
        }],
      },
    });
    child.send({ type: "result", subtype: "success", is_error: false, result: "done" });
    await turn;
    await nextTick();

    expect(events).toContainEqual(expect.objectContaining({
      type: "message.completed",
      subagentId: "agent-2",
      text: "inner progress note",
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: "tool.completed",
      subagentId: "agent-2",
      toolId: "inner-tool-1",
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: "subagent.completed",
      subagent: expect.objectContaining({ id: "agent-2" }),
      outcome: "success",
      summary: "Repo mapped: 3 packages.",
    }));

    await session.close();
  });

  it("keeps the result text as the turn's answer when subagent text lands last", async () => {
    const { child, session, events } = await startSession();

    const turn = session.prompt("delegate");
    child.send({
      type: "assistant",
      parent_tool_use_id: null,
      message: { content: [{ type: "text", text: "Delegating." }] },
    });
    child.send({
      type: "assistant",
      parent_tool_use_id: "agent-1",
      subagent_type: "Explore",
      message: { content: [{ type: "text", text: "subagent chatter" }] },
    });
    child.send({ type: "result", subtype: "success", is_error: false, result: "Delegating. All done." });

    expect(await turn).toEqual(expect.objectContaining({ text: "Delegating. All done." }));
    await nextTick();
    expect(events.filter((event) => event.type === "message.completed").map((event) => event.text))
      .toEqual(["Delegating.", "subagent chatter", "Delegating. All done."]);

    await session.close();
  });

  it("tracks todos from the Task tools, keyed by the ids the CLI assigns", async () => {
    const { child, session, events } = await startSession();

    const turn = session.prompt("plan the work");
    child.send({
      type: "assistant",
      message: {
        content: [{
          type: "tool_use",
          id: "tc-1",
          name: "TaskCreate",
          input: { subject: "write tests", description: "cover the adapter" },
        }],
      },
    });
    child.send({
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tc-1", content: "created" }] },
      tool_use_result: { task: { id: "1", subject: "write tests" } },
    });
    child.send({
      type: "assistant",
      message: {
        content: [{ type: "tool_use", id: "tu-1", name: "TaskUpdate", input: { taskId: "1", status: "in_progress" } }],
      },
    });
    child.send({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "tl-1", name: "TaskList", input: {} }] },
    });
    child.send({
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tl-1", content: "listed" }] },
      tool_use_result: {
        tasks: [
          { id: "1", subject: "write tests", status: "completed", blockedBy: [] },
          { id: "2", subject: "run CI", status: "pending", blockedBy: [] },
        ],
      },
    });
    child.send({ type: "result", subtype: "success", is_error: false, result: "planned" });
    await turn;
    await nextTick();

    const snapshots = events
      .filter((event) => event.type === "checklist.updated")
      .map((event) => event.items);
    // The optimistic entry is re-keyed once TaskCreate's result reveals the real id.
    expect(snapshots[0]).toEqual([{ id: "tc-1", text: "write tests", status: "pending" }]);
    expect(snapshots[1]).toEqual([{ id: "1", text: "write tests", status: "pending" }]);
    expect(snapshots[2]).toEqual([{ id: "1", text: "write tests", status: "in_progress" }]);
    expect(snapshots.at(-1)).toEqual([
      { id: "1", text: "write tests", status: "completed" },
      { id: "2", text: "run CI", status: "pending" },
    ]);
    expect(session.taskState.checklist).toEqual(snapshots.at(-1));

    await session.close();
  });

  it("still tracks the deprecated TodoWrite tool from both input and result", async () => {
    const { child, session, events } = await startSession();

    const turn = session.prompt("use legacy todos");
    child.send({
      type: "assistant",
      message: {
        content: [{
          type: "tool_use",
          id: "todo-1",
          name: "TodoWrite",
          input: { todos: [{ content: "legacy task", status: "in_progress", activeForm: "working" }] },
        }],
      },
    });
    child.send({
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "todo-1", content: "ok" }] },
      tool_use_result: {
        oldTodos: [{ content: "legacy task", status: "in_progress", activeForm: "working" }],
        newTodos: [{ content: "legacy task", status: "completed", activeForm: "working" }],
      },
    });
    child.send({ type: "result", subtype: "success", is_error: false, result: "done" });
    await turn;
    await nextTick();

    const snapshots = events
      .filter((event) => event.type === "checklist.updated")
      .map((event) => event.items);
    expect(snapshots).toEqual([
      [{ text: "legacy task", status: "in_progress" }],
      [{ text: "legacy task", status: "completed" }],
    ]);

    await session.close();
  });

  it("surfaces plan mode as a permission request and a step list", async () => {
    const { child, session, written, events } = await startSession({ permissionMode: "read-only" });

    const turn = session.prompt("plan it");
    child.send({
      type: "control_request",
      request_id: "plan-permission-1",
      request: {
        subtype: "can_use_tool",
        tool_name: "ExitPlanMode",
        tool_use_id: "plan-1",
        input: { plan: "1. Inspect\n2. Implement" },
      },
    });
    await nextTick();
    // read-only auto-denies, keeping the session in plan mode with feedback for the model.
    expect(written()).toContainEqual({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "plan-permission-1",
        response: {
          behavior: "deny",
          message: "session is read-only",
          decisionClassification: "user_reject",
          toolUseID: "plan-1",
        },
      },
    });

    child.send({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "plan-2", name: "ExitPlanMode", input: {} }] },
    });
    child.send({
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "plan-2", content: "plan" }] },
      tool_use_result: { plan: "- [x] Inspect\n- [~] Implement\n- [ ] Ship", isAgent: false },
    });
    child.send({ type: "result", subtype: "success", is_error: false, result: "planned" });
    await turn;
    await nextTick();

    expect(events).toContainEqual(expect.objectContaining({
      type: "permission.requested",
      request: expect.objectContaining({
        id: "plan-permission-1",
        kind: "other",
        title: "ExitPlanMode requires permission",
      }),
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: "checklist.updated",
      source: "plan",
      items: [
        { text: "Inspect", status: "completed" },
        { text: "Implement", status: "in_progress" },
        { text: "Ship", status: "pending" },
      ],
    }));
    expect(session.taskState.checklist).toHaveLength(3);

    await session.close();
  });

  it("answers a deny with the caller's message and persists rules only for session scope", async () => {
    const { child, session, written } = await startSession();

    child.send({
      type: "control_request",
      request_id: "deny-1",
      request: {
        subtype: "can_use_tool",
        tool_name: "Write",
        tool_use_id: "write-1",
        input: { file_path: "blocked.ts", content: "no" },
        permission_suggestions: [
          { type: "addRules", behavior: "allow", destination: "session", rules: [{ toolName: "Write" }] },
        ],
      },
    });
    await nextTick();
    await session.respond("deny-1", { behavior: "deny", message: "not allowed" });
    expect(written()).toContainEqual({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "deny-1",
        response: {
          behavior: "deny",
          message: "not allowed",
          decisionClassification: "user_reject",
          toolUseID: "write-1",
        },
      },
    });

    child.send({
      type: "control_request",
      request_id: "allow-1",
      request: {
        subtype: "can_use_tool",
        tool_name: "Write",
        tool_use_id: "write-2",
        input: { file_path: "ok.ts", content: "yes" },
        permission_suggestions: [
          { type: "addRules", behavior: "allow", destination: "session", rules: [{ toolName: "Write" }] },
        ],
      },
    });
    await nextTick();
    await session.respond("allow-1", { behavior: "allow", scope: "session" });
    expect(written()).toContainEqual({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "allow-1",
        response: {
          behavior: "allow",
          updatedInput: { file_path: "ok.ts", content: "yes" },
          decisionClassification: "user_permanent",
          toolUseID: "write-2",
          updatedPermissions: [
            { type: "addRules", behavior: "allow", destination: "session", rules: [{ toolName: "Write" }] },
          ],
        },
      },
    });

    await session.close();
  });

  it("round-trips outbound control requests and refuses inbound ones it cannot serve", async () => {
    const { child, session, written, events } = await startSession();

    const raw = session.raw<ClaudeRawSession>();
    const contextUsage = raw.sendControlRequest({ subtype: "get_context_usage" });
    await nextTick();
    const request = written()[1] as { type: string; request_id: string; request: unknown };
    expect(request).toEqual(expect.objectContaining({
      type: "control_request",
      request: { subtype: "get_context_usage" },
    }));
    child.send({
      type: "control_response",
      response: { subtype: "success", request_id: request.request_id, response: { totalTokens: 42 } },
    });
    await expect(contextUsage).resolves.toEqual({ totalTokens: 42 });

    const interrupt = session.interrupt();
    await nextTick();
    const interruptRequest = written()[2] as { request_id: string; request: unknown };
    expect(interruptRequest.request).toEqual({ subtype: "interrupt" });
    child.send({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: interruptRequest.request_id,
        response: { still_queued: ["msg-1"] },
      },
    });
    await interrupt;
    // interrupt_receipt_v1: queued work survives the interrupt, so say so.
    expect(events).toContainEqual(expect.objectContaining({
      type: "notice",
      level: "warning",
      message: "interrupt left 1 queued message(s) running",
    }));

    // An unanswered inbound request would block the CLI forever.
    child.send({
      type: "control_request",
      request_id: "dialog-1",
      request: { subtype: "request_user_dialog", prompt: "pick one" },
    });
    await nextTick();
    expect(written()).toContainEqual({
      type: "control_response",
      response: {
        subtype: "error",
        request_id: "dialog-1",
        error: 'klein-kit cannot serve control request "request_user_dialog"',
      },
    });
    expect(events).toContainEqual(expect.objectContaining({
      type: "unknown",
      nativeType: "control_request/request_user_dialog",
    }));

    await session.close();
  });

  it("keeps working when the CLI rejects the initialize handshake", async () => {
    const { child, session, written } = await startSession({}, "error");

    const turn = session.prompt("still works");
    await nextTick();
    expect(written()[1]).toEqual(expect.objectContaining({
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "still works" }] },
    }));

    child.send({ type: "result", subtype: "success", is_error: false, result: "ok" });
    expect(await turn).toEqual(expect.objectContaining({ text: "ok", stopReason: "completed" }));
    await session.close();
  });

  it("tolerates malformed and split stdout lines without losing the stream", async () => {
    const { child, session, events } = await startSession();

    child.stdout.write("this is not json\n");
    child.stdout.write("\n");
    child.stdout.write('{"type":"system","subtype":"init","session_id":"claude-');
    child.stdout.write('session-2","model":"claude-opus-5"}\n');
    await nextTick();

    expect(events).toContainEqual(expect.objectContaining({
      type: "unknown",
      nativeType: "non-json",
      raw: "this is not json",
    }));
    // The split message still parses once its newline arrives.
    expect(session.nativeSessionId).toBe("claude-session-2");
    expect(events.filter((event) => event.type === "unknown" && event.nativeType === "non-json"))
      .toHaveLength(1);

    await session.close();
  });

  it("emits an event for every native message, with the payload on raw", async () => {
    const { child, session, events } = await startSession();
    const unknown: AgentEvent[] = [];
    session.on("unknown", (event) => unknown.push(event));

    const nativeMessages: unknown[] = [
      { type: "system", subtype: "compact_boundary" },
      { type: "system", subtype: "api_retry" },
      { type: "system", subtype: "task_updated" },
      { type: "system", subtype: "task_progress" },
      { type: "system", subtype: "background_tasks_changed" },
      { type: "system", subtype: "thinking_tokens" },
      { type: "system", subtype: "session_state_changed" },
      { type: "system", subtype: "worker_shutting_down" },
      { type: "system", subtype: "commands_changed" },
      { type: "system", subtype: "notification" },
      { type: "system", subtype: "plugin_install" },
      { type: "system", subtype: "hook_started" },
      { type: "system", subtype: "hook_progress" },
      { type: "system", subtype: "hook_response" },
      { type: "system", subtype: "mirror_error" },
      { type: "system", subtype: "files_persisted" },
      { type: "system", subtype: "memory_recall" },
      { type: "tool_progress" },
      { type: "tool_use_summary" },
      { type: "prompt_suggestion" },
      { type: "active_goal" },
      { type: "control_request_progress" },
      { type: "model_refusal_fallback" },
      { type: "model_refusal_no_fallback" },
      { type: "local_command_output" },
      { type: "elicitation_complete" },
      { type: "informational" },
      { type: "conversation_reset" },
      { type: "stream_event", event: { type: "message_start" } },
      { type: "rate_limit_event", rate_limit_info: { status: "allowed" } },
    ];
    for (const message of nativeMessages) child.send(message);
    child.send({ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning" } });
    child.send({ type: "system", subtype: "permission_denied", tool_use_id: "bash-9", message: "denied by rule" });
    await nextTick();

    expect(unknown).toHaveLength(nativeMessages.length);
    for (const event of unknown) expect(event.raw).toBeDefined();
    expect(events).toContainEqual(expect.objectContaining({
      type: "notice",
      level: "warning",
      message: "Claude rate limit: allowed_warning",
    }));
    expect(events).not.toContainEqual(expect.objectContaining({
      type: "notice",
      message: "Claude rate limit: allowed",
    }));
    // Auto-denials never reach the permission callback; they close the tool instead.
    expect(events).toContainEqual(expect.objectContaining({
      type: "tool.completed",
      toolId: "bash-9",
      outcome: "error",
      result: "denied by rule",
    }));

    await session.close();
  });
});

function parseWrites(chunks: string[]): unknown[] {
  return chunks.join("").split("\n").filter(Boolean).map((line) => JSON.parse(line) as unknown);
}

function flagValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index < 0 ? undefined : args[index + 1];
}

function nextTick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
