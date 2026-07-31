import { BaseSession } from "../../internal/base-session.js";
import type { AgentEvent, FileChange, PlanStep, ToolInvocation } from "../../types/events.js";
import type { PermissionMode, PermissionRequest, PermissionResponse } from "../../types/permissions.js";
import type { ProviderCapabilities } from "../../types/provider.js";
import type { McpServerConfig, SessionOptions, TurnOptions, UserInput } from "../../types/session.js";
import type { CodexRequestId, CodexRpcConnection, CodexRpcMessage } from "./protocol.js";

type JsonObject = Record<string, unknown>;
type UnstampedEvent = AgentEvent extends infer E
  ? E extends AgentEvent
    ? Omit<E, "provider" | "sessionId" | "timestamp" | "turnId"> & { turnId?: string }
    : never
  : never;

interface NativePolicy {
  approvalPolicy: "on-request" | "never";
  sandbox: "read-only" | "workspace-write";
  sandboxPolicy:
    | { type: "readOnly"; networkAccess: false }
    | {
        type: "workspaceWrite";
        writableRoots: string[];
        networkAccess: false;
        excludeTmpdirEnvVar: false;
        excludeSlashTmp: false;
      };
}

export class CodexSession extends BaseSession {
  readonly #connection: CodexRpcConnection;
  readonly #cwd: string;
  readonly #fileChanges = new Map<string, FileChange[]>();
  readonly #emittedFileChanges = new Set<string>();
  readonly #streamedToolOutput = new Set<string>();
  #nativeTurnId: string | undefined;
  #sdkTurnId: string | undefined;
  #sessionStarted = false;
  #offMessage: (() => void) | undefined;
  #offExit: (() => void) | undefined;

  constructor(
    capabilities: ProviderCapabilities,
    options: SessionOptions,
    connection: CodexRpcConnection,
  ) {
    super("codex", capabilities, options);
    this.#connection = connection;
    this.#cwd = options.cwd ?? process.cwd();
    this.#offMessage = connection.onMessage((message) => this.receive(message));
    this.#offExit = connection.onExit((error) => this.handleBackendExit(error));
  }

  async initialize(resume?: string): Promise<void> {
    await this.#connection.request("initialize", {
      clientInfo: { name: "klein-kit", title: "Klein Kit", version: "0.1.0" },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    this.#connection.notify("initialized");

    const providerOptions = objectOrEmpty(this.options.providerOptions);
    const providerConfig = objectOrEmpty(providerOptions["config"]);
    const config: JsonObject = { ...providerConfig };
    if (this.options.reasoningEffort !== undefined) {
      config["model_reasoning_effort"] = this.options.reasoningEffort;
    }
    if (this.options.mcpServers !== undefined) {
      config["mcp_servers"] = mcpServerConfig(this.options.mcpServers);
    }

    const policy = nativePolicy(this.permissionMode, this.#cwd);
    const usesPermissionProfile = providerOptions["permissions"] !== undefined;
    const common: JsonObject = {
      ...providerOptions,
      cwd: this.#cwd,
      approvalPolicy: policy.approvalPolicy,
      ...(!usesPermissionProfile ? { sandbox: policy.sandbox } : {}),
      ...(this.options.model !== undefined ? { model: this.options.model } : {}),
      ...(this.options.systemPrompt !== undefined
        ? { developerInstructions: this.options.systemPrompt }
        : {}),
      ...(Object.keys(config).length > 0 ? { config } : {}),
    };
    const result = await this.#connection.request(
      resume === undefined ? "thread/start" : "thread/resume",
      resume === undefined ? common : { ...common, threadId: resume },
    );
    const response = objectOrEmpty(result);
    const thread = objectOrEmpty(response["thread"]);
    const nativeSessionId = stringValue(thread["id"]) ?? resume;
    if (!nativeSessionId) throw new Error("codex thread response did not include a thread id");
    this.#emitSessionStarted(nativeSessionId, response, stringValue(response["model"]));
  }

  raw<T = unknown>(): T {
    return this.#connection as T;
  }

  override async setModel(model: string): Promise<void> {
    if (!this.nativeSessionId) throw new Error("codex thread is not initialized");
    await this.#connection.request("thread/settings/update", {
      threadId: this.nativeSessionId,
      model,
    });
    this.emit({ type: "model.changed", model });
  }

  override async setPermissionMode(mode: PermissionMode): Promise<void> {
    if (!this.nativeSessionId) throw new Error("codex thread is not initialized");
    const policy = nativePolicy(mode, this.#cwd);
    await this.#connection.request("thread/settings/update", {
      threadId: this.nativeSessionId,
      approvalPolicy: policy.approvalPolicy,
      sandboxPolicy: policy.sandboxPolicy,
    });
    this.permissionMode = mode;
    this.emit({ type: "mode.changed", mode });
  }

  /** Public for fixture tests and embedders supplying their own transport. */
  receive(message: CodexRpcMessage): void {
    if (message.method === undefined) {
      this.#unknown(message, message.error ? "response.error" : "response");
      return;
    }
    if (message.id !== undefined) {
      this.#receiveServerRequest(message);
      return;
    }
    this.#receiveNotification(message);
  }

  protected async sendNative(
    input: UserInput,
    options: TurnOptions,
    turnId: string,
  ): Promise<void> {
    if (!this.nativeSessionId) throw new Error("codex thread is not initialized");
    this.#sdkTurnId = turnId;
    const providerOptions = objectOrEmpty(options.providerOptions);
    const policy = nativePolicy(this.permissionMode, this.#cwd);
    const usesPermissionProfile = providerOptions["permissions"] !== undefined;
    const params: JsonObject = {
      ...providerOptions,
      threadId: this.nativeSessionId,
      input: nativeUserInput(input),
      approvalPolicy: policy.approvalPolicy,
      ...(!usesPermissionProfile ? { sandboxPolicy: policy.sandboxPolicy } : {}),
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(options.reasoningEffort !== undefined ? { effort: options.reasoningEffort } : {}),
    };
    const result = objectOrEmpty(await this.#connection.request("turn/start", params));
    const turn = objectOrEmpty(result["turn"]);
    this.#nativeTurnId = stringValue(turn["id"]) ?? this.#nativeTurnId;
  }

  protected async respondNative(
    request: PermissionRequest,
    response: PermissionResponse,
  ): Promise<void> {
    const raw = objectOrEmpty(request.raw);
    const id = raw["id"];
    const method = stringValue(raw["method"]);
    const params = objectOrEmpty(raw["params"]);
    if ((typeof id !== "string" && typeof id !== "number") || !method) {
      throw new Error("invalid Codex permission request payload");
    }

    if (method === "item/commandExecution/requestApproval") {
      this.#connection.respond(id, {
        decision: approvalDecision(params, response, "accept", "acceptForSession"),
      });
      return;
    }
    if (method === "item/fileChange/requestApproval") {
      this.#connection.respond(id, {
        decision: approvalDecision(params, response, "accept", "acceptForSession"),
      });
      return;
    }
    if (method === "item/permissions/requestApproval") {
      if (isObject(response.updatedInput)) {
        this.#connection.respond(id, response.updatedInput);
        return;
      }
      const requested = objectOrEmpty(params["permissions"]);
      const permissions: JsonObject = {};
      if (response.behavior === "allow") {
        if (requested["network"] != null) permissions["network"] = requested["network"];
        if (requested["fileSystem"] != null) permissions["fileSystem"] = requested["fileSystem"];
      }
      this.#connection.respond(id, {
        permissions,
        scope: response.scope === "session" ? "session" : "turn",
      });
      return;
    }
    if (method === "item/tool/requestUserInput") {
      this.#connection.respond(id, isObject(response.updatedInput)
        ? response.updatedInput
        : { answers: {} });
      return;
    }
    if (method === "mcpServer/elicitation/request") {
      this.#connection.respond(id, isObject(response.updatedInput)
        ? response.updatedInput
        : {
            action: response.behavior === "allow" ? "accept" : "decline",
            content: null,
            _meta: null,
          });
      return;
    }
    if (method === "execCommandApproval") {
      this.#connection.respond(id, {
        decision: response.behavior === "allow"
          ? response.scope === "session" ? "approved_for_session" : "approved"
          : response.message ? { denied: { rejection: response.message } } : "abort",
      });
      return;
    }
    if (method === "applyPatchApproval") {
      this.#connection.respond(id, {
        decision: response.behavior === "allow"
          ? response.scope === "session" ? "approved_for_session" : "approved"
          : response.message ? { denied: { rejection: response.message } } : "abort",
      });
      return;
    }
    this.#connection.respondError(id, -32601, `unsupported Codex server request: ${method}`);
  }

  protected async interruptNative(): Promise<void> {
    if (!this.nativeSessionId || !this.#nativeTurnId) return;
    await this.#connection.request("turn/interrupt", {
      threadId: this.nativeSessionId,
      turnId: this.#nativeTurnId,
    });
  }

  protected async closeNative(): Promise<void> {
    try {
      await this.interruptNative();
    } catch {
      // The turn may have completed between the local check and the request.
    }
    this.#offMessage?.();
    this.#offExit?.();
    this.#offMessage = undefined;
    this.#offExit = undefined;
    await this.#connection.close();
  }

  #receiveServerRequest(message: CodexRpcMessage): void {
    const method = message.method;
    const params = objectOrEmpty(message.params);
    const id = message.id;
    if (!method || id === undefined) return;

    if (method === "currentTime/read") {
      this.#unknown(message, method);
      this.#connection.respond(id, { currentTimeAt: Math.floor(Date.now() / 1000) });
      return;
    }

    const request = this.#permissionRequest(method, id, params, message);
    if (request) {
      this.#emitAt({ type: "permission.requested", request, raw: message }, this.#sdkTurnId);
      return;
    }

    this.#unknown(message, method);
    this.#connection.respondError(id, -32601, `unsupported Codex server request: ${method}`);
  }

  #permissionRequest(
    method: string,
    id: CodexRequestId,
    params: JsonObject,
    raw: CodexRpcMessage,
  ): PermissionRequest | undefined {
    if (method === "item/commandExecution/requestApproval") {
      const approvalId = stringValue(params["approvalId"]);
      return compact({
        id: approvalId ?? String(id),
        kind: "shell" as const,
        title: stringValue(params["reason"]) ?? "Allow Codex to run this command?",
        command: stringValue(params["command"]),
        cwd: stringValue(params["cwd"]),
        raw,
      });
    }
    if (method === "item/fileChange/requestApproval") {
      const itemId = stringValue(params["itemId"]);
      return compact({
        id: String(id),
        kind: "file_edit" as const,
        title: stringValue(params["reason"]) ?? "Allow Codex to apply these file changes?",
        changes: itemId ? this.#fileChanges.get(itemId) : undefined,
        raw,
      });
    }
    if (method === "item/permissions/requestApproval") {
      return compact({
        id: String(id),
        kind: permissionKind(params["permissions"]),
        title: stringValue(params["reason"]) ?? "Allow Codex additional permissions?",
        cwd: stringValue(params["cwd"]),
        raw,
      });
    }
    if (method === "item/tool/requestUserInput") {
      return {
        id: String(id),
        kind: "other",
        title: "Codex needs user input",
        raw,
      };
    }
    if (method === "mcpServer/elicitation/request") {
      return {
        id: String(id),
        kind: "mcp",
        title: "An MCP server needs user input",
        raw,
      };
    }
    if (method === "execCommandApproval") {
      const argv = arrayValue(params["command"]).filter(isString);
      return compact({
        id: stringValue(params["approvalId"]) ?? String(id),
        kind: "shell" as const,
        title: stringValue(params["reason"]) ?? "Allow Codex to run this command?",
        command: argv.join(" "),
        cwd: stringValue(params["cwd"]),
        raw,
      });
    }
    if (method === "applyPatchApproval") {
      return {
        id: String(id),
        kind: "file_edit",
        title: stringValue(params["reason"]) ?? "Allow Codex to apply this patch?",
        raw,
      };
    }
    return undefined;
  }

  #receiveNotification(message: CodexRpcMessage): void {
    const method = message.method;
    const params = objectOrEmpty(message.params);
    if (!method) return;
    const turnId = this.#sdkTurnId;

    switch (method) {
      case "thread/started": {
        const thread = objectOrEmpty(params["thread"]);
        const threadId = stringValue(thread["id"]);
        if (threadId && !this.#sessionStarted) this.#emitSessionStarted(threadId, message);
        else if (threadId) this.#unknown(message, method);
        else this.#unknown(message, method);
        return;
      }
      case "turn/started": {
        const turn = objectOrEmpty(params["turn"]);
        this.#nativeTurnId = stringValue(turn["id"]) ?? this.#nativeTurnId;
        this.#emitAt({ type: "turn.started", raw: message }, turnId);
        return;
      }
      case "turn/completed": {
        const turn = objectOrEmpty(params["turn"]);
        const status = stringValue(turn["status"]);
        this.#nativeTurnId = undefined;
        this.#sdkTurnId = undefined;
        if (turnId === undefined && (status === "completed" || status === "interrupted")) {
          this.#unknown(message, method);
          return;
        }
        if (status === "completed") this.completeTurn({ stopReason: "completed", raw: message });
        else if (status === "interrupted") this.completeTurn({ stopReason: "interrupted", raw: message });
        else {
          const error = objectOrEmpty(turn["error"]);
          this.#emitAt({
            type: "notice",
            level: "error",
            message: stringValue(error["message"]) ?? "Codex turn failed",
            raw: message,
          }, turnId);
          this.failTurn(stringValue(error["message"]) ?? "Codex turn failed");
        }
        return;
      }
      case "item/agentMessage/delta":
        this.#emitAt({ type: "message.delta", text: stringValue(params["delta"]) ?? "", raw: message }, turnId);
        return;
      case "item/reasoning/textDelta":
      case "item/reasoning/summaryTextDelta":
        this.#emitAt({ type: "reasoning.delta", text: stringValue(params["delta"]) ?? "", raw: message }, turnId);
        return;
      case "turn/plan/updated":
        this.#emitAt({ type: "plan.updated", plan: planSteps(params["plan"]), raw: message }, turnId);
        return;
      case "item/commandExecution/outputDelta":
      case "item/fileChange/outputDelta": {
        const itemId = stringValue(params["itemId"]) ?? "unknown";
        this.#streamedToolOutput.add(itemId);
        this.#emitAt({ type: "tool.output", toolId: itemId, chunk: stringValue(params["delta"]) ?? "", raw: message }, turnId);
        return;
      }
      case "command/exec/outputDelta": {
        this.#emitAt({
          type: "tool.output",
          toolId: stringValue(params["processId"]) ?? "unknown",
          chunk: decodeBase64(stringValue(params["deltaBase64"]) ?? ""),
          raw: message,
        }, turnId);
        return;
      }
      case "process/outputDelta": {
        this.#emitAt({
          type: "tool.output",
          toolId: stringValue(params["processHandle"]) ?? "unknown",
          chunk: decodeBase64(stringValue(params["deltaBase64"]) ?? ""),
          raw: message,
        }, turnId);
        return;
      }
      case "process/exited": {
        const exitCode = numberValue(params["exitCode"]);
        this.#emitAt({
          type: "tool.completed",
          toolId: stringValue(params["processHandle"]) ?? "unknown",
          outcome: exitCode === 0 ? "success" : "error",
          result: params,
          raw: message,
        }, turnId);
        return;
      }
      case "item/fileChange/patchUpdated": {
        const itemId = stringValue(params["itemId"]);
        const changes = fileChanges(params["changes"]);
        if (itemId) this.#fileChanges.set(itemId, changes);
        if (itemId) this.#emittedFileChanges.add(itemId);
        this.#emitAt({ type: "file.changed", changes, raw: message }, turnId);
        return;
      }
      case "item/mcpToolCall/progress":
        this.#emitAt({
          type: "tool.output",
          toolId: stringValue(params["itemId"]) ?? "unknown",
          chunk: stringValue(params["message"]) ?? "",
          raw: message,
        }, turnId);
        return;
      case "item/started":
        this.#itemStarted(objectOrEmpty(params["item"]), message, turnId);
        return;
      case "item/completed":
        this.#itemCompleted(objectOrEmpty(params["item"]), message, turnId);
        return;
      case "thread/tokenUsage/updated":
        this.#usageUpdated(params, message, turnId);
        return;
      case "model/rerouted": {
        const model = stringValue(params["toModel"]);
        if (model) this.#emitAt({ type: "model.changed", model, raw: message }, turnId);
        else this.#unknown(message, method);
        return;
      }
      case "error": {
        const error = objectOrEmpty(params["error"]);
        const text = stringValue(error["message"]) ?? "Codex reported an error";
        const willRetry = params["willRetry"] === true;
        this.#emitAt({ type: "notice", level: willRetry ? "warning" : "error", message: text, raw: message }, turnId);
        if (!willRetry) {
          this.failTurn(text);
          this.#nativeTurnId = undefined;
          this.#sdkTurnId = undefined;
        }
        return;
      }
      case "warning":
      case "guardianWarning":
        this.#emitAt({ type: "notice", level: "warning", message: stringValue(params["message"]) ?? method, raw: message }, turnId);
        return;
      case "configWarning":
      case "deprecationNotice":
        this.#emitAt({
          type: "notice",
          level: "warning",
          message: [stringValue(params["summary"]), stringValue(params["details"])].filter(isString).join(": ") || method,
          raw: message,
        }, turnId);
        return;
      case "fs/changed":
        this.#emitAt({
          type: "file.changed",
          changes: arrayValue(params["changedPaths"]).filter(isString).map((path) => ({ path, kind: "modify" as const })),
          raw: message,
        }, turnId);
        return;
      default:
        this.#unknown(message, method);
    }
  }

  #itemStarted(item: JsonObject, raw: CodexRpcMessage, turnId?: string): void {
    const tool = toolFromItem(item);
    if (!tool) {
      this.#unknown(raw, `item/started:${stringValue(item["type"]) ?? "unknown"}`);
      return;
    }
    if (item["type"] === "fileChange") {
      const changes = fileChanges(item["changes"]);
      this.#fileChanges.set(tool.id, changes);
    }
    this.#emitAt({ type: "tool.started", tool, raw }, turnId);
    if (item["type"] === "collabAgentToolCall") {
      for (const id of arrayValue(item["receiverThreadIds"]).filter(isString)) {
        this.#emitAt({
          type: "subagent.started",
          subagent: compact({ id, task: stringValue(item["prompt"]), native: true }),
          raw,
        }, turnId);
      }
    }
  }

  #itemCompleted(item: JsonObject, raw: CodexRpcMessage, turnId?: string): void {
    const type = stringValue(item["type"]);
    if (type === "agentMessage") {
      this.#emitAt({ type: "message.completed", text: stringValue(item["text"]) ?? "", raw }, turnId);
      return;
    }
    if (type === "reasoning") {
      const content = arrayValue(item["content"]).filter(isString);
      const summary = arrayValue(item["summary"]).filter(isString);
      const text = content.length > 0 ? content.join("") : summary.join("\n");
      this.#emitAt({ type: "reasoning.completed", ...(text ? { text } : {}), raw }, turnId);
      return;
    }
    const tool = toolFromItem(item);
    if (!tool) {
      this.#unknown(raw, `item/completed:${type ?? "unknown"}`);
      return;
    }
    if (type === "commandExecution") {
      const output = stringValue(item["aggregatedOutput"]);
      if (output && !this.#streamedToolOutput.has(tool.id)) {
        this.#emitAt({ type: "tool.output", toolId: tool.id, chunk: output, raw }, turnId);
      }
    }
    if (type === "fileChange") {
      const changes = fileChanges(item["changes"]);
      this.#fileChanges.set(tool.id, changes);
      if (!this.#emittedFileChanges.has(tool.id)) {
        this.#emitAt({ type: "file.changed", changes, raw }, turnId);
      }
    }
    this.#emitAt({
      type: "tool.completed",
      toolId: tool.id,
      outcome: toolOutcome(stringValue(item["status"]), type),
      result: item,
      raw,
    }, turnId);
    if (type === "collabAgentToolCall") {
      const outcome = toolOutcome(stringValue(item["status"]), type);
      for (const id of arrayValue(item["receiverThreadIds"]).filter(isString)) {
        this.#emitAt({
          type: "subagent.completed",
          subagent: compact({ id, task: stringValue(item["prompt"]), native: true }),
          outcome,
          raw,
        }, turnId);
      }
    }
  }

  #usageUpdated(params: JsonObject, raw: CodexRpcMessage, turnId?: string): void {
    const usage = objectOrEmpty(params["tokenUsage"]);
    const total = objectOrEmpty(usage["total"]);
    this.#emitAt({
      type: "usage.updated",
      usage: compact({
        inputTokens: numberValue(total["inputTokens"]),
        outputTokens: numberValue(total["outputTokens"]),
        cachedInputTokens: numberValue(total["cachedInputTokens"]),
        reasoningTokens: numberValue(total["reasoningOutputTokens"]),
        contextUsed: numberValue(total["totalTokens"]),
        contextWindow: numberValue(usage["modelContextWindow"]),
      }),
      raw,
    }, turnId);
  }

  #emitAt(event: UnstampedEvent, turnId?: string): void {
    this.emit(turnId === undefined ? event : { ...event, turnId });
  }

  #emitSessionStarted(nativeSessionId: string, raw: unknown, model?: string): void {
    if (this.#sessionStarted) return;
    this.#sessionStarted = true;
    this.emit({
      type: "session.started",
      nativeSessionId,
      ...(model !== undefined ? { model } : {}),
      mode: this.permissionMode,
      raw,
    });
  }

  #unknown(raw: CodexRpcMessage, nativeType?: string): void {
    this.emit({
      type: "unknown",
      ...(nativeType !== undefined ? { nativeType } : {}),
      raw,
      ...(this.#sdkTurnId !== undefined ? { turnId: this.#sdkTurnId } : {}),
    });
  }
}

function nativePolicy(mode: PermissionMode, cwd: string): NativePolicy {
  if (mode === "read-only") {
    return {
      approvalPolicy: "on-request",
      sandbox: "read-only",
      sandboxPolicy: { type: "readOnly", networkAccess: false },
    };
  }
  return {
    approvalPolicy: mode === "full-auto" ? "never" : "on-request",
    sandbox: "workspace-write",
    sandboxPolicy: {
      type: "workspaceWrite",
      writableRoots: [cwd],
      networkAccess: false,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    },
  };
}

function nativeUserInput(input: UserInput): JsonObject[] {
  const parts = typeof input === "string" ? [{ type: "text" as const, text: input }] : input;
  return parts.map((part) => {
    if (part.type === "text") return { type: "text", text: part.text, text_elements: [] };
    if (part.type === "image") return { type: "localImage", path: part.path };
    return { type: "mention", name: part.path.split(/[\\/]/).pop() ?? part.path, path: part.path };
  });
}

function mcpServerConfig(servers: McpServerConfig[]): JsonObject {
  const result: JsonObject = {};
  for (const server of servers) {
    result[server.name] = compact({
      command: server.command,
      args: server.args,
      env: server.env,
      url: server.url,
    });
  }
  return result;
}

function toolFromItem(item: JsonObject): ToolInvocation | undefined {
  const type = stringValue(item["type"]);
  const id = stringValue(item["id"]);
  if (!id || !type) return undefined;
  if (type === "commandExecution") {
    return compact({ id, name: "commandExecution", kind: "shell" as const, input: item, title: stringValue(item["command"]) });
  }
  if (type === "fileChange") {
    return { id, name: "fileChange", kind: "file_edit", input: item, title: "Apply file changes" };
  }
  if (type === "mcpToolCall") {
    const server = stringValue(item["server"]) ?? "mcp";
    const tool = stringValue(item["tool"]) ?? "tool";
    return { id, name: `${server}/${tool}`, kind: "mcp", input: item, title: `${server}: ${tool}` };
  }
  if (type === "webSearch") {
    return compact({ id, name: "webSearch", kind: "web" as const, input: item, title: stringValue(item["query"]) });
  }
  if (type === "dynamicToolCall") {
    return { id, name: stringValue(item["tool"]) ?? "dynamicTool", kind: "other", input: item };
  }
  if (type === "collabAgentToolCall") {
    return { id, name: stringValue(item["tool"]) ?? "collabAgent", kind: "task", input: item };
  }
  return undefined;
}

function toolOutcome(
  status: string | undefined,
  type: string | undefined,
): "success" | "error" | "canceled" {
  if (status === "failed") return "error";
  if (status === "declined" || status === "canceled" || status === "interrupted") return "canceled";
  if (type === "mcpToolCall" && status !== "completed") return "error";
  return "success";
}

function fileChanges(value: unknown): FileChange[] {
  return arrayValue(value).flatMap((entry): FileChange[] => {
    if (!isObject(entry)) return [];
    const path = stringValue(entry["path"]);
    if (!path) return [];
    const kind = objectOrEmpty(entry["kind"]);
    const nativeKind = stringValue(kind["type"]);
    const diff = stringValue(entry["diff"]);
    const movePath = stringValue(kind["move_path"]);
    if (nativeKind === "add") return [compact({ path, kind: "create" as const, diff })];
    if (nativeKind === "delete") return [compact({ path, kind: "delete" as const, diff })];
    if (movePath) return [compact({ path: movePath, kind: "rename" as const, fromPath: path, diff })];
    return [compact({ path, kind: "modify" as const, diff })];
  });
}

function planSteps(value: unknown): PlanStep[] {
  return arrayValue(value).flatMap((entry) => {
    if (!isObject(entry)) return [];
    const step = stringValue(entry["step"]);
    const status = stringValue(entry["status"]);
    if (!step || (status !== "pending" && status !== "inProgress" && status !== "completed")) return [];
    return [{ step, status: status === "inProgress" ? "in_progress" as const : status }];
  });
}

function approvalDecision(
  params: JsonObject,
  response: PermissionResponse,
  once: "accept",
  session: "acceptForSession",
): unknown {
  if (response.updatedInput !== undefined) return response.updatedInput;
  const available = arrayValue(params["availableDecisions"]);
  const strings = new Set(available.filter(isString));
  const constrained = available.length > 0;
  if (response.behavior === "allow") {
    const preferred = response.scope === "session" ? session : once;
    if (!constrained || strings.has(preferred)) return preferred;
    if (strings.has(once)) return once;
    return strings.has("cancel") ? "cancel" : "decline";
  }
  if (!constrained || strings.has("decline")) return "decline";
  return "cancel";
}

function permissionKind(value: unknown): PermissionRequest["kind"] {
  const permissions = objectOrEmpty(value);
  if (permissions["network"] != null) return "network";
  if (permissions["fileSystem"] != null) return "file_edit";
  return "other";
}

function compact<T extends JsonObject>(value: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  const result: JsonObject = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) result[key] = entry;
  }
  return result as unknown as { [K in keyof T]: Exclude<T[K], undefined> };
}

function objectOrEmpty(value: unknown): JsonObject {
  return isObject(value) ? value : {};
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function decodeBase64(value: string): string {
  try {
    return Buffer.from(value, "base64").toString("utf8");
  } catch {
    return value;
  }
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}
