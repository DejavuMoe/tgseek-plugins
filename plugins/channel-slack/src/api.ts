/**
 * Slack Web API client over the instance's `http.fetch`. Every call is a
 * form-encoded POST with a bearer token (supported by all Web API methods);
 * HTTP 429 is retried after `Retry-After`.
 */
import type { ChannelHttp } from "@tgseek/sdk";
import { errorMessage, sleep } from "../../../lib/common.ts";

export const SLACK_API = "https://slack.com/api";

export class SlackApiError extends Error {
  override name = "SlackApiError";
  constructor(readonly method: string, readonly error: string, readonly status = 200) {
    super(`Slack ${method} failed: ${error}`);
  }
}

export type SlackParams = Record<string, string | number | boolean | undefined | null | object>;

export class SlackApi {
  constructor(private readonly http: ChannelHttp, private readonly token: string, private readonly base = SLACK_API) {}

  async call<T extends Record<string, unknown> = Record<string, unknown>>(method: string, params: SlackParams = {}, signal?: AbortSignal): Promise<T & { ok: true }> {
    const form = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null) continue;
      form.set(key, typeof value === "object" ? JSON.stringify(value) : String(value));
    }
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.http.fetch(`${this.base}/${method}`, {
          method: "POST",
          headers: { authorization: `Bearer ${this.token}`, "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
          body: form.toString(),
          signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]),
        });
      } catch (err) {
        if (signal?.aborted) throw err;
        throw new SlackApiError(method, `network error: ${errorMessage(err)}`, 0);
      }
      if (res.status === 429 && attempt < 3) {
        const wait = Number(res.headers.get("retry-after") ?? "1");
        if (wait <= 30) {
          await sleep(wait * 1000 + 100, signal);
          continue;
        }
      }
      let body: { ok?: boolean; error?: string } & Record<string, unknown>;
      try {
        body = (await res.json()) as typeof body;
      } catch {
        throw new SlackApiError(method, `invalid response (HTTP ${res.status})`, res.status);
      }
      if (!body.ok) throw new SlackApiError(method, body.error ?? `HTTP ${res.status}`, res.status);
      return body as T & { ok: true };
    }
  }

  /** Uploads raw bytes to an external upload URL from `files.getUploadURLExternal`. */
  async upload(url: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
    const res = await this.http.fetch(url, { method: "POST", body: bytes as BodyInit, signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]), headers: { "content-type": "application/octet-stream" } });
    if (!res.ok) throw new SlackApiError("upload", `HTTP ${res.status}`, res.status);
  }

  /** Downloads a private file (`url_private_download`) with the bot token. */
  download(url: string, signal?: AbortSignal): Promise<Response> {
    return this.http.fetch(url, { headers: { authorization: `Bearer ${this.token}` }, signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]) });
  }
}

// ---------------------------------------------------------------- payloads (fields tgseek reads)

export interface SlackFile {
  id: string;
  name?: string;
  title?: string;
  mimetype?: string;
  size?: number;
  url_private_download?: string;
  url_private?: string;
  /** `slack_audio` / `slack_video` for clips recorded in Slack. */
  subtype?: string;
  duration_ms?: number;
  /** Message shares of an uploaded file: channel id → posts. */
  shares?: { public?: Record<string, Array<{ ts: string }>>; private?: Record<string, Array<{ ts: string }>> };
}

export interface SlackMessageEvent {
  type: "message" | "app_mention";
  subtype?: string;
  channel: string;
  channel_type?: "channel" | "group" | "im" | "mpim" | "app_home";
  user?: string;
  bot_id?: string;
  text?: string;
  ts: string;
  thread_ts?: string;
  event_ts?: string;
  files?: SlackFile[];
  edited?: { user: string; ts: string };
  message?: SlackMessageEvent;
  previous_message?: SlackMessageEvent;
}

export interface SlackMemberEvent {
  type: "member_joined_channel" | "member_left_channel";
  user: string;
  channel: string;
  channel_type?: string;
  inviter?: string;
  event_ts?: string;
}

/** `reaction_added` / `reaction_removed` (scope `reactions:read`). */
export interface SlackReactionEvent {
  type: "reaction_added" | "reaction_removed";
  user: string;
  /** The emoji name without colons (`+1`, `thumbsup`), with `::skin-tone-N` for a skin tone. */
  reaction: string;
  item_user?: string;
  /** A `message` item names its channel and ts; `file` and `file_comment` items are not messages. */
  item: { type: string; channel?: string; ts?: string; channel_type?: string };
  event_ts?: string;
}

export interface SlackEventCallback {
  type: "event_callback";
  team_id?: string;
  event_id?: string;
  event_time?: number;
  event: SlackMessageEvent | SlackMemberEvent | SlackReactionEvent | { type: string };
}

export interface SlackBlockActions {
  type: "block_actions";
  trigger_id?: string;
  user: { id: string; username?: string; name?: string };
  channel?: { id: string; name?: string };
  container?: { type?: string; message_ts?: string; channel_id?: string; thread_ts?: string; is_ephemeral?: boolean };
  message?: { ts: string; thread_ts?: string };
  actions: Array<{ action_id: string; block_id?: string; value?: string; type?: string; action_ts?: string }>;
  response_url?: string;
}

export interface SlackUser {
  id: string;
  name?: string;
  real_name?: string;
  deleted?: boolean;
  is_bot?: boolean;
  is_admin?: boolean;
  is_owner?: boolean;
  is_primary_owner?: boolean;
  profile?: { display_name?: string; real_name?: string };
}

export interface SlackConversation {
  id: string;
  name?: string;
  is_im?: boolean;
  is_mpim?: boolean;
  is_private?: boolean;
  user?: string;
}

export function userDisplayName(user: SlackUser | undefined, fallback: string): string {
  return user?.profile?.display_name || user?.profile?.real_name || user?.real_name || user?.name || fallback;
}
