// @bun
// plugins/release-watch/src/index.ts
import { definePlaybook as definePlaybook2, definePlugin, z as z2 } from "@tgseek/sdk";

// plugins/feed-watch/src/releases.ts
import { definePlaybook, formatLocal, mdLink, mdText, PlaybookAbortError, z } from "@tgseek/sdk";
var RELEASES_PLAYBOOK_ID = "feed-watch-releases";
var API = "https://api.github.com";
var PAGE_SIZE = 20;
var MAX_PAGES = 10;
var MAX_REMEMBERED = PAGE_SIZE * MAX_PAGES;
var MAX_REPORTED = 10;
var MAX_CACHED_BOUNDARIES = 200;
var boundaryCache = new Map;
var ReleasesParams = z.object({
  repo: z.string().trim().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "Use owner/repository").describe("Public GitHub repository, owner/name"),
  includePrereleases: z.boolean().default(false).describe("Report pre-releases too"),
  title: z.string().trim().min(1).max(80).optional().describe("Report title; the repository name when empty")
});
var ReleasesState = z.object({
  version: z.literal(1),
  repo: z.string(),
  seen: z.array(z.string()).max(MAX_REMEMBERED),
  boundary: z.array(z.string()).max(PAGE_SIZE).optional()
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
async function fetchPage(ctx, page) {
  const { params, signal } = ctx;
  const url = `${API}/repos/${params.repo}/releases?per_page=${PAGE_SIZE}${page === 1 ? "" : `&page=${page}`}`;
  let res;
  try {
    res = await ctx.http.getJson(url, {
      headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
      signal
    });
  } catch (err) {
    throw new PlaybookAbortError(`GitHub request failed: ${err instanceof Error ? err.message : String(err)}`, [
      { area: "github", reason: "request failed" }
    ]);
  }
  if (res.status === 404)
    throw new PlaybookAbortError(`Repository ${params.repo} was not found or is private`, [{ area: "github", status: 404, reason: "not found" }]);
  if (!res.ok)
    throw new PlaybookAbortError(`GitHub returned HTTP ${res.status}`, [{ area: "github", status: res.status, reason: `HTTP ${res.status}` }]);
  if (!Array.isArray(res.data))
    throw new PlaybookAbortError("GitHub did not return a release list");
  return res.data;
}
async function collect(ctx, prev) {
  const { params } = ctx;
  const before = prev && prev.repo.toLowerCase() === params.repo.toLowerCase() ? new Set(prev.seen) : null;
  const key = `${params.repo.toLowerCase()}:${params.includePrereleases ? "1" : "0"}`;
  const anchor = JSON.stringify({ b: prev?.boundary ?? null, s: prev?.seen?.slice(0, 5) ?? [] });
  if (!before)
    boundaryCache.delete(key);
  const cached = boundaryCache.get(key);
  const stopIds = new Set(prev?.boundary ?? before);
  if (cached?.anchor === anchor) {
    for (const id of cached.ids)
      stopIds.add(id);
  }
  const legacyEmpty = !prev?.boundary && before?.size === 0;
  const boundary = [];
  const releases = [];
  const seen = new Set;
  let incomplete = true;
  for (let page = 1;page <= MAX_PAGES; page++) {
    const data = await fetchPage(ctx, page);
    const batch = parseReleases(data, true);
    for (const release of batch) {
      if (page === 1)
        boundary.push(release.id);
      if (release.prerelease && !params.includePrereleases)
        continue;
      if (!seen.has(release.id))
        releases.push(release);
      seen.add(release.id);
    }
    if (!before || legacyEmpty || data.length < PAGE_SIZE || batch.some((r) => stopIds.has(r.id))) {
      incomplete = false;
      break;
    }
  }
  if (!incomplete && boundary.length) {
    boundaryCache.set(key, { anchor, ids: new Set(boundary) });
    if (boundaryCache.size > MAX_CACHED_BOUNDARIES)
      boundaryCache.delete(boundaryCache.keys().next().value);
  }
  const fresh = before ? releases.filter((r) => !before.has(r.id)) : [];
  const coverageGaps = incomplete ? [{ area: "github", reason: "incomplete: release pagination limit reached" }] : [];
  return { collected: { firstRun: before === null, boundary, releases, fresh }, coverageGaps };
}
function firstLines(notes, max = 3) {
  return notes.split(/\r?\n/).map((line) => line.replace(/^[#>*\-\s]+/, "").trim()).filter(Boolean).slice(0, max);
}
function renderReleases(ctx, collected, prev) {
  const { params, now, timeZone } = ctx;
  const remembered = [...collected.releases.map((r) => r.id), ...collected.firstRun ? [] : prev?.seen ?? []];
  const nextState = { version: 1, repo: params.repo, boundary: collected.boundary, seen: [...new Set(remembered)].slice(0, MAX_REMEMBERED) };
  const name = mdText(params.title ?? params.repo, 80);
  if (collected.firstRun) {
    const latest = collected.releases[0];
    const lines = [
      `# \uD83D\uDCE6 ${name}: release watch started`,
      `${formatLocal(now, timeZone)} \xB7 ${collected.releases.length} published releases recorded.`,
      latest ? `Latest: ${mdLink(`**${mdText(latest.name, 100)}**`, latest.url)} (\`${mdText(latest.tag, 60)}\`)` : "No published release yet.",
      "Only new releases are reported from now on."
    ];
    return { outcome: "deliver", markdown: lines.join(`
`), summary: `Baseline (${collected.releases.length} releases)`, nextState };
  }
  if (!collected.fresh.length)
    return { outcome: "skipped", summary: "No new release", nextState };
  const lines = [`# \uD83D\uDCE6 ${name}: ${collected.fresh.length} new release${collected.fresh.length > 1 ? "s" : ""}`, formatLocal(now, timeZone)];
  for (const release of collected.fresh.slice(0, MAX_REPORTED)) {
    const flags = release.prerelease ? " \xB7 pre-release" : "";
    lines.push("", `## ${mdLink(mdText(release.name, 100), release.url)}`, `\`${mdText(release.tag, 60)}\`${flags}${release.publishedAt ? ` \xB7 ${formatLocal(Date.parse(release.publishedAt), timeZone)}` : ""}`);
    for (const line of firstLines(release.notes))
      lines.push(`- ${mdText(line, 160)}`);
  }
  if (collected.fresh.length > MAX_REPORTED)
    lines.push("", `\u2026and ${collected.fresh.length - MAX_REPORTED} more.`);
  return { outcome: "deliver", markdown: lines.join(`
`), summary: `${collected.fresh.length} new release(s)`, nextState };
}
var releasesPlaybook = definePlaybook({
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
  collect,
  render: (ctx, { collected, prevState }) => renderReleases(ctx, collected, prevState)
});

// plugins/release-watch/src/index.ts
var RELEASE_WATCH_ID = "release-watch";
var ReleaseWatchParams = z2.object({
  repo: z2.string().trim().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "Use owner/repository"),
  includePrereleases: z2.boolean().default(false),
  title: z2.string().trim().min(1).max(80).optional()
});
var releaseWatch = definePlaybook2({
  id: RELEASE_WATCH_ID,
  title: "GitHub Release Watch",
  description: "Reports new published releases of a public GitHub repository. Params: repo (owner/name), includePrereleases, title.",
  schemaVersion: 1,
  paramsSchema: ReleaseWatchParams,
  stateSchema: ReleasesState,
  setup: {
    defaultCron: "0 9 * * *",
    fields: {
      repo: { label: "GitHub repository", placeholder: "owner/repository" },
      title: { label: "Report title", hint: "Optional" }
    }
  },
  collect,
  render: (ctx, { collected, prevState }) => renderReleases(ctx, collected, prevState)
});
var src_default = definePlugin({
  id: "release-watch",
  name: "GitHub Release Watch",
  description: "Report new releases from a public GitHub repository.",
  names: { "zh-CN": "GitHub \u7248\u672C\u8BA2\u9605" },
  descriptions: { "zh-CN": "\u8BA2\u9605 GitHub \u516C\u5F00\u4ED3\u5E93\u7684\u65B0\u7248\u672C\u3002\u6B64\u63D2\u4EF6\u5DF2\u5F03\u7528\uFF0C\u8BF7\u6539\u7528\u300C\u8BA2\u9605\u66F4\u65B0\u63D0\u9192\u300D\u3002" },
  version: "2.0.2",
  risk: "standard",
  category: "monitoring",
  permissions: {
    network: ["api.github.com"],
    automation: [`playbook:${RELEASE_WATCH_ID}`]
  },
  setup(api) {
    api.playbook(releaseWatch);
  }
});
export {
  RELEASE_WATCH_ID,
  ReleaseWatchParams,
  ReleasesState as ReleaseWatchState,
  src_default as default,
  parseReleases,
  releaseWatch,
  renderReleases
};
