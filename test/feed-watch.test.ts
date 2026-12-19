import { describe, expect, test } from "bun:test";
import plugin, { FeedParams, feedPlaybook, parseFeed, parseReleases, ReleasesParams, releasesPlaybook } from "../plugins/feed-watch/src/index.ts";
import { PlaybookAbortError } from "./sdk-mock.ts";

const RSS = `<?xml version="1.0"?><rss version="2.0"><channel><title>Blog &amp; News</title>
<item><title><![CDATA[First <b>post</b>]]></title><link>https://example.com/1</link><guid>id-1</guid><pubDate>Mon, 01 Jan 2024 00:00:00 GMT</pubDate></item>
<item><title>Second &#8212; post</title><link>javascript:alert(1)</link></item>
</channel></rss>`;

const ATOM = `<feed xmlns="http://www.w3.org/2005/Atom"><title>Atom Feed</title>
<entry><title>A1</title><id>urn:a1</id><link rel="alternate" href="https://example.org/a1"/><updated>2024-02-02T00:00:00Z</updated></entry>
</feed>`;

function playbookCtx(params: Record<string, unknown>, http: Record<string, unknown>) {
  return { params, http, signal: new AbortController().signal, now: Date.UTC(2026, 0, 1), timeZone: "UTC" };
}

const render = (playbook: { render: unknown }, ctx: unknown, collected: unknown, prevState: unknown) =>
  (playbook.render as (ctx: unknown, input: unknown) => any)(ctx, { collected, prevState });

describe("feed-watch plugin", () => {
  test("registers one playbook per kind of source, with ids that differ from the plugins it replaces", () => {
    const playbooks: Array<{ id: string; setup?: { defaultCron: string; fields?: Record<string, unknown> } }> = [];
    (plugin as any).setup({ playbook: (def: any) => playbooks.push(def) });
    expect(playbooks.map((p) => p.id)).toEqual(["feed-watch-rss", "feed-watch-releases"]);
    expect((plugin as any).permissions.automation).toEqual(["playbook:feed-watch-rss", "playbook:feed-watch-releases"]);
    // Job forms: the same defaults as before, plus the pre-release switch.
    expect(playbooks[0]!.setup).toEqual({
      defaultCron: "0 9 * * *",
      fields: { url: { label: "Feed URL", placeholder: "https://hnrss.org/frontpage" }, title: { label: "Report title", hint: "Optional" } },
    });
    expect(playbooks[1]!.setup!.defaultCron).toBe("0 9 * * *");
    expect(Object.keys(playbooks[1]!.setup!.fields!)).toEqual(["repo", "includePrereleases", "title"]);
  });

  test("settings carry descriptions for the job form", () => {
    expect(FeedParams.shape.url.description).toBe("Address of the RSS 2.0 or Atom feed");
    expect(ReleasesParams.shape.includePrereleases.description).toBe("Report pre-releases too");
    expect(feedPlaybook.paramsSchema).toBe(FeedParams);
    expect(releasesPlaybook.paramsSchema).toBe(ReleasesParams);
  });
});

describe("feed-watch: RSS / Atom", () => {
  test("RSS 0.91 accepts a DOCTYPE and Unicode names without resolving entities", () => {
    const feed = parseFeed('<!DOCTYPE rss PUBLIC "-//Netscape Communications//DTD RSS 0.91//EN" "http://example.org/rss.dtd">' +
      '<rss version="0.91"><channel><描述 语言="中文"/><item><title><重点>新闻</重点> &external;</title></item></channel></rss>');
    expect(feed.entries[0]?.title).toBe("新闻 &external;");
    expect(() => parseFeed('<rss><channel><हिंदी भाषा="hi"/></channel></rss>')).not.toThrow();
    expect(() => parseFeed("<rss><!DOCTYPE rss></rss>")).toThrow();
  });

  test("parses RSS 2.0 and Atom; unsafe links are dropped", () => {
    const rss = parseFeed(RSS);
    expect(rss.title).toBe("Blog & News");
    expect(rss.entries).toEqual([
      { id: "id-1", title: "First post", link: "https://example.com/1", publishedAt: Date.UTC(2024, 0, 1) },
      { id: "Second — post##b3aff131af55692e", title: "Second — post", link: null, publishedAt: null },
    ]);
    const atom = parseFeed(ATOM);
    expect(atom.entries[0]).toEqual({ id: "urn:a1", title: "A1", link: "https://example.org/a1", publishedAt: Date.UTC(2024, 1, 2) });
  });

  test("baseline first, then only new entries", async () => {
    let body = RSS;
    const http = { getText: async () => ({ ok: true, status: 200, text: body }) };
    const params = feedPlaybook.paramsSchema.parse({ url: "https://example.com/feed.xml" });
    const first = await feedPlaybook.collect(playbookCtx(params, http) as any, null);
    const baseline = render(feedPlaybook, playbookCtx(params, http), first.collected, null);
    expect(baseline.outcome).toBe("deliver");
    expect(baseline.markdown).toContain("feed watch started");
    body = RSS.replace("<item>", "<item><title>Fresh</title><link>https://example.com/3</link><guid>id-3</guid></item><item>");
    const second = await feedPlaybook.collect(playbookCtx(params, http) as any, baseline.nextState);
    expect(second.collected.fresh.map((e) => e.title)).toEqual(["Fresh"]);
    const report = render(feedPlaybook, playbookCtx(params, http), second.collected, baseline.nextState);
    expect(report.markdown).toContain("[Fresh](https://example.com/3)");
    const third = await feedPlaybook.collect(playbookCtx(params, http) as any, report.nextState);
    expect(render(feedPlaybook, playbookCtx(params, http), third.collected, report.nextState).outcome).toBe("skipped");
  });

  test("a feed longer than what is remembered is not reported again on every run", async () => {
    const items = (from: number, count: number) => Array.from({ length: count }, (_, i) => `<item><title>Episode ${from - i}</title><guid>ep-${from - i}</guid></item>`).join("");
    let body = `<rss version="2.0"><channel><title>Podcast</title>${items(600, 600)}</channel></rss>`;
    const http = { getText: async () => ({ ok: true, status: 200, text: body }) };
    const params = feedPlaybook.paramsSchema.parse({ url: "https://example.com/all.xml" });
    const first = await feedPlaybook.collect(playbookCtx(params, http) as any, null);
    const baseline = render(feedPlaybook, playbookCtx(params, http), first.collected, null);
    const second = await feedPlaybook.collect(playbookCtx(params, http) as any, baseline.nextState);
    expect(second.collected.fresh).toEqual([]);
    // A new episode at the top is still the only news.
    body = `<rss version="2.0"><channel><title>Podcast</title>${items(601, 601)}</channel></rss>`;
    const third = await feedPlaybook.collect(playbookCtx(params, http) as any, baseline.nextState);
    expect(third.collected.fresh.map((e) => e.title)).toEqual(["Episode 601"]);
    const report = render(feedPlaybook, playbookCtx(params, http), third.collected, baseline.nextState);
    const fourth = await feedPlaybook.collect(playbookCtx(params, http) as any, report.nextState);
    expect(fourth.collected.fresh).toEqual([]);
  });

  test("an unsafe link is reported as plain text", async () => {
    const http = { getText: async () => ({ ok: true, status: 200, text: RSS }) };
    const params = feedPlaybook.paramsSchema.parse({ url: "https://example.com/feed.xml" });
    const report = render(
      feedPlaybook,
      playbookCtx(params, http),
      { ...(await feedPlaybook.collect(playbookCtx(params, http) as any, null)).collected, firstRun: false, fresh: parseFeed(RSS).entries },
      { version: 1, url: params.url, seen: [] },
    );
    expect(report.markdown).not.toContain("javascript:");
    expect(report.markdown).toContain("Second — post");
  });

  test("a non-feed response aborts without touching the state", async () => {
    const params = feedPlaybook.paramsSchema.parse({ url: "https://example.com/" });
    await expect(feedPlaybook.collect(playbookCtx(params, { getText: async () => ({ ok: true, status: 200, text: "<html></html>" }) }) as any, null))
      .rejects.toBeInstanceOf(PlaybookAbortError);
    await expect(feedPlaybook.collect(playbookCtx(params, { getText: async () => ({ ok: false, status: 503, text: "" }) }) as any, null))
      .rejects.toBeInstanceOf(PlaybookAbortError);
    await expect(feedPlaybook.collect(playbookCtx(params, { getText: async () => { throw new Error("refused"); } }) as any, null))
      .rejects.toBeInstanceOf(PlaybookAbortError);
  });

  test("a job pointed at another feed starts a new baseline", async () => {
    const http = { getText: async () => ({ ok: true, status: 200, text: RSS }) };
    const params = feedPlaybook.paramsSchema.parse({ url: "https://example.com/other.xml" });
    const collected = await feedPlaybook.collect(playbookCtx(params, http) as any, { version: 1, url: "https://example.com/feed.xml", seen: [] });
    expect(collected.collected.firstRun).toBe(true);
  });
});

describe("feed-watch: GitHub releases", () => {
  const releases = [
    { id: 3, tag_name: "v3.0.0-rc.1", name: "RC", prerelease: true, html_url: "https://github.com/o/r/releases/3" },
    { id: 2, tag_name: "v2.0.0", name: "Two", html_url: "https://github.com/o/r/releases/2", body: "## Notes\n- fix A\n- fix B", published_at: "2025-01-01T00:00:00Z" },
    { id: 1, tag_name: "v1.0.0", name: "", draft: true },
  ];

  test("drafts are skipped; pre-releases only on request", () => {
    expect(parseReleases(releases, false).map((r) => r.tag)).toEqual(["v2.0.0"]);
    expect(parseReleases(releases, true).map((r) => r.tag)).toEqual(["v3.0.0-rc.1", "v2.0.0"]);
    expect(parseReleases({ message: "Not Found" }, true)).toEqual([]);
  });

  test("baseline, then a report of new releases with their first notes", async () => {
    let data: unknown[] = releases.slice(1);
    const calls: string[] = [];
    const http = { getJson: async (url: string) => (calls.push(url), { ok: true, status: 200, data }) };
    const params = releasesPlaybook.paramsSchema.parse({ repo: "o/r" });
    const first = await releasesPlaybook.collect(playbookCtx(params, http) as any, null);
    expect(calls[0]).toBe("https://api.github.com/repos/o/r/releases?per_page=20");
    const baseline = render(releasesPlaybook, playbookCtx(params, http), first.collected, null);
    expect(baseline.markdown).toContain("release watch started");
    data = [{ id: 4, tag_name: "v2.1.0", name: "Two One", html_url: "https://github.com/o/r/releases/4", body: "- new thing" }, ...data];
    const second = await releasesPlaybook.collect(playbookCtx(params, http) as any, baseline.nextState);
    const report = render(releasesPlaybook, playbookCtx(params, http), second.collected, baseline.nextState);
    expect(report.outcome).toBe("deliver");
    expect(report.markdown).toContain("1 new release");
    expect(report.markdown).toContain("- new thing");
  });

  test("a pre-release is reported only when the job asks for it, and marked", async () => {
    const http = { getJson: async () => ({ ok: true, status: 200, data: releases }) };
    const prev = { version: 1 as const, repo: "o/r", seen: ["2"] };
    const without = releasesPlaybook.paramsSchema.parse({ repo: "o/r" });
    const quiet = await releasesPlaybook.collect(playbookCtx(without, http) as any, prev);
    expect(render(releasesPlaybook, playbookCtx(without, http), quiet.collected, prev).outcome).toBe("skipped");
    const withPre = releasesPlaybook.paramsSchema.parse({ repo: "o/r", includePrereleases: true });
    const loud = await releasesPlaybook.collect(playbookCtx(withPre, http) as any, prev);
    const report = render(releasesPlaybook, playbookCtx(withPre, http), loud.collected, prev);
    expect(report.markdown).toContain("pre-release");
    expect(report.markdown).toContain("v3.0.0-rc.1");
  });

  test("a missing repository or a failed request aborts", async () => {
    const params = releasesPlaybook.paramsSchema.parse({ repo: "o/missing" });
    await expect(releasesPlaybook.collect(playbookCtx(params, { getJson: async () => ({ ok: false, status: 404, data: null }) }) as any, null))
      .rejects.toBeInstanceOf(PlaybookAbortError);
    await expect(releasesPlaybook.collect(playbookCtx(params, { getJson: async () => ({ ok: false, status: 500, data: null }) }) as any, null))
      .rejects.toBeInstanceOf(PlaybookAbortError);
    expect(() => releasesPlaybook.paramsSchema.parse({ repo: "not a repo" })).toThrow();
  });
});
