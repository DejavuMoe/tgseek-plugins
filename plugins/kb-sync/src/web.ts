/**
 * `web` importer: web pages from a list of addresses and/or a sitemap.
 *
 * Only the hosts of the addresses the operator entered are read: a sitemap
 * entry or a redirect that leads elsewhere is skipped (the plugin's network
 * permission is `*` because the operator chooses the site). A sitemap index is
 * followed one level deep. Pages are fetched with the read-only client and
 * handed to the core as HTML, which converts them to Markdown.
 *
 * A page is HTML when its `content-type` says so (the text is sniffed only
 * when the header is missing). Validators of a delivered page (`ETag`,
 * `Last-Modified`) are kept in the plugin's storage, and the next run asks
 * with `If-None-Match` / `If-Modified-Since`: an unchanged page answers 304
 * and is listed as unchanged without a download. Validators are sent only
 * while `ctx.previous` holds exactly the delivery they belong to.
 *
 * What counts as a failure (the run is then incomplete and the core removes
 * nothing): a sitemap or a page that cannot be read, an HTTP error other than
 * 404/410, or more pages than the cap. A page answered with 404/410 is gone; a
 * response that is not HTML is skipped on purpose; a page larger than the cap
 * is skipped too, and a copy the knowledge base already has is kept.
 */
import { sha256Hex, z, type PluginKbDocument, type PluginKbFetchContext, type PluginKbFetchResult, type PluginKbImporter } from "@tgseek/sdk";
import { contentHash, decodeEntities, docPath, errorMessage, forgetOthers, isTooLarge, isUnchanged, mapPool, pathKey, remember } from "./common.ts";

/** Largest page read; a bigger one is skipped without failing the run. */
export const WEB_MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_SITEMAP_BYTES = 8 * 1024 * 1024;
/** Child sitemaps read from one sitemap index. */
export const WEB_MAX_CHILD_SITEMAPS = 50;
const PARALLEL = 4;

const HttpUrl = z.url({ protocol: /^https?$/ });

export const WebSource = z
  .object({
    pages: z.array(HttpUrl).max(100).default([]).describe("Page addresses to import, one per entry"),
    sitemap: HttpUrl.optional().describe("Address of a sitemap.xml; a sitemap index is followed one level deep"),
    pathPrefix: z
      .string()
      .trim()
      .regex(/^\/[^\s]*$/, "Start with /")
      .max(200)
      .optional()
      .describe("Only take sitemap entries whose path starts with this, such as /docs/"),
    maxPages: z.number().int().min(1).max(500).default(100).describe("Most pages taken per run (at most 500)"),
  })
  .refine((source) => source.pages.length > 0 || source.sitemap !== undefined, "Enter at least one page address or a sitemap");
export type WebSource = z.output<typeof WebSource>;

/** The address without its fragment; null for anything but http(s). */
function normalize(address: string): URL | null {
  try {
    const url = new URL(address.trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    url.hash = "";
    return url;
  } catch {
    return null;
  }
}

/** `https://docs.example.com/guide/install.html?v=2` → `docs.example.com/guide/install-q<hash>`; stable for one address. */
export function webDocPath(url: URL): string | null {
  const parts = url.pathname.split("/").filter(Boolean);
  if (!parts.length || url.pathname.endsWith("/")) parts.push("index");
  let last = parts.pop()!.replace(/\.(?:x?html?|php|aspx?|jsp)$/i, "") || "index";
  if (url.search && url.search !== "?") last += `-q${sha256Hex(url.search).slice(0, 8)}`;
  return docPath([url.host.replace(":", "-"), ...parts, last]);
}

/** `<loc>` values of a sitemap (`<url>`) or a sitemap index (`<sitemap>`). */
export function parseSitemap(xml: string): { index: boolean; locations: string[] } {
  const index = /<sitemapindex\b/i.test(xml);
  const locations: string[] = [];
  for (const match of xml.matchAll(/<loc\b[^>]*>([\s\S]*?)<\/loc>/gi)) {
    const value = decodeEntities(match[1]!.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").trim());
    if (value) locations.push(value);
  }
  return { index, locations };
}

/** A response that is an HTML document (the read-only client does not expose the content type). */
export function looksLikeHtml(text: string): boolean {
  const head = text.slice(0, 4096).replace(/^\uFEFF/, "").trimStart().toLowerCase();
  if (head.startsWith("<!doctype html")) return true;
  return /<html[\s>]/.test(head) || /<head[\s>]/.test(head) || /<body[\s>]/.test(head);
}

/** HTML by its `content-type`; by its first bytes only when the server sent no type. */
export function isHtmlResponse(headers: Headers, text: string): boolean {
  const type = headers.get("content-type");
  return type ? /^\s*(?:text\/html|application\/xhtml\+xml)\b/i.test(type) : looksLikeHtml(text);
}

/** Validators of the last delivery of one page, and the hash of the content they describe. */
interface Validators {
  etag?: string;
  lastModified?: string;
  hash: string;
}

function titleOf(html: string): string | undefined {
  const match = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html.slice(0, 64 * 1024));
  const title = match ? decodeEntities(match[1]!.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim() : "";
  return title ? title.slice(0, 200) : undefined;
}

export function webImporter(): PluginKbImporter<WebSource> {
  return {
    id: "web",
    name: "Web pages",
    description: "Pages from a list of addresses and/or a sitemap, limited to the hosts of the addresses you enter.",
    sourceSchema: WebSource,
    fetch: fetchWeb,
  };
}

async function fetchWeb(source: WebSource, ctx: PluginKbFetchContext): Promise<PluginKbFetchResult> {
  const { http, signal, log } = ctx;
  let complete = true;
  const fail = (what: string, address: string, reason: string) => {
    complete = false;
    log.warn(`web: ${what} not read`, { host: URL.parse(address)?.host ?? "", reason });
  };

  const entered = [...source.pages, ...(source.sitemap ? [source.sitemap] : [])];
  const hosts = new Set(entered.map((address) => normalize(address)?.hostname).filter((host): host is string => Boolean(host)));
  const candidates: URL[] = [];
  const queued = new Set<string>();
  const add = (address: string, fromSitemap: boolean): void => {
    const url = normalize(address);
    if (!url || !hosts.has(url.hostname)) return;
    if (fromSitemap && source.pathPrefix && !url.pathname.startsWith(source.pathPrefix)) return;
    if (queued.has(url.href)) return;
    queued.add(url.href);
    candidates.push(url);
  };
  for (const page of source.pages) add(page, false);

  const readSitemap = async (address: string): Promise<{ index: boolean; locations: string[] } | null> => {
    try {
      const res = await http.getText(address, { signal, maxBytes: MAX_SITEMAP_BYTES, headers: { accept: "application/xml, text/xml;q=0.9, */*;q=0.5" } });
      if (!res.ok) {
        fail("sitemap", address, `HTTP ${res.status}`);
        return null;
      }
      if (!hosts.has(URL.parse(res.url)?.hostname ?? "")) {
        fail("sitemap", address, "redirected to another host");
        return null;
      }
      return parseSitemap(res.text);
    } catch (err) {
      fail("sitemap", address, errorMessage(err));
      return null;
    }
  };

  if (source.sitemap) {
    const root = await readSitemap(source.sitemap);
    if (root?.index) {
      // One level deep: entries of a child that is itself an index are not followed.
      const children = root.locations.filter((loc) => hosts.has(normalize(loc)?.hostname ?? ""));
      if (children.length > WEB_MAX_CHILD_SITEMAPS) fail("sitemap index", source.sitemap, `more than ${WEB_MAX_CHILD_SITEMAPS} sitemaps`);
      for (const child of children.slice(0, WEB_MAX_CHILD_SITEMAPS)) {
        if (signal.aborted) break;
        const map = await readSitemap(child);
        if (map && !map.index) for (const loc of map.locations) add(loc, true);
      }
    } else if (root) {
      for (const loc of root.locations) add(loc, true);
    }
  }

  if (candidates.length > source.maxPages) {
    complete = false;
    log.info("web: more pages than the cap; the rest waits", { pages: candidates.length, cap: source.maxPages });
    candidates.length = source.maxPages;
  }

  const keyPrefix = `web:${sha256Hex(JSON.stringify([[...source.pages].sort(), source.sitemap ?? "", source.pathPrefix ?? ""])).slice(0, 16)}:`;
  const keyOf = (url: URL) => `${keyPrefix}${sha256Hex(url.href).slice(0, 24)}`;
  const kept = new Set<string>();
  const PAGE_ACCEPT = "text/html, application/xhtml+xml;q=0.9, */*;q=0.5";

  type Outcome = PluginKbDocument | { unchanged: string } | "gone" | "skip" | "fail";
  const outcomes = await mapPool(candidates, PARALLEL, signal, async (url): Promise<Outcome> => {
    const path = webDocPath(url);
    if (!path) return "skip";
    const key = keyOf(url);
    kept.add(key);
    const stored = ctx.storage.get<Validators>(key);
    // Only the delivery the core committed may be confirmed with a 304.
    const conditional: Record<string, string> = {};
    if (stored && ctx.previous.get(path) === stored.hash) {
      if (stored.etag) conditional["if-none-match"] = stored.etag;
      if (stored.lastModified) conditional["if-modified-since"] = stored.lastModified;
    }
    try {
      const get = (extra: Record<string, string>) => http.getText(url.href, { signal, maxBytes: WEB_MAX_PAGE_BYTES, headers: { accept: PAGE_ACCEPT, ...extra } });
      let res = await get(conditional);
      if (res.status === 304) {
        if (Object.keys(conditional).length && ctx.previous.has(path)) return { unchanged: path };
        // A 304 nobody asked for, or for a delivery the core does not hold: read the page in full.
        res = await get({});
      }
      if (res.status === 404 || res.status === 410) return "gone";
      if (!res.ok) {
        fail("page", url.href, `HTTP ${res.status}`);
        return "fail";
      }
      if (!hosts.has(URL.parse(res.url)?.hostname ?? "")) {
        log.info("web: page redirects to another host; skipped", { host: url.host });
        return "skip";
      }
      if (!isHtmlResponse(res.headers, res.text)) {
        log.info("web: not an HTML page; skipped", { host: url.host, type: res.headers.get("content-type") ?? "" });
        return "skip";
      }
      const etag = res.headers.get("etag") ?? undefined;
      const lastModified = res.headers.get("last-modified") ?? undefined;
      if (etag || lastModified) {
        remember(ctx.storage, key, { ...(etag ? { etag } : {}), ...(lastModified ? { lastModified } : {}), hash: contentHash(res.text) } satisfies Validators);
      } else if (stored) {
        ctx.storage.delete(key);
      }
      const title = titleOf(res.text);
      return { path, content: res.text, format: "html", sourceUrl: url.href, ...(title ? { title } : {}) };
    } catch (err) {
      if (signal.aborted) return "fail";
      if (isTooLarge(err)) {
        // Lasting, not a failure: the copy the knowledge base has stays until the page shrinks or disappears.
        log.info("web: page larger than the cap skipped", { host: url.host, path: url.pathname, maxBytes: WEB_MAX_PAGE_BYTES });
        return ctx.previous.has(path) ? { unchanged: path } : "skip";
      }
      fail("page", url.href, errorMessage(err));
      return "fail";
    }
  });

  const documents: PluginKbDocument[] = [];
  const unchanged: string[] = [];
  const paths = new Set<string>();
  for (const outcome of outcomes) {
    if (!outcome || typeof outcome === "string") continue;
    const path = "unchanged" in outcome ? outcome.unchanged : outcome.path;
    // Two addresses that end up at one path: the first one wins.
    if (paths.has(pathKey(path))) continue;
    paths.add(pathKey(path));
    if ("unchanged" in outcome || isUnchanged(ctx.previous, outcome)) unchanged.push(path);
    else documents.push(outcome);
  }
  if (outcomes.length < candidates.length || outcomes.includes(undefined)) complete = false;
  complete &&= !signal.aborted;
  if (complete) forgetOthers(ctx.storage, keyPrefix, kept);
  log.info("web: source read", { pages: candidates.length, changed: documents.length, unchanged: unchanged.length, complete });
  return { documents, unchanged, complete };
}
