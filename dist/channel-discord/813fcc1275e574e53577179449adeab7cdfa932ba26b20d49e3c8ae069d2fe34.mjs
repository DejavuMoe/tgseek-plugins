// @bun
// plugins/channel-discord/src/index.ts
import {
  CHAT_ACTIONS,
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
function fromHex(hex) {
  if (!/^(?:[0-9a-fA-F]{2})*$/.test(hex))
    return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0;i < out.length; i++)
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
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

// plugins/channel-discord/src/gateway.ts
var OP = { DISPATCH: 0, HEARTBEAT: 1, IDENTIFY: 2, RESUME: 6, RECONNECT: 7, INVALID_SESSION: 9, HELLO: 10, HEARTBEAT_ACK: 11 };
var FATAL_CLOSE = new Map([
  [4004, "authentication failed: check the bot token"],
  [4010, "invalid shard"],
  [4011, "sharding required: the bot is in too many guilds for one shard"],
  [4012, "invalid gateway API version"],
  [4013, "invalid intents"],
  [4014, "disallowed intents: enable the Server Members and Message Content intents in the Developer Portal, or turn them off in the instance settings"]
]);
var NO_RESUME = new Set([4007, 4009]);

class DiscordGateway {
  options;
  sessionId;
  resumeUrl;
  seq = null;
  socket;
  fatal;
  established = false;
  readyResolvers = [];
  constructor(options) {
    this.options = options;
  }
  async run(signal) {
    let failures = 0;
    while (!signal.aborted && !this.fatal) {
      try {
        const base = this.sessionId && this.resumeUrl ? this.resumeUrl : await this.options.resolveUrl();
        if (signal.aborted)
          return;
        const url = `${base.replace(/\/+$/, "")}/?v=10&encoding=json`;
        this.established = false;
        const code = await this.session(url, signal);
        if (signal.aborted)
          return;
        const fatal = FATAL_CLOSE.get(code);
        if (fatal) {
          this.fatal = fatal;
          this.options.onStatus({ state: "error", error: fatal, problems: [{ code: "gateway_fatal", message: fatal }], closeCode: code });
          for (const r of this.readyResolvers.splice(0))
            r.reject(new Error(fatal));
          return;
        }
        if (NO_RESUME.has(code))
          this.resetSession();
        if (this.established)
          failures = 0;
        failures = code === 1000 || code === 4000 ? 0 : failures + 1;
      } catch (err) {
        if (signal.aborted)
          return;
        failures++;
        this.options.log.warn("discord gateway connection failed", { err: errorMessage(err), failures });
        if (failures === 1)
          for (const r of this.readyResolvers.splice(0))
            r.reject(err instanceof Error ? err : new Error(String(err)));
      }
      this.options.onStatus({ state: "reconnecting", attempt: failures });
      await sleep(backoffMs(failures, 60000), signal).catch(() => {
        return;
      });
    }
  }
  ready() {
    return new Promise((resolve, reject) => this.readyResolvers.push({ resolve, reject }));
  }
  resetSession() {
    this.sessionId = undefined;
    this.resumeUrl = undefined;
    this.seq = null;
  }
  send(payload) {
    if (this.socket?.readyState === WebSocket.OPEN)
      this.socket.send(JSON.stringify(payload));
  }
  async session(url, outer) {
    const socket = this.options.connect ? this.options.connect(url) : openSocket(url, this.options.socket);
    this.socket = socket;
    const local = new AbortController;
    const signal = AbortSignal.any([outer, local.signal]);
    let heartbeat;
    let handshake = setTimeout(() => socket.close(4000, "HELLO timeout"), 20000);
    let hello = false;
    let acked = true;
    const beat = () => this.send({ op: OP.HEARTBEAT, d: this.seq });
    const stopBeat = () => {
      clearTimeout(heartbeat);
      clearInterval(heartbeat);
    };
    const onMessage = async (ev) => {
      if (signal.aborted)
        return;
      let payload;
      try {
        payload = JSON.parse(socketText(ev.data));
      } catch {
        return;
      }
      if (typeof payload.s === "number")
        this.seq = payload.s;
      switch (payload.op) {
        case OP.HELLO: {
          if (hello)
            return;
          hello = true;
          clearTimeout(handshake);
          handshake = setTimeout(() => socket.close(4000, "READY or RESUMED timeout"), 30000);
          const interval = Number(payload.d?.heartbeat_interval ?? 41250);
          heartbeat = setTimeout(() => {
            beat();
            heartbeat = setInterval(() => {
              if (!acked) {
                this.options.log.warn("discord heartbeat not acknowledged; reconnecting");
                socket.close(4000, "heartbeat timeout");
                return;
              }
              acked = false;
              beat();
            }, interval);
          }, Math.floor(interval * Math.random()));
          if (this.sessionId) {
            this.send({ op: OP.RESUME, d: { token: this.options.token, session_id: this.sessionId, seq: this.seq } });
          } else {
            this.send({
              op: OP.IDENTIFY,
              d: {
                token: this.options.token,
                intents: this.options.intents,
                properties: { os: "linux", browser: "tgseek", device: "tgseek" },
                shard: [0, 1]
              }
            });
          }
          break;
        }
        case OP.HEARTBEAT_ACK:
          acked = true;
          break;
        case OP.HEARTBEAT:
          beat();
          break;
        case OP.RECONNECT:
          socket.close(4000, "reconnect requested");
          break;
        case OP.INVALID_SESSION:
          if (!payload.d)
            this.resetSession();
          await sleep(1000 + Math.random() * 4000, signal).catch(() => {
            return;
          });
          socket.close(4000, "invalid session");
          break;
        case OP.DISPATCH: {
          const type = payload.t ?? "";
          if (type === "READY") {
            const d = payload.d;
            this.sessionId = d.session_id;
            this.resumeUrl = d.resume_gateway_url;
          }
          try {
            await this.options.onDispatch(type, payload.d);
          } catch (err) {
            this.options.log.warn("discord dispatch failed", { type, err: errorMessage(err) });
          }
          if (type === "READY" || type === "RESUMED") {
            if (signal.aborted)
              return;
            clearTimeout(handshake);
            this.established = true;
            this.options.onStatus({ state: "connected", transport: "gateway" });
            for (const r of this.readyResolvers.splice(0))
              r.resolve();
          }
          break;
        }
        default:
          break;
      }
    };
    socket.addEventListener("message", (ev) => void onMessage(ev));
    try {
      await socketOpened(socket, signal);
      return await socketClosed(socket, signal);
    } finally {
      clearTimeout(handshake);
      stopBeat();
      local.abort();
      this.socket = undefined;
    }
  }
  close() {
    try {
      this.socket?.close(1000, "instance stopped");
    } catch {}
  }
}

// plugins/channel-discord/src/rest.ts
var DISCORD_API = "https://discord.com/api/v10";
var USER_AGENT = "DiscordBot (https://github.com/DejavuMoe/tgseek-plugins, 2.1.0)";

class DiscordApiError extends Error {
  route;
  status;
  code;
  description;
  name = "DiscordApiError";
  constructor(route, status, code, description) {
    super(`Discord ${route} failed (${status}${code ? `/${code}` : ""}): ${description}`);
    this.route = route;
    this.status = status;
    this.code = code;
    this.description = description;
  }
}

class DiscordRest {
  http;
  token;
  base;
  constructor(http, token, base = DISCORD_API) {
    this.http = http;
    this.token = token;
    this.base = base;
  }
  async request(method, path, options = {}) {
    const route = `${method} ${path.replace(/\d{15,}/g, ":id")}`;
    for (let attempt = 0;; attempt++) {
      const headers = { "user-agent": USER_AGENT };
      if (!options.noAuth)
        headers.authorization = `Bot ${this.token}`;
      if (options.reason)
        headers["x-audit-log-reason"] = encodeURIComponent(options.reason.slice(0, 512));
      let body;
      if (options.form)
        body = options.form;
      else if (options.body !== undefined) {
        headers["content-type"] = "application/json";
        body = JSON.stringify(options.body);
      }
      let res;
      try {
        res = await this.http.fetch(`${this.base}${path}`, { method, headers, body, signal: AbortSignal.any([AbortSignal.timeout(30000), ...options.signal ? [options.signal] : []]) });
      } catch (err) {
        if (options.signal?.aborted)
          throw err;
        throw new DiscordApiError(route, 0, undefined, `network error: ${errorMessage(err)}`);
      }
      if (res.status === 204)
        return;
      const raw = await res.text().catch((err) => {
        if (res.status >= 400 && res.status < 500)
          throw new DiscordApiError(route, res.status, undefined, `HTTP ${res.status}`);
        throw err;
      });
      let data = null;
      try {
        data = raw ? JSON.parse(raw) : null;
      } catch {}
      if (res.status === 429 && attempt < 3) {
        const wait = Number(data?.retry_after ?? res.headers.get("retry-after") ?? 1);
        if (wait <= 15) {
          await sleep(Math.ceil(wait * 1000) + 50, options.signal);
          continue;
        }
      }
      if (!res.ok) {
        const err = data;
        throw new DiscordApiError(route, res.status, err?.code, err?.message ?? `HTTP ${res.status}`);
      }
      return data;
    }
  }
  get(path, options) {
    return this.request("GET", path, options);
  }
  post(path, body, options = {}) {
    return this.request("POST", path, { ...options, body });
  }
  patch(path, body, options = {}) {
    return this.request("PATCH", path, { ...options, body });
  }
  put(path, body, options = {}) {
    return this.request("PUT", path, { ...options, body });
  }
  delete(path, options) {
    return this.request("DELETE", path, options);
  }
}
var CHANNEL = {
  GUILD_TEXT: 0,
  DM: 1,
  GUILD_VOICE: 2,
  GROUP_DM: 3,
  GUILD_CATEGORY: 4,
  GUILD_ANNOUNCEMENT: 5,
  ANNOUNCEMENT_THREAD: 10,
  PUBLIC_THREAD: 11,
  PRIVATE_THREAD: 12,
  GUILD_FORUM: 15,
  GUILD_MEDIA: 16
};
var isThread = (type) => type === 10 || type === 11 || type === 12;
var PERM = {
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
  MODERATE_MEMBERS: 1n << 40n
};
var INTENT = {
  GUILDS: 1 << 0,
  GUILD_MEMBERS: 1 << 1,
  GUILD_MODERATION: 1 << 2,
  GUILD_MESSAGES: 1 << 9,
  GUILD_MESSAGE_REACTIONS: 1 << 10,
  DIRECT_MESSAGES: 1 << 12,
  DIRECT_MESSAGE_REACTIONS: 1 << 13,
  MESSAGE_CONTENT: 1 << 15
};

// plugins/channel-discord/src/normalize.ts
function displayName(user, nick) {
  return nick || user.global_name || user.username || user.id;
}
function senderOf(user, nick, webhook = false) {
  return { id: user.id, name: displayName(user, nick), username: user.username, isBot: Boolean(user.bot) || webhook, kind: webhook ? "chat" : "user" };
}
function placeOf(channelId, ctx, guildId) {
  const channel = ctx.channel(channelId);
  const thread = channel && isThread(channel.type) && channel.parent_id ? channel : undefined;
  const chatId = thread ? thread.parent_id : channelId;
  const parent = thread ? ctx.channel(chatId) : channel;
  const guild = guildId ?? channel?.guild_id;
  const guildName = guild ? ctx.guildName(guild) : undefined;
  const name = parent?.name ? `#${parent.name}` : `#${chatId}`;
  return {
    chatId,
    ...thread ? { threadId: thread.id } : {},
    chatType: "group",
    title: guildName ? `${guildName} ${name}` : name
  };
}
var IS_VOICE_MESSAGE = 1 << 13;
function kindOf(a, flags = 0) {
  const type = a.content_type ?? "";
  if (((a.flags ?? 0) & IS_VOICE_MESSAGE) !== 0 || (flags & IS_VOICE_MESSAGE) !== 0 && type.startsWith("audio/"))
    return "voice";
  if (type === "image/gif")
    return "animation";
  if (type.startsWith("audio/"))
    return "audio";
  if (type.startsWith("video/"))
    return "video";
  return "document";
}
function stickerUrl(sticker) {
  const format = sticker.format_type ?? 1;
  if (format === 3)
    return;
  return `https://media.discordapp.net/stickers/${sticker.id}.${format === 4 ? "gif" : "png"}`;
}
function attachmentsOf(atts, stickers, ctx, flags = 0) {
  const out = [];
  for (const a of atts ?? []) {
    if (isImage(a) && a.content_type !== "image/gif")
      continue;
    out.push(ctx.file(a.url, {
      kind: kindOf(a, flags),
      filename: a.filename,
      size: a.size,
      ...a.content_type ? { mime: a.content_type } : {},
      ...a.duration_secs !== undefined ? { durationSec: Math.round(a.duration_secs) } : {}
    }));
  }
  for (const sticker of stickers ?? []) {
    const url = stickerUrl(sticker);
    if (url)
      out.push(ctx.file(url, { kind: "sticker", filename: `${sticker.name}.${url.endsWith(".gif") ? "gif" : "png"}`, mime: url.endsWith(".gif") ? "image/gif" : "image/png" }));
  }
  return out;
}
var isImage = (a) => Boolean(a.content_type?.startsWith("image/")) && a.content_type !== "image/svg+xml";
function imageAttachments(atts) {
  return (atts ?? []).filter((a) => isImage(a) && a.content_type !== "image/gif");
}
function placeholder(msg) {
  const atts = msg.attachments ?? [];
  if (atts.length) {
    if (atts.every((a) => a.content_type?.startsWith("image/")))
      return "[\u56FE\u7247]";
    if (atts.length === 1 && kindOf(atts[0], msg.flags) === "voice")
      return "[\u8BED\u97F3]";
    return `[\u6587\u4EF6 ${atts.map((a) => a.filename).join(", ")}]`;
  }
  if (msg.sticker_items?.length)
    return `[\u8D34\u7EB8 ${msg.sticker_items[0].name}]`;
  return "";
}
function replyOf(msg, ctx) {
  const ref = msg.referenced_message;
  if (!ref || (msg.message_reference?.type ?? 0) !== 0)
    return;
  const images = imageAttachments(ref.attachments).map(ctx.image);
  const attachments = attachmentsOf(ref.attachments, ref.sticker_items, ctx, ref.flags);
  return {
    messageId: ref.id,
    sender: senderOf(ref.author, ref.member?.nick, Boolean(ref.webhook_id)),
    text: ref.content || placeholder(ref),
    fromSelf: ref.author.id === ctx.selfId,
    ...images.length ? { images } : {},
    ...attachments.length ? { attachments } : {}
  };
}
function textAfterMention(content, selfId) {
  const lead = selfId && content ? /^<@!?(\d+)>/.exec(content) : null;
  return lead && lead[1] === selfId ? content.slice(lead[0].length).trimStart() : undefined;
}
function* maskedLinks(content) {
  const text = content.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`/g, `
`);
  const link = /\[[^\[\]\r\n]+\]\((?:<(https?:\/\/[^\s<>]+)>|(https?:\/\/(?:[^\s<>()[\]]|\([^()\s<>]*\))+))\)/gi;
  for (const match of text.matchAll(link)) {
    yield match[1] ?? match[2];
  }
}
function normalizeMessage(msg, ctx, edit) {
  if (!msg.author || msg.author.id === ctx.selfId)
    return null;
  if (msg.type !== undefined && msg.type !== 0 && msg.type !== 19)
    return null;
  const forwarded = msg.message_reference?.type === 1 ? msg.message_snapshots?.[0]?.message : undefined;
  const content = msg.content || forwarded?.content || "";
  const atts = msg.attachments?.length ? msg.attachments : forwarded?.attachments ?? [];
  const flags = msg.attachments?.length ? msg.flags : forwarded?.flags;
  const text = content || placeholder({ flags, attachments: atts, sticker_items: msg.sticker_items });
  if (!text)
    return null;
  const dm = !msg.guild_id && ctx.channel(msg.channel_id)?.type !== 3;
  const place = dm ? { chatId: msg.author.id, chatType: "private", title: displayName(msg.author) } : placeOf(msg.channel_id, ctx, msg.guild_id);
  const images = imageAttachments(atts).map(ctx.image);
  const attachments = attachmentsOf(atts, msg.sticker_items, ctx, flags);
  const replyTo = replyOf(msg, ctx);
  const mentionsSelf = Boolean(ctx.selfId && (msg.mentions ?? []).some((u) => u.id === ctx.selfId));
  const afterMention = mentionsSelf ? textAfterMention(msg.content, ctx.selfId) : undefined;
  return {
    instanceId: ctx.instanceId,
    platform: "discord",
    chatId: place.chatId,
    chatType: place.chatType,
    chatTitle: place.title,
    chatUsername: null,
    ..."threadId" in place && place.threadId ? { threadId: place.threadId } : {},
    messageId: msg.id,
    sender: senderOf(msg.author, msg.member?.nick, Boolean(msg.webhook_id)),
    kind: content ? "text" : "media",
    text,
    ...inboundLinks(maskedLinks(content)),
    ...replyTo ? { replyTo } : {},
    ...forwarded ? { forwardedFrom: { kind: "chat", ...msg.message_reference?.channel_id ? { chatId: msg.message_reference.channel_id } : {} } } : {},
    mentionsSelf,
    ...afterMention !== undefined ? { textAfterMention: afterMention } : {},
    ...edit ? { isEdit: true } : {},
    ...images.length ? { images } : {},
    ...attachments.length ? { attachments } : {},
    timestampMs: Date.parse(edit && msg.edited_timestamp || msg.timestamp) || Date.now(),
    raw: msg
  };
}
function normalizeReaction(event, add, ctx) {
  const name = event.emoji?.name;
  if (!event.user_id || !event.channel_id || !event.message_id || event.user_id === ctx.selfId || !name)
    return null;
  const dm = !event.guild_id && ctx.channel(event.channel_id)?.type !== 3;
  const place = dm ? { chatId: event.user_id, chatType: "private" } : placeOf(event.channel_id, ctx, event.guild_id);
  const user = event.member?.user;
  const emoji = reactionList([name]);
  if (!emoji.length)
    return null;
  return {
    instanceId: ctx.instanceId,
    platform: "discord",
    chatId: place.chatId,
    chatType: place.chatType,
    messageId: event.message_id,
    user: user?.id === event.user_id ? senderOf(user, event.member?.nick) : { id: event.user_id, name: event.user_id, isBot: false, kind: "user" },
    added: add ? emoji : [],
    removed: add ? [] : emoji,
    timestampMs: Date.now()
  };
}
function normalizeInteraction(interaction, ctx) {
  if (interaction.type !== 3 || !interaction.data?.custom_id || !interaction.channel_id)
    return null;
  const user = interaction.member?.user ?? interaction.user;
  if (!user)
    return null;
  const dm = !interaction.guild_id;
  const place = dm ? { chatId: user.id, chatType: "private" } : placeOf(interaction.channel_id, ctx, interaction.guild_id);
  const custom = interaction.data.custom_id;
  return {
    instanceId: ctx.instanceId,
    platform: "discord",
    chatId: place.chatId,
    chatType: place.chatType,
    actionId: interaction.id,
    data: ctx.resolveData?.(custom) ?? custom,
    ...interaction.message ? { messageId: interaction.message.id } : {},
    user: senderOf(user, interaction.member?.nick),
    timestampMs: Date.now()
  };
}

// plugins/channel-discord/src/tools.ts
import { ChannelToolResult, defineChannelTool, PluginToolError, z } from "@tgseek/sdk";
var DISCORD_TOOL_NAMES = ["discord_manage_role", "discord_manage_thread", "discord_send_embed"];
var PRIVILEGED = PERM.ADMINISTRATOR | PERM.MANAGE_GUILD | PERM.MANAGE_ROLES | PERM.MANAGE_CHANNELS | PERM.MANAGE_WEBHOOKS | PERM.BAN_MEMBERS | PERM.KICK_MEMBERS | PERM.MODERATE_MEMBERS | PERM.MANAGE_MESSAGES | PERM.MANAGE_THREADS;
var snowflake = z.string().trim().regex(/^\d{15,22}$/, "a Discord id");
function parseColor(value) {
  if (value === undefined)
    return;
  if (typeof value === "number")
    return value;
  const hex = /^(?:#|0x)?([0-9a-f]{6})$/i.exec(value.trim())?.[1];
  if (!hex)
    throw new PluginToolError("color must be a hex color of the form #RRGGBB.");
  return Number.parseInt(hex, 16);
}
function createDiscordTools(deps) {
  const { rest } = deps;
  function ownInstance(ctx) {
    if (ctx.chat.instanceId !== deps.instanceId)
      throw new PluginToolError("This tool only works in conversations of the Discord bot it belongs to.");
  }
  async function call(label, work) {
    try {
      return await work();
    } catch (err) {
      if (err instanceof DiscordApiError)
        throw new PluginToolError(`Discord refused to ${label}: ${err.description}`);
      throw err;
    }
  }
  async function postText(targetScopeKey, label, send, data) {
    let sent;
    try {
      sent = await send();
      if (typeof sent?.id !== "string" || !sent.id)
        throw new Error("Missing Discord receipt");
    } catch (err) {
      if (err instanceof DiscordApiError && err.status >= 400 && err.status < 500) {
        throw new PluginToolError(`Discord refused to ${label}: ${err.description}`);
      }
      return new ChannelToolResult({ ok: false, uncertain: true, error: "Discord did not confirm delivery. Do not retry." }, { targetScopeKey, kind: "text", certainty: "uncertain" });
    }
    return new ChannelToolResult(data(sent), { targetScopeKey, kind: "text", certainty: "sent" });
  }
  async function threadOf(ctx, id) {
    const threadId = id ?? ctx.turn?.threadId;
    if (!threadId)
      throw new PluginToolError("Provide thread_id, or run the command inside the post / thread to act on.");
    const thread = await deps.resolveChannel(threadId);
    if (!thread || !isThread(thread.type) || thread.parent_id !== ctx.chat.chatId) {
      throw new PluginToolError("Only threads of the current channel can be acted on.");
    }
    return thread;
  }
  const manageThread = defineChannelTool({
    name: "discord_manage_thread",
    description: "Create, rename, archive or unarchive a thread in the current Discord channel. create: name (optional message_id starts the thread from that message; in a forum channel the first post uses initial_message). " + "Other actions use thread_id or the thread the request was sent in.",
    schema: z.object({
      action: z.enum(["create", "rename", "archive", "unarchive"]),
      name: z.string().trim().min(1).max(100).optional().describe("Thread name (create, rename)"),
      thread_id: snowflake.optional().describe("Thread to change; default: the thread of the request"),
      message_id: snowflake.optional().describe("create: start the thread from this message of the channel"),
      initial_message: z.string().trim().min(1).max(2000).optional().describe("create in a forum channel: text of the first post"),
      private: z.boolean().optional().describe("create: a private thread (text channels only)"),
      auto_archive_minutes: z.union([z.literal(60), z.literal(1440), z.literal(4320), z.literal(10080)]).optional().describe("Minutes of inactivity before archiving"),
      lock: z.boolean().optional().describe("archive: also lock the thread so only moderators can unarchive it")
    }),
    anyOf: ["mod"],
    scopes: ["chat"],
    async execute(args, ctx) {
      ownInstance(ctx);
      const chatId = ctx.chat.chatId;
      if (args.action === "create") {
        if (!args.name)
          throw new PluginToolError("Creating a thread requires name.");
        const parent = await deps.resolveChannel(chatId);
        if (!parent?.guild_id)
          throw new PluginToolError("Threads can only be created in a server channel.");
        const archive = args.auto_archive_minutes ? { auto_archive_duration: args.auto_archive_minutes } : {};
        const created = (thread) => ({ ok: true, action: "created", threadId: thread.id, name: thread.name ?? args.name });
        if (parent.type === CHANNEL.GUILD_FORUM || parent.type === CHANNEL.GUILD_MEDIA) {
          return postText(ctx.chat.scopeKey, "create the post", () => rest.post(`/channels/${chatId}/threads`, {
            name: args.name,
            ...archive,
            message: { content: args.initial_message ?? args.name, allowed_mentions: { parse: [] } }
          }, { reason: "tgseek: create thread" }), created);
        }
        let thread;
        if (args.message_id) {
          thread = await call("create the thread", () => rest.post(`/channels/${chatId}/messages/${args.message_id}/threads`, { name: args.name, ...archive }, { reason: "tgseek: create thread" }));
        } else {
          thread = await call("create the thread", () => rest.post(`/channels/${chatId}/threads`, {
            name: args.name,
            ...archive,
            type: args.private ? CHANNEL.PRIVATE_THREAD : CHANNEL.PUBLIC_THREAD
          }, { reason: "tgseek: create thread" }));
        }
        return created(thread);
      }
      const thread = await threadOf(ctx, args.thread_id);
      if (args.action === "rename") {
        if (!args.name)
          throw new PluginToolError("Renaming requires name.");
        await call("rename the thread", () => rest.patch(`/channels/${thread.id}`, { name: args.name }, { reason: "tgseek: rename thread" }));
        return { ok: true, action: "renamed", threadId: thread.id, name: args.name };
      }
      const archived = args.action === "archive";
      await call(archived ? "archive the thread" : "unarchive the thread", () => rest.patch(`/channels/${thread.id}`, {
        archived,
        ...archived && args.lock !== undefined ? { locked: args.lock } : {},
        ...!archived ? { locked: false } : {},
        ...args.auto_archive_minutes ? { auto_archive_duration: args.auto_archive_minutes } : {}
      }, { reason: `tgseek: ${args.action} thread` }));
      return { ok: true, action: archived ? "archived" : "unarchived", threadId: thread.id };
    }
  });
  const manageRole = defineChannelTool({
    name: "discord_manage_role",
    description: "Add a server role to a member, or remove it. role is a role id or exact role name; user_id defaults to the author of the replied-to message. " + "Roles with moderator or admin permissions can only be handed out by an owner.",
    schema: z.object({
      action: z.enum(["add", "remove"]),
      role: z.string().trim().min(1).max(100).describe("Role id or exact role name"),
      user_id: snowflake.optional().describe("Member; default: the author of the replied-to message"),
      reason: z.string().trim().max(200).optional().describe("Audit log reason")
    }),
    anyOf: ["mod"],
    scopes: ["chat"],
    async execute(args, ctx) {
      ownInstance(ctx);
      const userId = args.user_id ?? ctx.turn?.replyToUserId;
      if (!userId)
        throw new PluginToolError("Provide user_id, or reply to the member's message and ask again.");
      const guild = await call("read the server", () => deps.guildOf(ctx.chat.chatId));
      const roles = guild.roles ?? [];
      const wanted = args.role.replace(/^<@&(\d+)>$/, "$1");
      const role = roles.find((r) => r.id === wanted) ?? roles.filter((r) => r.name === wanted).at(0);
      if (!role)
        throw new PluginToolError(`This server has no role named "${args.role}".`);
      if (role.id === guild.id)
        throw new PluginToolError("@everyone cannot be added or removed.");
      if (role.managed)
        throw new PluginToolError("This role is managed by an integration (bot / subscription) and cannot be assigned manually.");
      if ((BigInt(role.permissions) & PRIVILEGED) !== 0n && !ctx.caller.isOwner) {
        throw new PluginToolError("This role has administrative permissions; only the bot owner can assign or remove it.");
      }
      const path = `/guilds/${guild.id}/members/${userId}/roles/${role.id}`;
      const reason = `tgseek: ${args.reason ?? `${args.action} role`}`;
      if (args.action === "add")
        await call("add the role", () => rest.put(path, undefined, { reason }));
      else
        await call("remove the role", () => rest.delete(path, { reason }));
      return { ok: true, action: args.action === "add" ? "added" : "removed", userId, roleId: role.id, role: role.name };
    }
  });
  const sendEmbed = defineChannelTool({
    name: "discord_send_embed",
    description: "Send a rich Discord embed to the current conversation: title, description (Markdown), color (#RRGGBB), url, up to 25 fields and a footer.",
    schema: z.object({
      title: z.string().trim().min(1).max(256).optional(),
      description: z.string().trim().min(1).max(4096).optional().describe("Markdown body"),
      color: z.union([z.string().trim().max(10), z.number().int().min(0).max(16777215)]).optional().describe("#RRGGBB"),
      url: z.url({ protocol: /^https?$/ }).max(2048).optional().describe("Link of the title"),
      fields: z.array(z.object({
        name: z.string().trim().min(1).max(256),
        value: z.string().trim().min(1).max(1024),
        inline: z.boolean().optional()
      })).max(25).optional(),
      footer: z.string().trim().min(1).max(2048).optional()
    }),
    anyOf: ["chat"],
    scopes: ["chat", "dm"],
    async execute(args, ctx) {
      ownInstance(ctx);
      if (!args.title && !args.description && !args.fields?.length)
        throw new PluginToolError("An embed needs at least one of title, description or fields.");
      const total = (args.title?.length ?? 0) + (args.description?.length ?? 0) + (args.footer?.length ?? 0) + (args.fields ?? []).reduce((n, f) => n + f.name.length + f.value.length, 0);
      if (total > 6000)
        throw new PluginToolError("The total text length of an embed cannot exceed 6000 characters.");
      const embed = {
        ...args.title ? { title: args.title } : {},
        ...args.description ? { description: args.description } : {},
        ...args.url ? { url: args.url } : {},
        ...args.color !== undefined ? { color: parseColor(args.color) } : {},
        ...args.fields?.length ? { fields: args.fields.map((f) => ({ name: f.name, value: f.value, inline: f.inline ?? false })) } : {},
        ...args.footer ? { footer: { text: args.footer } } : {}
      };
      const channelId = await call("send the embed", () => deps.targetChannel(ctx.chat.chatId, ctx.turn?.threadId));
      let targetScopeKey = ctx.chat.scopeKey;
      if (ctx.chat.type !== "dm" && channelId !== ctx.chat.chatId) {
        const channel = await call("resolve the target", () => deps.resolveChannel(channelId));
        const parentId = channel && isThread(channel.type) ? channel.parent_id : undefined;
        targetScopeKey = `${deps.instanceId}:chat:${parentId ?? channelId}`;
      }
      return postText(targetScopeKey, "send the embed", () => rest.post(`/channels/${channelId}/messages`, {
        embeds: [embed],
        allowed_mentions: { parse: [] }
      }), (sent) => {
        deps.remember(sent.id, channelId);
        return { ok: true, messageId: sent.id };
      });
    }
  });
  return [manageRole, manageThread, sendEmbed];
}

// plugins/channel-discord/src/index.ts
var PLATFORM = "discord";
var MAX_MESSAGE = 2000;
var MAX_IMAGE_BYTES = 25 * 1024 * 1024;
var MAX_FILE_BYTES = 20 * 1024 * 1024;
var POLL_MAX_ANSWERS = 10;
var POLL_MAX_ANSWER_CHARS = 55;
var POLL_MAX_HOURS = 768;
var DRAFT_INTERVAL_MS = 1000;
var MAX_TIMEOUT_MS = 28 * 86400000 - 60000;
var MAX_CUSTOM_ID = 100;
var SUPPRESS_EMBEDS = 1 << 2;
var SUPPRESS_NOTIFICATIONS = 1 << 12;
var EPHEMERAL = 1 << 6;
var IS_VOICE_MESSAGE2 = 1 << 13;
var VOICE_WAVEFORM = btoa(String.fromCharCode(...new Uint8Array(64).fill(32)));
function reactionPath(emoji) {
  const custom = /^<a?:([A-Za-z0-9_~-]{1,32}):(\d{15,22})>$/.exec(emoji) ?? /^([A-Za-z0-9_~-]{1,32}):(\d{15,22})$/.exec(emoji);
  return encodeURIComponent(custom ? `${custom[1]}:${custom[2]}` : emoji);
}
var snowflake2 = z2.string().regex(/^\d{15,22}$/, "a Discord id");
var DiscordConfig = z2.object({
  tokenSecret: z2.string().min(1).max(64).describe("Vault secret (kind discord_bot_token) that holds the bot token"),
  publicKey: z2.string().regex(/^[0-9a-fA-F]{64}$/, "the application's 64-character hex public key").optional().describe("Application public key; enables the Interactions endpoint at the instance webhook URL"),
  memberIntent: z2.boolean().default(true).describe("Server Members intent (privileged): join events for verification"),
  messageContentIntent: z2.boolean().default(true).describe("Message Content intent (privileged): read messages that do not mention the bot"),
  verifyChannelId: snowflake2.optional().describe("Channel for join verification prompts; default: each server's system channel"),
  quarantineRoleId: snowflake2.optional().describe("Role used to mute members; default: Discord timeouts"),
  streaming: z2.boolean().default(true).describe("Stream replies by editing a preview message")
});
var CAPABILITIES = {
  richFormat: "markdown",
  maxMessageLength: MAX_MESSAGE,
  supportsThreads: true,
  supportsEdit: true,
  supportsDelete: true,
  supportsFiles: true,
  supportsTyping: true,
  supportsButtons: true,
  supportsModeration: true
};
var ADMIN_PERMS = PERM.ADMINISTRATOR | PERM.MANAGE_GUILD | PERM.KICK_MEMBERS | PERM.BAN_MEMBERS | PERM.MODERATE_MEMBERS | PERM.MANAGE_MESSAGES;
async function verifyInteraction(publicKeyHex, signatureHex, timestamp, body) {
  const key = fromHex(publicKeyHex);
  const signature = fromHex(signatureHex);
  if (!key || key.length !== 32 || !signature || signature.length !== 64 || !/^\d{1,13}$/.test(timestamp) || Math.abs(Date.now() - Number(timestamp) * (timestamp.length > 10 ? 1 : 1000)) > 5 * 60000)
    return false;
  try {
    const cryptoKey = await crypto.subtle.importKey("raw", key, { name: "Ed25519" }, false, ["verify"]);
    const message = new Uint8Array(utf8(timestamp).length + body.length);
    message.set(utf8(timestamp));
    message.set(body, utf8(timestamp).length);
    return await crypto.subtle.verify("Ed25519", cryptoKey, signature, message);
  } catch {
    return false;
  }
}
function createDiscordInstance(ctx, deps = {}) {
  const config = ctx.config;
  const token = ctx.secrets.resolve(config.tokenSecret);
  const rest = new DiscordRest(ctx.http, token);
  const inbound = new Inbound(ctx);
  const channels = new TtlMap(24 * 60 * 60000, 20000);
  const guilds = new TtlMap(24 * 60 * 60000, 5000);
  const dmChannels = new TtlMap(24 * 60 * 60000, 1e4);
  const messageChannel = new TtlMap(7 * 86400000, 20000);
  const interactions = new TtlMap(14 * 60000);
  const aliases = new TtlMap(7 * 86400000, 20000);
  const admins = new TtlMap(24 * 60 * 60000, 1e4);
  const interactionReplay = new TtlMap(5 * 60000, 20000);
  let me;
  let applicationId;
  let running = false;
  let stopper;
  let loop;
  let aliasSeq = 0;
  const intents = INTENT.GUILDS | INTENT.GUILD_MESSAGES | INTENT.DIRECT_MESSAGES | INTENT.GUILD_MODERATION | INTENT.GUILD_MESSAGE_REACTIONS | INTENT.DIRECT_MESSAGE_REACTIONS | (config.memberIntent ? INTENT.GUILD_MEMBERS : 0) | (config.messageContentIntent ? INTENT.MESSAGE_CONTENT : 0);
  const previews = new DraftPreviews(DRAFT_INTERVAL_MS, async (_chatId, preview) => {
    const channelId = messageChannel.get(preview.messageId);
    if (channelId)
      await rest.delete(`/channels/${channelId}/messages/${preview.messageId}`).catch(() => {
        return;
      });
  });
  function cacheChannel(channel, guildId) {
    channels.set(channel.id, { ...channel, ...guildId && !channel.guild_id ? { guild_id: guildId } : {} });
  }
  function cacheGuild(guild) {
    guilds.set(guild.id, { id: guild.id, name: guild.name, owner_id: guild.owner_id, system_channel_id: guild.system_channel_id, roles: guild.roles ?? [] });
    for (const channel of guild.channels ?? [])
      cacheChannel(channel, guild.id);
    for (const thread of guild.threads ?? [])
      cacheChannel(thread, guild.id);
  }
  async function resolveChannel(id) {
    const cached = channels.get(id);
    if (cached)
      return cached;
    try {
      const channel = await rest.get(`/channels/${id}`);
      cacheChannel(channel);
      return channel;
    } catch (err) {
      if (err instanceof DiscordApiError && (err.status === 404 || err.status === 403 || err.code === 10003))
        return;
      throw err;
    }
  }
  async function targetChannel(chatId, threadId) {
    if (threadId)
      return threadId;
    const dm = dmChannels.get(chatId);
    if (dm)
      return dm;
    if (await resolveChannel(chatId))
      return chatId;
    const created = await rest.post("/users/@me/channels", { recipient_id: chatId });
    dmChannels.set(chatId, created.id);
    cacheChannel(created);
    return created.id;
  }
  async function guildOf(chatId) {
    const channel = await resolveChannel(chatId);
    const guildId = channel?.guild_id;
    if (!guildId)
      throw new Error(`channel ${chatId} is not in a server`);
    let guild = guilds.get(guildId);
    if (!guild) {
      const fetched = await rest.get(`/guilds/${guildId}`);
      cacheGuild(fetched);
      guild = guilds.get(guildId);
    }
    return guild;
  }
  function rolePermissions(guild, roleIds) {
    const roles = new Map((guild.roles ?? []).map((r) => [r.id, BigInt(r.permissions)]));
    let perms = roles.get(guild.id) ?? 0n;
    for (const id of roleIds)
      perms |= roles.get(id) ?? 0n;
    return perms;
  }
  function isAdmin(guild, userId, roleIds) {
    return guild.owner_id === userId || (rolePermissions(guild, roleIds) & ADMIN_PERMS) !== 0n;
  }
  function imageLoader(attachment) {
    return {
      mime: attachment.content_type ?? "image/png",
      size: attachment.size,
      async load(signal) {
        const res = await ctx.http.fetch(attachment.url, { signal: AbortSignal.any([AbortSignal.timeout(30000), ...signal ? [signal] : []]) });
        if (!res.ok)
          throw new Error(`Discord attachment download failed (HTTP ${res.status})`);
        return readCapped(res, MAX_IMAGE_BYTES);
      }
    };
  }
  function fileLoader(url, meta) {
    return {
      ...meta,
      async load(signal) {
        if (meta.size !== undefined && meta.size > MAX_FILE_BYTES)
          throw new Error(`file is larger than ${MAX_FILE_BYTES} bytes`);
        const res = await ctx.http.fetch(url, { signal: AbortSignal.any([AbortSignal.timeout(30000), ...signal ? [signal] : []]) });
        if (!res.ok)
          throw new Error(`Discord attachment download failed (HTTP ${res.status})`);
        return readCapped(res, MAX_FILE_BYTES);
      }
    };
  }
  const normalizeCtx = () => ({
    instanceId: ctx.instanceId,
    selfId: me?.id,
    channel: (id) => channels.get(id),
    guildName: (id) => guilds.get(id)?.name,
    image: imageLoader,
    file: fileLoader,
    resolveData: (data) => data.startsWith("x:") ? aliases.get(data) : undefined
  });
  function customId(data) {
    if (data.length <= MAX_CUSTOM_ID)
      return data;
    const alias = `x:${(++aliasSeq).toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    aliases.set(alias, data);
    return alias;
  }
  function components(buttons) {
    if (buttons === undefined)
      return;
    return buttons.slice(0, 5).map((row) => ({
      type: 1,
      components: row.slice(0, 5).flatMap((b) => {
        const label = b.text.slice(0, 80) || "\u2026";
        if (b.url)
          return [{ type: 2, style: 5, label, url: b.url }];
        if (b.data !== undefined)
          return [{ type: 2, style: row.length === 1 ? 1 : 2, label, custom_id: customId(b.data) }];
        return [];
      })
    })).filter((row) => row.components.length > 0);
  }
  const content = (message) => message.text.slice(0, MAX_MESSAGE) || "\u200B";
  async function welcomeChannel(guildId) {
    if (config.verifyChannelId)
      return config.verifyChannelId;
    const cached = guilds.get(guildId);
    if (cached)
      return cached.system_channel_id ?? undefined;
    try {
      const guild = await rest.get(`/guilds/${guildId}`);
      cacheGuild(guild);
      return guild.system_channel_id ?? undefined;
    } catch (err) {
      ctx.log.debug("discord guild lookup for member event failed", { guildId, err: errorMessage(err) });
      return;
    }
  }
  async function onMemberChange(kind, guildId, user) {
    const chatId = await welcomeChannel(guildId);
    if (!chatId) {
      ctx.log.debug("discord member event without a verification channel", { guildId });
      return;
    }
    const guild = guilds.get(guildId);
    const channel = channels.get(chatId);
    await inbound.dispatch({
      type: "member",
      event: {
        instanceId: ctx.instanceId,
        platform: PLATFORM,
        chatId,
        chatType: "group",
        chatTitle: `${guild?.name ?? guildId} #${channel?.name ?? chatId}`,
        chatUsername: null,
        kind,
        user: { id: user.id, name: displayName(user), username: user.username, isBot: Boolean(user.bot), kind: "user" },
        timestampMs: Date.now()
      }
    });
  }
  async function acknowledge(interaction) {
    await rest.post(`/interactions/${interaction.id}/${interaction.token}/callback`, { type: 6 }, { noAuth: true });
  }
  async function onInteraction(interaction, viaGateway) {
    if (!interaction.id || interactionReplay.has(interaction.id))
      return;
    interactionReplay.set(interaction.id, true);
    try {
      if (interaction.channel)
        cacheChannel(interaction.channel, interaction.guild_id);
      else if (interaction.guild_id && interaction.channel_id && !channels.has(interaction.channel_id))
        await resolveChannel(interaction.channel_id).catch(() => {
          return;
        });
      const action = normalizeInteraction(interaction, normalizeCtx());
      if (!action)
        return;
      if (interaction.message)
        messageChannel.set(interaction.message.id, interaction.channel_id ?? interaction.message.channel_id);
      if (!interaction.guild_id && interaction.channel_id)
        dmChannels.set(action.user.id, interaction.channel_id);
      interactions.set(interaction.id, { token: interaction.token, applicationId: interaction.application_id });
      if (viaGateway)
        await acknowledge(interaction).catch((err) => ctx.log.warn("discord interaction ack failed", { err: errorMessage(err) }));
      await inbound.dispatch({ type: "action", action });
    } catch (err) {
      interactionReplay.delete(interaction.id);
      throw err;
    }
  }
  async function onDispatch(type, data) {
    switch (type) {
      case "READY": {
        const d = data;
        me = d.user;
        applicationId = d.application?.id ?? applicationId;
        return;
      }
      case "GUILD_CREATE":
      case "GUILD_UPDATE":
        cacheGuild(data);
        return;
      case "GUILD_DELETE":
        if (!data.unavailable) {
          const id = data.id;
          guilds.delete(id);
          for (const [channelId, channel] of channels.entries())
            if (channel.guild_id === id)
              channels.delete(channelId);
          admins.delete(id);
        }
        return;
      case "GUILD_ROLE_CREATE":
      case "GUILD_ROLE_UPDATE": {
        const d = data;
        const guild = guilds.get(d.guild_id);
        if (guild)
          guild.roles = [...(guild.roles ?? []).filter((r) => r.id !== d.role.id), d.role];
        return;
      }
      case "CHANNEL_CREATE":
      case "CHANNEL_UPDATE":
      case "THREAD_CREATE":
      case "THREAD_UPDATE":
        cacheChannel(data);
        return;
      case "CHANNEL_DELETE":
      case "THREAD_DELETE":
        channels.delete(data.id);
        return;
      case "THREAD_LIST_SYNC":
        for (const thread of data.threads ?? [])
          cacheChannel(thread);
        return;
      case "MESSAGE_CREATE":
      case "MESSAGE_UPDATE": {
        const msg = data;
        if (!msg.author || type === "MESSAGE_UPDATE" && msg.content === undefined)
          return;
        if (msg.guild_id && !channels.has(msg.channel_id))
          await resolveChannel(msg.channel_id).catch(() => {
            return;
          });
        if (!msg.guild_id)
          dmChannels.set(msg.author.id, msg.channel_id);
        messageChannel.set(msg.id, msg.channel_id);
        const message = normalizeMessage(msg, normalizeCtx(), type === "MESSAGE_UPDATE");
        if (message)
          await inbound.dispatch({ type: "message", message });
        return;
      }
      case "MESSAGE_REACTION_ADD":
      case "MESSAGE_REACTION_REMOVE": {
        const d = data;
        if (d.guild_id && d.channel_id && !channels.has(d.channel_id))
          await resolveChannel(d.channel_id).catch(() => {
            return;
          });
        const reaction = normalizeReaction(d, type === "MESSAGE_REACTION_ADD", normalizeCtx());
        if (reaction)
          await inbound.dispatch({ type: "reaction", reaction });
        return;
      }
      case "GUILD_MEMBER_ADD": {
        const d = data;
        if (d.user.id !== me?.id)
          await onMemberChange("joined", d.guild_id, d.user);
        return;
      }
      case "GUILD_MEMBER_REMOVE": {
        const d = data;
        if (d.user.id !== me?.id)
          await onMemberChange("left", d.guild_id, d.user);
        return;
      }
      case "GUILD_MEMBER_UPDATE": {
        const d = data;
        const guild = guilds.get(d.guild_id);
        if (!guild)
          return;
        const set = admins.get(d.guild_id) ?? new Set;
        admins.set(d.guild_id, set);
        const now = isAdmin(guild, d.user.id, d.roles);
        if (now === set.has(d.user.id))
          return;
        if (now)
          set.add(d.user.id);
        else
          set.delete(d.user.id);
        const chatId = await welcomeChannel(d.guild_id);
        if (!chatId)
          return;
        await inbound.dispatch({
          type: "member",
          event: {
            instanceId: ctx.instanceId,
            platform: PLATFORM,
            chatId,
            chatType: "group",
            chatTitle: guild.name,
            chatUsername: null,
            kind: "updated",
            user: { id: d.user.id, name: displayName(d.user, d.nick), username: d.user.username, isBot: Boolean(d.user.bot) },
            adminChanged: true,
            timestampMs: Date.now()
          }
        });
        return;
      }
      case "INTERACTION_CREATE":
        await onInteraction(data, true);
        return;
      default:
        return;
    }
  }
  async function postMessage(channelId, body) {
    const sent = await rest.post(`/channels/${channelId}/messages`, body);
    messageChannel.set(sent.id, channelId);
    return sent.id;
  }
  async function postFile(channelId, payload, file) {
    const form = new FormData;
    form.set("payload_json", JSON.stringify(payload));
    form.set("files[0]", new Blob([file.bytes], file.mime ? { type: file.mime } : {}), file.name);
    const sent = await rest.request("POST", `/channels/${channelId}/messages`, { form });
    messageChannel.set(sent.id, channelId);
    return sent.id;
  }
  const replyRef = (opts) => opts.replyTo ? { message_reference: { message_id: opts.replyTo, fail_if_not_exists: false } } : {};
  const reactions = new TtlMap(7 * 86400000, 20000);
  const port = {
    get identity() {
      return me ? { platform: PLATFORM, id: me.id, name: displayName(me), username: me.username } : { platform: PLATFORM, id: ctx.instanceId, name: ctx.name };
    },
    async send(chatId, message, opts = {}) {
      const channelId = await targetChannel(chatId, opts.threadId);
      const rows = components(opts.buttons);
      const preview = await previews.take(chatId, opts.threadId, message.text, opts.draftId);
      if (preview) {
        try {
          await rest.patch(`/channels/${channelId}/messages/${preview.messageId}`, { content: content(message), components: rows ?? [], flags: SUPPRESS_EMBEDS });
          return preview.messageId;
        } catch (err) {
          ctx.log.debug("discord preview adoption failed", { err: errorMessage(err) });
          await rest.delete(`/channels/${channelId}/messages/${preview.messageId}`).catch(() => {
            return;
          });
        }
      }
      return postMessage(channelId, {
        content: content(message),
        allowed_mentions: { parse: ["users"], replied_user: false },
        flags: SUPPRESS_EMBEDS | (opts.silent ? SUPPRESS_NOTIFICATIONS : 0),
        ...opts.replyTo ? { message_reference: { message_id: opts.replyTo, fail_if_not_exists: false } } : {},
        ...rows?.length ? { components: rows } : {}
      });
    },
    async edit(chatId, messageId, message, opts = {}) {
      const channelId = messageChannel.get(messageId) ?? await targetChannel(chatId);
      const rows = components(opts.buttons);
      await rest.patch(`/channels/${channelId}/messages/${messageId}`, { content: content(message), ...rows !== undefined ? { components: rows } : {} });
    },
    async deleteMessage(chatId, messageId) {
      try {
        const channelId = messageChannel.get(messageId) ?? await targetChannel(chatId);
        await rest.delete(`/channels/${channelId}/messages/${messageId}`);
        return true;
      } catch (err) {
        ctx.log.debug("discord delete failed", { err: errorMessage(err) });
        return false;
      }
    },
    async sendDocument(chatId, file, caption, opts = {}) {
      const channelId = await targetChannel(chatId, opts.threadId);
      const filename = uploadFilename(file.name);
      return postFile(channelId, {
        ...caption ? { content: caption.slice(0, MAX_MESSAGE).toWellFormed() } : {},
        attachments: [{ id: 0, filename }],
        allowed_mentions: { parse: [] },
        ...replyRef(opts)
      }, { name: filename, bytes: file.bytes });
    },
    async sendMedia(chatId, media, opts = {}) {
      const channelId = await targetChannel(chatId, opts.threadId);
      const rows = components(opts.buttons);
      const base = {
        allowed_mentions: { parse: [] },
        flags: opts.silent ? SUPPRESS_NOTIFICATIONS : 0,
        ...replyRef(opts),
        ...rows?.length ? { components: rows } : {}
      };
      const filename = uploadFilename(media.filename);
      const file = { name: filename, bytes: media.bytes, ...media.mime ? { mime: media.mime } : {} };
      const ogg = /^audio\/(?:ogg|opus)/.test(media.mime ?? "") || /\.(?:ogg|opus)$/i.test(filename);
      if (media.kind === "voice" && ogg && !media.caption) {
        try {
          return await postFile(channelId, {
            ...base,
            flags: base.flags | IS_VOICE_MESSAGE2,
            attachments: [{ id: 0, filename, duration_secs: media.durationSec ?? 1, waveform: VOICE_WAVEFORM }]
          }, file);
        } catch (err) {
          if (!(err instanceof DiscordApiError) || err.status !== 400)
            throw err;
          ctx.log.debug("discord voice message refused, sending as file", { err: errorMessage(err) });
        }
      }
      const caption = mediaCaption(media);
      return postFile(channelId, {
        ...base,
        ...caption ? { content: caption.slice(0, MAX_MESSAGE).toWellFormed() } : {},
        attachments: [{ id: 0, filename }]
      }, file);
    },
    async react(chatId, messageId, emoji) {
      const channelId = messageChannel.get(messageId) ?? await targetChannel(chatId);
      const base = `/channels/${channelId}/messages/${messageId}/reactions`;
      const previous = reactions.get(messageId);
      const value = emoji?.trim() || null;
      if (value && previous === value)
        return;
      const stale = previous ? [previous] : value ? [] : ((await rest.get(`/channels/${channelId}/messages/${messageId}`)).reactions ?? []).filter((r) => r.me).map((r) => r.emoji.id ? `${r.emoji.name ?? "_"}:${r.emoji.id}` : r.emoji.name ?? "").filter(Boolean);
      for (const old of stale)
        await rest.delete(`${base}/${reactionPath(old)}/@me`).catch((err) => ctx.log.debug("discord reaction removal failed", { err: errorMessage(err) }));
      if (value) {
        await rest.put(`${base}/${reactionPath(value)}/@me`);
        reactions.set(messageId, value);
      } else {
        reactions.delete(messageId);
      }
    },
    async sendPoll(chatId, poll, opts = {}) {
      if (poll.type === "quiz")
        throw new Error("Discord polls have no quiz mode");
      if (poll.isAnonymous === true)
        throw new Error("Discord polls are never anonymous: voters are visible to everyone");
      const question = poll.question.trim().slice(0, 300);
      const answers = poll.options.map((option) => option.trim()).filter(Boolean);
      if (!question)
        throw new Error("a poll needs a question");
      if (answers.length < 1 || answers.length > POLL_MAX_ANSWERS)
        throw new Error(`a Discord poll has 1\u2013${POLL_MAX_ANSWERS} answers`);
      if (answers.some((a) => a.length > POLL_MAX_ANSWER_CHARS))
        throw new Error(`Discord poll answers have at most ${POLL_MAX_ANSWER_CHARS} characters`);
      const hours = poll.openPeriodSec ? Math.min(Math.max(Math.ceil(poll.openPeriodSec / 3600), 1), POLL_MAX_HOURS) : 24;
      const channelId = await targetChannel(chatId, opts.threadId);
      return postMessage(channelId, {
        poll: {
          question: { text: question },
          answers: answers.map((text) => ({ poll_media: { text } })),
          duration: hours,
          allow_multiselect: poll.allowsMultipleAnswers ?? false,
          layout_type: 1
        },
        allowed_mentions: { parse: [] },
        ...opts.silent ? { flags: SUPPRESS_NOTIFICATIONS } : {},
        ...replyRef(opts)
      });
    },
    async stopPoll(chatId, messageId) {
      const channelId = messageChannel.get(messageId) ?? await targetChannel(chatId);
      await rest.post(`/channels/${channelId}/polls/${messageId}/expire`);
    },
    async sendTyping(chatId, threadId) {
      try {
        await rest.post(`/channels/${await targetChannel(chatId, threadId)}/typing`, undefined, { signal: AbortSignal.timeout(5000) });
      } catch {}
    },
    async sendChatAction(chatId, action, threadId) {
      if (CHAT_ACTIONS.includes(action))
        await port.sendTyping?.(chatId, threadId);
    },
    messageLink(chat, messageId) {
      const channelId = messageChannel.get(messageId) ?? (chat.chatType === "private" ? dmChannels.get(chat.chatId) : chat.chatId);
      if (!channelId)
        return null;
      const guildId = channels.get(channelId)?.guild_id;
      return `https://discord.com/channels/${guildId ?? "@me"}/${channelId}/${messageId}`;
    },
    directory: {
      async lookupChat(query) {
        const channel = /^\d{15,22}$/.test(query) ? await resolveChannel(query).catch(() => {
          return;
        }) : undefined;
        if (!channel)
          return null;
        if (channel.type === CHANNEL.DM) {
          const peer = channel.recipients?.find((user) => user.id !== me?.id);
          const chatId = peer?.id ?? dmChannels.entries().find(([, id]) => id === channel.id)?.[0];
          if (!chatId)
            return null;
          dmChannels.set(chatId, channel.id);
          return { chatId, chatType: "private", title: peer?.username ?? chatId };
        }
        const guild = channel.guild_id ? guilds.get(channel.guild_id) : undefined;
        return { chatId: channel.id, chatType: "group", title: `${guild?.name ? `${guild.name} ` : ""}#${channel.name ?? channel.id}` };
      },
      async getMember(chatId, userId, signal) {
        const guild = await guildOf(chatId);
        try {
          const member = await rest.get(`/guilds/${guild.id}/members/${userId}`, { signal });
          return memberOf(guild, member);
        } catch (err) {
          if (err instanceof DiscordApiError && err.status === 404)
            return { id: userId, name: userId, isBot: false, status: "left" };
          throw err;
        }
      },
      async listAdministrators(chatId) {
        const guild = await guildOf(chatId);
        const out = [];
        let after = "0";
        for (let page = 0;page < 10; page++) {
          const batch = await rest.get(`/guilds/${guild.id}/members?limit=1000&after=${after}`);
          for (const member of batch) {
            if (isAdmin(guild, member.user.id, member.roles))
              out.push(memberOf(guild, member));
          }
          if (batch.length < 1000)
            break;
          if (page === 9)
            throw new Error("Discord guild member list is incomplete");
          after = batch[batch.length - 1].user.id;
        }
        admins.set(guild.id, new Set(out.map((m) => m.id)));
        return out;
      }
    }
  };
  function memberOf(guild, member) {
    const timedOut = member.communication_disabled_until ? Date.parse(member.communication_disabled_until) > Date.now() : false;
    const quarantined = config.quarantineRoleId ? member.roles.includes(config.quarantineRoleId) : false;
    const status = guild.owner_id === member.user.id ? "owner" : isAdmin(guild, member.user.id, member.roles) ? "admin" : timedOut || quarantined ? "restricted" : "member";
    return { id: member.user.id, name: displayName(member.user, member.nick), username: member.user.username, isBot: Boolean(member.user.bot), status };
  }
  const modPort = {
    async mute(chatId, userId, untilMs) {
      const guild = await guildOf(chatId);
      if (config.quarantineRoleId && untilMs === undefined) {
        await rest.put(`/guilds/${guild.id}/members/${userId}/roles/${config.quarantineRoleId}`, undefined, { reason: "tgseek: mute" });
        return;
      }
      const now = Date.now();
      const until = untilMs ?? now + MAX_TIMEOUT_MS;
      if (!Number.isFinite(until) || until <= now || until > now + MAX_TIMEOUT_MS) {
        throw new Error("Discord timeouts must end in the next 28 days");
      }
      await rest.patch(`/guilds/${guild.id}/members/${userId}`, { communication_disabled_until: new Date(until).toISOString() }, { reason: "tgseek: mute" });
    },
    async unmute(chatId, userId) {
      const guild = await guildOf(chatId);
      if (config.quarantineRoleId) {
        await rest.delete(`/guilds/${guild.id}/members/${userId}/roles/${config.quarantineRoleId}`, { reason: "tgseek: unmute" });
      }
      try {
        await rest.patch(`/guilds/${guild.id}/members/${userId}`, { communication_disabled_until: null }, { reason: "tgseek: unmute" });
      } catch (err) {
        if (!config.quarantineRoleId || !(err instanceof DiscordApiError) || err.status !== 403)
          throw err;
        ctx.log.warn("discord quarantine role removed but permission to clear native timeouts is missing");
      }
    },
    async ban(chatId, userId, opts = {}) {
      const guild = await guildOf(chatId);
      if (opts.untilMs)
        ctx.log.info("discord bans have no expiry; banning permanently", { userId });
      await rest.put(`/guilds/${guild.id}/bans/${userId}`, { delete_message_seconds: opts.revokeMessages ? 604800 : 0 }, { reason: "tgseek: ban" });
    },
    async unban(chatId, userId) {
      const guild = await guildOf(chatId);
      await rest.delete(`/guilds/${guild.id}/bans/${userId}`, { reason: "tgseek: unban" });
    },
    async kick(chatId, userId) {
      const guild = await guildOf(chatId);
      await rest.delete(`/guilds/${guild.id}/members/${userId}`, { reason: "tgseek: kick" });
    },
    async lockChat(chatId, mode) {
      const guild = await guildOf(chatId);
      const channel = await rest.get(`/channels/${chatId}`);
      const previous = channel.permission_overwrites?.find((o) => o.id === guild.id) ?? null;
      const deny = BigInt(previous?.deny ?? "0") | (mode === "all" ? PERM.SEND_MESSAGES | PERM.SEND_MESSAGES_IN_THREADS | PERM.CREATE_PUBLIC_THREADS | PERM.CREATE_PRIVATE_THREADS : PERM.EMBED_LINKS | PERM.ATTACH_FILES);
      const allow = BigInt(previous?.allow ?? "0") & ~deny;
      await rest.put(`/channels/${chatId}/permissions/${guild.id}`, { type: 0, allow: allow.toString(), deny: deny.toString() }, { reason: "tgseek: lock" });
      return { overwrite: previous };
    },
    async unlockChat(chatId, snapshot) {
      const guild = await guildOf(chatId);
      const previous = snapshot?.overwrite ?? null;
      if (previous)
        await rest.put(`/channels/${chatId}/permissions/${guild.id}`, { type: 0, allow: previous.allow, deny: previous.deny }, { reason: "tgseek: unlock" });
      else
        await rest.delete(`/channels/${chatId}/permissions/${guild.id}`, { reason: "tgseek: unlock" });
    },
    async pin(chatId, messageId) {
      const channelId = messageChannel.get(messageId) ?? chatId;
      await rest.put(`/channels/${channelId}/pins/${messageId}`, undefined, { reason: "tgseek: pin" });
    },
    async unpin(chatId, messageId) {
      const channelId = messageChannel.get(messageId) ?? chatId;
      await rest.delete(`/channels/${channelId}/pins/${messageId}`, { reason: "tgseek: unpin" });
    }
  };
  const gateway = new DiscordGateway({
    token,
    intents,
    resolveUrl: async () => (await rest.get("/gateway/bot")).url,
    socket: { hosts: ["gateway.discord.gg", "*.discord.gg"], proxyMode: ctx.proxyMode, ws: ctx.ws },
    onDispatch,
    onStatus: (status) => ctx.reportStatus({ ...status, ...me ? { account: me.username } : {} }),
    log: ctx.log,
    ...deps.connect ? { connect: deps.connect } : {}
  });
  const tools = createDiscordTools({
    instanceId: ctx.instanceId,
    rest,
    resolveChannel,
    guildOf,
    targetChannel,
    remember: (messageId, channelId) => messageChannel.set(messageId, channelId)
  });
  const adapter = {
    port,
    modPort,
    tools,
    interactionPort: {
      async answerAction(actionId, textValue) {
        const interaction = interactions.get(actionId);
        if (!interaction || !textValue)
          return;
        await rest.post(`/webhooks/${interaction.applicationId}/${interaction.token}`, { content: textValue.slice(0, MAX_MESSAGE), flags: EPHEMERAL }, { noAuth: true });
      }
    },
    ...config.streaming ? {
      streamPort: {
        async sendDraft(chatId, draftId, message, opts = {}) {
          const body = `${message.text.slice(0, MAX_MESSAGE - 2)} \u258C`;
          if (await previews.update(chatId, opts.threadId, draftId, body, opts.signal, (id) => rest.patch(`/channels/${messageChannel.get(id) ?? chatId}/messages/${id}`, { content: body }, { signal: opts.signal }), (err) => ctx.log.debug("discord preview update failed", { err: errorMessage(err) })))
            return true;
          const channelId = await targetChannel(chatId, opts.threadId);
          const messageId = await postMessage(channelId, { content: body, flags: SUPPRESS_EMBEDS, allowed_mentions: { parse: [] } });
          previews.put(chatId, opts.threadId, { messageId, draftId, lastEditAt: Date.now(), lastText: body });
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
      const ready = gateway.ready();
      loop = gateway.run(signal).finally(() => {
        running = false;
      });
      let timer;
      try {
        await Promise.race([waitReady(ready, loop, signal), new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("Discord gateway did not become ready within 60 s")), 60000);
        })]);
      } catch (err) {
        stopper.abort(err);
        gateway.close();
        await loop.catch(() => {
          return;
        });
        loop = undefined;
        throw err;
      } finally {
        clearTimeout(timer);
      }
      running = true;
    },
    async stop() {
      running = false;
      previews.clear();
      channels.clear();
      guilds.clear();
      dmChannels.clear();
      admins.clear();
      interactionReplay.clear();
      stopper?.abort(new Error("instance stopped"));
      gateway.close();
      await loop?.catch(() => {
        return;
      });
      loop = undefined;
      inbound.detach();
    },
    async handleWebhook(req) {
      if (!config.publicKey)
        return text("the Interactions endpoint is not configured for this instance", 404);
      if (req.method !== "POST")
        return text("method not allowed", 405);
      const body = new Uint8Array(await req.arrayBuffer());
      const ok = await verifyInteraction(config.publicKey, req.headers.get("x-signature-ed25519") ?? "", req.headers.get("x-signature-timestamp") ?? "", body);
      if (!ok)
        return text("invalid request signature", 401);
      let interaction;
      try {
        interaction = JSON.parse(new TextDecoder().decode(body));
      } catch {
        return text("invalid JSON", 400);
      }
      if (interaction.type === 1)
        return json({ type: 1 });
      if (interaction.type === 3) {
        const dispatch = onInteraction(interaction, false).catch((err) => ctx.log.warn("discord interaction failed", { err: errorMessage(err) }));
        await Promise.race([dispatch, new Promise((resolve) => setTimeout(resolve, 2500))]);
        return json({ type: 6 });
      }
      return json({ type: 4, data: { content: "This command is not handled by tgseek.", flags: EPHEMERAL } });
    }
  };
  return adapter;
}
var discordDriver = defineChannelDriver({
  platform: PLATFORM,
  name: "Discord",
  description: "Discord bot: Gateway WebSocket and Interactions endpoint, streaming edits, buttons, join verification, moderation, media, reactions, polls, threads and native tools.",
  capabilities: CAPABILITIES,
  instanceConfigSchema: DiscordConfig,
  createInstance: (ctx) => createDiscordInstance(ctx)
});
var src_default = definePlugin({
  id: "channel-discord",
  name: "Discord",
  description: "Connect Discord bots to tgseek: Gateway and Interactions, streaming edits, buttons, join verification, moderation, media, reactions, polls and Discord-native tools.",
  names: { "zh-CN": "Discord \u901A\u9053" },
  descriptions: { "zh-CN": "\u901A\u8FC7 Gateway \u548C Interactions \u63A5\u5165 Discord \u673A\u5668\u4EBA\uFF0C\u652F\u6301\u6D41\u5F0F\u56DE\u590D\u3001\u6309\u94AE\u3001\u5165\u7FA4\u9A8C\u8BC1\u3001\u7FA4\u7BA1\u7406\u3001\u9644\u4EF6\u548C\u6295\u7968\u3002" },
  version: "2.2.4",
  risk: "elevated",
  category: "channel",
  permissions: {
    channel: [PLATFORM],
    network: ["discord.com", "*.discord.gg", "gateway.discord.gg", "cdn.discordapp.com", "media.discordapp.net"],
    secrets: ["discord_bot_token"],
    storage: [],
    tools: [...DISCORD_TOOL_NAMES]
  },
  setup(api) {
    api.channel(discordDriver);
  }
});
export {
  CAPABILITIES,
  DISCORD_TOOL_NAMES,
  DiscordConfig,
  MAX_FILE_BYTES,
  MAX_MESSAGE,
  PLATFORM,
  createDiscordInstance,
  src_default as default,
  discordDriver,
  reactionPath,
  verifyInteraction
};
