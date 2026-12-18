/**
 * Feishu-native tools of one channel instance (`ChannelAdapter.tools`).
 *
 * Every tool closes over that instance's API client and acts only on the
 * conversation it is called from: the chat comes from the trusted tool
 * context (`ctx.chat.chatId`), never from model arguments. RBAC (`anyOf`,
 * `scopes`) is enforced by the host executor before `execute` runs.
 */
import { ChannelToolResult, defineChannelTool, PluginToolError, z, type ChannelToolSpec, type OutboundOptions, type ToolContext } from "@tgseek/sdk";
import { toFeishuMarkdown } from "../../../lib/markdown.ts";
import { FeishuApiError, type FeishuApi } from "./api.ts";

/** Names of every native tool, as listed in `permissions.tools`. */
export const FEISHU_TOOL_NAMES = ["feishu_send_card", "feishu_set_chat_info"] as const;

/** Header colours of a Feishu card. */
export const CARD_TEMPLATES = ["blue", "wathet", "turquoise", "green", "yellow", "orange", "red", "carmine", "violet", "purple", "indigo", "grey", "default"] as const;

export interface FeishuToolDeps {
  instanceId: string;
  api: FeishuApi;
  /** Sends one message into a chat (a group `oc_…` or a user's `ou_…`) and returns its id. */
  deliver(chatId: string, msgType: string, content: unknown, opts?: OutboundOptions): Promise<string>;
  /** Drops cached chat details after they changed. */
  forgetChat(chatId: string): void;
}

/** A Card JSON 2.0 card with a coloured header, a Markdown body and link buttons. */
export function buildRichCard(input: { title: string; markdown: string; template?: string; buttons?: Array<{ text: string; url: string }> }): Record<string, unknown> {
  const elements: unknown[] = [{ tag: "markdown", content: toFeishuMarkdown(input.markdown) || " " }];
  if (input.buttons?.length) {
    elements.push({
      tag: "column_set",
      flex_mode: "flow",
      horizontal_spacing: "8px",
      columns: input.buttons.map((b, i) => ({
        tag: "column",
        width: "auto",
        elements: [{ tag: "button", text: { tag: "plain_text", content: b.text }, type: i === 0 ? "primary" : "default", behaviors: [{ type: "open_url", default_url: b.url }] }],
      })),
    });
  }
  return {
    schema: "2.0",
    config: { update_multi: true },
    header: { title: { tag: "plain_text", content: input.title }, template: input.template ?? "blue" },
    body: { elements },
  };
}

export function createFeishuTools(deps: FeishuToolDeps): ChannelToolSpec[] {
  function ownInstance(ctx: ToolContext): void {
    if (ctx.chat.instanceId !== deps.instanceId) throw new PluginToolError("This tool only works in conversations of the Feishu bot it belongs to.");
  }

  async function call<T>(label: string, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      if (err instanceof FeishuApiError) throw new PluginToolError(`Feishu refused to ${label}: ${err.msg} (${err.code})`);
      throw err;
    }
  }

  const sendCard = defineChannelTool({
    name: "feishu_send_card",
    description:
      "Send an interactive Feishu card to the current conversation: a title, a Markdown body, a header colour and up to 5 link buttons.",
    schema: z.object({
      title: z.string().trim().min(1).max(100),
      markdown: z.string().trim().min(1).max(5000).describe("Card body in Markdown"),
      template: z.enum(CARD_TEMPLATES).optional().describe("Header colour; default blue"),
      buttons: z.array(z.object({
        text: z.string().trim().min(1).max(40),
        url: z.url({ protocol: /^https?$/ }).max(2048),
      })).max(5).optional().describe("Link buttons"),
    }),
    anyOf: ["chat"],
    scopes: ["chat", "dm"],
    async execute(args, ctx) {
      ownInstance(ctx);
      const card = buildRichCard({ title: args.title, markdown: args.markdown, ...(args.template ? { template: args.template } : {}), ...(args.buttons ? { buttons: args.buttons } : {}) });
      const thread = ctx.turn?.threadId;
      try {
        const messageId = await deps.deliver(ctx.chat.chatId, "interactive", card, thread ? { threadId: thread } : {});
        return new ChannelToolResult({ ok: true, messageId }, { kind: "text", certainty: "sent" });
      } catch (err) {
        if (err instanceof FeishuApiError && err.code > 0) throw new PluginToolError(`Feishu refused to send the card: ${err.msg} (${err.code})`);
        return new ChannelToolResult({ ok: false, uncertain: true }, { kind: "text", certainty: "uncertain" });
      }
    },
  });

  const setChatInfo = defineChannelTool({
    name: "feishu_set_chat_info",
    description: "Change the name and/or description of the current Feishu group (the bot must be allowed to edit group info).",
    schema: z.object({
      name: z.string().trim().min(1).max(60).optional().describe("New group name"),
      description: z.string().trim().max(100).optional().describe("New group description; an empty string clears it"),
    }),
    anyOf: ["mod"],
    scopes: ["chat"],
    async execute(args, ctx) {
      ownInstance(ctx);
      if (args.name === undefined && args.description === undefined) throw new PluginToolError("Provide at least name or description.");
      const chatId = ctx.chat.chatId;
      if (!chatId.startsWith("oc_")) throw new PluginToolError("Only the info of a group chat can be changed.");
      await call("update the chat info", () => deps.api.request("PUT", `/open-apis/im/v1/chats/${chatId}`, {
        body: { ...(args.name !== undefined ? { name: args.name } : {}), ...(args.description !== undefined ? { description: args.description } : {}) },
      }));
      deps.forgetChat(chatId);
      return { ok: true, ...(args.name !== undefined ? { name: args.name } : {}), ...(args.description !== undefined ? { description: args.description } : {}) };
    },
  });

  return [sendCard, setChatInfo];
}
