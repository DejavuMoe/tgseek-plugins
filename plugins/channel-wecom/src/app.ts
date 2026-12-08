/**
 * WeCom self-built app (自建应用): the "receive messages" callback URL
 * (encrypted XML, `msg_signature` over token/timestamp/nonce/Encrypt) for
 * inbound messages and the REST API (`qyapi.weixin.qq.com`) for replies.
 *
 * A self-built app only talks to members one to one, so every conversation is
 * a private chat whose id is the member's UserID.
 */
import type {
  ChannelAdapter, ChannelHttp, ChannelInstanceContext, ChannelMessagePort, InboundImage, InboundMessage, OutboundMessage,
} from "@tgseek/sdk";
import { errorMessage, Inbound, isRawId, readBody, readCapped, text, TtlMap } from "../../../lib/common.ts";
import { decryptWeComCallback, parseWeComXml, verifyWeComSignature } from "./crypto.ts";
import { MAX_APP_BYTES, MAX_IMAGE_BYTES, PLATFORM, render, splitBytes } from "./format.ts";
import type { WeComConfig } from "./index.ts";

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
      const body = await this.read("/cgi-bin/gettoken", await this.http.fetch(url, { signal }));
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
          method: "POST", headers: { "content-type": "application/json; charset=utf-8" }, body: JSON.stringify(payload), signal,
        }));
      } catch (err) {
        if (attempt === 0 && err instanceof WeComApiError && TOKEN_ERRORS.has(err.errcode)) continue;
        throw err;
      }
    }
  }

  /** `POST /cgi-bin/message/send`: returns the `msgid`. */
  async sendMessage(toUser: string, msgtype: "markdown" | "text", content: string, signal?: AbortSignal): Promise<string> {
    const res = await this.post("/cgi-bin/message/send", { touser: toUser, msgtype, agentid: this.agentId, [msgtype]: { content } }, signal);
    return typeof res.msgid === "string" ? res.msgid : "";
  }

  sendMarkdown(toUser: string, content: string, signal?: AbortSignal): Promise<string> {
    return this.sendMessage(toUser, "markdown", content, signal);
  }

  sendText(toUser: string, content: string, signal?: AbortSignal): Promise<string> {
    return this.sendMessage(toUser, "text", content, signal);
  }

  /** `GET /cgi-bin/media/get`: the bytes of an inbound image (capped). */
  async downloadMedia(mediaId: string, signal?: AbortSignal): Promise<Uint8Array> {
    for (let attempt = 0; ; attempt++) {
      const url = new URL(`${this.base}/cgi-bin/media/get`);
      url.searchParams.set("access_token", await this.getAccessToken(attempt > 0, signal));
      url.searchParams.set("media_id", mediaId);
      const res = await this.http.fetch(url, { signal });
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
      return readCapped(res, MAX_IMAGE_BYTES);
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
  let running = false;

  function imageOf(mediaId: string | undefined): InboundImage | null {
    if (!mediaId) return null;
    return { mime: "image/jpeg", load: (signal) => api.downloadMedia(mediaId, signal) };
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
    switch (msg.MsgType) {
      case "text":
        body = (msg.Content ?? "").trim();
        break;
      case "image": {
        const img = imageOf(msg.MediaId);
        if (img) images.push(img);
        break;
      }
      case "voice":
        body = (msg.Recognition ?? "").trim();
        break;
      default:
        return;
    }
    const textValue = body || (images.length ? "[图片]" : msg.MsgType === "voice" ? "[语音]" : "");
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
      timestampMs: created ? created * 1000 : Date.now(),
      raw: msg,
    };
    await inbound.emit({ type: "message", message });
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
      return id || `${chatId}-${Date.now()}`;
    },

    messageLink: () => null,
  };

  return {
    port,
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
        if (!verifyWeComSignature(token, timestamp, nonce, echo, signature)) return text("invalid signature", 401);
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
      if (!verifyWeComSignature(token, timestamp, nonce, encrypted, signature)) return text("invalid signature", 401);
      let xml: string;
      try {
        xml = decryptWeComCallback(aesKey, encrypted, corpId);
      } catch {
        return text("invalid payload", 400);
      }
      if (!running) return text("not ready", 503);
      void onMessage(xml).catch((err) => ctx.log.warn("wecom message failed", { err: errorMessage(err) }));
      return text("success");
    },
  };
}
