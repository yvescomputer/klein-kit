import type { ChildProcess } from "node:child_process";
import type { ProviderAdapter } from "../adapter.js";
import { ProviderNotInstalledError } from "../errors.js";
import { spawnAgentProcess } from "../internal/process.js";
import { probe, which } from "../internal/which.js";
import type { ProviderCapabilities, ProviderStatus } from "../types/provider.js";
import type { SessionOptions } from "../types/session.js";
import { ClaudeSession, toClaudePermissionMode } from "./claude/protocol.js";

export const CLAUDE_CAPABILITIES: ProviderCapabilities = {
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

/**
 * Everything that outranks the local `/login` credentials, in the CLI's own auth
 * precedence order: API keys and auth tokens, the cloud-provider switches that
 * route traffic elsewhere, and the base-URL override. Only stripped on request.
 */
const NON_SUBSCRIPTION_AUTH_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
  "ANTHROPIC_FOUNDRY_API_KEY",
  "ANTHROPIC_FOUNDRY_AUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_GATEWAY",
  "CLAUDE_CODE_USE_MANTLE",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
  "ANTHROPIC_BASE_URL",
  // Bare/simple mode reads neither OAuth tokens nor keychain credentials.
  "CLAUDE_CODE_SIMPLE",
];

interface ClaudeProviderOptions {
  /** Remove credential overrides so Claude uses the local subscription login. */
  subscriptionAuth?: boolean;
  auth?: "subscription";
}

type ClaudeSessionOptions = SessionOptions & { resume?: string };

export function createClaudeAdapter(): ProviderAdapter {
  return {
    id: "claude",
    capabilities: CLAUDE_CAPABILITIES,
    async detect() {
      const path = await which("claude");
      if (!path) return { provider: "claude", installed: false };
      const versionOutput = await probe(path, ["--version"]);
      const status: ProviderStatus = {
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

      const child = spawnAgentProcess(path, buildClaudeArgs(options), {
        cwd: options.cwd ?? process.cwd(),
        env: buildClaudeEnv(options),
        stdio: ["pipe", "pipe", "pipe"],
      });
      return new ClaudeSession(CLAUDE_CAPABILITIES, options, child as ChildProcess & {
        stdin: NonNullable<ChildProcess["stdin"]>;
        stdout: NonNullable<ChildProcess["stdout"]>;
        stderr: NonNullable<ChildProcess["stderr"]>;
      });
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
    // Routes every prompt the CLI cannot auto-resolve onto the control channel.
    "--permission-prompt-tool",
    "stdio",
  ];

  pushOption(args, "--model", options.model);
  pushOption(args, "--append-system-prompt", options.systemPrompt);
  pushOption(args, "--effort", options.reasoningEffort);
  pushOption(args, "--resume", options.resume);
  if (options.mcpServers && options.mcpServers.length > 0) {
    pushOption(args, "--mcp-config", JSON.stringify(toClaudeMcpConfig(options.mcpServers)));
  }

  const permissionMode = options.permissionMode
    ?? (options.onPermissionRequest ? "ask" : "accept-edits");
  args.push("--permission-mode", toClaudePermissionMode(permissionMode));
  // Always keep bypassPermissions *reachable*: the CLI refuses to switch into
  // it mid-session (setPermissionMode("full-auto")) unless launched with this
  // flag. It only gates availability — enforcement follows the current mode,
  // and the control channel that could escalate is klein-kit's own API.
  args.push("--allow-dangerously-skip-permissions");
  return args;
}

/**
 * The CLI resolves auth itself, so the environment is inherited whole — klein-kit
 * never injects credentials. `subscriptionAuth` opts into removing the overrides
 * that would outrank the machine's `/login` session.
 */
export function buildClaudeEnv(options: SessionOptions): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...options.env };
  const providerOptions = asClaudeProviderOptions(options.providerOptions);
  if (providerOptions.subscriptionAuth === true || providerOptions.auth === "subscription") {
    for (const name of NON_SUBSCRIPTION_AUTH_ENV) delete env[name];
  }
  return env;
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
