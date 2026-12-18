/**
 * Knowledge Sync: keeps documents from the web, GitHub and Notion in the
 * knowledge base (tgseek v0.6.4+).
 *
 * The plugin only fetches. It offers three knowledge-base importers; the
 * operator adds a source in the console (Knowledge → Sync sources), picks the
 * folder it fills, and the core runs `fetch` on a schedule, then checks,
 * converts, indexes and removes documents itself (`src/kb/sync.ts`).
 *
 * - `web`: pages from addresses and/or a sitemap, limited to their hosts.
 * - `github`: the documentation folder of a repository (REST API, GET only).
 * - `notion`: pages under root pages, through a read-only integration token.
 *
 * Every importer reports `complete: false` after any partial failure, so the
 * core removes a document only when the source really no longer has it.
 * Credentials are vault secret names; the plugin never reads a plaintext.
 */
import { defineKbImporter, definePlugin } from "@tgseek/sdk";
import { githubImporter } from "./github.ts";
import { notionImporter } from "./notion.ts";
import { webImporter } from "./web.ts";

export { contentHash, docPath, isTooLarge, isUnchanged } from "./common.ts";
export { decodeBlob, GITHUB_API, GITHUB_MAX_FILE_BYTES, githubImporter, GithubSource } from "./github.ts";
export { NOTION_API, NOTION_MAX_REQUESTS, NOTION_VERSION, notionImporter, notionPageId, NotionSource, pageTitle, renderBlocks, richText } from "./notion.ts";
export { isHtmlResponse, looksLikeHtml, parseSitemap, WEB_MAX_CHILD_SITEMAPS, WEB_MAX_PAGE_BYTES, WebSource, webDocPath, webImporter } from "./web.ts";

export default definePlugin({
  id: "kb-sync",
  name: "Knowledge Sync",
  description: "Keep web pages, a GitHub documentation folder and Notion pages in the knowledge base, refreshed on a schedule.",
  names: { "zh-CN": "知识库同步" },
  descriptions: { "zh-CN": "按计划将网页、GitHub 文档目录和 Notion 页面同步到知识库。" },
  version: "1.0.1",
  risk: "elevated",
  category: "productivity",
  permissions: {
    // The web importer reads the sites the operator enters (it limits itself to their hosts); GitHub and Notion
    // are api.github.com and api.notion.com, covered by the same list.
    network: ["*"],
    secrets: ["github_token", "notion_token"],
    storage: ["plugin"],
    automation: ["provider:kb-import"],
  },
  setup(api) {
    api.provide("kb-importer", defineKbImporter(webImporter()));
    api.provide("kb-importer", defineKbImporter(githubImporter()));
    api.provide("kb-importer", defineKbImporter(notionImporter()));
  },
});
