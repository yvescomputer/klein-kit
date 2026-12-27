import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderAdapter } from "../adapter.js";
import { ProviderNotInstalledError } from "../errors.js";
import { additionalDirectories } from "../internal/directories.js";
import { claudeBinaryFallbacks, mergeEnvironment } from "../internal/platform.js";
import { spawnPipedAgentProcess } from "../internal/process.js";
import { probe, whichFirst } from "../internal/which.js";
import type { ProviderCapabilities, ProviderStatus } from "../types/provider.js";
import type { SessionOptions } from "../types/session.js";
import { ClaudeSession, toClaudePermissionMode } from "./claude/protocol.js";

export const CLAUDE_CAPABILITIES: ProviderCapabilities = {
  fileInput: "emulated",
  imageInput: "emulated",
  modelDiscovery: "native",
  // ExitPlanMode supplies native plan text; normalization into status-bearing steps is parsed.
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
  // A steered message is sent with priority "now"; CLIs that advertise it
  // (interrupt_send_now_v1) then make the running turn take it or stop for it.
  // One that may only join the turn goes with "next", which never stops it.
  steering: "native",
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
  /** Keep the session off disk (`--no-session-persistence`): it can't be resumed or listed later. */
  ephemeral?: boolean;
  /** Strip Claude's coding system prompt, built-in tools, user MCPs, skills, and CLAUDE.md for lightweight text-only tasks. */
  textOnly?: boolean;
}

type ClaudeSessionOptions = SessionOptions & { resume?: string; fork?: boolean };

export function createClaudeAdapter(): ProviderAdapter {
  return {
    id: "claude",
    capabilities: CLAUDE_CAPABILITIES,
    async detect() {
      const path = await resolveClaudeBinary();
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
      const path = options.binaryPath ?? (await resolveClaudeBinary());
      if (!path) {
        throw new ProviderNotInstalledError(
          "claude",
          "install Claude Code or provide SessionOptions.binaryPath",
        );
      }

      let mcpConfigDir: string | undefined;
      let mcpConfigPath: string | undefined;
      if (asClaudeProviderOptions(options.providerOptions).textOnly !== true && options.mcpServers && options.mcpServers.length > 0) {
        mcpConfigDir = await mkdtemp(join(tmpdir(), "klein-claude-mcp-"));
        mcpConfigPath = join(mcpConfigDir, "mcp-config.json");
        await writeFile(
          mcpConfigPath,
          JSON.stringify(toClaudeMcpConfig(options.mcpServers)),
          { mode: 0o600 },
        );
      }

      let cleaned = false;
      const cleanupTempDir = async (): Promise<void> => {
        if (cleaned || mcpConfigDir === undefined) return;
        cleaned = true;
        const dir = mcpConfigDir;
        mcpConfigDir = undefined;
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      };
      const cleanupSync = (): void => {
        if (cleaned || mcpConfigDir === undefined) return;
        cleaned = true;
        const dir = mcpConfigDir;
        mcpConfigDir = undefined;
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      };
      if (mcpConfigDir !== undefined && typeof process !== "undefined") {
        process.once("exit", cleanupSync);
      }

      let child;
      try {
        child = spawnPipedAgentProcess(path, buildClaudeArgs(options, mcpConfigPath), {
          cwd: options.cwd ?? process.cwd(),
          env: buildClaudeEnv(options),
        });
      } catch (error) {
        if (typeof process !== "undefined") process.off("exit", cleanupSync);
        await cleanupTempDir();
        throw error;
      }
      if (child.pid !== undefined) options.onSpawn?.(child.pid);
      return new ClaudeSession(CLAUDE_CAPABILITIES, options, child, async () => {
        if (typeof process !== "undefined") process.off("exit", cleanupSync);
        await cleanupTempDir();
      });
    },
  };
}

export function buildClaudeArgs(options: ClaudeSessionOptions, mcpConfigPath?: string): string[] {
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

  const providerOptions = asClaudeProviderOptions(options.providerOptions);
  const textOnly = providerOptions.textOnly === true;

  pushOption(args, "--model", options.model);
  // Text-only helpers replace Claude's large coding system prompt and disable all built-in tools,
  // user MCP servers, skills, and CLAUDE.md settings (~15-30k input tokens saved per call).
  if (textOnly) {
    pushOption(args, "--system-prompt", options.systemPrompt ?? "You are a concise assistant.");
    args.push("--tools", "", "--strict-mcp-config", "--disable-slash-commands", "--setting-sources", "");
  } else {
    pushOption(args, "--append-system-prompt", options.systemPrompt);
  }
  // No --effort: the session applies it over the control channel, after reading
  // its own level for subagents (ClaudeSession#applyEffort).
  pushOption(args, "--resume", options.resume);
  if (options.resume !== undefined && options.fork === true) args.push("--fork-session");
  if (providerOptions.ephemeral === true) args.push("--no-session-persistence");
  if (!textOnly) {
    for (const dir of additionalDirectories(options)) args.push("--add-dir", dir);
    if (options.mcpServers && options.mcpServers.length > 0) {
      // Prefer a private 0600 temp file so MCP tokens/env never appear in /proc/<pid>/cmdline.
      pushOption(args, "--mcp-config", mcpConfigPath ?? JSON.stringify(toClaudeMcpConfig(options.mcpServers)));
      // "mcp__<server>" allows every tool of that server: it asks the user itself.
      const allowed = options.mcpServers
        .filter((server) => server.autoApprove === true && (server.command || server.url))
        .map((server) => `mcp__${server.name}`);
      if (allowed.length > 0) pushOption(args, "--allowedTools", allowed.join(","));
    }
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
  const providerOptions = asClaudeProviderOptions(options.providerOptions);
  // Suppress startup auto-updater checks and enable MCP Tool Search deferral by default
  // (defers unused MCP tool schemas from turn 1 even on 1M-context models); user's env still wins.
  const defaults: NodeJS.ProcessEnv = {
    DISABLE_AUTOUPDATER: "1",
    ...(providerOptions.textOnly !== true ? { ENABLE_TOOL_SEARCH: "true" } : {}),
  };
  const env = mergeEnvironment([defaults, process.env, options.env]);
  if (providerOptions.subscriptionAuth === true || providerOptions.auth === "subscription") {
    for (const name of NON_SUBSCRIPTION_AUTH_ENV) delete env[name];
  }
  return env;
}

function toClaudeMcpConfig(servers: NonNullable<SessionOptions["mcpServers"]>): object {
  const mcpServers: Record<string, object> = {};
  for (const server of servers) {
    // Claude's per-server tool-call timeout is in milliseconds.
    const timeout = server.toolTimeoutSec !== undefined ? { timeout: Math.round(server.toolTimeoutSec * 1000) } : {};
    if (server.url) {
      mcpServers[server.name] = { type: "http", url: server.url, ...timeout };
      continue;
    }
    if (!server.command) continue;
    mcpServers[server.name] = {
      type: "stdio",
      command: server.command,
      ...(server.args !== undefined ? { args: server.args } : {}),
      ...(server.env !== undefined ? { env: server.env } : {}),
      ...timeout,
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
    ...(value["ephemeral"] === true ? { ephemeral: true } : {}),
    ...(value["textOnly"] === true ? { textOnly: true } : {}),
  };
}

async function resolveClaudeBinary(): Promise<string | undefined> {
  return whichFirst(["claude", ...claudeBinaryFallbacks()]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
