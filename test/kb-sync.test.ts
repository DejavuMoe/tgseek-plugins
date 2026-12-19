/**
 * `kb-sync`: the three knowledge-base importers against a scripted read-only
 * HTTP client, with the core's side of a run (`src/kb/sync.ts`) replayed here:
 * the path rule, the hash it keeps per document, and what it removes when a
 * run says its list was complete.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import plugin, {
  contentHash,
  decodeBlob,
  docPath,
  githubImporter,
  isHtmlResponse,
  looksLikeHtml,
  notionImporter,
  notionPageId,
  parseSitemap,
  renderBlocks,
  richText,
  webDocPath,
  webImporter,
} from "../plugins/kb-sync/src/index.ts";
import { ConnectorTooLargeError } from "./sdk-mock.ts";

// ---------------------------------------------------------------- the core's side, copied from src/kb/sync.ts

/** `sourceDocPath` of the core: null when the core would skip the document for its path. */
function coreDocPath(raw: string): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 400) return null;
  const parts = raw.replace(/\\/g, "/").split("/").filter((part) => part !== "" && part !== ".");
  if (parts.length === 0 || parts.length > 6 || parts.includes("..")) return null;
  const clean: string[] = [];
  for (const [i, part] of parts.entries()) {
    const last = i === parts.length - 1;
    const stem = last ? part.replace(/\.(md|markdown|html?|txt)$/i, "") : part;
    const segment = Array.from(stem.normalize("NFC").replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^[-.]+|[-.]+$/g, "")).slice(0, 80).join("");
    if (!segment) return null;
    clean.push(last ? `${segment}.md` : segment);
  }
  return `sources/test/${clean.join("/")}`;
}

/** What the core hands back in `ctx.previous` for a delivered document: the SHA-256 of its content. */
function coreHash(doc: { content: string }): string {
  return createHash("sha256").update(doc.content).digest("hex");
}

interface Result {
  documents: Array<{ path: string; content: string; format?: string; title?: string; sourceUrl?: string }>;
  unchanged?: string[];
  complete: boolean;
}

/** What the core keeps after a run: `previous` of the next one. */
function commit(previous: ReadonlyMap<string, string>, result: Result): Map<string, string> {
  const next = new Map(previous);
  const seen = new Set<string>();
  for (const doc of result.documents) {
    expect(coreDocPath(doc.path)).not.toBeNull();
    seen.add(doc.path);
    next.set(doc.path, coreHash(doc));
  }
  for (const path of result.unchanged ?? []) if (previous.has(path)) seen.add(path);
  if (result.complete) for (const path of previous.keys()) if (!seen.has(path)) next.delete(path);
  return next;
}

// ---------------------------------------------------------------- scripted HTTP

type Answer = { status?: number; body?: unknown; text?: string; headers?: Record<string, string>; finalUrl?: string } | Error;

interface Call {
  kind: "text" | "json";
  url: string;
  headers: Record<string, string>;
  auth?: { secret: string; header?: string; scheme?: string };
  /** What the core would send after resolving the vault secret. */
  authorization?: string;
}

const TOKENS = { gh: "ghp_SECRETvalue123", notion: "ntn_SECRETvalue456" };

function fake(route: (url: URL, call: Call) => Answer | undefined) {
  const calls: Call[] = [];
  const logs: string[] = [];
  const kv = new Map<string, unknown>();
  const controller = new AbortController();
  const answer = async (kind: Call["kind"], url: string, options: any = {}) => {
    const call: Call = { kind, url, headers: { ...(options.headers ?? {}) }, ...(options.auth ? { auth: options.auth } : {}) };
    if (options.auth) {
      const token = (TOKENS as Record<string, string>)[options.auth.secret];
      if (token === undefined) throw new Error("the secret is not released to plugin:kb-sync");
      call.authorization = `${options.auth.scheme ?? "Bearer"} ${token}`;
    }
    calls.push(call);
    const a = route(new URL(url), call) ?? { status: 404, body: { message: "Not Found" } };
    if (a instanceof Error) throw a;
    return a;
  };
  const http = {
    async getText(url: string, options: any = {}) {
      const a = (await answer("text", url, options)) as Exclude<Answer, Error>;
      const text = a.text ?? JSON.stringify(a.body ?? "");
      const status = a.status ?? 200;
      if (status < 300 && text.length > (options.maxBytes ?? 4_000_000)) throw new ConnectorTooLargeError(`The response is larger than the ${options.maxBytes}-byte limit`);
      return { status, ok: status >= 200 && status < 300, url: a.finalUrl ?? url, headers: new Headers(a.headers ?? {}), text };
    },
    async getJson(url: string, options: any = {}) {
      const a = (await answer("json", url, options)) as Exclude<Answer, Error>;
      const status = a.status ?? 200;
      if (status < 300 && (a.text ?? JSON.stringify(a.body ?? null)).length > (options.maxBytes ?? 4_000_000)) throw new ConnectorTooLargeError("too large");
      const rawText = a.text ?? JSON.stringify(a.body ?? null);
      let data: unknown = null;
      try {
        data = JSON.parse(rawText);
      } catch {
        if (status < 300) throw new Error("The response is not valid JSON");
      }
      return { status, ok: status >= 200 && status < 300, url: a.finalUrl ?? url, headers: new Headers(a.headers ?? {}), data, rawText };
    },
    head: async () => { throw new Error("not used"); },
    graphql: async () => { throw new Error("not used"); },
  };
  const log = (level: string) => (msg: string, fields?: unknown) => void logs.push(`${level} ${msg} ${JSON.stringify(fields ?? {})}`);
  const ctx = (previous: ReadonlyMap<string, string> = new Map()) => ({
    http: http as any,
    signal: controller.signal,
    storage: {
      get: (key: string) => (kv.has(key) ? structuredClone(kv.get(key)) : undefined),
      set: (key: string, value: unknown) => void kv.set(key, structuredClone(value)),
      delete: (key: string) => kv.delete(key),
      keys: (prefix = "") => [...kv.keys()].filter((k) => k.startsWith(prefix)).sort(),
    } as any,
    previous,
    log: { debug: log("debug"), info: log("info"), warn: log("warn"), error: log("error") },
  });
  return { calls, logs, kv, ctx, abort: () => controller.abort(new Error("stopped")), reset: () => void calls.splice(0) };
}

/** No token value may appear in a request address, a log line or a document. */
function expectNoTokenLeak(f: ReturnType<typeof fake>, results: Result[]) {
  for (const token of Object.values(TOKENS)) {
    for (const call of f.calls) expect(call.url).not.toContain(token);
    for (const line of f.logs) expect(line).not.toContain(token);
    for (const result of results) expect(JSON.stringify(result)).not.toContain(token);
  }
}

const html = (title: string, body: string) => `<!DOCTYPE html><html><head><title>${title}</title></head><body>${body}</body></html>`;

// ---------------------------------------------------------------- plugin

describe("kb-sync plugin", () => {
  test("offers three importers through provider:kb-import", () => {
    const provided: Array<{ kind: string; importer: any }> = [];
    (plugin as any).setup({ provide: (kind: string, importer: unknown) => provided.push({ kind, importer }) });
    expect(provided.map((p) => `${p.kind}:${p.importer.id}`)).toEqual(["kb-importer:web", "kb-importer:github", "kb-importer:notion"]);
    for (const { importer } of provided) {
      expect(importer.name.length).toBeGreaterThan(0);
      expect(typeof importer.sourceSchema.safeParse).toBe("function");
    }
    expect((plugin as any).permissions).toEqual({
      network: ["*"],
      secrets: ["github_token", "notion_token"],
      storage: ["plugin"],
      automation: ["provider:kb-import"],
    });
  });

  test("a document is unchanged when previous holds the SHA-256 of its content, whatever its title or address", async () => {
    expect(contentHash("body")).toBe(coreHash({ content: "body" }));
    const f = fake(() => ({ text: html("New title", "same body") }));
    const source = webImporter().sourceSchema.parse({ pages: ["https://docs.example.com/a"] });
    const previous = new Map([["docs.example.com/a", contentHash(html("New title", "same body"))]]);
    expect(await webImporter().fetch(source, f.ctx(previous))).toEqual({ documents: [], unchanged: ["docs.example.com/a"], complete: true });
  });

  test("document paths always satisfy the core's path rule", () => {
    expect(docPath(["guide", "install.md"])).toBe("guide/install.md");
    expect(docPath(["a b", "%E4%BD%A0%E5%A5%BD", "c?d.md"])).toBe("a-b/你好/c-d.md");
    expect(docPath(["..", "..."])).toBeNull();
    const deep = docPath(["1", "2", "3", "4", "5", "6", "7", "8.md"])!;
    expect(deep).toBe("1/2/3/4/5/6-7-8.md");
    const long = docPath(Array.from({ length: 6 }, () => "x".repeat(200)))!;
    for (const path of [deep, long, docPath(["readme.md"])!, docPath([".hidden.md"])!]) expect(coreDocPath(path)).not.toBeNull();
  });
});

// ---------------------------------------------------------------- web

describe("kb-sync: web", () => {
  const importer = webImporter();
  const SITEMAP_INDEX = `<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
    <sitemap><loc>https://docs.example.com/sitemap-docs.xml</loc></sitemap>
    <sitemap><loc>https://evil.example.net/sitemap.xml</loc></sitemap>
  </sitemapindex>`;
  const sitemap = (paths: string[]) => `<?xml version="1.0"?><urlset>${paths.map((p) => `<url><loc>${p}</loc></url>`).join("")}</urlset>`;

  function site(pages: Record<string, Answer>, docsMap = ["https://docs.example.com/docs/a", "https://docs.example.com/docs/b?x=1&amp;y=2", "https://docs.example.com/blog/c", "https://other.example.org/docs/d"]) {
    return fake((url) => {
      if (url.href === "https://docs.example.com/sitemap.xml") return { text: SITEMAP_INDEX };
      if (url.href === "https://docs.example.com/sitemap-docs.xml") return { text: sitemap(docsMap) };
      return pages[url.href];
    });
  }

  test("parses sitemaps and sitemap indexes", () => {
    expect(parseSitemap(SITEMAP_INDEX)).toEqual({ index: true, complete: true, locations: ["https://docs.example.com/sitemap-docs.xml", "https://evil.example.net/sitemap.xml"] });
    expect(parseSitemap("<urlset><url><loc><![CDATA[ https://a.example/x?a=1&b=2 ]]></loc></url><url><loc>https://a.example/y?a=1&amp;b=2</loc></url></urlset>"))
      .toEqual({ index: false, complete: true, locations: ["https://a.example/x?a=1&b=2", "https://a.example/y?a=1&b=2"] });
    expect(parseSitemap("<!DOCTYPE urlset [<!ELEMENT urlset ANY>]><urlset/>").complete).toBe(true);
    expect(() => parseSitemap("<urlset><url><loc>bad</loc></url><sitemap><loc>https://x.test</loc></sitemap></urlset>")).toThrow();
  });

  test("invalid locations leave valid pages refreshable without pruning", async () => {
    const a = "https://docs.example.com/a", b = "https://docs.example.com/b";
    const source = importer.sourceSchema.parse({ sitemap: "https://docs.example.com/sitemap.xml" });
    for (const bad of ["https://docs.example.com/a b", "ftp://docs.example.com/file"]) {
      const f = site({ [a]: { text: "<html>A</html>" }, [b]: { text: "<html>B</html>" } }, [a, bad, b]);
      const previous = new Map([["docs.example.com/old", "keep"]]);
      const result = await importer.fetch(source, f.ctx(previous));
      expect(result.complete).toBe(false);
      expect(result.documents.map(d => d.sourceUrl)).toEqual([a, b]);
      expect(commit(previous, result).get("docs.example.com/old")).toBe("keep");
    }
  });

  test("sitemap rotation remains stable when entries change order", async () => {
    const urls = ["https://docs.example.com/b", "https://docs.example.com/a"];
    const f = site(Object.fromEntries(urls.map(url => [url, { text: "<html>ok</html>" }])), urls);
    const source = importer.sourceSchema.parse({ sitemap: "https://docs.example.com/sitemap.xml", maxPages: 1 });
    expect((await importer.fetch(source, f.ctx())).documents[0]?.path).toBe("docs.example.com/a");
    urls.reverse();
    expect((await importer.fetch(source, f.ctx())).documents[0]?.path).toBe("docs.example.com/b");
  });

  test("page paths are stable, unique per address and accepted by the core", () => {
    const path = (address: string) => webDocPath(new URL(address))!;
    expect(path("https://docs.example.com/")).toBe("docs.example.com/index");
    expect(path("https://docs.example.com/guide/")).toBe("docs.example.com/guide/index");
    expect(path("https://docs.example.com/guide/install.html")).toBe("docs.example.com/guide/install");
    expect(path("http://docs.example.com:8080/a")).toBe("docs.example.com-8080/a");
    expect(path("https://docs.example.com/a?x=1")).not.toBe(path("https://docs.example.com/a?x=2"));
    expect(path("https://docs.example.com/a?x=1")).toBe(path("https://docs.example.com/a?x=1"));
    expect(path("https://docs.example.com/a/b/c/d/e/f/g/h")).toBe("docs.example.com/a/b/c/d/e-f-g-h");
    for (const address of ["https://docs.example.com/", "https://docs.example.com/a/b/c/d/e/f/g/h", "https://docs.example.com/%E6%96%87%E6%A1%A3/x"]) {
      expect(coreDocPath(path(address))).not.toBeNull();
    }
  });

  test("decides HTML by content-type, and sniffs only without one", () => {
    expect(isHtmlResponse(new Headers({ "content-type": "text/html; charset=utf-8" }), "Hello")).toBe(true);
    expect(isHtmlResponse(new Headers({ "content-type": "application/xhtml+xml" }), "")).toBe(true);
    expect(isHtmlResponse(new Headers({ "content-type": "application/json" }), "<!doctype html><html>")).toBe(false);
    expect(isHtmlResponse(new Headers({ "content-type": "text/plain" }), "<html><body>x</body></html>")).toBe(false);
    expect(isHtmlResponse(new Headers(), "<!doctype html><p>x")).toBe(true);
    expect(isHtmlResponse(new Headers(), '{"a":1}')).toBe(false);
  });

  test("tells HTML from other responses", () => {
    expect(looksLikeHtml("﻿  <!doctype html><p>x")).toBe(true);
    expect(looksLikeHtml('<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml">')).toBe(true);
    expect(looksLikeHtml('{"a":1}')).toBe(false);
    expect(looksLikeHtml("%PDF-1.7")).toBe(false);
  });

  test("first run: pages and the sitemap, limited to the entered hosts and the path prefix", async () => {
    const f = site({
      "https://docs.example.com/start": { text: html("Start &amp; more", "<p>start</p>") },
      "https://docs.example.com/docs/a": { text: html("A", "<p>a</p>") },
      "https://docs.example.com/docs/b?x=1&y=2": { text: html("B", "<p>b</p>") },
    });
    const source = importer.sourceSchema.parse({ pages: ["https://docs.example.com/start#top"], sitemap: "https://docs.example.com/sitemap.xml", pathPrefix: "/docs/" });
    const result = await importer.fetch(source, f.ctx());
    expect(result.complete).toBe(true);
    expect(result.documents.map((d) => [d.path, d.title, d.format, d.sourceUrl])).toEqual([
      ["docs.example.com/docs/a", "A", "html", "https://docs.example.com/docs/a"],
      [webDocPath(new URL("https://docs.example.com/docs/b?x=1&y=2"))!, "B", "html", "https://docs.example.com/docs/b?x=1&y=2"],
      ["docs.example.com/start", "Start & more", "html", "https://docs.example.com/start"],
    ]);
    // Never requested: the foreign child sitemap, the foreign page, the page outside the prefix.
    const hosts = new Set(f.calls.map((c) => new URL(c.url).host));
    expect([...hosts]).toEqual(["docs.example.com"]);
    expect(f.calls.some((c) => c.url.includes("/blog/"))).toBe(false);
    expect(f.calls.every((c) => c.kind === "text")).toBe(true);
  });

  test("an unchanged page is reported as unchanged; a removed page is dropped by a complete run", async () => {
    const pages: Record<string, Answer> = {
      "https://docs.example.com/docs/a": { text: html("A", "a") },
      "https://docs.example.com/docs/b": { text: html("B", "b") },
    };
    let map = ["https://docs.example.com/docs/a", "https://docs.example.com/docs/b"];
    const f = fake((url) => (url.href === "https://docs.example.com/sitemap.xml" ? { text: sitemap(map) } : pages[url.href]));
    const source = importer.sourceSchema.parse({ sitemap: "https://docs.example.com/sitemap.xml" });
    const first = await importer.fetch(source, f.ctx());
    let previous = commit(new Map(), first);
    expect([...previous.keys()]).toEqual(["docs.example.com/docs/a", "docs.example.com/docs/b"]);

    const second = await importer.fetch(source, f.ctx(previous));
    expect(second).toEqual({ documents: [], unchanged: ["docs.example.com/docs/a", "docs.example.com/docs/b"], complete: true });
    previous = commit(previous, second);

    pages["https://docs.example.com/docs/a"] = { text: html("A", "a, edited") };
    map = ["https://docs.example.com/docs/a"];
    const third = await importer.fetch(source, f.ctx(previous));
    expect(third.complete).toBe(true);
    expect(third.documents.map((d) => d.path)).toEqual(["docs.example.com/docs/a"]);
    previous = commit(previous, third);
    expect([...previous.keys()]).toEqual(["docs.example.com/docs/a"]);
  });

  test("404 means gone; a failing page or sitemap makes the run incomplete", async () => {
    const f = fake((url) => ({
      "https://docs.example.com/ok": { text: html("Ok", "ok") },
      "https://docs.example.com/gone": { status: 404, text: "" },
      "https://docs.example.com/broken": { status: 503, text: "" },
      "https://docs.example.com/down": new Error("connection reset"),
    } as Record<string, Answer>)[url.href]);
    const gone = await importer.fetch(importer.sourceSchema.parse({ pages: ["https://docs.example.com/ok", "https://docs.example.com/gone"] }), f.ctx());
    expect(gone.complete).toBe(true);
    expect(gone.documents.map((d) => d.path)).toEqual(["docs.example.com/ok"]);
    for (const bad of ["https://docs.example.com/broken", "https://docs.example.com/down"]) {
      const result = await importer.fetch(importer.sourceSchema.parse({ pages: ["https://docs.example.com/ok", bad] }), f.ctx());
      expect({ bad, complete: result.complete, docs: result.documents.length }).toEqual({ bad, complete: false, docs: 1 });
    }
    const noMap = await importer.fetch(importer.sourceSchema.parse({ pages: ["https://docs.example.com/ok"], sitemap: "https://docs.example.com/missing.xml" }), f.ctx());
    expect(noMap.complete).toBe(false);
    expect(f.logs.some((line) => line.startsWith("warn web: sitemap not read"))).toBe(true);
  });

  test("non-HTML responses and redirects to another host are skipped, not failures", async () => {
    const f = fake((url) => ({
      "https://docs.example.com/data.json": { text: '{"a":1}' },
      "https://docs.example.com/moved": { text: html("Elsewhere", "x"), finalUrl: "https://elsewhere.example.net/moved" },
      "https://docs.example.com/ok": { text: html("Ok", "ok") },
    } as Record<string, Answer>)[url.href]);
    const result = await importer.fetch(importer.sourceSchema.parse({ pages: ["https://docs.example.com/data.json", "https://docs.example.com/moved", "https://docs.example.com/ok"] }), f.ctx());
    expect(result.complete).toBe(true);
    expect(result.documents.map((d) => d.path)).toEqual(["docs.example.com/ok"]);
  });

  test("pages are taken or skipped by their content-type", async () => {
    const f = fake((url) => ({
      "https://docs.example.com/typed": { text: "Plain words, no tags", headers: { "content-type": "text/html; charset=utf-8" } },
      "https://docs.example.com/api": { text: html("Looks like HTML", "x"), headers: { "content-type": "application/json" } },
    } as Record<string, Answer>)[url.href]);
    const result = await webImporter().fetch(webImporter().sourceSchema.parse({ pages: ["https://docs.example.com/typed", "https://docs.example.com/api"] }), f.ctx());
    expect(result.documents.map((d) => d.path)).toEqual(["docs.example.com/typed"]);
    expect(result.complete).toBe(true);
  });

  test("conditional requests: an unchanged page answers 304 and is not downloaded", async () => {
    let body = html("A", "a");
    const seen: Array<Record<string, string>> = [];
    const f = fake((url, call) => {
      if (url.href !== "https://docs.example.com/a") return undefined;
      seen.push(call.headers);
      const etag = `"${createHash("sha256").update(body).digest("hex").slice(0, 8)}"`;
      if (call.headers["if-none-match"] === etag) return { status: 304, text: "" };
      return { text: body, headers: { "content-type": "text/html", etag, "last-modified": "Mon, 01 Jan 2024 00:00:00 GMT" } };
    });
    const source = importer.sourceSchema.parse({ pages: ["https://docs.example.com/a"] });
    const first = await importer.fetch(source, f.ctx());
    expect(first.documents).toHaveLength(1);
    expect(seen[0]!["if-none-match"]).toBeUndefined();
    let previous = commit(new Map(), first);

    const second = await importer.fetch(source, f.ctx(previous));
    expect(second).toEqual({ documents: [], unchanged: ["docs.example.com/a"], complete: true });
    expect(seen[1]!["if-none-match"]).toMatch(/^"[0-9a-f]{8}"$/);
    expect(seen[1]!["if-modified-since"]).toBe("Mon, 01 Jan 2024 00:00:00 GMT");
    previous = commit(previous, second);

    body = html("A", "a, edited");
    const third = await importer.fetch(source, f.ctx(previous));
    expect(third.documents.map((d) => d.content)).toEqual([body]);
  });

  test("validators are not sent for a delivery the core does not hold, and an unasked 304 is fetched again in full", async () => {
    const calls: Array<Record<string, string>> = [];
    let unasked304 = 0;
    const f = fake((url, call) => {
      calls.push(call.headers);
      if (unasked304 > 0) {
        unasked304--;
        return { status: 304, text: "" };
      }
      return { text: html("A", "a"), headers: { "content-type": "text/html", etag: '"v1"' } };
    });
    const source = importer.sourceSchema.parse({ pages: ["https://docs.example.com/a"] });
    await importer.fetch(source, f.ctx());
    // The core never committed that run: no `If-None-Match`, a full download.
    const again = await importer.fetch(source, f.ctx(new Map()));
    expect(calls[1]!["if-none-match"]).toBeUndefined();
    expect(again.documents).toHaveLength(1);
    // A server that answers 304 without being asked: the page is read again without validators.
    calls.length = 0;
    unasked304 = 1;
    const odd = await importer.fetch(source, f.ctx(new Map([["docs.example.com/a", "an older delivery"]])));
    expect(calls).toHaveLength(2);
    expect(calls[0]!["if-none-match"]).toBeUndefined();
    expect(calls[1]!["if-none-match"]).toBeUndefined();
    expect(odd.documents).toHaveLength(1);
    expect(odd.complete).toBe(true);
  });

  test("an oversized page is skipped without making the run incomplete; a copy the knowledge base has stays", async () => {
    const big = html("Big", "x".repeat(3 * 1024 * 1024));
    const f = fake((url) => ({
      "https://docs.example.com/big": { text: big, headers: { "content-type": "text/html" } },
      "https://docs.example.com/ok": { text: html("Ok", "ok"), headers: { "content-type": "text/html" } },
    } as Record<string, Answer>)[url.href]);
    const source = importer.sourceSchema.parse({ pages: ["https://docs.example.com/big", "https://docs.example.com/ok"] });
    const fresh = await importer.fetch(source, f.ctx());
    expect(fresh.complete).toBe(true);
    expect(fresh.documents.map((d) => d.path)).toEqual(["docs.example.com/ok"]);
    expect(fresh.unchanged).toEqual([]);
    const held = new Map([["docs.example.com/big", "hash of an earlier, smaller copy"]]);
    const kept = await importer.fetch(source, f.ctx(held));
    expect(kept.complete).toBe(true);
    expect(kept.unchanged).toEqual(["docs.example.com/big"]);
    expect(commit(held, kept).has("docs.example.com/big")).toBe(true);
    const lines = f.logs.filter((line) => line.includes("larger than the cap"));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('"maxBytes":2097152');
    expect(lines[0]).not.toContain("xxxx");
  });

  test("the page cap leaves the rest for later and keeps the run incomplete", async () => {
    const pages = Object.fromEntries(["a", "b", "c"].map((p) => [`https://docs.example.com/${p}`, { text: html(p, p) }]));
    const f = fake((url) => pages[url.href]);
    const result = await importer.fetch(importer.sourceSchema.parse({ pages: Object.keys(pages), maxPages: 2 }), f.ctx());
    expect(result.complete).toBe(false);
    expect(result.documents.map((d) => d.path)).toEqual(["docs.example.com/a", "docs.example.com/b"]);
    expect(f.calls).toHaveLength(2);
    expect(importer.sourceSchema.safeParse({ pages: ["https://a.example/"], maxPages: 501 }).success).toBe(false);
    expect(importer.sourceSchema.safeParse({ pages: [] }).success).toBe(false);
    expect(importer.sourceSchema.safeParse({ pages: ["ftp://a.example/"] }).success).toBe(false);
  });

  test("a stopped run is incomplete", async () => {
    const f = fake(() => ({ text: html("x", "x") }));
    f.abort();
    const result = await importer.fetch(importer.sourceSchema.parse({ pages: ["https://docs.example.com/a"] }), f.ctx());
    expect(result.complete).toBe(false);
  });
});

// ---------------------------------------------------------------- GitHub

describe("kb-sync: github", () => {
  const importer = githubImporter();
  const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

  function repo(initial: Record<string, { text: string; sha: string; size?: number }>) {
    const files: Record<string, { text: string; sha: string; size?: number }> = { "README.md": { text: "# Readme", sha: "r1" }, ...initial };
    const extra: Array<Record<string, unknown>> = [
      { path: "docs", type: "tree", sha: "t1" },
      { path: "docs/logo.png", type: "blob", sha: "p1", size: 10 },
      { path: "docs/link.md", type: "blob", mode: "120000", sha: "l1", size: 10 },
      { path: "docs/vendor", type: "commit", sha: "c1" },
      { path: "docs/huge.md", type: "blob", sha: "h1", size: 5 * 1024 * 1024 },
    ];
    let truncated = false;
    let blobAnswer: ((sha: string) => Answer | undefined) | undefined;
    const f = fake((url) => {
      if (url.pathname === "/repos/o/r") return { body: { default_branch: "main" } };
      if (url.pathname === "/repos/o/r/git/trees/main") {
        expect(url.searchParams.get("recursive")).toBe("1");
        return {
          body: {
            sha: "tree",
            truncated,
            tree: [...extra, ...Object.entries(files).map(([path, file]) => ({ path, type: "blob", mode: "100644", sha: file.sha, size: file.size ?? file.text.length }))],
          },
        };
      }
      const blob = /^\/repos\/o\/r\/git\/blobs\/(\w+)$/.exec(url.pathname)?.[1];
      if (blob) {
        const custom = blobAnswer?.(blob);
        if (custom) return custom;
        const file = Object.values(files).find((entry) => entry.sha === blob);
        return file ? { body: { sha: blob, encoding: "base64", content: b64(file.text).replace(/(.{60})/g, "$1\n") } } : undefined;
      }
      return undefined;
    });
    return {
      f,
      files,
      setTruncated: (value: boolean) => void (truncated = value),
      onBlob: (fn: typeof blobAnswer) => void (blobAnswer = fn),
      blobCalls: () => f.calls.filter((c) => c.url.includes("/git/blobs/")).map((c) => c.url.split("/").pop()),
    };
  }

  const base = {
    "docs/index.md": { text: "# Docs\n", sha: "a1" },
    "docs/guide/install.mdx": { text: "Install it.", sha: "b1" },
    "docs/notes.txt": { text: "plain notes", sha: "c2" },
  };

  test("decodes base64 blobs and refuses binary ones", () => {
    expect(decodeBlob(b64("﻿hé\nllo"))).toBe("hé\nllo");
    expect(decodeBlob(Buffer.from([0x89, 0x50, 0x00, 0x01]).toString("base64"))).toBeNull();
  });

  test("first run: the folder's text files, through the default branch and the git tree", async () => {
    const { f, blobCalls } = repo(base);
    const source = importer.sourceSchema.parse({ repo: "o/r", tokenSecret: "gh" });
    const result = await importer.fetch(source, f.ctx());
    expect(result.complete).toBe(true);
    expect(result.documents).toEqual([
      { path: "guide/install.mdx", content: "Install it.", format: "markdown", sourceUrl: "https://github.com/o/r/blob/main/docs/guide/install.mdx" },
      { path: "index.md", content: "# Docs\n", format: "markdown", sourceUrl: "https://github.com/o/r/blob/main/docs/index.md" },
      { path: "notes.txt", content: "plain notes", format: "text", sourceUrl: "https://github.com/o/r/blob/main/docs/notes.txt" },
    ]);
    expect(blobCalls().sort()).toEqual(["a1", "b1", "c2"]);
    // GET only, every request with the vault secret attached by name and the API version header.
    for (const call of f.calls) {
      expect(call.kind).toBe("json");
      expect(new URL(call.url).host).toBe("api.github.com");
      expect(call.auth).toEqual({ secret: "gh" });
      expect(call.headers["x-github-api-version"]).toBe("2022-11-28");
    }
    expect(f.calls[0]!.authorization).toBe(`Bearer ${TOKENS.gh}`);
    expectNoTokenLeak(f, [result]);
  });

  test("without a token no credential is attached", async () => {
    const { f } = repo(base);
    await importer.fetch(importer.sourceSchema.parse({ repo: "o/r" }), f.ctx());
    expect(f.calls.every((c) => c.auth === undefined)).toBe(true);
  });

  test("an unchanged repository costs the repository and the tree request only", async () => {
    const { f, files, blobCalls } = repo(base);
    const source = importer.sourceSchema.parse({ repo: "o/r" });
    let previous = commit(new Map(), await importer.fetch(source, f.ctx()));
    f.reset();
    const second = await importer.fetch(source, f.ctx(previous));
    expect(second).toEqual({ documents: [], unchanged: ["guide/install.mdx", "index.md", "notes.txt"], complete: true });
    expect(f.calls.map((c) => new URL(c.url).pathname)).toEqual(["/repos/o/r", "/repos/o/r/git/trees/main"]);
    previous = commit(previous, second);

    // One file changes: only its blob is downloaded.
    files["docs/index.md"] = { text: "# Docs v2\n", sha: "a2" };
    f.reset();
    const third = await importer.fetch(source, f.ctx(previous));
    expect(blobCalls()).toEqual(["a2"]);
    expect(third.documents.map((d) => d.content)).toEqual(["# Docs v2\n"]);
    expect(third.unchanged).toEqual(["guide/install.mdx", "notes.txt"]);
  });

  test("a stored blob SHA is trusted only while the core still holds that delivery", async () => {
    const { f, blobCalls } = repo(base);
    const source = importer.sourceSchema.parse({ repo: "o/r" });
    await importer.fetch(source, f.ctx());
    f.reset();
    // The core never committed the first run (for example it timed out while indexing): download again.
    const again = await importer.fetch(source, f.ctx(new Map()));
    expect(blobCalls().sort()).toEqual(["a1", "b1", "c2"]);
    expect(again.documents).toHaveLength(3);
  });

  test("a removed file is dropped by a complete run, and leaves the plugin's storage", async () => {
    const { f, files } = repo(base);
    const source = importer.sourceSchema.parse({ repo: "o/r" });
    let previous = commit(new Map(), await importer.fetch(source, f.ctx()));
    expect(f.kv.size).toBe(3);
    delete files["docs/notes.txt"];
    const result = await importer.fetch(source, f.ctx(previous));
    expect(result.complete).toBe(true);
    previous = commit(previous, result);
    expect([...previous.keys()].sort()).toEqual(["guide/install.mdx", "index.md"]);
    expect(f.kv.size).toBe(2);
  });

  test("a failing file or a truncated tree makes the run incomplete", async () => {
    const { f, onBlob, setTruncated } = repo(base);
    const source = importer.sourceSchema.parse({ repo: "o/r" });
    onBlob((sha) => (sha === "b1" ? { status: 502, body: { message: "Bad gateway" } } : undefined));
    const failing = await importer.fetch(source, f.ctx());
    expect(failing.complete).toBe(false);
    expect(failing.documents.map((d) => d.path)).toEqual(["index.md", "notes.txt"]);
    onBlob(undefined);
    setTruncated(true);
    const truncated = await importer.fetch(source, f.ctx());
    expect(truncated.complete).toBe(false);
  });

  test("a rate limit stops the downloads and keeps the rest for the next run", async () => {
    const { f, onBlob, blobCalls } = repo(Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`docs/f${String(i).padStart(2, "0")}.md`, { text: `file ${i}`, sha: `s${i}` }])));
    onBlob(() => ({ status: 403, body: { message: "API rate limit exceeded" }, headers: { "x-ratelimit-remaining": "0" } }));
    const result = await importer.fetch(importer.sourceSchema.parse({ repo: "o/r" }), f.ctx());
    expect(result.complete).toBe(false);
    expect(result.documents).toEqual([]);
    // The workers that were already under way stop; no new download starts.
    expect(blobCalls().length).toBeLessThanOrEqual(4);
    expect(f.logs.some((line) => line.includes("rate limit"))).toBe(true);
  });

  test("filters: folder, extensions, the file cap and an explicit ref", async () => {
    const { f } = repo({ ...base, "docs/deep/a/b/c/d/e/f/g.md": { text: "deep", sha: "d1" } });
    const capped = await importer.fetch(importer.sourceSchema.parse({ repo: "o/r", maxFiles: 2 }), f.ctx());
    expect(capped.complete).toBe(false);
    expect(capped.documents.map((d) => d.path)).toEqual(["deep/a/b/c/d/e-f-g.md", "guide/install.mdx"]);
    for (const doc of capped.documents) expect(coreDocPath(doc.path)).not.toBeNull();

    const onlyTxt = await importer.fetch(importer.sourceSchema.parse({ repo: "o/r", extensions: [".TXT"] }), f.ctx());
    expect(onlyTxt.documents.map((d) => d.path)).toEqual(["notes.txt"]);

    const whole = await importer.fetch(importer.sourceSchema.parse({ repo: "o/r", path: "" }), f.ctx());
    expect(whole.documents.map((d) => d.path)).toContain("README.md");
    expect(whole.documents.map((d) => d.path)).toContain("docs/index.md");

    f.reset();
    await importer.fetch(importer.sourceSchema.parse({ repo: "o/r", ref: "main", path: "/docs/" }), f.ctx()).catch(() => undefined);
    expect(new URL(f.calls[0]!.url).pathname).toBe("/repos/o/r/git/trees/main");
    expect(importer.sourceSchema.safeParse({ repo: "o/r", path: "../etc" }).success).toBe(false);
    expect(importer.sourceSchema.safeParse({ repo: "o/r", tokenSecret: "ghp_rawTokenValue!" }).success).toBe(false);
  });

  test("an oversized file is skipped without making the run incomplete; a copy the knowledge base has stays", async () => {
    const { f, blobCalls } = repo(base);
    const source = importer.sourceSchema.parse({ repo: "o/r" });
    const first = await importer.fetch(source, f.ctx());
    expect(first.complete).toBe(true);
    expect(blobCalls()).not.toContain("h1");
    const held = new Map([["huge.md", "an earlier copy"]]);
    const second = await importer.fetch(source, f.ctx(held));
    expect(second.complete).toBe(true);
    expect(second.unchanged).toContain("huge.md");
    expect(f.logs.some((line) => line.includes("larger than the cap") && line.includes("docs/huge.md"))).toBe(true);
  });

  test("a blob answer the host refuses as too large counts as oversized, not as a failure", async () => {
    const { f, onBlob } = repo(base);
    onBlob((sha) => (sha === "a1" ? { text: "x".repeat(3 * 1024 * 1024) } : undefined));
    const result = await importer.fetch(importer.sourceSchema.parse({ repo: "o/r" }), f.ctx(new Map([["index.md", "earlier"]])));
    expect(result.complete).toBe(true);
    expect(result.unchanged).toEqual(["index.md"]);
    expect(result.documents.map((d) => d.path)).toEqual(["guide/install.mdx", "notes.txt"]);
  });

  test("two files the core would store under one name: the first one is kept", async () => {
    const { f } = repo({ "docs/a.md": { text: "md", sha: "m1" }, "docs/a.txt": { text: "txt", sha: "t2" } });
    const result = await importer.fetch(importer.sourceSchema.parse({ repo: "o/r" }), f.ctx());
    expect(result.documents.map((d) => d.path)).toEqual(["a.md"]);
    expect(result.complete).toBe(true);
  });

  test("a missing repository fails the run instead of returning an empty list", async () => {
    const f = fake(() => ({ status: 404, body: { message: "Not Found" } }));
    await expect(importer.fetch(importer.sourceSchema.parse({ repo: "o/missing" }), f.ctx())).rejects.toThrow("not found, or private without a token");
  });
});

// ---------------------------------------------------------------- Notion

describe("kb-sync: notion", () => {
  const importer = notionImporter({ minIntervalMs: 0 });
  const ROOT = "0123456789abcdef0123456789abcdef";
  const CHILD = "fedcba9876543210fedcba9876543210";
  const GRANDCHILD = "11112222333344445555666677778888";
  const dashed = (id: string) => `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
  const rt = (text: string, extra: Record<string, unknown> = {}) => ({ type: "text", plain_text: text, href: null, annotations: {}, ...extra });
  const block = (id: string, type: string, data: Record<string, unknown> = {}, hasChildren = false) => ({ object: "block", id, type, has_children: hasChildren, [type]: data });
  const page = (id: string, title: string, edited = "2024-01-01T00:00:00.000Z", extra: Record<string, unknown> = {}) => ({
    object: "page", id: dashed(id), url: `https://www.notion.so/${title.replace(/\s+/g, "-")}-${id}`, last_edited_time: edited,
    archived: false, in_trash: false, properties: { Name: { id: "title", type: "title", title: [rt(title)] } }, ...extra,
  });

  function workspace() {
    const pages: Record<string, unknown> = {
      [ROOT]: page(ROOT, "Handbook"),
      [CHILD]: page(CHILD, "Onboarding"),
      [GRANDCHILD]: page(GRANDCHILD, "Laptop"),
    };
    const children: Record<string, unknown[][]> = {
      // Two pages of results: the importer follows `next_cursor`.
      [ROOT]: [
        [
          block("h1", "heading_1", { rich_text: [rt("Welcome")] }),
          block("p1", "paragraph", { rich_text: [rt("Read "), rt("this", { annotations: { bold: true } }), rt(" first, see "), rt("docs", { href: "https://example.com/docs" }), rt(".")] }),
          block("l1", "bulleted_list_item", { rich_text: [rt("one")] }, true),
          block("l2", "bulleted_list_item", { rich_text: [rt("two")] }),
        ],
        [
          block("n1", "numbered_list_item", { rich_text: [rt("first")] }),
          block("td", "to_do", { rich_text: [rt("done")], checked: true }),
          block("q1", "quote", { rich_text: [rt("quoted")] }),
          block("c1", "code", { rich_text: [rt("echo hi")], language: "shell" }),
          block("co", "callout", { rich_text: [rt("careful")], icon: { type: "emoji", emoji: "⚠️" } }),
          block("d1", "divider"),
          block("tg", "toggle", { rich_text: [rt("more")] }, true),
          block("tb", "table", { table_width: 2, has_column_header: true }, true),
          block("im", "image", { type: "file", file: { url: "https://s3.example.com/signed?X-Amz-Signature=abc" } }),
          block(dashed(CHILD), "child_page", { title: "Onboarding" }),
          block("db", "child_database", { title: "Tasks" }),
          block("uk", "unsupported"),
        ],
      ],
      l1: [[block("l1a", "bulleted_list_item", { rich_text: [rt("nested", { annotations: { italic: true } })] })]],
      tg: [[block("tg1", "paragraph", { rich_text: [rt("hidden", { annotations: { code: true } })] })]],
      tb: [[block("r1", "table_row", { cells: [[rt("Key")], [rt("Value")]] }), block("r2", "table_row", { cells: [[rt("a|b")], [rt("1")]] })]],
      [CHILD]: [[block("cp", "paragraph", { rich_text: [rt("child text")] }), block(dashed(GRANDCHILD), "child_page", { title: "Laptop" })]],
      [GRANDCHILD]: [[block("gp", "paragraph", { rich_text: [rt("grandchild text")] })]],
    };
    const f = fake((url) => {
      const pageId = /^\/v1\/pages\/([0-9a-f-]+)$/.exec(url.pathname)?.[1]?.replace(/-/g, "");
      if (pageId) return pages[pageId] ? { body: pages[pageId] } : { status: 404, body: { object: "error", code: "object_not_found", message: "Could not find page" } };
      const parent = /^\/v1\/blocks\/([0-9a-z-]+)\/children$/.exec(url.pathname)?.[1];
      if (parent) {
        const key = /^[0-9a-f-]{36}$/.test(parent) ? parent.replace(/-/g, "") : parent;
        const list = children[key] ?? [[]];
        const index = Number(url.searchParams.get("start_cursor") ?? "0");
        expect(url.searchParams.get("page_size")).toBe("100");
        return { body: { object: "list", results: list[index], has_more: index + 1 < list.length, next_cursor: index + 1 < list.length ? String(index + 1) : null } };
      }
      return undefined;
    });
    return { f, pages, children };
  }

  test("page ids from ids, UUIDs and links", () => {
    expect(notionPageId(ROOT)).toBe(ROOT);
    expect(notionPageId(dashed(ROOT).toUpperCase())).toBe(ROOT);
    expect(notionPageId(`https://www.notion.so/acme/Team-Handbook-${ROOT}?pvs=4`)).toBe(ROOT);
    expect(notionPageId("https://www.notion.so/acme/Handbook")).toBeNull();
    expect(notionPageId("not an id")).toBeNull();
  });

  test("rich text annotations become Markdown", () => {
    expect(richText([
      rt("a "), rt(" bold ", { annotations: { bold: true } }), rt("code", { annotations: { code: true } }), rt(" "),
      rt("both", { annotations: { bold: true, italic: true, strikethrough: true } }), rt(" "), rt("link", { href: "https://x.example/" }),
      rt(" "), rt("bad", { href: "javascript:alert(1)" }),
    ])).toBe("a  **bold** `code` ~~_**both**_~~ [link](https://x.example/) bad");
  });

  test("first run: pages, nesting, pagination and block conversion", async () => {
    const { f } = workspace();
    const source = importer.sourceSchema.parse({ tokenSecret: "notion", pages: [`https://www.notion.so/Handbook-${ROOT}`], maxDepth: 1 });
    const result = await importer.fetch(source, f.ctx());
    expect(result.complete).toBe(true);
    expect(result.documents.map((d) => [d.path, d.title, d.sourceUrl])).toEqual([
      [ROOT, "Handbook", `https://www.notion.so/Handbook-${ROOT}`],
      [CHILD, "Onboarding", `https://www.notion.so/Onboarding-${CHILD}`],
    ]);
    expect(result.documents[0]!.content).toBe([
      "# Handbook",
      "",
      "# Welcome",
      "",
      "Read **this** first, see [docs](https://example.com/docs).",
      "",
      "- one\n  - _nested_\n- two\n1. first\n- [x] done",
      "",
      "> quoted",
      "",
      "```shell\necho hi\n```",
      "",
      "> ⚠️ careful",
      "",
      "---",
      "",
      "- more\n  `hidden`",
      "",
      "| Key | Value |\n| --- | --- |\n| a\\|b | 1 |",
      "",
      "- Sub-page: Onboarding",
      "",
      "- Database: Tasks (not imported)",
    ].join("\n"));
    // The signed image address never reaches the document (it would change on every run).
    expect(result.documents[0]!.content).not.toContain("X-Amz-Signature");
    // Depth 1: the grandchild is not read.
    expect(f.calls.some((c) => c.url.includes(dashed(GRANDCHILD)))).toBe(false);
    for (const call of f.calls) {
      expect(call.kind).toBe("json");
      expect(new URL(call.url).host).toBe("api.notion.com");
      expect(call.headers["Notion-Version"]).toBe("2022-06-28");
      expect(call.auth).toEqual({ secret: "notion" });
    }
    expectNoTokenLeak(f, [result]);
  });

  test("depth and page caps", async () => {
    const { f } = workspace();
    const rootsOnly = await importer.fetch(importer.sourceSchema.parse({ tokenSecret: "notion", pages: [ROOT], maxDepth: 0 }), f.ctx());
    expect(rootsOnly.documents.map((d) => d.path)).toEqual([ROOT]);
    expect(rootsOnly.complete).toBe(true);
    const deep = await importer.fetch(importer.sourceSchema.parse({ tokenSecret: "notion", pages: [ROOT], maxDepth: 5 }), f.ctx());
    expect(deep.documents.map((d) => d.path)).toEqual([ROOT, CHILD, GRANDCHILD]);
    const capped = await importer.fetch(importer.sourceSchema.parse({ tokenSecret: "notion", pages: [ROOT], maxDepth: 5, maxPages: 2 }), f.ctx());
    expect(capped.documents.map((d) => d.path)).toEqual([ROOT, CHILD]);
    expect(capped.complete).toBe(false);
    expect(importer.sourceSchema.safeParse({ tokenSecret: "notion", pages: [ROOT], maxPages: 501 }).success).toBe(false);
    expect(importer.sourceSchema.safeParse({ tokenSecret: "notion", pages: ["Handbook"] }).success).toBe(false);
  });

  test("an unedited page is not read again; an edit within the last minute is", async () => {
    const { f, pages } = workspace();
    const source = importer.sourceSchema.parse({ tokenSecret: "notion", pages: [ROOT], maxDepth: 5 });
    let previous = commit(new Map(), await importer.fetch(source, f.ctx()));
    f.reset();
    const second = await importer.fetch(source, f.ctx(previous));
    expect(second).toEqual({ documents: [], unchanged: [ROOT, CHILD, GRANDCHILD], complete: true });
    expect(f.calls.every((c) => c.url.includes("/v1/pages/"))).toBe(true);
    previous = commit(previous, second);

    // Notion rounds `last_edited_time` to the minute: a page edited just now is read even if the time looks the same later.
    const now = new Date().toISOString();
    pages[CHILD] = page(CHILD, "Onboarding", now);
    f.reset();
    await importer.fetch(source, f.ctx(previous));
    expect(f.calls.some((c) => c.url.includes(`/blocks/${dashed(CHILD)}/children`))).toBe(true);
    f.reset();
    await importer.fetch(source, f.ctx(previous));
    expect(f.calls.some((c) => c.url.includes(`/blocks/${dashed(CHILD)}/children`))).toBe(true);
  });

  test("a page in the trash is gone; a page that cannot be read makes the run incomplete", async () => {
    const { f, pages } = workspace();
    const source = importer.sourceSchema.parse({ tokenSecret: "notion", pages: [ROOT], maxDepth: 5 });
    let previous = commit(new Map(), await importer.fetch(source, f.ctx()));
    pages[GRANDCHILD] = page(GRANDCHILD, "Laptop", "2024-02-01T00:00:00.000Z", { in_trash: true });
    const trashed = await importer.fetch(source, f.ctx(previous));
    expect(trashed.complete).toBe(true);
    previous = commit(previous, trashed);
    expect([...previous.keys()].sort()).toEqual([ROOT, CHILD].sort());

    delete pages[CHILD];
    const failing = await importer.fetch(source, f.ctx(previous));
    expect(failing.complete).toBe(false);
    expect(commit(previous, failing).has(CHILD)).toBe(true);
    expect(f.logs.some((line) => line.includes("not found or not shared with the integration"))).toBe(true);
  });

  test("HTTP 429 is retried after Retry-After", async () => {
    const { f } = workspace();
    let limited = 2;
    const original = f.ctx().http.getJson;
    const ctx = f.ctx();
    ctx.http = {
      ...ctx.http,
      getJson: async (url: string, options: any) => {
        if (limited > 0 && url.includes("/v1/pages/")) {
          limited--;
          return { status: 429, ok: false, url, headers: new Headers({ "retry-after": "0.01" }), data: { code: "rate_limited" }, rawText: "" };
        }
        return original(url, options);
      },
    };
    const result = await importer.fetch(importer.sourceSchema.parse({ tokenSecret: "notion", pages: [ROOT], maxDepth: 0 }), ctx);
    expect(limited).toBe(0);
    expect(result.complete).toBe(true);
    expect(result.documents).toHaveLength(1);
  });

  test("the request budget ends a run early and incomplete", async () => {
    const { f } = workspace();
    const tight = notionImporter({ minIntervalMs: 0, maxRequests: 3 });
    const result = await tight.fetch(tight.sourceSchema.parse({ tokenSecret: "notion", pages: [ROOT], maxDepth: 5 }), f.ctx());
    expect(result.complete).toBe(false);
    expect(f.calls.length).toBe(3);
    expect(f.logs.some((line) => line.includes("request budget"))).toBe(true);
  });

  test("renderBlocks lists child pages it meets, inside nested blocks too", () => {
    const rendered = renderBlocks([
      { id: "col", type: "column_list", has_children: true, column_list: {}, children: [
        { id: "c", type: "column", column: {}, children: [{ id: dashed(CHILD), type: "child_page", child_page: { title: "Inside" } }] },
      ] },
    ]);
    expect(rendered.childPages).toEqual([{ id: CHILD, title: "Inside" }]);
    expect(rendered.markdown).toBe("- Sub-page: Inside");
  });
});

describe("inventory integrity", () => {
  const web = webImporter();
  const gh = githubImporter();
  const notion = notionImporter({ minIntervalMs: 0 });
  const root = "a".repeat(32);
  const source = notion.sourceSchema.parse({ tokenSecret: "notion", pages: [root] });

  test("OP-01 incomplete or unsupported XML cannot prune", async () => {
    for (const text of ["<html>offline</html>", "<urlset>", "<urlset>down</urlset>", "<urlset invalid></urlset>", "<urlset><url/></urlset>", "<urlset><url><loc>bad</loc></url></urlset>",
      "<sitemapindex><sitemap><loc>https://x.test/sub</loc></sitemap></sitemapindex>", "<urlset></urlset>"]) {
      const result = await web.fetch(web.sourceSchema.parse({ sitemap: "https://x.test/map" }), fake(() => ({ text })).ctx());
      expect(result.complete).toBe(text === "<urlset></urlset>");
    }
  });

  test("OP-02 malformed trees keep previously delivered validators", async () => {
    const src = gh.sourceSchema.parse({ repo: "a/b", ref: "main" });
    let body: unknown = { tree: [{ type: "blob", path: "docs/a.md", sha: "abc" }], truncated: false };
    const f = fake(url => ({ body: url.pathname.includes("/blobs/") ? { content: "YQ==", encoding: "base64" } : body }));
    const previous = commit(new Map(), await gh.fetch(src, f.ctx()));
    const saved = structuredClone(f.kv);
    expect(saved.size).toBe(1);
    for (body of [{}, { tree: {} }, { tree: [], truncated: "false" }, { tree: [{ type: "blob", path: "docs/a.md" }], truncated: false }]) {
      expect((await gh.fetch(src, f.ctx(previous))).complete).toBe(false);
      expect(f.kv).toEqual(saved);
    }
  });

  test("OP-03 malformed pagination and deep nested blocks do not replace a page", async () => {
    for (const body of [{ results: {} }, { results: [], has_more: true }, { results: [], has_more: true, next_cursor: "loop" },
      { results: [{ id: "nested", type: "toggle", has_children: true }] }]) {
      let edited = false;
      const f = fake(url => ({ body: url.pathname.includes("/pages/") ? {} : edited ? body : { results: [] } }));
      const previous = commit(new Map(), await notion.fetch(source, f.ctx()));
      const saved = structuredClone(f.kv);
      f.reset();
      edited = true;
      const result = await notion.fetch(source, f.ctx(previous));
      expect(result.complete).toBe(false);
      expect(result.documents).toHaveLength(0);
      expect(f.calls.length).toBeLessThan(12);
      expect(f.kv).toEqual(saved);
    }
  });

  test("OP-29 stable paths for clipped queries and normalized collisions", async () => {
    const base = "https://x.test/" + "a".repeat(90);
    const urls = [base + "?a", base + "?b", "https://x.test/a+b", "https://x.test/a-b"];
    const paths = async (pages: string[]) => {
      const result = await web.fetch(web.sourceSchema.parse({ pages }), fake(() => ({ text: "<html/>", headers: { "content-type": "text/html" } })).ctx());
      return Object.fromEntries(result.documents.map(d => [d.sourceUrl!, coreDocPath(d.path)]));
    };
    const first = await paths(urls);
    expect(new Set(Object.values(first)).size).toBe(4);
    expect(await paths(urls.reverse())).toEqual(first);
  });

  test("OP-30 capped web and GitHub runs advance", async () => {
    const f = fake(url => url.host === "x.test" ? { text: "<html>ok</html>" } : { body: url.pathname.includes("/blobs/") ?
      { content: "YQ==", encoding: "base64" } : { truncated: false, tree: ["a","b"].map(sha => ({ type: "blob", path: "docs/" + sha + ".md", sha })) } });
    const pages = web.sourceSchema.parse({ pages: ["https://x.test/a","https://x.test/b"], maxPages: 1 });
    const repo = gh.sourceSchema.parse({ repo: "a/b", ref: "main", maxFiles: 1 });
    for (const run of [() => web.fetch(pages, f.ctx()), () => gh.fetch(repo, f.ctx())]) {
      const first = await run();
      const next = await run();
      expect(first.complete || next.complete).toBe(false);
      expect(next.documents[0]?.path).not.toBe(first.documents[0]?.path);
    }
  });

  test("failed capped windows keep their cursor for web and GitHub retries", async () => {
    let webFailed = true;
    const wf = fake((url) => webFailed ? { status: 500, text: "down" } : { text: html("A", "ok") });
    const webSource = web.sourceSchema.parse({ pages: ["https://x.test/a", "https://x.test/b"], maxPages: 1 });
    const firstWeb = await web.fetch(webSource, wf.ctx());
    expect(firstWeb.complete).toBe(false);
    expect([...wf.kv.keys()].some((key) => key.endsWith("cursor"))).toBe(false);
    webFailed = false;
    const secondWeb = await web.fetch(webSource, wf.ctx());
    expect(secondWeb.documents[0]?.sourceUrl).toBe("https://x.test/a");

    let githubFailed = true;
    const gf = fake((url) => {
      if (url.pathname.endsWith("/git/trees/main")) return { body: { truncated: false, tree: [{ type: "blob", path: "docs/a.md", sha: "a" }, { type: "blob", path: "docs/b.md", sha: "b" }] } };
      if (url.pathname.includes("/blobs/")) return githubFailed ? { status: 500, body: { message: "down" } } : { body: { content: "YQ==", encoding: "base64" } };
      return { body: { default_branch: "main" } };
    });
    const githubSource = gh.sourceSchema.parse({ repo: "a/b", ref: "main", maxFiles: 1 });
    const firstGithub = await gh.fetch(githubSource, gf.ctx());
    expect(firstGithub.complete).toBe(false);
    expect([...gf.kv.keys()].some((key) => key.endsWith("cursor"))).toBe(false);
    githubFailed = false;
    const secondGithub = await gh.fetch(githubSource, gf.ctx());
    expect(secondGithub.documents[0]?.path).toBe("a.md");
  });

  test("OP-30 Notion continues through cached parents", async () => {
    const child = "b".repeat(32);
    const f = fake(url => ({ body: url.pathname.includes("/pages/") ? {} :
      { results: url.pathname.includes("aaaaaaaa") ? [{ type: "child_page", id: child, child_page: { title: "Child" } }] : [] } }));
    const src = { ...source, maxDepth: 1, maxPages: 1 };
    const previous = commit(new Map(), await notion.fetch(src, f.ctx()));
    const next = await notion.fetch(src, f.ctx(previous));
    expect(next.complete).toBe(false);
    expect(next.documents[0]?.path).toBe(child);
  });

  test("OP-53 stop on Retry-After outside run deadline", async () => {
    for (const after of [new Date(Date.now() + 3600000).toUTCString(), "570"]) {
      const f = fake(url => {
        if (url.pathname.includes("aaaaaaaa")) return { body: url.pathname.includes("/pages/") ? {} : { results: [] } };
        return { status: 429, headers: { "retry-after": after } };
      });
      const result = await notion.fetch({ ...source, pages: [root, "b".repeat(32)] }, f.ctx());
      expect(result.complete).toBe(false);
      expect(result.documents.map(d => d.path)).toEqual([root]);
      expect(f.calls).toHaveLength(3);
    }
  });
});

test("OP-30 all three inventories reach document 101 after the first 100", async () => {
  const ids = Array.from({ length: 101 }, (_, i) => String(i + 1).padStart(32, "0"));
  const root = "a".repeat(32);
  const f = fake(url => {
    if (url.pathname === "/map") return { text: "<urlset>" + ids.map(id => "<url><loc>https://x.test/" + id + "</loc></url>").join("") + "</urlset>" };
    if (url.host === "x.test") return { text: "<html>ok</html>" };
    if (url.host === "api.notion.com") {
      if (url.pathname.includes("/pages/")) return { body: {} };
      const results = url.pathname.includes("aaaaaaaa") ? ids.slice(1).map(id => ({ id, type: "child_page", child_page: { title: id } })) : [];
      return { body: { results, has_more: false } };
    }
    if (url.pathname.includes("/blobs/")) return { body: { content: "YQ==", encoding: "base64" } };
    return { body: { truncated: false, tree: ids.map(sha => ({ type: "blob", path: "docs/" + sha + ".md", sha })) } };
  });
  const web = webImporter();
  const gh = githubImporter();
  const notion = notionImporter({ minIntervalMs: 0 });
  for (const run of [
    (ctx: ReturnType<typeof f.ctx>) => web.fetch(web.sourceSchema.parse({ sitemap: "https://x.test/map" }), ctx),
    (ctx: ReturnType<typeof f.ctx>) => gh.fetch(gh.sourceSchema.parse({ repo: "a/b", ref: "main", maxFiles: 100 }), ctx),
    (ctx: ReturnType<typeof f.ctx>) => notion.fetch(notion.sourceSchema.parse({ tokenSecret: "notion", pages: [root] }), ctx),
  ]) {
    const first = await run(f.ctx());
    expect(first.documents).toHaveLength(100);
    const next = await run(f.ctx(commit(new Map(), first)));
    expect(first.complete || next.complete).toBe(false);
    expect(next.documents[0]?.path).toContain(ids[100]!);
  }
});
