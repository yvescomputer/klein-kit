import type {
  AgentEvent,
  AgentSession,
  FileChange,
  PermissionRequest,
  PermissionResponse,
  PlanStep,
  RateLimit,
  TodoItem,
  ToolInvocation,
  Usage,
} from "@klein-kit/core";

export type SessionStatus = "idle" | "streaming" | "closed" | "error";

export interface ToolRun extends ToolInvocation {
  status: "running" | "success" | "error" | "canceled";
  /** Streamed output so far. */
  output: string;
}

export interface Message {
  id: string;
  role: "user" | "assistant";
  text: string;
  /** True while the assistant is still streaming this message. */
  streaming: boolean;
  /** Reasoning text streamed alongside this message, when the provider sends it. */
  reasoning?: string;
  tools: ToolRun[];
}

/** Everything a chat-style UI needs, derived from the event stream. */
export interface SessionSnapshot {
  status: SessionStatus;
  messages: Message[];
  plan: PlanStep[];
  todos: TodoItem[];
  /** Approval requests awaiting a decision. */
  permissions: PermissionRequest[];
  usage: Usage;
  limits: RateLimit[];
  filesChanged: FileChange[];
  /** Cumulative diff of the current turn, when the provider reports one. */
  diff: string | undefined;
  queued: { turnId: string; text: string }[];
  error: string | undefined;
}

const EMPTY: SessionSnapshot = {
  status: "idle",
  messages: [],
  plan: [],
  todos: [],
  permissions: [],
  usage: {},
  limits: [],
  filesChanged: [],
  diff: undefined,
  queued: [],
  error: undefined,
};

/**
 * Folds a session's event stream into an immutable snapshot for React.
 *
 * Snapshots are replaced (never mutated) so `useSyncExternalStore` sees a new
 * reference per change; unchanged sub-arrays keep their identity so children
 * memoize cleanly.
 */
export class SessionStore {
  #snapshot: SessionSnapshot = EMPTY;
  #listeners = new Set<() => void>();
  #session: AgentSession | undefined;
  #unsubscribe: (() => void) | undefined;

  getSnapshot = (): SessionSnapshot => this.#snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  /** Attach to a live session and start folding its events. */
  attach(session: AgentSession): void {
    this.detach();
    this.#session = session;
    let stopped = false;
    void (async () => {
      try {
        for await (const event of session) {
          if (stopped) break;
          this.#apply(event);
        }
      } catch (error) {
        this.#patch({ status: "error", error: describe(error) });
      }
    })();
    this.#unsubscribe = () => {
      stopped = true;
    };
  }

  detach(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    this.#session = undefined;
  }

  reset(): void {
    this.#snapshot = EMPTY;
    this.#emit();
  }

  setError(message: string): void {
    this.#patch({ status: "error", error: message });
  }

  /** Record locally-sent input so it renders before the backend echoes it. */
  addUserMessage(turnId: string, text: string, queued: boolean): void {
    const messages = [
      ...this.#snapshot.messages,
      { id: turnId, role: "user" as const, text, streaming: false, tools: [] },
    ];
    this.#patch({
      messages,
      ...(queued
        ? { queued: [...this.#snapshot.queued, { turnId, text }] }
        : { status: "streaming" as const }),
    });
  }

  #apply(event: AgentEvent): void {
    const snapshot = this.#snapshot;
    switch (event.type) {
      case "turn.started":
        this.#patch({
          status: "streaming",
          diff: undefined,
          queued: snapshot.queued.filter((q) => q.turnId !== event.turnId),
        });
        break;
      case "turn.completed":
        this.#patch({
          status: "idle",
          messages: endStreaming(snapshot.messages),
          usage: event.result.usage ?? snapshot.usage,
        });
        break;
      case "turn.failed":
        this.#patch({
          status: snapshot.queued.some((q) => q.turnId === event.turnId) ? snapshot.status : "idle",
          messages: endStreaming(snapshot.messages),
          queued: snapshot.queued.filter((q) => q.turnId !== event.turnId),
          error: event.error.message,
        });
        break;
      case "message.delta":
        this.#patch({ messages: appendText(snapshot.messages, event.turnId, event.text) });
        break;
      case "message.completed":
        this.#patch({ messages: setText(snapshot.messages, event.turnId, event.text) });
        break;
      case "reasoning.delta":
        this.#patch({ messages: appendReasoning(snapshot.messages, event.turnId, event.text) });
        break;
      case "plan.updated":
        this.#patch({ plan: event.plan });
        break;
      case "todo.updated":
        this.#patch({ todos: event.todos });
        break;
      case "tool.started":
        this.#patch({
          messages: withTools(snapshot.messages, event.turnId, (tools) => [
            ...tools,
            { ...event.tool, status: "running" as const, output: "" },
          ]),
        });
        break;
      case "tool.output":
        this.#patch({
          messages: mapTool(snapshot.messages, event.toolId, (tool) => ({
            ...tool,
            output: tool.output + event.chunk,
          })),
        });
        break;
      case "tool.completed":
        this.#patch({
          messages: mapTool(snapshot.messages, event.toolId, (tool) => ({
            ...tool,
            status: event.outcome,
          })),
        });
        break;
      case "permission.requested":
        this.#patch({ permissions: [...snapshot.permissions, event.request] });
        break;
      case "permission.resolved":
        this.#patch({
          permissions: snapshot.permissions.filter((p) => p.id !== event.requestId),
        });
        break;
      case "usage.updated":
        this.#patch({ usage: event.usage });
        break;
      case "limits.updated":
        this.#patch({ limits: event.limits });
        break;
      case "turn.diff":
        this.#patch({ diff: event.diff });
        break;
      case "file.changed":
        this.#patch({ filesChanged: mergeFiles(snapshot.filesChanged, event.changes) });
        break;
      case "session.error":
        this.#patch({ status: "error", error: event.error.message });
        break;
      case "session.ended":
        this.#patch({ status: "closed", messages: endStreaming(snapshot.messages) });
        break;
      default:
        break;
    }
  }

  #patch(partial: Partial<SessionSnapshot>): void {
    this.#snapshot = { ...this.#snapshot, ...partial };
    this.#emit();
  }

  #emit(): void {
    for (const listener of [...this.#listeners]) listener();
  }

  get session(): AgentSession | undefined {
    return this.#session;
  }
}

/** Locate (or create) the assistant message for a turn, then transform it. */
function withMessage(
  messages: Message[],
  turnId: string | undefined,
  transform: (message: Message) => Message,
): Message[] {
  const id = `assistant:${turnId ?? "unknown"}`;
  const index = messages.findIndex((m) => m.id === id);
  if (index < 0) {
    return [
      ...messages,
      transform({ id, role: "assistant", text: "", streaming: true, tools: [] }),
    ];
  }
  const next = [...messages];
  next[index] = transform(messages[index] as Message);
  return next;
}

function appendText(messages: Message[], turnId: string | undefined, text: string): Message[] {
  return withMessage(messages, turnId, (m) => ({ ...m, text: m.text + text, streaming: true }));
}

function setText(messages: Message[], turnId: string | undefined, text: string): Message[] {
  return withMessage(messages, turnId, (m) => ({ ...m, text, streaming: false }));
}

function appendReasoning(messages: Message[], turnId: string | undefined, text: string): Message[] {
  return withMessage(messages, turnId, (m) => ({
    ...m,
    reasoning: (m.reasoning ?? "") + text,
    streaming: true,
  }));
}

function withTools(
  messages: Message[],
  turnId: string | undefined,
  transform: (tools: ToolRun[]) => ToolRun[],
): Message[] {
  return withMessage(messages, turnId, (m) => ({ ...m, tools: transform(m.tools) }));
}

function mapTool(
  messages: Message[],
  toolId: string,
  transform: (tool: ToolRun) => ToolRun,
): Message[] {
  return messages.map((message) => {
    if (!message.tools.some((t) => t.id === toolId)) return message;
    return {
      ...message,
      tools: message.tools.map((tool) => (tool.id === toolId ? transform(tool) : tool)),
    };
  });
}

function endStreaming(messages: Message[]): Message[] {
  return messages.some((m) => m.streaming)
    ? messages.map((m) => (m.streaming ? { ...m, streaming: false } : m))
    : messages;
}

function mergeFiles(existing: FileChange[], incoming: FileChange[]): FileChange[] {
  const merged = [...existing];
  for (const change of incoming) {
    const index = merged.findIndex((f) => f.path === change.path);
    if (index < 0) merged.push(change);
    else merged[index] = change;
  }
  return merged;
}

export function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type { PermissionResponse };
