import { expect, test } from "bun:test";
import { FakeSocket, until } from "./harness.ts";
import { DiscordGateway } from "../plugins/channel-discord/src/gateway.ts";

test("a connection that worked starts the reconnect count over", async () => {
  const sockets: FakeSocket[] = [];
  const attempts: number[] = [];
  const stop = new AbortController();
  const gateway = new DiscordGateway({
    token: "t",
    intents: 0,
    resolveUrl: async () => "wss://gateway.invalid",
    socket: { hosts: [], proxyMode: "inherit" },
    onDispatch: () => undefined,
    onStatus: (status) => { if (status.state === "reconnecting") attempts.push(Number(status.attempt)); },
    log: { warn: () => undefined, debug: () => undefined },
    connect: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  const running = gateway.run(stop.signal);
  // Three connections in a row reach READY and are then dropped by the network.
  for (let i = 0; i < 3; i++) {
    await until(() => sockets.length > i, 5000);
    const socket = sockets[i]!;
    socket.open();
    socket.receive(JSON.stringify({ op: 0, s: 1, t: "READY", d: { session_id: "s" } }));
    await until(() => true);
    socket.close(1006);
    await until(() => attempts.length > i);
  }
  // Each drop is a first failure, not one more step of the back-off.
  expect(attempts).toEqual([1, 1, 1]);
  stop.abort();
  await running;
}, 20_000);
