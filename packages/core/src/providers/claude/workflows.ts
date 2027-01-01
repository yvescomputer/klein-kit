import { join } from "node:path";
import type { UnstampedEvent } from "../../internal/base-session.js";
import { JsonLinesTail } from "../../internal/transcript.js";
import type { SubagentInfo, SubagentState, WorkflowPhase } from "../../types/events.js";

type Json = Record<string, unknown>;
type Outcome = "success" | "error" | "canceled";

/** How often the transcripts of a workflow's agents are read while it runs. */
const POLL_MS = 500;

/** One agent() call of the script. */
interface WorkflowAgent {
  info: SubagentInfo;
  /** Set until it settles. */
  state: SubagentState | undefined;
  tokens: number | undefined;
  toolCalls: number | undefined;
  agentId: string | undefined;
  tail: JsonLinesTail | undefined;
  /** Its latest words, held back: the last ones are its report and not a step. */
  reply: { text: string; line: Json } | undefined;
}

interface Workflow {
  dir: string | undefined;
  /** By the number Claude Code gives each agent() call. */
  agents: Map<number, WorkflowAgent>;
  /** Claude Code numbers phases from one. */
  phases: Map<number, WorkflowPhase & { order: number }>;
}

export interface ClaudeWorkflowTrackerOptions {
  emit: (event: UnstampedEvent) => void;
  /** Translate an agent's assistant line, or the line with a tool's result, scoped to that agent. */
  assistant: (line: Json, agent: string) => void;
  toolResult: (line: Json, agent: string) => void;
  pollMs?: number;
}

/**
 * Follows the agents inside a workflow script.
 *
 * Claude Code reports a whole workflow as one background task. Its
 * `task_progress` messages list the phases and agents (`workflow_progress`, a
 * full snapshot each time), with only tool counts in between
 * (`workflow_agent_tool_calls`). What an agent does isn't streamed at all: it
 * is written to `agent-<id>.jsonl` in the folder the launch names, in the same
 * shape as the stream, so it is read from there.
 */
export class ClaudeWorkflowTracker {
  readonly #options: ClaudeWorkflowTrackerOptions;
  readonly #running = new Map<string, Workflow>();
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor(options: ClaudeWorkflowTrackerOptions) {
    this.#options = options;
  }

  start(id: string): void {
    if (!this.#running.has(id)) this.#running.set(id, { dir: undefined, agents: new Map(), phases: new Map() });
  }

  /** The launch said where the agents' transcripts are. */
  transcripts(id: string, dir: string): void {
    const workflow = this.#running.get(id);
    if (workflow === undefined) return;
    workflow.dir = dir;
    if (this.#timer !== undefined) return;
    this.#timer = setInterval(() => this.#poll(), this.#options.pollMs ?? POLL_MS);
    this.#timer.unref?.();
  }

  /** A `task_progress`; returns what is known of the workflow now. */
  progress(container: SubagentInfo, message: Json): SubagentInfo {
    this.start(container.id);
    const workflow = this.#running.get(container.id)!;
    const info = this.#phases(container, workflow, message);
    const usage = record(message["usage"]);
    const totals = counts(number(usage["total_tokens"]), number(usage["tool_uses"]));
    this.#options.emit({ type: "subagent.updated", subagent: info, ...(totals !== undefined ? { usage: totals } : {}), raw: message });
    this.#agents(info, workflow, message);
    for (const entry of records(message["workflow_agent_tool_calls"])) {
      const agent = workflow.agents.get(number(entry["index"]) ?? -1);
      const toolCalls = number(entry["toolCalls"]);
      if (agent === undefined || agent.state === undefined || toolCalls === undefined || toolCalls === agent.toolCalls) continue;
      agent.toolCalls = toolCalls;
      this.#update(container.id, agent, entry);
    }
    return info;
  }

  /** The workflow reported back: whatever its last snapshot didn't settle ends with it. */
  finish(container: SubagentInfo, message: Json, outcome: Outcome): void {
    const workflow = this.#running.get(container.id);
    if (workflow === undefined) return;
    const info = this.#phases(container, workflow, message);
    if (info !== container) this.#options.emit({ type: "subagent.updated", subagent: info, raw: message });
    this.#agents(info, workflow, message);
    for (const agent of workflow.agents.values()) {
      if (agent.state === undefined) continue;
      this.#read(container.id, workflow, agent);
      this.#settle(container.id, agent, outcome === "success" ? "canceled" : outcome, undefined, message);
    }
    this.#running.delete(container.id);
    if (this.#running.size === 0) this.stop();
  }

  stop(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  #phases(container: SubagentInfo, workflow: Workflow, message: Json): SubagentInfo {
    let changed = false;
    for (const entry of records(message["workflow_progress"])) {
      const index = number(entry["index"]);
      const title = string(entry["title"]);
      if (entry["type"] !== "workflow_phase" || index === undefined || title === undefined) continue;
      const detail = string(entry["detail"]);
      const known = workflow.phases.get(index);
      if (known?.title === title && known.detail === detail) continue;
      workflow.phases.set(index, { order: known?.order ?? workflow.phases.size, title, ...(detail !== undefined ? { detail } : {}) });
      changed = true;
    }
    if (!changed) return container;
    const phases = [...workflow.phases.values()].map(({ order: _order, ...phase }) => phase);
    return { ...container, workflow: { type: "workflow", phases } };
  }

  #agents(container: SubagentInfo, workflow: Workflow, message: Json): void {
    for (const entry of records(message["workflow_progress"])) {
      const index = number(entry["index"]);
      if (entry["type"] !== "workflow_agent" || index === undefined) continue;
      this.#agent(container.id, workflow, index, entry);
    }
  }

  #agent(container: string, workflow: Workflow, index: number, entry: Json): void {
    const native = string(entry["state"]);
    const outcome: Outcome | undefined = native === "done" || native === "completed"
      ? "success"
      : native === "error" || native === "failed"
        ? "error"
        : native === "stopped" || native === "canceled" || native === "cancelled" || native === "skipped"
          ? "canceled"
          : undefined;
    const state: SubagentState = number(entry["startedAt"]) === undefined ? "queued" : "running";
    const agentId = string(entry["agentId"]);
    const model = string(entry["model"]);
    const phase = workflow.phases.get(number(entry["phaseIndex"]) ?? -1)?.order;
    const known = workflow.agents.get(index);
    const task = known?.info.task ?? string(entry["promptPreview"]);
    const info: SubagentInfo = {
      id: `${container}:${index}`,
      name: string(entry["label"]) ?? `Agent ${index}`,
      ...(task !== undefined ? { task } : {}),
      native: true,
      ...(model !== undefined ? { model } : {}),
      ...(phase !== undefined ? { phase } : {}),
    };
    const tokens = number(entry["tokens"]) ?? known?.tokens;
    const toolCalls = number(entry["toolCalls"]) ?? known?.toolCalls;

    let agent = known;
    if (agent === undefined) {
      agent = { info, state, tokens, toolCalls, agentId: undefined, tail: undefined, reply: undefined };
      workflow.agents.set(index, agent);
      this.#options.emit({ type: "subagent.started", subagent: info, state, subagentId: container, raw: entry });
      if (counts(tokens, toolCalls) !== undefined) this.#update(container, agent, entry);
    } else {
      // A snapshot repeats every agent: only what is new about one is worth an event.
      const open = outcome === undefined;
      const changed = tokens !== agent.tokens || toolCalls !== agent.toolCalls
        || model !== agent.info.model || phase !== agent.info.phase || info.name !== agent.info.name
        || (open && state !== agent.state);
      agent.info = info;
      agent.tokens = tokens;
      agent.toolCalls = toolCalls;
      if (open) agent.state = state;
      if (changed) this.#update(container, agent, entry);
    }
    // Another try at the same call is another transcript.
    if (agentId !== undefined && agentId !== agent.agentId) {
      agent.agentId = agentId;
      agent.tail = undefined;
      agent.reply = undefined;
    }
    if (outcome !== undefined && agent.state !== undefined) {
      this.#read(container, workflow, agent);
      this.#settle(container, agent, outcome, string(entry["error"]) ?? string(entry["resultPreview"]), entry);
    }
  }

  #update(container: string, agent: WorkflowAgent, raw: Json): void {
    const usage = counts(agent.tokens, agent.toolCalls);
    this.#options.emit({
      type: "subagent.updated",
      subagent: agent.info,
      ...(agent.state !== undefined ? { state: agent.state } : {}),
      ...(usage !== undefined ? { usage } : {}),
      subagentId: container,
      raw,
    });
  }

  #settle(container: string, agent: WorkflowAgent, outcome: Outcome, result: string | undefined, raw: Json): void {
    agent.state = undefined;
    // The snapshot has only the start of a result; the transcript has all of it.
    const summary = outcome === "success" ? agent.reply?.text ?? result : result ?? agent.reply?.text;
    agent.reply = undefined;
    this.#options.emit({
      type: "subagent.completed",
      subagent: agent.info,
      outcome,
      ...(summary !== undefined ? { summary } : {}),
      subagentId: container,
      raw,
    });
  }

  #poll(): void {
    for (const [container, workflow] of this.#running) {
      for (const agent of workflow.agents.values()) {
        if (agent.state === "running") this.#read(container, workflow, agent);
      }
    }
  }

  #read(container: string, workflow: Workflow, agent: WorkflowAgent): void {
    // The id goes into a path.
    if (workflow.dir === undefined || agent.agentId === undefined || !/^[\w-]+$/.test(agent.agentId)) return;
    agent.tail ??= new JsonLinesTail(join(workflow.dir, `agent-${agent.agentId}.jsonl`));
    for (const line of agent.tail.read()) {
      const content = record(line["message"])["content"];
      if (line["type"] === "assistant") {
        this.#sayReply(agent);
        const blocks = records(content);
        const text = blocks.map((block) => (block["type"] === "text" ? string(block["text"]) ?? "" : "")).join("");
        if (text !== "" && blocks.every((block) => block["type"] === "text")) agent.reply = { text, line };
        else if (blocks.length > 0) this.#options.assistant(line, agent.info.id);
      } else if (line["type"] === "user" && typeof content === "string") {
        const task = promptText(content);
        if (task === agent.info.task || agent.info.task === undefined || !task.startsWith(agent.info.task.replace(/(?:…|\.\.\.)$/, ""))) continue;
        agent.info = { ...agent.info, task };
        this.#update(container, agent, line);
      } else if (line["type"] === "user" && records(content).some((block) => block["type"] === "tool_result")) {
        this.#sayReply(agent);
        const { toolUseResult, ...rest } = line;
        this.#options.toolResult(toolUseResult === undefined ? rest : { ...rest, tool_use_result: toolUseResult }, agent.info.id);
      }
    }
  }

  /** More came after its latest words, so they were a step. */
  #sayReply(agent: WorkflowAgent): void {
    const reply = agent.reply;
    if (reply === undefined) return;
    agent.reply = undefined;
    this.#options.assistant(reply.line, agent.info.id);
  }
}

/** An agent's task without the frame Claude Code sets around a prompt its script computed. */
function promptText(content: string): string {
  const frame = /^\[Workflow harness[^\n]*?The computed task text follows:\n/.exec(content);
  return frame === null ? content : content.slice(frame[0].length).replace(/^ {2}/gm, "");
}

function counts(tokens: number | undefined, toolCalls: number | undefined): { tokens?: number; toolCalls?: number } | undefined {
  if (tokens === undefined && toolCalls === undefined) return undefined;
  return { ...(tokens !== undefined ? { tokens } : {}), ...(toolCalls !== undefined ? { toolCalls } : {}) };
}

const record = (value: unknown): Json => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {});
const records = (value: unknown): Json[] => (Array.isArray(value) ? value.filter((entry): entry is Json => entry !== null && typeof entry === "object") : []);
const string = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);
const number = (value: unknown): number | undefined => (typeof value === "number" ? value : undefined);
