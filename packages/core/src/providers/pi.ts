import type { ProviderAdapter } from "../adapter.js";
import type { ProviderCapabilities } from "../types/provider.js";
import { ProviderNotInstalledError } from "../errors.js";
import { probe, which } from "../internal/which.js";

// Provisional matrix — adjust against docs/research/pi.md during adapter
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

export function createPiAdapter(): ProviderAdapter {
  return {
    id: "pi",
    capabilities,
    async detect() {
      const path = await which("pi");
      if (!path) return { provider: "pi", installed: false };
      const version = await probe(path, ["--version"]);
      const status: Awaited<ReturnType<ProviderAdapter["detect"]>> = {
        provider: "pi",
        installed: true,
        path,
      };
      if (version) status.version = version;
      return status;
    },
    async createSession() {
      const path = await which("pi");
      if (!path) throw new ProviderNotInstalledError("pi");
      throw new Error("pi adapter: createSession not implemented yet");
    },
  };
}
