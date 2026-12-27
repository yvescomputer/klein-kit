#!/usr/bin/env node
import { randomBytes, X509Certificate } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { PermissionMode } from "@klein-kit/core";
import { generate } from "selfsigned";
import { renderUnicodeCompact } from "uqr";
import { isTailscaleIpv4 } from "@klein-kit/protocol";
import { tailscaleAddress } from "./addresses.js";
import { DEFAULT_ATTACH_HOSTS } from "./attachments.js";
import { McpKeyring, fileMcpStore } from "./mcp-keys.js";
import { startServer } from "./server.js";
import { fileSessionStore } from "./session-records.js";

const USAGE = `Usage: klein serve [options]
       klein mcp [status|on|off|keys|create-key <name>|revoke-key <id>]
       klein token

Host coding-agent sessions on this machine for Klein on a phone or another
computer. Prints a QR code to pair the Klein iOS app.

The same server can host an MCP endpoint (/mcp) so MCP clients such as
Claude, Cursor or ChatGPT can run the agents here. Turn it on and manage its
API keys in Klein → Settings → Tools and MCP, or with \`klein mcp\`.

Options:
  --project <path>   Only allow work inside this folder (repeatable; default: any
                     folder, with recently used ones suggested to clients)
  --port <n>         Port to listen on (default 12199)
  --host <address>   Address to bind (default: this machine's Tailscale IPv4;
                     Tailscale is required for remote access)
  --local            Bind 127.0.0.1 only (for local testing)
  --modes <list>     Permission modes clients may use, comma-separated
                     (auto, full-access)
  --no-tls           Plain ws:// (phones require TLS)
  --rotate-token     Mint a new token, unpairing every device
  --show-token       Print the pairing token, QR code and link even when the
                     output is not a terminal (a service log, say)
  --idle-timeout <min>
                     Close a session's agent after this many idle minutes with
                     nobody attached (default 30; 0 never). MCP clients bring
                     it back on their next message.
  --retain <min>     Keep a closed session's history this long (default 5)
  --attach-dir <path>
                     MCP clients may attach files from this folder by path
                     (repeatable; a session's own folder and --project folders
                     always work)
  --attach-allow-host <host>
                     Hosts MCP clients may attach files from by https URL
                     (repeatable; "*.example.com" covers subdomains, "*" any,
                     "none" turns URL attachments off; default:
                     ${DEFAULT_ATTACH_HOSTS.join(", ")})
  --compute          Let paired clients run shell commands and sync isolated
                     workspaces as this user. Requires Full access. Off by default.
  --max-tasks <n>    Concurrent background tasks (default unlimited)
  --max-cpu <n>      Stop accepting work above this CPU percentage
  --reserve-gb <n>   Keep this much available memory before starting work
  --specialty <tag>  Preferred workload, for example builds (repeatable)
  --max-upload-mb <n>
                     Largest attachment or upload, MiB (default 25)
  -h, --help         Show this help

klein token          Print the pairing token (for a server running as a service)

klein mcp:
  status                       Whether MCP is on, its URL hint, and its keys
  on | off                     Serve MCP clients, or stop
  public-url <url|none>        Record the address MCP clients should use
  keys                         List API keys
  create-key <name> [--max-mode <mode>]
                               Mint a key (printed once); mode caps what
                               sessions it can run (auto or full-access, default auto)
  revoke-key <id or prefix>    Revoke a key

Changes reach a running \`klein serve\` right away.
`;

interface Identity {
  token: string;
  cert?: string;
  key?: string;
}

const MODES: PermissionMode[] = ["read-only", "ask", "accept-edits", "full-auto"];

// Persist the original protocol IDs so existing server configurations stay valid.
function cliMode(value: string): PermissionMode {
  if (value === "auto" || value === "accept-edits") return "accept-edits";
  if (value === "full-access" || value === "full-auto") return "full-auto";
  throw new Error("Choose auto or full-access.");
}

function modeLabel(mode: PermissionMode): string {
  return mode === "full-auto" ? "Full access" : mode === "accept-edits" ? "Auto" : "Restricted";
}

function configDir(): string {
  const base = process.env["XDG_CONFIG_HOME"] ?? join(homedir(), ".config");
  return join(base, "klein-serve");
}

/** Token and TLS identity survive restarts, so a paired phone stays paired. */
function loadIdentity(): Identity | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(configDir(), "identity.json"), "utf8")) as Identity;
    return typeof parsed.token === "string" && parsed.token ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function saveIdentity(identity: Identity): void {
  const dir = configDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "identity.json"), JSON.stringify(identity, null, 2), { mode: 0o600 });
}

/** Most recent first; enough to cover a working week of projects. */
const MAX_RECENT_FOLDERS = 20;

function loadRecentFolders(): string[] {
  try {
    const parsed = JSON.parse(readFileSync(join(configDir(), "recent-folders.json"), "utf8")) as unknown;
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

function saveRecentFolders(folders: string[]): void {
  const dir = configDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "recent-folders.json"), JSON.stringify(folders, null, 2), { mode: 0o600 });
}

function mcpStorePath(): string {
  return join(configDir(), "mcp.json");
}

function sessionsPath(): string {
  return join(configDir(), "sessions.json");
}

interface PersistedServeSettings {
  permissionModes?: PermissionMode[] | null;
  idleSessionTimeoutMs?: number;
  retainClosedMs?: number;
  maxUploadBytes?: number;
  attachAllowHosts?: string[];
}

function loadServeSettings(): PersistedServeSettings {
  try {
    const parsed = JSON.parse(readFileSync(join(configDir(), "settings.json"), "utf8")) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const record = parsed as Record<string, unknown>;
    const out: PersistedServeSettings = {};
    if (record["permissionModes"] === null) {
      out.permissionModes = null;
    } else if (Array.isArray(record["permissionModes"])) {
      const valid = record["permissionModes"].filter((m): m is PermissionMode => typeof m === "string" && MODES.includes(m as PermissionMode));
      if (valid.length > 0) out.permissionModes = valid;
    }
    if (typeof record["idleSessionTimeoutMs"] === "number" && Number.isFinite(record["idleSessionTimeoutMs"]) && record["idleSessionTimeoutMs"] >= 0) {
      out.idleSessionTimeoutMs = Math.round(record["idleSessionTimeoutMs"]);
    }
    if (typeof record["retainClosedMs"] === "number" && Number.isFinite(record["retainClosedMs"]) && record["retainClosedMs"] >= 0) {
      out.retainClosedMs = Math.round(record["retainClosedMs"]);
    }
    if (typeof record["maxUploadBytes"] === "number" && Number.isFinite(record["maxUploadBytes"]) && record["maxUploadBytes"] >= 1024 * 1024) {
      out.maxUploadBytes = Math.floor(record["maxUploadBytes"]);
    }
    if (Array.isArray(record["attachAllowHosts"]) && record["attachAllowHosts"].every((h) => typeof h === "string")) {
      out.attachAllowHosts = record["attachAllowHosts"];
    }
    return out;
  } catch {
    return {};
  }
}

function saveServeSettings(settings: PersistedServeSettings): void {
  const dir = configDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "settings.json"), JSON.stringify(settings, null, 2), { mode: 0o600 });
}

/** Whole minutes from a flag, as ms. */
function minutesFlag(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const minutes = Number(value);
  if (!Number.isFinite(minutes) || minutes < 0) throw new Error(`--${name} takes a number of minutes, 0 or more`);
  return Math.round(minutes * 60_000);
}

function certUsable(cert: string | undefined): cert is string {
  if (cert === undefined) return false;
  try {
    return new Date(new X509Certificate(cert).validTo).getTime() > Date.now() + 86_400_000;
  } catch {
    return false;
  }
}

async function createTls(): Promise<{ cert: string; key: string }> {
  const notBeforeDate = new Date();
  const notAfterDate = new Date(notBeforeDate);
  notAfterDate.setFullYear(notAfterDate.getFullYear() + 10);
  const pems = await generate([{ name: "commonName", value: "Klein server" }], {
    keyType: "ec",
    curve: "P-256",
    algorithm: "sha256",
    notBeforeDate,
    notAfterDate,
  });
  return { cert: pems.cert, key: pems.private };
}

/** The server's URL with its wildcard bind address swapped for one clients can reach. */
function advertised(url: string, address: string): string {
  const parsed = new URL(url);
  parsed.hostname = address.includes(":") ? `[${address}]` : address;
  return parsed.toString();
}

async function serve(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      project: { type: "string", multiple: true },
      port: { type: "string" },
      host: { type: "string" },
      local: { type: "boolean" },
      modes: { type: "string" },
      compute: { type: "boolean" },
      "max-tasks": { type: "string" },
      "max-cpu": { type: "string" },
      "reserve-gb": { type: "string" },
      specialty: { type: "string", multiple: true },
      "no-tls": { type: "boolean" },
      "rotate-token": { type: "boolean" },
      "show-token": { type: "boolean" },
      "idle-timeout": { type: "string" },
      retain: { type: "string" },
      "attach-dir": { type: "string", multiple: true },
      "attach-allow-host": { type: "string", multiple: true },
      "max-upload-mb": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
  });
  if (values.help) {
    process.stdout.write(USAGE);
    return;
  }

  const folder = (path: string) => ({ name: basename(path) || path, path });
  // Without --project any folder is allowed; recently used ones are offered to clients.
  const projects = values.project?.length ? values.project.map((path) => folder(resolve(path))) : undefined;
  let recentFolders = loadRecentFolders();
  const useFolder = (path: string): void => {
    if (recentFolders[0] === path) return;
    recentFolders = [path, ...recentFolders.filter((entry) => entry !== path)].slice(0, MAX_RECENT_FOLDERS);
    try {
      saveRecentFolders(recentFolders);
    } catch {
      // Suggestions only; a read-only config dir costs nothing else.
    }
  };
  const savedSettings = loadServeSettings();
  const port = values.port !== undefined ? Number(values.port) : 12199;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`invalid port: ${values.port}`);
  const flagModes = values.modes?.split(",").map((mode) => cliMode(mode.trim()));
  const permissionModes = flagModes ?? (savedSettings.permissionModes ?? undefined);
  if (values.compute && permissionModes && !permissionModes.includes("full-auto")) {
    throw new Error("--compute needs Full access enabled on this host");
  }
  const limit = (key: "max-tasks" | "max-cpu" | "reserve-gb", max: number) => {
    const value = Number(values[key]);
    if (!Number.isInteger(value) || value < 1 || value > max) throw new Error(`--${key} must be between 1 and ${max}`);
    return value;
  };
  const budget = {
    ...(values["max-tasks"] !== undefined && { maxTasks: limit("max-tasks", 100) }),
    ...(values["max-cpu"] !== undefined && { maxCpuPercent: limit("max-cpu", 100) }),
    ...(values["reserve-gb"] !== undefined && { reserveMemoryGB: limit("reserve-gb", 65536) }),
  };
  let host: string;
  if (values.local) {
    host = "127.0.0.1";
  } else if (values.host !== undefined) {
    host = values.host;
  } else {
    const ts = tailscaleAddress();
    if (ts === undefined) {
      throw new Error(
        "Tailscale is required for Klein Remote. Install and sign in to Tailscale (https://tailscale.com), then run `klein serve` again. (Pass --local for 127.0.0.1 testing.)",
      );
    }
    host = ts;
  }
  const idleSessionTimeoutMs = minutesFlag(values["idle-timeout"], "idle-timeout") ?? savedSettings.idleSessionTimeoutMs;
  const retainClosedMs = minutesFlag(values.retain, "retain") ?? savedSettings.retainClosedMs;
  const attachDirs = (values["attach-dir"] ?? []).map((path) => resolve(path));
  const allowHostsFlag = values["attach-allow-host"]?.flatMap((entry) => entry.split(",")).map((entry) => entry.trim()).filter(Boolean);
  const attachAllowHosts = allowHostsFlag === undefined
    ? savedSettings.attachAllowHosts
    : allowHostsFlag.includes("none") ? [] : allowHostsFlag;
  let maxUploadBytes: number | undefined = savedSettings.maxUploadBytes;
  if (values["max-upload-mb"] !== undefined) {
    const mb = Number(values["max-upload-mb"]);
    if (!Number.isFinite(mb) || mb <= 0 || mb > 2048) throw new Error("--max-upload-mb takes a size in MiB, up to 2048");
    maxUploadBytes = Math.floor(mb * 1024 * 1024);
  }
  // Pairing secrets stay out of logs: printed only to a terminal, or on request.
  const showToken = values["show-token"] === true || process.stdout.isTTY === true;
  // A wildcard bind isn't an address anyone can dial: advertise one that is.
  const wildcard = host === "0.0.0.0" || host === "::" || host === "[::]";

  let identity = loadIdentity();
  if (identity === undefined || values["rotate-token"]) {
    identity = { ...identity, token: randomBytes(24).toString("base64url") };
  }
  const tls = !values["no-tls"];
  if (tls && !(certUsable(identity.cert) && identity.key)) {
    identity = { ...identity, ...(await createTls()) };
  }
  saveIdentity(identity);

  let server: Awaited<ReturnType<typeof startServer>>;
  try {
    server = await startServer({
      host,
      port,
      token: identity.token,
      machine: {
        allowCompute: () => values.compute === true,
        budget: () => budget,
        specialties: () => values.specialty ?? [],
        directory: join(configDir(), "compute"),
      },
      ...(projects !== undefined
        ? { projects: () => projects }
        : {
            suggestedProjects: () => recentFolders.filter((path) => existsSync(path)).map(folder),
            onFolderUsed: useFolder,
          }),
      ...(permissionModes !== undefined ? { permissionModes } : {}),
      ...(tls && identity.cert !== undefined && identity.key !== undefined
        ? { tls: { cert: identity.cert, key: identity.key } }
        : {}),
      mcp: fileMcpStore(mcpStorePath()),
      sessionRecords: fileSessionStore(sessionsPath()),
      ...(idleSessionTimeoutMs !== undefined ? { idleSessionTimeoutMs } : {}),
      ...(retainClosedMs !== undefined ? { retainClosedMs } : {}),
      ...(attachDirs.length > 0 ? { attachDirs } : {}),
      ...(attachAllowHosts !== undefined ? { attachAllowHosts } : {}),
      ...(maxUploadBytes !== undefined ? { maxUploadBytes } : {}),
      onSettingsChange: (updated) => {
        try {
          saveServeSettings({
            permissionModes: updated.permissionModes,
            ...(updated.idleSessionTimeoutMs !== undefined ? { idleSessionTimeoutMs: updated.idleSessionTimeoutMs } : {}),
            ...(updated.retainClosedMs !== undefined ? { retainClosedMs: updated.retainClosedMs } : {}),
            ...(updated.maxUploadBytes !== undefined ? { maxUploadBytes: updated.maxUploadBytes } : {}),
            ...(updated.attachAllowHosts !== undefined ? { attachAllowHosts: updated.attachAllowHosts } : {}),
          });
        } catch {
          // Read-only config dir: live update still holds for this run.
        }
      },
      log: (line) => process.stderr.write(`${new Date().toISOString()} ${line}\n`),
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
      // The desktop app's remote server binds the same Tailscale address on the same default port.
      const likely = port === 12199 ? ` The Klein desktop app's Remote Access server uses it too; turn that off, or` : "";
      throw new Error(`port ${port} on ${host} is already in use.${likely || " Stop what holds it, or"} pass --port <n>.`);
    }
    throw error;
  }
  const url = wildcard ? advertised(server.url, tailscaleAddress() ?? hostname()) : server.url;
  const advertisedIp = wildcard ? tailscaleAddress() : host;
  const pairCode = advertisedIp !== undefined && isTailscaleIpv4(advertisedIp)
    ? server.createPairCode(advertisedIp)
    : undefined;

  const name = hostname().replace(/\.local$/i, "") || "Klein";
  const params = new URLSearchParams({ url, token: server.token, name });
  if (server.certFingerprint !== undefined) params.set("fp", server.certFingerprint);
  const link = `klein://connect?${params.toString()}`;

  process.stdout.write(`\nKlein server listening on ${url}\n`);
  process.stdout.write(
    projects !== undefined
      ? `Projects: ${projects.map((project) => project.path).join(", ")}\n`
      : "Folders: any on this machine (limit with --project)\n",
  );
  if (server.certFingerprint !== undefined) {
    process.stdout.write(`Certificate SHA-256: ${server.certFingerprint}\n`);
  }
  if (showToken) {
    process.stdout.write(`Token: ${server.token}\n\n`);
    if (pairCode !== undefined) {
      process.stdout.write(`PC / Mac Pair Code (valid 10 min):  ${pairCode.code}\n`);
      process.stdout.write("Enter this code in Klein → Connect Computer on any PC/Mac in your Tailscale.\n\n");
    }
    if (tls) {
      process.stdout.write("iPhone / iPad — scan with the Klein iOS app (requires Tailscale):\n\n");
      process.stdout.write(`${renderUnicodeCompact(link, { border: 2 })}\n\n`);
    } else {
      process.stdout.write("Phones need TLS; drop --no-tls to pair one.\n\n");
    }
    // The link fills in every field of the desktop's Connections form at once.
    process.stdout.write(`Direct link: ${link}\n`);
  } else {
    process.stdout.write("Token: hidden (output is not a terminal). Run `klein token` to see it, or pass --show-token.\n");
  }
  if (idleSessionTimeoutMs !== undefined) {
    process.stdout.write(
      idleSessionTimeoutMs === 0
        ? "Idle sessions: kept open\n"
        : `Idle sessions: closed after ${Math.round(idleSessionTimeoutMs / 60_000)} min\n`,
    );
  }
  if (attachDirs.length > 0) process.stdout.write(`Attachment folders: ${attachDirs.join(", ")}\n`);
  const hosts = attachAllowHosts ?? DEFAULT_ATTACH_HOSTS;
  process.stdout.write(hosts.length > 0 ? `Attachment URLs from: ${hosts.join(", ")}\n` : "Attachment URLs: off\n");
  const mcp = new McpKeyring(fileMcpStore(mcpStorePath()));
  const mcpUrl = wildcard ? advertised(server.mcpUrl, tailscaleAddress() ?? hostname()) : server.mcpUrl;
  process.stdout.write(
    mcp.enabled
      ? `MCP: on at ${mcp.publicUrl ?? mcpUrl} (${mcp.keys().length} API key${mcp.keys().length === 1 ? "" : "s"})\n`
      : "MCP: off (turn on in Klein → Settings → Tools and MCP, or `klein mcp on`)\n",
  );
  process.stdout.write("Ctrl+C to stop.\n");

  let stopping = false;
  const stop = () => {
    if (stopping) process.exit(1);
    stopping = true;
    process.stdout.write("\nStopping…\n");
    void server.close().then(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

function mcpCommand(argv: string[]): void {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { "max-mode": { type: "string" }, help: { type: "boolean", short: "h" } },
    allowPositionals: true,
    strict: true,
  });
  const [action = "status", ...rest] = positionals;
  if (values.help) {
    process.stdout.write(USAGE);
    return;
  }
  const keyring = new McpKeyring(fileMcpStore(mcpStorePath()));
  const listKeys = () => {
    const keys = keyring.keys();
    if (keys.length === 0) {
      process.stdout.write("No API keys. Create one with `klein mcp create-key <name>`.\n");
      return;
    }
    for (const key of keys) {
      const used = key.lastUsedAt !== undefined ? `last used ${new Date(key.lastUsedAt).toISOString()}` : "never used";
      process.stdout.write(`${key.id}  ${key.prefix}…  ${key.name}  (up to ${modeLabel(key.maxMode)}, ${used})\n`);
    }
  };
  switch (action) {
    case "status":
      process.stdout.write(`MCP is ${keyring.enabled ? "on" : "off"}.\n`);
      if (keyring.publicUrl !== undefined) process.stdout.write(`Public URL: ${keyring.publicUrl}\n`);
      listKeys();
      return;
    case "on":
    case "off":
      keyring.configure({ enabled: action === "on" });
      process.stdout.write(`MCP is ${action}.\n`);
      return;
    case "public-url": {
      const [value] = rest;
      if (value === undefined) throw new Error("usage: klein mcp public-url <url|none>");
      keyring.configure({ publicUrl: value === "none" ? null : value });
      process.stdout.write(value === "none" ? "Public URL cleared.\n" : `Public URL: ${keyring.publicUrl}\n`);
      return;
    }
    case "keys":
      listKeys();
      return;
    case "create-key": {
      const name = rest.join(" ");
      const maxMode = cliMode(values["max-mode"] ?? "auto");
      const { key, secret } = keyring.create(name, maxMode);
      process.stdout.write(`Created "${key.name}" (up to ${modeLabel(key.maxMode)}). It is shown only once:\n\n${secret}\n\n`);
      if (!keyring.enabled) process.stdout.write("MCP is off; turn it on with `klein mcp on`.\n");
      return;
    }
    case "revoke-key": {
      const [target] = rest;
      if (target === undefined) throw new Error("usage: klein mcp revoke-key <id or prefix>");
      const matches = keyring.keys().filter((key) => key.id === target || key.prefix.startsWith(target) || target.startsWith(key.prefix));
      if (matches.length !== 1) {
        throw new Error(matches.length === 0 ? `no key matches "${target}"` : `"${target}" matches several keys; use the id`);
      }
      keyring.revoke(matches[0]!.id);
      process.stdout.write(`Revoked "${matches[0]!.name}".\n`);
      return;
    }
    default:
      throw new Error(`unknown mcp command "${action}"`);
  }
}

/** The pairing token a `klein serve` on this machine uses (it survives restarts). */
function tokenCommand(): void {
  const identity = loadIdentity();
  if (identity === undefined) throw new Error("no token yet: `klein serve` mints one on its first start");
  process.stdout.write(`${identity.token}\n`);
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "serve") return serve(rest);
  if (command === "mcp") return mcpCommand(rest);
  if (command === "token") return tokenCommand();
  if (command === undefined || command === "-h" || command === "--help" || command === "help") {
    process.stdout.write(USAGE);
    return;
  }
  // Both this package and the desktop app install a `klein`; whichever is first on PATH answers.
  const app = command.startsWith("-")
    ? ""
    : '. This klein, from @klein-kit/server, only serves: "klein <folder>" comes with the Klein desktop app';
  throw new Error(`unknown command "${command}"${app}`);
}

main().catch((error: unknown) => {
  process.stderr.write(`klein: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
