import type {
  AgentKind,
  GeminiWebAttach,
  RuntimeEvent,
  RuntimeMetadata,
} from "@orbis/protocol";
import type { ToolContentStore } from "@orbis/runtime-bridge";
import type { AgentBackend } from "./agent-backend.js";

export const GEMINI_WEB_KIND = "geminiWeb" as const satisfies AgentKind;
export const GEMINI_WEB_RUNTIME_PREFIX = "gemini-web:";
export const GEMINI_WEB_MODE_SETTING = "geminiWeb.mode";
export const GEMINI_WEB_MCP_SETTING = "geminiWeb.mcp";

export type GeminiWebMode = "task" | "chat";

export function isGeminiWebId(id: unknown): boolean {
  return typeof id === "string" && id.startsWith(GEMINI_WEB_RUNTIME_PREFIX);
}

export function defaultComputerMcpHandle(hostName: string | undefined): string {
  const cleaned = (hostName ?? "").trim().replace(/^@+/u, "").trim();
  if (!cleaned) return "";
  const dotMatch = /^Orbis\s*[·•]\s*(.+)$/iu.exec(cleaned);
  const rawBody = dotMatch ? dotMatch[1]!.trim() : cleaned;
  if (/^Orbis(?:\s+|$)/iu.test(rawBody)) {
    return rawBody.replace(/\s+/gu, " ").trim();
  }
  const tokens = rawBody
    .replace(/[-_]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .split(" ")
    .filter(Boolean)
    .map(token => (/^[a-z]+$/u.test(token) ? token[0]!.toUpperCase() + token.slice(1) : token));
  return tokens.length > 0 ? `Orbis ${tokens.join(" ")}` : "";
}

export type GeminiMcpToolCallEvent = {
  readonly callId: string;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly phase: "start" | "finish";
  readonly startedAt: number;
  readonly completedAt?: number | undefined;
  readonly ok?: boolean | undefined;
  readonly preview?: string | undefined;
  readonly fullText?: string | undefined;
  readonly error?: string | undefined;
};

export type GeminiWebRuntimeOptions = {
  readonly stateDir: string;
  readonly hostId?: string | undefined;
  readonly getHostName?: (() => string | undefined) | undefined;
  readonly port?: number | undefined;
  readonly autoLaunchChrome?: boolean | undefined;
  readonly extensionWaitTimeoutMs?: number | undefined;
  readonly taskTimeoutMs?: number | undefined;
  readonly hasRemoteDevice?: (() => boolean) | undefined;
  readonly log?: ((line: string) => void) | undefined;
  readonly launchChromeTab?: ((url: string) => Promise<void>) | undefined;
};

export interface GeminiWebRuntimeController extends AgentBackend {
  readonly kind: typeof GEMINI_WEB_KIND;
  readonly pid: number | null;
  onStatusChange?: ((status: GeminiWebAttach) => void) | undefined;
  onCatalogChange?: (() => void) | undefined;
  onMetadataChange?: ((metadata: RuntimeMetadata) => void) | undefined;
  onOffline?: ((metadata: RuntimeMetadata, reason: string) => void) | undefined;
  onReadyChange?: (() => void) | undefined;
  setEventSink(sink: (event: RuntimeEvent, runtimeId: string) => void): void;
  setToolContentStore(store: ToolContentStore, hostId: string): void;
  start(): Promise<void>;
  stop(options?: { disableExtension?: boolean }): Promise<void>;
  status(): GeminiWebAttach;
  canLaunch(): boolean;
  directoryEntries(): RuntimeMetadata[];
  announce(runtimeId?: string): void;
  recordGeminiMcpToolCall(event: GeminiMcpToolCallEvent): void;
  openGeminiWebTab(): Promise<void>;
  extensionDirectory(): string;
}
