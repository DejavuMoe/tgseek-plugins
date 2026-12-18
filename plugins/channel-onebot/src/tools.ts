/**
 * QQ-native tools of one OneBot v11 channel instance (`ChannelAdapter.tools`).
 *
 * Every tool closes over that instance's connection and acts only on the
 * conversation it is called from: the group or peer comes from the trusted
 * tool context (`ctx.chat.chatId`), never from model arguments. RBAC
 * (`anyOf`, `scopes`) is enforced by the host executor before `execute` runs.
 */
import { defineChannelTool, PluginToolError, z, type ChannelToolSpec, type ToolContext } from "@tgseek/sdk";

/** Names of every native tool, as listed in `permissions.tools`. */
export const ONEBOT_TOOL_NAMES = ["onebot_send_poke", "onebot_set_essence", "onebot_set_group_card"] as const;

const qq = z.union([z.number().int().positive(), z.string().trim().regex(/^\d{5,12}$/, "a QQ number")]).transform((v) => String(v));
const messageId = z.union([z.number().int(), z.string().trim().regex(/^-?\d{1,20}$/, "a message id")]).transform((v) => String(v));

export interface OneBotToolDeps {
  instanceId: string;
  /** One OneBot API call; refusals throw `OneBotError`. */
  call<T = unknown>(action: string, params?: Record<string, unknown>): Promise<T>;
  /** The bot's own QQ number once known. */
  selfId(): string | undefined;
  rememberGroup(groupId: string, name: string): void;
}

export function createOneBotTools(deps: OneBotToolDeps): ChannelToolSpec[] {
  function ownInstance(ctx: ToolContext): void {
    if (ctx.chat.instanceId !== deps.instanceId) throw new PluginToolError("This tool only works in conversations of the QQ bot it belongs to.");
  }

  /** The current QQ group (scope `chat`). */
  function groupOf(ctx: ToolContext): number {
    if (ctx.chat.type !== "chat" || !/^\d{5,12}$/.test(ctx.chat.chatId)) throw new PluginToolError("This tool only works in QQ groups.");
    return Number(ctx.chat.chatId);
  }

  async function act<T = unknown>(label: string, action: string, params: Record<string, unknown>): Promise<T> {
    try {
      return await deps.call<T>(action, params);
    } catch (err) {
      throw new PluginToolError(`QQ refused to ${label} (${action}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const setEssence = defineChannelTool({
    name: "onebot_set_essence",
    description: "Add a message of the current QQ group to the group's essence messages (精华消息), or remove it. message_id defaults to the replied-to message.",
    schema: z.object({
      action: z.enum(["set", "delete"]),
      message_id: messageId.optional().describe("Message id; default: the replied-to message"),
    }),
    anyOf: ["mod"],
    scopes: ["chat"],
    async execute(args, ctx) {
      ownInstance(ctx);
      const groupId = groupOf(ctx);
      const id = args.message_id ?? ctx.turn?.replyToMessageId;
      if (!id) throw new PluginToolError("Provide message_id, or reply to the message to set as essence and ask again.");
      // Message ids are global to the account: make sure this one belongs to the current group.
      const original = await act<{ group_id?: number | string; message_type?: string } | null>("read the message", "get_msg", { message_id: Number(id) });
      if (!original || (original.group_id !== undefined && String(original.group_id) !== String(groupId)) || (original.message_type !== undefined && original.message_type !== "group")) {
        throw new PluginToolError("Only messages of the current group can be handled.");
      }
      if (args.action === "set") await act("set the essence message", "set_essence_msg", { message_id: Number(id) });
      else await act("remove the essence message", "delete_essence_msg", { message_id: Number(id) });
      return { ok: true, action: args.action === "set" ? "set" : "deleted", messageId: id };
    },
  });

  const setGroupCard = defineChannelTool({
    name: "onebot_set_group_card",
    description:
      "In the current QQ group: target=card sets a member's group nickname (群名片; empty clears it; user_id defaults to the author of the replied-to message), target=group_name renames the group.",
    schema: z.object({
      target: z.enum(["card", "group_name"]),
      user_id: qq.optional().describe("Member (target=card); default: the author of the replied-to message"),
      value: z.string().trim().max(60).describe("New group nickname, or new group name"),
    }),
    anyOf: ["mod"],
    scopes: ["chat"],
    async execute(args, ctx) {
      ownInstance(ctx);
      const groupId = groupOf(ctx);
      if (args.target === "group_name") {
        if (!args.value) throw new PluginToolError("The group name cannot be empty.");
        await act("rename the group", "set_group_name", { group_id: groupId, group_name: args.value });
        deps.rememberGroup(String(groupId), args.value);
        return { ok: true, target: "group_name", name: args.value };
      }
      const userId = args.user_id ?? ctx.turn?.replyToUserId;
      if (!userId) throw new PluginToolError("Provide user_id, or reply to the member's message and ask again.");
      await act("set the group card", "set_group_card", { group_id: groupId, user_id: Number(userId), card: args.value });
      return { ok: true, target: "card", userId, card: args.value };
    },
  });

  const sendPoke = defineChannelTool({
    name: "onebot_send_poke",
    description: "Poke (戳一戳) a member of the current QQ group, or the person in the current private chat. user_id defaults to the author of the replied-to message (group) or the chat partner (private).",
    schema: z.object({
      user_id: qq.optional().describe("Who to poke; default: the replied-to author (group) or the chat partner (private)"),
    }),
    anyOf: ["chat"],
    scopes: ["chat", "dm"],
    async execute(args, ctx) {
      ownInstance(ctx);
      if (ctx.chat.type === "dm") {
        const peer = ctx.chat.chatId;
        const target = args.user_id ?? peer;
        if (target !== peer && target !== deps.selfId()) throw new PluginToolError("In a private chat, only the chat partner can be poked.");
        await pokeWith([["friend_poke", { user_id: Number(target) }], ["send_poke", { user_id: Number(target) }]]);
        return { ok: true, userId: target };
      }
      const groupId = groupOf(ctx);
      const target = args.user_id ?? ctx.turn?.replyToUserId;
      if (!target) throw new PluginToolError("Provide user_id, or reply to the member's message to poke and ask again.");
      await pokeWith([["group_poke", { group_id: groupId, user_id: Number(target) }], ["send_poke", { group_id: groupId, user_id: Number(target) }]]);
      return { ok: true, userId: target };
    },
  });

  /** NapCat and LLOneBot name the action `group_poke`/`friend_poke`; newer NapCat also accepts `send_poke`. */
  async function pokeWith(attempts: Array<[string, Record<string, unknown>]>): Promise<void> {
    let last: unknown;
    for (const [action, params] of attempts) {
      try {
        await deps.call(action, params);
        return;
      } catch (err) {
        if (!(err instanceof Error && err.name === "OneBotError" && /unknown action|action not supported|unsupported action|不支持的?操作/i.test(err.message))) {
          throw new PluginToolError(`QQ poke was not confirmed: ${err instanceof Error ? err.message : String(err)}`);
        }
        last = err;
      }
    }
    throw new PluginToolError(`QQ refused the poke: ${last instanceof Error ? last.message : String(last)}`);
  }

  return [sendPoke, setEssence, setGroupCard];
}
