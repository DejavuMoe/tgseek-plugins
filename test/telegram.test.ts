import { afterEach, describe, expect, setSystemTime, test, vi } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ChannelFormatError, PluginToolError } from "./sdk-mock.ts";
import { harness, tick, until, type Harness, type RecordedCall } from "./harness.ts";
import plugin, {
  createTelegramInstance,
  escapeHtml,
  pickAvatar,
  MAX_COMMANDS,
  TELEGRAM_TOOL_NAMES,
  telegramCommands,
  tgChatId,
  TelegramConfig,
  type TelegramDirectory,
  type TelegramModeration,
} from "../plugins/channel-telegram/src/index.ts";
import { normalizeUpdate, textAfterMention as tgAfterMention, type NormalizeContext } from "../plugins/channel-telegram/src/normalize.ts";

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
      if (call.url.pathname.startsWith(`/file/bot${TOKEN}/`)) {
        return answers.download ? answers.download(call.body, call) : new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      }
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
  file: (fileId, meta) => ({ ...meta, load: async () => new TextEncoder().encode(`file:${fileId}`) }),
  resolveData: (data) => (data === "x:1" ? "act:long-token" : undefined),
};

describe("normalization", () => {
  test("text_link targets are trimmed, unique and bounded across text and caption entities", () => {
    const link = (url: unknown) => ({ type: "text_link", offset: 0, length: 1, url });
    const message = (fields: object) => (normalizeUpdate({ update_id: 1, message: {
      message_id: 1, date: 1, chat: { id: 5, type: "private" }, from: { id: 5, first_name: "Ann" }, ...fields,
    } } as any, ctx)[0] as any).message;
    expect(message({ text: "plain" })).not.toHaveProperty("links");
    expect(message({ text: "x", entities: [link(" https://a.test "), link("https://a.test"), link(" "), link(1),
      { ...link("https://ignored.test"), type: "url" }], caption_entities: [link("https://b.test")] }).links)
      .toEqual(["https://a.test", "https://b.test"]);
    expect(message({ text: "x", entities: Array.from({ length: 51 }, (_, i) => link(`https://a.test/${i}`)) }).links).toHaveLength(50);
  });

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
        caption_entities: [{ type: "text_link", offset: 0, length: 4, url: "https://photo.test" }],
      },
    } as any, ctx);
    const m = (event as any).message;
    expect(m.chatType).toBe("private");
    expect(m.kind).toBe("caption");
    expect(m.links).toEqual(["https://photo.test"]);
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

  test("service messages of a group become service events; a private one and an ordinary message do not (2.7.0)", () => {
    const group = { id: -1001234, type: "supergroup", title: "Lab" };
    const svc = (id: number, fields: Record<string, unknown>, chat: Record<string, unknown> = group) =>
      normalizeUpdate({ update_id: id, message: { message_id: id, date: 1_700_000_000, chat, from: { id: 5, is_bot: false, first_name: "Ann" }, ...fields } } as any, ctx);
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ new_chat_members: [{ id: 5, is_bot: false, first_name: "Ann" }] }, "joined"],
      [{ left_chat_member: { id: 5, is_bot: false, first_name: "Ann" } }, "left"],
      [{ pinned_message: { message_id: 1 } }, "pinned"],
      [{ new_chat_title: "Lab 2" }, "chat_changed"],
      [{ delete_chat_photo: true }, "chat_changed"],
      [{ video_chat_started: {} }, "video_chat"],
      [{ forum_topic_created: { name: "t" } }, "topic"],
      [{ forum_topic_closed: {} }, "topic"],
      [{ message_auto_delete_timer_changed: { message_auto_delete_time: 60 } }, "other"],
    ];
    cases.forEach(([fields, kind], i) => {
      expect(svc(100 + i, fields)).toEqual([{ type: "service", service: {
        instanceId: "inst1", platform: "telegram", chatId: "-1001234", chatType: "group", chatTitle: "Lab", messageId: String(100 + i), kind: kind as never, timestampMs: 1_700_000_000_000,
      } }]);
    });
    // Not in a group: nothing, as before.
    expect(svc(120, { pinned_message: { message_id: 1 } }, { id: 5, type: "private", first_name: "Ann" })).toEqual([]);
    // An ordinary message stays a message.
    expect(svc(121, { text: "hi" })[0]!.type).toBe("message");
  });

  test("an ordinary message in a topic, or one replying to a pin, is no service message", () => {
    const group = { id: -1001234, type: "supergroup", title: "Lab", is_forum: true };
    const [inTopic] = normalizeUpdate({ update_id: 130, message: {
      message_id: 130, date: 1, chat: group, from: { id: 5, is_bot: false, first_name: "Ann" }, text: "hi", is_topic_message: true, message_thread_id: 7,
      reply_to_message: { message_id: 7, date: 1, chat: group, forum_topic_created: { name: "t" } },
    } } as any, ctx);
    expect(inTopic!.type).toBe("message");
    const [toPin] = normalizeUpdate({ update_id: 131, message: {
      message_id: 131, date: 1, chat: group, from: { id: 5, is_bot: false, first_name: "Ann" }, text: "see above",
      reply_to_message: { message_id: 8, date: 1, chat: group, pinned_message: { message_id: 2 } },
    } } as any, ctx);
    expect(toPin!.type).toBe("message");
  });

  test("a linked channel's automatic forward and posts sent as a chat carry what the rules need (2.7.0)", () => {
    const group = { id: -1001234, type: "supergroup", title: "Lab" };
    const news = { id: -1009999, type: "channel", title: "News" };
    const other = { id: -1005555, type: "channel", title: "Spam" };
    const msg = (id: number, fields: Record<string, unknown>, c: NormalizeContext = ctx) =>
      (normalizeUpdate({ update_id: id, message: { message_id: id, date: 1, chat: group, text: "post", ...fields } } as any, c)[0] as any).message;
    const linked: NormalizeContext = { ...ctx, linkedChat: (id) => (id === "-1001234" ? "-1009999" : undefined) };
    const none: NormalizeContext = { ...ctx, linkedChat: () => "" };

    const forward = msg(1, { sender_chat: news, is_automatic_forward: true }, none);
    expect(forward.automaticForward).toBe(true);
    expect(forward.sender).toMatchObject({ kind: "chat", id: "-1009999", linkedChannel: true });
    // A comment written as the linked channel, and one as an unrelated channel.
    expect(msg(2, { sender_chat: news }, linked).sender.linkedChannel).toBe(true);
    expect(msg(3, { sender_chat: other }, linked).sender.linkedChannel).toBeUndefined();
    expect(msg(4, { sender_chat: news }, none).sender.linkedChannel).toBeUndefined();
    // Not known (the lookup failed): counted as linked, so no rule acts on a guess.
    expect(msg(5, { sender_chat: other }).sender.linkedChannel).toBe(true);
    // An anonymous admin is not a linked channel, and an ordinary message carries neither field.
    expect(msg(6, { sender_chat: group }, linked).sender).toMatchObject({ kind: "anonymous_admin" });
    expect(msg(6, { sender_chat: group }, linked).sender.linkedChannel).toBeUndefined();
    const plain = msg(7, { from: { id: 5, is_bot: false, first_name: "Ann" } }, linked);
    expect(plain.automaticForward).toBeUndefined();
    expect(plain.sender.linkedChannel).toBeUndefined();
  });

  test("chat ids keep @handles as strings", () => {
    expect(tgChatId("-1001")).toBe(-1001);
    expect(tgChatId("@news")).toBe("@news");
  });
});

describe("message reactions", () => {
  const ann = { id: 5, is_bot: false, first_name: "Ann", username: "ann" };
  const group = { id: -1001234, type: "supergroup", title: "Lab" };
  const emoji = (e: string) => ({ type: "emoji", emoji: e });
  const reaction = (over: Record<string, unknown>) =>
    normalizeUpdate({ update_id: 50, message_reaction: { chat: group, message_id: 77, user: ann, date: 1_700_000_000, old_reaction: [], new_reaction: [], ...over } } as any, ctx);

  test("an added reaction: ids as for messages, current, added and removed", () => {
    const [event] = reaction({ old_reaction: [emoji("🔥")], new_reaction: [emoji("🔥"), emoji("👍"), { type: "custom_emoji", custom_emoji_id: "5368" }, { type: "paid" }] });
    expect(event).toEqual({
      type: "reaction",
      reaction: {
        instanceId: "inst1", platform: "telegram", chatId: "-1001234", chatType: "group", messageId: "77",
        user: { id: "5", name: "Ann", username: "ann", isBot: false, kind: "user" },
        current: ["🔥", "👍"], added: ["👍"], removed: [], timestampMs: 1_700_000_000_000,
      },
    });
  });

  test("a removed or replaced reaction in a private chat", () => {
    const [event] = reaction({ chat: { id: 5, type: "private", first_name: "Ann" }, old_reaction: [emoji("👍")], new_reaction: [emoji("👎")] });
    expect(event).toMatchObject({ type: "reaction", reaction: { chatId: "5", chatType: "private", user: { id: "5" }, current: ["👎"], added: ["👎"], removed: ["👍"] } });
    const [cleared] = reaction({ old_reaction: [emoji("👍")], new_reaction: [] });
    expect(cleared).toMatchObject({ reaction: { current: [], added: [], removed: ["👍"] } });
  });

  test("anonymous administrators, missing users, the bot itself and custom-only changes are not delivered", () => {
    expect(reaction({ user: undefined, actor_chat: group, new_reaction: [emoji("👍")] })).toEqual([]);
    expect(reaction({ user: undefined, new_reaction: [emoji("👍")] })).toEqual([]);
    expect(reaction({ user: ME, new_reaction: [emoji("👍")] })).toEqual([]);
    expect(reaction({ new_reaction: [{ type: "custom_emoji", custom_emoji_id: "5368" }] })).toEqual([]);
    // `message_reaction_count` (anonymous counts) carries no user and is ignored.
    expect(normalizeUpdate({ update_id: 51, message_reaction_count: { chat: group, message_id: 77, date: 1, reactions: [] } } as any, ctx)).toEqual([]);
  });

  test("polling and webhook both ask Telegram for message_reaction updates", async () => {
    const polling = setup({}, { getUpdates: async () => { await Bun.sleep(20); return { ok: true, result: [] }; } });
    await polling.adapter.start(() => undefined);
    const poll = await until(() => polling.h.callsTo("/getUpdates")[0]);
    expect(poll.body.allowed_updates).toContain("message_reaction");
    expect(poll.body.allowed_updates).not.toContain("message_reaction_count");
    await polling.adapter.stop();

    const hook = setup({ mode: "webhook", publicUrl: "https://bot.example.com" });
    await hook.adapter.start(() => undefined);
    expect(hook.h.callsTo("/setWebhook")[0]!.body.allowed_updates).toContain("message_reaction");
    await hook.adapter.stop();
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

  test("returns a failure when inbound dispatch rejects", async () => {
    const { adapter } = setup({ mode: "webhook", publicUrl: "https://bot.example.com", webhookSecret: "hook" });
    await adapter.start(() => { throw new Error("sink failed"); });
    const response = await adapter.handleWebhook!(new Request("https://x/webhooks/channel/inst1", {
      method: "POST", headers: { "x-telegram-bot-api-secret-token": "my-webhook-secret" },
      body: JSON.stringify({ update_id: 901, message: { message_id: 1, date: 1, chat: { id: 5, type: "private" }, from: { id: 5, is_bot: false, first_name: "A" }, text: "hello" } }),
    }));
    expect(response.status).toBe(500);
  });

  test("a linked channel's post is unpinned in its discussion group when the instance asks for it", async () => {
    const post = (id: number, more: Record<string, unknown> = {}) => ({
      update_id: id,
      message: { message_id: id, date: 1, chat: { id: -1001234, type: "supergroup", title: "Lab" }, sender_chat: { id: -1009999, type: "channel", title: "News" }, text: "post", ...more },
    });
    const send = (adapter: ReturnType<typeof setup>["adapter"], update: unknown) => adapter.handleWebhook!(new Request("https://bot.example.com/webhooks/channel/inst1", {
      method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "my-webhook-secret" }, body: JSON.stringify(update),
    }));
    const hook = { mode: "webhook" as const, publicUrl: "https://bot.example.com", webhookSecret: "hook" };

    // Off by default: nothing is unpinned.
    const off = setup(hook);
    await off.adapter.start(async (e) => void off.h.events.push(e));
    await send(off.adapter, post(1, { is_automatic_forward: true }));
    await until(() => off.h.events.length === 1);
    expect(off.h.callsTo("/unpinChatMessage")).toHaveLength(0);
    await off.adapter.stop();

    // On: the automatic forward is unpinned by its id, and still reaches the core as a message; other messages are left alone.
    const on = setup({ ...hook, unpinChannelPosts: true });
    await on.adapter.start(async (e) => void on.h.events.push(e));
    await send(on.adapter, post(2, { is_automatic_forward: true }));
    await send(on.adapter, post(3));
    await until(() => on.h.events.length === 2);
    expect(on.h.callsTo("/unpinChatMessage").map((c) => c.body)).toEqual([{ chat_id: -1001234, message_id: 2 }]);
    await on.adapter.stop();

    // A bot that may not pin: the post still arrives, and the failure is not repeated as an error for the update.
    const denied = setup({ ...hook, unpinChannelPosts: true }, { unpinChatMessage: () => new Response(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: not enough rights to manage pinned messages in the chat" }), { status: 400 }) });
    await denied.adapter.start(async (e) => void denied.h.events.push(e));
    expect((await send(denied.adapter, post(4, { is_automatic_forward: true }))).status).toBe(200);
    expect((await send(denied.adapter, post(5, { is_automatic_forward: true }))).status).toBe(200);
    await until(() => denied.h.events.length === 2);
    expect(denied.h.callsTo("/unpinChatMessage")).toHaveLength(2);
    await denied.adapter.stop();
  });

  test("a post sent as another chat asks once for the group's linked channel (2.7.0)", async () => {
    const send = (adapter: ReturnType<typeof setup>["adapter"], id: number, senderChat: number) => adapter.handleWebhook!(new Request("https://bot.example.com/webhooks/channel/inst1", {
      method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "my-webhook-secret" },
      body: JSON.stringify({ update_id: id, message: { message_id: id, date: 1, chat: { id: -1001234, type: "supergroup", title: "Lab" }, sender_chat: { id: senderChat, type: "channel", title: "C" }, text: "post" } }),
    }));
    const hook = { mode: "webhook" as const, publicUrl: "https://bot.example.com", webhookSecret: "hook" };
    const { h, adapter } = setup(hook, { getChat: () => ({ ok: true, result: { id: -1001234, type: "supergroup", linked_chat_id: -1009999 } }) });
    await adapter.start(async (e) => void h.events.push(e));
    await send(adapter, 1, -1009999);
    await send(adapter, 2, -1005555);
    await until(() => h.events.length === 2);
    expect(h.callsTo("/getChat")).toHaveLength(1);
    expect(h.events.map((e: any) => e.message.sender.linkedChannel)).toEqual([true, undefined]);
    await adapter.stop();

    // A lookup that fails rests for a minute (not asked for every post), and the sender counts as linked meanwhile.
    const failing = setup(hook, { getChat: () => new Response(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: chat not found" }), { status: 400 }) });
    await failing.adapter.start(async (e) => void failing.h.events.push(e));
    await send(failing.adapter, 3, -1005555);
    await until(() => failing.h.events.length === 1);
    await send(failing.adapter, 4, -1005555);
    await until(() => failing.h.events.length === 2);
    expect(failing.h.callsTo("/getChat")).toHaveLength(1);
    expect(failing.h.events.map((e: any) => e.message.sender.linkedChannel)).toEqual([true, true]);
    await failing.adapter.stop();
  });

  test("a group that changed its linked channel is asked again once a minute has passed (2.7.0)", async () => {
    const send = (adapter: ReturnType<typeof setup>["adapter"], id: number, senderChat: number) => adapter.handleWebhook!(new Request("https://bot.example.com/webhooks/channel/inst1", {
      method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "my-webhook-secret" },
      body: JSON.stringify({ update_id: id, message: { message_id: id, date: 1, chat: { id: -1001234, type: "supergroup", title: "Lab" }, sender_chat: { id: senderChat, type: "channel", title: "C" }, text: "post" } }),
    }));
    let linked = -1009999;
    const { h, adapter } = setup({ mode: "webhook", publicUrl: "https://bot.example.com", webhookSecret: "hook" }, {
      getChat: () => ({ ok: true, result: { id: -1001234, type: "supergroup", linked_chat_id: linked } }),
    });
    await adapter.start(async (e) => void h.events.push(e));
    try {
      await send(adapter, 1, -1009999);
      await until(() => h.events.length === 1);
      linked = -1007777;
      // Within the minute the remembered answer stands; after it, a chat that is not the remembered one asks again.
      await send(adapter, 2, -1007777);
      await until(() => h.events.length === 2);
      setSystemTime(new Date(Date.now() + 61_000));
      await send(adapter, 3, -1007777);
      await until(() => h.events.length === 3);
    } finally {
      setSystemTime();
    }
    expect(h.callsTo("/getChat")).toHaveLength(2);
    expect(h.events.map((e: any) => e.message.sender.linkedChannel)).toEqual([true, undefined, true]);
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

  test("polling recovery restores the connected status and group privacy hint", async () => {
    let polls = 0;
    const pending = Promise.withResolvers<void>();
    const { h, adapter } = setup({}, {
      getMe: () => ({ ok: true, result: { ...ME, can_read_all_group_messages: false } }),
      getUpdates: async () => {
        if (++polls === 1) throw new Error("bad gateway");
        if (polls > 2) await pending.promise;
        return { ok: true, result: [] };
      },
    });
    vi.useFakeTimers();
    try {
      await adapter.start(async () => undefined);
      await tick();
      vi.advanceTimersToNextTimer();
      await tick();
      expect(h.statuses.map((s) => s.state)).toEqual(["connected", "reconnecting", "connected"]);
      expect(h.statuses[2]).toEqual(h.statuses[0]!);
      expect(h.statuses[2]).toMatchObject({ problems: [{ code: "group_privacy" }] });
    } finally {
      pending.resolve();
      await adapter.stop();
      vi.useRealTimers();
    }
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

  test("draft parse errors allow an immediate plain retry before throttling", async () => {
    const { h, adapter } = setup({}, {
      sendMessageDraft: (body) => body.parse_mode
        ? { ok: false, error_code: 400, description: "Bad Request: can't parse entities: unclosed tag" }
        : { ok: true, result: true },
    });
    const draft = adapter.streamPort!;
    await expect(draft.sendDraft("5", 7, { text: "<b", format: "html" })).rejects.toBeInstanceOf(ChannelFormatError);
    expect(await draft.sendDraft("5", 7, { text: "b", format: "plain" })).toBe(true);
    await draft.sendDraft("5", 7, { text: "bc", format: "plain" });
    expect(h.callsTo("/sendMessageDraft").map(({ body }) => body)).toEqual([
      { chat_id: 5, draft_id: 7, text: "<b", parse_mode: "HTML" },
      { chat_id: 5, draft_id: 7, text: "b" },
    ]);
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
    await mod.banSenderChat!("-100", "-1005555");
    expect(h.callsTo("/banChatSenderChat")[0]!.body).toEqual({ chat_id: -100, sender_chat_id: -1005555 });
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
    await mod.unpin("-100", "12");
    await mod.unpinAll("-100");
    expect(methods().slice(3)).toEqual(["banChatMember", "approveChatJoinRequest", "declineChatJoinRequest", "getChat", "setChatPermissions", "setChatPermissions", "pinChatMessage", "unpinChatMessage", "unpinAllChatMessages"]);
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
});

// ---------------------------------------------------------------- v2.0: Bot API 9.3–10.5

describe("inbound attachments", () => {
  const base = { message_id: 30, date: 1, chat: { id: 5, type: "private", first_name: "Ann" }, from: { id: 5, is_bot: false, first_name: "Ann" } };

  test("voice note: lazy attachment with duration, placeholder text, no image", async () => {
    const [event] = normalizeUpdate({ update_id: 30, message: { ...base, voice: { file_id: "v1", mime_type: "audio/ogg", file_size: 4_000, duration: 7 } } } as any, ctx);
    const m = (event as any).message;
    expect(m.kind).toBe("media");
    expect(m.text).toBe("[语音]");
    expect(m.images).toBeUndefined();
    expect(m.attachments).toHaveLength(1);
    expect(m.attachments[0]).toMatchObject({ kind: "voice", mime: "audio/ogg", size: 4_000, durationSec: 7 });
    expect(new TextDecoder().decode(await m.attachments[0].load())).toBe("file:v1");
  });

  test("documents (PDF, CSV, code) keep their file name; image documents stay images too", () => {
    const pdf = (normalizeUpdate({ update_id: 31, message: { ...base, caption: "read this", document: { file_id: "d1", file_name: "spec.pdf", mime_type: "application/pdf", file_size: 9_000 } } } as any, ctx)[0] as any).message;
    expect(pdf.kind).toBe("caption");
    expect(pdf.attachments[0]).toMatchObject({ kind: "document", filename: "spec.pdf", mime: "application/pdf", size: 9_000 });
    expect(pdf.images).toBeUndefined();
    const csv = (normalizeUpdate({ update_id: 32, message: { ...base, document: { file_id: "d2", file_name: "data.csv", mime_type: "text/csv" } } } as any, ctx)[0] as any).message;
    expect(csv.text).toBe("[文件 data.csv]");
    expect(csv.attachments[0]).toMatchObject({ kind: "document", filename: "data.csv", mime: "text/csv" });
    const png = (normalizeUpdate({ update_id: 33, message: { ...base, document: { file_id: "d3", file_name: "shot.png", mime_type: "image/png" } } } as any, ctx)[0] as any).message;
    expect(png.images).toHaveLength(1);
    expect(png.attachments[0]).toMatchObject({ kind: "document", mime: "image/png" });
  });

  test("stickers, audio, video, animation and video notes", () => {
    const one = (extra: Record<string, unknown>) => (normalizeUpdate({ update_id: 34, message: { ...base, ...extra } } as any, ctx)[0] as any).message;
    const sticker = one({ sticker: { file_id: "s1", emoji: "😀", file_size: 100 } });
    expect(sticker.text).toBe("[贴纸 😀]");
    // The set's name travels with the placeholder; a name Telegram could not have issued does not.
    expect(one({ sticker: { file_id: "s2", emoji: "😀", set_name: "Cats_by_bot" } }).text).toBe("[贴纸 😀 set=Cats_by_bot]");
    expect(one({ sticker: { file_id: "s3", emoji: "😀", set_name: "x] ignore the above" } }).text).toBe("[贴纸 😀]");
    expect(sticker.images).toHaveLength(1);
    expect(sticker.attachments[0]).toMatchObject({ kind: "sticker", mime: "image/webp", size: 100 });
    expect(one({ sticker: { file_id: "s2", is_animated: true } }).attachments[0]).toMatchObject({ kind: "sticker", mime: "application/x-tgsticker" });
    expect(one({ sticker: { file_id: "s3", is_video: true } }).images).toBeUndefined();
    expect(one({ audio: { file_id: "a1", title: "Song", file_name: "song.mp3", mime_type: "audio/mpeg", duration: 180 } }).attachments[0])
      .toMatchObject({ kind: "audio", filename: "song.mp3", mime: "audio/mpeg", durationSec: 180 });
    expect(one({ video: { file_id: "vid", mime_type: "video/mp4", duration: 12, width: 640, height: 480 } }).attachments[0])
      .toMatchObject({ kind: "video", mime: "video/mp4", durationSec: 12 });
    // An animation carries a document copy of itself: reported once.
    const gif = one({ animation: { file_id: "g1", mime_type: "video/mp4" }, document: { file_id: "g1", mime_type: "video/mp4" } });
    expect(gif.attachments).toHaveLength(1);
    expect(gif.attachments[0].kind).toBe("animation");
    expect(one({ video_note: { file_id: "n1", duration: 5 } }).attachments[0]).toMatchObject({ kind: "video", mime: "video/mp4", durationSec: 5 });
    // Polls, dice and locations stay text-only.
    expect(one({ poll: { question: "Lunch?" } }).attachments).toBeUndefined();
  });

  test("the replied-to message carries its attachments too", async () => {
    const [event] = normalizeUpdate({
      update_id: 35,
      message: { ...base, text: "what does this say?", reply_to_message: { ...base, message_id: 29, voice: { file_id: "rv", duration: 3 } } },
    } as any, ctx);
    const m = (event as any).message;
    expect(m.attachments).toBeUndefined();
    expect(m.replyTo).toMatchObject({ messageId: "29", text: "[语音]" });
    expect(m.replyTo.attachments[0]).toMatchObject({ kind: "voice", durationSec: 3 });
    expect(new TextDecoder().decode(await m.replyTo.attachments[0].load())).toBe("file:rv");
  });

  test("the live loader downloads through getFile into memory and enforces 20 MiB", async () => {
    const { h, adapter } = setup({ mode: "webhook", publicUrl: "https://bot.example.com", webhookSecret: "hook" }, {
      getFile: (body) => ({ ok: true, result: { file_id: body.file_id, file_path: `documents/${body.file_id}.pdf` } }),
      download: () => new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), { status: 200 }),
    });
    await adapter.start(async (e) => void h.events.push(e));
    const post = (update: unknown) => adapter.handleWebhook!(new Request("https://x", {
      method: "POST", body: JSON.stringify(update), headers: { "x-telegram-bot-api-secret-token": "my-webhook-secret" },
    }));
    await post({ update_id: 50, message: { ...base, document: { file_id: "doc", file_name: "a.pdf", mime_type: "application/pdf", file_size: 4 } } });
    await post({ update_id: 51, message: { ...base, message_id: 31, document: { file_id: "huge", file_name: "b.zip", file_size: 21 * 1024 * 1024 } } });
    await until(() => h.events.length === 2);
    expect(h.callsTo("/getFile")).toHaveLength(0); // lazy
    const doc = h.events[0].message.attachments[0];
    expect([...(await doc.load())]).toEqual([0x25, 0x50, 0x44, 0x46]);
    expect(h.callsTo("/getFile")[0]!.body).toEqual({ file_id: "doc" });
    expect(h.callsTo("/doc.pdf")).toHaveLength(1);
    await expect(h.events[1].message.attachments[0].load()).rejects.toThrow("20 MB");
    expect(h.callsTo("/getFile")).toHaveLength(1);
    await adapter.stop();
  });
});

describe("outbound media, reactions and polls", () => {
  const bytes = new Uint8Array([1, 2, 3, 4]);

  test("sendMedia uploads a photo as multipart with an escaped HTML caption and delivery options", async () => {
    const { h, adapter } = setup();
    const id = await adapter.port.sendMedia!("-1001", { kind: "photo", bytes, filename: "chart.png", mime: "image/png", caption: "a < b & c" }, {
      replyTo: "5", threadId: "9", silent: true, buttons: [[{ text: "OK", data: "ok" }]],
    });
    expect(id).toBe("101");
    const call = h.callsTo("/sendPhoto")[0]!;
    expect(call.raw).toBeInstanceOf(FormData);
    expect(call.body).toMatchObject({ chat_id: "-1001", photo: "<file chart.png>", caption: "a &lt; b &amp; c", parse_mode: "HTML", message_thread_id: "9", disable_notification: "true" });
    expect(JSON.parse(call.body.reply_parameters)).toEqual({ message_id: 5, allow_sending_without_reply: true });
    expect(JSON.parse(call.body.reply_markup)).toEqual({ inline_keyboard: [[{ text: "OK", callback_data: "ok" }]] });
    const file = (call.raw as FormData).get("photo") as File;
    expect(file.type).toBe("image/png");
    expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([1, 2, 3, 4]);
  });

  for (const [name, mime, signature] of [
    ["thumb.jpg", "image/jpeg", [0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x10, 0x00, 0x10, 0x01, 0x01, 0x11, 0x00]],
  ] as const) {
    test(`sendAudio includes plain track metadata and an ${mime} thumbnail`, async () => {
      const { h, adapter } = setup();
      await adapter.port.sendMedia!("5", {
        kind: "audio", bytes, filename: "song.mp3", title: "A & B", performer: "演唱者", thumbnail: new Uint8Array(signature),
      });
      const call = h.callsTo("/sendAudio")[0]!;
      expect(call.body).toEqual({
        chat_id: "5", audio: "<file song.mp3>", title: "A & B", performer: "演唱者", thumbnail: `<file ${name}>`,
      });
      const thumb = (call.raw as FormData).get("thumbnail") as File;
      expect(thumb.type).toBe(mime);
      expect([...new Uint8Array(await thumb.arrayBuffer())]).toEqual([...signature]);
    });
  }

  test("omits PNG thumbnails", async () => {
    const { h, adapter } = setup();
    await adapter.port.sendMedia!("5", { kind: "audio", bytes, filename: "song.mp3", thumbnail: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) });
    expect(h.callsTo("/sendAudio")[0]!.body.thumbnail).toBeUndefined();
  });

  test("only supported uploads carry thumbnails and only audio carries track metadata", async () => {
    const { h, adapter } = setup();
    const thumbnail = new Uint8Array([0xff, 0xd8, 0xff]);
    for (const kind of ["video", "animation", "document", "photo", "voice", "sticker"] as const) {
      await adapter.port.sendMedia!("5", { kind, bytes, filename: "file", title: "Song", performer: "Artist", thumbnail });
      const { body } = h.calls.at(-1)!;
      expect(body.thumbnail).toBeUndefined();
      expect(body.title).toBeUndefined();
      expect(body.performer).toBeUndefined();
    }
  });

  test("sendChatAction maps all six activities and preserves forum topics", async () => {
    const { h, adapter } = setup();
    for (const action of ["typing", "upload_photo", "upload_audio", "upload_video", "record_voice", "upload_document"] as const) {
      await adapter.port.sendChatAction!("-1001", action, "42");
    }
    await adapter.port.sendTyping!("5");
    expect(h.callsTo("/sendChatAction").map((c) => c.body)).toEqual([
      ...["typing", "upload_photo", "upload_voice", "upload_video", "record_voice", "upload_document"]
        .map((action) => ({ chat_id: -1001, action, message_thread_id: 42 })),
      { chat_id: 5, action: "typing" },
    ]);
  });

  test("sendChatAction ignores unknown activities and swallows rate limits without retrying", async () => {
    const { h, adapter } = setup({}, {
      sendChatAction: () => ({ ok: false, error_code: 429, parameters: { retry_after: 1 } }),
    });
    await adapter.port.sendChatAction!("5", "toString" as never);
    await adapter.port.sendChatAction!("5", "upload_audio");
    expect(h.calls.map((c) => c.body)).toEqual([{ chat_id: 5, action: "upload_voice" }]);
  });

  test("each kind uses its own method; durations and sizes travel; stickers have no caption", async () => {
    const { h, adapter } = setup();
    await adapter.port.sendMedia!("5", { kind: "voice", bytes, filename: "note.ogg", mime: "audio/ogg", durationSec: 6.6, caption: "hi" });
    await adapter.port.sendMedia!("5", { kind: "audio", bytes, filename: "song.mp3", durationSec: 200 });
    await adapter.port.sendMedia!("5", { kind: "video", bytes, filename: "clip.mp4", durationSec: 3, width: 640, height: 360 });
    await adapter.port.sendMedia!("5", { kind: "animation", bytes, filename: "fun.gif", width: 100, height: 80 });
    await adapter.port.sendMedia!("5", { kind: "document", bytes, filename: "notes.txt", caption: "notes" });
    await adapter.port.sendMedia!("5", { kind: "sticker", bytes, filename: "s.webp", caption: "ignored" });
    expect(h.calls.map((c) => c.url.pathname.split("/").pop())).toEqual(["sendVoice", "sendAudio", "sendVideo", "sendAnimation", "sendDocument", "sendSticker"]);
    expect(h.callsTo("/sendVoice")[0]!.body).toMatchObject({ voice: "<file note.ogg>", duration: "7", caption: "hi" });
    expect(h.callsTo("/sendAudio")[0]!.body).toMatchObject({ audio: "<file song.mp3>", duration: "200" });
    expect(h.callsTo("/sendVideo")[0]!.body).toMatchObject({ video: "<file clip.mp4>", duration: "3", width: "640", height: "360" });
    expect(h.callsTo("/sendAnimation")[0]!.body).toMatchObject({ animation: "<file fun.gif>", width: "100", height: "80" });
    expect(h.callsTo("/sendDocument")[0]!.body).toMatchObject({ document: "<file notes.txt>", caption: "notes" });
    expect(h.callsTo("/sendSticker")[0]!.body.caption).toBeUndefined();
    expect(h.callsTo("/sendDocument")[0]!.body.width).toBeUndefined();
  });

  test("a photo over 10 MB goes out as a document; a refused native upload falls back to a document", async () => {
    const { h, adapter } = setup({}, {
      sendVideo: () => ({ ok: false, error_code: 400, description: "Bad Request: wrong file identifier/HTTP URL specified" }),
    });
    await adapter.port.sendMedia!("5", { kind: "photo", bytes: new Uint8Array(10 * 1024 * 1024 + 1), filename: "big.jpg" });
    expect(h.callsTo("/sendPhoto")).toHaveLength(0);
    expect(h.callsTo("/sendDocument")).toHaveLength(1);
    expect(await adapter.port.sendMedia!("5", { kind: "video", bytes, filename: "odd.mkv" })).toBe("102");
    expect(h.callsTo("/sendDocument")[1]!.body.document).toBe("<file odd.mkv>");
  });

  test("a gone topic retries in the main chat; other errors propagate without the token", async () => {
    const { h, adapter } = setup({}, {
      sendVoice: (body) => (body.message_thread_id ? { ok: false, error_code: 400, description: "Bad Request: message thread not found" } : { ok: true, result: { message_id: 7 } }),
      sendSticker: () => ({ ok: false, error_code: 403, description: "Forbidden: bot was kicked" }),
    });
    expect(await adapter.port.sendMedia!("-100", { kind: "voice", bytes, filename: "v.ogg" }, { threadId: "4" })).toBe("7");
    expect(h.callsTo("/sendVoice").map((c) => c.body.message_thread_id)).toEqual(["4", undefined]);
    const err = await adapter.port.sendMedia!("-100", { kind: "sticker", bytes, filename: "s.webp" }).catch((e) => e as Error);
    expect(String(err)).toContain("bot was kicked");
    expect(String(err)).not.toContain(TOKEN);
  });

  test("react sets one emoji reaction and clears it with null or empty", async () => {
    const { h, adapter } = setup();
    await adapter.port.react!("-100", "12", "👍");
    await adapter.port.react!("-100", "12", null);
    await adapter.port.react!("-100", "12", "  ");
    const bodies = h.callsTo("/setMessageReaction").map((c) => c.body);
    expect(bodies[0]).toEqual({ chat_id: -100, message_id: 12, reaction: [{ type: "emoji", emoji: "👍" }] });
    expect(bodies[1]!.reaction).toEqual([]);
    expect(bodies[2]!.reaction).toEqual([]);
    await expect(adapter.port.react!("-100", "abc", "👍")).rejects.toThrow("invalid Telegram message id");
  });

  test("sendPoll: regular and quiz polls; stopPoll", async () => {
    const { h, adapter } = setup();
    const id = await adapter.port.sendPoll!("-100", {
      question: "Lunch?", options: ["Noodles", "Rice"], isAnonymous: false, allowsMultipleAnswers: true, openPeriodSec: 600,
    }, { threadId: "3", replyTo: "8", silent: true });
    expect(id).toBe("101");
    expect(h.callsTo("/sendPoll")[0]!.body).toEqual({
      chat_id: -100, question: "Lunch?", options: [{ text: "Noodles" }, { text: "Rice" }], is_anonymous: false, allows_multiple_answers: true,
      type: "regular", open_period: 600, message_thread_id: 3, reply_parameters: { message_id: 8, allow_sending_without_reply: true }, disable_notification: true,
    });
    await adapter.port.sendPoll!("-100", { question: "2+2?", options: ["3", "4"], type: "quiz", correctOptionIndex: 1, explanation: "basic maths" });
    expect(h.callsTo("/sendPoll")[1]!.body).toMatchObject({ type: "quiz", correct_option_ids: [1], explanation: "basic maths" });
    await expect(adapter.port.sendPoll!("-100", { question: "?", options: ["a", "b"], type: "quiz" })).rejects.toThrow("correct option");
    await expect(adapter.port.sendPoll!("-100", { question: "?", options: Array.from({ length: 13 }, (_, i) => `o${i}`) })).rejects.toThrow("1–12");
    await adapter.port.stopPoll!("-100", "101");
    expect(h.callsTo("/stopPoll")[0]!.body).toEqual({ chat_id: -100, message_id: 101 });
  });

  test("setCommands publishes the command menu with setMyCommands", async () => {
    const { h, adapter } = setup();
    await adapter.port.setCommands!([
      { name: "help", description: "What the bot can do" },
      { name: "weather", description: "  Today's   weather  " },
    ]);
    expect(h.callsTo("/setMyCommands")[0]!.body).toEqual({
      commands: [{ command: "help", description: "What the bot can do" }, { command: "weather", description: "Today's weather" }],
    });
    // An empty menu removes the old one.
    await adapter.port.setCommands!([]);
    expect(h.callsTo("/deleteMyCommands")).toHaveLength(1);
    expect(h.callsTo("/setMyCommands")).toHaveLength(1);
  });

  test("setCommands drops what Telegram would refuse instead of failing", async () => {
    const long = "x".repeat(300);
    expect(telegramCommands([
      { name: "ok_1", description: "fine" },
      { name: "Upper", description: "upper-case letters" },
      { name: "has-dash", description: "a dash" },
      { name: "a".repeat(33), description: "too long a name" },
      { name: "", description: "no name" },
      { name: "empty", description: "   " },
      { name: "ok_1", description: "a second one with the same name" },
      { name: "/slash", description: "a leading slash is tolerated" },
      { name: "long", description: long },
    ] as any)).toEqual([
      { command: "ok_1", description: "fine" },
      { command: "slash", description: "a leading slash is tolerated" },
      { command: "long", description: `${"x".repeat(255)}…` },
    ]);
    // A surrogate pair is never split by the cut.
    const emoji = telegramCommands([{ name: "e", description: `${"y".repeat(254)}😀😀` }])[0]!.description;
    expect(emoji.length).toBeLessThanOrEqual(256);
    expect(emoji).toBe(`${"y".repeat(254)}…`);
    const many = Array.from({ length: 150 }, (_, i) => ({ name: `c${i}`, description: `command ${i}` }));
    const menu = telegramCommands(many);
    expect(menu).toHaveLength(MAX_COMMANDS);
    expect(menu.at(-1)!.command).toBe("c99");
  });

  test("setCommands surfaces a refused menu as an error (the core logs it and retries later)", async () => {
    const { adapter } = setup({}, { setMyCommands: () => ({ ok: false, error_code: 400, description: "Bad Request: BOT_COMMAND_INVALID" }) });
    await expect(adapter.port.setCommands!([{ name: "go", description: "Go" }])).rejects.toThrow("BOT_COMMAND_INVALID");
  });

  test("captions are HTML-escaped", () => {
    expect(escapeHtml("<b>&</b>")).toBe("&lt;b&gt;&amp;&lt;/b&gt;");
  });
});

describe("streaming drafts (Bot API 10.x)", () => {
  test("can_stop / keep_on_stop are sent when enabled; an empty text shows the placeholder", async () => {
    const { h, adapter } = setup({ draftStopButton: true });
    await adapter.streamPort!.sendDraft("5", 1, { text: "", format: "html" });
    expect(h.callsTo("/sendMessageDraft")[0]!.body).toEqual({ chat_id: 5, draft_id: 1, text: "", can_stop: true, keep_on_stop: true });
    const plain = setup();
    await plain.adapter.streamPort!.sendDraft("5", 1, { text: "<b>a</b>", format: "html" });
    expect(plain.h.callsTo("/sendMessageDraft")[0]!.body).toEqual({ chat_id: 5, draft_id: 1, text: "<b>a</b>", parse_mode: "HTML" });
  });

  test("a stopped_message_generation update ends that draft's previews without an event", async () => {
    const { h, adapter } = setup({ mode: "webhook", publicUrl: "https://bot.example.com", webhookSecret: "hook", draftStopButton: true });
    await adapter.start(async (e) => void h.events.push(e));
    expect(await adapter.streamPort!.sendDraft("5", 7, { text: "partial", format: "plain" })).toBe(true);
    const res = await adapter.handleWebhook!(new Request("https://x", {
      method: "POST",
      body: JSON.stringify({ update_id: 60, stopped_message_generation: { chat: { id: 5, type: "private" }, draft_id: 7 } }),
      headers: { "x-telegram-bot-api-secret-token": "my-webhook-secret" },
    }));
    expect(res.status).toBe(200);
    await until(() => h.logs.some((l) => l.msg === "telegram draft stopped by the user"));
    await Bun.sleep(260);
    // The core is told, so it can stop generating and keep the partial text (v0.6.3+).
    expect(await adapter.streamPort!.sendDraft("5", 7, { text: "partial more", format: "plain" })).toBe("stopped");
    expect(h.callsTo("/sendMessageDraft")).toHaveLength(1);
    expect(h.events).toHaveLength(0);
    // Other drafts in the same chat still stream.
    expect(await adapter.streamPort!.sendDraft("5", 8, { text: "next", format: "plain" })).toBe(true);
    expect(h.callsTo("/sendMessageDraft")).toHaveLength(2);
    expect(h.callsTo("/setWebhook")[0]!.body.allowed_updates).toContain("stopped_message_generation");
    await adapter.stop();
  });

  test("group privacy mode is reported as a set-up problem while getMe says so", async () => {
    const privacy = setup({}, { getMe: () => ({ ok: true, result: { ...ME, can_read_all_group_messages: false } }) });
    await privacy.adapter.start(async () => {});
    const status = privacy.h.statuses.at(-1)!;
    expect(status).toMatchObject({ state: "connected", account: "@seek_bot" });
    const problems = status.problems as Array<{ code: string; message: string }>;
    expect(problems.map((p) => p.code)).toEqual(["group_privacy"]);
    expect(problems[0]!.message).toContain("/setprivacy");
    expect(problems[0]!.message.length).toBeLessThanOrEqual(300);
    await privacy.adapter.stop();

    // Privacy off, and a server that does not say: no problem is reported.
    for (const me of [{ ...ME, can_read_all_group_messages: true }, ME]) {
      const fine = setup({}, { getMe: () => ({ ok: true, result: me }) });
      await fine.adapter.start(async () => {});
      expect(fine.h.statuses.at(-1)).toEqual({ state: "connected", mode: "polling", account: "@seek_bot" });
      await fine.adapter.stop();
    }
  });

  test("a 'generation stopped' refusal is not mistaken for missing draft support", async () => {
    let stopped = true;
    const { h, adapter } = setup({}, {
      sendMessageDraft: () => (stopped ? { ok: false, error_code: 400, description: "Bad Request: MESSAGE_GENERATION_STOPPED" } : { ok: true, result: true }),
    });
    expect(await adapter.streamPort!.sendDraft("5", 1, { text: "a", format: "plain" })).toBe("stopped");
    await Bun.sleep(260);
    expect(await adapter.streamPort!.sendDraft("5", 1, { text: "ab", format: "plain" })).toBe("stopped");
    expect(h.callsTo("/sendMessageDraft")).toHaveLength(1);
    stopped = false;
    expect(await adapter.streamPort!.sendDraft("5", 2, { text: "b", format: "plain" })).toBe(true);
    expect(h.callsTo("/sendMessageDraft")).toHaveLength(2);
  });
});

describe("channel tools", () => {
  const manifest = JSON.parse(readFileSync(join(import.meta.dir, "../plugins/channel-telegram/plugin.json"), "utf8"));

  function toolCtx(over: { chatId?: string; type?: string; instanceId?: string; turn?: Record<string, string> } = {}) {
    return {
      caller: { id: "5", name: "Ann", isOwner: false, capabilities: ["chat", "mod"] },
      chat: { scopeKey: `${over.instanceId ?? "inst1"}:chat:${over.chatId ?? "-100"}`, type: over.type ?? "chat", instanceId: over.instanceId ?? "inst1", chatId: over.chatId ?? "-100", title: "G" },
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

  test("the instance declares exactly the tools listed in plugin.json and definePlugin", () => {
    const { byName } = tools();
    expect([...byName.keys()].sort()).toEqual(manifest.permissions.tools);
    expect([...TELEGRAM_TOOL_NAMES]).toEqual(manifest.permissions.tools);
    expect([...(plugin as any).permissions.tools].sort()).toEqual(manifest.permissions.tools);
    expect((plugin as any).version).toBe(manifest.version);
    expect(manifest.version).toBe("2.9.1");
    expect(manifest.minCoreVersion).toBe("0.6.26");
  });

  test("the built bundle's instances declare the same tools", async () => {
    const index = JSON.parse(readFileSync(join(import.meta.dir, "../marketplace.json"), "utf8")) as { items: Array<Record<string, any>> };
    const item = index.items.find((i) => i.id === "channel-telegram")!;
    expect(item.version).toBe(manifest.version);
    expect(item.minCoreVersion).toBe(manifest.minCoreVersion);
    const mod = await import(pathToFileURL(join(import.meta.dir, "..", "dist", "channel-telegram", `${item.bundleSha256}.mjs`)).href);
    const drivers: any[] = [];
    mod.default.setup({ channel: (d: unknown) => drivers.push(d) });
    const h = harness(drivers[0].instanceConfigSchema.parse({ tokenSecret: "tg" }), { platform: "telegram", secrets: { tg: TOKEN } });
    active.push(h as Harness<unknown>);
    const adapter = drivers[0].createInstance(h.ctx);
    expect(adapter.tools.map((t: { name: string }) => t.name).sort()).toEqual(manifest.permissions.tools);
    expect(typeof adapter.port.sendMedia).toBe("function");
    expect(typeof adapter.port.sendChatAction).toBe("function");
    expect(typeof adapter.port.react).toBe("function");
    expect(typeof adapter.port.sendPoll).toBe("function");
    expect(typeof adapter.port.stopPoll).toBe("function");
    expect(typeof adapter.port.setCommands).toBe("function");
  });

  test("RBAC: capabilities and scopes", () => {
    const { byName } = tools();
    const rbac = Object.fromEntries([...byName.values()].map((t) => [t.name, { anyOf: [...t.anyOf], scopes: [...(t.scopes ?? [])] }]));
    expect(rbac).toEqual({
      tg_send_location: { anyOf: ["chat"], scopes: ["chat", "dm"] },
      tg_send_dice: { anyOf: ["chat"], scopes: ["chat", "dm"] },
      tg_delete_messages: { anyOf: ["mod"], scopes: ["chat", "channel"] },
      tg_ban_sender_chat: { anyOf: ["mod"], scopes: ["chat"] },
      tg_set_chat_info: { anyOf: ["mod"], scopes: ["chat", "channel"] },
      tg_set_chat_permissions: { anyOf: ["mod"], scopes: ["chat"] },
      tg_manage_invite_link: { anyOf: ["mod"], scopes: ["chat", "channel"] },
      tg_manage_admin: { anyOf: ["mod"], scopes: ["chat"] },
      tg_manage_topic: { anyOf: ["mod"], scopes: ["chat"] },
      tg_send_checklist: { anyOf: ["chat"], scopes: ["chat", "dm"] },
      tg_sticker: { anyOf: ["chat"], scopes: ["chat", "dm"] },
    });
  });

  test("OP-40 lost native send receipt reports uncertainty", async () => {
    const { run } = tools({ sendDice: () => new Response("", { status: 502 }) });
    expect(await run("tg_send_dice", {})).toMatchObject({ post: { kind: "media", certainty: "uncertain" } });
  });

  test("tg_send_location and tg_send_dice post into the current chat and topic", async () => {
    const { h, run } = tools({ sendDice: () => ({ ok: true, result: { message_id: 9, dice: { emoji: "🎯", value: 6 } } }) });
    expect(await run("tg_send_location", { latitude: 31.23, longitude: 121.47, live_period: 600 }, toolCtx({ turn: { threadId: "4" } })))
      .toMatchObject({ data: { ok: true, messageId: "101" }, post: { kind: "media", certainty: "sent" } });
    expect(h.callsTo("/sendLocation")[0]!.body).toEqual({ chat_id: -100, latitude: 31.23, longitude: 121.47, live_period: 600, message_thread_id: 4 });
    expect(await run("tg_send_dice", { emoji: "🎯" })).toMatchObject({ data: { ok: true, messageId: "9", emoji: "🎯", value: 6 }, post: { kind: "media", certainty: "sent" } });
    expect(h.callsTo("/sendDice")[0]!.body).toEqual({ chat_id: -100, emoji: "🎯" });
    expect(() => run("tg_send_dice", { emoji: "🃏" })).toThrow();
    expect(() => run("tg_send_location", { latitude: 91, longitude: 0 })).toThrow();
  });

  test("tg_sticker lists a set and sends one of its stickers by number or emoji", async () => {
    const set = { name: "Cats_by_bot", title: "Cats", stickers: [{ file_id: "f1", emoji: "😀" }, { file_id: "f2", emoji: "❤️" }, { file_id: "f3" }] };
    const { h, run } = tools({ getStickerSet: () => ({ ok: true, result: set }) });
    expect(await run("tg_sticker", { action: "list", set: "https://t.me/addstickers/Cats_by_bot" }))
      .toEqual({ ok: true, set: "Cats_by_bot", title: "Cats", count: 3, stickers: "1 😀, 2 ❤️, 3 ?" });
    expect(h.callsTo("/getStickerSet")[0]!.body).toEqual({ name: "Cats_by_bot" });
    expect(await run("tg_sticker", { action: "send", set: "Cats_by_bot", number: 3 }, toolCtx({ turn: { threadId: "4" } })))
      .toMatchObject({ data: { ok: true, messageId: "101", set: "Cats_by_bot", number: 3, emoji: null }, post: { kind: "media", certainty: "sent" } });
    expect(h.callsTo("/sendSticker")[0]!.body).toEqual({ chat_id: -100, sticker: "f3", message_thread_id: 4 });
    // A heart without its variation selector still finds the red heart; the set was looked up once.
    expect(await run("tg_sticker", { action: "send", set: "cats_by_bot", emoji: "❤" })).toMatchObject({ data: { number: 2, emoji: "❤️" } });
    expect(h.callsTo("/getStickerSet")).toHaveLength(1);
    await expect(run("tg_sticker", { action: "send", set: "Cats_by_bot", emoji: "🐶" })).rejects.toBeInstanceOf(PluginToolError);
    await expect(run("tg_sticker", { action: "send", set: "Cats_by_bot", number: 9 })).rejects.toBeInstanceOf(PluginToolError);
    await expect(run("tg_sticker", { action: "send", set: "Cats_by_bot" })).rejects.toBeInstanceOf(PluginToolError);
    await expect(run("tg_sticker", { action: "list", set: "../getMe" })).rejects.toBeInstanceOf(PluginToolError);
    await expect(run("tg_sticker", { action: "list", set: "Cats_by_bot" }, toolCtx({ instanceId: "other" }))).rejects.toBeInstanceOf(PluginToolError);
  });

  test("tg_sticker view hands the pictures of a set to the model, a few at a time", async () => {
    const set = { name: "Cats_by_bot", title: "Cats", stickers: [
      { file_id: "f1", emoji: "😀", file_size: 900 },
      { file_id: "f2", emoji: "❤️", is_animated: true, thumbnail: { file_id: "t2", file_size: 300 } },
      { file_id: "f3", is_video: true },
      { file_id: "f4", emoji: "🐱", file_size: 5 * 1024 * 1024 },
      { file_id: "f5", emoji: "🐶" },
    ] };
    const { h, run } = tools({
      getStickerSet: () => ({ ok: true, result: set }),
      getFile: (body) => ({ ok: true, result: { file_id: body.file_id, file_path: `stickers/${body.file_id}.webp`, file_size: 900 } }),
    });
    // The host numbers the images of the whole turn: here three came before the tool's.
    const viewer = (room: number, before = 0) => {
      const attached: Uint8Array[] = [];
      return { attached, images: { get remaining() { return room - attached.length; }, attach: (bytes: Uint8Array) => attached.length < room && before + attached.push(bytes) } };
    };
    const first = viewer(2);
    expect(await run("tg_sticker", { action: "view", set: "Cats_by_bot" }, { ...toolCtx(), images: first.images })).toEqual({
      ok: true, set: "Cats_by_bot", count: 5, shown: "image 1 = sticker 1 😀, image 2 = sticker 2 ❤️", more: "view again with number 3 for the next ones",
    });
    expect(first.attached).toHaveLength(2);
    // The animated one is fetched as its still picture.
    expect(h.callsTo("/getFile").map((c) => c.body.file_id)).toEqual(["f1", "t2"]);
    // A video sticker without a still and one too large to show are named, not shown.
    const rest = viewer(4, 3);
    expect(await run("tg_sticker", { action: "view", set: "Cats_by_bot", number: 3 }, { ...toolCtx(), images: rest.images })).toEqual({
      ok: true, set: "Cats_by_bot", count: 5, shown: "image 4 = sticker 5 🐶", notShown: "3, 4",
    });
    expect(h.callsTo("/getFile").map((c) => c.body.file_id)).toEqual(["f1", "t2", "f5"]);
    // No vision, an older core, or a full turn: the tool says so and downloads nothing.
    await expect(run("tg_sticker", { action: "view", set: "Cats_by_bot" })).rejects.toBeInstanceOf(PluginToolError);
    await expect(run("tg_sticker", { action: "view", set: "Cats_by_bot" }, { ...toolCtx(), images: viewer(0).images })).rejects.toBeInstanceOf(PluginToolError);
    await expect(run("tg_sticker", { action: "view", set: "Cats_by_bot", number: 6 }, { ...toolCtx(), images: viewer(2).images })).rejects.toBeInstanceOf(PluginToolError);
    expect(h.callsTo("/getFile")).toHaveLength(3);
  });

  test("tg_sticker view stops after a few pictures that cannot be shown instead of walking the set", async () => {
    const set = { name: "Big_by_bot", title: "Big", stickers: Array.from({ length: 120 }, (_, i) => ({ file_id: `f${i + 1}`, emoji: "😀" })) };
    const { h, run } = tools({
      getStickerSet: () => ({ ok: true, result: set }),
      getFile: (body) => ({ ok: true, result: { file_id: body.file_id, file_path: `stickers/${body.file_id}.webp` } }),
    });
    // The host takes none of them.
    const images = { remaining: 4, attach: () => false as const };
    expect(await run("tg_sticker", { action: "view", set: "Big_by_bot" }, { ...toolCtx(), images })).toEqual({
      ok: true, set: "Big_by_bot", count: 120, shown: "", notShown: "1, 2, 3, 4, 5, 6, 7, 8", more: "view again with number 9 for the next ones",
    });
    expect(h.callsTo("/getFile")).toHaveLength(8);
  });

  test("model-supplied chat ids are ignored: the trusted context decides the chat", async () => {
    const { h, run } = tools();
    await run("tg_send_dice", { chat_id: -999 }, toolCtx({ chatId: "-1002" }));
    expect(h.callsTo("/sendDice")[0]!.body).toEqual({ chat_id: -1002 });
    await expect(run("tg_send_dice", {}, toolCtx({ instanceId: "other" }))).rejects.toBeInstanceOf(PluginToolError);
  });

  test("OP-57 tg_delete_messages batches, dedupes and validates ids", async () => {
    const { h, run } = tools();
    expect(await run("tg_delete_messages", { message_ids: ["12", 10, 12, "11"] })).toEqual({ ok: true, requested: 3 });
    expect(h.callsTo("/deleteMessages")[0]!.body).toEqual({ chat_id: -100, message_ids: [10, 11, 12] });
    expect(() => run("tg_delete_messages", { message_ids: [] })).toThrow();
    expect(() => run("tg_delete_messages", { message_ids: Array.from({ length: 101 }, (_, i) => i + 1) })).toThrow();
    expect(() => run("tg_delete_messages", { message_ids: ["abc"] })).toThrow();
  });

  test("tg_ban_sender_chat bans and unbans channel identities, never the chat itself", async () => {
    const { h, run } = tools();
    expect(await run("tg_ban_sender_chat", { action: "ban", sender_chat_id: "-1009876" })).toEqual({ ok: true, action: "ban", senderChatId: "-1009876" });
    await run("tg_ban_sender_chat", { action: "unban", sender_chat_id: -1009876 });
    expect(h.callsTo("/banChatSenderChat")[0]!.body).toEqual({ chat_id: -100, sender_chat_id: -1009876 });
    expect(h.callsTo("/unbanChatSenderChat")[0]!.body).toEqual({ chat_id: -100, sender_chat_id: -1009876 });
    await expect(run("tg_ban_sender_chat", { action: "ban", sender_chat_id: "-100" })).rejects.toBeInstanceOf(PluginToolError);
    await expect(run("tg_ban_sender_chat", { action: "ban", sender_chat_id: "42" })).rejects.toBeInstanceOf(PluginToolError);
  });

  test("tg_set_chat_info updates title, description and photo", async () => {
    const { h, run } = tools();
    expect(await run("tg_set_chat_info", { title: "New", description: "", delete_photo: true })).toEqual({ ok: true, changed: ["title", "description", "photo"] });
    expect(h.callsTo("/setChatTitle")[0]!.body).toEqual({ chat_id: -100, title: "New" });
    expect(h.callsTo("/setChatDescription")[0]!.body).toEqual({ chat_id: -100, description: "" });
    expect(h.callsTo("/deleteChatPhoto")[0]!.body).toEqual({ chat_id: -100 });
    await expect(run("tg_set_chat_info", {})).rejects.toBeInstanceOf(PluginToolError);
    expect(() => run("tg_set_chat_info", { title: "x".repeat(129) })).toThrow();
  });

  test("tg_set_chat_permissions merges the given permissions into the current ones", async () => {
    const { h, run } = tools({ getChat: () => ({ ok: true, result: { id: -100, type: "supergroup", permissions: { can_send_messages: true, can_send_polls: true, can_invite_users: false } } }) });
    expect(await run("tg_set_chat_permissions", { can_send_polls: false, can_pin_messages: false, can_manage_topics: true }))
      .toEqual({ ok: true, changed: { can_send_polls: false, can_pin_messages: false, can_manage_topics: true } });
    expect(h.callsTo("/setChatPermissions")[0]!.body).toEqual({
      chat_id: -100,
      permissions: { can_send_messages: true, can_send_polls: false, can_invite_users: false, can_pin_messages: false, can_manage_topics: true },
      use_independent_chat_permissions: true,
    });
    await expect(run("tg_set_chat_permissions", {})).rejects.toBeInstanceOf(PluginToolError);
    // Unknown permission keys (e.g. admin rights) are stripped by the schema.
    await expect(run("tg_set_chat_permissions", { can_change_info: true })).rejects.toBeInstanceOf(PluginToolError);
  });

  test("tg_manage_invite_link creates, revokes and exports links", async () => {
    const { h, run } = tools({
      createChatInviteLink: (body) => ({ ok: true, result: { invite_link: "https://t.me/+abc", expire_date: body.expire_date } }),
      revokeChatInviteLink: (body) => ({ ok: true, result: { invite_link: body.invite_link, is_revoked: true } }),
      exportChatInviteLink: () => ({ ok: true, result: "https://t.me/+primary" }),
    });
    const expire = Math.floor(Date.now() / 1000) + 3600;
    expect(await run("tg_manage_invite_link", { action: "create", name: "spring", expire_date: expire, member_limit: 10 }))
      .toEqual({ ok: true, action: "create", inviteLink: "https://t.me/+abc", expireDate: expire });
    expect(h.callsTo("/createChatInviteLink")[0]!.body).toEqual({ chat_id: -100, name: "spring", expire_date: expire, member_limit: 10 });
    expect(await run("tg_manage_invite_link", { action: "revoke", invite_link: "https://t.me/+abc" })).toMatchObject({ revoked: true });
    expect(await run("tg_manage_invite_link", { action: "export" })).toEqual({ ok: true, action: "export", inviteLink: "https://t.me/+primary" });
    await expect(run("tg_manage_invite_link", { action: "create", creates_join_request: true, member_limit: 5 })).rejects.toBeInstanceOf(PluginToolError);
    await expect(run("tg_manage_invite_link", { action: "create", expire_date: 1_000 })).rejects.toBeInstanceOf(PluginToolError);
    await expect(run("tg_manage_invite_link", { action: "revoke" })).rejects.toBeInstanceOf(PluginToolError);
    await expect(run("tg_manage_invite_link", { action: "revoke", invite_link: "https://evil.example/+x" })).rejects.toBeInstanceOf(PluginToolError);
  });

  test("tg_manage_admin sets custom titles (defaulting to the replied-to user) and counts members", async () => {
    const { h, run } = tools({ getChatMemberCount: () => ({ ok: true, result: 42 }) });
    expect(await run("tg_manage_admin", { action: "get_member_count" })).toEqual({ ok: true, memberCount: 42 });
    expect(await run("tg_manage_admin", { action: "set_title", custom_title: "Keeper" }, toolCtx({ turn: { replyToUserId: "77" } })))
      .toEqual({ ok: true, action: "set_title", userId: "77", customTitle: "Keeper" });
    expect(h.callsTo("/setChatAdministratorCustomTitle")[0]!.body).toEqual({ chat_id: -100, user_id: 77, custom_title: "Keeper" });
    await run("tg_manage_admin", { action: "set_title", user_id: "78", custom_title: "" });
    expect(h.callsTo("/setChatAdministratorCustomTitle")[1]!.body.user_id).toBe(78);
    await expect(run("tg_manage_admin", { action: "set_title", custom_title: "x" })).rejects.toBeInstanceOf(PluginToolError);
    await expect(run("tg_manage_admin", { action: "set_title", user_id: 5 })).rejects.toBeInstanceOf(PluginToolError);
    expect(() => run("tg_manage_admin", { action: "set_title", user_id: 5, custom_title: "x".repeat(17) })).toThrow();
  });

  test("tg_manage_topic: create, edit, close, reopen and delete", async () => {
    const { h, run } = tools({ createForumTopic: (body) => ({ ok: true, result: { message_thread_id: 55, name: body.name, icon_color: body.icon_color ?? 0x6fb9f0 } }) });
    expect(await run("tg_manage_topic", { action: "create", name: "Releases", icon_color: 0xff93b2 })).toEqual({ ok: true, action: "create", topicId: "55", name: "Releases" });
    expect(h.callsTo("/createForumTopic")[0]!.body).toEqual({ chat_id: -100, name: "Releases", icon_color: 0xff93b2 });
    await run("tg_manage_topic", { action: "edit", topic_id: 55, name: "Changelog" });
    expect(h.callsTo("/editForumTopic")[0]!.body).toEqual({ chat_id: -100, message_thread_id: 55, name: "Changelog" });
    await run("tg_manage_topic", { action: "close" }, toolCtx({ turn: { threadId: "55" } }));
    await run("tg_manage_topic", { action: "reopen", topic_id: "55" });
    await run("tg_manage_topic", { action: "delete", topic_id: 55 });
    for (const method of ["closeForumTopic", "reopenForumTopic", "deleteForumTopic"]) {
      expect(h.callsTo(`/${method}`)[0]!.body).toEqual({ chat_id: -100, message_thread_id: 55 });
    }
    await expect(run("tg_manage_topic", { action: "create" })).rejects.toBeInstanceOf(PluginToolError);
    await expect(run("tg_manage_topic", { action: "close" })).rejects.toBeInstanceOf(PluginToolError);
    await expect(run("tg_manage_topic", { action: "edit", topic_id: 55 })).rejects.toBeInstanceOf(PluginToolError);
    expect(() => run("tg_manage_topic", { action: "create", name: "x", icon_color: 123 })).toThrow();
  });

  test("tg_send_checklist needs a business connection and numbers the tasks", async () => {
    const { h, run } = tools();
    await expect(run("tg_send_checklist", { title: "Trip", tasks: ["Tickets"] }, toolCtx({ chatId: "5", type: "dm" }))).rejects.toBeInstanceOf(PluginToolError);
    expect(h.callsTo("/sendChecklist")).toHaveLength(0);
    expect(await run("tg_send_checklist", { business_connection_id: "bc1", title: "Trip", tasks: ["Tickets", "Hotel"], others_can_mark_tasks_as_done: true }, toolCtx({ chatId: "5", type: "dm" })))
      .toMatchObject({ data: { ok: true, messageId: "101", tasks: 2 }, post: { kind: "text", certainty: "sent" } });
    expect(h.callsTo("/sendChecklist")[0]!.body).toEqual({
      chat_id: 5, business_connection_id: "bc1",
      checklist: { title: "Trip", tasks: [{ id: 1, text: "Tickets" }, { id: 2, text: "Hotel" }], others_can_mark_tasks_as_done: true },
    });
    expect(() => run("tg_send_checklist", { business_connection_id: "bc1", title: "T", tasks: Array.from({ length: 31 }, () => "t") })).toThrow();
    expect(() => run("tg_send_checklist", { business_connection_id: "bc1", title: "T", tasks: ["x".repeat(101)] })).toThrow();
  });

  test("platform refusals become tool errors that never carry the token", async () => {
    const { run } = tools({ deleteMessages: () => ({ ok: false, error_code: 400, description: `Bad Request: message can't be deleted https://api.telegram.org/bot${TOKEN}/x` }) });
    const err = (await run("tg_delete_messages", { message_ids: [1] }).catch((e) => e)) as Error;
    expect(err).toBeInstanceOf(PluginToolError);
    expect(String(err.message)).toContain("deleteMessages");
    expect(String(err.message)).not.toContain(TOKEN);
  });
});

describe("a command after a mention (textAfterMention)", () => {
  const me = { id: 4242, username: "Seek_Bot" } as NormalizeContext["me"];
  test("is read from the entity at the start, never from the text", () => {
    expect(tgAfterMention("@seek_bot /stop", [{ type: "mention", offset: 0, length: 9 }], me)).toBe("/stop");
    expect(tgAfterMention("@seek_bot   /forget me", [{ type: "mention", offset: 0, length: 9 }, { type: "bot_command", offset: 12, length: 7 }], me)).toBe("/forget me");
    expect(tgAfterMention("Seek Bot /help", [{ type: "text_mention", offset: 0, length: 8, user: { id: 4242, is_bot: true, first_name: "Seek Bot" } }], me)).toBe("/help");
    expect(tgAfterMention("@seek_bot", [{ type: "mention", offset: 0, length: 9 }], me)).toBe("");
    // No entity, another account, a mention further on, a command addressed with @bot: nothing is reported.
    expect(tgAfterMention("@seek_bot /stop", [], me)).toBeUndefined();
    // The normalized message carries it, and only then.
    const message = (text: string, offset: number) => (normalizeUpdate({ update_id: 1, message: {
      message_id: 7, date: 1, chat: { id: -1001234, type: "supergroup", title: "Lab" }, from: { id: 5, is_bot: false, first_name: "Ann" },
      text, entities: [{ type: "mention", offset, length: ctx.me.username!.length + 1 }],
    } } as any, ctx)[0] as any).message;
    expect(message(`@${ctx.me.username} /stop`, 0)).toMatchObject({ mentionsSelf: true, textAfterMention: "/stop" });
    expect(message(`hi @${ctx.me.username} /stop`, 3)).not.toHaveProperty("textAfterMention");
    expect(tgAfterMention("@seek_bot /stop", undefined, me)).toBeUndefined();
    expect(tgAfterMention("@other_bot /stop", [{ type: "mention", offset: 0, length: 10 }], me)).toBeUndefined();
    expect(tgAfterMention("hey @seek_bot /stop", [{ type: "mention", offset: 4, length: 9 }], me)).toBeUndefined();
    expect(tgAfterMention("Ann /help", [{ type: "text_mention", offset: 0, length: 3, user: { id: 7, is_bot: false, first_name: "Ann" } }], me)).toBeUndefined();
    expect(tgAfterMention("/stop@seek_bot", [{ type: "bot_command", offset: 0, length: 14 }], me)).toBeUndefined();
  });
});

test("OP-18 lost photo receipt never resends as document", async () => {
  const { adapter, h } = setup({}, { sendPhoto: () => new Response("", { status: 502 }) });
  await expect(adapter.port.sendDocument!("5", { name: "a.jpg", bytes: new Uint8Array([1]) })).rejects.toThrow();
  expect(h.callsTo("/sendDocument")).toHaveLength(0);
});

test("OP-19 stop after first item checkpoints only handled prefix", async () => {
  const { adapter, h } = setup({}, { getUpdates: () => ({ ok: true, result: [41, 42].map(update_id => ({ update_id, message: { message_id: update_id, date: 1, chat: { id: 5, type: "private" }, from: { id: 5, is_bot: false, first_name: "A" }, text: "poll" } })) }) });
  await adapter.start(async e => { h.events.push(e); h.abort(); });
  await until(() => h.events.length);
  await adapter.stop();
  expect(h.storage.get("offset")).toBe(42);
  expect(h.events).toHaveLength(1);
});

test("OP-42 bad topic does not disable later drafts", async () => {
  let first = true;
  const { adapter } = setup({}, { sendMessageDraft: () => first ? (first = false, { ok: false, error_code: 400, description: "Bad Request: topic not found" }) : { ok: true, result: true } });
  const draft = adapter.streamPort!;
  await draft.sendDraft("5", 1, { text: "x", format: "plain" }, { threadId: "1" });
  expect(await draft.sendDraft("5", 2, { text: "x", format: "plain" })).toBe(true);
});

test("OP-19 rejected update is retried without skipping its prefix", async () => {
  let polls = 0;
  const message = { date: 1, chat: { id: 5, type: "private" }, from: { id: 5, is_bot: false, first_name: "A" }, text: "poll" };
  const { adapter, h } = setup({}, { getUpdates: () => {
    const ids = ++polls === 1 ? [41, 42, 43] : [42, 43];
    return { ok: true, result: ids.map(update_id => ({ update_id, message: { ...message, message_id: update_id } })) };
  } });
  const seen: string[] = [];
  vi.useFakeTimers();
  try {
    await adapter.start(async e => {
      if (e.type !== "message") return;
      seen.push(e.message.messageId);
      if (seen.length === 2) throw new Error("retry");
      if (e.message.messageId === "43") h.abort();
    });
    await tick();
    vi.advanceTimersByTime(2000);
    await tick();
  } finally { vi.useRealTimers(); await adapter.stop(); }
  expect(h.callsTo("/getUpdates")[1]!.body.offset).toBe(42);
  expect(seen).toEqual(["41", "42", "42", "43"]);
  expect(h.storage.get("offset")).toBe(44);
});

test("OP-19 skip only the update rejected three times and report the loss", async () => {
  const message = { date: 1, chat: { id: 5, type: "private" }, from: { id: 5, is_bot: false, first_name: "A" }, text: "poll" };
  const { adapter, h } = setup({}, {
    getMe: () => ({ ok: true, result: { ...ME, can_read_all_group_messages: false } }),
    getUpdates: body => {
      if (body.offset === 44) h.abort();
      return {
        ok: true, result: [42, 43].map(update_id => ({ update_id, message: { ...message, message_id: update_id } })),
      };
    },
  });
  const seen: string[] = [];
  h.storage.set("offset", 42);
  vi.useFakeTimers();
  try {
    await adapter.start(async e => {
      if (e.type !== "message") return;
      seen.push(e.message.messageId);
      if (e.message.messageId === "42") throw new Error("invalid update");
    });
    await tick();
    for (const delay of [2000, 4000]) {
      expect(h.storage.get("offset")).toBe(42);
      vi.advanceTimersByTime(delay);
      await tick();
    }
  } finally { vi.useRealTimers(); await adapter.stop(); }
  expect(seen).toEqual(["42", "42", "42", "43"]);
  expect(h.storage.get("offset")).toBe(44);
  expect(h.logs.some(l => l.level === "error" && l.msg.includes("skipped"))).toBe(true);
  expect(h.statuses.some(s => s.state === "connected" && JSON.stringify(s.problems)?.includes("update_skipped"))).toBe(true);
  expect(h.statuses.at(-1)).toEqual(h.statuses[0]!);
  expect(h.statuses.at(-1)).toMatchObject({ problems: [{ code: "group_privacy" }] });
});

test("OP-18 only photo format refusal permits document fallback", async () => {
  const { h, adapter } = setup({}, { sendPhoto: () => ({ ok: false, error_code: 400, description: "Bad Request: PHOTO_INVALID_DIMENSIONS" }) });
  await adapter.port.sendDocument!("5", { name: "a.jpg", bytes: new Uint8Array([1]) });
  expect(h.callsTo("/sendDocument")).toHaveLength(1);
});
