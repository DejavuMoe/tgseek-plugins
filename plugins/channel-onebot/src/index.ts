/**
 * OneBot v11 channel for tgseek (QQ through NapCat, Lagrange.OneBot,
 * LLOneBot, go-cqhttp …): forward WebSocket, reverse WebSocket on
 * `/ws/channel/<instanceId>` (token checked) or HTTP POST events on
 * `/webhooks/channel/<instanceId>` (HMAC-SHA1 `X-Signature`) with the HTTP API.
 *
 * Honest protocol fallbacks:
 * - QQ messages cannot be edited: replies are delivered in segments, without
 *   streaming previews.
 * - QQ has no message buttons: options are listed as `1. …` and a reply with
 *   the number (in the chat, or privately to the bot) presses the button.
 * - A muted QQ member cannot answer anything, so new members under join
 *   verification are muted "softly" by default: their other messages are
 *   recalled until they answer; `verifyMuteMode: hard` uses `set_group_ban`.
 * - Reactions use `set_msg_emoji_like` (NapCat, LLOneBot, Lagrange); other
 *   implementations refuse them with a clear error.
 */
import {
  defineChannelDriver,
  definePlugin,
  PluginStorageError,
  sha256Hex,
  z,
  type ButtonRows,
  type ChannelAdapter,
  type ChannelInstanceContext,
  type ChannelMember,
  type ChannelMessagePort,
  type ChannelModeration,
  type ChannelSocket,
  type ChannelSocketHandlers,
  type ChatType,
  type InboundAttachment,
  type InboundImage,
  type InboundReplyTarget,
  type OutboundMedia,
  type OutboundMessage,
  type OutboundOptions,
} from "@tgseek/sdk";
import {
  ReconnectBackoff, waitReady, errorMessage, fromBase64, hmacHex, abortable, Inbound, inboundLinks, mediaCaption, openSocket, readCapped, safeEqual, sleep, socketClosed, socketOpened, socketText, text, toBase64, TtlMap, type ChannelWebSocketLike,
} from "../../../lib/common.ts";
import { describe, numericChoice, segmentsOf, textAfterMention, type MediaRef, type Segment } from "./segments.ts";
import { createOneBotTools, ONEBOT_TOOL_NAMES } from "./tools.ts";

export { ONEBOT_TOOL_NAMES } from "./tools.ts";

export const PLATFORM = "onebot";
export const MAX_MESSAGE = 3000;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
/** Cap of one inbound file download (voice, video, file). */
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
const CALL_TIMEOUT_MS = 30_000;
const MAX_BAN_SEC = 30 * 86_400 - 60;
const MAX_ROUTES = 3000; // Leave room for bans and locks under the SDK's 5000-entry quota.
const ROUTE_TTL_MS = 30 * 86_400_000;
type RouteKind = "dm" | "group" | "ambiguous";
type Route = { kind: RouteKind; expiresAt: number };
const SOFT_MUTE_WINDOW_MS = 120_000;
const PROMPT_TTL_MS = 30 * 60_000;

export const OneBotConfig = z.object({
  mode: z.enum(["reverse", "forward", "http"]).default("reverse")
    .describe("reverse: the OneBot implementation connects to /ws/channel/<instance>; forward: tgseek connects to its WebSocket; http: HTTP POST events + HTTP API"),
  url: z.string().regex(/^wss?:\/\/\S+$/, "a ws:// or wss:// URL").optional().describe("Forward WebSocket URL of the implementation (forward mode)"),
  httpApiUrl: z.string().regex(/^https?:\/\/\S+$/, "an http(s):// URL").optional().describe("HTTP API base URL of the implementation (http mode)"),
  accessTokenSecret: z.string().min(1).max(64).optional().describe("Vault secret (kind onebot_access_token): the implementation's access_token"),
  signatureSecret: z.string().min(1).max(64).optional().describe("Vault secret (kind onebot_secret): HMAC-SHA1 secret of HTTP POST events"),
  selfId: z.string().regex(/^\d{5,12}$/).optional().describe("Expected bot QQ number; other accounts are refused"),
  verifyMuteMode: z.enum(["soft", "hard"]).default("soft").describe("How new members are muted during join verification"),
  segmentDelayMs: z.number().int().min(0).max(5000).default(400).describe("Pause between message segments to one chat"),
});
export type OneBotConfig = z.output<typeof OneBotConfig>;

export const CAPABILITIES = {
  richFormat: "plain",
  maxMessageLength: MAX_MESSAGE,
  supportsThreads: false,
  supportsEdit: false,
  supportsDelete: true,
  supportsFiles: true,
  supportsTyping: false,
  supportsButtons: true,
  supportsModeration: true,
} as const;

export interface OneBotModeration extends ChannelModeration {
  pin(chatId: string, messageId: string): Promise<void>;
  unpin(chatId: string, messageId: string): Promise<void>;
}

/** A reaction as QQ's `emoji_id`: a face id (digits) passes through, a unicode emoji becomes its code point. */
export function qqEmojiId(emoji: string): string {
  const value = emoji.trim();
  if (/^\d{1,6}$/.test(value)) return value;
  const chars = [...value.replace(/\uFE0F/g, "")];
  if (chars.length !== 1) throw new Error(`QQ reactions take one emoji or a face id, not ${value}`);
  return String(chars[0]!.codePointAt(0));
}

export class OneBotError extends Error {
  override name = "OneBotError";
  constructor(readonly action: string, readonly retcode: number, detail: string) {
    super(`OneBot ${action} failed (${retcode}): ${detail}`);
  }
}

interface ApiResponse {
  status?: string;
  retcode?: number;
  data?: unknown;
  echo?: string;
  msg?: string;
  wording?: string;
}

interface OneBotEvent {
  post_type?: string;
  self_id?: number | string;
  time?: number;
  message_type?: "private" | "group";
  sub_type?: string;
  anonymous?: { id?: number | string; flag?: string; name?: string } | null;
  message_id?: number | string;
  user_id?: number | string;
  group_id?: number | string;
  message?: unknown;
  raw_message?: string;
  sender?: { user_id?: number; nickname?: string; card?: string; role?: string };
  notice_type?: string;
  operator_id?: number | string;
  request_type?: string;
  flag?: string;
  comment?: string;
  meta_event_type?: string;
}

/** A message with listed options, waiting for a numeric reply. */
interface Prompt {
  chatId: string;
  chatType: ChatType;
  messageId: string;
  data: string[];
  /** Join-verification prompts (`vf:<chat>:<user>:<n>`) belong to one member. */
  userId?: string;
  at: number;
}

/** Verifies `X-Signature: sha1=<hex>` (HMAC-SHA1 of the raw body). */
export async function verifyOneBotSignature(secret: string, body: string, header: string): Promise<boolean> {
  const given = header.replace(/^sha1=/i, "").toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(given)) return false;
  return safeEqual(await hmacHex("SHA-1", secret, body), given);
}

/** Bearer/Token header or `access_token` query parameter, as OneBot v11 sends it. */
export function tokenOf(req: Request): string | undefined {
  const auth = req.headers.get("authorization");
  const m = auth ? /^(?:Bearer|Token)\s+(.+)$/i.exec(auth.trim()) : null;
  return m?.[1] ?? new URL(req.url).searchParams.get("access_token") ?? undefined;
}

/** Renders options under the text: `1. A`, `2. B`, … (URL buttons as links). */
export function renderOptions(textValue: string, buttons: ButtonRows | undefined): { text: string; data: string[] } {
  const flat = (buttons ?? []).flat();
  if (!flat.length) return { text: textValue, data: [] };
  const data: string[] = [];
  const lines: string[] = [];
  for (const button of flat) {
    if (button.url) lines.push(`🔗 ${button.text}: ${button.url}`);
    else if (button.data !== undefined && data.length < 9) {
      data.push(button.data);
      lines.push(`${data.length}. ${button.text}`);
    }
  }
  const hint = data.length ? `\n（回复数字 1-${data.length} 选择）` : "";
  return { text: `${textValue}\n\n${lines.join("\n")}${hint}`, data };
}

export function createOneBotInstance(ctx: ChannelInstanceContext<OneBotConfig>, deps: { connect?: (url: string) => WebSocket } = {}): ChannelAdapter {
  const config = ctx.config;
  if (config.mode === "forward" && !config.url) throw new Error("forward mode needs url (the implementation's WebSocket address)");
  if (config.mode === "http" && !config.httpApiUrl) throw new Error("http mode needs httpApiUrl (the implementation's HTTP API address)");
  if (config.mode === "reverse" && !config.accessTokenSecret) throw new Error("reverse mode needs accessTokenSecret: the endpoint must not accept anonymous connections");
  if (config.mode === "http" && !config.signatureSecret) throw new Error("http mode needs signatureSecret to verify event posts");
  const accessToken = config.accessTokenSecret ? ctx.secrets.resolve(config.accessTokenSecret) : undefined;
  const signatureSecret = config.signatureSecret ? ctx.secrets.resolve(config.signatureSecret) : undefined;
  const inbound = new Inbound(ctx);
  const pending = new Map<string, { resolve(r: ApiResponse): void; reject(err: Error): void; timer: ReturnType<typeof setTimeout> }>();
  const groups = new TtlMap<string, string>(7 * 86_400_000, 10_000);
  const prompts = new TtlMap<string, Prompt[]>(24 * 60 * 60_000, 10_000);
  const actionTargets = new TtlMap<string, { chatId: string; chatType: ChatType; userId: string }>(15 * 60_000);
  const recentJoins = new TtlMap<string, number>(SOFT_MUTE_WINDOW_MS);
  const softMuted = new TtlMap<string, number>(24 * 60 * 60_000, 20_000);
  const joinRequests = new TtlMap<string, string>(86_400_000);
  const names = new TtlMap<string, string>(3_600_000, 5000);
  const lastSendAt = new TtlMap<string, number>(24 * 60 * 60_000, 20_000);
  const eventReplay = new TtlMap<string, true>(5 * 60_000, 20_000);
  let selfId = config.selfId;
  let selfName = ctx.name;
  let echoSeq = 0;
  let actionSeq = 0;
  let running = false;
  let stopper: AbortController | undefined;
  let loop: Promise<void> | undefined;
  /** Sockets that carry API calls (forward socket, reverse Universal/API socket). */
  let apiSocket: { send(data: string): void; close(): void } | undefined;

  // ------------------------------------------------------------ API

  function onResponse(res: ApiResponse): boolean {
    if (!res.echo) return false;
    const entry = pending.get(res.echo);
    if (!entry) return false;
    pending.delete(res.echo);
    clearTimeout(entry.timer);
    entry.resolve(res);
    return true;
  }

  async function call<T = unknown>(action: string, params: Record<string, unknown> = {}): Promise<T> {
    let res: ApiResponse;
    if (config.mode === "http") {
      const url = `${config.httpApiUrl!.replace(/\/+$/, "")}/${action}`;
      const httpRes = await ctx.http.fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}) },
        body: JSON.stringify(params),
        signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(CALL_TIMEOUT_MS)]),
      });
      if (httpRes.status === 401 || httpRes.status === 403) throw new OneBotError(action, httpRes.status, "access token rejected");
      if (httpRes.status === 404) throw new OneBotError(action, 404, "action not supported by the implementation");
      if (!httpRes.ok) throw new OneBotError(action, httpRes.status, "HTTP error");
      res = (await httpRes.json()) as ApiResponse;
    } else {
      const socket = apiSocket;
      if (!socket) throw new OneBotError(action, -1, "the OneBot implementation is not connected");
      const echo = `tgseek-${++echoSeq}`;
      res = await new Promise<ApiResponse>((resolve, reject) => {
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
    if (res.status === "failed" || (res.retcode !== undefined && res.retcode !== 0 && res.retcode !== 1)) {
      throw new OneBotError(action, res.retcode ?? -1, res.wording || res.msg || "failed");
    }
    if (!((res.status === "ok" && res.retcode === 0) || (res.status === "async" && res.retcode === 1))) {
      throw new Error(`invalid OneBot response for ${action}`);
    }
    return res.data as T;
  }

  function failPending(reason: string): void {
    for (const [echo, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      pending.delete(echo);
    }
  }

  function rememberGroup(id: string, name: string) {
    if (!/^[1-9]\d{0,14}$/.test(id)) return;
    groups.set(id, name);
    rememberRoute(id, "group");
  }

  // One LRU across account switches. Storage is only a restart cache.
  let routes = new Map<string, Route & { persistedAt: number }>();
  let restored = false;

  function routeStorage(work: () => void) {
    try {
      work();
    } catch (err) {
      ctx.log.warn("onebot route storage unavailable; using memory", { err: errorMessage(err) });
    }
  }

  function forgetRoute(key: string) {
    routes.delete(key);
    routeStorage(() => ctx.storage.delete(key));
  }

  function pruneRoutes() {
    const now = Date.now();
    if (!restored) {
      restored = true;
      routeStorage(() => {
        for (const key of ctx.storage.keys("route:")) {
          const saved = ctx.storage.get<Route | RouteKind>(key);
          const route = typeof saved === "string" ? { kind: saved, expiresAt: now + ROUTE_TTL_MS } : saved;
          if (!route || !["group", "dm", "ambiguous"].includes(route.kind) || !(route.expiresAt > now) || key.startsWith("route:undefined:")) {
            forgetRoute(key);
            continue;
          }
          routes.set(key, { ...route, persistedAt: route.expiresAt - ROUTE_TTL_MS });
          if (typeof saved === "string") routeStorage(() => ctx.storage.set(key, route));
        }
      });
      routes = new Map([...routes].sort((a, b) => a[1].expiresAt - b[1].expiresAt));
    }
    for (const [key, route] of routes) {
      if (routes.size <= MAX_ROUTES && route.expiresAt > now) break;
      forgetRoute(key);
    }
  }

  function rememberRoute(id: string, kind: RouteKind) {
    if (!selfId) return;
    pruneRoutes();
    const key = `route:${selfId}:${id}`;
    const now = Date.now();
    const previous = routes.get(key);
    const route: Route = { kind: previous && previous.kind !== kind ? "ambiguous" : kind, expiresAt: now + ROUTE_TTL_MS };
    const cached = { ...route, persistedAt: previous?.kind === route.kind ? previous.persistedAt : -Infinity };
    routes.delete(key);
    routes.set(key, cached);
    pruneRoutes();
    if (now - cached.persistedAt < 86_400_000) return;
    routeStorage(() => {
      ctx.storage.set(key, route);
      cached.persistedAt = now;
    });
  }

  async function refreshGroups(connection = apiSocket) {
    const list = await call<Array<{ group_id: number | string; group_name?: string }>>("get_group_list");
    if (connection !== apiSocket) return;
    for (const g of list ?? []) rememberGroup(String(g.group_id), g.group_name ?? String(g.group_id));
  }

  async function refreshAccount(connection = apiSocket): Promise<void> {
    const info = await call<{ user_id: number | string; nickname?: string }>("get_login_info");
    if (connection !== apiSocket) return;
    const id = String(info.user_id);
    if (config.selfId && id !== config.selfId) throw new Error(`connected account ${id} is not the configured selfId ${config.selfId}`);
    if (id !== selfId) groups.clear();
    selfId = id;
    pruneRoutes();
    selfName = info.nickname || ctx.name;
    try {
      await refreshGroups(connection);
    } catch (err) {
      ctx.log.debug("onebot get_group_list failed", { err: errorMessage(err) });
    }
    if (connection !== apiSocket) return;
    ctx.reportStatus({ state: "connected", mode: config.mode, account: `${selfName} (${selfId})`, groups: groups.size });
  }

  // ------------------------------------------------------------ inbound

  function image(url: string): InboundImage {
    return {
      mime: "image/jpeg",
      async load(signal) {
        const res = await ctx.http.fetch(url, { signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]) });
        if (!res.ok) throw new Error(`QQ image download failed (HTTP ${res.status})`);
        const bytes = await readCapped(res, MAX_IMAGE_BYTES);
        return bytes;
      },
    };
  }

  /**
   * A voice, video or file of a message: downloaded from its URL, or through
   * the implementation (`get_file` base64/URL, then `get_group_file_url`).
   */
  function attachment(ref: MediaRef, groupId: string | undefined): InboundAttachment {
    const fetchUrl = async (url: string, signal?: AbortSignal) => {
      const res = await ctx.http.fetch(url, { signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]) });
      if (!res.ok) throw new Error(`QQ file download failed (HTTP ${res.status})`);
      return readCapped(res, MAX_FILE_BYTES);
    };
    return {
      kind: ref.kind,
      ...(ref.filename ? { filename: ref.filename } : {}),
      ...(ref.size !== undefined ? { size: ref.size } : {}),
      ...(ref.kind === "voice" ? { mime: "audio/amr" } : ref.kind === "video" ? { mime: "video/mp4" } : {}),
      async load(signal) {
        if (ref.size !== undefined && ref.size > MAX_FILE_BYTES) throw new Error(`file is larger than ${MAX_FILE_BYTES} bytes`);
        if (ref.url) return fetchUrl(ref.url, signal);
        const id = ref.fileId ?? ref.file;
        if (id) {
          const data = await call<{ base64?: string; url?: string; file_size?: number | string } | null>("get_file", { file_id: id, file: id }).catch(() => null);
          if (data?.base64) {
            if (data.base64.length > (MAX_FILE_BYTES * 4) / 3 + 4) throw new Error(`file is larger than ${MAX_FILE_BYTES} bytes`);
            return fromBase64(data.base64);
          }
          if (data?.url && /^https?:\/\//.test(data.url)) return fetchUrl(data.url, signal);
        }
        if (groupId && ref.fileId) {
          const data = await call<{ url?: string }>("get_group_file_url", { group_id: Number(groupId), file_id: ref.fileId, ...(ref.busid ? { busid: Number(ref.busid) } : {}) });
          if (data?.url && /^https?:\/\//.test(data.url)) return fetchUrl(data.url, signal);
        }
        throw new Error("the OneBot implementation offers no download for this file");
      },
    };
  }

  function senderName(ev: OneBotEvent): string {
    const name = ev.sender?.card || ev.sender?.nickname || String(ev.user_id);
    names.set(String(ev.user_id), name);
    return name;
  }

  function addPrompt(prompt: Prompt): void {
    const list = (prompts.get(prompt.chatId) ?? []).filter((p) => Date.now() - p.at < PROMPT_TTL_MS);
    list.push(prompt);
    prompts.set(prompt.chatId, list.slice(-20));
  }

  /** The prompt a numeric reply answers, newest first; verification prompts only for their member. */
  function findPrompt(chatId: string, userId: string, choice: number, replyId: string | undefined, privateChat: boolean): Prompt | undefined {
    const usable = (p: Prompt) => Date.now() - p.at < PROMPT_TTL_MS && choice <= p.data.length && (p.userId === undefined || p.userId === userId)
      && (p.userId !== undefined || p.data.some((d) => !d.startsWith("act:") || ctx.actions.lookup(d) !== null));
    const local = (prompts.get(chatId) ?? []).slice().reverse();
    if (replyId) {
      const replied = local.find((p) => p.messageId === replyId);
      return replied && usable(replied) ? replied : undefined;
    }
    const found = local.find(usable);
    if (found || !privateChat) return found;
    // A member muted in a group may answer their verification privately.
    for (const [, list] of prompts.entries()) {
      const match = list.slice().reverse().find((p) => p.userId === userId && usable(p));
      if (match) return match;
    }
    return undefined;
  }

  async function onMessage(ev: OneBotEvent): Promise<void> {
    const isGroup = ev.message_type === "group" && ev.group_id !== undefined;
    const anonymous = isGroup && (ev.sub_type === "anonymous" || ev.anonymous != null);
    // A flag can contain arbitrary characters and is only a grouping key, never a QQ account.
    const id = anonymous ? ev.anonymous?.id ?? (ev.anonymous?.flag ? sha256Hex(ev.anonymous.flag) : ev.user_id) : ev.user_id;
    if (id === undefined || ev.message_id === undefined) return;
    const userId = String(id);
    if (!anonymous && selfId && userId === selfId) return;
    const chatId = isGroup ? String(ev.group_id) : userId;
    const chatType: ChatType = isGroup ? "group" : "private";
    if (!/^[1-9]\d{0,14}$/.test(chatId)) return;
    if (isGroup) rememberGroup(chatId, groups.get(chatId) ?? chatId);
    else if (ev.message_type === "private") rememberRoute(chatId, "dm");
    else return;
    const segments: Segment[] = segmentsOf(ev.message ?? ev.raw_message ?? "");
    const nameOf = (qq: string) => (qq === selfId ? selfName : names.get(qq));
    const parsed = describe(segments, selfId, nameOf);
    const afterMention = textAfterMention(segments, selfId, nameOf);
    const name = anonymous ? ev.anonymous?.name || ev.sender?.nickname || "Anonymous" : senderName(ev);

    // Numeric replies press the listed options.
    const choice = numericChoice(segments.filter((s) => s.type === "text").map((s) => s.data.text ?? "").join(""));
    if (!anonymous && choice !== null) {
      const prompt = findPrompt(chatId, userId, choice, parsed.replyId, !isGroup);
      if (prompt) {
        const actionId = `ob:${++actionSeq}:${Date.now().toString(36)}`;
        actionTargets.set(actionId, { chatId: prompt.chatId, chatType: prompt.chatType, userId });
        await inbound.dispatch({ type: "action", action: {
          instanceId: ctx.instanceId, platform: PLATFORM, chatId: prompt.chatId, chatType: prompt.chatType, actionId,
          data: prompt.data[choice - 1]!, messageId: prompt.messageId,
          user: { id: userId, name, isBot: false }, timestampMs: (ev.time ?? Date.now() / 1000) * 1000,
        } });
        return;
      }
    }

    const muteKey = `${chatId}:${userId}`;
    const mutedUntil = isGroup && !anonymous ? softMuted.get(muteKey) : undefined;
    if (mutedUntil !== undefined) {
      if (mutedUntil > Date.now()) {
        await call("delete_msg", { message_id: Number(ev.message_id) }).catch(() => undefined);
        return;
      }
      softMuted.delete(muteKey);
    }

    let replyTo: InboundReplyTarget | undefined;
    if (parsed.replyId) {
      replyTo = { messageId: parsed.replyId };
      try {
        const original = await Promise.race([
          call<{ sender?: { user_id?: number; nickname?: string; card?: string }; message?: unknown; raw_message?: string }>("get_msg", { message_id: Number(parsed.replyId) }),
          sleep(3000).then(() => undefined),
        ]);
        if (original) {
          const body = describe(segmentsOf(original.message ?? original.raw_message ?? ""), selfId, nameOf);
          const author = original.sender?.user_id !== undefined ? String(original.sender.user_id) : undefined;
          replyTo = {
            messageId: parsed.replyId,
            text: body.text,
            ...(author ? { sender: { id: author, name: original.sender?.card || original.sender?.nickname || author, isBot: author === selfId }, fromSelf: author === selfId } : {}),
            ...(body.images.length ? { images: body.images.map((i) => image(i.url)) } : {}),
            ...(body.attachments.length ? { attachments: body.attachments.map((a) => attachment(a, isGroup ? chatId : undefined)) } : {}),
          };
        }
      } catch { /* reply context is best effort */ }
    }
    if (!parsed.text && !parsed.images.length && !parsed.attachments.length) return;
    await inbound.dispatch({ type: "message", message: {
      instanceId: ctx.instanceId,
      platform: PLATFORM,
      chatId,
      chatType,
      chatTitle: isGroup ? (groups.get(chatId) ?? chatId) : name,
      chatUsername: null,
      messageId: String(ev.message_id),
      sender: { id: userId, name, isBot: false, kind: anonymous ? "anonymous_member" : "user" },
      kind: (parsed.images.length || parsed.attachments.length) && !segments.some((s) => s.type === "text" && s.data.text?.trim()) ? "media" : "text",
      ...inboundLinks(segments.map(s => s.type === "share" ? s.data.url : undefined)),
      text: parsed.text || "[图片]",
      ...(replyTo ? { replyTo } : {}),
      mentionsSelf: parsed.mentionsSelf,
      ...(afterMention !== undefined ? { textAfterMention: afterMention } : {}),
      ...(parsed.images.length ? { images: parsed.images.map((i) => image(i.url)) } : {}),
      ...(parsed.attachments.length ? { attachments: parsed.attachments.map((a) => attachment(a, isGroup ? chatId : undefined)) } : {}),
      timestampMs: (ev.time ?? Date.now() / 1000) * 1000,
      raw: ev,
    } });
  }

  async function memberEvent(kind: "joined" | "left" | "join_request" | "self_added" | "self_removed", groupId: string, userId: string, operatorId?: string): Promise<void> {
    let name = names.get(userId) ?? userId;
    if (kind !== "self_added" && kind !== "self_removed") {
      try {
        const info = await call<{ nickname?: string; card?: string }>(kind === "join_request" || kind === "left" ? "get_stranger_info" : "get_group_member_info",
          kind === "join_request" || kind === "left" ? { user_id: Number(userId) } : { group_id: Number(groupId), user_id: Number(userId), no_cache: true });
        name = info.card || info.nickname || name;
        names.set(userId, name);
      } catch { /* the id is enough */ }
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
      ...(operatorId && operatorId !== userId && operatorId !== "0" ? { actor: { id: operatorId, name: names.get(operatorId) ?? operatorId, isBot: operatorId === selfId } } : {}),
      timestampMs: Date.now(),
    } });
  }

  async function onEvent(ev: OneBotEvent): Promise<void> {
    if (config.selfId && ev.self_id !== undefined && String(ev.self_id) !== config.selfId) return;
    switch (ev.post_type) {
      case "message":
        await onMessage(ev);
        return;
      case "notice": {
        const groupId = ev.group_id !== undefined ? String(ev.group_id) : undefined;
        const userId = ev.user_id !== undefined ? String(ev.user_id) : undefined;
        if (!groupId || !userId) return;
        const operator = ev.operator_id !== undefined ? String(ev.operator_id) : undefined;
        if (ev.notice_type === "group_increase") {
          if (userId === selfId) {
            rememberGroup(groupId, groupId);
            await memberEvent("self_added", groupId, userId, operator);
            return;
          }
          if (isBanned(groupId, userId)) {
            await call("set_group_kick", { group_id: Number(groupId), user_id: Number(userId), reject_add_request: false }).catch(() => undefined);
            return;
          }
          recentJoins.set(`${groupId}:${userId}`, Date.now());
          await memberEvent("joined", groupId, userId, operator);
        } else if (ev.notice_type === "group_decrease") {
          if (ev.sub_type === "kick_me" || userId === selfId) {
            groups.delete(groupId);
            if (selfId) forgetRoute(`route:${selfId}:${groupId}`);
            await memberEvent("self_removed", groupId, selfId ?? userId, operator);
            return;
          }
          softMuted.delete(`${groupId}:${userId}`);
          await memberEvent("left", groupId, userId, operator);
        } else if (ev.notice_type === "group_admin") {
          await inbound.dispatch({ type: "member", event: {
            instanceId: ctx.instanceId, platform: PLATFORM, chatId: groupId, chatType: "group", chatTitle: groups.get(groupId) ?? groupId, chatUsername: null,
            kind: "updated", user: { id: userId, name: names.get(userId) ?? userId, isBot: userId === selfId }, adminChanged: true, timestampMs: Date.now(),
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
        if (ev.meta_event_type === "lifecycle" && ev.self_id !== undefined) selfId ??= String(ev.self_id);
        return;
      default:
        return;
    }
  }

  /** One raw frame from a socket: an API response or an event. */
  async function onFrame(raw: string, acceptsResponses = true, propagate = false): Promise<void> {
    let data: ApiResponse & OneBotEvent;
    try {
      data = JSON.parse(raw) as ApiResponse & OneBotEvent;
    } catch {
      return;
    }
    if (acceptsResponses && onResponse(data)) return;
    if (data.post_type) {
      const identity = ["notice_type", "sub_type", "group_id", "user_id", "operator_id", "message_id", "flag", "time"]
        .map((field) => (data as Record<string, unknown>)[field]);
      const key = `${data.post_type}:${identity.some((value) => value !== undefined) ? JSON.stringify(identity) : raw.slice(0, 200)}`;
      if (eventReplay.has(key)) return;
      eventReplay.set(key, true);
      try { await onEvent(data); }
      catch (err) { eventReplay.delete(key); if (propagate) throw err; ctx.log.warn("onebot event failed", { err: errorMessage(err) }); }
    }
  }

  // ------------------------------------------------------------ outbound

  async function isGroupChat(chatId: string): Promise<boolean> {
    if (!/^[1-9]\d{0,14}$/.test(chatId)) throw new Error("unknown or ambiguous OneBot destination");
    if (!selfId) throw new Error("the OneBot account is not connected");
    pruneRoutes();
    const account = selfId;
    const key = `route:${account}:${chatId}`;
    if (!routes.has(key)) {
      await refreshGroups();
      const friends = await call<Array<{ user_id: number | string }>>("get_friend_list").catch(err => {
        ctx.log.debug("onebot get_friend_list failed", { err: errorMessage(err) });
        return undefined;
      });
      if (account !== selfId) throw new Error("OneBot account changed during destination lookup");
      if (Array.isArray(friends) && friends.some(friend => String(friend.user_id) === chatId)) rememberRoute(chatId, "dm");
    } else {
      rememberRoute(chatId, routes.get(key)!.kind);
    }
    const route = routes.get(key)?.kind;
    if (route === "group" || route === "dm") return route === "group";
    throw new Error("unknown or ambiguous OneBot destination");
  }

  async function pace(chatId: string): Promise<void> {
    const last = lastSendAt.get(chatId) ?? 0;
    const wait = last + config.segmentDelayMs - Date.now();
    if (wait > 0) await sleep(wait, ctx.signal);
    lastSendAt.set(chatId, Date.now());
  }

  async function sendSegments(chatId: string, segments: Segment[]): Promise<string> {
    await pace(chatId);
    const result = await isGroupChat(chatId)
      ? await call<{ message_id: number | string }>("send_group_msg", { group_id: Number(chatId), message: segments })
      : await call<{ message_id: number | string }>("send_private_msg", { user_id: Number(chatId), message: segments });
    return String(result.message_id);
  }

  const replySegment = (opts: OutboundOptions): Segment[] => (opts.replyTo ? [{ type: "reply", data: { id: opts.replyTo } }] : []);

  /** `upload_*_file` with base64:// is supported by NapCat, Lagrange.OneBot and LLOneBot (not by go-cqhttp). */
  async function uploadFile(chatId: string, file: { name: string; bytes: Uint8Array }, caption: string | undefined): Promise<string> {
    const base64 = `base64://${toBase64(file.bytes)}`;
    if (await isGroupChat(chatId)) await call("upload_group_file", { group_id: Number(chatId), file: base64, name: file.name });
    else await call("upload_private_file", { user_id: Number(chatId), file: base64, name: file.name });
    const notice = caption ? `${caption}\n[文件 ${file.name}]` : `[文件 ${file.name}]`;
    return sendSegments(chatId, [{ type: "text", data: { text: notice } }]);
  }

  /** The face the bot last set on a message (tgseek keeps one bot reaction per message). */
  const reactions = new TtlMap<string, string>(7 * 86_400_000, 20_000);

  function isBanned(groupId: string, userId: string): boolean {
    const until = ctx.storage.get<number>(`ban:${groupId}:${userId}`);
    if (until === undefined) return false;
    if (until !== 0 && until < Date.now()) {
      ctx.storage.delete(`ban:${groupId}:${userId}`);
      return false;
    }
    return true;
  }

  const port: ChannelMessagePort = {
    get identity() {
      return { platform: PLATFORM, id: selfId ?? ctx.instanceId, name: selfName };
    },

    async send(chatId: string, message: OutboundMessage, opts: OutboundOptions = {}) {
      const { text: body, data } = renderOptions(message.text, opts.buttons);
      const segments: Segment[] = [
        ...(opts.replyTo ? [{ type: "reply", data: { id: opts.replyTo } }] : []),
        { type: "text", data: { text: body } },
      ];
      const id = await sendSegments(chatId, segments);
      if (data.length) {
        const vf = /^vf:[^:]+:([^:]+):\d$/.exec(data[0]!);
        addPrompt({ chatId, chatType: await isGroupChat(chatId) ? "group" : "private", messageId: id, data, ...(vf ? { userId: vf[1] } : {}), at: Date.now() });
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
          ...(caption ? [{ type: "text", data: { text: `\n${caption}` } }] : []),
        ]);
      }
      return uploadFile(chatId, file, caption);
    },

    /**
     * Sends one media message as a base64 segment: `image` (photo, sticker,
     * animation), `record` (voice, audio), `video`; documents are uploaded as
     * group/private files. QQ sends voice and video alone, so their caption
     * follows as a separate message.
     */
    async sendMedia(chatId: string, media: OutboundMedia, opts: OutboundOptions = {}): Promise<string> {
      const file = `base64://${toBase64(media.bytes)}`;
      switch (media.kind) {
        case "photo":
        case "sticker":
        case "animation":
          return sendSegments(chatId, [
            ...replySegment(opts),
            { type: "image", data: { file, ...(media.kind === "sticker" ? { sub_type: "1" } : {}) } },
            ...(media.caption ? [{ type: "text", data: { text: `\n${media.caption}` } }] : []),
          ]);
        case "voice":
        case "audio":
        case "video": {
          // OneBot v11 has no thumbnail or track-metadata fields, so metadata is a bounded caption follow-up.
          const id = await sendSegments(chatId, [{ type: media.kind === "video" ? "video" : "record", data: { file } }]);
          const caption = mediaCaption(media);
          if (caption) {
            await sendSegments(chatId, [...replySegment({ replyTo: id }), { type: "text", data: { text: caption } }])
              .catch((err) => ctx.log.debug("onebot caption failed", { err: errorMessage(err) }));
          }
          return id;
        }
        default:
          return uploadFile(chatId, { name: media.filename, bytes: media.bytes }, media.caption);
      }
    },

    async react(_chatId: string, messageId: string, emoji: string | null): Promise<void> {
      const previous = reactions.get(messageId);
      const id = emoji?.trim() ? qqEmojiId(emoji) : null;
      if (id && previous === id) return;
      const like = async (emojiId: string, set: boolean) => {
        try {
          await call("set_msg_emoji_like", { message_id: Number(messageId), emoji_id: emojiId, set });
        } catch (err) {
          if (err instanceof OneBotError && (err.retcode === 404 || err.retcode === 1404)) {
            throw new Error("this OneBot implementation does not support message reactions (set_msg_emoji_like)");
          }
          throw err;
        }
      };
      if (previous) await like(previous, false).catch((err) => ctx.log.debug("onebot reaction removal failed", { err: errorMessage(err) }));
      if (id) {
        await like(id, true);
        reactions.set(messageId, id);
      } else {
        // QQ offers no list of the bot's own reactions: only one tgseek set can be removed.
        reactions.delete(messageId);
      }
    },

    directory: {
      async lookupChat(query) {
        if (!/^\d{5,12}$/.test(query)) return null;
        try {
          const info = await call<{ group_id: number; group_name?: string }>("get_group_info", { group_id: Number(query) });
          if (String(info.group_id) !== query) return null;
          rememberGroup(query, info.group_name ?? query);
          return { chatId: query, chatType: "group", title: info.group_name ?? query };
        } catch {
          return null;
        }
      },
      async getMember(chatId, userId) {
        try {
          const info = await call<{ user_id: number; nickname?: string; card?: string; role?: string; shut_up_timestamp?: number }>(
            "get_group_member_info", { group_id: Number(chatId), user_id: Number(userId), no_cache: true });
          const muted = (info.shut_up_timestamp ?? 0) * 1000 > Date.now() || (softMuted.get(`${chatId}:${userId}`) ?? 0) > Date.now();
          const status: ChannelMember["status"] = info.role === "owner" ? "owner" : info.role === "admin" ? "admin" : muted ? "restricted" : "member";
          return { id: userId, name: info.card || info.nickname || userId, isBot: userId === selfId, status };
        } catch {
          return { id: userId, name: names.get(userId) ?? userId, isBot: false, status: isBanned(chatId, userId) ? "banned" : "left" };
        }
      },
      async listAdministrators(chatId) {
        const list = await call<Array<{ user_id: number; nickname?: string; card?: string; role?: string }>>("get_group_member_list", { group_id: Number(chatId) });
        return (list ?? []).filter((m) => m.role === "owner" || m.role === "admin").map((m) => ({
          id: String(m.user_id), name: m.card || m.nickname || String(m.user_id), isBot: String(m.user_id) === selfId,
          status: m.role === "owner" ? "owner" as const : "admin" as const,
        }));
      },
    },
  };

  // Other instances share the SDK quota. Give a moderation record priority over cached routing.
  function saveModeration(key: string, value: number | true | "unverified") {
    try {
      ctx.storage.set(key, value);
    } catch (err) {
      if (!(err instanceof PluginStorageError)) throw err;
      for (const route of routes.keys()) {
        if (!ctx.storage.delete(route)) continue;
        ctx.storage.set(key, value);
        return;
      }
      throw err;
    }
  }

  const modPort: OneBotModeration = {
    async mute(chatId, userId, untilMs) {
      // A member who just joined gets a soft mute so they can still answer the verification.
      if (config.verifyMuteMode === "soft" && recentJoins.has(`${chatId}:${userId}`) && untilMs === undefined) {
        softMuted.set(`${chatId}:${userId}`, Date.now() + 24 * 3_600_000);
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
        if (!soft) throw err;
      }
    },
    async ban(chatId, userId, opts = {}) {
      // QQ has no timed ban: kick, refuse new join requests, and re-kick while the local ban lasts.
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
      if (mode === "links") throw new Error("QQ groups cannot restrict links only");
      const info = await call<{ whole_ban?: boolean; is_whole_ban?: boolean; group_all_shut?: number }>("get_group_info", { group_id: Number(chatId), no_cache: true });
      const wholeBan = Number.isFinite(info?.group_all_shut) ? info.group_all_shut !== 0 : info?.whole_ban ?? info?.is_whole_ban;
      if (wholeBan === true) return { wholeBan };
      if (typeof wholeBan !== "boolean") {
        ctx.log.warn("onebot cannot verify a pre-existing group mute; restoring this lock may also clear an admin mute");
      }
      await call("set_group_whole_ban", { group_id: Number(chatId), enable: true });
      saveModeration(`lock:${chatId}`, wholeBan === false ? true : "unverified");
      return { wholeBan: false };
    },
    async unlockChat(chatId, snapshot) {
      const lock = ctx.storage.get(`lock:${chatId}`);
      if ((snapshot as { wholeBan?: boolean } | null)?.wholeBan || (lock !== true && lock !== "unverified")) return;
      if (lock === "unverified") ctx.log.warn("onebot clearing a bot-requested group mute; the prior admin mute state was unavailable");
      await call("set_group_whole_ban", { group_id: Number(chatId), enable: false });
      ctx.storage.delete(`lock:${chatId}`);
    },
    async approveJoinRequest(chatId, userId) {
      const flag = joinRequests.get(`${chatId}:${userId}`);
      if (!flag) throw new Error("the join request is unknown or expired");
      await call("set_group_add_request", { flag, sub_type: "add", type: "add", approve: true });
      joinRequests.delete(`${chatId}:${userId}`);
    },
    async declineJoinRequest(chatId, userId) {
      const flag = joinRequests.get(`${chatId}:${userId}`);
      if (!flag) throw new Error("the join request is unknown or expired");
      await call("set_group_add_request", { flag, sub_type: "add", type: "add", approve: false, reason: "验证未通过" });
      joinRequests.delete(`${chatId}:${userId}`);
    },
    async pin(_chatId, messageId) {
      await call("set_essence_msg", { message_id: Number(messageId) });
    },
    async unpin(_chatId, messageId) {
      await call("delete_essence_msg", { message_id: Number(messageId) });
    },
  };

  // ------------------------------------------------------------ transports

  async function forwardLoop(signal: AbortSignal, first: { resolve(): void; reject(err: Error): void }): Promise<void> {
    const retry = new ReconnectBackoff();
    let settled = false;
    while (!signal.aborted) {
      let connectedAt: number | undefined;
      let ws: WebSocket | undefined;
      try {
        ws = deps.connect
          ? deps.connect(config.url!)
          : openSocket(config.url!, {
            hosts: ["*"], proxyMode: ctx.proxyMode, ws: (ctx as { ws?: ChannelWebSocketLike }).ws,
            ...(accessToken ? { headers: { authorization: `Bearer ${accessToken}` } } : {}),
          });
        const socket = ws;
        const connection = { send: (data: string) => socket.send(data), close: () => socket.close() };
        socket.addEventListener("message", (ev) => {
          if (apiSocket === connection) void onFrame(socketText((ev as MessageEvent).data));
        });
        socket.addEventListener("close", () => {
          if (apiSocket === connection) failPending("the OneBot connection closed");
        });
        await socketOpened(socket, signal);
        apiSocket = connection;
        await abortable(refreshAccount(), signal);
        connectedAt = Date.now();
        if (!settled) { settled = true; first.resolve(); }
        await socketClosed(socket, signal);
      } catch (err) {
        if (signal.aborted) break;
        ctx.log.warn("onebot forward connection failed", { err: errorMessage(err) });
        try { ws?.close(); } catch { /* ignore */ }
        if (!settled) { settled = true; first.reject(err instanceof Error ? err : new Error(String(err))); return; }
      } finally {
        ws?.close();
        apiSocket = undefined;
        failPending("the OneBot connection closed");
      }
      if (signal.aborted) break;
      ctx.reportStatus({ state: "reconnecting", mode: "forward" });
      await sleep(retry.next(connectedAt, Date.now(), 30_000), signal).catch(() => undefined);
    }
  }

  const adapter: ChannelAdapter = {
    port,
    modPort,
    tools: createOneBotTools({ instanceId: ctx.instanceId, call, selfId: () => selfId, rememberGroup }),
    interactionPort: {
      async answerAction(actionId, textValue) {
        const target = actionTargets.get(actionId);
        if (!target || !textValue) return;
        const segments: Segment[] = target.chatType === "group"
          ? [{ type: "at", data: { qq: target.userId } }, { type: "text", data: { text: ` ${textValue}` } }]
          : [{ type: "text", data: { text: textValue } }];
        await sendSegments(target.chatId, segments).catch((err) => ctx.log.debug("onebot answer failed", { err: errorMessage(err) }));
      },
    },

    isRunning: () => running && (config.mode === "http" || apiSocket !== undefined),

    async start(sink) {
      ctx.signal.throwIfAborted();
      inbound.attach(sink);
      stopper = new AbortController();
      const signal = AbortSignal.any([stopper.signal, ctx.signal]);
      if (config.mode === "forward") {
        const first = Promise.withResolvers<void>();
        loop = forwardLoop(signal, first);
        try {
          await waitReady(first.promise, loop, signal);
          signal.throwIfAborted();
        } catch (err) {
          stopper.abort(err);
          void loop?.catch(() => undefined);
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
      await loop?.catch(() => undefined);
      loop = undefined;
      apiSocket = undefined;
      failPending("instance stopped");
      inbound.detach();
    },

    async handleWebhook(req) {
      if (config.mode !== "http" || !signatureSecret) return text("this instance does not take HTTP POST events", 404);
      if (req.method !== "POST") return text("method not allowed", 405);
      const raw = await req.text();
      if (!(await verifyOneBotSignature(signatureSecret, raw, req.headers.get("x-signature") ?? ""))) return text("invalid signature", 401);
      if (config.selfId && req.headers.get("x-self-id") && req.headers.get("x-self-id") !== config.selfId) return text("unexpected account", 403);
      try { await onFrame(raw, false, true); return new Response(null, { status: 204 }); }
      catch (err) { ctx.log.warn("onebot HTTP event failed", { err: errorMessage(err) }); return text("retry", 500); }
    },

    handleWebSocketUpgrade(req): ChannelSocketHandlers | null {
      if (config.mode !== "reverse" || !accessToken) return null;
      const given = tokenOf(req);
      if (given === undefined || !safeEqual(given, accessToken)) return null;
      const role = (req.headers.get("x-client-role") ?? "Universal").toLowerCase();
      if (!["universal", "api", "event"].includes(role)) return null;
      const headerSelf = req.headers.get("x-self-id") ?? undefined;
      if (config.selfId && headerSelf && headerSelf !== config.selfId) return null;
      let connection: typeof apiSocket;
      return {
        open(socket: ChannelSocket) {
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
            void refreshAccount(connection).catch((err) => {
              if (apiSocket !== connection) return;
              ctx.log.warn("onebot reverse connection refused", { err: errorMessage(err) });
              ctx.reportStatus({ state: "error", mode: "reverse", error: errorMessage(err).slice(0, 200) });
              socket.close(4003, "account mismatch");
            });
          }
        },
        message(_socket, data) {
          if (role !== "event" && apiSocket !== connection) return;
          void onFrame(typeof data === "string" ? data : new TextDecoder().decode(data), role !== "event");
        },
        close() {
          if (connection && apiSocket === connection) {
            apiSocket = undefined;
            failPending("the OneBot connection closed");
            ctx.reportStatus({ state: "waiting", mode: "reverse", endpoint: ctx.wsPath });
          }
        },
      };
    },
  };
  return adapter;
}

export const oneBotDriver = defineChannelDriver<OneBotConfig>({
  platform: PLATFORM,
  name: "OneBot v11 (QQ)",
  description: "OneBot v11: forward or reverse WebSocket or HTTP POST, numbered replies for buttons, join verification, group moderation, media, reactions and native tools.",
  capabilities: CAPABILITIES,
  instanceConfigSchema: OneBotConfig,
  createInstance: (ctx) => createOneBotInstance(ctx),
});

export default definePlugin({
  id: "channel-onebot",
  name: "OneBot v11 (QQ)",
  description: "Connect QQ bots through OneBot v11 (NapCat, Lagrange, LLOneBot, go-cqhttp): WebSocket or HTTP, numbered replies, join verification, moderation, media, reactions and QQ-native tools.",
  names: { "zh-CN": "QQ 通道（OneBot v11）" },
  descriptions: { "zh-CN": "通过正向或反向 WebSocket、HTTP 接入 OneBot v11 机器人，支持数字选项回复、入群验证、群管理和图片收发。" },
  version: "2.1.2",
  risk: "elevated",
  category: "channel",
  permissions: {
    channel: [PLATFORM],
    // The implementation runs wherever the operator puts it; QQ images come from Tencent CDNs.
    network: ["*"],
    secrets: ["onebot_access_token", "onebot_secret"],
    storage: ["plugin"],
    tools: [...ONEBOT_TOOL_NAMES],
  },
  setup(api) {
    api.channel(oneBotDriver);
  },
});
