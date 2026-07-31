import type { ProviderAdapter } from "../adapter.js";
import type { ProviderCapabilities } from "../types/provider.js";
import { ProviderNotInstalledError } from "../errors.js";
import { probe, which } from "../internal/which.js";

// Provisional matrix — adjust against docs/research/cursor.md during adapter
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

export function createCursorAdapter(): ProviderAdapter {
  return {
    id: "cursor",
    capabilities,
    async detect() {
      const path = await which("cursor-agent");
      if (!path) return { provider: "cursor", installed: false };
      const version = await probe(path, ["--version"]);
      const status: Awaited<ReturnType<ProviderAdapter["detect"]>> = {
        provider: "cursor",
        installed: true,
        path,
      };
      if (version) status.version = version;
      return status;
    },
    async createSession() {
      const path = await which("cursor-agent");
      if (!path) throw new ProviderNotInstalledError("cursor");
      throw new Error("cursor adapter: createSession not implemented yet");
    },
  };
}
