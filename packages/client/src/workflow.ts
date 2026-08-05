import type { WorkflowResult } from "@klein-kit/orchestrate";
import type {
  OpName,
  OpParams,
  OpResult,
  WireWorkflowEvent,
  WorkflowSnapshot,
} from "@klein-kit/protocol";
import { RemoteError } from "./errors.js";

/** The slice of the client a workflow mirror talks through. */
export interface WorkflowRpc {
  request<O extends OpName>(op: O, params: OpParams<O>): Promise<OpResult<O>>;
  forgetWorkflow(workflowId: string): void;
}

/**
 * A workflow running on the server: await it for the WorkflowResult, iterate
 * it for the live event stream (orchestrate events plus tagged agent events).
 * The run keeps executing on the server if this mirror disconnects.
 */
export interface RemoteWorkflowRun
  extends PromiseLike<WorkflowResult>,
    AsyncIterable<WireWorkflowEvent> {
  readonly workflowId: string;
  readonly name: string;
  readonly goal: string;
  readonly status: WorkflowSnapshot["status"];
  /** Reattach cursor — last event seq folded into this mirror. */
  readonly lastSeq: number;
  /** Subscribe to events; returns an unsubscribe function. */
  on(listener: (event: WireWorkflowEvent) => void): () => void;
  /** Abort the run on the server; in-flight turns are interrupted. */
  cancel(): Promise<void>;
  /** Stop mirroring but leave the run executing on the server. */
  detach(): Promise<void>;
}

interface IteratorState {
  queue: WireWorkflowEvent[];
  notify: (() => void) | undefined;
  done: boolean;
}

export class RemoteWorkflowMirror implements RemoteWorkflowRun {
  readonly workflowId: string;
  name: string;
  goal: string;
  status: WorkflowSnapshot["status"] = "running";
  lastSeq = 0;

  /**
   * The workflow.run params to (re-)send while the server hasn't confirmed
   * the run yet — cleared by applyAttach. Runs are idempotent by workflowId.
   */
  pendingRun: OpParams<"workflow.run"> | undefined;

  #rpc: WorkflowRpc;
  #listeners = new Set<(event: WireWorkflowEvent) => void>();
  #iterators = new Set<IteratorState>();
  #result: Promise<WorkflowResult>;
  #settle!: (result: WorkflowResult) => void;
  #fail!: (error: Error) => void;
  #settled = false;

  /**
   * Constructed before the server confirms anything, so the mirror is
   * registered (and receiving frames) the moment the socket can deliver
   * them. Server state arrives later through applyAttach.
   */
  constructor(rpc: WorkflowRpc, workflowId: string, meta: { name: string; goal: string }) {
    this.#rpc = rpc;
    this.workflowId = workflowId;
    this.name = meta.name;
    this.goal = meta.goal;
    this.#result = new Promise<WorkflowResult>((resolve, reject) => {
      this.#settle = resolve;
      this.#fail = reject;
    });
    // The result also arrives via events/snapshots for callers that only
    // iterate; an un-awaited failure must not crash the process.
    this.#result.catch(() => undefined);
  }

  /** Fold one live/replayed wire event. Duplicate seqs are dropped. */
  onWireEvent(seq: number, event: WireWorkflowEvent): void {
    if (seq <= this.lastSeq) return;
    this.lastSeq = seq;
    if (event.type === "workflow.settled") {
      this.#publish(event);
      this.#finish(event.result, event.error);
      return;
    }
    this.#publish(event);
  }

  /**
   * Fold a run/attach snapshot in. In "cursor" mode missed events are being
   * replayed as frames, so the cursor must not move; in "snapshot" mode the
   * gap is unrecoverable and the snapshot is authoritative. Live frames may
   * have raced ahead of the reply, hence max(), never assignment.
   */
  applyAttach(snapshot: WorkflowSnapshot, replay: "cursor" | "snapshot"): void {
    this.pendingRun = undefined;
    this.name = snapshot.name;
    this.goal = snapshot.goal;
    if (replay === "snapshot") this.lastSeq = Math.max(this.lastSeq, snapshot.seq);
    if (!this.#settled && this.status === "running") this.status = snapshot.status;
    if (snapshot.status !== "running" && !this.#settled) this.#settleFromSnapshot(snapshot);
  }

  /** The run could not be started/confirmed (e.g. the definition was rejected). */
  markFailed(error: Error): void {
    if (this.#settled) return;
    this.#settled = true;
    this.status = "failed";
    this.#fail(error);
    this.#end();
  }

  /** The hosted run is gone (server restarted or retention expired). */
  markDead(message: string): void {
    if (this.#settled) {
      this.#end();
      return;
    }
    this.#finish(undefined, message);
  }

  then<TResult1 = WorkflowResult, TResult2 = never>(
    onFulfilled?: ((value: WorkflowResult) => TResult1 | PromiseLike<TResult1>) | null,
    onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2> {
    return this.#result.then(onFulfilled, onRejected);
  }

  on(listener: (event: WireWorkflowEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<WireWorkflowEvent> {
    const state: IteratorState = { queue: [], notify: undefined, done: this.#settled };
    this.#iterators.add(state);
    const iterator: AsyncIterableIterator<WireWorkflowEvent> = {
      [Symbol.asyncIterator]: () => iterator,
      next: async () => {
        while (state.queue.length === 0) {
          if (state.done) {
            this.#iterators.delete(state);
            return { done: true, value: undefined };
          }
          await new Promise<void>((resolve) => {
            state.notify = resolve;
          });
        }
        return { done: false, value: state.queue.shift() as WireWorkflowEvent };
      },
      return: async () => {
        state.done = true;
        this.#iterators.delete(state);
        return { done: true, value: undefined };
      },
    };
    return iterator;
  }

  async cancel(): Promise<void> {
    await this.#rpc.request("workflow.cancel", { workflowId: this.workflowId });
  }

  async detach(): Promise<void> {
    await this.#rpc
      .request("workflow.detach", { workflowId: this.workflowId })
      .catch(() => undefined);
    this.markDead("detached from remote workflow");
  }

  #publish(event: WireWorkflowEvent): void {
    for (const listener of [...this.#listeners]) listener(event);
    for (const state of this.#iterators) {
      state.queue.push(event);
      state.notify?.();
      state.notify = undefined;
    }
  }

  #settleFromSnapshot(snapshot: WorkflowSnapshot): void {
    this.#publish({
      type: "workflow.settled",
      ...(snapshot.result !== undefined ? { result: snapshot.result } : {}),
      ...(snapshot.error !== undefined ? { error: snapshot.error } : {}),
    });
    this.#finish(snapshot.result, snapshot.error);
  }

  #finish(result: WorkflowResult | undefined, error: string | undefined): void {
    if (this.#settled) return;
    this.#settled = true;
    if (result !== undefined) {
      // A snapshot may have already stamped "canceled"; don't overwrite it.
      if (this.status === "running") this.status = result.status;
      this.#settle(result);
    } else {
      if (this.status === "running") this.status = "failed";
      this.#fail(new RemoteError("INTERNAL", error ?? "workflow lost"));
    }
    this.#end();
  }

  #end(): void {
    for (const state of this.#iterators) {
      state.done = true;
      state.notify?.();
      state.notify = undefined;
    }
    this.#rpc.forgetWorkflow(this.workflowId);
  }
}
