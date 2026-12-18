/**
 * Feed Watch, GitHub releases: reports new releases of one public GitHub
 * repository, with an optional pre-release filter and the first lines of the
 * release notes.
 *
 * Collection reads the public REST API
 * (`api.github.com`) through the plugin's read-only HTTP client; the first run
 * only records a baseline. The new baseline is committed by the core only
 * after the report was delivered.
 */
import { definePlaybook, formatLocal, mdLink, mdText, PlaybookAbortError, z, type PlaybookContext } from "@tgseek/sdk";

export const RELEASES_PLAYBOOK_ID = "feed-watch-releases";
const API = "https://api.github.com";
const PAGE_SIZE = 20;
const MAX_PAGES = 10;
const MAX_REMEMBERED = PAGE_SIZE * MAX_PAGES;
const MAX_REPORTED = 10;
const MAX_CACHED_BOUNDARIES = 200;
const boundaryCache = new Map<string, { anchor: string; ids: Set<string> }>();

export const ReleasesParams = z.object({
  repo: z.string().trim().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "Use owner/repository").describe("Public GitHub repository, owner/name"),
  includePrereleases: z.boolean().default(false).describe("Report pre-releases too"),
  title: z.string().trim().min(1).max(80).optional().describe("Report title; the repository name when empty"),
});
export type ReleasesParams = z.output<typeof ReleasesParams>;

export const ReleasesState = z.object({
  version: z.literal(1),
  repo: z.string(),
  seen: z.array(z.string()).max(MAX_REMEMBERED),
  boundary: z.array(z.string()).max(PAGE_SIZE).optional(),
});
export type ReleasesState = z.output<typeof ReleasesState>;

export interface ReleaseSummary {
  id: string;
  tag: string;
  name: string;
  url: string | null;
  prerelease: boolean;
  publishedAt: string | null;
  notes: string;
}

export interface ReleasesCollected {
  firstRun: boolean;
  boundary: string[];
  releases: ReleaseSummary[];
  fresh: ReleaseSummary[];
}

interface GitHubRelease {
  id?: number;
  tag_name?: string;
  name?: string | null;
  html_url?: string;
  draft?: boolean;
  prerelease?: boolean;
  published_at?: string | null;
  body?: string | null;
}

/** Normalizes the GitHub REST payload; drafts are never reported. */
export function parseReleases(data: unknown, includePrereleases: boolean): ReleaseSummary[] {
  if (!Array.isArray(data)) return [];
  const out: ReleaseSummary[] = [];
  for (const raw of data as GitHubRelease[]) {
    if (!raw || typeof raw !== "object" || raw.draft) continue;
    if (raw.prerelease && !includePrereleases) continue;
    const tag = typeof raw.tag_name === "string" ? raw.tag_name : "";
    if (!tag) continue;
    out.push({
      id: String(raw.id ?? tag),
      tag,
      name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : tag,
      url: typeof raw.html_url === "string" ? raw.html_url : null,
      prerelease: Boolean(raw.prerelease),
      publishedAt: typeof raw.published_at === "string" ? raw.published_at : null,
      notes: typeof raw.body === "string" ? raw.body : "",
    });
  }
  return out;
}

async function fetchPage(ctx: PlaybookContext<ReleasesParams>, page: number) {
  const { params, signal } = ctx;
  const url = `${API}/repos/${params.repo}/releases?per_page=${PAGE_SIZE}${page === 1 ? "" : `&page=${page}`}`;
  let res;
  try {
    res = await ctx.http.getJson(url, {
      headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
      signal,
    });
  } catch (err) {
    throw new PlaybookAbortError(`GitHub request failed: ${err instanceof Error ? err.message : String(err)}`, [
      { area: "github", reason: "request failed" },
    ]);
  }
  if (res.status === 404) throw new PlaybookAbortError(`Repository ${params.repo} was not found or is private`, [{ area: "github", status: 404, reason: "not found" }]);
  if (!res.ok) throw new PlaybookAbortError(`GitHub returned HTTP ${res.status}`, [{ area: "github", status: res.status, reason: `HTTP ${res.status}` }]);
  if (!Array.isArray(res.data)) throw new PlaybookAbortError("GitHub did not return a release list");
  return res.data;
}

export async function collect(ctx: PlaybookContext<ReleasesParams>, prev: ReleasesState | null) {
  const { params } = ctx;
  const before = prev && prev.repo.toLowerCase() === params.repo.toLowerCase() ? new Set(prev.seen) : null;
  // Skipped runs don't persist nextState. Reuse their page only for the same saved baseline.
  const key = `${params.repo.toLowerCase()}:${params.includePrereleases ? "1" : "0"}`;
  const anchor = JSON.stringify({ b: prev?.boundary ?? null, s: prev?.seen?.slice(0, 5) ?? [] });
  if (!before) boundaryCache.delete(key);
  const cached = boundaryCache.get(key);
  const stopIds = new Set(prev?.boundary ?? before);
  if (cached?.anchor === anchor) {
    for (const id of cached.ids) stopIds.add(id);
  }
  const legacyEmpty = !prev?.boundary && before?.size === 0;
  const boundary: string[] = [];
  const releases: ReleaseSummary[] = [];
  const seen = new Set<string>();
  let incomplete = true;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const data = await fetchPage(ctx, page);
    const batch = parseReleases(data, true);
    for (const release of batch) {
      if (page === 1) boundary.push(release.id);
      if (release.prerelease && !params.includePrereleases) continue;
      if (!seen.has(release.id)) releases.push(release);
      seen.add(release.id);
    }
    if (!before || legacyEmpty || data.length < PAGE_SIZE || batch.some(r => stopIds.has(r.id))) {
      incomplete = false;
      break;
    }
  }
  if (!incomplete && boundary.length) {
    boundaryCache.set(key, { anchor, ids: new Set(boundary) });
    if (boundaryCache.size > MAX_CACHED_BOUNDARIES) boundaryCache.delete(boundaryCache.keys().next().value!);
  }
  const fresh = before ? releases.filter((r) => !before.has(r.id)) : [];
  const coverageGaps = incomplete ? [{ area: "github", reason: "incomplete: release pagination limit reached" }] : [];
  return { collected: { firstRun: before === null, boundary, releases, fresh } satisfies ReleasesCollected, coverageGaps };
}

function firstLines(notes: string, max = 3): string[] {
  return notes
    .split(/\r?\n/)
    .map((line) => line.replace(/^[#>*\-\s]+/, "").trim())
    .filter(Boolean)
    .slice(0, max);
}

export function renderReleases(
  ctx: Pick<PlaybookContext<ReleasesParams>, "params" | "now" | "timeZone">,
  collected: ReleasesCollected,
  prev: ReleasesState | null,
) {
  const { params, now, timeZone } = ctx;
  const remembered = [...collected.releases.map((r) => r.id), ...(collected.firstRun ? [] : prev?.seen ?? [])];
  const nextState: ReleasesState = { version: 1, repo: params.repo, boundary: collected.boundary, seen: [...new Set(remembered)].slice(0, MAX_REMEMBERED) };
  const name = mdText(params.title ?? params.repo, 80);
  if (collected.firstRun) {
    const latest = collected.releases[0];
    const lines = [
      `# 📦 ${name}: release watch started`,
      `${formatLocal(now, timeZone)} · ${collected.releases.length} published releases recorded.`,
      latest ? `Latest: ${mdLink(`**${mdText(latest.name, 100)}**`, latest.url)} (\`${mdText(latest.tag, 60)}\`)` : "No published release yet.",
      "Only new releases are reported from now on.",
    ];
    return { outcome: "deliver" as const, markdown: lines.join("\n"), summary: `Baseline (${collected.releases.length} releases)`, nextState };
  }
  if (!collected.fresh.length) return { outcome: "skipped" as const, summary: "No new release", nextState };
  const lines = [`# 📦 ${name}: ${collected.fresh.length} new release${collected.fresh.length > 1 ? "s" : ""}`, formatLocal(now, timeZone)];
  for (const release of collected.fresh.slice(0, MAX_REPORTED)) {
    const flags = release.prerelease ? " · pre-release" : "";
    lines.push("", `## ${mdLink(mdText(release.name, 100), release.url)}`, `\`${mdText(release.tag, 60)}\`${flags}${release.publishedAt ? ` · ${formatLocal(Date.parse(release.publishedAt), timeZone)}` : ""}`);
    for (const line of firstLines(release.notes)) lines.push(`- ${mdText(line, 160)}`);
  }
  if (collected.fresh.length > MAX_REPORTED) lines.push("", `…and ${collected.fresh.length - MAX_REPORTED} more.`);
  return { outcome: "deliver" as const, markdown: lines.join("\n"), summary: `${collected.fresh.length} new release(s)`, nextState };
}

export const releasesPlaybook = definePlaybook<ReleasesParams, ReleasesState, ReleasesCollected>({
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
      title: { label: "Report title", hint: "Optional" },
    },
  },
  collect,
  render: (ctx, { collected, prevState }) => renderReleases(ctx, collected, prevState),
});
