/**
 * Feed Watch: reports what is new in a feed, as scheduled jobs.
 *
 * Two playbooks, one per kind of source, each with its own job form and state:
 *
 * - `feed-watch-rss`: new entries of an RSS 2.0 or Atom feed (any host the
 *   operator enters).
 * - `feed-watch-releases`: new releases of a public GitHub repository, with a
 *   pre-release filter and the first lines of the release notes.
 *
 * It replaces `rss-watch` and `release-watch`, whose code it carries over.
 * Playbook state belongs to its plugin, so baselines are not migrated: a job
 * recreated here starts with a new baseline report.
 */
import { definePlugin } from "@tgseek/sdk";
import { feedPlaybook } from "./rss.ts";
import { releasesPlaybook } from "./releases.ts";

export { FEED_PLAYBOOK_ID, FeedParams, FeedState, feedPlaybook, parseFeed, renderFeed } from "./rss.ts";
export { parseReleases, RELEASES_PLAYBOOK_ID, ReleasesParams, ReleasesState, releasesPlaybook, renderReleases } from "./releases.ts";

export default definePlugin({
  id: "feed-watch",
  name: "Feed Watch",
  description: "Report new entries of an RSS or Atom feed and new releases of a public GitHub repository. Replaces RSS Watch and GitHub Release Watch.",
  names: { "zh-CN": "订阅更新提醒" },
  descriptions: { "zh-CN": "定时检查 RSS 或 Atom 订阅源和 GitHub 公开仓库，有新文章或新版本时发送通知。" },
  version: "1.0.3",
  risk: "standard",
  category: "monitoring",
  permissions: {
    // The operator chooses the feed of each job; releases come from api.github.com.
    network: ["*"],
    automation: [`playbook:${feedPlaybook.id}`, `playbook:${releasesPlaybook.id}`],
  },
  setup(api) {
    api.playbook(feedPlaybook);
    api.playbook(releasesPlaybook);
  },
});
