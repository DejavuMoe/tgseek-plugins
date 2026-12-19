// @bun
// plugins/channel-slack/src/index.ts
import {
  ChannelFormatError,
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

class DraftPreviews {
  minIntervalMs;
  onOrphan;
  orphanAfterMs;
  previews = new Map;
  timers = new Map;
  constructor(minIntervalMs, onOrphan, orphanAfterMs = 120000) {
    this.minIntervalMs = minIntervalMs;
    this.onOrphan = onOrphan;
    this.orphanAfterMs = orphanAfterMs;
  }
  static key(chatId, threadId) {
    return `${chatId}\x00${threadId ?? ""}`;
  }
  get(chatId, threadId) {
    return this.previews.get(DraftPreviews.key(chatId, threadId));
  }
  async update(chatId, threadId, draftId, body, signal, edit, onError) {
    const preview = this.get(chatId, threadId);
    if (!preview || preview.draftId !== draftId)
      return false;
    while (preview.editing)
      await preview.editing.catch(() => {
        return;
      });
    if (signal?.aborted || this.get(chatId, threadId) !== preview)
      return true;
    preview.cancelPending?.();
    if (preview.lastText === body)
      return true;
    const flush = async () => {
      preview.cancelPending?.();
      preview.lastEditAt = Date.now();
      this.touch(chatId, threadId);
      preview.editing = edit(preview.messageId);
      try {
        await preview.editing;
        preview.lastText = body;
      } finally {
        delete preview.editing;
      }
    };
    const delay = preview.lastEditAt + this.minIntervalMs - Date.now();
    if (delay <= 0) {
      await flush();
    } else {
      const timer = setTimeout(() => void flush().catch(onError), delay);
      const cancel = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        delete preview.cancelPending;
      };
      preview.cancelPending = cancel;
      signal?.addEventListener("abort", cancel, { once: true });
    }
    return true;
  }
  put(chatId, threadId, preview) {
    const key = DraftPreviews.key(chatId, threadId);
    const old = this.previews.get(key);
    old?.cancelPending?.();
    if (old && old.messageId !== preview.messageId)
      this.onOrphan(chatId, old).catch(() => {
        return;
      });
    this.previews.set(key, preview);
    this.arm(key, chatId);
  }
  touch(chatId, threadId) {
    const key = DraftPreviews.key(chatId, threadId);
    if (this.previews.has(key))
      this.arm(key, chatId);
  }
  async take(chatId, threadId, finalText, draftId) {
    const key = DraftPreviews.key(chatId, threadId);
    const preview = this.previews.get(key);
    if (!preview || !adoptsPreview(preview, finalText, draftId))
      return;
    this.previews.delete(key);
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
    preview.cancelPending?.();
    await preview.editing?.catch(() => {
      return;
    });
    return preview;
  }
  clear() {
    for (const timer of this.timers.values())
      clearTimeout(timer);
    this.timers.clear();
    for (const preview of this.previews.values())
      preview.cancelPending?.();
    this.previews.clear();
  }
  arm(key, chatId) {
    clearTimeout(this.timers.get(key));
    const timer = setTimeout(() => {
      const preview = this.previews.get(key);
      this.previews.delete(key);
      this.timers.delete(key);
      preview?.cancelPending?.();
      if (preview)
        this.onOrphan(chatId, preview).catch(() => {
          return;
        });
    }, this.orphanAfterMs);
    timer.unref?.();
    this.timers.set(key, timer);
  }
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
var escapeSlack = (value) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function toSlackMrkdwn(md) {
  return splitCode(md).map(({ code, text }) => {
    if (code) {
      return escapeSlack(text.replace(/^```[A-Za-z0-9_+-]*\n/, "```\n"));
    }
    const links = [];
    let prose = text.replace(/\[([^\]\n]+)\]\(([^()\s]+)\)/g, (_m, label, url) => {
      links.push(`<${url.replace(/[|>]/g, encodeURIComponent)}|${escapeSlack(label.replace(/\\([[\]])/g, "$1")).replace(/\|/g, "\xA6")}>`);
      return `\x00${links.length - 1}\x00`;
    });
    prose = escapeSlack(prose).replace(/^&gt; ?/gm, "> ").replace(/\*\*([^*\n]+?)\*\*/g, "\x01$1\x01").replace(/~~([^~\n]+?)~~/g, "~$1~").replace(/\|\|([^|\n]+?)\|\|/g, "$1").replace(/\u0001/g, "*");
    return prose.replace(/\u0000(\d+)\u0000/g, (_m, i) => links[Number(i)] ?? "");
  }).join("");
}
function slackPlain(text) {
  return escapeSlack(text);
}

// plugins/channel-slack/src/api.ts
var SLACK_API = "https://slack.com/api";

class SlackApiError extends Error {
  method;
  error;
  status;
  name = "SlackApiError";
  constructor(method, error, status = 200) {
    super(`Slack ${method} failed: ${error}`);
    this.method = method;
    this.error = error;
    this.status = status;
  }
}

class SlackApi {
  http;
  token;
  base;
  constructor(http, token, base = SLACK_API) {
    this.http = http;
    this.token = token;
    this.base = base;
  }
  async call(method, params = {}, signal) {
    const form = new URLSearchParams;
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null)
        continue;
      form.set(key, typeof value === "object" ? JSON.stringify(value) : String(value));
    }
    for (let attempt = 0;; attempt++) {
      let res;
      try {
        res = await this.http.fetch(`${this.base}/${method}`, {
          method: "POST",
          headers: { authorization: `Bearer ${this.token}`, "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
          body: form.toString(),
          signal: AbortSignal.any([AbortSignal.timeout(30000), ...signal ? [signal] : []])
        });
      } catch (err) {
        if (signal?.aborted)
          throw err;
        throw new SlackApiError(method, `network error: ${errorMessage(err)}`, 0);
      }
      if (res.status === 429 && attempt < 3) {
        const wait = Number(res.headers.get("retry-after") ?? "1");
        if (wait <= 30) {
          await sleep(wait * 1000 + 100, signal);
          continue;
        }
      }
      let body;
      try {
        body = await res.json();
      } catch {
        throw new SlackApiError(method, `invalid response (HTTP ${res.status})`, res.status);
      }
      if (!body.ok)
        throw new SlackApiError(method, body.error ?? `HTTP ${res.status}`, res.status);
      return body;
    }
  }
  async upload(url, bytes, signal) {
    const res = await this.http.fetch(url, { method: "POST", body: bytes, signal: AbortSignal.any([AbortSignal.timeout(30000), ...signal ? [signal] : []]), headers: { "content-type": "application/octet-stream" } });
    if (!res.ok)
      throw new SlackApiError("upload", `HTTP ${res.status}`, res.status);
  }
  download(url, signal) {
    return this.http.fetch(url, { headers: { authorization: `Bearer ${this.token}` }, signal: AbortSignal.any([AbortSignal.timeout(30000), ...signal ? [signal] : []]) });
  }
}
function userDisplayName(user, fallback) {
  return user?.profile?.display_name || user?.profile?.real_name || user?.real_name || user?.name || fallback;
}

// plugins/channel-slack/src/tools.ts
import { defineChannelTool, PluginToolError, z } from "@tgseek/sdk";
var SLACK_TOOL_NAMES = ["slack_set_channel_info"];
function createSlackTools(deps) {
  function ownInstance(ctx) {
    if (ctx.chat.instanceId !== deps.instanceId)
      throw new PluginToolError("This tool only works in conversations of the Slack app it belongs to.");
  }
  async function call(method, params, signal) {
    try {
      await deps.api.call(method, params, signal);
    } catch (err) {
      if (err instanceof SlackApiError)
        throw new PluginToolError(`Slack refused ${method}: ${err.error}`);
      throw err;
    }
  }
  const setChannelInfo = defineChannelTool({
    name: "slack_set_channel_info",
    description: "Set the topic and/or the purpose (description) of the current Slack channel. An empty string clears the field.",
    schema: z.object({
      topic: z.string().trim().max(250).optional().describe("New channel topic"),
      purpose: z.string().trim().max(250).optional().describe("New channel purpose / description")
    }),
    anyOf: ["mod"],
    scopes: ["chat"],
    async execute(args, ctx) {
      ownInstance(ctx);
      if (args.topic === undefined && args.purpose === undefined)
        throw new PluginToolError("Provide at least topic or purpose.");
      const channel = ctx.chat.chatId;
      if (!/^[CG][A-Z0-9]+$/.test(channel))
        throw new PluginToolError("Only the topic and purpose of a channel can be changed.");
      if (args.topic !== undefined)
        await call("conversations.setTopic", { channel, topic: args.topic }, ctx.signal);
      if (args.purpose !== undefined)
        await call("conversations.setPurpose", { channel, purpose: args.purpose }, ctx.signal);
      deps.forgetConversation(channel);
      return { ok: true, ...args.topic !== undefined ? { topic: args.topic } : {}, ...args.purpose !== undefined ? { purpose: args.purpose } : {} };
    }
  });
  return [setChannelInfo];
}

// plugins/channel-slack/src/index.ts
var PLATFORM = "slack";
var MAX_MESSAGE = 3000;
var THREAD_STATUS = {
  typing: "is typing\u2026",
  record_voice: "is recording\u2026",
  upload_photo: "is uploading a photo\u2026",
  upload_audio: "is uploading audio\u2026",
  upload_video: "is uploading a video\u2026",
  upload_document: "is uploading a file\u2026"
};
var STATUS_BACKOFF_MS = 10 * 60000;
var STATUS_THREAD_CACHE_SIZE = 256;
var MAX_IMAGE_BYTES = 20 * 1024 * 1024;
var MAX_FILE_BYTES = 20 * 1024 * 1024;
var DRAFT_INTERVAL_MS = 1200;
var SIGNATURE_WINDOW_SEC = 300;
var SlackConfig = z2.object({
  botTokenSecret: z2.string().min(1).max(64).describe("Vault secret (kind slack_bot_token) with the xoxb- bot token"),
  mode: z2.enum(["socket", "events"]).default("socket").describe("socket: Socket Mode WebSocket; events: Events API + Interactivity request URLs"),
  appTokenSecret: z2.string().min(1).max(64).optional().describe("Vault secret (kind slack_app_token) with the xapp- token (Socket Mode)"),
  signingSecret: z2.string().min(1).max(64).optional().describe("Vault secret (kind slack_signing_secret) to verify request URLs (events mode)"),
  streaming: z2.boolean().default(true).describe("Stream replies by updating a preview message")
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
async function verifySlackSignature(secret, timestamp, body, signature, nowSec = Math.floor(Date.now() / 1000)) {
  if (!/^\d{1,12}$/.test(timestamp) || Math.abs(nowSec - Number(timestamp)) > SIGNATURE_WINDOW_SEC)
    return false;
  const expected = `v0=${await hmacHex("SHA-256", secret, `v0:${timestamp}:${body}`)}`;
  return safeEqual(expected, signature);
}
function decodeSlackText(raw, userName) {
  return raw.replace(/<@([UW][A-Z0-9]+)(?:\|([^>]+))?>/g, (_m, id, label) => `@${label ?? userName(id) ?? id}`).replace(/<#([CG][A-Z0-9]+)(?:\|([^>]*))?>/g, (_m, id, label) => `#${label || id}`).replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, "@$1").replace(/<!subteam\^[A-Z0-9]+(?:\|([^>]+))?>/g, (_m, label) => label ?? "@group").replace(/<((?:https?|mailto):[^|>]+)\|([^>]+)>/g, "$2 ($1)").replace(/<((?:https?|mailto):[^>]+)>/g, "$1").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}
function* slackLinks(raw) {
  for (const match of raw.matchAll(/<(https?:\/\/[^\s<>|]+)(?:\|[^<>]*)?>/gi)) {
    yield match[1].replace(/&amp;/g, "&");
  }
}
function textAfterMention(raw, selfId, userName) {
  const lead = selfId ? /^<@([UW][A-Z0-9]+)(?:\|[^>]+)?>/.exec(raw) : null;
  return lead && lead[1] === selfId ? decodeSlackText(raw.slice(lead[0].length), userName).trimStart() : undefined;
}
var SLACK_EMOJI = {
  "\uD83D\uDC4D": "+1",
  "\uD83D\uDC4E": "-1",
  "\u2764\uFE0F": "heart",
  "\u2764": "heart",
  "\uD83D\uDD25": "fire",
  "\uD83D\uDC4F": "clap",
  "\uD83D\uDE02": "joy",
  "\uD83E\uDD23": "rolling_on_the_floor_laughing",
  "\uD83D\uDE04": "smile",
  "\uD83D\uDE0A": "blush",
  "\uD83C\uDF89": "tada",
  "\uD83D\uDC4C": "ok_hand",
  "\uD83D\uDE4F": "pray",
  "\uD83D\uDCAA": "muscle",
  "\u2705": "white_check_mark",
  "\u274C": "x",
  "\uD83E\uDD14": "thinking_face",
  "\uD83D\uDE2D": "sob",
  "\uD83D\uDE22": "cry",
  "\uD83D\uDE2E": "open_mouth",
  "\uD83D\uDE31": "scream",
  "\uD83D\uDCAF": "100",
  "\uD83D\uDC40": "eyes",
  "\uD83D\uDE80": "rocket",
  "\uD83D\uDE21": "rage",
  "\uD83D\uDE18": "kissing_heart",
  "\uD83D\uDE09": "wink",
  "\u2615": "coffee",
  "\uD83C\uDFC6": "trophy",
  "\uD83D\uDC4B": "wave",
  "\uD83E\uDD1D": "handshake",
  "\uD83D\uDE4C": "raised_hands",
  "\uD83D\uDE05": "sweat_smile",
  "\uD83D\uDCA9": "hankey",
  "\uD83D\uDC94": "broken_heart",
  "\uD83C\uDF39": "rose",
  "\uD83C\uDF7A": "beer",
  "\uD83C\uDF82": "birthday",
  "\uD83C\uDF81": "gift",
  "\u2B50": "star",
  "\u2728": "sparkles",
  "\uD83D\uDE0E": "sunglasses",
  "\uD83E\uDD17": "hugging_face",
  "\uD83D\uDE34": "sleeping",
  "\uD83D\uDC80": "skull",
  "\uD83E\uDEE1": "saluting_face",
  "\uD83D\uDE10": "neutral_face"
};
function slackReactionName(emoji) {
  const mapped = SLACK_EMOJI[emoji] ?? SLACK_EMOJI[emoji.replace(/\uFE0F/g, "")];
  if (mapped)
    return mapped;
  const name = /^:?([a-z0-9_+'-]{1,100}):?$/.exec(emoji)?.[1];
  if (name)
    return name;
  throw new Error(`Slack has no reaction name for ${emoji}; pass a Slack emoji name such as :thumbsup:`);
}
function slackReactionBase(name) {
  return name.replace(/::skin-tone-\d+$/, "");
}
function fileKind(file) {
  const type = file.mimetype ?? "";
  if (file.subtype === "slack_audio")
    return "voice";
  if (type === "image/gif")
    return "animation";
  if (type.startsWith("audio/"))
    return "audio";
  if (type.startsWith("video/"))
    return "video";
  return "document";
}
var isUserId = (id) => /^[UW][A-Z0-9]{2,}$/.test(id);
var isDmChannel = (id) => id.startsWith("D");
function createSlackInstance(ctx, deps = {}) {
  const config = ctx.config;
  if (config.mode === "socket" && !config.appTokenSecret)
    throw new Error("Socket Mode needs appTokenSecret (an xapp- app-level token with connections:write)");
  if (config.mode === "events" && !config.signingSecret)
    throw new Error("events mode needs signingSecret to verify Slack requests");
  const api = new SlackApi(ctx.http, ctx.secrets.resolve(config.botTokenSecret));
  const appApi = config.appTokenSecret ? new SlackApi(ctx.http, ctx.secrets.resolve(config.appTokenSecret)) : undefined;
  const signingSecret = config.signingSecret ? ctx.secrets.resolve(config.signingSecret) : undefined;
  const inbound = new Inbound(ctx);
  const users = new TtlMap(3600000, 5000);
  const conversations = new TtlMap(3600000, 5000);
  const dmChannels = new TtlMap(24 * 60 * 60000, 1e4);
  const unavailableStatusThreads = new TtlMap(STATUS_BACKOFF_MS, STATUS_THREAD_CACHE_SIZE);
  const activeStatuses = new TtlMap(STATUS_BACKOFF_MS, STATUS_THREAD_CACHE_SIZE);
  let statusUnavailableUntil = 0;
  const actions = new TtlMap(15 * 60000);
  const seenEvents = new TtlMap(30 * 60000, 20000);
  const softMuted = new TtlMap(24 * 60 * 60000, 20000);
  function isMuted(chatId, userId) {
    const key = `${chatId}:${userId}`;
    const until = softMuted.get(key);
    if (until === undefined || until <= Date.now()) {
      softMuted.delete(key);
      return false;
    }
    return true;
  }
  let me;
  let running = false;
  let stopper;
  let loop;
  let socket;
  const previews = new DraftPreviews(DRAFT_INTERVAL_MS, async (chatId, preview) => {
    await api.call("chat.delete", { channel: await channelFor(chatId), ts: preview.messageId }).catch(() => {
      return;
    });
  });
  async function user(id) {
    const cached = users.get(id);
    if (cached)
      return cached;
    try {
      const res = await api.call("users.info", { user: id });
      users.set(id, res.user);
      return res.user;
    } catch {
      return;
    }
  }
  async function conversation(id) {
    const cached = conversations.get(id);
    if (cached)
      return cached;
    try {
      const res = await api.call("conversations.info", { channel: id });
      conversations.set(id, res.channel);
      return res.channel;
    } catch {
      return;
    }
  }
  async function channelFor(chatId) {
    if (!isUserId(chatId))
      return chatId;
    const known = dmChannels.get(chatId);
    if (known)
      return known;
    const res = await api.call("conversations.open", { users: chatId });
    dmChannels.set(chatId, res.channel.id);
    return res.channel.id;
  }
  async function download(url, maxBytes, signal) {
    const res = await api.download(url, signal);
    if (!res.ok)
      throw new Error(`Slack file download failed (HTTP ${res.status})`);
    const type = res.headers.get("content-type") ?? "";
    if (type.startsWith("text/html"))
      throw new Error("Slack returned a sign-in page: add the files:read scope to the app");
    return readCapped(res, maxBytes);
  }
  const isImage = (file) => Boolean(file.mimetype?.startsWith("image/")) && file.mimetype !== "image/svg+xml" && file.mimetype !== "image/gif";
  function imageOf(file) {
    const url = file.url_private_download ?? file.url_private;
    if (!url || !isImage(file))
      return null;
    return {
      mime: file.mimetype,
      ...file.size ? { size: file.size } : {},
      load: (signal) => download(url, MAX_IMAGE_BYTES, signal)
    };
  }
  function attachmentOf(file) {
    const url = file.url_private_download ?? file.url_private;
    if (!url || isImage(file))
      return null;
    return {
      kind: fileKind(file),
      ...file.name ? { filename: file.name } : {},
      ...file.mimetype ? { mime: file.mimetype } : {},
      ...file.size ? { size: file.size } : {},
      ...file.duration_ms ? { durationSec: Math.round(file.duration_ms / 1000) } : {},
      async load(signal) {
        if (file.size !== undefined && file.size > MAX_FILE_BYTES)
          throw new Error(`file is larger than ${MAX_FILE_BYTES} bytes`);
        return download(url, MAX_FILE_BYTES, signal);
      }
    };
  }
  async function normalizeMessage(raw) {
    let event = raw;
    let edit = false;
    if (raw.subtype === "message_changed" && raw.message) {
      event = { ...raw.message, channel: raw.channel, ...raw.channel_type ? { channel_type: raw.channel_type } : {} };
      edit = true;
      if (event.text === raw.previous_message?.text)
        return null;
    }
    if (event.subtype && !["file_share", "thread_broadcast", "me_message"].includes(event.subtype))
      return null;
    if (!event.user || event.bot_id || event.user === me?.userId)
      return null;
    if (isMuted(event.channel, event.user))
      return null;
    const im = event.channel_type === "im" || isDmChannel(event.channel);
    if (im)
      dmChannels.set(event.user, event.channel);
    const author = await user(event.user);
    const files = event.files ?? [];
    const images = files.map(imageOf).filter((i) => i !== null);
    const attachments = files.map(attachmentOf).filter((a) => a !== null);
    const mentioned = [...new Set([...(event.text ?? "").matchAll(/<@([UW][A-Z0-9]+)>/g)].map((m) => m[1]))].filter((id) => id !== me?.userId).slice(0, 5);
    await Promise.all(mentioned.map((id) => user(id)));
    const nameOf = (id) => id === me?.userId ? me.name : users.get(id) ? userDisplayName(users.get(id), id) : undefined;
    const body = decodeSlackText(event.text ?? "", nameOf);
    const afterMention = textAfterMention(event.text ?? "", me?.userId, nameOf);
    const placeholder = files.length ? images.length === files.length ? "[\u56FE\u7247]" : `[\u6587\u4EF6 ${files.map((f) => f.name ?? f.id).join(", ")}]` : "";
    const textValue = body || placeholder;
    if (!textValue)
      return null;
    const conv = im ? undefined : await conversation(event.channel);
    const threadId = event.thread_ts && event.thread_ts !== event.ts ? event.thread_ts : undefined;
    return {
      instanceId: ctx.instanceId,
      platform: PLATFORM,
      chatId: im ? event.user : event.channel,
      chatType: im ? "private" : "group",
      chatTitle: im ? userDisplayName(author, event.user) : `#${conv?.name ?? event.channel}`,
      chatUsername: null,
      ...threadId ? { threadId } : {},
      messageId: event.ts,
      sender: { id: event.user, name: userDisplayName(author, event.user), ...author?.name ? { username: author.name } : {}, isBot: Boolean(author?.is_bot), kind: "user" },
      kind: body ? "text" : "media",
      text: textValue,
      ...inboundLinks(slackLinks(event.text ?? "")),
      mentionsSelf: [...(event.text ?? "").matchAll(/<@([UW][A-Z0-9]+)(?:\|[^>]+)?>/g)].some((m) => m[1] === me?.userId),
      ...afterMention !== undefined ? { textAfterMention: afterMention } : {},
      ...edit ? { isEdit: true } : {},
      ...images.length ? { images } : {},
      ...attachments.length ? { attachments } : {},
      timestampMs: Math.round(Number(edit && event.edited?.ts || event.ts) * 1000),
      raw
    };
  }
  async function onMember(event) {
    if (event.user === me?.userId) {
      const conv = await conversation(event.channel);
      await inbound.dispatch({ type: "member", event: {
        instanceId: ctx.instanceId,
        platform: PLATFORM,
        chatId: event.channel,
        chatType: "group",
        chatTitle: `#${conv?.name ?? event.channel}`,
        chatUsername: null,
        kind: event.type === "member_joined_channel" ? "self_added" : "self_removed",
        user: { id: event.user, name: me.name, isBot: true },
        timestampMs: Date.now()
      } });
      return;
    }
    if (event.type === "member_joined_channel" && isBanned(event.channel, event.user)) {
      await api.call("conversations.kick", { channel: event.channel, user: event.user }).catch((err) => ctx.log.warn("slack: banned member could not be removed", { err: errorMessage(err) }));
      return;
    }
    const [member, conv, inviter] = await Promise.all([user(event.user), conversation(event.channel), event.inviter ? user(event.inviter) : Promise.resolve(undefined)]);
    await inbound.dispatch({ type: "member", event: {
      instanceId: ctx.instanceId,
      platform: PLATFORM,
      chatId: event.channel,
      chatType: "group",
      chatTitle: `#${conv?.name ?? event.channel}`,
      chatUsername: null,
      kind: event.type === "member_joined_channel" ? "joined" : "left",
      user: { id: event.user, name: userDisplayName(member, event.user), ...member?.name ? { username: member.name } : {}, isBot: Boolean(member?.is_bot) },
      ...event.inviter && event.inviter !== event.user ? { actor: { id: event.inviter, name: userDisplayName(inviter, event.inviter), isBot: Boolean(inviter?.is_bot) } } : {},
      timestampMs: Date.now()
    } });
  }
  async function onReaction(event) {
    const item = event.item;
    if (item?.type !== "message" || !item.channel || !item.ts || !event.user || !event.reaction || event.user === me?.userId)
      return;
    const emoji = reactionList([slackReactionBase(event.reaction)]);
    if (!emoji.length)
      return;
    const im = item.channel_type === "im" || isDmChannel(item.channel);
    if (im)
      dmChannels.set(event.user, item.channel);
    const author = await user(event.user);
    const added = event.type === "reaction_added";
    await inbound.dispatch({ type: "reaction", reaction: {
      instanceId: ctx.instanceId,
      platform: PLATFORM,
      chatId: im ? event.user : item.channel,
      chatType: im ? "private" : "group",
      messageId: item.ts,
      user: { id: event.user, name: userDisplayName(author, event.user), ...author?.name ? { username: author.name } : {}, isBot: Boolean(author?.is_bot), kind: "user" },
      added: added ? emoji : [],
      removed: added ? [] : emoji,
      timestampMs: Math.round(Number(event.event_ts) * 1000) || Date.now()
    } });
  }
  async function onEventCallback(body) {
    const claimed = [];
    try {
      if (body.event_id) {
        if (seenEvents.has(body.event_id))
          return;
        seenEvents.set(body.event_id, true);
        claimed.push(body.event_id);
      }
      const event = body.event;
      if (event.type === "message" || event.type === "app_mention") {
        const msg = event;
        const key = `${msg.channel}:${msg.ts}:${msg.subtype ?? ""}`;
        if (seenEvents.has(key))
          return;
        seenEvents.set(key, true);
        claimed.push(key);
        const message = await normalizeMessage(msg);
        if (message)
          await inbound.dispatch({ type: "message", message });
      } else if (event.type === "member_joined_channel" || event.type === "member_left_channel") {
        await onMember(event);
      } else if (event.type === "reaction_added" || event.type === "reaction_removed") {
        await onReaction(event);
      }
    } catch (err) {
      for (const key of claimed)
        seenEvents.delete(key);
      throw err;
    }
  }
  async function onBlockActions(payload) {
    const action = payload.actions?.[0];
    const channel = payload.channel?.id ?? payload.container?.channel_id;
    if (!action?.value || !channel)
      return;
    const im = isDmChannel(channel);
    if (im)
      dmChannels.set(payload.user.id, channel);
    const actionId = payload.trigger_id ?? `${channel}:${action.action_ts ?? Date.now()}`;
    const threadTs = payload.container?.thread_ts ?? payload.message?.thread_ts;
    actions.set(actionId, { channel, user: payload.user.id, ...threadTs ? { threadTs } : {} });
    const messageTs = payload.container?.message_ts ?? payload.message?.ts;
    await inbound.dispatch({ type: "action", action: {
      instanceId: ctx.instanceId,
      platform: PLATFORM,
      chatId: im ? payload.user.id : channel,
      chatType: im ? "private" : "group",
      actionId,
      data: action.value,
      ...messageTs ? { messageId: messageTs } : {},
      user: { id: payload.user.id, name: payload.user.name ?? payload.user.username ?? payload.user.id, ...payload.user.username ? { username: payload.user.username } : {}, isBot: false },
      timestampMs: Date.now()
    } });
  }
  function isBanned(channel, userId) {
    const until = ctx.storage.get(`ban:${channel}:${userId}`);
    if (until === undefined)
      return false;
    if (until !== 0 && until < Date.now()) {
      ctx.storage.delete(`ban:${channel}:${userId}`);
      return false;
    }
    return true;
  }
  function blocks(textValue, buttons) {
    if (!buttons?.length)
      return;
    const out = [{ type: "section", text: { type: "mrkdwn", text: textValue || " " } }];
    buttons.forEach((row, r) => {
      const elements = row.slice(0, 25).flatMap((b, i) => {
        const label = { type: "plain_text", text: b.text.slice(0, 75) || "\u2026", emoji: true };
        if (b.url)
          return [{ type: "button", text: label, url: b.url, action_id: `tgseek_url_${r}_${i}` }];
        if (b.data !== undefined)
          return [{ type: "button", text: label, value: b.data.slice(0, 2000), action_id: `tgseek_${r}_${i}` }];
        return [];
      });
      if (elements.length)
        out.push({ type: "actions", block_id: `tgseek_row_${r}`, elements });
    });
    return out;
  }
  async function uploadFile(chatId, file, caption, threadId) {
    const channel = await channelFor(chatId);
    const filename = uploadFilename(file.name);
    const target = await api.call("files.getUploadURLExternal", {
      filename,
      length: file.bytes.byteLength,
      ...file.altText ? { alt_txt: file.altText } : {}
    });
    await api.upload(target.upload_url, file.bytes);
    const done = await api.call("files.completeUploadExternal", {
      files: [{ id: target.file_id, title: file.title || filename }],
      channel_id: channel,
      ...caption ? { initial_comment: caption } : {},
      ...threadId ? { thread_ts: threadId } : {}
    });
    const shareTs = (f) => f?.shares?.public?.[channel]?.[0]?.ts ?? f?.shares?.private?.[channel]?.[0]?.ts;
    let ts = shareTs(done.files?.[0]);
    if (!ts)
      ts = shareTs((await api.call("files.info", { file: target.file_id }).catch(() => {
        return;
      }))?.file);
    return ts ?? target.file_id;
  }
  const reactions = new TtlMap(7 * 86400000, 20000);
  const render = (message) => message.format === "markdown" ? toSlackMrkdwn(message.text) : slackPlain(message.text);
  function rethrow(err, message) {
    if (err instanceof SlackApiError && message.format !== "plain" && /invalid_blocks|invalid_attachments/.test(err.error))
      throw new ChannelFormatError(err.error);
    throw err;
  }
  const statusKey = (channel, threadId) => `${channel}\x00${threadId}`;
  const statusError = (err) => err instanceof SlackApiError ? err.error : undefined;
  const instanceStatusErrors = new Set(["missing_scope", "not_allowed_token_type", "account_inactive"]);
  const threadStatusErrors = new Set(["method_not_supported_for_channel_type", "not_allowed", "thread_not_found", "channel_not_found", "invalid_arguments"]);
  function rememberStatusFailure(channel, threadId, err) {
    const error = statusError(err);
    if (error && instanceStatusErrors.has(error))
      statusUnavailableUntil = Date.now() + STATUS_BACKOFF_MS;
    else if (error && threadStatusErrors.has(error))
      unavailableStatusThreads.set(statusKey(channel, threadId), true);
  }
  async function clearThreadStatus(channel, threadId) {
    const key = statusKey(channel, threadId);
    if (!activeStatuses.has(key))
      return;
    activeStatuses.delete(key);
    if (statusUnavailableUntil > Date.now())
      return;
    try {
      await api.call("assistant.threads.setStatus", { channel_id: channel, thread_ts: threadId, status: "" }, AbortSignal.timeout(3000));
    } catch (err) {
      rememberStatusFailure(channel, threadId, err);
    }
  }
  async function clearChannelStatuses(channel) {
    for (const [key] of activeStatuses.entries()) {
      if (key.startsWith(`${channel}\x00`))
        await clearThreadStatus(channel, key.slice(channel.length + 1));
    }
  }
  async function sendChatAction(chatId, action, threadId) {
    if (!threadId || typeof action !== "string" || !Object.hasOwn(THREAD_STATUS, action))
      return;
    const channel = isUserId(chatId) ? dmChannels.get(chatId) : chatId;
    if (!channel)
      return;
    const key = statusKey(channel, threadId);
    if (statusUnavailableUntil > Date.now() || unavailableStatusThreads.has(key))
      return;
    try {
      await api.call("assistant.threads.setStatus", {
        channel_id: channel,
        thread_ts: threadId,
        status: THREAD_STATUS[action]
      }, AbortSignal.timeout(3000));
      activeStatuses.set(key, true);
    } catch (err) {
      rememberStatusFailure(channel, threadId, err);
    }
  }
  const port = {
    sendChatAction,
    sendTyping: (chatId, threadId) => sendChatAction(chatId, "typing", threadId),
    get identity() {
      return me ? { platform: PLATFORM, id: me.userId, name: me.name } : { platform: PLATFORM, id: ctx.instanceId, name: ctx.name };
    },
    async send(chatId, message, opts = {}) {
      const channel = await channelFor(chatId);
      const textValue = render(message);
      const blockList = blocks(textValue, opts.buttons);
      const preview = await previews.take(chatId, opts.threadId, textValue, opts.draftId);
      if (preview) {
        try {
          await api.call("chat.update", { channel, ts: preview.messageId, text: textValue, blocks: blockList ?? [] });
          if (opts.threadId)
            await clearThreadStatus(channel, opts.threadId);
          return preview.messageId;
        } catch (err) {
          ctx.log.debug("slack preview adoption failed", { err: errorMessage(err) });
          await api.call("chat.delete", { channel, ts: preview.messageId }).catch(() => {
            return;
          });
        }
      }
      try {
        const res = await api.call("chat.postMessage", {
          channel,
          text: textValue,
          ...blockList ? { blocks: blockList } : {},
          ...opts.threadId ? { thread_ts: opts.threadId } : {},
          unfurl_links: false,
          unfurl_media: false
        });
        if (opts.threadId)
          await clearThreadStatus(channel, opts.threadId);
        return res.ts;
      } catch (err) {
        rethrow(err, message);
      }
    },
    async edit(chatId, messageId, message, opts = {}) {
      const channel = await channelFor(chatId);
      const textValue = render(message);
      try {
        await api.call("chat.update", {
          channel,
          ts: messageId,
          text: textValue,
          ...opts.buttons !== undefined ? { blocks: blocks(textValue, opts.buttons) ?? [] } : {}
        });
        await clearChannelStatuses(channel);
      } catch (err) {
        rethrow(err, message);
      }
    },
    async deleteMessage(chatId, messageId) {
      try {
        await api.call("chat.delete", { channel: await channelFor(chatId), ts: messageId });
        return true;
      } catch (err) {
        ctx.log.debug("slack delete failed", { err: errorMessage(err) });
        return false;
      }
    },
    async sendDocument(chatId, file, caption, opts = {}) {
      const id = await uploadFile(chatId, file, caption, opts.threadId);
      if (opts.threadId)
        await clearThreadStatus(await channelFor(chatId), opts.threadId);
      return id;
    },
    async sendMedia(chatId, media, opts = {}) {
      const caption = media.caption?.trim();
      const id = await uploadFile(chatId, {
        name: media.filename,
        title: mediaLabel(media),
        bytes: media.bytes,
        ...media.kind === "photo" && caption ? { altText: caption.slice(0, 1000).toWellFormed() } : {}
      }, caption && slackPlain(caption).slice(0, MAX_MESSAGE).toWellFormed(), opts.threadId);
      if (opts.threadId)
        await clearThreadStatus(await channelFor(chatId), opts.threadId);
      return id;
    },
    async react(chatId, messageId, emoji) {
      const channel = await channelFor(chatId);
      const name = emoji?.trim() ? slackReactionName(emoji.trim()) : null;
      const key = `${channel}:${messageId}`;
      const previous = reactions.get(key);
      if (name && previous === name)
        return;
      let stale = previous ? [previous] : [];
      if (!previous && !name && me) {
        const res = await api.call("reactions.get", { channel, timestamp: messageId, full: true });
        stale = (res.message?.reactions ?? []).filter((r) => r.users?.includes(me.userId)).map((r) => r.name);
      }
      for (const old of stale) {
        await api.call("reactions.remove", { channel, timestamp: messageId, name: old }).catch((err) => ctx.log.debug("slack reaction removal failed", { err: errorMessage(err) }));
      }
      if (name) {
        await api.call("reactions.add", { channel, timestamp: messageId, name }).catch((err) => {
          if (!(err instanceof SlackApiError && err.error === "already_reacted"))
            throw err;
        });
        reactions.set(key, name);
      } else {
        reactions.delete(key);
      }
    },
    messageLink(chat, messageId) {
      const channel = chat.chatType === "private" ? dmChannels.get(chat.chatId) : chat.chatId;
      return channel ? `https://slack.com/archives/${channel}/p${messageId.replace(".", "")}` : null;
    },
    directory: {
      async lookupChat(query) {
        const id = query.replace(/^#/, "");
        const conv = await conversation(id);
        if (!conv)
          return null;
        return { chatId: conv.is_im && conv.user ? conv.user : conv.id, chatType: conv.is_im ? "private" : "group", title: conv.name ? `#${conv.name}` : conv.id };
      },
      async getMember(chatId, userId) {
        const found = await user(userId);
        if (!found)
          return null;
        let status = found.deleted ? "left" : found.is_owner || found.is_primary_owner ? "owner" : found.is_admin ? "admin" : "member";
        if (status === "member" && isMuted(chatId, userId))
          status = "restricted";
        if (status === "member" && !isUserId(chatId) && isBanned(chatId, userId))
          status = "banned";
        return { id: userId, name: userDisplayName(found, userId), ...found.name ? { username: found.name } : {}, isBot: Boolean(found.is_bot), status };
      },
      async listAdministrators() {
        const out = [];
        let cursor;
        for (let page = 0;page < 20; page++) {
          const res = await api.call("users.list", { limit: 200, ...cursor ? { cursor } : {} });
          for (const member of res.members) {
            users.set(member.id, member);
            if (!member.deleted && (member.is_admin || member.is_owner || member.is_primary_owner)) {
              out.push({ id: member.id, name: userDisplayName(member, member.id), ...member.name ? { username: member.name } : {}, isBot: Boolean(member.is_bot), status: member.is_owner || member.is_primary_owner ? "owner" : "admin" });
            }
          }
          cursor = res.response_metadata?.next_cursor || undefined;
          if (!cursor)
            return out;
        }
        throw new Error("Slack administrator list is incomplete");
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
      await api.call("conversations.kick", { channel: chatId, user: userId }).catch((err) => {
        if (!(err instanceof SlackApiError && err.error === "not_in_channel"))
          throw err;
      });
      ctx.storage.set(`ban:${chatId}:${userId}`, opts.untilMs ?? 0);
    },
    async unban(chatId, userId) {
      ctx.storage.delete(`ban:${chatId}:${userId}`);
    },
    async kick(chatId, userId) {
      await api.call("conversations.kick", { channel: chatId, user: userId });
      softMuted.delete(`${chatId}:${userId}`);
    },
    async pin(chatId, messageId) {
      await api.call("pins.add", { channel: await channelFor(chatId), timestamp: messageId });
    },
    async unpin(chatId, messageId) {
      await api.call("pins.remove", { channel: await channelFor(chatId), timestamp: messageId });
    }
  };
  async function socketLoop(signal, first) {
    const retry = new ReconnectBackoff;
    let settled = false;
    while (!signal.aborted) {
      let connectedAt;
      try {
        const { url } = await appApi.call("apps.connections.open", {}, signal);
        signal.throwIfAborted();
        const ws = deps.connect ? deps.connect(url) : openSocket(url, {
          hosts: ["*.slack.com"],
          proxyMode: ctx.proxyMode,
          ws: ctx.ws
        });
        socket = ws;
        ws.addEventListener("message", (ev) => {
          if (socket === ws)
            onSocketMessage(ws, socketText(ev.data));
        });
        await socketOpened(ws, signal);
        connectedAt = Date.now();
        ctx.reportStatus({ state: "connected", transport: "socket", account: me?.name });
        if (!settled) {
          settled = true;
          first.resolve();
        }
        await socketClosed(ws, signal);
        socket = undefined;
      } catch (err) {
        if (signal.aborted)
          break;
        ctx.log.warn("slack socket mode connection failed", { err: errorMessage(err) });
        if (!settled) {
          settled = true;
          first.reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }
      }
      if (signal.aborted)
        break;
      ctx.reportStatus({ state: "reconnecting", transport: "socket" });
      await sleep(retry.next(connectedAt, Date.now(), 30000), signal).catch(() => {
        return;
      });
    }
  }
  async function onSocketMessage(ws, raw) {
    let envelope;
    try {
      envelope = JSON.parse(raw);
    } catch {
      return;
    }
    if (envelope.envelope_id)
      ws.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
    switch (envelope.type) {
      case "disconnect":
        ws.close(1000, envelope.reason ?? "disconnect");
        return;
      case "events_api":
        await onEventCallback(envelope.payload).catch((err) => ctx.log.warn("slack event failed", { err: errorMessage(err) }));
        return;
      case "interactive": {
        const payload = envelope.payload;
        if (payload?.type === "block_actions")
          await onBlockActions(payload).catch((err) => ctx.log.warn("slack action failed", { err: errorMessage(err) }));
        return;
      }
      default:
        return;
    }
  }
  const adapter = {
    port,
    modPort,
    tools: createSlackTools({ instanceId: ctx.instanceId, api, forgetConversation: (id) => conversations.delete(id) }),
    interactionPort: {
      async answerAction(actionId, textValue) {
        const action = actions.get(actionId);
        if (!action || !textValue)
          return;
        await api.call("chat.postEphemeral", { channel: action.channel, user: action.user, text: slackPlain(textValue), ...action.threadTs ? { thread_ts: action.threadTs } : {} });
      }
    },
    ...config.streaming ? {
      streamPort: {
        async sendDraft(chatId, draftId, message, opts = {}) {
          const body = `${render(message).slice(0, MAX_MESSAGE - 2)} \u258C`;
          if (await previews.update(chatId, opts.threadId, draftId, body, opts.signal, async (id) => api.call("chat.update", { channel: await channelFor(chatId), ts: id, text: body }, opts.signal), (err) => ctx.log.debug("slack preview update failed", { err: errorMessage(err) })))
            return true;
          const channel = await channelFor(chatId);
          const res = await api.call("chat.postMessage", {
            channel,
            text: body,
            unfurl_links: false,
            unfurl_media: false,
            ...opts.threadId ? { thread_ts: opts.threadId } : {}
          }, opts.signal);
          previews.put(chatId, opts.threadId, { messageId: res.ts, draftId, lastEditAt: Date.now(), lastText: body });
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
      const auth = await abortable(api.call("auth.test", {}, signal), signal);
      me = { userId: auth.user_id, ...auth.bot_id ? { botId: auth.bot_id } : {}, name: auth.user ?? "tgseek", ...auth.team ? { team: auth.team } : {} };
      signal.throwIfAborted();
      if (config.mode === "socket") {
        const first = Promise.withResolvers();
        loop = socketLoop(signal, first);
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
        ctx.reportStatus({ state: "connected", transport: "events", account: me.name });
      }
      running = true;
    },
    async stop() {
      running = false;
      previews.clear();
      dmChannels.clear();
      softMuted.clear();
      seenEvents.clear();
      stopper?.abort(new Error("instance stopped"));
      try {
        socket?.close(1000, "instance stopped");
      } catch {}
      await loop?.catch(() => {
        return;
      });
      loop = undefined;
      inbound.detach();
    },
    async handleWebhook(req) {
      if (config.mode !== "events" || !signingSecret)
        return text("this instance uses Socket Mode", 404);
      if (req.method !== "POST")
        return text("method not allowed", 405);
      const raw = await req.text();
      const ok = await verifySlackSignature(signingSecret, req.headers.get("x-slack-request-timestamp") ?? "", raw, req.headers.get("x-slack-signature") ?? "");
      if (!ok)
        return text("invalid signature", 401);
      const type = req.headers.get("content-type") ?? "";
      if (type.includes("application/x-www-form-urlencoded")) {
        const payloadText = new URLSearchParams(raw).get("payload");
        if (!payloadText)
          return text("missing payload", 400);
        let payload;
        try {
          payload = JSON.parse(payloadText);
        } catch {
          return text("invalid payload", 400);
        }
        if (payload.type === "block_actions")
          onBlockActions(payload).catch((err) => ctx.log.warn("slack action failed", { err: errorMessage(err) }));
        return new Response(null, { status: 200 });
      }
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return text("invalid JSON", 400);
      }
      if (body.type === "url_verification")
        return json({ challenge: body.challenge });
      if (body.type === "event_callback") {
        if (!running)
          return text("not ready", 503);
        onEventCallback(body).catch((err) => ctx.log.warn("slack event failed", { err: errorMessage(err) }));
      }
      return new Response(null, { status: 200 });
    }
  };
  return adapter;
}
var slackDriver = defineChannelDriver({
  platform: PLATFORM,
  name: "Slack",
  description: "Slack app: Socket Mode or Events API, streaming updates, Block Kit buttons, join verification, moderation, files, reactions, threads and native tools.",
  capabilities: CAPABILITIES,
  instanceConfigSchema: SlackConfig,
  createInstance: (ctx) => createSlackInstance(ctx)
});
var src_default = definePlugin({
  id: "channel-slack",
  name: "Slack",
  description: "Connect Slack apps to tgseek: Socket Mode or Events API, streaming updates, Slack AI assistant thread status via assistant.threads.setStatus when the bot has the optional assistant:write scope, Block Kit buttons, join verification, moderation, files, reactions and Slack-native tools.",
  names: { "zh-CN": "Slack \u901A\u9053" },
  descriptions: { "zh-CN": "\u901A\u8FC7 Socket Mode \u6216 Events API \u63A5\u5165 Slack \u5E94\u7528\uFF0C\u652F\u6301\u6D41\u5F0F\u56DE\u590D\uFF1B\u673A\u5668\u4EBA\u62E5\u6709\u53EF\u9009\u7684 assistant:write \u6743\u9650\u8303\u56F4\u65F6\uFF0C\u901A\u8FC7 assistant.threads.setStatus \u663E\u793A Slack AI \u52A9\u624B\u7EBF\u7A0B\u72B6\u6001\uFF1B\u652F\u6301 Block Kit \u6309\u94AE\u3001\u5165\u7FA4\u9A8C\u8BC1\u3001\u6587\u4EF6\u548C\u8BDD\u9898\u3002" },
  version: "2.2.5",
  risk: "elevated",
  category: "channel",
  permissions: {
    channel: [PLATFORM],
    network: ["slack.com", "*.slack.com"],
    secrets: ["slack_bot_token", "slack_app_token", "slack_signing_secret"],
    storage: ["plugin"],
    tools: [...SLACK_TOOL_NAMES]
  },
  setup(api) {
    api.channel(slackDriver);
  }
});
export {
  CAPABILITIES,
  MAX_FILE_BYTES,
  MAX_MESSAGE,
  PLATFORM,
  SLACK_EMOJI,
  SLACK_TOOL_NAMES,
  SlackConfig,
  createSlackInstance,
  decodeSlackText,
  src_default as default,
  slackDriver,
  slackReactionBase,
  slackReactionName,
  textAfterMention,
  verifySlackSignature
};
