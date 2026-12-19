import { vi, afterEach, describe, expect, test } from "bun:test";
import { createCipheriv, randomBytes } from "node:crypto";
import { tick, FakeSocket, harness, until, type Harness, type RecordedCall } from "./harness.ts";
import {
  createWeComInstance, decryptWeComCallback, decryptWeComMedia, encryptWeComCallback, parseWeComXml, splitBytes, stripMention,
  toWeComMarkdown, verifyWeComSignature, WeComConfig, weComSignature,
} from "../plugins/channel-wecom/src/index.ts";

const AES_KEY = "jWmYm7qr5nMoAUwZRjGtBxmz3KA1tkAj3ykkR6q2B2C"; // 43 chars (WeCom docs sample format)
const TOKEN = "QDG6eK";
const CORP = "wx5823bf96d3bd56c7";

let active: Harness<unknown>[] = [];
afterEach(() => {
  for (const h of active) h.abort();
  active = [];
});

/** PKCS#7 (32-byte blocks) AES-256-CBC with IV = key[0..16], as WeCom encrypts media. */
function encryptMedia(plain: Uint8Array, keyB64: string): Uint8Array {
  const key = Buffer.from(keyB64, "base64");
  const n = 32 - (plain.length % 32);
  const padded = Buffer.concat([Buffer.from(plain), Buffer.alloc(n, n)]);
  const cipher = createCipheriv("aes-256-cbc", key, key.subarray(0, 16));
  cipher.setAutoPadding(false);
  return new Uint8Array(Buffer.concat([cipher.update(padded), cipher.final()]));
}

describe("crypto and XML", () => {
  test("callback signature: valid and tampered", () => {
    const sig = weComSignature(TOKEN, "1409659813", "1372623149", "enc");
    expect(verifyWeComSignature(TOKEN, "1409659813", "1372623149", "enc", sig)).toBe(true);
    expect(verifyWeComSignature(TOKEN, "1409659813", "1372623149", "enc", sig.toUpperCase())).toBe(true);
    expect(verifyWeComSignature(TOKEN, "1409659813", "1372623149", "enc2", sig)).toBe(false);
    expect(verifyWeComSignature("other", "1409659813", "1372623149", "enc", sig)).toBe(false);
    expect(verifyWeComSignature(TOKEN, "1409659813", "1372623149", "enc", "")).toBe(false);
  });


  test("callback payload: round trip, wrong CorpID and bad padding are rejected", () => {
    const encrypted = encryptWeComCallback(AES_KEY, "<xml>你好</xml>", CORP);
    expect(decryptWeComCallback(AES_KEY, encrypted, CORP)).toBe("<xml>你好</xml>");
    expect(decryptWeComCallback(AES_KEY, encrypted)).toBe("<xml>你好</xml>");
    expect(() => decryptWeComCallback(AES_KEY, encrypted, "wrongcorp")).toThrow(/receive id/);

    // A block whose last byte is an impossible pad length.
    const key = Buffer.from(`${AES_KEY}=`, "base64");
    const bad = Buffer.alloc(32, 0x41);
    bad[31] = 0;
    const cipher = createCipheriv("aes-256-cbc", key, key.subarray(0, 16));
    cipher.setAutoPadding(false);
    const forged = Buffer.concat([cipher.update(bad), cipher.final()]).toString("base64");
    expect(() => decryptWeComCallback(AES_KEY, forged, CORP)).toThrow(/padding/);
    expect(() => decryptWeComCallback("short", encrypted)).toThrow();
  });

  test("media: AES-256-CBC with PKCS#7, key with or without '='", () => {
    const keyB64 = randomBytes(32).toString("base64");
    const plain = new Uint8Array(randomBytes(1000));
    const enc = encryptMedia(plain, keyB64);
    expect(decryptWeComMedia(enc, keyB64)).toEqual(plain);
    expect(decryptWeComMedia(enc, keyB64.replace(/=+$/, ""))).toEqual(plain);
    expect(() => decryptWeComMedia(enc.subarray(0, 31), keyB64)).toThrow();
  });

  test("XML: CDATA verbatim and entities decoded", () => {
    const xml = "<xml><ToUserName><![CDATA[ww1]]></ToUserName><FromUserName>ann</FromUserName><CreateTime>1700000000</CreateTime>"
      + "<MsgType><![CDATA[text]]></MsgType><Content>a &amp; b &lt;c&gt; &quot;d&quot; &apos;e&apos;</Content><MsgId>123</MsgId><AgentID>1000002</AgentID></xml>";
    expect(parseWeComXml(xml)).toEqual({
      ToUserName: "ww1", FromUserName: "ann", CreateTime: "1700000000", MsgType: "text", Content: "a & b <c> \"d\" 'e'", MsgId: "123", AgentID: "1000002",
    });
    expect(parseWeComXml("<xml><Content><![CDATA[<b>&amp;</b>]]></Content></xml>").Content).toBe("<b>&amp;</b>");
  });

  test("text helpers", () => {
    expect(toWeComMarkdown("||s|| ~~x~~ `||k||`")).toBe("s x `||k||`");
    expect(stripMention("@机器人 你好")).toBe("你好");
    const parts = splitBytes("你".repeat(3000), 4000);
    expect(parts.every((p) => new TextEncoder().encode(p).length <= 4000)).toBe(true);
    expect(parts.join("")).toBe("你".repeat(3000));
  });
});

// ---------------------------------------------------------------- aibot

function aibot(config: Partial<WeComConfig> = {}, options: { route?: (call: RecordedCall) => unknown; proxyMode?: "proxy" } = {}) {
  const parsed = WeComConfig.parse({ botId: "bot1", botSecretSecret: "bs", ...config });
  const h = harness(parsed, { platform: "wecom", secrets: { bs: "bot-secret" }, ...(options.route ? { route: options.route } : {}), ...(options.proxyMode ? { proxyMode: options.proxyMode } : {}) });
  active.push(h as Harness<unknown>);
  const sockets: FakeSocket[] = [];
  const adapter = createWeComInstance(h.ctx, {
    heartbeatMs: 30,
    connect: (url) => {
      const socket = new FakeSocket(url);
      // The test server acknowledges every command.
      socket.onSend = (data) => {
        const frame = JSON.parse(String(data));
        queueMicrotask(() => socket.receive(JSON.stringify({ headers: { req_id: frame.headers.req_id }, errcode: 0, errmsg: "ok" })));
      };
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  return { h, adapter, sockets };
}

async function started(config: Partial<WeComConfig> = {}, options: Parameters<typeof aibot>[1] = {}) {
  const t = aibot(config, options);
  const start = t.adapter.start(async (e) => void t.h.events.push(e));
  const ws = await until(() => t.sockets[0]);
  ws.open();
  await start;
  return { ...t, ws, frames: (cmd: string) => ws.sentJson().filter((f) => f.cmd === cmd) };
}

const callback = (reqId: string, body: Record<string, unknown>) => JSON.stringify({ cmd: "aibot_msg_callback", headers: { req_id: reqId }, body });

describe("aibot long connection", () => {
  test("subscribes on connect and sends ping heartbeats", async () => {
    const { ws, frames, h, adapter } = await started();
    expect(ws.url).toBe("wss://openws.work.weixin.qq.com");
    expect(frames("aibot_subscribe")[0]).toMatchObject({ cmd: "aibot_subscribe", body: { bot_id: "bot1", secret: "bot-secret" } });
    expect(typeof frames("aibot_subscribe")[0].headers.req_id).toBe("string");
    await until(() => frames("ping").length >= 2);
    expect(frames("ping")[0].body).toBeUndefined();
    expect(h.statuses.at(-1)).toMatchObject({ state: "connected", transport: "aibot" });
    await adapter.stop();
  });

  test("a rejected subscription fails start", async () => {
    const t = aibot();
    const start = t.adapter.start(() => undefined);
    const ws = await until(() => t.sockets[0]);
    ws.onSend = (data) => {
      const frame = JSON.parse(String(data));
      queueMicrotask(() => ws.receive(JSON.stringify({ headers: { req_id: frame.headers.req_id }, errcode: 40001, errmsg: "invalid secret" })));
    };
    ws.open();
    await expect(start).rejects.toThrow(/40001/);
  });

  test("private text, group @text, dedup and own messages", async () => {
    const { ws, h } = await started();
    ws.receive(callback("r1", { msgid: "m1", aibotid: "bot1", chattype: "single", from: { userid: "ann" }, msgtype: "text", text: { content: "hello" } }));
    ws.receive(callback("r1", { msgid: "m1", aibotid: "bot1", chattype: "single", from: { userid: "ann" }, msgtype: "text", text: { content: "hello" } }));
    ws.receive(callback("r2", { msgid: "m2", chatid: "wrgroup1", chattype: "group", from: { userid: "bob" }, msgtype: "text", text: { content: "@seek 帮我看看" } }));
    ws.receive(callback("r3", { msgid: "m3", chattype: "single", from: { userid: "bot1" }, msgtype: "text", text: { content: "echo" } }));
    await until(() => h.events.length >= 2);
    await Bun.sleep(20);
    expect(h.events).toHaveLength(2);
    expect(h.events[0].message).toMatchObject({ platform: "wecom", chatId: "ann", chatType: "private", messageId: "m1", text: "hello", sender: { id: "ann" } });
    expect(h.events[1].message).toMatchObject({ chatId: "wrgroup1", chatType: "group", text: "帮我看看", mentionsSelf: true, sender: { id: "bob" } });
  });

  test("mixed text + encrypted image, and quotes", async () => {
    const keyB64 = randomBytes(32).toString("base64");
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const enc = encryptMedia(png, keyB64);
    const { ws, h } = await started({}, {
      route: (call) => call.url.host === "img.work.weixin.qq.com" ? new Response(enc as BodyInit) : undefined,
    });
    ws.receive(callback("r1", {
      msgid: "m1", chattype: "single", from: { userid: "ann" }, msgtype: "mixed",
      mixed: { msg_item: [{ msgtype: "text", text: { content: "看图" } }, { msgtype: "image", image: { url: "https://img.work.weixin.qq.com/a", aeskey: keyB64 } }] },
    }));
    ws.receive(callback("r2", {
      msgid: "m2", chattype: "single", from: { userid: "ann" }, msgtype: "text", text: { content: "解释一下" },
      quote: { msgtype: "text", text: { content: "原文" } },
    }));
    await until(() => h.events.length === 2);
    const mixed = h.events[0].message;
    expect(mixed).toMatchObject({ text: "看图", kind: "text" });
    expect(mixed.images).toHaveLength(1);
    expect(await mixed.images[0].load()).toEqual(png);
    expect(h.events[1].message.replyTo).toMatchObject({ text: "原文" });
  });

  test("streaming drafts and the final send share one stream id", async () => {
    const { ws, h, adapter, frames } = await started();
    ws.receive(callback("req-A", { msgid: "m1", chattype: "single", from: { userid: "ann" }, msgtype: "text", text: { content: "hi" } }));
    await until(() => h.events.length === 1);
    expect(await adapter.streamPort!.sendDraft("ann", 1, { text: "part", format: "markdown" })).toBe(true);
    // Throttled: a second frame within 300 ms is dropped.
    expect(await adapter.streamPort!.sendDraft("ann", 1, { text: "part two", format: "markdown" })).toBe(true);
    await adapter.port.send("ann", { text: "final **answer** ||x||", format: "markdown" });
    const replies = frames("aibot_respond_msg");
    expect(replies).toHaveLength(2);
    expect(replies[0]).toMatchObject({ headers: { req_id: "req-A" }, body: { msgtype: "stream", stream: { finish: false, content: "part" } } });
    expect(replies[1]).toMatchObject({ headers: { req_id: "req-A" }, body: { msgtype: "stream", stream: { finish: true, content: "final **answer** x" } } });
    expect(replies[1].body.stream.id).toBe(replies[0].body.stream.id);
    // The callback is used up: a draft now has nothing to stream into.
    expect(await adapter.streamPort!.sendDraft("ann", 2, { text: "late", format: "markdown" })).toBe(false);
  });

  test("a proactive send without a callback uses aibot_send_msg with the known chat type", async () => {
    const { ws, h, adapter, frames } = await started({ streaming: false });
    expect(adapter.streamPort).toBeUndefined();
    ws.receive(callback("r1", { msgid: "m1", chatid: "wrgroup1", chattype: "group", from: { userid: "bob" }, msgtype: "text", text: { content: "@seek hi" } }));
    await until(() => h.events.length === 1);
    await adapter.port.send("wrgroup1", { text: "reply", format: "markdown" });
    await adapter.port.send("wrgroup1", { text: "digest", format: "markdown" });
    await adapter.port.send("ann", { text: "plain", format: "plain" });
    expect(frames("aibot_respond_msg")).toHaveLength(1);
    const pushes = frames("aibot_send_msg");
    expect(pushes[0].body).toEqual({ chatid: "wrgroup1", chat_type: 2, msgtype: "markdown", markdown: { content: "digest" } });
    expect(pushes[1].body).toEqual({ chatid: "ann", msgtype: "text", text: { content: "plain" } });
    expect(h.storage.get("chattype:wrgroup1")).toBe(2);
  });

  test("buttons as a template card, the card event and answerAction", async () => {
    const { ws, h, adapter, frames } = await started();
    ws.receive(callback("r1", { msgid: "m1", chatid: "wrgroup1", chattype: "group", from: { userid: "bob" }, msgtype: "text", text: { content: "@seek verify" } }));
    await until(() => h.events.length === 1);
    const taskId = await adapter.port.send("wrgroup1", { text: "请选择\n答案是哪个？", format: "markdown" }, {
      buttons: [[{ text: "A", data: "vf:a:b:1" }, { text: "B", data: "vf:a:b:2" }], [{ text: "Docs", url: "https://d.io" }]],
    });
    const cardReply = frames("aibot_respond_msg")[0];
    expect(cardReply.headers.req_id).toBe("r1");
    expect(cardReply.body.msgtype).toBe("template_card");
    expect(cardReply.body.template_card).toMatchObject({
      card_type: "button_interaction", main_title: { title: "请选择" }, task_id: taskId,
      button_list: [{ text: "A", style: 1, key: "vf:a:b:1" }, { text: "B", style: 1, key: "vf:a:b:2" }],
    });
    expect(cardReply.body.template_card.sub_title_text).toContain("Docs: https://d.io");

    ws.receive(JSON.stringify({
      cmd: "aibot_event_callback", headers: { req_id: "ev-1" },
      body: { msgid: "e1", chatid: "wrgroup1", chattype: "group", from: { userid: "bob" }, msgtype: "event",
        event: { eventtype: "template_card_event", template_card_event: { card_type: "button_interaction", event_key: "vf:a:b:2", task_id: taskId } } },
    }));
    const action = await until(() => h.events.find((e) => e.type === "action"));
    expect(action.action).toMatchObject({ chatId: "wrgroup1", chatType: "group", actionId: "e1", data: "vf:a:b:2", messageId: taskId, user: { id: "bob" } });
    await adapter.interactionPort!.answerAction("e1", "验证通过");
    const update = frames("aibot_respond_update_msg")[0];
    expect(update.headers.req_id).toBe("ev-1");
    expect(update.body).toMatchObject({ response_type: "update_template_card", template_card: { card_type: "text_notice", sub_title_text: "验证通过", task_id: taskId } });

    // Without a callback the card is pushed.
    await adapter.port.send("wrgroup1", { text: "again", format: "markdown" }, { buttons: [[{ text: "OK", data: "x" }]] });
    expect(frames("aibot_send_msg")[0].body).toMatchObject({ chatid: "wrgroup1", chat_type: 2, msgtype: "template_card" });
  });

  test("a proxy-only instance without the core socket facade fails closed", async () => {
    const h = harness(WeComConfig.parse({ botId: "bot1", botSecretSecret: "bs" }), { platform: "wecom", secrets: { bs: "s" }, proxyMode: "proxy" });
    active.push(h as Harness<unknown>);
    const adapter = createWeComInstance(h.ctx);
    await expect(adapter.start(() => undefined)).rejects.toThrow(/proxy/);
  });

  test("required fields per mode", () => {
    const h = harness(WeComConfig.parse({}), { platform: "wecom" });
    active.push(h as Harness<unknown>);
    expect(() => createWeComInstance(h.ctx)).toThrow(/botId/);
    const h2 = harness(WeComConfig.parse({ mode: "app", corpId: CORP }), { platform: "wecom" });
    active.push(h2 as Harness<unknown>);
    expect(() => createWeComInstance(h2.ctx)).toThrow(/agentId/);
  });
});

// ---------------------------------------------------------------- app

function app() {
  const parsed = WeComConfig.parse({
    mode: "app", corpId: CORP, agentId: 1000002, corpSecretSecret: "cs", callbackTokenSecret: "tk", encodingAesKeySecret: "ak",
  });
  let tokens = 0;
  let sent = 0;
  const h = harness(parsed, {
    platform: "wecom",
    secrets: { cs: "corp-secret", tk: TOKEN, ak: AES_KEY },
    route(call): unknown {
      expect(call.url.host).toBe("qyapi.weixin.qq.com");
      switch (call.url.pathname) {
        case "/cgi-bin/gettoken":
          expect(call.url.searchParams.get("corpid")).toBe(CORP);
          expect(call.url.searchParams.get("corpsecret")).toBe("corp-secret");
          return { errcode: 0, errmsg: "ok", access_token: `tok${++tokens}`, expires_in: 7200 };
        case "/cgi-bin/message/send":
          return { errcode: 0, errmsg: "ok", msgid: `msg${++sent}` };
        case "/cgi-bin/media/get":
          return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/jpeg" } });
        case "/cgi-bin/media/upload":
          return { errcode: 0, errmsg: "ok", type: call.url.searchParams.get("type"), media_id: `mid-${call.url.searchParams.get("type")}` };
        default:
          return undefined;
      }
    },
  });
  active.push(h as Harness<unknown>);
  return { h, adapter: createWeComInstance(h.ctx) };
}

function callbackRequest(xml: string, { token = TOKEN, method = "POST", timestamp = String(Math.floor(Date.now() / 1000)) } = {}): Request {
  const encrypt = encryptWeComCallback(AES_KEY, xml, CORP);
  const nonce = "n0nce";
  const sig = weComSignature(token, timestamp, nonce, encrypt);
  const q = `msg_signature=${sig}&timestamp=${timestamp}&nonce=${nonce}`;
  if (method === "GET") return new Request(`https://x/webhooks/channel/inst1?${q}&echostr=${encodeURIComponent(encrypt)}`);
  return new Request(`https://x/webhooks/channel/inst1?${q}`, {
    method: "POST", body: `<xml><ToUserName><![CDATA[${CORP}]]></ToUserName><Encrypt><![CDATA[${encrypt}]]></Encrypt><AgentID><![CDATA[1000002]]></AgentID></xml>`,
  });
}

describe("self-built app", () => {
  test("GET URL verification returns the plaintext echostr; a bad signature gets 401", async () => {
    const { adapter } = app();
    const res = await adapter.handleWebhook!(callbackRequest("1234567890", { method: "GET" }));
    expect(res.status).toBe(200);
    expect((await adapter.handleWebhook!(callbackRequest("1234567890", { method: "GET", timestamp: "1409659813" }))).status).toBe(401);
    expect(await res.text()).toBe("1234567890");
    expect((await adapter.handleWebhook!(callbackRequest("1234567890", { method: "GET", token: "wrong" }))).status).toBe(401);
  });

  test("POST encrypted XML: text and image are dispatched, a forged request gets 401", async () => {
    const { h, adapter } = app();
    await adapter.start(async (e) => void h.events.push(e));
    const textXml = `<xml><ToUserName><![CDATA[${CORP}]]></ToUserName><FromUserName><![CDATA[ann]]></FromUserName><CreateTime>1700000000</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[你好]]></Content><MsgId>1001</MsgId><AgentID>1000002</AgentID></xml>`;
    const res = await adapter.handleWebhook!(callbackRequest(textXml));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("success");
    const imageXml = `<xml><FromUserName><![CDATA[ann]]></FromUserName><CreateTime>1700000001</CreateTime><MsgType><![CDATA[image]]></MsgType><PicUrl><![CDATA[https://p.qpic.cn/x]]></PicUrl><MediaId><![CDATA[media1]]></MediaId><MsgId>1002</MsgId></xml>`;
    await adapter.handleWebhook!(callbackRequest(imageXml));
    expect((await adapter.handleWebhook!(callbackRequest(textXml, { token: "wrong" }))).status).toBe(401);
    await until(() => h.events.length === 2);
    expect(h.events[0].message).toMatchObject({ chatId: "ann", chatType: "private", messageId: "1001", text: "你好", timestampMs: 1700000000000 });
    const image = h.events[1].message;
    expect(image).toMatchObject({ text: "[图片]", kind: "media" });
    expect(await image.images[0].load()).toEqual(new Uint8Array([1, 2, 3]));
    expect(h.callsTo("/cgi-bin/media/get")[0]!.url.searchParams.get("media_id")).toBe("media1");
  });

  test("failed app dispatch returns non-2xx and retry succeeds", async () => {
    const { h, adapter } = app();
    let calls = 0;
    await adapter.start(async (e) => { calls++; if (calls === 1) throw new Error("temporary"); h.events.push(e); });
    const xml = `<xml><ToUserName><![CDATA[${CORP}]]></ToUserName><FromUserName><![CDATA[ann]]></FromUserName><CreateTime>1700000010</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[retry]]></Content><MsgId>1010</MsgId><AgentID>1000002</AgentID></xml>`;
    const timestamp = String(Math.floor(Date.now() / 1000));
    expect((await adapter.handleWebhook!(callbackRequest(xml, { timestamp }))).status).toBe(500);
    expect((await adapter.handleWebhook!(callbackRequest(xml, { timestamp }))).status).toBe(200);
    await until(() => h.events[0]);
    expect(calls).toBe(2);
    expect(h.events).toHaveLength(1);
  });

  test("invalid and not-ready callbacks do not poison the signed replay key", async () => {
    const { h, adapter } = app();
    const xml = `<xml><ToUserName><![CDATA[${CORP}]]></ToUserName><FromUserName><![CDATA[ann]]></FromUserName><CreateTime>1700000011</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[order]]></Content><MsgId>1011</MsgId><AgentID>1000002</AgentID></xml>`;
    const timestamp = String(Math.floor(Date.now() / 1000));
    expect((await adapter.handleWebhook!(callbackRequest(xml, { timestamp, token: "wrong" }))).status).toBe(401);
    expect((await adapter.handleWebhook!(callbackRequest(xml, { timestamp }))).status).toBe(503);
    await adapter.start(async (e) => void h.events.push(e));
    expect((await adapter.handleWebhook!(callbackRequest(xml, { timestamp }))).status).toBe(200);
    await until(() => h.events[0]);
  });

  test("access token is cached and Markdown is delivered through message/send", async () => {
    const { h, adapter } = app();
    await adapter.start(() => undefined);
    expect(adapter.interactionPort).toBeUndefined();
    await adapter.port.send("ann", { text: "**hi** ||x||", format: "markdown" });
    await adapter.port.send("ann", { text: "plain", format: "plain" });
    expect(h.callsTo("/cgi-bin/gettoken")).toHaveLength(1);
    const sends = h.callsTo("/cgi-bin/message/send");
    expect(sends[0]!.url.searchParams.get("access_token")).toBe("tok1");
    expect(sends[0]!.body).toEqual({ touser: "ann", msgtype: "markdown", agentid: 1000002, markdown: { content: "**hi** x" } });
    expect(sends[1]!.body).toEqual({ touser: "ann", msgtype: "text", agentid: 1000002, text: { content: "plain" } });
  });
});

describe("SDK v2.1: files, media and native tools", () => {
  const toolCtx = (chatId: string, over: { instanceId?: string; type?: string } = {}) => ({
    caller: { id: "ann", name: "ann", isOwner: false, capabilities: ["chat"] },
    chat: { scopeKey: `inst1:dm:${chatId}`, type: over.type ?? "dm", instanceId: over.instanceId ?? "inst1", chatId, title: chatId },
    isOwnerDm: false,
    signal: new AbortController().signal,
    storage: {} as any,
    http: {} as any,
  }) as any;

  test("aibot: encrypted file and video messages become lazy InboundAttachments", async () => {
    const keyB64 = randomBytes(32).toString("base64");
    const pdf = new TextEncoder().encode("%PDF-1.7 tgseek");
    const { ws, h } = await started({}, {
      route: (call) => call.url.host === "file.work.weixin.qq.com" ? new Response(encryptMedia(pdf, keyB64) as BodyInit) : undefined,
    });
    ws.receive(callback("r1", { msgid: "f1", chattype: "single", from: { userid: "ann" }, msgtype: "file", file: { url: "https://file.work.weixin.qq.com/f", aeskey: keyB64 } }));
    ws.receive(callback("r2", { msgid: "f2", chatid: "wrgroup1", chattype: "group", from: { userid: "bob" }, msgtype: "video", video: { url: "https://file.work.weixin.qq.com/v", aeskey: keyB64 } }));
    await until(() => h.events.length === 2);
    const file = h.events[0].message;
    expect(file).toMatchObject({ text: "[文件]", kind: "media" });
    expect(file.attachments[0]).toMatchObject({ kind: "document" });
    expect(await file.attachments[0].load()).toEqual(pdf);
    expect(h.events[1].message).toMatchObject({ text: "[视频]" });
    expect(h.events[1].message.attachments[0]).toMatchObject({ kind: "video", mime: "video/mp4" });
  });

  test("aibot: no sendMedia (the long connection sends no media); wecom_send_card answers the callback or pushes", async () => {
    const { ws, h, adapter, frames } = await started();
    expect(adapter.port.sendMedia).toBeUndefined();
    const manifest = await Bun.file(new URL("../plugins/channel-wecom/plugin.json", import.meta.url)).json();
    const plugin = (await import("../plugins/channel-wecom/src/index.ts")).default as any;
    expect((adapter.tools ?? []).map((t) => t.name).sort()).toEqual(manifest.permissions.tools);
    expect([...plugin.permissions.tools].sort()).toEqual(manifest.permissions.tools);
    const tool = adapter.tools![0]!;
    expect(tool).toMatchObject({ name: "wecom_send_card", anyOf: ["chat"], scopes: ["chat", "dm"] });
    const run = (args: unknown, c: any) => tool.execute(tool.schema.parse(args) as never, c);

    ws.receive(callback("r1", { msgid: "m1", chattype: "single", from: { userid: "ann" }, msgtype: "text", text: { content: "hi" } }));
    await until(() => h.events.length === 1);
    const result = await run({ title: "部署完成", description: "版本 v2\n全部通过", highlight: "100%", url: "https://ci.example.com/1", button_text: "查看" }, toolCtx("ann"));
    expect(result).toMatchObject({ data: { ok: true }, post: { kind: "text", certainty: "sent" } });
    const reply = frames("aibot_respond_msg")[0];
    expect(reply.headers.req_id).toBe("r1");
    expect(reply.body.template_card).toMatchObject({
      card_type: "text_notice", main_title: { title: "部署完成", desc: "版本 v2" }, emphasis_content: { title: "100%" },
      jump_list: [{ type: 1, title: "查看", url: "https://ci.example.com/1" }], card_action: { type: 1, url: "https://ci.example.com/1" },
    });
    await run({ title: "提醒" }, toolCtx("ann"));
    expect(frames("aibot_send_msg")[0].body).toMatchObject({ chatid: "ann", chat_type: 1, msgtype: "template_card", template_card: { card_type: "text_notice", card_action: { type: 0 } } });
    await expect(run({ title: "x" }, toolCtx("ann", { instanceId: "other" }))).rejects.toThrow(/it belongs to/);
  });

  test("app: inbound voice and video media download through media/get", async () => {
    const { h, adapter } = app();
    await adapter.start(async (e) => void h.events.push(e));
    const voiceXml = `<xml><FromUserName><![CDATA[ann]]></FromUserName><CreateTime>1700000002</CreateTime><MsgType><![CDATA[voice]]></MsgType><MediaId><![CDATA[vm1]]></MediaId><Format><![CDATA[amr]]></Format><Recognition><![CDATA[你好呀]]></Recognition><MsgId>2001</MsgId></xml>`;
    const videoXml = `<xml><FromUserName><![CDATA[ann]]></FromUserName><CreateTime>1700000003</CreateTime><MsgType><![CDATA[video]]></MsgType><MediaId><![CDATA[vd1]]></MediaId><ThumbMediaId><![CDATA[th]]></ThumbMediaId><MsgId>2002</MsgId></xml>`;
    await adapter.handleWebhook!(callbackRequest(voiceXml));
    await adapter.handleWebhook!(callbackRequest(videoXml));
    await until(() => h.events.length === 2);
    const voice = h.events[0].message;
    expect(voice).toMatchObject({ text: "你好呀", kind: "text" });
    expect(voice.attachments[0]).toMatchObject({ kind: "voice", mime: "audio/amr" });
    expect(await voice.attachments[0].load()).toEqual(new Uint8Array([1, 2, 3]));
    expect(h.callsTo("/cgi-bin/media/get").at(-1)!.url.searchParams.get("media_id")).toBe("vm1");
    expect(h.events[1].message).toMatchObject({ text: "[视频]", kind: "media" });
    expect(h.events[1].message.attachments[0]).toMatchObject({ kind: "video" });
  });

  test("app: sendMedia uploads temporary media and sends image / voice / video / file", async () => {
    const { h, adapter } = app();
    await adapter.start(() => undefined);
    await adapter.port.sendMedia!("ann", { kind: "photo", bytes: new Uint8Array([1]), filename: "a.png", mime: "image/png", caption: "看图" });
    const upload = h.callsTo("/cgi-bin/media/upload")[0]!;
    expect(upload.url.searchParams.get("type")).toBe("image");
    expect(upload.body).toEqual({ media: "<file a.png>" });
    const sends = () => h.callsTo("/cgi-bin/message/send").map((c) => c.body);
    expect(sends()[0]).toEqual({ touser: "ann", agentid: 1000002, msgtype: "image", image: { media_id: "mid-image" } });
    expect(sends()[1]).toEqual({ touser: "ann", msgtype: "text", agentid: 1000002, text: { content: "看图" } });

    await adapter.port.sendMedia!("ann", { kind: "voice", bytes: new Uint8Array([1]), filename: "v.amr" });
    expect(sends()[2]).toMatchObject({ msgtype: "voice", voice: { media_id: "mid-voice" } });
    await adapter.port.sendMedia!("ann", { kind: "video", bytes: new Uint8Array([1]), filename: "c.mp4", caption: "演示" });
    expect(sends()[3]).toMatchObject({ msgtype: "video", video: { media_id: "mid-video", title: "c.mp4", description: "演示" } });
    expect(sends()).toHaveLength(4);
    // A non-AMR voice and a document both go out as files.
    await adapter.port.sendMedia!("ann", { kind: "voice", bytes: new Uint8Array([1]), filename: "v.ogg", mime: "audio/ogg" });
    await adapter.port.sendMedia!("ann", { kind: "document", bytes: new Uint8Array([1]), filename: "r.pdf" });
    expect(sends().slice(4).map((b) => b.msgtype)).toEqual(["file", "file"]);
    expect(h.callsTo("/cgi-bin/media/upload").map((c) => c.url.searchParams.get("type"))).toEqual(["image", "voice", "video", "file", "file"]);
  });

  test("OP-12 missing card receipt reports uncertainty", async () => {
    const { h, adapter } = app();
    await adapter.start(() => {});
    h.ctx.http.fetch = async () => Response.json({ errcode: 0 });
    const tool = adapter.tools![0]!;
    const result = await tool.execute(tool.schema.parse({ title: "hello" }) as never, toolCtx("ann"));
    expect(result).toMatchObject({ post: { kind: "text", certainty: "uncertain" } });
  });

  test("app: wecom_send_card sends a textcard with a link, otherwise a Markdown card", async () => {
    const { h, adapter } = app();
    await adapter.start(() => undefined);
    const tool = adapter.tools![0]!;
    const run = (args: unknown) => tool.execute(tool.schema.parse(args) as never, toolCtx("ann"));
    await run({ title: "审批通过", description: "<b>报销</b>单 #42", highlight: "¥128", url: "https://oa.example.com/42", button_text: "打开" });
    expect(h.callsTo("/cgi-bin/message/send")[0]!.body).toEqual({
      touser: "ann", agentid: 1000002, msgtype: "textcard",
      textcard: { title: "审批通过", description: '&lt;b&gt;报销&lt;/b&gt;单 #42\n<div class="highlight">¥128</div>', url: "https://oa.example.com/42", btntxt: "打开" },
    });
    await run({ title: "提醒", description: "明天开会" });
    expect(h.callsTo("/cgi-bin/message/send")[1]!.body).toMatchObject({ msgtype: "markdown", markdown: { content: "**提醒**\n明天开会" } });
  });
});

test("OP-08 startup rejects on abort", async () => {
  const { h, adapter, sockets } = aibot();
  const result = adapter.start(() => {}).then(() => "ready", () => "rejected");
  await until(() => sockets[0]);
  h.abort();
  await adapter.stop();
  await tick();
  expect(await Promise.race([result, Promise.resolve("pending")])).toBe("rejected");
});

test("OP-09 failed resubscription closes the failed socket", async () => {
  const { adapter, ws, sockets } = await started();
  vi.useFakeTimers();
  try {
    ws.close();
    await tick();
    vi.advanceTimersByTime(3000);
    await tick();
    const next = sockets[1]!;
    next.onSend = data => next.receive(JSON.stringify({ headers: JSON.parse(String(data)).headers, errcode: 40001 }));
    next.open();
    await tick();
    expect(next.readyState).toBe(3);
  } finally { vi.useRealTimers(); await adapter.stop(); }
});

test("OP-10 stream and final stay on original callback", async () => {
  const { h, adapter, ws, frames } = await started();
  const msg = { text: "one", format: "plain" as const };
  for (const id of ["a", "b"]) {
    ws.receive(callback(id, { msgid: id, chattype: "single", from: { userid: "ann" }, msgtype: "text", text: { content: "hi" } }));
    await until(() => h.events.length === (id === "a" ? 1 : 2));
    await adapter.streamPort!.sendDraft("ann", 1, msg);
  }
  await adapter.port.send("ann", msg);
  await adapter.port.send("ann", msg);
  expect(frames("aibot_respond_msg").map(f => f.headers.req_id)).toEqual(["a", "a", "b"]);
  await adapter.stop();
});

test("OP-13 require HTTP success, errcode and receipt", async () => {
  const { h, adapter } = app();
  await adapter.start(() => {});
  for (const response of [Response.json({ errcode: 0, msgid: "bad" }, { status: 502 }), Response.json({ msgid: "bad" }), Response.json({ errcode: 0 })]) {
    h.ctx.http.fetch = async () => response;
    await expect(adapter.port.send("ann", { text: "a", format: "plain" })).rejects.toThrow();
  }
});

test("OP-45 app document uses file upload", async () => {
  const { h, adapter } = app();
  await adapter.port.sendDocument!("ann", { name: "t.txt", bytes: new Uint8Array([1]) });
  expect(h.callsTo("/message/send")[0]!.body.msgtype).toBe("file");
});
