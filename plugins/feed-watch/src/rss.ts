/**
 * Feed Watch, RSS / Atom: reports new entries of an RSS 2.0 or Atom feed
 * (Hacker News via hnrss.org, GitHub `releases.atom`, blogs, …).
 *
 * The feed is fetched with the
 * plugin's read-only HTTP client and parsed without a DOM library. The first
 * run records a baseline; later runs report entries that were not seen
 * before. The baseline is committed by the core only after the report was
 * delivered.
 */
import { xmlRoot } from "../../../lib/xml.ts";
import { definePlaybook, formatLocal, mdLink, mdText, PlaybookAbortError, sha256Hex, z, type PlaybookContext } from "@tgseek/sdk";

export const FEED_PLAYBOOK_ID = "feed-watch-rss";
const MAX_REMEMBERED = 500;

export const FeedParams = z.object({
  url: z.url({ protocol: /^https?$/ }).describe("Address of the RSS 2.0 or Atom feed"),
  title: z.string().trim().min(1).max(80).optional().describe("Report title; the feed's own title when empty"),
  maxItems: z.number().int().min(1).max(50).default(15).describe("Most new entries listed in one report"),
});
export type FeedParams = z.output<typeof FeedParams>;

export const FeedState = z.object({
  version: z.literal(1),
  url: z.string(),
  seen: z.array(z.string()).max(MAX_REMEMBERED),
});
export type FeedState = z.output<typeof FeedState>;

export interface FeedEntry {
  id: string;
  title: string;
  link: string | null;
  publishedAt: number | null;
}

export interface Feed {
  title: string;
  entries: FeedEntry[];
}

export interface FeedCollected {
  firstRun: boolean;
  feedTitle: string;
  entries: FeedEntry[];
  fresh: FeedEntry[];
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code: string) => {
    if (code[0] === "#") {
      const n = code[1] === "x" || code[1] === "X" ? Number.parseInt(code.slice(2), 16) : Number.parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : match;
    }
    return ENTITIES[code.toLowerCase()] ?? match;
  });
}

/** Text content of an XML fragment: CDATA unwrapped, tags removed, entities decoded, whitespace folded. */
function textOf(fragment: string | undefined): string {
  if (!fragment) return "";
  // CDATA usually wraps HTML (`<![CDATA[First <b>post</b>]]>`): unwrap it and strip the markup like the rest.
  const raw = fragment.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  return decodeEntities(raw.replace(/<[\p{L}_:/!][^>]*>/gu, " ")).replace(/\s+/g, " ").trim();
}

function tag(block: string, name: string): string | undefined {
  const re = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i");
  return re.exec(block)?.[1];
}

function atomLink(block: string): string | null {
  const links = [...block.matchAll(/<link\b([^>]*)\/?>/gi)].map((m) => m[1] ?? "");
  const pick = links.find((attrs) => /rel\s*=\s*["']alternate["']/i.test(attrs)) ?? links.find((attrs) => !/rel\s*=/i.test(attrs)) ?? links[0];
  const href = pick ? /href\s*=\s*["']([^"']+)["']/i.exec(pick)?.[1] : undefined;
  return href ? decodeEntities(href) : null;
}

function safeUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

function dateOf(value: string): number | null {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function entryBlocks(xml: string, name: "entry" | "item"): string[] {
  const open = new RegExp(`<${name}\\b[^>]*>`, "gi");
  const close = new RegExp(`</${name}\\s*>`, "gi");
  const blocks: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = open.exec(xml))) {
    let cursor = match.index + match[0].length;
    let end: RegExpExecArray | null;
    while (true) {
      close.lastIndex = cursor;
      end = close.exec(xml);
      const cdata = xml.indexOf("<![CDATA[", cursor);
      if (cdata < 0 || (end && end.index < cdata)) break;
      const cdataEnd = xml.indexOf("]]>", cdata + 9);
      if (cdataEnd < 0) break;
      cursor = cdataEnd + 3;
    }
    if (!end) break;
    blocks.push(xml.slice(match.index, end.index + end[0].length));
    open.lastIndex = end.index + end[0].length;
  }
  return blocks;
}

/** Parses RSS 2.0 (`<item>`) and Atom (`<entry>`) documents. */
export function parseFeed(xml: string): Feed {
  let root: string;
  try {
    root = xmlRoot(xml);
  } catch {
    throw new PlaybookAbortError("Incomplete or invalid feed XML");
  }
  if (!["rss", "feed", "rdf:RDF"].includes(root)) throw new PlaybookAbortError("The response is not an RSS or Atom feed");
  const isAtom = root === "feed";
  const ids = new Set<string>();
  const blocks = entryBlocks(xml, isAtom ? "entry" : "item");
  const head = xml.slice(0, xml.search(isAtom ? /<entry\b/i : /<item\b/i) >>> 0);
  const entries: FeedEntry[] = [];
  for (const block of blocks) {
    const title = textOf(tag(block, "title")) || "(untitled)";
    const link = safeUrl(isAtom ? atomLink(block) : textOf(tag(block, "link")) || null);
    const guid = textOf(tag(block, isAtom ? "id" : "guid"));
    const published = textOf(tag(block, isAtom ? "updated" : "pubDate") ?? tag(block, "published") ?? tag(block, "dc:date"));
    const id = guid || link || `${title}#${published}#${sha256Hex(block.replace(/\s+/g, " ").trim()).slice(0, 16)}`;
    if (ids.has(id)) continue;
    ids.add(id);
    entries.push({ id, title, link, publishedAt: published ? dateOf(published) : null });
  }
  return { title: textOf(tag(head, "title")), entries };
}

export async function collect(ctx: PlaybookContext<FeedParams>, prev: FeedState | null) {
  const { params, signal } = ctx;
  let res;
  try {
    res = await ctx.http.getText(params.url, { signal, headers: { accept: "application/rss+xml, application/atom+xml, application/xml;q=0.9, */*;q=0.5" } });
  } catch (err) {
    throw new PlaybookAbortError(`Feed request failed: ${err instanceof Error ? err.message : String(err)}`, [{ area: "feed", reason: "request failed" }]);
  }
  if (!res.ok) throw new PlaybookAbortError(`Feed returned HTTP ${res.status}`, [{ area: "feed", status: res.status, reason: `HTTP ${res.status}` }]);
  const parsed = parseFeed(res.text);
  // Only as many entries as are remembered are watched: the rest of a long feed would look new on every run.
  const feed = { ...parsed, entries: parsed.entries.slice(0, MAX_REMEMBERED) };
  const before = prev && prev.url === params.url ? new Set(prev.seen) : null;
  const fresh = before ? feed.entries.filter(({ id }) =>
    !before.has(key(id)) && (id.length <= 300 || !before.has(key(id.slice(0, 300))))) : [];
  return {
    collected: { firstRun: before === null, feedTitle: feed.title, entries: feed.entries, fresh } satisfies FeedCollected,
    coverageGaps: [],
  };
}

/** Stored key of an entry: a short digest keeps the state small. */
function key(id: string): string {
  return sha256Hex(id).slice(0, 24);
}

export function renderFeed(
  ctx: Pick<PlaybookContext<FeedParams>, "params" | "now" | "timeZone">,
  collected: FeedCollected,
  prev: FeedState | null,
) {
  const { params, now, timeZone } = ctx;
  // Retire migrated prefixes so later GUIDs with the same prefix remain distinct.
  const previous = new Set(prev?.url === params.url ? prev.seen : []);
  const seen = new Set<string>();
  for (const { id } of collected.entries) {
    if (id.length > 300) previous.delete(key(id.slice(0, 300)));
    seen.add(key(id));
  }
  for (const id of previous) seen.add(id);
  const nextState: FeedState = { version: 1, url: params.url, seen: [...seen].slice(0, MAX_REMEMBERED) };
  const name = mdText(params.title ?? (collected.feedTitle || new URL(params.url).host), 80);
  if (collected.firstRun) {
    const lines = [
      `# 📰 ${name}: feed watch started`,
      `${formatLocal(now, timeZone)} · ${collected.entries.length} entries recorded; only new entries are reported from now on.`,
    ];
    return { outcome: "deliver" as const, markdown: lines.join("\n"), summary: `Baseline (${collected.entries.length} entries)`, nextState };
  }
  if (!collected.fresh.length) return { outcome: "skipped" as const, summary: "No new entry", nextState };
  const shown = collected.fresh.slice(0, params.maxItems);
  const lines = [`# 📰 ${name}: ${collected.fresh.length} new`, formatLocal(now, timeZone), ""];
  for (const entry of shown) {
    const when = entry.publishedAt ? ` · ${formatLocal(entry.publishedAt, timeZone)}` : "";
    lines.push(`- ${mdLink(mdText(entry.title, 160), entry.link)}${when}`);
  }
  if (collected.fresh.length > shown.length) lines.push(`- …and ${collected.fresh.length - shown.length} more`);
  return { outcome: "deliver" as const, markdown: lines.join("\n"), summary: `${collected.fresh.length} new entr${collected.fresh.length > 1 ? "ies" : "y"}`, nextState };
}

export const feedPlaybook = definePlaybook<FeedParams, FeedState, FeedCollected>({
  id: FEED_PLAYBOOK_ID,
  title: "Feed Watch: RSS / Atom",
  description: "Reports new entries of an RSS 2.0 or Atom feed. Params: url, title, maxItems.",
  schemaVersion: 1,
  paramsSchema: FeedParams,
  stateSchema: FeedState,
  setup: {
    defaultCron: "0 9 * * *",
    fields: {
      url: { label: "Feed URL", placeholder: "https://hnrss.org/frontpage" },
      title: { label: "Report title", hint: "Optional" },
    },
  },
  collect,
  render: (ctx, { collected, prevState }) => renderFeed(ctx, collected, prevState),
});
