import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BaseSession, registerAdapter } from "@klein-kit/core";
import type {
  PermissionRequest,
  PermissionResponse,
  ProviderAdapter,
  ProviderCapabilities,
  SessionOptions,
  TurnOptions,
  UserInput,
} from "@klein-kit/core";
import { useAgentSession } from "../src/useAgentSession.js";
import { useProviders } from "../src/useProviders.js";
import type { SessionConnector } from "../src/connector.js";

const capabilities: ProviderCapabilities = {
  modelDiscovery: "none",
  checklist: "native", permissionCallback: "native", permissionModes: "native",
  resume: "native", subagents: "none", reasoningControls: "none", usage: "native",
  reasoningStream: "native", interrupt: "native", mcp: "none", midSessionModelChange: "none",
};

let current: FakeSession | undefined;

class FakeSession extends BaseSession {
  sent: string[] = [];
  responded: PermissionResponse[] = [];

  constructor(options: SessionOptions) {
    super("pi", capabilities, options);
    current = this;
  }

  protected async sendNative(input: UserInput, _o: TurnOptions, turnId: string): Promise<void> {
    this.sent.push(input as string);
    await Promise.resolve();
    this.emit({ type: "message.delta", text: "he", turnId });
    this.emit({ type: "message.delta", text: "llo", turnId });
  }

  protected async respondNative(_r: PermissionRequest, response: PermissionResponse): Promise<void> {
    this.responded.push(response);
  }
  protected async interruptNative(): Promise<void> {}
  protected async closeNative(): Promise<void> {}
  raw<T>(): T { return undefined as T; }

  // Test drivers for backend-originated events.
  emitTool(turnId: string): void {
    this.emit({
      type: "tool.started",
      tool: { id: "t1", name: "Bash", kind: "shell", input: { command: "ls" } },
      turnId,
    });
    this.emit({ type: "tool.output", toolId: "t1", chunk: "a.ts\n", turnId });
    this.emit({ type: "tool.completed", toolId: "t1", outcome: "success", turnId });
  }
  ask(): void {
    this.emit({
      type: "permission.requested",
      request: { id: "p1", kind: "shell", title: "run ls", command: "ls" },
    });
  }
  finish(turnId: string): void {
    this.emit({ type: "message.completed", text: "hello", turnId });
    this.completeTurn();
  }
}

registerAdapter("pi", async () => ({
  id: "pi",
  capabilities,
  async detect() {
    return { provider: "pi", installed: true, version: "fake", authenticated: true };
  },
  async createSession(options) {
    return new FakeSession(options);
  },
} satisfies ProviderAdapter));

afterEach(() => {
  cleanup();
  current = undefined;
  vi.restoreAllMocks();
});

describe("useAgentSession", () => {
  it("streams a turn into messages and settles on completion", async () => {
    const { result } = renderHook(() => useAgentSession({ provider: "pi" }));
    await waitFor(() => expect(result.current.ready).toBe(true));

    let turnId: string | undefined;
    act(() => {
      turnId = result.current.send("hi");
    });
    await waitFor(() => expect(result.current.messages).toHaveLength(2));

    expect(result.current.messages[0]).toMatchObject({ role: "user", text: "hi" });
    await waitFor(() =>
      expect(result.current.messages[1]).toMatchObject({
        role: "assistant",
        text: "hello",
        streaming: true,
      }),
    );
    expect(result.current.status).toBe("streaming");
    expect(current?.sent).toEqual(["hi"]);

    act(() => current?.finish(turnId as string));
    await waitFor(() => expect(result.current.status).toBe("idle"));
    expect(result.current.messages[1]?.streaming).toBe(false);
  });

  it("collects tool runs with streamed output under the assistant message", async () => {
    const { result } = renderHook(() => useAgentSession({ provider: "pi" }));
    await waitFor(() => expect(result.current.ready).toBe(true));

    let turnId: string | undefined;
    act(() => {
      turnId = result.current.send("run it");
    });
    await waitFor(() => expect(result.current.status).toBe("streaming"));
    act(() => current?.emitTool(turnId as string));

    await waitFor(() => {
      const tools = result.current.messages.flatMap((m) => m.tools);
      expect(tools).toHaveLength(1);
      expect(tools[0]).toMatchObject({ name: "Bash", status: "success", output: "a.ts\n" });
    });
  });

  it("surfaces permission requests and resolves them via respond()", async () => {
    const { result } = renderHook(() => useAgentSession({ provider: "pi", permissionMode: "ask" }));
    await waitFor(() => expect(result.current.ready).toBe(true));

    act(() => current?.ask());
    await waitFor(() => expect(result.current.permissions).toHaveLength(1));
    expect(result.current.permissions[0]).toMatchObject({ kind: "shell", command: "ls" });

    act(() => result.current.respond("p1", { behavior: "allow" }));
    await waitFor(() => expect(result.current.permissions).toHaveLength(0));
    expect(current?.responded[0]).toMatchObject({ behavior: "allow" });
  });

  it("prefers a code handler over UI prompting when one is given", async () => {
    const onPermissionRequest = vi.fn(() => ({ behavior: "deny" as const, message: "no" }));
    const { result } = renderHook(() =>
      useAgentSession({ provider: "pi", permissionMode: "ask", onPermissionRequest }),
    );
    await waitFor(() => expect(result.current.ready).toBe(true));

    act(() => current?.ask());
    await waitFor(() => expect(onPermissionRequest).toHaveBeenCalledOnce());
    expect(result.current.permissions).toHaveLength(0);
  });

  it("marks a second prompt as queued while a turn is streaming", async () => {
    const { result } = renderHook(() => useAgentSession({ provider: "pi" }));
    await waitFor(() => expect(result.current.ready).toBe(true));

    act(() => {
      result.current.send("one");
      result.current.send("two");
    });
    await waitFor(() => expect(result.current.queued).toHaveLength(1));
    expect(result.current.queued[0]?.text).toBe("two");
  });

  it("closes the session on unmount", async () => {
    const { result, unmount } = renderHook(() => useAgentSession({ provider: "pi" }));
    await waitFor(() => expect(result.current.ready).toBe(true));
    const session = current as FakeSession;
    const close = vi.spyOn(session, "close");
    unmount();
    expect(close).toHaveBeenCalled();
  });

  it("does not create a session while disabled", async () => {
    const { result } = renderHook(() => useAgentSession({ provider: "pi", enabled: false }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(result.current.ready).toBe(false);
    expect(result.current.send("hi")).toBeUndefined();
  });
});

describe("useProviders", () => {
  it("reports detection results and filters the available ones", async () => {
    const { result } = renderHook(() => useProviders(["pi"]));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.providers[0]).toMatchObject({ provider: "pi", installed: true });
    expect(result.current.available).toHaveLength(1);
  });

  it("probes through a connector when one is given", async () => {
    const connector: SessionConnector = {
      createAgent: async () => {
        throw new Error("unused");
      },
      resumeSession: async () => {
        throw new Error("unused");
      },
      detect: async () => [
        { provider: "codex", installed: true, version: "9.9.9", authenticated: true },
      ],
    };
    const { result } = renderHook(() => useProviders(undefined, connector));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.providers).toEqual([
      { provider: "codex", installed: true, version: "9.9.9", authenticated: true },
    ]);
  });
});

describe("useAgentSession with a connector", () => {
  it("creates sessions through the connector instead of core", async () => {
    const created: string[] = [];
    const connector: SessionConnector = {
      createAgent: async (options) => {
        created.push(options.provider);
        return new FakeSession(options);
      },
      resumeSession: async () => {
        throw new Error("unused");
      },
    };
    const { result } = renderHook(() => useAgentSession({ provider: "pi", connector }));
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(created).toEqual(["pi"]);

    let turnId: string | undefined;
    act(() => {
      turnId = result.current.send("hi");
    });
    await waitFor(() => expect(result.current.messages).toHaveLength(2));
    act(() => current?.finish(turnId as string));
    await waitFor(() => expect(result.current.status).toBe("idle"));
    expect(result.current.messages[1]).toMatchObject({ role: "assistant", text: "hello" });
  });

  it("restarts the session when the connector changes", async () => {
    const makeConnector = (tag: string, log: string[]): SessionConnector => ({
      createAgent: async (options) => {
        log.push(tag);
        return new FakeSession(options);
      },
      resumeSession: async () => {
        throw new Error("unused");
      },
    });
    const log: string[] = [];
    const first = makeConnector("first", log);
    const second = makeConnector("second", log);
    const { result, rerender } = renderHook(
      ({ connector }: { connector: SessionConnector }) =>
        useAgentSession({ provider: "pi", connector }),
      { initialProps: { connector: first } },
    );
    await waitFor(() => expect(result.current.ready).toBe(true));
    rerender({ connector: second });
    await waitFor(() => expect(log).toEqual(["first", "second"]));
  });
});
