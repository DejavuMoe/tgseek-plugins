/**
 * Minimal client for Tencent's WeChat iLink Bot API (the protocol of the
 * official `@tencent-weixin/openclaw-weixin` ClawBot channel) over the
 * instance's `http.fetch`. The bot token travels only in the
 * `Authorization` header; errors never include it.
 */
import type { ChannelHttp } from "@tgseek/sdk";
import { errorMessage } from "../../../lib/common.ts";
import { randomUin } from "./crypto.ts";

export const CHANNEL_VERSION = "2.1.0";

/** `0x00MMNNPP` of a `major.minor.patch` version, the value of `iLink-App-ClientVersion`. */
export function encodeClientVersion(version: string): number {
  const [major = 0, minor = 0, patch = 0] = version.split(".").map((part) => Number.parseInt(part, 10) || 0);
  return ((major & 0xff) << 16) | ((minor & 0xff) << 8) | (patch & 0xff);
}

export const CLIENT_VERSION_NUM = encodeClientVersion(CHANNEL_VERSION);

/** Fields Tencent serializes as 64-bit unsigned integers: beyond `Number.MAX_SAFE_INTEGER`, so read as strings. */
const UINT64_KEYS = new Set(["message_id", "msg_id", "svr_id"]);
const INTEGER_AT = /-?\d+(?![\d.eE+-])/y;

/**
 * `JSON.parse` that keeps the 64-bit message ids of an iLink response exact: an integer value of `message_id`,
 * `msg_id` or `svr_id` is quoted before parsing and so arrives as a string. Only property names outside JSON
 * strings are looked at, so text that merely contains `"message_id": 1` is never touched.
 */
export function parseWeixinApiJson<T>(rawText: string): T {
  const n = rawText.length;
  let out = "";
  let copied = 0;
  let i = 0;
  while (i < n) {
    if (rawText[i] !== '"') {
      i++;
      continue;
    }
    const start = i + 1;
    let j = start;
    while (j < n && rawText[j] !== '"') j += rawText[j] === "\\" ? 2 : 1;
    if (j >= n) break; // unterminated string: JSON.parse reports it
    i = j + 1;
    if (!UINT64_KEYS.has(rawText.slice(start, j))) continue;
    let k = i;
    while (k < n && /\s/.test(rawText[k]!)) k++;
    if (rawText[k] !== ":") continue; // a string value, not a property name
    k++;
    while (k < n && /\s/.test(rawText[k]!)) k++;
    INTEGER_AT.lastIndex = k;
    const match = INTEGER_AT.exec(rawText);
    if (!match) continue;
    out += `${rawText.slice(copied, k)}"${match[0]}"`;
    copied = i = k + match[0].length;
  }
  return JSON.parse(copied ? out + rawText.slice(copied) : rawText) as T;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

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
  /** Host of the regional iLink endpoint that serves this QR code (`scaned_but_redirect`). */
  redirect_host?: string;
}

export interface CdnMedia {
  encrypt_query_param?: string;
  aes_key?: string;
  encrypt_type?: number;
  /** A complete download URL the server may return instead of the parameter. */
  full_url?: string;
}

/** The message a user quoted. */
export interface RefMessage {
  title?: string;
  svr_id?: string | number;
  message_item?: MessageItem;
}

export interface MessageItem {
  /** 1 text, 2 image, 3 voice, 4 file, 5 video. */
  type?: number;
  text_item?: { text?: string };
  image_item?: { media?: CdnMedia; aeskey?: string; url?: string; mid_size?: number; hd_size?: number };
  voice_item?: { media?: CdnMedia; text?: string; encode_type?: number; playtime?: number };
  file_item?: { media?: CdnMedia; file_name?: string; len?: string };
  video_item?: { media?: CdnMedia; video_size?: number; play_length?: number };
  ref_msg?: RefMessage;
}

/** `getuploadurl` media types. */
export const UPLOAD_MEDIA_TYPE = { image: 1, video: 2, file: 3, voice: 4 } as const;

export interface UploadUrlResponse {
  upload_param?: string;
  thumb_upload_param?: string;
  /** A complete CDN upload URL the server may return instead of the parameter. */
  upload_full_url?: string;
}

export interface SendMessageResponse {
  /** Server-assigned 64-bit id, read as a string; absent (proto3 default) when the server did not assign one. */
  message_id?: string | number;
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
    /** The API origin; a function when it can change (a regional endpoint learned at binding). */
    private readonly base: string | (() => string),
    private readonly token: () => string | undefined,
  ) {}

  /** The headers every iLink call carries; `X-WECHAT-UIN` is fresh per request. */
  headers(): Record<string, string> {
    const token = this.token();
    return {
      "Content-Type": "application/json",
      AuthorizationType: "ilink_bot_token",
      "X-WECHAT-UIN": randomUin(),
      "iLink-App-Id": "bot",
      "iLink-App-ClientVersion": String(CLIENT_VERSION_NUM),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
  }

  /** `base` overrides the client's origin for this one call (the QR status poll after a redirect). */
  async get<T>(path: string, signal?: AbortSignal, base?: string): Promise<T> {
    return this.request<T>("GET", path, undefined, signal, base);
  }

  async post<T>(path: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    return this.request<T>("POST", path, { ...body, base_info: { channel_version: CHANNEL_VERSION, bot_agent: `tgseek/${CHANNEL_VERSION}` } }, signal);
  }

  private async request<T>(method: "GET" | "POST", path: string, body: unknown, signal?: AbortSignal, base?: string): Promise<T> {
    const endpoint = path.split("?")[0]!.replace(/^\/ilink\/bot\//, "");
    const token = this.token();
    const origin = base ?? (typeof this.base === "function" ? this.base() : this.base);
    let res: Response;
    try {
      res = await this.http.fetch(`${origin}${path}`, {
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
    // The server serializes proto3 JSON: a success carries no `ret` or `errcode` (a zero is omitted), and an idle
    // `getupdates` or an accepted `sendmessage` is `{}`. Only an empty body or a malformed one is no answer.
    if (raw.trim() === "") throw new IlinkError(endpoint, res.status, "empty response body");
    let parsed: unknown;
    try {
      parsed = parseWeixinApiJson(raw);
    } catch {
      throw new IlinkError(endpoint, res.status, `invalid response (HTTP ${res.status})`);
    }
    if (!isPlainObject(parsed)) throw new IlinkError(endpoint, res.status, "invalid response object");
    for (const field of ["errcode", "ret"] as const) {
      if (parsed[field] !== undefined && typeof parsed[field] !== "number") throw new IlinkError(endpoint, res.status, `invalid ${field}`);
    }
    const code = typeof parsed.errcode === "number" && parsed.errcode !== 0 ? parsed.errcode
      : typeof parsed.ret === "number" && parsed.ret !== 0 ? parsed.ret : 0;
    if (code !== 0) throw new IlinkError(endpoint, code, scrub(String(parsed.errmsg ?? "error"), token));
    if (endpoint === "getupdates") {
      if (parsed.msgs !== undefined && !Array.isArray(parsed.msgs)) throw new IlinkError(endpoint, res.status, "invalid msgs");
      if (parsed.get_updates_buf !== undefined && typeof parsed.get_updates_buf !== "string") throw new IlinkError(endpoint, res.status, "invalid get_updates_buf");
    }
    return parsed as T;
  }
}
