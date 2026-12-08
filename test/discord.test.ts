import { afterEach, describe, expect, test } from "bun:test";
import { FakeSocket, harness, until, type Harness, type RecordedCall } from "./harness.ts";
import { createDiscordInstance, DiscordConfig, verifyInteraction, type DiscordModeration } from "../plugins/channel-discord/src/index.ts";
import { toHex } from "../lib/common.ts";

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
    const sig = await sign("1700000000", body);
    expect(await verifyInteraction(publicKey, sig, "1700000000", new TextEncoder().encode(body))).toBe(true);
    expect(await verifyInteraction(publicKey, sig, "1700000001", new TextEncoder().encode(body))).toBe(false);
    expect(await verifyInteraction(other.publicKey, sig, "1700000000", new TextEncoder().encode(body))).toBe(false);
    expect(await verifyInteraction(publicKey, "zz", "1700000000", new TextEncoder().encode(body))).toBe(false);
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

    await adapter.interactionPort!.answerAction("i1", "已通过");
    const follow = h.callsTo("/webhooks/app1/itok")[0]!;
    expect(follow.body).toEqual({ content: "已通过", flags: 64 });
    expect(follow.headers.get("authorization")).toBeNull();
  });

  test("without a public key the endpoint is closed", async () => {
    const { adapter } = setup();
    expect((await adapter.handleWebhook!(new Request("https://x", { method: "POST", body: "{}" }))).status).toBe(404);
  });
});

describe("gateway", () => {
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
});

describe("outbound", () => {
  test("send: reply, buttons (url + custom_id alias), silent", async () => {
    const { h, adapter } = setup();
    const long = `act:${"z".repeat(120)}`;
    await adapter.port.send(CHANNEL, { text: "**hi**", format: "markdown" }, {
      replyTo: "m1", silent: true, buttons: [[{ text: "Yes", data: "vf:a:b:1" }, { text: "Long", data: long }, { text: "Web", url: "https://example.com" }]],
    });
    const body = h.callsTo(`/channels/${CHANNEL}/messages`)[0]!.body;
    expect(body.content).toBe("**hi**");
    expect(body.message_reference).toEqual({ message_id: "m1", fail_if_not_exists: false });
    expect(body.flags & (1 << 12)).toBeTruthy();
    const buttons = body.components[0].components;
    expect(buttons[0]).toMatchObject({ type: 2, custom_id: "vf:a:b:1" });
    expect(buttons[1].custom_id.length).toBeLessThanOrEqual(100);
    expect(buttons[1].custom_id).toMatch(/^x:/);
    expect(buttons[2]).toMatchObject({ style: 5, url: "https://example.com" });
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
