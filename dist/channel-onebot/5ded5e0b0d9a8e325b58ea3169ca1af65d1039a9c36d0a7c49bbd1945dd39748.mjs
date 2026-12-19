// @bun
// plugins/channel-onebot/src/index.ts
import {
  defineChannelDriver,
  definePlugin,
  PluginStorageError,
  sha256Hex,
  z as z2
} from "@tgseek/sdk";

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
async function hmacHex(algorithm, key, data) {
  const rawKey = typeof key === "string" ? utf8(key) : key;
  const cryptoKey = await crypto.subtle.importKey("raw", rawKey, { name: "HMAC", hash: algorithm }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", cryptoKey, typeof data === "string" ? utf8(data) : data);
  return toHex(signature);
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

// plugins/channel-onebot/src/segments.ts
var unescapeCq = (value) => value.replace(/&#44;/g, ",").replace(/&#91;/g, "[").replace(/&#93;/g, "]").replace(/&amp;/g, "&");
function parseCq(message) {
  const out = [];
  const re = /\[CQ:([a-zA-Z0-9_.-]+)((?:,[^,\]]*)*)\]/g;
  let last = 0;
  for (const m of message.matchAll(re)) {
    if (m.index > last)
      out.push({ type: "text", data: { text: unescapeCq(message.slice(last, m.index)) } });
    const data = {};
    for (const pair of (m[2] ?? "").split(",").slice(1)) {
      const eq = pair.indexOf("=");
      if (eq > 0)
        data[pair.slice(0, eq)] = unescapeCq(pair.slice(eq + 1));
    }
    out.push({ type: m[1], data });
    last = m.index + m[0].length;
  }
  if (last < message.length)
    out.push({ type: "text", data: { text: unescapeCq(message.slice(last)) } });
  return out;
}
function segmentsOf(message) {
  if (typeof message === "string")
    return parseCq(message);
  if (Array.isArray(message)) {
    return message.filter((s) => Boolean(s) && typeof s.type === "string").map((s) => ({ type: s.type, data: Object.fromEntries(Object.entries(s.data ?? {}).map(([k, v]) => [k, v === null || v === undefined ? "" : String(v)])) }));
  }
  return [];
}
var httpUrl = (value) => value && /^https?:\/\//.test(value) ? value : undefined;
function mediaRef(kind, data) {
  const url = httpUrl(data.url) ?? httpUrl(data.file);
  const size = Number(data.file_size ?? data.size ?? "");
  const filename = data.name || data.file_name || (kind === "document" && data.file && !url ? data.file : undefined);
  return {
    kind,
    ...url ? { url } : {},
    ...data.file && !httpUrl(data.file) ? { file: data.file } : {},
    ...data.file_id ? { fileId: data.file_id } : {},
    ...data.busid ? { busid: data.busid } : {},
    ...filename ? { filename } : {},
    ...Number.isFinite(size) && size > 0 ? { size } : {}
  };
}
function textAfterMention(segments, selfId, name = () => {
  return;
}) {
  if (!selfId)
    return;
  const at = segments.findIndex((seg) => !(seg.type === "reply" || seg.type === "text" && !(seg.data.text ?? "").trim()));
  const lead = at >= 0 ? segments[at] : undefined;
  if (!lead || lead.type !== "at" || lead.data.qq !== selfId)
    return;
  return describe(segments.slice(at + 1), selfId, name).text;
}
function describe(segments, selfId, name = () => {
  return;
}) {
  let text = "";
  let mentionsSelf = false;
  let replyId;
  const images = [];
  const attachments = [];
  for (const seg of segments) {
    switch (seg.type) {
      case "text":
        text += seg.data.text ?? "";
        break;
      case "at": {
        const qq = seg.data.qq ?? "";
        if (qq === "all")
          text += "@\u5168\u4F53\u6210\u5458";
        else {
          if (selfId && qq === selfId)
            mentionsSelf = true;
          text += `@${seg.data.name || name(qq) || qq}`;
        }
        break;
      }
      case "reply":
        replyId = seg.data.id;
        break;
      case "image": {
        const url = seg.data.url ?? (/^https?:\/\//.test(seg.data.file ?? "") ? seg.data.file : "");
        if (url)
          images.push({ url, file: seg.data.file ?? "" });
        text += seg.data.summary && seg.data.summary !== "" ? seg.data.summary : "[\u56FE\u7247]";
        break;
      }
      case "face":
        text += "[\u8868\u60C5]";
        break;
      case "mface":
        text += seg.data.summary || "[\u8868\u60C5]";
        if (httpUrl(seg.data.url))
          attachments.push({ kind: "sticker", url: seg.data.url, filename: `${seg.data.emoji_id || "sticker"}.gif` });
        break;
      case "record":
        text += "[\u8BED\u97F3]";
        attachments.push(mediaRef("voice", seg.data));
        break;
      case "video":
        text += "[\u89C6\u9891]";
        attachments.push(mediaRef("video", seg.data));
        break;
      case "file":
        text += `[\u6587\u4EF6 ${seg.data.name ?? seg.data.file ?? ""}]`;
        attachments.push(mediaRef("document", seg.data));
        break;
      case "forward":
        text += "[\u5408\u5E76\u8F6C\u53D1]";
        break;
      case "json":
      case "xml":
        text += "[\u5361\u7247]";
        break;
      case "location":
        text += "[\u4F4D\u7F6E]";
        break;
      case "share":
        text += `[\u94FE\u63A5 ${seg.data.title ?? ""} ${seg.data.url ?? ""}]`;
        break;
      case "poke":
        text += "[\u6233\u4E00\u6233]";
        break;
      case "dice":
      case "rps":
        text += "[\u4E92\u52A8\u8868\u60C5]";
        break;
      default:
        break;
    }
  }
  return { text: text.trim(), mentionsSelf, ...replyId ? { replyId } : {}, images, attachments };
}
var FULL_WIDTH_DIGITS = "\uFF10\uFF11\uFF12\uFF13\uFF14\uFF15\uFF16\uFF17\uFF18\uFF19";
function numericChoice(text) {
  const t = text.trim().replace(/[.\u3002\u3001]$/, "");
  if (t.length !== 1)
    return null;
  const half = "0123456789".indexOf(t);
  const full = FULL_WIDTH_DIGITS.indexOf(t);
  const n = half >= 0 ? half : full;
  return n >= 1 ? n : null;
}

// plugins/channel-onebot/src/tools.ts
import { defineChannelTool, PluginToolError, z } from "@tgseek/sdk";
var ONEBOT_TOOL_NAMES = ["onebot_send_poke", "onebot_set_essence", "onebot_set_group_card"];
var qq = z.union([z.number().int().positive(), z.string().trim().regex(/^\d{5,12}$/, "a QQ number")]).transform((v) => String(v));
var messageId = z.union([z.number().int(), z.string().trim().regex(/^-?\d{1,20}$/, "a message id")]).transform((v) => String(v));
function createOneBotTools(deps) {
  function ownInstance(ctx) {
    if (ctx.chat.instanceId !== deps.instanceId)
      throw new PluginToolError("This tool only works in conversations of the QQ bot it belongs to.");
  }
  function groupOf(ctx) {
    if (ctx.chat.type !== "chat" || !/^\d{5,12}$/.test(ctx.chat.chatId))
      throw new PluginToolError("This tool only works in QQ groups.");
    return Number(ctx.chat.chatId);
  }
  async function act(label, action, params) {
    try {
      return await deps.call(action, params);
    } catch (err) {
      throw new PluginToolError(`QQ refused to ${label} (${action}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const setEssence = defineChannelTool({
    name: "onebot_set_essence",
    description: "Add a message of the current QQ group to the group's essence messages (\u7CBE\u534E\u6D88\u606F), or remove it. message_id defaults to the replied-to message.",
    schema: z.object({
      action: z.enum(["set", "delete"]),
      message_id: messageId.optional().describe("Message id; default: the replied-to message")
    }),
    anyOf: ["mod"],
    scopes: ["chat"],
    async execute(args, ctx) {
      ownInstance(ctx);
      const groupId = groupOf(ctx);
      const id = args.message_id ?? ctx.turn?.replyToMessageId;
      if (!id)
        throw new PluginToolError("Provide message_id, or reply to the message to set as essence and ask again.");
      const original = await act("read the message", "get_msg", { message_id: Number(id) });
      if (!original || original.group_id !== undefined && String(original.group_id) !== String(groupId) || original.message_type !== undefined && original.message_type !== "group") {
        throw new PluginToolError("Only messages of the current group can be handled.");
      }
      if (args.action === "set")
        await act("set the essence message", "set_essence_msg", { message_id: Number(id) });
      else
        await act("remove the essence message", "delete_essence_msg", { message_id: Number(id) });
      return { ok: true, action: args.action === "set" ? "set" : "deleted", messageId: id };
    }
  });
  const setGroupCard = defineChannelTool({
    name: "onebot_set_group_card",
    description: "In the current QQ group: target=card sets a member's group nickname (\u7FA4\u540D\u7247; empty clears it; user_id defaults to the author of the replied-to message), target=group_name renames the group.",
    schema: z.object({
      target: z.enum(["card", "group_name"]),
      user_id: qq.optional().describe("Member (target=card); default: the author of the replied-to message"),
      value: z.string().trim().max(60).describe("New group nickname, or new group name")
    }),
    anyOf: ["mod"],
    scopes: ["chat"],
    async execute(args, ctx) {
      ownInstance(ctx);
      const groupId = groupOf(ctx);
      if (args.target === "group_name") {
        if (!args.value)
          throw new PluginToolError("The group name cannot be empty.");
        await act("rename the group", "set_group_name", { group_id: groupId, group_name: args.value });
        deps.rememberGroup(String(groupId), args.value);
        return { ok: true, target: "group_name", name: args.value };
      }
      const userId = args.user_id ?? ctx.turn?.replyToUserId;
      if (!userId)
        throw new PluginToolError("Provide user_id, or reply to the member's message and ask again.");
      await act("set the group card", "set_group_card", { group_id: groupId, user_id: Number(userId), card: args.value });
      return { ok: true, target: "card", userId, card: args.value };
    }
  });
  const sendPoke = defineChannelTool({
    name: "onebot_send_poke",
    description: "Poke (\u6233\u4E00\u6233) a member of the current QQ group, or the person in the current private chat. user_id defaults to the author of the replied-to message (group) or the chat partner (private).",
    schema: z.object({
      user_id: qq.optional().describe("Who to poke; default: the replied-to author (group) or the chat partner (private)")
    }),
    anyOf: ["chat"],
    scopes: ["chat", "dm"],
    async execute(args, ctx) {
      ownInstance(ctx);
      if (ctx.chat.type === "dm") {
        const peer = ctx.chat.chatId;
        const target = args.user_id ?? peer;
        if (target !== peer && target !== deps.selfId())
          throw new PluginToolError("In a private chat, only the chat partner can be poked.");
        await pokeWith([["friend_poke", { user_id: Number(target) }], ["send_poke", { user_id: Number(target) }]]);
        return { ok: true, userId: target };
      }
      const groupId = groupOf(ctx);
      const target = args.user_id ?? ctx.turn?.replyToUserId;
      if (!target)
        throw new PluginToolError("Provide user_id, or reply to the member's message to poke and ask again.");
      await pokeWith([["group_poke", { group_id: groupId, user_id: Number(target) }], ["send_poke", { group_id: groupId, user_id: Number(target) }]]);
      return { ok: true, userId: target };
    }
  });
  async function pokeWith(attempts) {
    let last;
    for (const [action, params] of attempts) {
      try {
        await deps.call(action, params);
        return;
      } catch (err) {
        if (!(err instanceof Error && err.name === "OneBotError" && /unknown action|action not supported|unsupported action|\u4E0D\u652F\u6301\u7684?\u64CD\u4F5C/i.test(err.message))) {
          throw new PluginToolError(`QQ poke was not confirmed: ${err instanceof Error ? err.message : String(err)}`);
        }
        last = err;
      }
    }
    throw new PluginToolError(`QQ refused the poke: ${last instanceof Error ? last.message : String(last)}`);
  }
  return [sendPoke, setEssence, setGroupCard];
}

// plugins/channel-onebot/src/index.ts
var PLATFORM = "onebot";
var MAX_MESSAGE = 3000;
var MAX_IMAGE_BYTES = 20 * 1024 * 1024;
var MAX_FILE_BYTES = 20 * 1024 * 1024;
var CALL_TIMEOUT_MS = 30000;
var MAX_BAN_SEC = 30 * 86400 - 60;
var MAX_ROUTES = 3000;
var ROUTE_TTL_MS = 30 * 86400000;
var SOFT_MUTE_WINDOW_MS = 120000;
var PROMPT_TTL_MS = 30 * 60000;
var OneBotConfig = z2.object({
  mode: z2.enum(["reverse", "forward", "http"]).default("reverse").describe("reverse: the OneBot implementation connects to /ws/channel/<instance>; forward: tgseek connects to its WebSocket; http: HTTP POST events + HTTP API"),
  url: z2.string().regex(/^wss?:\/\/\S+$/, "a ws:// or wss:// URL").optional().describe("Forward WebSocket URL of the implementation (forward mode)"),
  httpApiUrl: z2.string().regex(/^https?:\/\/\S+$/, "an http(s):// URL").optional().describe("HTTP API base URL of the implementation (http mode)"),
  accessTokenSecret: z2.string().min(1).max(64).optional().describe("Vault secret (kind onebot_access_token): the implementation's access_token"),
  signatureSecret: z2.string().min(1).max(64).optional().describe("Vault secret (kind onebot_secret): HMAC-SHA1 secret of HTTP POST events"),
  selfId: z2.string().regex(/^\d{5,12}$/).optional().describe("Expected bot QQ number; other accounts are refused"),
  verifyMuteMode: z2.enum(["soft", "hard"]).default("soft").describe("How new members are muted during join verification"),
  segmentDelayMs: z2.number().int().min(0).max(5000).default(400).describe("Pause between message segments to one chat")
});
var CAPABILITIES = {
  richFormat: "plain",
  maxMessageLength: MAX_MESSAGE,
  supportsThreads: false,
  supportsEdit: false,
  supportsDelete: true,
  supportsFiles: true,
  supportsTyping: false,
  supportsButtons: true,
  supportsModeration: true
};
function qqEmojiId(emoji) {
  const value = emoji.trim();
  if (/^\d{1,6}$/.test(value))
    return value;
  const chars = [...value.replace(/\uFE0F/g, "")];
  if (chars.length !== 1)
    throw new Error(`QQ reactions take one emoji or a face id, not ${value}`);
  return String(chars[0].codePointAt(0));
}

class OneBotError extends Error {
  action;
  retcode;
  name = "OneBotError";
  constructor(action, retcode, detail) {
    super(`OneBot ${action} failed (${retcode}): ${detail}`);
    this.action = action;
    this.retcode = retcode;
  }
}
async function verifyOneBotSignature(secret, body, header) {
  const given = header.replace(/^sha1=/i, "").toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(given))
    return false;
  return safeEqual(await hmacHex("SHA-1", secret, body), given);
}
function tokenOf(req) {
  const auth = req.headers.get("authorization");
  const m = auth ? /^(?:Bearer|Token)\s+(.+)$/i.exec(auth.trim()) : null;
  return m?.[1] ?? new URL(req.url).searchParams.get("access_token") ?? undefined;
}
function renderOptions(textValue, buttons) {
  const flat = (buttons ?? []).flat();
  if (!flat.length)
    return { text: textValue, data: [] };
  const data = [];
  const lines = [];
  for (const button of flat) {
    if (button.url)
      lines.push(`\uD83D\uDD17 ${button.text}: ${button.url}`);
    else if (button.data !== undefined && data.length < 9) {
      data.push(button.data);
      lines.push(`${data.length}. ${button.text}`);
    }
  }
  const hint = data.length ? `
\uFF08\u56DE\u590D\u6570\u5B57 1-${data.length} \u9009\u62E9\uFF09` : "";
  return { text: `${textValue}

${lines.join(`
`)}${hint}`, data };
}
function createOneBotInstance(ctx, deps = {}) {
  const config = ctx.config;
  if (config.mode === "forward" && !config.url)
    throw new Error("forward mode needs url (the implementation's WebSocket address)");
  if (config.mode === "http" && !config.httpApiUrl)
    throw new Error("http mode needs httpApiUrl (the implementation's HTTP API address)");
  if (config.mode === "reverse" && !config.accessTokenSecret)
    throw new Error("reverse mode needs accessTokenSecret: the endpoint must not accept anonymous connections");
  if (config.mode === "http" && !config.signatureSecret)
    throw new Error("http mode needs signatureSecret to verify event posts");
  const accessToken = config.accessTokenSecret ? ctx.secrets.resolve(config.accessTokenSecret) : undefined;
  const signatureSecret = config.signatureSecret ? ctx.secrets.resolve(config.signatureSecret) : undefined;
  const inbound = new Inbound(ctx);
  const pending = new Map;
  const groups = new TtlMap(7 * 86400000, 1e4);
  const prompts = new TtlMap(24 * 60 * 60000, 1e4);
  const actionTargets = new TtlMap(15 * 60000);
  const recentJoins = new TtlMap(SOFT_MUTE_WINDOW_MS);
  const softMuted = new TtlMap(24 * 60 * 60000, 20000);
  const joinRequests = new TtlMap(86400000);
  const names = new TtlMap(3600000, 5000);
  const lastSendAt = new TtlMap(24 * 60 * 60000, 20000);
  const eventReplay = new TtlMap(5 * 60000, 20000);
  let selfId = config.selfId;
  let selfName = ctx.name;
  let echoSeq = 0;
  let actionSeq = 0;
  let running = false;
  let stopper;
  let loop;
  let apiSocket;
  function onResponse(res) {
    if (!res.echo)
      return false;
    const entry = pending.get(res.echo);
    if (!entry)
      return false;
    pending.delete(res.echo);
    clearTimeout(entry.timer);
    entry.resolve(res);
    return true;
  }
  async function call(action, params = {}) {
    let res;
    if (config.mode === "http") {
      const url = `${config.httpApiUrl.replace(/\/+$/, "")}/${action}`;
      const httpRes = await ctx.http.fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...accessToken ? { authorization: `Bearer ${accessToken}` } : {} },
        body: JSON.stringify(params),
        signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(CALL_TIMEOUT_MS)])
      });
      if (httpRes.status === 401 || httpRes.status === 403)
        throw new OneBotError(action, httpRes.status, "access token rejected");
      if (httpRes.status === 404)
        throw new OneBotError(action, 404, "action not supported by the implementation");
      if (!httpRes.ok)
        throw new OneBotError(action, httpRes.status, "HTTP error");
      res = await httpRes.json();
    } else {
      const socket = apiSocket;
      if (!socket)
        throw new OneBotError(action, -1, "the OneBot implementation is not connected");
      const echo = `tgseek-${++echoSeq}`;
      res = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(echo);
          reject(new OneBotError(action, -2, "timed out"));
        }, CALL_TIMEOUT_MS);
        pending.set(echo, { resolve, reject, timer });
        try {
          socket.send(JSON.stringify({ action, params, echo }));
        } catch (err) {
          clearTimeout(timer);
          pending.delete(echo);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    }
    if (res.status === "failed" || res.retcode !== undefined && res.retcode !== 0 && res.retcode !== 1) {
      throw new OneBotError(action, res.retcode ?? -1, res.wording || res.msg || "failed");
    }
    if (!(res.status === "ok" && res.retcode === 0 || res.status === "async" && res.retcode === 1)) {
      throw new Error(`invalid OneBot response for ${action}`);
    }
    return res.data;
  }
  function failPending(reason) {
    for (const [echo, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      pending.delete(echo);
    }
  }
  function rememberGroup(id, name) {
    if (!/^[1-9]\d{0,14}$/.test(id))
      return;
    groups.set(id, name);
    rememberRoute(id, "group");
  }
  let routes = new Map;
  let restored = false;
  function routeStorage(work) {
    try {
      work();
    } catch (err) {
      ctx.log.warn("onebot route storage unavailable; using memory", { err: errorMessage(err) });
    }
  }
  function forgetRoute(key) {
    routes.delete(key);
    routeStorage(() => ctx.storage.delete(key));
  }
  function pruneRoutes() {
    const now = Date.now();
    if (!restored) {
      restored = true;
      routeStorage(() => {
        for (const key of ctx.storage.keys("route:")) {
          const saved = ctx.storage.get(key);
          const route = typeof saved === "string" ? { kind: saved, expiresAt: now + ROUTE_TTL_MS } : saved;
          if (!route || !["group", "dm", "ambiguous"].includes(route.kind) || !(route.expiresAt > now) || key.startsWith("route:undefined:")) {
            forgetRoute(key);
            continue;
          }
          routes.set(key, { ...route, persistedAt: route.expiresAt - ROUTE_TTL_MS });
          if (typeof saved === "string")
            routeStorage(() => ctx.storage.set(key, route));
        }
      });
      routes = new Map([...routes].sort((a, b) => a[1].expiresAt - b[1].expiresAt));
    }
    for (const [key, route] of routes) {
      if (routes.size <= MAX_ROUTES && route.expiresAt > now)
        break;
      forgetRoute(key);
    }
  }
  function rememberRoute(id, kind) {
    if (!selfId)
      return;
    pruneRoutes();
    const key = `route:${selfId}:${id}`;
    const now = Date.now();
    const previous = routes.get(key);
    const route = { kind: previous && previous.kind !== kind ? "ambiguous" : kind, expiresAt: now + ROUTE_TTL_MS };
    const cached = { ...route, persistedAt: previous?.kind === route.kind ? previous.persistedAt : -Infinity };
    routes.delete(key);
    routes.set(key, cached);
    pruneRoutes();
    if (now - cached.persistedAt < 86400000)
      return;
    routeStorage(() => {
      ctx.storage.set(key, route);
      cached.persistedAt = now;
    });
  }
  async function refreshGroups(connection = apiSocket) {
    const list = await call("get_group_list");
    if (connection !== apiSocket)
      return;
    for (const g of list ?? [])
      rememberGroup(String(g.group_id), g.group_name ?? String(g.group_id));
  }
  async function refreshAccount(connection = apiSocket) {
    const info = await call("get_login_info");
    if (connection !== apiSocket)
      return;
    const id = String(info.user_id);
    if (config.selfId && id !== config.selfId)
      throw new Error(`connected account ${id} is not the configured selfId ${config.selfId}`);
    if (id !== selfId)
      groups.clear();
    selfId = id;
    pruneRoutes();
    selfName = info.nickname || ctx.name;
    try {
      await refreshGroups(connection);
    } catch (err) {
      ctx.log.debug("onebot get_group_list failed", { err: errorMessage(err) });
    }
    if (connection !== apiSocket)
      return;
    ctx.reportStatus({ state: "connected", mode: config.mode, account: `${selfName} (${selfId})`, groups: groups.size });
  }
  function image(url) {
    return {
      mime: "image/jpeg",
      async load(signal) {
        const res = await ctx.http.fetch(url, { signal: AbortSignal.any([AbortSignal.timeout(30000), ...signal ? [signal] : []]) });
        if (!res.ok)
          throw new Error(`QQ image download failed (HTTP ${res.status})`);
        const bytes = await readCapped(res, MAX_IMAGE_BYTES);
        return bytes;
      }
    };
  }
  function attachment(ref, groupId) {
    const fetchUrl = async (url, signal) => {
      const res = await ctx.http.fetch(url, { signal: AbortSignal.any([AbortSignal.timeout(30000), ...signal ? [signal] : []]) });
      if (!res.ok)
        throw new Error(`QQ file download failed (HTTP ${res.status})`);
      return readCapped(res, MAX_FILE_BYTES);
    };
    return {
      kind: ref.kind,
      ...ref.filename ? { filename: ref.filename } : {},
      ...ref.size !== undefined ? { size: ref.size } : {},
      ...ref.kind === "voice" ? { mime: "audio/amr" } : ref.kind === "video" ? { mime: "video/mp4" } : {},
      async load(signal) {
        if (ref.size !== undefined && ref.size > MAX_FILE_BYTES)
          throw new Error(`file is larger than ${MAX_FILE_BYTES} bytes`);
        if (ref.url)
          return fetchUrl(ref.url, signal);
        const id = ref.fileId ?? ref.file;
        if (id) {
          const data = await call("get_file", { file_id: id, file: id }).catch(() => null);
          if (data?.base64) {
            if (data.base64.length > MAX_FILE_BYTES * 4 / 3 + 4)
              throw new Error(`file is larger than ${MAX_FILE_BYTES} bytes`);
            return fromBase64(data.base64);
          }
          if (data?.url && /^https?:\/\//.test(data.url))
            return fetchUrl(data.url, signal);
        }
        if (groupId && ref.fileId) {
          const data = await call("get_group_file_url", { group_id: Number(groupId), file_id: ref.fileId, ...ref.busid ? { busid: Number(ref.busid) } : {} });
          if (data?.url && /^https?:\/\//.test(data.url))
            return fetchUrl(data.url, signal);
        }
        throw new Error("the OneBot implementation offers no download for this file");
      }
    };
  }
  function senderName(ev) {
    const name = ev.sender?.card || ev.sender?.nickname || String(ev.user_id);
    names.set(String(ev.user_id), name);
    return name;
  }
  function addPrompt(prompt) {
    const list = (prompts.get(prompt.chatId) ?? []).filter((p) => Date.now() - p.at < PROMPT_TTL_MS);
    list.push(prompt);
    prompts.set(prompt.chatId, list.slice(-20));
  }
  function findPrompt(chatId, userId, choice, replyId, privateChat) {
    const usable = (p) => Date.now() - p.at < PROMPT_TTL_MS && choice <= p.data.length && (p.userId === undefined || p.userId === userId) && (p.userId !== undefined || p.data.some((d) => !d.startsWith("act:") || ctx.actions.lookup(d) !== null));
    const local = (prompts.get(chatId) ?? []).slice().reverse();
    if (replyId) {
      const replied = local.find((p) => p.messageId === replyId);
      return replied && usable(replied) ? replied : undefined;
    }
    const found = local.find(usable);
    if (found || !privateChat)
      return found;
    for (const [, list] of prompts.entries()) {
      const match = list.slice().reverse().find((p) => p.userId === userId && usable(p));
      if (match)
        return match;
    }
    return;
  }
  async function onMessage(ev) {
    const isGroup = ev.message_type === "group" && ev.group_id !== undefined;
    const anonymous = isGroup && (ev.sub_type === "anonymous" || ev.anonymous != null);
    const id = anonymous ? ev.anonymous?.id ?? (ev.anonymous?.flag ? sha256Hex(ev.anonymous.flag) : ev.user_id) : ev.user_id;
    if (id === undefined || ev.message_id === undefined)
      return;
    const userId = String(id);
    if (!anonymous && selfId && userId === selfId)
      return;
    const chatId = isGroup ? String(ev.group_id) : userId;
    const chatType = isGroup ? "group" : "private";
    if (!/^[1-9]\d{0,14}$/.test(chatId))
      return;
    if (isGroup)
      rememberGroup(chatId, groups.get(chatId) ?? chatId);
    else if (ev.message_type === "private")
      rememberRoute(chatId, "dm");
    else
      return;
    const segments = segmentsOf(ev.message ?? ev.raw_message ?? "");
    const nameOf = (qq) => qq === selfId ? selfName : names.get(qq);
    const parsed = describe(segments, selfId, nameOf);
    const afterMention = textAfterMention(segments, selfId, nameOf);
    const name = anonymous ? ev.anonymous?.name || ev.sender?.nickname || "Anonymous" : senderName(ev);
    const choice = numericChoice(segments.filter((s) => s.type === "text").map((s) => s.data.text ?? "").join(""));
    if (!anonymous && choice !== null) {
      const prompt = findPrompt(chatId, userId, choice, parsed.replyId, !isGroup);
      if (prompt) {
        const actionId = `ob:${++actionSeq}:${Date.now().toString(36)}`;
        actionTargets.set(actionId, { chatId: prompt.chatId, chatType: prompt.chatType, userId });
        await inbound.dispatch({ type: "action", action: {
          instanceId: ctx.instanceId,
          platform: PLATFORM,
          chatId: prompt.chatId,
          chatType: prompt.chatType,
          actionId,
          data: prompt.data[choice - 1],
          messageId: prompt.messageId,
          user: { id: userId, name, isBot: false },
          timestampMs: (ev.time ?? Date.now() / 1000) * 1000
        } });
        return;
      }
    }
    const muteKey = `${chatId}:${userId}`;
    const mutedUntil = isGroup && !anonymous ? softMuted.get(muteKey) : undefined;
    if (mutedUntil !== undefined) {
      if (mutedUntil > Date.now()) {
        await call("delete_msg", { message_id: Number(ev.message_id) }).catch(() => {
          return;
        });
        return;
      }
      softMuted.delete(muteKey);
    }
    let replyTo;
    if (parsed.replyId) {
      replyTo = { messageId: parsed.replyId };
      try {
        const original = await Promise.race([
          call("get_msg", { message_id: Number(parsed.replyId) }),
          sleep(3000).then(() => {
            return;
          })
        ]);
        if (original) {
          const body = describe(segmentsOf(original.message ?? original.raw_message ?? ""), selfId, nameOf);
          const author = original.sender?.user_id !== undefined ? String(original.sender.user_id) : undefined;
          replyTo = {
            messageId: parsed.replyId,
            text: body.text,
            ...author ? { sender: { id: author, name: original.sender?.card || original.sender?.nickname || author, isBot: author === selfId }, fromSelf: author === selfId } : {},
            ...body.images.length ? { images: body.images.map((i) => image(i.url)) } : {},
            ...body.attachments.length ? { attachments: body.attachments.map((a) => attachment(a, isGroup ? chatId : undefined)) } : {}
          };
        }
      } catch {}
    }
    if (!parsed.text && !parsed.images.length && !parsed.attachments.length)
      return;
    await inbound.dispatch({ type: "message", message: {
      instanceId: ctx.instanceId,
      platform: PLATFORM,
      chatId,
      chatType,
      chatTitle: isGroup ? groups.get(chatId) ?? chatId : name,
      chatUsername: null,
      messageId: String(ev.message_id),
      sender: { id: userId, name, isBot: false, kind: anonymous ? "anonymous_member" : "user" },
      kind: (parsed.images.length || parsed.attachments.length) && !segments.some((s) => s.type === "text" && s.data.text?.trim()) ? "media" : "text",
      ...inboundLinks(segments.map((s) => s.type === "share" ? s.data.url : undefined)),
      text: parsed.text || "[\u56FE\u7247]",
      ...replyTo ? { replyTo } : {},
      mentionsSelf: parsed.mentionsSelf,
      ...afterMention !== undefined ? { textAfterMention: afterMention } : {},
      ...parsed.images.length ? { images: parsed.images.map((i) => image(i.url)) } : {},
      ...parsed.attachments.length ? { attachments: parsed.attachments.map((a) => attachment(a, isGroup ? chatId : undefined)) } : {},
      timestampMs: (ev.time ?? Date.now() / 1000) * 1000,
      raw: ev
    } });
  }
  async function memberEvent(kind, groupId, userId, operatorId) {
    let name = names.get(userId) ?? userId;
    if (kind !== "self_added" && kind !== "self_removed") {
      try {
        const info = await call(kind === "join_request" || kind === "left" ? "get_stranger_info" : "get_group_member_info", kind === "join_request" || kind === "left" ? { user_id: Number(userId) } : { group_id: Number(groupId), user_id: Number(userId), no_cache: true });
        name = info.card || info.nickname || name;
        names.set(userId, name);
      } catch {}
    }
    await inbound.dispatch({ type: "member", event: {
      instanceId: ctx.instanceId,
      platform: PLATFORM,
      chatId: groupId,
      chatType: "group",
      chatTitle: groups.get(groupId) ?? groupId,
      chatUsername: null,
      kind,
      user: { id: userId, name: kind.startsWith("self") ? selfName : name, isBot: kind.startsWith("self") },
      ...operatorId && operatorId !== userId && operatorId !== "0" ? { actor: { id: operatorId, name: names.get(operatorId) ?? operatorId, isBot: operatorId === selfId } } : {},
      timestampMs: Date.now()
    } });
  }
  async function onEvent(ev) {
    if (config.selfId && ev.self_id !== undefined && String(ev.self_id) !== config.selfId)
      return;
    switch (ev.post_type) {
      case "message":
        await onMessage(ev);
        return;
      case "notice": {
        const groupId = ev.group_id !== undefined ? String(ev.group_id) : undefined;
        const userId = ev.user_id !== undefined ? String(ev.user_id) : undefined;
        if (!groupId || !userId)
          return;
        const operator = ev.operator_id !== undefined ? String(ev.operator_id) : undefined;
        if (ev.notice_type === "group_increase") {
          if (userId === selfId) {
            rememberGroup(groupId, groupId);
            await memberEvent("self_added", groupId, userId, operator);
            return;
          }
          if (isBanned(groupId, userId)) {
            await call("set_group_kick", { group_id: Number(groupId), user_id: Number(userId), reject_add_request: false }).catch(() => {
              return;
            });
            return;
          }
          recentJoins.set(`${groupId}:${userId}`, Date.now());
          await memberEvent("joined", groupId, userId, operator);
        } else if (ev.notice_type === "group_decrease") {
          if (ev.sub_type === "kick_me" || userId === selfId) {
            groups.delete(groupId);
            if (selfId)
              forgetRoute(`route:${selfId}:${groupId}`);
            await memberEvent("self_removed", groupId, selfId ?? userId, operator);
            return;
          }
          softMuted.delete(`${groupId}:${userId}`);
          await memberEvent("left", groupId, userId, operator);
        } else if (ev.notice_type === "group_admin") {
          await inbound.dispatch({ type: "member", event: {
            instanceId: ctx.instanceId,
            platform: PLATFORM,
            chatId: groupId,
            chatType: "group",
            chatTitle: groups.get(groupId) ?? groupId,
            chatUsername: null,
            kind: "updated",
            user: { id: userId, name: names.get(userId) ?? userId, isBot: userId === selfId },
            adminChanged: true,
            timestampMs: Date.now()
          } });
        }
        return;
      }
      case "request":
        if (ev.request_type === "group" && ev.sub_type === "add" && ev.group_id !== undefined && ev.user_id !== undefined && ev.flag) {
          joinRequests.set(`${ev.group_id}:${ev.user_id}`, ev.flag);
          await memberEvent("join_request", String(ev.group_id), String(ev.user_id));
        }
        return;
      case "meta_event":
        if (ev.meta_event_type === "lifecycle" && ev.self_id !== undefined)
          selfId ??= String(ev.self_id);
        return;
      default:
        return;
    }
  }
  async function onFrame(raw, acceptsResponses = true, propagate = false) {
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return;
    }
    if (acceptsResponses && onResponse(data))
      return;
    if (data.post_type) {
      const identity = ["notice_type", "sub_type", "group_id", "user_id", "operator_id", "message_id", "flag", "time"].map((field) => data[field]);
      const key = `${data.post_type}:${identity.some((value) => value !== undefined) ? JSON.stringify(identity) : raw.slice(0, 200)}`;
      if (eventReplay.has(key))
        return;
      eventReplay.set(key, true);
      try {
        await onEvent(data);
      } catch (err) {
        eventReplay.delete(key);
        if (propagate)
          throw err;
        ctx.log.warn("onebot event failed", { err: errorMessage(err) });
      }
    }
  }
  async function isGroupChat(chatId) {
    if (!/^[1-9]\d{0,14}$/.test(chatId))
      throw new Error("unknown or ambiguous OneBot destination");
    if (!selfId)
      throw new Error("the OneBot account is not connected");
    pruneRoutes();
    const account = selfId;
    const key = `route:${account}:${chatId}`;
    if (!routes.has(key)) {
      await refreshGroups();
      const friends = await call("get_friend_list").catch((err) => {
        ctx.log.debug("onebot get_friend_list failed", { err: errorMessage(err) });
        return;
      });
      if (account !== selfId)
        throw new Error("OneBot account changed during destination lookup");
      if (Array.isArray(friends) && friends.some((friend) => String(friend.user_id) === chatId))
        rememberRoute(chatId, "dm");
    } else {
      rememberRoute(chatId, routes.get(key).kind);
    }
    const route = routes.get(key)?.kind;
    if (route === "group" || route === "dm")
      return route === "group";
    throw new Error("unknown or ambiguous OneBot destination");
  }
  async function pace(chatId) {
    const last = lastSendAt.get(chatId) ?? 0;
    const wait = last + config.segmentDelayMs - Date.now();
    if (wait > 0)
      await sleep(wait, ctx.signal);
    lastSendAt.set(chatId, Date.now());
  }
  async function sendSegments(chatId, segments) {
    await pace(chatId);
    const result = await isGroupChat(chatId) ? await call("send_group_msg", { group_id: Number(chatId), message: segments }) : await call("send_private_msg", { user_id: Number(chatId), message: segments });
    return String(result.message_id);
  }
  const replySegment = (opts) => opts.replyTo ? [{ type: "reply", data: { id: opts.replyTo } }] : [];
  async function uploadFile(chatId, file, caption) {
    const base64 = `base64://${toBase64(file.bytes)}`;
    if (await isGroupChat(chatId))
      await call("upload_group_file", { group_id: Number(chatId), file: base64, name: file.name });
    else
      await call("upload_private_file", { user_id: Number(chatId), file: base64, name: file.name });
    const notice = caption ? `${caption}
[\u6587\u4EF6 ${file.name}]` : `[\u6587\u4EF6 ${file.name}]`;
    return sendSegments(chatId, [{ type: "text", data: { text: notice } }]);
  }
  const reactions = new TtlMap(7 * 86400000, 20000);
  function isBanned(groupId, userId) {
    const until = ctx.storage.get(`ban:${groupId}:${userId}`);
    if (until === undefined)
      return false;
    if (until !== 0 && until < Date.now()) {
      ctx.storage.delete(`ban:${groupId}:${userId}`);
      return false;
    }
    return true;
  }
  const port = {
    get identity() {
      return { platform: PLATFORM, id: selfId ?? ctx.instanceId, name: selfName };
    },
    async send(chatId, message, opts = {}) {
      const { text: body, data } = renderOptions(message.text, opts.buttons);
      const segments = [
        ...opts.replyTo ? [{ type: "reply", data: { id: opts.replyTo } }] : [],
        { type: "text", data: { text: body } }
      ];
      const id = await sendSegments(chatId, segments);
      if (data.length) {
        const vf = /^vf:[^:]+:([^:]+):\d$/.exec(data[0]);
        addPrompt({ chatId, chatType: await isGroupChat(chatId) ? "group" : "private", messageId: id, data, ...vf ? { userId: vf[1] } : {}, at: Date.now() });
      }
      return id;
    },
    async deleteMessage(_chatId, messageId) {
      await call("delete_msg", { message_id: Number(messageId) });
      return true;
    },
    async sendDocument(chatId, file, caption, opts = {}) {
      if (/\.(?:png|jpe?g|gif|webp|bmp)$/i.test(file.name)) {
        return sendSegments(chatId, [
          ...replySegment(opts),
          { type: "image", data: { file: `base64://${toBase64(file.bytes)}` } },
          ...caption ? [{ type: "text", data: { text: `
${caption}` } }] : []
        ]);
      }
      return uploadFile(chatId, file, caption);
    },
    async sendMedia(chatId, media, opts = {}) {
      const file = `base64://${toBase64(media.bytes)}`;
      switch (media.kind) {
        case "photo":
        case "sticker":
        case "animation":
          return sendSegments(chatId, [
            ...replySegment(opts),
            { type: "image", data: { file, ...media.kind === "sticker" ? { sub_type: "1" } : {} } },
            ...media.caption ? [{ type: "text", data: { text: `
${media.caption}` } }] : []
          ]);
        case "voice":
        case "audio":
        case "video": {
          const id = await sendSegments(chatId, [{ type: media.kind === "video" ? "video" : "record", data: { file } }]);
          const caption = mediaCaption(media);
          if (caption) {
            await sendSegments(chatId, [...replySegment({ replyTo: id }), { type: "text", data: { text: caption } }]).catch((err) => ctx.log.debug("onebot caption failed", { err: errorMessage(err) }));
          }
          return id;
        }
        default:
          return uploadFile(chatId, { name: media.filename, bytes: media.bytes }, media.caption);
      }
    },
    async react(_chatId, messageId, emoji) {
      const previous = reactions.get(messageId);
      const id = emoji?.trim() ? qqEmojiId(emoji) : null;
      if (id && previous === id)
        return;
      const like = async (emojiId, set) => {
        try {
          await call("set_msg_emoji_like", { message_id: Number(messageId), emoji_id: emojiId, set });
        } catch (err) {
          if (err instanceof OneBotError && (err.retcode === 404 || err.retcode === 1404)) {
            throw new Error("this OneBot implementation does not support message reactions (set_msg_emoji_like)");
          }
          throw err;
        }
      };
      if (previous)
        await like(previous, false).catch((err) => ctx.log.debug("onebot reaction removal failed", { err: errorMessage(err) }));
      if (id) {
        await like(id, true);
        reactions.set(messageId, id);
      } else {
        reactions.delete(messageId);
      }
    },
    directory: {
      async lookupChat(query) {
        if (!/^\d{5,12}$/.test(query))
          return null;
        try {
          const info = await call("get_group_info", { group_id: Number(query) });
          if (String(info.group_id) !== query)
            return null;
          rememberGroup(query, info.group_name ?? query);
          return { chatId: query, chatType: "group", title: info.group_name ?? query };
        } catch {
          return null;
        }
      },
      async getMember(chatId, userId) {
        try {
          const info = await call("get_group_member_info", { group_id: Number(chatId), user_id: Number(userId), no_cache: true });
          const muted = (info.shut_up_timestamp ?? 0) * 1000 > Date.now() || (softMuted.get(`${chatId}:${userId}`) ?? 0) > Date.now();
          const status = info.role === "owner" ? "owner" : info.role === "admin" ? "admin" : muted ? "restricted" : "member";
          return { id: userId, name: info.card || info.nickname || userId, isBot: userId === selfId, status };
        } catch {
          return { id: userId, name: names.get(userId) ?? userId, isBot: false, status: isBanned(chatId, userId) ? "banned" : "left" };
        }
      },
      async listAdministrators(chatId) {
        const list = await call("get_group_member_list", { group_id: Number(chatId) });
        return (list ?? []).filter((m) => m.role === "owner" || m.role === "admin").map((m) => ({
          id: String(m.user_id),
          name: m.card || m.nickname || String(m.user_id),
          isBot: String(m.user_id) === selfId,
          status: m.role === "owner" ? "owner" : "admin"
        }));
      }
    }
  };
  function saveModeration(key, value) {
    try {
      ctx.storage.set(key, value);
    } catch (err) {
      if (!(err instanceof PluginStorageError))
        throw err;
      for (const route of routes.keys()) {
        if (!ctx.storage.delete(route))
          continue;
        ctx.storage.set(key, value);
        return;
      }
      throw err;
    }
  }
  const modPort = {
    async mute(chatId, userId, untilMs) {
      if (config.verifyMuteMode === "soft" && recentJoins.has(`${chatId}:${userId}`) && untilMs === undefined) {
        softMuted.set(`${chatId}:${userId}`, Date.now() + 24 * 3600000);
        return;
      }
      const seconds = untilMs ? Math.max(60, Math.ceil((untilMs - Date.now()) / 1000)) : MAX_BAN_SEC;
      await call("set_group_ban", { group_id: Number(chatId), user_id: Number(userId), duration: Math.min(seconds, MAX_BAN_SEC) });
    },
    async unmute(chatId, userId) {
      const soft = softMuted.delete(`${chatId}:${userId}`);
      recentJoins.delete(`${chatId}:${userId}`);
      try {
        await call("set_group_ban", { group_id: Number(chatId), user_id: Number(userId), duration: 0 });
      } catch (err) {
        if (!soft)
          throw err;
      }
    },
    async ban(chatId, userId, opts = {}) {
      await call("set_group_kick", { group_id: Number(chatId), user_id: Number(userId), reject_add_request: !opts.untilMs });
      saveModeration(`ban:${chatId}:${userId}`, opts.untilMs ?? 0);
      softMuted.delete(`${chatId}:${userId}`);
    },
    async unban(chatId, userId) {
      ctx.storage.delete(`ban:${chatId}:${userId}`);
    },
    async kick(chatId, userId) {
      await call("set_group_kick", { group_id: Number(chatId), user_id: Number(userId), reject_add_request: false });
      softMuted.delete(`${chatId}:${userId}`);
    },
    async lockChat(chatId, mode) {
      if (mode === "links")
        throw new Error("QQ groups cannot restrict links only");
      const info = await call("get_group_info", { group_id: Number(chatId), no_cache: true });
      const wholeBan = Number.isFinite(info?.group_all_shut) ? info.group_all_shut !== 0 : info?.whole_ban ?? info?.is_whole_ban;
      if (wholeBan === true)
        return { wholeBan };
      if (typeof wholeBan !== "boolean") {
        ctx.log.warn("onebot cannot verify a pre-existing group mute; restoring this lock may also clear an admin mute");
      }
      await call("set_group_whole_ban", { group_id: Number(chatId), enable: true });
      saveModeration(`lock:${chatId}`, wholeBan === false ? true : "unverified");
      return { wholeBan: false };
    },
    async unlockChat(chatId, snapshot) {
      const lock = ctx.storage.get(`lock:${chatId}`);
      if (snapshot?.wholeBan || lock !== true && lock !== "unverified")
        return;
      if (lock === "unverified")
        ctx.log.warn("onebot clearing a bot-requested group mute; the prior admin mute state was unavailable");
      await call("set_group_whole_ban", { group_id: Number(chatId), enable: false });
      ctx.storage.delete(`lock:${chatId}`);
    },
    async approveJoinRequest(chatId, userId) {
      const flag = joinRequests.get(`${chatId}:${userId}`);
      if (!flag)
        throw new Error("the join request is unknown or expired");
      await call("set_group_add_request", { flag, sub_type: "add", type: "add", approve: true });
      joinRequests.delete(`${chatId}:${userId}`);
    },
    async declineJoinRequest(chatId, userId) {
      const flag = joinRequests.get(`${chatId}:${userId}`);
      if (!flag)
        throw new Error("the join request is unknown or expired");
      await call("set_group_add_request", { flag, sub_type: "add", type: "add", approve: false, reason: "\u9A8C\u8BC1\u672A\u901A\u8FC7" });
      joinRequests.delete(`${chatId}:${userId}`);
    },
    async pin(_chatId, messageId) {
      await call("set_essence_msg", { message_id: Number(messageId) });
    },
    async unpin(_chatId, messageId) {
      await call("delete_essence_msg", { message_id: Number(messageId) });
    }
  };
  async function forwardLoop(signal, first) {
    const retry = new ReconnectBackoff;
    let settled = false;
    while (!signal.aborted) {
      let connectedAt;
      let ws;
      try {
        ws = deps.connect ? deps.connect(config.url) : openSocket(config.url, {
          hosts: ["*"],
          proxyMode: ctx.proxyMode,
          ws: ctx.ws,
          ...accessToken ? { headers: { authorization: `Bearer ${accessToken}` } } : {}
        });
        const socket = ws;
        const connection = { send: (data) => socket.send(data), close: () => socket.close() };
        socket.addEventListener("message", (ev) => {
          if (apiSocket === connection)
            onFrame(socketText(ev.data));
        });
        socket.addEventListener("close", () => {
          if (apiSocket === connection)
            failPending("the OneBot connection closed");
        });
        await socketOpened(socket, signal);
        apiSocket = connection;
        await abortable(refreshAccount(), signal);
        connectedAt = Date.now();
        if (!settled) {
          settled = true;
          first.resolve();
        }
        await socketClosed(socket, signal);
      } catch (err) {
        if (signal.aborted)
          break;
        ctx.log.warn("onebot forward connection failed", { err: errorMessage(err) });
        try {
          ws?.close();
        } catch {}
        if (!settled) {
          settled = true;
          first.reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }
      } finally {
        ws?.close();
        apiSocket = undefined;
        failPending("the OneBot connection closed");
      }
      if (signal.aborted)
        break;
      ctx.reportStatus({ state: "reconnecting", mode: "forward" });
      await sleep(retry.next(connectedAt, Date.now(), 30000), signal).catch(() => {
        return;
      });
    }
  }
  const adapter = {
    port,
    modPort,
    tools: createOneBotTools({ instanceId: ctx.instanceId, call, selfId: () => selfId, rememberGroup }),
    interactionPort: {
      async answerAction(actionId, textValue) {
        const target = actionTargets.get(actionId);
        if (!target || !textValue)
          return;
        const segments = target.chatType === "group" ? [{ type: "at", data: { qq: target.userId } }, { type: "text", data: { text: ` ${textValue}` } }] : [{ type: "text", data: { text: textValue } }];
        await sendSegments(target.chatId, segments).catch((err) => ctx.log.debug("onebot answer failed", { err: errorMessage(err) }));
      }
    },
    isRunning: () => running && (config.mode === "http" || apiSocket !== undefined),
    async start(sink) {
      ctx.signal.throwIfAborted();
      inbound.attach(sink);
      stopper = new AbortController;
      const signal = AbortSignal.any([stopper.signal, ctx.signal]);
      if (config.mode === "forward") {
        const first = Promise.withResolvers();
        loop = forwardLoop(signal, first);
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
      } else if (config.mode === "http") {
        await abortable(refreshAccount(), signal);
      } else {
        ctx.reportStatus({ state: "waiting", mode: "reverse", endpoint: ctx.wsPath });
      }
      running = true;
    },
    async stop() {
      running = false;
      stopper?.abort(new Error("instance stopped"));
      apiSocket?.close();
      await loop?.catch(() => {
        return;
      });
      loop = undefined;
      apiSocket = undefined;
      failPending("instance stopped");
      inbound.detach();
    },
    async handleWebhook(req) {
      if (config.mode !== "http" || !signatureSecret)
        return text("this instance does not take HTTP POST events", 404);
      if (req.method !== "POST")
        return text("method not allowed", 405);
      const raw = await req.text();
      if (!await verifyOneBotSignature(signatureSecret, raw, req.headers.get("x-signature") ?? ""))
        return text("invalid signature", 401);
      if (config.selfId && req.headers.get("x-self-id") && req.headers.get("x-self-id") !== config.selfId)
        return text("unexpected account", 403);
      try {
        await onFrame(raw, false, true);
        return new Response(null, { status: 204 });
      } catch (err) {
        ctx.log.warn("onebot HTTP event failed", { err: errorMessage(err) });
        return text("retry", 500);
      }
    },
    handleWebSocketUpgrade(req) {
      if (config.mode !== "reverse" || !accessToken)
        return null;
      const given = tokenOf(req);
      if (given === undefined || !safeEqual(given, accessToken))
        return null;
      const role = (req.headers.get("x-client-role") ?? "Universal").toLowerCase();
      if (!["universal", "api", "event"].includes(role))
        return null;
      const headerSelf = req.headers.get("x-self-id") ?? undefined;
      if (config.selfId && headerSelf && headerSelf !== config.selfId)
        return null;
      let connection;
      return {
        open(socket) {
          if (headerSelf && role !== "event" && selfId !== headerSelf) {
            groups.clear();
            selfId = headerSelf;
          }
          if (role !== "event") {
            const old = apiSocket;
            apiSocket = undefined;
            failPending("the OneBot connection was replaced");
            old?.close();
            connection = apiSocket = { send: (data) => socket.send(data), close: () => socket.close(1000, "replaced") };
            refreshAccount(connection).catch((err) => {
              if (apiSocket !== connection)
                return;
              ctx.log.warn("onebot reverse connection refused", { err: errorMessage(err) });
              ctx.reportStatus({ state: "error", mode: "reverse", error: errorMessage(err).slice(0, 200) });
              socket.close(4003, "account mismatch");
            });
          }
        },
        message(_socket, data) {
          if (role !== "event" && apiSocket !== connection)
            return;
          onFrame(typeof data === "string" ? data : new TextDecoder().decode(data), role !== "event");
        },
        close() {
          if (connection && apiSocket === connection) {
            apiSocket = undefined;
            failPending("the OneBot connection closed");
            ctx.reportStatus({ state: "waiting", mode: "reverse", endpoint: ctx.wsPath });
          }
        }
      };
    }
  };
  return adapter;
}
var oneBotDriver = defineChannelDriver({
  platform: PLATFORM,
  name: "OneBot v11 (QQ)",
  description: "OneBot v11: forward or reverse WebSocket or HTTP POST, numbered replies for buttons, join verification, group moderation, media, reactions and native tools.",
  capabilities: CAPABILITIES,
  instanceConfigSchema: OneBotConfig,
  createInstance: (ctx) => createOneBotInstance(ctx)
});
var src_default = definePlugin({
  id: "channel-onebot",
  name: "OneBot v11 (QQ)",
  description: "Connect QQ bots through OneBot v11 (NapCat, Lagrange, LLOneBot, go-cqhttp): WebSocket or HTTP, numbered replies, join verification, moderation, media, reactions and QQ-native tools.",
  names: { "zh-CN": "QQ \u901A\u9053\uFF08OneBot v11\uFF09" },
  descriptions: { "zh-CN": "\u901A\u8FC7\u6B63\u5411\u6216\u53CD\u5411 WebSocket\u3001HTTP \u63A5\u5165 OneBot v11 \u673A\u5668\u4EBA\uFF0C\u652F\u6301\u6570\u5B57\u9009\u9879\u56DE\u590D\u3001\u5165\u7FA4\u9A8C\u8BC1\u3001\u7FA4\u7BA1\u7406\u548C\u56FE\u7247\u6536\u53D1\u3002" },
  version: "2.1.2",
  risk: "elevated",
  category: "channel",
  permissions: {
    channel: [PLATFORM],
    network: ["*"],
    secrets: ["onebot_access_token", "onebot_secret"],
    storage: ["plugin"],
    tools: [...ONEBOT_TOOL_NAMES]
  },
  setup(api) {
    api.channel(oneBotDriver);
  }
});
export {
  CAPABILITIES,
  MAX_FILE_BYTES,
  MAX_MESSAGE,
  ONEBOT_TOOL_NAMES,
  OneBotConfig,
  OneBotError,
  PLATFORM,
  createOneBotInstance,
  src_default as default,
  oneBotDriver,
  qqEmojiId,
  renderOptions,
  tokenOf,
  verifyOneBotSignature
};
