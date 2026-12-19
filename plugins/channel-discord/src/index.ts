/**
 * Discord channel for tgseek: Gateway WebSocket (heartbeat, resume, intents)
 * plus an optional Interactions endpoint verified with Ed25519; streaming by
 * throttled edits, button components, join verification, moderation,
 * inbound files, media uploads, reactions, native polls, threads and forum
 * posts, and Discord-native tools (threads, roles, embeds).
 *
 * One instance is one bot application. Its token is a vault secret released
 * to `channel:<instanceId>`; the instance settings only name it.
 */
import {
  CHAT_ACTIONS,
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
  type InboundAttachment,
  type InboundImage,
  type OutboundMedia,
  type OutboundMessage,
  type OutboundOptions,
  type OutboundPoll,
} from "@tgseek/sdk";
import { waitReady, DraftPreviews, errorMessage, fromHex, Inbound, json, mediaCaption, readCapped, text, TtlMap, uploadFilename, utf8, type ChannelWebSocketLike } from "../../../lib/common.ts";
import { DiscordGateway } from "./gateway.ts";
import { displayName, normalizeInteraction, normalizeMessage, normalizeReaction, type DiscordNormalizeContext } from "./normalize.ts";
import {
  CHANNEL, DiscordApiError, DiscordRest, INTENT, PERM,
  type DAttachment, type DChannel, type DGuild, type DInteraction, type DMember, type DMessage, type DReactionEvent, type DRole, type DUser,
} from "./rest.ts";
import { createDiscordTools, DISCORD_TOOL_NAMES } from "./tools.ts";

export { DISCORD_TOOL_NAMES } from "./tools.ts";

export const PLATFORM = "discord";
export const MAX_MESSAGE = 2000;
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
/** Cap of one inbound file download (voice, document, sticker). */
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
/** Discord polls: at most 10 answers of 55 characters, open 1–768 hours. */
const POLL_MAX_ANSWERS = 10;
const POLL_MAX_ANSWER_CHARS = 55;
const POLL_MAX_HOURS = 768;
const DRAFT_INTERVAL_MS = 1000;
const MAX_TIMEOUT_MS = 28 * 86_400_000 - 60_000;
const MAX_CUSTOM_ID = 100;
/** Message flags. */
const SUPPRESS_EMBEDS = 1 << 2;
const SUPPRESS_NOTIFICATIONS = 1 << 12;
const EPHEMERAL = 1 << 6;
const IS_VOICE_MESSAGE = 1 << 13;
/** A flat waveform (Discord requires one for voice messages; tgseek does not analyse the audio). */
const VOICE_WAVEFORM = btoa(String.fromCharCode(...new Uint8Array(64).fill(32)));

/** A unicode emoji, `<:name:id>` / `<a:name:id>` or `name:id` → the path segment of the reactions API. */
export function reactionPath(emoji: string): string {
  const custom = /^<a?:([A-Za-z0-9_~-]{1,32}):(\d{15,22})>$/.exec(emoji) ?? /^([A-Za-z0-9_~-]{1,32}):(\d{15,22})$/.exec(emoji);
  return encodeURIComponent(custom ? `${custom[1]}:${custom[2]}` : emoji);
}

const snowflake = z.string().regex(/^\d{15,22}$/, "a Discord id");

export const DiscordConfig = z.object({
  tokenSecret: z.string().min(1).max(64).describe("Vault secret (kind discord_bot_token) that holds the bot token"),
  publicKey: z.string().regex(/^[0-9a-fA-F]{64}$/, "the application's 64-character hex public key").optional()
    .describe("Application public key; enables the Interactions endpoint at the instance webhook URL"),
  memberIntent: z.boolean().default(true).describe("Server Members intent (privileged): join events for verification"),
  messageContentIntent: z.boolean().default(true).describe("Message Content intent (privileged): read messages that do not mention the bot"),
  verifyChannelId: snowflake.optional().describe("Channel for join verification prompts; default: each server's system channel"),
  quarantineRoleId: snowflake.optional().describe("Role used to mute members; default: Discord timeouts"),
  streaming: z.boolean().default(true).describe("Stream replies by editing a preview message"),
});
export type DiscordConfig = z.output<typeof DiscordConfig>;

export const CAPABILITIES = {
  richFormat: "markdown",
  maxMessageLength: MAX_MESSAGE,
  supportsThreads: true,
  supportsEdit: true,
  supportsDelete: true,
  supportsFiles: true,
  supportsTyping: true,
  supportsButtons: true,
  supportsModeration: true,
} as const;

export interface DiscordModeration extends ChannelModeration {
  pin(chatId: string, messageId: string): Promise<void>;
  unpin(chatId: string, messageId: string): Promise<void>;
}

const ADMIN_PERMS = PERM.ADMINISTRATOR | PERM.MANAGE_GUILD | PERM.KICK_MEMBERS | PERM.BAN_MEMBERS | PERM.MODERATE_MEMBERS | PERM.MANAGE_MESSAGES;

/** Verifies an interaction request: Ed25519 over `timestamp + body` with the application public key. */
export async function verifyInteraction(publicKeyHex: string, signatureHex: string, timestamp: string, body: Uint8Array): Promise<boolean> {
  const key = fromHex(publicKeyHex);
  const signature = fromHex(signatureHex);
  if (!key || key.length !== 32 || !signature || signature.length !== 64 || !/^\d{1,13}$/.test(timestamp)
    || Math.abs(Date.now() - Number(timestamp) * (timestamp.length > 10 ? 1 : 1000)) > 5 * 60_000) return false;
  try {
    const cryptoKey = await crypto.subtle.importKey("raw", key as BufferSource, { name: "Ed25519" }, false, ["verify"]);
    const message = new Uint8Array(utf8(timestamp).length + body.length);
    message.set(utf8(timestamp));
    message.set(body, utf8(timestamp).length);
    return await crypto.subtle.verify("Ed25519", cryptoKey, signature as BufferSource, message as BufferSource);
  } catch {
    return false;
  }
}

export function createDiscordInstance(ctx: ChannelInstanceContext<DiscordConfig>, deps: { connect?: (url: string) => WebSocket } = {}): ChannelAdapter {
  const config = ctx.config;
  const token = ctx.secrets.resolve(config.tokenSecret);
  const rest = new DiscordRest(ctx.http, token);
  const inbound = new Inbound(ctx);
  const channels = new TtlMap<string, DChannel>(24 * 60 * 60_000, 20_000);
  const guilds = new TtlMap<string, DGuild>(24 * 60 * 60_000, 5_000);
  const dmChannels = new TtlMap<string, string>(24 * 60 * 60_000, 10_000);
  /** Where a message lives (threads and DMs differ from the tgseek chat id). */
  const messageChannel = new TtlMap<string, string>(7 * 86_400_000, 20_000);
  const interactions = new TtlMap<string, { token: string; applicationId: string }>(14 * 60_000);
  const aliases = new TtlMap<string, string>(7 * 86_400_000, 20_000);
  const admins = new TtlMap<string, Set<string>>(24 * 60 * 60_000, 10_000);
  const interactionReplay = new TtlMap<string, true>(5 * 60_000, 20_000);
  let me: DUser | undefined;
  let applicationId: string | undefined;
  let running = false;
  let stopper: AbortController | undefined;
  let loop: Promise<void> | undefined;
  let aliasSeq = 0;

  const intents = INTENT.GUILDS | INTENT.GUILD_MESSAGES | INTENT.DIRECT_MESSAGES | INTENT.GUILD_MODERATION
    | INTENT.GUILD_MESSAGE_REACTIONS | INTENT.DIRECT_MESSAGE_REACTIONS
    | (config.memberIntent ? INTENT.GUILD_MEMBERS : 0) | (config.messageContentIntent ? INTENT.MESSAGE_CONTENT : 0);

  const previews = new DraftPreviews(DRAFT_INTERVAL_MS, async (_chatId, preview) => {
    const channelId = messageChannel.get(preview.messageId);
    if (channelId) await rest.delete(`/channels/${channelId}/messages/${preview.messageId}`).catch(() => undefined);
  });

  function cacheChannel(channel: DChannel, guildId?: string): void {
    channels.set(channel.id, { ...channel, ...(guildId && !channel.guild_id ? { guild_id: guildId } : {}) });
  }

  function cacheGuild(guild: DGuild): void {
    guilds.set(guild.id, { id: guild.id, name: guild.name, owner_id: guild.owner_id, system_channel_id: guild.system_channel_id, roles: guild.roles ?? [] });
    for (const channel of guild.channels ?? []) cacheChannel(channel, guild.id);
    for (const thread of guild.threads ?? []) cacheChannel(thread, guild.id);
  }

  async function resolveChannel(id: string): Promise<DChannel | undefined> {
    const cached = channels.get(id);
    if (cached) return cached;
    try {
      const channel = await rest.get<DChannel>(`/channels/${id}`);
      cacheChannel(channel);
      return channel;
    } catch (err) {
      if (err instanceof DiscordApiError && (err.status === 404 || err.status === 403 || err.code === 10003)) return undefined;
      throw err;
    }
  }

  /** The Discord channel to post into for a tgseek chat id (a channel, or a DM peer's user id). */
  async function targetChannel(chatId: string, threadId?: string): Promise<string> {
    if (threadId) return threadId;
    const dm = dmChannels.get(chatId);
    if (dm) return dm;
    if (await resolveChannel(chatId)) return chatId;
    const created = await rest.post<DChannel>("/users/@me/channels", { recipient_id: chatId });
    dmChannels.set(chatId, created.id);
    cacheChannel(created);
    return created.id;
  }

  async function guildOf(chatId: string): Promise<DGuild> {
    const channel = await resolveChannel(chatId);
    const guildId = channel?.guild_id;
    if (!guildId) throw new Error(`channel ${chatId} is not in a server`);
    let guild = guilds.get(guildId);
    if (!guild) {
      const fetched = await rest.get<DGuild>(`/guilds/${guildId}`);
      cacheGuild(fetched);
      guild = guilds.get(guildId)!;
    }
    return guild;
  }

  function rolePermissions(guild: DGuild, roleIds: readonly string[]): bigint {
    const roles = new Map((guild.roles ?? []).map((r: DRole) => [r.id, BigInt(r.permissions)]));
    let perms = roles.get(guild.id) ?? 0n; // @everyone
    for (const id of roleIds) perms |= roles.get(id) ?? 0n;
    return perms;
  }

  function isAdmin(guild: DGuild, userId: string, roleIds: readonly string[]): boolean {
    return guild.owner_id === userId || (rolePermissions(guild, roleIds) & ADMIN_PERMS) !== 0n;
  }

  function imageLoader(attachment: DAttachment): InboundImage {
    return {
      mime: attachment.content_type ?? "image/png",
      size: attachment.size,
      async load(signal) {
        const res = await ctx.http.fetch(attachment.url, { signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]) });
        if (!res.ok) throw new Error(`Discord attachment download failed (HTTP ${res.status})`);
        return readCapped(res, MAX_IMAGE_BYTES);
      },
    };
  }

  function fileLoader(url: string, meta: Omit<InboundAttachment, "load">): InboundAttachment {
    return {
      ...meta,
      async load(signal) {
        if (meta.size !== undefined && meta.size > MAX_FILE_BYTES) throw new Error(`file is larger than ${MAX_FILE_BYTES} bytes`);
        const res = await ctx.http.fetch(url, { signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]) });
        if (!res.ok) throw new Error(`Discord attachment download failed (HTTP ${res.status})`);
        return readCapped(res, MAX_FILE_BYTES);
      },
    };
  }

  const normalizeCtx = (): DiscordNormalizeContext => ({
    instanceId: ctx.instanceId,
    selfId: me?.id,
    channel: (id) => channels.get(id),
    guildName: (id) => guilds.get(id)?.name,
    image: imageLoader,
    file: fileLoader,
    resolveData: (data) => (data.startsWith("x:") ? aliases.get(data) : undefined),
  });

  function customId(data: string): string {
    if (data.length <= MAX_CUSTOM_ID) return data;
    const alias = `x:${(++aliasSeq).toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    aliases.set(alias, data);
    return alias;
  }

  function components(buttons: ButtonRows | undefined): unknown[] | undefined {
    if (buttons === undefined) return undefined;
    return buttons.slice(0, 5).map((row) => ({
      type: 1,
      components: row.slice(0, 5).flatMap((b): unknown[] => {
        const label = b.text.slice(0, 80) || "…";
        if (b.url) return [{ type: 2, style: 5, label, url: b.url }];
        if (b.data !== undefined) return [{ type: 2, style: row.length === 1 ? 1 : 2, label, custom_id: customId(b.data) }];
        return [];
      }),
    })).filter((row) => row.components.length > 0);
  }

  const content = (message: OutboundMessage) => message.text.slice(0, MAX_MESSAGE) || "\u200b";

  async function welcomeChannel(guildId: string): Promise<string | undefined> {
    if (config.verifyChannelId) return config.verifyChannelId;
    const cached = guilds.get(guildId);
    if (cached) return cached.system_channel_id ?? undefined;
    try {
      const guild = await rest.get<DGuild>(`/guilds/${guildId}`);
      cacheGuild(guild);
      return guild.system_channel_id ?? undefined;
    } catch (err) {
      ctx.log.debug("discord guild lookup for member event failed", { guildId, err: errorMessage(err) });
      return undefined;
    }
  }

  async function onMemberChange(kind: "joined" | "left", guildId: string, user: DUser): Promise<void> {
    const chatId = await welcomeChannel(guildId);
    if (!chatId) {
      ctx.log.debug("discord member event without a verification channel", { guildId });
      return;
    }
    const guild = guilds.get(guildId);
    const channel = channels.get(chatId);
    await inbound.dispatch({
      type: "member",
      event: {
        instanceId: ctx.instanceId,
        platform: PLATFORM,
        chatId,
        chatType: "group",
        chatTitle: `${guild?.name ?? guildId} #${channel?.name ?? chatId}`,
        chatUsername: null,
        kind,
        user: { id: user.id, name: displayName(user), username: user.username, isBot: Boolean(user.bot), kind: "user" },
        timestampMs: Date.now(),
      },
    });
  }

  async function acknowledge(interaction: DInteraction): Promise<void> {
    await rest.post(`/interactions/${interaction.id}/${interaction.token}/callback`, { type: 6 }, { noAuth: true });
  }

  /** Handles a button press: remembers the token for follow-ups, then reports it to the core. */
  async function onInteraction(interaction: DInteraction, viaGateway: boolean): Promise<void> {
    if (!interaction.id || interactionReplay.has(interaction.id)) return;
    interactionReplay.set(interaction.id, true);
    try {
    if (interaction.channel) cacheChannel(interaction.channel, interaction.guild_id);
    // A thread unknown to the cache must resolve to its parent channel before the press is attributed.
    else if (interaction.guild_id && interaction.channel_id && !channels.has(interaction.channel_id)) await resolveChannel(interaction.channel_id).catch(() => undefined);
    const action = normalizeInteraction(interaction, normalizeCtx());
    if (!action) return;
    if (interaction.message) messageChannel.set(interaction.message.id, interaction.channel_id ?? interaction.message.channel_id);
    if (!interaction.guild_id && interaction.channel_id) dmChannels.set(action.user.id, interaction.channel_id);
    interactions.set(interaction.id, { token: interaction.token, applicationId: interaction.application_id });
    // A gateway interaction must be acknowledged over REST within 3 s; a webhook one is answered in the HTTP response.
    if (viaGateway) await acknowledge(interaction).catch((err) => ctx.log.warn("discord interaction ack failed", { err: errorMessage(err) }));
    await inbound.dispatch({ type: "action", action });
    } catch (err) {
      interactionReplay.delete(interaction.id);
      throw err;
    }
  }

  async function onDispatch(type: string, data: unknown): Promise<void> {
    switch (type) {
      case "READY": {
        const d = data as { user: DUser; application?: { id: string }; guilds?: DGuild[] };
        me = d.user;
        applicationId = d.application?.id ?? applicationId;
        return;
      }
      case "GUILD_CREATE":
      case "GUILD_UPDATE":
        cacheGuild(data as DGuild);
        return;
      case "GUILD_DELETE":
        if (!(data as DGuild).unavailable) {
          const id = (data as DGuild).id;
          guilds.delete(id);
          for (const [channelId, channel] of channels.entries()) if (channel.guild_id === id) channels.delete(channelId);
          admins.delete(id);
        }
        return;
      case "GUILD_ROLE_CREATE":
      case "GUILD_ROLE_UPDATE": {
        const d = data as { guild_id: string; role: DRole };
        const guild = guilds.get(d.guild_id);
        if (guild) guild.roles = [...(guild.roles ?? []).filter((r) => r.id !== d.role.id), d.role];
        return;
      }
      case "CHANNEL_CREATE":
      case "CHANNEL_UPDATE":
      case "THREAD_CREATE":
      case "THREAD_UPDATE":
        cacheChannel(data as DChannel);
        return;
      case "CHANNEL_DELETE":
      case "THREAD_DELETE":
        channels.delete((data as DChannel).id);
        return;
      case "THREAD_LIST_SYNC":
        for (const thread of (data as { threads?: DChannel[] }).threads ?? []) cacheChannel(thread);
        return;
      case "MESSAGE_CREATE":
      case "MESSAGE_UPDATE": {
        const msg = data as DMessage;
        if (!msg.author || (type === "MESSAGE_UPDATE" && msg.content === undefined)) return;
        if (msg.guild_id && !channels.has(msg.channel_id)) await resolveChannel(msg.channel_id).catch(() => undefined);
        if (!msg.guild_id) dmChannels.set(msg.author.id, msg.channel_id);
        messageChannel.set(msg.id, msg.channel_id);
        const message = normalizeMessage(msg, normalizeCtx(), type === "MESSAGE_UPDATE");
        if (message) await inbound.dispatch({ type: "message", message });
        return;
      }
      case "MESSAGE_REACTION_ADD":
      case "MESSAGE_REACTION_REMOVE": {
        const d = data as DReactionEvent;
        // A thread unknown to the cache must resolve to its parent channel, as for messages.
        if (d.guild_id && d.channel_id && !channels.has(d.channel_id)) await resolveChannel(d.channel_id).catch(() => undefined);
        const reaction = normalizeReaction(d, type === "MESSAGE_REACTION_ADD", normalizeCtx());
        if (reaction) await inbound.dispatch({ type: "reaction", reaction });
        return;
      }
      case "GUILD_MEMBER_ADD": {
        const d = data as DMember & { guild_id: string; user: DUser };
        if (d.user.id !== me?.id) await onMemberChange("joined", d.guild_id, d.user);
        return;
      }
      case "GUILD_MEMBER_REMOVE": {
        const d = data as { guild_id: string; user: DUser };
        if (d.user.id !== me?.id) await onMemberChange("left", d.guild_id, d.user);
        return;
      }
      case "GUILD_MEMBER_UPDATE": {
        const d = data as DMember & { guild_id: string; user: DUser };
        const guild = guilds.get(d.guild_id);
        if (!guild) return;
        const set = admins.get(d.guild_id) ?? new Set<string>();
        admins.set(d.guild_id, set);
        const now = isAdmin(guild, d.user.id, d.roles);
        if (now === set.has(d.user.id)) return;
        if (now) set.add(d.user.id);
        else set.delete(d.user.id);
        const chatId = await welcomeChannel(d.guild_id);
        if (!chatId) return;
        await inbound.dispatch({
          type: "member",
          event: {
            instanceId: ctx.instanceId, platform: PLATFORM, chatId, chatType: "group", chatTitle: guild.name, chatUsername: null,
            kind: "updated", user: { id: d.user.id, name: displayName(d.user, d.nick), username: d.user.username, isBot: Boolean(d.user.bot) },
            adminChanged: true, timestampMs: Date.now(),
          },
        });
        return;
      }
      case "INTERACTION_CREATE":
        await onInteraction(data as DInteraction, true);
        return;
      default:
        return;
    }
  }

  async function postMessage(channelId: string, body: Record<string, unknown>): Promise<string> {
    const sent = await rest.post<DMessage>(`/channels/${channelId}/messages`, body);
    messageChannel.set(sent.id, channelId);
    return sent.id;
  }

  /** Posts one multipart message with a single file (`files[0]`). */
  async function postFile(channelId: string, payload: Record<string, unknown>, file: { name: string; bytes: Uint8Array; mime?: string }): Promise<string> {
    const form = new FormData();
    form.set("payload_json", JSON.stringify(payload));
    form.set("files[0]", new Blob([file.bytes as BlobPart], file.mime ? { type: file.mime } : {}), file.name);
    const sent = await rest.request<DMessage>("POST", `/channels/${channelId}/messages`, { form });
    messageChannel.set(sent.id, channelId);
    return sent.id;
  }

  const replyRef = (opts: OutboundOptions) => (opts.replyTo ? { message_reference: { message_id: opts.replyTo, fail_if_not_exists: false } } : {});

  /** The reaction the bot last set on a message (Discord keeps one per emoji; tgseek keeps one per message). */
  const reactions = new TtlMap<string, string>(7 * 86_400_000, 20_000);

  const port: ChannelMessagePort = {
    get identity() {
      return me
        ? { platform: PLATFORM, id: me.id, name: displayName(me), username: me.username }
        : { platform: PLATFORM, id: ctx.instanceId, name: ctx.name };
    },

    async send(chatId: string, message: OutboundMessage, opts: OutboundOptions = {}) {
      const channelId = await targetChannel(chatId, opts.threadId);
      const rows = components(opts.buttons);
      const preview = await previews.take(chatId, opts.threadId, message.text, opts.draftId);
      if (preview) {
        try {
          await rest.patch(`/channels/${channelId}/messages/${preview.messageId}`, { content: content(message), components: rows ?? [], flags: SUPPRESS_EMBEDS });
          return preview.messageId;
        } catch (err) {
          ctx.log.debug("discord preview adoption failed", { err: errorMessage(err) });
          await rest.delete(`/channels/${channelId}/messages/${preview.messageId}`).catch(() => undefined);
        }
      }
      return postMessage(channelId, {
        content: content(message),
        allowed_mentions: { parse: ["users"], replied_user: false },
        flags: SUPPRESS_EMBEDS | (opts.silent ? SUPPRESS_NOTIFICATIONS : 0),
        ...(opts.replyTo ? { message_reference: { message_id: opts.replyTo, fail_if_not_exists: false } } : {}),
        ...(rows?.length ? { components: rows } : {}),
      });
    },

    async edit(chatId, messageId, message, opts = {}) {
      const channelId = messageChannel.get(messageId) ?? (await targetChannel(chatId));
      const rows = components(opts.buttons);
      await rest.patch(`/channels/${channelId}/messages/${messageId}`, { content: content(message), ...(rows !== undefined ? { components: rows } : {}) });
    },

    async deleteMessage(chatId, messageId) {
      try {
        const channelId = messageChannel.get(messageId) ?? (await targetChannel(chatId));
        await rest.delete(`/channels/${channelId}/messages/${messageId}`);
        return true;
      } catch (err) {
        ctx.log.debug("discord delete failed", { err: errorMessage(err) });
        return false;
      }
    },

    async sendDocument(chatId, file, caption, opts = {}) {
      const channelId = await targetChannel(chatId, opts.threadId);
      const filename = uploadFilename(file.name);
      return postFile(channelId, {
        ...(caption ? { content: caption.slice(0, MAX_MESSAGE).toWellFormed() } : {}),
        attachments: [{ id: 0, filename }],
        allowed_mentions: { parse: [] },
        ...replyRef(opts),
      }, { name: filename, bytes: file.bytes });
    },

    /**
     * Uploads one media message. Discord shows every upload as an attachment;
     * an Ogg/Opus `voice` without a caption goes out as a native voice message
     * (falling back to a plain file when Discord refuses it).
     */
    async sendMedia(chatId: string, media: OutboundMedia, opts: OutboundOptions = {}): Promise<string> {
      const channelId = await targetChannel(chatId, opts.threadId);
      const rows = components(opts.buttons);
      const base = {
        allowed_mentions: { parse: [] },
        flags: opts.silent ? SUPPRESS_NOTIFICATIONS : 0,
        ...replyRef(opts),
        ...(rows?.length ? { components: rows } : {}),
      };
      const filename = uploadFilename(media.filename);
      const file = { name: filename, bytes: media.bytes, ...(media.mime ? { mime: media.mime } : {}) };
      const ogg = /^audio\/(?:ogg|opus)/.test(media.mime ?? "") || /\.(?:ogg|opus)$/i.test(filename);
      if (media.kind === "voice" && ogg && !media.caption) {
        try {
          return await postFile(channelId, {
            ...base,
            flags: base.flags | IS_VOICE_MESSAGE,
            attachments: [{ id: 0, filename, duration_secs: media.durationSec ?? 1, waveform: VOICE_WAVEFORM }],
          }, file);
        } catch (err) {
          if (!(err instanceof DiscordApiError) || err.status !== 400) throw err;
          ctx.log.debug("discord voice message refused, sending as file", { err: errorMessage(err) });
        }
      }
      const caption = mediaCaption(media);
      return postFile(channelId, {
        ...base,
        ...(caption ? { content: caption.slice(0, MAX_MESSAGE).toWellFormed() } : {}),
        attachments: [{ id: 0, filename }],
      }, file);
    },

    async react(chatId: string, messageId: string, emoji: string | null): Promise<void> {
      const channelId = messageChannel.get(messageId) ?? (await targetChannel(chatId));
      const base = `/channels/${channelId}/messages/${messageId}/reactions`;
      const previous = reactions.get(messageId);
      const value = emoji?.trim() || null;
      if (value && previous === value) return;
      // Discord stacks reactions; tgseek's model is one bot reaction per message.
      const stale = previous ? [previous]
        : value ? []
          : ((await rest.get<DMessage & { reactions?: Array<{ me?: boolean; emoji: { id: string | null; name: string | null } }> }>(`/channels/${channelId}/messages/${messageId}`)).reactions ?? [])
            .filter((r) => r.me).map((r) => (r.emoji.id ? `${r.emoji.name ?? "_"}:${r.emoji.id}` : r.emoji.name ?? "")).filter(Boolean);
      for (const old of stale) await rest.delete(`${base}/${reactionPath(old)}/@me`).catch((err) => ctx.log.debug("discord reaction removal failed", { err: errorMessage(err) }));
      if (value) {
        await rest.put(`${base}/${reactionPath(value)}/@me`);
        reactions.set(messageId, value);
      } else {
        reactions.delete(messageId);
      }
    },

    /** Posts a native Discord poll (no quiz mode, no anonymous polls: Discord always shows voters). */
    async sendPoll(chatId: string, poll: OutboundPoll, opts: OutboundOptions = {}): Promise<string> {
      if (poll.type === "quiz") throw new Error("Discord polls have no quiz mode");
      if (poll.isAnonymous === true) throw new Error("Discord polls are never anonymous: voters are visible to everyone");
      const question = poll.question.trim().slice(0, 300);
      const answers = poll.options.map((option) => option.trim()).filter(Boolean);
      if (!question) throw new Error("a poll needs a question");
      if (answers.length < 1 || answers.length > POLL_MAX_ANSWERS) throw new Error(`a Discord poll has 1–${POLL_MAX_ANSWERS} answers`);
      if (answers.some((a) => a.length > POLL_MAX_ANSWER_CHARS)) throw new Error(`Discord poll answers have at most ${POLL_MAX_ANSWER_CHARS} characters`);
      const hours = poll.openPeriodSec ? Math.min(Math.max(Math.ceil(poll.openPeriodSec / 3600), 1), POLL_MAX_HOURS) : 24;
      const channelId = await targetChannel(chatId, opts.threadId);
      return postMessage(channelId, {
        poll: {
          question: { text: question },
          answers: answers.map((text) => ({ poll_media: { text } })),
          duration: hours,
          allow_multiselect: poll.allowsMultipleAnswers ?? false,
          layout_type: 1,
        },
        allowed_mentions: { parse: [] },
        ...(opts.silent ? { flags: SUPPRESS_NOTIFICATIONS } : {}),
        ...replyRef(opts),
      });
    },

    async stopPoll(chatId: string, messageId: string): Promise<void> {
      const channelId = messageChannel.get(messageId) ?? (await targetChannel(chatId));
      await rest.post(`/channels/${channelId}/polls/${messageId}/expire`);
    },

    async sendTyping(chatId, threadId) {
      try {
        await rest.post(`/channels/${await targetChannel(chatId, threadId)}/typing`, undefined, { signal: AbortSignal.timeout(5_000) });
      } catch { /* best effort */ }
    },

    async sendChatAction(chatId, action, threadId) {
      if (CHAT_ACTIONS.includes(action)) await port.sendTyping?.(chatId, threadId);
    },

    messageLink(chat: ChannelChatInfo, messageId: string) {
      const channelId = messageChannel.get(messageId) ?? (chat.chatType === "private" ? dmChannels.get(chat.chatId) : chat.chatId);
      if (!channelId) return null;
      const guildId = channels.get(channelId)?.guild_id;
      return `https://discord.com/channels/${guildId ?? "@me"}/${channelId}/${messageId}`;
    },

    directory: {
      async lookupChat(query) {
        const channel = /^\d{15,22}$/.test(query) ? await resolveChannel(query).catch(() => undefined) : undefined;
        if (!channel) return null;
        if (channel.type === CHANNEL.DM) {
          const peer = channel.recipients?.find(user => user.id !== me?.id);
          const chatId = peer?.id ?? dmChannels.entries().find(([, id]) => id === channel.id)?.[0];
          if (!chatId) return null;
          dmChannels.set(chatId, channel.id);
          return { chatId, chatType: "private", title: peer?.username ?? chatId };
        }
        const guild = channel.guild_id ? guilds.get(channel.guild_id) : undefined;
        return { chatId: channel.id, chatType: "group", title: `${guild?.name ? `${guild.name} ` : ""}#${channel.name ?? channel.id}` };
      },
      async getMember(chatId, userId, signal) {
        const guild = await guildOf(chatId);
        try {
          const member = await rest.get<DMember & { user: DUser }>(`/guilds/${guild.id}/members/${userId}`, { signal });
          return memberOf(guild, member);
        } catch (err) {
          if (err instanceof DiscordApiError && err.status === 404) return { id: userId, name: userId, isBot: false, status: "left" };
          throw err;
        }
      },
      async listAdministrators(chatId) {
        const guild = await guildOf(chatId);
        const out: ChannelMember[] = [];
        let after = "0";
        for (let page = 0; page < 10; page++) {
          const batch = await rest.get<Array<DMember & { user: DUser }>>(`/guilds/${guild.id}/members?limit=1000&after=${after}`);
          for (const member of batch) {
            if (isAdmin(guild, member.user.id, member.roles)) out.push(memberOf(guild, member));
          }
          if (batch.length < 1000) break;
          if (page === 9) throw new Error("Discord guild member list is incomplete");
          after = batch[batch.length - 1]!.user.id;
        }
        admins.set(guild.id, new Set(out.map((m) => m.id)));
        return out;
      },
    },
  };

  function memberOf(guild: DGuild, member: DMember & { user: DUser }): ChannelMember {
    const timedOut = member.communication_disabled_until ? Date.parse(member.communication_disabled_until) > Date.now() : false;
    const quarantined = config.quarantineRoleId ? member.roles.includes(config.quarantineRoleId) : false;
    const status: ChannelMember["status"] = guild.owner_id === member.user.id ? "owner"
      : isAdmin(guild, member.user.id, member.roles) ? "admin"
        : timedOut || quarantined ? "restricted" : "member";
    return { id: member.user.id, name: displayName(member.user, member.nick), username: member.user.username, isBot: Boolean(member.user.bot), status };
  }

  const modPort: DiscordModeration = {
    async mute(chatId, userId, untilMs) {
      const guild = await guildOf(chatId);
      if (config.quarantineRoleId && untilMs === undefined) {
        await rest.put(`/guilds/${guild.id}/members/${userId}/roles/${config.quarantineRoleId}`, undefined, { reason: "tgseek: mute" });
        return;
      }
      const now = Date.now();
      const until = untilMs ?? now + MAX_TIMEOUT_MS;
      if (!Number.isFinite(until) || until <= now || until > now + MAX_TIMEOUT_MS) {
        throw new Error("Discord timeouts must end in the next 28 days");
      }
      await rest.patch(`/guilds/${guild.id}/members/${userId}`, { communication_disabled_until: new Date(until).toISOString() }, { reason: "tgseek: mute" });
    },
    async unmute(chatId, userId) {
      const guild = await guildOf(chatId);
      if (config.quarantineRoleId) {
        await rest.delete(`/guilds/${guild.id}/members/${userId}/roles/${config.quarantineRoleId}`, { reason: "tgseek: unmute" });
      }
      try {
        await rest.patch(`/guilds/${guild.id}/members/${userId}`, { communication_disabled_until: null }, { reason: "tgseek: unmute" });
      } catch (err) {
        if (!config.quarantineRoleId || !(err instanceof DiscordApiError) || err.status !== 403) throw err;
        ctx.log.warn("discord quarantine role removed but permission to clear native timeouts is missing");
      }
    },
    async ban(chatId, userId, opts = {}) {
      const guild = await guildOf(chatId);
      // Discord bans are permanent; `untilMs` cannot be honoured by the platform.
      if (opts.untilMs) ctx.log.info("discord bans have no expiry; banning permanently", { userId });
      await rest.put(`/guilds/${guild.id}/bans/${userId}`, { delete_message_seconds: opts.revokeMessages ? 604_800 : 0 }, { reason: "tgseek: ban" });
    },
    async unban(chatId, userId) {
      const guild = await guildOf(chatId);
      await rest.delete(`/guilds/${guild.id}/bans/${userId}`, { reason: "tgseek: unban" });
    },
    async kick(chatId, userId) {
      const guild = await guildOf(chatId);
      await rest.delete(`/guilds/${guild.id}/members/${userId}`, { reason: "tgseek: kick" });
    },
    async lockChat(chatId, mode) {
      const guild = await guildOf(chatId);
      const channel = await rest.get<DChannel>(`/channels/${chatId}`);
      const previous = channel.permission_overwrites?.find((o) => o.id === guild.id) ?? null;
      const deny = BigInt(previous?.deny ?? "0") | (mode === "all"
        ? PERM.SEND_MESSAGES | PERM.SEND_MESSAGES_IN_THREADS | PERM.CREATE_PUBLIC_THREADS | PERM.CREATE_PRIVATE_THREADS
        : PERM.EMBED_LINKS | PERM.ATTACH_FILES);
      const allow = BigInt(previous?.allow ?? "0") & ~deny;
      await rest.put(`/channels/${chatId}/permissions/${guild.id}`, { type: 0, allow: allow.toString(), deny: deny.toString() }, { reason: "tgseek: lock" });
      return { overwrite: previous };
    },
    async unlockChat(chatId, snapshot) {
      const guild = await guildOf(chatId);
      const previous = (snapshot as { overwrite?: { allow: string; deny: string } | null } | null)?.overwrite ?? null;
      if (previous) await rest.put(`/channels/${chatId}/permissions/${guild.id}`, { type: 0, allow: previous.allow, deny: previous.deny }, { reason: "tgseek: unlock" });
      else await rest.delete(`/channels/${chatId}/permissions/${guild.id}`, { reason: "tgseek: unlock" });
    },
    async pin(chatId, messageId) {
      const channelId = messageChannel.get(messageId) ?? chatId;
      await rest.put(`/channels/${channelId}/pins/${messageId}`, undefined, { reason: "tgseek: pin" });
    },
    async unpin(chatId, messageId) {
      const channelId = messageChannel.get(messageId) ?? chatId;
      await rest.delete(`/channels/${channelId}/pins/${messageId}`, { reason: "tgseek: unpin" });
    },
  };

  const gateway = new DiscordGateway({
    token,
    intents,
    resolveUrl: async () => (await rest.get<{ url: string }>("/gateway/bot")).url,
    socket: { hosts: ["gateway.discord.gg", "*.discord.gg"], proxyMode: ctx.proxyMode, ws: (ctx as { ws?: ChannelWebSocketLike }).ws },
    onDispatch,
    onStatus: (status) => ctx.reportStatus({ ...status, ...(me ? { account: me.username } : {}) }),
    log: ctx.log,
    ...(deps.connect ? { connect: deps.connect } : {}),
  });

  const tools = createDiscordTools({
    instanceId: ctx.instanceId,
    rest,
    resolveChannel,
    guildOf,
    targetChannel,
    remember: (messageId, channelId) => messageChannel.set(messageId, channelId),
  });

  const adapter: ChannelAdapter = {
    port,
    modPort,
    tools,
    interactionPort: {
      async answerAction(actionId, textValue) {
        const interaction = interactions.get(actionId);
        if (!interaction || !textValue) return;
        await rest.post(`/webhooks/${interaction.applicationId}/${interaction.token}`, { content: textValue.slice(0, MAX_MESSAGE), flags: EPHEMERAL }, { noAuth: true });
      },
    },
    ...(config.streaming ? {
      streamPort: {
        async sendDraft(chatId: string, draftId: number, message: OutboundMessage, opts: { threadId?: string; signal?: AbortSignal } = {}) {
          const body = `${message.text.slice(0, MAX_MESSAGE - 2)} ▌`;
          if (await previews.update(chatId, opts.threadId, draftId, body, opts.signal,
            (id) => rest.patch(`/channels/${messageChannel.get(id) ?? chatId}/messages/${id}`, { content: body }, { signal: opts.signal }),
            (err) => ctx.log.debug("discord preview update failed", { err: errorMessage(err) }),
          )) return true;
          const channelId = await targetChannel(chatId, opts.threadId);
          const messageId = await postMessage(channelId, { content: body, flags: SUPPRESS_EMBEDS, allowed_mentions: { parse: [] } });
          previews.put(chatId, opts.threadId, { messageId, draftId, lastEditAt: Date.now(), lastText: body });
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
      const ready = gateway.ready();
      loop = gateway.run(signal).finally(() => { running = false; });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([waitReady(ready, loop, signal), new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Discord gateway did not become ready within 60 s")), 60_000);
        })]);
      } catch (err) {
        stopper.abort(err);
        gateway.close();
        await loop.catch(() => undefined);
        loop = undefined;
        throw err;
      } finally {
        clearTimeout(timer);
      }
      running = true;
    },

    async stop() {
      running = false;
      previews.clear();
      channels.clear(); guilds.clear(); dmChannels.clear(); admins.clear(); interactionReplay.clear();
      stopper?.abort(new Error("instance stopped"));
      gateway.close();
      await loop?.catch(() => undefined);
      loop = undefined;
      inbound.detach();
    },

    async handleWebhook(req) {
      if (!config.publicKey) return text("the Interactions endpoint is not configured for this instance", 404);
      if (req.method !== "POST") return text("method not allowed", 405);
      const body = new Uint8Array(await req.arrayBuffer());
      const ok = await verifyInteraction(config.publicKey, req.headers.get("x-signature-ed25519") ?? "", req.headers.get("x-signature-timestamp") ?? "", body);
      if (!ok) return text("invalid request signature", 401);
      let interaction: DInteraction;
      try {
        interaction = JSON.parse(new TextDecoder().decode(body)) as DInteraction;
      } catch {
        return text("invalid JSON", 400);
      }
      if (interaction.type === 1) return json({ type: 1 });
      if (interaction.type === 3) {
        // The HTTP response is the acknowledgement (deferred update); the core handles the press in the background.
        const dispatch = onInteraction(interaction, false).catch((err) => ctx.log.warn("discord interaction failed", { err: errorMessage(err) }));
        await Promise.race([dispatch, new Promise<void>((resolve) => setTimeout(resolve, 2_500))]);
        return json({ type: 6 });
      }
      return json({ type: 4, data: { content: "This command is not handled by tgseek.", flags: EPHEMERAL } });
    },
  };

  return adapter;
}

export const discordDriver = defineChannelDriver<DiscordConfig>({
  platform: PLATFORM,
  name: "Discord",
  description: "Discord bot: Gateway WebSocket and Interactions endpoint, streaming edits, buttons, join verification, moderation, media, reactions, polls, threads and native tools.",
  capabilities: CAPABILITIES,
  instanceConfigSchema: DiscordConfig,
  createInstance: (ctx) => createDiscordInstance(ctx),
});

export default definePlugin({
  id: "channel-discord",
  name: "Discord",
  description: "Connect Discord bots to tgseek: Gateway and Interactions, streaming edits, buttons, join verification, moderation, media, reactions, polls and Discord-native tools.",
  names: { "zh-CN": "Discord 通道" },
  descriptions: { "zh-CN": "通过 Gateway 和 Interactions 接入 Discord 机器人，支持流式回复、按钮、入群验证、群管理、附件和投票。" },
  version: "2.2.4",
  risk: "elevated",
  category: "channel",
  permissions: {
    channel: [PLATFORM],
    network: ["discord.com", "*.discord.gg", "gateway.discord.gg", "cdn.discordapp.com", "media.discordapp.net"],
    secrets: ["discord_bot_token"],
    storage: [],
    tools: [...DISCORD_TOOL_NAMES],
  },
  setup(api) {
    api.channel(discordDriver);
  },
});
