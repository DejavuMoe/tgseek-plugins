// @bun
// plugins/rss-watch/src/index.ts
import { definePlaybook as definePlaybook2, definePlugin, z as z2 } from "@tgseek/sdk";

// lib/xml.ts
function xmlRoot(xml, visitSitemap) {
  const token = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE\s[^\[>]*(?:\[[\s\S]*?\]\s*)?>|<!\[CDATA\[[\s\S]*?\]\]>|<(\/?)([\p{L}\p{M}\p{N}_:.-]+)((?:\s+[\p{L}\p{M}\p{N}_:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>|[^<]+/uy;
  const stack = [];
  let root = "";
  let doctype = false;
  const invalid = () => {
    throw new Error("Invalid or incomplete XML");
  };
  while (token.lastIndex < xml.length) {
    const match = token.exec(xml);
    if (!match)
      throw new Error("Malformed XML token");
    const raw = match[0];
    const name = match[2];
    if (!name) {
      if (raw.startsWith("<!--") || raw.startsWith("<?"))
        continue;
      if (raw.startsWith("<!DOCTYPE")) {
        if (root || doctype)
          invalid();
        doctype = true;
        continue;
      }
      if (raw.trim() && (!stack.length || visitSitemap && stack.length <= 2))
        invalid();
      continue;
    }
    if (match[1]) {
      const open = stack.pop();
      if (!open || open.name !== name || match[3] || match[4])
        throw new Error("Unmatched XML closing tag");
      visitSitemap?.(name, stack.length, xml.slice(open.start, match.index));
    } else {
      if (!stack.length) {
        if (root)
          invalid();
        root = name;
      }
      if (match[4])
        visitSitemap?.(name, stack.length, "");
      else
        stack.push({ name, start: token.lastIndex });
    }
  }
  if (!root || stack.length)
    invalid();
  return root;
}

// plugins/feed-watch/src/rss.ts
import { definePlaybook, formatLocal, mdLink, mdText, PlaybookAbortError, sha256Hex, z } from "@tgseek/sdk";
var FEED_PLAYBOOK_ID = "feed-watch-rss";
var MAX_REMEMBERED = 500;
var FeedParams = z.object({
  url: z.url({ protocol: /^https?$/ }).describe("Address of the RSS 2.0 or Atom feed"),
  title: z.string().trim().min(1).max(80).optional().describe("Report title; the feed's own title when empty"),
  maxItems: z.number().int().min(1).max(50).default(15).describe("Most new entries listed in one report")
});
var FeedState = z.object({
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
  return decodeEntities(raw.replace(/<[\p{L}_:/!][^>]*>/gu, " ")).replace(/\s+/g, " ").trim();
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
  let root;
  try {
    root = xmlRoot(xml);
  } catch {
    throw new PlaybookAbortError("Incomplete or invalid feed XML");
  }
  if (!["rss", "feed", "rdf:RDF"].includes(root))
    throw new PlaybookAbortError("The response is not an RSS or Atom feed");
  const isAtom = root === "feed";
  const ids = new Set;
  const blocks = [...xml.matchAll(isAtom ? /<entry\b[\s\S]*?<\/entry>/gi : /<item\b[\s\S]*?<\/item>/gi)].map((m) => m[0]);
  const head = xml.slice(0, xml.search(isAtom ? /<entry\b/i : /<item\b/i) >>> 0);
  const entries = [];
  for (const block of blocks) {
    const title = textOf(tag(block, "title")) || "(untitled)";
    const link = safeUrl(isAtom ? atomLink(block) : textOf(tag(block, "link")) || null);
    const guid = textOf(tag(block, isAtom ? "id" : "guid"));
    const published = textOf(tag(block, isAtom ? "updated" : "pubDate") ?? tag(block, "published") ?? tag(block, "dc:date"));
    const id = guid || link || `${title}#${published}`;
    if (ids.has(id))
      continue;
    ids.add(id);
    entries.push({ id, title, link, publishedAt: published ? dateOf(published) : null });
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
  const parsed = parseFeed(res.text);
  const feed = { ...parsed, entries: parsed.entries.slice(0, MAX_REMEMBERED) };
  const before = prev && prev.url === params.url ? new Set(prev.seen) : null;
  const fresh = before ? feed.entries.filter(({ id }) => !before.has(key(id)) && (id.length <= 300 || !before.has(key(id.slice(0, 300))))) : [];
  return {
    collected: { firstRun: before === null, feedTitle: feed.title, entries: feed.entries, fresh },
    coverageGaps: []
  };
}
function key(id) {
  return sha256Hex(id).slice(0, 24);
}
function renderFeed(ctx, collected, prev) {
  const { params, now, timeZone } = ctx;
  const previous = new Set(prev?.url === params.url ? prev.seen : []);
  const seen = new Set;
  for (const { id } of collected.entries) {
    if (id.length > 300)
      previous.delete(key(id.slice(0, 300)));
    seen.add(key(id));
  }
  for (const id of previous)
    seen.add(id);
  const nextState = { version: 1, url: params.url, seen: [...seen].slice(0, MAX_REMEMBERED) };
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
var feedPlaybook = definePlaybook({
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
      title: { label: "Report title", hint: "Optional" }
    }
  },
  collect,
  render: (ctx, { collected, prevState }) => renderFeed(ctx, collected, prevState)
});

// plugins/rss-watch/src/index.ts
var RSS_WATCH_ID = "rss-watch";
var RssWatchParams = z2.object({
  url: z2.url({ protocol: /^https?$/ }),
  title: z2.string().trim().min(1).max(80).optional(),
  maxItems: z2.number().int().min(1).max(50).default(15)
});
var rssWatch = definePlaybook2({
  id: RSS_WATCH_ID,
  title: "RSS Watch",
  description: "Reports new entries of an RSS 2.0 or Atom feed. Params: url, title, maxItems.",
  schemaVersion: 1,
  paramsSchema: RssWatchParams,
  stateSchema: FeedState,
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
  version: "2.0.2",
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
  FeedState as RssWatchState,
  src_default as default,
  parseFeed,
  renderFeed,
  rssWatch
};
