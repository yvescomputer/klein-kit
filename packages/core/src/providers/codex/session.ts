import { BaseSession } from "../../internal/base-session.js";
import type { UnstampedEvent } from "../../internal/base-session.js";
import { ProtocolError } from "../../errors.js";
import type { ChecklistItem, FileChange, RateLimit, ToolInvocation } from "../../types/events.js";
import type { PermissionMode, PermissionRequest, PermissionResponse } from "../../types/permissions.js";
import type { ModelInfo, ProviderCapabilities } from "../../types/provider.js";
import type { McpServerConfig, SessionOptions, TurnOptions, UserInput } from "../../types/session.js";
import type { CodexRequestId, CodexRpcConnection, CodexRpcMessage } from "./protocol.js";

type JsonObject = Record<string, unknown>;

/** Fail visibly instead of looping forever if app-server returns a broken cursor chain. */
const MAX_MODEL_LIST_PAGES = 100;

/**
 * The same policy in the two shapes app-server wants: `thread/start` and
 * `thread/resume` take `sandbox: SandboxMode`, while `turn/start` and
 * `thread/settings/update` take `sandboxPolicy: SandboxPolicy`. Sending the
 * wrong one is silently ignored and the thread runs with default permissions.
 */
interface NativePolicy {
  approvalPolicy: "on-request" | "never";
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  sandboxPolicy:
    | { type: "readOnly"; networkAccess: false }
    | {
        type: "workspaceWrite";
        writableRoots: string[];
        networkAccess: false;
        excludeTmpdirEnvVar: false;
        excludeSlashTmp: false;
      }
    | { type: "dangerFullAccess" };
}

export class CodexSession extends BaseSession {
  readonly #connection: CodexRpcConnection;
  readonly #cwd: string;
  /** Latest proposed changes per fileChange item; the approval request carries none. */
  readonly #fileChanges = new Map<string, FileChange[]>();
  readonly #rateLimits = new Map<string, RateLimit>();
  readonly #emittedFileChanges = new Set<string>();
  readonly #streamedToolOutput = new Set<string>();
  /** Threads spawned as collab subagents; their events are scoped, not dropped. */
  readonly #subagentThreads = new Set<string>();
  #scopedSubagentId: string | undefined;
  /** A named permission profile excludes `sandbox`/`sandboxPolicy` on every call. */
  readonly #permissionProfile: boolean;
  #nativeTurnId: string | undefined;
  #sdkTurnId: string | undefined;
  #turnStart: Promise<unknown> | undefined;
  #sessionStarted = false;
  #unsubscribe: Array<() => void>;

  constructor(
    capabilities: ProviderCapabilities,
    options: SessionOptions,
    connection: CodexRpcConnection,
  ) {
    super("codex", capabilities, options);
    this.#connection = connection;
    this.#cwd = options.cwd ?? process.cwd();
    this.#permissionProfile = objectOrEmpty(options.providerOptions)["permissions"] !== undefined;
    this.#unsubscribe = [
      connection.onMessage((message) => this.receive(message)),
      connection.onInvalidMessage((line) => this.#unknown(line, "non-json")),
      connection.onExit((error) => this.handleBackendExit(error)),
    ];
  }

  async initialize(resume?: string): Promise<void> {
    await this.#connection.request("initialize", {
      clientInfo: { name: "klein-kit", title: "Klein Kit", version: "0.1.0" },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    this.#connection.notify("initialized");

    const providerOptions = objectOrEmpty(this.options.providerOptions);
    const config: JsonObject = { ...objectOrEmpty(providerOptions["config"]) };
    if (this.options.reasoningEffort !== undefined) {
      config["model_reasoning_effort"] = this.options.reasoningEffort;
    }
    if (this.options.mcpServers !== undefined) {
      config["mcp_servers"] = mcpServerConfig(this.options.mcpServers);
    }

    const policy = nativePolicy(this.permissionMode, this.#cwd);
    const common: JsonObject = {
      ...providerOptions,
      cwd: this.#cwd,
      approvalPolicy: policy.approvalPolicy,
      ...(this.#permissionProfile ? {} : { sandbox: policy.sandbox }),
      ...(this.options.model !== undefined ? { model: this.options.model } : {}),
      ...(this.options.systemPrompt !== undefined
        ? { developerInstructions: this.options.systemPrompt }
        : {}),
      ...(Object.keys(config).length > 0 ? { config } : {}),
    };
    const response = objectOrEmpty(await this.#connection.request(
      resume === undefined ? "thread/start" : "thread/resume",
      resume === undefined ? common : { ...common, threadId: resume },
    ));
    const nativeSessionId = stringValue(objectOrEmpty(response["thread"])["id"]) ?? resume;
    if (!nativeSessionId) throw new Error("codex thread response did not include a thread id");
    this.#emitSessionStarted(nativeSessionId, response, stringValue(response["model"]));
  }

  raw<T = unknown>(): T {
    return this.#connection as T;
  }

  override async setModel(model: string): Promise<void> {
    await this.#connection.request("thread/settings/update", {
      threadId: this.#requireThread(),
      model,
    });
    this.emit({ type: "model.changed", model });
  }

  override async listModels(): Promise<ModelInfo[]> {
    const models: ModelInfo[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    for (let page = 0; page < MAX_MODEL_LIST_PAGES; page += 1) {
      const response = objectOrEmpty(await this.#connection.request(
        "model/list",
        cursor === undefined ? {} : { cursor },
      ));
      models.push(...parseCodexModels(response));

      const nextCursor = response["nextCursor"];
      if (nextCursor == null) return models;
      if (typeof nextCursor !== "string" || nextCursor.length === 0) {
        throw new ProtocolError("codex", "Codex model/list returned an invalid nextCursor");
      }
      if (seenCursors.has(nextCursor)) {
        throw new ProtocolError("codex", "Codex model/list repeated a pagination cursor");
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    throw new ProtocolError(
      "codex",
      `Codex model/list exceeded ${MAX_MODEL_LIST_PAGES} pages`,
    );
  }

  override async setPermissionMode(mode: PermissionMode): Promise<void> {
    const policy = nativePolicy(mode, this.#cwd);
    await this.#connection.request("thread/settings/update", {
      threadId: this.#requireThread(),
      approvalPolicy: policy.approvalPolicy,
      ...(this.#permissionProfile ? {} : { sandboxPolicy: policy.sandboxPolicy }),
    });
    this.permissionMode = mode;
    this.emit({ type: "mode.changed", mode });
  }

  /** Public for fixture tests and embedders supplying their own transport. */
  receive(message: CodexRpcMessage): void {
    const method = message.method;
    if (method === undefined) {
      this.#unknown(message, message.error ? "response.error" : "response");
      return;
    }
    if (message.id === undefined) this.#receiveNotification(method, message);
    else this.#receiveServerRequest(method, message.id, message);
  }

  protected async sendNative(
    input: UserInput,
    options: TurnOptions,
    turnId: string,
  ): Promise<void> {
    const threadId = this.#requireThread();
    this.#sdkTurnId = turnId;
    const providerOptions = objectOrEmpty(options.providerOptions);
    const policy = nativePolicy(this.permissionMode, this.#cwd);
    const profile = this.#permissionProfile || providerOptions["permissions"] !== undefined;
    const started = this.#connection.request("turn/start", {
      ...providerOptions,
      threadId,
      input: nativeUserInput(input),
      approvalPolicy: policy.approvalPolicy,
      ...(profile ? {} : { sandboxPolicy: policy.sandboxPolicy }),
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(options.reasoningEffort !== undefined ? { effort: options.reasoningEffort } : {}),
    });
    this.#turnStart = started;
    try {
      const turn = objectOrEmpty(objectOrEmpty(await started)["turn"]);
      this.#nativeTurnId = stringValue(turn["id"]) ?? this.#nativeTurnId;
    } catch (error) {
      this.#sdkTurnId = undefined;
      throw error;
    } finally {
      if (this.#turnStart === started) this.#turnStart = undefined;
    }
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

    switch (method) {
      case "item/commandExecution/requestApproval":
      case "item/fileChange/requestApproval":
        this.#connection.respond(id, { decision: approvalDecision(params, response) });
        return;
      case "item/permissions/requestApproval": {
        // A negotiation, not a yes/no: hand back the profile we are willing to grant.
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
      case "item/tool/requestUserInput":
        this.#connection.respond(id, isObject(response.updatedInput)
          ? response.updatedInput
          : { answers: {} });
        return;
      case "mcpServer/elicitation/request":
        this.#connection.respond(id, isObject(response.updatedInput)
          ? response.updatedInput
          : {
              action: response.behavior === "allow" ? "accept" : "decline",
              content: null,
              _meta: null,
            });
        return;
      case "execCommandApproval":
      case "applyPatchApproval":
        this.#connection.respond(id, { decision: legacyDecision(response) });
        return;
      default:
        this.#connection.respondError(id, -32601, `unsupported Codex server request: ${method}`);
    }
  }

  protected async interruptNative(): Promise<void> {
    // interrupt() can land before turn/start resolves, and the native turn id
    // only exists once it has; app-server requires both ids.
    await this.#turnStart?.catch(() => undefined);
    await this.#interruptTurn();
  }

  protected async closeNative(): Promise<void> {
    try {
      await this.#interruptTurn();
    } catch {
      // The turn may have completed between the local check and the request.
    }
    for (const off of this.#unsubscribe) off();
    this.#unsubscribe = [];
    await this.#connection.close();
  }

  async #interruptTurn(): Promise<void> {
    const threadId = this.nativeSessionId;
    const turnId = this.#nativeTurnId;
    if (!threadId || !turnId) return;
    await this.#connection.request("turn/interrupt", { threadId, turnId });
  }

  #requireThread(): string {
    const threadId = this.nativeSessionId;
    if (!threadId) throw new Error("codex thread is not initialized");
    return threadId;
  }

  #receiveServerRequest(method: string, id: CodexRequestId, message: CodexRpcMessage): void {
    if (method === "currentTime/read") {
      this.#unknown(message, method);
      this.#connection.respond(id, { currentTimeAt: Math.floor(Date.now() / 1000) });
      return;
    }

    const request = this.#permissionRequest(method, id, objectOrEmpty(message.params), message);
    if (request) {
      this.emit({ type: "permission.requested", request, raw: message });
      return;
    }

    // Every unanswered server request blocks the agent, so default-deny the rest.
    this.#unknown(message, method);
    this.#connection.respondError(id, -32601, `unsupported Codex server request: ${method}`);
  }

  #permissionRequest(
    method: string,
    id: CodexRequestId,
    params: JsonObject,
    raw: CodexRpcMessage,
  ): PermissionRequest | undefined {
    switch (method) {
      case "item/commandExecution/requestApproval":
        return compact({
          // Concurrent approvals can share one itemId, so route on approvalId.
          id: stringValue(params["approvalId"]) ?? String(id),
          kind: "shell" as const,
          title: stringValue(params["reason"]) ?? "Allow Codex to run this command?",
          command: stringValue(params["command"]),
          cwd: stringValue(params["cwd"]),
          raw,
        });
      case "item/fileChange/requestApproval": {
        // The request carries no diff; correlate with the item we have seen.
        const itemId = stringValue(params["itemId"]);
        return compact({
          id: String(id),
          kind: "file_edit" as const,
          title: stringValue(params["reason"]) ?? "Allow Codex to apply these file changes?",
          changes: itemId ? this.#fileChanges.get(itemId) : undefined,
          raw,
        });
      }
      case "item/permissions/requestApproval":
        return compact({
          id: String(id),
          kind: permissionKind(params["permissions"]),
          title: stringValue(params["reason"]) ?? "Allow Codex additional permissions?",
          cwd: stringValue(params["cwd"]),
          raw,
        });
      case "item/tool/requestUserInput":
        return { id: String(id), kind: "other", title: "Codex needs user input", raw };
      case "mcpServer/elicitation/request":
        return { id: String(id), kind: "mcp", title: "An MCP server needs user input", raw };
      case "execCommandApproval":
        return compact({
          id: stringValue(params["approvalId"]) ?? String(id),
          kind: "shell" as const,
          title: stringValue(params["reason"]) ?? "Allow Codex to run this command?",
          // v1 carries argv where v2 carries a command line.
          command: arrayValue(params["command"]).filter(isString).join(" ") || undefined,
          cwd: stringValue(params["cwd"]),
          raw,
        });
      case "applyPatchApproval":
        return {
          id: String(id),
          kind: "file_edit",
          title: stringValue(params["reason"]) ?? "Allow Codex to apply this patch?",
          raw,
        };
      default:
        return undefined;
    }
  }

  /** Every emit inside a scoped block carries the owning subagent's id. */
  protected override emit(event: UnstampedEvent): void {
    super.emit(
      this.#scopedSubagentId !== undefined
        ? { ...event, subagentId: this.#scopedSubagentId }
        : event,
    );
  }

  #receiveNotification(method: string, message: CodexRpcMessage): void {
    const params = objectOrEmpty(message.params);
    // Spawned subagents are real threads sharing this connection; folding their
    // events into our turn state would corrupt it, but their item-level
    // activity is still worth surfacing — scoped to the subagent's id.
    if (!this.#ownThread(params)) {
      const threadId = stringValue(params["threadId"]);
      if (threadId !== undefined && this.#subagentThreads.has(threadId)) {
        this.#receiveSubagentNotification(method, params, message, threadId);
      } else {
        this.#unknown(message, method);
      }
      return;
    }

    switch (method) {
      case "thread/started": {
        const threadId = stringValue(objectOrEmpty(params["thread"])["id"]);
        if (threadId && !this.#sessionStarted) this.#emitSessionStarted(threadId, message);
        else this.#unknown(message, method);
        return;
      }
      case "turn/started":
        // BaseSession already emitted turn.started when prompt() began; a
        // second lifecycle event would double-count turns. Keep the native
        // frame observable without duplicating the lifecycle.
        this.#nativeTurnId = stringValue(objectOrEmpty(params["turn"])["id"]) ?? this.#nativeTurnId;
        this.emit({ type: "unknown", nativeType: "turn/started", raw: message });
        return;
      case "turn/diff/updated":
        this.emit({
          type: "turn.diff",
          diff: stringValue(params["diff"]) ?? "",
          raw: message,
        });
        return;
      case "account/rateLimits/updated":
        this.#rateLimitsUpdated(params, message);
        return;
      case "turn/completed": {
        const turn = objectOrEmpty(params["turn"]);
        const status = stringValue(turn["status"]);
        const active = this.#sdkTurnId !== undefined;
        this.#nativeTurnId = undefined;
        this.#sdkTurnId = undefined;
        if (status === "failed") {
          this.#failTurn(objectOrEmpty(turn["error"]), message, "Codex turn failed");
        } else if (!active) {
          this.#unknown(message, method);
        } else {
          this.completeTurn({
            stopReason: status === "interrupted" ? "interrupted" : "completed",
            raw: message,
          });
        }
        return;
      }
      case "item/agentMessage/delta":
        this.emit({ type: "message.delta", text: stringValue(params["delta"]) ?? "", raw: message });
        return;
      case "item/reasoning/textDelta":
      case "item/reasoning/summaryTextDelta":
        this.emit({ type: "reasoning.delta", text: stringValue(params["delta"]) ?? "", raw: message });
        return;
      case "turn/plan/updated":
        // Always the full list, never a delta — replace rather than merge.
        this.emit({
          type: "checklist.updated",
          items: planSteps(params["plan"]),
          source: "plan",
          raw: message,
        });
        return;
      case "item/commandExecution/outputDelta":
      case "item/fileChange/outputDelta": {
        const itemId = stringValue(params["itemId"]) ?? "unknown";
        this.#streamedToolOutput.add(itemId);
        this.emit({
          type: "tool.output",
          toolId: itemId,
          chunk: stringValue(params["delta"]) ?? "",
          raw: message,
        });
        return;
      }
      case "command/exec/outputDelta":
      case "process/outputDelta":
        this.emit({
          type: "tool.output",
          toolId: stringValue(params["processId"] ?? params["processHandle"]) ?? "unknown",
          chunk: decodeBase64(stringValue(params["deltaBase64"]) ?? ""),
          raw: message,
        });
        return;
      case "process/exited":
        this.emit({
          type: "tool.completed",
          toolId: stringValue(params["processHandle"]) ?? "unknown",
          outcome: numberValue(params["exitCode"]) === 0 ? "success" : "error",
          result: params,
          raw: message,
        });
        return;
      case "item/fileChange/patchUpdated": {
        // A proposal, not an applied edit: it feeds the approval prompt and
        // item/completed emits file.changed once the patch actually lands.
        const itemId = stringValue(params["itemId"]);
        if (itemId) this.#fileChanges.set(itemId, fileChanges(params["changes"]));
        return;
      }
      case "item/mcpToolCall/progress":
        this.emit({
          type: "tool.output",
          toolId: stringValue(params["itemId"]) ?? "unknown",
          chunk: stringValue(params["message"]) ?? "",
          raw: message,
        });
        return;
      case "item/started":
        this.#itemStarted(objectOrEmpty(params["item"]), message);
        return;
      case "item/completed":
        this.#itemCompleted(objectOrEmpty(params["item"]), message);
        return;
      case "thread/tokenUsage/updated": {
        const usage = objectOrEmpty(params["tokenUsage"]);
        const total = objectOrEmpty(usage["total"]);
        this.emit({
          type: "usage.updated",
          usage: compact({
            inputTokens: numberValue(total["inputTokens"]),
            outputTokens: numberValue(total["outputTokens"]),
            cachedInputTokens: numberValue(total["cachedInputTokens"]),
            reasoningTokens: numberValue(total["reasoningOutputTokens"]),
            contextUsed: numberValue(total["totalTokens"]),
            contextWindow: numberValue(usage["modelContextWindow"]),
          }),
          raw: message,
        });
        return;
      }
      case "model/rerouted": {
        const model = stringValue(params["toModel"]);
        if (model) this.emit({ type: "model.changed", model, raw: message });
        else this.#unknown(message, method);
        return;
      }
      case "error": {
        const error = objectOrEmpty(params["error"]);
        // willRetry means app-server is still working and the turn is alive.
        if (params["willRetry"] === true) {
          this.emit({
            type: "notice",
            level: "warning",
            message: stringValue(error["message"]) ?? "Codex reported an error",
            raw: message,
          });
          return;
        }
        this.#nativeTurnId = undefined;
        this.#sdkTurnId = undefined;
        this.#failTurn(error, message, "Codex reported an error");
        return;
      }
      case "warning":
      case "guardianWarning":
        this.emit({
          type: "notice",
          level: "warning",
          message: stringValue(params["message"]) ?? method,
          raw: message,
        });
        return;
      case "configWarning":
      case "deprecationNotice":
        this.emit({
          type: "notice",
          level: "warning",
          message: [stringValue(params["summary"]), stringValue(params["details"])]
            .filter(isString)
            .join(": ") || method,
          raw: message,
        });
        return;
      default:
        this.#unknown(message, method);
    }
  }

  /**
   * Item-level activity from a subagent thread, translated with every event
   * scoped to that subagent. Turn lifecycle, plan, and usage notifications for
   * foreign threads stay out — they belong to the subagent's own turn, and
   * folding them here would corrupt this session's state. Item ids are
   * namespaced by thread: Codex numbers items per thread, so raw ids collide.
   */
  #receiveSubagentNotification(
    method: string,
    params: JsonObject,
    message: CodexRpcMessage,
    threadId: string,
  ): void {
    const scopedId = (id: unknown): string => `${threadId}:${stringValue(id) ?? "unknown"}`;
    this.#scopedSubagentId = threadId;
    try {
      switch (method) {
        case "item/agentMessage/delta":
          this.emit({ type: "message.delta", text: stringValue(params["delta"]) ?? "", raw: message });
          return;
        case "item/reasoning/textDelta":
        case "item/reasoning/summaryTextDelta":
          this.emit({ type: "reasoning.delta", text: stringValue(params["delta"]) ?? "", raw: message });
          return;
        case "item/commandExecution/outputDelta":
        case "item/fileChange/outputDelta": {
          const toolId = scopedId(params["itemId"]);
          this.#streamedToolOutput.add(toolId);
          this.emit({ type: "tool.output", toolId, chunk: stringValue(params["delta"]) ?? "", raw: message });
          return;
        }
        case "item/mcpToolCall/progress":
          this.emit({
            type: "tool.output",
            toolId: scopedId(params["itemId"]),
            chunk: stringValue(params["message"]) ?? "",
            raw: message,
          });
          return;
        case "item/started":
          this.#itemStarted({ ...objectOrEmpty(params["item"]), id: scopedId(objectOrEmpty(params["item"])["id"]) }, message);
          return;
        case "item/completed":
          this.#itemCompleted({ ...objectOrEmpty(params["item"]), id: scopedId(objectOrEmpty(params["item"])["id"]) }, message);
          return;
        default:
          this.#unknown(message, method);
      }
    } finally {
      this.#scopedSubagentId = undefined;
    }
  }

  /**
   * Rate-limit pushes are sparse rolling updates: null means "unknown", never
   * "cleared", so values merge into the last snapshot instead of replacing it.
   */
  #rateLimitsUpdated(params: JsonObject, raw: CodexRpcMessage): void {
    const snapshot = objectOrEmpty(params["rateLimits"] ?? params);
    for (const name of ["primary", "secondary"] as const) {
      const value = snapshot[name];
      if (value === null || typeof value !== "object") continue;
      const window = objectOrEmpty(value);
      const merged: RateLimit = { ...this.#rateLimits.get(name), name };
      const usedPercent = numberValue(window["usedPercent"]);
      const windowMinutes = numberValue(window["windowDurationMins"]);
      const resetsAt = numberValue(window["resetsAt"]);
      if (usedPercent !== undefined) merged.usedPercent = usedPercent;
      if (windowMinutes !== undefined) merged.windowMinutes = windowMinutes;
      if (resetsAt !== undefined) merged.resetsAt = resetsAt;
      this.#rateLimits.set(name, merged);
    }
    this.emit({ type: "limits.updated", limits: [...this.#rateLimits.values()], raw });
  }

  #itemStarted(item: JsonObject, raw: CodexRpcMessage): void {
    const type = stringValue(item["type"]);
    if (type === "reasoning") {
      this.emit({ type: "reasoning.started", raw });
      return;
    }
    const tool = toolFromItem(item);
    if (!tool) {
      this.#unknown(raw, `item/started:${type ?? "unknown"}`);
      return;
    }
    if (type === "fileChange") this.#fileChanges.set(tool.id, fileChanges(item["changes"]));
    this.emit({ type: "tool.started", tool, raw });
    if (type === "collabAgentToolCall") {
      for (const id of arrayValue(item["receiverThreadIds"]).filter(isString)) {
        this.#subagentThreads.add(id);
        this.emit({
          type: "subagent.started",
          subagent: compact({ id, task: stringValue(item["prompt"]), native: true }),
          raw,
        });
      }
    }
  }

  #itemCompleted(item: JsonObject, raw: CodexRpcMessage): void {
    const type = stringValue(item["type"]);
    if (type === "agentMessage") {
      this.emit({ type: "message.completed", text: stringValue(item["text"]) ?? "", raw });
      return;
    }
    if (type === "reasoning") {
      // Two independent streams: raw content and the summary. Never interleave.
      const content = arrayValue(item["content"]).filter(isString);
      const summary = arrayValue(item["summary"]).filter(isString);
      const text = content.length > 0 ? content.join("") : summary.join("\n");
      this.emit({ type: "reasoning.completed", ...(text ? { text } : {}), raw });
      return;
    }
    const tool = toolFromItem(item);
    if (!tool) {
      this.#unknown(raw, `item/completed:${type ?? "unknown"}`);
      return;
    }
    const status = stringValue(item["status"]);
    if (type === "commandExecution") {
      const output = stringValue(item["aggregatedOutput"]);
      if (output && !this.#streamedToolOutput.has(tool.id)) {
        this.emit({ type: "tool.output", toolId: tool.id, chunk: output, raw });
      }
    }
    if (type === "fileChange") {
      const changes = fileChanges(item["changes"]);
      this.#fileChanges.set(tool.id, changes);
      // A declined or failed patch never reached the working tree.
      if (status === "completed" && !this.#emittedFileChanges.has(tool.id)) {
        this.#emittedFileChanges.add(tool.id);
        this.emit({ type: "file.changed", changes, raw });
      }
    }
    const outcome = toolOutcome(status);
    this.emit({ type: "tool.completed", toolId: tool.id, outcome, result: item, raw });
    if (type === "collabAgentToolCall") {
      for (const id of arrayValue(item["receiverThreadIds"]).filter(isString)) {
        this.#subagentThreads.delete(id);
        this.emit({
          type: "subagent.completed",
          subagent: compact({ id, task: stringValue(item["prompt"]), native: true }),
          outcome,
          raw,
        });
      }
    }
  }

  /** Report a native `TurnError` as both a notice and the turn's failure. */
  #failTurn(error: JsonObject, raw: CodexRpcMessage, fallback: string): void {
    const message = stringValue(error["message"]) ?? fallback;
    this.emit({ type: "notice", level: "error", message, raw });
    this.failTurn(message, errorCode(error["codexErrorInfo"]));
  }

  #ownThread(params: JsonObject): boolean {
    const threadId = stringValue(params["threadId"]);
    return threadId === undefined
      || this.nativeSessionId === undefined
      || threadId === this.nativeSessionId;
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

  #unknown(raw: unknown, nativeType?: string): void {
    this.emit({
      type: "unknown",
      ...(nativeType !== undefined ? { nativeType } : {}),
      raw,
    });
  }
}

export function parseCodexModels(value: unknown): ModelInfo[] {
  const response = objectOrEmpty(value);
  if (!Array.isArray(response["data"])) {
    throw new ProtocolError("codex", "Codex model/list response did not include data");
  }
  return response["data"].map((entry, index): ModelInfo => {
    const model = objectOrEmpty(entry);
    const id = stringValue(model["model"] ?? model["id"]);
    if (!id) throw new ProtocolError("codex", `Codex model at index ${index} has no id`);
    const efforts = Array.isArray(model["supportedReasoningEfforts"])
      ? model["supportedReasoningEfforts"].flatMap((effort) => {
          const name = stringValue(objectOrEmpty(effort)["reasoningEffort"]);
          return name === undefined ? [] : [name];
        })
      : [];
    const modalities = Array.isArray(model["inputModalities"])
      ? model["inputModalities"].filter((item): item is string => typeof item === "string")
      : [];
    const description = stringValue(model["description"]);
    return {
      id,
      displayName: stringValue(model["displayName"]) ?? id,
      ...(description !== undefined ? { description } : {}),
      ...(model["isDefault"] === true ? { isDefault: true } : {}),
      ...(model["hidden"] === true ? { hidden: true } : {}),
      ...(model["upgrade"] != null ? { status: "deprecated" as const } : {}),
      ...(efforts.length > 0 ? { reasoningEfforts: efforts } : {}),
      ...(modalities.length > 0 ? { supportsImages: modalities.includes("image") } : {}),
    };
  });
}

function nativePolicy(mode: PermissionMode, cwd: string): NativePolicy {
  if (mode === "read-only") {
    return {
      approvalPolicy: "on-request",
      sandbox: "read-only",
      sandboxPolicy: { type: "readOnly", networkAccess: false },
    };
  }
  if (mode === "full-auto") {
    // "never" is the only policy that stops app-server asking, but it also
    // removes the escalation path around sandbox denials (e.g. the read-only
    // `.git` carve-out of workspace-write) — so full-auto drops the sandbox
    // instead of silently making those commands impossible.
    return {
      approvalPolicy: "never",
      sandbox: "danger-full-access",
      sandboxPolicy: { type: "dangerFullAccess" },
    };
  }
  return {
    approvalPolicy: "on-request",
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
  switch (type) {
    case "commandExecution":
      return compact({
        id,
        name: "commandExecution",
        kind: "shell" as const,
        input: item,
        title: stringValue(item["command"]),
      });
    case "fileChange":
      return { id, name: "fileChange", kind: "file_edit", input: item, title: "Apply file changes" };
    case "mcpToolCall": {
      const server = stringValue(item["server"]) ?? "mcp";
      const tool = stringValue(item["tool"]) ?? "tool";
      return { id, name: `${server}/${tool}`, kind: "mcp", input: item, title: `${server}: ${tool}` };
    }
    case "webSearch":
      return compact({
        id,
        name: "webSearch",
        kind: "web" as const,
        input: item,
        title: stringValue(item["query"]),
      });
    case "dynamicToolCall":
      return { id, name: stringValue(item["tool"]) ?? "dynamicTool", kind: "other", input: item };
    case "collabAgentToolCall":
      return { id, name: stringValue(item["tool"]) ?? "collabAgent", kind: "task", input: item };
    default:
      return undefined;
  }
}

/** Item statuses are `inProgress | completed | failed`, plus `declined` on approvals. */
function toolOutcome(status: string | undefined): "success" | "error" | "canceled" {
  if (status === "failed") return "error";
  if (status === "declined") return "canceled";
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
    // PatchChangeKind is camelCase apart from `update.move_path`.
    const movePath = stringValue(kind["move_path"]);
    if (nativeKind === "add") return [compact({ path, kind: "create" as const, diff })];
    if (nativeKind === "delete") return [compact({ path, kind: "delete" as const, diff })];
    if (movePath) return [compact({ path: movePath, kind: "rename" as const, fromPath: path, diff })];
    return [compact({ path, kind: "modify" as const, diff })];
  });
}

function planSteps(value: unknown): ChecklistItem[] {
  return arrayValue(value).flatMap((entry) => {
    if (!isObject(entry)) return [];
    const step = stringValue(entry["step"]);
    const status = stringValue(entry["status"]);
    if (!step || (status !== "pending" && status !== "inProgress" && status !== "completed")) return [];
    return [{ text: step, status: status === "inProgress" ? "in_progress" as const : status }];
  });
}

/**
 * `availableDecisions`, when present, is the set app-server will accept for this
 * prompt. The object-shaped decisions (policy amendments) are reachable only
 * through `updatedInput`.
 */
function approvalDecision(params: JsonObject, response: PermissionResponse): unknown {
  if (response.updatedInput !== undefined) return response.updatedInput;
  const available = arrayValue(params["availableDecisions"]);
  const allowed = new Set(available.filter(isString));
  const constrained = available.length > 0;
  if (response.behavior === "allow") {
    const preferred = response.scope === "session" ? "acceptForSession" : "accept";
    if (!constrained || allowed.has(preferred)) return preferred;
    if (allowed.has("accept")) return "accept";
    return allowed.has("cancel") ? "cancel" : "decline";
  }
  if (!constrained || allowed.has("decline")) return "decline";
  return "cancel";
}

/** v1 `ReviewDecision` — a different, snake_case enum from the v2 decisions. */
function legacyDecision(response: PermissionResponse): unknown {
  if (response.behavior === "allow") {
    return response.scope === "session" ? "approved_for_session" : "approved";
  }
  return response.message ? { denied: { rejection: response.message } } : "abort";
}

function permissionKind(value: unknown): PermissionRequest["kind"] {
  const permissions = objectOrEmpty(value);
  if (permissions["network"] != null) return "network";
  if (permissions["fileSystem"] != null) return "file_edit";
  return "other";
}

/** `CodexErrorInfo` mixes bare strings with single-key objects. */
function errorCode(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (isObject(value)) return Object.keys(value)[0];
  return undefined;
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
  return Buffer.from(value, "base64").toString("utf8");
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}
