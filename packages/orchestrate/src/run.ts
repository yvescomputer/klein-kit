import { exec } from "node:child_process";
import { createAgent, createTaskState } from "@klein-kit/core";
import type { AgentSession, ProviderId, SessionOptions, TaskState, TurnResult } from "@klein-kit/core";
import { validateDefinition } from "./builder.js";
import { parseVerdict, renderPrompt } from "./prompts.js";
import { selectAgent } from "./select.js";
import type {
  ReviewVerdict,
  RunOptions,
  StepDefinition,
  StepResult,
  WorkflowDefinition,
  WorkflowEvent,
  WorkflowResult,
} from "./types.js";

const VERIFY_REPAIR_PROMPT =
  "The verification command `{{command}}` is failing. Fix the underlying " +
  "problem — do not weaken or skip the checks. Failing output:\n\n{{feedback}}\n\n{{taskState}}";

const RECONCILE_PROMPT =
  "Two workstreams edited the same files concurrently: {{paths}}. Inspect the " +
  "working tree, reconcile the overlapping changes so both intents are " +
  "preserved, and make sure the project still typechecks.\n\n{{taskState}}";

export async function runWorkflow(
  definition: WorkflowDefinition,
  options: RunOptions = {},
): Promise<WorkflowResult> {
  validateDefinition(definition.steps);
  const emit = options.onEvent ?? (() => {});
  const taskState = createTaskState(definition.goal);
  const results: Record<string, StepResult> = {};
  const run = new Runner(definition, taskState, results, emit, options);

  emit({ type: "workflow.started", name: definition.name });
  try {
    await run.execute();
  } catch (error) {
    if (!run.aborted) throw error;
  }

  const failed = Object.values(results).some((r) => r.status === "failed");
  taskState.status = failed ? "failed" : "completed";
  if (failed) {
    emit({ type: "workflow.failed", error: "one or more steps failed", results });
  } else {
    emit({ type: "workflow.completed", results });
  }
  return { status: failed ? "failed" : "completed", taskState, results };
}

class Runner {
  aborted = false;

  readonly #def: WorkflowDefinition;
  readonly #taskState: TaskState;
  readonly #results: Record<string, StepResult>;
  readonly #emit: (event: WorkflowEvent) => void;
  readonly #options: RunOptions;

  #stepProvider = new Map<string, ProviderId>();
  #stepFiles = new Map<string, Set<string>>();
  #activeSessions = new Set<AgentSession>();
  #lastStepId: string | undefined;

  constructor(
    def: WorkflowDefinition,
    taskState: TaskState,
    results: Record<string, StepResult>,
    emit: (event: WorkflowEvent) => void,
    options: RunOptions,
  ) {
    this.#def = def;
    this.#taskState = taskState;
    this.#results = results;
    this.#emit = emit;
    this.#options = options;
    options.signal?.addEventListener("abort", () => void this.#abort(), { once: true });
  }

  async execute(): Promise<void> {
    const done = () => Object.keys(this.#results).length >= this.#def.steps.length;
    const running = new Map<string, Promise<void>>();

    while (!done() && !this.aborted) {
      for (const step of this.#def.steps) {
        if (this.#results[step.id] || running.has(step.id)) continue;
        const blocked = step.dependsOn.some((d) => !this.#results[d]);
        const depFailed = step.dependsOn.some(
          (d) => this.#results[d] && this.#results[d].status !== "completed",
        );
        if (depFailed) {
          this.#results[step.id] = {
            stepId: step.id,
            status: "skipped",
            output: "",
            turns: [],
            attempts: 0,
          };
          this.#emit({ type: "step.skipped", stepId: step.id, reason: "dependency failed" });
          continue;
        }
        if (blocked) continue;
        const promise = this.#runStep(step).finally(() => running.delete(step.id));
        running.set(step.id, promise);
      }
      if (running.size === 0) {
        if (!done()) throw new Error("workflow stalled — no runnable steps");
        break;
      }
      await Promise.race(running.values());
    }
    await Promise.all(running.values());
    if (!this.aborted) await this.#reconcileConflicts();
  }

  async #runStep(step: StepDefinition): Promise<void> {
    try {
      const result =
        step.role === "verify"
          ? await this.#runVerify(step)
          : step.role === "review"
            ? await this.#runReview(step)
            : await this.#runAgentStep(step);
      this.#results[step.id] = result;
      if (result.status === "completed") {
        this.#emit({ type: "step.completed", stepId: step.id, result });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#results[step.id] = {
        stepId: step.id,
        status: "failed",
        output: "",
        turns: [],
        attempts: 1,
        error: message,
      };
      this.#emit({ type: "step.failed", stepId: step.id, error: message, willRetry: false });
    }
  }

  /** Plain agent step with failure retries. */
  async #runAgentStep(step: StepDefinition, feedback?: string): Promise<StepResult> {
    const maxAttempts = (step.retries ?? 1) + 1;
    let lastError = "";
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (this.aborted) break;
      try {
        return await this.#runAttempt(step, attempt, feedback);
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        this.#emit({
          type: "step.failed",
          stepId: step.id,
          error: lastError,
          willRetry: attempt < maxAttempts,
        });
      }
    }
    return {
      stepId: step.id,
      status: "failed",
      output: "",
      turns: [],
      attempts: maxAttempts,
      error: lastError || "aborted",
    };
  }

  /** One session, one turn. The heart of a step. */
  async #runAttempt(step: StepDefinition, attempt: number, feedback?: string): Promise<StepResult> {
    const avoid =
      step.role === "review" && step.target ? this.#stepProvider.get(step.target) : undefined;
    const provider = await selectAgent(step, {
      ...(this.#options.autoProviders ? { allowed: this.#options.autoProviders } : {}),
      ...(avoid ? { avoid } : {}),
    });
    this.#stepProvider.set(step.id, provider);
    this.#emit({ type: "step.started", stepId: step.id, provider, attempt });
    this.#emit({
      type: "handoff",
      from: this.#lastStepId,
      to: step.id,
      taskState: this.#taskState,
    });
    this.#lastStepId = step.id;

    const spec = step.agent === "auto" ? undefined : step.agent;
    const sessionOptions: SessionOptions = {
      ...this.#def.session,
      ...spec?.session,
      ...(spec?.model !== undefined ? { model: spec.model } : {}),
      ...(spec?.reasoningEffort !== undefined
        ? { reasoningEffort: spec.reasoningEffort }
        : {}),
    };

    const session = await createAgent({ provider, ...sessionOptions });
    this.#activeSessions.add(session);
    const forwarding = (async () => {
      for await (const event of session) {
        this.#emit({ type: "agent", stepId: step.id, event });
      }
    })();

    const startedAt = Date.now();
    this.#taskState.history.push({ provider, role: `${step.role}:${step.id}`, startedAt });
    const record = this.#taskState.history[this.#taskState.history.length - 1]!;

    try {
      const prompt = renderPrompt(step.prompt ?? "{{taskState}}", {
        goal: this.#def.goal,
        taskState: this.#taskState,
        results: this.#results,
        ...(feedback !== undefined ? { feedback } : {}),
      });
      const turn: TurnResult = await session.prompt(prompt);

      this.#mergeSessionState(step.id, session, turn);
      record.endedAt = Date.now();
      record.summary = turn.text.slice(0, 500);
      if (session.nativeSessionId !== undefined) {
        record.nativeSessionId = session.nativeSessionId;
      }

      const result: StepResult = {
        stepId: step.id,
        status: "completed",
        provider,
        output: turn.text,
        turns: [turn],
        attempts: attempt,
      };
      if (session.nativeSessionId !== undefined) {
        result.nativeSessionId = session.nativeSessionId;
      }
      return result;
    } finally {
      this.#activeSessions.delete(session);
      await session.close().catch(() => {});
      await forwarding.catch(() => {});
    }
  }

  /** Review loop: review → REVISE reruns the target with notes → re-review. */
  async #runReview(step: StepDefinition): Promise<StepResult> {
    const target = this.#def.steps.find((s) => s.id === step.target);
    if (!target) throw new Error(`review step "${step.id}" has no target`);
    const cycles = (step.retries ?? 1) + 1;
    let last: StepResult | undefined;
    let verdict: ReviewVerdict = { verdict: "revise", notes: "no review ran" };

    for (let cycle = 1; cycle <= cycles; cycle++) {
      last = await this.#runAgentStep({ ...step, retries: 0 });
      if (last.status !== "completed") return last;
      verdict = parseVerdict(last.output);
      this.#emit({ type: "review.verdict", stepId: step.id, target: target.id, verdict });
      if (verdict.verdict === "approve") break;
      if (cycle < cycles) {
        const rerun = await this.#runAgentStep(
          { ...target, retries: 0 },
          `A reviewer requested changes:\n\n${verdict.notes}`,
        );
        this.#results[target.id] = rerun;
        if (rerun.status !== "completed") return rerun;
      }
    }
    const result: StepResult = { ...(last as StepResult), reviewVerdict: verdict };
    if (verdict.verdict === "revise") {
      // An exhausted review is a failure — the work was never approved.
      result.status = "failed";
      result.error = "review cycles exhausted with changes still requested";
    }
    return result;
  }

  /** Verify loop: run the command; on failure, a repair agent fixes and we rerun. */
  async #runVerify(step: StepDefinition): Promise<StepResult> {
    const attempts = (step.retries ?? 1) + 1;
    let output = "";
    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (this.aborted) break;
      const check = await this.#runCommand(step.command as string);
      output = check.output;
      this.#emit({ type: "verify.result", stepId: step.id, passed: check.passed, output });
      if (check.passed) {
        return { stepId: step.id, status: "completed", output, turns: [], attempts: attempt };
      }
      if (attempt < attempts) {
        const repair = await this.#runAgentStep(
          {
            ...step,
            role: "implement",
            prompt: VERIFY_REPAIR_PROMPT.replaceAll("{{command}}", step.command as string),
            retries: 0,
          },
          output,
        );
        if (repair.status !== "completed") return { ...repair, stepId: step.id };
      }
    }
    return {
      stepId: step.id,
      status: "failed",
      output,
      turns: [],
      attempts,
      error: "verification still failing after repair attempts",
    };
  }

  #runCommand(command: string): Promise<{ passed: boolean; output: string }> {
    return new Promise((resolve) => {
      exec(
        command,
        { cwd: this.#def.session?.cwd ?? process.cwd(), maxBuffer: 10 * 1024 * 1024 },
        (error, stdout, stderr) => {
          resolve({
            passed: !error,
            output: `${stdout}\n${stderr}`.trim().slice(-20_000),
          });
        },
      );
    });
  }

  /** Fold a finished session's task view into the shared document. */
  #mergeSessionState(stepId: string, session: AgentSession, turn: TurnResult): void {
    const local = session.taskState;
    if (local.plan.length > 0) this.#taskState.plan = local.plan;
    if (local.todos.length > 0) this.#taskState.todos = local.todos;
    const files = this.#stepFiles.get(stepId) ?? new Set<string>();
    for (const change of [...local.filesTouched, ...turn.filesChanged]) {
      files.add(change.path);
      if (!this.#taskState.filesTouched.some((f) => f.path === change.path)) {
        this.#taskState.filesTouched.push(change);
      }
    }
    this.#stepFiles.set(stepId, files);
  }

  /**
   * Conflict reconciliation: steps with no ancestry relation that touched the
   * same paths ran concurrently on the same tree — surface it, then run a
   * reconciliation agent over the overlap.
   */
  async #reconcileConflicts(): Promise<void> {
    const conflicts = new Map<string, string[]>();
    const steps = this.#def.steps;
    for (let i = 0; i < steps.length; i++) {
      for (let j = i + 1; j < steps.length; j++) {
        const a = steps[i]!;
        const b = steps[j]!;
        if (this.#isAncestor(a.id, b.id) || this.#isAncestor(b.id, a.id)) continue;
        const filesA = this.#stepFiles.get(a.id);
        const filesB = this.#stepFiles.get(b.id);
        if (!filesA || !filesB) continue;
        const overlap = [...filesA].filter((p) => filesB.has(p));
        if (overlap.length > 0) conflicts.set(`${a.id}+${b.id}`, overlap);
      }
    }
    if (conflicts.size === 0) return;

    for (const [pair, paths] of conflicts) {
      this.#emit({ type: "conflict.detected", steps: pair.split("+"), paths });
    }
    const paths = [...new Set([...conflicts.values()].flat())];
    const reconcile: StepDefinition = {
      id: "__reconcile__",
      role: "implement",
      agent: "auto",
      prompt: RECONCILE_PROMPT.replaceAll("{{paths}}", paths.join(", ")),
      dependsOn: [],
      retries: 0,
    };
    const result = await this.#runAgentStep(reconcile);
    this.#results[reconcile.id] = result;
  }

  #isAncestor(ancestor: string, descendant: string): boolean {
    const step = this.#def.steps.find((s) => s.id === descendant);
    if (!step) return false;
    if (step.dependsOn.includes(ancestor)) return true;
    return step.dependsOn.some((d) => this.#isAncestor(ancestor, d));
  }

  async #abort(): Promise<void> {
    this.aborted = true;
    for (const session of [...this.#activeSessions]) {
      await session.interrupt().catch(() => {});
      await session.close().catch(() => {});
    }
  }
}
