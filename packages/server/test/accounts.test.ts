import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { addProviderAccount, updateProviderAccount } from "@klein-kit/core";
import { connect } from "@klein-kit/client";
import { startServer, type KleinServerOptions, type SessionSource } from "../src/index.js";
import { installFakeProvider, seenSessionOptions } from "./fake-provider.js";
import { removeTestDirectory } from "./cleanup.js";

beforeAll(() => installFakeProvider());
const cleanups: Array<() => Promise<void>> = [];
beforeEach(async () => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "klein-remote-accounts-")));
  cleanups.push(() => removeTestDirectory(folder));
  vi.stubEnv("KLEIN_ACCOUNTS_DIR", folder);
  vi.stubEnv("PI_CODING_AGENT_DIR", join(folder, "pi"));
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

const work = () => addProviderAccount({ provider: "pi", name: "Work", env: { ACCOUNT: "work", SECRET: "hunter2" } });
async function setup(options: KleinServerOptions = {}) {
  const server = await startServer({ port: 0, ...options });
  cleanups.push(() => server.close());
  const client = await connect(server.url, { token: server.token, pingIntervalMs: 0 });
  cleanups.push(() => client.close());
  return { server, client };
}
const lastAccount = () => seenSessionOptions.at(-1)?.env?.["ACCOUNT"];

describe("accounts of a remote machine", () => {
  it("lists those that can be used, without their sign-in", async () => {
    const added = await work();
    const off = await addProviderAccount({ provider: "pi", name: "Off", env: { ACCOUNT: "off" } });
    await updateProviderAccount(off.id, { enabled: false }, "pi");
    const { client } = await setup();
    const standing = await client.accounts("pi");
    expect(standing?.switching).toBe("automatic");
    expect(standing?.accounts.map(({ id, preferred }) => [id, preferred])).toEqual([["default", true], [added.id, undefined]]);
    expect(standing?.accounts[1]).toEqual({ id: added.id, name: "Work" });
    expect(JSON.stringify(standing)).not.toMatch(/hunter2|loginCommand|env/);
    await expect(client.accounts("nobody" as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("starts a session on the account picked for it, and says so to whoever attaches", async () => {
    const added = await work();
    const { client, server } = await setup();
    const session = await client.createAgent({ provider: "pi", account: added.id });
    expect(lastAccount()).toBe("work");
    expect(session.account).toBe(added.id);
    const other = await connect(server.url, { token: server.token, pingIntervalMs: 0 });
    cleanups.push(() => other.close());
    expect((await other.attach(session.id)).account).toBe(added.id);
  });

  it("moves a running session over with its next turn", async () => {
    const added = await work();
    const { client } = await setup();
    const session = await client.createAgent({ provider: "pi" });
    expect(session.account).toBe("default");
    await session.prompt("one");
    await session.useAccount!(added.id);
    expect(session.account).toBe(added.id);
    const switched: unknown[] = [];
    session.on("notice", (event) => switched.push(event.accountSwitch?.to.name));
    await session.prompt("two");
    expect(switched).toEqual(["Work"]);
    expect(lastAccount()).toBe("work");
    await expect(session.useAccount!("gone")).rejects.toThrow("Account not found");
    expect(session.account).toBe(added.id);
  });

  it("prefers an account for the sessions started from then on", async () => {
    const added = await work();
    const { client } = await setup();
    await client.preferAccount("pi", added.id);
    expect((await client.accounts("pi"))?.accounts.find((account) => account.preferred)?.id).toBe(added.id);
    expect((await client.createAgent({ provider: "pi" })).account).toBe(added.id);
    await expect(client.preferAccount("pi", "gone")).rejects.toThrow("Account not found");
  });

  it("explains a session that only knows one account", async () => {
    const { client } = await setup();
    const session = await client.createAgent({ provider: "pi" });
    const added = await work();
    await expect(session.useAccount!(added.id)).rejects.toThrow("before there was another account");
  });

  it("leaves the choice to an embedding app that keeps its own record", async () => {
    const added = await work();
    const preferAccount = vi.fn<NonNullable<SessionSource["preferAccount"]>>(async () => undefined);
    const nowhere = () => Promise.reject(new Error("not here"));
    const { client } = await setup({
      sessionSource: { list: () => [], get: () => undefined, open: nowhere, create: nowhere, preferAccount },
    });
    await client.preferAccount("pi", added.id);
    expect(preferAccount).toHaveBeenCalledWith("pi", added.id);
  });
});
