// @bun
// plugins/webhook-ingress/src/index.ts
import { createHmac, randomBytes, timingSafeEqual } from "crypto";
import { definePlugin, defineTool, PluginToolError, sha256Hex, z } from "@tgseek/sdk";

// plugins/webhook-ingress/src/format.ts
import { mdLink, mdText } from "@tgseek/sdk";
function asString(v) {
  if (typeof v === "string") {
    const t = v.trim();
    return t || undefined;
  }
  if (typeof v === "number" || typeof v === "boolean")
    return String(v);
  return;
}
function isRecord(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function pickString(obj, keys) {
  for (const k of keys) {
    const v = asString(obj[k]);
    if (v)
      return v;
  }
  return;
}
function formatJsonObject(obj, fallbackTitle) {
  if (isRecord(obj.monitor) && isRecord(obj.heartbeat)) {
    const name = asString(obj.monitor.name) ?? fallbackTitle;
    const rawStatus = obj.heartbeat.status;
    const status = rawStatus === 1 ? "UP" : rawStatus === 0 ? "DOWN" : asString(rawStatus);
    const body = asString(obj.msg) ?? asString(obj.heartbeat.msg) ?? JSON.stringify(obj);
    const url = asString(obj.monitor.url);
    return { title: name, status, body, url };
  }
  if (Array.isArray(obj.alerts) && obj.alerts.length > 0) {
    const first = isRecord(obj.alerts[0]) ? obj.alerts[0] : {};
    const ann = isRecord(obj.commonAnnotations) ? obj.commonAnnotations : isRecord(first.annotations) ? first.annotations : {};
    const labels = isRecord(obj.commonLabels) ? obj.commonLabels : isRecord(first.labels) ? first.labels : {};
    const title = pickString(labels, ["alertname", "service", "instance"]) ?? fallbackTitle;
    const status = pickString(obj, ["status", "state"]);
    const body = pickString(ann, ["summary", "description", "message"]) ?? `${obj.alerts.length} alert(s)`;
    const url = pickString(obj, ["externalURL", "ruleUrl"]);
    return { title, status, body, url };
  }
  const title = pickString(obj, ["title", "watch_title", "subject", "event", "name"]) ?? fallbackTitle;
  const status = pickString(obj, ["status", "state", "level", "severity"]);
  const body = pickString(obj, ["message", "msg", "text", "body", "content", "description", "diff", "current_snapshot"]) ?? JSON.stringify(obj, null, 2);
  const url = pickString(obj, ["url", "watch_url", "link", "href"]);
  return { title, status, body, url };
}
function formatWebhookPayload(rawBody, contentType, endpointTitle) {
  const trimmed = rawBody.trim();
  let title = endpointTitle;
  let status;
  let body = trimmed || "(empty payload)";
  let url;
  const looksJson = contentType.toLowerCase().includes("json") || trimmed.startsWith("{") || trimmed.startsWith("[");
  if (looksJson && trimmed) {
    try {
      const parsed = JSON.parse(trimmed);
      if (isRecord(parsed)) {
        const extracted = formatJsonObject(parsed, endpointTitle);
        title = extracted.title;
        status = extracted.status;
        body = extracted.body;
        url = extracted.url;
      } else {
        body = JSON.stringify(parsed, null, 2);
      }
    } catch {}
  } else if (contentType.toLowerCase().includes("application/x-www-form-urlencoded") && trimmed) {
    const params = new URLSearchParams(trimmed);
    const obj = {};
    for (const [k, v] of params.entries())
      obj[k] = v;
    if (Object.keys(obj).length > 0) {
      const extracted = formatJsonObject(obj, endpointTitle);
      title = extracted.title;
      status = extracted.status;
      body = extracted.body;
      url = extracted.url;
    }
  }
  const clippedBody = body.length > 2500 ? `${body.slice(0, 2500)}\u2026` : body;
  const header = status ? `**${mdText(title, 120)}** \`[${mdText(status, 40)}]\`` : `**${mdText(title, 120)}**`;
  const lines = [header, "", clippedBody];
  if (url && /^https?:\/\//i.test(url)) {
    lines.push("", mdLink("\u67E5\u770B\u94FE\u63A5", url));
  }
  const markdown = lines.join(`
`);
  const ctxLines = [
    `Title: ${title}`,
    ...status ? [`Status: ${status}`] : [],
    ...url ? [`Link: ${url}`] : [],
    `Body:
${clippedBody}`
  ];
  const goalContext = ctxLines.join(`
`).slice(0, 3800);
  const clip = (value, limit) => Array.from(value).slice(0, limit).join("");
  const preview = `${clip(title, 120)}${status ? ` [${clip(status, 40)}]` : ""}: ${clip(clippedBody.replace(/\s+/g, " "), 140)}`;
  return { markdown, goalContext, preview };
}

// plugins/webhook-ingress/src/index.ts
var ENDPOINT_ID_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/;
var ENDPOINTS_KEY = "endpoints";
var RECENT_KEY = "recent";
var DEDUP_KEY = "dedup";
var MAX_ENDPOINTS = 50;
var STORAGE_BUDGET = 56000;
var PENDING_LEASE_SEC = 120;
function sameTarget(a, b) {
  return a.mode === b.mode && a.scopeKey === b.scopeKey && a.webhookTag === b.webhookTag;
}
var configSchema = z.object({
  publicBaseUrl: z.string().trim().optional(),
  defaultDedupSec: z.number().int().min(0).max(86400).default(60),
  maxRecentLogs: z.number().int().min(5).max(100).default(30)
});
function requireOwner(ctx) {
  if (!ctx.caller.isOwner) {
    throw new PluginToolError("Only the bot owner can manage inbound webhooks.");
  }
}
function safeEqualText(a, b) {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length)
    return false;
  return timingSafeEqual(bufA, bufB);
}
function verifyRequest(req, url, rawBody, endpoint) {
  if (endpoint.authMode === "hmac-sha256") {
    const sigHeader = req.headers.get("x-hub-signature-256") ?? req.headers.get("x-webhook-signature") ?? "";
    const provided = sigHeader.trim().replace(/^sha256=/i, "").toLowerCase();
    if (!provided || !/^[a-f0-9]{64}$/.test(provided))
      return false;
    const expected = createHmac("sha256", endpoint.secret).update(rawBody).digest("hex");
    return safeEqualText(provided, expected);
  }
  const auth = req.headers.get("authorization") ?? "";
  const bearer = /^Bearer\s+(.+)$/i.exec(auth.trim())?.[1]?.trim();
  const headerToken = req.headers.get("x-webhook-token")?.trim();
  const queryToken = url.searchParams.get("token")?.trim();
  const token = bearer || headerToken || queryToken || "";
  if (!token)
    return false;
  return safeEqualText(token, endpoint.secret);
}
function maskSecret(secret) {
  if (secret.length <= 8)
    return "****";
  return `${secret.slice(0, 4)}\u2026${secret.slice(-4)}`;
}
function endpointUrl(baseUrl, webhookPath, id) {
  const path = `${webhookPath}/${id}`;
  const cleanBase = baseUrl?.trim().replace(/\/+$/, "");
  return cleanBase ? `${cleanBase}${path}` : path;
}
var src_default = definePlugin({
  id: "webhook-ingress",
  name: "Webhook Ingress",
  description: "Receive authenticated HTTP webhooks from external monitors (Uptime Kuma, Changedetection, Grafana, scripts) to wake persistent goals and/or push chat notifications.",
  names: { "zh-CN": "Webhook \u63A5\u6536\u5668" },
  descriptions: { "zh-CN": "\u63A5\u6536\u5916\u90E8\u76D1\u63A7\u670D\u52A1\u6216\u811A\u672C\u53D1\u6765\u7684 Webhook\uFF0C\u901A\u8FC7\u8EAB\u4EFD\u9A8C\u8BC1\u540E\u5524\u9192\u957F\u671F\u76EE\u6807\u6216\u5411\u4F1A\u8BDD\u63A8\u9001\u901A\u77E5\u3002" },
  version: "1.0.5",
  risk: "standard",
  category: "utility",
  permissions: {
    tools: ["webhook_create", "webhook_delete", "webhook_list", "webhook_recent"],
    storage: ["plugin"],
    automation: ["notify", "webhook"]
  },
  configSchema,
  setup(api) {
    const loadEndpoints = () => api.storage.get(ENDPOINTS_KEY) ?? {};
    const saveEndpoints = (map) => {
      api.storage.set(ENDPOINTS_KEY, map);
    };
    const appendRecent = (record) => {
      try {
        const list = [record, ...api.storage.get(RECENT_KEY) ?? []].slice(0, api.config.maxRecentLogs);
        let size = 2;
        const end = list.findIndex((item) => (size += Buffer.byteLength(JSON.stringify(item)) + 1) > STORAGE_BUDGET);
        api.storage.set(RECENT_KEY, end < 0 ? list : list.slice(0, end));
      } catch {
        api.log.warn("Could not save webhook history");
      }
    };
    const receipts = (clear) => {
      const map = api.storage.get(DEDUP_KEY) ?? {};
      const endpoints = loadEndpoints();
      const now = Date.now();
      for (const [key, value] of Object.entries(map)) {
        const id = key.split(":")[0];
        if (id === clear || !Object.hasOwn(endpoints, id) || !(value.expires > now))
          delete map[key];
      }
      return map;
    };
    const reserve = (key) => {
      const map = receipts();
      const prev = map[key];
      if (prev?.pending)
        return null;
      const receipt = {
        attempt: randomBytes(12).toString("hex"),
        expires: Date.now() + PENDING_LEASE_SEC * 1000,
        pending: true,
        goal: prev?.goal ?? false,
        notify: prev?.notify ?? false
      };
      delete map[key];
      map[key] = receipt;
      let bytes = Buffer.byteLength(JSON.stringify(map));
      for (const [oldest, value] of Object.entries(map)) {
        if (bytes <= STORAGE_BUDGET)
          break;
        if (value.pending)
          continue;
        bytes -= Buffer.byteLength(JSON.stringify({ [oldest]: value })) - 1;
        delete map[oldest];
      }
      if (bytes > STORAGE_BUDGET)
        return null;
      api.storage.set(DEDUP_KEY, map);
      return { receipt, previousExpiry: prev?.expires };
    };
    api.webhook(async (req) => {
      const url = new URL(req.url);
      const subPath = url.pathname.slice(api.webhookPath.length).replace(/^\/+/, "");
      const endpointId = subPath.split("/")[0] ?? "";
      if (!endpointId || !ENDPOINT_ID_RE.test(endpointId)) {
        return Response.json({ error: "Unknown webhook endpoint" }, { status: 404 });
      }
      if (req.method !== "POST" && req.method !== "GET") {
        return new Response("method not allowed", { status: 405, headers: { Allow: "POST, GET" } });
      }
      const endpoints = loadEndpoints();
      const endpoint = Object.hasOwn(endpoints, endpointId) ? endpoints[endpointId] : undefined;
      if (!endpoint) {
        return Response.json({ error: "Unknown webhook endpoint" }, { status: 404 });
      }
      const rawBody = new Uint8Array(await req.arrayBuffer());
      if (!verifyRequest(req, url, rawBody, endpoint)) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }
      if (req.method === "GET") {
        return Response.json({
          ok: true,
          id: endpoint.id,
          mode: endpoint.mode,
          webhookTag: endpoint.webhookTag ?? null
        });
      }
      const current = loadEndpoints()[endpointId];
      if (!current || current.secret !== endpoint.secret || !sameTarget(current, endpoint))
        return Response.json({ error: "Endpoint changed" }, { status: 409 });
      const formatted = formatWebhookPayload(new TextDecoder().decode(rawBody), req.headers.get("content-type") ?? "", endpoint.title);
      const key = `${endpointId}:${sha256Hex(rawBody)}`;
      const reservation = reserve(key);
      if (!reservation)
        return Response.json({ error: "Delivery busy" }, { status: 503 });
      const { receipt, previousExpiry } = reservation;
      const goal = endpoint.mode !== "notify" && !receipt.goal;
      const notify = endpoint.mode !== "goal" && !receipt.notify;
      const deduplicated = !goal && !notify;
      let goalsWoken = 0;
      let notified = false;
      try {
        if (goal && endpoint.webhookTag) {
          goalsWoken = api.goals.emitWebhook(endpoint.webhookTag, formatted.goalContext);
          receipt.goal = true;
        }
        if (notify && endpoint.scopeKey) {
          notified = await api.notify.sendMarkdown(endpoint.scopeKey, formatted.markdown);
          receipt.notify = notified;
        }
      } finally {
        const map = receipts();
        if (map[key]?.attempt === receipt.attempt) {
          const partial = endpoint.mode === "both" && receipt.goal && !receipt.notify;
          const ttl = partial ? endpoint.dedupWindowSec || 60 : endpoint.dedupWindowSec;
          if (!ttl || !receipt.goal && !receipt.notify)
            delete map[key];
          else
            map[key] = { ...receipt, pending: false, expires: deduplicated ? previousExpiry : Date.now() + ttl * 1000 };
          api.storage.set(DEDUP_KEY, map);
        }
      }
      appendRecent({
        ts: Date.now(),
        endpointId: endpoint.id,
        mode: endpoint.mode,
        goalsWoken,
        notified,
        deduplicated,
        preview: formatted.preview
      });
      if (notify && !notified)
        return Response.json({ error: "Notification unavailable" }, { status: 503 });
      api.log.info("webhook processed", {
        endpointId: endpoint.id,
        mode: endpoint.mode,
        goalsWoken,
        notified,
        deduplicated
      });
      return Response.json({
        ok: true,
        id: endpoint.id,
        mode: endpoint.mode,
        goalsWoken,
        notified,
        deduplicated
      });
    });
    api.tool(defineTool({
      name: "webhook_create",
      description: "Create or update an inbound webhook endpoint (owner-only). Can push notifications directly to a chat, wake persistent goals matching webhookTag, or both.",
      schema: z.object({
        id: z.string().regex(ENDPOINT_ID_RE, "id must be 2-48 lowercase letters, digits, '-' or '_'"),
        title: z.string().trim().min(1).max(100).optional(),
        mode: z.enum(["notify", "goal", "both"]).optional(),
        webhookTag: z.string().trim().min(1).max(120).optional(),
        scopeKey: z.string().trim().min(1).max(200).optional(),
        authMode: z.enum(["bearer", "hmac-sha256"]).optional(),
        dedupWindowSec: z.number().int().min(0).max(86400).optional(),
        rotateSecret: z.boolean().optional()
      }),
      anyOf: ["task", "system"],
      async execute(args, ctx) {
        requireOwner(ctx);
        const endpoints = loadEndpoints();
        const existing = Object.hasOwn(endpoints, args.id) ? endpoints[args.id] : undefined;
        if (!existing && Object.keys(endpoints).length >= MAX_ENDPOINTS) {
          throw new PluginToolError(`At most ${MAX_ENDPOINTS} inbound webhook endpoints can be created.`);
        }
        const mode = args.mode ?? existing?.mode ?? "both";
        const scopeKey = mode === "goal" ? undefined : args.scopeKey ?? existing?.scopeKey ?? ctx.chat.scopeKey;
        const webhookTag = mode === "notify" ? undefined : args.webhookTag ?? existing?.webhookTag ?? args.id;
        const secret = !existing || args.rotateSecret ? randomBytes(24).toString("hex") : existing.secret;
        const next = {
          id: args.id,
          title: args.title ?? existing?.title ?? args.id,
          secret,
          authMode: args.authMode ?? existing?.authMode ?? "bearer",
          mode,
          ...scopeKey ? { scopeKey } : {},
          ...webhookTag ? { webhookTag } : {},
          dedupWindowSec: args.dedupWindowSec ?? existing?.dedupWindowSec ?? api.config.defaultDedupSec,
          createdAt: existing?.createdAt ?? Date.now()
        };
        if (!existing || !sameTarget(existing, next))
          api.storage.set(DEDUP_KEY, receipts(args.id));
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
          secret: !existing || args.rotateSecret ? secret : maskSecret(secret),
          note: !existing || args.rotateSecret ? "Store this secret safely; webhook_list will only show a masked prefix from now on." : "The existing secret is kept (pass rotateSecret: true to rotate it)."
        };
      }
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
            secretMasked: maskSecret(e.secret)
          }))
        };
      }
    }));
    api.tool(defineTool({
      name: "webhook_delete",
      description: "Delete an inbound webhook endpoint by id (owner-only).",
      schema: z.object({
        id: z.string().regex(ENDPOINT_ID_RE)
      }),
      anyOf: ["task", "system"],
      async execute({ id }, ctx) {
        requireOwner(ctx);
        const endpoints = loadEndpoints();
        if (!Object.hasOwn(endpoints, id))
          return { deleted: false, id };
        api.storage.set(DEDUP_KEY, receipts(id));
        delete endpoints[id];
        saveEndpoints(endpoints);
        return { deleted: true, id };
      }
    }));
    api.tool(defineTool({
      name: "webhook_recent",
      description: "Inspect recent inbound webhook deliveries (owner-only).",
      schema: z.object({
        endpointId: z.string().regex(ENDPOINT_ID_RE).optional(),
        limit: z.number().int().min(1).max(50).default(10)
      }),
      anyOf: ["task", "system"],
      async execute({ endpointId, limit }, ctx) {
        requireOwner(ctx);
        const all = api.storage.get(RECENT_KEY) ?? [];
        const filtered = endpointId ? all.filter((r) => r.endpointId === endpointId) : all;
        return {
          total: filtered.length,
          deliveries: filtered.slice(0, limit)
        };
      }
    }));
  }
});
export {
  src_default as default
};
