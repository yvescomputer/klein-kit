import type { ProviderAdapter } from "../adapter.js";
import type { ProviderCapabilities } from "../types/provider.js";
import { ProviderNotInstalledError } from "../errors.js";
import { probe, which } from "../internal/which.js";

// Provisional matrix — adjust against docs/research/opencode.md during adapter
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

export function createOpencodeAdapter(): ProviderAdapter {
  return {
    id: "opencode",
    capabilities,
    async detect() {
      const path = await which("opencode");
      if (!path) return { provider: "opencode", installed: false };
      const version = await probe(path, ["--version"]);
      const status: Awaited<ReturnType<ProviderAdapter["detect"]>> = {
        provider: "opencode",
        installed: true,
        path,
      };
      if (version) status.version = version;
      return status;
    },
    async createSession() {
      const path = await which("opencode");
      if (!path) throw new ProviderNotInstalledError("opencode");
      throw new Error("opencode adapter: createSession not implemented yet");
    },
  };
}
