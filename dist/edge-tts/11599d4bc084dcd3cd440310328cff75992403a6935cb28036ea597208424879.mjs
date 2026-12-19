// @bun
// plugins/edge-tts/src/index.ts
import { definePlugin, z } from "@tgseek/sdk";

// plugins/edge-tts/src/protocol.ts
import { PluginToolError } from "@tgseek/sdk";
import { createHash, randomUUID } from "crypto";
var ENDPOINT = "wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1";
var TRUSTED_CLIENT_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
var MAX_AUDIO = 16 * 1024 * 1024;
var VOICE = /^[A-Za-z]{2,3}-[A-Za-z0-9-]{2,40}$/;
var id = () => randomUUID().replaceAll("-", "");
var signed = (n) => n < 0 ? String(n) : `+${n}`;
function secMsGec(now) {
  const seconds = Math.floor(now / 300000) * 300 + 11644473600;
  const ticks = BigInt(seconds) * 10000000n;
  return createHash("sha256").update(ticks + TRUSTED_CLIENT_TOKEN).digest("hex").toUpperCase();
}
function ssml(request, config) {
  const voice = request.voice ?? config.defaultVoice;
  if (!VOICE.test(voice))
    throw new PluginToolError("Invalid Edge voice.");
  const text = request.text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, "").trim().replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
  if (!text)
    throw new PluginToolError("Edge TTS needs non-empty text.");
  if (request.speed !== undefined && !Number.isFinite(request.speed))
    throw new PluginToolError("Invalid Edge speech speed.");
  const rate = request.speed === undefined ? config.rate : Math.max(-50, Math.min(100, Math.round((request.speed - 1) * 100)));
  const locale = voice.split("-").slice(0, 2).join("-");
  return `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${locale}">` + `<voice name="${voice}"><prosody rate="${signed(rate)}%" pitch="${signed(config.pitch)}Hz">${text}</prosody></voice></speak>`;
}
function audioFrame(data) {
  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
  if (!(bytes instanceof Uint8Array) || bytes.length < 2)
    return;
  const offset = 2 + bytes[0] * 256 + bytes[1];
  if (offset > bytes.length || !/^Path:audio\r?$/m.test(new TextDecoder().decode(bytes.subarray(2, offset))))
    return;
  return bytes.subarray(offset);
}
async function synthesize(request, ctx, config) {
  const body = ssml(request, config);
  const { signal } = ctx;
  if (signal.aborted)
    throw new PluginToolError("Edge TTS cancelled.");
  const query = new URLSearchParams({
    TrustedClientToken: TRUSTED_CLIENT_TOKEN,
    "Sec-MS-GEC": secMsGec(Date.now()),
    "Sec-MS-GEC-Version": "1-130.0.2849.68",
    ConnectionId: id()
  });
  let socket;
  try {
    socket = ctx.ws.connect(`${ENDPOINT}?${query}`, { headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0",
      Origin: "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold"
    } });
  } catch {
    throw new PluginToolError("Edge TTS connection failed.");
  }
  const { promise, resolve, reject } = Promise.withResolvers();
  const close = () => {
    try {
      socket.close();
    } catch {}
  };
  const fail = (message, terminate = false) => {
    reject(new PluginToolError(message));
    if (terminate)
      close();
  };
  const cancel = () => {
    fail("Edge TTS cancelled.");
    close();
  };
  const timer = setTimeout(() => fail("Edge TTS timed out."), 30000);
  timer.unref?.();
  try {
    const chunks = [];
    let size = 0;
    socket.binaryType = "arraybuffer";
    socket.onerror = () => fail("Edge TTS connection failed.");
    socket.onclose = () => fail("Edge TTS connection closed early.");
    socket.onopen = () => {
      const timestamp = new Date().toUTCString();
      const audio = {
        metadataoptions: { sentenceBoundaryEnabled: "false", wordBoundaryEnabled: "false" },
        outputFormat: "audio-24khz-48kbitrate-mono-mp3"
      };
      try {
        socket.send(`X-Timestamp:${timestamp}\r
Content-Type:application/json; charset=utf-8\r
Path:speech.config\r
\r
` + JSON.stringify({ context: { synthesis: { audio } } }) + `\r
`);
        socket.send(`X-RequestId:${id()}\r
Content-Type:application/ssml+xml\r
X-Timestamp:${timestamp}\r
Path:ssml\r
\r
${body}`);
      } catch {
        fail("Edge TTS request failed.");
      }
    };
    socket.onmessage = ({ data }) => {
      try {
        if (typeof data === "string") {
          const path = /^Path:([^\r\n]+)/m.exec(data)?.[1]?.trim() ?? "";
          if (/error/i.test(path))
            return fail("Edge TTS protocol error.", true);
          if (path !== "turn.end")
            return;
          if (!size)
            return fail("Edge TTS returned empty audio.");
          const bytes = Buffer.concat(chunks, size);
          if (bytes.toString("latin1", 0, 3) !== "ID3" && !(bytes[0] === 255 && (bytes[1] & 230) === 226)) {
            return fail("Edge TTS returned invalid MP3 audio.");
          }
          resolve(bytes);
          return;
        }
        const chunk = audioFrame(data);
        if (!chunk)
          return fail("Invalid Edge TTS audio frame.");
        size += chunk.length;
        if (size > MAX_AUDIO)
          return fail("Edge TTS audio exceeds 16 MiB.");
        if (chunk.length)
          chunks.push(new Uint8Array(chunk));
      } catch {
        fail("Invalid Edge TTS audio frame.");
      }
    };
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted)
      cancel();
    return { bytes: await promise, mime: "audio/mpeg", format: "mp3" };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
    socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
    close();
  }
}

// plugins/edge-tts/src/index.ts
var CURATED_VOICES = [
  "zh-CN-XiaoxiaoNeural",
  "zh-CN-YunxiNeural",
  "zh-CN-YunyangNeural",
  "zh-CN-XiaoyiNeural",
  "zh-TW-HsiaoChenNeural",
  "zh-HK-HiuMaanNeural",
  "en-US-AriaNeural",
  "en-US-GuyNeural",
  "en-US-JennyNeural",
  "en-GB-SoniaNeural",
  "ja-JP-NanamiNeural",
  "ja-JP-KeitaNeural",
  "ko-KR-SunHiNeural"
];
var src_default = definePlugin({
  id: "edge-tts",
  version: "1.0.1",
  name: "Edge Neural TTS",
  description: "Microsoft Edge Neural TTS voice synthesis without an API key.",
  names: { en: "Edge Neural TTS", "zh-CN": "Edge \u8BED\u97F3\u5408\u6210" },
  descriptions: {
    en: "Microsoft Edge Neural TTS voice synthesis without an API key.",
    "zh-CN": "\u4F7F\u7528 Microsoft Edge \u795E\u7ECF\u7F51\u7EDC\u8BED\u97F3\u5408\u6210\u6717\u8BFB\u6587\u672C\uFF0C\u65E0\u9700 API \u5BC6\u94A5\u3002"
  },
  risk: "standard",
  category: "utility",
  permissions: { network: ["speech.platform.bing.com"], automation: ["provider:tts"] },
  configSchema: z.object({
    defaultVoice: z.string().regex(VOICE).default("zh-CN-XiaoxiaoNeural"),
    rate: z.number().int().min(-50).max(100).default(0),
    pitch: z.number().int().min(-50).max(50).default(0)
  }).strict(),
  setup(api) {
    api.ttsProvider({
      id: "edge",
      name: "Edge Neural TTS",
      voices: CURATED_VOICES,
      synthesize: (request, ctx) => synthesize(request, ctx, api.config)
    });
  }
});
export {
  src_default as default
};
