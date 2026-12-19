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

import * as common from "../lib/common.ts";

test("OP-50 cancel declared and streamed overflow without draining", async () => {
  for (const declared of [false, true]) {
    let cancelled = false, reads = 0;
    const body = new ReadableStream({
      pull(c) { if (++reads > 4) c.close(); else c.enqueue(new Uint8Array(2)); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    const res = new Response(body, declared ? { headers: { "content-length": "10" } } : {});
    await expect(common.readCapped(res, 3)).rejects.toThrow(/larger/);
    expect(cancelled).toBe(true);
    expect(reads).toBe(declared ? 0 : 2);
  }
});

test("OP-38 only stable sessions reset reconnect delays", () => {
  const retry = new common.ReconnectBackoff();
  expect(retry.next(0, 0)).toBeGreaterThanOrEqual(500);
  retry.next(0, 1);
  expect(retry.next(0, 2)).toBeGreaterThanOrEqual(2000);
  expect(retry.next(0, 60_000)).toBeLessThanOrEqual(1000);
});

test("OP-49 completeMarkdown closers and cursor do not break matching", () => {
  expect(common.matchesPreview("Hello **wor** ▌  ", "Hello **world**")).toBe(true);
  expect(common.matchesPreview("Hello **wor…** ▌", "Hello **world**")).toBe(true);
  expect(common.matchesPreview("`cod`", "`code`")).toBe(true);
  expect(common.matchesPreview("[docs](https://ex)", "[docs](https://example.org)")).toBe(true);
  expect(common.matchesPreview("** ▌", "unrelated")).toBe(false);
  expect(common.matchesPreview("| ▌", "Scheduled alert: meeting")).toBe(false);
  expect(common.matchesPreview("| ▌", "Col A | Col B\n------+------\nval1  | val2")).toBe(true);
});

test.each([
  "Hello [docs](https://example.com/a) and [spec](https://example.com/b).",
  "请看[文档](https://example.com/doc)里的说明。",
  "| Col A | Col B |\n| --- | --- |\n| val1 | val2 |",
])("OP-49 every partial frame of %s", answer => {
  const plain = answer.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)");
  for (let end = 1; end <= answer.length; end++) {
    // completeMarkdown holds back an unfinished address, leaving its label.
    const frame = answer.slice(0, end).replace(/\[([^\]\n]*)\](?:\([^)\n]*)?$/, "$1").trim();
    expect(common.matchesPreview(frame + " ▌", answer), frame).toBe(true);
    expect(common.matchesPreview(frame, plain), frame).toBe(true);
  }
});

test("OP-49 a capped preview keeps its entire comparable prefix", () => {
  const answer = "word ".repeat(360);
  for (const suffix of ["…", "..."]) {
    const frame = answer.slice(0, 1700) + suffix + " ▌";
    expect(common.matchesPreview(frame, answer)).toBe(true);
    expect(common.matchesPreview(frame, answer.slice(0, 1695) + "other")).toBe(false);
  }
});

test("OP-49 adopt only matching preview text", async () => {
  const previews = new DraftPreviews(100, async () => {});
  for (const empty of ["", "  ", " ▌", "… ▌", "..."]) expect(common.matchesPreview(empty, "other")).toBe(false);
  previews.put("x", undefined, { messageId: "1", draftId: 1, lastText: "Hello docs ▌", lastEditAt: 0 });
  for (const notice of ["Reminder: standup", "Alert: build failed", "Scheduled alert: meeting", "Hello team. Hello docs."]) {
    expect(await previews.take("x", undefined, notice)).toBeUndefined();
  }
  expect((await previews.take("x", undefined, "Hello [docs](https://example.com)"))?.messageId).toBe("1");
});

test("OP-08 an already cancelled or early-exiting loop rejects startup", async () => {
  const pending = new Promise<void>(() => {});
  await expect(common.waitReady(pending, pending, AbortSignal.abort(new Error("cancelled")))).rejects.toThrow("cancelled");
  await expect(common.waitReady(pending, Promise.resolve(), new AbortController().signal)).rejects.toThrow(/stopped/);
});

test("OP-49 an exact draftId adopts the preview whatever the final text says", async () => {
  const previews = new DraftPreviews(0, async () => {});
  previews.put("c", "t", { messageId: "m1", draftId: 7, lastEditAt: 0, lastText: "Thinking… ▌" });
  expect(common.adoptsPreview({ draftId: 7, lastText: "Thinking… ▌" }, "Done: result", 7)).toBe(true);
  expect((await previews.take("c", "t", "Done: result", 7))?.messageId).toBe("m1");
  expect(previews.get("c", "t")).toBeUndefined();
});

test("OP-49 a different draftId neither adopts nor disturbs the active preview", async () => {
  const previews = new DraftPreviews(0, async () => {});
  previews.put("c", undefined, { messageId: "m1", draftId: 7, lastEditAt: 0, lastText: "draft ▌" });
  // The text would pass the prefix guess; the id decides.
  expect(await previews.take("c", undefined, "draft final", 8)).toBeUndefined();
  expect(previews.get("c")?.messageId).toBe("m1");
  expect(await previews.take("c", "other-thread", "draft final", 7)).toBeUndefined();
  expect((await previews.take("c", undefined, "unrelated", 7))?.messageId).toBe("m1");
});

test("OP-49 an unknown draftId finds nothing to adopt", async () => {
  const previews = new DraftPreviews(0, async () => {});
  expect(await previews.take("c", undefined, "answer", 3)).toBeUndefined();
});

test("OP-49 without a draftId an older core keeps the text-prefix guard", async () => {
  const previews = new DraftPreviews(0, async () => {});
  previews.put("c", undefined, { messageId: "m1", draftId: 7, lastEditAt: 0, lastText: "Hello docs ▌" });
  expect(await previews.take("c", undefined, "Scheduled alert: meeting", undefined)).toBeUndefined();
  expect(common.adoptsPreview({ draftId: 7, lastText: "Hello docs ▌" }, "Hello [docs](https://example.com)")).toBe(true);
  expect((await previews.take("c", undefined, "Hello [docs](https://example.com)"))?.messageId).toBe("m1");
});
