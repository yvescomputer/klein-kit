import { createAgent, createTaskState, renderTaskState, resultOnly } from "@klein-kit/core";
import type {
  AgentEvent,
  ProviderId,
  ReasoningEffort,
  SessionOptions,
  TaskState,
  TurnResult,
} from "@klein-kit/core";

export interface SubagentOptions {
  provider: ProviderId;
  /** The bounded task the subagent is given. */
  task: string;
  /**
   * Stamped as `subagentId` on every forwarded event, so a caller that emits
   * its own subagent.started/completed pair can attribute the activity between.
   */
  id?: string;
  /** Parent context injected into the subagent's prompt, if provided. */
  parentTaskState?: TaskState;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  session?: Partial<SessionOptions>;
  onEvent?: (event: AgentEvent) => void;
}

export interface SubagentResult {
  provider: ProviderId;
  nativeSessionId?: string;
  result: TurnResult;
  taskState: TaskState;
}

/**
 * Subagents on every provider: where a backend has no native subagent
 * support, this is the emulation — a scoped child session that receives the
 * parent's task document, does one bounded task, and reports back. Providers
 * with native subagents still work through their own protocol inside the
 * session; this helper is for fanning out across backends.
 */
export async function runSubagent(options: SubagentOptions): Promise<SubagentResult> {
  const session = await createAgent({
    provider: options.provider,
    ...options.session,
    ...(options.model !== undefined ? { model: options.model } : {}),
    ...(options.reasoningEffort !== undefined
      ? { reasoningEffort: options.reasoningEffort }
      : {}),
  });

  const scopedId = options.id;
  const forwarding = options.onEvent
    ? (async () => {
        for await (const event of session) {
          options.onEvent?.(scopedId !== undefined ? { ...event, subagentId: scopedId } : event);
        }
      })()
    : Promise.resolve();

  try {
    const context = options.parentTaskState
      ? `Context from the parent task:\n\n${renderTaskState(options.parentTaskState)}\n\n`
      : "";
    const result: TurnResult = await resultOnly(session.prompt(
      `${context}Your task: ${options.task}\n\nWhen done, summarize what you did and anything the parent task must know.`,
    ));
    const src = session.taskState;
    const hasState = src.checklist.length > 0 || src.filesTouched.length > 0;
    const taskState: TaskState = hasState
      ? {
          goal: src.goal === "" ? options.task : src.goal,
          status: src.status,
          checklist: src.checklist.map((item) => ({ ...item })),
          decisions: [...src.decisions],
          openQuestions: [...src.openQuestions],
          filesTouched: src.filesTouched.map((change) => ({ ...change })),
          history: src.history.map((entry) => ({ ...entry })),
        }
      : createTaskState(options.task);
    return {
      provider: options.provider,
      result,
      taskState,
      ...(session.nativeSessionId !== undefined
        ? { nativeSessionId: session.nativeSessionId }
        : {}),
    };
  } finally {
    await session.close().catch(() => {});
    await forwarding.catch(() => {});
  }
}
