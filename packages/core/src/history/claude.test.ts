import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentEvent } from "../types/events.js";
import { activeConversation, listClaudeSessions, readClaudeSession } from "./claude.js";
import type { HistoryStep } from "./types.js";

const SESSION = "11111111-2222-3333-4444-555555555555";
let root: string;

afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A projects folder with one session file written from `lines`. */
function session(lines: object[], extra: (dir: string) => void = () => undefined): string {
  root = mkdtempSync(join(tmpdir(), "claude-history-"));
  const project = join(root, "-tmp-project");
  mkdirSync(project, { recursive: true });
  const path = join(project, `${SESSION}.jsonl`);
  writeFileSync(path, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  extra(join(project, SESSION));
  return path;
}

let clock = Date.parse("2026-10-01T10:00:00Z");
const at = (seconds = 1) => new Date((clock += seconds * 1000)).toISOString();
const base = { sessionId: SESSION, cwd: "/tmp", isSidechain: false };

function user(uuid: string, parentUuid: string | null, content: unknown, extra: object = {}) {
  return { ...base, cwd: "/tmp", type: "user", uuid, parentUuid, timestamp: at(), message: { role: "user", content }, ...extra };
}

function assistant(uuid: string, parentUuid: string, id: string, content: unknown[], extra: object = {}) {
  return { ...base, cwd: "/tmp", type: "assistant", uuid, parentUuid, timestamp: at(), message: { id, role: "assistant", model: "claude-opus-5-5", content }, ...extra };
}

function result(uuid: string, parentUuid: string, toolUseId: string, content: unknown, toolUseResult?: unknown, extra: object = {}) {
  return user(uuid, parentUuid, [{ type: "tool_result", tool_use_id: toolUseId, content }], {
    ...(toolUseResult !== undefined ? { toolUseResult } : {}),
    ...extra,
  });
}

const events = (steps: HistoryStep[]): AgentEvent[] => steps.flatMap((step) => (step.type === "event" ? [step.event] : []));
const prompts = (steps: HistoryStep[]) => steps.filter((step) => step.type === "prompt").map((step) => step.type === "prompt" && step.text);

describe("reading Claude Code sessions", () => {
  it("replays prompts, replies and tool calls as the live stream would, with the turn's end", async () => {
    let ended = "";
    const path = session([
      user("u1", null, "Fix the build", { origin: { kind: "human" } }),
      assistant("a1", "u1", "m1", [{ type: "thinking", thinking: "look" }]),
      assistant("a2", "a1", "m1", [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "make" } }]),
      result("r1", "a2", "t1", "ok", { stdout: "ok", stderr: "" }),
      assistant("a3", "r1", "m2", [{ type: "text", text: "Fixed." }]),
      { ...base, type: "system", subtype: "turn_duration", uuid: "s1", parentUuid: "a3", timestamp: (ended = at(5)) },
      { type: "ai-title", aiTitle: "Fix the build", sessionId: SESSION },
    ]);
    const history = await readClaudeSession(path);
    expect(history.nativeSessionId).toBe(SESSION);
    expect(history.title).toBe("Fix the build");
    expect(history.model).toBe("claude-opus-5-5");
    const types = events(history.steps).map((event) => event.type);
    expect(types).toEqual([
      "turn.started", "reasoning.completed", "tool.started", "tool.output", "tool.completed", "message.completed", "turn.completed",
    ]);
    const completed = events(history.steps).at(-1) as Extract<AgentEvent, { type: "turn.completed" }>;
    expect(completed.result.text).toBe("Fixed.");
    // The turn ended when Claude Code said it did, not at its last reply.
    expect(completed.timestamp).toBe(Date.parse(ended));
    expect(events(history.steps).every((event) => event.turnId === completed.turnId)).toBe(true);
  });

  it("follows the branch that leads to the latest message, keeping parallel calls and crossing compactions", () => {
    const entries = [
      user("u1", null, "first"),
      assistant("a1", "u1", "m1", [{ type: "text", text: "old answer" }]),
      // Rewound: the prompt was edited and sent again from u1's parent.
      user("u2", null, "first, edited"),
      assistant("a2", "u2", "m2", [{ type: "tool_use", id: "p1", name: "Read", input: {} }]),
      assistant("a3", "a2", "m2", [{ type: "tool_use", id: "p2", name: "Read", input: {} }]),
      result("r1", "a2", "p1", "one"),
      result("r2", "a3", "p2", "two"),
      { ...base, type: "system", subtype: "compact_boundary", uuid: "c1", parentUuid: null, logicalParentUuid: "r2" },
      user("u3", "c1", "summary", { isCompactSummary: true }),
      assistant("a4", "u3", "m3", [{ type: "text", text: "done" }]),
    ];
    const kept = activeConversation(entries).map((entry) => entry["uuid"]);
    expect(kept).toEqual(["u2", "a2", "a3", "r1", "r2", "c1", "u3", "a4"]);
  });

  it("keeps the slash commands the agent answered and drops the ones Claude Code ran itself", async () => {
    const path = session([
      user("u1", null, "<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args></command-args>"),
      user("u2", "u1", "<local-command-stdout>Set model to Opus</local-command-stdout>"),
      user("u3", "u2", "<command-name>/review</command-name>\n<command-message>review</command-message>\n<command-args>the diff</command-args>"),
      user("u4", "u3", "Review instructions…", { isMeta: true }),
      assistant("a1", "u4", "m1", [{ type: "text", text: "Looks good." }]),
    ]);
    expect(prompts((await readClaudeSession(path)).steps)).toEqual(["/review the diff"]);
  });

  it("marks interrupted turns, takes queued messages as steering, and fails a turn that ended on an error reply", async () => {
    const path = session([
      user("u1", null, "one"),
      assistant("a1", "u1", "m1", [{ type: "text", text: "working" }]),
      { ...base, type: "attachment", uuid: "q1", parentUuid: "a1", timestamp: at(), attachment: { type: "queued_command", commandMode: "prompt", prompt: "also this" } },
      user("u2", "q1", [{ type: "text", text: "[Request interrupted by user]" }]),
      user("u3", "u2", "two"),
      assistant("a2", "u3", "m2", [{ type: "text", text: "API Error: Rate limit reached" }], { error: "rate_limit", isApiErrorMessage: true }),
    ]);
    const { steps } = await readClaudeSession(path);
    expect(steps.filter((step) => step.type === "steer").map((step) => step.type === "steer" && step.text)).toEqual(["also this"]);
    const ends = events(steps).filter((event) => event.type === "turn.completed" || event.type === "turn.failed");
    expect(ends.map((event) => (event.type === "turn.completed" ? event.result.stopReason : event.error))).toEqual([
      "interrupted",
      { message: "API Error: Rate limit reached", code: "rate_limit" },
    ]);
  });

  it("nests a subagent's own transcript under its card, and settles a background task when it reports back", async () => {
    const path = session(
      [
        user("u1", null, "Explore"),
        assistant("a1", "u1", "m1", [{ type: "tool_use", id: "agent1", name: "Agent", input: { description: "Map it", subagent_type: "Explore", prompt: "go" } }]),
        result("r1", "a1", "agent1", [{ type: "text", text: "Mapped." }], { agentId: "abc", status: "completed" }),
        assistant("a2", "r1", "m2", [{ type: "tool_use", id: "bg1", name: "Bash", input: { command: "sleep 9", description: "Wait", run_in_background: true } }]),
        result("r2", "a2", "bg1", "Command running in background", { stdout: "", stderr: "", backgroundTaskId: "task9" }),
        assistant("a3", "r2", "m3", [{ type: "text", text: "Started." }]),
        user("u2", "a3", "<task-notification>\n<task-id>task9</task-id>\n<tool-use-id>bg1</tool-use-id>\n<status>completed</status>\n<summary>Wait finished</summary>\n</task-notification>", { origin: { kind: "task-notification" } }),
      ],
      (dir) => {
        mkdirSync(join(dir, "subagents"), { recursive: true });
        writeFileSync(join(dir, "subagents", "agent-abc.meta.json"), JSON.stringify({ toolUseId: "agent1" }));
        writeFileSync(
          join(dir, "subagents", "agent-abc.jsonl"),
          [
            user("s1", null, "go", { isSidechain: true, agentId: "abc" }),
            assistant("s2", "s1", "sm1", [{ type: "tool_use", id: "inner", name: "Grep", input: { pattern: "x" } }], { isSidechain: true, agentId: "abc" }),
            result("s3", "s2", "inner", "found", undefined, { isSidechain: true, agentId: "abc" }),
          ].map((line) => JSON.stringify(line)).join("\n"),
        );
      },
    );
    const all = events((await readClaudeSession(path)).steps);
    expect(all.find((event) => event.type === "tool.started" && event.tool.id === "inner")?.subagentId).toBe("agent1");
    expect(all.filter((event) => event.type === "subagent.completed").map((event) => event.type === "subagent.completed" && [event.subagent.id, event.outcome])).toEqual([
      ["agent1", "success"],
      ["bg1", "success"],
    ]);
    const shell = all.find((event) => event.type === "subagent.started" && event.subagent.id === "bg1");
    expect(shell?.type === "subagent.started" && shell.subagent.kind).toBe("shell");
  });

  it("shows a long foreground command as the task Claude Code made of it, and a quick one as a plain call", async () => {
    const path = session([
      user("u1", null, "build"),
      assistant("a1", "u1", "m1", [{ type: "tool_use", id: "slow", name: "Bash", input: { command: "make", description: "Build it" } }]),
      { ...result("r1", "a1", "slow", "built", { stdout: "built", stderr: "" }), timestamp: at(8) },
      assistant("a2", "r1", "m2", [{ type: "tool_use", id: "quick", name: "Bash", input: { command: "ls" } }]),
      result("r2", "a2", "quick", "a b", { stdout: "a b", stderr: "" }),
    ]);
    const cards = events((await readClaudeSession(path)).steps).filter((event) => event.type === "subagent.started");
    expect(cards.map((event) => event.type === "subagent.started" && [event.subagent.id, event.subagent.task])).toEqual([["slow", "Build it"]]);
  });

  it("puts back the approval and question cards the user answered", async () => {
    const path = session([
      user("u1", null, "go"),
      assistant("a1", "u1", "m1", [{ type: "tool_use", id: "q1", name: "AskUserQuestion", input: { questions: [{ question: "Which?", options: [{ label: "A" }, { label: "B" }] }] } }]),
      result("r1", "a1", "q1", "answered", { questions: [], answers: { "Which?": "B" } }),
      assistant("a2", "r1", "m2", [{ type: "tool_use", id: "b1", name: "Bash", input: { command: "rm x" } }]),
      result("r2", "a2", "b1", "", { stdout: "", stderr: "" }, { permissionDecision: { decision: "accept", source: "user_temporary" } }),
    ]);
    const all = events((await readClaudeSession(path)).steps);
    const asked = all.filter((event) => event.type === "permission.requested").map((event) => event.type === "permission.requested" && event.request.kind);
    expect(asked).toEqual(["question", "shell"]);
    const answered = all.filter((event) => event.type === "permission.resolved");
    expect(answered.map((event) => event.type === "permission.resolved" && [event.behavior, event.answers])).toEqual([
      ["allow", { "Which?": ["B"] }],
      ["allow", undefined],
    ]);
  });

  it("draws a Write's diff against the file as it was, from the saved result", async () => {
    const path = session([
      user("u1", null, "edit"),
      assistant("a1", "u1", "m1", [{ type: "tool_use", id: "w1", name: "Write", input: { file_path: "/tmp/never-there/a.txt", content: "new\n" } }]),
      result("r1", "a1", "w1", "ok", { type: "update", filePath: "/tmp/never-there/a.txt", content: "new\n", originalFile: "old\n", structuredPatch: [] }),
    ]);
    const changed = events((await readClaudeSession(path)).steps).find((event) => event.type === "file.changed");
    expect(changed?.type === "file.changed" && changed.changes[0]).toMatchObject({ kind: "modify", diff: expect.stringContaining("-old\n+new") });
  });

  it("lists sessions with their folder, title and first prompt, leaving out ones without a prompt", async () => {
    session([
      user("u1", null, [{ type: "text", text: "Hello\nthere" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }]),
      { type: "custom-title", customTitle: "Greeting", sessionId: SESSION },
    ]);
    writeFileSync(join(root, "-tmp-project", "99999999-2222-3333-4444-555555555555.jsonl"), JSON.stringify({ type: "summary", summary: "x" }) + "\n");
    const listed = await listClaudeSessions({ dir: root });
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ provider: "claude", nativeSessionId: SESSION, cwd: "/tmp", title: "Greeting", preview: "Hello there" });
  });
});
