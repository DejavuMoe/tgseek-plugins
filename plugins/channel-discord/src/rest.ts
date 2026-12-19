/**
 * Discord REST v10 over the instance's `http.fetch`, with per-response 429
 * handling. The bot token only travels in the Authorization header.
 */
import type { ChannelHttp } from "@tgseek/sdk";
import { errorMessage, sleep } from "../../../lib/common.ts";

export const DISCORD_API = "https://discord.com/api/v10";
const USER_AGENT = "DiscordBot (https://github.com/DejavuMoe/tgseek-plugins, 2.1.0)";

export class DiscordApiError extends Error {
  override name = "DiscordApiError";
  constructor(
    readonly route: string,
    readonly status: number,
    readonly code: number | undefined,
    readonly description: string,
  ) {
    super(`Discord ${route} failed (${status}${code ? `/${code}` : ""}): ${description}`);
  }
}

export interface RestOptions {
  body?: unknown;
  form?: FormData;
  signal?: AbortSignal;
  /** Audit log reason (moderation). */
  reason?: string;
  /** Requests without the bot token (interaction callbacks and webhooks). */
  noAuth?: boolean;
}

export class DiscordRest {
  constructor(
    private readonly http: ChannelHttp,
    private readonly token: string,
    private readonly base = DISCORD_API,
  ) {}

  async request<T = unknown>(method: string, path: string, options: RestOptions = {}): Promise<T> {
    const route = `${method} ${path.replace(/\d{15,}/g, ":id")}`;
    for (let attempt = 0; ; attempt++) {
      const headers: Record<string, string> = { "user-agent": USER_AGENT };
      if (!options.noAuth) headers.authorization = `Bot ${this.token}`;
      if (options.reason) headers["x-audit-log-reason"] = encodeURIComponent(options.reason.slice(0, 512));
      let body: BodyInit | undefined;
      if (options.form) body = options.form;
      else if (options.body !== undefined) {
        headers["content-type"] = "application/json";
        body = JSON.stringify(options.body);
      }
      let res: Response;
      try {
        res = await this.http.fetch(`${this.base}${path}`, { method, headers, body, signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(options.signal ? [options.signal] : [])]) });
      } catch (err) {
        if (options.signal?.aborted) throw err;
        throw new DiscordApiError(route, 0, undefined, `network error: ${errorMessage(err)}`);
      }
      if (res.status === 204) return undefined as T;
      // The body is read once: a 429 that is not waited for is reported below with what Discord said.
      const raw = await res.text().catch((err) => {
        // A lost response body cannot undo an explicit refusal.
        if (res.status >= 400 && res.status < 500) throw new DiscordApiError(route, res.status, undefined, `HTTP ${res.status}`);
        throw err;
      });
      let data: unknown = null;
      try { data = raw ? JSON.parse(raw) : null; } catch { /* non-JSON */ }
      if (res.status === 429 && attempt < 3) {
        const wait = Number((data as { retry_after?: number } | null)?.retry_after ?? res.headers.get("retry-after") ?? 1);
        if (wait <= 15) {
          await sleep(Math.ceil(wait * 1000) + 50, options.signal);
          continue;
        }
      }
      if (!res.ok) {
        const err = data as { code?: number; message?: string } | null;
        throw new DiscordApiError(route, res.status, err?.code, err?.message ?? `HTTP ${res.status}`);
      }
      return data as T;
    }
  }

  get<T>(path: string, options?: RestOptions) { return this.request<T>("GET", path, options); }
  post<T>(path: string, body?: unknown, options: RestOptions = {}) { return this.request<T>("POST", path, { ...options, body }); }
  patch<T>(path: string, body?: unknown, options: RestOptions = {}) { return this.request<T>("PATCH", path, { ...options, body }); }
  put<T>(path: string, body?: unknown, options: RestOptions = {}) { return this.request<T>("PUT", path, { ...options, body }); }
  delete<T>(path: string, options?: RestOptions) { return this.request<T>("DELETE", path, options); }
}

// ---------------------------------------------------------------- types (fields tgseek reads)

export interface DUser {
  id: string;
  username: string;
  global_name?: string | null;
  bot?: boolean;
}

export interface DMember {
  user?: DUser;
  nick?: string | null;
  roles: string[];
  communication_disabled_until?: string | null;
}

export interface DAttachment {
  id: string;
  filename: string;
  content_type?: string;
  size: number;
  url: string;
  /** Voice messages: length in seconds. */
  duration_secs?: number;
  flags?: number;
}

export interface DMessage {
  flags?: number;
  id: string;
  channel_id: string;
  guild_id?: string;
  author: DUser;
  member?: DMember;
  content: string;
  timestamp: string;
  edited_timestamp?: string | null;
  mentions?: DUser[];
  mention_everyone?: boolean;
  attachments?: DAttachment[];
  sticker_items?: Array<{ id: string; name: string; format_type?: number }>;
  message_reference?: { type?: number; message_id?: string; channel_id?: string; guild_id?: string };
  referenced_message?: DMessage | null;
  message_snapshots?: Array<{ message: Partial<DMessage> }>;
  webhook_id?: string;
  type?: number;
}

export interface DChannel {
  id: string;
  type: number;
  guild_id?: string;
  name?: string;
  parent_id?: string | null;
  thread_metadata?: { archived?: boolean; locked?: boolean };
  recipients?: DUser[];
  permission_overwrites?: Array<{ id: string; type: number; allow: string; deny: string }>;
}

export interface DRole {
  id: string;
  name: string;
  permissions: string;
  managed?: boolean;
  position?: number;
}

export interface DGuild {
  id: string;
  name: string;
  owner_id?: string;
  system_channel_id?: string | null;
  roles?: DRole[];
  channels?: DChannel[];
  threads?: DChannel[];
  unavailable?: boolean;
}

export interface DInteraction {
  id: string;
  application_id: string;
  type: number;
  token: string;
  guild_id?: string;
  channel_id?: string;
  channel?: DChannel;
  member?: DMember & { user: DUser };
  user?: DUser;
  message?: DMessage;
  data?: { custom_id?: string; component_type?: number };
}

/** `MESSAGE_REACTION_ADD` / `MESSAGE_REACTION_REMOVE` (`member` only on an add inside a server). */
export interface DReactionEvent {
  user_id: string;
  channel_id: string;
  message_id: string;
  guild_id?: string;
  member?: DMember;
  /** A unicode emoji has only a name (the character); a custom one has an id, and its name may be null. */
  emoji: { id?: string | null; name?: string | null; animated?: boolean };
  burst?: boolean;
  type?: number;
}

/** Channel types (subset). */
export const CHANNEL = {
  GUILD_TEXT: 0, DM: 1, GUILD_VOICE: 2, GROUP_DM: 3, GUILD_CATEGORY: 4, GUILD_ANNOUNCEMENT: 5,
  ANNOUNCEMENT_THREAD: 10, PUBLIC_THREAD: 11, PRIVATE_THREAD: 12, GUILD_FORUM: 15, GUILD_MEDIA: 16,
} as const;

export const isThread = (type: number): boolean => type === 10 || type === 11 || type === 12;

/** Permission bits used by moderation. */
export const PERM = {
  KICK_MEMBERS: 1n << 1n,
  BAN_MEMBERS: 1n << 2n,
  ADMINISTRATOR: 1n << 3n,
  MANAGE_CHANNELS: 1n << 4n,
  MANAGE_GUILD: 1n << 5n,
  MANAGE_MESSAGES: 1n << 13n,
  SEND_MESSAGES: 1n << 11n,
  EMBED_LINKS: 1n << 14n,
  ATTACH_FILES: 1n << 15n,
  CREATE_PUBLIC_THREADS: 1n << 35n,
  CREATE_PRIVATE_THREADS: 1n << 36n,
  SEND_MESSAGES_IN_THREADS: 1n << 38n,
  MANAGE_ROLES: 1n << 28n,
  MANAGE_WEBHOOKS: 1n << 29n,
  MANAGE_THREADS: 1n << 34n,
  MODERATE_MEMBERS: 1n << 40n,
} as const;

/** Gateway intents. */
export const INTENT = {
  GUILDS: 1 << 0,
  GUILD_MEMBERS: 1 << 1,
  GUILD_MODERATION: 1 << 2,
  GUILD_MESSAGES: 1 << 9,
  /** Not privileged: `MESSAGE_REACTION_ADD` / `MESSAGE_REACTION_REMOVE` in servers. */
  GUILD_MESSAGE_REACTIONS: 1 << 10,
  DIRECT_MESSAGES: 1 << 12,
  /** Not privileged: the same events in direct messages. */
  DIRECT_MESSAGE_REACTIONS: 1 << 13,
  MESSAGE_CONTENT: 1 << 15,
} as const;
