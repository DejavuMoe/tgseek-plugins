/**
 * Test stand-in for the host modules a plugin bundle shares with tgseek
 * (`@tgseek/sdk`, `cordis`, `zod`), registered as Bun virtual modules so the
 * sources and the built `dist/<id>/<sha256>.mjs` bundles load without the core.
 *
 * Helpers mirror the core implementations (src/sdk, src/playbooks/util.ts,
 * src/util/time.ts); keep them in step when the SDK changes.
 */
import { plugin } from "bun";
import type { PluginTtsProvider, PluginTtsRequest, PluginWebSocket } from "@tgseek/sdk";
import { z } from "zod";

export class ChannelFormatError extends Error {
  override name = "ChannelFormatError";
}
const CHANNEL_TOOL_RESULT_BRAND = Symbol.for("tgseek.ChannelToolResult");
export class ChannelToolResult {
  readonly [CHANNEL_TOOL_RESULT_BRAND] = true;
  constructor(readonly data: unknown, readonly post: import("@tgseek/sdk").ChannelToolResult["post"]) {}
}
export class PlaybookAbortError extends Error {
  override name = "PlaybookAbortError";
  constructor(message: string, readonly coverageGaps: unknown[] = []) {
    super(message);
  }
}
export class PluginToolError extends Error {
  override name = "PluginToolError";
}
export class PluginStorageError extends Error {
  override name = "PluginStorageError";
}
export class PluginPermissionError extends Error {
  override name = "PluginPermissionError";
}
export class PluginScopeError extends Error {
  override name = "PluginScopeError";
}
export class PluginBudgetError extends Error {
  override name = "PluginBudgetError";
}
export class ReadOnlyViolationError extends Error {
  override name = "ReadOnlyViolationError";
}
/** The host refused a 2xx answer larger than the request's `maxBytes`. */
export class ConnectorTooLargeError extends Error {
  override name = "ConnectorTooLargeError";
}
export class ConnectorHttpError extends Error {
  override name = "ConnectorHttpError";
  constructor(message: string, readonly status: number, readonly url: string, readonly bodySnippet: string) {
    super(message);
  }
}

const defined = new WeakSet<object>();

export const sdk = {
  z,
  PLUGIN_SCHEMA_VERSION: 2,
  SDK_API_VERSION: 2,
  PERMISSION_DOMAINS: ["channel", "tools", "storage", "network", "secrets", "automation"],
  PLUGIN_RISKS: ["safe", "standard", "elevated"],
  PLUGIN_CATEGORIES: ["channel", "security", "monitoring", "productivity", "utility", "general"],
  SECRET_NAME_RE: /^[a-z0-9][a-z0-9_-]{1,47}$/,
  ChannelFormatError,
  ChannelToolResult,
  PlaybookAbortError,
  PluginToolError,
  PluginStorageError,
  PluginPermissionError,
  PluginScopeError,
  PluginBudgetError,
  ReadOnlyViolationError,
  ConnectorHttpError,
  ConnectorTooLargeError,
  definePlugin(spec: Record<string, unknown>) {
    if (spec.schemaVersion !== undefined && spec.schemaVersion !== 2) throw new Error("unsupported schemaVersion");
    const result = Object.freeze({ ...spec, schemaVersion: 2, sdk: 2 });
    defined.add(result);
    return result;
  },
  isPlugin: (value: unknown) => typeof value === "object" && value !== null && defined.has(value),
  defineTool: <T>(spec: T) => spec,
  defineChannelTool: <T>(spec: T) => spec,
  CHAT_ACTIONS: ["typing", "upload_photo", "upload_audio", "upload_video", "record_voice", "upload_document"],
  OUTBOUND_MEDIA_KINDS: ["photo", "audio", "voice", "video", "animation", "document", "sticker"],
  definePlaybook: <T>(def: T) => def,
  defineChannelDriver: <T>(driver: T) => driver,
  // SDK 2.2
  defineCommand: <T>(spec: T) => spec,
  defineKbImporter: <T>(importer: T) => importer,
  SDK_VERSION: "2.2.0",
  SDK_MIN_CORE_VERSION: "0.6.4",
  sha256Hex: (text: string | Uint8Array) => new Bun.CryptoHasher("sha256").update(text).digest("hex"),
  getJsonPath(value: unknown, path: string): unknown {
    if (!path) return value;
    for (const key of path.split(".")) {
      if (value === null || typeof value !== "object" || !Object.hasOwn(value, key)) return undefined;
      if (Array.isArray(value) && !/^\d+$/.test(key)) return undefined;
      value = (value as Record<string, unknown>)[key];
    }
    return value;
  },
  mdText(text: string, max = 200): string {
    const flat = text.replace(/\s+/g, " ").trim();
    const clipped = flat.length > max ? `${flat.slice(0, max)}…` : flat;
    return clipped.replace(/[\\`*_~|[\]()<>#!]/g, (c) => `\\${c}`);
  },
  mdLink: (label: string, url: string | null | undefined) => (!url || !/^https?:\/\/[^\s()<>]+$/.test(url) ? label : `[${label}](${url})`),
  isValidTimeZone(tz: string): boolean {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  },
  extractJsonObject(text: string): unknown {
    const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
    for (const c of [fence?.[1], text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)]) {
      if (!c?.trim()) continue;
      try {
        return JSON.parse(c);
      } catch { /* next */ }
    }
    return null;
  },
  formatLocal(ms: number, timeZone: string): string {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(ms).map((x) => [x.type, x.value]));
    return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
  },
  localDate(ms: number, timeZone: string): string {
    return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(ms);
  },
  gapFromError: (area: string, err: unknown, repo?: string) => ({ area, ...(repo ? { repo } : {}), reason: err instanceof Error ? err.message : String(err) }),
  playbookToolRunner: (tools: ReadonlyArray<{ name: string }>) => ({ definitions: () => tools.map((t) => ({ name: t.name })), run: async () => ({ content: "", isError: false }) }),
};

plugin({
  name: "tgseek host modules (test)",
  setup(build) {
    // Standalone catalog CI has no core checkout. Prefer the real SDK test host in the submodule.
    try {
      require.resolve("@tgseek/sdk/testing");
    } catch {
      build.module("@tgseek/sdk/testing", () => ({ loader: "object", exports: {
        async createTestHost(plugin: any, options: { config: unknown; wsConnect: PluginWebSocket["connect"] }) {
          const lifetime = new AbortController();
          let ttsProvider!: PluginTtsProvider;
          await plugin.setup({
            config: plugin.configSchema.parse(options.config),
            ttsProvider(provider: PluginTtsProvider) { ttsProvider = provider; },
          });
          return {
            ttsProvider,
            synthesize: (request: PluginTtsRequest) => ttsProvider.synthesize(request, {
              ws: { connect: options.wsConnect }, signal: lifetime.signal, http: {} as never,
            }),
            stop: async () => lifetime.abort(),
          };
        },
      } }));
    }
    build.module("@tgseek/sdk", () => ({ exports: sdk, loader: "object" }));
    build.module("zod", () => ({ exports: { z, default: z }, loader: "object" }));
    build.module("cordis", () => ({ exports: { Context: class Context {}, Service: class Service {} }, loader: "object" }));
  },
});
