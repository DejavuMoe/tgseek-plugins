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
 * - images from the CDN, AES-128-ECB encrypted, decrypted in memory.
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
  type InboundImage,
  type InboundMessage,
  type OutboundMessage,
} from "@tgseek/sdk";
import { backoffMs, errorMessage, Inbound, isRawId, readCapped, sleep, TtlMap } from "../../../lib/common.ts";
import { decryptAes128Ecb } from "./crypto.ts";
import { IlinkClient, IlinkError, type GetUpdatesResponse, type MessageItem, type QrCode, type QrStatus, type WeixinMessage } from "./ilink.ts";

export { decryptAes128Ecb, encryptAes128Ecb, parseAesKey, randomUin } from "./crypto.ts";
export { IlinkClient, IlinkError } from "./ilink.ts";

export const PLATFORM = "weixin";
export const MAX_MESSAGE = 4000;
const CONTEXT_TTL_MS = 24 * 3_600_000;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_QR_REFRESHES = 5;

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
  supportsFiles: false,
  supportsTyping: true,
  supportsButtons: false,
  supportsModeration: false,
} as const;

/** What a QR binding leaves in this instance's storage under `auth`. */
export interface StoredAuth {
  token: string;
  botId?: string;
  userId?: string;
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

/** The text of a message: text items, voice transcriptions or the legacy `text` field. */
export function textOf(msg: WeixinMessage): string {
  const parts: string[] = [];
  for (const item of msg.item_list ?? []) {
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
  const client = new IlinkClient(ctx.http, config.apiBase, () => token);
  const inbound = new Inbound(ctx);
  const seen = new TtlMap<string, true>(10 * 60_000, 10_000);
  const contexts = new TtlMap<string, string>(CONTEXT_TTL_MS, 20_000);
  const typingTickets = new TtlMap<string, string>(10 * 60_000, 5_000);
  let running = false;
  let loop: Promise<void> | undefined;
  let stopper: AbortController | undefined;

  const contextKey = (chatId: string) => `context:${chatId}`;

  function contextTokenOf(chatId: string): string | undefined {
    return contexts.get(chatId) ?? ctx.storage.get<string>(contextKey(chatId));
  }

  function imageOf(item: NonNullable<MessageItem["image_item"]>): InboundImage | undefined {
    const param = item.media?.encrypt_query_param;
    const url = param
      ? `${config.cdnBase.replace(/\/+$/, "")}/download?encrypted_query_param=${encodeURIComponent(param)}`
      : item.url && /^https:\/\//.test(item.url) ? item.url : undefined;
    if (!url) return undefined;
    const key = item.aeskey || item.media?.aes_key;
    const size = item.mid_size ?? item.hd_size;
    return {
      mime: "image/jpeg",
      ...(size ? { size } : {}),
      async load(signal) {
        let res: Response;
        try {
          res = await ctx.http.fetch(url, signal ? { signal } : {});
        } catch (err) {
          if (signal?.aborted) throw err;
          throw new Error(`WeChat media download failed: ${errorMessage(err).slice(0, 200)}`);
        }
        if (!res.ok) throw new Error(`WeChat media download failed (HTTP ${res.status})`);
        const bytes = await readCapped(res, MAX_IMAGE_BYTES);
        return key ? decryptAes128Ecb(bytes, key) : bytes;
      },
    };
  }

  async function handleMessage(msg: WeixinMessage): Promise<void> {
    if (msg.message_type === 2) return; // the bot's own message
    const from = msg.from_user_id;
    if (!from || !isRawId(from)) return;
    const id = String(msg.message_id ?? msg.client_id ?? msg.seq ?? `${from}-${msg.create_time_ms ?? ""}`);
    if (seen.has(id)) return;
    seen.set(id, true);
    if (msg.context_token) {
      contexts.set(from, msg.context_token);
      ctx.storage.set(contextKey(from), msg.context_token);
    }
    const body = textOf(msg);
    const images = (msg.item_list ?? []).flatMap((item) => {
      const image = item.image_item ? imageOf(item.image_item) : undefined;
      return image ? [image] : [];
    });
    const textValue = body || (images.length ? "[图片]" : "");
    if (!textValue) return;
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
      timestampMs: msg.create_time_ms ?? Date.now(),
      raw: msg,
    };
    await inbound.emit({ type: "message", message });
  }

  /** Shows a QR code in the console until it is confirmed; false after too many expired codes. */
  async function login(signal: AbortSignal): Promise<boolean> {
    for (let refresh = 0; refresh <= MAX_QR_REFRESHES; refresh++) {
      const qr = await client.get<QrCode>(`/ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(config.botType)}`, signal);
      if (!qr.qrcode || !qr.qrcode_img_content) throw new Error("WeChat did not return a QR code");
      ctx.reportStatus({ state: "awaiting_qr", qr: qr.qrcode_img_content, qrStatus: "wait", message: "Scan with WeChat to bind ClawBot" });
      let scanned = false;
      for (;;) {
        await sleep(qrPollMs, signal);
        let status: QrStatus;
        try {
          status = await client.get<QrStatus>(`/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qr.qrcode)}`, signal);
        } catch (err) {
          if (signal.aborted) throw err;
          ctx.log.debug("weixin QR status poll failed", { err: errorMessage(err) });
          continue;
        }
        if (status.status === "scaned") {
          if (!scanned) ctx.reportStatus({ state: "awaiting_qr", qr: qr.qrcode_img_content, qrStatus: "scaned", message: "Scanned — confirm in WeChat" });
          scanned = true;
        } else if (status.status === "expired") {
          ctx.log.info("weixin QR code expired, requesting a new one", { refresh: refresh + 1 });
          break;
        } else if (status.status === "confirmed") {
          const newToken = status.bot_token ?? status.bearer_token ?? status.token;
          if (!newToken) throw new Error("WeChat confirmed the binding without a bot token");
          token = newToken;
          botId = status.ilink_bot_id ?? status.bot_id;
          const userId = status.ilink_user_id ?? status.user_id;
          const auth: StoredAuth = { token: newToken, ...(botId ? { botId } : {}), ...(userId ? { userId } : {}) };
          ctx.storage.set("auth", auth);
          ctx.storage.delete("cursor"); // a new binding starts a new update stream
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
    while (!signal.aborted) {
      const timeout = AbortSignal.timeout((config.pollTimeoutSec + 10) * 1000);
      try {
        const res = await client.post<GetUpdatesResponse>("/ilink/bot/getupdates", { get_updates_buf: cursor }, AbortSignal.any([signal, timeout]));
        if (failures) ctx.reportStatus(runningStatus());
        failures = 0;
        for (const msg of res.msgs ?? []) await handleMessage(msg);
        if (typeof res.get_updates_buf === "string" && res.get_updates_buf !== cursor) {
          cursor = res.get_updates_buf;
          ctx.storage.set("cursor", cursor);
        }
      } catch (err) {
        if (signal.aborted) return;
        if (err instanceof IlinkError && err.isSessionExpired) throw err;
        if (timeout.aborted) continue; // an idle long poll
        failures++;
        ctx.log.warn("weixin polling failed", { err: errorMessage(err), failures });
        ctx.reportStatus({ state: "reconnecting", error: errorMessage(err).slice(0, 200) });
        await sleep(backoffMs(failures, maxRetryMs), signal).catch(() => undefined);
      }
    }
  }

  function runningStatus(): Record<string, unknown> {
    return { state: "running", ...(config.tokenSecret ? { mode: "token" } : {}), ...(botId ? { account: botId } : {}) };
  }

  async function run(signal: AbortSignal): Promise<void> {
    let failures = 0;
    while (!signal.aborted) {
      try {
        if (!token && !(await login(signal))) {
          running = false;
          return;
        }
        failures = 0;
        ctx.reportStatus(runningStatus());
        await pollLoop(signal);
      } catch (err) {
        if (signal.aborted) return;
        if (err instanceof IlinkError && err.isSessionExpired) {
          ctx.log.warn("weixin session expired");
          if (config.tokenSecret) {
            ctx.reportStatus({ state: "error", error: "the WeChat session expired; replace the bot token secret" });
            running = false;
            return;
          }
          token = undefined;
          botId = undefined;
          ctx.storage.delete("auth");
          ctx.storage.delete("cursor");
          continue;
        }
        failures++;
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
      for (const chunk of splitText(message.text, MAX_MESSAGE)) {
        const clientId = crypto.randomUUID();
        await client.post("/ilink/bot/sendmessage", {
          msg: {
            from_user_id: "",
            to_user_id: chatId,
            client_id: clientId,
            message_type: 2,
            message_state: 2,
            context_token: contextToken,
            item_list: [{ type: 1, text_item: { text: chunk } }],
          },
        });
        last = clientId;
      }
      return last;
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
    isRunning: () => running,

    async start(sink) {
      inbound.attach(sink);
      for (const key of ctx.storage.keys("context:")) {
        const value = ctx.storage.get<string>(key);
        if (value) contexts.set(key.slice("context:".length), value);
      }
      stopper = new AbortController();
      const signal = AbortSignal.any([stopper.signal, ctx.signal]);
      running = true;
      loop = run(signal).catch((err) => {
        running = false;
        ctx.log.error("weixin channel stopped", { err: errorMessage(err) });
        ctx.reportStatus({ state: "error", error: errorMessage(err).slice(0, 200) });
      });
    },

    async stop() {
      running = false;
      stopper?.abort(new Error("instance stopped"));
      await loop?.catch(() => undefined);
      loop = undefined;
      inbound.detach();
    },
  };
}

export const weixinDriver = defineChannelDriver<WeixinConfig>({
  platform: PLATFORM,
  name: "WeChat (微信 ClawBot)",
  description: "Personal WeChat over Tencent's official iLink Bot API: QR code binding in the console, HTTP long polling, typing indicator and encrypted images.",
  capabilities: CAPABILITIES,
  instanceConfigSchema: WeixinConfig,
  createInstance: (ctx) => createWeixinInstance(ctx),
});

export default definePlugin({
  id: "channel-weixin",
  name: "WeChat (微信 ClawBot)",
  description: "Connect personal WeChat via Tencent official iLink Bot API: QR code binding in console, HTTP long polling, typing indicator and encrypted media.",
  version: "1.0.0",
  risk: "elevated",
  category: "channel",
  permissions: {
    channel: [PLATFORM],
    network: ["ilinkai.weixin.qq.com", "novac2c.cdn.weixin.qq.com"],
    secrets: ["weixin_bot_token"],
    storage: ["plugin"],
    tools: [],
    automation: [],
  },
  setup(api) {
    api.channel(weixinDriver);
  },
});
