/**
 * Workflow hook, in its own entry point so `@klein-kit/react` never imports
 * `@klein-kit/orchestrate` unless you use it:
 *
 * ```ts
 * import { useWorkflow } from "@klein-kit/react/workflow";
 * ```
 */
import { useCallback, useRef, useState } from "react";
import { runWorkflow } from "@klein-kit/orchestrate";
import type {
  RunOptions,
  StepResult,
  WorkflowDefinition,
  WorkflowEvent,
} from "@klein-kit/orchestrate";
import type { AgentEvent, TaskState } from "@klein-kit/core";
import { describe } from "./store.js";

export type WorkflowStatus = "idle" | "running" | "completed" | "failed";

export interface StepView {
  id: string;
  status: "pending" | "running" | "completed" | "failed" | "skipped";
  provider?: string;
  attempt: number;
  /** Assistant text streamed for this step so far. */
  output: string;
  verdict?: "approve" | "revise";
}

export interface UseWorkflowResult {
  status: WorkflowStatus;
  steps: StepView[];
  taskState: TaskState | undefined;
  results: Record<string, StepResult>;
  error: string | undefined;
  /** Start the workflow. Ignored while one is already running. */
  run: (definition: WorkflowDefinition, options?: Omit<RunOptions, "onEvent" | "signal">) => void;
  /** Abort the run; in-flight turns are interrupted. */
  abort: () => void;
}

/** Run a cross-agent workflow and stream its per-step progress into React. */
export function useWorkflow(): UseWorkflowResult {
  const [status, setStatus] = useState<WorkflowStatus>("idle");
  const [steps, setSteps] = useState<StepView[]>([]);
  const [taskState, setTaskState] = useState<TaskState | undefined>(undefined);
  const [results, setResults] = useState<Record<string, StepResult>>({});
  const [error, setError] = useState<string | undefined>(undefined);
  const controller = useRef<AbortController | undefined>(undefined);

  const run = useCallback<UseWorkflowResult["run"]>((definition, options) => {
    if (controller.current) return;
    const abort = new AbortController();
    controller.current = abort;
    setStatus("running");
    setError(undefined);
    setResults({});
    setSteps(
      definition.steps.map((step) => ({ id: step.id, status: "pending", attempt: 0, output: "" })),
    );

    void runWorkflow(definition, {
      ...options,
      signal: abort.signal,
      onEvent: (event) => applyEvent(event, setSteps, setTaskState),
    })
      .then((result) => {
        setResults(result.results);
        setTaskState(result.taskState);
        setStatus(result.status === "completed" ? "completed" : "failed");
      })
      .catch((cause: unknown) => {
        setError(describe(cause));
        setStatus("failed");
      })
      .finally(() => {
        controller.current = undefined;
      });
  }, []);

  const abort = useCallback(() => controller.current?.abort(), []);

  return { status, steps, taskState, results, error, run, abort };
}

function applyEvent(
  event: WorkflowEvent,
  setSteps: React.Dispatch<React.SetStateAction<StepView[]>>,
  setTaskState: React.Dispatch<React.SetStateAction<TaskState | undefined>>,
): void {
  switch (event.type) {
    case "step.started":
      setSteps((steps) =>
        patch(steps, event.stepId, {
          status: "running",
          provider: event.provider,
          attempt: event.attempt,
          output: "",
        }),
      );
      break;
    case "step.completed":
      setSteps((steps) =>
        patch(steps, event.stepId, { status: "completed", output: event.result.output }),
      );
      break;
    case "step.failed":
      if (!event.willRetry) {
        setSteps((steps) => patch(steps, event.stepId, { status: "failed" }));
      }
      break;
    case "step.skipped":
      setSteps((steps) => patch(steps, event.stepId, { status: "skipped" }));
      break;
    case "review.verdict":
      setSteps((steps) => patch(steps, event.stepId, { verdict: event.verdict.verdict }));
      break;
    case "handoff":
      setTaskState({ ...event.taskState });
      break;
    case "agent":
      if (isTextDelta(event.event)) {
        const { text } = event.event;
        setSteps((steps) =>
          patch(steps, event.stepId, (step) => ({ output: step.output + text })),
        );
      }
      break;
    default:
      break;
  }
}

function isTextDelta(event: AgentEvent): event is AgentEvent & { type: "message.delta" } {
  return event.type === "message.delta";
}

function patch(
  steps: StepView[],
  id: string,
  update: Partial<StepView> | ((step: StepView) => Partial<StepView>),
): StepView[] {
  return steps.map((step) =>
    step.id === id
      ? { ...step, ...(typeof update === "function" ? update(step) : update) }
      : step,
  );
}
