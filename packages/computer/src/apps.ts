// The apps an agent can launch: the user's installed desktop entries. A
// launch command is only ever built from a resolved entry (its Exec line,
// parsed here per the Desktop Entry spec) plus the model's arguments as
// separate words, so nothing the model sends is ever read by a shell.

import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, relative, sep } from "node:path";
import type { AppIdentity } from "./policy.js";
import { findExecutable } from "./proc.js";

export interface DesktopEntry {
  /** Desktop file id: the path below applications/ with "/" as "-", without ".desktop". */
  id: string;
  name: string;
  genericName?: string;
  comment?: string;
  icon?: string;
  keywords: string[];
  categories: string[];
  /** Exec, split into words, field codes still in place. */
  exec: string[];
  wmClass?: string;
  /** The .desktop file. */
  path: string;
}

export class DesktopEntryError extends Error {
  override name = "DesktopEntryError";
}

/** Undoes the escapes of a desktop entry string value: \s \n \t \r \\. */
function unescapeValue(value: string): string {
  return value.replace(/\\([sntr\\;])/g, (_match, c: string) => ({ s: " ", n: "\n", t: "\t", r: "\r", "\\": "\\", ";": ";" })[c]!);
}

/**
 * Splits an Exec value into words: string escapes first, then double-quoted
 * arguments in which \" \` \$ and \\ stand for the character. Unquoted
 * words are taken literally (the spec forbids reserved characters there, but
 * installed entries are not always strict).
 */
export function parseExec(value: string): string[] {
  const text = unescapeValue(value);
  const words: string[] = [];
  let word: string | undefined;
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === '"') {
      word ??= "";
      i++;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === "\\" && i + 1 < text.length && /["`$\\]/.test(text[i + 1]!)) i++;
        word += text[i];
        i++;
      }
      if (i >= text.length) throw new DesktopEntryError(`unterminated quote in Exec: ${value}`);
      i++;
    } else if (c === " " || c === "\t" || c === "\n") {
      if (word !== undefined) words.push(word);
      word = undefined;
      i++;
    } else {
      word = (word ?? "") + c;
      i++;
    }
  }
  if (word !== undefined) words.push(word);
  return words;
}

/** The [Desktop Entry] group as key/value pairs (localized keys skipped). */
function entryGroup(text: string): Map<string, string> {
  const values = new Map<string, string>();
  let inGroup = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      inGroup = line === "[Desktop Entry]";
      continue;
    }
    if (!inGroup) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (key.includes("[")) continue;
    if (!values.has(key)) values.set(key, line.slice(eq + 1).trim());
  }
  return values;
}

const list = (value: string | undefined) =>
  (value ?? "")
    .split(";")
    .map((part) => unescapeValue(part).trim())
    .filter(Boolean);

/**
 * Programs that start an app through the user's session (their systemd
 * manager, D-Bus or another launcher) rather than as a child of whoever runs
 * them. Inside the agent desktop they would fail at best, or open the app on
 * the user's desktop at worst, so such entries are not offered.
 */
const SESSION_LAUNCHERS = /^(omarchy-launch-.*|flatpak|gtk-launch|gtk4-launch|kioclient5?|xdg-open|gio|systemd-run|snap|dex|exo-open)$/;

/** `uwsm app [opts] -- cmd ...` (or uwsm-app) runs cmd as a systemd unit; the agent runs cmd itself. */
function unwrapLaunchers(exec: string[]): string[] | undefined {
  const program = basename(exec[0] ?? "");
  let rest: string[] | undefined;
  if (program === "uwsm" && exec[1] === "app") rest = exec.slice(2);
  else if (program === "uwsm-app") rest = exec.slice(1);
  if (rest === undefined) return exec;
  const dashes = rest.indexOf("--");
  if (dashes >= 0) return rest.slice(dashes + 1);
  return rest[0] && !rest[0].startsWith("-") ? rest : undefined;
}

/** Variables an entry may not set or unset with env: they are what keeps its app inside the agent desktop. */
const ISOLATION_VAR = /^(HOME|TMPDIR|TMUX_TMPDIR|XDG_[A-Z_]+|DBUS_[A-Z_]+|AT_SPI_BUS_ADDRESS|WAYLAND_[A-Z_]+|DISPLAY|XAUTHORITY|HYPRLAND_[A-Z_]+|KLEIN_[A-Z_]+)$/;

/**
 * The program an Exec line really runs: past a leading `env [options]
 * [NAME=VALUE...]` (`Exec=env WEBKIT_DISABLE_DMABUF_RENDERER=1
 * proton-authenticator`), which is kept for the launch but must not hide the
 * app from its class or its block. Undefined when env would do something
 * Klein cannot follow (-S, -C) or would change the isolation's variables.
 */
export function realProgram(exec: readonly string[]): string | undefined {
  if (basename(exec[0] ?? "") !== "env") return exec[0];
  let i = 1;
  for (; i < exec.length; i++) {
    const word = exec[i]!;
    if (word === "--") {
      i++;
      break;
    }
    if (word === "-0" || word === "--null" || word === "-v" || word === "--debug") continue;
    if (word === "-u" || word === "--unset") {
      if (ISOLATION_VAR.test(exec[++i] ?? "")) return undefined;
      continue;
    }
    if (word.startsWith("--unset=") || (word.startsWith("-u") && !word.startsWith("--"))) {
      if (ISOLATION_VAR.test(word.startsWith("--") ? word.slice("--unset=".length) : word.slice(2))) return undefined;
      continue;
    }
    // -i empties the environment (the isolation's too); -S, -C and anything else are not followed.
    if (word.startsWith("-")) return undefined;
    const eq = word.indexOf("=");
    if (eq <= 0) break;
    if (ISOLATION_VAR.test(word.slice(0, eq))) return undefined;
  }
  return exec[i];
}

function parseDesktopEntryValues(values: Map<string, string>, id: string, path: string, desktop = "Hyprland"): DesktopEntry | undefined {
  if (values.get("Type") !== "Application") return undefined;
  if (values.get("Hidden") === "true" || values.get("NoDisplay") === "true") return undefined;
  if (values.get("Terminal") === "true") return undefined;
  const only = list(values.get("OnlyShowIn"));
  if (only.length > 0 && !only.includes(desktop)) return undefined;
  if (list(values.get("NotShowIn")).includes(desktop)) return undefined;
  const name = values.get("Name");
  const execValue = values.get("Exec");
  if (!name || !execValue) return undefined;
  let exec: string[] | undefined;
  try {
    exec = unwrapLaunchers(parseExec(execValue));
  } catch {
    return undefined;
  }
  const program = exec ? realProgram(exec) : undefined;
  if (!exec || !program || SESSION_LAUNCHERS.test(basename(program))) return undefined;
  const optional = (key: string) => {
    const value = values.get(key);
    return value ? unescapeValue(value) : undefined;
  };
  const genericName = optional("GenericName");
  const comment = optional("Comment");
  const icon = optional("Icon");
  const wmClass = optional("StartupWMClass");
  return {
    id,
    name: unescapeValue(name),
    ...(genericName ? { genericName } : {}),
    ...(comment ? { comment } : {}),
    ...(icon ? { icon } : {}),
    keywords: list(values.get("Keywords")),
    categories: list(values.get("Categories")),
    exec,
    ...(wmClass ? { wmClass } : {}),
    path,
  };
}

/**
 * One desktop entry, or undefined when it is not an app the agent can launch:
 * not an Application, hidden, NoDisplay, terminal-only, for other desktops,
 * or started through the user's session.
 */
export function parseDesktopEntry(text: string, id: string, path: string, desktop = "Hyprland"): DesktopEntry | undefined {
  return parseDesktopEntryValues(entryGroup(text), id, path, desktop);
}

/** $XDG_DATA_HOME/applications, then each of $XDG_DATA_DIRS: the first dir with an id wins. */
export function applicationDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const dataHome = env.XDG_DATA_HOME || join(env.HOME || homedir(), ".local", "share");
  const dataDirs = (env.XDG_DATA_DIRS || "/usr/local/share:/usr/share").split(":").filter(Boolean);
  return [...new Set([dataHome, ...dataDirs].map((dir) => join(dir, "applications")))];
}

async function desktopFiles(root: string, dir = root, depth = 0): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const files: string[] = [];
  const subdirs: Promise<string[]>[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && depth < 3) subdirs.push(desktopFiles(root, path, depth + 1));
    else if (entry.name.endsWith(".desktop") && (entry.isFile() || entry.isSymbolicLink())) files.push(path);
  }
  if (subdirs.length > 0) {
    for (const nested of await Promise.all(subdirs)) files.push(...nested);
  }
  return files;
}

export interface ListAppsOptions {
  dirs?: readonly string[];
  /** Checks that an entry's program (and TryExec) exists; default: on PATH. */
  exists?: (program: string) => Promise<boolean>;
  desktop?: string;
}

/** The installed apps the agent may be offered, by id, sorted by name. */
export async function listDesktopEntries(options: ListAppsOptions = {}): Promise<DesktopEntry[]> {
  const baseExists = options.exists ?? (async (program: string) => (await findExecutable(program)) !== undefined);
  // Deduplicate executable probes across desktop entries (and matching TryExec/Exec pairs).
  const existsCache = new Map<string, Promise<boolean>>();
  const exists = (program: string): Promise<boolean> => {
    let cached = existsCache.get(program);
    if (!cached) {
      cached = baseExists(program);
      existsCache.set(program, cached);
    }
    return cached;
  };

  const dirs = options.dirs ?? applicationDirs();
  const dirFileLists = await Promise.all(dirs.map((dir) => desktopFiles(dir)));

  // Preserve XDG precedence: first directory containing a given desktop id wins.
  const seen = new Set<string>();
  const candidates: Array<{ id: string; path: string }> = [];
  for (let i = 0; i < dirs.length; i++) {
    const dir = dirs[i]!;
    for (const path of dirFileLists[i]!) {
      const id = relative(dir, path).slice(0, -".desktop".length).split(sep).join("-");
      if (seen.has(id)) continue;
      seen.add(id);
      candidates.push({ id, path });
    }
  }

  // Read, parse once, and validate candidates concurrently in bounded batches.
  const CONCURRENCY = 32;
  const entries: DesktopEntry[] = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < candidates.length) {
      const { id, path } = candidates[cursor++]!;
      const text = await readFile(path, "utf8").catch(() => undefined);
      if (text === undefined) continue;
      const values = entryGroup(text);
      if (values.get("Hidden") === "true") continue;
      const entry = parseDesktopEntryValues(values, id, path, options.desktop);
      if (!entry) continue;
      const tryExec = values.get("TryExec");
      const program = realProgram(entry.exec)!;
      if (tryExec) {
        const tryName = unescapeValue(tryExec);
        const [tryOk, progOk] = tryName === program ? [await exists(program), true] : await Promise.all([exists(tryName), exists(program)]);
        if (!tryOk || !progOk) continue;
      } else if (!(await exists(program))) {
        continue;
      }
      entries.push(entry);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, candidates.length) }, () => worker()));
  return entries.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export function entryIdentity(entry: DesktopEntry): AppIdentity {
  return {
    id: entry.id,
    name: entry.name,
    exec: basename(realProgram(entry.exec) ?? entry.exec[0] ?? ""),
    ...(entry.wmClass ? { wmClass: entry.wmClass } : {}),
    categories: entry.categories,
  };
}

/** Whether an entry matches a list_apps query (name, id, generic name, keywords or categories). */
export function matchesQuery(entry: DesktopEntry, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [entry.id, entry.name, entry.genericName, entry.comment, ...entry.keywords, ...entry.categories].some((field) =>
    field?.toLowerCase().includes(needle),
  );
}

export interface LaunchInput {
  /** Extra arguments, appended as separate words. */
  args?: readonly string[];
  /** A URL (or file) to open: put where the entry's %u/%U/%f/%F is, else appended. */
  url?: string;
}

/**
 * Where a URL may go inside a larger Exec word: as the value of a switch
 * (`spotify --uri=%u`). Anywhere else it could be part of a script: the spec
 * forbids field codes in quoted arguments, but an entry like
 * `sh -c "app %u"` or `python3 -c "...('%u')"` still parses, and the model's
 * URL would be code there.
 */
const SWITCH_VALUE = /^--?[A-Za-z0-9][A-Za-z0-9_.-]*=%[fu]$/;

/**
 * The argv that runs `entry`: its Exec words with field codes expanded
 * (%u/%U/%f/%F take the URL, %i the icon, %c the name, %k the file, %% a
 * percent sign; deprecated codes dropped), then the model's arguments.
 * Throws DesktopEntryError for a URL the entry would put into a larger word
 * other than a switch's value (see SWITCH_VALUE).
 */
export function launchArgv(entry: DesktopEntry, input: LaunchInput = {}): string[] {
  const argv: string[] = [];
  let urlPlaced = false;
  for (const word of entry.exec) {
    if (input.url !== undefined && /%[fu]/.test(word.replace(/%%/g, "")) && !/^%[fFuU]$/.test(word) && !SWITCH_VALUE.test(word)) {
      throw new DesktopEntryError(
        `${entry.id} would put the URL inside the argument ${JSON.stringify(word)}, where a program could run it as code; launch it without a URL`,
      );
    }
    if (/^%[fFuU]$/.test(word)) {
      if (input.url !== undefined) {
        argv.push(input.url);
        urlPlaced = true;
      }
      continue;
    }
    if (word === "%i") {
      if (entry.icon) argv.push("--icon", entry.icon);
      continue;
    }
    const expanded = word.replace(/%(.)/g, (_match, code: string) => {
      switch (code) {
        case "%":
          return "%";
        case "c":
          return entry.name;
        case "k":
          return entry.path;
        case "f":
        case "u":
          if (input.url === undefined) return "";
          urlPlaced = true;
          return input.url;
        default:
          // %F %U inside a word, %i, and the deprecated %d %D %n %N %v %m.
          return "";
      }
    });
    if (expanded !== "" || word === "") argv.push(expanded);
  }
  if (argv.length === 0) throw new DesktopEntryError(`${entry.id} has no command`);
  argv.push(...(input.args ?? []));
  if (input.url !== undefined && !urlPlaced) argv.push(input.url);
  return argv;
}
