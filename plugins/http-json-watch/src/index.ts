import { definePlugin } from "@tgseek/sdk";
import { httpJsonWatch } from "./template";

export const httpJsonWatchPlugin = definePlugin({
  id: "http-json-watch",
  name: httpJsonWatch.title,
  description: httpJsonWatch.description,
  names: { "zh-CN": "JSON 接口监控" },
  descriptions: { "zh-CN": "定时读取 HTTP 接口的 JSON 数据，报告新增、变更和删除的条目。可使用凭据保险箱中的只读令牌。" },
  version: "2.0.3",
  risk: "elevated",
  category: "monitoring",
  permissions: {
    // The operator chooses the endpoint and the credential of each task.
    network: ["*"],
    secrets: ["*"],
    automation: [`playbook:${httpJsonWatch.id}`],
  },
  setup(api) { api.playbook(httpJsonWatch); },
});

export default httpJsonWatchPlugin;
