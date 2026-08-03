import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadWorkflow, workflow } from "../src/builder.js";
import { parseVerdict, renderPrompt } from "../src/prompts.js";
import { runWorkflow } from "../src/run.js";
import { runSubagent } from "../src/subagent.js";
import type { WorkflowEvent } from "../src/types.js";
import { installFakeProvider } from "./fake-provider.js";
import { createTaskState } from "@klein-kit/core";

describe("builder", () => {
  it("builds a serializable definition and round-trips through loadWorkflow", () => {
    const def = workflow("demo", "add a feature")
      .plan("plan", { agent: { provider: "claude" } })
      .implement("impl", { agent: { provider: "codex" }, dependsOn: ["plan"] })
      .review("review", "impl")
      .build();
    const parsed = loadWorkflow(JSON.stringify(def));
    expect(parsed.steps.map((s) => s.id)).toEqual(["plan", "impl", "review"]);
    expect(parsed.steps[2]?.dependsOn).toEqual(["impl"]);
  });

  it("rejects duplicate step ids in loaded definitions", () => {
    const def = workflow("demo", "x").step("a", "custom", { prompt: "p" }).build();
    const dup = { ...def, steps: [...def.steps, { ...def.steps[0]! }] };
    expect(() => loadWorkflow(dup)).toThrow(/duplicate step id/);
  });

  it("review() keeps the target as a dependency even with a custom dependsOn", () => {
    const def = workflow("demo", "x")
      .plan("plan", { agent: { provider: "pi" } })
      .implement("impl", { agent: { provider: "pi" }, dependsOn: ["plan"] })
      .review("review", "impl", { agent: { provider: "pi" }, dependsOn: ["plan"] })
      .build();
    expect(def.steps[2]?.dependsOn).toEqual(["impl", "plan"]);
  });

  it("rejects unknown dependencies and cycles", () => {
    expect(() =>
      workflow("bad", "x").step("a", "custom", { prompt: "p", dependsOn: ["ghost"] }).build(),
    ).toThrow(/unknown step/);
    expect(() =>
      workflow("cycle", "x")
        .step("a", "custom", { prompt: "p", dependsOn: ["b"] })
        .step("b", "custom", { prompt: "p", dependsOn: ["a"] })
        .build(),
    ).toThrow(/cycle/);
  });
});

describe("prompts", () => {
  it("fills placeholders and keeps unknown ones visible", () => {
    const state = createTaskState("the goal");
    const rendered = renderPrompt("{{goal}} | {{output:done}} | {{nope}}", {
      goal: "the goal",
      taskState: state,
      results: {
        done: { stepId: "done", status: "completed", output: "OUT", turns: [], attempts: 1 },
      },
    });
    expect(rendered).toContain("the goal | OUT | {{nope}}");
  });

  it("parses verdicts, defaulting to revise", () => {
    expect(parseVerdict("VERDICT: APPROVE looks good")).toEqual({ verdict: "approve" });
    expect(parseVerdict("needs work").verdict).toBe("revise");
  });
});

describe("runWorkflow", () => {
  it("runs a plan -> implement -> review pipeline with handoffs", async () => {
    const fake = installFakeProvider("pi", [
      { text: "PLAN: do the thing" },
      { text: "implemented", touches: ["src/a.ts"] },
      { text: "VERDICT: APPROVE" },
    ]);
    const events: WorkflowEvent[] = [];
    const def = workflow("demo", "add a feature")
      .plan("plan", { agent: { provider: "pi" } })
      .implement("impl", { agent: { provider: "pi" }, dependsOn: ["plan"] })
      .review("review", "impl", { agent: { provider: "pi" } })
      .build();

    const result = await runWorkflow(def, { onEvent: (e) => events.push(e) });

    expect(result.status).toBe("completed");
    expect(result.results["review"]?.reviewVerdict).toEqual({ verdict: "approve" });
    expect(result.taskState.filesTouched.map((f) => f.path)).toContain("src/a.ts");
    expect(result.taskState.history).toHaveLength(3);
    // The implementer's prompt embeds the task document with the goal.
    expect(fake.prompts[1]).toContain("add a feature");
    const types = events.map((e) => e.type);
    expect(types).toContain("handoff");
    expect(types).toContain("review.verdict");
    expect(types.filter((t) => t === "step.completed")).toHaveLength(3);
  });

  it("re-runs the target when the reviewer says revise", async () => {
    const fake = installFakeProvider("pi", [
      { text: "first attempt", touches: ["src/a.ts"] },
      { text: "VERDICT: REVISE\nplease handle errors" },
      { text: "second attempt", touches: ["src/a.ts"] },
      { text: "VERDICT: APPROVE" },
    ]);
    const def = workflow("demo", "feature")
      .implement("impl", { agent: { provider: "pi" } })
      .review("review", "impl", { agent: { provider: "pi" }, retries: 1 })
      .build();

    const result = await runWorkflow(def);

    expect(result.status).toBe("completed");
    expect(result.results["impl"]?.output).toBe("second attempt");
    expect(result.results["review"]?.reviewVerdict).toEqual({ verdict: "approve" });
    // Rerun prompt carried the reviewer's notes as feedback.
    expect(fake.prompts[2]).toContain("please handle errors");
  });

  it("fails the workflow when review cycles end in revise", async () => {
    installFakeProvider("pi", [
      { text: "attempt", touches: ["src/a.ts"] },
      { text: "VERDICT: REVISE\nstill wrong" },
      { text: "attempt 2", touches: ["src/a.ts"] },
      { text: "VERDICT: REVISE\nstill wrong" },
    ]);
    const def = workflow("demo", "feature")
      .implement("impl", { agent: { provider: "pi" } })
      .review("review", "impl", { agent: { provider: "pi" }, retries: 1 })
      .build();

    const result = await runWorkflow(def);

    expect(result.status).toBe("failed");
    expect(result.results["review"]?.status).toBe("failed");
    expect(result.results["review"]?.reviewVerdict?.verdict).toBe("revise");
  });

  it("verify steps repair with an agent then re-run the command", async () => {
    installFakeProvider("pi", [{ text: "fixed it" }]);
    // A command that fails the first time and passes the second, standing in
    // for a test suite the repair agent fixes. Node keeps it shell-agnostic;
    // the marker path travels by env var so no quoting/escaping is involved.
    const marker = join(tmpdir(), `klein-verify-${process.pid}`);
    process.env["KLEIN_VERIFY_MARKER"] = marker;
    const command =
      "node -e \"const fs=require('fs'),m=process.env.KLEIN_VERIFY_MARKER;" +
      "if(fs.existsSync(m)){process.exit(0)}fs.writeFileSync(m,'');process.exit(1)\"";
    const def = workflow("demo", "feature")
      .verify("tests", command, { repairAgent: { provider: "pi" }, retries: 1 })
      .build();
    const events: WorkflowEvent[] = [];
    const result = await runWorkflow(def, { onEvent: (e) => events.push(e) });

    expect(result.status).toBe("completed");
    const verifies = events.filter((e) => e.type === "verify.result");
    expect(verifies).toHaveLength(2);
    expect((verifies[0] as { passed: boolean }).passed).toBe(false);
    expect((verifies[1] as { passed: boolean }).passed).toBe(true);
    rmSync(marker, { force: true });
    delete process.env["KLEIN_VERIFY_MARKER"];
  });

  it("skips dependents of failed steps and reports workflow failure", async () => {
    installFakeProvider("pi", []); // empty script -> first prompt throws
    const def = workflow("demo", "feature")
      .implement("impl", { agent: { provider: "pi" }, retries: 0 })
      .step("after", "custom", { prompt: "next", agent: { provider: "pi" }, dependsOn: ["impl"] })
      .build();

    const result = await runWorkflow(def);

    expect(result.status).toBe("failed");
    expect(result.results["impl"]?.status).toBe("failed");
    expect(result.results["after"]?.status).toBe("skipped");
  });
});

describe("runSubagent", () => {
  it("runs a scoped child session with parent context injected", async () => {
    const fake = installFakeProvider("pi", [{ text: "subtask done" }]);
    const parent = createTaskState("parent goal");
    parent.decisions.push("use vitest");

    const result = await runSubagent({ provider: "pi", task: "write tests", parentTaskState: parent });

    expect(result.result.text).toBe("subtask done");
    expect(fake.prompts[0]).toContain("parent goal");
    expect(fake.prompts[0]).toContain("write tests");
  });
});
