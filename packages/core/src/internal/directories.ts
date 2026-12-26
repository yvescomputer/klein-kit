import type { SessionOptions } from "../types/session.js";

/** The session's additional folders, deduplicated and without its own cwd. */
export function additionalDirectories(options: SessionOptions): string[] {
  const seen = new Set<string>(options.cwd !== undefined ? [options.cwd] : []);
  const dirs: string[] = [];
  for (const dir of options.additionalDirectories ?? []) {
    if (dir === "" || seen.has(dir)) continue;
    seen.add(dir);
    dirs.push(dir);
  }
  return dirs;
}

/**
 * The system prompt with the additional folders named in it, for agents that
 * have no setting of their own for them (or one the model isn't told about).
 */
export function promptWithDirectories(options: SessionOptions): string | undefined {
  const dirs = additionalDirectories(options);
  if (dirs.length === 0) return options.systemPrompt;
  const note = [
    "Besides the working directory, this project includes these folders; read and edit files in them as the task needs:",
    ...dirs.map((dir) => `- ${dir}`),
  ].join("\n");
  return options.systemPrompt !== undefined && options.systemPrompt !== "" ? `${options.systemPrompt}\n\n${note}` : note;
}
