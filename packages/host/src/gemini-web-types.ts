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

export function isGeminiWebId(id: unknown): boolean {
  return typeof id === "string" && id.startsWith(GEMINI_WEB_RUNTIME_PREFIX);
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
  announce(runtimeId?: string): void;
  recordGeminiMcpToolCall(event: GeminiMcpToolCallEvent): void;
  openGeminiWebTab(): Promise<void>;
  extensionDirectory(): string;
}
