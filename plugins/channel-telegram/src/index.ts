/**
 * Telegram channel for tgseek: long polling or webhook, streaming drafts,
 * inline keyboards, join verification, moderation, rich media, reactions,
 * polls, inbound files, forum topics, the bot's command menu and
 * Telegram-native tools.
 *
 * One instance is one bot account. Its token is a vault secret released to
 * `channel:<instanceId>`; the instance settings only name it.
 */
import {
  ChannelFormatError,
  defineChannelDriver,
  definePlugin,
  z,
  type ButtonRows,
  type ChannelAdapter,
  type ChannelChatInfo,
  type ChannelCommand,
  type ChannelDirectory,
  type ChannelInstanceContext,
  type ChannelMember,
  type ChannelMessagePort,
  type ChannelModeration,
  type ChatAction,
  type InboundAttachment,
  type InboundImage,
  type OutboundMedia,
  type OutboundMessage,
  type OutboundOptions,
  type OutboundPoll,
} from "@tgseek/sdk";
import { backoffMs, errorMessage, hmacHex, Inbound, readCapped, safeEqual, sleep, text, TtlMap } from "../../../lib/common.ts";
import {
  MEDIA_METHODS,
  PERMISSION_KEYS,
  TelegramApi,
  TelegramApiError,
  UPDATE_TYPES,
  type TgChatFull,
  type TgChatMember,
  type TgChatPermissions,
  type TgMessage,
  type TgUpdate,
  type TgUser,
  type TgUserProfilePhotos,
} from "./api.ts";
import { chatTitle, chatTypeOf, normalizeUpdate, userName, type AttachmentMeta, type NormalizeContext } from "./normalize.ts";
import { createTelegramTools, TELEGRAM_TOOL_NAMES } from "./tools.ts";

export { TELEGRAM_TOOL_NAMES } from "./tools.ts";

export const PLATFORM = "telegram";
const CHANNEL_VERSION = "2.9.1";
const TELEGRAM_ACTIONS: Record<ChatAction, string> = {
  typing: "typing",
  upload_photo: "upload_photo",
  upload_audio: "upload_voice",
  upload_video: "upload_video",
  record_voice: "record_voice",
  upload_document: "upload_document",
};
/** Telegram's limit is 4096 UTF-16 units of text after entity parsing. */
export const MAX_MESSAGE = 4096;
const MAX_CALLBACK_BYTES = 64;
/** `getFile` serves files up to 20 MB; inbound images and attachments are read into memory up to this cap. */
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
/** How long a lookup of a group's linked channel may take, and how soon a failed or doubtful one is asked again. */
const LINKED_LOOKUP_MS = 5_000;
const LINKED_RECHECK_MS = 60_000;
/** `sendPhoto` uploads at most 10 MB; larger images go out as documents. */
const MAX_PHOTO_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_CAPTION = 1024;
const DRAFT_INTERVAL_MS = 250;
/** Reported with the status while `getMe` says the bot cannot read all group messages. */
const GROUP_PRIVACY_PROBLEM = {
  code: "group_privacy",
  message:
    "Group privacy mode is on: in groups the bot only gets messages that mention it, reply to it or are commands, so follow-ups, wake keywords and digests miss the rest. Turn it off in @BotFather (/setprivacy, Disable) and add the bot to its groups again, or make it an admin there.",
};
/** Avatars above this size fall back to a smaller variant. */
const MAX_AVATAR_BYTES = 5 * 1024 * 1024;

export const TelegramConfig = z.object({
  tokenSecret: z.string().min(1).max(64).describe("Vault secret (kind telegram_bot_token) that holds the bot token"),
  mode: z.enum(["polling", "webhook"]).default("polling").describe("polling: getUpdates long polling; webhook: Telegram calls the console URL"),
  publicUrl: z.string().regex(/^https:\/\/[^\s/?#]+(?::\d+)?(?:\/[^\s?#]*)?$/, "an https:// URL").optional()
    .describe("Public HTTPS origin that reaches the console listener (webhook mode)"),
  webhookSecret: z.string().min(1).max(64).optional()
    .describe("Vault secret for X-Telegram-Bot-Api-Secret-Token; derived from the bot token when empty"),
  streaming: z.boolean().default(true).describe("Stream replies with sendMessageDraft where Telegram allows it"),
  draftStopButton: z.boolean().default(false)
    .describe("Show a stop button under streamed drafts (can_stop); a press stops further previews, the final reply is still sent"),
  draftKeepOnStop: z.boolean().default(true).describe("Keep the partial draft visible for a moment after the stop button is pressed (keep_on_stop)"),
  unpinChannelPosts: z.boolean().default(false)
    .describe("Unpin the posts of a linked channel that Telegram pins in its discussion group by itself (the bot needs the right to pin messages there)"),
  dropPendingUpdates: z.boolean().default(false),
  pollTimeoutSec: z.number().int().min(1).max(50).default(30),
});
export type TelegramConfig = z.output<typeof TelegramConfig>;

export const CAPABILITIES = {
  richFormat: "html",
  maxMessageLength: MAX_MESSAGE,
  supportsThreads: true,
  supportsEdit: true,
  supportsDelete: true,
  supportsFiles: true,
  supportsTyping: true,
  supportsButtons: true,
  supportsModeration: true,
} as const;

/** Moderation extended with pinning. */
export interface TelegramModeration extends ChannelModeration {
  pin(chatId: string, messageId: string, silent?: boolean): Promise<void>;
  unpin(chatId: string, messageId?: string): Promise<void>;
  unpinAll(chatId: string): Promise<void>;
}

/** Numeric ids travel as numbers, `@channel` handles as strings. */
export function tgChatId(chatId: string): number | string {
  return /^-?\d{1,20}$/.test(chatId) ? Number(chatId) : chatId;
}

function tgNumber(value: string, what: string): number {
  if (!/^-?\d{1,20}$/.test(value)) throw new Error(`invalid Telegram ${what}: ${value}`);
  return Number(value);
}

const IMAGE_EXT = /\.(?:jpe?g|png|webp)$/i;

/** A user's public profile (mirrors the core's `ChannelUserProfile`). */
/** Telegram's command menu limits (`setMyCommands`). */
export const MAX_COMMANDS = 100;
const COMMAND_RE = /^[a-z0-9_]{1,32}$/;
const MAX_COMMAND_DESCRIPTION = 256;

/**
 * The commands as `setMyCommands` takes them: a name of 1–32 lower-case
 * letters, digits and underscores, a description of 1–256 characters (longer
 * ones are shortened), at most 100 entries. A command that does not fit is
 * left out instead of failing the whole menu; the first of two equal names wins.
 */
export function telegramCommands(commands: readonly ChannelCommand[]): Array<{ command: string; description: string }> {
  const menu: Array<{ command: string; description: string }> = [];
  const seen = new Set<string>();
  for (const entry of commands) {
    if (menu.length >= MAX_COMMANDS) break;
    const name = typeof entry?.name === "string" ? entry.name.trim().replace(/^\//, "") : "";
    let description = typeof entry?.description === "string" ? entry.description.replace(/\s+/g, " ").trim() : "";
    if (!COMMAND_RE.test(name) || seen.has(name) || !description) continue;
    if (description.length > MAX_COMMAND_DESCRIPTION) {
      description = description.slice(0, MAX_COMMAND_DESCRIPTION - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
    }
    seen.add(name);
    menu.push({ command: name, description });
  }
  return menu;
}

export interface ChannelUserProfile {
  userId: string;
  displayName?: string;
  username?: string;
  bio?: string;
  avatar?: InboundImage;
}

/** `ChannelDirectory` plus the profile lookup newer cores call. */
export interface TelegramDirectory extends ChannelDirectory {
  getUserProfile(userId: string, signal?: AbortSignal): Promise<ChannelUserProfile | null>;
}

/** The largest variant of a profile photo that stays within `MAX_AVATAR_BYTES` (sizes come smallest first). */
export function pickAvatar<T extends { file_size?: number }>(sizes: readonly T[]): T | undefined {
  for (let i = sizes.length - 1; i >= 0; i--) {
    const size = sizes[i]!;
    if (size.file_size === undefined || size.file_size <= MAX_AVATAR_BYTES) return size;
  }
  return sizes[0];
}

export function createTelegramInstance(ctx: ChannelInstanceContext<TelegramConfig>): ChannelAdapter {
  const config = ctx.config;
  if (config.mode === "webhook" && !config.publicUrl) throw new Error("webhook mode needs publicUrl (the public https:// origin of the console)");
  const token = ctx.secrets.resolve(config.tokenSecret);
  const api = new TelegramApi(ctx.http, token);
  const botIdFromToken = /^(\d+):/.exec(token)?.[1];
  const inbound = new Inbound(ctx);
  const aliases = new TtlMap<string, string>(7 * 86_400_000, 20_000);
  const seenUpdates = new TtlMap<number, true>(10 * 60_000, 10_000);
  const draftUnsupported = new TtlMap<string, true>(15 * 60_000);
  /**
   * The linked channel of each group (`""` for none; null while a failed lookup rests), from `getChat`, asked when
   * someone posts as another chat, with when it was learned.
   */
  const linkedChats = new TtlMap<string, { id: string | null; at: number }>(10 * 60_000, 2_000);
  /** Discussion groups where unpinning a channel post failed, so the warning is logged once. */
  const unpinFailed = new TtlMap<string, true>(86_400_000, 2_000);
  /** Drafts whose stop button the user pressed (`chatId:draftId`): no further previews. */
  const stoppedDrafts = new TtlMap<string, true>(10 * 60_000, 2_000);
  const lastDraftAt = new Map<string, number>();
  let me: TgUser | undefined;
  let running = false;
  let loop: Promise<void> | undefined;
  let stopper: AbortController | undefined;
  let webhookSecret: string | undefined;
  let aliasSeq = 0;

  const normalizeCtx = (): NormalizeContext => ({
    instanceId: ctx.instanceId,
    me: { id: me?.id ?? Number(botIdFromToken ?? 0), ...(me?.username ? { username: me.username } : {}) },
    image: (fileId, mime, size) => imageLoader(fileId, mime, size),
    file: (fileId, meta) => attachmentLoader(fileId, meta),
    resolveData: (data) => (data.startsWith("x:") ? aliases.get(data) : undefined),
    linkedChat: (chatId) => linkedChats.get(chatId)?.id ?? undefined,
  });

  /** Lookups of a linked channel under way, so updates that arrive together ask once. */
  const linkedLookups = new Map<string, Promise<void>>();

  /**
   * Looks up a group's linked channel at most every ten minutes, or again after a minute when a chat that is not the
   * one remembered posts (the group may have changed its linked channel). Bounded to five seconds without retrying
   * a rate limit, so polling is never held up for long; a failed lookup rests for a minute, and the sender then
   * counts as linked.
   */
  function learnLinkedChat(chatId: number, senderChatId: number): Promise<void> {
    const key = String(chatId);
    const known = linkedChats.get(key);
    if (known && (known.id === null || known.id === String(senderChatId) || Date.now() - known.at < LINKED_RECHECK_MS)) return Promise.resolve();
    let pending = linkedLookups.get(key);
    if (!pending) {
      pending = (async () => {
        try {
          const chat = await api.call<TgChatFull>("getChat", { chat_id: chatId }, { signal: AbortSignal.timeout(LINKED_LOOKUP_MS), maxRetryAfterSec: 0 });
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

  /** Downloads a file into memory through `getFile` (never to disk), capped at 20 MiB. */
  async function loadFile(fileId: string, size: number | undefined, signal?: AbortSignal): Promise<Uint8Array> {
    if (size !== undefined && size > MAX_DOWNLOAD_BYTES) throw new Error("Telegram bots can only download files up to 20 MB");
    const timeout = AbortSignal.timeout(30_000);
    const operationSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const file = await api.call<{ file_path?: string; file_size?: number }>("getFile", { file_id: fileId }, { signal: operationSignal });
    if (!file.file_path) throw new Error("Telegram did not return a file path (file larger than 20 MB?)");
    const res = await api.download(file.file_path, operationSignal);
    if (!res.ok) throw new Error(`Telegram file download failed (HTTP ${res.status})`);
    return readCapped(res, MAX_DOWNLOAD_BYTES);
  }

  function imageLoader(fileId: string, mime: string, size?: number): InboundImage {
    return { mime, ...(size ? { size } : {}), load: (signal) => loadFile(fileId, size, signal) };
  }

  function attachmentLoader(fileId: string, meta: AttachmentMeta): InboundAttachment {
    return { ...meta, load: (signal) => loadFile(fileId, meta.size, signal) };
  }

  /** callback_data is limited to 64 bytes; longer data travels as a short alias. */
  function callbackData(data: string): string {
    if (new TextEncoder().encode(data).byteLength <= MAX_CALLBACK_BYTES) return data;
    const alias = `x:${(++aliasSeq).toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    aliases.set(alias, data);
    return alias;
  }

  function keyboard(buttons: ButtonRows | undefined): { inline_keyboard: unknown[][] } | undefined {
    if (buttons === undefined) return undefined;
    return {
      inline_keyboard: buttons
        .map((row) => row.flatMap((b): unknown[] => (b.url ? [{ text: b.text, url: b.url }] : b.data !== undefined ? [{ text: b.text, callback_data: callbackData(b.data) }] : [])))
        .filter((row) => row.length > 0),
    };
  }

  const parseMode = (message: OutboundMessage) => (message.format === "html" ? { parse_mode: "HTML" } : {});

  /** Thread, reply, silence and buttons of an outbound message, as Bot API parameters. */
  function deliveryParams(opts: OutboundOptions): Record<string, unknown> {
    return {
      ...(opts.threadId ? { message_thread_id: tgNumber(opts.threadId, "thread id") } : {}),
      ...(opts.replyTo ? { reply_parameters: { message_id: tgNumber(opts.replyTo, "message id"), allow_sending_without_reply: true } } : {}),
      ...(opts.silent ? { disable_notification: true } : {}),
      ...(opts.buttons?.length ? { reply_markup: keyboard(opts.buttons) } : {}),
    };
  }

  /** Sends into a topic, retrying in the main conversation when the topic is gone. */
  async function sendInThread<T>(method: string, build: (withThread: boolean) => Record<string, unknown> | FormData, hasThread: boolean): Promise<T> {
    try {
      return await api.call<T>(method, build(true));
    } catch (err) {
      if (hasThread && err instanceof TelegramApiError && err.isThreadNotFound) return api.call<T>(method, build(false));
      throw err;
    }
  }

  function validTelegramThumbnail(bytes: Uint8Array): boolean {
    if (bytes.byteLength > 200 * 1024 || bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return false;
    const sof = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
    let offset = 2;
    while (offset < bytes.length) {
      if (bytes[offset++] !== 0xff) return false;
      while (offset < bytes.length && bytes[offset] === 0xff) offset++;
      if (offset >= bytes.length) return false;
      const marker = bytes[offset++]!;
      if (sof.has(marker)) {
        if (offset + 7 > bytes.length) return false;
        const length = (bytes[offset]! << 8) | bytes[offset + 1]!;
        if (length < 7 || offset + length > bytes.length) return false;
        const height = (bytes[offset + 3]! << 8) | bytes[offset + 4]!;
        const width = (bytes[offset + 5]! << 8) | bytes[offset + 6]!;
        return width > 0 && height > 0 && width <= 320 && height <= 320;
      }
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue;
      if (offset + 2 > bytes.length) return false;
      const length = (bytes[offset]! << 8) | bytes[offset + 1]!;
      if (length < 2 || offset + length > bytes.length) return false;
      offset += length;
    }
    return false;
  }

  /** One multipart upload of `media` as `kind`. */
  function mediaForm(chatId: string, media: OutboundMedia, kind: OutboundMedia["kind"], opts: OutboundOptions, withThread: boolean): FormData {
    const { field } = MEDIA_METHODS[kind];
    const form = new FormData();
    form.set("chat_id", String(tgChatId(chatId)));
    form.set(field, new Blob([media.bytes as BlobPart], media.mime ? { type: media.mime } : {}), media.filename || field);
    if (kind === "audio") {
      if (media.title) form.set("title", media.title);
      if (media.performer) form.set("performer", media.performer);
    }
    const { thumbnail } = media;
    if (thumbnail && (kind === "audio" || kind === "video" || kind === "animation" || kind === "document")) {
      if (validTelegramThumbnail(thumbnail)) form.set("thumbnail", new Blob([thumbnail as BlobPart], { type: "image/jpeg" }), "thumb.jpg");
    }
    // Captions are plain text; escaped so the HTML parse mode shows them verbatim. Stickers have none.
    const caption = kind === "sticker" ? "" : (media.caption ?? "").slice(0, MAX_CAPTION);
    if (caption) {
      form.set("caption", escapeHtml(caption));
      form.set("parse_mode", "HTML");
    }
    if (media.durationSec !== undefined && (kind === "voice" || kind === "audio" || kind === "video" || kind === "animation")) {
      form.set("duration", String(Math.max(0, Math.round(media.durationSec))));
    }
    if (kind === "video" || kind === "animation") {
      if (media.width) form.set("width", String(Math.round(media.width)));
      if (media.height) form.set("height", String(Math.round(media.height)));
    }
    for (const [key, value] of Object.entries(deliveryParams(withThread ? opts : { ...opts, threadId: undefined }))) {
      form.set(key, typeof value === "string" ? value : JSON.stringify(value));
    }
    return form;
  }

  /** Rethrows a markup rejection as `ChannelFormatError` so the core retries as plain text. */
  function rethrow(err: unknown, message: OutboundMessage): never {
    if (err instanceof TelegramApiError && err.isParseError && message.format !== "plain") throw new ChannelFormatError(err.description);
    throw err;
  }

  async function handleUpdate(update: TgUpdate, signal?: AbortSignal): Promise<void> {
    if (seenUpdates.has(update.update_id)) return;
    seenUpdates.set(update.update_id, true);
    try {
      await processUpdate(update, signal);
    } catch (err) {
      seenUpdates.delete(update.update_id);
      throw err;
    }
  }

  async function processUpdate(update: TgUpdate, signal?: AbortSignal): Promise<void> {
    const stopped = update.stopped_message_generation;
    if (stopped) {
      if (stopped.chat && typeof stopped.draft_id === "number") {
        stoppedDrafts.set(`${stopped.chat.id}:${stopped.draft_id}`, true);
        ctx.log.debug("telegram draft stopped by the user", { chatId: String(stopped.chat.id), draftId: stopped.draft_id });
      }
      return;
    }
    // A linked channel's post arrives in its discussion group pinned by Telegram: taken down at once, without a model.
    const posted = update.message;
    if (config.unpinChannelPosts && posted?.is_automatic_forward) {
      const chatId = String(posted.chat.id);
      try {
        await api.call("unpinChatMessage", { chat_id: posted.chat.id, message_id: posted.message_id });
        unpinFailed.delete(chatId);
      } catch (err) {
        // Most often the bot may not pin there: said once per group, not for every post.
        if (!unpinFailed.has(chatId)) ctx.log.warn("telegram could not unpin a channel post in its discussion group", { chatId, err: err instanceof Error ? err.message : String(err) });
        unpinFailed.set(chatId, true);
      }
    }
    // A message sent as another chat: whether that chat is the group's linked channel needs the group's own record.
    signal?.throwIfAborted();
    const sent = update.message ?? update.edited_message;
    if (sent?.sender_chat && sent.sender_chat.id !== sent.chat.id && sent.chat.type !== "channel" && sent.chat.type !== "private" && !sent.is_automatic_forward) {
      await learnLinkedChat(sent.chat.id, sent.sender_chat.id);
    }
    signal?.throwIfAborted();
    const events = normalizeUpdate(update, normalizeCtx());
    if (update.callback_query && !events.length) {
      await api.call("answerCallbackQuery", { callback_query_id: update.callback_query.id }).catch(() => undefined);
    }
    for (const event of events) {
      signal?.throwIfAborted();
      await inbound.dispatch(event);
    }
  }

  /** What start() reported: said again when polling works after a failure, so the status does not stay "reconnecting". */
  let connected: Record<string, unknown> | undefined;

  async function pollLoop(signal: AbortSignal): Promise<void> {
    let offset = ctx.storage.get<number>("offset");
    let failures = 0;
    let skippedStatus: Record<string, unknown> | undefined;
    let rejected: { id: number; attempts: number } | undefined;
    while (!signal.aborted) {
      try {
        const updates = await api.call<TgUpdate[]>("getUpdates", {
          ...(offset !== undefined ? { offset } : {}),
          timeout: config.pollTimeoutSec,
          allowed_updates: UPDATE_TYPES,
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
              if (signal.aborted || (err instanceof Error && err.name === "AbortError")) {
                rejected = undefined;
                throw err;
              }
              if (rejected?.id !== update.update_id) rejected = { id: update.update_id, attempts: 0 };
              if (++rejected.attempts < 3) throw err;
              ctx.log.error("telegram skipped update after repeated delivery failures", { updateId: update.update_id, err: errorMessage(err) });
              const problem = { code: "update_skipped", message: `Skipped update ${update.update_id} after three delivery failures. Check the channel logs.` };
              skippedStatus = { ...connected, problems: [...(me?.can_read_all_group_messages === false ? [GROUP_PRIVACY_PROBLEM] : []), problem] };
              ctx.reportStatus(skippedStatus);
              failures = 0;
            }
            rejected = undefined;
            next = update.update_id + 1;
            if (signal.aborted) break;
          }
        } finally {
          if (next !== undefined && next !== offset) {
            ctx.storage.set("offset", next);
            offset = next;
          }
        }
        if (failures > 0 && connected && !signal.aborted) ctx.reportStatus(skippedStatus ?? connected);
        failures = 0;
      } catch (err) {
        if (signal.aborted) return;
        failures++;
        const conflict = err instanceof TelegramApiError && err.code === 409;
        ctx.log.warn("telegram polling failed", { err: errorMessage(err), failures });
        ctx.reportStatus({ state: "reconnecting", mode: "polling", error: errorMessage(err).slice(0, 200) });
        if (conflict) await api.call("deleteWebhook", { drop_pending_updates: false }, { signal }).catch(() => undefined);
        const retryAfter = err instanceof TelegramApiError && err.retryAfter ? err.retryAfter * 1000 : 0;
        await sleep(Math.max(retryAfter, backoffMs(failures, 30_000)), signal).catch(() => undefined);
      }
    }
  }

  const directory: TelegramDirectory = {
    async lookupChat(query) {
      try {
        const chat = await api.call<TgChatFull>("getChat", { chat_id: tgChatId(query.startsWith("@") || /^-?\d+$/.test(query) ? query : `@${query}`) });
        return { chatId: String(chat.id), chatType: chatTypeOf(chat), title: chatTitle(chat), ...(chat.username ? { username: chat.username } : {}) };
      } catch {
        return null;
      }
    },
    async getMember(chatId, userId, signal) {
      try {
        return memberOf(await api.call<TgChatMember>("getChatMember", { chat_id: tgChatId(chatId), user_id: tgNumber(userId, "user id") }, { signal }));
      } catch (err) {
        if (err instanceof TelegramApiError && err.code === 400) return null;
        throw err;
      }
    },
    async listAdministrators(chatId) {
      return (await api.call<TgChatMember[]>("getChatAdministrators", { chat_id: tgChatId(chatId) })).map(memberOf);
    },
    /**
     * Name, username, bio and avatar of a user. Best effort: `getChat` fails
     * for users the bot has never met, `getUserProfilePhotos` for hidden
     * avatars; null when neither tells anything. The avatar downloads lazily
     * through `getFile`, so the bot token never leaves this module.
     */
    async getUserProfile(userId, signal) {
      const id = tgNumber(userId, "user id");
      let chat: TgChatFull | undefined;
      try {
        chat = await api.call<TgChatFull>("getChat", { chat_id: id }, { signal });
      } catch (err) {
        if (signal?.aborted) throw err;
        ctx.log.debug("telegram getChat for profile failed", { err: errorMessage(err) });
      }
      let avatar: InboundImage | undefined;
      try {
        const photos = await api.call<TgUserProfilePhotos>("getUserProfilePhotos", { user_id: id, limit: 1 }, { signal });
        const photo = pickAvatar(photos.photos?.[0] ?? []);
        if (photo?.file_id) avatar = imageLoader(photo.file_id, "image/jpeg", photo.file_size);
      } catch (err) {
        if (signal?.aborted) throw err;
        ctx.log.debug("telegram getUserProfilePhotos failed", { err: errorMessage(err) });
      }
      if (!chat && !avatar) return null;
      const displayName = chat ? [chat.first_name, chat.last_name].filter(Boolean).join(" ").trim() || chat.title : undefined;
      return {
        userId,
        ...(displayName ? { displayName } : {}),
        ...(chat?.username ? { username: chat.username } : {}),
        ...(chat?.bio ? { bio: chat.bio } : {}),
        ...(avatar ? { avatar } : {}),
      };
    },
  };

  async function sendChatAction(chatId: string, action: ChatAction, threadId?: string): Promise<void> {
    if (!Object.hasOwn(TELEGRAM_ACTIONS, action)) return;
    await api.call("sendChatAction", {
      chat_id: tgChatId(chatId),
      action: TELEGRAM_ACTIONS[action],
      ...(threadId ? { message_thread_id: Number(threadId) } : {}),
    }, { maxRetryAfterSec: 0 }).catch(() => undefined);
  }

  const port: ChannelMessagePort = {
    get identity() {
      return me
        ? { platform: PLATFORM, id: String(me.id), name: userName(me), ...(me.username ? { username: me.username } : {}) }
        : { platform: PLATFORM, id: botIdFromToken ?? ctx.instanceId, name: ctx.name };
    },

    async send(chatId: string, message: OutboundMessage, opts: OutboundOptions = {}): Promise<string> {
      const params: Record<string, unknown> = {
        chat_id: tgChatId(chatId),
        text: message.text,
        ...parseMode(message),
        link_preview_options: { is_disabled: true },
        ...deliveryParams(opts),
      };
      try {
        const sent = await api.call<TgMessage>("sendMessage", params);
        return String(sent.message_id);
      } catch (err) {
        // A deleted topic: deliver into the main conversation rather than losing the reply.
        if (err instanceof TelegramApiError && err.isThreadNotFound && params.message_thread_id !== undefined) {
          delete params.message_thread_id;
          try {
            return String((await api.call<TgMessage>("sendMessage", params)).message_id);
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
          ...(opts.buttons !== undefined ? { reply_markup: keyboard(opts.buttons) } : {}),
        });
      } catch (err) {
        if (err instanceof TelegramApiError && err.isNotModified) return;
        rethrow(err, message);
      }
    },

    async deleteMessage(chatId, messageId) {
      try {
        return await api.call<boolean>("deleteMessage", { chat_id: tgChatId(chatId), message_id: tgNumber(messageId, "message id") });
      } catch (err) {
        ctx.log.debug("telegram deleteMessage failed", { err: errorMessage(err) });
        return false;
      }
    },

    async sendDocument(chatId, file, caption, opts = {}) {
      const asPhoto = IMAGE_EXT.test(file.name) && file.bytes.byteLength <= 10 * 1024 * 1024;
      const build = (field: "photo" | "document", withThread: boolean) => {
        const form = new FormData();
        form.set("chat_id", String(chatId));
        form.set(field, new Blob([file.bytes as BlobPart]), file.name);
        if (caption) form.set("caption", caption.slice(0, 1024));
        if (withThread && opts.threadId) form.set("message_thread_id", String(tgNumber(opts.threadId, "thread id")));
        if (opts.replyTo) form.set("reply_parameters", JSON.stringify({ message_id: tgNumber(opts.replyTo, "message id"), allow_sending_without_reply: true }));
        if (opts.silent) form.set("disable_notification", "true");
        return form;
      };
      if (asPhoto) {
        try {
          return String((await sendInThread<TgMessage>("sendPhoto", (withThread) => build("photo", withThread), Boolean(opts.threadId))).message_id);
        } catch (err) {
          if (!(err instanceof TelegramApiError && err.code === 400 &&
            /PHOTO_INVALID_DIMENSIONS|IMAGE_PROCESS_FAILED|PHOTO_INVALID|photo (?:size|dimensions|format).*invalid|invalid photo|failed to process (?:the )?image/i.test(err.description))) throw err;
          ctx.log.debug("telegram sendPhoto failed, sending as document", { err: errorMessage(err) });
        }
      }
      return String((await sendInThread<TgMessage>("sendDocument", (withThread) => build("document", withThread), Boolean(opts.threadId))).message_id);
    },

    /**
     * Uploads one media message (multipart). A photo over 10 MB, or media
     * Telegram refuses as its native type (bad dimensions, wrong codec), goes
     * out as a document instead.
     */
    async sendMedia(chatId: string, media: OutboundMedia, opts: OutboundOptions = {}): Promise<string> {
      let kind: OutboundMedia["kind"] = MEDIA_METHODS[media.kind] ? media.kind : "document";
      if (kind === "photo" && media.bytes.byteLength > MAX_PHOTO_UPLOAD_BYTES) kind = "document";
      const upload = (as: OutboundMedia["kind"]) =>
        sendInThread<TgMessage>(MEDIA_METHODS[as].method, (withThread) => mediaForm(chatId, media, as, opts, withThread), Boolean(opts.threadId));
      try {
        return String((await upload(kind)).message_id);
      } catch (err) {
        if (kind === "document" || !(err instanceof TelegramApiError) || err.code !== 400) throw err;
        ctx.log.debug(`telegram ${MEDIA_METHODS[kind].method} failed, sending as document`, { err: errorMessage(err) });
        return String((await upload("document")).message_id);
      }
    },

    async react(chatId: string, messageId: string, emoji: string | null): Promise<void> {
      const value = emoji?.trim();
      await api.call("setMessageReaction", {
        chat_id: tgChatId(chatId),
        message_id: tgNumber(messageId, "message id"),
        reaction: value ? [{ type: "emoji", emoji: value }] : [],
      });
    },

    async sendPoll(chatId: string, poll: OutboundPoll, opts: OutboundOptions = {}): Promise<string> {
      const question = poll.question.trim().slice(0, 300);
      const options = poll.options.map((option) => option.trim().slice(0, 100)).filter(Boolean);
      if (!question) throw new Error("a poll needs a question");
      if (options.length < 1 || options.length > 12) throw new Error("a Telegram poll has 1–12 options");
      const quiz = poll.type === "quiz";
      if (quiz && (poll.correctOptionIndex === undefined || poll.correctOptionIndex < 0 || poll.correctOptionIndex >= options.length)) {
        throw new Error("a quiz needs a correct option within its options");
      }
      const sent = await sendInThread<TgMessage>("sendPoll", (withThread) => ({
        chat_id: tgChatId(chatId),
        question,
        options: options.map((option) => ({ text: option })),
        ...(poll.isAnonymous !== undefined ? { is_anonymous: poll.isAnonymous } : {}),
        ...(poll.allowsMultipleAnswers !== undefined ? { allows_multiple_answers: poll.allowsMultipleAnswers } : {}),
        type: quiz ? "quiz" : "regular",
        // Bot API 9.6 replaced `correct_option_id` with the `correct_option_ids` list.
        ...(quiz ? { correct_option_ids: [poll.correctOptionIndex] } : {}),
        ...(quiz && poll.explanation ? { explanation: poll.explanation.slice(0, 200) } : {}),
        ...(poll.openPeriodSec ? { open_period: Math.min(Math.max(Math.round(poll.openPeriodSec), 5), 2_628_000) } : {}),
        ...deliveryParams(withThread ? opts : { ...opts, threadId: undefined }),
      }), Boolean(opts.threadId));
      return String(sent.message_id);
    },

    async stopPoll(chatId: string, messageId: string): Promise<void> {
      await api.call("stopPoll", { chat_id: tgChatId(chatId), message_id: tgNumber(messageId, "message id") });
    },

    // The bot's command menu (default scope, every language); an empty list removes it.
    async setCommands(commands: readonly ChannelCommand[]): Promise<void> {
      const menu = telegramCommands(commands);
      if (menu.length) await api.call("setMyCommands", { commands: menu });
      else await api.call("deleteMyCommands", {});
    },

    sendChatAction,
    sendTyping: (chatId, threadId) => sendChatAction(chatId, "typing", threadId),

    messageLink(chat: ChannelChatInfo, messageId: string) {
      if (chat.chatType === "private") return null;
      if (chat.username) return `https://t.me/${chat.username}/${messageId}`;
      const internal = /^-100(\d+)$/.exec(chat.chatId)?.[1];
      return internal ? `https://t.me/c/${internal}/${messageId}` : null;
    },

    directory,
  };

  async function defaultPermissions(chatId: string): Promise<TgChatPermissions> {
    const chat = await api.call<TgChatFull>("getChat", { chat_id: tgChatId(chatId) });
    if (chat.permissions) return chat.permissions;
    return Object.fromEntries(PERMISSION_KEYS.map((key) => [key, key.startsWith("can_send") || key === "can_add_web_page_previews"]));
  }

  const none = () => Object.fromEntries(PERMISSION_KEYS.map((key) => [key, false]));

  const modPort: TelegramModeration = {
    async mute(chatId, userId, untilMs) {
      await api.call("restrictChatMember", {
        chat_id: tgChatId(chatId),
        user_id: tgNumber(userId, "user id"),
        permissions: none(),
        use_independent_chat_permissions: true,
        ...(untilMs ? { until_date: Math.ceil(untilMs / 1000) } : {}),
      });
    },
    async unmute(chatId, userId) {
      await api.call("restrictChatMember", {
        chat_id: tgChatId(chatId),
        user_id: tgNumber(userId, "user id"),
        permissions: await defaultPermissions(chatId),
        use_independent_chat_permissions: true,
      });
    },
    async ban(chatId, userId, opts = {}) {
      await api.call("banChatMember", {
        chat_id: tgChatId(chatId),
        user_id: tgNumber(userId, "user id"),
        ...(opts.untilMs ? { until_date: Math.ceil(opts.untilMs / 1000) } : {}),
        ...(opts.revokeMessages ? { revoke_messages: true } : {}),
      });
    },
    async unban(chatId, userId) {
      await api.call("unbanChatMember", { chat_id: tgChatId(chatId), user_id: tgNumber(userId, "user id"), only_if_banned: true });
    },
    async kick(chatId, userId) {
      // A ban followed by an unban removes the member and lets them join again.
      await api.call("banChatMember", { chat_id: tgChatId(chatId), user_id: tgNumber(userId, "user id"), until_date: Math.ceil(Date.now() / 1000) + 60 });
      await api.call("unbanChatMember", { chat_id: tgChatId(chatId), user_id: tgNumber(userId, "user id"), only_if_banned: true });
    },
    async lockChat(chatId, mode) {
      const snapshot = await defaultPermissions(chatId);
      const locked = mode === "all"
        ? none()
        : { ...snapshot, can_add_web_page_previews: false, can_send_audios: false, can_send_documents: false, can_send_photos: false,
          can_send_videos: false, can_send_video_notes: false, can_send_voice_notes: false, can_send_other_messages: false };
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
      await api.call("unpinChatMessage", { chat_id: tgChatId(chatId), ...(messageId ? { message_id: tgNumber(messageId, "message id") } : {}) });
    },
    async unpinAll(chatId) {
      await api.call("unpinAllChatMessages", { chat_id: tgChatId(chatId) });
    },
    async banSenderChat(chatId, senderChatId) {
      await api.call("banChatSenderChat", { chat_id: tgChatId(chatId), sender_chat_id: tgNumber(senderChatId, "sender chat id") });
    },
  };

  const adapter: ChannelAdapter = {
    port,
    modPort,
    tools: createTelegramTools(api, ctx.instanceId),
    interactionPort: {
      async answerAction(actionId, textValue, alert) {
        await api.call("answerCallbackQuery", {
          callback_query_id: actionId,
          ...(textValue ? { text: textValue.slice(0, 200) } : {}),
          ...(alert ? { show_alert: true } : {}),
        }, { maxRetryAfterSec: 0 });
      },
    },
    ...(config.streaming ? {
      streamPort: {
        /**
         * `sendMessageDraft` streams a partial message in private chats. Where
         * Telegram refuses it (groups, older servers) the chat falls back to
         * "typing…" by resolving false. Once the reader pressed the stop
         * button it resolves "stopped": tgseek v0.6.3+ then stops generating
         * and keeps what was written as the reply (an older core reads it as
         * "shown" and finishes the answer as before).
         */
        async sendDraft(chatId: string, draftId: number, message: OutboundMessage, opts: { threadId?: string; signal?: AbortSignal } = {}) {
          if (draftUnsupported.has(chatId) || !/^\d+$/.test(chatId)) return false;
          const key = `${chatId}:${draftId}`;
          // The user pressed stop: further previews are dropped, the final reply still arrives.
          if (stoppedDrafts.has(key)) return "stopped" as const;
          const last = lastDraftAt.get(key) ?? 0;
          if (Date.now() - last < DRAFT_INTERVAL_MS) return true;
          lastDraftAt.set(key, Date.now());
          if (lastDraftAt.size > 500) lastDraftAt.delete(lastDraftAt.keys().next().value as string);
          try {
            await api.call("sendMessageDraft", {
              chat_id: Number(chatId),
              draft_id: draftId,
              // Bot API 10.0: an empty text shows Telegram's "Thinking…" placeholder.
              text: message.text ?? "",
              ...(message.text ? parseMode(message) : {}),
              ...(opts.threadId ? { message_thread_id: Number(opts.threadId) } : {}),
              ...(config.draftStopButton ? { can_stop: true, ...(config.draftKeepOnStop ? { keep_on_stop: true } : {}) } : {}),
            }, { signal: opts.signal, maxRetryAfterSec: 0 });
            return true;
          } catch (err) {
            if (opts.signal?.aborted) throw err;
            if (err instanceof TelegramApiError && err.isGenerationStopped) {
              stoppedDrafts.set(key, true);
              return "stopped" as const;
            }
            if (err instanceof TelegramApiError && err.isParseError && message.format !== "plain") {
              lastDraftAt.delete(key); // The core retries immediately as plain text.
              throw new ChannelFormatError(err.description);
            }
            if (err instanceof TelegramApiError && [400, 404].includes(err.code) &&
              /(?:method|drafts?|sendMessageDraft).*(?:unavailable|not (?:available|supported|found)|unsupported|disabled)/i.test(err.description)) {
              draftUnsupported.set(chatId, true);
            }
            ctx.log.debug("telegram draft unavailable, falling back to typing", { err: errorMessage(err) });
            return false;
          }
        },
      },
    } : {}),

    isRunning: () => running,

    async start(sink) {
      inbound.attach(sink);
      me = await api.call<TgUser>("getMe", {}, { signal: ctx.signal });
      stopper = new AbortController();
      const signal = AbortSignal.any([stopper.signal, ctx.signal]);
      if (config.mode === "webhook") {
        webhookSecret = config.webhookSecret
          ? ctx.secrets.resolve(config.webhookSecret)
          : (await hmacHex("SHA-256", token, `tgseek-webhook:${ctx.instanceId}`)).slice(0, 64);
        if (!/^[A-Za-z0-9_-]{1,256}$/.test(webhookSecret)) throw new Error("the webhook secret may only contain A-Z, a-z, 0-9, _ and -");
        const url = `${config.publicUrl!.replace(/\/+$/, "")}${ctx.webhookPath}`;
        await api.call("setWebhook", {
          url,
          secret_token: webhookSecret,
          allowed_updates: UPDATE_TYPES,
          drop_pending_updates: config.dropPendingUpdates,
          max_connections: 40,
        }, { signal });
        running = true;
      } else {
        await api.call("deleteWebhook", { drop_pending_updates: config.dropPendingUpdates }, { signal });
        running = true;
        loop = pollLoop(signal);
      }
      connected = {
        state: "connected", mode: config.mode, account: me.username ? `@${me.username}` : String(me.id),
        // Shown as a health hint by tgseek v0.6.3+; older versions ignore it.
        ...(me.can_read_all_group_messages === false ? { problems: [GROUP_PRIVACY_PROBLEM] } : {}),
      };
      ctx.reportStatus(connected);
    },

    async stop() {
      running = false;
      stopper?.abort(new Error("instance stopped"));
      await loop?.catch(() => undefined);
      loop = undefined;
      inbound.detach();
      aliases.clear();
      stoppedDrafts.clear();
    },

    async handleWebhook(req) {
      if (config.mode !== "webhook") return text("this instance uses long polling", 404);
      if (req.method !== "POST") return text("method not allowed", 405);
      if (!running || !webhookSecret) return text("not ready", 503);
      const given = req.headers.get("x-telegram-bot-api-secret-token") ?? "";
      if (!safeEqual(given, webhookSecret)) return text("forbidden", 401);
      let update: TgUpdate;
      try {
        update = (await req.json()) as TgUpdate;
      } catch {
        return text("invalid JSON", 400);
      }
      if (typeof update?.update_id !== "number") return text("invalid update", 400);
      try {
        await handleUpdate(update);
        return text("ok");
      } catch (err) {
        ctx.log.warn("telegram update failed", { err: errorMessage(err) });
        return text("update failed", 500);
      }
    },
  };
  return adapter;
}

const HTML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };

export function escapeHtml(value: string): string {
  return value.replace(/[&<>]/g, (c) => HTML_ESCAPES[c]!);
}

export function memberOf(member: TgChatMember): ChannelMember {
  const status: ChannelMember["status"] =
    member.status === "creator" ? "owner"
      : member.status === "administrator" ? "admin"
        : member.status === "member" ? "member"
          : member.status === "restricted" ? (member.is_member === false ? "left" : "restricted")
            : member.status === "kicked" ? "banned" : "left";
  return {
    id: String(member.user.id),
    name: userName(member.user),
    ...(member.user.username ? { username: member.user.username } : {}),
    isBot: member.user.is_bot,
    status,
    ...(member.status === "creator" ? { canPost: true } : member.status === "administrator" && member.can_post_messages !== undefined ? { canPost: member.can_post_messages } : {}),
  };
}

export const telegramDriver = defineChannelDriver<TelegramConfig>({
  platform: PLATFORM,
  name: "Telegram",
  description:
    "Telegram Bot API: long polling or webhook, streaming drafts, inline buttons, join verification, moderation, rich media, reactions, polls, forum topics and native tools.",
  capabilities: CAPABILITIES,
  instanceConfigSchema: TelegramConfig,
  createInstance: (ctx) => createTelegramInstance(ctx),
});

export default definePlugin({
  id: "channel-telegram",
  name: "Telegram",
  description: "Connect Telegram bots to tgseek: polling or webhook, streaming drafts, buttons, rich media, reactions, polls, join verification, moderation and Telegram-native tools.",
  names: { "zh-CN": "Telegram 通道" },
  descriptions: { "zh-CN": "通过长轮询或 Webhook 接入 Telegram 机器人，支持私聊流式草稿、按钮、媒体、投票、入群验证和群管理。" },
  version: CHANNEL_VERSION,
  risk: "elevated",
  category: "channel",
  permissions: {
    channel: [PLATFORM],
    network: ["api.telegram.org"],
    secrets: ["telegram_bot_token", "telegram_webhook_secret"],
    storage: ["plugin"],
    tools: [...TELEGRAM_TOOL_NAMES],
  },
  setup(api) {
    api.channel(telegramDriver);
  },
});
