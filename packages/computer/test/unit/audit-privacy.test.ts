import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";
import { AuditLog } from "../../src/audit.js";
import { describeCall } from "../../src/log.js";

const content = "secret sample";
const args = {
  text: content, keys: [content], modifiers: content, paths: [content], summary: content, reason: content,
  url: content, query: content, action: content, value: content, kind: content, arguments: { text: content },
  button: "left", count: 2, include_screenshot: true,
};

it("drops raw tool arguments and arbitrary helper details at the disk boundary", async () => {
  const dir = await mkdtemp(join(tmpdir(), "klein-audit-"));
  try {
    const log = new AuditLog(dir);
    const entry = {
      tool: "act_and_observe", args, chat: "test", ms: 2, at: new Date().toISOString(),
      ok: true, app: content, window: content, note: `Waited for ${content}`, private: content,
    };
    await log.write(entry);
    const raw = await readFile(log.pathFor("test"), "utf8");
    expect(raw).not.toContain(content);
    expect(JSON.parse(raw).args).toEqual({ button: "left", count: 2, include_screenshot: true });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("leaves text and control values out of Computer pane history", () => {
  for (const tool of [
    "type_text", "press_key", "set_value", "paste", "select_text", "perform_action", "clipboard",
    "list_apps", "confirm_action", "request_handoff", "browser_open", "browser_navigate", "browser_select",
    "browser_extract", "browser_press_key", "browser_type", "browser_wait", "click",
  ]) {
    expect(describeCall(tool, args, { ok: true })).not.toContain(content);
  }
});
