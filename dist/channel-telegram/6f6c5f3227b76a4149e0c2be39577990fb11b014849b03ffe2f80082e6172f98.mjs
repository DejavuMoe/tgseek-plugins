// @bun
// plugins/channel-telegram/src/index.ts
import {
  ChannelFormatError,
  defineChannelDriver,
  definePlugin,
  z
} from "@tgseek/sdk";

// lib/common.ts
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted)
      return reject(signal.reason ?? new Error("aborted"));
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
function backoffMs(attempt, maxMs = 60000) {
  const base = Math.min(maxMs, 1000 * 2 ** Math.min(attempt, 16));
  return Math.round(base / 2 + Math.random() * (base / 2));
}
function errorMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

class TtlMap {
  ttlMs;
  maxEntries;
  map = new Map;
  constructor(ttlMs, maxEntries = 5000) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
  }
  get(key) {
    const entry = this.map.get(key);
    if (!entry)
      return;
    if (entry.expiresAt <= Date.now()) {
      this.map.delete(key);
      return;
    }
    return entry.value;
  }
  has(key) {
    return this.get(key) !== undefined;
  }
  set(key, value, ttlMs = this.ttlMs) {
    this.map.delete(key);
    this.map.set(key, { value, expiresAt: Date.now() + ttlMs });
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
  }
  delete(key) {
    return this.map.delete(key);
  }
  entries() {
    const now = Date.now();
    const out = [];
    for (const [key, entry] of this.map)
      if (entry.expiresAt > now)
        out.push([key, entry.value]);
    return out;
  }
  clear() {
    this.map.clear();
  }
  get size() {
    return this.map.size;
  }
}
var encoder = new TextEncoder;
function utf8(text) {
  return encoder.encode(text);
}
function toHex(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = "";
  for (const b of view)
    out += b.toString(16).padStart(2, "0");
  return out;
}
function safeEqual(a, b) {
  const x = utf8(a);
  const y = utf8(b);
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0;i < n; i++)
    diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}
async function hmacHex(algorithm, key, data) {
  const rawKey = typeof key === "string" ? utf8(key) : key;
  const cryptoKey = await crypto.subtle.importKey("raw", rawKey, { name: "HMAC", hash: algorithm }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", cryptoKey, typeof data === "string" ? utf8(data) : data);
  return toHex(signature);
}
function text(body, status = 200) {
  return new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
}
async function readCapped(res, maxBytes) {
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > maxBytes)
    throw new Error(`file is larger than ${maxBytes} bytes`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength > maxBytes)
    throw new Error(`file is larger than ${maxBytes} bytes`);
  return bytes;
}
class Inbound {
  ctx;
  sink;
  constructor(ctx) {
    this.ctx = ctx;
  }
  attach(sink) {
    this.sink = sink;
  }
  detach() {
    this.sink = undefined;
  }
  async emit(event) {
    try {
      if (this.sink)
        await this.sink(event);
      else
        await this.ctx.inbound.dispatch(event);
    } catch (err) {
      this.ctx.log.warn("inbound event was not handled", { type: event.type, err: errorMessage(err) });
    }
  }
}

// plugins/channel-telegram/src/api.ts
var TELEGRAM_API = "https://api.telegram.org";

class TelegramApiError extends Error {
  method;
  code;
  description;
  retryAfter;
  name = "TelegramApiError";
  constructor(method, code, description, retryAfter) {
    super(`Telegram ${method} failed (${code}): ${description}`);
    this.method = method;
    this.code = code;
    this.description = description;
    this.retryAfter = retryAfter;
  }
  get isParseError() {
    return this.code === 400 && /can't parse entities|unsupported start tag|can't find end tag|entity/i.test(this.description);
  }
  get isNotModified() {
    return this.code === 400 && /message is not modified/i.test(this.description);
  }
  get isThreadNotFound() {
    return this.code === 400 && /message thread not found|TOPIC_(?:CLOSED|DELETED|ID_INVALID)/i.test(this.description);
  }
}
function scrubUrl(text) {
  return text.replace(/\/bot[^/\s]+/g, "/bot<redacted>");
}

class TelegramApi {
  http;
  token;
  base;
  constructor(http, token, base = TELEGRAM_API) {
    this.http = http;
    this.token = token;
    this.base = base;
  }
  async call(method, params = {}, options = {}) {
    const maxRetry = options.maxRetryAfterSec ?? 30;
    for (let attempt = 0;; attempt++) {
      let res;
      try {
        res = await this.http.fetch(`${this.base}/bot${this.token}/${method}`, params instanceof FormData ? { method: "POST", body: params, signal: options.signal } : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(params), signal: options.signal });
      } catch (err) {
        if (options.signal?.aborted)
          throw err;
        throw new TelegramApiError(method, 0, `network error: ${scrubUrl(errorMessage(err))}`);
      }
      let body;
      try {
        body = await res.json();
      } catch {
        throw new TelegramApiError(method, res.status, `invalid response (HTTP ${res.status})`);
      }
      if (body.ok)
        return body.result;
      const code = body.error_code ?? res.status;
      const retryAfter = body.parameters?.retry_after;
      if (code === 429 && retryAfter !== undefined && retryAfter <= maxRetry && attempt < 3) {
        await sleep(retryAfter * 1000 + 100, options.signal);
        continue;
      }
      throw new TelegramApiError(method, code, scrubUrl(body.description ?? `HTTP ${res.status}`), retryAfter);
    }
  }
  async download(filePath, signal) {
    try {
      return await this.http.fetch(`${this.base}/file/bot${this.token}/${filePath.split("/").map(encodeURIComponent).join("/")}`, { signal });
    } catch (err) {
      throw new Error(`Telegram file download failed: ${scrubUrl(errorMessage(err))}`);
    }
  }
}
var PERMISSION_KEYS = [
  "can_send_messages",
  "can_send_audios",
  "can_send_documents",
  "can_send_photos",
  "can_send_videos",
  "can_send_video_notes",
  "can_send_voice_notes",
  "can_send_polls",
  "can_send_other_messages",
  "can_add_web_page_previews",
  "can_change_info",
  "can_invite_users",
  "can_pin_messages",
  "can_manage_topics"
];
var UPDATE_TYPES = [
  "message",
  "edited_message",
  "channel_post",
  "edited_channel_post",
  "callback_query",
  "chat_member",
  "my_chat_member",
  "chat_join_request"
];

// plugins/channel-telegram/src/normalize.ts
function chatTypeOf(chat) {
  if (chat.type === "private")
    return "private";
  if (chat.type === "channel")
    return "channel";
  return "group";
}
function chatTitle(chat) {
  return chat.title ?? ([chat.first_name, chat.last_name].filter(Boolean).join(" ") || chat.username || String(chat.id));
}
function userName(user) {
  return [user.first_name, user.last_name].filter(Boolean).join(" ") || user.username || String(user.id);
}
function senderOf(user) {
  return { id: String(user.id), name: userName(user), ...user.username ? { username: user.username } : {}, isBot: user.is_bot, kind: "user" };
}
function messageSender(msg) {
  if (msg.sender_chat) {
    const anonymousAdmin = msg.sender_chat.id === msg.chat.id && msg.chat.type !== "channel";
    return {
      id: String(msg.sender_chat.id),
      name: chatTitle(msg.sender_chat),
      ...msg.sender_chat.username ? { username: msg.sender_chat.username } : {},
      isBot: false,
      kind: anonymousAdmin ? "anonymous_admin" : "chat"
    };
  }
  if (msg.from)
    return senderOf(msg.from);
  return { id: String(msg.chat.id), name: chatTitle(msg.chat), isBot: false, kind: "chat" };
}
function forwardOf(msg) {
  const origin = msg.forward_origin;
  if (!origin)
    return;
  switch (origin.type) {
    case "user":
      return origin.sender_user ? { kind: "user", userId: String(origin.sender_user.id), name: userName(origin.sender_user), isBot: origin.sender_user.is_bot } : undefined;
    case "hidden_user":
      return { kind: "hidden_user", name: origin.sender_user_name ?? "" };
    case "chat":
      return origin.sender_chat ? { kind: "chat", chatId: String(origin.sender_chat.id), title: chatTitle(origin.sender_chat), username: origin.sender_chat.username ?? null } : undefined;
    case "channel":
      return origin.chat ? { kind: "channel", chatId: String(origin.chat.id), title: chatTitle(origin.chat), username: origin.chat.username ?? null } : undefined;
    default:
      return;
  }
}
function mediaOf(msg) {
  if (msg.photo?.length) {
    const largest = msg.photo[msg.photo.length - 1];
    return { placeholder: "[\u56FE\u7247]", attachments: [{ kind: "photo", mime: "image/jpeg", ...largest.file_size ? { size: largest.file_size } : {} }] };
  }
  if (msg.sticker)
    return { placeholder: `[\u8D34\u7EB8${msg.sticker.emoji ? ` ${msg.sticker.emoji}` : ""}]`, attachments: [{ kind: "sticker" }] };
  if (msg.animation)
    return { placeholder: "[\u52A8\u56FE]", attachments: [{ kind: "animation", ...msg.animation.file_size ? { size: msg.animation.file_size } : {} }] };
  if (msg.video)
    return { placeholder: "[\u89C6\u9891]", attachments: [{ kind: "video", ...msg.video.mime_type ? { mime: msg.video.mime_type } : {} }] };
  if (msg.video_note)
    return { placeholder: "[\u89C6\u9891\u6D88\u606F]", attachments: [{ kind: "video_note" }] };
  if (msg.voice)
    return { placeholder: "[\u8BED\u97F3]", attachments: [{ kind: "voice", ...msg.voice.mime_type ? { mime: msg.voice.mime_type } : {} }] };
  if (msg.audio)
    return { placeholder: `[\u97F3\u9891${msg.audio.title ? ` ${msg.audio.title}` : ""}]`, attachments: [{ kind: "audio" }] };
  if (msg.document) {
    return {
      placeholder: `[\u6587\u4EF6${msg.document.file_name ? ` ${msg.document.file_name}` : ""}]`,
      attachments: [{
        kind: "document",
        ...msg.document.file_name ? { name: msg.document.file_name } : {},
        ...msg.document.mime_type ? { mime: msg.document.mime_type } : {},
        ...msg.document.file_size ? { size: msg.document.file_size } : {}
      }]
    };
  }
  if (msg.poll)
    return { placeholder: `[\u6295\u7968 ${msg.poll.question}]`, attachments: [{ kind: "poll" }] };
  if (msg.location || msg.venue)
    return { placeholder: "[\u4F4D\u7F6E]", attachments: [{ kind: "location" }] };
  if (msg.contact)
    return { placeholder: "[\u8054\u7CFB\u4EBA]", attachments: [{ kind: "contact" }] };
  if (msg.dice)
    return { placeholder: `[\u9AB0\u5B50 ${msg.dice.emoji} ${msg.dice.value}]`, attachments: [{ kind: "dice" }] };
  return null;
}
function imagesOf(msg, ctx) {
  if (msg.photo?.length) {
    const largest = msg.photo[msg.photo.length - 1];
    return [ctx.image(largest.file_id, "image/jpeg", largest.file_size)];
  }
  if (msg.document?.mime_type?.startsWith("image/") && msg.document.mime_type !== "image/svg+xml") {
    return [ctx.image(msg.document.file_id, msg.document.mime_type, msg.document.file_size)];
  }
  if (msg.sticker && !msg.sticker.is_animated && !msg.sticker.is_video) {
    return [ctx.image(msg.sticker.file_id, "image/webp", msg.sticker.file_size)];
  }
  return [];
}
function mentionsBot(text, entities, me) {
  if (!text || !entities)
    return false;
  const handle = me.username ? `@${me.username.toLowerCase()}` : null;
  return entities.some((e) => e.type === "mention" && handle !== null && text.slice(e.offset, e.offset + e.length).toLowerCase() === handle || e.type === "text_mention" && e.user?.id === me.id || e.type === "bot_command" && handle !== null && text.slice(e.offset, e.offset + e.length).toLowerCase().endsWith(handle));
}
function replyTargetOf(msg, ctx) {
  const reply = msg.reply_to_message;
  if (!reply || reply.forum_topic_created)
    return;
  const media = mediaOf(reply);
  const images = imagesOf(reply, ctx);
  const forwardedFrom = forwardOf(reply);
  return {
    messageId: String(reply.message_id),
    sender: messageSender(reply),
    text: reply.text ?? reply.caption ?? media?.placeholder ?? "",
    fromSelf: reply.from?.id === ctx.me.id,
    ...forwardedFrom ? { forwardedFrom } : {},
    ...images.length ? { images } : {}
  };
}
function normalizeMessage(msg, ctx, opts) {
  const media = mediaOf(msg);
  const body = msg.text ?? msg.caption;
  if (body === undefined && !media)
    return null;
  let kind = msg.text !== undefined ? "text" : msg.caption !== undefined ? "caption" : "media";
  if (opts.channelPost)
    kind = "channel_post";
  const images = imagesOf(msg, ctx);
  const replyTo = replyTargetOf(msg, ctx);
  const forwardedFrom = forwardOf(msg);
  const threadId = msg.is_topic_message && msg.message_thread_id ? String(msg.message_thread_id) : undefined;
  return {
    instanceId: ctx.instanceId,
    platform: "telegram",
    chatId: String(msg.chat.id),
    chatType: chatTypeOf(msg.chat),
    chatTitle: chatTitle(msg.chat),
    chatUsername: msg.chat.username ?? null,
    ...threadId ? { threadId } : {},
    messageId: String(msg.message_id),
    sender: messageSender(msg),
    kind,
    text: body ?? media?.placeholder ?? "",
    ...replyTo ? { replyTo } : {},
    ...forwardedFrom ? { forwardedFrom } : {},
    mentionsSelf: mentionsBot(msg.text ?? msg.caption, msg.entities ?? msg.caption_entities, ctx.me),
    ...opts.edit ? { isEdit: true } : {},
    ...images.length ? { images } : {},
    ...media?.attachments.length ? { attachments: media.attachments } : {},
    timestampMs: (opts.edit && msg.edit_date ? msg.edit_date : msg.date) * 1000,
    raw: msg
  };
}
var PRESENT = new Set(["creator", "administrator", "member"]);
var ADMIN = new Set(["creator", "administrator"]);
function isPresent(member) {
  return PRESENT.has(member.status) || member.status === "restricted" && member.is_member === true;
}
function memberEvent(update, ctx, self) {
  const before = isPresent(update.old_chat_member);
  const after = isPresent(update.new_chat_member);
  const user = update.new_chat_member.user;
  let kind;
  if (self)
    kind = !before && after ? "self_added" : before && !after ? "self_removed" : "updated";
  else
    kind = !before && after ? "joined" : before && !after ? "left" : "updated";
  const adminChanged = ADMIN.has(update.old_chat_member.status) || ADMIN.has(update.new_chat_member.status);
  return {
    instanceId: ctx.instanceId,
    platform: "telegram",
    chatId: String(update.chat.id),
    chatType: chatTypeOf(update.chat),
    chatTitle: chatTitle(update.chat),
    chatUsername: update.chat.username ?? null,
    kind,
    user: senderOf(user),
    ...update.from && update.from.id !== user.id ? { actor: senderOf(update.from) } : {},
    ...update.via_join_request ? { viaJoinRequest: true } : {},
    ...adminChanged ? { adminChanged: true } : {},
    timestampMs: update.date * 1000
  };
}
function actionEvent(query, ctx) {
  const msg = query.message;
  if (!msg || query.data === undefined)
    return null;
  const data = ctx.resolveData?.(query.data) ?? query.data;
  return {
    instanceId: ctx.instanceId,
    platform: "telegram",
    chatId: String(msg.chat.id),
    chatType: chatTypeOf(msg.chat),
    actionId: query.id,
    data,
    messageId: String(msg.message_id),
    user: senderOf(query.from),
    timestampMs: Date.now()
  };
}
function normalizeUpdate(update, ctx) {
  const msg = update.message ?? update.edited_message ?? update.channel_post ?? update.edited_channel_post;
  if (msg) {
    const message = normalizeMessage(msg, ctx, {
      edit: Boolean(update.edited_message ?? update.edited_channel_post),
      channelPost: Boolean(update.channel_post ?? update.edited_channel_post)
    });
    return message ? [{ type: "message", message }] : [];
  }
  if (update.callback_query) {
    const action = actionEvent(update.callback_query, ctx);
    return action ? [{ type: "action", action }] : [];
  }
  if (update.chat_member)
    return [{ type: "member", event: memberEvent(update.chat_member, ctx, false) }];
  if (update.my_chat_member)
    return [{ type: "member", event: memberEvent(update.my_chat_member, ctx, true) }];
  if (update.chat_join_request) {
    const req = update.chat_join_request;
    return [{
      type: "member",
      event: {
        instanceId: ctx.instanceId,
        platform: "telegram",
        chatId: String(req.chat.id),
        chatType: chatTypeOf(req.chat),
        chatTitle: chatTitle(req.chat),
        chatUsername: req.chat.username ?? null,
        kind: "join_request",
        user: senderOf(req.from),
        timestampMs: req.date * 1000
      }
    }];
  }
  return [];
}

// plugins/channel-telegram/src/index.ts
var PLATFORM = "telegram";
var MAX_MESSAGE = 4096;
var MAX_CALLBACK_BYTES = 64;
var MAX_IMAGE_BYTES = 20 * 1024 * 1024;
var DRAFT_INTERVAL_MS = 250;
var MAX_AVATAR_BYTES = 5 * 1024 * 1024;
var TelegramConfig = z.object({
  tokenSecret: z.string().min(1).max(64).describe("Vault secret (kind telegram_bot_token) that holds the bot token"),
  mode: z.enum(["polling", "webhook"]).default("polling").describe("polling: getUpdates long polling; webhook: Telegram calls the console URL"),
  publicUrl: z.string().regex(/^https:\/\/[^\s/?#]+(?::\d+)?(?:\/[^\s?#]*)?$/, "an https:// URL").optional().describe("Public HTTPS origin that reaches the console listener (webhook mode)"),
  webhookSecret: z.string().min(1).max(64).optional().describe("Vault secret for X-Telegram-Bot-Api-Secret-Token; derived from the bot token when empty"),
  streaming: z.boolean().default(true).describe("Stream replies with sendMessageDraft where Telegram allows it"),
  dropPendingUpdates: z.boolean().default(false),
  pollTimeoutSec: z.number().int().min(1).max(50).default(30)
});
var CAPABILITIES = {
  richFormat: "html",
  maxMessageLength: MAX_MESSAGE,
  supportsThreads: true,
  supportsEdit: true,
  supportsDelete: true,
  supportsFiles: true,
  supportsTyping: true,
  supportsButtons: true,
  supportsModeration: true
};
function tgChatId(chatId) {
  return /^-?\d{1,20}$/.test(chatId) ? Number(chatId) : chatId;
}
function tgNumber(value, what) {
  if (!/^-?\d{1,20}$/.test(value))
    throw new Error(`invalid Telegram ${what}: ${value}`);
  return Number(value);
}
var IMAGE_EXT = /\.(?:jpe?g|png|webp)$/i;
function pickAvatar(sizes) {
  for (let i = sizes.length - 1;i >= 0; i--) {
    const size = sizes[i];
    if (size.file_size === undefined || size.file_size <= MAX_AVATAR_BYTES)
      return size;
  }
  return sizes[0];
}
function createTelegramInstance(ctx) {
  const config = ctx.config;
  if (config.mode === "webhook" && !config.publicUrl)
    throw new Error("webhook mode needs publicUrl (the public https:// origin of the console)");
  const token = ctx.secrets.resolve(config.tokenSecret);
  const api = new TelegramApi(ctx.http, token);
  const botIdFromToken = /^(\d+):/.exec(token)?.[1];
  const inbound = new Inbound(ctx);
  const aliases = new TtlMap(7 * 86400000, 20000);
  const seenUpdates = new TtlMap(10 * 60000, 1e4);
  const draftUnsupported = new Set;
  const lastDraftAt = new Map;
  let draftsDisabled = !config.streaming;
  let me;
  let running = false;
  let loop;
  let stopper;
  let webhookSecret;
  let aliasSeq = 0;
  const normalizeCtx = () => ({
    instanceId: ctx.instanceId,
    me: { id: me?.id ?? Number(botIdFromToken ?? 0), ...me?.username ? { username: me.username } : {} },
    image: (fileId, mime, size) => imageLoader(fileId, mime, size),
    resolveData: (data) => data.startsWith("x:") ? aliases.get(data) : undefined
  });
  function imageLoader(fileId, mime, size) {
    return {
      mime,
      ...size ? { size } : {},
      async load(signal) {
        const file = await api.call("getFile", { file_id: fileId }, { signal });
        if (!file.file_path)
          throw new Error("Telegram did not return a file path (file larger than 20 MB?)");
        const res = await api.download(file.file_path, signal);
        if (!res.ok)
          throw new Error(`Telegram file download failed (HTTP ${res.status})`);
        return readCapped(res, MAX_IMAGE_BYTES);
      }
    };
  }
  function callbackData(data) {
    if (new TextEncoder().encode(data).byteLength <= MAX_CALLBACK_BYTES)
      return data;
    const alias = `x:${(++aliasSeq).toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    aliases.set(alias, data);
    return alias;
  }
  function keyboard(buttons) {
    if (buttons === undefined)
      return;
    return {
      inline_keyboard: buttons.map((row) => row.flatMap((b) => b.url ? [{ text: b.text, url: b.url }] : b.data !== undefined ? [{ text: b.text, callback_data: callbackData(b.data) }] : [])).filter((row) => row.length > 0)
    };
  }
  const parseMode = (message) => message.format === "html" ? { parse_mode: "HTML" } : {};
  function rethrow(err, message) {
    if (err instanceof TelegramApiError && err.isParseError && message.format !== "plain")
      throw new ChannelFormatError(err.description);
    throw err;
  }
  async function handleUpdate(update) {
    if (seenUpdates.has(update.update_id))
      return;
    seenUpdates.set(update.update_id, true);
    const events = normalizeUpdate(update, normalizeCtx());
    if (update.callback_query && !events.length) {
      await api.call("answerCallbackQuery", { callback_query_id: update.callback_query.id }).catch(() => {
        return;
      });
    }
    for (const event of events)
      await inbound.emit(event);
  }
  async function pollLoop(signal) {
    let offset = ctx.storage.get("offset");
    let failures = 0;
    while (!signal.aborted) {
      try {
        const updates = await api.call("getUpdates", {
          ...offset !== undefined ? { offset } : {},
          timeout: config.pollTimeoutSec,
          allowed_updates: UPDATE_TYPES
        }, { signal });
        failures = 0;
        for (const update of updates) {
          offset = update.update_id + 1;
          await handleUpdate(update);
        }
        if (updates.length)
          ctx.storage.set("offset", offset);
      } catch (err) {
        if (signal.aborted)
          return;
        failures++;
        const conflict = err instanceof TelegramApiError && err.code === 409;
        ctx.log.warn("telegram polling failed", { err: errorMessage(err), failures });
        ctx.reportStatus({ state: "reconnecting", mode: "polling", error: errorMessage(err).slice(0, 200) });
        if (conflict)
          await api.call("deleteWebhook", { drop_pending_updates: false }, { signal }).catch(() => {
            return;
          });
        const retryAfter = err instanceof TelegramApiError && err.retryAfter ? err.retryAfter * 1000 : 0;
        await sleep(Math.max(retryAfter, backoffMs(failures, 30000)), signal).catch(() => {
          return;
        });
      }
    }
  }
  const directory = {
    async lookupChat(query) {
      try {
        const chat = await api.call("getChat", { chat_id: tgChatId(query.startsWith("@") || /^-?\d+$/.test(query) ? query : `@${query}`) });
        return { chatId: String(chat.id), chatType: chatTypeOf(chat), title: chatTitle(chat), ...chat.username ? { username: chat.username } : {} };
      } catch {
        return null;
      }
    },
    async getMember(chatId, userId, signal) {
      try {
        return memberOf(await api.call("getChatMember", { chat_id: tgChatId(chatId), user_id: tgNumber(userId, "user id") }, { signal }));
      } catch (err) {
        if (err instanceof TelegramApiError && err.code === 400)
          return null;
        throw err;
      }
    },
    async listAdministrators(chatId) {
      return (await api.call("getChatAdministrators", { chat_id: tgChatId(chatId) })).map(memberOf);
    },
    async getUserProfile(userId, signal) {
      const id = tgNumber(userId, "user id");
      let chat;
      try {
        chat = await api.call("getChat", { chat_id: id }, { signal });
      } catch (err) {
        if (signal?.aborted)
          throw err;
        ctx.log.debug("telegram getChat for profile failed", { err: errorMessage(err) });
      }
      let avatar;
      try {
        const photos = await api.call("getUserProfilePhotos", { user_id: id, limit: 1 }, { signal });
        const photo = pickAvatar(photos.photos?.[0] ?? []);
        if (photo?.file_id)
          avatar = imageLoader(photo.file_id, "image/jpeg", photo.file_size);
      } catch (err) {
        if (signal?.aborted)
          throw err;
        ctx.log.debug("telegram getUserProfilePhotos failed", { err: errorMessage(err) });
      }
      if (!chat && !avatar)
        return null;
      const displayName = chat ? [chat.first_name, chat.last_name].filter(Boolean).join(" ").trim() || chat.title : undefined;
      return {
        userId,
        ...displayName ? { displayName } : {},
        ...chat?.username ? { username: chat.username } : {},
        ...chat?.bio ? { bio: chat.bio } : {},
        ...avatar ? { avatar } : {}
      };
    }
  };
  const port = {
    get identity() {
      return me ? { platform: PLATFORM, id: String(me.id), name: userName(me), ...me.username ? { username: me.username } : {} } : { platform: PLATFORM, id: botIdFromToken ?? ctx.instanceId, name: ctx.name };
    },
    async send(chatId, message, opts = {}) {
      const params = {
        chat_id: tgChatId(chatId),
        text: message.text,
        ...parseMode(message),
        link_preview_options: { is_disabled: true },
        ...opts.threadId ? { message_thread_id: tgNumber(opts.threadId, "thread id") } : {},
        ...opts.replyTo ? { reply_parameters: { message_id: tgNumber(opts.replyTo, "message id"), allow_sending_without_reply: true } } : {},
        ...opts.silent ? { disable_notification: true } : {},
        ...opts.buttons?.length ? { reply_markup: keyboard(opts.buttons) } : {}
      };
      try {
        const sent = await api.call("sendMessage", params);
        return String(sent.message_id);
      } catch (err) {
        if (err instanceof TelegramApiError && err.isThreadNotFound && params.message_thread_id !== undefined) {
          delete params.message_thread_id;
          try {
            return String((await api.call("sendMessage", params)).message_id);
          } catch (retryErr) {
            rethrow(retryErr, message);
          }
        }
        rethrow(err, message);
      }
    },
    async edit(chatId, messageId, message, opts = {}) {
      try {
        await api.call("editMessageText", {
          chat_id: tgChatId(chatId),
          message_id: tgNumber(messageId, "message id"),
          text: message.text,
          ...parseMode(message),
          link_preview_options: { is_disabled: true },
          ...opts.buttons !== undefined ? { reply_markup: keyboard(opts.buttons) } : {}
        });
      } catch (err) {
        if (err instanceof TelegramApiError && err.isNotModified)
          return;
        rethrow(err, message);
      }
    },
    async deleteMessage(chatId, messageId) {
      try {
        return await api.call("deleteMessage", { chat_id: tgChatId(chatId), message_id: tgNumber(messageId, "message id") });
      } catch (err) {
        ctx.log.debug("telegram deleteMessage failed", { err: errorMessage(err) });
        return false;
      }
    },
    async sendDocument(chatId, file, caption, opts = {}) {
      const asPhoto = IMAGE_EXT.test(file.name) && file.bytes.byteLength <= 10 * 1024 * 1024;
      const build = (field) => {
        const form = new FormData;
        form.set("chat_id", String(chatId));
        form.set(field, new Blob([file.bytes]), file.name);
        if (caption)
          form.set("caption", caption.slice(0, 1024));
        if (opts.threadId)
          form.set("message_thread_id", String(tgNumber(opts.threadId, "thread id")));
        if (opts.replyTo)
          form.set("reply_parameters", JSON.stringify({ message_id: tgNumber(opts.replyTo, "message id"), allow_sending_without_reply: true }));
        if (opts.silent)
          form.set("disable_notification", "true");
        return form;
      };
      if (asPhoto) {
        try {
          return String((await api.call("sendPhoto", build("photo"))).message_id);
        } catch (err) {
          ctx.log.debug("telegram sendPhoto failed, sending as document", { err: errorMessage(err) });
        }
      }
      return String((await api.call("sendDocument", build("document"))).message_id);
    },
    async sendTyping(chatId, threadId) {
      await api.call("sendChatAction", {
        chat_id: tgChatId(chatId),
        action: "typing",
        ...threadId ? { message_thread_id: Number(threadId) } : {}
      }, { maxRetryAfterSec: 0 }).catch(() => {
        return;
      });
    },
    messageLink(chat, messageId) {
      if (chat.chatType === "private")
        return null;
      if (chat.username)
        return `https://t.me/${chat.username}/${messageId}`;
      const internal = /^-100(\d+)$/.exec(chat.chatId)?.[1];
      return internal ? `https://t.me/c/${internal}/${messageId}` : null;
    },
    directory
  };
  async function defaultPermissions(chatId) {
    const chat = await api.call("getChat", { chat_id: tgChatId(chatId) });
    if (chat.permissions)
      return chat.permissions;
    return Object.fromEntries(PERMISSION_KEYS.map((key) => [key, key.startsWith("can_send") || key === "can_add_web_page_previews"]));
  }
  const none = () => Object.fromEntries(PERMISSION_KEYS.map((key) => [key, false]));
  const modPort = {
    async mute(chatId, userId, untilMs) {
      await api.call("restrictChatMember", {
        chat_id: tgChatId(chatId),
        user_id: tgNumber(userId, "user id"),
        permissions: none(),
        use_independent_chat_permissions: true,
        ...untilMs ? { until_date: Math.ceil(untilMs / 1000) } : {}
      });
    },
    async unmute(chatId, userId) {
      await api.call("restrictChatMember", {
        chat_id: tgChatId(chatId),
        user_id: tgNumber(userId, "user id"),
        permissions: await defaultPermissions(chatId),
        use_independent_chat_permissions: true
      });
    },
    async ban(chatId, userId, opts = {}) {
      await api.call("banChatMember", {
        chat_id: tgChatId(chatId),
        user_id: tgNumber(userId, "user id"),
        ...opts.untilMs ? { until_date: Math.ceil(opts.untilMs / 1000) } : {},
        ...opts.revokeMessages ? { revoke_messages: true } : {}
      });
    },
    async unban(chatId, userId) {
      await api.call("unbanChatMember", { chat_id: tgChatId(chatId), user_id: tgNumber(userId, "user id"), only_if_banned: true });
    },
    async kick(chatId, userId) {
      await api.call("banChatMember", { chat_id: tgChatId(chatId), user_id: tgNumber(userId, "user id"), until_date: Math.ceil(Date.now() / 1000) + 60 });
      await api.call("unbanChatMember", { chat_id: tgChatId(chatId), user_id: tgNumber(userId, "user id"), only_if_banned: true });
    },
    async lockChat(chatId, mode) {
      const snapshot = await defaultPermissions(chatId);
      const locked = mode === "all" ? none() : {
        ...snapshot,
        can_add_web_page_previews: false,
        can_send_audios: false,
        can_send_documents: false,
        can_send_photos: false,
        can_send_videos: false,
        can_send_video_notes: false,
        can_send_voice_notes: false,
        can_send_other_messages: false
      };
      await api.call("setChatPermissions", { chat_id: tgChatId(chatId), permissions: locked, use_independent_chat_permissions: true });
      return snapshot;
    },
    async unlockChat(chatId, snapshot) {
      const permissions = snapshot && typeof snapshot === "object" ? snapshot : await defaultPermissions(chatId);
      await api.call("setChatPermissions", { chat_id: tgChatId(chatId), permissions, use_independent_chat_permissions: true });
    },
    async approveJoinRequest(chatId, userId) {
      await api.call("approveChatJoinRequest", { chat_id: tgChatId(chatId), user_id: tgNumber(userId, "user id") });
    },
    async declineJoinRequest(chatId, userId) {
      await api.call("declineChatJoinRequest", { chat_id: tgChatId(chatId), user_id: tgNumber(userId, "user id") });
    },
    async pin(chatId, messageId, silent = true) {
      await api.call("pinChatMessage", { chat_id: tgChatId(chatId), message_id: tgNumber(messageId, "message id"), disable_notification: silent });
    },
    async unpin(chatId, messageId) {
      await api.call("unpinChatMessage", { chat_id: tgChatId(chatId), ...messageId ? { message_id: tgNumber(messageId, "message id") } : {} });
    },
    async unpinAll(chatId) {
      await api.call("unpinAllChatMessages", { chat_id: tgChatId(chatId) });
    }
  };
  const adapter = {
    port,
    modPort,
    interactionPort: {
      async answerAction(actionId, textValue, alert) {
        await api.call("answerCallbackQuery", {
          callback_query_id: actionId,
          ...textValue ? { text: textValue.slice(0, 200) } : {},
          ...alert ? { show_alert: true } : {}
        }, { maxRetryAfterSec: 0 });
      }
    },
    ...config.streaming ? {
      streamPort: {
        async sendDraft(chatId, draftId, message, opts = {}) {
          if (draftsDisabled || draftUnsupported.has(chatId) || !/^\d+$/.test(chatId))
            return false;
          const key = `${chatId}:${draftId}`;
          const last = lastDraftAt.get(key) ?? 0;
          if (Date.now() - last < DRAFT_INTERVAL_MS)
            return true;
          lastDraftAt.set(key, Date.now());
          if (lastDraftAt.size > 500)
            lastDraftAt.delete(lastDraftAt.keys().next().value);
          try {
            await api.call("sendMessageDraft", {
              chat_id: Number(chatId),
              draft_id: draftId,
              text: message.text || "\u2026",
              ...parseMode(message),
              ...opts.threadId ? { message_thread_id: Number(opts.threadId) } : {}
            }, { signal: opts.signal, maxRetryAfterSec: 0 });
            return true;
          } catch (err) {
            if (opts.signal?.aborted)
              throw err;
            if (err instanceof TelegramApiError && err.isParseError && message.format !== "plain")
              throw new ChannelFormatError(err.description);
            if (err instanceof TelegramApiError && err.code === 404)
              draftsDisabled = true;
            else if (err instanceof TelegramApiError && err.code === 400)
              draftUnsupported.add(chatId);
            ctx.log.debug("telegram draft unavailable, falling back to typing", { err: errorMessage(err) });
            return false;
          }
        }
      }
    } : {},
    isRunning: () => running,
    async start(sink) {
      inbound.attach(sink);
      me = await api.call("getMe", {}, { signal: ctx.signal });
      stopper = new AbortController;
      const signal = AbortSignal.any([stopper.signal, ctx.signal]);
      if (config.mode === "webhook") {
        webhookSecret = config.webhookSecret ? ctx.secrets.resolve(config.webhookSecret) : (await hmacHex("SHA-256", token, `tgseek-webhook:${ctx.instanceId}`)).slice(0, 64);
        if (!/^[A-Za-z0-9_-]{1,256}$/.test(webhookSecret))
          throw new Error("the webhook secret may only contain A-Z, a-z, 0-9, _ and -");
        const url = `${config.publicUrl.replace(/\/+$/, "")}${ctx.webhookPath}`;
        await api.call("setWebhook", {
          url,
          secret_token: webhookSecret,
          allowed_updates: UPDATE_TYPES,
          drop_pending_updates: config.dropPendingUpdates,
          max_connections: 40
        }, { signal });
        running = true;
      } else {
        await api.call("deleteWebhook", { drop_pending_updates: config.dropPendingUpdates }, { signal });
        running = true;
        loop = pollLoop(signal);
      }
      ctx.reportStatus({ state: "connected", mode: config.mode, account: me.username ? `@${me.username}` : String(me.id) });
    },
    async stop() {
      running = false;
      stopper?.abort(new Error("instance stopped"));
      await loop?.catch(() => {
        return;
      });
      loop = undefined;
      inbound.detach();
      aliases.clear();
    },
    async handleWebhook(req) {
      if (config.mode !== "webhook")
        return text("this instance uses long polling", 404);
      if (req.method !== "POST")
        return text("method not allowed", 405);
      if (!running || !webhookSecret)
        return text("not ready", 503);
      const given = req.headers.get("x-telegram-bot-api-secret-token") ?? "";
      if (!safeEqual(given, webhookSecret))
        return text("forbidden", 401);
      let update;
      try {
        update = await req.json();
      } catch {
        return text("invalid JSON", 400);
      }
      if (typeof update?.update_id !== "number")
        return text("invalid update", 400);
      handleUpdate(update).catch((err) => ctx.log.warn("telegram update failed", { err: errorMessage(err) }));
      return text("ok");
    }
  };
  return adapter;
}
function memberOf(member) {
  const status = member.status === "creator" ? "owner" : member.status === "administrator" ? "admin" : member.status === "member" ? "member" : member.status === "restricted" ? member.is_member === false ? "left" : "restricted" : member.status === "kicked" ? "banned" : "left";
  return {
    id: String(member.user.id),
    name: userName(member.user),
    ...member.user.username ? { username: member.user.username } : {},
    isBot: member.user.is_bot,
    status,
    ...member.status === "creator" ? { canPost: true } : member.status === "administrator" && member.can_post_messages !== undefined ? { canPost: member.can_post_messages } : {}
  };
}
var telegramDriver = defineChannelDriver({
  platform: PLATFORM,
  name: "Telegram",
  description: "Telegram Bot API: long polling or webhook, streaming drafts, inline buttons, join verification, moderation and forum topics.",
  capabilities: CAPABILITIES,
  instanceConfigSchema: TelegramConfig,
  createInstance: (ctx) => createTelegramInstance(ctx)
});
var src_default = definePlugin({
  id: "channel-telegram",
  name: "Telegram",
  description: "Connect Telegram bots to tgseek: polling or webhook, streaming drafts, buttons, join verification and moderation.",
  version: "1.2.0",
  risk: "elevated",
  category: "channel",
  permissions: {
    channel: [PLATFORM],
    network: ["api.telegram.org"],
    secrets: ["telegram_bot_token", "telegram_webhook_secret"],
    storage: ["plugin"]
  },
  setup(api) {
    api.channel(telegramDriver);
  }
});
export {
  CAPABILITIES,
  MAX_MESSAGE,
  PLATFORM,
  TelegramConfig,
  createTelegramInstance,
  src_default as default,
  memberOf,
  pickAvatar,
  telegramDriver,
  tgChatId
};
