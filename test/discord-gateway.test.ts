import { expect, mock, test, vi } from "bun:test";
import { FakeSocket, tick } from "./harness.ts";
import { DiscordGateway } from "../plugins/channel-discord/src/gateway.ts";

const options = {
  token: "t",
  intents: 0,
  socket: { hosts: [], proxyMode: "inherit" as const },
  onDispatch: () => undefined,
  log: { warn: () => undefined, debug: () => undefined },
};

test("stopping during gateway lookup prevents a late socket from opening", async () => {
  const lookup = Promise.withResolvers<string>();
  const resolveUrl = mock(() => lookup.promise);
  const connect = mock(() => { throw new Error("unexpected connection"); });
  const stop = new AbortController();
  const gateway = new DiscordGateway({ ...options, resolveUrl, connect, onStatus: () => undefined });
  const running = gateway.run(stop.signal);
  expect(resolveUrl).toHaveBeenCalledTimes(1);
  stop.abort();
  lookup.resolve("wss://gateway.invalid");
  await running;
  expect(connect).not.toHaveBeenCalled();
});

test("consecutive drops back off, but READY and RESUMED each reset the count", async () => {
  const sockets: FakeSocket[] = [];
  const attempts: number[] = [];
  const stop = new AbortController();
  const gateway = new DiscordGateway({
    ...options,
    resolveUrl: async () => "wss://gateway.invalid",
    onStatus: (status) => { if (status.state === "reconnecting") attempts.push(Number(status.attempt)); },
    connect: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  vi.useFakeTimers();
  const running = gateway.run(stop.signal);
  try {
    for (const event of [null, null, "READY", null, "RESUMED", "RESUMED"]) {
      await tick();
      const socket = sockets.shift()!;
      socket.open();
      await tick();
      if (event) {
        const ready = gateway.ready();
        socket.receive(JSON.stringify({ op: 0, s: 1, t: event, d: { session_id: "s" } }));
        await ready;
      }
      socket.close(1006);
      await tick();
      vi.advanceTimersToNextTimer();
    }
    expect(attempts).toEqual([1, 2, 1, 2, 1, 1]);
  } finally {
    stop.abort();
    await running;
    vi.useRealTimers();
  }
});
