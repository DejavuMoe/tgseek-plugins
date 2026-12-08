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
 */
import {
  defineChannelDriver,
  definePlugin,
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
  type InboundImage,
  type InboundReplyTarget,
  type OutboundMessage,
  type OutboundOptions,
} from "@tgseek/sdk";
import {
  backoffMs, errorMessage, hmacHex, Inbound, openSocket, readCapped, safeEqual, sleep, socketClosed, socketOpened, socketText, text, toBase64, TtlMap, type ChannelWebSocketLike,
} from "../../../lib/common.ts";
import { describe, numericChoice, segmentsOf, type Segment } from "./segments.ts";

export const PLATFORM = "onebot";
export const MAX_MESSAGE = 3000;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const CALL_TIMEOUT_MS = 30_000;
const MAX_BAN_SEC = 30 * 86_400 - 60;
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
  const groups = new Map<string, string>();
  const prompts = new Map<string, Prompt[]>();
  const actionTargets = new TtlMap<string, { chatId: string; chatType: ChatType; userId: string }>(15 * 60_000);
  const recentJoins = new TtlMap<string, number>(SOFT_MUTE_WINDOW_MS);
  const softMuted = new Map<string, number>();
  const joinRequests = new TtlMap<string, string>(86_400_000);
  const names = new TtlMap<string, string>(3_600_000, 5000);
  const lastSendAt = new Map<string, number>();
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
      res = (await httpRes.json().catch(() => ({ status: "failed", retcode: httpRes.status }))) as ApiResponse;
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
    return res.data as T;
  }

  function failPending(reason: string): void {
    for (const [echo, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      pending.delete(echo);
    }
  }

  async function refreshAccount(): Promise<void> {
    const info = await call<{ user_id: number | string; nickname?: string }>("get_login_info");
    const id = String(info.user_id);
    if (config.selfId && id !== config.selfId) throw new Error(`connected account ${id} is not the configured selfId ${config.selfId}`);
    selfId = id;
    selfName = info.nickname || ctx.name;
    try {
      const list = await call<Array<{ group_id: number | string; group_name?: string }>>("get_group_list");
      for (const g of list ?? []) groups.set(String(g.group_id), g.group_name ?? String(g.group_id));
    } catch (err) {
      ctx.log.debug("onebot get_group_list failed", { err: errorMessage(err) });
    }
    ctx.reportStatus({ state: "connected", mode: config.mode, account: `${selfName} (${selfId})`, groups: groups.size });
  }

  // ------------------------------------------------------------ inbound

  function image(url: string): InboundImage {
    return {
      mime: "image/jpeg",
      async load(signal) {
        const res = await ctx.http.fetch(url, { signal });
        if (!res.ok) throw new Error(`QQ image download failed (HTTP ${res.status})`);
        const bytes = await readCapped(res, MAX_IMAGE_BYTES);
        return bytes;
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
      if (replied && usable(replied)) return replied;
    }
    const found = local.find(usable);
    if (found || !privateChat) return found;
    // A member muted in a group may answer their verification privately.
    for (const list of prompts.values()) {
      const match = list.slice().reverse().find((p) => p.userId === userId && usable(p));
      if (match) return match;
    }
    return undefined;
  }

  async function onMessage(ev: OneBotEvent): Promise<void> {
    if (ev.user_id === undefined || ev.message_id === undefined) return;
    const userId = String(ev.user_id);
    if (selfId && userId === selfId) return;
    const isGroup = ev.message_type === "group" && ev.group_id !== undefined;
    const chatId = isGroup ? String(ev.group_id) : userId;
    const chatType: ChatType = isGroup ? "group" : "private";
    if (isGroup && !groups.has(chatId)) groups.set(chatId, chatId);
    const segments: Segment[] = segmentsOf(ev.message ?? ev.raw_message ?? "");
    const nameOf = (qq: string) => (qq === selfId ? selfName : names.get(qq));
    const parsed = describe(segments, selfId, nameOf);
    const name = senderName(ev);

    // Numeric replies press the listed options.
    const choice = numericChoice(segments.filter((s) => s.type === "text").map((s) => s.data.text ?? "").join(""));
    if (choice !== null) {
      const prompt = findPrompt(chatId, userId, choice, parsed.replyId, !isGroup);
      if (prompt) {
        const actionId = `ob:${++actionSeq}:${Date.now().toString(36)}`;
        actionTargets.set(actionId, { chatId: prompt.chatId, chatType: prompt.chatType, userId });
        await inbound.emit({ type: "action", action: {
          instanceId: ctx.instanceId, platform: PLATFORM, chatId: prompt.chatId, chatType: prompt.chatType, actionId,
          data: prompt.data[choice - 1]!, messageId: prompt.messageId,
          user: { id: userId, name, isBot: false }, timestampMs: (ev.time ?? Date.now() / 1000) * 1000,
        } });
        return;
      }
    }

    const muteKey = `${chatId}:${userId}`;
    const mutedUntil = isGroup ? softMuted.get(muteKey) : undefined;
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
          };
        }
      } catch { /* reply context is best effort */ }
    }
    if (!parsed.text && !parsed.images.length) return;
    await inbound.emit({ type: "message", message: {
      instanceId: ctx.instanceId,
      platform: PLATFORM,
      chatId,
      chatType,
      chatTitle: isGroup ? (groups.get(chatId) ?? chatId) : name,
      chatUsername: null,
      messageId: String(ev.message_id),
      sender: { id: userId, name, isBot: false, kind: ev.sub_type === "anonymous" ? "anonymous_admin" : "user" },
      kind: parsed.images.length && !segments.some((s) => s.type === "text" && s.data.text?.trim()) ? "media" : "text",
      text: parsed.text || "[图片]",
      ...(replyTo ? { replyTo } : {}),
      mentionsSelf: parsed.mentionsSelf,
      ...(parsed.images.length ? { images: parsed.images.map((i) => image(i.url)) } : {}),
      ...(parsed.attachments.length ? { attachments: parsed.attachments } : {}),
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
    await inbound.emit({ type: "member", event: {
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
            groups.set(groupId, groupId);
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
            await memberEvent("self_removed", groupId, selfId ?? userId, operator);
            return;
          }
          softMuted.delete(`${groupId}:${userId}`);
          await memberEvent("left", groupId, userId, operator);
        } else if (ev.notice_type === "group_admin") {
          await inbound.emit({ type: "member", event: {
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
  async function onFrame(raw: string): Promise<void> {
    let data: ApiResponse & OneBotEvent;
    try {
      data = JSON.parse(raw) as ApiResponse & OneBotEvent;
    } catch {
      return;
    }
    if (onResponse(data)) return;
    if (data.post_type) await onEvent(data).catch((err) => ctx.log.warn("onebot event failed", { err: errorMessage(err) }));
  }

  // ------------------------------------------------------------ outbound

  const isGroupChat = (chatId: string) => groups.has(chatId);

  async function pace(chatId: string): Promise<void> {
    const last = lastSendAt.get(chatId) ?? 0;
    const wait = last + config.segmentDelayMs - Date.now();
    if (wait > 0) await sleep(wait, ctx.signal);
    lastSendAt.set(chatId, Date.now());
  }

  async function sendSegments(chatId: string, segments: Segment[]): Promise<string> {
    await pace(chatId);
    const result = isGroupChat(chatId)
      ? await call<{ message_id: number | string }>("send_group_msg", { group_id: Number(chatId), message: segments })
      : await call<{ message_id: number | string }>("send_private_msg", { user_id: Number(chatId), message: segments });
    return String(result.message_id);
  }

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
        addPrompt({ chatId, chatType: isGroupChat(chatId) ? "group" : "private", messageId: id, data, ...(vf ? { userId: vf[1] } : {}), at: Date.now() });
      }
      return id;
    },

    async deleteMessage(_chatId, messageId) {
      try {
        await call("delete_msg", { message_id: Number(messageId) });
        return true;
      } catch (err) {
        ctx.log.debug("onebot delete_msg failed", { err: errorMessage(err) });
        return false;
      }
    },

    async sendDocument(chatId, file, caption, opts = {}) {
      const base64 = `base64://${toBase64(file.bytes)}`;
      if (/\.(?:png|jpe?g|gif|webp|bmp)$/i.test(file.name)) {
        return sendSegments(chatId, [
          ...(opts.replyTo ? [{ type: "reply", data: { id: opts.replyTo } }] : []),
          { type: "image", data: { file: base64 } },
          ...(caption ? [{ type: "text", data: { text: `\n${caption}` } }] : []),
        ]);
      }
      // `upload_*_file` with base64:// is supported by NapCat, Lagrange.OneBot and LLOneBot (not by go-cqhttp).
      if (isGroupChat(chatId)) await call("upload_group_file", { group_id: Number(chatId), file: base64, name: file.name });
      else await call("upload_private_file", { user_id: Number(chatId), file: base64, name: file.name });
      const notice = caption ? `${caption}\n[文件 ${file.name}]` : `[文件 ${file.name}]`;
      return sendSegments(chatId, [{ type: "text", data: { text: notice } }]);
    },

    directory: {
      async lookupChat(query) {
        if (!/^\d{5,12}$/.test(query)) return null;
        try {
          const info = await call<{ group_id: number; group_name?: string }>("get_group_info", { group_id: Number(query) });
          groups.set(query, info.group_name ?? query);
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
      ctx.storage.set(`ban:${chatId}:${userId}`, opts.untilMs ?? 0);
      softMuted.delete(`${chatId}:${userId}`);
      // QQ has no timed ban: kick, refuse new join requests, and re-kick while the local ban lasts.
      await call("set_group_kick", { group_id: Number(chatId), user_id: Number(userId), reject_add_request: !opts.untilMs });
    },
    async unban(chatId, userId) {
      ctx.storage.delete(`ban:${chatId}:${userId}`);
    },
    async kick(chatId, userId) {
      softMuted.delete(`${chatId}:${userId}`);
      await call("set_group_kick", { group_id: Number(chatId), user_id: Number(userId), reject_add_request: false });
    },
    async lockChat(chatId, mode) {
      if (mode === "links") throw new Error("QQ groups cannot restrict links only");
      await call("set_group_whole_ban", { group_id: Number(chatId), enable: true });
      return { wholeBan: false };
    },
    async unlockChat(chatId) {
      await call("set_group_whole_ban", { group_id: Number(chatId), enable: false });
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
    let failures = 0;
    let settled = false;
    while (!signal.aborted) {
      let ws: WebSocket | undefined;
      try {
        ws = deps.connect
          ? deps.connect(config.url!)
          : openSocket(config.url!, {
            hosts: ["*"], proxyMode: ctx.proxyMode, ws: (ctx as { ws?: ChannelWebSocketLike }).ws,
            ...(accessToken ? { headers: { authorization: `Bearer ${accessToken}` } } : {}),
          });
        const socket = ws;
        socket.addEventListener("message", (ev) => void onFrame(socketText((ev as MessageEvent).data)));
        await socketOpened(socket, signal);
        apiSocket = { send: (data) => socket.send(data), close: () => socket.close() };
        await refreshAccount();
        failures = 0;
        if (!settled) { settled = true; first.resolve(); }
        await socketClosed(socket, signal);
      } catch (err) {
        if (signal.aborted) break;
        failures++;
        ctx.log.warn("onebot forward connection failed", { err: errorMessage(err), failures });
        try { ws?.close(); } catch { /* ignore */ }
        if (!settled) { settled = true; first.reject(err instanceof Error ? err : new Error(String(err))); return; }
      } finally {
        apiSocket = undefined;
        failPending("the OneBot connection closed");
      }
      if (signal.aborted) break;
      ctx.reportStatus({ state: "reconnecting", mode: "forward" });
      await sleep(backoffMs(failures, 30_000), signal).catch(() => undefined);
    }
  }

  const adapter: ChannelAdapter = {
    port,
    modPort,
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

    isRunning: () => running,

    async start(sink) {
      inbound.attach(sink);
      stopper = new AbortController();
      const signal = AbortSignal.any([stopper.signal, ctx.signal]);
      if (config.mode === "forward") {
        const first = Promise.withResolvers<void>();
        loop = forwardLoop(signal, first);
        try {
          await first.promise;
        } catch (err) {
          stopper.abort(err);
          await loop.catch(() => undefined);
          loop = undefined;
          throw err;
        }
      } else if (config.mode === "http") {
        await refreshAccount();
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
      void onFrame(raw);
      return new Response(null, { status: 204 });
    },

    handleWebSocketUpgrade(req): ChannelSocketHandlers | null {
      if (config.mode !== "reverse" || !accessToken) return null;
      const given = tokenOf(req);
      if (given === undefined || !safeEqual(given, accessToken)) return null;
      const role = (req.headers.get("x-client-role") ?? "Universal").toLowerCase();
      if (!["universal", "api", "event"].includes(role)) return null;
      const headerSelf = req.headers.get("x-self-id") ?? undefined;
      if (config.selfId && headerSelf && headerSelf !== config.selfId) return null;
      return {
        open(socket: ChannelSocket) {
          if (headerSelf) selfId = headerSelf;
          if (role !== "event") {
            apiSocket?.close();
            apiSocket = { send: (data) => socket.send(data), close: () => socket.close(1000, "replaced") };
            void refreshAccount().catch((err) => {
              ctx.log.warn("onebot reverse connection refused", { err: errorMessage(err) });
              ctx.reportStatus({ state: "error", mode: "reverse", error: errorMessage(err).slice(0, 200) });
              socket.close(4003, "account mismatch");
            });
          }
        },
        message(_socket, data) {
          void onFrame(typeof data === "string" ? data : new TextDecoder().decode(data));
        },
        close(socket) {
          if (role !== "event" && apiSocket) {
            apiSocket = undefined;
            failPending("the OneBot connection closed");
            ctx.reportStatus({ state: "waiting", mode: "reverse", endpoint: ctx.wsPath });
          }
          void socket;
        },
      };
    },
  };
  return adapter;
}

export const oneBotDriver = defineChannelDriver<OneBotConfig>({
  platform: PLATFORM,
  name: "OneBot v11 (QQ)",
  description: "OneBot v11: forward or reverse WebSocket or HTTP POST, numbered replies for buttons, join verification and group moderation.",
  capabilities: CAPABILITIES,
  instanceConfigSchema: OneBotConfig,
  createInstance: (ctx) => createOneBotInstance(ctx),
});

export default definePlugin({
  id: "channel-onebot",
  name: "OneBot v11 (QQ)",
  description: "Connect QQ bots through OneBot v11 (NapCat, Lagrange, LLOneBot, go-cqhttp): WebSocket or HTTP, numbered replies, join verification and moderation.",
  version: "1.0.0",
  risk: "elevated",
  category: "channel",
  permissions: {
    channel: [PLATFORM],
    // The implementation runs wherever the operator puts it; QQ images come from Tencent CDNs.
    network: ["*"],
    secrets: ["onebot_access_token", "onebot_secret"],
    storage: ["plugin"],
  },
  setup(api) {
    api.channel(oneBotDriver);
  },
});
