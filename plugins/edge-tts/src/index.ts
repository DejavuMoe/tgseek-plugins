import { definePlugin, z } from "@tgseek/sdk";
import { synthesize, VOICE } from "./protocol.ts";

const CURATED_VOICES = [
  "zh-CN-XiaoxiaoNeural", "zh-CN-YunxiNeural", "zh-CN-YunyangNeural", "zh-CN-XiaoyiNeural",
  "zh-TW-HsiaoChenNeural", "zh-HK-HiuMaanNeural",
  "en-US-AriaNeural", "en-US-GuyNeural", "en-US-JennyNeural", "en-GB-SoniaNeural",
  "ja-JP-NanamiNeural", "ja-JP-KeitaNeural", "ko-KR-SunHiNeural",
];

export default definePlugin({
  id: "edge-tts",
  version: "1.0.0",
  name: "Edge Neural TTS",
  description: "Microsoft Edge Neural TTS voice synthesis without an API key.",
  names: { en: "Edge Neural TTS", "zh-CN": "Edge 语音合成" },
  descriptions: {
    en: "Microsoft Edge Neural TTS voice synthesis without an API key.",
    "zh-CN": "使用 Microsoft Edge 神经网络语音合成朗读文本，无需 API 密钥。",
  },
  risk: "standard",
  category: "utility",
  permissions: { network: ["speech.platform.bing.com"], automation: ["provider:tts"] },
  configSchema: z.object({
    defaultVoice: z.string().regex(VOICE).default("zh-CN-XiaoxiaoNeural"),
    rate: z.number().int().min(-50).max(100).default(0),
    pitch: z.number().int().min(-50).max(50).default(0),
  }).strict(),
  setup(api) {
    api.ttsProvider({
      id: "edge",
      name: "Edge Neural TTS",
      voices: CURATED_VOICES,
      synthesize: (request, ctx) => synthesize(request, ctx, api.config),
    });
  },
});
