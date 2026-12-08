import { expect, mock, test } from "bun:test";
import { openSocket, type ChannelWebSocketLike } from "../lib/common.ts";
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
