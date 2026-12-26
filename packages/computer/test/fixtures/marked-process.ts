import { spawn, type ChildProcess } from "node:child_process";

// A Linux desktop process that lives until signalled. Renaming a copy of
// /usr/bin/sleep breaks on multicall coreutils builds that dispatch by name.
// Set the exact comm field used by the reaper, then report it back so the
// test never races initialization or treats a failed launch as cleanup.
export async function markedProcess(env: Record<string, string>, name = "sleep"): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["-e", `
    const fs = require("node:fs");
    fs.writeFileSync("/proc/self/comm", process.argv[1]);
    process.send(fs.readFileSync("/proc/self/comm", "utf8").trim());
    setTimeout(() => process.exit(0), 300_000);
  `, name], { env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    const earlyExit = () => reject(new Error("Desktop fixture exited before setting its process name."));
    child.once("exit", earlyExit);
    child.once("message", (comm) => {
      child.off("exit", earlyExit);
      if (comm === name) resolve(child);
      else {
        child.kill("SIGKILL");
        reject(new Error("Desktop fixture did not acquire its expected process name."));
      }
    });
  });
}
