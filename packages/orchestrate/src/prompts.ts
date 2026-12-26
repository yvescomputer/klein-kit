import { renderTaskState } from "@klein-kit/core";
import type { TaskState } from "@klein-kit/core";
import type { StepResult } from "./types.js";

const PLACEHOLDER_RE = /\{\{(goal|taskState|feedback|dependencies|command|output:([\w-]+))\}\}(\n\n)?/g;
const VERDICT_WORD_RE = /verdict/gi;
const MARKDOWN_STRIP_RE = /[*_`]/g;
const VERDICT_ANCHORED_LINE_RE = /^[\s>#-]*VERDICT\s*[:\-–—]?\s*(APPROVE|REVISE)\b/i;
const VERDICT_INLINE_AT_START_RE = /^VERDICT\s*[:\-–—]?\s*(APPROVE|REVISE)\b/i;
const WORD_CHAR_RE = /[A-Za-z0-9_]/;

/**
 * Fill a step's prompt template. Unknown placeholders are left intact so
 * typos surface visibly in the agent's prompt instead of vanishing. Every
 * placeholder is filled in one pass with the text as-is: `$` sequences in a
 * goal or test output stay literal, and filled-in text is never re-scanned.
 */
export function renderPrompt(
  template: string,
  context: {
    goal: string;
    taskState: TaskState;
    results: Record<string, StepResult>;
    feedback?: string;
    /** Rendered `{{dependencies}}`; empty when absent. */
    dependencies?: string;
    /** A verify step's command, for `{{command}}`. */
    command?: string;
  },
): string {
  if (!template.includes("{{")) return template.trim();
  let renderedTaskState: string | undefined;
  return template
    .replace(
      PLACEHOLDER_RE,
      (match, key: string, stepId: string | undefined, gap: string | undefined) => {
        let value: string;
        if (key === "goal") value = context.goal;
        else if (key === "taskState") value = (renderedTaskState ??= renderTaskState(context.taskState));
        else if (key === "feedback") value = context.feedback ?? "";
        else if (key === "dependencies") value = context.dependencies ?? "";
        else if (key === "command") value = context.command ?? match.trimEnd();
        else value = context.results[stepId as string]?.output ?? match.trimEnd();
        // An empty section takes its blank line along, leaving no gap.
        return value === "" ? "" : value + (gap ?? "");
      },
    )
    .trim();
}

/**
 * Parse a reviewer's reply into a verdict. Absent a marker, treat as revise.
 * The last marker wins, so a reply that quotes the instructions before giving
 * its own verdict reads right; one that starts a line beats one mid-sentence,
 * and Markdown around it (`**Verdict:** APPROVE`, `## Verdict`) is ignored.
 *
 * Scans directly for `verdict` occurrences and strips Markdown only inside
 * each tiny local match window instead of copying the entire reply string.
 */
export function parseVerdict(text: string): { verdict: "approve" } | { verdict: "revise"; notes: string } {
  VERDICT_WORD_RE.lastIndex = 0;
  let lastAnchored: string | undefined;
  let lastInline: string | undefined;
  let match: RegExpExecArray | null;

  while ((match = VERDICT_WORD_RE.exec(text)) !== null) {
    const idx = match.index;
    // Respect `\b` before `VERDICT` (ignoring markdown formatting characters like `**` or `_` or `` ` ``).
    let prev = idx - 1;
    while (prev >= 0) {
      const ch = text.charCodeAt(prev);
      if (ch === 42 || ch === 95 || ch === 96) {
        prev--;
        continue;
      }
      break;
    }
    if (prev >= 0 && WORD_CHAR_RE.test(text[prev]!)) continue;

    // Slice from start of this line up to a bounded window past "verdict" (covers multiline `## Verdict\nAPPROVE`).
    const prevNl = idx > 0 ? text.lastIndexOf("\n", idx - 1) : -1;
    const lineStart = prevNl + 1;
    const windowEnd = Math.min(text.length, idx + 48);

    const prefixRaw = text.slice(lineStart, windowEnd);
    const prefixPlain = prefixRaw.includes("*") || prefixRaw.includes("_") || prefixRaw.includes("`")
      ? prefixRaw.replace(MARKDOWN_STRIP_RE, "")
      : prefixRaw;

    const anchored = VERDICT_ANCHORED_LINE_RE.exec(prefixPlain);
    if (anchored !== null) {
      lastAnchored = anchored[1];
      continue;
    }

    const fromWordRaw = text.slice(idx, windowEnd);
    const fromWordPlain = fromWordRaw.includes("*") || fromWordRaw.includes("_") || fromWordRaw.includes("`")
      ? fromWordRaw.replace(MARKDOWN_STRIP_RE, "")
      : fromWordRaw;
    const inline = VERDICT_INLINE_AT_START_RE.exec(fromWordPlain);
    if (inline !== null) {
      lastInline = inline[1];
    }
  }

  const chosen = lastAnchored ?? lastInline;
  if (chosen !== undefined && chosen.toUpperCase() === "APPROVE") return { verdict: "approve" };
  return { verdict: "revise", notes: text.trim() };
}
