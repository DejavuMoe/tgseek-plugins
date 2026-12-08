// @bun
// plugins/web-toolkit/src/index.ts
import { definePlugin, getJsonPath, isValidTimeZone, z } from "@tgseek/sdk";
var webToolkit = definePlugin({
  id: "web-toolkit",
  version: "2.0.0",
  name: "Web Toolkit",
  description: "Extract JSON fields and format timestamps in an IANA time zone.",
  risk: "safe",
  category: "utility",
  permissions: { tools: ["json_extract", "timezone_format"] },
  setup(api) {
    api.tool({
      name: "json_extract",
      description: "Read a dotted path from JSON text.",
      schema: z.object({ json: z.string().max(65536), path: z.string().min(1).max(256) }),
      anyOf: ["chat"],
      async execute({ json, path }) {
        const value = getJsonPath(JSON.parse(json), path);
        return value === undefined ? { found: false } : { found: true, value };
      }
    });
    api.tool({
      name: "timezone_format",
      description: "Format epoch milliseconds in an IANA time zone.",
      schema: z.object({ timestamp: z.int().min(-8640000000000000).max(8640000000000000), timeZone: z.string().refine(isValidTimeZone) }),
      anyOf: ["chat"],
      async execute({ timestamp, timeZone }) {
        return new Intl.DateTimeFormat("sv-SE", { dateStyle: "short", timeStyle: "medium", timeZone }).format(timestamp);
      }
    });
  }
});
var src_default = webToolkit;
export {
  src_default as default,
  webToolkit
};
