/**
 * Slack-native tools of one channel instance (`ChannelAdapter.tools`).
 *
 * Every tool closes over that instance's Web API client and acts only on the
 * conversation it is called from: the channel comes from the trusted tool
 * context (`ctx.chat.chatId`), never from model arguments. RBAC (`anyOf`,
 * `scopes`) is enforced by the host executor before `execute` runs.
 */
import { defineChannelTool, PluginToolError, z, type ChannelToolSpec, type ToolContext } from "@tgseek/sdk";
import { SlackApiError, type SlackApi } from "./api.ts";

/** Names of every native tool, as listed in `permissions.tools`. */
export const SLACK_TOOL_NAMES = ["slack_set_channel_info"] as const;

export interface SlackToolDeps {
  instanceId: string;
  api: SlackApi;
  /** Drops cached conversation details after they changed. */
  forgetConversation(id: string): void;
}

export function createSlackTools(deps: SlackToolDeps): ChannelToolSpec[] {
  function ownInstance(ctx: ToolContext): void {
    if (ctx.chat.instanceId !== deps.instanceId) throw new PluginToolError("这个工具只能在它所属的 Slack 应用的会话里使用。");
  }

  async function call(method: string, params: Record<string, string>, signal: AbortSignal): Promise<void> {
    try {
      await deps.api.call(method, params, signal);
    } catch (err) {
      if (err instanceof SlackApiError) throw new PluginToolError(`Slack 拒绝了 ${method}：${err.error}`);
      throw err;
    }
  }

  const setChannelInfo = defineChannelTool({
    name: "slack_set_channel_info",
    description: "Set the topic and/or the purpose (description) of the current Slack channel. An empty string clears the field.",
    schema: z.object({
      topic: z.string().trim().max(250).optional().describe("New channel topic"),
      purpose: z.string().trim().max(250).optional().describe("New channel purpose / description"),
    }),
    anyOf: ["mod"],
    scopes: ["chat"],
    async execute(args, ctx) {
      ownInstance(ctx);
      if (args.topic === undefined && args.purpose === undefined) throw new PluginToolError("请至少提供 topic 或 purpose。");
      const channel = ctx.chat.chatId;
      if (!/^[CG][A-Z0-9]+$/.test(channel)) throw new PluginToolError("只能修改频道的话题和用途。");
      if (args.topic !== undefined) await call("conversations.setTopic", { channel, topic: args.topic }, ctx.signal);
      if (args.purpose !== undefined) await call("conversations.setPurpose", { channel, purpose: args.purpose }, ctx.signal);
      deps.forgetConversation(channel);
      return { ok: true, ...(args.topic !== undefined ? { topic: args.topic } : {}), ...(args.purpose !== undefined ? { purpose: args.purpose } : {}) };
    },
  });

  return [setChannelInfo];
}
