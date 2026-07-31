import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentEvent } from "../types/events.js";
import { buildClaudeArgs, buildClaudeEnv } from "./claude.js";
import { ClaudeSession, type ClaudeProcess, type ClaudeRawSession } from "./claude/protocol.js";

class FakeClaudeProcess extends EventEmitter implements ClaudeProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killed = false;

  kill(): boolean {
    this.killed = true;
    return true;
  }

  send(message: unknown): void {
    this.stdout.write(`${JSON.stringify(message)}\n`);
  }
}

const originalApiKey = process.env["ANTHROPIC_API_KEY"];
const originalAuthToken = process.env["ANTHROPIC_AUTH_TOKEN"];
const originalOauthToken = process.env["CLAUDE_CODE_OAUTH_TOKEN"];

afterEach(() => {
  restoreEnv("ANTHROPIC_API_KEY", originalApiKey);
  restoreEnv("ANTHROPIC_AUTH_TOKEN", originalAuthToken);
  restoreEnv("CLAUDE_CODE_OAUTH_TOKEN", originalOauthToken);
});

describe("Claude CLI setup", () => {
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
      "--resume", "session-123",
      "--permission-mode", "bypassPermissions",
      "--allow-dangerously-skip-permissions",
    ]));
    const mcpJson = args[args.indexOf("--mcp-config") + 1];
    expect(JSON.parse(mcpJson ?? "{}")).toEqual({
      mcpServers: {
        local: { type: "stdio", command: "node", args: ["server.mjs"], env: { A: "1" } },
        remote: { type: "http", url: "https://mcp.example.test" },
      },
    });
    expect(buildClaudeArgs({ permissionMode: "read-only" })).toContain("plan");
  });

  it("inherits auth by default and strips only explicit subscription overrides", () => {
    process.env["ANTHROPIC_API_KEY"] = "parent-api";
    process.env["ANTHROPIC_AUTH_TOKEN"] = "parent-auth";
    process.env["CLAUDE_CODE_OAUTH_TOKEN"] = "parent-oauth";

    const inherited = buildClaudeEnv({ env: { ANTHROPIC_API_KEY: "option-api", EXTRA: "yes" } });
    expect(inherited["ANTHROPIC_API_KEY"]).toBe("option-api");
    expect(inherited["ANTHROPIC_AUTH_TOKEN"]).toBe("parent-auth");
    expect(inherited["EXTRA"]).toBe("yes");

    const subscription = buildClaudeEnv({
      env: { ANTHROPIC_API_KEY: "option-api", EXTRA: "yes" },
      providerOptions: { subscriptionAuth: true },
    });
    expect(subscription["ANTHROPIC_API_KEY"]).toBeUndefined();
    expect(subscription["ANTHROPIC_AUTH_TOKEN"]).toBeUndefined();
    expect(subscription["CLAUDE_CODE_OAUTH_TOKEN"]).toBeUndefined();
    expect(subscription["EXTRA"]).toBe("yes");
  });
});

describe("Claude stream-json translation", () => {
  it("translates fixtures, responds to permissions, and assembles the turn result", async () => {
    const child = new FakeClaudeProcess();
    const stdin: string[] = [];
    child.stdin.setEncoding("utf8");
    child.stdin.on("data", (chunk: string) => stdin.push(chunk));
    const session = new ClaudeSession({
      permissionMode: "ask",
      onPermissionRequest: async () => ({
        behavior: "allow",
        updatedInput: { command: "echo safe" },
      }),
    }, child);

    await answerInitialization(child, stdin);

    const turn = session.prompt("make the change");
    const events: AgentEvent[] = [];
    const collect = (async () => {
      for await (const event of turn) events.push(event);
    })();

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
      session_id: "claude-session-1",
    });
    child.send({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "Done" } },
      session_id: "claude-session-1",
    });
    child.send({
      type: "assistant",
      session_id: "claude-session-1",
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
          {
            type: "tool_use",
            id: "todo-1",
            name: "TodoWrite",
            input: { todos: [{ content: "legacy task", status: "in_progress", activeForm: "working" }] },
          },
          {
            type: "tool_use",
            id: "task-create-1",
            name: "TaskCreate",
            input: { subject: "new task", description: "do it" },
          },
          {
            type: "tool_use",
            id: "agent-1",
            name: "Agent",
            input: { subagent_type: "Explore", description: "inspect repository" },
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
      type: "user",
      parent_tool_use_id: null,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "task-create-1", content: "created" }] },
      tool_use_result: { task: { id: "task-7", subject: "new task" } },
    });
    child.send({
      type: "assistant",
      parent_tool_use_id: null,
      message: {
        content: [{
          type: "tool_use",
          id: "task-update-1",
          name: "TaskUpdate",
          input: { taskId: "task-7", status: "completed", subject: "new task" },
        }],
      },
    });
    child.send({
      type: "assistant",
      parent_tool_use_id: null,
      message: {
        content: [{ type: "tool_use", id: "plan-1", name: "ExitPlanMode", input: {} }],
      },
    });
    child.send({
      type: "user",
      parent_tool_use_id: null,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "plan-1", content: "plan" }] },
      tool_use_result: { plan: "- [ ] Inspect\n- [x] Implement" },
    });
    child.send({
      type: "user",
      parent_tool_use_id: null,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "agent-1", content: "found it" }] },
      tool_use_result: { status: "completed" },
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
      session_id: "claude-session-1",
    });

    const result = await turn;
    await collect;
    await nextTick();

    expect(session.nativeSessionId).toBe("claude-session-1");
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "message.delta", text: "Done" }),
      expect.objectContaining({ type: "reasoning.delta", text: "inspect" }),
      expect.objectContaining({ type: "reasoning.completed", text: "inspected" }),
      expect.objectContaining({ type: "message.completed", text: "Done" }),
      expect.objectContaining({ type: "file.changed", changes: [expect.objectContaining({ path: "src/a.ts", kind: "modify" })] }),
      expect.objectContaining({ type: "subagent.started", subagent: expect.objectContaining({ id: "agent-1", name: "Explore" }) }),
      expect.objectContaining({ type: "subagent.completed", subagent: expect.objectContaining({ id: "agent-1" }) }),
      expect.objectContaining({ type: "permission.requested", request: expect.objectContaining({ id: "permission-1", kind: "shell", command: "echo unsafe" }) }),
      expect.objectContaining({ type: "usage.updated", usage: { inputTokens: 120, outputTokens: 30, cachedInputTokens: 40, costUSD: 0.012 } }),
    ]));

    const todoEvents = events.filter((event) => event.type === "todo.updated");
    expect(todoEvents.some((event) => event.todos.some((todo) => todo.text === "legacy task"))).toBe(true);
    expect(todoEvents.some((event) => event.todos.some((todo) => todo.id === "task-7" && todo.status === "completed"))).toBe(true);
    expect(events).toContainEqual(expect.objectContaining({
      type: "plan.updated",
      plan: [
        { step: "Inspect", status: "pending" },
        { step: "Implement", status: "completed" },
      ],
    }));

    expect(result).toEqual(expect.objectContaining({
      text: "Done",
      stopReason: "completed",
      filesChanged: [expect.objectContaining({ path: "src/a.ts" })],
      usage: { inputTokens: 120, outputTokens: 30, cachedInputTokens: 40, costUSD: 0.012 },
      raw: expect.objectContaining({ type: "result", subtype: "success" }),
    }));

    const writes = parseWrites(stdin);
    expect(writes[1]).toEqual(expect.objectContaining({
      type: "user",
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
          toolUseID: "bash-1",
        },
      },
    });
    await session.close();
    expect(child.killed).toBe(true);
  });

  it("round-trips outbound control requests and leaves unmapped taxonomy visible", async () => {
    const child = new FakeClaudeProcess();
    const writes: string[] = [];
    child.stdin.setEncoding("utf8");
    child.stdin.on("data", (chunk: string) => writes.push(chunk));
    const session = new ClaudeSession({}, child);
    const unknown: AgentEvent[] = [];
    session.on("unknown", (event) => unknown.push(event));

    await answerInitialization(child, writes);

    const raw = session.raw<ClaudeRawSession>();
    const responsePromise = raw.sendControlRequest({ subtype: "get_context_usage" });
    await nextTick();
    const request = parseWrites(writes)[1] as {
      type: string;
      request_id: string;
      request: Record<string, unknown>;
    };
    expect(request).toEqual(expect.objectContaining({
      type: "control_request",
      request: { subtype: "get_context_usage" },
    }));
    child.send({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: request.request_id,
        response: { totalTokens: 42 },
      },
    });
    await expect(responsePromise).resolves.toEqual({ totalTokens: 42 });

    const interruptPromise = session.interrupt();
    await nextTick();
    const interruptRequest = parseWrites(writes)[2] as {
      request_id: string;
      request: Record<string, unknown>;
    };
    expect(interruptRequest.request).toEqual({ subtype: "interrupt" });
    child.send({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: interruptRequest.request_id,
        response: { still_queued: [] },
      },
    });
    await interruptPromise;

    child.send({
      type: "control_request",
      request_id: "deny-1",
      request: {
        subtype: "can_use_tool",
        tool_name: "Write",
        tool_use_id: "write-1",
        input: { file_path: "blocked.ts", content: "no" },
      },
    });
    await nextTick();
    await session.respond("deny-1", { behavior: "deny", message: "not allowed" });
    expect(parseWrites(writes)).toContainEqual({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "deny-1",
        response: { behavior: "deny", message: "not allowed", toolUseID: "write-1" },
      },
    });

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
    ];
    for (const message of nativeMessages) child.send(message);
    await nextTick();

    // Initialization, the explicit raw request, and interrupt each produce a response event.
    expect(unknown).toHaveLength(nativeMessages.length + 3);
    for (const event of unknown) expect(event.raw).toBeDefined();
    await session.close();
  });
});

function parseWrites(chunks: string[]): unknown[] {
  return chunks.join("").split("\n").filter(Boolean).map((line) => JSON.parse(line) as unknown);
}

function nextTick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function answerInitialization(child: FakeClaudeProcess, writes: string[]): Promise<void> {
  await nextTick();
  const request = parseWrites(writes)[0] as { request_id?: string; request?: { subtype?: string } };
  expect(request.request).toEqual({ subtype: "initialize" });
  expect(request.request_id).toBeTypeOf("string");
  child.send({
    type: "control_response",
    response: {
      subtype: "success",
      request_id: request.request_id,
      response: { commands: [], models: [] },
    },
  });
  await nextTick();
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
