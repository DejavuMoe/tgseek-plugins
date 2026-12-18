/**
 * WeCom (企业微信) channel for tgseek, in two modes:
 *
 * - `aibot` (default): an AI Bot (智能机器人) on the long connection
 *   `wss://openws.work.weixin.qq.com` — no public URL, no IP allow-list;
 *   streamed replies (`aibot_respond_msg` stream frames), template card
 *   buttons, proactive pushes (`aibot_send_msg`) and encrypted image/file
 *   download.
 * - `app`: a self-built app (自建应用) — the encrypted XML callback URL for
 *   inbound messages (text, image, voice, video) and the REST API
 *   (`qyapi.weixin.qq.com`) for replies and media uploads.
 *
 * Both modes offer `wecom_send_card` (template card / textcard).
 *
 * WeCom bots have no group moderation APIs, so the driver offers none.
 */
import { defineChannelDriver, definePlugin, z, type ChannelAdapter, type ChannelInstanceContext } from "@tgseek/sdk";
import { createAiBotInstance, type AiBotDeps } from "./aibot.ts";
import { createAppInstance } from "./app.ts";
import { MAX_MESSAGE, PLATFORM } from "./format.ts";
import { WECOM_TOOL_NAMES } from "./tools.ts";

export { PLATFORM, MAX_MESSAGE, splitBytes, toWeComMarkdown } from "./format.ts";
export { decryptWeComCallback, decryptWeComMedia, encryptWeComCallback, parseWeComXml, verifyWeComSignature, weComSignature } from "./crypto.ts";
export { appMediaType, clipBytes, WeComAppApi } from "./app.ts";
export { WECOM_TOOL_NAMES } from "./tools.ts";
export { stripMention } from "./aibot.ts";

export const WeComConfig = z.object({
  mode: z.enum(["aibot", "app"]).default("aibot").describe("aibot: AI Bot WebSocket long connection (no public URL); app: Self-built App XML webhook + REST API"),
  botId: z.string().min(1).max(128).optional().describe("AI Bot ID from WeCom Admin Console (aibot mode)"),
  botSecretSecret: z.string().min(1).max(64).optional().describe("Vault secret (kind wecom_bot_secret) holding the AI Bot long-connection Secret (aibot mode)"),
  wsUrl: z.string().regex(/^wss:\/\/[^\s]+$/).default("wss://openws.work.weixin.qq.com").describe("WeCom AI Bot WebSocket gateway URL"),
  streaming: z.boolean().default(true).describe("Stream replies with aibot_respond_msg stream frames (aibot mode)"),
  corpId: z.string().min(1).max(128).optional().describe("WeCom CorpID (app mode)"),
  agentId: z.number().int().positive().optional().describe("Self-built App AgentId (app mode)"),
  corpSecretSecret: z.string().min(1).max(64).optional().describe("Vault secret (kind wecom_corp_secret) holding the Self-built App Secret (app mode)"),
  callbackTokenSecret: z.string().min(1).max(64).optional().describe("Vault secret (kind wecom_callback_token) holding the Receive Message Token (app mode)"),
  encodingAesKeySecret: z.string().min(1).max(64).optional().describe("Vault secret (kind wecom_encoding_aes_key) holding the 43-char EncodingAESKey (app mode)"),
  apiBase: z.string().regex(/^https:\/\/[^\s/?#]+$/).default("https://qyapi.weixin.qq.com").describe("WeCom REST API origin (app mode)"),
});
export type WeComConfig = z.output<typeof WeComConfig>;

export const CAPABILITIES = {
  richFormat: "markdown",
  maxMessageLength: MAX_MESSAGE,
  supportsThreads: false,
  supportsEdit: false,
  supportsDelete: false,
  // Media uploads in app mode; the AI Bot long connection offers no `sendMedia`.
  supportsFiles: true,
  supportsTyping: false,
  // Template card buttons in aibot mode; app mode omits `interactionPort`, so the host reports no buttons there.
  supportsButtons: true,
  supportsModeration: false,
} as const;

export function createWeComInstance(ctx: ChannelInstanceContext<WeComConfig>, deps: AiBotDeps = {}): ChannelAdapter {
  const config = ctx.config;
  if (config.mode === "aibot") {
    const missing = (["botId", "botSecretSecret"] as const).filter((k) => !config[k]);
    if (missing.length) throw new Error(`aibot mode needs ${missing.join(" and ")}`);
    return createAiBotInstance(ctx, deps);
  }
  const missing = (["corpId", "agentId", "corpSecretSecret", "callbackTokenSecret", "encodingAesKeySecret"] as const).filter((k) => !config[k]);
  if (missing.length) throw new Error(`app mode needs ${missing.join(", ")}`);
  return createAppInstance(ctx);
}

export const wecomDriver = defineChannelDriver<WeComConfig>({
  platform: PLATFORM,
  name: "WeCom (企业微信)",
  description: "WeCom AI Bot long connection (streaming, template card buttons, no public URL) or a self-built app callback URL with the REST API and media uploads.",
  capabilities: CAPABILITIES,
  instanceConfigSchema: WeComConfig,
  createInstance: (ctx) => createWeComInstance(ctx),
});

export default definePlugin({
  id: "channel-wecom",
  name: "WeCom (企业微信)",
  description: "Connect WeCom (企业微信) bots to tgseek: AI Bot WebSocket long connection (streaming & template cards) or Self-built App webhook/REST with media, and WeCom-native cards.",
  names: { "zh-CN": "企业微信通道" },
  descriptions: { "zh-CN": "通过长连接接入企业微信智能机器人，支持流式回复和模板卡片。也可通过 Webhook 和 REST API 接入自建应用。" },
  version: "2.1.0",
  risk: "elevated",
  category: "channel",
  permissions: {
    channel: [PLATFORM],
    network: ["*.weixin.qq.com", "*.work.weixin.qq.com", "openws.work.weixin.qq.com", "qyapi.weixin.qq.com"],
    secrets: ["wecom_bot_secret", "wecom_callback_token", "wecom_corp_secret", "wecom_encoding_aes_key"],
    storage: ["plugin"],
    tools: [...WECOM_TOOL_NAMES],
  },
  setup(api) {
    api.channel(wecomDriver);
  },
});
