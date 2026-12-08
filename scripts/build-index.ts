const root = new URL("../", import.meta.url);
const rawRoot = "https://raw.githubusercontent.com/DejavuMoe/tgseek-plugins/main/";
const patterns = ["plugins/*/plugin.json", "templates/*/template.json"];
const paths = patterns.flatMap((pattern) => [...new Bun.Glob(pattern).scanSync({ cwd: Bun.fileURLToPath(root) })])
  .map((path) => path.replaceAll("\\", "/")).sort();

if (!paths.length) throw new Error("No manifests found");

const items = await Promise.all(paths.map(async (path) => {
  const bytes = await Bun.file(new URL(path, root)).bytes();
  const manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  const { id, kind, version, risk, category, minCoreVersion, author, domains, requiredSecrets } = manifest;
  if (path !== `${kind}s/${id}/${kind}.json`) throw new Error(`Manifest ID or kind disagrees with ${path}`);
  return {
    id, kind, version, risk, category, minCoreVersion,
    name: kind === "plugin" ? manifest.name : manifest.playbook.title,
    description: kind === "plugin" ? manifest.description : manifest.playbook.description,
    author, domains, requiredSecrets,
    manifestUrl: new URL(path, rawRoot).href,
    sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
  };
}));

const index = JSON.stringify({ schemaVersion: 1, id: "official", name: "tgseek Official", items }, null, 2) + "\n";
const target = Bun.file(new URL("marketplace.json", root));
if (process.argv.includes("--check")) {
  const existing = await target.text();
  JSON.parse(existing);
  if (existing !== index) throw new Error("marketplace.json is stale. Run bun run scripts/build-index.ts.");
} else {
  await Bun.write(target, index);
}
console.log(`Verified index for ${items.length} manifests`);
