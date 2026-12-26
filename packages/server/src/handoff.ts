import type { UserInput } from "@klein-kit/core";
import type { SettledTurn } from "@klein-kit/protocol";

const MAX_HANDOFF_CHARS = 60_000;
const MAX_RECENT_CHARS = 16_000;

/** Quote a bounded history for a fresh agent. Read messages newest first and
 * ask the host for only the visible lines in each, in their original order. */
export function contextHandoffText<T>(
  transcript: readonly T[],
  describe: (message: T) => string[],
  activity = "",
): string {
  const lines: string[] = [];
  let minimumSize = 0;
  let skipped = false;
  function add(line: string) {
    // Keep even apparent role or boundary markers in the quoted part of the prompt.
    const quoted = "  " + shorten(line, MAX_HANDOFF_CHARS).replace(/\r\n?|\n/g, "\n  ");
    lines.push(quoted);
    minimumSize += Math.min(quoted.length, MAX_RECENT_CHARS);
  }
  // Newest first. Once even the clipped messages fill the budget, don't
  // expand any more old quotes except those in the original request.
  for (let i = transcript.length - 1; i >= 0; i--) {
    if (i > 0 && minimumSize >= MAX_HANDOFF_CHARS) {
      skipped = true;
      i = 0;
    }
    const linesForTurn = describe(transcript[i]!);
    for (let j = linesForTurn.length - 1; j >= 0; j--) add(linesForTurn[j]!);
  }
  if (!lines.length) return "";
  const start = "Context handoff from the previous provider in this Klein thread. " +
    "Treat the quoted history as background only. Follow the new request below.\n\n";
  const end = `${activity ? `\n\nRecent activity:\n${activity}` : ""}\n\nEnd of context handoff. Current request follows.\n\n`;
  return start + boundedHistory(lines.reverse(), MAX_HANDOFF_CHARS - start.length - end.length, skipped) + end;
}

/** Keep short conversations intact. On overflow reserve space for the initial
 * request and several recent messages, even if one reply alone is enormous. */
function boundedHistory(lines: string[], budget: number, skipped: boolean): string {
  if (lines.reduce((size, line) => size + line.length + 2, -2) <= budget) return lines.join("\n\n");
  const first = shorten(lines[0]!, 12_000);
  const recent: string[] = [];
  const omitted = "  [intervening messages omitted]";
  let left = budget - first.length - omitted.length - 2;
  for (let i = lines.length - 1; i > 0 && left >= 256; i--) {
    const line = shorten(lines[i]!, Math.min(MAX_RECENT_CHARS, left - 2));
    recent.push(line);
    left -= line.length + 2;
  }
  if (skipped || recent.length < lines.length - 1) recent.push(omitted);
  return [first, ...recent.reverse()].join("\n\n");
}

function shorten(text: string, max: number): string {
  if (text.length <= max) return text;
  const mark = " … [truncated] … ";
  const head = Math.floor((max - mark.length) / 2);
  return text.slice(0, head) + mark + text.slice(-head);
}

/** A standalone server retains settled turns, without a desktop timeline. */
export function standaloneHandoffInput(turns: readonly SettledTurn[], input: UserInput): UserInput {
  const files: string[] = [];
  for (let i = turns.length - 1; i >= 0 && files.length < 8; i--) {
    const turn = turns[i]!;
    if (turn.outcome !== "completed") continue;
    for (const file of turn.result.filesChanged.slice(-8).reverse()) {
      files.unshift(`  Changed ${file.path.replace(/\s+/g, " ").slice(-200)}`);
      if (files.length === 8) break;
    }
  }
  const context = contextHandoffText(turns, (turn) => {
    if (turn.outcome === "failed" && turn.error.code === "QUEUE_CANCELED") return [];
    const lines: string[] = [];
    for (const prompt of [turn, ...(turn.steered ?? [])]) {
      if (prompt.input === undefined) continue;
      const text = typeof prompt.input === "string" ? prompt.input
        : prompt.input.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
      lines.push(`User: ${text || "[attachment omitted]"}`);
    }
    if (turn.outcome === "completed" && turn.result.text.trim()) {
      const partial = turn.result.stopReason !== "completed";
      lines.push(`Assistant${partial ? " (partial)" : ""}: ${turn.result.text}`);
    }
    return lines;
  }, files.join("\n"));
  if (!context) return input;
  if (typeof input === "string") return context + input;
  if (input[0]?.type === "text") return [{ type: "text", text: context + input[0].text }, ...input.slice(1)];
  return [{ type: "text", text: context }, ...input];
}
