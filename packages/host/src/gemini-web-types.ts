import type {
  AgentKind,
  GeminiWebAttach,
  InteractionResponse,
  RuntimeEvent,
  RuntimeMetadata,
} from "@orbis/protocol";
import type { ToolContentStore } from "@orbis/runtime-bridge";
import type { AgentBackend } from "./agent-backend.js";
import type { GeminiWebBrowserKind } from "./gemini-web-browser.js";

export const GEMINI_WEB_KIND = "geminiWeb" as const satisfies AgentKind;
export const GEMINI_WEB_RUNTIME_PREFIX = "gemini-web:";
export const GEMINI_WEB_MODE_SETTING = "geminiWeb.mode";
export const GEMINI_WEB_MCP_SETTING = "geminiWeb.mcp";
export const GEMINI_WEB_INTERACTION_EXTENSION_ID = "orbis.gemini.web";

export type GeminiWebMode = "task" | "chat";

export type GeminiWebInteractionOption = {
  readonly value: string;
  readonly label: string;
  readonly description?: string | undefined;
};

export type GeminiWebInteractionQuestion = {
  readonly id: string;
  readonly header?: string | undefined;
  readonly question: string;
  readonly options: readonly GeminiWebInteractionOption[];
  readonly multiSelect?: boolean | undefined;
  readonly allowOther?: boolean | undefined;
};

export type GeminiWebDetectedInteraction = {
  readonly fingerprint: string;
  readonly subkind: "mcp_tool" | "action_confirm" | "questionnaire" | "input";
  readonly kind: "confirm" | "select" | "multi-select" | "input" | "questionnaire";
  readonly title: string;
  readonly description?: string | undefined;
  readonly toolName?: string | undefined;
  readonly argumentSummary?: string | undefined;
  readonly confirmLabel?: string | undefined;
  readonly cancelLabel?: string | undefined;
  readonly placeholder?: string | undefined;
  readonly minSelections?: number | undefined;
  readonly maxSelections?: number | undefined;
  readonly options?: readonly GeminiWebInteractionOption[] | undefined;
  readonly questions?: readonly GeminiWebInteractionQuestion[] | undefined;
};

export type GeminiWebApprovedMcpHint = {
  readonly toolName?: string | undefined;
  readonly argumentSummary?: string | undefined;
};

export type GeminiWebInteractionAction = {
  readonly actionId: string;
  readonly requestId: string;
  readonly sessionUuid: string;
  readonly taskId?: string | undefined;
  readonly chatUrl: string;
  readonly fingerprint: string;
  readonly response: InteractionResponse;
};

export type GeminiWebInteractionAck = {
  readonly actionId: string;
  readonly ok: boolean;
  readonly applied?: boolean | undefined;
  readonly alreadyResolved?: boolean | undefined;
  readonly error?: string | undefined;
};

export type GeminiWebModelChoice = {
  readonly value: string;
  readonly label: string;
  readonly description?: string | undefined;
};

export type GeminiWebSidebarSessionItem = {
  readonly sessionId: string;
  readonly title: string;
  readonly cwd: string;
  readonly chatUrl: string;
  readonly geminiChatId: string;
  readonly mode: GeminiWebMode;
  readonly modifiedAt: number;
  readonly account?: string | undefined;
};

export type GeminiWebPageContextSnapshot = {
  readonly boundSessionId: string | null;
  readonly cwd: string;
  readonly mode: GeminiWebMode;
  readonly model: string;
  readonly thinking: string;
  readonly mcpAttachment: string;
  readonly resolvedMcps: readonly string[];
  readonly availableMcps: readonly string[];
  readonly recentWorkspaces: readonly string[];
  readonly defaultCwd: string;
  readonly sidebarSessions: readonly GeminiWebSidebarSessionItem[];
  readonly knownChatIds?: readonly string[] | undefined;
  readonly currentAccount?: string | undefined;
  readonly pendingHandoff?: boolean | undefined;
  readonly lastUserText?: string | undefined;
  readonly lastAssistantText?: string | undefined;
  readonly expectedExtensionVersion?: string | undefined;
};

export type GeminiWebExtensionUpdateInfo = {
  readonly outdated: boolean;
  readonly installedVersion?: string | undefined;
  readonly expectedVersion: string;
  readonly browserKind?: GeminiWebBrowserKind | undefined;
};

export function isGeminiWebExtensionOutdated(
  installedVersion: string | undefined,
  expectedVersion: string,
): boolean {
  const parseParts = (raw: string | undefined): readonly number[] | undefined => {
    const cleaned = (raw ?? "").trim().replace(/^v/iu, "");
    if (!/^\d+(?:\.\d+){0,3}$/u.test(cleaned)) return undefined;
    return cleaned.split(".").map(part => Number.parseInt(part, 10));
  };
  const current = parseParts(installedVersion);
  const expected = parseParts(expectedVersion);
  if (!current || !expected) return false;
  const len = Math.max(current.length, expected.length);
  for (let idx = 0; idx < len; idx += 1) {
    const left = current[idx] ?? 0;
    const right = expected[idx] ?? 0;
    if (left < right) return true;
    if (left > right) return false;
  }
  return false;
}

export type GeminiWebPageContextUpdate = {
  readonly chatUrl?: string | undefined;
  readonly cwd?: string | undefined;
  readonly mode?: GeminiWebMode | undefined;
  readonly model?: string | undefined;
  readonly modelLabel?: string | undefined;
  readonly mcpAttachment?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly title?: string | undefined;
  readonly createNewInCwd?: boolean | undefined;
  readonly archived?: boolean | undefined;
  readonly account?: string | undefined;
  readonly handoffSessionId?: string | undefined;
};

export type GeminiWebControlSync = {
  readonly id: string;
  readonly sessionUuid: string;
  readonly chatUrl: string;
  readonly model: string;
  readonly thinking: string;
  readonly mode: GeminiWebMode;
  readonly stopPassive?: boolean | undefined;
};

export type GeminiWebDirectoryBrowseResult = {
  readonly path: string;
  readonly parent: string | null;
  readonly roots: readonly string[];
  readonly directories: readonly { readonly name: string; readonly path: string }[];
  readonly recentWorkspaces: readonly string[];
};

const LEGACY_MODEL_ALIASES: Readonly<Record<string, string>> = {
  auto: "auto",
  自动: "auto",
  fast: "helium",
  flash: "helium",
  快速: "helium",
  极速: "helium",
  thinking: "neon",
  思考: "neon",
  深度思考: "neon",
  pro: "carbon",
  专业版: "carbon",
  高级版: "carbon",
};

const LEGACY_THINKING_ALIASES: Readonly<Record<string, string>> = {
  standard: "medium",
  normal: "medium",
  标准: "medium",
  默认: "auto",
  低: "low",
  中: "medium",
  高: "high",
  深度: "high",
  deep: "high",
};

export function normalizeGeminiWebModelId(raw: string | undefined): string {
  const cleaned = (raw ?? "").trim().toLowerCase();
  if (!cleaned) return "auto";
  return LEGACY_MODEL_ALIASES[cleaned] ?? cleaned;
}

export function normalizeGeminiWebThinkingLevel(raw: string | undefined): string {
  const cleaned = (raw ?? "").trim().toLowerCase();
  if (!cleaned) return "auto";
  return LEGACY_THINKING_ALIASES[cleaned] ?? cleaned;
}

const EMAIL_IN_ACCOUNT_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/iu;

export function normalizeGeminiAccount(raw: string | undefined): string | undefined {
  const cleaned = (raw ?? "").replace(/[\r\n\0]+/gu, " ").replace(/\s+/gu, " ").trim();
  if (!cleaned) return undefined;
  const emailMatch = EMAIL_IN_ACCOUNT_RE.exec(cleaned);
  if (emailMatch?.[0]) return emailMatch[0].toLowerCase();
  return cleaned.slice(0, 256).toLowerCase();
}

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
  readonly passiveWatchdogMs?: number | undefined;
  readonly mcpPostToolGraceMs?: number | undefined;
  readonly hasRemoteDevice?: (() => boolean) | undefined;
  readonly log?: ((line: string) => void) | undefined;
  readonly launchChromeTab?: ((
    url: string,
    options?: {
      readonly browserKind?: GeminiWebBrowserKind | undefined;
      readonly allowLocalSetupUrl?: boolean | undefined;
    },
  ) => Promise<GeminiWebBrowserKind | void>) | undefined;
};

export interface GeminiWebRuntimeController extends AgentBackend {
  readonly kind: typeof GEMINI_WEB_KIND;
  readonly pid: number | null;
  onStatusChange?: ((status: GeminiWebAttach) => void) | undefined;
  onCatalogChange?: (() => void) | undefined;
  onArchiveChange?: ((sessionId: string, archived: boolean) => void) | undefined;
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
  openGeminiWebTab(preferredBrowser?: GeminiWebBrowserKind, targetUrl?: string): Promise<void>;
  openExtensionSetup?(preferredBrowser?: GeminiWebBrowserKind, options?: { readonly update?: boolean | undefined }): Promise<GeminiWebBrowserKind | undefined>;
  updateExtension?(preferredBrowser?: GeminiWebBrowserKind): Promise<GeminiWebBrowserKind | undefined>;
  requestExtensionReload?(): void;
  extensionUpdateInfo?(): GeminiWebExtensionUpdateInfo;
  connectedBrowserKind?(): GeminiWebBrowserKind | undefined;
  pairedBrowserKind?(): GeminiWebBrowserKind | undefined;
  extensionDirectory(): string;
}
