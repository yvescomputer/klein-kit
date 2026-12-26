import { BaseSession, registerAdapter } from "@klein-kit/core";
import type {
  ModelInfo,
  PermissionRequest,
  PermissionResponse,
  ProviderAdapter,
  ProviderCapabilities,
  SessionOptions,
  TurnOptions,
  UserInput,
} from "@klein-kit/core";

const capabilities: ProviderCapabilities = {
  fileInput: "native",
  imageInput: "native",
  modelDiscovery: "native",
  checklist: "native",
  permissionCallback: "native",
  permissionModes: "native",
  resume: "native",
  subagents: "none",
  reasoningControls: "native",
  usage: "native",
  reasoningStream: "none",
  interrupt: "native",
  mcp: "none",
  midSessionModelChange: "native",
  steering: "emulated",
};

let sessionCounter = 0;

/** Every SessionOptions / TurnOptions the fake received, newest last (tests inspect these). */
export const seenSessionOptions: Array<SessionOptions & { resume?: string }> = [];
export const seenTurnOptions: TurnOptions[] = [];
/** Every prompt input the fake received, newest last. */
export const seenInputs: UserInput[] = [];
/** setModel calls, newest last (tests check per-turn switches don't use it). */
export const setModelCalls: string[] = [];
export let closedSessions = 0;
/** How long createSession takes, like a real agent spawning; tests set it. */
let createDelayMs = 0;
export function setCreateDelay(ms: number): void {
  createDelayMs = ms;
}
let permissionCounter = 0;
/** Off by default: the fake reports models only when a test turns this on. */
let modelSupport = false;
export function setModelSupport(on: boolean): void {
  modelSupport = on;
}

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
  #askTurnId: string | undefined;

  constructor(options: SessionOptions & { resume?: string }) {
    super("pi", capabilities, options);
    const native = options.resume ?? `fake-native-${++sessionCounter}`;
    this.emit({ type: "session.started", nativeSessionId: native, model: "fake-1" });
  }

  protected async sendNative(input: UserInput, options: TurnOptions, turnId: string): Promise<void> {
    seenTurnOptions.push(options);
    seenInputs.push(input);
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
      this.#askTurnId = turnId;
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
    this.#askTurnId = undefined;
    this.emit({ type: "message.completed", text });
    this.completeTurn();
  }

  protected async interruptNative(): Promise<void> {
    if (this.#askTurnId !== undefined) {
      this.#askTurnId = undefined;
      // Like Pi: nothing outlives the stopped run, so what it asked is settled with it.
      this.withdrawPermissions();
      this.completeTurn({ stopReason: "interrupted" });
      return;
    }
    if (this.#slowTimer !== undefined) {
      clearTimeout(this.#slowTimer);
      this.#slowTimer = undefined;
      const turnId = this.#slowTurnId;
      this.#slowTurnId = undefined;
      this.emit({ type: "message.completed", text: "interrupted", ...(turnId !== undefined ? { turnId } : {}) });
      this.completeTurn({ stopReason: "interrupted" });
    }
  }

  override async listModels(): Promise<ModelInfo[]> {
    if (!modelSupport) return super.listModels();
    return [
      {
        id: "fake-1",
        displayName: "Fake 1",
        isDefault: true,
        reasoningEfforts: ["low", "high", "max"],
        defaultReasoningEffort: "high",
        supportsImages: true,
      },
      { id: "fake-2", displayName: "Fake 2", supportsImages: false },
      { id: "fake-old", displayName: "Fake Old", hidden: true },
    ];
  }

  override async setModel(model: string): Promise<void> {
    setModelCalls.push(model);
    if (!modelSupport) return super.setModel(model);
    this.emit({ type: "model.changed", model });
  }

  protected async closeNative(): Promise<void> {
    closedSessions += 1;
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
  createSession: async (options) => {
    seenSessionOptions.push(options);
    if (createDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, createDelayMs));
    return new FakeSession(options);
  },
};

/** Override the built-in "pi" adapter with the scripted fake. */
export function installFakeProvider(): void {
  registerAdapter("pi", async () => adapter);
}
