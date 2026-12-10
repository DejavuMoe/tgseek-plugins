/**
 * tgseek marketplace source contracts for `plugin.json` and `SKILL.md`.
 *
 * Dependency-free on purpose: this repository has no runtime dependencies, so
 * validation is hand-written. Keep it aligned with the tgseek core loader.
 */

export const MANIFEST_SCHEMA_VERSION = 2 as const;

export const KINDS = ["plugin", "template", "skill"] as const;
export const RISKS = ["safe", "standard", "elevated"] as const;
export const CATEGORIES = ["channel", "security", "monitoring", "productivity", "utility", "general"] as const;
export const PERMISSION_DOMAINS = ["channel", "tools", "storage", "network", "secrets", "automation"] as const;

export type PluginKind = (typeof KINDS)[number];
export type PluginRisk = (typeof RISKS)[number];
export type PluginCategory = (typeof CATEGORIES)[number];
export type PermissionDomain = (typeof PERMISSION_DOMAINS)[number];

/** Declared capabilities per domain. Every domain is required; use `[]` for none. */
export type PluginPermissions = Record<PermissionDomain, string[]>;

export interface PluginManifestV2 {
  schemaVersion: 2;
  id: string;
  kind: PluginKind;
  /** Semver `MAJOR.MINOR.PATCH`. */
  version: string;
  /** Lowest tgseek core version able to run this plugin (semver). */
  minCoreVersion: string;
  risk: PluginRisk;
  category: PluginCategory;
  name: string;
  description: string;
  author: string;
  /** Source entry relative to the plugin directory, e.g. `src/index.ts`. */
  entry: string;
  permissions: PluginPermissions;
  /** Optional JSON Schema describing operator-editable plugin configuration. */
  configSchema?: Record<string, unknown>;
}

export const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const ENTRY_RE = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[\w./-]+\.(?:ts|mts|js|mjs)$/;
const TOP_KEYS = new Set<string>([
  "schemaVersion", "id", "kind", "version", "minCoreVersion", "risk", "category",
  "name", "description", "author", "entry", "permissions", "configSchema",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Returns a list of human-readable problems; empty means the manifest is valid. */
export function validateManifestV2(manifest: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(manifest)) return ["manifest must be a JSON object"];

  for (const key of Object.keys(manifest)) if (!TOP_KEYS.has(key)) errors.push(`unknown field "${key}"`);
  if (manifest.schemaVersion !== MANIFEST_SCHEMA_VERSION) errors.push(`schemaVersion must be ${MANIFEST_SCHEMA_VERSION}`);

  const text = (key: string, max: number): void => {
    const value = manifest[key];
    if (typeof value !== "string" || !value.trim() || value.length > max) errors.push(`${key} must be a non-empty string (max ${max} chars)`);
  };
  const oneOf = (key: string, allowed: readonly string[]): void => {
    if (typeof manifest[key] !== "string" || !allowed.includes(manifest[key] as string)) errors.push(`${key} must be one of: ${allowed.join(", ")}`);
  };

  if (typeof manifest.id !== "string" || !ID_RE.test(manifest.id)) errors.push("id must match /^[a-z0-9][a-z0-9-]{0,63}$/");
  oneOf("kind", KINDS);
  for (const key of ["version", "minCoreVersion"]) {
    if (typeof manifest[key] !== "string" || !SEMVER_RE.test(manifest[key] as string)) errors.push(`${key} must be a MAJOR.MINOR.PATCH version`);
  }
  oneOf("risk", RISKS);
  oneOf("category", CATEGORIES);
  text("name", 80);
  text("description", 500);
  text("author", 80);
  if (typeof manifest.entry !== "string" || !ENTRY_RE.test(manifest.entry)) errors.push("entry must be a relative .ts/.mts/.js/.mjs path inside the plugin directory");

  if (!isRecord(manifest.permissions)) {
    errors.push("permissions must be an object");
  } else {
    for (const domain of PERMISSION_DOMAINS) {
      const value = manifest.permissions[domain];
      if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !entry.trim())) {
        errors.push(`permissions.${domain} must be an array of non-empty strings`);
      }
    }
    for (const key of Object.keys(manifest.permissions)) {
      if (!(PERMISSION_DOMAINS as readonly string[]).includes(key)) errors.push(`unknown permission domain "${key}"`);
    }
  }

  if (manifest.configSchema !== undefined && !isRecord(manifest.configSchema)) errors.push("configSchema must be a JSON Schema object");
  return errors;
}

export function assertManifestV2(manifest: unknown, label: string): asserts manifest is PluginManifestV2 {
  const errors = validateManifestV2(manifest);
  if (errors.length) throw new Error(`Invalid manifest ${label}:\n  - ${errors.join("\n  - ")}`);
}

/** Read the YAML header separately so Markdown in the skill body is never parsed as YAML. */
export function parseSkillFrontmatter(markdown: string): { name: string; description: string; triggers: string[] } {
  const source = markdown.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const header = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(source);
  if (!header) throw new Error("Expected --- delimited YAML frontmatter");

  const fields = Bun.YAML.parse(header[1]!);
  if (!isRecord(fields)) throw new Error("Frontmatter must be a YAML mapping");
  const name = typeof fields.name === "string" ? fields.name.trim() : "";
  const description = typeof fields.description === "string" ? fields.description.trim() : "";
  if (!name || name.length > 128) throw new Error("name must be a non-empty string (max 128 chars)");
  if (!description || description.length > 1024) throw new Error("description must be a non-empty string (max 1024 chars)");

  const rawTriggers = typeof fields.triggers === "string" ? fields.triggers.split(",") : fields.triggers ?? [];
  if (!Array.isArray(rawTriggers) || rawTriggers.some((value) => typeof value !== "string")) {
    throw new Error("triggers must be strings");
  }
  const triggers = rawTriggers.map((value: string) => value.trim()).filter(Boolean);
  if (triggers.length > 32) throw new Error("triggers must have at most 32 values");
  return { name, description, triggers };
}

/** Why an item left the catalog; mirrors `RETIREMENT_REASONS` of the tgseek core (`src/plugins/retired.ts`). */
export const RETIREMENT_REASONS = ["discontinued", "merged", "builtin"] as const;
/** The core's plugin id rule (`PLUGIN_ID_RE`); a skill id follows `ID_RE`. */
const PLUGIN_ID_RE = /^[a-z][a-z0-9-]{1,31}$/;

export interface RetiredItem {
  id: string;
  kind: "plugin" | "skill";
  reason: (typeof RETIREMENT_REASONS)[number];
  /** Id of the item to install instead. */
  replacedBy?: string;
}

/** Validates `retired.json`: a list of `{ id, kind, reason, replacedBy? }`, each item at most once. */
export function parseRetired(input: unknown): RetiredItem[] {
  if (!Array.isArray(input)) throw new Error("retired.json must be a JSON array");
  const seen = new Set<string>();
  return input.map((raw, i) => {
    const where = `retired.json[${i}]`;
    if (!isRecord(raw)) throw new Error(`${where} must be an object`);
    for (const key of Object.keys(raw)) {
      if (!["id", "kind", "reason", "replacedBy"].includes(key)) throw new Error(`${where}: unknown field "${key}"`);
    }
    const { id, kind, reason, replacedBy } = raw;
    if (kind !== "plugin" && kind !== "skill") throw new Error(`${where}: kind must be "plugin" or "skill"`);
    const rule = kind === "plugin" ? PLUGIN_ID_RE : ID_RE;
    if (typeof id !== "string" || !rule.test(id)) throw new Error(`${where}: id is not a valid ${kind} id`);
    if (typeof reason !== "string" || !(RETIREMENT_REASONS as readonly string[]).includes(reason)) {
      throw new Error(`${where}: reason must be one of: ${RETIREMENT_REASONS.join(", ")}`);
    }
    if (replacedBy !== undefined && (typeof replacedBy !== "string" || !rule.test(replacedBy))) {
      throw new Error(`${where}: replacedBy is not a valid ${kind} id`);
    }
    if (reason === "merged" && replacedBy === undefined) throw new Error(`${where}: a merged item names what replaced it (replacedBy)`);
    const key = `${kind}:${id}`;
    if (seen.has(key)) throw new Error(`${where}: "${id}" is listed twice`);
    seen.add(key);
    return { id, kind, reason: reason as RetiredItem["reason"], ...(replacedBy === undefined ? {} : { replacedBy }) };
  });
}
