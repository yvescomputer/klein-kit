import { spawn } from "node:child_process";
import type { ProviderAdapter } from "../adapter.js";
import { ProviderNotInstalledError } from "../errors.js";
import { probe, which } from "../internal/which.js";
import type { ProviderCapabilities } from "../types/provider.js";
import type { PermissionMode } from "../types/permissions.js";
import type { SessionOptions } from "../types/session.js";
import { ClaudeSession, type ClaudeProcess } from "./claude/protocol.js";

const capabilities: ProviderCapabilities = {
  // ExitPlanMode supplies native plan text; normalization into status-bearing steps is parsed.
  plans: "emulated",
  todos: "native",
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

interface ClaudeProviderOptions {
  /** Remove credential overrides so Claude uses the local subscription login. */
  subscriptionAuth?: boolean;
  auth?: "subscription";
}

type ClaudeSessionOptions = SessionOptions & { resume?: string };

export function createClaudeAdapter(): ProviderAdapter {
  return {
    id: "claude",
    capabilities,
    async detect() {
      const path = await which("claude");
      if (!path) return { provider: "claude", installed: false };
      const versionOutput = await probe(path, ["--version"]);
      const status: Awaited<ReturnType<ProviderAdapter["detect"]>> = {
        provider: "claude",
        installed: true,
        path,
        // Authentication is deliberately undefined: the reliable account check starts a
        // query, while detection must be side-effect free and consume no quota.
      };
      if (versionOutput) {
        status.version = versionOutput.match(/\d+(?:\.\d+)+/)?.[0]
          ?? versionOutput.replace(/^(claude(?: code)?)[\s-]*/i, "").trim();
      }
      return status;
    },
    async createSession(options) {
      const path = options.binaryPath ?? (await which("claude"));
      if (!path) {
        throw new ProviderNotInstalledError(
          "claude",
          "install Claude Code or provide SessionOptions.binaryPath",
        );
      }

      const args = buildClaudeArgs(options);
      const child = spawn(path, args, {
        cwd: options.cwd ?? process.cwd(),
        env: buildClaudeEnv(options),
        stdio: ["pipe", "pipe", "pipe"],
      });
      return new ClaudeSession(options, child as ClaudeProcess);
    },
  };
}

export function buildClaudeArgs(options: ClaudeSessionOptions): string[] {
  const args = [
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--print",
    "--verbose",
    "--include-partial-messages",
    "--permission-prompt-tool",
    "stdio",
  ];

  pushOption(args, "--model", options.model);
  pushOption(args, "--append-system-prompt", options.systemPrompt);
  pushOption(args, "--effort", options.reasoningEffort);
  if (options.resume) pushOption(args, "--resume", options.resume);
  if (options.mcpServers && options.mcpServers.length > 0) {
    pushOption(args, "--mcp-config", JSON.stringify(toClaudeMcpConfig(options.mcpServers)));
  }

  const permissionMode = options.permissionMode ??
    (options.onPermissionRequest ? "ask" : "accept-edits");
  pushOption(args, "--permission-mode", toClaudePermissionMode(permissionMode));
  if (permissionMode === "full-auto") args.push("--allow-dangerously-skip-permissions");
  return args;
}

export function buildClaudeEnv(options: SessionOptions): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...options.env };
  const providerOptions = asClaudeProviderOptions(options.providerOptions);
  if (providerOptions.subscriptionAuth === true || providerOptions.auth === "subscription") {
    delete env["ANTHROPIC_API_KEY"];
    delete env["ANTHROPIC_AUTH_TOKEN"];
    delete env["CLAUDE_CODE_OAUTH_TOKEN"];
  }
  return env;
}

function toClaudePermissionMode(mode: PermissionMode): string {
  switch (mode) {
    case "read-only":
      return "plan";
    case "ask":
      return "default";
    case "accept-edits":
      return "acceptEdits";
    case "full-auto":
      return "bypassPermissions";
  }
}

function toClaudeMcpConfig(servers: NonNullable<SessionOptions["mcpServers"]>): object {
  const mcpServers: Record<string, object> = {};
  for (const server of servers) {
    if (server.url) {
      mcpServers[server.name] = { type: "http", url: server.url };
      continue;
    }
    if (!server.command) continue;
    mcpServers[server.name] = {
      type: "stdio",
      command: server.command,
      ...(server.args !== undefined ? { args: server.args } : {}),
      ...(server.env !== undefined ? { env: server.env } : {}),
    };
  }
  return { mcpServers };
}

function pushOption(args: string[], flag: string, value: string | undefined): void {
  if (value !== undefined) args.push(flag, value);
}

function asClaudeProviderOptions(value: unknown): ClaudeProviderOptions {
  if (!isRecord(value)) return {};
  return {
    ...(typeof value["subscriptionAuth"] === "boolean"
      ? { subscriptionAuth: value["subscriptionAuth"] }
      : {}),
    ...(value["auth"] === "subscription" ? { auth: "subscription" as const } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
