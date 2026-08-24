import type { ProviderAdapter } from "../adapter.js";
import type { ProviderCapabilities } from "../types/provider.js";
import { ProviderNotInstalledError } from "../errors.js";
import { mergeEnvironment } from "../internal/platform.js";
import { runCommand } from "../internal/process.js";
import { probe, which } from "../internal/which.js";
import { CodexJsonRpcClient } from "./codex/protocol.js";
import { CodexSession } from "./codex/session.js";

const capabilities: ProviderCapabilities = {
  fileInput: "native",
  imageInput: "native",
  modelDiscovery: "native",
  checklist: "native",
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
      const [version, auth] = await Promise.all([
        probe(path, ["--version"]),
        detectAuth(path),
      ]);
      const status: Awaited<ReturnType<ProviderAdapter["detect"]>> = {
        provider: "codex",
        installed: true,
        path,
      };
      if (version) status.version = version.replace(/^codex(-cli)?\s*/i, "");
      if (auth.authenticated !== undefined) status.authenticated = auth.authenticated;
      if (auth.method !== undefined) status.authMethod = auth.method;
      return status;
    },
    async createSession(options) {
      const path = options.binaryPath ?? await which("codex");
      if (!path) throw new ProviderNotInstalledError("codex", "install: npm i -g @openai/codex");
      const client = CodexJsonRpcClient.spawn(path, {
        cwd: options.cwd ?? process.cwd(),
        env: mergeEnvironment([process.env, options.env]),
      });
      const session = new CodexSession(capabilities, options, client);
      try {
        await session.initialize(options.resume);
        return session;
      } catch (error) {
        await session.close();
        throw error;
      }
    },
  };
}

function detectAuth(binary: string): Promise<{ authenticated?: boolean; method?: string }> {
  return runCommand(binary, ["login", "status"], { timeoutMs: 10_000, env: process.env })
    .then((result) => {
      if (!result) return {};
      const output = `${result.stdout}\n${result.stderr}`.trim();
      const methodMatch = output.match(/logged in using\s+(.+)/i);
      if (result.code === 0) {
        return {
          authenticated: true,
          ...(methodMatch?.[1] ? { method: methodMatch[1].trim().toLowerCase() } : {}),
        };
      }
      if (/not logged in|not authenticated|login required/i.test(output)) {
        return { authenticated: false };
      }
      return {};
    });
}
