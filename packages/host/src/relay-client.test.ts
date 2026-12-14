import { once } from "node:events";
import type { AddressInfo, Socket } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { PROTOCOL_VERSION } from "@orbis/protocol";
import { HostRelayClient, RelayAuthenticationError } from "./relay-client.js";
import { createRelayServer } from "@orbis/relay";

const expectHandshakeFailure = async (response: object, expected: RegExp, expectedCode?: string): Promise<void> => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  server.on("connection", (socket) => {
    socket.once("message", () => {
      socket.send(JSON.stringify(response), () => socket.close(1008, "invalid_message"));
    });
  });
  const onAuthenticationError = vi.fn();
  const client = new HostRelayClient({
    relayUrl: `ws://127.0.0.1:${port}`,
    credential: "secret",
    runtime: { runtimeId: "host-1", name: "Host", cwd: "/", status: "idle" },
    onFrame: () => undefined,
    reconnect: false,
    onAuthenticationError,
  });
  try {
    await expect(client.start()).rejects.toThrow(expected);
    if (expectedCode) {
      expect(onAuthenticationError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: expectedCode }));
      expect(onAuthenticationError.mock.calls[0]![0]).toBeInstanceOf(RelayAuthenticationError);
    } else expect(onAuthenticationError).not.toHaveBeenCalled();
  } finally {
    await client.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
};

async function readyRelayOptions(server: WebSocketServer) {
  await once(server, "listening");
  server.on("connection", socket => socket.once("message", () => {
    socket.send(JSON.stringify({ type: "runtime.ready", protocolVersion: PROTOCOL_VERSION, runtimeId: "host-1" }));
  }));
  return {
    relayUrl: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
    credential: "secret",
    runtime: { runtimeId: "host-1", name: "Host", cwd: "/", status: "idle" as const },
    onFrame: () => undefined,
  };
}

describe("Host Relay handshake errors", () => {
  // A reachable TCP peer can stop responding before the WebSocket upgrade. The
  // authentication timeout is not running yet; the next dial must still happen.
  it("redials after a stalled upgrade and authenticates on the replacement socket", async () => {
    let attempts = 0;
    let stalled: Socket | undefined;
    const server = new WebSocketServer({
      host: "127.0.0.1", port: 0,
      verifyClient: (info, accept) => {
        if (++attempts === 2) stalled = info.req.socket;
        else accept(true);
      },
    });
    const client = new HostRelayClient({
      ...await readyRelayOptions(server),
      openTimeoutMs: 250, maxReconnectDelayMs: 10,
    });
    try {
      await client.start();
      for (const socket of server.clients) socket.terminate();
      await vi.waitFor(() => {
        expect(attempts).toBe(3);
        expect(client.state).toBe("connected");
      }, { timeout: 2_000 });
    } finally {
      stalled?.destroy();
      await client.stop();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  // stop() can race the same half-open upgrade. ws emits an asynchronous
  // error on termination; no uncaught error or extra reconnect may escape.
  it("stops while the initial upgrade is pending", async () => {
    let stalled: Socket | undefined;
    const server = new WebSocketServer({
      host: "127.0.0.1", port: 0,
      verifyClient: (info, accept) => {
        if (stalled) accept(false);
        else stalled = info.req.socket;
      },
    });
    const client = new HostRelayClient(await readyRelayOptions(server));
    const starting = client.start();
    try {
      await vi.waitFor(() => expect(stalled).toBeDefined());
      const rejected = expect(starting).rejects.toThrow("Host Relay stopped");
      await client.stop();
      await rejected;
      expect(client.state).toBe("closed");
    } finally {
      stalled?.destroy();
      await client.stop();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  // Both missed pongs and abrupt peer closes can produce 1006. Preserve the
  // local trigger without persisting a peer's arbitrary reason string.
  it.each(["heartbeat_timeout", "socket_close"] as const)("distinguishes %s in disconnect diagnostics", async cause => {
    const onStateChange = vi.fn();
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0, autoPong: false });
    const client = new HostRelayClient({
      ...await readyRelayOptions(server), onStateChange,
      heartbeatIntervalMs: cause === "heartbeat_timeout" ? 50 : 0, reconnect: false,
    });
    try {
      await client.start();
      if (cause === "socket_close") {
        for (const socket of server.clients) socket.close(1001, "do not log");
      }
      await vi.waitFor(() => expect(client.state).toBe("closed"));
      expect(onStateChange).toHaveBeenCalledWith("reconnecting", { cause, closeCode: cause === "socket_close" ? 1001 : 1006 });
    } finally {
      await client.stop();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it("prompts an update when Relay sends the dedicated version error", async () => {
    await expectHandshakeFailure({
      type: "protocol.error",
      code: "protocol_version_mismatch",
      message: "Protocol version mismatch. Update Orbis Host to the latest version.",
    }, /协议版本不兼容.*更新到最新版本/u);
  });

  it("prompts an update when Relay rejects the authenticate protocol version", async () => {
    await expectHandshakeFailure({
      type: "protocol.error",
      code: "invalid_message",
      message: "Message does not match the runtime protocol (type=runtime.authenticate, fields=credential,protocolVersion,role,runtime,type, issuePaths=protocolVersion)",
    }, /协议版本不兼容.*更新到最新版本/u);
  });

  it("prompts an update when runtime.ready has an incompatible protocol version", async () => {
    await expectHandshakeFailure({
      type: "runtime.ready",
      protocolVersion: PROTOCOL_VERSION - 1,
      runtimeId: "host-1",
    }, /协议版本不兼容.*更新到最新版本/u);
  });

  it("preserves non-version authentication failures", async () => {
    await expectHandshakeFailure({
      type: "protocol.error",
      code: "unauthorized",
      message: "Invalid runtime credential",
    }, /Relay 认证失败：unauthorized Invalid runtime credential/u, "unauthorized");
  });

  it("does not redial after runtime authentication is rejected", async () => {
    const relay = await createRelayServer({ port: 0, host: "127.0.0.1", runtimeCredentials: ["correct"] });
    const errors: string[] = [];
    const client = new HostRelayClient({
      relayUrl: relay.url,
      credential: "wrong",
      runtime: { runtimeId: "host-1", name: "Host", cwd: "/", status: "idle" },
      onFrame: () => undefined,
      onProtocolError: code => errors.push(code),
      reconnect: false,
    });
    try {
      await expect(client.start()).rejects.toThrow("unauthorized");
      expect(errors).toEqual(["unauthorized"]);
      expect(client.state).toBe("closed");
    } finally {
      await client.stop();
      await relay.close();
    }
  });
});
