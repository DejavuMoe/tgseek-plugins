import { afterEach, describe, expect, test } from "bun:test";
import { harness, until, type Harness, type RecordedCall } from "./harness.ts";
import {
  createWeixinInstance,
  decryptAes128Ecb,
  encryptAes128Ecb,
  parseAesKey,
  randomUin,
  splitText,
  textOf,
  WeixinConfig,
} from "../plugins/channel-weixin/src/index.ts";

const TOKEN = "bot-token-very-secret-123";
const API = "ilinkai.weixin.qq.com";
const CDN = "novac2c.cdn.weixin.qq.com";
const USER = "o9cq80abc@im.wechat";

let active: Array<{ h: Harness<unknown>; stop: () => Promise<void> }> = [];
afterEach(async () => {
  for (const a of active) {
    a.h.abort();
    await a.stop();
  }
  active = [];
});

type Answer = (call: RecordedCall) => unknown;

function setup(config: Partial<WeixinConfig> = {}, answers: Record<string, Answer> = {}, secrets: Record<string, string> = {}) {
  const parsed = WeixinConfig.parse(config);
  const h = harness(parsed, {
    platform: "weixin",
    secrets,
    async route(call) {
      const endpoint = call.url.pathname.split("/").pop()!;
      const answer = answers[call.url.host === CDN ? "cdn" : endpoint];
      if (answer) return answer(call);
      if (endpoint === "getupdates") {
        await Bun.sleep(10);
        return { ret: 0, msgs: [], get_updates_buf: call.body.get_updates_buf };
      }
      return { ret: 0 };
    },
  });
  const adapter = createWeixinInstance(h.ctx, { qrPollMs: 5, maxRetryMs: 20 });
  active.push({ h: h as Harness<unknown>, stop: () => adapter.stop() });
  return { h, adapter };
}

function expectIlinkHeaders(call: RecordedCall, token = TOKEN) {
  expect(call.headers.get("content-type")).toBe("application/json");
  expect(call.headers.get("authorizationtype")).toBe("ilink_bot_token");
  expect(call.headers.get("authorization")).toBe(`Bearer ${token}`);
  const uin = call.headers.get("x-wechat-uin")!;
  expect(Buffer.from(uin, "base64").toString()).toMatch(/^\d{1,10}$/);
}

describe("helpers", () => {
  test("AES-128-ECB keys: hex, base64 of raw bytes, base64 of hex", () => {
    const hex = "00112233445566778899aabbccddeeff";
    const raw = Buffer.from(hex, "hex");
    expect([...parseAesKey(hex)]).toEqual([...raw]);
    expect([...parseAesKey(raw.toString("base64"))]).toEqual([...raw]);
    expect([...parseAesKey(Buffer.from(hex).toString("base64"))]).toEqual([...raw]);
    expect(() => parseAesKey("short")).toThrow();
    const plain = new TextEncoder().encode("hello image bytes");
    const sealed = encryptAes128Ecb(plain, hex);
    expect(sealed.length % 16).toBe(0);
    expect(new TextDecoder().decode(decryptAes128Ecb(sealed, raw.toString("base64")))).toBe("hello image bytes");
  });

  test("X-WECHAT-UIN is fresh base64 of a decimal uint32", () => {
    const seen = new Set(Array.from({ length: 20 }, () => randomUin()));
    expect(seen.size).toBeGreaterThan(1);
    for (const v of seen) expect(Number(Buffer.from(v, "base64").toString())).toBeLessThanOrEqual(0xffffffff);
  });

  test("splitText keeps chunks within the limit", () => {
    expect(splitText("short", 10)).toEqual(["short"]);
    const parts = splitText(`${"a".repeat(6)}\n${"b".repeat(6)}`, 10);
    expect(parts).toEqual(["aaaaaa\n", "bbbbbb"]);
    expect(splitText("😀".repeat(5), 2)).toEqual(["😀😀", "😀😀", "😀"]);
  });

  test("textOf reads text items, voice transcriptions and the legacy field", () => {
    expect(textOf({ item_list: [{ type: 1, text_item: { text: "hi" } }, { type: 3, voice_item: { text: "spoken" } }] })).toBe("hi\nspoken");
    expect(textOf({ text: " legacy " })).toBe("legacy");
  });
});

describe("QR binding", () => {
  test("wait → scaned → confirmed saves the token, never reports it, then polls getupdates", async () => {
    const states = ["wait", "scaned", "scaned", "confirmed"];
    const { h, adapter } = setup({}, {
      get_bot_qrcode: () => ({ qrcode: "qr-1", qrcode_img_content: "https://liteapp.weixin.qq.com/q/qr-1" }),
      get_qrcode_status: () => {
        const status = states.shift() ?? "confirmed";
        return status === "confirmed"
          ? { status, bot_token: TOKEN, ilink_bot_id: "bot-1@im.bot", ilink_user_id: "owner@im.wechat" }
          : { status };
      },
    });
    await adapter.start(async () => undefined);
    await until(() => h.callsTo("/getupdates").length > 0);

    const qr = h.callsTo("/get_bot_qrcode")[0]!;
    expect(qr.method).toBe("GET");
    expect(qr.url.host).toBe(API);
    expect(qr.url.searchParams.get("bot_type")).toBe("3");
    expect(h.callsTo("/get_qrcode_status")[0]!.url.searchParams.get("qrcode")).toBe("qr-1");

    expect(h.statuses[0]).toEqual({ state: "awaiting_qr", qr: "https://liteapp.weixin.qq.com/q/qr-1", qrStatus: "wait", message: "Scan with WeChat to bind ClawBot" });
    expect(h.statuses.filter((s) => s.qrStatus === "scaned")).toHaveLength(1);
    expect(h.statuses).toContainEqual({ state: "running", account: "bot-1@im.bot" });
    expect(h.storage.get("auth")).toEqual({ token: TOKEN, botId: "bot-1@im.bot", userId: "owner@im.wechat" });
    expect(JSON.stringify(h.statuses)).not.toContain(TOKEN);
    expect(JSON.stringify(h.logs)).not.toContain(TOKEN);

    const poll = h.callsTo("/getupdates")[0]!;
    expect(poll.method).toBe("POST");
    expectIlinkHeaders(poll);
    expect(poll.body).toMatchObject({ get_updates_buf: "" });
    expect(adapter.port.identity.id).toBe("bot-1@im.bot");
  });

  test("accepts token field aliases", async () => {
    const { h, adapter } = setup({}, {
      get_bot_qrcode: () => ({ qrcode: "q", qrcode_img_content: "img" }),
      get_qrcode_status: () => ({ status: "confirmed", bearer_token: TOKEN, bot_id: "b2" }),
    });
    await adapter.start(async () => undefined);
    await until(() => h.callsTo("/getupdates").length > 0);
    expect(h.storage.get("auth")).toEqual({ token: TOKEN, botId: "b2" });
  });

  test("an expired QR code is replaced automatically", async () => {
    let qrN = 0;
    let statusN = 0;
    const { h, adapter } = setup({}, {
      get_bot_qrcode: () => ({ qrcode: `qr-${++qrN}`, qrcode_img_content: `img-${qrN}` }),
      get_qrcode_status: (call) => (call.url.searchParams.get("qrcode") === "qr-1"
        ? { status: ++statusN > 1 ? "expired" : "wait" }
        : { status: "confirmed", bot_token: TOKEN, ilink_bot_id: "b" }),
    });
    await adapter.start(async () => undefined);
    await until(() => h.callsTo("/getupdates").length > 0);
    expect(h.callsTo("/get_bot_qrcode")).toHaveLength(2);
    expect(h.statuses.filter((s) => s.state === "awaiting_qr").map((s) => s.qr)).toEqual(["img-1", "img-2"]);
  });

  test("gives up with an error status after five refreshes", async () => {
    const { h, adapter } = setup({}, {
      get_bot_qrcode: () => ({ qrcode: "q", qrcode_img_content: "img" }),
      get_qrcode_status: () => ({ status: "expired" }),
    });
    await adapter.start(async () => undefined);
    await until(() => h.statuses.some((s) => s.state === "error"));
    expect(h.callsTo("/get_bot_qrcode")).toHaveLength(6);
    expect(h.callsTo("/getupdates")).toHaveLength(0);
    expect(adapter.isRunning!()).toBe(false);
  });

  test("a stored binding skips the QR code", async () => {
    const { h, adapter } = setup();
    h.storage.set("auth", { token: TOKEN, botId: "b" });
    const again = createWeixinInstance(h.ctx, { qrPollMs: 5 });
    active.push({ h: h as Harness<unknown>, stop: () => again.stop() });
    await again.start(async () => undefined);
    await until(() => h.callsTo("/getupdates").length > 0);
    expect(h.callsTo("/get_bot_qrcode")).toHaveLength(0);
    void adapter;
  });
});

describe("token secret mode", () => {
  test("skips QR login and polls getupdates with the vault token", async () => {
    const { h, adapter } = setup({ tokenSecret: "wx" }, {}, { wx: TOKEN });
    await adapter.start(async () => undefined);
    await until(() => h.callsTo("/getupdates").length > 0);
    expect(h.callsTo("/get_bot_qrcode")).toHaveLength(0);
    expect(h.statuses[0]).toEqual({ state: "running", mode: "token" });
    expect(h.storage.has("auth")).toBe(false);
    expectIlinkHeaders(h.callsTo("/getupdates")[0]!);
  });

  test("an expired session reports an error instead of looping", async () => {
    const { h, adapter } = setup({ tokenSecret: "wx" }, { getupdates: () => ({ ret: -14, errmsg: "session timeout" }) }, { wx: TOKEN });
    await adapter.start(async () => undefined);
    await until(() => h.statuses.some((s) => s.state === "error"));
    expect(h.callsTo("/getupdates")).toHaveLength(1);
  });
});

describe("messages", () => {
  const KEY_HEX = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";
  const IMAGE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5]);

  function pollingSetup() {
    let delivered = false;
    const sent: any[] = [];
    const answers: Record<string, Answer> = {
      async getupdates(call) {
        if (!delivered) {
          delivered = true;
          return {
            ret: 0,
            get_updates_buf: "cursor-1",
            msgs: [
              { message_id: 1001, from_user_id: USER, to_user_id: "bot@im.bot", message_type: 1, create_time_ms: 1_700_000_000_000, context_token: "ctx-A",
                item_list: [{ type: 1, text_item: { text: "你好" } }] },
              { message_id: 1001, from_user_id: USER, message_type: 1, context_token: "ctx-A", item_list: [{ type: 1, text_item: { text: "duplicate" } }] },
              { message_id: 1002, from_user_id: USER, message_type: 1, context_token: "ctx-B",
                item_list: [{ type: 2, image_item: { media: { encrypt_query_param: "enc=1&x", aes_key: Buffer.from(KEY_HEX).toString("base64") }, mid_size: 32 } }] },
              { message_id: 1003, from_user_id: "bot@im.bot", message_type: 2, item_list: [{ type: 1, text_item: { text: "echo" } }] },
            ],
          };
        }
        await Bun.sleep(10);
        return { ret: 0, msgs: [], get_updates_buf: call.body.get_updates_buf };
      },
      cdn: () => new Response(encryptAes128Ecb(IMAGE, KEY_HEX) as BlobPart),
      sendmessage: (call) => {
        sent.push(call);
        return { ret: 0 };
      },
      getconfig: () => ({ ret: 0, typing_ticket: "ticket-1" }),
    };
    const s = setup({ tokenSecret: "wx" }, answers, { wx: TOKEN });
    return { ...s, sent };
  }

  test("getupdates: cursor persistence, dedup, context_token capture, text and encrypted images", async () => {
    const { h, adapter } = pollingSetup();
    const events: any[] = [];
    await adapter.start(async (e) => void events.push(e));
    await until(() => h.callsTo("/getupdates").length >= 2);
    await until(() => events.length >= 2);

    expect(h.storage.get("cursor")).toBe("cursor-1");
    expect(h.callsTo("/getupdates")[1]!.body.get_updates_buf).toBe("cursor-1");
    expect(events).toHaveLength(2);

    const text = events[0].message;
    expect(text).toMatchObject({ platform: "weixin", chatId: USER, chatType: "private", messageId: "1001", text: "你好", kind: "text", timestampMs: 1_700_000_000_000 });
    expect(text.sender).toMatchObject({ id: USER, isBot: false });

    const image = events[1].message;
    expect(image).toMatchObject({ messageId: "1002", text: "[图片]", kind: "media" });
    expect(image.images).toHaveLength(1);
    expect(h.callsTo("/download")).toHaveLength(0); // lazy
    const bytes = await image.images[0].load();
    expect([...bytes]).toEqual([...IMAGE]);
    const download = h.callsTo("/download")[0]!;
    expect(download.url.host).toBe(CDN);
    expect(download.url.pathname).toBe("/c2c/download");
    expect(download.url.searchParams.get("encrypted_query_param")).toBe("enc=1&x");

    expect(h.storage.get(`context:${USER}`)).toBe("ctx-B");
  });

  test("sendmessage echoes the latest context_token with the iLink headers", async () => {
    const { h, adapter, sent } = pollingSetup();
    await adapter.start(async () => undefined);
    await until(() => h.storage.get(`context:${USER}`) === "ctx-B");

    const id = await adapter.port.send(USER, { text: "回复", format: "plain" });
    expect(sent).toHaveLength(1);
    const call = sent[0] as RecordedCall;
    expect(call.method).toBe("POST");
    expect(call.url.host).toBe(API);
    expectIlinkHeaders(call);
    expect(call.body.msg).toEqual({
      from_user_id: "",
      to_user_id: USER,
      client_id: id,
      message_type: 2,
      message_state: 2,
      context_token: "ctx-B",
      item_list: [{ type: 1, text_item: { text: "回复" } }],
    });
    expect(id).toMatch(/^[0-9a-f-]{36}$/);

    const long = "x".repeat(4500);
    await adapter.port.send(USER, { text: long, format: "plain" });
    expect(sent.slice(1).map((c) => c.body.msg.item_list[0].text_item.text.length)).toEqual([4000, 500]);
    expect(new Set(sent.map((c) => c.headers.get("x-wechat-uin"))).size).toBeGreaterThan(1);
  });

  test("send without a context_token fails clearly", async () => {
    const { adapter } = setup({ tokenSecret: "wx" }, {}, { wx: TOKEN });
    await expect(adapter.port.send("stranger@im.wechat", { text: "hi", format: "plain" })).rejects.toThrow("context_token");
  });

  test("a context_token survives a restart through storage", async () => {
    const sent: any[] = [];
    const h2 = harness(WeixinConfig.parse({ tokenSecret: "wx" }), { secrets: { wx: TOKEN }, route: (call) => (sent.push(call), { ret: 0 }) });
    h2.storage.set(`context:${USER}`, "ctx-stored");
    const adapter = createWeixinInstance(h2.ctx);
    await adapter.port.send(USER, { text: "hi", format: "plain" });
    expect(sent[0].body.msg.context_token).toBe("ctx-stored");
  });

  test("sendTyping: getconfig ticket then sendtyping; errors are swallowed", async () => {
    const { h, adapter } = pollingSetup();
    await adapter.start(async () => undefined);
    await until(() => h.storage.get(`context:${USER}`) === "ctx-B");
    await adapter.port.sendTyping!(USER);
    await adapter.port.sendTyping!(USER);
    expect(h.callsTo("/getconfig")).toHaveLength(1);
    expect(h.callsTo("/getconfig")[0]!.body).toMatchObject({ ilink_user_id: USER, context_token: "ctx-B" });
    expect(h.callsTo("/sendtyping")).toHaveLength(2);
    expect(h.callsTo("/sendtyping")[0]!.body).toMatchObject({ ilink_user_id: USER, typing_ticket: "ticket-1", status: 1 });
    expectIlinkHeaders(h.callsTo("/sendtyping")[0]!);

    const failing = setup({ tokenSecret: "wx" }, { getconfig: () => new Response("boom", { status: 500 }) }, { wx: TOKEN });
    failing.h.storage.set(`context:${USER}`, "c");
    const typing = createWeixinInstance(failing.h.ctx);
    await typing.port.sendTyping!(USER); // does not throw
  });

  test("errors never carry the bot token", async () => {
    const { adapter } = setup({ tokenSecret: "wx" }, { sendmessage: () => new Response(`denied for Bearer ${TOKEN}`, { status: 401 }) }, { wx: TOKEN });
    const h = active.at(-1)!.h;
    h.storage.set(`context:${USER}`, "c");
    const fresh = createWeixinInstance(h.ctx as any);
    const err = await fresh.port.send(USER, { text: "x", format: "plain" }).catch((e) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect(String(err)).not.toContain(TOKEN);
    void adapter;
  });
});
