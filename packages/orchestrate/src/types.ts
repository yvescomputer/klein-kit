import type {
  AgentEvent,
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
 * `{{output:<stepId>}}` (a dependency's final text), `{{feedback}}`
 * (reviewer notes / failing verify output on retry).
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
  | { type: "step.started"; stepId: string; provider: ProviderId; attempt: number }
  | { type: "step.completed"; stepId: string; result: StepResult }
  | { type: "step.failed"; stepId: string; error: string; willRetry: boolean }
  | { type: "step.skipped"; stepId: string; reason: string }
  | { type: "review.verdict"; stepId: string; target: string; verdict: ReviewVerdict }
  | { type: "verify.result"; stepId: string; passed: boolean; output: string }
  | { type: "handoff"; from: string | undefined; to: string; taskState: TaskState }
  | {
      type: "conflict.detected";
      steps: string[];
      paths: string[];
    }
  /** Every underlying agent event, tagged with the step that produced it. */
  | { type: "agent"; stepId: string; event: AgentEvent };

export interface RunOptions {
  /** Observe workflow + tagged agent events as they happen. */
  onEvent?: (event: WorkflowEvent) => void;
  /**
   * Providers allowed for "auto" selection, in preference order. Defaults to
   * whatever detectProviders() reports as installed.
   */
  autoProviders?: ProviderId[];
  /** Abort the whole run. In-flight turns are interrupted. */
  signal?: AbortSignal;
}

export interface WorkflowResult {
  status: "completed" | "failed";
  taskState: TaskState;
  results: Record<string, StepResult>;
}
