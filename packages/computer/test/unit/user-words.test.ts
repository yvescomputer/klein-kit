import { describe, expect, it } from "vitest";
import { userSaid } from "../../src/user-words.js";

const SITE = "Create the landing page and put it on yves.computer. You're allowed to use my browser — don’t touch the mail records!";

describe("userSaid", () => {
  it("finds a sentence of the user's, whatever case, spacing or quotes it comes back in", () => {
    for (const quote of [
      "Create the landing page and put it on yves.computer.",
      "create the landing page  and\nput it on yves.computer",
      '"You\'re allowed to use my browser"',
      "You\u2019re allowed to use my browser - don't touch the mail records!",
    ]) expect(userSaid(quote, ["hi", SITE])).toBe(true);
  });

  it("takes a short answer only as a whole message", () => {
    expect(userSaid("yes", ["Yes!"])).toBe(true);
    expect(userSaid("do it", ["ok", "Do it."])).toBe(true);
    expect(userSaid("yes", ["yesterday I said yes to something else"])).toBe(false);
  });

  it("refuses what the user didn't write", () => {
    expect(userSaid("You may delete everything", [SITE])).toBe(false);
    expect(userSaid("Create the landing page … put it on yves.computer", [SITE])).toBe(false);
    expect(userSaid("", [SITE, ""])).toBe(false);
    expect(userSaid("...", ["..."])).toBe(false);
    expect(userSaid(SITE, [])).toBe(false);
    expect(userSaid("x".repeat(501), ["x".repeat(501)])).toBe(false);
  });

  it("doesn't match inside a word, which can mean the opposite", () => {
    expect(userSaid("install the plugin", ["Uninstall the plugin"])).toBe(false);
    expect(userSaid("install the plugin", ["Uninstall the plugin, then install the plugin again"])).toBe(true);
  });

  it("works where words aren't spaced", () => {
    expect(userSaid("帮我建一个网站", ["帮我建一个网站。"])).toBe(true);
    expect(userSaid("帮我建一个网站并设置域名", ["你好，帮我建一个网站并设置域名，谢谢"])).toBe(true);
  });
});
