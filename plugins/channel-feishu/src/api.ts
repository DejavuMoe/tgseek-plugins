/**
 * Feishu / Lark Open Platform client: tenant access tokens, JSON and
 * multipart requests, and the event-subscription crypto (AES-256-CBC
 * `encrypt` payloads and the `X-Lark-Signature` check).
 */
import type { ChannelHttp } from "@tgseek/sdk";
import { abortable, errorMessage, fromBase64, safeEqual, sha256Hex, sleep, utf8 } from "../../../lib/common.ts";

export const DOMAINS = { feishu: "https://open.feishu.cn", lark: "https://open.larksuite.com" } as const;
export type FeishuDomain = keyof typeof DOMAINS;

export class FeishuApiError extends Error {
  override name = "FeishuApiError";
  constructor(readonly path: string, readonly code: number, readonly msg: string, readonly status = 200) {
    super(`Feishu ${path} failed (${code}): ${msg}`);
  }
}

interface Envelope<T> {
  code: number;
  msg?: string;
  data?: T;
}

export interface RequestOptions {
  query?: Record<string, string>;
  body?: unknown;
  form?: FormData;
  signal?: AbortSignal;
}

export class FeishuApi {
  private token: { value: string; expiresAt: number } | undefined;
  private pending: Promise<string> | undefined;

  constructor(
    private readonly http: ChannelHttp,
    readonly base: string,
    private readonly appId: string,
    private readonly appSecret: string,
    private readonly lifetime?: AbortSignal,
  ) {}

  /** Tenant access token, refreshed five minutes before it expires. */
  async tenantToken(signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    if (this.token && this.token.expiresAt > Date.now() + 300_000) return this.token.value;
    this.pending ??= (async () => {
      try {
        const res = await this.http.fetch(`${this.base}/open-apis/auth/v3/tenant_access_token/internal`, {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify({ app_id: this.appId, app_secret: this.appSecret }),
          signal: AbortSignal.any([AbortSignal.timeout(20_000), ...(this.lifetime ? [this.lifetime] : [])]),
        });
        const body = (await res.json()) as { code: number; msg?: string; tenant_access_token?: string; expire?: number };
        if (body.code !== 0 || !body.tenant_access_token) throw new FeishuApiError("tenant_access_token", body.code, body.msg ?? `HTTP ${res.status}`, res.status);
        this.token = { value: body.tenant_access_token, expiresAt: Date.now() + (body.expire ?? 7200) * 1000 };
        return body.tenant_access_token;
      } finally {
        this.pending = undefined;
      }
    })();
    return abortable(this.pending, signal);
  }

  /** Raw authorized request (downloads). */
  async raw(method: string, path: string, options: RequestOptions = {}): Promise<Response> {
    const signal = AbortSignal.any([AbortSignal.timeout(30_000), ...(options.signal ? [options.signal] : [])]);
    const token = await this.tenantToken(signal);
    const url = new URL(`${this.base}${path}`);
    for (const [k, v] of Object.entries(options.query ?? {})) url.searchParams.set(k, v);
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    let body: BodyInit | undefined;
    if (options.form) body = options.form;
    else if (options.body !== undefined) {
      headers["content-type"] = "application/json; charset=utf-8";
      body = JSON.stringify(options.body);
    }
    try {
      return await this.http.fetch(url, { method, headers, body, signal });
    } catch (err) {
      if (signal.aborted) throw err;
      throw new FeishuApiError(path, -1, `network error: ${errorMessage(err)}`, 0);
    }
  }

  async request<T = Record<string, unknown>>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const deadline = Date.now() + 30_000;
    for (let attempt = 0; ; attempt++) {
      const res = await this.raw(method, path, options);
      if (res.status === 429) {
        void res.body?.cancel().catch(() => {});
        const header = res.headers.get("retry-after")?.trim();
        const delay = header && /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header ?? "") - Date.now();
        const wait = Number.isFinite(delay) && delay >= 0 ? delay : 1000 * (attempt + 1);
        if (attempt >= 3 || Date.now() + wait >= deadline) throw new FeishuApiError(path, 429, "rate limited", 429);
        await sleep(wait, options.signal);
        continue;
      }
      let body: Envelope<T>;
      try {
        body = (await res.json()) as Envelope<T>;
      } catch {
        throw new FeishuApiError(path, -1, `invalid response (HTTP ${res.status})`, res.status);
      }
      if (res.status >= 500 || (!res.ok && !body?.code) || typeof body?.code !== "number") {
        throw new FeishuApiError(path, -1, "invalid response", res.status);
      }
      // 99991400: frequency limit; 99991663/99991668: token expired or invalid.
      if (body.code === 99991400 && attempt < 3) {
        await sleep(1000 * (attempt + 1), options.signal);
        continue;
      }
      if ((body.code === 99991663 || body.code === 99991668 || body.code === 99991661) && attempt < 1) {
        this.token = undefined;
        continue;
      }
      if (body.code !== 0) throw new FeishuApiError(path.replace(/o[a-z]_[A-Za-z0-9]+/g, ":id"), body.code, body.msg ?? `HTTP ${res.status}`, res.status);
      return (body.data ?? {}) as T;
    }
  }
}

/** Decrypts an `{"encrypt": "…"}` event body: AES-256-CBC, key = SHA-256(encrypt key), IV = first 16 bytes. */
export async function decryptEvent(encryptKey: string, encrypted: string): Promise<string> {
  const keyBytes = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(encryptKey) as BufferSource));
  const data = fromBase64(encrypted);
  if (data.length < 32 || data.length % 16 !== 0) throw new Error("invalid encrypted payload");
  const key = await crypto.subtle.importKey("raw", keyBytes as BufferSource, { name: "AES-CBC" }, false, ["decrypt"]);
  // Web Crypto removes the PKCS#7 padding itself.
  const plain = await crypto.subtle.decrypt({ name: "AES-CBC", iv: data.subarray(0, 16) as BufferSource }, key, data.subarray(16) as BufferSource);
  return new TextDecoder().decode(plain);
}

/** `X-Lark-Signature` = hex SHA-256 of `timestamp + nonce + encryptKey + body`. */
export async function verifyLarkSignature(encryptKey: string, timestamp: string, nonce: string, body: string, signature: string): Promise<boolean> {
  if (!timestamp || !nonce || !signature) return false;
  return safeEqual(await sha256Hex(`${timestamp}${nonce}${encryptKey}${body}`), signature.toLowerCase());
}

// ---------------------------------------------------------------- event payloads (fields tgseek reads)

export interface FeishuUserId {
  open_id?: string;
  user_id?: string;
  union_id?: string;
}

export interface FeishuMention {
  key: string;
  id: FeishuUserId;
  name: string;
}

export interface FeishuMessage {
  message_id: string;
  root_id?: string;
  parent_id?: string;
  thread_id?: string;
  create_time: string;
  update_time?: string;
  chat_id: string;
  chat_type: "p2p" | "group" | string;
  message_type: string;
  content: string;
  mentions?: FeishuMention[];
}

export interface FeishuReceiveEvent {
  sender: { sender_id: FeishuUserId; sender_type: string; tenant_key?: string };
  message: FeishuMessage;
}

export interface FeishuMembersEvent {
  chat_id: string;
  name?: string;
  operator_id?: FeishuUserId;
  users?: Array<{ name?: string; user_id: FeishuUserId }>;
}

/** `im.message.reaction.created_v1` / `deleted_v1`: names the message, not its chat. */
export interface FeishuReactionEvent {
  message_id: string;
  reaction_type?: { emoji_type?: string };
  /** `user` (then `user_id` is set) or `app`. */
  operator_type?: string;
  user_id?: FeishuUserId;
  app_id?: string;
  /** Epoch milliseconds, as a string. */
  action_time?: string;
}

export interface FeishuCardAction {
  operator: { open_id?: string; user_id?: string; union_id?: string };
  token?: string;
  action: { value?: Record<string, unknown> | string; tag?: string };
  context?: { open_message_id?: string; open_chat_id?: string };
}

export interface FeishuEventEnvelope {
  schema?: string;
  header?: { event_id: string; event_type: string; create_time?: string; token?: string; app_id?: string };
  event?: unknown;
  /** v1 / url_verification fields. */
  type?: string;
  challenge?: string;
  token?: string;
}
