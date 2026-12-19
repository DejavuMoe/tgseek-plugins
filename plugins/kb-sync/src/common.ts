/**
 * Helpers shared by the three importers of `kb-sync`: document paths the core
 * accepts, the content hash `ctx.previous` holds, oversized answers, a small worker
 * pool, and storage writes that never fail a run.
 *
 * The core (`src/kb/sync.ts`) turns `PluginKbDocument.path` into a file under
 * the source's folder: every segment reduced to letters, digits, `.`, `_` and
 * `-`, at most six levels, at most 400 characters, `.md` appended. Paths built
 * here already fit that rule, so the core never drops a document for its path.
 */
import { sha256Hex, type PluginKbDocument, type PluginStorage } from "@tgseek/sdk";

/** Levels the core keeps below the source folder. */
export const MAX_PATH_DEPTH = 6;
/** Characters per segment; six of them stay below the core's 400-character limit. */
export const MAX_SEGMENT = 60;

/** Selects a capped window and returns a commit that advances only after its caller succeeds. */
export function takeWindow<T>(items: T[], cap: number, storage: PluginStorage, key: string): { items: T[]; commit: () => void } {
  if (items.length <= cap) return { items, commit: () => undefined };
  const start = (storage.get<number>(key) ?? 0) % items.length;
  const window = items.slice(start, start + cap);
  return { items: window, commit: () => { remember(storage, key, (start + window.length) % items.length); } };
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** One path segment: decoded, reduced to letters, digits, `.`, `_`, `-`; empty when nothing is left. */
export function segment(raw: string): string {
  let text = raw;
  try {
    text = decodeURIComponent(raw);
  } catch {
    // Not percent-encoded: use it as it is.
  }
  return Array.from(text.normalize("NFC").replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^[-.]+|[-.]+$/g, ""))
    .slice(0, MAX_SEGMENT)
    .join("");
}

/**
 * Joins segments into a document path the core accepts. Deeper paths keep
 * their first five levels; the rest is folded into the sixth with `-`, so the
 * path stays stable and unique. Null when no segment has a usable character.
 */
export function docPath(segments: readonly string[]): string | null {
  const clean = segments.map(segment).filter(Boolean);
  if (!clean.length) return null;
  if (clean.length > MAX_PATH_DEPTH) {
    const tail = clean.splice(MAX_PATH_DEPTH - 1).join("-");
    clean.push(Array.from(tail).slice(-MAX_SEGMENT).join("").replace(/^[-.]+/, "") || "page");
  }
  return clean.join("/");
}

/**
 * The file name the core makes of a path: it drops `.md`, `.markdown`,
 * `.html`, `.htm` and `.txt` from the last segment before adding `.md`, so
 * `a.md` and `a.txt` would land in one file. Importers keep the first.
 */
export function pathKey(path: string): string {
  return path.replace(/\.(md|markdown|html?|txt)$/i, "");
}

/** What `ctx.previous` holds for a delivered document: the SHA-256 (hex) of its `content`. */
export function contentHash(content: string): string {
  return sha256Hex(content);
}

/** Whether the last successful run delivered exactly this content at this path. */
export function isUnchanged(previous: ReadonlyMap<string, string>, doc: Pick<PluginKbDocument, "path" | "content">): boolean {
  return previous.get(doc.path) === contentHash(doc.content);
}

/** The host refused a 2xx answer larger than `maxBytes` (`ConnectorTooLargeError`): a lasting condition, not a failure. */
export function isTooLarge(err: unknown): boolean {
  return err instanceof Error && err.name === "ConnectorTooLargeError";
}

/** Runs `fn` over `items` with at most `limit` calls at a time; results keep the order of `items`. Stops starting work once `signal` aborts. */
export async function mapPool<T, R>(items: readonly T[], limit: number, signal: AbortSignal, fn: (item: T, index: number) => Promise<R>): Promise<Array<R | undefined>> {
  const results: Array<R | undefined> = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length && !signal.aborted) {
      const index = next++;
      results[index] = await fn(items[index]!, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** Resolves after `ms`, or rejects as soon as `signal` aborts. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason ?? new Error("aborted"));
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

/**
 * Storage only saves downloads on a later run: a value that cannot be written
 * (quota, size) is dropped, and the next run downloads that document again.
 */
export function remember(storage: PluginStorage, key: string, value: unknown): boolean {
  try {
    storage.set(key, value);
    return true;
  } catch {
    return false;
  }
}

/** Removes the keys under `prefix` that this run did not keep. */
export function forgetOthers(storage: PluginStorage, prefix: string, keep: ReadonlySet<string>): void {
  try {
    for (const key of storage.keys(prefix)) if (!keep.has(key)) storage.delete(key);
  } catch {
    // Cleaning up is best effort.
  }
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Decodes the XML/HTML character references used in sitemaps and titles. */
export function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code: string) => {
    if (code[0] === "#") {
      const n = code[1] === "x" || code[1] === "X" ? Number.parseInt(code.slice(2), 16) : Number.parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : match;
    }
    return ENTITIES[code.toLowerCase()] ?? match;
  });
}
