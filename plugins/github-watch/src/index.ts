import { definePlugin } from "@tgseek/sdk";
import { githubSecurityWatch } from "./template";

export const githubWatchPlugin = definePlugin({
  id: "github-watch",
  name: githubSecurityWatch.title,
  description: githubSecurityWatch.description,
  names: { "zh-CN": "GitHub 仓库巡检" },
  descriptions: { "zh-CN": "每日汇总 GitHub 仓库的星标、议题、拉取请求和通知，跟踪 Dependabot、代码扫描和密钥扫描告警。" },
  version: "2.1.1",
  risk: "elevated",
  category: "security",
  permissions: {
    // The operator chooses the endpoint and the credential of each task.
    network: ["*"],
    secrets: ["*"],
    automation: [`playbook:${githubSecurityWatch.id}`],
  },
  setup(api) { api.playbook(githubSecurityWatch); },
});

export default githubWatchPlugin;
