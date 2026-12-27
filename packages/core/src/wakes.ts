import type { AgentEvent } from "./types/events.js";

/**
 * Tools that let an agent start again by itself, with nothing running and no
 * prompt sent: timers, schedules and watches live in its process and go with it.
 */
export const WAKE_TOOLS: ReadonlySet<string> = new Set(["ScheduleWakeup", "CronCreate", "Monitor"]);

/** After this event the agent may wake by itself, so its process must stay. */
export function mayWakeLater(event: AgentEvent): boolean {
  return event.type === "tool.started" && WAKE_TOOLS.has(event.tool.name);
}
