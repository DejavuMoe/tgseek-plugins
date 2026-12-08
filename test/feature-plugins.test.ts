import { describe, expect, test } from "bun:test";
import chatNotes from "../plugins/chat-notes/src/index.ts";
import webToolkit from "../plugins/web-toolkit/src/index.ts";
import { parseFeed, rssWatch } from "../plugins/rss-watch/src/index.ts";
import { parseReleases, releaseWatch } from "../plugins/release-watch/src/index.ts";
import { PlaybookAbortError, PluginToolError } from "./sdk-mock.ts";

function tools(plugin: any, config: Record<string, unknown> = {}) {
  const out = new Map<string, any>();
  plugin.setup({ id: plugin.id, config, timeZone: "UTC", log: { debug() {}, info() {}, warn() {}, error() {} }, tool: (t: any) => out.set(t.name, t), playbook() {}, channel() {} });
  return out;
}

function memoryStorage() {
  const map = new Map<string, unknown>();
  return {
    get: (k: string) => structuredClone(map.get(k)),
    set: (k: string, v: unknown) => void map.set(k, structuredClone(v)),
    delete: (k: string) => map.delete(k),
    keys: () => [...map.keys()],
  };
}

describe("chat-notes", () => {
  test("add, list (newest first), cap and clear", async () => {
    const t = tools(chatNotes, { maxNotes: 2 });
    const ctx = { storage: memoryStorage(), caller: { name: "Ann" }, chat: { scopeKey: "inst1:chat:1" } };
    for (const text of ["a", "b", "c"]) await t.get("notes_add").execute(t.get("notes_add").schema.parse({ text }), ctx);
    const listed = await t.get("notes_list").execute(t.get("notes_list").schema.parse({}), ctx);
    expect(listed.total).toBe(2);
    expect(listed.notes.map((n: any) => n.text)).toEqual(["c", "b"]);
    expect(await t.get("notes_clear").execute({ confirm: true }, ctx)).toEqual({ cleared: true });
    await expect(t.get("notes_clear").execute({ confirm: true }, ctx)).rejects.toBeInstanceOf(PluginToolError);
    expect(t.get("notes_clear").anyOf).toEqual(["mod"]);
  });
});

describe("web-toolkit", () => {
  test("json_extract and timezone_format", async () => {
    const t = tools(webToolkit);
    expect(await t.get("json_extract").execute({ json: '{"a":{"b":[1,{"c":2}]}}', path: "a.b.1.c" })).toEqual({ found: true, value: 2 });
    expect(await t.get("json_extract").execute({ json: '{"a":1}', path: "a.__proto__" })).toEqual({ found: false });
    expect(await t.get("timezone_format").execute({ timestamp: 0, timeZone: "Asia/Shanghai" })).toBe("1970-01-01 08:00:00");
    expect(t.get("timezone_format").schema.safeParse({ timestamp: 0, timeZone: "Mars/Base" }).success).toBe(false);
  });
});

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
