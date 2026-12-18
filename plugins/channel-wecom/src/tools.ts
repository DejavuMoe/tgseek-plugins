/**
 * WeCom-native tools of one channel instance (`ChannelAdapter.tools`).
 *
 * The tool sends only into the conversation it is called from: the chat comes
 * from the trusted tool context (`ctx.chat.chatId`), never from model
 * arguments. RBAC (`anyOf`, `scopes`) is enforced by the host executor before
 * `execute` runs.
 */
import { ChannelToolResult, defineChannelTool, PluginToolError, z, type ChannelToolSpec } from "@tgseek/sdk";

/** Names of every native tool, as listed in `permissions.tools`. */
export const WECOM_TOOL_NAMES = ["wecom_send_card"] as const;

/** A card as the model describes it; each mode renders it natively. */
export interface WeComCard {
  title: string;
  description?: string;
  /** Short emphasized text (a key figure or status). */
  highlight?: string;
  url?: string;
  buttonText?: string;
}

export interface WeComToolDeps {
  instanceId: string;
  /** AI Bot: a `text_notice` template card; self-built app: a `textcard` (with a link) or a Markdown card. */
  sendCard(chatId: string, card: WeComCard): Promise<string>;
}

export function createWeComTools(deps: WeComToolDeps): ChannelToolSpec[] {
  const sendCard = defineChannelTool({
    name: "wecom_send_card",
    description:
      "Send a rich WeCom card to the current conversation: a title, a description, an optional highlighted figure and an optional link (with button text). " +
      "The AI Bot sends a template card; a self-built app sends a text card (a link makes it clickable).",
    schema: z.object({
      title: z.string().trim().min(1).max(64),
      description: z.string().trim().min(1).max(1000).optional(),
      highlight: z.string().trim().min(1).max(20).optional().describe("Short emphasized text, e.g. a number or status"),
      url: z.url({ protocol: /^https?$/ }).max(2048).optional().describe("Link the card opens"),
      button_text: z.string().trim().min(1).max(12).optional().describe("Text of the link button"),
    }),
    anyOf: ["chat"],
    scopes: ["chat", "dm"],
    async execute(args, ctx) {
      if (ctx.chat.instanceId !== deps.instanceId) throw new PluginToolError("This tool only works in conversations of the WeCom bot it belongs to.");
      try {
        const messageId = await deps.sendCard(ctx.chat.chatId, {
          title: args.title,
          ...(args.description ? { description: args.description } : {}),
          ...(args.highlight ? { highlight: args.highlight } : {}),
          ...(args.url ? { url: args.url } : {}),
          ...(args.button_text ? { buttonText: args.button_text } : {}),
        });
        return new ChannelToolResult({ ok: true, messageId }, { kind: "text", certainty: "sent" });
      } catch (err) {
        if (!(err instanceof Error && "errcode" in err && typeof err.errcode === "number" && err.errcode > 0)) {
          return new ChannelToolResult({ ok: false, uncertain: true }, { kind: "text", certainty: "uncertain" });
        }
        throw new PluginToolError(`WeCom refused the card message: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  });
  return [sendCard];
}
