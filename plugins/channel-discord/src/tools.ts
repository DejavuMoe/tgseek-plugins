/**
 * Discord-native tools of one channel instance (`ChannelAdapter.tools`).
 *
 * Every tool closes over that instance's REST client and acts only on the
 * conversation it is called from: the channel comes from the trusted tool
 * context (`ctx.chat.chatId`, `ctx.turn.threadId`), never from model
 * arguments. RBAC (`anyOf`, `scopes`) is enforced by the host executor before
 * `execute` runs.
 */
import { ChannelToolResult, defineChannelTool, PluginToolError, z, type ChannelToolSpec, type ToolContext } from "@tgseek/sdk";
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
  if (!hex) throw new PluginToolError("color must be a hex color of the form #RRGGBB.");
  return Number.parseInt(hex, 16);
}

export function createDiscordTools(deps: DiscordToolDeps): ChannelToolSpec[] {
  const { rest } = deps;

  function ownInstance(ctx: ToolContext): void {
    if (ctx.chat.instanceId !== deps.instanceId) throw new PluginToolError("This tool only works in conversations of the Discord bot it belongs to.");
  }

  /** Platform refusals become tool errors the model can act on. */
  async function call<T>(label: string, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      if (err instanceof DiscordApiError) throw new PluginToolError(`Discord refused to ${label}: ${err.description}`);
      throw err;
    }
  }

  /** Only the POST can leave delivery in doubt. Lookups and validation happen before this point. */
  async function postText<T extends { id: string }>(targetScopeKey: string, label: string, send: () => Promise<T>, data: (sent: T) => unknown) {
    let sent: T;
    try {
      sent = await send();
      if (typeof sent?.id !== "string" || !sent.id) throw new Error("Missing Discord receipt");
    } catch (err) {
      if (err instanceof DiscordApiError && err.status >= 400 && err.status < 500) {
        throw new PluginToolError(`Discord refused to ${label}: ${err.description}`);
      }
      return new ChannelToolResult({ ok: false, uncertain: true, error: "Discord did not confirm delivery. Do not retry." },
        { targetScopeKey, kind: "text", certainty: "uncertain" });
    }
    return new ChannelToolResult(data(sent), { targetScopeKey, kind: "text", certainty: "sent" });
  }

  /** A thread of the current conversation: from arguments or the trigger's thread, checked against its parent. */
  async function threadOf(ctx: ToolContext, id: string | undefined): Promise<DChannel> {
    const threadId = id ?? ctx.turn?.threadId;
    if (!threadId) throw new PluginToolError("Provide thread_id, or run the command inside the post / thread to act on.");
    const thread = await deps.resolveChannel(threadId);
    if (!thread || !isThread(thread.type) || thread.parent_id !== ctx.chat.chatId) {
      throw new PluginToolError("Only threads of the current channel can be acted on.");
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
        if (!args.name) throw new PluginToolError("Creating a thread requires name.");
        const parent = await deps.resolveChannel(chatId);
        if (!parent?.guild_id) throw new PluginToolError("Threads can only be created in a server channel.");
        const archive = args.auto_archive_minutes ? { auto_archive_duration: args.auto_archive_minutes } : {};
        const created = (thread: DChannel) => ({ ok: true, action: "created", threadId: thread.id, name: thread.name ?? args.name });
        if (parent.type === CHANNEL.GUILD_FORUM || parent.type === CHANNEL.GUILD_MEDIA) {
          return postText(ctx.chat.scopeKey, "create the post", () => rest.post<DChannel>(`/channels/${chatId}/threads`, {
            name: args.name, ...archive, message: { content: args.initial_message ?? args.name, allowed_mentions: { parse: [] } },
          }, { reason: "tgseek: create thread" }), created);
        }
        let thread: DChannel;
        if (args.message_id) {
          thread = await call("create the thread", () => rest.post<DChannel>(`/channels/${chatId}/messages/${args.message_id}/threads`, { name: args.name, ...archive }, { reason: "tgseek: create thread" }));
        } else {
          thread = await call("create the thread", () => rest.post<DChannel>(`/channels/${chatId}/threads`, {
            name: args.name, ...archive, type: args.private ? CHANNEL.PRIVATE_THREAD : CHANNEL.PUBLIC_THREAD,
          }, { reason: "tgseek: create thread" }));
        }
        return created(thread);
      }
      const thread = await threadOf(ctx, args.thread_id);
      if (args.action === "rename") {
        if (!args.name) throw new PluginToolError("Renaming requires name.");
        await call("rename the thread", () => rest.patch(`/channels/${thread.id}`, { name: args.name }, { reason: "tgseek: rename thread" }));
        return { ok: true, action: "renamed", threadId: thread.id, name: args.name };
      }
      const archived = args.action === "archive";
      await call(archived ? "archive the thread" : "unarchive the thread", () => rest.patch(`/channels/${thread.id}`, {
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
      if (!userId) throw new PluginToolError("Provide user_id, or reply to the member's message and ask again.");
      const guild = await call("read the server", () => deps.guildOf(ctx.chat.chatId));
      const roles = guild.roles ?? [];
      const wanted = args.role.replace(/^<@&(\d+)>$/, "$1");
      const role: DRole | undefined = roles.find((r) => r.id === wanted) ?? roles.filter((r) => r.name === wanted).at(0);
      if (!role) throw new PluginToolError(`This server has no role named "${args.role}".`);
      if (role.id === guild.id) throw new PluginToolError("@everyone cannot be added or removed.");
      if (role.managed) throw new PluginToolError("This role is managed by an integration (bot / subscription) and cannot be assigned manually.");
      if ((BigInt(role.permissions) & PRIVILEGED) !== 0n && !ctx.caller.isOwner) {
        throw new PluginToolError("This role has administrative permissions; only the bot owner can assign or remove it.");
      }
      const path = `/guilds/${guild.id}/members/${userId}/roles/${role.id}`;
      const reason = `tgseek: ${args.reason ?? `${args.action} role`}`;
      if (args.action === "add") await call("add the role", () => rest.put(path, undefined, { reason }));
      else await call("remove the role", () => rest.delete(path, { reason }));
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
      if (!args.title && !args.description && !args.fields?.length) throw new PluginToolError("An embed needs at least one of title, description or fields.");
      const total = (args.title?.length ?? 0) + (args.description?.length ?? 0) + (args.footer?.length ?? 0)
        + (args.fields ?? []).reduce((n, f) => n + f.name.length + f.value.length, 0);
      if (total > 6000) throw new PluginToolError("The total text length of an embed cannot exceed 6000 characters.");
      const embed = {
        ...(args.title ? { title: args.title } : {}),
        ...(args.description ? { description: args.description } : {}),
        ...(args.url ? { url: args.url } : {}),
        ...(args.color !== undefined ? { color: parseColor(args.color) } : {}),
        ...(args.fields?.length ? { fields: args.fields.map((f) => ({ name: f.name, value: f.value, inline: f.inline ?? false })) } : {}),
        ...(args.footer ? { footer: { text: args.footer } } : {}),
      };
      const channelId = await call("send the embed", () => deps.targetChannel(ctx.chat.chatId, ctx.turn?.threadId));
      // DMs are scoped by peer id and threads by parent channel, as in inbound normalization.
      let targetScopeKey = ctx.chat.scopeKey;
      if (ctx.chat.type !== "dm" && channelId !== ctx.chat.chatId) {
        const channel = await call("resolve the target", () => deps.resolveChannel(channelId));
        const parentId = channel && isThread(channel.type) ? channel.parent_id : undefined;
        targetScopeKey = `${deps.instanceId}:chat:${parentId ?? channelId}`;
      }
      return postText(targetScopeKey, "send the embed", () => rest.post<DMessage>(`/channels/${channelId}/messages`, {
        embeds: [embed], allowed_mentions: { parse: [] },
      }), (sent) => {
        deps.remember(sent.id, channelId);
        return { ok: true, messageId: sent.id };
      });
    },
  });

  return [manageRole, manageThread, sendEmbed];
}
