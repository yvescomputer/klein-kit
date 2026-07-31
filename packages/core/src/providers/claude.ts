import type { ProviderAdapter } from "../adapter.js";
import type { ProviderCapabilities } from "../types/provider.js";
import { ProviderNotInstalledError } from "../errors.js";
import { probe, which } from "../internal/which.js";

// Provisional matrix — adjust against docs/research/claude.md during adapter
// implementation.
const capabilities: ProviderCapabilities = {
  plans: "emulated",
  todos: "emulated",
  permissionCallback: "emulated",
  permissionModes: "native",
  resume: "native",
  subagents: "none",
  reasoningControls: "emulated",
  usage: "native",
  reasoningStream: "emulated",
  interrupt: "native",
  mcp: "emulated",
  midSessionModelChange: "none",
};

export function createClaudeAdapter(): ProviderAdapter {
  return {
    id: "claude",
    capabilities,
    async detect() {
      const path = await which("claude");
      if (!path) return { provider: "claude", installed: false };
      const version = await probe(path, ["--version"]);
      const status: Awaited<ReturnType<ProviderAdapter["detect"]>> = {
        provider: "claude",
        installed: true,
        path,
      };
      if (version) status.version = version;
      return status;
    },
    async createSession() {
      const path = await which("claude");
      if (!path) throw new ProviderNotInstalledError("claude");
      throw new Error("claude adapter: createSession not implemented yet");
    },
  };
}
