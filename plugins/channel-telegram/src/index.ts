/**
 * Telegram channel for tgseek: long polling or webhook, streaming drafts,
 * inline keyboards, join verification, moderation, images and forum topics.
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
  type ChannelDirectory,
  type ChannelInstanceContext,
  type ChannelMember,
  type ChannelMessagePort,
  type ChannelModeration,
  type InboundImage,
  type OutboundMessage,
  type OutboundOptions,
} from "@tgseek/sdk";
import { backoffMs, errorMessage, hmacHex, Inbound, readCapped, safeEqual, sleep, text, TtlMap } from "../../../lib/common.ts";
import {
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
import { chatTitle, chatTypeOf, normalizeUpdate, userName, type NormalizeContext } from "./normalize.ts";

export const PLATFORM = "telegram";
/** Telegram's limit is 4096 UTF-16 units of text after entity parsing. */
export const MAX_MESSAGE = 4096;
const MAX_CALLBACK_BYTES = 64;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const DRAFT_INTERVAL_MS = 250;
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
  const draftUnsupported = new Set<string>();
  const lastDraftAt = new Map<string, number>();
  let draftsDisabled = !config.streaming;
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
    resolveData: (data) => (data.startsWith("x:") ? aliases.get(data) : undefined),
  });

  function imageLoader(fileId: string, mime: string, size?: number): InboundImage {
    return {
      mime,
      ...(size ? { size } : {}),
      async load(signal) {
        const file = await api.call<{ file_path?: string; file_size?: number }>("getFile", { file_id: fileId }, { signal });
        if (!file.file_path) throw new Error("Telegram did not return a file path (file larger than 20 MB?)");
        const res = await api.download(file.file_path, signal);
        if (!res.ok) throw new Error(`Telegram file download failed (HTTP ${res.status})`);
        return readCapped(res, MAX_IMAGE_BYTES);
      },
    };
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

  /** Rethrows a markup rejection as `ChannelFormatError` so the core retries as plain text. */
  function rethrow(err: unknown, message: OutboundMessage): never {
    if (err instanceof TelegramApiError && err.isParseError && message.format !== "plain") throw new ChannelFormatError(err.description);
    throw err;
  }

  async function handleUpdate(update: TgUpdate): Promise<void> {
    if (seenUpdates.has(update.update_id)) return;
    seenUpdates.set(update.update_id, true);
    const events = normalizeUpdate(update, normalizeCtx());
    if (update.callback_query && !events.length) {
      await api.call("answerCallbackQuery", { callback_query_id: update.callback_query.id }).catch(() => undefined);
    }
    for (const event of events) await inbound.emit(event);
  }

  async function pollLoop(signal: AbortSignal): Promise<void> {
    let offset = ctx.storage.get<number>("offset");
    let failures = 0;
    while (!signal.aborted) {
      try {
        const updates = await api.call<TgUpdate[]>("getUpdates", {
          ...(offset !== undefined ? { offset } : {}),
          timeout: config.pollTimeoutSec,
          allowed_updates: UPDATE_TYPES,
        }, { signal });
        failures = 0;
        for (const update of updates) {
          offset = update.update_id + 1;
          await handleUpdate(update);
        }
        if (updates.length) ctx.storage.set("offset", offset);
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
        ...(opts.threadId ? { message_thread_id: tgNumber(opts.threadId, "thread id") } : {}),
        ...(opts.replyTo ? { reply_parameters: { message_id: tgNumber(opts.replyTo, "message id"), allow_sending_without_reply: true } } : {}),
        ...(opts.silent ? { disable_notification: true } : {}),
        ...(opts.buttons?.length ? { reply_markup: keyboard(opts.buttons) } : {}),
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
      const build = (field: "photo" | "document") => {
        const form = new FormData();
        form.set("chat_id", String(chatId));
        form.set(field, new Blob([file.bytes as BlobPart]), file.name);
        if (caption) form.set("caption", caption.slice(0, 1024));
        if (opts.threadId) form.set("message_thread_id", String(tgNumber(opts.threadId, "thread id")));
        if (opts.replyTo) form.set("reply_parameters", JSON.stringify({ message_id: tgNumber(opts.replyTo, "message id"), allow_sending_without_reply: true }));
        if (opts.silent) form.set("disable_notification", "true");
        return form;
      };
      if (asPhoto) {
        try {
          return String((await api.call<TgMessage>("sendPhoto", build("photo"))).message_id);
        } catch (err) {
          ctx.log.debug("telegram sendPhoto failed, sending as document", { err: errorMessage(err) });
        }
      }
      return String((await api.call<TgMessage>("sendDocument", build("document"))).message_id);
    },

    async sendTyping(chatId, threadId) {
      await api.call("sendChatAction", {
        chat_id: tgChatId(chatId),
        action: "typing",
        ...(threadId ? { message_thread_id: Number(threadId) } : {}),
      }, { maxRetryAfterSec: 0 }).catch(() => undefined);
    },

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
  };

  const adapter: ChannelAdapter = {
    port,
    modPort,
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
         * "typing…" by resolving false.
         */
        async sendDraft(chatId: string, draftId: number, message: OutboundMessage, opts: { threadId?: string; signal?: AbortSignal } = {}) {
          if (draftsDisabled || draftUnsupported.has(chatId) || !/^\d+$/.test(chatId)) return false;
          const key = `${chatId}:${draftId}`;
          const last = lastDraftAt.get(key) ?? 0;
          if (Date.now() - last < DRAFT_INTERVAL_MS) return true;
          lastDraftAt.set(key, Date.now());
          if (lastDraftAt.size > 500) lastDraftAt.delete(lastDraftAt.keys().next().value as string);
          try {
            await api.call("sendMessageDraft", {
              chat_id: Number(chatId),
              draft_id: draftId,
              text: message.text || "…",
              ...parseMode(message),
              ...(opts.threadId ? { message_thread_id: Number(opts.threadId) } : {}),
            }, { signal: opts.signal, maxRetryAfterSec: 0 });
            return true;
          } catch (err) {
            if (opts.signal?.aborted) throw err;
            if (err instanceof TelegramApiError && err.isParseError && message.format !== "plain") throw new ChannelFormatError(err.description);
            if (err instanceof TelegramApiError && err.code === 404) draftsDisabled = true;
            else if (err instanceof TelegramApiError && err.code === 400) draftUnsupported.add(chatId);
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
      ctx.reportStatus({ state: "connected", mode: config.mode, account: me.username ? `@${me.username}` : String(me.id) });
    },

    async stop() {
      running = false;
      stopper?.abort(new Error("instance stopped"));
      await loop?.catch(() => undefined);
      loop = undefined;
      inbound.detach();
      aliases.clear();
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
      // Answer quickly: Telegram retries slow webhooks. Processing continues in the background.
      void handleUpdate(update).catch((err) => ctx.log.warn("telegram update failed", { err: errorMessage(err) }));
      return text("ok");
    },
  };
  return adapter;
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
  description: "Telegram Bot API: long polling or webhook, streaming drafts, inline buttons, join verification, moderation and forum topics.",
  capabilities: CAPABILITIES,
  instanceConfigSchema: TelegramConfig,
  createInstance: (ctx) => createTelegramInstance(ctx),
});

export default definePlugin({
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
    storage: ["plugin"],
  },
  setup(api) {
    api.channel(telegramDriver);
  },
});
