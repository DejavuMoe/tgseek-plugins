/**
 * WeCom self-built app (自建应用): the "receive messages" callback URL
 * (encrypted XML, `msg_signature` over token/timestamp/nonce/Encrypt) for
 * inbound messages and the REST API (`qyapi.weixin.qq.com`) for replies.
 *
 * A self-built app only talks to members one to one, so every conversation is
 * a private chat whose id is the member's UserID. Media go out through
 * `/cgi-bin/media/upload` + `message/send` (`image`, `voice`, `video`, `file`).
 */
import type {
  ChannelAdapter, ChannelHttp, ChannelInstanceContext, ChannelMessagePort, InboundAttachment, InboundImage, InboundMessage, OutboundMedia, OutboundMessage,
} from "@tgseek/sdk";
import { errorMessage, Inbound, isRawId, mediaCaption, readBody, readCapped, text, TtlMap } from "../../../lib/common.ts";
import { decryptWeComCallback, parseWeComXml, verifyWeComSignature } from "./crypto.ts";
import { byteLength, MAX_APP_BYTES, MAX_FILE_BYTES, MAX_IMAGE_BYTES, PLATFORM, render, splitBytes } from "./format.ts";
import type { WeComConfig } from "./index.ts";
import { createWeComTools, type WeComCard } from "./tools.ts";

/** Upload limits of temporary media (bytes). */
const UPLOAD_LIMITS = { image: 10 * 1024 * 1024, voice: 2 * 1024 * 1024, video: 10 * 1024 * 1024, file: 20 * 1024 * 1024 } as const;
export type WeComMediaType = keyof typeof UPLOAD_LIMITS;
const CALLBACK_SKEW_MS = 5 * 60_000;
const freshCallback = (timestamp: string): boolean => /^\d{1,13}$/.test(timestamp)
  && Math.abs(Date.now() - Number(timestamp) * (timestamp.length > 10 ? 1 : 1000)) <= CALLBACK_SKEW_MS;

/** Maps an outbound media kind to the closest app message type WeCom accepts for these bytes. */
export function appMediaType(media: Pick<OutboundMedia, "kind" | "filename" | "mime" | "bytes">): WeComMediaType {
  const size = media.bytes.byteLength;
  const name = media.filename.toLowerCase();
  const mime = media.mime ?? "";
  if ((media.kind === "photo" || media.kind === "sticker" || media.kind === "animation")
    && (/^image\/(?:jpe?g|png|gif)$/.test(mime) || /\.(?:jpe?g|png|gif)$/.test(name)) && size <= UPLOAD_LIMITS.image) return "image";
  if ((media.kind === "voice" || media.kind === "audio") && (mime === "audio/amr" || name.endsWith(".amr")) && size <= UPLOAD_LIMITS.voice) return "voice";
  if ((media.kind === "video" || media.kind === "animation") && (mime === "video/mp4" || name.endsWith(".mp4")) && size <= UPLOAD_LIMITS.video) return "video";
  return "file";
}

/** Refresh the access token this long before it expires. */
const TOKEN_MARGIN_MS = 5 * 60_000;
/** `access_token` missing, invalid or expired: fetch a new one and retry once. */
const TOKEN_ERRORS = new Set([40001, 40014, 41001, 42001]);

export class WeComApiError extends Error {
  override name = "WeComApiError";
  constructor(readonly path: string, readonly errcode: number, errmsg: string) {
    super(`WeCom ${path} failed: ${errcode} ${errmsg}`);
  }
}

type ApiBody = { errcode?: number; errmsg?: string } & Record<string, unknown>;

/** The REST API of one self-built app. */
export class WeComAppApi {
  private token: { value: string; expiresAt: number } | undefined;
  private refreshing: Promise<string> | undefined;

  constructor(
    private readonly http: ChannelHttp,
    private readonly corpId: string,
    private readonly corpSecret: string,
    readonly agentId: number,
    private readonly base = "https://qyapi.weixin.qq.com",
  ) {}

  /** A cached `access_token` (`GET /cgi-bin/gettoken`), refreshed 5 minutes before it expires. */
  async getAccessToken(force = false, signal?: AbortSignal): Promise<string> {
    if (!force && this.token && this.token.expiresAt - TOKEN_MARGIN_MS > Date.now()) return this.token.value;
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      const url = new URL(`${this.base}/cgi-bin/gettoken`);
      url.searchParams.set("corpid", this.corpId);
      url.searchParams.set("corpsecret", this.corpSecret);
      const body = await this.read("/cgi-bin/gettoken", await this.http.fetch(url, { signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]) }));
      const value = body.access_token;
      if (typeof value !== "string" || !value) throw new WeComApiError("/cgi-bin/gettoken", -1, "no access_token in the response");
      const ttl = typeof body.expires_in === "number" ? body.expires_in : 7200;
      this.token = { value, expiresAt: Date.now() + ttl * 1000 };
      return value;
    })();
    try {
      return await this.refreshing;
    } finally {
      this.refreshing = undefined;
    }
  }

  private async read(path: string, res: Response): Promise<ApiBody> {
    if (!res.ok) throw new Error(`WeCom ${path} HTTP ${res.status}`);
    let body: ApiBody;
    try {
      body = (await res.json()) as ApiBody;
    } catch {
      throw new WeComApiError(path, -1, `invalid response (HTTP ${res.status})`);
    }
    if (body.errcode) throw new WeComApiError(path, body.errcode, body.errmsg ?? "");
    return body;
  }

  /** `POST <path>?access_token=…` with a JSON body; retries once with a fresh token. */
  async post(path: string, payload: unknown, signal?: AbortSignal): Promise<ApiBody> {
    for (let attempt = 0; ; attempt++) {
      const url = new URL(`${this.base}${path}`);
      url.searchParams.set("access_token", await this.getAccessToken(attempt > 0, signal));
      try {
        return await this.read(path, await this.http.fetch(url, {
          method: "POST", headers: { "content-type": "application/json; charset=utf-8" }, body: JSON.stringify(payload), signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]),
        }));
      } catch (err) {
        if (attempt === 0 && err instanceof WeComApiError && TOKEN_ERRORS.has(err.errcode)) continue;
        throw err;
      }
    }
  }

  /** `POST /cgi-bin/media/upload?type=…` (multipart `media`): returns the temporary `media_id`. */
  async uploadMedia(type: WeComMediaType, filename: string, bytes: Uint8Array, mime?: string, signal?: AbortSignal): Promise<string> {
    if (bytes.byteLength > UPLOAD_LIMITS[type]) throw new WeComApiError("/cgi-bin/media/upload", -1, `${type} uploads are limited to ${UPLOAD_LIMITS[type]} bytes`);
    for (let attempt = 0; ; attempt++) {
      const url = new URL(`${this.base}/cgi-bin/media/upload`);
      url.searchParams.set("access_token", await this.getAccessToken(attempt > 0, signal));
      url.searchParams.set("type", type);
      const form = new FormData();
      form.set("media", new Blob([bytes as BlobPart], mime ? { type: mime } : {}), filename);
      try {
        const body = await this.read("/cgi-bin/media/upload", await this.http.fetch(url, { method: "POST", body: form, signal: AbortSignal.any([AbortSignal.timeout(60_000), ...(signal ? [signal] : [])]) }));
        if (typeof body.media_id !== "string" || !body.media_id) throw new WeComApiError("/cgi-bin/media/upload", -1, "no media_id in the response");
        return body.media_id;
      } catch (err) {
        if (attempt === 0 && err instanceof WeComApiError && TOKEN_ERRORS.has(err.errcode)) continue;
        throw err;
      }
    }
  }

  /** `POST /cgi-bin/message/send` with any message body (`{ msgtype, [msgtype]: … }`): returns the `msgid`. */
  async sendAny(toUser: string, message: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    const res = await this.post("/cgi-bin/message/send", { touser: toUser, agentid: this.agentId, ...message }, signal);
    if (res.errcode !== 0 || typeof res.msgid !== "string" || !res.msgid.trim()) throw new Error("missing WeCom message receipt");
    return res.msgid;
  }

  /** `POST /cgi-bin/message/send`: returns the `msgid`. */
  async sendMessage(toUser: string, msgtype: "markdown" | "text", content: string, signal?: AbortSignal): Promise<string> {
    return this.sendAny(toUser, { msgtype, [msgtype]: { content } }, signal);
  }

  sendMarkdown(toUser: string, content: string, signal?: AbortSignal): Promise<string> {
    return this.sendMessage(toUser, "markdown", content, signal);
  }

  sendText(toUser: string, content: string, signal?: AbortSignal): Promise<string> {
    return this.sendMessage(toUser, "text", content, signal);
  }

  /** `GET /cgi-bin/media/get`: the bytes of an inbound image, voice or video (capped). */
  async downloadMedia(mediaId: string, signal?: AbortSignal, maxBytes = MAX_IMAGE_BYTES): Promise<Uint8Array> {
    for (let attempt = 0; ; attempt++) {
      const url = new URL(`${this.base}/cgi-bin/media/get`);
      url.searchParams.set("access_token", await this.getAccessToken(attempt > 0, signal));
      url.searchParams.set("media_id", mediaId);
      const res = await this.http.fetch(url, { signal: AbortSignal.any([AbortSignal.timeout(60_000), ...(signal ? [signal] : [])]) });
      const type = res.headers.get("content-type") ?? "";
      if (type.includes("json") || type.startsWith("text/")) {
        // Errors come back as JSON instead of the file.
        try {
          await this.read("/cgi-bin/media/get", res);
        } catch (err) {
          if (attempt === 0 && err instanceof WeComApiError && TOKEN_ERRORS.has(err.errcode)) continue;
          throw err;
        }
        throw new WeComApiError("/cgi-bin/media/get", -1, "no file in the response");
      }
      if (!res.ok) throw new WeComApiError("/cgi-bin/media/get", res.status, "download failed");
      return readCapped(res, maxBytes);
    }
  }
}

export function createAppInstance(ctx: ChannelInstanceContext<WeComConfig>): ChannelAdapter {
  const config = ctx.config;
  const corpId = config.corpId!;
  const api = new WeComAppApi(ctx.http, corpId, ctx.secrets.resolve(config.corpSecretSecret!), config.agentId!, config.apiBase);
  const token = ctx.secrets.resolve(config.callbackTokenSecret!);
  const aesKey = ctx.secrets.resolve(config.encodingAesKeySecret!);
  const inbound = new Inbound(ctx);
  const seen = new TtlMap<string, true>(30 * 60_000, 20_000);
  const replay = new TtlMap<string, true>(5 * 60_000, 20_000);
  let running = false;

  function imageOf(mediaId: string | undefined): InboundImage | null {
    if (!mediaId) return null;
    return { mime: "image/jpeg", load: (signal) => api.downloadMedia(mediaId, signal) };
  }

  function fileOf(kind: InboundAttachment["kind"], mediaId: string | undefined, mime: string): InboundAttachment | null {
    if (!mediaId) return null;
    return { kind, mime, load: (signal) => api.downloadMedia(mediaId, signal, MAX_FILE_BYTES) };
  }

  async function onMessage(xml: string): Promise<void> {
    const msg = parseWeComXml(xml);
    const userId = msg.FromUserName;
    if (!userId || !isRawId(userId) || msg.MsgType === "event") return;
    const dedupKey = msg.MsgId ?? `${userId}:${msg.CreateTime ?? ""}`;
    if (seen.has(dedupKey)) return;
    seen.set(dedupKey, true);
    let body = "";
    const images: InboundImage[] = [];
    const attachments: InboundAttachment[] = [];
    switch (msg.MsgType) {
      case "text":
        body = (msg.Content ?? "").trim();
        break;
      case "image": {
        const img = imageOf(msg.MediaId);
        if (img) images.push(img);
        break;
      }
      case "voice": {
        body = (msg.Recognition ?? "").trim();
        const format = (msg.Format ?? "amr").toLowerCase();
        const voice = fileOf("voice", msg.MediaId, format === "speex" ? "audio/speex" : "audio/amr");
        if (voice) attachments.push(voice);
        break;
      }
      case "video": {
        const video = fileOf("video", msg.MediaId, "video/mp4");
        if (video) attachments.push(video);
        break;
      }
      default:
        return;
    }
    const textValue = body || (images.length ? "[图片]" : msg.MsgType === "voice" ? "[语音]" : msg.MsgType === "video" ? "[视频]" : "");
    if (!textValue) return;
    const created = Number(msg.CreateTime ?? "0");
    const messageId = msg.MsgId && isRawId(msg.MsgId) ? msg.MsgId : `${userId}-${created || Date.now()}`;
    const message: InboundMessage = {
      instanceId: ctx.instanceId,
      platform: PLATFORM,
      chatId: userId,
      chatType: "private",
      chatTitle: userId,
      chatUsername: null,
      messageId,
      sender: { id: userId, name: userId, isBot: false, kind: "user" },
      kind: body ? "text" : "media",
      text: textValue,
      ...(images.length ? { images } : {}),
      ...(attachments.length ? { attachments } : {}),
      timestampMs: created ? created * 1000 : Date.now(),
      raw: msg,
    };
    try { await inbound.dispatch({ type: "message", message }); }
    catch (err) { seen.delete(dedupKey); throw err; }
  }

  const port: ChannelMessagePort = {
    get identity() {
      return { platform: PLATFORM, id: String(api.agentId), name: ctx.name };
    },

    async send(chatId: string, message: OutboundMessage) {
      const markdown = message.format === "markdown";
      let id = "";
      for (const piece of splitBytes(render(message), MAX_APP_BYTES)) {
        id = markdown ? await api.sendMarkdown(chatId, piece) : await api.sendText(chatId, piece);
      }
      if (!id) throw new Error("missing WeCom message receipt");
      return id;
    },

    /** Uploads temporary media and sends it; a caption follows as a text message (video carries it as its description). */
    async sendDocument(chatId, file, caption) {
      return port.sendMedia!(chatId, { kind: "document", filename: file.name, bytes: file.bytes, caption });
    },

    async sendMedia(chatId: string, media: OutboundMedia) {
      // WeCom app media has no thumbnail or performer field. Preserve both through the shared caption fallback.
      const type = appMediaType(media);
      const mediaId = await api.uploadMedia(type, media.filename, media.bytes, media.mime);
      const caption = mediaCaption(media)?.trim();
      const id = await api.sendAny(chatId, {
        msgtype: type,
        [type]: { media_id: mediaId, ...(type === "video" ? { title: (media.title ?? media.filename).slice(0, 64), ...(caption ? { description: splitBytes(caption, 500)[0] } : {}) } : {}) },
      });
      if (caption && type !== "video") {
        for (const piece of splitBytes(caption, MAX_APP_BYTES)) await api.sendText(chatId, piece).catch((err) => ctx.log.debug("wecom caption failed", { err: errorMessage(err) }));
      }
      if (!id) throw new Error("missing WeCom message receipt");
      return id;
    },

    messageLink: () => null,
  };

  /** A `textcard` (needs a link) or, without a link, a Markdown message shaped like a card. */
  async function sendCard(chatId: string, input: WeComCard): Promise<string> {
    if (input.url) {
      const description = [input.description ? escapeHtml(input.description) : "", input.highlight ? `<div class="highlight">${escapeHtml(input.highlight)}</div>` : ""].filter(Boolean).join("\n");
      return api.sendAny(chatId, {
        msgtype: "textcard",
        textcard: {
          title: clipBytes(input.title, 128),
          description: clipBytes(description, 512),
          url: input.url,
          ...(input.buttonText ? { btntxt: clipBytes(input.buttonText, 12) } : {}),
        },
      });
    }
    const markdown = [`**${input.title}**`, input.highlight ? `<font color="warning">${input.highlight}</font>` : "", input.description].filter(Boolean).join("\n");
    return api.sendMarkdown(chatId, splitBytes(markdown, MAX_APP_BYTES)[0] ?? "");
  }

  return {
    port,
    tools: createWeComTools({ instanceId: ctx.instanceId, sendCard }),
    isRunning: () => running,

    async start(sink) {
      inbound.attach(sink);
      try {
        await api.getAccessToken(true, ctx.signal);
      } catch (err) {
        inbound.detach();
        throw err;
      }
      running = true;
      ctx.reportStatus({ state: "connected", transport: "app", account: String(api.agentId) });
    },

    async stop() {
      running = false;
      inbound.detach();
    },

    async handleWebhook(req) {
      const query = new URL(req.url).searchParams;
      const signature = query.get("msg_signature") ?? "";
      const timestamp = query.get("timestamp") ?? "";
      const nonce = query.get("nonce") ?? "";
      if (req.method === "GET") {
        // URL verification when the callback is saved in the WeCom admin console.
        const echo = query.get("echostr") ?? "";
        if (!freshCallback(timestamp) || !verifyWeComSignature(token, timestamp, nonce, echo, signature)) return text("invalid signature", 401);
        try {
          return new Response(decryptWeComCallback(aesKey, echo, corpId), { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
        } catch {
          return text("invalid echostr", 400);
        }
      }
      if (req.method !== "POST") return text("method not allowed", 405);
      const raw = await readBody(req);
      if (!raw) return text("payload too large", 413);
      const encrypted = parseWeComXml(new TextDecoder().decode(raw)).Encrypt ?? "";
      if (!freshCallback(timestamp) || !verifyWeComSignature(token, timestamp, nonce, encrypted, signature)) return text("invalid signature", 401);
      const replayKey = `${timestamp}:${nonce}:${signature}`;
      let xml: string;
      try {
        xml = decryptWeComCallback(aesKey, encrypted, corpId);
      } catch {
        return text("invalid payload", 400);
      }
      if (!running) return text("not ready", 503);
      if (replay.has(replayKey)) return text("duplicate callback", 409);
      replay.set(replayKey, true);
       try { await onMessage(xml); return text("success"); }
       catch (err) { replay.delete(replayKey); ctx.log.warn("wecom message failed", { err: errorMessage(err) }); return text("retry", 500); }
    },
  };
}

const escapeHtml = (value: string): string => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Truncates to at most `max` UTF-8 bytes without splitting a code point. */
export function clipBytes(value: string, max: number): string {
  if (byteLength(value) <= max) return value;
  let out = "";
  for (const ch of value) {
    if (byteLength(out + ch) > max - 3) break;
    out += ch;
  }
  return `${out}…`;
}
