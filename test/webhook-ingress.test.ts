import "./sdk-mock.ts";
import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import plugin from "../plugins/webhook-ingress/src/index.ts";
import { formatWebhookPayload } from "../plugins/webhook-ingress/src/format.ts";

function createHarness(config: Record<string, unknown> = {}) {
  const kv = new Map<string, unknown>();
  const tools = new Map<string, any>();
  let webhookHandler: ((req: Request) => Response | Promise<Response>) | undefined;
  const sentMarkdown: Array<{ scopeKey: string; markdown: string }> = [];
  const failing = { disabled: false, history: false, next: false, started: Promise.withResolvers<void>(), wait: Promise.resolve() };
  const emittedGoals: Array<{ tag: string; context: string }> = [];

  const parsedConfig = plugin.configSchema!.parse(config);
  plugin.setup({
    id: plugin.id,
    config: parsedConfig as any,
    timeZone: "UTC",
    log: { debug() {}, info() {}, warn() {}, error() {} },
    storage: {
      get: <T>(k: string) => kv.get(k) as T | undefined,
      set: (k: string, v: unknown) => { if (k === "recent" && failing.history) throw Error("quota"); kv.set(k, structuredClone(v)); },
      delete: (k: string) => kv.delete(k),
      keys: (prefix = "") => [...kv.keys()].filter((k) => k.startsWith(prefix)).sort(),
    },
    http: {} as any,
    secrets: { consumer: "plugin:webhook-ingress", has: () => false },
    webhookPath: "/webhooks/plugin/webhook-ingress",
    notify: {
      async sendMarkdown(scopeKey: string, markdown: string) {
        if (failing.disabled) return false;
        if (failing.next) {
          failing.next = false;
          failing.started.resolve();
          await failing.wait;
          throw new Error("channel not connected");
        }
        sentMarkdown.push({ scopeKey, markdown });
        return true;
      },
      sendMedia: async () => false,
    },
    goals: {
      emitWebhook(tag: string, context: string) {
        emittedGoals.push({ tag, context });
        return 1;
      },
    },
    webhook(handler) {
      webhookHandler = handler;
    },
    tool(spec) {
      tools.set(spec.name, spec);
    },
    playbook() {},
    channel() {},
    every() {},
    onDispose() {},
    // SDK 2.2 surface the plugin does not use.
    conversations: { isEnabled: () => true, list: () => [] },
    llm: {} as any,
    history: {} as any,
    memory: {} as any,
    learning: {} as any,
    command() {},
    on() {},
    skill() {},
    provide() {},
    // SDK 2.6 surface the plugin does not use.
    ttsProvider() {},
    sttProvider() {},
    imageProvider() {},
  });

  const ownerCtx = {
    caller: { id: "1000", name: "Owner", isOwner: true, capabilities: ["chat", "task", "system"] as const },
    chat: { scopeKey: "tg-main:chat:-1001", type: "chat" as const, instanceId: "tg-main", chatId: "-1001", title: "Ops" },
    isOwnerDm: false,
    signal: new AbortController().signal,
    storage: {} as any,
    http: {} as any,
  };

  return { kv, tools, webhookHandler: () => webhookHandler!, sentMarkdown, emittedGoals, ownerCtx, failing };
}

describe("webhook-ingress plugin", () => {
  test("formats Uptime Kuma, Alertmanager and generic JSON payloads", () => {
    const kuma = formatWebhookPayload(
      JSON.stringify({ monitor: { name: "DMIT-LAX", url: "https://example.com" }, heartbeat: { status: 1, msg: "200 OK" }, msg: "Up" }),
      "application/json",
      "Fallback",
    );
    expect(kuma.markdown).toContain("**DMIT-LAX** `[UP]`");
    expect(kuma.markdown).toContain("[查看链接](https://example.com)");

    const alert = formatWebhookPayload(
      JSON.stringify({ status: "firing", commonLabels: { alertname: "HighCPU" }, commonAnnotations: { summary: "CPU > 95%" }, alerts: [{}] }),
      "application/json",
      "Fallback",
    );
    expect(alert.markdown).toContain("**HighCPU** `[firing]`");
    expect(alert.goalContext).toContain("CPU > 95%");
  });

  test("owner creates bearer endpoint, authenticates, deduplicates, notifies and wakes goals", async () => {
    const { tools, webhookHandler, sentMarkdown, emittedGoals, ownerCtx } = createHarness({
      publicBaseUrl: "https://bot.example.com",
      defaultDedupSec: 60,
    });

    // Non-owner is refused
    await expect(
      tools.get("webhook_create").execute(
        tools.get("webhook_create").schema.parse({ id: "dmit-stock", mode: "both" }),
        { ...ownerCtx, caller: { ...ownerCtx.caller, isOwner: false } },
      ),
    ).rejects.toThrow("Only the bot owner");

    // Owner creates endpoint
    const created = await tools.get("webhook_create").execute(
      tools.get("webhook_create").schema.parse({
        id: "dmit-stock",
        title: "DMIT 补货监控",
        mode: "both",
        webhookTag: "dmit-restock",
      }),
      ownerCtx,
    );
    expect(created.created).toBe(true);
    expect(created.url).toBe("https://bot.example.com/webhooks/plugin/webhook-ingress/dmit-stock");
    expect(typeof created.secret).toBe("string");
    expect(created.secret.length).toBe(48);

    const hookUrl = "http://127.0.0.1/webhooks/plugin/webhook-ingress/dmit-stock";
    // Missing token -> 401
    const unauth = await webhookHandler()(new Request(hookUrl, { method: "POST", body: "hi" }));
    expect(unauth.status).toBe(401);

    // Unknown endpoint -> 404
    const missing = await webhookHandler()(new Request("http://127.0.0.1/webhooks/plugin/webhook-ingress/nope", { method: "POST", body: "hi" }));
    expect(missing.status).toBe(404);

    for (const method of ["PUT", "PATCH", "DELETE"]) {
      const rejected = await webhookHandler()(new Request(hookUrl, {
        method, headers: { authorization: `Bearer ${created.secret}` }, body: "should not be read",
      }));
      expect(rejected.status).toBe(405);
      expect(rejected.headers.get("allow")).toBe("POST, GET");
    }
    expect(emittedGoals).toHaveLength(0);
    expect(sentMarkdown).toHaveLength(0);

    // Valid Bearer POST -> notifies & wakes goal
    const payload = JSON.stringify({ title: "LAX.Pro.MALIBU", status: "IN_STOCK", message: "$49.9/yr available", url: "https://www.dmit.io/pages/pricing" });
    const res1 = await webhookHandler()(new Request(hookUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${created.secret}`, "content-type": "application/json" },
      body: payload,
    }));
    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({ ok: true, id: "dmit-stock", mode: "both", goalsWoken: 1, notified: true, deduplicated: false });
    expect(emittedGoals).toHaveLength(1);
    expect(emittedGoals[0]!.tag).toBe("dmit-restock");
    expect(sentMarkdown).toHaveLength(1);
    expect(sentMarkdown[0]!.scopeKey).toBe("tg-main:chat:-1001");

    // Identical payload within dedup window -> deduplicated
    const res2 = await webhookHandler()(new Request(hookUrl, {
      method: "POST",
      headers: { "x-webhook-token": created.secret, "content-type": "application/json" },
      body: payload,
    }));
    expect(res2.status).toBe(200);
    expect(await res2.json()).toEqual({ ok: true, id: "dmit-stock", mode: "both", goalsWoken: 0, notified: false, deduplicated: true });
    expect(sentMarkdown).toHaveLength(1);

    // List masks secret and recent shows 2 deliveries
    const listed = await tools.get("webhook_list").execute({}, ownerCtx);
    expect(listed.total).toBe(1);
    expect(listed.endpoints[0].secretMasked).not.toBe(created.secret);

    const recent = await tools.get("webhook_recent").execute(tools.get("webhook_recent").schema.parse({}), ownerCtx);
    expect(recent.total).toBe(2);
    expect(recent.deliveries[0].deduplicated).toBe(true);

    // Delete endpoint
    const deleted = await tools.get("webhook_delete").execute({ id: "dmit-stock" }, ownerCtx);
    expect(deleted).toEqual({ deleted: true, id: "dmit-stock" });
  });

  test("a delivery that failed is not remembered: the sender's retry goes through", async () => {
    const { tools, webhookHandler, sentMarkdown, ownerCtx, failing } = createHarness({ defaultDedupSec: 60 });
    const created = await tools.get("webhook_create").execute(tools.get("webhook_create").schema.parse({ id: "alerts", mode: "notify" }), ownerCtx);
    const post = () => webhookHandler()(new Request("http://127.0.0.1/webhooks/plugin/webhook-ingress/alerts", {
      method: "POST", headers: { authorization: `Bearer ${created.secret}`, "content-type": "application/json" }, body: JSON.stringify({ title: "disk full" }),
    }));
    failing.next = true;
    await expect(post()).rejects.toThrow("channel not connected");
    const retry = await post();
    expect(await retry.json()).toMatchObject({ notified: true, deduplicated: false });
    expect(sentMarkdown).toHaveLength(1);
    // Once it was delivered, the same body is a duplicate again.
    expect(await (await post()).json()).toMatchObject({ notified: false, deduplicated: true });
  });

  test("a late failure does not erase the dedup record for a newer delivery", async () => {
    const { tools, webhookHandler, ownerCtx, failing, sentMarkdown } = createHarness({ defaultDedupSec: 60 });
    const create = tools.get("webhook_create");
    const created = await create.execute(create.schema.parse({ id: "alerts", mode: "notify" }), ownerCtx);
    const post = (body: string) => webhookHandler()(new Request("http://127.0.0.1/webhooks/plugin/webhook-ingress/alerts", {
      method: "POST", headers: { authorization: `Bearer ${created.secret}` }, body,
    }));
    const first = Promise.withResolvers<void>();
    failing.next = true;
    failing.wait = first.promise;
    const early = post("down");
    await failing.started.promise;
    expect(await (await post("up")).json()).toMatchObject({ notified: true });
    first.resolve();
    await expect(early).rejects.toThrow("channel not connected");
    expect(await (await post("up")).json()).toMatchObject({ deduplicated: true });
    expect(sentMarkdown).toHaveLength(1);
  });

  test("supports hmac-sha256 signature authentication and goal-only mode", async () => {
    const { tools, webhookHandler, sentMarkdown, emittedGoals, ownerCtx } = createHarness();
    const created = await tools.get("webhook_create").execute(
      tools.get("webhook_create").schema.parse({
        id: "gh-hook",
        mode: "goal",
        authMode: "hmac-sha256",
        webhookTag: "ci-alert",
        dedupWindowSec: 0,
      }),
      ownerCtx,
    );
    const body = JSON.stringify({ title: "Build failed", message: "main branch red" });
    const sig = createHmac("sha256", created.secret).update(body, "utf8").digest("hex");

    const url = "http://127.0.0.1/webhooks/plugin/webhook-ingress/gh-hook";
    const bad = await webhookHandler()(new Request(url, {
      method: "POST",
      headers: { "x-hub-signature-256": "sha256=0000000000000000000000000000000000000000000000000000000000000000" },
      body,
    }));
    expect(bad.status).toBe(401);

    const ok = await webhookHandler()(new Request(url, {
      method: "POST",
      headers: { "x-hub-signature-256": `sha256=${sig}`, "content-type": "application/json" },
      body,
    }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true, id: "gh-hook", mode: "goal", goalsWoken: 1, notified: false, deduplicated: false });
    expect(emittedGoals).toHaveLength(1);
    expect(sentMarkdown).toHaveLength(0);
  });
});

async function endpoint(options: Record<string, unknown> = {}) {
  const h = createHarness({ maxRecentLogs: 100 });
  const create = h.tools.get("webhook_create");
  const update = (args: Record<string, unknown>) => create.execute(create.schema.parse({ id: "test", ...args }), h.ownerCtx);
  const { secret } = await update(options);
  const post = (body: string, token = secret) => h.webhookHandler()(new Request("https://x.test/webhooks/plugin/webhook-ingress/test", {
    method: "POST", body: Buffer.from(body), headers: { authorization: "Bearer " + token,
      "x-hub-signature-256": createHmac("sha256", token).update(body).digest("hex") },
  }));
  return { ...h, post, update };
}

test("OP-04 retry only the failed notification", async () => {
  const h = await endpoint();
  h.failing.disabled = true;
  expect((await h.post("x")).status).toBe(503);
  h.failing.disabled = false;
  expect(await (await h.post("x")).json()).toMatchObject({ notified: true, deduplicated: false });
  expect(h.emittedGoals).toHaveLength(1);
});

test("OP-05 bounded UTF-8 history is best effort", async () => {
  const h = await endpoint();
  for (let i = 0; i < 100; i++) {
    const text = "文".repeat(500);
    await h.post(JSON.stringify({ title: text, status: text, message: text + i }));
  }
  expect(Buffer.byteLength(JSON.stringify(h.kv.get("recent")))).toBeLessThan(60000);
  h.failing.history = true;
  expect((await h.post("next")).ok).toBe(true);
});

test("OP-20 recreated endpoint has independent receipts", async () => {
  const h = await endpoint();
  await h.post("x");
  await h.tools.get("webhook_delete").execute({ id: "test" }, h.ownerCtx);
  const next = await h.update({});
  expect(await (await h.post("x", next.secret)).json()).toMatchObject({ notified: true });
});

test("OP-21 title update preserves transport", async () => {
  const h = await endpoint({ mode: "goal", authMode: "hmac-sha256" });
  expect(await h.update({ title: "new" })).toMatchObject({ mode: "goal", authMode: "hmac-sha256" });
});

test("receipts follow the target across endpoint edits", async () => {
  const h = await endpoint();
  await h.post("same");
  await h.update({ title: "new" });
  expect(await (await h.post("same")).json()).toMatchObject({ deduplicated: true });
  await h.update({ scopeKey: "tg-main:chat:-1002" });
  await h.post("same");
  expect(h.sentMarkdown.at(-1)?.scopeKey).toBe("tg-main:chat:-1002");
  await h.update({ webhookTag: "changed" });
  await h.post("same");
  expect(h.emittedGoals.at(-1)?.tag).toBe("changed");
  await h.update({ mode: "goal" });
  expect(await (await h.post("same")).json()).toMatchObject({ deduplicated: false, goalsWoken: 1 });
});

test("pending deliveries have a short lease independent of completed receipts", async () => {
  for (const dedupWindowSec of [0, 30, 86_400]) {
    const h = await endpoint({ mode: "notify", dedupWindowSec });
    const gate = Promise.withResolvers<void>();
    h.failing.next = true;
    h.failing.wait = gate.promise;
    const start = Date.now();
    const old = h.post("same");
    await h.failing.started.promise;
    const receipt = () => Object.values(h.kv.get("dedup") as Record<string, { expires: number }>)[0]!;
    expect(receipt().expires).toBeGreaterThanOrEqual(start + 120_000);
    expect(receipt().expires).toBeLessThanOrEqual(Date.now() + 120_000);
    receipt().expires -= 35_000;
    expect((await h.post("same")).status).toBe(503);
    receipt().expires = Date.now() - 1;
    expect((await h.post("same")).ok).toBe(true);
    gate.resolve();
    await expect(old).rejects.toThrow("channel not connected");
    if (dedupWindowSec) {
      const expiry = receipt().expires;
      expect(expiry).toBeGreaterThanOrEqual(start + dedupWindowSec * 1000);
      expect(expiry).toBeLessThanOrEqual(Date.now() + dedupWindowSec * 1000);
      expect(await (await h.post("same")).json()).toMatchObject({ deduplicated: true });
      expect(receipt().expires).toBe(expiry);
    }
  }
});

test("OP-22 signed BOM bytes survive authentication", async () => {
  const h = await endpoint({ authMode: "hmac-sha256" });
  expect((await h.post("\uFEFFhello")).status).toBe(200);
});

test("OP-52 A B A is deduplicated within the window", async () => {
  const h = await endpoint();
  for (const body of ["a", "b", "a"]) await h.post(body);
  expect(h.sentMarkdown).toHaveLength(2);
});

test("OP-20/52 late failure cannot erase a recreated endpoint's identical delivery", async () => {
  const h = await endpoint();
  const gate = Promise.withResolvers<void>();
  h.failing.next = true;
  h.failing.wait = gate.promise;
  const old = h.post("same");
  await h.failing.started.promise;
  await h.tools.get("webhook_delete").execute({ id: "test" }, h.ownerCtx);
  const { secret } = await h.update({});
  expect((await h.post("same", secret)).ok).toBe(true);
  gate.resolve();
  await expect(old).rejects.toThrow("channel not connected");
  expect(await (await h.post("same", secret)).json()).toMatchObject({ deduplicated: true });
});

test("OP-52 receipts stay below the value limit under many distinct deliveries", async () => {
  const h = await endpoint({ mode: "goal" });
  for (let i = 0; i < 400; i++) expect((await h.post(String(i))).ok).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(h.kv.get("dedup")))).toBeLessThan(60000);
  expect(await (await h.post("399")).json()).toMatchObject({ deduplicated: true });
});
