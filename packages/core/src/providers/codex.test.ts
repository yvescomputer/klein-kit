import { describe, expect, it } from "vitest";
import type { AgentEvent } from "../types/events.js";
import type { PermissionMode } from "../types/permissions.js";
import { createCodexAdapter } from "./codex.js";
import type {
  CodexRequestId,
  CodexRpcConnection,
  CodexRpcMessage,
} from "./codex/protocol.js";
import { CodexSession, parseCodexModels } from "./codex/session.js";

class FakeConnection implements CodexRpcConnection {
  readonly requests: Array<{ method: string; params: unknown }> = [];
  readonly notifications: Array<{ method: string; params?: unknown }> = [];
  readonly responses: Array<{ id: CodexRequestId; result: unknown }> = [];
  readonly responseErrors: Array<{ id: CodexRequestId; code: number; message: string; data?: unknown }> = [];
  readonly #messageListeners = new Set<(message: CodexRpcMessage) => void>();
  readonly #invalidListeners = new Set<(line: string) => void>();
  readonly #exitListeners = new Set<(error?: string) => void>();
  closed = false;
  #turnStartGate: Promise<void> | undefined;
  modelListResponse: (params: unknown) => unknown = () => ({ data: [], nextCursor: null });

  async request(method: string, params: unknown): Promise<unknown> {
    this.requests.push({ method, params });
    if (method === "initialize") {
      return { userAgent: "klein-kit/0.146.0", codexHome: "/tmp/codex", platformFamily: "unix", platformOs: "linux" };
    }
    if (method === "thread/start" || method === "thread/resume") {
      const request = asObject(params);
      return {
        thread: { id: method === "thread/resume" ? request["threadId"] : "thread-native-1" },
        model: request["model"] ?? "gpt-test",
      };
    }
    if (method === "turn/start") {
      await this.#turnStartGate;
      return { turn: { id: "turn-native-1", status: "inProgress", items: [] } };
    }
    if (method === "model/list") return this.modelListResponse(params);
    return {};
  }

  /** Hold turn/start open so a test can act while the native turn id is unknown. */
  gateTurnStart(): () => void {
    let release = (): void => undefined;
    this.#turnStartGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return release;
  }

  notify(method: string, params?: unknown): void {
    this.notifications.push(params === undefined ? { method } : { method, params });
  }

  respond(id: CodexRequestId, result: unknown): void {
    this.responses.push({ id, result });
  }

  respondError(id: CodexRequestId, code: number, message: string, data?: unknown): void {
    this.responseErrors.push(data === undefined
      ? { id, code, message }
      : { id, code, message, data });
  }

  onMessage(listener: (message: CodexRpcMessage) => void): () => void {
    this.#messageListeners.add(listener);
    return () => this.#messageListeners.delete(listener);
  }

  onInvalidMessage(listener: (line: string) => void): () => void {
    this.#invalidListeners.add(listener);
    return () => this.#invalidListeners.delete(listener);
  }

  onExit(listener: (error?: string) => void): () => void {
    this.#exitListeners.add(listener);
    return () => this.#exitListeners.delete(listener);
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  emit(message: CodexRpcMessage): void {
    for (const listener of this.#messageListeners) listener(message);
  }

  emitInvalid(line: string): void {
    for (const listener of this.#invalidListeners) listener(line);
  }

  exit(error?: string): void {
    for (const listener of this.#exitListeners) listener(error);
  }
}

describe("Codex App Server adapter", () => {
  it("normalizes model/list metadata", () => {
    expect(parseCodexModels({ data: [{
      id: "gpt-5.6-sol",
      model: "gpt-5.6-sol",
      displayName: "GPT-5.6-Sol",
      description: "Frontier model",
      isDefault: true,
      hidden: false,
      inputModalities: ["text", "image"],
      supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "max" }],
    }] })).toEqual([{
      id: "gpt-5.6-sol",
      displayName: "GPT-5.6-Sol",
      description: "Frontier model",
      isDefault: true,
      reasoningEfforts: ["low", "max"],
      supportsImages: true,
    }]);
    expect(() => parseCodexModels({ models: [] })).toThrow(/include data/);
  });

  it("follows model/list pagination and rejects repeated cursors", async () => {
    const connection = new FakeConnection();
    connection.modelListResponse = (params) =>
      asObject(params)["cursor"] === "page-2"
        ? {
            data: [{ model: "gpt-second", displayName: "GPT Second" }],
            nextCursor: null,
          }
        : {
            data: [{ model: "gpt-first", displayName: "GPT First" }],
            nextCursor: "page-2",
          };
    const session = new CodexSession(createCodexAdapter().capabilities, {}, connection);

    await expect(session.listModels()).resolves.toEqual([
      { id: "gpt-first", displayName: "GPT First" },
      { id: "gpt-second", displayName: "GPT Second" },
    ]);
    expect(connection.requests.filter((request) => request.method === "model/list"))
      .toEqual([
        { method: "model/list", params: {} },
        { method: "model/list", params: { cursor: "page-2" } },
      ]);

    connection.modelListResponse = () => ({ data: [], nextCursor: "same" });
    await expect(session.listModels()).rejects.toThrow(/repeated a pagination cursor/);
    await session.close();
  });

  it("performs initialize and resumes a native thread with all session overrides", async () => {
    const connection = new FakeConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, {
      cwd: "/work/project",
      model: "gpt-codex",
      reasoningEffort: "high",
      permissionMode: "full-auto",
      systemPrompt: "Keep changes focused.",
      mcpServers: [{
        name: "local-tools",
        command: "node",
        args: ["server.js"],
        env: { MODE: "test" },
      }],
    }, connection);

    await session.initialize("thread-resume-7");

    expect(connection.requests[0]).toEqual({
      method: "initialize",
      params: {
        clientInfo: { name: "klein-kit", title: "Klein Kit", version: "0.1.0" },
        capabilities: { experimentalApi: true, requestAttestation: false },
      },
    });
    expect(connection.notifications).toEqual([{ method: "initialized" }]);
    expect(connection.requests[1]).toEqual({
      method: "thread/resume",
      params: {
        threadId: "thread-resume-7",
        cwd: "/work/project",
        model: "gpt-codex",
        approvalPolicy: "never",
        sandbox: "danger-full-access",
        developerInstructions: "Keep changes focused.",
        config: {
          model_reasoning_effort: "high",
          mcp_servers: {
            "local-tools": {
              command: "node",
              args: ["server.js"],
              env: { MODE: "test" },
            },
          },
        },
      },
    });
    expect(session.nativeSessionId).toBe("thread-resume-7");
    expect(session.raw()).toBe(connection);
    await session.close();
  });

  it.each<[PermissionMode, string, string, string]>([
    ["read-only", "on-request", "read-only", "readOnly"],
    ["ask", "on-request", "workspace-write", "workspaceWrite"],
    ["accept-edits", "on-request", "workspace-write", "workspaceWrite"],
    ["full-auto", "never", "danger-full-access", "dangerFullAccess"],
  ])("maps %s to Codex approval and sandbox policy", async (mode, approvalPolicy, sandbox, policyType) => {
    const connection = new FakeConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, {
      cwd: "/work/project",
      permissionMode: mode,
    }, connection);

    await session.initialize();
    const params = asObject(connection.requests[1]?.params);
    expect(params["approvalPolicy"]).toBe(approvalPolicy);
    expect(params["sandbox"]).toBe(sandbox);

    const turn = session.prompt("check policy");
    await requestMade(connection, "turn/start");
    const turnParams = asObject(connection.requests.find((call) => call.method === "turn/start")?.params);
    expect(turnParams["approvalPolicy"]).toBe(approvalPolicy);
    expect(asObject(turnParams["sandboxPolicy"])["type"]).toBe(policyType);
    connection.emit(completedTurn());
    await turn;
    await session.close();
  });

  it("translates streaming fixtures and assembles the final turn result", async () => {
    const connection = new FakeConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, {
      cwd: "/work/project",
      permissionMode: "ask",
    }, connection);
    await session.initialize();

    const turn = session.prompt([
      { type: "text", text: "Inspect and update the file" },
      { type: "file", path: "/work/project/src/main.ts" },
      { type: "image", path: "/work/project/screenshot.png" },
    ], { model: "gpt-turn", reasoningEffort: "high" });
    const events: AgentEvent[] = [];
    const collecting = (async () => {
      for await (const event of turn) events.push(event);
    })();
    await requestMade(connection, "turn/start");

    const nativeMessages: CodexRpcMessage[] = [
      notification("turn/started", { threadId: "thread-native-1", turn: { id: "turn-native-1", status: "inProgress" } }),
      notification("item/reasoning/summaryTextDelta", { threadId: "thread-native-1", turnId: "turn-native-1", itemId: "reason-1", delta: "Checking", summaryIndex: 0 }),
      notification("turn/plan/updated", {
        threadId: "thread-native-1",
        turnId: "turn-native-1",
        explanation: null,
        plan: [{ step: "Inspect", status: "inProgress" }, { step: "Edit", status: "pending" }],
      }),
      notification("item/started", {
        threadId: "thread-native-1",
        turnId: "turn-native-1",
        item: { type: "commandExecution", id: "cmd-1", command: "ls src", cwd: "/work/project", status: "inProgress" },
      }),
      notification("item/commandExecution/outputDelta", { threadId: "thread-native-1", turnId: "turn-native-1", itemId: "cmd-1", delta: "main.ts\n" }),
      notification("item/completed", {
        threadId: "thread-native-1",
        turnId: "turn-native-1",
        item: { type: "commandExecution", id: "cmd-1", command: "ls src", cwd: "/work/project", status: "completed", aggregatedOutput: "main.ts\n", exitCode: 0 },
      }),
      notification("item/started", {
        threadId: "thread-native-1",
        turnId: "turn-native-1",
        item: { type: "fileChange", id: "patch-1", status: "inProgress", changes: [] },
      }),
      notification("item/fileChange/patchUpdated", {
        threadId: "thread-native-1",
        turnId: "turn-native-1",
        itemId: "patch-1",
        changes: [{ path: "src/main.ts", kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-old\n+new" }],
      }),
      notification("item/completed", {
        threadId: "thread-native-1",
        turnId: "turn-native-1",
        item: {
          type: "fileChange",
          id: "patch-1",
          status: "completed",
          changes: [{ path: "src/main.ts", kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-old\n+new" }],
        },
      }),
      notification("item/started", {
        threadId: "thread-native-1",
        turnId: "turn-native-1",
        item: { type: "mcpToolCall", id: "mcp-1", server: "docs", tool: "lookup", status: "inProgress", arguments: { q: "x" } },
      }),
      notification("item/mcpToolCall/progress", { threadId: "thread-native-1", turnId: "turn-native-1", itemId: "mcp-1", message: "Searching" }),
      notification("item/completed", {
        threadId: "thread-native-1",
        turnId: "turn-native-1",
        item: { type: "mcpToolCall", id: "mcp-1", server: "docs", tool: "lookup", status: "completed", arguments: { q: "x" }, result: { content: [{ type: "text", text: "found" }], structuredContent: null, _meta: null } },
      }),
      notification("item/started", {
        threadId: "thread-native-1",
        turnId: "turn-native-1",
        item: { type: "webSearch", id: "web-1", query: "codex protocol", action: { type: "search", query: "codex protocol", queries: null }, results: null },
      }),
      notification("item/completed", {
        threadId: "thread-native-1",
        turnId: "turn-native-1",
        item: { type: "webSearch", id: "web-1", query: "codex protocol", action: { type: "search", query: "codex protocol", queries: null }, results: [{ title: "Result" }] },
      }),
      notification("thread/tokenUsage/updated", {
        threadId: "thread-native-1",
        turnId: "turn-native-1",
        tokenUsage: {
          total: { totalTokens: 120, inputTokens: 80, cachedInputTokens: 20, cacheWriteInputTokens: 0, outputTokens: 40, reasoningOutputTokens: 10 },
          last: { totalTokens: 50, inputTokens: 30, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 20, reasoningOutputTokens: 5 },
          modelContextWindow: 200_000,
        },
      }),
      notification("item/agentMessage/delta", { threadId: "thread-native-1", turnId: "turn-native-1", itemId: "msg-1", delta: "Done" }),
      notification("item/completed", {
        threadId: "thread-native-1",
        turnId: "turn-native-1",
        item: { type: "agentMessage", id: "msg-1", text: "Done successfully.", phase: "final_answer", memoryCitation: null },
      }),
      notification("skills/changed", { changed: true }),
      completedTurn(),
    ];
    for (const message of nativeMessages) connection.emit(message);

    const result = await turn;
    await collecting;

    expect(asObject(connection.requests.find((call) => call.method === "turn/start")?.params)).toMatchObject({
      threadId: "thread-native-1",
      model: "gpt-turn",
      effort: "high",
      input: [
        { type: "text", text: "Inspect and update the file", text_elements: [] },
        { type: "mention", name: "main.ts", path: "/work/project/src/main.ts" },
        { type: "localImage", path: "/work/project/screenshot.png" },
      ],
    });
    expect(events.some((event) => event.type === "reasoning.delta" && event.text === "Checking")).toBe(true);
    expect(events.find((event) => event.type === "checklist.updated")).toMatchObject({
      source: "plan",
      items: [{ text: "Inspect", status: "in_progress" }, { text: "Edit", status: "pending" }],
    });
    expect(events.filter((event) => event.type === "tool.started").map((event) => event.tool.kind)).toEqual([
      "shell", "file_edit", "mcp", "web",
    ]);
    expect(events.some((event) => event.type === "tool.output" && event.toolId === "cmd-1" && event.chunk === "main.ts\n")).toBe(true);
    expect(events.some((event) => event.type === "unknown" && event.nativeType === "skills/changed" && event.raw === nativeMessages.at(-2))).toBe(true);
    expect(result).toMatchObject({
      text: "Done successfully.",
      stopReason: "completed",
      filesChanged: [{ path: "src/main.ts", kind: "modify", diff: "@@ -1 +1 @@\n-old\n+new" }],
      usage: {
        inputTokens: 80,
        outputTokens: 40,
        cachedInputTokens: 20,
        reasoningTokens: 10,
        contextUsed: 120,
        contextWindow: 200_000,
      },
    });
    expect(result.raw).toBe(nativeMessages.at(-1));
    await session.close();
  });

  it("round-trips command and patch approvals using the native request id", async () => {
    const connection = new FakeConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, {
      cwd: "/work/project",
      permissionMode: "ask",
    }, connection);
    await session.initialize();
    const permissions: AgentEvent[] = [];
    session.on("permission.requested", (event) => permissions.push(event));
    session.on("permission.resolved", (event) => permissions.push(event));

    connection.emit(notification("item/fileChange/patchUpdated", {
      threadId: "thread-native-1",
      turnId: "turn-native-1",
      itemId: "patch-approval",
      changes: [{ path: "src/a.ts", kind: { type: "add" }, diff: "+export {}" }],
    }));
    connection.emit({
      id: 101,
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "thread-native-1",
        turnId: "turn-native-1",
        itemId: "cmd-approval",
        approvalId: "approval-uuid",
        command: "npm test",
        cwd: "/work/project",
        reason: "Run tests",
        availableDecisions: ["accept", "acceptForSession", "decline", "cancel"],
      },
    });
    connection.emit({
      id: 102,
      method: "item/fileChange/requestApproval",
      params: {
        threadId: "thread-native-1",
        turnId: "turn-native-1",
        itemId: "patch-approval",
        reason: "Apply patch",
      },
    });

    expect(permissions[0]).toMatchObject({
      type: "permission.requested",
      request: { id: "approval-uuid", kind: "shell", command: "npm test", cwd: "/work/project" },
    });
    expect(permissions[1]).toMatchObject({
      type: "permission.requested",
      request: {
        id: "102",
        kind: "file_edit",
        changes: [{ path: "src/a.ts", kind: "create", diff: "+export {}" }],
      },
    });

    await session.respond("approval-uuid", { behavior: "allow", scope: "session" });
    await session.respond("102", { behavior: "deny", message: "Not this patch" });
    expect(connection.responses).toEqual([
      { id: 101, result: { decision: "acceptForSession" } },
      { id: 102, result: { decision: "decline" } },
    ]);
    expect(permissions.filter((event) => event.type === "permission.resolved")).toHaveLength(2);
    await session.close();
  });

  it("interrupts with both native ids even when turn/start is still in flight", async () => {
    const connection = new FakeConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, {}, connection);
    await session.initialize();
    const releaseTurnStart = connection.gateTurnStart();
    const turn = session.prompt("stop after starting");
    await requestMade(connection, "turn/start");

    const interrupted = turn.interrupt();
    releaseTurnStart();
    await interrupted;
    expect(connection.requests.find((request) => request.method === "turn/interrupt")).toEqual({
      method: "turn/interrupt",
      params: { threadId: "thread-native-1", turnId: "turn-native-1" },
    });
    connection.emit(notification("turn/completed", {
      threadId: "thread-native-1",
      turn: { id: "turn-native-1", status: "interrupted", items: [], error: null },
    }));
    await expect(turn).resolves.toMatchObject({ stopReason: "interrupted" });
    await session.close();
  });

  it("fails an active turn when the app-server process exits", async () => {
    const connection = new FakeConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, {}, connection);
    await session.initialize();
    const turn = session.prompt("keep running");
    await requestMade(connection, "turn/start");

    connection.exit("codex app-server exited with code 1");

    await expect(turn).rejects.toThrow("codex app-server exited with code 1");
  });

  it("answers all server request methods instead of leaving Codex blocked", async () => {
    const connection = new FakeConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, {
      permissionMode: "read-only",
    }, connection);
    await session.initialize();
    const unknown: AgentEvent[] = [];
    session.on("unknown", (event) => unknown.push(event));

    const requests: CodexRpcMessage[] = [
      { id: 1, method: "item/commandExecution/requestApproval", params: { itemId: "cmd", command: "pwd" } },
      { id: 2, method: "item/fileChange/requestApproval", params: { itemId: "patch" } },
      { id: 3, method: "item/permissions/requestApproval", params: { permissions: { network: {}, fileSystem: null } } },
      { id: 4, method: "item/tool/requestUserInput", params: { questions: [] } },
      { id: 5, method: "item/tool/call", params: { tool: "clientTool" } },
      { id: 6, method: "mcpServer/elicitation/request", params: {} },
      { id: 7, method: "account/chatgptAuthTokens/refresh", params: {} },
      { id: 8, method: "attestation/generate", params: {} },
      { id: 9, method: "currentTime/read", params: {} },
      { id: 10, method: "applyPatchApproval", params: { fileChanges: {} } },
      { id: 11, method: "execCommandApproval", params: { command: ["pwd"], cwd: "/tmp" } },
    ];
    for (const request of requests) connection.emit(request);
    await responsesMade(connection, requests.length);

    expect(connection.responses).toHaveLength(8);
    expect(connection.responses.find((response) => response.id === 9)).toMatchObject({
      result: { currentTimeAt: expect.any(Number) },
    });
    expect(connection.responseErrors.map((error) => error.message)).toEqual([
      "unsupported Codex server request: item/tool/call",
      "unsupported Codex server request: account/chatgptAuthTokens/refresh",
      "unsupported Codex server request: attestation/generate",
    ]);
    expect(unknown.map((event) => event.type === "unknown" ? event.nativeType : undefined)).toEqual([
      "item/tool/call",
      "account/chatgptAuthTokens/refresh",
      "attestation/generate",
      "currentTime/read",
    ]);
    await session.close();
  });

  it("answers legacy v1 approvals with the snake_case decision enum", async () => {
    const connection = new FakeConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, {}, connection);
    await session.initialize();

    connection.emit({
      id: 55,
      method: "execCommandApproval",
      params: { conversationId: "thread-native-1", callId: "call-1", command: ["rm", "-rf", "build"], cwd: "/work" },
    });
    connection.emit({
      id: 56,
      method: "applyPatchApproval",
      params: { conversationId: "thread-native-1", callId: "call-2", fileChanges: {} },
    });
    connection.emit({
      id: 57,
      method: "applyPatchApproval",
      params: { conversationId: "thread-native-1", callId: "call-3", fileChanges: {} },
    });

    await session.respond("55", { behavior: "allow", scope: "session" });
    await session.respond("56", { behavior: "deny", message: "leave the build dir alone" });
    await session.respond("57", { behavior: "deny" });
    expect(connection.responses).toEqual([
      { id: 55, result: { decision: "approved_for_session" } },
      { id: 56, result: { decision: { denied: { rejection: "leave the build dir alone" } } } },
      { id: 57, result: { decision: "abort" } },
    ]);
    await session.close();
  });

  it("keeps the session alive when app-server writes a non-JSON line", async () => {
    const connection = new FakeConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, {}, connection);
    await session.initialize();
    const events: AgentEvent[] = [];
    session.on("unknown", (event) => events.push(event));

    connection.emitInvalid("thread 'main' panicked at src/main.rs:1");

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      nativeType: "non-json",
      raw: "thread 'main' panicked at src/main.rs:1",
    });
    const turn = session.prompt("still working?");
    await requestMade(connection, "turn/start");
    connection.emit(completedTurn());
    await expect(turn).resolves.toMatchObject({ stopReason: "completed" });
    await session.close();
  });

  it("does not fold another thread's turn events into this session", async () => {
    const connection = new FakeConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, {}, connection);
    await session.initialize();
    const turn = session.prompt("spawn a subagent");
    await requestMade(connection, "turn/start");
    let settled = false;
    void Promise.resolve(turn).then(() => (settled = true), () => (settled = true));

    const subagentTurn = notification("turn/completed", {
      threadId: "subagent-thread-9",
      turn: { id: "turn-native-2", status: "completed", items: [], error: null },
    });
    const subagentMessage = notification("item/agentMessage/delta", {
      threadId: "subagent-thread-9",
      turnId: "turn-native-2",
      itemId: "msg-9",
      delta: "not ours",
    });
    const unknown: AgentEvent[] = [];
    session.on("unknown", (event) => unknown.push(event));
    connection.emit(subagentTurn);
    connection.emit(subagentMessage);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(settled).toBe(false);
    expect(unknown.map((event) => event.raw)).toEqual([subagentTurn, subagentMessage]);
    connection.emit(completedTurn());
    await expect(turn).resolves.toMatchObject({ stopReason: "completed" });
    await session.close();
  });

  it("scopes a spawned subagent thread's activity instead of dropping it", async () => {
    const connection = new FakeConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, {}, connection);
    await session.initialize();
    const turn = session.prompt("spawn a subagent");
    await requestMade(connection, "turn/start");
    const events: AgentEvent[] = [];
    const off = [
      session.on("subagent.started", (event) => events.push(event)),
      session.on("subagent.completed", (event) => events.push(event)),
      session.on("tool.started", (event) => events.push(event)),
      session.on("tool.completed", (event) => events.push(event)),
      session.on("message.delta", (event) => events.push(event)),
    ];

    connection.emit(notification("item/started", {
      threadId: "thread-native-1",
      turnId: "turn-native-1",
      item: {
        type: "collabAgentToolCall",
        id: "collab-1",
        tool: "spawnAgent",
        prompt: "audit the tests",
        receiverThreadIds: ["sub-thread-1"],
        status: "inProgress",
      },
    }));
    // The subagent thread's own activity: a command, its result, and a message delta.
    connection.emit(notification("item/started", {
      threadId: "sub-thread-1",
      turnId: "turn-sub-1",
      item: { type: "commandExecution", id: "item_0", command: "ls", status: "inProgress" },
    }));
    connection.emit(notification("item/completed", {
      threadId: "sub-thread-1",
      turnId: "turn-sub-1",
      item: { type: "commandExecution", id: "item_0", command: "ls", status: "completed" },
    }));
    connection.emit(notification("item/agentMessage/delta", {
      threadId: "sub-thread-1",
      turnId: "turn-sub-1",
      itemId: "msg-1",
      delta: "tests look thin",
    }));
    // The subagent's turn lifecycle must not leak into this session's turn.
    connection.emit(notification("turn/completed", {
      threadId: "sub-thread-1",
      turn: { id: "turn-sub-1", status: "completed", items: [], error: null },
    }));
    connection.emit(notification("item/completed", {
      threadId: "thread-native-1",
      turnId: "turn-native-1",
      item: {
        type: "collabAgentToolCall",
        id: "collab-1",
        tool: "spawnAgent",
        prompt: "audit the tests",
        receiverThreadIds: ["sub-thread-1"],
        status: "completed",
      },
    }));
    connection.emit(completedTurn());
    await expect(turn).resolves.toMatchObject({ stopReason: "completed" });

    expect(events).toContainEqual(expect.objectContaining({
      type: "subagent.started",
      subagent: expect.objectContaining({ id: "sub-thread-1", task: "audit the tests" }),
    }));
    // Item ids are namespaced by thread so they cannot collide with our own.
    expect(events).toContainEqual(expect.objectContaining({
      type: "tool.started",
      subagentId: "sub-thread-1",
      tool: expect.objectContaining({ id: "sub-thread-1:item_0", kind: "shell" }),
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: "tool.completed",
      subagentId: "sub-thread-1",
      toolId: "sub-thread-1:item_0",
      outcome: "success",
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: "message.delta",
      subagentId: "sub-thread-1",
      text: "tests look thin",
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: "subagent.completed",
      subagent: expect.objectContaining({ id: "sub-thread-1" }),
      outcome: "success",
    }));
    for (const dispose of off) dispose();
    await session.close();
  });

  it("reports a declined patch as canceled without recording a file change", async () => {
    const connection = new FakeConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, {}, connection);
    await session.initialize();
    const turn = session.prompt("edit a file");
    await requestMade(connection, "turn/start");
    const events: AgentEvent[] = [];
    session.on("file.changed", (event) => events.push(event));
    session.on("tool.completed", (event) => events.push(event));

    const changes = [{ path: "src/a.ts", kind: { type: "add" }, diff: "+export {}" }];
    connection.emit(notification("item/started", {
      threadId: "thread-native-1",
      turnId: "turn-native-1",
      item: { type: "fileChange", id: "patch-1", status: "inProgress", changes },
    }));
    connection.emit(notification("item/completed", {
      threadId: "thread-native-1",
      turnId: "turn-native-1",
      item: { type: "fileChange", id: "patch-1", status: "declined", changes },
    }));
    connection.emit(completedTurn());

    const result = await turn;
    expect(events.filter((event) => event.type === "file.changed")).toHaveLength(0);
    expect(events.find((event) => event.type === "tool.completed")).toMatchObject({
      toolId: "patch-1",
      outcome: "canceled",
    });
    expect(result.filesChanged).toEqual([]);
    await session.close();
  });

  it("maps reasoning start, turn diffs, and sparse rate-limit pushes to typed events", async () => {
    const connection = new FakeConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, {}, connection);
    await session.initialize();
    const turn = session.prompt("do something");
    await requestMade(connection, "turn/start");
    const events: AgentEvent[] = [];
    session.on("reasoning.started", (event) => events.push(event));
    session.on("turn.diff", (event) => events.push(event));
    session.on("limits.updated", (event) => events.push(event));

    connection.emit(notification("item/started", {
      threadId: "thread-native-1",
      turnId: "turn-native-1",
      item: { type: "reasoning", id: "reason-1", content: [], summary: [] },
    }));
    connection.emit(notification("turn/diff/updated", {
      threadId: "thread-native-1",
      turnId: "turn-native-1",
      diff: "--- a/src/a.ts\n+++ b/src/a.ts\n+export {}",
    }));
    connection.emit(notification("account/rateLimits/updated", {
      rateLimits: {
        limitId: "plan-1",
        limitName: "Plus",
        primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 1_800_000_000 },
        secondary: null,
      },
    }));
    // Sparse follow-up: only usedPercent changes; earlier values must survive.
    connection.emit(notification("account/rateLimits/updated", {
      rateLimits: { primary: { usedPercent: 55, windowDurationMins: null, resetsAt: null } },
    }));
    connection.emit(completedTurn());
    await turn;

    expect(events[0]?.type).toBe("reasoning.started");
    expect(events[1]).toMatchObject({ type: "turn.diff", diff: expect.stringContaining("+export {}") });
    expect(events[2]).toMatchObject({
      type: "limits.updated",
      limits: [{ name: "primary", usedPercent: 40, windowMinutes: 300, resetsAt: 1_800_000_000 }],
    });
    expect(events[3]).toMatchObject({
      type: "limits.updated",
      limits: [{ name: "primary", usedPercent: 55, windowMinutes: 300, resetsAt: 1_800_000_000 }],
    });
    await session.close();
  });

  it("keeps a retrying turn alive and fails it with the Codex error code otherwise", async () => {
    const connection = new FakeConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, {}, connection);
    await session.initialize();
    const notices: AgentEvent[] = [];
    session.on("notice", (event) => notices.push(event));
    const failures: AgentEvent[] = [];
    session.on("turn.failed", (event) => failures.push(event));

    const retrying = session.prompt("transient 5xx");
    await requestMade(connection, "turn/start");
    connection.emit(notification("error", {
      threadId: "thread-native-1",
      turnId: "turn-native-1",
      willRetry: true,
      error: { message: "stream disconnected", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 503 } }, additionalDetails: null },
    }));
    connection.emit(completedTurn());
    await expect(retrying).resolves.toMatchObject({ stopReason: "completed" });
    expect(notices[0]).toMatchObject({ level: "warning", message: "stream disconnected" });

    const failing = session.prompt("over quota");
    await requestMade(connection, "turn/start");
    connection.emit(notification("error", {
      threadId: "thread-native-1",
      turnId: "turn-native-1",
      willRetry: false,
      error: { message: "usage limit reached", codexErrorInfo: "usageLimitExceeded", additionalDetails: null },
    }));
    await expect(failing).rejects.toThrow("usage limit reached");
    expect(failures[0]).toMatchObject({
      error: { message: "usage limit reached", code: "usageLimitExceeded" },
    });
    await session.close();
  });

  it("never sends a sandbox alongside a named permission profile", async () => {
    const connection = new FakeConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, {
      cwd: "/work/project",
      providerOptions: { permissions: "workspace" },
    }, connection);
    await session.initialize();

    const threadParams = asObject(connection.requests[1]?.params);
    expect(threadParams["permissions"]).toBe("workspace");
    expect(threadParams["sandbox"]).toBeUndefined();

    const turn = session.prompt("respect the profile");
    await requestMade(connection, "turn/start");
    const turnParams = asObject(connection.requests.find((call) => call.method === "turn/start")?.params);
    expect(turnParams["sandboxPolicy"]).toBeUndefined();
    expect(turnParams["approvalPolicy"]).toBe("on-request");

    await session.setPermissionMode("read-only");
    const settings = asObject(connection.requests.find((call) => call.method === "thread/settings/update")?.params);
    expect(settings["sandboxPolicy"]).toBeUndefined();
    connection.emit(completedTurn());
    await turn;
    await session.close();
  });
});

function notification(method: string, params: unknown): CodexRpcMessage {
  return { method, params, emittedAtMs: 1_785_498_894_012 };
}

function completedTurn(): CodexRpcMessage {
  return notification("turn/completed", {
    threadId: "thread-native-1",
    turn: { id: "turn-native-1", status: "completed", items: [], error: null, durationMs: 10 },
  });
}

async function requestMade(connection: FakeConnection, method: string): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (connection.requests.some((request) => request.method === method)) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(`request ${method} was not made`);
}

async function responsesMade(connection: FakeConnection, count: number): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (connection.responses.length + connection.responseErrors.length === count) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(`expected ${String(count)} server request responses`);
}

function asObject(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}
