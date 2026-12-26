import { registerAdapter } from "../adapter.js";

/** Register the built-in adapters lazily; importing core does this once. */
export function registerBuiltinAdapters(): void {
  registerAdapter("codex", async () => (await import("./codex.js")).createCodexAdapter());
  registerAdapter("claude", async () => (await import("./claude.js")).createClaudeAdapter());
  registerAdapter("opencode", async () => (await import("./opencode.js")).createOpencodeAdapter());
  registerAdapter("cursor", async () => (await import("./cursor.js")).createCursorAdapter());
  registerAdapter("pi", async () => (await import("./pi.js")).createPiAdapter());
  registerAdapter("antigravity", async () => (await import("./antigravity.js")).createAntigravityAdapter());
}
