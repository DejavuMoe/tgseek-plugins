import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { definePlugin, defineTool, PluginToolError, sha256Hex, z, type ToolContext } from "@tgseek/sdk";
import { formatWebhookPayload } from "./format";

const ENDPOINT_ID_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/;
const ENDPOINTS_KEY = "endpoints";
const RECENT_KEY = "recent";
const DEDUP_KEY = "dedup";
const MAX_ENDPOINTS = 50;

export type WebhookAuthMode = "bearer" | "hmac-sha256";
export type WebhookDispatchMode = "notify" | "goal" | "both";

export interface WebhookEndpoint {
  id: string;
  title: string;
  secret: string;
  authMode: WebhookAuthMode;
  mode: WebhookDispatchMode;
  scopeKey?: string;
  webhookTag?: string;
  dedupWindowSec: number;
  createdAt: number;
}

export interface WebhookDeliveryRecord {
  ts: number;
  endpointId: string;
  mode: WebhookDispatchMode;
  goalsWoken: number;
  notified: boolean;
  deduplicated: boolean;
  preview: string;
}

const configSchema = z.object({
  publicBaseUrl: z.string().trim().optional(),
  defaultDedupSec: z.number().int().min(0).max(86_400).default(60),
  maxRecentLogs: z.number().int().min(5).max(100).default(30),
});

function requireOwner(ctx: ToolContext): void {
  if (!ctx.caller.isOwner) {
    throw new PluginToolError("Only the bot owner can manage inbound webhooks.");
  }
}

function safeEqualText(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function verifyRequest(req: Request, url: URL, rawBody: string, endpoint: WebhookEndpoint): boolean {
  if (endpoint.authMode === "hmac-sha256") {
    const sigHeader = req.headers.get("x-hub-signature-256") ?? req.headers.get("x-webhook-signature") ?? "";
    const provided = sigHeader.trim().replace(/^sha256=/i, "").toLowerCase();
    if (!provided || !/^[a-f0-9]{64}$/.test(provided)) return false;
    const expected = createHmac("sha256", endpoint.secret).update(rawBody, "utf8").digest("hex");
    return safeEqualText(provided, expected);
  }

  const auth = req.headers.get("authorization") ?? "";
  const bearer = /^Bearer\s+(.+)$/i.exec(auth.trim())?.[1]?.trim();
  const headerToken = req.headers.get("x-webhook-token")?.trim();
  const queryToken = url.searchParams.get("token")?.trim();
  const token = bearer || headerToken || queryToken || "";
  if (!token) return false;
  return safeEqualText(token, endpoint.secret);
}

function maskSecret(secret: string): string {
  if (secret.length <= 8) return "****";
  return `${secret.slice(0, 4)}…${secret.slice(-4)}`;
}

function endpointUrl(baseUrl: string | undefined, webhookPath: string, id: string): string {
  const path = `${webhookPath}/${id}`;
  const cleanBase = baseUrl?.trim().replace(/\/+$/, "");
  return cleanBase ? `${cleanBase}${path}` : path;
}

export default definePlugin({
  id: "webhook-ingress",
  name: "Webhook Ingress",
  description: "Receive authenticated HTTP webhooks from external monitors (Uptime Kuma, Changedetection, Grafana, scripts) to wake persistent goals and/or push chat notifications.",
  names: { "zh-CN": "Webhook 接收器" },
  descriptions: { "zh-CN": "接收外部监控服务或脚本发来的 Webhook，通过身份验证后唤醒长期目标或向会话推送通知。" },
  version: "1.0.3",
  risk: "standard",
  category: "utility",
  permissions: {
    tools: ["webhook_create", "webhook_delete", "webhook_list", "webhook_recent"],
    storage: ["plugin"],
    automation: ["notify", "webhook"],
  },
  configSchema,
  setup(api) {
    const loadEndpoints = (): Record<string, WebhookEndpoint> =>
      api.storage.get<Record<string, WebhookEndpoint>>(ENDPOINTS_KEY) ?? {};

    const saveEndpoints = (map: Record<string, WebhookEndpoint>): void => {
      api.storage.set(ENDPOINTS_KEY, map);
    };

    const appendRecent = (record: WebhookDeliveryRecord): void => {
      const list = api.storage.get<WebhookDeliveryRecord[]>(RECENT_KEY) ?? [];
      list.unshift(record);
      api.storage.set(RECENT_KEY, list.slice(0, api.config.maxRecentLogs));
    };

    const checkAndRecordDedup = (endpointId: string, bodyHash: string, windowSec: number): boolean => {
      if (windowSec <= 0) return false;
      const now = Date.now();
      const map = api.storage.get<Record<string, { hash: string; at: number }>>(DEDUP_KEY) ?? {};
      const prev = map[endpointId];
      if (prev && prev.hash === bodyHash && now - prev.at < windowSec * 1000) {
        return true;
      }
      map[endpointId] = { hash: bodyHash, at: now };
      api.storage.set(DEDUP_KEY, map);
      return false;
    };

    /** A delivery that failed is forgotten, so the sender's retry is not taken for a duplicate. */
    const forgetDedup = (endpointId: string, bodyHash: string): void => {
      const map = api.storage.get<Record<string, { hash: string; at: number }>>(DEDUP_KEY) ?? {};
      if (map[endpointId]?.hash !== bodyHash) return;
      delete map[endpointId];
      api.storage.set(DEDUP_KEY, map);
    };

    // ---- inbound HTTP handler: /webhooks/plugin/webhook-ingress/<endpointId> ----
    api.webhook(async (req) => {
      const url = new URL(req.url);
      const subPath = url.pathname.slice(api.webhookPath.length).replace(/^\/+/, "");
      const endpointId = subPath.split("/")[0] ?? "";
      if (!endpointId || !ENDPOINT_ID_RE.test(endpointId)) {
        return Response.json({ error: "Unknown webhook endpoint" }, { status: 404 });
      }
      const endpoints = loadEndpoints();
      const endpoint = endpoints[endpointId];
      if (!endpoint) {
        return Response.json({ error: "Unknown webhook endpoint" }, { status: 404 });
      }

      const rawBody = req.method === "GET" ? "" : await req.text();
      if (!verifyRequest(req, url, rawBody, endpoint)) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }

      if (req.method === "GET") {
        return Response.json({
          ok: true,
          id: endpoint.id,
          mode: endpoint.mode,
          webhookTag: endpoint.webhookTag ?? null,
        });
      }

      const bodyHash = sha256Hex(rawBody);
      const deduplicated = checkAndRecordDedup(endpoint.id, bodyHash, endpoint.dedupWindowSec);
      const formatted = formatWebhookPayload(rawBody, req.headers.get("content-type") ?? "", endpoint.title);

      let goalsWoken = 0;
      let notified = false;
      if (!deduplicated) {
        if ((endpoint.mode === "goal" || endpoint.mode === "both") && endpoint.webhookTag) {
          goalsWoken = api.goals.emitWebhook(endpoint.webhookTag, formatted.goalContext);
        }
        if ((endpoint.mode === "notify" || endpoint.mode === "both") && endpoint.scopeKey) {
          try {
            notified = await api.notify.sendMarkdown(endpoint.scopeKey, formatted.markdown);
          } catch (err) {
            forgetDedup(endpoint.id, bodyHash);
            throw err;
          }
        }
      }

      appendRecent({
        ts: Date.now(),
        endpointId: endpoint.id,
        mode: endpoint.mode,
        goalsWoken,
        notified,
        deduplicated,
        preview: formatted.preview,
      });

      api.log.info("webhook processed", {
        endpointId: endpoint.id,
        mode: endpoint.mode,
        goalsWoken,
        notified,
        deduplicated,
      });

      return Response.json({
        ok: true,
        id: endpoint.id,
        mode: endpoint.mode,
        goalsWoken,
        notified,
        deduplicated,
      });
    });

    // ---- owner-only chat tools ----
    api.tool(defineTool({
      name: "webhook_create",
      description: "Create or update an inbound webhook endpoint (owner-only). Can push notifications directly to a chat, wake persistent goals matching webhookTag, or both.",
      schema: z.object({
        id: z.string().regex(ENDPOINT_ID_RE, "id must be 2-48 lowercase letters, digits, '-' or '_'"),
        title: z.string().trim().min(1).max(100).optional(),
        mode: z.enum(["notify", "goal", "both"]).default("both"),
        webhookTag: z.string().trim().min(1).max(120).optional(),
        scopeKey: z.string().trim().min(1).max(200).optional(),
        authMode: z.enum(["bearer", "hmac-sha256"]).default("bearer"),
        dedupWindowSec: z.number().int().min(0).max(86_400).optional(),
        rotateSecret: z.boolean().optional(),
      }),
      anyOf: ["task", "system"],
      async execute(args, ctx) {
        requireOwner(ctx);
        const endpoints = loadEndpoints();
        const existing = endpoints[args.id];
        if (!existing && Object.keys(endpoints).length >= MAX_ENDPOINTS) {
          throw new PluginToolError(`At most ${MAX_ENDPOINTS} inbound webhook endpoints can be created.`);
        }

        const mode = args.mode;
        const scopeKey = mode === "goal" ? undefined : (args.scopeKey ?? existing?.scopeKey ?? ctx.chat.scopeKey);
        const webhookTag = mode === "notify" ? undefined : (args.webhookTag ?? existing?.webhookTag ?? args.id);
        const secret = (!existing || args.rotateSecret) ? randomBytes(24).toString("hex") : existing.secret;

        const next: WebhookEndpoint = {
          id: args.id,
          title: args.title ?? existing?.title ?? args.id,
          secret,
          authMode: args.authMode,
          mode,
          ...(scopeKey ? { scopeKey } : {}),
          ...(webhookTag ? { webhookTag } : {}),
          dedupWindowSec: args.dedupWindowSec ?? existing?.dedupWindowSec ?? api.config.defaultDedupSec,
          createdAt: existing?.createdAt ?? Date.now(),
        };
        endpoints[args.id] = next;
        saveEndpoints(endpoints);

        const url = endpointUrl(api.config.publicBaseUrl, api.webhookPath, next.id);
        return {
          created: !existing,
          id: next.id,
          title: next.title,
          url,
          mode: next.mode,
          scopeKey: next.scopeKey ?? null,
          webhookTag: next.webhookTag ?? null,
          authMode: next.authMode,
          dedupWindowSec: next.dedupWindowSec,
          secret: (!existing || args.rotateSecret) ? secret : maskSecret(secret),
          note: (!existing || args.rotateSecret)
            ? "Store this secret safely; webhook_list will only show a masked prefix from now on."
            : "The existing secret is kept (pass rotateSecret: true to rotate it).",
        };
      },
    }));

    api.tool(defineTool({
      name: "webhook_list",
      description: "List all configured inbound webhook endpoints with masked secrets (owner-only).",
      schema: z.object({}),
      anyOf: ["task", "system"],
      async execute(_args, ctx) {
        requireOwner(ctx);
        const endpoints = Object.values(loadEndpoints()).sort((a, b) => a.id.localeCompare(b.id));
        return {
          total: endpoints.length,
          endpoints: endpoints.map((e) => ({
            id: e.id,
            title: e.title,
            url: endpointUrl(api.config.publicBaseUrl, api.webhookPath, e.id),
            mode: e.mode,
            scopeKey: e.scopeKey ?? null,
            webhookTag: e.webhookTag ?? null,
            authMode: e.authMode,
            dedupWindowSec: e.dedupWindowSec,
            secretMasked: maskSecret(e.secret),
          })),
        };
      },
    }));

    api.tool(defineTool({
      name: "webhook_delete",
      description: "Delete an inbound webhook endpoint by id (owner-only).",
      schema: z.object({
        id: z.string().regex(ENDPOINT_ID_RE),
      }),
      anyOf: ["task", "system"],
      async execute({ id }, ctx) {
        requireOwner(ctx);
        const endpoints = loadEndpoints();
        if (!endpoints[id]) return { deleted: false, id };
        delete endpoints[id];
        saveEndpoints(endpoints);
        return { deleted: true, id };
      },
    }));

    api.tool(defineTool({
      name: "webhook_recent",
      description: "Inspect recent inbound webhook deliveries (owner-only).",
      schema: z.object({
        endpointId: z.string().regex(ENDPOINT_ID_RE).optional(),
        limit: z.number().int().min(1).max(50).default(10),
      }),
      anyOf: ["task", "system"],
      async execute({ endpointId, limit }, ctx) {
        requireOwner(ctx);
        const all = api.storage.get<WebhookDeliveryRecord[]>(RECENT_KEY) ?? [];
        const filtered = endpointId ? all.filter((r) => r.endpointId === endpointId) : all;
        return {
          total: filtered.length,
          deliveries: filtered.slice(0, limit),
        };
      },
    }));
  },
});
