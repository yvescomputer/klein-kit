import type { SessionOptions } from "@klein-kit/core";
import type {
  AgentSpec,
  PromptTemplate,
  StepDefinition,
  StepRole,
  WorkflowDefinition,
} from "./types.js";

export interface StepInput {
  agent?: AgentSpec;
  prompt?: PromptTemplate;
  dependsOn?: string[];
  retries?: number;
}

/**
 * Fluent, serializable workflow authoring:
 *
 * ```ts
 * const wf = workflow("dark mode", "Add a dark-mode toggle to settings")
 *   .plan("plan", { agent: { provider: "claude" } })
 *   .implement("impl", { agent: { provider: "codex" }, dependsOn: ["plan"] })
 *   .verify("tests", "pnpm test", { dependsOn: ["impl"] })
 *   .review("review", "impl", { agent: "auto" })
 *   .build();
 * ```
 *
 * `build()` returns a plain JSON-safe {@link WorkflowDefinition}; feed it to
 * `runWorkflow`, persist it, or hand it to another runner.
 */
export class WorkflowBuilder {
  #name: string;
  #goal: string;
  #steps: StepDefinition[] = [];
  #session: Partial<SessionOptions> | undefined;

  constructor(name: string, goal: string) {
    this.#name = name;
    this.#goal = goal;
  }

  session(options: Partial<SessionOptions>): this {
    this.#session = options;
    return this;
  }

  step(id: string, role: StepRole, input: StepInput & { target?: string; command?: string }): this {
    if (this.#steps.some((s) => s.id === id)) {
      throw new Error(`duplicate step id "${id}"`);
    }
    const step: StepDefinition = {
      id,
      role,
      agent: input.agent ?? "auto",
      dependsOn: input.dependsOn ?? [],
      ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
      ...(input.target !== undefined ? { target: input.target } : {}),
      ...(input.command !== undefined ? { command: input.command } : {}),
      ...(input.retries !== undefined ? { retries: input.retries } : {}),
    };
    this.#steps.push(step);
    return this;
  }

  plan(id: string, input: StepInput = {}): this {
    return this.step(id, "plan", {
      prompt:
        "Produce a concrete implementation plan for the task below. " +
        "List the steps, the files you expect to touch, and open questions.\n\n{{taskState}}",
      ...input,
    });
  }

  implement(id: string, input: StepInput = {}): this {
    return this.step(id, "implement", {
      prompt:
        "Implement the task described below. Follow the existing plan and " +
        "conventions; keep the diff scoped.\n\n{{taskState}}\n\n{{feedback}}",
      ...input,
    });
  }

  review(id: string, target: string, input: StepInput = {}): this {
    const dependsOn = input.dependsOn ?? [];
    return this.step(id, "review", {
      target,
      prompt:
        "Review the work described below against the task requirements. " +
        "Examine the changed files in the working tree. Reply with VERDICT: APPROVE " +
        "or VERDICT: REVISE followed by concrete, actionable notes.\n\n{{taskState}}",
      ...input,
      // The target is always a dependency — a reviewer must never run
      // concurrently with the work it reviews.
      dependsOn: dependsOn.includes(target) ? dependsOn : [target, ...dependsOn],
    });
  }

  verify(id: string, command: string, input: Omit<StepInput, "prompt" | "agent"> & { repairAgent?: AgentSpec } = {}): this {
    return this.step(id, "verify", {
      command,
      agent: input.repairAgent ?? "auto",
      ...(input.dependsOn !== undefined ? { dependsOn: input.dependsOn } : {}),
      ...(input.retries !== undefined ? { retries: input.retries } : {}),
    });
  }

  build(): WorkflowDefinition {
    validateDefinition(this.#steps);
    return {
      version: 1,
      name: this.#name,
      goal: this.#goal,
      steps: this.#steps,
      ...(this.#session !== undefined ? { session: this.#session } : {}),
    };
  }
}

export function workflow(name: string, goal: string): WorkflowBuilder {
  return new WorkflowBuilder(name, goal);
}

/** Structural checks shared by build() and loadWorkflow(). */
export function validateDefinition(steps: StepDefinition[]): void {
  const ids = new Set<string>();
  for (const step of steps) {
    if (ids.has(step.id)) throw new Error(`duplicate step id "${step.id}"`);
    ids.add(step.id);
  }
  for (const step of steps) {
    for (const dep of step.dependsOn) {
      if (!ids.has(dep)) throw new Error(`step "${step.id}" depends on unknown step "${dep}"`);
    }
    if (step.role === "review" && (!step.target || !ids.has(step.target))) {
      throw new Error(`review step "${step.id}" needs a valid target`);
    }
    if (step.role === "verify" && !step.command) {
      throw new Error(`verify step "${step.id}" needs a command`);
    }
    if (step.role !== "verify" && !step.prompt) {
      throw new Error(`step "${step.id}" needs a prompt`);
    }
  }
  // Cycle check: repeatedly peel steps whose deps are all peeled.
  const peeled = new Set<string>();
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const step of steps) {
      if (peeled.has(step.id)) continue;
      if (step.dependsOn.every((d) => peeled.has(d))) {
        peeled.add(step.id);
        progressed = true;
      }
    }
  }
  if (peeled.size !== steps.length) {
    const stuck = steps.filter((s) => !peeled.has(s.id)).map((s) => s.id);
    throw new Error(`dependency cycle involving: ${stuck.join(", ")}`);
  }
}

/** Parse a serialized definition, validating shape and graph. */
export function loadWorkflow(json: unknown): WorkflowDefinition {
  if (typeof json === "string") json = JSON.parse(json);
  const def = json as WorkflowDefinition;
  if (def?.version !== 1 || !Array.isArray(def.steps) || typeof def.goal !== "string") {
    throw new Error("not a v1 workflow definition");
  }
  validateDefinition(def.steps);
  return def;
}
