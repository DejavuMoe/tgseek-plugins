// @bun
// plugins/rss-watch/src/index.ts
import { definePlaybook, definePlugin, formatLocal, mdLink, mdText, PlaybookAbortError, sha256Hex, z } from "@tgseek/sdk";
var RSS_WATCH_ID = "rss-watch";
var MAX_REMEMBERED = 500;
var RssWatchParams = z.object({
  url: z.url({ protocol: /^https?$/ }),
  title: z.string().trim().min(1).max(80).optional(),
  maxItems: z.number().int().min(1).max(50).default(15)
});
var RssWatchState = z.object({
  version: z.literal(1),
  url: z.string(),
  seen: z.array(z.string()).max(MAX_REMEMBERED)
});
var ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
function decodeEntities(value) {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code) => {
    if (code[0] === "#") {
      const n = code[1] === "x" || code[1] === "X" ? Number.parseInt(code.slice(2), 16) : Number.parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 1114112 ? String.fromCodePoint(n) : match;
    }
    return ENTITIES[code.toLowerCase()] ?? match;
  });
}
function textOf(fragment) {
  if (!fragment)
    return "";
  const raw = fragment.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  return decodeEntities(raw.replace(/<[a-zA-Z/!][^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}
function tag(block, name) {
  const re = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i");
  return re.exec(block)?.[1];
}
function atomLink(block) {
  const links = [...block.matchAll(/<link\b([^>]*)\/?>/gi)].map((m) => m[1] ?? "");
  const pick = links.find((attrs) => /rel\s*=\s*["']alternate["']/i.test(attrs)) ?? links.find((attrs) => !/rel\s*=/i.test(attrs)) ?? links[0];
  const href = pick ? /href\s*=\s*["']([^"']+)["']/i.exec(pick)?.[1] : undefined;
  return href ? decodeEntities(href) : null;
}
function safeUrl(value) {
  if (!value)
    return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}
function dateOf(value) {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}
function parseFeed(xml) {
  const isAtom = /<feed\b/i.test(xml) && /<entry\b/i.test(xml);
  const blocks = [...xml.matchAll(isAtom ? /<entry\b[\s\S]*?<\/entry>/gi : /<item\b[\s\S]*?<\/item>/gi)].map((m) => m[0]);
  const head = xml.slice(0, xml.search(isAtom ? /<entry\b/i : /<item\b/i) >>> 0);
  const entries = [];
  for (const block of blocks) {
    const title = textOf(tag(block, "title")) || "(untitled)";
    const link = safeUrl(isAtom ? atomLink(block) : textOf(tag(block, "link")) || null);
    const guid = textOf(tag(block, isAtom ? "id" : "guid"));
    const published = textOf(tag(block, isAtom ? "updated" : "pubDate") ?? tag(block, "published") ?? tag(block, "dc:date"));
    const id = guid || link || `${title}#${published}`;
    entries.push({ id: id.slice(0, 300), title, link, publishedAt: published ? dateOf(published) : null });
  }
  return { title: textOf(tag(head, "title")), entries };
}
async function collect(ctx, prev) {
  const { params, signal } = ctx;
  let res;
  try {
    res = await ctx.http.getText(params.url, { signal, headers: { accept: "application/rss+xml, application/atom+xml, application/xml;q=0.9, */*;q=0.5" } });
  } catch (err) {
    throw new PlaybookAbortError(`Feed request failed: ${err instanceof Error ? err.message : String(err)}`, [{ area: "feed", reason: "request failed" }]);
  }
  if (!res.ok)
    throw new PlaybookAbortError(`Feed returned HTTP ${res.status}`, [{ area: "feed", status: res.status, reason: `HTTP ${res.status}` }]);
  const feed = parseFeed(res.text);
  if (!feed.entries.length && !/<(rss|feed|rdf:RDF)\b/i.test(res.text))
    throw new PlaybookAbortError("The response is not an RSS or Atom feed");
  const before = prev && prev.url === params.url ? new Set(prev.seen) : null;
  const fresh = before ? feed.entries.filter((e) => !before.has(key(e))) : [];
  return {
    collected: { firstRun: before === null, feedTitle: feed.title, entries: feed.entries, fresh },
    coverageGaps: []
  };
}
function key(entry) {
  return sha256Hex(entry.id).slice(0, 24);
}
function renderFeed(ctx, collected, prev) {
  const { params, now, timeZone } = ctx;
  const seen = [...collected.entries.map(key), ...prev && prev.url === params.url ? prev.seen : []];
  const nextState = { version: 1, url: params.url, seen: [...new Set(seen)].slice(0, MAX_REMEMBERED) };
  const name = mdText(params.title ?? (collected.feedTitle || new URL(params.url).host), 80);
  if (collected.firstRun) {
    const lines = [
      `# \uD83D\uDCF0 ${name}: feed watch started`,
      `${formatLocal(now, timeZone)} \xB7 ${collected.entries.length} entries recorded; only new entries are reported from now on.`
    ];
    return { outcome: "deliver", markdown: lines.join(`
`), summary: `Baseline (${collected.entries.length} entries)`, nextState };
  }
  if (!collected.fresh.length)
    return { outcome: "skipped", summary: "No new entry", nextState };
  const shown = collected.fresh.slice(0, params.maxItems);
  const lines = [`# \uD83D\uDCF0 ${name}: ${collected.fresh.length} new`, formatLocal(now, timeZone), ""];
  for (const entry of shown) {
    const when = entry.publishedAt ? ` \xB7 ${formatLocal(entry.publishedAt, timeZone)}` : "";
    lines.push(`- ${mdLink(mdText(entry.title, 160), entry.link)}${when}`);
  }
  if (collected.fresh.length > shown.length)
    lines.push(`- \u2026and ${collected.fresh.length - shown.length} more`);
  return { outcome: "deliver", markdown: lines.join(`
`), summary: `${collected.fresh.length} new entr${collected.fresh.length > 1 ? "ies" : "y"}`, nextState };
}
var rssWatch = definePlaybook({
  id: RSS_WATCH_ID,
  title: "RSS Watch",
  description: "Reports new entries of an RSS 2.0 or Atom feed. Params: url, title, maxItems.",
  schemaVersion: 1,
  paramsSchema: RssWatchParams,
  stateSchema: RssWatchState,
  setup: {
    defaultCron: "0 9 * * *",
    fields: {
      url: { label: "Feed URL", placeholder: "https://hnrss.org/frontpage" },
      title: { label: "Report title", hint: "Optional" }
    }
  },
  collect,
  render: (ctx, { collected, prevState }) => renderFeed(ctx, collected, prevState)
});
var src_default = definePlugin({
  id: "rss-watch",
  name: "RSS Watch",
  description: "Follow any RSS or Atom feed and report new entries.",
  names: { "zh-CN": "RSS \u8BA2\u9605" },
  descriptions: { "zh-CN": "\u8BA2\u9605 RSS \u6216 Atom \u6E90\u7684\u65B0\u6587\u7AE0\u3002\u6B64\u63D2\u4EF6\u5DF2\u5F03\u7528\uFF0C\u8BF7\u6539\u7528\u300C\u8BA2\u9605\u66F4\u65B0\u63D0\u9192\u300D\u3002" },
  version: "2.0.1",
  risk: "standard",
  category: "monitoring",
  permissions: {
    network: ["*"],
    automation: [`playbook:${RSS_WATCH_ID}`]
  },
  setup(api) {
    api.playbook(rssWatch);
  }
});
export {
  RSS_WATCH_ID,
  RssWatchParams,
  RssWatchState,
  src_default as default,
  parseFeed,
  renderFeed,
  rssWatch
};
