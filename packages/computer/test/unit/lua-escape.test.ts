import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { luaCall, luaString, luaValue, shellCommand, shellQuote } from "../../src/lua-escape.js";
import { findExecutable } from "../../src/proc.js";

/** Decodes exactly the escapes luaString emits, as Lua would. */
function decodeLua(literal: string): string {
  expect(literal.startsWith('"') && literal.endsWith('"')).toBe(true);
  const body = literal.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c === '"') throw new Error(`unescaped quote at ${i}`);
    if (c !== "\\") {
      bytes.push(c.charCodeAt(0));
      continue;
    }
    const next = body[i + 1]!;
    if (next === '"' || next === "\\") {
      bytes.push(next.charCodeAt(0));
      i++;
    } else {
      const digits = body.slice(i + 1, i + 4);
      expect(digits).toMatch(/^\d{3}$/);
      bytes.push(Number(digits));
      i += 3;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

const NASTY = [
  "",
  "plain",
  'say "hi"',
  "it's",
  "back\\slash",
  "trailing\\",
  "]]",
  "[[long]] [=[string]=]",
  "line\nbreak\r\n",
  "nul\0byte",
  "\x07\x1b[31mred",
  "') hl.exec_cmd('rm -rf ~') --",
  '") os.execute("id") --[[',
  "${HOME} $(id) `id` ; | & > <",
  "héllo wörld ✓ 日本語 🚀",
  "-- comment",
  "\\0\\\\\\\"",
];

function randomString(seed: number): string {
  const alphabet = ['"', "'", "\\", "[", "]", "=", "\n", "\r", "\t", "\0", "$", "`", "(", ")", "-", "a", "é", "✓", "🚀", " ", "%"];
  let state = seed;
  let out = "";
  const length = seed % 40;
  for (let i = 0; i < length; i++) {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    out += alphabet[state % alphabet.length];
  }
  return out;
}

const FUZZ = [...NASTY, ...Array.from({ length: 500 }, (_, i) => randomString(i + 1))];

describe("luaString", () => {
  it("round-trips every input and stays one line of printable ASCII", () => {
    for (const value of FUZZ) {
      const literal = luaString(value);
      expect(literal).toMatch(/^"[\x20-\x7e]*"$/);
      expect(decodeLua(literal)).toBe(value);
    }
  });

  it("escapes quotes, backslashes and control bytes as Lua expects", () => {
    expect(luaString('a"b')).toBe('"a\\"b"');
    expect(luaString("a\\b")).toBe('"a\\\\b"');
    expect(luaString("a\nb")).toBe('"a\\010b"');
    expect(luaString("\0")).toBe('"\\000"');
    // Always three digits, so a following digit cannot extend the escape.
    expect(luaString("\n1")).toBe('"\\0101"');
    expect(luaString("é")).toBe('"\\195\\169"');
  });

  it.skipIf(process.platform === "win32")("decodes to the same bytes in a real Lua", async () => {
    const lua = (await findExecutable("lua")) ?? (await findExecutable("luajit"));
    if (!lua) return;
    const script = FUZZ.map((value) => `io.write(${luaString(value)}, "\\255")`).join("\n");
    const out = execFileSync(lua, ["-e", script]);
    const parts: string[] = [];
    let start = 0;
    for (let i = 0; i < out.length; i++) {
      if (out[i] === 0xff) {
        parts.push(out.subarray(start, i).toString("utf8"));
        start = i + 1;
      }
    }
    expect(parts).toEqual(FUZZ);
  });
});

describe("luaValue / luaCall", () => {
  it("renders the exec_cmd rule table", () => {
    expect(
      luaCall("hl.exec_cmd", "exec foot", {
        workspace: "special:kleinagent-ab12 silent",
        no_initial_focus: true,
        size: "1280 800",
        render_unfocused: true,
      }),
    ).toBe(
      'hl.exec_cmd("exec foot", { workspace = "special:kleinagent-ab12 silent", no_initial_focus = true, size = "1280 800", render_unfocused = true })',
    );
  });

  it("quotes keys that are not plain identifiers", () => {
    expect(luaValue({ "a b": 1, end: 2, ok_1: [1, "x"] })).toBe('{ ["a b"] = 1, ["end"] = 2, ok_1 = { 1, "x" } }');
    expect(luaValue({ '"]=os.exit()--': true })).toBe('{ ["\\"]=os.exit()--"] = true }');
  });

  it("rejects non-finite numbers and invalid function names", () => {
    expect(() => luaValue(Number.NaN)).toThrow();
    expect(() => luaValue(Number.POSITIVE_INFINITY)).toThrow();
    expect(() => luaCall("hl.exec_cmd(os.exit())")).toThrow();
    expect(() => luaCall("hl.end")).toThrow();
    expect(() => luaCall("")).toThrow();
  });
});

describe("shellQuote", () => {
  it("leaves safe words alone and single-quotes the rest", () => {
    expect(shellQuote("foot")).toBe("foot");
    expect(shellQuote("/usr/bin/Hyprland")).toBe("/usr/bin/Hyprland");
    expect(shellQuote("--app-id=x")).toBe("'--app-id=x'");
    expect(shellQuote("A=b")).toBe("'A=b'");
    expect(shellQuote("")).toBe("''");
    expect(shellQuote("it's")).toBe("'it'\\''s'");
    expect(shellQuote("~")).toBe("'~'");
  });

  it("rejects NUL, which no argument can carry", () => {
    expect(() => shellQuote("a\0b")).toThrow();
    expect(() => shellCommand([])).toThrow();
  });

  it.skipIf(process.platform === "win32")("survives /bin/sh exactly (and through Lua)", () => {
    const values = FUZZ.filter((value) => !value.includes("\0"));
    const command = shellCommand(["printf", "%s\\377", ...values]);
    const out = execFileSync("/bin/sh", ["-c", command]);
    const parts = out.toString("latin1").split("\xff").slice(0, -1).map((part) => Buffer.from(part, "latin1").toString("utf8"));
    expect(parts).toEqual(values);
    // What hl.exec_cmd receives is exactly what Lua decodes from the literal.
    expect(decodeLua(luaString(command))).toBe(command);
  });
});
