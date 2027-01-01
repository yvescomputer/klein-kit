import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentEvent } from "../types/events.js";
import type { SessionOptions } from "../types/session.js";
import { buildClaudeArgs, buildClaudeEnv, CLAUDE_CAPABILITIES, createClaudeAdapter } from "./claude.js";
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
  /** Answers the control requests after initialize, the way the CLI would. */
  answer?: (child: FakeClaudeProcess) => void,
): Promise<Harness> {
  const child = new FakeClaudeProcess();
  const chunks: string[] = [];
  child.stdin.setEncoding("utf8");
  child.stdin.on("data", (chunk: string) => chunks.push(chunk));
  answer?.(child);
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
  it.skipIf(process.platform === "win32")("names the agent's process as soon as it is spawned", async () => {
    // A stand-in that takes any flags and reads its stdin until it closes.
    const binary = join(mkdtempSync(join(tmpdir(), "klein-claude-")), "claude");
    writeFileSync(binary, "#!/bin/sh\nexec cat >/dev/null\n", { mode: 0o755 });
    const pids: number[] = [];
    const session = await createClaudeAdapter().createSession({ binaryPath: binary, onSpawn: (pid) => pids.push(pid) });
    const child = session.raw<ClaudeRawSession>().child as ClaudeProcess & { pid?: number };
    expect(pids).toEqual([child.pid]);
    expect(child.pid).toBeGreaterThan(0);
    await session.close();
  });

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
      "--append-system-prompt", "Be precise",
      "--permission-mode", "bypassPermissions",
      "--allow-dangerously-skip-permissions",
    ]));
    // The session applies it once it has read its own level, for subagents.
    expect(args).not.toContain("--effort");
    expect(flagValue(args, "--resume")).toBe("session-123");
    expect(JSON.parse(flagValue(args, "--mcp-config") ?? "{}")).toEqual({
      mcpServers: {
        local: { type: "stdio", command: "node", args: ["server.mjs"], env: { A: "1" } },
        remote: { type: "http", url: "https://mcp.example.test" },
      },
    });
  });

  it("allows the tools of auto-approved MCP servers and passes their timeouts", () => {
    const args = buildClaudeArgs({
      mcpServers: [
        { name: "klein-computer", command: "klein", args: ["mcp.mjs"], autoApprove: true, toolTimeoutSec: 1800 },
        { name: "plain", command: "node" },
        { name: "remote", url: "https://mcp.example.test", autoApprove: true },
        { name: "broken", autoApprove: true },
      ],
    });
    expect(flagValue(args, "--allowedTools")).toBe("mcp__klein-computer,mcp__remote");
    expect(JSON.parse(flagValue(args, "--mcp-config") ?? "{}")).toEqual({
      mcpServers: {
        "klein-computer": { type: "stdio", command: "klein", args: ["mcp.mjs"], timeout: 1_800_000 },
        plain: { type: "stdio", command: "node" },
        remote: { type: "http", url: "https://mcp.example.test" },
      },
    });
    expect(buildClaudeArgs({ mcpServers: [{ name: "plain", command: "node" }] })).not.toContain("--allowedTools");
  });

  it("adds each additional folder once, leaving out the working directory", () => {
    const args = buildClaudeArgs({ cwd: "/work/app", additionalDirectories: ["/work/lib", "/work/app", "/work/lib", "/docs"] });
    expect(args.flatMap((arg, at) => (arg === "--add-dir" ? [args[at + 1]] : []))).toEqual(["/work/lib", "/docs"]);
    expect(buildClaudeArgs({})).not.toContain("--add-dir");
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

  it("forks a resumed session only when asked, and keeps an ephemeral one off disk", () => {
    const forked = buildClaudeArgs({ resume: "session-123", fork: true, providerOptions: { ephemeral: true } });
    expect(flagValue(forked, "--resume")).toBe("session-123");
    expect(forked).toContain("--fork-session");
    expect(forked).toContain("--no-session-persistence");
    expect(buildClaudeArgs({ resume: "session-123" })).not.toContain("--fork-session");
    // Nothing to fork from: a fresh session is a new one anyway.
    expect(buildClaudeArgs({ fork: true })).not.toContain("--fork-session");
    expect(buildClaudeArgs({})).not.toContain("--no-session-persistence");
  });

  it("isolates textOnly sessions by replacing the coding prompt and disabling tools, MCPs, skills, and settings", () => {
    const args = buildClaudeArgs({
      model: "haiku",
      systemPrompt: "Write a 4-word title.",
      mcpServers: [{ name: "klein-ui", url: "http://127.0.0.1:1/mcp/t", autoApprove: true }],
      providerOptions: { ephemeral: true, textOnly: true },
    });
    expect(flagValue(args, "--system-prompt")).toBe("Write a 4-word title.");
    expect(args).not.toContain("--append-system-prompt");
    expect(flagValue(args, "--tools")).toBe("");
    expect(args).toContain("--strict-mcp-config");
    expect(args).toContain("--disable-slash-commands");
    expect(flagValue(args, "--setting-sources")).toBe("");
    expect(args).toContain("--no-session-persistence");
    expect(args).not.toContain("--mcp-config");
    expect(args).not.toContain("--allowedTools");
  });

  it("enables MCP Tool Search deferral by default in buildClaudeEnv unless overridden or textOnly", () => {
    const prev = process.env["ENABLE_TOOL_SEARCH"];
    delete process.env["ENABLE_TOOL_SEARCH"];
    try {
      expect(buildClaudeEnv({})["ENABLE_TOOL_SEARCH"]).toBe("true");
      expect(buildClaudeEnv({ env: { ENABLE_TOOL_SEARCH: "false" } })["ENABLE_TOOL_SEARCH"]).toBe("false");
      expect(buildClaudeEnv({ providerOptions: { textOnly: true } })["ENABLE_TOOL_SEARCH"]).toBeUndefined();
    } finally {
      if (prev !== undefined) process.env["ENABLE_TOOL_SEARCH"] = prev;
    }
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
    // The CLI waits on the answer; the turn only ends after it.
    await nextTick();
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

  it("reports how full the context is from each call's usage, not the turn's summed totals", async () => {
    const { child, session, events } = await startSession();

    const turn = session.prompt("look around");
    child.send({
      type: "assistant",
      parent_tool_use_id: null,
      message: {
        role: "assistant",
        content: [{ type: "text", text: "first" }],
        usage: { input_tokens: 5, cache_creation_input_tokens: 1000, cache_read_input_tokens: 9000, output_tokens: 20 },
      },
    });
    child.send({
      type: "assistant",
      parent_tool_use_id: "task-1",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "a subagent's own context" }],
        usage: { input_tokens: 99_999, output_tokens: 1 },
      },
    });
    child.send({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "first",
      usage: { input_tokens: 50, output_tokens: 90, cache_read_input_tokens: 30_000 },
      modelUsage: { "claude-sonnet-5": { contextWindow: 200_000 } },
    });
    const result = await turn;
    await nextTick();

    expect(events).toContainEqual(expect.objectContaining({ type: "usage.updated", usage: { contextUsed: 10_025 } }));
    expect(result.usage).toEqual(expect.objectContaining({ contextUsed: 10_025, contextWindow: 200_000 }));
    await session.close();
  });

  describe("steering", () => {
    async function steering(capabilities = ["msg_lifecycle_v1"]) {
      const harness = await startSession();
      const first = harness.session.prompt("count to ten");
      await nextTick();
      harness.child.send({ type: "system", subtype: "init", session_id: "s-1", capabilities });
      const second = harness.session.prompt("skip the odd ones");
      const third = harness.session.prompt("then say done");
      // Closing settles whatever a test leaves running.
      for (const turn of [first, second, third]) Promise.resolve(turn).catch(() => undefined);
      await nextTick();
      return { ...harness, first, second, third };
    }

    const userMessages = (written: unknown[]) =>
      written.filter((message): message is { type: "user"; uuid?: string; message: { content: unknown } } =>
        (message as { type?: string }).type === "user");

    it("sends a steered prompt mid-turn and folds it in when the CLI starts it there", async () => {
      const { child, session, written, events, first, second } = await steering();
      expect(await session.steer(second.turnId)).toBe(true);
      const steer = userMessages(written())[1]!;
      expect(steer.uuid).toBeTypeOf("string");
      expect(steer.message.content).toEqual([{ type: "text", text: "skip the odd ones" }]);

      child.send({ type: "command_lifecycle", command_uuid: steer.uuid, state: "queued" });
      child.send({ type: "command_lifecycle", command_uuid: steer.uuid, state: "started" });
      await nextTick();
      expect(events).toContainEqual(expect.objectContaining({
        type: "turn.steered",
        turnId: second.turnId,
        intoTurnId: first.turnId,
      }));

      child.send({ type: "command_lifecycle", command_uuid: steer.uuid, state: "completed" });
      child.send({ type: "result", subtype: "success", result: "2, 4, 6", usage: {} });
      await expect(second).resolves.toMatchObject({ turnId: first.turnId, text: "2, 4, 6" });
      // Its lifecycle is the steer's business, not an unknown message.
      expect(events.filter((event) => event.type === "unknown" && event.nativeType === "command_lifecycle")).toEqual([]);
      await session.close();
    });

    it("runs a steered prompt the CLI started after the turn as its own turn, then the queue", async () => {
      const { child, session, written, events, first, second, third } = await steering();
      await session.steer(second.turnId);
      const uuid = userMessages(written())[1]!.uuid;

      child.send({ type: "result", subtype: "success", result: "1, 2, 3", usage: {} });
      await expect(first).resolves.toMatchObject({ text: "1, 2, 3" });
      await nextTick();
      // The CLI runs the steered message next; "then say done" waits behind it.
      expect(userMessages(written())).toHaveLength(2);

      child.send({ type: "command_lifecycle", command_uuid: uuid, state: "started" });
      await nextTick();
      expect(events).toContainEqual(expect.objectContaining({ type: "turn.started", turnId: second.turnId }));
      child.send({ type: "result", subtype: "success", result: "2, 4", usage: {} });
      await expect(second).resolves.toMatchObject({ turnId: second.turnId, text: "2, 4" });
      await nextTick();
      await nextTick();
      expect(userMessages(written())[2]!.message.content).toEqual([{ type: "text", text: "then say done" }]);
      child.send({ type: "result", subtype: "success", result: "done", usage: {} });
      await third;
      await session.close();
    });

    it.each(["lifecycle", "answer"])("takes a steered prompt it hasn't read back when Stop holds the queue (%s)", async (reply) => {
      const { child, session, written, events, first, second, third } = await steering();
      await session.steer(second.turnId);
      const uuid = userMessages(written())[1]!.uuid;
      void session.interrupt({ holdQueue: true });
      await nextTick();
      const [recall, stop] = (written() as { request_id: string; request?: { subtype: string; message_uuid?: string } }[])
        .filter((message) => ["cancel_async_message", "interrupt"].includes(message.request?.subtype ?? ""));
      // Ahead of the interrupt, or the CLI goes on with it.
      expect([recall!.request, stop!.request]).toEqual([{ subtype: "cancel_async_message", message_uuid: uuid }, { subtype: "interrupt" }]);
      if (reply === "lifecycle") child.send({ type: "command_lifecycle", command_uuid: uuid, state: "cancelled" });
      child.send({ type: "control_response", response: { subtype: "success", request_id: recall!.request_id, response: { cancelled: true } } });
      child.send({ type: "control_response", response: { subtype: "success", request_id: stop!.request_id, response: {} } });
      child.send({ type: "result", subtype: "error_during_execution", is_error: false, terminal_reason: "aborted_streaming", result: "1", usage: {} });
      await expect(first).resolves.toMatchObject({ stopReason: "interrupted" });
      await nextTick();
      expect(userMessages(written())).toHaveLength(2);
      expect(session.queuedTurns).toMatchObject([{ turnId: second.turnId, held: true }, { turnId: third.turnId, held: true }]);
      expect(events).toContainEqual(expect.objectContaining({ type: "turn.queued", turnId: second.turnId, position: 1, held: true }));

      // The next message goes first, and the one given back can be steered into it.
      const next = session.prompt("in French");
      Promise.resolve(next).catch(() => undefined);
      await nextTick();
      expect(userMessages(written()).at(-1)!.message.content).toEqual([{ type: "text", text: "in French" }]);
      await session.steer(second.turnId);
      child.send({ type: "command_lifecycle", command_uuid: userMessages(written()).at(-1)!.uuid, state: "started" });
      await nextTick();
      expect(events).toContainEqual(expect.objectContaining({ type: "turn.steered", turnId: second.turnId, intoTurnId: next.turnId }));
      await session.close();
    });

    it("drops a steered prompt the user removes right after Stop, whichever request the CLI answers", async () => {
      const { child, session, written, events, first, second, third } = await steering();
      Promise.resolve(second).catch(() => undefined);
      await session.steer(second.turnId);
      session.interrupt({ holdQueue: true }).catch(() => undefined);
      expect(session.cancelQueued(second.turnId)).toBe(true);
      await nextTick();
      const recalls = (written() as { request_id: string; request?: { subtype: string } }[])
        .filter((message) => message.request?.subtype === "cancel_async_message");
      expect(recalls).toHaveLength(2);
      recalls.forEach((recall, index) => child.send({
        type: "control_response", response: { subtype: "success", request_id: recall.request_id, response: { cancelled: index === 0 } },
      }));
      child.send({ type: "result", subtype: "error_during_execution", is_error: false, terminal_reason: "aborted_streaming", result: "1", usage: {} });
      await first;
      await nextTick();
      expect(session.queuedTurns).toMatchObject([{ turnId: third.turnId, held: true }]);
      expect(events).toContainEqual(expect.objectContaining({ type: "turn.failed", turnId: second.turnId, error: expect.objectContaining({ code: "QUEUE_CANCELED" }) }));
      await session.close();
    });

    const sendNowRequests = (written: unknown[]) =>
      written.filter((message): message is { request_id: string; request: { message_uuid?: string } } =>
        (message as { request?: { send_now?: boolean } }).request?.send_now === true);

    function answerSendNow(
      child: FakeClaudeProcess,
      request: { request_id: string },
      outcome: "stopped" | "delivering" | "nothing_waiting",
    ): void {
      child.send({
        type: "control_response",
        response: { subtype: "success", request_id: request.request_id, response: { send_now: outcome } },
      });
    }

    it("asks the CLI to send the message now, and runs it after the turn that stopped for it", async () => {
      const { child, session, written, events, first, second } = await steering([
        "msg_lifecycle_v1",
        "interrupt_send_now_v1",
      ]);
      const steered = session.steer(second.turnId);
      await nextTick();
      const steer = userMessages(written())[1]!;
      expect(steer).toMatchObject({ priority: "now", message: { content: [{ type: "text", text: "skip the odd ones" }] } });
      const request = sendNowRequests(written())[0]!;
      expect(request.request).toEqual({ subtype: "interrupt", send_now: true, message_uuid: steer.uuid });

      // started can beat both the send_now answer and the stopped turn's result.
      child.send({ type: "command_lifecycle", command_uuid: steer.uuid, state: "started" });
      await nextTick();
      expect(events.some((event) =>
        event.type === "turn.steered" || (event.type === "turn.started" && event.turnId === second.turnId),
      )).toBe(false);

      answerSendNow(child, request, "stopped");
      await steered;
      await nextTick();
      expect(events.some((event) => event.type === "turn.steered")).toBe(false);

      child.send({
        type: "result",
        subtype: "error_during_execution",
        is_error: false,
        terminal_reason: "aborted_streaming",
        result: "1",
        usage: {},
      });
      await expect(first).resolves.toMatchObject({ stopReason: "interrupted", text: "1" });
      await nextTick();
      expect(events).toContainEqual(expect.objectContaining({ type: "turn.started", turnId: second.turnId }));
      expect(events.some((event) => event.type === "turn.steered")).toBe(false);

      child.send({ type: "result", subtype: "success", result: "2, 4", usage: {} });
      await expect(second).resolves.toMatchObject({ turnId: second.turnId, text: "2, 4" });
      await session.close();
    });

    it("folds a message the CLI is delivering into the running turn", async () => {
      const { child, session, written, events, first, second } = await steering([
        "msg_lifecycle_v1",
        "interrupt_send_now_v1",
      ]);
      const steered = session.steer(second.turnId);
      await nextTick();
      const request = sendNowRequests(written())[0]!;
      const uuid = userMessages(written())[1]!.uuid;
      answerSendNow(child, request, "delivering");
      await steered;
      child.send({ type: "command_lifecycle", command_uuid: uuid, state: "started" });
      await nextTick();
      expect(events).toContainEqual(expect.objectContaining({
        type: "turn.steered",
        turnId: second.turnId,
        intoTurnId: first.turnId,
      }));
      child.send({ type: "result", subtype: "success", result: "2, 4, 6", usage: {} });
      await expect(second).resolves.toMatchObject({ turnId: first.turnId, text: "2, 4, 6" });
      await session.close();
    });

    it("retries send_now once the steered message reaches the CLI queue", async () => {
      const { child, session, written, second } = await steering([
        "msg_lifecycle_v1",
        "interrupt_send_now_v1",
      ]);
      const steered = session.steer(second.turnId);
      await nextTick();
      const uuid = userMessages(written())[1]!.uuid;
      const firstRequest = sendNowRequests(written())[0]!;
      child.send({ type: "command_lifecycle", command_uuid: uuid, state: "queued" });
      answerSendNow(child, firstRequest, "nothing_waiting");
      await nextTick();
      const retry = sendNowRequests(written())[1];
      expect(retry?.request).toEqual({ subtype: "interrupt", send_now: true, message_uuid: uuid });
      answerSendNow(child, retry!, "delivering");
      await steered;
      expect(sendNowRequests(written())).toHaveLength(2);
      await session.close();
    });

    it("drops a steered message the CLI refuses, then runs what is queued behind it", async () => {
      const { child, session, written, events, first, second, third } = await steering();
      await session.steer(second.turnId);
      const uuid = userMessages(written())[1]!.uuid;
      child.send({ type: "command_lifecycle", command_uuid: uuid, state: "refused" });
      await expect(second).rejects.toThrow("Claude declined the steered message");
      await nextTick();
      expect(events).toContainEqual(expect.objectContaining({
        type: "notice",
        message: "Claude declined the steered message",
      }));

      child.send({ type: "result", subtype: "success", result: "1, 2, 3", usage: {} });
      await expect(first).resolves.toMatchObject({ text: "1, 2, 3" });
      await nextTick();
      await nextTick();
      expect(userMessages(written()).at(-1)!.message.content).toEqual([{ type: "text", text: "then say done" }]);
      child.send({ type: "result", subtype: "success", result: "done", usage: {} });
      await third;
      await session.close();
    });

    const controls = (written: unknown[], subtype: string) =>
      written.filter((message): message is { request_id: string; request: { message_uuid?: string } } =>
        (message as { request?: { subtype?: string } }).request?.subtype === subtype);

    it("joins the turn without stopping it, even on a CLI that could be asked to make way", async () => {
      const { child, session, written, events, first, second } = await steering(["msg_lifecycle_v1", "interrupt_send_now_v1"]);
      expect(await session.steer(second.turnId, { join: true })).toBe(true);
      const sent = userMessages(written())[1]!;
      expect(sent).toMatchObject({ priority: "next" });
      expect(controls(written(), "interrupt")).toEqual([]);
      child.send({ type: "command_lifecycle", command_uuid: sent.uuid, state: "started" });
      await nextTick();
      expect(events).toContainEqual(expect.objectContaining({ type: "turn.steered", turnId: second.turnId, intoTurnId: first.turnId }));
      await session.close();
    });

    it("waits for the CLI to say what it can do before joining its first turn", async () => {
      const { child, session, written } = await startSession();
      const turns = [session.prompt("count to ten"), session.prompt("skip the odd ones")];
      for (const turn of turns) Promise.resolve(turn).catch(() => undefined);
      await nextTick();
      const joined = session.steer(turns[1]!.turnId, { join: true });
      await nextTick();
      expect(userMessages(written())).toHaveLength(1);
      expect(controls(written(), "interrupt")).toEqual([]);
      child.send({ type: "system", subtype: "init", session_id: "s-1", capabilities: ["msg_lifecycle_v1"] });
      expect(await joined).toBe(true);
      expect(userMessages(written())).toHaveLength(2);
      await session.close();
    });

    it("leaves a prompt queued on a CLI that would have to stop for it, and says so", async () => {
      const { session, written, events, second } = await steering([]);
      expect(await session.steer(second.turnId, { join: true })).toBe(false);
      expect(controls(written(), "interrupt")).toEqual([]);
      expect(session.queuedTurns.map((turn) => turn.turnId)).toContain(second.turnId);
      expect(session.capabilities.steering).toBe("emulated");
      expect(CLAUDE_CAPABILITIES.steering).toBe("native");
      expect(events).toContainEqual(expect.objectContaining({ type: "session.started", steering: "emulated" }));
      await session.close();
    });

    it.each([true, false])("takes an unread prompt back only when the CLI lets go of it (%s)", async (cancelled) => {
      const { child, session, written, events, first, second } = await steering();
      await session.steer(second.turnId, { join: true });
      const uuid = userMessages(written())[1]!.uuid;
      expect(session.cancelQueued(second.turnId)).toBe(true);
      await nextTick();
      const request = controls(written(), "cancel_async_message")[0]!;
      expect(request.request.message_uuid).toBe(uuid);
      child.send({ type: "command_lifecycle", command_uuid: uuid, state: cancelled ? "cancelled" : "started" });
      child.send({ type: "control_response", response: { subtype: "success", request_id: request.request_id, response: { cancelled } } });
      await nextTick();
      expect(events.filter((event) => event.type === "turn.failed" || event.type === "turn.steered")).toEqual([
        cancelled
          ? expect.objectContaining({ type: "turn.failed", turnId: second.turnId, error: expect.objectContaining({ code: "QUEUE_CANCELED" }) })
          : expect.objectContaining({ type: "turn.steered", turnId: second.turnId, intoTurnId: first.turnId }),
      ]);
      // Never sent a second time.
      expect(userMessages(written()).filter((message) => JSON.stringify(message).includes("skip the odd ones"))).toHaveLength(1);
      await session.close();
    });

    it("takes an unread prompt back to edit, and joins the turn with its new words", async () => {
      const { child, session, written, events, first, second } = await steering();
      await session.steer(second.turnId, { join: true });
      const held = session.holdQueued(second.turnId, true);
      await nextTick();
      const request = controls(written(), "cancel_async_message")[0]!;
      child.send({ type: "command_lifecycle", command_uuid: request.request.message_uuid, state: "cancelled" });
      child.send({ type: "control_response", response: { subtype: "success", request_id: request.request_id, response: { cancelled: true } } });
      expect(await held).toBe(true);
      expect(await session.replaceQueued(second.turnId, "skip the even ones")).toBe(true);
      expect(await session.steer(second.turnId, { join: true })).toBe(true);
      const again = userMessages(written()).at(-1)!;
      expect(again).toMatchObject({ priority: "next", message: { content: [{ type: "text", text: "skip the even ones" }] } });
      child.send({ type: "command_lifecycle", command_uuid: again.uuid, state: "started" });
      await nextTick();
      expect(events).toContainEqual(expect.objectContaining({ type: "turn.steered", turnId: second.turnId, intoTurnId: first.turnId }));
      expect(events.filter((event) => event.type === "turn.failed")).toEqual([]);
      await session.close();
    });

    it("stops the turn and runs the steered prompt next on a CLI without message lifecycles", async () => {
      const { child, session, written, first, second } = await steering([]);
      const steered = session.steer(second.turnId);
      await nextTick();
      const interrupt = written().find((message) =>
        (message as { request?: { subtype?: string } }).request?.subtype === "interrupt") as { request_id: string };
      expect(interrupt).toBeDefined();
      child.send({ type: "control_response", response: { subtype: "success", request_id: interrupt.request_id, response: {} } });
      await steered;
      child.send({ type: "result", subtype: "error_during_execution", is_error: false, terminal_reason: "aborted_streaming", usage: {} });
      await first.then(() => undefined, () => undefined);
      await nextTick();
      await nextTick();
      expect(userMessages(written()).at(-1)!.message.content).toEqual([{ type: "text", text: "skip the odd ones" }]);
      await session.close();
    });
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

  it("follows a workflow's phases and agents, reading what they do from their transcripts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "klein-workflow-"));
    try {
      const { child, session, events } = await startSession();
      const turn = session.prompt("run the workflow");
      const task = { task_id: "w1", tool_use_id: "launch-1" };
      const phases = [{ type: "workflow_phase", index: 1, title: "Scan" }, { type: "workflow_phase", index: 2, title: "Report" }];
      const scan = { type: "workflow_agent", index: 1, label: "scan", phaseIndex: 1, agentId: "a1", model: "claude-haiku-5-5", state: "start", queuedAt: 1, startedAt: 2, promptPreview: "Look for…" };
      const report = { type: "workflow_agent", index: 2, label: "report", phaseIndex: 2, state: "start", queuedAt: 1, promptPreview: "Write it up" };
      const progress = (body: object) => child.send({ type: "system", subtype: "task_progress", ...task, ...body });

      child.send({
        type: "assistant",
        parent_tool_use_id: null,
        message: { content: [{ type: "tool_use", id: "launch-1", name: "Workflow", input: { script: "export const meta = {}" } }] },
      });
      child.send({ type: "system", subtype: "task_started", ...task, task_type: "local_workflow", workflow_name: "audit", description: "Audit it", prompt: "export const meta = {}" });
      progress({ workflow_progress: [...phases, scan, report], usage: { total_tokens: 0, tool_uses: 0 } });
      child.send({
        type: "user",
        parent_tool_use_id: null,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "launch-1", content: "Workflow launched in background." }] },
        tool_use_result: { status: "async_launched", taskId: "w1", taskType: "local_workflow", workflowName: "audit", transcriptDir: dir },
      });
      const line = (value: unknown) => `${JSON.stringify(value)}\n`;
      writeFileSync(join(dir, "agent-a1.jsonl"), [
        line({ type: "user", message: { role: "user", content: "[Workflow harness: computed.] The computed task text follows:\n  Look for gaps\n  in the tests" } }),
        line({ type: "assistant", message: { content: [{ type: "text", text: "Searching." }] } }),
        line({ type: "assistant", message: { content: [{ type: "tool_use", id: "grep-1", name: "Grep", input: { pattern: "TODO" } }] } }),
        line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "grep-1", content: "a.ts:1" }] } }),
        line({ type: "assistant", message: { content: [{ type: "text", text: "Three gaps, all in a.ts." }] } }),
      ].join(""));
      progress({ workflow_agent_tool_calls: [{ index: 1, toolCalls: 1 }], usage: { total_tokens: 900, tool_uses: 1 } });
      progress({ workflow_progress: [...phases, { ...scan, state: "done", tokens: 900, toolCalls: 1, resultPreview: "Three gaps" }, { ...report, agentId: "a2", startedAt: 3 }] });
      child.send({ type: "system", subtype: "task_notification", ...task, status: "stopped", summary: "Stopped" });
      child.send({ type: "result", subtype: "success", is_error: false, result: "" });
      await turn;
      await nextTick();

      const of = (id: string) => events.filter((event) => "subagent" in event && event.subagent.id === id);
      expect(of("launch-1").filter((event) => event.type === "subagent.updated").at(-1)).toMatchObject({
        subagent: { kind: "workflow", workflow: { type: "workflow", phases: [{ title: "Scan" }, { title: "Report" }] } },
      });
      expect(of("launch-1").at(-1)).toMatchObject({ type: "subagent.completed", outcome: "canceled" });
      expect(of("launch-1:1")[0]).toMatchObject({
        type: "subagent.started", state: "running", subagentId: "launch-1",
        subagent: { name: "scan", task: "Look for…", model: "claude-haiku-5-5", phase: 0 },
      });
      expect(of("launch-1:1").some((event) => event.type === "subagent.updated" && event.usage?.toolCalls === 1)).toBe(true);
      // The whole prompt and the whole answer, not the previews.
      expect(of("launch-1:1").at(-1)).toMatchObject({
        type: "subagent.completed", outcome: "success", summary: "Three gaps, all in a.ts.",
        subagent: { task: "Look for gaps\nin the tests" },
      });
      expect(of("launch-1:2")[0]).toMatchObject({ type: "subagent.started", state: "queued", subagent: { phase: 1 } });
      expect(of("launch-1:2")).toContainEqual(expect.objectContaining({ type: "subagent.updated", state: "running" }));
      // Stopped with the workflow, never having reported.
      expect(of("launch-1:2").at(-1)).toMatchObject({ type: "subagent.completed", outcome: "canceled" });

      const steps = events.filter((event) => event.subagentId === "launch-1:1" && !("subagent" in event));
      expect(steps.filter((event) => event.type === "message.completed").map((event) => event.text)).toEqual(["Searching."]);
      expect(steps.map((event) => event.type)).toEqual(expect.arrayContaining(["tool.started", "tool.completed"]));
      await session.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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

  it("marks a background shell as a shell and keeps it running until it reports back", async () => {
    const { child, session, events } = await startSession();

    const turn = session.prompt("typecheck in the background");
    child.send({
      type: "assistant",
      parent_tool_use_id: null,
      message: {
        content: [{
          type: "tool_use",
          id: "bash-bg",
          name: "Bash",
          input: { command: "pnpm -r typecheck", description: "Typecheck every package", run_in_background: true },
        }],
      },
    });
    child.send({
      type: "system",
      subtype: "task_started",
      task_id: "b1",
      tool_use_id: "bash-bg",
      task_type: "local_bash",
      description: "Typecheck every package",
    });
    // Its result only says it launched.
    child.send({
      type: "user",
      parent_tool_use_id: null,
      message: { content: [{ type: "tool_result", tool_use_id: "bash-bg", content: "Command running in background with ID: b1" }] },
      tool_use_result: { backgroundTaskId: "b1" },
    });
    child.send({ type: "result", subtype: "success", is_error: false, result: "started it" });
    await turn;
    await nextTick();
    expect(events).toContainEqual(expect.objectContaining({
      type: "subagent.started",
      subagent: { id: "bash-bg", native: true, task: "Typecheck every package", background: true, kind: "shell" },
    }));
    expect(events.filter((event) => event.type === "subagent.completed")).toEqual([]);

    child.send({ type: "system", subtype: "task_notification", task_id: "b1", status: "failed", summary: "exit 2" });
    await nextTick();
    expect(events.filter((event) => event.type === "subagent.completed")).toEqual([
      expect.objectContaining({ subagent: expect.objectContaining({ id: "bash-bg", kind: "shell" }), outcome: "error" }),
    ]);

    await session.close();
  });

  it("keeps a background agent running until it reports back", async () => {
    const { child, session, events } = await startSession();

    const turn = session.prompt("audit in the background");
    child.send({
      type: "assistant",
      parent_tool_use_id: null,
      message: {
        content: [{
          type: "tool_use",
          id: "agent-bg",
          name: "Agent",
          input: { subagent_type: "general-purpose", description: "audit tests", prompt: "audit", run_in_background: true },
        }],
      },
    });
    // The tool result only says it launched; its text is internal metadata.
    child.send({
      type: "user",
      parent_tool_use_id: null,
      message: { content: [{ type: "tool_result", tool_use_id: "agent-bg", content: "Async agent launched successfully. agentId: a1" }] },
      tool_use_result: { isAsync: true, status: "async_launched", agentId: "a1", description: "audit tests" },
    });
    child.send({ type: "result", subtype: "success", is_error: false, result: "started it" });
    await turn;
    await nextTick();
    expect(events.filter((event) => event.type === "subagent.completed")).toEqual([]);
    expect(events).toContainEqual(expect.objectContaining({
      type: "subagent.started",
      subagent: expect.objectContaining({ id: "agent-bg", background: true }),
    }));

    child.send({ type: "system", subtype: "task_notification", task_id: "a1", status: "completed", summary: "3 gaps found" });
    await nextTick();
    expect(events.filter((event) => event.type === "subagent.completed")).toEqual([
      expect.objectContaining({
        subagent: expect.objectContaining({ id: "agent-bg", name: "general-purpose" }),
        outcome: "success",
        summary: "3 gaps found",
      }),
    ]);
    await session.close();
  });

  it("runs the turn Claude starts on its own when a background agent reports back", async () => {
    const { child, session, events } = await startSession();

    const turn = session.prompt("audit in the background");
    child.send({
      type: "assistant",
      parent_tool_use_id: null,
      message: {
        content: [{
          type: "tool_use",
          id: "agent-bg",
          name: "Agent",
          input: { subagent_type: "general-purpose", description: "audit tests", prompt: "audit", run_in_background: true },
        }],
      },
    });
    child.send({
      type: "user",
      parent_tool_use_id: null,
      message: { content: [{ type: "tool_result", tool_use_id: "agent-bg", content: "Async agent launched successfully. agentId: a1" }] },
      tool_use_result: { isAsync: true, status: "async_launched", agentId: "a1", description: "audit tests" },
    });
    child.send({ type: "result", subtype: "success", is_error: false, result: "started it" });
    const first = await turn;
    await nextTick();

    // Idle, the report arrives and the CLI answers it as a turn nobody prompted.
    child.send({ type: "system", subtype: "task_notification", task_id: "a1", status: "completed", summary: "3 gaps found" });
    child.send({ type: "system", subtype: "init", session_id: "native-1", model: "claude-opus" });
    child.send({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "The audit found 3 gaps." }] } });
    child.send({ type: "result", subtype: "success", is_error: false, result: "The audit found 3 gaps." });
    await nextTick();

    const started = events.filter((event) => event.type === "turn.started");
    expect(started).toHaveLength(2);
    const own = started[1]!.turnId;
    expect(own).not.toBe(first.turnId);
    expect(events).toContainEqual(expect.objectContaining({ type: "message.completed", text: "The audit found 3 gaps.", turnId: own }));
    expect(events.filter((event) => event.type === "turn.completed").map((event) => event.turnId)).toEqual([first.turnId, own]);
    await session.close();
  });

  it("shows the CLI's own error reply once, as the turn's failure", async () => {
    const { child, session, events } = await startSession();

    const turn = session.prompt("hello");
    child.send({
      type: "assistant",
      parent_tool_use_id: null,
      error: "authentication_failed",
      message: { content: [{ type: "text", text: "Invalid API key · Please run /login" }] },
    });
    child.send({ type: "result", subtype: "success", is_error: true, result: "Invalid API key · Please run /login" });
    await expect(turn).rejects.toThrow("Invalid API key");
    await nextTick();

    expect(events.filter((event) => event.type === "message.completed" || event.type === "notice")).toEqual([]);
    expect(events.filter((event) => event.type === "turn.failed")).toEqual([expect.objectContaining({
      error: { message: "Invalid API key · Please run /login", code: "authentication_failed" },
    })]);
    await session.close();
  });

  it("says when Claude retries, falls back to another model, or nears a usage limit", async () => {
    const { child, session, events } = await startSession();

    child.send({
      type: "system",
      subtype: "api_retry",
      attempt: 2,
      max_retries: 10,
      retry_delay_ms: 4_800,
      error_status: 529,
      error: "overloaded",
    });
    child.send({
      type: "system",
      subtype: "model_refusal_fallback",
      direction: "retry",
      scope: "session",
      original_model: "claude-fable-5",
      fallback_model: "claude-opus-4-7",
      request_id: null,
      api_refusal_category: null,
    });
    const resetsAt = Math.floor(Date.now() / 1_000) + 2 * 3_600;
    const warning = {
      type: "rate_limit_event",
      rate_limit_info: { status: "allowed_warning", rateLimitType: "five_hour", utilization: 0.82, resetsAt },
    };
    child.send(warning);
    // The same status again is not news.
    child.send(warning);
    await nextTick();

    expect(events.filter((event) => event.type === "notice")).toEqual([
      expect.objectContaining({
        level: "warning",
        message: "Claude's API is overloaded (529); retrying in 5s (attempt 2 of 10)",
        key: "claude-retry",
      }),
      expect.objectContaining({ level: "warning", message: "claude-fable-5 declined; claude-opus-4-7 answered instead" }),
      expect.objectContaining({ level: "warning", message: "82% of Claude's 5-hour limit used; it resets in 2h." }),
    ]);
    expect(events).toContainEqual(expect.objectContaining({ type: "model.changed", model: "claude-opus-4-7" }));
    expect(events.filter((event) => event.type === "limits.updated").at(-1)).toMatchObject({
      limits: [{ name: "five_hour", usedPercent: 82, windowMinutes: 300, resetsAt }],
    });
    await session.close();
  });

  it("reports an MCP server that doesn't connect once, until it works or has another problem", async () => {
    const { child, session, events } = await startSession({
      mcpServers: [{ name: "acme-docs", url: "https://mcp.example.test" }],
    });
    const init = async (status: string) => {
      child.send({ type: "system", subtype: "init", session_id: "s-1", mcp_servers: [
        { name: "acme-docs", status },
        // From the user's own Claude Code settings, which Claude Code reports itself.
        { name: "someone-elses", status },
      ] });
      await nextTick();
    };
    for (const status of ["pending", "needs-auth", "needs-auth", "failed", "connected", "connected", "needs-auth"]) await init(status);

    const seen: unknown[] = [];
    for (const event of events) {
      if (event.type === "notice") seen.push([event.message, event.mcp]);
      if (event.type === "mcp.connected") seen.push(event.server);
    }
    expect(seen).toEqual([
      ['MCP server "acme-docs" needs you to sign in', { server: "acme-docs", problem: "sign-in" }],
      ['MCP server "acme-docs" failed to start', { server: "acme-docs", problem: "failed" }],
      "acme-docs",
      ['MCP server "acme-docs" needs you to sign in', { server: "acme-docs", problem: "sign-in" }],
    ]);
    await session.close();
  });

  it("words a refusal fallback from the fields the CLI sends", async () => {
    const { child, session, events } = await startSession();
    const refusal = {
      type: "system",
      subtype: "model_refusal_fallback",
      trigger: "refusal",
      scope: "session",
      original_model: "claude-fable-5",
      fallback_model: "claude-opus-4-7",
      request_id: null,
    };
    child.send({ ...refusal, direction: "retry", api_refusal_explanation: "This looks like malware development." });
    child.send({ ...refusal, direction: "revert", api_refusal_explanation: null });
    await nextTick();

    expect(events.filter((event) => event.type === "notice").map((event) => event.type === "notice" && event.message))
      .toEqual(["This looks like malware development.", "Back on claude-fable-5"]);
    expect(events.filter((event) => event.type === "model.changed").map((event) => event.type === "model.changed" && event.model))
      .toEqual(["claude-opus-4-7", "claude-fable-5"]);
    await session.close();
  });

  it("says why a turn stopped at a limit, and offers to go on only where that helps", async () => {
    const { child, session } = await startSession();
    const full = session.prompt("huge");
    child.send({ type: "result", subtype: "success", is_error: true, terminal_reason: "prompt_too_long", result: "Prompt is too long" });
    const fullResult = await full;
    expect(fullResult).toEqual(expect.objectContaining({
      stopReason: "limit",
      stopDetail: "The context window is full. Compact the chat (/compact) or start a new one.",
    }));
    // "Continue" would only run into the full context again.
    expect(fullResult.stopContinuable).toBeUndefined();

    const capped = session.prompt("long job");
    child.send({ type: "result", subtype: "error_max_turns", is_error: true, result: "" });
    expect(await capped).toEqual(expect.objectContaining({
      stopReason: "limit",
      stopDetail: "Claude stopped at its maximum number of turns.",
      stopContinuable: true,
    }));
    await session.close();
  });

  it("never sends a prompt that was stopped before the CLI was ready for it", async () => {
    const child = new FakeClaudeProcess();
    const chunks: string[] = [];
    child.stdin.setEncoding("utf8");
    child.stdin.on("data", (chunk: string) => chunks.push(chunk));
    const session = new ClaudeSession(CLAUDE_CAPABILITIES, {}, child);
    await nextTick();
    const handshake = parseWrites(chunks)[0] as { request_id: string };

    // The CLI is still starting: the prompt waits for the handshake.
    const turn = session.prompt("long job");
    const interrupt = session.interrupt();
    await nextTick();
    const stop = parseWrites(chunks)[1] as { request_id: string; request: unknown };
    expect(stop.request).toEqual({ subtype: "interrupt" });
    child.send({ type: "control_response", response: { subtype: "success", request_id: stop.request_id, response: {} } });
    child.send({
      type: "control_response",
      response: { subtype: "success", request_id: handshake.request_id, response: { commands: [], models: [] } },
    });
    await interrupt;

    expect(await turn).toEqual(expect.objectContaining({ stopReason: "interrupted" }));
    expect(parseWrites(chunks).some((message) => (message as { type?: string }).type === "user")).toBe(false);
    await session.close();
  });

  it("fails a turn the CLI walked out of, even with exit code 0, and says why", async () => {
    const { child, session } = await startSession();
    const turn = session.prompt("hello");
    child.stderr.write("Error: settings.json is not valid JSON\n");
    await nextTick();
    child.emit("exit", 0, null);
    await expect(turn).rejects.toThrow("Claude Code exited before the turn finished: Error: settings.json is not valid JSON");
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

  it("reports each tool result as the tool's output, errors included", async () => {
    const { child, session, events } = await startSession();

    const turn = session.prompt("look around");
    const result = (id: string, content: unknown, extra: Record<string, unknown> = {}) =>
      child.send({
        type: "user",
        parent_tool_use_id: null,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, ...extra }] },
        ...(extra["tool_use_result"] !== undefined ? { tool_use_result: extra["tool_use_result"] } : {}),
      });
    result("bash-1", "a.ts\nb.ts", { tool_use_result: { stdout: "a.ts\nb.ts", stderr: "" } });
    result("read-1", [{ type: "text", text: "line one" }, { type: "image", source: {} }]);
    result("bash-2", "", { tool_use_result: { stdout: "", stderr: "boom" } });
    result("bash-3", "Exit code 1\nnope", { is_error: true });
    child.send({ type: "result", subtype: "success", is_error: false, result: "done" });
    await turn;
    await nextTick();

    const outputs = events.filter((event) => event.type === "tool.output");
    expect(outputs.map((event) => [event.toolId, event.chunk])).toEqual([
      ["bash-1", "a.ts\nb.ts"],
      ["read-1", "line one\n[image]"],
      ["bash-2", "boom"],
      ["bash-3", "Exit code 1\nnope"],
    ]);
    // The output lands before the tool settles, so a timeline can show it as soon as the row stops.
    const order = events.map((event) => `${event.type}:${"toolId" in event ? event.toolId : ""}`);
    expect(order.indexOf("tool.output:bash-3")).toBeLessThan(order.indexOf("tool.completed:bash-3"));

    await session.close();
  });

  it("proposes edits as whole hunks and reports the patch that landed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "klein-claude-edit-"));
    writeFileSync(join(dir, "old.txt"), "before\n");
    const { child, session, events } = await startSession({ cwd: dir });

    const turn = session.prompt("edit things");
    const ask = (id: string, tool: string, input: Record<string, unknown>) =>
      child.send({
        type: "control_request",
        request_id: id,
        request: { subtype: "can_use_tool", tool_name: tool, input, tool_use_id: `${id}-tool` },
      });
    ask("p-edit", "Edit", { file_path: "a.ts", old_string: "one\ntwo", new_string: "one\n2\nthree" });
    ask("p-new", "Write", { file_path: "new.txt", content: "hello\nworld\n" });
    ask("p-old", "Write", { file_path: "old.txt", content: "after" });
    ask("p-empty", "Write", { file_path: "__init__.py", content: "" });
    await nextTick();

    const proposed = events.flatMap((event) =>
      event.type === "permission.requested" ? (event.request.changes ?? []) : []);
    expect(proposed).toEqual([
      { path: "a.ts", kind: "modify", diff: "--- a.ts\n+++ a.ts\n@@ -1,2 +1,3 @@\n-one\n-two\n+one\n+2\n+three" },
      { path: "new.txt", kind: "create", diff: "--- /dev/null\n+++ new.txt\n@@ -0,0 +1,2 @@\n+hello\n+world" },
      { path: "old.txt", kind: "modify", diff: "--- old.txt\n+++ old.txt\n@@ -1,1 +1,1 @@\n-before\n+after" },
      { path: "__init__.py", kind: "create", diff: "--- /dev/null\n+++ __init__.py" },
    ]);

    child.send({
      type: "assistant",
      parent_tool_use_id: null,
      message: {
        content: [{
          type: "tool_use",
          id: "edit-1",
          name: "Edit",
          input: { file_path: "a.ts", old_string: "two", new_string: "2" },
        }],
      },
    });
    child.send({
      type: "user",
      parent_tool_use_id: null,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "edit-1", content: "ok" }] },
      tool_use_result: {
        filePath: "a.ts",
        structuredPatch: [{ oldStart: 40, oldLines: 3, newStart: 40, newLines: 3, lines: [" one", "-two", "+2", " three"] }],
      },
    });
    child.send({
      type: "assistant",
      parent_tool_use_id: null,
      message: {
        content: [{
          type: "tool_use",
          id: "edit-2",
          name: "Edit",
          input: { file_path: "a.ts", old_string: "gone", new_string: "here" },
        }],
      },
    });
    child.send({
      type: "user",
      parent_tool_use_id: null,
      message: {
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: "edit-2",
          is_error: true,
          content: "<tool_use_error>String to replace not found in file.</tool_use_error>",
        }],
      },
    });
    child.send({ type: "result", subtype: "success", is_error: false, result: "done" });
    await turn;
    await nextTick();

    expect(events.find((event) => event.type === "tool.output" && event.toolId === "edit-2")).toMatchObject({
      chunk: "String to replace not found in file.",
    });
    const landed = events.flatMap((event) => (event.type === "file.changed" ? event.changes : []));
    expect(landed).toEqual([
      { path: "a.ts", kind: "modify", diff: "--- a.ts\n+++ a.ts\n@@ -40,3 +40,3 @@\n one\n-two\n+2\n three" },
    ]);

    await session.close();
    rmSync(dir, { recursive: true, force: true });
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

  it("allows what Claude Code still asks about in bypass mode when full-auto, but not its questions", async () => {
    const { child, session, written } = await startSession({ permissionMode: "full-auto" });

    const turn = session.prompt("go");
    // A bypass-immune check: Claude Code asks even under bypassPermissions.
    child.send({
      type: "control_request",
      request_id: "bypass-1",
      request: {
        subtype: "can_use_tool",
        tool_name: "Bash",
        tool_use_id: "bash-1",
        input: { command: "cd /tmp/x && rm -f m1/*" },
        decision_reason: "Dangerous rm operation on 'm1/*': Claude Code can't follow the directory changes in this command",
        decision_reason_type: "subcommandResults",
        classifier_approvable: false,
      },
    });
    child.send({
      type: "control_request",
      request_id: "question-1",
      request: {
        subtype: "can_use_tool",
        tool_name: "AskUserQuestion",
        tool_use_id: "ask-1",
        input: { questions: [{ question: "Which?", header: "Pick", options: [{ label: "A" }, { label: "B" }], multiSelect: false }] },
      },
    });
    await nextTick();

    expect(written()).toContainEqual(expect.objectContaining({
      type: "control_response",
      response: expect.objectContaining({
        request_id: "bypass-1",
        response: expect.objectContaining({ behavior: "allow", updatedInput: { command: "cd /tmp/x && rm -f m1/*" } }),
      }),
    }));
    expect(written()).not.toContainEqual(expect.objectContaining({
      type: "control_response",
      response: expect.objectContaining({ request_id: "question-1" }),
    }));

    child.send({ type: "result", subtype: "success", is_error: false, result: "done" });
    await turn;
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
    // Leaving plan mode is the user's call even when read-only: the card waits.
    expect(written()).not.toContainEqual(expect.objectContaining({
      type: "control_response",
      response: expect.objectContaining({ request_id: "plan-permission-1" }),
    }));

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
        title: "Ready to leave plan mode?",
        requiresUserInteraction: true,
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

  it("settles a permission request the CLI cancels, and answers nothing for it", async () => {
    const { child, session, written, events } = await startSession();

    const turn = session.prompt("run it");
    child.send({
      type: "control_request",
      request_id: "cancel-1",
      request: { subtype: "can_use_tool", tool_name: "Bash", tool_use_id: "bash-1", input: { command: "make" } },
    });
    await nextTick();
    // Stop: the CLI withdraws the prompt it was blocked on.
    child.send({ type: "control_cancel_request", request_id: "cancel-1" });
    await nextTick();

    expect(events).toContainEqual(expect.objectContaining({
      type: "permission.resolved",
      requestId: "cancel-1",
      behavior: "canceled",
      turnId: turn.turnId,
    }));
    await expect(session.respond("cancel-1", { behavior: "allow" })).rejects.toThrow(/no pending/);
    expect(written()).not.toContainEqual(expect.objectContaining({ type: "control_response" }));

    child.send({ type: "result", subtype: "success", is_error: false, result: "" });
    await turn;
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

  it("clears an applied effort when a turn goes back to Auto", async () => {
    const cli = settingsCli(() => "high");
    const { child, session } = await startSession({}, "success", cli.attach);
    const run = async (effort: "high" | null) => {
      const before = cli.flags.length;
      const turn = session.prompt("go", { reasoningEffort: effort });
      await nextTick();
      await nextTick();
      child.send({ type: "result", subtype: "success", is_error: false, result: "ok" });
      await turn;
      return cli.flags.slice(before);
    };

    // Nothing applied yet: Auto sends nothing.
    expect(await run(null)).toEqual([]);
    expect(await run("high")).toEqual([{ effortLevel: "high", env: { CLAUDE_CODE_SUBAGENT_EFFORT: "high" } }]);
    expect(await run(null)).toEqual([{ effortLevel: null, env: { CLAUDE_CODE_SUBAGENT_EFFORT: null } }]);
    expect(await run(null)).toEqual([]);
    await session.close();
  });

  it("keeps subagents at the session's own effort, not the one it was given", async () => {
    // The CLI hands the session's effort to every subagent that names none.
    const own: Record<string, string> = { opus: "high", sonnet: "medium" };
    const cli = settingsCli((model) => own[model ?? "opus"]);
    const { child, session } = await startSession({ model: "opus", reasoningEffort: "max" }, "success", cli.attach);
    await nextTick();
    await nextTick();
    // Read before ours goes on, then held there.
    expect(cli.requests).toEqual(["initialize", "get_settings", "apply_flag_settings"]);
    expect(cli.flags).toEqual([{ effortLevel: "max", env: { CLAUDE_CODE_SUBAGENT_EFFORT: "high" } }]);

    const run = async (options: { model?: string; reasoningEffort: "low" | "max" }) => {
      const before = cli.flags.length;
      const turn = session.prompt("go", options);
      for (let tick = 0; tick < 8; tick += 1) await nextTick();
      child.send({ type: "result", subtype: "success", is_error: false, result: "ok" });
      await turn;
      return cli.flags.slice(before);
    };
    // Another level for the session leaves subagents where they are, without asking again.
    expect(await run({ model: "opus", reasoningEffort: "low" })).toEqual([{ effortLevel: "low" }]);
    expect(cli.requests.filter((subtype) => subtype === "get_settings")).toHaveLength(1);
    // Another model has its own level: ours comes off to read it, and the turn's goes on.
    expect(await run({ model: "sonnet", reasoningEffort: "max" })).toEqual([
      { effortLevel: null, env: { CLAUDE_CODE_SUBAGENT_EFFORT: null } },
      { effortLevel: "low", env: { CLAUDE_CODE_SUBAGENT_EFFORT: "medium" } },
      { effortLevel: "max" },
    ]);
    expect(cli.applied()).toEqual({ effortLevel: "max", env: { CLAUDE_CODE_SUBAGENT_EFFORT: "medium" } });
    await session.close();
  });

  it("still applies an effort when the CLI can't say its own", async () => {
    const cli = settingsCli(() => undefined, { getSettings: "error" });
    const { session } = await startSession({ reasoningEffort: "max" }, "success", cli.attach);
    await nextTick();
    await nextTick();
    expect(cli.flags).toEqual([{ effortLevel: "max" }]);
    await session.close();
  });

  it("keeps a chat-scoped allow out of the project's settings files", async () => {
    const { child, session, written } = await startSession();

    child.send({
      type: "control_request",
      request_id: "bash-1",
      request: {
        subtype: "can_use_tool",
        tool_name: "Bash",
        tool_use_id: "bash-tool-1",
        input: { command: "npm test" },
        permission_suggestions: [
          { type: "addRules", behavior: "allow", destination: "localSettings", rules: [{ toolName: "Bash", ruleContent: "npm test:*" }] },
        ],
      },
    });
    await nextTick();
    const resolved = new Promise((resolve) => session.on("permission.resolved", resolve));
    await session.respond("bash-1", { behavior: "allow", scope: "session" });
    expect(written()).toContainEqual(expect.objectContaining({
      response: expect.objectContaining({
        request_id: "bash-1",
        response: expect.objectContaining({
          updatedPermissions: [
            { type: "addRules", behavior: "allow", destination: "session", rules: [{ toolName: "Bash", ruleContent: "npm test:*" }] },
          ],
        }),
      }),
    }));
    expect(await resolved).toMatchObject({ requestId: "bash-1", behavior: "allow", scope: "session" });
    await session.close();
  });

  it("asks AskUserQuestion's questions and answers with the picks, even when read-only", async () => {
    const { child, session, written, events } = await startSession({ permissionMode: "read-only" });
    const input = {
      questions: [
        {
          question: "Which database?",
          header: "Database",
          multiSelect: false,
          options: [{ label: "Postgres", description: "Relational" }, { label: "SQLite" }],
        },
        { question: "Which extras?", header: "Extras", multiSelect: true, options: [{ label: "Auth" }, { label: "Billing" }] },
      ],
    };
    child.send({
      type: "control_request",
      request_id: "ask-1",
      request: {
        subtype: "can_use_tool",
        tool_name: "AskUserQuestion",
        tool_use_id: "ask-tool-1",
        input,
        requires_user_interaction: true,
      },
    });
    await nextTick();
    expect(events).toContainEqual(expect.objectContaining({
      type: "permission.requested",
      request: expect.objectContaining({
        kind: "question",
        title: "Claude has some questions",
        requiresUserInteraction: true,
        questions: [
          {
            id: "Which database?",
            header: "Database",
            question: "Which database?",
            options: [{ label: "Postgres", description: "Relational" }, { label: "SQLite" }],
            allowOther: true,
          },
          {
            id: "Which extras?",
            header: "Extras",
            question: "Which extras?",
            options: [{ label: "Auth" }, { label: "Billing" }],
            multiSelect: true,
            allowOther: true,
          },
        ],
      }),
    }));
    // Read-only denies tools, not questions: nothing was answered on the user's behalf.
    expect(written().some((message) => JSON.stringify(message).includes("ask-1"))).toBe(false);

    await session.respond("ask-1", {
      behavior: "allow",
      answers: { "Which database?": ["SQLite"], "Which extras?": ["Auth", "Billing"] },
    });
    expect(written()).toContainEqual({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "ask-1",
        response: {
          behavior: "allow",
          updatedInput: { ...input, answers: { "Which database?": "SQLite", "Which extras?": "Auth, Billing" } },
          decisionClassification: "user_temporary",
          toolUseID: "ask-tool-1",
        },
      },
    });
    await session.close();
  });

  it("shows what a non-shell tool is about to touch", async () => {
    const { child, events, session } = await startSession();
    const request = (id: string, tool_name: string, input: Record<string, unknown>, extra = {}) =>
      child.send({
        type: "control_request",
        request_id: id,
        request: { subtype: "can_use_tool", tool_name, tool_use_id: `${id}-tool`, input, ...extra },
      });
    request("fetch", "WebFetch", { url: "https://example.com", prompt: "summarize" });
    request("read", "Read", { file_path: "/etc/hosts" }, { blocked_path: "/etc" });
    request("mcp", "mcp__docs__search", { q: "x".repeat(400) });
    await nextTick();
    const details = new Map(events.flatMap((event) =>
      event.type === "permission.requested" ? [[event.request.id, event.request.detail]] : []));
    expect(details.get("fetch")).toBe("https://example.com");
    expect(details.get("read")).toBe("/etc");
    expect(details.get("mcp")).toMatch(/^\{"q":"x+…$/);
    expect(details.get("mcp")?.length).toBe(300);
    await session.close();
  });

  it("reports the CLI's own mode changes in Klein's names", async () => {
    const { child, events, session } = await startSession();
    child.send({ type: "system", subtype: "status", permissionMode: "acceptEdits" });
    child.send({ type: "system", subtype: "status", permissionMode: "dontAsk" });
    await nextTick();
    expect(events.filter((event) => event.type === "mode.changed")).toEqual([
      expect.objectContaining({ mode: "accept-edits" }),
    ]);
    await session.close();
  });

  it("leaves ExitPlanMode to the user after Claude enters plan mode on its own", async () => {
    const { child, events, session, written } = await startSession();
    const turn = session.prompt("plan first");
    // EnterPlanMode: the CLI switches itself to plan, which Klein reads as read-only.
    child.send({ type: "system", subtype: "status", permissionMode: "plan" });
    child.send({
      type: "control_request",
      request_id: "exit-plan-1",
      request: { subtype: "can_use_tool", tool_name: "ExitPlanMode", tool_use_id: "exit-1", input: { plan: "1. Do it" } },
    });
    await nextTick();
    expect(events).toContainEqual(expect.objectContaining({ type: "mode.changed", mode: "read-only" }));
    expect(events).toContainEqual(expect.objectContaining({
      type: "permission.requested",
      request: expect.objectContaining({ id: "exit-plan-1", requiresUserInteraction: true }),
    }));
    expect(written()).not.toContainEqual(expect.objectContaining({
      type: "control_response",
      response: expect.objectContaining({ request_id: "exit-plan-1" }),
    }));

    await session.respond("exit-plan-1", { behavior: "allow" });
    expect(written()).toContainEqual(expect.objectContaining({
      type: "control_response",
      response: expect.objectContaining({
        request_id: "exit-plan-1",
        response: expect.objectContaining({ behavior: "allow" }),
      }),
    }));
    child.send({ type: "result", subtype: "success", is_error: false, result: "done" });
    await turn;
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
    // The CLI still tells the model about the denial, with the same text.
    child.send({
      type: "user",
      parent_tool_use_id: null,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "bash-9", content: "denied by rule", is_error: true }],
      },
    });
    await nextTick();

    expect(unknown).toHaveLength(nativeMessages.length);
    for (const event of unknown) expect(event.raw).toBeDefined();
    expect(events.filter((event) => event.type === "notice")).toEqual([expect.objectContaining({
      level: "warning",
      message: "Nearing Claude's usage limit.",
    })]);
    // Auto-denials never reach the permission callback; they close the tool instead.
    expect(events).toContainEqual(expect.objectContaining({
      type: "tool.completed",
      toolId: "bash-9",
      outcome: "error",
      result: "denied by rule",
    }));
    // The denial is the tool's output once, not again from the tool_result.
    expect(events.filter((event) => event.type === "tool.output" && event.toolId === "bash-9")).toEqual([
      expect.objectContaining({ chunk: "denied by rule" }),
    ]);

    await session.close();
  });
});

/** Real stream-json stdout recorded from Claude Code 2.1.283 (Write in ask mode). */
describe("Claude recorded 2.1.283 stream", () => {
  const messages = readFileSync(
    new URL("../../test/fixtures/claude-2.1.283-write-file.jsonl", import.meta.url),
    "utf8",
  ).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);

  it("normalizes a real permissioned Write turn end to end", async () => {
    const asked: string[] = [];
    const { child, session, written, events } = await startSession({
      permissionMode: "ask",
      onPermissionRequest: async (request) => {
        asked.push(request.kind);
        return { behavior: "allow" };
      },
    });
    const turn = session.prompt("Use the Write tool to create ok.txt containing ok. Then reply with just: done");
    await nextTick();
    for (const message of messages) {
      child.send(message);
      await nextTick();
    }
    const result = await turn;

    expect(asked).toEqual(["file_edit"]);
    const decision = written().find((frame) =>
      (frame as { type?: string }).type === "control_response") as
      { response: { response: { behavior: string } } } | undefined;
    expect(decision?.response.response.behavior).toBe("allow");
    expect(result.text).toBe("done");
    expect(result.stopReason).toBe("completed");
    expect(result.filesChanged).toEqual([
      {
        path: expect.stringMatching(/\/ok\.txt$/),
        kind: "create",
        diff: expect.stringMatching(/^--- \/dev\/null\n\+\+\+ .*\/ok\.txt\n@@ -0,0 \+1,1 @@\n\+ok$/),
      },
    ]);
    expect(result.usage?.costUSD).toBeGreaterThan(0);
    expect(events.find((event) => event.type === "session.started")).toMatchObject({
      model: "claude-opus-5-5",
      mode: "ask",
    });
    expect(events.some((event) => event.type === "tool.started" && event.tool.name === "Write")).toBe(true);
    await session.close();
  });
});

/**
 * A CLI's side of the settings control requests: get_settings reports the
 * applied effort (ours, else the model's own), apply_flag_settings merges.
 */
function settingsCli(
  own: (model: string | undefined) => string | undefined,
  options: { getSettings?: "error" } = {},
) {
  const requests: string[] = [];
  const flags: Array<Record<string, unknown>> = [];
  let model: string | undefined;
  let merged: Record<string, unknown> = {};
  return {
    requests,
    flags,
    applied: () => merged,
    attach(child: FakeClaudeProcess): void {
      let buffer = "";
      child.stdin.on("data", (chunk: string) => {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines.filter(Boolean)) {
          const frame = JSON.parse(line) as { type?: string; request_id?: string; request?: Record<string, unknown> };
          if (frame.type !== "control_request" || frame.request === undefined) continue;
          const subtype = String(frame.request["subtype"]);
          requests.push(subtype);
          const reply = (response: unknown) => child.send({
            type: "control_response",
            response: { subtype: "success", request_id: frame.request_id, response },
          });
          if (subtype === "set_model") {
            model = String(frame.request["model"]);
            reply({});
          } else if (subtype === "get_settings") {
            if (options.getSettings === "error") {
              child.send({ type: "control_response", response: { subtype: "error", request_id: frame.request_id, error: "unknown" } });
              continue;
            }
            const effort = typeof merged["effortLevel"] === "string" ? merged["effortLevel"] : own(model);
            reply({ applied: { effort } });
          } else if (subtype === "apply_flag_settings") {
            const settings = frame.request["settings"] as Record<string, unknown>;
            flags.push(settings);
            const env = { ...(merged["env"] as Record<string, unknown> | undefined), ...(settings["env"] as Record<string, unknown> | undefined) };
            merged = { ...merged, ...settings };
            for (const key of Object.keys(env)) if (env[key] === null) delete env[key];
            if (Object.keys(env).length > 0) merged["env"] = env;
            else delete merged["env"];
            if (merged["effortLevel"] === null) delete merged["effortLevel"];
            reply({});
          }
        }
      });
    },
  };
}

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
