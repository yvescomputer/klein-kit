import type { ProviderAdapter } from "../adapter.js";
import type { ProviderCapabilities } from "../types/provider.js";
import { ProviderNotInstalledError } from "../errors.js";
import { codexBinaryFallbacks, mergeEnvironment } from "../internal/platform.js";
import { runCommand } from "../internal/process.js";
import { probe, whichFirst } from "../internal/which.js";
import { CodexJsonRpcClient, type CodexRpcConnection } from "./codex/protocol.js";
import { CodexSession } from "./codex/session.js";
import { defaultCodexPool } from "./codex/pool.js";

export const CODEX_CAPABILITIES: ProviderCapabilities = {
  fileInput: "emulated",
  imageInput: "native",
  modelDiscovery: "native",
  checklist: "native",
  permissionCallback: "native",
  permissionModes: "native",
  resume: "native",
  fork: "native",
  subagents: "native",
  reasoningControls: "native",
  usage: "native",
  reasoningStream: "native",
  interrupt: "native",
  mcp: "native",
  midSessionModelChange: "native",
  // turn/steer: input the running turn takes before its next model call.
  steering: "native",
};

export function createCodexAdapter(): ProviderAdapter {
  return {
    id: "codex",
    capabilities: CODEX_CAPABILITIES,
    async detect() {
      const path = await resolveCodexBinary();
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
      const path = options.binaryPath ?? await resolveCodexBinary();
      if (!path) throw new ProviderNotInstalledError("codex", "install: npm i -g @openai/codex");
      const cwd = options.cwd ?? process.cwd();
      const env = mergeEnvironment([process.env, options.env]);
      const disablePool = isWarmPoolDisabled(options.providerOptions);
      let connection: CodexRpcConnection;
      let pid: number | undefined;
      if (disablePool) {
        const client = CodexJsonRpcClient.spawn(path, { cwd, env });
        connection = client;
        pid = client.process.pid;
      } else {
        const handle = defaultCodexPool.acquire({
          binary: path,
          cwd,
          env,
          ...(options.env !== undefined ? { explicitEnv: options.env } : {}),
        });
        connection = handle.connection;
        pid = handle.pid;
      }
      if (pid !== undefined) options.onSpawn?.(pid);
      const session = new CodexSession(CODEX_CAPABILITIES, options, connection);
      try {
        await session.initialize(options.resume, options.fork === true);
        return session;
      } catch (error) {
        await session.close();
        throw error;
      }
    },
  };
}

/** Eagerly warm the shared multiplexed `codex app-server` daemon for this env. */
export async function warmCodexServer(options: {
  binaryPath?: string;
  cwd?: string;
  env?: Record<string, string>;
  onSpawn?: (pid: number) => void;
}): Promise<boolean> {
  const path = options.binaryPath ?? await resolveCodexBinary();
  if (!path) return false;
  return defaultCodexPool.warm({
    binary: path,
    cwd: options.cwd ?? process.cwd(),
    env: mergeEnvironment([process.env, options.env]),
    ...(options.env !== undefined ? { explicitEnv: options.env } : {}),
    ...(options.onSpawn !== undefined ? { onSpawn: options.onSpawn } : {}),
  });
}

function isWarmPoolDisabled(providerOptions: unknown): boolean {
  return typeof providerOptions === "object"
    && providerOptions !== null
    && (providerOptions as Record<string, unknown>)["disableWarmPool"] === true;
}

async function resolveCodexBinary(): Promise<string | undefined> {
  return whichFirst(["codex", ...codexBinaryFallbacks()]);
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
