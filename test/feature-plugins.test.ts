import { describe, expect, test } from "bun:test";
import { feedPlaybook, releasesPlaybook, type ReleasesState } from "../plugins/feed-watch/src/index.ts";
import { httpJsonWatch } from "../plugins/http-json-watch/src/template.ts";
import { githubSecurityWatch } from "../plugins/github-watch/src/template.ts";
import { sdk } from "./sdk-mock.ts";

function playbookCtx(params: Record<string, unknown>, http: Record<string, unknown>) {
  return { params, http, signal: new AbortController().signal, now: Date.UTC(2026, 0, 1), timeZone: "UTC" };
}

test("P2-HTTP-JSON-01 duplicate ids abort before a baseline can be committed", async () => {
  const params = httpJsonWatch.paramsSchema.parse({ url: "https://x.test", idField: "id" });
  const ctx = playbookCtx(params, { getJson: async () => ({ ok: true, data: [{ id: "same", value: 1 }, { id: "same", value: 2 }] }) });
  await expect(httpJsonWatch.collect(ctx as any, null)).rejects.toThrow(/duplicate id/);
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

describe("GitHub releases", () => {
  const book = releasesPlaybook;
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
});

describe("RSS and Atom", () => {
  const book = feedPlaybook;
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
});
