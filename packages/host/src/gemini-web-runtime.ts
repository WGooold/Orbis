import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  InteractionRequestSchema,
  RecoverableSessionSource,
  SessionSyncPreparer,
  WIRE_LIVE_LIMIT_BYTES,
  createToolSummary,
  ToolSummarySchema,
  type AgentKey,
  type AgentSessionSummary,
  type ChatMessage,
  type GeminiWebAttach,
  type InteractionRequest,
  type InteractionResponse,
  type RemoteContent,
  type RemoteSessionEntry,
  type RuntimeCapabilities,
  type RuntimeCommand,
  type RuntimeEvent,
  type RuntimeCommandStatus,
  type RuntimeMetadata,
  type RuntimeStatus,
  type SessionConfigurationCatalog,
  type ToolContentLocator,
  type ToolContentPage,
  type ToolContentReadRequest,
  type SessionSourceEpoch,
  type ToolSummary,
} from "@orbis/protocol";
import { ToolContentReadError, type ToolContentReader, type ToolContentStore } from "@orbis/runtime-bridge";
import type { AgentActivateContext, AgentActivateTarget, AgentBackend, BackendActivation, CommandDispatch } from "./agent-backend.js";
import {
  defaultComputerMcpHandle,
  GEMINI_WEB_INTERACTION_EXTENSION_ID,
  GEMINI_WEB_MCP_SETTING,
  GEMINI_WEB_MODE_SETTING,
  isGeminiWebExtensionOutdated,
  normalizeGeminiAccount,
  normalizeGeminiWebModelId,
  normalizeGeminiWebThinkingLevel,
  type GeminiMcpToolCallEvent,
  type GeminiWebApprovedMcpHint,
  type GeminiWebDetectedInteraction,
  type GeminiWebDirectoryBrowseResult,
  type GeminiWebExtensionUpdateInfo,
  type GeminiWebMode,
  type GeminiWebModelChoice,
  type GeminiWebPageContextSnapshot,
  type GeminiWebPageContextUpdate,
  type GeminiWebRuntimeOptions,
  type GeminiWebSidebarSessionItem,
} from "./gemini-web-types.js";
import {
  geminiWebBrowserDescriptor,
  inspectRegisteredGeminiWebExtension,
  type GeminiWebBrowserKind,
  type RegisteredGeminiWebExtensionInfo,
} from "./gemini-web-browser.js";
import {
  GeminiWebBridge,
  openChromeTab,
  type GeminiWebBridgeProgress,
  type GeminiWebBridgeProgressControl,
  type GeminiWebBridgeTaskResult,
  type GeminiWebPassiveTurn,
  type GeminiWebPassiveTurnControl,
} from "./gemini-web-bridge.js";
import { GEMINI_WEB_EXTENSION_VERSION, materializeGeminiWebExtension } from "./gemini-web-extension.js";
import {
  GEMINI_BOUND_URL_RE,
  geminiChatIdFromUrl,
  GeminiWebSessionStore,
  isSharedGeminiAgentChatId,
  type GeminiWebSession,
} from "./gemini-web-store.js";
import type { NativeTranscript } from "./bot-transcript.js";
import { exitViewCapability, matchesViewExit } from "./shared-session-view.js";
import { localHostname } from "./sessions.js";

const DEFAULT_MODELS: readonly GeminiWebModelChoice[] = [
  { value: "auto", label: "Auto", description: "Adapts to your needs" },
  { value: "helium", label: "Helium", description: "Everyday help" },
  { value: "neon", label: "Neon", description: "Deeper analysis" },
  { value: "carbon", label: "Carbon", description: "Code & complex work" },
] as const;
const THINKING = [
  { value: "auto", label: "默认" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
] as const;
const MODES = [
  { value: "task", label: "任务模式" },
  { value: "chat", label: "对话模式" },
] as const;
const DEFAULT_EXTENSION_WAIT_TIMEOUT_MS = 12_000;
const BROWSER_WARMUP_COOLDOWN_MS = 15_000;
const IN_FLIGHT_LAUNCH_SHARE_MS = 10_000;
const DEFAULT_PASSIVE_WATCHDOG_MS = 45_000;
const DEFAULT_MCP_POST_TOOL_GRACE_MS = 6_000;
const MAX_IN_FLIGHT_MCP_TOOL_MS = 120_000;
const STANDALONE_MCP_CONFIRMATION_CARD_RE = /^(?:#{1,4}\s+[^\n]+\n+)?(?:Let\s+Gemini\s+use\s+["“][^"”]+["”]\s+from\s+[^\n]+|(?:允许|让)\s*Gemini\s*使用[^\n]+)\n+(?:Tool|工具)\s*[：:]\s*[^\n]+(?:\n+-\s+[^\n]+)*$/iu;
const LIVE_WIRE_ENVELOPE_RESERVE_BYTES = 1_024;
const MIN_LIVE_THINKING_BUDGET_BYTES = 128;

function sanitizeNonConfirmationResponse(raw: string): string {
  return STANDALONE_MCP_CONFIRMATION_CARD_RE.test(raw.trim()) ? "" : raw;
}

function sliceTailToJsonBudget(text: string, maxJsonBytes: number): string {
  if (maxJsonBytes <= 8 || !text) return "";
  if (Buffer.byteLength(JSON.stringify(text), "utf8") <= maxJsonBytes) return text;
  let lo = 1;
  let hi = text.length;
  let best = "";
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    let idx = mid;
    if (idx < text.length && text.charCodeAt(idx) >= 0xdc00 && text.charCodeAt(idx) <= 0xdfff) {
      idx += 1;
    }
    const candidate = idx < text.length ? `…${text.slice(idx)}` : "";
    if (candidate && Buffer.byteLength(JSON.stringify(candidate), "utf8") <= maxJsonBytes) {
      best = candidate;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return best;
}

function isCompatibleModeChatUrl(
  url: string | undefined,
  mode: GeminiWebMode,
  boundChatMode?: GeminiWebMode,
): boolean {
  if (!url) return false;
  const chatId = geminiChatIdFromUrl(url);
  if (!chatId) return false;
  const isAgentUrl = isSharedGeminiAgentChatId(chatId) || chatId.startsWith("agent:");
  if (mode === "task") {
    return isAgentUrl || boundChatMode === "task";
  }
  return !isAgentUrl && boundChatMode !== "task";
}

function hasUsableSessionContent(session: GeminiWebSession): boolean {
  if (session.geminiChatId && !isSharedGeminiAgentChatId(session.geminiChatId)) return true;
  if (session.name?.trim()) return true;
  for (const entry of session.entries) {
    const msg = entry.data.message;
    if (!object(msg)) continue;
    if (msg.role === "tool") return true;
    if (msg.role === "assistant" && msg.isError !== true && Array.isArray(msg.content)) {
      const hasBody = msg.content.some(part =>
        object(part) && (
          (part.type === "text" && typeof part.text === "string" && part.text.trim().length > 0) ||
          part.type === "artifact"
        ),
      );
      if (hasBody) return true;
    }
  }
  return false;
}

function describeGeminiWebError(errorCode: string | undefined, rawMessage: string | undefined): string {
  const cleaned = (rawMessage ?? "").trim();
  switch (errorCode) {
    case "composer_unavailable":
      return "未能定位 Gemini 网页输入框（网页可能仍在加载、停留在欢迎引导页，或被弹窗遮挡）。请在电脑端 Chrome 检查 Gemini 页面状态后重试。";
    case "session_expired":
      return "电脑端 Chrome 中的 Google 账号登录已过期，请在浏览器中重新登录 Gemini 后再试。";
    case "captcha":
      return "Gemini 网页触发了人机验证（CAPTCHA），请在电脑端 Chrome 完成验证后重试。";
    case "rate_limited":
      return cleaned && /额度|已用完|稍后|quota|limit/iu.test(cleaned)
        ? `Gemini 网页额度受限：${cleaned}`
        : "Gemini 网页当前触发了配额或频率限制，请稍后再试或切换模型。";
    case "mcp_confirmation_required":
      return cleaned || "Gemini 网页端正在等待确认 MCP 工具调用，请在浏览器点击允许，或切换到任务模式自动批准。";
    case "generation_timeout":
    case "task_timeout":
      return "等待 Gemini 网页响应超时，请在电脑端 Chrome 查看页面是否仍在生成或需要交互确认。";
    case "chat_unavailable":
    case "gemini_tab_open_failed":
      return "无法在电脑端 Chrome 打开或加载 Gemini 标签页，请检查网络连接与浏览器状态。";
    case "page_busy":
      return "电脑端 Gemini 标签页正在执行另一项任务，请等待当前任务完成或停止后再试。";
    default:
      return cleaned || errorCode || "电脑端 Gemini 网页未能完成本次请求";
  }
}

function mcpComparisonKey(value: string): string {
  return value.replace(/^@+/u, "").replace(/[·•\-_:]+/gu, " ").replace(/\s+/gu, " ").trim().toLowerCase();
}
function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
function handleMentionRegex(handle: string): RegExp {
  const flexible = escapeRegex(handle.replace(/^@+/u, "").trim()).replace(/\s+/gu, "[\\s·•\\-_]+");
  return new RegExp(`(?:^|[\\s([{"'“‘])@${flexible}(?=$|[\\s)\\]}"'”’，。！？、,:;]|[\\u0080-\\u{10FFFF}])`, "iu");
}
function parseModeArg(raw: string): GeminiWebMode | undefined {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "task" || normalized === "tasks" || normalized === "agent" || normalized === "任务" || normalized === "任务模式") return "task";
  if (normalized === "chat" || normalized === "对话" || normalized === "对话模式") return "chat";
  return undefined;
}
function expandCandidatePath(rawPath: string): string | undefined {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 4096 || /[\r\n\0]/u.test(trimmed)) return undefined;
  if (trimmed === "~") return resolve(homedir());
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return resolve(homedir(), trimmed.slice(2));
  }
  if (!isAbsolute(trimmed)) return undefined;
  return resolve(trimmed);
}
function canonicalizeExistingAncestor(rawPath: string): string {
  const resolved = resolve(rawPath);
  const trailingParts: string[] = [];
  let probe = resolved;
  for (let depth = 0; depth < 24; depth++) {
    try {
      if (existsSync(probe)) {
        const realBase = realpathSync.native(probe);
        return trailingParts.length > 0 ? resolve(realBase, ...trailingParts.reverse()) : realBase;
      }
    } catch {
      break;
    }
    const parent = dirname(probe);
    if (parent === probe) break;
    trailingParts.push(basename(probe));
    probe = parent;
  }
  return resolved;
}
function normalizePathForCompare(rawPath: string): string {
  const resolved = canonicalizeExistingAncestor(rawPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
function isPathInsideWorkspace(workspacePath: string, candidatePath: string): boolean {
  const workspace = normalizePathForCompare(workspacePath);
  const candidate = normalizePathForCompare(candidatePath);
  const rel = relative(workspace, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}
function resolveGitCommonDirSync(startPath: string, cache: Map<string, string | null>): string | null {
  const visited: string[] = [];
  let cur = canonicalizeExistingAncestor(startPath);
  try {
    if (existsSync(cur) && !statSync(cur).isDirectory()) {
      cur = dirname(cur);
    }
  } catch {
    cur = dirname(cur);
  }
  let result: string | null = null;
  for (let depth = 0; depth < 24; depth++) {
    const key = process.platform === "win32" ? cur.toLowerCase() : cur;
    if (cache.has(key)) {
      result = cache.get(key) ?? null;
      break;
    }
    visited.push(key);
    const dotGit = join(cur, ".git");
    try {
      if (existsSync(dotGit)) {
        const st = statSync(dotGit);
        let gitDir: string | undefined;
        if (st.isDirectory()) {
          gitDir = dotGit;
        } else if (st.isFile()) {
          const content = readFileSync(dotGit, "utf8").trim();
          const match = /^gitdir:\s*(.+)$/imu.exec(content);
          if (match?.[1]) {
            gitDir = resolve(cur, match[1].trim());
          }
        }
        if (gitDir) {
          gitDir = canonicalizeExistingAncestor(gitDir);
          let commonDir = gitDir;
          const commonDirFile = join(gitDir, "commondir");
          if (existsSync(commonDirFile) && statSync(commonDirFile).isFile()) {
            const relCommon = readFileSync(commonDirFile, "utf8").trim();
            if (relCommon) commonDir = resolve(gitDir, relCommon);
          }
          result = normalizePathForCompare(commonDir);
          break;
        }
      }
    } catch {
      // Ignore inaccessible intermediate directories.
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (const key of visited) {
    cache.set(key, result);
  }
  if (cache.size > 512) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return result;
}
function isCandidatePathMentionedInSummary(summary: string, candidatePath: string): boolean {
  const summaryNorm = summary.replace(/\\/gu, "/").toLowerCase();
  const fullNorm = candidatePath.replace(/\\/gu, "/").toLowerCase();
  const canonicalNorm = canonicalizeExistingAncestor(candidatePath).replace(/\\/gu, "/").toLowerCase();
  if ((fullNorm && summaryNorm.includes(fullNorm)) || (canonicalNorm && summaryNorm.includes(canonicalNorm))) {
    return true;
  }
  const homeNorm = resolve(homedir()).replace(/\\/gu, "/").toLowerCase();
  if (homeNorm && fullNorm.startsWith(`${homeNorm}/`)) {
    const tildeRel = `~/${fullNorm.slice(homeNorm.length + 1)}`;
    if (summaryNorm.includes(tildeRel)) return true;
  }
  const segments = fullNorm.split("/").filter(Boolean);
  if (segments.length >= 2) {
    const twoSeg = `${segments[segments.length - 2]}/${segments[segments.length - 1]}`;
    if (twoSeg.length >= 5) {
      const twoSegRe = new RegExp(`(?:^|[\\s"'\`:=/])${escapeRegex(twoSeg)}(?:$|[\\s"'\`,.:;)\\]}])`, "iu");
      if (twoSegRe.test(summaryNorm)) return true;
    }
  }
  const baseLower = basename(candidatePath).toLowerCase();
  if (baseLower.length >= 6) {
    const boundedRe = new RegExp(`(?:^|[\\s"'\`:=/])${escapeRegex(baseLower)}(?:$|[\\s"'\`,.:;)\\]}])`, "iu");
    if (boundedRe.test(summaryNorm)) return true;
  }
  return false;
}
function normalizeToolHintTokens(raw: string): string {
  return raw
    .replace(/[_-]+/gu, " ")
    .replace(/([a-z])([A-Z])/gu, "$1 $2")
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
}
function toolNamesLikelyMatch(hintToolName: string | undefined, eventToolName: string): boolean {
  if (!hintToolName) return false;
  const hintNorm = normalizeToolHintTokens(hintToolName);
  const eventNorm = normalizeToolHintTokens(eventToolName);
  if (!hintNorm || !eventNorm) return false;
  if (hintNorm === eventNorm || hintNorm.includes(eventNorm) || eventNorm.includes(hintNorm)) return true;
  const eventTokens = eventNorm.split(" ").filter(tok => tok.length >= 2);
  const hintTokenSet = new Set(hintNorm.split(" ").filter(Boolean));
  return eventTokens.length > 0 && eventTokens.every(tok => hintTokenSet.has(tok));
}

const MAX_TURN_TEXT = 500_000;
const HANDOFF_CONTEXT_MAX_CHARS = 12_000;
const HANDOFF_MESSAGE_MAX_CHARS = 2_400;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const ORBIS_HANDLE_INLINE_RE = /(?:^|[\s([{"'“‘])@(Orbis(?:[\s·•\-_]+(?:[A-Z][A-Za-z0-9._-]*|[A-Za-z0-9._-]*\d[A-Za-z0-9._-]*)){1,3})(?=$|[\s)\]}"'”’，。！？、,:;]|[\u0080-\u{10FFFF}])/gu;

type QueuedFollowUp = {
  readonly queueId: string;
  readonly commandId: string;
  readonly command: Extract<RuntimeCommand, { type: "user_message" }>;
  readonly displayText: string;
};
type PendingTurnCommand = {
  readonly commandId: string;
  readonly messageId?: string | undefined;
  readonly epoch: number;
  cancelled: boolean;
};
type DeliveryQueueEvent = Extract<RuntimeEvent, { type: "message.queued" }>;
type PendingTurnInteraction = {
  request: InteractionRequest;
  readonly fingerprint: string;
  readonly subkind: GeminiWebDetectedInteraction["subkind"];
  sawNullWhileSubmitted?: boolean | undefined;
  submitted?: {
    readonly responseKey: string;
    readonly isApproval: boolean;
    readonly isCancel: boolean;
    readonly commandIds: Set<string>;
  } | undefined;
};
type ApprovedMcpHintRecord = {
  readonly sessionId: string;
  readonly runtimeId: string;
  readonly toolName?: string | undefined;
  readonly argumentSummary?: string | undefined;
  readonly expiresAt: number;
};
type Turn = {
  readonly turnId: string;
  readonly commandId: string;
  readonly userMessageId: string;
  readonly clientMessageId?: string | undefined;
  readonly assistantMessageId: string;
  readonly startedAt: number;
  readonly isPassive?: boolean | undefined;
  readonly passiveKey?: string | undefined;
  passiveWatchdog?: NodeJS.Timeout | undefined;
  taskId?: string | undefined;
  responseText: string;
  thinkingText: string;
  settled: boolean;
  settling: boolean;
  interrupted?: boolean | undefined;
  pendingChatUrl?: string | undefined;
  inlineMcpHandles: string[];
  readonly inFlightToolCalls: Map<string, number>;
  lastToolActivityAt: number;
  lastToolFinishedAt: number;
  responseTextAtLastTool: string;
  workspacePromptCwdCandidate?: string | undefined;
  pendingInteraction?: PendingTurnInteraction | undefined;
  recentlyResolvedFingerprints?: Map<string, number> | undefined;
  settlePromise?: Promise<void> | undefined;
};
type ActiveSession = {
  readonly session: GeminiWebSession;
  readonly source: RecoverableSessionSource;
  readonly preparer: SessionSyncPreparer;
  viewGeneration: string;
  entries: RemoteSessionEntry[];
  turn?: Turn | undefined;
  turnChain: Promise<void>;
  cancelEpoch: number;
  readonly pendingTurnCommands: PendingTurnCommand[];
  readonly followUpQueue: QueuedFollowUp[];
  readonly deliveries: Map<string, DeliveryQueueEvent>;
  readonly toolSummaries: Map<string, ToolSummary>;
  toolOrder: number;
};
type ToolProjection = {
  readonly callId: string;
  readonly session: ActiveSession;
  readonly turnId: string;
  readonly messageId: string;
  readonly entryId: string;
  readonly inputText: string;
  readonly argumentLocator: ToolContentLocator;
  readonly outputLocator: ToolContentLocator;
  argumentEpoch?: string | undefined;
  outputEpoch?: string | undefined;
  ready: Promise<void>;
  summary: ToolSummary;
};
type TurnTask = { readonly active: ActiveSession; readonly runtimeId: string; readonly turnId: string };
type JsonRecord = Record<string, unknown>;

function object(value: unknown): value is JsonRecord { return value !== null && typeof value === "object" && !Array.isArray(value); }
function safeStringify(value: unknown): string {
  try { return JSON.stringify(value, null, 2) ?? String(value); } catch { return "[unserializable tool data]"; }
}
function chatUrl(value: string): boolean {
  return geminiChatIdFromUrl(value) !== undefined && value.startsWith("https://gemini.google.com/");
}
function imageMime(path: string): string | undefined {
  const extension = extname(path).toLowerCase();
  const values: Readonly<Record<string, string>> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".avif": "image/avif" };
  return values[extension];
}
function metadataName(session: GeminiWebSession): string {
  return session.name || session.entries.flatMap(entry => {
    const value = entry.data.message;
    return object(value) && value.role === "user" && Array.isArray(value.content)
      ? value.content.flatMap(block => object(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : [])
      : [];
  }).find(Boolean)?.slice(0, 96) || "Gemini Web";
}
function entryRoleText(entry: RemoteSessionEntry, role: "user" | "assistant"): string | undefined {
  const message = entry.data.message;
  if (!object(message) || message.role !== role || !Array.isArray(message.content)) return undefined;
  const text = message.content
    .flatMap(part => (object(part) && part.type === "text" && typeof part.text === "string" ? [part.text.trim()] : []))
    .join("\n")
    .trim();
  return text || undefined;
}
function lastUserEntryText(entries: readonly RemoteSessionEntry[]): string | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const found = entryRoleText(entries[i]!, "user");
    if (found) return found;
  }
  return undefined;
}
function lastAssistantEntryText(entries: readonly RemoteSessionEntry[]): string | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const found = entryRoleText(entries[i]!, "assistant");
    if (found) return found;
  }
  return undefined;
}
function accountSlotFromUrl(rawUrl: string): string | undefined {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname !== "gemini.google.com") return undefined;
    const m = /^\/(u\/\d+\/)/iu.exec(parsed.pathname);
    return m?.[1]?.toLowerCase();
  } catch {
    return undefined;
  }
}
function trimHandoffSnippet(raw: string, maxChars: number): string {
  const cleaned = raw.trim();
  if (cleaned.length <= maxChars) return cleaned;
  const head = Math.floor(maxChars * 0.65);
  const tail = Math.max(0, maxChars - head - 24);
  return `${cleaned.slice(0, head)}\n...[truncated]...\n${cleaned.slice(cleaned.length - tail)}`;
}
function buildAccountHandoffPrefix(
  session: GeminiWebSession,
  entries: readonly RemoteSessionEntry[],
  excludeMessageId?: string,
): string {
  const blocks: string[] = [];
  let usedChars = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    const msg = entry.data.message;
    if (!object(msg) || (msg.role !== "user" && msg.role !== "assistant")) continue;
    if (msg.isError === true) continue;
    if (excludeMessageId && msg.messageId === excludeMessageId) continue;
    const text = entryRoleText(entry, msg.role);
    if (!text) continue;
    const label = msg.role === "user" ? "User" : "Assistant";
    const block = `${label}: ${trimHandoffSnippet(text, HANDOFF_MESSAGE_MAX_CHARS)}`;
    if (blocks.length > 0 && usedChars + block.length > HANDOFF_CONTEXT_MAX_CHARS) break;
    blocks.push(block);
    usedChars += block.length;
  }
  if (blocks.length === 0) return "";
  blocks.reverse();
  const headerLines = [
    "[Orbis Session Handoff Context]",
    "The user switched Google accounts and is continuing this Orbis session in a new Gemini chat.",
    "Use the recent conversation transcript below as prior context and answer the latest user message directly.",
  ];
  if (session.cwd) {
    headerLines.push(`Workspace: ${session.cwd}`);
  }
  return `${headerLines.join("\n")}\n\n${blocks.join("\n\n")}\n[End of Handoff Context]\n\n`;
}
function hasMatchingHistoricalTurn(
  entries: readonly RemoteSessionEntry[],
  _userText: string,
  assistantText: string,
): boolean {
  for (const entry of entries) {
    const a = entryRoleText(entry, "assistant");
    if (a !== undefined && a === assistantText) return true;
  }
  return false;
}

export class GeminiWebRuntime implements AgentBackend {
  readonly kind = "geminiWeb" as const;
  readonly pid: number | null = null;
  readonly archivedCatalogSupported = true;
  readonly #options: GeminiWebRuntimeOptions;
  readonly #store: GeminiWebSessionStore;
  readonly #bridge: GeminiWebBridge;
  readonly #active = new Map<string, ActiveSession>();
  readonly #detachedRunning = new Map<string, ActiveSession>();
  readonly #taskSessions = new Map<string, TurnTask>();
  readonly #toolCalls = new Map<string, ToolProjection>();
  readonly #toolOrderBySession = new Map<string, number>();
  readonly #liveModelLabels = new Map<string, string>();
  readonly #recentCompletedPassiveKeys = new Set<string>();
  readonly #gitCommonDirCache = new Map<string, string | null>();
  readonly #recentApprovedMcpHints: ApprovedMcpHintRecord[] = [];
  #passiveChain: Promise<void> = Promise.resolve();
  #started = false;
  #stopping = false;
  #extensionPath = "";
  #sink: (event: RuntimeEvent, runtimeId: string) => void = () => undefined;
  #toolStore: ToolContentStore | undefined;
  #toolHostId: string;
  #status: GeminiWebAttach = { state: "disabled", reason: "Gemini Web 未启用" };
  #availableMcpsKey = "";
  #availableModelsKey = "";
  #connectedBrowserKey = "";
  #hasStoredSessions = false;
  #lastBrowserLaunchAt = 0;
  #browserLaunchPromise: Promise<void> | undefined;
  #activeAgentSessionId: string | undefined;
  #lastAgentPromptSessionId: string | undefined;
  #pendingWebNewSessionId: string | undefined;
  #registeredExtension: RegisteredGeminiWebExtensionInfo | undefined;
  #registeredExtensionProbing: Promise<void> | undefined;

  onStatusChange?: ((status: GeminiWebAttach) => void) | undefined;
  onCatalogChange?: (() => void) | undefined;
  onArchiveChange?: ((sessionId: string, archived: boolean) => void) | undefined;
  onMetadataChange?: ((metadata: RuntimeMetadata) => void) | undefined;
  onOffline?: ((metadata: RuntimeMetadata, reason: string) => void) | undefined;
  onReadyChange?: (() => void) | undefined;

  readonly toolContents: ToolContentReader = {
    read: (owner, request, signal) => this.#readToolContent(owner, request, signal),
    cancel: async (owner, readId) => { await this.#toolStore?.cancel(owner, readId); },
  };

  constructor(options: GeminiWebRuntimeOptions) {
    this.#options = options;
    this.#store = new GeminiWebSessionStore(options.stateDir);
    this.#toolHostId = options.hostId?.trim() || localHostname();
    this.#bridge = new GeminiWebBridge({
      stateDir: options.stateDir,
      ...(options.port === undefined ? {} : { port: options.port }),
      onHeartbeat: () => this.#refreshStatus(),
      onProgress: progress => this.#onProgress(progress),
      onPassiveTurn: turn => this.#onPassiveTurn(turn),
      onGetWebContext: rawChatUrl => this.#getWebContext(rawChatUrl),
      onUpdateWebContext: update => this.#updateWebContext(update),
      onDeleteWebChats: (chatIds, rawChatUrl, account) => this.#deleteWebChats(chatIds, rawChatUrl, account),
      onBrowseDirectory: rawPath => this.#browseDirectory(rawPath),
    });
  }

  get catalogComplete(): boolean { return this.#started; }
  get extensionPath(): string { return this.#extensionPath; }

  setEventSink(sink: (event: RuntimeEvent, runtimeId: string) => void): void { this.#sink = sink; }

  setToolContentStore(store: ToolContentStore, hostId: string): void {
    this.#toolStore = store;
    if (hostId.trim()) this.#toolHostId = hostId;
  }

  async start(): Promise<void> {
    if (this.#started) return;
    await this.#store.initialize();
    const [activeSessions, archivedSessions] = await Promise.all([
      this.#store.catalog(false),
      this.#store.catalog(true),
    ]);
    this.#hasStoredSessions = activeSessions.length > 0 || archivedSessions.length > 0;
    await this.#bridge.start();
    this.#extensionPath = await materializeGeminiWebExtension(this.#options.stateDir, {
      serverUrl: this.#bridge.baseUrl,
      token: this.#bridge.token,
      updatedAt: Date.now(),
    });
    this.#started = true;
    this.#stopping = false;
    this.#refreshStatus();
    this.onReadyChange?.();
    this.#probeRegisteredExtension();
  }

  async stop(options?: { disableExtension?: boolean }): Promise<void> {
    void options;
    if (!this.#started && !this.#stopping) return;
    this.#stopping = true;
    const settlements: Promise<void>[] = [];
    const allSessions = new Set<ActiveSession>([...this.#active.values(), ...this.#detachedRunning.values()]);
    for (const active of allSessions) {
      this.#cancelPendingTurnCommands(active, "Host stopped");
      this.#cancelQueuedFollowUps(active, "Host stopped");
      const turn = active.turn;
      if (turn && !turn.settled) {
        clearTimeout(turn.passiveWatchdog);
        turn.passiveWatchdog = undefined;
        turn.interrupted = true;
        this.#clearTurnInteraction(active, turn, "disconnected");
        if (turn.taskId) this.#bridge.cancelTask(turn.taskId);
        if (!turn.settling) {
          settlements.push(this.#settleTurn(active, turn, "cancelled", "Host stopped"));
        } else if (turn.settlePromise) {
          settlements.push(turn.settlePromise);
        }
      }
    }
    if (settlements.length > 0) {
      await Promise.allSettled(settlements);
    }
    await this.#bridge.stop();
    this.#active.clear();
    this.#detachedRunning.clear();
    this.#taskSessions.clear();
    this.#toolCalls.clear();
    this.#recentCompletedPassiveKeys.clear();
    this.#gitCommonDirCache.clear();
    this.#recentApprovedMcpHints.length = 0;
    this.#started = false;
    this.#stopping = false;
    this.#registeredExtension = undefined;
    this.#refreshStatus();
    this.onReadyChange?.();
  }

  isReady(): boolean { return this.#started && !this.#stopping; }
  canLaunch(): boolean { return this.isReady(); }
  ownsRuntime(runtimeId: string): boolean { return this.#active.has(runtimeId); }
  conversationSource(runtimeId: string, sessionId: string): SessionSourceEpoch | undefined {
    if (!this.isReady()) return undefined;
    const active = this.#active.get(runtimeId);
    return active && active.session.sessionId === sessionId ? active.source.published().version : undefined;
  }
  directoryEntries(): RuntimeMetadata[] {
    if (!this.isReady()) return [];
    return [...this.#active.values()].map(active => this.#metadata(active));
  }

  connectedBrowserKind(): GeminiWebBrowserKind | undefined {
    return this.#bridge.extensionHeartbeat?.browserKind;
  }

  pairedBrowserKind(): GeminiWebBrowserKind | undefined {
    return this.#bridge.lastPairedBrowserKind;
  }

  extensionUpdateInfo(): GeminiWebExtensionUpdateInfo {
    const heartbeat = this.#bridge.extensionHeartbeat;
    if (heartbeat) {
      const installedVersion = heartbeat.extensionVersion.trim() || undefined;
      return {
        outdated: isGeminiWebExtensionOutdated(installedVersion, GEMINI_WEB_EXTENSION_VERSION),
        ...(installedVersion ? { installedVersion } : {}),
        expectedVersion: GEMINI_WEB_EXTENSION_VERSION,
        ...(heartbeat.browserKind ? { browserKind: heartbeat.browserKind } : {}),
      };
    }
    const reg = this.#registeredExtension;
    if (reg) {
      return {
        outdated: isGeminiWebExtensionOutdated(reg.registeredVersion, GEMINI_WEB_EXTENSION_VERSION),
        installedVersion: reg.registeredVersion,
        expectedVersion: GEMINI_WEB_EXTENSION_VERSION,
        browserKind: reg.browserKind,
      };
    }
    return {
      outdated: false,
      expectedVersion: GEMINI_WEB_EXTENSION_VERSION,
    };
  }

  requestExtensionReload(): void {
    if (!this.isReady()) return;
    this.#bridge.requestExtensionReload();
  }

  #probeRegisteredExtension(): void {
    if (!this.isReady() || this.#bridge.extensionHeartbeat || this.#registeredExtensionProbing) return;
    const extDir = this.extensionDirectory();
    if (!extDir) return;
    const preferredBrowser = this.#bridge.lastPairedBrowserKind;
    const task = inspectRegisteredGeminiWebExtension(extDir, {
      ...(preferredBrowser ? { preferredBrowser } : {}),
    })
      .then(found => {
        if (!this.isReady() || this.#bridge.extensionHeartbeat) return;
        const changed = JSON.stringify(found ?? null) !== JSON.stringify(this.#registeredExtension ?? null);
        this.#registeredExtension = found;
        if (changed) this.#refreshStatus();
      })
      .catch(() => undefined)
      .finally(() => {
        if (this.#registeredExtensionProbing === task) {
          this.#registeredExtensionProbing = undefined;
        }
      });
    this.#registeredExtensionProbing = task;
  }

  status(): GeminiWebAttach {
    if (!this.isReady()) return { state: "disabled", reason: "Gemini Web 未启用" };
    const heartbeat = this.#bridge.extensionHeartbeat;
    const extensionPath = this.#extensionPath;
    const browserLabel = geminiWebBrowserDescriptor(heartbeat?.browserKind).shortLabel;
    const liveOutdated = heartbeat
      ? isGeminiWebExtensionOutdated(heartbeat.extensionVersion, GEMINI_WEB_EXTENSION_VERSION)
      : false;
    if (heartbeat?.blockedReason) {
      return { state: "blocked", reason: heartbeat.blockedReason.slice(0, 256), extensionPath, port: this.#bridge.port, activeTabs: heartbeat.activeTabs };
    }
    if (heartbeat?.hasGeminiTab) {
      const reason = liveOutdated
        ? `已连接 ${browserLabel} Gemini 网页（扩展 v${heartbeat.extensionVersion} 可更新至 v${GEMINI_WEB_EXTENSION_VERSION}，点击更新或在扩展页刷新）`
        : `已连接 ${browserLabel} Gemini 网页`;
      return { state: "attached", reason: reason.slice(0, 256), extensionPath, port: this.#bridge.port, activeTabs: heartbeat.activeTabs };
    }
    if (heartbeat) {
      const reason = liveOutdated
        ? `${browserLabel} 桥已在线（扩展 v${heartbeat.extensionVersion} 可更新至 v${GEMINI_WEB_EXTENSION_VERSION}，点击更新或在扩展页刷新）`
        : `${browserLabel} 桥已在线，发送消息时将自动打开 Gemini 标签页`;
      return { state: "noGeminiTab", reason: reason.slice(0, 256), extensionPath, port: this.#bridge.port, activeTabs: 0 };
    }
    const reg = this.#registeredExtension;
    if (reg && isGeminiWebExtensionOutdated(reg.registeredVersion, GEMINI_WEB_EXTENSION_VERSION)) {
      const regDesc = geminiWebBrowserDescriptor(reg.browserKind);
      const reason = `检测到 ${regDesc.shortLabel} 扩展可更新（v${reg.registeredVersion} → v${GEMINI_WEB_EXTENSION_VERSION}）：打开浏览器或在 ${regDesc.extensionsUrl} 点击刷新（⟳）即可更新`;
      return { state: "waitingExtension", reason: reason.slice(0, 256), extensionPath, port: this.#bridge.port, activeTabs: 0 };
    }
    return { state: "waitingExtension", reason: "待连接浏览器扩展（点击「连接浏览器」，开启扩展页右上角「开发者模式」后拖入文件夹）", extensionPath, port: this.#bridge.port, activeTabs: 0 };
  }

  extensionDirectory(): string { return this.#extensionPath || this.#store.directory.replace(/[\\/]sessions$/u, "/chrome-extension"); }

  async openGeminiWebTab(preferredBrowser?: GeminiWebBrowserKind, targetUrl = "https://gemini.google.com/app"): Promise<void> {
    if (this.#browserLaunchPromise) {
      await this.#browserLaunchPromise;
      return;
    }
    let safeUrl = "https://gemini.google.com/app";
    try {
      const parsed = new URL(targetUrl);
      if (parsed.protocol === "https:" && parsed.hostname === "gemini.google.com" && !parsed.username && !parsed.password) {
        safeUrl = parsed.toString();
      }
    } catch {
      // Fall back to default app home URL.
    }
    const browserKind = this.#bridge.lastPairedBrowserKind ?? preferredBrowser;
    const launch = this.#options.launchChromeTab ?? ((url, opts) => openChromeTab(url, opts));
    const task = (async () => {
      await launch(safeUrl, browserKind ? { browserKind } : undefined);
      this.#lastBrowserLaunchAt = Date.now();
    })();
    const tracked = task.finally(() => {
      if (this.#browserLaunchPromise === tracked) {
        this.#browserLaunchPromise = undefined;
      }
    });
    this.#browserLaunchPromise = tracked;
    await tracked;
  }

  async openExtensionSetup(
    preferredBrowser?: GeminiWebBrowserKind,
    options?: { readonly update?: boolean | undefined },
  ): Promise<GeminiWebBrowserKind | undefined> {
    if (!this.isReady() || !this.#bridge.port) {
      throw new Error("Gemini Web 桥尚未启动");
    }
    const browserKind = preferredBrowser ?? this.#registeredExtension?.browserKind ?? this.#bridge.lastPairedBrowserKind;
    const params = new URLSearchParams();
    if (browserKind) params.set("browser", browserKind);
    if (options?.update) params.set("update", "1");
    const qs = params.toString();
    const setupUrl = `http://127.0.0.1:${this.#bridge.port}/setup${qs ? `?${qs}` : ""}`;
    const launch = this.#options.launchChromeTab ?? ((url, opts) => openChromeTab(url, opts));
    const launched = await launch(setupUrl, {
      ...(browserKind ? { browserKind } : {}),
      allowLocalSetupUrl: true,
    });
    return launched ?? browserKind;
  }

  async updateExtension(preferredBrowser?: GeminiWebBrowserKind): Promise<GeminiWebBrowserKind | undefined> {
    if (!this.isReady() || !this.#bridge.port) {
      throw new Error("Gemini Web 桥尚未启动");
    }
    this.#extensionPath = await materializeGeminiWebExtension(this.#options.stateDir, {
      serverUrl: this.#bridge.baseUrl,
      token: this.#bridge.token,
      updatedAt: Date.now(),
    });
    this.#bridge.requestExtensionReload();
    const heartbeat = this.#bridge.extensionHeartbeat;
    const targetBrowser = preferredBrowser
      ?? heartbeat?.browserKind
      ?? this.#registeredExtension?.browserKind
      ?? this.#bridge.lastPairedBrowserKind;
    if (heartbeat) {
      const deadline = Date.now() + 1_200;
      while (Date.now() < deadline) {
        const cur = this.#bridge.extensionHeartbeat;
        if (cur && !isGeminiWebExtensionOutdated(cur.extensionVersion, GEMINI_WEB_EXTENSION_VERSION)) {
          this.#registeredExtension = undefined;
          this.#refreshStatus();
          return cur.browserKind ?? targetBrowser;
        }
        await new Promise(resolveDelay => setTimeout(resolveDelay, 120));
      }
    }
    return this.openExtensionSetup(targetBrowser, { update: true });
  }

  syncNotifications(runtimeId: string): void {
    const active = this.#active.get(runtimeId);
    if (!active || !this.#isActiveView(active)) return;
    this.#emit(active, {
      type: "interaction.snapshot",
      requests: this.#pendingInteractionRequests(active),
    });
  }

  announce(runtimeId?: string): void {
    const sessions = runtimeId === undefined ? [...this.#active.values()] : this.#active.has(runtimeId) ? [this.#active.get(runtimeId)!] : [];
    for (const active of sessions) {
      if (!this.#isActiveView(active)) continue;
      const metadata = this.#metadata(active);
      this.#notifyMetadataChange(active);
      this.#emit(active, { type: "runtime.metadata", metadata });
      this.#emit(active, { type: "runtime.capabilities", capabilities: this.#capabilities(active) });
      this.#emitDeliverySnapshot(active);
      this.#emit(active, { type: "interaction.snapshot", requests: this.#pendingInteractionRequests(active) });
    }
  }

  async catalog(archived = false): Promise<AgentSessionSummary[]> { return this.#store.catalog(archived); }

  async catalogCoverage(archived = false): Promise<{ sessions: AgentSessionSummary[]; complete: boolean }> {
    return { sessions: await this.catalog(archived), complete: this.isReady() };
  }

  async setArchived(sessionId: string, archived: boolean, requireCurrent?: (cwd: string, modifiedAt?: number) => void): Promise<void> {
    const session = await this.#store.get(sessionId);
    if (!session) throw new Error("gemini_web_session_not_found");
    requireCurrent?.(session.cwd, session.modifiedAt);
    const updated = await this.#store.update(sessionId, current => { current.archived = archived; });
    if (archived) {
      if (this.#activeAgentSessionId === sessionId) {
        this.#activeAgentSessionId = undefined;
        this.#lastAgentPromptSessionId = undefined;
      }
      if (this.#pendingWebNewSessionId === sessionId) {
        this.#pendingWebNewSessionId = undefined;
      }
    }
    const active = this.#active.get(sessionId) ?? this.#detachedRunning.get(sessionId);
    if (active) {
      active.session.archived = archived;
      active.session.modifiedAt = updated.modifiedAt;
      if (archived) {
        this.#cancelPendingTurnCommands(active, "会话已归档");
        this.#cancelQueuedFollowUps(active, "会话已归档");
        if (active.turn && !active.turn.settled) {
          active.turn.interrupted = true;
          if (active.turn.taskId) this.#bridge.cancelTask(active.turn.taskId);
          void this.#settleTurn(active, active.turn, "cancelled", "会话已归档");
        }
        this.#detachedRunning.delete(sessionId);
        if (this.#isActiveView(active)) {
          this.#bridge.bumpContextRevision();
          this.#detachSessionView(active, undefined, "session_archived");
          return;
        }
      }
    }
    this.#bridge.bumpContextRevision();
    this.onCatalogChange?.();
  }

  async sessionConfiguration(cwd: string): Promise<SessionConfigurationCatalog> {
    if (!this.isReady()) throw new Error("Gemini Web runtime is not started");
    if (!isAbsolute(cwd) || cwd.length > 4096) throw new Error("cwd_missing");
    const models = this.#availableModels();
    const defaultModel = this.#defaultModelId(models);
    return {
      binding: "geminiWeb:defaults",
      defaults: {
        model: defaultModel,
        thinking: "auto",
        permissions: {
          [GEMINI_WEB_MODE_SETTING]: "task",
          [GEMINI_WEB_MCP_SETTING]: "current",
        },
      },
      models: models.map(model => ({
        value: model.value,
        label: model.label,
        thinking: THINKING.map(choice => ({ ...choice })),
        defaultThinking: "auto",
      })),
      permissions: this.#permissionSettings("task", "current"),
    };
  }

  async activate(target: AgentActivateTarget, context?: AgentActivateContext): Promise<BackendActivation> {
    if (!this.isReady()) throw new Error("Gemini Web runtime is not started");
    if (target.type === "resume" && !target.sessionId.startsWith("gemini-web:")) throw new Error("session_not_found");
    context?.requireCurrent?.();
    const rawPerms = context?.configuration?.permissions;
    let configuredMode: GeminiWebMode | undefined;
    let configuredMcp: string | undefined;
    if (rawPerms) {
      for (const [key, val] of Object.entries(rawPerms)) {
        if (key === GEMINI_WEB_MODE_SETTING) {
          const parsedMode = parseModeArg(val);
          if (!parsedMode) throw new Error("Unknown Gemini Web execution mode");
          configuredMode = parsedMode;
        } else if (key === GEMINI_WEB_MCP_SETTING) {
          const parsedMcp = this.#normalizeMcpSetting(val);
          if (!parsedMcp) throw new Error("Invalid Gemini Web MCP attachment setting");
          configuredMcp = parsedMcp;
        } else {
          throw new Error(`Unsupported Gemini Web permission setting: ${key}`);
        }
      }
    }
    const models = this.#availableModels();
    let session: GeminiWebSession;
    let shouldSyncControlsToWeb = false;
    if (target.type === "new") {
      const catalog = await this.sessionConfiguration(target.cwd);
      const rawRequestedModel = context?.configuration?.model;
      let selectedModel = normalizeGeminiWebModelId(rawRequestedModel ?? catalog.defaults.model ?? "auto");
      const matchedModel = this.#findModelChoice(models, rawRequestedModel ?? selectedModel);
      if (matchedModel) {
        selectedModel = matchedModel.value;
      } else if (rawRequestedModel !== undefined && normalizeGeminiWebModelId(rawRequestedModel) === "auto") {
        selectedModel = catalog.defaults.model ?? models[0]?.value ?? "auto";
      }
      const selectedThinking = normalizeGeminiWebThinkingLevel(context?.configuration?.thinking ?? catalog.defaults.thinking ?? "auto");
      if (!models.some(model => model.value === selectedModel)) throw new Error("Unknown Gemini Web model");
      if (!THINKING.some(level => level.value === selectedThinking)) throw new Error("Unknown Gemini Web thinking level");
      session = await this.#store.create(target.cwd, {
        model: selectedModel,
        thinking: selectedThinking,
        mode: configuredMode ?? "task",
        mcpAttachment: configuredMcp ?? "current",
      });
      if (rawRequestedModel !== undefined) {
        const activeWebModel = this.#bridge.extensionHeartbeat?.activeModel;
        if (!activeWebModel || normalizeGeminiWebModelId(activeWebModel.value) !== selectedModel) {
          shouldSyncControlsToWeb = true;
        }
      }
      await context?.onCreated?.({ sessionId: session.sessionId, spawnMode: "headless" });
    } else {
      const found = await this.#store.get(target.sessionId);
      if (!found) throw new Error("session_not_found");
      session = found;
      if (session.archived) {
        session.archived = false;
        await this.#store.setArchived(session.sessionId, false);
        this.#bridge.bumpContextRevision();
        this.onCatalogChange?.();
        this.onArchiveChange?.(session.sessionId, false);
      }
    }
    const active = this.#attach(session);
    if (context?.configuration && target.type === "resume") {
      let dirty = false;
      if (context.configuration.model !== undefined) {
        const matched = this.#findModelChoice(models, context.configuration.model);
        const normalizedModel = matched?.value ?? normalizeGeminiWebModelId(context.configuration.model);
        if (!models.some(model => model.value === normalizedModel)) throw new Error("Unknown Gemini Web model");
        if (active.session.model !== normalizedModel) {
          active.session.model = normalizedModel;
          dirty = true;
          shouldSyncControlsToWeb = true;
        }
      }
      if (context.configuration.thinking !== undefined) {
        const normalizedThinking = normalizeGeminiWebThinkingLevel(context.configuration.thinking);
        if (!THINKING.some(level => level.value === normalizedThinking)) throw new Error("Unknown Gemini Web thinking level");
        if (active.session.thinking !== normalizedThinking) {
          active.session.thinking = normalizedThinking;
          dirty = true;
          shouldSyncControlsToWeb = true;
        }
      }
      if (configuredMode !== undefined && active.session.mode !== configuredMode) {
        active.session.mode = configuredMode;
        dirty = true;
        shouldSyncControlsToWeb = true;
      }
      if (configuredMcp !== undefined && active.session.mcpAttachment !== configuredMcp) {
        active.session.mcpAttachment = configuredMcp;
        dirty = true;
      }
      if (dirty) await this.#persistActive(active);
    }
    if (active.session.mode === "task") {
      this.#activeAgentSessionId = active.session.sessionId;
    }
    if (shouldSyncControlsToWeb) {
      this.#queueWebControlSync(active.session);
    }
    this.announce(active.session.runtimeId);
    this.#warmupForActivatedSession(active.session);
    return { sessionId: session.sessionId, spawnMode: "headless" };
  }

  #warmupForActivatedSession(session: GeminiWebSession): void {
    if (!this.isReady() || this.#options.autoLaunchChrome === false) return;
    const targetUrl = isCompatibleModeChatUrl(session.chatUrl, session.mode, session.boundChatMode)
      ? session.chatUrl!
      : "https://gemini.google.com/app";
    const heartbeat = this.#bridge.extensionHeartbeat;
    if (heartbeat?.hasGeminiTab) return;
    if (heartbeat) {
      if (!heartbeat.blockedReason) {
        this.#bridge.requestTabWarmup(targetUrl);
      }
      return;
    }
    if (!this.#bridge.hasEverPaired && !this.#hasStoredSessions) return;
    if (this.#browserLaunchPromise || Date.now() - this.#lastBrowserLaunchAt < BROWSER_WARMUP_COOLDOWN_MS) return;
    void this.openGeminiWebTab(undefined, targetUrl).catch(error => {
      this.#log(`Gemini Web session warmup launch failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  dispatchCommand(runtimeId: string, commandId: string, command: RuntimeCommand): CommandDispatch {
    if (!this.isReady()) return "offline";
    const active = this.#active.get(runtimeId);
    if (!active) return "offline";
    if (
      matchesViewExit(command, runtimeId, active.viewGeneration) ||
      (command.type === "slash.execute" && command.name === "quit" && !command.args.trim())
    ) {
      this.#detachSessionView(active, commandId, "session_closed");
      return "handled";
    }
    switch (command.type) {
      case "session.sync":
        if (command.sessionId !== active.session.sessionId) {
          this.#commandResult(active, commandId, false, "failure", "session_mismatch");
          return "handled";
        }
        try {
          active.source.flushPending();
          active.source.replayToolInventory();
          this.#emit(active, active.preparer.select({
            entries: active.entries,
            sessionId: active.session.sessionId,
            leafId: active.entries.at(-1)?.entryId ?? null,
            request: command,
            source: active.source.published(),
          }));
          this.announce(runtimeId);
          this.#commandResult(active, commandId, true, "success");
        } catch (error) {
          this.#commandResult(active, commandId, false, "failure", error instanceof Error ? error.message : "session_sync_failed");
        }
        return "handled";
      case "user_message": {
        const busy = this.#isSessionBusy(active);
        if (busy && command.delivery === "followUp") {
          const queueId = (command.messageId?.trim() || commandId).slice(0, 256);
          const displayText = (command.text.trim() || "（附件消息）").slice(0, 4096);
          active.followUpQueue.push({ queueId, commandId, command, displayText });
          this.#recordDelivery(active, { type: "message.queued", queueId, text: displayText, delivery: "followUp", state: "accepted" });
          this.#commandResult(active, commandId, true, "pending");
          return "handled";
        }
        if (busy) {
          this.#cancelPendingTurnCommands(active, "已被新消息打断", false);
          let settlePrev: Promise<void> | undefined;
          if (active.turn && !active.turn.settled) {
            const prevTurn = active.turn;
            clearTimeout(prevTurn.passiveWatchdog);
            prevTurn.passiveWatchdog = undefined;
            prevTurn.interrupted = true;
            if (prevTurn.taskId) this.#bridge.cancelTask(prevTurn.taskId);
            settlePrev = this.#settleTurn(active, prevTurn, "cancelled", "已被新消息打断");
          }
          this.#enqueueTurnCommand(active, commandId, command, settlePrev);
          return "handled";
        }
        this.#enqueueTurnCommand(active, commandId, command);
        return "handled";
      }
      case "stop": {
        const hadPendingTurns = active.pendingTurnCommands.some(item => !item.cancelled);
        this.#cancelPendingTurnCommands(active, "已停止生成", false);
        this.#cancelQueuedFollowUps(active, "已停止生成");
        if (active.turn && !active.turn.settled) {
          clearTimeout(active.turn.passiveWatchdog);
          active.turn.passiveWatchdog = undefined;
          active.turn.interrupted = true;
          if (active.turn.taskId) this.#bridge.cancelTask(active.turn.taskId);
          if (active.turn.isPassive) this.#queueWebControlSync(active.session, { stopPassive: true });
          if (!active.turn.settling) {
            void this.#settleTurn(active, active.turn, "cancelled", "已停止生成");
          }
        } else if (hadPendingTurns) {
          this.#emit(active, { type: "runtime.status", status: "idle" });
          this.#notifyMetadataChange(active);
        }
        this.#commandResult(active, commandId, true, "success");
        return "handled";
      }
      case "user_message.cancel": {
        const qIdx = active.followUpQueue.findIndex(
          item => item.queueId === command.messageId || item.command.messageId === command.messageId || item.commandId === command.messageId,
        );
        if (qIdx >= 0) {
          const [removed] = active.followUpQueue.splice(qIdx, 1);
          if (removed) {
            this.#recordDelivery(active, { type: "message.queued", queueId: removed.queueId, text: removed.displayText, delivery: "followUp", state: "cancelled" });
            this.#commandResult(active, removed.commandId, false, "cancelled", "cancelled");
          }
          this.#commandResult(active, commandId, true, "success");
          return "handled";
        }
        const pIdx = active.pendingTurnCommands.findIndex(
          item => !item.cancelled && (item.messageId === command.messageId || item.commandId === command.messageId),
        );
        if (pIdx >= 0) {
          const [removedPending] = active.pendingTurnCommands.splice(pIdx, 1);
          if (removedPending) {
            removedPending.cancelled = true;
            this.#commandResult(active, removedPending.commandId, false, "cancelled", "已取消发送");
          }
          if (!this.#isSessionBusy(active)) {
            this.#emit(active, { type: "runtime.status", status: "idle" });
            this.#notifyMetadataChange(active);
            this.#drainNextFollowUp(active);
          }
          this.#commandResult(active, commandId, true, "success");
          return "handled";
        }
        if (active.turn?.clientMessageId === command.messageId && !active.turn.settled) {
          active.turn.interrupted = true;
          if (active.turn.taskId) this.#bridge.cancelTask(active.turn.taskId);
          if (!active.turn.settling) {
            void this.#settleTurn(active, active.turn, "cancelled", "已取消发送");
          }
        }
        this.#commandResult(active, commandId, true, "success");
        return "handled";
      }
      case "permissions.update": {
        if (command.settingId === GEMINI_WEB_MODE_SETTING) {
          const nextMode = parseModeArg(command.value);
          if (!nextMode) {
            this.#commandResult(active, commandId, false, "failure", "Unknown Gemini Web execution mode");
            return "handled";
          }
          active.session.mode = nextMode;
          if (nextMode === "task") this.#activeAgentSessionId = active.session.sessionId;
          void this.#persistActive(active)
            .then(() => {
              this.#queueWebControlSync(active.session);
              this.announce(runtimeId);
              this.#commandResult(active, commandId, true, "success");
            })
            .catch(error => this.#commandResult(active, commandId, false, "failure", error instanceof Error ? error.message : "mode_update_failed"));
          return "handled";
        }
        if (command.settingId === GEMINI_WEB_MCP_SETTING) {
          const nextMcp = this.#normalizeMcpSetting(command.value);
          if (!nextMcp) {
            this.#commandResult(active, commandId, false, "failure", "Invalid Gemini Web MCP attachment setting");
            return "handled";
          }
          active.session.mcpAttachment = nextMcp;
          void this.#persistActive(active)
            .then(() => {
              this.announce(runtimeId);
              this.#commandResult(active, commandId, true, "success");
            })
            .catch(error => this.#commandResult(active, commandId, false, "failure", error instanceof Error ? error.message : "mcp_update_failed"));
          return "handled";
        }
        this.#commandResult(active, commandId, false, "failure", "configuration_unavailable");
        return "handled";
      }
      case "slash.execute": {
        if (command.name === "model") {
          const models = this.#availableModels(active.session.model);
          const chosen = this.#findModelChoice(models, command.args);
          if (!chosen) {
            this.#commandResult(active, commandId, false, "failure", `Unknown Gemini Web model: ${command.args}`);
            return "handled";
          }
          active.session.model = chosen.value;
          void this.#persistActive(active)
            .then(() => {
              this.#queueWebControlSync(active.session);
              this.announce(runtimeId);
              this.#commandResult(active, commandId, true, "success");
            })
            .catch(error => this.#commandResult(active, commandId, false, "failure", error instanceof Error ? error.message : "model_update_failed"));
          return "handled";
        }
        if (command.name === "thinking") {
          if (active.session.mode !== "chat") {
            this.#commandResult(active, commandId, false, "failure", "任务模式本身不支持设置思考强度（仅对话模式支持）");
            return "handled";
          }
          const normalizedArg = normalizeGeminiWebThinkingLevel(command.args);
          const rawArg = command.args.trim().toLowerCase();
          const chosen = THINKING.find(item => item.value === normalizedArg || item.value === rawArg || item.label.toLowerCase() === rawArg);
          if (!chosen) {
            this.#commandResult(active, commandId, false, "failure", `Unknown Gemini Web thinking level: ${command.args}`);
            return "handled";
          }
          active.session.thinking = chosen.value;
          void this.#persistActive(active)
            .then(() => {
              this.#queueWebControlSync(active.session);
              this.announce(runtimeId);
              this.#commandResult(active, commandId, true, "success");
            })
            .catch(error => this.#commandResult(active, commandId, false, "failure", error instanceof Error ? error.message : "thinking_update_failed"));
          return "handled";
        }
        if (command.name === "mode") {
          const rawArg = command.args.trim();
          if (!rawArg) {
            const label = active.session.mode === "chat" ? "对话模式 (chat)" : "任务模式 (task)";
            void this.#appendAssistant(active, `当前 Gemini Web 模式：${label}`, "")
              .then(() => this.#commandResult(active, commandId, true, "success"))
              .catch(error => this.#commandResult(active, commandId, false, "failure", error instanceof Error ? error.message : "mode_status_failed"));
            return "handled";
          }
          const nextMode = parseModeArg(rawArg);
          if (!nextMode) {
            this.#commandResult(active, commandId, false, "failure", "支持的模式：task（任务模式）或 chat（对话模式）");
            return "handled";
          }
          active.session.mode = nextMode;
          if (nextMode === "task") this.#activeAgentSessionId = active.session.sessionId;
          void this.#persistActive(active)
            .then(() => {
              this.#queueWebControlSync(active.session);
              this.announce(runtimeId);
              this.#commandResult(active, commandId, true, "success");
            })
            .catch(error => this.#commandResult(active, commandId, false, "failure", error instanceof Error ? error.message : "mode_update_failed"));
          return "handled";
        }
        if (command.name === "mcp") {
          const rawArg = command.args.trim();
          if (!rawArg || rawArg.toLowerCase() === "status") {
            const resolved = this.#resolveMcpHandles(active.session.mcpAttachment);
            const discovered = this.#allKnownCustomMcps();
            const summary = [
              `MCP 附带策略：${active.session.mcpAttachment}`,
              `生效 MCP：${resolved.length > 0 ? resolved.map(h => `@${h}`).join(", ") : "无"}`,
              `当前电脑默认 MCP：${this.#hostMcpHandle() ? `@${this.#hostMcpHandle()}` : "未配置"}`,
              `已接入全部 MCP：${discovered.length > 0 ? discovered.map(h => `@${h}`).join(", ") : "暂无"}`,
            ].join("\n");
            void this.#appendAssistant(active, summary, "")
              .then(() => this.#commandResult(active, commandId, true, "success"))
              .catch(error => this.#commandResult(active, commandId, false, "failure", error instanceof Error ? error.message : "mcp_status_failed"));
            return "handled";
          }
          const nextMcp = this.#normalizeMcpSetting(rawArg);
          if (!nextMcp) {
            this.#commandResult(active, commandId, false, "failure", "无效的 MCP 配置，支持 current、all、none 或指定 MCP 名称（支持逗号分隔多选）");
            return "handled";
          }
          active.session.mcpAttachment = nextMcp;
          void this.#persistActive(active)
            .then(() => {
              this.announce(runtimeId);
              this.#commandResult(active, commandId, true, "success");
            })
            .catch(error => this.#commandResult(active, commandId, false, "failure", error instanceof Error ? error.message : "mcp_update_failed"));
          return "handled";
        }
        if (command.name === "new") {
          if (this.#isSessionBusy(active)) {
            this.#commandResult(active, commandId, false, "failure", "请先停止当前正在生成的回答，再解绑网页会话");
            return "handled";
          }
          const prevBinding = {
            chatUrl: active.session.chatUrl,
            geminiChatId: active.session.geminiChatId,
            boundChatMode: active.session.boundChatMode,
            workspacePromptCwd: active.session.workspacePromptCwd,
          };
          active.session.chatUrl = undefined;
          active.session.geminiChatId = undefined;
          active.session.boundChatMode = undefined;
          active.session.account = undefined;
          active.session.pendingHandoff = undefined;
          active.session.workspacePromptCwd = undefined;
          void this.#store.bindChat(active.session.sessionId, undefined).then(() => {
            this.onCatalogChange?.();
            this.announce(active.session.runtimeId);
            this.#commandResult(active, commandId, true, "success");
          }).catch(error => {
            if (!active.turn && !active.session.chatUrl) {
              active.session.chatUrl = prevBinding.chatUrl;
              active.session.geminiChatId = prevBinding.geminiChatId;
              active.session.boundChatMode = prevBinding.boundChatMode;
              active.session.workspacePromptCwd = prevBinding.workspacePromptCwd;
            }
            this.#commandResult(active, commandId, false, "failure", error instanceof Error ? error.message : "gemini_web_unbind_failed");
          });
          return "handled";
        }
        if (command.name === "handoff") {
          if (this.#isSessionBusy(active)) {
            this.#commandResult(active, commandId, false, "failure", "请先停止当前正在生成的回答，再执行换号接力");
            return "handled";
          }
          void this.#store.markPendingHandoff(active.session.sessionId).then(updated => {
            active.session.chatUrl = undefined;
            active.session.geminiChatId = undefined;
            active.session.boundChatMode = undefined;
            active.session.account = undefined;
            active.session.workspacePromptCwd = undefined;
            active.session.pendingHandoff = true;
            active.session.modifiedAt = updated.modifiedAt;
            this.#pendingWebNewSessionId = active.session.sessionId;
            if (active.session.mode === "task") {
              this.#activeAgentSessionId = active.session.sessionId;
              this.#lastAgentPromptSessionId = undefined;
            }
            this.#bridge.bumpContextRevision();
            this.onCatalogChange?.();
            this.announce(active.session.runtimeId);
            return this.#appendAssistant(
              active,
              "已准备好换号接力：在浏览器切换到目标 Google 账号后，直接发送下一条消息即可携带本会话历史上下文无缝续聊。",
              "",
            );
          }).then(() => this.#commandResult(active, commandId, true, "success"))
            .catch(error => this.#commandResult(active, commandId, false, "failure", error instanceof Error ? error.message : "gemini_web_handoff_failed"));
          return "handled";
        }
        if (command.name === "status") {
          const toolCount = active.entries.filter(entry => {
            const message = entry.data.message;
            return object(message) && ToolSummarySchema.safeParse(message.toolSummary).success;
          }).length;
          const resolvedMcps = this.#resolveMcpHandles(active.session.mcpAttachment);
          const thinkingInfo = active.session.mode === "chat" ? active.session.thinking : "任务模式不支持";
          const currentAccount = this.#currentBrowserAccount();
          const diagnostic = [
            `Gemini Web bridge: ${this.status().state}`,
            `Mode: ${active.session.mode === "chat" ? "对话模式 (chat)" : "任务模式 (task)"}`,
            `Model: ${active.session.model} (thinking: ${thinkingInfo})`,
            `Attached MCP: ${resolvedMcps.length > 0 ? resolvedMcps.map(h => `@${h}`).join(", ") : "none"}`,
            `Account: ${active.session.account ?? "未记录"} (browser: ${currentAccount ?? "未知"})`,
            ...(active.session.pendingHandoff ? ["Handoff: 待换号接力（下一条消息将携带本地上下文开启新对话）"] : []),
            `Chat URL: ${active.session.chatUrl ?? "未绑定"}`,
            `Verified MCP tool calls: ${toolCount}`,
          ].join("\n");
          void this.#appendAssistant(active, diagnostic, "").then(() => this.#commandResult(active, commandId, true, "success"))
            .catch(error => this.#commandResult(active, commandId, false, "failure", error instanceof Error ? error.message : "status_failed"));
          return "handled";
        }
        return "unsupported";
      }
      case "interaction.respond":
        this.#handleInteractionRespond(active, commandId, command);
        return "handled";
      case "session.close":
        return "unsupported";
      default:
        return "unsupported";
    }
  }

  async readSessionEntry(runtimeId: string, sessionId: string, entryId: string): Promise<RemoteSessionEntry | undefined> {
    if (!this.#ownsSession(runtimeId, sessionId)) return undefined;
    const liveOwner = [...this.#active.values(), ...this.#detachedRunning.values()].find(
      candidate =>
        candidate.session.sessionId === sessionId &&
        candidate.turn &&
        candidate.turn.assistantMessageId === entryId,
    );
    if (liveOwner?.turn) {
      const liveTurn = liveOwner.turn;
      const content: RemoteContent[] = [];
      if (liveTurn.thinkingText) content.push({ type: "thinking", text: liveTurn.thinkingText });
      if (liveTurn.responseText) content.push({ type: "text", text: liveTurn.responseText });
      return {
        entryId,
        parentId: liveOwner.entries.at(-1)?.entryId ?? null,
        type: "message",
        timestamp: new Date(liveTurn.startedAt).toISOString(),
        data: {
          message: {
            messageId: entryId,
            role: "assistant",
            content,
            timestamp: liveTurn.startedAt,
          },
        },
      };
    }
    return this.#store.readEntry(sessionId, entryId);
  }

  async readTranscript(target: { sessionId: string; cwd: string; archived?: boolean }, limit: number): Promise<NativeTranscript | undefined> {
    const session = await this.#store.get(target.sessionId);
    if (!session || target.archived !== undefined && session.archived !== target.archived) return undefined;
    return this.#store.readTranscript(target.sessionId, target.cwd, limit);
  }

  recordGeminiMcpToolCall(event: GeminiMcpToolCallEvent): void {
    if (!this.isReady() || !event.callId.trim() || !event.toolName.trim()) return;
    const callId = event.callId.length <= 256 ? event.callId : createHash("sha256").update(event.callId, "utf8").digest("hex");
    const current = this.#toolCalls.get(callId);
    if (event.phase === "start") {
      if (current) return;
      const session = this.#selectToolSession(event);
      if (!session?.turn || session.turn.settled) {
        const fallback = this.#soleRunningLocalMcpSession();
        if (fallback) this.#noteTurnMcpActivity(fallback, callId, "start");
        return;
      }
      this.#noteTurnMcpActivity(session, callId, "start");
      const projection = this.#createToolProjection(session, callId, event);
      this.#toolCalls.set(callId, projection);
      projection.ready = this.#beginToolProjection(projection, event).catch(error => {
        this.#log(`Gemini MCP tool content start failed: ${error instanceof Error ? error.message : String(error)}`);
      });
      return;
    }
    if (!current) {
      const inFlightOwner = this.#findInFlightToolOwner(callId);
      if (inFlightOwner) {
        this.#noteTurnMcpActivity(inFlightOwner, callId, "finish");
        return;
      }
      const session = this.#selectToolSession(event);
      if (!session?.turn || session.turn.settled) {
        const fallback = this.#soleRunningLocalMcpSession();
        if (fallback) this.#noteTurnMcpActivity(fallback, callId, "finish");
        return;
      }
      this.#noteTurnMcpActivity(session, callId, "finish");
      const projection = this.#createToolProjection(session, callId, event);
      this.#toolCalls.set(callId, projection);
      projection.ready = this.#beginToolProjection(projection, { ...event, phase: "start" }).catch(error => {
        this.#log(`Gemini MCP tool content start failed: ${error instanceof Error ? error.message : String(error)}`);
      });
      void projection.ready.then(() => this.#finishToolProjection(projection, event)).catch(error => {
        this.#log(`Gemini MCP tool finish failed: ${error instanceof Error ? error.message : String(error)}`);
      });
      return;
    }
    this.#noteTurnMcpActivity(current.session, callId, "finish");
    current.ready = current.ready.then(() => this.#finishToolProjection(current, event)).catch(error => {
      this.#log(`Gemini MCP tool finish failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  #isActiveView(active: ActiveSession): boolean {
    return this.#active.get(active.session.runtimeId) === active;
  }

  #detachSessionView(active: ActiveSession, commandId: string | undefined, reason = "session_closed"): void {
    const runtimeId = active.session.runtimeId;
    if (this.#active.get(runtimeId) !== active) return;
    const metadataSnapshot = this.#metadata(active);
    if (commandId !== undefined) {
      this.#commandResult(active, commandId, true, "success");
    }
    active.source.flushPending();
    active.source.setAvailability(false, false);
    this.#active.delete(runtimeId);
    if (this.#isSessionBusy(active)) {
      this.#detachedRunning.set(runtimeId, active);
    }
    this.onOffline?.(metadataSnapshot, reason);
    this.onCatalogChange?.();
  }

  #attach(session: GeminiWebSession): ActiveSession {
    const existing = this.#active.get(session.runtimeId);
    if (existing) {
      if (!existing.turn) {
        existing.session.chatUrl = session.chatUrl;
        existing.session.geminiChatId = session.geminiChatId;
        existing.session.boundChatMode = session.boundChatMode;
        existing.session.workspacePromptCwd = session.workspacePromptCwd;
        existing.session.model = session.model;
        existing.session.thinking = session.thinking;
        existing.session.mode = session.mode;
        existing.session.mcpAttachment = session.mcpAttachment;
        existing.session.modifiedAt = session.modifiedAt;
        existing.session.archived = session.archived;
        existing.session.name = session.name;
        existing.entries = [...session.entries];
        existing.session.entries = existing.entries;
        existing.preparer.invalidate();
        existing.source.reconcile(existing.entries, existing.entries.at(-1)?.entryId ?? null);
        existing.source.flushPending();
      }
      return existing;
    }
    const detached = this.#detachedRunning.get(session.runtimeId);
    if (detached) {
      this.#detachedRunning.delete(session.runtimeId);
      detached.viewGeneration = randomUUID();
      detached.session.archived = session.archived;
      this.#active.set(session.runtimeId, detached);
      this.#notifyMetadataChange(detached);
      detached.source.reestablish();
      detached.source.transaction(() => {
        if (detached.turn && !detached.turn.settled) {
          const turn = detached.turn;
          const { complete, tools } = this.#liveRunningTools(detached);
          const content = this.#liveAssistantContent(turn.thinkingText, turn.responseText);
          detached.source.replaceLive({
            complete,
            turn: { turnId: turn.turnId, startedAt: turn.startedAt },
            messages: [{
              message: { messageId: turn.assistantMessageId, role: "assistant", content, timestamp: turn.startedAt },
              finished: false,
              contentComplete: true,
            }],
            tools,
          });
        } else {
          detached.source.replaceLive({ complete: true, turn: null, messages: [], tools: [] });
        }
        detached.source.reconcile(detached.entries, detached.entries.at(-1)?.entryId ?? null);
        detached.source.setAvailability(true, true);
      });
      detached.source.flushPending();
      return detached;
    }
    const active: ActiveSession = {
      session,
      source: new RecoverableSessionSource(session.sessionId, event => this.#emit(active, event), {
        coalesceMs: 40,
        runtimeId: () => active.session.runtimeId,
        publishTools: event => this.#emit(active, event),
      }),
      preparer: new SessionSyncPreparer(),
      viewGeneration: randomUUID(),
      entries: [...session.entries],
      turnChain: Promise.resolve(),
      cancelEpoch: 0,
      pendingTurnCommands: [],
      followUpQueue: [],
      deliveries: new Map(),
      toolSummaries: new Map(),
      toolOrder: this.#toolOrderBySession.get(session.sessionId) ?? 0,
    };
    this.#active.set(session.runtimeId, active);
    this.#notifyMetadataChange(active);
    active.source.transaction(() => {
      active.source.replaceLive({ complete: true, turn: null, messages: [], tools: [] });
      active.source.reconcile(active.entries, active.entries.at(-1)?.entryId ?? null);
      active.source.setAvailability(true, true);
    });
    active.source.flushPending();
    return active;
  }

  #availableModels(ensureModelId?: string): GeminiWebModelChoice[] {
    const live = this.#bridge.extensionHeartbeat?.availableModels ?? [];
    const byId = new Map<string, GeminiWebModelChoice>();
    if (live.length > 0) {
      for (const item of live) {
        const normalized = normalizeGeminiWebModelId(item.value);
        const existing = byId.get(normalized);
        byId.set(normalized, {
          value: normalized,
          label: item.label,
          ...(item.description ? { description: item.description } : existing?.description ? { description: existing.description } : {}),
        });
      }
    } else {
      for (const item of DEFAULT_MODELS) {
        const liveLabel = this.#liveModelLabels.get(item.value);
        byId.set(item.value, liveLabel ? { ...item, label: liveLabel } : item);
      }
    }
    if (ensureModelId) {
      const normalizedEnsure = normalizeGeminiWebModelId(ensureModelId);
      if (normalizedEnsure && !byId.has(normalizedEnsure)) {
        const fallback = DEFAULT_MODELS.find(item => item.value === normalizedEnsure);
        byId.set(normalizedEnsure, {
          value: normalizedEnsure,
          label: this.#liveModelLabels.get(normalizedEnsure) ?? fallback?.label ?? normalizedEnsure,
          ...(fallback?.description ? { description: fallback.description } : {}),
        });
      }
    }
    return [...byId.values()];
  }

  #defaultModelId(models: readonly GeminiWebModelChoice[]): string {
    const activePageModel = this.#bridge.extensionHeartbeat?.activeModel;
    if (activePageModel) {
      const normalized = normalizeGeminiWebModelId(activePageModel.value);
      if (models.some(item => item.value === normalized)) return normalized;
    }
    return models.find(item => item.value === "auto")?.value ?? models[0]?.value ?? "auto";
  }

  #findModelChoice(models: readonly GeminiWebModelChoice[], rawArg: string): GeminiWebModelChoice | undefined {
    const trimmed = rawArg.trim();
    if (!trimmed) return undefined;
    const normalizedArg = normalizeGeminiWebModelId(trimmed);
    const lowerArg = trimmed.toLowerCase();
    return models.find(item =>
      item.value === normalizedArg ||
      item.value === lowerArg ||
      item.label.toLowerCase() === lowerArg ||
      normalizeGeminiWebModelId(item.label) === normalizedArg,
    );
  }

  #queueWebControlSync(session: GeminiWebSession, options?: { stopPassive?: boolean }): void {
    const sessionUuid = session.sessionId.startsWith("gemini-web:")
      ? session.sessionId.slice("gemini-web:".length)
      : "";
    if (!UUID.test(sessionUuid)) return;
    const compatibleUrl = isCompatibleModeChatUrl(session.chatUrl, session.mode, session.boundChatMode)
      ? (session.chatUrl ?? "")
      : "";
    this.#bridge.queueControlSync({
      sessionUuid,
      chatUrl: compatibleUrl,
      model: normalizeGeminiWebModelId(session.model),
      thinking: session.mode === "chat" ? normalizeGeminiWebThinkingLevel(session.thinking) : "auto",
      mode: session.mode,
      ...(options?.stopPassive ? { stopPassive: true } : {}),
    });
  }

  #hostMcpHandle(): string {
    const raw = defaultComputerMcpHandle(this.#options.getHostName?.() || localHostname());
    if (!raw) return "";
    const key = mcpComparisonKey(raw);
    const liveMatch = (this.#bridge.extensionHeartbeat?.availableMcps ?? []).find(item => mcpComparisonKey(item) === key);
    return liveMatch ? liveMatch.replace(/^@+/u, "").trim() : raw;
  }

  #envMcpHandles(): string[] {
    return (process.env.ORBIS_GEMINI_WEB_MCPS ?? "")
      .split(/[,，;]+/u)
      .map(item => item.trim().replace(/^@+/u, "").trim())
      .filter(Boolean);
  }

  #allKnownCustomMcps(): string[] {
    const seen = new Set<string>();
    const result: string[] = [];
    const candidates = [
      ...(this.#bridge.extensionHeartbeat?.availableMcps ?? []),
      ...this.#envMcpHandles(),
      this.#hostMcpHandle(),
    ];
    for (const raw of candidates) {
      const cleaned = raw.replace(/^@+/u, "").replace(/\s+/gu, " ").trim();
      const key = mcpComparisonKey(cleaned);
      if (!cleaned || !key || seen.has(key)) continue;
      seen.add(key);
      result.push(cleaned);
    }
    return result;
  }

  #canonicalizeMcpHandle(raw: string): string {
    const cleaned = raw.replace(/^@+/u, "").replace(/\s+/gu, " ").trim();
    const key = mcpComparisonKey(cleaned);
    if (!key) return cleaned;
    return this.#allKnownCustomMcps().find(candidate => mcpComparisonKey(candidate) === key) ?? cleaned;
  }

  #knownMcpHandles(mcpAttachment: string): string[] {
    const seen = new Set<string>();
    const result: string[] = [];
    const candidates = [
      ...this.#allKnownCustomMcps(),
      ...this.#resolveMcpHandles(mcpAttachment),
    ];
    for (const raw of candidates) {
      const cleaned = raw.replace(/^@+/u, "").replace(/\s+/gu, " ").trim();
      const key = mcpComparisonKey(cleaned);
      if (!cleaned || !key || seen.has(key)) continue;
      seen.add(key);
      result.push(cleaned);
    }
    return result;
  }

  #extractInlineMcpHandles(text: string, mcpAttachment: string): string[] {
    const found: Array<{ handle: string; index: number }> = [];
    const seen = new Set<string>();
    const known = this.#knownMcpHandles(mcpAttachment).sort((a, b) => b.length - a.length);
    for (const handle of known) {
      const key = mcpComparisonKey(handle);
      if (!key || seen.has(key)) continue;
      const match = handleMentionRegex(handle).exec(text);
      if (match) {
        seen.add(key);
        found.push({ handle, index: match.index });
      }
    }
    ORBIS_HANDLE_INLINE_RE.lastIndex = 0;
    let inlineMatch: RegExpExecArray | null;
    while ((inlineMatch = ORBIS_HANDLE_INLINE_RE.exec(text)) !== null) {
      const captured = this.#canonicalizeMcpHandle(inlineMatch[1]?.replace(/[·•\-_]+/gu, " ").replace(/\s+/gu, " ").trim() ?? "");
      const key = mcpComparisonKey(captured);
      if (!captured || !key || seen.has(key)) continue;
      seen.add(key);
      found.push({ handle: captured, index: inlineMatch.index });
    }
    return found.sort((a, b) => a.index - b.index).map(item => item.handle);
  }

  #normalizeMcpSetting(raw: string): string | undefined {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 512 || /[\r\n\0]/u.test(trimmed)) return undefined;
    const lower = trimmed.toLowerCase();
    if (lower === "current" || lower === "default" || trimmed === "当前电脑") return "current";
    if (lower === "all" || trimmed === "全部" || trimmed === "所有" || trimmed === "全部已接入" || trimmed === "全部已接入 MCP") return "all";
    if (lower === "none" || lower === "off" || trimmed === "不附带" || trimmed === "无") return "none";
    const handles: string[] = [];
    const seen = new Set<string>();
    for (const part of trimmed.split(/[,，;]+/u)) {
      const cleaned = this.#canonicalizeMcpHandle(part.trim());
      if (!cleaned) continue;
      if (cleaned.length > 128) return undefined;
      const key = mcpComparisonKey(cleaned);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      handles.push(cleaned);
    }
    return handles.length > 0 ? handles.join(", ") : undefined;
  }

  #resolveMcpHandles(mcpAttachment: string): string[] {
    const normalized = this.#normalizeMcpSetting(mcpAttachment) ?? "current";
    if (normalized === "none") return [];
    if (normalized === "all") return this.#allKnownCustomMcps();
    if (normalized === "current") {
      const hostHandle = this.#hostMcpHandle();
      return hostHandle ? [hostHandle] : [];
    }
    return normalized.split(",").map(item => this.#canonicalizeMcpHandle(item.trim())).filter(Boolean);
  }

  #mcpOptions(currentValue = "current"): Array<{ value: string; label: string; description?: string }> {
    const hostHandle = this.#hostMcpHandle();
    const hostKey = hostHandle ? mcpComparisonKey(hostHandle) : "";
    const allMcps = this.#allKnownCustomMcps();
    const options: Array<{ value: string; label: string; description?: string }> = [
      {
        value: "current",
        label: hostHandle ? `当前电脑 (@${hostHandle})` : "当前电脑 MCP",
      },
    ];
    const seenValues = new Set<string>(["current", "none"]);
    if (allMcps.length >= 2) {
      options.push({
        value: "all",
        label: `全部已接入 MCP (${allMcps.map(item => `@${item}`).join(", ")})`,
      });
      seenValues.add("all");
    }
    const seenKeys = new Set<string>(hostKey ? [hostKey] : []);
    for (const cleaned of allMcps) {
      const key = mcpComparisonKey(cleaned);
      if (!cleaned || !key || seenKeys.has(key) || seenValues.has(cleaned)) continue;
      seenKeys.add(key);
      seenValues.add(cleaned);
      options.push({ value: cleaned, label: `@${cleaned}` });
    }
    options.push({ value: "none", label: "不附带 MCP" });
    const normalizedCurrent = this.#normalizeMcpSetting(currentValue) ?? "current";
    if (!seenValues.has(normalizedCurrent)) {
      const label = normalizedCurrent === "all"
        ? "全部已接入 MCP"
        : normalizedCurrent
            .split(",")
            .map(part => `@${part.trim().replace(/^@+/u, "")}`)
            .join(", ");
      options.splice(options.length - 1, 0, { value: normalizedCurrent, label });
    }
    return options;
  }

  #permissionSettings(mode: GeminiWebMode, mcpAttachment: string): SessionConfigurationCatalog["permissions"] {
    const normalizedMcp = this.#normalizeMcpSetting(mcpAttachment) ?? "current";
    return [
      {
        id: GEMINI_WEB_MODE_SETTING,
        label: "执行模式",
        currentValue: mode,
        options: MODES.map(item => ({ value: item.value, label: item.label })),
      },
      {
        id: GEMINI_WEB_MCP_SETTING,
        label: "MCP 附带",
        currentValue: normalizedMcp,
        options: this.#mcpOptions(normalizedMcp),
      },
    ];
  }

  #permissionMetadata(active: ActiveSession): Pick<RuntimeMetadata, "permissions" | "permissionManagement"> {
    const mode = active.session.mode === "chat" ? "chat" : "task";
    const modeLabel = mode === "chat" ? "对话模式" : "任务模式";
    const resolvedMcps = this.#resolveMcpHandles(active.session.mcpAttachment);
    const mcpSummary = resolvedMcps.length > 0 ? resolvedMcps.map(item => `@${item}`).join(" ") : "无 MCP";
    return {
      permissions: { sandbox: "browser", approvalPolicy: mode },
      permissionManagement: {
        summary: `${modeLabel} · ${mcpSummary}`,
        tone: mode === "task" ? "full" : "restricted",
        details: "控制 Gemini Web 发送消息时默认使用的网页执行模式（默认任务模式），以及自动通过 @ 挂载的电脑端 Gemini MCP。",
        settings: this.#permissionSettings(mode, active.session.mcpAttachment),
      },
    };
  }

  #capabilities(active: ActiveSession): RuntimeCapabilities {
    const models = this.#availableModels(active.session.model);
    const normalizedModel = normalizeGeminiWebModelId(active.session.model);
    const normalizedThinking = normalizeGeminiWebThinkingLevel(active.session.thinking);
    const model = models.find(item => item.value === normalizedModel) ?? models[0]!;
    const thinking = THINKING.find(item => item.value === normalizedThinking) ?? THINKING[0];
    const mode = MODES.find(item => item.value === active.session.mode) ?? MODES[0];
    const normalizedMcp = this.#normalizeMcpSetting(active.session.mcpAttachment) ?? "current";
    const resolvedMcps = this.#resolveMcpHandles(normalizedMcp);
    const mcpLabel = resolvedMcps.length > 0 ? resolvedMcps.map(item => `@${item}`).join(" ") : "不附带";
    const commands: RuntimeCapabilities["commands"] = [
      exitViewCapability(active.viewGeneration),
      {
        name: "model",
        description: `切换模型（当前 ${model.label}）`,
        source: "builtin",
        argument: {
          kind: "select",
          required: true,
          options: models.map(item => ({
            value: item.value,
            label: item.label,
            ...(item.value === normalizedModel ? { description: "当前设置" } : item.description ? { description: item.description } : {}),
          })),
        },
      },
      ...(active.session.mode === "chat" ? [{
        name: "thinking",
        description: `切换思考深度（当前 ${thinking.label}）`,
        source: "builtin" as const,
        argument: {
          kind: "select" as const,
          required: true,
          options: THINKING.map(item => ({
            value: item.value,
            label: item.label,
            ...(item.value === normalizedThinking ? { description: "当前设置" } : {}),
          })),
        },
      }] : []),
      {
        name: "mode",
        description: `切换执行模式（当前 ${mode.label}）`,
        source: "builtin",
        argument: {
          kind: "select",
          required: true,
          options: MODES.map(item => ({
            value: item.value,
            label: item.label,
            ...(item.value === active.session.mode ? { description: "当前设置" } : {}),
          })),
        },
      },
      {
        name: "mcp",
        description: `设置附带 MCP（当前 ${mcpLabel}）`,
        source: "builtin",
        argument: {
          kind: "select",
          required: false,
          options: this.#mcpOptions(normalizedMcp).map(item => ({
            ...item,
            ...(item.value === normalizedMcp ? { description: "当前设置" } : {}),
          })),
        },
      },
      { name: "new", description: "解绑当前 Gemini Web 网页会话", source: "builtin" },
      { name: "handoff", description: "换号接力：下一条消息携带本地上下文在新账号续聊", source: "builtin" },
      { name: "status", description: "查看 Gemini Web 桥接状态", source: "builtin" },
    ];
    return { commands };
  }

  #runtimeStatus(active: ActiveSession): RuntimeStatus {
    if (active.turn && !active.turn.settled && active.turn.pendingInteraction) {
      return "waiting_local_interaction";
    }
    return this.#isSessionBusy(active) ? "running" : "idle";
  }

  #pendingInteractionRequests(active: ActiveSession): InteractionRequest[] {
    const pending = active.turn && !active.turn.settled ? active.turn.pendingInteraction : undefined;
    if (!pending) return [];
    return [{
      ...pending.request,
      ...(pending.submitted ? { submitted: true } : {}),
    }];
  }

  #toInteractionRequest(active: ActiveSession, detected: GeminiWebDetectedInteraction, requestId: string = randomUUID()): InteractionRequest | undefined {
    const externalUrl = active.session.chatUrl && /^https?:\/\//iu.test(active.session.chatUrl)
      ? active.session.chatUrl
      : undefined;
    const base = {
      runtimeId: active.session.runtimeId,
      requestId,
      extensionId: GEMINI_WEB_INTERACTION_EXTENSION_ID,
      title: detected.title,
      ...(detected.description ? { description: detected.description } : {}),
      ...(detected.toolName ? { toolName: detected.toolName } : {}),
      ...(detected.argumentSummary ? { argumentSummary: detected.argumentSummary } : {}),
      ...(externalUrl ? { externalUrl } : {}),
      expiresAt: Number.MAX_SAFE_INTEGER,
    };
    let candidate: unknown;
    switch (detected.kind) {
      case "confirm":
        candidate = {
          ...base,
          kind: "confirm",
          ...(detected.confirmLabel ? { confirmLabel: detected.confirmLabel } : {}),
          ...(detected.cancelLabel ? { cancelLabel: detected.cancelLabel } : {}),
        };
        break;
      case "select":
        candidate = {
          ...base,
          kind: "select",
          options: (detected.options ?? []).map(opt => ({
            value: opt.value,
            label: opt.label,
            ...(opt.description ? { description: opt.description } : {}),
          })),
        };
        break;
      case "multi-select":
        candidate = {
          ...base,
          kind: "multi-select",
          options: (detected.options ?? []).map(opt => ({
            value: opt.value,
            label: opt.label,
            ...(opt.description ? { description: opt.description } : {}),
          })),
          ...(detected.minSelections !== undefined ? { minSelections: detected.minSelections } : {}),
          ...(detected.maxSelections !== undefined ? { maxSelections: detected.maxSelections } : {}),
        };
        break;
      case "input":
        candidate = {
          ...base,
          kind: "input",
          ...(detected.placeholder ? { placeholder: detected.placeholder } : {}),
        };
        break;
      case "questionnaire":
        candidate = {
          ...base,
          kind: "questionnaire",
          questions: (detected.questions ?? []).map(q => ({
            id: q.id,
            question: q.question,
            options: q.options.map(opt => ({
              value: opt.value,
              label: opt.label,
              ...(opt.description ? { description: opt.description } : {}),
            })),
            ...(q.header ? { header: q.header } : {}),
            ...(q.multiSelect ? { multiSelect: true } : {}),
            ...(q.allowOther ? { allowOther: true } : {}),
          })),
        };
        break;
    }
    const parsed = InteractionRequestSchema.safeParse(candidate);
    return parsed.success ? parsed.data : undefined;
  }

  #rememberApprovedMcpHint(active: ActiveSession, hint: GeminiWebApprovedMcpHint | undefined): void {
    const now = Date.now();
    for (let i = this.#recentApprovedMcpHints.length - 1; i >= 0; i--) {
      if (this.#recentApprovedMcpHints[i]!.expiresAt <= now) {
        this.#recentApprovedMcpHints.splice(i, 1);
      }
    }
    if (!hint || (!hint.toolName && !hint.argumentSummary)) return;
    this.#recentApprovedMcpHints.push({
      sessionId: active.session.sessionId,
      runtimeId: active.session.runtimeId,
      ...(hint.toolName ? { toolName: hint.toolName } : {}),
      ...(hint.argumentSummary ? { argumentSummary: hint.argumentSummary } : {}),
      expiresAt: now + 20_000,
    });
    if (this.#recentApprovedMcpHints.length > 32) {
      this.#recentApprovedMcpHints.splice(0, this.#recentApprovedMcpHints.length - 32);
    }
  }

  #markTurnFingerprintResolved(turn: Turn, fingerprint: string, ttlMs = 3_500): void {
    const now = Date.now();
    if (!turn.recentlyResolvedFingerprints) {
      turn.recentlyResolvedFingerprints = new Map();
    }
    for (const [k, expiresAt] of turn.recentlyResolvedFingerprints) {
      if (expiresAt <= now) turn.recentlyResolvedFingerprints.delete(k);
    }
    turn.recentlyResolvedFingerprints.set(fingerprint, now + ttlMs);
  }

  #isTurnFingerprintRecentlyResolved(turn: Turn, fingerprint: string): boolean {
    if (!turn.recentlyResolvedFingerprints) return false;
    const until = turn.recentlyResolvedFingerprints.get(fingerprint);
    if (!until) return false;
    if (until <= Date.now()) {
      turn.recentlyResolvedFingerprints.delete(fingerprint);
      return false;
    }
    return true;
  }

  #clearTurnInteraction(
    active: ActiveSession,
    turn: Turn,
    reason: "cancelled" | "timeout" | "disconnected" | "owner_closed",
  ): void {
    const sessionUuid = active.session.sessionId.startsWith("gemini-web:")
      ? active.session.sessionId.slice("gemini-web:".length)
      : "";
    if (UUID.test(sessionUuid)) {
      this.#bridge.cancelInteractionActionsForSession(sessionUuid);
    }
    const pending = turn.pendingInteraction;
    if (!pending) return;
    turn.pendingInteraction = undefined;
    this.#emit(active, {
      type: "interaction.cancelled",
      requestId: pending.request.requestId,
      reason,
    });
    for (const cmdId of pending.submitted?.commandIds ?? []) {
      this.#commandResult(active, cmdId, false, "unconfirmed", "本轮已结束，交互结果未确认");
    }
  }

  #syncTurnInteraction(
    active: ActiveSession,
    turn: Turn,
    detected: GeminiWebDetectedInteraction | null | undefined,
    approvedMcp?: GeminiWebApprovedMcpHint,
  ): void {
    if (approvedMcp) {
      this.#rememberApprovedMcpHint(active, approvedMcp);
    }
    if (detected === undefined || turn.settled || turn.settling) return;

    if (detected === null) {
      const prev = turn.pendingInteraction;
      if (!prev) return;
      if (prev.submitted) {
        prev.sawNullWhileSubmitted = true;
        return;
      }
      turn.pendingInteraction = undefined;
      if (turn.isPassive) {
        this.#armPassiveWatchdog(active, turn);
      }
      this.#emit(active, {
        type: "interaction.resolved",
        requestId: prev.request.requestId,
        source: "local",
      });
      this.#emit(active, { type: "runtime.status", status: this.#runtimeStatus(active) });
      this.#notifyMetadataChange(active);
      return;
    }

    if (this.#isTurnFingerprintRecentlyResolved(turn, detected.fingerprint)) {
      return;
    }

    const existing = turn.pendingInteraction;
    if (existing && existing.fingerprint === detected.fingerprint) {
      existing.sawNullWhileSubmitted = false;
      if (turn.isPassive && turn.passiveWatchdog) {
        clearTimeout(turn.passiveWatchdog);
        turn.passiveWatchdog = undefined;
      }
      if (!existing.request.argumentSummary && detected.argumentSummary) {
        const enriched = this.#toInteractionRequest(active, detected, existing.request.requestId);
        if (enriched) {
          existing.request = enriched;
          this.#emit(active, { type: "interaction.requested", request: enriched });
          this.syncNotifications(active.session.runtimeId);
        }
      }
      return;
    }

    const nextRequest = this.#toInteractionRequest(active, detected);
    if (!nextRequest) return;

    if (existing) {
      this.#bridge.cancelInteractionActionForRequest(existing.request.requestId);
      if (existing.subkind === "mcp_tool" && existing.submitted?.isApproval) {
        this.#rememberApprovedMcpHint(active, {
          toolName: existing.request.toolName,
          argumentSummary: existing.request.argumentSummary,
        });
      }
      const wasSubmitted = Boolean(existing.submitted);
      if (existing.submitted?.isCancel) {
        this.#emit(active, {
          type: "interaction.cancelled",
          requestId: existing.request.requestId,
          reason: "cancelled",
        });
      } else {
        this.#emit(active, {
          type: "interaction.resolved",
          requestId: existing.request.requestId,
          source: wasSubmitted ? "remote" : "local",
        });
      }
      for (const cmdId of existing.submitted?.commandIds ?? []) {
        this.#commandResult(active, cmdId, true, "success");
      }
    }

    turn.pendingInteraction = {
      request: nextRequest,
      fingerprint: detected.fingerprint,
      subkind: detected.subkind,
    };
    if (turn.isPassive && turn.passiveWatchdog) {
      clearTimeout(turn.passiveWatchdog);
      turn.passiveWatchdog = undefined;
    }
    this.#emit(active, { type: "interaction.requested", request: nextRequest });
    this.#emit(active, { type: "runtime.status", status: "waiting_local_interaction" });
    this.#notifyMetadataChange(active);
  }

  #validateInteractionResponse(request: InteractionRequest, response: InteractionResponse): boolean {
    if (response.kind === "cancel") return true;
    if (response.kind !== request.kind) return false;
    switch (request.kind) {
      case "confirm":
        return response.kind === "confirm" && typeof response.value === "boolean";
      case "select":
        return response.kind === "select" && request.options.some(opt => opt.value === response.value);
      case "multi-select": {
        if (response.kind !== "multi-select") return false;
        if (new Set(response.values).size !== response.values.length) return false;
        if (!response.values.every(val => request.options.some(opt => opt.value === val))) return false;
        if (request.minSelections !== undefined && response.values.length < request.minSelections) return false;
        if (request.maxSelections !== undefined && response.values.length > request.maxSelections) return false;
        return true;
      }
      case "input": {
        if (response.kind !== "input" || typeof response.value !== "string" || response.value.trim().length === 0) return false;
        if (request.minLength !== undefined && response.value.length < request.minLength) return false;
        if (request.maxLength !== undefined && response.value.length > request.maxLength) return false;
        return true;
      }
      case "questionnaire": {
        if (response.kind !== "questionnaire") return false;
        const seenQuestionIds = new Set<string>();
        for (const ans of response.answers) {
          if (seenQuestionIds.has(ans.id)) return false;
          const q = request.questions.find(item => item.id === ans.id);
          if (!q) return false;
          if (new Set(ans.values).size !== ans.values.length) return false;
          if (!ans.values.every(v => q.options.some(opt => opt.value === v))) return false;
          const hasOther = Boolean(ans.other?.trim());
          if (!q.multiSelect && (ans.values.length > 1 || (ans.values.length === 1 && hasOther))) return false;
          if (hasOther && !q.allowOther) return false;
          if (ans.values.length === 0 && !hasOther) return false;
          seenQuestionIds.add(ans.id);
        }
        return seenQuestionIds.size === request.questions.length;
      }
      default:
        return false;
    }
  }

  #handleInteractionRespond(
    active: ActiveSession,
    commandId: string,
    command: Extract<RuntimeCommand, { type: "interaction.respond" }>,
  ): void {
    const turn = active.turn;
    const pending = turn && !turn.settled && !turn.settling ? turn.pendingInteraction : undefined;
    if (!turn || !pending || pending.request.requestId !== command.requestId) {
      this.#commandResult(active, commandId, false, "failure", "interaction_not_found");
      return;
    }
    if (command.extensionId !== GEMINI_WEB_INTERACTION_EXTENSION_ID) {
      this.#commandResult(active, commandId, false, "failure", "interaction_extension_mismatch");
      return;
    }
    if (!this.#validateInteractionResponse(pending.request, command.response)) {
      this.#commandResult(active, commandId, false, "failure", "invalid_interaction_response");
      return;
    }
    const responseKey = JSON.stringify(command.response);
    if (pending.submitted) {
      if (pending.submitted.responseKey === responseKey) {
        pending.submitted.commandIds.add(commandId);
        this.#commandResult(active, commandId, true, "pending");
      } else {
        this.#commandResult(active, commandId, false, "failure", "interaction_already_submitting");
      }
      return;
    }
    const sessionUuid = active.session.sessionId.startsWith("gemini-web:")
      ? active.session.sessionId.slice("gemini-web:".length)
      : "";
    if (!UUID.test(sessionUuid)) {
      this.#commandResult(active, commandId, false, "failure", "invalid_session_uuid");
      return;
    }
    const isApprovalResponse = (
      (command.response.kind === "confirm" && command.response.value) ||
      (command.response.kind === "select" && (command.response.value === "allow" || command.response.value.startsWith("allow_")))
    );
    const submission = {
      responseKey,
      isApproval: isApprovalResponse,
      isCancel: command.response.kind === "cancel",
      commandIds: new Set<string>([commandId]),
    };
    pending.submitted = submission;
    this.#commandResult(active, commandId, true, "pending");
    this.syncNotifications(active.session.runtimeId);

    let queued;
    try {
      queued = this.#bridge.queueInteractionAction({
        requestId: pending.request.requestId,
        sessionUuid,
        ...(turn.taskId ? { taskId: turn.taskId } : {}),
        chatUrl: active.session.chatUrl ?? turn.pendingChatUrl ?? "",
        fingerprint: pending.fingerprint,
        response: command.response,
      }, 10_000);
    } catch (error) {
      pending.submitted = undefined;
      this.syncNotifications(active.session.runtimeId);
      this.#commandResult(active, commandId, false, "failure", error instanceof Error ? error.message : "interaction_dispatch_failed");
      return;
    }

    void queued.result.then(ack => {
      if (turn.settled || active.turn !== turn || turn.pendingInteraction !== pending || pending.submitted !== submission) {
        return;
      }
      if (ack.ok) {
        this.#markTurnFingerprintResolved(turn, pending.fingerprint, 3_500);
        const approvedMcp = pending.subkind === "mcp_tool" && submission.isApproval;
        if (approvedMcp) {
          this.#rememberApprovedMcpHint(active, {
            toolName: pending.request.toolName,
            argumentSummary: pending.request.argumentSummary,
          });
        }
        turn.pendingInteraction = undefined;
        if (turn.isPassive) {
          this.#armPassiveWatchdog(active, turn);
        }
        if (command.response.kind === "cancel") {
          this.#emit(active, {
            type: "interaction.cancelled",
            requestId: pending.request.requestId,
            reason: "cancelled",
          });
        } else {
          this.#emit(active, {
            type: "interaction.resolved",
            requestId: pending.request.requestId,
            source: ack.alreadyResolved ? "local" : "remote",
          });
        }
        this.syncNotifications(active.session.runtimeId);
        this.#emit(active, { type: "runtime.status", status: this.#runtimeStatus(active) });
        this.#notifyMetadataChange(active);
        for (const id of submission.commandIds) {
          this.#commandResult(active, id, true, "success");
        }
        return;
      }

      const sawDisappear = Boolean(pending.sawNullWhileSubmitted);
      pending.submitted = undefined;
      pending.sawNullWhileSubmitted = false;
      const errCode = ack.error || "interaction_apply_failed";
      if (errCode === "interaction_changed" || sawDisappear) {
        turn.pendingInteraction = undefined;
        if (turn.isPassive) {
          this.#armPassiveWatchdog(active, turn);
        }
        if (sawDisappear && errCode !== "interaction_changed") {
          this.#emit(active, {
            type: "interaction.resolved",
            requestId: pending.request.requestId,
            source: "local",
          });
        } else {
          this.#emit(active, {
            type: "interaction.cancelled",
            requestId: pending.request.requestId,
            reason: "cancelled",
          });
        }
        this.syncNotifications(active.session.runtimeId);
        this.#emit(active, { type: "runtime.status", status: this.#runtimeStatus(active) });
        this.#notifyMetadataChange(active);
      } else {
        this.syncNotifications(active.session.runtimeId);
      }
      const resultStatus: RuntimeCommandStatus = sawDisappear && errCode !== "interaction_changed" ? "unconfirmed" : "failure";
      for (const id of submission.commandIds) {
        this.#commandResult(active, id, false, resultStatus, errCode);
      }
    });
  }

  #metadata(active: ActiveSession): RuntimeMetadata {
    const models = this.#availableModels(active.session.model);
    const normalizedModel = normalizeGeminiWebModelId(active.session.model);
    const normalizedThinking = normalizeGeminiWebThinkingLevel(active.session.thinking);
    const model = models.find(item => item.value === normalizedModel) ?? models[0]!;
    const isChatMode = active.session.mode === "chat";
    return {
      runtimeId: active.session.runtimeId,
      sessionId: active.session.sessionId,
      name: metadataName(active.session),
      ...(active.session.name ? { sessionName: active.session.name } : {}),
      cwd: active.session.cwd,
      status: this.#runtimeStatus(active),
      sessionGraphSync: true,
      sessionLeafId: active.entries.at(-1)?.entryId ?? null,
      hostname: localHostname(),
      model: { provider: "Google Gemini Web", id: normalizedModel, name: model.label },
      ...(isChatMode ? { thinkingLevel: normalizedThinking } : {}),
      modelSelection: isChatMode
        ? { model: normalizedModel, thinking: normalizedThinking }
        : { model: normalizedModel },
      currentTurnConfigurationSupported: true,
      ...this.#permissionMetadata(active),
    };
  }

  #emit(active: ActiveSession, event: RuntimeEvent): void {
    if (!this.#isActiveView(active)) return;
    this.#sink(event, active.session.runtimeId);
  }

  #notifyMetadataChange(active: ActiveSession): void {
    if (!this.#isActiveView(active)) return;
    this.onMetadataChange?.(this.#metadata(active));
  }

  #isSessionBusy(active: ActiveSession): boolean {
    return Boolean((active.turn && !active.turn.settled) || active.pendingTurnCommands.some(item => !item.cancelled));
  }

  #recordDelivery(active: ActiveSession, event: DeliveryQueueEvent): void {
    active.deliveries.set(event.queueId, event);
    if (active.deliveries.size > 96) {
      const oldestSettled = [...active.deliveries].find(([, value]) => value.state !== "accepted" && value.state !== "unconfirmed");
      if (oldestSettled) active.deliveries.delete(oldestSettled[0]);
      else active.deliveries.delete(active.deliveries.keys().next().value!);
    }
    this.#emit(active, event);
  }

  #emitDeliverySnapshot(active: ActiveSession): void {
    this.#emit(active, {
      type: "delivery.snapshot",
      items: [...active.deliveries.values()].map(({ queueId, text, delivery, state, error }) => ({
        queueId,
        text,
        delivery,
        state,
        ...(error ? { error } : {}),
      })),
      complete: active.deliveries.size < 96,
    });
  }

  #cancelPendingTurnCommands(active: ActiveSession, reason: string, bumpEpoch = true): void {
    if (bumpEpoch) active.cancelEpoch += 1;
    if (active.pendingTurnCommands.length === 0) return;
    const pending = active.pendingTurnCommands.splice(0, active.pendingTurnCommands.length);
    for (const item of pending) {
      if (item.cancelled) continue;
      item.cancelled = true;
      this.#commandResult(active, item.commandId, false, "cancelled", reason);
    }
  }

  #enqueueTurnCommand(
    active: ActiveSession,
    commandId: string,
    command: Extract<RuntimeCommand, { type: "user_message" }>,
    waitFirst?: Promise<unknown>,
  ): void {
    const pending: PendingTurnCommand = {
      commandId,
      ...(command.messageId?.trim() ? { messageId: command.messageId.trim() } : {}),
      epoch: active.cancelEpoch,
      cancelled: false,
    };
    active.pendingTurnCommands.push(pending);
    const base = waitFirst ? active.turnChain.then(() => waitFirst) : active.turnChain;
    active.turnChain = base
      .catch(() => undefined)
      .then(async () => {
        const idx = active.pendingTurnCommands.indexOf(pending);
        if (idx >= 0) active.pendingTurnCommands.splice(idx, 1);
        if (pending.cancelled || pending.epoch !== active.cancelEpoch) {
          return;
        }
        if (!this.isReady() || active.session.archived) {
          this.#commandResult(active, commandId, false, "cancelled", "会话已关闭或归档");
          return;
        }
        await this.#runTurn(active, commandId, command);
      });
  }

  #cancelQueuedFollowUps(active: ActiveSession, reason: string): void {
    if (active.followUpQueue.length === 0) return;
    const cancelled = active.followUpQueue.splice(0, active.followUpQueue.length);
    for (const item of cancelled) {
      this.#recordDelivery(active, {
        type: "message.queued",
        queueId: item.queueId,
        text: item.displayText,
        delivery: "followUp",
        state: "cancelled",
        error: reason,
      });
      this.#commandResult(active, item.commandId, false, "cancelled", reason);
    }
  }

  #drainNextFollowUp(active: ActiveSession): void {
    if (!this.isReady() || active.session.archived || this.#isSessionBusy(active) || active.followUpQueue.length === 0) {
      return;
    }
    const next = active.followUpQueue.shift();
    if (!next) return;
    this.#recordDelivery(active, {
      type: "message.queued",
      queueId: next.queueId,
      text: next.displayText,
      delivery: "followUp",
      state: "delivered",
    });
    this.#enqueueTurnCommand(active, next.commandId, next.command);
  }

  #commandResult(active: ActiveSession, commandId: string, ok: boolean, status: RuntimeCommandStatus = ok ? "success" : "failure", error?: string): void {
    this.#emit(active, { type: "command.result", commandId, ok, status, ...(error ? { error } : {}) });
  }

  #refreshStatus(): void {
    const heartbeat = this.#bridge.extensionHeartbeat;
    if (heartbeat) {
      this.#registeredExtension = undefined;
    } else if (this.isReady()) {
      this.#probeRegisteredExtension();
    }
    const next = this.status();
    for (const item of heartbeat?.availableModels ?? []) {
      const norm = normalizeGeminiWebModelId(item.value);
      if (norm && item.label) this.#liveModelLabels.set(norm, item.label);
    }
    if (heartbeat?.activeModel?.value && heartbeat.activeModel.label) {
      this.#liveModelLabels.set(normalizeGeminiWebModelId(heartbeat.activeModel.value), heartbeat.activeModel.label);
    }
    const mcpsKey = (heartbeat?.availableMcps ?? []).join("\u0000");
    const activeModelSig = heartbeat?.activeModel ? `${heartbeat.activeModel.value}:${heartbeat.activeModel.label}` : "";
    const modelsKey = [
      ...(heartbeat?.availableModels ?? []).map(item => `${item.value}:${item.label}`),
      `active=${activeModelSig}`,
    ].join("\u0000");
    const browserKey = heartbeat?.browserKind ?? "";
    const statusChanged = JSON.stringify(next) !== JSON.stringify(this.#status) || browserKey !== this.#connectedBrowserKey;
    const mcpsChanged = mcpsKey !== this.#availableMcpsKey;
    const modelsChanged = modelsKey !== this.#availableModelsKey;
    if (!statusChanged && !mcpsChanged && !modelsChanged) return;
    this.#status = next;
    this.#availableMcpsKey = mcpsKey;
    this.#availableModelsKey = modelsKey;
    this.#connectedBrowserKey = browserKey;
    if (statusChanged) this.onStatusChange?.(next);
    if (mcpsChanged || modelsChanged) {
      this.announce();
    } else {
      for (const active of this.#active.values()) this.#notifyMetadataChange(active);
    }
  }

  async #persistActive(active: ActiveSession): Promise<void> {
    const stored = await this.#store.update(active.session.sessionId, session => {
      session.model = active.session.model;
      session.thinking = active.session.thinking;
      session.mode = active.session.mode;
      session.mcpAttachment = active.session.mcpAttachment;
      if (active.session.workspacePromptCwd !== undefined) {
        session.workspacePromptCwd = active.session.workspacePromptCwd;
      } else {
        delete session.workspacePromptCwd;
      }
      session.name = active.session.name;
    });
    active.session.modifiedAt = stored.modifiedAt;
  }

  async #runTurn(active: ActiveSession, commandId: string, command: Extract<RuntimeCommand, { type: "user_message" }>): Promise<void> {
    const now = Date.now();
    const userMessageId = randomUUID();
    const inlineMcpHandles = this.#extractInlineMcpHandles(command.text, active.session.mcpAttachment);
    const turn: Turn = {
      turnId: randomUUID(),
      commandId,
      userMessageId,
      ...(command.messageId ? { clientMessageId: command.messageId } : {}),
      assistantMessageId: `gemini-live:${randomUUID()}`,
      startedAt: now,
      responseText: "",
      thinkingText: "",
      settled: false,
      settling: false,
      inlineMcpHandles,
      inFlightToolCalls: new Map(),
      lastToolActivityAt: 0,
      lastToolFinishedAt: 0,
      responseTextAtLastTool: "",
    };
    active.turn = turn;
    active.toolSummaries.clear();
    const userMessage: ChatMessage = {
      messageId: userMessageId,
      role: "user",
      content: [{ type: "text", text: command.text }],
      timestamp: now,
      ...(command.messageId ? { clientMessageId: command.messageId } : {}),
    };
    try {
      await this.#store.addMessage(active.session.sessionId, userMessage);
      if (turn.interrupted || active.turn !== turn || turn.settled || turn.settling) return;
      const storedAfterUser = await this.#store.get(active.session.sessionId);
      if (!storedAfterUser) throw new Error("Gemini Web session disappeared after saving user message");
      active.entries = [...storedAfterUser.entries];
      active.session.entries = active.entries;
      active.preparer.invalidate();
      if (this.#isActiveView(active)) {
        active.source.transaction(() => {
          active.source.reconcile(active.entries, active.entries.at(-1)?.entryId ?? null);
          active.source.observe({ type: "turn.started", turnId: turn.turnId, startedAt: turn.startedAt });
          active.source.observe({ type: "message.started", message: { messageId: turn.assistantMessageId, role: "assistant", content: [], timestamp: turn.startedAt } });
          active.source.replaceLive({
            complete: true,
            turn: { turnId: turn.turnId, startedAt: turn.startedAt },
            messages: [{
              message: { messageId: turn.assistantMessageId, role: "assistant", content: [], timestamp: turn.startedAt },
              finished: false,
              contentComplete: true,
            }],
            tools: [],
          });
        });
        active.source.flushPending();
      }
      this.onCatalogChange?.();
      this.#emit(active, { type: "runtime.status", status: "running" });
      this.#notifyMetadataChange(active);
      this.#commandResult(active, commandId, true, "pending");

      const compatibleChatUrl = isCompatibleModeChatUrl(active.session.chatUrl, active.session.mode, active.session.boundChatMode)
        ? active.session.chatUrl
        : undefined;
      const currentBrowserAccount = this.#currentBrowserAccount();
      const accountMismatchHandoff = Boolean(
        compatibleChatUrl &&
        active.session.account &&
        currentBrowserAccount &&
        active.session.account !== currentBrowserAccount &&
        !this.#hasOpenTabForChatUrl(compatibleChatUrl),
      );
      const needsHandoff = Boolean(active.session.pendingHandoff || accountMismatchHandoff);
      const effectiveChatUrl = needsHandoff ? undefined : compatibleChatUrl;
      if (!await this.#ensureExtensionOnline(effectiveChatUrl)) {
        if (turn.interrupted || turn.settled || turn.settling || active.turn !== turn) return;
        turn.settling = true;
        const message = `Gemini Web 浏览器扩展尚未连接。可在电脑端 Orbis Host 点击 Gemini Web 旁的「连接浏览器」，在浏览器打开 chrome://extensions（Edge 为 edge://extensions）并先开启右上角「开发者模式」开关后，直接拖入高亮扩展文件夹：\n${this.extensionDirectory()}\n\n扩展连接后即可继续发送消息。`;
        await this.#appendAssistant(active, message, "");
        this.#finishCommand(active, turn, "gemini_web_extension_offline", message, "failure");
        return;
      }
      const refs = await this.#stageAttachments(command.attachments ?? []);
      if (turn.interrupted || turn.settled || turn.settling || active.turn !== turn) return;
      const nonImagePaths = (command.attachments ?? []).filter(path => !imageMime(path));
      const workspaceCwd = active.session.cwd;
      const sharedAgentSwitched = active.session.mode === "task" && this.#lastAgentPromptSessionId !== active.session.sessionId;
      const needsWorkspacePrefix = !!workspaceCwd && (
        active.session.workspacePromptCwd !== workspaceCwd ||
        !effectiveChatUrl ||
        sharedAgentSwitched
      );
      const handoffPrefix = needsHandoff
        ? buildAccountHandoffPrefix(active.session, active.entries, turn.userMessageId)
        : "";
      const rawWorkspacePrefix = needsWorkspacePrefix ? `[Orbis Workspace: ${workspaceCwd}]\n\n` : "";
      const workspacePrefix = `${rawWorkspacePrefix}${handoffPrefix}`;
      if (needsWorkspacePrefix) {
        turn.workspacePromptCwdCandidate = workspaceCwd;
      }
      if (active.session.mode === "task") {
        this.#activeAgentSessionId = active.session.sessionId;
        this.#lastAgentPromptSessionId = active.session.sessionId;
      }
      const prompt = nonImagePaths.length > 0
        ? `${command.text}\n\n[Local file paths for reference]\n${nonImagePaths.map(path => `- ${path}`).join("\n")}`
        : command.text;
      const promptLower = mcpComparisonKey(command.text);
      const inlineKeys = new Set(inlineMcpHandles.map(mcpComparisonKey));
      const mcpHandles = this.#resolveMcpHandles(active.session.mcpAttachment).filter(handle => {
        const key = mcpComparisonKey(handle);
        if (!key || inlineKeys.has(key)) return false;
        return !handleMentionRegex(handle).test(command.text) && !promptLower.startsWith(`${key} `);
      });
      const normalizedModel = normalizeGeminiWebModelId(active.session.model);
      const normalizedThinking = active.session.mode === "chat"
        ? normalizeGeminiWebThinkingLevel(active.session.thinking)
        : "auto";
      const handle = this.#bridge.createTask({
        sessionUuid: active.session.sessionId.slice("gemini-web:".length),
        prompt,
        workspacePrefix,
        ...(effectiveChatUrl ? { chatUrl: effectiveChatUrl } : {}),
        model: normalizedModel,
        thinking: normalizedThinking,
        mode: active.session.mode,
        mcpHandles,
        inlineMcpHandles,
        refs,
        timeoutMs: this.#options.taskTimeoutMs ?? 300_000,
      });
      turn.taskId = handle.id;
      this.#taskSessions.set(handle.id, { active, runtimeId: active.session.runtimeId, turnId: turn.turnId });
      if (turn.interrupted || turn.settled || turn.settling) {
        this.#bridge.cancelTask(handle.id);
        this.#taskSessions.delete(handle.id);
        return;
      }
      const result = await handle.result;
      this.#taskSessions.delete(handle.id);
      if (turn.interrupted || turn.settled || turn.settling || active.turn !== turn) return;
      await this.#finishFromTask(active, turn, result);
    } catch (error) {
      if (turn.settled || active.turn !== turn) return;
      const message = error instanceof Error ? error.message : String(error);
      if (turn.settling) {
        this.#finishCommand(active, turn, "gemini_web_task_failed", message, "failure");
        return;
      }
      turn.settling = true;
      await this.#appendAssistant(active, `Gemini Web 请求失败：${message}`, "", true).catch(() => undefined);
      this.#finishCommand(active, turn, "gemini_web_task_failed", message, "failure");
    }
  }

  async #ensureExtensionOnline(targetUrl?: string): Promise<boolean> {
    if (this.#bridge.extensionHeartbeat) return true;
    if (this.#options.autoLaunchChrome === false) return false;
    if (this.#browserLaunchPromise) {
      await this.#browserLaunchPromise.catch(() => undefined);
    }
    if (!this.#bridge.extensionHeartbeat && Date.now() - this.#lastBrowserLaunchAt >= IN_FLIGHT_LAUNCH_SHARE_MS) {
      try { await this.openGeminiWebTab(undefined, targetUrl); } catch (error) { this.#log(`Gemini Web Chrome launch failed: ${error instanceof Error ? error.message : String(error)}`); }
    }
    if (this.#bridge.extensionHeartbeat) return true;
    const waitMs = this.#options.extensionWaitTimeoutMs ?? DEFAULT_EXTENSION_WAIT_TIMEOUT_MS;
    if (waitMs <= 0) return this.#bridge.extensionHeartbeat !== undefined;
    const until = Date.now() + waitMs;
    while (Date.now() < until && this.isReady()) {
      if (this.#bridge.extensionHeartbeat) return true;
      await new Promise(resolveDelay => setTimeout(resolveDelay, Math.min(50, Math.max(1, until - Date.now()))));
    }
    return this.#bridge.extensionHeartbeat !== undefined;
  }

  async #stageAttachments(paths: readonly string[]): Promise<Array<{ idx: number; name: string; mime: string; bytes: Uint8Array }>> {
    const refs: Array<{ idx: number; name: string; mime: string; bytes: Uint8Array }> = [];
    for (const path of paths) {
      const mime = imageMime(path);
      if (!mime) continue;
      if (!isAbsolute(path)) throw new Error("Attachment path must be absolute");
      const info = await stat(path);
      if (!info.isFile() || info.size > 50 * 1024 * 1024) throw new Error(`Attachment is unavailable or too large: ${path}`);
      refs.push({ idx: refs.length, name: path.split(/[\\/]/u).at(-1) || "reference", mime, bytes: await readFile(path) });
    }
    return refs;
  }

  #onProgress(progress: GeminiWebBridgeProgress): GeminiWebBridgeProgressControl | void {
    const owner = this.#taskSessions.get(progress.taskId);
    const active = owner?.active;
    if (!owner || !active || active.turn?.turnId !== owner.turnId || active.turn.settled || active.turn.settling) return;
    const turn = active.turn;
    turn.thinkingText = progress.thinkingText.slice(0, MAX_TURN_TEXT);
    turn.responseText = progress.responseText.slice(0, MAX_TURN_TEXT);
    if (progress.chatUrl && chatUrl(progress.chatUrl) && turn.pendingChatUrl !== progress.chatUrl && active.session.chatUrl !== progress.chatUrl) {
      void this.#bindChat(active, progress.chatUrl).catch(error => {
        if (turn.pendingChatUrl === progress.chatUrl) turn.pendingChatUrl = undefined;
        this.#log(`Gemini chat binding failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    this.#syncTurnInteraction(active, turn, progress.interaction, progress.approvedMcp);
    if (this.#isActiveView(active)) {
      const { complete, tools } = this.#liveRunningTools(active);
      const content = this.#liveAssistantContent(turn.thinkingText, turn.responseText);
      active.source.replaceLive({
        complete,
        turn: { turnId: turn.turnId, startedAt: turn.startedAt },
        messages: [{
          message: { messageId: turn.assistantMessageId, role: "assistant", content, timestamp: turn.startedAt },
          finished: false,
          contentComplete: true,
        }],
        tools,
      });
    }
    return {
      mcpBusy: this.#isTurnMcpBusy(turn, progress.responseText),
      mode: active.session.mode,
    };
  }

  #currentBrowserAccount(): string | undefined {
    return normalizeGeminiAccount(this.#bridge.extensionHeartbeat?.account);
  }

  #hasOpenTabForChatUrl(targetUrl: string): boolean {
    const activeUrls = this.#bridge.extensionHeartbeat?.activeChatUrls ?? [];
    if (activeUrls.length === 0) return false;
    const cleanTarget = targetUrl.split("#")[0] ?? "";
    const targetSlot = accountSlotFromUrl(cleanTarget);
    for (const raw of activeUrls) {
      const clean = raw.split("#")[0] ?? "";
      if (clean === cleanTarget) return true;
      if (targetSlot && accountSlotFromUrl(clean) === targetSlot) return true;
    }
    return false;
  }

  async #bindChat(active: ActiveSession, value: string, account?: string): Promise<void> {
    if (!chatUrl(value)) return;
    const effectiveAccount = normalizeGeminiAccount(account) ?? this.#currentBrowserAccount();
    const alreadySame = active.session.chatUrl === value &&
      (!effectiveAccount || active.session.account === effectiveAccount) &&
      !active.session.pendingHandoff;
    if (alreadySame) return;
    if (active.turn?.pendingChatUrl === value && active.session.chatUrl === value) return;
    if (active.turn) active.turn.pendingChatUrl = value;
    let bound: GeminiWebSession;
    try { bound = await this.#store.bindChat(active.session.sessionId, value, active.session.mode, effectiveAccount); }
    catch (error) {
      if (active.turn?.pendingChatUrl === value) active.turn.pendingChatUrl = undefined;
      throw error;
    }
    active.session.chatUrl = bound.chatUrl;
    active.session.geminiChatId = bound.geminiChatId;
    active.session.boundChatMode = bound.boundChatMode;
    active.session.account = bound.account;
    active.session.pendingHandoff = bound.pendingHandoff;
    active.session.modifiedAt = bound.modifiedAt;
    if (this.#pendingWebNewSessionId === active.session.sessionId) {
      this.#pendingWebNewSessionId = undefined;
    }
    if (active.turn?.pendingChatUrl === value) active.turn.pendingChatUrl = undefined;
    this.onCatalogChange?.();
  }

  async #finishFromTask(active: ActiveSession, turn: Turn, result: GeminiWebBridgeTaskResult): Promise<void> {
    if (active.turn !== turn || turn.settled || turn.settling) return;
    turn.settling = true;
    turn.responseText = result.text.slice(0, MAX_TURN_TEXT);
    turn.thinkingText = result.thinkingText.slice(0, MAX_TURN_TEXT);
    if (result.chatUrl && chatUrl(result.chatUrl)) {
      try { await this.#bindChat(active, result.chatUrl, result.account); }
      catch (error) {
        this.#log(`Gemini chat binding rejected without changing the other owner's history: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (turn.workspacePromptCwdCandidate && (result.status === "completed" || Boolean(active.session.chatUrl))) {
      active.session.workspacePromptCwd = turn.workspacePromptCwdCandidate;
    }
    if (result.status !== "completed") {
      const status = result.status === "cancelled" ? "cancelled" : result.status === "blocked" ? "blocked" : "failed";
      const message = status === "cancelled"
        ? (result.errorMessage || "用户已停止生成")
        : describeGeminiWebError(result.errorCode, result.errorMessage);
      const safePartialText = sanitizeNonConfirmationResponse(turn.responseText);
      await this.#appendAssistant(active, safePartialText || `Gemini Web 请求${status === "cancelled" ? "已取消" : "失败"}：${message}`, turn.thinkingText, status !== "cancelled");
      this.#finishCommand(active, turn, result.errorCode || `gemini_web_${status}`, message, status === "cancelled" ? "cancelled" : "failure");
      return;
    }
    let assistantText = turn.responseText;
    const artifactContent: RemoteContent[] = [];
    for (const artifact of result.artifacts) {
      const info = `\n\nGenerated ${artifact.kind}: ${artifact.name} (${artifact.size} bytes, sha256 ${artifact.sha256})`;
      assistantText += info;
      artifactContent.push({
        type: "artifact",
        artifact: {
          artifactId: randomUUID(),
          fileName: artifact.name,
          mimeType: artifact.mime,
          size: artifact.size,
          sha256: artifact.sha256,
          path: artifact.path,
        },
      });
    }
    await this.#appendAssistant(active, assistantText, turn.thinkingText, false, artifactContent);
    this.#finishCommand(active, turn, undefined, undefined, "success");
  }

  async #appendAssistant(active: ActiveSession, assistantText: string, thinkingText: string, isError = false, extra: RemoteContent[] = []): Promise<void> {
    const turn = active.turn;
    const messageId = turn?.assistantMessageId ?? `gemini:${randomUUID()}`;
    const contents: RemoteContent[] = [];
    if (thinkingText) contents.push({ type: "thinking", text: thinkingText });
    if (assistantText) contents.push({ type: "text", text: assistantText });
    contents.push(...extra);
    const message: ChatMessage = {
      messageId,
      role: "assistant",
      content: contents,
      timestamp: Date.now(),
      ...(isError ? { isError: true } : {}),
    };
    let createdEntryId = "";
    const stored = await this.#store.update(active.session.sessionId, current => {
      if (active.session.workspacePromptCwd !== undefined) {
        current.workspacePromptCwd = active.session.workspacePromptCwd;
      }
      createdEntryId = randomUUID();
      current.entries.push({
        entryId: createdEntryId,
        parentId: current.entries.at(-1)?.entryId ?? null,
        type: "message",
        timestamp: new Date(message.timestamp).toISOString(),
        data: { message },
      });
    });
    active.entries = [...stored.entries];
    active.session.entries = active.entries;
    active.session.modifiedAt = stored.modifiedAt;
    active.preparer.invalidate();
    if (this.#isActiveView(active)) {
      active.source.reconcile(active.entries, active.entries.at(-1)?.entryId ?? null, [{ messageId, entryId: createdEntryId }]);
      active.source.flushPending();
    }
    this.onCatalogChange?.();
  }

  #finishCommand(active: ActiveSession, turn: Turn, errorCode?: string, errorMessage?: string, status: "success" | "failure" | "cancelled" = "success"): void {
    if (turn.settled) return;
    clearTimeout(turn.passiveWatchdog);
    turn.passiveWatchdog = undefined;
    this.#clearTurnInteraction(active, turn, "cancelled");
    turn.settled = true;
    turn.settling = false;
    if (turn.taskId) this.#taskSessions.delete(turn.taskId);
    for (const [callId, projection] of this.#toolCalls) {
      if (projection.session === active && projection.turnId === turn.turnId) {
        this.#toolCalls.delete(callId);
      }
    }
    if (this.#isActiveView(active)) {
      active.source.transaction(() => {
        active.source.observe({
          type: "turn.finished",
          turnId: turn.turnId,
          startedAt: turn.startedAt,
          durationMs: Math.max(0, Date.now() - turn.startedAt),
          outcome: status === "success" ? "completed" : status === "cancelled" ? "cancelled" : "failed",
          messageId: turn.assistantMessageId,
        });
        active.source.replaceLive({ complete: true, turn: null, messages: [], tools: [] });
      });
      active.source.flushPending();
    }
    if (active.turn === turn) {
      active.toolSummaries.clear();
      active.turn = undefined;
    }
    if (this.#detachedRunning.get(active.session.runtimeId) === active && !this.#isSessionBusy(active)) {
      this.#detachedRunning.delete(active.session.runtimeId);
    }
    this.#emit(active, { type: "runtime.status", status: this.#isSessionBusy(active) ? "running" : "idle" });
    this.#notifyMetadataChange(active);
    if (!turn.isPassive) {
      this.#emit(active, { type: "command.result", commandId: turn.commandId, ok: status === "success", status,
        ...(errorCode ? { error: errorCode } : {}), ...(errorMessage ? { result: { message: errorMessage } } : {}) });
    }
    this.#drainNextFollowUp(active);
  }

  #settleTurn(active: ActiveSession, turn: Turn, status: "cancelled" | "failure", reason: string): Promise<void> {
    if (turn.settled) return Promise.resolve();
    if (turn.settling) return turn.settlePromise ?? Promise.resolve();
    turn.settling = true;
    const safeResponseText = sanitizeNonConfirmationResponse(turn.responseText);
    const text = safeResponseText || (status === "cancelled" ? (reason || "已停止生成") : `Gemini Web 请求失败：${reason}`);
    const promise = this.#appendAssistant(active, text, turn.thinkingText, status === "failure").catch(error => {
      this.#log(`Gemini Web cancellation message persistence failed: ${error instanceof Error ? error.message : String(error)}`);
    }).finally(() => {
      this.#finishCommand(active, turn, status === "cancelled" ? "cancelled" : "gemini_web_task_failed", reason, status);
    });
    turn.settlePromise = promise;
    return promise;
  }

  #onPassiveTurn(turn: GeminiWebPassiveTurn): Promise<GeminiWebPassiveTurnControl | void> {
    const run = this.#passiveChain.then(() => this.#processPassiveTurn(turn));
    const guarded = run.catch(error => {
      this.#log(`Gemini Web passive turn handling failed: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    });
    this.#passiveChain = guarded.then(() => undefined);
    return guarded;
  }

  #rememberCompletedPassiveKey(turnKey: string | undefined): void {
    if (!turnKey) return;
    this.#recentCompletedPassiveKeys.add(turnKey);
    if (this.#recentCompletedPassiveKeys.size > 128) {
      const oldest = this.#recentCompletedPassiveKeys.values().next().value;
      if (oldest) this.#recentCompletedPassiveKeys.delete(oldest);
    }
  }

  #pruneStaleInFlightTools(turn: Turn, now = Date.now()): void {
    for (const [callId, startedAt] of turn.inFlightToolCalls) {
      if (now - startedAt > MAX_IN_FLIGHT_MCP_TOOL_MS) {
        turn.inFlightToolCalls.delete(callId);
      }
    }
  }

  #isTurnMcpBusy(turn: Turn, candidateResponseText: string): boolean {
    const now = Date.now();
    this.#pruneStaleInFlightTools(turn, now);
    if (turn.inFlightToolCalls.size > 0) return true;
    if (turn.lastToolFinishedAt <= 0) return false;
    const graceMs = this.#options.mcpPostToolGraceMs ?? DEFAULT_MCP_POST_TOOL_GRACE_MS;
    if (now - turn.lastToolFinishedAt >= graceMs) return false;
    return candidateResponseText.trim() === turn.responseTextAtLastTool;
  }

  #noteTurnMcpActivity(active: ActiveSession, callId: string, phase: "start" | "finish"): void {
    const turn = active.turn;
    if (!turn || turn.settled) return;
    const now = Date.now();
    this.#pruneStaleInFlightTools(turn, now);
    turn.lastToolActivityAt = now;
    if (phase === "start") {
      turn.inFlightToolCalls.set(callId, now);
      turn.responseTextAtLastTool = turn.responseText.trim();
    } else {
      turn.inFlightToolCalls.delete(callId);
      turn.lastToolFinishedAt = now;
      turn.responseTextAtLastTool = turn.responseText.trim();
    }
    if (turn.taskId) {
      this.#bridge.touchTask(turn.taskId);
    }
    if (turn.isPassive && !turn.settling) {
      this.#armPassiveWatchdog(active, turn);
    }
  }

  #armPassiveWatchdog(active: ActiveSession, turn: Turn): void {
    clearTimeout(turn.passiveWatchdog);
    if (turn.pendingInteraction) {
      turn.passiveWatchdog = undefined;
      return;
    }
    const watchdogMs = this.#options.passiveWatchdogMs ?? DEFAULT_PASSIVE_WATCHDOG_MS;
    turn.passiveWatchdog = setTimeout(() => {
      if (active.turn !== turn || turn.settled || turn.settling || turn.pendingInteraction) return;
      const now = Date.now();
      this.#pruneStaleInFlightTools(turn, now);
      if (turn.inFlightToolCalls.size > 0 || (turn.lastToolActivityAt > 0 && now - turn.lastToolActivityAt < watchdogMs)) {
        this.#armPassiveWatchdog(active, turn);
        return;
      }
      void this.#settleTurn(active, turn, "cancelled", "网页端生成已停止或中断");
    }, watchdogMs);
    turn.passiveWatchdog.unref();
  }

  #cleanPassiveUserText(rawUserText: string, mcpAttachment: string): string {
    let cleaned = rawUserText
      .replace(/^(?:你说|You said)\s+/iu, "")
      .replace(/\s*\[Orbis Workspace:[^\]]*\]\s*/giu, " ")
      .trim();
    const candidateHandles = this.#knownMcpHandles(mcpAttachment);
    let stripped = true;
    while (stripped && cleaned) {
      stripped = false;
      for (const handle of candidateHandles) {
        const escaped = escapeRegex(handle).replace(/\s+/gu, "[\\s·•\\-_]+");
        const prefixRe = new RegExp(`^@?${escaped}\\s+`, "iu");
        if (prefixRe.test(cleaned)) {
          cleaned = cleaned.replace(prefixRe, "").trim();
          stripped = true;
        }
      }
      if (/^\[Orbis Workspace:[^\]]*\]\s*/iu.test(cleaned)) {
        cleaned = cleaned.replace(/^\[Orbis Workspace:[^\]]*\]\s*/iu, "").trim();
        stripped = true;
      }
    }
    return cleaned;
  }

  async #resolveOrBindSessionForPassiveTurn(turn: GeminiWebPassiveTurn): Promise<GeminiWebSession | undefined> {
    const cleanUrl = turn.chatUrl.trim().split("#")[0] ?? "";
    if (!cleanUrl || !GEMINI_BOUND_URL_RE.test(cleanUrl)) return undefined;
    const found = await this.#store.findByChatUrl(cleanUrl, this.#activeAgentSessionId);
    if (found) return found;
    if (await this.#store.hasArchivedOwner(cleanUrl)) return undefined;
    if (turn.liveObserved !== true || turn.phase === "cancelled") return undefined;

    const effectiveAccount = normalizeGeminiAccount(turn.account) ?? this.#currentBrowserAccount();
    if (this.#pendingWebNewSessionId) {
      const pending = await this.#store.get(this.#pendingWebNewSessionId);
      if (pending && !pending.archived && !pending.chatUrl) {
        const bound = await this.#store.bindChat(pending.sessionId, cleanUrl, turn.mode ?? pending.mode, effectiveAccount);
        this.#pendingWebNewSessionId = undefined;
        const activePending = this.#active.get(bound.runtimeId);
        if (activePending) {
          activePending.session.chatUrl = bound.chatUrl;
          activePending.session.geminiChatId = bound.geminiChatId;
          activePending.session.boundChatMode = bound.boundChatMode;
          activePending.session.account = bound.account;
          activePending.session.pendingHandoff = bound.pendingHandoff;
          activePending.session.modifiedAt = bound.modifiedAt;
        }
        this.onCatalogChange?.();
        return bound;
      }
    }

    const wantedCwdNorm = turn.cwd && isAbsolute(turn.cwd) ? normalizePathForCompare(turn.cwd) : "";
    const unboundActives = [...this.#active.values()].filter(
      item => !item.session.chatUrl && !item.session.archived && item.entries.length === 0 && !this.#isSessionBusy(item),
    );
    const matchedActive = (wantedCwdNorm
      ? unboundActives.find(item => normalizePathForCompare(item.session.cwd) === wantedCwdNorm)
      : undefined) ?? unboundActives[0];
    if (matchedActive) {
      const bound = await this.#store.bindChat(matchedActive.session.sessionId, cleanUrl, turn.mode ?? matchedActive.session.mode, effectiveAccount);
      matchedActive.session.chatUrl = bound.chatUrl;
      matchedActive.session.geminiChatId = bound.geminiChatId;
      matchedActive.session.boundChatMode = bound.boundChatMode;
      matchedActive.session.account = bound.account;
      matchedActive.session.pendingHandoff = bound.pendingHandoff;
      matchedActive.session.modifiedAt = bound.modifiedAt;
      this.onCatalogChange?.();
      return matchedActive.session;
    }

    let targetCwd: string | undefined;
    if (turn.cwd && isAbsolute(turn.cwd) && turn.cwd.length <= 4096) {
      try {
        const resolved = resolve(turn.cwd);
        if ((await stat(resolved)).isDirectory()) targetCwd = resolved;
      } catch {
        // Fall back to recent workspace or home directory
      }
    }
    if (!targetCwd) {
      const recent = await this.#store.recentWorkspaces(1);
      targetCwd = recent[0] ?? resolve(homedir());
    }
    const models = this.#availableModels();
    const resolvedModel = turn.model
      ? (this.#findModelChoice(models, turn.model)?.value ?? normalizeGeminiWebModelId(turn.model))
      : this.#defaultModelId(models);
    const created = await this.#store.create(targetCwd, {
      model: resolvedModel,
      mode: turn.mode ?? "task",
      mcpAttachment: "current",
    });
    const bound = await this.#store.bindChat(created.sessionId, cleanUrl, turn.mode ?? created.mode, effectiveAccount);
    if (bound.mode === "task") {
      this.#activeAgentSessionId = bound.sessionId;
    }
    this.onCatalogChange?.();
    return bound;
  }

  async #processPassiveTurn(turn: GeminiWebPassiveTurn): Promise<GeminiWebPassiveTurnControl | void> {
    if (!this.isReady()) return;
    if (turn.model && turn.modelLabel) {
      this.#liveModelLabels.set(normalizeGeminiWebModelId(turn.model), turn.modelLabel);
    }
    const persisted = await this.#resolveOrBindSessionForPassiveTurn(turn);
    if (!persisted) return;

    if (turn.model) {
      const nextModel = normalizeGeminiWebModelId(turn.model);
      if (nextModel && persisted.model !== nextModel) {
        const updated = await this.#store.update(persisted.sessionId, s => { s.model = nextModel; });
        persisted.model = updated.model;
        persisted.modifiedAt = updated.modifiedAt;
        const activeForModel = this.#active.get(persisted.runtimeId);
        if (activeForModel) {
          activeForModel.session.model = updated.model;
          activeForModel.session.modifiedAt = updated.modifiedAt;
        }
      }
    }

    const cleanedUserText = this.#cleanPassiveUserText(turn.userText, persisted.mcpAttachment);
    if (!cleanedUserText) return;
    const phase: "progress" | "completed" | "cancelled" =
      turn.phase === "progress" || turn.phase === "cancelled" ? turn.phase : "completed";
    const passiveKey = turn.turnKey || `${turn.chatUrl}\u0000${cleanedUserText}`;
    if (turn.turnKey && this.#recentCompletedPassiveKeys.has(turn.turnKey)) return;

    const active = this.#active.get(persisted.runtimeId);
    const detached = this.#detachedRunning.get(persisted.runtimeId);
    if ((active?.turn && !active.turn.settled && !active.turn.isPassive) || (detached?.turn && !detached.turn.settled && !detached.turn.isPassive)) {
      return;
    }

    if (phase === "progress") {
      if ((!active || !this.#isActiveView(active)) && detached?.turn?.isPassive && !detached.turn.settled && !detached.turn.settling) {
        const detachedTurn = detached.turn;
        if (detachedTurn.passiveKey === passiveKey) {
          detachedTurn.thinkingText = turn.thinkingText.slice(0, MAX_TURN_TEXT);
          detachedTurn.responseText = turn.responseText.slice(0, MAX_TURN_TEXT);
          this.#syncTurnInteraction(detached, detachedTurn, turn.interaction, turn.approvedMcp);
          if (!detachedTurn.pendingInteraction) {
            this.#armPassiveWatchdog(detached, detachedTurn);
          }
          return {
            mcpBusy: this.#isTurnMcpBusy(detachedTurn, turn.responseText),
            mode: detached.session.mode,
          };
        }
      }
      if (!active || !this.#isActiveView(active)) return;
      if (active.turn && active.turn.isPassive && !active.turn.settled && active.turn.passiveKey !== passiveKey) {
        await this.#settleTurn(active, active.turn, "cancelled", "网页端已切换到新一轮生成");
      }
      if (!active.turn) {
        const now = Date.now();
        const tailEntry = active.entries.at(-1);
        const tailUserMsg = tailEntry && object(tailEntry.data.message) && tailEntry.data.message.role === "user"
          ? tailEntry.data.message
          : undefined;
        const reuseTrailingUser = Boolean(
          tailEntry &&
          tailUserMsg &&
          entryRoleText(tailEntry, "user") === cleanedUserText &&
          typeof tailUserMsg.messageId === "string" &&
          tailUserMsg.messageId.length > 0,
        );
        const userMessageId = reuseTrailingUser ? String(tailUserMsg!.messageId) : randomUUID();
        const passiveTurn: Turn = {
          turnId: randomUUID(),
          commandId: `passive:${randomUUID()}`,
          userMessageId,
          assistantMessageId: `gemini-live:${randomUUID()}`,
          startedAt: now,
          isPassive: true,
          passiveKey,
          responseText: turn.responseText.slice(0, MAX_TURN_TEXT),
          thinkingText: turn.thinkingText.slice(0, MAX_TURN_TEXT),
          settled: false,
          settling: false,
          inlineMcpHandles: this.#extractInlineMcpHandles(turn.userText, active.session.mcpAttachment),
          inFlightToolCalls: new Map(),
          lastToolActivityAt: 0,
          lastToolFinishedAt: 0,
          responseTextAtLastTool: "",
        };
        active.turn = passiveTurn;
        active.toolSummaries.clear();
        if (!turn.interaction) {
          this.#armPassiveWatchdog(active, passiveTurn);
        }
        if (!reuseTrailingUser) {
          const userMessage: ChatMessage = {
            messageId: userMessageId,
            role: "user",
            content: [{ type: "text", text: cleanedUserText }],
            timestamp: now,
          };
          await this.#store.addMessage(active.session.sessionId, userMessage);
          const reloaded = await this.#store.get(active.session.sessionId);
          if (!reloaded || active.turn !== passiveTurn || passiveTurn.settled) return;
          active.entries = [...reloaded.entries];
          active.session.entries = active.entries;
          active.session.modifiedAt = reloaded.modifiedAt;
          active.preparer.invalidate();
        }
        const content = this.#liveAssistantContent(passiveTurn.thinkingText, passiveTurn.responseText);
        active.source.transaction(() => {
          active.source.reconcile(active.entries, active.entries.at(-1)?.entryId ?? null);
          active.source.observe({ type: "turn.started", turnId: passiveTurn.turnId, startedAt: passiveTurn.startedAt });
          active.source.observe({
            type: "message.started",
            message: { messageId: passiveTurn.assistantMessageId, role: "assistant", content, timestamp: passiveTurn.startedAt },
          });
          active.source.replaceLive({
            complete: true,
            turn: { turnId: passiveTurn.turnId, startedAt: passiveTurn.startedAt },
            messages: [{
              message: { messageId: passiveTurn.assistantMessageId, role: "assistant", content, timestamp: passiveTurn.startedAt },
              finished: false,
              contentComplete: true,
            }],
            tools: [],
          });
        });
        active.source.flushPending();
        this.onCatalogChange?.();
        this.#emit(active, { type: "runtime.status", status: "running" });
        this.#notifyMetadataChange(active);
        this.#syncTurnInteraction(active, passiveTurn, turn.interaction, turn.approvedMcp);
        return {
          mcpBusy: this.#isTurnMcpBusy(passiveTurn, turn.responseText),
          mode: active.session.mode,
        };
      }
      if (active.turn.isPassive && !active.turn.settled && !active.turn.settling) {
        const passiveTurn = active.turn;
        passiveTurn.thinkingText = turn.thinkingText.slice(0, MAX_TURN_TEXT);
        passiveTurn.responseText = turn.responseText.slice(0, MAX_TURN_TEXT);
        this.#syncTurnInteraction(active, passiveTurn, turn.interaction, turn.approvedMcp);
        if (!passiveTurn.pendingInteraction) {
          this.#armPassiveWatchdog(active, passiveTurn);
        }
        const { complete, tools } = this.#liveRunningTools(active);
        const content = this.#liveAssistantContent(passiveTurn.thinkingText, passiveTurn.responseText);
        active.source.replaceLive({
          complete,
          turn: { turnId: passiveTurn.turnId, startedAt: passiveTurn.startedAt },
          messages: [{
            message: { messageId: passiveTurn.assistantMessageId, role: "assistant", content, timestamp: passiveTurn.startedAt },
            finished: false,
            contentComplete: true,
          }],
          tools,
        });
        return {
          mcpBusy: this.#isTurnMcpBusy(passiveTurn, turn.responseText),
          mode: active.session.mode,
        };
      }
      return;
    }

    if (phase === "cancelled") {
      const livePassiveOwner = (active?.turn?.isPassive && !active.turn.settled)
        ? active
        : (detached?.turn?.isPassive && !detached.turn.settled ? detached : undefined);
      if (livePassiveOwner?.turn && !livePassiveOwner.turn.settling) {
        const passiveTurn = livePassiveOwner.turn;
        if (!turn.turnKey || !passiveTurn.passiveKey || passiveTurn.passiveKey === passiveKey) {
          const safeCancelResponse = sanitizeNonConfirmationResponse(turn.responseText);
          if (this.#isTurnMcpBusy(passiveTurn, safeCancelResponse)) {
            this.#armPassiveWatchdog(livePassiveOwner, passiveTurn);
            return {
              deferCompletion: true,
              mcpBusy: true,
              mode: livePassiveOwner.session.mode,
            };
          }
          const cleanedCancelText = safeCancelResponse.trim();
          passiveTurn.responseText = cleanedCancelText
            ? cleanedCancelText.slice(0, MAX_TURN_TEXT)
            : sanitizeNonConfirmationResponse(passiveTurn.responseText);
          if (turn.thinkingText) {
            passiveTurn.thinkingText = turn.thinkingText.slice(0, MAX_TURN_TEXT);
          }
          this.#rememberCompletedPassiveKey(turn.turnKey);
          await this.#settleTurn(
            livePassiveOwner,
            passiveTurn,
            "cancelled",
            turn.cancelReason?.trim() || "网页端已停止生成",
          );
          if (this.#isActiveView(livePassiveOwner)) {
            this.announce(livePassiveOwner.session.runtimeId);
          }
        }
      }
      return;
    }

    const cleanedResponseText = sanitizeNonConfirmationResponse(turn.responseText).trim();
    if (!cleanedResponseText) return;

    const livePassiveOwner = (active?.turn?.isPassive && !active.turn.settled)
      ? active
      : (detached?.turn?.isPassive && !detached.turn.settled ? detached : undefined);
    if (livePassiveOwner?.turn) {
      const passiveTurn = livePassiveOwner.turn;
      if (!passiveTurn.settling) {
        if (this.#isTurnMcpBusy(passiveTurn, cleanedResponseText)) {
          this.#armPassiveWatchdog(livePassiveOwner, passiveTurn);
          passiveTurn.thinkingText = turn.thinkingText.slice(0, MAX_TURN_TEXT);
          passiveTurn.responseText = cleanedResponseText.slice(0, MAX_TURN_TEXT);
          if (this.#isActiveView(livePassiveOwner)) {
            const { complete, tools } = this.#liveRunningTools(livePassiveOwner);
            const content = this.#liveAssistantContent(passiveTurn.thinkingText, passiveTurn.responseText);
            livePassiveOwner.source.replaceLive({
              complete,
              turn: { turnId: passiveTurn.turnId, startedAt: passiveTurn.startedAt },
              messages: [{
                message: { messageId: passiveTurn.assistantMessageId, role: "assistant", content, timestamp: passiveTurn.startedAt },
                finished: false,
                contentComplete: true,
              }],
              tools,
            });
          }
          return {
            deferCompletion: true,
            mcpBusy: true,
            mode: livePassiveOwner.session.mode,
          };
        }
        clearTimeout(passiveTurn.passiveWatchdog);
        passiveTurn.passiveWatchdog = undefined;
        passiveTurn.settling = true;
        passiveTurn.responseText = cleanedResponseText.slice(0, MAX_TURN_TEXT);
        passiveTurn.thinkingText = turn.thinkingText.slice(0, MAX_TURN_TEXT);
        this.#rememberCompletedPassiveKey(turn.turnKey);
        await this.#appendAssistant(livePassiveOwner, passiveTurn.responseText, passiveTurn.thinkingText, false);
        this.#finishCommand(livePassiveOwner, passiveTurn, undefined, undefined, "success");
        if (this.#isActiveView(livePassiveOwner)) {
          this.announce(livePassiveOwner.session.runtimeId);
        }
      }
      return;
    }

    const currentEntries = active ? active.entries : persisted.entries;
    const lastAssistantText = lastAssistantEntryText(currentEntries);
    const lastUserText = lastUserEntryText(currentEntries);
    if (turn.liveObserved !== true) {
      if (hasMatchingHistoricalTurn(currentEntries, cleanedUserText, cleanedResponseText)) return;
    } else if (lastAssistantText === cleanedResponseText && (!turn.turnKey || lastUserText === cleanedUserText)) {
      return;
    }
    this.#rememberCompletedPassiveKey(turn.turnKey);

    const now = Date.now();
    const tailEntry = currentEntries.at(-1);
    const hasUnansweredMatchingUserTail = Boolean(
      tailEntry && entryRoleText(tailEntry, "user") === cleanedUserText,
    );
    const userMessage: ChatMessage = { messageId: randomUUID(), role: "user", content: [{ type: "text", text: cleanedUserText }], timestamp: now };
    const assistantContent: RemoteContent[] = [];
    if (turn.thinkingText) assistantContent.push({ type: "thinking", text: turn.thinkingText });
    assistantContent.push({ type: "text", text: cleanedResponseText });
    const assistantMessage: ChatMessage = { messageId: randomUUID(), role: "assistant", content: assistantContent, timestamp: now };
    await this.#store.appendMessages(
      persisted.sessionId,
      hasUnansweredMatchingUserTail ? [assistantMessage] : [userMessage, assistantMessage],
    );
    this.onCatalogChange?.();
    if (!active || !this.#isActiveView(active)) return;
    const reloaded = await this.#store.get(active.session.sessionId);
    if (!reloaded) return;
    active.entries = [...reloaded.entries];
    active.session.entries = active.entries;
    active.session.modifiedAt = reloaded.modifiedAt;
    active.preparer.invalidate();
    active.source.reconcile(active.entries, active.entries.at(-1)?.entryId ?? null);
    active.source.flushPending();
    this.announce(active.session.runtimeId);
  }

  #turnAllowsLocalHostMcp(active: ActiveSession): boolean {
    const turn = active.turn;
    if (!turn || turn.settled) return false;
    const hostKey = mcpComparisonKey(this.#hostMcpHandle());
    if (!hostKey) return true;
    const resolvedKeys = this.#resolveMcpHandles(active.session.mcpAttachment).map(mcpComparisonKey);
    if (resolvedKeys.includes(hostKey)) return true;
    return turn.inlineMcpHandles.some(handle => mcpComparisonKey(handle) === hostKey);
  }

  #findInFlightToolOwner(callId: string): ActiveSession | undefined {
    for (const active of [...this.#active.values(), ...this.#detachedRunning.values()]) {
      if (active.turn && !active.turn.settled && active.turn.inFlightToolCalls.has(callId)) {
        return active;
      }
    }
    return undefined;
  }

  #soleRunningLocalMcpSession(): ActiveSession | undefined {
    const candidates = new Set<ActiveSession>();
    for (const active of [...this.#active.values(), ...this.#detachedRunning.values()]) {
      if (this.#turnAllowsLocalHostMcp(active)) {
        candidates.add(active);
      }
    }
    return candidates.size === 1 ? [...candidates][0] : undefined;
  }

  #extractToolEventPaths(args: Record<string, unknown>): string[] {
    const rawCandidates: unknown[] = [
      args.cwd,
      args.path,
      args.repoPath,
      args.repo_path,
      args.worktreePath,
      args.worktree_path,
    ];
    if (Array.isArray(args.workers)) {
      for (const worker of args.workers.slice(0, 4)) {
        if (object(worker)) {
          rawCandidates.push(worker.cwd, worker.repoPath);
        }
      }
    }
    if (Array.isArray(args.attachments)) {
      for (const att of args.attachments.slice(0, 2)) {
        rawCandidates.push(att);
      }
    }
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of rawCandidates) {
      if (typeof item !== "string") continue;
      const expanded = expandCandidatePath(item);
      if (!expanded) continue;
      const key = normalizePathForCompare(expanded);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(expanded);
    }
    return out;
  }

  #findSessionByApprovedMcpHint(
    candidates: readonly ActiveSession[],
    event: GeminiMcpToolCallEvent,
    candidatePaths: readonly string[],
  ): ActiveSession | undefined {
    const now = Date.now();
    for (let i = this.#recentApprovedMcpHints.length - 1; i >= 0; i--) {
      if (this.#recentApprovedMcpHints[i]!.expiresAt <= now) {
        this.#recentApprovedMcpHints.splice(i, 1);
      }
    }
    if (this.#recentApprovedMcpHints.length === 0) return undefined;

    const bySession = new Map<string, ActiveSession>();
    for (const active of candidates) {
      bySession.set(active.session.sessionId, active);
    }

    const matchedSessions = new Set<ActiveSession>();
    const matchedIndices: number[] = [];
    for (let i = this.#recentApprovedMcpHints.length - 1; i >= 0; i--) {
      const hint = this.#recentApprovedMcpHints[i]!;
      const active = bySession.get(hint.sessionId);
      if (!active) continue;
      const toolOk = !hint.toolName || toolNamesLikelyMatch(hint.toolName, event.toolName);
      if (!toolOk) continue;
      if (candidatePaths.length > 0 && hint.argumentSummary) {
        const pathMentioned = candidatePaths.some(p => isCandidatePathMentionedInSummary(hint.argumentSummary!, p));
        if (!pathMentioned) continue;
      }
      matchedSessions.add(active);
      matchedIndices.push(i);
    }
    if (matchedSessions.size !== 1) return undefined;
    if (matchedIndices[0] !== undefined) {
      this.#recentApprovedMcpHints.splice(matchedIndices[0], 1);
    }
    return [...matchedSessions][0];
  }

  #selectToolSession(event: GeminiMcpToolCallEvent): ActiveSession | undefined {
    const candidates = [...this.#active.values(), ...this.#detachedRunning.values()].filter(active => this.#turnAllowsLocalHostMcp(active));
    if (candidates.length === 0) return undefined;
    const candidatePaths = this.#extractToolEventPaths(event.args);
    if (candidatePaths.length > 0) {
      const directMatched = candidates.flatMap(active => {
        const inside = candidatePaths.some(p => isPathInsideWorkspace(active.session.cwd, p));
        if (!inside) return [];
        return [{ active, workspaceLength: normalizePathForCompare(active.session.cwd).length }];
      }).sort((left, right) => right.workspaceLength - left.workspaceLength);
      if (directMatched.length === 1 || (directMatched.length > 1 && directMatched[0]!.workspaceLength > directMatched[1]!.workspaceLength)) {
        return directMatched[0]!.active;
      }

      const candidateGitDirs = new Set(
        candidatePaths
          .map(p => resolveGitCommonDirSync(p, this.#gitCommonDirCache))
          .filter((d): d is string => d !== null),
      );
      if (candidateGitDirs.size > 0) {
        const gitMatched = candidates.filter(active => {
          const sessionGitDir = resolveGitCommonDirSync(active.session.cwd, this.#gitCommonDirCache);
          return sessionGitDir !== null && candidateGitDirs.has(sessionGitDir);
        });
        if (gitMatched.length === 1) {
          return gitMatched[0];
        }
      }

      const hintMatched = this.#findSessionByApprovedMcpHint(candidates, event, candidatePaths);
      if (hintMatched) return hintMatched;
      return undefined;
    }

    if (candidates.length > 1) {
      const hintMatched = this.#findSessionByApprovedMcpHint(candidates, event, []);
      if (hintMatched) return hintMatched;
    }
    return candidates.length === 1 ? candidates[0] : undefined;
  }

  #createToolProjection(active: ActiveSession, callId: string, event: GeminiMcpToolCallEvent): ToolProjection {
    const turn = active.turn!;
    const entryId = `gemini-tool-entry:${createHash("sha256").update(callId).digest("hex").slice(0, 48)}`;
    const agent: AgentKey = { hostId: this.#toolHostId, agentKind: this.kind, sessionId: active.session.sessionId };
    const toolCallId = callId.slice(0, 256);
    const argumentLocator: ToolContentLocator = { projectionVersion: 1, tool: { agent, toolCallId }, part: "arguments" };
    const outputLocator: ToolContentLocator = { projectionVersion: 1, tool: { agent, toolCallId }, part: "output" };
    const inputText = safeStringify(event.args);
    const summary = createToolSummary({
      tool: { agent, toolCallId },
      toolName: event.toolName.slice(0, 256) || "gemini_mcp_tool",
      phase: "started",
      turnId: turn.turnId,
      messageId: turn.assistantMessageId,
      entryId,
      order: active.toolOrder++,
      inputSummary: inputText,
      contents: [
        { part: "arguments", format: "json", availability: this.#toolStore ? "readable" : "unrecoverable", readCapability: this.#toolStore ? "range" : "none" },
        { part: "output", format: "text", availability: this.#toolStore ? "pending" : "unrecoverable", readCapability: this.#toolStore ? "range" : "none" },
      ],
    });
    return {
      callId, session: active, turnId: turn.turnId, messageId: turn.assistantMessageId, entryId, inputText,
      argumentLocator, outputLocator, ready: Promise.resolve(), summary,
    };
  }

  async #beginToolProjection(projection: ToolProjection, _event: GeminiMcpToolCallEvent): Promise<void> {
    const store = this.#toolStore;
    if (store) {
      const argStatus = await store.begin(projection.argumentLocator, "json");
      projection.argumentEpoch = argStatus.contentEpoch;
      await this.#appendToolContent(store, projection.argumentLocator, argStatus.contentEpoch, projection.inputText);
      await store.finish(projection.argumentLocator, argStatus.contentEpoch);
      const outputStatus = await store.begin(projection.outputLocator, "text");
      projection.outputEpoch = outputStatus.contentEpoch;
    }
    this.#toolOrderBySession.set(projection.session.session.sessionId, projection.session.toolOrder);
    if (projection.session.turn?.turnId === projection.turnId && !projection.session.turn.settled) {
      projection.session.toolSummaries.set(projection.callId, projection.summary);
      this.#emit(projection.session, { type: "tool.activity", summary: projection.summary });
      if (this.#isActiveView(projection.session)) {
        projection.session.source.observe({ type: "tool.activity", summary: projection.summary });
        this.#replaceLiveTools(projection.session);
      }
    }
  }

  async #finishToolProjection(projection: ToolProjection, event: GeminiMcpToolCallEvent): Promise<void> {
    const store = this.#toolStore;
    const fullText = event.fullText ?? event.preview ?? event.error ?? "";
    if (store && projection.outputEpoch) {
      await this.#appendToolContent(store, projection.outputLocator, projection.outputEpoch, fullText);
      await store.finish(projection.outputLocator, projection.outputEpoch);
    }
    const previous = projection.summary;
    const finished = createToolSummary({
      tool: previous.tool,
      toolName: previous.toolName,
      phase: "finished",
      isError: event.ok !== true,
      turnId: previous.turnId,
      messageId: previous.messageId,
      entryId: previous.entryId,
      order: previous.order,
      durationMs: Math.max(0, (event.completedAt ?? Date.now()) - event.startedAt),
      inputSummary: projection.inputText,
      ...(event.preview === undefined ? {} : { resultSummary: event.preview }),
      ...(event.error === undefined ? {} : { errorSummary: event.error }),
      contents: [
        { part: "arguments", format: "json", availability: projection.argumentEpoch && store ? "readable" : "unrecoverable", readCapability: projection.argumentEpoch && store ? "range" : "none" },
        { part: "output", format: "text", availability: projection.outputEpoch && store ? "readable" : "unrecoverable", readCapability: projection.outputEpoch && store ? "range" : "none" },
      ],
    });
    projection.summary = finished;
    this.#toolCalls.delete(projection.callId);
    projection.session.toolSummaries.delete(projection.callId);
    await this.#persistToolEntry(projection, event);
    this.#emit(projection.session, { type: "tool.activity", summary: finished });
    if (projection.session.turn?.turnId === projection.turnId && !projection.session.turn.settled) {
      this.#replaceLiveTools(projection.session);
    }
  }

  async #persistToolEntry(projection: ToolProjection, event: GeminiMcpToolCallEvent): Promise<void> {
    const active = projection.session;
    const message: ChatMessage = {
      messageId: projection.messageId,
      role: "tool",
      content: [],
      timestamp: event.completedAt ?? event.startedAt,
      toolCallId: projection.summary.tool.toolCallId,
      toolName: projection.summary.toolName,
      isError: projection.summary.isError,
      toolSummary: projection.summary,
    };
    const result = await this.#store.update(active.session.sessionId, session => {
      const index = session.entries.findIndex(entry => entry.entryId === projection.entryId);
      const entry = {
        entryId: projection.entryId,
        parentId: index >= 0 ? session.entries[index]!.parentId : session.entries.at(-1)?.entryId ?? null,
        type: "message",
        timestamp: new Date(message.timestamp).toISOString(),
        data: { message },
      } satisfies RemoteSessionEntry;
      if (index >= 0) session.entries[index] = entry;
      else session.entries.push(entry);
    });
    active.entries = [...result.entries];
    active.session.entries = active.entries;
    active.preparer.invalidate();
    if (this.#isActiveView(active)) {
      active.source.reconcile(active.entries, active.entries.at(-1)?.entryId ?? null);
    }
  }

  #liveAssistantContent(thinkingText: string, responseText: string): RemoteContent[] {
    const content: RemoteContent[] = [];
    if (thinkingText) {
      const responseJsonBytes = responseText ? Buffer.byteLength(JSON.stringify(responseText), "utf8") : 0;
      const thinkingJsonBudget =
        WIRE_LIVE_LIMIT_BYTES - LIVE_WIRE_ENVELOPE_RESERVE_BYTES - responseJsonBytes;
      if (thinkingJsonBudget >= MIN_LIVE_THINKING_BUDGET_BYTES) {
        const windowedThinking = sliceTailToJsonBudget(thinkingText, thinkingJsonBudget);
        if (windowedThinking) {
          content.push({ type: "thinking", text: windowedThinking });
        }
      }
    }
    if (responseText) content.push({ type: "text", text: responseText });
    return content;
  }

  #liveRunningTools(active: ActiveSession) {
    const running = [...active.toolSummaries.values()].filter(
      summary => summary.phase !== "finished" && summary.phase !== "cancelled",
    );
    return {
      complete: running.length <= 256,
      tools: running.slice(-256).map(summary => ({
        toolCallId: summary.tool.toolCallId,
        toolName: summary.toolName,
        state: "started" as const,
        summary,
        ...(summary.isError === undefined ? {} : { isError: summary.isError }),
      })),
    };
  }

  #replaceLiveTools(active: ActiveSession): void {
    if (!this.#isActiveView(active)) return;
    const current = active.source.snapshot().live;
    const { complete, tools } = this.#liveRunningTools(active);
    const turn = active.turn;
    const existingOrder = current.messages[0]?.order;
    const messages =
      turn && !turn.settled && current.messages.length > 0
        ? [{
          ...(existingOrder === undefined ? {} : { order: existingOrder }),
          message: {
            messageId: turn.assistantMessageId,
            role: "assistant" as const,
            content: this.#liveAssistantContent(turn.thinkingText, turn.responseText),
            timestamp: turn.startedAt,
          },
          finished: false,
          contentComplete: true,
        }]
        : current.messages;
    active.source.replaceLive({ ...current, complete, messages, tools });
  }

  async #appendToolContent(store: ToolContentStore, locator: ToolContentLocator, epoch: string, value: string): Promise<void> {
    for (let offset = 0; offset < value.length; ) {
      let end = Math.min(value.length, offset + 64 * 1024);
      if (end < value.length && value.charCodeAt(end - 1) >= 0xd800 && value.charCodeAt(end - 1) <= 0xdbff) end--;
      await store.append(locator, epoch, value.slice(offset, end));
      offset = end;
    }
  }

  async #readToolContent(owner: string, request: ToolContentReadRequest, signal?: AbortSignal): Promise<ToolContentPage> {
    const store = this.#toolStore;
    if (!store) throw new ToolContentReadError("content_unavailable");
    const agent = request.locator.tool.agent;
    if (agent.hostId !== this.#toolHostId || agent.agentKind !== this.kind || !this.#storeIdIsValid(agent.sessionId)) throw new ToolContentReadError("scope_mismatch");
    return store.read(owner, request, signal);
  }

  #sidebarSessionTitle(session: GeminiWebSession): string {
    const raw = (session.name?.trim() || metadataName(session))
      .replace(/\s*\[Orbis Workspace:[^\]]*\]\s*/giu, " ")
      .replace(/^(?:@Orbis[^\s\n]*\s+)+/iu, "")
      .replace(/[\r\n]+/gu, " ")
      .replace(/\s+/gu, " ")
      .trim();
    return (raw && raw !== "Gemini Web" ? raw : "新会话").slice(0, 96);
  }

  async #resolveBoundSessionForWebUrl(rawChatUrl: string): Promise<GeminiWebSession | undefined> {
    const cleaned = rawChatUrl.trim().split("#")[0] ?? "";
    if (cleaned && GEMINI_BOUND_URL_RE.test(cleaned)) {
      const found = await this.#store.findByChatUrl(cleaned, this.#activeAgentSessionId);
      if (found) return found;
      const chatId = geminiChatIdFromUrl(cleaned);
      if (isSharedGeminiAgentChatId(chatId) && this.#activeAgentSessionId) {
        const activeSession = await this.#store.get(this.#activeAgentSessionId);
        if (activeSession && !activeSession.archived) return activeSession;
      }
      const runningUnbound = [...this.#active.values(), ...this.#detachedRunning.values()].find(
        item => item.turn && !item.turn.settled && (!item.session.chatUrl || isSharedGeminiAgentChatId(item.session.geminiChatId)),
      );
      if (runningUnbound) return runningUnbound.session;
      return undefined;
    }
    if (this.#pendingWebNewSessionId) {
      const pending = await this.#store.get(this.#pendingWebNewSessionId);
      if (pending && !pending.archived && !pending.chatUrl) return pending;
    }
    const unboundActive = [...this.#active.values()].find(item => !item.session.chatUrl && !item.session.archived);
    return unboundActive?.session;
  }

  async #getWebContext(rawChatUrl: string, overrideBound?: GeminiWebSession): Promise<GeminiWebPageContextSnapshot> {
    const [storeWorkspaces, allSessions, knownChatIds, bound] = await Promise.all([
      this.#store.recentWorkspaces(20),
      this.#store.list(false),
      this.#store.knownChatIds(),
      overrideBound !== undefined ? Promise.resolve(overrideBound) : this.#resolveBoundSessionForWebUrl(rawChatUrl),
    ]);
    const seenChatIds = new Set<string>();
    const sidebarSessions: GeminiWebSidebarSessionItem[] = [];
    const usableWorkspaceSet = new Set<string>();
    const usableWorkspaces: string[] = [];
    const rememberWorkspace = (cwdPath: string) => {
      if (!cwdPath || !isAbsolute(cwdPath)) return;
      const resolved = resolve(cwdPath);
      const key = normalizePathForCompare(resolved);
      if (usableWorkspaceSet.has(key)) return;
      usableWorkspaceSet.add(key);
      usableWorkspaces.push(resolved);
    };
    if (bound?.cwd) rememberWorkspace(bound.cwd);
    for (const activeItem of this.#active.values()) {
      if (activeItem.session.cwd) rememberWorkspace(activeItem.session.cwd);
    }
    for (const session of allSessions) {
      const isCurrentOrActive =
        session.sessionId === bound?.sessionId ||
        this.#active.has(session.runtimeId) ||
        this.#detachedRunning.has(session.runtimeId) ||
        session.sessionId === this.#pendingWebNewSessionId;
      const usable = isCurrentOrActive || hasUsableSessionContent(session);
      if (!usable) continue;
      rememberWorkspace(session.cwd);
      const chatId = session.geminiChatId ?? "";
      if (chatId && !isSharedGeminiAgentChatId(chatId)) {
        if (seenChatIds.has(chatId)) continue;
        seenChatIds.add(chatId);
      }
      sidebarSessions.push({
        sessionId: session.sessionId,
        title: this.#sidebarSessionTitle(session),
        cwd: session.cwd,
        chatUrl: session.chatUrl ?? "",
        geminiChatId: chatId,
        mode: session.mode,
        modifiedAt: session.modifiedAt,
        ...(session.account ? { account: session.account } : {}),
      });
      if (sidebarSessions.length >= 100) break;
    }
    const recentWorkspaces = usableWorkspaces.length > 0 ? usableWorkspaces.slice(0, 12) : storeWorkspaces.slice(0, 12);
    const isAgentPage = /^\/(?:u\/\d+\/)?agent(?:\/|$)/iu.test((() => {
      try { return new URL(rawChatUrl).pathname; } catch { return ""; }
    })());
    const defaultCwd = bound?.cwd ?? recentWorkspaces[0] ?? resolve(homedir());
    const mode: GeminiWebMode = bound ? bound.mode : (isAgentPage ? "task" : "chat");
    const mcpAttachment = bound ? (this.#normalizeMcpSetting(bound.mcpAttachment) ?? "current") : "current";
    const boundEntries = bound ? (this.#active.get(bound.runtimeId)?.entries ?? bound.entries) : undefined;
    const includeTailHistory = Boolean(bound && boundEntries && !isSharedGeminiAgentChatId(bound.geminiChatId));
    const currentAccount = this.#currentBrowserAccount();
    return {
      boundSessionId: bound?.sessionId ?? null,
      cwd: bound?.cwd ?? "",
      mode,
      model: normalizeGeminiWebModelId(bound?.model ?? this.#defaultModelId(this.#availableModels())),
      thinking: mode === "chat" ? normalizeGeminiWebThinkingLevel(bound?.thinking) : "auto",
      mcpAttachment,
      resolvedMcps: this.#resolveMcpHandles(mcpAttachment),
      availableMcps: this.#allKnownCustomMcps(),
      recentWorkspaces,
      defaultCwd,
      sidebarSessions,
      knownChatIds,
      expectedExtensionVersion: GEMINI_WEB_EXTENSION_VERSION,
      ...(currentAccount ? { currentAccount } : {}),
      ...(bound?.pendingHandoff ? { pendingHandoff: true } : {}),
      ...(includeTailHistory ? {
        lastUserText: lastUserEntryText(boundEntries!) ?? "",
        lastAssistantText: lastAssistantEntryText(boundEntries!) ?? "",
      } : {}),
    };
  }

  async #updateWebContext(update: GeminiWebPageContextUpdate): Promise<GeminiWebPageContextSnapshot> {
    if (!this.isReady()) throw new Error("gemini_web_not_ready");
    const rawChatUrl = (update.chatUrl ?? "").trim().split("#")[0] ?? "";
    const bindableUrl = rawChatUrl && GEMINI_BOUND_URL_RE.test(rawChatUrl) ? rawChatUrl : undefined;
    const chatId = bindableUrl ? geminiChatIdFromUrl(bindableUrl) : undefined;
    const isSharedAgent = isSharedGeminiAgentChatId(chatId);
    const cleanedTitle = update.title?.replace(/[\r\n\0]+/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 160) || undefined;

    let validatedCwd: string | undefined;
    if (update.cwd !== undefined && update.cwd.trim() !== "") {
      const trimmedCwd = update.cwd.trim();
      if (!isAbsolute(trimmedCwd) || trimmedCwd.length > 4096) throw new Error("invalid_cwd");
      const candidate = resolve(trimmedCwd);
      let info;
      try { info = await stat(candidate); } catch { throw new Error("directory_not_found"); }
      if (!info.isDirectory()) throw new Error("not_a_directory");
      validatedCwd = candidate;
    }

    const normalizedMcp = update.mcpAttachment !== undefined
      ? (this.#normalizeMcpSetting(update.mcpAttachment) ?? (() => { throw new Error("invalid_mcp_attachment"); })())
      : undefined;
    const normalizedModel = update.model !== undefined && update.model.trim() !== ""
      ? normalizeGeminiWebModelId(update.model)
      : undefined;
    if (normalizedModel && update.modelLabel?.trim()) {
      this.#liveModelLabels.set(normalizedModel, update.modelLabel.trim());
    }

    if (update.handoffSessionId && this.#storeIdIsValid(update.handoffSessionId)) {
      const target = await this.#store.get(update.handoffSessionId);
      if (target && !target.archived) {
        const activeTarget = this.#active.get(target.runtimeId) ?? this.#detachedRunning.get(target.runtimeId);
        if (!activeTarget || !this.#isSessionBusy(activeTarget)) {
          const updated = await this.#store.markPendingHandoff(target.sessionId);
          if (activeTarget) {
            activeTarget.session.chatUrl = undefined;
            activeTarget.session.geminiChatId = undefined;
            activeTarget.session.boundChatMode = undefined;
            activeTarget.session.account = undefined;
            activeTarget.session.workspacePromptCwd = undefined;
            activeTarget.session.pendingHandoff = true;
            activeTarget.session.modifiedAt = updated.modifiedAt;
            this.announce(activeTarget.session.runtimeId);
          }
          this.#pendingWebNewSessionId = updated.sessionId;
          if (updated.mode === "task") {
            this.#activeAgentSessionId = updated.sessionId;
            this.#lastAgentPromptSessionId = undefined;
          }
          this.#bridge.bumpContextRevision();
          this.onCatalogChange?.();
          return this.#getWebContext("", updated);
        }
      }
      return this.#getWebContext(rawChatUrl);
    }

    const explicitSession = update.sessionId && this.#storeIdIsValid(update.sessionId)
      ? await this.#store.get(update.sessionId)
      : undefined;
    if (update.archived !== undefined && explicitSession) {
      await this.setArchived(explicitSession.sessionId, update.archived);
      this.onArchiveChange?.(explicitSession.sessionId, update.archived);
      return this.#getWebContext(rawChatUrl);
    }
    let session = explicitSession ?? (
      bindableUrl && !isSharedAgent
        ? await this.#store.findByChatUrl(bindableUrl)
        : await this.#resolveBoundSessionForWebUrl(rawChatUrl)
    );
    if (!session && !explicitSession && bindableUrl && !isSharedAgent && !update.createNewInCwd) {
      const archivedOwner = await this.#store.findArchivedByChatUrl(bindableUrl);
      if (archivedOwner) {
        if (validatedCwd !== undefined) {
          await this.#store.setArchived(archivedOwner.sessionId, false);
          archivedOwner.archived = false;
          this.onArchiveChange?.(archivedOwner.sessionId, false);
          session = archivedOwner;
        } else {
          return this.#getWebContext(rawChatUrl);
        }
      }
    }
    const desiredMode: GeminiWebMode = update.mode ?? session?.mode ?? (isSharedAgent ? "task" : "chat");

    const isModelOnlyOnUnboundThread = Boolean(
      !session &&
      !explicitSession &&
      normalizedModel !== undefined &&
      !validatedCwd &&
      normalizedMcp === undefined &&
      !cleanedTitle &&
      !update.createNewInCwd,
    );
    if (isModelOnlyOnUnboundThread) {
      for (const unboundActive of this.#active.values()) {
        if (!unboundActive.session.chatUrl && !unboundActive.session.archived && unboundActive.entries.length === 0) {
          unboundActive.session.model = normalizedModel!;
          await this.#persistActive(unboundActive);
          this.announce(unboundActive.session.runtimeId);
        }
      }
      return this.#getWebContext(rawChatUrl);
    }

    if (update.createNewInCwd) {
      const recent = await this.#store.recentWorkspaces(1);
      const targetCwd = validatedCwd ?? session?.cwd ?? recent[0] ?? resolve(homedir());
      session = await this.#store.create(targetCwd, {
        mode: desiredMode,
        mcpAttachment: normalizedMcp ?? session?.mcpAttachment ?? "current",
      });
      if (cleanedTitle) {
        session = await this.#store.update(session.sessionId, current => { current.name = cleanedTitle; });
      }
      if (desiredMode === "task") {
        this.#activeAgentSessionId = session.sessionId;
        this.#lastAgentPromptSessionId = undefined;
      } else {
        this.#pendingWebNewSessionId = session.sessionId;
      }
      this.onCatalogChange?.();
      return this.#getWebContext(desiredMode === "task" ? rawChatUrl : "", session);
    }

    if (validatedCwd) {
      if (!explicitSession && isSharedAgent && session && session.entries.length > 0 && normalizePathForCompare(session.cwd) !== normalizePathForCompare(validatedCwd)) {
        const existingForWorkspace = await this.#store.findLatestForWorkspace(validatedCwd, desiredMode);
        if (existingForWorkspace) {
          session = existingForWorkspace;
        } else {
          session = await this.#store.create(validatedCwd, {
            model: session.model,
            thinking: session.thinking,
            mode: desiredMode,
            mcpAttachment: normalizedMcp ?? session.mcpAttachment,
          });
        }
      } else if (session) {
        session = await this.#store.updateCwd(session.sessionId, validatedCwd);
      } else {
        const existingUnbound = isSharedAgent
          ? await this.#store.findLatestForWorkspace(validatedCwd, desiredMode)
          : undefined;
        session = existingUnbound ?? await this.#store.create(validatedCwd, {
          mode: desiredMode,
          mcpAttachment: normalizedMcp ?? "current",
        });
      }
    } else if (!session) {
      const recent = await this.#store.recentWorkspaces(1);
      const fallbackCwd = recent[0] ?? resolve(homedir());
      session = await this.#store.create(fallbackCwd, {
        mode: desiredMode,
        mcpAttachment: normalizedMcp ?? "current",
      });
    }

    if (update.mode !== undefined || normalizedMcp !== undefined || normalizedModel !== undefined || (cleanedTitle && !session.name)) {
      session = await this.#store.update(session.sessionId, current => {
        if (update.mode !== undefined) current.mode = update.mode;
        if (normalizedMcp !== undefined) current.mcpAttachment = normalizedMcp;
        if (normalizedModel !== undefined) current.model = normalizedModel;
        if (cleanedTitle && !current.name) current.name = cleanedTitle;
      });
    }

    if (!explicitSession && bindableUrl && isCompatibleModeChatUrl(bindableUrl, session.mode, session.boundChatMode) && session.chatUrl !== bindableUrl) {
      try {
        const effectiveAccount = normalizeGeminiAccount(update.account) ?? this.#currentBrowserAccount();
        session = await this.#store.bindChat(session.sessionId, bindableUrl, session.mode, effectiveAccount);
      } catch {
        // Ignore if bound to another specific chat thread
      }
    }

    if (session.mode === "task") {
      if (this.#activeAgentSessionId !== session.sessionId) {
        this.#lastAgentPromptSessionId = undefined;
      }
      this.#activeAgentSessionId = session.sessionId;
    } else if (!session.chatUrl) {
      this.#pendingWebNewSessionId = session.sessionId;
    }

    const active = this.#active.get(session.runtimeId) ?? this.#detachedRunning.get(session.runtimeId);
    if (active) {
      const cwdChanged = normalizePathForCompare(active.session.cwd) !== normalizePathForCompare(session.cwd);
      active.session.cwd = session.cwd;
      if (cwdChanged) active.session.workspacePromptCwd = undefined;
      active.session.mode = session.mode;
      active.session.model = session.model;
      active.session.mcpAttachment = session.mcpAttachment;
      active.session.chatUrl = session.chatUrl;
      active.session.geminiChatId = session.geminiChatId;
      active.session.boundChatMode = session.boundChatMode;
      active.session.account = session.account;
      active.session.pendingHandoff = session.pendingHandoff;
      active.session.modifiedAt = session.modifiedAt;
      if (session.name) active.session.name = session.name;
      this.announce(active.session.runtimeId);
    }
    this.#bridge.bumpContextRevision();
    this.onCatalogChange?.();
    const effectiveContextUrl = explicitSession ? (session.chatUrl ?? "") : rawChatUrl;
    return this.#getWebContext(effectiveContextUrl, explicitSession ? session : undefined);
  }

  async #deleteWebChats(
    rawTargets: readonly string[],
    rawChatUrl: string,
    rawAccount?: string,
  ): Promise<GeminiWebPageContextSnapshot> {
    if (!this.isReady()) throw new Error("gemini_web_not_ready");
    const targetIds: string[] = [];
    const seen = new Set<string>();
    for (const raw of rawTargets) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const extracted = trimmed.startsWith("https://")
        ? geminiChatIdFromUrl(trimmed.split("#")[0] ?? "")
        : (/^(?:agent:)?[A-Za-z0-9_-]+$/u.test(trimmed) ? trimmed : undefined);
      if (!extracted || isSharedGeminiAgentChatId(extracted) || seen.has(extracted)) continue;
      seen.add(extracted);
      targetIds.push(extracted);
    }
    if (targetIds.length === 0) {
      return this.#getWebContext(rawChatUrl);
    }
    const effectiveAccount = normalizeGeminiAccount(rawAccount) ?? this.#currentBrowserAccount();
    const deletedSessions = await this.#store.deleteByChatIds(targetIds, effectiveAccount);
    for (const deleted of deletedSessions) {
      const sessionId = deleted.sessionId;
      if (this.#activeAgentSessionId === sessionId) {
        this.#activeAgentSessionId = undefined;
        this.#lastAgentPromptSessionId = undefined;
      }
      if (this.#pendingWebNewSessionId === sessionId) {
        this.#pendingWebNewSessionId = undefined;
      }
      this.#toolOrderBySession.delete(sessionId);
      const active = this.#active.get(sessionId) ?? this.#detachedRunning.get(sessionId);
      if (active) {
        this.#cancelPendingTurnCommands(active, "网页端对话已删除");
        this.#cancelQueuedFollowUps(active, "网页端对话已删除");
        const runningTurn = active.turn;
        if (runningTurn && !runningTurn.settled) {
          clearTimeout(runningTurn.passiveWatchdog);
          runningTurn.passiveWatchdog = undefined;
          runningTurn.interrupted = true;
          this.#clearTurnInteraction(active, runningTurn, "owner_closed");
          if (runningTurn.taskId) {
            this.#bridge.cancelTask(runningTurn.taskId);
            this.#taskSessions.delete(runningTurn.taskId);
          }
          for (const [callId, projection] of this.#toolCalls) {
            if (projection.session === active && projection.turnId === runningTurn.turnId) {
              this.#toolCalls.delete(callId);
            }
          }
          runningTurn.settled = true;
          runningTurn.settling = false;
          active.toolSummaries.clear();
          active.turn = undefined;
        }
        this.#detachedRunning.delete(sessionId);
        if (this.#isActiveView(active)) {
          const metadataSnapshot = this.#metadata(active);
          active.source.flushPending();
          active.source.setAvailability(false, false);
          this.#active.delete(sessionId);
          this.onOffline?.(metadataSnapshot, "session_deleted");
        }
      }
      if (!deleted.archived) {
        this.onArchiveChange?.(sessionId, true);
      }
    }
    if (deletedSessions.length > 0) {
      this.#bridge.bumpContextRevision();
      this.onCatalogChange?.();
    }
    return this.#getWebContext(rawChatUrl);
  }

  async #browseDirectory(rawPath: string | undefined): Promise<GeminiWebDirectoryBrowseResult> {
    const recentWorkspaces = await this.#store.recentWorkspaces(12);
    const roots: string[] = [];
    if (process.platform === "win32") {
      const checks = Array.from({ length: 26 }, (_, idx) => `${String.fromCharCode(65 + idx)}:\\`);
      const results = await Promise.all(checks.map(async drive => {
        try { return (await stat(drive)).isDirectory() ? drive : null; } catch { return null; }
      }));
      for (const drive of results) if (drive) roots.push(drive);
    } else {
      roots.push("/");
      if (process.platform === "darwin") {
        try { if ((await stat("/Volumes")).isDirectory()) roots.push("/Volumes"); } catch { /* ignore */ }
      }
      const home = resolve(homedir());
      if (!roots.includes(home)) roots.push(home);
    }

    let targetPath: string;
    if (rawPath?.trim()) {
      const trimmedPath = rawPath.trim();
      if (!isAbsolute(trimmedPath) || trimmedPath.length > 4096) throw new Error("invalid_cwd");
      targetPath = resolve(trimmedPath);
    } else {
      targetPath = recentWorkspaces[0] ?? resolve(homedir());
    }
    let info;
    try { info = await stat(targetPath); } catch { throw new Error("directory_not_found"); }
    if (!info.isDirectory()) throw new Error("not_a_directory");

    const entries = await readdir(targetPath, { withFileTypes: true }).catch(() => []);
    const directories: Array<{ name: string; path: string }> = [];
    for (const entry of entries) {
      if (!entry.name || entry.name === "." || entry.name === "..") continue;
      const fullPath = join(targetPath, entry.name);
      let isDir = entry.isDirectory();
      if (!isDir && entry.isSymbolicLink()) {
        try { isDir = (await stat(fullPath)).isDirectory(); } catch { isDir = false; }
      }
      if (isDir) directories.push({ name: entry.name, path: fullPath });
    }
    directories.sort((left, right) => {
      const leftDot = left.name.startsWith(".");
      const rightDot = right.name.startsWith(".");
      if (leftDot !== rightDot) return leftDot ? 1 : -1;
      return left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: "base" });
    });
    const parentCandidate = dirname(targetPath);
    const parent = normalizePathForCompare(parentCandidate) !== normalizePathForCompare(targetPath)
      ? parentCandidate
      : null;
    return {
      path: targetPath,
      parent,
      roots,
      directories: directories.slice(0, 300),
      recentWorkspaces,
    };
  }

  #storeIdIsValid(sessionId: string): boolean { return this.#active.has(sessionId) || UUID.test(sessionId.slice("gemini-web:".length)) && sessionId.startsWith("gemini-web:"); }
  #ownsSession(runtimeId: string, sessionId: string): boolean { return runtimeId === sessionId && runtimeId.startsWith("gemini-web:") && this.#storeIdIsValid(sessionId); }
  #log(line: string): void { this.#options.log?.(line); }
}
