/**
 * Helpers shared by the official channel plugins. Everything here is bundled
 * into each plugin's single `.mjs` file: it uses only Web APIs (fetch,
 * WebSocket, Web Crypto, TextEncoder) and the types of `@tgseek/sdk`.
 */
import type { ButtonRows, ChannelInstanceContext, InboundEvent, InboundSink, OutboundMedia } from "@tgseek/sdk";

/** Keep the displayed filename and multipart filename identical, without paths or header delimiters. */
export function uploadFilename(name: string): string {
  const leaf = name.split(/[\\/]/).pop()!.replace(/[\p{Cc}\p{Bidi_Control}"]/gu, "").trim();
  return !leaf || /^\.+$/.test(leaf) ? "file" : leaf.slice(-200).toWellFormed();
}

export function mediaLabel(media: OutboundMedia): string {
  return [media.kind === "audio" ? media.performer : undefined, media.title]
    .map((part) => part?.replace(/[\p{Cc}\p{Bidi_Control}]/gu, "").trim())
    .filter(Boolean).join(" - ").slice(0, 255).toWellFormed();
}

/** Channels without a title field show the metadata once in the caption. */
export function mediaCaption(media: OutboundMedia): string | undefined {
  if (media.kind !== "audio" && media.kind !== "video") return media.caption;
  const label = mediaLabel(media);
  if (!label) return media.caption;
  const caption = media.caption?.trim();
  if (!caption || caption === media.title?.trim()) return label;
  return caption.includes(label) ? caption : `${label}\n${caption}`;
}

/** Ids tgseek accepts as chat, user, message and thread ids (no `:` or whitespace). */
export const RAW_ID_RE = /^[A-Za-z0-9_.@!+=-]{1,128}$/;

export function isRawId(value: unknown): value is string {
  return typeof value === "string" && RAW_ID_RE.test(value);
}

/** Resolves after `ms`, or rejects as soon as `signal` aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Exponential backoff with jitter: 1 s, 2 s, 4 s … capped at `maxMs`. */
export function backoffMs(attempt: number, maxMs = 60_000): number {
  const base = Math.min(maxMs, 1000 * 2 ** Math.min(attempt, 16));
  return Math.round(base / 2 + Math.random() * (base / 2));
}

/** Short-lived connections count as failures even when the handshake succeeded. */
export class ReconnectBackoff {
  private attempt = 0;
  next(connectedAt: number | undefined, now = Date.now(), cap = 60_000, minimum = 0): number {
    if (connectedAt !== undefined && now - connectedAt >= 60_000) this.attempt = 0;
    const attempt = this.attempt++;
    return (attempt ? minimum : 0) + backoffMs(attempt, cap);
  }
}

/** Cancel a waiter without cancelling work shared with other callers. */
export async function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  const cancelled = Promise.withResolvers<never>();
  const abort = () => cancelled.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([promise, cancelled.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export function waitReady(first: Promise<void>, loop: Promise<void>, signal: AbortSignal): Promise<void> {
  const exited = loop.then(() => { throw new Error("connection stopped before startup"); });
  return abortable(Promise.race([first, exited]), signal);
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A small map whose entries expire; used for button contexts, dedup and draft previews. */
export class TtlMap<K, V> {
  private readonly map = new Map<K, { value: V; expiresAt: number }>();
  constructor(private readonly ttlMs: number, private readonly maxEntries = 5000) {}

  get(key: K): V | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.map.delete(key);
      return undefined;
    }
    return entry.value;
  }

  has(key: K): boolean {
    return this.get(key) !== undefined;
  }

  set(key: K, value: V, ttlMs = this.ttlMs): void {
    this.map.delete(key);
    this.map.set(key, { value, expiresAt: Date.now() + ttlMs });
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value as K;
      this.map.delete(oldest);
    }
  }

  delete(key: K): boolean {
    return this.map.delete(key);
  }

  entries(): Array<[K, V]> {
    const now = Date.now();
    const out: Array<[K, V]> = [];
    for (const [key, entry] of this.map) if (entry.expiresAt > now) out.push([key, entry.value]);
    return out;
  }

  clear(): void {
    this.map.clear();
  }

  get size(): number {
    return this.map.size;
  }
}

// ---------------------------------------------------------------- crypto

const encoder = new TextEncoder();

export function utf8(text: string): Uint8Array {
  return encoder.encode(text);
}

export function toHex(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = "";
  for (const b of view) out += b.toString(16).padStart(2, "0");
  return out;
}

export function fromHex(hex: string): Uint8Array | null {
  if (!/^(?:[0-9a-fA-F]{2})*$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

/** Constant-time comparison of two strings (length leaks, content does not). */
export function safeEqual(a: string, b: string): boolean {
  const x = utf8(a);
  const y = utf8(b);
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

export async function hmacHex(algorithm: "SHA-1" | "SHA-256", key: string | Uint8Array, data: string | Uint8Array): Promise<string> {
  const rawKey = typeof key === "string" ? utf8(key) : key;
  const cryptoKey = await crypto.subtle.importKey("raw", rawKey as BufferSource, { name: "HMAC", hash: algorithm }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", cryptoKey, (typeof data === "string" ? utf8(data) : data) as BufferSource);
  return toHex(signature);
}

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", (typeof data === "string" ? utf8(data) : data) as BufferSource));
}

// ---------------------------------------------------------------- HTTP

/** Reads a request body up to `maxBytes` (the host already caps webhook bodies at 1 MiB). */
export async function readBody(req: Request, maxBytes = 1024 * 1024): Promise<Uint8Array | null> {
  const bytes = new Uint8Array(await req.arrayBuffer());
  return bytes.byteLength > maxBytes ? null : bytes;
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", ...headers } });
}

export function text(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
}

/** Reads a response with a size cap (images, files). */
export async function readCapped(res: Response, maxBytes: number): Promise<Uint8Array> {
  const tooLarge = new Error(`file is larger than ${maxBytes} bytes`);
  if (Number(res.headers.get("content-length")) > maxBytes) {
    void res.body?.cancel().catch(() => {});
    throw tooLarge;
  }
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        void reader.cancel().catch(() => {});
        throw tooLarge;
      }
      if (value.byteLength) chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** `api.github.com` matches itself, `*.example.com` any subdomain, `*` everything (mirrors the host's rule). */
export function hostAllowed(patterns: readonly string[], host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, "");
  return patterns.some((pattern) =>
    pattern === "*" || pattern === name || (pattern.startsWith("*.") && name.endsWith(pattern.slice(1)) && name.length > pattern.length - 1));
}

// ---------------------------------------------------------------- WebSocket client

interface SocketConnectOptions {
  headers?: Record<string, string>;
  protocols?: string | string[];
}

export interface ChannelWebSocketLike {
  connect(url: string, options?: SocketConnectOptions): WebSocket;
}

export interface SocketOptions extends SocketConnectOptions {
  /** Allowed hosts for the direct fallback on older cores. */
  hosts: readonly string[];
  /** Older cores refuse explicit proxy mode because they lack WebSocket routing. */
  proxyMode: ChannelInstanceContext["proxyMode"];
  ws?: ChannelWebSocketLike;
  binaryType?: "arraybuffer";
}

/** Uses the core's host checks and routing when it provides the socket facade. */
export function openSocket(url: string, options: SocketOptions): WebSocket {
  const { headers, protocols } = options;
  let socket: WebSocket;
  if (options.ws) {
    socket = options.ws.connect(url, { headers, protocols });
  } else {
    const target = new URL(url);
    if (target.protocol !== "wss:" && target.protocol !== "ws:") throw new Error(`unsupported WebSocket scheme: ${target.protocol}`);
    if (!hostAllowed(options.hosts, target.hostname)) throw new Error(`WebSocket host ${target.hostname} is not in the plugin's network permissions`);
    if (options.proxyMode === "proxy") {
      throw new Error("this transport uses a WebSocket, which cannot be routed through the web proxy; set the instance's proxy mode to direct or use the webhook transport");
    }
    // Bun accepts headers in its WebSocket options; the DOM type omits them.
    socket = headers
      ? new WebSocket(target.href, { headers, protocols } as unknown as string[])
      : new WebSocket(target.href, protocols);
  }
  if (options.binaryType) socket.binaryType = options.binaryType;
  return socket;
}

/** Resolves when the socket opens; rejects when it closes or errors first. */
export function socketOpened(socket: WebSocket, signal: AbortSignal, timeoutMs = 20_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => fail(new Error("WebSocket connection timed out")), timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("error", onError);
      socket.removeEventListener("close", onClose);
      signal.removeEventListener("abort", onAbort);
    };
    const fail = (err: Error) => {
      cleanup();
      try { socket.close(); } catch { /* already closed */ }
      reject(err);
    };
    const onOpen = () => { cleanup(); resolve(); };
    const onError = () => fail(new Error("WebSocket connection failed"));
    const onClose = (ev: CloseEvent) => fail(new Error(`WebSocket closed during connect (${ev.code})`));
    const onAbort = () => fail(new Error("aborted"));
    if (signal.aborted) return onAbort();
    socket.addEventListener("open", onOpen);
    socket.addEventListener("error", onError);
    socket.addEventListener("close", onClose);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Resolves with the close code once the socket is closed (or the signal aborts). */
export function socketClosed(socket: WebSocket, signal: AbortSignal): Promise<number> {
  return new Promise((resolve) => {
    if (socket.readyState === WebSocket.CLOSED) return resolve(1006);
    const onClose = (ev: CloseEvent) => { signal.removeEventListener("abort", onAbort); resolve(ev.code); };
    const onAbort = () => {
      socket.removeEventListener("close", onClose);
      try { socket.close(1000, "instance stopped"); } catch { /* ignore */ }
      resolve(1000);
    };
    if (signal.aborted) return onAbort();
    socket.addEventListener("close", onClose, { once: true });
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function socketText(data: unknown): string {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (data instanceof Uint8Array) return new TextDecoder().decode(data);
  return String(data);
}

// ---------------------------------------------------------------- inbound delivery

/**
 * Delivers events of one instance: through the `start` sink while it is
 * running, otherwise through `ctx.inbound.dispatch` (webhook requests can race
 * a restart). Handler errors are logged, never thrown into a transport loop.
 */
export class Inbound {
  private sink: InboundSink | undefined;
  constructor(private readonly ctx: Pick<ChannelInstanceContext, "inbound" | "log">) {}

  attach(sink: InboundSink): void {
    this.sink = sink;
  }

  detach(): void {
    this.sink = undefined;
  }

  /** Pollers must see delivery failures before committing their cursor. */
  async dispatch(event: InboundEvent): Promise<void> {
    if (this.sink) await this.sink(event);
    else if (!await this.ctx.inbound.dispatch(event)) throw new Error("inbound event was rejected");
  }

  async emit(event: InboundEvent): Promise<void> {
    try {
      await this.dispatch(event);
    } catch (err) {
      this.ctx.log.warn("inbound event was not handled", { type: event.type, err: errorMessage(err) });
    }
  }
}

/** The core checks the first 50 distinct link targets, including hidden ones. */
export function inboundLinks(targets: Iterable<string | undefined>): { links?: string[] } {
  const links = new Set<string>();
  for (const target of targets) {
    if (typeof target !== "string") continue;
    const url = target.trim();
    if (url) links.add(url);
    if (links.size === 50) break;
  }
  return links.size ? { links: [...links] } : {};
}

/** Most reactions one inbound reaction event carries, and the longest one (the core's limits). */
export const MAX_REACTIONS = 20;
export const MAX_REACTION_CHARS = 64;

/** Reactions as an inbound event lists them: deduplicated, without empty or over-long names, at most `MAX_REACTIONS`. */
export function reactionList(names: Iterable<string>): string[] {
  const out: string[] = [];
  for (const name of names) {
    if (typeof name !== "string" || !name || name.length > MAX_REACTION_CHARS || out.includes(name)) continue;
    out.push(name);
    if (out.length === MAX_REACTIONS) break;
  }
  return out;
}

/** Counts button rows/columns the way every platform limits them. */
export function flatButtons(rows: ButtonRows | undefined): Array<{ text: string; data?: string; url?: string; row: number }> {
  const out: Array<{ text: string; data?: string; url?: string; row: number }> = [];
  (rows ?? []).forEach((row, index) => {
    for (const button of row) out.push({ ...button, row: index });
  });
  return out;
}

/** Truncates to `max` characters, marking the cut. */
export function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, Math.max(0, max - 1))}…` : value;
}

/**
 * Keeps message-preview state for platforms that stream by editing a normal
 * message (Discord, Slack, Feishu fallback): `sendDraft` posts a preview and
 * edits it; a matching final `send` into the same conversation adopts the
 * preview (edits it into the final text) so the user never sees a duplicate.
 * Previews that are never adopted (an aborted turn) are deleted.
 */
export interface DraftPreview {
  messageId: string;
  draftId: number;
  lastEditAt: number;
  lastText: string;
  cancelPending?: () => void;
  editing?: Promise<unknown>;
  /** Platform-specific data (a CardKit card id, a sequence number). */
  extra?: Record<string, unknown>;
}

function comparableText(text: string): string {
  // A half-written link is just its label until Markdown, Slack or plain text adds the address.
  return text
    .replace(/\[([^\[\]\n]*)\]\([^)\n]*(?:\)|$)/g, "$1")
    .replace(/<https?:\/\/[^<>|\s]+\|([^<>]*)>/gi, "$1")
    .replace(/ \(https?:\/\/[^)\s]+(?:\)|$)/gi, "")
    .replace(/\[([^\[\]\n]*)\]?$/, "$1")
    .replace(/^[ \t|:]*-[ \t|:+-]*$/gm, " ")
    .replace(/[*_~`]/g, "")
    .replace(/[|\s]+/g, " ")
    .trim();
}

export function matchesPreview(partial: string, finalText: string): boolean {
  const frame = partial.trimEnd().replace(/▌$/, "").trim();
  // A lone opening pipe can only match a table, including the host's fenced rendering.
  if (frame === "|") return /^(?:```\n)?[^|\n]*\|[^\n]*\n[ |:]*-/.test(finalText);
  const prefix = comparableText(frame).replace(/(?:…|\.\.\.)$/, "").trimEnd();
  return prefix.length > 0 && comparableText(finalText).startsWith(prefix);
}

/**
 * Whether a final send finalizes `preview`. Cores from 0.6.21 pass the draft's
 * id on the first message of the final answer (`OutboundOptions.draftId`):
 * that is an exact match, whatever the final text looks like, and a different
 * id is never adopted. Older cores and unrelated sends (a notification) carry
 * no id, so the text-prefix guess stays for them.
 */
export function adoptsPreview(preview: { draftId: number; lastText: string }, finalText: string | undefined, draftId?: number): boolean {
  if (draftId !== undefined) return preview.draftId === draftId;
  return finalText === undefined || matchesPreview(preview.lastText, finalText);
}

export class DraftPreviews {
  private readonly previews = new Map<string, DraftPreview>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly minIntervalMs: number,
    private readonly onOrphan: (chatId: string, preview: DraftPreview) => Promise<unknown>,
    private readonly orphanAfterMs = 120_000,
  ) {}

  static key(chatId: string, threadId?: string): string {
    return `${chatId}\u0000${threadId ?? ""}`;
  }

  get(chatId: string, threadId?: string): DraftPreview | undefined {
    return this.previews.get(DraftPreviews.key(chatId, threadId));
  }

  /** Coalesce throttled frames, even when no more text arrives before the deadline. */
  async update(
    chatId: string, threadId: string | undefined, draftId: number, body: string, signal: AbortSignal | undefined,
    edit: (messageId: string) => Promise<unknown>, onError: (err: unknown) => void,
  ): Promise<boolean> {
    const preview = this.get(chatId, threadId);
    if (!preview || preview.draftId !== draftId) return false;
    while (preview.editing) await preview.editing.catch(() => undefined);
    if (signal?.aborted || this.get(chatId, threadId) !== preview) return true;
    preview.cancelPending?.();
    if (preview.lastText === body) return true;

    const flush = async () => {
      preview.cancelPending?.();
      preview.lastEditAt = Date.now();
      this.touch(chatId, threadId);
      preview.editing = edit(preview.messageId);
      try {
        await preview.editing;
        preview.lastText = body;
      } finally {
        delete preview.editing;
      }
    };
    const delay = preview.lastEditAt + this.minIntervalMs - Date.now();
    if (delay <= 0) {
      await flush();
    } else {
      const timer = setTimeout(() => void flush().catch(onError), delay);
      const cancel = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        delete preview.cancelPending;
      };
      preview.cancelPending = cancel;
      signal?.addEventListener("abort", cancel, { once: true });
    }
    return true;
  }

  put(chatId: string, threadId: string | undefined, preview: DraftPreview): void {
    const key = DraftPreviews.key(chatId, threadId);
    const old = this.previews.get(key);
    old?.cancelPending?.();
    if (old && old.messageId !== preview.messageId) void this.onOrphan(chatId, old).catch(() => undefined);
    this.previews.set(key, preview);
    this.arm(key, chatId);
  }

  /** The preview was just edited in place: it is alive, and is not swept as abandoned while its answer is still written. */
  touch(chatId: string, threadId?: string): void {
    const key = DraftPreviews.key(chatId, threadId);
    if (this.previews.has(key)) this.arm(key, chatId);
  }

  /** Removes and returns the preview a final message should replace. */
  async take(chatId: string, threadId?: string, finalText?: string, draftId?: number): Promise<DraftPreview | undefined> {
    const key = DraftPreviews.key(chatId, threadId);
    const preview = this.previews.get(key);
    if (!preview || !adoptsPreview(preview, finalText, draftId)) return undefined;
    this.previews.delete(key);
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
    preview.cancelPending?.();
    // An edit already sent to the platform must settle before the final edit.
    await preview.editing?.catch(() => undefined);
    return preview;
  }

  clear(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const preview of this.previews.values()) preview.cancelPending?.();
    this.previews.clear();
  }

  private arm(key: string, chatId: string): void {
    clearTimeout(this.timers.get(key));
    const timer = setTimeout(() => {
      const preview = this.previews.get(key);
      this.previews.delete(key);
      this.timers.delete(key);
      preview?.cancelPending?.();
      if (preview) void this.onOrphan(chatId, preview).catch(() => undefined);
    }, this.orphanAfterMs);
    (timer as { unref?: () => void }).unref?.();
    this.timers.set(key, timer);
  }
}
