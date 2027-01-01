import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "../types/events.js";
import type { PermissionMode } from "../types/permissions.js";
import { createCodexAdapter } from "./codex.js";
import {
  CodexJsonRpcClient,
  type CodexRequestId,
  type CodexRpcConnection,
  type CodexRpcMessage,
} from "./codex/protocol.js";
import { CodexSession, parseCodexModels } from "./codex/session.js";

/** The request that started, resumed or forked the thread (config/read and model/list go first). */
function threadRequest(connection: FakeConnection): { method: string; params: unknown } | undefined {
  return connection.requests.find((request) => /^thread\/(start|resume|fork)$/.test(request.method));
}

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
  #settingsGate: Promise<void> | undefined;
  settingsError: Error | undefined;
  modelListResponse: (params: unknown) => unknown = () => ({ data: [], nextCursor: null });
  config: Record<string, unknown> = {};

  async request(method: string, params: unknown): Promise<unknown> {
    this.requests.push({ method, params });
    if (method === "initialize") {
      return { userAgent: "klein-kit/0.146.0", codexHome: "/tmp/codex", platformFamily: "unix", platformOs: "linux" };
    }
    if (method === "thread/start" || method === "thread/resume" || method === "thread/fork") {
      const request = asObject(params);
      return {
        thread: {
          id: method === "thread/resume" ? request["threadId"] : method === "thread/fork" ? "thread-fork-1" : "thread-native-1",
        },
        model: request["model"] ?? "gpt-test",
      };
    }
    if (method === "turn/start") {
      await this.#turnStartGate;
      return { turn: { id: "turn-native-1", status: "inProgress", items: [] } };
    }
    if (method === "model/list") return this.modelListResponse(params);
    if (method === "config/read") return { config: this.config };
    if (method === "thread/settings/update") {
      await this.#settingsGate;
      if (this.settingsError) throw this.settingsError;
    }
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

  /** Hold thread/settings/update open, as a slow app-server reply would. */
  gateSettingsUpdate(): () => void {
    let release = (): void => undefined;
    this.#settingsGate = new Promise<void>((resolve) => {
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
      defaultReasoningEffort: "low",
    }] })).toEqual([{
      id: "gpt-5.6-sol",
      displayName: "GPT-5.6-Sol",
      description: "Frontier model",
      isDefault: true,
      reasoningEfforts: ["low", "max"],
      defaultReasoningEffort: "low",
      supportsImages: true,
    }]);
    expect(() => parseCodexModels({ models: [] })).toThrow(/include data/);
  });

  it("distinguishes current, legacy, unsupported and unknown Fast mode metadata", () => {
    const models = parseCodexModels({ data: [
      { model: "current", serviceTiers: [{ id: "priority", name: "Fast" }], defaultServiceTier: "priority" },
      { model: "alias", serviceTiers: [{ id: "fast" }], defaultServiceTier: "default" },
      { model: "legacy", additionalSpeedTiers: ["fast"] },
      { model: "other", serviceTiers: [{ id: "ultrafast" }] },
      { model: "standard", additionalSpeedTiers: [] },
      { model: "unknown" },
    ] });
    expect(models.map((model) => model.supportsFastMode)).toEqual([true, true, true, false, false, undefined]);
    expect(models[0]?.defaultFastMode).toBe(true);
    expect(models[1]?.defaultFastMode).toBe(false);
    expect(models[5]).not.toHaveProperty("defaultFastMode");
  });

  it("applies the configured speed across models, falling back to catalog defaults", async () => {
    const connection = new FakeConnection();
    connection.modelListResponse = () => ({ data: [
      { model: "one", serviceTiers: [{ id: "priority" }], defaultServiceTier: "priority", isDefault: true },
      { model: "two", additionalSpeedTiers: ["fast"], defaultServiceTier: "default" },
      { model: "three", serviceTiers: [] },
    ] });
    const session = new CodexSession(createCodexAdapter().capabilities, {}, connection);
    const defaults = async () => (await session.listModels()).map((model) => model.defaultFastMode);
    expect(await defaults()).toEqual([true, false, undefined]);
    connection.config = { service_tier: "default" };
    expect(await defaults()).toEqual([false, false, false]);
    connection.config = { service_tier: "priority" };
    expect(await defaults()).toEqual([true, true, false]);
    connection.config = { service_tier: "fast", model: "custom" };
    expect(await defaults()).toEqual([true, true, false, true]);
    await session.close();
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

  it("names the model config.toml sets as the default, not model/list's pick", async () => {
    const connection = new FakeConnection();
    connection.modelListResponse = () => ({
      data: [
        { model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", isDefault: true },
        { model: "gpt-6-astra", displayName: "GPT-6-Astra" },
        { model: "gpt-reserve", displayName: "GPT-Reserve", hidden: true },
      ],
      nextCursor: null,
    });
    connection.config = { model: "gpt-6-astra" };
    const session = new CodexSession(createCodexAdapter().capabilities, { cwd: "/work/project" }, connection);

    await expect(session.listModels()).resolves.toEqual([
      { id: "gpt-6.2-sol", displayName: "GPT-6.2-Sol" },
      { id: "gpt-6-astra", displayName: "GPT-6-Astra", isDefault: true },
      { id: "gpt-reserve", displayName: "GPT-Reserve", hidden: true },
    ]);
    // Read with the project's own config layers.
    expect(connection.requests).toContainEqual({ method: "config/read", params: { cwd: "/work/project" } });

    // A hidden configured model shows, and an unlisted one is added.
    connection.config = { model: "gpt-reserve" };
    expect((await session.listModels()).find((model) => model.isDefault))
      .toEqual({ id: "gpt-reserve", displayName: "GPT-Reserve", isDefault: true });
    connection.config = { model: "my-custom-model" };
    expect((await session.listModels()).filter((model) => model.isDefault))
      .toEqual([{ id: "my-custom-model", displayName: "my-custom-model", isDefault: true }]);

    // No configured model: model/list's flag stands.
    connection.config = { model: null };
    expect((await session.listModels()).find((model) => model.isDefault)?.id).toBe("gpt-6.2-sol");
    const request = connection.request.bind(connection);
    connection.request = async (method, params) => {
      if (method === "config/read") throw new Error("unknown method");
      return request(method, params);
    };
    expect((await session.listModels()).find((model) => model.isDefault)?.id).toBe("gpt-6.2-sol");
    await session.close();
  });

  it("keeps spawned agents at the thread's own effort, not the one it starts with", async () => {
    // Codex gives a spawned agent its parent's effort when the spawn names none.
    const start = async (config: Record<string, unknown>, options: { model?: string; providerConfig?: Record<string, unknown> } = {}) => {
      const connection = new FakeConnection();
      connection.config = config;
      connection.modelListResponse = () => ({
        data: [
          { model: "gpt-6.3-astra", isDefault: true, defaultReasoningEffort: "medium" },
          { model: "gpt-6.2-sol", defaultReasoningEffort: "low" },
        ],
        nextCursor: null,
      });
      const session = new CodexSession(createCodexAdapter().capabilities, {
        cwd: "/work/project",
        reasoningEffort: "xhigh",
        ...(options.model !== undefined ? { model: options.model } : {}),
        ...(options.providerConfig !== undefined ? { providerOptions: { config: options.providerConfig } } : {}),
      }, connection);
      await session.initialize();
      const sent = asObject(asObject(threadRequest(connection)?.params)["config"]);
      await session.close();
      return sent;
    };

    // The user's configured effort…
    expect(await start({ model: "gpt-6.3-astra", model_reasoning_effort: "high" })).toMatchObject({
      model_reasoning_effort: "xhigh",
      "agents.default_subagent_reasoning_effort": "high",
    });
    // …else the model's default: the chat's model, then the configured one.
    expect((await start({ model: "gpt-6.3-astra" }, { model: "gpt-6.2-sol" }))["agents.default_subagent_reasoning_effort"]).toBe("low");
    expect((await start({}))["agents.default_subagent_reasoning_effort"]).toBe("medium");
    // A level the user or the caller already gave subagents stands.
    expect(await start({ model_reasoning_effort: "high", agents: { default_subagent_reasoning_effort: "low" } }))
      .not.toHaveProperty(["agents.default_subagent_reasoning_effort"]);
    expect(await start({ model_reasoning_effort: "high" }, { providerConfig: { "agents.default_subagent_reasoning_effort": "max" } }))
      .toMatchObject({ "agents.default_subagent_reasoning_effort": "max" });
  });

  it("lets auto-approved MCP servers run their tools without asking, with their timeouts", async () => {
    const connection = new FakeConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, {
      cwd: "/work/project",
      mcpServers: [
        { name: "klein-computer", command: "klein", args: ["mcp.mjs"], autoApprove: true, toolTimeoutSec: 1800, startupTimeoutSec: 30 },
        { name: "plain", command: "node" },
      ],
    }, connection);
    await session.initialize();
    const config = (threadRequest(connection)?.params as { config: { mcp_servers: unknown } }).config;
    expect(config.mcp_servers).toEqual({
      "klein-computer": {
        command: "klein",
        args: ["mcp.mjs"],
        default_tools_approval_mode: "approve",
        tool_timeout_sec: 1800,
        startup_timeout_sec: 30,
      },
      plain: { command: "node" },
    });
    await session.close();
  });

  it("reports an MCP server that doesn't start once, until it works or has another problem", async () => {
    const connection = new FakeConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, {
      cwd: "/work/project",
      mcpServers: [{ name: "acme-docs", url: "https://mcp.example.test" }],
    }, connection);
    const seen: unknown[] = [];
    session.on("notice", (event) => seen.push([event.message, event.mcp]));
    session.on("mcp.connected", (event) => seen.push(event.server));
    await session.initialize();
    const status = (params: Record<string, unknown>) =>
      connection.emit({ method: "mcpServer/startupStatus/updated", params: { threadId: null, name: "acme-docs", ...params } });
    status({ status: "starting" });
    status({ status: "failed", error: "token expired", failureReason: "reauthenticationRequired" });
    status({ status: "failed", error: "token expired", failureReason: "reauthenticationRequired" });
    status({ status: "failed", error: "connection refused" });
    status({ status: "cancelled" });
    status({ status: "ready" });
    status({ status: "failed" });
    // From the user's own config.toml, which Codex reports itself.
    status({ name: "someone-elses", status: "failed" });
    status({ name: "someone-elses", status: "ready" });
    await vi.waitFor(() => expect(seen).toEqual([
      ['MCP server "acme-docs" needs you to sign in again: token expired', { server: "acme-docs", problem: "sign-in" }],
      ['MCP server "acme-docs" failed to start: connection refused', { server: "acme-docs", problem: "failed" }],
      "acme-docs",
      ['MCP server "acme-docs" failed to start', { server: "acme-docs", problem: "failed" }],
    ]));
    await session.close();
  });

  it("resumes a native thread without full-history hydration, with all session overrides", async () => {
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
        clientInfo: { name: "klein-kit", title: "Klein Kit", version: "1.4.0" },
        capabilities: { experimentalApi: true, requestAttestation: false },
      },
    });
    expect(connection.notifications).toEqual([{ method: "initialized" }]);
    expect(threadRequest(connection)).toEqual({
      method: "thread/resume",
      params: {
        threadId: "thread-resume-7",
        excludeTurns: true,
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

  it("forks a native thread into a new one, leaving the original alone", async () => {
    const connection = new FakeConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, {
      cwd: "/work/project",
      permissionMode: "read-only",
      systemPrompt: "Answer the side question.",
      providerOptions: { ephemeral: true },
    }, connection);

    await session.initialize("thread-main-3", true);

    expect(threadRequest(connection)).toMatchObject({
      method: "thread/fork",
      params: {
        threadId: "thread-main-3",
        excludeTurns: true,
        ephemeral: true,
        cwd: "/work/project",
        sandbox: "read-only",
        developerInstructions: "Answer the side question.",
      },
    });
    expect(connection.requests.some((request) => request.method === "thread/resume")).toBe(false);
    expect(session.nativeSessionId).toBe("thread-fork-1");
    await session.close();
  });

  it("isolates textOnly threads with isolatedDynamicTools + baseInstructions and strips MCP/coding overhead", async () => {
    const connection = new FakeConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, {
      cwd: "/work/project",
      permissionMode: "read-only",
      systemPrompt: "Write a 4-word title.",
      mcpServers: [{ name: "klein-ui", url: "http://127.0.0.1:1/mcp/t" }],
      providerOptions: { ephemeral: true, textOnly: true },
    }, connection);

    await session.initialize();

    const params = asObject(threadRequest(connection)?.params);
    expect(params["isolatedDynamicTools"]).toBe(true);
    expect(params["ephemeral"]).toBe(true);
    expect(params["baseInstructions"]).toBe("Write a 4-word title.");
    expect(params["developerInstructions"]).toBeUndefined();
    expect(params["textOnly"]).toBeUndefined();
    expect(asObject(params["config"])["mcp_servers"]).toBeUndefined();
    await session.close();
  });

  it("falls back cleanly when an older Codex rejects isolatedDynamicTools on a textOnly thread", async () => {
    const connection = new FakeConnection();
    const origRequest = connection.request.bind(connection);
    let attempts = 0;
    connection.request = async (method, params) => {
      if (method === "thread/start") {
        attempts += 1;
        if (attempts === 1) throw new Error("unknown field `isolatedDynamicTools`");
      }
      return origRequest(method, params);
    };
    const session = new CodexSession(createCodexAdapter().capabilities, {
      cwd: "/work/project",
      permissionMode: "read-only",
      systemPrompt: "Summarize.",
      providerOptions: { ephemeral: true, textOnly: true },
    }, connection);

    await session.initialize();

    expect(attempts).toBe(2);
    const startCalls = connection.requests.filter((r) => r.method === "thread/start");
    expect(startCalls).toHaveLength(1);
    const fallbackParams = asObject(startCalls[0]!.params);
    expect(fallbackParams["isolatedDynamicTools"]).toBeUndefined();
    expect(fallbackParams["ephemeral"]).toBe(true);
    expect(fallbackParams["developerInstructions"]).toBe("Summarize.");
    await session.close();
  });

  it.each<[PermissionMode, string, string, string]>([
    ["read-only", "never", "read-only", "readOnly"],
    ["ask", "untrusted", "workspace-write", "workspaceWrite"],
    ["accept-edits", "on-request", "workspace-write", "workspaceWrite"],
    ["full-auto", "never", "danger-full-access", "dangerFullAccess"],
  ])("maps %s to Codex approval and sandbox policy", async (mode, approvalPolicy, sandbox, policyType) => {
    const connection = new FakeConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, {
      cwd: "/work/project",
      permissionMode: mode,
    }, connection);

    await session.initialize();
    const params = asObject(threadRequest(connection)?.params);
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

  it("lets the sandbox write the additional folders and tells the model about them", async () => {
    const connection = new FakeConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, {
      cwd: "/work/project",
      permissionMode: "accept-edits",
      systemPrompt: "Be brief.",
      additionalDirectories: ["/work/shared", "/work/project"],
    }, connection);

    await session.initialize();
    const params = asObject(threadRequest(connection)?.params);
    expect(params["config"]).toEqual({ sandbox_workspace_write: { writable_roots: ["/work/shared"] } });
    expect(params["developerInstructions"]).toMatch(/^Be brief\.\n\n.*\n- \/work\/shared$/s);

    const turn = session.prompt("check roots");
    await requestMade(connection, "turn/start");
    const turnParams = asObject(connection.requests.find((call) => call.method === "turn/start")?.params);
    expect(asObject(turnParams["sandboxPolicy"])["writableRoots"]).toEqual(["/work/project", "/work/shared"]);
    connection.emit(completedTurn());
    await turn;
    await session.close();
  });

  it.each([
    { options: { fastMode: true }, expected: "priority" },
    { options: { fastMode: false }, expected: null },
    { options: { providerOptions: { serviceTier: "flex" } }, expected: "flex" },
    { options: {}, expected: undefined },
  ])("sets or inherits the thread speed independently of effort with $options", async ({ options, expected }) => {
    const connection = new FakeConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, {}, connection);
    await session.initialize();
    const turn = session.prompt("go", { ...options, reasoningEffort: "high" });
    await requestMade(connection, "turn/start");
    const params = asObject(connection.requests.find((call) => call.method === "turn/start")?.params);
    expect(params["effort"]).toBe("high");
    if (expected === undefined) expect(params).not.toHaveProperty("serviceTier");
    else expect(params["serviceTier"]).toBe(expected);
    connection.emit(completedTurn());
    await turn;
    await session.close();
  });

  it("puts back the model's default effort when an applied effort goes back to Auto", async () => {
    const connection = new FakeConnection();
    connection.modelListResponse = () => ({
      data: [
        { model: "gpt-other", defaultReasoningEffort: "low" },
        { model: "gpt-test", defaultReasoningEffort: "medium" },
      ],
      nextCursor: null,
    });
    const session = new CodexSession(createCodexAdapter().capabilities, { cwd: "/work/project" }, connection);
    await session.initialize();
    const efforts = async (effort: "high" | null | undefined) => {
      const turn = session.prompt("go", effort === undefined ? {} : { reasoningEffort: effort });
      const before = connection.requests.length;
      for (let attempt = 0; attempt < 20 && !connection.requests.slice(before).some((r) => r.method === "turn/start"); attempt += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
      connection.emit(completedTurn());
      await turn;
      const starts = connection.requests.filter((request) => request.method === "turn/start");
      return asObject(starts[starts.length - 1]?.params)["effort"];
    };

    // Nothing was set yet, so Auto has nothing to undo.
    expect(await efforts(null)).toBeUndefined();
    expect(await efforts("high")).toBe("high");
    expect(await efforts(undefined)).toBeUndefined();
    expect(await efforts(null)).toBe("medium");
    expect(await efforts(null)).toBeUndefined();
    await session.close();
  });

  it("names the default effort of the model a turn moves to, or of the default model for an unlisted id", async () => {
    const connection = new FakeConnection();
    connection.modelListResponse = () => ({
      data: [
        { model: "gpt-test", isDefault: true, defaultReasoningEffort: "medium" },
        { model: "gpt-other", defaultReasoningEffort: "low" },
      ],
      nextCursor: null,
    });
    const session = new CodexSession(createCodexAdapter().capabilities, { cwd: "/work/project" }, connection);
    await session.initialize();
    const efforts = async (options: { model?: string; reasoningEffort?: "high" | null }) => {
      const turn = session.prompt("go", options);
      const before = connection.requests.length;
      for (let attempt = 0; attempt < 20 && !connection.requests.slice(before).some((r) => r.method === "turn/start"); attempt += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
      connection.emit(completedTurn());
      await turn;
      const starts = connection.requests.filter((request) => request.method === "turn/start");
      return asObject(starts[starts.length - 1]?.params)["effort"];
    };

    expect(await efforts({ reasoningEffort: "high" })).toBe("high");
    // The new model's default, not the one the thread was on.
    expect(await efforts({ model: "gpt-other", reasoningEffort: null })).toBe("low");
    expect(await efforts({ reasoningEffort: "high" })).toBe("high");
    // A custom id model/list doesn't know still gets a level rather than keeping High.
    expect(await efforts({ model: "gpt-custom", reasoningEffort: null })).toBe("medium");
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
        item: { type: "mcpToolCall", id: "mcp-2", server: "docs", tool: "fetch", status: "inProgress", arguments: { url: "x" } },
      }),
      notification("item/completed", {
        threadId: "thread-native-1",
        turnId: "turn-native-1",
        item: { type: "mcpToolCall", id: "mcp-2", server: "docs", tool: "fetch", status: "failed", arguments: { url: "x" }, result: null, error: { message: "server unavailable" } },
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
        item: { type: "agentMessage", id: "msg-1", text: 'Done successfully. See :codex-file-citation{path="/work/project/src/main.ts" purpose="source"}', phase: "final_answer", memoryCitation: null },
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
        // app-server drops a mention that names a file; the path goes as text.
        { type: "text", text: "File: /work/project/src/main.ts", text_elements: [] },
        { type: "localImage", path: "/work/project/screenshot.png" },
      ],
    });
    expect(events.some((event) => event.type === "reasoning.delta" && event.text === "Checking")).toBe(true);
    expect(events.find((event) => event.type === "checklist.updated")).toMatchObject({
      source: "plan",
      items: [{ text: "Inspect", status: "in_progress" }, { text: "Edit", status: "pending" }],
    });
    expect(events.filter((event) => event.type === "tool.started").map((event) => event.tool.kind)).toEqual([
      "shell", "file_edit", "mcp", "mcp", "web",
    ]);
    expect(events.some((event) => event.type === "tool.output" && event.toolId === "cmd-1" && event.chunk === "main.ts\n")).toBe(true);
    // A finished MCP call's answer follows its progress.
    expect(events.filter((event) => event.type === "tool.output" && event.toolId === "mcp-1").map((event) => event.type === "tool.output" && event.chunk)).toEqual([
      "Searching",
      "\nfound",
    ]);
    // A failed MCP call's error is its output.
    expect(events.filter((event) => event.type === "tool.output" && event.toolId === "mcp-2")).toEqual([
      expect.objectContaining({ chunk: "server unavailable" }),
    ]);
    expect(events.some((event) => event.type === "unknown" && event.nativeType === "skills/changed" && event.raw === nativeMessages.at(-2))).toBe(true);
    expect(result).toMatchObject({
      text: "Done successfully. See [main.ts](</work/project/src/main.ts>)",
      stopReason: "completed",
      filesChanged: [{ path: "src/main.ts", kind: "modify", diff: "@@ -1 +1 @@\n-old\n+new" }],
      usage: {
        inputTokens: 80,
        outputTokens: 40,
        cachedInputTokens: 20,
        reasoningTokens: 10,
        // The last request fills the context; the thread total (120) does not.
        contextUsed: 50,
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

  it("settles an approval Codex stops waiting on, found by its JSON-RPC id", async () => {
    const connection = new FakeConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, { permissionMode: "ask" }, connection);
    await session.initialize();
    const resolved: AgentEvent[] = [];
    session.on("permission.resolved", (event) => resolved.push(event));

    connection.emit({
      id: 201,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thread-native-1", turnId: "turn-native-1", itemId: "cmd", approvalId: "approval-2", command: "make" },
    });
    connection.emit({
      id: 202,
      method: "item/fileChange/requestApproval",
      params: { threadId: "thread-native-1", turnId: "turn-native-1", itemId: "patch" },
    });
    await session.respond("202", { behavior: "allow" });
    // Stop: Codex drops the open command approval, and confirms the answered one.
    connection.emit(notification("serverRequest/resolved", { threadId: "thread-native-1", requestId: 201 }));
    connection.emit(notification("serverRequest/resolved", { threadId: "thread-native-1", requestId: 202 }));

    expect(resolved).toEqual([
      expect.objectContaining({ requestId: "202", behavior: "allow" }),
      expect.objectContaining({ requestId: "approval-2", behavior: "canceled" }),
    ]);
    await expect(session.respond("approval-2", { behavior: "allow" })).rejects.toThrow(/no pending/);
    expect(connection.responses).toEqual([{ id: 202, result: { decision: "accept" } }]);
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

  it("steers a queued prompt into the running turn with turn/steer", async () => {
    const connection = new FakeConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, {}, connection);
    await session.initialize();
    const first = session.prompt("rename the module");
    const second = session.prompt("keep the old name as an alias");
    await requestMade(connection, "turn/start");

    const steered: AgentEvent[] = [];
    session.on("turn.steered", (event) => steered.push(event));
    expect(await session.steer(second.turnId)).toBe(true);
    expect(connection.requests.find((request) => request.method === "turn/steer")).toEqual({
      method: "turn/steer",
      params: {
        threadId: "thread-native-1",
        input: [{ type: "text", text: "keep the old name as an alias", text_elements: [] }],
        expectedTurnId: "turn-native-1",
      },
    });
    expect(steered).toEqual([expect.objectContaining({ turnId: second.turnId, intoTurnId: first.turnId })]);
    expect(session.queuedTurns).toEqual([]);

    connection.emit(notification("turn/completed", {
      threadId: "thread-native-1",
      turn: { id: "turn-native-1", status: "completed", items: [], error: null },
    }));
    await expect(second).resolves.toMatchObject({ turnId: first.turnId });
    expect(connection.requests.filter((request) => request.method === "turn/start")).toHaveLength(1);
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
    // An elicitation is the user's to answer, read-only or not; the card stands in for it.
    await responsesMade(connection, requests.length - 1);
    expect(connection.responses.some((response) => response.id === 6)).toBe(false);
    await session.respond("6", { behavior: "deny" });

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

  it("sends a prompt under a mode change that is still in flight", async () => {
    const connection = new FakeConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, {
      cwd: "/work/project",
      permissionMode: "ask",
    }, connection);
    await session.initialize();

    const release = connection.gateSettingsUpdate();
    const changed = session.setPermissionMode("read-only");
    const turn = session.prompt("make foo.txt");
    await requestMade(connection, "turn/start");
    const turnParams = asObject(connection.requests.find((call) => call.method === "turn/start")?.params);
    expect(asObject(turnParams["sandboxPolicy"])["type"]).toBe("readOnly");
    release();
    await changed;
    connection.emit(completedTurn());
    await turn;

    // A refused change puts the old mode back for the next turn.
    connection.settingsError = new Error("refused");
    await expect(session.setPermissionMode("full-auto")).rejects.toThrow("refused");
    connection.settingsError = undefined;
    const next = session.prompt("again");
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const last = connection.requests.filter((call) => call.method === "turn/start").at(-1);
    expect(asObject(asObject(last?.params)["sandboxPolicy"])["type"]).toBe("readOnly");
    connection.emit(completedTurn());
    await next;
    await session.close();
  });

  it("asks request_user_input questions and returns the answers by question id", async () => {
    const connection = new FakeConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, { permissionMode: "read-only" }, connection);
    await session.initialize();
    const requested: AgentEvent[] = [];
    session.on("permission.requested", (event) => requested.push(event));

    connection.emit({
      id: 41,
      method: "item/tool/requestUserInput",
      params: {
        threadId: "thread-native-1",
        turnId: "turn-native-1",
        itemId: "item-1",
        isBlocking: true,
        autoResolutionMs: null,
        questions: [
          {
            id: "db",
            header: "Database",
            question: "Which database?",
            isOther: true,
            isSecret: false,
            options: [{ label: "Postgres", description: "Relational" }, { label: "SQLite", description: "" }],
          },
          { id: "token", header: "", question: "API token?", isOther: false, isSecret: true, options: null },
        ],
      },
    });
    expect(requested[0]).toMatchObject({
      request: {
        id: "41",
        kind: "question",
        title: "Codex has some questions",
        questions: [
          {
            id: "db",
            header: "Database",
            question: "Which database?",
            options: [{ label: "Postgres", description: "Relational" }, { label: "SQLite" }],
            allowOther: true,
          },
          { id: "token", question: "API token?", options: [], allowOther: true, secret: true },
        ],
      },
    });
    // Not auto-denied for being read-only.
    expect(connection.responses).toEqual([]);

    const resolved: AgentEvent[] = [];
    session.on("permission.resolved", (event) => resolved.push(event));
    await session.respond("41", { behavior: "allow", answers: { db: ["SQLite"], token: ["s3cret"] } });
    expect(connection.responses).toEqual([
      { id: 41, result: { answers: { db: { answers: ["SQLite"] }, token: { answers: ["s3cret"] } } } },
    ]);
    // The agent gets the secret; the event everyone else sees doesn't.
    expect(resolved[0]).toMatchObject({ answers: { db: ["SQLite"], token: ["••••••"] } });
    await session.close();
  });

  it("turns an MCP elicitation form into questions and answers with typed content", async () => {
    const connection = new FakeConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, {}, connection);
    await session.initialize();
    const requested: AgentEvent[] = [];
    session.on("permission.requested", (event) => requested.push(event));

    connection.emit({
      id: 42,
      method: "mcpServer/elicitation/request",
      params: {
        threadId: "thread-native-1",
        turnId: null,
        serverName: "deploy",
        mode: "form",
        _meta: null,
        message: "Where should this deploy?",
        requestedSchema: {
          type: "object",
          properties: {
            region: { type: "string", title: "Region", oneOf: [{ const: "eu-1", title: "Europe" }, { const: "us-1", title: "US" }] },
            replicas: { type: "integer", description: "How many replicas?" },
            confirm: { type: "boolean", title: "Confirm" },
          },
          required: ["region", "replicas"],
        },
      },
    });
    expect(requested[0]).toMatchObject({
      request: {
        kind: "question",
        title: "Where should this deploy?",
        questions: [
          { id: "region", question: "Region", options: [{ label: "Europe" }, { label: "US" }] },
          { id: "replicas", question: "How many replicas?", options: [], allowOther: true, numeric: "integer" },
          { id: "confirm", question: "Confirm", options: [{ label: "Yes" }, { label: "No" }], optional: true },
        ],
      },
    });

    await session.respond("42", {
      behavior: "allow",
      answers: { region: ["Europe"], replicas: ["3"], confirm: ["Yes"] },
    });
    expect(connection.responses).toEqual([
      { id: 42, result: { action: "accept", content: { region: "eu-1", replicas: 3, confirm: true }, _meta: null } },
    ]);
    await session.close();
  });

  it("never offers a URL elicitation for the whole chat", async () => {
    const connection = new FakeConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, {}, connection);
    await session.initialize();
    const requested: AgentEvent[] = [];
    session.on("permission.requested", (event) => requested.push(event));
    connection.emit({
      id: 44,
      method: "mcpServer/elicitation/request",
      params: { threadId: "thread-native-1", serverName: "auth", mode: "url", message: "Sign in", url: "https://example.com/login" },
    });
    expect(requested[0]).toMatchObject({
      request: { kind: "mcp", detail: "https://example.com/login", requiresUserInteraction: true },
    });
    await session.close();
  });

  it("quotes v1 argv so the approval shows the command that will run", async () => {
    const connection = new FakeConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, {}, connection);
    await session.initialize();
    const requested: AgentEvent[] = [];
    session.on("permission.requested", (event) => requested.push(event));
    connection.emit({
      id: 43,
      method: "execCommandApproval",
      params: { conversationId: "thread-native-1", callId: "c", command: ["bash", "-lc", "rm -rf build && make"], cwd: "/work" },
    });
    expect(requested[0]).toMatchObject({ request: { command: "bash -lc 'rm -rf build && make'" } });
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

  describe("Ultra", () => {
    async function ultra(effort: "ultra" | "high") {
      const connection = new FakeConnection();
      const session = new CodexSession(createCodexAdapter().capabilities, { reasoningEffort: effort }, connection);
      await session.initialize();
      const events: AgentEvent[] = [];
      for (const type of ["subagent.started", "subagent.updated", "subagent.completed", "turn.completed"] as const) {
        session.on(type, (event) => events.push(event));
      }
      const activity = (kind: string, name: string) => {
        for (const method of ["item/started", "item/completed"]) {
          connection.emit(notification(method, {
            threadId: "thread-native-1",
            turnId: "turn-native-1",
            item: { type: "subAgentActivity", id: `${kind}-${name}`, kind, agentThreadId: `t-${name}`, agentPath: `/root/${name}`, model: kind === "started" ? "gpt-6.3-astra" : null, reasoningEffort: null },
          }));
        }
      };
      const agentTurn = (method: "turn/started" | "turn/completed", name: string) => connection.emit(notification(method, {
        threadId: `t-${name}`,
        turn: { id: `${name}-turn`, status: method === "turn/started" ? "inProgress" : "completed", items: [], error: null },
      }));
      return { connection, session, events, activity, agentTurn };
    }
    const brief = (event: AgentEvent) => "subagent" in event
      ? [event.type, event.subagent.id, event.subagentId, "state" in event ? event.state : undefined].filter((part) => part !== undefined).join(" ")
      : event.type;

    it("groups the agents a turn delegates to, and ends with the turn once they are done", async () => {
      const { connection, session, events, activity, agentTurn } = await ultra("ultra");
      const turn = session.prompt("work it out");
      await requestMade(connection, "turn/start");
      for (const name of ["alpha", "beta"]) {
        activity("started", name);
        agentTurn("turn/started", name);
      }
      for (const name of ["alpha", "beta"]) {
        activity("completed", name);
        agentTurn("turn/completed", name);
      }
      // The turn goes on, so more agents could come.
      expect(events.filter((event) => event.type === "subagent.completed").map(brief)).toEqual([
        "subagent.completed t-alpha ultra:t-alpha",
        "subagent.completed t-beta ultra:t-alpha",
      ]);
      connection.emit(completedTurn());
      await turn;
      expect(events[0]).toMatchObject({ type: "subagent.started", subagent: { kind: "workflow", workflow: { type: "ultra" } } });
      expect(events[1]).toMatchObject({ type: "subagent.started", subagent: { name: "alpha", model: "gpt-6.3-astra" }, subagentId: "ultra:t-alpha" });
      expect(events.slice(-2).map(brief)).toEqual(["subagent.completed ultra:t-alpha", "turn.completed"]);
      await session.close();
    });

    it("stays open for agents that outlive the turn, and opens again for a follow-up", async () => {
      const { connection, session, events, activity, agentTurn } = await ultra("ultra");
      const turn = session.prompt("work it out");
      await requestMade(connection, "turn/start");
      activity("started", "alpha");
      agentTurn("turn/started", "alpha");
      connection.emit(completedTurn());
      await turn;
      expect(events.some((event) => event.type === "subagent.completed")).toBe(false);
      agentTurn("turn/completed", "alpha");
      expect(events.slice(-2).map(brief)).toEqual(["subagent.completed t-alpha ultra:t-alpha", "subagent.completed ultra:t-alpha"]);
      agentTurn("turn/started", "alpha");
      expect(events.slice(-2).map(brief)).toEqual(["subagent.updated ultra:t-alpha running", "subagent.updated t-alpha ultra:t-alpha running"]);
      agentTurn("turn/completed", "alpha");
      expect(events.slice(-2).map(brief)).toEqual(["subagent.completed t-alpha ultra:t-alpha", "subagent.completed ultra:t-alpha"]);
      await session.close();
    });

    it("leaves agents on their own at any other effort", async () => {
      const { connection, session, events, activity } = await ultra("high");
      const turn = session.prompt("work it out");
      await requestMade(connection, "turn/start");
      activity("started", "alpha");
      activity("completed", "alpha");
      connection.emit(completedTurn());
      await turn;
      expect(events.filter((event) => "subagent" in event).every((event) => event.subagentId === undefined)).toBe(true);
      expect(events.some((event) => "subagent" in event && event.subagent.kind === "workflow")).toBe(false);
      await session.close();
    });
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

    const collab = (id: string, tool: string, status: string, agentsStates: Record<string, unknown>) =>
      notification(status === "inProgress" ? "item/started" : "item/completed", {
        threadId: "thread-native-1",
        turnId: "turn-native-1",
        item: {
          type: "collabAgentToolCall",
          id,
          tool,
          prompt: tool === "spawnAgent" ? "audit the tests" : null,
          // spawnAgent learns its new thread's id only once the spawn is done.
          receiverThreadIds: status === "inProgress" && tool === "spawnAgent" ? [] : ["sub-thread-1"],
          status,
          agentsStates,
        },
      });
    connection.emit(collab("collab-1", "spawnAgent", "inProgress", {}));
    // The spawn completes at once; the agent has only just begun.
    connection.emit(collab("collab-1", "spawnAgent", "completed", {
      "sub-thread-1": { status: "pendingInit", message: null },
    }));
    expect(events.filter((event) => event.type === "subagent.completed")).toEqual([]);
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
    connection.emit(notification("item/completed", {
      threadId: "sub-thread-1",
      turnId: "turn-sub-1",
      item: { type: "agentMessage", id: "msg-1", text: "tests look thin" },
    }));
    // A wait that times out with the agent still running settles nothing.
    connection.emit(collab("collab-2", "wait", "completed", { "sub-thread-1": { status: "running", message: null } }));
    expect(events.filter((event) => event.type === "subagent.completed")).toEqual([]);
    // The agent's own turn ending is its outcome, even if nothing waits on it,
    // and its lifecycle must not leak into this session's turn.
    connection.emit(notification("turn/completed", {
      threadId: "sub-thread-1",
      turn: { id: "turn-sub-1", status: "completed", items: [], error: null },
    }));
    expect(events.filter((event) => event.type === "subagent.completed")).toEqual([expect.objectContaining({
      subagent: { id: "sub-thread-1", native: true },
      outcome: "success",
      summary: "tests look thin",
    })]);
    expect(events.at(-1)).not.toHaveProperty("subagentId");
    // A wait's report refines the card.
    connection.emit(collab("collab-3", "wait", "completed", {
      "sub-thread-1": { status: "completed", message: "Coverage is thin in parser.ts" },
    }));
    // Closing a finished agent leaves its outcome alone.
    connection.emit(collab("collab-4", "closeAgent", "completed", { "sub-thread-1": { status: "shutdown", message: null } }));
    connection.emit(completedTurn());
    await expect(turn).resolves.toMatchObject({ stopReason: "completed" });

    expect(events).toContainEqual(expect.objectContaining({
      type: "subagent.started",
      // Spawned agents outlive the turn; the parent's end must not cancel the card.
      subagent: expect.objectContaining({ id: "sub-thread-1", task: "audit the tests", background: true }),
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
    expect(events.filter((event) => event.type === "subagent.completed").at(-1)).toEqual(expect.objectContaining({
      subagent: expect.objectContaining({ id: "sub-thread-1" }),
      outcome: "success",
      summary: "Coverage is thin in parser.ts",
    }));
    // Closing it afterwards changed nothing.
    expect(events.filter((event) => event.type === "subagent.completed")).toHaveLength(2);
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
    session.on("tool.started", (event) => events.push(event));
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
    // A patch is titled by the file it touches.
    expect(events.find((event) => event.type === "tool.started")).toMatchObject({
      tool: { id: "patch-1", kind: "file_edit", title: "src/a.ts" },
    });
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
    // The failure shows once, as the turn's; no notice repeats it.
    expect(notices.filter((event) => event.type === "notice" && event.level === "error")).toEqual([]);
    await session.close();
  });

  it("does not fail the next queued prompt with the end of a turn an error already failed", async () => {
    const connection = new FakeConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, {}, connection);
    await session.initialize();
    const errors: AgentEvent[] = [];
    session.on("notice", (event) => errors.push(event));
    session.on("turn.failed", (event) => errors.push(event));

    const failing = session.prompt("over quota");
    const queued = session.prompt("next one");
    await requestMade(connection, "turn/start");
    connection.emit(notification("error", {
      threadId: "thread-native-1",
      turnId: "turn-native-1",
      willRetry: false,
      error: { message: "usage limit reached", codexErrorInfo: "usageLimitExceeded", additionalDetails: null },
    }));
    await expect(failing).rejects.toThrow("usage limit reached");
    // The queued prompt starts; then the failed turn's own end arrives.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(connection.requests.filter((request) => request.method === "turn/start")).toHaveLength(2);
    connection.emit(notification("turn/completed", {
      threadId: "thread-native-1",
      turn: { id: "turn-native-1", status: "failed", items: [], error: { message: "usage limit reached" } },
    }));
    connection.emit(completedTurn());
    await expect(queued).resolves.toMatchObject({ stopReason: "completed" });
    expect(errors).toEqual([
      expect.objectContaining({ type: "turn.failed", error: expect.objectContaining({ message: "usage limit reached" }) }),
    ]);
    await session.close();
  });

  it("puts a blank line between reasoning summary sections, streamed and completed", async () => {
    const connection = new FakeConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, {}, connection);
    await session.initialize();
    const reasoning: string[] = [];
    session.on("reasoning.delta", (event) => reasoning.push(event.text));
    let completed: string | undefined;
    session.on("reasoning.completed", (event) => {
      completed = event.text;
    });
    const turn = session.prompt("think");
    await requestMade(connection, "turn/start");
    const base = { threadId: "thread-native-1", turnId: "turn-native-1", itemId: "rs-1" };
    connection.emit(notification("item/reasoning/summaryPartAdded", { ...base, summaryIndex: 0 }));
    connection.emit(notification("item/reasoning/summaryTextDelta", { ...base, summaryIndex: 0, delta: "**Reading**\n\nLooked." }));
    connection.emit(notification("item/reasoning/summaryPartAdded", { ...base, summaryIndex: 1 }));
    connection.emit(notification("item/reasoning/summaryTextDelta", { ...base, summaryIndex: 1, delta: "**Planning**\n\nNext." }));
    connection.emit(notification("item/completed", {
      threadId: "thread-native-1",
      turnId: "turn-native-1",
      item: { type: "reasoning", id: "rs-1", summary: ["**Reading**\n\nLooked.", "**Planning**\n\nNext."], content: [] },
    }));
    connection.emit(completedTurn());
    await turn;
    expect(reasoning.join("")).toBe("**Reading**\n\nLooked.\n\n**Planning**\n\nNext.");
    expect(completed).toBe(reasoning.join(""));
    await session.close();
  });

  it("never sends a sandbox alongside a named permission profile", async () => {
    const connection = new FakeConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, {
      cwd: "/work/project",
      providerOptions: { permissions: "workspace" },
    }, connection);
    await session.initialize();

    const threadParams = asObject(threadRequest(connection)?.params);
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

/** Real app-server traffic recorded from codex-cli 0.155.1 (`cat hello.txt`, read-only). */
function recordedFixture(): CodexRpcMessage[] {
  return readFileSync(
    new URL("../../test/fixtures/codex-0.155.1-read-file.jsonl", import.meta.url),
    "utf8",
  ).split("\n").filter(Boolean).map((line) => JSON.parse(line) as CodexRpcMessage);
}

/** Answers requests with the recorded responses and replays the recorded notification order. */
class RecordedConnection extends FakeConnection {
  readonly frames = recordedFixture();

  override async request(method: string, params: unknown): Promise<unknown> {
    const recorded = (id: number) => this.frames.find((frame) => frame.id === id && frame.method === undefined)?.result;
    if (method === "thread/start") {
      await super.request(method, params);
      // 0.155.1 announces the thread before it answers thread/start.
      const started = this.frames.find((frame) => frame.method === "thread/started");
      if (started) this.emit(started);
      return recorded(2);
    }
    if (method === "turn/start") {
      await super.request(method, params);
      return recorded(3);
    }
    return super.request(method, params);
  }

  replayTurn(): void {
    const turnStarted = this.frames.findIndex((frame) => frame.method === "thread/status/changed");
    for (const frame of this.frames.slice(turnStarted)) {
      if (frame.method !== undefined) this.emit(frame);
    }
  }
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

describe("Codex recorded 0.155.1 stream", () => {
  it("keeps the model when thread/started arrives before the thread/start response", async () => {
    const connection = new RecordedConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, { permissionMode: "read-only" }, connection);
    const started: AgentEvent[] = [];
    session.on("session.started", (event) => started.push(event));
    await session.initialize();
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      nativeSessionId: expect.any(String),
      model: "gpt-6-sol",
      mode: "read-only",
    });
    expect(session.nativeSessionId).toBe(connection.frames.find((frame) => frame.method === "thread/started")
      ? asObject(asObject(connection.frames.find((frame) => frame.method === "thread/started")?.params)["thread"])["id"]
      : undefined);
    await session.close();
  });

  it("normalizes a real command-execution turn end to end", async () => {
    const connection = new RecordedConnection();
    const session = new CodexSession(createCodexAdapter().capabilities, { permissionMode: "read-only" }, connection);
    await session.initialize();
    const events: AgentEvent[] = [];
    session.on("tool.started", (event) => events.push(event));
    session.on("tool.completed", (event) => events.push(event));
    session.on("usage.updated", (event) => events.push(event));
    session.on("limits.updated", (event) => events.push(event));
    const turn = session.prompt("Run 'cat hello.txt' and reply with its contents only.");
    await requestMade(connection, "turn/start");
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    connection.replayTurn();
    const result = await turn;

    expect(result.text).toBe("hello world");
    expect(result.stopReason).toBe("completed");
    expect(events.map((event) => event.type)).toEqual(expect.arrayContaining([
      "tool.started",
      "tool.completed",
      "usage.updated",
      "limits.updated",
    ]));
    const tool = events.find((event) => event.type === "tool.started");
    expect(tool?.type === "tool.started" ? tool.tool.kind : undefined).toBe("shell");
    expect(result.usage?.contextWindow).toBeGreaterThan(0);
    await session.close();
  });
});

describe("Codex JSON-RPC client", () => {
  /** Just enough of a child process: stdin to write to, stdout to answer on. */
  function fakeProcess(): { child: ChildProcessWithoutNullStreams; stdout: PassThrough } {
    const stdout = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout,
      stderr: new PassThrough(),
      exitCode: null,
      signalCode: null,
    }) as unknown as ChildProcessWithoutNullStreams;
    return { child, stdout };
  }

  it("gives up on a request nobody answers once its timeout passes", async () => {
    vi.useFakeTimers();
    try {
      const client = new CodexJsonRpcClient(fakeProcess().child);
      const answer = client.request("initialize", {}, 60_000);
      const settled = expect(answer).rejects.toThrow("did not answer initialize within 60s");
      await vi.advanceTimersByTimeAsync(60_000);
      await settled;
    } finally {
      vi.useRealTimers();
    }
  });

  it("still settles an answer that comes in time", async () => {
    const { child, stdout } = fakeProcess();
    const client = new CodexJsonRpcClient(child);
    const answer = client.request("initialize", {}, 60_000);
    stdout.write(`${JSON.stringify({ id: 1, result: { ok: true } })}\n`);
    await expect(answer).resolves.toEqual({ ok: true });
  });

  it("closes a CodexSession even when turn/interrupt never answers", async () => {
    vi.useFakeTimers();
    try {
      let connectionClosed = false;
      let ended = false;
      const hungConnection: CodexRpcConnection = {
        request(method) {
          if (method === "initialize") return Promise.resolve({});
          if (method === "config/read") return Promise.resolve({ config: {} });
          if (method === "model/list") return Promise.resolve({ data: [] });
          if (method === "thread/start") return Promise.resolve({ thread: { id: "t-hung" }, model: "m1" });
          if (method === "turn/start") return Promise.resolve({ turn: { id: "turn-hung" } });
          if (method === "turn/interrupt") return new Promise(() => {});
          return Promise.resolve({});
        },
        notify() {},
        respond() {},
        respondError() {},
        onMessage() { return () => {}; },
        onInvalidMessage() { return () => {}; },
        onExit() { return () => {}; },
        close() {
          connectionClosed = true;
          return Promise.resolve();
        },
      };
      const session = new CodexSession(createCodexAdapter().capabilities, {}, hungConnection);
      session.on("session.ended", () => { ended = true; });
      await session.initialize();
      const turn = session.prompt("hello");
      const turnRejection = expect(turn).rejects.toThrow("session closed before turn completed");
      await vi.advanceTimersByTimeAsync(10);

      const closing = session.close();
      await vi.advanceTimersByTimeAsync(3_000);
      await closing;
      await turnRejection;

      expect(connectionClosed).toBe(true);
      expect(ended).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
