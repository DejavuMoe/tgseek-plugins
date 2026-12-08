import { definePlugin } from "@tgseek/sdk";
import { httpJsonWatch } from "./template";

export const httpJsonWatchPlugin = definePlugin({
  id: "http-json-watch",
  name: httpJsonWatch.title,
  description: httpJsonWatch.description,
  version: "2.0.0",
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
