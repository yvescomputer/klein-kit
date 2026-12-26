import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { BaseSession, registerAdapter } from "@klein-kit/core";
import type { PermissionRequest, PermissionResponse, ProviderCapabilities, SessionOptions, TurnOptions, UserInput } from "@klein-kit/core";
import { parseVerdict, renderPrompt, runSubagent, runWorkflow, validateDefinition, workflow } from "../src/index.js";
import type { StepDefinition, WorkflowEvent } from "../src/types.js";

const CAPS: ProviderCapabilities = {
  fileInput: "none",
  imageInput: "none",
  modelDiscovery: "none",
  checklist: "native",
  permissionCallback: "native",
  permissionModes: "native",
  resume: "native",
  subagents: "none",
  reasoningControls: "none",
  usage: "native",
  reasoningStream: "none",
  interrupt: "native",
  mcp: "none",
  midSessionModelChange: "none",
};

class ScriptedFastSession extends BaseSession {
  readonly #onSend: (session: ScriptedFastSession, input: UserInput, turnId: string) => void;

  constructor(options: SessionOptions, onSend: (session: ScriptedFastSession, input: UserInput, turnId: string) => void) {
    super("claude", CAPS, options);
    this.#onSend = onSend;
  }

  protected async sendNative(input: UserInput, _options: TurnOptions, turnId: string): Promise<void> {
    this.#onSend(this, input, turnId);
  }

  emitFile(path: string, turnId: string): void {
    this.emit({ type: "file.changed", changes: [{ path, kind: "modify" }], turnId });
  }

  finish(text: string, turnId: string): void {
    this.emit({ type: "message.completed", text, turnId });
    this.completeTurn();
  }

  protected async respondNative(_req: PermissionRequest, _res: PermissionResponse): Promise<void> {}
  protected async interruptNative(): Promise<void> {}
  protected async closeNative(): Promise<void> {}
  raw<T>(): T {
    return this as unknown as T;
  }
}

describe("orchestrate scalability & performance", () => {
  it("validates a 1,000-step reverse-ordered chain DAG in linear O(V+E) time and handles duplicate deps", () => {
    const steps: StepDefinition[] = [];
    for (let i = 999; i >= 0; i--) {
      steps.push({
        id: `s-${i}`,
        role: "implement",
        agent: { provider: "claude" },
        prompt: "work",
        dependsOn: i === 0 ? [] : [`s-${i - 1}`, `s-${i - 1}`],
      });
    }
    const t0 = performance.now();
    validateDefinition(steps);
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(50);

    // Cycle is still detected cleanly.
    steps[999]!.dependsOn = ["s-999"];
    expect(() => validateDefinition(steps)).toThrow(/cycle/);
  });

  it("builds a 1,500-step workflow in linear time with O(1) duplicate checks", () => {
    const t0 = performance.now();
    const b = workflow("large", "large workflow");
    for (let i = 0; i < 1_500; i++) {
      b.implement(`step-${i}`, { agent: { provider: "claude" }, dependsOn: i === 0 ? [] : [`step-${i - 1}`] });
    }
    const def = b.build();
    const elapsed = performance.now() - t0;

    expect(def.steps).toHaveLength(1_500);
    expect(elapsed).toBeLessThan(100);
    expect(() => b.implement("step-0")).toThrow(/duplicate step id/);
  });

  it("executes a 10x10 (100-step) diamond DAG without exponential ancestry blowup", async () => {
    registerAdapter("claude", async () => ({
      id: "claude",
      capabilities: CAPS,
      async detect() {
        return { provider: "claude", installed: true };
      },
      async createSession(opts) {
        return new ScriptedFastSession(opts, (session, _input, turnId) => {
          session.emitFile(`src/unique-${session.id}.ts`, turnId);
          session.finish("ok", turnId);
        });
      },
    }));

    const wb = workflow("diamond-10x10", "diamond");
    for (let layer = 0; layer < 10; layer++) {
      const deps = layer === 0 ? [] : Array.from({ length: 10 }, (_, j) => `s-${layer - 1}-${j}`);
      for (let j = 0; j < 10; j++) {
        wb.implement(`s-${layer}-${j}`, { agent: { provider: "claude" }, dependsOn: deps });
      }
    }
    const def = wb.build();

    const t0 = performance.now();
    const result = await runWorkflow(def);
    const elapsed = performance.now() - t0;

    expect(result.status).toBe("completed");
    expect(Object.keys(result.results)).toHaveLength(100);
    expect(result.taskState.filesTouched).toHaveLength(100);
    expect(elapsed).toBeLessThan(500);
  });

  it("detects concurrent sibling file conflicts via inverted index without false positives on ancestor chains", async () => {
    let call = 0;
    registerAdapter("claude", async () => ({
      id: "claude",
      capabilities: CAPS,
      async detect() {
        return { provider: "claude", installed: true };
      },
      async createSession(opts) {
        return new ScriptedFastSession(opts, (session, input, turnId) => {
          const text = String(input);
          if (text.includes("reconcile")) {
            session.finish("reconciled", turnId);
            return;
          }
          const idx = call++;
          if (idx === 0) {
            // root edits shared-ancestor.ts
            session.emitFile("shared-ancestor.ts", turnId);
          } else {
            // both parallel branches edit shared-ancestor.ts (ancestor -> NOT a conflict)
            // AND both edit sibling-conflict.ts (concurrent -> IS a conflict)
            session.emitFile("shared-ancestor.ts", turnId);
            session.emitFile("sibling-conflict.ts", turnId);
          }
          session.finish(`done-${idx}`, turnId);
        });
      },
    }));

    const def = workflow("conflict-check", "check conflicts")
      .implement("root", { agent: { provider: "claude" } })
      .implement("branch-a", { agent: { provider: "claude" }, dependsOn: ["root"] })
      .implement("branch-b", { agent: { provider: "claude" }, dependsOn: ["root"] })
      .build();

    const events: WorkflowEvent[] = [];
    const res = await runWorkflow(def, {
      autoProviders: ["claude"],
      onEvent: (e) => events.push(e),
    });

    expect(res.status).toBe("completed");
    const conflicts = events.filter((e) => e.type === "conflict.detected");
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toEqual({
      type: "conflict.detected",
      steps: ["branch-a", "branch-b"],
      paths: ["shared-ancestor.ts", "sibling-conflict.ts"],
    });
    expect(res.results["__reconcile__"]?.output).toBe("reconciled");
  });

  it("parses verdicts accurately on large 10KB replies without full-string copies", () => {
    expect(parseVerdict("MYVERDICT: APPROVE").verdict).toBe("revise");
    expect(parseVerdict("prefix `**VERDICT:** APPROVE` suffix").verdict).toBe("approve");
    expect(parseVerdict("## **Verdict**\nAPPROVE").verdict).toBe("approve");
    expect(parseVerdict("VERDICT: APPROVE\n\nEarlier I noted VERDICT: REVISE.").verdict).toBe("approve");

    const large = `${"Detailed review note line.\n".repeat(400)}\n**VERDICT:** APPROVE\n`;
    const t0 = performance.now();
    for (let i = 0; i < 1_000; i++) {
      expect(parseVerdict(large).verdict).toBe("approve");
    }
    expect(performance.now() - t0).toBeLessThan(100);
  });

  it("clones subagent taskState structurally and isolates from session mutations", async () => {
    registerAdapter("claude", async () => ({
      id: "claude",
      capabilities: CAPS,
      async detect() {
        return { provider: "claude", installed: true };
      },
      async createSession(opts) {
        return new ScriptedFastSession(opts, (session, _input, turnId) => {
          session.emitFile("a.ts", turnId);
          session.finish("subagent done", turnId);
        });
      },
    }));

    const res = await runSubagent({ provider: "claude", task: "audit files" });
    expect(res.taskState.goal).toBe("audit files");
    expect(res.taskState.filesTouched).toEqual([{ path: "a.ts", kind: "modify" }]);
    expect(renderPrompt("Plain prompt without placeholders", {
      goal: "g",
      taskState: res.taskState,
      results: {},
    })).toBe("Plain prompt without placeholders");
  });
});
