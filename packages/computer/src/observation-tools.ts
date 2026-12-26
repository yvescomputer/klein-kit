import type { JsonSchema, ToolDefinition } from "./tools.js";

export const OBSERVABLE_ACTIONS = [
  "click", "press_key", "type_text", "scroll", "drag", "perform_action", "set_value", "paste", "select_text",
  "browser_click", "browser_hover", "browser_drag", "browser_type", "browser_select", "browser_press_key", "browser_scroll", "browser_navigate",
];

const common: Record<string, JsonSchema> = {
  window: { type: "string" },
  tab: { type: "string" },
  contains: { type: "string", maxLength: 200 },
  query: { type: "string", maxLength: 200 },
  after: { type: "string" },
  timeout_ms: { type: "integer", minimum: 0, maximum: 20000 },
  stable_ms: { type: "integer", minimum: 0, maximum: 3000 },
  include_screenshot: { type: "boolean" },
};

export const OBSERVATION_TOOLS: readonly ToolDefinition<"observe_ui" | "act_and_observe">[] = [
  {
    name: "observe_ui", title: "Watch UI",
    description: "Read window/tab, waiting for `contains` text, change `after` token, or `stable_ms`.",
    inputSchema: { type: "object", properties: common },
    annotations: { readOnlyHint: true },
  },
  {
    name: "act_and_observe", title: "Act and observe",
    description: "Run `action` (`arguments` without window/tab) on `window`/`tab`, then observe. Confirm risky actions first.",
    inputSchema: { type: "object", properties: {
      ...common,
      action: { type: "string", enum: OBSERVABLE_ACTIONS },
      arguments: { type: "object", additionalProperties: true },
    }, required: ["action"] },
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
];
