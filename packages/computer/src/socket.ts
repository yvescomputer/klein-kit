import { basename, dirname, resolve } from "node:path";

const SOCKET = /^(wayland-[0-9]+|\/[^\0]+)$/;

/**
 * Guard for everything that injects input or reads pixels (klein-input,
 * wtype, grim, wl-copy): it must target an agent desktop's socket, never the
 * user's own display. Klein's own WAYLAND_DISPLAY is the user's seat, so it
 * is always refused, as are any other sockets the caller knows are the
 * user's (the host instance's wl_socket).
 */
export function assertAgentSocket(socket: string, userSockets: readonly (string | undefined)[] = []): void {
  if (!SOCKET.test(socket)) throw new TypeError(`not a Wayland socket name: ${JSON.stringify(socket)}`);
  const forbidden = new Set([process.env.WAYLAND_DISPLAY, ...userSockets].filter((s): s is string => !!s).map(normalize));
  if (forbidden.has(normalize(socket))) {
    throw new Error(`refusing to act on ${socket}: that is the user's display, not an agent desktop`);
  }
}

function normalize(socket: string): string {
  // "wayland-1" and "$XDG_RUNTIME_DIR/wayland-1" name the same socket (but
  // $XDG_RUNTIME_DIR/klein-computer/<id>/rt/wayland-1 does not).
  const runtimeDir = process.env.XDG_RUNTIME_DIR;
  return socket.startsWith("/") && runtimeDir && dirname(resolve(socket)) === resolve(runtimeDir) ? basename(socket) : socket;
}
