import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { linkedFile, linkedFileResponse, linksTo } from "../src/linked-files.js";

describe("linkedFile", () => {
  it.each([
    ["./review.html", "./review.html"],
    ["review.html#finding-2", "review.html"],
    ["slides.pdf#page=14", "slides.pdf"],
    ["slides.pdf:14", "slides.pdf"],
    ["src/a.ts:42:7", "src/a.ts"],
    ["src/a.ts:10-20", "src/a.ts"],
    ["src/a.ts#L42", "src/a.ts"],
    ["/a/My%20Report.pdf", "/a/My Report.pdf"],
    ["/a/My Report.pdf", "/a/My Report.pdf"],
    ["file:///a/b.md", "/a/b.md"],
    ["file://localhost/a/b.md", "/a/b.md"],
    ["file:///C:/a/b.md", "C:/a/b.md"],
    ["100%.md", "100%.md"],
    ["~/x.md", "~/x.md"],
  ])("%s names %s", (href, file) => expect(linkedFile(href)).toBe(file));

  it.each(["https://example.org/a.pdf", "mailto:a@example.org", "javascript:alert(1)", "//host/share/a.md", "file://host/a.md", "#top", "", "a\0b"])(
    "%j is no file", (href) => expect(linkedFile(href)).toBeUndefined());
});

describe("linksTo", () => {
  it.each([
    ["See [the report](./review.html).", "./review.html"],
    ["[a](</tmp/My Report.pdf#page=3>)", "/tmp/My Report.pdf"],
    ["[a](/tmp/a%20b.md \"title\")", "/tmp/a b.md"],
    ["[a](/tmp/x(1).md)", "/tmp/x(1).md"],
    ["![shot](out/shot.png)", "out/shot.png"],
    ["See [it][1].\n\n[1]: docs/a.md", "docs/a.md"],
    ["Wrote `out/report.html`.", "out/report.html"],
    ["Page `slides.pdf#page=3` has it", "slides.pdf"],
    ['\ue200visualize\ue202{"path":"/x/flow.html"}\ue201', "/x/flow.html"],
    [':codex-file-citation{path="/x/a b.ts" line=3}', "/x/a b.ts"],
  ])("%j", (text, file) => expect(linksTo(text, file)).toBe(true));

  it.each([
    ["The key is in /home/alex/.ssh/id_ed25519", "/home/alex/.ssh/id_ed25519"],
    ["[a](/tmp/a.md.bak)", "/tmp/a.md"],
    ["Run `cat notes.md`", "notes.md"],
    ["[a](https://example.org/a.md)", "/a.md"],
  ])("%j doesn't link to %s", (text, file) => expect(linksTo(text, file)).toBe(false));
});

describe("linkedFileResponse", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "klein-linked-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("sends a file as it is, from the session's folder or by its whole path", async () => {
    writeFileSync(join(dir, "a.pdf"), "%PDF-1.7");
    for (const [file, cwd] of [["a.pdf", dir], [join(dir, "a.pdf"), undefined]] as const) {
      const response = await linkedFileResponse(file, cwd);
      expect([response.status, response.headers.get("content-type"), response.headers.get("content-length")]).toEqual([200, "application/pdf", "8"]);
      expect(await response.text()).toBe("%PDF-1.7");
    }
    writeFileSync(join(dir, "empty.txt"), "");
    expect(await (await linkedFileResponse("empty.txt", dir)).text()).toBe("");
  });

  it("puts a policy before everything in a page", async () => {
    writeFileSync(join(dir, "r.html"), "<!doctype html><html><body>Hi</body></html>");
    const page = await (await linkedFileResponse("r.html", dir)).text();
    expect(page).toMatch(/^<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none';/);
    expect(await (await linkedFileResponse("r.html", dir, (html) => `safe ${html}`)).text()).toMatch(/^safe <!doctype/);
  });

  it("says why there is nothing to send", async () => {
    mkdirSync(join(dir, "sub"));
    symlinkSync(join(dir, "gone"), join(dir, "dangling.md"));
    const answer = async (file: string, cwd: string | undefined = dir) => {
      const response = await linkedFileResponse(file, cwd);
      return [response.status, ((await response.json()) as { error: string }).error];
    };
    expect(await answer("sub")).toEqual([415, "sub is a folder"]);
    expect(await answer("no.md")).toEqual([404, "no.md isn't there any more"]);
    expect(await answer("dangling.md")).toEqual([404, "dangling.md isn't there any more"]);
    expect((await linkedFileResponse("a.md", undefined)).status).toBe(404);
    if (process.platform !== "win32") {
      execFileSync("mkfifo", [join(dir, "pipe")]);
      expect(await answer("pipe")).toEqual([415, "pipe isn't a file"]);
    }
  });
});
