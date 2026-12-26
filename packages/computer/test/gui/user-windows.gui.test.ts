// The user's own windows, end to end: a second agent desktop stands in for
// the user's session (its compositor, its Wayland socket and its own buses),
// with the GTK fixture as "their" app. Klein lists it, captures it, reads its
// accessibility tree and acts on it element by element, and refuses anything
// that would take the user's pointer, keys or focus. The user's real session
// is never involved: everything runs inside the hidden test host.

import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AgentDesktop, ComputerService, DEFAULT_COMPUTER_SETTINGS, imageSize, reapOrphans } from "../../src/index.js";
import type { ComputerPrompt, PromptAnswer, ToolResult, UserSession } from "../../src/index.js";
import { guiEnabled, startTestHost, waitFor } from "./harness.js";
import type { TestHost } from "./harness.js";

const app = fileURLToPath(new URL("./apps/a11y-app.py", import.meta.url));
const text = (result: ToolResult) => (result.content[0] as { text: string }).text;
const json = <T = Record<string, unknown>>(result: ToolResult) => {
  if (result.isError) throw new Error(text(result));
  return JSON.parse(text(result)) as T;
};

describe.skipIf(!guiEnabled)("the user's own windows, through accessibility only", () => {
  let host: TestHost;
  let user: AgentDesktop;
  let service: ComputerService;
  let window: string;
  let address: string;
  const prompts: ComputerPrompt[] = [];
  const log = () => join(host.dir, "user-app.log");
  const entries = async () =>
    (await readFile(log(), "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  const call = (tool: string, args: Record<string, unknown> = {}) => service.call({ chatId: "user-chat" }, tool, args);
  const idOf = (tree: string, role: string, name: string) => new RegExp(`(e\\d+) ${role} ${JSON.stringify(name)}`).exec(tree)?.[1];

  beforeAll(async () => {
    host = await startTestHost();
    user = await AgentDesktop.start({ host: host.hypr, stateDir: join(host.dir, "user-state"), homesDir: join(host.dir, "user-homes"), idleTimeoutMs: 0 });
    expect(user.isolation.a11yAddress).toBeDefined();
    await rm(log(), { force: true });
    await user.launch(["python3", app, log()]);
    await waitFor("the fixture", async () => (await entries()).some((entry) => entry.ready) || undefined, 15_000);
    address = (await waitFor("its window", async () => (await user.clients()).find((client) => client.title === "A11y fixture"), 15_000)).address;
    window = `u:${address}`;
    const session: UserSession = {
      hypr: user.hypr,
      socket: user.socket,
      a11y: async () => ({ busAddress: user.isolation.busAddress, a11yAddress: user.isolation.a11yAddress!, runtimeDir: user.isolation.privateRuntimeDir }),
    };
    service = new ComputerService({
      host: () => undefined,
      userSession: async () => session,
      stateDir: join(host.dir, "service"),
      homesDir: join(host.dir, "homes"),
      settings: () => ({ ...DEFAULT_COMPUTER_SETTINGS, enabled: true }),
      // The user: allows the app for this chat, says yes to anything else.
      ask: async (prompt): Promise<PromptAnswer> => {
        prompts.push(prompt);
        return prompt.kind === "access" ? "chat" : "allow";
      },
      remember: () => {},
      audit: null,
    });
  });

  afterAll(async () => {
    await service?.dispose();
    await user?.stop();
    await reapOrphans({ desktops: user ? [user.id] : [], includeLive: true });
    await host?.stop();
  });

  it("lists the window, and shows its title only once the app is allowed", async () => {
    const before = json<{ windows: Array<Record<string, unknown>> }>(await call("list_windows", { scope: "user" })).windows;
    expect(before.find((entry) => entry.window === window)).toMatchObject({ access: "ask" });
    expect(JSON.stringify(before)).not.toContain("A11y fixture");
  });

  it("captures the window and reads its tree (asking first)", async () => {
    const result = await call("get_window_state", { window });
    const info = json<{ scope: string; rev: number; size: [number, number]; tree_note?: string }>(result);
    expect(prompts.at(-1)).toMatchObject({ kind: "access", scope: "user" });
    expect(info).toMatchObject({ scope: "user", rev: expect.any(Number) });
    const tree = (result.content[1] as { text: string }).text;
    expect(tree).toMatch(/button "Send report"/);
    const image = result.content.find((part) => part.type === "image") as { data: string } | undefined;
    expect(image).toBeDefined();
    expect(imageSize(Buffer.from(image!.data, "base64"))).toEqual({ width: info.size[0], height: info.size[1] });
  });

  it("acts element by element, never with the pointer or keys, password fields included", async () => {
    // The user is in another window (a terminal), not this one.
    await user.launch(["foot"]);
    const other = await waitFor("another window", async () => (await user.clients()).find((client) => client.class === "foot"), 15_000);
    await user.focus(other.address);
    await waitFor("focus elsewhere", async () => ((await user.hypr.activeWindow())?.address === other.address ? true : undefined));
    const result = await call("get_window_state", { window, include_screenshot: false });
    const { rev } = json<{ rev: number }>(result);
    const tree = (result.content[1] as { text: string }).text;
    expect(json(await call("type_text", { window, element: idOf(tree, "text", "Subject"), rev, text: "From Klein", replace: true }))).toMatchObject({
      ok: true,
      value: "From Klein",
    });
    await waitFor("the text", async () => (await entries()).some((entry) => entry.subject === "From Klein") || undefined);
    expect(json(await call("click", { window, element: idOf(tree, "button", "Send report"), rev }))).toMatchObject({ ok: true, via: "accessibility" });
    await waitFor("the press", async () => (await entries()).some((entry) => entry.clicked === "Send report") || undefined);
    // The button's name asks nothing: confirming a step is the agent's call.
    expect(prompts.some((prompt) => prompt.kind === "action")).toBe(false);
    const password = await call("set_value", { window, element: idOf(tree, "password text", "Password"), rev, value: "x" });
    expect(json(password)).toMatchObject({ ok: true, value: "(hidden)" });
    await waitFor("the password", async () => (await entries()).some((entry) => entry.password_changed) || undefined);
    for (const [tool, args] of [["click", { x: 5, y: 5 }], ["press_key", { keys: "Return" }], ["type_text", { text: "x" }]] as const) {
      expect(text(await call(tool, { window, ...args }))).toMatch(/^BACKGROUND_UNSUPPORTED/);
    }
  });

  it("does nothing in the window the user is in", async () => {
    await user.focus(address);
    await waitFor("focus", async () => ((await user.hypr.activeWindow())?.address === address ? true : undefined));
    const result = await call("get_window_state", { window, include_screenshot: false });
    const { rev, in_use_by_user } = json<{ rev: number; in_use_by_user: boolean }>(result);
    expect(in_use_by_user).toBe(true);
    const tree = (result.content[1] as { text: string }).text;
    const refused = await call("perform_action", { window, element: idOf(tree, "check box", "Remember me"), rev, action: "click" });
    expect(text(refused)).toMatch(/^BACKGROUND_UNSUPPORTED: the user is using this window/);
    expect((await entries()).some((entry) => entry.remember === true)).toBe(false);
  });
});
