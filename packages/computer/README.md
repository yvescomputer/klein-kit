# @klein-kit/computer

**Background computer use for coding agents.** On Linux/Hyprland, private
nested agent desktops; on macOS, the user's own apps through a signed helper.
Either way agents never touch the user's cursor, keyboard focus, workspace or
clipboard. Powers Klein Computer; see
[the computer use guide](https://github.com/yvescomputer/klein/blob/081170ddfdcf6841edabb0c5f396d09f275adc2d/docs/computer-use.md) for the design.

The npm package ships JavaScript and runtime assets. Build the platform helpers from the [matching native sources](https://github.com/yvescomputer/klein-kit/tree/v1.4.0-next.1/apps/klein/native) in a Klein Kit checkout with `node apps/klein/native/build-native.mjs dist/native`. The script prints the paths it built. Linux requires a C compiler, Wayland development files and wayland-scanner. macOS requires the Xcode command line tools.

```ts
import { AgentDesktop, Hypr, hostInstance } from "@klein-kit/computer";

const desktop = await AgentDesktop.start({
  host: new Hypr(hostInstance()!),        // always explicit: which compositor
  stateDir: `${userData}/computer`,
  homesDir: `${home}/.local/share/klein/computer/home`,
  inputHelper: `${process.resourcesPath}/native/klein-input`,
});
const app = await desktop.launch(["foot"]);
await desktop.waitForWindow(app);
await (await desktop.pointer()).click({ x: 640, y: 400 });
await desktop.type("héllo ✓");
const jpeg = await desktop.screenshot();
await desktop.stop();
```

- `hypr.ts`: hyprctl with a mandatory `-i <signature>`; there is no default instance. `DesktopHypr`, a desktop's handle, refuses requests that could open a window on the host.
- `lua-escape.ts`: the one escaper for Hyprland Lua and shell command lines.
- `desktop.ts`: spawn (hidden, unfocused, rendering), PID-based discovery, one desktop per id, health check, idle timeout, stop.
- `leak-watch.ts`: one watch per host compositor that moves any later window of a desktop to its hidden workspace.
- `isolation.ts`: private dbus-daemon, no system bus, private runtime dir and TMPDIR, HOME and XDG homes, `xdg-open`/`$BROWSER`/`pkexec` shims, environment sanitizer.
- `capture.ts`, `input.ts`: grim, the `klein-input` pointer helper, wtype.
- `clipboard.ts`: the clipboard tool's `wl-copy`/`wl-paste`, on the agent desktop's socket only (never the user's), each bounded by a timeout.
- `watchdog.ts`: kills a desktop that stops answering before the host shows its "not responding" dialog.
- `reaper.ts`: ends desktops whose Klein is gone (by the `KLEIN_COMPUTER_DESKTOP` marker).
- `sweep.ts`: what a killed Klein left behind (desktop runtime dirs, Hyprland instance dirs, TMPDIRs, throwaway profiles, bridge sockets), judged by owner pid + start time and swept at startup.
- `deps.ts`: dependency and version checks with install hints.
- `service.ts`: `ComputerService`, the klein-computer tools on each chat's agent desktop, with policy, approvals (the host renders them), the kill switch and the audit log (`audit.ts`); and the user's side: Pause, Take over with their input forwarded, Hand back, Pop out / Send back, live frames.
- `live-view.ts`, `log.ts`: the frame pump behind a live view (rates for an open pane and a thumbnail, none while hidden) and the action log's sentences.
- `tools.ts`, `mcp.ts`, `mcp-server.ts`: the tool surface and a dependency-free MCP stdio server that forwards every call over the bridge (`bridge.ts`, `bridge-client.ts`, `bridge-protocol.ts`): a 0600 unix socket and per-chat tokens. `@klein-kit/computer/mcp-server` is what Klein bundles.
- `policy.ts`, `risk.ts`, `settings.ts`: per-app access, hard blocks, warn-gated classes and the risky-action rules; `@klein-kit/computer/settings` is pure data for UIs.
- `apps.ts`: installed apps from desktop entries, Exec parsed per the spec.
- `macos/`: the macOS backend. `MacComputer` sits behind `ComputerService` and drives the user's apps in the background through Klein Computer.app (the Swift helper in `apps/klein/native/klein-computer-mac`); `client.ts` is `MacHelper`, its ordered request queue with cancel, timeouts, restarts and suspensions kept across them; `policy.ts` reads the policy JSON the helper shares (`assets/macos-policy.json`).
- `mcp-http.ts`, `peer.ts`: the MCP Streamable HTTP transport on 127.0.0.1 that macOS agents use (Klein.app can't run as Node there), with per-chat tokens served only to the agent each was issued to and what it runs (`peer.ts` asks lsof and ps).
- `launch-args.ts`: what `launch_app` passes on: URLs, absolute paths and a few browser switches, never one that runs a program or opens the user's profile.

`pnpm test` needs no compositor. `pnpm test:gui` (Linux + Hyprland) runs
everything inside a disposable nested test host on a hidden workspace.

MIT © Yves Computer Company
