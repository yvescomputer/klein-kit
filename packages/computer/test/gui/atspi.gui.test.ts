import { readFile, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AgentDesktop, AtspiClient, AtspiError, reapOrphans } from "../../src/index.js";
import type { AtspiNode } from "../../src/index.js";
import { guiEnabled, startTestHost, waitFor } from "./harness.js";
import type { TestHost } from "./harness.js";

const app = fileURLToPath(new URL("./apps/a11y-app.py", import.meta.url));

/** The user's own a11y bus answers (nothing here may take its socket path). */
function userA11yBusAlive(): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(`/run/user/${process.getuid?.() ?? 1000}/at-spi/bus_0`);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

describe.skipIf(!guiEnabled)("accessibility on an agent desktop", () => {
  let host: TestHost;
  let desktop: AgentDesktop;
  let atspi: AtspiClient;
  let pid: number;
  const log = () => readFile(join(host.dir, "a11y-app.log"), "utf8").then((text) => text.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>));
  let userBusBefore: boolean;

  beforeAll(async () => {
    userBusBefore = await userA11yBusAlive();
    host = await startTestHost();
    desktop = await AgentDesktop.start({
      host: host.hypr,
      stateDir: join(host.dir, "state"),
      homesDir: join(host.dir, "homes"),
      idleTimeoutMs: 0,
    });
    expect(desktop.isolation.a11yAddress).toMatch(/^unix:path=.*\/rt\/at-spi\//);
    atspi = new AtspiClient({
      stateDir: desktop.stateDir,
      busAddress: desktop.isolation.busAddress,
      a11yAddress: desktop.isolation.a11yAddress!,
      runtimeDir: desktop.isolation.privateRuntimeDir,
    });
    await rm(join(host.dir, "a11y-app.log"), { force: true });
    await desktop.launch(["python3", app, join(host.dir, "a11y-app.log")]);
    await waitFor("fixture ready", async () => ((await log()).some((entry) => entry.ready) ? true : undefined), 15_000);
    const client = await waitFor("fixture window", async () => (await desktop.clients()).find((c) => c.title === "A11y fixture"), 15_000);
    pid = client.pid;
  });

  afterAll(async () => {
    await atspi?.stop();
    await desktop?.stop();
    await reapOrphans({ desktops: desktop ? [desktop.id] : [], includeLive: true });
    await host?.stop();
    // The user's own accessibility bus is exactly as it was.
    expect(await userA11yBusAlive()).toBe(userBusBefore);
  });

  const find = async (role: string, name: string): Promise<AtspiNode> => {
    const tree = await waitFor(`${role} ${name}`, async () => {
      const found = await atspi.tree(pid, "A11y fixture");
      return found.nodes.some((node) => node.role === role && node.name === name) ? found : undefined;
    });
    return tree.nodes.find((node) => node.role === role && node.name === name)!;
  };

  it("reads the window's tree with roles, names, actions and frames", async () => {
    const tree = await atspi.tree(pid, "A11y fixture");
    expect(tree.title).toBe("A11y fixture");
    const button = await find("button", "Send report");
    expect(button.actions).toContain("click");
    expect(button.frame?.[2]).toBeGreaterThan(0);
    const subject = await find("text", "Subject");
    expect(subject.editable_text).toBe(true);
    expect((await find("password text", "Password")).password).toBe(true);
  });

  it("presses a button, fills a field and ticks a check box, and the app sees each", async () => {
    const button = await find("button", "Send report");
    expect(await atspi.action(pid, "A11y fixture", button.path)).toEqual({ action: "click" });
    await waitFor("click logged", async () => ((await log()).some((e) => e.clicked === "Send report") ? true : undefined));
    const subject = await find("text", "Subject");
    const set = await atspi.setText(pid, "A11y fixture", subject.path, "Quarterly numbers", true);
    expect(set.value).toBe("Quarterly numbers");
    await waitFor("text logged", async () => ((await log()).some((e) => e.subject === "Quarterly numbers") ? true : undefined));
    const remember = await find("check box", "Remember me");
    await atspi.action(pid, "A11y fixture", remember.path, "click");
    await waitFor("toggle logged", async () => ((await log()).some((e) => e.remember === true) ? true : undefined));
  });

  it("writes a password field without reading it back", async () => {
    const password = await find("password text", "Password");
    expect(await atspi.setText(pid, "A11y fixture", password.path, "hunter2", true)).toMatchObject({ value: "(hidden)" });
    await waitFor("password logged", async () => ((await log()).some((e) => e.password_changed) ? true : undefined));
  });

  it("finds the element at a point, and reports a stale path", async () => {
    const button = await find("button", "Send report");
    const [x, y, w, h] = button.frame!;
    const hit = await atspi.atPoint(pid, "A11y fixture", x + Math.floor(w / 2), y + Math.floor(h / 2));
    expect(hit?.name).toBe("Send report");
    await expect(atspi.action(pid, "A11y fixture", [99, 99])).rejects.toBeInstanceOf(AtspiError);
  });
});
