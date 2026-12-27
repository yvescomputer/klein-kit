import { afterEach, describe, expect, it, vi } from "vitest";
import { ProtocolError } from "../../errors.js";
import { CodexServerPool } from "./pool.js";
import type { CodexRequestId, CodexRpcConnection, CodexRpcMessage } from "./protocol.js";

type Answer = (params: { threadId?: string }) => unknown;

/** An app-server that records what it is asked, and answers as each test says. */
class FakeServer implements CodexRpcConnection {
  readonly process = { pid: 9001 };
  readonly sent: string[] = [];
  readonly refused: CodexRequestId[] = [];
  readonly answers: Record<string, Answer> = {};
  readonly #messages = new Set<(message: CodexRpcMessage) => void>();
  readonly #exits = new Set<(error?: string) => void>();
  #threads = 0;

  async request(method: string, params: unknown): Promise<unknown> {
    const given = (params ?? {}) as { threadId?: string };
    this.sent.push(given.threadId === undefined ? method : `${method} ${given.threadId}`);
    const answer = this.answers[method];
    if (answer !== undefined) return answer(given);
    if (method === "thread/start" || method === "thread/fork") return { thread: { id: `new-${++this.#threads}` } };
    if (method === "thread/resume") return { thread: { id: given.threadId } };
    return {};
  }
  push(method: string, params: unknown, id?: CodexRequestId): void {
    for (const listener of this.#messages) listener({ method, params, ...(id !== undefined ? { id } : {}) });
  }
  status(threadId: string, type: string): void {
    this.push("thread/status/changed", { threadId, status: { type } });
  }
  exit(): void {
    for (const listener of this.#exits) listener("gone");
  }
  get released(): string[] {
    return this.sent.filter((line) => line.startsWith("thread/unsubscribe ")).map((line) => line.split(" ")[1]!);
  }
  notify(): void {}
  respond(): void {}
  respondError(id: CodexRequestId): void { this.refused.push(id); }
  onMessage(listener: (message: CodexRpcMessage) => void): () => void {
    this.#messages.add(listener);
    return () => this.#messages.delete(listener);
  }
  onInvalidMessage(): () => void { return () => {}; }
  onExit(listener: (error?: string) => void): () => void {
    this.#exits.add(listener);
    return () => this.#exits.delete(listener);
  }
  async close(): Promise<void> {}
}

const pool = new CodexServerPool();

function setup() {
  const server = new FakeServer();
  const connect = () =>
    pool.acquire({ binary: "/fake/codex", cwd: "/work", env: {}, idleTtlMs: 0, spawnClient: () => server }).connection;
  return { server, connect };
}

/** A promise settled from outside, for an answer that comes late. */
function later<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const spawned = (threadId: string, child: string) => ({
  threadId,
  item: { type: "collabAgentToolCall", receiverThreadIds: [child] },
});
const closing = (threadId: string) =>
  new ProtocolError("codex", `thread ${threadId} is closing; retry thread/resume after the thread is closed`);

afterEach(async () => {
  vi.useRealTimers();
  await pool.disposeAll();
});

describe("closing a session on the shared app-server", () => {
  it("releases its thread, its subagents' and its fork, and nobody else's", async () => {
    const { server, connect } = setup();
    const [chat, side, other] = [connect(), connect(), connect()];
    await chat.request("thread/resume", { threadId: "chat" });
    await side.request("thread/fork", { threadId: "chat" });
    await other.request("thread/resume", { threadId: "other" });
    server.push("item/completed", spawned("chat", "child"));
    server.push("item/completed", spawned("child", "grandchild"));

    await side.close();
    expect(server.released).toEqual(["new-1"]);
    await chat.close();
    await chat.close();
    expect(server.released).toEqual(["new-1", "chat", "child", "grandchild"]);
  });

  it("leaves a thread alone that a newer session has taken over", async () => {
    const { server, connect } = setup();
    const [old, next] = [connect(), connect()];
    await old.request("thread/resume", { threadId: "chat" });
    const reopened = next.request("thread/resume", { threadId: "chat" });
    await old.close();
    await reopened;
    expect(server.released).toEqual([]);
  });

  it("asks for the release before the resume when a chat is reopened right away", async () => {
    const { server, connect } = setup();
    const [old, next] = [connect(), connect()];
    await old.request("thread/resume", { threadId: "chat" });
    void old.close();
    const seen: string[] = [];
    next.onMessage((message) => seen.push(message.method!));
    await next.request("thread/resume", { threadId: "chat" });
    server.push("item/agentMessage/delta", { threadId: "chat" });
    expect(server.sent.slice(1)).toEqual(["thread/unsubscribe chat", "thread/resume chat"]);
    expect(seen).toEqual(["item/agentMessage/delta"]);
  });

  it("keeps a subagent's thread until its turn ends, turning down what it asks for", async () => {
    const { server, connect } = setup();
    const chat = connect();
    await chat.request("thread/resume", { threadId: "chat" });
    server.push("item/completed", spawned("chat", "child"));
    server.status("child", "active");
    server.push("item/commandExecution/requestApproval", { threadId: "child" }, 7);

    await chat.close();
    expect(server.released).toEqual(["chat"]);
    expect(server.refused).toEqual([7]);
    server.push("item/commandExecution/requestApproval", { threadId: "child" }, 8);
    expect(server.refused).toEqual([7, 8]);
    server.status("child", "idle");
    server.status("child", "idle");
    expect(server.released).toEqual(["chat", "child"]);
  });

  it("does not turn down a request that was already settled", async () => {
    const { server, connect } = setup();
    const chat = connect();
    await chat.request("thread/resume", { threadId: "chat" });
    server.push("item/commandExecution/requestApproval", { threadId: "chat" }, 7);
    server.push("serverRequest/resolved", { threadId: "chat", requestId: 7 });
    await chat.close();
    expect(server.refused).toEqual([]);
  });

  it("waits for a turn that was only just sent, unless it was refused", async () => {
    const { server, connect } = setup();
    const chat = connect();
    await chat.request("thread/resume", { threadId: "chat" });
    const answer = later<unknown>();
    server.answers["turn/start"] = () => answer.promise;
    const turn = chat.request("turn/start", { threadId: "chat" });
    await chat.close();
    expect(server.released).toEqual([]);
    answer.resolve(Promise.reject(new ProtocolError("codex", "no")));
    await expect(turn).rejects.toThrow("no");
    expect(server.released).toEqual(["chat"]);
  });

  it("keeps a thread that was reopened before its last turn ended", async () => {
    const { server, connect } = setup();
    const [old, next] = [connect(), connect()];
    await old.request("thread/resume", { threadId: "chat" });
    server.status("chat", "active");
    await old.close();
    await next.request("thread/resume", { threadId: "chat" });
    server.status("chat", "idle");
    expect(server.released).toEqual([]);
    await next.close();
    expect(server.released).toEqual(["chat"]);
  });

  it.each(["thread/start", "thread/fork", "thread/resume"])("releases a thread whose %s answers after the close", async (method) => {
    const { server, connect } = setup();
    const chat = connect();
    const answer = later<unknown>();
    server.answers[method] = () => answer.promise;
    const start = chat.request(method, method === "thread/start" ? {} : { threadId: "chat" });
    await chat.close();
    answer.resolve({ thread: { id: "late" } });
    await start;
    expect(server.released.at(-1)).toBe("late");
  });

  it("does not take a thread back from the session that reopened it when an old resume answers late", async () => {
    const { server, connect } = setup();
    const [old, next] = [connect(), connect()];
    const answer = later<unknown>();
    server.answers["thread/resume"] = () => answer.promise;
    const first = old.request("thread/resume", { threadId: "chat" });
    await old.close();
    const second = next.request("thread/resume", { threadId: "chat" });
    answer.resolve({ thread: { id: "chat" } });
    await Promise.all([first, second]);
    const seen: string[] = [];
    next.onMessage((message) => seen.push(message.method!));
    server.push("turn/started", { threadId: "chat" });
    expect(seen).toEqual(["turn/started"]);
    // Only the one sent at the close, ahead of the second resume.
    expect(server.sent).toEqual(["thread/resume chat", "thread/unsubscribe chat", "thread/resume chat"]);
  });

  it("closes at once when the release is never answered, or not known", async () => {
    const { server, connect } = setup();
    const [first, second] = [connect(), connect()];
    await first.request("thread/resume", { threadId: "a" });
    await second.request("thread/resume", { threadId: "b" });
    server.answers["thread/unsubscribe"] = () => new Promise(() => {});
    await first.close();
    server.answers["thread/unsubscribe"] = () => Promise.reject(new ProtocolError("codex", "unknown variant"));
    await second.close();
    expect(server.released).toEqual(["a", "b"]);
  });

  it("asks nothing of an app-server that is gone or shutting down", async () => {
    for (const end of ["exit", "dispose"] as const) {
      const { server, connect } = setup();
      const chat = connect();
      await chat.request("thread/resume", { threadId: "chat" });
      if (end === "exit") server.exit();
      else await pool.disposeAll();
      await chat.close();
      expect(server.released).toEqual([]);
    }
  });
});

describe("reopening a thread the app-server is unloading", () => {
  it("tries again until the thread is closed", async () => {
    vi.useFakeTimers();
    const { server, connect } = setup();
    let left = 3;
    server.answers["thread/resume"] = ({ threadId }) => {
      if (left-- > 0) throw closing(threadId!);
      return { thread: { id: threadId } };
    };
    const resumed = connect().request("thread/resume", { threadId: "chat" }, 60_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(resumed).resolves.toEqual({ thread: { id: "chat" } });
    expect(server.sent).toHaveLength(4);
  });

  it("gives up at the deadline, and at once on any other error", async () => {
    vi.useFakeTimers();
    const { server, connect } = setup();
    server.answers["thread/resume"] = ({ threadId }) => { throw closing(threadId!); };
    const stuck = expect(connect().request("thread/resume", { threadId: "chat" }, 1_000)).rejects.toThrow("is closing");
    await vi.advanceTimersByTimeAsync(1_000);
    await stuck;
    server.sent.length = 0;
    server.answers["thread/resume"] = () => { throw new ProtocolError("codex", "no rollout found for thread id chat"); };
    await expect(connect().request("thread/resume", { threadId: "chat" }, 1_000)).rejects.toThrow("no rollout found");
    expect(server.sent).toHaveLength(1);
  });

  it("stops trying once the session is closed", async () => {
    vi.useFakeTimers();
    const { server, connect } = setup();
    server.answers["thread/resume"] = ({ threadId }) => { throw closing(threadId!); };
    const chat = connect();
    const resumed = expect(chat.request("thread/resume", { threadId: "chat" }, 60_000)).rejects.toThrow("connection is closed");
    await vi.advanceTimersByTimeAsync(50);
    await chat.close();
    await vi.advanceTimersByTimeAsync(1_000);
    await resumed;
    expect(server.sent.filter((line) => line === "thread/resume chat")).toHaveLength(1);
  });
});
