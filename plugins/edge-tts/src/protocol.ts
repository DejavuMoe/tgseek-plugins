import { PluginToolError, type PluginTtsRequest, type PluginWebSocket } from "@tgseek/sdk";
import { createHash, randomUUID } from "node:crypto";

const ENDPOINT = "wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1";
const TRUSTED_CLIENT_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
const MAX_AUDIO = 16 * 1024 * 1024;
export const VOICE = /^[A-Za-z]{2,3}-[A-Za-z0-9-]{2,40}$/;
const id = () => randomUUID().replaceAll("-", "");
const signed = (n: number) => n < 0 ? String(n) : `+${n}`;

export function secMsGec(now: number): string {
  // Windows FILETIME counts 100 ns ticks from 1601. Round before converting to ticks.
  const seconds = Math.floor(now / 300_000) * 300 + 11_644_473_600;
  const ticks = BigInt(seconds) * 10_000_000n;
  return createHash("sha256").update(ticks + TRUSTED_CLIENT_TOKEN).digest("hex").toUpperCase();
}

interface Config { defaultVoice: string; rate: number; pitch: number }

function ssml(request: PluginTtsRequest, config: Config): string {
  const voice = request.voice ?? config.defaultVoice;
  if (!VOICE.test(voice)) throw new PluginToolError("Invalid Edge voice.");
  const text = request.text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, "").trim()
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&apos;");
  if (!text) throw new PluginToolError("Edge TTS needs non-empty text.");
  if (request.speed !== undefined && !Number.isFinite(request.speed)) throw new PluginToolError("Invalid Edge speech speed.");
  const rate = request.speed === undefined ? config.rate : Math.max(-50, Math.min(100, Math.round((request.speed - 1) * 100)));
  const locale = voice.split("-").slice(0, 2).join("-");
  return `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${locale}">`
    + `<voice name="${voice}"><prosody rate="${signed(rate)}%" pitch="${signed(config.pitch)}Hz">${text}</prosody></voice></speak>`;
}

function audioFrame(data: unknown): Uint8Array | undefined {
  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
  if (!(bytes instanceof Uint8Array) || bytes.length < 2) return;
  const offset = 2 + bytes[0]! * 256 + bytes[1]!;
  if (offset > bytes.length || !/^Path:audio\r?$/m.test(new TextDecoder().decode(bytes.subarray(2, offset)))) return;
  return bytes.subarray(offset);
}

export async function synthesize(request: PluginTtsRequest, ctx: { ws: PluginWebSocket; signal: AbortSignal }, config: Config) {
  const body = ssml(request, config);
  const { signal } = ctx;
  if (signal.aborted) throw new PluginToolError("Edge TTS cancelled.");
  const query = new URLSearchParams({
    TrustedClientToken: TRUSTED_CLIENT_TOKEN, "Sec-MS-GEC": secMsGec(Date.now()),
    "Sec-MS-GEC-Version": "1-130.0.2849.68", ConnectionId: id(),
  });
  let socket: WebSocket;
  try {
    socket = ctx.ws.connect(`${ENDPOINT}?${query}`, { headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0",
      Origin: "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold",
    } });
  } catch {
    throw new PluginToolError("Edge TTS connection failed.");
  }

  const { promise, resolve, reject } = Promise.withResolvers<Uint8Array>();
  const close = () => {
    try { socket.close(); } catch { /* already closed */ }
  };
  const fail = (message: string, terminate = false) => {
    reject(new PluginToolError(message));
    if (terminate) close();
  };
  const cancel = () => { fail("Edge TTS cancelled."); close(); };
  const timer = setTimeout(() => fail("Edge TTS timed out."), 30_000);
  timer.unref?.();
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    socket.binaryType = "arraybuffer";
    socket.onerror = () => fail("Edge TTS connection failed.");
    socket.onclose = () => fail("Edge TTS connection closed early.");
    socket.onopen = () => {
      const timestamp = new Date().toUTCString();
      const audio = {
        metadataoptions: { sentenceBoundaryEnabled: "false", wordBoundaryEnabled: "false" },
        outputFormat: "audio-24khz-48kbitrate-mono-mp3",
      };
      try {
        socket.send(`X-Timestamp:${timestamp}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n`
          + JSON.stringify({ context: { synthesis: { audio } } }) + "\r\n");
        socket.send(`X-RequestId:${id()}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${timestamp}\r\nPath:ssml\r\n\r\n${body}`);
      } catch {
        fail("Edge TTS request failed.");
      }
    };
    socket.onmessage = ({ data }) => {
      try {
        if (typeof data === "string") {
          const path = /^Path:([^\r\n]+)/m.exec(data)?.[1]?.trim() ?? "";
          if (/error/i.test(path)) return fail("Edge TTS protocol error.", true);
          if (path !== "turn.end") return;
          if (!size) return fail("Edge TTS returned empty audio.");
          const bytes = Buffer.concat(chunks, size);
          // An ID3 tag or MPEG Layer III sync word, including MPEG-2 at 24 kHz.
          if (bytes.toString("latin1", 0, 3) !== "ID3" && !(bytes[0] === 0xff && (bytes[1]! & 0xe6) === 0xe2)) {
            return fail("Edge TTS returned invalid MP3 audio.");
          }
          resolve(bytes);
          return;
        }
        const chunk = audioFrame(data);
        if (!chunk) return fail("Invalid Edge TTS audio frame.");
        size += chunk.length;
        if (size > MAX_AUDIO) return fail("Edge TTS audio exceeds 16 MiB.");
        if (chunk.length) chunks.push(new Uint8Array(chunk));
      } catch {
        fail("Invalid Edge TTS audio frame.");
      }
    };
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    return { bytes: await promise, mime: "audio/mpeg", format: "mp3" as const };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
    socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
    close();
  }
}
