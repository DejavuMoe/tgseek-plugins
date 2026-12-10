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
import { parseRetired, parseSkillFrontmatter, PERMISSION_DOMAINS, validateManifestV2, type PluginManifestV2 } from "../scripts/schema.ts";

const root = join(import.meta.dir, "..");
const ids = readdirSync(join(root, "plugins"), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
const manifests = new Map<string, PluginManifestV2>(ids.map((id) => [id, JSON.parse(readFileSync(join(root, "plugins", id, "plugin.json"), "utf8"))]));
const index = JSON.parse(readFileSync(join(root, "marketplace.json"), "utf8")) as { items: Array<Record<string, any>>; retired: Array<Record<string, any>> };
/** The catalog holds no skill packs at the moment; the directory comes back with the first one. */
const skillIds = existsSync(join(root, "skills"))
  ? readdirSync(join(root, "skills"), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()
  : [];

/** Mirrors the core's permission entry rules (src/plugins/permissions.ts). */
const PLATFORM_ID_RE = /^[a-z][a-z0-9_-]{1,31}$/;
const TOOL_NAME_RE = /^[a-z][a-z0-9_]{2,47}$/;
const PLAYBOOK_ID_RE = /^[a-z][a-z0-9-]{1,63}$/;
const HOST_RE = /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SECRET_KIND_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const ENTRY_RULES: Record<string, (entry: string) => boolean> = {
  channel: (e) => PLATFORM_ID_RE.test(e),
  tools: (e) => TOOL_NAME_RE.test(e) && !e.startsWith("sys_"),
  storage: (e) => e === "plugin" || e === "chat",
  network: (e) => e === "*" || (e.length <= 253 && HOST_RE.test(e)),
  secrets: (e) => e === "*" || SECRET_KIND_RE.test(e),
  automation: (e) => e === "interval" || e === "webhook" || e === "notify" || (e.startsWith("playbook:") && PLAYBOOK_ID_RE.test(e.slice(9))),
};
const ALLOWED_IMPORTS = new Set(["@tgseek/sdk", "cordis", "zod", "assert", "async_hooks", "buffer", "crypto", "events", "path", "querystring", "stream", "string_decoder", "timers", "url", "util", "zlib"]);
const RISK_ORDER = ["safe", "standard", "elevated"];
/** Plugins that need a newer core than the 0.4.0 baseline. */
const MIN_CORE: Record<string, string> = {
  ...Object.fromEntries(["channel-onebot", "channel-wecom", "channel-weixin"].map((id) => [id, "0.5.0"])),
  // Inbound reaction events (`type: "reaction"`) need core 0.6.2.
  ...Object.fromEntries(["channel-discord", "channel-feishu", "channel-slack", "channel-telegram"].map((id) => [id, "0.6.2"])),
  "webhook-ingress": "0.5.3",
};

function minimumRisk(p: PluginManifestV2["permissions"]): string {
  if (p.secrets.length || p.channel.length) return "elevated";
  if (p.network.length || p.automation.includes("webhook") || p.automation.includes("notify")) return "standard";
  return "safe";
}

function canonical(permissions: Partial<Record<string, string[]>>): Record<string, string[]> {
  return Object.fromEntries(PERMISSION_DOMAINS.map((d) => [d, [...new Set(permissions[d] ?? [])].sort()]));
}

/** Runs `setup` against a recording API. */
function registrations(plugin: any) {
  const out = { channels: [] as any[], tools: [] as any[], playbooks: [] as any[] };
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
  });
  return out;
}

test("there are the official plugins", () => {
  expect(ids).toEqual([
    "channel-discord", "channel-feishu", "channel-onebot", "channel-slack", "channel-telegram", "channel-wecom", "channel-weixin",
    "github-watch", "http-json-watch", "release-watch", "rss-watch", "webhook-ingress",
  ]);
});

test("retired items are listed in the index and are no longer in the catalog", () => {
  const retired = parseRetired(JSON.parse(readFileSync(join(root, "retired.json"), "utf8")));
  expect(index.retired).toEqual(retired);
  expect(retired.map((r) => `${r.kind}:${r.id}`).sort()).toEqual([
    "plugin:chat-notes", "plugin:web-toolkit", "skill:code-review", "skill:daily-briefing", "skill:log-triage", "skill:tech-translator",
  ]);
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
      expect(manifest.minCoreVersion).toBe(MIN_CORE[id] ?? "0.4.0");
    });

    test("permissions are canonical, valid and match the risk tier", () => {
      for (const domain of PERMISSION_DOMAINS) {
        const entries = manifest.permissions[domain];
        expect(entries).toEqual([...new Set(entries)].sort());
        for (const entry of entries) expect({ domain, entry, ok: ENTRY_RULES[domain]!(entry) }).toEqual({ domain, entry, ok: true });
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
      for (const driver of reg.channels) {
        expect(typeof driver.createInstance).toBe("function");
        expect(["html", "markdown", "plain"]).toContain(driver.capabilities.richFormat);
        expect(typeof driver.instanceConfigSchema.safeParse).toBe("function");
      }
    });
  });
}
