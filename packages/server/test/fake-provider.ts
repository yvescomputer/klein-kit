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

const capabilities: ProviderCapabilities = {
  modelDiscovery: "native",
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

let sessionCounter = 0;
let permissionCounter = 0;

/**
 * Scripted in-process backend, registered under the "pi" id (tests only).
 * Prompt grammar:
 *   "ask: <t>"  → raises a permission request; the response text echoes the behavior
 *   "slow:<ms>" → completes after a delay (interruptible)
 *   "fail: <m>" → fails the turn
 *   anything    → echoes, plus a one-item checklist
 */
export class FakeSession extends BaseSession {
  #slowTimer: ReturnType<typeof setTimeout> | undefined;
  #slowTurnId: string | undefined;

  constructor(options: SessionOptions & { resume?: string }) {
    super("pi", capabilities, options);
    const native = options.resume ?? `fake-native-${++sessionCounter}`;
    this.emit({ type: "session.started", nativeSessionId: native, model: "fake-1" });
  }

  override async listModels() {
    return [{ id: "fake-1", displayName: "Fake One", isDefault: true }];
  }

  protected async sendNative(input: UserInput, _options: TurnOptions, turnId: string): Promise<void> {
    const text =
      typeof input === "string"
        ? input
        : input.map((part) => (part.type === "text" ? part.text : part.path)).join(" ");

    if (text.startsWith("ask:")) {
      const request: PermissionRequest = {
        id: `perm-${++permissionCounter}`,
        kind: "shell",
        title: text.slice(4).trim(),
        command: text.slice(4).trim(),
      };
      this.emit({ type: "permission.requested", request, turnId });
      return; // Turn continues in respondNative.
    }

    if (text.startsWith("slow:")) {
      const ms = Number(text.slice(5));
      this.#slowTurnId = turnId;
      await new Promise<void>((resolve) => {
        this.#slowTimer = setTimeout(resolve, ms);
      });
      this.#slowTimer = undefined;
      this.#slowTurnId = undefined;
      this.emit({ type: "message.delta", text: "slept", turnId });
      this.emit({ type: "message.completed", text: "slept", turnId });
      this.completeTurn();
      return;
    }

    if (text.startsWith("fail:")) {
      this.failTurn(text.slice(5).trim(), "FAKE_FAILURE");
      return;
    }

    const reply = `echo: ${text}`;
    this.emit({ type: "message.delta", text: "echo: ", turnId });
    this.emit({ type: "message.delta", text, turnId });
    this.emit({
      type: "checklist.updated",
      items: [{ text: `answer "${text}"`, status: "completed" }],
      source: "todo",
      turnId,
    });
    this.emit({ type: "message.completed", text: reply, turnId });
    this.emit({ type: "usage.updated", usage: { inputTokens: text.length, outputTokens: reply.length }, turnId });
    this.completeTurn();
  }

  protected async respondNative(
    _request: PermissionRequest,
    response: PermissionResponse,
  ): Promise<void> {
    const text = `permission ${response.behavior}`;
    this.emit({ type: "message.completed", text });
    this.completeTurn();
  }

  protected async interruptNative(): Promise<void> {
    if (this.#slowTimer !== undefined) {
      clearTimeout(this.#slowTimer);
      this.#slowTimer = undefined;
      const turnId = this.#slowTurnId;
      this.#slowTurnId = undefined;
      this.emit({ type: "message.completed", text: "interrupted", ...(turnId !== undefined ? { turnId } : {}) });
      this.completeTurn({ stopReason: "interrupted" });
    }
  }

  protected async closeNative(): Promise<void> {
    if (this.#slowTimer !== undefined) clearTimeout(this.#slowTimer);
  }

  raw<T = unknown>(): T {
    return { fake: true } as T;
  }
}

const adapter: ProviderAdapter = {
  id: "pi",
  capabilities,
  detect: async () => ({ provider: "pi", installed: true, version: "fake" }),
  createSession: async (options) => new FakeSession(options),
};

/** Override the built-in "pi" adapter with the scripted fake. */
export function installFakeProvider(): void {
  registerAdapter("pi", async () => adapter);
}
