import { definePlugin } from "@tgseek/sdk";
import { githubSecurityWatch } from "./template";

export const githubWatchPlugin = definePlugin({
  id: "github-watch",
  name: githubSecurityWatch.title,
  description: githubSecurityWatch.description,
  version: "2.1.0",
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
