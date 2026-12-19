/**
 * WeCom AI Bot (智能机器人) over the long connection
 * (`wss://openws.work.weixin.qq.com`): no public URL and no IP allow-list.
 *
 * - `aibot_subscribe` authenticates with the bot id and its long-connection
 *   secret; `ping` keeps the connection alive every 30 s. Every command is
 *   acknowledged with `{ headers: { req_id }, errcode, errmsg }`.
 * - `aibot_msg_callback` delivers a message (`text`, `image`, `mixed`,
 *   `voice`, with an optional `quote`); its `req_id` is the handle of the
 *   reply: `aibot_respond_msg` streams (`msgtype: "stream"`, same `stream.id`
 *   until `finish: true`) or answers with a template card.
 * - `aibot_event_callback` delivers template card button presses;
 *   `aibot_respond_update_msg` updates the pressed card.
 * - `aibot_send_msg` pushes a message without a callback (scheduled jobs).
 * - Files and videos arrive as encrypted downloads (per-URL `aeskey`); voice
 *   arrives already transcribed.
 *
 * Group messages reach the bot only when they @-mention it. The long
 * connection can only send Markdown, text, stream and template card
 * messages, so this mode offers no `sendMedia` (the core reports media as
 * unsupported); a self-built app (`mode: app`) can send media.
 */
import type {
  ButtonRows, ChannelAdapter, ChannelInstanceContext, ChannelMessagePort, InboundAttachment, InboundImage, InboundMessage, OutboundMessage, OutboundOptions,
} from "@tgseek/sdk";
import {
  abortable, ReconnectBackoff, waitReady, clip, errorMessage, flatButtons, Inbound, isRawId, openSocket, readCapped, sleep, socketClosed, socketOpened, socketText, text, TtlMap, type ChannelWebSocketLike,
} from "../../../lib/common.ts";
import { decryptWeComMedia } from "./crypto.ts";
import { MAX_FILE_BYTES, MAX_IMAGE_BYTES, MAX_PUSH_BYTES, MAX_STREAM_BYTES, newId, PLATFORM, render, splitBytes } from "./format.ts";
import type { WeComConfig } from "./index.ts";
import { createWeComTools, type WeComCard } from "./tools.ts";

/** Hosts a long connection may open (the plugin's `permissions.network`). */
export const AIBOT_SOCKET_HOSTS = ["openws.work.weixin.qq.com", "*.work.weixin.qq.com", "*.weixin.qq.com"] as const;
const HEARTBEAT_MS = 30_000;
const ACK_TIMEOUT_MS = 10_000;
/** A callback `req_id` stays usable for replies for a few minutes; tgseek keeps it 9. */
const REPLY_TTL_MS = 9 * 60_000;
const ACTION_TTL_MS = 5 * 60_000;
const DRAFT_INTERVAL_MS = 300;
const MAX_BUTTONS = 6;

export interface AiBotFrame {
  cmd?: string;
  headers?: { req_id?: string };
  body?: Record<string, unknown>;
  errcode?: number;
  errmsg?: string;
}

interface AiBotItem {
  msgtype?: string;
  text?: { content?: string };
  image?: { url?: string; aeskey?: string };
  voice?: { content?: string };
  file?: { url?: string; aeskey?: string; filename?: string; file_name?: string };
  video?: { url?: string; aeskey?: string };
}

export interface AiBotMessage extends AiBotItem {
  msgid?: string;
  aibotid?: string;
  chatid?: string;
  chattype?: "single" | "group";
  from?: { userid?: string };
  create_time?: number;
  mixed?: { msg_item?: AiBotItem[]; items?: AiBotItem[] };
  quote?: AiBotItem & { mixed?: { msg_item?: AiBotItem[]; items?: AiBotItem[] } };
  event?: { eventtype?: string; template_card_event?: { card_type?: string; event_key?: string; task_id?: string }; [k: string]: unknown };
  eventtype?: string;
  event_key?: string;
  task_id?: string;
  response_code?: string;
}

interface Reply {
  reqId: string;
  streamId?: string;
}

interface PressedCard {
  reqId: string;
  taskId?: string;
  responseCode?: string;
}

export interface AiBotDeps {
  connect?: (url: string) => WebSocket;
  heartbeatMs?: number;
}

export class WeComAckError extends Error {
  override name = "WeComAckError";
  constructor(readonly cmd: string, readonly errcode: number, errmsg: string) {
    super(`WeCom ${cmd} failed: ${errcode} ${errmsg}`);
  }
}

/** Strips a leading `@Bot` mention (WeCom only delivers group messages that @-mention the bot). */
export function stripMention(content: string): string {
  return content.replace(/^\s*@\S+(?:\s+|$)/, "").trim();
}

export function createAiBotInstance(ctx: ChannelInstanceContext<WeComConfig>, deps: AiBotDeps = {}): ChannelAdapter {
  const config = ctx.config;
  const botId = config.botId!;
  const secret = ctx.secrets.resolve(config.botSecretSecret!);
  const inbound = new Inbound(ctx);
  const seen = new TtlMap<string, true>(30 * 60_000, 20_000);
  /** The latest callback of each chat (and of each message id) that may still be answered. */
  const replies = new TtlMap<string, Reply>(REPLY_TTL_MS, 5000);
  const repliesByMsg = new TtlMap<string, Reply>(REPLY_TTL_MS, 5000);
  const chatTypes = new TtlMap<string, 1 | 2>(24 * 60 * 60_000, 5000);
  const pressed = new TtlMap<string, PressedCard>(ACTION_TTL_MS, 5000);
  const drafts = new TtlMap<string, Reply>(REPLY_TTL_MS);
  const activeDraft = new TtlMap<string, Reply>(REPLY_TTL_MS);
  const draftTimes = new TtlMap<string, number>(10 * 60_000, 5000);
  const pending = new Map<string, { cmd: string; resolve(frame: AiBotFrame): void; reject(err: Error): void; timer: ReturnType<typeof setTimeout> }>();
  let socket: WebSocket | undefined;
  let running = false;
  let stopper: AbortController | undefined;
  let loop: Promise<void> | undefined;

  // ---------------------------------------------------------------- commands

  function rejectPending(err: Error): void {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
      pending.delete(id);
    }
  }

  /** Sends one command on `ws` and resolves with its acknowledgement (errcode 0). */
  function request(ws: WebSocket, cmd: string, body: Record<string, unknown> | undefined, reqId = newId()): Promise<AiBotFrame> {
    return new Promise((resolve, reject) => {
      if (ws.readyState !== WebSocket.OPEN) return reject(new Error("the WeCom AI Bot long connection is not open"));
      const timer = setTimeout(() => {
        pending.delete(reqId);
        reject(new Error(`WeCom ${cmd} was not acknowledged in time`));
      }, ACK_TIMEOUT_MS);
      (timer as { unref?: () => void }).unref?.();
      pending.set(reqId, { cmd, resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ cmd, headers: { req_id: reqId }, ...(body ? { body } : {}) }));
      } catch (err) {
        clearTimeout(timer);
        pending.delete(reqId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  function send(cmd: string, body: Record<string, unknown>, reqId?: string): Promise<AiBotFrame> {
    if (!socket || socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error("the WeCom AI Bot long connection is not open"));
    return request(socket, cmd, body, reqId);
  }

  function rememberChatType(chatId: string, type: 1 | 2): void {
    if (chatTypes.get(chatId) === type) return;
    chatTypes.set(chatId, type);
    try { ctx.storage.set(`chattype:${chatId}`, type); } catch { /* storage is best effort */ }
  }

  function chatTypeOf(chatId: string): 1 | 2 | undefined {
    const known = chatTypes.get(chatId);
    if (known) return known;
    const stored = ctx.storage.get<number>(`chattype:${chatId}`);
    if (stored === 1 || stored === 2) {
      chatTypes.set(chatId, stored);
      return stored;
    }
    return undefined;
  }

  /** `aibot_send_msg`: a message outside any callback (one per byte-limited piece). */
  async function push(chatId: string, content: string, markdown: boolean): Promise<string> {
    const chatType = chatTypeOf(chatId);
    let id = "";
    for (const piece of splitBytes(content, MAX_PUSH_BYTES)) {
      id = newId();
      await send("aibot_send_msg", {
        chatid: chatId,
        ...(chatType ? { chat_type: chatType } : {}),
        ...(markdown ? { msgtype: "markdown", markdown: { content: piece } } : { msgtype: "text", text: { content: piece } }),
      }, id);
    }
    return id;
  }

  // ---------------------------------------------------------------- cards

  function card(textValue: string, buttons: ButtonRows | undefined, taskId: string): Record<string, unknown> {
    const flat = flatButtons(buttons);
    const links = flat.filter((b) => b.url && b.data === undefined).map((b) => `${b.text}: ${b.url}`);
    const lines = textValue.split("\n").map((l) => l.trim()).filter(Boolean);
    const title = clip((lines[0] ?? ctx.name).replace(/[*_`#>]/g, ""), 26) || clip(ctx.name, 26);
    const rest = [...lines.slice(1), ...links].join("\n");
    return {
      card_type: "button_interaction",
      main_title: { title },
      ...(rest ? { sub_title_text: clip(rest, 1000) } : {}),
      button_list: flat.filter((b) => b.data !== undefined).slice(0, MAX_BUTTONS).map((b) => ({ text: clip(b.text, 10) || "·", style: 1, key: b.data! })),
      task_id: taskId,
    };
  }

  // ---------------------------------------------------------------- inbound

  function imageOf(image: { url?: string; aeskey?: string } | undefined): InboundImage | null {
    const url = image?.url;
    if (!url) return null;
    return {
      mime: "image/jpeg",
      async load(signal) {
        const res = await ctx.http.fetch(url, { signal });
        if (!res.ok) throw new Error(`WeCom image download failed (HTTP ${res.status})`);
        const bytes = await readCapped(res, MAX_IMAGE_BYTES);
        return image.aeskey ? decryptWeComMedia(bytes, image.aeskey) : bytes;
      },
    };
  }

  /** An encrypted file or video download (AES-256-CBC with the per-URL `aeskey`). */
  function fileOf(kind: InboundAttachment["kind"], media: { url?: string; aeskey?: string; filename?: string; file_name?: string } | undefined): InboundAttachment | null {
    const url = media?.url;
    if (!url) return null;
    const filename = media.filename ?? media.file_name;
    return {
      kind,
      ...(filename ? { filename } : {}),
      ...(kind === "video" ? { mime: "video/mp4" } : {}),
      async load(signal) {
        const res = await ctx.http.fetch(url, { signal });
        if (!res.ok) throw new Error(`WeCom file download failed (HTTP ${res.status})`);
        // AES padding adds at most 32 bytes to the plaintext.
        const bytes = await readCapped(res, MAX_FILE_BYTES + 32);
        const plain = media.aeskey ? decryptWeComMedia(bytes, media.aeskey) : bytes;
        if (plain.byteLength > MAX_FILE_BYTES) throw new Error(`file is larger than ${MAX_FILE_BYTES} bytes`);
        return plain;
      },
    };
  }

  /** Text, images and files of one message (or of its quote). */
  function contentOf(item: AiBotItem & { mixed?: AiBotMessage["mixed"] }): { text: string; images: InboundImage[]; attachments: InboundAttachment[] } {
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
        const parts: string[] = [];
        const images: InboundImage[] = [];
        for (const part of item.mixed?.msg_item ?? item.mixed?.items ?? []) {
          if (part.msgtype === "text" && part.text?.content) parts.push(part.text.content);
          else if (part.msgtype === "image") {
            const img = imageOf(part.image);
            if (img) images.push(img);
          }
        }
        return { text: parts.join("\n"), images, attachments: [] };
      }
      default:
        return { text: "", images: [], attachments: [] };
    }
  }

  async function onMessage(reqId: string, body: AiBotMessage): Promise<void> {
    const msgId = body.msgid;
    const userId = body.from?.userid;
    if (!msgId || !userId || !isRawId(userId)) return;
    if (seen.has(msgId)) return;
    seen.set(msgId, true);
    if (userId === botId) return;
    const group = body.chattype === "group";
    const chatId = group ? body.chatid : userId;
    if (!chatId || !isRawId(chatId)) return;
    rememberChatType(chatId, group ? 2 : 1);
    const reply: Reply = { reqId };
    replies.set(chatId, reply);
    repliesByMsg.set(msgId, reply);

    const content = contentOf(body);
    let body_ = content.text;
    if (group && body.msgtype !== "voice") body_ = stripMention(body_);
    else body_ = body_.trim();
    const fileName = content.attachments[0]?.filename;
    const placeholder = content.images.length ? "[图片]"
      : body.msgtype === "voice" ? "[语音]"
        : body.msgtype === "video" ? "[视频]"
          : body.msgtype === "file" ? (fileName ? `[文件 ${fileName}]` : "[文件]") : "";
    const textValue = body_ || placeholder;
    if (!textValue) return;

    let replyTo: InboundMessage["replyTo"];
    if (body.quote) {
      const quoted = contentOf(body.quote);
      const quotedText = quoted.text.trim() || (quoted.images.length ? "[图片]" : quoted.attachments.length ? "[文件]" : "");
      if (quotedText || quoted.images.length) {
        replyTo = {
          messageId: `quote-${msgId}`.slice(0, 128),
          ...(quotedText ? { text: quotedText } : {}),
          ...(quoted.images.length ? { images: quoted.images } : {}),
          ...(quoted.attachments.length ? { attachments: quoted.attachments } : {}),
        };
      }
    }

    const message: InboundMessage = {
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
      ...(group ? { mentionsSelf: true } : {}),
      ...(content.images.length ? { images: content.images } : {}),
      ...(content.attachments.length ? { attachments: content.attachments } : {}),
      ...(replyTo ? { replyTo } : {}),
      timestampMs: body.create_time ? (body.create_time > 1e12 ? body.create_time : body.create_time * 1000) : Date.now(),
      raw: body,
    };
    await inbound.emit({ type: "message", message });
  }

  async function onEvent(reqId: string, body: AiBotMessage): Promise<void> {
    const eventType = body.event?.eventtype ?? body.eventtype;
    if (eventType !== "template_card_event") {
      if (eventType === "disconnected_event") ctx.log.warn("wecom: the server closed this long connection (another connection subscribed with the same bot)");
      return;
    }
    const detail = body.event?.template_card_event;
    const key = detail?.event_key ?? body.event_key ?? (body.event?.event_key as string | undefined);
    const taskId = detail?.task_id ?? body.task_id ?? (body.event?.task_id as string | undefined);
    const responseCode = body.response_code ?? (body.event?.response_code as string | undefined);
    const userId = body.from?.userid;
    if (!key || !userId || !isRawId(userId)) return;
    if (body.msgid) {
      if (seen.has(body.msgid)) return;
      seen.set(body.msgid, true);
    }
    const group = body.chattype === "group";
    const chatId = group ? body.chatid : userId;
    if (!chatId || !isRawId(chatId)) return;
    rememberChatType(chatId, group ? 2 : 1);
    const actionId = body.msgid && isRawId(body.msgid) ? body.msgid : newId("act");
    pressed.set(actionId, { reqId, ...(taskId ? { taskId } : {}), ...(responseCode ? { responseCode } : {}) });
    await inbound.emit({ type: "action", action: {
      instanceId: ctx.instanceId,
      platform: PLATFORM,
      chatId,
      chatType: group ? "group" : "private",
      actionId,
      data: key,
      ...(taskId && isRawId(taskId) ? { messageId: taskId } : {}),
      user: { id: userId, name: userId, isBot: false },
      timestampMs: Date.now(),
    } });
  }

  function onFrame(raw: string): void {
    let frame: AiBotFrame;
    try {
      frame = JSON.parse(raw) as AiBotFrame;
    } catch {
      return;
    }
    const reqId = frame.headers?.req_id;
    if (frame.cmd === "aibot_msg_callback" || frame.cmd === "aibot_event_callback") {
      if (!reqId || !frame.body) return;
      const handler = frame.cmd === "aibot_msg_callback" ? onMessage : onEvent;
      void handler(reqId, frame.body as AiBotMessage).catch((err) => ctx.log.warn("wecom callback failed", { err: errorMessage(err) }));
      return;
    }
    if (!reqId) return;
    const entry = pending.get(reqId);
    if (!entry) return;
    pending.delete(reqId);
    clearTimeout(entry.timer);
    if (typeof frame.errcode !== "number") entry.reject(new Error("missing WeCom acknowledgement"));
    else if (frame.errcode !== 0) entry.reject(new WeComAckError(entry.cmd, frame.errcode, frame.errmsg ?? ""));
    else entry.resolve(frame);
  }

  // ---------------------------------------------------------------- connection

  async function connectionLoop(signal: AbortSignal, first: { resolve(): void; reject(err: Error): void }): Promise<void> {
    const retry = new ReconnectBackoff();
    let settled = false;
    while (!signal.aborted) {
      let connectedAt: number | undefined;
      let cleanup: (() => void) | undefined;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      try {
        const ws = deps.connect ? deps.connect(config.wsUrl) : openSocket(config.wsUrl, {
          hosts: AIBOT_SOCKET_HOSTS, proxyMode: ctx.proxyMode, ws: (ctx as { ws?: ChannelWebSocketLike }).ws,
        });
        socket = ws;
        const onMessage = (ev: MessageEvent) => {
          if (socket === ws) onFrame(socketText(ev.data));
        };
        const onClose = () => {
          if (socket === ws) rejectPending(new Error("the WeCom AI Bot long connection closed"));
        };
        ws.addEventListener("message", onMessage);
        ws.addEventListener("close", onClose);
        cleanup = () => {
          ws.removeEventListener("message", onMessage);
          ws.removeEventListener("close", onClose);
          if (socket === ws) socket = undefined;
          try { ws.close(); } catch { /* already closed */ }
        };
        await socketOpened(ws, signal);
        signal.throwIfAborted();
        await abortable(request(ws, "aibot_subscribe", { bot_id: botId, secret }), signal);
        connectedAt = Date.now();
        ctx.reportStatus({ state: "connected", transport: "aibot", account: botId });
        if (!settled) { settled = true; first.resolve(); }
        let awaitingPong = false;
        heartbeat = setInterval(() => {
          if (awaitingPong) {
            ctx.log.warn("wecom heartbeat was not acknowledged; reconnecting");
            try { ws.close(4000, "heartbeat timeout"); } catch { /* ignore */ }
            return;
          }
          awaitingPong = true;
          request(ws, "ping", undefined).then(() => { awaitingPong = false; }, () => undefined);
        }, deps.heartbeatMs ?? HEARTBEAT_MS);
        (heartbeat as { unref?: () => void }).unref?.();
        await socketClosed(ws, signal);
      } catch (err) {
        if (signal.aborted) break;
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
      if (signal.aborted) break;
      ctx.reportStatus({ state: "reconnecting", transport: "aibot" });
      await sleep(retry.next(connectedAt, Date.now(), 60_000), signal).catch(() => undefined);
    }
  }

  // ---------------------------------------------------------------- outbound

  const port: ChannelMessagePort = {
    get identity() {
      return { platform: PLATFORM, id: botId, name: ctx.name };
    },

    async send(chatId: string, message: OutboundMessage, opts: OutboundOptions = {}) {
      const content = render(message);
      const markdown = message.format === "markdown";
      const reply = opts.replyTo ? repliesByMsg.get(opts.replyTo) : activeDraft.get(chatId) ?? replies.get(chatId);
      const consume = () => {
        if (!reply) return;
        if (activeDraft.get(chatId) === reply) activeDraft.delete(chatId);
        for (const [key, value] of drafts.entries()) {
          if (value === reply) {
            drafts.delete(key);
            draftTimes.delete(key);
          }
        }
        if (replies.get(chatId) === reply) replies.delete(chatId);
        for (const [msgId, value] of repliesByMsg.entries()) if (value === reply) repliesByMsg.delete(msgId);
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
          // A streamed preview is open on this callback: finish it, then push the card.
          consume();
          await send("aibot_respond_msg", { msgtype: "stream", stream: { id: reply.streamId, finish: true, content: splitBytes(content, MAX_STREAM_BYTES)[0] ?? "" } }, reply.reqId);
        }
        const chatType = chatTypeOf(chatId);
        await send("aibot_send_msg", { chatid: chatId, ...(chatType ? { chat_type: chatType } : {}), msgtype: "template_card", template_card: template });
        return taskId;
      }

      if (reply) {
        consume();
        const [first = "", ...rest] = splitBytes(content, MAX_STREAM_BYTES);
        const streamId = reply.streamId ?? newId();
        await send("aibot_respond_msg", { msgtype: "stream", stream: { id: streamId, finish: true, content: first } }, reply.reqId);
        let id = streamId;
        if (rest.length) id = await push(chatId, rest.join(""), markdown);
        return id;
      }
      return push(chatId, content, markdown);
    },

    messageLink: () => null,
  };

  /** A `text_notice` template card: answers the chat's open callback when there is one, else is pushed. */
  async function sendCard(chatId: string, input: WeComCard): Promise<string> {
    const taskId = newId("tgseek_");
    const template = {
      card_type: "text_notice",
      main_title: { title: clip(input.title, 26), ...(input.description ? { desc: clip(input.description.split("\n")[0] ?? "", 30) } : {}) },
      ...(input.highlight ? { emphasis_content: { title: clip(input.highlight, 10) } } : {}),
      ...(input.description ? { sub_title_text: clip(input.description, 1000) } : {}),
      ...(input.url ? { jump_list: [{ type: 1, title: clip(input.buttonText ?? "查看详情", 13), url: input.url }], card_action: { type: 1, url: input.url } } : { card_action: { type: 0 } }),
      task_id: taskId,
    };
    const reply = replies.get(chatId);
    if (reply && !reply.streamId) {
      replies.delete(chatId);
      for (const [msgId, value] of repliesByMsg.entries()) if (value === reply) repliesByMsg.delete(msgId);
      await send("aibot_respond_msg", { msgtype: "template_card", template_card: template }, reply.reqId);
      return taskId;
    }
    const chatType = chatTypeOf(chatId);
    await send("aibot_send_msg", { chatid: chatId, ...(chatType ? { chat_type: chatType } : {}), msgtype: "template_card", template_card: template });
    return taskId;
  }

  const adapter: ChannelAdapter = {
    port,
    tools: createWeComTools({ instanceId: ctx.instanceId, sendCard }),
    interactionPort: {
      async answerAction(actionId, textValue) {
        const press = pressed.get(actionId);
        if (!press || !textValue) return;
        pressed.delete(actionId);
        await send("aibot_respond_update_msg", {
          response_type: "update_template_card",
          ...(press.responseCode ? { response_code: press.responseCode } : {}),
          template_card: {
            card_type: "text_notice",
            main_title: { title: clip(ctx.name, 26) },
            sub_title_text: clip(textValue, 1000),
            ...(press.taskId ? { task_id: press.taskId } : {}),
          },
        }, press.reqId);
      },
    },
    ...(config.streaming ? {
      streamPort: {
        async sendDraft(chatId: string, draftId: number, message: OutboundMessage) {
          const key = `${chatId}\u0000${draftId}`;
          let reply = drafts.get(key);
          if (!reply) {
            reply = replies.get(chatId);
            if (!reply || reply.streamId) return false;
            drafts.set(key, reply);
            activeDraft.set(chatId, reply);
          }
          const last = draftTimes.get(key);
          if (last !== undefined && Date.now() - last < DRAFT_INTERVAL_MS) return true;
          draftTimes.set(key, Date.now());
          reply.streamId ??= newId();
          const content = splitBytes(render(message), MAX_STREAM_BYTES)[0] ?? "";
          await send("aibot_respond_msg", { msgtype: "stream", stream: { id: reply.streamId, finish: false, content } }, reply.reqId);
          return true;
        },
      },
    } : {}),

    isRunning: () => running,

    async start(sink) {
      ctx.signal.throwIfAborted();
      inbound.attach(sink);
      stopper = new AbortController();
      const signal = AbortSignal.any([stopper.signal, ctx.signal]);
      const first = Promise.withResolvers<void>();
      loop = connectionLoop(signal, first);
      try {
        await waitReady(first.promise, loop, signal);
        signal.throwIfAborted();
      } catch (err) {
        stopper.abort(err);
        void loop?.catch(() => undefined);
        loop = undefined;
        inbound.detach();
        throw err;
      }
      running = true;
    },

    async stop() {
      running = false;
      stopper?.abort(new Error("instance stopped"));
      try { socket?.close(1000, "instance stopped"); } catch { /* ignore */ }
      await loop?.catch(() => undefined);
      loop = undefined;
      rejectPending(new Error("instance stopped"));
      inbound.detach();
    },

    handleWebhook() {
      return text("this instance uses the AI Bot long connection", 404);
    },
  };
  return adapter;
}
