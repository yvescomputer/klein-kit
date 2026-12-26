import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, sep } from "node:path";
import type { UserInputPart } from "@klein-kit/core";

/** Hosts URL attachments may come from when the server names none: S3 presigned links. */
export const DEFAULT_ATTACH_HOSTS: readonly string[] = ["*.amazonaws.com"];

/** Most attachments one message may carry. */
export const MAX_ATTACHMENTS = 20;

/** How long one URL attachment may take to download. */
const DOWNLOAD_TIMEOUT_MS = 90_000;
const MAX_REDIRECTS = 3;

export interface AttachmentContext {
  /** Largest single attachment, bytes. */
  maxBytes: number;
  /** Largest total of downloaded and inline bytes in one message. */
  maxTotalBytes: number;
  /** Host patterns URL attachments may come from: "example.com", "*.example.com" (subdomains), or "*". */
  allowHosts: readonly string[];
  /** Stores bytes privately and returns the file's path. */
  save(name: string, bytes: Buffer): Promise<string>;
  fetch?: typeof fetch;
}

export interface ResolvedAttachment {
  part: UserInputPart;
  name: string;
  path: string;
  kind: "image" | "file";
  bytes: number;
  mime?: string;
  source: "path" | "url" | "data";
}

const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".heic": "image/heic",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".html": "text/html",
  ".zip": "application/zip",
  ".log": "text/plain",
};

const EXT_BY_MIME: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "application/pdf": ".pdf",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "application/json": ".json",
  "text/csv": ".csv",
  "application/zip": ".zip",
};

/** The image type the bytes really are, whatever the sender claimed. */
function sniffImage(bytes: Buffer): string | undefined {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString("latin1"))) return "image/gif";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP") {
    return "image/webp";
  }
  return undefined;
}

function cleanMime(value: string | null | undefined): string | undefined {
  const mime = value?.split(";")[0]?.trim().toLowerCase();
  return mime !== undefined && /^[\w.+-]+\/[\w.+-]+$/.test(mime) ? mime : undefined;
}

function mimeOfName(name: string): string | undefined {
  return MIME_BY_EXT[extname(name).toLowerCase()];
}

/** A safe file name that keeps its extension, adding one the type implies when it has none. */
export function safeName(name: string, mime?: string): string {
  let safe = basename(name).replace(/[^\w.\- ]/g, "_").replace(/^\.+/, "").slice(-80) || "attachment";
  if (extname(safe) === "" && mime !== undefined && EXT_BY_MIME[mime] !== undefined) safe += EXT_BY_MIME[mime];
  return safe;
}

function megabytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KiB`;
  return `${Math.round((bytes / 1024 / 1024) * 10) / 10} MiB`;
}

/** True when `host` matches one of the patterns. */
export function hostAllowed(host: string, patterns: readonly string[]): boolean {
  const name = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return patterns.some((raw) => {
    const pattern = raw.trim().toLowerCase();
    if (pattern === "*") return true;
    if (pattern.startsWith("*.")) return name.endsWith(pattern.slice(1)) && name.length > pattern.length - 1;
    return name === pattern;
  });
}

function isLoopback(host: string): boolean {
  const name = host.toLowerCase().replace(/^\[|\]$/g, "");
  return name === "localhost" || name === "::1" || /^127\./.test(name);
}

/** Origin and path only: a presigned URL's query is a credential and never goes into an error. */
function shown(url: URL): string {
  return `${url.origin}${url.pathname}`;
}

function checkUrl(url: URL, patterns: readonly string[]): void {
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) {
    throw new Error(`attachment URL ${shown(url)} must use https`);
  }
  if (url.username !== "" || url.password !== "") throw new Error(`attachment URL ${shown(url)} must not carry a user name or password`);
  if (!hostAllowed(url.hostname, patterns)) {
    throw new Error(
      patterns.length === 0
        ? "this Klein server takes no URL attachments; send the file as data_base64 instead"
        : `attachments can't come from ${url.hostname}; allowed hosts: ${patterns.join(", ")} (the server's --attach-allow-host). Send the file as data_base64 instead`,
    );
  }
}

async function readCapped(response: Response, cap: number, label: string): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > cap) throw new Error(`${label} is ${megabytes(declared)}; the limit is ${megabytes(cap)}`);
  if (response.body === null) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let size = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > cap) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`${label} is over the ${megabytes(cap)} limit`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

async function download(
  raw: string,
  context: AttachmentContext,
  cap: number,
): Promise<{ bytes: Buffer; mime?: string; name?: string }> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("attachment url must be an absolute https URL");
  }
  const fetcher = context.fetch ?? fetch;
  const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  for (let hop = 0; ; hop += 1) {
    checkUrl(url, context.allowHosts);
    let response: Response;
    try {
      response = await fetcher(url, { redirect: "manual", signal, headers: { accept: "*/*" } });
    } catch (error) {
      const timedOut = signal.aborted;
      throw new Error(
        timedOut
          ? `downloading ${shown(url)} took longer than ${DOWNLOAD_TIMEOUT_MS / 1000} s`
          : `couldn't download ${shown(url)}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location !== null) {
      await response.body?.cancel().catch(() => undefined);
      if (hop >= MAX_REDIRECTS) throw new Error(`${shown(url)} redirects too many times`);
      url = new URL(location, url);
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      const hint = response.status === 403 ? " (a presigned link may have expired)" : "";
      throw new Error(`downloading ${shown(url)} failed: HTTP ${response.status}${hint}`);
    }
    const bytes = await readCapped(response, cap, `the file at ${shown(url)}`);
    const disposition = response.headers.get("content-disposition") ?? "";
    const named = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1] ?? /filename="?([^";]+)"?/i.exec(disposition)?.[1];
    let fromPath: string | undefined;
    try {
      fromPath = decodeURIComponent(url.pathname.split("/").pop() ?? "") || undefined;
    } catch {
      fromPath = undefined;
    }
    const mime = cleanMime(response.headers.get("content-type"));
    let name: string | undefined;
    try {
      name = named !== undefined ? decodeURIComponent(named) : fromPath;
    } catch {
      name = named ?? fromPath;
    }
    return { bytes, ...(mime !== undefined ? { mime } : {}), ...(name !== undefined ? { name } : {}) };
  }
}

function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

function inside(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** Decode base64 (or a data: URL) under the cap. */
function decodeData(value: string, cap: number, label: string): { bytes: Buffer; mime?: string } {
  let data = value.trim();
  let mime: string | undefined;
  const dataUrl = /^data:([^;,]*)(;[^,]*)?,/i.exec(data);
  if (dataUrl !== null) {
    if (!/;base64/i.test(dataUrl[2] ?? "")) throw new Error(`${label}: only base64 data URLs are accepted`);
    mime = cleanMime(dataUrl[1]);
    data = data.slice(dataUrl[0].length);
  }
  data = data.replace(/\s+/g, "");
  if (Math.ceil(data.length / 4) * 3 - 2 > cap) throw new Error(`${label} is over the ${megabytes(cap)} limit`);
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(data)) throw new Error(`${label}: data_base64 is not valid base64`);
  const bytes = Buffer.from(data, data.includes("-") || data.includes("_") ? "base64url" : "base64");
  if (bytes.byteLength === 0) throw new Error(`${label} is empty`);
  if (bytes.byteLength > cap) throw new Error(`${label} is over the ${megabytes(cap)} limit`);
  return { bytes, ...(mime !== undefined ? { mime } : {}) };
}

function finish(
  path: string,
  name: string,
  bytes: number,
  mime: string | undefined,
  source: ResolvedAttachment["source"],
): ResolvedAttachment {
  const kind = mime !== undefined && IMAGE_MIMES.has(mime) ? "image" : "file";
  return {
    part: kind === "image" ? { type: "image", path } : { type: "file", path },
    name,
    path,
    kind,
    bytes,
    ...(mime !== undefined ? { mime } : {}),
    source,
  };
}

/**
 * Turn MCP attachment arguments into turn input parts. Each entry is one of
 * `{path}` (a file on this machine inside `roots`), `{url}` (downloaded from
 * an allowed host) or `{name, data_base64}`; `name` and `mime` are optional
 * hints on the first two. Downloads and inline data are saved privately;
 * paths are passed as they are (after resolving symlinks).
 */
export async function resolveAttachments(
  raw: unknown,
  context: AttachmentContext,
  roots: readonly string[],
): Promise<ResolvedAttachment[]> {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error("attachments must be a list of {path}, {url} or {name, data_base64} objects");
  if (raw.length > MAX_ATTACHMENTS) throw new Error(`at most ${MAX_ATTACHMENTS} attachments per message`);
  const realRoots = (
    await Promise.all(roots.map((root) => realpath(root).catch(() => undefined)))
  ).filter((real): real is string => real !== undefined);

  const parsed = raw.map((entry, index) => {
    const label = `attachment ${index + 1}`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error(`${label} must be an object: {path}, {url} or {name, data_base64}`);
    }
    const item = entry as Record<string, unknown>;
    const text = (key: string): string | undefined => {
      const value = item[key];
      if (value === undefined || value === null || value === "") return undefined;
      if (typeof value !== "string") throw new Error(`${label}: ${key} must be a string`);
      return value;
    };
    const given = ["path", "url", "data_base64"].filter((key) => text(key) !== undefined);
    if (given.length !== 1) throw new Error(`${label} needs exactly one of path, url or data_base64`);
    const hintMime = cleanMime(text("mime"));
    const hintName = text("name");
    const path = text("path");
    const url = text("url");
    const data = text("data_base64");
    if (data !== undefined && hintName === undefined) {
      throw new Error(`${label}: name is required with data_base64 (e.g. "screenshot.png")`);
    }
    return { label, hintMime, hintName, path, url, data };
  });

  // Resolve attachments in parallel while enforcing per-file and total byte caps.
  const resolved = await Promise.all(
    parsed.map(async ({ label, hintMime, hintName, path, url, data }): Promise<ResolvedAttachment> => {
      if (path !== undefined) {
        const expanded = expandHome(path);
        if (!isAbsolute(expanded)) throw new Error(`${label}: path must be absolute (or start with ~/)`);
        const real = await realpath(expanded).catch(() => undefined);
        if (real === undefined) throw new Error(`${label}: no file at ${path}`);
        const info = await stat(real);
        if (!info.isFile()) throw new Error(`${label}: ${path} is not a file`);
        if (!realRoots.some((root) => inside(real, root))) {
          throw new Error(
            `${label}: ${path} is outside the folders attachments may come from (the session's folder, the server's projects and --attach-dir folders). Send it as data_base64 or a url instead`,
          );
        }
        if (info.size > context.maxBytes) {
          throw new Error(`${label}: ${path} is ${megabytes(info.size)}; the limit is ${megabytes(context.maxBytes)}`);
        }
        const name = hintName ?? basename(real);
        return finish(real, name, info.size, hintMime ?? mimeOfName(real), "path");
      }

      if (url !== undefined) {
        const cap = Math.min(context.maxBytes, context.maxTotalBytes);
        const downloaded = await download(url, context, cap);
        if (downloaded.bytes.byteLength === 0) throw new Error(`${label}: the file at the url is empty`);
        const name = hintName ?? downloaded.name ?? "attachment";
        const claimed = hintMime ?? (downloaded.mime === "application/octet-stream" ? undefined : downloaded.mime) ?? mimeOfName(name);
        const mime = sniffImage(downloaded.bytes) ?? (claimed !== undefined && IMAGE_MIMES.has(claimed) ? undefined : claimed);
        const stored = await context.save(safeName(name, mime), downloaded.bytes);
        return finish(stored, name, downloaded.bytes.byteLength, mime, "url");
      }

      const cap = Math.min(context.maxBytes, context.maxTotalBytes);
      const decoded = decodeData(data!, cap, label);
      const claimed = hintMime ?? decoded.mime ?? mimeOfName(hintName!);
      // A claimed image that isn't one goes in as a plain file.
      const mime = sniffImage(decoded.bytes) ?? (claimed !== undefined && IMAGE_MIMES.has(claimed) ? undefined : claimed);
      const stored = await context.save(safeName(hintName!, mime), decoded.bytes);
      return finish(stored, hintName!, decoded.bytes.byteLength, mime, "data");
    }),
  );

  let total = 0;
  for (const [index, item] of resolved.entries()) {
    if (item.source === "path") continue;
    total += item.bytes;
    if (total > context.maxTotalBytes) {
      throw new Error(`attachment ${index + 1}: the attachments together are over the ${megabytes(context.maxTotalBytes)} limit`);
    }
  }
  return resolved;
}

/** One attachment as tool results report it. */
export function describeAttachment(attachment: ResolvedAttachment): Record<string, unknown> {
  return {
    name: attachment.name,
    kind: attachment.kind,
    bytes: attachment.bytes,
    ...(attachment.mime !== undefined ? { mime: attachment.mime } : {}),
    path: attachment.path,
  };
}
