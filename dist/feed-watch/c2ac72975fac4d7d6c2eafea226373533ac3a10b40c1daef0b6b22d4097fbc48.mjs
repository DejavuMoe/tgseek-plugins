// @bun
// plugins/feed-watch/src/index.ts
import { definePlugin } from "@tgseek/sdk";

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
  const parsed = parseFeed(res.text);
  const feed = { ...parsed, entries: parsed.entries.slice(0, MAX_REMEMBERED) };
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

// plugins/feed-watch/src/releases.ts
import { definePlaybook as definePlaybook2, formatLocal as formatLocal2, mdLink as mdLink2, mdText as mdText2, PlaybookAbortError as PlaybookAbortError2, z as z2 } from "@tgseek/sdk";
var RELEASES_PLAYBOOK_ID = "feed-watch-releases";
var API = "https://api.github.com";
var MAX_REMEMBERED2 = 200;
var MAX_REPORTED = 10;
var ReleasesParams = z2.object({
  repo: z2.string().trim().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "Use owner/repository").describe("Public GitHub repository, owner/name"),
  includePrereleases: z2.boolean().default(false).describe("Report pre-releases too"),
  title: z2.string().trim().min(1).max(80).optional().describe("Report title; the repository name when empty")
});
var ReleasesState = z2.object({
  version: z2.literal(1),
  repo: z2.string(),
  seen: z2.array(z2.string()).max(MAX_REMEMBERED2)
});
function parseReleases(data, includePrereleases) {
  if (!Array.isArray(data))
    return [];
  const out = [];
  for (const raw of data) {
    if (!raw || typeof raw !== "object" || raw.draft)
      continue;
    if (raw.prerelease && !includePrereleases)
      continue;
    const tag = typeof raw.tag_name === "string" ? raw.tag_name : "";
    if (!tag)
      continue;
    out.push({
      id: String(raw.id ?? tag),
      tag,
      name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : tag,
      url: typeof raw.html_url === "string" ? raw.html_url : null,
      prerelease: Boolean(raw.prerelease),
      publishedAt: typeof raw.published_at === "string" ? raw.published_at : null,
      notes: typeof raw.body === "string" ? raw.body : ""
    });
  }
  return out;
}
async function collect2(ctx, prev) {
  const { params, signal } = ctx;
  const url = `${API}/repos/${params.repo}/releases?per_page=20`;
  let res;
  try {
    res = await ctx.http.getJson(url, {
      headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
      signal
    });
  } catch (err) {
    throw new PlaybookAbortError2(`GitHub request failed: ${err instanceof Error ? err.message : String(err)}`, [
      { area: "github", reason: "request failed" }
    ]);
  }
  if (res.status === 404)
    throw new PlaybookAbortError2(`Repository ${params.repo} was not found or is private`, [{ area: "github", status: 404, reason: "not found" }]);
  if (!res.ok)
    throw new PlaybookAbortError2(`GitHub returned HTTP ${res.status}`, [{ area: "github", status: res.status, reason: `HTTP ${res.status}` }]);
  const releases = parseReleases(res.data, params.includePrereleases);
  const before = prev && prev.repo.toLowerCase() === params.repo.toLowerCase() ? new Set(prev.seen) : null;
  const fresh = before ? releases.filter((r) => !before.has(r.id)) : [];
  return { collected: { firstRun: before === null, releases, fresh }, coverageGaps: [] };
}
function firstLines(notes, max = 3) {
  return notes.split(/\r?\n/).map((line) => line.replace(/^[#>*\-\s]+/, "").trim()).filter(Boolean).slice(0, max);
}
function renderReleases(ctx, collected, prev) {
  const { params, now, timeZone } = ctx;
  const remembered = [...collected.releases.map((r) => r.id), ...prev?.seen ?? []];
  const nextState = { version: 1, repo: params.repo, seen: [...new Set(remembered)].slice(0, MAX_REMEMBERED2) };
  const name = mdText2(params.title ?? params.repo, 80);
  if (collected.firstRun) {
    const latest = collected.releases[0];
    const lines = [
      `# \uD83D\uDCE6 ${name}: release watch started`,
      `${formatLocal2(now, timeZone)} \xB7 ${collected.releases.length} published releases recorded.`,
      latest ? `Latest: ${mdLink2(`**${mdText2(latest.name, 100)}**`, latest.url)} (\`${mdText2(latest.tag, 60)}\`)` : "No published release yet.",
      "Only new releases are reported from now on."
    ];
    return { outcome: "deliver", markdown: lines.join(`
`), summary: `Baseline (${collected.releases.length} releases)`, nextState };
  }
  if (!collected.fresh.length)
    return { outcome: "skipped", summary: "No new release", nextState };
  const lines = [`# \uD83D\uDCE6 ${name}: ${collected.fresh.length} new release${collected.fresh.length > 1 ? "s" : ""}`, formatLocal2(now, timeZone)];
  for (const release of collected.fresh.slice(0, MAX_REPORTED)) {
    const flags = release.prerelease ? " \xB7 pre-release" : "";
    lines.push("", `## ${mdLink2(mdText2(release.name, 100), release.url)}`, `\`${mdText2(release.tag, 60)}\`${flags}${release.publishedAt ? ` \xB7 ${formatLocal2(Date.parse(release.publishedAt), timeZone)}` : ""}`);
    for (const line of firstLines(release.notes))
      lines.push(`- ${mdText2(line, 160)}`);
  }
  if (collected.fresh.length > MAX_REPORTED)
    lines.push("", `\u2026and ${collected.fresh.length - MAX_REPORTED} more.`);
  return { outcome: "deliver", markdown: lines.join(`
`), summary: `${collected.fresh.length} new release(s)`, nextState };
}
var releasesPlaybook = definePlaybook2({
  id: RELEASES_PLAYBOOK_ID,
  title: "Feed Watch: GitHub releases",
  description: "Reports new published releases of a public GitHub repository. Params: repo (owner/name), includePrereleases, title.",
  schemaVersion: 1,
  paramsSchema: ReleasesParams,
  stateSchema: ReleasesState,
  setup: {
    defaultCron: "0 9 * * *",
    fields: {
      repo: { label: "GitHub repository", placeholder: "owner/repository" },
      includePrereleases: { label: "Include pre-releases", hint: "Optional" },
      title: { label: "Report title", hint: "Optional" }
    }
  },
  collect: collect2,
  render: (ctx, { collected, prevState }) => renderReleases(ctx, collected, prevState)
});

// plugins/feed-watch/src/index.ts
var src_default = definePlugin({
  id: "feed-watch",
  name: "Feed Watch",
  description: "Report new entries of an RSS or Atom feed and new releases of a public GitHub repository. Replaces RSS Watch and GitHub Release Watch.",
  names: { "zh-CN": "\u8BA2\u9605\u66F4\u65B0\u63D0\u9192" },
  descriptions: { "zh-CN": "\u5B9A\u65F6\u68C0\u67E5 RSS \u6216 Atom \u8BA2\u9605\u6E90\u548C GitHub \u516C\u5F00\u4ED3\u5E93\uFF0C\u6709\u65B0\u6587\u7AE0\u6216\u65B0\u7248\u672C\u65F6\u53D1\u9001\u901A\u77E5\u3002" },
  version: "1.0.2",
  risk: "standard",
  category: "monitoring",
  permissions: {
    network: ["*"],
    automation: [`playbook:${feedPlaybook.id}`, `playbook:${releasesPlaybook.id}`]
  },
  setup(api) {
    api.playbook(feedPlaybook);
    api.playbook(releasesPlaybook);
  }
});
export {
  FEED_PLAYBOOK_ID,
  FeedParams,
  FeedState,
  RELEASES_PLAYBOOK_ID,
  ReleasesParams,
  ReleasesState,
  src_default as default,
  feedPlaybook,
  parseFeed,
  parseReleases,
  releasesPlaybook,
  renderFeed,
  renderReleases
};
