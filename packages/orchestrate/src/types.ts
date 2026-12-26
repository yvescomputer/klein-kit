import type {
  AgentEvent,
  AgentSession,
  ProviderId,
  ReasoningEffort,
  SessionOptions,
  TaskState,
  TurnResult,
} from "@klein-kit/core";

/**
 * Which agent runs a step. "auto" lets the engine pick from the providers
 * detected on the machine using the step's role (see `selectAgent`).
 */
export type AgentSpec =
  | "auto"
  | {
      provider: ProviderId;
      model?: string;
      reasoningEffort?: ReasoningEffort;
      /** Extra session options merged over the run-level defaults. */
      session?: Partial<SessionOptions>;
    };

/** What a step is for; drives auto-selection and prompt framing. */
export type StepRole = "plan" | "implement" | "review" | "verify" | "custom";

/**
 * Prompts are template strings so definitions stay serializable.
 * Placeholders: `{{goal}}`, `{{taskState}}` (rendered markdown document),
 * `{{output:<stepId>}}` (a dependency's final text), `{{dependencies}}`
 * (the full final text of every direct dependency, under headings),
 * `{{feedback}}` (reviewer notes / failing verify output on retry).
 */
export type PromptTemplate = string;

export interface StepDefinition {
  id: string;
  role: StepRole;
  agent: AgentSpec;
  /** Not used by "verify" steps. */
  prompt?: PromptTemplate;
  /** Step ids that must complete first. */
  dependsOn: string[];
  /**
   * For "review" steps: the step under review. A REVISE verdict re-runs that
   * step with the reviewer's notes as {{feedback}}, then re-reviews.
   */
  target?: string;
  /** For "verify" steps: shell command whose exit code is the check. */
  command?: string;
  /**
   * For "verify" steps: how long one run of the command may take before it
   * is stopped and counts as failing. Default 30 minutes.
   */
  timeoutMs?: number;
  /**
   * Max extra attempts for the retry loops this step participates in
   * (review REVISE cycles, verify repair cycles, plain failure retries).
   * Default 1.
   */
  retries?: number;
}

export interface WorkflowDefinition {
  /** Schema tag so serialized graphs stay loadable. */
  version: 1;
  name: string;
  goal: string;
  steps: StepDefinition[];
  /** Session defaults applied to every step (cwd above all). */
  session?: Partial<SessionOptions>;
}

export type ReviewVerdict = { verdict: "approve" } | { verdict: "revise"; notes: string };

export interface StepResult {
  stepId: string;
  /** "skipped": a dependency failed, or the run was canceled first (`error: "canceled"`). */
  status: "completed" | "failed" | "skipped";
  provider?: ProviderId;
  /** Native session id of the session that ran the step (resumable). */
  nativeSessionId?: string;
  /** Final assistant text (or verify command output). */
  output: string;
  turns: TurnResult[];
  attempts: number;
  /** For review steps. */
  reviewVerdict?: ReviewVerdict;
  error?: string;
}

export type WorkflowEvent =
  | { type: "workflow.started"; name: string }
  | { type: "workflow.completed"; results: Record<string, StepResult> }
  | { type: "workflow.failed"; error: string; results: Record<string, StepResult> }
  /** The run was aborted; steps it cut short or never reached are "skipped". */
  | { type: "workflow.canceled"; results: Record<string, StepResult> }
  | { type: "step.started"; stepId: string; provider: ProviderId; attempt: number }
  /**
   * What the step's agent was asked, sent as it starts work: `feedback` is
   * what it is answering (a reviewer's notes, failing test output), if anything.
   */
  | { type: "step.prompt"; stepId: string; prompt: string; feedback?: string }
  | { type: "step.completed"; stepId: string; result: StepResult }
  | { type: "step.failed"; stepId: string; error: string; willRetry: boolean }
  | { type: "step.skipped"; stepId: string; reason: string }
  /**
   * A REVISE with `willRetry` re-runs the target; without it the review is
   * out of passes and fails.
   */
  | {
      type: "review.verdict";
      stepId: string;
      target: string;
      verdict: ReviewVerdict;
      willRetry: boolean;
    }
  /** A verify step's command started (attempt counts up across repairs). */
  | { type: "verify.started"; stepId: string; attempt: number }
  /** A failure with `willRetry` hands the output to a repair agent. */
  | { type: "verify.result"; stepId: string; passed: boolean; output: string; willRetry: boolean }
  | { type: "handoff"; from: string | undefined; to: string; taskState: TaskState }
  | {
      type: "conflict.detected";
      steps: string[];
      paths: string[];
    }
  /** Every underlying agent event, tagged with the step that produced it. */
  | { type: "agent"; stepId: string; event: AgentEvent };

export interface RunOptions {
  /** Runtime placement hooks belong to the coordinator, never to a serialized graph. */
  executor?: {
    providers(step: StepDefinition): Promise<ProviderId[]>;
    start(step: StepDefinition, provider: ProviderId, options: SessionOptions): Promise<{
      session: AgentSession;
      /** Called after the session closes and before the next step can observe its output. */
      finish(success: boolean): Promise<void>;
    }>;
    verify(step: StepDefinition, command: string, timeoutMs: number): Promise<{ passed: boolean; output: string }>;
  };
  /** Observe workflow + tagged agent events as they happen. */
  onEvent?: (event: WorkflowEvent) => void;
  /**
   * Providers allowed for "auto" selection, in preference order. Defaults to
   * whatever detectProviders() reports as installed, probed once per run.
   */
  autoProviders?: ProviderId[];
  /**
   * Abort the whole run. In-flight turns are interrupted and running verify
   * commands are killed; the run settles as "canceled".
   */
  signal?: AbortSignal;
  /**
   * Steps that already completed in an earlier run of this definition (a
   * resumed run): they aren't run again, and their output feeds the steps
   * that depend on them as if they had just finished. Anything but a
   * completed result for a step of the definition is ignored.
   */
  completed?: Record<string, StepResult>;
  /**
   * The task document an earlier run of this definition left (a resumed
   * run): its history, checklist, decisions and files touched carry on, so
   * the steps still to run are told what a straight run would tell them.
   * Without it, the `completed` steps alone seed its history.
   */
  taskState?: TaskState;
}

export interface WorkflowResult {
  status: "completed" | "failed" | "canceled";
  taskState: TaskState;
  results: Record<string, StepResult>;
}
