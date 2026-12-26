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
  #stepIds = new Set<string>();
  #session: Partial<SessionOptions> | undefined;

  constructor(name: string, goal: string) {
    this.#name = name;
    this.#goal = goal;
  }

  session(options: Partial<SessionOptions>): this {
    this.#session = options;
    return this;
  }

  step(
    id: string,
    role: StepRole,
    input: StepInput & { target?: string; command?: string; timeoutMs?: number },
  ): this {
    if (this.#stepIds.has(id)) {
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
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.retries !== undefined ? { retries: input.retries } : {}),
    };
    this.#stepIds.add(id);
    this.#steps.push(step);
    return this;
  }

  plan(id: string, input: StepInput = {}): this {
    return this.step(id, "plan", {
      prompt:
        "Produce a concrete plan (steps, expected files, open questions). " +
        "Read-only: modify nothing; put the full plan in your reply.\n\n{{dependencies}}\n\n{{taskState}}",
      ...input,
    });
  }

  implement(id: string, input: StepInput = {}): this {
    return this.step(id, "implement", {
      prompt:
        "Implement the task below following the plan and repo conventions; keep the diff scoped.\n\n{{dependencies}}\n\n{{taskState}}\n\n{{feedback}}",
      ...input,
    });
  }

  review(id: string, target: string, input: StepInput = {}): this {
    const dependsOn = input.dependsOn ?? [];
    return this.step(id, "review", {
      target,
      prompt:
        "Review the changed files against requirements (read-only: modify nothing). " +
        "Output a standalone line `VERDICT: APPROVE` or `VERDICT: REVISE`, followed by actionable notes.\n\n{{dependencies}}\n\n{{taskState}}",
      ...input,
      // The target is always a dependency — a reviewer must never run
      // concurrently with the work it reviews.
      dependsOn: dependsOn.includes(target) ? dependsOn : [target, ...dependsOn],
    });
  }

  verify(
    id: string,
    command: string,
    input: Omit<StepInput, "prompt" | "agent"> & { repairAgent?: AgentSpec; timeoutMs?: number } = {},
  ): this {
    return this.step(id, "verify", {
      command,
      agent: input.repairAgent ?? "auto",
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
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
  const n = steps.length;
  const indexById = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    const id = steps[i]!.id;
    if (indexById.has(id)) throw new Error(`duplicate step id "${id}"`);
    indexById.set(id, i);
  }

  // O(V + E) structural checks + Kahn's topological cycle detection.
  const inDegree = new Int32Array(n);
  const dependents: number[][] = Array.from({ length: n }, () => []);
  for (let i = 0; i < n; i++) {
    const step = steps[i]!;
    const deps = step.dependsOn;
    let uniqueDeps = 0;
    const seenDeps = deps.length > 1 ? new Set<number>() : undefined;
    for (let j = 0; j < deps.length; j++) {
      const dep = deps[j]!;
      const depIdx = indexById.get(dep);
      if (depIdx === undefined) {
        throw new Error(`step "${step.id}" depends on unknown step "${dep}"`);
      }
      if (seenDeps !== undefined) {
        if (seenDeps.has(depIdx)) continue;
        seenDeps.add(depIdx);
      }
      dependents[depIdx]!.push(i);
      uniqueDeps++;
    }
    inDegree[i] = uniqueDeps;
    if (step.role === "review" && (!step.target || !indexById.has(step.target))) {
      throw new Error(`review step "${step.id}" needs a valid target`);
    }
    if (step.role === "verify" && !step.command) {
      throw new Error(`verify step "${step.id}" needs a command`);
    }
    if (step.role !== "verify" && !step.prompt) {
      throw new Error(`step "${step.id}" needs a prompt`);
    }
  }

  const queue = new Int32Array(n);
  let head = 0;
  let tail = 0;
  for (let i = 0; i < n; i++) {
    if (inDegree[i] === 0) queue[tail++] = i;
  }
  while (head < tail) {
    const idx = queue[head++]!;
    const next = dependents[idx]!;
    for (let j = 0; j < next.length; j++) {
      const depIdx = next[j]!;
      if (--inDegree[depIdx]! === 0) queue[tail++] = depIdx;
    }
  }
  if (tail !== n) {
    const stuck: string[] = [];
    for (let i = 0; i < n; i++) {
      if (inDegree[i]! > 0) stuck.push(steps[i]!.id);
    }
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
