import { stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProviderAdapter } from "../adapter.js";
import type { ProviderCapabilities, ProviderStatus } from "../types/provider.js";
import { ProtocolError, ProviderNotInstalledError } from "../errors.js";
import { piAgentDirectory } from "../internal/platform.js";
import { probe, which } from "../internal/which.js";
import { PiSession } from "./pi/session.js";

export const PI_CAPABILITIES: ProviderCapabilities = {
  fileInput: "emulated",
  imageInput: "native",
  modelDiscovery: "native",
  checklist: "none",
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
      if (!(await isFile(permissionExtensionPath))) {
        throw new ProtocolError(
          "pi",
          `klein-kit's Pi permission gate is missing from the package at ${permissionExtensionPath}`,
        );
      }
      const session = new PiSession(PI_CAPABILITIES, options, path, {
        ...(options.resume ? { resume: options.resume } : {}),
        permissionExtensionPath,
      });
      try {
        await session.initialize();
      } catch (error) {
        await session.close();
        throw error;
      }
      return session;
    },
  };
}

interface AuthInspection {
  authenticated?: boolean;
  authMethod?: string;
  notes: string[];
}

/**
 * Pi resolves credentials from its own store first and provider environment
 * variables second, so either one means it can run. Only the store's existence
 * and size are read — never its contents.
 */
async function inspectPiAuth(): Promise<AuthInspection> {
  const agentDirectory = piAgentDirectory();
  const authPath = join(agentDirectory, "auth.json");
  const envProviders = PROVIDER_KEY_VARS.filter((name) => (process.env[name] ?? "") !== "");
  const envNote = envProviders.length > 0
    ? [`Provider credentials also present in the environment: ${envProviders.join(", ")}`]
    : [];

  let stored: boolean;
  try {
    const metadata = await stat(authPath);
    stored = metadata.isFile() && metadata.size > 0;
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      return {
        ...(envProviders.length > 0 ? { authenticated: true, authMethod: "environment" } : {}),
        notes: [`Could not inspect Pi auth store at ${authPath}`, ...envNote],
      };
    }
    stored = false;
  }

  const authenticated = stored || envProviders.length > 0;
  return {
    authenticated,
    ...(authenticated ? { authMethod: stored ? "stored" : "environment" } : {}),
    notes: [
      stored
        ? `Pi local auth store detected at ${authPath}; credential contents were not read`
        : `No Pi login found at ${authPath}`,
      ...envNote,
    ],
  };
}

/**
 * The common slice of the ~30 provider keys `pi --help` documents. Checked for
 * presence only, so a partial list under-reports but never mis-reports.
 */
const PROVIDER_KEY_VARS = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GROQ_API_KEY",
  "CEREBRAS_API_KEY",
  "DEEPSEEK_API_KEY",
  "MISTRAL_API_KEY",
  "OPENROUTER_API_KEY",
  "XAI_API_KEY",
];

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}
