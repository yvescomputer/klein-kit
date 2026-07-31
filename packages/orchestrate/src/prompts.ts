import { renderTaskState } from "@klein-kit/core";
import type { TaskState } from "@klein-kit/core";
import type { StepResult } from "./types.js";

/**
 * Fill a step's prompt template. Unknown placeholders are left intact so
 * typos surface visibly in the agent's prompt instead of vanishing.
 */
export function renderPrompt(
  template: string,
  context: {
    goal: string;
    taskState: TaskState;
    results: Record<string, StepResult>;
    feedback?: string;
  },
): string {
  return template
    .replaceAll("{{goal}}", context.goal)
    .replaceAll("{{taskState}}", renderTaskState(context.taskState))
    .replaceAll("{{feedback}}", context.feedback ?? "")
    .replaceAll(/\{\{output:([\w-]+)\}\}/g, (match, stepId: string) => {
      return context.results[stepId]?.output ?? match;
    })
    .trim();
}

/** Parse a reviewer's reply into a verdict. Absent a marker, treat as revise. */
export function parseVerdict(text: string): { verdict: "approve" } | { verdict: "revise"; notes: string } {
  const match = /VERDICT:\s*(APPROVE|REVISE)/i.exec(text);
  if (match?.[1]?.toUpperCase() === "APPROVE") return { verdict: "approve" };
  return { verdict: "revise", notes: text.trim() };
}
