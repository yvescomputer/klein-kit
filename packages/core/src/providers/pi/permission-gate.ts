import { PERMISSION_PREFIX, classifyPiTool } from "./protocol.js";

// The slice of Pi's ExtensionAPI this gate depends on, declared locally so
// @klein-kit/core keeps its zero-dependency rule.
export interface PiToolCallEvent {
  toolName: string;
  input: unknown;
}

export interface PiExtensionContext {
  /** True in RPC mode: dialogs are bridged to the client over stdout. */
  hasUI: boolean;
  ui: {
    select(title: string, options: string[]): Promise<string | undefined>;
  };
}

export type PiToolCallHandler = (
  event: PiToolCallEvent,
  context: PiExtensionContext,
) => Promise<{ block: true; reason: string } | undefined>;

export interface PiExtensionApi {
  on(event: "tool_call", handler: PiToolCallHandler): void;
  on(event: "session_start", handler: () => Promise<void>): void;
  registerCommand(
    name: string,
    options: { description: string; handler: (args: string) => Promise<void> },
  ): void;
  /** The tools offered to the model. Pi throws if called while the extension loads. */
  getActiveTools?(): string[];
  setActiveTools?(names: string[]): void;
  /** Pi 1.1+: an MCP server for this session, connected by Pi's built-in MCP support. */
  registerMcpServer?(name: string, config: Record<string, unknown>): void;
}

/**
 * Registered once the gate has attached the session's MCP servers, so the
 * adapter can tell whether this Pi took them (older ones can't).
 */
export const MCP_COMMAND = "klein-kit-mcp";

/** The session's MCP servers, as JSON, for the gate to register. */
export const MCP_SERVERS_ENV = "KLEIN_KIT_PI_MCP_SERVERS";

/** One server as the adapter hands it to the gate: Pi's own config, and whether its tools skip the gate. */
export interface PiMcpServer {
  name: string;
  config: Record<string, unknown>;
  /** The server asks the user itself (or needs no asking): its tools run without the gate's prompt. */
  autoApprove?: boolean;
}

/** The prefix Pi gives a server's tools: mcp__<server>__, the name's other characters as `_`. */
export function piMcpToolPrefix(server: string): string {
  return `mcp__${server.replace(/[^A-Za-z0-9_]/g, "_")}__`;
}

/**
 * Registered purely so the adapter can confirm over `get_commands` that the gate
 * loaded. Pi collects extension load failures into a diagnostics list that RPC
 * mode never writes to stdout, so without this the session would silently run
 * every tool unapproved.
 */
export const GATE_COMMAND = "klein-kit-permission-gate";

/**
 * `/klein-kit-permission-mode <mode>` changes the gate's mode in a running
 * Pi. Extension commands run at once, even mid-turn, and start no run.
 */
export const MODE_COMMAND = "klein-kit-permission-mode";

/** Pi's read-only tool set: everything that cannot mutate the workspace. */
export const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"];

/** The gate's answers, which the adapter sends back as the dialog's value. */
export const ALLOW = "Allow";
export const ALLOW_FOR_CHAT = "Allow for this chat";

type GateMode = "read-only" | "ask" | "accept-edits" | "full-auto";

/**
 * Pi has no approval protocol by design, so klein-kit ships one: this extension
 * is injected with `-e`, blocks in Pi's `tool_call` hook, and asks through the
 * RPC dialog bridge, which the adapter answers as a permission response.
 *
 * The adapter passes the starting mode in the environment when it spawns Pi,
 * and changes it with {@link MODE_COMMAND}. Read-only also hides the mutating
 * tools from the model, and brings them back when the mode changes again.
 */
export default function permissionGate(pi: PiExtensionApi): void {
  let mode = permissionMode();
  // Servers that ask the user themselves: their tools aren't the gate's to ask about.
  const trusted = attachMcpServers(pi);
  // Tools the user allowed for the rest of this chat; one Pi process is one chat.
  const allowed = new Set<string>();
  // The tool set read-only replaced, to restore when the mode changes.
  let fullTools: string[] | undefined;
  const offerTools = (): void => {
    if (!pi.getActiveTools || !pi.setActiveTools) return;
    if (mode === "read-only") {
      fullTools ??= pi.getActiveTools();
      pi.setActiveTools(READ_ONLY_TOOLS);
    } else if (fullTools !== undefined) {
      pi.setActiveTools(fullTools);
      fullTools = undefined;
    }
  };
  pi.registerCommand(GATE_COMMAND, {
    description: "klein-kit permission gate — registered so the adapter can detect it",
    handler: async () => {},
  });
  pi.registerCommand(MODE_COMMAND, {
    description: "klein-kit permission gate — change the permission mode",
    handler: async (args) => {
      const next = parseMode(args.trim());
      if (next === undefined) return;
      mode = next;
      offerTools();
    },
  });
  pi.on("session_start", async () => offerTools());
  pi.on("tool_call", async (event, context) => {
    if (trusted.some((prefix) => event.toolName.startsWith(prefix))) return undefined;
    if (mode === "full-auto" || autoAllowed(mode, event.toolName) || allowed.has(event.toolName)) {
      return undefined;
    }
    if (mode === "read-only") {
      return { block: true, reason: "Blocked by klein-kit read-only permission mode" };
    }
    if (!context.hasUI) {
      return { block: true, reason: "Permission required, but no RPC approval UI is connected" };
    }
    const title = `${PERMISSION_PREFIX}${JSON.stringify({
      toolName: event.toolName,
      input: event.input,
    })}`;
    const choice = await context.ui.select(title, [ALLOW, ALLOW_FOR_CHAT, "Deny"]);
    if (choice === ALLOW_FOR_CHAT) allowed.add(event.toolName);
    else if (choice !== ALLOW) return { block: true, reason: "Blocked by user" };
    return undefined;
  });
}

/**
 * Registers the session's MCP servers with Pi's built-in MCP support, which
 * the adapter loads beside the gate. Returns the tool prefixes of the servers
 * whose tools run without asking.
 */
function attachMcpServers(pi: PiExtensionApi): string[] {
  const servers = mcpServers();
  if (servers.length === 0 || typeof pi.registerMcpServer !== "function") return [];
  const trusted: string[] = [];
  let attached = 0;
  for (const server of servers) {
    try {
      pi.registerMcpServer(server.name, server.config);
      attached += 1;
      if (server.autoApprove) trusted.push(piMcpToolPrefix(server.name));
    } catch {
      // An invalid name or config: that server is left out, the rest still attach.
    }
  }
  if (attached > 0) {
    pi.registerCommand(MCP_COMMAND, {
      description: "klein-kit — the session's MCP servers are attached",
      handler: async () => {},
    });
  }
  return trusted;
}

function mcpServers(): PiMcpServer[] {
  const raw = process.env[MCP_SERVERS_ENV];
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter(
          (entry): entry is PiMcpServer =>
            entry !== null && typeof entry === "object" && typeof (entry as PiMcpServer).name === "string"
            && (entry as PiMcpServer).config !== null && typeof (entry as PiMcpServer).config === "object",
        )
      : [];
  } catch {
    return [];
  }
}

function autoAllowed(mode: GateMode, toolName: string): boolean {
  const kind = classifyPiTool(toolName);
  const reads = kind === "file_read" || kind === "search";
  return reads || (mode === "accept-edits" && kind === "file_edit");
}

function permissionMode(): GateMode {
  return parseMode(process.env["KLEIN_KIT_PI_PERMISSION_MODE"]) ?? "accept-edits";
}

function parseMode(value: string | undefined): GateMode | undefined {
  return value === "read-only" || value === "ask" || value === "accept-edits" || value === "full-auto"
    ? value
    : undefined;
}
