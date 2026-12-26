import { helperEnv } from "./isolation.js";
import { runFile } from "./proc.js";
import type { Runner } from "./proc.js";
import { assertAgentSocket } from "./socket.js";

export type CaptureFormat = "jpeg" | "png" | "ppm";

export interface CaptureOptions {
  /** jpeg for the model and the live view, ppm (fastest) for raw pixels. Default jpeg. */
  format?: CaptureFormat;
  /** JPEG quality, 1-100 (default 75). */
  quality?: number;
  /** A region in desktop pixels. */
  region?: { x: number; y: number; width: number; height: number };
  /** Output scale factor (grim -s), e.g. 0.5 for a thumbnail. */
  scale?: number;
  /** Draw the desktop's cursor into the image. */
  cursor?: boolean;
  timeoutMs?: number;
  /** Sockets known to be the user's (the host instance's), refused like Klein's own WAYLAND_DISPLAY. */
  userSockets?: readonly string[];
  grim?: string;
  run?: Runner;
}

export class CaptureError extends Error {
  override name = "CaptureError";
}

/** The grim arguments for one capture, writing the image to stdout. */
export function grimArgs(options: CaptureOptions = {}): string[] {
  const format = options.format ?? "jpeg";
  const args = ["-t", format];
  if (format === "jpeg") {
    const quality = options.quality ?? 75;
    if (!Number.isInteger(quality) || quality < 1 || quality > 100) throw new RangeError("quality must be 1-100");
    args.push("-q", String(quality));
  }
  if (format === "png") args.push("-l", "1");
  if (options.scale !== undefined) {
    if (!(options.scale > 0 && options.scale <= 4)) throw new RangeError("scale must be in (0, 4]");
    args.push("-s", String(options.scale));
  }
  if (options.region) {
    const { x, y, width, height } = options.region;
    if (![x, y, width, height].every(Number.isInteger) || x < 0 || y < 0 || width <= 0 || height <= 0) {
      throw new RangeError("region must be whole, non-negative pixels with a positive size");
    }
    args.push("-g", `${x},${y} ${width}x${height}`);
  }
  if (options.cursor) args.push("-c");
  args.push("-");
  return args;
}

/**
 * Screenshot of an agent desktop through grim on its own Wayland socket. The
 * desktop renders while hidden only because it was spawned with
 * render_unfocused; without that grim would wait forever, hence the timeout.
 */
export async function capture(socket: string, options: CaptureOptions = {}): Promise<Buffer> {
  assertAgentSocket(socket, options.userSockets);
  const run = options.run ?? runFile;
  const result = await run(options.grim ?? "grim", grimArgs(options), {
    env: helperEnv(socket),
    timeoutMs: options.timeoutMs ?? 5000,
  });
  if (result.code !== 0 || result.stdout.length === 0) {
    throw new CaptureError(
      result.code === null ? `grim timed out on ${socket}` : `grim failed on ${socket}: ${result.stderr.trim() || `exit ${result.code}`}`,
    );
  }
  return result.stdout;
}

/** Width and height of a PNG, JPEG or binary PPM, or undefined if it is none of those. */
export function imageSize(image: Buffer): { width: number; height: number } | undefined {
  if (image.length >= 24 && image.readUInt32BE(0) === 0x89504e47 && image.toString("latin1", 12, 16) === "IHDR") {
    return { width: image.readUInt32BE(16), height: image.readUInt32BE(20) };
  }
  if (image.length >= 4 && image[0] === 0xff && image[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < image.length) {
      if (image[offset] !== 0xff) return undefined;
      const marker = image[offset + 1]!;
      const length = image.readUInt16BE(offset + 2);
      // SOF0..SOF15 carry the frame size; C4 (DHT), C8 (JPG) and CC (DAC) do not.
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { width: image.readUInt16BE(offset + 7), height: image.readUInt16BE(offset + 5) };
      }
      offset += 2 + length;
    }
    return undefined;
  }
  const ppm = /^P6\s+(?:#[^\n]*\n\s*)*(\d+)\s+(?:#[^\n]*\n\s*)*(\d+)\s/.exec(image.toString("latin1", 0, 64));
  if (ppm) return { width: Number(ppm[1]), height: Number(ppm[2]) };
  return undefined;
}
