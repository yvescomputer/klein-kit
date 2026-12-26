import { DEFAULT_PORT, WS_PATH } from "@klein-kit/protocol";

/**
 * A server address as a person types it, made canonical: a bare host or
 * host:port gets wss:// (klein serve speaks TLS unless started with
 * --no-tls), http(s) becomes ws(s), the path defaults to /ws, and
 * a missing port is the server's default (12199), not the 80 or 443 nothing
 * listens on. An explicit port is always kept, the scheme's default too, so
 * the result normalizes to itself. Throws a readable error for anything that
 * can't be a server address.
 */
export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("Enter the server's address.");
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
  // "wss//host" or "ws:/host" would otherwise read as a host named "wss".
  if (!hasScheme && /^(wss?|https?)(:|\/)/i.test(trimmed)) throw new Error(badAddress(trimmed));
  const schemed = hasScheme ? trimmed : `wss://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(schemed);
  } catch {
    throw new Error(badAddress(trimmed));
  }
  if (parsed.protocol === "http:") parsed.protocol = "ws:";
  if (parsed.protocol === "https:") parsed.protocol = "wss:";
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new Error("A server address starts with ws:// or wss://.");
  }
  if (!parsed.hostname) throw new Error(badAddress(trimmed));
  // The parser drops a port equal to the scheme's default, so look at what was typed.
  const authority = schemed.slice(schemed.indexOf("://") + 3).split(/[/?#]/)[0] ?? "";
  const typedPort = /:\d+$/.test(authority);
  const port = parsed.port !== "" ? parsed.port : typedPort ? (parsed.protocol === "wss:" ? "443" : "80") : String(DEFAULT_PORT);
  const path = parsed.pathname === "" || parsed.pathname === "/" ? WS_PATH : parsed.pathname;
  return `${parsed.protocol}//${parsed.hostname}:${port}${path}${parsed.search}`;
}

function badAddress(text: string): string {
  return `"${text}" isn't a server address. It looks like wss://100.64.0.1:12199.`;
}
