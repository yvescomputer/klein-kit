// Waits and verification use the exact same primitives a chat can call.
// An action runs at most once. Only the observation can be repeated.
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { errorResult, textResult, type ToolResult } from "./bridge-protocol.js";
import { OBSERVABLE_ACTIONS } from "./observation-tools.js";

type Args = Record<string, unknown>;
type Run = (tool: string, args: Args) => Promise<ToolResult>;

function invalid(message: string) {
  return errorResult("INVALID_ARGUMENT", message);
}

/** Ignore changing revs and generated element ids. Use the title, tree and
 * body text. An animation in a screenshot is not a semantic change. */
function summarize(result: ToolResult, tab: boolean) {
  const lines = result.content.flatMap((entry) => entry.type === "text" ? [entry.text] : []);
  if (tab) {
    const [page, , , ...rest] = (lines[0] ?? "").split("\n");
    return [page, ...rest.filter((line) => !/^(?:elements \(|text(?: \(characters |:)|\(none(?: visible)?\)$)/.test(line))]
      .join("\n").replace(/^r\d+ /gm, "");
  }
  let title = "";
  try {
    title = String(JSON.parse(lines[0] ?? "{}").title ?? "");
  } catch { /* An application may not report a title. */ }
  return [title, ...lines.slice(1)].join("\n").replace(/^([ \t]*)e\d+ /gm, "$1");
}

export async function observe(
  acting: boolean, args: Args, run: Run, signal: AbortSignal,
): Promise<ToolResult> {
  const { window, tab, action, contains, after, query, timeout_ms, stable_ms, include_screenshot } = args;
  if ((window === undefined) === (tab === undefined)) return invalid("Specify exactly one window or browser tab.");
  const browser = tab !== undefined;
  const target = browser ? { tab } : { window };
  if (contains !== undefined && (typeof contains !== "string" || !contains.trim() || contains.length > 200)) return invalid("contains must be 1–200 characters.");
  if (query !== undefined && (typeof query !== "string" || !query.trim() || query.length > 200)) return invalid("query must be 1–200 characters.");
  if (after !== undefined && (typeof after !== "string" || !/^[0-9a-f]{24}$/.test(after))) return invalid("Use the observation token from the previous response.");
  if (include_screenshot !== undefined && typeof include_screenshot !== "boolean") return invalid("include_screenshot must be true or false.");
  const stable = stable_ms === undefined ? 0 : stable_ms;
  const timeout = timeout_ms === undefined ? 5000 : timeout_ms;
  if (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout < 0 || timeout > 20_000) return invalid("timeout_ms must be an integer from 0 to 20000.");
  if (typeof stable !== "number" || !Number.isInteger(stable) || stable < 0 || stable > Math.min(3000, timeout)) return invalid("stable_ms must be 0–3000 and no longer than timeout_ms.");
  const screenshot = include_screenshot !== false;
  const needle = typeof contains === "string" ? contains.toLowerCase() : undefined;
  let acted: ToolResult | undefined;
  if (acting) {
    if (typeof action !== "string" || !OBSERVABLE_ACTIONS.includes(action) || action.startsWith("browser_") !== browser) {
      return invalid("Choose one supported action for this kind of target.");
    }
    const input = args.arguments ?? {};
    if (!input || Array.isArray(input) || typeof input !== "object" || "window" in input || "tab" in input || "app_id" in input) {
      return invalid("Supply the action arguments without the target. Use the top-level window or tab only.");
    }
    if (signal.aborted) throw signal.reason;
    acted = await run(action, { ...input, ...target });
    if (acted.isError) return acted;
  } else if (action !== undefined || args.arguments !== undefined) return invalid("observe_ui does not perform actions.");

  const start = Date.now();
  let since = start;
  let prior = "";
  let polls = 0;
  // Wait briefly after an action to avoid returning the pre-click frame.
  if (acting && timeout > 0) await sleep(Math.min(120, timeout), undefined, { signal });
  let finalImage = screenshot && !needle && !after && !stable;
  while (true) {
    if (signal.aborted) throw signal.reason;
    const result = await run(browser ? "browser_read" : "get_window_state", {
      ...target, ...(query ? { query } : {}), include_screenshot: finalImage,
      diff: false, ...(!browser ? { settle: false, include_tree: true } : { include_text: true }),
    });
    polls++;
    if (result.isError) {
      if (!acted) return result;
      // Keep the original error code first, with an unambiguous warning
      // about any write that succeeded before the observation failed.
      return { ...result, content: [...result.content, ...textResult({ action_performed: action, verified: false, note: "The action succeeded. Do not repeat it. Only the observation failed." }).content] };
    }
    const now = Date.now();
    const text = summarize(result, browser);
    const token = createHash("sha256").update(text).digest("hex").slice(0, 24);
    if (token !== prior) since = now;
    prior = token;
    const matched = (!needle || text.toLowerCase().includes(needle)) && token !== after && now - since >= stable;
    const expired = now - start >= timeout;
    if (matched || expired) {
      if (screenshot && !finalImage) {
        // The conditions must also hold on the screenshot's own state.
        finalImage = true;
        continue;
      }
      const summary = textResult({
        ...target, ...(acted ? { action_performed: action } : {}),
        observation: token, matched, elapsed_ms: now - start, polls,
        ...(!matched ? { note: acted ? "The action succeeded. The observation did not match. Check the UI before doing anything else." : "Timed out waiting for the requested state." } : {}),
      });
      // Omit trivial {"ok":true} action payloads when summary already confirms action_performed.
      const actedContent = acted?.content.filter(
        (part) => !(part.type === "text" && part.text === '{"ok":true}'),
      ) ?? [];
      return { content: [...summary.content, ...actedContent, ...result.content] };
    }
    finalImage = false;
    await sleep(Math.min(400, 120 + polls * 30, timeout - (now - start)), undefined, { signal });
  }
}
