/**
 * Every plugin directory: a valid schemaVersion 2 manifest, a built bundle that
 * imports only host modules and safe builtins, and a bundle whose
 * `definePlugin` declaration matches its manifest exactly (the core refuses a
 * bundle that disagrees with its manifest).
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  checkDeprecations,
  minimumRisk,
  parseDeprecated,
  parseRetired,
  parseSkillFrontmatter,
  PERMISSION_DOMAINS,
  PERMISSION_ENTRY_RULES,
  RESERVED_TOOL_PREFIXES,
  validateManifestV2,
  validateManifestV1,
  type PluginManifestV2,
} from "../scripts/schema.ts";

const root = join(import.meta.dir, "..");
const ids = readdirSync(join(root, "plugins"), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
const manifests = new Map<string, PluginManifestV2>(ids.map((id) => [id, JSON.parse(readFileSync(join(root, "plugins", id, "plugin.json"), "utf8"))]));
const index = JSON.parse(readFileSync(join(root, "marketplace.json"), "utf8")) as { items: Array<Record<string, any>>; retired: Array<Record<string, any>> };
/** The catalog holds no skill packs at the moment; the directory comes back with the first one. */
const skillIds = existsSync(join(root, "skills"))
  ? readdirSync(join(root, "skills"), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()
  : [];

const ALLOWED_IMPORTS = new Set(["@tgseek/sdk", "cordis", "zod", "assert", "async_hooks", "buffer", "crypto", "events", "path", "querystring", "stream", "string_decoder", "timers", "url", "util", "zlib"]);
const RISK_ORDER = ["safe", "standard", "elevated"];

function canonical(permissions: Partial<Record<string, string[]>>): Record<string, string[]> {
  return Object.fromEntries(PERMISSION_DOMAINS.map((d) => [d, [...new Set(permissions[d] ?? [])].sort()]));
}

/** Runs `setup` against a recording API. */
function registrations(plugin: any) {
  const out = { channels: [] as any[], tools: [] as any[], playbooks: [] as any[], providers: [] as Array<{ kind: string; provider: any }>, commands: [] as any[] };
  const log = { debug() {}, info() {}, warn() {}, error() {} };
  plugin.setup({
    id: plugin.id, config: {}, timeZone: "UTC", log,
    storage: { get() {}, set() {}, delete: () => false, keys: () => [] },
    http: {}, secrets: {},
    webhookPath: `/webhooks/plugin/${plugin.id}`,
    notify: { sendMarkdown: async () => true },
    goals: { emitWebhook: () => 0 },
    webhook: () => {},
    channel: (driver: unknown) => out.channels.push(driver),
    tool: (spec: unknown) => out.tools.push(spec),
    playbook: (def: unknown) => out.playbooks.push(def),
    interval: () => () => undefined,
    every: () => undefined,
    onDispose: () => undefined,
    provide: (kind: string, provider: unknown) => out.providers.push({ kind, provider }),
    ttsProvider: (provider: unknown) => out.providers.push({ kind: "tts", provider }),
    command: (spec: unknown) => out.commands.push(spec),
    on: () => undefined,
    skill: () => undefined,
  });
  return out;
}

test("there are the official plugins", () => {
  expect(ids).toEqual([
    "channel-discord", "channel-feishu", "channel-onebot", "channel-slack", "channel-telegram", "channel-wecom", "channel-weixin",
    "edge-tts", "feed-watch", "github-watch", "http-json-watch", "kb-sync", "webhook-ingress",
  ]);
  expect(index.items.map((item) => item.id).sort()).toEqual(ids);
  for (const channel of ["discord", "feishu", "slack"]) {
    expect(manifests.get("channel-" + channel)!.minCoreVersion).toBe("0.6.26");
  }
});

test("the catalog has no deprecated items", () => {
  expect(parseDeprecated(JSON.parse(readFileSync(join(root, "deprecated.json"), "utf8")))).toEqual([]);
  for (const item of index.items) {
    expect("deprecated" in item).toBe(false);
    expect("replacedBy" in item).toBe(false);
  }
});

test("deprecated.json is validated entry by entry and against the catalog", () => {
  expect(parseDeprecated([{ id: "old-watch" }, { id: "older-watch", replacedBy: "new-watch" }])).toEqual([
    { id: "old-watch" }, { id: "older-watch", replacedBy: "new-watch" },
  ]);
  expect(() => parseDeprecated({})).toThrow("JSON array");
  expect(() => parseDeprecated(["rss-watch"])).toThrow("must be an object");
  expect(() => parseDeprecated([{ id: "Bad_Id" }])).toThrow("id is not a valid");
  expect(() => parseDeprecated([{ id: "old-watch", replacedBy: "New Watch" }])).toThrow("replacedBy is not a valid");
  expect(() => parseDeprecated([{ id: "old-watch", replacedBy: "old-watch" }])).toThrow("cannot replace itself");
  expect(() => parseDeprecated([{ id: "old-watch", reason: "x" }])).toThrow("unknown field");
  expect(() => parseDeprecated([{ id: "old-watch" }, { id: "old-watch" }])).toThrow("listed twice");

  const catalog = new Set(["a-watch", "b-watch", "c-watch"]);
  expect(checkDeprecations([{ id: "a-watch", replacedBy: "b-watch" }], catalog, [])).toEqual([]);
  expect(checkDeprecations([{ id: "gone-watch", replacedBy: "b-watch" }], catalog, [])).toEqual(['deprecated.json: "gone-watch" is not in the catalog']);
  expect(checkDeprecations([{ id: "a-watch", replacedBy: "nowhere" }], catalog, [])).toEqual([
    'deprecated.json: "a-watch" is replaced by "nowhere", which is not in the catalog',
  ]);
  expect(checkDeprecations([{ id: "a-watch", replacedBy: "old-tool" }], catalog, [{ id: "old-tool" }])).toEqual([
    'deprecated.json: "a-watch" is replaced by "old-tool", which is retired',
  ]);
  expect(checkDeprecations([{ id: "a-watch", replacedBy: "b-watch" }, { id: "b-watch", replacedBy: "c-watch" }], catalog, [])).toEqual([
    'deprecated.json: "a-watch" is replaced by "b-watch", which is deprecated too',
  ]);
});

describe("manifest schema (SDK 2.7 permission entries)", () => {
  const base = {
    schemaVersion: 2, id: "sample-plugin", kind: "plugin", version: "1.0.0", minCoreVersion: "0.6.4", risk: "elevated",
    category: "utility", name: "Sample", description: "A sample.", author: "me", entry: "src/index.ts",
  };
  const withPermissions = (permissions: Partial<Record<string, string[]>>, risk = "elevated") => ({
    ...base, risk, permissions: { channel: [], tools: [], storage: [], network: [], secrets: [], automation: [], ...permissions },
  });

  test("media providers require standard risk and core 0.6.21 even without network permissions", () => {
    for (const entry of ["provider:tts", "provider:stt", "provider:image"]) {
      const sample = withPermissions({ automation: [entry] }, "standard");
      expect(validateManifestV2({ ...sample, minCoreVersion: "0.6.20" })).toEqual(["media providers require minCoreVersion >= 0.6.21"]);
      expect(validateManifestV2({ ...sample, minCoreVersion: "0.6.21" })).toEqual([]);
      expect(minimumRisk(sample.permissions)).toBe("standard");
    }
  });

  test("tools cannot claim reserved prefixes", () => {
    for (const prefix of RESERVED_TOOL_PREFIXES) expect(PERMISSION_ENTRY_RULES.tools(prefix + "test")).toBe(false);
    expect(PERMISSION_ENTRY_RULES.tools("web_test")).toBe(true);
    expect(PERMISSION_ENTRY_RULES.tools("webhook_test")).toBe(true);
  });

  test("localized names or descriptions require core 0.6.9 or later", () => {
    expect(validateManifestV2(withPermissions({}))).toEqual([]);
    for (const key of ["names", "descriptions"]) {
      const sample = { ...withPermissions({}), [key]: { "zh-CN": "示例" } };
      expect(validateManifestV2({ ...sample, minCoreVersion: "0.6.8" })).toContain("localized text requires minCoreVersion >= 0.6.9");
      for (const minCoreVersion of ["0.6.9", "0.6.10", "0.7.0", "1.0.0"]) {
        expect(validateManifestV2({ ...sample, minCoreVersion })).toEqual([]);
      }
    }
  });

  test("localized text accepts only SDK 2.3 languages and trimmed lengths", () => {
    const sample = { ...withPermissions({}), minCoreVersion: "0.6.9" };
    for (const [key, max] of [["names", 80], ["descriptions", 500]] as const) {
      expect(validateManifestV2({ ...sample, [key]: { "zh-CN": "中文", en: " " + "x".repeat(max) } })).toEqual([]);
      for (const value of [null, [], "text", { fr: "texte" }, { en: 1 }, { "zh-CN": " " }, { en: "x".repeat(max + 1) }]) {
        expect(validateManifestV2({ ...sample, [key]: value })).not.toEqual([]);
      }
    }
  });

  test("accepts the SDK 2.2 storage and automation entries", () => {
    expect(validateManifestV2(withPermissions({
      storage: ["chat", "chat-history", "memory", "plugin"],
      automation: [
        "command:note", "command:x", "event:member", "event:reaction", "interval", "learning-signal", "llm", "notify",
        "observe:message", "playbook:feed-watch-rss", "provider:kb-import", "provider:search", "skills", "webhook",
      ],
    }))).toEqual([]);
  });

  test("refuses entries the core refuses", () => {
    const bad = (domain: string, entry: string) => validateManifestV2(withPermissions({ [domain]: [entry] }));
    for (const [domain, entry] of [
      ["storage", "history"], ["storage", "global"],
      ["automation", "provider:kb"], ["automation", "observe"], ["automation", "event:message"],
      ["automation", "command:Note"], ["automation", "command:1note"], ["automation", "command:has-dash"], ["automation", `command:${"a".repeat(33)}`],
      ["automation", "command:help"], ["automation", "command:pair"], ["automation", "command:start"], ["automation", "command:settings"],
      ["automation", "playbook:Bad"], ["tools", "sys_shell"], ["tools", "ab"], ["network", "https://example.com"], ["channel", "Tele gram"],
    ] as const) {
      expect({ domain, entry, errors: bad(domain, entry) }).toEqual({ domain, entry, errors: [`permissions.${domain}: invalid entry "${entry}"`] });
    }
    expect(validateManifestV2(withPermissions({ network: Array.from({ length: 101 }, (_, i) => `h${i}.example.com`) }))).toEqual([
      "permissions.network has more than 100 entries",
    ]);
  });

  test("refuses reserved ids, loose versions and a risk below what the permissions need", () => {
    expect(validateManifestV2({ ...withPermissions({}), id: "core" })).toContain("id must match /^[a-z][a-z0-9-]{1,31}$/ and not be a reserved id");
    expect(validateManifestV2({ ...withPermissions({}), id: "9lives" })).toContain("id must match /^[a-z][a-z0-9-]{1,31}$/ and not be a reserved id");
    expect(validateManifestV2({ ...withPermissions({}), version: "01.0.0" })).toContain("version must be a MAJOR.MINOR.PATCH version");
    expect(validateManifestV2(withPermissions({ automation: ["provider:kb-import"] }, "safe"))).toEqual([
      'risk "safe" understates the permissions; at least "standard"',
    ]);
    expect(validateManifestV2(withPermissions({ automation: ["observe:message"] }, "standard"))).toEqual([
      'risk "standard" understates the permissions; at least "elevated"',
    ]);
  });

  test("minimumRisk follows the core", () => {
    const p = (permissions: Partial<Record<string, string[]>>) =>
      ({ channel: [], tools: [], storage: [], network: [], secrets: [], automation: [], ...permissions }) as PluginManifestV2["permissions"];
    expect(minimumRisk(p({}))).toBe("safe");
    expect(minimumRisk(p({ storage: ["plugin", "chat"], automation: ["interval", "playbook:x-y"] }))).toBe("safe");
    for (const entry of ["webhook", "notify", "event:member", "event:reaction", "llm", "provider:search", "provider:kb-import", "skills", "learning-signal", "command:go"]) {
      expect({ entry, risk: minimumRisk(p({ automation: [entry] })) }).toEqual({ entry, risk: "standard" });
    }
    expect(minimumRisk(p({ storage: ["chat-history"] }))).toBe("standard");
    expect(minimumRisk(p({ storage: ["memory"] }))).toBe("standard");
    expect(minimumRisk(p({ network: ["api.github.com"] }))).toBe("standard");
    expect(minimumRisk(p({ automation: ["observe:message"] }))).toBe("elevated");
    expect(minimumRisk(p({ secrets: ["github_token"] }))).toBe("elevated");
    expect(minimumRisk(p({ channel: ["telegram"] }))).toBe("elevated");
  });
});

test("legacy manifests are strictly validated before indexing", () => {
  const base = {
    schemaVersion: 1, version: "1.0.0", kind: "plugin", id: "old-watch", name: "Old Watch", description: "A legacy plugin.",
    category: "monitoring", risk: "safe", domains: ["example.com"],
    playbooks: [{ id: "old-watch", title: "Old Watch", description: "Reports changes.", collector: "old", setup: { defaultCron: "0 9 * * *", fields: { repo: { label: "Repository" } } } }],
  };
  expect(validateManifestV1(base)).toEqual([]);
  expect(validateManifestV1({ ...base, id: "Bad_Id" })).not.toEqual([]);
  expect(validateManifestV1({ ...base, version: "1" })).not.toEqual([]);
  expect(validateManifestV1({ ...base, risk: "danger" })).not.toEqual([]);
  expect(validateManifestV1({ ...base, domains: ["https://example.com"] })).not.toEqual([]);
  expect(validateManifestV1({ ...base, requiredSecrets: [{ kind: 1 }] })).not.toEqual([]);
  expect(validateManifestV1({ ...base, unexpected: true })).not.toEqual([]);
});

test("retired items are listed in the index and are no longer in the catalog", () => {
  const retired = parseRetired(JSON.parse(readFileSync(join(root, "retired.json"), "utf8")));
  expect(index.retired).toEqual(retired);
  expect(retired.map((r) => `${r.kind}:${r.id}`).sort()).toEqual([
    "plugin:chat-notes", "plugin:release-watch", "plugin:rss-watch", "plugin:web-toolkit", "skill:code-review", "skill:daily-briefing", "skill:log-triage", "skill:tech-translator",
  ]);
  for (const id of ["release-watch", "rss-watch"]) {
    expect(index.retired).toContainEqual({ id, kind: "plugin", reason: "merged", replacedBy: "feed-watch" });
  }
  for (const entry of retired) {
    expect(index.items.some((item) => item.id === entry.id)).toBe(false);
    expect(existsSync(join(root, entry.kind === "plugin" ? "plugins" : "skills", entry.id))).toBe(false);
    expect(existsSync(join(root, "dist", entry.id))).toBe(false);
  }
});

test("retired.json is validated entry by entry", () => {
  expect(parseRetired([{ id: "old-tool", kind: "plugin", reason: "merged", replacedBy: "new-tool" }])).toEqual([
    { id: "old-tool", kind: "plugin", reason: "merged", replacedBy: "new-tool" },
  ]);
  expect(() => parseRetired({})).toThrow("JSON array");
  expect(() => parseRetired([{ id: "x", kind: "template", reason: "discontinued" }])).toThrow("kind must be");
  expect(() => parseRetired([{ id: "Bad_Id", kind: "plugin", reason: "discontinued" }])).toThrow("not a valid plugin id");
  expect(() => parseRetired([{ id: "old-tool", kind: "plugin", reason: "bored" }])).toThrow("reason must be one of");
  expect(() => parseRetired([{ id: "old-tool", kind: "plugin", reason: "merged" }])).toThrow("replacedBy");
  expect(() => parseRetired([{ id: "old-tool", kind: "plugin", reason: "discontinued", note: "x" }])).toThrow("unknown field");
  const twice = { id: "old-tool", kind: "plugin", reason: "discontinued" };
  expect(() => parseRetired([twice, twice])).toThrow("listed twice");
});

test("the marketplace lists each official skill once", () => {
  expect(skillIds).toEqual([]);
  expect(index.items.filter((item) => item.kind === "skill").map((item) => item.id).sort()).toEqual(skillIds);
});

for (const id of skillIds) {
  test(`${id} has a valid skill file and marketplace entry`, () => {
    const path = `skills/${id}/SKILL.md`;
    const bytes = readFileSync(join(root, path));
    const { name, description, triggers } = parseSkillFrontmatter(bytes.toString("utf8"));
    expect(triggers.length).toBeGreaterThan(0);
    expect(index.items.find((item) => item.id === id)).toEqual({
      id, kind: "skill", schemaVersion: 2, name, description, version: "1.0.0", minCoreVersion: "0.4.2",
      risk: "safe", category: "productivity", author: "DejavuMoe",
      skillUrl: `https://raw.githubusercontent.com/DejavuMoe/tgseek-plugins/master/${path}`,
      skillSha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
    });
  });
}

test("skill frontmatter accepts CRLF and quoted values without requiring triggers", () => {
  const markdown = '\uFEFF---\r\nname: \'Reviewer\'\r\ndescription: "Review: code"\r\n---\r\n# Markdown\r\n';
  expect(parseSkillFrontmatter(markdown)).toEqual({ name: "Reviewer", description: "Review: code", triggers: [] });
});

test("skill frontmatter rejects invalid metadata", () => {
  expect(() => parseSkillFrontmatter("# Missing frontmatter")).toThrow("YAML frontmatter");
  expect(() => parseSkillFrontmatter("---\nname: Review\n---\n")).toThrow("description must be");
  expect(() => parseSkillFrontmatter("---\nname: Review\ndescription: Review code\ntriggers: [1]\n---\n")).toThrow("triggers must be strings");
});

for (const id of ids) {
  describe(id, () => {
    const manifest = manifests.get(id)!;
    const item = index.items.find((i) => i.id === id)!;

    test("manifest is a valid schemaVersion 2 manifest", () => {
      expect(validateManifestV2(manifest)).toEqual([]);
      expect(manifest.id).toBe(id);
      expect(id).toMatch(/^[a-z][a-z0-9-]{1,31}$/); // core PLUGIN_ID_RE
      expect(manifest.kind).toBe("plugin");
      expect(Bun.semver.order(manifest.minCoreVersion, "0.6.9")).toBeGreaterThanOrEqual(0);
      expect(manifest.names?.["zh-CN"]).toMatch(/^[^·]+$/);
      expect(manifest.descriptions?.["zh-CN"]).toMatch(/^[^·]+$/);
    });

    test("permissions are canonical, valid and match the risk tier", () => {
      for (const domain of PERMISSION_DOMAINS) {
        const entries = manifest.permissions[domain];
        expect(entries).toEqual([...new Set(entries)].sort());
        for (const entry of entries) expect({ domain, entry, ok: PERMISSION_ENTRY_RULES[domain](entry) }).toEqual({ domain, entry, ok: true });
      }
      expect(RISK_ORDER.indexOf(manifest.risk)).toBeGreaterThanOrEqual(RISK_ORDER.indexOf(minimumRisk(manifest.permissions)));
      if (manifest.category === "channel") {
        expect(manifest.permissions.channel.length).toBe(1);
        expect(manifest.risk).toBe("elevated");
      }
    });

    test("marketplace entry points at the current bundle", async () => {
      expect(item).toBeDefined();
      expect(item.schemaVersion).toBe(2);
      expect(item.version).toBe(manifest.version);
      expect(item.minCoreVersion).toBe(manifest.minCoreVersion);
      expect(item.names).toEqual(manifest.names);
      expect(item.descriptions).toEqual(manifest.descriptions);
      expect(item.permissions).toEqual(manifest.permissions);
      const file = join(root, new URL(item.bundleUrl).pathname.replace(/^\/DejavuMoe\/tgseek-plugins\/master\//, ""));
      const bytes = readFileSync(file);
      expect(new Bun.CryptoHasher("sha256").update(bytes).digest("hex")).toBe(item.bundleSha256);
    });

    test("bundle imports only host modules and safe builtins, statically", () => {
      const file = join(root, "dist", id, `${item.bundleSha256}.mjs`);
      const code = readFileSync(file, "utf8");
      const imports = new Bun.Transpiler({ loader: "js" }).scanImports(code);
      for (const entry of imports) {
        expect(entry.kind).toBe("import-statement");
        expect(ALLOWED_IMPORTS.has(entry.path.replace(/^node:/, ""))).toBe(true);
      }
      expect(code).not.toMatch(/\beval\(|new Function\(|\brequire\(/);
      expect(code).not.toMatch(/\.node["'`]/);
      expect(code).not.toContain("Bun.spawn");
      expect(code).not.toMatch(/\bBun\.file\(|\bBun\.write\(/);
    });

    test("bundle declaration matches the manifest", async () => {
      const mod = await import(pathToFileURL(join(root, "dist", id, `${item.bundleSha256}.mjs`)).href);
      const plugin = mod.default;
      expect(plugin.schemaVersion).toBe(2);
      expect(plugin.id).toBe(manifest.id);
      expect(plugin.version).toBe(manifest.version);
      expect(plugin.names).toEqual(manifest.names);
      expect(plugin.descriptions).toEqual(manifest.descriptions);
      expect(plugin.risk).toBe(manifest.risk);
      expect(plugin.category).toBe(manifest.category);
      expect(canonical(plugin.permissions)).toEqual(canonical(manifest.permissions));

      const reg = registrations(plugin);
      // A channel plugin's remaining tools are declared per instance (`ChannelAdapter.tools`); its own test checks them.
      const registered = reg.tools.map((t) => t.name).sort();
      if (reg.channels.length) for (const name of registered) expect(manifest.permissions.tools).toContain(name);
      else expect(registered).toEqual(manifest.permissions.tools);
      expect(reg.playbooks.map((p) => `playbook:${p.id}`).sort()).toEqual(manifest.permissions.automation.filter((a) => a.startsWith("playbook:")));
      expect(reg.channels.map((c) => c.platform)).toEqual(manifest.permissions.channel);
      // Providers and commands need their automation entry, and an entry is there only for what the plugin registers.
      const importers = reg.providers.filter((p) => p.kind === "kb-importer");
      expect(importers.length > 0).toBe(manifest.permissions.automation.includes("provider:kb-import"));
      expect(reg.providers.some((p) => p.kind === "search")).toBe(manifest.permissions.automation.includes("provider:search"));
      expect(reg.providers.some((p) => p.kind === "tts")).toBe(manifest.permissions.automation.includes("provider:tts"));
      for (const { provider } of importers) {
        expect(provider.id).toMatch(/^[a-z][a-z0-9-]{0,31}$/);
        expect(typeof provider.fetch).toBe("function");
        expect(typeof provider.sourceSchema.safeParse).toBe("function");
      }
      expect(new Set(importers.map((p) => p.provider.id)).size).toBe(importers.length);
      expect(reg.commands.map((c) => `command:${c.name}`).sort()).toEqual(manifest.permissions.automation.filter((a) => a.startsWith("command:")));
      for (const driver of reg.channels) {
        expect(typeof driver.createInstance).toBe("function");
        expect(["html", "markdown", "plain"]).toContain(driver.capabilities.richFormat);
        expect(typeof driver.instanceConfigSchema.safeParse).toBe("function");
      }
    });
  });
}
