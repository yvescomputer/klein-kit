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
  registerCommand(
    name: string,
    options: { description: string; handler: () => Promise<void> },
  ): void;
}

/**
 * Registered purely so the adapter can confirm over `get_commands` that the gate
 * loaded. Pi collects extension load failures into a diagnostics list that RPC
 * mode never writes to stdout, so without this the session would silently run
 * every tool unapproved.
 */
export const GATE_COMMAND = "klein-kit-permission-gate";

type GateMode = "read-only" | "ask" | "accept-edits" | "full-auto";

/**
 * Pi has no approval protocol by design, so klein-kit ships one: this extension
 * is injected with `-e`, blocks in Pi's `tool_call` hook, and asks through the
 * RPC dialog bridge, which the adapter answers as a permission response.
 *
 * The mode is fixed for the process — the adapter passes it in the environment
 * when it spawns Pi.
 */
export default function permissionGate(pi: PiExtensionApi): void {
  const mode = permissionMode();
  pi.registerCommand(GATE_COMMAND, {
    description: "klein-kit permission gate — registered so the adapter can detect it",
    handler: async () => {},
  });
  pi.on("tool_call", async (event, context) => {
    if (mode === "full-auto" || autoAllowed(mode, event.toolName)) return undefined;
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
    const choice = await context.ui.select(title, ["Allow", "Deny"]);
    if (choice !== "Allow") return { block: true, reason: "Blocked by user" };
    return undefined;
  });
}

function autoAllowed(mode: GateMode, toolName: string): boolean {
  const kind = classifyPiTool(toolName);
  const reads = kind === "file_read" || kind === "search";
  return reads || (mode === "accept-edits" && kind === "file_edit");
}

function permissionMode(): GateMode {
  const value = process.env["KLEIN_KIT_PI_PERMISSION_MODE"];
  if (value === "read-only" || value === "ask" || value === "full-auto") return value;
  return "accept-edits";
}
