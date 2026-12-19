import { afterEach, describe, expect, test } from "bun:test";
import { tick, previewCases, checkDraftPreviews, checkPreviewExpiry, FakeSocket, harness, until, type Harness, type RecordedCall } from "./harness.ts";
import { createSlackInstance, decodeSlackText, textAfterMention as slackAfterMention, SlackConfig, verifySlackSignature, type SlackModeration } from "../plugins/channel-slack/src/index.ts";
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
      expect(call.url.host).toMatch(/(?:^|\.)slack\.com$/);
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
  test("mrkdwn links expose unique HTTP targets without labels or Slack escaping", async () => {
    const { h, adapter } = setup({ mode: "events", signingSecret: "sign" });
    await adapter.start(async (e) => void h.events.push(e));
    const send = async (text: string, id: number) => {
      const msg = { channel: "C1", user: "U1", ts: `1700000000.00000${id}`, text };
      await adapter.handleWebhook!(await signed(JSON.stringify(messageEvent(msg, `Ev${id}`))));
      return (await until(() => h.events[id - 1])).message;
    };
    expect((await send("<https://a.test|A> <http://b.test?a=1&amp;b=2|B> <https://a.test> <https://c.test> <mailto:x@y.test|mail>", 1)).links)
      .toEqual(["https://a.test", "http://b.test?a=1&b=2", "https://c.test"]);
    expect(await send("plain <@UBOT>", 2)).not.toHaveProperty("links");
    expect((await send(Array.from({ length: 51 }, (_, i) => `<https://a.test/${i}|x>`).join(" "), 3)).links).toHaveLength(50);
  });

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

  test("a failed event dispatch does not poison the retry dedup key", async () => {
    const { h, adapter } = setup({ mode: "events", signingSecret: "sign" });
    let calls = 0;
    await adapter.start(async (e) => { calls++; if (calls === 1) throw new Error("temporary"); h.events.push(e); });
    const body = JSON.stringify(messageEvent({ channel: "C1", user: "U1", ts: "retry.1", text: "retry" }, "retry-event"));
    expect((await adapter.handleWebhook!(await signed(body))).status).toBe(200);
    await Bun.sleep(10);
    expect((await adapter.handleWebhook!(await signed(body))).status).toBe(200);
    await until(() => h.events[0]);
    expect(calls).toBe(2);
    expect(h.events).toHaveLength(1);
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

  test("reaction_added / reaction_removed on messages: ts ids, DMs, skin tones; files and the bot's own are ignored", async () => {
    const { h, adapter } = setup({ mode: "events", signingSecret: "sign" });
    await adapter.start(async (e) => void h.events.push(e));
    // The id a reaction names is the ts `send` returned for the bot's reply.
    const sent = await adapter.port.send("C1", { text: "answer", format: "markdown" }, { threadId: "1699999999.000001" });
    const post = async (event: Record<string, unknown>, id: string) =>
      adapter.handleWebhook!(await signed(JSON.stringify({ type: "event_callback", event_id: id, event: { event_ts: "1700000100.000200", ...event } })));
    await post({ type: "reaction_added", user: "U1", reaction: "+1::skin-tone-2", item_user: "UBOT", item: { type: "message", channel: "C1", ts: sent } }, "R1");
    await post({ type: "reaction_removed", user: "U1", reaction: "-1", item_user: "UBOT", item: { type: "message", channel: "D9", ts: "1700000050.000300", channel_type: "im" } }, "R2");
    await post({ type: "reaction_added", user: "U1", reaction: "thumbsup", item: { type: "file", file: "F1" } }, "R3");
    await post({ type: "reaction_added", user: "UBOT", reaction: "eyes", item: { type: "message", channel: "C1", ts: sent } }, "R4");
    await until(() => h.events.length >= 2);
    await Bun.sleep(20);
    expect(h.events).toHaveLength(2);
    const [add, remove] = h.events;
    expect(add).toEqual({ type: "reaction", reaction: {
      instanceId: "inst1", platform: "slack", chatId: "C1", chatType: "group", messageId: sent,
      user: { id: "U1", name: "Ann", username: "ann", isBot: false, kind: "user" }, added: ["+1"], removed: [], timestampMs: 1_700_000_100_000,
    } });
    // A DM's chat id is the peer's user id.
    expect(remove).toMatchObject({ type: "reaction", reaction: { chatId: "U1", chatType: "private", messageId: "1700000050.000300", added: [], removed: ["-1"] } });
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
      threadId: "1.1", buttons: [[{ text: "Yes", data: "vf:C1:U1:1" }, { text: "", url: "https://d.io" }]],
    });
    const post = h.callsTo("chat.postMessage")[0]!.body;
    expect(post.text).toBe("*bold* <https://d.io|docs> a&lt;b");
    expect(post.thread_ts).toBe("1.1");
    const blocks = JSON.parse(post.blocks);
    expect(blocks[1].elements[0]).toMatchObject({ type: "button", value: "vf:C1:U1:1" });
    expect(blocks[1].elements[1]).toMatchObject({ type: "button", text: { text: "…" }, url: "https://d.io" });
    await adapter.port.send("U77", { text: "dm", format: "plain" });
    expect(h.callsTo("conversations.open")[0]!.body.users).toBe("U77");
    expect(h.callsTo("chat.postMessage")[1]!.body.channel).toBe("D123");
  });

  test("draft flushes the newest frame at the deadline and cancels on final, abort or stop", async () => {
    const { h, adapter } = setup();
    await checkDraftPreviews(adapter, "C1", 1200, () => h.callsTo("chat.update").map((c) => c.body.text));
  });

  test("a streaming preview expires two minutes after its last edit", async () => {
    const { h, adapter } = setup();
    const deleted = await checkPreviewExpiry(adapter, "C1", () => h.callsTo("chat.delete"));
    expect(h.callsTo("chat.postMessage")).toHaveLength(1);
    expect(deleted.body).toMatchObject({ channel: "C1", ts: "1001.0001" });
    expect(h.callsTo("chat.update").map((c) => c.body.ts)).toEqual([deleted.body.ts, deleted.body.ts]);
  });

  test("streaming preview via chat.update and adoption by the final message", async () => {
    const { h, adapter } = setup();
    await adapter.streamPort!.sendDraft("C1", 1, { text: "draft", format: "markdown" });
    const ts = h.callsTo("chat.postMessage")[0]!;
    expect(ts.body.text).toBe("draft ▌");
    const id = await adapter.port.send("C1", { text: "draft final", format: "markdown" });
    expect(id).toBe("1001.0001");
    expect(h.callsTo("chat.update")[0]!.body).toMatchObject({ ts: "1001.0001", text: "draft final" });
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

describe("SDK v2.1: files, uploads, reactions", () => {
  test("inbound non-image files become authenticated lazy InboundAttachments", async () => {
    const { h, adapter } = setup({ mode: "events", signingSecret: "sign" }, {
      "/files-pri/T1-F2/clip.m4a": (_body, call) => {
        expect(call.headers.get("authorization")).toBe("Bearer xoxb-bot");
        return new Response(new Uint8Array([9]), { headers: { "content-type": "audio/mp4" } });
      },
      "/files-pri/T1-F3/r.pdf": () => new Response("<html>sign in</html>", { headers: { "content-type": "text/html" } }),
    });
    await adapter.start(async (e) => void h.events.push(e));
    await adapter.handleWebhook!(await signed(JSON.stringify(messageEvent({
      channel: "C1", user: "U1", ts: "1700000002.000100", text: "", subtype: "file_share",
      files: [
        { id: "F1", name: "a.png", mimetype: "image/png", url_private_download: "https://files.slack.com/a.png" },
        { id: "F2", name: "clip.m4a", mimetype: "audio/mp4", subtype: "slack_audio", duration_ms: 4200, size: 1, url_private_download: "https://files.slack.com/files-pri/T1-F2/clip.m4a" },
        { id: "F3", name: "r.pdf", mimetype: "application/pdf", size: 10, url_private_download: "https://files.slack.com/files-pri/T1-F3/r.pdf" },
        { id: "F4", name: "huge.zip", mimetype: "application/zip", size: 21 * 1024 * 1024, url_private_download: "https://files.slack.com/files-pri/T1-F4/huge.zip" },
      ],
    }, "Ev20"))));
    const event = await until(() => h.events[0]);
    const { images, attachments } = event.message;
    expect(images).toHaveLength(1);
    expect(attachments.map((a: any) => [a.kind, a.filename, a.durationSec])).toEqual([["voice", "clip.m4a", 4], ["document", "r.pdf", undefined], ["document", "huge.zip", undefined]]);
    expect(await attachments[0].load()).toEqual(new Uint8Array([9]));
    await expect(attachments[1].load()).rejects.toThrow(/files:read/);
    await expect(attachments[2].load()).rejects.toThrow(/larger than/);
    await adapter.stop();
  });

  test("sendMedia uses Files v2 and returns the share's ts", async () => {
    const { h, adapter } = setup({}, {
      "files.getUploadURLExternal": () => ({ ok: true, upload_url: "https://files.slack.com/upload/v1/abc", file_id: "F9" }),
      "/upload/v1/abc": () => new Response("OK"),
      "files.completeUploadExternal": () => ({ ok: true, files: [{ id: "F9" }] }),
      "files.info": () => ({ ok: true, file: { id: "F9", shares: { public: { C1: [{ ts: "1700000003.000200" }] } } } }),
    });
    const id = await adapter.port.sendMedia!("C1", { kind: "photo", bytes: new Uint8Array([1, 2]), filename: "a.png", caption: "look" }, { threadId: "1699.1" });
    expect(id).toBe("1700000003.000200");
    expect(h.callsTo("files.getUploadURLExternal")[0]!.body).toEqual({ filename: "a.png", length: "2", alt_txt: "look" });
    expect(h.callsTo("upload/v1/abc")[0]!.method).toBe("POST");
    const complete = h.callsTo("files.completeUploadExternal")[0]!.body;
    expect(JSON.parse(complete.files)).toEqual([{ id: "F9", title: "a.png" }]);
    expect(complete).toMatchObject({ channel_id: "C1", initial_comment: "look", thread_ts: "1699.1" });
    // Without a share yet, the file id identifies the upload.
    const { adapter: other } = setup({}, {
      "files.getUploadURLExternal": () => ({ ok: true, upload_url: "https://files.slack.com/upload/v1/abc", file_id: "F10" }),
      "/upload/v1/abc": () => new Response("OK"),
      "files.info": () => ({ ok: true, file: { id: "F10" } }),
    });
    expect(await other.port.sendMedia!("U1", { kind: "voice", bytes: new Uint8Array([1]), filename: "v.ogg" })).toBe("F10");
  });

  test("Files v2 uses track metadata as the display title, keeping the filename and comment separate", async () => {
    const { h, adapter } = setup({}, {
      "files.getUploadURLExternal": () => ({ ok: true, upload_url: "https://files.slack.com/upload/v1/abc", file_id: "F9" }),
      "/upload/v1/abc": () => new Response("OK"),
    });
    const track = { kind: "audio", bytes: new Uint8Array([1]), filename: "music.mp3", performer: "Lyria", title: " Dawn " } as const;
    await adapter.port.sendMedia!("C1", { ...track, caption: "Live" });
    await adapter.port.sendMedia!("C1", { ...track, performer: undefined, caption: "x".repeat(3001) });
    await adapter.port.sendMedia!("C1", { ...track, title: " " });
    await adapter.port.sendMedia!("C1", { ...track, kind: "video", filename: "v.mp4" });
    expect(h.callsTo("files.getUploadURLExternal")[0]!.body.filename).toBe("music.mp3");
    const shares = h.callsTo("files.completeUploadExternal").map((c) => c.body);
    expect(shares.map((s) => JSON.parse(s.files)[0].title)).toEqual(["Lyria - Dawn", "Dawn", "Lyria", "Dawn"]);
    expect(shares.map((s) => s.initial_comment)).toEqual(["Live", "x".repeat(3000), undefined, undefined]);
  });

  test("hostile file metadata cannot add form fields or mentions", async () => {
    const { h, adapter } = setup({}, {
      "files.getUploadURLExternal": () => ({ ok: true, upload_url: "https://files.slack.com/upload/v1/abc", file_id: "F9" }),
      "/upload/v1/abc": () => new Response("OK"),
    });
    await adapter.port.sendMedia!("C1", {
      kind: "audio", bytes: new Uint8Array([1]), filename: '../x\\a"\r\n.mp3', title: 'Day\r\n"&channel_id=C2',
      performer: "Art\u0000ist", caption: "<!channel> & <@U1>",
    });
    expect(h.callsTo("files.getUploadURLExternal")[0]!.body.filename).toBe("a.mp3");
    const share = h.callsTo("files.completeUploadExternal")[0]!.body;
    expect(JSON.parse(share.files)).toEqual([{ id: "F9", title: 'Artist - Day"&channel_id=C2' }]);
    expect(share).toMatchObject({ channel_id: "C1", initial_comment: "&lt;!channel&gt; &amp; &lt;@U1&gt;" });
  });

  test("only known actions in a thread set Slack status", async () => {
    const { h, adapter } = setup();
    await adapter.port.sendChatAction!("C1", "toString" as never, "1.2");
    await adapter.port.sendChatAction!("C1", "typing");
    await adapter.port.sendChatAction!("U77", "typing", "1.2");
    expect(h.calls).toHaveLength(0);
    await adapter.port.send("U77", { text: "dm", format: "plain" });
    await adapter.port.sendTyping!("U77", "1.2");
    for (const action of ["record_voice", "upload_document", "upload_photo", "upload_audio", "upload_video"] as const) {
      await adapter.port.sendChatAction!("C1", action, "1.2");
    }
    const calls = h.callsTo("assistant.threads.setStatus");
    expect(calls[0]!.body).toEqual({ channel_id: "D123", thread_ts: "1.2", status: "is typing…" });
    expect(calls.map((c) => c.body.status)).toEqual([
      "is typing…", "is recording…", "is uploading a file…", "is uploading a photo…", "is uploading audio…", "is uploading a video…",
    ]);
  });

  test("missing_scope backs off the whole instance", async () => {
    const { h, adapter } = setup({}, { "assistant.threads.setStatus": () => ({ ok: false, error: "missing_scope" }) });
    await adapter.port.sendChatAction!("C1", "typing", "1.2");
    await adapter.port.sendChatAction!("C1", "typing", "1.2");
    expect(h.callsTo("assistant.threads.setStatus")).toHaveLength(1);
  });

  test("unsupported thread status is suppressed per thread", async () => {
    const { h, adapter } = setup({}, { "assistant.threads.setStatus": () => ({ ok: false, error: "method_not_supported_for_channel_type" }) });
    await adapter.port.sendChatAction!("C1", "typing", "1.2");
    await adapter.port.sendChatAction!("C1", "typing", "1.2");
    await adapter.port.sendChatAction!("C1", "typing", "1.3");
    expect(h.callsTo("assistant.threads.setStatus")).toHaveLength(2);
  });

  test("unsupported thread cache is bounded", async () => {
    const { h, adapter } = setup({}, { "assistant.threads.setStatus": () => ({ ok: false, error: "not_allowed" }) });
    for (let i = 0; i < 257; i++) await adapter.port.sendChatAction!("C1", "typing", `1.${i}`);
    await adapter.port.sendChatAction!("C1", "typing", "1.0");
    expect(h.callsTo("assistant.threads.setStatus")).toHaveLength(258);
  });

  test("successful status is cleared after a threaded reply, and clear failure is best effort", async () => {
    const { h, adapter } = setup();
    await adapter.port.sendChatAction!("C1", "typing", "1.2");
    await adapter.port.send("C1", { text: "done", format: "plain" }, { threadId: "1.2" });
    expect(h.callsTo("assistant.threads.setStatus").map((call) => call.body.status)).toEqual(["is typing…", ""]);

    const { h: edited, adapter: editedAdapter } = setup();
    await editedAdapter.port.sendChatAction!("C1", "typing", "1.25");
    await editedAdapter.port.edit!("C1", "1001.0001", { text: "edited", format: "plain" });
    expect(edited.callsTo("assistant.threads.setStatus").map((call) => call.body.status)).toEqual(["is typing…", ""]);

    const { h: failed, adapter: failedAdapter } = setup({}, {
      "assistant.threads.setStatus": (body) => body.status === "" ? { ok: false, error: "internal_error" } : { ok: true },
    });
    await failedAdapter.port.sendChatAction!("C1", "typing", "1.3");
    await expect(failedAdapter.port.send("C1", { text: "done", format: "plain" }, { threadId: "1.3" })).resolves.toBeTruthy();
    expect(failed.callsTo("assistant.threads.setStatus").map((call) => call.body.status)).toEqual(["is typing…", ""]);
  });

  test("react maps emoji to names, replaces and removes the bot's reaction", async () => {
    const { h, adapter } = setup({ mode: "events", signingSecret: "sign" }, {
      "reactions.get": () => ({ ok: true, message: { reactions: [{ name: "eyes", users: ["U1", "UBOT"] }, { name: "fire", users: ["U1"] }] } }),
      "reactions.add": (body) => (body.name === "tada" ? { ok: false, error: "already_reacted" } : { ok: true }),
    });
    await adapter.start(() => undefined);
    await adapter.port.react!("C1", "1.1", "👍");
    await adapter.port.react!("C1", "1.1", ":rocket:");
    await adapter.port.react!("C1", "1.1", null);
    const calls = () => h.calls.filter((c) => c.url.pathname.includes("/reactions.")).map((c) => `${c.url.pathname.replace("/api/", "")} ${c.body.name ?? ""}`.trim());
    expect(calls()).toEqual(["reactions.add +1", "reactions.remove +1", "reactions.add rocket", "reactions.remove rocket"]);
    await adapter.port.react!("C1", "1.2", "🎉");
    await adapter.port.react!("C1", "1.3", null);
    expect(calls().slice(-3)).toEqual(["reactions.add tada", "reactions.get", "reactions.remove eyes"]);
    await expect(adapter.port.react!("C1", "1.1", "🦄")).rejects.toThrow(/reaction name/);
    await adapter.stop();
  });
});

describe("native tools", () => {
  function toolCtx(over: { chatId?: string; type?: string; instanceId?: string } = {}) {
    return {
      caller: { id: "U1", name: "Ann", isOwner: false, capabilities: ["chat", "mod"] },
      chat: { scopeKey: `inst1:chat:${over.chatId ?? "C1"}`, type: over.type ?? "chat", instanceId: over.instanceId ?? "inst1", chatId: over.chatId ?? "C1", title: "#general" },
      isOwnerDm: false,
      signal: new AbortController().signal,
      storage: {} as any,
      http: {} as any,
    } as any;
  }

  test("the instance declares exactly the tools listed in plugin.json and definePlugin", async () => {
    const manifest = await Bun.file(new URL("../plugins/channel-slack/plugin.json", import.meta.url)).json();
    const plugin = (await import("../plugins/channel-slack/src/index.ts")).default as any;
    const { adapter } = setup();
    expect((adapter.tools ?? []).map((t) => t.name).sort()).toEqual(manifest.permissions.tools);
    expect([...plugin.permissions.tools].sort()).toEqual(manifest.permissions.tools);
    expect(adapter.tools![0]).toMatchObject({ name: "slack_set_channel_info", anyOf: ["mod"], scopes: ["chat"] });
  });

  test("slack_set_channel_info sets topic and purpose of the current channel", async () => {
    const { h, adapter } = setup({}, { "conversations.setPurpose": (body) => (body.channel === "C2" ? { ok: false, error: "not_in_channel" } : { ok: true }) });
    const tool = adapter.tools![0]!;
    const run = (args: unknown, c = toolCtx()) => tool.execute(tool.schema.parse(args) as never, c);
    expect(await run({ topic: "Release day", purpose: "Ship it" })).toEqual({ ok: true, topic: "Release day", purpose: "Ship it" });
    expect(h.callsTo("conversations.setTopic")[0]!.body).toEqual({ channel: "C1", topic: "Release day" });
    expect(h.callsTo("conversations.setPurpose")[0]!.body).toEqual({ channel: "C1", purpose: "Ship it" });
    await expect(run({})).rejects.toThrow(/at least/);
    await expect(run({ topic: "x" }, toolCtx({ chatId: "U1", type: "dm" }))).rejects.toThrow(/purpose of a channel/);
    await expect(run({ purpose: "x" }, toolCtx({ chatId: "C2" }))).rejects.toThrow(/not_in_channel/);
    await expect(run({ topic: "x" }, toolCtx({ instanceId: "other" }))).rejects.toThrow(/it belongs to/);
  });
});

describe("a command after a mention (textAfterMention)", () => {
  const name = (id: string) => (id === "UBOT" ? "seek" : id === "U1" ? "Ann" : undefined);
  test("is what follows Slack's own mention of the bot at the start, decoded like the text", () => {
    expect(slackAfterMention("<@UBOT> /stop", "UBOT", name)).toBe("/stop");
    expect(slackAfterMention("<@UBOT|seek>  /skill notes for <@U1> &amp; co", "UBOT", name)).toBe("/skill notes for @Ann & co");
    expect(decodeSlackText("<@UBOT|seek>  /skill notes for <@U1> &amp; co", name).endsWith("/skill notes for @Ann & co")).toBe(true);
    expect(slackAfterMention("<@UBOT>", "UBOT", name)).toBe("");
    for (const raw of ["<@U1> /stop", "hi <@UBOT> /stop", "@seek /stop", "<!here> /stop", ""]) expect(slackAfterMention(raw, "UBOT", name)).toBeUndefined();
    expect(slackAfterMention("<@UBOT> /stop", undefined, name)).toBeUndefined();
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
  await adapter.streamPort!.sendDraft("U1", 1, { text: frame, format: "markdown" });
  expect(await adapter.port.send("U1", { text: answer, format: "markdown" }, { replyTo: "m1" })).toBe("1001.0001");
  expect(h.callsTo("chat.postMessage")).toHaveLength(1);
  expect(h.callsTo("chat.update")[0]!.body.ts).toBe("1001.0001");
  await adapter.stop();
});

test("OP-49 a notification leaves the DM preview available for the reply", async () => {
  const { adapter } = setup();
  const msg = { text: "draft", format: "plain" as const };
  await adapter.streamPort!.sendDraft("U1", 1, msg);
  const notice = await adapter.port.send("U1", { ...msg, text: "Scheduled alert: meeting" });
  expect(notice).not.toBe("1001.0001");
  expect(await adapter.port.send("U1", msg, { replyTo: "m1" })).toBe("1001.0001");
  await adapter.stop();
});

test("OP-14 equal timestamps remain isolated by channel", async () => {
  const { h, adapter } = setup({}, { "chat.postMessage": body => ({ ok: true, ts: "1.1", channel: body.channel }) });
  const msg = { text: "a", format: "plain" as const };
  for (const chat of ["C1", "C2"]) {
    await adapter.port.send(chat, msg);
    await adapter.port.react!(chat, "1.1", "👍");
  }
  await adapter.port.edit!("C1", "1.1", msg);
  await adapter.port.deleteMessage!("C1", "1.1");
  expect(h.callsTo("chat.update")[0]!.body.channel).toBe("C1");
  expect(h.callsTo("chat.delete")[0]!.body.channel).toBe("C1");
  expect(h.callsTo("reactions.add")).toHaveLength(2);
});

test("OP-34 incomplete Slack administrators fail", async () => {
  const { adapter } = setup({}, { "users.list": () => ({ ok: true, members: [], response_metadata: { next_cursor: "x" } }) });
  await expect(adapter.port.directory!.listAdministrators!("C1")).rejects.toThrow();
});

test("OP-35 rejected ban preserves state", async () => {
  const { adapter, h } = setup({}, { "conversations.kick": () => ({ ok: false, error: "denied" }) });
  await expect(adapter.modPort!.ban("C1", "U1")).rejects.toThrow();
  expect(h.storage.has("ban:C1:U1")).toBe(false);
});

test("OP-56 directory expires mutes before next message", async () => {
  const { adapter } = setup();
  await adapter.modPort!.mute("C1", "U1", Date.now() - 1);
  expect(await adapter.port.directory!.getMember!("C1", "U1")).toMatchObject({ status: "member" });
});

test("OP-58 exact mention tokens only", async () => {
  const { h, adapter } = setup({ mode: "events", signingSecret: "sign" });
  await adapter.start(e => { h.events.push(e); });
  for (const [i, text] of ["<@UBOT2>", "<@UBOT|label>"].entries()) {
    await adapter.handleWebhook!(await signed(JSON.stringify(messageEvent({ channel: "C1", user: "U1", ts: "1." + i, text }, "ev" + i))));
    expect((await until(() => h.events[i])).message.mentionsSelf).toBe(i === 1);
  }
});

test("OP-08 cancellation during initial auth settles startup", async () => {
  const gate = Promise.withResolvers<unknown>();
  const { h, adapter } = setup({}, { "auth.test": () => gate.promise });
  const started = adapter.start(() => {}).then(() => "ready", () => "rejected");
  await tick();
  h.abort();
  await tick();
  expect(await Promise.race([started, Promise.resolve("pending")])).toBe("rejected");
});

test("OP-49 an exact draftId adopts the DM preview even when the final text shares no prefix", async () => {
  const { h, adapter } = setup();
  await adapter.streamPort!.sendDraft("U1", 7, { text: "Thinking…", format: "markdown" });
  expect(await adapter.port.send("U1", { text: "Done: result", format: "markdown" }, { replyTo: "m1", draftId: 7 })).toBe("1001.0001");
  expect(h.callsTo("chat.postMessage")).toHaveLength(1);
  expect(h.callsTo("chat.update")[0]!.body).toMatchObject({ ts: "1001.0001", text: "Done: result" });
  expect(h.callsTo("chat.delete")).toHaveLength(0);
  await adapter.stop();
});

test("OP-49 another draftId leaves the active DM preview alone and posts a new message", async () => {
  const { h, adapter } = setup();
  await adapter.streamPort!.sendDraft("U1", 7, { text: "draft", format: "markdown" });
  const other = await adapter.port.send("U1", { text: "draft final", format: "markdown" }, { replyTo: "m1", draftId: 8 });
  expect(other).not.toBe("1001.0001");
  expect(h.callsTo("chat.update")).toHaveLength(0);
  expect(h.callsTo("chat.delete")).toHaveLength(0);
  expect(await adapter.port.send("U1", { text: "Real answer", format: "markdown" }, { replyTo: "m1", draftId: 7 })).toBe("1001.0001");
  expect(h.callsTo("chat.update")[0]!.body).toMatchObject({ ts: "1001.0001", text: "Real answer" });
  await adapter.stop();
});

test("OP-49 a draftId that never had a preview sends a normal message", async () => {
  const { h, adapter } = setup();
  const id = await adapter.port.send("U1", { text: "answer", format: "markdown" }, { replyTo: "m1", draftId: 9 });
  expect(id).toBeTruthy();
  expect(h.callsTo("chat.postMessage")).toHaveLength(1);
  expect(h.callsTo("chat.update")).toHaveLength(0);
  expect(h.callsTo("chat.delete")).toHaveLength(0);
  await adapter.stop();
});
