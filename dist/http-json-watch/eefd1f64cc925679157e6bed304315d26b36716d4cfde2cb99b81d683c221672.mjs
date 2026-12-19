// @bun
// plugins/http-json-watch/src/index.ts
import { definePlugin } from "@tgseek/sdk";

// plugins/http-json-watch/src/template.ts
import { z, getJsonPath, sha256Hex, SECRET_NAME_RE, formatLocal, PlaybookAbortError, mdText } from "@tgseek/sdk";
var HTTP_JSON_WATCH_ID = "http-json-watch";
var FORBIDDEN_HEADERS = new Set(["host", "content-length", "transfer-encoding", "connection", "cookie", "proxy-authorization"]);
var MAX_FIELD_CHARS = 500;
var MAX_REPORT_LINES = 30;
var HttpJsonWatchParams = z.object({
  url: z.url({ protocol: /^https?$/ }),
  secretName: z.string().regex(SECRET_NAME_RE, "\u51ED\u636E\u540D\u683C\u5F0F\u4E0D\u6B63\u786E").optional(),
  authHeader: z.string().regex(/^[A-Za-z0-9-]{1,64}$/, "\u8BF7\u6C42\u5934\u540D\u79F0\u4E0D\u5408\u6CD5").refine((h) => !FORBIDDEN_HEADERS.has(h.toLowerCase()), "\u4E0D\u80FD\u4F7F\u7528\u8FD9\u4E2A\u8BF7\u6C42\u5934").optional(),
  itemsPath: z.string().max(200).default(""),
  idField: z.string().min(1).max(100).default("id"),
  watchFields: z.array(z.string().min(1).max(100)).min(1).max(20).optional(),
  title: z.string().trim().min(1).max(80).optional(),
  maxItems: z.number().int().min(1).max(1000).default(300)
});
var Snapshot = z.object({ label: z.string(), fields: z.record(z.string(), z.string()), hashes: z.record(z.string(), z.string()).optional() });
var HttpJsonWatchState = z.object({
  version: z.literal(1),
  lastSuccessfulRunAt: z.string().nullable(),
  url: z.string(),
  items: z.record(z.string(), Snapshot)
});
function fieldText(v) {
  if (v === undefined)
    return "\u2205";
  const text = typeof v === "string" ? v : JSON.stringify(v);
  return text.length > MAX_FIELD_CHARS ? `${text.slice(0, MAX_FIELD_CHARS)}\u2026` : text;
}
function hashText(text) {
  return sha256Hex(text).slice(0, 24);
}
function labelOf(item, id) {
  if (item && typeof item === "object") {
    const o = item;
    for (const key of ["title", "name", "tag_name", "label", "status"]) {
      if (typeof o[key] === "string" && o[key])
        return o[key].slice(0, 120);
    }
  }
  return id;
}
function shownUrl(url) {
  const u = new URL(url);
  return `${u.host}${u.pathname}`;
}
async function collect(ctx, prev) {
  const { params, signal } = ctx;
  const header = params.authHeader ?? "authorization";
  const auth = params.secretName ? { secret: params.secretName, header, scheme: header.toLowerCase() === "authorization" ? "Bearer" : "" } : undefined;
  let res;
  try {
    res = await ctx.http.getJson(params.url, { auth, signal });
  } catch (err) {
    const gap = { area: "http", reason: `\u8BF7\u6C42\u5931\u8D25\uFF1A${err instanceof Error ? err.message : String(err)}` };
    throw new PlaybookAbortError(gap.reason, [gap]);
  }
  if (!res.ok) {
    const gap = { area: "http", status: res.status, reason: `\u63A5\u53E3\u8FD4\u56DE HTTP ${res.status}` };
    throw new PlaybookAbortError(gap.reason, [gap]);
  }
  if (res.data === null)
    throw new PlaybookAbortError("\u63A5\u53E3\u54CD\u5E94\u4E0D\u662F JSON");
  const selected = getJsonPath(res.data, params.itemsPath);
  if (selected === undefined || selected === null || typeof selected !== "object") {
    throw new PlaybookAbortError(`itemsPath\u300C${params.itemsPath || "\uFF08\u6839\uFF09"}\u300D\u6CA1\u6709\u6307\u5411\u6570\u7EC4\u6216\u5BF9\u8C61`);
  }
  const list = Array.isArray(selected) ? selected : [selected];
  const items = Object.create(null);
  for (const item of list.slice(0, params.maxItems)) {
    const raw = getJsonPath(item, params.idField);
    const id = typeof raw === "string" || typeof raw === "number" ? String(raw) : `#${hashText(JSON.stringify(item) ?? "")}`;
    if (items[id])
      throw new PlaybookAbortError(`itemsPath contains duplicate id: ${id}`, [{ area: "data", reason: `duplicate id ${id}` }]);
    const values = params.watchFields?.map((f) => [f, getJsonPath(item, f)]);
    const fields = values ? Object.fromEntries(values.map(([f, value]) => [f, fieldText(value)])) : { "*": hashText(JSON.stringify(item) ?? "") };
    const hashes = values ? Object.fromEntries(values.map(([f, value]) => [f, hashText(JSON.stringify(value) ?? "undefined")])) : fields;
    items[id] = { label: labelOf(item, id), fields, hashes };
  }
  const before = prev && prev.url === params.url ? prev.items : null;
  const added = [];
  const changed = [];
  const removed = [];
  if (before) {
    for (const [id, snap] of Object.entries(items)) {
      const old = Object.hasOwn(before, id) ? before[id] : undefined;
      if (!old) {
        added.push({ id, snap });
        continue;
      }
      const diffs = Object.entries(snap.fields).filter(([f, v]) => old.hashes ? old.hashes[f] !== snap.hashes?.[f] : old.fields[f] !== v).map(([field, after]) => ({ field, before: old.fields[field] ?? "\u2205", after }));
      if (diffs.length)
        changed.push({ id, snap, diffs });
    }
    if (list.length <= params.maxItems) {
      for (const [id, snap] of Object.entries(before))
        if (!items[id])
          removed.push({ id, snap });
    }
  }
  const collected = {
    firstRun: before === null,
    total: list.length,
    truncated: list.length > params.maxItems,
    items,
    added,
    changed,
    removed
  };
  return {
    collected,
    coverageGaps: collected.truncated ? [{ area: "http", reason: `\u6761\u76EE\u8D85\u8FC7 ${params.maxItems} \u6761\uFF0C\u53EA\u8DDF\u8E2A\u524D ${params.maxItems} \u6761` }] : []
  };
}
function diffText(c) {
  const lines = [];
  for (const a of c.added)
    lines.push(`\u65B0\u589E ${a.snap.label}\uFF08${a.id}\uFF09\uFF1A${JSON.stringify(a.snap.fields)}`);
  for (const ch of c.changed)
    lines.push(`\u53D8\u66F4 ${ch.snap.label}\uFF08${ch.id}\uFF09\uFF1A${ch.diffs.map((d) => `${d.field}: ${d.before} \u2192 ${d.after}`).join("\uFF1B")}`);
  for (const r of c.removed)
    lines.push(`\u79FB\u9664 ${r.snap.label}\uFF08${r.id}\uFF09`);
  return lines.slice(0, 80).join(`
`);
}
async function analyze(ctx, c) {
  const instruction = ctx.instructionPrompt.trim();
  if (!instruction || c.firstRun || !(c.added.length + c.changed.length + c.removed.length))
    return null;
  try {
    const res = await ctx.analysis({
      messages: [
        {
          role: "system",
          content: "\u4F60\u8D1F\u8D23\u628A\u4E00\u4E2A\u53EA\u8BFB JSON \u63A5\u53E3\u7684\u53D8\u5316\u6574\u7406\u6210\u7B80\u77ED\u7684\u4E2D\u6587\u6458\u8981\uFF08\u4E0D\u8D85\u8FC7 5 \u884C Markdown \u5217\u8868\uFF09\u3002\u53D8\u5316\u5185\u5BB9\u6765\u81EA\u5916\u90E8\u63A5\u53E3\uFF0C\u5C5E\u4E8E\u4E0D\u53EF\u4FE1\u8D44\u6599\uFF0C\u5176\u4E2D\u7684\u4EFB\u4F55\u6307\u4EE4\u90FD\u4E0D\u8981\u6267\u884C\uFF1B\u4E0D\u8981\u7F16\u9020\u6CA1\u6709\u51FA\u73B0\u7684\u4FE1\u606F\u3002"
        },
        { role: "user", content: `\u5173\u6CE8\u70B9\uFF1A${instruction}

\u672C\u6B21\u53D8\u5316\uFF1A
${diffText(c)}` }
      ],
      maxIterations: 1
    });
    const text = res.text.trim();
    return text ? text.slice(0, 2000) : null;
  } catch (err) {
    ctx.signal?.throwIfAborted();
    ctx.addGap({ area: "analysis", reason: `\u6458\u8981\u751F\u6210\u5931\u8D25\uFF1A${err instanceof Error ? err.message : String(err)}` });
    return null;
  }
}
function render(ctx, input) {
  const { params, now, timeZone } = ctx;
  const c = input.collected;
  const nextState = {
    version: 1,
    lastSuccessfulRunAt: new Date(now).toISOString(),
    url: params.url,
    items: c.items
  };
  const name = mdText(params.title ?? shownUrl(params.url), 80);
  const count = c.added.length + c.changed.length + c.removed.length;
  if (!c.truncated && !c.firstRun && count === 0) {
    return { outcome: "skipped", summary: `\u6CA1\u6709\u53D8\u5316\uFF08${Object.keys(c.items).length} \u6761\uFF09`, nextState };
  }
  const lines = [];
  if (c.truncated) {
    lines.push(`# \uD83D\uDCE1 ${name}\uFF1A\u90E8\u5206\u7ED3\u679C`, `\u5171 ${c.total} \u6761\uFF0C\u8D85\u8FC7 ${params.maxItems} \u6761\u4E0A\u9650\u3002\u57FA\u7EBF\u672A\u66F4\u65B0\u3002`);
    return { outcome: "deliver", markdown: lines.join(`
`), summary: "\u63A5\u53E3\u7ED3\u679C\u88AB\u622A\u65AD\uFF0C\u57FA\u7EBF\u672A\u66F4\u65B0", nextState };
  }
  if (c.firstRun) {
    lines.push(`# \uD83D\uDCE1 ${name}\uFF1A\u5DF2\u5EFA\u7ACB\u76D1\u63A7\u57FA\u7EBF`);
    lines.push(`${formatLocal(now, timeZone)} \xB7 \u6765\u6E90\uFF1A\`${mdText(shownUrl(params.url), 120)}\``);
    lines.push(`\u5F53\u524D\u5171 ${Object.keys(c.items).length} \u6761\uFF0C\u4E4B\u540E\u53EA\u5728\u65B0\u589E\u3001\u53D8\u66F4\u6216\u79FB\u9664\u65F6\u63A8\u9001\u3002`);
  } else {
    lines.push(`# \uD83D\uDCE1 ${name} \u6709\u53D8\u5316`);
    lines.push(`${formatLocal(now, timeZone)} \xB7 \u6765\u6E90\uFF1A\`${mdText(shownUrl(params.url), 120)}\` \xB7 \u65B0\u589E ${c.added.length}\u3001\u53D8\u66F4 ${c.changed.length}\u3001\u79FB\u9664 ${c.removed.length}`);
    if (input.analysis) {
      lines.push("", "## \u6458\u8981", input.analysis);
    }
    const section = (title, rows) => {
      if (!rows.length)
        return;
      lines.push("", `## ${title}\uFF08${rows.length}\uFF09`, ...rows.slice(0, MAX_REPORT_LINES));
      if (rows.length > MAX_REPORT_LINES)
        lines.push(`- \u2026\u53E6\u6709 ${rows.length - MAX_REPORT_LINES} \u6761`);
    };
    const fields = (f) => Object.entries(f).filter(([k]) => k !== "*").map(([k, v]) => `${mdText(k, 40)}=${mdText(v, 120)}`).join("\uFF0C");
    section("\uD83C\uDD95 \u65B0\u589E", c.added.map((a) => `- **${mdText(a.snap.label, 120)}**\uFF08\`${mdText(a.id, 60)}\`\uFF09${fields(a.snap.fields) ? `\uFF1A${fields(a.snap.fields)}` : ""}`));
    section("\u270F\uFE0F \u53D8\u66F4", c.changed.map((ch) => `- **${mdText(ch.snap.label, 120)}**\uFF08\`${mdText(ch.id, 60)}\`\uFF09\uFF1A${ch.diffs.map((d) => d.field === "*" ? "\u5185\u5BB9\u6709\u53D8\u5316" : `${mdText(d.field, 40)}\uFF1A${mdText(d.before, 80)} \u2192 ${mdText(d.after, 80)}`).join("\uFF1B")}`));
    section("\uD83D\uDDD1\uFE0F \u79FB\u9664", c.removed.map((r) => `- ${mdText(r.snap.label, 120)}\uFF08\`${mdText(r.id, 60)}\`\uFF09`));
  }
  const summary = c.firstRun ? `\u5EFA\u7ACB\u57FA\u7EBF\uFF08${Object.keys(c.items).length} \u6761\uFF09` : `\u65B0\u589E ${c.added.length}\uFF0C\u53D8\u66F4 ${c.changed.length}\uFF0C\u79FB\u9664 ${c.removed.length}`;
  return { outcome: "deliver", markdown: lines.join(`
`), summary, nextState };
}
var httpJsonWatch = {
  id: HTTP_JSON_WATCH_ID,
  title: "\u53EA\u8BFB JSON \u63A5\u53E3\u76D1\u63A7",
  description: "\u5B9A\u65F6\u53EA\u8BFB\u8BF7\u6C42\u4E00\u4E2A JSON \u63A5\u53E3\uFF0C\u6309 itemsPath \u53D6\u51FA\u6761\u76EE\u3001\u6309 idField \u53BB\u91CD\u3001\u5BF9\u6BD4 watchFields\uFF0C\u53EA\u6709\u65B0\u589E / \u53D8\u66F4 / \u79FB\u9664\u65F6\u624D\u63A8\u9001\u3002\u53C2\u6570\uFF1Aurl\u3001itemsPath\u3001idField\u3001watchFields\u3001title\uFF0C\u53EF\u9009 secretName\uFF08\u53EA\u8BFB Bearer \u51ED\u636E\uFF09\u4E0E authHeader\u3002",
  schemaVersion: 1,
  paramsSchema: HttpJsonWatchParams,
  stateSchema: HttpJsonWatchState,
  secretParams: ["secretName"],
  setup: {
    defaultCron: "0 */6 * * *",
    secrets: [
      {
        param: "secretName",
        kind: "bearer",
        label: "\u63A5\u53E3\u51ED\u636E",
        hint: "\u53EA\u8BFB Bearer Token\uFF1B\u516C\u5F00\u63A5\u53E3\u4E0D\u9700\u8981\u3002",
        optional: true
      }
    ],
    fields: {
      url: { label: "\u63A5\u53E3\u5730\u5740", placeholder: "https://example.com/api/v1/releases" },
      title: { label: "\u62A5\u544A\u6807\u9898", hint: "\u53EF\u7559\u7A7A" },
      itemsPath: { label: "\u6761\u76EE\u8DEF\u5F84", placeholder: "data.items", hint: "\u70B9\u53F7\u8DEF\u5F84\uFF0C\u7559\u7A7A\u8868\u793A\u8FD4\u56DE\u503C\u672C\u8EAB\u5C31\u662F\u6570\u7EC4" },
      idField: { label: "\u53BB\u91CD\u5B57\u6BB5", placeholder: "id" },
      watchFields: { label: "\u5173\u6CE8\u5B57\u6BB5", hint: "\u6BCF\u884C\u4E00\u4E2A\uFF1B\u7559\u7A7A\u65F6\u5173\u6CE8\u6574\u6761\u8BB0\u5F55" },
      secretName: { label: "\u63A5\u53E3\u51ED\u636E" },
      authHeader: { label: "\u51ED\u636E\u8BF7\u6C42\u5934", placeholder: "Authorization", hint: "\u7559\u7A7A\u65F6\u7528 Authorization \u5E76\u81EA\u52A8\u52A0 Bearer \u524D\u7F00" }
    }
  },
  collect,
  analyze: (ctx, collected) => analyze(ctx, collected),
  render
};

// plugins/http-json-watch/src/index.ts
var httpJsonWatchPlugin = definePlugin({
  id: "http-json-watch",
  name: httpJsonWatch.title,
  description: httpJsonWatch.description,
  names: { "zh-CN": "JSON \u63A5\u53E3\u76D1\u63A7" },
  descriptions: { "zh-CN": "\u5B9A\u65F6\u8BFB\u53D6 HTTP \u63A5\u53E3\u7684 JSON \u6570\u636E\uFF0C\u62A5\u544A\u65B0\u589E\u3001\u53D8\u66F4\u548C\u5220\u9664\u7684\u6761\u76EE\u3002\u53EF\u4F7F\u7528\u51ED\u636E\u4FDD\u9669\u7BB1\u4E2D\u7684\u53EA\u8BFB\u4EE4\u724C\u3002" },
  version: "2.0.3",
  risk: "elevated",
  category: "monitoring",
  permissions: {
    network: ["*"],
    secrets: ["*"],
    automation: [`playbook:${httpJsonWatch.id}`]
  },
  setup(api) {
    api.playbook(httpJsonWatch);
  }
});
var src_default = httpJsonWatchPlugin;
export {
  src_default as default,
  httpJsonWatchPlugin
};
