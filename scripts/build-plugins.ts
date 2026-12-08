/**
 * Build & index pipeline for the official tgseek marketplace.
 *
 *   bun run scripts/build-plugins.ts           build bundles, rewrite marketplace.json
 *   bun run scripts/build-plugins.ts --check   verify bundles + marketplace.json are current
 *
 * - v2 TypeScript plugins (`plugins/<id>/plugin.json`, schemaVersion 2) are bundled to
 *   content-addressed `dist/<id>/<sha256>.mjs`.
 * - v1 declarative manifests (`plugins/*` and `templates/*`) are indexed by the SHA-256 of
 *   their manifest bytes, exactly as before.
 */
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertManifestV2, type PluginManifestV2 } from "./schema.ts";

const root = new URL("../", import.meta.url);
const rootDir = fileURLToPath(root);
export const RAW_ROOT = "https://raw.githubusercontent.com/DejavuMoe/tgseek-plugins/master/";
export const EXTERNALS = ["@tgseek/sdk", "cordis", "zod"] as const;
const INDEX_SCHEMA_VERSION = 2;

const sha256 = (bytes: Uint8Array): string => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const posix = (path: string): string => path.replaceAll("\\", "/");
const decode = (bytes: Uint8Array): unknown => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
const rawUrl = (path: string): string => new URL(path, RAW_ROOT).href;

type Json = Record<string, any>;
interface Bundle { id: string; file: string; sha256: string; bytes: Uint8Array }

function scan(pattern: string): string[] {
  return [...new Bun.Glob(pattern).scanSync({ cwd: rootDir })].map(posix).sort();
}

/** Bundles one v2 plugin in memory, equivalent to:
 *  bun build <entry> --target=bun --format=esm --external @tgseek/sdk --external cordis --external zod */
async function bundle(manifest: PluginManifestV2): Promise<Bundle> {
  const pluginDir = join(rootDir, "plugins", manifest.id);
  const entry = join(pluginDir, manifest.entry);
  if (!existsSync(entry)) throw new Error(`plugins/${manifest.id}: entry "${manifest.entry}" does not exist`);
  const native = [...new Bun.Glob("**/*.node").scanSync({ cwd: pluginDir })];
  if (native.length) throw new Error(`plugins/${manifest.id}: native addons are forbidden (${native.join(", ")})`);

  const result = await Bun.build({
    entrypoints: [entry],
    target: "bun",
    format: "esm",
    external: [...EXTERNALS],
    minify: false,
    sourcemap: "none",
  });
  if (!result.success) {
    throw new Error(`plugins/${manifest.id}: build failed\n${result.logs.map(String).join("\n")}`);
  }
  if (result.outputs.length !== 1 || result.outputs[0]!.kind !== "entry-point") {
    throw new Error(`plugins/${manifest.id}: build must produce exactly one JavaScript bundle (found ${result.outputs.length} outputs)`);
  }
  const bytes = new Uint8Array(await result.outputs[0]!.arrayBuffer());
  if (/\.node["'`]/.test(new TextDecoder().decode(bytes))) {
    throw new Error(`plugins/${manifest.id}: bundle references a native .node addon`);
  }
  const digest = sha256(bytes);
  return { id: manifest.id, file: `dist/${manifest.id}/${digest}.mjs`, sha256: digest, bytes };
}

function staleFiles(bundles: Bundle[]): string[] {
  const keep = new Set(bundles.map((b) => b.file));
  const stale: string[] = [];
  const distDir = join(rootDir, "dist");
  if (!existsSync(distDir)) return stale;
  for (const entry of readdirSync(distDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) { stale.push(`dist/${entry.name}`); continue; }
    for (const file of readdirSync(join(distDir, entry.name))) {
      const path = `dist/${entry.name}/${file}`;
      if (!keep.has(path)) stale.push(path);
    }
  }
  return stale;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const check = argv.includes("--check");
  const v1Paths = [...scan("plugins/*/plugin.json"), ...scan("templates/*/template.json")];
  if (!v1Paths.length) throw new Error("No manifests found");

  const items: Json[] = [];
  const bundles: Bundle[] = [];
  const seen = new Set<string>();

  for (const path of v1Paths) {
    const bytes = await Bun.file(new URL(path, root)).bytes();
    const manifest = decode(bytes) as Json;
    const id = manifest.id as string;
    if (seen.has(id)) throw new Error(`Duplicate id "${id}" (${path})`);
    seen.add(id);

    if (manifest.schemaVersion === 2) {
      assertManifestV2(manifest, path);
      if (path !== `plugins/${manifest.id}/plugin.json`) throw new Error(`Manifest ID disagrees with ${path}`);
      const built = await bundle(manifest);
      bundles.push(built);
      items.push({
        id: manifest.id, kind: manifest.kind, schemaVersion: 2, version: manifest.version,
        risk: manifest.risk, category: manifest.category, minCoreVersion: manifest.minCoreVersion,
        name: manifest.name, description: manifest.description, author: manifest.author,
        permissions: manifest.permissions,
        manifestUrl: rawUrl(path), sha256: sha256(bytes),
        bundleUrl: rawUrl(built.file), bundleSha256: built.sha256,
      });
      continue;
    }

    // v1 declarative manifest (transition support)
    const { kind, version, risk, category, minCoreVersion, author, domains, requiredSecrets } = manifest;
    if (manifest.schemaVersion !== 1) throw new Error(`${path}: unsupported schemaVersion ${manifest.schemaVersion}`);
    if (path !== `${kind}s/${id}/${kind}.json`) throw new Error(`Manifest ID or kind disagrees with ${path}`);
    items.push({
      id, kind, schemaVersion: 1, version, risk, category, minCoreVersion,
      name: kind === "plugin" ? manifest.name : manifest.playbook.title,
      description: kind === "plugin" ? manifest.description : manifest.playbook.description,
      author, domains, requiredSecrets,
      manifestUrl: rawUrl(path), sha256: sha256(bytes),
    });
  }

  const index = JSON.stringify({ schemaVersion: INDEX_SCHEMA_VERSION, id: "official", name: "tgseek Official", items }, null, 2) + "\n";
  const target = Bun.file(new URL("marketplace.json", root));
  const stale = staleFiles(bundles);

  if (check) {
    const problems: string[] = [];
    for (const b of bundles) {
      const file = Bun.file(join(rootDir, b.file));
      if (!(await file.exists())) problems.push(`${b.file} is missing`);
      else if (sha256(await file.bytes()) !== b.sha256) problems.push(`${b.file} does not match its content hash`);
    }
    for (const path of stale) problems.push(`${path} is stale`);
    const existing = (await target.exists()) ? await target.text() : "";
    try { JSON.parse(existing); } catch { problems.push("marketplace.json is missing or not valid JSON"); }
    if (existing !== index) problems.push("marketplace.json is stale");
    if (problems.length) throw new Error(`${problems.join("\n")}\nRun bun run scripts/build-plugins.ts.`);
  } else {
    for (const path of stale) rmSync(join(rootDir, path), { recursive: true, force: true });
    for (const b of bundles) {
      const out = join(rootDir, b.file);
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, b.bytes);
    }
    await Bun.write(target, index);
  }
  console.log(`Verified index for ${items.length} manifests (${bundles.length} bundled plugins)`);
}

if (import.meta.main) await main();
