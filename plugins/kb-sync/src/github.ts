/**
 * `github` importer: the documentation folder of a GitHub repository.
 *
 * Reads the REST API with GET only: the repository (for its default branch
 * when no ref is given), the git tree of the ref with `recursive=1`, then the
 * blobs of the files that changed. A file whose blob SHA is the one the plugin
 * stored when it last delivered the file, and whose delivered copy is still
 * what the core holds (`ctx.previous`), is reported as unchanged and not
 * downloaded: a run of an unchanged repository costs one or two requests,
 * which keeps the 60 requests an hour of an anonymous client usable.
 *
 * An optional token is a vault secret (kind `github_token`) attached with
 * `auth: { secret }`; the plugin never sees its value.
 */
import { SECRET_NAME_RE, sha256Hex, z, type PluginKbDocument, type PluginKbFetchContext, type PluginKbFetchResult, type PluginKbImporter } from "@tgseek/sdk";
import { contentHash, docPath, errorMessage, forgetOthers, isTooLarge, isUnchanged, mapPool, pathKey, remember, takeWindow } from "./common.ts";

export const GITHUB_API = "https://api.github.com";
/**
 * Larger files are skipped: documentation that big is rarely a single document. Being too large is lasting, not
 * a failure: the run stays complete, and a copy the knowledge base already has is kept (listed as unchanged).
 */
export const GITHUB_MAX_FILE_BYTES = 1024 * 1024;
/** A blob answer carries the file as base64 inside JSON: room for a file of the cap above. */
const GITHUB_MAX_BLOB_RESPONSE_BYTES = 2 * 1024 * 1024;
const PARALLEL = 4;
const HEADERS = { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" };

export const GithubSource = z.object({
  repo: z.string().trim().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "Use owner/repository").describe("GitHub repository, owner/name"),
  ref: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[^\s~^:?*[\\]+$/, "Not a branch, tag or commit")
    .optional()
    .describe("Branch, tag or commit; the default branch when empty"),
  path: z
    .string()
    .trim()
    .max(200)
    .regex(/^[^\s]*$/, "No spaces")
    .refine((path) => !path.split("/").includes(".."), "No .. in the folder")
    .default("docs")
    .describe("Folder to import, such as docs; empty for the whole repository"),
  extensions: z
    .array(z.string().trim().regex(/^\.[A-Za-z0-9]{1,10}$/, "Such as .md"))
    .min(1)
    .max(10)
    .default([".md", ".mdx", ".txt"])
    .describe("File extensions to import"),
  maxFiles: z.number().int().min(1).max(500).default(200).describe("Most files taken per run (at most 500)"),
  tokenSecret: z
    .string()
    .regex(SECRET_NAME_RE, "Not a vault secret name")
    .optional()
    .describe("Vault secret (kind github_token, released to plugin:kb-sync) for a private repository or a higher rate limit"),
});
export type GithubSource = z.output<typeof GithubSource>;

interface TreeEntry {
  path?: unknown;
  mode?: unknown;
  type?: unknown;
  sha?: unknown;
  size?: unknown;
}

interface Stored {
  /** Blob SHA of the file when it was last delivered. */
  sha: string;
  /** SHA-256 of the content of that delivery: only while `ctx.previous` holds it is the file skipped. */
  hash: string;
}

class GithubError extends Error {
  constructor(message: string, readonly status: number, readonly rateLimited = false) {
    super(message);
  }
}

const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

/** Decodes the base64 content of a blob; null for binary data. */
export function decodeBlob(content: string): string | null {
  const binary = atob(content.replace(/\s+/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  if (bytes.includes(0)) return null;
  return new TextDecoder("utf-8").decode(bytes).replace(/^\uFEFF/, "");
}

export function githubImporter(): PluginKbImporter<GithubSource> {
  return {
    id: "github",
    name: "GitHub repository",
    description: "The documentation folder of a GitHub repository (Markdown and text files), read through the REST API.",
    sourceSchema: GithubSource,
    fetch: fetchGithub,
  };
}

async function fetchGithub(source: GithubSource, ctx: PluginKbFetchContext): Promise<PluginKbFetchResult> {
  const { http, signal, log, storage } = ctx;
  const auth = source.tokenSecret ? { secret: source.tokenSecret } : undefined;
  const repo = source.repo;
  const folder = source.path.replace(/^\/+|\/+$/g, "");
  const extensions = source.extensions.map((ext) => ext.toLowerCase());

  const get = async <T>(path: string, maxBytes?: number): Promise<T> => {
    const res = await http.getJson<T>(`${GITHUB_API}${path}`, { headers: HEADERS, signal, ...(auth ? { auth } : {}), ...(maxBytes ? { maxBytes } : {}) });
    if (res.ok && res.data !== null) return res.data;
    const limited = (res.status === 403 || res.status === 429) && (res.headers.get("x-ratelimit-remaining") === "0" || res.headers.has("retry-after"));
    throw new GithubError(limited ? `GitHub rate limit reached (HTTP ${res.status})` : `GitHub returned HTTP ${res.status}`, res.status, limited);
  };

  let ref = source.ref;
  if (!ref) {
    try {
      const info = await get<{ default_branch?: unknown }>(`/repos/${repo}`);
      if (typeof info.default_branch !== "string" || !info.default_branch) throw new GithubError("the repository has no default branch", 0);
      ref = info.default_branch;
    } catch (err) {
      // Nothing was listed: fail the run so the core keeps every document and shows the error.
      throw new Error(`GitHub repository ${repo}: ${err instanceof GithubError && err.status === 404 ? "not found, or private without a token" : errorMessage(err)}`);
    }
  }

  let tree: { tree?: unknown; truncated?: unknown };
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
  if (!complete) log.warn("github: the tree is too large for one listing; documents are only added and updated", { repo });

  const prefix = folder ? `${folder}/` : "";
  const files: Array<{ path: string; rel: string; sha: string; oversized: boolean }> = [];
  for (const raw of tree.tree as TreeEntry[]) {
    // Blobs only: no folders, submodules (`commit`) or symbolic links (mode 120000).
    if (!raw || typeof raw.type !== "string" || !["tree", "blob", "commit"].includes(raw.type) ||
        typeof raw.path !== "string" || !raw.path.trim() || typeof raw.sha !== "string" || !raw.sha.trim()) {
      log.warn("github: invalid tree entry", { repo });
      return { complete: false, documents: [], unchanged: [] };
    }
    if (raw.type !== "blob" || raw.mode === "120000") continue;
    if (!raw.path.startsWith(prefix)) continue;
    const dot = raw.path.lastIndexOf(".");
    if (dot < 0 || !extensions.includes(raw.path.slice(dot).toLowerCase())) continue;
    const oversized = typeof raw.size === "number" && raw.size > GITHUB_MAX_FILE_BYTES;
    files.push({ path: raw.path, rel: raw.path.slice(prefix.length), sha: raw.sha, oversized });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (files.length > source.maxFiles) {
    complete = false;
    log.info("github: more files than the cap; the rest waits", { repo, files: files.length, cap: source.maxFiles });
  }

  const keyPrefix = `github:${sha256Hex(`${repo.toLowerCase()}\n${source.ref ?? ""}\n${folder}`).slice(0, 16)}:`;
  const keyOf = (rel: string) => `${keyPrefix}${sha256Hex(rel).slice(0, 24)}`;
  const kept = new Set<string>();
  const documents: PluginKbDocument[] = [];
  const unchanged: string[] = [];
  const paths = new Set<string>();
  let downloads = 0;
  let rateLimited = false;
  let windowFailed = false;
  const pending: Array<{ file: (typeof files)[number]; path: string; key: string }> = [];
  /** Too large to import: keep what the knowledge base has, if anything. */
  const keepOversized = (path: string, file: string, cap: number) => {
    log.info("github: file larger than the cap skipped", { repo, path: file, maxBytes: cap });
    if (ctx.previous.has(path)) unchanged.push(path);
  };

  // Choose the same owner for a normalized path even when colliding files fall in different windows.
  const selected = takeWindow(files, source.maxFiles, storage, keyPrefix + "cursor");
  const window = new Set(selected.items);
  for (const file of files) {
    const path = docPath(file.rel.split("/"));
    if (!path || paths.has(pathKey(path))) {
      log.info("github: file skipped (its path is taken by another file)", { repo, path: file.path });
      continue;
    }
    paths.add(pathKey(path));
    if (!window.has(file)) continue;
    if (file.oversized) {
      keepOversized(path, file.path, GITHUB_MAX_FILE_BYTES);
      continue;
    }
    const key = keyOf(file.rel);
    kept.add(key);
    const stored = storage.get<Stored>(key);
    if (stored && stored.sha === file.sha && ctx.previous.get(path) === stored.hash) unchanged.push(path);
    else pending.push({ file, path, key });
  }

  await mapPool(pending, PARALLEL, signal, async ({ file, path, key }) => {
    if (rateLimited) return;
    try {
      const blob = await get<{ content?: unknown; encoding?: unknown }>(`/repos/${repo}/git/blobs/${file.sha}`, GITHUB_MAX_BLOB_RESPONSE_BYTES);
      downloads++;
      if (blob.encoding !== "base64" || typeof blob.content !== "string") throw new GithubError("unexpected blob encoding", 0);
      const content = decodeBlob(blob.content);
      if (content === null) {
        log.info("github: binary file skipped", { repo, path: file.path });
        return;
      }
      const doc: PluginKbDocument = {
        path,
        content,
        format: file.path.toLowerCase().endsWith(".txt") ? "text" : "markdown",
        sourceUrl: `https://github.com/${repo}/blob/${encodePath(ref)}/${encodePath(file.path)}`,
      };
      if (isUnchanged(ctx.previous, doc)) unchanged.push(path);
      else documents.push(doc);
      remember(storage, key, { sha: file.sha, hash: contentHash(content) } satisfies Stored);
    } catch (err) {
      if (isTooLarge(err)) {
        keepOversized(path, file.path, GITHUB_MAX_BLOB_RESPONSE_BYTES);
        return;
      }
      complete = false;
      windowFailed = true;
      if (err instanceof GithubError && err.rateLimited) {
        // Every further request would fail the same way: stop and keep the rest for the next run.
        rateLimited = true;
        log.warn("github: rate limit reached; the remaining files wait for the next run", { repo });
        return;
      }
      if (!signal.aborted) log.warn("github: file not read", { repo, path: file.path, reason: errorMessage(err) });
    }
  });

  complete &&= !signal.aborted;
  if (!signal.aborted && !windowFailed && !rateLimited) selected.commit();
  // A file that left the folder leaves the storage too (only when the whole folder was listed).
  if (complete) forgetOthers(storage, keyPrefix, kept);
  log.info("github: source read", { repo, ref, files: files.length, downloaded: downloads, changed: documents.length, unchanged: unchanged.length, complete });
  documents.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { documents, unchanged, complete };
}
