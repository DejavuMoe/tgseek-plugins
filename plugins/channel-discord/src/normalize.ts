/**
 * Discord gateway payloads → tgseek inbound events. Chat ids are channel ids;
 * a thread (or forum post) is a `threadId` inside its parent channel; a DM's
 * chat id is the peer's user id (tgseek's DM rule).
 */
import type {
  ChatType, InboundAction, InboundAttachment, InboundAttachmentKind, InboundImage, InboundMessage, InboundReaction, InboundReplyTarget, InboundSender,
} from "@tgseek/sdk";
import { inboundLinks, reactionList } from "../../../lib/common.ts";
import { isThread, type DAttachment, type DChannel, type DInteraction, type DMessage, type DReactionEvent, type DUser } from "./rest.ts";

export interface DiscordNormalizeContext {
  instanceId: string;
  selfId: string | undefined;
  /** Cached channel (or thread); undefined when unknown. */
  channel(id: string): DChannel | undefined;
  guildName(id: string): string | undefined;
  image(attachment: DAttachment): InboundImage;
  /** A lazy loader for a non-image file (`url` on Discord's CDN). */
  file(url: string, meta: Omit<InboundAttachment, "load">): InboundAttachment;
  resolveData?(data: string): string | undefined;
}

export function displayName(user: DUser, nick?: string | null): string {
  return nick || user.global_name || user.username || user.id;
}

export function senderOf(user: DUser, nick?: string | null, webhook = false): InboundSender {
  return { id: user.id, name: displayName(user, nick), username: user.username, isBot: Boolean(user.bot) || webhook, kind: webhook ? "chat" : "user" };
}

/** Where a channel id lands in tgseek: the conversation and, for threads, the thread. */
export function placeOf(channelId: string, ctx: Pick<DiscordNormalizeContext, "channel" | "guildName">, guildId?: string): {
  chatId: string; threadId?: string; chatType: ChatType; title: string;
} {
  const channel = ctx.channel(channelId);
  const thread = channel && isThread(channel.type) && channel.parent_id ? channel : undefined;
  const chatId = thread ? thread.parent_id! : channelId;
  const parent = thread ? ctx.channel(chatId) : channel;
  const guild = guildId ?? channel?.guild_id;
  const guildName = guild ? ctx.guildName(guild) : undefined;
  const name = parent?.name ? `#${parent.name}` : `#${chatId}`;
  return {
    chatId,
    ...(thread ? { threadId: thread.id } : {}),
    chatType: "group",
    title: guildName ? `${guildName} ${name}` : name,
  };
}

/** Discord's "voice message" attachment flag. */
const IS_VOICE_MESSAGE = 1 << 13;

function kindOf(a: DAttachment, flags = 0): InboundAttachmentKind {
  const type = a.content_type ?? "";
  if (((a.flags ?? 0) & IS_VOICE_MESSAGE) !== 0 || ((flags & IS_VOICE_MESSAGE) !== 0 && type.startsWith("audio/"))) return "voice";
  if (type === "image/gif") return "animation";
  if (type.startsWith("audio/")) return "audio";
  if (type.startsWith("video/")) return "video";
  return "document";
}

/** Sticker formats Discord serves as images: PNG (1), APNG (2) and GIF (4); Lottie (3) is JSON and skipped. */
function stickerUrl(sticker: { id: string; format_type?: number }): string | undefined {
  const format = sticker.format_type ?? 1;
  if (format === 3) return undefined;
  return `https://media.discordapp.net/stickers/${sticker.id}.${format === 4 ? "gif" : "png"}`;
}

/** Non-image attachments and stickers as lazy loaders; images travel as `images`. */
export function attachmentsOf(atts: DAttachment[] | undefined, stickers: DMessage["sticker_items"], ctx: Pick<DiscordNormalizeContext, "file">, flags = 0): InboundAttachment[] {
  const out: InboundAttachment[] = [];
  for (const a of atts ?? []) {
    if (isImage(a) && a.content_type !== "image/gif") continue;
    out.push(ctx.file(a.url, {
      kind: kindOf(a, flags),
      filename: a.filename,
      size: a.size,
      ...(a.content_type ? { mime: a.content_type } : {}),
      ...(a.duration_secs !== undefined ? { durationSec: Math.round(a.duration_secs) } : {}),
    }));
  }
  for (const sticker of stickers ?? []) {
    const url = stickerUrl(sticker);
    if (url) out.push(ctx.file(url, { kind: "sticker", filename: `${sticker.name}.${url.endsWith(".gif") ? "gif" : "png"}`, mime: url.endsWith(".gif") ? "image/gif" : "image/png" }));
  }
  return out;
}

const isImage = (a: DAttachment): boolean => Boolean(a.content_type?.startsWith("image/")) && a.content_type !== "image/svg+xml";

export function imageAttachments(atts: DAttachment[] | undefined): DAttachment[] {
  return (atts ?? []).filter((a) => isImage(a) && a.content_type !== "image/gif");
}

function placeholder(msg: Pick<DMessage, "attachments" | "sticker_items" | "flags">): string {
  const atts = msg.attachments ?? [];
  if (atts.length) {
    if (atts.every((a) => a.content_type?.startsWith("image/"))) return "[图片]";
    if (atts.length === 1 && kindOf(atts[0]!, msg.flags) === "voice") return "[语音]";
    return `[文件 ${atts.map((a) => a.filename).join(", ")}]`;
  }
  if (msg.sticker_items?.length) return `[贴纸 ${msg.sticker_items[0]!.name}]`;
  return "";
}

function replyOf(msg: DMessage, ctx: DiscordNormalizeContext): InboundReplyTarget | undefined {
  const ref = msg.referenced_message;
  if (!ref || (msg.message_reference?.type ?? 0) !== 0) return undefined;
  const images = imageAttachments(ref.attachments).map(ctx.image);
  const attachments = attachmentsOf(ref.attachments, ref.sticker_items, ctx, ref.flags);
  return {
    messageId: ref.id,
    sender: senderOf(ref.author, ref.member?.nick, Boolean(ref.webhook_id)),
    text: ref.content || placeholder(ref),
    fromSelf: ref.author.id === ctx.selfId,
    ...(images.length ? { images } : {}),
    ...(attachments.length ? { attachments } : {}),
  };
}

/**
 * The text after a mention of the bot that the message's own words begin with (`<@id> /stop` gives `/stop`):
 * Discord's mention markup at the very start, naming the bot's account. The caller passes it only for a message
 * whose mention list holds the bot. Undefined for anything else.
 */
export function textAfterMention(content: string | undefined, selfId: string | undefined): string | undefined {
  const lead = selfId && content ? /^<@!?(\d+)>/.exec(content) : null;
  return lead && lead[1] === selfId ? content!.slice(lead[0].length).trimStart() : undefined;
}

function* maskedLinks(content: string) {
  // Skip fenced and inline code. A new opening bracket always starts a fresh label.
  const text = content.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`/g, "\n");
  const link = /\[[^\[\]\r\n]+\]\((?:<(https?:\/\/[^\s<>]+)>|(https?:\/\/(?:[^\s<>()[\]]|\([^()\s<>]*\))+))\)/gi;
  for (const match of text.matchAll(link)) {
    yield match[1] ?? match[2];
  }
}

export function normalizeMessage(msg: DMessage, ctx: DiscordNormalizeContext, edit: boolean): InboundMessage | null {
  if (!msg.author || msg.author.id === ctx.selfId) return null;
  // Only default (0), reply (19) and forwarded messages carry user content.
  if (msg.type !== undefined && msg.type !== 0 && msg.type !== 19) return null;
  const forwarded = msg.message_reference?.type === 1 ? msg.message_snapshots?.[0]?.message : undefined;
  const content = msg.content || forwarded?.content || "";
  const atts = msg.attachments?.length ? msg.attachments : (forwarded?.attachments ?? []);
  const flags = msg.attachments?.length ? msg.flags : forwarded?.flags;
  const text = content || placeholder({ flags, attachments: atts, sticker_items: msg.sticker_items });
  if (!text) return null;
  const dm = !msg.guild_id && ctx.channel(msg.channel_id)?.type !== 3;
  const place = dm
    ? { chatId: msg.author.id, chatType: "private" as const, title: displayName(msg.author) }
    : placeOf(msg.channel_id, ctx, msg.guild_id);
  const images = imageAttachments(atts).map(ctx.image);
  const attachments = attachmentsOf(atts, msg.sticker_items, ctx, flags);
  const replyTo = replyOf(msg, ctx);
  const mentionsSelf = Boolean(ctx.selfId && (msg.mentions ?? []).some((u) => u.id === ctx.selfId));
  const afterMention = mentionsSelf ? textAfterMention(msg.content, ctx.selfId) : undefined;
  return {
    instanceId: ctx.instanceId,
    platform: "discord",
    chatId: place.chatId,
    chatType: place.chatType,
    chatTitle: place.title,
    chatUsername: null,
    ...("threadId" in place && place.threadId ? { threadId: place.threadId } : {}),
    messageId: msg.id,
    sender: senderOf(msg.author, msg.member?.nick, Boolean(msg.webhook_id)),
    kind: content ? "text" : "media",
    text,
    ...inboundLinks(maskedLinks(content)),
    ...(replyTo ? { replyTo } : {}),
    ...(forwarded ? { forwardedFrom: { kind: "chat" as const, ...(msg.message_reference?.channel_id ? { chatId: msg.message_reference.channel_id } : {}) } } : {}),
    mentionsSelf,
    ...(afterMention !== undefined ? { textAfterMention: afterMention } : {}),
    ...(edit ? { isEdit: true } : {}),
    ...(images.length ? { images } : {}),
    ...(attachments.length ? { attachments } : {}),
    timestampMs: Date.parse((edit && msg.edited_timestamp) || msg.timestamp) || Date.now(),
    raw: msg,
  };
}

/**
 * A reaction added or removed: a unicode emoji as its character, a custom one
 * by its name. Null for the bot's own reactions and for custom emoji whose
 * name Discord no longer knows. The place follows `normalizeMessage`.
 */
export function normalizeReaction(event: DReactionEvent, add: boolean, ctx: DiscordNormalizeContext): InboundReaction | null {
  const name = event.emoji?.name;
  if (!event.user_id || !event.channel_id || !event.message_id || event.user_id === ctx.selfId || !name) return null;
  const dm = !event.guild_id && ctx.channel(event.channel_id)?.type !== 3;
  const place = dm ? { chatId: event.user_id, chatType: "private" as const } : placeOf(event.channel_id, ctx, event.guild_id);
  // Only an add inside a server says who the user is; otherwise the id stands in for the name.
  const user = event.member?.user;
  const emoji = reactionList([name]);
  if (!emoji.length) return null;
  return {
    instanceId: ctx.instanceId,
    platform: "discord",
    chatId: place.chatId,
    chatType: place.chatType,
    messageId: event.message_id,
    user: user?.id === event.user_id ? senderOf(user, event.member?.nick) : { id: event.user_id, name: event.user_id, isBot: false, kind: "user" },
    added: add ? emoji : [],
    removed: add ? [] : emoji,
    timestampMs: Date.now(),
  };
}

/** A message-component interaction (button press). */
export function normalizeInteraction(interaction: DInteraction, ctx: DiscordNormalizeContext): InboundAction | null {
  if (interaction.type !== 3 || !interaction.data?.custom_id || !interaction.channel_id) return null;
  const user = interaction.member?.user ?? interaction.user;
  if (!user) return null;
  const dm = !interaction.guild_id;
  const place = dm ? { chatId: user.id, chatType: "private" as const } : placeOf(interaction.channel_id, ctx, interaction.guild_id);
  const custom = interaction.data.custom_id;
  return {
    instanceId: ctx.instanceId,
    platform: "discord",
    chatId: place.chatId,
    chatType: place.chatType,
    actionId: interaction.id,
    data: ctx.resolveData?.(custom) ?? custom,
    ...(interaction.message ? { messageId: interaction.message.id } : {}),
    user: senderOf(user, interaction.member?.nick),
    timestampMs: Date.now(),
  };
}
