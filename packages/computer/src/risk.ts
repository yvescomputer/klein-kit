// Which steps need the user's say-so, and who decides that: the agent. What
// the user asked for in the chat already allows the steps it takes, and the
// agent says so by quoting them (user-words.ts). It
// calls confirm_action before a step it judges risky (OpenAI's groups for
// computer use: deleting, sending or posting, paying, installing, changing
// settings, submitting credentials, plus submitting graded or final work) and
// says which kind it is. Klein does not
// second-guess it by matching words against button names or the summary: a
// lexicon cannot tell "Send" in a chat from "Send" in a feedback form, and it
// once handed a WorkOS "Email + Password" settings save to the user because
// of one word. Nor does Klein gate password, code or card fields: the agent
// may type what it has, after asking. Klein's own gates are the apps and
// sites the user allows and read-only mode.

export type RiskCategory = "delete" | "send" | "pay" | "submit" | "install" | "settings" | "credentials" | "other";

export const RISK_CATEGORIES: readonly RiskCategory[] = ["delete", "send", "pay", "submit", "install", "settings", "credentials", "other"];

export type RiskDecision =
  /** Go ahead without asking (recorded in the audit log): the user's request covers it, or their settings do. */
  | { action: "proceed" }
  /** Ask the user. */
  | { action: "ask" };

/**
 * When confirm_action shows a card: for every risky step, only for those the
 * user's request doesn't cover, or not at all.
 */
export type ConfirmRisky = "always" | "uncovered" | "never";

/**
 * What a confirm_action of `category` needs; `asked` when the agent quoted the
 * user asking for it. Payments and submitting graded or final work ask every
 * time: neither can be taken back, and the user should see the amount or the
 * answers first. Entering credentials needs the request or a yes, whatever the
 * setting.
 */
export function riskDecision(category: RiskCategory, confirm: ConfirmRisky, asked: boolean): RiskDecision {
  if (category === "pay" || category === "submit") return { action: "ask" };
  if (asked && confirm !== "always") return { action: "proceed" };
  if (category === "credentials") return { action: "ask" };
  return confirm === "never" ? { action: "proceed" } : { action: "ask" };
}
