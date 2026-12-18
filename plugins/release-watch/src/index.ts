/**
 * GitHub Release Watch: reports new releases of one public GitHub repository.
 *
 * Collection reads the public REST API through the plugin's read-only HTTP
 * client; the first run only records a baseline. The new baseline is committed
 * by the core only after the report was delivered.
 */
import { definePlaybook, definePlugin, formatLocal, mdLink, mdText, PlaybookAbortError, z, type PlaybookContext } from "@tgseek/sdk";

export const RELEASE_WATCH_ID = "release-watch";
const API = "https://api.github.com";
const MAX_REMEMBERED = 200;
const MAX_REPORTED = 10;

export const ReleaseWatchParams = z.object({
  repo: z.string().trim().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "Use owner/repository"),
  includePrereleases: z.boolean().default(false),
  title: z.string().trim().min(1).max(80).optional(),
});
export type ReleaseWatchParams = z.output<typeof ReleaseWatchParams>;

export const ReleaseWatchState = z.object({
  version: z.literal(1),
  repo: z.string(),
  seen: z.array(z.string()).max(MAX_REMEMBERED),
});
export type ReleaseWatchState = z.output<typeof ReleaseWatchState>;

export interface ReleaseSummary {
  id: string;
  tag: string;
  name: string;
  url: string | null;
  prerelease: boolean;
  publishedAt: string | null;
  notes: string;
}

export interface ReleaseWatchCollected {
  firstRun: boolean;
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

async function collect(ctx: PlaybookContext<ReleaseWatchParams>, prev: ReleaseWatchState | null) {
  const { params, signal } = ctx;
  const url = `${API}/repos/${params.repo}/releases?per_page=20`;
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
  const releases = parseReleases(res.data, params.includePrereleases);
  const before = prev && prev.repo.toLowerCase() === params.repo.toLowerCase() ? new Set(prev.seen) : null;
  const fresh = before ? releases.filter((r) => !before.has(r.id)) : [];
  return { collected: { firstRun: before === null, releases, fresh } satisfies ReleaseWatchCollected, coverageGaps: [] };
}

function firstLines(notes: string, max = 3): string[] {
  return notes
    .split(/\r?\n/)
    .map((line) => line.replace(/^[#>*\-\s]+/, "").trim())
    .filter(Boolean)
    .slice(0, max);
}

export function renderReleases(
  ctx: Pick<PlaybookContext<ReleaseWatchParams>, "params" | "now" | "timeZone">,
  collected: ReleaseWatchCollected,
  prev: ReleaseWatchState | null,
) {
  const { params, now, timeZone } = ctx;
  const remembered = [...collected.releases.map((r) => r.id), ...(prev?.seen ?? [])];
  const nextState: ReleaseWatchState = { version: 1, repo: params.repo, seen: [...new Set(remembered)].slice(0, MAX_REMEMBERED) };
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

export const releaseWatch = definePlaybook<ReleaseWatchParams, ReleaseWatchState, ReleaseWatchCollected>({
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
      title: { label: "Report title", hint: "Optional" },
    },
  },
  collect,
  render: (ctx, { collected, prevState }) => renderReleases(ctx, collected, prevState),
});

export default definePlugin({
  id: "release-watch",
  name: "GitHub Release Watch",
  description: "Report new releases from a public GitHub repository.",
  names: { "zh-CN": "GitHub 版本订阅" },
  descriptions: { "zh-CN": "订阅 GitHub 公开仓库的新版本。此插件已弃用，请改用「订阅更新提醒」。" },
  version: "2.0.1",
  risk: "standard",
  category: "monitoring",
  permissions: {
    network: ["api.github.com"],
    automation: [`playbook:${RELEASE_WATCH_ID}`],
  },
  setup(api) {
    api.playbook(releaseWatch);
  },
});
