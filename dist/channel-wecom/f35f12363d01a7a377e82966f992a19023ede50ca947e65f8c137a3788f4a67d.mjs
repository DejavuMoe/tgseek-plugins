// @bun
// plugins/channel-wecom/src/index.ts
import { defineChannelDriver, definePlugin, z as z2 } from "@tgseek/sdk";

// lib/common.ts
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
function safeEqual(a, b) {
  const x = utf8(a);
  const y = utf8(b);
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0;i < n; i++)
    diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}
async function readBody(req, maxBytes = 1024 * 1024) {
  const bytes = new Uint8Array(await req.arrayBuffer());
  return bytes.byteLength > maxBytes ? null : bytes;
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
function socketText(data) {
  if (typeof data === "string")
    return data;
  if (data instanceof ArrayBuffer)
    return new TextDecoder().decode(data);
  if (data instanceof Uint8Array)
    return new TextDecoder().decode(data);
  return String(data);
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
function flatButtons(rows) {
  const out = [];
  (rows ?? []).forEach((row, index) => {
    for (const button of row)
      out.push({ ...button, row: index });
  });
  return out;
}
function clip(value, max) {
  return value.length > max ? `${value.slice(0, Math.max(0, max - 1))}\u2026` : value;
}

// plugins/channel-wecom/src/crypto.ts
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "crypto";
var PAD_BLOCK = 32;
function weComSignature(token, timestamp, nonce, encrypt) {
  return createHash("sha1").update([token, timestamp, nonce, encrypt].sort().join("")).digest("hex");
}
function verifyWeComSignature(token, timestamp, nonce, encrypt, signature) {
  if (!token || !timestamp || !nonce || !encrypt || !/^[0-9a-fA-F]{40}$/.test(signature))
    return false;
  return safeEqual(weComSignature(token, timestamp, nonce, encrypt), signature.toLowerCase());
}
function decodeKey(base64) {
  const trimmed = base64.trim();
  const padded = trimmed.length % 4 === 0 ? trimmed : trimmed + "=".repeat(4 - trimmed.length % 4);
  return Buffer.from(padded, "base64");
}
function callbackKey(encodingAesKey) {
  if (!/^[A-Za-z0-9+/]{43}$/.test(encodingAesKey))
    throw new Error("the EncodingAESKey must be 43 characters of base64");
  const key = Buffer.from(`${encodingAesKey}=`, "base64");
  if (key.length !== 32)
    throw new Error("the EncodingAESKey does not decode to 32 bytes");
  return key;
}
function unpad(data) {
  const pad = data[data.length - 1] ?? 0;
  if (pad < 1 || pad > PAD_BLOCK || pad > data.length)
    throw new Error("invalid padding");
  for (let i = data.length - pad;i < data.length; i++)
    if (data[i] !== pad)
      throw new Error("invalid padding");
  return data.subarray(0, data.length - pad);
}
function pad(data) {
  const n = PAD_BLOCK - data.length % PAD_BLOCK;
  return Buffer.concat([data, Buffer.alloc(n, n)]);
}
function aesDecrypt(key, data) {
  if (data.length === 0 || data.length % 16 !== 0)
    throw new Error("ciphertext is not a whole number of AES blocks");
  const decipher = createDecipheriv("aes-256-cbc", key, key.subarray(0, 16));
  decipher.setAutoPadding(false);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}
function decryptWeComCallback(encodingAesKey, encrypted, expectedReceiveId = "") {
  const key = callbackKey(encodingAesKey);
  const plain = unpad(aesDecrypt(key, Buffer.from(encrypted, "base64")));
  if (plain.length < 20)
    throw new Error("decrypted payload is too short");
  const length = plain.readUInt32BE(16);
  if (20 + length > plain.length)
    throw new Error("decrypted payload length is invalid");
  const msg = plain.subarray(20, 20 + length).toString("utf8");
  const receiveId = plain.subarray(20 + length).toString("utf8");
  if (expectedReceiveId && !safeEqual(receiveId, expectedReceiveId))
    throw new Error("receive id mismatch");
  return msg;
}
function encryptWeComCallback(encodingAesKey, msg, receiveId, random = randomBytes(16)) {
  const key = callbackKey(encodingAesKey);
  const body = Buffer.from(msg, "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  const plain = pad(Buffer.concat([Buffer.from(random), length, body, Buffer.from(receiveId, "utf8")]));
  const cipher = createCipheriv("aes-256-cbc", key, key.subarray(0, 16));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(plain), cipher.final()]).toString("base64");
}
function decryptWeComMedia(data, aeskeyBase64) {
  const key = decodeKey(aeskeyBase64);
  if (key.length !== 32)
    throw new Error("the media aeskey does not decode to 32 bytes");
  return new Uint8Array(unpad(aesDecrypt(key, data)));
}
var XML_FIELDS = [
  "Encrypt",
  "ToUserName",
  "FromUserName",
  "CreateTime",
  "MsgType",
  "Content",
  "MsgId",
  "PicUrl",
  "MediaId",
  "AgentID",
  "Event",
  "EventKey",
  "Recognition",
  "Format",
  "ThumbMediaId"
];
var ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
function decodeEntities(value) {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_m, name) => {
    if (name.startsWith("#x"))
      return String.fromCodePoint(Number.parseInt(name.slice(2), 16));
    if (name.startsWith("#"))
      return String.fromCodePoint(Number.parseInt(name.slice(1), 10));
    return ENTITIES[name] ?? "";
  });
}
function parseWeComXml(xml) {
  const out = {};
  for (const tag of XML_FIELDS) {
    const m = new RegExp(`<${tag}>\\s*(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([^<]*))\\s*</${tag}>`).exec(xml);
    if (!m)
      continue;
    out[tag] = m[1] !== undefined ? m[1] : decodeEntities(m[2] ?? "");
  }
  return out;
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

// plugins/channel-wecom/src/format.ts
var PLATFORM = "wecom";
var MAX_MESSAGE = 4000;
var MAX_PUSH_BYTES = 4000;
var MAX_STREAM_BYTES = 20000;
var MAX_APP_BYTES = 2000;
var MAX_IMAGE_BYTES = 20 * 1024 * 1024;
var MAX_FILE_BYTES = 20 * 1024 * 1024;
var encoder2 = new TextEncoder;
function byteLength(text) {
  return encoder2.encode(text).byteLength;
}
function toWeComMarkdown(md) {
  return splitCode(md).map(({ code, text }) => code ? text : text.replace(/\|\|([^|\n]+?)\|\|/g, "$1").replace(/~~([^~\n]+?)~~/g, "$1")).join("");
}
function render(message) {
  return message.format === "markdown" ? toWeComMarkdown(message.text) : message.text;
}
function splitBytes(text, maxBytes) {
  if (byteLength(text) <= maxBytes)
    return [text];
  const out = [];
  let current = "";
  let currentBytes = 0;
  const flush = () => {
    if (current)
      out.push(current);
    current = "";
    currentBytes = 0;
  };
  for (const line of text.split(/(?<=\n)/)) {
    const lineBytes = byteLength(line);
    if (currentBytes + lineBytes <= maxBytes) {
      current += line;
      currentBytes += lineBytes;
      continue;
    }
    flush();
    if (lineBytes <= maxBytes) {
      current = line;
      currentBytes = lineBytes;
      continue;
    }
    for (const ch of line) {
      const n = byteLength(ch);
      if (currentBytes + n > maxBytes)
        flush();
      current += ch;
      currentBytes += n;
    }
  }
  flush();
  return out;
}
function newId(prefix = "") {
  return `${prefix}${crypto.randomUUID().replace(/-/g, "")}`;
}

// plugins/channel-wecom/src/tools.ts
import { ChannelToolResult, defineChannelTool, PluginToolError, z } from "@tgseek/sdk";
var WECOM_TOOL_NAMES = ["wecom_send_card"];
function createWeComTools(deps) {
  const sendCard = defineChannelTool({
    name: "wecom_send_card",
    description: "Send a rich WeCom card to the current conversation: a title, a description, an optional highlighted figure and an optional link (with button text). " + "The AI Bot sends a template card; a self-built app sends a text card (a link makes it clickable).",
    schema: z.object({
      title: z.string().trim().min(1).max(64),
      description: z.string().trim().min(1).max(1000).optional(),
      highlight: z.string().trim().min(1).max(20).optional().describe("Short emphasized text, e.g. a number or status"),
      url: z.url({ protocol: /^https?$/ }).max(2048).optional().describe("Link the card opens"),
      button_text: z.string().trim().min(1).max(12).optional().describe("Text of the link button")
    }),
    anyOf: ["chat"],
    scopes: ["chat", "dm"],
    async execute(args, ctx) {
      if (ctx.chat.instanceId !== deps.instanceId)
        throw new PluginToolError("This tool only works in conversations of the WeCom bot it belongs to.");
      try {
        const messageId = await deps.sendCard(ctx.chat.chatId, {
          title: args.title,
          ...args.description ? { description: args.description } : {},
          ...args.highlight ? { highlight: args.highlight } : {},
          ...args.url ? { url: args.url } : {},
          ...args.button_text ? { buttonText: args.button_text } : {}
        });
        return new ChannelToolResult({ ok: true, messageId }, { kind: "text", certainty: "sent" });
      } catch (err) {
        if (!(err instanceof Error && ("errcode" in err) && typeof err.errcode === "number" && err.errcode > 0)) {
          return new ChannelToolResult({ ok: false, uncertain: true }, { kind: "text", certainty: "uncertain" });
        }
        throw new PluginToolError(`WeCom refused the card message: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  });
  return [sendCard];
}

// plugins/channel-wecom/src/aibot.ts
var AIBOT_SOCKET_HOSTS = ["openws.work.weixin.qq.com", "*.work.weixin.qq.com", "*.weixin.qq.com"];
var HEARTBEAT_MS = 30000;
var ACK_TIMEOUT_MS = 1e4;
var REPLY_TTL_MS = 9 * 60000;
var ACTION_TTL_MS = 5 * 60000;
var DRAFT_INTERVAL_MS = 300;
var MAX_BUTTONS = 6;

class WeComAckError extends Error {
  cmd;
  errcode;
  name = "WeComAckError";
  constructor(cmd, errcode, errmsg) {
    super(`WeCom ${cmd} failed: ${errcode} ${errmsg}`);
    this.cmd = cmd;
    this.errcode = errcode;
  }
}
function stripMention(content) {
  return content.replace(/^\s*@\S+(?:\s+|$)/, "").trim();
}
function createAiBotInstance(ctx, deps = {}) {
  const config = ctx.config;
  const botId = config.botId;
  const secret = ctx.secrets.resolve(config.botSecretSecret);
  const inbound = new Inbound(ctx);
  const seen = new TtlMap(30 * 60000, 20000);
  const replies = new TtlMap(REPLY_TTL_MS, 5000);
  const repliesByMsg = new TtlMap(REPLY_TTL_MS, 5000);
  const chatTypes = new TtlMap(24 * 60 * 60000, 5000);
  const pressed = new TtlMap(ACTION_TTL_MS, 5000);
  const drafts = new TtlMap(REPLY_TTL_MS);
  const activeDraft = new TtlMap(REPLY_TTL_MS);
  const draftTimes = new TtlMap(10 * 60000, 5000);
  const pending = new Map;
  let socket;
  let running = false;
  let stopper;
  let loop;
  function rejectPending(err) {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
      pending.delete(id);
    }
  }
  function request(ws, cmd, body, reqId = newId()) {
    return new Promise((resolve, reject) => {
      if (ws.readyState !== WebSocket.OPEN)
        return reject(new Error("the WeCom AI Bot long connection is not open"));
      const timer = setTimeout(() => {
        pending.delete(reqId);
        reject(new Error(`WeCom ${cmd} was not acknowledged in time`));
      }, ACK_TIMEOUT_MS);
      timer.unref?.();
      pending.set(reqId, { cmd, resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ cmd, headers: { req_id: reqId }, ...body ? { body } : {} }));
      } catch (err) {
        clearTimeout(timer);
        pending.delete(reqId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }
  function send(cmd, body, reqId) {
    if (!socket || socket.readyState !== WebSocket.OPEN)
      return Promise.reject(new Error("the WeCom AI Bot long connection is not open"));
    return request(socket, cmd, body, reqId);
  }
  function rememberChatType(chatId, type) {
    if (chatTypes.get(chatId) === type)
      return;
    chatTypes.set(chatId, type);
    try {
      ctx.storage.set(`chattype:${chatId}`, type);
    } catch {}
  }
  function chatTypeOf(chatId) {
    const known = chatTypes.get(chatId);
    if (known)
      return known;
    const stored = ctx.storage.get(`chattype:${chatId}`);
    if (stored === 1 || stored === 2) {
      chatTypes.set(chatId, stored);
      return stored;
    }
    return;
  }
  async function push(chatId, content, markdown) {
    const chatType = chatTypeOf(chatId);
    let id = "";
    for (const piece of splitBytes(content, MAX_PUSH_BYTES)) {
      id = newId();
      await send("aibot_send_msg", {
        chatid: chatId,
        ...chatType ? { chat_type: chatType } : {},
        ...markdown ? { msgtype: "markdown", markdown: { content: piece } } : { msgtype: "text", text: { content: piece } }
      }, id);
    }
    return id;
  }
  function card(textValue, buttons, taskId) {
    const flat = flatButtons(buttons);
    const links = flat.filter((b) => b.url && b.data === undefined).map((b) => `${b.text}: ${b.url}`);
    const lines = textValue.split(`
`).map((l) => l.trim()).filter(Boolean);
    const title = clip((lines[0] ?? ctx.name).replace(/[*_`#>]/g, ""), 26) || clip(ctx.name, 26);
    const rest = [...lines.slice(1), ...links].join(`
`);
    return {
      card_type: "button_interaction",
      main_title: { title },
      ...rest ? { sub_title_text: clip(rest, 1000) } : {},
      button_list: flat.filter((b) => b.data !== undefined).slice(0, MAX_BUTTONS).map((b) => ({ text: clip(b.text, 10) || "\xB7", style: 1, key: b.data })),
      task_id: taskId
    };
  }
  function imageOf(image) {
    const url = image?.url;
    if (!url)
      return null;
    return {
      mime: "image/jpeg",
      async load(signal) {
        const res = await ctx.http.fetch(url, { signal });
        if (!res.ok)
          throw new Error(`WeCom image download failed (HTTP ${res.status})`);
        const bytes = await readCapped(res, MAX_IMAGE_BYTES);
        return image.aeskey ? decryptWeComMedia(bytes, image.aeskey) : bytes;
      }
    };
  }
  function fileOf(kind, media) {
    const url = media?.url;
    if (!url)
      return null;
    const filename = media.filename ?? media.file_name;
    return {
      kind,
      ...filename ? { filename } : {},
      ...kind === "video" ? { mime: "video/mp4" } : {},
      async load(signal) {
        const res = await ctx.http.fetch(url, { signal });
        if (!res.ok)
          throw new Error(`WeCom file download failed (HTTP ${res.status})`);
        const bytes = await readCapped(res, MAX_FILE_BYTES + 32);
        const plain = media.aeskey ? decryptWeComMedia(bytes, media.aeskey) : bytes;
        if (plain.byteLength > MAX_FILE_BYTES)
          throw new Error(`file is larger than ${MAX_FILE_BYTES} bytes`);
        return plain;
      }
    };
  }
  function contentOf(item) {
    switch (item.msgtype) {
      case "text":
        return { text: item.text?.content ?? "", images: [], attachments: [] };
      case "voice":
        return { text: item.voice?.content ?? "", images: [], attachments: [] };
      case "image": {
        const img = imageOf(item.image);
        return { text: "", images: img ? [img] : [], attachments: [] };
      }
      case "file": {
        const file = fileOf("document", item.file);
        return { text: "", images: [], attachments: file ? [file] : [] };
      }
      case "video": {
        const video = fileOf("video", item.video);
        return { text: "", images: [], attachments: video ? [video] : [] };
      }
      case "mixed": {
        const parts = [];
        const images = [];
        for (const part of item.mixed?.msg_item ?? item.mixed?.items ?? []) {
          if (part.msgtype === "text" && part.text?.content)
            parts.push(part.text.content);
          else if (part.msgtype === "image") {
            const img = imageOf(part.image);
            if (img)
              images.push(img);
          }
        }
        return { text: parts.join(`
`), images, attachments: [] };
      }
      default:
        return { text: "", images: [], attachments: [] };
    }
  }
  async function onMessage(reqId, body) {
    const msgId = body.msgid;
    const userId = body.from?.userid;
    if (!msgId || !userId || !isRawId(userId))
      return;
    if (seen.has(msgId))
      return;
    seen.set(msgId, true);
    if (userId === botId)
      return;
    const group = body.chattype === "group";
    const chatId = group ? body.chatid : userId;
    if (!chatId || !isRawId(chatId))
      return;
    rememberChatType(chatId, group ? 2 : 1);
    const reply = { reqId };
    replies.set(chatId, reply);
    repliesByMsg.set(msgId, reply);
    const content = contentOf(body);
    let body_ = content.text;
    if (group && body.msgtype !== "voice")
      body_ = stripMention(body_);
    else
      body_ = body_.trim();
    const fileName = content.attachments[0]?.filename;
    const placeholder = content.images.length ? "[\u56FE\u7247]" : body.msgtype === "voice" ? "[\u8BED\u97F3]" : body.msgtype === "video" ? "[\u89C6\u9891]" : body.msgtype === "file" ? fileName ? `[\u6587\u4EF6 ${fileName}]` : "[\u6587\u4EF6]" : "";
    const textValue = body_ || placeholder;
    if (!textValue)
      return;
    let replyTo;
    if (body.quote) {
      const quoted = contentOf(body.quote);
      const quotedText = quoted.text.trim() || (quoted.images.length ? "[\u56FE\u7247]" : quoted.attachments.length ? "[\u6587\u4EF6]" : "");
      if (quotedText || quoted.images.length) {
        replyTo = {
          messageId: `quote-${msgId}`.slice(0, 128),
          ...quotedText ? { text: quotedText } : {},
          ...quoted.images.length ? { images: quoted.images } : {},
          ...quoted.attachments.length ? { attachments: quoted.attachments } : {}
        };
      }
    }
    const message = {
      instanceId: ctx.instanceId,
      platform: PLATFORM,
      chatId,
      chatType: group ? "group" : "private",
      chatTitle: group ? chatId : userId,
      chatUsername: null,
      messageId: msgId,
      sender: { id: userId, name: userId, isBot: false, kind: "user" },
      kind: body_ ? "text" : "media",
      text: textValue,
      ...group ? { mentionsSelf: true } : {},
      ...content.images.length ? { images: content.images } : {},
      ...content.attachments.length ? { attachments: content.attachments } : {},
      ...replyTo ? { replyTo } : {},
      timestampMs: body.create_time ? body.create_time > 1000000000000 ? body.create_time : body.create_time * 1000 : Date.now(),
      raw: body
    };
    await inbound.emit({ type: "message", message });
  }
  async function onEvent(reqId, body) {
    const eventType = body.event?.eventtype ?? body.eventtype;
    if (eventType !== "template_card_event") {
      if (eventType === "disconnected_event")
        ctx.log.warn("wecom: the server closed this long connection (another connection subscribed with the same bot)");
      return;
    }
    const detail = body.event?.template_card_event;
    const key = detail?.event_key ?? body.event_key ?? body.event?.event_key;
    const taskId = detail?.task_id ?? body.task_id ?? body.event?.task_id;
    const responseCode = body.response_code ?? body.event?.response_code;
    const userId = body.from?.userid;
    if (!key || !userId || !isRawId(userId))
      return;
    if (body.msgid) {
      if (seen.has(body.msgid))
        return;
      seen.set(body.msgid, true);
    }
    const group = body.chattype === "group";
    const chatId = group ? body.chatid : userId;
    if (!chatId || !isRawId(chatId))
      return;
    rememberChatType(chatId, group ? 2 : 1);
    const actionId = body.msgid && isRawId(body.msgid) ? body.msgid : newId("act");
    pressed.set(actionId, { reqId, ...taskId ? { taskId } : {}, ...responseCode ? { responseCode } : {} });
    await inbound.emit({ type: "action", action: {
      instanceId: ctx.instanceId,
      platform: PLATFORM,
      chatId,
      chatType: group ? "group" : "private",
      actionId,
      data: key,
      ...taskId && isRawId(taskId) ? { messageId: taskId } : {},
      user: { id: userId, name: userId, isBot: false },
      timestampMs: Date.now()
    } });
  }
  function onFrame(raw) {
    let frame;
    try {
      frame = JSON.parse(raw);
    } catch {
      return;
    }
    const reqId = frame.headers?.req_id;
    if (frame.cmd === "aibot_msg_callback" || frame.cmd === "aibot_event_callback") {
      if (!reqId || !frame.body)
        return;
      const handler = frame.cmd === "aibot_msg_callback" ? onMessage : onEvent;
      handler(reqId, frame.body).catch((err) => ctx.log.warn("wecom callback failed", { err: errorMessage(err) }));
      return;
    }
    if (!reqId)
      return;
    const entry = pending.get(reqId);
    if (!entry)
      return;
    pending.delete(reqId);
    clearTimeout(entry.timer);
    if (typeof frame.errcode !== "number")
      entry.reject(new Error("missing WeCom acknowledgement"));
    else if (frame.errcode !== 0)
      entry.reject(new WeComAckError(entry.cmd, frame.errcode, frame.errmsg ?? ""));
    else
      entry.resolve(frame);
  }
  async function connectionLoop(signal, first) {
    const retry = new ReconnectBackoff;
    let settled = false;
    while (!signal.aborted) {
      let connectedAt;
      let cleanup;
      let heartbeat;
      try {
        const ws = deps.connect ? deps.connect(config.wsUrl) : openSocket(config.wsUrl, {
          hosts: AIBOT_SOCKET_HOSTS,
          proxyMode: ctx.proxyMode,
          ws: ctx.ws
        });
        socket = ws;
        const onMessage = (ev) => {
          if (socket === ws)
            onFrame(socketText(ev.data));
        };
        const onClose = () => {
          if (socket === ws)
            rejectPending(new Error("the WeCom AI Bot long connection closed"));
        };
        ws.addEventListener("message", onMessage);
        ws.addEventListener("close", onClose);
        cleanup = () => {
          ws.removeEventListener("message", onMessage);
          ws.removeEventListener("close", onClose);
          if (socket === ws)
            socket = undefined;
          try {
            ws.close();
          } catch {}
        };
        await socketOpened(ws, signal);
        signal.throwIfAborted();
        await abortable(request(ws, "aibot_subscribe", { bot_id: botId, secret }), signal);
        connectedAt = Date.now();
        ctx.reportStatus({ state: "connected", transport: "aibot", account: botId });
        if (!settled) {
          settled = true;
          first.resolve();
        }
        let awaitingPong = false;
        heartbeat = setInterval(() => {
          if (awaitingPong) {
            ctx.log.warn("wecom heartbeat was not acknowledged; reconnecting");
            try {
              ws.close(4000, "heartbeat timeout");
            } catch {}
            return;
          }
          awaitingPong = true;
          request(ws, "ping", undefined).then(() => {
            awaitingPong = false;
          }, () => {
            return;
          });
        }, deps.heartbeatMs ?? HEARTBEAT_MS);
        heartbeat.unref?.();
        await socketClosed(ws, signal);
      } catch (err) {
        if (signal.aborted)
          break;
        ctx.log.warn("wecom long connection failed", { err: errorMessage(err) });
        if (!settled) {
          settled = true;
          first.reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }
      } finally {
        clearInterval(heartbeat);
        cleanup?.();
        rejectPending(new Error("the WeCom AI Bot long connection closed"));
      }
      if (signal.aborted)
        break;
      ctx.reportStatus({ state: "reconnecting", transport: "aibot" });
      await sleep(retry.next(connectedAt, Date.now(), 60000), signal).catch(() => {
        return;
      });
    }
  }
  const port = {
    get identity() {
      return { platform: PLATFORM, id: botId, name: ctx.name };
    },
    async send(chatId, message, opts = {}) {
      const content = render(message);
      const markdown = message.format === "markdown";
      const reply = opts.replyTo ? repliesByMsg.get(opts.replyTo) : activeDraft.get(chatId) ?? replies.get(chatId);
      const consume = () => {
        if (!reply)
          return;
        if (activeDraft.get(chatId) === reply)
          activeDraft.delete(chatId);
        for (const [key, value] of drafts.entries()) {
          if (value === reply) {
            drafts.delete(key);
            draftTimes.delete(key);
          }
        }
        if (replies.get(chatId) === reply)
          replies.delete(chatId);
        for (const [msgId, value] of repliesByMsg.entries())
          if (value === reply)
            repliesByMsg.delete(msgId);
      };
      if (opts.buttons?.some((row) => row.some((b) => b.data !== undefined))) {
        const taskId = newId("tgseek_");
        const template = card(content, opts.buttons, taskId);
        if (reply && !reply.streamId) {
          consume();
          await send("aibot_respond_msg", { msgtype: "template_card", template_card: template }, reply.reqId);
          return taskId;
        }
        if (reply?.streamId) {
          consume();
          await send("aibot_respond_msg", { msgtype: "stream", stream: { id: reply.streamId, finish: true, content: splitBytes(content, MAX_STREAM_BYTES)[0] ?? "" } }, reply.reqId);
        }
        const chatType = chatTypeOf(chatId);
        await send("aibot_send_msg", { chatid: chatId, ...chatType ? { chat_type: chatType } : {}, msgtype: "template_card", template_card: template });
        return taskId;
      }
      if (reply) {
        consume();
        const [first = "", ...rest] = splitBytes(content, MAX_STREAM_BYTES);
        const streamId = reply.streamId ?? newId();
        await send("aibot_respond_msg", { msgtype: "stream", stream: { id: streamId, finish: true, content: first } }, reply.reqId);
        let id = streamId;
        if (rest.length)
          id = await push(chatId, rest.join(""), markdown);
        return id;
      }
      return push(chatId, content, markdown);
    },
    messageLink: () => null
  };
  async function sendCard(chatId, input) {
    const taskId = newId("tgseek_");
    const template = {
      card_type: "text_notice",
      main_title: { title: clip(input.title, 26), ...input.description ? { desc: clip(input.description.split(`
`)[0] ?? "", 30) } : {} },
      ...input.highlight ? { emphasis_content: { title: clip(input.highlight, 10) } } : {},
      ...input.description ? { sub_title_text: clip(input.description, 1000) } : {},
      ...input.url ? { jump_list: [{ type: 1, title: clip(input.buttonText ?? "\u67E5\u770B\u8BE6\u60C5", 13), url: input.url }], card_action: { type: 1, url: input.url } } : { card_action: { type: 0 } },
      task_id: taskId
    };
    const reply = replies.get(chatId);
    if (reply && !reply.streamId) {
      replies.delete(chatId);
      for (const [msgId, value] of repliesByMsg.entries())
        if (value === reply)
          repliesByMsg.delete(msgId);
      await send("aibot_respond_msg", { msgtype: "template_card", template_card: template }, reply.reqId);
      return taskId;
    }
    const chatType = chatTypeOf(chatId);
    await send("aibot_send_msg", { chatid: chatId, ...chatType ? { chat_type: chatType } : {}, msgtype: "template_card", template_card: template });
    return taskId;
  }
  const adapter = {
    port,
    tools: createWeComTools({ instanceId: ctx.instanceId, sendCard }),
    interactionPort: {
      async answerAction(actionId, textValue) {
        const press = pressed.get(actionId);
        if (!press || !textValue)
          return;
        pressed.delete(actionId);
        await send("aibot_respond_update_msg", {
          response_type: "update_template_card",
          ...press.responseCode ? { response_code: press.responseCode } : {},
          template_card: {
            card_type: "text_notice",
            main_title: { title: clip(ctx.name, 26) },
            sub_title_text: clip(textValue, 1000),
            ...press.taskId ? { task_id: press.taskId } : {}
          }
        }, press.reqId);
      }
    },
    ...config.streaming ? {
      streamPort: {
        async sendDraft(chatId, draftId, message) {
          const key = `${chatId}\x00${draftId}`;
          let reply = drafts.get(key);
          if (!reply) {
            reply = replies.get(chatId);
            if (!reply || reply.streamId)
              return false;
            drafts.set(key, reply);
            activeDraft.set(chatId, reply);
          }
          const last = draftTimes.get(key);
          if (last !== undefined && Date.now() - last < DRAFT_INTERVAL_MS)
            return true;
          draftTimes.set(key, Date.now());
          reply.streamId ??= newId();
          const content = splitBytes(render(message), MAX_STREAM_BYTES)[0] ?? "";
          await send("aibot_respond_msg", { msgtype: "stream", stream: { id: reply.streamId, finish: false, content } }, reply.reqId);
          return true;
        }
      }
    } : {},
    isRunning: () => running,
    async start(sink) {
      ctx.signal.throwIfAborted();
      inbound.attach(sink);
      stopper = new AbortController;
      const signal = AbortSignal.any([stopper.signal, ctx.signal]);
      const first = Promise.withResolvers();
      loop = connectionLoop(signal, first);
      try {
        await waitReady(first.promise, loop, signal);
        signal.throwIfAborted();
      } catch (err) {
        stopper.abort(err);
        loop?.catch(() => {
          return;
        });
        loop = undefined;
        inbound.detach();
        throw err;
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
      rejectPending(new Error("instance stopped"));
      inbound.detach();
    },
    handleWebhook() {
      return text("this instance uses the AI Bot long connection", 404);
    }
  };
  return adapter;
}

// plugins/channel-wecom/src/app.ts
var UPLOAD_LIMITS = { image: 10 * 1024 * 1024, voice: 2 * 1024 * 1024, video: 10 * 1024 * 1024, file: 20 * 1024 * 1024 };
var CALLBACK_SKEW_MS = 5 * 60000;
var freshCallback = (timestamp) => /^\d{1,13}$/.test(timestamp) && Math.abs(Date.now() - Number(timestamp) * (timestamp.length > 10 ? 1 : 1000)) <= CALLBACK_SKEW_MS;
function appMediaType(media) {
  const size = media.bytes.byteLength;
  const name = media.filename.toLowerCase();
  const mime = media.mime ?? "";
  if ((media.kind === "photo" || media.kind === "sticker" || media.kind === "animation") && (/^image\/(?:jpe?g|png|gif)$/.test(mime) || /\.(?:jpe?g|png|gif)$/.test(name)) && size <= UPLOAD_LIMITS.image)
    return "image";
  if ((media.kind === "voice" || media.kind === "audio") && (mime === "audio/amr" || name.endsWith(".amr")) && size <= UPLOAD_LIMITS.voice)
    return "voice";
  if ((media.kind === "video" || media.kind === "animation") && (mime === "video/mp4" || name.endsWith(".mp4")) && size <= UPLOAD_LIMITS.video)
    return "video";
  return "file";
}
var TOKEN_MARGIN_MS = 5 * 60000;
var TOKEN_ERRORS = new Set([40001, 40014, 41001, 42001]);

class WeComApiError extends Error {
  path;
  errcode;
  name = "WeComApiError";
  constructor(path, errcode, errmsg) {
    super(`WeCom ${path} failed: ${errcode} ${errmsg}`);
    this.path = path;
    this.errcode = errcode;
  }
}

class WeComAppApi {
  http;
  corpId;
  corpSecret;
  agentId;
  base;
  token;
  refreshing;
  constructor(http, corpId, corpSecret, agentId, base = "https://qyapi.weixin.qq.com") {
    this.http = http;
    this.corpId = corpId;
    this.corpSecret = corpSecret;
    this.agentId = agentId;
    this.base = base;
  }
  async getAccessToken(force = false, signal) {
    if (!force && this.token && this.token.expiresAt - TOKEN_MARGIN_MS > Date.now())
      return this.token.value;
    if (this.refreshing)
      return this.refreshing;
    this.refreshing = (async () => {
      const url = new URL(`${this.base}/cgi-bin/gettoken`);
      url.searchParams.set("corpid", this.corpId);
      url.searchParams.set("corpsecret", this.corpSecret);
      const body = await this.read("/cgi-bin/gettoken", await this.http.fetch(url, { signal: AbortSignal.any([AbortSignal.timeout(30000), ...signal ? [signal] : []]) }));
      const value = body.access_token;
      if (typeof value !== "string" || !value)
        throw new WeComApiError("/cgi-bin/gettoken", -1, "no access_token in the response");
      const ttl = typeof body.expires_in === "number" ? body.expires_in : 7200;
      this.token = { value, expiresAt: Date.now() + ttl * 1000 };
      return value;
    })();
    try {
      return await this.refreshing;
    } finally {
      this.refreshing = undefined;
    }
  }
  async read(path, res) {
    if (!res.ok)
      throw new Error(`WeCom ${path} HTTP ${res.status}`);
    let body;
    try {
      body = await res.json();
    } catch {
      throw new WeComApiError(path, -1, `invalid response (HTTP ${res.status})`);
    }
    if (body.errcode)
      throw new WeComApiError(path, body.errcode, body.errmsg ?? "");
    return body;
  }
  async post(path, payload, signal) {
    for (let attempt = 0;; attempt++) {
      const url = new URL(`${this.base}${path}`);
      url.searchParams.set("access_token", await this.getAccessToken(attempt > 0, signal));
      try {
        return await this.read(path, await this.http.fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify(payload),
          signal: AbortSignal.any([AbortSignal.timeout(30000), ...signal ? [signal] : []])
        }));
      } catch (err) {
        if (attempt === 0 && err instanceof WeComApiError && TOKEN_ERRORS.has(err.errcode))
          continue;
        throw err;
      }
    }
  }
  async uploadMedia(type, filename, bytes, mime, signal) {
    if (bytes.byteLength > UPLOAD_LIMITS[type])
      throw new WeComApiError("/cgi-bin/media/upload", -1, `${type} uploads are limited to ${UPLOAD_LIMITS[type]} bytes`);
    for (let attempt = 0;; attempt++) {
      const url = new URL(`${this.base}/cgi-bin/media/upload`);
      url.searchParams.set("access_token", await this.getAccessToken(attempt > 0, signal));
      url.searchParams.set("type", type);
      const form = new FormData;
      form.set("media", new Blob([bytes], mime ? { type: mime } : {}), filename);
      try {
        const body = await this.read("/cgi-bin/media/upload", await this.http.fetch(url, { method: "POST", body: form, signal: AbortSignal.any([AbortSignal.timeout(60000), ...signal ? [signal] : []]) }));
        if (typeof body.media_id !== "string" || !body.media_id)
          throw new WeComApiError("/cgi-bin/media/upload", -1, "no media_id in the response");
        return body.media_id;
      } catch (err) {
        if (attempt === 0 && err instanceof WeComApiError && TOKEN_ERRORS.has(err.errcode))
          continue;
        throw err;
      }
    }
  }
  async sendAny(toUser, message, signal) {
    const res = await this.post("/cgi-bin/message/send", { touser: toUser, agentid: this.agentId, ...message }, signal);
    if (res.errcode !== 0 || typeof res.msgid !== "string" || !res.msgid.trim())
      throw new Error("missing WeCom message receipt");
    return res.msgid;
  }
  async sendMessage(toUser, msgtype, content, signal) {
    return this.sendAny(toUser, { msgtype, [msgtype]: { content } }, signal);
  }
  sendMarkdown(toUser, content, signal) {
    return this.sendMessage(toUser, "markdown", content, signal);
  }
  sendText(toUser, content, signal) {
    return this.sendMessage(toUser, "text", content, signal);
  }
  async downloadMedia(mediaId, signal, maxBytes = MAX_IMAGE_BYTES) {
    for (let attempt = 0;; attempt++) {
      const url = new URL(`${this.base}/cgi-bin/media/get`);
      url.searchParams.set("access_token", await this.getAccessToken(attempt > 0, signal));
      url.searchParams.set("media_id", mediaId);
      const res = await this.http.fetch(url, { signal: AbortSignal.any([AbortSignal.timeout(60000), ...signal ? [signal] : []]) });
      const type = res.headers.get("content-type") ?? "";
      if (type.includes("json") || type.startsWith("text/")) {
        try {
          await this.read("/cgi-bin/media/get", res);
        } catch (err) {
          if (attempt === 0 && err instanceof WeComApiError && TOKEN_ERRORS.has(err.errcode))
            continue;
          throw err;
        }
        throw new WeComApiError("/cgi-bin/media/get", -1, "no file in the response");
      }
      if (!res.ok)
        throw new WeComApiError("/cgi-bin/media/get", res.status, "download failed");
      return readCapped(res, maxBytes);
    }
  }
}
function createAppInstance(ctx) {
  const config = ctx.config;
  const corpId = config.corpId;
  const api = new WeComAppApi(ctx.http, corpId, ctx.secrets.resolve(config.corpSecretSecret), config.agentId, config.apiBase);
  const token = ctx.secrets.resolve(config.callbackTokenSecret);
  const aesKey = ctx.secrets.resolve(config.encodingAesKeySecret);
  const inbound = new Inbound(ctx);
  const seen = new TtlMap(30 * 60000, 20000);
  const replay = new TtlMap(5 * 60000, 20000);
  let running = false;
  function imageOf(mediaId) {
    if (!mediaId)
      return null;
    return { mime: "image/jpeg", load: (signal) => api.downloadMedia(mediaId, signal) };
  }
  function fileOf(kind, mediaId, mime) {
    if (!mediaId)
      return null;
    return { kind, mime, load: (signal) => api.downloadMedia(mediaId, signal, MAX_FILE_BYTES) };
  }
  async function onMessage(xml) {
    const msg = parseWeComXml(xml);
    const userId = msg.FromUserName;
    if (!userId || !isRawId(userId) || msg.MsgType === "event")
      return;
    const dedupKey = msg.MsgId ?? `${userId}:${msg.CreateTime ?? ""}`;
    if (seen.has(dedupKey))
      return;
    seen.set(dedupKey, true);
    let body = "";
    const images = [];
    const attachments = [];
    switch (msg.MsgType) {
      case "text":
        body = (msg.Content ?? "").trim();
        break;
      case "image": {
        const img = imageOf(msg.MediaId);
        if (img)
          images.push(img);
        break;
      }
      case "voice": {
        body = (msg.Recognition ?? "").trim();
        const format = (msg.Format ?? "amr").toLowerCase();
        const voice = fileOf("voice", msg.MediaId, format === "speex" ? "audio/speex" : "audio/amr");
        if (voice)
          attachments.push(voice);
        break;
      }
      case "video": {
        const video = fileOf("video", msg.MediaId, "video/mp4");
        if (video)
          attachments.push(video);
        break;
      }
      default:
        return;
    }
    const textValue = body || (images.length ? "[\u56FE\u7247]" : msg.MsgType === "voice" ? "[\u8BED\u97F3]" : msg.MsgType === "video" ? "[\u89C6\u9891]" : "");
    if (!textValue)
      return;
    const created = Number(msg.CreateTime ?? "0");
    const messageId = msg.MsgId && isRawId(msg.MsgId) ? msg.MsgId : `${userId}-${created || Date.now()}`;
    const message = {
      instanceId: ctx.instanceId,
      platform: PLATFORM,
      chatId: userId,
      chatType: "private",
      chatTitle: userId,
      chatUsername: null,
      messageId,
      sender: { id: userId, name: userId, isBot: false, kind: "user" },
      kind: body ? "text" : "media",
      text: textValue,
      ...images.length ? { images } : {},
      ...attachments.length ? { attachments } : {},
      timestampMs: created ? created * 1000 : Date.now(),
      raw: msg
    };
    try {
      await inbound.dispatch({ type: "message", message });
    } catch (err) {
      seen.delete(dedupKey);
      throw err;
    }
  }
  const port = {
    get identity() {
      return { platform: PLATFORM, id: String(api.agentId), name: ctx.name };
    },
    async send(chatId, message) {
      const markdown = message.format === "markdown";
      let id = "";
      for (const piece of splitBytes(render(message), MAX_APP_BYTES)) {
        id = markdown ? await api.sendMarkdown(chatId, piece) : await api.sendText(chatId, piece);
      }
      if (!id)
        throw new Error("missing WeCom message receipt");
      return id;
    },
    async sendDocument(chatId, file, caption) {
      return port.sendMedia(chatId, { kind: "document", filename: file.name, bytes: file.bytes, caption });
    },
    async sendMedia(chatId, media) {
      const type = appMediaType(media);
      const mediaId = await api.uploadMedia(type, media.filename, media.bytes, media.mime);
      const caption = mediaCaption(media)?.trim();
      const id = await api.sendAny(chatId, {
        msgtype: type,
        [type]: { media_id: mediaId, ...type === "video" ? { title: (media.title ?? media.filename).slice(0, 64), ...caption ? { description: splitBytes(caption, 500)[0] } : {} } : {} }
      });
      if (caption && type !== "video") {
        for (const piece of splitBytes(caption, MAX_APP_BYTES))
          await api.sendText(chatId, piece).catch((err) => ctx.log.debug("wecom caption failed", { err: errorMessage(err) }));
      }
      if (!id)
        throw new Error("missing WeCom message receipt");
      return id;
    },
    messageLink: () => null
  };
  async function sendCard(chatId, input) {
    if (input.url) {
      const description = [input.description ? escapeHtml(input.description) : "", input.highlight ? `<div class="highlight">${escapeHtml(input.highlight)}</div>` : ""].filter(Boolean).join(`
`);
      return api.sendAny(chatId, {
        msgtype: "textcard",
        textcard: {
          title: clipBytes(input.title, 128),
          description: clipBytes(description, 512),
          url: input.url,
          ...input.buttonText ? { btntxt: clipBytes(input.buttonText, 12) } : {}
        }
      });
    }
    const markdown = [`**${input.title}**`, input.highlight ? `<font color="warning">${input.highlight}</font>` : "", input.description].filter(Boolean).join(`
`);
    return api.sendMarkdown(chatId, splitBytes(markdown, MAX_APP_BYTES)[0] ?? "");
  }
  return {
    port,
    tools: createWeComTools({ instanceId: ctx.instanceId, sendCard }),
    isRunning: () => running,
    async start(sink) {
      inbound.attach(sink);
      try {
        await api.getAccessToken(true, ctx.signal);
      } catch (err) {
        inbound.detach();
        throw err;
      }
      running = true;
      ctx.reportStatus({ state: "connected", transport: "app", account: String(api.agentId) });
    },
    async stop() {
      running = false;
      inbound.detach();
    },
    async handleWebhook(req) {
      const query = new URL(req.url).searchParams;
      const signature = query.get("msg_signature") ?? "";
      const timestamp = query.get("timestamp") ?? "";
      const nonce = query.get("nonce") ?? "";
      if (req.method === "GET") {
        const echo = query.get("echostr") ?? "";
        if (!freshCallback(timestamp) || !verifyWeComSignature(token, timestamp, nonce, echo, signature))
          return text("invalid signature", 401);
        try {
          return new Response(decryptWeComCallback(aesKey, echo, corpId), { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
        } catch {
          return text("invalid echostr", 400);
        }
      }
      if (req.method !== "POST")
        return text("method not allowed", 405);
      const raw = await readBody(req);
      if (!raw)
        return text("payload too large", 413);
      const encrypted = parseWeComXml(new TextDecoder().decode(raw)).Encrypt ?? "";
      if (!freshCallback(timestamp) || !verifyWeComSignature(token, timestamp, nonce, encrypted, signature))
        return text("invalid signature", 401);
      const replayKey = `${timestamp}:${nonce}:${signature}`;
      let xml;
      try {
        xml = decryptWeComCallback(aesKey, encrypted, corpId);
      } catch {
        return text("invalid payload", 400);
      }
      if (!running)
        return text("not ready", 503);
      if (replay.has(replayKey))
        return text("duplicate callback", 409);
      replay.set(replayKey, true);
      try {
        await onMessage(xml);
        return text("success");
      } catch (err) {
        replay.delete(replayKey);
        ctx.log.warn("wecom message failed", { err: errorMessage(err) });
        return text("retry", 500);
      }
    }
  };
}
var escapeHtml = (value) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function clipBytes(value, max) {
  if (byteLength(value) <= max)
    return value;
  let out = "";
  for (const ch of value) {
    if (byteLength(out + ch) > max - 3)
      break;
    out += ch;
  }
  return `${out}\u2026`;
}

// plugins/channel-wecom/src/index.ts
var WeComConfig = z2.object({
  mode: z2.enum(["aibot", "app"]).default("aibot").describe("aibot: AI Bot WebSocket long connection (no public URL); app: Self-built App XML webhook + REST API"),
  botId: z2.string().min(1).max(128).optional().describe("AI Bot ID from WeCom Admin Console (aibot mode)"),
  botSecretSecret: z2.string().min(1).max(64).optional().describe("Vault secret (kind wecom_bot_secret) holding the AI Bot long-connection Secret (aibot mode)"),
  wsUrl: z2.string().regex(/^wss:\/\/[^\s]+$/).default("wss://openws.work.weixin.qq.com").describe("WeCom AI Bot WebSocket gateway URL"),
  streaming: z2.boolean().default(true).describe("Stream replies with aibot_respond_msg stream frames (aibot mode)"),
  corpId: z2.string().min(1).max(128).optional().describe("WeCom CorpID (app mode)"),
  agentId: z2.number().int().positive().optional().describe("Self-built App AgentId (app mode)"),
  corpSecretSecret: z2.string().min(1).max(64).optional().describe("Vault secret (kind wecom_corp_secret) holding the Self-built App Secret (app mode)"),
  callbackTokenSecret: z2.string().min(1).max(64).optional().describe("Vault secret (kind wecom_callback_token) holding the Receive Message Token (app mode)"),
  encodingAesKeySecret: z2.string().min(1).max(64).optional().describe("Vault secret (kind wecom_encoding_aes_key) holding the 43-char EncodingAESKey (app mode)"),
  apiBase: z2.string().regex(/^https:\/\/[^\s/?#]+$/).default("https://qyapi.weixin.qq.com").describe("WeCom REST API origin (app mode)")
});
var CAPABILITIES = {
  richFormat: "markdown",
  maxMessageLength: MAX_MESSAGE,
  supportsThreads: false,
  supportsEdit: false,
  supportsDelete: false,
  supportsFiles: true,
  supportsTyping: false,
  supportsButtons: true,
  supportsModeration: false
};
function createWeComInstance(ctx, deps = {}) {
  const config = ctx.config;
  if (config.mode === "aibot") {
    const missing = ["botId", "botSecretSecret"].filter((k) => !config[k]);
    if (missing.length)
      throw new Error(`aibot mode needs ${missing.join(" and ")}`);
    return createAiBotInstance(ctx, deps);
  }
  const missing = ["corpId", "agentId", "corpSecretSecret", "callbackTokenSecret", "encodingAesKeySecret"].filter((k) => !config[k]);
  if (missing.length)
    throw new Error(`app mode needs ${missing.join(", ")}`);
  return createAppInstance(ctx);
}
var wecomDriver = defineChannelDriver({
  platform: PLATFORM,
  name: "WeCom (\u4F01\u4E1A\u5FAE\u4FE1)",
  description: "WeCom AI Bot long connection (streaming, template card buttons, no public URL) or a self-built app callback URL with the REST API and media uploads.",
  capabilities: CAPABILITIES,
  instanceConfigSchema: WeComConfig,
  createInstance: (ctx) => createWeComInstance(ctx)
});
var src_default = definePlugin({
  id: "channel-wecom",
  name: "WeCom (\u4F01\u4E1A\u5FAE\u4FE1)",
  description: "Connect WeCom (\u4F01\u4E1A\u5FAE\u4FE1) bots to tgseek: AI Bot WebSocket long connection (streaming & template cards) or Self-built App webhook/REST with media, and WeCom-native cards.",
  names: { "zh-CN": "\u4F01\u4E1A\u5FAE\u4FE1\u901A\u9053" },
  descriptions: { "zh-CN": "\u901A\u8FC7\u957F\u8FDE\u63A5\u63A5\u5165\u4F01\u4E1A\u5FAE\u4FE1\u667A\u80FD\u673A\u5668\u4EBA\uFF0C\u652F\u6301\u6D41\u5F0F\u56DE\u590D\u548C\u6A21\u677F\u5361\u7247\u3002\u4E5F\u53EF\u901A\u8FC7 Webhook \u548C REST API \u63A5\u5165\u81EA\u5EFA\u5E94\u7528\u3002" },
  version: "2.1.1",
  risk: "elevated",
  category: "channel",
  permissions: {
    channel: [PLATFORM],
    network: ["*.weixin.qq.com", "*.work.weixin.qq.com", "openws.work.weixin.qq.com", "qyapi.weixin.qq.com"],
    secrets: ["wecom_bot_secret", "wecom_callback_token", "wecom_corp_secret", "wecom_encoding_aes_key"],
    storage: ["plugin"],
    tools: [...WECOM_TOOL_NAMES]
  },
  setup(api) {
    api.channel(wecomDriver);
  }
});
export {
  CAPABILITIES,
  MAX_MESSAGE,
  PLATFORM,
  WECOM_TOOL_NAMES,
  WeComAppApi,
  WeComConfig,
  appMediaType,
  clipBytes,
  createWeComInstance,
  decryptWeComCallback,
  decryptWeComMedia,
  src_default as default,
  encryptWeComCallback,
  parseWeComXml,
  splitBytes,
  stripMention,
  toWeComMarkdown,
  verifyWeComSignature,
  weComSignature,
  wecomDriver
};
