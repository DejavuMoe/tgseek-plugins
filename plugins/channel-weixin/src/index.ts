/**
 * Personal WeChat (微信 ClawBot) channel for tgseek over Tencent's official
 * iLink Bot API (`https://ilinkai.weixin.qq.com`), the protocol of
 * `@tencent-weixin/openclaw-weixin`:
 *
 * - binding: a QR code shown in the console (`status.qr`), scanned and
 *   confirmed in WeChat; the bot token is kept in this instance's storage and
 *   never reported or logged. A vault secret (kind `weixin_bot_token`) can
 *   supply the token instead;
 * - inbound: `getupdates` HTTP long polling with a persisted cursor;
 * - outbound: `sendmessage`, echoing the latest `context_token` of the user;
 * - "typing…" through `getconfig` + `sendtyping`;
 * - images, voice notes, files and videos from the CDN, AES-128-ECB
 *   encrypted, decrypted in memory;
 * - media uploads (`getuploadurl` → encrypted CDN upload → `sendmessage`) as
 *   image, video or file items (iLink sends no voice notes: audio goes out as
 *   a file).
 *
 * ClawBot conversations are one-to-one, so every chat is private.
 */
import {
  defineChannelDriver,
  definePlugin,
  z,
  type ChannelAdapter,
  type ChannelInstanceContext,
  type ChannelMessagePort,
  type InboundAttachment,
  type InboundImage,
  type InboundMessage,
  type OutboundMedia,
  type OutboundMessage,
} from "@tgseek/sdk";
import { createHash, randomBytes } from "node:crypto";
import { backoffMs, errorMessage, Inbound, isRawId, readCapped, sleep, toHex, TtlMap } from "../../../lib/common.ts";
import { decryptAes128Ecb, encryptAes128Ecb } from "./crypto.ts";
import {
  IlinkClient, IlinkError, UPLOAD_MEDIA_TYPE,
  type CdnMedia, type GetUpdatesResponse, type MessageItem, type QrCode, type QrStatus, type SendMessageResponse, type UploadUrlResponse, type WeixinMessage,
} from "./ilink.ts";

export { decryptAes128Ecb, encryptAes128Ecb, parseAesKey, randomUin } from "./crypto.ts";
export { IlinkClient, IlinkError, parseWeixinApiJson } from "./ilink.ts";

export const PLATFORM = "weixin";
export const MAX_MESSAGE = 4000;
const MAX_CONTEXTS = 4500;
interface SavedContext { token: string; expiresAt: number }

const CONTEXT_TTL_MS = 24 * 3_600_000;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
/** Cap of one inbound file download (voice, file, video). */
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
/** iLink refuses uploads above this size. */
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const MAX_QR_REFRESHES = 5;
/** Bounds of the long-poll timeout the server may ask for, and the slack added on top of it. */
const MIN_POLL_MS = 5_000;
const MAX_POLL_MS = 120_000;
const POLL_SLACK_MS = 10_000;
/** Best-effort lifecycle calls never wait longer than this. */
const NOTIFY_TIMEOUT_MS = 5_000;
/** Every Tencent host: the regional iLink endpoints and the CDN. */
const WEIXIN_HOST = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.weixin\.qq\.com$/i;

export const WeixinConfig = z.object({
  tokenSecret: z.string().min(1).max(64).optional()
    .describe("Optional Vault secret (kind weixin_bot_token); leave empty to bind via QR code in the console"),
  apiBase: z.string().regex(/^https:\/\/[^\s/?#]+$/).default("https://ilinkai.weixin.qq.com").describe("WeChat iLink Bot API origin"),
  cdnBase: z.string().regex(/^https:\/\/[^\s/?#]+(?:\/[^\s?#]*)?$/).default("https://novac2c.cdn.weixin.qq.com/c2c")
    .describe("WeChat iLink encrypted media CDN base URL"),
  botType: z.string().default("3").describe("iLink bot_type parameter for QR code generation"),
  pollTimeoutSec: z.number().int().min(5).max(60).default(35).describe("HTTP long-polling timeout in seconds"),
});
export type WeixinConfig = z.output<typeof WeixinConfig>;

export const CAPABILITIES = {
  richFormat: "plain",
  maxMessageLength: MAX_MESSAGE,
  supportsThreads: false,
  supportsEdit: false,
  supportsDelete: false,
  supportsFiles: true,
  supportsTyping: true,
  supportsButtons: false,
  supportsModeration: false,
} as const;

/** What a QR binding leaves in this instance's storage under `auth`. */
export interface StoredAuth {
  token: string;
  botId?: string;
  userId?: string;
  /** The regional API origin the server named at binding, when it is not the configured one. */
  baseUrl?: string;
}

/** Test seams: shorter waits. */
export interface WeixinDeps {
  /** Pause between QR status polls (default 2 s). */
  qrPollMs?: number;
  /** Upper bound of the retry backoff after a failed call (default 30 s). */
  maxRetryMs?: number;
}

/** Splits text into chunks of at most `max` characters, preferring line breaks, never inside a surrogate pair. */
export function splitText(text: string, max = MAX_MESSAGE): string[] {
  const chars = Array.from(text);
  if (chars.length <= max) return [text];
  const out: string[] = [];
  let start = 0;
  while (start < chars.length) {
    let end = Math.min(start + max, chars.length);
    if (end < chars.length) {
      const nl = chars.lastIndexOf("\n", end - 1);
      if (nl > start + max / 2) end = nl + 1;
    }
    out.push(chars.slice(start, end).join(""));
    start = end;
  }
  return out;
}

/** The iLink item an outbound media kind becomes: images and videos natively, everything else as a file. */
export function itemTypeOf(media: Pick<OutboundMedia, "kind" | "mime" | "filename">): "image" | "video" | "file" {
  const mime = media.mime ?? "";
  const name = media.filename.toLowerCase();
  const image = mime ? /^image\/(?:jpeg|png|gif|webp|bmp)$/.test(mime) : /\.(?:jpe?g|png|gif|webp|bmp)$/.test(name);
  if ((media.kind === "photo" || media.kind === "sticker" || media.kind === "animation") && image) return "image";
  if ((media.kind === "video" || media.kind === "animation") && (mime ? mime.startsWith("video/") : /\.(?:mp4|mov)$/.test(name))) return "video";
  return "file";
}

/** The text of a message: text items, voice transcriptions or the legacy `text` field. */
export function textOf(msg: WeixinMessage): string {
  const parts: string[] = [];
  for (const item of msg.item_list ?? []) {
    if (!item || typeof item !== "object") continue;
    if (item.text_item?.text) parts.push(item.text_item.text);
    else if (item.voice_item?.text) parts.push(item.voice_item.text);
  }
  if (!parts.length && typeof msg.text === "string") parts.push(msg.text);
  return parts.join("\n").trim();
}

export function createWeixinInstance(ctx: ChannelInstanceContext<WeixinConfig>, deps: WeixinDeps = {}): ChannelAdapter {
  const config = ctx.config;
  const qrPollMs = deps.qrPollMs ?? 2000;
  const maxRetryMs = deps.maxRetryMs ?? 30_000;
  const stored = config.tokenSecret ? undefined : ctx.storage.get<StoredAuth>("auth");
  let token: string | undefined = config.tokenSecret ? ctx.secrets.resolve(config.tokenSecret) : stored?.token;
  let botId: string | undefined = stored?.botId;
  const apiUrl = new URL(config.apiBase);
  const cdnUrl = new URL(config.cdnBase);

  /** A server-named origin (`redirect_host`, `baseurl`): https, a Tencent host or the configured one, nothing else. */
  function trustedOrigin(value: unknown): string | undefined {
    if (typeof value !== "string" || !value) return undefined;
    let url: URL;
    try { url = new URL(value); } catch { return undefined; }
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/") return undefined;
    const configured = url.hostname === apiUrl.hostname && url.port === apiUrl.port;
    return configured || (WEIXIN_HOST.test(url.hostname) && !url.port) ? url.origin : undefined;
  }

  /** A complete CDN URL the server returned: https, a Tencent host or the configured CDN host, no credentials. */
  function trustedFullUrl(value: unknown): string | undefined {
    if (typeof value !== "string" || !value) return undefined;
    let url: URL;
    try { url = new URL(value); } catch { return undefined; }
    if (url.protocol !== "https:" || url.username || url.password || url.hash) return undefined;
    const configured = url.hostname === cdnUrl.hostname && url.port === cdnUrl.port;
    return configured || (WEIXIN_HOST.test(url.hostname) && !url.port) ? url.href : undefined;
  }

  let activeBaseUrl: string = (config.tokenSecret ? undefined : trustedOrigin(stored?.baseUrl)) ?? config.apiBase;
  const client = new IlinkClient(ctx.http, () => activeBaseUrl, () => token);
  const inbound = new Inbound(ctx);
  const seen = new TtlMap<string, true>(10 * 60_000, 10_000);
  const contexts = new TtlMap<string, string>(CONTEXT_TTL_MS, 20_000);
  const typingTickets = new TtlMap<string, string>(10 * 60_000, 5_000);
  let running = false;
  /** Whether the account is bound and the last call to WeChat worked; `isRunning` needs both. */
  let connected = false;
  let notifyStarted = false;
  let loop: Promise<void> | undefined;
  let stopper: AbortController | undefined;

  const contextKey = (chatId: string) => `context:${chatId}`;
  let persisted = new Map<string, number>();
  let initialized = false;

  function clearBinding() {
    initialized = false;
    contexts.clear();
    typingTickets.clear();
    persisted.clear();
    seen.clear();
    ctx.storage.delete("cursor");
    for (const key of ctx.storage.keys("context:")) ctx.storage.delete(key);
    ctx.storage.delete("binding");
  }

  function restoreBinding() {
    if (initialized || !token) return;
    const binding = createHash("sha256").update(JSON.stringify([activeBaseUrl, token])).digest("hex");
    const previous = ctx.storage.get("binding");
    if (previous !== undefined && previous !== binding) clearBinding();
    const now = Date.now();
    for (const key of ctx.storage.keys("context:")) {
      let record = ctx.storage.get<SavedContext | string>(key);
      if (typeof record === "string") {
        record = { token: record, expiresAt: now + CONTEXT_TTL_MS };
        if (record.token) ctx.storage.set(key, record);
      }
      if (!record?.token || !(record.expiresAt > now)) ctx.storage.delete(key);
      else persisted.set(key, record.expiresAt);
    }
    persisted = new Map([...persisted].sort((a, b) => a[1] - b[1]));
    prune(MAX_CONTEXTS);
    ctx.storage.set("binding", binding);
    initialized = true;
  }

  function prune(limit: number) {
    for (const [key, expiry] of persisted) {
      if (persisted.size <= limit && expiry > Date.now()) break;
      ctx.storage.delete(key);
      persisted.delete(key);
    }
  }

  function contextTokenOf(chatId: string): string | undefined {
    restoreBinding();
    const cached = contexts.get(chatId);
    if (cached) return cached;
    const record = ctx.storage.get<SavedContext>(contextKey(chatId));
    return record && record.expiresAt > Date.now() ? record.token : undefined;
  }

  const cdn = () => config.cdnBase.replace(/\/+$/, "");

  /** Downloads one CDN object and decrypts it (AES-128-ECB) when it has a key. */
  async function download(url: string, key: string | undefined, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array> {
    let res: Response;
    try {
      res = await ctx.http.fetch(url, signal ? { signal } : {});
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new Error(`WeChat media download failed: ${errorMessage(err).slice(0, 200)}`);
    }
    if (!res.ok) throw new Error(`WeChat media download failed (HTTP ${res.status})`);
    // PKCS#7 adds at most one block to the plaintext.
    const bytes = await readCapped(res, maxBytes + 16);
    const plain = key ? decryptAes128Ecb(bytes, key) : bytes;
    if (plain.byteLength > maxBytes) throw new Error(`file is larger than ${maxBytes} bytes`);
    return plain;
  }

  /** Where to fetch a media object: the server's complete URL when it is trusted, else built from the parameter. */
  function downloadUrlOf(media: CdnMedia | undefined): string | undefined {
    const full = trustedFullUrl(media?.full_url);
    if (full) return full;
    const param = media?.encrypt_query_param;
    return param ? `${cdn()}/download?encrypted_query_param=${encodeURIComponent(param)}` : undefined;
  }

  function imageOf(item: NonNullable<MessageItem["image_item"]>): InboundImage | undefined {
    const url = downloadUrlOf(item.media) ?? trustedFullUrl(item.url);
    if (!url) return undefined;
    const key = item.aeskey || item.media?.aes_key;
    const size = item.mid_size ?? item.hd_size;
    return {
      mime: "image/jpeg",
      ...(size ? { size } : {}),
      load: (signal) => download(url, key, MAX_IMAGE_BYTES, signal),
    };
  }

  /** A voice note, file or video on the CDN as a lazy, decrypting loader. */
  function attachmentOf(kind: InboundAttachment["kind"], media: CdnMedia | undefined, meta: Omit<InboundAttachment, "kind" | "load">): InboundAttachment | undefined {
    const url = downloadUrlOf(media);
    if (!media || !url) return undefined;
    return {
      kind,
      ...meta,
      async load(signal) {
        if (meta.size !== undefined && meta.size > MAX_FILE_BYTES) throw new Error(`file is larger than ${MAX_FILE_BYTES} bytes`);
        return download(url, media.aes_key, MAX_FILE_BYTES, signal);
      },
    };
  }

  function attachmentsOf(msg: WeixinMessage): InboundAttachment[] {
    const out: InboundAttachment[] = [];
    for (const item of msg.item_list ?? []) {
      if (!item || typeof item !== "object") continue;
      let attachment: InboundAttachment | undefined;
      if (item.voice_item) {
        const ms = item.voice_item.playtime;
        attachment = attachmentOf("voice", item.voice_item.media, { mime: "audio/silk", ...(ms ? { durationSec: Math.max(1, Math.round(ms / 1000)) } : {}) });
      } else if (item.file_item) {
        const size = Number(item.file_item.len ?? "");
        attachment = attachmentOf("document", item.file_item.media, {
          ...(item.file_item.file_name ? { filename: item.file_item.file_name } : {}),
          ...(Number.isFinite(size) && size > 0 ? { size } : {}),
        });
      } else if (item.video_item) {
        const ms = item.video_item.play_length;
        attachment = attachmentOf("video", item.video_item.media, { mime: "video/mp4", ...(ms ? { durationSec: Math.max(1, Math.round(ms / 1000)) } : {}) });
      }
      if (attachment) out.push(attachment);
    }
    return out;
  }

  /**
   * Uploads bytes to the CDN for `toUser`: a random AES-128 key and file key,
   * `getuploadurl`, then the encrypted bytes; returns the item's `media`.
   */
  async function upload(toUser: string, type: keyof typeof UPLOAD_MEDIA_TYPE, bytes: Uint8Array): Promise<{ media: CdnMedia; cipherSize: number }> {
    const key = new Uint8Array(randomBytes(16));
    const keyHex = toHex(key);
    const cipher = encryptAes128Ecb(bytes, key);
    const filekey = toHex(new Uint8Array(randomBytes(16)));
    const target = await client.post<UploadUrlResponse>("/ilink/bot/getuploadurl", {
      filekey,
      media_type: UPLOAD_MEDIA_TYPE[type],
      to_user_id: toUser,
      rawsize: bytes.byteLength,
      rawfilemd5: createHash("md5").update(bytes).digest("hex"),
      filesize: cipher.byteLength,
      no_need_thumb: true,
      aeskey: keyHex,
    });
    const uploadUrl = trustedFullUrl(target.upload_full_url)
      ?? (target.upload_param ? `${cdn()}/upload?encrypted_query_param=${encodeURIComponent(target.upload_param)}&filekey=${encodeURIComponent(filekey)}` : undefined);
    if (!uploadUrl) throw new Error("WeChat did not return an upload URL");
    const res = await ctx.http.fetch(uploadUrl, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: cipher as BodyInit,
    });
    if (!res.ok) throw new Error(`WeChat media upload failed (HTTP ${res.status})`);
    const downloadParam = res.headers.get("x-encrypted-param");
    if (!downloadParam) throw new Error("WeChat media upload returned no download parameter");
    return {
      media: { encrypt_query_param: downloadParam, aes_key: Buffer.from(keyHex).toString("base64"), encrypt_type: 1 },
      cipherSize: cipher.byteLength,
    };
  }

  async function sendItems(chatId: string, contextToken: string, items: unknown[]): Promise<string> {
    const clientId = crypto.randomUUID();
    const resp = await client.post<SendMessageResponse>("/ilink/bot/sendmessage", {
      msg: { from_user_id: "", to_user_id: chatId, client_id: clientId, message_type: 2, message_state: 2, context_token: contextToken, item_list: items },
    });
    // A zero id is the proto3 default of "none assigned".
    const assigned = resp.message_id === undefined ? "" : String(resp.message_id);
    return isRawId(assigned) && assigned !== "0" ? assigned : clientId;
  }

  /** The message a user quoted, as the reply target of the new one. */
  function replyToOf(msg: WeixinMessage): InboundMessage["replyTo"] {
    // The payload comes from the network: whatever its shape, a quote must never stop the message it came with.
    try {
      const items: unknown = msg.item_list;
      const ref = Array.isArray(items) ? (items as MessageItem[]).find((item) => item && typeof item === "object" && item.ref_msg && typeof item.ref_msg === "object")?.ref_msg : undefined;
      if (!ref) return undefined;
      const quoted = ref.message_item?.text_item?.text;
      const spoken = ref.message_item?.voice_item?.text;
      const title = ref.title;
      const text = (typeof quoted === "string" ? quoted.trim() : "")
        || (typeof spoken === "string" ? spoken.trim() : "")
        || (typeof title === "string" ? title.trim() : "");
      const raw = ref.svr_id;
      const id = typeof raw === "string" || typeof raw === "number" ? String(raw) : "";
      return { messageId: isRawId(id) && id !== "0" ? id : "quoted", ...(text ? { text } : {}) };
    } catch {
      return undefined;
    }
  }

  async function handleMessage(msg: WeixinMessage): Promise<void> {
    if (msg.message_type === 2) return; // the bot's own message
    const from = msg.from_user_id;
    if (!from || !isRawId(from)) return;
    const id = String(msg.message_id ?? msg.client_id ?? msg.seq ?? `${from}-${msg.create_time_ms ?? ""}`);
    if (seen.has(id)) return;
    if (msg.context_token) {
      const key = contextKey(from);
      if (contextTokenOf(from) !== msg.context_token) typingTickets.delete(from);
      contexts.set(from, msg.context_token);
      try {
        prune(persisted.has(key) ? MAX_CONTEXTS : MAX_CONTEXTS - 1);
        const expiresAt = Date.now() + CONTEXT_TTL_MS;
        ctx.storage.set(key, { token: msg.context_token, expiresAt });
        persisted.delete(key);
        persisted.set(key, expiresAt);
      } catch {
        try { ctx.storage.delete(key); persisted.delete(key); } catch { /* storage unavailable */ }
        ctx.log.warn("WeChat context could not be persisted; using memory for this session");
      }
    }
    const body = textOf(msg);
    const images = (msg.item_list ?? []).flatMap((item) => {
      const image = item?.image_item ? imageOf(item.image_item) : undefined;
      return image ? [image] : [];
    });
    const attachments = attachmentsOf(msg);
    const first = attachments[0];
    const placeholder = images.length ? "[图片]"
      : first?.kind === "voice" ? "[语音]"
        : first?.kind === "video" ? "[视频]"
          : first ? `[文件${first.filename ? ` ${first.filename}` : ""}]` : "";
    const textValue = body || placeholder;
    if (!textValue) return;
    const replyTo = replyToOf(msg);
    const message: InboundMessage = {
      instanceId: ctx.instanceId,
      platform: PLATFORM,
      chatId: from,
      chatType: "private",
      chatTitle: from,
      chatUsername: null,
      messageId: isRawId(id) ? id : String(msg.seq ?? Date.now()),
      sender: { id: from, name: from, isBot: false, kind: "user" },
      kind: body ? "text" : "media",
      text: textValue,
      ...(images.length ? { images } : {}),
      ...(attachments.length ? { attachments } : {}),
      ...(replyTo ? { replyTo } : {}),
      timestampMs: msg.create_time_ms ?? Date.now(),
      raw: msg,
    };
    await inbound.dispatch({ type: "message", message });
    seen.set(id, true);
  }

  /** Shows a QR code in the console until it is confirmed; false after too many expired codes. */
  async function login(signal: AbortSignal): Promise<boolean> {
    for (let refresh = 0; refresh <= MAX_QR_REFRESHES; refresh++) {
      const qr = await client.get<QrCode>(`/ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(config.botType)}`, signal);
      if (!qr.qrcode || !qr.qrcode_img_content) throw new Error("WeChat did not return a QR code");
      connected = false;
      ctx.reportStatus({ state: "awaiting_qr", qr: qr.qrcode_img_content, qrStatus: "wait", message: "Scan with WeChat to bind ClawBot" });
      let scanned = false;
      /** The regional endpoint a `scaned_but_redirect` answer names; the status poll follows it. */
      let pollBase: string | undefined;
      let failures = 0;
      const deadline = Date.now() + 180_000;
      while (Date.now() < deadline) {
        await sleep(failures ? backoffMs(failures, maxRetryMs) : qrPollMs, signal);
        if (Date.now() >= deadline) break;
        let status: QrStatus;
        try {
          status = await client.get<QrStatus>(`/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qr.qrcode)}`, AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, deadline - Date.now()))]), pollBase);
          failures = 0;
        } catch (err) {
          if (signal.aborted) throw err;
          if (++failures >= 5) {
            ctx.reportStatus({ state: "error", error: "WeChat QR status failed repeatedly; check connectivity and restart the instance" });
            return false;
          }
          ctx.log.debug("weixin QR status poll failed", { err: errorMessage(err) });
          continue;
        }
        if (status.status === "scaned_but_redirect") {
          const origin = trustedOrigin(status.redirect_host ? `https://${status.redirect_host}` : undefined);
          if (origin) {
            pollBase = origin;
            ctx.log.info("weixin QR status moved to a regional endpoint", { host: new URL(origin).hostname });
          } else {
            ctx.log.warn("weixin ignored an untrusted QR redirect host");
          }
          if (!scanned) ctx.reportStatus({ state: "awaiting_qr", qr: qr.qrcode_img_content, qrStatus: "scaned", message: "Scanned — confirm in WeChat" });
          scanned = true;
        } else if (status.status === "scaned") {
          if (!scanned) ctx.reportStatus({ state: "awaiting_qr", qr: qr.qrcode_img_content, qrStatus: "scaned", message: "Scanned — confirm in WeChat" });
          scanned = true;
        } else if (status.status === "expired") {
          ctx.log.info("weixin QR code expired, requesting a new one", { refresh: refresh + 1 });
          break;
        } else if (status.status === "confirmed") {
          const newToken = status.bot_token ?? status.bearer_token ?? status.token;
          if (!newToken) throw new Error("WeChat confirmed the binding without a bot token");
          clearBinding();
          token = newToken;
          botId = status.ilink_bot_id ?? status.bot_id;
          const userId = status.ilink_user_id ?? status.user_id;
          const baseUrl = trustedOrigin(status.baseurl);
          activeBaseUrl = baseUrl ?? config.apiBase;
          const auth: StoredAuth = { token: newToken, ...(botId ? { botId } : {}), ...(userId ? { userId } : {}), ...(baseUrl ? { baseUrl } : {}) };
          ctx.storage.set("auth", auth);
          ctx.log.info("weixin ClawBot bound", { account: botId });
          return true;
        }
      }
    }
    ctx.reportStatus({ state: "error", error: "the QR code expired too many times; restart the instance to try again" });
    return false;
  }

  /** `getupdates` long polling; returns only by abort and throws only when the session expired. */
  async function pollLoop(signal: AbortSignal): Promise<void> {
    let cursor = ctx.storage.get<string>("cursor") ?? "";
    let failures = 0;
    let nextTimeoutMs = config.pollTimeoutSec * 1000;
    while (!signal.aborted) {
      const timeout = AbortSignal.timeout(nextTimeoutMs + POLL_SLACK_MS);
      try {
        const res = await client.post<GetUpdatesResponse>("/ilink/bot/getupdates", { get_updates_buf: cursor }, AbortSignal.any([signal, timeout]));
        signal.throwIfAborted();
        // Commit first to prevent replay on restart. A crash can lose the rest of this batch.
        const nextCursor = res.get_updates_buf;
        const advanced = typeof nextCursor === "string" && nextCursor.length > 0 && nextCursor !== cursor;
        if (advanced) {
          ctx.storage.set("cursor", nextCursor);
          cursor = nextCursor;
        }
        for (const msg of res.msgs ?? []) {
          signal.throwIfAborted();
          try {
            await handleMessage(msg);
          } catch (err) {
            if (!advanced) throw err;
            // This batch is already acknowledged. Keep delivering its remaining messages.
            ctx.log.warn("WeChat inbound message could not be handled");
          }
        }
        const asked = res.longpolling_timeout_ms;
        if (typeof asked === "number" && Number.isFinite(asked) && asked > 0) nextTimeoutMs = Math.min(Math.max(asked, MIN_POLL_MS), MAX_POLL_MS);
        connected = true;
        if (failures) ctx.reportStatus(runningStatus());
        failures = 0;
      } catch (err) {
        if (signal.aborted) return;
        if (err instanceof IlinkError && err.isSessionExpired) throw err;
        if (timeout.aborted) continue; // an idle long poll
        failures++;
        connected = false;
        ctx.log.warn("weixin polling failed", { err: errorMessage(err), failures });
        ctx.reportStatus({ state: "reconnecting", error: errorMessage(err).slice(0, 200) });
        await sleep(backoffMs(failures, maxRetryMs), signal).catch(() => undefined);
      }
    }
  }

  function runningStatus(): Record<string, unknown> {
    return { state: "running", ...(config.tokenSecret ? { mode: "token" } : {}), ...(botId ? { account: botId } : {}) };
  }

  /** Tells WeChat that polling starts or stops; best effort, never waits long and never fails the caller. */
  async function notify(kind: "notifystart" | "notifystop"): Promise<void> {
    if (!token) return;
    try {
      await client.post(`/ilink/bot/msg/${kind}`, {}, AbortSignal.timeout(NOTIFY_TIMEOUT_MS));
    } catch (err) {
      ctx.log.debug(`weixin ${kind} failed`, { err: errorMessage(err) });
    }
  }

  async function run(signal: AbortSignal): Promise<void> {
    let failures = 0;
    while (!signal.aborted) {
      try {
        if (!token && !(await login(signal))) {
          running = false;
          connected = false;
          return;
        }
        failures = 0;
        restoreBinding();
        connected = true;
        ctx.reportStatus(runningStatus());
        if (!notifyStarted) {
          notifyStarted = true;
          void notify("notifystart");
        }
        await pollLoop(signal);
      } catch (err) {
        if (signal.aborted) return;
        if (err instanceof IlinkError && err.isSessionExpired) {
          ctx.log.warn("weixin session expired");
          connected = false;
          if (config.tokenSecret) {
            ctx.reportStatus({ state: "error", error: "the WeChat session expired; replace the bot token secret" });
            running = false;
            return;
          }
          token = undefined;
          botId = undefined;
          activeBaseUrl = config.apiBase;
          notifyStarted = false;
          ctx.storage.delete("auth");
          clearBinding();
          continue;
        }
        failures++;
        connected = false;
        ctx.log.warn("weixin connection failed", { err: errorMessage(err), failures });
        ctx.reportStatus({ state: "reconnecting", error: errorMessage(err).slice(0, 200) });
        await sleep(backoffMs(failures, maxRetryMs), signal).catch(() => undefined);
      }
    }
  }

  const port: ChannelMessagePort = {
    get identity() {
      return { platform: PLATFORM, id: botId ?? ctx.instanceId, name: ctx.name };
    },

    async send(chatId: string, message: OutboundMessage): Promise<string> {
      if (!token) throw new Error("this WeChat instance is not bound yet (scan the QR code in the console)");
      const contextToken = contextTokenOf(chatId);
      if (!contextToken) throw new Error(`WeChat can only reply to ${chatId} after they sent a message (no context_token)`);
      let last = "";
      for (const chunk of splitText(message.text, MAX_MESSAGE)) last = await sendItems(chatId, contextToken, [{ type: 1, text_item: { text: chunk } }]);
      return last;
    },

    async sendDocument(chatId, file, caption) {
      return port.sendMedia!(chatId, { kind: "document", filename: file.name, bytes: file.bytes, caption });
    },

    /** Uploads one media message: images and videos natively, anything else as a file; the caption follows as text. */
    async sendMedia(chatId: string, media: OutboundMedia): Promise<string> {
      if (!token) throw new Error("this WeChat instance is not bound yet (scan the QR code in the console)");
      const contextToken = contextTokenOf(chatId);
      if (!contextToken) throw new Error(`WeChat can only reply to ${chatId} after they sent a message (no context_token)`);
      if (media.bytes.byteLength > MAX_UPLOAD_BYTES) throw new Error(`WeChat uploads are limited to ${MAX_UPLOAD_BYTES / 1024 / 1024} MiB`);
      const type = itemTypeOf(media);
      const { media: cdnMedia, cipherSize } = await upload(chatId, type, media.bytes);
      const item = type === "image" ? { type: 2, image_item: { media: cdnMedia, mid_size: cipherSize } }
        : type === "video" ? { type: 5, video_item: { media: cdnMedia, video_size: cipherSize } }
          : { type: 4, file_item: { media: cdnMedia, file_name: media.filename, len: String(media.bytes.byteLength) } };
      const id = await sendItems(chatId, contextToken, [item]);
      if (media.caption?.trim()) {
        for (const chunk of splitText(media.caption.trim(), MAX_MESSAGE)) {
          await sendItems(chatId, contextToken, [{ type: 1, text_item: { text: chunk } }]).catch((err) => ctx.log.debug("weixin caption failed", { err: errorMessage(err) }));
        }
      }
      return id;
    },

    async sendTyping(chatId: string) {
      try {
        const contextToken = contextTokenOf(chatId);
        if (!token || !contextToken) return;
        let ticket = typingTickets.get(chatId);
        if (!ticket) {
          const cfg = await client.post<{ typing_ticket?: string }>("/ilink/bot/getconfig", { ilink_user_id: chatId, context_token: contextToken });
          ticket = cfg.typing_ticket;
          if (!ticket) return;
          if (contextTokenOf(chatId) !== contextToken) return;
          typingTickets.set(chatId, ticket);
        }
        await client.post("/ilink/bot/sendtyping", { ilink_user_id: chatId, typing_ticket: ticket, status: 1 });
      } catch (err) {
        ctx.log.debug("weixin typing failed", { err: errorMessage(err) });
      }
    },
  };

  return {
    port,
    isRunning: () => running && connected,

    async start(sink) {
      inbound.attach(sink);
      restoreBinding();
      stopper = new AbortController();
      const signal = AbortSignal.any([stopper.signal, ctx.signal]);
      running = true;
      connected = false;
      loop = run(signal).catch((err) => {
        running = false;
        connected = false;
        ctx.log.error("weixin channel stopped", { err: errorMessage(err) });
        ctx.reportStatus({ state: "error", error: errorMessage(err).slice(0, 200) });
      });
    },

    async stop() {
      running = false;
      connected = false;
      stopper?.abort(new Error("instance stopped"));
      await loop?.catch(() => undefined);
      loop = undefined;
      if (notifyStarted) {
        notifyStarted = false;
        await notify("notifystop");
      }
      inbound.detach();
    },
  };
}

export const weixinDriver = defineChannelDriver<WeixinConfig>({
  platform: PLATFORM,
  name: "WeChat (微信 ClawBot)",
  description: "Personal WeChat over Tencent's official iLink Bot API: QR code binding in the console, HTTP long polling, typing indicator, encrypted media in and out.",
  capabilities: CAPABILITIES,
  instanceConfigSchema: WeixinConfig,
  createInstance: (ctx) => createWeixinInstance(ctx),
});

export default definePlugin({
  id: "channel-weixin",
  name: "WeChat (微信 ClawBot)",
  description: "Connect personal WeChat via Tencent official iLink Bot API: QR code binding in console, HTTP long polling, typing indicator, encrypted media in and out.",
  names: { "zh-CN": "个人微信通道" },
  descriptions: { "zh-CN": "在控制台扫码绑定个人微信，通过腾讯 iLink Bot API 收发消息，支持输入状态提示和加密媒体传输。" },
  version: "2.1.1",
  risk: "elevated",
  category: "channel",
  permissions: {
    channel: [PLATFORM],
    network: ["*.weixin.qq.com"],
    secrets: ["weixin_bot_token"],
    storage: ["plugin"],
    tools: [],
    automation: [],
  },
  setup(api) {
    api.channel(weixinDriver);
  },
});
