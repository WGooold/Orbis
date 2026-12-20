import { createSocket, type Socket as DgramSocket } from "node:dgram";
import {
  DEFAULT_ORBIS_RELAY_STUN_PORTS,
  decodeStunBindingRequest,
  encodeStunBindingSuccessResponse,
} from "@orbis/protocol";

export interface RelayStunResponder {
  readonly host: string;
  readonly ports: readonly [number, number];
  close(): Promise<void>;
}

export function parseRelayStunPortsEnv(
  raw: string | undefined,
): readonly [number, number] | false {
  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_ORBIS_RELAY_STUN_PORTS;
  }
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "off" || trimmed === "false" || trimmed === "0" || trimmed === "none") {
    return false;
  }
  const parts = trimmed.split(",").map((s) => Number(s.trim()));
  if (
    parts.length === 2 &&
    parts.every((p) => Number.isInteger(p) && p >= 0 && p <= 65_535)
  ) {
    return [parts[0]!, parts[1]!] as const;
  }
  return DEFAULT_ORBIS_RELAY_STUN_PORTS;
}

/**
 * Stateless, amplification-safe Dual-Port RFC 5389 STUN Binding Responder co-hosted on Orbis Relay
 * (defaulting to non-3478 UDP ports `34780, 34781` to bypass university campus `UDP 3478` firewall rules).
 * Enforces a strict 60 req/s per-IP token bucket so it cannot be abused for reflection.
 */
export async function startRelayDualPortStunResponder(options: {
  host?: string;
  ports?: readonly [number, number];
  maxRequestsPerIpPerSecond?: number;
} = {}): Promise<RelayStunResponder> {
  const host = options.host ?? "0.0.0.0";
  const [portA, portB] = options.ports ?? DEFAULT_ORBIS_RELAY_STUN_PORTS;
  const maxPerSec = Math.max(5, options.maxRequestsPerIpPerSecond ?? 60);
  const type = host.includes(":") ? "udp6" : "udp4";
  const rateBuckets = new Map<string, { windowStartMs: number; count: number }>();

  const bindOne = async (port: number): Promise<{ sock: DgramSocket; boundPort: number }> => {
    const sock = createSocket(type);
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        sock.removeListener("listening", onListening);
        try {
          sock.close();
        } catch {
          // ignore
        }
        reject(err);
      };
      const onListening = () => {
        sock.removeListener("error", onError);
        resolve();
      };
      sock.once("error", onError);
      sock.once("listening", onListening);
      sock.bind(port, host);
    });
    sock.unref();
    sock.on("error", () => {
      // Ignore transient UDP socket errors after successful bind
    });
    sock.on("message", (msg, rinfo) => {
      const txId = decodeStunBindingRequest(msg);
      if (!txId) return;
      const now = Date.now();
      let bucket = rateBuckets.get(rinfo.address);
      if (!bucket || now - bucket.windowStartMs >= 1_000) {
        if (rateBuckets.size > 4_096) rateBuckets.clear();
        bucket = { windowStartMs: now, count: 0 };
        rateBuckets.set(rinfo.address, bucket);
      }
      bucket.count += 1;
      if (bucket.count > maxPerSec) return;
      try {
        const resp = encodeStunBindingSuccessResponse(txId, rinfo.address, rinfo.port);
        sock.send(resp, rinfo.port, rinfo.address);
      } catch {
        // ignore invalid remote endpoint
      }
    });
    const addr = sock.address();
    return { sock, boundPort: typeof addr === "object" && addr ? addr.port : port };
  };

  const first = await bindOne(portA);
  let second: { sock: DgramSocket; boundPort: number };
  try {
    second = await bindOne(portB);
  } catch (err) {
    first.sock.removeAllListeners();
    await new Promise<void>((res) => {
      try {
        first.sock.close(() => res());
      } catch {
        res();
      }
    });
    throw err;
  }

  return {
    host,
    ports: [first.boundPort, second.boundPort] as const,
    async close() {
      await Promise.all(
        [first.sock, second.sock].map(
          (s) =>
            new Promise<void>((res) => {
              s.removeAllListeners();
              try {
                s.close(() => res());
              } catch {
                res();
              }
            }),
        ),
      );
    },
  };
}
