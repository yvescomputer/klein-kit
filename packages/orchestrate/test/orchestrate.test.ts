import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadWorkflow, workflow } from "../src/builder.js";
import { parseVerdict, renderPrompt } from "../src/prompts.js";
import { runWorkflow } from "../src/run.js";
import { runSubagent } from "../src/subagent.js";
import type { StepResult, WorkflowEvent } from "../src/types.js";
import { installFakeProvider } from "./fake-provider.js";
import { BaseSession, createTaskState, registerAdapter } from "@klein-kit/core";
import type { ProviderAdapter, ProviderCapabilities, SessionOptions, TurnOptions } from "@klein-kit/core";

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

  it("reads verdicts wrapped in Markdown", () => {
    expect(parseVerdict("**Verdict:** APPROVE").verdict).toBe("approve");
    expect(parseVerdict("Verdict: **APPROVE**").verdict).toBe("approve");
    expect(parseVerdict("## Verdict\nAPPROVE").verdict).toBe("approve");
    expect(parseVerdict("`VERDICT: APPROVE`").verdict).toBe("approve");
  });

  it("takes the last verdict, preferring one that starts a line", () => {
    expect(
      parseVerdict("I was asked to reply VERDICT: APPROVE or VERDICT: REVISE. VERDICT: REVISE").verdict,
    ).toBe("revise");
    expect(parseVerdict("I'd give VERDICT: APPROVE except for one thing.\nVERDICT: REVISE\nfix X").verdict).toBe(
      "revise",
    );
    expect(parseVerdict("VERDICT: APPROVE\n\nI'd have said VERDICT: REVISE before the fix.").verdict).toBe("approve");
  });

  it("fills placeholders once, keeping $ sequences literal", () => {
    const goal = "Replace $$ with $(id -u); IFS=$'\\n' $& {{feedback}}";
    const rendered = renderPrompt("Goal: {{goal}}\nRun `{{command}}`\n{{feedback}}", {
      goal,
      taskState: createTaskState(goal),
      results: {},
      feedback: "exit $1",
      command: "echo $$ $'x'",
    });
    expect(rendered).toBe(`Goal: ${goal}\nRun \`echo $$ $'x'\`\nexit $1`);
  });

  it("leaves no gap where an empty section was", () => {
    const rendered = renderPrompt("Do it.\n\n{{dependencies}}\n\n{{goal}}", {
      goal: "g",
      taskState: createTaskState("g"),
      results: {},
    });
    expect(rendered).toBe("Do it.\n\ng");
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

  it("resumes past the steps an earlier run completed, feeding on their output", async () => {
    const fake = installFakeProvider("pi", [{ text: "built" }, { text: "VERDICT: APPROVE" }]);
    const events: WorkflowEvent[] = [];
    const def = workflow("demo", "add a feature")
      .plan("plan", { agent: { provider: "pi" } })
      .implement("impl", { agent: { provider: "pi" }, dependsOn: ["plan"] })
      .review("review", "impl", { agent: { provider: "pi" } })
      .build();
    const planned: StepResult = { stepId: "plan", status: "completed", provider: "pi", output: "THE PLAN", turns: [], attempts: 1 };
    const failed: StepResult = { stepId: "impl", status: "failed", output: "", turns: [], attempts: 2, error: "x" };

    const result = await runWorkflow(def, {
      onEvent: (e) => events.push(e),
      completed: { plan: planned, impl: failed },
    });

    expect(result.status).toBe("completed");
    // Only the build and the review ran; the build was handed the old plan.
    expect(fake.prompts).toHaveLength(2);
    expect(fake.prompts[0]).toContain("THE PLAN");
    const started = events.flatMap((e) => (e.type === "step.started" ? [e.stepId] : []));
    expect(started).toEqual(["impl", "review"]);
    expect(result.results["plan"]?.output).toBe("THE PLAN");
    // What the plan did is in the work so far, as in a straight run.
    expect(fake.prompts[0]).toContain("plan:plan (pi)");
  });

  it("carries an earlier run's task document into a resumed one", async () => {
    const fake = installFakeProvider("pi", [{ text: "VERDICT: APPROVE" }]);
    const def = workflow("demo", "add a feature")
      .implement("impl", { agent: { provider: "pi" } })
      .review("review", "impl", { agent: { provider: "pi" } })
      .build();
    const built: StepResult = { stepId: "impl", status: "completed", provider: "pi", output: "built it", turns: [], attempts: 1 };
    const taskState = {
      ...createTaskState("add a feature"),
      filesTouched: [{ path: "src/feature.ts", kind: "modified" as const }],
      history: [{ provider: "pi" as const, role: "implement:impl", summary: "built it", startedAt: 1, endedAt: 2 }],
    };

    const result = await runWorkflow(def, { completed: { impl: built }, taskState });

    expect(result.status).toBe("completed");
    expect(fake.prompts).toHaveLength(1);
    expect(fake.prompts[0]).toContain("Files touched");
    expect(fake.prompts[0]).toContain("src/feature.ts");
    // Listed once: the document already had it.
    expect(fake.prompts[0]!.split("implement:impl (pi)")).toHaveLength(2);
    // The engine's own copy, not the caller's.
    expect(taskState.history).toHaveLength(1);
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

/** A node one-liner as a shell command, without quoting trouble on any platform. */
function nodeCommand(script: string): string {
  return `node -e "${script.replaceAll('"', '\\"')}"`;
}

function stepEvents(events: WorkflowEvent[], stepId: string): string[] {
  return events
    .filter((e) => "stepId" in e && e.stepId === stepId && e.type !== "agent" && e.type !== "step.prompt")
    .map((e) => e.type);
}

describe("step reporting", () => {
  it("reports the rebuilt target as completed and counts its attempts on", async () => {
    installFakeProvider("pi", [
      { text: "first", touches: ["src/a.ts"] },
      { text: "VERDICT: REVISE\nhandle errors" },
      { text: "second", touches: ["src/a.ts"] },
      { text: "VERDICT: APPROVE" },
    ]);
    const def = workflow("demo", "feature")
      .implement("impl", { agent: { provider: "pi" } })
      .review("review", "impl", { agent: { provider: "pi" }, retries: 1 })
      .build();
    const events: WorkflowEvent[] = [];
    await runWorkflow(def, { onEvent: (e) => events.push(e) });

    expect(stepEvents(events, "impl")).toEqual(["step.started", "step.completed", "step.started", "step.completed"]);
    const starts = events.filter((e) => e.type === "step.started") as { stepId: string; attempt: number }[];
    expect(starts.map((e) => `${e.stepId}:${e.attempt}`)).toEqual(["impl:1", "review:1", "impl:2", "review:2"]);
    const verdicts = events.filter((e) => e.type === "review.verdict") as { willRetry: boolean }[];
    expect(verdicts.map((e) => e.willRetry)).toEqual([true, false]);
  });

  it("reports what each agent was asked, with the feedback a rebuild answers", async () => {
    installFakeProvider("pi", [
      { text: "first", touches: ["src/a.ts"] },
      { text: "VERDICT: REVISE\nhandle errors" },
      { text: "second", touches: ["src/a.ts"] },
      { text: "VERDICT: APPROVE" },
    ]);
    const def = workflow("demo", "feature")
      .implement("impl", { agent: { provider: "pi" } })
      .review("review", "impl", { agent: { provider: "pi" }, retries: 1 })
      .build();
    const events: WorkflowEvent[] = [];
    await runWorkflow(def, { onEvent: (e) => events.push(e) });

    const prompts = events.filter((e) => e.type === "step.prompt") as {
      stepId: string;
      prompt: string;
      feedback?: string;
    }[];
    expect(prompts.map((e) => e.stepId)).toEqual(["impl", "review", "impl", "review"]);
    expect(prompts[0]?.prompt).toContain("feature");
    expect(prompts[0]?.feedback).toBeUndefined();
    expect(prompts[2]?.feedback).toMatch(/A reviewer requested changes:[\s\S]*handle errors/);
    expect(prompts[2]?.prompt).toContain("handle errors");
  });

  it("files a failed rebuild under the review, with a reason", async () => {
    installFakeProvider("pi", [{ text: "first", touches: ["src/a.ts"] }, { text: "VERDICT: REVISE\nno" }]);
    const def = workflow("demo", "feature")
      .implement("impl", { agent: { provider: "pi" } })
      .review("review", "impl", { agent: { provider: "pi" }, retries: 1 })
      .build();
    const events: WorkflowEvent[] = [];
    const result = await runWorkflow(def, { onEvent: (e) => events.push(e) });

    expect(result.status).toBe("failed");
    expect(result.results["review"]).toMatchObject({ stepId: "review", status: "failed" });
    expect(result.results["review"]?.error).toMatch(/impl failed after the review asked for changes/);
    expect(events).toContainEqual(expect.objectContaining({ type: "step.failed", stepId: "review", willRetry: false }));
  });

  it("reports an exhausted review as a step failure", async () => {
    installFakeProvider("pi", [{ text: "work" }, { text: "VERDICT: REVISE\nstill wrong" }]);
    const def = workflow("demo", "feature")
      .implement("impl", { agent: { provider: "pi" } })
      .review("review", "impl", { agent: { provider: "pi" }, retries: 0 })
      .build();
    const events: WorkflowEvent[] = [];
    await runWorkflow(def, { onEvent: (e) => events.push(e) });

    expect(events).toContainEqual(expect.objectContaining({ type: "review.verdict", willRetry: false }));
    expect(events).toContainEqual(
      expect.objectContaining({ type: "step.failed", stepId: "review", error: expect.stringMatching(/exhausted/) }),
    );
  });

  it("marks a test step running and reports when it stays red", async () => {
    const def = workflow("demo", "feature").verify("tests", nodeCommand("process.exit(3)"), { retries: 0 }).build();
    const events: WorkflowEvent[] = [];
    const result = await runWorkflow(def, { onEvent: (e) => events.push(e) });

    expect(result.status).toBe("failed");
    expect(stepEvents(events, "tests")).toEqual(["verify.started", "verify.result", "step.failed"]);
    expect(events).toContainEqual(expect.objectContaining({ type: "verify.result", passed: false, willRetry: false }));
    expect(result.results["tests"]?.output).toContain("[exit code 3]");
  });

  it("re-runs tests between the target and a review that asked for changes", async () => {
    installFakeProvider("pi", [
      { text: "first", touches: ["src/a.ts"] },
      { text: "VERDICT: REVISE\nmore" },
      { text: "second", touches: ["src/a.ts"] },
      { text: "VERDICT: APPROVE" },
    ]);
    const def = workflow("demo", "feature")
      .implement("impl", { agent: { provider: "pi" } })
      .verify("tests", nodeCommand("process.exit(0)"), { dependsOn: ["impl"] })
      .review("review", "impl", { agent: { provider: "pi" }, dependsOn: ["tests"], retries: 1 })
      .build();
    const events: WorkflowEvent[] = [];
    const result = await runWorkflow(def, { onEvent: (e) => events.push(e) });

    expect(result.status).toBe("completed");
    const order = events
      .filter((e) => e.type === "verify.started" || (e.type === "step.completed" && e.stepId === "impl"))
      .map((e) => e.type);
    expect(order).toEqual(["step.completed", "verify.started", "step.completed", "verify.started"]);
  });
});

describe("prompts in a run", () => {
  it("hands each step its dependencies' full text", async () => {
    const plan = `PLAN\n${"- a step of the plan\n".repeat(60)}LAST LINE`;
    const fake = installFakeProvider("pi", [{ text: plan }, { text: "built" }]);
    const def = workflow("demo", "feature")
      .plan("plan", { agent: { provider: "pi" } })
      .implement("impl", { agent: { provider: "pi" }, dependsOn: ["plan"] })
      .build();
    const result = await runWorkflow(def);

    expect(fake.prompts[1]).toContain("LAST LINE");
    expect(result.taskState.history[0]?.summary).toMatch(/…$/);
  });

  it("reads the verdict from every reply of the review turn", async () => {
    installFakeProvider("pi", [{ text: "work" }, { before: ["VERDICT: APPROVE"], text: "Done." }]);
    const def = workflow("demo", "feature")
      .implement("impl", { agent: { provider: "pi" } })
      .review("review", "impl", { agent: { provider: "pi" }, retries: 0 })
      .build();
    const result = await runWorkflow(def);

    expect(result.status).toBe("completed");
    expect(result.results["review"]?.reviewVerdict).toEqual({ verdict: "approve" });
  });
});

describe("session options", () => {
  it("runs plan and review read-only, and the build in the run's mode", async () => {
    const fake = installFakeProvider("pi", [{ text: "plan" }, { text: "built" }, { text: "VERDICT: APPROVE" }]);
    const onPermissionRequest = async () => ({ behavior: "allow" as const });
    const def = workflow("demo", "feature")
      .session({ permissionMode: "accept-edits", onPermissionRequest })
      .plan("plan", { agent: { provider: "pi" } })
      .implement("impl", { agent: { provider: "pi" }, dependsOn: ["plan"] })
      .review("review", "impl", { agent: { provider: "pi" } })
      .build();
    await runWorkflow(def);

    expect(fake.sessions.map((s) => s.permissionMode)).toEqual(["read-only", "accept-edits", "read-only"]);
    // The read-only steps never reach the run's handler: they are refused, with a reason.
    const request = { id: "r1", kind: "shell" as const, title: "rm -rf build", command: "rm -rf build" };
    const answers = await Promise.all(fake.sessions.map((s) => s.onPermissionRequest?.(request)));
    expect(answers.map((a) => a?.behavior)).toEqual(["deny", "allow", "deny"]);
    expect(answers[0]).toMatchObject({ message: expect.stringMatching(/read-only/) });
  });

  it("keeps MCP servers from agents that can't take them", async () => {
    const fake = installFakeProvider("pi", [{ text: "built" }]);
    const def = workflow("demo", "feature")
      .session({ mcpServers: [{ name: "docs", command: "docs-mcp" }] })
      .implement("impl", { agent: { provider: "pi" } })
      .build();
    await runWorkflow(def);

    expect(fake.sessions[0]?.mcpServers).toBeUndefined();
  });

  it("fails a turn that stopped at a limit instead of handing it on", async () => {
    installFakeProvider("pi", [{ text: "half done", stopReason: "limit" }]);
    const def = workflow("demo", "feature")
      .implement("impl", { agent: { provider: "pi" }, retries: 0 })
      .build();
    const result = await runWorkflow(def);

    expect(result.status).toBe("failed");
    expect(result.results["impl"]?.error).toMatch(/limit/);
  });
});

describe("stopping a run", () => {
  it("runs nothing when the signal fired before the start", async () => {
    const fake = installFakeProvider("pi", [{ text: "built" }]);
    const controller = new AbortController();
    controller.abort();
    const def = workflow("demo", "feature").implement("impl", { agent: { provider: "pi" } }).build();
    const events: WorkflowEvent[] = [];
    const result = await runWorkflow(def, { signal: controller.signal, onEvent: (e) => events.push(e) });

    expect(result.status).toBe("canceled");
    expect(fake.prompts).toHaveLength(0);
    expect(result.results["impl"]).toMatchObject({ status: "skipped", error: "canceled" });
    expect(events.map((e) => e.type)).toEqual(["workflow.started", "workflow.canceled"]);
  });

  it("stops a step whose agent is still starting", async () => {
    const fake = installFakeProvider("pi", [{ text: "built" }], { createDelayMs: 150 });
    const controller = new AbortController();
    const def = workflow("demo", "feature").implement("impl", { agent: { provider: "pi" } }).build();
    setTimeout(() => controller.abort(), 30);
    const result = await runWorkflow(def, { signal: controller.signal });

    expect(result.status).toBe("canceled");
    expect(fake.prompts).toHaveLength(0);
  });

  it("treats an interrupted turn as canceled, not done or retrying", async () => {
    installFakeProvider("pi", [{ text: "never", hang: true }]);
    const controller = new AbortController();
    const def = workflow("demo", "feature")
      .implement("impl", { agent: { provider: "pi" }, retries: 1 })
      .step("after", "custom", { prompt: "next", agent: { provider: "pi" }, dependsOn: ["impl"] })
      .build();
    const events: WorkflowEvent[] = [];
    setTimeout(() => controller.abort(), 30);
    const result = await runWorkflow(def, { signal: controller.signal, onEvent: (e) => events.push(e) });

    expect(result.status).toBe("canceled");
    const types = events.map((e) => e.type);
    expect(types).not.toContain("step.completed");
    expect(types).not.toContain("step.failed");
    expect(types).not.toContain("workflow.failed");
    expect(types.at(-1)).toBe("workflow.canceled");
    expect(Object.values(result.results).map((r: StepResult) => r.status)).toEqual(["skipped", "skipped"]);
  });

  it("kills a running test command", async () => {
    const def = workflow("demo", "feature").verify("tests", nodeCommand("setTimeout(() => {}, 60000)")).build();
    const controller = new AbortController();
    const events: WorkflowEvent[] = [];
    const started = Date.now();
    setTimeout(() => controller.abort(), 300);
    const result = await runWorkflow(def, { signal: controller.signal, onEvent: (e) => events.push(e) });

    expect(Date.now() - started).toBeLessThan(10_000);
    expect(result.status).toBe("canceled");
    expect(events.map((e) => e.type)).not.toContain("verify.result");
  });
});

describe("test commands", () => {
  it("run with stdin closed", async () => {
    // Waits for stdin to end: an open pipe would hang it forever.
    const command = nodeCommand("process.stdin.resume(); process.stdin.on('end', () => process.exit(0))");
    const result = await runWorkflow(workflow("demo", "x").verify("tests", command).build());
    expect(result.status).toBe("completed");
  });

  it("pass however much they print", async () => {
    const command = nodeCommand("process.stdout.write('x'.repeat(12 * 1024 * 1024))");
    const result = await runWorkflow(workflow("demo", "x").verify("tests", command, { retries: 0 }).build());
    expect(result.status).toBe("completed");
    expect(result.results["tests"]?.output.length).toBeLessThan(21_000);
  });

  it("stop at their timeout and count as failing", async () => {
    const command = nodeCommand("setTimeout(() => {}, 60000)");
    const def = workflow("demo", "x").verify("tests", command, { retries: 0, timeoutMs: 300 }).build();
    const result = await runWorkflow(def);
    expect(result.status).toBe("failed");
    expect(result.results["tests"]?.output).toMatch(/\[stopped after 300 ms without finishing\]$/);
  });

  it("keep a character whole when it arrives split across chunks", async () => {
    // ✓ is e2 9c 93 in UTF-8; its last byte comes in a later chunk.
    const command = nodeCommand(
      "process.stdout.write(Buffer.from([0xe2, 0x9c])); setTimeout(() => process.stdout.write(Buffer.from([0x93])), 100)",
    );
    const result = await runWorkflow(workflow("demo", "x").verify("tests", command, { retries: 0 }).build());
    expect(result.results["tests"]?.output).toMatch(/^✓/);
    expect(result.results["tests"]?.output).not.toContain("\uFFFD");
  });
});

describe("runWorkflow abort", () => {
  it("resolves only once the sessions it had open are closed", async () => {
    let closed = false;
    let started!: () => void;
    const turnStarted = new Promise<void>((resolve) => (started = resolve));
    class SlowCloseSession extends BaseSession {
      protected async sendNative(_input: unknown, _options: TurnOptions, _turnId: string): Promise<void> {
        started();
      }
      protected async respondNative(): Promise<void> {}
      protected async interruptNative(): Promise<void> {
        this.completeTurn({ stopReason: "interrupted" });
      }
      protected async closeNative(): Promise<void> {
        await new Promise((resolve) => setTimeout(resolve, 50));
        closed = true;
      }
      raw<T>(): T {
        return undefined as T;
      }
    }
    const adapter: ProviderAdapter = {
      id: "cursor",
      capabilities: { interrupt: "native" } as ProviderCapabilities,
      async detect() {
        return { provider: "cursor", installed: true, version: "fake", authenticated: true };
      },
      async createSession(options: SessionOptions) {
        return new SlowCloseSession("cursor", adapter.capabilities, options);
      },
    };
    registerAdapter("cursor", async () => adapter);
    const controller = new AbortController();
    const def = workflow("demo", "x").implement("impl", { agent: { provider: "cursor" }, retries: 0 }).build();

    const run = runWorkflow(def, { signal: controller.signal });
    await turnStarted;
    controller.abort();
    await run;

    expect(closed).toBe(true);
  });

  it("closes, unprompted, a session that finished starting after the abort", async () => {
    let prompted = false;
    let closed = false;
    let creating!: () => void;
    const createStarted = new Promise<void>((resolve) => (creating = resolve));
    class LateSession extends BaseSession {
      protected async sendNative(): Promise<void> {
        prompted = true;
        this.completeTurn();
      }
      protected async respondNative(): Promise<void> {}
      protected async interruptNative(): Promise<void> {}
      protected async closeNative(): Promise<void> {
        closed = true;
      }
      raw<T>(): T {
        return undefined as T;
      }
    }
    const adapter: ProviderAdapter = {
      id: "cursor",
      capabilities: { interrupt: "native" } as ProviderCapabilities,
      async detect() {
        return { provider: "cursor", installed: true, version: "fake", authenticated: true };
      },
      async createSession(options: SessionOptions) {
        creating();
        await new Promise((resolve) => setTimeout(resolve, 30));
        return new LateSession("cursor", adapter.capabilities, options);
      },
    };
    registerAdapter("cursor", async () => adapter);
    const controller = new AbortController();
    const def = workflow("demo", "x").implement("impl", { agent: { provider: "cursor" }, retries: 0 }).build();

    const run = runWorkflow(def, { signal: controller.signal });
    await createStarted;
    controller.abort();
    await run;

    expect(prompted).toBe(false);
    expect(closed).toBe(true);
  });

  it("starts no agent when the signal fired before the run began", async () => {
    let created = false;
    const adapter: ProviderAdapter = {
      id: "cursor",
      capabilities: { interrupt: "native" } as ProviderCapabilities,
      async detect() {
        return { provider: "cursor", installed: true, version: "fake", authenticated: true };
      },
      async createSession() {
        created = true;
        throw new Error("started after the abort");
      },
    };
    registerAdapter("cursor", async () => adapter);
    const controller = new AbortController();
    controller.abort();
    const def = workflow("demo", "x").implement("impl", { agent: { provider: "cursor" }, retries: 0 }).build();

    await runWorkflow(def, { signal: controller.signal });

    expect(created).toBe(false);
  });

  it("still closes an agent and finishes abort when interrupt() hangs", async () => {
    vi.useFakeTimers();
    try {
      let closed = false;
      let started!: () => void;
      const turnStarted = new Promise<void>((resolve) => (started = resolve));
      class HungInterruptSession extends BaseSession {
        protected async sendNative(): Promise<void> {
          started();
        }
        protected async respondNative(): Promise<void> {}
        protected async interruptNative(): Promise<void> {
          return new Promise(() => {});
        }
        protected async closeNative(): Promise<void> {
          closed = true;
        }
        raw<T>(): T {
          return undefined as T;
        }
      }
      const adapter: ProviderAdapter = {
        id: "cursor",
        capabilities: { interrupt: "native" } as ProviderCapabilities,
        async detect() {
          return { provider: "cursor", installed: true, version: "fake", authenticated: true };
        },
        async createSession(options: SessionOptions) {
          return new HungInterruptSession("cursor", adapter.capabilities, options);
        },
      };
      registerAdapter("cursor", async () => adapter);
      const controller = new AbortController();
      const def = workflow("demo", "x").implement("impl", { agent: { provider: "cursor" }, retries: 0 }).build();

      const run = runWorkflow(def, { signal: controller.signal });
      await turnStarted;
      controller.abort();
      await vi.advanceTimersByTimeAsync(3_000);
      const result = await run;

      expect(result.status).toBe("canceled");
      expect(closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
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
