/**
 * Minimal client for Tencent's WeChat iLink Bot API (the protocol of the
 * official `@tencent-weixin/openclaw-weixin` ClawBot channel) over the
 * instance's `http.fetch`. The bot token travels only in the
 * `Authorization` header; errors never include it.
 */
import type { ChannelHttp } from "@tgseek/sdk";
import { errorMessage } from "../../../lib/common.ts";
import { randomUin } from "./crypto.ts";

export const CHANNEL_VERSION = "1.0.0";

/** iLink `errcode` of an expired bot session: the account has to be bound again. */
export const SESSION_EXPIRED = -14;

export class IlinkError extends Error {
  override name = "IlinkError";
  constructor(
    readonly endpoint: string,
    readonly code: number,
    readonly description: string,
  ) {
    super(`WeChat iLink ${endpoint} failed (${code}): ${description}`);
  }

  get isSessionExpired(): boolean {
    return this.code === SESSION_EXPIRED;
  }
}

export interface QrCode {
  qrcode: string;
  qrcode_img_content: string;
}

export interface QrStatus {
  status?: "wait" | "scaned" | "confirmed" | "expired" | string;
  bot_token?: string;
  bearer_token?: string;
  token?: string;
  ilink_bot_id?: string;
  bot_id?: string;
  ilink_user_id?: string;
  user_id?: string;
  baseurl?: string;
}

export interface CdnMedia {
  encrypt_query_param?: string;
  aes_key?: string;
  encrypt_type?: number;
}

export interface MessageItem {
  /** 1 text, 2 image, 3 voice, 4 file, 5 video. */
  type?: number;
  text_item?: { text?: string };
  image_item?: { media?: CdnMedia; aeskey?: string; url?: string; mid_size?: number; hd_size?: number };
  voice_item?: { media?: CdnMedia; text?: string; encode_type?: number; playtime?: number };
  file_item?: { media?: CdnMedia; file_name?: string; len?: string };
  video_item?: { media?: CdnMedia; video_size?: number; play_length?: number };
}

/** `getuploadurl` media types. */
export const UPLOAD_MEDIA_TYPE = { image: 1, video: 2, file: 3, voice: 4 } as const;

export interface UploadUrlResponse {
  upload_param?: string;
  thumb_upload_param?: string;
}

export interface WeixinMessage {
  seq?: number;
  message_id?: number | string;
  from_user_id?: string;
  to_user_id?: string;
  client_id?: string;
  create_time_ms?: number;
  session_id?: string;
  group_id?: string;
  /** 1 from a user, 2 from the bot. */
  message_type?: number;
  message_state?: number;
  item_list?: MessageItem[];
  context_token?: string;
  /** Older payloads carry the text directly. */
  text?: string;
}

export interface GetUpdatesResponse {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  msgs?: WeixinMessage[];
  get_updates_buf?: string;
  longpolling_timeout_ms?: number;
}

/** Strips anything that looks like a bearer token from text echoed back by the server. */
function scrub(text: string, token: string | undefined): string {
  let out = text.replace(/Bearer\s+\S+/gi, "Bearer <redacted>");
  if (token) out = out.split(token).join("<redacted>");
  return out.slice(0, 300);
}

export class IlinkClient {
  constructor(
    private readonly http: ChannelHttp,
    private readonly base: string,
    private readonly token: () => string | undefined,
  ) {}

  /** The headers every iLink call carries; `X-WECHAT-UIN` is fresh per request. */
  headers(): Record<string, string> {
    const token = this.token();
    return {
      "Content-Type": "application/json",
      AuthorizationType: "ilink_bot_token",
      "X-WECHAT-UIN": randomUin(),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
  }

  async get<T>(path: string, signal?: AbortSignal): Promise<T> {
    return this.request<T>("GET", path, undefined, signal);
  }

  async post<T>(path: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    return this.request<T>("POST", path, { ...body, base_info: { channel_version: CHANNEL_VERSION } }, signal);
  }

  private async request<T>(method: "GET" | "POST", path: string, body: unknown, signal?: AbortSignal): Promise<T> {
    const endpoint = path.split("?")[0]!.replace(/^\/ilink\/bot\//, "");
    const token = this.token();
    let res: Response;
    try {
      res = await this.http.fetch(`${this.base}${path}`, {
        method,
        headers: this.headers(),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new IlinkError(endpoint, 0, `network error: ${scrub(errorMessage(err), token)}`);
    }
    let raw: string;
    try {
      raw = await res.text();
    } catch (err) {
      throw new IlinkError(endpoint, res.status, `response read failed: ${scrub(errorMessage(err), token)}`);
    }
    if (!res.ok) throw new IlinkError(endpoint, res.status, scrub(raw || `HTTP ${res.status}`, token));
    let parsed: Record<string, unknown>;
    try {
      parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      throw new IlinkError(endpoint, res.status, `invalid response (HTTP ${res.status})`);
    }
    const code = typeof parsed.errcode === "number" && parsed.errcode !== 0 ? parsed.errcode
      : typeof parsed.ret === "number" && parsed.ret !== 0 ? parsed.ret : 0;
    if (code !== 0) throw new IlinkError(endpoint, code, scrub(String(parsed.errmsg ?? "error"), token));
    if ((endpoint === "sendmessage" || endpoint === "getupdates") && parsed.ret !== 0 && parsed.errcode !== 0) {
      throw new IlinkError(endpoint, res.status, "missing iLink success receipt");
    }
    return parsed as T;
  }
}
