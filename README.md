# tgseek Official Marketplace

[简体中文](README.zh-CN.md)

Open **Plugins → Store** in the tgseek Web Admin Console to browse and install official plugins and task templates. The catalog ships as JSON and uses the read-only collectors and scoped tools built into tgseek.

- `plugins/` contains plugin manifests with tools or schedulable playbooks.
- `templates/` contains standalone schedulable playbooks.
- `marketplace.json` lists each bundle and the SHA-256 of its exact published bytes.

After editing a bundle, run `bun run scripts/build-index.ts`. Validate the manifests against the parent tgseek checkout's `src/declarative/schema.ts`, then commit and push the bundles and index together. CI checks the index with `bun run scripts/build-index.ts --check`. Update the submodule pointer in tgseek after publishing.
