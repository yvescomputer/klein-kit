import { describe, expect, it } from "vitest";
import type { AgentEvent } from "../types/events.js";
import type { PermissionMode } from "../types/permissions.js";
import { createCodexAdapter } from "./codex.js";
import type {
  CodexRequestId,
  CodexRpcConnection,
  CodexRpcMessage,
} from "./codex/protocol.js";
import { CodexSession } from "./codex/session.js";

class FakeConnection implements CodexRpcConnection {
  readonly requests: Array<{ method: string; params: unknown }> = [];
  readonly notifications: Array<{ method: string; params?: unknown }> = [];
  readonly responses: Array<{ id: CodexRequestId; result: unknown }> = [];
  readonly responseErrors: Array<{ id: CodexRequestId; code: number; message: string; data?: unknown }> = [];
  readonly #messageListeners = new Set<(message: CodexRpcMessage) => void>();
  readonly #exitListeners = new Set<(error?: string) => void>();
  closed = false;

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
      return { turn: { id: "turn-native-1", status: "inProgress", items: [] } };
    }
    return {};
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

  exit(error?: string): void {
    for (const listener of this.#exitListeners) listener(error);
  }
}

describe("Codex App Server adapter", () => {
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
        sandbox: "workspace-write",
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

  it.each<[PermissionMode, string, string]>([
    ["read-only", "on-request", "read-only"],
    ["ask", "on-request", "workspace-write"],
    ["accept-edits", "on-request", "workspace-write"],
    ["full-auto", "never", "workspace-write"],
  ])("maps %s to Codex approval and sandbox policy", async (mode, approvalPolicy, sandbox) => {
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
    expect(asObject(turnParams["sandboxPolicy"])["type"]).toBe(
      sandbox === "read-only" ? "readOnly" : "workspaceWrite",
    );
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
    expect(events.find((event) => event.type === "plan.updated")).toMatchObject({
      plan: [{ step: "Inspect", status: "in_progress" }, { step: "Edit", status: "pending" }],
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

  it("interrupts with both native ids and reports an interrupted result", async () => {
    const connection = new FakeConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, {}, connection);
    await session.initialize();
    const turn = session.prompt("stop after starting");
    await requestMade(connection, "turn/start");
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    await turn.interrupt();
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
