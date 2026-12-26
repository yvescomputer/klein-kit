import { BaseSession, registerAdapter } from "@klein-kit/core";
import type {
  PermissionRequest,
  PermissionResponse,
  ProviderAdapter,
  ProviderCapabilities,
  ProviderId,
  SessionOptions,
  StopReason,
  TurnOptions,
  UserInput,
} from "@klein-kit/core";

const capabilities: ProviderCapabilities = {
  fileInput: "none",
  imageInput: "none",
  modelDiscovery: "none",
  checklist: "native",
  permissionCallback: "native",
  permissionModes: "native",
  resume: "native",
  subagents: "emulated",
  reasoningControls: "native",
  usage: "native",
  reasoningStream: "native",
  interrupt: "native",
  mcp: "none",
  midSessionModelChange: "none",
};

export interface ScriptedReply {
  /** Reply text; a function receives the prompt sent. */
  text: string | ((prompt: string) => string);
  /** Paths this "turn" pretends to have edited. */
  touches?: string[];
  /** Top-level messages sent before `text`, within the same turn. */
  before?: string[];
  stopReason?: StopReason;
  /** Never finish on its own; an interrupt ends it as "interrupted". */
  hang?: boolean;
}

/**
 * Registers a scripted fake under a real provider id (tests only). Each
 * prompt consumes the next reply in the script; the script is shared across
 * sessions so multi-step workflows can be driven deterministically.
 */
export function installFakeProvider(
  id: ProviderId,
  script: ScriptedReply[],
  options: { createDelayMs?: number } = {},
): {
  prompts: string[];
  /** Options each session was created with, in order. */
  sessions: SessionOptions[];
} {
  const prompts: string[] = [];
  const sessions: SessionOptions[] = [];
  const createDelayMs = options.createDelayMs ?? 0;

  class FakeSession extends BaseSession {
    constructor(options: SessionOptions) {
      super(id, capabilities, options);
      this.nativeSessionId = `fake-${prompts.length}`;
    }

    protected async sendNative(input: UserInput, _options: TurnOptions, turnId: string): Promise<void> {
      const prompt = typeof input === "string" ? input : JSON.stringify(input);
      prompts.push(prompt);
      const reply = script.shift();
      if (!reply) throw new Error("fake script exhausted");
      const text = typeof reply.text === "function" ? reply.text(prompt) : reply.text;
      for (const message of reply.before ?? []) this.emit({ type: "message.completed", text: message, turnId });
      if (reply.hang) return;
      this.emit({ type: "message.delta", text, turnId });
      this.emit({ type: "message.completed", text, turnId });
      if (reply.touches) {
        this.emit({
          type: "file.changed",
          changes: reply.touches.map((path) => ({ path, kind: "modify" as const })),
          turnId,
        });
      }
      this.completeTurn(reply.stopReason !== undefined ? { stopReason: reply.stopReason } : undefined);
    }

    protected async respondNative(_req: PermissionRequest, _res: PermissionResponse): Promise<void> {}
    protected async interruptNative(): Promise<void> {
      this.completeTurn({ stopReason: "interrupted" });
    }
    protected async closeNative(): Promise<void> {}
    raw<T>(): T {
      return undefined as T;
    }
  }

  const adapter: ProviderAdapter = {
    id,
    capabilities,
    async detect() {
      return { provider: id, installed: true, version: "fake", authenticated: true };
    },
    async createSession(options) {
      sessions.push(options);
      if (createDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, createDelayMs));
      return new FakeSession(options);
    },
  };
  registerAdapter(id, async () => adapter);
  return { prompts, sessions };
}
