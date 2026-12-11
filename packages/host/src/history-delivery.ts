/** Relay history isolation mode ("background" isolates catchup/history from live chat msg queue). */
export type RelayHistoryMode = "shared" | "background";

export function relayHistoryMode(value: unknown): RelayHistoryMode {
  if (value === undefined || value === "background") return "background";
  if (value === "shared") return "shared";
  throw new Error("relayHistoryMode / ORBIS_RELAY_HISTORY_MODE 必须是 shared 或 background");
}
