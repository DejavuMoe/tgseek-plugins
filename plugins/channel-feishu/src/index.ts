/**
 * Feishu / Lark channel for tgseek: the official long-connection WebSocket
 * (endpoint bootstrap + protobuf frames) or the Events webhook (Verification
 * Token, Encrypt Key decryption, `X-Lark-Signature`); CardKit streaming cards
 * with an edit fallback, card buttons, join verification, group moderation,
 * inbound images and files, media uploads, reactions, topic/thread isolation
 * and Feishu-native tools (interactive cards, group info).
 *
 * Feishu has no per-member mute for bots. Honest fallback: a muted member's
 * messages are recalled (when the bot is a group admin) and not passed to
 * tgseek until they are unmuted.
 */
import {
  defineChannelDriver,
  definePlugin,
  z,
  type ButtonRows,
  type ChannelAdapter,
  type ChannelInstanceContext,
  type ChannelMember,
  type ChannelMessagePort,
  type ChannelModeration,
  type ChatType,
  type InboundAttachment,
  type InboundAttachmentKind,
  type InboundImage,
  type InboundMessage,
  type OutboundMedia,
  type OutboundMessage,
  type OutboundOptions,
} from "@tgseek/sdk";
import {
  abortable, ReconnectBackoff, waitReady, errorMessage, Inbound, inboundLinks, adoptsPreview, json, mediaCaption, openSocket, reactionList, readCapped, safeEqual, sleep, socketClosed, socketOpened, text, toBase64, TtlMap, uploadFilename, utf8,
  type ChannelWebSocketLike,
} from "../../../lib/common.ts";
import { toFeishuMarkdown } from "../../../lib/markdown.ts";
import {
  decryptEvent, DOMAINS, FeishuApi, FeishuApiError, verifyLarkSignature,
  type FeishuCardAction, type FeishuEventEnvelope, type FeishuMembersEvent, type FeishuMention, type FeishuReactionEvent, type FeishuReceiveEvent,
} from "./api.ts";
import { decodeFrame, encodeFrame, FRAME_CONTROL, FRAME_DATA, headerOf, type Frame } from "./frame.ts";
import { createFeishuTools, FEISHU_TOOL_NAMES } from "./tools.ts";

export { FEISHU_TOOL_NAMES } from "./tools.ts";

export const PLATFORM = "feishu";
export const MAX_MESSAGE = 6000;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** Cap of one inbound file download (Feishu allows uploads up to 30 MB; tgseek reads at most 20 MiB). */
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
/** Sent messages whose chat a reaction event can be traced back to (reaction events name no chat). */
const MAX_SENT_CHATS = 5000;
/** Feishu refuses file uploads over 30 MB. */
const MAX_UPLOAD_BYTES = 30 * 1024 * 1024;
const DRAFT_INTERVAL_MS = 300;
const EDIT_DRAFT_INTERVAL_MS = 1000;
const ANSWER_WAIT_MS = 2500;

export const FeishuConfig = z.object({
  domain: z.enum(["feishu", "lark"]).default("feishu").describe("feishu: open.feishu.cn; lark: open.larksuite.com"),
  appId: z.string().regex(/^cli_[A-Za-z0-9]+$/, "a cli_… App ID"),
  appSecretSecret: z.string().min(1).max(64).describe("Vault secret (kind feishu_app_secret) with the App Secret"),
  mode: z.enum(["websocket", "webhook"]).default("websocket").describe("websocket: long connection; webhook: Events request URL"),
  verificationTokenSecret: z.string().min(1).max(64).optional().describe("Vault secret (kind feishu_verification_token), webhook mode"),
  encryptKeySecret: z.string().min(1).max(64).optional().describe("Vault secret (kind feishu_encrypt_key), webhook mode"),
  streaming: z.boolean().default(true).describe("Stream replies with CardKit streaming cards"),
});
export type FeishuConfig = z.output<typeof FeishuConfig>;

export const CAPABILITIES = {
  richFormat: "markdown",
  maxMessageLength: MAX_MESSAGE,
  supportsThreads: true,
  supportsEdit: true,
  supportsDelete: true,
  supportsFiles: true,
  supportsTyping: false,
  supportsButtons: true,
  supportsModeration: true,
} as const;

export interface FeishuModeration extends ChannelModeration {
  pin(chatId: string, messageId: string): Promise<void>;
  unpin(chatId: string, messageId: string): Promise<void>;
}

type SentKind = { kind: "card" } | { kind: "post" } | { kind: "text" } | { kind: "cardkit"; cardId: string; sequence: number };

/** A Card JSON 2.0 body: one Markdown element plus button rows. */
export function buildCard(markdown: string, buttons?: ButtonRows, streaming = false): Record<string, unknown> {
  const elements: unknown[] = [{ tag: "markdown", element_id: "md", content: markdown || " " }];
  for (const row of buttons ?? []) {
    const columns = row.flatMap((b): unknown[] => {
      const label = { tag: "plain_text", content: b.text.slice(0, 60) || "·" };
      if (b.url) return [{ tag: "column", width: "auto", elements: [{ tag: "button", text: label, type: "default", behaviors: [{ type: "open_url", default_url: b.url }] }] }];
      if (b.data !== undefined) return [{ tag: "column", width: "auto", elements: [{ tag: "button", text: label, type: "default", behaviors: [{ type: "callback", value: { tgseek: b.data } }] }] }];
      return [];
    });
    if (columns.length) elements.push({ tag: "column_set", flex_mode: "flow", horizontal_spacing: "8px", columns });
  }
  return {
    schema: "2.0",
    config: {
      update_multi: true,
      ...(streaming ? { streaming_mode: true, streaming_config: { print_frequency_ms: { default: 40 }, print_step: { default: 2 }, print_strategy: "fast" } } : {}),
    },
    body: { elements },
  };
}

/** A downloadable file of a received message (`/messages/{id}/resources/{key}?type=file`). */
export interface FeishuFile {
  key: string;
  kind: InboundAttachmentKind;
  filename?: string;
  durationSec?: number;
}

/** How long a streamed preview may go without an edit before it is taken for abandoned. */
const DRAFT_ORPHAN_MS = 120_000;

/**
 * The text after a mention of the bot that a text message begins with (`@Bot /stop` gives `/stop`), read from
 * Feishu's own mention record: the placeholder key at the start of the raw text and the account it stands for.
 * Undefined for anything else (another account's mention first, a rich post, no mention at the start).
 */
export function textAfterMention(type: string, content: string, mentions: FeishuMention[] = [], selfOpenId: string | undefined): string | undefined {
  if (type !== "text" || !selfOpenId) return undefined;
  let raw = "";
  try { raw = String((JSON.parse(content) as Record<string, unknown>).text ?? ""); } catch { return undefined; }
  // Longest key first: "@_user_1" is the beginning of "@_user_10".
  const lead = [...mentions].sort((a, b) => b.key.length - a.key.length).find((m) => m.key && raw.startsWith(m.key));
  if (!lead || lead.id.open_id !== selfOpenId) return undefined;
  return parseContent(type, JSON.stringify({ text: raw.slice(lead.key.length) }), mentions).text.trimStart();
}

/** Text of a received message: mentions resolved, rich posts flattened; image and file keys collected. */
export function parseContent(type: string, content: string, mentions: FeishuMention[] = []): { text: string; links?: string[]; imageKeys: string[]; files: FeishuFile[] } {
  let data: Record<string, unknown> = {};
  try { data = JSON.parse(content) as Record<string, unknown>; } catch { /* keep empty */ }
  // Longest key first: "@_user_1" is the beginning of "@_user_10".
  const ordered = [...mentions].sort((a, b) => b.key.length - a.key.length);
  const withMentions = (value: string) => ordered.reduce((acc, m) => acc.split(m.key).join(`@${m.name}`), value);
  switch (type) {
    case "text":
      return { text: withMentions(String(data.text ?? "")), imageKeys: [], files: [] };
    case "post": {
      const post = (data.content ? data : Object.values(data).find((v) => v && typeof v === "object" && "content" in (v as object))) as { title?: string; content?: Array<Array<Record<string, string>>> } | undefined;
      const imageKeys: string[] = [];
      const links: string[] = [];
      const lines = (post?.content ?? []).map((line) => line.map((node) => {
        switch (node.tag) {
          case "text": return node.text ?? "";
          case "a":
            if (node.href) links.push(node.href);
            return node.href ? `${node.text ?? node.href} (${node.href})` : node.text ?? "";
          case "at": return `@${node.user_name ?? node.user_id ?? ""}`;
          case "img": if (node.image_key) imageKeys.push(node.image_key); return "[图片]";
          case "code_block": return node.text ?? "";
          case "emotion": return node.emoji_type ? `:${node.emoji_type}:` : "";
          default: return node.text ?? "";
        }
      }).join(""));
      const body = [post?.title, ...lines].filter(Boolean).join("\n");
      return { ...inboundLinks(links), text: withMentions(body), imageKeys, files: [] };
    }
    case "image":
      return { text: "[图片]", imageKeys: typeof data.image_key === "string" ? [data.image_key] : [], files: [] };
    case "file":
      return { text: `[文件 ${String(data.file_name ?? "")}]`.replace(" ]", "]"), imageKeys: [], files: fileOf(data, "document") };
    case "audio": return { text: "[语音]", imageKeys: [], files: fileOf(data, "voice") };
    case "media": return { text: "[视频]", imageKeys: [], files: fileOf(data, "video") };
    case "sticker": return { text: "[表情]", imageKeys: [], files: [] };
    case "interactive": return { text: "[卡片]", imageKeys: [], files: [] };
    case "share_chat": return { text: "[群名片]", imageKeys: [], files: [] };
    case "share_user": return { text: "[个人名片]", imageKeys: [], files: [] };
    case "location": return { text: "[位置]", imageKeys: [], files: [] };
    default: return { text: `[${type}]`, imageKeys: [], files: [] };
  }
}

function fileOf(data: Record<string, unknown>, kind: InboundAttachmentKind): FeishuFile[] {
  if (typeof data.file_key !== "string" || !data.file_key) return [];
  const duration = typeof data.duration === "number" && data.duration > 0 ? Math.round(data.duration / 1000) : undefined;
  return [{
    key: data.file_key,
    kind,
    ...(typeof data.file_name === "string" && data.file_name ? { filename: data.file_name } : {}),
    ...(duration !== undefined ? { durationSec: duration } : {}),
  }];
}

/** Unicode emoji → Feishu `emoji_type`; an `emoji_type` name itself passes through. */
export const FEISHU_EMOJI: Record<string, string> = {
  "👍": "THUMBSUP", "👎": "ThumbsDown", "❤️": "HEART", "❤": "HEART", "🔥": "Fire", "👏": "APPLAUSE", "😂": "LAUGH", "🤣": "LOL",
  "😄": "SMILE", "😊": "BLUSH", "🎉": "PARTY", "👌": "OK", "🙏": "THANKS", "💪": "MUSCLE", "✅": "DONE", "✔️": "CheckMark",
  "❌": "CrossMark", "🤔": "THINKING", "😭": "SOB", "😢": "CRY", "😮": "WOW", "😱": "TERROR", "💯": "Hundred", "🌹": "ROSE",
  "🍺": "BEER", "🎂": "CAKE", "🎁": "GIFT", "💔": "HEARTBROKEN", "💩": "POOP", "👋": "WAVE", "🤝": "SHAKE", "😡": "ANGRY",
  "😘": "KISS", "😉": "WINK", "☕": "Coffee", "🏆": "Trophy", "💣": "BOMB", "🎵": "Music", "👀": "GLANCE", "🫡": "SALUTE",
  "➕": "JIAYI", "😅": "SWEAT", "🙌": "PRAISE", "🤗": "HUG", "😴": "SLEEP", "🤮": "PUKE", "💀": "SKULL", "😎": "SMUG",
};

export function feishuEmojiType(emoji: string): string {
  const mapped = FEISHU_EMOJI[emoji] ?? FEISHU_EMOJI[emoji.replace(/\uFE0F/g, "")];
  if (mapped) return mapped;
  if (/^[A-Za-z][A-Za-z0-9_]{1,63}$/.test(emoji)) return emoji;
  throw new Error(`Feishu has no reaction for ${emoji}; use one of ${Object.keys(FEISHU_EMOJI).slice(0, 12).join(" ")} or a Feishu emoji_type such as THUMBSUP`);
}

/** Inbound `emoji_type`s whose meaning matters (approval or refusal), by lowercase name. */
const REACTION_EMOJI: Record<string, string> = {
  thumbsup: "👍", thumbsdown: "👎", ok: "👌", done: "✅", heart: "❤️", applause: "👏", muscle: "💪",
  jiayi: "👍", lgtm: "👍", checkmark: "✅", crossmark: "❌", yes: "✅", no: "❌", minusone: "👎",
};
/** The rest of the outbound table read backwards, so the bot's own vocabulary round-trips. */
const FROM_FEISHU = new Map<string, string>();
for (const [emoji, type] of Object.entries(FEISHU_EMOJI)) if (!FROM_FEISHU.has(type.toLowerCase())) FROM_FEISHU.set(type.toLowerCase(), emoji);

/** A Feishu `emoji_type` as an inbound reaction (case-insensitive): Unicode where known, else the name in lowercase. */
export function feishuReactionEmoji(emojiType: string): string {
  const key = emojiType.toLowerCase();
  return REACTION_EMOJI[key] ?? FROM_FEISHU.get(key) ?? key;
}

/** Upload `file_type` of a document by its extension. */
function fileType(filename: string): string {
  const ext = /\.([A-Za-z0-9]+)$/.exec(filename)?.[1]?.toLowerCase() ?? "";
  if (ext === "pdf") return "pdf";
  if (ext === "doc" || ext === "docx") return "doc";
  if (ext === "xls" || ext === "xlsx" || ext === "csv") return "xls";
  if (ext === "ppt" || ext === "pptx") return "ppt";
  return "stream";
}

export function createFeishuInstance(ctx: ChannelInstanceContext<FeishuConfig>, deps: { connect?: (url: string) => WebSocket } = {}): ChannelAdapter {
  const config = ctx.config;
  const base = DOMAINS[config.domain];
  const appSecret = ctx.secrets.resolve(config.appSecretSecret);
  const verificationToken = config.verificationTokenSecret ? ctx.secrets.resolve(config.verificationTokenSecret) : undefined;
  const encryptKey = config.encryptKeySecret ? ctx.secrets.resolve(config.encryptKeySecret) : undefined;
  if (config.mode === "webhook" && !verificationToken && !encryptKey) throw new Error("webhook mode needs verificationTokenSecret or encryptKeySecret to authenticate Feishu requests");
  const api = new FeishuApi(ctx.http, base, config.appId, appSecret, ctx.signal);
  const inbound = new Inbound(ctx);
  const names = new TtlMap<string, string>(3_600_000, 5000);
  const chats = new TtlMap<string, { name: string; ownerId?: string }>(3_600_000, 2000);
  const sent = new TtlMap<string, SentKind>(7 * 86_400_000, 20_000);
  /** Message id → tgseek chat of every message this instance sent (oldest dropped first; memory only). */
  const sentChats = new TtlMap<string, { chatId: string; chatType: ChatType }>(7 * 86_400_000, MAX_SENT_CHATS);
  const seen = new TtlMap<string, true>(30 * 60_000, 20_000);
  const softMuted = new TtlMap<string, number>(24 * 60 * 60_000, 20_000);
  const webhookReplay = new TtlMap<string, true>(5 * 60_000, 20_000);
  const answers = new Map<string, (text: string | undefined) => void>();
  const drafts = new Map<string, { messageId: string; draftId: number; lastAt: number; lastText: string; cardKit: boolean }>();
  const parts = new TtlMap<string, Uint8Array[]>(60_000);
  let me: { openId: string; name: string } | undefined;
  let running = false;
  let stopper: AbortController | undefined;
  let loop: Promise<void> | undefined;
  let socket: WebSocket | undefined;
  let cardKitAvailable = config.streaming;

  async function userName(openId: string): Promise<string> {
    const cached = names.get(openId);
    if (cached) return cached;
    try {
      const data = await api.request<{ user?: { name?: string } }>("GET", `/open-apis/contact/v3/users/${openId}`, { query: { user_id_type: "open_id" } });
      const name = data.user?.name || openId;
      names.set(openId, name);
      return name;
    } catch {
      names.set(openId, openId, 600_000);
      return openId;
    }
  }

  async function chatInfo(chatId: string): Promise<{ name: string; ownerId?: string }> {
    const cached = chats.get(chatId);
    if (cached) return cached;
    try {
      const data = await api.request<{ name?: string; owner_id?: string }>("GET", `/open-apis/im/v1/chats/${chatId}`, { query: { user_id_type: "open_id" } });
      const info = { name: data.name || chatId, ...(data.owner_id ? { ownerId: data.owner_id } : {}) };
      chats.set(chatId, info);
      return info;
    } catch {
      return { name: chatId };
    }
  }

  function resourceFile(messageId: string, file: FeishuFile): InboundAttachment {
    return {
      kind: file.kind,
      ...(file.filename ? { filename: file.filename } : {}),
      ...(file.kind === "voice" ? { mime: "audio/opus" } : file.kind === "video" ? { mime: "video/mp4" } : {}),
      ...(file.durationSec !== undefined ? { durationSec: file.durationSec } : {}),
      async load(signal) {
        const res = await api.raw("GET", `/open-apis/im/v1/messages/${messageId}/resources/${file.key}`, { query: { type: "file" }, signal });
        if (!res.ok) throw new Error(`Feishu file download failed (HTTP ${res.status})`);
        return readCapped(res, MAX_FILE_BYTES);
      },
    };
  }

  function resourceImage(messageId: string, key: string): InboundImage {
    return {
      mime: "image/png",
      async load(signal) {
        const res = await api.raw("GET", `/open-apis/im/v1/messages/${messageId}/resources/${key}`, { query: { type: "image" }, signal });
        if (!res.ok) throw new Error(`Feishu image download failed (HTTP ${res.status})`);
        return readCapped(res, MAX_IMAGE_BYTES);
      },
    };
  }

  // ------------------------------------------------------------ inbound

  async function onMessage(event: FeishuReceiveEvent): Promise<void> {
    const msg = event.message;
    const senderId = event.sender.sender_id.open_id;
    if (!senderId || event.sender.sender_type !== "user") return;
    const p2p = msg.chat_type === "p2p";
    p2pChats.set(msg.chat_id, p2p);
    if (p2p) peers.set(msg.chat_id, senderId);
    const mutedUntil = p2p ? undefined : softMuted.get(`${msg.chat_id}:${senderId}`);
    if (mutedUntil !== undefined) {
      if (mutedUntil > Date.now()) {
        await api.request("DELETE", `/open-apis/im/v1/messages/${msg.message_id}`).catch(() => undefined);
        return;
      }
      softMuted.delete(`${msg.chat_id}:${senderId}`);
    }
    const parsed = parseContent(msg.message_type, msg.content, msg.mentions);
    const afterMention = textAfterMention(msg.message_type, msg.content, msg.mentions, me?.openId);
    const chatId = p2p ? senderId : msg.chat_id;
    const message: InboundMessage = {
      instanceId: ctx.instanceId,
      platform: PLATFORM,
      chatId,
      chatType: p2p ? "private" : "group",
      chatTitle: p2p ? await userName(senderId) : (await chatInfo(msg.chat_id)).name,
      chatUsername: null,
      // Topic messages share a root: reply to it with `reply_in_thread` to stay in the topic.
      ...(msg.thread_id && msg.root_id ? { threadId: msg.root_id } : {}),
      messageId: msg.message_id,
      sender: { id: senderId, name: await userName(senderId), isBot: false, kind: "user" },
      kind: msg.message_type === "text" || msg.message_type === "post" ? "text" : "media",
      text: parsed.text,
      ...(parsed.links ? { links: parsed.links } : {}),
      ...(msg.parent_id ? { replyTo: {
        messageId: msg.parent_id,
        ...(sentChats.get(msg.parent_id)?.chatId === chatId ? { fromSelf: true } : {}),
      } } : {}),
      mentionsSelf: Boolean(me && msg.mentions?.some((m) => m.id.open_id === me!.openId)),
      ...(afterMention !== undefined ? { textAfterMention: afterMention } : {}),
      ...(parsed.imageKeys.length ? { images: parsed.imageKeys.map((key) => resourceImage(msg.message_id, key)) } : {}),
      ...(parsed.files.length ? { attachments: parsed.files.map((file) => resourceFile(msg.message_id, file)) } : {}),
      timestampMs: Number(msg.create_time) || Date.now(),
      raw: event,
    };
    await inbound.dispatch({ type: "message", message });
  }

  async function onMembers(kind: "joined" | "left", event: FeishuMembersEvent): Promise<void> {
    const chat = await chatInfo(event.chat_id);
    const operator = event.operator_id?.open_id;
    for (const member of event.users ?? []) {
      const userId = member.user_id.open_id;
      if (!userId) continue;
      if (kind === "joined" && isBanned(event.chat_id, userId)) {
        await removeMember(event.chat_id, userId).catch((err) => ctx.log.warn("feishu: banned member could not be removed", { err: errorMessage(err) }));
        continue;
      }
      await inbound.dispatch({ type: "member", event: {
        instanceId: ctx.instanceId,
        platform: PLATFORM,
        chatId: event.chat_id,
        chatType: "group",
        chatTitle: event.name ?? chat.name,
        chatUsername: null,
        kind,
        user: { id: userId, name: member.name ?? (await userName(userId)), isBot: false },
        ...(operator && operator !== userId ? { actor: { id: operator, name: await userName(operator), isBot: false } } : {}),
        timestampMs: Date.now(),
      } });
    }
  }

  async function onBotMembership(kind: "self_added" | "self_removed", event: FeishuMembersEvent): Promise<void> {
    if (kind === "self_removed") chats.delete(event.chat_id);
    await inbound.dispatch({ type: "member", event: {
      instanceId: ctx.instanceId, platform: PLATFORM, chatId: event.chat_id, chatType: "group",
      chatTitle: event.name ?? event.chat_id, chatUsername: null, kind,
      user: { id: me?.openId ?? ctx.instanceId, name: me?.name ?? ctx.name, isBot: true },
      ...(event.operator_id?.open_id ? { actor: { id: event.operator_id.open_id, name: await userName(event.operator_id.open_id), isBot: false } } : {}),
      timestampMs: Date.now(),
    } });
  }

  /** A card button press: waits briefly for the core's answer so it can be shown as a toast. */
  async function onCardAction(action: FeishuCardAction, eventId: string): Promise<Record<string, unknown>> {
    const value = action.action?.value;
    const data = typeof value === "object" && value !== null ? (value as Record<string, unknown>).tgseek : undefined;
    const chatId = action.context?.open_chat_id;
    const userId = action.operator?.open_id;
    if (typeof data !== "string" || !chatId || !userId) return {};
    const messageId = action.context?.open_message_id;
    // Buttons in a direct chat arrive with the p2p chat id; tgseek addresses DMs by the user's id.
    const target = messageId ? sentChats.get(messageId) : undefined;
    const p2p = target ? target.chatType === "private" : await isP2p(chatId);
    if (p2p === undefined || (target && target.chatId !== (p2p ? userId : chatId))) return {};
    if (p2p) peers.set(chatId, userId);
    const answered = new Promise<string | undefined>((resolve) => {
      answers.set(eventId, resolve);
      setTimeout(() => resolve(undefined), ANSWER_WAIT_MS);
    });
    await inbound.dispatch({ type: "action", action: {
      instanceId: ctx.instanceId,
      platform: PLATFORM,
      chatId: p2p ? userId : chatId,
      chatType: p2p ? "private" : "group",
      actionId: eventId,
      data,
      ...(messageId ? { messageId } : {}),
      user: { id: userId, name: await userName(userId), isBot: false },
      timestampMs: Date.now(),
    } });
    const toast = await answered;
    answers.delete(eventId);
    return toast ? { toast: { type: "info", content: toast.slice(0, 100) } } : {};
  }

  /**
   * A reaction on a message this instance sent. The event names no chat, so
   * the chat comes from `sentChats`; reactions on other messages (or on replies
   * sent before the instance started) are dropped, as are those of apps.
   */
  async function onReaction(event: FeishuReactionEvent, added: boolean): Promise<void> {
    const userId = event.user_id?.open_id;
    if (event.operator_type !== "user" || !userId || userId === me?.openId || !event.message_id) return;
    const target = sentChats.get(event.message_id);
    const type = event.reaction_type?.emoji_type;
    if (!target || !type) return;
    const emoji = reactionList([feishuReactionEmoji(type)]);
    if (!emoji.length) return;
    await inbound.dispatch({ type: "reaction", reaction: {
      instanceId: ctx.instanceId,
      platform: PLATFORM,
      chatId: target.chatId,
      chatType: target.chatType,
      messageId: event.message_id,
      user: { id: userId, name: await userName(userId), isBot: false, kind: "user" },
      added: added ? emoji : [],
      removed: added ? [] : emoji,
      timestampMs: Number(event.action_time) || Date.now(),
    } });
  }

  const peers = new TtlMap<string, string>(86_400_000);
  const p2pChats = new TtlMap<string, boolean>(86_400_000);
  async function isP2p(chatId: string): Promise<boolean | undefined> {
    const cached = p2pChats.get(chatId);
    if (cached !== undefined) return cached;
    try {
      const data = await api.request<{ chat_mode?: string }>("GET", `/open-apis/im/v1/chats/${chatId}`);
      const p2p = data.chat_mode === "p2p";
      p2pChats.set(chatId, p2p);
      return p2p;
    } catch {
      return undefined;
    }
  }

  /** Routes one v2 event; returns the callback response body (card actions only). */
  async function onEnvelope(envelope: FeishuEventEnvelope): Promise<Record<string, unknown>> {
    const header = envelope.header;
    if (!header) return {};
    const eventId = header.event_id;
    if (header.event_id) {
      if (seen.has(header.event_id)) return {};
      seen.set(header.event_id, true);
    }
    try {
      const event = envelope.event;
      switch (header.event_type) {
      case "im.message.receive_v1":
        await onMessage(event as FeishuReceiveEvent);
        return {};
      case "im.chat.member.user.added_v1":
        await onMembers("joined", event as FeishuMembersEvent);
        return {};
      case "im.chat.member.user.deleted_v1":
      case "im.chat.member.user.withdrawn_v1":
        await onMembers("left", event as FeishuMembersEvent);
        return {};
      case "im.chat.member.bot.added_v1":
        await onBotMembership("self_added", event as FeishuMembersEvent);
        return {};
      case "im.chat.member.bot.deleted_v1":
        await onBotMembership("self_removed", event as FeishuMembersEvent);
        return {};
      case "im.message.reaction.created_v1":
        await onReaction(event as FeishuReactionEvent, true);
        return {};
      case "im.message.reaction.deleted_v1":
        await onReaction(event as FeishuReactionEvent, false);
        return {};
      case "card.action.trigger":
        return onCardAction(event as FeishuCardAction, header.event_id);
      default:
        return {};
      }
    } catch (err) {
      if (eventId) seen.delete(eventId);
      throw err;
    }
    return {};
  }

  // ------------------------------------------------------------ outbound

  /** Sends one message (or reply), remembers its chat for reaction events and returns its id. */
  async function deliver(chatId: string, msgType: string, content: unknown, opts: OutboundOptions = {}): Promise<string> {
    const id = await postMessage(chatId, msgType, content, opts);
    if (typeof id !== "string" || !id.trim()) throw new Error("missing Feishu message receipt");
    // tgseek addresses a group by its `oc_` chat id and a direct chat by the user's id.
    sentChats.set(id, { chatId, chatType: chatId.startsWith("oc_") ? "group" : "private" });
    return id;
  }

  async function postMessage(chatId: string, msgType: string, content: unknown, opts: OutboundOptions): Promise<string> {
    const payload = { msg_type: msgType, content: JSON.stringify(content) };
    const replyTarget = opts.replyTo ?? opts.threadId;
    if (replyTarget) {
      try {
        const data = await api.request<{ message_id: string }>("POST", `/open-apis/im/v1/messages/${replyTarget}/reply`, {
          body: { ...payload, ...(opts.threadId ? { reply_in_thread: true } : {}) },
        });
        return data.message_id;
      } catch (err) {
        if (!(err instanceof FeishuApiError && err.code > 0 && (err.code === 230011 || /(?:message|reply target).*(?:deleted|recalled|not found|does not exist)/i.test(err.msg)))) throw err;
        ctx.log.debug("feishu reply failed, sending normally", { err: errorMessage(err) });
      }
    }
    const idType = chatId.startsWith("oc_") ? "chat_id" : chatId.startsWith("on_") ? "union_id" : "open_id";
    const data = await api.request<{ message_id: string }>("POST", "/open-apis/im/v1/messages", {
      query: { receive_id_type: idType },
      body: { receive_id: chatId, ...payload },
    });
    return data.message_id;
  }

  function contentOf(message: OutboundMessage, buttons?: ButtonRows): { type: string; content: unknown; kind: SentKind } {
    if (buttons?.length) {
      const md = message.format === "markdown" ? toFeishuMarkdown(message.text) : message.text;
      return { type: "interactive", content: buildCard(md, buttons), kind: { kind: "card" } };
    }
    if (message.format === "markdown") {
      return { type: "post", content: { zh_cn: { content: [[{ tag: "md", text: toFeishuMarkdown(message.text) }]] } }, kind: { kind: "post" } };
    }
    return { type: "text", content: { text: message.text }, kind: { kind: "text" } };
  }

  async function updateCardKit(cardId: string, kind: SentKind & { kind: "cardkit" }, markdown: string, buttons: ButtonRows | undefined): Promise<void> {
    kind.sequence++;
    await api.request("PUT", `/open-apis/cardkit/v1/cards/${cardId}`, {
      body: { card: { type: "card_json", data: JSON.stringify(buildCard(markdown, buttons)) }, sequence: kind.sequence },
    });
  }

  async function editMessage(messageId: string, message: OutboundMessage, buttons?: ButtonRows): Promise<void> {
    const kind = sent.get(messageId);
    const md = message.format === "markdown" ? toFeishuMarkdown(message.text) : message.text;
    if (kind?.kind === "cardkit") return updateCardKit(kind.cardId, kind, md, buttons);
    if (kind?.kind === "card" || (!kind && buttons !== undefined)) {
      await api.request("PATCH", `/open-apis/im/v1/messages/${messageId}`, { body: { content: JSON.stringify(buildCard(md, buttons)) } });
      return;
    }
    const { type, content } = contentOf(message);
    await api.request("PUT", `/open-apis/im/v1/messages/${messageId}`, { body: { msg_type: type, content: JSON.stringify(content) } });
  }

  const draftKey = (chatId: string, threadId?: string) => `${chatId}\u0000${threadId ?? ""}`;
  /** The reaction the bot last set on a message (tgseek keeps one bot reaction per message). */
  const reactions = new TtlMap<string, { reactionId: string; type: string }>(7 * 86_400_000, 20_000);

  async function removeMember(chatId: string, userId: string): Promise<void> {
    await api.request("DELETE", `/open-apis/im/v1/chats/${chatId}/members`, { query: { member_id_type: "open_id" }, body: { id_list: [userId] } });
  }

  function isBanned(chatId: string, userId: string): boolean {
    const until = ctx.storage.get<number>(`ban:${chatId}:${userId}`);
    if (until === undefined) return false;
    if (until !== 0 && until < Date.now()) {
      ctx.storage.delete(`ban:${chatId}:${userId}`);
      return false;
    }
    return true;
  }

  async function uploadImage(blob: Blob, filename: string) {
    const form = new FormData();
    form.set("image_type", "message");
    form.set("image", blob, filename);
    return (await api.request<{ image_key: string }>("POST", "/open-apis/im/v1/images", { form })).image_key;
  }

  const port: ChannelMessagePort = {
    get identity() {
      return me ? { platform: PLATFORM, id: me.openId, name: me.name } : { platform: PLATFORM, id: ctx.instanceId, name: ctx.name };
    },

    async send(chatId: string, message: OutboundMessage, opts: OutboundOptions = {}) {
      const draft = drafts.get(draftKey(chatId, opts.threadId));
      if (draft && adoptsPreview(draft, message.format === "markdown" ? toFeishuMarkdown(message.text) : message.text, opts.draftId)) {
        drafts.delete(draftKey(chatId, opts.threadId));
        try {
          await editMessage(draft.messageId, message, opts.buttons ?? []);
          return draft.messageId;
        } catch (err) {
          ctx.log.debug("feishu preview adoption failed", { err: errorMessage(err) });
          await api.request("DELETE", `/open-apis/im/v1/messages/${draft.messageId}`).catch(() => undefined);
        }
      }
      const { type, content, kind } = contentOf(message, opts.buttons);
      const id = await deliver(chatId, type, content, opts);
      sent.set(id, kind);
      return id;
    },

    async edit(_chatId, messageId, message, opts = {}) {
      await editMessage(messageId, message, opts.buttons);
    },

    async deleteMessage(_chatId, messageId) {
      try {
        await api.request("DELETE", `/open-apis/im/v1/messages/${messageId}`);
        return true;
      } catch (err) {
        ctx.log.debug("feishu recall failed", { err: errorMessage(err) });
        return false;
      }
    },

    async sendDocument(chatId, file, caption, opts = {}) {
      const filename = uploadFilename(file.name);
      const image = /\.(?:png|jpe?g|gif|webp|bmp)$/i.test(filename) && file.bytes.byteLength <= MAX_IMAGE_BYTES;
      let msgType: string;
      let content: Record<string, string>;
      if (image) {
        msgType = "image";
        content = { image_key: await uploadImage(new Blob([file.bytes as BlobPart]), filename) };
      } else {
        const form = new FormData();
        form.set("file_type", "stream");
        form.set("file_name", filename);
        form.set("file", new Blob([file.bytes as BlobPart]), filename);
        const data = await api.request<{ file_key: string }>("POST", "/open-apis/im/v1/files", { form });
        msgType = "file";
        content = { file_key: data.file_key };
      }
      const id = await deliver(chatId, msgType, content, opts);
      if (caption) await deliver(chatId, "text", { text: caption }, { ...(opts.threadId ? { threadId: opts.threadId } : {}), replyTo: id }).catch(() => undefined);
      return id;
    },

    /**
     * Uploads one media message: images through `/im/v1/images` (`image`),
     * Opus voice/audio as `audio`, MP4 video as `media` and everything else as
     * `file` through `/im/v1/files`. The caption follows as a reply.
     */
    async sendMedia(chatId: string, media: OutboundMedia, opts: OutboundOptions = {}): Promise<string> {
      if (media.bytes.byteLength > MAX_UPLOAD_BYTES) throw new Error(`Feishu uploads are limited to ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`);
      const filename = uploadFilename(media.filename);
      const imageLike = media.kind === "photo" || media.kind === "sticker" || media.kind === "animation";
      const isImage = imageLike && (media.mime ? media.mime.startsWith("image/") : /\.(?:png|jpe?g|gif|webp|bmp|ico|tiff?)$/i.test(filename));
      const opus = /^audio\/(?:ogg|opus)/.test(media.mime ?? "") || /\.(?:opus|ogg)$/i.test(filename);
      const mp4 = /^video\/mp4/.test(media.mime ?? "") || /\.mp4$/i.test(filename);
      const blob = () => new Blob([media.bytes as BlobPart], media.mime ? { type: media.mime } : {});
      const uploadFile = async (type: string, withDuration: boolean): Promise<string> => {
        const form = new FormData();
        form.set("file_type", type);
        form.set("file_name", filename);
        if (withDuration && media.durationSec) form.set("duration", String(Math.round(media.durationSec * 1000)));
        form.set("file", blob(), filename);
        return (await api.request<{ file_key: string }>("POST", "/open-apis/im/v1/files", { form })).file_key;
      };
      let id: string;
      if (isImage && media.bytes.byteLength <= MAX_IMAGE_BYTES) {
        id = await deliver(chatId, "image", { image_key: await uploadImage(blob(), filename) }, opts);
      } else if ((media.kind === "voice" || media.kind === "audio") && opus) {
        id = await deliver(chatId, "audio", { file_key: await uploadFile("opus", true) }, opts);
      } else if ((media.kind === "video" || media.kind === "animation") && mp4) {
        const file_key = await uploadFile("mp4", true);
        const cover = media.thumbnail;
        let image_key: string | undefined;
        if (cover && cover.byteLength <= 200 * 1024) {
          const magic = Buffer.from(cover.subarray(0, 8)).toString("hex");
          const type = magic.startsWith("ffd8ff") ? "image/jpeg" : magic === "89504e470d0a1a0a" ? "image/png" : undefined;
          if (type) {
            image_key = await uploadImage(new Blob([cover as BlobPart], { type }), type === "image/jpeg" ? "cover.jpg" : "cover.png")
              .catch((err) => { ctx.log.debug("feishu cover upload failed", { err: errorMessage(err) }); return undefined; });
          }
        }
        id = await deliver(chatId, "media", { file_key, image_key }, opts);
      } else {
        id = await deliver(chatId, "file", { file_key: await uploadFile(fileType(filename), false) }, opts);
      }
      const caption = mediaCaption(media)?.replace(/<at\b/gi, "＜at").slice(0, MAX_MESSAGE).toWellFormed();
      if (caption) {
        await deliver(chatId, "text", { text: caption }, { ...(opts.threadId ? { threadId: opts.threadId } : {}), replyTo: id })
          .catch((err) => ctx.log.debug("feishu caption failed", { err: errorMessage(err) }));
      }
      return id;
    },

    async react(_chatId: string, messageId: string, emoji: string | null): Promise<void> {
      const value = emoji?.trim() || null;
      const type = value ? feishuEmojiType(value) : null;
      const previous = reactions.get(messageId);
      if (type && previous?.type === type) return;
      const stale: string[] = previous ? [previous.reactionId] : [];
      if (!previous && !type) {
        // Unknown previous reaction: remove every reaction this app left on the message.
        const data = await api.request<{ items?: Array<{ reaction_id: string; operator?: { operator_id?: string; operator_type?: string } }> }>(
          "GET", `/open-apis/im/v1/messages/${messageId}/reactions`, { query: { page_size: "50" } });
        for (const item of data.items ?? []) if (item.operator?.operator_type === "app" && item.operator.operator_id === config.appId) stale.push(item.reaction_id);
      }
      for (const reactionId of stale) {
        await api.request("DELETE", `/open-apis/im/v1/messages/${messageId}/reactions/${reactionId}`)
          .catch((err) => ctx.log.debug("feishu reaction removal failed", { err: errorMessage(err) }));
      }
      if (type) {
        const data = await api.request<{ reaction_id: string }>("POST", `/open-apis/im/v1/messages/${messageId}/reactions`, { body: { reaction_type: { emoji_type: type } } });
        reactions.set(messageId, { reactionId: data.reaction_id, type });
      } else {
        reactions.delete(messageId);
      }
    },

    directory: {
      async lookupChat(query) {
        if (!query.startsWith("oc_")) return null;
        const peer = peers.get(query);
        if (peer) return { chatId: peer, chatType: "private", title: await userName(peer) };
        try {
          const data = await api.request<{ name?: string; chat_mode?: string }>("GET", `/open-apis/im/v1/chats/${query}`);
          if (data.chat_mode === "p2p") return null;
          return { chatId: query, chatType: "group", title: data.name || query };
        } catch {
          return null;
        }
      },
      async getMember(chatId, userId) {
        const chat = await chatInfo(chatId);
        let pageToken: string | undefined;
        for (let page = 0; page < 50; page++) {
          const data = await api.request<{ items?: Array<{ member_id: string; name?: string }>; has_more?: boolean; page_token?: string }>(
            "GET", `/open-apis/im/v1/chats/${chatId}/members`, { query: { member_id_type: "open_id", page_size: "100", ...(pageToken ? { page_token: pageToken } : {}) } });
          const found = data.items?.find((m) => m.member_id === userId);
          if (found) {
            const restricted = (softMuted.get(`${chatId}:${userId}`) ?? 0) > Date.now();
            const status: ChannelMember["status"] = chat.ownerId === userId ? "owner" : restricted ? "restricted" : "member";
            return { id: userId, name: found.name || (await userName(userId)), isBot: false, status };
          }
          if (!data.has_more) break;
          if (!data.page_token || page === 49) return null; // The SDK uses null for unknown membership.
          pageToken = data.page_token;
        }
        return { id: userId, name: await userName(userId), isBot: false, status: isBanned(chatId, userId) ? "banned" : "left" };
      },
      async listAdministrators(chatId) {
        // Feishu exposes the group owner; group managers have no list API for bots.
        chats.delete(chatId);
        const chat = await chatInfo(chatId);
        if (!chat.ownerId) throw new Error("Feishu group owner lookup was incomplete");
        return [{ id: chat.ownerId, name: await userName(chat.ownerId), isBot: false, status: "owner" as const }];
      },
    },
  };

  const modPort: FeishuModeration = {
    async mute(chatId, userId, untilMs) {
      softMuted.set(`${chatId}:${userId}`, untilMs ?? Number.MAX_SAFE_INTEGER);
    },
    async unmute(chatId, userId) {
      softMuted.delete(`${chatId}:${userId}`);
    },
    async ban(chatId, userId, opts = {}) {
      await removeMember(chatId, userId);
      ctx.storage.set(`ban:${chatId}:${userId}`, opts.untilMs ?? 0);
      softMuted.delete(`${chatId}:${userId}`);
    },
    async unban(chatId, userId) {
      ctx.storage.delete(`ban:${chatId}:${userId}`);
    },
    async kick(chatId, userId) {
      await removeMember(chatId, userId);
      softMuted.delete(`${chatId}:${userId}`);
    },
    async lockChat(chatId, mode) {
      if (mode === "links") throw new Error("Feishu groups cannot restrict links only");
      const current = await api.request<{ moderation_setting?: string }>("GET", `/open-apis/im/v1/chats/${chatId}/moderation`, { query: { user_id_type: "open_id" } });
      await api.request("PUT", `/open-apis/im/v1/chats/${chatId}/moderation`, { query: { user_id_type: "open_id" }, body: { moderation_setting: "only_owner" } });
      return { moderation_setting: current.moderation_setting ?? "all_members" };
    },
    async unlockChat(chatId, snapshot) {
      const setting = (snapshot as { moderation_setting?: string } | null)?.moderation_setting ?? "all_members";
      await api.request("PUT", `/open-apis/im/v1/chats/${chatId}/moderation`, { query: { user_id_type: "open_id" }, body: { moderation_setting: setting } });
    },
    async pin(_chatId, messageId) {
      await api.request("POST", "/open-apis/im/v1/pins", { body: { message_id: messageId } });
    },
    async unpin(_chatId, messageId) {
      await api.request("DELETE", `/open-apis/im/v1/pins/${messageId}`);
    },
  };

  // ------------------------------------------------------------ streaming

  async function startCardKitDraft(chatId: string, markdown: string, opts: { threadId?: string; signal?: AbortSignal }): Promise<string> {
    const created = await api.request<{ card_id: string }>("POST", "/open-apis/cardkit/v1/cards", {
      body: { type: "card_json", data: JSON.stringify(buildCard(markdown, undefined, true)) },
      signal: opts.signal,
    });
    if (!created.card_id) throw new Error("missing CardKit receipt");
    const id = await deliver(chatId, "interactive", { type: "card", data: { card_id: created.card_id } }, opts);
    sent.set(id, { kind: "cardkit", cardId: created.card_id, sequence: 0 });
    return id;
  }

  async function sendDraft(chatId: string, draftId: number, message: OutboundMessage, opts: { threadId?: string; signal?: AbortSignal } = {}): Promise<boolean> {
    const key = draftKey(chatId, opts.threadId);
    const markdown = message.format === "markdown" ? toFeishuMarkdown(message.text) : message.text;
    const draft = drafts.get(key);
    if (draft && draft.draftId === draftId) {
      const interval = draft.cardKit ? DRAFT_INTERVAL_MS : EDIT_DRAFT_INTERVAL_MS;
      if (Date.now() - draft.lastAt < interval || draft.lastText === markdown) return true;
      draft.lastAt = Date.now();
      draft.lastText = markdown;
      const kind = sent.get(draft.messageId);
      if (kind?.kind === "cardkit") {
        kind.sequence++;
        // Streaming mode: the full text so far; the client types out the new part.
        await api.request("PUT", `/open-apis/cardkit/v1/cards/${kind.cardId}/elements/md/content`, { body: { content: markdown || " ", sequence: kind.sequence }, signal: opts.signal });
      } else {
        await api.request("PATCH", `/open-apis/im/v1/messages/${draft.messageId}`, { body: { content: JSON.stringify(buildCard(`${markdown} ▌`)) }, signal: opts.signal });
      }
      return true;
    }
    if (draft) await api.request("DELETE", `/open-apis/im/v1/messages/${draft.messageId}`).catch(() => undefined);
    let messageId: string;
    let cardKit = false;
    if (cardKitAvailable) {
      try {
        messageId = await startCardKitDraft(chatId, markdown, opts);
        cardKit = true;
      } catch (err) {
        if (!(err instanceof FeishuApiError && err.path === "/open-apis/cardkit/v1/cards" &&
          (err.code === 99991672 || (err.code > 0 && /not supported|unsupported|no permission/i.test(err.msg))))) throw err;
        cardKitAvailable = false;
        ctx.log.info("feishu CardKit streaming unavailable, using card edits", { err: errorMessage(err) });
        messageId = await deliver(chatId, "interactive", buildCard(`${markdown} ▌`), opts);
        sent.set(messageId, { kind: "card" });
      }
    } else {
      messageId = await deliver(chatId, "interactive", buildCard(`${markdown} ▌`), opts);
      sent.set(messageId, { kind: "card" });
    }
    drafts.set(key, { messageId, draftId, lastAt: Date.now(), lastText: markdown, cardKit });
    // A preview nobody finished is removed two minutes after its last edit, not after its first frame.
    const sweep = (afterMs: number): void => {
      const timer = setTimeout(() => {
        const current = drafts.get(key);
        if (current?.messageId !== messageId) return;
        const idle = Date.now() - current.lastAt;
        if (idle < DRAFT_ORPHAN_MS) return sweep(DRAFT_ORPHAN_MS - idle);
        drafts.delete(key);
        void api.request("DELETE", `/open-apis/im/v1/messages/${messageId}`).catch(() => undefined);
      }, afterMs);
      (timer as { unref?: () => void }).unref?.();
    };
    sweep(DRAFT_ORPHAN_MS);
    return true;
  }

  // ------------------------------------------------------------ long connection

  async function endpoint(signal: AbortSignal): Promise<{ url: string; pingIntervalSec: number; reconnectIntervalSec: number }> {
    const res = await ctx.http.fetch(`${base}/callback/ws/endpoint`, {
      method: "POST",
      headers: { "content-type": "application/json", locale: "zh" },
      body: JSON.stringify({ AppID: config.appId, AppSecret: appSecret }),
      signal,
    });
    const body = (await res.json()) as { code: number; msg?: string; data?: { URL?: string; ClientConfig?: { PingInterval?: number; ReconnectInterval?: number } } };
    if (body.code !== 0 || !body.data?.URL) {
      throw new FeishuApiError("callback/ws/endpoint", body.code, body.msg ?? `HTTP ${res.status}` + (body.code === 514 ? " (enable the long connection in the developer console)" : ""));
    }
    return { url: body.data.URL, pingIntervalSec: body.data.ClientConfig?.PingInterval ?? 120, reconnectIntervalSec: body.data.ClientConfig?.ReconnectInterval ?? 120 };
  }

  async function onFrame(ws: WebSocket, frame: Frame, serviceId: number, setPing: (sec: number) => void): Promise<void> {
    const type = headerOf(frame, "type");
    if (frame.method === FRAME_CONTROL) {
      if (type === "pong" && frame.payload?.length) {
        try {
          const cfg = JSON.parse(new TextDecoder().decode(frame.payload)) as { PingInterval?: number };
          if (cfg.PingInterval) setPing(cfg.PingInterval);
        } catch { /* keep the interval */ }
      }
      return;
    }
    if (frame.method !== FRAME_DATA) return;
    const sum = Number(headerOf(frame, "sum") ?? "1");
    let payload = frame.payload ?? new Uint8Array();
    if (sum > 1) {
      const id = headerOf(frame, "message_id") ?? "";
      const seq = Number(headerOf(frame, "seq") ?? "0");
      const list = parts.get(id) ?? new Array<Uint8Array>(sum);
      list[seq] = payload;
      parts.set(id, list);
      if (list.filter(Boolean).length < sum) return;
      parts.delete(id);
      const total = list.reduce((n, p) => n + p.length, 0);
      payload = new Uint8Array(total);
      let offset = 0;
      for (const p of list) { payload.set(p, offset); offset += p.length; }
    }
    const started = Date.now();
    let result: Record<string, unknown> = {};
    try {
      const envelope = JSON.parse(new TextDecoder().decode(payload)) as FeishuEventEnvelope;
      if (type === "card" || envelope.header?.event_type === "card.action.trigger") result = await onEnvelope(envelope);
      else void onEnvelope(envelope).catch((err) => ctx.log.warn("feishu event failed", { err: errorMessage(err) }));
    } catch (err) {
      ctx.log.warn("feishu frame could not be handled", { err: errorMessage(err) });
    }
    const response = { code: 200, headers: {}, data: toBase64(utf8(JSON.stringify(result))) };
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(encodeFrame({ ...frame, service: frame.service || serviceId, headers: [...frame.headers, { key: "biz_rt", value: String(Date.now() - started) }], payload: utf8(JSON.stringify(response)) }));
    }
  }

  async function wsLoop(signal: AbortSignal, first: { resolve(): void; reject(err: Error): void }): Promise<void> {
    let reconnectMs = 0;
    const retry = new ReconnectBackoff();
    let settled = false;
    while (!signal.aborted) {
      let connectedAt: number | undefined;
      let ping: ReturnType<typeof setInterval> | undefined;
      try {
        const ep = await abortable(endpoint(signal), signal);
        signal.throwIfAborted();
        reconnectMs = Math.max(0, ep.reconnectIntervalSec * 1000);
        const serviceId = Number(new URL(ep.url).searchParams.get("service_id") ?? "0");
        const ws = deps.connect ? deps.connect(ep.url) : openSocket(ep.url, {
          hosts: ["*.feishu.cn", "*.larksuite.com", "*.feishu.net", "*.larkoffice.com"],
          proxyMode: ctx.proxyMode,
          ws: (ctx as { ws?: ChannelWebSocketLike }).ws,
          binaryType: "arraybuffer",
        });
        ws.binaryType = "arraybuffer";
        socket = ws;
        let awaitingPong = false;
        const sendPing = () => {
          if (awaitingPong) return ws.close(4000, "pong timeout");
          awaitingPong = true;
          if (ws.readyState === WebSocket.OPEN) ws.send(encodeFrame({ seqId: 0n, logId: 0n, service: serviceId, method: FRAME_CONTROL, headers: [{ key: "type", value: "ping" }] }));
        };
        const setPing = (sec: number) => {
          clearInterval(ping);
          ping = setInterval(sendPing, Math.max(10, sec) * 1000);
        };
        ws.addEventListener("message", (ev) => {
          const data = (ev as MessageEvent).data;
          const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data instanceof Uint8Array ? data : null;
          if (!bytes) return;
          let frame: Frame;
          try { frame = decodeFrame(bytes); } catch (err) { ctx.log.warn("feishu: invalid frame", { err: errorMessage(err) }); return; }
          if (socket !== ws) return;
          if (frame.method === FRAME_CONTROL && headerOf(frame, "type") === "pong") awaitingPong = false;
          void onFrame(ws, frame, serviceId, setPing);
        });
        await socketOpened(ws, signal);
        connectedAt = Date.now();
        setPing(ep.pingIntervalSec);
        sendPing();
        ctx.reportStatus({ state: "connected", transport: "websocket", account: me?.name });
        if (!settled) { settled = true; first.resolve(); }
        await socketClosed(ws, signal);
      } catch (err) {
        if (signal.aborted) break;
        ctx.log.warn("feishu long connection failed", { err: errorMessage(err) });
        if (!settled) { settled = true; first.reject(err instanceof Error ? err : new Error(String(err))); return; }
      } finally {
        clearInterval(ping);
        socket?.close();
        socket = undefined;
      }
      if (signal.aborted) break;
      ctx.reportStatus({ state: "reconnecting", transport: "websocket" });
      await sleep(retry.next(connectedAt, Date.now(), 60_000, reconnectMs), signal).catch(() => undefined);
    }
  }

  // ------------------------------------------------------------ adapter

  const adapter: ChannelAdapter = {
    port,
    modPort,
    tools: createFeishuTools({
      instanceId: ctx.instanceId,
      api,
      deliver: async (chatId, msgType, content, opts) => {
        const id = await deliver(chatId, msgType, content, opts);
        if (msgType === "interactive") sent.set(id, { kind: "card" });
        return id;
      },
      forgetChat: (chatId) => chats.delete(chatId),
    }),
    interactionPort: {
      async answerAction(actionId, textValue) {
        answers.get(actionId)?.(textValue);
      },
    },
    ...(config.streaming ? { streamPort: { sendDraft } } : {}),

    isRunning: () => running,

    async start(sink) {
      ctx.signal.throwIfAborted();
      inbound.attach(sink);
      stopper = new AbortController();
      const signal = AbortSignal.any([stopper.signal, ctx.signal]);
      // `bot/v3/info` answers without the usual `data` envelope.
      const res = await abortable(api.raw("GET", "/open-apis/bot/v3/info", { signal }), signal);
      const info = (await abortable(res.json().catch(() => ({})), signal)) as { code?: number; msg?: string; bot?: { open_id?: string; app_name?: string } };
      const bot = info.bot;
      if (info.code !== 0 || !bot?.open_id) throw new FeishuApiError("bot/v3/info", info.code ?? -1, info.msg ?? "the bot's open_id is missing (is the bot capability enabled?)");
      me = { openId: bot.open_id, name: bot.app_name ?? ctx.name };
      signal.throwIfAborted();
      if (config.mode === "websocket") {
        const first = Promise.withResolvers<void>();
        loop = wsLoop(signal, first);
        try {
          await waitReady(first.promise, loop, signal);
          signal.throwIfAborted();
        } catch (err) {
          stopper.abort(err);
          void loop?.catch(() => undefined);
          loop = undefined;
          throw err;
        }
      } else {
        ctx.reportStatus({ state: "connected", transport: "webhook", account: me.name });
      }
      running = true;
    },

    async stop() {
      running = false;
      stopper?.abort(new Error("instance stopped"));
      try { socket?.close(1000, "instance stopped"); } catch { /* ignore */ }
      await loop?.catch(() => undefined);
      loop = undefined;
      for (const resolve of answers.values()) resolve(undefined);
      answers.clear();
      drafts.clear();
      inbound.detach();
    },

    async handleWebhook(req) {
      if (config.mode !== "webhook") return text("this instance uses the long connection", 404);
      if (req.method !== "POST") return text("method not allowed", 405);
      const raw = await req.text();
      let body: FeishuEventEnvelope & { encrypt?: string };
      try { body = JSON.parse(raw) as typeof body; } catch { return text("invalid JSON", 400); }
      // A request is authentic when its signature verifies, its body decrypts with the Encrypt Key,
      // or it carries the Verification Token (whichever the operator configured).
      let authentic = false;
      let replayKey: string | undefined;
      const signature = req.headers.get("x-lark-signature");
      if (encryptKey && signature) {
        const timestamp = req.headers.get("x-lark-request-timestamp") ?? "";
        const nonce = req.headers.get("x-lark-request-nonce") ?? "";
        if (!/^\d{1,13}$/.test(timestamp) || Math.abs(Date.now() - Number(timestamp) * (timestamp.length > 10 ? 1 : 1000)) > 5 * 60_000) return text("stale signature", 401);
        const ok = await verifyLarkSignature(encryptKey, timestamp, nonce, raw, signature);
        if (!ok) return text("invalid signature", 401);
        replayKey = `${timestamp}:${nonce}:${signature}`;
        authentic = true;
      }
      if (body.encrypt !== undefined) {
        if (!encryptKey) return text("encrypted events need encryptKeySecret", 400);
        try { body = JSON.parse(await decryptEvent(encryptKey, body.encrypt)) as typeof body; } catch { return text("cannot decrypt", 401); }
        authentic = true;
      }
      // With an Encrypt Key Feishu signs every event; only the URL check may arrive unsigned (it decrypts with the key).
      if (encryptKey && !signature && body.type !== "url_verification") return text("unsigned request", 401);
      const token = body.header?.token ?? body.token;
      if (verificationToken) {
        if (typeof token !== "string" || !safeEqual(token, verificationToken)) return text("invalid verification token", 401);
        authentic = true;
      }
      if (!authentic) return text("unauthenticated request", 401);
      if (body.type === "url_verification") return json({ challenge: body.challenge });
      if (!running) return text("not ready", 503);
      if (replayKey) {
        if (webhookReplay.has(replayKey)) return text("duplicate request", 409);
        webhookReplay.set(replayKey, true);
      }
      if (body.header?.event_type === "card.action.trigger") {
        try { return json(await onEnvelope(body)); }
        catch (err) { if (replayKey) webhookReplay.delete(replayKey); throw err; }
      }
      void onEnvelope(body).catch((err) => {
        if (replayKey) webhookReplay.delete(replayKey);
        ctx.log.warn("feishu event failed", { err: errorMessage(err) });
      });
      return json({});
    },
  };
  return adapter;
}

export const feishuDriver = defineChannelDriver<FeishuConfig>({
  platform: PLATFORM,
  name: "Feishu / Lark",
  description: "Feishu or Lark bot: long connection or Events webhook, CardKit streaming, card buttons, join verification, moderation, media, reactions, topics and native tools.",
  capabilities: CAPABILITIES,
  instanceConfigSchema: FeishuConfig,
  createInstance: (ctx) => createFeishuInstance(ctx),
});

export default definePlugin({
  id: "channel-feishu",
  name: "Feishu / Lark",
  description: "Connect Feishu or Lark bots to tgseek: long connection or webhook, CardKit streaming, card buttons, join verification, moderation, media, reactions and Feishu-native tools.",
  names: { "zh-CN": "飞书通道" },
  descriptions: { "zh-CN": "通过长连接或 Webhook 接入飞书或 Lark 机器人，支持流式卡片、按钮、入群验证、群管理和话题。回复的音视频消息会显示标题、作者和封面。" },
  version: "2.2.4",
  risk: "elevated",
  category: "channel",
  permissions: {
    channel: [PLATFORM],
    network: ["open.feishu.cn", "open.larksuite.com", "*.feishu.cn", "*.larksuite.com", "*.feishu.net", "*.larkoffice.com"],
    secrets: ["feishu_app_secret", "feishu_verification_token", "feishu_encrypt_key"],
    storage: ["plugin"],
    tools: [...FEISHU_TOOL_NAMES],
  },
  setup(api) {
    api.channel(feishuDriver);
  },
});
