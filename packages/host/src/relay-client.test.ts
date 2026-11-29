import { once } from "node:events";
import type { AddressInfo } from "node:net";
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

describe("Host Relay handshake errors", () => {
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
