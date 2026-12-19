import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { PluginStorageError, type ChannelSocketHandlers } from "@tgseek/sdk";
import { tick, FakeSocket, harness, until, type Harness } from "./harness.ts";
import { createOneBotInstance, OneBotConfig, renderOptions, tokenOf, verifyOneBotSignature, type OneBotModeration } from "../plugins/channel-onebot/src/index.ts";
import { describe as describeSegments, numericChoice, parseCq, segmentsOf, textAfterMention as onebotAfterMention, toCq } from "../plugins/channel-onebot/src/segments.ts";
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
    case "get_group_info": return { group_id: params.group_id, whole_ban: false };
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
  test("availability follows the reverse API socket", async () => {
    const { adapter } = setup();
    await adapter.start(async () => {});
    expect(adapter.isRunning!()).toBe(false);
    const { handlers, socket, actions } = reverse(adapter)!;
    await until(() => actions().includes("get_group_list"));
    expect(adapter.isRunning!()).toBe(true);
    handlers.close?.(socket, 1000, "closed");
    expect(adapter.isRunning!()).toBe(false);
    await adapter.stop();
  });

  test("availability in HTTP mode requires no socket", async () => {
    const { adapter } = setup({ mode: "http", httpApiUrl: "http://127.0.0.1:5700", signatureSecret: "sig" });
    await adapter.start(async () => {});
    expect(adapter.isRunning!()).toBe(true);
    await adapter.stop();
    expect(adapter.isRunning!()).toBe(false);
  });

  test("anonymous group senders are members grouped by anonymous id or flag, never admins", async () => {
    const { h, adapter } = setup();
    await adapter.start(async (e) => void h.events.push(e));
    const impl = reverse(adapter)!;
    await until(() => impl.actions().includes("get_group_list"));
    const sender = async (extra: object) => {
      const index = h.events.length;
      impl.event({ ...groupMessage(42, "hello", index + 1), ...extra });
      return (await until(() => h.events[index])).message.sender;
    };
    await adapter.port.send(String(GROUP), { text: "Confirm?", format: "plain" }, { buttons: [[{ text: "Yes", data: "act:valid" }]] });
    expect(await sender({ sub_type: "anonymous", anonymous: { id: 17, flag: "x" }, message: "1" })).toMatchObject({ kind: "anonymous_member", id: "17" });
    expect(await sender({ user_id: undefined, anonymous: { id: 17 } })).toMatchObject({ kind: "anonymous_member", id: "17" });
    const byFlag = await sender({ anonymous: { flag: "abc: /+" } });
    expect(byFlag.kind).toBe("anonymous_member");
    expect(byFlag.id).toMatch(/^[a-zA-Z0-9_.@!+=-]{1,128}$/);
    expect((await sender({ anonymous: { flag: "abc: /+" } })).id).toBe(byFlag.id);
    expect((await sender({ anonymous: { flag: "other" } })).id).not.toBe(byFlag.id);
    expect(await sender({ sub_type: "anonymous" })).toMatchObject({ kind: "anonymous_member", id: "42" });
    expect(await sender({ anonymous: null })).toMatchObject({ kind: "user", id: "42" });
  });

  test("distinct member notices dispatch while exact notice replays are deduplicated", async () => {
    const { h, adapter } = setup({ segmentDelayMs: 0 });
    await adapter.start(async (e) => void h.events.push(e));
    const impl = reverse(adapter)!;
    await until(() => impl.actions().includes("get_group_list"));
    const notice = (userId: number) => ({ post_type: "notice", notice_type: "group_increase", sub_type: "approve", group_id: GROUP, user_id: userId, operator_id: 0, time: 1_700_000_000 });
    const first = notice(42);
    impl.event(first);
    impl.event(notice(43));
    await until(() => h.events.length === 2);
    impl.event(first);
    await Bun.sleep(10);
    expect(h.events).toHaveLength(2);
    await adapter.stop();
  });

  test("group message with CQ codes: mention, reply context and images", async () => {
    const { h, adapter } = setup();
    await adapter.start(async (e) => void h.events.push(e));
    const impl = reverse(adapter)!;
    await until(() => impl.actions().includes("get_group_list"));
    impl.event(groupMessage(42, `[CQ:reply,id=777][CQ:at,qq=${SELF}] 看看这个 [CQ:image,file=a.jpg,url=https://gchat.qpic.cn/a&#44;b.jpg]`, 5));
    const event = await until(() => h.events[0]);
    expect(event.type).toBe("message");
    expect(event.message).toMatchObject({
      chatId: String(GROUP), chatType: "group", chatTitle: "Lab", messageId: "5", mentionsSelf: true, text: "@Seek 看看这个 [图片]", textAfterMention: "看看这个 [图片]",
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
    expect((await adapter.handleWebhook!(req(`sha1=${await hmacHex("SHA-1", SECRET, body)}`))).status).toBe(204);
    await Bun.sleep(5);
    expect(h.events).toHaveLength(1);
    await adapter.port.send(String(GROUP), { text: "reply", format: "plain" });
    expect(h.callsTo("/send_group_msg")[0]!.body).toEqual({ group_id: GROUP, message: [{ type: "text", data: { text: "reply" } }] });
  });

  test("failed webhook dispatch returns 500 and retry succeeds", async () => {
    const { h, adapter } = setup({ mode: "http", httpApiUrl: "http://127.0.0.1:5700", signatureSecret: "sig", segmentDelayMs: 0 });
    let calls = 0;
    await adapter.start(async (e) => { calls++; if (calls === 1) throw new Error("temporary"); h.events.push(e); });
    const body = JSON.stringify({ self_id: Number(SELF), time: 1, ...groupMessage(42, "retry", 13) });
    const signature = `sha1=${await hmacHex("SHA-1", SECRET, body)}`;
    const req = () => new Request("http://x/webhooks/channel/inst1", { method: "POST", body, headers: { "x-signature": signature } });
    expect((await adapter.handleWebhook!(req())).status).toBe(500);
    expect((await adapter.handleWebhook!(req())).status).toBe(204);
    await until(() => h.events[0]);
    expect(calls).toBe(2);
    expect(h.events).toHaveLength(1);
    await adapter.stop();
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

describe("SDK v2.1: files, media, reactions", () => {
  test("voice, video and file segments become lazy InboundAttachments", async () => {
    const { h, adapter } = setup({ segmentDelayMs: 0 }, (action, params) => {
      if (action === "get_file" && params.file_id === "rec-1") return { base64: btoa("amr!") };
      if (action === "get_file") return {};
      if (action === "get_group_file_url") return { url: "https://grpfile.qq.com/f/abc" };
      return null;
    });
    await adapter.start(async (e) => void h.events.push(e));
    const impl = reverse(adapter, (action, params) => {
      if (action === "get_file" && params.file_id === "rec-1") return { base64: btoa("amr!") };
      if (action === "get_file") return {};
      if (action === "get_group_file_url") return { url: "https://grpfile.qq.com/f/abc" };
      return null;
    })!;
    await until(() => impl.actions().includes("get_group_list"));
    impl.event(groupMessage(42, [{ type: "record", data: { file: "rec-1", file_size: "4" } }], 30));
    impl.event(groupMessage(42, [{ type: "video", data: { file: "v.mp4", url: "https://multimedia.nt.qq.com/v.mp4" } }], 31));
    impl.event(groupMessage(42, [{ type: "file", data: { file: "r.pdf", name: "r.pdf", file_id: "/abc", busid: "102", file_size: "10" } }], 32));
    await until(() => h.events.length === 3);
    const byId = (id: string) => h.events.find((e) => e.message.messageId === id).message;
    const voice = byId("30");
    expect(voice).toMatchObject({ text: "[语音]", kind: "media" });
    expect(voice.attachments[0]).toMatchObject({ kind: "voice", size: 4, mime: "audio/amr" });
    expect(new TextDecoder().decode(await voice.attachments[0].load())).toBe("amr!");

    const video = byId("31").attachments[0];
    expect(video).toMatchObject({ kind: "video" });
    expect((await video.load()).byteLength).toBeGreaterThan(0);
    expect(h.calls.at(-1)!.url.href).toBe("https://multimedia.nt.qq.com/v.mp4");

    const file = byId("32").attachments[0];
    expect(file).toMatchObject({ kind: "document", filename: "r.pdf", size: 10 });
    await file.load();
    expect(impl.sent.find((r) => r.action === "get_group_file_url").params).toEqual({ group_id: GROUP, file_id: "/abc", busid: 102 });
    expect(h.calls.at(-1)!.url.href).toBe("https://grpfile.qq.com/f/abc");
  });

  test("sendMedia: image with caption, record alone plus caption, file upload", async () => {
    const { adapter } = setup({ segmentDelayMs: 0 });
    await adapter.start(() => undefined);
    const impl = reverse(adapter)!;
    await until(() => impl.actions().includes("get_group_list"));
    await adapter.port.sendMedia!(String(GROUP), { kind: "photo", bytes: new Uint8Array([1, 2]), filename: "a.png", caption: "看" }, { replyTo: "8" });
    const photo = impl.sent.filter((r) => r.action === "send_group_msg")[0].params.message;
    expect(photo).toEqual([{ type: "reply", data: { id: "8" } }, { type: "image", data: { file: "base64://AQI=" } }, { type: "text", data: { text: "\n看" } }]);

    const voiceId = await adapter.port.sendMedia!(String(GROUP), { kind: "voice", bytes: new Uint8Array([3]), filename: "v.amr", caption: "语音说明" });
    const [voice, caption] = impl.sent.filter((r) => r.action === "send_group_msg").slice(1).map((r) => r.params.message);
    expect(voice).toEqual([{ type: "record", data: { file: "base64://Aw==" } }]);
    expect(caption).toEqual([{ type: "reply", data: { id: voiceId } }, { type: "text", data: { text: "语音说明" } }]);

    impl.event({ post_type: "message", message_type: "private", user_id: 42, message_id: 7, message: "hi" });
    await adapter.port.sendMedia!("42", { kind: "video", bytes: new Uint8Array([4]), filename: "c.mp4" });
    expect(impl.sent.filter((r) => r.action === "send_private_msg").at(-1).params.message).toEqual([{ type: "video", data: { file: "base64://BA==" } }]);
    await adapter.port.sendMedia!(String(GROUP), { kind: "video", bytes: new Uint8Array([6]), filename: "d.mp4", title: "Clip" });
    expect(impl.sent.filter((r) => r.action === "send_group_msg").at(-1).params.message).toEqual([{ type: "reply", data: { id: expect.any(String) } }, { type: "text", data: { text: "Clip" } }]);

    await adapter.port.sendMedia!(String(GROUP), { kind: "document", bytes: new Uint8Array([5]), filename: "r.pdf" });
    expect(impl.sent.find((r) => r.action === "upload_group_file").params).toEqual({ group_id: GROUP, file: "base64://BQ==", name: "r.pdf" });
  });

  test("react uses set_msg_emoji_like with code points or face ids", async () => {
    let unsupported = false;
    const respond: Responder = (action) => {
      if (action === "set_msg_emoji_like" && unsupported) throw new Error("unsupported");
      return null;
    };
    const { adapter } = setup({ segmentDelayMs: 0 }, respond);
    await adapter.start(() => undefined);
    const impl = reverse(adapter, respond)!;
    await until(() => impl.actions().includes("get_group_list"));
    await adapter.port.react!(String(GROUP), "77", "👍");
    await adapter.port.react!(String(GROUP), "77", "76");
    await adapter.port.react!(String(GROUP), "77", null);
    expect(impl.sent.filter((r) => r.action === "set_msg_emoji_like").map((r) => r.params)).toEqual([
      { message_id: 77, emoji_id: "128077", set: true },
      { message_id: 77, emoji_id: "128077", set: false },
      { message_id: 77, emoji_id: "76", set: true },
      { message_id: 77, emoji_id: "76", set: false },
    ]);
    await expect(adapter.port.react!(String(GROUP), "77", "👍👍")).rejects.toThrow(/one emoji/);
    unsupported = true;
    await expect(adapter.port.react!(String(GROUP), "78", "❤️")).rejects.toThrow();
  });
});

describe("native tools", () => {
  function toolCtx(over: { chatId?: string; type?: string; instanceId?: string; turn?: Record<string, string> } = {}) {
    return {
      caller: { id: "42", name: "Ann", isOwner: false, capabilities: ["chat", "mod"] },
      chat: { scopeKey: `inst1:chat:${over.chatId ?? GROUP}`, type: over.type ?? "chat", instanceId: over.instanceId ?? "inst1", chatId: over.chatId ?? String(GROUP), title: "Lab" },
      isOwnerDm: false,
      ...(over.turn ? { turn: over.turn } : {}),
      signal: new AbortController().signal,
      storage: {} as any,
      http: {} as any,
    } as any;
  }

  async function tools(respond: Responder = defaults) {
    const { h, adapter } = setup({ segmentDelayMs: 0 }, respond);
    await adapter.start(() => undefined);
    const impl = reverse(adapter, respond)!;
    await until(() => impl.actions().includes("get_group_list"));
    const byName = new Map((adapter.tools ?? []).map((t) => [t.name, t]));
    const run = (name: string, args: unknown, c = toolCtx()) => {
      const tool = byName.get(name)!;
      return tool.execute(tool.schema.parse(args) as never, c);
    };
    return { h, impl, byName, run };
  }

  test("the instance declares exactly the tools listed in plugin.json and definePlugin", async () => {
    const manifest = await Bun.file(new URL("../plugins/channel-onebot/plugin.json", import.meta.url)).json();
    const plugin = (await import("../plugins/channel-onebot/src/index.ts")).default as any;
    const { byName } = await tools();
    expect([...byName.keys()].sort()).toEqual(manifest.permissions.tools);
    expect([...plugin.permissions.tools].sort()).toEqual(manifest.permissions.tools);
    expect(byName.get("onebot_set_essence")).toMatchObject({ anyOf: ["mod"], scopes: ["chat"] });
    expect(byName.get("onebot_set_group_card")).toMatchObject({ anyOf: ["mod"], scopes: ["chat"] });
    expect(byName.get("onebot_send_poke")).toMatchObject({ anyOf: ["chat"], scopes: ["chat", "dm"] });
  });

  test("onebot_set_essence sets and removes essence messages of the current group only", async () => {
    const { impl, run } = await tools((action, params) => {
      if (action === "get_msg" && params.message_id === 99) return { message_type: "group", group_id: 30003 };
      if (action === "get_msg") return { message_type: "group", group_id: GROUP };
      return null;
    });
    expect(await run("onebot_set_essence", { action: "set" }, toolCtx({ turn: { replyToMessageId: "55" } }))).toEqual({ ok: true, action: "set", messageId: "55" });
    expect(impl.sent.find((r) => r.action === "set_essence_msg").params).toEqual({ message_id: 55 });
    await run("onebot_set_essence", { action: "delete", message_id: 56 });
    expect(impl.sent.find((r) => r.action === "delete_essence_msg").params).toEqual({ message_id: 56 });
    await expect(run("onebot_set_essence", { action: "set", message_id: 99 })).rejects.toThrow(/current group/);
    await expect(run("onebot_set_essence", { action: "set" })).rejects.toThrow(/message_id/);
    await expect(run("onebot_set_essence", { action: "set", message_id: 1 }, toolCtx({ chatId: "42", type: "dm" }))).rejects.toThrow(/QQ groups/);
    await expect(run("onebot_set_essence", { action: "set", message_id: 1 }, toolCtx({ instanceId: "other" }))).rejects.toThrow(/it belongs to/);
  });

  test("onebot_set_group_card sets a member card or the group name", async () => {
    const { impl, run } = await tools();
    expect(await run("onebot_set_group_card", { target: "card", value: "Ann (QA)" }, toolCtx({ turn: { replyToUserId: "42" } }))).toMatchObject({ ok: true, userId: "42" });
    expect(impl.sent.find((r) => r.action === "set_group_card").params).toEqual({ group_id: GROUP, user_id: 42, card: "Ann (QA)" });
    await run("onebot_set_group_card", { target: "group_name", value: "Lab 2" });
    expect(impl.sent.find((r) => r.action === "set_group_name").params).toEqual({ group_id: GROUP, group_name: "Lab 2" });
    await expect(run("onebot_set_group_card", { target: "card", value: "x" })).rejects.toThrow(/user_id/);
    await expect(run("onebot_set_group_card", { target: "group_name", value: "" })).rejects.toThrow(/cannot be empty/);
  });

  test("OP-37 ambiguous poke is never repeated", async () => {
    const { impl, run } = await tools(action => { if (action === "group_poke") throw new Error("timed out"); });
    await expect(run("onebot_send_poke", { user_id: "123456" })).rejects.toThrow(/timed out/);
    expect(impl.actions()).not.toContain("send_poke");
  });

  test("onebot_send_poke pokes in groups and the private chat partner, falling back to send_poke", async () => {
    const { impl, run } = await tools((action) => {
      if (action === "friend_poke") throw new Error("unknown action");
      return null;
    });
    await run("onebot_send_poke", { user_id: "123456" });
    expect(impl.sent.find((r) => r.action === "group_poke").params).toEqual({ group_id: GROUP, user_id: 123456 });
    await run("onebot_send_poke", {}, toolCtx({ chatId: "42424", type: "dm" }));
    expect(impl.sent.filter((r) => r.action.endsWith("poke")).slice(1).map((r) => [r.action, r.params])).toEqual([
      ["friend_poke", { user_id: 42424 }],
      ["send_poke", { user_id: 42424 }],
    ]);
    await expect(run("onebot_send_poke", { user_id: "99999" }, toolCtx({ chatId: "42424", type: "dm" }))).rejects.toThrow(/chat partner/);
    await expect(run("onebot_send_poke", {})).rejects.toThrow(/user_id/);
  });
});

describe("a command after a mention (textAfterMention)", () => {
  const at = (qq: string, name?: string) => ({ type: "at", data: { qq, ...(name ? { name } : {}) } });
  const text = (value: string) => ({ type: "text", data: { text: value } });
  test("is what follows the at segment of the bot's own account at the start", () => {
    expect(onebotAfterMention([at("4242"), text(" /stop")], "4242")).toBe("/stop");
    // A group card with spaces or a slash in it is the name written into the text; the segment is what counts.
    expect(onebotAfterMention([at("4242", "Seek /help Bot"), text(" /forget me")], "4242")).toBe("/forget me");
    expect(describeSegments([at("4242", "Seek /help Bot"), text(" /forget me")], "4242").text.endsWith("/forget me")).toBe(true);
    // A reply puts its marker (and blank text) in front.
    expect(onebotAfterMention([{ type: "reply", data: { id: "9" } }, text(" "), at("4242"), text(" /retry")], "4242")).toBe("/retry");
    expect(onebotAfterMention([at("4242")], "4242")).toBe("");
    // Another account first, text first, typed text that looks like a mention, no known account: nothing.
    expect(onebotAfterMention([at("7"), at("4242"), text(" /stop")], "4242")).toBeUndefined();
    expect(onebotAfterMention([text("hi "), at("4242"), text(" /stop")], "4242")).toBeUndefined();
    expect(onebotAfterMention([text("@Seek /stop")], "4242")).toBeUndefined();
    expect(onebotAfterMention([at("all"), text(" /stop")], "4242")).toBeUndefined();
    expect(onebotAfterMention([at("4242"), text(" /stop")], undefined)).toBeUndefined();
    expect(onebotAfterMention([], "4242")).toBeUndefined();
  });
});

test("OP-06 delayed reverse close leaves replacement calls intact", async () => {
  const { adapter } = setup();
  await adapter.start(() => {});
  const a = reverse(adapter)!;
  const b = reverse(adapter)!;
  const result = adapter.port.deleteMessage!("1", "2");
  a.handlers.close?.(a.socket, 1000, "old");
  expect(await result).toBe(true);
  expect(adapter.isRunning!()).toBe(true);
  expect(b.socket.closed).toBe(false);
});

test("OP-07 refuse unknown destinations and refresh the group list", async () => {
  const { adapter, h } = setup({ segmentDelayMs: 0 });
  let groups: any[] = [];
  const impl = reverse(adapter, action => action === "get_group_list" ? groups : null)!;
  await until(() => h.statuses.length);
  await expect(adapter.port.send("42", { text: "x", format: "plain" })).rejects.toThrow();
  groups = [{ group_id: GROUP }];
  await adapter.port.send(String(GROUP), { text: "x", format: "plain" });
  expect(impl.actions()).toContain("send_group_msg");
  expect(impl.actions()).not.toContain("send_private_msg");
  impl.event({ post_type: "message", message_type: "private", user_id: 42, message_id: 5, message: "hi" });
  await until(() => h.events.length);
  const restarted = createOneBotInstance(h.ctx);
  const next = reverse(restarted)!;
  await restarted.port.send("42", { text: "x", format: "plain" });
  expect(next.actions()).toContain("send_private_msg");
});

test("OP-07 recover only known friends and reject a group/friend collision", async () => {
  const { adapter, h } = setup({ segmentDelayMs: 0 });
  let groups: { group_id: number }[] = [];
  const impl = reverse(adapter, action => {
    if (action === "get_group_list") return groups;
    if (action === "get_friend_list") return [{ user_id: "42" }, { user_id: GROUP }];
  })!;
  await until(() => h.statuses.length);
  const send = (id: number) => adapter.port.send(String(id), { text: "hi", format: "plain" });
  await send(42);
  expect(impl.actions().slice(-3)).toEqual(["get_group_list", "get_friend_list", "send_private_msg"]);
  groups = [{ group_id: GROUP }];
  await expect(send(GROUP)).rejects.toThrow(/ambiguous/);
  await expect(send(43)).rejects.toThrow(/unknown/);
  expect(impl.actions().filter(a => a.startsWith("send_"))).toEqual(["send_private_msg"]);
});

test("OP-07 missing friend lookup cannot turn an unknown ID into a DM", async () => {
  const { adapter, h } = setup();
  const impl = reverse(adapter, action => { if (action === "get_friend_list") throw new Error("unsupported"); })!;
  await until(() => h.statuses.length);
  await expect(adapter.port.send("42", { text: "hi", format: "plain" })).rejects.toThrow(/unknown/);
  expect(impl.actions()).not.toContain("send_private_msg");
});

test("OP-07 expire old routes and evict least recently used routes before moderation storage fills", async () => {
  const { adapter, h } = setup();
  const key = (id: number) => `route:${SELF}:${id}`;
  const now = Date.now();
  for (let i = 1; i <= 3000; i++) h.storage.set(key(i), { kind: "dm", expiresAt: now + 60_000 + i });
  h.storage.set(key(4000), { kind: "dm", expiresAt: 1 });
  h.storage.set("route:undefined:1", "dm");
  const impl = reverse(adapter, action => action === "get_group_list" ? [] : null)!;
  await until(() => h.statuses.length);
  await adapter.port.send("1", { text: "hi", format: "plain" });
  impl.event(groupMessage(42, "hello"));
  await until(() => h.events.length);
  expect(h.ctx.storage.keys("route:")).toHaveLength(3000);
  expect(h.storage.has(key(1))).toBe(true);
  expect(h.storage.has(key(2))).toBe(false);
  expect(h.storage.has(key(4000))).toBe(false);
  expect(h.storage.has("route:undefined:1")).toBe(false);
  expect(h.storage.has(key(GROUP))).toBe(true);
  const set = h.ctx.storage.set;
  h.ctx.storage.set = (key, value) => {
    if (h.storage.size >= 3000 && !h.storage.has(key)) throw new PluginStorageError("shared quota");
    set(key, value);
  };
  await adapter.modPort!.ban(String(GROUP), "42");
  await adapter.modPort!.lockChat!(String(GROUP), "all");
  expect(h.ctx.storage.keys("route:")).toHaveLength(2998);
  expect(h.storage.has(`ban:${GROUP}:42`)).toBe(true);
  expect(h.storage.has(`lock:${GROUP}`)).toBe(true);
});

test("OP-07 busy routes refresh storage daily and persist a changed kind immediately", async () => {
  const { adapter, h } = setup();
  const key = `route:${SELF}:${GROUP}`;
  const writes: unknown[] = [];
  const set = h.ctx.storage.set;
  h.ctx.storage.set = (k, value) => {
    if (k === key) writes.push(value);
    set(k, value);
  };
  const now = Date.now();
  try {
    setSystemTime(now);
    const impl = reverse(adapter)!;
    await until(() => h.statuses.length);
    for (const hour of [1, 12, 25]) {
      setSystemTime(now + hour * 3_600_000);
      impl.event(groupMessage(42, "hello", hour));
      await tick();
      expect(writes).toHaveLength(hour < 24 ? 1 : 2);
    }
    impl.event({ post_type: "message", message_type: "private", user_id: GROUP, message_id: 30, message: "hello" });
    await tick();
    expect(writes).toHaveLength(3);
    expect(h.storage.get(key)).toMatchObject({ kind: "ambiguous" });
  } finally { setSystemTime(); }
});

test("OP-07 storage write failure keeps inbound delivery and in-memory DM routing", async () => {
  const { adapter, h } = setup();
  const set = h.ctx.storage.set;
  h.ctx.storage.set = (key, value) => {
    if (key.startsWith("route:")) throw new Error("quota");
    set(key, value);
  };
  const impl = reverse(adapter)!;
  await until(() => h.statuses.length);
  impl.event({ post_type: "message", message_type: "private", user_id: 42, message_id: 5, message: "hello" });
  expect((await until(() => h.events[0])).message.text).toBe("hello");
  await adapter.port.send("42", { text: "hi", format: "plain" });
  expect(impl.actions()).toContain("send_private_msg");
  expect(h.logs.some(l => l.level === "warn" && l.msg.includes("route storage"))).toBe(true);
  await adapter.modPort!.lockChat!(String(GROUP), "all");
  expect(h.storage.has(`lock:${GROUP}`)).toBe(true);
});

test("OP-07 events before account discovery never create unscoped routes", async () => {
  const { adapter, h } = setup();
  const impl = reverse(adapter, defaults, { authorization: `Bearer ${TOKEN}`, "x-client-role": "Event" })!;
  impl.event(groupMessage(42, "early"));
  await until(() => h.events.length);
  expect(h.ctx.storage.keys("route:")).toEqual([]);
});

test("OP-08 forward startup settles on abort", async () => {
  const { h, adapter } = setup({ mode: "forward", url: "ws://localhost" });
  const result = adapter.start(() => {}).then(() => "ready", () => "rejected");
  h.abort();
  await adapter.stop();
  await tick();
  expect(await Promise.race([result, Promise.resolve("pending")])).toBe("rejected");
});

test("OP-35 kick refusal preserves soft mute and prior ban state", async () => {
  const { h, adapter } = setup();
  const impl = reverse(adapter, action => { if (action === "set_group_kick") throw new Error("denied"); })!;
  impl.event({ post_type: "notice", notice_type: "group_increase", group_id: GROUP, user_id: 42 });
  await until(() => h.events.length);
  const mod = adapter.modPort!;
  await mod.mute(String(GROUP), "42");
  await expect(mod.ban(String(GROUP), "42")).rejects.toThrow();
  expect(h.storage.has("ban:" + GROUP + ":42")).toBe(false);
  expect(await adapter.port.directory!.getMember!(String(GROUP), "42")).toMatchObject({ status: "restricted" });
});

test("OP-36 reply to unrelated message cannot press latest prompt", async () => {
  const { h, adapter } = setup();
  const impl = reverse(adapter)!;
  await until(() => h.statuses.length);
  await adapter.port.send(String(GROUP), { text: "?", format: "plain" }, { buttons: [[{ text: "Y", data: "act:valid" }]] });
  impl.event(groupMessage(42, "[CQ:reply,id=77]1"));
  expect((await until(() => h.events[0])).type).toBe("message");
});

test.each([{ group_all_shut: -1 }, { group_all_shut: 1 }, { group_all_shut: 1730000000 }, { whole_ban: true }, { is_whole_ban: true }])("OP-46 preserve pre-existing mute %j", async info => {
  const { adapter } = setup();
  const impl = reverse(adapter, action => action === "get_group_info" ? info : null)!;
  const prior = await adapter.modPort!.lockChat!(String(GROUP), "all");
  expect(prior).toEqual({ wholeBan: true });
  await adapter.modPort!.unlockChat!(String(GROUP), prior);
  expect(impl.actions()).not.toContain("set_group_whole_ban");
});

test.each([{ group_all_shut: 0 }, { whole_ban: false }, {}])("OP-46 only undo a bot-requested lock %j", async info => {
  const { adapter, h } = setup();
  const impl = reverse(adapter, action => action === "get_group_info" ? info : null)!;
  const mod = adapter.modPort!;
  await mod.unlockChat!(String(GROUP), null);
  const snapshot = await mod.lockChat!(String(GROUP), "all");
  await mod.unlockChat!(String(GROUP), snapshot);
  await mod.unlockChat!(String(GROUP), null);
  expect(impl.sent.filter(r => r.action === "set_group_whole_ban").map(r => r.params.enable)).toEqual([true, false]);
  expect(h.logs.some(l => l.level === "warn" && l.msg.includes("admin mute"))).toBe(!Object.keys(info).length);
});

test("OP-47 HTTP failure and malformed success cannot confirm deletion", async () => {
  for (const status of [502, 200]) {
    const { h, adapter } = setup({ mode: "http", httpApiUrl: "https://example.org", signatureSecret: "sig" });
    h.ctx.http.fetch = async () => Response.json({ error: "busy" }, { status });
    await expect(adapter.port.deleteMessage!("1", "2")).rejects.toThrow();
  }
});

test("OP-59 share links are distinct and capped", async () => {
  const { h, adapter } = setup();
  reverse(adapter)!.event(groupMessage(42, Array.from({ length: 55 }, (_, i) => ({ type: "share", data: { url: "https://x/" + Math.max(0, i - 1) } }))));
  const msg = (await until(() => h.events[0])).message;
  expect(msg.links).toHaveLength(50);
  expect(msg.text).toContain("https://x/0");
});
