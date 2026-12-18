// @bun
// plugins/release-watch/src/index.ts
import { definePlaybook, definePlugin, formatLocal, mdLink, mdText, PlaybookAbortError, z } from "@tgseek/sdk";
var RELEASE_WATCH_ID = "release-watch";
var API = "https://api.github.com";
var MAX_REMEMBERED = 200;
var MAX_REPORTED = 10;
var ReleaseWatchParams = z.object({
  repo: z.string().trim().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "Use owner/repository"),
  includePrereleases: z.boolean().default(false),
  title: z.string().trim().min(1).max(80).optional()
});
var ReleaseWatchState = z.object({
  version: z.literal(1),
  repo: z.string(),
  seen: z.array(z.string()).max(MAX_REMEMBERED)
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
async function collect(ctx, prev) {
  const { params, signal } = ctx;
  const url = `${API}/repos/${params.repo}/releases?per_page=20`;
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
  const nextState = { version: 1, repo: params.repo, seen: [...new Set(remembered)].slice(0, MAX_REMEMBERED) };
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
var releaseWatch = definePlaybook({
  id: RELEASE_WATCH_ID,
  title: "GitHub Release Watch",
  description: "Reports new published releases of a public GitHub repository. Params: repo (owner/name), includePrereleases, title.",
  schemaVersion: 1,
  paramsSchema: ReleaseWatchParams,
  stateSchema: ReleaseWatchState,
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
  version: "2.0.1",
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
  ReleaseWatchState,
  src_default as default,
  parseReleases,
  releaseWatch,
  renderReleases
};
