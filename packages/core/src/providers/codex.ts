import type { ProviderAdapter } from "../adapter.js";
import type { ProviderCapabilities } from "../types/provider.js";
import { ProviderNotInstalledError } from "../errors.js";
import { probe, which } from "../internal/which.js";

// Provisional matrix — adjust against docs/research/codex-app-server.md
// during adapter implementation.
const capabilities: ProviderCapabilities = {
  plans: "native",
  todos: "emulated",
  permissionCallback: "native",
  permissionModes: "native",
  resume: "native",
  subagents: "native",
  reasoningControls: "native",
  usage: "native",
  reasoningStream: "native",
  interrupt: "native",
  mcp: "native",
  midSessionModelChange: "native",
};

export function createCodexAdapter(): ProviderAdapter {
  return {
    id: "codex",
    capabilities,
    async detect() {
      const path = await which("codex");
      if (!path) return { provider: "codex", installed: false };
      const version = await probe(path, ["--version"]);
      const status: Awaited<ReturnType<ProviderAdapter["detect"]>> = {
        provider: "codex",
        installed: true,
        path,
      };
      if (version) status.version = version.replace(/^codex(-cli)?\s*/i, "");
      return status;
    },
    async createSession() {
      const path = await which("codex");
      if (!path) throw new ProviderNotInstalledError("codex", "install: npm i -g @openai/codex");
      throw new Error("codex adapter: createSession not implemented yet");
    },
  };
}
