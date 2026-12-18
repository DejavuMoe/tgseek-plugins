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
  const failing = { next: false, started: Promise.withResolvers<void>(), wait: Promise.resolve() };
  const emittedGoals: Array<{ tag: string; context: string }> = [];

  const parsedConfig = plugin.configSchema!.parse(config);
  plugin.setup({
    id: plugin.id,
    config: parsedConfig as any,
    timeZone: "UTC",
    log: { debug() {}, info() {}, warn() {}, error() {} },
    storage: {
      get: <T>(k: string) => kv.get(k) as T | undefined,
      set: (k: string, v: unknown) => { kv.set(k, structuredClone(v)); },
      delete: (k: string) => kv.delete(k),
      keys: (prefix = "") => [...kv.keys()].filter((k) => k.startsWith(prefix)).sort(),
    },
    http: {} as any,
    secrets: { consumer: "plugin:webhook-ingress", has: () => false },
    webhookPath: "/webhooks/plugin/webhook-ingress",
    notify: {
      async sendMarkdown(scopeKey: string, markdown: string) {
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
  });

  const ownerCtx = {
    caller: { id: "1000", name: "Owner", isOwner: true, capabilities: ["chat", "task", "system"] as const },
    chat: { scopeKey: "tg-main:chat:-1001", type: "chat" as const, instanceId: "tg-main", chatId: "-1001", title: "Ops" },
    isOwnerDm: false,
    signal: new AbortController().signal,
    storage: {} as any,
    http: {} as any,
  };

  return { tools, webhookHandler: () => webhookHandler!, sentMarkdown, emittedGoals, ownerCtx, failing };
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
