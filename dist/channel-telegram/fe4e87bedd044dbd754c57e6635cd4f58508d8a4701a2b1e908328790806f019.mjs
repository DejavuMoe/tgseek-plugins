// @bun
// plugins/channel-telegram/src/index.ts
import {
  ChannelFormatError,
  defineChannelDriver,
  definePlugin,
  z as z2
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
  const tooLarge = new Error(`file is larger than ${maxBytes} bytes`);
  if (Number(res.headers.get("content-length")) > maxBytes) {
    res.body?.cancel().catch(() => {});
    throw tooLarge;
  }
  if (!res.body)
    return new Uint8Array;
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;; ) {
      const { done, value } = await reader.read();
      if (done)
        break;
      size += value.byteLength;
      if (size > maxBytes) {
        reader.cancel().catch(() => {});
        throw tooLarge;
      }
      if (value.byteLength)
        chunks.push(value);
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
  async dispatch(event) {
    if (this.sink)
      await this.sink(event);
    else if (!await this.ctx.inbound.dispatch(event))
      throw new Error("inbound event was rejected");
  }
  async emit(event) {
    try {
      await this.dispatch(event);
    } catch (err) {
      this.ctx.log.warn("inbound event was not handled", { type: event.type, err: errorMessage(err) });
    }
  }
}
function inboundLinks(targets) {
  const links = new Set;
  for (const target of targets) {
    if (typeof target !== "string")
      continue;
    const url = target.trim();
    if (url)
      links.add(url);
    if (links.size === 50)
      break;
  }
  return links.size ? { links: [...links] } : {};
}
var MAX_REACTIONS = 20;
var MAX_REACTION_CHARS = 64;
function reactionList(names) {
  const out = [];
  for (const name of names) {
    if (typeof name !== "string" || !name || name.length > MAX_REACTION_CHARS || out.includes(name))
      continue;
    out.push(name);
    if (out.length === MAX_REACTIONS)
      break;
  }
  return out;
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
  get isGenerationStopped() {
    return this.code === 400 && /generation[ _]stopped|stopped_message_generation|DRAFT_STOPPED/i.test(this.description);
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
  "chat_join_request",
  "message_reaction",
  "stopped_message_generation"
];
var MEDIA_METHODS = {
  photo: { method: "sendPhoto", field: "photo" },
  voice: { method: "sendVoice", field: "voice" },
  audio: { method: "sendAudio", field: "audio" },
  video: { method: "sendVideo", field: "video" },
  animation: { method: "sendAnimation", field: "animation" },
  document: { method: "sendDocument", field: "document" },
  sticker: { method: "sendSticker", field: "sticker" }
};
var STICKER_SET_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
var DICE_EMOJI = ["\uD83C\uDFB2", "\uD83C\uDFAF", "\uD83C\uDFC0", "\u26BD", "\uD83C\uDFB3", "\uD83C\uDFB0"];
var TOPIC_ICON_COLORS = [7322096, 16766590, 13338331, 9367192, 16749490, 16478047];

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
function fromLinkedChannel(msg, ctx) {
  if (msg.is_automatic_forward)
    return true;
  const linked = ctx?.linkedChat?.(String(msg.chat.id));
  return linked === undefined || linked === String(msg.sender_chat?.id);
}
function messageSender(msg, ctx) {
  if (msg.sender_chat) {
    const anonymousAdmin = msg.sender_chat.id === msg.chat.id && msg.chat.type !== "channel";
    const linkedChannel = !anonymousAdmin && msg.chat.type !== "channel" && fromLinkedChannel(msg, ctx);
    return {
      id: String(msg.sender_chat.id),
      name: chatTitle(msg.sender_chat),
      ...msg.sender_chat.username ? { username: msg.sender_chat.username } : {},
      isBot: false,
      kind: anonymousAdmin ? "anonymous_admin" : "chat",
      ...linkedChannel ? { linkedChannel: true } : {}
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
function placeholderOf(msg) {
  if (msg.photo?.length)
    return "[\u56FE\u7247]";
  if (msg.sticker) {
    const set = msg.sticker.set_name && STICKER_SET_NAME.test(msg.sticker.set_name) ? ` set=${msg.sticker.set_name}` : "";
    return `[\u8D34\u7EB8${msg.sticker.emoji ? ` ${msg.sticker.emoji}` : ""}${set}]`;
  }
  if (msg.animation)
    return "[\u52A8\u56FE]";
  if (msg.video)
    return "[\u89C6\u9891]";
  if (msg.video_note)
    return "[\u89C6\u9891\u6D88\u606F]";
  if (msg.voice)
    return "[\u8BED\u97F3]";
  if (msg.audio)
    return `[\u97F3\u9891${msg.audio.title ? ` ${msg.audio.title}` : ""}]`;
  if (msg.document)
    return `[\u6587\u4EF6${msg.document.file_name ? ` ${msg.document.file_name}` : ""}]`;
  if (msg.poll)
    return `[\u6295\u7968 ${msg.poll.question}]`;
  if (msg.location || msg.venue)
    return "[\u4F4D\u7F6E]";
  if (msg.contact)
    return "[\u8054\u7CFB\u4EBA]";
  if (msg.dice)
    return `[\u9AB0\u5B50 ${msg.dice.emoji} ${msg.dice.value}]`;
  return null;
}
function meta(kind, fields) {
  return {
    kind,
    ...fields.mime ? { mime: fields.mime } : {},
    ...fields.filename ? { filename: fields.filename } : {},
    ...fields.size ? { size: fields.size } : {},
    ...fields.durationSec ? { durationSec: fields.durationSec } : {}
  };
}
function attachmentsOf(msg, ctx) {
  const out = [];
  if (msg.voice)
    out.push([msg.voice.file_id, meta("voice", { mime: msg.voice.mime_type ?? "audio/ogg", size: msg.voice.file_size, durationSec: msg.voice.duration })]);
  if (msg.audio) {
    out.push([msg.audio.file_id, meta("audio", { mime: msg.audio.mime_type, filename: msg.audio.file_name, size: msg.audio.file_size, durationSec: msg.audio.duration })]);
  }
  if (msg.video) {
    out.push([msg.video.file_id, meta("video", { mime: msg.video.mime_type ?? "video/mp4", filename: msg.video.file_name, size: msg.video.file_size, durationSec: msg.video.duration })]);
  }
  if (msg.video_note)
    out.push([msg.video_note.file_id, meta("video", { mime: "video/mp4", size: msg.video_note.file_size, durationSec: msg.video_note.duration })]);
  if (msg.animation) {
    out.push([msg.animation.file_id, meta("animation", {
      mime: msg.animation.mime_type ?? "video/mp4",
      filename: msg.animation.file_name,
      size: msg.animation.file_size,
      durationSec: msg.animation.duration
    })]);
  } else if (msg.document) {
    out.push([msg.document.file_id, meta("document", { mime: msg.document.mime_type, filename: msg.document.file_name, size: msg.document.file_size })]);
  }
  if (msg.sticker) {
    const mime = msg.sticker.is_animated ? "application/x-tgsticker" : msg.sticker.is_video ? "video/webm" : "image/webp";
    out.push([msg.sticker.file_id, meta("sticker", { mime, size: msg.sticker.file_size })]);
  }
  return out.map(([fileId, m]) => ctx.file(fileId, m));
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
function* textLinks(msg) {
  for (const entities of [msg.entities, msg.caption_entities]) {
    for (const entity of entities ?? []) {
      if (entity.type === "text_link")
        yield entity.url;
    }
  }
}
function mentionsBot(text, entities, me) {
  if (!text || !entities)
    return false;
  const handle = me.username ? `@${me.username.toLowerCase()}` : null;
  return entities.some((e) => e.type === "mention" && handle !== null && text.slice(e.offset, e.offset + e.length).toLowerCase() === handle || e.type === "text_mention" && e.user?.id === me.id || e.type === "bot_command" && handle !== null && text.slice(e.offset, e.offset + e.length).toLowerCase().endsWith(handle));
}
function textAfterMention(text, entities, me) {
  if (!text || !entities)
    return;
  const handle = me.username ? `@${me.username.toLowerCase()}` : null;
  const lead = entities.find((e) => e.offset === 0 && (e.type === "mention" && handle !== null && text.slice(0, e.length).toLowerCase() === handle || e.type === "text_mention" && e.user?.id === me.id));
  return lead ? text.slice(lead.length).trimStart() : undefined;
}
function replyTargetOf(msg, ctx) {
  const reply = msg.reply_to_message;
  if (!reply || reply.forum_topic_created)
    return;
  const images = imagesOf(reply, ctx);
  const attachments = attachmentsOf(reply, ctx);
  const forwardedFrom = forwardOf(reply);
  return {
    messageId: String(reply.message_id),
    sender: messageSender(reply),
    text: reply.text ?? reply.caption ?? placeholderOf(reply) ?? "",
    fromSelf: reply.from?.id === ctx.me.id,
    ...forwardedFrom ? { forwardedFrom } : {},
    ...images.length ? { images } : {},
    ...attachments.length ? { attachments } : {}
  };
}
function serviceKindOf(msg) {
  if (msg.new_chat_members?.length)
    return "joined";
  if (msg.left_chat_member)
    return "left";
  if (msg.pinned_message)
    return "pinned";
  if (msg.new_chat_title !== undefined || msg.new_chat_photo || msg.delete_chat_photo)
    return "chat_changed";
  if (msg.video_chat_scheduled || msg.video_chat_started || msg.video_chat_ended || msg.video_chat_participants_invited)
    return "video_chat";
  if (msg.forum_topic_created || msg.forum_topic_edited || msg.forum_topic_closed || msg.forum_topic_reopened || msg.general_forum_topic_hidden || msg.general_forum_topic_unhidden)
    return "topic";
  if (msg.group_chat_created || msg.supergroup_chat_created || msg.migrate_from_chat_id !== undefined || msg.message_auto_delete_timer_changed || msg.boost_added || msg.chat_background_set || msg.proximity_alert_triggered || msg.write_access_allowed)
    return "other";
  return null;
}
function serviceEvent(msg, ctx) {
  if (chatTypeOf(msg.chat) !== "group")
    return null;
  const kind = serviceKindOf(msg);
  if (!kind)
    return null;
  return {
    instanceId: ctx.instanceId,
    platform: "telegram",
    chatId: String(msg.chat.id),
    chatType: "group",
    chatTitle: chatTitle(msg.chat),
    messageId: String(msg.message_id),
    kind,
    timestampMs: msg.date * 1000
  };
}
function normalizeMessage(msg, ctx, opts) {
  const placeholder = placeholderOf(msg);
  const body = msg.text ?? msg.caption;
  if (body === undefined && placeholder === null)
    return null;
  let kind = msg.text !== undefined ? "text" : msg.caption !== undefined ? "caption" : "media";
  if (opts.channelPost)
    kind = "channel_post";
  const images = imagesOf(msg, ctx);
  const attachments = attachmentsOf(msg, ctx);
  const replyTo = replyTargetOf(msg, ctx);
  const forwardedFrom = forwardOf(msg);
  const threadId = msg.is_topic_message && msg.message_thread_id ? String(msg.message_thread_id) : undefined;
  const afterMention = textAfterMention(body, msg.entities ?? msg.caption_entities, ctx.me);
  return {
    instanceId: ctx.instanceId,
    platform: "telegram",
    chatId: String(msg.chat.id),
    chatType: chatTypeOf(msg.chat),
    chatTitle: chatTitle(msg.chat),
    chatUsername: msg.chat.username ?? null,
    ...threadId ? { threadId } : {},
    messageId: String(msg.message_id),
    sender: messageSender(msg, ctx),
    kind,
    text: body ?? placeholder ?? "",
    ...inboundLinks(textLinks(msg)),
    ...replyTo ? { replyTo } : {},
    ...forwardedFrom ? { forwardedFrom } : {},
    mentionsSelf: mentionsBot(msg.text ?? msg.caption, msg.entities ?? msg.caption_entities, ctx.me),
    ...afterMention !== undefined ? { textAfterMention: afterMention } : {},
    ...opts.edit ? { isEdit: true } : {},
    ...msg.is_automatic_forward ? { automaticForward: true } : {},
    ...images.length ? { images } : {},
    ...attachments.length ? { attachments } : {},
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
function reactionEmoji(list) {
  return reactionList((list ?? []).flatMap((r) => r.type === "emoji" && typeof r.emoji === "string" ? [r.emoji] : []));
}
function reactionEvent(update, ctx) {
  const user = update.user;
  if (!user || update.actor_chat || user.id === ctx.me.id)
    return null;
  const before = reactionEmoji(update.old_reaction);
  const current = reactionEmoji(update.new_reaction);
  const added = current.filter((e) => !before.includes(e));
  const removed = before.filter((e) => !current.includes(e));
  if (!added.length && !removed.length)
    return null;
  return {
    instanceId: ctx.instanceId,
    platform: "telegram",
    chatId: String(update.chat.id),
    chatType: chatTypeOf(update.chat),
    messageId: String(update.message_id),
    user: senderOf(user),
    current,
    added,
    removed,
    timestampMs: update.date * 1000
  };
}
function normalizeUpdate(update, ctx) {
  if (update.stopped_message_generation)
    return [];
  if (update.message) {
    const service = serviceEvent(update.message, ctx);
    if (service)
      return [{ type: "service", service }];
  }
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
  if (update.message_reaction) {
    const reaction = reactionEvent(update.message_reaction, ctx);
    return reaction ? [{ type: "reaction", reaction }] : [];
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

// plugins/channel-telegram/src/tools.ts
import { ChannelToolResult, defineChannelTool, PluginToolError, z } from "@tgseek/sdk";
var TELEGRAM_TOOL_NAMES = [
  "tg_ban_sender_chat",
  "tg_delete_messages",
  "tg_manage_admin",
  "tg_manage_invite_link",
  "tg_manage_topic",
  "tg_send_checklist",
  "tg_send_dice",
  "tg_send_location",
  "tg_set_chat_info",
  "tg_set_chat_permissions",
  "tg_sticker"
];
var STICKER_SET_TTL_MS = 10 * 60000;
var STICKER_SET_CACHE = 16;
var MAX_STICKER_VIEW_BYTES = 4 * 1024 * 1024;
var STICKER_VIEW_SPARE_TRIES = 4;
function stickerSetName(input) {
  const name = input.trim().replace(/^(?:https?:\/\/)?(?:t|telegram)\.me\/addstickers\//i, "").replace(/[/?#].*$/, "");
  if (!STICKER_SET_NAME.test(name))
    throw new PluginToolError("set must be a sticker set's short name or its https://t.me/addstickers/<name> link.");
  return name;
}
var bareEmoji = (emoji) => emoji.replace(/[\uFE0E\uFE0F]|\uD83C[\uDFFB-\uDFFF]/g, "").trim();
var EDITABLE_PERMISSIONS = [
  "can_send_messages",
  "can_send_audios",
  "can_send_documents",
  "can_send_photos",
  "can_send_videos",
  "can_send_polls",
  "can_send_other_messages",
  "can_add_web_page_previews",
  "can_invite_users",
  "can_pin_messages",
  "can_manage_topics"
];
var numericId = z.union([z.number().int(), z.string().trim().regex(/^-?\d{1,20}$/)]).transform((v) => Number(v));
var positiveId = z.union([z.number().int().positive(), z.string().trim().regex(/^\d{1,20}$/)]).transform((v) => Number(v));
function chatIdOf(ctx) {
  const id = ctx.chat.chatId;
  return /^-?\d{1,20}$/.test(id) ? Number(id) : id;
}
function threadOf(ctx) {
  const thread = ctx.turn?.threadId;
  return thread && /^\d{1,20}$/.test(thread) ? { message_thread_id: Number(thread) } : {};
}
function createTelegramTools(api, instanceId) {
  async function call(ctx, method, params) {
    if (ctx.chat.instanceId !== instanceId) {
      throw new PluginToolError("This tool only works in conversations of the Telegram bot it belongs to.");
    }
    try {
      return await api.call(method, { chat_id: chatIdOf(ctx), ...params }, { signal: ctx.signal });
    } catch (err) {
      if (err instanceof TelegramApiError && (!method.startsWith("send") || err.code >= 400 && err.code < 500))
        throw new PluginToolError(`Telegram refused ${method}: ${err.description}`);
      throw err;
    }
  }
  async function send(ctx, method, params, details) {
    const kind = method === "sendChecklist" ? "text" : "media";
    try {
      const sent = await call(ctx, method, params);
      if (!Number.isSafeInteger(sent?.message_id))
        throw new Error("missing Telegram receipt");
      const data = { ok: true, messageId: String(sent.message_id), ...details?.(sent) };
      return new ChannelToolResult(data, { kind, certainty: "sent" });
    } catch (err) {
      if (err instanceof PluginToolError)
        throw err;
      return new ChannelToolResult({ ok: false, uncertain: true }, { kind, certainty: "uncertain" });
    }
  }
  const sendLocation = defineChannelTool({
    name: "tg_send_location",
    description: "Send a map location to the current Telegram chat. Optional live_period (60\u201386400 s) shares a live location.",
    schema: z.object({
      latitude: z.number().min(-90).max(90).describe("Latitude in degrees"),
      longitude: z.number().min(-180).max(180).describe("Longitude in degrees"),
      live_period: z.number().int().min(60).max(86400).optional().describe("Seconds the live location stays updatable")
    }),
    anyOf: ["chat"],
    scopes: ["chat", "dm"],
    async execute(args, ctx) {
      return send(ctx, "sendLocation", {
        latitude: args.latitude,
        longitude: args.longitude,
        ...args.live_period ? { live_period: args.live_period } : {},
        ...threadOf(ctx)
      });
    }
  });
  const sendDice = defineChannelTool({
    name: "tg_send_dice",
    description: `Throw an animated Telegram dice in the current chat and report the value. emoji is one of ${DICE_EMOJI.join(" ")} (default \uD83C\uDFB2).`,
    schema: z.object({
      emoji: z.enum(DICE_EMOJI).optional().describe("Which dice animation to use")
    }),
    anyOf: ["chat"],
    scopes: ["chat", "dm"],
    async execute(args, ctx) {
      return send(ctx, "sendDice", { ...args.emoji ? { emoji: args.emoji } : {}, ...threadOf(ctx) }, (sent) => ({ emoji: sent.dice?.emoji ?? args.emoji ?? "\uD83C\uDFB2", value: sent.dice?.value ?? null }));
    }
  });
  const deleteMessages = defineChannelTool({
    name: "tg_delete_messages",
    description: "Delete 1\u2013100 messages of the current Telegram chat at once (deleteMessages). Messages that cannot be found are skipped.",
    schema: z.object({
      message_ids: z.array(positiveId).min(1).max(100).describe("msg_id values of the messages to delete")
    }),
    anyOf: ["mod"],
    scopes: ["chat", "channel"],
    async execute(args, ctx) {
      const ids = [...new Set(args.message_ids)].sort((a, b) => a - b);
      await call(ctx, "deleteMessages", { message_ids: ids });
      return { ok: true, requested: ids.length };
    }
  });
  const banSenderChat = defineChannelTool({
    name: "tg_ban_sender_chat",
    description: "Ban or unban a channel identity (sender chat) in the current Telegram group, to stop spam posted 'as a channel'. " + "While banned, its owner cannot post on behalf of any of their channels.",
    schema: z.object({
      action: z.enum(["ban", "unban"]),
      sender_chat_id: numericId.describe("Id of the channel the messages were sent as (negative, e.g. -100\u2026)")
    }),
    anyOf: ["mod"],
    scopes: ["chat"],
    async execute(args, ctx) {
      if (args.sender_chat_id >= 0)
        throw new PluginToolError("sender_chat_id must be the id of a channel or group (a negative number).");
      if (String(args.sender_chat_id) === ctx.chat.chatId)
        throw new PluginToolError("Cannot ban the current group's own identity (anonymous admin).");
      await call(ctx, args.action === "ban" ? "banChatSenderChat" : "unbanChatSenderChat", { sender_chat_id: args.sender_chat_id });
      return { ok: true, action: args.action, senderChatId: String(args.sender_chat_id) };
    }
  });
  const setChatInfo = defineChannelTool({
    name: "tg_set_chat_info",
    description: "Change the current Telegram chat's title and/or description, or remove its photo. An empty description clears it.",
    schema: z.object({
      title: z.string().trim().min(1).max(128).optional().describe("New chat title (1\u2013128 characters)"),
      description: z.string().trim().max(255).optional().describe("New chat description (0\u2013255 characters)"),
      delete_photo: z.boolean().optional().describe("true removes the chat photo")
    }),
    anyOf: ["mod"],
    scopes: ["chat", "channel"],
    async execute(args, ctx) {
      if (args.title === undefined && args.description === undefined && !args.delete_photo) {
        throw new PluginToolError("Provide at least one of title, description or delete_photo.");
      }
      const changed = [];
      if (args.title !== undefined) {
        await call(ctx, "setChatTitle", { title: args.title });
        changed.push("title");
      }
      if (args.description !== undefined) {
        await call(ctx, "setChatDescription", { description: args.description });
        changed.push("description");
      }
      if (args.delete_photo) {
        await call(ctx, "deleteChatPhoto", {});
        changed.push("photo");
      }
      return { ok: true, changed };
    }
  });
  const permissionShape = Object.fromEntries(EDITABLE_PERMISSIONS.map((key) => [key, z.boolean().optional()]));
  const setChatPermissions = defineChannelTool({
    name: "tg_set_chat_permissions",
    description: "Change the default member permissions of the current Telegram group. Only the permissions given change; the rest keep their current value.",
    schema: z.object(permissionShape),
    anyOf: ["mod"],
    scopes: ["chat"],
    async execute(args, ctx) {
      const changes = Object.fromEntries(Object.entries(args).filter(([, v]) => typeof v === "boolean"));
      if (!Object.keys(changes).length)
        throw new PluginToolError("Specify at least one permission to change.");
      const chat = await call(ctx, "getChat", {});
      const current = chat.permissions ?? Object.fromEntries(PERMISSION_KEYS.map((key) => [key, key.startsWith("can_send") || key === "can_add_web_page_previews"]));
      const permissions = { ...current, ...changes };
      await call(ctx, "setChatPermissions", { permissions, use_independent_chat_permissions: true });
      return { ok: true, changed: changes };
    }
  });
  const manageInviteLink = defineChannelTool({
    name: "tg_manage_invite_link",
    description: "Manage invite links of the current Telegram chat: create (optional name, expire_date as a Unix timestamp in seconds, member_limit, " + "creates_join_request), revoke an invite_link, or export a new primary link (the old primary link stops working).",
    schema: z.object({
      action: z.enum(["create", "revoke", "export"]),
      name: z.string().trim().max(32).optional().describe("create: link name (0\u201332 characters)"),
      expire_date: z.number().int().positive().optional().describe("create: Unix time (seconds) when the link expires"),
      member_limit: z.number().int().min(1).max(99999).optional().describe("create: how many users may join through the link"),
      creates_join_request: z.boolean().optional().describe("create: joining needs an admin's approval"),
      invite_link: z.string().trim().max(256).optional().describe("revoke: the link to revoke (https://t.me/+\u2026)")
    }),
    anyOf: ["mod"],
    scopes: ["chat", "channel"],
    async execute(args, ctx) {
      switch (args.action) {
        case "create": {
          if (args.creates_join_request && args.member_limit !== undefined)
            throw new PluginToolError("An invite link that requires approval cannot have member_limit.");
          if (args.expire_date !== undefined && args.expire_date * 1000 <= Date.now())
            throw new PluginToolError("expire_date must be a time in the future (Unix seconds).");
          const link = await call(ctx, "createChatInviteLink", {
            ...args.name ? { name: args.name } : {},
            ...args.expire_date !== undefined ? { expire_date: args.expire_date } : {},
            ...args.member_limit !== undefined ? { member_limit: args.member_limit } : {},
            ...args.creates_join_request ? { creates_join_request: true } : {}
          });
          return { ok: true, action: "create", inviteLink: link.invite_link, ...link.expire_date ? { expireDate: link.expire_date } : {} };
        }
        case "revoke": {
          if (!args.invite_link || !/^https:\/\/(?:t|telegram)\.me\/\S+$/.test(args.invite_link)) {
            throw new PluginToolError("revoke requires invite_link (an invite link of the form https://t.me/\u2026).");
          }
          const link = await call(ctx, "revokeChatInviteLink", { invite_link: args.invite_link });
          return { ok: true, action: "revoke", inviteLink: link.invite_link, revoked: link.is_revoked ?? true };
        }
        case "export":
          return { ok: true, action: "export", inviteLink: await call(ctx, "exportChatInviteLink", {}) };
      }
    }
  });
  const manageAdmin = defineChannelTool({
    name: "tg_manage_admin",
    description: "Telegram group administration: set_title gives an administrator the bot promoted a custom title (0\u201316 characters, no emoji; " + "user_id defaults to the author of the replied-to message); get_member_count returns how many members the group has.",
    schema: z.object({
      action: z.enum(["set_title", "get_member_count"]),
      user_id: positiveId.optional().describe("set_title: the administrator's user id"),
      custom_title: z.string().trim().max(16).optional().describe("set_title: the new title; empty removes it")
    }),
    anyOf: ["mod"],
    scopes: ["chat"],
    async execute(args, ctx) {
      if (args.action === "get_member_count")
        return { ok: true, memberCount: await call(ctx, "getChatMemberCount", {}) };
      const target = args.user_id ?? (ctx.turn?.replyToUserId && /^\d{1,20}$/.test(ctx.turn.replyToUserId) ? Number(ctx.turn.replyToUserId) : undefined);
      if (target === undefined)
        throw new PluginToolError("Provide user_id, or reply to that admin's message and ask again.");
      if (args.custom_title === undefined)
        throw new PluginToolError("set_title requires custom_title (an empty string clears the title).");
      await call(ctx, "setChatAdministratorCustomTitle", { user_id: target, custom_title: args.custom_title });
      return { ok: true, action: "set_title", userId: String(target), customTitle: args.custom_title };
    }
  });
  const manageTopic = defineChannelTool({
    name: "tg_manage_topic",
    description: "Manage forum topics of the current Telegram group: create (name, optional icon_color), edit (name and/or icon), close, reopen or delete. " + "topic_id defaults to the topic the request was posted in. delete removes the topic with all its messages.",
    schema: z.object({
      action: z.enum(["create", "edit", "close", "reopen", "delete"]),
      topic_id: positiveId.optional().describe("message_thread_id of the topic (edit/close/reopen/delete)"),
      name: z.string().trim().min(1).max(128).optional().describe("Topic name (create, edit)"),
      icon_color: z.number().int().refine((c) => TOPIC_ICON_COLORS.includes(c), "not an allowed topic colour").optional().describe(`create: icon colour (RGB integer), one of ${TOPIC_ICON_COLORS.join(", ")}`),
      icon_custom_emoji_id: z.string().trim().max(64).optional().describe("Custom emoji id of the topic icon (create, edit; empty removes it on edit)")
    }),
    anyOf: ["mod"],
    scopes: ["chat"],
    async execute(args, ctx) {
      if (args.action === "create") {
        if (!args.name)
          throw new PluginToolError("create requires name.");
        const topic = await call(ctx, "createForumTopic", {
          name: args.name,
          ...args.icon_color !== undefined ? { icon_color: args.icon_color } : {},
          ...args.icon_custom_emoji_id ? { icon_custom_emoji_id: args.icon_custom_emoji_id } : {}
        });
        return { ok: true, action: "create", topicId: String(topic.message_thread_id), name: topic.name };
      }
      const topicId = args.topic_id ?? (ctx.turn?.threadId && /^\d{1,20}$/.test(ctx.turn.threadId) ? Number(ctx.turn.threadId) : undefined);
      if (topicId === undefined)
        throw new PluginToolError(`${args.action} requires topic_id, or run the command inside that topic.`);
      switch (args.action) {
        case "edit":
          if (args.name === undefined && args.icon_custom_emoji_id === undefined)
            throw new PluginToolError("edit requires name or icon_custom_emoji_id.");
          await call(ctx, "editForumTopic", {
            message_thread_id: topicId,
            ...args.name !== undefined ? { name: args.name } : {},
            ...args.icon_custom_emoji_id !== undefined ? { icon_custom_emoji_id: args.icon_custom_emoji_id } : {}
          });
          break;
        case "close":
          await call(ctx, "closeForumTopic", { message_thread_id: topicId });
          break;
        case "reopen":
          await call(ctx, "reopenForumTopic", { message_thread_id: topicId });
          break;
        case "delete":
          await call(ctx, "deleteForumTopic", { message_thread_id: topicId });
          break;
      }
      return { ok: true, action: args.action, topicId: String(topicId) };
    }
  });
  const stickerSets = new Map;
  async function stickerSet(ctx, name) {
    if (ctx.chat.instanceId !== instanceId) {
      throw new PluginToolError("This tool only works in conversations of the Telegram bot it belongs to.");
    }
    const key = name.toLowerCase();
    const known = stickerSets.get(key);
    if (known && Date.now() - known.at < STICKER_SET_TTL_MS)
      return known.set;
    let set;
    try {
      set = await api.call("getStickerSet", { name }, { signal: ctx.signal });
    } catch (err) {
      if (err instanceof TelegramApiError)
        throw new PluginToolError(`Telegram refused getStickerSet: ${err.description}`);
      throw err;
    }
    stickerSets.delete(key);
    stickerSets.set(key, { at: Date.now(), set });
    while (stickerSets.size > STICKER_SET_CACHE)
      stickerSets.delete(stickerSets.keys().next().value);
    return set;
  }
  async function stickerPicture(ctx, fileId, size) {
    if (size !== undefined && size > MAX_STICKER_VIEW_BYTES)
      return;
    try {
      const file = await api.call("getFile", { file_id: fileId }, { signal: ctx.signal, maxRetryAfterSec: 2 });
      if (!file.file_path || (file.file_size ?? 0) > MAX_STICKER_VIEW_BYTES)
        return;
      const res = await api.download(file.file_path, ctx.signal);
      if (!res.ok) {
        await res.body?.cancel().catch(() => {
          return;
        });
        return;
      }
      return await readCapped(res, MAX_STICKER_VIEW_BYTES);
    } catch (err) {
      if (ctx.signal.aborted)
        throw err;
      return;
    }
  }
  const sticker = defineChannelTool({
    name: "tg_sticker",
    description: "Telegram stickers. list: show a sticker set (its numbered stickers with their emoji). view: look at the pictures of a set, " + "a few at a time starting at number (an animated sticker is shown as a still). send: post one sticker of a set to the current chat, " + "chosen by number or by emoji (one of the matching stickers, at random). set is the set's short name or its https://t.me/addstickers/<name> link; " + "a sticker someone sent appears in the conversation as [\u2026 set=<name>]. Remember a set the user likes by saving its name.",
    schema: z.object({
      action: z.enum(["list", "view", "send"]),
      set: z.string().trim().min(1).max(160).describe("Sticker set short name or addstickers link"),
      number: z.number().int().min(1).max(200).optional().describe("send: which sticker of the set, counted from 1 as list shows them. view: the first sticker to look at (default 1)"),
      emoji: z.string().trim().min(1).max(16).optional().describe("send: pick a sticker that stands for this emoji")
    }),
    anyOf: ["chat"],
    scopes: ["chat", "dm"],
    async execute(args, ctx) {
      const set = await stickerSet(ctx, stickerSetName(args.set));
      if (args.action === "list") {
        return {
          ok: true,
          set: set.name,
          title: set.title.slice(0, 64),
          count: set.stickers.length,
          stickers: set.stickers.map((s, i) => `${i + 1} ${s.emoji ?? "?"}`).join(", ")
        };
      }
      if (args.action === "view") {
        const first = args.number ?? 1;
        if (first > set.stickers.length)
          throw new PluginToolError(`Set ${set.name} has ${set.stickers.length} stickers.`);
        if (!ctx.images || ctx.images.remaining < 1) {
          throw new PluginToolError("The pictures cannot be shown here: the model that answers cannot see images, or this turn already carries as many as it may. Use action list for the emoji.");
        }
        const shown = [];
        const skipped = [];
        const tries = ctx.images.remaining + STICKER_VIEW_SPARE_TRIES;
        let next = first;
        for (;next <= set.stickers.length && next - first < tries && ctx.images.remaining > 0; next++) {
          const item = set.stickers[next - 1];
          const still = item.is_animated || item.is_video ? item.thumbnail : { file_id: item.file_id, file_size: item.file_size };
          const bytes = still ? await stickerPicture(ctx, still.file_id, still.file_size) : undefined;
          const image = bytes ? ctx.images.attach(bytes) : false;
          if (image)
            shown.push(`image ${typeof image === "number" ? image : shown.length + 1} = sticker ${next} ${item.emoji ?? "?"}`);
          else
            skipped.push(next);
        }
        return {
          ok: true,
          set: set.name,
          count: set.stickers.length,
          shown: shown.join(", "),
          ...skipped.length ? { notShown: skipped.join(", ") } : {},
          ...next <= set.stickers.length ? { more: `view again with number ${next} for the next ones` } : {}
        };
      }
      let index;
      if (args.number !== undefined) {
        if (args.number > set.stickers.length)
          throw new PluginToolError(`Set ${set.name} has ${set.stickers.length} stickers.`);
        index = args.number - 1;
      } else if (args.emoji) {
        const want = bareEmoji(args.emoji);
        const matches = set.stickers.flatMap((s, i) => s.emoji && bareEmoji(s.emoji) === want ? [i] : []);
        if (!matches.length)
          throw new PluginToolError(`Set ${set.name} has no sticker for ${args.emoji}. Use action list to see what it has.`);
        index = matches[Math.floor(Math.random() * matches.length)];
      } else {
        throw new PluginToolError("send requires number or emoji.");
      }
      const chosen = set.stickers[index];
      return send(ctx, "sendSticker", { sticker: chosen.file_id, ...threadOf(ctx) }, () => ({ set: set.name, number: index + 1, emoji: chosen.emoji ?? null }));
    }
  });
  const sendChecklist = defineChannelTool({
    name: "tg_send_checklist",
    description: "Send a checklist (title plus 1\u201330 tasks) to the current Telegram chat. Telegram only allows this on behalf of a connected " + "business account, so business_connection_id is required.",
    schema: z.object({
      business_connection_id: z.string().trim().min(1).max(128).optional().describe("Telegram Business connection to send through (required)"),
      title: z.string().trim().min(1).max(255).describe("Checklist title (1\u2013255 characters)"),
      tasks: z.array(z.string().trim().min(1).max(100)).min(1).max(30).describe("Task texts (1\u2013100 characters each)"),
      others_can_add_tasks: z.boolean().optional(),
      others_can_mark_tasks_as_done: z.boolean().optional()
    }),
    anyOf: ["chat"],
    scopes: ["chat", "dm"],
    async execute(args, ctx) {
      if (!args.business_connection_id) {
        throw new PluginToolError("Telegram only allows sending a checklist through a connected Business account. Provide business_connection_id.");
      }
      return send(ctx, "sendChecklist", {
        business_connection_id: args.business_connection_id,
        checklist: {
          title: args.title,
          tasks: args.tasks.map((text, i) => ({ id: i + 1, text })),
          ...args.others_can_add_tasks !== undefined ? { others_can_add_tasks: args.others_can_add_tasks } : {},
          ...args.others_can_mark_tasks_as_done !== undefined ? { others_can_mark_tasks_as_done: args.others_can_mark_tasks_as_done } : {}
        }
      }, () => ({ tasks: args.tasks.length }));
    }
  });
  return [
    sendLocation,
    sendDice,
    deleteMessages,
    banSenderChat,
    setChatInfo,
    setChatPermissions,
    manageInviteLink,
    manageAdmin,
    manageTopic,
    sendChecklist,
    sticker
  ];
}

// plugins/channel-telegram/src/index.ts
var PLATFORM = "telegram";
var CHANNEL_VERSION = "2.9.1";
var TELEGRAM_ACTIONS = {
  typing: "typing",
  upload_photo: "upload_photo",
  upload_audio: "upload_voice",
  upload_video: "upload_video",
  record_voice: "record_voice",
  upload_document: "upload_document"
};
var MAX_MESSAGE = 4096;
var MAX_CALLBACK_BYTES = 64;
var MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
var LINKED_LOOKUP_MS = 5000;
var LINKED_RECHECK_MS = 60000;
var MAX_PHOTO_UPLOAD_BYTES = 10 * 1024 * 1024;
var MAX_CAPTION = 1024;
var DRAFT_INTERVAL_MS = 250;
var GROUP_PRIVACY_PROBLEM = {
  code: "group_privacy",
  message: "Group privacy mode is on: in groups the bot only gets messages that mention it, reply to it or are commands, so follow-ups, wake keywords and digests miss the rest. Turn it off in @BotFather (/setprivacy, Disable) and add the bot to its groups again, or make it an admin there."
};
var MAX_AVATAR_BYTES = 5 * 1024 * 1024;
var TelegramConfig = z2.object({
  tokenSecret: z2.string().min(1).max(64).describe("Vault secret (kind telegram_bot_token) that holds the bot token"),
  mode: z2.enum(["polling", "webhook"]).default("polling").describe("polling: getUpdates long polling; webhook: Telegram calls the console URL"),
  publicUrl: z2.string().regex(/^https:\/\/[^\s/?#]+(?::\d+)?(?:\/[^\s?#]*)?$/, "an https:// URL").optional().describe("Public HTTPS origin that reaches the console listener (webhook mode)"),
  webhookSecret: z2.string().min(1).max(64).optional().describe("Vault secret for X-Telegram-Bot-Api-Secret-Token; derived from the bot token when empty"),
  streaming: z2.boolean().default(true).describe("Stream replies with sendMessageDraft where Telegram allows it"),
  draftStopButton: z2.boolean().default(false).describe("Show a stop button under streamed drafts (can_stop); a press stops further previews, the final reply is still sent"),
  draftKeepOnStop: z2.boolean().default(true).describe("Keep the partial draft visible for a moment after the stop button is pressed (keep_on_stop)"),
  unpinChannelPosts: z2.boolean().default(false).describe("Unpin the posts of a linked channel that Telegram pins in its discussion group by itself (the bot needs the right to pin messages there)"),
  dropPendingUpdates: z2.boolean().default(false),
  pollTimeoutSec: z2.number().int().min(1).max(50).default(30)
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
var MAX_COMMANDS = 100;
var COMMAND_RE = /^[a-z0-9_]{1,32}$/;
var MAX_COMMAND_DESCRIPTION = 256;
function telegramCommands(commands) {
  const menu = [];
  const seen = new Set;
  for (const entry of commands) {
    if (menu.length >= MAX_COMMANDS)
      break;
    const name = typeof entry?.name === "string" ? entry.name.trim().replace(/^\//, "") : "";
    let description = typeof entry?.description === "string" ? entry.description.replace(/\s+/g, " ").trim() : "";
    if (!COMMAND_RE.test(name) || seen.has(name) || !description)
      continue;
    if (description.length > MAX_COMMAND_DESCRIPTION) {
      description = description.slice(0, MAX_COMMAND_DESCRIPTION - 1).replace(/[\uD800-\uDBFF]$/, "") + "\u2026";
    }
    seen.add(name);
    menu.push({ command: name, description });
  }
  return menu;
}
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
  const draftUnsupported = new TtlMap(15 * 60000);
  const linkedChats = new TtlMap(10 * 60000, 2000);
  const unpinFailed = new TtlMap(86400000, 2000);
  const stoppedDrafts = new TtlMap(10 * 60000, 2000);
  const lastDraftAt = new Map;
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
    file: (fileId, meta) => attachmentLoader(fileId, meta),
    resolveData: (data) => data.startsWith("x:") ? aliases.get(data) : undefined,
    linkedChat: (chatId) => linkedChats.get(chatId)?.id ?? undefined
  });
  const linkedLookups = new Map;
  function learnLinkedChat(chatId, senderChatId) {
    const key = String(chatId);
    const known = linkedChats.get(key);
    if (known && (known.id === null || known.id === String(senderChatId) || Date.now() - known.at < LINKED_RECHECK_MS))
      return Promise.resolve();
    let pending = linkedLookups.get(key);
    if (!pending) {
      pending = (async () => {
        try {
          const chat = await api.call("getChat", { chat_id: chatId }, { signal: AbortSignal.timeout(LINKED_LOOKUP_MS), maxRetryAfterSec: 0 });
          linkedChats.set(key, { id: chat.linked_chat_id ? String(chat.linked_chat_id) : "", at: Date.now() });
        } catch (err) {
          linkedChats.set(key, { id: null, at: Date.now() }, LINKED_RECHECK_MS);
          ctx.log.debug("telegram getChat for the linked channel failed", { chatId: key, err: errorMessage(err) });
        } finally {
          linkedLookups.delete(key);
        }
      })();
      linkedLookups.set(key, pending);
    }
    return pending;
  }
  async function loadFile(fileId, size, signal) {
    if (size !== undefined && size > MAX_DOWNLOAD_BYTES)
      throw new Error("Telegram bots can only download files up to 20 MB");
    const timeout = AbortSignal.timeout(30000);
    const operationSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const file = await api.call("getFile", { file_id: fileId }, { signal: operationSignal });
    if (!file.file_path)
      throw new Error("Telegram did not return a file path (file larger than 20 MB?)");
    const res = await api.download(file.file_path, operationSignal);
    if (!res.ok)
      throw new Error(`Telegram file download failed (HTTP ${res.status})`);
    return readCapped(res, MAX_DOWNLOAD_BYTES);
  }
  function imageLoader(fileId, mime, size) {
    return { mime, ...size ? { size } : {}, load: (signal) => loadFile(fileId, size, signal) };
  }
  function attachmentLoader(fileId, meta) {
    return { ...meta, load: (signal) => loadFile(fileId, meta.size, signal) };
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
  function deliveryParams(opts) {
    return {
      ...opts.threadId ? { message_thread_id: tgNumber(opts.threadId, "thread id") } : {},
      ...opts.replyTo ? { reply_parameters: { message_id: tgNumber(opts.replyTo, "message id"), allow_sending_without_reply: true } } : {},
      ...opts.silent ? { disable_notification: true } : {},
      ...opts.buttons?.length ? { reply_markup: keyboard(opts.buttons) } : {}
    };
  }
  async function sendInThread(method, build, hasThread) {
    try {
      return await api.call(method, build(true));
    } catch (err) {
      if (hasThread && err instanceof TelegramApiError && err.isThreadNotFound)
        return api.call(method, build(false));
      throw err;
    }
  }
  function validTelegramThumbnail(bytes) {
    if (bytes.byteLength > 200 * 1024 || bytes.length < 4 || bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255)
      return false;
    const sof = new Set([192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207]);
    let offset = 2;
    while (offset < bytes.length) {
      if (bytes[offset++] !== 255)
        return false;
      while (offset < bytes.length && bytes[offset] === 255)
        offset++;
      if (offset >= bytes.length)
        return false;
      const marker = bytes[offset++];
      if (sof.has(marker)) {
        if (offset + 7 > bytes.length)
          return false;
        const length = bytes[offset] << 8 | bytes[offset + 1];
        if (length < 7 || offset + length > bytes.length)
          return false;
        const height = bytes[offset + 3] << 8 | bytes[offset + 4];
        const width = bytes[offset + 5] << 8 | bytes[offset + 6];
        return width > 0 && height > 0 && width <= 320 && height <= 320;
      }
      if (marker === 216 || marker === 217 || marker >= 208 && marker <= 215 || marker === 1)
        continue;
      if (offset + 2 > bytes.length)
        return false;
      const length = bytes[offset] << 8 | bytes[offset + 1];
      if (length < 2 || offset + length > bytes.length)
        return false;
      offset += length;
    }
    return false;
  }
  function mediaForm(chatId, media, kind, opts, withThread) {
    const { field } = MEDIA_METHODS[kind];
    const form = new FormData;
    form.set("chat_id", String(tgChatId(chatId)));
    form.set(field, new Blob([media.bytes], media.mime ? { type: media.mime } : {}), media.filename || field);
    if (kind === "audio") {
      if (media.title)
        form.set("title", media.title);
      if (media.performer)
        form.set("performer", media.performer);
    }
    const { thumbnail } = media;
    if (thumbnail && (kind === "audio" || kind === "video" || kind === "animation" || kind === "document")) {
      if (validTelegramThumbnail(thumbnail))
        form.set("thumbnail", new Blob([thumbnail], { type: "image/jpeg" }), "thumb.jpg");
    }
    const caption = kind === "sticker" ? "" : (media.caption ?? "").slice(0, MAX_CAPTION);
    if (caption) {
      form.set("caption", escapeHtml(caption));
      form.set("parse_mode", "HTML");
    }
    if (media.durationSec !== undefined && (kind === "voice" || kind === "audio" || kind === "video" || kind === "animation")) {
      form.set("duration", String(Math.max(0, Math.round(media.durationSec))));
    }
    if (kind === "video" || kind === "animation") {
      if (media.width)
        form.set("width", String(Math.round(media.width)));
      if (media.height)
        form.set("height", String(Math.round(media.height)));
    }
    for (const [key, value] of Object.entries(deliveryParams(withThread ? opts : { ...opts, threadId: undefined }))) {
      form.set(key, typeof value === "string" ? value : JSON.stringify(value));
    }
    return form;
  }
  function rethrow(err, message) {
    if (err instanceof TelegramApiError && err.isParseError && message.format !== "plain")
      throw new ChannelFormatError(err.description);
    throw err;
  }
  async function handleUpdate(update, signal) {
    if (seenUpdates.has(update.update_id))
      return;
    seenUpdates.set(update.update_id, true);
    try {
      await processUpdate(update, signal);
    } catch (err) {
      seenUpdates.delete(update.update_id);
      throw err;
    }
  }
  async function processUpdate(update, signal) {
    const stopped = update.stopped_message_generation;
    if (stopped) {
      if (stopped.chat && typeof stopped.draft_id === "number") {
        stoppedDrafts.set(`${stopped.chat.id}:${stopped.draft_id}`, true);
        ctx.log.debug("telegram draft stopped by the user", { chatId: String(stopped.chat.id), draftId: stopped.draft_id });
      }
      return;
    }
    const posted = update.message;
    if (config.unpinChannelPosts && posted?.is_automatic_forward) {
      const chatId = String(posted.chat.id);
      try {
        await api.call("unpinChatMessage", { chat_id: posted.chat.id, message_id: posted.message_id });
        unpinFailed.delete(chatId);
      } catch (err) {
        if (!unpinFailed.has(chatId))
          ctx.log.warn("telegram could not unpin a channel post in its discussion group", { chatId, err: err instanceof Error ? err.message : String(err) });
        unpinFailed.set(chatId, true);
      }
    }
    signal?.throwIfAborted();
    const sent = update.message ?? update.edited_message;
    if (sent?.sender_chat && sent.sender_chat.id !== sent.chat.id && sent.chat.type !== "channel" && sent.chat.type !== "private" && !sent.is_automatic_forward) {
      await learnLinkedChat(sent.chat.id, sent.sender_chat.id);
    }
    signal?.throwIfAborted();
    const events = normalizeUpdate(update, normalizeCtx());
    if (update.callback_query && !events.length) {
      await api.call("answerCallbackQuery", { callback_query_id: update.callback_query.id }).catch(() => {
        return;
      });
    }
    for (const event of events) {
      signal?.throwIfAborted();
      await inbound.dispatch(event);
    }
  }
  let connected;
  async function pollLoop(signal) {
    let offset = ctx.storage.get("offset");
    let failures = 0;
    let skippedStatus;
    let rejected;
    while (!signal.aborted) {
      try {
        const updates = await api.call("getUpdates", {
          ...offset !== undefined ? { offset } : {},
          timeout: config.pollTimeoutSec,
          allowed_updates: UPDATE_TYPES
        }, { signal });
        signal.throwIfAborted();
        let next = offset;
        try {
          for (const update of updates) {
            signal.throwIfAborted();
            try {
              await handleUpdate(update, signal);
              if (skippedStatus && connected && !signal.aborted) {
                skippedStatus = undefined;
                ctx.reportStatus(connected);
                failures = 0;
              }
            } catch (err) {
              if (signal.aborted || err instanceof Error && err.name === "AbortError") {
                rejected = undefined;
                throw err;
              }
              if (rejected?.id !== update.update_id)
                rejected = { id: update.update_id, attempts: 0 };
              if (++rejected.attempts < 3)
                throw err;
              ctx.log.error("telegram skipped update after repeated delivery failures", { updateId: update.update_id, err: errorMessage(err) });
              const problem = { code: "update_skipped", message: `Skipped update ${update.update_id} after three delivery failures. Check the channel logs.` };
              skippedStatus = { ...connected, problems: [...me?.can_read_all_group_messages === false ? [GROUP_PRIVACY_PROBLEM] : [], problem] };
              ctx.reportStatus(skippedStatus);
              failures = 0;
            }
            rejected = undefined;
            next = update.update_id + 1;
            if (signal.aborted)
              break;
          }
        } finally {
          if (next !== undefined && next !== offset) {
            ctx.storage.set("offset", next);
            offset = next;
          }
        }
        if (failures > 0 && connected && !signal.aborted)
          ctx.reportStatus(skippedStatus ?? connected);
        failures = 0;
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
  async function sendChatAction(chatId, action, threadId) {
    if (!Object.hasOwn(TELEGRAM_ACTIONS, action))
      return;
    await api.call("sendChatAction", {
      chat_id: tgChatId(chatId),
      action: TELEGRAM_ACTIONS[action],
      ...threadId ? { message_thread_id: Number(threadId) } : {}
    }, { maxRetryAfterSec: 0 }).catch(() => {
      return;
    });
  }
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
        ...deliveryParams(opts)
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
      const build = (field, withThread) => {
        const form = new FormData;
        form.set("chat_id", String(chatId));
        form.set(field, new Blob([file.bytes]), file.name);
        if (caption)
          form.set("caption", caption.slice(0, 1024));
        if (withThread && opts.threadId)
          form.set("message_thread_id", String(tgNumber(opts.threadId, "thread id")));
        if (opts.replyTo)
          form.set("reply_parameters", JSON.stringify({ message_id: tgNumber(opts.replyTo, "message id"), allow_sending_without_reply: true }));
        if (opts.silent)
          form.set("disable_notification", "true");
        return form;
      };
      if (asPhoto) {
        try {
          return String((await sendInThread("sendPhoto", (withThread) => build("photo", withThread), Boolean(opts.threadId))).message_id);
        } catch (err) {
          if (!(err instanceof TelegramApiError && err.code === 400 && /PHOTO_INVALID_DIMENSIONS|IMAGE_PROCESS_FAILED|PHOTO_INVALID|photo (?:size|dimensions|format).*invalid|invalid photo|failed to process (?:the )?image/i.test(err.description)))
            throw err;
          ctx.log.debug("telegram sendPhoto failed, sending as document", { err: errorMessage(err) });
        }
      }
      return String((await sendInThread("sendDocument", (withThread) => build("document", withThread), Boolean(opts.threadId))).message_id);
    },
    async sendMedia(chatId, media, opts = {}) {
      let kind = MEDIA_METHODS[media.kind] ? media.kind : "document";
      if (kind === "photo" && media.bytes.byteLength > MAX_PHOTO_UPLOAD_BYTES)
        kind = "document";
      const upload = (as) => sendInThread(MEDIA_METHODS[as].method, (withThread) => mediaForm(chatId, media, as, opts, withThread), Boolean(opts.threadId));
      try {
        return String((await upload(kind)).message_id);
      } catch (err) {
        if (kind === "document" || !(err instanceof TelegramApiError) || err.code !== 400)
          throw err;
        ctx.log.debug(`telegram ${MEDIA_METHODS[kind].method} failed, sending as document`, { err: errorMessage(err) });
        return String((await upload("document")).message_id);
      }
    },
    async react(chatId, messageId, emoji) {
      const value = emoji?.trim();
      await api.call("setMessageReaction", {
        chat_id: tgChatId(chatId),
        message_id: tgNumber(messageId, "message id"),
        reaction: value ? [{ type: "emoji", emoji: value }] : []
      });
    },
    async sendPoll(chatId, poll, opts = {}) {
      const question = poll.question.trim().slice(0, 300);
      const options = poll.options.map((option) => option.trim().slice(0, 100)).filter(Boolean);
      if (!question)
        throw new Error("a poll needs a question");
      if (options.length < 1 || options.length > 12)
        throw new Error("a Telegram poll has 1\u201312 options");
      const quiz = poll.type === "quiz";
      if (quiz && (poll.correctOptionIndex === undefined || poll.correctOptionIndex < 0 || poll.correctOptionIndex >= options.length)) {
        throw new Error("a quiz needs a correct option within its options");
      }
      const sent = await sendInThread("sendPoll", (withThread) => ({
        chat_id: tgChatId(chatId),
        question,
        options: options.map((option) => ({ text: option })),
        ...poll.isAnonymous !== undefined ? { is_anonymous: poll.isAnonymous } : {},
        ...poll.allowsMultipleAnswers !== undefined ? { allows_multiple_answers: poll.allowsMultipleAnswers } : {},
        type: quiz ? "quiz" : "regular",
        ...quiz ? { correct_option_ids: [poll.correctOptionIndex] } : {},
        ...quiz && poll.explanation ? { explanation: poll.explanation.slice(0, 200) } : {},
        ...poll.openPeriodSec ? { open_period: Math.min(Math.max(Math.round(poll.openPeriodSec), 5), 2628000) } : {},
        ...deliveryParams(withThread ? opts : { ...opts, threadId: undefined })
      }), Boolean(opts.threadId));
      return String(sent.message_id);
    },
    async stopPoll(chatId, messageId) {
      await api.call("stopPoll", { chat_id: tgChatId(chatId), message_id: tgNumber(messageId, "message id") });
    },
    async setCommands(commands) {
      const menu = telegramCommands(commands);
      if (menu.length)
        await api.call("setMyCommands", { commands: menu });
      else
        await api.call("deleteMyCommands", {});
    },
    sendChatAction,
    sendTyping: (chatId, threadId) => sendChatAction(chatId, "typing", threadId),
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
    },
    async banSenderChat(chatId, senderChatId) {
      await api.call("banChatSenderChat", { chat_id: tgChatId(chatId), sender_chat_id: tgNumber(senderChatId, "sender chat id") });
    }
  };
  const adapter = {
    port,
    modPort,
    tools: createTelegramTools(api, ctx.instanceId),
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
          if (draftUnsupported.has(chatId) || !/^\d+$/.test(chatId))
            return false;
          const key = `${chatId}:${draftId}`;
          if (stoppedDrafts.has(key))
            return "stopped";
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
              text: message.text ?? "",
              ...message.text ? parseMode(message) : {},
              ...opts.threadId ? { message_thread_id: Number(opts.threadId) } : {},
              ...config.draftStopButton ? { can_stop: true, ...config.draftKeepOnStop ? { keep_on_stop: true } : {} } : {}
            }, { signal: opts.signal, maxRetryAfterSec: 0 });
            return true;
          } catch (err) {
            if (opts.signal?.aborted)
              throw err;
            if (err instanceof TelegramApiError && err.isGenerationStopped) {
              stoppedDrafts.set(key, true);
              return "stopped";
            }
            if (err instanceof TelegramApiError && err.isParseError && message.format !== "plain") {
              lastDraftAt.delete(key);
              throw new ChannelFormatError(err.description);
            }
            if (err instanceof TelegramApiError && [400, 404].includes(err.code) && /(?:method|drafts?|sendMessageDraft).*(?:unavailable|not (?:available|supported|found)|unsupported|disabled)/i.test(err.description)) {
              draftUnsupported.set(chatId, true);
            }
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
      connected = {
        state: "connected",
        mode: config.mode,
        account: me.username ? `@${me.username}` : String(me.id),
        ...me.can_read_all_group_messages === false ? { problems: [GROUP_PRIVACY_PROBLEM] } : {}
      };
      ctx.reportStatus(connected);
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
      stoppedDrafts.clear();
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
      try {
        await handleUpdate(update);
        return text("ok");
      } catch (err) {
        ctx.log.warn("telegram update failed", { err: errorMessage(err) });
        return text("update failed", 500);
      }
    }
  };
  return adapter;
}
var HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };
function escapeHtml(value) {
  return value.replace(/[&<>]/g, (c) => HTML_ESCAPES[c]);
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
  description: "Telegram Bot API: long polling or webhook, streaming drafts, inline buttons, join verification, moderation, rich media, reactions, polls, forum topics and native tools.",
  capabilities: CAPABILITIES,
  instanceConfigSchema: TelegramConfig,
  createInstance: (ctx) => createTelegramInstance(ctx)
});
var src_default = definePlugin({
  id: "channel-telegram",
  name: "Telegram",
  description: "Connect Telegram bots to tgseek: polling or webhook, streaming drafts, buttons, rich media, reactions, polls, join verification, moderation and Telegram-native tools.",
  names: { "zh-CN": "Telegram \u901A\u9053" },
  descriptions: { "zh-CN": "\u901A\u8FC7\u957F\u8F6E\u8BE2\u6216 Webhook \u63A5\u5165 Telegram \u673A\u5668\u4EBA\uFF0C\u652F\u6301\u79C1\u804A\u6D41\u5F0F\u8349\u7A3F\u3001\u6309\u94AE\u3001\u5A92\u4F53\u3001\u6295\u7968\u3001\u5165\u7FA4\u9A8C\u8BC1\u548C\u7FA4\u7BA1\u7406\u3002" },
  version: CHANNEL_VERSION,
  risk: "elevated",
  category: "channel",
  permissions: {
    channel: [PLATFORM],
    network: ["api.telegram.org"],
    secrets: ["telegram_bot_token", "telegram_webhook_secret"],
    storage: ["plugin"],
    tools: [...TELEGRAM_TOOL_NAMES]
  },
  setup(api) {
    api.channel(telegramDriver);
  }
});
export {
  CAPABILITIES,
  MAX_COMMANDS,
  MAX_MESSAGE,
  PLATFORM,
  TELEGRAM_TOOL_NAMES,
  TelegramConfig,
  createTelegramInstance,
  src_default as default,
  escapeHtml,
  memberOf,
  pickAvatar,
  telegramCommands,
  telegramDriver,
  tgChatId
};
