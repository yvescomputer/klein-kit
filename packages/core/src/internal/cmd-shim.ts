import { win32 } from "node:path";

/** Filesystem access the shim reader needs; injected so tests stay fixture-based. */
export interface ShimFiles {
  /** File contents as UTF-8, or undefined if it cannot be read. */
  readText(path: string): string | undefined;
  isFile(path: string): boolean;
}

export interface CmdShimTarget {
  command: string;
  args: string[];
}

/**
 * Assignments a shim may make without changing what the program sees. `dp0`
 * and `_prog` only locate the interpreter, and the PATHEXT edit exists so a
 * bare `node` cannot resolve to a `node.js`. Anything else — `@SET FOO=bar`
 * from a `#!/usr/bin/env FOO=bar node` shebang — would be lost by bypassing.
 */
const HARMLESS_ASSIGNMENT = /^(?:"?dp0=%~dp0"?|"?_prog=|"?PATHEXT=)/i;
const ASSIGNMENT = /@?\bSET[ \t]+([^\r\n&]*)/gi;
const PROG_ASSIGNMENT = /@?\bSET[ \t]+"?_prog=([^"\r\n]*)"?/gi;
/** `%dp0%` and `%~dp0` both expand to the shim's own directory, trailing separator included. */
const SHIM_DIRECTORY = /%dp0%|%~dp0/gi;
const HAS_SEPARATOR = /[\\/]/;

/**
 * Every line shape cmd-shim / pnpm / yarn / bun / volta emits around the
 * invocation. Requiring the whole file to be boilerplate means a hand-written
 * wrapper that also does real work — `call setup.cmd`, a copy, a mkdir — is
 * declined instead of having that work silently skipped. Declining is always
 * safe: the caller just uses cmd.exe.
 */
const BOILERPLATE = [
  /^$/,
  /^::/,
  /^REM\b/i,
  /^ECHO\s+off$/i,
  /^GOTO\s+\S+$/i,
  /^:\S+$/,
  /^SET\b/i,
  /^SETLOCAL$/i,
  /^ENDLOCAL$/i,
  /^EXIT\s+\/b(?:\s+%errorlevel%)?$/i,
  /^CALL\s+:find_dp0$/i,
  /^IF\s+EXIST\s+.*\($/i,
  /^\)\s*ELSE\s*\($/i,
  /^\)$/,
];

/**
 * Read an npm-style Windows `.cmd` shim back into the interpreter and script it
 * would have run, so the caller can spawn that directly instead of routing
 * through cmd.exe. Direct spawning keeps full argv fidelity — no cmd quoting,
 * no newline restriction, and one less process in the tree.
 *
 * Returns undefined for anything not fully modelled here, which is the signal
 * to fall back to the escaped cmd.exe path.
 */
export function resolveCmdShim(
  shimPath: string,
  files: ShimFiles,
): CmdShimTarget | undefined {
  const text = files.readText(shimPath);
  if (text === undefined || !text.includes("%*")) return undefined;
  if (!assignmentsAreHarmless(text)) return undefined;
  if (!isOnlyBoilerplateAround(text)) return undefined;

  const directory = win32.dirname(shimPath);
  const progValues: string[] = [];
  for (const match of text.matchAll(PROG_ASSIGNMENT)) {
    const value = expand(match[1], directory);
    if (value === undefined) return undefined;
    progValues.push(win32.normalize(value));
  }

  const interpreters: string[] = [];
  let script: string | undefined;
  let extraArgs: string[] = [];

  for (const line of text.split(/\r?\n/)) {
    const invocation = parseInvocation(line, directory);
    if (!invocation) continue;

    // Every branch of the shim's IF/ELSE must agree on what it runs; only the
    // interpreter is allowed to differ between them.
    if (script === undefined) {
      script = invocation.script;
      extraArgs = invocation.extraArgs;
    } else if (
      script.toLowerCase() !== invocation.script.toLowerCase()
      || !sameArgs(extraArgs, invocation.extraArgs)
    ) {
      return undefined;
    }

    const candidates = invocation.interpreter === undefined
      ? progValues
      : [invocation.interpreter];
    for (const candidate of candidates) {
      if (!interpreters.includes(candidate)) interpreters.push(candidate);
    }
  }

  if (script === undefined || interpreters.length === 0) return undefined;

  // A shim with no shebang runs its target directly; there is no script to pass on.
  if (script === "") {
    const program = interpreters.find((candidate) => files.isFile(candidate));
    return program === undefined ? undefined : { command: program, args: [] };
  }

  if (!files.isFile(script)) return undefined;
  const interpreter =
    interpreters.find((candidate) => HAS_SEPARATOR.test(candidate) && files.isFile(candidate))
    // Mirrors the shim's own else-branch: a bare name is left for PATH lookup.
    ?? interpreters.find((candidate) => !HAS_SEPARATOR.test(candidate));
  if (interpreter === undefined) return undefined;

  return { command: interpreter, args: [...extraArgs, script] };
}

interface ShimInvocation {
  /** undefined when the line runs `%_prog%`, whose values are collected separately. */
  interpreter: string | undefined;
  /** Empty when the shim has no interpreter and runs its target directly. */
  script: string;
  extraArgs: string[];
}

function parseInvocation(line: string, directory: string): ShimInvocation | undefined {
  const forwarding = line.lastIndexOf("%*");
  if (forwarding < 0) return undefined;
  // The real invocation is the last `&`-separated command; everything before it
  // is the exit-code and console-title boilerplate cmd-shim emits.
  const command = splitOutsideQuotes(line.slice(0, forwarding), "&").at(-1) ?? "";
  const [program, ...rest] = tokenize(command);
  if (program === undefined) return undefined;

  const usesProgVariable = /^%_prog%$/i.test(program);
  let interpreter: string | undefined;
  if (!usesProgVariable) {
    const expanded = expand(program, directory);
    if (expanded === undefined) return undefined;
    interpreter = win32.normalize(expanded);
  }

  if (rest.length === 0) {
    // `"%dp0%\..\pkg\tool.exe" %*` — the target is the program itself.
    return usesProgVariable ? undefined : { interpreter, script: "", extraArgs: [] };
  }

  const script = expand(rest.at(-1), directory);
  if (script === undefined) return undefined;
  const extraArgs: string[] = [];
  for (const argument of rest.slice(0, -1)) {
    const expanded = expand(argument, directory);
    if (expanded === undefined) return undefined;
    extraArgs.push(expanded);
  }
  return { interpreter, script: win32.normalize(script), extraArgs };
}

/** True when every line is either shim boilerplate or the invocation itself. */
function isOnlyBoilerplateAround(text: string): boolean {
  for (const line of text.split(/\r?\n/)) {
    const statement = line.trim().replace(/^@/, "");
    if (statement.includes("%*")) continue;
    if (!BOILERPLATE.some((shape) => shape.test(statement))) return false;
  }
  return true;
}

function assignmentsAreHarmless(text: string): boolean {
  for (const match of text.matchAll(ASSIGNMENT)) {
    if (!HARMLESS_ASSIGNMENT.test((match[1] ?? "").trim())) return false;
  }
  return true;
}

/** Substitute the shim-directory variables; any other `%…%` means we do not model this shim. */
function expand(value: string | undefined, directory: string): string | undefined {
  if (value === undefined) return undefined;
  const expanded = value.replace(SHIM_DIRECTORY, `${directory}\\`);
  return expanded.includes("%") ? undefined : expanded;
}

function sameArgs(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function splitOutsideQuotes(value: string, separator: string): string[] {
  const parts: string[] = [];
  let current = "";
  let inQuotes = false;
  for (const char of value) {
    if (char === '"') inQuotes = !inQuotes;
    if (char === separator && !inQuotes) {
      parts.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  parts.push(current);
  return parts;
}

/** Split a batch command into tokens, treating a quoted run as one token. */
function tokenize(value: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let started = false;
  let inQuotes = false;
  for (const char of value) {
    if (char === '"') {
      inQuotes = !inQuotes;
      started = true;
      continue;
    }
    if (!inQuotes && (char === " " || char === "\t")) {
      if (started) tokens.push(current);
      current = "";
      started = false;
      continue;
    }
    started = true;
    current += char;
  }
  if (started) tokens.push(current);
  return tokens;
}
