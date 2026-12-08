/**
 * Telegram updates → tgseek inbound events. Pure functions: the image loader
 * is injected so tests can run without a network.
 */
import type {
  ChatType,
  InboundAction,
  InboundEvent,
  InboundForward,
  InboundImage,
  InboundMemberEvent,
  InboundMessage,
  InboundReplyTarget,
  InboundSender,
  MessageKind,
  StoredAttachment,
} from "@tgseek/sdk";
import type { TgCallbackQuery, TgChat, TgChatMember, TgChatMemberUpdated, TgEntity, TgMessage, TgUpdate, TgUser } from "./api.ts";

export interface NormalizeContext {
  instanceId: string;
  /** The bot's own account (from `getMe`). */
  me: { id: number; username?: string };
  /** Builds a lazy image loader for a `file_id`. */
  image(fileId: string, mime: string, size?: number): InboundImage;
  /** Resolves a callback alias (`x:<n>`) back to the original button data. */
  resolveData?(data: string): string | undefined;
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

function messageSender(msg: TgMessage): InboundSender {
  if (msg.sender_chat) {
    const anonymousAdmin = msg.sender_chat.id === msg.chat.id && msg.chat.type !== "channel";
    return {
      id: String(msg.sender_chat.id),
      name: chatTitle(msg.sender_chat),
      ...(msg.sender_chat.username ? { username: msg.sender_chat.username } : {}),
      isBot: false,
      kind: anonymousAdmin ? "anonymous_admin" : "chat",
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

/** Text placeholder and attachment metadata of a non-text message. */
function mediaOf(msg: TgMessage): { placeholder: string; attachments: StoredAttachment[] } | null {
  if (msg.photo?.length) {
    const largest = msg.photo[msg.photo.length - 1]!;
    return { placeholder: "[图片]", attachments: [{ kind: "photo", mime: "image/jpeg", ...(largest.file_size ? { size: largest.file_size } : {}) }] };
  }
  if (msg.sticker) return { placeholder: `[贴纸${msg.sticker.emoji ? ` ${msg.sticker.emoji}` : ""}]`, attachments: [{ kind: "sticker" }] };
  if (msg.animation) return { placeholder: "[动图]", attachments: [{ kind: "animation", ...(msg.animation.file_size ? { size: msg.animation.file_size } : {}) }] };
  if (msg.video) return { placeholder: "[视频]", attachments: [{ kind: "video", ...(msg.video.mime_type ? { mime: msg.video.mime_type } : {}) }] };
  if (msg.video_note) return { placeholder: "[视频消息]", attachments: [{ kind: "video_note" }] };
  if (msg.voice) return { placeholder: "[语音]", attachments: [{ kind: "voice", ...(msg.voice.mime_type ? { mime: msg.voice.mime_type } : {}) }] };
  if (msg.audio) return { placeholder: `[音频${msg.audio.title ? ` ${msg.audio.title}` : ""}]`, attachments: [{ kind: "audio" }] };
  if (msg.document) {
    return {
      placeholder: `[文件${msg.document.file_name ? ` ${msg.document.file_name}` : ""}]`,
      attachments: [{
        kind: "document",
        ...(msg.document.file_name ? { name: msg.document.file_name } : {}),
        ...(msg.document.mime_type ? { mime: msg.document.mime_type } : {}),
        ...(msg.document.file_size ? { size: msg.document.file_size } : {}),
      }],
    };
  }
  if (msg.poll) return { placeholder: `[投票 ${msg.poll.question}]`, attachments: [{ kind: "poll" }] };
  if (msg.location || msg.venue) return { placeholder: "[位置]", attachments: [{ kind: "location" }] };
  if (msg.contact) return { placeholder: "[联系人]", attachments: [{ kind: "contact" }] };
  if (msg.dice) return { placeholder: `[骰子 ${msg.dice.emoji} ${msg.dice.value}]`, attachments: [{ kind: "dice" }] };
  return null;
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

/** True when the entities @-mention the bot (by username or as a text mention). */
export function mentionsBot(text: string | undefined, entities: TgEntity[] | undefined, me: NormalizeContext["me"]): boolean {
  if (!text || !entities) return false;
  const handle = me.username ? `@${me.username.toLowerCase()}` : null;
  return entities.some((e) =>
    (e.type === "mention" && handle !== null && text.slice(e.offset, e.offset + e.length).toLowerCase() === handle) ||
    (e.type === "text_mention" && e.user?.id === me.id) ||
    (e.type === "bot_command" && handle !== null && text.slice(e.offset, e.offset + e.length).toLowerCase().endsWith(handle)));
}

function replyTargetOf(msg: TgMessage, ctx: NormalizeContext): InboundReplyTarget | undefined {
  const reply = msg.reply_to_message;
  // Inside a forum topic every message "replies" to the topic's creation service message.
  if (!reply || reply.forum_topic_created) return undefined;
  const media = mediaOf(reply);
  const images = imagesOf(reply, ctx);
  const forwardedFrom = forwardOf(reply);
  return {
    messageId: String(reply.message_id),
    sender: messageSender(reply),
    text: reply.text ?? reply.caption ?? media?.placeholder ?? "",
    fromSelf: reply.from?.id === ctx.me.id,
    ...(forwardedFrom ? { forwardedFrom } : {}),
    ...(images.length ? { images } : {}),
  };
}

/** A message, edit or channel post; null for service messages (joins, pins, topic changes). */
export function normalizeMessage(msg: TgMessage, ctx: NormalizeContext, opts: { edit: boolean; channelPost: boolean }): InboundMessage | null {
  const media = mediaOf(msg);
  const body = msg.text ?? msg.caption;
  if (body === undefined && !media) return null;
  let kind: MessageKind = msg.text !== undefined ? "text" : msg.caption !== undefined ? "caption" : "media";
  if (opts.channelPost) kind = "channel_post";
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
    ...(threadId ? { threadId } : {}),
    messageId: String(msg.message_id),
    sender: messageSender(msg),
    kind,
    text: body ?? media?.placeholder ?? "",
    ...(replyTo ? { replyTo } : {}),
    ...(forwardedFrom ? { forwardedFrom } : {}),
    mentionsSelf: mentionsBot(msg.text ?? msg.caption, msg.entities ?? msg.caption_entities, ctx.me),
    ...(opts.edit ? { isEdit: true } : {}),
    ...(images.length ? { images } : {}),
    ...(media?.attachments.length ? { attachments: media.attachments } : {}),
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

/** Every inbound event one update carries (usually one). */
export function normalizeUpdate(update: TgUpdate, ctx: NormalizeContext): InboundEvent[] {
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
