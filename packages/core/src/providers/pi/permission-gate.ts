import { PERMISSION_PREFIX } from "./protocol.js";

interface PiToolCallEvent {
  toolName: string;
  input: unknown;
}

interface PiExtensionContext {
  hasUI: boolean;
  ui: {
    select(title: string, options: string[]): Promise<string | undefined>;
  };
}

interface PiExtensionApi {
  on(
    event: "tool_call",
    handler: (
      event: PiToolCallEvent,
      context: PiExtensionContext,
    ) => Promise<{ block: true; reason: string } | undefined>,
  ): void;
}

type GateMode = "read-only" | "ask" | "accept-edits" | "full-auto";

/** Loaded by Pi with `-e`; uses Pi's blocking tool hook and RPC UI bridge. */
export default function permissionGate(pi: PiExtensionApi): void {
  pi.on("tool_call", async (event, context) => {
    const mode = permissionMode();
    const toolKind = classifyTool(event.toolName);
    if (mode === "full-auto") return undefined;
    if (mode === "read-only") {
      if (toolKind === "read") return undefined;
      return { block: true, reason: "Blocked by klein-kit read-only permission mode" };
    }
    if (mode === "accept-edits" && (toolKind === "read" || toolKind === "edit")) {
      return undefined;
    }
    if (mode === "ask" && toolKind === "read") return undefined;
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

function permissionMode(): GateMode {
  const value = process.env["KLEIN_KIT_PI_PERMISSION_MODE"];
  if (value === "read-only" || value === "ask" || value === "full-auto") return value;
  return "accept-edits";
}

function classifyTool(name: string): "read" | "edit" | "other" {
  const normalized = name.toLowerCase();
  if (["read", "read_file", "cat", "grep", "find", "ls", "search", "rg", "glob"].includes(normalized)) {
    return "read";
  }
  if (["edit", "write", "apply_patch", "patch"].includes(normalized)) return "edit";
  return "other";
}
