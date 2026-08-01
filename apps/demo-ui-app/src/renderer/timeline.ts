import type {
  AgentEvent,
  PermissionRequest,
  PlanStepStatus,
  ToolKind,
} from "@klein-kit/core";

export type RunStatus = "running" | "success" | "error" | "canceled";

export type TimelineItem =
  | { kind: "user"; id: string; text: string }
  | { kind: "assistant"; id: string; text: string; streaming: boolean }
  | { kind: "reasoning"; id: string; text: string; streaming: boolean }
  | {
      kind: "tool";
      id: string;
      toolId: string;
      name: string;
      toolKind: ToolKind;
      title?: string;
      input: unknown;
      output: string;
      status: RunStatus;
    }
  | {
      kind: "subagent";
      id: string;
      subId: string;
      name?: string;
      task?: string;
      native: boolean;
      status: RunStatus;
      startedAt: number;
      endedAt?: number;
    }
  | { kind: "plan"; id: string; steps: { text: string; status: PlanStepStatus }[] }
  | { kind: "permission"; id: string; request: PermissionRequest; resolved?: "allow" | "deny" }
  | { kind: "notice"; id: string; level: "info" | "warning" | "error"; message: string };

let counter = 0;
export function nextId(): string {
  counter += 1;
  return `item-${counter}`;
}

function updateLast<K extends TimelineItem["kind"]>(
  items: TimelineItem[],
  kind: K,
  matches: (item: Extract<TimelineItem, { kind: K }>) => boolean,
  update: (item: Extract<TimelineItem, { kind: K }>) => TimelineItem,
): TimelineItem[] | undefined {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item !== undefined && item.kind === kind) {
      const narrowed = item as Extract<TimelineItem, { kind: K }>;
      if (matches(narrowed)) {
        const next = [...items];
        next[i] = update(narrowed);
        return next;
      }
    }
  }
  return undefined;
}

function closeStreams(items: TimelineItem[]): TimelineItem[] {
  return items.map((item) =>
    (item.kind === "assistant" || item.kind === "reasoning") && item.streaming
      ? { ...item, streaming: false }
      : item,
  );
}

/** Fold one normalized klein-kit event into the timeline. */
export function applyEvent(items: TimelineItem[], event: AgentEvent): TimelineItem[] {
  switch (event.type) {
    case "message.delta": {
      const appended = updateLast(
        items,
        "assistant",
        (item) => item.streaming,
        (item) => ({ ...item, text: item.text + event.text }),
      );
      return (
        appended ?? [...items, { kind: "assistant", id: nextId(), text: event.text, streaming: true }]
      );
    }
    case "message.completed": {
      const closed = updateLast(
        items,
        "assistant",
        (item) => item.streaming,
        (item) => ({ ...item, text: event.text || item.text, streaming: false }),
      );
      if (closed) return closed;
      return event.text
        ? [...items, { kind: "assistant", id: nextId(), text: event.text, streaming: false }]
        : items;
    }
    case "reasoning.delta": {
      const appended = updateLast(
        items,
        "reasoning",
        (item) => item.streaming,
        (item) => ({ ...item, text: item.text + event.text }),
      );
      return (
        appended ?? [...items, { kind: "reasoning", id: nextId(), text: event.text, streaming: true }]
      );
    }
    case "reasoning.completed": {
      const closed = updateLast(
        items,
        "reasoning",
        (item) => item.streaming,
        (item) => ({ ...item, text: event.text ?? item.text, streaming: false }),
      );
      if (closed) return closed;
      // Some providers emit only a completed reasoning block, with no deltas.
      return event.text
        ? [...items, { kind: "reasoning", id: nextId(), text: event.text, streaming: false }]
        : items;
    }
    case "tool.started":
      return [
        ...items,
        {
          kind: "tool",
          id: nextId(),
          toolId: event.tool.id,
          name: event.tool.name,
          toolKind: event.tool.kind,
          ...(event.tool.title !== undefined ? { title: event.tool.title } : {}),
          input: event.tool.input,
          output: "",
          status: "running",
        },
      ];
    case "tool.output":
      return (
        updateLast(
          items,
          "tool",
          (item) => item.toolId === event.toolId,
          (item) => ({ ...item, output: item.output + event.chunk }),
        ) ?? items
      );
    case "tool.completed":
      return (
        updateLast(
          items,
          "tool",
          (item) => item.toolId === event.toolId,
          (item) => ({ ...item, status: event.outcome }),
        ) ?? items
      );
    case "subagent.started":
      return [
        ...items,
        {
          kind: "subagent",
          id: nextId(),
          subId: event.subagent.id,
          ...(event.subagent.name !== undefined ? { name: event.subagent.name } : {}),
          ...(event.subagent.task !== undefined ? { task: event.subagent.task } : {}),
          native: event.subagent.native,
          status: "running",
          startedAt: event.timestamp,
        },
      ];
    case "subagent.completed":
      return (
        updateLast(
          items,
          "subagent",
          (item) => item.subId === event.subagent.id,
          (item) => ({ ...item, status: event.outcome, endedAt: event.timestamp }),
        ) ?? items
      );
    case "plan.updated":
    case "todo.updated": {
      const steps =
        event.type === "plan.updated"
          ? event.plan.map((step) => ({ text: step.step, status: step.status }))
          : event.todos.map((todo) => ({ text: todo.text, status: todo.status }));
      return (
        updateLast(items, "plan", () => true, (item) => ({ ...item, steps })) ??
        [...items, { kind: "plan", id: nextId(), steps }]
      );
    }
    case "permission.requested":
      return [...items, { kind: "permission", id: nextId(), request: event.request }];
    case "permission.resolved":
      return (
        updateLast(
          items,
          "permission",
          (item) => item.request.id === event.requestId,
          (item) => ({ ...item, resolved: event.behavior }),
        ) ?? items
      );
    case "turn.completed":
      return closeStreams(items);
    case "turn.failed":
      return [
        ...closeStreams(items),
        { kind: "notice", id: nextId(), level: "error", message: event.error.message },
      ];
    case "session.error":
      return [
        ...closeStreams(items),
        { kind: "notice", id: nextId(), level: "error", message: event.error.message },
      ];
    case "notice":
      return [...items, { kind: "notice", id: nextId(), level: event.level, message: event.message }];
    default:
      return items;
  }
}
