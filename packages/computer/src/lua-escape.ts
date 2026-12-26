// The one place that turns untrusted text into Hyprland Lua (`hyprctl eval`)
// and into the shell command lines that hl.exec_cmd hands to /bin/sh. Every
// string interpolated into an eval goes through here; nothing else builds
// Lua or shell source by concatenation. App names, args and URLs come from
// the model, so a missed quote here would be code execution in the user's
// compositor.

export type LuaValue = string | number | boolean | readonly LuaValue[] | { readonly [key: string]: LuaValue };

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LUA_KEYWORDS = new Set([
  "and", "break", "do", "else", "elseif", "end", "false", "for", "function", "goto", "if", "in",
  "local", "nil", "not", "or", "repeat", "return", "then", "true", "until", "while",
]);

/**
 * A double-quoted Lua string literal. Only printable ASCII passes through;
 * every other byte of the UTF-8 encoding (newlines, NUL, control characters,
 * non-ASCII) becomes a three-digit decimal escape, so the literal is a single
 * line of plain ASCII whatever the input, and Lua decodes it back to exactly
 * the original bytes.
 */
export function luaString(value: string): string {
  let out = '"';
  for (const byte of Buffer.from(value, "utf8")) {
    if (byte === 0x22) out += '\\"';
    else if (byte === 0x5c) out += "\\\\";
    else if (byte >= 0x20 && byte < 0x7f) out += String.fromCharCode(byte);
    else out += `\\${byte.toString().padStart(3, "0")}`;
  }
  return `${out}"`;
}

function luaKey(key: string): string {
  return IDENTIFIER.test(key) && !LUA_KEYWORDS.has(key) ? key : `[${luaString(key)}]`;
}

/** A Lua expression for a string, finite number, boolean, array or record. */
export function luaValue(value: LuaValue): string {
  if (typeof value === "string") return luaString(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError(`cannot pass ${value} to Lua`);
    return String(value);
  }
  if (Array.isArray(value)) return `{ ${value.map((item) => luaValue(item)).join(", ")} }`;
  const entries = Object.entries(value as { readonly [key: string]: LuaValue });
  if (entries.length === 0) return "{}";
  return `{ ${entries.map(([key, item]) => `${luaKey(key)} = ${luaValue(item)}`).join(", ")} }`;
}

/**
 * A call statement such as `hl.exec_cmd("foot", { workspace = "2" })`. The
 * function name is fixed by Klein's code, never by input, and is validated as
 * a dotted identifier.
 */
export function luaCall(fn: string, ...args: LuaValue[]): string {
  if (!fn.split(".").every((part) => IDENTIFIER.test(part) && !LUA_KEYWORDS.has(part))) {
    throw new TypeError(`not a Lua function name: ${fn}`);
  }
  return `${fn}(${args.map((arg) => luaValue(arg)).join(", ")})`;
}

// No "=": an unquoted first word like A=b would be read as an assignment.
const SHELL_SAFE = /^[A-Za-z0-9_@%+:,./-]+$/;

/**
 * One POSIX shell word that expands to exactly `arg`. Single quotes allow
 * everything but a single quote, which is closed, escaped and reopened. NUL
 * cannot appear in an argument at all, so it is rejected.
 */
export function shellQuote(arg: string): string {
  if (arg.includes("\0")) throw new TypeError("shell arguments cannot contain NUL");
  if (SHELL_SAFE.test(arg)) return arg;
  return `'${arg.replaceAll("'", `'\\''`)}'`;
}

/** A shell command line that runs `argv` verbatim (no expansion, no globbing). */
export function shellCommand(argv: readonly string[]): string {
  if (argv.length === 0) throw new TypeError("empty command");
  return argv.map(shellQuote).join(" ");
}
