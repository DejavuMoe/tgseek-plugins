// @bun
// plugins/chat-notes/src/index.ts
import { definePlugin, defineTool, PluginToolError, z } from "@tgseek/sdk";
var KEY = "notes";
var src_default = definePlugin({
  id: "chat-notes",
  name: "Chat Notes",
  description: "Add, list and clear short notes scoped to the current conversation.",
  version: "2.0.0",
  risk: "safe",
  category: "productivity",
  permissions: {
    tools: ["notes_add", "notes_clear", "notes_list"],
    storage: ["chat"]
  },
  configSchema: z.object({
    maxNotes: z.number().int().min(1).max(200).default(50)
  }),
  setup(api) {
    api.tool(defineTool({
      name: "notes_add",
      description: "Save a short note for the current chat. Use when someone asks the bot to remember or note something for this group.",
      schema: z.object({ text: z.string().trim().min(1).max(500).describe("The note, in the user's words") }),
      anyOf: ["chat"],
      async execute({ text }, ctx) {
        const notes = ctx.storage.get(KEY) ?? [];
        notes.push({ text, by: ctx.caller.name, at: Date.now() });
        const kept = notes.slice(-api.config.maxNotes);
        ctx.storage.set(KEY, kept);
        return { saved: true, total: kept.length };
      }
    }));
    api.tool(defineTool({
      name: "notes_list",
      description: "List the notes saved for the current chat, newest first.",
      schema: z.object({ limit: z.number().int().min(1).max(50).default(10) }),
      anyOf: ["chat"],
      async execute({ limit }, ctx) {
        const notes = ctx.storage.get(KEY) ?? [];
        return { total: notes.length, notes: notes.slice(-limit).reverse() };
      }
    }));
    api.tool(defineTool({
      name: "notes_clear",
      description: "Delete every note of the current chat. Only moderators may do this.",
      schema: z.object({ confirm: z.literal(true) }),
      anyOf: ["mod"],
      scopes: ["chat"],
      async execute(_args, ctx) {
        if (!ctx.storage.delete(KEY))
          throw new PluginToolError("\u8FD9\u4E2A\u4F1A\u8BDD\u8FD8\u6CA1\u6709\u7B14\u8BB0\u3002");
        api.log.info("notes cleared", { scope: ctx.chat.scopeKey });
        return { cleared: true };
      }
    }));
  }
});
export {
  src_default as default
};
