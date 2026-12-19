// @bun
// plugins/kb-sync/src/index.ts
import { defineKbImporter, definePlugin } from "@tgseek/sdk";

// plugins/kb-sync/src/github.ts
import { SECRET_NAME_RE, sha256Hex as sha256Hex2, z } from "@tgseek/sdk";

// plugins/kb-sync/src/common.ts
import { sha256Hex } from "@tgseek/sdk";
var MAX_PATH_DEPTH = 6;
var MAX_SEGMENT = 60;
function takeWindow(items, cap, storage, key) {
  if (items.length <= cap)
    return { items, commit: () => {
      return;
    } };
  const start = (storage.get(key) ?? 0) % items.length;
  const window = items.slice(start, start + cap);
  return { items: window, commit: () => {
    remember(storage, key, (start + window.length) % items.length);
  } };
}
function errorMessage(err) {
  return err instanceof Error ? err.message : String(err);
}
function segment(raw) {
  let text = raw;
  try {
    text = decodeURIComponent(raw);
  } catch {}
  return Array.from(text.normalize("NFC").replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^[-.]+|[-.]+$/g, "")).slice(0, MAX_SEGMENT).join("");
}
function docPath(segments) {
  const clean = segments.map(segment).filter(Boolean);
  if (!clean.length)
    return null;
  if (clean.length > MAX_PATH_DEPTH) {
    const tail = clean.splice(MAX_PATH_DEPTH - 1).join("-");
    clean.push(Array.from(tail).slice(-MAX_SEGMENT).join("").replace(/^[-.]+/, "") || "page");
  }
  return clean.join("/");
}
function pathKey(path) {
  return path.replace(/\.(md|markdown|html?|txt)$/i, "");
}
function contentHash(content) {
  return sha256Hex(content);
}
function isUnchanged(previous, doc) {
  return previous.get(doc.path) === contentHash(doc.content);
}
function isTooLarge(err) {
  return err instanceof Error && err.name === "ConnectorTooLargeError";
}
async function mapPool(items, limit, signal, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length && !signal.aborted) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted)
      return reject(signal.reason ?? new Error("aborted"));
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("aborted"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
function remember(storage, key, value) {
  try {
    storage.set(key, value);
    return true;
  } catch {
    return false;
  }
}
function forgetOthers(storage, prefix, keep) {
  try {
    for (const key of storage.keys(prefix))
      if (!keep.has(key))
        storage.delete(key);
  } catch {}
}
var ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
function decodeEntities(value) {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code) => {
    if (code[0] === "#") {
      const n = code[1] === "x" || code[1] === "X" ? Number.parseInt(code.slice(2), 16) : Number.parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 1114112 ? String.fromCodePoint(n) : match;
    }
    return ENTITIES[code.toLowerCase()] ?? match;
  });
}

// plugins/kb-sync/src/github.ts
var GITHUB_API = "https://api.github.com";
var GITHUB_MAX_FILE_BYTES = 1024 * 1024;
var GITHUB_MAX_BLOB_RESPONSE_BYTES = 2 * 1024 * 1024;
var PARALLEL = 4;
var HEADERS = { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" };
var GithubSource = z.object({
  repo: z.string().trim().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "Use owner/repository").describe("GitHub repository, owner/name"),
  ref: z.string().trim().min(1).max(200).regex(/^[^\s~^:?*[\\]+$/, "Not a branch, tag or commit").optional().describe("Branch, tag or commit; the default branch when empty"),
  path: z.string().trim().max(200).regex(/^[^\s]*$/, "No spaces").refine((path) => !path.split("/").includes(".."), "No .. in the folder").default("docs").describe("Folder to import, such as docs; empty for the whole repository"),
  extensions: z.array(z.string().trim().regex(/^\.[A-Za-z0-9]{1,10}$/, "Such as .md")).min(1).max(10).default([".md", ".mdx", ".txt"]).describe("File extensions to import"),
  maxFiles: z.number().int().min(1).max(500).default(200).describe("Most files taken per run (at most 500)"),
  tokenSecret: z.string().regex(SECRET_NAME_RE, "Not a vault secret name").optional().describe("Vault secret (kind github_token, released to plugin:kb-sync) for a private repository or a higher rate limit")
});

class GithubError extends Error {
  status;
  rateLimited;
  constructor(message, status, rateLimited = false) {
    super(message);
    this.status = status;
    this.rateLimited = rateLimited;
  }
}
var encodePath = (path) => path.split("/").map(encodeURIComponent).join("/");
function decodeBlob(content) {
  const binary = atob(content.replace(/\s+/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0;i < binary.length; i++)
    bytes[i] = binary.charCodeAt(i);
  if (bytes.includes(0))
    return null;
  return new TextDecoder("utf-8").decode(bytes).replace(/^\uFEFF/, "");
}
function githubImporter() {
  return {
    id: "github",
    name: "GitHub repository",
    description: "The documentation folder of a GitHub repository (Markdown and text files), read through the REST API.",
    sourceSchema: GithubSource,
    fetch: fetchGithub
  };
}
async function fetchGithub(source, ctx) {
  const { http, signal, log, storage } = ctx;
  const auth = source.tokenSecret ? { secret: source.tokenSecret } : undefined;
  const repo = source.repo;
  const folder = source.path.replace(/^\/+|\/+$/g, "");
  const extensions = source.extensions.map((ext) => ext.toLowerCase());
  const get = async (path, maxBytes) => {
    const res = await http.getJson(`${GITHUB_API}${path}`, { headers: HEADERS, signal, ...auth ? { auth } : {}, ...maxBytes ? { maxBytes } : {} });
    if (res.ok && res.data !== null)
      return res.data;
    const limited = (res.status === 403 || res.status === 429) && (res.headers.get("x-ratelimit-remaining") === "0" || res.headers.has("retry-after"));
    throw new GithubError(limited ? `GitHub rate limit reached (HTTP ${res.status})` : `GitHub returned HTTP ${res.status}`, res.status, limited);
  };
  let ref = source.ref;
  if (!ref) {
    try {
      const info = await get(`/repos/${repo}`);
      if (typeof info.default_branch !== "string" || !info.default_branch)
        throw new GithubError("the repository has no default branch", 0);
      ref = info.default_branch;
    } catch (err) {
      throw new Error(`GitHub repository ${repo}: ${err instanceof GithubError && err.status === 404 ? "not found, or private without a token" : errorMessage(err)}`);
    }
  }
  let tree;
  try {
    tree = await get(`/repos/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`);
  } catch (err) {
    throw new Error(`GitHub repository ${repo} at ${ref}: ${err instanceof GithubError && err.status === 404 ? "ref not found" : errorMessage(err)}`);
  }
  if (!Array.isArray(tree?.tree) || typeof tree.truncated !== "boolean") {
    log.warn("github: invalid tree response", { repo });
    return { complete: false, documents: [], unchanged: [] };
  }
  let complete = !tree.truncated;
  if (!complete)
    log.warn("github: the tree is too large for one listing; documents are only added and updated", { repo });
  const prefix = folder ? `${folder}/` : "";
  const files = [];
  for (const raw of tree.tree) {
    if (!raw || typeof raw.type !== "string" || !["tree", "blob", "commit"].includes(raw.type) || typeof raw.path !== "string" || !raw.path.trim() || typeof raw.sha !== "string" || !raw.sha.trim()) {
      log.warn("github: invalid tree entry", { repo });
      return { complete: false, documents: [], unchanged: [] };
    }
    if (raw.type !== "blob" || raw.mode === "120000")
      continue;
    if (!raw.path.startsWith(prefix))
      continue;
    const dot = raw.path.lastIndexOf(".");
    if (dot < 0 || !extensions.includes(raw.path.slice(dot).toLowerCase()))
      continue;
    const oversized = typeof raw.size === "number" && raw.size > GITHUB_MAX_FILE_BYTES;
    files.push({ path: raw.path, rel: raw.path.slice(prefix.length), sha: raw.sha, oversized });
  }
  files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  if (files.length > source.maxFiles) {
    complete = false;
    log.info("github: more files than the cap; the rest waits", { repo, files: files.length, cap: source.maxFiles });
  }
  const keyPrefix = `github:${sha256Hex2(`${repo.toLowerCase()}
${source.ref ?? ""}
${folder}`).slice(0, 16)}:`;
  const keyOf = (rel) => `${keyPrefix}${sha256Hex2(rel).slice(0, 24)}`;
  const kept = new Set;
  const documents = [];
  const unchanged = [];
  const paths = new Set;
  let downloads = 0;
  let rateLimited = false;
  let windowFailed = false;
  const pending = [];
  const keepOversized = (path, file, cap) => {
    log.info("github: file larger than the cap skipped", { repo, path: file, maxBytes: cap });
    if (ctx.previous.has(path))
      unchanged.push(path);
  };
  const selected = takeWindow(files, source.maxFiles, storage, keyPrefix + "cursor");
  const window = new Set(selected.items);
  for (const file of files) {
    const path = docPath(file.rel.split("/"));
    if (!path || paths.has(pathKey(path))) {
      log.info("github: file skipped (its path is taken by another file)", { repo, path: file.path });
      continue;
    }
    paths.add(pathKey(path));
    if (!window.has(file))
      continue;
    if (file.oversized) {
      keepOversized(path, file.path, GITHUB_MAX_FILE_BYTES);
      continue;
    }
    const key = keyOf(file.rel);
    kept.add(key);
    const stored = storage.get(key);
    if (stored && stored.sha === file.sha && ctx.previous.get(path) === stored.hash)
      unchanged.push(path);
    else
      pending.push({ file, path, key });
  }
  await mapPool(pending, PARALLEL, signal, async ({ file, path, key }) => {
    if (rateLimited)
      return;
    try {
      const blob = await get(`/repos/${repo}/git/blobs/${file.sha}`, GITHUB_MAX_BLOB_RESPONSE_BYTES);
      downloads++;
      if (blob.encoding !== "base64" || typeof blob.content !== "string")
        throw new GithubError("unexpected blob encoding", 0);
      const content = decodeBlob(blob.content);
      if (content === null) {
        log.info("github: binary file skipped", { repo, path: file.path });
        return;
      }
      const doc = {
        path,
        content,
        format: file.path.toLowerCase().endsWith(".txt") ? "text" : "markdown",
        sourceUrl: `https://github.com/${repo}/blob/${encodePath(ref)}/${encodePath(file.path)}`
      };
      if (isUnchanged(ctx.previous, doc))
        unchanged.push(path);
      else
        documents.push(doc);
      remember(storage, key, { sha: file.sha, hash: contentHash(content) });
    } catch (err) {
      if (isTooLarge(err)) {
        keepOversized(path, file.path, GITHUB_MAX_BLOB_RESPONSE_BYTES);
        return;
      }
      complete = false;
      windowFailed = true;
      if (err instanceof GithubError && err.rateLimited) {
        rateLimited = true;
        log.warn("github: rate limit reached; the remaining files wait for the next run", { repo });
        return;
      }
      if (!signal.aborted)
        log.warn("github: file not read", { repo, path: file.path, reason: errorMessage(err) });
    }
  });
  complete &&= !signal.aborted;
  if (!signal.aborted && !windowFailed && !rateLimited)
    selected.commit();
  if (complete)
    forgetOthers(storage, keyPrefix, kept);
  log.info("github: source read", { repo, ref, files: files.length, downloaded: downloads, changed: documents.length, unchanged: unchanged.length, complete });
  documents.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return { documents, unchanged, complete };
}

// plugins/kb-sync/src/notion.ts
import { SECRET_NAME_RE as SECRET_NAME_RE2, sha256Hex as sha256Hex3, z as z2 } from "@tgseek/sdk";
var NOTION_API = "https://api.notion.com/v1";
var NOTION_VERSION = "2022-06-28";
var MAX_BLOCK_NESTING = 8;
var NOTION_MAX_REQUESTS = 1500;
var MIN_INTERVAL_MS = 340;
var MAX_RETRIES = 3;
function notionPageId(input) {
  let text = input.trim();
  const url = URL.parse(text);
  if (url && (url.protocol === "https:" || url.protocol === "http:"))
    text = url.pathname.split("/").filter(Boolean).pop() ?? "";
  const match = /([0-9a-f]{32})$/i.exec(text.replace(/-/g, ""));
  return match ? match[1].toLowerCase() : null;
}
var dashed = (id) => `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
var NotionSource = z2.object({
  tokenSecret: z2.string().regex(SECRET_NAME_RE2, "Not a vault secret name").describe("Vault secret (kind notion_token, released to plugin:kb-sync) holding the integration's token"),
  pages: z2.array(z2.string().trim().refine((value) => notionPageId(value) !== null, "Not a Notion page id or link")).min(1).max(20).describe("Root pages: their ids or links. Share each with the integration (Connections) in Notion"),
  maxDepth: z2.number().int().min(0).max(5).default(2).describe("Levels of child pages imported below each root page (0: the root pages only)"),
  maxPages: z2.number().int().min(1).max(500).default(100).describe("Most pages taken per run (at most 500)")
});
var isHttp = (value) => typeof value === "string" && /^https?:\/\/[^\s()<>]+$/i.test(value);
function richText(items) {
  if (!Array.isArray(items))
    return "";
  return items.map((item) => {
    const text = typeof item?.plain_text === "string" ? item.plain_text : "";
    if (!text.trim())
      return text;
    const lead = /^\s*/.exec(text)[0];
    const trail = /\s*$/.exec(text)[0];
    let core = text.trim();
    const a = item.annotations ?? {};
    if (a.code)
      core = `\`${core.replace(/`/g, "'")}\``;
    if (a.bold)
      core = `**${core}**`;
    if (a.italic)
      core = `_${core}_`;
    if (a.strikethrough)
      core = `~~${core}~~`;
    if (isHttp(item.href))
      core = `[${core}](${item.href})`;
    return `${lead}${core}${trail}`;
  }).join("");
}
function field(block) {
  const value = block[block.type];
  return value && typeof value === "object" ? value : {};
}
var indent = (text, pad) => text.split(`
`).map((line) => line ? pad + line : line).join(`
`);
var quoteLines = (text) => text.split(`
`).map((line) => line ? `> ${line}` : ">").join(`
`);
var cell = (value) => richText(value).replace(/\|/g, "\\|").replace(/\n/g, " ").trim();
var LIST_TYPES = new Set(["bulleted_list_item", "numbered_list_item", "to_do", "toggle"]);
function renderBlocks(blocks, childPages = []) {
  const parts = [];
  for (const block of blocks) {
    const data = field(block);
    const text = richText(data.rich_text);
    const inner = () => block.children?.length ? renderBlocks(block.children, childPages).markdown : "";
    let out = null;
    switch (block.type) {
      case "paragraph": {
        const nested = inner();
        out = [text, nested].filter(Boolean).join(`

`);
        break;
      }
      case "heading_1":
      case "heading_2":
      case "heading_3": {
        const level = Number(block.type.slice(-1));
        out = [text ? `${"#".repeat(level)} ${text}` : "", inner()].filter(Boolean).join(`

`);
        break;
      }
      case "bulleted_list_item":
      case "numbered_list_item":
      case "to_do":
      case "toggle": {
        const marker = block.type === "numbered_list_item" ? "1. " : block.type === "to_do" ? data.checked === true ? "- [x] " : "- [ ] " : "- ";
        const nested = inner();
        out = `${marker}${text}${nested ? `
${indent(nested, " ".repeat(marker === "1. " ? 3 : 2))}` : ""}`;
        break;
      }
      case "quote":
        out = quoteLines([text, inner()].filter(Boolean).join(`

`));
        break;
      case "callout": {
        const icon = data.icon?.type === "emoji" ? `${data.icon.emoji} ` : "";
        out = quoteLines([`${icon}${text}`.trim(), inner()].filter(Boolean).join(`

`));
        break;
      }
      case "code": {
        const language = typeof data.language === "string" && data.language !== "plain text" ? data.language.replace(/[^\w+#-]/g, "") : "";
        const code = (Array.isArray(data.rich_text) ? data.rich_text : []).map((item) => item?.plain_text ?? "").join("");
        const fence = code.includes("```") ? "````" : "```";
        out = `${fence}${language}
${code}
${fence}`;
        break;
      }
      case "divider":
        out = "---";
        break;
      case "equation":
        out = typeof data.expression === "string" && data.expression.trim() ? `$$
${data.expression.trim()}
$$` : null;
        break;
      case "table": {
        const rows = (block.children ?? []).filter((row) => row.type === "table_row").map((row) => field(row).cells ?? []);
        if (!rows.length)
          break;
        const width = Math.max(...rows.map((row) => row.length), 1);
        const line = (row) => `| ${Array.from({ length: width }, (_, i) => cell(row[i])).join(" | ")} |`;
        out = [line(rows[0]), `| ${Array.from({ length: width }, () => "---").join(" | ")} |`, ...rows.slice(1).map(line)].join(`
`);
        break;
      }
      case "bookmark":
      case "embed":
      case "link_preview": {
        const url = data.url;
        if (isHttp(url))
          out = `[${richText(data.caption).trim() || url}](${url})`;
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
        out = null;
    }
    if (out)
      parts.push({ text: out, list: LIST_TYPES.has(block.type) });
  }
  let markdown = "";
  parts.forEach((part, i) => {
    if (i > 0)
      markdown += part.list && parts[i - 1].list ? `
` : `

`;
    markdown += part.text;
  });
  return { markdown, childPages };
}
function pageTitle(page) {
  const properties = page.properties && typeof page.properties === "object" ? Object.values(page.properties) : [];
  const title = properties.find((property) => property?.type === "title");
  return (Array.isArray(title?.title) ? title.title.map((item) => item?.plain_text ?? "").join("") : "").replace(/\s+/g, " ").trim();
}

class NotionError extends Error {
  status;
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

class BudgetError extends Error {
}

class NotionClient {
  http;
  secret;
  signal;
  options;
  nextAt = 0;
  deadline = Date.now() + 10 * 60000 - 45000;
  requests = 0;
  constructor(http, secret, signal, options) {
    this.http = http;
    this.secret = secret;
    this.signal = signal;
    this.options = options;
  }
  async get(path) {
    for (let attempt = 0;; attempt++) {
      if (this.requests >= (this.options.maxRequests ?? NOTION_MAX_REQUESTS))
        throw new BudgetError("request budget of this run used up");
      const wait = this.nextAt - Date.now();
      if (Math.max(Date.now(), this.nextAt) >= this.deadline)
        throw new BudgetError("run deadline reached");
      if (wait > 0)
        await sleep(wait, this.signal);
      this.nextAt = Date.now() + (this.options.minIntervalMs ?? MIN_INTERVAL_MS);
      this.requests++;
      const res = await this.http.getJson(`${NOTION_API}${path}`, {
        headers: { "Notion-Version": NOTION_VERSION },
        auth: { secret: this.secret },
        signal: this.signal
      });
      if (res.ok && res.data !== null)
        return res.data;
      if ((res.status === 429 || res.status >= 500) && attempt < MAX_RETRIES) {
        const after = res.headers.get("retry-after")?.trim() ?? "";
        const delay = /^\d+$/.test(after) ? Number(after) * 1000 : /GMT$/i.test(after) ? Date.parse(after) - Date.now() : NaN;
        this.nextAt = Math.max(this.nextAt, Date.now() + (Number.isNaN(delay) ? 1000 * 2 ** attempt : delay));
        continue;
      }
      if (res.status === 429)
        throw new BudgetError("Notion retry budget used up");
      throw new NotionError(`Notion returned HTTP ${res.status}`, res.status);
    }
  }
  async children(id, nesting = 0) {
    const blocks = [];
    let cursor = null;
    const cursors = new Set;
    do {
      const query = cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : "";
      const page = await this.get(`/blocks/${encodeURIComponent(id)}/children?page_size=100${query}`);
      if (!Array.isArray(page.results) || page.has_more !== undefined && typeof page.has_more !== "boolean") {
        throw new Error("Invalid Notion block list");
      }
      for (const raw of page.results) {
        if (!raw || typeof raw.id !== "string" || !raw.id || typeof raw.type !== "string" || !raw.type)
          throw new Error("Invalid Notion block");
        blocks.push(raw);
      }
      cursor = page.has_more === true && typeof page.next_cursor === "string" ? page.next_cursor : null;
      if (page.has_more === true) {
        if (!cursor?.trim() || cursors.has(cursor))
          throw new Error("Missing or repeated Notion cursor");
        cursors.add(cursor);
      }
    } while (cursor);
    for (const block of blocks) {
      if (block.has_children !== true || block.type === "child_page" || block.type === "child_database")
        continue;
      if (nesting >= MAX_BLOCK_NESTING)
        throw new Error("Nested blocks exceed the read limit");
      block.children = await this.children(block.id, nesting + 1);
    }
    return blocks;
  }
}
function notionImporter(options = {}) {
  return {
    id: "notion",
    name: "Notion pages",
    description: "Notion pages under root pages you name, child pages included, converted to Markdown. Needs a Notion integration token in the vault.",
    sourceSchema: NotionSource,
    fetch: (source, ctx) => fetchNotion(source, ctx, options)
  };
}
async function fetchNotion(source, ctx, options) {
  const { signal, log, storage } = ctx;
  const client = new NotionClient(ctx.http, source.tokenSecret, signal, options);
  const roots = [...new Set(source.pages.map((page) => notionPageId(page)))];
  const keyPrefix = `notion:${sha256Hex3(`${source.tokenSecret}
${[...roots].sort().join(",")}`).slice(0, 16)}:`;
  const kept = new Set;
  const documents = [];
  const unchanged = [];
  const visited = new Set;
  const queue = roots.map((id) => ({ id, depth: 0 }));
  const cursorKey = keyPrefix + "cursor";
  const offset = storage.get(cursorKey) ?? 0;
  let complete = offset === 0;
  let count = 0;
  let resume = 0;
  while (queue.length) {
    if (signal.aborted) {
      complete = false;
      break;
    }
    const { id, depth } = queue.shift();
    if (visited.has(id))
      continue;
    if (count >= source.maxPages) {
      complete = false;
      resume = visited.size;
      log.info("notion: more pages than the cap; the rest waits", { cap: source.maxPages });
      break;
    }
    visited.add(id);
    const key = `${keyPrefix}${id}`;
    const stored = storage.get(key);
    const enqueue = (children) => {
      if (depth < source.maxDepth) {
        for (const child of children)
          if (!visited.has(child))
            queue.push({ id: child, depth: depth + 1 });
      }
    };
    if (visited.size <= offset) {
      enqueue(stored?.children ?? []);
      continue;
    }
    count++;
    try {
      const page = await client.get(`/pages/${dashed(id)}`);
      if (page.archived === true || page.in_trash === true)
        continue;
      kept.add(key);
      const edited = typeof page.last_edited_time === "string" ? page.last_edited_time : "";
      let children;
      if (stored && edited && stored.edited === edited && stored.readAt - Date.parse(edited) >= 60000 && ctx.previous.get(id) === stored.hash) {
        unchanged.push(id);
        children = stored.children;
      } else {
        const rendered = renderBlocks(await client.children(dashed(id)));
        const title = pageTitle(page);
        const doc = {
          path: id,
          content: title ? `# ${title}

${rendered.markdown}` : rendered.markdown,
          format: "markdown",
          ...title ? { title } : {},
          ...isHttp(page.url) ? { sourceUrl: page.url } : {}
        };
        if (isUnchanged(ctx.previous, doc))
          unchanged.push(id);
        else
          documents.push(doc);
        children = [...new Set(rendered.childPages.map((child) => child.id))];
        remember(storage, key, { edited, readAt: Date.now(), hash: contentHash(doc.content), children });
      }
      enqueue(children);
    } catch (err) {
      complete = false;
      if (err instanceof BudgetError) {
        resume = visited.size - 1;
        log.warn(`notion: ${err.message}; the rest waits`, { requests: client.requests });
        break;
      }
      if (signal.aborted)
        break;
      kept.add(key);
      log.warn("notion: page not read", {
        page: id,
        reason: err instanceof NotionError && err.status === 404 ? "not found or not shared with the integration" : errorMessage(err)
      });
    }
  }
  if (resume)
    remember(storage, cursorKey, resume);
  else if (offset)
    storage.delete(cursorKey);
  if (complete)
    forgetOthers(storage, keyPrefix, kept);
  log.info("notion: source read", { pages: visited.size, requests: client.requests, changed: documents.length, unchanged: unchanged.length, complete });
  return { documents, unchanged, complete };
}

// plugins/kb-sync/src/web.ts
import { sha256Hex as sha256Hex4, z as z3 } from "@tgseek/sdk";

// lib/xml.ts
function xmlRoot(xml, visitSitemap) {
  const token = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE\s[^\[>]*(?:\[[\s\S]*?\]\s*)?>|<!\[CDATA\[[\s\S]*?\]\]>|<(\/?)([\p{L}\p{M}\p{N}_:.-]+)((?:\s+[\p{L}\p{M}\p{N}_:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>|[^<]+/uy;
  const stack = [];
  let root = "";
  let doctype = false;
  const invalid = () => {
    throw new Error("Invalid or incomplete XML");
  };
  while (token.lastIndex < xml.length) {
    const match = token.exec(xml);
    if (!match)
      throw new Error("Malformed XML token");
    const raw = match[0];
    const name = match[2];
    if (!name) {
      if (raw.startsWith("<!--") || raw.startsWith("<?"))
        continue;
      if (raw.startsWith("<!DOCTYPE")) {
        if (root || doctype)
          invalid();
        doctype = true;
        continue;
      }
      if (raw.trim() && (!stack.length || visitSitemap && stack.length <= 2))
        invalid();
      continue;
    }
    if (match[1]) {
      const open = stack.pop();
      if (!open || open.name !== name || match[3] || match[4])
        throw new Error("Unmatched XML closing tag");
      visitSitemap?.(name, stack.length, xml.slice(open.start, match.index));
    } else {
      if (!stack.length) {
        if (root)
          invalid();
        root = name;
      }
      if (match[4])
        visitSitemap?.(name, stack.length, "");
      else
        stack.push({ name, start: token.lastIndex });
    }
  }
  if (!root || stack.length)
    invalid();
  return root;
}

// plugins/kb-sync/src/web.ts
var WEB_MAX_PAGE_BYTES = 2 * 1024 * 1024;
var MAX_SITEMAP_BYTES = 8 * 1024 * 1024;
var WEB_MAX_CHILD_SITEMAPS = 50;
var PARALLEL2 = 4;
var HttpUrl = z3.url({ protocol: /^https?$/ });
var WebSource = z3.object({
  pages: z3.array(HttpUrl).max(100).default([]).describe("Page addresses to import, one per entry"),
  sitemap: HttpUrl.optional().describe("Address of a sitemap.xml; a sitemap index is followed one level deep"),
  pathPrefix: z3.string().trim().regex(/^\/[^\s]*$/, "Start with /").max(200).optional().describe("Only take sitemap entries whose path starts with this, such as /docs/"),
  maxPages: z3.number().int().min(1).max(500).default(100).describe("Most pages taken per run (at most 500)")
}).refine((source) => source.pages.length > 0 || source.sitemap !== undefined, "Enter at least one page address or a sitemap");
function normalize(address) {
  try {
    const url = new URL(address.trim());
    if (url.protocol !== "https:" && url.protocol !== "http:")
      return null;
    url.hash = "";
    return url;
  } catch {
    return null;
  }
}
function webDocPath(url) {
  const parts = url.pathname.split("/").filter(Boolean);
  if (!parts.length || url.pathname.endsWith("/"))
    parts.push("index");
  const last = parts.pop().replace(/\.(?:x?html?|php|aspx?|jsp)$/i, "") || "index";
  const path = docPath([url.host.replace(":", "-"), ...parts, last]);
  return path && url.search ? withSuffix(path, "-q" + sha256Hex4(url.search).slice(0, 8)) : path;
}
function withSuffix(path, suffix) {
  const start = path.lastIndexOf("/") + 1;
  return path.slice(0, start) + Array.from(path.slice(start)).slice(0, MAX_SEGMENT - suffix.length).join("") + suffix;
}
function parseSitemap(xml) {
  const locations = [];
  let complete = true;
  let entry;
  let loc;
  const root = xmlRoot(xml, (name, depth, body) => {
    if ((name === "url" || name === "sitemap") && depth !== 1)
      throw new Error("Nested sitemap entry");
    if (name === "loc" && depth !== 2)
      throw new Error("Misplaced sitemap location");
    if (depth === 2 && name === "loc") {
      const value = body.trim();
      const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(value);
      if (loc !== undefined || !cdata && value.includes("<"))
        throw new Error("Invalid sitemap location");
      loc = (cdata ? cdata[1] : decodeEntities(value)).trim();
    }
    if (depth === 1) {
      if (loc === undefined || entry && name !== entry)
        throw new Error("Invalid sitemap entry");
      entry = name;
      if (/^https?:\/\//i.test(loc) && !/\s/.test(loc) && normalize(loc))
        locations.push(loc);
      else
        complete = false;
      loc = undefined;
    }
  });
  const index = root === "sitemapindex";
  if (!index && root !== "urlset" || entry && entry !== (index ? "sitemap" : "url"))
    throw new Error("Invalid sitemap");
  return { index, locations, complete };
}
function looksLikeHtml(text) {
  const head = text.slice(0, 4096).replace(/^\uFEFF/, "").trimStart().toLowerCase();
  if (head.startsWith("<!doctype html"))
    return true;
  return /<html[\s>]/.test(head) || /<head[\s>]/.test(head) || /<body[\s>]/.test(head);
}
function isHtmlResponse(headers, text) {
  const type = headers.get("content-type");
  return type ? /^\s*(?:text\/html|application\/xhtml\+xml)\b/i.test(type) : looksLikeHtml(text);
}
function titleOf(html) {
  const match = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html.slice(0, 64 * 1024));
  const title = match ? decodeEntities(match[1].replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim() : "";
  return title ? title.slice(0, 200) : undefined;
}
function webImporter() {
  return {
    id: "web",
    name: "Web pages",
    description: "Pages from a list of addresses and/or a sitemap, limited to the hosts of the addresses you enter.",
    sourceSchema: WebSource,
    fetch: fetchWeb
  };
}
async function fetchWeb(source, ctx) {
  const { http, signal, log } = ctx;
  let complete = true;
  const fail = (what, address, reason) => {
    complete = false;
    log.warn(`web: ${what} not read`, { host: URL.parse(address)?.host ?? "", reason });
  };
  const keyPrefix = `web:${sha256Hex4(JSON.stringify([[...source.pages].sort(), source.sitemap ?? "", source.pathPrefix ?? ""])).slice(0, 16)}:`;
  const entered = [...source.pages, ...source.sitemap ? [source.sitemap] : []];
  const hosts = new Set(entered.map((address) => normalize(address)?.hostname).filter((host) => Boolean(host)));
  const candidates = [];
  const queued = new Set;
  const add = (address, fromSitemap) => {
    const url = normalize(address);
    if (!url || !hosts.has(url.hostname))
      return;
    if (fromSitemap && source.pathPrefix && !url.pathname.startsWith(source.pathPrefix))
      return;
    if (queued.has(url.href))
      return;
    queued.add(url.href);
    candidates.push(url);
  };
  for (const page of source.pages)
    add(page, false);
  const readSitemap = async (address) => {
    try {
      const res = await http.getText(address, { signal, maxBytes: MAX_SITEMAP_BYTES, headers: { accept: "application/xml, text/xml;q=0.9, */*;q=0.5" } });
      if (!res.ok) {
        fail("sitemap", address, `HTTP ${res.status}`);
        return null;
      }
      if (!hosts.has(URL.parse(res.url)?.hostname ?? "")) {
        fail("sitemap", address, "redirected to another host");
        return null;
      }
      const map = parseSitemap(res.text);
      if (!map.complete)
        fail("sitemap entry", address, "invalid location URL");
      return map;
    } catch (err) {
      fail("sitemap", address, errorMessage(err));
      return null;
    }
  };
  if (source.sitemap) {
    const root = await readSitemap(source.sitemap);
    if (root?.index) {
      const children = root.locations.filter((loc) => hosts.has(normalize(loc)?.hostname ?? ""));
      if (children.length > WEB_MAX_CHILD_SITEMAPS)
        fail("sitemap index", source.sitemap, `more than ${WEB_MAX_CHILD_SITEMAPS} sitemaps`);
      const mapOffset = children.length > WEB_MAX_CHILD_SITEMAPS ? (ctx.storage.get(keyPrefix + "maps") ?? 0) % children.length : 0;
      for (const child of children.slice(mapOffset, mapOffset + WEB_MAX_CHILD_SITEMAPS)) {
        if (signal.aborted)
          break;
        const map = await readSitemap(child);
        if (map?.index)
          fail("sitemap", child, "nested index");
        else if (map)
          for (const loc of map.locations)
            add(loc, true);
      }
      if (children.length > WEB_MAX_CHILD_SITEMAPS) {
        const pageOffset = ctx.storage.get(keyPrefix + "cursor") ?? 0;
        if (pageOffset + source.maxPages >= candidates.length) {
          remember(ctx.storage, keyPrefix + "maps", mapOffset + WEB_MAX_CHILD_SITEMAPS >= children.length ? 0 : mapOffset + WEB_MAX_CHILD_SITEMAPS);
        }
      }
    } else if (root) {
      for (const loc of root.locations)
        add(loc, true);
    }
  }
  if (candidates.length > source.maxPages) {
    complete = false;
    log.info("web: more pages than the cap; the rest waits", { pages: candidates.length, cap: source.maxPages });
  }
  const keyOf = (url) => `${keyPrefix}${sha256Hex4(url.href).slice(0, 24)}`;
  const kept = new Set;
  const PAGE_ACCEPT = "text/html, application/xhtml+xml;q=0.9, */*;q=0.5";
  const counts = new Map;
  for (const url of candidates) {
    const key = pathKey(webDocPath(url) ?? "");
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  candidates.sort((a, b) => a.href < b.href ? -1 : a.href > b.href ? 1 : 0);
  const selected = takeWindow(candidates, source.maxPages, ctx.storage, keyPrefix + "cursor");
  const window = selected.items;
  const outcomes = await mapPool(window, PARALLEL2, signal, async (url) => {
    let path = webDocPath(url);
    if (!path)
      return "skip";
    if (counts.get(pathKey(path)) > 1)
      path = withSuffix(path, "-" + sha256Hex4(url.href).slice(0, 16));
    const key = keyOf(url);
    kept.add(key);
    const stored = ctx.storage.get(key);
    const conditional = {};
    if (stored && ctx.previous.get(path) === stored.hash) {
      if (stored.etag)
        conditional["if-none-match"] = stored.etag;
      if (stored.lastModified)
        conditional["if-modified-since"] = stored.lastModified;
    }
    try {
      const get = (extra) => http.getText(url.href, { signal, maxBytes: WEB_MAX_PAGE_BYTES, headers: { accept: PAGE_ACCEPT, ...extra } });
      let res = await get(conditional);
      if (res.status === 304) {
        if (Object.keys(conditional).length && ctx.previous.has(path))
          return { unchanged: path };
        res = await get({});
      }
      if (res.status === 404 || res.status === 410)
        return "gone";
      if (!res.ok) {
        fail("page", url.href, `HTTP ${res.status}`);
        return "fail";
      }
      if (!hosts.has(URL.parse(res.url)?.hostname ?? "")) {
        log.info("web: page redirects to another host; skipped", { host: url.host });
        return "skip";
      }
      if (!isHtmlResponse(res.headers, res.text)) {
        log.info("web: not an HTML page; skipped", { host: url.host, type: res.headers.get("content-type") ?? "" });
        return "skip";
      }
      const etag = res.headers.get("etag") ?? undefined;
      const lastModified = res.headers.get("last-modified") ?? undefined;
      if (etag || lastModified) {
        remember(ctx.storage, key, { ...etag ? { etag } : {}, ...lastModified ? { lastModified } : {}, hash: contentHash(res.text) });
      } else if (stored) {
        ctx.storage.delete(key);
      }
      const title = titleOf(res.text);
      return { path, content: res.text, format: "html", sourceUrl: url.href, ...title ? { title } : {} };
    } catch (err) {
      if (signal.aborted)
        return "fail";
      if (isTooLarge(err)) {
        log.info("web: page larger than the cap skipped", { host: url.host, path: url.pathname, maxBytes: WEB_MAX_PAGE_BYTES });
        return ctx.previous.has(path) ? { unchanged: path } : "skip";
      }
      fail("page", url.href, errorMessage(err));
      return "fail";
    }
  });
  const documents = [];
  const unchanged = [];
  const paths = new Set;
  for (const outcome of outcomes) {
    if (!outcome || typeof outcome === "string")
      continue;
    const path = "unchanged" in outcome ? outcome.unchanged : outcome.path;
    if (paths.has(pathKey(path)))
      continue;
    paths.add(pathKey(path));
    if ("unchanged" in outcome || isUnchanged(ctx.previous, outcome))
      unchanged.push(path);
    else
      documents.push(outcome);
  }
  if (outcomes.length < window.length || outcomes.includes(undefined))
    complete = false;
  complete &&= !signal.aborted;
  if (!signal.aborted && !outcomes.includes("fail") && !outcomes.includes(undefined))
    selected.commit();
  if (complete)
    forgetOthers(ctx.storage, keyPrefix, kept);
  log.info("web: source read", { pages: candidates.length, changed: documents.length, unchanged: unchanged.length, complete });
  return { documents, unchanged, complete };
}

// plugins/kb-sync/src/index.ts
var src_default = definePlugin({
  id: "kb-sync",
  name: "Knowledge Sync",
  description: "Keep web pages, a GitHub documentation folder and Notion pages in the knowledge base, refreshed on a schedule.",
  names: { "zh-CN": "\u77E5\u8BC6\u5E93\u540C\u6B65" },
  descriptions: { "zh-CN": "\u6309\u8BA1\u5212\u5C06\u7F51\u9875\u3001GitHub \u6587\u6863\u76EE\u5F55\u548C Notion \u9875\u9762\u540C\u6B65\u5230\u77E5\u8BC6\u5E93\u3002" },
  version: "1.0.3",
  risk: "elevated",
  category: "productivity",
  permissions: {
    network: ["*"],
    secrets: ["github_token", "notion_token"],
    storage: ["plugin"],
    automation: ["provider:kb-import"]
  },
  setup(api) {
    api.provide("kb-importer", defineKbImporter(webImporter()));
    api.provide("kb-importer", defineKbImporter(githubImporter()));
    api.provide("kb-importer", defineKbImporter(notionImporter()));
  }
});
export {
  GITHUB_API,
  GITHUB_MAX_FILE_BYTES,
  GithubSource,
  NOTION_API,
  NOTION_MAX_REQUESTS,
  NOTION_VERSION,
  NotionSource,
  WEB_MAX_CHILD_SITEMAPS,
  WEB_MAX_PAGE_BYTES,
  WebSource,
  contentHash,
  decodeBlob,
  src_default as default,
  docPath,
  githubImporter,
  isHtmlResponse,
  isTooLarge,
  isUnchanged,
  looksLikeHtml,
  notionImporter,
  notionPageId,
  pageTitle,
  parseSitemap,
  renderBlocks,
  richText,
  webDocPath,
  webImporter
};
