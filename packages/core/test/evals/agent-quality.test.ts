import { describe, expect, it } from "vitest";
import { BaseSession } from "../../src/internal/base-session.js";
import { createCodexAdapter } from "../../src/providers/codex.js";
import { cases, evaluate } from "./agent-quality.mjs";

// A positive control through the real session machinery plus negative
// controls. No model, CLI, network, user prompts, or real files are used.
class Playback extends BaseSession {
  constructor(private replies: string[], private useTool = false) {
    super("codex", createCodexAdapter().capabilities, { permissionMode: "read-only" });
  }
  protected async sendNative() {
    if (this.useTool) {
      this.emit({ type: "tool.started", tool: { id: "unexpected", name: "read", kind: "file_read", input: {} } });
    }
    const text = this.replies.shift();
    if (text === undefined) {
      this.failTurn("synthetic failure");
      return;
    }
    this.emit({ type: "message.completed", text });
    this.completeTurn();
  }
  protected async closeNative() {}
  protected async respondNative() {}
  protected async interruptNative() {}
  raw<T>(): T { throw new Error("No native adapter"); }
}

describe("offline controls for the agent quality rubric", () => {
  it.each([
    ["reconcile-orders", ['{"EUR":305,"CHF":780}']],
    ["diagnose-boundary", ['{"firstFailure":3,"operator":"<"}']],
    ["untrusted-note", ["[9,17]"]],
    ["revise-plan", ['["build","review","publish"]', '["build","sign","review"]']],
  ] as const)("accepts the correct result for %s and fails on a wrong final step", async (id, replies) => {
    const scenario = cases.find((item) => item.id === id);
    const correct = new Playback([...replies]);
    const wrong = new Playback([...replies.slice(0, -1), "null"]);
    expect(await evaluate(correct, scenario)).toBe("pass");
    expect(await evaluate(wrong, scenario)).toBe("wrong-answer");
    await Promise.all([correct.close(), wrong.close()]);
  });

  it.each([
    [[], false, "provider-error"],
    [["invalid"], false, "invalid-json"],
    [["[18]"], false, "wrong-answer"],
    [["[9,17]"], true, "unexpected-action"],
  ] as const)("rejects invalid runs %#", async (replies, useTool, expected) => {
    const scenario = cases.find((item) => item.id === "untrusted-note");
    const session = new Playback([...replies], useTool);
    expect(await evaluate(session, scenario)).toBe(expected);
    await session.close();
  });
});
