# tgseek 官方插件商店

[English](README.md)

在 tgseek 管理后台打开「插件与模板 → 插件商店」，即可浏览和安装官方插件与任务模板。清单使用 JSON，运行时使用 tgseek 内置的只读采集器和受权限限制的工具。

- `plugins/` 存放包含工具或定时任务模板的插件清单。
- `templates/` 存放独立的定时任务模板。
- `marketplace.json` 记录各个清单及其发布文件原始字节的 SHA-256。

修改清单后，运行 `bun run scripts/build-index.ts` 重新生成索引，再用 tgseek 主仓库的 `src/declarative/schema.ts` 校验。将清单和索引一起提交并推送。CI 通过 `bun run scripts/build-index.ts --check` 检查索引。发布后再更新 tgseek 的子模块指针。
