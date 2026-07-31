import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProviderAdapter } from "../adapter.js";
import type { ProviderCapabilities, ProviderStatus } from "../types/provider.js";
import { ProviderNotInstalledError } from "../errors.js";
import { probe, which } from "../internal/which.js";
import { PiSession } from "./pi/session.js";

export const PI_CAPABILITIES: ProviderCapabilities = {
  plans: "none",
  todos: "none",
  permissionCallback: "emulated",
  permissionModes: "emulated",
  resume: "native",
  subagents: "none",
  reasoningControls: "native",
  usage: "native",
  reasoningStream: "native",
  interrupt: "native",
  mcp: "none",
  midSessionModelChange: "native",
};

export function createPiAdapter(): ProviderAdapter {
  return {
    id: "pi",
    capabilities: PI_CAPABILITIES,
    async detect() {
      const path = await which("pi");
      if (!path) return { provider: "pi", installed: false };
      const [version, auth] = await Promise.all([
        probe(path, ["--version"]),
        inspectPiAuth(),
      ]);
      const status: ProviderStatus = {
        provider: "pi",
        installed: true,
        path,
        ...(version ? { version: version.replace(/^pi\s*/i, "") } : {}),
        ...(auth.authenticated !== undefined ? { authenticated: auth.authenticated } : {}),
        ...(auth.authMethod ? { authMethod: auth.authMethod } : {}),
        ...(auth.notes.length > 0 ? { notes: auth.notes } : {}),
      };
      return status;
    },
    async createSession(options) {
      const path = options.binaryPath ?? await which("pi");
      if (!path) {
        throw new ProviderNotInstalledError(
          "pi",
          "install @earendil-works/pi-coding-agent and ensure pi is on PATH",
        );
      }
      const permissionExtensionPath = fileURLToPath(
        new URL("./pi/permission-gate.js", import.meta.url),
      );
      const session = new PiSession(PI_CAPABILITIES, options, path, {
        ...(options.resume ? { resume: options.resume } : {}),
        permissionExtensionPath,
      });
      await session.initialize();
      return session;
    },
  };
}

interface AuthInspection {
  authenticated?: boolean;
  authMethod?: string;
  notes: string[];
}

async function inspectPiAuth(): Promise<AuthInspection> {
  const agentDirectory = process.env["PI_CODING_AGENT_DIR"] ?? join(homedir(), ".pi", "agent");
  const authPath = join(agentDirectory, "auth.json");
  try {
    const metadata = await stat(authPath);
    const authenticated = metadata.isFile() && metadata.size > 0;
    return {
      authenticated,
      ...(authenticated ? { authMethod: "stored" } : {}),
      notes: [authenticated
        ? `Pi local auth store detected at ${authPath}; credential contents were not read`
        : `Pi auth store at ${authPath} is empty`],
    };
  } catch (error) {
    const code = isRecord(error) && typeof error["code"] === "string" ? error["code"] : undefined;
    if (code === "ENOENT") {
      return { authenticated: false, notes: [`Pi auth store not found at ${authPath}`] };
    }
    return { notes: [`Could not inspect Pi auth store at ${authPath}`] };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
