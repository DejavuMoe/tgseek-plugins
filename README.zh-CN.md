# tgseek 官方插件商店

[English](README.md)

在 tgseek 管理后台打开「插件与模板 → 插件商店」，即可浏览和安装官方插件与任务模板。

- **许可证**：[MIT](LICENSE)，Copyright (c) 2026 DejavuMoe。
- **默认分支**：`master`。目录中的 URL 基于 `https://raw.githubusercontent.com/DejavuMoe/tgseek-plugins/master/`。

## 目录结构

- `plugins/<id>/plugin.json` — 插件清单。`schemaVersion: 2` 表示 v0.4.0 的 TypeScript ESM 插件；`schemaVersion: 1` 为旧版声明式清单（过渡期仍会被索引）。
- `plugins/<id>/src/index.ts` — v2 插件源码（清单中的 `entry`）。只能导入 `@tgseek/sdk`、`cordis`、`zod` 及自身文件；原生 `.node` 扩展会被拒绝。
- `templates/<id>/template.json` — 独立的定时任务模板（v1）。
- `dist/<id>/<sha256>.mjs` — 由 v2 插件构建、按内容哈希命名的 ESM 产物。需提交，请勿手动编辑。
- `marketplace.json` — 自动生成的目录（索引 `schemaVersion: 2`）。每项记录清单的 SHA-256；v2 项另含 `bundleUrl` / `bundleSha256`。
- `scripts/schema.ts` — v2 `plugin.json` 契约；`scripts/build-plugins.ts` — 构建与索引流水线。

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

`kind` 可选 `plugin`、`template`、`skill`；`risk` 可选 `safe`、`standard`、`elevated`；`category` 可选 `channel`、`security`、`monitoring`、`productivity`、`utility`、`general`。`permissions` 的六个域必须全部提供（无权限用 `[]`）；`configSchema` 为可选的 JSON Schema。

## 构建命令

```bash
bun run scripts/build-plugins.ts           # 将 v2 插件构建到 dist/ 并重写 marketplace.json
bun run scripts/build-plugins.ts --check   # 校验产物与 marketplace.json 是否为最新
bun run scripts/build-index.ts [--check]   # 上述命令的别名
```

产物使用 `bun build --target=bun --format=esm --external @tgseek/sdk --external cordis --external zod` 构建，以 SHA-256 命名，同一插件的旧产物会被清理。CI 运行 `--check`。请将源码、`dist/` 与 `marketplace.json` 一起提交并推送，随后更新 tgseek 的子模块指针。
