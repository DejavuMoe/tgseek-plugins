import { describe, expect, test } from "bun:test";
import { feedPlaybook, releasesPlaybook, type ReleasesState } from "../plugins/feed-watch/src/index.ts";
import { httpJsonWatch } from "../plugins/http-json-watch/src/template.ts";
import { githubSecurityWatch } from "../plugins/github-watch/src/template.ts";
import { parseFeed, rssWatch } from "../plugins/rss-watch/src/index.ts";
import { parseReleases, releaseWatch } from "../plugins/release-watch/src/index.ts";
import { PlaybookAbortError, sdk } from "./sdk-mock.ts";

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

describe("rss-watch", () => {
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
      { id: "Second — post#", title: "Second — post", link: null, publishedAt: null },
    ]);
    const atom = parseFeed(ATOM);
    expect(atom.entries[0]).toEqual({ id: "urn:a1", title: "A1", link: "https://example.org/a1", publishedAt: Date.UTC(2024, 1, 2) });
  });

  test("baseline first, then only new entries", async () => {
    let body = RSS;
    const http = { getText: async () => ({ ok: true, status: 200, text: body }) };
    const params = rssWatch.paramsSchema.parse({ url: "https://example.com/feed.xml" });
    const first = await rssWatch.collect(playbookCtx(params, http) as any, null);
    const baseline = await (rssWatch.render as any)(playbookCtx(params, http) as any, { collected: first.collected, prevState: null } as any);
    expect(baseline.outcome).toBe("deliver");
    expect(baseline.markdown).toContain("feed watch started");
    body = RSS.replace("<item>", "<item><title>Fresh</title><link>https://example.com/3</link><guid>id-3</guid></item><item>");
    const second = await rssWatch.collect(playbookCtx(params, http) as any, baseline.nextState);
    expect(second.collected.fresh.map((e) => e.title)).toEqual(["Fresh"]);
    const report = await (rssWatch.render as any)(playbookCtx(params, http) as any, { collected: second.collected, prevState: baseline.nextState } as any);
    expect(report.markdown).toContain("[Fresh](https://example.com/3)");
    const third = await rssWatch.collect(playbookCtx(params, http) as any, report.nextState);
    expect((await (rssWatch.render as any)(playbookCtx(params, http) as any, { collected: third.collected, prevState: report.nextState } as any)).outcome).toBe("skipped");
  });

  test("a non-feed response aborts without touching the state", async () => {
    const params = rssWatch.paramsSchema.parse({ url: "https://example.com/" });
    await expect(rssWatch.collect(playbookCtx(params, { getText: async () => ({ ok: true, status: 200, text: "<html></html>" }) }) as any, null))
      .rejects.toBeInstanceOf(PlaybookAbortError);
    await expect(rssWatch.collect(playbookCtx(params, { getText: async () => ({ ok: false, status: 503, text: "" }) }) as any, null))
      .rejects.toBeInstanceOf(PlaybookAbortError);
  });
});

describe("release-watch", () => {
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
    const params = releaseWatch.paramsSchema.parse({ repo: "o/r" });
    const first = await releaseWatch.collect(playbookCtx(params, http) as any, null);
    expect(calls[0]).toBe("https://api.github.com/repos/o/r/releases?per_page=20");
    const baseline = await (releaseWatch.render as any)(playbookCtx(params, http) as any, { collected: first.collected, prevState: null } as any);
    expect(baseline.markdown).toContain("release watch started");
    data = [{ id: 4, tag_name: "v2.1.0", name: "Two One", html_url: "https://github.com/o/r/releases/4", body: "- new thing" }, ...data];
    const second = await releaseWatch.collect(playbookCtx(params, http) as any, baseline.nextState);
    const report = await (releaseWatch.render as any)(playbookCtx(params, http) as any, { collected: second.collected, prevState: baseline.nextState } as any);
    expect(report.outcome).toBe("deliver");
    expect(report.markdown).toContain("1 new release");
    expect(report.markdown).toContain("- new thing");
  });

  test("a missing repository aborts", async () => {
    const params = releaseWatch.paramsSchema.parse({ repo: "o/missing" });
    await expect(releaseWatch.collect(playbookCtx(params, { getJson: async () => ({ ok: false, status: 404, data: null }) }) as any, null))
      .rejects.toBeInstanceOf(PlaybookAbortError);
  });
});


test("OP-23 watched values include types and long suffixes", async () => {
  const params = httpJsonWatch.paramsSchema.parse({ url: "https://x.test", watchFields: ["a", "b", "c"] });
  const long = "x".repeat(501);
  let item: object = { id: 1, a: 1, b: long, c: null };
  const ctx = playbookCtx(params, { getJson: async () => ({ ok: true, data: [item] }) });
  const { collected } = await httpJsonWatch.collect(ctx as any, null);
  item = { id: 1, a: "1", b: long + "y" };
  const prev = { version: 1 as const, lastSuccessfulRunAt: null, url: params.url, items: collected.items };
  const legacy = { ...prev, items: { "1": { label: "1", fields: collected.items["1"]!.fields } } };
  const baseline = await httpJsonWatch.collect(ctx as any, legacy);
  expect(baseline.collected.changed[0]?.diffs.map(d => d.field)).toEqual(["c"]);
  const next = await httpJsonWatch.collect(ctx as any, prev);
  expect(next.collected.changed[0]?.diffs.map(d => d.field)).toEqual(["a","b","c"]);
});

test("OP-24 mixed-case legacy alert remains open once", async () => {
  const id = "dependabot:Org/App#1";
  const ctx = {
    ...playbookCtx({ owner: "org", checks: ["dependabot"], excludeRepos: [] }, {}),
    githubReaders: () => ({ github: {
      listOwnedActiveRepos: async () => ({ repos: [{ fullName: "org/app", owner: "org", stars: 1 }] }),
      listDependabotAlerts: async () => ({ ok: true, items: [{ number: 1 }] }),
    } }),
  };
  const { collected } = await githubSecurityWatch.collect(ctx as any, {
    coverageScope: {}, starTracking: { repositories: {} },
    trackedItems: { [id]: { id, repo: "Org/App", kind: "dependabot", status: "open" } },
  } as any);
  expect(collected.newAlerts).toHaveLength(0);
  expect(collected.resolvedAlerts).toHaveLength(0);
  expect(Object.keys(collected.trackedItems)).toEqual([id.toLowerCase()]);
});

test("OP-25 unsupported confirmations remain eligible for review", async () => {
  const candidates = ["confirmed_affected", "confirmed_not_affected"].map((assessment, i) => ({ id: String(i), assessment, repo: "org/app" }));
  const ctx = { params: {}, addGap() {}, analysis: async () => ({ text: JSON.stringify({ assessments: candidates }) }) };
  const result = await githubSecurityWatch.analyze!(ctx as any, { candidates, github: {}, repos: [] } as any, null);
  expect(Object.values(result.assessments).map(a => a.assessment)).toEqual(["insufficient_evidence", "insufficient_evidence"]);
});

for (const book of [releaseWatch, releasesPlaybook]) {
  function releasePages(repo: string, prerelease: boolean) {
    const params = book.paramsSchema.parse({ repo, includePrereleases: false });
    const releases = Array.from({ length: 220 }, (_, id) => ({ id, tag_name: String(id), prerelease }));
    const calls: number[] = [];
    const ctx = playbookCtx(params, { getJson: async (url: string) => {
      const page = Number(new URL(url).searchParams.get("page") ?? 1);
      calls.push(page);
      return { ok: true, data: releases.slice((page - 1) * 20, page * 20) };
    } });
    const baseline = async () => {
      calls.length = 0;
      const { collected, coverageGaps } = await book.collect(ctx as any, null);
      expect(calls).toEqual([1]);
      expect(coverageGaps).toEqual([]);
      const report = await (book.render as any)(ctx, { collected, prevState: null });
      expect(report.outcome).toBe("deliver");
      return book.stateSchema.parse(report.nextState);
    };
    return { params, releases, calls, ctx, baseline };
  }

  test(`OP-26 ${book.id} retries an undelivered stable release behind 25 nightlies`, async () => {
    const { releases, ctx, baseline } = releasePages("retry/" + book.id, true);
    const prevState = await baseline();
    releases.unshift({ id: 220, tag_name: "stable", prerelease: false });
    for (let run = 1; run <= 25; run++) {
      releases.unshift({ id: 220 + run, tag_name: "nightly-" + run, prerelease: true });
      // Delivery fails every time, so the saved baseline stays unchanged.
      const { collected, coverageGaps } = await book.collect(ctx as any, prevState);
      expect(coverageGaps).toEqual([]);
      expect(collected.fresh.map(r => r.tag)).toEqual(["stable"]);
      const report = await (book.render as any)(ctx, { collected, prevState });
      expect(report.outcome).toBe("deliver");
    }
  });

  test(`OP-26 ${book.id} keeps independent skipped boundaries for two jobs on one repo`, async () => {
    const { releases, calls, ctx, baseline } = releasePages("jobs/" + book.id, true);
    const first = await baseline();
    releases.unshift(...releases.splice(200));
    await book.collect(ctx as any, first);
    const second = await baseline();
    await book.collect(ctx as any, second);
    calls.length = 0;
    const { collected, coverageGaps } = await book.collect(ctx as any, first);
    expect(calls).toEqual([1]);
    expect(coverageGaps).toEqual([]);
    expect(collected.fresh).toEqual([]);
  });

  for (const legacy of [false, true]) {
    test(`OP-26 ${book.id} delivers once after ${legacy ? "an empty legacy baseline" : "210 skipped nightlies"}`, async () => {
      const { releases, calls, ctx } = releasePages("o/r", true);
      let prevState: ReleasesState | null = legacy ? { version: 1, repo: "o/r", seen: [] } : null;
      const run = async (outcome: "deliver" | "skipped", fresh: number) => {
        calls.length = 0;
        const { collected, coverageGaps } = await book.collect(ctx as any, prevState);
        const report = await (book.render as any)(ctx, { collected, prevState });
        expect(calls).toEqual([1]);
        expect(coverageGaps).toEqual([]);
        expect(report.outcome).toBe(outcome);
        expect(collected.fresh).toHaveLength(fresh);
        // PlaybookRunner never commits a skipped run.
        if (report.outcome === "deliver" && coverageGaps?.length === 0) prevState = book.stateSchema.parse(report.nextState);
        return prevState;
      };
      if (!legacy) {
        const baseline = await run("deliver", 0);
        for (let id = 220; id < 430; id++) {
          releases.unshift({ id, tag_name: String(id), prerelease: true });
          expect(await run("skipped", 0)).toBe(baseline);
        }
      }
      releases.unshift({ id: 430, tag_name: "stable", prerelease: false });
      const committed = await run("deliver", 1);
      expect(committed?.boundary?.[0]).toBe("430");
      expect(committed?.seen).toEqual(["430"]);
      expect(await run("skipped", 0)).toBe(committed);
    });
  }

  test("OP-26 " + book.id + " baselines one page and reports exhaustion only on later runs", async () => {
    const { params, releases, calls, ctx, baseline } = releasePages("org/app", false);
    const stable = await baseline();
    expect(stable.seen).toHaveLength(20);
    calls.length = 0;
    const exhausted = await book.collect(ctx as any, { ...stable, boundary: ["old"], seen: ["old"] });
    expect(calls).toHaveLength(10);
    expect(exhausted.coverageGaps).toHaveLength(1);

    for (const release of releases) release.prerelease = true;
    const prereleases = await baseline();
    expect(prereleases.seen).toEqual([]);
    calls.length = 0;
    const quiet = await book.collect(ctx as any, prereleases);
    expect(calls).toEqual([1]);
    expect(quiet.coverageGaps).toEqual([]);
    expect(quiet.collected.fresh).toEqual([]);
    const legacy = await book.collect(ctx as any, { version: 1, repo: params.repo, seen: [] });
    expect(legacy.coverageGaps).toEqual([]);
    expect(prereleases.boundary).toEqual(legacy.collected.boundary);
    releases[0]!.prerelease = false;
    releases.unshift(...releases.slice(200));
    calls.length = 0;
    const promoted = await book.collect(ctx as any, prereleases);
    expect(calls).toEqual([1, 2]);
    expect(promoted.coverageGaps).toEqual([]);
    expect(promoted.collected.fresh.map(r => r.id)).toEqual(["0"]);
    ctx.http.getJson = async () => ({ ok: true, data: {} });
    await expect(book.collect(ctx as any, null)).rejects.toThrow();
  });
}

for (const book of [rssWatch, feedPlaybook]) {
  const params = book.paramsSchema.parse({ url: "https://x.test" });
  const feed = (ids: string[]) => "<rss><channel>" + ids.map(id => "<item><guid>" + id + "</guid></item>").join("") + "</channel></rss>";
  const context = (text: string) => playbookCtx(params, { getText: async () => ({ ok: true, text }) }) as any;

  test("OP-27 " + book.id + " migrates clipped GUIDs without re-announcing them", async () => {
    const prefix = "a".repeat(300);
    const digest = (id: string) => sdk.sha256Hex(id).slice(0, 24);
    const prevState = { version: 1 as const, url: params.url, seen: [digest(prefix)] };
    const ctx = context(feed([prefix + "1"]));
    const { collected } = await book.collect(ctx, prevState);
    expect(collected.fresh).toEqual([]);
    const { nextState } = await (book.render as any)(ctx, { collected, prevState });
    expect(nextState.seen).toEqual([digest(prefix + "1")]);
    const next = await book.collect(context(feed([prefix + "1", prefix + "2"])), nextState);
    expect(next.collected.fresh.map(e => e.id)).toEqual([prefix + "2"]);
  });

  test("OP-27 " + book.id + " distinct long GUIDs and repeated entries", async () => {
    const long = "a".repeat(301);
    const ctx = context(feed([long, long, long + "b"]));
    const { collected } = await book.collect(ctx, null);
    const baseline = await (book.render as any)(ctx, { collected, prevState: null });
    expect(collected.entries).toHaveLength(2);
    expect(baseline.nextState.seen).toHaveLength(2);
  });

  test("OP-28 " + book.id + " 501st item stays quiet", async () => {
    const ctx = context(feed(Array.from({ length: 501 }, (_, i) => String(i))));
    const { collected } = await book.collect(ctx, null);
    const baseline = await (book.render as any)(ctx, { collected, prevState: null });
    expect((await book.collect(ctx, baseline.nextState)).collected.fresh).toHaveLength(0);
  });

  test("OP-51 " + book.id + " truncated feeds abort, closed empty feeds work", async () => {
    for (const xml of ["<rss><item></item>", "<feed>", "<rdf:RDF>", "<html><rss/></html>", "<rss><channel></rss>"]) {
      await expect(book.collect(context(xml), null)).rejects.toThrow();
    }
    expect((await book.collect(context("<feed></feed>"), null)).collected.entries).toHaveLength(0);
  });
}
