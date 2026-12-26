import { runWorkflow } from "@klein-kit/orchestrate";
import type { WorkflowDefinition, WorkflowResult } from "@klein-kit/orchestrate";
import type { ProviderId } from "@klein-kit/core";
import type { WireWorkflowEvent, WorkflowEventFrame, WorkflowSnapshot } from "@klein-kit/protocol";
import type { HostLimits } from "./host.js";

export type WorkflowSubscriber = (frame: WorkflowEventFrame) => void;

interface BufferedWorkflowEvent {
  seq: number;
  event: WireWorkflowEvent;
}

/**
 * One hosted workflow run: sequence counter, replay ring buffer, and the
 * settled result. Mirrors SessionHost's shape; the run keeps executing
 * whether or not any socket is attached.
 */
export class WorkflowHost {
  readonly id: string;
  readonly name: string;
  readonly goal: string;
  readonly cwd: string | undefined;
  readonly startedAt = Date.now();
  status: WorkflowSnapshot["status"] = "running";
  result: WorkflowResult | undefined;
  error: string | undefined;

  #seq = 0;
  #buffer: BufferedWorkflowEvent[] = [];
  #limits: HostLimits;
  #subscribers = new Set<WorkflowSubscriber>();
  #abort = new AbortController();
  #canceled = false;
  #onRetired: (host: WorkflowHost) => void;
  #retireTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    id: string,
    definition: WorkflowDefinition,
    options: { autoProviders?: ProviderId[] } | undefined,
    limits: HostLimits,
    onRetired: (host: WorkflowHost) => void,
    onSettled?: (snapshot: WorkflowSnapshot) => void,
  ) {
    this.id = id;
    this.name = definition.name;
    this.goal = definition.goal;
    this.cwd = definition.session?.cwd;
    this.#limits = limits;
    this.#onRetired = onRetired;

    void runWorkflow(definition, {
      onEvent: (event) => this.#onEvent(event),
      signal: this.#abort.signal,
      ...(options?.autoProviders !== undefined ? { autoProviders: options.autoProviders } : {}),
    }).then(
      (result) => {
        this.result = result;
        this.status = this.#canceled ? "canceled" : result.status;
        this.#onEvent({ type: "workflow.settled", result });
        onSettled?.(this.snapshot());
        this.#scheduleRetire();
      },
      (cause: unknown) => {
        this.error = cause instanceof Error ? cause.message : String(cause);
        this.status = this.#canceled ? "canceled" : "failed";
        this.#onEvent({ type: "workflow.settled", error: this.error });
        onSettled?.(this.snapshot());
        this.#scheduleRetire();
      },
    );
  }

  get lastSeq(): number {
    return this.#seq;
  }

  get settled(): boolean {
    return this.status !== "running";
  }

  #onEvent(event: WireWorkflowEvent): void {
    const seq = ++this.#seq;
    this.#buffer.push({ seq, event });
    if (this.#buffer.length > this.#limits.maxBufferedEvents) this.#buffer.shift();
    const frame: WorkflowEventFrame = { t: "wfevt", workflowId: this.id, seq, event };
    for (const subscriber of [...this.#subscribers]) subscriber(frame);
  }

  #scheduleRetire(): void {
    if (this.#retireTimer) return;
    this.#retireTimer = setTimeout(() => this.#onRetired(this), this.#limits.retainClosedMs);
    this.#retireTimer.unref?.();
  }

  dispose(): void {
    if (this.#retireTimer) clearTimeout(this.#retireTimer);
    this.#subscribers.clear();
  }

  snapshot(): WorkflowSnapshot {
    return {
      workflowId: this.id,
      name: this.name,
      goal: this.goal,
      status: this.status,
      startedAt: this.startedAt,
      seq: this.#seq,
      ...(this.result !== undefined ? { result: this.result } : {}),
      ...(this.error !== undefined ? { error: this.error } : {}),
    };
  }

  /** Same synchronous subscribe-snapshot-replay contract as SessionHost.attach. */
  attach(
    subscriber: WorkflowSubscriber,
    afterSeq?: number,
  ): { snapshot: WorkflowSnapshot; replay: "cursor" | "snapshot"; frames: WorkflowEventFrame[] } {
    this.#subscribers.add(subscriber);
    const snapshot = this.snapshot();

    const first = this.#buffer[0];
    const covered =
      afterSeq !== undefined &&
      afterSeq <= this.#seq &&
      (afterSeq >= this.#seq || (first !== undefined && first.seq <= afterSeq + 1));
    if (!covered) return { snapshot, replay: "snapshot", frames: [] };

    const frames: WorkflowEventFrame[] = [];
    for (const { seq, event } of this.#buffer) {
      if (seq > afterSeq) frames.push({ t: "wfevt", workflowId: this.id, seq, event });
    }
    return { snapshot, replay: "cursor", frames };
  }

  detach(subscriber: WorkflowSubscriber): void {
    this.#subscribers.delete(subscriber);
  }

  /**
   * Abort the run; in-flight turns are interrupted. Note orchestrate settles
   * an aborted run with whatever step results exist — the snapshot's
   * "canceled" status is the authoritative signal.
   */
  cancel(): void {
    if (this.settled) return;
    this.#canceled = true;
    this.#abort.abort();
  }
}
