/**
 * `notion` importer: Notion pages under root pages the operator names, their
 * child pages included up to a depth, converted to Markdown.
 *
 * Only GET endpoints are used: `GET /v1/pages/<id>` (title, address, last
 * edit) and `GET /v1/blocks/<id>/children` (paginated with `start_cursor`).
 * The read-only client refuses POST, so what Notion only offers through POST
 * is out of reach: `POST /v1/search` (finding every page shared with the
 * integration: the operator lists root pages instead) and
 * `POST /v1/databases/<id>/query` (rows of a database: a child database is
 * named in its parent page and not imported).
 *
 * The integration token is a vault secret (kind `notion_token`) attached with
 * `auth: { secret }`; the plugin never sees its value. Requests are paced to
 * Notion's average of three per second and retried after HTTP 429.
 *
 * A page whose `last_edited_time` did not change since the plugin last
 * delivered it, and whose delivered copy is still what the core holds, is not
 * read again: only `GET /v1/pages/<id>` is spent on it. Notion rounds that
 * time to the minute, so a page is trusted this way only when it was read at
 * least a minute after its last edit.
 */
import { SECRET_NAME_RE, sha256Hex, z, type PluginHttp, type PluginKbDocument, type PluginKbFetchContext, type PluginKbFetchResult, type PluginKbImporter } from "@tgseek/sdk";
import { contentHash, errorMessage, forgetOthers, isUnchanged, remember, sleep } from "./common.ts";

export const NOTION_API = "https://api.notion.com/v1";
/**
 * `Notion-Version` sent with every request. `2022-06-28` is the long-standing
 * version of the pages and blocks endpoints used here; the later `2025-09-03`
 * changed databases into data sources, which this importer does not read.
 */
export const NOTION_VERSION = "2022-06-28";
/** Nested blocks (toggles, lists, columns) are read this deep inside one page. */
const MAX_BLOCK_NESTING = 8;
/** Requests one run may make; at three a second this stays inside the core's 10-minute limit. */
export const NOTION_MAX_REQUESTS = 1500;
const MIN_INTERVAL_MS = 340;
const MAX_RETRIES = 3;

/** The 32 hexadecimal digits of a page id from an id, a dashed UUID or a page link; null otherwise. */
export function notionPageId(input: string): string | null {
  let text = input.trim();
  const url = URL.parse(text);
  if (url && (url.protocol === "https:" || url.protocol === "http:")) text = url.pathname.split("/").filter(Boolean).pop() ?? "";
  const match = /([0-9a-f]{32})$/i.exec(text.replace(/-/g, ""));
  return match ? match[1]!.toLowerCase() : null;
}

const dashed = (id: string) => `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;

export const NotionSource = z.object({
  tokenSecret: z
    .string()
    .regex(SECRET_NAME_RE, "Not a vault secret name")
    .describe("Vault secret (kind notion_token, released to plugin:kb-sync) holding the integration's token"),
  pages: z
    .array(z.string().trim().refine((value) => notionPageId(value) !== null, "Not a Notion page id or link"))
    .min(1)
    .max(20)
    .describe("Root pages: their ids or links. Share each with the integration (Connections) in Notion"),
  maxDepth: z.number().int().min(0).max(5).default(2).describe("Levels of child pages imported below each root page (0: the root pages only)"),
  maxPages: z.number().int().min(1).max(500).default(100).describe("Most pages taken per run (at most 500)"),
});
export type NotionSource = z.output<typeof NotionSource>;

// ---------------------------------------------------------------- Markdown

interface RichText {
  plain_text?: string;
  href?: string | null;
  annotations?: { bold?: boolean; italic?: boolean; strikethrough?: boolean; code?: boolean };
}

export interface NotionBlock {
  id: string;
  type: string;
  has_children?: boolean;
  /** Filled in by the importer from `GET /v1/blocks/<id>/children`. */
  children?: NotionBlock[];
  [key: string]: unknown;
}

const isHttp = (value: unknown): value is string => typeof value === "string" && /^https?:\/\/[^\s()<>]+$/i.test(value);

/** Notion rich text as Markdown: bold, italic, strikethrough, inline code and links. */
export function richText(items: unknown): string {
  if (!Array.isArray(items)) return "";
  return (items as RichText[])
    .map((item) => {
      const text = typeof item?.plain_text === "string" ? item.plain_text : "";
      if (!text.trim()) return text;
      // Markers wrap the text without its outer spaces, else Markdown ignores them.
      const lead = /^\s*/.exec(text)![0];
      const trail = /\s*$/.exec(text)![0];
      let core = text.trim();
      const a = item.annotations ?? {};
      if (a.code) core = `\`${core.replace(/`/g, "'")}\``;
      if (a.bold) core = `**${core}**`;
      if (a.italic) core = `_${core}_`;
      if (a.strikethrough) core = `~~${core}~~`;
      if (isHttp(item.href)) core = `[${core}](${item.href})`;
      return `${lead}${core}${trail}`;
    })
    .join("");
}

function field(block: NotionBlock): Record<string, unknown> {
  const value = block[block.type];
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

const indent = (text: string, pad: string) => text.split("\n").map((line) => (line ? pad + line : line)).join("\n");
const quoteLines = (text: string) => text.split("\n").map((line) => (line ? `> ${line}` : ">")).join("\n");
const cell = (value: unknown) => richText(value).replace(/\|/g, "\\|").replace(/\n/g, " ").trim();

/** Child pages and databases met while rendering, in order. */
export interface Rendered {
  markdown: string;
  childPages: Array<{ id: string; title: string }>;
}

const LIST_TYPES = new Set(["bulleted_list_item", "numbered_list_item", "to_do", "toggle"]);

/** Renders blocks (with their loaded children) as Markdown; unknown block types are left out. */
export function renderBlocks(blocks: readonly NotionBlock[], childPages: Rendered["childPages"] = []): Rendered {
  const parts: Array<{ text: string; list: boolean }> = [];
  for (const block of blocks) {
    const data = field(block);
    const text = richText(data.rich_text);
    const inner = () => (block.children?.length ? renderBlocks(block.children, childPages).markdown : "");
    let out: string | null = null;
    switch (block.type) {
      case "paragraph": {
        const nested = inner();
        out = [text, nested].filter(Boolean).join("\n\n");
        break;
      }
      case "heading_1":
      case "heading_2":
      case "heading_3": {
        const level = Number(block.type.slice(-1));
        out = [text ? `${"#".repeat(level)} ${text}` : "", inner()].filter(Boolean).join("\n\n");
        break;
      }
      case "bulleted_list_item":
      case "numbered_list_item":
      case "to_do":
      case "toggle": {
        const marker = block.type === "numbered_list_item" ? "1. " : block.type === "to_do" ? (data.checked === true ? "- [x] " : "- [ ] ") : "- ";
        const nested = inner();
        out = `${marker}${text}${nested ? `\n${indent(nested, " ".repeat(marker === "1. " ? 3 : 2))}` : ""}`;
        break;
      }
      case "quote":
        out = quoteLines([text, inner()].filter(Boolean).join("\n\n"));
        break;
      case "callout": {
        const icon = (data.icon as { type?: string; emoji?: string } | undefined)?.type === "emoji" ? `${(data.icon as { emoji: string }).emoji} ` : "";
        out = quoteLines([`${icon}${text}`.trim(), inner()].filter(Boolean).join("\n\n"));
        break;
      }
      case "code": {
        const language = typeof data.language === "string" && data.language !== "plain text" ? data.language.replace(/[^\w+#-]/g, "") : "";
        const code = (Array.isArray(data.rich_text) ? (data.rich_text as RichText[]) : []).map((item) => item?.plain_text ?? "").join("");
        const fence = code.includes("```") ? "````" : "```";
        out = `${fence}${language}\n${code}\n${fence}`;
        break;
      }
      case "divider":
        out = "---";
        break;
      case "equation":
        out = typeof data.expression === "string" && data.expression.trim() ? `$$\n${data.expression.trim()}\n$$` : null;
        break;
      case "table": {
        const rows = (block.children ?? []).filter((row) => row.type === "table_row").map((row) => (field(row).cells as unknown[] | undefined) ?? []);
        if (!rows.length) break;
        const width = Math.max(...rows.map((row) => row.length), 1);
        const line = (row: unknown[]) => `| ${Array.from({ length: width }, (_, i) => cell(row[i])).join(" | ")} |`;
        // Markdown tables need a header row: the first row serves, whether Notion marks it as one or not.
        out = [line(rows[0]!), `| ${Array.from({ length: width }, () => "---").join(" | ")} |`, ...rows.slice(1).map(line)].join("\n");
        break;
      }
      case "bookmark":
      case "embed":
      case "link_preview": {
        const url = data.url;
        if (isHttp(url)) out = `[${richText(data.caption).trim() || url}](${url})`;
        break;
      }
      case "child_page": {
        const title = typeof data.title === "string" && data.title.trim() ? data.title.trim() : "Untitled";
        childPages.push({ id: block.id.replace(/-/g, ""), title });
        out = `- Sub-page: ${title}`;
        break;
      }
      case "child_database": {
        const title = typeof data.title === "string" && data.title.trim() ? data.title.trim() : "Untitled";
        out = `- Database: ${title} (not imported)`;
        break;
      }
      case "column_list":
      case "column":
      case "synced_block":
        out = inner() || null;
        break;
      default:
        // Images, files and videos carry short-lived signed links (they would change the document on every
        // run); breadcrumbs, tables of contents and unsupported blocks carry no text.
        out = null;
    }
    if (out) parts.push({ text: out, list: LIST_TYPES.has(block.type) });
  }
  let markdown = "";
  parts.forEach((part, i) => {
    if (i > 0) markdown += part.list && parts[i - 1]!.list ? "\n" : "\n\n";
    markdown += part.text;
  });
  return { markdown, childPages };
}

/** The plain title of a page object (its `title` property). */
export function pageTitle(page: { properties?: unknown }): string {
  const properties = page.properties && typeof page.properties === "object" ? Object.values(page.properties as Record<string, { type?: string; title?: unknown }>) : [];
  const title = properties.find((property) => property?.type === "title");
  return (Array.isArray(title?.title) ? (title.title as RichText[]).map((item) => item?.plain_text ?? "").join("") : "").replace(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------- client

class NotionError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}
class BudgetError extends Error {}

interface ClientOptions {
  minIntervalMs?: number;
  maxRequests?: number;
}

class NotionClient {
  private nextAt = 0;
  // Leave the core time to commit partial progress before its ten-minute timeout.
  private readonly deadline = Date.now() + 10 * 60_000 - 45_000;
  requests = 0;

  constructor(
    private readonly http: PluginHttp,
    private readonly secret: string,
    private readonly signal: AbortSignal,
    private readonly options: ClientOptions,
  ) {}

  async get<T>(path: string): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      if (this.requests >= (this.options.maxRequests ?? NOTION_MAX_REQUESTS)) throw new BudgetError("request budget of this run used up");
      const wait = this.nextAt - Date.now();
      if (Math.max(Date.now(), this.nextAt) >= this.deadline) throw new BudgetError("run deadline reached");
      if (wait > 0) await sleep(wait, this.signal);
      this.nextAt = Date.now() + (this.options.minIntervalMs ?? MIN_INTERVAL_MS);
      this.requests++;
      const res = await this.http.getJson<T & { message?: unknown }>(`${NOTION_API}${path}`, {
        headers: { "Notion-Version": NOTION_VERSION },
        auth: { secret: this.secret },
        signal: this.signal,
      });
      if (res.ok && res.data !== null) return res.data;
      if ((res.status === 429 || res.status >= 500) && attempt < MAX_RETRIES) {
        const after = res.headers.get("retry-after")?.trim() ?? "";
        const delay = /^\d+$/.test(after) ? Number(after) * 1000
          : /GMT$/i.test(after) ? Date.parse(after) - Date.now() : NaN;
        this.nextAt = Math.max(this.nextAt, Date.now() + (Number.isNaN(delay) ? 1000 * 2 ** attempt : delay));
        continue;
      }
      if (res.status === 429) throw new BudgetError("Notion retry budget used up");
      throw new NotionError(`Notion returned HTTP ${res.status}`, res.status);
    }
  }

  /** Every child block of `id` (as Notion writes it), page after page, with the children of nested blocks loaded below `nesting`. */
  async children(id: string, nesting = 0): Promise<NotionBlock[]> {
    const blocks: NotionBlock[] = [];
    let cursor: string | null = null;
    const cursors = new Set<string>();
    do {
      const query: string = cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : "";
      const page = await this.get<{ results?: unknown; has_more?: unknown; next_cursor?: unknown }>(`/blocks/${encodeURIComponent(id)}/children?page_size=100${query}`);
      if (!Array.isArray(page.results) || (page.has_more !== undefined && typeof page.has_more !== "boolean")) {
        throw new Error("Invalid Notion block list");
      }
      for (const raw of page.results) {
        if (!raw || typeof raw.id !== "string" || !raw.id || typeof raw.type !== "string" || !raw.type) throw new Error("Invalid Notion block");
        blocks.push(raw);
      }
      cursor = page.has_more === true && typeof page.next_cursor === "string" ? page.next_cursor : null;
      if (page.has_more === true) {
        if (!cursor?.trim() || cursors.has(cursor)) throw new Error("Missing or repeated Notion cursor");
        cursors.add(cursor);
      }
    } while (cursor);
    for (const block of blocks) {
      // A child page or database is its own document (or none); its content is not part of this page.
      if (block.has_children !== true || block.type === "child_page" || block.type === "child_database") continue;
      if (nesting >= MAX_BLOCK_NESTING) throw new Error("Nested blocks exceed the read limit");
      block.children = await this.children(block.id, nesting + 1);
    }
    return blocks;
  }
}

// ---------------------------------------------------------------- importer

interface Stored {
  /** `last_edited_time` of the delivered copy. */
  edited: string;
  /** When it was read (epoch ms). */
  readAt: number;
  /** SHA-256 of the content of the delivered copy (what `ctx.previous` holds once the core committed it). */
  hash: string;
  /** Child pages it listed. */
  children: string[];
}

export function notionImporter(options: ClientOptions = {}): PluginKbImporter<NotionSource> {
  return {
    id: "notion",
    name: "Notion pages",
    description: "Notion pages under root pages you name, child pages included, converted to Markdown. Needs a Notion integration token in the vault.",
    sourceSchema: NotionSource,
    fetch: (source, ctx) => fetchNotion(source, ctx, options),
  };
}

async function fetchNotion(source: NotionSource, ctx: PluginKbFetchContext, options: ClientOptions): Promise<PluginKbFetchResult> {
  const { signal, log, storage } = ctx;
  const client = new NotionClient(ctx.http, source.tokenSecret, signal, options);
  const roots = [...new Set(source.pages.map((page) => notionPageId(page)!))];
  const keyPrefix = `notion:${sha256Hex(`${source.tokenSecret}\n${[...roots].sort().join(",")}`).slice(0, 16)}:`;
  const kept = new Set<string>();
  const documents: PluginKbDocument[] = [];
  const unchanged: string[] = [];
  const visited = new Set<string>();
  const queue = roots.map((id) => ({ id, depth: 0 }));
  const cursorKey = keyPrefix + "cursor";
  const offset = storage.get<number>(cursorKey) ?? 0;
  // Replay earlier edges from the cache. Only a fresh, uncapped traversal can authorize removals.
  let complete = offset === 0;
  let count = 0;
  let resume = 0;

  while (queue.length) {
    if (signal.aborted) {
      complete = false;
      break;
    }
    const { id, depth } = queue.shift()!;
    if (visited.has(id)) continue;
    if (count >= source.maxPages) {
      complete = false;
      resume = visited.size;
      log.info("notion: more pages than the cap; the rest waits", { cap: source.maxPages });
      break;
    }
    visited.add(id);
    const key = `${keyPrefix}${id}`;
    const stored = storage.get<Stored>(key);
    const enqueue = (children: string[]) => {
      if (depth < source.maxDepth) for (const child of children) if (!visited.has(child)) queue.push({ id: child, depth: depth + 1 });
    };
    if (visited.size <= offset) {
      enqueue(stored?.children ?? []);
      continue;
    }
    count++;
    try {
      const page = await client.get<{ url?: unknown; last_edited_time?: unknown; archived?: unknown; in_trash?: unknown; properties?: unknown }>(`/pages/${dashed(id)}`);
      // A page in the trash is gone from the source.
      if (page.archived === true || page.in_trash === true) continue;
      kept.add(key);
      const edited = typeof page.last_edited_time === "string" ? page.last_edited_time : "";
      let children: string[];
      if (stored && edited && stored.edited === edited && stored.readAt - Date.parse(edited) >= 60_000 && ctx.previous.get(id) === stored.hash) {
        unchanged.push(id);
        children = stored.children;
      } else {
        const rendered = renderBlocks(await client.children(dashed(id)));
        const title = pageTitle(page);
        const doc: PluginKbDocument = {
          path: id,
          content: title ? `# ${title}\n\n${rendered.markdown}` : rendered.markdown,
          format: "markdown",
          ...(title ? { title } : {}),
          ...(isHttp(page.url) ? { sourceUrl: page.url } : {}),
        };
        if (isUnchanged(ctx.previous, doc)) unchanged.push(id);
        else documents.push(doc);
        children = [...new Set(rendered.childPages.map((child) => child.id))];
        remember(storage, key, { edited, readAt: Date.now(), hash: contentHash(doc.content), children } satisfies Stored);
      }
      enqueue(children);
    } catch (err) {
      complete = false;
      if (err instanceof BudgetError) {
        resume = visited.size - 1;
        log.warn(`notion: ${err.message}; the rest waits`, { requests: client.requests });
        break;
      }
      if (signal.aborted) break;
      // The stored copy stays: its key is kept, and the core keeps the document (the run is incomplete).
      kept.add(key);
      log.warn("notion: page not read", {
        page: id,
        reason: err instanceof NotionError && err.status === 404 ? "not found or not shared with the integration" : errorMessage(err),
      });
    }
  }

  if (resume) remember(storage, cursorKey, resume);
  else if (offset) storage.delete(cursorKey);
  if (complete) forgetOthers(storage, keyPrefix, kept);
  log.info("notion: source read", { pages: visited.size, requests: client.requests, changed: documents.length, unchanged: unchanged.length, complete });
  return { documents, unchanged, complete };
}
