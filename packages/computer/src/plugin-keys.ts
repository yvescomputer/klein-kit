// Keys for klein-hypr: evdev key codes (what a physical key sends) with xkb
// modifier masks. The app reads them through the user's own keymap, so text
// comes out right only with a US layout; Klein checks the layout before it
// types through the plugin (see usLayout).

/** xkb's real modifier masks, as wl_keyboard.modifiers carries them. */
export const MOD_MASK = { shift: 1, ctrl: 4, alt: 8, super: 64 } as const;

const LETTERS = "qwertyuiop".split("").map((c, i) => [c, 16 + i] as const)
  .concat("asdfghjkl".split("").map((c, i) => [c, 30 + i] as const))
  .concat("zxcvbnm".split("").map((c, i) => [c, 44 + i] as const));
const DIGITS = "1234567890".split("").map((c, i) => [c, 2 + i] as const);

/** Unshifted characters, then the ones a US keyboard types with shift. */
const PLAIN: Record<string, number> = {
  ...Object.fromEntries(LETTERS),
  ...Object.fromEntries(DIGITS),
  " ": 57, "-": 12, "=": 13, "[": 26, "]": 27, ";": 39, "'": 40, "`": 41, "\\": 43, ",": 51, ".": 52, "/": 53,
  "\n": 28, "\t": 15,
};
const SHIFTED: Record<string, string> = {
  "!": "1", "@": "2", "#": "3", $: "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0",
  _: "-", "+": "=", "{": "[", "}": "]", ":": ";", '"': "'", "~": "`", "|": "\\", "<": ",", ">": ".", "?": "/",
};

/** Named keys, as press_key spells them (XKB keysym names). */
const NAMED: Record<string, number> = {
  return: 28, enter: 28, escape: 1, esc: 1, tab: 15, backspace: 14, space: 57, delete: 111,
  up: 103, down: 108, left: 105, right: 106, home: 102, end: 107, page_up: 104, prior: 104, page_down: 109, next: 109, insert: 110,
  f1: 59, f2: 60, f3: 61, f4: 62, f5: 63, f6: 64, f7: 65, f8: 66, f9: 67, f10: 68, f11: 87, f12: 88,
  minus: 12, equal: 13, plus: 13, bracketleft: 26, bracketright: 27, semicolon: 39, apostrophe: 40, grave: 41,
  backslash: 43, comma: 51, period: 52, slash: 53,
};

export type Chord = readonly [mods: number, code: number];

/** One character as a key, or undefined when a US keyboard has no key for it. */
function charChord(char: string): Chord | undefined {
  if (char in PLAIN) return [0, PLAIN[char]!];
  const lower = char.toLowerCase();
  if (char !== lower && lower in PLAIN && /[a-z]/.test(lower)) return [MOD_MASK.shift, PLAIN[lower]!];
  const base = SHIFTED[char];
  return base !== undefined ? [MOD_MASK.shift, PLAIN[base]!] : undefined;
}

/** Text as key presses, or undefined when it has a character a US keyboard can't type (é, ✓...). */
export function textChords(text: string): Chord[] | undefined {
  const chords: Chord[] = [];
  for (const char of text.replace(/\r\n?/g, "\n")) {
    const chord = charChord(char);
    if (!chord) return undefined;
    chords.push(chord);
  }
  return chords;
}

/** A press_key chord ("ctrl+shift+t", "Return", "a"), or undefined when it names a key klein-hypr can't send. */
export function keyChord(chord: string): Chord | undefined {
  const parts = chord.split("+").filter(Boolean);
  if (parts.length === 0) return undefined;
  // "ctrl++" is ctrl and plus.
  if (chord.endsWith("++")) parts.push("+");
  const key = parts.pop()!;
  let mods = 0;
  for (const part of parts) {
    const name = part.toLowerCase() as keyof typeof MOD_MASK | "control" | "meta" | "logo";
    const mod = name === "control" ? MOD_MASK.ctrl : name === "meta" || name === "logo" ? MOD_MASK.super : MOD_MASK[name as keyof typeof MOD_MASK];
    if (mod === undefined) return undefined;
    mods |= mod;
  }
  const named = NAMED[key.toLowerCase()];
  if (named !== undefined) return [mods, named];
  if (key.length !== 1) return undefined;
  const plain = charChord(key);
  return plain ? [mods | plain[0], plain[1]] : undefined;
}

/** Whether the user's keyboard layout types what these key codes mean (a US layout). */
export function usLayout(devices: { keyboards?: Array<{ main?: boolean; layout?: string; active_keymap?: string }> }): boolean {
  const keyboards = devices.keyboards ?? [];
  const main = keyboards.find((keyboard) => keyboard.main) ?? keyboards[0];
  if (!main) return false;
  const layout = (main.layout ?? "").split(",")[0]?.trim().toLowerCase();
  return layout === "us" || /^english \(us\)$/i.test(main.active_keymap ?? "");
}
