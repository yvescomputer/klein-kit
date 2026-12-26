// Keeps a hung agent desktop from reaching the user. The user's compositor
// pings every client, and when the nested Hyprland stops answering (stopped,
// deadlocked, a GPU stall, a swap storm) it pops a focused "Application not
// responding" dialog on the user's current workspace, even though the
// desktop's window sits on a hidden special workspace with no_focus
// (measured: after ~7.5 s with misc:anr_missed_pings = 3). A keystroke meant
// for the user's own app could then answer it. So a desktop that stops
// answering is killed well before that.
//
// For the same reason nothing may ever SIGSTOP an agent desktop: pausing it,
// or handing it to the user, has to be built some other way.

export interface WatchdogOptions {
  /** Time between probes while the desktop answers (default 1 s). */
  intervalMs?: number;
  /** How long one probe may take (default 1 s). */
  timeoutMs?: number;
  /** Consecutive failed probes that count as hung (default 2). */
  failures?: number;
}

/**
 * Probes every `intervalMs` and calls `onHung` once `failures` probes in a
 * row failed or timed out. A failed probe is retried at once, so a hang is
 * caught within interval + failures × timeout (3 s by default). Returns a
 * function that stops watching.
 */
export function watchResponsive(
  probe: (timeoutMs: number) => Promise<void>,
  onHung: () => void,
  options: WatchdogOptions = {},
): () => void {
  const intervalMs = options.intervalMs ?? 1000;
  const timeoutMs = options.timeoutMs ?? 1000;
  const limit = options.failures ?? 2;
  let stopped = false;
  let failures = 0;
  let timer: NodeJS.Timeout | undefined;
  const schedule = (ms: number) => {
    timer = setTimeout(() => void tick(), ms);
    timer.unref();
  };
  const tick = async () => {
    if (stopped) return;
    let timeout: NodeJS.Timeout | undefined;
    try {
      // The probe's own timeout is a promise; this one holds even if it ignores it.
      await Promise.race([
        probe(timeoutMs),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error("timed out")), timeoutMs + 250);
        }),
      ]);
      failures = 0;
    } catch {
      failures++;
    } finally {
      clearTimeout(timeout);
    }
    if (stopped) return;
    if (failures >= limit) {
      stopped = true;
      onHung();
      return;
    }
    schedule(failures > 0 ? 0 : intervalMs);
  };
  schedule(intervalMs);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
