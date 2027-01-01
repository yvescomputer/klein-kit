import type { AgentEventOf, AgentEventType, ChecklistItem, FileChange, SubagentInfo, ToolKind } from "../../types/events.js";
import type { PermissionKind, PermissionMode, PermissionRequest, PermissionResponse } from "../../types/permissions.js";
import type { ModelInfo } from "../../types/provider.js";
import type { ReasoningEffort, Usage } from "../../types/session.js";

/**
 * Antigravity over the Agent Client Protocol (`agy acp`). This module turns
 * ACP payloads into klein-kit events and back; it holds no process state.
 * Field names are read defensively: agy sends several spellings of the same
 * field (PascalCase tool inputs, snake_case and camelCase outputs), and
 * nothing it sends is required to be there.
 */
export type AcpRecord = Record<string, unknown>;

type Unstamped<T extends AgentEventType> = Omit<AgentEventOf<T>, "provider" | "sessionId" | "timestamp" | "turnId">;

export type TranslatedEvent =
  | Unstamped<"message.delta">
  | Unstamped<"message.completed">
  | Unstamped<"reasoning.started">
  | Unstamped<"reasoning.delta">
  | Unstamped<"reasoning.completed">
  | Unstamped<"tool.started">
  | Unstamped<"tool.output">
  | Unstamped<"tool.completed">
  | Unstamped<"subagent.started">
  | Unstamped<"subagent.updated">
  | Unstamped<"subagent.completed">
  | Unstamped<"workflow.message">
  | Unstamped<"file.changed">
  | Unstamped<"checklist.updated">
  | Unstamped<"usage.updated">
  | Unstamped<"notice">
  | Unstamped<"unknown">;

export type TranslatedEmit = (event: TranslatedEvent) => void;

/** A background subagent that ACP launched via `invoke_subagent` / `start_subagent`. */
export interface LaunchedSubagent {
  subagentId: string;
  info: SubagentInfo;
  role?: string;
  typeName?: string;
  prompt?: string;
}

/** Callbacks for Antigravity subagent lifecycle signals observed on the ACP stream. */
export interface AcpSubagentHooks {
  onLaunched?(launch: LaunchedSubagent): void;
  onLaunchFailed?(subagentId: string): void;
  onKilled?(ids: string[] | "all"): void;
  /** The session's agent used its `swarm` tool: it has workers, in files of their own. */
  onSwarm?(): void;
}

/** What a `config_option_update` or a session's start says about its settings. */
export interface SessionSettings {
  /** The model select's current value (a model family, e.g. `gemini-4-neon`). */
  model?: string;
  /** The thinking-level select's current value. */
  effort?: string;
  /** The mode select's current value (`default`, `accept-edits`, `auto`, `plan`). */
  mode?: string;
}

interface ToolState {
  name: string;
  kind: ToolKind;
  started: boolean;
  finished: boolean;
  /** Edits announced by the tool's diff content, so the result can carry them. */
  changes: FileChange[];
  /** Output text already streamed to the card. */
  output: string;
  /** Snippet edits from the diff content, as Klein's diff view reads them. */
  edits: Edit[];
  /** The tool's input, merged across updates (a later one may carry less). */
  input: AcpRecord;
}

/**
 * The live state of one session's update stream: text and thought being
 * streamed, and tool calls between their announcement and their end. One
 * per session; a turn's end flushes what is still open.
 */
export class AcpUpdateStream {
  /** The session's MCP server names, to tell `mcp_<server>_<tool>` apart. */
  readonly #servers: readonly string[];
  readonly #hooks: AcpSubagentHooks;
  #text = "";
  #thought = "";
  #thinking = false;
  readonly #tools = new Map<string, ToolState>();

  constructor(servers: readonly string[] = [], hooks: AcpSubagentHooks = {}) {
    this.#servers = servers;
    this.#hooks = hooks;
  }

  /** Translate one `session/update` payload's `update`. Never throws. */
  translate(update: AcpRecord, raw: unknown, emit: TranslatedEmit): SessionSettings | undefined {
    const kind = str(update, "sessionUpdate");
    switch (kind) {
      case "agent_message_chunk": {
        const text = contentText(update["content"]);
        if (text === undefined) {
          emit({ type: "unknown", nativeType: kind, raw });
          return undefined;
        }
        this.#closeThought(raw, emit);
        if (text) {
          this.#text += text;
          emit({ type: "message.delta", text, raw });
        }
        return undefined;
      }
      case "agent_thought_chunk": {
        const text = contentText(update["content"]);
        if (text === undefined) {
          emit({ type: "unknown", nativeType: kind, raw });
          return undefined;
        }
        this.#closeText(raw, emit);
        if (!this.#thinking) {
          this.#thinking = true;
          emit({ type: "reasoning.started", raw });
        }
        if (text) {
          this.#thought += text;
          emit({ type: "reasoning.delta", text, raw });
        }
        return undefined;
      }
      case "tool_call":
      case "tool_call_update":
        this.#closeText(raw, emit);
        this.#closeThought(raw, emit);
        this.#tool(update, raw, emit);
        return undefined;
      case "plan": {
        const items = planItems(update["entries"]);
        if (items) emit({ type: "checklist.updated", items, source: "plan", raw });
        else emit({ type: "unknown", nativeType: kind, raw });
        return undefined;
      }
      case "usage_update": {
        const usage: Usage = {};
        const used = num(update, "used");
        const size = num(update, "size");
        if (used !== undefined) usage.contextUsed = used;
        if (size !== undefined && size > 0) usage.contextWindow = size;
        const cost = rec(update, "cost");
        const amount = cost ? num(cost, "amount") : undefined;
        if (amount !== undefined && (str(cost ?? {}, "currency") ?? "USD").toUpperCase() === "USD") usage.costUSD = amount;
        if (Object.keys(usage).length > 0) emit({ type: "usage.updated", usage, raw });
        else emit({ type: "unknown", nativeType: kind, raw });
        return undefined;
      }
      case "config_option_update":
        return settingsFromConfig(update["configOptions"]);
      case "current_mode_update": {
        const mode = str(update, "currentModeId") ?? str(update, "modeId");
        return mode ? { mode } : undefined;
      }
      default:
        // session_info_update (a title), available_commands_update, user_message_chunk
        // (history replay) and anything newer: kept, not shown.
        emit({ type: "unknown", ...(kind ? { nativeType: kind } : {}), raw });
        return undefined;
    }
  }

  /** End of a turn: close the reply and the thought, so the next turn starts fresh. */
  flush(raw: unknown, emit: TranslatedEmit): void {
    this.#closeThought(raw, emit);
    this.#closeText(raw, emit);
  }

  /**
   * The turn was stopped, or the agent went away: tools still running will
   * never report back, so close their cards rather than leave them spinning.
   * Tools that were only announced (never started) are dropped quietly.
   */
  abandon(emit: TranslatedEmit): void {
    this.flush(undefined, emit);
    for (const [id, tool] of this.#tools) {
      if (tool.started && !tool.finished) {
        emit({ type: "tool.completed", toolId: id, outcome: "canceled", raw: undefined });
        if (SUBAGENT_LAUNCH_TOOLS.has(tool.name) || SYNC_SUBAGENT_TOOLS.has(tool.name)) {
          if (SUBAGENT_LAUNCH_TOOLS.has(tool.name)) this.#hooks.onLaunchFailed?.(id);
          emit({
            type: "subagent.completed",
            subagent: subagentInfoFromInput(id, tool.input, SUBAGENT_LAUNCH_TOOLS.has(tool.name), tool.name),
            outcome: "canceled",
            raw: undefined,
          });
        }
      }
    }
    this.#tools.clear();
  }

  /** Forget finished tools between turns; ones still running stay (agy can run commands past a turn). */
  settle(): void {
    for (const [id, tool] of this.#tools) if (tool.finished) this.#tools.delete(id);
  }

  /** A tool's name and kind, once it was announced. */
  tool(id: string): { name: string; kind: ToolKind } | undefined {
    const tool = this.#tools.get(id);
    return tool ? { name: tool.name, kind: tool.kind } : undefined;
  }

  #closeText(raw: unknown, emit: TranslatedEmit): void {
    if (!this.#text) return;
    const text = this.#text;
    this.#text = "";
    if (text.trim()) emit({ type: "message.completed", text, raw });
  }

  #closeThought(raw: unknown, emit: TranslatedEmit): void {
    if (!this.#thinking) return;
    const text = this.#thought;
    this.#thinking = false;
    this.#thought = "";
    emit({ type: "reasoning.completed", ...(text ? { text } : {}), raw });
  }

  #tool(update: AcpRecord, raw: unknown, emit: TranslatedEmit): void {
    const id = str(update, "toolCallId");
    if (!id) {
      emit({ type: "unknown", nativeType: str(update, "sessionUpdate") ?? "tool_call", raw });
      return;
    }
    const status = normalizeStatus(str(update, "status"));
    let tool = this.#tools.get(id);
    if (!tool) {
      const name = acpToolName(update);
      tool = { name, kind: acpToolKind(update, name), started: false, finished: false, changes: [], output: "", edits: [], input: {} };
      this.#tools.set(id, tool);
    }
    const input = rec(update, "rawInput") ?? rec(update, "args");
    if (input) tool.input = { ...input, ...tool.input };
    const changes = diffChanges(update["content"]);
    if (changes.length > 0) {
      tool.changes = mergeChanges(tool.changes, changes);
      tool.edits = diffEdits(update["content"]);
    }

    // A tool waiting on approval shows up as the permission card; its row
    // starts once it runs, so a denied one never leaves a card behind.
    if (!tool.started && status !== "pending") {
      tool.started = true;
      emit({ type: "tool.started", tool: toolInvocation(id, tool, update, this.#servers), raw });
      if (tool.name === "swarm") this.#hooks.onSwarm?.();
      if (SUBAGENT_LAUNCH_TOOLS.has(tool.name)) {
        const launch = launchedSubagent(id, tool.input, tool.name);
        emit({ type: "subagent.started", subagent: launch.info, raw });
        this.#hooks.onLaunched?.(launch);
      } else if (SYNC_SUBAGENT_TOOLS.has(tool.name)) {
        emit({ type: "subagent.started", subagent: subagentInfoFromInput(id, tool.input, false, tool.name), raw });
      }
    }
    if (status !== "completed" && status !== "failed") return;
    if (tool.finished) return;
    if (!tool.started) {
      tool.started = true;
      emit({ type: "tool.started", tool: toolInvocation(id, tool, update, this.#servers), raw });
      if (SUBAGENT_LAUNCH_TOOLS.has(tool.name)) {
        const launch = launchedSubagent(id, tool.input, tool.name);
        emit({ type: "subagent.started", subagent: launch.info, raw });
        if (status === "completed") this.#hooks.onLaunched?.(launch);
      } else if (SYNC_SUBAGENT_TOOLS.has(tool.name)) {
        emit({ type: "subagent.started", subagent: subagentInfoFromInput(id, tool.input, false, tool.name), raw });
      }
    }
    tool.finished = true;

    const output = toolOutputText(update);
    if (output && output !== tool.output) {
      const chunk = output.startsWith(tool.output) ? output.slice(tool.output.length) : output;
      tool.output = output;
      if (chunk) emit({ type: "tool.output", toolId: id, chunk, raw });
    }
    const failed = status === "failed";
    if (!failed && tool.kind === "file_edit") {
      const edited = tool.changes.length > 0 ? tool.changes : locationChanges(update);
      if (edited.length > 0) emit({ type: "file.changed", changes: edited, raw });
    }
    const outcome = failed ? (str(update, "status") === "cancelled" ? "canceled" : "error") : "success";
    const result = toolResult(update, tool);
    emit({
      type: "tool.completed",
      toolId: id,
      outcome,
      ...(result !== undefined ? { result } : {}),
      raw,
    });
    if (SUBAGENT_LAUNCH_TOOLS.has(tool.name)) {
      if (failed) {
        this.#hooks.onLaunchFailed?.(id);
        emit({
          type: "subagent.completed",
          subagent: subagentInfoFromInput(id, tool.input, true, tool.name),
          outcome,
          ...(tool.output ? { summary: tool.output } : {}),
          raw,
        });
      }
    } else if (SYNC_SUBAGENT_TOOLS.has(tool.name)) {
      emit({
        type: "subagent.completed",
        subagent: subagentInfoFromInput(id, tool.input, false, tool.name),
        outcome,
        ...(tool.output ? { summary: tool.output } : {}),
        raw,
      });
    } else if (!failed && tool.name === "manage_subagents") {
      const killed = managedSubagentKill(tool.input);
      if (killed !== undefined) this.#hooks.onKilled?.(killed);
    }
  }
}

// ---- tools -------------------------------------------------------------------

const SHELL_TOOLS = new Set(["run_command", "send_command_input", "command_status", "read_terminal"]);
const READ_TOOLS = new Set(["read_file", "view_file", "view_file_outline", "view_code_item", "list_dir", "read_resource", "list_resources", "client_view_file"]);
const EDIT_TOOLS = new Set([
  "write_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "edit_file",
  "sed_file",
  "notebook_edit",
  "client_edit_file",
  "delete_file",
  "move_file",
]);
const SEARCH_TOOLS = new Set(["grep_search", "find_by_name", "codebase_search"]);
const WEB_TOOLS = new Set(["read_url_content", "search_web", "view_content_chunk"]);
const SUBAGENT_LAUNCH_TOOLS = new Set(["invoke_subagent", "start_subagent"]);
const SYNC_SUBAGENT_TOOLS = new Set(["browser_subagent"]);
const TASK_TOOLS = new Set(["invoke_subagent", "start_subagent", "browser_subagent", "define_subagent", "manage_subagents"]);

/** Normalize an Antigravity subagent tool's input into a Klein `SubagentInfo`. */
export function subagentInfoFromInput(id: string, input: AcpRecord, background: boolean, toolName?: string): SubagentInfo {
  const role = str(input, "Role") ?? str(input, "role") ?? str(input, "TaskName") ?? str(input, "task_name");
  const typeName = str(input, "TypeName") ?? str(input, "type_name") ?? str(input, "name");
  const fallback = toolName === "browser_subagent" ? "Browser" : undefined;
  const name = role?.trim() || typeName?.trim() || fallback;
  const task = (str(input, "Prompt") ?? str(input, "prompt") ?? str(input, "Task") ?? str(input, "task"))?.trim();
  return {
    id,
    native: true,
    ...(background ? { background: true } : {}),
    ...(name ? { name } : {}),
    ...(task ? { task } : {}),
  };
}

function launchedSubagent(id: string, input: AcpRecord, toolName: string): LaunchedSubagent {
  const role = (str(input, "Role") ?? str(input, "role"))?.trim();
  const typeName = (str(input, "TypeName") ?? str(input, "type_name"))?.trim();
  const prompt = (str(input, "Prompt") ?? str(input, "prompt") ?? str(input, "Task") ?? str(input, "task"))?.trim();
  return {
    subagentId: id,
    info: subagentInfoFromInput(id, input, true, toolName),
    ...(role ? { role } : {}),
    ...(typeName ? { typeName } : {}),
    ...(prompt ? { prompt } : {}),
  };
}

/** Which subagent conversation ids a `manage_subagents` call killed, if any. */
export function managedSubagentKill(input: AcpRecord): string[] | "all" | undefined {
  const action = (str(input, "Action") ?? str(input, "action"))?.trim().toLowerCase();
  if (action === "kill_all") return "all";
  if (action === "kill") {
    const rawIds = input["ConversationIds"] ?? input["conversation_ids"];
    if (!Array.isArray(rawIds)) return undefined;
    const ids = rawIds.filter((value): value is string => typeof value === "string" && value.length > 0);
    return ids.length > 0 ? ids : undefined;
  }
  return undefined;
}

/**
 * The tool's native name. agy 1.5 sends it as `name`; otherwise it is in the
 * title: "Running search_web", "Run edit_file?", a bare "run_command", or an
 * MCP call ("Run mcp_<server>_<tool>", "MCP Tool <tool>").
 */
export function acpToolName(update: AcpRecord): string {
  const named = str(update, "name");
  if (named) return named;
  const title = str(update, "title")?.trim() ?? "";
  const running = /^Run(?:ning)? ([^\s?]+)\??$/.exec(title);
  if (running?.[1]) return running[1];
  if (/^[a-z][a-z0-9_]*$/.test(title)) return title;
  if (/^MCP Tool /.test(title)) return "call_mcp_tool";
  return str(update, "kind") ?? "tool";
}

export function acpToolKind(update: AcpRecord, name: string): ToolKind {
  if (isMcpCall(update, name)) return "mcp";
  if (TASK_TOOLS.has(name)) return "task";
  if (SHELL_TOOLS.has(name)) return "shell";
  if (EDIT_TOOLS.has(name)) return "file_edit";
  if (READ_TOOLS.has(name)) return "file_read";
  if (SEARCH_TOOLS.has(name)) return "search";
  if (WEB_TOOLS.has(name) || name.startsWith("browser_") || name.includes("_browser_")) return "web";
  switch (str(update, "kind")) {
    case "execute":
      return "shell";
    case "edit":
    case "delete":
    case "move":
      return "file_edit";
    case "read":
      return "file_read";
    case "search":
      return "search";
    case "fetch":
      return "web";
    default:
      return "other";
  }
}

function isMcpCall(update: AcpRecord, name: string): boolean {
  const meta = rec(update, "_meta");
  return meta?.["is_mcp_tool_call"] === true || name === "call_mcp_tool" || /^mcp_/.test(name);
}

/**
 * The MCP server and tool a call goes to, when it is one. agy names exposed
 * MCP tools `mcp_<server>_<tool>`, so the session's server names tell where
 * the server's ends (it may hold `_` itself); calls
 * through `call_mcp_tool` name both in their input.
 */
export function mcpCall(update: AcpRecord, servers: readonly string[] = []): { server?: string; tool?: string } | undefined {
  const input = toolInput(update);
  const server = str(input, "server") ?? str(input, "ServerName") ?? str(input, "server_name");
  const tool = str(input, "tool") ?? str(input, "ToolName") ?? str(input, "tool_name");
  if (server) return { server, ...(tool ? { tool } : {}) };
  const name = acpToolName(update);
  if (!name.startsWith("mcp_")) return isMcpCall(update, name) ? (tool ? { tool } : {}) : undefined;
  const rest = name.slice(4);
  for (const candidate of [...servers].sort((a, b) => b.length - a.length)) {
    // agy 1.5.13 keeps the name as written; match a sanitized one too.
    for (const spelling of new Set([candidate, candidate.replace(/[^A-Za-z0-9_-]/g, "_"), candidate.replace(/[^A-Za-z0-9]/g, "_")])) {
      const prefix = `${spelling}_`;
      if (rest.startsWith(prefix)) return { server: candidate, tool: rest.slice(prefix.length) };
    }
  }
  return { tool: rest };
}

function toolInput(update: AcpRecord): AcpRecord {
  return rec(update, "rawInput") ?? rec(update, "args") ?? {};
}

function toolInvocation(
  id: string,
  tool: ToolState,
  update: AcpRecord,
  servers: readonly string[],
): AgentEventOf<"tool.started">["tool"] {
  const input: AcpRecord = { ...tool.input };
  // Shapes Klein's diff view reads: one `old_string`/`new_string` pair per edit.
  if (tool.kind === "file_edit") {
    const path = tool.changes[0]?.path ?? editPath(input) ?? locationPath(update);
    if (path && input["file_path"] === undefined) input["file_path"] = path;
    const edits = tool.edits;
    if (edits.length === 1 && edits[0]) {
      input["old_string"] = edits[0].old_string;
      input["new_string"] = edits[0].new_string;
    } else if (edits.length > 1) {
      input["edits"] = edits;
    } else {
      const target = str(input, "Target") ?? str(input, "TargetContent");
      const replacement = str(input, "Replacement") ?? str(input, "ReplacementContent");
      if (target !== undefined && replacement !== undefined && input["old_string"] === undefined) {
        input["old_string"] = target;
        input["new_string"] = replacement;
      } else {
        const content = str(input, "CodeContent") ?? str(input, "code_content") ?? str(input, "Content");
        if (content !== undefined && input["content"] === undefined) input["content"] = content;
      }
    }
  }
  if (tool.kind === "shell") {
    const command = commandLine(input);
    if (command && input["command"] === undefined) input["command"] = command;
  }
  const title = toolTitle(tool, input, update, servers);
  return { id, name: tool.name, kind: tool.kind, input, ...(title ? { title } : {}) };
}

/** Build a normalized `tool.started` invocation for a tool call read from an Antigravity transcript. */
export function toolInvocationFromTranscript(
  id: string,
  name: string,
  input: AcpRecord,
  servers: readonly string[] = [],
): AgentEventOf<"tool.started">["tool"] {
  const update: AcpRecord = { name, rawInput: input };
  const tool: ToolState = {
    name,
    kind: acpToolKind(update, name),
    started: true,
    finished: false,
    changes: [],
    output: "",
    edits: [],
    input,
  };
  return toolInvocation(id, tool, update, servers);
}

/** The one thing a tool acts on, as its row's title. */
function toolTitle(tool: ToolState, input: AcpRecord, update: AcpRecord, servers: readonly string[]): string | undefined {
  if (tool.kind === "shell") return commandLine(input);
  if (tool.kind === "task") {
    const role = str(input, "Role") ?? str(input, "role");
    const prompt = str(input, "Prompt") ?? str(input, "prompt") ?? str(input, "Task");
    return [role, prompt].filter(Boolean).join(": ").slice(0, 200) || undefined;
  }
  if (tool.kind === "mcp") {
    const call = mcpCall(update, servers);
    if (call?.tool) return call.server ? `${call.server} · ${call.tool}` : call.tool;
  }
  const subject =
    str(input, "TargetFile") ??
    str(input, "AbsolutePath") ??
    str(input, "absolute_path") ??
    str(input, "file_path") ??
    str(input, "Path") ??
    str(input, "path") ??
    str(input, "DirectoryPath") ??
    str(input, "SearchPath") ??
    str(input, "SearchDirectory") ??
    str(input, "Query") ??
    str(input, "query") ??
    str(input, "Pattern") ??
    str(input, "pattern") ??
    str(input, "Url") ??
    str(input, "url") ??
    locationPath(update);
  if (subject) return subject;
  const title = str(update, "title");
  // A title that only restates the tool's name says nothing a row doesn't.
  return title && acpToolName({ title }) !== tool.name ? title : undefined;
}

function commandLine(input: AcpRecord): string | undefined {
  return str(input, "CommandLine") ?? str(input, "command_line") ?? str(input, "commandLine") ?? str(input, "command");
}

function editPath(input: AcpRecord): string | undefined {
  return (
    str(input, "TargetFile") ??
    str(input, "target_file") ??
    str(input, "AbsolutePath") ??
    str(input, "file_path") ??
    str(input, "Path") ??
    str(input, "path")
  );
}

function locationPath(update: AcpRecord): string | undefined {
  const locations = update["locations"];
  if (!Array.isArray(locations)) return undefined;
  for (const location of locations) {
    if (isRecord(location)) {
      const path = str(location, "path");
      if (path) return path;
    }
  }
  return undefined;
}

function locationChanges(update: AcpRecord): FileChange[] {
  const path = locationPath(update) ?? editPath(toolInput(update));
  return path ? [{ path, kind: "modify" }] : [];
}

/** The text a tool produced: a command's combined output, or its text content. */
function toolOutputText(update: AcpRecord): string | undefined {
  const output = update["rawOutput"];
  if (isRecord(output)) {
    const text =
      str(output, "combinedOutput") ??
      str(output, "combined_output") ??
      str(output, "output") ??
      str(output, "formatted_output") ??
      str(output, "stdout");
    if (text !== undefined) return text;
  }
  const content = update["content"];
  if (!Array.isArray(content)) return undefined;
  const texts: string[] = [];
  for (const block of content) {
    if (!isRecord(block) || block["type"] !== "content") continue;
    const text = contentText(block["content"]);
    if (text) texts.push(text);
  }
  return texts.length > 0 ? texts.join("\n") : undefined;
}

function toolResult(update: AcpRecord, tool: ToolState): unknown {
  const output = update["rawOutput"];
  if (tool.kind === "file_edit" && tool.changes.length > 0) {
    return { changes: tool.changes, ...(output !== undefined ? { output } : {}) };
  }
  if (isRecord(output)) {
    const exit = num(output, "exitCode") ?? num(output, "exit_code");
    if (exit !== undefined) return { exitCode: exit, output: tool.output };
  }
  return output;
}

function normalizeStatus(status: string | undefined): "pending" | "in_progress" | "completed" | "failed" | undefined {
  switch (status) {
    case "pending":
      return "pending";
    case "in_progress":
    case "inProgress":
      return "in_progress";
    case "completed":
      return "completed";
    case "failed":
    case "cancelled":
    case "canceled":
      return "failed";
    default:
      return undefined;
  }
}

// ---- diffs ---------------------------------------------------------------------

interface Edit {
  old_string: string;
  new_string: string;
}

function diffBlocks(content: unknown): AcpRecord[] {
  if (!Array.isArray(content)) return [];
  return content.filter((block): block is AcpRecord => isRecord(block) && block["type"] === "diff" && typeof block["path"] === "string");
}

function diffEdits(content: unknown): Edit[] {
  return diffBlocks(content).map((block) => ({
    old_string: str(block, "oldText") ?? "",
    new_string: str(block, "newText") ?? "",
  }));
}

/**
 * ACP diffs carry the replaced snippet and its replacement, not whole files
 * or line numbers; each becomes a hunk Klein can render (its line numbers are
 * not real). A diff without `oldText` creates the file.
 */
function diffChanges(content: unknown): FileChange[] {
  return diffBlocks(content).map((block) => {
    const path = block["path"] as string;
    const before = block["oldText"];
    const after = str(block, "newText") ?? "";
    const created = before === null || before === undefined;
    return { path, kind: created ? "create" : "modify", diff: snippetHunk(created ? "" : String(before), after) };
  });
}

function mergeChanges(current: FileChange[], next: FileChange[]): FileChange[] {
  const byPath = new Map(current.map((change) => [change.path, change]));
  for (const change of next) {
    const known = byPath.get(change.path);
    byPath.set(
      change.path,
      known && known.diff !== change.diff && known.diff && change.diff
        ? { ...change, kind: known.kind, diff: `${known.diff}\n${change.diff}` }
        : change,
    );
  }
  return [...byPath.values()];
}

export function snippetHunk(before: string, after: string): string {
  const lines = (text: string, sign: string) =>
    text === "" ? [] : text.replace(/\n$/, "").split("\n").map((line) => `${sign}${line}`);
  const removed = lines(before, "-");
  const added = lines(after, "+");
  const start = (count: number) => (count > 0 ? 1 : 0);
  return [`@@ -${start(removed.length)},${removed.length} +${start(added.length)},${added.length} @@`, ...removed, ...added].join("\n");
}

// ---- plan, usage, content -----------------------------------------------------------

function planItems(entries: unknown): ChecklistItem[] | undefined {
  if (!Array.isArray(entries)) return undefined;
  const items: ChecklistItem[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const text = str(entry, "content") ?? str(entry, "text");
    if (!text) continue;
    const status = str(entry, "status");
    items.push({
      text,
      status: status === "completed" ? "completed" : status === "in_progress" || status === "inProgress" ? "in_progress" : "pending",
    });
  }
  return items;
}

/**
 * A prompt's usage. Gemini counts cached input outside `inputTokens` and
 * thinking outside `outputTokens`; klein-kit counts them inside, as the
 * other agents do.
 */
export function promptUsage(value: unknown): Usage | undefined {
  if (!isRecord(value)) return undefined;
  const input = num(value, "inputTokens");
  const output = num(value, "outputTokens");
  const cached = num(value, "cachedReadTokens");
  const thought = num(value, "thoughtTokens");
  const usage: Usage = {};
  if (input !== undefined || cached !== undefined) usage.inputTokens = (input ?? 0) + (cached ?? 0);
  if (output !== undefined || thought !== undefined) usage.outputTokens = (output ?? 0) + (thought ?? 0);
  if (cached !== undefined) usage.cachedInputTokens = cached;
  if (thought !== undefined) usage.reasoningTokens = thought;
  return Object.keys(usage).length > 0 ? usage : undefined;
}

const SUMMED: ReadonlyArray<keyof Usage> = ["inputTokens", "outputTokens", "cachedInputTokens", "reasoningTokens"];

export function addUsage(left: Usage, right: Usage): Usage {
  const sum: Usage = { ...left };
  for (const key of SUMMED) {
    const value = right[key];
    if (value !== undefined) sum[key] = (sum[key] ?? 0) + value;
  }
  return sum;
}

/** A content block's text; undefined when the block is not text. */
function contentText(content: unknown): string | undefined {
  if (!isRecord(content)) return undefined;
  if (content["type"] === "text" && typeof content["text"] === "string") return content["text"];
  if (content["type"] === "resource_link") return str(content, "uri");
  return undefined;
}

// ---- config options: model, thinking level, mode ------------------------------------

export interface ConfigOption {
  id: string;
  category?: string;
  currentValue?: string;
  options: Array<{ value: string; name: string; description?: string }>;
}

/** Select options, flattened: agy may group a select's options. */
export function configOptions(value: unknown): ConfigOption[] {
  if (!Array.isArray(value)) return [];
  const options: ConfigOption[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const id = str(entry, "id");
    if (!id) continue;
    const choices: ConfigOption["options"] = [];
    const visit = (list: unknown): void => {
      if (!Array.isArray(list)) return;
      for (const choice of list) {
        if (!isRecord(choice)) continue;
        if (Array.isArray(choice["options"])) {
          visit(choice["options"]);
          continue;
        }
        const optionValue = str(choice, "value");
        if (!optionValue) continue;
        const description = str(choice, "description");
        choices.push({ value: optionValue, name: str(choice, "name") ?? optionValue, ...(description ? { description } : {}) });
      }
    };
    visit(entry["options"]);
    const category = str(entry, "category");
    const currentValue = str(entry, "currentValue");
    options.push({ id, options: choices, ...(category ? { category } : {}), ...(currentValue ? { currentValue } : {}) });
  }
  return options;
}

export function findOption(options: ConfigOption[], category: "model" | "thought_level" | "mode"): ConfigOption | undefined {
  return options.find((option) => option.category === category) ?? options.find((option) => option.id === category);
}

export function settingsFromConfig(value: unknown): SessionSettings | undefined {
  const options = configOptions(value);
  if (options.length === 0) return undefined;
  const settings: SessionSettings = {};
  const model = findOption(options, "model")?.currentValue;
  const effort = findOption(options, "thought_level")?.currentValue;
  const mode = findOption(options, "mode")?.currentValue;
  if (model) settings.model = model;
  if (effort) settings.effort = effort;
  if (mode) settings.mode = mode;
  return settings;
}

/**
 * The account's models. The model select names families (`gemini-4-neon`);
 * `models.availableModels` lists each family once per thinking level it
 * offers (`gemini-4-neon-high`), which is how each family's levels are known
 * without switching to it.
 */
export function modelList(state: { configOptions?: unknown; models?: unknown }): ModelInfo[] {
  const options = configOptions(state.configOptions);
  const select = findOption(options, "model");
  const levels = findOption(options, "thought_level");
  const levelValues = levels?.options.map((option) => option.value) ?? [];
  const available = availableModels(state.models);
  if (!select || select.options.length === 0) {
    return available.map((model) => ({ id: model.id, displayName: model.name }));
  }
  return select.options.map((option) => {
    const efforts = levelValues.filter((level) => available.some((model) => model.id === `${option.value}-${level}`));
    const isCurrent = option.value === select.currentValue;
    return {
      id: option.value,
      displayName: option.name,
      ...(option.description ? { description: option.description } : {}),
      provider: modelVendor(option.value),
      ...(isCurrent ? { isDefault: true } : {}),
      ...(efforts.length > 0 ? { reasoningEfforts: efforts } : {}),
      ...(isCurrent && levels?.currentValue && efforts.includes(levels.currentValue)
        ? { defaultReasoningEffort: levels.currentValue }
        : {}),
    };
  });
}

export function availableModels(value: unknown): Array<{ id: string; name: string }> {
  const list = isRecord(value) ? value["availableModels"] : undefined;
  if (!Array.isArray(list)) return [];
  const models: Array<{ id: string; name: string }> = [];
  for (const entry of list) {
    if (!isRecord(entry)) continue;
    const id = str(entry, "modelId") ?? str(entry, "id");
    if (id) models.push({ id, name: str(entry, "name") ?? id });
  }
  return models;
}

function modelVendor(id: string): string {
  if (/^claude/.test(id)) return "anthropic";
  if (/^gpt|^o\d/.test(id)) return "openai";
  return "google";
}

const EFFORT_ORDER = ["low", "medium", "high", "xhigh"];
const EFFORT_RANK: Record<ReasoningEffort, number> = {
  none: 0,
  minimal: 0,
  low: 0,
  medium: 1,
  high: 2,
  xhigh: 3,
  max: 3,
  ultra: 3,
};

/** The thinking level nearest to a klein-kit effort among the ones on offer. */
export function nearestEffort(effort: ReasoningEffort | string, offered: readonly string[]): string | undefined {
  if (offered.includes(effort)) return effort;
  if (offered.length === 0) return undefined;
  const wanted = EFFORT_RANK[effort as ReasoningEffort] ?? EFFORT_ORDER.indexOf(effort);
  let best: string | undefined;
  let distance = Number.POSITIVE_INFINITY;
  for (const level of offered) {
    const rank = EFFORT_ORDER.indexOf(level);
    if (rank < 0) continue;
    const gap = Math.abs(rank - wanted);
    // Ties round up: asking for "max" where only high is offered gets high.
    if (gap < distance || (gap === distance && rank > EFFORT_ORDER.indexOf(best ?? ""))) {
      best = level;
      distance = gap;
    }
  }
  return best ?? offered[0];
}

/**
 * Klein's presets as agy session modes. Read-only is plan mode (and Klein
 * denies what it still asks to do); full-auto is agy's own Auto review, with
 * whatever it still asks approved by klein-kit.
 */
export function agyMode(mode: PermissionMode, offered: readonly string[]): string {
  const pick = (...ids: string[]): string => ids.find((id) => offered.length === 0 || offered.includes(id)) ?? "default";
  switch (mode) {
    case "read-only":
      return pick("plan", "default");
    case "ask":
      return pick("default");
    case "accept-edits":
      return pick("accept-edits", "default");
    case "full-auto":
      return pick("auto", "accept-edits", "default");
  }
}

// ---- permissions ------------------------------------------------------------------

export interface PermissionOption {
  optionId: string;
  name: string;
  kind: string;
}

export function permissionOptions(value: unknown): PermissionOption[] {
  if (!Array.isArray(value)) return [];
  const options: PermissionOption[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const optionId = str(entry, "optionId") ?? str(entry, "id");
    if (!optionId) continue;
    options.push({ optionId, name: str(entry, "name") ?? optionId, kind: str(entry, "kind") ?? "" });
  }
  return options;
}

/** A question agy asks the user: a permission request with an `interaction_` tool id. */
export function isQuestion(toolCall: AcpRecord | undefined): boolean {
  return /^interaction_/.test(str(toolCall ?? {}, "toolCallId") ?? "");
}

const QUESTION_ID = "answer";

/** Klein's view of a `session/request_permission`. */
export function permissionRequest(id: string, params: AcpRecord, cwd: string, servers: readonly string[] = []): PermissionRequest {
  const toolCall = rec(params, "toolCall") ?? {};
  const options = permissionOptions(params["options"]);
  if (isQuestion(toolCall)) {
    const question = str(toolCall, "title")?.trim() || "Antigravity has a question";
    return {
      id,
      kind: "question",
      title: "Antigravity has a question",
      questions: [{ id: QUESTION_ID, question, options: options.map((option) => ({ label: option.name })) }],
      requiresUserInteraction: true,
      raw: params,
    };
  }
  const name = acpToolName(toolCall);
  const toolKind = acpToolKind(toolCall, name);
  const input = toolInput(toolCall);
  const kind: PermissionKind =
    toolKind === "shell"
      ? "shell"
      : toolKind === "file_edit"
        ? "file_edit"
        : toolKind === "file_read" || toolKind === "search"
          ? "file_read"
          : toolKind === "web"
            ? "network"
            : toolKind === "mcp"
              ? "mcp"
              : "other";
  const request: PermissionRequest = { id, kind, title: permissionTitle(kind, name, toolCall, servers), raw: params };
  if (kind === "shell") {
    const command = commandLine(input);
    if (command) request.command = command;
    request.cwd = str(input, "Cwd") ?? str(input, "WorkingDirectory") ?? str(input, "cwd") ?? cwd;
  }
  if (kind === "file_edit") {
    const changes = diffChanges(toolCall["content"]);
    const fallback = locationChanges(toolCall);
    if (changes.length > 0 || fallback.length > 0) request.changes = changes.length > 0 ? changes : fallback;
  }
  const detail = permissionDetail(kind, toolCall, input);
  if (detail) request.detail = detail;
  return request;
}

function permissionTitle(kind: PermissionKind, name: string, toolCall: AcpRecord, servers: readonly string[]): string {
  switch (kind) {
    case "shell":
      return "Run a command";
    case "file_edit":
      return name === "delete_file" ? "Delete a file" : name === "write_to_file" || name === "write_file" ? "Write a file" : "Edit a file";
    case "file_read":
      return "Read files";
    case "network":
      return name === "search_web" ? "Search the web" : "Open a web page";
    case "mcp": {
      const call = mcpCall(toolCall, servers);
      return call?.tool ? `Use ${call.tool}${call.server ? ` (${call.server})` : ""}` : "Use an MCP tool";
    }
    default: {
      const title = str(toolCall, "title")?.replace(/\?$/, "").trim();
      return title && !/^Run(?:ning)? [^\s]+$/.test(title) ? title : `Use ${name.replaceAll("_", " ")}`;
    }
  }
}

function permissionDetail(kind: PermissionKind, toolCall: AcpRecord, input: AcpRecord): string | undefined {
  if (kind === "shell") return undefined;
  // agy's one-line summary of what the call is for, when it gives one.
  const summary = str(input, "toolSummary");
  const subject =
    str(input, "Url") ??
    str(input, "url") ??
    str(input, "Query") ??
    str(input, "query") ??
    editPath(input) ??
    str(input, "AbsolutePath") ??
    locationPath(toolCall);
  if (subject) return subject;
  const keys = Object.keys(input).filter((key) => key !== "toolSummary");
  if (keys.length === 0 && summary) return summary;
  if (keys.length === 0) return undefined;
  const text = JSON.stringify(input);
  return text.length > 400 ? `${text.slice(0, 400)}…` : text;
}

/** The reply to a permission request: the option Klein's answer picks, or cancelled. */
export function permissionOutcome(params: AcpRecord, response: PermissionResponse): AcpRecord {
  const options = permissionOptions(params["options"]);
  const cancelled = { outcome: { outcome: "cancelled" } };
  const selected = (option: PermissionOption | undefined): AcpRecord =>
    option ? { outcome: { outcome: "selected", optionId: option.optionId } } : cancelled;
  if (isQuestion(rec(params, "toolCall"))) {
    if (response.behavior === "deny") return cancelled;
    const answer = response.answers?.[QUESTION_ID]?.[0];
    const option = answer === undefined ? undefined : options.find((each) => each.name === answer || each.optionId === answer);
    return selected(option);
  }
  const ofKind = (kind: string) => options.find((option) => option.kind === kind);
  if (response.behavior === "allow") {
    return selected(response.scope === "session" ? (ofKind("allow_always") ?? ofKind("allow_once")) : (ofKind("allow_once") ?? ofKind("allow_always")));
  }
  return selected(ofKind("reject_once") ?? ofKind("reject_always"));
}

/** The answer klein-kit gives on its own (auto-approved tools): allow once, never always. */
export function allowOnce(params: AcpRecord): AcpRecord {
  return permissionOutcome(params, { behavior: "allow", scope: "once" });
}

// ---- field readers -----------------------------------------------------------------

export function isRecord(value: unknown): value is AcpRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function rec(record: AcpRecord, key: string): AcpRecord | undefined {
  const value = record[key];
  return isRecord(value) ? value : undefined;
}

export function str(record: AcpRecord, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

export function num(record: AcpRecord, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
