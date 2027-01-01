import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createAgent, createTaskState, getAdapter, resultOnly } from "@klein-kit/core";
import type {
  AgentSession,
  PermissionResponse,
  ProviderId,
  SessionOptions,
  TaskState,
  TurnResult,
} from "@klein-kit/core";
import { validateDefinition } from "./builder.js";
import { parseVerdict, renderPrompt } from "./prompts.js";
import { installedProviders, selectAgent } from "./select.js";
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
  "`{{command}}` failed. Fix the root cause without weakening checks.\n\n{{feedback}}\n\n{{taskState}}";

/** A verify command running longer than this is stopped and counts as failing. */
const VERIFY_TIMEOUT_MS = 30 * 60_000;
/** How long workflow abort waits on graceful session.interrupt() before closing the agent. */
const ABORT_INTERRUPT_TIMEOUT_MS = 2_000;

/** The tail of a verify command's output that is kept; failures print last. */
const VERIFY_OUTPUT_CHARS = 8_000;
/** How much of each dependency's final text `{{dependencies}}` carries. */
const DEPENDENCY_CHARS = 8_000;
/** Strip ANSI escape sequences from verify logs to avoid burning tokens on color codes. */
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

/** The answer to anything a plan or review step asks to do beyond reading. */
const READ_ONLY_DENIAL: PermissionResponse = {
  behavior: "deny",
  message: "This step is read-only: change nothing and put your full answer in your reply.",
};

/** Thrown inside a step once the run is aborted: not a failure, never retried. */
class RunAborted extends Error {
  constructor() {
    super("canceled");
  }
}

const RECONCILE_PROMPT =
  "Concurrent steps edited {{paths}}. Reconcile both intents and ensure the project typechecks.\n\n{{taskState}}";

export async function runWorkflow(
  definition: WorkflowDefinition,
  options: RunOptions = {},
): Promise<WorkflowResult> {
  validateDefinition(definition.steps);
  const emit = options.onEvent ?? (() => {});
  const results: Record<string, StepResult> = {};
  for (const step of definition.steps) {
    const done = options.completed?.[step.id];
    if (done?.status === "completed") results[step.id] = { ...done, stepId: step.id };
  }
  const taskState = seededTaskState(definition, results, options.taskState);
  const run = new Runner(definition, taskState, results, emit, options);

  emit({ type: "workflow.started", name: definition.name });
  try {
    await run.execute();
  } catch (error) {
    if (!run.aborted) throw error;
  } finally {
    // An aborted run isn't over until the sessions it had open are closed:
    // callers that quit straight after would otherwise orphan their agents.
    await run.aborting;
  }

  if (run.aborted) {
    // Steps the stop cut short or never reached didn't run; they didn't fail.
    for (const step of definition.steps) results[step.id] ??= canceled(step.id);
    emit({ type: "workflow.canceled", results });
    return { status: "canceled", taskState, results };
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

/**
 * A run's task document: new, or carried on from an earlier run's (a resumed
 * one), with every step that run completed in its history, as it would be
 * had the steps just run.
 */
function seededTaskState(
  definition: WorkflowDefinition,
  completed: Record<string, StepResult>,
  seed: TaskState | undefined,
): TaskState {
  const taskState = createTaskState(definition.goal);
  if (seed !== undefined) {
    taskState.checklist = seed.checklist ? seed.checklist.map((item) => ({ ...item })) : [];
    taskState.decisions = seed.decisions ? [...seed.decisions] : [];
    taskState.openQuestions = seed.openQuestions ? [...seed.openQuestions] : [];
    taskState.filesTouched = seed.filesTouched ? seed.filesTouched.map((change) => ({ ...change })) : [];
    taskState.history = seed.history ? seed.history.map((entry) => ({ ...entry })) : [];
  }
  const existingRoles = new Set<string>();
  for (let i = 0; i < taskState.history.length; i++) existingRoles.add(taskState.history[i]!.role);
  for (const step of definition.steps) {
    const done = completed[step.id];
    const role = `${step.role}:${step.id}`;
    if (done?.provider === undefined || existingRoles.has(role)) continue;
    existingRoles.add(role);
    taskState.history.push({
      provider: done.provider,
      role,
      summary: done.output.length > 500 ? `${done.output.slice(0, 499)}…` : done.output,
      startedAt: 0,
    });
  }
  return taskState;
}

class Runner {
  aborted = false;
  #aborting: Promise<void> | undefined;

  readonly #def: WorkflowDefinition;
  readonly #taskState: TaskState;
  readonly #results: Record<string, StepResult>;
  readonly #emit: (event: WorkflowEvent) => void;
  readonly #options: RunOptions;
  readonly #hasEventListener: boolean;

  readonly #stepById = new Map<string, StepDefinition>();
  readonly #stepIndex = new Map<string, number>();
  readonly #dependents = new Map<string, StepDefinition[]>();
  /** Precomputed transitive ancestors per step for O(1) ancestry queries on arbitrary DAGs. */
  readonly #ancestors = new Map<string, Set<string>>();
  readonly #touchedPaths = new Set<string>();

  #stepProvider = new Map<string, ProviderId>();
  #stepFiles = new Map<string, Set<string>>();
  #activeSessions = new Set<AgentSession>();
  #activeCommands = new Set<ChildProcess>();
  /** Every top-level reply of a step's latest turn, for reading its verdict. */
  #replies = new Map<string, string>();
  #autoPool: Promise<ProviderId[]> | undefined;
  #lastStepId: string | undefined;
  #wakeExecute: (() => void) | undefined;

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
    this.#hasEventListener = options.onEvent !== undefined;

    for (let i = 0; i < def.steps.length; i++) {
      const step = def.steps[i]!;
      this.#stepById.set(step.id, step);
      this.#stepIndex.set(step.id, i);
      this.#dependents.set(step.id, []);
    }
    for (let i = 0; i < def.steps.length; i++) {
      const step = def.steps[i]!;
      const seen = step.dependsOn.length > 1 ? new Set<string>() : undefined;
      for (const dep of step.dependsOn) {
        if (seen !== undefined) {
          if (seen.has(dep)) continue;
          seen.add(dep);
        }
        this.#dependents.get(dep)?.push(step);
      }
    }
    this.#buildAncestors();
    for (let i = 0; i < taskState.filesTouched.length; i++) {
      this.#touchedPaths.add(taskState.filesTouched[i]!.path);
    }

    // A resumed run's finished steps: a review still avoids its target's agent.
    for (const [stepId, result] of Object.entries(results)) {
      if (result.provider !== undefined) this.#stepProvider.set(stepId, result.provider);
    }
    // A signal that fired before the run started never fires again.
    if (options.signal?.aborted) {
      this.#aborting = this.#abort();
    } else {
      options.signal?.addEventListener("abort", () => {
        this.#aborting = this.#abort();
      }, { once: true });
    }
  }

  /** Precompute transitive closure of dependencies once in topological order. */
  #buildAncestors(): void {
    const steps = this.#def.steps;
    const inDegree = new Map<string, number>();
    const queue: StepDefinition[] = [];
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i]!;
      const uniqueCount = step.dependsOn.length > 1 ? new Set(step.dependsOn).size : step.dependsOn.length;
      inDegree.set(step.id, uniqueCount);
      this.#ancestors.set(step.id, new Set<string>());
      if (uniqueCount === 0) queue.push(step);
    }
    for (let head = 0; head < queue.length; head++) {
      const step = queue[head]!;
      const stepAnc = this.#ancestors.get(step.id)!;
      const children = this.#dependents.get(step.id)!;
      for (let j = 0; j < children.length; j++) {
        const child = children[j]!;
        const childAnc = this.#ancestors.get(child.id)!;
        childAnc.add(step.id);
        for (const anc of stepAnc) childAnc.add(anc);
        const rem = (inDegree.get(child.id) ?? 1) - 1;
        inDegree.set(child.id, rem);
        if (rem === 0) queue.push(child);
      }
    }
  }

  /** Settles once an abort has interrupted and closed every open session (at once when not aborted). */
  get aborting(): Promise<void> {
    return this.#aborting ?? Promise.resolve();
  }

  async execute(): Promise<void> {
    const steps = this.#def.steps;
    const total = steps.length;
    const remainingDeps = new Map<string, number>();
    const running = new Set<Promise<void>>();
    let settled = 0;
    const notify = (): void => {
      if (this.#wakeExecute !== undefined) {
        const fn = this.#wakeExecute;
        this.#wakeExecute = undefined;
        fn();
      }
    };

    const skipCascade = (step: StepDefinition): void => {
      const queue: StepDefinition[] = [step];
      for (let head = 0; head < queue.length; head++) {
        const current = queue[head]!;
        if (this.#results[current.id] !== undefined) continue;
        this.#results[current.id] = {
          stepId: current.id,
          status: "skipped",
          output: "",
          turns: [],
          attempts: 0,
        };
        settled++;
        this.#emit({ type: "step.skipped", stepId: current.id, reason: "dependency failed" });
        const children = this.#dependents.get(current.id)!;
        for (let j = 0; j < children.length; j++) queue.push(children[j]!);
      }
    };

    const schedule = (step: StepDefinition): void => {
      if (this.aborted || this.#results[step.id] !== undefined) return;
      const promise = this.#runStep(step).finally(() => {
        running.delete(promise);
        settled++;
        if (!this.aborted) {
          const outcome = this.#results[step.id];
          const children = this.#dependents.get(step.id)!;
          if (outcome !== undefined && outcome.status !== "completed") {
            for (let j = 0; j < children.length; j++) skipCascade(children[j]!);
          } else {
            for (let j = 0; j < children.length; j++) {
              const child = children[j]!;
              if (this.#results[child.id] !== undefined) continue;
              const rem = (remainingDeps.get(child.id) ?? 1) - 1;
              remainingDeps.set(child.id, rem);
              if (rem === 0) schedule(child);
            }
          }
        }
        notify();
      });
      running.add(promise);
    };

    // Seed remaining dependency counts from already-completed steps (resumed runs).
    const initialReady: StepDefinition[] = [];
    for (let i = 0; i < total; i++) {
      const step = steps[i]!;
      if (this.#results[step.id] !== undefined) {
        settled++;
        continue;
      }
      let uncompleted = 0;
      let depFailed = false;
      const seenDeps = step.dependsOn.length > 1 ? new Set<string>() : undefined;
      for (let j = 0; j < step.dependsOn.length; j++) {
        const depId = step.dependsOn[j]!;
        if (seenDeps !== undefined) {
          if (seenDeps.has(depId)) continue;
          seenDeps.add(depId);
        }
        const depResult = this.#results[depId];
        if (depResult === undefined) uncompleted++;
        else if (depResult.status !== "completed") depFailed = true;
      }
      if (depFailed) {
        skipCascade(step);
      } else {
        remainingDeps.set(step.id, uncompleted);
        if (uncompleted === 0) initialReady.push(step);
      }
    }

    if (!this.aborted) {
      for (let i = 0; i < initialReady.length; i++) schedule(initialReady[i]!);
    }

    while (settled < total && !this.aborted) {
      if (running.size === 0) {
        throw new Error("workflow stalled — no runnable steps");
      }
      await new Promise<void>((resolve) => {
        this.#wakeExecute = resolve;
      });
    }
    if (running.size > 0) await Promise.all(running);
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
      // Failures were reported where they happened, with their reason.
      this.#results[step.id] = result;
      if (result.status === "completed") {
        this.#emit({ type: "step.completed", stepId: step.id, result });
      }
    } catch (error) {
      if (this.aborted) {
        this.#results[step.id] = canceled(step.id);
        return;
      }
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

  /**
   * Plain agent step with failure retries. `firstAttempt` keeps the count
   * going when a loop runs the step again (review passes, verify repairs).
   */
  async #runAgentStep(step: StepDefinition, feedback?: string, firstAttempt = 1): Promise<StepResult> {
    const maxAttempts = (step.retries ?? 1) + 1;
    let lastError = "";
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (this.aborted) break;
      try {
        return await this.#runAttempt(step, firstAttempt + attempt - 1, feedback);
      } catch (error) {
        // A stopped run isn't a failed step: nothing to report or retry.
        if (this.aborted || error instanceof RunAborted) break;
        lastError = error instanceof Error ? error.message : String(error);
        this.#emit({
          type: "step.failed",
          stepId: step.id,
          error: lastError,
          willRetry: attempt < maxAttempts,
        });
      }
    }
    if (this.aborted) return canceled(step.id);
    return {
      stepId: step.id,
      status: "failed",
      output: "",
      turns: [],
      attempts: firstAttempt + maxAttempts - 1,
      error: lastError,
    };
  }

  /** One session, one turn. The heart of a step. */
  async #runAttempt(step: StepDefinition, attempt: number, feedback?: string): Promise<StepResult> {
    const avoid =
      step.role === "review" && step.target ? this.#stepProvider.get(step.target) : undefined;
    const allowed =
      this.#options.autoProviders ?? (step.agent === "auto"
        ? await (this.#options.executor?.providers(step) ?? this.#installed()) : undefined);
    const provider = await selectAgent(step, {
      ...(allowed ? { allowed } : {}),
      ...(avoid ? { avoid } : {}),
    });
    if (this.aborted) throw new RunAborted();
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
    // Planning and reviewing only read: a reviewer that could edit would be
    // approving its own changes. Nobody is asked; anything more is denied,
    // with a reason that steers the agent (Claude's plan mode would otherwise
    // leave its plan in a refused ExitPlanMode instead of its reply).
    if ((step.role === "plan" || step.role === "review") && spec?.session?.permissionMode === undefined) {
      sessionOptions.permissionMode = "read-only";
      sessionOptions.onPermissionRequest = () => READ_ONLY_DENIAL;
    }
    // Agents without MCP support refuse (or ignore) servers handed to them.
    if (sessionOptions.mcpServers !== undefined && (await getAdapter(provider)).capabilities.mcp === "none") {
      delete sessionOptions.mcpServers;
    }

    const placed = await this.#options.executor?.start(step, provider, sessionOptions);
    const session = placed?.session ?? await createAgent({ provider, ...sessionOptions });
    let success = false;
    // Stopped while the agent was starting: #abort never saw this session.
    if (this.aborted) {
      await session.close().catch(() => {});
      await placed?.finish(false);
      throw new RunAborted();
    }
    this.#activeSessions.add(session);
    const collectReplies = step.role === "review";
    const replies: string[] | undefined = collectReplies ? [] : undefined;
    const offReplies = collectReplies
      ? session.on("message.completed", (event) => {
          if (event.subagentId !== undefined) return;
          // Some agents repeat their last message as the turn's result.
          if (replies![replies!.length - 1] !== event.text) replies!.push(event.text);
        })
      : undefined;
    const forwarding = this.#hasEventListener
      ? (async () => {
          for await (const event of session) {
            this.#emit({ type: "agent", stepId: step.id, event });
          }
        })()
      : undefined;

    const startedAt = Date.now();
    this.#taskState.history.push({ provider, role: `${step.role}:${step.id}`, startedAt });
    const record = this.#taskState.history[this.#taskState.history.length - 1]!;

    try {
      const prompt = renderPrompt(step.prompt ?? "{{taskState}}", {
        goal: this.#def.goal,
        taskState: this.#taskState,
        results: this.#results,
        dependencies: this.#dependencies(step),
        ...(feedback !== undefined ? { feedback } : {}),
        ...(step.command !== undefined ? { command: step.command } : {}),
      });
      this.#emit({ type: "step.prompt", stepId: step.id, prompt, ...(feedback !== undefined ? { feedback } : {}) });
      const turn: TurnResult = await resultOnly(session.prompt(prompt));

      this.#mergeSessionState(step.id, session, turn);
      record.endedAt = Date.now();
      record.summary = turn.text.length > 500 ? `${turn.text.slice(0, 499)}…` : turn.text;
      if (session.nativeSessionId !== undefined) {
        record.nativeSessionId = session.nativeSessionId;
      }
      if (this.aborted) throw new RunAborted();
      // A turn cut short is not the step's answer: hand it on and the next
      // step builds on half the work.
      if (turn.stopReason === "interrupted") throw new Error(`${provider} was interrupted`);
      if (turn.stopReason === "limit") {
        throw new Error(`${provider} stopped early: it hit a turn, budget or context limit`);
      }
      if (turn.stopReason === "error") throw new Error(`${provider} ended its turn with an error`);
      if (replies !== undefined) {
        this.#replies.set(step.id, replies.join("\n\n") || turn.text);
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
      success = true;
      return result;
    } finally {
      offReplies?.();
      this.#activeSessions.delete(session);
      await session.close().catch(() => {});
      if (forwarding !== undefined) await forwarding.catch(() => {});
      await placed?.finish(success && !this.aborted);
    }
  }

  /** Review loop: review → REVISE reruns the target with notes → re-review. */
  async #runReview(step: StepDefinition): Promise<StepResult> {
    const target = step.target !== undefined ? this.#stepById.get(step.target) : undefined;
    if (!target) throw new Error(`review step "${step.id}" has no target`);
    const cycles = (step.retries ?? 1) + 1;
    let last: StepResult | undefined;
    let verdict: ReviewVerdict = { verdict: "revise", notes: "no review ran" };

    for (let cycle = 1; cycle <= cycles; cycle++) {
      // A failed or stopped pass was already reported by #runAgentStep.
      last = await this.#runAgentStep({ ...step, retries: 0 }, undefined, cycle);
      if (last.status !== "completed") return last;
      verdict = parseVerdict(this.#replies.get(step.id) ?? last.output);
      const willRetry = verdict.verdict === "revise" && cycle < cycles && !this.aborted;
      this.#emit({ type: "review.verdict", stepId: step.id, target: target.id, verdict, willRetry });
      if (!willRetry) break;

      const rerun = await this.#runAgentStep(
        { ...target, retries: 0 },
        `A reviewer requested changes:\n\n${verdict.verdict === "revise" ? verdict.notes : ""}`,
        (this.#results[target.id]?.attempts ?? 1) + 1,
      );
      if (rerun.status === "skipped") return canceled(step.id);
      this.#results[target.id] = rerun;
      if (rerun.status !== "completed") {
        return this.#failed(step, rerun, `${target.id} failed after the review asked for changes: ${rerun.error ?? ""}`);
      }
      this.#emit({ type: "step.completed", stepId: target.id, result: rerun });

      // Tests between the target and this review checked the old code.
      for (const check of this.#def.steps) {
        if (check.role !== "verify") continue;
        if (!this.#isAncestor(target.id, check.id) || !this.#isAncestor(check.id, step.id)) continue;
        const result = await this.#runVerify(check);
        if (result.status === "skipped") return canceled(step.id);
        this.#results[check.id] = result;
        if (result.status !== "completed") {
          return this.#failed(step, result, `${check.id} failed after the review's changes`);
        }
        this.#emit({ type: "step.completed", stepId: check.id, result });
      }
    }
    if (this.aborted) return canceled(step.id);
    const result: StepResult = { ...(last as StepResult), reviewVerdict: verdict };
    if (verdict.verdict === "revise") {
      // An exhausted review is a failure — the work was never approved.
      result.status = "failed";
      result.error = "review cycles exhausted with changes still requested";
      this.#emit({ type: "step.failed", stepId: step.id, error: result.error, willRetry: false });
    }
    return result;
  }

  /** Verify loop: run the command; on failure, a repair agent fixes and we rerun. */
  async #runVerify(step: StepDefinition): Promise<StepResult> {
    const attempts = (step.retries ?? 1) + 1;
    let output = "";
    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (this.aborted) break;
      this.#emit({ type: "verify.started", stepId: step.id, attempt });
      const command = step.command as string;
      const timeout = step.timeoutMs ?? VERIFY_TIMEOUT_MS;
      const check = await (this.#options.executor?.verify(step, command, timeout) ?? this.#runCommand(command, timeout));
      // Killed by the stop: neither a pass nor a failure.
      if (this.aborted) break;
      output = check.output;
      const willRetry = !check.passed && attempt < attempts;
      this.#emit({ type: "verify.result", stepId: step.id, passed: check.passed, output, willRetry });
      if (check.passed) {
        return { stepId: step.id, status: "completed", output, turns: [], attempts: attempt };
      }
      if (willRetry) {
        const repair = await this.#runAgentStep(
          { ...step, role: "implement", prompt: VERIFY_REPAIR_PROMPT, retries: 0 },
          output,
          attempt,
        );
        if (repair.status === "skipped") break;
        // The repair agent's failure was reported under this step's id.
        if (repair.status !== "completed") return { ...repair, stepId: step.id };
      }
    }
    if (this.aborted) return canceled(step.id);
    const error = attempts > 1 ? "verification still failing after repair attempts" : "verification failed";
    this.#emit({ type: "step.failed", stepId: step.id, error, willRetry: false });
    return { stepId: step.id, status: "failed", output, turns: [], attempts, error };
  }

  /**
   * Run a verify command in its own process group with nothing on stdin, so
   * prompts and watch modes can't hang it (no TTY; CI isn't forced on, so
   * snapshot tests still write new snapshots); output from both streams is
   * kept in arrival order, tail only, never failing on size.
   */
  #runCommand(command: string, timeoutMs: number): Promise<{ passed: boolean; output: string }> {
    return new Promise((resolve) => {
      const child = spawn(command, {
        cwd: this.#def.session?.cwd ?? process.cwd(),
        shell: true,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, FORCE_COLOR: "0" },
      });
      this.#activeCommands.add(child);
      const chunks: string[] = [];
      let totalChars = 0;
      const collect = (data: string) => {
        if (data.length === 0) return;
        if (data.length >= VERIFY_OUTPUT_CHARS) {
          chunks.length = 0;
          chunks.push(data.slice(-VERIFY_OUTPUT_CHARS));
          totalChars = VERIFY_OUTPUT_CHARS;
          return;
        }
        chunks.push(data);
        totalChars += data.length;
        if (totalChars > VERIFY_OUTPUT_CHARS * 2) {
          const tail = chunks.join("").slice(-VERIFY_OUTPUT_CHARS);
          chunks.length = 0;
          chunks.push(tail);
          totalChars = tail.length;
        }
      };
      // Decoded per stream, so a character split across chunks stays whole.
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", collect);
      child.stderr?.on("data", collect);
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        stopCommand(child);
      }, timeoutMs);
      let settled = false;
      const settle = (passed: boolean, status: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#activeCommands.delete(child);
        const raw = (chunks.length === 0 ? "" : chunks.join("")).replace(ANSI_ESCAPE_RE, "");
        const output = raw.length > VERIFY_OUTPUT_CHARS ? raw.slice(-VERIFY_OUTPUT_CHARS) : raw;
        resolve({ passed, output: `${output.trim()}\n\n[${status}]`.trim() });
      };
      child.once("error", (error) => settle(false, error.message));
      child.once("close", (code, signal) => {
        if (timedOut) {
          const limit =
            timeoutMs < 1000
              ? `${timeoutMs} ms`
              : timeoutMs < 60_000
                ? `${Math.round(timeoutMs / 1000)} s`
                : `${Math.round(timeoutMs / 60_000)} min`;
          settle(false, `stopped after ${limit} without finishing`);
        }
        else settle(code === 0, code !== null ? `exit code ${code}` : `killed by ${signal ?? "a signal"}`);
      });
    });
  }

  /** A loop step's failure caused by work it re-ran, reported under its own id. */
  #failed(step: StepDefinition, cause: StepResult, error: string): StepResult {
    this.#emit({ type: "step.failed", stepId: step.id, error, willRetry: false });
    return { ...cause, stepId: step.id, status: "failed", error };
  }

  /** `{{dependencies}}`: each direct dependency's final text, test output aside. */
  #dependencies(step: StepDefinition): string {
    if (step.dependsOn.length === 0) return "";
    const sections: string[] = [];
    for (const id of step.dependsOn) {
      const from = this.#stepById.get(id);
      const output = this.#results[id]?.output.trim();
      if (!from || from.role === "verify" || !output) continue;
      const text =
        output.length > DEPENDENCY_CHARS
          ? `${output.slice(0, Math.floor(DEPENDENCY_CHARS * 0.6))}\n\n…(cut)\n\n${output.slice(-Math.floor(DEPENDENCY_CHARS * 0.4))}`
          : output;
      sections.push(`## ${from.role} "${id}"\n\n${text}`);
    }
    return sections.join("\n\n");
  }

  /** Auto-selection's candidates, probed once per run. */
  #installed(): Promise<ProviderId[]> {
    this.#autoPool ??= installedProviders().catch((error: unknown) => {
      this.#autoPool = undefined;
      throw error;
    });
    return this.#autoPool;
  }

  /** Fold a finished session's task view into the shared document. */
  #mergeSessionState(stepId: string, session: AgentSession, turn: TurnResult): void {
    const local = session.taskState;
    if (local.checklist.length > 0) this.#taskState.checklist = local.checklist;
    let files = this.#stepFiles.get(stepId);
    if (files === undefined) {
      files = new Set<string>();
      this.#stepFiles.set(stepId, files);
    }
    const localFiles = local.filesTouched;
    for (let i = 0; i < localFiles.length; i++) {
      const change = localFiles[i]!;
      files.add(change.path);
      if (!this.#touchedPaths.has(change.path)) {
        this.#touchedPaths.add(change.path);
        this.#taskState.filesTouched.push(change);
      }
    }
    const turnFiles = turn.filesChanged;
    for (let i = 0; i < turnFiles.length; i++) {
      const change = turnFiles[i]!;
      files.add(change.path);
      if (!this.#touchedPaths.has(change.path)) {
        this.#touchedPaths.add(change.path);
        this.#taskState.filesTouched.push(change);
      }
    }
  }

  /**
   * Conflict reconciliation: steps with no ancestry relation that touched the
   * same paths ran concurrently on the same tree — surface it, then run a
   * reconciliation agent over the overlap.
   *
   * Uses an inverted `path -> stepIds` index + precomputed O(1) ancestry sets
   * so large graphs with disjoint file sets complete in O(F) instead of O(V^2 * F).
   */
  async #reconcileConflicts(): Promise<void> {
    if (this.#stepFiles.size < 2) return;
    const byPath = new Map<string, string[]>();
    for (const [stepId, paths] of this.#stepFiles) {
      for (const path of paths) {
        let list = byPath.get(path);
        if (list === undefined) {
          list = [];
          byPath.set(path, list);
        }
        list.push(stepId);
      }
    }

    const conflicts = new Map<string, { a: string; b: string; paths: string[] }>();
    const allPaths = new Set<string>();
    for (const [path, stepIds] of byPath) {
      if (stepIds.length < 2) continue;
      for (let i = 0; i < stepIds.length; i++) {
        for (let j = i + 1; j < stepIds.length; j++) {
          let a = stepIds[i]!;
          let b = stepIds[j]!;
          if (this.#isAncestor(a, b) || this.#isAncestor(b, a)) continue;
          if ((this.#stepIndex.get(a) ?? 0) > (this.#stepIndex.get(b) ?? 0)) {
            const tmp = a;
            a = b;
            b = tmp;
          }
          const key = `${a}\0${b}`;
          let entry = conflicts.get(key);
          if (entry === undefined) {
            entry = { a, b, paths: [] };
            conflicts.set(key, entry);
          }
          entry.paths.push(path);
          allPaths.add(path);
        }
      }
    }
    if (conflicts.size === 0) return;

    for (const { a, b, paths } of conflicts.values()) {
      this.#emit({ type: "conflict.detected", steps: [a, b], paths });
    }
    const paths = [...allPaths];
    const reconcile: StepDefinition = {
      id: "__reconcile__",
      role: "implement",
      agent: "auto",
      prompt: RECONCILE_PROMPT.replaceAll("{{paths}}", () => paths.join(", ")),
      dependsOn: [],
      retries: 0,
    };
    const result = await this.#runAgentStep(reconcile);
    this.#results[reconcile.id] = result;
  }

  #isAncestor(ancestor: string, descendant: string): boolean {
    return this.#ancestors.get(descendant)?.has(ancestor) === true;
  }

  async #abort(): Promise<void> {
    this.aborted = true;
    if (this.#wakeExecute !== undefined) {
      const fn = this.#wakeExecute;
      this.#wakeExecute = undefined;
      fn();
    }
    for (const child of this.#activeCommands) stopCommand(child);
    // In parallel: one slow or hung interrupt shouldn't hold up closing the rest.
    await Promise.allSettled(
      [...this.#activeSessions].map(async (session) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            session.interrupt().catch(() => {}),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, ABORT_INTERRUPT_TIMEOUT_MS);
              timer.unref?.();
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        await session.close().catch(() => {});
      }),
    );
  }
}

function canceled(stepId: string): StepResult {
  return { stepId, status: "skipped", output: "", turns: [], attempts: 0, error: "canceled" };
}

/** Stop a verify command and whatever it started; SIGKILL if it lingers. */
function stopCommand(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === "win32") {
    execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, () => {});
    return;
  }
  const signal = (name: NodeJS.Signals) => {
    try {
      process.kill(-pid, name);
    } catch {
      child.kill(name);
    }
  };
  // "close" means every process holding its output is gone, not just the shell.
  let closed = false;
  child.once("close", () => {
    closed = true;
  });
  signal("SIGTERM");
  setTimeout(() => {
    if (!closed) signal("SIGKILL");
  }, 3_000).unref();
}
