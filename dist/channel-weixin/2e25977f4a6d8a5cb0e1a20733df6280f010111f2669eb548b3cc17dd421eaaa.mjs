// @bun
// plugins/channel-weixin/src/index.ts
import {
  defineChannelDriver,
  definePlugin,
  z
} from "@tgseek/sdk";
import { createHash, randomBytes } from "crypto";

// lib/common.ts
var RAW_ID_RE = /^[A-Za-z0-9_.@!+=-]{1,128}$/;
function isRawId(value) {
  return typeof value === "string" && RAW_ID_RE.test(value);
}
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted)
      return reject(signal.reason ?? new Error("aborted"));
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
function backoffMs(attempt, maxMs = 60000) {
  const base = Math.min(maxMs, 1000 * 2 ** Math.min(attempt, 16));
  return Math.round(base / 2 + Math.random() * (base / 2));
}
function errorMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

class TtlMap {
  ttlMs;
  maxEntries;
  map = new Map;
  constructor(ttlMs, maxEntries = 5000) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
  }
  get(key) {
    const entry = this.map.get(key);
    if (!entry)
      return;
    if (entry.expiresAt <= Date.now()) {
      this.map.delete(key);
      return;
    }
    return entry.value;
  }
  has(key) {
    return this.get(key) !== undefined;
  }
  set(key, value, ttlMs = this.ttlMs) {
    this.map.delete(key);
    this.map.set(key, { value, expiresAt: Date.now() + ttlMs });
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
  }
  delete(key) {
    return this.map.delete(key);
  }
  entries() {
    const now = Date.now();
    const out = [];
    for (const [key, entry] of this.map)
      if (entry.expiresAt > now)
        out.push([key, entry.value]);
    return out;
  }
  clear() {
    this.map.clear();
  }
  get size() {
    return this.map.size;
  }
}
var encoder = new TextEncoder;
function toHex(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = "";
  for (const b of view)
    out += b.toString(16).padStart(2, "0");
  return out;
}
async function readCapped(res, maxBytes) {
  const tooLarge = new Error(`file is larger than ${maxBytes} bytes`);
  if (Number(res.headers.get("content-length")) > maxBytes) {
    res.body?.cancel().catch(() => {});
    throw tooLarge;
  }
  if (!res.body)
    return new Uint8Array;
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;; ) {
      const { done, value } = await reader.read();
      if (done)
        break;
      size += value.byteLength;
      if (size > maxBytes) {
        reader.cancel().catch(() => {});
        throw tooLarge;
      }
      if (value.byteLength)
        chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
class Inbound {
  ctx;
  sink;
  constructor(ctx) {
    this.ctx = ctx;
  }
  attach(sink) {
    this.sink = sink;
  }
  detach() {
    this.sink = undefined;
  }
  async dispatch(event) {
    if (this.sink)
      await this.sink(event);
    else if (!await this.ctx.inbound.dispatch(event))
      throw new Error("inbound event was rejected");
  }
  async emit(event) {
    try {
      await this.dispatch(event);
    } catch (err) {
      this.ctx.log.warn("inbound event was not handled", { type: event.type, err: errorMessage(err) });
    }
  }
}

// plugins/channel-weixin/src/crypto.ts
import { createCipheriv, createDecipheriv } from "crypto";
function parseAesKey(value) {
  const trimmed = value.trim();
  if (/^[0-9a-fA-F]{32}$/.test(trimmed))
    return Buffer.from(trimmed, "hex");
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(trimmed))
    throw new Error("the media aes key is neither hex nor base64");
  const decoded = Buffer.from(trimmed.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  if (decoded.length === 16)
    return decoded;
  const text = decoded.toString("latin1");
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(text))
    return Buffer.from(text, "hex");
  throw new Error("the media aes key does not decode to 16 bytes");
}
function decryptAes128Ecb(data, key) {
  const raw = typeof key === "string" ? parseAesKey(key) : Buffer.from(key);
  if (raw.length !== 16)
    throw new Error("AES-128 needs a 16-byte key");
  if (data.length === 0 || data.length % 16 !== 0)
    throw new Error("ciphertext is not a whole number of AES blocks");
  const decipher = createDecipheriv("aes-128-ecb", raw, null);
  return new Uint8Array(Buffer.concat([decipher.update(data), decipher.final()]));
}
function encryptAes128Ecb(data, key) {
  const raw = typeof key === "string" ? parseAesKey(key) : Buffer.from(key);
  const cipher = createCipheriv("aes-128-ecb", raw, null);
  return new Uint8Array(Buffer.concat([cipher.update(data), cipher.final()]));
}
function randomUin() {
  const value = crypto.getRandomValues(new Uint32Array(1))[0];
  return Buffer.from(String(value)).toString("base64");
}

// plugins/channel-weixin/src/ilink.ts
var CHANNEL_VERSION = "2.1.2";
function encodeClientVersion(version) {
  const [major = 0, minor = 0, patch = 0] = version.split(".").map((part) => Number.parseInt(part, 10) || 0);
  return (major & 255) << 16 | (minor & 255) << 8 | patch & 255;
}
var CLIENT_VERSION_NUM = encodeClientVersion(CHANNEL_VERSION);
var UINT64_KEYS = new Set(["message_id", "msg_id", "svr_id"]);
var INTEGER_AT = /-?\d+(?![\d.eE+-])/y;
function parseWeixinApiJson(rawText) {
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
    while (j < n && rawText[j] !== '"')
      j += rawText[j] === "\\" ? 2 : 1;
    if (j >= n)
      break;
    i = j + 1;
    if (!UINT64_KEYS.has(rawText.slice(start, j)))
      continue;
    let k = i;
    while (k < n && /\s/.test(rawText[k]))
      k++;
    if (rawText[k] !== ":")
      continue;
    k++;
    while (k < n && /\s/.test(rawText[k]))
      k++;
    INTEGER_AT.lastIndex = k;
    const match = INTEGER_AT.exec(rawText);
    if (!match)
      continue;
    out += `${rawText.slice(copied, k)}"${match[0]}"`;
    copied = i = k + match[0].length;
  }
  return JSON.parse(copied ? out + rawText.slice(copied) : rawText);
}
var isPlainObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var SESSION_EXPIRED = -14;

class IlinkError extends Error {
  endpoint;
  code;
  description;
  name = "IlinkError";
  constructor(endpoint, code, description) {
    super(`WeChat iLink ${endpoint} failed (${code}): ${description}`);
    this.endpoint = endpoint;
    this.code = code;
    this.description = description;
  }
  get isSessionExpired() {
    return this.code === SESSION_EXPIRED;
  }
}
var UPLOAD_MEDIA_TYPE = { image: 1, video: 2, file: 3, voice: 4 };
function scrub(text, token) {
  let out = text.replace(/Bearer\s+\S+/gi, "Bearer <redacted>");
  if (token)
    out = out.split(token).join("<redacted>");
  return out.slice(0, 300);
}

class IlinkClient {
  http;
  base;
  token;
  constructor(http, base, token) {
    this.http = http;
    this.base = base;
    this.token = token;
  }
  headers() {
    const token = this.token();
    return {
      "Content-Type": "application/json",
      AuthorizationType: "ilink_bot_token",
      "X-WECHAT-UIN": randomUin(),
      "iLink-App-Id": "bot",
      "iLink-App-ClientVersion": String(CLIENT_VERSION_NUM),
      ...token ? { Authorization: `Bearer ${token}` } : {}
    };
  }
  async get(path, signal, base) {
    return this.request("GET", path, undefined, signal, base);
  }
  async post(path, body, signal) {
    return this.request("POST", path, { ...body, base_info: { channel_version: CHANNEL_VERSION, bot_agent: `tgseek/${CHANNEL_VERSION}` } }, signal);
  }
  async request(method, path, body, signal, base) {
    const endpoint = path.split("?")[0].replace(/^\/ilink\/bot\//, "");
    const token = this.token();
    const origin = base ?? (typeof this.base === "function" ? this.base() : this.base);
    let res;
    try {
      res = await this.http.fetch(`${origin}${path}`, {
        method,
        headers: this.headers(),
        ...body !== undefined ? { body: JSON.stringify(body) } : {},
        ...signal ? { signal } : {}
      });
    } catch (err) {
      if (signal?.aborted)
        throw err;
      throw new IlinkError(endpoint, 0, `network error: ${scrub(errorMessage(err), token)}`);
    }
    let raw;
    try {
      raw = await res.text();
    } catch (err) {
      throw new IlinkError(endpoint, res.status, `response read failed: ${scrub(errorMessage(err), token)}`);
    }
    if (!res.ok)
      throw new IlinkError(endpoint, res.status, scrub(raw || `HTTP ${res.status}`, token));
    if (raw.trim() === "")
      throw new IlinkError(endpoint, res.status, "empty response body");
    let parsed;
    try {
      parsed = parseWeixinApiJson(raw);
    } catch {
      throw new IlinkError(endpoint, res.status, `invalid response (HTTP ${res.status})`);
    }
    if (!isPlainObject(parsed))
      throw new IlinkError(endpoint, res.status, "invalid response object");
    for (const field of ["errcode", "ret"]) {
      if (parsed[field] !== undefined && typeof parsed[field] !== "number")
        throw new IlinkError(endpoint, res.status, `invalid ${field}`);
    }
    const code = typeof parsed.errcode === "number" && parsed.errcode !== 0 ? parsed.errcode : typeof parsed.ret === "number" && parsed.ret !== 0 ? parsed.ret : 0;
    if (code !== 0)
      throw new IlinkError(endpoint, code, scrub(String(parsed.errmsg ?? "error"), token));
    if (endpoint === "getupdates") {
      if (parsed.msgs !== undefined && !Array.isArray(parsed.msgs))
        throw new IlinkError(endpoint, res.status, "invalid msgs");
      if (parsed.get_updates_buf !== undefined && typeof parsed.get_updates_buf !== "string")
        throw new IlinkError(endpoint, res.status, "invalid get_updates_buf");
    }
    return parsed;
  }
}

// plugins/channel-weixin/src/index.ts
var PLATFORM = "weixin";
var MAX_MESSAGE = 4000;
var MAX_CONTEXTS = 4500;
var CONTEXT_TTL_MS = 24 * 3600000;
var MAX_IMAGE_BYTES = 20 * 1024 * 1024;
var MAX_FILE_BYTES = 20 * 1024 * 1024;
var MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
var MAX_QR_REFRESHES = 5;
var MIN_POLL_MS = 5000;
var MAX_POLL_MS = 120000;
var POLL_SLACK_MS = 1e4;
var NOTIFY_TIMEOUT_MS = 5000;
var UPLOAD_TIMEOUT_MS = 60000;
var TYPING_TIMEOUT_MS = 8000;
var WEIXIN_HOST = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.weixin\.qq\.com$/i;
var WeixinConfig = z.object({
  tokenSecret: z.string().min(1).max(64).optional().describe("Optional Vault secret (kind weixin_bot_token); leave empty to bind via QR code in the console"),
  apiBase: z.string().regex(/^https:\/\/[^\s/?#]+$/).default("https://ilinkai.weixin.qq.com").describe("WeChat iLink Bot API origin"),
  cdnBase: z.string().regex(/^https:\/\/[^\s/?#]+(?:\/[^\s?#]*)?$/).default("https://novac2c.cdn.weixin.qq.com/c2c").describe("WeChat iLink encrypted media CDN base URL"),
  botType: z.string().default("3").describe("iLink bot_type parameter for QR code generation"),
  pollTimeoutSec: z.number().int().min(5).max(60).default(35).describe("HTTP long-polling timeout in seconds")
});
var CAPABILITIES = {
  richFormat: "plain",
  maxMessageLength: MAX_MESSAGE,
  supportsThreads: false,
  supportsEdit: false,
  supportsDelete: false,
  supportsFiles: true,
  supportsTyping: true,
  supportsButtons: false,
  supportsModeration: false
};
function splitText(text, max = MAX_MESSAGE) {
  const chars = Array.from(text);
  if (chars.length <= max)
    return [text];
  const out = [];
  let start = 0;
  while (start < chars.length) {
    let end = Math.min(start + max, chars.length);
    if (end < chars.length) {
      const nl = chars.lastIndexOf(`
`, end - 1);
      if (nl > start + max / 2)
        end = nl + 1;
    }
    out.push(chars.slice(start, end).join(""));
    start = end;
  }
  return out;
}
function itemTypeOf(media) {
  const mime = media.mime ?? "";
  const name = media.filename.toLowerCase();
  const image = mime ? /^image\/(?:jpeg|png|gif|webp|bmp)$/.test(mime) : /\.(?:jpe?g|png|gif|webp|bmp)$/.test(name);
  if ((media.kind === "photo" || media.kind === "sticker" || media.kind === "animation") && image)
    return "image";
  if ((media.kind === "video" || media.kind === "animation") && (mime ? mime.startsWith("video/") : /\.(?:mp4|mov)$/.test(name)))
    return "video";
  return "file";
}
function textOf(msg) {
  const parts = [];
  for (const item of msg.item_list ?? []) {
    if (!item || typeof item !== "object")
      continue;
    if (item.text_item?.text)
      parts.push(item.text_item.text);
    else if (item.voice_item?.text)
      parts.push(item.voice_item.text);
  }
  if (!parts.length && typeof msg.text === "string")
    parts.push(msg.text);
  return parts.join(`
`).trim();
}
function createWeixinInstance(ctx, deps = {}) {
  const config = ctx.config;
  const qrPollMs = deps.qrPollMs ?? 2000;
  const maxRetryMs = deps.maxRetryMs ?? 30000;
  const stored = config.tokenSecret ? undefined : ctx.storage.get("auth");
  let token = config.tokenSecret ? ctx.secrets.resolve(config.tokenSecret) : stored?.token;
  let botId = stored?.botId;
  const apiUrl = new URL(config.apiBase);
  const cdnUrl = new URL(config.cdnBase);
  function trustedOrigin(value) {
    if (typeof value !== "string" || !value)
      return;
    let url;
    try {
      url = new URL(value);
    } catch {
      return;
    }
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/")
      return;
    const configured = url.hostname === apiUrl.hostname && url.port === apiUrl.port;
    return configured || WEIXIN_HOST.test(url.hostname) && !url.port ? url.origin : undefined;
  }
  function trustedFullUrl(value) {
    if (typeof value !== "string" || !value)
      return;
    let url;
    try {
      url = new URL(value);
    } catch {
      return;
    }
    if (url.protocol !== "https:" || url.username || url.password || url.hash)
      return;
    const configured = url.hostname === cdnUrl.hostname && url.port === cdnUrl.port;
    return configured || WEIXIN_HOST.test(url.hostname) && !url.port ? url.href : undefined;
  }
  let activeBaseUrl = (config.tokenSecret ? undefined : trustedOrigin(stored?.baseUrl)) ?? config.apiBase;
  const client = new IlinkClient(ctx.http, () => activeBaseUrl, () => token);
  const inbound = new Inbound(ctx);
  const seen = new TtlMap(10 * 60000, 1e4);
  const contexts = new TtlMap(CONTEXT_TTL_MS, 20000);
  const typingTickets = new TtlMap(10 * 60000, 5000);
  let running = false;
  let connected = false;
  let notifyStarted = false;
  let loop;
  let stopper;
  const contextKey = (chatId) => `context:${chatId}`;
  let persisted = new Map;
  let initialized = false;
  function clearBinding() {
    initialized = false;
    contexts.clear();
    typingTickets.clear();
    persisted.clear();
    seen.clear();
    ctx.storage.delete("cursor");
    for (const key of ctx.storage.keys("context:"))
      ctx.storage.delete(key);
    ctx.storage.delete("binding");
  }
  function restoreBinding() {
    if (initialized || !token)
      return;
    const binding = createHash("sha256").update(JSON.stringify([activeBaseUrl, token])).digest("hex");
    const previous = ctx.storage.get("binding");
    if (previous !== undefined && previous !== binding)
      clearBinding();
    const now = Date.now();
    for (const key of ctx.storage.keys("context:")) {
      let record = ctx.storage.get(key);
      if (typeof record === "string") {
        record = { token: record, expiresAt: now + CONTEXT_TTL_MS };
        if (record.token)
          ctx.storage.set(key, record);
      }
      if (!record?.token || !(record.expiresAt > now))
        ctx.storage.delete(key);
      else
        persisted.set(key, record.expiresAt);
    }
    persisted = new Map([...persisted].sort((a, b) => a[1] - b[1]));
    prune(MAX_CONTEXTS);
    ctx.storage.set("binding", binding);
    initialized = true;
  }
  function prune(limit) {
    for (const [key, expiry] of persisted) {
      if (persisted.size <= limit && expiry > Date.now())
        break;
      ctx.storage.delete(key);
      persisted.delete(key);
    }
  }
  function contextTokenOf(chatId) {
    restoreBinding();
    const cached = contexts.get(chatId);
    if (cached)
      return cached;
    const record = ctx.storage.get(contextKey(chatId));
    return record && record.expiresAt > Date.now() ? record.token : undefined;
  }
  const cdn = () => config.cdnBase.replace(/\/+$/, "");
  async function download(url, key, maxBytes, signal) {
    let res;
    try {
      res = await ctx.http.fetch(url, signal ? { signal } : {});
    } catch (err) {
      if (signal?.aborted)
        throw err;
      throw new Error(`WeChat media download failed: ${errorMessage(err).slice(0, 200)}`);
    }
    if (!res.ok)
      throw new Error(`WeChat media download failed (HTTP ${res.status})`);
    const bytes = await readCapped(res, maxBytes + 16);
    const plain = key ? decryptAes128Ecb(bytes, key) : bytes;
    if (plain.byteLength > maxBytes)
      throw new Error(`file is larger than ${maxBytes} bytes`);
    return plain;
  }
  function downloadUrlOf(media) {
    const full = trustedFullUrl(media?.full_url);
    if (full)
      return full;
    const param = media?.encrypt_query_param;
    return param ? `${cdn()}/download?encrypted_query_param=${encodeURIComponent(param)}` : undefined;
  }
  function imageOf(item) {
    const url = downloadUrlOf(item.media) ?? trustedFullUrl(item.url);
    if (!url)
      return;
    const key = item.aeskey || item.media?.aes_key;
    const size = item.mid_size ?? item.hd_size;
    return {
      mime: "image/jpeg",
      ...size ? { size } : {},
      load: (signal) => download(url, key, MAX_IMAGE_BYTES, signal)
    };
  }
  function attachmentOf(kind, media, meta) {
    const url = downloadUrlOf(media);
    if (!media || !url)
      return;
    return {
      kind,
      ...meta,
      async load(signal) {
        if (meta.size !== undefined && meta.size > MAX_FILE_BYTES)
          throw new Error(`file is larger than ${MAX_FILE_BYTES} bytes`);
        return download(url, media.aes_key, MAX_FILE_BYTES, signal);
      }
    };
  }
  function attachmentsOf(msg) {
    const out = [];
    for (const item of msg.item_list ?? []) {
      if (!item || typeof item !== "object")
        continue;
      let attachment;
      if (item.voice_item) {
        const ms = item.voice_item.playtime;
        attachment = attachmentOf("voice", item.voice_item.media, { mime: "audio/silk", ...ms ? { durationSec: Math.max(1, Math.round(ms / 1000)) } : {} });
      } else if (item.file_item) {
        const size = Number(item.file_item.len ?? "");
        attachment = attachmentOf("document", item.file_item.media, {
          ...item.file_item.file_name ? { filename: item.file_item.file_name } : {},
          ...Number.isFinite(size) && size > 0 ? { size } : {}
        });
      } else if (item.video_item) {
        const ms = item.video_item.play_length;
        attachment = attachmentOf("video", item.video_item.media, { mime: "video/mp4", ...ms ? { durationSec: Math.max(1, Math.round(ms / 1000)) } : {} });
      }
      if (attachment)
        out.push(attachment);
    }
    return out;
  }
  async function upload(toUser, type, bytes) {
    const key = new Uint8Array(randomBytes(16));
    const keyHex = toHex(key);
    const cipher = encryptAes128Ecb(bytes, key);
    const filekey = toHex(new Uint8Array(randomBytes(16)));
    const timeout = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
    const target = await client.post("/ilink/bot/getuploadurl", {
      filekey,
      media_type: UPLOAD_MEDIA_TYPE[type],
      to_user_id: toUser,
      rawsize: bytes.byteLength,
      rawfilemd5: createHash("md5").update(bytes).digest("hex"),
      filesize: cipher.byteLength,
      no_need_thumb: true,
      aeskey: keyHex
    }, timeout);
    const uploadUrl = trustedFullUrl(target.upload_full_url) ?? (target.upload_param ? `${cdn()}/upload?encrypted_query_param=${encodeURIComponent(target.upload_param)}&filekey=${encodeURIComponent(filekey)}` : undefined);
    if (!uploadUrl)
      throw new Error("WeChat did not return an upload URL");
    const res = await ctx.http.fetch(uploadUrl, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: cipher,
      signal: timeout
    });
    if (!res.ok)
      throw new Error(`WeChat media upload failed (HTTP ${res.status})`);
    const downloadParam = res.headers.get("x-encrypted-param");
    if (!downloadParam)
      throw new Error("WeChat media upload returned no download parameter");
    return {
      media: { encrypt_query_param: downloadParam, aes_key: Buffer.from(keyHex).toString("base64"), encrypt_type: 1 },
      cipherSize: cipher.byteLength
    };
  }
  async function sendItems(chatId, contextToken, items) {
    const clientId = crypto.randomUUID();
    const resp = await client.post("/ilink/bot/sendmessage", {
      msg: { from_user_id: "", to_user_id: chatId, client_id: clientId, message_type: 2, message_state: 2, context_token: contextToken, item_list: items }
    });
    const assigned = resp.message_id === undefined ? "" : String(resp.message_id);
    return isRawId(assigned) && assigned !== "0" ? assigned : clientId;
  }
  function replyToOf(msg) {
    try {
      const items = msg.item_list;
      const ref = Array.isArray(items) ? items.find((item) => item && typeof item === "object" && item.ref_msg && typeof item.ref_msg === "object")?.ref_msg : undefined;
      if (!ref)
        return;
      const quoted = ref.message_item?.text_item?.text;
      const spoken = ref.message_item?.voice_item?.text;
      const title = ref.title;
      const text = (typeof quoted === "string" ? quoted.trim() : "") || (typeof spoken === "string" ? spoken.trim() : "") || (typeof title === "string" ? title.trim() : "");
      const raw = ref.svr_id;
      const id = typeof raw === "string" || typeof raw === "number" ? String(raw) : "";
      return { messageId: isRawId(id) && id !== "0" ? id : "quoted", ...text ? { text } : {} };
    } catch {
      return;
    }
  }
  async function handleMessage(msg) {
    if (msg.message_type === 2)
      return;
    const from = msg.from_user_id;
    if (!from || !isRawId(from))
      return;
    const id = String(msg.message_id ?? msg.client_id ?? msg.seq ?? `${from}-${msg.create_time_ms ?? ""}`);
    if (seen.has(id))
      return;
    if (msg.context_token) {
      const key = contextKey(from);
      if (contextTokenOf(from) !== msg.context_token)
        typingTickets.delete(from);
      contexts.set(from, msg.context_token);
      try {
        prune(persisted.has(key) ? MAX_CONTEXTS : MAX_CONTEXTS - 1);
        const expiresAt = Date.now() + CONTEXT_TTL_MS;
        ctx.storage.set(key, { token: msg.context_token, expiresAt });
        persisted.delete(key);
        persisted.set(key, expiresAt);
      } catch {
        try {
          ctx.storage.delete(key);
          persisted.delete(key);
        } catch {}
        ctx.log.warn("WeChat context could not be persisted; using memory for this session");
      }
    }
    const body = textOf(msg);
    const images = (msg.item_list ?? []).flatMap((item) => {
      const image = item?.image_item ? imageOf(item.image_item) : undefined;
      return image ? [image] : [];
    });
    const attachments = attachmentsOf(msg);
    const first = attachments[0];
    const placeholder = images.length ? "[\u56FE\u7247]" : first?.kind === "voice" ? "[\u8BED\u97F3]" : first?.kind === "video" ? "[\u89C6\u9891]" : first ? `[\u6587\u4EF6${first.filename ? ` ${first.filename}` : ""}]` : "";
    const textValue = body || placeholder;
    if (!textValue)
      return;
    const replyTo = replyToOf(msg);
    const message = {
      instanceId: ctx.instanceId,
      platform: PLATFORM,
      chatId: from,
      chatType: "private",
      chatTitle: from,
      chatUsername: null,
      messageId: isRawId(id) ? id : String(msg.seq ?? Date.now()),
      sender: { id: from, name: from, isBot: false, kind: "user" },
      kind: body ? "text" : "media",
      text: textValue,
      ...images.length ? { images } : {},
      ...attachments.length ? { attachments } : {},
      ...replyTo ? { replyTo } : {},
      timestampMs: msg.create_time_ms ?? Date.now(),
      raw: msg
    };
    await inbound.dispatch({ type: "message", message });
    seen.set(id, true);
  }
  async function login(signal) {
    for (let refresh = 0;refresh <= MAX_QR_REFRESHES; refresh++) {
      const qr = await client.get(`/ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(config.botType)}`, signal);
      if (!qr.qrcode || !qr.qrcode_img_content)
        throw new Error("WeChat did not return a QR code");
      connected = false;
      ctx.reportStatus({ state: "awaiting_qr", qr: qr.qrcode_img_content, qrStatus: "wait", message: "Scan with WeChat to bind ClawBot" });
      let scanned = false;
      let pollBase;
      let failures = 0;
      const deadline = Date.now() + 180000;
      while (Date.now() < deadline) {
        await sleep(failures ? backoffMs(failures, maxRetryMs) : qrPollMs, signal);
        if (Date.now() >= deadline)
          break;
        let status;
        try {
          status = await client.get(`/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qr.qrcode)}`, AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, deadline - Date.now()))]), pollBase);
          failures = 0;
        } catch (err) {
          if (signal.aborted)
            throw err;
          if (++failures >= 5) {
            ctx.reportStatus({ state: "error", error: "WeChat QR status failed repeatedly; check connectivity and restart the instance" });
            return false;
          }
          ctx.log.debug("weixin QR status poll failed", { err: errorMessage(err) });
          continue;
        }
        if (status.status === "scaned_but_redirect") {
          const origin = trustedOrigin(status.redirect_host ? `https://${status.redirect_host}` : undefined);
          if (origin) {
            pollBase = origin;
            ctx.log.info("weixin QR status moved to a regional endpoint", { host: new URL(origin).hostname });
          } else {
            ctx.log.warn("weixin ignored an untrusted QR redirect host");
          }
          if (!scanned)
            ctx.reportStatus({ state: "awaiting_qr", qr: qr.qrcode_img_content, qrStatus: "scaned", message: "Scanned \u2014 confirm in WeChat" });
          scanned = true;
        } else if (status.status === "scaned") {
          if (!scanned)
            ctx.reportStatus({ state: "awaiting_qr", qr: qr.qrcode_img_content, qrStatus: "scaned", message: "Scanned \u2014 confirm in WeChat" });
          scanned = true;
        } else if (status.status === "expired") {
          ctx.log.info("weixin QR code expired, requesting a new one", { refresh: refresh + 1 });
          break;
        } else if (status.status === "confirmed") {
          const newToken = status.bot_token ?? status.bearer_token ?? status.token;
          if (!newToken)
            throw new Error("WeChat confirmed the binding without a bot token");
          clearBinding();
          token = newToken;
          botId = status.ilink_bot_id ?? status.bot_id;
          const userId = status.ilink_user_id ?? status.user_id;
          const baseUrl = trustedOrigin(status.baseurl);
          activeBaseUrl = baseUrl ?? config.apiBase;
          const auth = { token: newToken, ...botId ? { botId } : {}, ...userId ? { userId } : {}, ...baseUrl ? { baseUrl } : {} };
          ctx.storage.set("auth", auth);
          ctx.log.info("weixin ClawBot bound", { account: botId });
          return true;
        }
      }
    }
    ctx.reportStatus({ state: "error", error: "the QR code expired too many times; restart the instance to try again" });
    return false;
  }
  async function pollLoop(signal) {
    let cursor = ctx.storage.get("cursor") ?? "";
    let failures = 0;
    let nextTimeoutMs = config.pollTimeoutSec * 1000;
    while (!signal.aborted) {
      const timeout = AbortSignal.timeout(nextTimeoutMs + POLL_SLACK_MS);
      try {
        const res = await client.post("/ilink/bot/getupdates", { get_updates_buf: cursor }, AbortSignal.any([signal, timeout]));
        signal.throwIfAborted();
        const nextCursor = res.get_updates_buf;
        const advanced = typeof nextCursor === "string" && nextCursor.length > 0 && nextCursor !== cursor;
        for (const msg of res.msgs ?? []) {
          signal.throwIfAborted();
          await handleMessage(msg);
        }
        if (advanced) {
          ctx.storage.set("cursor", nextCursor);
          cursor = nextCursor;
        }
        const asked = res.longpolling_timeout_ms;
        if (typeof asked === "number" && Number.isFinite(asked) && asked > 0)
          nextTimeoutMs = Math.min(Math.max(asked, MIN_POLL_MS), MAX_POLL_MS);
        connected = true;
        if (failures)
          ctx.reportStatus(runningStatus());
        failures = 0;
      } catch (err) {
        if (signal.aborted)
          return;
        if (err instanceof IlinkError && err.isSessionExpired)
          throw err;
        if (timeout.aborted)
          continue;
        failures++;
        connected = false;
        ctx.log.warn("weixin polling failed", { err: errorMessage(err), failures });
        ctx.reportStatus({ state: "reconnecting", error: errorMessage(err).slice(0, 200) });
        await sleep(backoffMs(failures, maxRetryMs), signal).catch(() => {
          return;
        });
      }
    }
  }
  function runningStatus() {
    return { state: "running", ...config.tokenSecret ? { mode: "token" } : {}, ...botId ? { account: botId } : {} };
  }
  async function notify(kind) {
    if (!token)
      return;
    try {
      await client.post(`/ilink/bot/msg/${kind}`, {}, AbortSignal.timeout(NOTIFY_TIMEOUT_MS));
    } catch (err) {
      ctx.log.debug(`weixin ${kind} failed`, { err: errorMessage(err) });
    }
  }
  async function run(signal) {
    let failures = 0;
    while (!signal.aborted) {
      try {
        if (!token && !await login(signal)) {
          running = false;
          connected = false;
          return;
        }
        failures = 0;
        restoreBinding();
        connected = true;
        ctx.reportStatus(runningStatus());
        if (!notifyStarted) {
          notifyStarted = true;
          notify("notifystart");
        }
        await pollLoop(signal);
      } catch (err) {
        if (signal.aborted)
          return;
        if (err instanceof IlinkError && err.isSessionExpired) {
          ctx.log.warn("weixin session expired");
          connected = false;
          if (config.tokenSecret) {
            ctx.reportStatus({ state: "error", error: "the WeChat session expired; replace the bot token secret" });
            running = false;
            return;
          }
          token = undefined;
          botId = undefined;
          activeBaseUrl = config.apiBase;
          notifyStarted = false;
          ctx.storage.delete("auth");
          clearBinding();
          continue;
        }
        failures++;
        connected = false;
        ctx.log.warn("weixin connection failed", { err: errorMessage(err), failures });
        ctx.reportStatus({ state: "reconnecting", error: errorMessage(err).slice(0, 200) });
        await sleep(backoffMs(failures, maxRetryMs), signal).catch(() => {
          return;
        });
      }
    }
  }
  const port = {
    get identity() {
      return { platform: PLATFORM, id: botId ?? ctx.instanceId, name: ctx.name };
    },
    async send(chatId, message) {
      if (!token)
        throw new Error("this WeChat instance is not bound yet (scan the QR code in the console)");
      const contextToken = contextTokenOf(chatId);
      if (!contextToken)
        throw new Error(`WeChat can only reply to ${chatId} after they sent a message (no context_token)`);
      let last = "";
      for (const chunk of splitText(message.text, MAX_MESSAGE))
        last = await sendItems(chatId, contextToken, [{ type: 1, text_item: { text: chunk } }]);
      return last;
    },
    async sendDocument(chatId, file, caption) {
      return port.sendMedia(chatId, { kind: "document", filename: file.name, bytes: file.bytes, caption });
    },
    async sendMedia(chatId, media) {
      if (!token)
        throw new Error("this WeChat instance is not bound yet (scan the QR code in the console)");
      const contextToken = contextTokenOf(chatId);
      if (!contextToken)
        throw new Error(`WeChat can only reply to ${chatId} after they sent a message (no context_token)`);
      if (media.bytes.byteLength > MAX_UPLOAD_BYTES)
        throw new Error(`WeChat uploads are limited to ${MAX_UPLOAD_BYTES / 1024 / 1024} MiB`);
      const type = itemTypeOf(media);
      const { media: cdnMedia, cipherSize } = await upload(chatId, type, media.bytes);
      const item = type === "image" ? { type: 2, image_item: { media: cdnMedia, mid_size: cipherSize } } : type === "video" ? { type: 5, video_item: { media: cdnMedia, video_size: cipherSize } } : { type: 4, file_item: { media: cdnMedia, file_name: media.filename, len: String(media.bytes.byteLength) } };
      const id = await sendItems(chatId, contextToken, [item]);
      if (media.caption?.trim()) {
        for (const chunk of splitText(media.caption.trim(), MAX_MESSAGE)) {
          await sendItems(chatId, contextToken, [{ type: 1, text_item: { text: chunk } }]).catch((err) => ctx.log.debug("weixin caption failed", { err: errorMessage(err) }));
        }
      }
      return id;
    },
    async sendTyping(chatId) {
      try {
        const timeout = AbortSignal.timeout(TYPING_TIMEOUT_MS);
        const contextToken = contextTokenOf(chatId);
        if (!token || !contextToken)
          return;
        let ticket = typingTickets.get(chatId);
        if (!ticket) {
          const cfg = await client.post("/ilink/bot/getconfig", { ilink_user_id: chatId, context_token: contextToken }, timeout);
          ticket = cfg.typing_ticket;
          if (!ticket)
            return;
          if (contextTokenOf(chatId) !== contextToken)
            return;
          typingTickets.set(chatId, ticket);
        }
        await client.post("/ilink/bot/sendtyping", { ilink_user_id: chatId, typing_ticket: ticket, status: 1 }, timeout);
      } catch (err) {
        ctx.log.debug("weixin typing failed", { err: errorMessage(err) });
      }
    }
  };
  return {
    port,
    isRunning: () => running && connected,
    async start(sink) {
      inbound.attach(sink);
      restoreBinding();
      stopper = new AbortController;
      const signal = AbortSignal.any([stopper.signal, ctx.signal]);
      running = true;
      connected = false;
      loop = run(signal).catch((err) => {
        running = false;
        connected = false;
        ctx.log.error("weixin channel stopped", { err: errorMessage(err) });
        ctx.reportStatus({ state: "error", error: errorMessage(err).slice(0, 200) });
      });
    },
    async stop() {
      running = false;
      connected = false;
      stopper?.abort(new Error("instance stopped"));
      await loop?.catch(() => {
        return;
      });
      loop = undefined;
      if (notifyStarted) {
        notifyStarted = false;
        await notify("notifystop");
      }
      inbound.detach();
    }
  };
}
var weixinDriver = defineChannelDriver({
  platform: PLATFORM,
  name: "WeChat (\u5FAE\u4FE1 ClawBot)",
  description: "Personal WeChat over Tencent's official iLink Bot API: QR code binding in the console, HTTP long polling, typing indicator, encrypted media in and out.",
  capabilities: CAPABILITIES,
  instanceConfigSchema: WeixinConfig,
  createInstance: (ctx) => createWeixinInstance(ctx)
});
var src_default = definePlugin({
  id: "channel-weixin",
  name: "WeChat (\u5FAE\u4FE1 ClawBot)",
  description: "Connect personal WeChat via Tencent official iLink Bot API: QR code binding in console, HTTP long polling, typing indicator, encrypted media in and out.",
  names: { "zh-CN": "\u4E2A\u4EBA\u5FAE\u4FE1\u901A\u9053" },
  descriptions: { "zh-CN": "\u5728\u63A7\u5236\u53F0\u626B\u7801\u7ED1\u5B9A\u4E2A\u4EBA\u5FAE\u4FE1\uFF0C\u901A\u8FC7\u817E\u8BAF iLink Bot API \u6536\u53D1\u6D88\u606F\uFF0C\u652F\u6301\u8F93\u5165\u72B6\u6001\u63D0\u793A\u548C\u52A0\u5BC6\u5A92\u4F53\u4F20\u8F93\u3002" },
  version: "2.1.2",
  risk: "elevated",
  category: "channel",
  permissions: {
    channel: [PLATFORM],
    network: ["*.weixin.qq.com"],
    secrets: ["weixin_bot_token"],
    storage: ["plugin"],
    tools: [],
    automation: []
  },
  setup(api) {
    api.channel(weixinDriver);
  }
});
export {
  CAPABILITIES,
  IlinkClient,
  IlinkError,
  MAX_FILE_BYTES,
  MAX_MESSAGE,
  PLATFORM,
  WeixinConfig,
  createWeixinInstance,
  decryptAes128Ecb,
  src_default as default,
  encryptAes128Ecb,
  itemTypeOf,
  parseAesKey,
  parseWeixinApiJson,
  randomUin,
  splitText,
  textOf,
  weixinDriver
};
