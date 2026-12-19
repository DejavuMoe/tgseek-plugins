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
  names?: Partial<Record<"zh-CN" | "en", string>>;
  descriptions?: Partial<Record<"zh-CN" | "en", string>>;
  author: string;
  /** Source entry relative to the plugin directory, e.g. `src/index.ts`. */
  entry: string;
  permissions: PluginPermissions;
  /** Optional JSON Schema describing operator-editable plugin configuration. */
  configSchema?: Record<string, unknown>;
}

export const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const ENTRY_RE = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[\w./-]+\.(?:ts|mts|js|mjs)$/;
const TOP_KEYS = new Set<string>([
  "schemaVersion", "id", "kind", "version", "minCoreVersion", "risk", "category",
  "name", "description", "names", "descriptions", "author", "entry", "permissions", "configSchema",
]);

// ---------------------------------------------------------------- permission entries
// Mirrors the SDK 2.7 permissions in src/sdk/contract/manifest.ts.

/** The core's plugin id rule (`PLUGIN_ID_RE`); a skill id follows `ID_RE`. */
export const PLUGIN_ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
export const TOOL_NAME_RE = /^[a-z][a-z0-9_]{2,47}$/;
export const RESERVED_TOOL_PREFIXES: readonly string[] = [
  "sys_", "mod_", "acl_", "sandbox_", "self_", "memory_", "kb_", "skill_", "job_", "goal_", "session_", "chat_", "context_", "media_",
];
export const PLAYBOOK_ID_RE = /^[a-z][a-z0-9-]{1,63}$/;
export const PLATFORM_ID_RE = /^[a-z][a-z0-9_-]{1,31}$/;
/** A slash command: what follows `/`, as every platform accepts it. */
export const COMMAND_NAME_RE = /^[a-z][a-z0-9_]{0,31}$/;
const HOST_RE = /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SECRET_KIND_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

/** Ids no plugin may claim: names of core parts, `/api/plugins/<word>` segments and Windows device names. */
export const RESERVED_PLUGIN_IDS: readonly string[] = [
  "web-admin", "core", "system", "playbooks-builtin", "sdk", "tgseek",
  "preview", "install", "upload", "import", "dev",
  "con", "prn", "aux", "nul",
  ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
];
/** Commands the core answers itself; a plugin cannot register them. */
export const RESERVED_COMMANDS: readonly string[] = [
  "pair", "help", "me", "forget", "start", "stop", "settings",
  "learned", "new", "retry", "skill", "model", "think", "usage",
];
export const STORAGE_SCOPES = ["plugin", "chat", "chat-history", "memory"] as const;
const MEDIA_PROVIDERS: readonly string[] = ["provider:tts", "provider:stt", "provider:image"];
/** `automation` entries that are a fixed word; `playbook:<id>` and `command:<name>` carry a name. */
export const AUTOMATION_ENTRIES = [
  "interval", "webhook", "notify",
  "observe:message", "event:member", "event:reaction",
  "llm", "provider:search", "provider:kb-import", ...MEDIA_PROVIDERS, "skills", "learning-signal",
] as const;
export const MAX_PERMISSION_ENTRIES = 100;

export const isValidPluginId = (id: string): boolean => PLUGIN_ID_RE.test(id) && !RESERVED_PLUGIN_IDS.includes(id);

/** Whether `entry` is a valid permission of `domain`. */
export const PERMISSION_ENTRY_RULES: Record<PermissionDomain, (entry: string) => boolean> = {
  channel: (entry) => PLATFORM_ID_RE.test(entry),
  tools: (entry) => TOOL_NAME_RE.test(entry) && !RESERVED_TOOL_PREFIXES.some((prefix) => entry.startsWith(prefix)),
  storage: (entry) => (STORAGE_SCOPES as readonly string[]).includes(entry),
  network: (entry) => entry === "*" || (entry.length <= 253 && HOST_RE.test(entry)),
  secrets: (entry) => entry === "*" || SECRET_KIND_RE.test(entry),
  automation: (entry) =>
    (AUTOMATION_ENTRIES as readonly string[]).includes(entry)
    || (entry.startsWith("playbook:") && PLAYBOOK_ID_RE.test(entry.slice(9)))
    || (entry.startsWith("command:") && COMMAND_NAME_RE.test(entry.slice(8)) && !RESERVED_COMMANDS.includes(entry.slice(8))),
};

/** `automation` and `storage` entries that reach into conversations or the agent: at least `standard`. */
const STANDARD_AUTOMATION = new Set<string>(["webhook", "notify", "event:member", "event:reaction", "llm", "provider:search", "provider:kb-import", ...MEDIA_PROVIDERS, "skills", "learning-signal"]);
const STANDARD_STORAGE = new Set<string>(["chat-history", "memory"]);

/** The lowest tier that honestly describes a permission set (the core raises an understated tier to it). */
export function minimumRisk(permissions: PluginPermissions): PluginRisk {
  if (permissions.secrets.length > 0 || permissions.channel.length > 0 || permissions.automation.includes("observe:message")) return "elevated";
  if (
    permissions.network.length > 0
    || permissions.automation.some((entry) => STANDARD_AUTOMATION.has(entry) || entry.startsWith("command:"))
    || permissions.storage.some((entry) => STANDARD_STORAGE.has(entry))
  ) return "standard";
  return "safe";
}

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
    if (typeof value !== "string" || !value.trim() || value.trim().length > max) errors.push(`${key} must be a non-empty string (max ${max} chars)`);
  };
  const oneOf = (key: string, allowed: readonly string[]): void => {
    if (typeof manifest[key] !== "string" || !allowed.includes(manifest[key] as string)) errors.push(`${key} must be one of: ${allowed.join(", ")}`);
  };

  if (typeof manifest.id !== "string" || !isValidPluginId(manifest.id)) errors.push("id must match /^[a-z][a-z0-9-]{1,31}$/ and not be a reserved id");
  oneOf("kind", KINDS);
  for (const key of ["version", "minCoreVersion"]) {
    const version = manifest[key];
    if (typeof version !== "string" || !SEMVER_RE.test(version)) {
      errors.push(`${key} must be a MAJOR.MINOR.PATCH version`);
    } else if (key === "minCoreVersion" && (manifest.names !== undefined || manifest.descriptions !== undefined) && Bun.semver.order(version, "0.6.9") < 0) {
      errors.push("localized text requires minCoreVersion >= 0.6.9");
    }
  }
  oneOf("risk", RISKS);
  oneOf("category", CATEGORIES);
  text("name", 80);
  text("description", 500);
  for (const [key, max] of [["names", 80], ["descriptions", 500]] as const) {
    const values = manifest[key];
    if (values === undefined) continue;
    if (!isRecord(values)) {
      errors.push(`${key} must be an object`);
      continue;
    }
    for (const [locale, value] of Object.entries(values)) {
      if (locale !== "zh-CN" && locale !== "en") errors.push(`${key}: unsupported language "${locale}"`);
      if (typeof value !== "string" || !value.trim() || value.trim().length > max) {
        errors.push(`${key}.${locale} must be a non-empty string (max ${max} chars)`);
      }
    }
  }
  text("author", 80);
  if (typeof manifest.entry !== "string" || manifest.entry.length > 256 || !ENTRY_RE.test(manifest.entry)) {
    errors.push("entry must be a relative .ts/.mts/.js/.mjs path inside the plugin directory");
  }

  if (!isRecord(manifest.permissions)) {
    errors.push("permissions must be an object");
  } else {
    let wellFormed = true;
    for (const domain of PERMISSION_DOMAINS) {
      const value = manifest.permissions[domain];
      if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
        errors.push(`permissions.${domain} must be an array of strings`);
        wellFormed = false;
        continue;
      }
      if (value.length > MAX_PERMISSION_ENTRIES) errors.push(`permissions.${domain} has more than ${MAX_PERMISSION_ENTRIES} entries`);
      if (domain === "automation" && value.some((entry) => MEDIA_PROVIDERS.includes(entry))
        && typeof manifest.minCoreVersion === "string" && SEMVER_RE.test(manifest.minCoreVersion)
        && Bun.semver.order(manifest.minCoreVersion, "0.6.21") < 0) {
        errors.push("media providers require minCoreVersion >= 0.6.21");
      }
      for (const entry of value as string[]) {
        if (!PERMISSION_ENTRY_RULES[domain](entry)) errors.push(`permissions.${domain}: invalid entry "${entry}"`);
      }
    }
    for (const key of Object.keys(manifest.permissions)) {
      if (!(PERMISSION_DOMAINS as readonly string[]).includes(key)) errors.push(`unknown permission domain "${key}"`);
    }
    if (wellFormed && (RISKS as readonly string[]).includes(manifest.risk as string)) {
      const minimum = minimumRisk(manifest.permissions as PluginPermissions);
      if (RISKS.indexOf(manifest.risk as PluginRisk) < RISKS.indexOf(minimum)) {
        errors.push(`risk "${String(manifest.risk)}" understates the permissions; at least "${minimum}"`);
      }
    }
  }

  if (manifest.configSchema !== undefined && !isRecord(manifest.configSchema)) errors.push("configSchema must be a JSON Schema object");
  return errors;
}

export function assertManifestV2(manifest: unknown, label: string): asserts manifest is PluginManifestV2 {
  const errors = validateManifestV2(manifest);
  if (errors.length) throw new Error(`Invalid manifest ${label}:\n  - ${errors.join("\n  - ")}`);
}

const V1_KEYS = new Set(["schemaVersion", "version", "kind", "id", "name", "description", "category", "risk", "minCoreVersion", "domains", "requiredSecrets", "tools", "playbooks", "playbook"]);
const V1_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const v1Text = (value: unknown, label: string, max: number, errors: string[]) => {
  if (typeof value !== "string" || !value.trim() || value.length > max) errors.push(`${label} must be a non-empty string (max ${max} chars)`);
};
const v1Object = (value: unknown, label: string, errors: string[]): value is Record<string, unknown> => {
  if (!isRecord(value)) { errors.push(`${label} must be an object`); return false; }
  return true;
};

/** Strict validator for the retired declarative manifest format still accepted during migration. */
export function validateManifestV1(manifest: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(manifest)) return ["manifest must be a JSON object"];
  for (const key of Object.keys(manifest)) if (!V1_KEYS.has(key)) errors.push(`unknown field "${key}"`);
  if (manifest.schemaVersion !== 1) errors.push("schemaVersion must be 1");
  if (typeof manifest.id !== "string" || !isValidPluginId(manifest.id)) errors.push("id must match the plugin id format");
  if (typeof manifest.version !== "string" || !V1_SEMVER_RE.test(manifest.version)) errors.push("version must be a MAJOR.MINOR.PATCH version");
  if (manifest.kind !== "plugin" && manifest.kind !== "template") errors.push('kind must be "plugin" or "template"');
  oneOfV1(manifest, "category", CATEGORIES, errors);
  oneOfV1(manifest, "risk", RISKS, errors);
  if (manifest.minCoreVersion !== undefined && (typeof manifest.minCoreVersion !== "string" || !V1_SEMVER_RE.test(manifest.minCoreVersion))) errors.push("minCoreVersion must be a MAJOR.MINOR.PATCH version");
  if (manifest.kind === "plugin") {
    v1Text(manifest.name, "name", 80, errors);
    v1Text(manifest.description, "description", 500, errors);
    if (manifest.domains !== undefined) validateV1Strings(manifest.domains, "domains", (value) => value === "*" || (value.length <= 253 && HOST_RE.test(value)), errors);
    if (manifest.requiredSecrets !== undefined) {
      if (!Array.isArray(manifest.requiredSecrets)) errors.push("requiredSecrets must be an array");
      else for (const [i, raw] of manifest.requiredSecrets.entries()) {
        const label = `requiredSecrets[${i}]`;
        if (!v1Object(raw, label, errors)) continue;
        v1Text(raw.kind, `${label}.kind`, 128, errors);
        v1Text(raw.label, `${label}.label`, 80, errors);
        if (raw.hint !== undefined) v1Text(raw.hint, `${label}.hint`, 500, errors);
      }
    }
    if (manifest.tools !== undefined) validateV1Objects(manifest.tools, "tools", (raw, label) => {
      v1Text(raw.name, `${label}.name`, 48, errors); v1Text(raw.description, `${label}.description`, 500, errors); v1Text(raw.primitive, `${label}.primitive`, 80, errors);
      for (const key of ["anyOf", "scopes"]) if (raw[key] !== undefined) validateV1Strings(raw[key], `${label}.${key}`, () => true, errors);
    }, errors);
    if (manifest.playbooks !== undefined) validateV1Playbooks(manifest.playbooks, "playbooks", errors);
  } else {
    if (manifest.domains !== undefined || manifest.requiredSecrets !== undefined || manifest.tools !== undefined || manifest.playbooks !== undefined) errors.push("template cannot declare plugin fields");
    validateV1Playbook(manifest.playbook, "playbook", errors);
  }
  return errors;
}

function oneOfV1(manifest: Record<string, unknown>, key: string, allowed: readonly string[], errors: string[]): void {
  if (typeof manifest[key] !== "string" || !allowed.includes(manifest[key] as string)) errors.push(`${key} must be one of: ${allowed.join(", ")}`);
}
function validateV1Strings(value: unknown, label: string, rule: (value: string) => boolean, errors: string[]): void {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !entry.trim() || !rule(entry))) errors.push(`${label} must be an array of valid strings`);
}
function validateV1Objects(value: unknown, label: string, each: (raw: Record<string, unknown>, label: string) => void, errors: string[]): void {
  if (!Array.isArray(value)) { errors.push(`${label} must be an array`); return; }
  for (const [i, raw] of value.entries()) if (v1Object(raw, `${label}[${i}]`, errors)) each(raw, `${label}[${i}]`);
}
function validateV1Playbooks(value: unknown, label: string, errors: string[]): void {
  validateV1Objects(value, label, (raw, where) => validateV1Playbook(raw, where, errors), errors);
}
function validateV1Playbook(value: unknown, label: string, errors: string[]): void {
  if (!v1Object(value, label, errors)) return;
  if (typeof value.id !== "string" || !PLAYBOOK_ID_RE.test(value.id)) errors.push(`${label}.id must be a valid playbook id`);
  v1Text(value.title, `${label}.title`, 80, errors); v1Text(value.description, `${label}.description`, 500, errors); v1Text(value.collector, `${label}.collector`, 80, errors);
  if (!v1Object(value.setup, `${label}.setup`, errors)) return;
  v1Text(value.setup.defaultCron, `${label}.setup.defaultCron`, 100, errors);
  if (!v1Object(value.setup.fields, `${label}.setup.fields`, errors)) return;
  for (const [key, field] of Object.entries(value.setup.fields)) { if (!/^[a-z][a-z0-9_]{0,47}$/.test(key) || !v1Object(field, `${label}.setup.fields.${key}`, errors)) continue; v1Text(field.label, `${label}.setup.fields.${key}.label`, 80, errors); }
}

export function assertManifestV1(manifest: unknown, label: string): asserts manifest is Record<string, unknown> {
  const errors = validateManifestV1(manifest);
  if (errors.length) throw new Error(`Invalid legacy manifest ${label}:\n  - ${errors.join("\n  - ")}`);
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

export interface DeprecatedItem {
  id: string;
  /** Id of the catalog item to install instead. */
  replacedBy?: string;
}

/**
 * Validates `deprecated.json`: a list of `{ id, replacedBy? }`, each id at most once. A deprecated item stays in
 * the catalog and installable; the index marks it `deprecated: true` (with `replacedBy`), which tgseek `v0.6.4+`
 * shows on the item and on an installed copy (`src/plugins/marketplace.ts` of the core reads both fields).
 * Whether the ids exist is checked by the build against the catalog.
 */
export function parseDeprecated(input: unknown): DeprecatedItem[] {
  if (!Array.isArray(input)) throw new Error("deprecated.json must be a JSON array");
  const seen = new Set<string>();
  return input.map((raw, i) => {
    const where = `deprecated.json[${i}]`;
    if (!isRecord(raw)) throw new Error(`${where} must be an object`);
    for (const key of Object.keys(raw)) {
      if (!["id", "replacedBy"].includes(key)) throw new Error(`${where}: unknown field "${key}"`);
    }
    const { id, replacedBy } = raw;
    // The core accepts `replacedBy` matching `ID_RE`; ids of catalog items are plugin or skill ids, both within it.
    if (typeof id !== "string" || !ID_RE.test(id)) throw new Error(`${where}: id is not a valid catalog id`);
    if (replacedBy !== undefined && (typeof replacedBy !== "string" || !ID_RE.test(replacedBy))) {
      throw new Error(`${where}: replacedBy is not a valid catalog id`);
    }
    if (replacedBy === id) throw new Error(`${where}: an item cannot replace itself`);
    if (seen.has(id)) throw new Error(`${where}: "${id}" is listed twice`);
    seen.add(id);
    return { id, ...(replacedBy === undefined ? {} : { replacedBy }) };
  });
}

/**
 * Checks deprecations against the catalog: every id and every `replacedBy` is an item of the index, and a
 * replacement is neither deprecated nor retired itself. Returns the problems; empty means consistent.
 */
export function checkDeprecations(
  deprecated: readonly DeprecatedItem[],
  catalogIds: ReadonlySet<string>,
  retired: readonly Pick<RetiredItem, "id">[],
): string[] {
  const problems: string[] = [];
  const deprecatedIds = new Set(deprecated.map((entry) => entry.id));
  const retiredIds = new Set(retired.map((entry) => entry.id));
  for (const entry of deprecated) {
    if (!catalogIds.has(entry.id)) problems.push(`deprecated.json: "${entry.id}" is not in the catalog`);
    if (entry.replacedBy === undefined) continue;
    if (retiredIds.has(entry.replacedBy)) problems.push(`deprecated.json: "${entry.id}" is replaced by "${entry.replacedBy}", which is retired`);
    else if (!catalogIds.has(entry.replacedBy)) problems.push(`deprecated.json: "${entry.id}" is replaced by "${entry.replacedBy}", which is not in the catalog`);
    if (deprecatedIds.has(entry.replacedBy)) problems.push(`deprecated.json: "${entry.id}" is replaced by "${entry.replacedBy}", which is deprecated too`);
  }
  return problems;
}
