import { vi, afterEach, describe, expect, test } from "bun:test";
import { tick, previewCases, checkPreviewExpiry, FakeSocket, harness, until, type Harness, type RecordedCall } from "./harness.ts";
import { buildCard, createFeishuInstance, FeishuConfig, feishuReactionEmoji, parseContent, textAfterMention as feishuAfterMention, type FeishuModeration } from "../plugins/channel-feishu/src/index.ts";
import { FeishuApi, decryptEvent, verifyLarkSignature } from "../plugins/channel-feishu/src/api.ts";
import { decodeFrame, encodeFrame, FRAME_CONTROL, FRAME_DATA, headerOf } from "../plugins/channel-feishu/src/frame.ts";
import { fromBase64, sha256Hex, toBase64 } from "../lib/common.ts";
import { toFeishuMarkdown } from "../lib/markdown.ts";

const ENCRYPT_KEY = "test-encrypt-key";
const VERIFY_TOKEN = "verify-token";
const BOT = "ou_bot";

let active: Harness<unknown>[] = [];
afterEach(() => {
  for (const h of active) h.abort();
  active = [];
});

async function encrypt(key: string, plain: string, iv = crypto.getRandomValues(new Uint8Array(16))): Promise<string> {
  const raw = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));
  const aes = await crypto.subtle.importKey("raw", raw, { name: "AES-CBC" }, false, ["encrypt"]);
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CBC", iv }, aes, new TextEncoder().encode(plain)));
  const out = new Uint8Array(16 + data.length);
  out.set(iv);
  out.set(data, 16);
  return toBase64(out);
}

type Answer = (call: RecordedCall) => unknown;

function setup(config: Partial<FeishuConfig> = {}, answers: Record<string, Answer> = {}) {
  const parsed = FeishuConfig.parse({ appId: "cli_test", appSecretSecret: "app", ...config });
  const sockets: FakeSocket[] = [];
  let seq = 0;
  const h = harness(parsed, {
    platform: "feishu",
    secrets: { app: "app-secret", token: VERIFY_TOKEN, key: ENCRYPT_KEY },
    route(call) {
      expect(call.url.host).toBe("open.feishu.cn");
      const route = `${call.method} ${call.url.pathname}`;
      for (const [pattern, answer] of Object.entries(answers)) if (new RegExp(`^${pattern}$`).test(route)) return answer(call);
      if (route === "POST /open-apis/auth/v3/tenant_access_token/internal") return { code: 0, tenant_access_token: "t-1", expire: 7200 };
      expect(call.headers.get("authorization") ?? "Bearer t-1").toBe("Bearer t-1");
      if (route === "GET /open-apis/bot/v3/info") return { code: 0, bot: { open_id: BOT, app_name: "Seek" } };
      if (route === "POST /callback/ws/endpoint") return { code: 0, data: { URL: "wss://msg-frontier.feishu.cn/ws/v2?service_id=7", ClientConfig: { PingInterval: 120 } } };
      if (route.startsWith("GET /open-apis/contact/v3/users/")) return { code: 0, data: { user: { name: "Ann" } } };
      if (route === "GET /open-apis/im/v1/chats/oc_p2p") return { code: 0, data: { chat_mode: "p2p", name: "" } };
      if (route.startsWith("GET /open-apis/im/v1/chats/")) return { code: 0, data: { name: "Lab", owner_id: "ou_owner", chat_mode: "group" } };
      if (route === "POST /open-apis/im/v1/messages" || /\/reply$/.test(route)) return { code: 0, data: { message_id: `om_${++seq}` } };
      if (route === "POST /open-apis/cardkit/v1/cards") return { code: 0, data: { card_id: "card_1" } };
      return { code: 0, data: {} };
    },
  });
  active.push(h as Harness<unknown>);
  const adapter = createFeishuInstance(h.ctx, {
    connect: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  return { h, adapter, sockets, routes: () => h.calls.map((c) => `${c.method} ${c.url.pathname}`) };
}

const receive = (message: Record<string, unknown>, id = "ev1") => ({
  schema: "2.0",
  header: { event_id: id, event_type: "im.message.receive_v1", token: VERIFY_TOKEN, app_id: "cli_test" },
  event: { sender: { sender_id: { open_id: "ou_ann" }, sender_type: "user" }, message: { message_id: "om_in", chat_id: "oc_group", chat_type: "group", create_time: "1700000000000", message_type: "text", content: JSON.stringify({ text: "hi" }), ...message } },
});

async function post(adapter: any, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return adapter.handleWebhook(new Request("https://x/webhooks/channel/inst1", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers }));
}

describe("event crypto", () => {
  test("decryptEvent reverses Feishu's AES-256-CBC envelope", async () => {
    const plain = JSON.stringify({ challenge: "c", type: "url_verification" });
    // Use a fixed test vector because the wrong key can occasionally yield valid padding.
    const envelope = await encrypt(ENCRYPT_KEY, plain, new Uint8Array(16));
    expect(await decryptEvent(ENCRYPT_KEY, envelope)).toBe(plain);
    await expect(decryptEvent("other", envelope)).rejects.toThrow();
  });

  test("X-Lark-Signature is sha256(timestamp + nonce + key + body)", async () => {
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = await sha256Hex(`${ts}nonce${ENCRYPT_KEY}{"a":1}`);
    expect(await verifyLarkSignature(ENCRYPT_KEY, ts, "nonce", '{"a":1}', sig)).toBe(true);
    expect(await verifyLarkSignature(ENCRYPT_KEY, ts, "nonce", '{"a":2}', sig)).toBe(false);
  });
});

describe("events webhook", () => {
  test("verification token: url_verification and token mismatch", async () => {
    const { adapter } = setup({ mode: "webhook", verificationTokenSecret: "token" });
    const ok = await post(adapter, { type: "url_verification", challenge: "xyz", token: VERIFY_TOKEN });
    expect(await ok.json()).toEqual({ challenge: "xyz" });
    expect((await post(adapter, { type: "url_verification", challenge: "xyz", token: "nope" })).status).toBe(401);
    expect((await post(adapter, { type: "url_verification", challenge: "xyz" })).status).toBe(401);
  });

  test("encrypted and signed events; unsigned ones are refused", async () => {
    const { h, adapter } = setup({ mode: "webhook", encryptKeySecret: "key" });
    await adapter.start(async (e) => void h.events.push(e));
    const body = JSON.stringify({ encrypt: await encrypt(ENCRYPT_KEY, JSON.stringify(receive({}, "enc1"))) });
    const ts = String(Math.floor(Date.now() / 1000));
    const nonce = "n1";
    const sig = await sha256Hex(`${ts}${nonce}${ENCRYPT_KEY}${body}`);
    expect((await post(adapter, body)).status).toBe(401);
    expect((await post(adapter, body, { "x-lark-request-timestamp": ts, "x-lark-request-nonce": nonce, "x-lark-signature": "0".repeat(64) })).status).toBe(401);
    expect((await post(adapter, body, { "x-lark-request-timestamp": ts, "x-lark-request-nonce": nonce, "x-lark-signature": sig })).status).toBe(200);
    const event = await until(() => h.events[0]);
    expect(event).toMatchObject({ type: "message", message: { chatId: "oc_group", chatType: "group", chatTitle: "Lab", text: "hi", sender: { id: "ou_ann", name: "Ann" } } });
    await adapter.stop();
  });

  test("a failed event dispatch is retryable and a signed request cannot replay", async () => {
    const { h, adapter } = setup({ mode: "webhook", verificationTokenSecret: "token" });
    let calls = 0;
    await adapter.start(async (e) => { calls++; if (calls === 1) throw new Error("temporary"); h.events.push(e); });
    const event = receive({}, "retry-1");
    expect((await post(adapter, event)).status).toBe(200);
    await Bun.sleep(10);
    expect((await post(adapter, event)).status).toBe(200);
    await until(() => h.events[0]);
    expect(calls).toBe(2);
    expect(h.events).toHaveLength(1);
  });

  test("invalid signatures and not-ready callbacks do not poison signed replay keys", async () => {
    const { h, adapter } = setup({ mode: "webhook", encryptKeySecret: "key" });
    const body = JSON.stringify({ encrypt: await encrypt(ENCRYPT_KEY, JSON.stringify(receive({}, "replay-order"))) });
    const ts = String(Math.floor(Date.now() / 1000));
    const nonce = "replay-order-nonce";
    const signature = await sha256Hex(`${ts}${nonce}${ENCRYPT_KEY}${body}`);
    const headers = { "x-lark-request-timestamp": ts, "x-lark-request-nonce": nonce, "x-lark-signature": signature };
    expect((await post(adapter, body, { ...headers, "x-lark-signature": "0".repeat(64) })).status).toBe(401);
    expect((await post(adapter, body, headers)).status).toBe(503);
    await adapter.start(async (e) => void h.events.push(e));
    expect((await post(adapter, body, headers)).status).toBe(200);
    await until(() => h.events[0]);
    expect(h.events).toHaveLength(1);
  });

  test("reply ownership requires a bot message in the same chat", async () => {
    const { h, adapter } = setup({ mode: "webhook", verificationTokenSecret: "token" });
    await adapter.start(async (e) => void h.events.push(e));
    const parent = await adapter.port.send("oc_group", { text: "hi", format: "plain" });
    for (const [id, chat_id, parent_id] of [["a", "oc_group", parent], ["b", "oc_other", parent], ["c", "oc_group", "unknown"]] as const) {
      await post(adapter, receive({ message_id: id, chat_id, parent_id }, id));
      const event = await until(() => h.events.find((e) => e.message?.messageId === id));
      expect(event.message.replyTo).toEqual({ messageId: parent_id, ...(id === "a" ? { fromSelf: true } : {}) });
    }
    await adapter.stop();
  });

  test("messages: mentions, topics, p2p, images; member joins and bot added", async () => {
    const { h, adapter } = setup({ mode: "webhook", verificationTokenSecret: "token" });
    await adapter.start(async (e) => void h.events.push(e));
    await post(adapter, receive({
      message_id: "om_t", root_id: "om_root", thread_id: "omt_1", parent_id: "om_parent", content: JSON.stringify({ text: "@_user_1 look" }),
      mentions: [{ key: "@_user_1", id: { open_id: BOT }, name: "Seek" }],
    }, "m1"));
    await post(adapter, receive({ chat_type: "p2p", chat_id: "oc_p2p", message_type: "image", content: JSON.stringify({ image_key: "img_1" }) }, "m2"));
    await post(adapter, { schema: "2.0", header: { event_id: "j1", event_type: "im.chat.member.user.added_v1", token: VERIFY_TOKEN },
      event: { chat_id: "oc_group", name: "Lab", operator_id: { open_id: "ou_owner" }, users: [{ name: "New", user_id: { open_id: "ou_new" } }] } });
    await post(adapter, { schema: "2.0", header: { event_id: "b1", event_type: "im.chat.member.bot.added_v1", token: VERIFY_TOKEN }, event: { chat_id: "oc_other", name: "Other" } });
    await until(() => h.events.length === 4);
    const byType = (kind: string) => h.events.find((e) => (e.message?.chatType ?? e.event?.kind) === kind);
    expect(byType("group").message).toMatchObject({ text: "@Seek look", mentionsSelf: true, textAfterMention: "look", threadId: "om_root", replyTo: { messageId: "om_parent" } });
    const p2p = byType("private").message;
    expect(p2p).toMatchObject({ chatId: "ou_ann", text: "[图片]", kind: "media" });
    expect(p2p.images).toHaveLength(1);
    expect(byType("joined").event).toMatchObject({ chatId: "oc_group", user: { id: "ou_new", name: "New" }, actor: { id: "ou_owner" } });
    expect(byType("self_added").event).toMatchObject({ chatId: "oc_other", user: { id: BOT, isBot: true } });
    // Retried deliveries (same event id) are ignored.
    await post(adapter, receive({}, "m1"));
    await Bun.sleep(20);
    expect(h.events).toHaveLength(4);
  });

  test("card button: action event and the core's answer as a toast", async () => {
    const { h, adapter } = setup({ mode: "webhook", verificationTokenSecret: "token" });
    await adapter.start(async (e) => {
      h.events.push(e);
      if (e.type === "action") setTimeout(() => void adapter.interactionPort!.answerAction(e.action.actionId, "验证通过"), 10);
    });
    const res = await post(adapter, { schema: "2.0", header: { event_id: "card1", event_type: "card.action.trigger", token: VERIFY_TOKEN },
      event: { operator: { open_id: "ou_ann" }, action: { tag: "button", value: { tgseek: "vf:oc_group:ou_ann:1" } }, context: { open_chat_id: "oc_group", open_message_id: "om_q" } } });
    expect(await res.json()).toEqual({ toast: { type: "info", content: "验证通过" } });
    expect(h.events[0]).toMatchObject({ type: "action", action: { actionId: "card1", chatId: "oc_group", data: "vf:oc_group:ou_ann:1", messageId: "om_q" } });
  });

  test("reactions: only on messages this instance sent, with their chat; emoji types mapped; apps and unknown messages dropped", async () => {
    const { h, adapter } = setup({ mode: "webhook", verificationTokenSecret: "token" });
    await adapter.start(async (e) => void h.events.push(e));
    // The ids a reaction names are those `send` returned: a group reply and a direct chat.
    const group = await adapter.port.send("oc_group", { text: "answer", format: "markdown" }, { replyTo: "om_in" });
    const direct = await adapter.port.send("ou_ann", { text: "answer", format: "plain" });
    const reaction = (eventType: string, event: Record<string, unknown>, id: string) => post(adapter, {
      schema: "2.0", header: { event_id: id, event_type: `im.message.reaction.${eventType}_v1`, token: VERIFY_TOKEN, app_id: "cli_test" },
      event: { operator_type: "user", user_id: { open_id: "ou_ann", union_id: "on_ann" }, action_time: "1700000000123", ...event },
    });
    await reaction("created", { message_id: group, reaction_type: { emoji_type: "THUMBSUP" } }, "r1");
    await reaction("deleted", { message_id: direct, reaction_type: { emoji_type: "thumbsdown" } }, "r2");
    await reaction("created", { message_id: direct, reaction_type: { emoji_type: "JIAYI" } }, "r3");
    await reaction("created", { message_id: group, reaction_type: { emoji_type: "Coffee" } }, "r4");
    await reaction("created", { message_id: group, reaction_type: { emoji_type: "EatingFood" } }, "r5");
    // An app's reaction (the bot's own `react`) and a message this instance did not send are not delivered.
    await reaction("created", { message_id: group, operator_type: "app", user_id: undefined, app_id: "cli_test", reaction_type: { emoji_type: "DONE" } }, "r6");
    await reaction("created", { message_id: "om_someone_else", reaction_type: { emoji_type: "THUMBSUP" } }, "r7");
    await until(() => h.events.length >= 5);
    await Bun.sleep(20);
    expect(h.events).toHaveLength(5);
    // Webhook events are handled concurrently: look them up by message and emoji.
    const find = (messageId: string, emoji: string) => h.events.find((e) => e.reaction.messageId === messageId && [...e.reaction.added, ...e.reaction.removed].includes(emoji));
    expect(find(group, "👍")).toEqual({ type: "reaction", reaction: {
      instanceId: "inst1", platform: "feishu", chatId: "oc_group", chatType: "group", messageId: group,
      user: { id: "ou_ann", name: "Ann", isBot: false, kind: "user" }, added: ["👍"], removed: [], timestampMs: 1_700_000_000_123,
    } });
    // A direct chat is addressed by the user's open_id, as for inbound messages.
    expect(find(direct, "👎")).toMatchObject({ reaction: { chatId: "ou_ann", chatType: "private", added: [], removed: ["👎"] } });
    // JIAYI ("+1") counts as 👍; a type from the outbound table maps back; an unknown one passes through in lowercase.
    expect(find(direct, "👍")).toMatchObject({ reaction: { chatId: "ou_ann", added: ["👍"] } });
    expect(find(group, "☕")).toBeDefined();
    expect(find(group, "eatingfood")).toBeDefined();
    await adapter.stop();
  });
});

describe("long connection (protobuf frames)", () => {
  test("frames round-trip", () => {
    const frame = { seqId: 2n ** 40n, logId: 7n, service: 3, method: FRAME_DATA, headers: [{ key: "type", value: "event" }], payload: new TextEncoder().encode("{}") };
    const back = decodeFrame(encodeFrame(frame));
    expect(back.seqId).toBe(2n ** 40n);
    expect(back.service).toBe(3);
    expect(headerOf(back, "type")).toBe("event");
    expect(new TextDecoder().decode(back.payload)).toBe("{}");
  });

  test("connects, pings, acks events (multi-part) and answers card frames", async () => {
    const { h, adapter, sockets } = setup();
    const started = adapter.start(async (e) => {
      h.events.push(e);
      if (e.type === "action") void adapter.interactionPort!.answerAction(e.action.actionId, "ok");
    });
    const ws = await until(() => sockets[0]);
    expect(ws.url).toContain("service_id=7");
    ws.open();
    await started;
    const ping = decodeFrame(ws.sent[0] as Uint8Array);
    expect(ping.method).toBe(FRAME_CONTROL);
    expect(headerOf(ping, "type")).toBe("ping");
    expect(ping.service).toBe(7);

    const payload = new TextEncoder().encode(JSON.stringify(receive({}, "ws1")));
    const half = Math.floor(payload.length / 2);
    const part = (seq: number, bytes: Uint8Array) => encodeFrame({ seqId: 1n, logId: 1n, service: 7, method: FRAME_DATA,
      headers: [{ key: "type", value: "event" }, { key: "message_id", value: "mid" }, { key: "sum", value: "2" }, { key: "seq", value: String(seq) }], payload: bytes });
    ws.receive(part(1, payload.subarray(half)));
    ws.receive(part(0, payload.subarray(0, half)));
    const event = await until(() => h.events[0]);
    expect(event).toMatchObject({ type: "message", message: { text: "hi" } });
    const ack = decodeFrame(ws.sent.at(-1) as Uint8Array);
    expect(JSON.parse(new TextDecoder().decode(ack.payload)).code).toBe(200);
    expect(headerOf(ack, "biz_rt")).toBeDefined();

    const card = JSON.stringify({ schema: "2.0", header: { event_id: "c2", event_type: "card.action.trigger" },
      event: { operator: { open_id: "ou_ann" }, action: { value: { tgseek: "act:t" } }, context: { open_chat_id: "oc_group" } } });
    ws.receive(encodeFrame({ seqId: 2n, logId: 2n, service: 7, method: FRAME_DATA, headers: [{ key: "type", value: "card" }], payload: new TextEncoder().encode(card) }));
    const reply = await until(() => {
      const last = decodeFrame(ws.sent.at(-1) as Uint8Array);
      return headerOf(last, "type") === "card" ? last : null;
    });
    const data = JSON.parse(new TextDecoder().decode(fromBase64(JSON.parse(new TextDecoder().decode(reply.payload)).data)));
    expect(data).toEqual({ toast: { type: "info", content: "ok" } });
    await adapter.stop();
  });

  test("a proxy-only instance without the core socket facade fails closed", async () => {
    const h = harness(FeishuConfig.parse({ appId: "cli_x", appSecretSecret: "app" }), {
      secrets: { app: "s" }, proxyMode: "proxy",
      route: (call) => call.url.pathname.endsWith("/bot/v3/info") ? { code: 0, bot: { open_id: BOT } }
        : call.url.pathname.endsWith("/ws/endpoint") ? { code: 0, data: { URL: "wss://msg-frontier.feishu.cn/ws/v2" } }
          : { code: 0, tenant_access_token: "t", expire: 7200 },
    });
    active.push(h as Harness<unknown>);
    const adapter = createFeishuInstance(h.ctx);
    await expect(adapter.start(() => undefined)).rejects.toThrow(/proxy/);
  });
});

describe("outbound", () => {
  test("markdown → post, plain → text, buttons → card; replies and topics", async () => {
    const { h, adapter } = setup();
    await adapter.port.send("oc_group", { text: "_hi_ ||secret||", format: "markdown" });
    await adapter.port.send("ou_ann", { text: "plain", format: "plain" });
    await adapter.port.send("oc_group", { text: "pick", format: "markdown" }, { replyTo: "om_q", threadId: "om_root", buttons: [[{ text: "1", data: "vf:a:b:1" }, { text: "Web", url: "https://x.io" }]] });
    const sends = h.callsTo("/open-apis/im/v1/messages");
    expect(sends[0]!.url.searchParams.get("receive_id_type")).toBe("chat_id");
    expect(sends[0]!.body.msg_type).toBe("post");
    expect(JSON.parse(sends[0]!.body.content)).toEqual({ zh_cn: { content: [[{ tag: "md", text: "*hi* secret" }]] } });
    expect(sends[1]!.url.searchParams.get("receive_id_type")).toBe("open_id");
    expect(sends[1]!.body).toMatchObject({ receive_id: "ou_ann", msg_type: "text" });
    const reply = h.callsTo("/om_q/reply")[0]!;
    expect(reply.body.msg_type).toBe("interactive");
    expect(reply.body.reply_in_thread).toBe(true);
    const card = JSON.parse(reply.body.content);
    const columns = card.body.elements[1].columns;
    expect(columns[0].elements[0].behaviors[0]).toEqual({ type: "callback", value: { tgseek: "vf:a:b:1" } });
    expect(columns[1].elements[0].behaviors[0]).toEqual({ type: "open_url", default_url: "https://x.io" });
  });

  test("CardKit streaming: card entity, element content updates, final card", async () => {
    const { h, adapter } = setup();
    expect(await adapter.streamPort!.sendDraft("oc_group", 1, { text: "par", format: "markdown" })).toBe(true);
    expect(h.callsTo("/cardkit/v1/cards")[0]!.body.type).toBe("card_json");
    const delivered = h.callsTo("/open-apis/im/v1/messages")[0]!;
    expect(JSON.parse(delivered.body.content)).toEqual({ type: "card", data: { card_id: "card_1" } });
    await Bun.sleep(380);
    await adapter.streamPort!.sendDraft("oc_group", 1, { text: "partial", format: "markdown" });
    const stream = h.callsTo("/cards/card_1/elements/md/content")[0]!;
    expect(stream.body).toEqual({ content: "partial", sequence: 1 });
    const id = await adapter.port.send("oc_group", { text: "partial final", format: "markdown" });
    expect(id).toBe("om_1");
    const final = h.calls.filter((c) => c.method === "PUT" && c.url.pathname === "/open-apis/cardkit/v1/cards/card_1")[0]!;
    expect(final.body.sequence).toBe(2);
    expect(JSON.parse(final.body.card.data).body.elements[0].content).toBe("partial final");
  });

  test("the sweep keeps an active CardKit preview and deletes it after two idle minutes", async () => {
    const { h, adapter } = setup();
    const deleted = await checkPreviewExpiry(adapter, "oc_group", () => h.calls.filter((c) => c.method === "DELETE"));
    expect(h.callsTo("/open-apis/im/v1/messages")).toHaveLength(1);
    expect(h.callsTo("/cards/card_1/elements/md/content").map((c) => c.body.content)).toEqual(["AB", "ABC"]);
    expect(deleted.url.pathname).toBe("/open-apis/im/v1/messages/om_1");
  });

  test("without CardKit the draft falls back to card edits", async () => {
    const { h, adapter } = setup({}, { "POST /open-apis/cardkit/v1/cards": () => ({ code: 99991672, msg: "no permission" }) });
    await adapter.streamPort!.sendDraft("oc_group", 1, { text: "a", format: "markdown" });
    expect(JSON.parse(h.callsTo("/open-apis/im/v1/messages")[0]!.body.content).body.elements[0].content).toBe("a ▌");
    await adapter.port.send("oc_group", { text: "a done", format: "markdown" });
    expect(h.calls.at(-1)!.method).toBe("PATCH");
  });

  test("helpers", () => {
    // Ten mentions or more: "@_user_1" must not eat the beginning of "@_user_10".
    const many = Array.from({ length: 11 }, (_, i) => ({ key: `@_user_${i + 1}`, name: `N${i + 1}!` }));
    expect(parseContent("text", JSON.stringify({ text: "@_user_1 @_user_10 @_user_11" }), many as any).text).toBe("@N1! @N10! @N11!");
    expect(parseContent("post", JSON.stringify({ zh_cn: { title: "T", content: [[{ tag: "text", text: "a " }, { tag: "a", text: "l", href: "https://x" }], [{ tag: "img", image_key: "k" }]] } })))
      .toEqual({ text: "T\na l (https://x)\n[图片]", imageKeys: ["k"], files: [], links: ["https://x"] });
    expect(toFeishuMarkdown("`_x_` _y_")).toBe("`_x_` *y*");
    expect((buildCard("x", undefined, true).config as Record<string, unknown>).streaming_mode).toBe(true);
  });

  test("inbound reaction emoji types: well-known ones as Unicode, case-insensitive; others in lowercase", () => {
    const pairs: Array<[string, string]> = [
      ["THUMBSUP", "👍"], ["ThumbsDown", "👎"], ["OK", "👌"], ["DONE", "✅"], ["HEART", "❤️"], ["APPLAUSE", "👏"], ["MUSCLE", "💪"],
      ["JIAYI", "👍"], ["LGTM", "👍"], ["CheckMark", "✅"], ["CrossMark", "❌"], ["Yes", "✅"], ["No", "❌"], ["MinusOne", "👎"],
      ["thumbsup", "👍"], ["checkmark", "✅"], ["Fire", "🔥"], ["OnIt", "onit"],
    ];
    for (const [type, emoji] of pairs) expect(feishuReactionEmoji(type)).toBe(emoji);
  });
});

describe("moderation", () => {
  test("soft mute recalls messages; ban list; lock via moderation setting; pins", async () => {
    const { h, adapter } = setup({ mode: "webhook", verificationTokenSecret: "token" }, {
      "GET /open-apis/im/v1/chats/oc_group/moderation": () => ({ code: 0, data: { moderation_setting: "all_members" } }),
    });
    await adapter.start(async (e) => void h.events.push(e));
    const mod = adapter.modPort as FeishuModeration;
    await mod.mute("oc_group", "ou_ann");
    await post(adapter, receive({ message_id: "om_spam" }, "s1"));
    await until(() => h.calls.some((c) => c.method === "DELETE" && c.url.pathname.endsWith("/om_spam")));
    expect(h.events).toHaveLength(0);
    await mod.unmute("oc_group", "ou_ann");

    await mod.ban("oc_group", "ou_bad");
    const removal = h.callsTo("/chats/oc_group/members").at(-1)!;
    expect(removal.method).toBe("DELETE");
    expect(removal.body).toEqual({ id_list: ["ou_bad"] });
    await post(adapter, { schema: "2.0", header: { event_id: "j9", event_type: "im.chat.member.user.added_v1", token: VERIFY_TOKEN },
      event: { chat_id: "oc_group", users: [{ user_id: { open_id: "ou_bad" } }] } });
    await until(() => h.callsTo("/chats/oc_group/members").length === 2);
    expect(h.events).toHaveLength(0);

    const snapshot = await mod.lockChat!("oc_group", "all");
    expect(h.calls.filter((c) => c.method === "PUT" && c.url.pathname.endsWith("/moderation"))[0]!.body).toEqual({ moderation_setting: "only_owner" });
    await mod.unlockChat!("oc_group", snapshot);
    expect(h.calls.filter((c) => c.method === "PUT" && c.url.pathname.endsWith("/moderation"))[1]!.body).toEqual({ moderation_setting: "all_members" });
    await mod.pin("oc_group", "om_x");
    expect(h.callsTo("/open-apis/im/v1/pins")[0]!.body).toEqual({ message_id: "om_x" });
  });
});

test("an encrypted URL check without a signature decrypts and answers", async () => {
  const { adapter } = setup({ mode: "webhook", encryptKeySecret: "key" });
  const body = JSON.stringify({ encrypt: await encrypt(ENCRYPT_KEY, JSON.stringify({ type: "url_verification", challenge: "enc-c" })) });
  expect(await (await post(adapter, body)).json()).toEqual({ challenge: "enc-c" });
  const forged = JSON.stringify({ encrypt: toBase64(crypto.getRandomValues(new Uint8Array(48))) });
  expect((await post(adapter, forged)).status).toBe(401);
});

describe("SDK v2.1: files, media, reactions", () => {
  test("inbound file, audio and video messages carry lazy InboundAttachments", async () => {
    const { h, adapter } = setup({ mode: "webhook", verificationTokenSecret: "token" }, {
      "GET /open-apis/im/v1/messages/om_f/resources/file_k": (call) => {
        expect(call.url.searchParams.get("type")).toBe("file");
        return new Response(new Uint8Array([7, 8]));
      },
    });
    await adapter.start(async (e) => void h.events.push(e));
    await post(adapter, receive({ message_id: "om_f", message_type: "file", content: JSON.stringify({ file_key: "file_k", file_name: "a.pdf" }) }, "f1"));
    await post(adapter, receive({ message_id: "om_a", message_type: "audio", content: JSON.stringify({ file_key: "aud_k", duration: 3200 }) }, "f2"));
    await post(adapter, receive({ message_id: "om_v", message_type: "media", content: JSON.stringify({ file_key: "vid_k", image_key: "cover", file_name: "v.mp4", duration: 1000 }) }, "f3"));
    await until(() => h.events.length === 3);
    const byId = (id: string) => h.events.find((e) => e.message.messageId === id).message;
    const file = byId("om_f");
    expect(file.text).toBe("[文件 a.pdf]");
    expect(file.attachments).toHaveLength(1);
    expect(file.attachments[0]).toMatchObject({ kind: "document", filename: "a.pdf" });
    expect(await file.attachments[0].load()).toEqual(new Uint8Array([7, 8]));
    expect(byId("om_a").attachments[0]).toMatchObject({ kind: "voice", mime: "audio/opus", durationSec: 3 });
    expect(byId("om_v").attachments[0]).toMatchObject({ kind: "video", filename: "v.mp4", durationSec: 1 });
    expect(parseContent("sticker", JSON.stringify({ file_key: "st" })).files).toEqual([]);
    await adapter.stop();
  });

  test("sendMedia: image, opus audio, mp4 video and documents; captions follow as replies", async () => {
    let files = 0;
    const { h, adapter } = setup({}, {
      "POST /open-apis/im/v1/images": () => ({ code: 0, data: { image_key: "img_up" } }),
      "POST /open-apis/im/v1/files": () => ({ code: 0, data: { file_key: `file_${++files}` } }),
    });
    const photoId = await adapter.port.sendMedia!("oc_group", { kind: "photo", bytes: new Uint8Array([1]), filename: "a.png", mime: "image/png", caption: "look" });
    const images = h.callsTo("/open-apis/im/v1/images")[0]!;
    expect(images.body).toMatchObject({ image_type: "message", image: "<file a.png>" });
    const sends = () => h.calls.filter((c) => c.method === "POST" && (c.url.pathname === "/open-apis/im/v1/messages" || c.url.pathname.endsWith("/reply")));
    expect(sends()[0]!.body).toMatchObject({ receive_id: "oc_group", msg_type: "image", content: JSON.stringify({ image_key: "img_up" }) });
    expect(sends()[1]!.url.pathname).toBe(`/open-apis/im/v1/messages/${photoId}/reply`);
    expect(sends()[1]!.body).toMatchObject({ msg_type: "text", content: JSON.stringify({ text: "look" }) });

    await adapter.port.sendMedia!("ou_ann", { kind: "voice", bytes: new Uint8Array([1]), filename: "v.ogg", mime: "audio/ogg", durationSec: 2.5 });
    expect(h.callsTo("/open-apis/im/v1/files")[0]!.body).toMatchObject({ file_type: "opus", file_name: "v.ogg", duration: "2500" });
    expect(sends()[2]!.body).toMatchObject({ receive_id: "ou_ann", msg_type: "audio", content: JSON.stringify({ file_key: "file_1" }) });
    expect(sends()[2]!.url.searchParams.get("receive_id_type")).toBe("open_id");

    await adapter.port.sendMedia!("oc_group", { kind: "video", bytes: new Uint8Array([1]), filename: "c.mp4", mime: "video/mp4" });
    expect(h.callsTo("/open-apis/im/v1/files")[1]!.body).toMatchObject({ file_type: "mp4" });
    expect(sends()[3]!.body.msg_type).toBe("media");

    await adapter.port.sendMedia!("oc_group", { kind: "document", bytes: new Uint8Array([1]), filename: "r.pdf" });
    expect(h.callsTo("/open-apis/im/v1/files")[2]!.body).toMatchObject({ file_type: "pdf" });
    expect(sends()[4]!.body.msg_type).toBe("file");

    // A wav "voice" is not Opus: it goes out as a file.
    await adapter.port.sendMedia!("oc_group", { kind: "voice", bytes: new Uint8Array([1]), filename: "x.wav", mime: "audio/wav" });
    expect(h.callsTo("/open-apis/im/v1/files")[3]!.body).toMatchObject({ file_type: "stream" });
    expect(sends()[5]!.body.msg_type).toBe("file");
  });

  test("Feishu leaves the optional activity indicators unset", () => {
    const { adapter } = setup();
    expect(adapter.port.sendChatAction).toBeUndefined();
    expect(adapter.port.sendTyping).toBeUndefined();
  });

  test("audio labels follow Opus and file uploads as a single caption reply", async () => {
    const { h, adapter } = setup({}, {
      "POST /open-apis/im/v1/files": () => ({ code: 0, data: { file_key: "file_music" } }),
    });
    const track = { kind: "audio", bytes: new Uint8Array([1]), filename: "music.ogg", title: "Dawn", performer: "Lyria" } as const;
    const opus = await adapter.port.sendMedia!("oc_group", { ...track, caption: "Live", durationSec: 2 });
    const file = await adapter.port.sendMedia!("oc_group", { ...track, filename: "music.mp3", caption: "Dawn" });
    const solo = await adapter.port.sendMedia!("oc_group", { ...track, performer: undefined });
    const uploads = h.callsTo("/files");
    expect(uploads[0]!.body).toMatchObject({ file_type: "opus", file_name: "music.ogg", duration: "2000" });
    expect(uploads[1]!.body).toMatchObject({ file_type: "stream", file_name: "music.mp3" });
    expect(h.callsTo("/messages").map((c) => c.body.msg_type)).toEqual(["audio", "file", "audio"]);
    expect(h.callsTo("/reply").map((c) => [c.url.pathname, JSON.parse(c.body.content).text])).toEqual([
      [`/open-apis/im/v1/messages/${opus}/reply`, "Lyria - Dawn\nLive"],
      [`/open-apis/im/v1/messages/${file}/reply`, "Lyria - Dawn"],
      [`/open-apis/im/v1/messages/${solo}/reply`, "Dawn"],
    ]);
  });

  test("MP4 covers use JPEG or PNG signatures, skip invalid bytes and survive a refused cover", async () => {
    let attempts = 0;
    const { h, adapter } = setup({}, {
      "POST /open-apis/im/v1/files": () => ({ code: 0, data: { file_key: "movie" } }),
      "POST /open-apis/im/v1/images": () => ++attempts === 3 ? { code: 400, msg: "refused" } : { code: 0, data: { image_key: "img" } },
    });
    const jpeg = new Uint8Array([255, 216, 255, 224]);
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const oversized = new Uint8Array(200 * 1024 + 1);
    oversized.set(jpeg);
    for (const thumbnail of [jpeg, png, png.slice(0, 4), oversized, jpeg]) {
      await adapter.port.sendMedia!("oc_group", { kind: "video", bytes: new Uint8Array([1]), filename: "clip.mp4", thumbnail });
    }
    const images = h.callsTo("/images").map((c) => (c.raw as FormData).get("image") as File);
    expect(images.map((f) => [f.name, f.type])).toEqual([
      ["cover.jpg", "image/jpeg"], ["cover.png", "image/png"], ["cover.jpg", "image/jpeg"],
    ]);
    const video = { file_key: "movie" };
    const covered = { ...video, image_key: "img" };
    expect(h.callsTo("/messages").map((c) => JSON.parse(c.body.content))).toEqual([covered, covered, video, video, video]);
  });

  test("hostile video names and mentions stay inert and a refused caption preserves the receipt", async () => {
    const { h, adapter } = setup({}, {
      "POST /open-apis/im/v1/files": () => ({ code: 0, data: { file_key: "movie" } }),
      "POST /open-apis/im/v1/messages/om_1/reply": () => ({ code: 400, msg: "refused" }),
    });
    const id = await adapter.port.sendMedia!("oc_group", {
      kind: "video", bytes: new Uint8Array([1]), filename: '../folder\\clip"\r\n.mp4', title: 'clip\r\n<at user_id="all">all</at>',
    });
    expect(id).toBe("om_1");
    expect(h.callsTo("/files")[0]!.body).toMatchObject({ file_name: "clip.mp4", file: "<file clip.mp4>" });
    expect(JSON.parse(h.callsTo("/reply")[0]!.body.content).text).toBe('clip＜at user_id="all">all</at>');
    expect(h.callsTo("/messages")).toHaveLength(1);
  });

  test("react maps emoji to emoji_type, replaces and removes the bot's reaction", async () => {
    let n = 0;
    const { h, adapter } = setup({}, {
      "POST /open-apis/im/v1/messages/om_1/reactions": () => ({ code: 0, data: { reaction_id: `r${++n}` } }),
      "GET /open-apis/im/v1/messages/om_2/reactions": () => ({ code: 0, data: { items: [
        { reaction_id: "mine", operator: { operator_id: "cli_test", operator_type: "app" } },
        { reaction_id: "theirs", operator: { operator_id: "ou_ann", operator_type: "user" } },
      ] } }),
    });
    await adapter.port.react!("oc_group", "om_1", "👍");
    expect(h.calls.at(-1)!.body).toEqual({ reaction_type: { emoji_type: "THUMBSUP" } });
    await adapter.port.react!("oc_group", "om_1", "👍");
    expect(h.callsTo("/om_1/reactions")).toHaveLength(1);
    await adapter.port.react!("oc_group", "om_1", "DONE");
    expect(h.calls.at(-2)).toMatchObject({ method: "DELETE" });
    expect(h.calls.at(-2)!.url.pathname).toEndWith("/om_1/reactions/r1");
    expect(h.calls.at(-1)!.body).toEqual({ reaction_type: { emoji_type: "DONE" } });
    await adapter.port.react!("oc_group", "om_1", null);
    expect(h.calls.at(-1)!.url.pathname).toEndWith("/om_1/reactions/r2");
    await adapter.port.react!("oc_group", "om_2", null);
    expect(h.calls.filter((c) => c.method === "DELETE" && c.url.pathname.includes("/om_2/")).map((c) => c.url.pathname.split("/").at(-1))).toEqual(["mine"]);
    await expect(adapter.port.react!("oc_group", "om_1", "🦄")).rejects.toThrow(/no reaction/);
  });
});

describe("native tools", () => {
  function toolCtx(over: { chatId?: string; type?: string; instanceId?: string; turn?: Record<string, string> } = {}) {
    return {
      caller: { id: "ou_ann", name: "Ann", isOwner: false, capabilities: ["chat", "mod"] },
      chat: { scopeKey: `inst1:chat:${over.chatId ?? "oc_group"}`, type: over.type ?? "chat", instanceId: over.instanceId ?? "inst1", chatId: over.chatId ?? "oc_group", title: "Lab" },
      isOwnerDm: false,
      ...(over.turn ? { turn: over.turn } : {}),
      signal: new AbortController().signal,
      storage: {} as any,
      http: {} as any,
    } as any;
  }

  function tools(answers: Record<string, Answer> = {}) {
    const { h, adapter } = setup({}, answers);
    const byName = new Map((adapter.tools ?? []).map((t) => [t.name, t]));
    const run = (name: string, args: unknown, c = toolCtx()) => {
      const tool = byName.get(name)!;
      return tool.execute(tool.schema.parse(args) as never, c);
    };
    return { h, byName, run };
  }

  test("the instance declares exactly the tools listed in plugin.json and definePlugin", async () => {
    const manifest = await Bun.file(new URL("../plugins/channel-feishu/plugin.json", import.meta.url)).json();
    const plugin = (await import("../plugins/channel-feishu/src/index.ts")).default as any;
    const { byName } = tools();
    expect([...byName.keys()].sort()).toEqual(manifest.permissions.tools);
    expect([...plugin.permissions.tools].sort()).toEqual(manifest.permissions.tools);
    expect(byName.get("feishu_send_card")).toMatchObject({ anyOf: ["chat"], scopes: ["chat", "dm"] });
    expect(byName.get("feishu_set_chat_info")).toMatchObject({ anyOf: ["mod"], scopes: ["chat"] });
  });

  test("OP-12 lost native card receipt is uncertain", async () => {
    const { run } = tools({ "POST /open-apis/im/v1/messages": () => new Response("", { status: 502 }) });
    expect(await run("feishu_send_card", { title: "Hi", markdown: "x" })).toMatchObject({ post: { kind: "text", certainty: "uncertain" } });
  });

  test("feishu_send_card sends a header card with link buttons, in topics and DMs", async () => {
    const { h, run } = tools();
    const result = await run("feishu_send_card", { title: "Deploy", markdown: "**done**", template: "green", buttons: [{ text: "Open", url: "https://example.com" }] }, toolCtx({ turn: { threadId: "om_root" } }));
    expect(result).toMatchObject({ data: { ok: true }, post: { kind: "text", certainty: "sent" } });
    const call = h.calls.find((c) => c.url.pathname.endsWith("/om_root/reply"))!;
    expect(call.body).toMatchObject({ msg_type: "interactive", reply_in_thread: true });
    const card = JSON.parse(call.body.content);
    expect(card.header).toEqual({ title: { tag: "plain_text", content: "Deploy" }, template: "green" });
    expect(card.body.elements[0]).toEqual({ tag: "markdown", content: "**done**" });
    expect(card.body.elements[1].columns[0].elements[0].behaviors).toEqual([{ type: "open_url", default_url: "https://example.com" }]);
    await run("feishu_send_card", { title: "Hi", markdown: "x" }, toolCtx({ chatId: "ou_ann", type: "dm" }));
    expect(h.calls.at(-1)!.url.searchParams.get("receive_id_type")).toBe("open_id");
    await expect(run("feishu_send_card", { title: "Hi", markdown: "x" }, toolCtx({ instanceId: "other" }))).rejects.toThrow(/it belongs to/);
  });

  test("feishu_set_chat_info updates the group's name and description", async () => {
    const { h, run } = tools({ "PUT /open-apis/im/v1/chats/oc_bad": () => ({ code: 232011, msg: "no permission" }) });
    expect(await run("feishu_set_chat_info", { name: "Lab 2", description: "" })).toEqual({ ok: true, name: "Lab 2", description: "" });
    expect(h.calls.at(-1)).toMatchObject({ method: "PUT", body: { name: "Lab 2", description: "" } });
    expect(h.calls.at(-1)!.url.pathname).toBe("/open-apis/im/v1/chats/oc_group");
    await expect(run("feishu_set_chat_info", {})).rejects.toThrow(/at least/);
    await expect(run("feishu_set_chat_info", { name: "x" }, toolCtx({ chatId: "oc_bad" }))).rejects.toThrow(/Feishu refused to update the chat info/);
  });
});

describe("a command after a mention (textAfterMention)", () => {
  const bot = { key: "@_user_1", id: { open_id: "ou_bot" }, name: "Seek" };
  const ann = { key: "@_user_2", id: { open_id: "ou_ann" }, name: "Ann" };
  const text = (value: string) => JSON.stringify({ text: value });
  test("is read from the mention record of the placeholder the text begins with", () => {
    expect(feishuAfterMention("text", text("@_user_1 /stop"), [bot], "ou_bot")).toBe("/stop");
    // Feishu may join a mention and what follows without a space; the record says where the mention ends.
    expect(feishuAfterMention("text", text("@_user_1/stop"), [bot], "ou_bot")).toBe("/stop");
    expect(feishuAfterMention("text", text("@_user_1 /skill notes @_user_2"), [bot, ann], "ou_bot")).toBe("/skill notes @Ann");
    expect(parseContent("text", text("@_user_1 /skill notes @_user_2"), [bot, ann]).text.endsWith("/skill notes @Ann")).toBe(true);
    // Another account first, two mentions joined, a mention further on, a rich post, no record: nothing.
    expect(feishuAfterMention("text", text("@_user_2 /stop"), [bot, ann], "ou_bot")).toBeUndefined();
    expect(feishuAfterMention("text", text("@_user_2@_user_1 /stop"), [bot, ann], "ou_bot")).toBeUndefined();
    expect(feishuAfterMention("text", text("hi @_user_1 /stop"), [bot], "ou_bot")).toBeUndefined();
    expect(feishuAfterMention("text", text("@Seek /stop"), [], "ou_bot")).toBeUndefined();
    expect(feishuAfterMention("post", text("@_user_1 /stop"), [bot], "ou_bot")).toBeUndefined();
    expect(feishuAfterMention("text", text("@_user_1 /stop"), [bot], undefined)).toBeUndefined();
    expect(feishuAfterMention("text", "not json", [bot], "ou_bot")).toBeUndefined();
    // "@_user_1" is the beginning of "@_user_10": the longer key is the one at the start.
    const tenth = { key: "@_user_10", id: { open_id: "ou_ann" }, name: "Ann" };
    expect(feishuAfterMention("text", text("@_user_10 /stop"), [bot, tenth], "ou_bot")).toBeUndefined();
  });
});

test("OP-08 startup rejects on abort", async () => {
  const { h, adapter, sockets } = setup();
  const result = adapter.start(() => {}).then(() => "ready", () => "rejected");
  await until(() => sockets[0]);
  h.abort();
  await adapter.stop();
  await tick();
  expect(await Promise.race([result, Promise.resolve("pending")])).toBe("rejected");
});
test.each(previewCases)("OP-49 a final DM reply adopts the %s frame", async (_name, frame, answer) => {
  const { h, adapter } = setup();
  await adapter.streamPort!.sendDraft("oc_p2p", 1, { text: frame, format: "markdown" });
  expect(await adapter.port.send("oc_p2p", { text: answer, format: "markdown" }, { replyTo: "m1" })).toBe("om_1");
  expect(h.callsTo("/messages")).toHaveLength(1);
  expect(h.callsTo("/reply")).toHaveLength(0);
  expect(h.callsTo("/cards/card_1")[0]!.method).toBe("PUT");
  await adapter.stop();
});

test("OP-49 a notification leaves the DM preview available for the reply", async () => {
  const { adapter } = setup();
  const msg = { text: "draft", format: "plain" as const };
  await adapter.streamPort!.sendDraft("oc_p2p", 1, msg);
  const notice = await adapter.port.send("oc_p2p", { ...msg, text: "Scheduled alert: meeting" });
  expect(notice).not.toBe("om_1");
  expect(await adapter.port.send("oc_p2p", msg, { replyTo: "m1" })).toBe("om_1");
  await adapter.stop();
});

test("OP-11 lost reply receipt cannot trigger top-level send", async () => {
  const { h, adapter } = setup({}, { "POST .*/reply": () => new Response("") });
  await expect(adapter.port.send("oc_group", { text: "hi", format: "plain" }, { replyTo: "om_old" })).rejects.toThrow();
  expect(h.callsTo("/messages")).toHaveLength(0);
});

test("OP-11 lost CardKit send receipt never retries as a plain card", async () => {
  const { h, adapter } = setup({}, { "POST .*/messages": () => new Response("") });
  await expect(adapter.streamPort!.sendDraft("oc_group", 1, { text: "hi", format: "plain" })).rejects.toThrow();
  expect(h.callsTo("/messages")).toHaveLength(1);
});

test("OP-33 unresolved P2P lookup is not a chat destination", async () => {
  expect(await setup().adapter.port.directory!.lookupChat!("oc_p2p")).toBeNull();
});

test("OP-34 truncated search is unknown", async () => {
  const { adapter } = setup({}, { "GET .*/members": () => ({ code: 0, data: { items: [], has_more: true, page_token: "x" } }) });
  expect(await adapter.port.directory!.getMember!("oc_group", "ou_ann")).toBeNull();
});

test("OP-35 removal refusal preserves state", async () => {
  const { h, adapter } = setup({}, { "DELETE .*/members": () => ({ code: 232011, msg: "denied" }) });
  await expect(adapter.modPort!.ban("oc_group", "ou_ann")).rejects.toThrow();
  expect(h.storage.has("ban:oc_group:ou_ann")).toBe(false);
});

test("OP-39 preserve DM card routing on lookup failure", async () => {
  const { h, adapter } = setup({ mode: "webhook", verificationTokenSecret: "token" }, { "GET .*/oc_p2p": () => ({ code: 232011 }) });
  await adapter.start(async e => {
    h.events.push(e);
    if (e.type === "action") await adapter.interactionPort!.answerAction(e.action.actionId, "ok");
  });
  const id = await adapter.port.send("ou_ann", { text: "hi", format: "plain" });
  await post(adapter, { schema: "2.0", header: { event_id: "card1", event_type: "card.action.trigger", token: VERIFY_TOKEN },
    event: { operator: { open_id: "ou_ann" }, action: { tag: "button", value: { tgseek: "act:1" } }, context: { open_chat_id: "oc_p2p", open_message_id: id } } });
  expect(h.events[0].action).toMatchObject({ chatId: "ou_ann", chatType: "private" });
});

test("OP-48 silent socket closes, OP-38 server reconnect interval applies", async () => {
  const { adapter, sockets } = setup({}, { "POST /callback/ws/endpoint": () => ({ code: 0, data: { URL: "wss://x", ClientConfig: { PingInterval: 10, ReconnectInterval: 7 } } }) });
  const ready = adapter.start(() => {});
  const ws = await until(() => sockets[0]);
  vi.useFakeTimers();
  try {
    ws.open();
    await ready;
    vi.advanceTimersByTime(20_000);
    await tick();
    expect(ws.readyState).toBe(3);
    vi.advanceTimersByTime(499);
    await tick();
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(501);
    await tick();
    expect(sockets).toHaveLength(2);
    sockets[1]!.open();
    await tick();
    sockets[1]!.close();
    await tick();
    vi.advanceTimersByTime(7999);
    await tick();
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(1001);
    await tick();
    expect(sockets).toHaveLength(3);
  } finally { vi.useRealTimers(); await adapter.stop(); }
});

test.each(["2", "Thu, 01 Jan 1970 00:00:02 GMT"])("OP-54 empty 429 honors Retry-After %s", async header => {
  let attempts = 0;
  const { adapter } = setup({}, { "POST .*/messages": () => ++attempts === 1 ? new Response("", { status: 429, headers: { "retry-after": header } }) : { code: 0, data: { message_id: "ok" } } });
  vi.useFakeTimers({ now: 0 });
  try {
    const send = adapter.port.send("oc_group", { text: "hi", format: "plain" }).catch(() => "failed");
    await tick();
    vi.advanceTimersByTime(1999);
    await tick();
    expect(attempts).toBe(1);
    vi.advanceTimersByTime(1);
    expect(await send).toBe("ok");
  } finally { vi.useRealTimers(); }
});

test("OP-55 cancelling one waiter leaves token refresh alive", async () => {
  const { h } = setup();
  const gate = Promise.withResolvers<Response>();
  let shared: AbortSignal | null | undefined;
  h.ctx.http.fetch = async (_, opts) => { shared = opts?.signal; return gate.promise; };
  const api = new FeishuApi(h.ctx.http, "https://x", "app", "secret");
  const c = new AbortController();
  const one = api.tenantToken(c.signal).catch(() => "aborted");
  const two = api.tenantToken();
  c.abort();
  await tick();
  gate.resolve(Response.json({ code: 0, tenant_access_token: "ok" }));
  expect(shared?.aborted).toBe(false);
  expect(await one).toBe("aborted");
  expect(await two).toBe("ok");
});

test("OP-59 post anchors expose unique links", async () => {
  const { h, adapter } = setup({ mode: "webhook", verificationTokenSecret: "token" });
  await adapter.start(e => { h.events.push(e); });
  await post(adapter, receive({ message_type: "post", content: JSON.stringify({ content: [Array.from({ length: 55 }, (_, i) => ({ tag: "a", href: "https://x/" + i, text: "X" }))] }) }));
  expect((await until(() => h.events[0])).message.links).toHaveLength(50);
});

test("OP-34 unavailable owner lookup fails the admin list", async () => {
  const { adapter } = setup({}, { "GET .*/oc_group": () => ({ code: 232011, msg: "denied" }) });
  await expect(adapter.port.directory!.listAdministrators!("oc_group")).rejects.toThrow();
});

test("OP-11 only a rejected target permits a new top-level send", async () => {
  const { adapter, h } = setup({}, { "POST .*/reply": () => ({ code: 230011, msg: "message was recalled" }) });
  expect(await adapter.port.send("oc_group", { text: "hi", format: "plain" }, { replyTo: "om_old" })).toBe("om_1");
  expect(h.callsTo("/messages")).toHaveLength(1);
});

test("OP-49 an exact draftId adopts the DM preview even when the final text shares no prefix", async () => {
  const { h, adapter } = setup();
  await adapter.streamPort!.sendDraft("oc_p2p", 7, { text: "Thinking…", format: "markdown" });
  expect(await adapter.port.send("oc_p2p", { text: "Done: result", format: "markdown" }, { replyTo: "m1", draftId: 7 })).toBe("om_1");
  expect(h.callsTo("/messages")).toHaveLength(1);
  expect(h.callsTo("/reply")).toHaveLength(0);
  expect(h.callsTo("/cards/card_1")[0]!.method).toBe("PUT");
  expect(h.calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
  await adapter.stop();
});

test("OP-49 another draftId leaves the active DM preview alone and sends a new message", async () => {
  const { h, adapter } = setup();
  await adapter.streamPort!.sendDraft("oc_p2p", 7, { text: "draft", format: "markdown" });
  const other = await adapter.port.send("oc_p2p", { text: "draft final", format: "markdown" }, { replyTo: "m1", draftId: 8 });
  expect(other).not.toBe("om_1");
  expect(h.callsTo("/cards/card_1")).toHaveLength(0);
  expect(h.calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
  expect(await adapter.port.send("oc_p2p", { text: "Real answer", format: "markdown" }, { replyTo: "m1", draftId: 7 })).toBe("om_1");
  expect(h.callsTo("/cards/card_1")[0]!.method).toBe("PUT");
  await adapter.stop();
});

test("OP-49 a draftId that never had a preview sends a normal message", async () => {
  const { h, adapter } = setup();
  const id = await adapter.port.send("oc_p2p", { text: "answer", format: "markdown" }, { replyTo: "m1", draftId: 9 });
  expect(id).toBeTruthy();
  expect(h.callsTo("/cards/")).toHaveLength(0);
  expect(h.calls.filter((c) => c.method === "DELETE" || c.method === "PUT")).toHaveLength(0);
  await adapter.stop();
});
