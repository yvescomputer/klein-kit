import type { PairedComputerOps } from "@klein-kit/protocol";
import { OpError } from "./op-error.js";

/** A fresh set of handlers per socket. Abort revokes all grants on that socket. */
export type PairedComputerHost = (address: string, signal: AbortSignal, readOnly: () => boolean) => {
  [K in keyof PairedComputerOps]: (params: PairedComputerOps[K]["params"]) =>
    Promise<PairedComputerOps[K]["result"]> | PairedComputerOps[K]["result"];
};

export function pairedComputer(host: PairedComputerHost | undefined, address: string, readOnly: () => boolean) {
  const abort = new AbortController();
  const computer = host?.(address, abort.signal, readOnly);
  function check(channel: string) {
    if (!computer || abort.signal.aborted) throw new OpError("NOT_FOUND", "This connection has no Computer access.");
    if (typeof channel !== "string" || !/^[A-Za-z0-9-]{16,64}$/.test(channel)) {
      throw new OpError("BAD_REQUEST", "Invalid Computer channel.");
    }
    return computer;
  }
  return {
    close: () => abort.abort(),
    describe: () => computer && !abort.signal.aborted ? computer["computer.describe"]({}) : { enabled: false },
    open(params: PairedComputerOps["computer.open"]["params"]) {
      const peer = check(params?.channel);
      if (typeof params.readOnly !== "boolean") throw new OpError("BAD_REQUEST", "Choose an access level.");
      return peer["computer.open"]({ channel: params.channel, readOnly: readOnly() || params.readOnly });
    },
    call(params: PairedComputerOps["computer.call"]["params"]) {
      const peer = check(params?.channel);
      if (typeof params.tool !== "string" || !/^[a-z_]{1,64}$/.test(params.tool) ||
          params.args === null || typeof params.args !== "object" || Array.isArray(params.args) ||
          Buffer.byteLength(JSON.stringify(params.args)) > 1024 * 1024) {
        throw new OpError("BAD_REQUEST", "Invalid Computer tool or arguments.");
      }
      return peer["computer.call"](params);
    },
    view(params: PairedComputerOps["computer.view"]["params"]) {
      const peer = check(params?.channel);
      if (typeof params.viewer !== "string" || !/^[A-Za-z0-9-]{16,64}$/.test(params.viewer) ||
          !["begin", "frame", "end"].includes(params.action)) {
        throw new OpError("BAD_REQUEST", "Invalid Computer viewer.");
      }
      return peer["computer.view"](params);
    },
    activity(params: PairedComputerOps["computer.activity"]["params"]) {
      return check(params?.channel)["computer.activity"](params);
    },
    release(params: PairedComputerOps["computer.release"]["params"]) {
      return check(params?.channel)["computer.release"](params);
    },
  };
}
