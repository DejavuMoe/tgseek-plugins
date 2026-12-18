import { mdLink, mdText } from "@tgseek/sdk";

export interface FormattedWebhook {
  markdown: string;
  goalContext: string;
  preview: string;
}

function asString(v: unknown): string | undefined {
  if (typeof v === "string") {
    const t = v.trim();
    return t || undefined;
  }
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return undefined;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function pickString(obj: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const k of keys) {
    const v = asString(obj[k]);
    if (v) return v;
  }
  return undefined;
}

function formatJsonObject(obj: Record<string, unknown>, fallbackTitle: string): {
  title: string;
  status?: string;
  body: string;
  url?: string;
} {
  // Uptime Kuma shape: { heartbeat: { status, msg }, monitor: { name, url }, msg }
  if (isRecord(obj.monitor) && isRecord(obj.heartbeat)) {
    const name = asString(obj.monitor.name) ?? fallbackTitle;
    const rawStatus = obj.heartbeat.status;
    const status = rawStatus === 1 ? "UP" : rawStatus === 0 ? "DOWN" : asString(rawStatus);
    const body = asString(obj.msg) ?? asString(obj.heartbeat.msg) ?? JSON.stringify(obj);
    const url = asString(obj.monitor.url);
    return { title: name, status, body, url };
  }

  // Alertmanager / Grafana shape: { status, commonLabels, commonAnnotations, externalURL, alerts: [...] }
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

  // Generic / Changedetection.io / custom JSON
  const title = pickString(obj, ["title", "watch_title", "subject", "event", "name"]) ?? fallbackTitle;
  const status = pickString(obj, ["status", "state", "level", "severity"]);
  const body = pickString(obj, ["message", "msg", "text", "body", "content", "description", "diff", "current_snapshot"])
    ?? JSON.stringify(obj, null, 2);
  const url = pickString(obj, ["url", "watch_url", "link", "href"]);
  return { title, status, body, url };
}

export function formatWebhookPayload(
  rawBody: string,
  contentType: string,
  endpointTitle: string,
): FormattedWebhook {
  const trimmed = rawBody.trim();
  let title = endpointTitle;
  let status: string | undefined;
  let body = trimmed || "(empty payload)";
  let url: string | undefined;

  const looksJson = contentType.toLowerCase().includes("json") || trimmed.startsWith("{") || trimmed.startsWith("[");
  if (looksJson && trimmed) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) {
        const extracted = formatJsonObject(parsed, endpointTitle);
        title = extracted.title;
        status = extracted.status;
        body = extracted.body;
        url = extracted.url;
      } else {
        body = JSON.stringify(parsed, null, 2);
      }
    } catch {
      // Treat as plain text if JSON parsing fails.
    }
  } else if (contentType.toLowerCase().includes("application/x-www-form-urlencoded") && trimmed) {
    const params = new URLSearchParams(trimmed);
    const obj: Record<string, string> = {};
    for (const [k, v] of params.entries()) obj[k] = v;
    if (Object.keys(obj).length > 0) {
      const extracted = formatJsonObject(obj, endpointTitle);
      title = extracted.title;
      status = extracted.status;
      body = extracted.body;
      url = extracted.url;
    }
  }

  const clippedBody = body.length > 2500 ? `${body.slice(0, 2500)}…` : body;
  const header = status ? `**${mdText(title, 120)}** \`[${mdText(status, 40)}]\`` : `**${mdText(title, 120)}**`;
  const lines = [header, "", clippedBody];
  if (url && /^https?:\/\//i.test(url)) {
    lines.push("", mdLink("查看链接", url));
  }
  const markdown = lines.join("\n");

  const ctxLines = [
    `Title: ${title}`,
    ...(status ? [`Status: ${status}`] : []),
    ...(url ? [`Link: ${url}`] : []),
    `Body:\n${clippedBody}`,
  ];
  const goalContext = ctxLines.join("\n").slice(0, 3800);
  const clip = (value: string, limit: number) => Array.from(value).slice(0, limit).join("");
  const preview = `${clip(title, 120)}${status ? ` [${clip(status, 40)}]` : ""}: ${clip(clippedBody.replace(/\s+/g, " "), 140)}`;

  return { markdown, goalContext, preview };
}
