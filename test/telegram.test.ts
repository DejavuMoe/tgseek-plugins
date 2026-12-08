import { afterEach, describe, expect, test } from "bun:test";
import { ChannelFormatError } from "./sdk-mock.ts";
import { harness, until, type Harness, type RecordedCall } from "./harness.ts";
import { createTelegramInstance, pickAvatar, tgChatId, TelegramConfig, type TelegramDirectory, type TelegramModeration } from "../plugins/channel-telegram/src/index.ts";
import { normalizeUpdate, type NormalizeContext } from "../plugins/channel-telegram/src/normalize.ts";

const TOKEN = "123456:ABC-secret_token";
const ME = { id: 123456, is_bot: true, first_name: "Seek", username: "seek_bot" };

let active: Harness<unknown>[] = [];
afterEach(() => {
  for (const h of active) h.abort();
  active = [];
});

type Answer = (body: any, call: RecordedCall) => unknown;

function setup(config: Partial<TelegramConfig> = {}, answers: Record<string, Answer> = {}) {
  const parsed = TelegramConfig.parse({ tokenSecret: "tg", ...config });
  let nextId = 100;
  const h = harness(parsed, {
    platform: "telegram",
    secrets: { tg: TOKEN, hook: "my-webhook-secret" },
    route(call) {
      expect(call.url.host).toBe("api.telegram.org");
      const method = call.url.pathname.split("/").pop()!;
      expect(call.url.pathname).toBe(`/bot${TOKEN}/${method}`);
      const answer = answers[method];
      if (answer) return answer(call.body, call);
      if (method === "getMe") return { ok: true, result: ME };
      if (method.startsWith("send")) return { ok: true, result: { message_id: ++nextId, date: 0, chat: { id: 1, type: "private" } } };
      return { ok: true, result: true };
    },
  });
  active.push(h as Harness<unknown>);
  const adapter = createTelegramInstance(h.ctx);
  return { h, adapter, methods: () => h.calls.map((c) => c.url.pathname.split("/").pop()) };
}

const ctx: NormalizeContext = {
  instanceId: "inst1",
  me: { id: ME.id, username: ME.username },
  image: (fileId, mime) => ({ mime, load: async () => new TextEncoder().encode(fileId) }),
  resolveData: (data) => (data === "x:1" ? "act:long-token" : undefined),
};

describe("normalization", () => {
  test("group text with mention, reply and forum topic", () => {
    const [event] = normalizeUpdate({
      update_id: 1,
      message: {
        message_id: 7, date: 1_700_000_000, is_topic_message: true, message_thread_id: 42,
        chat: { id: -1001234, type: "supergroup", title: "Lab", is_forum: true },
        from: { id: 5, is_bot: false, first_name: "Ann", username: "ann" },
        text: "hi @seek_bot", entities: [{ type: "mention", offset: 3, length: 9 }],
        reply_to_message: { message_id: 6, date: 1, chat: { id: -1001234, type: "supergroup" }, from: { id: 9, is_bot: false, first_name: "Bob" }, text: "earlier" },
      },
    } as any, ctx);
    expect(event!.type).toBe("message");
    const m = (event as any).message;
    expect(m).toMatchObject({ chatId: "-1001234", chatType: "group", threadId: "42", messageId: "7", text: "hi @seek_bot", mentionsSelf: true, timestampMs: 1_700_000_000_000 });
    expect(m.sender).toMatchObject({ id: "5", name: "Ann", username: "ann" });
    expect(m.replyTo).toMatchObject({ messageId: "6", text: "earlier" });
  });

  test("photo with caption carries a lazy image", async () => {
    const [event] = normalizeUpdate({
      update_id: 2,
      message: {
        message_id: 8, date: 1, chat: { id: 5, type: "private", first_name: "Ann" }, from: { id: 5, is_bot: false, first_name: "Ann" },
        caption: "look", photo: [{ file_id: "small", file_unique_id: "a", width: 10, height: 10 }, { file_id: "big", file_unique_id: "b", width: 99, height: 99 }],
      },
    } as any, ctx);
    const m = (event as any).message;
    expect(m.chatType).toBe("private");
    expect(m.kind).toBe("caption");
    expect(m.images).toHaveLength(1);
    expect(new TextDecoder().decode(await m.images[0].load())).toBe("big");
  });

  test("callback query resolves long-data aliases", () => {
    const [event] = normalizeUpdate({
      update_id: 3,
      callback_query: { id: "cbq", from: { id: 5, is_bot: false, first_name: "Ann" }, data: "x:1", message: { message_id: 9, date: 1, chat: { id: -100, type: "group" } } },
    } as any, ctx);
    expect(event).toMatchObject({ type: "action", action: { actionId: "cbq", data: "act:long-token", chatId: "-100", messageId: "9" } });
  });

  test("member join, bot removal and join request", () => {
    const join = normalizeUpdate({
      update_id: 4,
      chat_member: { chat: { id: -100, type: "supergroup", title: "G" }, from: { id: 5, is_bot: false, first_name: "Ann" }, date: 1,
        old_chat_member: { status: "left", user: { id: 5, is_bot: false, first_name: "Ann" } },
        new_chat_member: { status: "member", user: { id: 5, is_bot: false, first_name: "Ann" } } },
    } as any, ctx);
    expect(join[0]).toMatchObject({ type: "member", event: { kind: "joined", chatId: "-100", user: { id: "5" } } });
    const removed = normalizeUpdate({
      update_id: 5,
      my_chat_member: { chat: { id: -100, type: "supergroup", title: "G" }, from: { id: 7, is_bot: false, first_name: "Op" }, date: 1,
        old_chat_member: { status: "member", user: ME }, new_chat_member: { status: "kicked", user: ME } },
    } as any, ctx);
    expect(removed[0]).toMatchObject({ event: { kind: "self_removed", actor: { id: "7" } } });
    const request = normalizeUpdate({
      update_id: 6,
      chat_join_request: { chat: { id: -100, type: "supergroup", title: "G" }, from: { id: 8, is_bot: false, first_name: "New" }, user_chat_id: 8, date: 1 },
    } as any, ctx);
    expect(request[0]).toMatchObject({ event: { kind: "join_request", user: { id: "8" } } });
  });

  test("chat ids keep @handles as strings", () => {
    expect(tgChatId("-1001")).toBe(-1001);
    expect(tgChatId("@news")).toBe("@news");
  });
});

describe("webhook", () => {
  test("setWebhook uses the configured secret and the header is enforced", async () => {
    const { h, adapter } = setup({ mode: "webhook", publicUrl: "https://bot.example.com", webhookSecret: "hook" });
    await adapter.start(async (e) => void h.events.push(e));
    const set = h.callsTo("/setWebhook")[0]!;
    expect(set.body.url).toBe("https://bot.example.com/webhooks/channel/inst1");
    expect(set.body.secret_token).toBe("my-webhook-secret");

    const update = { update_id: 10, message: { message_id: 1, date: 1, chat: { id: 5, type: "private" }, from: { id: 5, is_bot: false, first_name: "A" }, text: "hello" } };
    const post = (secret?: string) => new Request("https://x/webhooks/channel/inst1", {
      method: "POST", body: JSON.stringify(update), headers: secret ? { "x-telegram-bot-api-secret-token": secret } : {},
    });
    expect((await adapter.handleWebhook!(post())).status).toBe(401);
    expect((await adapter.handleWebhook!(post("wrong"))).status).toBe(401);
    expect((await adapter.handleWebhook!(post("my-webhook-secret"))).status).toBe(200);
    await until(() => h.events.length === 1);
    expect(h.events[0]).toMatchObject({ type: "message", message: { text: "hello", chatType: "private" } });
    // Telegram retries: the same update id is handled once.
    await adapter.handleWebhook!(post("my-webhook-secret"));
    await Bun.sleep(20);
    expect(h.events).toHaveLength(1);
    await adapter.stop();
  });

  test("the derived secret is stable and not the token", async () => {
    const { h, adapter } = setup({ mode: "webhook", publicUrl: "https://bot.example.com" });
    await adapter.start(() => undefined);
    const secret = h.callsTo("/setWebhook")[0]!.body.secret_token as string;
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(secret).not.toContain(TOKEN);
    await adapter.stop();
  });

  test("a polling instance refuses webhook calls", async () => {
    const { adapter } = setup();
    expect((await adapter.handleWebhook!(new Request("https://x", { method: "POST", body: "{}" }))).status).toBe(404);
  });
});

describe("polling", () => {
  test("long polling stores the offset and delivers updates", async () => {
    let served = false;
    const { h, adapter } = setup({}, {
      getUpdates: async (body) => {
        if (!served) {
          served = true;
          return { ok: true, result: [{ update_id: 41, message: { message_id: 1, date: 1, chat: { id: 5, type: "private" }, from: { id: 5, is_bot: false, first_name: "A" }, text: "poll" } }] };
        }
        expect(body.offset).toBe(42);
        await Bun.sleep(50);
        return { ok: true, result: [] };
      },
    });
    await adapter.start(async (e) => void h.events.push(e));
    await until(() => h.events.length === 1);
    expect(h.storage.get("offset")).toBe(42);
    expect(h.callsTo("/deleteWebhook")).toHaveLength(1);
    await adapter.stop();
  });
});

describe("outbound", () => {
  test("send: HTML, reply, topic, buttons and long callback aliases", async () => {
    const { h, adapter } = setup();
    const long = `act:${"y".repeat(80)}`;
    const id = await adapter.port.send("-1001", { text: "<b>hi</b>", format: "html" }, {
      replyTo: "5", threadId: "9", silent: true, buttons: [[{ text: "OK", data: "vf:-1001:5:1" }, { text: "Long", data: long }], [{ text: "Docs", url: "https://example.com" }]],
    });
    expect(id).toBe("101");
    const body = h.callsTo("/sendMessage")[0]!.body;
    expect(body).toMatchObject({ chat_id: -1001, parse_mode: "HTML", message_thread_id: 9, disable_notification: true, reply_parameters: { message_id: 5 } });
    const [row1, row2] = body.reply_markup.inline_keyboard;
    expect(row1[0]).toEqual({ text: "OK", callback_data: "vf:-1001:5:1" });
    expect(row1[1].callback_data).toMatch(/^x:/);
    expect(new TextEncoder().encode(row1[1].callback_data).length).toBeLessThanOrEqual(64);
    expect(row2[0]).toEqual({ text: "Docs", url: "https://example.com" });
  });

  test("a markup rejection becomes ChannelFormatError; a gone topic falls back to the chat", async () => {
    let attempt = 0;
    const { adapter } = setup({}, {
      sendMessage: (body) => {
        attempt++;
        if (body.parse_mode) return { ok: false, error_code: 400, description: "Bad Request: can't parse entities: unclosed tag" };
        if (body.message_thread_id) return { ok: false, error_code: 400, description: "Bad Request: message thread not found" };
        return { ok: true, result: { message_id: 77 } };
      },
    });
    await expect(adapter.port.send("5", { text: "<b", format: "html" })).rejects.toBeInstanceOf(ChannelFormatError);
    expect(await adapter.port.send("-100", { text: "plain", format: "plain" }, { threadId: "3" })).toBe("77");
    expect(attempt).toBe(3);
  });

  test("edit ignores 'not modified'", async () => {
    const { adapter } = setup({}, { editMessageText: () => ({ ok: false, error_code: 400, description: "Bad Request: message is not modified" }) });
    await adapter.port.edit!("5", "10", { text: "same", format: "plain" });
  });

  test("errors never carry the token", async () => {
    const { adapter } = setup({}, { sendMessage: () => ({ ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" }) });
    const err = await adapter.port.send("5", { text: "x", format: "plain" }).catch((e) => e as Error);
    expect(String(err)).not.toContain(TOKEN);
  });

  test("streaming drafts: private chats only, 250 ms throttle, fallback on 400", async () => {
    let fail = false;
    const { h, adapter } = setup({}, { sendMessageDraft: () => (fail ? { ok: false, error_code: 400, description: "Bad Request: method unavailable" } : { ok: true, result: true }) });
    const draft = adapter.streamPort!;
    expect(await draft.sendDraft("-100", 1, { text: "group", format: "plain" })).toBe(false);
    expect(await draft.sendDraft("5", 1, { text: "a", format: "plain" })).toBe(true);
    expect(await draft.sendDraft("5", 1, { text: "ab", format: "plain" })).toBe(true); // throttled
    expect(h.callsTo("/sendMessageDraft")).toHaveLength(1);
    expect(h.callsTo("/sendMessageDraft")[0]!.body).toMatchObject({ chat_id: 5, draft_id: 1, text: "a" });
    await Bun.sleep(320);
    fail = true;
    expect(await draft.sendDraft("5", 1, { text: "abc", format: "plain" })).toBe(false);
    expect(await draft.sendDraft("5", 2, { text: "x", format: "plain" })).toBe(false); // remembered as unsupported
    expect(h.callsTo("/sendMessageDraft")).toHaveLength(2);
  });

  test("streaming can be switched off", () => {
    const { adapter } = setup({ streaming: false });
    expect(adapter.streamPort).toBeUndefined();
  });

  test("answerAction answers the callback query", async () => {
    const { h, adapter } = setup();
    await adapter.interactionPort!.answerAction("cbq1", "验证通过", true);
    expect(h.callsTo("/answerCallbackQuery")[0]!.body).toEqual({ callback_query_id: "cbq1", text: "验证通过", show_alert: true });
  });

  test("message links", () => {
    const { adapter } = setup();
    expect(adapter.port.messageLink!({ chatId: "-1001234", chatType: "group" } as any, "5")).toBe("https://t.me/c/1234/5");
    expect(adapter.port.messageLink!({ chatId: "-1001234", chatType: "group", username: "pub" } as any, "5")).toBe("https://t.me/pub/5");
    expect(adapter.port.messageLink!({ chatId: "5", chatType: "private" } as any, "5")).toBeNull();
  });
});

describe("moderation and verification hooks", () => {
  test("mute → unmute restores the chat's default permissions", async () => {
    const { h, adapter } = setup({}, { getChat: () => ({ ok: true, result: { id: -100, type: "supergroup", permissions: { can_send_messages: true, can_send_photos: false } } }) });
    const mod = adapter.modPort as TelegramModeration;
    await mod.mute("-100", "5", 1_900_000_000_000);
    const restrict = h.callsTo("/restrictChatMember");
    expect(restrict[0]!.body).toMatchObject({ chat_id: -100, user_id: 5, until_date: 1_900_000_000, permissions: { can_send_messages: false } });
    await mod.unmute("-100", "5");
    expect(restrict.length).toBe(1);
    expect(h.callsTo("/restrictChatMember")[1]!.body.permissions).toEqual({ can_send_messages: true, can_send_photos: false });
  });

  test("kick = ban + unban; ban, join requests, lock and pin", async () => {
    const { h, adapter, methods } = setup({}, { getChat: () => ({ ok: true, result: { id: -100, type: "supergroup", permissions: { can_send_messages: true } } }) });
    const mod = adapter.modPort as TelegramModeration;
    await mod.kick("-100", "5");
    expect(methods()).toEqual(["banChatMember", "unbanChatMember"]);
    await mod.ban("-100", "6", { revokeMessages: true });
    expect(h.callsTo("/banChatMember")[1]!.body).toMatchObject({ user_id: 6, revoke_messages: true });
    await mod.approveJoinRequest!("-100", "7");
    await mod.declineJoinRequest!("-100", "8");
    const snapshot = await mod.lockChat!("-100", "all");
    expect(snapshot).toEqual({ can_send_messages: true });
    expect(h.callsTo("/setChatPermissions")[0]!.body.permissions.can_send_messages).toBe(false);
    await mod.unlockChat!("-100", snapshot);
    expect(h.callsTo("/setChatPermissions")[1]!.body.permissions).toEqual({ can_send_messages: true });
    await mod.pin("-100", "12");
    expect(methods().slice(2)).toEqual(["banChatMember", "approveChatJoinRequest", "declineChatJoinRequest", "getChat", "setChatPermissions", "setChatPermissions", "pinChatMessage"]);
  });
});

describe("directory.getUserProfile", () => {
  function profileSetup(answers: Record<string, Answer>) {
    const h = harness(TelegramConfig.parse({ tokenSecret: "tg" }), {
      platform: "telegram",
      secrets: { tg: TOKEN },
      route(call) {
        expect(call.url.host).toBe("api.telegram.org");
        if (call.url.pathname.startsWith(`/file/bot${TOKEN}/`)) return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), { status: 200 });
        const method = call.url.pathname.split("/").pop()!;
        expect(call.url.pathname).toBe(`/bot${TOKEN}/${method}`);
        const answer = answers[method];
        return answer ? answer(call.body, call) : { ok: false, error_code: 400, description: "Bad Request: not scripted" };
      },
    });
    active.push(h as Harness<unknown>);
    const adapter = createTelegramInstance(h.ctx);
    return { h, directory: adapter.port.directory as TelegramDirectory };
  }

  test("reads getChat and getUserProfilePhotos, loading the largest avatar lazily", async () => {
    const { h, directory } = profileSetup({
      getChat: () => ({ ok: true, result: { id: 5, type: "private", first_name: "Ann", last_name: "Lee", username: "ann", bio: "hello there" } }),
      getUserProfilePhotos: () => ({ ok: true, result: { total_count: 1, photos: [[
        { file_id: "small", file_size: 1000 }, { file_id: "medium", file_size: 50_000 }, { file_id: "large", file_size: 200_000 },
      ]] } }),
      getFile: (body) => ({ ok: true, result: { file_id: body.file_id, file_path: `photos/${body.file_id}.jpg`, file_size: 200_000 } }),
    });
    const profile = await directory.getUserProfile("5");
    expect(profile).toMatchObject({ userId: "5", displayName: "Ann Lee", username: "ann", bio: "hello there" });
    expect(h.callsTo("/getChat")[0]!.body).toEqual({ chat_id: 5 });
    expect(h.callsTo("/getUserProfilePhotos")[0]!.body).toEqual({ user_id: 5, limit: 1 });
    expect(h.callsTo("/getFile")).toHaveLength(0); // lazy
    expect(profile!.avatar).toMatchObject({ mime: "image/jpeg", size: 200_000 });
    const bytes = await profile!.avatar!.load();
    expect([...bytes]).toEqual([0xff, 0xd8, 0xff, 0xe0]);
    expect(h.callsTo("/getFile")[0]!.body).toEqual({ file_id: "large" });
    expect(h.callsTo("/large.jpg")).toHaveLength(1);
    expect(JSON.stringify(profile)).not.toContain(TOKEN);
  });

  test("an oversized largest variant falls back to a smaller one", async () => {
    expect(pickAvatar([{ file_id: "s", file_size: 1 }, { file_id: "m", file_size: 4_000_000 }, { file_id: "l", file_size: 6_000_000 }])?.file_id).toBe("m");
    expect(pickAvatar([])).toBeUndefined();
  });

  test("a hidden avatar leaves avatar undefined", async () => {
    const { directory } = profileSetup({
      getChat: () => ({ ok: true, result: { id: 6, type: "private", first_name: "Bob" } }),
      getUserProfilePhotos: () => ({ ok: true, result: { total_count: 0, photos: [] } }),
    });
    const profile = await directory.getUserProfile("6");
    expect(profile).toEqual({ userId: "6", displayName: "Bob" });
    expect(profile!.avatar).toBeUndefined();
  });

  test("getChat failure still returns the avatar; nothing at all is null", async () => {
    const withPhoto = profileSetup({
      getChat: () => ({ ok: false, error_code: 400, description: "Bad Request: chat not found" }),
      getUserProfilePhotos: () => ({ ok: true, result: { total_count: 1, photos: [[{ file_id: "only" }]] } }),
    });
    const profile = await withPhoto.directory.getUserProfile("7");
    expect(profile).toMatchObject({ userId: "7" });
    expect(profile!.avatar?.mime).toBe("image/jpeg");
    expect(profile!.displayName).toBeUndefined();

    const empty = profileSetup({});
    expect(await empty.directory.getUserProfile("8")).toBeNull();
  });

  test("never leaks the bot token in errors or results", async () => {
    const { h, directory } = profileSetup({
      getChat: () => ({ ok: false, error_code: 403, description: `Forbidden: see https://api.telegram.org/bot${TOKEN}/getChat` }),
      getUserProfilePhotos: () => ({ ok: true, result: { total_count: 1, photos: [[{ file_id: "p" }]] } }),
      getFile: () => ({ ok: false, error_code: 400, description: `Bad Request: file https://api.telegram.org/file/bot${TOKEN}/x` }),
    });
    const profile = await directory.getUserProfile("9");
    expect(JSON.stringify(profile)).not.toContain(TOKEN);
    const err = await profile!.avatar!.load().catch((e) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect(String(err)).not.toContain(TOKEN);
    expect(JSON.stringify(h.logs)).not.toContain(TOKEN);
    await expect(directory.getUserProfile("@ann")).rejects.toThrow("invalid Telegram user id");
  });

  test("unpinAll calls unpinAllChatMessages", async () => {
    const calls: Array<{ method: string; body: any }> = [];
    const h = createHarness({
      config: { tokenSecret: "bot" },
      secrets: { bot: TOKEN },
      fetch: async (url, init) => {
        const method = new URL(url).pathname.split("/").pop()!;
        calls.push({ method, body: JSON.parse(String(init?.body ?? "{}")) });
        return jsonResponse({ ok: true, result: true });
      },
    });
    const adapter = createTelegramInstance(h.ctx);
    const mod = adapter.modPort as { unpinAll(chatId: string): Promise<void> };
    await mod.unpinAll("-10042");
    expect(calls).toEqual([{ method: "unpinAllChatMessages", body: { chat_id: -10042 } }]);
  });
});
