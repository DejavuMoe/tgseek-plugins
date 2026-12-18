/**
 * Minimal Telegram Bot API client over the instance's `http.fetch` (host
 * permission and proxy mode are enforced by tgseek). The bot token only ever
 * appears in the request URL; errors never include it.
 */
import type { ChannelHttp } from "@tgseek/sdk";
import { errorMessage, sleep } from "../../../lib/common.ts";

export const TELEGRAM_API = "https://api.telegram.org";

export class TelegramApiError extends Error {
  override name = "TelegramApiError";
  constructor(
    readonly method: string,
    readonly code: number,
    readonly description: string,
    readonly retryAfter?: number,
  ) {
    super(`Telegram ${method} failed (${code}): ${description}`);
  }

  /** The platform rejected the HTML markup of the text. */
  get isParseError(): boolean {
    return this.code === 400 && /can't parse entities|unsupported start tag|can't find end tag|entity/i.test(this.description);
  }

  get isNotModified(): boolean {
    return this.code === 400 && /message is not modified/i.test(this.description);
  }

  get isThreadNotFound(): boolean {
    return this.code === 400 && /message thread not found|TOPIC_(?:CLOSED|DELETED|ID_INVALID)/i.test(this.description);
  }

  /** The user pressed the stop button of a streamed draft (Bot API 10.3). */
  get isGenerationStopped(): boolean {
    return this.code === 400 && /generation[ _]stopped|stopped_message_generation|DRAFT_STOPPED/i.test(this.description);
  }
}

interface ApiEnvelope<T> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
  parameters?: { retry_after?: number; migrate_to_chat_id?: number };
}

export interface CallOptions {
  signal?: AbortSignal;
  /** Retries on HTTP 429 when `retry_after` is at most this many seconds (default 30). */
  maxRetryAfterSec?: number;
}

/** Strips everything after `/bot` from text that might echo the request URL. */
function scrubUrl(text: string): string {
  return text.replace(/\/bot[^/\s]+/g, "/bot<redacted>");
}

export class TelegramApi {
  constructor(
    private readonly http: ChannelHttp,
    private readonly token: string,
    private readonly base = TELEGRAM_API,
  ) {}

  /** Calls a method with a JSON body (or multipart form when `form` is given). */
  async call<T>(method: string, params: Record<string, unknown> | FormData = {}, options: CallOptions = {}): Promise<T> {
    const maxRetry = options.maxRetryAfterSec ?? 30;
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.http.fetch(`${this.base}/bot${this.token}/${method}`, params instanceof FormData
          ? { method: "POST", body: params, signal: options.signal }
          : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(params), signal: options.signal });
      } catch (err) {
        if (options.signal?.aborted) throw err;
        throw new TelegramApiError(method, 0, `network error: ${scrubUrl(errorMessage(err))}`);
      }
      let body: ApiEnvelope<T>;
      try {
        body = (await res.json()) as ApiEnvelope<T>;
      } catch {
        throw new TelegramApiError(method, res.status, `invalid response (HTTP ${res.status})`);
      }
      if (body.ok) return body.result as T;
      const code = body.error_code ?? res.status;
      const retryAfter = body.parameters?.retry_after;
      if (code === 429 && retryAfter !== undefined && retryAfter <= maxRetry && attempt < 3) {
        await sleep(retryAfter * 1000 + 100, options.signal);
        continue;
      }
      throw new TelegramApiError(method, code, scrubUrl(body.description ?? `HTTP ${res.status}`), retryAfter);
    }
  }

  /** Downloads a file by `file_path` (from `getFile`). */
  async download(filePath: string, signal?: AbortSignal): Promise<Response> {
    try {
      return await this.http.fetch(`${this.base}/file/bot${this.token}/${filePath.split("/").map(encodeURIComponent).join("/")}`, { signal });
    } catch (err) {
      throw new Error(`Telegram file download failed: ${scrubUrl(errorMessage(err))}`);
    }
  }
}

// ---------------------------------------------------------------- Bot API types (the fields tgseek reads)

export interface TgUser {
  id: number;
  is_bot: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
  /** Only in `getMe`: false while group privacy mode is on. */
  can_read_all_group_messages?: boolean;
}

export interface TgChat {
  id: number;
  type: "private" | "group" | "supergroup" | "channel";
  title?: string;
  username?: string;
  first_name?: string;
  last_name?: string;
  is_forum?: boolean;
}

export interface TgChatFull extends TgChat {
  permissions?: TgChatPermissions;
  /** Private chats: the user's bio. */
  bio?: string;
  /** A group: its linked channel; a channel: its discussion group. */
  linked_chat_id?: number;
}

export interface TgUserProfilePhotos {
  total_count: number;
  /** Each photo in up to four sizes, smallest first. */
  photos: Array<Array<{ file_id: string; file_size?: number; width?: number; height?: number }>>;
}

export interface TgPhotoSize {
  file_id: string;
  file_unique_id: string;
  width: number;
  height: number;
  file_size?: number;
}

export interface TgEntity {
  type: string;
  offset: number;
  length: number;
  url?: string;
  user?: TgUser;
}

export interface TgMessageOrigin {
  type: "user" | "hidden_user" | "chat" | "channel";
  sender_user?: TgUser;
  sender_user_name?: string;
  sender_chat?: TgChat;
  chat?: TgChat;
}

export interface TgMessage {
  message_id: number;
  message_thread_id?: number;
  is_topic_message?: boolean;
  /** A channel post that Telegram forwarded to the linked discussion group by itself. */
  is_automatic_forward?: boolean;
  from?: TgUser;
  sender_chat?: TgChat;
  date: number;
  edit_date?: number;
  chat: TgChat;
  forward_origin?: TgMessageOrigin;
  reply_to_message?: TgMessage;
  text?: string;
  caption?: string;
  entities?: TgEntity[];
  caption_entities?: TgEntity[];
  photo?: TgPhotoSize[];
  sticker?: { file_id: string; emoji?: string; is_animated?: boolean; is_video?: boolean; file_size?: number; set_name?: string };
  document?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
  video?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number; duration?: number; width?: number; height?: number };
  animation?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number; duration?: number; width?: number; height?: number };
  audio?: { file_id: string; title?: string; performer?: string; file_name?: string; mime_type?: string; file_size?: number; duration?: number };
  voice?: { file_id: string; mime_type?: string; file_size?: number; duration?: number };
  video_note?: { file_id: string; file_size?: number; duration?: number; length?: number };
  location?: unknown;
  venue?: unknown;
  contact?: unknown;
  poll?: { question: string };
  dice?: { emoji: string; value: number };
  forum_topic_created?: unknown;
  // Service messages: what Telegram itself posts in a group.
  new_chat_members?: TgUser[];
  left_chat_member?: TgUser;
  pinned_message?: unknown;
  new_chat_title?: string;
  new_chat_photo?: unknown;
  delete_chat_photo?: boolean;
  video_chat_scheduled?: unknown;
  video_chat_started?: unknown;
  video_chat_ended?: unknown;
  video_chat_participants_invited?: unknown;
  forum_topic_edited?: unknown;
  forum_topic_closed?: unknown;
  forum_topic_reopened?: unknown;
  general_forum_topic_hidden?: unknown;
  general_forum_topic_unhidden?: unknown;
  group_chat_created?: boolean;
  supergroup_chat_created?: boolean;
  migrate_from_chat_id?: number;
  message_auto_delete_timer_changed?: unknown;
  boost_added?: unknown;
  chat_background_set?: unknown;
  proximity_alert_triggered?: unknown;
  write_access_allowed?: unknown;
}

export interface TgChatMember {
  status: "creator" | "administrator" | "member" | "restricted" | "left" | "kicked";
  user: TgUser;
  is_member?: boolean;
  can_post_messages?: boolean;
}

export interface TgChatMemberUpdated {
  chat: TgChat;
  from: TgUser;
  date: number;
  old_chat_member: TgChatMember;
  new_chat_member: TgChatMember;
  via_join_request?: boolean;
}

export interface TgCallbackQuery {
  id: string;
  from: TgUser;
  message?: TgMessage;
  data?: string;
}

export interface TgChatJoinRequest {
  chat: TgChat;
  from: TgUser;
  user_chat_id: number;
  date: number;
}

/** A user pressed the stop button of a streamed draft (`can_stop`, Bot API 10.3). */
export interface TgMessageGenerationStopped {
  chat: TgChat;
  message_thread_id?: number;
  draft_id: number;
}

export interface TgChatInviteLink {
  invite_link: string;
  name?: string;
  creator?: TgUser;
  creates_join_request?: boolean;
  is_primary?: boolean;
  is_revoked?: boolean;
  expire_date?: number;
  member_limit?: number;
}

export interface TgForumTopic {
  message_thread_id: number;
  name: string;
  icon_color: number;
  icon_custom_emoji_id?: string;
}

/** `ReactionTypeEmoji` (`emoji`), `ReactionTypeCustomEmoji` (`custom_emoji_id`) or `ReactionTypePaid`. */
export interface TgReactionType {
  type: string;
  emoji?: string;
  custom_emoji_id?: string;
}

/** A user changed their reactions on a message (`message_reaction`; in groups only when the bot is an administrator). */
export interface TgMessageReactionUpdated {
  chat: TgChat;
  message_id: number;
  /** Absent when the user is anonymous. */
  user?: TgUser;
  /** The chat on whose behalf an anonymous user reacted. */
  actor_chat?: TgChat;
  date: number;
  old_reaction: TgReactionType[];
  new_reaction: TgReactionType[];
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  edited_message?: TgMessage;
  channel_post?: TgMessage;
  edited_channel_post?: TgMessage;
  callback_query?: TgCallbackQuery;
  chat_member?: TgChatMemberUpdated;
  my_chat_member?: TgChatMemberUpdated;
  chat_join_request?: TgChatJoinRequest;
  message_reaction?: TgMessageReactionUpdated;
  stopped_message_generation?: TgMessageGenerationStopped;
}

export type TgChatPermissions = Record<string, boolean>;

/** Every member permission, as `setChatPermissions` / `restrictChatMember` take them. */
export const PERMISSION_KEYS = [
  "can_send_messages", "can_send_audios", "can_send_documents", "can_send_photos", "can_send_videos",
  "can_send_video_notes", "can_send_voice_notes", "can_send_polls", "can_send_other_messages",
  "can_add_web_page_previews", "can_change_info", "can_invite_users", "can_pin_messages", "can_manage_topics",
] as const;

/** `chat_member` and `message_reaction` arrive only when listed here (Telegram leaves them out by default). */
export const UPDATE_TYPES = [
  "message", "edited_message", "channel_post", "edited_channel_post",
  "callback_query", "chat_member", "my_chat_member", "chat_join_request", "message_reaction", "stopped_message_generation",
] as const;

/** Upload method and form field of each outbound media kind. */
export const MEDIA_METHODS = {
  photo: { method: "sendPhoto", field: "photo" },
  voice: { method: "sendVoice", field: "voice" },
  audio: { method: "sendAudio", field: "audio" },
  video: { method: "sendVideo", field: "video" },
  animation: { method: "sendAnimation", field: "animation" },
  document: { method: "sendDocument", field: "document" },
  sticker: { method: "sendSticker", field: "sticker" },
} as const;

/** A sticker set's short name, as in `t.me/addstickers/<name>`. */
export const STICKER_SET_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** One sticker of a set, as `getStickerSet` lists it. */
export interface TgSticker {
  file_id: string;
  emoji?: string;
  is_animated?: boolean;
  is_video?: boolean;
  set_name?: string;
  file_size?: number;
  /** A still picture of the sticker (WebP or JPEG); the only viewable form of an animated or video sticker. */
  thumbnail?: { file_id: string; file_size?: number };
}

export interface TgStickerSet {
  name: string;
  title: string;
  sticker_type?: string;
  stickers: TgSticker[];
}

/** Dice emoji `sendDice` accepts. */
export const DICE_EMOJI = ["🎲", "🎯", "🏀", "⚽", "🎳", "🎰"] as const;

/** Topic icon colours `createForumTopic` accepts. */
export const TOPIC_ICON_COLORS = [0x6fb9f0, 0xffd67e, 0xcb86db, 0x8eee98, 0xff93b2, 0xfb6f5f] as const;
