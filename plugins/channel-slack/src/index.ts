/**
 * Slack channel for tgseek: Socket Mode (app-level token) or the Events API
 * and Interactivity endpoints (HMAC-SHA256 `X-Slack-Signature`), streaming by
 * throttled `chat.update`, Block Kit buttons, join verification, moderation,
 * private file download, Files v2 uploads, reactions, thread isolation
 * (`thread_ts`) and Slack-native tools (channel topic / purpose).
 *
 * Slack has no mute or ban for bots. Honest fallbacks: a muted member's
 * messages are not passed to tgseek until they are unmuted, and a banned
 * member is removed again whenever they rejoin the channel.
 */
import {
  ChannelFormatError,
  defineChannelDriver,
  definePlugin,
  z,
  type ButtonRows,
  type ChannelAdapter,
  type ChannelChatInfo,
  type ChannelInstanceContext,
  type ChannelMember,
  type ChannelMessagePort,
  type ChannelModeration,
  type ChatAction,
  type InboundAttachment,
  type InboundAttachmentKind,
  type InboundImage,
  type InboundMessage,
  type OutboundMedia,
  type OutboundMessage,
  type OutboundOptions,
} from "@tgseek/sdk";
import {
  abortable, ReconnectBackoff, waitReady, DraftPreviews, errorMessage, hmacHex, Inbound, json, openSocket, readCapped, safeEqual, sleep, type ChannelWebSocketLike,
  inboundLinks, mediaLabel, reactionList, socketClosed, socketOpened, socketText, text, TtlMap, uploadFilename,
} from "../../../lib/common.ts";
import { slackPlain, toSlackMrkdwn } from "../../../lib/markdown.ts";
import {
  SlackApi, SlackApiError, userDisplayName,
  type SlackBlockActions, type SlackConversation, type SlackEventCallback, type SlackFile, type SlackMemberEvent, type SlackMessageEvent,
  type SlackReactionEvent, type SlackUser,
} from "./api.ts";
import { createSlackTools, SLACK_TOOL_NAMES } from "./tools.ts";

export { SLACK_TOOL_NAMES } from "./tools.ts";

export const PLATFORM = "slack";
/** Section block text is limited to 3000 characters. */
export const MAX_MESSAGE = 3000;
const THREAD_STATUS: Record<ChatAction, string> = {
  typing: "is typing…",
  record_voice: "is recording…",
  upload_photo: "is uploading a photo…",
  upload_audio: "is uploading audio…",
  upload_video: "is uploading a video…",
  upload_document: "is uploading a file…",
};
const STATUS_BACKOFF_MS = 10 * 60_000;
const STATUS_THREAD_CACHE_SIZE = 256;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
/** Cap of one inbound file download. */
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
const DRAFT_INTERVAL_MS = 1200;
const SIGNATURE_WINDOW_SEC = 300;

export const SlackConfig = z.object({
  botTokenSecret: z.string().min(1).max(64).describe("Vault secret (kind slack_bot_token) with the xoxb- bot token"),
  mode: z.enum(["socket", "events"]).default("socket").describe("socket: Socket Mode WebSocket; events: Events API + Interactivity request URLs"),
  appTokenSecret: z.string().min(1).max(64).optional().describe("Vault secret (kind slack_app_token) with the xapp- token (Socket Mode)"),
  signingSecret: z.string().min(1).max(64).optional().describe("Vault secret (kind slack_signing_secret) to verify request URLs (events mode)"),
  streaming: z.boolean().default(true).describe("Stream replies by updating a preview message"),
});
export type SlackConfig = z.output<typeof SlackConfig>;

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

export interface SlackModeration extends ChannelModeration {
  pin(chatId: string, messageId: string): Promise<void>;
  unpin(chatId: string, messageId: string): Promise<void>;
}

/** Verifies `X-Slack-Signature` (`v0=` HMAC-SHA256 of `v0:<timestamp>:<body>`) within a five-minute window. */
export async function verifySlackSignature(secret: string, timestamp: string, body: string, signature: string, nowSec = Math.floor(Date.now() / 1000)): Promise<boolean> {
  if (!/^\d{1,12}$/.test(timestamp) || Math.abs(nowSec - Number(timestamp)) > SIGNATURE_WINDOW_SEC) return false;
  const expected = `v0=${await hmacHex("SHA-256", secret, `v0:${timestamp}:${body}`)}`;
  return safeEqual(expected, signature);
}

/** Slack message markup → readable text: mentions, channel links and URLs resolved, entities decoded. */
export function decodeSlackText(raw: string, userName: (id: string) => string | undefined): string {
  return raw
    .replace(/<@([UW][A-Z0-9]+)(?:\|([^>]+))?>/g, (_m, id: string, label?: string) => `@${label ?? userName(id) ?? id}`)
    .replace(/<#([CG][A-Z0-9]+)(?:\|([^>]*))?>/g, (_m, id: string, label?: string) => `#${label || id}`)
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, "@$1")
    .replace(/<!subteam\^[A-Z0-9]+(?:\|([^>]+))?>/g, (_m, label?: string) => label ?? "@group")
    .replace(/<((?:https?|mailto):[^|>]+)\|([^>]+)>/g, "$2 ($1)")
    .replace(/<((?:https?|mailto):[^>]+)>/g, "$1")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

function* slackLinks(raw: string) {
  for (const match of raw.matchAll(/<(https?:\/\/[^\s<>|]+)(?:\|[^<>]*)?>/gi)) {
    yield match[1]!.replace(/&amp;/g, "&");
  }
}

/**
 * The text after a mention of the bot that the message begins with (`<@U…> /stop` gives `/stop`): Slack's own
 * mention markup at the very start, naming the bot's user id; what follows is decoded like the rest of the text.
 * Undefined for anything else.
 */
export function textAfterMention(raw: string, selfId: string | undefined, userName: (id: string) => string | undefined): string | undefined {
  const lead = selfId ? /^<@([UW][A-Z0-9]+)(?:\|[^>]+)?>/.exec(raw) : null;
  return lead && lead[1] === selfId ? decodeSlackText(raw.slice(lead[0].length), userName).trimStart() : undefined;
}

/** Unicode emoji → Slack reaction name; `:name:` and bare names pass through. */
export const SLACK_EMOJI: Record<string, string> = {
  "👍": "+1", "👎": "-1", "❤️": "heart", "❤": "heart", "🔥": "fire", "👏": "clap", "😂": "joy", "🤣": "rolling_on_the_floor_laughing",
  "😄": "smile", "😊": "blush", "🎉": "tada", "👌": "ok_hand", "🙏": "pray", "💪": "muscle", "✅": "white_check_mark", "❌": "x",
  "🤔": "thinking_face", "😭": "sob", "😢": "cry", "😮": "open_mouth", "😱": "scream", "💯": "100", "👀": "eyes", "🚀": "rocket",
  "😡": "rage", "😘": "kissing_heart", "😉": "wink", "☕": "coffee", "🏆": "trophy", "👋": "wave", "🤝": "handshake", "🙌": "raised_hands",
  "😅": "sweat_smile", "💩": "hankey", "💔": "broken_heart", "🌹": "rose", "🍺": "beer", "🎂": "birthday", "🎁": "gift", "⭐": "star",
  "✨": "sparkles", "😎": "sunglasses", "🤗": "hugging_face", "😴": "sleeping", "💀": "skull", "🫡": "saluting_face", "😐": "neutral_face",
};

export function slackReactionName(emoji: string): string {
  const mapped = SLACK_EMOJI[emoji] ?? SLACK_EMOJI[emoji.replace(/\uFE0F/g, "")];
  if (mapped) return mapped;
  const name = /^:?([a-z0-9_+'-]{1,100}):?$/.exec(emoji)?.[1];
  if (name) return name;
  throw new Error(`Slack has no reaction name for ${emoji}; pass a Slack emoji name such as :thumbsup:`);
}

/** A reaction name without its skin tone: `+1::skin-tone-3` → `+1`. */
export function slackReactionBase(name: string): string {
  return name.replace(/::skin-tone-\d+$/, "");
}

function fileKind(file: SlackFile): InboundAttachmentKind {
  const type = file.mimetype ?? "";
  if (file.subtype === "slack_audio") return "voice";
  if (type === "image/gif") return "animation";
  if (type.startsWith("audio/")) return "audio";
  if (type.startsWith("video/")) return "video";
  return "document";
}

const isUserId = (id: string) => /^[UW][A-Z0-9]{2,}$/.test(id);
const isDmChannel = (id: string) => id.startsWith("D");

export function createSlackInstance(ctx: ChannelInstanceContext<SlackConfig>, deps: { connect?: (url: string) => WebSocket } = {}): ChannelAdapter {
  const config = ctx.config;
  if (config.mode === "socket" && !config.appTokenSecret) throw new Error("Socket Mode needs appTokenSecret (an xapp- app-level token with connections:write)");
  if (config.mode === "events" && !config.signingSecret) throw new Error("events mode needs signingSecret to verify Slack requests");
  const api = new SlackApi(ctx.http, ctx.secrets.resolve(config.botTokenSecret));
  const appApi = config.appTokenSecret ? new SlackApi(ctx.http, ctx.secrets.resolve(config.appTokenSecret)) : undefined;
  const signingSecret = config.signingSecret ? ctx.secrets.resolve(config.signingSecret) : undefined;
  const inbound = new Inbound(ctx);
  const users = new TtlMap<string, SlackUser>(3_600_000, 5000);
  const conversations = new TtlMap<string, SlackConversation>(3_600_000, 5000);
  const dmChannels = new TtlMap<string, string>(24 * 60 * 60_000, 10_000);
  const unavailableStatusThreads = new TtlMap<string, true>(STATUS_BACKOFF_MS, STATUS_THREAD_CACHE_SIZE);
  const activeStatuses = new TtlMap<string, true>(STATUS_BACKOFF_MS, STATUS_THREAD_CACHE_SIZE);
  let statusUnavailableUntil = 0;

  const actions = new TtlMap<string, { channel: string; user: string; threadTs?: string }>(15 * 60_000);
  const seenEvents = new TtlMap<string, true>(30 * 60_000, 20_000);
  const softMuted = new TtlMap<string, number>(24 * 60 * 60_000, 20_000);
  function isMuted(chatId: string, userId: string) {
    const key = `${chatId}:${userId}`;
    const until = softMuted.get(key);
    if (until === undefined || until <= Date.now()) { softMuted.delete(key); return false; }
    return true;
  }
  let me: { userId: string; botId?: string; name: string; team?: string } | undefined;
  let running = false;
  let stopper: AbortController | undefined;
  let loop: Promise<void> | undefined;
  let socket: WebSocket | undefined;

  const previews = new DraftPreviews(DRAFT_INTERVAL_MS, async (chatId, preview) => {
    await api.call("chat.delete", { channel: await channelFor(chatId), ts: preview.messageId }).catch(() => undefined);
  });

  async function user(id: string): Promise<SlackUser | undefined> {
    const cached = users.get(id);
    if (cached) return cached;
    try {
      const res = await api.call<{ user: SlackUser }>("users.info", { user: id });
      users.set(id, res.user);
      return res.user;
    } catch {
      return undefined;
    }
  }

  async function conversation(id: string): Promise<SlackConversation | undefined> {
    const cached = conversations.get(id);
    if (cached) return cached;
    try {
      const res = await api.call<{ channel: SlackConversation }>("conversations.info", { channel: id });
      conversations.set(id, res.channel);
      return res.channel;
    } catch {
      return undefined;
    }
  }

  /** A DM's tgseek chat id is the peer's user id; Slack posts into its `D…` channel. */
  async function channelFor(chatId: string): Promise<string> {
    if (!isUserId(chatId)) return chatId;
    const known = dmChannels.get(chatId);
    if (known) return known;
    const res = await api.call<{ channel: { id: string } }>("conversations.open", { users: chatId });
    dmChannels.set(chatId, res.channel.id);
    return res.channel.id;
  }

  async function download(url: string, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array> {
    const res = await api.download(url, signal);
    if (!res.ok) throw new Error(`Slack file download failed (HTTP ${res.status})`);
    const type = res.headers.get("content-type") ?? "";
    // Without the files:read scope Slack answers with its HTML sign-in page.
    if (type.startsWith("text/html")) throw new Error("Slack returned a sign-in page: add the files:read scope to the app");
    return readCapped(res, maxBytes);
  }

  const isImage = (file: SlackFile) => Boolean(file.mimetype?.startsWith("image/")) && file.mimetype !== "image/svg+xml" && file.mimetype !== "image/gif";

  function imageOf(file: SlackFile): InboundImage | null {
    const url = file.url_private_download ?? file.url_private;
    if (!url || !isImage(file)) return null;
    return {
      mime: file.mimetype!,
      ...(file.size ? { size: file.size } : {}),
      load: (signal) => download(url, MAX_IMAGE_BYTES, signal),
    };
  }

  /** A non-image file as a lazy, authenticated download (`url_private_download`). */
  function attachmentOf(file: SlackFile): InboundAttachment | null {
    const url = file.url_private_download ?? file.url_private;
    if (!url || isImage(file)) return null;
    return {
      kind: fileKind(file),
      ...(file.name ? { filename: file.name } : {}),
      ...(file.mimetype ? { mime: file.mimetype } : {}),
      ...(file.size ? { size: file.size } : {}),
      ...(file.duration_ms ? { durationSec: Math.round(file.duration_ms / 1000) } : {}),
      async load(signal) {
        if (file.size !== undefined && file.size > MAX_FILE_BYTES) throw new Error(`file is larger than ${MAX_FILE_BYTES} bytes`);
        return download(url, MAX_FILE_BYTES, signal);
      },
    };
  }

  async function normalizeMessage(raw: SlackMessageEvent): Promise<InboundMessage | null> {
    let event = raw;
    let edit = false;
    if (raw.subtype === "message_changed" && raw.message) {
      event = { ...raw.message, channel: raw.channel, ...(raw.channel_type ? { channel_type: raw.channel_type } : {}) };
      edit = true;
      if (event.text === raw.previous_message?.text) return null; // unfurls and other non-text edits
    }
    if (event.subtype && !["file_share", "thread_broadcast", "me_message"].includes(event.subtype)) return null;
    if (!event.user || event.bot_id || event.user === me?.userId) return null;
    if (isMuted(event.channel, event.user)) return null;
    const im = event.channel_type === "im" || isDmChannel(event.channel);
    if (im) dmChannels.set(event.user, event.channel);
    const author = await user(event.user);
    const files = event.files ?? [];
    const images = files.map(imageOf).filter((i): i is InboundImage => i !== null);
    const attachments = files.map(attachmentOf).filter((a): a is InboundAttachment => a !== null);
    // Resolve a few mentioned users so the model reads names instead of ids.
    const mentioned = [...new Set([...(event.text ?? "").matchAll(/<@([UW][A-Z0-9]+)>/g)].map((m) => m[1]!))].filter((id) => id !== me?.userId).slice(0, 5);
    await Promise.all(mentioned.map((id) => user(id)));
    const nameOf = (id: string) => (id === me?.userId ? me.name : users.get(id) ? userDisplayName(users.get(id), id) : undefined);
    const body = decodeSlackText(event.text ?? "", nameOf);
    const afterMention = textAfterMention(event.text ?? "", me?.userId, nameOf);
    const placeholder = files.length ? (images.length === files.length ? "[图片]" : `[文件 ${files.map((f) => f.name ?? f.id).join(", ")}]`) : "";
    const textValue = body || placeholder;
    if (!textValue) return null;
    const conv = im ? undefined : await conversation(event.channel);
    const threadId = event.thread_ts && event.thread_ts !== event.ts ? event.thread_ts : undefined;
    return {
      instanceId: ctx.instanceId,
      platform: PLATFORM,
      chatId: im ? event.user : event.channel,
      chatType: im ? "private" : "group",
      chatTitle: im ? userDisplayName(author, event.user) : `#${conv?.name ?? event.channel}`,
      chatUsername: null,
      ...(threadId ? { threadId } : {}),
      messageId: event.ts,
      sender: { id: event.user, name: userDisplayName(author, event.user), ...(author?.name ? { username: author.name } : {}), isBot: Boolean(author?.is_bot), kind: "user" },
      kind: body ? "text" : "media",
      text: textValue,
      ...inboundLinks(slackLinks(event.text ?? "")),
      mentionsSelf: [...(event.text ?? "").matchAll(/<@([UW][A-Z0-9]+)(?:\|[^>]+)?>/g)].some(m => m[1] === me?.userId),
      ...(afterMention !== undefined ? { textAfterMention: afterMention } : {}),
      ...(edit ? { isEdit: true } : {}),
      ...(images.length ? { images } : {}),
      ...(attachments.length ? { attachments } : {}),
      timestampMs: Math.round(Number((edit && event.edited?.ts) || event.ts) * 1000),
      raw,
    };
  }

  async function onMember(event: SlackMemberEvent): Promise<void> {
    if (event.user === me?.userId) {
      const conv = await conversation(event.channel);
      await inbound.dispatch({ type: "member", event: {
        instanceId: ctx.instanceId, platform: PLATFORM, chatId: event.channel, chatType: "group", chatTitle: `#${conv?.name ?? event.channel}`, chatUsername: null,
        kind: event.type === "member_joined_channel" ? "self_added" : "self_removed",
        user: { id: event.user, name: me.name, isBot: true }, timestampMs: Date.now(),
      } });
      return;
    }
    if (event.type === "member_joined_channel" && isBanned(event.channel, event.user)) {
      await api.call("conversations.kick", { channel: event.channel, user: event.user }).catch((err) => ctx.log.warn("slack: banned member could not be removed", { err: errorMessage(err) }));
      return;
    }
    const [member, conv, inviter] = await Promise.all([user(event.user), conversation(event.channel), event.inviter ? user(event.inviter) : Promise.resolve(undefined)]);
    await inbound.dispatch({ type: "member", event: {
      instanceId: ctx.instanceId,
      platform: PLATFORM,
      chatId: event.channel,
      chatType: "group",
      chatTitle: `#${conv?.name ?? event.channel}`,
      chatUsername: null,
      kind: event.type === "member_joined_channel" ? "joined" : "left",
      user: { id: event.user, name: userDisplayName(member, event.user), ...(member?.name ? { username: member.name } : {}), isBot: Boolean(member?.is_bot) },
      ...(event.inviter && event.inviter !== event.user ? { actor: { id: event.inviter, name: userDisplayName(inviter, event.inviter), isBot: Boolean(inviter?.is_bot) } } : {}),
      timestampMs: Date.now(),
    } });
  }

  /** A reaction on a message (not on a file); its id is the message `ts`, as for messages the bot sends. */
  async function onReaction(event: SlackReactionEvent): Promise<void> {
    const item = event.item;
    if (item?.type !== "message" || !item.channel || !item.ts || !event.user || !event.reaction || event.user === me?.userId) return;
    const emoji = reactionList([slackReactionBase(event.reaction)]);
    if (!emoji.length) return;
    const im = item.channel_type === "im" || isDmChannel(item.channel);
    if (im) dmChannels.set(event.user, item.channel);
    const author = await user(event.user);
    const added = event.type === "reaction_added";
    await inbound.dispatch({ type: "reaction", reaction: {
      instanceId: ctx.instanceId,
      platform: PLATFORM,
      chatId: im ? event.user : item.channel,
      chatType: im ? "private" : "group",
      messageId: item.ts,
      user: { id: event.user, name: userDisplayName(author, event.user), ...(author?.name ? { username: author.name } : {}), isBot: Boolean(author?.is_bot), kind: "user" },
      added: added ? emoji : [],
      removed: added ? [] : emoji,
      timestampMs: Math.round(Number(event.event_ts) * 1000) || Date.now(),
    } });
  }

  async function onEventCallback(body: SlackEventCallback): Promise<void> {
    const claimed: string[] = [];
    try {
    if (body.event_id) {
      if (seenEvents.has(body.event_id)) return;
      seenEvents.set(body.event_id, true);
      claimed.push(body.event_id);
    }
    const event = body.event;
    if (event.type === "message" || event.type === "app_mention") {
      const msg = event as SlackMessageEvent;
      // A mention arrives both as `message` and `app_mention`: deliver it once.
      const key = `${msg.channel}:${msg.ts}:${msg.subtype ?? ""}`;
      if (seenEvents.has(key)) return;
      seenEvents.set(key, true);
      claimed.push(key);
      const message = await normalizeMessage(msg);
      if (message) await inbound.dispatch({ type: "message", message });
    } else if (event.type === "member_joined_channel" || event.type === "member_left_channel") {
      await onMember(event as SlackMemberEvent);
    } else if (event.type === "reaction_added" || event.type === "reaction_removed") {
      await onReaction(event as SlackReactionEvent);
    }
    } catch (err) {
      for (const key of claimed) seenEvents.delete(key);
      throw err;
    }
  }

  async function onBlockActions(payload: SlackBlockActions): Promise<void> {
    const action = payload.actions?.[0];
    const channel = payload.channel?.id ?? payload.container?.channel_id;
    if (!action?.value || !channel) return;
    const im = isDmChannel(channel);
    if (im) dmChannels.set(payload.user.id, channel);
    const actionId = payload.trigger_id ?? `${channel}:${action.action_ts ?? Date.now()}`;
    const threadTs = payload.container?.thread_ts ?? payload.message?.thread_ts;
    actions.set(actionId, { channel, user: payload.user.id, ...(threadTs ? { threadTs } : {}) });
    const messageTs = payload.container?.message_ts ?? payload.message?.ts;
    await inbound.dispatch({ type: "action", action: {
      instanceId: ctx.instanceId,
      platform: PLATFORM,
      chatId: im ? payload.user.id : channel,
      chatType: im ? "private" : "group",
      actionId,
      data: action.value,
      ...(messageTs ? { messageId: messageTs } : {}),
      user: { id: payload.user.id, name: payload.user.name ?? payload.user.username ?? payload.user.id, ...(payload.user.username ? { username: payload.user.username } : {}), isBot: false },
      timestampMs: Date.now(),
    } });
  }

  function isBanned(channel: string, userId: string): boolean {
    const until = ctx.storage.get<number>(`ban:${channel}:${userId}`);
    if (until === undefined) return false;
    if (until !== 0 && until < Date.now()) {
      ctx.storage.delete(`ban:${channel}:${userId}`);
      return false;
    }
    return true;
  }

  function blocks(textValue: string, buttons: ButtonRows | undefined): unknown[] | undefined {
    if (!buttons?.length) return undefined;
    const out: unknown[] = [{ type: "section", text: { type: "mrkdwn", text: textValue || " " } }];
    buttons.forEach((row, r) => {
      const elements = row.slice(0, 25).flatMap((b, i): unknown[] => {
        const label = { type: "plain_text", text: b.text.slice(0, 75) || "…", emoji: true };
        if (b.url) return [{ type: "button", text: label, url: b.url, action_id: `tgseek_url_${r}_${i}` }];
        if (b.data !== undefined) return [{ type: "button", text: label, value: b.data.slice(0, 2000), action_id: `tgseek_${r}_${i}` }];
        return [];
      });
      if (elements.length) out.push({ type: "actions", block_id: `tgseek_row_${r}`, elements });
    });
    return out;
  }

  /** Files v2: reserve an upload URL, send the bytes, then share the file into the conversation. Returns the post's ts when Slack reports it, else the file id. */
  async function uploadFile(chatId: string, file: { name: string; bytes: Uint8Array; title?: string; altText?: string }, caption: string | undefined, threadId: string | undefined): Promise<string> {
    const channel = await channelFor(chatId);
    const filename = uploadFilename(file.name);
    const target = await api.call<{ upload_url: string; file_id: string }>("files.getUploadURLExternal", {
      filename, length: file.bytes.byteLength, ...(file.altText ? { alt_txt: file.altText } : {}),
    });
    await api.upload(target.upload_url, file.bytes);
    const done = await api.call<{ files?: SlackFile[] }>("files.completeUploadExternal", {
      files: [{ id: target.file_id, title: file.title || filename }],
      channel_id: channel,
      ...(caption ? { initial_comment: caption } : {}),
      ...(threadId ? { thread_ts: threadId } : {}),
    });
    // Slack shares the file asynchronously; the post's ts is known only when the share already happened.
    const shareTs = (f: SlackFile | undefined) => f?.shares?.public?.[channel]?.[0]?.ts ?? f?.shares?.private?.[channel]?.[0]?.ts;
    let ts = shareTs(done.files?.[0]);
    if (!ts) ts = shareTs((await api.call<{ file: SlackFile }>("files.info", { file: target.file_id }).catch(() => undefined))?.file);
    return ts ?? target.file_id;
  }

  /** The reaction name the bot last set on a message (tgseek keeps one bot reaction per message). */
  const reactions = new TtlMap<string, string>(7 * 86_400_000, 20_000);

  const render = (message: OutboundMessage) => (message.format === "markdown" ? toSlackMrkdwn(message.text) : slackPlain(message.text));

  function rethrow(err: unknown, message: OutboundMessage): never {
    if (err instanceof SlackApiError && message.format !== "plain" && /invalid_blocks|invalid_attachments/.test(err.error)) throw new ChannelFormatError(err.error);
    throw err;
  }

  const statusKey = (channel: string, threadId: string) => `${channel}\0${threadId}`;
  const statusError = (err: unknown) => err instanceof SlackApiError ? err.error : undefined;
  const instanceStatusErrors = new Set(["missing_scope", "not_allowed_token_type", "account_inactive"]);
  const threadStatusErrors = new Set(["method_not_supported_for_channel_type", "not_allowed", "thread_not_found", "channel_not_found", "invalid_arguments"]);

  function rememberStatusFailure(channel: string, threadId: string, err: unknown): void {
    const error = statusError(err);
    if (error && instanceStatusErrors.has(error)) statusUnavailableUntil = Date.now() + STATUS_BACKOFF_MS;
    else if (error && threadStatusErrors.has(error)) unavailableStatusThreads.set(statusKey(channel, threadId), true);
  }

  async function clearThreadStatus(channel: string, threadId: string): Promise<void> {
    const key = statusKey(channel, threadId);
    if (!activeStatuses.has(key)) return;
    activeStatuses.delete(key);
    if (statusUnavailableUntil > Date.now()) return;
    try {
      await api.call("assistant.threads.setStatus", { channel_id: channel, thread_ts: threadId, status: "" }, AbortSignal.timeout(3000));
    } catch (err) {
      rememberStatusFailure(channel, threadId, err);
    }
  }

  async function clearChannelStatuses(channel: string): Promise<void> {
    for (const [key] of activeStatuses.entries()) {
      if (key.startsWith(`${channel}\0`)) await clearThreadStatus(channel, key.slice(channel.length + 1));
    }
  }

  async function sendChatAction(chatId: string, action: ChatAction, threadId?: string) {
    if (!threadId || typeof action !== "string" || !Object.hasOwn(THREAD_STATUS, action)) return;
    // Never open a DM just to show an activity indicator.
    const channel = isUserId(chatId) ? dmChannels.get(chatId) : chatId;
    if (!channel) return;
    const key = statusKey(channel, threadId);
    if (statusUnavailableUntil > Date.now() || unavailableStatusThreads.has(key)) return;
    try {
      await api.call("assistant.threads.setStatus", {
        channel_id: channel, thread_ts: threadId, status: THREAD_STATUS[action],
      }, AbortSignal.timeout(3000));
      activeStatuses.set(key, true);
    } catch (err) {
      rememberStatusFailure(channel, threadId, err);
    }
  }

  const port: ChannelMessagePort = {
    sendChatAction,
    sendTyping: (chatId, threadId) => sendChatAction(chatId, "typing", threadId),
    get identity() {
      return me ? { platform: PLATFORM, id: me.userId, name: me.name } : { platform: PLATFORM, id: ctx.instanceId, name: ctx.name };
    },

    async send(chatId: string, message: OutboundMessage, opts: OutboundOptions = {}) {
      const channel = await channelFor(chatId);
      const textValue = render(message);
      const blockList = blocks(textValue, opts.buttons);
      const preview = await previews.take(chatId, opts.threadId, textValue, opts.draftId);
      if (preview) {
        try {
          await api.call("chat.update", { channel, ts: preview.messageId, text: textValue, blocks: blockList ?? [] });
          if (opts.threadId) await clearThreadStatus(channel, opts.threadId);
          return preview.messageId;
        } catch (err) {
          ctx.log.debug("slack preview adoption failed", { err: errorMessage(err) });
          await api.call("chat.delete", { channel, ts: preview.messageId }).catch(() => undefined);
        }
      }
      try {
        const res = await api.call<{ ts: string; channel: string }>("chat.postMessage", {
          channel,
          text: textValue,
          ...(blockList ? { blocks: blockList } : {}),
          ...(opts.threadId ? { thread_ts: opts.threadId } : {}),
          unfurl_links: false,
          unfurl_media: false,
        });
        if (opts.threadId) await clearThreadStatus(channel, opts.threadId);
        return res.ts;
      } catch (err) {
        rethrow(err, message);
      }
    },

    async edit(chatId, messageId, message, opts = {}) {
      const channel = await channelFor(chatId);
      const textValue = render(message);
      try {
        await api.call("chat.update", {
          channel, ts: messageId, text: textValue,
          ...(opts.buttons !== undefined ? { blocks: blocks(textValue, opts.buttons) ?? [] } : {}),
        });
        await clearChannelStatuses(channel);
      } catch (err) {
        rethrow(err, message);
      }
    },

    async deleteMessage(chatId, messageId) {
      try {
        await api.call("chat.delete", { channel: await channelFor(chatId), ts: messageId });
        return true;
      } catch (err) {
        // Bot tokens may only delete the bot's own messages.
        ctx.log.debug("slack delete failed", { err: errorMessage(err) });
        return false;
      }
    },

    async sendDocument(chatId, file, caption, opts = {}) {
      const id = await uploadFile(chatId, file, caption, opts.threadId);
      if (opts.threadId) await clearThreadStatus(await channelFor(chatId), opts.threadId);
      return id;
    },

    /** Slack shows every upload as a file (images, audio and video preview inline); the caption is the initial comment. */
    async sendMedia(chatId: string, media: OutboundMedia, opts: OutboundOptions = {}): Promise<string> {
      const caption = media.caption?.trim();
      const id = await uploadFile(chatId, {
        name: media.filename,
        title: mediaLabel(media),
        bytes: media.bytes,
        ...(media.kind === "photo" && caption ? { altText: caption.slice(0, 1000).toWellFormed() } : {}),
      }, caption && slackPlain(caption).slice(0, MAX_MESSAGE).toWellFormed(), opts.threadId);
      if (opts.threadId) await clearThreadStatus(await channelFor(chatId), opts.threadId);
      return id;
    },

    async react(chatId: string, messageId: string, emoji: string | null): Promise<void> {
      const channel = await channelFor(chatId);
      const name = emoji?.trim() ? slackReactionName(emoji.trim()) : null;
      const key = `${channel}:${messageId}`;
      const previous = reactions.get(key);
      if (name && previous === name) return;
      let stale = previous ? [previous] : [];
      if (!previous && !name && me) {
        const res = await api.call<{ message?: { reactions?: Array<{ name: string; users?: string[] }> } }>("reactions.get", { channel, timestamp: messageId, full: true });
        stale = (res.message?.reactions ?? []).filter((r) => r.users?.includes(me!.userId)).map((r) => r.name);
      }
      for (const old of stale) {
        await api.call("reactions.remove", { channel, timestamp: messageId, name: old }).catch((err) => ctx.log.debug("slack reaction removal failed", { err: errorMessage(err) }));
      }
      if (name) {
        await api.call("reactions.add", { channel, timestamp: messageId, name }).catch((err) => {
          if (!(err instanceof SlackApiError && err.error === "already_reacted")) throw err;
        });
        reactions.set(key, name);
      } else {
        reactions.delete(key);
      }
    },

    messageLink(chat: ChannelChatInfo, messageId: string) {
      const channel = chat.chatType === "private" ? dmChannels.get(chat.chatId) : chat.chatId;
      return channel ? `https://slack.com/archives/${channel}/p${messageId.replace(".", "")}` : null;
    },

    directory: {
      async lookupChat(query) {
        const id = query.replace(/^#/, "");
        const conv = await conversation(id);
        if (!conv) return null;
        return { chatId: conv.is_im && conv.user ? conv.user : conv.id, chatType: conv.is_im ? "private" : "group", title: conv.name ? `#${conv.name}` : conv.id };
      },
      async getMember(chatId, userId) {
        const found = await user(userId);
        if (!found) return null;
        let status: ChannelMember["status"] = found.deleted ? "left" : found.is_owner || found.is_primary_owner ? "owner" : found.is_admin ? "admin" : "member";
        if (status === "member" && isMuted(chatId, userId)) status = "restricted";
        if (status === "member" && !isUserId(chatId) && isBanned(chatId, userId)) status = "banned";
        return { id: userId, name: userDisplayName(found, userId), ...(found.name ? { username: found.name } : {}), isBot: Boolean(found.is_bot), status };
      },
      async listAdministrators() {
        const out: ChannelMember[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < 20; page++) {
          const res = await api.call<{ members: SlackUser[]; response_metadata?: { next_cursor?: string } }>("users.list", { limit: 200, ...(cursor ? { cursor } : {}) });
          for (const member of res.members) {
            users.set(member.id, member);
            if (!member.deleted && (member.is_admin || member.is_owner || member.is_primary_owner)) {
              out.push({ id: member.id, name: userDisplayName(member, member.id), ...(member.name ? { username: member.name } : {}), isBot: Boolean(member.is_bot), status: member.is_owner || member.is_primary_owner ? "owner" : "admin" });
            }
          }
          cursor = res.response_metadata?.next_cursor || undefined;
          if (!cursor) return out;
        }
        throw new Error("Slack administrator list is incomplete");
      },
    },
  };

  const modPort: SlackModeration = {
    async mute(chatId, userId, untilMs) {
      // Slack cannot mute: tgseek ignores the member's messages until they are unmuted (or the time runs out).
      softMuted.set(`${chatId}:${userId}`, untilMs ?? Number.MAX_SAFE_INTEGER);
    },
    async unmute(chatId, userId) {
      softMuted.delete(`${chatId}:${userId}`);
    },
    async ban(chatId, userId, opts = {}) {
      await api.call("conversations.kick", { channel: chatId, user: userId }).catch((err) => {
        if (!(err instanceof SlackApiError && err.error === "not_in_channel")) throw err;
      });
      ctx.storage.set(`ban:${chatId}:${userId}`, opts.untilMs ?? 0);
    },
    async unban(chatId, userId) {
      ctx.storage.delete(`ban:${chatId}:${userId}`);
    },
    async kick(chatId, userId) {
      await api.call("conversations.kick", { channel: chatId, user: userId });
      softMuted.delete(`${chatId}:${userId}`);
    },
    async pin(chatId, messageId) {
      await api.call("pins.add", { channel: await channelFor(chatId), timestamp: messageId });
    },
    async unpin(chatId, messageId) {
      await api.call("pins.remove", { channel: await channelFor(chatId), timestamp: messageId });
    },
  };

  /** Socket Mode: open a connection URL, ack every envelope, reconnect on `disconnect`. */
  async function socketLoop(signal: AbortSignal, first: { resolve(): void; reject(err: Error): void }): Promise<void> {
    const retry = new ReconnectBackoff();
    let settled = false;
    while (!signal.aborted) {
      let connectedAt: number | undefined;
      try {
        const { url } = await appApi!.call<{ url: string }>("apps.connections.open", {}, signal);
        signal.throwIfAborted();
        const ws = deps.connect ? deps.connect(url) : openSocket(url, {
          hosts: ["*.slack.com"], proxyMode: ctx.proxyMode, ws: (ctx as { ws?: ChannelWebSocketLike }).ws,
        });
        socket = ws;
        ws.addEventListener("message", (ev) => {
          if (socket === ws) void onSocketMessage(ws, socketText((ev as MessageEvent).data));
        });
        await socketOpened(ws, signal);
        connectedAt = Date.now();
        ctx.reportStatus({ state: "connected", transport: "socket", account: me?.name });
        if (!settled) { settled = true; first.resolve(); }
        await socketClosed(ws, signal);
        socket = undefined;
      } catch (err) {
        if (signal.aborted) break;
        ctx.log.warn("slack socket mode connection failed", { err: errorMessage(err) });
        if (!settled) { settled = true; first.reject(err instanceof Error ? err : new Error(String(err))); return; }
      }
      if (signal.aborted) break;
      ctx.reportStatus({ state: "reconnecting", transport: "socket" });
      await sleep(retry.next(connectedAt, Date.now(), 30_000), signal).catch(() => undefined);
    }
  }

  async function onSocketMessage(ws: WebSocket, raw: string): Promise<void> {
    let envelope: { type?: string; envelope_id?: string; payload?: unknown; reason?: string };
    try {
      envelope = JSON.parse(raw) as typeof envelope;
    } catch {
      return;
    }
    if (envelope.envelope_id) ws.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
    switch (envelope.type) {
      case "disconnect":
        ws.close(1000, envelope.reason ?? "disconnect");
        return;
      case "events_api":
        await onEventCallback(envelope.payload as SlackEventCallback).catch((err) => ctx.log.warn("slack event failed", { err: errorMessage(err) }));
        return;
      case "interactive": {
        const payload = envelope.payload as SlackBlockActions;
        if (payload?.type === "block_actions") await onBlockActions(payload).catch((err) => ctx.log.warn("slack action failed", { err: errorMessage(err) }));
        return;
      }
      default:
        return;
    }
  }

  const adapter: ChannelAdapter = {
    port,
    modPort,
    tools: createSlackTools({ instanceId: ctx.instanceId, api, forgetConversation: (id) => conversations.delete(id) }),
    interactionPort: {
      async answerAction(actionId, textValue) {
        const action = actions.get(actionId);
        if (!action || !textValue) return;
        await api.call("chat.postEphemeral", { channel: action.channel, user: action.user, text: slackPlain(textValue), ...(action.threadTs ? { thread_ts: action.threadTs } : {}) });
      },
    },
    ...(config.streaming ? {
      streamPort: {
        async sendDraft(chatId: string, draftId: number, message: OutboundMessage, opts: { threadId?: string; signal?: AbortSignal } = {}) {
          const body = `${render(message).slice(0, MAX_MESSAGE - 2)} ▌`;
          if (await previews.update(chatId, opts.threadId, draftId, body, opts.signal,
            async (id) => api.call("chat.update", { channel: await channelFor(chatId), ts: id, text: body }, opts.signal),
            (err) => ctx.log.debug("slack preview update failed", { err: errorMessage(err) }),
          )) return true;
          const channel = await channelFor(chatId);
          const res = await api.call<{ ts: string; channel: string }>("chat.postMessage", {
            channel, text: body, unfurl_links: false, unfurl_media: false, ...(opts.threadId ? { thread_ts: opts.threadId } : {}),
          }, opts.signal);
          previews.put(chatId, opts.threadId, { messageId: res.ts, draftId, lastEditAt: Date.now(), lastText: body });
          return true;
        },
      },
    } : {}),

    isRunning: () => running,

    async start(sink) {
      ctx.signal.throwIfAborted();
      inbound.attach(sink);
      stopper = new AbortController();
      const signal = AbortSignal.any([stopper.signal, ctx.signal]);
      const auth = await abortable(api.call<{ user_id: string; bot_id?: string; user?: string; team?: string }>("auth.test", {}, signal), signal);
      me = { userId: auth.user_id, ...(auth.bot_id ? { botId: auth.bot_id } : {}), name: auth.user ?? "tgseek", ...(auth.team ? { team: auth.team } : {}) };
      signal.throwIfAborted();
      if (config.mode === "socket") {
        const first = Promise.withResolvers<void>();
        loop = socketLoop(signal, first);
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
        ctx.reportStatus({ state: "connected", transport: "events", account: me.name });
      }
      running = true;
    },

    async stop() {
      running = false;
      previews.clear();
      dmChannels.clear(); softMuted.clear(); seenEvents.clear();
      stopper?.abort(new Error("instance stopped"));
      try { socket?.close(1000, "instance stopped"); } catch { /* ignore */ }
      await loop?.catch(() => undefined);
      loop = undefined;
      inbound.detach();
    },

    async handleWebhook(req) {
      if (config.mode !== "events" || !signingSecret) return text("this instance uses Socket Mode", 404);
      if (req.method !== "POST") return text("method not allowed", 405);
      const raw = await req.text();
      const ok = await verifySlackSignature(signingSecret, req.headers.get("x-slack-request-timestamp") ?? "", raw, req.headers.get("x-slack-signature") ?? "");
      if (!ok) return text("invalid signature", 401);
      const type = req.headers.get("content-type") ?? "";
      if (type.includes("application/x-www-form-urlencoded")) {
        const payloadText = new URLSearchParams(raw).get("payload");
        if (!payloadText) return text("missing payload", 400);
        let payload: SlackBlockActions;
        try { payload = JSON.parse(payloadText) as SlackBlockActions; } catch { return text("invalid payload", 400); }
        if (payload.type === "block_actions") void onBlockActions(payload).catch((err) => ctx.log.warn("slack action failed", { err: errorMessage(err) }));
        return new Response(null, { status: 200 });
      }
      let body: SlackEventCallback | { type: "url_verification"; challenge: string };
      try { body = JSON.parse(raw) as typeof body; } catch { return text("invalid JSON", 400); }
      if (body.type === "url_verification") return json({ challenge: body.challenge });
      if (body.type === "event_callback") {
        if (!running) return text("not ready", 503);
        void onEventCallback(body).catch((err) => ctx.log.warn("slack event failed", { err: errorMessage(err) }));
      }
      return new Response(null, { status: 200 });
    },
  };
  return adapter;
}

export const slackDriver = defineChannelDriver<SlackConfig>({
  platform: PLATFORM,
  name: "Slack",
  description: "Slack app: Socket Mode or Events API, streaming updates, Block Kit buttons, join verification, moderation, files, reactions, threads and native tools.",
  capabilities: CAPABILITIES,
  instanceConfigSchema: SlackConfig,
  createInstance: (ctx) => createSlackInstance(ctx),
});

export default definePlugin({
  id: "channel-slack",
  name: "Slack",
  description: "Connect Slack apps to tgseek: Socket Mode or Events API, streaming updates, Slack AI assistant thread status via assistant.threads.setStatus when the bot has the optional assistant:write scope, Block Kit buttons, join verification, moderation, files, reactions and Slack-native tools.",
  names: { "zh-CN": "Slack 通道" },
  descriptions: { "zh-CN": "通过 Socket Mode 或 Events API 接入 Slack 应用，支持流式回复；机器人拥有可选的 assistant:write 权限范围时，通过 assistant.threads.setStatus 显示 Slack AI 助手线程状态；支持 Block Kit 按钮、入群验证、文件和话题。" },
  version: "2.2.5",
  risk: "elevated",
  category: "channel",
  permissions: {
    channel: [PLATFORM],
    network: ["slack.com", "*.slack.com"],
    secrets: ["slack_bot_token", "slack_app_token", "slack_signing_secret"],
    storage: ["plugin"],
    tools: [...SLACK_TOOL_NAMES],
  },
  setup(api) {
    api.channel(slackDriver);
  },
});
