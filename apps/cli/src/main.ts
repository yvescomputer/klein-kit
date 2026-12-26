#!/usr/bin/env node
import { homedir, hostname, networkInterfaces } from "node:os";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { renderUnicodeCompact } from "uqr";
import { stdin, stdout } from "node:process";
import {
  PROVIDER_IDS,
  createAgent,
  detectProviders,
} from "@klein-kit/core";
import type {
  AgentEvent,
  AgentSession,
  PermissionMode,
  PermissionRequest,
  PermissionResponse,
  ProviderId,
  ProviderStatus,
  Turn,
} from "@klein-kit/core";

interface CliOptions {
  provider?: ProviderId;
  cwd: string;
  mode: PermissionMode;
  model?: string;
  prompt?: string;
  help: boolean;
}

interface ActiveConfig {
  provider: ProviderId;
  cwd: string;
  mode: PermissionMode;
}

interface RenderState {
  wroteMessage: boolean;
}

const colorEnabled = stdout.isTTY && process.env["NO_COLOR"] === undefined;
const io = createInterface({ input: stdin, output: stdout, terminal: stdout.isTTY });
const sessions = new Map<ProviderId, AgentSession>();
const models = new Map<ProviderId, string>();
let config: ActiveConfig | undefined;
let session: AgentSession | undefined;
let activeTurn: Turn | undefined;
let providerStatuses: ProviderStatus[] | undefined;
let shuttingDown = false;

io.on("SIGINT", handleInterrupt);

try {
  await main();
} catch (error) {
  if (!shuttingDown) printError(error);
  process.exitCode = shuttingDown ? 0 : 1;
} finally {
  shuttingDown = true;
  await Promise.all([...sessions.values()].map((value) => value.close().catch(() => undefined)));
  io.close();
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === "serve") {
    await runServe(argv.slice(1));
    return;
  }
  const options = parseArgs(argv);
  if (options.help) {
    printHelp();
    return;
  }

  const provider = options.provider ?? await pickProvider();
  config = { provider, cwd: options.cwd, mode: options.mode };
  if (options.model) models.set(provider, options.model);
  printBanner();
  await activateProvider(provider);

  if (options.prompt) {
    await runTurnSafely(options.prompt);
  }
  await repl();
}

async function runServe(args: string[]): Promise<void> {
  const { startServer } = await import("@klein-kit/server");
  let port: number | undefined;
  let host: string | undefined;
  let token: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--port" || arg === "-p") port = Number(args[++i]);
    else if (arg === "--host" || arg === "-H") host = args[++i];
    else if (arg === "--token") token = args[++i];
    else if (arg === "--help" || arg === "-h") {
      console.log(`klein serve — host klein-kit sessions for remote clients

Usage:
  pnpm cli -- serve [--port <n>] [--host <addr>] [--token <secret>]

Defaults: port 12199 (0x2FA7 — International Klein Blue), host 0.0.0.0 so
phones on your network can pair by scanning the printed QR code; token
generated and printed below. Pass --host 127.0.0.1 to stay loopback-only and
reach it over SSH or Tailscale instead.`);
      return;
    } else {
      console.error(`unknown option "${arg}" — try: serve --help`);
      process.exitCode = 1;
      return;
    }
  }

  const bindHost = host ?? "0.0.0.0";
  const serveCwd = process.cwd();
  const server = await startServer({
    ...(port !== undefined ? { port } : {}),
    host: bindHost,
    ...(token !== undefined ? { token } : {}),
    projects: () => [{ name: serveCwd.split("/").pop() || serveCwd, path: serveCwd }],
    // The banner below covers the listening line; log session lifecycle only.
    log: (line) => {
      if (!line.startsWith("klein-kit server listening")) console.log(paint("dim", line));
    },
  });
  const reachableUrl = advertisedUrl(server.url, bindHost, server.port);
  console.log(`${paint("bold", "klein-kit server")} listening on ${paint("cyan", reachableUrl)}`);
  console.log(`token: ${paint("bold", server.token)}`);
  printPairingQr(reachableUrl, server.token);
  console.log(`\nconnect with:\n  const client = await connect("${reachableUrl}", { token: "${server.token}" });`);
  if (isLoopback(bindHost)) {
    console.log(paint("dim", "\nloopback bind — phones can't reach this; rerun without --host to pair over the network"));
  }
  console.log(paint("dim", "\nctrl-c to stop"));

  await new Promise<void>((resolve) => {
    io.on("SIGINT", () => {
      shuttingDown = true;
      void server.close().finally(resolve);
    });
  });
}

function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

/** The URL other devices should dial: wildcard binds advertise the LAN address. */
function advertisedUrl(url: string, bindHost: string, port: number): string {
  if (bindHost !== "0.0.0.0" && bindHost !== "::") return url;
  const lan = lanAddress();
  return lan === undefined ? url : url.replace(`//${bindHost}:${port}`, `//${lan}:${port}`);
}

/** Best non-internal IPv4: private LAN ranges first, then Tailscale CGNAT, then anything. */
function lanAddress(): string | undefined {
  const candidates: string[] = [];
  for (const addrs of Object.values(networkInterfaces())) {
    for (const addr of addrs ?? []) {
      if (addr.family === "IPv4" && !addr.internal) candidates.push(addr.address);
    }
  }
  const rank = (ip: string): number =>
    /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip) ? 0 : ip.startsWith("100.") ? 1 : 2;
  return candidates.sort((a, b) => rank(a) - rank(b))[0];
}

function pairingPayload(url: string, token: string): string {
  const name = hostname().replace(/\.local$/i, "") || "klein-kit server";
  const params = new URLSearchParams({ url, token, name });
  return `klein://connect?${params.toString()}`;
}

function printPairingQr(url: string, token: string): void {
  const block = renderUnicodeCompact(pairingPayload(url, token));
  console.log(`\n${block.split("\n").map((line) => `  ${line}`).join("\n")}\n`);
  console.log(paint("dim", "scan with Klein for iOS to pair this server"));
}

async function repl(): Promise<void> {
  while (!shuttingDown) {
    let input: string;
    try {
      input = (await io.question(`\n${paint("cyan", currentConfig().provider)} ${paint("bold", "›")} `)).trim();
    } catch (error) {
      if (shuttingDown) return;
      throw error;
    }
    if (!input) continue;

    if (input.startsWith("/")) {
      try {
        if (await handleCommand(input)) return;
      } catch (error) {
        printError(error);
      }
      continue;
    }
    await runTurnSafely(input);
  }
}

async function handleCommand(input: string): Promise<boolean> {
  const [command = "", ...args] = input.slice(1).trim().split(/\s+/);
  switch (command.toLowerCase()) {
    case "exit":
    case "quit":
    case "q":
      return true;
    case "help":
    case "?":
      printCommands();
      return false;
    case "status":
      printStatus();
      return false;
    case "providers":
      await printProviders(true);
      return false;
    case "switch":
    case "use": {
      const provider = args[0] ? parseProvider(args[0]) : await askForProvider();
      await activateProvider(provider);
      return false;
    }
    case "new":
      await activateProvider(currentConfig().provider, true);
      return false;
    case "model":
      if (args.length === 0) {
        const model = models.get(currentConfig().provider);
        console.log(`${paint("bold", "model")} ${model ?? paint("dim", "provider default")}`);
        console.log(paint("dim", "Use /model <provider-specific model name> to change it."));
      } else {
        await setActiveModel(args.join(" "));
      }
      return false;
    case "clear":
      stdout.write(stdout.isTTY ? "\x1b[2J\x1b[H" : "\n");
      printBanner();
      return false;
    default:
      throw new Error(`Unknown command /${command}. Try /help.`);
  }
}

async function activateProvider(provider: ProviderId, fresh = false): Promise<void> {
  const existing = sessions.get(provider);
  if (existing && !fresh) {
    session = existing;
    currentConfig().provider = provider;
    console.log(`${paint("green", "◆")} Switched to ${paint("bold", provider)} ${paint("dim", "· conversation restored")}`);
    return;
  }

  if (existing) {
    sessions.delete(provider);
    if (session === existing) session = undefined;
    await existing.close();
  }

  stdout.write(`${paint("dim", "◇")} Connecting to ${paint("bold", provider)}…`);
  try {
    const selectedModel = models.get(provider);
    const next = await createAgent({
      provider,
      cwd: currentConfig().cwd,
      permissionMode: currentConfig().mode,
      onPermissionRequest: approve,
      ...(selectedModel !== undefined ? { model: selectedModel } : {}),
    });
    sessions.set(provider, next);
    session = next;
    currentConfig().provider = provider;
    stdout.write(`\r${paint("green", "◆")} ${paint("bold", provider)} ready${clearLineTail()}\n`);
  } catch (error) {
    stdout.write(`\r${paint("red", "×")} Could not start ${paint("bold", provider)}${clearLineTail()}\n`);
    throw error;
  }
}

async function runTurnSafely(prompt: string): Promise<void> {
  try {
    await runTurn(prompt);
  } catch (error) {
    printError(error);
  }
}

async function runTurn(prompt: string): Promise<void> {
  if (!session) throw new Error("No active agent session.");
  const startedAt = Date.now();
  const state: RenderState = { wroteMessage: false };
  stdout.write(`\n${paint("magenta", "◆")} ${paint("bold", session.provider)}\n`);

  const selectedModel = models.get(session.provider);
  const turn = session.capabilities.midSessionModelChange === "none" && selectedModel
    ? session.prompt(prompt, { model: selectedModel })
    : session.prompt(prompt);
  activeTurn = turn;
  try {
    for await (const event of turn) render(event, state);
    const result = await turn;
    if (!state.wroteMessage && result.text) stdout.write(`${result.text}\n`);

    const elapsed = formatDuration(Date.now() - startedAt);
    const files = `${result.filesChanged.length} file${result.filesChanged.length === 1 ? "" : "s"}`;
    const tokens = result.usage?.outputTokens === undefined
      ? ""
      : ` · ${formatNumber(result.usage.outputTokens)} tokens`;
    stdout.write(`\n${paint("dim", `── ${result.stopReason} · ${elapsed} · ${files}${tokens}`)}\n`);
  } finally {
    activeTurn = undefined;
  }
}

function render(event: AgentEvent, state: RenderState): void {
  switch (event.type) {
    case "message.delta":
      state.wroteMessage = true;
      stdout.write(event.text);
      break;
    case "reasoning.delta":
      stdout.write(paint("dim", event.text));
      break;
    case "checklist.updated":
      stdout.write(`\n${paint("yellow", event.source === "plan" ? "Plan" : "Todos")}\n`);
      for (const item of event.items) {
        const marker = item.status === "completed" ? paint("green", "✓") : item.status === "in_progress" ? paint("yellow", "◆") : paint("dim", "○");
        stdout.write(`  ${marker} ${item.text}\n`);
      }
      break;
    case "tool.started":
      stdout.write(`\n${paint("cyan", "›")} ${event.tool.title ?? event.tool.name}\n`);
      break;
    case "file.changed":
      for (const change of event.changes) {
        stdout.write(`${paint("green", "+")} ${change.kind.padEnd(6)} ${change.path}\n`);
      }
      break;
    case "subagent.started":
      stdout.write(`\n${paint("cyan", "◇")} Subagent${event.subagent.name ? ` ${event.subagent.name}` : ""} started\n`);
      break;
    case "model.changed":
      models.set(event.provider, event.model);
      break;
    case "notice":
      stdout.write(`\n${event.level === "error" ? paint("red", "!") : paint("yellow", "!")} ${event.message}\n`);
      break;
    default:
      break;
  }
}

async function setActiveModel(model: string): Promise<void> {
  if (!session) throw new Error("No active agent session.");
  const provider = session.provider;
  if (session.capabilities.midSessionModelChange === "none") {
    models.set(provider, model);
    console.log(`${paint("green", "◆")} ${paint("bold", provider)} will use ${paint("bold", model)} on the next turn.`);
    return;
  }

  await session.setModel(model);
  models.set(provider, model);
  console.log(`${paint("green", "◆")} ${paint("bold", provider)} is now using ${paint("bold", model)}.`);
}

async function approve(request: PermissionRequest): Promise<PermissionResponse> {
  stdout.write(`\n${paint("yellow", "┌ Permission required")}\n`);
  stdout.write(`${paint("yellow", "│")} ${request.kind} · ${request.title}\n`);
  if (request.command) stdout.write(`${paint("yellow", "│")} ${paint("bold", request.command)}\n`);
  for (const change of request.changes ?? []) {
    stdout.write(`${paint("yellow", "│")} ${change.kind} ${change.path}\n`);
  }
  const answer = (await io.question(`${paint("yellow", "└")} Allow? ${paint("bold", "[y]es [a]lways [N]o")} `)).trim().toLowerCase();
  if (answer === "a" || answer === "always") return { behavior: "allow", scope: "session" };
  if (answer === "y" || answer === "yes") return { behavior: "allow", scope: "once" };
  return { behavior: "deny" };
}

async function pickProvider(): Promise<ProviderId> {
  stdout.write(`${paint("dim", "◇")} Finding local agents…`);
  const statuses = await getProviderStatuses(true);
  stdout.write(`\r${clearLineTail()}`);
  const available = statuses.find((status) => status.installed && status.authenticated !== false);
  if (available) return available.provider;
  throw new Error(`No usable agent found. Install one of: ${PROVIDER_IDS.join(", ")}`);
}

async function askForProvider(): Promise<ProviderId> {
  await printProviders(false);
  const answer = await io.question(`${paint("cyan", "switch to")} › `);
  return parseProvider(answer.trim());
}

async function printProviders(refresh: boolean): Promise<void> {
  const statuses = await getProviderStatuses(refresh);
  console.log(`\n${paint("bold", "Local providers")}`);
  for (const status of statuses) {
    const active = status.provider === currentConfig().provider;
    const marker = active ? paint("cyan", "◆") : status.installed ? paint("green", "●") : paint("dim", "○");
    const version = status.version ? ` ${paint("dim", `v${status.version}`)}` : "";
    const auth = status.authenticated === false ? paint("red", " · logged out") : "";
    console.log(`  ${marker} ${status.provider}${version}${auth}${active ? paint("cyan", " · active") : ""}`);
  }
  console.log();
}

async function getProviderStatuses(refresh: boolean): Promise<ProviderStatus[]> {
  if (refresh || !providerStatuses) providerStatuses = await detectProviders();
  return providerStatuses;
}

function printBanner(): void {
  const active = currentConfig();
  console.log(`
${paint("cyan", "◆")} ${paint("bold", "KLEIN")} ${paint("dim", "coding agent")}
  ${paint("dim", "provider")}  ${active.provider}
  ${paint("dim", "model")}     ${models.get(active.provider) ?? "provider default"}
  ${paint("dim", "mode")}      ${active.mode}
  ${paint("dim", "workspace")} ${shortPath(active.cwd)}

${paint("dim", "Type a task · /switch to change agent · /help for commands")}`);
}

function printStatus(): void {
  const active = currentConfig();
  console.log(`
${paint("bold", "Session")}
  provider   ${active.provider}
  model      ${models.get(active.provider) ?? paint("dim", "provider default")}
  native id  ${session?.nativeSessionId ?? paint("dim", "pending")}
  mode       ${active.mode}
  workspace  ${shortPath(active.cwd)}
  parked     ${[...sessions.keys()].filter((provider) => provider !== active.provider).join(", ") || paint("dim", "none")}`);
}

function printCommands(): void {
  console.log(`
${paint("bold", "Commands")}
  /switch [provider]  switch agent; restores its conversation
  /providers          show installed local agents
  /model [name]       show or change the active provider's model
  /new                reset the active agent's conversation
  /status             show session and workspace details
  /clear              clear the screen
  /exit               close every session and quit`);
}

function parseArgs(args: string[]): CliOptions {
  let provider: ProviderId | undefined;
  let cwd = process.cwd();
  let mode: PermissionMode = "ask";
  let model: string | undefined;
  let help = false;
  const prompt: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--") continue;
    if (arg === "--help" || arg === "-h") help = true;
    else if (arg === "--provider" || arg === "-p") provider = parseProvider(requireValue(args, ++index, arg));
    else if (arg === "--cwd" || arg === "-C") cwd = resolve(requireValue(args, ++index, arg));
    else if (arg === "--mode" || arg === "-m") mode = parseMode(requireValue(args, ++index, arg));
    else if (arg === "--model") model = requireValue(args, ++index, arg);
    else if (arg?.startsWith("-")) throw new Error(`Unknown option: ${arg}`);
    else if (arg !== undefined) prompt.push(arg);
  }

  return {
    cwd,
    mode,
    help,
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(prompt.length ? { prompt: prompt.join(" ") } : {}),
  };
}

function requireValue(args: string[], index: number, flag: string): string {
  const value = args[index];
  if (!value) throw new Error(`${flag} needs a value`);
  return value;
}

function parseProvider(value: string): ProviderId {
  if (PROVIDER_IDS.includes(value as ProviderId)) return value as ProviderId;
  throw new Error(`Unknown provider "${value}". Choose: ${PROVIDER_IDS.join(", ")}`);
}

function parseMode(value: string): PermissionMode {
  if (value === "read-only" || value === "ask" || value === "accept-edits" || value === "full-auto") return value;
  throw new Error(`Unknown permission mode "${value}".`);
}

function currentConfig(): ActiveConfig {
  if (!config) throw new Error("CLI is not initialized.");
  return config;
}

function handleInterrupt(): void {
  if (activeTurn) {
    stdout.write(`\n${paint("yellow", "Interrupting agent…")}\n`);
    void activeTurn.interrupt();
    return;
  }
  shuttingDown = true;
  stdout.write(`\n${paint("dim", "Closing sessions…")}\n`);
  io.close();
}

function printError(error: unknown): void {
  console.error(`${paint("red", "×")} ${error instanceof Error ? error.message : String(error)}`);
}

function printHelp(): void {
  console.log(`klein — a tiny coding agent powered by klein-kit

Usage:
  pnpm cli -- [options] [task]
  pnpm cli -- serve [--port <n>] [--host <addr>] [--token <secret>]

Options:
  -p, --provider <id>  codex | claude | opencode | cursor | pi | antigravity
  -C, --cwd <path>     agent working directory (default: current directory)
  -m, --mode <mode>    read-only | ask | accept-edits | full-auto
      --model <name>   provider-specific model name
  -h, --help           show this help

Inside a session, use /switch <provider> to change agents and /model <name>
to change the active provider's model.`);
}

function shortPath(path: string): string {
  const home = homedir();
  return path === home ? "~" : path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

function formatDuration(milliseconds: number): string {
  if (milliseconds < 1_000) return `${milliseconds}ms`;
  if (milliseconds < 60_000) return `${(milliseconds / 1_000).toFixed(1)}s`;
  return `${Math.floor(milliseconds / 60_000)}m ${Math.round((milliseconds % 60_000) / 1_000)}s`;
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat("en", { notation: value >= 10_000 ? "compact" : "standard" }).format(value);
}

function clearLineTail(): string {
  return stdout.isTTY ? "\x1b[K" : "";
}

type Paint = "bold" | "dim" | "red" | "green" | "yellow" | "cyan" | "magenta";

function paint(style: Paint, text: string): string {
  if (!colorEnabled) return text;
  const codes: Record<Paint, number> = {
    bold: 1,
    dim: 2,
    red: 31,
    green: 32,
    yellow: 33,
    cyan: 36,
    magenta: 35,
  };
  return `\x1b[${codes[style]}m${text}\x1b[0m`;
}
