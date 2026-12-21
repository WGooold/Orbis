import { createRelayServer, type RelayServer, type RelayServerOptions } from "@orbis/relay";
import { relayHistoryMode } from "../history-delivery.js";
import type { HostServiceOptions } from "../host-service.js";

export async function relayBusinessDeviceURL(upstream: string): Promise<string> {
  return upstream;
}

export async function stopRelayBusinessTransports(): Promise<void> {}

export async function createBusinessRelayServer(options: RelayServerOptions = {}): Promise<RelayServer> {
  return createRelayServer(options);
}

export function relayBusinessHostOptions(url?: string): Pick<HostServiceOptions, "relayHistoryMode" | "opencodeConnection"> {
  void url;
  return {
    relayHistoryMode: relayHistoryMode(process.env.ORBIS_TEST_RELAY_HISTORY_MODE),
    opencodeConnection: false,
  };
}
