// Files a reply links to, for clients on another device: which file a link
// means, whether a reply really has that link, and the file itself.

import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { Readable } from "node:stream";

const MAX_FILE_BYTES = 512 * 1024 * 1024;
/** Pages are held in memory to be made safe, by server and client. */
const MAX_PAGE_BYTES = 32 * 1024 * 1024;

const TYPES: Record<string, string> = {
  ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".heic": "image/heic", ".svg": "image/svg+xml", ".mp4": "video/mp4", ".m4v": "video/mp4",
  ".mov": "video/quicktime", ".webm": "video/webm", ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".wav": "audio/wav",
};

/**
 * The file `href` names, as `~/`, absolute or relative to the session's
 * folder, without its line, page or section. Undefined for a web link, and
 * for a `//host/share` path, which would reach out to that host.
 */
export function linkedFile(href: string): string | undefined {
  let path = href.trim();
  if (/^file:/i.test(path)) path = path.replace(/^file:(?:\/\/(?:localhost)?(?=\/))?/i, "");
  // `file.ts:42` is a file and a line; `C:\x` a drive; anything else like it a scheme.
  else if (/^[a-z][a-z\d+.-]*:(?!\d)/i.test(path) && !/^[a-z]:[\\/]/i.test(path)) return undefined;
  path = path.replace(/[?#].*$/s, "");
  try {
    path = decodeURIComponent(path);
  } catch {
    // A stray % in a path: as written.
  }
  if (/^\/[a-z]:[\\/]/i.test(path)) path = path.slice(1);
  path = path.replace(/(?<=[^:]):\d+(?:[:-]\d+)*$/, "");
  return path === "" || path.includes("\0") || /^[\\/]{2}/.test(path) ? undefined : path;
}

/** A link's target: `](path)`, `](<path with spaces>)`, `[name]: path`. */
const LINK = /\]\(\s*(?:<([^<>\n]+)>|((?:[^\s()<>]|\([^\s()]*\))+))|^ {0,3}\[[^\]\n]+\]:\s*(?:<([^<>\n]+)>|(\S+))/gm;
/** Inline code that is only a document's path. */
const CODE = /`((?:~\/|\/|\.{1,2}\/|file:\/\/)?[^\s`'"<>|;&$]+\.(?:pdf(?:#page=\d+)?|html?))`/gi;
/** Codex's own ways to name one: a visualization, and a file it cites. */
const CODEX = /\ue200visualize\ue202(\{[^\n]*?\})\ue201|:codex-file-citation\{[^}\n]*?\bpath=(?:"((?:[^"\\]|\\.)*)"|([^\s"}]+))/g;

/** Whether `text` has a link to `file` (as {@link linkedFile} gives it). */
export function linksTo(text: string, file: string): boolean {
  const same = (href: string | undefined) => href !== undefined && linkedFile(href) === file;
  for (const match of text.matchAll(LINK)) if (same(match[1] ?? match[2] ?? match[3] ?? match[4])) return true;
  for (const match of text.matchAll(CODE)) if (same(match[1])) return true;
  for (const match of text.matchAll(CODEX)) {
    if (same(match[2]?.replace(/\\(.)/g, "$1") ?? match[3])) return true;
    try {
      if (match[1] !== undefined && same((JSON.parse(match[1]) as { path?: string }).path)) return true;
    } catch {
      continue;
    }
  }
  return false;
}

/** What a page may do when nobody says otherwise: draw itself, and nothing else. */
const PAGE_POLICY =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; form-action 'none'; base-uri 'none'";

/** A client keeps the page as a file, which has no headers: the policy goes first in it. */
function plainPage(html: string): string {
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${PAGE_POLICY}"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${html}`;
}

const refusal = (status: number, error: string) => Response.json({ error }, { status });

/** The file, or an answer that says why not. `page` makes an HTML file safe to open. */
export async function linkedFileResponse(file: string, cwd: string | undefined, page = plainPage): Promise<Response> {
  const expanded = file === "~" || file.startsWith("~/") ? join(homedir(), file.slice(1)) : file;
  if (!isAbsolute(expanded) && cwd === undefined) return refusal(404, "not found");
  const path = isAbsolute(expanded) ? resolve(expanded) : resolve(cwd!, expanded);
  const name = basename(path);
  // Follows links, and never opens a pipe or a device, which could wait forever.
  const info = await stat(path).catch(() => undefined);
  if (info === undefined) return refusal(404, `${name} isn't there any more`);
  if (!info.isFile()) return refusal(415, info.isDirectory() ? `${name} is a folder` : `${name} isn't a file`);
  const kind = extname(path).toLowerCase(), isPage = kind === ".html" || kind === ".htm";
  if (info.size > (isPage ? MAX_PAGE_BYTES : MAX_FILE_BYTES)) return refusal(413, `${name} is too big to open here`);
  const headers = { "x-content-type-options": "nosniff" };
  try {
    if (isPage) {
      return new Response(page(await readFile(path, "utf8")), { headers: { ...headers, "content-type": "text/html; charset=utf-8" } });
    }
    // No more than was promised, should it grow meanwhile.
    const body = info.size === 0 ? "" : (Readable.toWeb(createReadStream(path, { end: info.size - 1 })) as ReadableStream<Uint8Array>);
    return new Response(body, {
      headers: { ...headers, "content-type": TYPES[kind] ?? "application/octet-stream", "content-length": String(info.size) },
    });
  } catch {
    return refusal(403, `${name} couldn't be opened`);
  }
}
