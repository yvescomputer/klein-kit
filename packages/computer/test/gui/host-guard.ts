// Watches the user's real compositor while GUI tests run and records
// anything a test caused there beyond the one hidden test-host window. The
// user keeps working during the run, so their own cursor, focus and
// workspace changes are expected; what must never happen is a test window
// becoming active, being shown, or landing on a normal workspace, or the
// user's accessibility bus being touched.

import { createConnection } from "node:net";
import type { Socket } from "node:net";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { Hypr } from "../../src/index.js";
import { realRuntimeDir } from "../../src/isolation.js";

export interface HostEvent {
  name: string;
  data: string;
}

async function atSpiEntries(): Promise<string[]> {
  return (await readdir(join(realRuntimeDir(), "at-spi")).catch(() => [])).sort();
}

export class HostGuard {
  readonly events: HostEvent[] = [];
  readonly #socket: Socket;
  readonly #atSpiBefore: string[];
  readonly #host: Hypr;

  private constructor(host: Hypr, socket: Socket, atSpiBefore: string[]) {
    this.#host = host;
    this.#socket = socket;
    this.#atSpiBefore = atSpiBefore;
    let buffer = "";
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        const split = line.indexOf(">>");
        if (split > 0) this.events.push({ name: line.slice(0, split), data: line.slice(split + 2) });
      }
    });
  }

  static async start(host: Hypr): Promise<HostGuard> {
    const path = join(realRuntimeDir(), "hypr", host.instance, ".socket2.sock");
    const socket = await new Promise<Socket>((resolve, reject) => {
      const s = createConnection(path, () => resolve(s));
      s.once("error", reject);
    });
    return new HostGuard(host, socket, await atSpiEntries());
  }

  /**
   * Problems attributable to the tests: `addresses` are the host windows the
   * tests own (the test host), `workspacePrefix` their hidden workspaces.
   */
  async violations(addresses: readonly string[], workspacePrefix = "special:kleintest-"): Promise<string[]> {
    const bare = new Set(addresses.map((address) => address.replace(/^0x/, "")));
    const problems: string[] = [];
    for (const { name, data } of this.events) {
      const first = data.split(",")[0] ?? "";
      if (name === "activewindowv2" && bare.has(first)) problems.push(`test window became active: ${data}`);
      if (name === "openwindow") {
        const [address, workspace, cls] = data.split(",");
        if (bare.has(address ?? "") && !workspace?.startsWith(workspacePrefix)) {
          problems.push(`test window opened on ${workspace} (${cls})`);
        }
        if (/^kleinagent-|^kleintest-/.test(cls ?? "")) problems.push(`agent app window on the user's compositor: ${data}`);
      }
      if (name === "movewindowv2" && bare.has(first) && !data.split(",")[2]?.startsWith(workspacePrefix)) {
        problems.push(`test window moved to a visible workspace: ${data}`);
      }
      if (name === "activespecial" && first.startsWith(workspacePrefix)) problems.push(`test workspace was shown: ${data}`);
      if ((name === "workspace" || name === "workspacev2") && data.includes(workspacePrefix)) {
        problems.push(`switched to a test workspace: ${data}`);
      }
    }
    for (const client of await this.#host.clients()) {
      if (bare.has(client.address.replace(/^0x/, "")) && !client.workspace.name.startsWith(workspacePrefix)) {
        problems.push(`test window is on ${client.workspace.name}`);
      }
    }
    const atSpiAfter = await atSpiEntries();
    if (atSpiAfter.join() !== this.#atSpiBefore.join()) {
      problems.push(`the user's at-spi runtime dir changed: [${this.#atSpiBefore}] -> [${atSpiAfter}]`);
    }
    return problems;
  }

  stop(): void {
    this.#socket.destroy();
  }
}
