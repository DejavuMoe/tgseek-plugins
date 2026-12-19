import { describe, expect, jest, test } from "bun:test";
import { PluginToolError } from "@tgseek/sdk";
import { createTestHost } from "@tgseek/sdk/testing";
import manifest from "../plugins/edge-tts/plugin.json";
import plugin from "../plugins/edge-tts/src/index.ts";
import { secMsGec } from "../plugins/edge-tts/src/protocol.ts";
import { validateManifestV2 } from "../scripts/schema.ts";

class Socket {
  sent: string[] = [];
  closed = false;
  binaryType = "";
  onopen?: () => void;
  onmessage?: (event: { data: unknown }) => void;
  onerror?: (error: Error) => void;
  onclose?: () => void;
  send(text: string) { this.sent.push(text); }
  close() { this.closed = true; this.onclose?.(); }
  receive(data: unknown) { this.onmessage?.({ data }); }
  end() { this.receive("X-RequestId:test\r\nPath:turn.end\r\n\r\n"); }
}

async function setup(config = {}) {
  const socket = new Socket();
  const connections: { url: URL; headers: Headers }[] = [];
  const host = await createTestHost(plugin, {
    config,
    wsConnect(url, options) {
      connections.push({ url: new URL(url), headers: new Headers(options?.headers) });
      return socket as unknown as WebSocket;
    },
  });
  return { host, socket, connections };
}

function frame(payload: Uint8Array, path = "audio") {
  const header = Buffer.from(`X-RequestId:${"a".repeat(250)}\r\nPath:${path}\r\nContent-Type:audio/mpeg\r\n`);
  const result = new Uint8Array(2 + header.length + payload.length);
  new DataView(result.buffer).setUint16(0, header.length);
  result.set(header, 2);
  result.set(payload, 2 + header.length);
  return result.buffer;
}

test("Edge declares one guarded network host and one TTS provider", async () => {
  expect(validateManifestV2(manifest)).toEqual([]);
  expect(manifest.permissions).toEqual({
    network: ["speech.platform.bing.com"], automation: ["provider:tts"], channel: [], storage: [], tools: [], secrets: [],
  });
  const { host } = await setup();
  expect(host.ttsProvider).toMatchObject({ id: "edge", name: "Edge Neural TTS" });
  expect(host.ttsProvider?.voices).toHaveLength(13);
  await host.stop();
});

test("Sec-MS-GEC uses Windows ticks at the previous five-minute UTC boundary", () => {
  const now = Date.parse("2025-01-01T00:00:00Z");
  expect(secMsGec(now)).toBe("B0EDD22C7C09868E2F24C10264A8A3EB877773A7B6040B68AFA4FBCBABEA0238");
  expect(secMsGec(now + 299_999)).toBe(secMsGec(now));
  expect(secMsGec(now + 300_000)).not.toBe(secMsGec(now));
});

test("CRLF audio and turn.end paths may precede Content-Type", async () => {
  const { host, socket } = await setup();
  const result = host.synthesize({ text: "test" });
  socket.onopen!();
  socket.receive(frame(Buffer.from("ID3test")));
  socket.receive("Path:turn.end\r\nContent-Type:application/json\r\n\r\n{}");
  expect((await result).bytes).toEqual(Buffer.from("ID3test"));
  expect(socket.closed).toBe(true);
});

test("config precedes escaped SSML, and only audio payloads reach the MP3 result", async () => {
  const { host, socket, connections } = await setup({ defaultVoice: "en-GB-SoniaNeural", rate: -15, pitch: 8 });
  const result = host.synthesize({ text: "<script>&\"'\x00\x08\x0b\x0c\x0e\x1fOK" });
  expect(connections).toHaveLength(1);
  const { url, headers } = connections[0]!;
  expect(url.origin + url.pathname).toBe("wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1");
  expect(url.searchParams.get("Sec-MS-GEC")).toMatch(/^[A-F0-9]{64}$/);
  expect(url.searchParams.get("Sec-MS-GEC-Version")).toBe("1-130.0.2849.68");
  expect(url.searchParams.get("ConnectionId")).toMatch(/^[a-f0-9]{32}$/);
  expect(headers.get("user-agent")).toContain("Edg/");
  expect(headers.get("origin")).toMatch(/^chrome-extension:\/\//);
  expect(socket.binaryType).toBe("arraybuffer");
  expect(socket.sent).toHaveLength(0);
  socket.onopen!();
  expect(socket.sent).toHaveLength(2);
  expect(socket.sent[0]).toContain("Path:speech.config\r\n\r\n");
  expect(JSON.parse(socket.sent[0]!.split("\r\n\r\n")[1]!).context.synthesis.audio.outputFormat).toBe("audio-24khz-48kbitrate-mono-mp3");
  expect(socket.sent[1]).toContain("Path:ssml\r\n\r\n");
  expect(socket.sent[1]).toContain('name="en-GB-SoniaNeural"');
  expect(socket.sent[1]).toContain('rate="-15%" pitch="+8Hz">&lt;script&gt;&amp;&quot;&apos;OK</prosody>');
  socket.receive("Path:turn.start\r\n\r\n");
  socket.receive(frame(Uint8Array.of(0xff)));
  socket.receive(frame(Uint8Array.of(0xfb, 1, 2)));
  socket.receive("Path:audio.metadata\r\n\r\nPath:turn.end");
  socket.receive(frame(Uint8Array.of(3)));
  socket.end();
  const audio = await result;
  expect(audio).toMatchObject({ format: "mp3", mime: "audio/mpeg" });
  expect([...audio.bytes]).toEqual([0xff, 0xfb, 1, 2, 3]);
  expect(socket.closed).toBe(true);
});

for (const [speed, rate] of [[0.25, "-50%"], [0.85, "-15%"], [1, "+0%"], [1.25, "+25%"], [4, "+100%"]] as const) {
  test(`speed ${speed} overrides configured rate with ${rate}`, async () => {
    const { host, socket } = await setup({ rate: 10, pitch: -5 });
    const result = host.synthesize({ text: "test", voice: "ja-JP-KeitaNeural", speed });
    socket.onopen!();
    expect(socket.sent[1]).toContain('name="ja-JP-KeitaNeural"');
    expect(socket.sent[1]).toContain(`rate="${rate}" pitch="-5Hz"`);
    socket.receive(frame(Buffer.from("ID3test")));
    socket.end();
    expect((await result).bytes.length).toBe(7);
  });
}

test("invalid voice, speed or stripped text fails before connecting", async () => {
  const { host, connections } = await setup();
  for (const request of [{ text: "test", voice: 'en-US-"><script>' }, { text: "test", speed: NaN }, { text: "\0" }]) {
    await expect(host.synthesize(request)).rejects.toBeInstanceOf(PluginToolError);
  }
  expect(connections).toHaveLength(0);
});

test("stopping the host closes the socket immediately and rejects the pending synthesis", async () => {
  const { host, socket } = await setup();
  const result = host.synthesize({ text: "test" });
  socket.onopen!();
  expect(socket.sent[1]).toContain("zh-CN-XiaoxiaoNeural");
  const stopped = host.stop();
  expect(socket.closed).toBe(true);
  await expect(result).rejects.toThrow("Edge TTS cancelled.");
  await stopped;
});

test("a stalled connection times out and closes", async () => {
  const { host, socket } = await setup();
  jest.useFakeTimers();
  try {
    const result = host.synthesize({ text: "test" });
    jest.advanceTimersByTime(30_000);
    await expect(result).rejects.toThrow("Edge TTS timed out.");
    expect(socket.closed).toBe(true);
  } finally {
    jest.useRealTimers();
  }
});

describe("safe errors close the socket", () => {
  const cases: [string, (socket: Socket) => void, string][] = [
    ["empty audio", (s) => s.end(), "Edge TTS returned empty audio."],
    ["bad MP3", (s) => { s.receive(frame(Buffer.from("html"))); s.end(); }, "Edge TTS returned invalid MP3 audio."],
    ["short frame", (s) => s.receive(Uint8Array.of(0)), "Invalid Edge TTS audio frame."],
    ["truncated header", (s) => s.receive(Uint8Array.of(1, 0, 3)), "Invalid Edge TTS audio frame."],
    ["wrong path", (s) => s.receive(frame(Buffer.from("ID3"), "audio.metadata")), "Invalid Edge TTS audio frame."],
    ["protocol error", (s) => s.receive("Path:error\r\n\r\nprovider failed"), "Edge TTS protocol error."],
    ["aggregate limit", (s) => {
      const half = frame(new Uint8Array(8 * 1024 * 1024));
      s.receive(half); s.receive(half); s.receive(frame(Uint8Array.of(1)));
    }, "Edge TTS audio exceeds 16 MiB."],
    ["socket error", (s) => s.onerror!(new Error("sensitive detail")), "Edge TTS connection failed."],
    ["premature close", (s) => s.close(), "Edge TTS connection closed early."],
  ];
  for (const [name, action, message] of cases) {
    test(name, async () => {
      const { host, socket } = await setup();
      const result = host.synthesize({ text: "test" });
      socket.onopen!();
      action(socket);
      await expect(result).rejects.toBeInstanceOf(PluginToolError);
      await expect(result).rejects.toMatchObject({ message });
      expect(socket.closed).toBe(true);
    });
  }
});
