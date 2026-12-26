// Which websites an agent may use in the user's own browser. Sites are keyed
// by host name, without a leading "www.": "mail.zoho.eu", "github.com". The
// user's answer for a site holds for its subdomains too, so allowing
// "zoho.eu" covers "mail.zoho.eu"; a card asks about the host the agent is
// on, which they can save for good.
//
// Some sites are never the agent's, whatever the settings say, as password
// manager and authenticator apps are never its on the desktop: password
// vaults, and the browser's own pages and extension store (which the browser
// does not let an extension into anyway). Pages that are not http(s) are
// refused outright: file:// would read the user's files, and data: or
// javascript: URLs are a way around the site rules.
//
// No Node imports: Klein's renderer bundles this for Settings.

/** Hosts (and their subdomains) no agent may open or act on. */
export const BLOCKED_SITES: readonly string[] = [
  // Password managers' web vaults.
  "pass.proton.me",
  "vault.bitwarden.com",
  "vault.bitwarden.eu",
  "1password.com",
  "1password.eu",
  "1password.ca",
  "lastpass.com",
  "dashlane.com",
  "keepersecurity.com",
  "keepersecurity.eu",
  "nordpass.com",
  "roboform.com",
  "app.enpass.io",
  // The browser's extension stores.
  "chromewebstore.google.com",
  "microsoftedge.microsoft.com",
  "addons.mozilla.org",
];

/** The paths of a host that are blocked while the rest of it is not. */
const BLOCKED_PATHS: ReadonlyArray<{ host: string; path: string }> = [{ host: "chrome.google.com", path: "/webstore" }];

export type SiteAccess = "allow" | "never";

export const SITE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$|^\[[0-9a-f:.]+\]$/;

/** The site of an http(s) URL ("mail.zoho.eu"), or undefined for any other URL. */
export function siteOf(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  return host.startsWith("www.") ? host.slice(4) : host;
}

/** A site the user typed in Settings, made the way Klein keys sites, or undefined if it is not one. */
export function normalizeSite(input: string): string | undefined {
  const trimmed = input.trim().toLowerCase();
  if (!trimmed) return undefined;
  const site = siteOf(/^[a-z][a-z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`);
  return site && SITE.test(site) ? site : undefined;
}

/** `site` is `parent` or one of its subdomains. */
export function withinSite(site: string, parent: string): boolean {
  return site === parent || site.endsWith(`.${parent}`);
}

/** Why a URL is never the agent's, or undefined when it may be (subject to the user's answer). */
export function blockedUrl(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "that is not a URL";
  }
  if (parsed.protocol === "about:" && parsed.href === "about:blank") return undefined;
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return `${parsed.protocol.replace(/:$/, "")}: pages are not for agents (only http and https pages are)`;
  }
  const site = siteOf(url)!;
  if (BLOCKED_SITES.some((blocked) => withinSite(site, blocked))) return `${site} is a password vault or extension store, which agents never use`;
  if (BLOCKED_PATHS.some((entry) => site === entry.host && parsed.pathname.startsWith(entry.path))) return `${site}${parsed.pathname} is the extension store, which agents never use`;
  return undefined;
}

/**
 * The user's saved answer for `site`: the entry for the most specific of the
 * site and its parent domains, so "never" on "mail.example.com" beats
 * "allow" on "example.com".
 */
export function savedSiteAccess(site: string, sites: Readonly<Record<string, SiteAccess>>): { access: SiteAccess; site: string } | undefined {
  let best: { access: SiteAccess; site: string } | undefined;
  for (const [entry, access] of Object.entries(sites)) {
    if (!withinSite(site, entry)) continue;
    if (!best || entry.length > best.site.length) best = { access, site: entry };
  }
  return best;
}

/** The chat's grant key for a site. */
export function siteGrant(site: string): string {
  return `site:${site}`;
}

/** Whether a chat's grants cover `site`: one for it or a parent domain. */
export function grantedSite(site: string, grants: ReadonlySet<string>): boolean {
  for (const grant of grants) {
    if (grant.startsWith("site:") && withinSite(site, grant.slice(5))) return true;
  }
  return false;
}

const MAX_SITES = 1000;

/** Saved site answers from the renderer or disk, made safe. */
export function normalizeSites(input: unknown): Record<string, SiteAccess> {
  const sites: Record<string, SiteAccess> = {};
  if (input === null || typeof input !== "object" || Array.isArray(input)) return sites;
  for (const [key, value] of Object.entries(input as Record<string, unknown>).slice(0, MAX_SITES)) {
    const site = normalizeSite(key);
    if (site && (value === "allow" || value === "never")) sites[site] = value;
  }
  return sites;
}
