import { vi, afterEach, describe, expect, test } from "bun:test";
import { ChannelToolResult, PluginToolError } from "./sdk-mock.ts";
import { tick, previewCases, checkDraftPreviews, checkPreviewExpiry, FakeSocket, harness, until, type Harness, type RecordedCall } from "./harness.ts";
import { DiscordRest } from "../plugins/channel-discord/src/rest.ts";
import { createDiscordInstance, DiscordConfig, verifyInteraction, type DiscordModeration } from "../plugins/channel-discord/src/index.ts";
import { toHex } from "../lib/common.ts";
import { textAfterMention as discordAfterMention } from "../plugins/channel-discord/src/normalize.ts";

const TOKEN = "discord.bot.token";
const GUILD = "100000000000000001";
const CHANNEL = "200000000000000002";
const THREAD = "200000000000000003";
const ME = { id: "900000000000000009", username: "seek", global_name: "Seek", bot: true };
const ANN = { id: "300000000000000004", username: "ann", global_name: "Ann" };

let active: Harness<unknown>[] = [];
afterEach(() => {
  for (const h of active) h.abort();
  active = [];
});

async function keyPair() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const publicKey = toHex(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  const sign = async (timestamp: string, body: string) =>
    toHex(new Uint8Array(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(timestamp + body))));
  return { publicKey, sign };
}

type Answer = (call: RecordedCall) => unknown;

function setup(config: Partial<DiscordConfig> = {}, answers: Record<string, Answer> = {}) {
  const parsed = DiscordConfig.parse({ tokenSecret: "dc", ...config });
  const sockets: FakeSocket[] = [];
  let nextId = 500000000000000000n;
  const h = harness(parsed, {
    platform: "discord",
    secrets: { dc: TOKEN },
    route(call) {
      const route = `${call.method} ${call.url.pathname.replace("/api/v10", "")}`;
      for (const [pattern, answer] of Object.entries(answers)) if (new RegExp(`^${pattern}$`).test(route)) return answer(call);
      if (route === "GET /gateway/bot") return { url: "wss://gateway.discord.gg" };
      if (route === `GET /channels/${CHANNEL}`) return { id: CHANNEL, type: 0, guild_id: GUILD, name: "general" };
      if (route === `GET /channels/${THREAD}`) return { id: THREAD, type: 11, guild_id: GUILD, parent_id: CHANNEL, name: "topic" };
      if (route === `GET /guilds/${GUILD}`) return { id: GUILD, name: "Lab", owner_id: "1", roles: [{ id: GUILD, permissions: "0" }] };
      if (route === "POST /users/@me/channels") return { id: "700000000000000007", type: 1 };
      if (/^POST \/channels\/\d+\/messages$/.test(route)) return { id: String(++nextId), channel_id: call.url.pathname.split("/")[4] };
      if (/^(PUT|PATCH|DELETE|POST) /.test(route)) return new Response(null, { status: 204 });
      return undefined;
    },
  });
  active.push(h as Harness<unknown>);
  const adapter = createDiscordInstance(h.ctx, {
    connect: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  return { h, adapter, sockets };
}

/** Plays the gateway server until READY. */
async function connect(sockets: FakeSocket[]): Promise<FakeSocket> {
  const ws = await until(() => sockets[0]);
  ws.open();
  ws.receive(JSON.stringify({ op: 10, d: { heartbeat_interval: 45_000 } }));
  const identify = await until(() => ws.sentJson().find((p) => p.op === 2));
  expect(identify.d.token).toBe(TOKEN);
  expect(identify.d.intents & (1 << 1)).toBeTruthy(); // GUILD_MEMBERS (memberIntent default)
  expect(identify.d.intents & (1 << 15)).toBeTruthy(); // MESSAGE_CONTENT
  ws.receive(JSON.stringify({ op: 0, s: 1, t: "READY", d: { session_id: "s1", resume_gateway_url: "wss://resume.discord.gg", user: ME, application: { id: "app1" } } }));
  ws.receive(JSON.stringify({ op: 0, s: 2, t: "GUILD_CREATE", d: {
    id: GUILD, name: "Lab", owner_id: "1", system_channel_id: CHANNEL, roles: [{ id: GUILD, permissions: "0" }, { id: "r-admin", permissions: String(1n << 3n) }],
    channels: [{ id: CHANNEL, type: 0, name: "general" }], threads: [{ id: THREAD, type: 11, parent_id: CHANNEL, name: "topic" }],
  } }));
  return ws;
}

describe("Interactions endpoint (Ed25519)", () => {
  test("verifyInteraction accepts only the application's signature", async () => {
    const { publicKey, sign } = await keyPair();
    const other = await keyPair();
    const body = JSON.stringify({ type: 1 });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = await sign(ts, body);
    expect(await verifyInteraction(publicKey, sig, ts, new TextEncoder().encode(body))).toBe(true);
    expect(await verifyInteraction(publicKey, sig, String(Number(ts) + 1), new TextEncoder().encode(body))).toBe(false);
    expect(await verifyInteraction(other.publicKey, sig, ts, new TextEncoder().encode(body))).toBe(false);
    expect(await verifyInteraction(publicKey, "zz", ts, new TextEncoder().encode(body))).toBe(false);
    expect(await verifyInteraction(publicKey, sig, String(Number(ts) - 301), new TextEncoder().encode(body))).toBe(false);
  });

  test("webhook: PING, signed button press (deferred) and rejection of forgeries", async () => {
    const { publicKey, sign } = await keyPair();
    const { h, adapter } = setup({ publicKey });
    const post = async (payload: unknown, tamper = false) => {
      const body = JSON.stringify(payload);
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = await sign(ts, body);
      return adapter.handleWebhook!(new Request("https://x/webhooks/channel/inst1", {
        method: "POST", body: tamper ? body.replace("1", "2") : body,
        headers: { "x-signature-ed25519": sig, "x-signature-timestamp": ts, "content-type": "application/json" },
      }));
    };
    const ping = await post({ type: 1 });
    expect(await ping.json()).toEqual({ type: 1 });
    expect((await post({ type: 1 }, true)).status).toBe(401);

    const press = await post({
      id: "i1", type: 3, token: "itok", application_id: "app1", guild_id: GUILD, channel_id: THREAD,
      member: { user: ANN, roles: [] }, data: { custom_id: "vf:x:y:1" }, message: { id: "m1", channel_id: THREAD },
    });
    expect(await press.json()).toEqual({ type: 6 });
    const event = await until(() => h.events[0]);
    // A press inside a thread belongs to the parent channel, in that thread.
    expect(event).toMatchObject({ type: "action", action: { actionId: "i1", data: "vf:x:y:1", chatId: CHANNEL, messageId: "m1", user: { id: ANN.id } } });
    await post({
      id: "i1", type: 3, token: "itok", application_id: "app1", guild_id: GUILD, channel_id: THREAD,
      member: { user: ANN, roles: [] }, data: { custom_id: "vf:x:y:1" }, message: { id: "m1", channel_id: THREAD },
    });
    await Bun.sleep(5);
    expect(h.events).toHaveLength(1);

    await adapter.interactionPort!.answerAction("i1", "已通过");
    const follow = h.callsTo("/webhooks/app1/itok")[0]!;
    expect(follow.body).toEqual({ content: "已通过", flags: 64 });
    expect(follow.headers.get("authorization")).toBeNull();
  });

  test("failed interaction dispatch is retryable after the deferred acknowledgement", async () => {
    const { publicKey, sign } = await keyPair();
    const { h, adapter, sockets } = setup({ publicKey });
    let calls = 0;
    const started = adapter.start(async (e) => { calls++; if (calls === 1) throw new Error("temporary"); h.events.push(e); });
    await connect(sockets);
    await started;
    const body = JSON.stringify({
      id: "retry-interaction", type: 3, token: "itok", application_id: "app1", guild_id: GUILD, channel_id: CHANNEL,
      member: { user: ANN, roles: [] }, data: { custom_id: "retry:data" }, message: { id: "m-retry", channel_id: CHANNEL },
    });
    const post = async () => {
      const timestamp = String(Math.floor(Date.now() / 1000));
      return adapter.handleWebhook!(new Request("https://x/webhooks/channel/inst1", {
        method: "POST", body, headers: { "x-signature-ed25519": await sign(timestamp, body), "x-signature-timestamp": timestamp, "content-type": "application/json" },
      }));
    };
    expect(await (await post()).json()).toEqual({ type: 6 });
    await Bun.sleep(10);
    expect(await (await post()).json()).toEqual({ type: 6 });
    await Bun.sleep(25);
    expect(calls).toBe(2);
    expect(h.events[0]).toBeDefined();
    expect(h.events).toHaveLength(1);
    await adapter.stop();
  });

  test("member join resolves the system channel through REST after a guild cache miss", async () => {
    const { h, adapter, sockets } = setup({}, { [`GET /guilds/${GUILD}`]: () => ({ id: GUILD, name: "Lab", owner_id: "1", system_channel_id: CHANNEL, roles: [] }) });
    const started = adapter.start(async (e) => void h.events.push(e));
    const ws = await connect(sockets);
    await started;
    ws.receive(JSON.stringify({ op: 0, s: 3, t: "GUILD_DELETE", d: { id: GUILD, unavailable: false } }));
    ws.receive(JSON.stringify({ op: 0, s: 3, t: "GUILD_MEMBER_ADD", d: { guild_id: GUILD, user: ANN, roles: [] } }));
    await until(() => h.events[0]);
    expect(h.events[0]).toMatchObject({ type: "member", event: { kind: "joined", chatId: CHANNEL, user: { id: ANN.id } } });
    expect(h.callsTo(`/guilds/${GUILD}`)).toHaveLength(1);
    await adapter.stop();
  });

  test("without a public key the endpoint is closed", async () => {
    const { adapter } = setup();
    expect((await adapter.handleWebhook!(new Request("https://x", { method: "POST", body: "{}" }))).status).toBe(404);
  });
});

describe("gateway", () => {
  test("masked HTTP links include angle destinations, skip code and stop at 50 unique targets", async () => {
    const { h, adapter, sockets } = setup();
    const started = adapter.start(async (e) => void h.events.push(e));
    const ws = await connect(sockets);
    await started;
    const send = async (content: string) => {
      const index = h.events.length;
      ws.receive(JSON.stringify({ op: 0, s: index + 3, t: "MESSAGE_CREATE", d: {
        id: String(index), channel_id: CHANNEL, guild_id: GUILD, author: ANN, content,
      } }));
      return (await until(() => h.events[index])).message;
    };
    expect((await send("[broken [a](https://a.test) [b](<http://b.test>) [again](https://a.test) [x](ftp://x.test)")).links)
      .toEqual(["https://a.test", "http://b.test"]);
    expect(await send("plain https://a.test")).not.toHaveProperty("links");
    expect(await send("`[x](http://a.test)`\n```\n[x](http://b.test)\n```")).not.toHaveProperty("links");
    expect((await send(Array.from({ length: 51 }, (_, i) => `[x](https://a.test/${i})`).join(" "))).links).toHaveLength(50);
    await adapter.stop();
  });

  test("identify, READY, messages, member joins and gateway interactions", async () => {
    const { h, adapter, sockets } = setup();
    const started = adapter.start(async (e) => void h.events.push(e));
    const ws = await connect(sockets);
    await started;
    expect(adapter.isRunning!()).toBe(true);
    expect(adapter.port.identity).toMatchObject({ id: ME.id, name: "Seek" });

    ws.receive(JSON.stringify({ op: 0, s: 3, t: "MESSAGE_CREATE", d: {
      id: "m10", channel_id: THREAD, guild_id: GUILD, author: ANN, content: `hey <@${ME.id}>`, timestamp: "2026-01-01T00:00:00.000Z", type: 0,
      mentions: [ME], attachments: [{ id: "a", filename: "p.png", content_type: "image/png", size: 3, url: "https://cdn.discordapp.com/p.png" }],
    } }));
    ws.receive(JSON.stringify({ op: 0, s: 4, t: "MESSAGE_CREATE", d: { id: "m11", channel_id: "600000000000000006", author: ANN, content: "private", timestamp: "2026-01-01T00:00:00.000Z" } }));
    ws.receive(JSON.stringify({ op: 0, s: 5, t: "MESSAGE_CREATE", d: { id: "m12", channel_id: CHANNEL, guild_id: GUILD, author: ME, content: "mine", timestamp: "2026-01-01T00:00:00.000Z" } }));
    ws.receive(JSON.stringify({ op: 0, s: 6, t: "GUILD_MEMBER_ADD", d: { guild_id: GUILD, user: ANN, roles: [] } }));
    ws.receive(JSON.stringify({ op: 0, s: 7, t: "INTERACTION_CREATE", d: {
      id: "i2", type: 3, token: "t2", application_id: "app1", guild_id: GUILD, channel_id: CHANNEL, member: { user: ANN, roles: [] }, data: { custom_id: "act:abc" },
    } }));
    await until(() => h.events.length >= 4);
    const [group, dm, join, action] = h.events;
    expect(group).toMatchObject({ type: "message", message: { chatId: CHANNEL, threadId: THREAD, chatTitle: "Lab #general", mentionsSelf: true, kind: "text" } });
    expect(group.message.images).toHaveLength(1);
    expect(dm).toMatchObject({ message: { chatId: ANN.id, chatType: "private", text: "private" } });
    expect(join).toMatchObject({ type: "member", event: { kind: "joined", chatId: CHANNEL, user: { id: ANN.id } } });
    expect(action).toMatchObject({ type: "action", action: { data: "act:abc", actionId: "i2" } });
    // A gateway interaction is acknowledged over REST (deferred update).
    expect(h.callsTo("/interactions/i2/t2/callback")[0]!.body).toEqual({ type: 6 });

    // Heartbeat requests are answered at once; the stored sequence travels along.
    ws.receive(JSON.stringify({ op: 1 }));
    expect(ws.sentJson().at(-1)).toEqual({ op: 1, d: 7 });

    // A DM reply goes to the DM channel learned from the message.
    await adapter.port.send(ANN.id, { text: "hi", format: "markdown" });
    expect(h.callsTo("/channels/600000000000000006/messages")).toHaveLength(1);
    await adapter.stop();
    expect(adapter.isRunning!()).toBe(false);
  });

  test("a fatal close code fails start", async () => {
    const { adapter, sockets } = setup();
    const started = adapter.start(() => undefined);
    const ws = await until(() => sockets[0]);
    ws.open();
    await Bun.sleep(5);
    ws.close(4004, "Authentication failed");
    await expect(started).rejects.toThrow(/token/i);
  });

  test("reactions: intents, add and remove on the bot's message ids, threads, DMs; own and nameless ones dropped", async () => {
    const { h, adapter, sockets } = setup();
    const started = adapter.start(async (e) => void h.events.push(e));
    const ws = await connect(sockets);
    await started;
    const identify = ws.sentJson().find((p) => p.op === 2);
    expect(identify.d.intents & (1 << 10)).toBeTruthy(); // GUILD_MESSAGE_REACTIONS
    expect(identify.d.intents & (1 << 13)).toBeTruthy(); // DIRECT_MESSAGE_REACTIONS

    // The id a reaction names is the id `send` returned for the bot's reply.
    const sent = await adapter.port.send(CHANNEL, { text: "answer", format: "markdown" });
    const reaction = (t: string, d: Record<string, unknown>, s: number) => ws.receive(JSON.stringify({ op: 0, s, t, d }));
    reaction("MESSAGE_REACTION_ADD", {
      user_id: ANN.id, channel_id: CHANNEL, message_id: sent, guild_id: GUILD, member: { user: ANN, nick: "Annie", roles: [] },
      emoji: { id: null, name: "👍" }, burst: false, type: 0,
    }, 3);
    reaction("MESSAGE_REACTION_REMOVE", { user_id: ANN.id, channel_id: THREAD, message_id: "m20", guild_id: GUILD, emoji: { id: "800000000000000008", name: "party_parrot" }, burst: false, type: 0 }, 4);
    reaction("MESSAGE_REACTION_ADD", { user_id: ANN.id, channel_id: "600000000000000006", message_id: "m21", emoji: { id: null, name: "👎" }, burst: false, type: 0 }, 5);
    // The bot's own reaction and a custom emoji whose name is gone are not delivered.
    reaction("MESSAGE_REACTION_ADD", { user_id: ME.id, channel_id: CHANNEL, message_id: sent, guild_id: GUILD, member: { user: ME, roles: [] }, emoji: { id: null, name: "✅" } }, 6);
    reaction("MESSAGE_REACTION_ADD", { user_id: ANN.id, channel_id: CHANNEL, message_id: sent, guild_id: GUILD, emoji: { id: "800000000000000009", name: null } }, 7);
    await until(() => h.events.length >= 3);
    await Bun.sleep(20);
    expect(h.events).toHaveLength(3);
    const [add, remove, dm] = h.events;
    expect(add).toEqual({ type: "reaction", reaction: {
      instanceId: "inst1", platform: "discord", chatId: CHANNEL, chatType: "group", messageId: sent,
      user: { id: ANN.id, name: "Annie", username: "ann", isBot: false, kind: "user" }, added: ["👍"], removed: [], timestampMs: expect.any(Number),
    } });
    expect(add.reaction.current).toBeUndefined();
    // A reaction inside a thread belongs to the parent channel, like messages there.
    expect(remove).toMatchObject({ type: "reaction", reaction: { chatId: CHANNEL, chatType: "group", messageId: "m20", user: { id: ANN.id, name: ANN.id }, added: [], removed: ["party_parrot"] } });
    // A DM's chat id is the peer's user id.
    expect(dm).toMatchObject({ type: "reaction", reaction: { chatId: ANN.id, chatType: "private", messageId: "m21", added: ["👎"] } });
    await adapter.stop();
  });
});

describe("outbound", () => {
  test("a long 429 reports Discord's error without retrying or reading the body twice", async () => {
    const { h } = setup({}, {
      "GET /gateway/bot": () => Response.json({ retry_after: 60, code: 20028, message: "Rate limited" }, { status: 429 }),
    });
    await expect(new DiscordRest(h.ctx.http, TOKEN).get("/gateway/bot")).rejects.toMatchObject({
      name: "DiscordApiError", status: 429, code: 20028, description: "Rate limited",
    });
    expect(h.callsTo("/gateway/bot")).toHaveLength(1);
  });

  test("a streaming preview expires two minutes after its last edit", async () => {
    const { h, adapter } = setup();
    const deleted = await checkPreviewExpiry(adapter, CHANNEL, () => h.calls.filter((c) => c.method === "DELETE"));
    expect(h.callsTo(`/channels/${CHANNEL}/messages`)).toHaveLength(1);
    expect(h.callsTo(deleted.url.pathname).map((c) => c.method)).toEqual(["PATCH", "PATCH", "DELETE"]);
  });

  test("send: reply, buttons (url + custom_id alias), silent", async () => {
    const { h, adapter } = setup();
    const long = `act:${"z".repeat(120)}`;
    await adapter.port.send(CHANNEL, { text: "**hi**", format: "markdown" }, {
      replyTo: "m1", silent: true, buttons: [[{ text: "Yes", data: "vf:a:b:1" }, { text: "Long", data: long }, { text: "", url: "https://example.com" }]],
    });
    const body = h.callsTo(`/channels/${CHANNEL}/messages`)[0]!.body;
    expect(body.content).toBe("**hi**");
    expect(body.message_reference).toEqual({ message_id: "m1", fail_if_not_exists: false });
    expect(body.flags & (1 << 12)).toBeTruthy();
    const buttons = body.components[0].components;
    expect(buttons[0]).toMatchObject({ type: 2, custom_id: "vf:a:b:1" });
    expect(buttons[1].custom_id.length).toBeLessThanOrEqual(100);
    expect(buttons[1].custom_id).toMatch(/^x:/);
    expect(buttons[2]).toMatchObject({ style: 5, label: "…", url: "https://example.com" });
  });

  test("draft flushes the newest frame at the deadline and cancels on final, abort or stop", async () => {
    const { h, adapter } = setup();
    await checkDraftPreviews(adapter, CHANNEL, 1000, () => h.calls.filter((c) => c.method === "PATCH").map((c) => c.body.content));
  });

  test("streaming: preview message edited, then adopted by the final send", async () => {
    const { h, adapter } = setup();
    expect(await adapter.streamPort!.sendDraft(CHANNEL, 1, { text: "par", format: "markdown" })).toBe(true);
    const preview = h.callsTo(`/channels/${CHANNEL}/messages`)[0]!;
    expect(preview.body.content).toBe("par ▌");
    // Within the 1 s throttle nothing is sent.
    await adapter.streamPort!.sendDraft(CHANNEL, 1, { text: "parti", format: "markdown" });
    expect(h.calls.filter((c) => c.method === "PATCH")).toHaveLength(0);
    const id = await adapter.port.send(CHANNEL, { text: "partial done", format: "markdown" });
    const patch = h.calls.filter((c) => c.method === "PATCH");
    expect(patch).toHaveLength(1);
    expect(patch[0]!.url.pathname.endsWith(`/messages/${id}`)).toBe(true);
    expect(patch[0]!.body.content).toBe("partial done");
    expect(h.callsTo(`/channels/${CHANNEL}/messages`).filter((c) => c.method === "POST")).toHaveLength(1);
  });
});

describe("moderation", () => {
  test("timeouts, bans, kicks, lock/unlock and pins", async () => {
    const { h, adapter } = setup({}, {
      [`GET /channels/${CHANNEL}`]: () => ({ id: CHANNEL, type: 0, guild_id: GUILD, name: "general", permission_overwrites: [] }),
    });
    const mod = adapter.modPort as DiscordModeration;
    await mod.mute(CHANNEL, ANN.id, Date.now() + 60_000);
    const mute = h.callsTo(`/guilds/${GUILD}/members/${ANN.id}`)[0]!;
    expect(mute.method).toBe("PATCH");
    expect(Date.parse(mute.body.communication_disabled_until)).toBeGreaterThan(Date.now());
    expect(mute.headers.get("x-audit-log-reason")).toBe("tgseek%3A%20mute");
    await mod.unmute(CHANNEL, ANN.id);
    expect(h.callsTo(`/guilds/${GUILD}/members/${ANN.id}`)[1]!.body).toEqual({ communication_disabled_until: null });
    await mod.ban(CHANNEL, ANN.id, { revokeMessages: true });
    expect(h.callsTo(`/guilds/${GUILD}/bans/${ANN.id}`)[0]!.body).toEqual({ delete_message_seconds: 604800 });
    await mod.kick(CHANNEL, ANN.id);
    expect(h.calls.at(-1)!.method).toBe("DELETE");
    const snapshot = await mod.lockChat!(CHANNEL, "all");
    const lock = h.callsTo(`/channels/${CHANNEL}/permissions/${GUILD}`)[0]!;
    expect(BigInt(lock.body.deny) & (1n << 11n)).toBe(1n << 11n); // SEND_MESSAGES
    await mod.unlockChat!(CHANNEL, snapshot);
    expect(h.callsTo(`/channels/${CHANNEL}/permissions/${GUILD}`)[1]!.method).toBe("DELETE");
    await mod.pin(CHANNEL, "m5");
    expect(h.callsTo(`/channels/${CHANNEL}/pins/m5`)[0]!.method).toBe("PUT");
  });

  test("a quarantine role replaces timeouts", async () => {
    const { h, adapter } = setup({ quarantineRoleId: "400000000000000005" });
    await adapter.modPort!.mute(CHANNEL, ANN.id);
    await adapter.modPort!.unmute(CHANNEL, ANN.id);
    const calls = h.callsTo(`/members/${ANN.id}/roles/400000000000000005`);
    expect(calls.map((c) => c.method)).toEqual(["PUT", "DELETE"]);
  });
});

describe("SDK v2.1: files, media, reactions, polls", () => {
  test("OP-32 inbound non-image files and stickers become lazy InboundAttachments (20 MiB cap)", async () => {
    const { h, adapter, sockets } = setup({}, {
      "GET /voice.ogg": () => new Response(new Uint8Array([1, 2, 3])),
    });
    const started = adapter.start(async (e) => void h.events.push(e));
    const ws = await connect(sockets);
    await started;
    ws.receive(JSON.stringify({ op: 0, s: 3, t: "MESSAGE_CREATE", d: {
      id: "m20", flags: 1 << 13, channel_id: CHANNEL, guild_id: GUILD, author: ANN, content: "", timestamp: "2026-01-01T00:00:00.000Z", type: 0,
      attachments: [
        { id: "a1", filename: "voice.ogg", content_type: "audio/ogg", size: 3, url: "https://cdn.discordapp.com/voice.ogg", duration_secs: 2.4 },
        { id: "a2", filename: "big.zip", content_type: "application/zip", size: 30 * 1024 * 1024, url: "https://cdn.discordapp.com/big.zip" },
        { id: "a3", filename: "p.png", content_type: "image/png", size: 3, url: "https://cdn.discordapp.com/p.png" },
      ],
      sticker_items: [{ id: "800000000000000008", name: "wave", format_type: 1 }, { id: "800000000000000009", name: "lottie", format_type: 3 }],
    } }));
    const event = await until(() => h.events.find((e) => e.type === "message"));
    const { attachments, images, text } = event.message;
    expect(text).toBe("[文件 voice.ogg, big.zip, p.png]");
    expect(images).toHaveLength(1);
    expect(attachments.map((a: any) => [a.kind, a.filename, a.mime, a.durationSec])).toEqual([
      ["voice", "voice.ogg", "audio/ogg", 2],
      ["document", "big.zip", "application/zip", undefined],
      ["sticker", "wave.png", "image/png", undefined],
    ]);
    expect(await attachments[0].load()).toEqual(new Uint8Array([1, 2, 3]));
    await expect(attachments[1].load()).rejects.toThrow(/larger than/);
    expect(h.calls.some((c) => c.url.pathname === "/big.zip")).toBe(false);
    await adapter.stop();
  });

  test("sendMedia uploads multipart files; an Ogg voice note becomes a voice message", async () => {
    const { h, adapter } = setup();
    await adapter.port.sendMedia!(CHANNEL, { kind: "photo", bytes: new Uint8Array([1]), filename: "a.png", mime: "image/png", caption: "look" }, { replyTo: "m1", silent: true });
    const photo = h.callsTo(`/channels/${CHANNEL}/messages`)[0]!;
    expect(photo.raw).toBeInstanceOf(FormData);
    const payload = JSON.parse(photo.body.payload_json);
    expect(payload).toMatchObject({ content: "look", attachments: [{ id: 0, filename: "a.png" }], message_reference: { message_id: "m1" } });
    expect(payload.flags & (1 << 12)).toBeTruthy();
    expect(photo.body["files[0]"]).toBe("<file a.png>");

    await adapter.port.sendMedia!(CHANNEL, { kind: "voice", bytes: new Uint8Array([1]), filename: "v.ogg", mime: "audio/ogg", durationSec: 3 });
    const voice = JSON.parse(h.callsTo(`/channels/${CHANNEL}/messages`)[1]!.body.payload_json);
    expect(voice.flags & (1 << 13)).toBeTruthy();
    expect(voice.attachments[0]).toMatchObject({ duration_secs: 3 });
    expect(typeof voice.attachments[0].waveform).toBe("string");
  });

  test("audio labels appear once, fit the content limit and never rename the file", async () => {
    const { h, adapter } = setup();
    const track = { kind: "audio", bytes: new Uint8Array([1]), filename: "music.mp3", performer: "Lyria", title: "Day/Night" } as const;
    for (const caption of ["Day/Night", "Lyria - Day/Night\nLive", "x".repeat(2000)]) {
      await adapter.port.sendMedia!(CHANNEL, { ...track, caption });
    }
    await adapter.port.sendMedia!(CHANNEL, { ...track, title: undefined });
    const uploads = h.callsTo("/messages");
    const payloads = uploads.map((c) => JSON.parse(c.body.payload_json));
    expect(uploads[0]!.body["files[0]"]).toBe("<file music.mp3>");
    expect(payloads[0]).toMatchObject({ attachments: [{ filename: "music.mp3" }], allowed_mentions: { parse: [] } });
    expect(payloads.map((p) => p.content)).toEqual([
      "Lyria - Day/Night", "Lyria - Day/Night\nLive", "Lyria - Day/Night\n".padEnd(2000, "x"), "Lyria",
    ]);
  });

  test("video labels stay in message content and filenames agree across multipart and JSON", async () => {
    const { h, adapter } = setup();
    await adapter.port.sendMedia!(CHANNEL, {
      kind: "video", bytes: new Uint8Array([1]), filename: '../folder\\clip"\r\n\u202e.mp4',
      title: 'Day\r\n"Night" @everyone', performer: "Ignored", caption: "x".repeat(1978) + "😀",
    });
    const call = h.callsTo("/messages")[0]!;
    expect(call.body["files[0]"]).toBe("<file clip.mp4>");
    const payload = JSON.parse(call.body.payload_json);
    expect(payload.attachments).toEqual([{ id: 0, filename: "clip.mp4" }]);
    expect(payload.allowed_mentions).toEqual({ parse: [] });
    expect(payload.content.startsWith('Day"Night" @everyone\n')).toBe(true);
    expect(payload.content.length).toBe(2000);
    expect(payload.content.isWellFormed()).toBe(true);
  });

  test("sendChatAction shows typing in the thread for all six activities", async () => {
    const { h, adapter } = setup();
    for (const action of ["typing", "upload_photo", "upload_audio", "upload_video", "record_voice", "upload_document"] as const) {
      await adapter.port.sendChatAction!(CHANNEL, action, THREAD);
    }
    expect(h.callsTo(`/channels/${THREAD}/typing`).map((c) => c.method)).toEqual(Array(6).fill("POST"));
  });

  test("sendChatAction ignores unknown activities and swallows Discord errors", async () => {
    const { h, adapter } = setup({}, {
      [`POST /channels/${CHANNEL}/typing`]: () => new Response("Forbidden", { status: 403 }),
    });
    await adapter.port.sendChatAction!(CHANNEL, "toString" as never);
    expect(h.calls).toHaveLength(0);
    await adapter.port.sendChatAction!(CHANNEL, "upload_audio");
    expect(h.callsTo(`/channels/${CHANNEL}/typing`)).toHaveLength(1);
  });

  test("a refused voice message falls back to a plain file", async () => {
    let first = true;
    const { h, adapter } = setup({}, {
      [`POST /channels/${CHANNEL}/messages`]: () => {
        if (first) {
          first = false;
          return new Response(JSON.stringify({ code: 50161, message: "bad voice" }), { status: 400 });
        }
        return { id: "500000000000000099", channel_id: CHANNEL };
      },
    });
    expect(await adapter.port.sendMedia!(CHANNEL, { kind: "voice", bytes: new Uint8Array([1]), filename: "v.ogg" })).toBe("500000000000000099");
    const second = JSON.parse(h.callsTo(`/channels/${CHANNEL}/messages`)[1]!.body.payload_json);
    expect(second.flags & (1 << 13)).toBe(0);
  });

  test("react replaces the bot's reaction and removes it with null", async () => {
    const { h, adapter } = setup({}, {
      [`GET /channels/${CHANNEL}/messages/m9`]: () => ({ id: "m9", reactions: [{ me: true, emoji: { id: null, name: "🔥" } }, { me: false, emoji: { id: null, name: "😀" } }] }),
    });
    await adapter.port.react!(CHANNEL, "m5", "👍");
    await adapter.port.react!(CHANNEL, "m5", "<:party:123456789012345678>");
    await adapter.port.react!(CHANNEL, "m5", null);
    const calls = h.calls.filter((c) => c.url.pathname.includes("/reactions/")).map((c) => `${c.method} ${decodeURIComponent(c.url.pathname.split("/reactions/")[1]!)}`);
    expect(calls).toEqual(["PUT 👍/@me", "DELETE 👍/@me", "PUT party:123456789012345678/@me", "DELETE party:123456789012345678/@me"]);
    // Unknown previous reaction: the bot's own reactions are read from the message.
    await adapter.port.react!(CHANNEL, "m9", null);
    expect(decodeURIComponent(h.calls.at(-1)!.url.pathname)).toEndWith("/messages/m9/reactions/🔥/@me");
  });

  test("native polls: duration in hours, multiselect, expire; no quiz or anonymous polls", async () => {
    const { h, adapter } = setup();
    const id = await adapter.port.sendPoll!(CHANNEL, { question: "Lunch?", options: ["Rice", "Noodles"], allowsMultipleAnswers: true, openPeriodSec: 5400 });
    const body = h.callsTo(`/channels/${CHANNEL}/messages`)[0]!.body;
    expect(body.poll).toEqual({ question: { text: "Lunch?" }, answers: [{ poll_media: { text: "Rice" } }, { poll_media: { text: "Noodles" } }], duration: 2, allow_multiselect: true, layout_type: 1 });
    await adapter.port.stopPoll!(CHANNEL, id);
    expect(h.callsTo(`/channels/${CHANNEL}/polls/${id}/expire`)[0]!.method).toBe("POST");
    await expect(adapter.port.sendPoll!(CHANNEL, { question: "Q", options: ["a", "b"], type: "quiz", correctOptionIndex: 0 })).rejects.toThrow(/quiz/);
    await expect(adapter.port.sendPoll!(CHANNEL, { question: "Q", options: ["a", "b"], isAnonymous: true })).rejects.toThrow(/anonymous/);
    await expect(adapter.port.sendPoll!(CHANNEL, { question: "Q", options: Array.from({ length: 11 }, (_, i) => `o${i}`) })).rejects.toThrow(/1–10/);
  });
});

describe("native tools", () => {
  const ROLE_PLAIN = "400000000000000011";
  const ROLE_ADMIN = "400000000000000012";
  const guild = { id: GUILD, name: "Lab", owner_id: "1", roles: [
    { id: GUILD, name: "@everyone", permissions: "0" },
    { id: ROLE_PLAIN, name: "Helper", permissions: "0" },
    { id: ROLE_ADMIN, name: "Staff", permissions: String(1n << 3n) },
    { id: "400000000000000013", name: "Bot", permissions: "0", managed: true },
  ] };

  function toolCtx(over: { chatId?: string; type?: string; instanceId?: string; isOwner?: boolean; turn?: Record<string, string> } = {}) {
    return {
      caller: { id: ANN.id, name: "Ann", isOwner: over.isOwner ?? false, capabilities: ["chat", "mod"] },
      chat: { scopeKey: `inst1:${over.type ?? "chat"}:${over.chatId ?? CHANNEL}`, type: over.type ?? "chat", instanceId: over.instanceId ?? "inst1", chatId: over.chatId ?? CHANNEL, title: "G" },
      isOwnerDm: false,
      ...(over.turn ? { turn: over.turn } : {}),
      signal: new AbortController().signal,
      storage: {} as any,
      http: {} as any,
    } as any;
  }

  function tools(answers: Record<string, Answer> = {}) {
    const { h, adapter } = setup({}, { [`GET /guilds/${GUILD}`]: () => guild, ...answers });
    const byName = new Map((adapter.tools ?? []).map((t) => [t.name, t]));
    const run = (name: string, args: unknown, c = toolCtx()) => {
      const tool = byName.get(name)!;
      return tool.execute(tool.schema.parse(args) as never, c);
    };
    return { h, byName, run };
  }

  test("the instance declares exactly the tools listed in plugin.json and definePlugin", async () => {
    const manifest = await Bun.file(new URL("../plugins/channel-discord/plugin.json", import.meta.url)).json();
    const plugin = (await import("../plugins/channel-discord/src/index.ts")).default as any;
    const { byName } = tools();
    expect([...byName.keys()].sort()).toEqual(manifest.permissions.tools);
    expect([...plugin.permissions.tools].sort()).toEqual(manifest.permissions.tools);
    expect(byName.get("discord_manage_thread")).toMatchObject({ anyOf: ["mod"], scopes: ["chat"] });
    expect(byName.get("discord_manage_role")).toMatchObject({ anyOf: ["mod"], scopes: ["chat"] });
    expect(byName.get("discord_send_embed")).toMatchObject({ anyOf: ["chat"], scopes: ["chat", "dm"] });
  });

  test("discord_manage_thread creates, renames and archives threads of the current channel only", async () => {
    const { h, run } = tools({
      [`POST /channels/${CHANNEL}/threads`]: (call) => ({ id: "200000000000000010", type: 11, parent_id: CHANNEL, name: call.body.name }),
      [`POST /channels/${CHANNEL}/messages/500000000000000001/threads`]: () => ({ id: "200000000000000011", type: 11, parent_id: CHANNEL, name: "from msg" }),
      "GET /channels/200000000000000020": () => ({ id: "200000000000000020", type: 11, guild_id: GUILD, parent_id: "200000000000000099", name: "elsewhere" }),
    });
    expect(await run("discord_manage_thread", { action: "create", name: "Plans", auto_archive_minutes: 1440 })).toMatchObject({ ok: true, threadId: "200000000000000010" });
    expect(h.callsTo(`/channels/${CHANNEL}/threads`)[0]!.body).toEqual({ name: "Plans", auto_archive_duration: 1440, type: 11 });
    await run("discord_manage_thread", { action: "create", name: "from msg", message_id: "500000000000000001" });
    expect(h.callsTo("/messages/500000000000000001/threads")).toHaveLength(1);

    await run("discord_manage_thread", { action: "rename", name: "Renamed" }, toolCtx({ turn: { threadId: THREAD } }));
    expect(h.calls.at(-1)).toMatchObject({ method: "PATCH", body: { name: "Renamed" } });
    await run("discord_manage_thread", { action: "archive", thread_id: THREAD, lock: true });
    expect(h.calls.at(-1)!.body).toEqual({ archived: true, locked: true });
    await expect(run("discord_manage_thread", { action: "archive", thread_id: "200000000000000020" })).rejects.toThrow(/current channel/);
    await expect(run("discord_manage_thread", { action: "archive" })).rejects.toThrow(/thread_id/);
    await expect(run("discord_manage_thread", { action: "archive", thread_id: THREAD }, toolCtx({ instanceId: "other" }))).rejects.toThrow(/it belongs to/);
  });

  test("discord_manage_thread opens a forum post with a first message", async () => {
    const FORUM = "200000000000000030";
    const { h, run } = tools({
      [`GET /channels/${FORUM}`]: () => ({ id: FORUM, type: 15, guild_id: GUILD, name: "ideas" }),
      [`POST /channels/${FORUM}/threads`]: () => ({ id: "200000000000000031", type: 11, parent_id: FORUM, name: "Idea" }),
    });
    const result = await run("discord_manage_thread", { action: "create", name: "Idea", initial_message: "Details" }, toolCtx({ chatId: FORUM }));
    expect(result).toBeInstanceOf(ChannelToolResult);
    expect(result).toMatchObject({ data: { ok: true, threadId: "200000000000000031" }, post: { kind: "text", certainty: "sent", targetScopeKey: `inst1:chat:${FORUM}` } });
    expect(h.callsTo(`/channels/${FORUM}/threads`)[0]!.body.message).toEqual({ content: "Details", allowed_mentions: { parse: [] } });
  });

  test("a forum post may have arrived despite a gateway error", async () => {
    const { h, run } = tools({
      [`GET /channels/${CHANNEL}`]: () => ({ id: CHANNEL, type: 15, guild_id: GUILD }),
      [`POST /channels/${CHANNEL}/threads`]: () => new Response(null, { status: 502 }),
    });
    const result = await run("discord_manage_thread", { action: "create", name: "Idea" });
    expect(result).toMatchObject({ data: { ok: false, uncertain: true }, post: { kind: "text", certainty: "uncertain" } });
    expect(h.callsTo(`/channels/${CHANNEL}/threads`)).toHaveLength(1);
  });

  test("discord_manage_role adds and removes roles; privileged roles need an owner", async () => {
    const { h, run } = tools();
    expect(await run("discord_manage_role", { action: "add", role: "Helper" }, toolCtx({ turn: { replyToUserId: ANN.id } }))).toMatchObject({ ok: true, roleId: ROLE_PLAIN });
    expect(h.callsTo(`/guilds/${GUILD}/members/${ANN.id}/roles/${ROLE_PLAIN}`)[0]!.method).toBe("PUT");
    await run("discord_manage_role", { action: "remove", role: `<@&${ROLE_PLAIN}>`, user_id: ANN.id });
    expect(h.callsTo(`/roles/${ROLE_PLAIN}`)[1]!.method).toBe("DELETE");
    await expect(run("discord_manage_role", { action: "add", role: "Staff", user_id: ANN.id })).rejects.toThrow(/bot owner/);
    await run("discord_manage_role", { action: "add", role: ROLE_ADMIN, user_id: ANN.id }, toolCtx({ isOwner: true }));
    expect(h.callsTo(`/roles/${ROLE_ADMIN}`)).toHaveLength(1);
    await expect(run("discord_manage_role", { action: "add", role: "Bot", user_id: ANN.id })).rejects.toThrow(/integration/);
    await expect(run("discord_manage_role", { action: "add", role: GUILD, user_id: ANN.id })).rejects.toThrow(/everyone/);
    await expect(run("discord_manage_role", { action: "add", role: "Nope", user_id: ANN.id })).rejects.toThrow(/no role/);
    await expect(run("discord_manage_role", { action: "add", role: "Helper" })).rejects.toThrow(/user_id/);
  });

  test("discord_send_embed posts an embed into the current channel, thread or DM", async () => {
    const { h, run } = tools();
    const result = await run("discord_send_embed", {
      title: "Release", description: "**v2**", color: "#5865F2", url: "https://example.com", fields: [{ name: "A", value: "1", inline: true }], footer: "tgseek",
    }, toolCtx({ turn: { threadId: THREAD } }));
    expect(result).toBeInstanceOf(ChannelToolResult);
    expect(result).toMatchObject({ data: { ok: true, messageId: "500000000000000001" }, post: { kind: "text", certainty: "sent", targetScopeKey: `inst1:chat:${CHANNEL}` } });
    const body = h.callsTo(`/channels/${THREAD}/messages`)[0]!.body;
    expect(body.embeds[0]).toEqual({ title: "Release", description: "**v2**", url: "https://example.com", color: 0x5865f2, fields: [{ name: "A", value: "1", inline: true }], footer: { text: "tgseek" } });
    expect(body.allowed_mentions).toEqual({ parse: [] });
    const dm = await run("discord_send_embed", { description: "hi" }, toolCtx({ chatId: ANN.id, type: "dm" }));
    expect(dm).toMatchObject({ post: { targetScopeKey: `inst1:dm:${ANN.id}` } });
    expect(h.callsTo("/users/@me/channels")).toHaveLength(1);
    await expect(run("discord_send_embed", { footer: "only" })).rejects.toThrow(/at least/);
    await expect(run("discord_send_embed", { title: "x", color: "blue" })).rejects.toThrow(/RRGGBB/);
  });

  test("embed receipts follow the resolved Discord channel or thread parent on the same instance", async () => {
    const other = "200000000000000099";
    const { run } = tools({
      [`GET /channels/${THREAD}`]: () => ({ id: THREAD, type: 11, parent_id: other, guild_id: GUILD }),
      [`GET /channels/${other}`]: () => ({ id: other, type: 0, guild_id: GUILD }),
    });
    for (const threadId of [THREAD, other]) {
      const result = await run("discord_send_embed", { title: "hi" }, toolCtx({ turn: { threadId } }));
      expect(result).toMatchObject({ post: { targetScopeKey: `inst1:chat:${other}`, kind: "text", certainty: "sent" } });
    }
  });

  test("ambiguous embed sends return a single uncertain receipt without retrying", async () => {
    for (const answer of [
      () => { throw new DOMException("timeout", "AbortError"); },
      () => new Response("unavailable", { status: 503 }),
      () => new Response("truncated"),
    ]) {
      const { h, run } = tools({ [`POST /channels/${CHANNEL}/messages`]: answer });
      const result = await run("discord_send_embed", { title: "hi" });
      expect(result).toBeInstanceOf(ChannelToolResult);
      expect(result).toMatchObject({
        data: { ok: false, uncertain: true, error: expect.any(String) },
        post: { targetScopeKey: `inst1:chat:${CHANNEL}`, kind: "text", certainty: "uncertain" },
      });
      expect(h.callsTo(`/channels/${CHANNEL}/messages`)).toHaveLength(1);
    }
  });

  test("Discord refusals and failures before posting still throw", async () => {
    const { run } = tools({ [`POST /channels/${CHANNEL}/messages`]: () => Response.json({ message: "Forbidden" }, { status: 403 }) });
    await expect(run("discord_send_embed", { title: "hi" })).rejects.toThrow(PluginToolError);
    const interrupted = tools({ [`POST /channels/${CHANNEL}/messages`]: () => {
      const response = new Response(null, { status: 403 });
      response.text = async () => { throw new Error("body interrupted"); };
      return response;
    } });
    await expect(interrupted.run("discord_send_embed", { title: "hi" })).rejects.toThrow(/403/);
    const lookup = tools({ [`GET /channels/${CHANNEL}`]: () => new Response(null, { status: 502 }) });
    await expect(lookup.run("discord_send_embed", { title: "hi" })).rejects.toThrow(PluginToolError);
    expect(lookup.h.callsTo(`/channels/${CHANNEL}/messages`)).toHaveLength(0);
  });
});

describe("a command after a mention (textAfterMention)", () => {
  test("is what follows Discord's own mention of the bot at the start", () => {
    expect(discordAfterMention("<@4242> /stop", "4242")).toBe("/stop");
    expect(discordAfterMention("<@!4242>   /forget me", "4242")).toBe("/forget me");
    expect(discordAfterMention("<@4242>", "4242")).toBe("");
    for (const content of ["<@9999> /stop", "hey <@4242> /stop", "@Seek /stop", "<@&4242> /stop", "<#4242> /stop", "", undefined]) {
      expect(discordAfterMention(content, "4242")).toBeUndefined();
    }
    expect(discordAfterMention("<@4242> /stop", undefined)).toBeUndefined();
  });
});

test.each(previewCases)("OP-49 a final DM reply adopts the %s frame", async (_name, frame, answer) => {
  const { h, adapter } = setup();
  await adapter.streamPort!.sendDraft(ANN.id, 1, { text: frame, format: "markdown" });
  expect(await adapter.port.send(ANN.id, { text: answer, format: "markdown" }, { replyTo: "m1" })).toBe("500000000000000001");
  expect(h.callsTo("/channels/700000000000000007/messages")).toHaveLength(1);
  expect(h.callsTo("/messages/500000000000000001")[0]!.method).toBe("PATCH");
  await adapter.stop();
});

test("OP-49 a notification leaves the DM preview available for the reply", async () => {
  const { adapter } = setup();
  const msg = { text: "draft", format: "plain" as const };
  await adapter.streamPort!.sendDraft(ANN.id, 1, msg);
  const notice = await adapter.port.send(ANN.id, { ...msg, text: "Scheduled alert: meeting" });
  expect(notice).not.toBe("500000000000000001");
  expect(await adapter.port.send(ANN.id, msg, { replyTo: "m1" })).toBe("500000000000000001");
  await adapter.stop();
});

test("OP-15 role-only moderators can remove quarantine without timeout permission", async () => {
  const denied = { "PATCH /guilds/.*/members/.*": () => Response.json({ code: 50013, message: "Missing Permissions" }, { status: 403 }) };
  const { h, adapter } = setup({ quarantineRoleId: "400000000000000005" }, denied);
  await adapter.modPort!.unmute(CHANNEL, ANN.id);
  expect(h.calls.filter(c => c.url.pathname.includes("/members/")).map(c => c.method)).toEqual(["DELETE", "PATCH"]);
  await expect(setup({}, denied).adapter.modPort!.unmute(CHANNEL, ANN.id)).rejects.toThrow();
});

test("OP-15 timed mute uses native timeout despite configured role", async () => {
  const { h, adapter } = setup({ quarantineRoleId: "400000000000000005" });
  const end = Date.now() + 60_000;
  await adapter.modPort!.mute(CHANNEL, ANN.id, end);
  await adapter.modPort!.unmute(CHANNEL, ANN.id);
  expect(h.callsTo("/members/" + ANN.id).map(c => c.body.communication_disabled_until)).toEqual([new Date(end).toISOString(), null]);
  await expect(adapter.modPort!.mute(CHANNEL, ANN.id, Date.now() + 30 * 86400000)).rejects.toThrow();
});

test("OP-31 fatal disconnect clears running status and reports a problem", async () => {
  const { h, adapter, sockets } = setup();
  const start = adapter.start(() => {});
  const ws = await connect(sockets);
  await start;
  ws.close(4014);
  await until(() => h.statuses.some(s => s.state === "error"));
  expect(adapter.isRunning!()).toBe(false);
  expect(h.statuses.at(-1)?.problems).toMatchObject([{ code: "gateway_fatal", message: expect.stringContaining("intents") }]);
});

test("OP-33 DM channel resolves to its peer", async () => {
  const { adapter } = setup({}, { ["GET /channels/" + CHANNEL]: () => ({ id: CHANNEL, type: 1, recipients: [ANN] }) });
  expect(await adapter.port.directory!.lookupChat!(CHANNEL)).toMatchObject({ chatId: ANN.id, chatType: "private" });
});

test("OP-34 incomplete guild member scan fails", async () => {
  const { adapter } = setup({}, { ["GET /guilds/" + GUILD + "/members"]: () => Array(1000).fill({ user: ANN, roles: [] }) });
  await expect(adapter.port.directory!.listAdministrators!(CHANNEL)).rejects.toThrow();
});

test("OP-31 reconnect requires HELLO and READY within a deadline", async () => {
  const { adapter, sockets } = setup();
  const start = adapter.start(() => {});
  const ws = await connect(sockets);
  await start;
  vi.useFakeTimers();
  try {
    ws.close(4000);
    await tick();
    vi.advanceTimersByTime(3000);
    await tick();
    const next = sockets[1]!;
    next.open();
    await tick();
    vi.advanceTimersByTime(60_000);
    expect(next.readyState).toBe(3);
  } finally { vi.useRealTimers(); await adapter.stop(); }
});

test("OP-49 an exact draftId adopts the DM preview even when the final text shares no prefix", async () => {
  const { h, adapter } = setup();
  await adapter.streamPort!.sendDraft(ANN.id, 7, { text: "Thinking…", format: "markdown" });
  expect(await adapter.port.send(ANN.id, { text: "Done: result", format: "markdown" }, { replyTo: "m1", draftId: 7 })).toBe("500000000000000001");
  expect(h.callsTo("/channels/700000000000000007/messages")).toHaveLength(1);
  expect(h.callsTo("/messages/500000000000000001")[0]!.method).toBe("PATCH");
  expect(h.calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
  await adapter.stop();
});

test("OP-49 another draftId leaves the active DM preview alone and posts a new message", async () => {
  const { h, adapter } = setup();
  await adapter.streamPort!.sendDraft(ANN.id, 7, { text: "draft", format: "markdown" });
  const other = await adapter.port.send(ANN.id, { text: "draft final", format: "markdown" }, { replyTo: "m1", draftId: 8 });
  expect(other).not.toBe("500000000000000001");
  expect(h.calls.filter((c) => c.method === "PATCH" || c.method === "DELETE")).toHaveLength(0);
  expect(await adapter.port.send(ANN.id, { text: "Real answer", format: "markdown" }, { replyTo: "m1", draftId: 7 })).toBe("500000000000000001");
  expect(h.callsTo("/messages/500000000000000001")[0]!.method).toBe("PATCH");
  await adapter.stop();
});

test("OP-49 a draftId that never had a preview sends a normal message", async () => {
  const { h, adapter } = setup();
  const id = await adapter.port.send(ANN.id, { text: "answer", format: "markdown" }, { replyTo: "m1", draftId: 9 });
  expect(id).toBeTruthy();
  expect(h.callsTo("/channels/700000000000000007/messages").filter((c) => c.method === "POST")).toHaveLength(1);
  expect(h.calls.filter((c) => c.method === "PATCH" || c.method === "DELETE")).toHaveLength(0);
  await adapter.stop();
});
