import { EventEmitter } from "node:events";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acpMcpServer, compareVersions, createAntigravityAdapter, type AntigravityRuntime } from "./antigravity.js";
import { acpToolKind, acpToolName, agyMode, mcpCall, modelList, nearestEffort, promptUsage } from "./antigravity/protocol.js";
import {
  parseCreatedSubagent,
  parseSystemMessages,
  parseTranscriptArgs,
  stripToolTimestamps,
  transcriptPathFor,
  type TranscriptReader,
} from "./antigravity/subagents.js";
import { ProviderNotAuthenticatedError } from "../errors.js";
import type { AgentEvent } from "../types/events.js";
import type { AgentSession, SessionOptions, Turn } from "../types/session.js";

const SESSION = "c850d13f-d737-4047-aa80-b91c66102705";

type Json = Record<string, unknown>;
type Handler = (params: Json, child: FakeAgent) => unknown;

/** The real 1.5.13 session/new answer, trimmed to a few models. */
function sessionState(): Json {
  return {
    sessionId: SESSION,
    models: {
      availableModels: [
        { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
        { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
        { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
        { modelId: "gemini-3.8-flash-low", name: "Gemini 3.8 Flash (Low)" },
        { modelId: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" },
        { modelId: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
        { modelId: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
      ],
      currentModelId: "gemini-4-neon-high",
    },
    modes: {
      currentModeId: "default",
      availableModes: [{ id: "default" }, { id: "accept-edits" }, { id: "auto" }, { id: "plan" }],
    },
    configOptions: configOptions("gemini-4-neon", "high", "default"),
  };
}

function configOptions(model: string, level: string, mode: string): Json[] {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: model,
      options: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
        { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
        { value: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
      ],
    },
    {
      id: "thought_level",
      name: "Thinking Level",
      category: "thought_level",
      type: "select",
      currentValue: level,
      options: ["low", "medium", "high", "xhigh"].map((value) => ({ value, name: value })),
    },
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: mode,
      options: ["default", "accept-edits", "auto", "plan"].map((value) => ({ value, name: value })),
    },
  ];
}

function initializeAnswer(version = "1.5.13", extra: Json = {}): Json {
  return {
    protocolVersion: 1,
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: { image: true, audio: false, embeddedContext: true },
      sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, additionalDirectories: {} },
      _meta: { antigravity: { tier: true, systemPrompt: { append: true } } },
      ...extra,
    },
    agentInfo: { name: "Antigravity ACP Server", version },
    authMethods: [{ id: "oauth-personal" }, { id: "gemini-api-key" }],
  };
}

/** A scripted `agy acp`: answers requests by method, records everything sent. */
class FakeAgent extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 42;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly received: Json[] = [];
  readonly handlers = new Map<string, Handler>();
  /** session/prompt requests not answered yet, oldest first. */
  readonly prompts: Json[] = [];
  #nextId = 1000;

  constructor(version?: string) {
    super();
    let buffer = "";
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.trim()) this.#receive(JSON.parse(line) as Json);
      }
    });
    this.stdin.on("finish", () => this.exit(0));
    this.handlers.set("initialize", () => initializeAnswer(version));
    this.handlers.set("session/new", () => sessionState());
    this.handlers.set("session/resume", () => sessionState());
    this.handlers.set("session/set_config_option", (params) => {
      const options = configOptions("gemini-4-neon", "high", "default").map((option) =>
        option["id"] === params["configId"] ? { ...option, currentValue: params["value"] } : option,
      );
      return { configOptions: options };
    });
    this.handlers.set("session/set_model", () => ({}));
    this.handlers.set("authenticate", () => ({}));
  }

  #receive(message: Json): void {
    this.received.push(message);
    const method = message["method"];
    if (typeof method !== "string" || message["id"] === undefined) return;
    if (method === "session/prompt") {
      this.prompts.push(message);
      return;
    }
    const handler = this.handlers.get(method);
    if (!handler) {
      this.send({ jsonrpc: "2.0", id: message["id"], error: { code: -32601, message: `no ${method}` } });
      return;
    }
    try {
      const result = handler((message["params"] ?? {}) as Json, this);
      this.send({ jsonrpc: "2.0", id: message["id"], result });
    } catch (error) {
      const failure = error as { code?: number; message: string };
      this.send({ jsonrpc: "2.0", id: message["id"], error: { code: failure.code ?? -32603, message: failure.message } });
    }
  }

  send(message: Json): void {
    this.stdout.write(`${JSON.stringify(message)}\n`);
  }

  update(update: Json, sessionId = SESSION): void {
    this.send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
  }

  /** Answer the oldest open prompt. */
  answerPrompt(result: Json = { stopReason: "end_turn" }): void {
    const prompt = this.prompts.shift();
    if (!prompt) throw new Error("no open prompt");
    this.send({ jsonrpc: "2.0", id: prompt["id"], result });
  }

  /** Ask the client something; resolves with its answer. */
  ask(method: string, params: Json): Promise<Json> {
    const id = this.#nextId++;
    return new Promise((resolve) => {
      const check = (): void => {
        const answer = this.received.find((message) => message["id"] === id && message["method"] === undefined);
        if (answer) resolve(answer);
        else setTimeout(check, 1);
      };
      this.send({ jsonrpc: "2.0", id, method, params });
      check();
    });
  }

  sent(method: string): Json[] {
    return this.received.filter((message) => message["method"] === method);
  }

  kill(): boolean {
    this.exit(null, "SIGTERM");
    return true;
  }

  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.signalCode = signal;
    queueMicrotask(() => {
      this.emit("exit", code, signal);
      this.emit("close", code, signal);
    });
  }
}

// The in-memory keys must include the drive that file URLs retain on Windows.
const BRAIN_DIR = resolve("fake", "brain");

class FakeTranscripts implements TranscriptReader {
  readonly #files = new Map<string, Buffer>();

  path(conversationId: string): string {
    return transcriptPathFor(BRAIN_DIR, conversationId);
  }

  append(conversationId: string, record: Json): void {
    this.appendRaw(conversationId, `${JSON.stringify(record)}\n`);
  }

  appendRaw(conversationId: string, text: string): void {
    const file = this.path(conversationId);
    const current = this.#files.get(file) ?? Buffer.alloc(0);
    this.#files.set(file, Buffer.concat([current, Buffer.from(text, "utf8")]));
  }

  async size(path: string): Promise<number | undefined> {
    return this.#files.get(path)?.length;
  }

  async readFrom(path: string, offset: number): Promise<{ bytes: Buffer; nextOffset: number } | undefined> {
    const data = this.#files.get(path);
    if (!data || data.length <= offset) return undefined;
    return { bytes: data.subarray(offset), nextOffset: data.length };
  }
}

interface Harness {
  runtime: AntigravityRuntime;
  agents: Array<{ args: string[]; agent: FakeAgent; env: NodeJS.ProcessEnv | undefined }>;
  transcripts: FakeTranscripts;
  agent(): FakeAgent;
}

function createHarness(setup?: (agent: FakeAgent) => void, version?: string): Harness {
  const agents: Harness["agents"] = [];
  const transcripts = new FakeTranscripts();
  const runtime: AntigravityRuntime = {
    async resolveBinary() {
      return "/fake/bin/agy";
    },
    async probe(_binary, args) {
      return args[0] === "--version" ? "1.5.13\n" : undefined;
    },
    spawn(_binary, args, options) {
      const agent = new FakeAgent(version);
      setup?.(agent);
      agents.push({ args: [...args], agent, env: options.env });
      return agent as unknown as ChildProcessWithoutNullStreams;
    },
    async terminateProcessTree(child) {
      (child as unknown as FakeAgent).kill();
    },
    async readFile(path) {
      return Buffer.from(path.endsWith(".png") ? "PNGDATA" : "file text\n");
    },
    brainDir: BRAIN_DIR,
    transcriptReader: transcripts,
    subagentPollMs: 5,
  };
  return {
    runtime,
    agents,
    transcripts,
    agent() {
      const last = agents[agents.length - 1];
      if (!last) throw new Error("no agent spawned");
      return last.agent;
    },
  };
}

function startSession(harness: Harness, overrides: SessionOptions & { resume?: string } = {}): Promise<AgentSession> {
  return createAntigravityAdapter(harness.runtime).createSession({ cwd: "/work", permissionMode: "ask", ...overrides });
}

async function until(check: () => boolean, label = "condition"): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function record(session: AgentSession): AgentEvent[] {
  const events: AgentEvent[] = [];
  void (async () => {
    for await (const event of session) events.push(event);
  })();
  return events;
}

async function collect(turn: Turn): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of turn) events.push(event);
  return events;
}

describe("Antigravity over ACP", () => {
  it("starts agy acp, opens a session with MCP servers, folders and the system prompt, and sets the mode", async () => {
    const harness = createHarness();
    const session = await startSession(harness, {
      permissionMode: "accept-edits",
      additionalDirectories: ["/work", "/shared"],
      systemPrompt: "Be brief.",
      env: { ELECTRON_RUN_AS_NODE: "1", KEEP: "yes" },
      mcpServers: [
        { name: "klein-computer", command: "/usr/bin/node", args: ["mcp.js"], env: { TOKEN: "t" }, autoApprove: true },
        { name: "remote", url: "http://127.0.0.1:9/mcp" },
      ],
    });
    const { args, agent, env } = harness.agents[0]!;
    expect(args).toEqual(["acp"]);
    expect(env?.["ELECTRON_RUN_AS_NODE"]).toBeUndefined();
    expect(env?.["KEEP"]).toBe("yes");

    const init = agent.sent("initialize")[0]!["params"] as Json;
    expect(init["clientInfo"]).toMatchObject({ name: "klein", title: "Klein" });
    expect(init["clientCapabilities"]).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false });
    // A Google sign-in is agy's own; nothing authenticates without an API key.
    expect(agent.sent("authenticate")).toEqual([]);

    expect(agent.sent("session/new")[0]!["params"]).toEqual({
      cwd: "/work",
      mcpServers: [
        { name: "klein-computer", command: "/usr/bin/node", args: ["mcp.js"], env: [{ name: "TOKEN", value: "t" }] },
        { type: "http", name: "remote", url: "http://127.0.0.1:9/mcp", headers: [] },
      ],
      additionalDirectories: ["/shared"],
      _meta: { antigravity: { systemPrompt: { append: "Be brief." } } },
    });
    expect(agent.sent("session/set_config_option").map((message) => message["params"])).toEqual([
      { sessionId: SESSION, configId: "mode", value: "accept-edits" },
    ]);
    expect(session.nativeSessionId).toBe(SESSION);
    await session.close();
  });

  it("starts in the folder of an added account", async () => {
    const harness = createHarness();
    const session = await startSession(harness, { env: { KLEIN_GEMINI_DIR: "/accounts/work" } });
    expect(harness.agents[0]!.args).toEqual(["acp", "--gemini-dir", "/accounts/work"]);
    await session.close();
  });

  it("authenticates with an account's Gemini API key", async () => {
    const harness = createHarness();
    const session = await startSession(harness, { env: { GEMINI_API_KEY: "key" } });
    expect(harness.agent().sent("authenticate")[0]!["params"]).toEqual({ methodId: "gemini-api-key" });
    await session.close();
  });

  it("sends the system prompt with the first prompt when agy can't append it", async () => {
    const harness = createHarness((agent) =>
      agent.handlers.set("initialize", () => initializeAnswer("1.5.13", { _meta: {} })),
    );
    const session = await startSession(harness, { systemPrompt: "Be brief." });
    const agent = harness.agent();
    expect((agent.sent("session/new")[0]!["params"] as Json)["_meta"]).toBeUndefined();
    const turn = session.prompt("hi");
    await until(() => agent.prompts.length === 1, "prompt");
    expect((agent.prompts[0]!["params"] as Json)["prompt"]).toEqual([
      { type: "text", text: "Be brief." },
      { type: "text", text: "hi" },
    ]);
    agent.answerPrompt();
    await turn;
    session.prompt("again");
    await until(() => agent.prompts.length === 1, "second prompt");
    expect((agent.prompts[0]!["params"] as Json)["prompt"]).toEqual([{ type: "text", text: "again" }]);
    await session.close();
  });

  it("streams thinking, a reply and a command, and sums the turn's usage", async () => {
    const harness = createHarness();
    const session = await startSession(harness);
    const agent = harness.agent();
    const turn = session.prompt("run it");
    const eventsPromise = collect(turn);
    await until(() => agent.prompts.length === 1, "prompt");

    agent.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Let me " } });
    agent.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "check." } });
    agent.update({
      sessionUpdate: "tool_call",
      toolCallId: "call_1",
      name: "run_command",
      kind: "execute",
      status: "in_progress",
      title: "echo hi > out.txt",
      rawInput: { CommandLine: "echo hi > out.txt", Cwd: "/work" },
    });
    agent.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_1",
      status: "completed",
      rawOutput: { commandLine: "echo hi > out.txt", exitCode: 0, combinedOutput: "ok\n", formatted_output: "ok\n" },
    });
    agent.update({ sessionUpdate: "plan", entries: [{ content: "Write file", status: "completed", priority: "high" }] });
    agent.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "do" } });
    agent.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ne" } });
    agent.update({ sessionUpdate: "usage_update", used: 9394, size: 1048576 });
    agent.answerPrompt({
      stopReason: "end_turn",
      usage: { inputTokens: 4000, outputTokens: 44, cachedReadTokens: 7000, thoughtTokens: 10, totalTokens: 11054 },
    });

    const events = await eventsPromise;
    const result = await turn;
    expect(result.text).toBe("done");
    expect(result.stopReason).toBe("completed");
    expect(result.usage).toMatchObject({ inputTokens: 11000, outputTokens: 54, cachedInputTokens: 7000, reasoningTokens: 10 });
    expect(session.usage).toMatchObject({ contextUsed: 9394, contextWindow: 1048576, inputTokens: 11000 });

    const types = events.map((event) => event.type);
    expect(types).toEqual(
      expect.arrayContaining(["reasoning.started", "reasoning.delta", "reasoning.completed", "tool.started", "tool.output", "tool.completed", "checklist.updated", "message.delta", "message.completed", "turn.completed"]),
    );
    const reasoning = events.find((event) => event.type === "reasoning.completed");
    expect(reasoning).toMatchObject({ text: "Let me check." });
    const started = events.find((event) => event.type === "tool.started");
    expect(started).toMatchObject({ tool: { id: "call_1", name: "run_command", kind: "shell", title: "echo hi > out.txt" } });
    expect(events.find((event) => event.type === "tool.output")).toMatchObject({ chunk: "ok\n" });
    expect(events.find((event) => event.type === "tool.completed")).toMatchObject({ outcome: "success", result: { exitCode: 0 } });
    expect(events.find((event) => event.type === "checklist.updated")).toMatchObject({
      items: [{ text: "Write file", status: "completed" }],
      source: "plan",
    });
    expect(session.taskState).toBeDefined();
    await session.close();
  });

  it("asks before a command and answers with the option Klein's choice picks", async () => {
    const harness = createHarness();
    const session = await startSession(harness);
    const agent = harness.agent();
    const events = record(session);
    session.prompt("go");
    await until(() => agent.prompts.length === 1, "prompt");

    const options = [
      { optionId: "remember-this-command", name: "Allow Always (risky)", kind: "allow_always" },
      { optionId: "run-this-time", name: "Allow", kind: "allow_once" },
      { optionId: "stop-this-command", name: "Deny", kind: "reject_once" },
    ];
    const toolCall = {
      sessionUpdate: "tool_call",
      toolCallId: "call_2",
      name: "run_command",
      kind: "execute",
      status: "pending",
      title: "rm -rf build",
      rawInput: { CommandLine: "rm -rf build", Cwd: "/work" },
    };
    const first = agent.ask("session/request_permission", { sessionId: SESSION, toolCall, options });
    await until(() => events.some((event) => event.type === "permission.requested"), "permission");
    const requested = events.find((event) => event.type === "permission.requested");
    if (requested?.type !== "permission.requested") throw new Error("no permission");
    expect(requested.request).toMatchObject({ kind: "shell", title: "Run a command", command: "rm -rf build", cwd: "/work" });
    await session.respond(requested.request.id, { behavior: "allow", scope: "session" });
    expect((await first)["result"]).toEqual({ outcome: { outcome: "selected", optionId: "remember-this-command" } });

    const second = agent.ask("session/request_permission", { sessionId: SESSION, toolCall: { ...toolCall, toolCallId: "call_3" }, options });
    await until(() => events.filter((event) => event.type === "permission.requested").length === 2, "second permission");
    const next = events.filter((event) => event.type === "permission.requested")[1];
    if (next?.type !== "permission.requested") throw new Error("no permission");
    await session.respond(next.request.id, { behavior: "deny" });
    expect((await second)["result"]).toEqual({ outcome: { outcome: "selected", optionId: "stop-this-command" } });
    await session.close();
  });

  it("turns agy's interaction prompts into questions", async () => {
    const harness = createHarness();
    const session = await startSession(harness);
    const agent = harness.agent();
    const events = record(session);
    session.prompt("go");
    await until(() => agent.prompts.length === 1, "prompt");
    const answer = agent.ask("session/request_permission", {
      sessionId: SESSION,
      toolCall: { toolCallId: "interaction_9960062f", status: "pending", title: "Which label?", rawInput: {} },
      options: [
        { optionId: "1", name: "Verified", kind: "allow_once" },
        { optionId: "2", name: "Needs review", kind: "allow_once" },
      ],
    });
    await until(() => events.some((event) => event.type === "permission.requested"), "question");
    const requested = events.find((event) => event.type === "permission.requested");
    if (requested?.type !== "permission.requested") throw new Error("no question");
    expect(requested.request).toMatchObject({
      kind: "question",
      requiresUserInteraction: true,
      questions: [{ id: "answer", question: "Which label?", options: [{ label: "Verified" }, { label: "Needs review" }] }],
    });
    await session.respond(requested.request.id, { behavior: "allow", answers: { answer: ["Needs review"] } });
    expect((await answer)["result"]).toEqual({ outcome: { outcome: "selected", optionId: "2" } });
    await session.close();
  });

  it("approves on its own in full access and for MCP servers that ask the user themselves", async () => {
    const harness = createHarness();
    const session = await startSession(harness, {
      permissionMode: "full-auto",
      mcpServers: [{ name: "klein-computer", command: "node", autoApprove: true }],
    });
    const agent = harness.agent();
    expect(agent.sent("session/set_config_option").map((message) => (message["params"] as Json)["value"])).toEqual(["auto"]);
    const options = [
      { optionId: "a", name: "Allow", kind: "allow_once" },
      { optionId: "d", name: "Deny", kind: "reject_once" },
    ];
    const answer = await agent.ask("session/request_permission", {
      sessionId: SESSION,
      toolCall: { toolCallId: "c", kind: "execute", rawInput: { CommandLine: "make" } },
      options,
    });
    expect(answer["result"]).toEqual({ outcome: { outcome: "selected", optionId: "a" } });

    await session.setPermissionMode("ask");
    const mcp = await agent.ask("session/request_permission", {
      sessionId: SESSION,
      toolCall: { toolCallId: "m", title: "Run mcp_klein-computer_click?", _meta: { is_mcp_tool_call: true }, rawInput: { server: "klein-computer", tool: "click" } },
      options,
    });
    expect(mcp["result"]).toEqual({ outcome: { outcome: "selected", optionId: "a" } });

    // As agy 1.5.13 really sends it: only the tool's name says which server.
    const named = await agent.ask("session/request_permission", {
      sessionId: SESSION,
      toolCall: { toolCallId: "n", name: "mcp_klein-computer_click", status: "pending", rawInput: { toolSummary: "Click" } },
      options,
    });
    expect(named["result"]).toEqual({ outcome: { outcome: "selected", optionId: "a" } });
    await session.close();
  });

  it("shows an edit's diff from its approval through to the changed file", async () => {
    const harness = createHarness();
    const session = await startSession(harness, { permissionMode: "accept-edits" });
    const agent = harness.agent();
    const turn = session.prompt("edit");
    const eventsPromise = collect(turn);
    await until(() => agent.prompts.length === 1, "prompt");
    agent.update({
      sessionUpdate: "tool_call",
      toolCallId: "edit-1",
      title: "Run edit_file?",
      kind: "edit",
      status: "pending",
      content: [{ type: "diff", path: "/work/app.ts", oldText: "const target = 10;", newText: "const target = 100;" }],
      locations: [{ path: "/work/app.ts", line: 7 }],
      rawInput: { TargetContent: "const target = 10;", ReplacementContent: "const target = 100;", TargetFile: "/work/app.ts" },
    });
    agent.update({ sessionUpdate: "tool_call_update", toolCallId: "edit-1", status: "in_progress", title: "Running edit_file", rawInput: { file_path: "/work/app.ts" } });
    agent.update({ sessionUpdate: "tool_call_update", toolCallId: "edit-1", status: "completed", rawOutput: "Tool execution" });
    agent.answerPrompt();
    const events = await eventsPromise;
    const result = await turn;

    expect(events.find((event) => event.type === "tool.started")).toMatchObject({
      tool: { name: "edit_file", kind: "file_edit", input: { file_path: "/work/app.ts", old_string: "const target = 10;", new_string: "const target = 100;" } },
    });
    expect(result.filesChanged).toEqual([
      { path: "/work/app.ts", kind: "modify", diff: "@@ -1,1 +1,1 @@\n-const target = 10;\n+const target = 100;" },
    ]);
    await session.close();
  });

  it("stops a turn with session/cancel and cancels what it was asking", async () => {
    const harness = createHarness();
    const session = await startSession(harness);
    const agent = harness.agent();
    const events = record(session);
    const turn = session.prompt("long job");
    await until(() => agent.prompts.length === 1, "prompt");
    agent.update({ sessionUpdate: "tool_call", toolCallId: "t", name: "run_command", kind: "execute", status: "in_progress", rawInput: { CommandLine: "sleep 100" } });
    const permission = agent.ask("session/request_permission", {
      sessionId: SESSION,
      toolCall: { toolCallId: "p", kind: "execute", rawInput: { CommandLine: "make" } },
      options: [{ optionId: "a", name: "Allow", kind: "allow_once" }],
    });
    await until(() => events.some((event) => event.type === "permission.requested"), "permission");

    await session.interrupt();
    expect(agent.sent("session/cancel")[0]!["params"]).toEqual({ sessionId: SESSION });
    expect((await permission)["result"]).toEqual({ outcome: { outcome: "cancelled" } });
    expect(events.some((event) => event.type === "permission.resolved" && event.behavior === "canceled")).toBe(true);

    agent.answerPrompt({ stopReason: "cancelled" });
    const result = await turn;
    expect(result.stopReason).toBe("interrupted");
    expect(events.find((event) => event.type === "tool.completed")).toMatchObject({ toolId: "t", outcome: "canceled" });
    await session.close();
  });

  it("steers a queued prompt into the running turn on agy 1.5", async () => {
    const harness = createHarness();
    const session = await startSession(harness);
    const agent = harness.agent();
    const first = session.prompt("first");
    await until(() => agent.prompts.length === 1, "prompt");
    const second = session.prompt("also this");
    expect(session.queuedTurns.map((queued) => queued.turnId)).toEqual([second.turnId]);
    expect(await session.steer(second.turnId)).toBe(true);
    await until(() => agent.prompts.length === 2, "steered prompt");
    expect((agent.prompts[1]!["params"] as Json)["prompt"]).toEqual([{ type: "text", text: "also this" }]);

    // agy answers the running prompt and goes on under the new one.
    agent.answerPrompt({ stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 1 } });
    agent.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "both done" } });
    agent.answerPrompt({ stopReason: "end_turn", usage: { inputTokens: 20, outputTokens: 2 } });
    const [a, b] = await Promise.all([first, second]);
    expect(a.turnId).toBe(first.turnId);
    expect(b).toBe(a);
    expect(a.text).toBe("both done");
    expect(a.usage).toMatchObject({ inputTokens: 30, outputTokens: 3 });
    await session.close();
  });

  it("stops and runs a steered prompt next on agy older than 1.5", async () => {
    const harness = createHarness(undefined, "1.4.2");
    const session = await startSession(harness);
    const agent = harness.agent();
    const first = session.prompt("first");
    await until(() => agent.prompts.length === 1, "prompt");
    const second = session.prompt("instead");
    await session.steer(second.turnId);
    expect(agent.sent("session/cancel")).toHaveLength(1);
    agent.answerPrompt({ stopReason: "cancelled" });
    expect((await first).stopReason).toBe("interrupted");
    await until(() => agent.prompts.length === 1, "next prompt");
    agent.answerPrompt();
    await second;
    await session.close();
  });

  it("lists model families with the thinking levels each offers, and switches model and effort live", async () => {
    const harness = createHarness();
    const session = await startSession(harness);
    const agent = harness.agent();
    const models = await session.listModels();
    expect(models.find((model) => model.id === "gemini-4-neon")).toMatchObject({
      displayName: "Gemini 4 Neon",
      isDefault: true,
      reasoningEfforts: ["low", "high", "xhigh"],
      defaultReasoningEffort: "high",
      provider: "google",
    });
    expect(models.find((model) => model.id === "claude-opus-5-5")).toMatchObject({ reasoningEfforts: ["medium"], provider: "anthropic" });
    expect(models.find((model) => model.id === "gpt-oss-120b-medium")?.reasoningEfforts).toBeUndefined();

    await session.setModel("gemini-3.8-flash");
    expect(agent.sent("session/set_config_option").at(-1)!["params"]).toEqual({ sessionId: SESSION, configId: "model", value: "gemini-3.8-flash" });

    // A model-and-level id from an older chat goes to session/set_model whole.
    await session.setModel("gemini-3.8-flash-high");
    expect(agent.sent("session/set_model")[0]!["params"]).toEqual({ sessionId: SESSION, modelId: "gemini-3.8-flash-high" });

    // Flash offers low and high: "minimal" rounds to low.
    const turn = session.prompt("quick one", { reasoningEffort: "minimal" });
    await until(() => agent.prompts.length === 1, "prompt");
    expect(agent.sent("session/set_config_option").at(-1)!["params"]).toEqual({ sessionId: SESSION, configId: "thought_level", value: "low" });
    agent.answerPrompt();
    await turn;
    await expect(session.setModel("no-such-model")).rejects.toThrow(/no model "no-such-model"/);
    await session.close();
  });

  it("resumes a saved session and puts the chat's model back", async () => {
    const harness = createHarness();
    const session = await startSession(harness, { resume: "saved-1", model: "claude-opus-5-5" });
    const agent = harness.agent();
    expect(agent.sent("session/new")).toEqual([]);
    expect(agent.sent("session/resume")[0]!["params"]).toMatchObject({ sessionId: "saved-1", cwd: "/work" });
    expect(agent.sent("session/set_config_option")[0]!["params"]).toEqual({ sessionId: "saved-1", configId: "model", value: "claude-opus-5-5" });
    expect(session.nativeSessionId).toBe("saved-1");
    await session.close();
  });

  it("loads (and ignores the replay of) a session where resume isn't offered", async () => {
    const harness = createHarness((agent) => {
      agent.handlers.set("initialize", () =>
        initializeAnswer("1.5.13", { sessionCapabilities: { load: {} } }),
      );
      agent.handlers.set("session/load", (_params, self) => {
        self.update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "old question" } });
        self.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old answer" } });
        return sessionState();
      });
    });
    const session = await startSession(harness, { resume: "saved-2" });
    const events = record(session);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(events.some((event) => event.type === "message.delta")).toBe(false);
    await session.close();
  });

  it("says to sign in when agy isn't signed in", async () => {
    const harness = createHarness((agent) =>
      agent.handlers.set("session/new", () => {
        throw Object.assign(new Error("Authentication required"), { code: -32000 });
      }),
    );
    await expect(startSession(harness)).rejects.toBeInstanceOf(ProviderNotAuthenticatedError);
  });

  it("fails a turn agy refuses as a usage limit, so another account can take over", async () => {
    const harness = createHarness();
    const session = await startSession(harness);
    const agent = harness.agent();
    const events = record(session);
    const turn = session.prompt("go");
    await until(() => agent.prompts.length === 1, "prompt");
    agent.answerPrompt({ stopReason: "refusal" });
    await expect(turn).rejects.toThrow(/quota/);
    expect(events.find((event) => event.type === "turn.failed")).toMatchObject({ error: { code: "RESOURCE_EXHAUSTED" } });
    await session.close();
  });

  it("reports an output limit as a limit the agent can continue past", async () => {
    const harness = createHarness();
    const session = await startSession(harness);
    const agent = harness.agent();
    const turn = session.prompt("go");
    await until(() => agent.prompts.length === 1, "prompt");
    agent.answerPrompt({ stopReason: "max_tokens" });
    expect(await turn).toMatchObject({ stopReason: "limit", stopContinuable: true });
    await session.close();
  });

  it("sends images inline and text files embedded", async () => {
    const harness = createHarness();
    const session = await startSession(harness);
    const agent = harness.agent();
    session.prompt([
      { type: "text", text: "look" },
      { type: "image", path: "/work/shot.png" },
      { type: "file", path: "/work/notes.md" },
      { type: "file", path: "/work/paper.pdf" },
    ]);
    await until(() => agent.prompts.length === 1, "prompt");
    // On Windows the URLs carry the drive: file:///D:/work/...
    const uri = (path: string) => pathToFileURL(path).href;
    expect((agent.prompts[0]!["params"] as Json)["prompt"]).toEqual([
      { type: "text", text: "look" },
      { type: "image", mimeType: "image/png", data: Buffer.from("PNGDATA").toString("base64"), uri: uri("/work/shot.png") },
      { type: "resource", resource: { uri: uri("/work/notes.md"), mimeType: "text/plain", text: "file text\n" } },
      { type: "resource_link", uri: uri("/work/paper.pdf"), name: "paper.pdf", mimeType: "application/pdf" },
    ]);
    await session.close();
  });

  it("fails the running turn when agy exits mid-turn", async () => {
    const harness = createHarness();
    const session = await startSession(harness);
    const agent = harness.agent();
    const turn = session.prompt("go");
    await until(() => agent.prompts.length === 1, "prompt");
    agent.stderr.write("panic: boom\n");
    agent.exit(2);
    await expect(turn).rejects.toThrow(/exited with code 2: panic: boom/);
  });

  it("announces model changes agy makes itself", async () => {
    const harness = createHarness();
    const session = await startSession(harness);
    const agent = harness.agent();
    const events = record(session);
    agent.update({ sessionUpdate: "config_option_update", configOptions: configOptions("claude-opus-5-5", "medium", "default") });
    await until(() => events.some((event) => event.type === "model.changed"), "model change");
    expect(events.find((event) => event.type === "model.changed")).toMatchObject({ model: "claude-opus-5-5" });
    expect(events.find((event) => event.type === "effort.changed")).toMatchObject({ effort: "medium" });
    await session.close();
  });

  it("tracks parallel background invoke_subagent calls live past end_turn via transcripts", async () => {
    const harness = createHarness();
    const session = await startSession(harness);
    expect(session.capabilities.subagents).toBe("native");
    const agent = harness.agent();
    const events = record(session);
    const turn = session.prompt("audit everything");
    await until(() => agent.prompts.length === 1, "prompt");

    // ACP launches two parallel subagents and immediately marks the invoke_subagent tool calls completed.
    agent.update({
      sessionUpdate: "tool_call",
      toolCallId: "call_a",
      name: "invoke_subagent",
      status: "in_progress",
      kind: "other",
      rawInput: { TypeName: "research", Role: "Backend Audit", Prompt: "Audit backend editor stack" },
    });
    agent.update({ sessionUpdate: "tool_call_update", toolCallId: "call_a", name: "invoke_subagent", status: "completed" });
    agent.update({
      sessionUpdate: "tool_call",
      toolCallId: "call_b",
      name: "invoke_subagent",
      status: "in_progress",
      kind: "other",
      rawInput: { TypeName: "research", Role: "Frontend Audit", Prompt: "Audit frontend state flows" },
    });
    agent.update({ sessionUpdate: "tool_call_update", toolCallId: "call_b", name: "invoke_subagent", status: "completed" });
    agent.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Started two audits." } });
    // Turn finishes while both subagents are still running in the background.
    agent.answerPrompt();
    await turn;
    await until(() => events.some((event) => event.type === "turn.completed"), "turn completed");

    const started = events.filter((event) => event.type === "subagent.started");
    expect(started).toMatchObject([
      { subagent: { id: "call_a", name: "Backend Audit", task: "Audit backend editor stack", native: true, background: true } },
      { subagent: { id: "call_b", name: "Frontend Audit", task: "Audit frontend state flows", native: true, background: true } },
    ]);
    expect(events.filter((event) => event.type === "subagent.completed")).toEqual([]);

    // Parent transcript records the two spawned conversation ids.
    const childA = "42bd9824-91d8-4eee-8f49-27b93aad102e";
    const childB = "90b0103f-e4a5-4b65-ac7c-0a18a0a96fb7";
    harness.transcripts.append(SESSION, {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [
        { name: "invoke_subagent", args: { Role: '"Backend Audit"', Prompt: '"Audit backend editor stack"', TypeName: '"research"' } },
        { name: "invoke_subagent", args: { Role: '"Frontend Audit"', Prompt: '"Audit frontend state flows"', TypeName: '"research"' } },
      ],
    });
    harness.transcripts.append(SESSION, {
      step_index: 2,
      type: "GENERIC",
      status: "DONE",
      content: `Created At: 2026-11-30T09:16:31+01:00\nCreated the following subagent:\n${JSON.stringify({
        conversationId: childA,
        logAbsoluteUri: pathToFileURL(harness.transcripts.path(childA)).href,
      })}\nThe subagent will send you a message when it has completed its task.`,
    });
    harness.transcripts.append(SESSION, {
      step_index: 3,
      type: "GENERIC",
      status: "DONE",
      content: `Created the following subagent:\n${JSON.stringify({ conversationId: childB })}`,
    });

    // Child A streams thinking and a file read live; Child B runs a shell command and an edit.
    harness.transcripts.append(childA, {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      thinking: "Inspecting server routes first.",
      tool_calls: [{ name: "read_file", args: { Path: '"/work/server.ts"', StartLine: "1", EndLine: "50" } }],
    });
    harness.transcripts.append(childA, {
      step_index: 2,
      type: "GENERIC",
      status: "DONE",
      content: "Created At: 2026-11-30T09:16:33+01:00\nCompleted At: 2026-11-30T09:16:33+01:00\n1: export const ok = true;",
    });
    // Child A sends its report back via send_message (should not clutter its tool list).
    harness.transcripts.append(childA, {
      step_index: 3,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [{ name: "send_message", args: { Recipient: JSON.stringify(SESSION), Message: '"Found 1 backend bug."' } }],
    });
    harness.transcripts.append(childA, { step_index: 4, type: "GENERIC", status: "DONE", content: "Sent." });

    harness.transcripts.append(childB, {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [
        { name: "edit_file", args: { Path: '"/work/ui.ts"', Target: '"old"', Replacement: '"new"' } },
      ],
    });

    await until(() => events.some((event) => event.type === "tool.started" && event.subagentId === "call_b"), "child B tool started");

    // Child A's scoped activity landed under call_a without send_message noise.
    expect(events.filter((event) => event.subagentId === "call_a" && event.type === "reasoning.completed")).toMatchObject([
      { text: "Inspecting server routes first." },
    ]);
    expect(events.filter((event) => event.subagentId === "call_a" && event.type === "tool.started")).toMatchObject([
      { tool: { name: "read_file", kind: "file_read", title: "/work/server.ts" } },
    ]);
    expect(events.filter((event) => event.subagentId === "call_a" && event.type === "tool.output")).toMatchObject([
      { chunk: "1: export const ok = true;" },
    ]);
    expect(events.filter((event) => event.subagentId === "call_b" && event.type === "tool.started")).toMatchObject([
      { tool: { name: "edit_file", kind: "file_edit", input: { file_path: "/work/ui.ts", old_string: "old", new_string: "new" } } },
    ]);

    // Parent receives Child A's and Child B's completion messages.
    harness.transcripts.append(SESSION, {
      step_index: 5,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T08:16:34Z sender=${childA} priority=MESSAGE_PRIORITY_HIGH content=Found 1 backend bug.\n</SYSTEM_MESSAGE>`,
    });
    harness.transcripts.append(SESSION, {
      step_index: 6,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T08:16:35Z sender=${childB} priority=MESSAGE_PRIORITY_HIGH content=Frontend looks clean.\n</SYSTEM_MESSAGE>`,
    });

    await until(() => events.filter((event) => event.type === "subagent.completed").length === 2, "both completed");
    expect(events.filter((event) => event.type === "subagent.completed")).toMatchObject([
      { subagent: { id: "call_a", name: "Backend Audit" }, outcome: "success", summary: "Found 1 backend bug." },
      { subagent: { id: "call_b", name: "Frontend Audit" }, outcome: "success", summary: "Frontend looks clean." },
    ]);
    // Child B's still-open edit_file tool was closed cleanly when Child B settled.
    expect(events.some((event) => event.type === "tool.completed" && event.subagentId === "call_b")).toBe(true);
    await session.close();
  });

  it("tracks nested subagents and handles manage_subagents kill and kill_all", async () => {
    const harness = createHarness();
    const session = await startSession(harness);
    const agent = harness.agent();
    const events = record(session);
    const turn = session.prompt("orchestrate");
    await until(() => agent.prompts.length === 1, "prompt");

    agent.update({
      sessionUpdate: "tool_call",
      toolCallId: "call_parent",
      name: "invoke_subagent",
      status: "in_progress",
      rawInput: { TypeName: "self", Role: "Lead", Prompt: "Delegate deeper" },
    });
    agent.update({ sessionUpdate: "tool_call_update", toolCallId: "call_parent", name: "invoke_subagent", status: "completed" });

    const leadConv = "11111111-1111-1111-1111-111111111111";
    const leafConv = "22222222-2222-2222-2222-222222222222";
    harness.transcripts.append(SESSION, {
      step_index: 1,
      type: "GENERIC",
      status: "DONE",
      content: `Created the following subagent:\n${JSON.stringify({ conversationId: leadConv })}`,
    });
    harness.transcripts.append(leadConv, {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [{ name: "invoke_subagent", args: { Role: '"Leaf Worker"', Prompt: '"Check tests"', TypeName: '"research"' } }],
    });
    harness.transcripts.append(leadConv, {
      step_index: 2,
      type: "GENERIC",
      status: "DONE",
      content: `Created the following subagent:\n${JSON.stringify({ conversationId: leafConv })}`,
    });
    harness.transcripts.append(leafConv, {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [{ name: "run_command", args: { CommandLine: '"pnpm test"' } }],
    });

    await until(() => events.some((event) => event.type === "tool.started" && event.tool.name === "run_command"), "nested tool");
    const nestedStart = events.find((event) => event.type === "subagent.started" && event.subagentId === "call_parent");
    expect(nestedStart).toMatchObject({
      subagent: { name: "Leaf Worker", task: "Check tests", native: true, background: true },
      subagentId: "call_parent",
    });

    // Parent kills the Lead subagent via manage_subagents; both Leaf and Lead settle as canceled.
    agent.update({
      sessionUpdate: "tool_call",
      toolCallId: "kill_1",
      name: "manage_subagents",
      status: "in_progress",
      rawInput: { Action: "kill", ConversationIds: [leadConv] },
    });
    agent.update({ sessionUpdate: "tool_call_update", toolCallId: "kill_1", name: "manage_subagents", status: "completed" });

    await until(() => events.filter((event) => event.type === "subagent.completed").length === 2, "both canceled");
    expect(events.filter((event) => event.type === "subagent.completed")).toMatchObject([
      { subagent: { name: "Leaf Worker" }, outcome: "canceled", subagentId: "call_parent" },
      { subagent: { id: "call_parent", name: "Lead" }, outcome: "canceled" },
    ]);
    agent.answerPrompt();
    await turn;
    await session.close();
  });

  it("completes failed invoke_subagent launches and synchronous browser_subagent calls", async () => {
    const harness = createHarness();
    const session = await startSession(harness);
    const agent = harness.agent();
    const events = record(session);
    const turn = session.prompt("try both");
    await until(() => agent.prompts.length === 1, "prompt");

    agent.update({
      sessionUpdate: "tool_call",
      toolCallId: "bad_sub",
      name: "invoke_subagent",
      status: "in_progress",
      rawInput: { TypeName: "missing", Role: "Missing", Prompt: "nope" },
    });
    agent.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "bad_sub",
      name: "invoke_subagent",
      status: "failed",
      rawOutput: { output: "unknown subagent type" },
    });

    agent.update({
      sessionUpdate: "tool_call",
      toolCallId: "browse_1",
      name: "browser_subagent",
      status: "in_progress",
      rawInput: { TaskName: "Check UI", Task: "Inspect dashboard" },
    });
    agent.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "browse_1",
      name: "browser_subagent",
      status: "completed",
      rawOutput: { output: "Dashboard renders cleanly." },
    });

    agent.answerPrompt();
    await turn;
    await until(() => events.some((event) => event.type === "turn.completed"), "turn completed");
    expect(events.filter((event) => event.type === "subagent.completed")).toMatchObject([
      { subagent: { id: "bad_sub", name: "Missing", background: true }, outcome: "error", summary: "unknown subagent type" },
      { subagent: { id: "browse_1", name: "Check UI" }, outcome: "success", summary: "Dashboard renders cleanly." },
    ]);
    await session.close();
  });

  it("skips historical subagents from before session/resume", async () => {
    const harness = createHarness();
    const oldChild = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    harness.transcripts.append("saved-resume", {
      step_index: 1,
      type: "GENERIC",
      status: "DONE",
      content: `Created the following subagent:\n${JSON.stringify({ conversationId: oldChild })}`,
    });
    harness.transcripts.append("saved-resume", {
      step_index: 2,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T08:00:00Z sender=${oldChild} priority=MESSAGE_PRIORITY_HIGH content=old result\n</SYSTEM_MESSAGE>`,
    });

    const session = await startSession(harness, { resume: "saved-resume" });
    const agent = harness.agent();
    const events = record(session);
    const turn = session.prompt("new subagent");
    await until(() => agent.prompts.length === 1, "prompt");

    agent.update(
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_new",
        name: "invoke_subagent",
        status: "in_progress",
        rawInput: { TypeName: "research", Role: "Fresh Check", Prompt: "Check now" },
      },
      "saved-resume",
    );
    agent.update({ sessionUpdate: "tool_call_update", toolCallId: "call_new", name: "invoke_subagent", status: "completed" }, "saved-resume");
    const newChild = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    harness.transcripts.append("saved-resume", {
      step_index: 3,
      type: "GENERIC",
      status: "DONE",
      content: `Created the following subagent:\n${JSON.stringify({ conversationId: newChild })}`,
    });
    harness.transcripts.append("saved-resume", {
      step_index: 4,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T08:10:00Z sender=${newChild} priority=MESSAGE_PRIORITY_HIGH content=fresh result\n</SYSTEM_MESSAGE>`,
    });

    await until(() => events.some((event) => event.type === "subagent.completed"), "new completed");
    expect(events.filter((event) => event.type === "subagent.started")).toHaveLength(1);
    expect(events.filter((event) => event.type === "subagent.completed")).toMatchObject([
      { subagent: { id: "call_new", name: "Fresh Check" }, outcome: "success", summary: "fresh result" },
    ]);
    agent.answerPrompt();
    await turn;
    await session.close();
  });
});

describe("Antigravity ACP helpers", () => {
  it("parses Antigravity transcript subagent helpers", () => {
    expect(parseTranscriptArgs({ Path: '"/work/a.ts"', StartLine: "1", Raw: "not-json" })).toEqual({
      Path: "/work/a.ts",
      StartLine: 1,
      Raw: "not-json",
    });
    const transcriptPath = resolve("fake", "test transcript.jsonl");
    const created = { conversationId: "abc-123", logAbsoluteUri: pathToFileURL(transcriptPath).href };
    expect(
      parseCreatedSubagent(`Created At: x\nCreated the following subagent:\n${JSON.stringify(created)}\nDone.`),
    ).toEqual({ conversationId: "abc-123", transcriptPath });
    expect(
      parseSystemMessages(
        "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T08:16:35Z sender=abc-123 priority=MESSAGE_PRIORITY_HIGH content=Line 1\nLine 2\n</SYSTEM_MESSAGE>",
      ),
    ).toEqual([{ sender: "abc-123", content: "Line 1\nLine 2" }]);
    expect(stripToolTimestamps("Created At: a\nCompleted At: b\nCreated At: a\nhello\n")).toBe("hello");
  });

  it("names tools from agy's name field or title", () => {
    expect(acpToolName({ name: "run_command", title: "echo" })).toBe("run_command");
    expect(acpToolName({ title: "Running search_web" })).toBe("search_web");
    expect(acpToolName({ title: "Run edit_file?" })).toBe("edit_file");
    expect(acpToolName({ title: "MCP Tool click" })).toBe("call_mcp_tool");
    expect(acpToolKind({ kind: "execute" }, "anything")).toBe("shell");
    expect(acpToolKind({}, "invoke_subagent")).toBe("task");
    expect(acpToolKind({ _meta: { is_mcp_tool_call: true } }, "invoke_subagent")).toBe("mcp");
    expect(acpToolKind({}, "view_file")).toBe("file_read");
    expect(acpToolKind({ kind: "fetch" }, "x")).toBe("web");
  });

  it("tells an MCP call's server from its tool", () => {
    const servers = ["klein-computer", "klein", "smoke"];
    expect(mcpCall({ name: "mcp_smoke_secret_word" }, servers)).toEqual({ server: "smoke", tool: "secret_word" });
    expect(mcpCall({ name: "mcp_klein-computer_click" }, servers)).toEqual({ server: "klein-computer", tool: "click" });
    expect(mcpCall({ name: "mcp_klein_computer_click" }, servers)).toEqual({ server: "klein-computer", tool: "click" });
    expect(mcpCall({ name: "mcp_klein_list_threads" }, servers)).toEqual({ server: "klein", tool: "list_threads" });
    expect(mcpCall({ title: "MCP Tool click", rawInput: { ServerName: "x", ToolName: "click" } })).toEqual({ server: "x", tool: "click" });
    expect(mcpCall({ name: "run_command" }, servers)).toBeUndefined();
  });

  it("maps Klein's modes and efforts onto agy's", () => {
    const modes = ["default", "accept-edits", "auto", "plan"];
    expect(agyMode("read-only", modes)).toBe("plan");
    expect(agyMode("ask", modes)).toBe("default");
    expect(agyMode("accept-edits", modes)).toBe("accept-edits");
    expect(agyMode("full-auto", modes)).toBe("auto");
    expect(agyMode("full-auto", ["default", "accept-edits"])).toBe("accept-edits");
    expect(nearestEffort("max", ["low", "medium", "high", "xhigh"])).toBe("xhigh");
    expect(nearestEffort("max", ["low", "high"])).toBe("high");
    expect(nearestEffort("minimal", ["low", "high"])).toBe("low");
    expect(nearestEffort("medium", ["low", "high"])).toBe("high");
  });

  it("counts Gemini's cached input and thinking inside the totals", () => {
    expect(promptUsage({ inputTokens: 1, outputTokens: 2, cachedReadTokens: 3, thoughtTokens: 4 })).toEqual({
      inputTokens: 4,
      outputTokens: 6,
      cachedInputTokens: 3,
      reasoningTokens: 4,
    });
  });

  it("falls back to the plain model list without config options", () => {
    expect(modelList({ models: { availableModels: [{ modelId: "a-high", name: "A (High)" }] } })).toEqual([
      { id: "a-high", displayName: "A (High)" },
    ]);
  });

  it("compares versions and shapes MCP servers", () => {
    expect(compareVersions("1.5.13", "1.5.0")).toBeGreaterThan(0);
    expect(compareVersions("1.4.9", "1.5")).toBeLessThan(0);
    expect(acpMcpServer({ name: "s", url: "http://x" })).toEqual({ type: "http", name: "s", url: "http://x", headers: [] });
  });
});

describe("Antigravity swarms", () => {
  let brain: string;
  beforeEach(() => {
    brain = mkdtempSync(join(tmpdir(), "klein-swarm-"));
    mkdirSync(join(brain, SESSION, ".system_generated", "swarm"), { recursive: true });
  });
  afterEach(() => rmSync(brain, { recursive: true, force: true }));

  function swarmHarness(): Harness {
    const harness = createHarness((agent) => agent.handlers.set("session/load", () => sessionState()));
    const { transcriptReader: _fake, ...runtime } = harness.runtime;
    return { ...harness, runtime: { ...runtime, brainDir: brain, swarmRestMs: 30 } };
  }
  const roster = (members: Json, title = "Port the parser") => writeFileSync(
    join(brain, SESSION, ".system_generated", "swarm", "members.json"),
    JSON.stringify({ title, members: { ...members, coordinator: { conversation_id: SESSION, role: "coordinator" } } }),
  );
  const worker = (id: string, extra: Json = {}) => ({ conversation_id: id, role: "worker", model: "gemini-4-neon-high", killed: false, ...extra });
  const post = (agent: string, text: string, extra: Json = {}) => appendFileSync(
    join(brain, SESSION, ".system_generated", "swarm", "board.jsonl"),
    `${JSON.stringify({ seq: 1, agent, text, time: "2027-01-01 16:34:22", ...extra })}\n`,
  );
  const step = (id: string, entry: Json) => {
    const path = transcriptPathFor(brain, id);
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${JSON.stringify({ status: "DONE", ...entry })}\n`);
  };
  const callSwarm = (agent: FakeAgent) => agent.update({
    sessionUpdate: "tool_call", toolCallId: "swarm_1", name: "swarm", status: "in_progress", rawInput: { action: "add" },
  });
  const about = (events: AgentEvent[], id: string) => events.filter((event) => "subagent" in event && event.subagent.id === id);

  it("follows the workers, their states and the board, and rests when everyone does", async () => {
    const harness = swarmHarness();
    const session = await startSession(harness);
    const events = record(session);
    const agent = harness.agent();
    const turn = session.prompt("/swarm port the parser");
    await until(() => agent.prompts.length === 1, "prompt");
    callSwarm(agent);
    post("coordinator", "@alpha Port the lexer.", { kind: "brief" });
    roster({ alpha: worker("conv-a") });
    step("conv-a", { type: "PLANNER_RESPONSE", step_index: 1, tool_calls: [{ name: "view_file", args: { Path: '"/work/lexer.ts"' } }] });
    step("conv-a", { type: "GENERIC", step_index: 2, content: "file" });

    const swarm = `swarm:${SESSION}`;
    const alpha = `${swarm}:conv-a`;
    await until(() => events.some((event) => event.type === "tool.completed" && event.subagentId === alpha), "alpha's step");
    expect(about(events, swarm)[0]).toMatchObject({
      type: "subagent.started", subagent: { name: "Port the parser", kind: "workflow", workflow: { type: "swarm" }, background: true },
    });
    expect(about(events, alpha)[0]).toMatchObject({
      type: "subagent.started", subagentId: swarm, subagent: { name: "@alpha", task: "Port the lexer.", model: "gemini-4-neon-high" },
    });

    // Posting and waiting are the board's and the state's to show, not steps.
    post("alpha", "Lexer is ported.");
    step("conv-a", { type: "PLANNER_RESPONSE", step_index: 3, tool_calls: [{ name: "post_message", args: {} }, { name: "swarm_wait", args: {} }] });
    step("conv-a", { type: "GENERIC", step_index: 4, content: "posted" });
    step("conv-a", { type: "GENERIC", step_index: 5, content: "waiting" });
    await until(() => about(events, alpha).some((event) => event.type === "subagent.updated" && event.state === "waiting"), "alpha waits");
    await until(() => events.filter((event) => event.type === "workflow.message").length === 2, "posts");
    expect(events.filter((event) => event.type === "workflow.message")).toMatchObject([
      { author: "@coordinator", text: "Port the lexer.", brief: true, subagentId: swarm },
      { author: "@alpha", text: "Lexer is ported.", at: Date.parse("2027-01-01T16:34:22"), subagentId: swarm },
    ]);
    expect(events.filter((event) => event.type === "tool.started" && event.subagentId === alpha)).toHaveLength(1);

    // The coordinator is still at it, however long it takes.
    await new Promise((done) => setTimeout(done, 60));
    expect(events.some((event) => event.type === "subagent.completed")).toBe(false);
    agent.answerPrompt();
    await turn;
    await until(() => about(events, swarm).at(-1)?.type === "subagent.completed", "swarm rests");
    expect(about(events, alpha).at(-1)).toMatchObject({ type: "subagent.completed", outcome: "success", summary: "Lexer is ported." });

    // The next turn wakes it.
    const next = session.prompt("and the tests?");
    await until(() => agent.prompts.length === 1, "second prompt");
    post("coordinator", "@alpha Now the tests.");
    step("conv-a", { type: "SYSTEM_MESSAGE", step_index: 6, content: "new message" });
    await until(() => about(events, alpha).at(-1)?.type === "subagent.updated", "alpha wakes");
    expect(about(events, swarm).at(-1)).toMatchObject({ type: "subagent.updated", state: "running" });
    expect(about(events, alpha).at(-1)).toMatchObject({ state: "running" });

    // Killed at work, rather than when it was done.
    roster({ alpha: worker("conv-a", { killed: true }) });
    await until(() => about(events, alpha).at(-1)?.type === "subagent.completed", "alpha is killed");
    expect(about(events, alpha).at(-1)).toMatchObject({ outcome: "canceled" });
    agent.answerPrompt();
    await next;
    await until(() => about(events, swarm).at(-1)?.type === "subagent.completed", "swarm rests again");
    await session.close();
  });

  it("does not replay a resumed session's swarm, and picks it up when a worker wakes", async () => {
    post("coordinator", "@alpha Port the lexer.", { kind: "brief" });
    post("alpha", "Lexer is ported.");
    roster({ alpha: worker("conv-a"), beta: worker("conv-b", { killed: true }) });
    step("conv-a", { type: "PLANNER_RESPONSE", step_index: 1, content: "Done." });
    const harness = swarmHarness();
    const session = await startSession(harness, { resume: SESSION });
    const events = record(session);
    const agent = harness.agent();
    const turn = session.prompt("go on");
    await until(() => agent.prompts.length === 1, "prompt");
    await new Promise((done) => setTimeout(done, 40));
    expect(events.some((event) => "subagent" in event || event.type === "workflow.message")).toBe(false);

    step("conv-a", { type: "SYSTEM_MESSAGE", step_index: 2, content: "new message" });
    await until(() => events.some((event) => event.type === "subagent.started" && event.subagentId !== undefined), "alpha wakes");
    expect(events.filter((event) => event.type === "subagent.started")).toMatchObject([
      { subagent: { id: `swarm:${SESSION}`, name: "Port the parser" } },
      { subagent: { name: "@alpha", task: "Port the lexer." } },
    ]);
    agent.answerPrompt();
    await turn;
    await session.close();
  });
});
