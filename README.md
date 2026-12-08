# tgseek Official Marketplace

[简体中文](README.zh-CN.md)

Open **Plugins → Store** in the tgseek Web Admin Console to browse and install official plugins and task templates.

- **License**: [MIT](LICENSE), Copyright (c) 2026 DejavuMoe.
- **Default branch**: `master`. Catalog URLs resolve against `https://raw.githubusercontent.com/DejavuMoe/tgseek-plugins/master/`.

## Layout

- `plugins/<id>/plugin.json` — plugin manifest. `schemaVersion: 2` marks a v0.4.0 TypeScript ESM plugin; `schemaVersion: 1` is a legacy declarative manifest (still indexed during the transition).
- `plugins/<id>/src/index.ts` — v2 plugin source (the manifest `entry`). Import only `@tgseek/sdk`, `cordis`, `zod` and your own files; native `.node` addons are rejected.
- `templates/<id>/template.json` — standalone schedulable playbook templates (v1).
- `dist/<id>/<sha256>.mjs` — content-addressed ESM bundles built from v2 plugins. Committed; never edit by hand.
- `marketplace.json` — generated catalog (index `schemaVersion: 2`). Each item carries the SHA-256 of its manifest, and v2 items also `bundleUrl` / `bundleSha256`.
- `scripts/schema.ts` — the v2 `plugin.json` contract; `scripts/build-plugins.ts` — build and index pipeline.

## v2 `plugin.json`

```json
{
  "schemaVersion": 2,
  "id": "my-plugin",
  "kind": "plugin",
  "version": "1.0.0",
  "minCoreVersion": "0.4.0",
  "risk": "safe",
  "category": "utility",
  "name": "My Plugin",
  "description": "What it does.",
  "author": "you",
  "entry": "src/index.ts",
  "permissions": { "channel": [], "tools": [], "storage": [], "network": [], "secrets": [], "automation": [] },
  "configSchema": { "type": "object", "properties": {} }
}
```

`kind` is `plugin`, `template` or `skill`; `risk` is `safe`, `standard` or `elevated`; `category` is `channel`, `security`, `monitoring`, `productivity`, `utility` or `general`. All six `permissions` domains are required (use `[]` for none); `configSchema` is an optional JSON Schema.

## Build commands

```bash
bun run scripts/build-plugins.ts           # bundle v2 plugins into dist/ and rewrite marketplace.json
bun run scripts/build-plugins.ts --check   # verify bundles and marketplace.json are current
bun run scripts/build-index.ts [--check]   # alias of the above
```

Bundles are produced with `bun build --target=bun --format=esm --external @tgseek/sdk --external cordis --external zod`, named by their SHA-256, and stale bundles of the same plugin are removed. CI runs `--check`. Commit and push sources, `dist/` and `marketplace.json` together, then update the submodule pointer in tgseek.
