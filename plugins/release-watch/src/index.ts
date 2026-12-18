/**
 * GitHub Release Watch: reports new releases of one public GitHub repository.
 *
 * Collection reads the public REST API through the plugin's read-only HTTP
 * client; the first run only records a baseline. The new baseline is committed
 * by the core only after the report was delivered.
 */
import { definePlaybook, definePlugin, z } from "@tgseek/sdk";
import { collect, renderReleases, ReleasesState as ReleaseWatchState, type ReleasesCollected as ReleaseWatchCollected } from "../../feed-watch/src/releases.ts";
export { parseReleases, renderReleases, type ReleaseSummary, ReleasesState as ReleaseWatchState, type ReleasesCollected as ReleaseWatchCollected } from "../../feed-watch/src/releases.ts";

export const RELEASE_WATCH_ID = "release-watch";

export const ReleaseWatchParams = z.object({
  repo: z.string().trim().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "Use owner/repository"),
  includePrereleases: z.boolean().default(false),
  title: z.string().trim().min(1).max(80).optional(),
});
export type ReleaseWatchParams = z.output<typeof ReleaseWatchParams>;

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
  version: "2.0.2",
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
