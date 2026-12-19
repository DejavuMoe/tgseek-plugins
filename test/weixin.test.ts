import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { CHANNEL_VERSION, CLIENT_VERSION_NUM, encodeClientVersion, IlinkClient, IlinkError, parseWeixinApiJson } from "../plugins/channel-weixin/src/ilink.ts";
import { harness, until, type Harness, type RecordedCall } from "./harness.ts";
import {
  createWeixinInstance,
  decryptAes128Ecb,
  encryptAes128Ecb,
  itemTypeOf,
  MAX_FILE_BYTES,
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

function seedContext(storage: Map<string, unknown>, token: string) {
  storage.set("binding", createHash("sha256").update(JSON.stringify(["https://" + API, TOKEN])).digest("hex"));
  storage.set("context:" + USER, { token, expiresAt: Date.now() + 60_000 });
}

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
  expect(call.headers.get("ilink-app-id")).toBe("bot");
  expect(call.headers.get("ilink-app-clientversion")).toBe(String(0x00020102));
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

  function pollingSetup(retryBatch = false) {
    let delivered = false;
    let attempts = 0;
    const sent: any[] = [];
    const answers: Record<string, Answer> = {
      async getupdates(call) {
        if (!delivered || (retryBatch && attempts < 2)) {
          delivered = true;
          attempts++;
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

  test("missing and empty poll cursors preserve the last saved cursor and the next request", async () => {
    const replies = [{ get_updates_buf: "buf-1" }, {}, { get_updates_buf: "" }];
    const { h, adapter } = setup({ tokenSecret: "wx" }, {
      async getupdates() {
        if (replies.length) return replies.shift();
        await Bun.sleep(10);
        return {};
      },
    }, { wx: TOKEN });
    await adapter.start(() => {});
    await until(() => h.callsTo("/getupdates").length >= 4);
    expect(h.storage.get("cursor")).toBe("buf-1");
    expect(h.callsTo("/getupdates").slice(0, 4).map((call) => call.body.get_updates_buf))
      .toEqual(["", "buf-1", "buf-1", "buf-1"]);
  });

  test("the cursor commits only after the whole batch is dispatched", async () => {
    const { h, adapter } = pollingSetup();
    const cursors: unknown[] = [];
    await adapter.start(() => { cursors.push(h.storage.get("cursor")); });
    await until(() => h.storage.get("cursor") === "cursor-1");
    expect(cursors.every((cursor) => cursor === undefined)).toBe(true);
  });

  test("a failed dispatch does not discard the rest of the committed batch", async () => {
    const { h, adapter } = pollingSetup(true);
    const received: string[] = [];
    let rejected = true;
    await adapter.start((event) => {
      if (event.type !== "message") return;
      if (event.message.messageId === "1001" && rejected) { rejected = false; throw new Error("rejected"); }
      received.push(event.message.messageId);
    });
    await until(() => h.storage.get("cursor") === "cursor-1");
    expect(received).toContain("1001");
    expect(received).toContain("1002");
    expect(h.callsTo("/getupdates")[1]!.body.get_updates_buf).toBe("");
  });

  test("bad items do not hide valid text or break image and attachment extraction", async () => {
    const { h, adapter } = setup({ tokenSecret: "wx" }, {
      async getupdates(call) {
        if (call.body.get_updates_buf) {
          await Bun.sleep(10);
          return { msgs: [] };
        }
        return { get_updates_buf: "next", msgs: [{
          message_id: 1, from_user_id: USER, message_type: 1,
          item_list: [null, "bad", 7, { type: 1, text_item: { text: "still here" } }],
        }] };
      },
    }, { wx: TOKEN });
    await adapter.start((event) => { h.events.push(event); });
    expect((await until(() => h.events[0])).message.text).toBe("still here");
  });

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

    expect(h.ctx.storage.get<{ token: string }>(`context:${USER}`)?.token).toBe("ctx-B");
  });

  test("sendmessage echoes the latest context_token with the iLink headers", async () => {
    const { h, adapter, sent } = pollingSetup();
    await adapter.start(async () => undefined);
    await until(() => h.ctx.storage.get<{ token: string }>(`context:${USER}`)?.token === "ctx-B");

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
    seedContext(h2.storage, "ctx-stored");
    const adapter = createWeixinInstance(h2.ctx);
    await adapter.port.send(USER, { text: "hi", format: "plain" });
    expect(sent[0].body.msg.context_token).toBe("ctx-stored");
  });

  test("sendTyping: getconfig ticket then sendtyping; errors are swallowed", async () => {
    const { h, adapter } = pollingSetup();
    await adapter.start(async () => undefined);
    await until(() => h.ctx.storage.get<{ token: string }>(`context:${USER}`)?.token === "ctx-B");
    await adapter.port.sendTyping!(USER);
    await adapter.port.sendTyping!(USER);
    expect(h.callsTo("/getconfig")).toHaveLength(1);
    expect(h.callsTo("/getconfig")[0]!.body).toMatchObject({ ilink_user_id: USER, context_token: "ctx-B" });
    expect(h.callsTo("/sendtyping")).toHaveLength(2);
    expect(h.callsTo("/sendtyping")[0]!.body).toMatchObject({ ilink_user_id: USER, typing_ticket: "ticket-1", status: 1 });
    expectIlinkHeaders(h.callsTo("/sendtyping")[0]!);

    const failing = setup({ tokenSecret: "wx" }, { getconfig: () => new Response("boom", { status: 500 }) }, { wx: TOKEN });
    seedContext(failing.h.storage, "c");
    const typing = createWeixinInstance(failing.h.ctx);
    await typing.port.sendTyping!(USER); // does not throw
  });

  test("errors never carry the bot token", async () => {
    const { adapter } = setup({ tokenSecret: "wx" }, { sendmessage: () => new Response(`denied for Bearer ${TOKEN}`, { status: 401 }) }, { wx: TOKEN });
    const h = active.at(-1)!.h;
    seedContext(h.storage, "c");
    const fresh = createWeixinInstance(h.ctx as any);
    const err = await fresh.port.send(USER, { text: "x", format: "plain" }).catch((e) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect(String(err)).not.toContain(TOKEN);
    void adapter;
  });
});

describe("media", () => {
  const KEY_HEX = "00112233445566778899aabbccddeeff";
  const VOICE = new Uint8Array([2, 0x23, 0x21, 0x53, 0x49, 0x4c, 0x4b]);
  const FILE = new TextEncoder().encode("%PDF-1.7 hello");
  const VIDEO = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]);

  test("itemTypeOf: images and videos natively, the rest as files", () => {
    expect(itemTypeOf({ kind: "photo", filename: "a.jpg", mime: "image/jpeg" })).toBe("image");
    expect(itemTypeOf({ kind: "sticker", filename: "s.webp" })).toBe("image");
    expect(itemTypeOf({ kind: "animation", filename: "a.gif", mime: "image/gif" })).toBe("image");
    expect(itemTypeOf({ kind: "animation", filename: "a.mp4", mime: "video/mp4" })).toBe("video");
    expect(itemTypeOf({ kind: "video", filename: "v.mp4" })).toBe("video");
    expect(itemTypeOf({ kind: "voice", filename: "v.ogg", mime: "audio/ogg" })).toBe("file");
    expect(itemTypeOf({ kind: "document", filename: "r.pdf", mime: "application/pdf" })).toBe("file");
    expect(itemTypeOf({ kind: "photo", filename: "x.svg", mime: "image/svg+xml" })).toBe("file");
  });

  test("inbound voice notes, files and videos become lazy, decrypted attachments", async () => {
    const aes = Buffer.from(KEY_HEX).toString("base64");
    const blobs: Record<string, Uint8Array> = { voice: VOICE, file: FILE, video: VIDEO };
    let delivered = false;
    const { h, adapter } = setup({ tokenSecret: "wx" }, {
      async getupdates(call) {
        if (!delivered) {
          delivered = true;
          return {
            ret: 0,
            get_updates_buf: "c1",
            msgs: [
              { message_id: 2001, from_user_id: USER, message_type: 1, context_token: "ctx", item_list: [{ type: 3, voice_item: { media: { encrypt_query_param: "voice", aes_key: aes }, playtime: 2400 } }] },
              { message_id: 2002, from_user_id: USER, message_type: 1, context_token: "ctx", item_list: [{ type: 4, file_item: { media: { encrypt_query_param: "file", aes_key: aes }, file_name: "报告.pdf", len: String(FILE.byteLength) } }] },
              { message_id: 2003, from_user_id: USER, message_type: 1, context_token: "ctx", item_list: [{ type: 1, text_item: { text: "看这个" } }, { type: 5, video_item: { media: { encrypt_query_param: "video", aes_key: aes }, play_length: 3000 } }] },
              { message_id: 2004, from_user_id: USER, message_type: 1, context_token: "ctx", item_list: [{ type: 4, file_item: { media: { encrypt_query_param: "file", aes_key: aes }, file_name: "big.bin", len: String(MAX_FILE_BYTES + 1) } }] },
            ],
          };
        }
        await Bun.sleep(10);
        return { ret: 0, msgs: [], get_updates_buf: call.body.get_updates_buf };
      },
      cdn: (call) => new Response(encryptAes128Ecb(blobs[call.url.searchParams.get("encrypted_query_param")!]!, KEY_HEX) as BlobPart),
    }, { wx: TOKEN });
    const events: any[] = [];
    await adapter.start(async (e) => void events.push(e));
    await until(() => events.length >= 4);

    const [voice, file, video, big] = events.map((e) => e.message);
    expect(voice).toMatchObject({ text: "[语音]", kind: "media" });
    expect(voice.attachments[0]).toMatchObject({ kind: "voice", mime: "audio/silk", durationSec: 2 });
    expect(file).toMatchObject({ text: "[文件 报告.pdf]", kind: "media" });
    expect(file.attachments[0]).toMatchObject({ kind: "document", filename: "报告.pdf", size: FILE.byteLength });
    expect(video).toMatchObject({ text: "看这个", kind: "text" });
    expect(video.attachments[0]).toMatchObject({ kind: "video", mime: "video/mp4", durationSec: 3 });
    expect(h.callsTo("/download")).toHaveLength(0); // lazy

    expect([...(await voice.attachments[0].load())]).toEqual([...VOICE]);
    expect(new TextDecoder().decode(await file.attachments[0].load())).toBe("%PDF-1.7 hello");
    expect([...(await video.attachments[0].load())]).toEqual([...VIDEO]);
    expect(h.callsTo("/download").map((c) => c.url.host)).toEqual([CDN, CDN, CDN]);
    await expect(big.attachments[0].load()).rejects.toThrow("larger than");
    expect(h.callsTo("/download")).toHaveLength(3);
  });

  function mediaSetup(answers: Record<string, Answer> = {}) {
    const sent: RecordedCall[] = [];
    const s = setup({ tokenSecret: "wx" }, {
      getuploadurl: () => ({ ret: 0, upload_param: "up=1&a" }),
      cdn: () => new Response("", { status: 200, headers: { "x-encrypted-param": "down=1&b" } }),
      sendmessage: (call) => (sent.push(call), { ret: 0 }),
      ...answers,
    }, { wx: TOKEN });
    seedContext(s.h.storage, "ctx-M");
    return { ...s, sent };
  }

  test("sendMedia: getuploadurl, encrypted CDN upload, image item, caption as text", async () => {
    const { h, adapter, sent } = mediaSetup();
    const bytes = new Uint8Array(100).fill(7);
    const id = await adapter.port.sendMedia!(USER, { kind: "photo", bytes, filename: "chart.png", mime: "image/png", caption: "本周图表" });

    const req = h.callsTo("/getuploadurl")[0]!;
    expectIlinkHeaders(req);
    const cipherSize = 112; // 100 bytes + PKCS#7 padding to a 16-byte boundary
    expect(req.body).toMatchObject({
      media_type: 1,
      to_user_id: USER,
      rawsize: 100,
      rawfilemd5: new Bun.CryptoHasher("md5").update(bytes).digest("hex"),
      filesize: cipherSize,
      no_need_thumb: true,
    });
    expect(req.body.aeskey).toMatch(/^[0-9a-f]{32}$/);
    expect(req.body.filekey).toMatch(/^[0-9a-f]{32}$/);

    const upload = h.callsTo("/upload")[0]!;
    expect(upload.method).toBe("POST");
    expect(upload.url.host).toBe(CDN);
    expect(upload.url.searchParams.get("encrypted_query_param")).toBe("up=1&a");
    expect(upload.url.searchParams.get("filekey")).toBe(req.body.filekey);
    expect(upload.headers.get("content-type")).toBe("application/octet-stream");
    expect(upload.headers.get("authorization")).toBeNull();

    expect(sent).toHaveLength(2);
    expect(sent[0]!.body.msg).toMatchObject({ to_user_id: USER, client_id: id, context_token: "ctx-M" });
    expect(sent[0]!.body.msg.item_list).toEqual([{
      type: 2,
      image_item: { media: { encrypt_query_param: "down=1&b", aes_key: Buffer.from(req.body.aeskey).toString("base64"), encrypt_type: 1 }, mid_size: cipherSize },
    }]);
    // The key the CDN item advertises decrypts what a client downloads.
    const roundTrip = decryptAes128Ecb(encryptAes128Ecb(bytes, req.body.aeskey), sent[0]!.body.msg.item_list[0].image_item.media.aes_key);
    expect([...roundTrip]).toEqual([...bytes]);
    expect(sent[1]!.body.msg.item_list).toEqual([{ type: 1, text_item: { text: "本周图表" } }]);
  });

  test("OP-45 document uses uploaded file item", async () => {
    const { adapter, sent } = mediaSetup();
    await adapter.port.sendDocument!(USER, { name: "report.pdf", bytes: FILE });
    expect(sent[0]!.body.msg.item_list[0].type).toBe(4);
  });

  test("sendMedia: documents and voice go out as file items, videos as video items", async () => {
    const { h, adapter, sent } = mediaSetup();
    await adapter.port.sendMedia!(USER, { kind: "document", bytes: FILE, filename: "报告.pdf", mime: "application/pdf" });
    await adapter.port.sendMedia!(USER, { kind: "voice", bytes: VOICE, filename: "note.ogg", mime: "audio/ogg" });
    await adapter.port.sendMedia!(USER, { kind: "video", bytes: VIDEO, filename: "clip.mp4", mime: "video/mp4" });

    expect(h.callsTo("/getuploadurl").map((c) => c.body.media_type)).toEqual([3, 3, 2]);
    expect(sent.map((c) => c.body.msg.item_list[0].type)).toEqual([4, 4, 5]);
    expect(sent[0]!.body.msg.item_list[0].file_item).toMatchObject({ file_name: "报告.pdf", len: String(FILE.byteLength) });
    expect(sent[1]!.body.msg.item_list[0].file_item).toMatchObject({ file_name: "note.ogg", len: String(VOICE.byteLength) });
    expect(sent[2]!.body.msg.item_list[0].video_item).toMatchObject({ video_size: 16 });
  });

  test("sendMedia fails clearly without a context_token, an upload URL or a download parameter", async () => {
    const photo = { kind: "photo" as const, bytes: new Uint8Array([1, 2, 3]), filename: "a.png", mime: "image/png" };
    const { adapter } = setup({ tokenSecret: "wx" }, {}, { wx: TOKEN });
    await expect(adapter.port.sendMedia!("stranger@im.wechat", photo)).rejects.toThrow("context_token");

    const noUrl = mediaSetup({ getuploadurl: () => ({ ret: 0 }) });
    await expect(noUrl.adapter.port.sendMedia!(USER, photo)).rejects.toThrow("upload URL");
    expect(noUrl.sent).toHaveLength(0);

    const noParam = mediaSetup({ cdn: () => new Response("") });
    await expect(noParam.adapter.port.sendMedia!(USER, photo)).rejects.toThrow("download parameter");
    expect(noParam.sent).toHaveLength(0);

    const failing = mediaSetup({ cdn: () => new Response("no", { status: 500 }) });
    await expect(failing.adapter.port.sendMedia!(USER, photo)).rejects.toThrow("HTTP 500");
  });
});

test("OP-16 failed context writes keep delivery and replies usable", async () => {
  const { h, adapter } = setup({ tokenSecret: "wx" }, {
    getupdates: async () => {
      await Bun.sleep(5);
      return { ret: 0, msgs: [{ message_id: 1, from_user_id: USER, message_type: 1, context_token: "new", item_list: [{ type: 1, text_item: { text: "hi" } }] }], get_updates_buf: "next" };
    },
  }, { wx: TOKEN });
  const set = h.ctx.storage.set;
  h.ctx.storage.set = (k, v) => { if (k.startsWith("context:")) throw new Error("quota"); set(k, v); };
  await adapter.start(e => { h.events.push(e); });
  await until(() => h.storage.has("cursor"));
  expect(h.events).toHaveLength(1);
  await adapter.port.send(USER, { text: "hi", format: "plain" });
  expect(h.callsTo("/sendmessage")[0]!.body.msg.context_token).toBe("new");
});

const brokenBody = () => new Response(new ReadableStream({ start(c) { c.error(new Error("broken")); } }));
const ilink = (route: () => Response) => new IlinkClient(harness({}, { route }).ctx.http, "https://x", () => TOKEN);

test("a proto3 success without ret or errcode is accepted (the 2.0.2 production failure)", async () => {
  // Tencent omits zero-valued fields: an accepted sendmessage and an idle getupdates are both `{}`.
  expect(await ilink(() => Response.json({})).post("/ilink/bot/sendmessage", {})).toEqual({});
  expect(await ilink(() => Response.json({})).post("/ilink/bot/getupdates", {})).toEqual({});
  expect(await ilink(() => Response.json({ msgs: [], get_updates_buf: "c", longpolling_timeout_ms: 35000 })).post("/ilink/bot/getupdates", {}))
    .toEqual({ msgs: [], get_updates_buf: "c", longpolling_timeout_ms: 35000 });
  expect(await ilink(() => Response.json({ ret: 0, errcode: 0 })).post("/ilink/bot/sendmessage", {})).toEqual({ ret: 0, errcode: 0 });
});

test("OP-17 empty, broken, malformed and failed responses reject", async () => {
  const rejected = async (route: () => Response, endpoint: string, message: string | RegExp) => {
    const err = await ilink(route).post(`/ilink/bot/${endpoint}`, {}).catch((e) => e as Error);
    expect(err).toBeInstanceOf(IlinkError);
    expect((err as IlinkError).message).toMatch(message);
    return err as IlinkError;
  };
  for (const endpoint of ["sendmessage", "getupdates"]) {
    await rejected(() => new Response(""), endpoint, "empty response body");
    await rejected(() => new Response(" \n\t "), endpoint, "empty response body");
    await rejected(brokenBody, endpoint, "response read failed");
    await rejected(() => Response.json([]), endpoint, "invalid response object");
    await rejected(() => new Response("null"), endpoint, "invalid response object");
    await rejected(() => new Response("7"), endpoint, "invalid response object");
    await rejected(() => new Response("{oops"), endpoint, "invalid response");
    await rejected(() => Response.json({ ret: "0" }), endpoint, "invalid ret");
    await rejected(() => Response.json({ errcode: null }), endpoint, "invalid errcode");
    expect((await rejected(() => Response.json({ ret: -2, errmsg: "bad param" }), endpoint, "bad param")).code).toBe(-2);
    const expired = await rejected(() => Response.json({ errcode: -14, errmsg: "session timeout" }), endpoint, "session timeout");
    expect(expired.isSessionExpired).toBe(true);
  }
  await rejected(() => Response.json({ msgs: {} }), "getupdates", "invalid msgs");
  await rejected(() => Response.json({ get_updates_buf: 5 }), "getupdates", "invalid get_updates_buf");
  await rejected(() => new Response("denied", { status: 401 }), "sendmessage", "denied");
});

describe("parseWeixinApiJson", () => {
  test("64-bit ids stay exact as strings", () => {
    const parsed = parseWeixinApiJson<any>(`{"message_id":9007199254740993123,"msgs":[{ "msg_id" : 18446744073709551615, "svr_id":\n42, "seq": 7 }]}`);
    expect(parsed.message_id).toBe("9007199254740993123");
    expect(parsed.msgs[0]).toEqual({ msg_id: "18446744073709551615", svr_id: "42", seq: 7 });
    expect(JSON.parse("9007199254740993123")).not.toBe(9007199254740993123n); // what a plain parse would have lost
  });

  test("text inside JSON strings is never rewritten", () => {
    const text = 'say "message_id": 9007199254740993123 and msg_id:1';
    const raw = JSON.stringify({ text, message_id: 9007199254740993123n.toString(), note: "\\\"svr_id\":5" });
    const parsed = parseWeixinApiJson<any>(raw.replace('"9007199254740993123"', "9007199254740993123"));
    expect(parsed.text).toBe(text);
    expect(parsed.message_id).toBe("9007199254740993123");
    expect(parsed.note).toBe(JSON.parse(raw).note);
    // a string value of a key, and non-integers, are left alone
    expect(parseWeixinApiJson<any>('{"message_id":"abc","msg_id":1.5,"svr_id":1e3,"x":{"message_id":null}}'))
      .toEqual({ message_id: "abc", msg_id: 1.5, svr_id: 1000, x: { message_id: null } });
    expect(() => parseWeixinApiJson("{")).toThrow();
  });

  test("the client version is 0x00MMNNPP of the channel version", () => {
    expect(CHANNEL_VERSION).toBe("2.1.2");
    expect(encodeClientVersion("2.1.2")).toBe(0x00020102);
    expect(encodeClientVersion("1.20.3")).toBe(0x00011403);
    expect(CLIENT_VERSION_NUM).toBe(0x00020102);
  });
});

test("OP-43 adopt the 2.0.1 cursor and string context on first binding", async () => {
  const { h, adapter } = setup({ tokenSecret: "wx" }, {}, { wx: TOKEN });
  h.storage.set("cursor", "old");
  h.storage.set("context:" + USER, "legacy");
  await adapter.start(() => {});
  expect((await until(() => h.callsTo("/getupdates")[0])).body.get_updates_buf).toBe("old");
  expect(h.storage.has("binding")).toBe(true);
  const saved = h.ctx.storage.get<{ token: string; expiresAt: number }>("context:" + USER)!;
  expect(saved.token).toBe("legacy");
  expect(saved.expiresAt).toBeGreaterThan(Date.now());
  await adapter.port.send(USER, { text: "hi", format: "plain" });
  expect(h.callsTo("/sendmessage")[0]!.body.msg.context_token).toBe("legacy");
});

test("OP-43 discard contexts and cursor on binding change", async () => {
  const { h, adapter } = setup({ tokenSecret: "wx" }, {}, { wx: TOKEN });
  h.storage.set("cursor", "old");
  h.storage.set("binding", "different");
  h.storage.set("context:" + USER, "old");
  await adapter.start(() => {});
  expect((await until(() => h.callsTo("/getupdates")[0])).body.get_updates_buf).toBe("");
  await expect(adapter.port.send(USER, { text: "hi", format: "plain" })).rejects.toThrow();
});

test("OP-44 consecutive QR errors terminate with restart guidance", async () => {
  const { h, adapter } = setup({}, {
    get_bot_qrcode: () => ({ qrcode: "1", qrcode_img_content: "qr" }),
    get_qrcode_status: () => new Response("", { status: 502 }),
  });
  await adapter.start(() => {});
  await until(() => h.statuses.some((s) => s.state === "error"));
  expect(h.statuses.at(-1)).toMatchObject({ state: "error", error: expect.stringMatching(/restart/i) });
});

test("OP-16 cursor write failure retries from durable position", async () => {
  const { h, adapter } = setup({ tokenSecret: "wx" }, {
    getupdates: async () => { await Bun.sleep(5); return { ret: 0, msgs: [], get_updates_buf: "next" }; },
  }, { wx: TOKEN });
  const set = h.ctx.storage.set;
  let failed = false;
  h.ctx.storage.set = (key, value) => {
    if (!failed && key === "cursor") { failed = true; throw new Error("quota"); }
    set(key, value);
  };
  await adapter.start(() => {});
  await until(() => h.storage.get("cursor") === "next");
  expect(h.callsTo("/getupdates")[1]!.body.get_updates_buf).toBe("");
});

test("OP-16 and OP-43 purge expired and excess contexts at startup", async () => {
  const { h, adapter } = setup({ tokenSecret: "wx" }, {}, { wx: TOKEN });
  seedContext(h.storage, "valid");
  for (let i = 0; i < 4990; i++) h.storage.set("context:" + i, { token: "a", expiresAt: Date.now() + 10000 + i });
  h.storage.set("context:expired", { token: "a", expiresAt: 1 });
  await adapter.start(() => {});
  expect(h.storage.has("context:expired")).toBe(false);
  expect(h.storage.size).toBeLessThan(4800);
  await adapter.port.send(USER, { text: "hi", format: "plain" });
});

const SZ = "sz.ilinkai.weixin.qq.com";
const SZ_URL = `https://${SZ}`;
const SZ_CDN = "sz.novac2c.cdn.weixin.qq.com";
const BIG_ID = "9007199254740993123";

describe("production protocol parity (iLink 2.4.10)", () => {
  test("an idle poll answering {} keeps the channel up, never reconnecting", async () => {
    const { h, adapter } = setup({ tokenSecret: "wx" }, { getupdates: async () => { await Bun.sleep(5); return {}; }, sendmessage: () => ({}) }, { wx: TOKEN });
    seedContext(h.storage, "ctx");
    await adapter.start(async () => undefined);
    await until(() => h.callsTo("/getupdates").length >= 3);
    expect(h.statuses.map((s) => s.state)).toEqual(["running"]);
    expect(adapter.isRunning!()).toBe(true);
    expect(h.logs.filter((l) => l.level === "warn")).toEqual([]);
    const id = await adapter.port.send(USER, { text: "hi", format: "plain" });
    expect(id).toMatch(/^[0-9a-f-]{36}$/); // {} assigns no id: the client id stands
  });

  test("requests carry the app headers and base_info", async () => {
    const { h, adapter } = setup({ tokenSecret: "wx" }, {}, { wx: TOKEN });
    await adapter.start(async () => undefined);
    const poll = await until(() => h.callsTo("/getupdates")[0]);
    expectIlinkHeaders(poll);
    expect(poll.body.base_info).toEqual({ channel_version: "2.1.2", bot_agent: "tgseek/2.1.2" });
  });

  test("sendmessage returns the server-assigned 64-bit message_id exactly, or the client id", async () => {
    let reply = `{"message_id":${BIG_ID}}`;
    const { h, adapter } = setup({ tokenSecret: "wx" }, { sendmessage: () => new Response(reply) }, { wx: TOKEN });
    seedContext(h.storage, "ctx");
    expect(await adapter.port.send(USER, { text: "a", format: "plain" })).toBe(BIG_ID);
    reply = "{}";
    const fallback = await adapter.port.send(USER, { text: "b", format: "plain" });
    expect(fallback).toBe(h.callsTo("/sendmessage")[1]!.body.msg.client_id);
    reply = '{"message_id":0}';
    expect(await adapter.port.send(USER, { text: "c", format: "plain" })).toBe(h.callsTo("/sendmessage")[2]!.body.msg.client_id);
  });

  test("inbound 64-bit message ids are exact and de-duplicated", async () => {
    let delivered = false;
    const { h, adapter } = setup({ tokenSecret: "wx" }, {
      getupdates: async () => {
        await Bun.sleep(5);
        if (delivered) return {};
        delivered = true;
        const msg = (id: string) => `{"message_id":${id},"from_user_id":"${USER}","message_type":1,"item_list":[{"type":1,"text_item":{"text":"hi"}}]}`;
        return new Response(`{"msgs":[${msg("9007199254740993123")},${msg("9007199254740993124")},${msg("9007199254740993123")}],"get_updates_buf":"c"}`);
      },
    }, { wx: TOKEN });
    await adapter.start((e) => void h.events.push(e));
    await until(() => h.events.length >= 2);
    await Bun.sleep(30);
    expect(h.events.map((e) => e.message.messageId)).toEqual(["9007199254740993123", "9007199254740993124"]);
  });

  test("ref_msg becomes the reply target", async () => {
    let delivered = false;
    const { h, adapter } = setup({ tokenSecret: "wx" }, {
      getupdates: async () => {
        await Bun.sleep(5);
        if (delivered) return {};
        delivered = true;
        return {
          msgs: [
            { message_id: 1, from_user_id: USER, message_type: 1, item_list: [{ type: 1, text_item: { text: "同意" }, ref_msg: { title: "Alice", svr_id: BIG_ID, message_item: { type: 1, text_item: { text: "周五开会？" } } } }] },
            { message_id: 2, from_user_id: USER, message_type: 1, item_list: [{ type: 1, text_item: { text: "好" }, ref_msg: { title: "[图片]" } }] },
            { message_id: 3, from_user_id: USER, message_type: 1, item_list: [{ type: 1, text_item: { text: "plain" } }] },
          ],
        };
      },
    }, { wx: TOKEN });
    await adapter.start((e) => void h.events.push(e));
    await until(() => h.events.length >= 3);
    const [quoted, titleOnly, plain] = h.events.map((e) => e.message);
    expect(quoted.text).toBe("同意");
    expect(quoted.replyTo).toEqual({ messageId: BIG_ID, text: "周五开会？" });
    expect(titleOnly.replyTo).toEqual({ messageId: "quoted", text: "[图片]" });
    expect(plain.replyTo).toBeUndefined();
  });

  test("a malformed ref_msg never stops the batch: both messages arrive and the cursor advances", async () => {
    let delivered = false;
    const text = (n: number, extra: Record<string, unknown> = {}) => ({ message_id: n, from_user_id: USER, message_type: 1, item_list: [{ type: 1, text_item: { text: `m${n}` }, ...extra }] });
    const { h, adapter } = setup({ tokenSecret: "wx" }, {
      getupdates: async () => {
        await Bun.sleep(5);
        if (delivered) return {};
        delivered = true;
        return {
          msgs: [
            text(1, { ref_msg: { title: 7 } }),
            text(2),
            text(3, { ref_msg: { title: {}, svr_id: {}, message_item: { text_item: { text: 5 }, voice_item: { text: [] } } } }),
            text(4, { ref_msg: "nope" }),
            { message_id: 5, from_user_id: USER, message_type: 1, item_list: [{ type: 1, text_item: { text: "m5" } }, { ref_msg: { message_item: 7 } }] },
          ],
          get_updates_buf: "advanced",
        };
      },
    }, { wx: TOKEN });
    await adapter.start((e) => void h.events.push(e));
    await until(() => h.events.length >= 5 && h.storage.get("cursor") === "advanced");
    expect(h.events.map((e) => e.message.text)).toEqual(["m1", "m2", "m3", "m4", "m5"]);
    for (const e of h.events) expect(e.message.replyTo === undefined || typeof e.message.replyTo.messageId === "string").toBe(true);
    expect(h.events[0].message.replyTo).toEqual({ messageId: "quoted" });
    expect(h.events[1].message.replyTo).toBeUndefined();
    expect(h.statuses.filter((s) => s.state === "reconnecting")).toEqual([]);
    expect(h.logs.filter((l) => l.level === "warn")).toEqual([]);
    expect((await until(() => h.callsTo("/getupdates")[1])).body.get_updates_buf).toBe("advanced");
  });

  test("notifystart when polling starts and notifystop on stop; their failures never block", async () => {
    const { h, adapter } = setup({ tokenSecret: "wx" }, {}, { wx: TOKEN });
    await adapter.start(async () => undefined);
    const start = await until(() => h.callsTo("/notifystart")[0]);
    expect(start.method).toBe("POST");
    expect(start.url.pathname).toBe("/ilink/bot/msg/notifystart");
    expectIlinkHeaders(start);
    expect(start.body.base_info).toEqual({ channel_version: "2.1.2", bot_agent: "tgseek/2.1.2" });
    await adapter.stop();
    expect(h.callsTo("/notifystop")).toHaveLength(1);
    expect(h.callsTo("/notifystop")[0]!.url.pathname).toBe("/ilink/bot/msg/notifystop");

    const failing = setup({ tokenSecret: "wx" }, { notifystart: () => new Response("no", { status: 500 }), notifystop: () => new Response("", { status: 200 }) }, { wx: TOKEN });
    await failing.adapter.start(async () => undefined);
    await until(() => failing.h.callsTo("/getupdates").length > 0);
    expect(failing.adapter.isRunning!()).toBe(true);
    await failing.adapter.stop();
    expect(failing.h.callsTo("/notifystop")).toHaveLength(1);
    expect(failing.h.logs.some((l) => l.level === "debug" && l.msg.includes("notifystart"))).toBe(true);

    const unbound = setup({}, { get_bot_qrcode: () => ({ qrcode: "q", qrcode_img_content: "i" }), get_qrcode_status: () => ({ status: "wait" }) });
    await unbound.adapter.start(async () => undefined);
    await until(() => unbound.h.statuses.length > 0);
    await unbound.adapter.stop();
    expect(unbound.h.callsTo("/notifystart")).toHaveLength(0);
    expect(unbound.h.callsTo("/notifystop")).toHaveLength(0);
  });

  test("longpolling_timeout_ms sets the next poll's timeout, clamped", async () => {
    const spy = spyOn(AbortSignal, "timeout");
    try {
      const asked = [1000, 20_000, 900_000, 0];
      const { h, adapter } = setup({ tokenSecret: "wx", pollTimeoutSec: 35 }, {
        getupdates: async () => { await Bun.sleep(5); return asked.length ? { longpolling_timeout_ms: asked.shift() } : {}; },
      }, { wx: TOKEN });
      await adapter.start(async () => undefined);
      await until(() => h.callsTo("/getupdates").length >= 6);
      const polls = spy.mock.calls.map((c) => c[0]).filter((ms) => ms !== 5000); // 5000: the notify call
      expect(polls.slice(0, 6)).toEqual([
        45_000, // the configured 35 s + 10 s
        15_000, // the server asked for 1 s: raised to 5 s
        30_000, // 20 s
        130_000, // 900 s: capped at 120 s
        130_000, // a non-positive value keeps the last one
        130_000,
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  test("isRunning is false while awaiting_qr and reconnecting, true once connected", async () => {
    let confirmed = false;
    const { h, adapter } = setup({}, {
      get_bot_qrcode: () => ({ qrcode: "q", qrcode_img_content: "img" }),
      get_qrcode_status: () => (confirmed ? { status: "confirmed", bot_token: TOKEN, ilink_bot_id: "b" } : { status: "wait" }),
    });
    expect(adapter.isRunning!()).toBe(false);
    await adapter.start(async () => undefined);
    await until(() => h.statuses.some((s) => s.state === "awaiting_qr"));
    expect(adapter.isRunning!()).toBe(false);
    confirmed = true;
    await until(() => h.callsTo("/getupdates").length > 0);
    expect(adapter.isRunning!()).toBe(true);
    await adapter.stop();
    expect(adapter.isRunning!()).toBe(false);

    let n = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const down = setup({ tokenSecret: "wx" }, {
      getupdates: async () => {
        n++;
        if (n === 1) return new Response("boom", { status: 502 });
        if (n === 2) await gate;
        await Bun.sleep(5);
        return {};
      },
    }, { wx: TOKEN });
    await down.adapter.start(async () => undefined);
    expect(down.adapter.isRunning!()).toBe(true);
    await until(() => down.h.statuses.some((s) => s.state === "reconnecting"));
    expect(down.adapter.isRunning!()).toBe(false);
    release();
    await until(() => down.h.statuses.filter((s) => s.state === "running").length >= 2);
    expect(down.adapter.isRunning!()).toBe(true);
  });

  test("an expired session is not running while the QR code is shown again", async () => {
    const { h, adapter } = setup({}, {
      get_bot_qrcode: () => ({ qrcode: "q", qrcode_img_content: "img" }),
      get_qrcode_status: () => ({ status: "wait" }),
      getupdates: () => ({ errcode: -14, errmsg: "session timeout" }),
    });
    h.storage.set("auth", { token: TOKEN, botId: "b", baseUrl: SZ_URL });
    // the stored binding is read when an instance is created, so create one over the prepared storage
    const again = createWeixinInstance(h.ctx, { qrPollMs: 5, maxRetryMs: 20 });
    active.push({ h: h as Harness<unknown>, stop: () => again.stop() });
    await again.start(async () => undefined);
    await until(() => h.statuses.some((s) => s.state === "awaiting_qr"));
    expect(again.isRunning!()).toBe(false);
    expect(h.storage.has("auth")).toBe(false);
    expect(h.callsTo("/get_bot_qrcode")[0]!.url.host).toBe(API); // the regional endpoint is forgotten with the session
  });
});

describe("regional endpoints", () => {
  function bindingSetup(status: Record<string, unknown>[], extra: Record<string, Answer> = {}) {
    const queue = [...status];
    return setup({}, {
      get_bot_qrcode: () => ({ qrcode: "qr-1", qrcode_img_content: "img" }),
      get_qrcode_status: () => queue.shift() ?? queue.at(-1) ?? { status: "wait" },
      ...extra,
    });
  }

  test("scaned_but_redirect moves the QR status poll to the validated regional host", async () => {
    const { h, adapter } = bindingSetup([
      { status: "wait" },
      { status: "scaned_but_redirect", redirect_host: SZ },
      { status: "scaned" },
      { status: "confirmed", bot_token: TOKEN, ilink_bot_id: "b", baseurl: SZ_URL },
    ]);
    await adapter.start(async () => undefined);
    await until(() => h.callsTo("/getupdates").length > 0);
    expect(h.callsTo("/get_qrcode_status").map((c) => c.url.host)).toEqual([API, API, SZ, SZ]);
    expect(h.callsTo("/get_qrcode_status")[2]!.url.searchParams.get("qrcode")).toBe("qr-1");
    expect(h.statuses.filter((s) => s.qrStatus === "scaned")).toHaveLength(1);
  });

  test("an untrusted redirect_host or baseurl is ignored, never contacted", async () => {
    for (const bad of ["evil.example.com", "evil.example.com/x", "sz.ilinkai.weixin.qq.com@evil.example.com", "ilinkai.weixin.qq.com.evil.example.com", "weixin.qq.com", "sz.ilinkai.weixin.qq.com:8443", "sz.ilinkai.weixin.qq.com?x=1"]) {
      const { h, adapter } = bindingSetup([
        { status: "scaned_but_redirect", redirect_host: bad },
        { status: "confirmed", bot_token: TOKEN, ilink_bot_id: "b", baseurl: `https://${bad}` },
      ]);
      await adapter.start(async () => undefined);
      await until(() => h.callsTo("/getupdates").length > 0);
      expect(new Set(h.calls.map((c) => c.url.host))).toEqual(new Set([API]));
      expect(h.storage.get("auth")).toEqual({ token: TOKEN, botId: "b" });
      await adapter.stop();
    }
    const insecure = bindingSetup([{ status: "confirmed", bot_token: TOKEN, baseurl: "http://sz.ilinkai.weixin.qq.com" }]);
    await insecure.adapter.start(async () => undefined);
    await until(() => insecure.h.callsTo("/getupdates").length > 0);
    expect(insecure.h.callsTo("/getupdates")[0]!.url.host).toBe(API);
    expect(insecure.h.storage.get("auth")).toEqual({ token: TOKEN });
  });

  test("confirmed saves a validated baseurl, uses it for every call and restores it after a restart", async () => {
    let delivered = false;
    const { h, adapter } = bindingSetup([{ status: "confirmed", bot_token: TOKEN, ilink_bot_id: "b", baseurl: `${SZ_URL}/` }], {
      getupdates: async () => {
        await Bun.sleep(5);
        if (delivered) return {};
        delivered = true;
        return { msgs: [{ message_id: 1, from_user_id: USER, message_type: 1, context_token: "ctx", item_list: [{ type: 1, text_item: { text: "hi" } }] }] };
      },
    });
    await adapter.start((e) => void h.events.push(e));
    await until(() => h.events.length > 0);
    expect(h.storage.get("auth")).toEqual({ token: TOKEN, botId: "b", baseUrl: SZ_URL });
    expect(h.callsTo("/get_bot_qrcode")[0]!.url.host).toBe(API);
    expect(h.callsTo("/getupdates")[0]!.url.host).toBe(SZ);
    await adapter.port.send(USER, { text: "yo", format: "plain" });
    expect(h.callsTo("/sendmessage")[0]!.url.host).toBe(SZ);
    expect(h.storage.get("binding")).toBe(createHash("sha256").update(JSON.stringify([SZ_URL, TOKEN])).digest("hex"));
    await adapter.stop();

    const callsBefore = h.calls.length;
    const restarted = createWeixinInstance(h.ctx, { qrPollMs: 5, maxRetryMs: 20 });
    active.push({ h: h as Harness<unknown>, stop: () => restarted.stop() });
    await restarted.start(async () => undefined);
    await until(() => h.calls.slice(callsBefore).some((c) => c.url.pathname.endsWith("/getupdates")));
    expect(new Set(h.calls.slice(callsBefore).map((c) => c.url.host))).toEqual(new Set([SZ]));
    expect(h.callsTo("/get_bot_qrcode")).toHaveLength(1);
    await restarted.port.send(USER, { text: "again", format: "plain" }); // the context survived: same binding
    expect(h.callsTo("/sendmessage").at(-1)!.url.host).toBe(SZ);
  });

  test("a stored baseUrl that is no longer trusted falls back to the configured origin", async () => {
    const { h, adapter } = setup();
    h.storage.set("auth", { token: TOKEN, botId: "b", baseUrl: "https://evil.example.com" });
    const again = createWeixinInstance(h.ctx, { qrPollMs: 5, maxRetryMs: 20 });
    active.push({ h: h as Harness<unknown>, stop: () => again.stop() });
    await again.start(async () => undefined);
    await until(() => h.callsTo("/getupdates").length > 0);
    expect(h.callsTo("/getupdates")[0]!.url.host).toBe(API);
    void adapter;
  });
});

describe("direct CDN URLs", () => {
  const KEY_HEX = "00112233445566778899aabbccddeeff";
  const aes = Buffer.from(KEY_HEX).toString("base64");
  const PLAIN = new TextEncoder().encode("%PDF-1.7 direct");

  function inboundSetup(media: Record<string, unknown>) {
    let delivered = false;
    const s = setup({ tokenSecret: "wx" }, {
      getupdates: async () => {
        await Bun.sleep(5);
        if (delivered) return {};
        delivered = true;
        return { msgs: [{ message_id: 1, from_user_id: USER, message_type: 1, item_list: [{ type: 4, file_item: { media: { aes_key: aes, ...media }, file_name: "a.pdf", len: String(PLAIN.byteLength) } }] }] };
      },
      cdn: () => new Response(encryptAes128Ecb(PLAIN, KEY_HEX) as BlobPart),
      download: () => new Response(encryptAes128Ecb(PLAIN, KEY_HEX) as BlobPart),
    }, { wx: TOKEN });
    return s;
  }

  test("media.full_url is fetched when it is a Tencent host", async () => {
    const { h, adapter } = inboundSetup({ full_url: `https://${SZ_CDN}/c2c/download?encrypted_query_param=zzz&taskid=1` });
    await adapter.start((e) => void h.events.push(e));
    await until(() => h.events.length > 0);
    expect(h.events[0].message.attachments).toHaveLength(1); // no encrypt_query_param needed
    expect(new TextDecoder().decode(await h.events[0].message.attachments[0].load())).toBe("%PDF-1.7 direct");
    expect(h.callsTo("/download")[0]!.url.href).toBe(`https://${SZ_CDN}/c2c/download?encrypted_query_param=zzz&taskid=1`);
  });

  test("an untrusted media.full_url is never fetched: the parameter's CDN URL is used, or nothing", async () => {
    for (const full_url of ["https://evil.example.com/download?x=1", `http://${SZ_CDN}/c2c/download`, `https://user:pw@${SZ_CDN}/c2c/download`, "https://notweixin.qq.com/x", "ftp://a.weixin.qq.com/x"]) {
      const { h, adapter } = inboundSetup({ full_url, encrypt_query_param: "enc=1" });
      await adapter.start((e) => void h.events.push(e));
      await until(() => h.events.length > 0);
      await h.events[0].message.attachments[0].load();
      expect(h.callsTo("/download").map((c) => c.url.host)).toEqual([CDN]);
      expect(h.callsTo("/download")[0]!.url.searchParams.get("encrypted_query_param")).toBe("enc=1");
      await adapter.stop();
    }
    const { h, adapter } = inboundSetup({ full_url: "https://evil.example.com/download?x=1" });
    await adapter.start((e) => void h.events.push(e));
    await until(() => h.callsTo("/getupdates").length >= 3);
    expect(h.events).toEqual([]); // nothing downloadable and no text: nothing to deliver
    expect(h.calls.some((c) => c.url.host === "evil.example.com")).toBe(false);
  });

  function uploadSetup(target: Record<string, unknown>) {
    const sent: RecordedCall[] = [];
    const s = setup({ tokenSecret: "wx" }, {
      getuploadurl: () => ({ ...target }),
      cdn: () => new Response("", { status: 200, headers: { "x-encrypted-param": "down=1" } }),
      upload: () => new Response("", { status: 200, headers: { "x-encrypted-param": "down=2" } }),
      sendmessage: (call) => (sent.push(call), {}),
    }, { wx: TOKEN });
    seedContext(s.h.storage, "ctx-U");
    return { ...s, sent };
  }
  const photo = { kind: "photo" as const, bytes: new Uint8Array([1, 2, 3]), filename: "a.png", mime: "image/png" };

  test("upload_full_url is used when trusted, even without upload_param", async () => {
    const { h, adapter, sent } = uploadSetup({ upload_full_url: `https://${SZ_CDN}/c2c/upload?encrypted_query_param=aaa&filekey=fk` });
    await adapter.port.sendMedia!(USER, photo);
    const upload = h.callsTo("/upload")[0]!;
    expect(upload.url.href).toBe(`https://${SZ_CDN}/c2c/upload?encrypted_query_param=aaa&filekey=fk`);
    expect(upload.method).toBe("POST");
    expect(upload.headers.get("authorization")).toBeNull();
    expect(sent[0]!.body.msg.item_list[0].image_item.media.encrypt_query_param).toBe("down=2");
  });

  test("an untrusted upload_full_url is never contacted: the parameter's CDN URL is used, or the upload fails", async () => {
    const withParam = uploadSetup({ upload_param: "up=1", upload_full_url: "https://evil.example.com/upload?encrypted_query_param=aaa" });
    await withParam.adapter.port.sendMedia!(USER, photo);
    expect(withParam.h.calls.some((c) => c.url.host === "evil.example.com")).toBe(false);
    expect(withParam.h.callsTo("/upload")[0]!.url.host).toBe(CDN);
    expect(withParam.h.callsTo("/upload")[0]!.url.searchParams.get("encrypted_query_param")).toBe("up=1");

    const without = uploadSetup({ upload_full_url: "https://evil.example.com/upload?encrypted_query_param=aaa" });
    await expect(without.adapter.port.sendMedia!(USER, photo)).rejects.toThrow("upload URL");
    expect(without.h.calls.some((c) => c.url.host === "evil.example.com")).toBe(false);
    expect(without.sent).toHaveLength(0);
  });
});
