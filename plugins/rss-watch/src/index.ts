/**
 * RSS Watch: reports new entries of an RSS 2.0 or Atom feed (Hacker News via
 * hnrss.org, GitHub `releases.atom`, blogs, …).
 *
 * The feed is fetched with the plugin's read-only HTTP client and parsed
 * without a DOM library. The first run records a baseline; later runs report
 * entries that were not seen before. The baseline is committed by the core
 * only after the report was delivered.
 */
import { definePlaybook, definePlugin, z } from "@tgseek/sdk";
import { collect, renderFeed, FeedState as RssWatchState, type FeedCollected as RssWatchCollected } from "../../feed-watch/src/rss.ts";
export { parseFeed, renderFeed, type Feed, type FeedEntry, FeedState as RssWatchState, type FeedCollected as RssWatchCollected } from "../../feed-watch/src/rss.ts";

export const RSS_WATCH_ID = "rss-watch";

export const RssWatchParams = z.object({
  url: z.url({ protocol: /^https?$/ }),
  title: z.string().trim().min(1).max(80).optional(),
  maxItems: z.number().int().min(1).max(50).default(15),
});
export type RssWatchParams = z.output<typeof RssWatchParams>;

export const rssWatch = definePlaybook<RssWatchParams, RssWatchState, RssWatchCollected>({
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
      title: { label: "Report title", hint: "Optional" },
    },
  },
  collect,
  render: (ctx, { collected, prevState }) => renderFeed(ctx, collected, prevState),
});

export default definePlugin({
  id: "rss-watch",
  name: "RSS Watch",
  description: "Follow any RSS or Atom feed and report new entries.",
  names: { "zh-CN": "RSS 订阅" },
  descriptions: { "zh-CN": "订阅 RSS 或 Atom 源的新文章。此插件已弃用，请改用「订阅更新提醒」。" },
  version: "2.0.2",
  risk: "standard",
  category: "monitoring",
  permissions: {
    // The operator chooses the feed of each task.
    network: ["*"],
    automation: [`playbook:${RSS_WATCH_ID}`],
  },
  setup(api) {
    api.playbook(rssWatch);
  },
});
