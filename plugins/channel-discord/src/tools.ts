/**
 * Discord-native tools of one channel instance (`ChannelAdapter.tools`).
 *
 * Every tool closes over that instance's REST client and acts only on the
 * conversation it is called from: the channel comes from the trusted tool
 * context (`ctx.chat.chatId`, `ctx.turn.threadId`), never from model
 * arguments. RBAC (`anyOf`, `scopes`) is enforced by the host executor before
 * `execute` runs.
 */
import { defineChannelTool, PluginToolError, z, type ChannelToolSpec, type ToolContext } from "@tgseek/sdk";
import { CHANNEL, DiscordApiError, isThread, PERM, type DChannel, type DGuild, type DMessage, type DRole, type DiscordRest } from "./rest.ts";

/** Names of every native tool, as listed in `permissions.tools`. */
export const DISCORD_TOOL_NAMES = ["discord_manage_role", "discord_manage_thread", "discord_send_embed"] as const;

/** Role permissions a moderator may not hand out through the bot (only an owner may). */
const PRIVILEGED = PERM.ADMINISTRATOR | PERM.MANAGE_GUILD | PERM.MANAGE_ROLES | PERM.MANAGE_CHANNELS | PERM.MANAGE_WEBHOOKS
  | PERM.BAN_MEMBERS | PERM.KICK_MEMBERS | PERM.MODERATE_MEMBERS | PERM.MANAGE_MESSAGES | PERM.MANAGE_THREADS;

const snowflake = z.string().trim().regex(/^\d{15,22}$/, "a Discord id");

export interface DiscordToolDeps {
  instanceId: string;
  rest: DiscordRest;
  /** Cached or fetched channel; undefined when unknown. */
  resolveChannel(id: string): Promise<DChannel | undefined>;
  /** The server a guild channel belongs to (roles included). */
  guildOf(chatId: string): Promise<DGuild>;
  /** The Discord channel to post into for a tgseek chat id (a channel, or a DM peer's user id). */
  targetChannel(chatId: string, threadId?: string): Promise<string>;
  /** Remembers where a message the bot posted lives. */
  remember(messageId: string, channelId: string): void;
}

/** `#5865F2`, `5865F2`, `0x5865F2` or a number → a 24-bit colour. */
export function parseColor(value: string | number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number") return value;
  const hex = /^(?:#|0x)?([0-9a-f]{6})$/i.exec(value.trim())?.[1];
  if (!hex) throw new PluginToolError("color 需要是 #RRGGBB 形式的十六进制颜色。");
  return Number.parseInt(hex, 16);
}

export function createDiscordTools(deps: DiscordToolDeps): ChannelToolSpec[] {
  const { rest } = deps;

  function ownInstance(ctx: ToolContext): void {
    if (ctx.chat.instanceId !== deps.instanceId) throw new PluginToolError("这个工具只能在它所属的 Discord 机器人的会话里使用。");
  }

  /** Platform refusals become tool errors the model can act on. */
  async function call<T>(label: string, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      if (err instanceof DiscordApiError) throw new PluginToolError(`Discord 拒绝了 ${label}：${err.description}`);
      throw err;
    }
  }

  /** A thread of the current conversation: from arguments or the trigger's thread, checked against its parent. */
  async function threadOf(ctx: ToolContext, id: string | undefined): Promise<DChannel> {
    const threadId = id ?? ctx.turn?.threadId;
    if (!threadId) throw new PluginToolError("请提供 thread_id，或在要操作的帖子 / 线程里下达指令。");
    const thread = await deps.resolveChannel(threadId);
    if (!thread || !isThread(thread.type) || thread.parent_id !== ctx.chat.chatId) {
      throw new PluginToolError("只能操作当前频道里的线程。");
    }
    return thread;
  }

  const manageThread = defineChannelTool({
    name: "discord_manage_thread",
    description:
      "Create, rename, archive or unarchive a thread in the current Discord channel. create: name (optional message_id starts the thread from that message; in a forum channel the first post uses initial_message). " +
      "Other actions use thread_id or the thread the request was sent in.",
    schema: z.object({
      action: z.enum(["create", "rename", "archive", "unarchive"]),
      name: z.string().trim().min(1).max(100).optional().describe("Thread name (create, rename)"),
      thread_id: snowflake.optional().describe("Thread to change; default: the thread of the request"),
      message_id: snowflake.optional().describe("create: start the thread from this message of the channel"),
      initial_message: z.string().trim().min(1).max(2000).optional().describe("create in a forum channel: text of the first post"),
      private: z.boolean().optional().describe("create: a private thread (text channels only)"),
      auto_archive_minutes: z.union([z.literal(60), z.literal(1440), z.literal(4320), z.literal(10080)]).optional().describe("Minutes of inactivity before archiving"),
      lock: z.boolean().optional().describe("archive: also lock the thread so only moderators can unarchive it"),
    }),
    anyOf: ["mod"],
    scopes: ["chat"],
    async execute(args, ctx) {
      ownInstance(ctx);
      const chatId = ctx.chat.chatId;
      if (args.action === "create") {
        if (!args.name) throw new PluginToolError("创建线程需要提供 name。");
        const parent = await deps.resolveChannel(chatId);
        if (!parent?.guild_id) throw new PluginToolError("只能在服务器频道里创建线程。");
        const archive = args.auto_archive_minutes ? { auto_archive_duration: args.auto_archive_minutes } : {};
        let thread: DChannel;
        if (parent.type === CHANNEL.GUILD_FORUM || parent.type === CHANNEL.GUILD_MEDIA) {
          thread = await call("创建帖子", () => rest.post<DChannel>(`/channels/${chatId}/threads`, {
            name: args.name, ...archive, message: { content: args.initial_message ?? args.name, allowed_mentions: { parse: [] } },
          }, { reason: "tgseek: create thread" }));
        } else if (args.message_id) {
          thread = await call("创建线程", () => rest.post<DChannel>(`/channels/${chatId}/messages/${args.message_id}/threads`, { name: args.name, ...archive }, { reason: "tgseek: create thread" }));
        } else {
          thread = await call("创建线程", () => rest.post<DChannel>(`/channels/${chatId}/threads`, {
            name: args.name, ...archive, type: args.private ? CHANNEL.PRIVATE_THREAD : CHANNEL.PUBLIC_THREAD,
          }, { reason: "tgseek: create thread" }));
        }
        return { ok: true, action: "created", threadId: thread.id, name: thread.name ?? args.name };
      }
      const thread = await threadOf(ctx, args.thread_id);
      if (args.action === "rename") {
        if (!args.name) throw new PluginToolError("重命名需要提供 name。");
        await call("重命名线程", () => rest.patch(`/channels/${thread.id}`, { name: args.name }, { reason: "tgseek: rename thread" }));
        return { ok: true, action: "renamed", threadId: thread.id, name: args.name };
      }
      const archived = args.action === "archive";
      await call(archived ? "归档线程" : "取消归档", () => rest.patch(`/channels/${thread.id}`, {
        archived,
        ...(archived && args.lock !== undefined ? { locked: args.lock } : {}),
        ...(!archived ? { locked: false } : {}),
        ...(args.auto_archive_minutes ? { auto_archive_duration: args.auto_archive_minutes } : {}),
      }, { reason: `tgseek: ${args.action} thread` }));
      return { ok: true, action: archived ? "archived" : "unarchived", threadId: thread.id };
    },
  });

  const manageRole = defineChannelTool({
    name: "discord_manage_role",
    description:
      "Add a server role to a member, or remove it. role is a role id or exact role name; user_id defaults to the author of the replied-to message. " +
      "Roles with moderator or admin permissions can only be handed out by an owner.",
    schema: z.object({
      action: z.enum(["add", "remove"]),
      role: z.string().trim().min(1).max(100).describe("Role id or exact role name"),
      user_id: snowflake.optional().describe("Member; default: the author of the replied-to message"),
      reason: z.string().trim().max(200).optional().describe("Audit log reason"),
    }),
    anyOf: ["mod"],
    scopes: ["chat"],
    async execute(args, ctx) {
      ownInstance(ctx);
      const userId = args.user_id ?? ctx.turn?.replyToUserId;
      if (!userId) throw new PluginToolError("请提供 user_id，或「回复」目标成员的消息后再下达指令。");
      const guild = await call("读取服务器", () => deps.guildOf(ctx.chat.chatId));
      const roles = guild.roles ?? [];
      const wanted = args.role.replace(/^<@&(\d+)>$/, "$1");
      const role: DRole | undefined = roles.find((r) => r.id === wanted) ?? roles.filter((r) => r.name === wanted).at(0);
      if (!role) throw new PluginToolError(`这个服务器没有名为「${args.role}」的身份组。`);
      if (role.id === guild.id) throw new PluginToolError("@everyone 不能被添加或移除。");
      if (role.managed) throw new PluginToolError("这个身份组由集成（机器人 / 订阅）管理，不能手动分配。");
      if ((BigInt(role.permissions) & PRIVILEGED) !== 0n && !ctx.caller.isOwner) {
        throw new PluginToolError("这个身份组带有管理权限，只有机器人主人可以分配或移除。");
      }
      const path = `/guilds/${guild.id}/members/${userId}/roles/${role.id}`;
      const reason = `tgseek: ${args.reason ?? `${args.action} role`}`;
      if (args.action === "add") await call("添加身份组", () => rest.put(path, undefined, { reason }));
      else await call("移除身份组", () => rest.delete(path, { reason }));
      return { ok: true, action: args.action === "add" ? "added" : "removed", userId, roleId: role.id, role: role.name };
    },
  });

  const sendEmbed = defineChannelTool({
    name: "discord_send_embed",
    description:
      "Send a rich Discord embed to the current conversation: title, description (Markdown), color (#RRGGBB), url, up to 25 fields and a footer.",
    schema: z.object({
      title: z.string().trim().min(1).max(256).optional(),
      description: z.string().trim().min(1).max(4096).optional().describe("Markdown body"),
      color: z.union([z.string().trim().max(10), z.number().int().min(0).max(0xffffff)]).optional().describe("#RRGGBB"),
      url: z.url({ protocol: /^https?$/ }).max(2048).optional().describe("Link of the title"),
      fields: z.array(z.object({
        name: z.string().trim().min(1).max(256),
        value: z.string().trim().min(1).max(1024),
        inline: z.boolean().optional(),
      })).max(25).optional(),
      footer: z.string().trim().min(1).max(2048).optional(),
    }),
    anyOf: ["chat"],
    scopes: ["chat", "dm"],
    async execute(args, ctx) {
      ownInstance(ctx);
      if (!args.title && !args.description && !args.fields?.length) throw new PluginToolError("embed 至少需要 title、description 或 fields 之一。");
      const total = (args.title?.length ?? 0) + (args.description?.length ?? 0) + (args.footer?.length ?? 0)
        + (args.fields ?? []).reduce((n, f) => n + f.name.length + f.value.length, 0);
      if (total > 6000) throw new PluginToolError("embed 的文字总长度不能超过 6000 个字符。");
      const embed = {
        ...(args.title ? { title: args.title } : {}),
        ...(args.description ? { description: args.description } : {}),
        ...(args.url ? { url: args.url } : {}),
        ...(args.color !== undefined ? { color: parseColor(args.color) } : {}),
        ...(args.fields?.length ? { fields: args.fields.map((f) => ({ name: f.name, value: f.value, inline: f.inline ?? false })) } : {}),
        ...(args.footer ? { footer: { text: args.footer } } : {}),
      };
      const channelId = await call("发送 embed", () => deps.targetChannel(ctx.chat.chatId, ctx.turn?.threadId));
      const sent = await call("发送 embed", () => rest.post<DMessage>(`/channels/${channelId}/messages`, { embeds: [embed], allowed_mentions: { parse: [] } }));
      deps.remember(sent.id, channelId);
      return { ok: true, messageId: sent.id };
    },
  });

  return [manageRole, manageThread, sendEmbed];
}
