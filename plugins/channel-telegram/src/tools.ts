/**
 * Telegram-native tools of one channel instance (`ChannelAdapter.tools`).
 *
 * Every tool closes over that instance's `TelegramApi` and acts only on the
 * conversation it is called from: the chat id comes from the trusted tool
 * context (`ctx.chat.chatId`), never from model arguments. RBAC (`anyOf`,
 * `scopes`) is enforced by the host executor before `execute` runs.
 */
import { ChannelToolResult, defineChannelTool, PluginToolError, z, type ChannelToolSpec, type ToolContext as PluginToolContext } from "@tgseek/sdk";
import { readCapped } from "../../../lib/common.ts";
import {
  DICE_EMOJI,
  PERMISSION_KEYS,
  STICKER_SET_NAME,
  TelegramApiError,
  TOPIC_ICON_COLORS,
  type TelegramApi,
  type TgChatFull,
  type TgChatInviteLink,
  type TgChatPermissions,
  type TgForumTopic,
  type TgMessage,
  type TgStickerSet,
} from "./api.ts";

/** Names of every native tool, as listed in `permissions.tools`. */
export const TELEGRAM_TOOL_NAMES = [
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
  "tg_sticker",
] as const;

const STICKER_SET_TTL_MS = 10 * 60_000;
const STICKER_SET_CACHE = 16;
/** A sticker picture handed to the model: the host takes at most 4 MiB an image. */
const MAX_STICKER_VIEW_BYTES = 4 * 1024 * 1024;
/** Stickers one view call tries beyond those it may show: a set of pictures that cannot be shown is not walked to its end. */
const STICKER_VIEW_SPARE_TRIES = 4;

/** A set name, or the link people share for it. */
function stickerSetName(input: string): string {
  const name = input.trim().replace(/^(?:https?:\/\/)?(?:t|telegram)\.me\/addstickers\//i, "").replace(/[/?#].*$/, "");
  if (!STICKER_SET_NAME.test(name)) throw new PluginToolError("set must be a sticker set's short name or its https://t.me/addstickers/<name> link.");
  return name;
}

/** Emoji compared without variation selectors and skin tones, so that a plain heart finds a red heart. */
const bareEmoji = (emoji: string) => emoji.replace(/[\uFE0E\uFE0F]|\uD83C[\uDFFB-\uDFFF]/g, "").trim();

/** Member permissions `tg_set_chat_permissions` may change. */
export const EDITABLE_PERMISSIONS = [
  "can_send_messages", "can_send_audios", "can_send_documents", "can_send_photos", "can_send_videos",
  "can_send_polls", "can_send_other_messages", "can_add_web_page_previews", "can_invite_users",
  "can_pin_messages", "can_manage_topics",
] as const;

const numericId = z.union([z.number().int(), z.string().trim().regex(/^-?\d{1,20}$/)]).transform((v) => Number(v));
const positiveId = z.union([z.number().int().positive(), z.string().trim().regex(/^\d{1,20}$/)]).transform((v) => Number(v));

/** Numeric ids travel as numbers, `@channel` handles as strings. */
function chatIdOf(ctx: PluginToolContext): number | string {
  const id = ctx.chat.chatId;
  return /^-?\d{1,20}$/.test(id) ? Number(id) : id;
}

function threadOf(ctx: PluginToolContext): { message_thread_id?: number } {
  const thread = ctx.turn?.threadId;
  return thread && /^\d{1,20}$/.test(thread) ? { message_thread_id: Number(thread) } : {};
}

export function createTelegramTools(api: TelegramApi, instanceId: string): ChannelToolSpec[] {
  /** Calls the instance's API for the conversation's own chat; platform refusals become tool errors. */
  async function call<T>(ctx: PluginToolContext, method: string, params: Record<string, unknown>): Promise<T> {
    if (ctx.chat.instanceId !== instanceId) {
      throw new PluginToolError("This tool only works in conversations of the Telegram bot it belongs to.");
    }
    try {
      return await api.call<T>(method, { chat_id: chatIdOf(ctx), ...params }, { signal: ctx.signal });
    } catch (err) {
      if (err instanceof TelegramApiError && (!method.startsWith("send") || (err.code >= 400 && err.code < 500))) throw new PluginToolError(`Telegram refused ${method}: ${err.description}`);
      throw err;
    }
  }

  async function send(ctx: PluginToolContext, method: string, params: Record<string, unknown>, details?: (sent: TgMessage) => object) {
    const kind = method === "sendChecklist" ? "text" : "media";
    try {
      const sent = await call<TgMessage>(ctx, method, params);
      if (!Number.isSafeInteger(sent?.message_id)) throw new Error("missing Telegram receipt");
      const data = { ok: true, messageId: String(sent.message_id), ...details?.(sent) };
      return new ChannelToolResult(data, { kind, certainty: "sent" });
    } catch (err) {
      if (err instanceof PluginToolError) throw err;
      return new ChannelToolResult({ ok: false, uncertain: true }, { kind, certainty: "uncertain" });
    }
  }

  const sendLocation = defineChannelTool({
    name: "tg_send_location",
    description: "Send a map location to the current Telegram chat. Optional live_period (60–86400 s) shares a live location.",
    schema: z.object({
      latitude: z.number().min(-90).max(90).describe("Latitude in degrees"),
      longitude: z.number().min(-180).max(180).describe("Longitude in degrees"),
      live_period: z.number().int().min(60).max(86_400).optional().describe("Seconds the live location stays updatable"),
    }),
    anyOf: ["chat"],
    scopes: ["chat", "dm"],
    async execute(args, ctx) {
      return send(ctx, "sendLocation", {
        latitude: args.latitude,
        longitude: args.longitude,
        ...(args.live_period ? { live_period: args.live_period } : {}),
        ...threadOf(ctx),
      });
    },
  });

  const sendDice = defineChannelTool({
    name: "tg_send_dice",
    description: `Throw an animated Telegram dice in the current chat and report the value. emoji is one of ${DICE_EMOJI.join(" ")} (default 🎲).`,
    schema: z.object({
      emoji: z.enum(DICE_EMOJI).optional().describe("Which dice animation to use"),
    }),
    anyOf: ["chat"],
    scopes: ["chat", "dm"],
    async execute(args, ctx) {
      return send(ctx, "sendDice", { ...(args.emoji ? { emoji: args.emoji } : {}), ...threadOf(ctx) }, sent => ({ emoji: sent.dice?.emoji ?? args.emoji ?? "🎲", value: sent.dice?.value ?? null }));
    },
  });

  const deleteMessages = defineChannelTool({
    name: "tg_delete_messages",
    description: "Delete 1–100 messages of the current Telegram chat at once (deleteMessages). Messages that cannot be found are skipped.",
    schema: z.object({
      message_ids: z.array(positiveId).min(1).max(100).describe("msg_id values of the messages to delete"),
    }),
    anyOf: ["mod"],
    scopes: ["chat", "channel"],
    async execute(args, ctx) {
      const ids = [...new Set(args.message_ids)].sort((a, b) => a - b);
      await call<boolean>(ctx, "deleteMessages", { message_ids: ids });
      return { ok: true, requested: ids.length };
    },
  });

  const banSenderChat = defineChannelTool({
    name: "tg_ban_sender_chat",
    description:
      "Ban or unban a channel identity (sender chat) in the current Telegram group, to stop spam posted 'as a channel'. " +
      "While banned, its owner cannot post on behalf of any of their channels.",
    schema: z.object({
      action: z.enum(["ban", "unban"]),
      sender_chat_id: numericId.describe("Id of the channel the messages were sent as (negative, e.g. -100…)"),
    }),
    anyOf: ["mod"],
    scopes: ["chat"],
    async execute(args, ctx) {
      if (args.sender_chat_id >= 0) throw new PluginToolError("sender_chat_id must be the id of a channel or group (a negative number).");
      if (String(args.sender_chat_id) === ctx.chat.chatId) throw new PluginToolError("Cannot ban the current group's own identity (anonymous admin).");
      await call<boolean>(ctx, args.action === "ban" ? "banChatSenderChat" : "unbanChatSenderChat", { sender_chat_id: args.sender_chat_id });
      return { ok: true, action: args.action, senderChatId: String(args.sender_chat_id) };
    },
  });

  const setChatInfo = defineChannelTool({
    name: "tg_set_chat_info",
    description: "Change the current Telegram chat's title and/or description, or remove its photo. An empty description clears it.",
    schema: z.object({
      title: z.string().trim().min(1).max(128).optional().describe("New chat title (1–128 characters)"),
      description: z.string().trim().max(255).optional().describe("New chat description (0–255 characters)"),
      delete_photo: z.boolean().optional().describe("true removes the chat photo"),
    }),
    anyOf: ["mod"],
    scopes: ["chat", "channel"],
    async execute(args, ctx) {
      if (args.title === undefined && args.description === undefined && !args.delete_photo) {
        throw new PluginToolError("Provide at least one of title, description or delete_photo.");
      }
      const changed: string[] = [];
      if (args.title !== undefined) {
        await call<boolean>(ctx, "setChatTitle", { title: args.title });
        changed.push("title");
      }
      if (args.description !== undefined) {
        await call<boolean>(ctx, "setChatDescription", { description: args.description });
        changed.push("description");
      }
      if (args.delete_photo) {
        await call<boolean>(ctx, "deleteChatPhoto", {});
        changed.push("photo");
      }
      return { ok: true, changed };
    },
  });

  const permissionShape = Object.fromEntries(EDITABLE_PERMISSIONS.map((key) => [key, z.boolean().optional()])) as Record<
    (typeof EDITABLE_PERMISSIONS)[number],
    z.ZodOptional<z.ZodBoolean>
  >;

  const setChatPermissions = defineChannelTool({
    name: "tg_set_chat_permissions",
    description:
      "Change the default member permissions of the current Telegram group. Only the permissions given change; the rest keep their current value.",
    schema: z.object(permissionShape),
    anyOf: ["mod"],
    scopes: ["chat"],
    async execute(args, ctx) {
      const changes = Object.fromEntries(Object.entries(args).filter(([, v]) => typeof v === "boolean")) as TgChatPermissions;
      if (!Object.keys(changes).length) throw new PluginToolError("Specify at least one permission to change.");
      const chat = await call<TgChatFull>(ctx, "getChat", {});
      const current: TgChatPermissions = chat.permissions
        ?? Object.fromEntries(PERMISSION_KEYS.map((key) => [key, key.startsWith("can_send") || key === "can_add_web_page_previews"]));
      const permissions = { ...current, ...changes };
      await call<boolean>(ctx, "setChatPermissions", { permissions, use_independent_chat_permissions: true });
      return { ok: true, changed: changes };
    },
  });

  const manageInviteLink = defineChannelTool({
    name: "tg_manage_invite_link",
    description:
      "Manage invite links of the current Telegram chat: create (optional name, expire_date as a Unix timestamp in seconds, member_limit, " +
      "creates_join_request), revoke an invite_link, or export a new primary link (the old primary link stops working).",
    schema: z.object({
      action: z.enum(["create", "revoke", "export"]),
      name: z.string().trim().max(32).optional().describe("create: link name (0–32 characters)"),
      expire_date: z.number().int().positive().optional().describe("create: Unix time (seconds) when the link expires"),
      member_limit: z.number().int().min(1).max(99_999).optional().describe("create: how many users may join through the link"),
      creates_join_request: z.boolean().optional().describe("create: joining needs an admin's approval"),
      invite_link: z.string().trim().max(256).optional().describe("revoke: the link to revoke (https://t.me/+…)"),
    }),
    anyOf: ["mod"],
    scopes: ["chat", "channel"],
    async execute(args, ctx) {
      switch (args.action) {
        case "create": {
          if (args.creates_join_request && args.member_limit !== undefined) throw new PluginToolError("An invite link that requires approval cannot have member_limit.");
          if (args.expire_date !== undefined && args.expire_date * 1000 <= Date.now()) throw new PluginToolError("expire_date must be a time in the future (Unix seconds).");
          const link = await call<TgChatInviteLink>(ctx, "createChatInviteLink", {
            ...(args.name ? { name: args.name } : {}),
            ...(args.expire_date !== undefined ? { expire_date: args.expire_date } : {}),
            ...(args.member_limit !== undefined ? { member_limit: args.member_limit } : {}),
            ...(args.creates_join_request ? { creates_join_request: true } : {}),
          });
          return { ok: true, action: "create", inviteLink: link.invite_link, ...(link.expire_date ? { expireDate: link.expire_date } : {}) };
        }
        case "revoke": {
          if (!args.invite_link || !/^https:\/\/(?:t|telegram)\.me\/\S+$/.test(args.invite_link)) {
            throw new PluginToolError("revoke requires invite_link (an invite link of the form https://t.me/…).");
          }
          const link = await call<TgChatInviteLink>(ctx, "revokeChatInviteLink", { invite_link: args.invite_link });
          return { ok: true, action: "revoke", inviteLink: link.invite_link, revoked: link.is_revoked ?? true };
        }
        case "export":
          return { ok: true, action: "export", inviteLink: await call<string>(ctx, "exportChatInviteLink", {}) };
      }
    },
  });

  const manageAdmin = defineChannelTool({
    name: "tg_manage_admin",
    description:
      "Telegram group administration: set_title gives an administrator the bot promoted a custom title (0–16 characters, no emoji; " +
      "user_id defaults to the author of the replied-to message); get_member_count returns how many members the group has.",
    schema: z.object({
      action: z.enum(["set_title", "get_member_count"]),
      user_id: positiveId.optional().describe("set_title: the administrator's user id"),
      custom_title: z.string().trim().max(16).optional().describe("set_title: the new title; empty removes it"),
    }),
    anyOf: ["mod"],
    scopes: ["chat"],
    async execute(args, ctx) {
      if (args.action === "get_member_count") return { ok: true, memberCount: await call<number>(ctx, "getChatMemberCount", {}) };
      const target = args.user_id ?? (ctx.turn?.replyToUserId && /^\d{1,20}$/.test(ctx.turn.replyToUserId) ? Number(ctx.turn.replyToUserId) : undefined);
      if (target === undefined) throw new PluginToolError("Provide user_id, or reply to that admin's message and ask again.");
      if (args.custom_title === undefined) throw new PluginToolError("set_title requires custom_title (an empty string clears the title).");
      await call<boolean>(ctx, "setChatAdministratorCustomTitle", { user_id: target, custom_title: args.custom_title });
      return { ok: true, action: "set_title", userId: String(target), customTitle: args.custom_title };
    },
  });

  const manageTopic = defineChannelTool({
    name: "tg_manage_topic",
    description:
      "Manage forum topics of the current Telegram group: create (name, optional icon_color), edit (name and/or icon), close, reopen or delete. " +
      "topic_id defaults to the topic the request was posted in. delete removes the topic with all its messages.",
    schema: z.object({
      action: z.enum(["create", "edit", "close", "reopen", "delete"]),
      topic_id: positiveId.optional().describe("message_thread_id of the topic (edit/close/reopen/delete)"),
      name: z.string().trim().min(1).max(128).optional().describe("Topic name (create, edit)"),
      icon_color: z.number().int().refine((c) => (TOPIC_ICON_COLORS as readonly number[]).includes(c), "not an allowed topic colour")
        .optional().describe(`create: icon colour (RGB integer), one of ${TOPIC_ICON_COLORS.join(", ")}`),
      icon_custom_emoji_id: z.string().trim().max(64).optional().describe("Custom emoji id of the topic icon (create, edit; empty removes it on edit)"),
    }),
    anyOf: ["mod"],
    scopes: ["chat"],
    async execute(args, ctx) {
      if (args.action === "create") {
        if (!args.name) throw new PluginToolError("create requires name.");
        const topic = await call<TgForumTopic>(ctx, "createForumTopic", {
          name: args.name,
          ...(args.icon_color !== undefined ? { icon_color: args.icon_color } : {}),
          ...(args.icon_custom_emoji_id ? { icon_custom_emoji_id: args.icon_custom_emoji_id } : {}),
        });
        return { ok: true, action: "create", topicId: String(topic.message_thread_id), name: topic.name };
      }
      const topicId = args.topic_id ?? (ctx.turn?.threadId && /^\d{1,20}$/.test(ctx.turn.threadId) ? Number(ctx.turn.threadId) : undefined);
      if (topicId === undefined) throw new PluginToolError(`${args.action} requires topic_id, or run the command inside that topic.`);
      switch (args.action) {
        case "edit":
          if (args.name === undefined && args.icon_custom_emoji_id === undefined) throw new PluginToolError("edit requires name or icon_custom_emoji_id.");
          await call<boolean>(ctx, "editForumTopic", {
            message_thread_id: topicId,
            ...(args.name !== undefined ? { name: args.name } : {}),
            ...(args.icon_custom_emoji_id !== undefined ? { icon_custom_emoji_id: args.icon_custom_emoji_id } : {}),
          });
          break;
        case "close":
          await call<boolean>(ctx, "closeForumTopic", { message_thread_id: topicId });
          break;
        case "reopen":
          await call<boolean>(ctx, "reopenForumTopic", { message_thread_id: topicId });
          break;
        case "delete":
          await call<boolean>(ctx, "deleteForumTopic", { message_thread_id: topicId });
          break;
      }
      return { ok: true, action: args.action, topicId: String(topicId) };
    },
  });

  const stickerSets = new Map<string, { at: number; set: TgStickerSet }>();

  /** A sticker set by name, remembered for a few minutes: a "send" after a "list" needs no second lookup. */
  async function stickerSet(ctx: PluginToolContext, name: string): Promise<TgStickerSet> {
    if (ctx.chat.instanceId !== instanceId) {
      throw new PluginToolError("This tool only works in conversations of the Telegram bot it belongs to.");
    }
    const key = name.toLowerCase();
    const known = stickerSets.get(key);
    if (known && Date.now() - known.at < STICKER_SET_TTL_MS) return known.set;
    let set: TgStickerSet;
    try {
      set = await api.call<TgStickerSet>("getStickerSet", { name }, { signal: ctx.signal });
    } catch (err) {
      if (err instanceof TelegramApiError) throw new PluginToolError(`Telegram refused getStickerSet: ${err.description}`);
      throw err;
    }
    stickerSets.delete(key);
    stickerSets.set(key, { at: Date.now(), set });
    while (stickerSets.size > STICKER_SET_CACHE) stickerSets.delete(stickerSets.keys().next().value!);
    return set;
  }

  /** The bytes of one sticker picture, or nothing when Telegram does not serve it or it is too large to show. */
  async function stickerPicture(ctx: PluginToolContext, fileId: string, size: number | undefined): Promise<Uint8Array | undefined> {
    if (size !== undefined && size > MAX_STICKER_VIEW_BYTES) return undefined;
    try {
      // A flood wait is not sat out inside a tool call.
      const file = await api.call<{ file_path?: string; file_size?: number }>("getFile", { file_id: fileId }, { signal: ctx.signal, maxRetryAfterSec: 2 });
      if (!file.file_path || (file.file_size ?? 0) > MAX_STICKER_VIEW_BYTES) return undefined;
      const res = await api.download(file.file_path, ctx.signal);
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return undefined;
      }
      return await readCapped(res, MAX_STICKER_VIEW_BYTES);
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      return undefined;
    }
  }

  const sticker = defineChannelTool({
    name: "tg_sticker",
    description:
      "Telegram stickers. list: show a sticker set (its numbered stickers with their emoji). view: look at the pictures of a set, " +
      "a few at a time starting at number (an animated sticker is shown as a still). send: post one sticker of a set to the current chat, " +
      "chosen by number or by emoji (one of the matching stickers, at random). set is the set's short name or its https://t.me/addstickers/<name> link; " +
      "a sticker someone sent appears in the conversation as [… set=<name>]. Remember a set the user likes by saving its name.",
    schema: z.object({
      action: z.enum(["list", "view", "send"]),
      set: z.string().trim().min(1).max(160).describe("Sticker set short name or addstickers link"),
      number: z.number().int().min(1).max(200).optional().describe("send: which sticker of the set, counted from 1 as list shows them. view: the first sticker to look at (default 1)"),
      emoji: z.string().trim().min(1).max(16).optional().describe("send: pick a sticker that stands for this emoji"),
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
          stickers: set.stickers.map((s, i) => `${i + 1} ${s.emoji ?? "?"}`).join(", "),
        };
      }
      if (args.action === "view") {
        const first = args.number ?? 1;
        if (first > set.stickers.length) throw new PluginToolError(`Set ${set.name} has ${set.stickers.length} stickers.`);
        // An older core, a model without vision or a turn that already carries its images: nothing can be shown.
        if (!ctx.images || ctx.images.remaining < 1) {
          throw new PluginToolError("The pictures cannot be shown here: the model that answers cannot see images, or this turn already carries as many as it may. Use action list for the emoji.");
        }
        const shown: string[] = [];
        const skipped: number[] = [];
        const tries = ctx.images.remaining + STICKER_VIEW_SPARE_TRIES;
        let next = first;
        for (; next <= set.stickers.length && next - first < tries && ctx.images.remaining > 0; next++) {
          const item = set.stickers[next - 1]!;
          const still = item.is_animated || item.is_video ? item.thumbnail : { file_id: item.file_id, file_size: item.file_size };
          const bytes = still ? await stickerPicture(ctx, still.file_id, still.file_size) : undefined;
          // The host numbers the images of the whole turn; an older answer of `true` counts from one.
          const image = bytes ? ctx.images.attach(bytes) : false;
          if (image) shown.push(`image ${typeof image === "number" ? image : shown.length + 1} = sticker ${next} ${item.emoji ?? "?"}`);
          else skipped.push(next);
        }
        return {
          ok: true,
          set: set.name,
          count: set.stickers.length,
          shown: shown.join(", "),
          ...(skipped.length ? { notShown: skipped.join(", ") } : {}),
          ...(next <= set.stickers.length ? { more: `view again with number ${next} for the next ones` } : {}),
        };
      }
      let index: number;
      if (args.number !== undefined) {
        if (args.number > set.stickers.length) throw new PluginToolError(`Set ${set.name} has ${set.stickers.length} stickers.`);
        index = args.number - 1;
      } else if (args.emoji) {
        const want = bareEmoji(args.emoji);
        const matches = set.stickers.flatMap((s, i) => (s.emoji && bareEmoji(s.emoji) === want ? [i] : []));
        if (!matches.length) throw new PluginToolError(`Set ${set.name} has no sticker for ${args.emoji}. Use action list to see what it has.`);
        index = matches[Math.floor(Math.random() * matches.length)]!;
      } else {
        throw new PluginToolError("send requires number or emoji.");
      }
      const chosen = set.stickers[index]!;
      return send(ctx, "sendSticker", { sticker: chosen.file_id, ...threadOf(ctx) }, () => ({ set: set.name, number: index + 1, emoji: chosen.emoji ?? null }));
    },
  });

  const sendChecklist = defineChannelTool({
    name: "tg_send_checklist",
    description:
      "Send a checklist (title plus 1–30 tasks) to the current Telegram chat. Telegram only allows this on behalf of a connected " +
      "business account, so business_connection_id is required.",
    schema: z.object({
      business_connection_id: z.string().trim().min(1).max(128).optional().describe("Telegram Business connection to send through (required)"),
      title: z.string().trim().min(1).max(255).describe("Checklist title (1–255 characters)"),
      tasks: z.array(z.string().trim().min(1).max(100)).min(1).max(30).describe("Task texts (1–100 characters each)"),
      others_can_add_tasks: z.boolean().optional(),
      others_can_mark_tasks_as_done: z.boolean().optional(),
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
          ...(args.others_can_add_tasks !== undefined ? { others_can_add_tasks: args.others_can_add_tasks } : {}),
          ...(args.others_can_mark_tasks_as_done !== undefined ? { others_can_mark_tasks_as_done: args.others_can_mark_tasks_as_done } : {}),
        },
      }, () => ({ tasks: args.tasks.length }));
    },
  });

  return [
    sendLocation, sendDice, deleteMessages, banSenderChat, setChatInfo, setChatPermissions,
    manageInviteLink, manageAdmin, manageTopic, sendChecklist, sticker,
  ] as ChannelToolSpec[];
}
