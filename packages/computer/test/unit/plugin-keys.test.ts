import { describe, expect, it } from "vitest";
import { keyChord, MOD_MASK, textChords, usLayout } from "../../src/plugin-keys.js";

describe("klein-hypr keys", () => {
  it("types US-layout ASCII, with shift where a US keyboard needs it", () => {
    expect(textChords("aA1!")).toEqual([
      [0, 30],
      [MOD_MASK.shift, 30],
      [0, 2],
      [MOD_MASK.shift, 2],
    ]);
    expect(textChords("hi there\n")).toHaveLength(9);
    expect(textChords("a\r\nb")).toEqual([[0, 30], [0, 28], [0, 48]]);
  });

  it("can't type what a US keyboard has no key for", () => {
    expect(textChords("café")).toBeUndefined();
    expect(textChords("✓")).toBeUndefined();
  });

  it("reads press_key chords", () => {
    expect(keyChord("Return")).toEqual([0, 28]);
    expect(keyChord("ctrl+l")).toEqual([MOD_MASK.ctrl, 38]);
    expect(keyChord("ctrl+shift+t")).toEqual([MOD_MASK.ctrl | MOD_MASK.shift, 20]);
    expect(keyChord("shift+Tab")).toEqual([MOD_MASK.shift, 15]);
    expect(keyChord("alt+F4")).toEqual([MOD_MASK.alt, 62]);
    expect(keyChord("ctrl++")).toEqual([MOD_MASK.ctrl | MOD_MASK.shift, 13]);
    expect(keyChord("hyper+q")).toBeUndefined();
    expect(keyChord("XF86AudioPlay")).toBeUndefined();
  });

  it("knows a US layout when it sees one", () => {
    expect(usLayout({ keyboards: [{ main: true, layout: "us", active_keymap: "English (US)" }] })).toBe(true);
    expect(usLayout({ keyboards: [{ main: true, layout: "de", active_keymap: "German" }] })).toBe(false);
    expect(usLayout({ keyboards: [] })).toBe(false);
  });
});
