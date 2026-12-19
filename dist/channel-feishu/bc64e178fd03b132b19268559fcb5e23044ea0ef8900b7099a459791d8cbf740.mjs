// @bun
// plugins/channel-feishu/src/index.ts
import {
  defineChannelDriver,
  definePlugin,
  z as z2
} from "@tgseek/sdk";

// lib/common.ts
function uploadFilename(name) {
  const leaf = name.split(/[\\/]/).pop().replace(/[\p{Cc}\p{Bidi_Control}"]/gu, "").trim();
  return !leaf || /^\.+$/.test(leaf) ? "file" : leaf.slice(-200).toWellFormed();
}
function mediaLabel(media) {
  return [media.kind === "audio" ? media.performer : undefined, media.title].map((part) => part?.replace(/[\p{Cc}\p{Bidi_Control}]/gu, "").trim()).filter(Boolean).join(" - ").slice(0, 255).toWellFormed();
}
function mediaCaption(media) {
  if (media.kind !== "audio" && media.kind !== "video")
    return media.caption;
  const label = mediaLabel(media);
  if (!label)
    return media.caption;
  const caption = media.caption?.trim();
  if (!caption || caption === media.title?.trim())
    return label;
  return caption.includes(label) ? caption : `${label}
${caption}`;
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

class ReconnectBackoff {
  attempt = 0;
  next(connectedAt, now = Date.now(), cap = 60000, minimum = 0) {
    if (connectedAt !== undefined && now - connectedAt >= 60000)
      this.attempt = 0;
    const attempt = this.attempt++;
    return (attempt ? minimum : 0) + backoffMs(attempt, cap);
  }
}
async function abortable(promise, signal) {
  if (!signal)
    return promise;
  signal.throwIfAborted();
  const cancelled = Promise.withResolvers();
  const abort = () => cancelled.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([promise, cancelled.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
function waitReady(first, loop, signal) {
  const exited = loop.then(() => {
    throw new Error("connection stopped before startup");
  });
  return abortable(Promise.race([first, exited]), signal);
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
function utf8(text) {
  return encoder.encode(text);
}
function toHex(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = "";
  for (const b of view)
    out += b.toString(16).padStart(2, "0");
  return out;
}
function fromBase64(text) {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0;i < binary.length; i++)
    out[i] = binary.charCodeAt(i);
  return out;
}
function toBase64(bytes) {
  let binary = "";
  for (const b of bytes)
    binary += String.fromCharCode(b);
  return btoa(binary);
}
function safeEqual(a, b) {
  const x = utf8(a);
  const y = utf8(b);
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0;i < n; i++)
    diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}
async function sha256Hex(data) {
  return toHex(await crypto.subtle.digest("SHA-256", typeof data === "string" ? utf8(data) : data));
}
function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", ...headers } });
}
function text(body, status = 200) {
  return new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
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
function hostAllowed(patterns, host) {
  const name = host.toLowerCase().replace(/\.$/, "");
  return patterns.some((pattern) => pattern === "*" || pattern === name || pattern.startsWith("*.") && name.endsWith(pattern.slice(1)) && name.length > pattern.length - 1);
}
function openSocket(url, options) {
  const { headers, protocols } = options;
  let socket;
  if (options.ws) {
    socket = options.ws.connect(url, { headers, protocols });
  } else {
    const target = new URL(url);
    if (target.protocol !== "wss:" && target.protocol !== "ws:")
      throw new Error(`unsupported WebSocket scheme: ${target.protocol}`);
    if (!hostAllowed(options.hosts, target.hostname))
      throw new Error(`WebSocket host ${target.hostname} is not in the plugin's network permissions`);
    if (options.proxyMode === "proxy") {
      throw new Error("this transport uses a WebSocket, which cannot be routed through the web proxy; set the instance's proxy mode to direct or use the webhook transport");
    }
    socket = headers ? new WebSocket(target.href, { headers, protocols }) : new WebSocket(target.href, protocols);
  }
  if (options.binaryType)
    socket.binaryType = options.binaryType;
  return socket;
}
function socketOpened(socket, signal, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => fail(new Error("WebSocket connection timed out")), timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("error", onError);
      socket.removeEventListener("close", onClose);
      signal.removeEventListener("abort", onAbort);
    };
    const fail = (err) => {
      cleanup();
      try {
        socket.close();
      } catch {}
      reject(err);
    };
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onError = () => fail(new Error("WebSocket connection failed"));
    const onClose = (ev) => fail(new Error(`WebSocket closed during connect (${ev.code})`));
    const onAbort = () => fail(new Error("aborted"));
    if (signal.aborted)
      return onAbort();
    socket.addEventListener("open", onOpen);
    socket.addEventListener("error", onError);
    socket.addEventListener("close", onClose);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
function socketClosed(socket, signal) {
  return new Promise((resolve) => {
    if (socket.readyState === WebSocket.CLOSED)
      return resolve(1006);
    const onClose = (ev) => {
      signal.removeEventListener("abort", onAbort);
      resolve(ev.code);
    };
    const onAbort = () => {
      socket.removeEventListener("close", onClose);
      try {
        socket.close(1000, "instance stopped");
      } catch {}
      resolve(1000);
    };
    if (signal.aborted)
      return onAbort();
    socket.addEventListener("close", onClose, { once: true });
    signal.addEventListener("abort", onAbort, { once: true });
  });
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
function inboundLinks(targets) {
  const links = new Set;
  for (const target of targets) {
    if (typeof target !== "string")
      continue;
    const url = target.trim();
    if (url)
      links.add(url);
    if (links.size === 50)
      break;
  }
  return links.size ? { links: [...links] } : {};
}
var MAX_REACTIONS = 20;
var MAX_REACTION_CHARS = 64;
function reactionList(names) {
  const out = [];
  for (const name of names) {
    if (typeof name !== "string" || !name || name.length > MAX_REACTION_CHARS || out.includes(name))
      continue;
    out.push(name);
    if (out.length === MAX_REACTIONS)
      break;
  }
  return out;
}
function comparableText(text) {
  return text.replace(/\[([^\[\]\n]*)\]\([^)\n]*(?:\)|$)/g, "$1").replace(/<https?:\/\/[^<>|\s]+\|([^<>]*)>/gi, "$1").replace(/ \(https?:\/\/[^)\s]+(?:\)|$)/gi, "").replace(/\[([^\[\]\n]*)\]?$/, "$1").replace(/^[ \t|:]*-[ \t|:+-]*$/gm, " ").replace(/[*_~`]/g, "").replace(/[|\s]+/g, " ").trim();
}
function matchesPreview(partial, finalText) {
  const frame = partial.trimEnd().replace(/\u258C$/, "").trim();
  if (frame === "|")
    return /^(?:```\n)?[^|\n]*\|[^\n]*\n[ |:]*-/.test(finalText);
  const prefix = comparableText(frame).replace(/(?:\u2026|\.\.\.)$/, "").trimEnd();
  return prefix.length > 0 && comparableText(finalText).startsWith(prefix);
}
function adoptsPreview(preview, finalText, draftId) {
  if (draftId !== undefined)
    return preview.draftId === draftId;
  return finalText === undefined || matchesPreview(preview.lastText, finalText);
}

// lib/markdown.ts
function splitCode(md) {
  const out = [];
  const re = /```[\s\S]*?(?:```|$)|``[^`][\s\S]*?``|`[^`\n]+`/g;
  let last = 0;
  for (const m of md.matchAll(re)) {
    if (m.index > last)
      out.push({ code: false, text: md.slice(last, m.index) });
    out.push({ code: true, text: m[0] });
    last = m.index + m[0].length;
  }
  if (last < md.length)
    out.push({ code: false, text: md.slice(last) });
  return out;
}
function toFeishuMarkdown(md) {
  return splitCode(md).map(({ code, text }) => code ? text : text.replace(/(^|[\s(\uFF08])_([^_\n]+?)_(?=$|[\s).,!?:;\uFF0C\u3002\uFF01\uFF1F\uFF1A\uFF1B\uFF09])/gm, "$1*$2*").replace(/\|\|([^|\n]+?)\|\|/g, "$1")).join("");
}

// plugins/channel-feishu/src/api.ts
var DOMAINS = { feishu: "https://open.feishu.cn", lark: "https://open.larksuite.com" };

class FeishuApiError extends Error {
  path;
  code;
  msg;
  status;
  name = "FeishuApiError";
  constructor(path, code, msg, status = 200) {
    super(`Feishu ${path} failed (${code}): ${msg}`);
    this.path = path;
    this.code = code;
    this.msg = msg;
    this.status = status;
  }
}

class FeishuApi {
  http;
  base;
  appId;
  appSecret;
  lifetime;
  token;
  pending;
  constructor(http, base, appId, appSecret, lifetime) {
    this.http = http;
    this.base = base;
    this.appId = appId;
    this.appSecret = appSecret;
    this.lifetime = lifetime;
  }
  async tenantToken(signal) {
    signal?.throwIfAborted();
    if (this.token && this.token.expiresAt > Date.now() + 300000)
      return this.token.value;
    this.pending ??= (async () => {
      try {
        const res = await this.http.fetch(`${this.base}/open-apis/auth/v3/tenant_access_token/internal`, {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify({ app_id: this.appId, app_secret: this.appSecret }),
          signal: AbortSignal.any([AbortSignal.timeout(20000), ...this.lifetime ? [this.lifetime] : []])
        });
        const body = await res.json();
        if (body.code !== 0 || !body.tenant_access_token)
          throw new FeishuApiError("tenant_access_token", body.code, body.msg ?? `HTTP ${res.status}`, res.status);
        this.token = { value: body.tenant_access_token, expiresAt: Date.now() + (body.expire ?? 7200) * 1000 };
        return body.tenant_access_token;
      } finally {
        this.pending = undefined;
      }
    })();
    return abortable(this.pending, signal);
  }
  async raw(method, path, options = {}) {
    const signal = AbortSignal.any([AbortSignal.timeout(30000), ...options.signal ? [options.signal] : []]);
    const token = await this.tenantToken(signal);
    const url = new URL(`${this.base}${path}`);
    for (const [k, v] of Object.entries(options.query ?? {}))
      url.searchParams.set(k, v);
    const headers = { authorization: `Bearer ${token}` };
    let body;
    if (options.form)
      body = options.form;
    else if (options.body !== undefined) {
      headers["content-type"] = "application/json; charset=utf-8";
      body = JSON.stringify(options.body);
    }
    try {
      return await this.http.fetch(url, { method, headers, body, signal });
    } catch (err) {
      if (signal.aborted)
        throw err;
      throw new FeishuApiError(path, -1, `network error: ${errorMessage(err)}`, 0);
    }
  }
  async request(method, path, options = {}) {
    const deadline = Date.now() + 30000;
    for (let attempt = 0;; attempt++) {
      const res = await this.raw(method, path, options);
      if (res.status === 429) {
        res.body?.cancel().catch(() => {});
        const header = res.headers.get("retry-after")?.trim();
        const delay = header && /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header ?? "") - Date.now();
        const wait = Number.isFinite(delay) && delay >= 0 ? delay : 1000 * (attempt + 1);
        if (attempt >= 3 || Date.now() + wait >= deadline)
          throw new FeishuApiError(path, 429, "rate limited", 429);
        await sleep(wait, options.signal);
        continue;
      }
      let body;
      try {
        body = await res.json();
      } catch {
        throw new FeishuApiError(path, -1, `invalid response (HTTP ${res.status})`, res.status);
      }
      if (res.status >= 500 || !res.ok && !body?.code || typeof body?.code !== "number") {
        throw new FeishuApiError(path, -1, "invalid response", res.status);
      }
      if (body.code === 99991400 && attempt < 3) {
        await sleep(1000 * (attempt + 1), options.signal);
        continue;
      }
      if ((body.code === 99991663 || body.code === 99991668 || body.code === 99991661) && attempt < 1) {
        this.token = undefined;
        continue;
      }
      if (body.code !== 0)
        throw new FeishuApiError(path.replace(/o[a-z]_[A-Za-z0-9]+/g, ":id"), body.code, body.msg ?? `HTTP ${res.status}`, res.status);
      return body.data ?? {};
    }
  }
}
async function decryptEvent(encryptKey, encrypted) {
  const keyBytes = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(encryptKey)));
  const data = fromBase64(encrypted);
  if (data.length < 32 || data.length % 16 !== 0)
    throw new Error("invalid encrypted payload");
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "AES-CBC" }, false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt({ name: "AES-CBC", iv: data.subarray(0, 16) }, key, data.subarray(16));
  return new TextDecoder().decode(plain);
}
async function verifyLarkSignature(encryptKey, timestamp, nonce, body, signature) {
  if (!timestamp || !nonce || !signature)
    return false;
  return safeEqual(await sha256Hex(`${timestamp}${nonce}${encryptKey}${body}`), signature.toLowerCase());
}

// plugins/channel-feishu/src/frame.ts
var FRAME_CONTROL = 0;
var FRAME_DATA = 1;
var encoder2 = new TextEncoder;
var decoder = new TextDecoder;

class Writer {
  parts = [];
  varint(value) {
    let v = BigInt.asUintN(64, BigInt(value));
    while (v >= 0x80n) {
      this.parts.push(Number(v & 0x7fn) | 128);
      v >>= 7n;
    }
    this.parts.push(Number(v));
    return this;
  }
  tag(field, wire) {
    return this.varint(field << 3 | wire);
  }
  bytes(field, value) {
    this.tag(field, 2).varint(value.length);
    for (const b of value)
      this.parts.push(b);
    return this;
  }
  string(field, value) {
    return this.bytes(field, encoder2.encode(value));
  }
  finish() {
    return Uint8Array.from(this.parts);
  }
}

class Reader {
  buf;
  pos = 0;
  constructor(buf) {
    this.buf = buf;
  }
  get done() {
    return this.pos >= this.buf.length;
  }
  varint() {
    let result = 0n;
    let shift = 0n;
    for (let i = 0;i < 10; i++) {
      if (this.pos >= this.buf.length)
        throw new Error("truncated varint");
      const byte = this.buf[this.pos++];
      result |= BigInt(byte & 127) << shift;
      if ((byte & 128) === 0)
        return result;
      shift += 7n;
    }
    throw new Error("varint too long");
  }
  bytes() {
    const length = Number(this.varint());
    if (this.pos + length > this.buf.length)
      throw new Error("truncated field");
    const out = this.buf.subarray(this.pos, this.pos + length);
    this.pos += length;
    return out;
  }
  skip(wire) {
    if (wire === 0)
      this.varint();
    else if (wire === 1)
      this.pos += 8;
    else if (wire === 2)
      this.bytes();
    else if (wire === 5)
      this.pos += 4;
    else
      throw new Error(`unsupported wire type ${wire}`);
  }
}
function encodeFrame(frame) {
  const w = new Writer;
  w.tag(1, 0).varint(frame.seqId);
  w.tag(2, 0).varint(frame.logId);
  w.tag(3, 0).varint(frame.service);
  w.tag(4, 0).varint(frame.method);
  for (const header of frame.headers) {
    w.bytes(5, new Writer().string(1, header.key).string(2, header.value).finish());
  }
  if (frame.payloadEncoding !== undefined)
    w.string(6, frame.payloadEncoding);
  if (frame.payloadType !== undefined)
    w.string(7, frame.payloadType);
  if (frame.payload !== undefined)
    w.bytes(8, frame.payload);
  if (frame.logIdNew !== undefined)
    w.string(9, frame.logIdNew);
  return w.finish();
}
function decodeHeader(buf) {
  const r = new Reader(buf);
  const header = { key: "", value: "" };
  while (!r.done) {
    const tag = Number(r.varint());
    const field = tag >> 3;
    if (field === 1 && (tag & 7) === 2)
      header.key = decoder.decode(r.bytes());
    else if (field === 2 && (tag & 7) === 2)
      header.value = decoder.decode(r.bytes());
    else
      r.skip(tag & 7);
  }
  return header;
}
function decodeFrame(buf) {
  const r = new Reader(buf);
  const frame = { seqId: 0n, logId: 0n, service: 0, method: 0, headers: [] };
  while (!r.done) {
    const tag = Number(r.varint());
    const field = tag >> 3;
    const wire = tag & 7;
    switch (field) {
      case 1:
        frame.seqId = r.varint();
        break;
      case 2:
        frame.logId = r.varint();
        break;
      case 3:
        frame.service = Number(BigInt.asIntN(32, r.varint()));
        break;
      case 4:
        frame.method = Number(BigInt.asIntN(32, r.varint()));
        break;
      case 5:
        frame.headers.push(decodeHeader(r.bytes()));
        break;
      case 6:
        frame.payloadEncoding = decoder.decode(r.bytes());
        break;
      case 7:
        frame.payloadType = decoder.decode(r.bytes());
        break;
      case 8:
        frame.payload = r.bytes().slice();
        break;
      case 9:
        frame.logIdNew = decoder.decode(r.bytes());
        break;
      default:
        r.skip(wire);
    }
  }
  return frame;
}
function headerOf(frame, key) {
  return frame.headers.find((h) => h.key === key)?.value;
}

// plugins/channel-feishu/src/tools.ts
import { ChannelToolResult, defineChannelTool, PluginToolError, z } from "@tgseek/sdk";
var FEISHU_TOOL_NAMES = ["feishu_send_card", "feishu_set_chat_info"];
var CARD_TEMPLATES = ["blue", "wathet", "turquoise", "green", "yellow", "orange", "red", "carmine", "violet", "purple", "indigo", "grey", "default"];
function buildRichCard(input) {
  const elements = [{ tag: "markdown", content: toFeishuMarkdown(input.markdown) || " " }];
  if (input.buttons?.length) {
    elements.push({
      tag: "column_set",
      flex_mode: "flow",
      horizontal_spacing: "8px",
      columns: input.buttons.map((b, i) => ({
        tag: "column",
        width: "auto",
        elements: [{ tag: "button", text: { tag: "plain_text", content: b.text }, type: i === 0 ? "primary" : "default", behaviors: [{ type: "open_url", default_url: b.url }] }]
      }))
    });
  }
  return {
    schema: "2.0",
    config: { update_multi: true },
    header: { title: { tag: "plain_text", content: input.title }, template: input.template ?? "blue" },
    body: { elements }
  };
}
function createFeishuTools(deps) {
  function ownInstance(ctx) {
    if (ctx.chat.instanceId !== deps.instanceId)
      throw new PluginToolError("This tool only works in conversations of the Feishu bot it belongs to.");
  }
  async function call(label, work) {
    try {
      return await work();
    } catch (err) {
      if (err instanceof FeishuApiError)
        throw new PluginToolError(`Feishu refused to ${label}: ${err.msg} (${err.code})`);
      throw err;
    }
  }
  const sendCard = defineChannelTool({
    name: "feishu_send_card",
    description: "Send an interactive Feishu card to the current conversation: a title, a Markdown body, a header colour and up to 5 link buttons.",
    schema: z.object({
      title: z.string().trim().min(1).max(100),
      markdown: z.string().trim().min(1).max(5000).describe("Card body in Markdown"),
      template: z.enum(CARD_TEMPLATES).optional().describe("Header colour; default blue"),
      buttons: z.array(z.object({
        text: z.string().trim().min(1).max(40),
        url: z.url({ protocol: /^https?$/ }).max(2048)
      })).max(5).optional().describe("Link buttons")
    }),
    anyOf: ["chat"],
    scopes: ["chat", "dm"],
    async execute(args, ctx) {
      ownInstance(ctx);
      const card = buildRichCard({ title: args.title, markdown: args.markdown, ...args.template ? { template: args.template } : {}, ...args.buttons ? { buttons: args.buttons } : {} });
      const thread = ctx.turn?.threadId;
      try {
        const messageId = await deps.deliver(ctx.chat.chatId, "interactive", card, thread ? { threadId: thread } : {});
        return new ChannelToolResult({ ok: true, messageId }, { kind: "text", certainty: "sent" });
      } catch (err) {
        if (err instanceof FeishuApiError && err.code > 0)
          throw new PluginToolError(`Feishu refused to send the card: ${err.msg} (${err.code})`);
        return new ChannelToolResult({ ok: false, uncertain: true }, { kind: "text", certainty: "uncertain" });
      }
    }
  });
  const setChatInfo = defineChannelTool({
    name: "feishu_set_chat_info",
    description: "Change the name and/or description of the current Feishu group (the bot must be allowed to edit group info).",
    schema: z.object({
      name: z.string().trim().min(1).max(60).optional().describe("New group name"),
      description: z.string().trim().max(100).optional().describe("New group description; an empty string clears it")
    }),
    anyOf: ["mod"],
    scopes: ["chat"],
    async execute(args, ctx) {
      ownInstance(ctx);
      if (args.name === undefined && args.description === undefined)
        throw new PluginToolError("Provide at least name or description.");
      const chatId = ctx.chat.chatId;
      if (!chatId.startsWith("oc_"))
        throw new PluginToolError("Only the info of a group chat can be changed.");
      await call("update the chat info", () => deps.api.request("PUT", `/open-apis/im/v1/chats/${chatId}`, {
        body: { ...args.name !== undefined ? { name: args.name } : {}, ...args.description !== undefined ? { description: args.description } : {} }
      }));
      deps.forgetChat(chatId);
      return { ok: true, ...args.name !== undefined ? { name: args.name } : {}, ...args.description !== undefined ? { description: args.description } : {} };
    }
  });
  return [sendCard, setChatInfo];
}

// plugins/channel-feishu/src/index.ts
var PLATFORM = "feishu";
var MAX_MESSAGE = 6000;
var MAX_IMAGE_BYTES = 10 * 1024 * 1024;
var MAX_FILE_BYTES = 20 * 1024 * 1024;
var MAX_SENT_CHATS = 5000;
var MAX_UPLOAD_BYTES = 30 * 1024 * 1024;
var DRAFT_INTERVAL_MS = 300;
var EDIT_DRAFT_INTERVAL_MS = 1000;
var ANSWER_WAIT_MS = 2500;
var FeishuConfig = z2.object({
  domain: z2.enum(["feishu", "lark"]).default("feishu").describe("feishu: open.feishu.cn; lark: open.larksuite.com"),
  appId: z2.string().regex(/^cli_[A-Za-z0-9]+$/, "a cli_\u2026 App ID"),
  appSecretSecret: z2.string().min(1).max(64).describe("Vault secret (kind feishu_app_secret) with the App Secret"),
  mode: z2.enum(["websocket", "webhook"]).default("websocket").describe("websocket: long connection; webhook: Events request URL"),
  verificationTokenSecret: z2.string().min(1).max(64).optional().describe("Vault secret (kind feishu_verification_token), webhook mode"),
  encryptKeySecret: z2.string().min(1).max(64).optional().describe("Vault secret (kind feishu_encrypt_key), webhook mode"),
  streaming: z2.boolean().default(true).describe("Stream replies with CardKit streaming cards")
});
var CAPABILITIES = {
  richFormat: "markdown",
  maxMessageLength: MAX_MESSAGE,
  supportsThreads: true,
  supportsEdit: true,
  supportsDelete: true,
  supportsFiles: true,
  supportsTyping: false,
  supportsButtons: true,
  supportsModeration: true
};
function buildCard(markdown, buttons, streaming = false) {
  const elements = [{ tag: "markdown", element_id: "md", content: markdown || " " }];
  for (const row of buttons ?? []) {
    const columns = row.flatMap((b) => {
      const label = { tag: "plain_text", content: b.text.slice(0, 60) || "\xB7" };
      if (b.url)
        return [{ tag: "column", width: "auto", elements: [{ tag: "button", text: label, type: "default", behaviors: [{ type: "open_url", default_url: b.url }] }] }];
      if (b.data !== undefined)
        return [{ tag: "column", width: "auto", elements: [{ tag: "button", text: label, type: "default", behaviors: [{ type: "callback", value: { tgseek: b.data } }] }] }];
      return [];
    });
    if (columns.length)
      elements.push({ tag: "column_set", flex_mode: "flow", horizontal_spacing: "8px", columns });
  }
  return {
    schema: "2.0",
    config: {
      update_multi: true,
      ...streaming ? { streaming_mode: true, streaming_config: { print_frequency_ms: { default: 40 }, print_step: { default: 2 }, print_strategy: "fast" } } : {}
    },
    body: { elements }
  };
}
var DRAFT_ORPHAN_MS = 120000;
function textAfterMention(type, content, mentions = [], selfOpenId) {
  if (type !== "text" || !selfOpenId)
    return;
  let raw = "";
  try {
    raw = String(JSON.parse(content).text ?? "");
  } catch {
    return;
  }
  const lead = [...mentions].sort((a, b) => b.key.length - a.key.length).find((m) => m.key && raw.startsWith(m.key));
  if (!lead || lead.id.open_id !== selfOpenId)
    return;
  return parseContent(type, JSON.stringify({ text: raw.slice(lead.key.length) }), mentions).text.trimStart();
}
function parseContent(type, content, mentions = []) {
  let data = {};
  try {
    data = JSON.parse(content);
  } catch {}
  const ordered = [...mentions].sort((a, b) => b.key.length - a.key.length);
  const withMentions = (value) => ordered.reduce((acc, m) => acc.split(m.key).join(`@${m.name}`), value);
  switch (type) {
    case "text":
      return { text: withMentions(String(data.text ?? "")), imageKeys: [], files: [] };
    case "post": {
      const post = data.content ? data : Object.values(data).find((v) => v && typeof v === "object" && ("content" in v));
      const imageKeys = [];
      const links = [];
      const lines = (post?.content ?? []).map((line) => line.map((node) => {
        switch (node.tag) {
          case "text":
            return node.text ?? "";
          case "a":
            if (node.href)
              links.push(node.href);
            return node.href ? `${node.text ?? node.href} (${node.href})` : node.text ?? "";
          case "at":
            return `@${node.user_name ?? node.user_id ?? ""}`;
          case "img":
            if (node.image_key)
              imageKeys.push(node.image_key);
            return "[\u56FE\u7247]";
          case "code_block":
            return node.text ?? "";
          case "emotion":
            return node.emoji_type ? `:${node.emoji_type}:` : "";
          default:
            return node.text ?? "";
        }
      }).join(""));
      const body = [post?.title, ...lines].filter(Boolean).join(`
`);
      return { ...inboundLinks(links), text: withMentions(body), imageKeys, files: [] };
    }
    case "image":
      return { text: "[\u56FE\u7247]", imageKeys: typeof data.image_key === "string" ? [data.image_key] : [], files: [] };
    case "file":
      return { text: `[\u6587\u4EF6 ${String(data.file_name ?? "")}]`.replace(" ]", "]"), imageKeys: [], files: fileOf(data, "document") };
    case "audio":
      return { text: "[\u8BED\u97F3]", imageKeys: [], files: fileOf(data, "voice") };
    case "media":
      return { text: "[\u89C6\u9891]", imageKeys: [], files: fileOf(data, "video") };
    case "sticker":
      return { text: "[\u8868\u60C5]", imageKeys: [], files: [] };
    case "interactive":
      return { text: "[\u5361\u7247]", imageKeys: [], files: [] };
    case "share_chat":
      return { text: "[\u7FA4\u540D\u7247]", imageKeys: [], files: [] };
    case "share_user":
      return { text: "[\u4E2A\u4EBA\u540D\u7247]", imageKeys: [], files: [] };
    case "location":
      return { text: "[\u4F4D\u7F6E]", imageKeys: [], files: [] };
    default:
      return { text: `[${type}]`, imageKeys: [], files: [] };
  }
}
function fileOf(data, kind) {
  if (typeof data.file_key !== "string" || !data.file_key)
    return [];
  const duration = typeof data.duration === "number" && data.duration > 0 ? Math.round(data.duration / 1000) : undefined;
  return [{
    key: data.file_key,
    kind,
    ...typeof data.file_name === "string" && data.file_name ? { filename: data.file_name } : {},
    ...duration !== undefined ? { durationSec: duration } : {}
  }];
}
var FEISHU_EMOJI = {
  "\uD83D\uDC4D": "THUMBSUP",
  "\uD83D\uDC4E": "ThumbsDown",
  "\u2764\uFE0F": "HEART",
  "\u2764": "HEART",
  "\uD83D\uDD25": "Fire",
  "\uD83D\uDC4F": "APPLAUSE",
  "\uD83D\uDE02": "LAUGH",
  "\uD83E\uDD23": "LOL",
  "\uD83D\uDE04": "SMILE",
  "\uD83D\uDE0A": "BLUSH",
  "\uD83C\uDF89": "PARTY",
  "\uD83D\uDC4C": "OK",
  "\uD83D\uDE4F": "THANKS",
  "\uD83D\uDCAA": "MUSCLE",
  "\u2705": "DONE",
  "\u2714\uFE0F": "CheckMark",
  "\u274C": "CrossMark",
  "\uD83E\uDD14": "THINKING",
  "\uD83D\uDE2D": "SOB",
  "\uD83D\uDE22": "CRY",
  "\uD83D\uDE2E": "WOW",
  "\uD83D\uDE31": "TERROR",
  "\uD83D\uDCAF": "Hundred",
  "\uD83C\uDF39": "ROSE",
  "\uD83C\uDF7A": "BEER",
  "\uD83C\uDF82": "CAKE",
  "\uD83C\uDF81": "GIFT",
  "\uD83D\uDC94": "HEARTBROKEN",
  "\uD83D\uDCA9": "POOP",
  "\uD83D\uDC4B": "WAVE",
  "\uD83E\uDD1D": "SHAKE",
  "\uD83D\uDE21": "ANGRY",
  "\uD83D\uDE18": "KISS",
  "\uD83D\uDE09": "WINK",
  "\u2615": "Coffee",
  "\uD83C\uDFC6": "Trophy",
  "\uD83D\uDCA3": "BOMB",
  "\uD83C\uDFB5": "Music",
  "\uD83D\uDC40": "GLANCE",
  "\uD83E\uDEE1": "SALUTE",
  "\u2795": "JIAYI",
  "\uD83D\uDE05": "SWEAT",
  "\uD83D\uDE4C": "PRAISE",
  "\uD83E\uDD17": "HUG",
  "\uD83D\uDE34": "SLEEP",
  "\uD83E\uDD2E": "PUKE",
  "\uD83D\uDC80": "SKULL",
  "\uD83D\uDE0E": "SMUG"
};
function feishuEmojiType(emoji) {
  const mapped = FEISHU_EMOJI[emoji] ?? FEISHU_EMOJI[emoji.replace(/\uFE0F/g, "")];
  if (mapped)
    return mapped;
  if (/^[A-Za-z][A-Za-z0-9_]{1,63}$/.test(emoji))
    return emoji;
  throw new Error(`Feishu has no reaction for ${emoji}; use one of ${Object.keys(FEISHU_EMOJI).slice(0, 12).join(" ")} or a Feishu emoji_type such as THUMBSUP`);
}
var REACTION_EMOJI = {
  thumbsup: "\uD83D\uDC4D",
  thumbsdown: "\uD83D\uDC4E",
  ok: "\uD83D\uDC4C",
  done: "\u2705",
  heart: "\u2764\uFE0F",
  applause: "\uD83D\uDC4F",
  muscle: "\uD83D\uDCAA",
  jiayi: "\uD83D\uDC4D",
  lgtm: "\uD83D\uDC4D",
  checkmark: "\u2705",
  crossmark: "\u274C",
  yes: "\u2705",
  no: "\u274C",
  minusone: "\uD83D\uDC4E"
};
var FROM_FEISHU = new Map;
for (const [emoji, type] of Object.entries(FEISHU_EMOJI))
  if (!FROM_FEISHU.has(type.toLowerCase()))
    FROM_FEISHU.set(type.toLowerCase(), emoji);
function feishuReactionEmoji(emojiType) {
  const key = emojiType.toLowerCase();
  return REACTION_EMOJI[key] ?? FROM_FEISHU.get(key) ?? key;
}
function fileType(filename) {
  const ext = /\.([A-Za-z0-9]+)$/.exec(filename)?.[1]?.toLowerCase() ?? "";
  if (ext === "pdf")
    return "pdf";
  if (ext === "doc" || ext === "docx")
    return "doc";
  if (ext === "xls" || ext === "xlsx" || ext === "csv")
    return "xls";
  if (ext === "ppt" || ext === "pptx")
    return "ppt";
  return "stream";
}
function createFeishuInstance(ctx, deps = {}) {
  const config = ctx.config;
  const base = DOMAINS[config.domain];
  const appSecret = ctx.secrets.resolve(config.appSecretSecret);
  const verificationToken = config.verificationTokenSecret ? ctx.secrets.resolve(config.verificationTokenSecret) : undefined;
  const encryptKey = config.encryptKeySecret ? ctx.secrets.resolve(config.encryptKeySecret) : undefined;
  if (config.mode === "webhook" && !verificationToken && !encryptKey)
    throw new Error("webhook mode needs verificationTokenSecret or encryptKeySecret to authenticate Feishu requests");
  const api = new FeishuApi(ctx.http, base, config.appId, appSecret, ctx.signal);
  const inbound = new Inbound(ctx);
  const names = new TtlMap(3600000, 5000);
  const chats = new TtlMap(3600000, 2000);
  const sent = new TtlMap(7 * 86400000, 20000);
  const sentChats = new TtlMap(7 * 86400000, MAX_SENT_CHATS);
  const seen = new TtlMap(30 * 60000, 20000);
  const softMuted = new TtlMap(24 * 60 * 60000, 20000);
  const webhookReplay = new TtlMap(5 * 60000, 20000);
  const answers = new Map;
  const drafts = new Map;
  const parts = new TtlMap(60000);
  let me;
  let running = false;
  let stopper;
  let loop;
  let socket;
  let cardKitAvailable = config.streaming;
  async function userName(openId) {
    const cached = names.get(openId);
    if (cached)
      return cached;
    try {
      const data = await api.request("GET", `/open-apis/contact/v3/users/${openId}`, { query: { user_id_type: "open_id" } });
      const name = data.user?.name || openId;
      names.set(openId, name);
      return name;
    } catch {
      names.set(openId, openId, 600000);
      return openId;
    }
  }
  async function chatInfo(chatId) {
    const cached = chats.get(chatId);
    if (cached)
      return cached;
    try {
      const data = await api.request("GET", `/open-apis/im/v1/chats/${chatId}`, { query: { user_id_type: "open_id" } });
      const info = { name: data.name || chatId, ...data.owner_id ? { ownerId: data.owner_id } : {} };
      chats.set(chatId, info);
      return info;
    } catch {
      return { name: chatId };
    }
  }
  function resourceFile(messageId, file) {
    return {
      kind: file.kind,
      ...file.filename ? { filename: file.filename } : {},
      ...file.kind === "voice" ? { mime: "audio/opus" } : file.kind === "video" ? { mime: "video/mp4" } : {},
      ...file.durationSec !== undefined ? { durationSec: file.durationSec } : {},
      async load(signal) {
        const res = await api.raw("GET", `/open-apis/im/v1/messages/${messageId}/resources/${file.key}`, { query: { type: "file" }, signal });
        if (!res.ok)
          throw new Error(`Feishu file download failed (HTTP ${res.status})`);
        return readCapped(res, MAX_FILE_BYTES);
      }
    };
  }
  function resourceImage(messageId, key) {
    return {
      mime: "image/png",
      async load(signal) {
        const res = await api.raw("GET", `/open-apis/im/v1/messages/${messageId}/resources/${key}`, { query: { type: "image" }, signal });
        if (!res.ok)
          throw new Error(`Feishu image download failed (HTTP ${res.status})`);
        return readCapped(res, MAX_IMAGE_BYTES);
      }
    };
  }
  async function onMessage(event) {
    const msg = event.message;
    const senderId = event.sender.sender_id.open_id;
    if (!senderId || event.sender.sender_type !== "user")
      return;
    const p2p = msg.chat_type === "p2p";
    p2pChats.set(msg.chat_id, p2p);
    if (p2p)
      peers.set(msg.chat_id, senderId);
    const mutedUntil = p2p ? undefined : softMuted.get(`${msg.chat_id}:${senderId}`);
    if (mutedUntil !== undefined) {
      if (mutedUntil > Date.now()) {
        await api.request("DELETE", `/open-apis/im/v1/messages/${msg.message_id}`).catch(() => {
          return;
        });
        return;
      }
      softMuted.delete(`${msg.chat_id}:${senderId}`);
    }
    const parsed = parseContent(msg.message_type, msg.content, msg.mentions);
    const afterMention = textAfterMention(msg.message_type, msg.content, msg.mentions, me?.openId);
    const chatId = p2p ? senderId : msg.chat_id;
    const message = {
      instanceId: ctx.instanceId,
      platform: PLATFORM,
      chatId,
      chatType: p2p ? "private" : "group",
      chatTitle: p2p ? await userName(senderId) : (await chatInfo(msg.chat_id)).name,
      chatUsername: null,
      ...msg.thread_id && msg.root_id ? { threadId: msg.root_id } : {},
      messageId: msg.message_id,
      sender: { id: senderId, name: await userName(senderId), isBot: false, kind: "user" },
      kind: msg.message_type === "text" || msg.message_type === "post" ? "text" : "media",
      text: parsed.text,
      ...parsed.links ? { links: parsed.links } : {},
      ...msg.parent_id ? { replyTo: {
        messageId: msg.parent_id,
        ...sentChats.get(msg.parent_id)?.chatId === chatId ? { fromSelf: true } : {}
      } } : {},
      mentionsSelf: Boolean(me && msg.mentions?.some((m) => m.id.open_id === me.openId)),
      ...afterMention !== undefined ? { textAfterMention: afterMention } : {},
      ...parsed.imageKeys.length ? { images: parsed.imageKeys.map((key) => resourceImage(msg.message_id, key)) } : {},
      ...parsed.files.length ? { attachments: parsed.files.map((file) => resourceFile(msg.message_id, file)) } : {},
      timestampMs: Number(msg.create_time) || Date.now(),
      raw: event
    };
    await inbound.dispatch({ type: "message", message });
  }
  async function onMembers(kind, event) {
    const chat = await chatInfo(event.chat_id);
    const operator = event.operator_id?.open_id;
    for (const member of event.users ?? []) {
      const userId = member.user_id.open_id;
      if (!userId)
        continue;
      if (kind === "joined" && isBanned(event.chat_id, userId)) {
        await removeMember(event.chat_id, userId).catch((err) => ctx.log.warn("feishu: banned member could not be removed", { err: errorMessage(err) }));
        continue;
      }
      await inbound.dispatch({ type: "member", event: {
        instanceId: ctx.instanceId,
        platform: PLATFORM,
        chatId: event.chat_id,
        chatType: "group",
        chatTitle: event.name ?? chat.name,
        chatUsername: null,
        kind,
        user: { id: userId, name: member.name ?? await userName(userId), isBot: false },
        ...operator && operator !== userId ? { actor: { id: operator, name: await userName(operator), isBot: false } } : {},
        timestampMs: Date.now()
      } });
    }
  }
  async function onBotMembership(kind, event) {
    if (kind === "self_removed")
      chats.delete(event.chat_id);
    await inbound.dispatch({ type: "member", event: {
      instanceId: ctx.instanceId,
      platform: PLATFORM,
      chatId: event.chat_id,
      chatType: "group",
      chatTitle: event.name ?? event.chat_id,
      chatUsername: null,
      kind,
      user: { id: me?.openId ?? ctx.instanceId, name: me?.name ?? ctx.name, isBot: true },
      ...event.operator_id?.open_id ? { actor: { id: event.operator_id.open_id, name: await userName(event.operator_id.open_id), isBot: false } } : {},
      timestampMs: Date.now()
    } });
  }
  async function onCardAction(action, eventId) {
    const value = action.action?.value;
    const data = typeof value === "object" && value !== null ? value.tgseek : undefined;
    const chatId = action.context?.open_chat_id;
    const userId = action.operator?.open_id;
    if (typeof data !== "string" || !chatId || !userId)
      return {};
    const messageId = action.context?.open_message_id;
    const target = messageId ? sentChats.get(messageId) : undefined;
    const p2p = target ? target.chatType === "private" : await isP2p(chatId);
    if (p2p === undefined || target && target.chatId !== (p2p ? userId : chatId))
      return {};
    if (p2p)
      peers.set(chatId, userId);
    const answered = new Promise((resolve) => {
      answers.set(eventId, resolve);
      setTimeout(() => resolve(undefined), ANSWER_WAIT_MS);
    });
    await inbound.dispatch({ type: "action", action: {
      instanceId: ctx.instanceId,
      platform: PLATFORM,
      chatId: p2p ? userId : chatId,
      chatType: p2p ? "private" : "group",
      actionId: eventId,
      data,
      ...messageId ? { messageId } : {},
      user: { id: userId, name: await userName(userId), isBot: false },
      timestampMs: Date.now()
    } });
    const toast = await answered;
    answers.delete(eventId);
    return toast ? { toast: { type: "info", content: toast.slice(0, 100) } } : {};
  }
  async function onReaction(event, added) {
    const userId = event.user_id?.open_id;
    if (event.operator_type !== "user" || !userId || userId === me?.openId || !event.message_id)
      return;
    const target = sentChats.get(event.message_id);
    const type = event.reaction_type?.emoji_type;
    if (!target || !type)
      return;
    const emoji = reactionList([feishuReactionEmoji(type)]);
    if (!emoji.length)
      return;
    await inbound.dispatch({ type: "reaction", reaction: {
      instanceId: ctx.instanceId,
      platform: PLATFORM,
      chatId: target.chatId,
      chatType: target.chatType,
      messageId: event.message_id,
      user: { id: userId, name: await userName(userId), isBot: false, kind: "user" },
      added: added ? emoji : [],
      removed: added ? [] : emoji,
      timestampMs: Number(event.action_time) || Date.now()
    } });
  }
  const peers = new TtlMap(86400000);
  const p2pChats = new TtlMap(86400000);
  async function isP2p(chatId) {
    const cached = p2pChats.get(chatId);
    if (cached !== undefined)
      return cached;
    try {
      const data = await api.request("GET", `/open-apis/im/v1/chats/${chatId}`);
      const p2p = data.chat_mode === "p2p";
      p2pChats.set(chatId, p2p);
      return p2p;
    } catch {
      return;
    }
  }
  async function onEnvelope(envelope) {
    const header = envelope.header;
    if (!header)
      return {};
    const eventId = header.event_id;
    if (header.event_id) {
      if (seen.has(header.event_id))
        return {};
      seen.set(header.event_id, true);
    }
    try {
      const event = envelope.event;
      switch (header.event_type) {
        case "im.message.receive_v1":
          await onMessage(event);
          return {};
        case "im.chat.member.user.added_v1":
          await onMembers("joined", event);
          return {};
        case "im.chat.member.user.deleted_v1":
        case "im.chat.member.user.withdrawn_v1":
          await onMembers("left", event);
          return {};
        case "im.chat.member.bot.added_v1":
          await onBotMembership("self_added", event);
          return {};
        case "im.chat.member.bot.deleted_v1":
          await onBotMembership("self_removed", event);
          return {};
        case "im.message.reaction.created_v1":
          await onReaction(event, true);
          return {};
        case "im.message.reaction.deleted_v1":
          await onReaction(event, false);
          return {};
        case "card.action.trigger":
          return onCardAction(event, header.event_id);
        default:
          return {};
      }
    } catch (err) {
      if (eventId)
        seen.delete(eventId);
      throw err;
    }
    return {};
  }
  async function deliver(chatId, msgType, content, opts = {}) {
    const id = await postMessage(chatId, msgType, content, opts);
    if (typeof id !== "string" || !id.trim())
      throw new Error("missing Feishu message receipt");
    sentChats.set(id, { chatId, chatType: chatId.startsWith("oc_") ? "group" : "private" });
    return id;
  }
  async function postMessage(chatId, msgType, content, opts) {
    const payload = { msg_type: msgType, content: JSON.stringify(content) };
    const replyTarget = opts.replyTo ?? opts.threadId;
    if (replyTarget) {
      try {
        const data = await api.request("POST", `/open-apis/im/v1/messages/${replyTarget}/reply`, {
          body: { ...payload, ...opts.threadId ? { reply_in_thread: true } : {} }
        });
        return data.message_id;
      } catch (err) {
        if (!(err instanceof FeishuApiError && err.code > 0 && (err.code === 230011 || /(?:message|reply target).*(?:deleted|recalled|not found|does not exist)/i.test(err.msg))))
          throw err;
        ctx.log.debug("feishu reply failed, sending normally", { err: errorMessage(err) });
      }
    }
    const idType = chatId.startsWith("oc_") ? "chat_id" : chatId.startsWith("on_") ? "union_id" : "open_id";
    const data = await api.request("POST", "/open-apis/im/v1/messages", {
      query: { receive_id_type: idType },
      body: { receive_id: chatId, ...payload }
    });
    return data.message_id;
  }
  function contentOf(message, buttons) {
    if (buttons?.length) {
      const md = message.format === "markdown" ? toFeishuMarkdown(message.text) : message.text;
      return { type: "interactive", content: buildCard(md, buttons), kind: { kind: "card" } };
    }
    if (message.format === "markdown") {
      return { type: "post", content: { zh_cn: { content: [[{ tag: "md", text: toFeishuMarkdown(message.text) }]] } }, kind: { kind: "post" } };
    }
    return { type: "text", content: { text: message.text }, kind: { kind: "text" } };
  }
  async function updateCardKit(cardId, kind, markdown, buttons) {
    kind.sequence++;
    await api.request("PUT", `/open-apis/cardkit/v1/cards/${cardId}`, {
      body: { card: { type: "card_json", data: JSON.stringify(buildCard(markdown, buttons)) }, sequence: kind.sequence }
    });
  }
  async function editMessage(messageId, message, buttons) {
    const kind = sent.get(messageId);
    const md = message.format === "markdown" ? toFeishuMarkdown(message.text) : message.text;
    if (kind?.kind === "cardkit")
      return updateCardKit(kind.cardId, kind, md, buttons);
    if (kind?.kind === "card" || !kind && buttons !== undefined) {
      await api.request("PATCH", `/open-apis/im/v1/messages/${messageId}`, { body: { content: JSON.stringify(buildCard(md, buttons)) } });
      return;
    }
    const { type, content } = contentOf(message);
    await api.request("PUT", `/open-apis/im/v1/messages/${messageId}`, { body: { msg_type: type, content: JSON.stringify(content) } });
  }
  const draftKey = (chatId, threadId) => `${chatId}\x00${threadId ?? ""}`;
  const reactions = new TtlMap(7 * 86400000, 20000);
  async function removeMember(chatId, userId) {
    await api.request("DELETE", `/open-apis/im/v1/chats/${chatId}/members`, { query: { member_id_type: "open_id" }, body: { id_list: [userId] } });
  }
  function isBanned(chatId, userId) {
    const until = ctx.storage.get(`ban:${chatId}:${userId}`);
    if (until === undefined)
      return false;
    if (until !== 0 && until < Date.now()) {
      ctx.storage.delete(`ban:${chatId}:${userId}`);
      return false;
    }
    return true;
  }
  async function uploadImage(blob, filename) {
    const form = new FormData;
    form.set("image_type", "message");
    form.set("image", blob, filename);
    return (await api.request("POST", "/open-apis/im/v1/images", { form })).image_key;
  }
  const port = {
    get identity() {
      return me ? { platform: PLATFORM, id: me.openId, name: me.name } : { platform: PLATFORM, id: ctx.instanceId, name: ctx.name };
    },
    async send(chatId, message, opts = {}) {
      const draft = drafts.get(draftKey(chatId, opts.threadId));
      if (draft && adoptsPreview(draft, message.format === "markdown" ? toFeishuMarkdown(message.text) : message.text, opts.draftId)) {
        drafts.delete(draftKey(chatId, opts.threadId));
        try {
          await editMessage(draft.messageId, message, opts.buttons ?? []);
          return draft.messageId;
        } catch (err) {
          ctx.log.debug("feishu preview adoption failed", { err: errorMessage(err) });
          await api.request("DELETE", `/open-apis/im/v1/messages/${draft.messageId}`).catch(() => {
            return;
          });
        }
      }
      const { type, content, kind } = contentOf(message, opts.buttons);
      const id = await deliver(chatId, type, content, opts);
      sent.set(id, kind);
      return id;
    },
    async edit(_chatId, messageId, message, opts = {}) {
      await editMessage(messageId, message, opts.buttons);
    },
    async deleteMessage(_chatId, messageId) {
      try {
        await api.request("DELETE", `/open-apis/im/v1/messages/${messageId}`);
        return true;
      } catch (err) {
        ctx.log.debug("feishu recall failed", { err: errorMessage(err) });
        return false;
      }
    },
    async sendDocument(chatId, file, caption, opts = {}) {
      const filename = uploadFilename(file.name);
      const image = /\.(?:png|jpe?g|gif|webp|bmp)$/i.test(filename) && file.bytes.byteLength <= MAX_IMAGE_BYTES;
      let msgType;
      let content;
      if (image) {
        msgType = "image";
        content = { image_key: await uploadImage(new Blob([file.bytes]), filename) };
      } else {
        const form = new FormData;
        form.set("file_type", "stream");
        form.set("file_name", filename);
        form.set("file", new Blob([file.bytes]), filename);
        const data = await api.request("POST", "/open-apis/im/v1/files", { form });
        msgType = "file";
        content = { file_key: data.file_key };
      }
      const id = await deliver(chatId, msgType, content, opts);
      if (caption)
        await deliver(chatId, "text", { text: caption }, { ...opts.threadId ? { threadId: opts.threadId } : {}, replyTo: id }).catch(() => {
          return;
        });
      return id;
    },
    async sendMedia(chatId, media, opts = {}) {
      if (media.bytes.byteLength > MAX_UPLOAD_BYTES)
        throw new Error(`Feishu uploads are limited to ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`);
      const filename = uploadFilename(media.filename);
      const imageLike = media.kind === "photo" || media.kind === "sticker" || media.kind === "animation";
      const isImage = imageLike && (media.mime ? media.mime.startsWith("image/") : /\.(?:png|jpe?g|gif|webp|bmp|ico|tiff?)$/i.test(filename));
      const opus = /^audio\/(?:ogg|opus)/.test(media.mime ?? "") || /\.(?:opus|ogg)$/i.test(filename);
      const mp4 = /^video\/mp4/.test(media.mime ?? "") || /\.mp4$/i.test(filename);
      const blob = () => new Blob([media.bytes], media.mime ? { type: media.mime } : {});
      const uploadFile = async (type, withDuration) => {
        const form = new FormData;
        form.set("file_type", type);
        form.set("file_name", filename);
        if (withDuration && media.durationSec)
          form.set("duration", String(Math.round(media.durationSec * 1000)));
        form.set("file", blob(), filename);
        return (await api.request("POST", "/open-apis/im/v1/files", { form })).file_key;
      };
      let id;
      if (isImage && media.bytes.byteLength <= MAX_IMAGE_BYTES) {
        id = await deliver(chatId, "image", { image_key: await uploadImage(blob(), filename) }, opts);
      } else if ((media.kind === "voice" || media.kind === "audio") && opus) {
        id = await deliver(chatId, "audio", { file_key: await uploadFile("opus", true) }, opts);
      } else if ((media.kind === "video" || media.kind === "animation") && mp4) {
        const file_key = await uploadFile("mp4", true);
        const cover = media.thumbnail;
        let image_key;
        if (cover && cover.byteLength <= 200 * 1024) {
          const magic = Buffer.from(cover.subarray(0, 8)).toString("hex");
          const type = magic.startsWith("ffd8ff") ? "image/jpeg" : magic === "89504e470d0a1a0a" ? "image/png" : undefined;
          if (type) {
            image_key = await uploadImage(new Blob([cover], { type }), type === "image/jpeg" ? "cover.jpg" : "cover.png").catch((err) => {
              ctx.log.debug("feishu cover upload failed", { err: errorMessage(err) });
              return;
            });
          }
        }
        id = await deliver(chatId, "media", { file_key, image_key }, opts);
      } else {
        id = await deliver(chatId, "file", { file_key: await uploadFile(fileType(filename), false) }, opts);
      }
      const caption = mediaCaption(media)?.replace(/<at\b/gi, "\uFF1Cat").slice(0, MAX_MESSAGE).toWellFormed();
      if (caption) {
        await deliver(chatId, "text", { text: caption }, { ...opts.threadId ? { threadId: opts.threadId } : {}, replyTo: id }).catch((err) => ctx.log.debug("feishu caption failed", { err: errorMessage(err) }));
      }
      return id;
    },
    async react(_chatId, messageId, emoji) {
      const value = emoji?.trim() || null;
      const type = value ? feishuEmojiType(value) : null;
      const previous = reactions.get(messageId);
      if (type && previous?.type === type)
        return;
      const stale = previous ? [previous.reactionId] : [];
      if (!previous && !type) {
        const data = await api.request("GET", `/open-apis/im/v1/messages/${messageId}/reactions`, { query: { page_size: "50" } });
        for (const item of data.items ?? [])
          if (item.operator?.operator_type === "app" && item.operator.operator_id === config.appId)
            stale.push(item.reaction_id);
      }
      for (const reactionId of stale) {
        await api.request("DELETE", `/open-apis/im/v1/messages/${messageId}/reactions/${reactionId}`).catch((err) => ctx.log.debug("feishu reaction removal failed", { err: errorMessage(err) }));
      }
      if (type) {
        const data = await api.request("POST", `/open-apis/im/v1/messages/${messageId}/reactions`, { body: { reaction_type: { emoji_type: type } } });
        reactions.set(messageId, { reactionId: data.reaction_id, type });
      } else {
        reactions.delete(messageId);
      }
    },
    directory: {
      async lookupChat(query) {
        if (!query.startsWith("oc_"))
          return null;
        const peer = peers.get(query);
        if (peer)
          return { chatId: peer, chatType: "private", title: await userName(peer) };
        try {
          const data = await api.request("GET", `/open-apis/im/v1/chats/${query}`);
          if (data.chat_mode === "p2p")
            return null;
          return { chatId: query, chatType: "group", title: data.name || query };
        } catch {
          return null;
        }
      },
      async getMember(chatId, userId) {
        const chat = await chatInfo(chatId);
        let pageToken;
        for (let page = 0;page < 50; page++) {
          const data = await api.request("GET", `/open-apis/im/v1/chats/${chatId}/members`, { query: { member_id_type: "open_id", page_size: "100", ...pageToken ? { page_token: pageToken } : {} } });
          const found = data.items?.find((m) => m.member_id === userId);
          if (found) {
            const restricted = (softMuted.get(`${chatId}:${userId}`) ?? 0) > Date.now();
            const status = chat.ownerId === userId ? "owner" : restricted ? "restricted" : "member";
            return { id: userId, name: found.name || await userName(userId), isBot: false, status };
          }
          if (!data.has_more)
            break;
          if (!data.page_token || page === 49)
            return null;
          pageToken = data.page_token;
        }
        return { id: userId, name: await userName(userId), isBot: false, status: isBanned(chatId, userId) ? "banned" : "left" };
      },
      async listAdministrators(chatId) {
        chats.delete(chatId);
        const chat = await chatInfo(chatId);
        if (!chat.ownerId)
          throw new Error("Feishu group owner lookup was incomplete");
        return [{ id: chat.ownerId, name: await userName(chat.ownerId), isBot: false, status: "owner" }];
      }
    }
  };
  const modPort = {
    async mute(chatId, userId, untilMs) {
      softMuted.set(`${chatId}:${userId}`, untilMs ?? Number.MAX_SAFE_INTEGER);
    },
    async unmute(chatId, userId) {
      softMuted.delete(`${chatId}:${userId}`);
    },
    async ban(chatId, userId, opts = {}) {
      await removeMember(chatId, userId);
      ctx.storage.set(`ban:${chatId}:${userId}`, opts.untilMs ?? 0);
      softMuted.delete(`${chatId}:${userId}`);
    },
    async unban(chatId, userId) {
      ctx.storage.delete(`ban:${chatId}:${userId}`);
    },
    async kick(chatId, userId) {
      await removeMember(chatId, userId);
      softMuted.delete(`${chatId}:${userId}`);
    },
    async lockChat(chatId, mode) {
      if (mode === "links")
        throw new Error("Feishu groups cannot restrict links only");
      const current = await api.request("GET", `/open-apis/im/v1/chats/${chatId}/moderation`, { query: { user_id_type: "open_id" } });
      await api.request("PUT", `/open-apis/im/v1/chats/${chatId}/moderation`, { query: { user_id_type: "open_id" }, body: { moderation_setting: "only_owner" } });
      return { moderation_setting: current.moderation_setting ?? "all_members" };
    },
    async unlockChat(chatId, snapshot) {
      const setting = snapshot?.moderation_setting ?? "all_members";
      await api.request("PUT", `/open-apis/im/v1/chats/${chatId}/moderation`, { query: { user_id_type: "open_id" }, body: { moderation_setting: setting } });
    },
    async pin(_chatId, messageId) {
      await api.request("POST", "/open-apis/im/v1/pins", { body: { message_id: messageId } });
    },
    async unpin(_chatId, messageId) {
      await api.request("DELETE", `/open-apis/im/v1/pins/${messageId}`);
    }
  };
  async function startCardKitDraft(chatId, markdown, opts) {
    const created = await api.request("POST", "/open-apis/cardkit/v1/cards", {
      body: { type: "card_json", data: JSON.stringify(buildCard(markdown, undefined, true)) },
      signal: opts.signal
    });
    if (!created.card_id)
      throw new Error("missing CardKit receipt");
    const id = await deliver(chatId, "interactive", { type: "card", data: { card_id: created.card_id } }, opts);
    sent.set(id, { kind: "cardkit", cardId: created.card_id, sequence: 0 });
    return id;
  }
  async function sendDraft(chatId, draftId, message, opts = {}) {
    const key = draftKey(chatId, opts.threadId);
    const markdown = message.format === "markdown" ? toFeishuMarkdown(message.text) : message.text;
    const draft = drafts.get(key);
    if (draft && draft.draftId === draftId) {
      const interval = draft.cardKit ? DRAFT_INTERVAL_MS : EDIT_DRAFT_INTERVAL_MS;
      if (Date.now() - draft.lastAt < interval || draft.lastText === markdown)
        return true;
      draft.lastAt = Date.now();
      draft.lastText = markdown;
      const kind = sent.get(draft.messageId);
      if (kind?.kind === "cardkit") {
        kind.sequence++;
        await api.request("PUT", `/open-apis/cardkit/v1/cards/${kind.cardId}/elements/md/content`, { body: { content: markdown || " ", sequence: kind.sequence }, signal: opts.signal });
      } else {
        await api.request("PATCH", `/open-apis/im/v1/messages/${draft.messageId}`, { body: { content: JSON.stringify(buildCard(`${markdown} \u258C`)) }, signal: opts.signal });
      }
      return true;
    }
    if (draft)
      await api.request("DELETE", `/open-apis/im/v1/messages/${draft.messageId}`).catch(() => {
        return;
      });
    let messageId;
    let cardKit = false;
    if (cardKitAvailable) {
      try {
        messageId = await startCardKitDraft(chatId, markdown, opts);
        cardKit = true;
      } catch (err) {
        if (!(err instanceof FeishuApiError && err.path === "/open-apis/cardkit/v1/cards" && (err.code === 99991672 || err.code > 0 && /not supported|unsupported|no permission/i.test(err.msg))))
          throw err;
        cardKitAvailable = false;
        ctx.log.info("feishu CardKit streaming unavailable, using card edits", { err: errorMessage(err) });
        messageId = await deliver(chatId, "interactive", buildCard(`${markdown} \u258C`), opts);
        sent.set(messageId, { kind: "card" });
      }
    } else {
      messageId = await deliver(chatId, "interactive", buildCard(`${markdown} \u258C`), opts);
      sent.set(messageId, { kind: "card" });
    }
    drafts.set(key, { messageId, draftId, lastAt: Date.now(), lastText: markdown, cardKit });
    const sweep = (afterMs) => {
      const timer = setTimeout(() => {
        const current = drafts.get(key);
        if (current?.messageId !== messageId)
          return;
        const idle = Date.now() - current.lastAt;
        if (idle < DRAFT_ORPHAN_MS)
          return sweep(DRAFT_ORPHAN_MS - idle);
        drafts.delete(key);
        api.request("DELETE", `/open-apis/im/v1/messages/${messageId}`).catch(() => {
          return;
        });
      }, afterMs);
      timer.unref?.();
    };
    sweep(DRAFT_ORPHAN_MS);
    return true;
  }
  async function endpoint(signal) {
    const res = await ctx.http.fetch(`${base}/callback/ws/endpoint`, {
      method: "POST",
      headers: { "content-type": "application/json", locale: "zh" },
      body: JSON.stringify({ AppID: config.appId, AppSecret: appSecret }),
      signal
    });
    const body = await res.json();
    if (body.code !== 0 || !body.data?.URL) {
      throw new FeishuApiError("callback/ws/endpoint", body.code, body.msg ?? `HTTP ${res.status}` + (body.code === 514 ? " (enable the long connection in the developer console)" : ""));
    }
    return { url: body.data.URL, pingIntervalSec: body.data.ClientConfig?.PingInterval ?? 120, reconnectIntervalSec: body.data.ClientConfig?.ReconnectInterval ?? 120 };
  }
  async function onFrame(ws, frame, serviceId, setPing) {
    const type = headerOf(frame, "type");
    if (frame.method === FRAME_CONTROL) {
      if (type === "pong" && frame.payload?.length) {
        try {
          const cfg = JSON.parse(new TextDecoder().decode(frame.payload));
          if (cfg.PingInterval)
            setPing(cfg.PingInterval);
        } catch {}
      }
      return;
    }
    if (frame.method !== FRAME_DATA)
      return;
    const sum = Number(headerOf(frame, "sum") ?? "1");
    let payload = frame.payload ?? new Uint8Array;
    if (sum > 1) {
      const id = headerOf(frame, "message_id") ?? "";
      const seq = Number(headerOf(frame, "seq") ?? "0");
      const list = parts.get(id) ?? new Array(sum);
      list[seq] = payload;
      parts.set(id, list);
      if (list.filter(Boolean).length < sum)
        return;
      parts.delete(id);
      const total = list.reduce((n, p) => n + p.length, 0);
      payload = new Uint8Array(total);
      let offset = 0;
      for (const p of list) {
        payload.set(p, offset);
        offset += p.length;
      }
    }
    const started = Date.now();
    let result = {};
    try {
      const envelope = JSON.parse(new TextDecoder().decode(payload));
      if (type === "card" || envelope.header?.event_type === "card.action.trigger")
        result = await onEnvelope(envelope);
      else
        onEnvelope(envelope).catch((err) => ctx.log.warn("feishu event failed", { err: errorMessage(err) }));
    } catch (err) {
      ctx.log.warn("feishu frame could not be handled", { err: errorMessage(err) });
    }
    const response = { code: 200, headers: {}, data: toBase64(utf8(JSON.stringify(result))) };
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(encodeFrame({ ...frame, service: frame.service || serviceId, headers: [...frame.headers, { key: "biz_rt", value: String(Date.now() - started) }], payload: utf8(JSON.stringify(response)) }));
    }
  }
  async function wsLoop(signal, first) {
    let reconnectMs = 0;
    const retry = new ReconnectBackoff;
    let settled = false;
    while (!signal.aborted) {
      let connectedAt;
      let ping;
      try {
        const ep = await abortable(endpoint(signal), signal);
        signal.throwIfAborted();
        reconnectMs = Math.max(0, ep.reconnectIntervalSec * 1000);
        const serviceId = Number(new URL(ep.url).searchParams.get("service_id") ?? "0");
        const ws = deps.connect ? deps.connect(ep.url) : openSocket(ep.url, {
          hosts: ["*.feishu.cn", "*.larksuite.com", "*.feishu.net", "*.larkoffice.com"],
          proxyMode: ctx.proxyMode,
          ws: ctx.ws,
          binaryType: "arraybuffer"
        });
        ws.binaryType = "arraybuffer";
        socket = ws;
        let awaitingPong = false;
        const sendPing = () => {
          if (awaitingPong)
            return ws.close(4000, "pong timeout");
          awaitingPong = true;
          if (ws.readyState === WebSocket.OPEN)
            ws.send(encodeFrame({ seqId: 0n, logId: 0n, service: serviceId, method: FRAME_CONTROL, headers: [{ key: "type", value: "ping" }] }));
        };
        const setPing = (sec) => {
          clearInterval(ping);
          ping = setInterval(sendPing, Math.max(10, sec) * 1000);
        };
        ws.addEventListener("message", (ev) => {
          const data = ev.data;
          const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data instanceof Uint8Array ? data : null;
          if (!bytes)
            return;
          let frame;
          try {
            frame = decodeFrame(bytes);
          } catch (err) {
            ctx.log.warn("feishu: invalid frame", { err: errorMessage(err) });
            return;
          }
          if (socket !== ws)
            return;
          if (frame.method === FRAME_CONTROL && headerOf(frame, "type") === "pong")
            awaitingPong = false;
          onFrame(ws, frame, serviceId, setPing);
        });
        await socketOpened(ws, signal);
        connectedAt = Date.now();
        setPing(ep.pingIntervalSec);
        sendPing();
        ctx.reportStatus({ state: "connected", transport: "websocket", account: me?.name });
        if (!settled) {
          settled = true;
          first.resolve();
        }
        await socketClosed(ws, signal);
      } catch (err) {
        if (signal.aborted)
          break;
        ctx.log.warn("feishu long connection failed", { err: errorMessage(err) });
        if (!settled) {
          settled = true;
          first.reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }
      } finally {
        clearInterval(ping);
        socket?.close();
        socket = undefined;
      }
      if (signal.aborted)
        break;
      ctx.reportStatus({ state: "reconnecting", transport: "websocket" });
      await sleep(retry.next(connectedAt, Date.now(), 60000, reconnectMs), signal).catch(() => {
        return;
      });
    }
  }
  const adapter = {
    port,
    modPort,
    tools: createFeishuTools({
      instanceId: ctx.instanceId,
      api,
      deliver: async (chatId, msgType, content, opts) => {
        const id = await deliver(chatId, msgType, content, opts);
        if (msgType === "interactive")
          sent.set(id, { kind: "card" });
        return id;
      },
      forgetChat: (chatId) => chats.delete(chatId)
    }),
    interactionPort: {
      async answerAction(actionId, textValue) {
        answers.get(actionId)?.(textValue);
      }
    },
    ...config.streaming ? { streamPort: { sendDraft } } : {},
    isRunning: () => running,
    async start(sink) {
      ctx.signal.throwIfAborted();
      inbound.attach(sink);
      stopper = new AbortController;
      const signal = AbortSignal.any([stopper.signal, ctx.signal]);
      const res = await abortable(api.raw("GET", "/open-apis/bot/v3/info", { signal }), signal);
      const info = await abortable(res.json().catch(() => ({})), signal);
      const bot = info.bot;
      if (info.code !== 0 || !bot?.open_id)
        throw new FeishuApiError("bot/v3/info", info.code ?? -1, info.msg ?? "the bot's open_id is missing (is the bot capability enabled?)");
      me = { openId: bot.open_id, name: bot.app_name ?? ctx.name };
      signal.throwIfAborted();
      if (config.mode === "websocket") {
        const first = Promise.withResolvers();
        loop = wsLoop(signal, first);
        try {
          await waitReady(first.promise, loop, signal);
          signal.throwIfAborted();
        } catch (err) {
          stopper.abort(err);
          loop?.catch(() => {
            return;
          });
          loop = undefined;
          throw err;
        }
      } else {
        ctx.reportStatus({ state: "connected", transport: "webhook", account: me.name });
      }
      running = true;
    },
    async stop() {
      running = false;
      stopper?.abort(new Error("instance stopped"));
      try {
        socket?.close(1000, "instance stopped");
      } catch {}
      await loop?.catch(() => {
        return;
      });
      loop = undefined;
      for (const resolve of answers.values())
        resolve(undefined);
      answers.clear();
      drafts.clear();
      inbound.detach();
    },
    async handleWebhook(req) {
      if (config.mode !== "webhook")
        return text("this instance uses the long connection", 404);
      if (req.method !== "POST")
        return text("method not allowed", 405);
      const raw = await req.text();
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return text("invalid JSON", 400);
      }
      let authentic = false;
      let replayKey;
      const signature = req.headers.get("x-lark-signature");
      if (encryptKey && signature) {
        const timestamp = req.headers.get("x-lark-request-timestamp") ?? "";
        const nonce = req.headers.get("x-lark-request-nonce") ?? "";
        if (!/^\d{1,13}$/.test(timestamp) || Math.abs(Date.now() - Number(timestamp) * (timestamp.length > 10 ? 1 : 1000)) > 5 * 60000)
          return text("stale signature", 401);
        const ok = await verifyLarkSignature(encryptKey, timestamp, nonce, raw, signature);
        if (!ok)
          return text("invalid signature", 401);
        replayKey = `${timestamp}:${nonce}:${signature}`;
        authentic = true;
      }
      if (body.encrypt !== undefined) {
        if (!encryptKey)
          return text("encrypted events need encryptKeySecret", 400);
        try {
          body = JSON.parse(await decryptEvent(encryptKey, body.encrypt));
        } catch {
          return text("cannot decrypt", 401);
        }
        authentic = true;
      }
      if (encryptKey && !signature && body.type !== "url_verification")
        return text("unsigned request", 401);
      const token = body.header?.token ?? body.token;
      if (verificationToken) {
        if (typeof token !== "string" || !safeEqual(token, verificationToken))
          return text("invalid verification token", 401);
        authentic = true;
      }
      if (!authentic)
        return text("unauthenticated request", 401);
      if (body.type === "url_verification")
        return json({ challenge: body.challenge });
      if (!running)
        return text("not ready", 503);
      if (replayKey) {
        if (webhookReplay.has(replayKey))
          return text("duplicate request", 409);
        webhookReplay.set(replayKey, true);
      }
      if (body.header?.event_type === "card.action.trigger") {
        try {
          return json(await onEnvelope(body));
        } catch (err) {
          if (replayKey)
            webhookReplay.delete(replayKey);
          throw err;
        }
      }
      onEnvelope(body).catch((err) => {
        if (replayKey)
          webhookReplay.delete(replayKey);
        ctx.log.warn("feishu event failed", { err: errorMessage(err) });
      });
      return json({});
    }
  };
  return adapter;
}
var feishuDriver = defineChannelDriver({
  platform: PLATFORM,
  name: "Feishu / Lark",
  description: "Feishu or Lark bot: long connection or Events webhook, CardKit streaming, card buttons, join verification, moderation, media, reactions, topics and native tools.",
  capabilities: CAPABILITIES,
  instanceConfigSchema: FeishuConfig,
  createInstance: (ctx) => createFeishuInstance(ctx)
});
var src_default = definePlugin({
  id: "channel-feishu",
  name: "Feishu / Lark",
  description: "Connect Feishu or Lark bots to tgseek: long connection or webhook, CardKit streaming, card buttons, join verification, moderation, media, reactions and Feishu-native tools.",
  names: { "zh-CN": "\u98DE\u4E66\u901A\u9053" },
  descriptions: { "zh-CN": "\u901A\u8FC7\u957F\u8FDE\u63A5\u6216 Webhook \u63A5\u5165\u98DE\u4E66\u6216 Lark \u673A\u5668\u4EBA\uFF0C\u652F\u6301\u6D41\u5F0F\u5361\u7247\u3001\u6309\u94AE\u3001\u5165\u7FA4\u9A8C\u8BC1\u3001\u7FA4\u7BA1\u7406\u548C\u8BDD\u9898\u3002\u56DE\u590D\u7684\u97F3\u89C6\u9891\u6D88\u606F\u4F1A\u663E\u793A\u6807\u9898\u3001\u4F5C\u8005\u548C\u5C01\u9762\u3002" },
  version: "2.2.4",
  risk: "elevated",
  category: "channel",
  permissions: {
    channel: [PLATFORM],
    network: ["open.feishu.cn", "open.larksuite.com", "*.feishu.cn", "*.larksuite.com", "*.feishu.net", "*.larkoffice.com"],
    secrets: ["feishu_app_secret", "feishu_verification_token", "feishu_encrypt_key"],
    storage: ["plugin"],
    tools: [...FEISHU_TOOL_NAMES]
  },
  setup(api) {
    api.channel(feishuDriver);
  }
});
export {
  CAPABILITIES,
  FEISHU_EMOJI,
  FEISHU_TOOL_NAMES,
  FeishuConfig,
  MAX_FILE_BYTES,
  MAX_MESSAGE,
  PLATFORM,
  buildCard,
  createFeishuInstance,
  src_default as default,
  feishuDriver,
  feishuEmojiType,
  feishuReactionEmoji,
  parseContent,
  textAfterMention
};
