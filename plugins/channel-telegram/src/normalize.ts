/**
 * Telegram updates → tgseek inbound events. Pure functions: the image and
 * file loaders are injected so tests can run without a network.
 */
import type {
  ChatType,
  InboundAction,
  InboundAttachment,
  InboundAttachmentKind,
  InboundEvent,
  InboundForward,
  InboundImage,
  InboundMemberEvent,
  InboundMessage,
  InboundReaction,
  InboundService,
  InboundReplyTarget,
  InboundSender,
  MessageKind,
  ServiceMessageKind,
} from "@tgseek/sdk";
import { inboundLinks, reactionList } from "../../../lib/common.ts";
import { STICKER_SET_NAME } from "./api.ts";
import type {
  TgCallbackQuery, TgChat, TgChatMember, TgChatMemberUpdated, TgEntity, TgMessage, TgMessageReactionUpdated, TgReactionType, TgUpdate, TgUser,
} from "./api.ts";

export interface NormalizeContext {
  instanceId: string;
  /** The bot's own account (from `getMe`). */
  me: { id: number; username?: string };
  /** Builds a lazy image loader for a `file_id`. */
  image(fileId: string, mime: string, size?: number): InboundImage;
  /** Builds a lazy, memory-only loader for a non-image file. */
  file(fileId: string, meta: AttachmentMeta): InboundAttachment;
  /** Resolves a callback alias (`x:<n>`) back to the original button data. */
  resolveData?(data: string): string | undefined;
  /**
   * The linked channel of a group as `getChat` reported it: its id, `""` for none, undefined when it is not known
   * (the lookup failed). Asked only for a message sent as another chat.
   */
  linkedChat?(chatId: string): string | undefined;
}

/** What a non-image file is, before its loader is attached. */
export interface AttachmentMeta {
  kind: InboundAttachmentKind;
  mime?: string;
  filename?: string;
  size?: number;
  durationSec?: number;
}

export function chatTypeOf(chat: TgChat): ChatType {
  if (chat.type === "private") return "private";
  if (chat.type === "channel") return "channel";
  return "group";
}

export function chatTitle(chat: TgChat): string {
  return chat.title ?? ([chat.first_name, chat.last_name].filter(Boolean).join(" ") || chat.username || String(chat.id));
}

export function userName(user: TgUser): string {
  return [user.first_name, user.last_name].filter(Boolean).join(" ") || user.username || String(user.id);
}

export function senderOf(user: TgUser): InboundSender {
  return { id: String(user.id), name: userName(user), ...(user.username ? { username: user.username } : {}), isBot: user.is_bot, kind: "user" };
}

/**
 * Whether a message sent as another chat comes from the group's own linked channel: an automatic forward always does;
 * otherwise the group's `linked_chat_id` decides. When that is not known, the sender counts as linked, so tgseek's
 * group rules leave the message alone rather than act on a guess.
 */
function fromLinkedChannel(msg: TgMessage, ctx: Pick<NormalizeContext, "linkedChat"> | undefined): boolean {
  if (msg.is_automatic_forward) return true;
  const linked = ctx?.linkedChat?.(String(msg.chat.id));
  return linked === undefined || linked === String(msg.sender_chat?.id);
}

function messageSender(msg: TgMessage, ctx?: Pick<NormalizeContext, "linkedChat">): InboundSender {
  if (msg.sender_chat) {
    const anonymousAdmin = msg.sender_chat.id === msg.chat.id && msg.chat.type !== "channel";
    const linkedChannel = !anonymousAdmin && msg.chat.type !== "channel" && fromLinkedChannel(msg, ctx);
    return {
      id: String(msg.sender_chat.id),
      name: chatTitle(msg.sender_chat),
      ...(msg.sender_chat.username ? { username: msg.sender_chat.username } : {}),
      isBot: false,
      kind: anonymousAdmin ? "anonymous_admin" : "chat",
      ...(linkedChannel ? { linkedChannel: true } : {}),
    };
  }
  if (msg.from) return senderOf(msg.from);
  // A channel post without a signature: the channel itself.
  return { id: String(msg.chat.id), name: chatTitle(msg.chat), isBot: false, kind: "chat" };
}

function forwardOf(msg: TgMessage): InboundForward | undefined {
  const origin = msg.forward_origin;
  if (!origin) return undefined;
  switch (origin.type) {
    case "user":
      return origin.sender_user
        ? { kind: "user", userId: String(origin.sender_user.id), name: userName(origin.sender_user), isBot: origin.sender_user.is_bot }
        : undefined;
    case "hidden_user":
      return { kind: "hidden_user", name: origin.sender_user_name ?? "" };
    case "chat":
      return origin.sender_chat
        ? { kind: "chat", chatId: String(origin.sender_chat.id), title: chatTitle(origin.sender_chat), username: origin.sender_chat.username ?? null }
        : undefined;
    case "channel":
      return origin.chat
        ? { kind: "channel", chatId: String(origin.chat.id), title: chatTitle(origin.chat), username: origin.chat.username ?? null }
        : undefined;
    default:
      return undefined;
  }
}

/** Text placeholder of a non-text message (what history and digests show). */
function placeholderOf(msg: TgMessage): string | null {
  if (msg.photo?.length) return "[图片]";
  // The set's name lets the assistant look the pack up (`tg_sticker`); Telegram only allows letters, digits and `_` in it.
  if (msg.sticker) {
    const set = msg.sticker.set_name && STICKER_SET_NAME.test(msg.sticker.set_name) ? ` set=${msg.sticker.set_name}` : "";
    return `[贴纸${msg.sticker.emoji ? ` ${msg.sticker.emoji}` : ""}${set}]`;
  }
  if (msg.animation) return "[动图]";
  if (msg.video) return "[视频]";
  if (msg.video_note) return "[视频消息]";
  if (msg.voice) return "[语音]";
  if (msg.audio) return `[音频${msg.audio.title ? ` ${msg.audio.title}` : ""}]`;
  if (msg.document) return `[文件${msg.document.file_name ? ` ${msg.document.file_name}` : ""}]`;
  if (msg.poll) return `[投票 ${msg.poll.question}]`;
  if (msg.location || msg.venue) return "[位置]";
  if (msg.contact) return "[联系人]";
  if (msg.dice) return `[骰子 ${msg.dice.emoji} ${msg.dice.value}]`;
  return null;
}

function meta(kind: InboundAttachmentKind, fields: { mime?: string; filename?: string; size?: number; durationSec?: number }): AttachmentMeta {
  return {
    kind,
    ...(fields.mime ? { mime: fields.mime } : {}),
    ...(fields.filename ? { filename: fields.filename } : {}),
    ...(fields.size ? { size: fields.size } : {}),
    ...(fields.durationSec ? { durationSec: fields.durationSec } : {}),
  };
}

/**
 * Non-image files of a message (voice notes, audio, video, animations,
 * documents, stickers) with lazy loaders. Photos travel as `images` only;
 * an image document or a static sticker appears in both lists.
 */
export function attachmentsOf(msg: TgMessage, ctx: Pick<NormalizeContext, "file">): InboundAttachment[] {
  const out: Array<[string, AttachmentMeta]> = [];
  if (msg.voice) out.push([msg.voice.file_id, meta("voice", { mime: msg.voice.mime_type ?? "audio/ogg", size: msg.voice.file_size, durationSec: msg.voice.duration })]);
  if (msg.audio) {
    out.push([msg.audio.file_id, meta("audio", { mime: msg.audio.mime_type, filename: msg.audio.file_name, size: msg.audio.file_size, durationSec: msg.audio.duration })]);
  }
  if (msg.video) {
    out.push([msg.video.file_id, meta("video", { mime: msg.video.mime_type ?? "video/mp4", filename: msg.video.file_name, size: msg.video.file_size, durationSec: msg.video.duration })]);
  }
  if (msg.video_note) out.push([msg.video_note.file_id, meta("video", { mime: "video/mp4", size: msg.video_note.file_size, durationSec: msg.video_note.duration })]);
  if (msg.animation) {
    out.push([msg.animation.file_id, meta("animation", {
      mime: msg.animation.mime_type ?? "video/mp4", filename: msg.animation.file_name, size: msg.animation.file_size, durationSec: msg.animation.duration,
    })]);
  } else if (msg.document) {
    // An animation also carries a `document` copy of itself; report it once.
    out.push([msg.document.file_id, meta("document", { mime: msg.document.mime_type, filename: msg.document.file_name, size: msg.document.file_size })]);
  }
  if (msg.sticker) {
    const mime = msg.sticker.is_animated ? "application/x-tgsticker" : msg.sticker.is_video ? "video/webm" : "image/webp";
    out.push([msg.sticker.file_id, meta("sticker", { mime, size: msg.sticker.file_size })]);
  }
  return out.map(([fileId, m]) => ctx.file(fileId, m));
}

/** Images a model may look at: photos, image documents and static stickers. */
export function imagesOf(msg: TgMessage, ctx: Pick<NormalizeContext, "image">): InboundImage[] {
  if (msg.photo?.length) {
    const largest = msg.photo[msg.photo.length - 1]!;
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

function* textLinks(msg: TgMessage) {
  for (const entities of [msg.entities, msg.caption_entities]) {
    for (const entity of entities ?? []) {
      if (entity.type === "text_link") yield entity.url;
    }
  }
}

/** True when the entities @-mention the bot (by username or as a text mention). */
export function mentionsBot(text: string | undefined, entities: TgEntity[] | undefined, me: NormalizeContext["me"]): boolean {
  if (!text || !entities) return false;
  const handle = me.username ? `@${me.username.toLowerCase()}` : null;
  return entities.some((e) =>
    (e.type === "mention" && handle !== null && text.slice(e.offset, e.offset + e.length).toLowerCase() === handle) ||
    (e.type === "text_mention" && e.user?.id === me.id) ||
    (e.type === "bot_command" && handle !== null && text.slice(e.offset, e.offset + e.length).toLowerCase().endsWith(handle)));
}

/**
 * The text after a mention of the bot that the message begins with (`@bot /stop` gives `/stop`), read from the
 * entity Telegram put at offset 0: a `mention` of the bot's username or a `text_mention` of its account. Undefined
 * for anything else: tgseek reads a slash command from it, and never guesses a mention out of the text.
 */
export function textAfterMention(text: string | undefined, entities: TgEntity[] | undefined, me: NormalizeContext["me"]): string | undefined {
  if (!text || !entities) return undefined;
  const handle = me.username ? `@${me.username.toLowerCase()}` : null;
  const lead = entities.find((e) => e.offset === 0 && (
    (e.type === "mention" && handle !== null && text.slice(0, e.length).toLowerCase() === handle) ||
    (e.type === "text_mention" && e.user?.id === me.id)));
  return lead ? text.slice(lead.length).trimStart() : undefined;
}

function replyTargetOf(msg: TgMessage, ctx: NormalizeContext): InboundReplyTarget | undefined {
  const reply = msg.reply_to_message;
  // Inside a forum topic every message "replies" to the topic's creation service message.
  if (!reply || reply.forum_topic_created) return undefined;
  const images = imagesOf(reply, ctx);
  const attachments = attachmentsOf(reply, ctx);
  const forwardedFrom = forwardOf(reply);
  return {
    messageId: String(reply.message_id),
    sender: messageSender(reply),
    text: reply.text ?? reply.caption ?? placeholderOf(reply) ?? "",
    fromSelf: reply.from?.id === ctx.me.id,
    ...(forwardedFrom ? { forwardedFrom } : {}),
    ...(images.length ? { images } : {}),
    ...(attachments.length ? { attachments } : {}),
  };
}

/** What a service message announces, or null for an ordinary message. */
export function serviceKindOf(msg: TgMessage): ServiceMessageKind | null {
  if (msg.new_chat_members?.length) return "joined";
  if (msg.left_chat_member) return "left";
  if (msg.pinned_message) return "pinned";
  if (msg.new_chat_title !== undefined || msg.new_chat_photo || msg.delete_chat_photo) return "chat_changed";
  if (msg.video_chat_scheduled || msg.video_chat_started || msg.video_chat_ended || msg.video_chat_participants_invited) return "video_chat";
  if (msg.forum_topic_created || msg.forum_topic_edited || msg.forum_topic_closed || msg.forum_topic_reopened
    || msg.general_forum_topic_hidden || msg.general_forum_topic_unhidden) return "topic";
  if (msg.group_chat_created || msg.supergroup_chat_created || msg.migrate_from_chat_id !== undefined || msg.message_auto_delete_timer_changed
    || msg.boost_added || msg.chat_background_set || msg.proximity_alert_triggered || msg.write_access_allowed) return "other";
  return null;
}

/** A service message of a group (tgseek `0.6.9` and later may remove it); null for anything else. */
export function serviceEvent(msg: TgMessage, ctx: NormalizeContext): InboundService | null {
  if (chatTypeOf(msg.chat) !== "group") return null;
  const kind = serviceKindOf(msg);
  if (!kind) return null;
  return {
    instanceId: ctx.instanceId,
    platform: "telegram",
    chatId: String(msg.chat.id),
    chatType: "group",
    chatTitle: chatTitle(msg.chat),
    messageId: String(msg.message_id),
    kind,
    timestampMs: msg.date * 1000,
  };
}

/** A message, edit or channel post; null for service messages (joins, pins, topic changes). */
export function normalizeMessage(msg: TgMessage, ctx: NormalizeContext, opts: { edit: boolean; channelPost: boolean }): InboundMessage | null {
  const placeholder = placeholderOf(msg);
  const body = msg.text ?? msg.caption;
  if (body === undefined && placeholder === null) return null;
  let kind: MessageKind = msg.text !== undefined ? "text" : msg.caption !== undefined ? "caption" : "media";
  if (opts.channelPost) kind = "channel_post";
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
    ...(threadId ? { threadId } : {}),
    messageId: String(msg.message_id),
    sender: messageSender(msg, ctx),
    kind,
    text: body ?? placeholder ?? "",
    ...inboundLinks(textLinks(msg)),
    ...(replyTo ? { replyTo } : {}),
    ...(forwardedFrom ? { forwardedFrom } : {}),
    mentionsSelf: mentionsBot(msg.text ?? msg.caption, msg.entities ?? msg.caption_entities, ctx.me),
    ...(afterMention !== undefined ? { textAfterMention: afterMention } : {}),
    ...(opts.edit ? { isEdit: true } : {}),
    ...(msg.is_automatic_forward ? { automaticForward: true } : {}),
    ...(images.length ? { images } : {}),
    ...(attachments.length ? { attachments } : {}),
    timestampMs: (opts.edit && msg.edit_date ? msg.edit_date : msg.date) * 1000,
    raw: msg,
  };
}

const PRESENT = new Set(["creator", "administrator", "member"]);
const ADMIN = new Set(["creator", "administrator"]);

function isPresent(member: TgChatMember): boolean {
  return PRESENT.has(member.status) || (member.status === "restricted" && member.is_member === true);
}

export function memberEvent(update: TgChatMemberUpdated, ctx: NormalizeContext, self: boolean): InboundMemberEvent {
  const before = isPresent(update.old_chat_member);
  const after = isPresent(update.new_chat_member);
  const user = update.new_chat_member.user;
  let kind: InboundMemberEvent["kind"];
  if (self) kind = !before && after ? "self_added" : before && !after ? "self_removed" : "updated";
  else kind = !before && after ? "joined" : before && !after ? "left" : "updated";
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
    ...(update.from && update.from.id !== user.id ? { actor: senderOf(update.from) } : {}),
    ...(update.via_join_request ? { viaJoinRequest: true } : {}),
    ...(adminChanged ? { adminChanged: true } : {}),
    timestampMs: update.date * 1000,
  };
}

export function actionEvent(query: TgCallbackQuery, ctx: NormalizeContext): InboundAction | null {
  const msg = query.message;
  if (!msg || query.data === undefined) return null;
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
    timestampMs: Date.now(),
  };
}

/** The emoji of plain emoji reactions; custom emoji and paid reactions have none and are left out. */
function reactionEmoji(list: TgReactionType[] | undefined): string[] {
  return reactionList((list ?? []).flatMap((r) => (r.type === "emoji" && typeof r.emoji === "string" ? [r.emoji] : [])));
}

/**
 * A user's reaction change. Null for anonymous administrators (`actor_chat`),
 * updates without a user, the bot's own account, and changes that touch only
 * custom emoji or paid reactions.
 */
export function reactionEvent(update: TgMessageReactionUpdated, ctx: NormalizeContext): InboundReaction | null {
  const user = update.user;
  if (!user || update.actor_chat || user.id === ctx.me.id) return null;
  const before = reactionEmoji(update.old_reaction);
  const current = reactionEmoji(update.new_reaction);
  const added = current.filter((e) => !before.includes(e));
  const removed = before.filter((e) => !current.includes(e));
  if (!added.length && !removed.length) return null;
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
    timestampMs: update.date * 1000,
  };
}

/** Every inbound event one update carries (usually one). */
export function normalizeUpdate(update: TgUpdate, ctx: NormalizeContext): InboundEvent[] {
  // `stopped_message_generation` is handled by the draft streamer; it carries no core event.
  if (update.stopped_message_generation) return [];
  if (update.message) {
    const service = serviceEvent(update.message, ctx);
    if (service) return [{ type: "service", service }];
  }
  const msg = update.message ?? update.edited_message ?? update.channel_post ?? update.edited_channel_post;
  if (msg) {
    const message = normalizeMessage(msg, ctx, {
      edit: Boolean(update.edited_message ?? update.edited_channel_post),
      channelPost: Boolean(update.channel_post ?? update.edited_channel_post),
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
  if (update.chat_member) return [{ type: "member", event: memberEvent(update.chat_member, ctx, false) }];
  if (update.my_chat_member) return [{ type: "member", event: memberEvent(update.my_chat_member, ctx, true) }];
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
        timestampMs: req.date * 1000,
      },
    }];
  }
  return [];
}
