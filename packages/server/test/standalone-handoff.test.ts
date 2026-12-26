import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { BaseSession, getAdapter, registerAdapter } from "@klein-kit/core";
import type { ProviderCapabilities, SessionOptions, TurnOptions, UserInput } from "@klein-kit/core";
import { connect } from "@klein-kit/client";
import { memorySessionStore, startServer } from "../src/index.js";
import { installFakeProvider } from "./fake-provider.js";
import { removeTestDirectory } from "./cleanup.js";

beforeAll(() => installFakeProvider());
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Unlike the echo fixture, this agent never copies a hidden prompt into its response. */
class Agent extends BaseSession {
  readonly prompts: { input: UserInput; options: TurnOptions }[] = [];
  stopped = false;
  constructor(capabilities: ProviderCapabilities, readonly settings: SessionOptions) {
    super("codex", capabilities, settings);
    // Some agents don't provide a resume id until later.
    this.emit({ type: "session.started", model: settings.model ?? "default" });
  }
  protected async sendNative(input: UserInput, options: TurnOptions): Promise<void> {
    this.prompts.push({ input, options });
    this.emit({ type: "message.completed", text: "Acknowledged" });
    this.completeTurn();
  }
  protected async respondNative(): Promise<void> {}
  protected async interruptNative(): Promise<void> {}
  protected async closeNative(): Promise<void> { this.stopped = true; }
  raw<T>(): T { throw new Error("unused"); }
}

async function setup(prepare?: (agent: Agent) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "klein-handoff-")));
  const extra = join(root, "extra");
  await mkdir(extra);
  cleanups.unshift(() => removeTestDirectory(root));
  const agents: Agent[] = [];
  const { capabilities } = await getAdapter("pi");
  const original = await getAdapter("codex");
  registerAdapter("codex", async () => ({
    id: "codex", capabilities,
    detect: async () => ({ provider: "codex", installed: true }),
    createSession: async (options) => {
      if (options.model === "broken") throw new Error("Launch failed");
      const agent = new Agent(options.model === "text" ? { ...capabilities, imageInput: "none" } : capabilities, options);
      agents.push(agent);
      await prepare?.(agent);
      return agent;
    },
  }));
  cleanups.push(async () => registerAdapter("codex", async () => original));
  const records = memorySessionStore();
  const projects = [{ name: "p", path: root }];
  const server = await startServer({ port: 0, projects: () => projects, sessionRecords: records });
  cleanups.push(() => server.close());
  const client = await connect(server.url, { token: server.token, pingIntervalMs: 0 });
  cleanups.push(() => client.close());
  const session = await client.createAgent({
    provider: "pi", cwd: root, additionalDirectories: [extra], permissionMode: "read-only",
    model: "first", reasoningEffort: "low",
  });
  await session.prompt("Initial request");
  const request = { sessionId: session.id, turnId: "handoff", input: "Continue", from: "pi", provider: "codex" } as const;
  return { projects, root, extra, server, agents, client, session, request, records };
}

describe("standalone context handoff", () => {
  it("preserves the thread, permissions, folders and new upload, keeping history out of snapshots", async () => {
    const { root, extra, server, agents, client, session, request, records } = await setup();
    const finished: string[] = [];
    session.on("turn.completed", (event) => finished.push(event.result.turnId));
    const { path } = await client.request("upload", { name: "notes.txt", data: "YWJj" });
    const input = [{ type: "text" as const, text: "Continue" }, { type: "file" as const, path }];
    const change = { ...request, model: "chosen", input, options: { model: "ignore", reasoningEffort: "high" as const } };
    await client.request("session.handoff", change);
    await expect.poll(() => finished).toEqual(["handoff"]);
    expect(await client.request("session.handoff", change)).toEqual({ turnId: "handoff", deduped: true });
    const agent = agents[0]!;
    expect(agent.settings).toMatchObject({
      cwd: root, additionalDirectories: [extra, dirname(path)], permissionMode: "read-only", model: "chosen",
    });
    expect(agent.settings).not.toHaveProperty("resume");
    expect(agent.settings).not.toHaveProperty("reasoningEffort");
    expect(agent.prompts).toEqual([{
      input: [{ type: "text", text: expect.stringMatching(/User: Initial request.*Assistant: echo: Initial request.*Continue$/s) }, input[1]],
      options: { turnId: "handoff", reasoningEffort: "high" },
    }]);
    expect(session.provider).toBe("codex");
    expect(session.permissionMode).toBe("read-only");
    expect(session.model).toBe("chosen");
    expect(session.nativeSessionId).toBeUndefined();
    await session.prompt("Next", { turnId: "second" });
    expect(finished).toEqual(["handoff", "second"]);
    expect(agent.prompts[1]?.input).toBe("Next");
    const { snapshot } = await client.request("session.attach", { sessionId: session.id });
    expect(snapshot.settledTurns.map((turn) => turn.input)).toEqual(["Initial request", input, "Next"]);
    expect(snapshot.settledTurns[1]?.handoff).toEqual({ from: "pi", to: "codex" });
    expect(JSON.stringify(snapshot)).not.toContain("Context handoff from the previous provider");
    expect(server.sessions()).toMatchObject([{ sessionId: session.id, provider: "codex", title: "Initial request" }]);
    expect(records.load()).toMatchObject([{ sessionId: session.id, provider: "codex", additionalDirectories: [extra] }]);
    expect(records.load()[0]).not.toHaveProperty("nativeSessionId");
  });

  it("keeps the old session on startup, unsupported attachment and first prompt failures", async () => {
    const { client, session, agents, request } = await setup(async (agent) => {
      if (agent.settings.model === "closed") await agent.close();
    });
    await expect(client.request("session.handoff", { ...request, model: "broken" })).rejects.toThrow("Launch failed");
    await expect(client.request("session.handoff", {
      ...request, model: "text", input: [{ type: "image", path: "/tmp/photo.jpg" }],
    })).rejects.toThrow(/attachments/);
    await expect(client.request("session.handoff", { ...request, model: "closed" })).rejects.toThrow(/closed/);
    expect(agents.map((agent) => agent.stopped)).toEqual([true, true]);
    expect((await session.prompt("Still here")).text).toBe("echo: Still here");
  });

  it("rechecks project policy before launching", async () => {
    const { client, session, projects, agents, request } = await setup();
    projects.length = 0;
    await expect(client.request("session.handoff", request)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(agents).toHaveLength(0);
    expect((await session.prompt("Still here")).text).toBe("echo: Still here");
  });

  it("disposes the new agent if the user closed the thread during startup", async () => {
    let finish!: () => void;
    const ready = new Promise<void>((resolve) => { finish = resolve; });
    const { client, session, agents, request } = await setup(() => ready);
    const pending = client.request("session.handoff", request);
    await expect.poll(() => agents.length).toBe(1);
    await session.close();
    finish();
    await expect(pending).rejects.toThrow(/changed/);
    expect(agents[0]?.stopped).toBe(true);
    expect(agents[0]?.prompts).toEqual([]);
  });
});
