import { expect, mock, test, vi } from "bun:test";
import { DraftPreviews, MAX_REACTION_CHARS, MAX_REACTIONS, openSocket, reactionList, type ChannelWebSocketLike } from "../lib/common.ts";
import { FakeSocket } from "./harness.ts";

const url = "wss://example.com/gateway";

test("openSocket forwards headers and protocols to the core in proxy mode", () => {
  const headers = { authorization: "Bearer test" };
  const protocols = ["events"];
  const socket = new FakeSocket(url) as unknown as WebSocket;
  const connect = mock<ChannelWebSocketLike["connect"]>(() => socket);

  expect(openSocket(url, {
    hosts: [], proxyMode: "proxy", ws: { connect }, headers, protocols, binaryType: "arraybuffer",
  })).toBe(socket);
  expect(connect).toHaveBeenCalledTimes(1);
  expect(connect).toHaveBeenCalledWith(url, { headers, protocols });
  expect(socket.binaryType).toBe("arraybuffer");
});

test("openSocket fails closed in proxy mode without a core WebSocket facade", () => {
  expect(() => openSocket(url, { hosts: ["example.com"], proxyMode: "proxy" }))
    .toThrow("cannot be routed through the web proxy");
});

test("reactionList dedupes, drops empty and over-long names and keeps the core's limits", () => {
  expect(reactionList(["👍", "", "👍", "x".repeat(MAX_REACTION_CHARS + 1), "+1"])).toEqual(["👍", "+1"]);
  expect(reactionList(Array.from({ length: 30 }, (_, i) => `r${i}`))).toHaveLength(MAX_REACTIONS);
});

test("adopting a preview waits for its in-flight edit", async () => {
  const previews = new DraftPreviews(0, async () => {});
  previews.put("c", undefined, { messageId: "m", draftId: 1, lastEditAt: 0, lastText: "A" });
  const edit = Promise.withResolvers<void>();
  const update = previews.update("c", undefined, 1, "AB", undefined, () => edit.promise, () => {});
  const final = previews.take("c");
  expect(previews.get("c")).toBeUndefined();
  await Promise.resolve();
  expect(Bun.peek.status(final)).toBe("pending");
  edit.resolve();
  expect((await final)?.lastText).toBe("AB");
  await update;
});

test("a preview that is still edited is not swept as abandoned; one left alone is", () => {
  const orphans: string[] = [];
  const previews = new DraftPreviews(0, async (_chat, preview) => void orphans.push(preview.messageId), 120);
  vi.useFakeTimers();
  try {
    previews.put("c", undefined, { messageId: "m1", draftId: 1, lastEditAt: Date.now(), lastText: "a" });
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(60);
      previews.touch("c");
    }
    expect(orphans).toEqual([]);
    expect(previews.get("c")?.messageId).toBe("m1");
    vi.advanceTimersByTime(120);
    expect(orphans).toEqual(["m1"]);
    previews.touch("c");
    expect(previews.get("c")).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});
