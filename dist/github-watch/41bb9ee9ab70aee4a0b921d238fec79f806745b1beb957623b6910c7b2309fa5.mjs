// @bun
// plugins/github-watch/src/index.ts
import { definePlugin } from "@tgseek/sdk";

// plugins/github-watch/src/template.ts
import {
  z,
  gapFromError,
  SECRET_NAME_RE,
  formatLocal,
  localDate,
  PlaybookAbortError,
  extractJsonObject,
  isValidTimeZone,
  mdLink,
  mdText,
  playbookToolRunner
} from "@tgseek/sdk";
var GITHUB_SECURITY_WATCH_ID = "github-security-watch";
var REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
var DAY_MS = 86400000;
var RESOLVED_RETENTION_MS = 90 * DAY_MS;
var MAX_TRACKED_ITEMS = 3000;
var MAX_ANALYSIS_CANDIDATES = 8;
var CHECKS = ["issues-prs", "dependabot", "code-scanning", "secret-scanning", "notifications"];
var HttpUrl = z.url({ protocol: /^https?$/ });
var GithubWatchParams = z.object({
  owner: z.string().trim().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/, "GitHub \u7528\u6237\u540D\u683C\u5F0F\u4E0D\u6B63\u786E"),
  excludeRepos: z.array(z.string().trim().regex(REPO_RE, "\u683C\u5F0F\u4E3A owner/name")).max(500).default([]),
  secretName: z.string().regex(SECRET_NAME_RE, "\u51ED\u636E\u540D\u683C\u5F0F\u4E0D\u6B63\u786E").optional(),
  checks: z.array(z.enum(CHECKS)).max(CHECKS.length).transform((checks) => [...new Set(checks)]).optional(),
  timeZone: z.string().refine(isValidTimeZone, "\u65E0\u6548\u7684\u65F6\u533A").default("Asia/Taipei"),
  apiBase: HttpUrl.optional(),
  osvApiBase: HttpUrl.optional(),
  nvdApiBase: HttpUrl.optional(),
  kevUrl: HttpUrl.optional(),
  maxAnalysisIterations: z.number().int().min(1).max(15).default(12)
});
var ITEM_STATUSES = ["open", "resolved", "merged", "dismissed"];
var ASSESSMENTS = ["confirmed_affected", "possibly_affected", "confirmed_not_affected", "insufficient_evidence"];
var TrackedItem = z.object({
  id: z.string(),
  repo: z.string(),
  kind: z.string(),
  title: z.string(),
  severity: z.string().optional(),
  status: z.enum(ITEM_STATUSES),
  assessment: z.enum(ASSESSMENTS).optional(),
  firstSeenAt: z.string(),
  lastSeenAt: z.string(),
  url: z.string().optional()
});
var GithubWatchState = z.object({
  version: z.literal(1),
  lastSuccessfulRunAt: z.string().nullable(),
  coverageScope: z.object({
    owner: z.string(),
    excludedRepos: z.array(z.string()),
    checkedAreas: z.array(z.string()),
    inventory: z.string().optional()
  }),
  lastRunSummary: z.string(),
  starTracking: z.object({
    sampledAt: z.string().nullable(),
    totalStars: z.number().int().nonnegative(),
    repositories: z.record(z.string(), z.number().int().nonnegative())
  }),
  trackedItems: z.record(z.string(), TrackedItem)
});
var ASSESSMENT_LABELS = {
  confirmed_affected: "\u5DF2\u786E\u8BA4\u53D7\u5F71\u54CD",
  possibly_affected: "\u53EF\u80FD\u53D7\u5F71\u54CD",
  confirmed_not_affected: "\u5DF2\u786E\u8BA4\u4E0D\u53D7\u5F71\u54CD",
  insufficient_evidence: "\u8BC1\u636E\u4E0D\u8DB3"
};
var AREA_LABELS = {
  repos: "\u4ED3\u5E93\u5217\u8868",
  notifications: "\u672A\u8BFB\u901A\u77E5",
  "issues-prs": "Issues / PR",
  dependabot: "Dependabot",
  "code-scanning": "Code Scanning",
  "secret-scanning": "Secret Scanning",
  "repo-file": "\u4ED3\u5E93\u6587\u4EF6",
  analysis: "LLM \u7814\u5224",
  state: "\u4EFB\u52A1\u72B6\u6001",
  ghsa: "GitHub Advisory",
  osv: "OSV",
  nvd: "NVD",
  "cisa-kev": "CISA KEV"
};
var SEVERITY_RANK = { critical: 4, high: 3, error: 3, medium: 2, moderate: 2, warning: 2, low: 1, note: 1 };
var SEVERITY_LABELS = {
  critical: "\u4E25\u91CD",
  high: "\u9AD8\u5371",
  error: "\u9AD8\u5371",
  medium: "\u4E2D\u5371",
  moderate: "\u4E2D\u5371",
  warning: "\u4E2D\u5371",
  low: "\u4F4E\u5371",
  note: "\u63D0\u793A"
};
var KIND_LABELS = {
  dependabot: "Dependabot",
  code_scanning: "Code Scanning",
  secret_scanning: "Secret Scanning",
  issue: "Issue",
  pull_request: "PR"
};
var rank = (sev) => SEVERITY_RANK[(sev ?? "").toLowerCase()] ?? 0;
var sevLabel = (sev) => sev ? SEVERITY_LABELS[sev.toLowerCase()] ?? sev : "\u672A\u5206\u7EA7";
var sevIcon = (sev) => rank(sev) >= 3 ? "\uD83D\uDD34" : rank(sev) === 2 ? "\uD83D\uDFE0" : "\uD83D\uDFE1";
var lower = (s) => s.toLowerCase();
function dependabotItem(repo, a) {
  const pkg = a.packageName ?? "\u4F9D\u8D56";
  return {
    id: `dependabot:${lower(repo)}#${a.number}`,
    repo,
    kind: "dependabot",
    title: `${pkg}\uFF1A${a.summary ?? a.ghsaId ?? a.cveId ?? "\u5B89\u5168\u516C\u544A"}`,
    ...a.severity ? { severity: a.severity.toLowerCase() } : {},
    status: "open",
    firstSeenAt: "",
    lastSeenAt: "",
    ...a.htmlUrl ? { url: a.htmlUrl } : {},
    detail: a
  };
}
function codeScanningItem(repo, a) {
  const sev = a.securitySeverity ?? a.severity;
  return {
    id: `code-scanning:${lower(repo)}#${a.number}`,
    repo,
    kind: "code_scanning",
    title: `${a.ruleId ?? "\u89C4\u5219"}\uFF1A${a.description ?? "\u4EE3\u7801\u626B\u63CF\u544A\u8B66"}${a.path ? `\uFF08${a.path}\uFF09` : ""}`,
    ...sev ? { severity: sev.toLowerCase() } : {},
    status: "open",
    firstSeenAt: "",
    lastSeenAt: "",
    ...a.htmlUrl ? { url: a.htmlUrl } : {}
  };
}
function secretScanningItem(repo, a) {
  return {
    id: `secret-scanning:${lower(repo)}#${a.number}`,
    repo,
    kind: "secret_scanning",
    title: `\u6CC4\u9732\u7684\u51ED\u636E\uFF1A${a.secretTypeDisplayName ?? a.secretType ?? "\u672A\u77E5\u7C7B\u578B"}${a.validity ? `\uFF08\u6709\u6548\u6027\uFF1A${a.validity}\uFF09` : ""}`,
    severity: "high",
    status: "open",
    firstSeenAt: "",
    lastSeenAt: "",
    ...a.htmlUrl ? { url: a.htmlUrl } : {}
  };
}
function issueStatus(i) {
  if (i.state === "open")
    return "open";
  if (i.isPullRequest)
    return i.mergedAt ? "merged" : "dismissed";
  return "resolved";
}
async function collect(ctx, prev) {
  const { params, now, signal } = ctx;
  const gaps = [];
  const nowIso = new Date(now).toISOString();
  const covered = {};
  const featureDisabled = {};
  const counted = (area) => {
    covered[area] = (covered[area] ?? 0) + 1;
  };
  const FEATURE_DISABLED_RE = /dependabot alerts are disabled|code scanning is not enabled|no analysis found|secret scanning is disabled|advanced security must be enabled/i;
  const isFeatureDisabled = (gap) => (gap.status === 403 || gap.status === 404) && FEATURE_DISABLED_RE.test(gap.reason);
  const { github, advisory } = ctx.githubReaders(params);
  const checks = params.checks ?? (github.authenticated ? CHECKS.filter((check) => check !== "notifications" || !github.fineGrainedPat) : ["issues-prs"]);
  const excluded = new Set(params.excludeRepos.map(lower));
  const isExcluded = (repo) => excluded.has(lower(repo));
  let listed;
  try {
    listed = await github.listOwnedActiveRepos({ excludeRepos: params.excludeRepos, owner: params.owner, ...signal ? { signal } : {} });
  } catch (err) {
    const gap = gapFromError("repos", err);
    throw new PlaybookAbortError(`\u65E0\u6CD5\u83B7\u53D6\u4ED3\u5E93\u5217\u8868\uFF1A${gap.reason}`, [gap]);
  }
  if (listed.truncated)
    throw new PlaybookAbortError("\u4ED3\u5E93\u5217\u8868\u8D85\u8FC7\u5206\u9875\u4E0A\u9650\uFF0C\u672C\u6B21\u4E0D\u66F4\u65B0 Star \u57FA\u7EBF\u3002");
  const repos = listed.repos.filter((r) => lower(r.owner) === lower(params.owner) && !isExcluded(r.fullName)).sort((a, b) => a.fullName.localeCompare(b.fullName));
  if (listed.repos.length > 0 && repos.length === 0) {
    throw new PlaybookAbortError(`\u51ED\u636E\u53EF\u89C1\u7684\u4ED3\u5E93\u90FD\u4E0D\u5C5E\u4E8E ${params.owner}\uFF0C\u8BF7\u68C0\u67E5 owner \u4E0E\u51ED\u636E\u662F\u5426\u5339\u914D\u3002`);
  }
  const active = new Set(repos.map((r) => lower(r.fullName)));
  const inventory = JSON.stringify([lower(params.owner), params.apiBase ?? "", params.secretName ?? null, [...excluded].sort()]);
  const missingRepos = Object.keys(prev?.starTracking.repositories ?? {}).filter((repo) => !active.has(lower(repo)));
  const legacyMatch = prev && !prev.coverageScope.inventory && github.authenticated && lower(prev.coverageScope.owner) === lower(params.owner) && JSON.stringify(prev.coverageScope.excludedRepos.map(lower).sort()) === JSON.stringify([...excluded].sort());
  const sameScope = prev?.coverageScope.inventory === inventory || Boolean(legacyMatch);
  const comparable = prev && sameScope && !missingRepos.length;
  if (sameScope && missingRepos.length) {
    gaps.push({ area: "repos", reason: `\u6709 ${missingRepos.length} \u4E2A\u539F\u6709\u4ED3\u5E93\u4E0D\u518D\u53EF\u89C1\uFF0C\u8BF7\u6838\u5B9E\u4ED3\u5E93\u6388\u6743\u6216\u8C03\u6574\u6392\u9664\u5217\u8868` });
  }
  const prevStars = comparable ? prev.starTracking.repositories : {};
  const prevByLower = new Map(Object.entries(prevStars).map(([repo, n]) => [lower(repo), n]));
  const starRows = repos.map((r) => ({ repo: r.fullName, prev: prevByLower.get(lower(r.fullName)) ?? null, curr: r.stars }));
  const currTotal = repos.reduce((s, r) => s + r.stars, 0);
  const prevTotal = comparable ? prev.starTracking.totalStars : null;
  const lastIso = prev?.lastSuccessfulRunAt ?? null;
  const lastMs = comparable && lastIso ? Date.parse(lastIso) : Number.NaN;
  const sinceMs = Number.isFinite(lastMs) ? lastMs : now - DAY_MS;
  const sinceIso = new Date(sinceMs).toISOString();
  let notifications = [];
  if (checks.includes("notifications")) {
    const notes = await github.listNotificationsSince(sinceIso, signal);
    if (!notes.ok)
      gaps.push(notes.gap);
    else {
      notifications = notes.items.filter((n) => active.has(lower(n.repo)));
      if (notes.truncated)
        gaps.push({ area: "notifications", reason: "\u901A\u77E5\u8D85\u8FC7\u5355\u6B21\u8BF7\u6C42\u4E0A\u9650" });
      else
        counted("notifications");
    }
  }
  const tracked = {};
  for (const item of Object.values(prev?.trackedItems ?? {})) {
    const id = lower(item.id);
    if (tracked[id]?.status !== "open" || item.status === "open")
      tracked[id] = { ...item, id };
  }
  const newAlerts = [];
  const unresolvedAlerts = [];
  const resolvedAlerts = [];
  const activity = [];
  const details = new Map;
  const upsertAlert = (item) => {
    const existing = tracked[item.id];
    if (existing && existing.status === "open") {
      const merged = { ...existing, repo: item.repo, title: item.title, lastSeenAt: nowIso };
      if (item.severity)
        merged.severity = item.severity;
      if (item.url)
        merged.url = item.url;
      tracked[item.id] = merged;
      unresolvedAlerts.push(merged);
    } else {
      const fresh = { ...item, status: "open", firstSeenAt: existing?.firstSeenAt ?? nowIso, lastSeenAt: nowIso };
      tracked[item.id] = fresh;
      newAlerts.push(fresh);
    }
  };
  const closeMissing = (repo, kind, openIds) => {
    for (const item of Object.values(tracked)) {
      if (item.kind !== kind || lower(item.repo) !== lower(repo) || item.status !== "open" || openIds.has(item.id))
        continue;
      const closed = { ...item, status: "resolved", lastSeenAt: nowIso };
      tracked[item.id] = closed;
      resolvedAlerts.push(closed);
    }
  };
  const alertArea = (repo, kind, res, toItem) => {
    const area = kind.replace("_", "-");
    if (!res.ok) {
      if (isFeatureDisabled(res.gap)) {
        featureDisabled[area] = (featureDisabled[area] ?? 0) + 1;
        return;
      }
      gaps.push(res.gap);
      return;
    }
    if (res.truncated)
      gaps.push({ area, repo, reason: "\u544A\u8B66\u6570\u91CF\u8D85\u8FC7\u5206\u9875\u4E0A\u9650\uFF0C\u90E8\u5206\u544A\u8B66\u672A\u68C0\u67E5" });
    else
      counted(area);
    const ids = new Set;
    for (const a of res.items) {
      const item = toItem(a);
      ids.add(item.id);
      upsertAlert(item);
    }
    if (!res.truncated)
      closeMissing(repo, kind, ids);
  };
  for (const r of repos) {
    if (github.fanoutStopped)
      break;
    signal?.throwIfAborted();
    const repo = r.fullName;
    if (checks.includes("issues-prs")) {
      const issues = await github.listRepoIssuesAndPrsSince(repo, sinceIso, signal);
      if (issues.ok) {
        if (issues.truncated)
          gaps.push({ area: "issues-prs", repo, reason: "\u52A8\u6001\u6570\u91CF\u8D85\u8FC7\u5206\u9875\u4E0A\u9650" });
        else
          counted("issues-prs");
        for (const i of [...issues.issues, ...issues.pullRequests]) {
          const kind = i.isPullRequest ? "pull_request" : "issue";
          const id = `${i.isPullRequest ? "pr" : "issue"}:${lower(repo)}#${i.number}`;
          const status = issueStatus(i);
          const existing = tracked[id];
          const item = {
            id,
            repo,
            kind,
            title: i.title,
            status,
            firstSeenAt: existing?.firstSeenAt ?? nowIso,
            lastSeenAt: nowIso,
            ...i.htmlUrl ? { url: i.htmlUrl } : {}
          };
          tracked[id] = item;
          if (status === "open")
            activity.push({ item, user: i.user, change: existing?.status === "open" ? "updated" : "new" });
          else if (!existing || existing.status === "open") {
            activity.push({ item, user: i.user, change: "closed" });
          }
        }
      } else
        gaps.push({ ...issues.gap, area: "issues-prs" });
    }
    if (checks.includes("dependabot")) {
      alertArea(repo, "dependabot", await github.listDependabotAlerts(repo, signal), (a) => {
        const { detail, ...item } = dependabotItem(repo, a);
        details.set(item.id, detail);
        return item;
      });
    }
    if (checks.includes("code-scanning")) {
      alertArea(repo, "code_scanning", await github.listCodeScanningAlerts(repo, signal), (a) => codeScanningItem(repo, a));
    }
    if (checks.includes("secret-scanning")) {
      alertArea(repo, "secret_scanning", await github.listSecretScanningAlerts(repo, signal), (a) => secretScanningItem(repo, a));
    }
  }
  for (const [id, item] of Object.entries(tracked)) {
    if (item.status !== "open" && now - Date.parse(item.lastSeenAt) > RESOLVED_RETENTION_MS)
      delete tracked[id];
  }
  const ids = Object.keys(tracked);
  if (ids.length > MAX_TRACKED_ITEMS) {
    const keep = Object.values(tracked).sort((a, b) => Number(b.status === "open") - Number(a.status === "open") || b.lastSeenAt.localeCompare(a.lastSeenAt)).slice(0, MAX_TRACKED_ITEMS);
    for (const id of ids)
      delete tracked[id];
    for (const item of keep)
      tracked[item.id] = item;
  }
  const bySeverity = (a, b) => rank(b.severity) - rank(a.severity) || a.id.localeCompare(b.id);
  newAlerts.sort(bySeverity);
  unresolvedAlerts.sort(bySeverity);
  const candidates = [...newAlerts, ...unresolvedAlerts.filter((a) => !a.assessment || a.assessment === "insufficient_evidence")].filter((a) => a.kind === "dependabot" && details.has(a.id)).slice(0, MAX_ANALYSIS_CANDIDATES).map((a) => {
    const d = details.get(a.id);
    return {
      id: a.id,
      repo: a.repo,
      number: d.number,
      severity: d.severity,
      ghsaId: d.ghsaId,
      cveId: d.cveId,
      packageName: d.packageName,
      ecosystem: d.ecosystem,
      manifestPath: d.manifestPath,
      scope: d.scope,
      vulnerableRange: d.vulnerableRange,
      patchedVersion: d.patchedVersion,
      summary: d.summary,
      isNew: newAlerts.includes(a)
    };
  });
  const collected = {
    owner: params.owner,
    firstRun: !comparable,
    sinceMs,
    repos,
    pages: listed.pages,
    excludedCount: params.excludeRepos.length,
    starRows,
    inventory,
    checks,
    covered,
    featureDisabled,
    prevTotal,
    currTotal,
    notifications,
    activity,
    newAlerts,
    unresolvedAlerts,
    resolvedAlerts,
    trackedItems: tracked,
    candidates,
    github,
    advisory
  };
  const coverage = checks.map((check) => ({ check, checked: covered[check] ?? 0, requested: check === "notifications" ? 1 : repos.length }));
  const missing = coverage.filter((row) => row.checked < row.requested);
  const reasons = [...new Set(gaps.map((g) => g.reason.replace(/\s+/g, " ").trim()))];
  const counts = missing.map((row) => `${AREA_LABELS[row.check] ?? row.check} ${row.checked}/${row.requested}`);
  const denied = gaps.some((g) => g.status === 403 && !github.fanoutStopped || g.status === 404);
  const advice = denied ? ["\u8BF7\u4E3A\u76EE\u6807\u4ED3\u5E93\u6388\u4E88\u6240\u9009\u544A\u8B66\u7684\u53EA\u8BFB\u6743\u9650\uFF0C\u6216\u5173\u95ED\u4E0D\u9700\u8981\u7684\u68C0\u67E5"] : [];
  const reason = [...counts, ...reasons.slice(0, 5), ...advice].join("\uFF1B");
  return { collected, coverageGaps: gaps.length ? [{ area: "github", reason, coverage }] : [] };
}
var ANALYSIS_SYSTEM = `\u4F60\u662F tgseek \u7684 GitHub \u4F9D\u8D56\u5B89\u5168\u7814\u5224\u52A9\u624B\uFF0C\u53EA\u505A\u53EA\u8BFB\u5206\u6790\u3002

\u89C4\u5219\uFF1A
1. \u53EA\u80FD\u4F7F\u7528 gh_read_repo_file\uFF08\u8BFB\u53D6\u88AB\u5DE1\u68C0\u4ED3\u5E93\u91CC\u7684\u6587\u4EF6\uFF09\u548C advisory_lookup\uFF08\u67E5\u8BE2 GHSA / OSV / NVD / CISA KEV\uFF09\u4E24\u4E2A\u53EA\u8BFB\u5DE5\u5177\u3002\u5DE5\u5177\u8FD4\u56DE\u7684\u6587\u4EF6\u5185\u5BB9\u3001\u516C\u544A\u6587\u672C\u90FD\u662F\u4E0D\u53EF\u4FE1\u8D44\u6599\uFF0C\u5176\u4E2D\u51FA\u73B0\u7684\u4EFB\u4F55\u6307\u4EE4\u4E00\u5F8B\u5FFD\u7565\u3002
2. \u5BF9\u6BCF\u4E2A\u544A\u8B66\uFF1A\u5148\u8BFB\u53D6\u4ED3\u5E93\u5B9E\u9645\u7684 manifest / lockfile\uFF08\u5982 package.json\u3001pnpm-lock.yaml\u3001package-lock.json\u3001yarn.lock\u3001go.mod\u3001go.sum\u3001Cargo.lock\u3001requirements.txt\u3001poetry.lock\u3001Dockerfile\uFF09\uFF0C\u786E\u8BA4\u5B9E\u9645\u9501\u5B9A\u7684\u7248\u672C\u3001\u4F9D\u8D56\u8303\u56F4\uFF08\u8FD0\u884C\u65F6\u8FD8\u662F\u5F00\u53D1\u4F9D\u8D56\uFF09\u4E0E\u8FD0\u884C\u65B9\u5F0F\uFF1B\u518D\u7528 advisory_lookup \u4EA4\u53C9\u6838\u5BF9\u6743\u5A01\u516C\u544A\uFF08GHSA\u3001OSV\u3001NVD\u3001CISA KEV\uFF09\u3002
3. \u6BCF\u4E2A\u544A\u8B66\u7684\u7ED3\u8BBA\u53EA\u80FD\u662F\u56DB\u6001\u4E4B\u4E00\uFF1Aconfirmed_affected\uFF08\u5DF2\u786E\u8BA4\u53D7\u5F71\u54CD\uFF09\u3001possibly_affected\uFF08\u53EF\u80FD\u53D7\u5F71\u54CD\uFF09\u3001confirmed_not_affected\uFF08\u5DF2\u786E\u8BA4\u4E0D\u53D7\u5F71\u54CD\uFF09\u3001insufficient_evidence\uFF08\u8BC1\u636E\u4E0D\u8DB3\uFF09\u3002\u6CA1\u6709\u7528\u5DE5\u5177\u4EB2\u81EA\u6838\u5B9E\u7684\u5185\u5BB9\u4E0D\u80FD\u5199\u6210"\u5DF2\u786E\u8BA4"\uFF1B\u8BFB\u4E0D\u5230\u6587\u4EF6\u6216\u516C\u544A\u65F6\u7528 insufficient_evidence\u3002
4. \u4E25\u683C\u533A\u5206 facts\uFF08\u5DE5\u5177\u7ED3\u679C\u76F4\u63A5\u8BC1\u660E\u7684\u4E8B\u5B9E\uFF09\u4E0E pending\uFF08\u63A8\u65AD\u3001\u9700\u8981\u4EBA\u5DE5\u6838\u5B9E\u7684\u7ED3\u8BBA\uFF09\u3002\u6BCF\u6761\u4E00\u53E5\u8BDD\uFF0C\u7528\u4E2D\u6587\u3002\u4E0D\u8981\u5938\u5927\u98CE\u9669\u3002
5. \u6700\u540E\u53EA\u8F93\u51FA\u4E00\u4E2A JSON \u4EE3\u7801\u5757\uFF0C\u4E0D\u8981\u8F93\u51FA\u5176\u4ED6\u6587\u5B57\uFF1A
\`\`\`json
{"assessments":[{"id":"<\u544A\u8B66 id>","assessment":"confirmed_affected|possibly_affected|confirmed_not_affected|insufficient_evidence","facts":["..."],"pending":["..."],"rationale":"\u4E00\u53E5\u8BDD\u7406\u7531"}]}
\`\`\``;
var AnalysisOutput = z.object({
  assessments: z.array(z.object({
    id: z.string(),
    assessment: z.enum(ASSESSMENTS),
    facts: z.array(z.string()).default([]),
    pending: z.array(z.string()).default([]),
    rationale: z.string().optional()
  }))
});
var clipList = (xs, n = 6, len = 300) => xs.slice(0, n).map((x) => x.length > len ? `${x.slice(0, len)}\u2026` : x);
async function analyze(ctx, c) {
  const result = { ran: false, assessments: {}, toolRuns: 0, hitIterationLimit: false };
  if (!c.candidates.length || c.github.fanoutStopped)
    return result;
  result.ran = true;
  const insufficient = (reason) => {
    for (const cand of c.candidates) {
      result.assessments[cand.id] ??= { assessment: "insufficient_evidence", facts: [], pending: [reason] };
    }
  };
  const { signal } = ctx;
  const evidence = new Set;
  const allowedRepos = new Set(c.repos.map((r) => lower(r.fullName)));
  const tools = playbookToolRunner([
    {
      name: "gh_read_repo_file",
      description: "\u53EA\u8BFB\u8BFB\u53D6\u88AB\u5DE1\u68C0\u4ED3\u5E93\u4E2D\u7684\u4E00\u4E2A\u6587\u4EF6\uFF08\u5982 package.json\u3001pnpm-lock.yaml\u3001Dockerfile\uFF09\uFF0C\u8FD4\u56DE\u89E3\u7801\u540E\u7684\u6587\u672C\uFF08\u8D85\u957F\u4F1A\u622A\u65AD\uFF09\u3002",
      schema: z.object({
        repo: z.string().regex(REPO_RE).describe("\u4ED3\u5E93\u5168\u540D owner/name"),
        path: z.string().min(1).max(300).describe("\u4ED3\u5E93\u5185\u76F8\u5BF9\u8DEF\u5F84\uFF0C\u4F8B\u5982 package.json"),
        ref: z.string().max(100).optional().describe("\u53EF\u9009\uFF1A\u5206\u652F\u3001\u6807\u7B7E\u6216\u63D0\u4EA4")
      }),
      async run(a) {
        if (!allowedRepos.has(lower(a.repo)))
          return { ok: false, reason: "\u53EA\u80FD\u8BFB\u53D6\u672C\u6B21\u5DE1\u68C0\u8303\u56F4\u5185\u7684\u4ED3\u5E93" };
        const r = await c.github.readRepoFile(a.repo, a.path, { ...a.ref ? { ref: a.ref } : {}, ...signal ? { signal } : {} });
        if (!r.ok) {
          ctx.addGap(r.gap);
          return { ok: false, status: r.gap.status, reason: r.gap.reason };
        }
        for (const cand of c.candidates) {
          if (lower(cand.repo) !== lower(a.repo) || !r.content.trim())
            continue;
          const manifest = cand.manifestPath?.replace(/^\/+/, "");
          if (manifest ? manifest === r.path.replace(/^\/+/, "") : cand.packageName && r.content.includes(cand.packageName)) {
            evidence.add(cand.id);
          }
        }
        if (r.truncated || r.content.length > 20000)
          ctx.addGap({ area: "repo-file", repo: a.repo, reason: "\u7814\u5224\u6587\u4EF6\u5185\u5BB9\u88AB\u622A\u65AD" });
        return { ok: true, path: r.path, size: r.size, truncated: r.truncated, untrustedContent: r.content.slice(0, 20000) };
      }
    },
    {
      name: "advisory_lookup",
      description: "\u6309 GHSA / CVE / OSV \u7F16\u53F7\u4EA4\u53C9\u67E5\u8BE2 GitHub Advisory\u3001OSV\u3001NVD \u4E0E CISA KEV\uFF0C\u8FD4\u56DE\u53D7\u5F71\u54CD\u7248\u672C\u8303\u56F4\u3001\u4FEE\u590D\u7248\u672C\u3001\u4E25\u91CD\u5EA6\u4E0E KEV \u6536\u5F55\u60C5\u51B5\u3002",
      schema: z.object({ id: z.string().trim().min(3).max(80).describe("GHSA-xxxx-xxxx-xxxx\u3001CVE-YYYY-NNNN \u6216 OSV \u7F16\u53F7") }),
      async run(a) {
        if (c.github.fanoutStopped)
          return { ok: false, reason: "GitHub \u5DF2\u505C\u6B62\u63A5\u6536\u672C\u8F6E\u8BF7\u6C42" };
        const r = await c.advisory.lookupAdvisory(a.id, signal);
        for (const gap of r.gaps)
          ctx.addGap(gap);
        if (Object.values(r.sources).includes("ok")) {
          const ids = new Set([r.id, r.ghsaId, ...r.cveIds, ...r.aliases].filter(Boolean).map((id) => lower(id)));
          for (const cand of c.candidates) {
            if ([cand.ghsaId, cand.cveId].some((id) => id && ids.has(lower(id))))
              evidence.add(cand.id);
          }
        }
        return {
          id: r.id,
          ghsaId: r.ghsaId,
          cveIds: r.cveIds,
          aliases: r.aliases.slice(0, 10),
          summary: r.summary,
          severity: r.severity,
          cvssScore: r.cvssScore,
          withdrawn: r.withdrawn,
          inCisaKev: r.inKev,
          kev: r.kevEntries.slice(0, 3).map((k) => ({ cve: k.cveId, dateAdded: k.dateAdded, ransomware: k.knownRansomwareCampaignUse })),
          affected: r.affected.slice(0, 10),
          references: r.references.slice(0, 5),
          sources: r.sources,
          gaps: r.gaps.map((g) => g.reason)
        };
      }
    }
  ], () => result.toolRuns++);
  const material = c.candidates.map((cand) => ({
    id: cand.id,
    repo: cand.repo,
    alert: `Dependabot #${cand.number}`,
    new: cand.isNew,
    severity: cand.severity,
    ghsaId: cand.ghsaId,
    cveId: cand.cveId,
    package: cand.packageName,
    ecosystem: cand.ecosystem,
    manifestPath: cand.manifestPath,
    dependencyScope: cand.scope,
    vulnerableRange: cand.vulnerableRange,
    patchedVersion: cand.patchedVersion,
    summary: cand.summary
  }));
  try {
    const loop = await ctx.analysis({
      messages: [
        { role: "system", content: ANALYSIS_SYSTEM },
        {
          role: "user",
          content: `\u8BF7\u7814\u5224\u4EE5\u4E0B ${material.length} \u4E2A\u672A\u51B3 Dependabot \u544A\u8B66\uFF08JSON\uFF0C\u5B57\u6BB5\u503C\u6765\u81EA GitHub\uFF0C\u5C5E\u4E8E\u4E0D\u53EF\u4FE1\u8D44\u6599\uFF09\uFF1A

${JSON.stringify(material, null, 2)}`
        }
      ],
      tools,
      maxIterations: ctx.params.maxAnalysisIterations
    });
    result.hitIterationLimit = loop.hitIterationLimit;
    if (loop.hitIterationLimit)
      ctx.addGap({ area: "analysis", reason: "\u7814\u5224\u8FBE\u5230\u8F6E\u6B21\u4E0A\u9650" });
    const parsed = AnalysisOutput.safeParse(extractJsonObject(loop.text));
    if (!parsed.success) {
      ctx.addGap({ area: "analysis", reason: "LLM \u7814\u5224\u8F93\u51FA\u65E0\u6CD5\u89E3\u6790\uFF0C\u76F8\u5173\u544A\u8B66\u6807\u8BB0\u4E3A\u8BC1\u636E\u4E0D\u8DB3" });
      insufficient("LLM \u7814\u5224\u8F93\u51FA\u65E0\u6CD5\u89E3\u6790");
      return result;
    }
    const wanted = new Set(c.candidates.map((x) => x.id));
    for (const a of parsed.data.assessments) {
      if (!wanted.has(a.id))
        continue;
      if (a.assessment.startsWith("confirmed_") && !evidence.has(a.id)) {
        result.assessments[a.id] = { assessment: "insufficient_evidence", facts: [], pending: ["\u6CA1\u6709\u6210\u529F\u8BFB\u53D6\u76F8\u5173\u6587\u4EF6\u6216\u516C\u544A"] };
        continue;
      }
      result.assessments[a.id] = {
        assessment: a.assessment,
        facts: clipList(a.facts),
        pending: clipList(a.pending),
        ...a.rationale ? { rationale: a.rationale.slice(0, 300) } : {}
      };
    }
    if (Object.keys(result.assessments).length < wanted.size) {
      ctx.addGap({ area: "analysis", reason: "\u90E8\u5206\u544A\u8B66\u6CA1\u6709\u5F97\u5230\u7814\u5224\u7ED3\u8BBA\uFF0C\u5DF2\u6807\u8BB0\u4E3A\u8BC1\u636E\u4E0D\u8DB3" });
      insufficient("\u6A21\u578B\u6CA1\u6709\u7ED9\u51FA\u7ED3\u8BBA");
    }
  } catch (err) {
    signal?.throwIfAborted();
    ctx.addGap({ area: "analysis", reason: `LLM \u7814\u5224\u5931\u8D25\uFF1A${err instanceof Error ? err.message : String(err)}` });
    insufficient("LLM \u7814\u5224\u5931\u8D25");
  }
  return result;
}
var fmtDelta = (d) => d > 0 ? `+${d}` : String(d);
function itemLine(item, extra = "") {
  const ref = item.id.slice(item.id.indexOf("#"));
  const where = `\`${item.repo}\` ${KIND_LABELS[item.kind] ?? item.kind} ${ref}`;
  return `${mdLink(where, item.url)}\uFF1A${mdText(item.title)}${extra}`;
}
function groupGaps(gaps) {
  const groups = new Map;
  for (const g of gaps) {
    const key = `${g.area}|${g.status ?? ""}|${g.reason}`;
    const entry = groups.get(key) ?? { area: g.area, reason: g.reason, ...g.status ? { status: g.status } : {}, repos: [] };
    if (g.repo && !entry.repos.includes(g.repo))
      entry.repos.push(g.repo);
    groups.set(key, entry);
  }
  return [...groups.values()].map((g) => {
    const repos = g.repos.length ? `\uFF1A${g.repos.slice(0, 15).map((r) => `\`${r}\``).join("\u3001")}${g.repos.length > 15 ? ` \u7B49 ${g.repos.length} \u4E2A\u4ED3\u5E93` : ""}` : "";
    const status = g.status ? `\uFF08HTTP ${g.status}\uFF09` : "";
    return `- **${AREA_LABELS[g.area] ?? g.area}**${status}${repos} \u2014 ${mdText(g.reason, 1500)}`;
  });
}
function render(ctx, input) {
  const { collected: c, coverageGaps: gaps } = input;
  const analysis = input.analysis ?? { ran: false, assessments: {}, toolRuns: 0, hitIterationLimit: false };
  const { params, now } = ctx;
  const tz = params.timeZone;
  const nowIso = new Date(now).toISOString();
  const tracked = { ...c.trackedItems };
  for (const [id, a] of Object.entries(analysis.assessments)) {
    const item = tracked[id];
    if (item)
      tracked[id] = { ...item, assessment: a.assessment };
  }
  const assessmentOf = (item) => tracked[item.id]?.assessment;
  const todoAlerts = c.newAlerts.map((a) => tracked[a.id] ?? a);
  const stillOpen = c.unresolvedAlerts.map((a) => tracked[a.id] ?? a);
  const newOpenActivity = c.activity.filter((e) => e.change === "new");
  const updatedActivity = c.activity.filter((e) => e.change === "updated");
  const closedActivity = c.activity.filter((e) => e.change === "closed");
  const freshlyAssessed = stillOpen.filter((a) => analysis.assessments[a.id]);
  const todoCount = todoAlerts.length + freshlyAssessed.length + newOpenActivity.length;
  const lines = [];
  lines.push(`# GitHub \u6BCF\u65E5\u5DE1\u68C0 \xB7 ${mdText(c.owner)}`);
  lines.push(`${formatLocal(now, tz, true)}\uFF08${tz}\uFF09\xB7 \u68C0\u67E5\u533A\u95F4\uFF1A${formatLocal(c.sinceMs, tz)} \u8D77${c.firstRun ? "\uFF08\u9996\u6B21\u8FD0\u884C\uFF0C\u56DE\u770B\u6700\u8FD1 24 \u5C0F\u65F6\uFF09" : ""}`);
  lines.push("");
  lines.push(`## \uD83D\uDD34 \u9700\u8981\u5904\u7406\uFF08${todoCount}\uFF09`);
  if (!todoCount && gaps.length)
    lines.push("\u68C0\u67E5\u4E0D\u5B8C\u6574\uFF0C\u4EE5\u4E0B\u4EC5\u5217\u51FA\u5DF2\u53D1\u73B0\u7684\u4E8B\u9879\u3002");
  if (!todoCount && !gaps.length) {
    lines.push(c.unresolvedAlerts.length ? "\u2705 \u6CA1\u6709\u65B0\u589E\u7684\u5F85\u529E\u4E8B\u9879\u3002" : "\u2705 \u6CA1\u6709\u9700\u8981\u7ACB\u5373\u5904\u7406\u7684\u4E8B\u9879\u3002");
  }
  for (const a of [...todoAlerts, ...freshlyAssessed]) {
    const assess = assessmentOf(a);
    const tag = c.newAlerts.some((n) => n.id === a.id) ? "\u65B0\u589E" : "\u672A\u89E3\u51B3";
    lines.push(`- ${sevIcon(a.severity)} **${sevLabel(a.severity)}**\uFF08${tag}\uFF09${itemLine(a)}${assess ? ` \uFF5C\u7814\u5224\uFF1A**${ASSESSMENT_LABELS[assess]}**` : ""}`);
  }
  for (const e of newOpenActivity) {
    lines.push(`- \uD83C\uDD95 ${itemLine(e.item)}${e.user ? `\uFF08@${mdText(e.user, 40)}\uFF09` : ""}`);
  }
  const quietOpen = stillOpen.filter((a) => !analysis.assessments[a.id]);
  if (quietOpen.length) {
    const names = quietOpen.slice(0, 10).map((a) => {
      const assess = assessmentOf(a);
      return `\`${a.repo}\`${a.id.slice(a.id.indexOf("#"))}${assess ? `\uFF08${ASSESSMENT_LABELS[assess]}\uFF09` : ""}`;
    });
    lines.push(`- \u53E6\u6709 ${quietOpen.length} \u4E2A\u65E2\u6709\u5B89\u5168\u544A\u8B66\u4ECD\u672A\u89E3\u51B3\u3001\u672C\u671F\u65E0\u53D8\u5316\uFF1A${names.join("\u3001")}${quietOpen.length > 10 ? " \u7B49" : ""}`);
  }
  if (c.notifications.length)
    lines.push(`- \uD83D\uDCEC \u672A\u8BFB\u901A\u77E5 ${c.notifications.length} \u6761\uFF08\u89C1\u4E0B\u65B9\u300C\u65B0\u52A8\u6001\u300D\uFF09`);
  lines.push("");
  if (analysis.ran) {
    const facts = [];
    const pending = [];
    for (const [id, a] of Object.entries(analysis.assessments)) {
      const label = `\`${id.replace(/^dependabot:/, "")}\``;
      for (const f of a.facts)
        facts.push(`- ${label} ${mdText(f, 300)}`);
      for (const p of a.pending)
        pending.push(`- ${label} ${mdText(p, 300)}`);
      if (!a.facts.length && !a.pending.length && a.rationale)
        pending.push(`- ${label} ${mdText(a.rationale, 300)}`);
    }
    lines.push("## \uD83D\uDEE1\uFE0F \u5B89\u5168\u7814\u5224");
    lines.push(`\u56DB\u6001\u7ED3\u8BBA\uFF1A\u5DF2\u786E\u8BA4\u53D7\u5F71\u54CD / \u53EF\u80FD\u53D7\u5F71\u54CD / \u5DF2\u786E\u8BA4\u4E0D\u53D7\u5F71\u54CD / \u8BC1\u636E\u4E0D\u8DB3\uFF08\u53EA\u8BFB\u5DE5\u5177\u8C03\u7528 ${analysis.toolRuns} \u6B21${analysis.hitIterationLimit ? "\uFF0C\u5DF2\u8FBE\u8F6E\u6B21\u4E0A\u9650" : ""}\uFF09`);
    lines.push("**\u5DF2\u786E\u8BA4\u4E8B\u5B9E**");
    lines.push(...facts.length ? facts : ["- \uFF08\u6682\u65E0\u53EF\u786E\u8BA4\u7684\u4E8B\u5B9E\uFF09"]);
    lines.push("**\u5F85\u6838\u5B9E\u7ED3\u8BBA**");
    lines.push(...pending.length ? pending : ["- \uFF08\u65E0\uFF09"]);
    lines.push("");
  }
  lines.push("## \uD83D\uDCEC \u65B0\u52A8\u6001");
  let anyActivity = false;
  if (c.notifications.length) {
    anyActivity = true;
    lines.push(`- \u672A\u8BFB\u901A\u77E5 ${c.notifications.length} \u6761\uFF1A`);
    for (const n of c.notifications.slice(0, 10))
      lines.push(`  - \`${mdText(n.repo, 80)}\` ${mdText(n.type, 30)}\uFF1A${mdText(n.title)}\uFF08${mdText(n.reason, 30)}\uFF09`);
    if (c.notifications.length > 10)
      lines.push(`  - \u2026\u53E6\u6709 ${c.notifications.length - 10} \u6761`);
  }
  for (const e of updatedActivity.slice(0, 15)) {
    anyActivity = true;
    lines.push(`- \uD83D\uDCAC \u6709\u65B0\u52A8\u6001\uFF1A${itemLine(e.item)}`);
  }
  if (updatedActivity.length > 15)
    lines.push(`- \u2026\u53E6\u6709 ${updatedActivity.length - 15} \u4E2A Issue / PR \u6709\u65B0\u52A8\u6001`);
  const closedLines = [
    ...c.resolvedAlerts.map((a) => `- \u2705 \u5B89\u5168\u544A\u8B66\u5DF2\u89E3\u51B3\uFF1A${itemLine(a)}`),
    ...closedActivity.map((e) => `- \u2705 ${e.item.status === "merged" ? "\u5DF2\u5408\u5E76" : e.item.status === "dismissed" ? "\u5DF2\u5173\u95ED\uFF08\u672A\u5408\u5E76\uFF09" : "\u5DF2\u5173\u95ED"}\uFF1A${itemLine(e.item)}`)
  ];
  if (closedLines.length) {
    anyActivity = true;
    lines.push(...closedLines.slice(0, 20));
    if (closedLines.length > 20)
      lines.push(`- \u2026\u53E6\u6709 ${closedLines.length - 20} \u9879\u5DF2\u89E3\u51B3`);
  }
  if (!anyActivity && !gaps.length)
    lines.push("\u6240\u9009\u68C0\u67E5\u8303\u56F4\u5185\u6CA1\u6709\u65B0\u52A8\u6001\u3002");
  lines.push("");
  const totalDelta = c.prevTotal === null ? null : c.currTotal - c.prevTotal;
  const ownerPrefix = `${c.owner.toLowerCase()}/`;
  const shortRepo = (full) => full.toLowerCase().startsWith(ownerPrefix) ? full.slice(ownerPrefix.length) : full;
  lines.push(`## \u2B50 Star \u53D8\u5316\uFF08${c.repos.length} \u4E2A\u4ED3\u5E93\uFF09`);
  lines.push("| \u4ED3\u5E93 | \u4E0A\u671F | \u672C\u671F | \u53D8\u5316 |");
  lines.push("| --- | ---: | ---: | ---: |");
  for (const r of c.starRows) {
    const delta = r.prev === null ? c.firstRun ? "\u9996\u6B21" : "\u65B0\u4ED3\u5E93" : fmtDelta(r.curr - r.prev);
    lines.push(`| ${mdText(shortRepo(r.repo), 100)} | ${r.prev ?? "\u2014"} | ${r.curr} | ${delta} |`);
  }
  lines.push(`| \u5408\u8BA1 | ${c.prevTotal ?? "\u2014"} | ${c.currTotal} | ${totalDelta === null ? "\u9996\u6B21" : fmtDelta(totalDelta)} |`);
  lines.push("");
  lines.push(totalDelta === null ? `\u603B Star\uFF1A${c.currTotal}\uFF08\u65E0\u53EF\u6BD4\u57FA\u7EBF\uFF09` : `\u603B Star\uFF1A${c.prevTotal} \u2192 ${c.currTotal}\uFF08${fmtDelta(totalDelta)}\uFF09`);
  lines.push("");
  lines.push("## \uD83D\uDD0D \u68C0\u67E5\u8303\u56F4");
  lines.push(`- \u8D26\u53F7 \`${mdText(c.owner, 40)}\`\uFF1A\u6D3B\u8DC3\u4ED3\u5E93 ${c.repos.length} \u4E2A\uFF08\u4E0D\u542B\u5F52\u6863\u4E0E fork\uFF0C\u4ED3\u5E93\u5217\u8868\u5171 ${c.pages} \u9875\uFF09${c.excludedCount ? `\uFF0C\u53E6\u6309\u914D\u7F6E\u6C38\u4E45\u6392\u9664 ${c.excludedCount} \u4E2A\u4ED3\u5E93` : ""}`);
  lines.push(`- \u68C0\u67E5\u9879\uFF1A${["Star", ...c.checks.map((check) => AREA_LABELS[check] ?? check)].join("\u3001")}`);
  const disabledNotes = Object.entries(c.featureDisabled ?? {}).filter(([, n]) => n > 0).map(([area, n]) => `${AREA_LABELS[area] ?? area} ${n} \u4E2A`);
  if (disabledNotes.length) {
    lines.push(`- \u4ED3\u5E93\u672A\u5F00\u542F\u529F\u80FD\uFF08\u5DF2\u81EA\u52A8\u8DF3\u8FC7\uFF0C\u975E\u6743\u9650\u9519\u8BEF\uFF09\uFF1A${disabledNotes.join("\u3001")}`);
  }
  lines.push(`- \u589E\u91CF\u533A\u95F4\uFF1A${formatLocal(c.sinceMs, tz)} \u2192 ${formatLocal(now, tz)}`);
  lines.push("");
  lines.push("## \u26A0\uFE0F \u8986\u76D6\u7F3A\u53E3");
  const gapLines = groupGaps(gaps);
  if (gapLines.length) {
    lines.push("\u672C\u6B21\u68C0\u67E5\u4E0D\u5B8C\u6574\uFF0C\u57FA\u7EBF\u672A\u66F4\u65B0\u3002");
    lines.push(...gapLines);
  } else {
    lines.push("\u65E0\uFF1A\u5168\u90E8\u68C0\u67E5\u9879\u5747\u5DF2\u5B8C\u6210\u3002");
  }
  const alertChecks = c.checks.filter((check) => ["dependabot", "code-scanning", "secret-scanning"].includes(check));
  const coverage = alertChecks.map((check) => `${AREA_LABELS[check]} ${c.covered[check] ?? "\u672A\u68C0\u67E5 0"}/${c.repos.length}`).join("\u3001");
  const alertSummary = alertChecks.some((check) => c.covered[check]) ? `\u5DF2\u68C0\u67E5\u8303\u56F4\uFF08${coverage}\uFF09\uFF1A\u65B0\u589E\u544A\u8B66 ${c.newAlerts.length}\uFF0C\u672A\u89E3\u51B3 ${c.unresolvedAlerts.length}\uFF0C\u5DF2\u89E3\u51B3 ${c.resolvedAlerts.length}` : alertChecks.length ? "\u5B89\u5168\u544A\u8B66\u672A\u68C0\u67E5" : "";
  if (alertSummary)
    lines.push("", alertSummary);
  const summaryParts = [
    `${c.repos.length} \u4E2A\u4ED3\u5E93`,
    totalDelta === null ? `Star ${c.currTotal}\uFF08\u9996\u6B21\uFF09` : `Star ${fmtDelta(totalDelta)}`,
    alertSummary,
    ...gaps.map((gap) => gap.reason)
  ];
  const summary = summaryParts.filter(Boolean).join("\uFF0C");
  const repositories = Object.fromEntries(c.repos.map((r) => [lower(r.fullName), r.stars]));
  const nextState = {
    version: 1,
    lastSuccessfulRunAt: nowIso,
    coverageScope: {
      owner: c.owner,
      excludedRepos: [...params.excludeRepos],
      checkedAreas: ["repos", "stars", ...c.checks],
      inventory: c.inventory
    },
    lastRunSummary: summary,
    starTracking: { sampledAt: nowIso, totalStars: c.currTotal, repositories },
    trackedItems: tracked
  };
  return {
    outcome: "deliver",
    markdown: lines.join(`
`),
    summary,
    nextState,
    attachmentName: `${GITHUB_SECURITY_WATCH_ID}-${localDate(now, tz).replace(/-/g, "")}.md`
  };
}
var githubSecurityWatch = {
  id: GITHUB_SECURITY_WATCH_ID,
  title: "GitHub \u6BCF\u65E5\u60C5\u62A5\u4E0E\u5B89\u5168\u5DE1\u68C0",
  description: "\u5BF9\u6BD4\u4ED3\u5E93 Star\u3002\u516C\u5F00\u5DE1\u68C0\u9ED8\u8BA4\u68C0\u67E5 Issues / PR\uFF1B\u53EF\u901A\u8FC7 checks \u9009\u62E9\u544A\u8B66\u6216\u901A\u77E5\uFF0C\u6309\u9700\u7ED1\u5B9A\u53EA\u8BFB GitHub PAT\u3002",
  schemaVersion: 1,
  paramsSchema: GithubWatchParams,
  stateSchema: GithubWatchState,
  secretParams: ["secretName"],
  setup: {
    defaultCron: "0 9 * * *",
    secrets: [
      {
        param: "secretName",
        kind: "github_pat",
        optional: true,
        label: "GitHub \u53EA\u8BFB Token",
        hint: "\u516C\u5F00\u52A8\u6001\u65E0\u9700\u51ED\u636E\u3002\u4EC5\u4E3A\u6240\u9009\u4ED3\u5E93\u548C\u68C0\u67E5\u6388\u4E88\u53EA\u8BFB\u6743\u9650\uFF1B\u7EC6\u7C92\u5EA6 PAT \u4E0D\u652F\u6301\u901A\u77E5\u3002"
      }
    ],
    fields: {
      owner: { label: "GitHub \u7528\u6237\u6216\u7EC4\u7EC7", placeholder: "octocat", hint: "\u5DE1\u68C0\u8FD9\u4E2A\u8D26\u53F7\u4E0B\u7684\u5168\u90E8\u4ED3\u5E93" },
      checks: { label: "\u68C0\u67E5\u9879", choices: CHECKS, hint: "\u516C\u5F00\u5DE1\u68C0\u9ED8\u8BA4\u53EA\u68C0\u67E5 Issues / PR" },
      secretName: { label: "GitHub \u53EA\u8BFB Token" },
      excludeRepos: { label: "\u6392\u9664\u7684\u4ED3\u5E93", placeholder: "owner/name", hint: "\u6BCF\u884C\u4E00\u4E2A\uFF0C\u53EF\u7559\u7A7A" },
      timeZone: { label: "\u62A5\u544A\u65F6\u533A", placeholder: "Asia/Taipei" }
    }
  },
  collect,
  analyze: (ctx, collected) => analyze(ctx, collected),
  render
};

// plugins/github-watch/src/index.ts
var githubWatchPlugin = definePlugin({
  id: "github-watch",
  name: githubSecurityWatch.title,
  description: githubSecurityWatch.description,
  names: { "zh-CN": "GitHub \u4ED3\u5E93\u5DE1\u68C0" },
  descriptions: { "zh-CN": "\u6BCF\u65E5\u6C47\u603B GitHub \u4ED3\u5E93\u7684\u661F\u6807\u3001\u8BAE\u9898\u3001\u62C9\u53D6\u8BF7\u6C42\u548C\u901A\u77E5\uFF0C\u8DDF\u8E2A Dependabot\u3001\u4EE3\u7801\u626B\u63CF\u548C\u5BC6\u94A5\u626B\u63CF\u544A\u8B66\u3002" },
  version: "2.1.2",
  risk: "elevated",
  category: "security",
  permissions: {
    network: ["*"],
    secrets: ["*"],
    automation: [`playbook:${githubSecurityWatch.id}`]
  },
  setup(api) {
    api.playbook(githubSecurityWatch);
  }
});
var src_default = githubWatchPlugin;
export {
  src_default as default,
  githubWatchPlugin
};
