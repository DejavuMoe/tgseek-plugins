import { afterEach, describe, expect, test } from "bun:test";
import type { ChannelSocketHandlers } from "@tgseek/sdk";
import { FakeSocket, harness, until, type Harness } from "./harness.ts";
import { createOneBotInstance, OneBotConfig, renderOptions, tokenOf, verifyOneBotSignature, type OneBotModeration } from "../plugins/channel-onebot/src/index.ts";
import { describe as describeSegments, numericChoice, parseCq, segmentsOf, toCq } from "../plugins/channel-onebot/src/segments.ts";
import { hmacHex } from "../lib/common.ts";

const TOKEN = "ob-access-token";
const SECRET = "ob-secret";
const SELF = "10001";
const GROUP = 20002;

let active: Harness<unknown>[] = [];
afterEach(() => {
  for (const h of active) h.abort();
  active = [];
});

type Responder = (action: string, params: any) => unknown;

/** Default answers of a OneBot implementation (NapCat-like). */
const defaults: Responder = (action, params) => {
  switch (action) {
    case "get_login_info": return { user_id: Number(SELF), nickname: "Seek" };
    case "get_group_list": return [{ group_id: GROUP, group_name: "Lab" }];
    case "send_group_msg": case "send_private_msg": return { message_id: 9000 + Math.floor(Math.random() * 999) };
    case "get_group_member_info": return { user_id: params.user_id, nickname: "Ann", card: "", role: "member" };
    case "get_stranger_info": return { user_id: params.user_id, nickname: "Stranger" };
    case "get_msg": return { sender: { user_id: Number(SELF), nickname: "Seek" }, message: [{ type: "text", data: { text: "earlier answer" } }] };
    case "get_group_member_list": return [
      { user_id: 1, nickname: "Owner", role: "owner" }, { user_id: 2, nickname: "Admin", card: "Mod", role: "admin" }, { user_id: 3, nickname: "M", role: "member" },
    ];
    default: return null;
  }
};

function setup(config: Partial<OneBotConfig> = {}, respond: Responder = defaults) {
  const parsed = OneBotConfig.parse({ accessTokenSecret: "tok", ...config });
  const h = harness(parsed, {
    platform: "onebot",
    secrets: { tok: TOKEN, sig: SECRET },
    actions: { "act:valid": { kind: "confirm", scopeKey: `inst1:chat:${GROUP}`, expiresAt: Date.now() + 60_000 } },
    route(call) {
      // HTTP API mode: POST <httpApiUrl>/<action> with a JSON body.
      const action = call.url.pathname.split("/").pop()!;
      return { status: "ok", retcode: 0, data: (respond(action, call.body) ?? defaults(action, call.body)) };
    },
  });
  active.push(h as Harness<unknown>);
  const sockets: FakeSocket[] = [];
  const adapter = createOneBotInstance(h.ctx, {
    connect: (url) => {
      const socket = new FakeSocket(url);
      socket.onSend = (data) => {
        const req = JSON.parse(String(data));
        queueMicrotask(() => socket.receive(JSON.stringify({ status: "ok", retcode: 0, data: respond(req.action, req.params) ?? defaults(req.action, req.params), echo: req.echo })));
      };
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  return { h, adapter, sockets };
}

/** Connects a fake implementation to the reverse WebSocket endpoint. */
function reverse(adapter: ReturnType<typeof setup>["adapter"], respond: Responder = defaults, headers: Record<string, string> = { authorization: `Bearer ${TOKEN}`, "x-self-id": SELF }) {
  const handlers = adapter.handleWebSocketUpgrade!(new Request("http://x/ws/channel/inst1", { headers })) as ChannelSocketHandlers | null;
  if (!handlers) return null;
  const sent: any[] = [];
  const socket = {
    closed: false as boolean | number,
    send(data: string | Uint8Array) {
      const req = JSON.parse(String(data));
      sent.push(req);
      let reply: unknown;
      try {
        reply = { status: "ok", retcode: 0, data: respond(req.action, req.params) ?? defaults(req.action, req.params), echo: req.echo };
      } catch (err) {
        reply = { status: "failed", retcode: 100, wording: String(err), echo: req.echo };
      }
      queueMicrotask(() => handlers.message(socket, JSON.stringify(reply)));
    },
    close(code = 1000) {
      socket.closed = code;
    },
  };
  handlers.open?.(socket);
  const event = (payload: Record<string, unknown>) => handlers.message(socket, JSON.stringify({ self_id: Number(SELF), time: 1_700_000_000, ...payload }));
  return { handlers, socket, sent, event, actions: () => sent.map((r) => r.action) };
}

const groupMessage = (userId: number, message: unknown, id = Math.floor(Math.random() * 1e6)) => ({
  post_type: "message", message_type: "group", sub_type: "normal", group_id: GROUP, user_id: userId, message_id: id, message,
  sender: { user_id: userId, nickname: `u${userId}`, card: "" },
});

describe("authentication", () => {
  test("HTTP POST signature: X-Signature sha1=HMAC-SHA1(secret, body)", async () => {
    const body = '{"post_type":"meta_event"}';
    const sig = `sha1=${await hmacHex("SHA-1", SECRET, body)}`;
    expect(await verifyOneBotSignature(SECRET, body, sig)).toBe(true);
    expect(await verifyOneBotSignature(SECRET, `${body} `, sig)).toBe(false);
    expect(await verifyOneBotSignature("other", body, sig)).toBe(false);
    expect(await verifyOneBotSignature(SECRET, body, "sha1=nothex")).toBe(false);
  });

  test("access token from Bearer, Token or the query string", () => {
    expect(tokenOf(new Request("http://x", { headers: { authorization: "Bearer abc" } }))).toBe("abc");
    expect(tokenOf(new Request("http://x", { headers: { authorization: "Token abc" } }))).toBe("abc");
    expect(tokenOf(new Request("http://x/?access_token=q"))).toBe("q");
    expect(tokenOf(new Request("http://x"))).toBeUndefined();
  });

  test("reverse WebSocket refuses wrong tokens, roles and accounts", () => {
    const { adapter } = setup({ selfId: SELF });
    expect(reverse(adapter, defaults, {})).toBeNull();
    expect(reverse(adapter, defaults, { authorization: "Bearer wrong" })).toBeNull();
    expect(reverse(adapter, defaults, { authorization: `Bearer ${TOKEN}`, "x-client-role": "Admin" })).toBeNull();
    expect(reverse(adapter, defaults, { authorization: `Bearer ${TOKEN}`, "x-self-id": "99999" })).toBeNull();
    expect(reverse(adapter, defaults, { authorization: `Bearer ${TOKEN}`, "x-self-id": SELF })).not.toBeNull();
  });

  test("reverse mode without an access token is rejected at creation", () => {
    const h = harness(OneBotConfig.parse({}), {});
    active.push(h as Harness<unknown>);
    expect(() => createOneBotInstance(h.ctx)).toThrow(/accessTokenSecret/);
  });

  test("a connection for another account is closed", async () => {
    const { h, adapter } = setup({ selfId: SELF });
    const impl = reverse(adapter, (action) => (action === "get_login_info" ? { user_id: 55555, nickname: "Other" } : undefined), { authorization: `Bearer ${TOKEN}` })!;
    await until(() => impl.socket.closed);
    expect(impl.socket.closed).toBe(4003);
    expect(h.statuses.at(-1)).toMatchObject({ state: "error" });
  });
});

describe("reverse WebSocket: events and outbound", () => {
  test("group message with CQ codes: mention, reply context and images", async () => {
    const { h, adapter } = setup();
    await adapter.start(async (e) => void h.events.push(e));
    const impl = reverse(adapter)!;
    await until(() => impl.actions().includes("get_group_list"));
    impl.event(groupMessage(42, `[CQ:reply,id=777][CQ:at,qq=${SELF}] 看看这个 [CQ:image,file=a.jpg,url=https://gchat.qpic.cn/a&#44;b.jpg]`, 5));
    const event = await until(() => h.events[0]);
    expect(event.type).toBe("message");
    expect(event.message).toMatchObject({
      chatId: String(GROUP), chatType: "group", chatTitle: "Lab", messageId: "5", mentionsSelf: true, text: "@Seek 看看这个 [图片]",
      sender: { id: "42", name: "u42" }, replyTo: { messageId: "777", text: "earlier answer", fromSelf: true },
    });
    expect(event.message.images).toHaveLength(1);
    expect(impl.sent.find((r) => r.action === "get_msg").params).toEqual({ message_id: 777 });
  });

  test("private messages; segmented delivery with reply; answers to button presses", async () => {
    const { h, adapter } = setup({ segmentDelayMs: 0 });
    await adapter.start(async (e) => void h.events.push(e));
    const impl = reverse(adapter)!;
    await until(() => impl.actions().includes("get_group_list"));
    impl.event({ post_type: "message", message_type: "private", user_id: 42, message_id: 8, message: [{ type: "text", data: { text: "hello" } }], sender: { user_id: 42, nickname: "Ann" } });
    const event = await until(() => h.events[0]);
    expect(event.message).toMatchObject({ chatId: "42", chatType: "private", text: "hello", chatTitle: "Ann" });

    const id = await adapter.port.send(String(GROUP), { text: "第一段", format: "plain" }, { replyTo: "8" });
    expect(id).toMatch(/^\d+$/);
    const sentGroup = impl.sent.find((r) => r.action === "send_group_msg");
    expect(sentGroup.params).toEqual({ group_id: GROUP, message: [{ type: "reply", data: { id: "8" } }, { type: "text", data: { text: "第一段" } }] });
    await adapter.port.send("42", { text: "私聊", format: "plain" });
    expect(impl.sent.find((r) => r.action === "send_private_msg").params.user_id).toBe(42);
    expect(adapter.port.edit).toBeUndefined();
    expect(adapter.streamPort).toBeUndefined();
  });

  test("join verification: soft mute, numbered options, numeric answer, recall of other messages", async () => {
    const { h, adapter } = setup({ segmentDelayMs: 0 });
    await adapter.start(async (e) => void h.events.push(e));
    const impl = reverse(adapter)!;
    await until(() => impl.actions().includes("get_group_list"));

    impl.event({ post_type: "notice", notice_type: "group_increase", sub_type: "approve", group_id: GROUP, user_id: 42, operator_id: 0 });
    const join = await until(() => h.events[0]);
    expect(join).toMatchObject({ type: "member", event: { kind: "joined", chatId: String(GROUP), user: { id: "42", name: "Ann" } } });

    // What the core does next: mute, then ask with buttons.
    const mod = adapter.modPort as OneBotModeration;
    await mod.mute(String(GROUP), "42");
    expect(impl.actions()).not.toContain("set_group_ban"); // soft: the member must still be able to answer
    const buttons = [[{ text: "猫", data: `vf:${GROUP}:42:0` }, { text: "狗", data: `vf:${GROUP}:42:1` }], [{ text: "鱼", data: `vf:${GROUP}:42:2` }]];
    await adapter.port.send(String(GROUP), { text: "欢迎！哪个会喵喵叫？", format: "plain" }, { buttons });
    const question = impl.sent.filter((r) => r.action === "send_group_msg").at(-1);
    expect(question.params.message[0].data.text).toBe("欢迎！哪个会喵喵叫？\n\n1. 猫\n2. 狗\n3. 鱼\n（回复数字 1-3 选择）");

    // Someone else typing "1" does not answer for the new member, and their chat is untouched.
    impl.event(groupMessage(77, "1", 300));
    await until(() => h.events.length === 2);
    expect(h.events[1]).toMatchObject({ type: "message", message: { text: "1", sender: { id: "77" } } });

    // The new member's chatter is recalled while the verification is pending.
    impl.event(groupMessage(42, "广告", 301));
    await until(() => impl.sent.some((r) => r.action === "delete_msg" && r.params.message_id === 301));

    // A full-width digit answers; it becomes the button press the core expects.
    impl.event(groupMessage(42, "１", 302));
    const action = await until(() => h.events.find((e) => e.type === "action"));
    expect(action.action).toMatchObject({ chatId: String(GROUP), chatType: "group", data: `vf:${GROUP}:42:0`, user: { id: "42" } });
    expect(action.action.actionId).toMatch(/^ob:/);

    await adapter.interactionPort!.answerAction(action.action.actionId, "验证通过");
    const answer = impl.sent.filter((r) => r.action === "send_group_msg").at(-1);
    expect(answer.params.message).toEqual([{ type: "at", data: { qq: "42" } }, { type: "text", data: { text: " 验证通过" } }]);

    await mod.unmute(String(GROUP), "42");
    impl.event(groupMessage(42, "谢谢", 303));
    await until(() => h.events.some((e) => e.message?.messageId === "303"));
  });

  test("a failed verification kicks; hard mute uses set_group_ban", async () => {
    const { adapter } = setup({ verifyMuteMode: "hard" });
    await adapter.start(() => undefined);
    const impl = reverse(adapter)!;
    await until(() => impl.actions().includes("get_group_list"));
    impl.event({ post_type: "notice", notice_type: "group_increase", group_id: GROUP, user_id: 43 });
    await Bun.sleep(10);
    await adapter.modPort!.mute(String(GROUP), "43");
    expect(impl.sent.find((r) => r.action === "set_group_ban").params).toEqual({ group_id: GROUP, user_id: 43, duration: 30 * 86_400 - 60 });
    await adapter.modPort!.kick(String(GROUP), "43");
    expect(impl.sent.find((r) => r.action === "set_group_kick").params).toEqual({ group_id: GROUP, user_id: 43, reject_add_request: false });
  });

  test("act:* buttons are answered by number only while the token is valid", async () => {
    const { h, adapter } = setup({ segmentDelayMs: 0 });
    await adapter.start(async (e) => void h.events.push(e));
    const impl = reverse(adapter)!;
    await until(() => impl.actions().includes("get_group_list"));
    await adapter.port.send(String(GROUP), { text: "确认？", format: "plain" }, { buttons: [[{ text: "确认", data: "act:valid" }, { text: "文档", url: "https://d.io" }]] });
    const text = impl.sent.filter((r) => r.action === "send_group_msg").at(-1).params.message[0].data.text as string;
    expect(text).toContain("1. 确认");
    expect(text).toContain("🔗 文档: https://d.io");
    impl.event(groupMessage(42, "1", 400));
    const action = await until(() => h.events.find((e) => e.type === "action"));
    expect(action.action.data).toBe("act:valid");

    await adapter.port.send(String(GROUP), { text: "过期", format: "plain" }, { buttons: [[{ text: "旧", data: "act:expired" }]] });
    h.events.length = 0;
    impl.event(groupMessage(42, "1", 401));
    const next = await until(() => h.events[0]);
    // The newer prompt's token has expired: the number answers the older prompt whose token is still valid.
    expect(next.type).toBe("action");
    expect(next.action.data).toBe("act:valid");
  });

  test("a member muted in the group may answer privately", async () => {
    const { h, adapter } = setup({ segmentDelayMs: 0 });
    await adapter.start(async (e) => void h.events.push(e));
    const impl = reverse(adapter)!;
    await until(() => impl.actions().includes("get_group_list"));
    await adapter.port.send(String(GROUP), { text: "Q", format: "plain" }, { buttons: [[{ text: "A", data: `vf:${GROUP}:42:0` }, { text: "B", data: `vf:${GROUP}:42:1` }]] });
    impl.event({ post_type: "message", message_type: "private", user_id: 42, message_id: 9, message: "2", sender: { user_id: 42, nickname: "Ann" } });
    const action = await until(() => h.events.find((e) => e.type === "action"));
    expect(action.action).toMatchObject({ chatId: String(GROUP), data: `vf:${GROUP}:42:1` });
  });

  test("moderation: ban list with re-kick, whole-group lock, join requests, admins, essence pins", async () => {
    const { h, adapter } = setup();
    await adapter.start(async (e) => void h.events.push(e));
    const impl = reverse(adapter)!;
    await until(() => impl.actions().includes("get_group_list"));
    const mod = adapter.modPort as OneBotModeration;
    await mod.ban(String(GROUP), "66");
    expect(impl.sent.find((r) => r.action === "set_group_kick").params).toEqual({ group_id: GROUP, user_id: 66, reject_add_request: true });
    expect(h.storage.get(`ban:${GROUP}:66`)).toBe(0);
    impl.event({ post_type: "notice", notice_type: "group_increase", group_id: GROUP, user_id: 66 });
    await until(() => impl.sent.filter((r) => r.action === "set_group_kick").length === 2);
    expect(h.events).toHaveLength(0);
    await mod.unban(String(GROUP), "66");
    expect(h.storage.has(`ban:${GROUP}:66`)).toBe(false);

    await mod.lockChat!(String(GROUP), "all");
    await mod.unlockChat!(String(GROUP), null);
    expect(impl.sent.filter((r) => r.action === "set_group_whole_ban").map((r) => r.params.enable)).toEqual([true, false]);
    await expect(mod.lockChat!(String(GROUP), "links")).rejects.toThrow();

    impl.event({ post_type: "request", request_type: "group", sub_type: "add", group_id: GROUP, user_id: 88, flag: "flag-88", comment: "hi" });
    const request = await until(() => h.events.find((e) => e.event?.kind === "join_request"));
    expect(request.event.user).toMatchObject({ id: "88", name: "Stranger" });
    await mod.approveJoinRequest!(String(GROUP), "88");
    expect(impl.sent.find((r) => r.action === "set_group_add_request").params).toMatchObject({ flag: "flag-88", approve: true });

    const admins = await adapter.port.directory!.listAdministrators!(String(GROUP));
    expect(admins.map((a) => [a.id, a.status])).toEqual([["1", "owner"], ["2", "admin"]]);
    await mod.pin(String(GROUP), "123");
    expect(impl.sent.find((r) => r.action === "set_essence_msg").params).toEqual({ message_id: 123 });
    expect(await adapter.port.deleteMessage!(String(GROUP), "124")).toBe(true);
  });

  test("files: images as base64 segments, other files uploaded", async () => {
    const { adapter } = setup({ segmentDelayMs: 0 });
    await adapter.start(() => undefined);
    const impl = reverse(adapter)!;
    await until(() => impl.actions().includes("get_group_list"));
    await adapter.port.sendDocument!(String(GROUP), { name: "a.png", bytes: new Uint8Array([1, 2, 3]) }, "图");
    const image = impl.sent.filter((r) => r.action === "send_group_msg").at(-1).params.message;
    expect(image[0]).toEqual({ type: "image", data: { file: "base64://AQID" } });
    expect(image[1].data.text).toBe("\n图");
    await adapter.port.sendDocument!(String(GROUP), { name: "r.pdf", bytes: new Uint8Array([4]) });
    expect(impl.sent.find((r) => r.action === "upload_group_file").params).toEqual({ group_id: GROUP, file: "base64://BA==", name: "r.pdf" });
  });

  test("API calls fail cleanly while no implementation is connected", async () => {
    const { adapter } = setup();
    await adapter.start(() => undefined);
    await expect(adapter.port.send("42", { text: "x", format: "plain" })).rejects.toThrow(/not connected/);
  });
});

describe("forward WebSocket", () => {
  test("connects, checks the account and exchanges echo-matched calls", async () => {
    const { h, adapter, sockets } = setup({ mode: "forward", url: "ws://127.0.0.1:3001" });
    const started = adapter.start(async (e) => void h.events.push(e));
    const ws = await until(() => sockets[0]);
    expect(ws.url).toBe("ws://127.0.0.1:3001");
    ws.open();
    await started;
    expect(h.statuses.at(-1)).toMatchObject({ state: "connected", account: `Seek (${SELF})`, groups: 1 });
    ws.receive(JSON.stringify(groupMessage(42, [{ type: "text", data: { text: "fw" } }], 11)));
    await until(() => h.events.length === 1);
    expect(h.events[0].message.text).toBe("fw");
    await adapter.stop();
  });

  test("forward mode refuses the proxy-only egress (fails closed)", async () => {
    const h = harness(OneBotConfig.parse({ mode: "forward", url: "ws://127.0.0.1:3001" }), { proxyMode: "proxy" });
    active.push(h as Harness<unknown>);
    await expect(createOneBotInstance(h.ctx).start(() => undefined)).rejects.toThrow(/proxy/);
  });
});

describe("HTTP POST + HTTP API", () => {
  test("signed events are accepted, unsigned or forged ones refused; calls use the API with the token", async () => {
    const { h, adapter } = setup({ mode: "http", httpApiUrl: "http://127.0.0.1:5700", signatureSecret: "sig", segmentDelayMs: 0 });
    await adapter.start(async (e) => void h.events.push(e));
    expect(h.calls[0]!.url.href).toBe("http://127.0.0.1:5700/get_login_info");
    expect(h.calls[0]!.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    const body = JSON.stringify({ self_id: Number(SELF), time: 1, ...groupMessage(42, "via http", 12) });
    const req = (signature?: string) => new Request("http://x/webhooks/channel/inst1", { method: "POST", body, headers: signature ? { "x-signature": signature } : {} });
    expect((await adapter.handleWebhook!(req())).status).toBe(401);
    expect((await adapter.handleWebhook!(req(`sha1=${"0".repeat(40)}`))).status).toBe(401);
    expect((await adapter.handleWebhook!(req(`sha1=${await hmacHex("SHA-1", SECRET, body)}`))).status).toBe(204);
    await until(() => h.events.length === 1);
    expect(h.events[0].message.text).toBe("via http");
    await adapter.port.send(String(GROUP), { text: "reply", format: "plain" });
    expect(h.callsTo("/send_group_msg")[0]!.body).toEqual({ group_id: GROUP, message: [{ type: "text", data: { text: "reply" } }] });
  });

  test("http mode needs a signature secret", () => {
    const h = harness(OneBotConfig.parse({ mode: "http", httpApiUrl: "http://x" }), {});
    active.push(h as Harness<unknown>);
    expect(() => createOneBotInstance(h.ctx)).toThrow(/signatureSecret/);
  });
});

describe("segments", () => {
  test("CQ codes parse, escape and round-trip", () => {
    const segs = parseCq("a&#91;b&#93; [CQ:at,qq=1] [CQ:image,file=x.jpg,url=https://q/x&#44;y]");
    expect(segs).toEqual([
      { type: "text", data: { text: "a[b] " } },
      { type: "at", data: { qq: "1" } },
      { type: "text", data: { text: " " } },
      { type: "image", data: { file: "x.jpg", url: "https://q/x,y" } },
    ]);
    expect(parseCq(toCq(segs))).toEqual(segs);
    expect(segmentsOf([{ type: "face", data: { id: 1 } }])).toEqual([{ type: "face", data: { id: "1" } }]);
    expect(describeSegments(segmentsOf("[CQ:at,qq=all] [CQ:record,file=v.amr]"), SELF).text).toBe("@全体成员 [语音]");
  });

  test("numeric choices and rendered options", () => {
    expect(numericChoice(" 3 ")).toBe(3);
    expect(numericChoice("３。")).toBe(3);
    expect(numericChoice("0")).toBeNull();
    expect(numericChoice("12")).toBeNull();
    expect(numericChoice("a")).toBeNull();
    expect(renderOptions("Q", undefined)).toEqual({ text: "Q", data: [] });
    const many = renderOptions("Q", [Array.from({ length: 12 }, (_, i) => ({ text: `o${i}`, data: `act:${i}` }))]);
    expect(many.data).toHaveLength(9);
  });
});
