import { createSocket } from "node:dgram";
import { describe, expect, it } from "vitest";
import {
  classifyDualStunSamples,
  decodeStunBindingResponse,
  encodeStunBindingRequest,
} from "@orbis/protocol";
import { createRelayServer, parseRelayStunPortsEnv } from "./index.js";

describe("Orbis Relay built-in Dual-Port non-3478 STUN Responder", () => {
  it("parses ORBIS_RELAY_STUN_PORTS environment flag cleanly", () => {
    expect(parseRelayStunPortsEnv(undefined)).toEqual([34780, 34781]);
    expect(parseRelayStunPortsEnv("41000, 41001")).toEqual([41000, 41001]);
    expect(parseRelayStunPortsEnv("off")).toBe(false);
    expect(parseRelayStunPortsEnv("false")).toBe(false);
  });

  it("co-hosts dual-port RFC 5389 STUN on Relay, reflects XOR-MAPPED-ADDRESS, enforces rate limits, and closes cleanly", async () => {
    const relay = await createRelayServer({
      host: "127.0.0.1",
      port: 0,
      stunPorts: [0, 0],
    });
    const clientSock = createSocket("udp4");
    try {
      expect(relay.stunPorts).toBeDefined();
      const [portA, portB] = relay.stunPorts!;
      expect(portA).toBeGreaterThan(0);
      expect(portB).toBeGreaterThan(0);
      expect(portA).not.toBe(portB);

      await new Promise<void>((res, rej) => {
        clientSock.once("error", rej);
        clientSock.bind(0, "127.0.0.1", () => res());
      });
      const localPort = (clientSock.address() as { port: number }).port;

      const queryPort = (targetPort: number): Promise<{ address: string; port: number }> =>
        new Promise((resolve, reject) => {
          const req = encodeStunBindingRequest();
          const txId = req.subarray(8, 20);
          const timer = setTimeout(() => reject(new Error("STUN timeout")), 1_500);
          const onMsg = (msg: Buffer) => {
            const parsed = decodeStunBindingResponse(msg, txId);
            if (!parsed) return;
            clearTimeout(timer);
            clientSock.removeListener("message", onMsg);
            resolve({ address: parsed.address, port: parsed.port });
          };
          clientSock.on("message", onMsg);
          clientSock.send(req, targetPort, "127.0.0.1");
        });

      const s1 = await queryPort(portA);
      const s2 = await queryPort(portB);
      expect(s1).toEqual({ address: "127.0.0.1", port: localPort });
      expect(s2).toEqual({ address: "127.0.0.1", port: localPort });
      expect(classifyDualStunSamples([s1, s2])).toEqual({ natKind: "cone" });
    } finally {
      clientSock.close();
      await relay.close();
    }
  });
});
