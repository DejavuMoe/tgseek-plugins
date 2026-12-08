import { afterEach, describe, expect, test } from "bun:test";
import { FakeSocket, harness, until, type Harness, type RecordedCall } from "./harness.ts";
import { createSlackInstance, decodeSlackText, SlackConfig, verifySlackSignature, type SlackModeration } from "../plugins/channel-slack/src/index.ts";
import { hmacHex } from "../lib/common.ts";
import { toSlackMrkdwn } from "../lib/markdown.ts";

const SIGNING = "8f742231b10e8888abcd99yyyzzz85a5";

let active: Harness<unknown>[] = [];
afterEach(() => {
  for (const h of active) h.abort();
  active = [];
});

type Answer = (body: any, call: RecordedCall) => unknown;

function setup(config: Partial<SlackConfig> = {}, answers: Record<string, Answer> = {}) {
  const parsed = SlackConfig.parse({ botTokenSecret: "bot", appTokenSecret: "app", ...config });
  const sockets: FakeSocket[] = [];
  let ts = 1000;
  const h = harness(parsed, {
    platform: "slack",
    secrets: { bot: "xoxb-bot", app: "xapp-app", sign: SIGNING },
    route(call) {
      expect(call.url.host).toBe("slack.com");
      const method = call.url.pathname.replace("/api/", "");
      const answer = answers[method];
      if (answer) return answer(call.body, call);
      switch (method) {
        case "auth.test": return { ok: true, user_id: "UBOT", bot_id: "B1", user: "seek", team: "Lab" };
        case "apps.connections.open":
          expect(call.headers.get("authorization")).toBe("Bearer xapp-app");
          return { ok: true, url: "wss://wss-primary.slack.com/link/?ticket=1" };
        case "users.info": return { ok: true, user: { id: call.body.user, name: "ann", real_name: "Ann", profile: { display_name: "Ann" } } };
        case "conversations.info": return { ok: true, channel: { id: call.body.channel, name: "general" } };
        case "conversations.open": return { ok: true, channel: { id: "D123" } };
        case "chat.postMessage": return { ok: true, ts: `${++ts}.0001`, channel: call.body.channel };
        default: return { ok: true };
      }
    },
  });
  active.push(h as Harness<unknown>);
  const adapter = createSlackInstance(h.ctx, {
    connect: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  return { h, adapter, sockets, methods: () => h.calls.map((c) => c.url.pathname.replace("/api/", "")) };
}

async function signed(body: string, contentType = "application/json", { secret = SIGNING, age = 0 } = {}): Promise<Request> {
  const ts = String(Math.floor(Date.now() / 1000) - age);
  const sig = `v0=${await hmacHex("SHA-256", secret, `v0:${ts}:${body}`)}`;
  return new Request("https://x/webhooks/channel/inst1", {
    method: "POST", body, headers: { "x-slack-request-timestamp": ts, "x-slack-signature": sig, "content-type": contentType },
  });
}

const messageEvent = (event: Record<string, unknown>, id = "Ev1") => ({ type: "event_callback", event_id: id, event: { type: "message", ...event } });

describe("request signatures (HMAC-SHA256)", () => {
  test("Slack's documented example verifies", async () => {
    // https://api.slack.com/authentication/verifying-requests-from-slack
    const body = "token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c";
    const sig = "v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503";
    expect(await verifySlackSignature(SIGNING, "1531420618", body, sig, 1531420618)).toBe(true);
    expect(await verifySlackSignature(SIGNING, "1531420618", `${body}x`, sig, 1531420618)).toBe(false);
    // Outside the five-minute replay window.
    expect(await verifySlackSignature(SIGNING, "1531420618", body, sig, 1531420618 + 301)).toBe(false);
  });

  test("events endpoint: url_verification, forged and stale requests", async () => {
    const { adapter } = setup({ mode: "events", signingSecret: "sign" });
    const challenge = JSON.stringify({ type: "url_verification", challenge: "abc" });
    expect(await (await adapter.handleWebhook!(await signed(challenge))).json()).toEqual({ challenge: "abc" });
    expect((await adapter.handleWebhook!(await signed(challenge, "application/json", { secret: "wrong" }))).status).toBe(401);
    expect((await adapter.handleWebhook!(await signed(challenge, "application/json", { age: 600 }))).status).toBe(401);
  });
});

describe("events and interactivity webhook", () => {
  test("messages, threads, mentions, files and dedup of app_mention", async () => {
    const { h, adapter } = setup({ mode: "events", signingSecret: "sign" });
    await adapter.start(async (e) => void h.events.push(e));
    const msg = { channel: "C1", user: "U1", ts: "1700000000.000100", thread_ts: "1699999999.000001", text: "hi <@UBOT> see <https://a.b|link> &amp; more" };
    await adapter.handleWebhook!(await signed(JSON.stringify(messageEvent(msg))));
    await adapter.handleWebhook!(await signed(JSON.stringify({ type: "event_callback", event_id: "Ev2", event: { ...msg, type: "app_mention" } })));
    await adapter.handleWebhook!(await signed(JSON.stringify(messageEvent({
      channel: "D9", channel_type: "im", user: "U1", ts: "1700000001.000100", text: "",
      files: [{ id: "F1", name: "a.png", mimetype: "image/png", url_private_download: "https://files.slack.com/a.png" }], subtype: "file_share",
    }, "Ev3"))));
    await adapter.handleWebhook!(await signed(JSON.stringify(messageEvent({ channel: "C1", bot_id: "B9", ts: "1.2", text: "bot" }, "Ev4"))));
    await until(() => h.events.length >= 2);
    await Bun.sleep(20);
    expect(h.events).toHaveLength(2);
    const [group, dm] = h.events;
    expect(group.message).toMatchObject({
      chatId: "C1", chatType: "group", chatTitle: "#general", threadId: "1699999999.000001", messageId: "1700000000.000100",
      text: "hi @seek see link (https://a.b) & more", mentionsSelf: true, sender: { id: "U1", name: "Ann" },
    });
    expect(dm.message).toMatchObject({ chatId: "U1", chatType: "private", text: "[图片]", kind: "media" });
    expect(dm.message.images).toHaveLength(1);
  });

  test("Block Kit button press via the interactivity URL, answered ephemerally", async () => {
    const { h, adapter } = setup({ mode: "events", signingSecret: "sign" });
    await adapter.start(async (e) => void h.events.push(e));
    const payload = {
      type: "block_actions", trigger_id: "trig1", user: { id: "U1", username: "ann", name: "ann" },
      channel: { id: "C1" }, container: { message_ts: "1.5", channel_id: "C1", thread_ts: "1.1" }, actions: [{ action_id: "tgseek_0_0", value: "vf:C1:U1:2" }],
    };
    const res = await adapter.handleWebhook!(await signed(`payload=${encodeURIComponent(JSON.stringify(payload))}`, "application/x-www-form-urlencoded"));
    expect(res.status).toBe(200);
    const event = await until(() => h.events[0]);
    expect(event).toMatchObject({ type: "action", action: { actionId: "trig1", data: "vf:C1:U1:2", chatId: "C1", messageId: "1.5" } });
    await adapter.interactionPort!.answerAction("trig1", "通过 <ok>");
    expect(h.callsTo("chat.postEphemeral")[0]!.body).toMatchObject({ channel: "C1", user: "U1", text: "通过 &lt;ok&gt;", thread_ts: "1.1" });
  });

  test("member_joined_channel → join event; a banned member is removed again", async () => {
    const { h, adapter } = setup({ mode: "events", signingSecret: "sign" });
    await adapter.start(async (e) => void h.events.push(e));
    await adapter.handleWebhook!(await signed(JSON.stringify({ type: "event_callback", event_id: "J1", event: { type: "member_joined_channel", channel: "C1", user: "U2", inviter: "U1" } })));
    const join = await until(() => h.events[0]);
    expect(join).toMatchObject({ type: "member", event: { kind: "joined", chatId: "C1", user: { id: "U2" }, actor: { id: "U1" } } });
    await adapter.modPort!.ban("C1", "U3");
    await adapter.handleWebhook!(await signed(JSON.stringify({ type: "event_callback", event_id: "J2", event: { type: "member_joined_channel", channel: "C1", user: "U3" } })));
    await until(() => h.callsTo("conversations.kick").length === 2);
    expect(h.events).toHaveLength(1);
  });
});

describe("Socket Mode", () => {
  test("connects with the app token, acks envelopes and delivers events", async () => {
    const { h, adapter, sockets } = setup();
    const started = adapter.start(async (e) => void h.events.push(e));
    const ws = await until(() => sockets[0]);
    expect(ws.url).toBe("wss://wss-primary.slack.com/link/?ticket=1");
    ws.open();
    await started;
    ws.receive(JSON.stringify({ type: "hello" }));
    ws.receive(JSON.stringify({ type: "events_api", envelope_id: "env1", payload: messageEvent({ channel: "C1", user: "U1", ts: "5.1", text: "socket" }, "S1") }));
    ws.receive(JSON.stringify({ type: "interactive", envelope_id: "env2", payload: { type: "block_actions", trigger_id: "t9", user: { id: "U1" }, channel: { id: "C1" }, actions: [{ value: "act:x" }] } }));
    await until(() => h.events.length === 2);
    expect(ws.sentJson()).toEqual([{ envelope_id: "env1" }, { envelope_id: "env2" }]);
    expect(h.events.map((e) => e.type).sort()).toEqual(["action", "message"]);
    await adapter.stop();
  });

  test("a webhook request to a Socket Mode instance is refused", async () => {
    const { adapter } = setup();
    expect((await adapter.handleWebhook!(new Request("https://x", { method: "POST", body: "{}" }))).status).toBe(404);
  });
});

describe("outbound", () => {
  test("mrkdwn conversion, Block Kit buttons, threads and DMs", async () => {
    const { h, adapter } = setup();
    await adapter.port.send("C1", { text: "**bold** [docs](https://d.io) a<b", format: "markdown" }, {
      threadId: "1.1", buttons: [[{ text: "Yes", data: "vf:C1:U1:1" }, { text: "Docs", url: "https://d.io" }]],
    });
    const post = h.callsTo("chat.postMessage")[0]!.body;
    expect(post.text).toBe("*bold* <https://d.io|docs> a&lt;b");
    expect(post.thread_ts).toBe("1.1");
    const blocks = JSON.parse(post.blocks);
    expect(blocks[1].elements[0]).toMatchObject({ type: "button", value: "vf:C1:U1:1" });
    expect(blocks[1].elements[1]).toMatchObject({ type: "button", url: "https://d.io" });
    await adapter.port.send("U77", { text: "dm", format: "plain" });
    expect(h.callsTo("conversations.open")[0]!.body.users).toBe("U77");
    expect(h.callsTo("chat.postMessage")[1]!.body.channel).toBe("D123");
  });

  test("streaming preview via chat.update and adoption by the final message", async () => {
    const { h, adapter } = setup();
    await adapter.streamPort!.sendDraft("C1", 1, { text: "draft", format: "markdown" });
    const ts = h.callsTo("chat.postMessage")[0]!;
    expect(ts.body.text).toBe("draft ▌");
    const id = await adapter.port.send("C1", { text: "final", format: "markdown" });
    expect(id).toBe("1001.0001");
    expect(h.callsTo("chat.update")[0]!.body).toMatchObject({ ts: "1001.0001", text: "final" });
    expect(h.callsTo("chat.postMessage")).toHaveLength(1);
  });

  test("helpers", () => {
    expect(decodeSlackText("<@U1> in <#C1|general> <!here>", () => "Ann")).toBe("@Ann in #general @here");
    expect(toSlackMrkdwn("~~old~~ `**code**`")).toBe("~old~ `**code**`");
  });
});

describe("moderation", () => {
  test("soft mute hides messages until unmuted; kick and pins", async () => {
    const { h, adapter } = setup({ mode: "events", signingSecret: "sign" });
    await adapter.start(async (e) => void h.events.push(e));
    const mod = adapter.modPort as SlackModeration;
    await mod.mute("C1", "U1");
    await adapter.handleWebhook!(await signed(JSON.stringify(messageEvent({ channel: "C1", user: "U1", ts: "9.1", text: "spam" }, "M1"))));
    await Bun.sleep(20);
    expect(h.events).toHaveLength(0);
    await mod.unmute("C1", "U1");
    await adapter.handleWebhook!(await signed(JSON.stringify(messageEvent({ channel: "C1", user: "U1", ts: "9.2", text: "ok" }, "M2"))));
    await until(() => h.events.length === 1);
    await mod.kick("C1", "U1");
    expect(h.callsTo("conversations.kick")[0]!.body).toEqual({ channel: "C1", user: "U1" });
    await mod.pin("C1", "9.2");
    expect(h.callsTo("pins.add")[0]!.body).toEqual({ channel: "C1", timestamp: "9.2" });
  });
});
