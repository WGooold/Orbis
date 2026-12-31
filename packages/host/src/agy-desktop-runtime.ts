import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  InteractionResponseSchema,
  RecoverableSessionSource,
  SessionSyncPreparer,
  ToolContentReadRequestSchema,
  agentKeyId,
  toolContentLocatorId,
  type AgentKey,
  type AgentSessionSummary,
  type AgyDesktopAttach,
  type ChatMessage,
  type InteractionRequest,
  type InteractionResponse,
  type QuestionnaireQuestion,
  type RemoteSessionEntry,
  type RuntimeCommand,
  type RuntimeContextUsage,
  type RuntimeEvent,
  type RuntimeMetadata,
  type RuntimeModelInfo,
  type RuntimeSlashCommand,
  type SessionConfigurationCatalog,
  type SessionSourceEpoch,
  type ToolContentPage,
  type ToolContentReadRequest,
} from "@orbis/protocol";
import { ToolContentReadError, type ToolContentReader, type ToolContentStore } from "@orbis/runtime-bridge";
import type {
  AgentActivateContext,
  AgentActivateTarget,
  AgentBackend,
  BackendActivation,
  CommandDispatch,
  NativeRunningSession,
} from "./agent-backend.js";
import { AgyAgentTasks, isAgyConversationId } from "./agy-agent-tasks.js";
import {
  AgyDesktopBridgeServer,
  type AgyHookInput,
  type AgyHookOutput,
  type AgySidecarCommandResult,
} from "./agy-desktop-bridge.js";
import {
  AGY_DESKTOP_KIND,
  findAgyDesktopCatalogRecordFromDb,
  isAgyCliConversationInDb,
  isAgyDesktopId,
  nativeAgyDesktopId,
  parseAgyConversationAnnotationText,
  parseAgyWorkspaceUris,
  publicAgyDesktopId,
  readAgyConversationAnnotation,
  readAgyDesktopCatalogFromDb,
  readAllAgyConversationAnnotations,
  writeAgyConversationAnnotationArchived,
} from "./agy-desktop-catalog.js";
import {
  AGY_DESKTOP_PLUGIN_SCHEMA_VERSION,
  detectAgyDesktopInstall,
  disableAgyDesktopPlugin,
  installOrUpdateAgyDesktopPlugin,
  isAgyDesktopProcessRunning,
  launchAgyDesktopApp,
  resolveAgyDesktopPaths,
  type AgyDesktopInstallDetection,
  type AgyDesktopPaths,
} from "./agy-desktop-plugin.js";
import {
  AgyDesktopTranscriptReader,
  AgyTranscriptStaleSpanError,
  agyDesktopToolPartContent,
  agyDesktopToolPartRevisionToken,
  normalizeUserMatchText,
  readAgyDesktopToolPartFromTranscript,
  readAndProjectAgyDesktopTranscript,
  type AgyDesktopToolRecord,
} from "./agy-desktop-transcript.js";
import { AGY_APPROVAL_SETTING, isAgyApprovalMode, type AgyApprovalMode } from "./agy-permissions.js";
import type { NativeTranscript, TranscriptMessage } from "./bot-transcript.js";
import { SessionArchiveError } from "./session-archive.js";
import { localHostname } from "./sessions.js";
import { exitViewCapability, matchesViewExit } from "./shared-session-view.js";
import { ActivationError } from "./spawner.js";
import { withUserAttachments } from "./user-attachment-references.js";
import { normalizeWorkspaceCwd, sameWorkspaceCwd } from "./workspace-path.js";

const EXTENSION_ID = "orbis.agy.desktop";
const DEFAULT_APPROVAL_TIMEOUT_MS = 120_000;
const DEFAULT_LAUNCH_TIMEOUT_MS = 20_000;
const DEFAULT_TRANSCRIPT_POLL_MS = 600;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
const MAX_CONCURRENT_TOOL_HYDRATIONS = 2;
const MAX_INFLIGHT_TOOL_HYDRATION_BYTES = 64 * 1024 * 1024;
const MAX_TOOL_CONTENT_VERSION_RETRIES = 4;

type HydrationAbortReason = "consumers_gone" | "superseded" | "stopped";

interface InflightToolHydration {
  readonly runtimeId: string;
  readonly revisionToken: string;
  readonly abortController: AbortController;
  abortReason?: HydrationAbortReason | undefined;
  rollbackStorePart?: (() => Promise<void>) | undefined;
  consumers: number;
  settled: boolean;
  promise: Promise<void>;
}

interface QueuedTranscriptSync {
  flushPending: boolean;
  explicitHold?: boolean | undefined;
  readonly promise: Promise<boolean>;
  readonly resolve: (ok: boolean) => void;
}

const READ_ONLY_TOOLS = new Set([
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "view_content_chunk",
  "list_dir",
  "list_directory",
  "find_by_name",
  "grep_search",
  "search_files",
  "codebase_search",
  "search_web",
  "read_url_content",
  "list_resources",
  "read_resource",
  "list_plugin_accounts",
  "search_marketplace",
  "command_status",
  "read_terminal",
  "exit_plan_mode",
  "enter_plan_mode",
  "update_focus",
  "update_steps",
  "task_boundary",
  "notify_user",
]);

const EDIT_TOOLS = new Set([
  "write_file",
  "write_to_file",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "apply_patch",
]);

type PromptCommand = Extract<RuntimeCommand, { type: "user_message" }>;
type DeliveryMode = NonNullable<PromptCommand["delivery"]>;
type QueueEvent = Extract<RuntimeEvent, { type: "message.queued" }>;
type ReceiptStatus = "pending" | "success" | "failure" | "cancelled" | "unconfirmed";

interface CommandReceipt {
  readonly fingerprint: string;
  status: ReceiptStatus;
}

interface QueuedPrompt {
  readonly id: string;
  readonly commandId?: string | undefined;
  readonly command: PromptCommand;
  readonly promptText: string;
  readonly displayText: string;
  readonly delivery: DeliveryMode;
  readonly createdAt: number;
}

interface OptimisticUserSend {
  readonly messageId: string;
  readonly clientMessageId?: string | undefined;
  readonly normalizedText: string;
  readonly createdAt: number;
  matchedStepIndex?: number | undefined;
}

interface PendingHookInteraction {
  readonly request: InteractionRequest;
  readonly kind: "approval" | "questionnaire";
  readonly childConversationId?: string | undefined;
  readonly toolCallId?: string | undefined;
  readonly settle: (
    output: AgyHookOutput,
    cancelReason?: "cancelled" | "timeout" | "disconnected" | "owner_closed",
  ) => void;
  readonly decode: (response: InteractionResponse) => {
    readonly output: AgyHookOutput;
    readonly switchApprovalMode?: AgyApprovalMode | undefined;
  } | undefined;
  readonly timer: NodeJS.Timeout;
  readonly cleanupAbort: () => void;
}

export const AGY_DESKTOP_NATIVE_APPROVAL = "native" as const;
export type AgyDesktopApprovalPolicy = typeof AGY_DESKTOP_NATIVE_APPROVAL | AgyApprovalMode;

export function isAgyDesktopApprovalPolicy(value: string): value is AgyDesktopApprovalPolicy {
  return value === AGY_DESKTOP_NATIVE_APPROVAL || isAgyApprovalMode(value);
}

interface ActiveDesktopSession {
  readonly publicId: string;
  nativeId?: string | undefined;
  row: AgentSessionSummary;
  entries: RemoteSessionEntry[];
  liveTranscriptMessages: Map<string, string>;
  tools: Map<string, AgyDesktopToolRecord>;
  readonly transcriptReader: AgyDesktopTranscriptReader;
  readonly source: RecoverableSessionSource;
  readonly preparer: SessionSyncPreparer;
  readonly receipts: Map<string, CommandReceipt>;
  readonly optimisticSends: OptimisticUserSend[];
  readonly remotePromptNorms: Set<string>;
  readonly matchedSteps: Map<number, { messageId: string; clientMessageId?: string | undefined }>;
  readonly pendingSteers: QueuedPrompt[];
  readonly followUpQueue: QueuedPrompt[];
  readonly deliveries: Map<string, QueueEvent>;
  readonly pendingQuestionnaireInjections: string[];
  readonly pendingInteractions: Map<string, PendingHookInteraction>;
  readonly pendingStopCommands: Set<string>;
  readonly pendingTurnCommands: Set<string>;
  approvalPolicy: AgyDesktopApprovalPolicy;
  nativeApprovalMode: AgyApprovalMode;
  selectedModelId?: string | undefined;
  viewGeneration: string;
  transcriptPath?: string | undefined;
  model?: RuntimeModelInfo | undefined;
  contextUsage?: RuntimeContextUsage | undefined;
  tasks?: AgyAgentTasks | undefined;
  turnActive: boolean;
  remoteTurnActive: boolean;
  remoteAwaitingTurnStart: boolean;
  remoteObservedInputNorm?: string | undefined;
  turnId?: string | undefined;
  turnStartedAt: number;
  turnStopping: boolean;
  creatingConversation: boolean;
  syncingTranscript: boolean;
  activeTranscriptSync?: Promise<boolean> | undefined;
  queuedTranscriptSync?: QueuedTranscriptSync | undefined;
  sourceRevision: number;
  closing: boolean;
}

export interface AgyDesktopRuntimeOptions {
  readonly stateDir: string;
  readonly paths?: AgyDesktopPaths | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly homeDir?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly approvalTimeoutMs?: number | undefined;
  readonly launchTimeoutMs?: number | undefined;
  readonly sidecarStaleMs?: number | undefined;
  readonly transcriptPollMs?: number | undefined;
  readonly taskPollMs?: number | undefined;
  readonly hasRemoteDevice?: (() => boolean) | undefined;
  readonly isExternalConversation?: ((nativeId: string) => boolean) | undefined;
  readonly detectInstall?: ((paths: AgyDesktopPaths) => Promise<AgyDesktopInstallDetection>) | undefined;
  readonly isProcessRunning?: (() => Promise<boolean>) | undefined;
  readonly launchApp?: ((signal?: AbortSignal) => Promise<void>) | undefined;
  readonly log?: ((line: string) => void) | undefined;
}

export type AgyDesktopAccountHint = "unauthenticated" | "quota_exhausted";

function extractStructuredAgentApiError(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return "";
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (isObject(parsed) && typeof parsed.error === "string" && parsed.error.trim()) {
      return parsed.error.trim();
    }
  } catch {
    // Non-JSON output; fall through.
  }
  return "";
}

export function formatAgyDesktopSidecarError(
  stderr: string,
  exitCode: number,
  accountHint?: AgyDesktopAccountHint,
  stdout?: string,
): string {
  const stderrTrimmed = stderr.trim();
  const stdoutError = extractStructuredAgentApiError(stdout);
  const stderrError = extractStructuredAgentApiError(stderrTrimmed);
  // Node execFile populates `stderr` with "Command failed: <bin> ..." when process stderr was empty.
  const effective =
    stdoutError ||
    stderrError ||
    (stderrTrimmed && !/^Command failed:\s+/u.test(stderrTrimmed) ? stderrTrimmed : "") ||
    stdout?.trim() ||
    stderrTrimmed;

  if (
    /unauthenticated|not\s+logged\s+in|please\s+log\s*in|sign[\s-]*in\s+required|login\s+required|auth(?:entication)?\s+(?:failed|expired|missing)|\b401\b/iu.test(
      effective,
    ) ||
    (!effective && accountHint === "unauthenticated")
  ) {
    return "Antigravity Desktop 尚未登录账号，请先在电脑端 Antigravity 完成登录";
  }
  if (
    /resource_exhausted|quota\s*(?:exceeded|exhausted)|insufficient\s+quota|out\s+of\s+quota|no\s+quota|rate[\s_-]*limit|\b429\b/iu.test(
      effective,
    ) ||
    (!effective && accountHint === "quota_exhausted")
  ) {
    return "当前所选模型的额度已用尽，请在会话设置中切换到其他有剩余额度的模型";
  }
  if (/--as-user\s+can\s+only\s+be\s+used\s+by\s+a\s+sidecar/iu.test(effective)) {
    return "Antigravity Desktop Sidecar 身份未就绪，请重启一次 Antigravity App 后重试";
  }
  if (/trajectory\s+not\s+found|\bcode\s*=\s*NotFound\b/iu.test(effective)) {
    return "Antigravity Desktop 中未找到该会话，请刷新会话列表或新建会话";
  }
  return effective || `agentapi 执行失败 (exit ${exitCode})`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isLiveDaemonPid(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isFinite(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function validCwd(cwd: unknown): cwd is string {
  return typeof cwd === "string" && cwd.length > 0 && cwd.length <= 4096 && isAbsolute(cwd);
}

function stripTrailingPathSeparators(rawPath: string): string {
  let end = rawPath.length;
  while (end > 1 && (rawPath[end - 1] === "/" || rawPath[end - 1] === "\\")) {
    if (end === 3 && rawPath[1] === ":") break;
    end -= 1;
  }
  return rawPath.slice(0, end);
}

function resolvePathWithExistingAncestor(targetPath: string): string {
  let current = stripTrailingPathSeparators(resolve(targetPath));
  const tail: string[] = [];
  while (current && !existsSync(current)) {
    const parent = stripTrailingPathSeparators(dirname(current));
    if (!parent || parent === current) break;
    tail.unshift(basename(current));
    current = parent;
  }
  let base = current;
  if (base && existsSync(base)) {
    try {
      base = typeof realpathSync.native === "function" ? realpathSync.native(base) : realpathSync(base);
    } catch {
      // Keep lexical resolution if realpath fails.
    }
  }
  return stripTrailingPathSeparators(tail.length > 0 ? join(base, ...tail) : base);
}

function normalizeComparableFsPath(filePath: string): string {
  const canonical = resolvePathWithExistingAncestor(filePath).replace(/\\/gu, "/");
  return process.platform === "win32" || process.platform === "darwin"
    ? canonical.toLowerCase()
    : canonical;
}

function isPathInsideDirectory(candidatePath: string, rootDir: string): boolean {
  const trimmedCandidate = candidatePath.trim();
  const trimmedRoot = rootDir.trim();
  if (!trimmedCandidate || !trimmedRoot) return true;
  const candidate = normalizeComparableFsPath(trimmedCandidate);
  const root = normalizeComparableFsPath(trimmedRoot);
  if (!candidate || !root) return true;
  return candidate === root || candidate.startsWith(root.endsWith("/") ? root : `${root}/`);
}

export function parseDesktopPermissionPreset(rawPreset: unknown): AgyApprovalMode | undefined {
  if (typeof rawPreset !== "string") return undefined;
  const preset = rawPreset.trim();
  if (!preset || preset === "AGENT_PERMISSION_PRESET_UNSPECIFIED") return undefined;
  if (preset === "AGENT_PERMISSION_PRESET_TURBO") return "auto-tools";
  return "ask";
}

export function parseDesktopNativeApprovalMode(
  rawConfig: unknown,
  conversationPreset?: string,
): AgyApprovalMode {
  const fromConversation = parseDesktopPermissionPreset(conversationPreset);
  if (fromConversation !== undefined) return fromConversation;
  if (!isObject(rawConfig) || !isObject(rawConfig.userSettings)) return "ask";
  const settings = rawConfig.userSettings;
  const fromGlobalPreset = parseDesktopPermissionPreset(settings.permissionPreset);
  if (fromGlobalPreset !== undefined) return fromGlobalPreset;
  const autoExec = typeof settings.autoExecutionPolicy === "string" ? settings.autoExecutionPolicy.trim() : "";
  if (autoExec === "CASCADE_COMMANDS_AUTO_EXECUTION_EAGER") {
    return "auto-tools";
  }
  return "ask";
}

function resolveEffectiveApprovalMode(
  policy: AgyDesktopApprovalPolicy,
  nativeMode: AgyApprovalMode,
): AgyApprovalMode {
  return policy === AGY_DESKTOP_NATIVE_APPROVAL ? nativeMode : policy;
}

function agyDesktopPermissionMetadata(
  policy: AgyDesktopApprovalPolicy,
  nativeMode: AgyApprovalMode,
): Pick<RuntimeMetadata, "permissions" | "permissionManagement"> {
  const labels: Record<AgyApprovalMode, { label: string; detail: string }> = {
    ask: {
      label: "逐次确认",
      detail: "Antigravity Desktop 执行修改或命令前，推送至 Orbis 确认。",
    },
    "auto-edit": {
      label: "自动批准编辑",
      detail: "自动批准文件写入与编辑；命令执行与其他敏感工具仍需确认。",
    },
    "auto-tools": {
      label: "自动批准工具（含命令）",
      detail: "自动批准文件编辑与命令执行；交互提问（ask_question）仍推送至手机回答。",
    },
  };
  const effective = resolveEffectiveApprovalMode(policy, nativeMode);
  const nativeLabel = `跟随电脑端（当前：${labels[nativeMode].label}）`;
  const summary = policy === AGY_DESKTOP_NATIVE_APPROVAL ? nativeLabel : labels[policy].label;
  const detailPrefix = policy === AGY_DESKTOP_NATIVE_APPROVAL
    ? `跟随电脑端 Antigravity 原生权限（当前生效：${labels[nativeMode].label}）。${labels[effective].detail}`
    : labels[effective].detail;
  return {
    permissions: { sandbox: "desktop", approvalPolicy: effective },
    permissionManagement: {
      summary,
      tone: effective === "auto-tools" ? "full" : "restricted",
      details: `${detailPrefix}\n仅作用于远端受控回合；纯本地操作或手机离线/超时未响应时自动交由电脑端原生处理。`,
      settings: [
        {
          id: AGY_APPROVAL_SETTING,
          label: "工具审批",
          currentValue: policy,
          options: [
            { value: AGY_DESKTOP_NATIVE_APPROVAL, label: nativeLabel },
            ...(Object.keys(labels) as AgyApprovalMode[]).map(value => ({
              value,
              label: labels[value].label,
            })),
          ],
        },
      ],
    },
  };
}

interface AgyModelEntry {
  readonly value: string;
  readonly label: string;
  readonly placeholder?: string | undefined;
  readonly remainingFraction?: number | undefined;
}

interface AgyModelCatalogSnapshot {
  readonly models: AgyModelEntry[];
  readonly byId: Map<string, AgyModelEntry>;
  readonly byPlaceholder: Map<string, AgyModelEntry>;
  readonly defaultModelId?: string | undefined;
  readonly fetchedAt: number;
}

function chosenConfiguration(configuration: AgentActivateContext["configuration"]): {
  approvalPolicy: AgyDesktopApprovalPolicy;
  modelId?: string | undefined;
} {
  const policy = configuration?.permissions?.[AGY_APPROVAL_SETTING] ?? AGY_DESKTOP_NATIVE_APPROVAL;
  const rawModel = configuration?.model?.trim();
  if (
    configuration?.thinking !== undefined ||
    !isAgyDesktopApprovalPolicy(policy) ||
    (rawModel !== undefined && (!rawModel || !/^[a-zA-Z0-9._:@/-]{1,128}$/u.test(rawModel))) ||
    Object.keys(configuration?.permissions ?? {}).some(id => id !== AGY_APPROVAL_SETTING)
  ) {
    throw new ActivationError("agent_unsupported", "Antigravity Desktop 仅支持模型与工具审批策略配置");
  }
  return {
    approvalPolicy: policy,
    ...(rawModel ? { modelId: rawModel } : {}),
  };
}

function classifyDesktopTool(toolName: string, args?: unknown): "ask_question" | "read" | "edit" | "execute" {
  if (toolName === "ask_question") return "ask_question";
  if (READ_ONLY_TOOLS.has(toolName)) return "read";
  if (isObject(args)) {
    const rawAction = args.Action ?? args.action;
    const action = typeof rawAction === "string" ? rawAction.trim() : "";
    if (toolName === "manage_task" && (action === "list" || action === "status")) return "read";
    if (toolName === "manage_subagents" && action === "list") return "read";
  }
  if (EDIT_TOOLS.has(toolName)) return "edit";
  return "execute";
}

function describeToolApproval(toolName: string, args: unknown): string | undefined {
  if (!isObject(args)) return undefined;
  const cmd = args.command ?? args.CommandLine;
  if (typeof cmd === "string" && cmd.trim()) {
    const cwd = typeof args.cwd === "string" ? args.cwd : typeof args.Cwd === "string" ? args.Cwd : undefined;
    return cwd ? `${cmd.trim().slice(0, 800)}\n目录: ${cwd}` : cmd.trim().slice(0, 1000);
  }
  for (const key of ["path", "AbsolutePath", "TargetFile", "file_path", "DirectoryPath"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) {
      return `${toolName}: ${val.trim().slice(0, 800)}`;
    }
  }
  try {
    const serialized = JSON.stringify(args, null, 2);
    return serialized && serialized !== "{}" ? serialized.slice(0, 1000) : undefined;
  } catch {
    return undefined;
  }
}

function extractConversationIdFromStdout(stdout: string): string | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  if (isAgyConversationId(trimmed) && /^[0-9a-f-]{16,120}$/iu.test(trimmed)) {
    return trimmed;
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (isObject(parsed)) {
      for (const key of ["conversationId", "conversation_id", "id", "sessionId"]) {
        if (isAgyConversationId(parsed[key])) return parsed[key] as string;
      }
    }
  } catch {
    // Non-JSON output; scan for UUID pattern below.
  }
  const uuidMatch = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/iu.exec(trimmed);
  if (uuidMatch && isAgyConversationId(uuidMatch[1])) return uuidMatch[1];
  return undefined;
}

function buildAskQuestionInteraction(
  runtimeId: string,
  requestId: string,
  expiresAt: number,
  rawArgs: unknown,
): {
  request: Extract<InteractionRequest, { kind: "questionnaire" }>;
  decode: (response: InteractionResponse) => string | undefined;
} | undefined {
  const args = isObject(rawArgs) ? rawArgs : {};
  const rawQuestions = Array.isArray(args.questions) ? args.questions : [];
  if (rawQuestions.length === 0 || rawQuestions.length > 8) return undefined;

  const questions: QuestionnaireQuestion[] = [];
  for (let i = 0; i < rawQuestions.length; i++) {
    const item = rawQuestions[i];
    if (!isObject(item)) return undefined;
    const prompt = typeof item.question === "string" ? item.question.trim() : "";
    if (!prompt) return undefined;
    const header = typeof item.header === "string" && item.header.trim()
      ? item.header.trim().slice(0, 100)
      : `问题 ${i + 1}`;
    const rawOptions = Array.isArray(item.options) ? item.options : [];
    const options: QuestionnaireQuestion["options"] = [];
    for (let j = 0; j < rawOptions.length && j < 16; j++) {
      const opt = rawOptions[j];
      if (typeof opt === "string" && opt.trim()) {
        options.push({ value: `opt_${j}`, label: opt.trim().slice(0, 200) });
      } else if (isObject(opt) && typeof opt.label === "string" && opt.label.trim()) {
        options.push({
          value: `opt_${j}`,
          label: opt.label.trim().slice(0, 200),
          ...(typeof opt.description === "string" && opt.description.trim()
            ? { description: opt.description.trim().slice(0, 400) }
            : {}),
        });
      }
    }
    const multiSelect = item.is_multi_select === true || item.multiSelect === true;
    questions.push({
      id: `q_${i}`,
      header,
      question: prompt.slice(0, 2000),
      options,
      ...(multiSelect ? { multiSelect: true } : {}),
      allowOther: true,
    });
  }

  const request: Extract<InteractionRequest, { kind: "questionnaire" }> = {
    kind: "questionnaire",
    runtimeId,
    requestId,
    extensionId: EXTENSION_ID,
    title: "Antigravity Desktop 需要你的确认",
    expiresAt,
    questions,
  };

  const decode = (response: InteractionResponse): string | undefined => {
    const parsed = InteractionResponseSchema.safeParse(response);
    if (!parsed.success || parsed.data.kind !== "questionnaire") return undefined;
    if (parsed.data.answers.length !== questions.length) return undefined;

    const lines: string[] = [];
    for (const q of questions) {
      const ans = parsed.data.answers.find(item => item.id === q.id);
      if (!ans) return undefined;
      const chosenLabels: string[] = [];
      for (const val of ans.values) {
        const found = q.options.find(opt => opt.value === val);
        if (!found) return undefined;
        chosenLabels.push(found.label);
      }
      const other = ans.other?.trim();
      if (other) chosenLabels.push(other);
      if (chosenLabels.length === 0) return undefined;
      if (!q.multiSelect && chosenLabels.length > 1) return undefined;
      lines.push(`- 问题：${q.question}\n  用户回答：${chosenLabels.join("；")}`);
    }
    return lines.join("\n");
  };

  return { request, decode };
}

export class AgyDesktopRuntime implements AgentBackend {
  readonly kind = AGY_DESKTOP_KIND;
  readonly archivedCatalogSupported = true;

  readonly #options: AgyDesktopRuntimeOptions;
  readonly #paths: AgyDesktopPaths;
  readonly #bridge: AgyDesktopBridgeServer;
  readonly #aliasFile: string;

  readonly #active = new Map<string, ActiveDesktopSession>();
  readonly #nativeToPublic = new Map<string, string>();
  readonly #aliasToNative = new Map<string, string>();
  readonly #hiddenBusyNativeIds = new Set<string>();
  readonly #hydratedToolKeys = new Map<string, { runtimeId: string; revisionToken: string }>();
  readonly #inflightToolHydrations = new Map<string, InflightToolHydration>();
  #activeHydrationCount = 0;
  #activeHydrationBytes = 0;
  readonly #knownArchivedNativeIds = new Set<string>();
  readonly #annotationFileCache = new Map<
    string,
    { mtimeMs: number; size: number; archived: boolean; permissionPreset?: string | undefined }
  >();

  #globalConfigCache: { mtimeMs: number; size: number; mode: AgyApprovalMode } | undefined;
  #globalConfigBadStat: { mtimeMs: number; size: number } | undefined;
  #globalNativeMode: AgyApprovalMode = "ask";
  #toolStore: ToolContentStore | undefined;
  #externalConversationFilter: ((nativeId: string) => boolean) | undefined;
  #hostId = "local";
  #sink: (event: RuntimeEvent, runtimeId: string) => void = () => {};
  #started = false;
  #stopping = false;
  #pluginError: string | undefined;
  #install: AgyDesktopInstallDetection = { installed: false, dataDirExists: false };
  #catalogComplete = true;
  #hasCatalogHistory = false;
  #needsAppRestartForFirstPluginLoad = false;
  #accountHint: AgyDesktopAccountHint | undefined;
  #launchingApp: Promise<void> | undefined;
  #launchAbort: AbortController | undefined;
  #pollTimer: NodeJS.Timeout | undefined;
  #pollTick = 0;
  #pollingTranscripts = false;
  #pollingAnnotations = false;
  #archiveWritesInFlight = 0;
  #archiveWriteChain: Promise<void> = Promise.resolve();
  #modelCatalog: AgyModelCatalogSnapshot = {
    models: [],
    byId: new Map(),
    byPlaceholder: new Map(),
    fetchedAt: 0,
  };

  onReadyChange?: () => void;
  onCatalogChange?: () => void;
  onArchiveChange?: (sessionId: string, archived: boolean) => void;
  onMetadataChange?: (metadata: RuntimeMetadata) => void;
  onOffline?: (metadata: RuntimeMetadata, reason: string) => void;
  onStatusChange?: (status: AgyDesktopAttach) => void;
  onDiagnostic?: (entry: {
    readonly sessionId?: string | undefined;
    readonly category: string;
    readonly severity: "info" | "warning" | "error";
    readonly message: string;
    readonly detail?: Record<string, string> | undefined;
  }) => void;

  readonly toolContents: ToolContentReader = {
    read: (owner, input, signal) => this.#readToolContent(owner, input, signal),
    cancel: async (owner, readId) => {
      await this.#toolStore?.cancel(owner, readId);
    },
  };

  constructor(options: AgyDesktopRuntimeOptions) {
    this.#options = options;
    this.#externalConversationFilter = options.isExternalConversation;
    this.#paths =
      options.paths ??
      resolveAgyDesktopPaths({
        ...(options.env ? { env: options.env } : {}),
        ...(options.homeDir ? { homeDir: options.homeDir } : {}),
      });
    this.#aliasFile = join(options.stateDir, "agy-desktop-aliases.json");
    this.#bridge = new AgyDesktopBridgeServer({
      endpointFile: this.#paths.endpointFile,
      antigravityDataDir: this.#paths.antigravityDataDir,
      expectedBridgeVersion: AGY_DESKTOP_PLUGIN_SCHEMA_VERSION,
      ...(options.sidecarStaleMs !== undefined ? { sidecarStaleMs: options.sidecarStaleMs } : {}),
      ...(options.log ? { log: options.log } : {}),
      onHook: (input, signal) => this.#handleHook(input, signal),
      onSidecarStatusChange: () => {
        if (this.#bridge.sidecarPresence().online) {
          this.#needsAppRestartForFirstPluginLoad = false;
        }
        this.#notifyStatusAndReady();
      },
    });
  }

  get paths(): AgyDesktopPaths {
    return this.#paths;
  }

  get bridgeUrl(): string | undefined {
    return this.#bridge.url;
  }

  get pid(): number | null {
    return this.#bridge.sidecarPresence().pid ?? null;
  }

  setEventSink(sink: (event: RuntimeEvent, runtimeId: string) => void): void {
    this.#sink = sink;
  }

  setToolContentStore(store: ToolContentStore, hostId: string): void {
    this.#toolStore = store;
    this.#hostId = hostId;
  }

  setExternalConversationFilter(filter: ((nativeId: string) => boolean) | undefined): void {
    this.#externalConversationFilter = filter;
  }

  handleRemoteDevicesUnreachable(): void {
    if (this.#options.hasRemoteDevice && this.#options.hasRemoteDevice()) return;
    for (const session of this.#active.values()) {
      if (session.pendingInteractions.size === 0) continue;
      this.#clearPendingInteractions(session, "disconnected");
      this.#publishMetadata(session);
    }
  }

  status(): AgyDesktopAttach {
    if (!this.#started || this.#stopping) {
      return { state: "closed", reason: "Antigravity Desktop 接入已停用" };
    }
    if (this.#pluginError) {
      return { state: "error", reason: this.#pluginError.slice(0, 256) };
    }
    const presence = this.#bridge.sidecarPresence();
    if (presence.online) {
      if (!presence.agentapiAvailable) {
        return { state: "error", reason: "Sidecar 已连接，但未在环境中检测到 agentapi" };
      }
      return {
        state: "attached",
        reason: presence.pid !== undefined ? `Sidecar 已连接（PID ${presence.pid}）` : "Sidecar 已连接",
      };
    }
    if (this.#launchingApp) {
      return { state: "closed", reason: "正在启动 Antigravity Desktop…" };
    }
    if (this.#needsAppRestartForFirstPluginLoad) {
      return {
        state: "closed",
        reason: "检测到 Antigravity Desktop 已在运行，首次启用插件请重启一次 Antigravity App",
      };
    }
    if (!this.#install.installed || (!this.#install.appPath && !this.#install.agentapiPath)) {
      return {
        state: "notInstalled",
        reason: this.#hasCatalogHistory
          ? "未检测到本机 Antigravity Desktop 应用（仅保留本地历史记录）"
          : "未检测到本机 Antigravity Desktop 应用",
      };
    }
    return {
      state: "closed",
      reason: "Antigravity Desktop 未运行（发起对话时将自动启动）",
    };
  }

  sidecarPid(): number | null {
    const presence = this.#bridge.sidecarPresence();
    return presence.online && typeof presence.pid === "number" ? presence.pid : null;
  }

  isReady(): boolean {
    if (!this.#started || this.#stopping || this.#pluginError) return false;
    return Boolean(this.#install.installed || this.#bridge.sidecarPresence().online || this.#hasCatalogHistory);
  }

  canLaunch(): boolean {
    if (!this.#started || this.#stopping || this.#pluginError) return false;
    return Boolean(this.#install.appPath || this.#bridge.sidecarPresence().online);
  }

  catalogComplete(): boolean {
    return this.#catalogComplete;
  }

  ownsRuntime(runtimeId: string): boolean {
    return this.#active.has(runtimeId);
  }

  /** Host-local authority check; never inferred from the snapshot's own source fields. */
  conversationSource(runtimeId: string, sessionId: string): SessionSourceEpoch | undefined {
    if (!this.#started || this.#stopping) return undefined;
    const session = this.#active.get(runtimeId);
    if (!session || session.closing || session.publicId !== sessionId) return undefined;
    return session.source.published().version;
  }

  directoryEntries(): RuntimeMetadata[] {
    return [...this.#active.values()].filter(session => !session.closing).map(session => this.#metadata(session));
  }

  async start(): Promise<void> {
    if (this.#started) return;
    this.#stopping = false;
    this.#pluginError = undefined;
    await this.#loadAliases();
    await this.#refreshInstall();
    let freshlyEnabled = false;
    try {
      const installRes = await installOrUpdateAgyDesktopPlugin(this.#paths, {
        ...(this.#options.platform ? { platform: this.#options.platform } : {}),
        ...(this.#install.appPath ? { appPath: this.#install.appPath } : {}),
      });
      freshlyEnabled = installRes.freshlyEnabled;
    } catch (error) {
      this.#pluginError = error instanceof Error ? error.message : String(error);
      this.#started = true;
      this.#notifyStatusAndReady();
      return;
    }
    await this.#bridge.start();
    if (freshlyEnabled && !this.#bridge.sidecarPresence().online) {
      this.#needsAppRestartForFirstPluginLoad = await this.#checkDesktopProcessRunning();
    }
    const initialDb = readAgyDesktopCatalogFromDb({
      antigravityDataDir: this.#paths.antigravityDataDir,
      geminiConfigDir: this.#paths.geminiConfigDir,
    });
    this.#hasCatalogHistory = initialDb.records.length > 0;
    this.#knownArchivedNativeIds.clear();
    this.#annotationFileCache.clear();
    this.#globalConfigCache = undefined;
    this.#globalConfigBadStat = undefined;
    this.#globalNativeMode = "ask";
    await this.#refreshGlobalNativeConfig();
    for (const [nativeId, annot] of readAllAgyConversationAnnotations(this.#paths.antigravityDataDir)) {
      if (annot.archived) this.#knownArchivedNativeIds.add(nativeId);
    }
    this.#pollTick = 0;
    this.#started = true;

    const pollMs = Math.max(250, this.#options.transcriptPollMs ?? DEFAULT_TRANSCRIPT_POLL_MS);
    this.#pollTimer = setInterval(() => {
      void this.#pollActiveTranscripts();
    }, pollMs);
    this.#pollTimer.unref?.();

    this.#notifyStatusAndReady();
    void this.#loadModelCatalog(true);
    this.onCatalogChange?.();
  }

  async stop(options?: { disablePlugin?: boolean }): Promise<void> {
    if (!this.#started && !this.#bridge.isRunning) return;
    this.#stopping = true;
    this.#launchAbort?.abort();
    this.#launchAbort = undefined;
    if (this.#pollTimer) {
      clearInterval(this.#pollTimer);
      this.#pollTimer = undefined;
    }

    for (const session of [...this.#active.values()]) {
      this.#clearPendingInteractions(session, "owner_closed");
      this.#rejectQueuedMessages(session, "Antigravity Desktop 接入已关闭");
      session.tasks?.dispose();
      session.source.flushPending();
      this.onOffline?.(this.#metadata(session), "backend_stopped");
    }
    for (const inflight of this.#inflightToolHydrations.values()) {
      inflight.abortReason ??= "stopped";
      if (!inflight.abortController.signal.aborted) {
        inflight.abortController.abort();
      }
      void inflight.rollbackStorePart?.();
    }
    this.#active.clear();
    this.#nativeToPublic.clear();
    this.#hiddenBusyNativeIds.clear();
    this.#hydratedToolKeys.clear();
    this.#inflightToolHydrations.clear();
    this.#knownArchivedNativeIds.clear();
    this.#annotationFileCache.clear();
    this.#globalConfigCache = undefined;
    this.#globalConfigBadStat = undefined;
    this.#globalNativeMode = "ask";
    this.#needsAppRestartForFirstPluginLoad = false;

    await this.#bridge.stop();
    if (options?.disablePlugin) {
      await disableAgyDesktopPlugin(this.#paths).catch(() => {});
    }
    await this.#launchingApp?.catch(() => {});
    this.#started = false;
    this.#stopping = false;
    this.#notifyStatusAndReady();
  }

  async refreshInstallState(): Promise<AgyDesktopAttach> {
    await this.#refreshInstall();
    if (this.#needsAppRestartForFirstPluginLoad && !this.#bridge.sidecarPresence().online) {
      this.#needsAppRestartForFirstPluginLoad = await this.#checkDesktopProcessRunning();
    }
    this.#notifyStatusAndReady();
    return this.status();
  }

  async openDesktopApp(): Promise<void> {
    await this.#refreshInstall();
    await this.#launchDesktopAppOnly();
  }

  async ensureSidecarReady(signal?: AbortSignal): Promise<void> {
    if (!this.#started || this.#stopping) {
      throw new ActivationError("agent_unsupported", "Antigravity Desktop 接入尚未启用");
    }
    if (this.#pluginError) {
      throw new ActivationError("agent_unsupported", this.#pluginError);
    }
    const current = this.#bridge.sidecarPresence();
    if (current.online && current.agentapiAvailable) return;

    await this.#refreshInstall();
    if (!current.online && this.#needsAppRestartForFirstPluginLoad) {
      const stillRunning = await this.#checkDesktopProcessRunning();
      if (!stillRunning) {
        this.#needsAppRestartForFirstPluginLoad = false;
        this.#notifyStatusAndReady();
      } else {
        const quickDeadline = Date.now() + Math.min(3_000, Math.max(400, this.#options.launchTimeoutMs ?? 3_000));
        while (Date.now() < quickDeadline) {
          signal?.throwIfAborted();
          const p = this.#bridge.sidecarPresence();
          if (p.online && p.agentapiAvailable) {
            this.#needsAppRestartForFirstPluginLoad = false;
            return;
          }
          await delay(150, undefined, signal ? { signal } : undefined);
        }
        throw new ActivationError(
          "spawn_failed",
          "检测到 Antigravity Desktop 在首次启用插件前已打开，请关闭并重新打开一次 Antigravity App 后再试",
        );
      }
    }
    if (!current.online) {
      await this.#bridge.ensureEndpointFile().catch(() => {});
      const appRunning = await this.#checkDesktopProcessRunning();
      if (appRunning) {
        // Antigravity Desktop is already open, but the Sidecar stopped polling (e.g., after a sidecar_manager config update).
        // Refreshing the managed plugin config & sidecar manifest nudges sidecar_manager to relaunch bridge.mjs,
        // whereas `open -g -a Antigravity.app` alone is a no-op for an already running macOS app.
        this.#recordDiagnostic({
          category: "backend.transport",
          severity: "warning",
          message: "Antigravity Desktop Sidecar offline while app is running; refreshing plugin config to wake sidecar",
        });
        try {
          await installOrUpdateAgyDesktopPlugin(this.#paths, {
            ...(this.#options.platform ? { platform: this.#options.platform } : {}),
            ...(this.#install.appPath ? { appPath: this.#install.appPath } : {}),
          });
          await this.#bridge.ensureEndpointFile();
        } catch (error) {
          this.#options.log?.(
            `Antigravity Desktop Sidecar 自动唤醒写入失败: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      } else {
        await this.#launchDesktopAppOnly(signal);
      }
    }

    const totalWaitMs = Math.max(2_000, this.#options.launchTimeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS);
    const startedAt = Date.now();
    const deadline = startedAt + totalWaitMs;
    let launchedFallback = false;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      const presence = this.#bridge.sidecarPresence();
      if (presence.online && presence.agentapiAvailable) return;
      if (presence.online && !presence.agentapiAvailable) {
        throw new ActivationError("agent_unsupported", "Antigravity Desktop Sidecar 已连接，但未检测到 agentapi");
      }
      if (!launchedFallback && !current.online && Date.now() - startedAt >= Math.min(4_000, Math.floor(totalWaitMs / 2))) {
        launchedFallback = true;
        if (!(await this.#checkDesktopProcessRunning())) {
          await this.#launchDesktopAppOnly(signal).catch(() => {});
        }
      }
      await delay(200, undefined, signal ? { signal } : undefined);
    }
    this.#recordDiagnostic({
      category: "backend.transport",
      severity: "error",
      message: "Timed out waiting for Antigravity Desktop Sidecar connection",
      detail: {
        launchTimeoutMs: String(totalWaitMs),
        installed: String(this.#install.installed),
      },
    });
    throw new ActivationError(
      "spawn_failed",
      "等待 Antigravity Desktop Sidecar 连接超时，请确认已打开 Antigravity App（首次启用插件需重启一次 App）",
    );
  }

  async readRunningSessions(): Promise<NativeRunningSession[]> {
    const db = readAgyDesktopCatalogFromDb({
      antigravityDataDir: this.#paths.antigravityDataDir,
      geminiConfigDir: this.#paths.geminiConfigDir,
    });
    const running = new Map<string, NativeRunningSession>();
    for (const rec of db.records) {
      if (rec.notFullyIdle) {
        const publicId = this.#nativeToPublic.get(rec.nativeId) ?? rec.summary.sessionId;
        running.set(publicId, {
          sessionId: publicId,
          ...(rec.summary.name ? { name: rec.summary.name } : {}),
        });
      }
    }
    for (const session of this.#active.values()) {
      if (session.turnActive) {
        running.set(session.publicId, {
          sessionId: session.publicId,
          ...(session.row.name ? { name: session.row.name } : {}),
        });
      }
    }
    return [...running.values()];
  }

  async catalog(archived = false): Promise<AgentSessionSummary[]> {
    const result = await this.catalogCoverage(archived);
    return result.sessions;
  }

  knownSessionIdentities(sessionId: string): readonly string[] {
    const ids = new Set<string>([sessionId]);
    const nativeId = this.#resolveNativeIdForSessionId(sessionId);
    if (nativeId) {
      ids.add(publicAgyDesktopId(nativeId));
      const bound = this.#nativeToPublic.get(nativeId);
      if (bound) ids.add(bound);
      for (const [alias, target] of this.#aliasToNative) {
        if (target === nativeId) ids.add(alias);
      }
    }
    return [...ids];
  }

  async catalogCoverage(archived = false): Promise<{ sessions: AgentSessionSummary[]; complete: boolean }> {
    const dbResult = readAgyDesktopCatalogFromDb({
      antigravityDataDir: this.#paths.antigravityDataDir,
      geminiConfigDir: this.#paths.geminiConfigDir,
      archived,
    });
    if (!archived) {
      this.#catalogComplete = dbResult.complete;
    }
    if (dbResult.records.length > 0 && !this.#hasCatalogHistory) {
      this.#hasCatalogHistory = true;
      this.onReadyChange?.();
    }

    const byId = new Map<string, AgentSessionSummary>();
    for (const rec of dbResult.records) {
      const boundPublicId = this.#nativeToPublic.get(rec.nativeId);
      if (boundPublicId) {
        const active = this.#active.get(boundPublicId);
        if (active) {
          byId.set(boundPublicId, {
            ...active.row,
            archived,
            name: active.row.name ?? rec.summary.name,
            modifiedAt: Math.max(active.row.modifiedAt, rec.summary.modifiedAt),
            messageCount: Math.max(active.row.messageCount, rec.summary.messageCount),
          });
          continue;
        }
      }
      byId.set(rec.summary.sessionId, { ...rec.summary, archived });
    }

    for (const [id, session] of this.#active) {
      const sessionArchived = session.nativeId
        ? this.#knownArchivedNativeIds.has(session.nativeId) || session.row.archived === true
        : false;
      if (sessionArchived !== archived) continue;
      if (!byId.has(id) && (!session.nativeId || !byId.has(publicAgyDesktopId(session.nativeId)))) {
        byId.set(id, { ...session.row, archived });
      }
    }

    const sessions = [...byId.values()].sort((a, b) => b.modifiedAt - a.modifiedAt);
    return { sessions, complete: dbResult.complete };
  }

  async setArchived(
    sessionId: string,
    archived: boolean,
    requireCurrent?: (cwd: string, modifiedAt?: number) => void,
  ): Promise<void> {
    if (!isAgyDesktopId(sessionId) && !this.#aliasToNative.has(sessionId)) {
      throw new SessionArchiveError("session_not_found", "不属于 Antigravity Desktop 的会话");
    }
    const nativeId = this.#resolveNativeIdForSessionId(sessionId);
    if (!nativeId) {
      throw new SessionArchiveError("session_not_found", "会话尚未保存，发送首条消息后才能归档");
    }

    await this.#runSerializedArchiveWrite(async () => {
      const directLookup = findAgyDesktopCatalogRecordFromDb({
        antigravityDataDir: this.#paths.antigravityDataDir,
        geminiConfigDir: this.#paths.geminiConfigDir,
        nativeId,
      });
      if (!directLookup.dbReadable) {
        throw new SessionArchiveError("session_conflict", "无法读取 Antigravity Desktop 会话数据库");
      }
      const matchedRecord = directLookup.record;
      const nativeArtifactExists = this.#hasNativeSessionArtifacts(nativeId);
      if (!matchedRecord && !nativeArtifactExists) {
        throw new SessionArchiveError("session_not_found", "未找到对应的 Antigravity Desktop 会话");
      }

      const boundId = this.#nativeToPublic.get(nativeId);
      const active = (boundId ? this.#active.get(boundId) : undefined) ?? this.#active.get(sessionId);
      if (
        active &&
        (active.turnActive ||
          active.creatingConversation ||
          active.pendingInteractions.size > 0 ||
          active.pendingSteers.length > 0 ||
          active.followUpQueue.length > 0)
      ) {
        throw new SessionArchiveError("session_busy", "请等待当前任务完成后再归档");
      }
      if (archived && (matchedRecord?.notFullyIdle || this.#hiddenBusyNativeIds.has(nativeId))) {
        throw new SessionArchiveError("session_busy", "请等待电脑端 Antigravity Desktop 完成当前任务后再归档");
      }

      if (requireCurrent) {
        if (!matchedRecord || active || this.#hiddenBusyNativeIds.has(nativeId) || matchedRecord.notFullyIdle) {
          throw new SessionArchiveError("session_busy", "Antigravity Desktop 会话在线或状态无法核对");
        }
        requireCurrent(matchedRecord.summary.cwd, matchedRecord.summary.modifiedAt);
      }

      const currentAnnot = readAgyConversationAnnotation(this.#paths.antigravityDataDir, nativeId);
      if (currentAnnot.archived !== archived) {
        await this.#persistNativeArchived(
          nativeId,
          archived,
          matchedRecord?.summary.name ?? active?.row.name,
        );
      }

      await this.#recordKnownArchivedState(nativeId, archived);

      if (active) {
        active.row = { ...active.row, archived };
        if (archived) {
          this.#detachArchivedSessionView(active);
          return;
        }
      }
      this.onCatalogChange?.();
    });
  }

  async #refreshGlobalNativeConfig(): Promise<AgyApprovalMode> {
    const info = await stat(this.#paths.configFile).catch((error: NodeJS.ErrnoException) => {
      if (error?.code === "ENOENT") return null;
      return undefined;
    });
    if (info === null) {
      this.#globalConfigCache = undefined;
      this.#globalConfigBadStat = undefined;
      this.#globalNativeMode = "ask";
      return "ask";
    }
    if (info === undefined) {
      return this.#globalNativeMode;
    }
    if (
      this.#globalConfigCache &&
      this.#globalConfigCache.mtimeMs === info.mtimeMs &&
      this.#globalConfigCache.size === info.size
    ) {
      this.#globalNativeMode = this.#globalConfigCache.mode;
      return this.#globalNativeMode;
    }
    if (
      this.#globalConfigBadStat &&
      this.#globalConfigBadStat.mtimeMs === info.mtimeMs &&
      this.#globalConfigBadStat.size === info.size
    ) {
      return this.#globalNativeMode;
    }
    try {
      const raw = await readFile(this.#paths.configFile, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      const mode = parseDesktopNativeApprovalMode(parsed);
      this.#globalConfigCache = { mtimeMs: info.mtimeMs, size: info.size, mode };
      this.#globalConfigBadStat = undefined;
      this.#globalNativeMode = mode;
      return mode;
    } catch (error) {
      this.#globalConfigBadStat = { mtimeMs: info.mtimeMs, size: info.size };
      this.#recordDiagnostic({
        category: "backend.config",
        severity: "warning",
        message: "Failed to parse Antigravity Desktop userSettings; retaining last verified native approval mode",
        detail: {
          error: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200),
        },
      });
      return this.#globalNativeMode;
    }
  }

  async #refreshConversationPreset(nativeId: string | undefined): Promise<string | undefined> {
    if (!nativeId || !isAgyConversationId(nativeId)) return undefined;
    const fileName = `${nativeId}.pbtxt`;
    const fullPath = join(this.#paths.antigravityDataDir, "annotations", fileName);
    const info = await stat(fullPath).catch((error: NodeJS.ErrnoException) => {
      if (error?.code === "ENOENT") return null;
      return undefined;
    });
    const cached = this.#annotationFileCache.get(fileName);
    if (info === null) {
      this.#annotationFileCache.delete(fileName);
      return undefined;
    }
    if (info === undefined) {
      return cached?.permissionPreset;
    }
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
      return cached.permissionPreset;
    }
    try {
      const text = await readFile(fullPath, "utf8");
      const parsed = parseAgyConversationAnnotationText(text);
      this.#annotationFileCache.set(fileName, {
        mtimeMs: info.mtimeMs,
        size: info.size,
        archived: parsed.archived,
        ...(parsed.permissionPreset ? { permissionPreset: parsed.permissionPreset } : {}),
      });
      return parsed.permissionPreset;
    } catch {
      return cached?.permissionPreset;
    }
  }

  async #resolveNativeApprovalMode(nativeId?: string): Promise<AgyApprovalMode> {
    const [globalMode, convPreset] = await Promise.all([
      this.#refreshGlobalNativeConfig(),
      this.#refreshConversationPreset(nativeId),
    ]);
    return parseDesktopPermissionPreset(convPreset) ?? globalMode;
  }

  async #syncSessionNativeApprovalMode(session: ActiveDesktopSession): Promise<AgyApprovalMode> {
    const nextNativeMode = await this.#resolveNativeApprovalMode(session.nativeId);
    if (session.nativeApprovalMode !== nextNativeMode) {
      session.nativeApprovalMode = nextNativeMode;
      if (!session.closing && this.#active.get(session.publicId) === session) {
        this.#publishMetadata(session);
      }
    }
    return nextNativeMode;
  }

  async sessionConfiguration(cwd: string): Promise<SessionConfigurationCatalog> {
    await this.#assertValidDirectory(cwd);
    const [catalog, nativeMode] = await Promise.all([
      this.#loadModelCatalog(),
      this.#refreshGlobalNativeConfig(),
    ]);
    const permissions = agyDesktopPermissionMetadata(AGY_DESKTOP_NATIVE_APPROVAL, nativeMode).permissionManagement!.settings;
    const notice =
      this.#accountHint === "unauthenticated"
        ? "尚未检测到 Antigravity Desktop 登录态，请先在电脑端完成登录"
        : this.#accountHint === "quota_exhausted"
          ? "当前账号的所有模型额度已用尽，请检查电脑端订阅或切换账号"
          : undefined;
    return {
      binding: "agy-desktop-v2",
      defaults: {
        ...(catalog.defaultModelId ? { model: catalog.defaultModelId } : {}),
        permissions: { [AGY_APPROVAL_SETTING]: AGY_DESKTOP_NATIVE_APPROVAL },
      },
      models: catalog.models.map(m => ({ value: m.value, label: m.label, thinking: [] })),
      permissions,
      ...(notice ? { notice } : {}),
    };
  }

  async readSessionEntry(runtimeId: string, sessionId: string, entryId: string): Promise<RemoteSessionEntry | undefined> {
    if (runtimeId !== sessionId) return undefined;
    return this.#active.get(runtimeId)?.source.entry(entryId);
  }

  async readTranscript(
    target: { sessionId: string; cwd: string; archived?: boolean },
    limit: number,
  ): Promise<NativeTranscript | undefined> {
    const nativeId = this.#resolveNativeIdForSessionId(target.sessionId);
    if (!nativeId) return undefined;
    const directLookup = findAgyDesktopCatalogRecordFromDb({
      antigravityDataDir: this.#paths.antigravityDataDir,
      geminiConfigDir: this.#paths.geminiConfigDir,
      nativeId,
    });
    if (!directLookup.dbReadable) return undefined;
    if (directLookup.record) {
      if (!sameWorkspaceCwd(directLookup.record.summary.cwd, target.cwd)) return undefined;
      if (target.archived !== undefined && directLookup.record.archived !== target.archived) return undefined;
    } else if (target.archived !== undefined) {
      const annot = readAgyConversationAnnotation(this.#paths.antigravityDataDir, nativeId);
      if (annot.archived !== target.archived) return undefined;
    }
    const projected = await readAndProjectAgyDesktopTranscript({
      antigravityDataDir: this.#paths.antigravityDataDir,
      nativeId,
      sessionId: target.sessionId,
      hostId: this.#hostId,
      toolContentReadable: false,
    });
    if (projected.entries.length === 0) return undefined;
    const messages: TranscriptMessage[] = [];
    for (const entry of projected.entries) {
      const msg = entry.data.message as ChatMessage | undefined;
      if (!msg || (msg.role !== "user" && msg.role !== "assistant")) continue;
      const textParts = msg.content
        .filter((part): part is Extract<ChatMessage["content"][number], { type: "text" }> => part.type === "text")
        .map(part => part.text.trim())
        .filter(Boolean);
      if (textParts.length > 0) {
        messages.push({ role: msg.role, text: textParts.join("\n") });
      }
    }
    const firstUser = messages.find(m => m.role === "user")?.text ?? null;
    return {
      availability: "verified",
      messages: messages.slice(-Math.max(1, limit)),
      firstMessage: firstUser,
      truncated: messages.length > limit,
    };
  }

  syncNotifications(runtimeId: string): void {
    const session = this.#active.get(runtimeId);
    if (!session) return;
    this.#emit(session, {
      type: "interaction.snapshot",
      requests: [...session.pendingInteractions.values()].map(item => item.request),
    });
  }

  announce(runtimeId?: string): void {
    const targets = runtimeId !== undefined
      ? (this.#active.has(runtimeId) ? [this.#active.get(runtimeId)!] : [])
      : [...this.#active.values()];
    for (const session of targets) {
      this.#announceSession(session);
    }
  }

  async activate(target: AgentActivateTarget, context?: AgentActivateContext): Promise<BackendActivation> {
    if (!this.isReady()) {
      throw new ActivationError("agent_unsupported", this.status().reason ?? "Antigravity Desktop 当前不可用");
    }
    const { approvalPolicy, modelId } = chosenConfiguration(context?.configuration);
    const modelCatalog = await this.#loadModelCatalog();
    if (modelId && modelCatalog.byId.size > 0 && !modelCatalog.byId.has(modelId)) {
      throw new ActivationError("agent_unsupported", `当前 Antigravity 账号不支持模型 ${modelId}`);
    }
    const effectiveModelId = modelId ?? modelCatalog.defaultModelId;
    context?.requireCurrent?.();

    if (target.type === "resume") {
      if (!isAgyDesktopId(target.sessionId)) {
        throw new ActivationError("session_not_found", "不属于 Antigravity Desktop 的会话");
      }
      const resolvedNativeId = this.#resolveNativeIdForSessionId(target.sessionId);
      if (resolvedNativeId) {
        this.#hiddenBusyNativeIds.delete(resolvedNativeId);
        const alreadyBoundPublicId = this.#nativeToPublic.get(resolvedNativeId);
        if (alreadyBoundPublicId && this.#active.has(alreadyBoundPublicId)) {
          const existing = this.#active.get(alreadyBoundPublicId)!;
          return { sessionId: existing.publicId, spawnMode: "headless" };
        }
      }
      if (this.#active.has(target.sessionId)) {
        return { sessionId: target.sessionId, spawnMode: "headless" };
      }

      const nativeId = resolvedNativeId ?? nativeAgyDesktopId(target.sessionId)!;
      const directLookup = findAgyDesktopCatalogRecordFromDb({
        antigravityDataDir: this.#paths.antigravityDataDir,
        geminiConfigDir: this.#paths.geminiConfigDir,
        nativeId,
      });
      const matchedRecord = directLookup.record;
      const nativeArtifactExists = this.#hasNativeSessionArtifacts(nativeId);
      if (!matchedRecord && !nativeArtifactExists) {
        throw new ActivationError(
          directLookup.dbReadable ? "session_not_found" : "spawn_failed",
          "未找到对应的 Antigravity Desktop 会话",
        );
      }

      const wasArchivedBeforePreflight =
        matchedRecord?.archived === true ||
        readAgyConversationAnnotation(this.#paths.antigravityDataDir, nativeId).archived;
      if (!wasArchivedBeforePreflight) {
        const alreadyBoundPublicId = this.#nativeToPublic.get(nativeId);
        if (alreadyBoundPublicId && this.#active.has(alreadyBoundPublicId)) {
          return { sessionId: alreadyBoundPublicId, spawnMode: "headless" };
        }
      }

      const activation: BackendActivation = { sessionId: target.sessionId, spawnMode: "headless" };
      await context?.onCreated?.(activation);
      context?.requireCurrent?.();

      const resumed = await this.#runSerializedArchiveWrite(async () => {
        context?.requireCurrent?.();
        const currentNativeId =
          this.#resolveNativeIdForSessionId(target.sessionId) ?? nativeAgyDesktopId(target.sessionId)!;
        this.#hiddenBusyNativeIds.delete(currentNativeId);
        const alreadyBound = this.#nativeToPublic.get(currentNativeId);
        if (alreadyBound && this.#active.has(alreadyBound)) {
          return { existingId: alreadyBound, unarchived: false };
        }
        if (this.#active.has(target.sessionId)) {
          return { existingId: target.sessionId, unarchived: false };
        }

        const latestLookup = findAgyDesktopCatalogRecordFromDb({
          antigravityDataDir: this.#paths.antigravityDataDir,
          geminiConfigDir: this.#paths.geminiConfigDir,
          nativeId: currentNativeId,
        });
        const record = latestLookup.record ?? matchedRecord;
        if (!record && !this.#hasNativeSessionArtifacts(currentNativeId)) {
          throw new ActivationError(
            latestLookup.dbReadable ? "session_not_found" : "spawn_failed",
            "未找到对应的 Antigravity Desktop 会话",
          );
        }

        const wasArchived =
          readAgyConversationAnnotation(this.#paths.antigravityDataDir, currentNativeId).archived ||
          record?.archived === true;
        if (wasArchived) {
          await this.#persistNativeArchived(currentNativeId, false, record?.summary.name);
          await this.#recordKnownArchivedState(currentNativeId, false);
        }

        try {
          context?.requireCurrent?.();
        } catch (error) {
          if (wasArchived) {
            await this.#persistNativeArchived(currentNativeId, true, record?.summary.name).catch(() => undefined);
            await this.#recordKnownArchivedState(currentNativeId, true).catch(() => undefined);
          }
          throw error;
        }

        const cwd = normalizeWorkspaceCwd(
          record?.summary.cwd && existsSync(record.summary.cwd)
            ? record.summary.cwd
            : homedir(),
        );
        const row: AgentSessionSummary = record
          ? { ...record.summary, sessionId: target.sessionId, cwd, archived: false }
          : {
              sessionId: target.sessionId,
              cwd,
              agentKind: AGY_DESKTOP_KIND,
              hostname: localHostname(),
              createdAt: Date.now(),
              modifiedAt: Date.now(),
              messageCount: 0,
              archived: false,
            };

        const nativeApprovalMode = await this.#resolveNativeApprovalMode(currentNativeId);
        const created = this.#createActiveSession({
          publicId: target.sessionId,
          nativeId: currentNativeId,
          row,
          approvalPolicy,
          nativeApprovalMode,
          ...(modelId ? { selectedModelId: modelId } : {}),
          initiallyRunning: record?.notFullyIdle === true,
        });
        return { session: created, unarchived: wasArchived };
      });

      if ("existingId" in resumed && resumed.existingId) {
        return { sessionId: resumed.existingId, spawnMode: "headless" };
      }
      const session = resumed.session!;
      if (resumed.unarchived) {
        this.onArchiveChange?.(target.sessionId, false);
      }
      await this.#syncTranscript(session);
      if (this.#active.get(session.publicId) === session && !session.closing) {
        this.#publishMetadata(session);
        this.#announceSession(session);
        this.onCatalogChange?.();
      }
      return activation;
    }

    // target.type === "new"
    await this.#assertValidDirectory(target.cwd);
    context?.requireCurrent?.();

    let canonicalCwd = resolve(target.cwd);
    try {
      canonicalCwd = realpathSync.native(canonicalCwd);
    } catch {
      // Keep resolved path when realpath is unavailable.
    }
    canonicalCwd = normalizeWorkspaceCwd(canonicalCwd);

    const publicId = publicAgyDesktopId(`new-${randomUUID()}`);
    const now = Date.now();
    const row: AgentSessionSummary = {
      sessionId: publicId,
      cwd: canonicalCwd,
      agentKind: AGY_DESKTOP_KIND,
      hostname: localHostname(),
      createdAt: now,
      modifiedAt: now,
      messageCount: 0,
    };
    const activation: BackendActivation = { sessionId: publicId, spawnMode: "headless" };
    await context?.onCreated?.(activation);
    context?.requireCurrent?.();

    const nativeApprovalMode = await this.#resolveNativeApprovalMode();
    const session = this.#createActiveSession({
      publicId,
      row,
      approvalPolicy,
      nativeApprovalMode,
      ...(effectiveModelId ? { selectedModelId: effectiveModelId } : {}),
      initiallyRunning: false,
    });
    session.source.transaction(() => {
      session.source.reconcile([], null);
      session.source.setAvailability(true, true);
    });
    this.#publishMetadata(session);
    this.#announceSession(session);
    this.onCatalogChange?.();
    return activation;
  }

  dispatchCommand(runtimeId: string, commandId: string, command: RuntimeCommand): CommandDispatch {
    const session = this.#active.get(runtimeId);
    if (!session || !this.#started || this.#stopping) return "offline";
    if (session.closing && command.type !== "session.sync") {
      this.#commandResult(session, commandId, "failure", "session_closing");
      return "handled";
    }

    if (matchesViewExit(command, runtimeId, session.viewGeneration)) {
      this.#detachSessionView(session, commandId);
      return "handled";
    }

    switch (command.type) {
      case "session.close":
        return "unsupported";

      case "session.sync": {
        if (command.sessionId !== runtimeId) {
          this.#commandResult(session, commandId, "failure", "session_mismatch");
          return "handled";
        }
        session.source.flushPending();
        void this.#syncSessionNativeApprovalMode(session);
        this.#emit(
          session,
          session.preparer.select({
            entries: session.entries,
            sessionId: runtimeId,
            leafId: session.entries.at(-1)?.entryId ?? null,
            request: command,
            source: session.source.published(),
            revision: session.sourceRevision,
          }),
        );
        this.#announceSession(session);
        this.#commandResult(session, commandId, "success");
        return "handled";
      }

      case "permissions.update": {
        if (command.settingId !== AGY_APPROVAL_SETTING || !isAgyDesktopApprovalPolicy(command.value)) {
          this.#commandResult(session, commandId, "failure", "configuration_unavailable");
          return "handled";
        }
        if (session.approvalPolicy !== command.value) {
          session.approvalPolicy = command.value;
          this.#publishMetadata(session);
          if (command.value === AGY_DESKTOP_NATIVE_APPROVAL) {
            void this.#syncSessionNativeApprovalMode(session);
          }
        }
        this.#commandResult(session, commandId, "success");
        return "handled";
      }

      case "interaction.respond": {
        const ok = this.#respondToInteraction(session, command);
        this.#commandResult(session, commandId, ok ? "success" : "failure", ok ? undefined : "interaction_changed");
        return "handled";
      }

      case "user_message.cancel": {
        const cancelResult = this.#cancelQueuedMessage(session, command.messageId);
        if (cancelResult === "cancelled") {
          this.#commandResult(session, commandId, "cancelled");
        } else if (cancelResult === "already_delivered") {
          this.#emit(session, { type: "command.result", commandId, status: "already_delivered", ok: false });
        } else {
          this.#commandResult(session, commandId, "not_cancelable");
        }
        return "handled";
      }

      case "user_message": {
        this.#submitUserMessage(session, commandId, command);
        return "handled";
      }

      case "stop": {
        this.#requestStopTurn(session, commandId);
        return "handled";
      }

      case "slash.execute": {
        if (command.name !== "model") return "unsupported";
        const requested = command.args.trim();
        if (!requested || !/^[a-zA-Z0-9._:@/-]{1,128}$/u.test(requested)) {
          this.#commandResult(session, commandId, "failure", "请指定有效的模型 ID");
          return "handled";
        }
        void this.#loadModelCatalog().then(catalog => {
          if (this.#active.get(session.publicId) !== session || session.closing) return;
          if (catalog.byId.size > 0 && !catalog.byId.has(requested)) {
            this.#commandResult(session, commandId, "failure", `未知或不可用的模型：${requested}`);
            return;
          }
          const entry = catalog.byId.get(requested);
          session.selectedModelId = requested;
          session.model = {
            provider: "Antigravity",
            id: requested,
            name: entry?.label ?? requested,
          };
          this.#publishMetadata(session);
          this.#commandResult(session, commandId, "success");
        });
        return "handled";
      }

      default:
        return "unsupported";
    }
  }

  #createActiveSession(params: {
    publicId: string;
    nativeId?: string | undefined;
    row: AgentSessionSummary;
    approvalPolicy: AgyDesktopApprovalPolicy;
    nativeApprovalMode: AgyApprovalMode;
    selectedModelId?: string | undefined;
    initiallyRunning: boolean;
  }): ActiveDesktopSession {
    const source = new RecoverableSessionSource(
      params.publicId,
      event => this.#sink(event, params.publicId),
      { coalesceMs: 40 },
    );
    const initialModelEntry = params.selectedModelId ? this.#modelCatalog.byId.get(params.selectedModelId) : undefined;
    const session: ActiveDesktopSession = {
      publicId: params.publicId,
      ...(params.nativeId ? { nativeId: params.nativeId } : {}),
      row: { ...params.row },
      entries: [],
      liveTranscriptMessages: new Map(),
      tools: new Map(),
      transcriptReader: new AgyDesktopTranscriptReader(),
      source,
      preparer: new SessionSyncPreparer(),
      receipts: new Map(),
      optimisticSends: [],
      remotePromptNorms: new Set(),
      matchedSteps: new Map(),
      pendingSteers: [],
      followUpQueue: [],
      deliveries: Map.prototype ? new Map() : new Map(),
      pendingQuestionnaireInjections: [],
      pendingInteractions: new Map(),
      pendingStopCommands: new Set(),
      pendingTurnCommands: new Set(),
      approvalPolicy: params.approvalPolicy,
      nativeApprovalMode: params.nativeApprovalMode,
      ...(params.selectedModelId ? { selectedModelId: params.selectedModelId } : {}),
      ...(params.selectedModelId
        ? {
            model: {
              provider: "Antigravity",
              id: params.selectedModelId,
              name: initialModelEntry?.label ?? params.selectedModelId,
            },
          }
        : {}),
      viewGeneration: randomUUID(),
      turnActive: params.initiallyRunning,
      remoteTurnActive: false,
      remoteAwaitingTurnStart: false,
      ...(params.initiallyRunning ? { turnId: randomUUID(), turnStartedAt: Date.now() } : { turnStartedAt: 0 }),
      turnStopping: false,
      creatingConversation: false,
      syncingTranscript: false,
      sourceRevision: 0,
      closing: false,
    };

    this.#active.set(params.publicId, session);
    if (params.nativeId) {
      this.#bindNativeConversation(session, params.nativeId);
    }
    return session;
  }

  #bindNativeConversation(session: ActiveDesktopSession, nativeId: string): void {
    session.nativeId = nativeId;
    this.#nativeToPublic.set(nativeId, session.publicId);
    if (session.publicId !== publicAgyDesktopId(nativeId)) {
      this.#aliasToNative.set(session.publicId, nativeId);
      void this.#saveAliases();
    }
    if (!session.tasks) {
      const brainDir = join(this.#paths.antigravityDataDir, "brain");
      const tasks = new AgyAgentTasks(nativeId, {
        brainDir,
        connectedAtMs: Date.now(),
        ...(this.#options.taskPollMs !== undefined ? { pollMs: this.#options.taskPollMs } : {}),
        onChange: next => {
          if (this.#active.get(session.publicId) === session && !this.#stopping && !session.closing) {
            this.#emit(session, { type: "execution.tasks", tasks: next });
          }
        },
      });
      tasks.setTurnRunning(session.turnActive);
      session.tasks = tasks;
    }
  }

  #resolveNativeIdForSessionId(sessionId: string): string | undefined {
    const aliased = this.#aliasToNative.get(sessionId);
    if (aliased) return aliased;
    const active = this.#active.get(sessionId);
    if (active?.nativeId) return active.nativeId;
    const candidate = nativeAgyDesktopId(sessionId);
    if (candidate && !candidate.startsWith("new-")) return candidate;
    return undefined;
  }

  #metadata(session: ActiveDesktopSession): RuntimeMetadata {
    const hasPendingInteraction = session.pendingInteractions.size > 0;
    const status = hasPendingInteraction
      ? "waiting_local_interaction"
      : session.turnActive
        ? "running"
        : "idle";
    return {
      runtimeId: session.publicId,
      sessionId: session.publicId,
      name: "Antigravity Desktop",
      cwd: session.row.cwd,
      hostname: session.row.hostname,
      ...(session.row.name ? { sessionName: session.row.name } : {}),
      status,
      sessionGraphSync: true,
      sessionLeafId: session.entries.at(-1)?.entryId ?? null,
      ...(session.model ? { model: session.model } : {}),
      ...(session.contextUsage ? { contextUsage: session.contextUsage } : {}),
      ...agyDesktopPermissionMetadata(session.approvalPolicy, session.nativeApprovalMode),
      currentTurnConfigurationSupported: false,
      steerSupported: true,
    };
  }

  #announceSession(session: ActiveDesktopSession): void {
    const modelCommand: RuntimeSlashCommand = {
      name: "model",
      description: "切换当前会话使用的模型",
      source: "builtin",
      argument: this.#modelCatalog.models.length > 0
        ? {
            kind: "select",
            required: true,
            options: this.#modelCatalog.models.map(m => ({ value: m.value, label: m.label })),
          }
        : { kind: "text", required: true, hint: "<model-id>" },
    };
    this.#emit(session, {
      type: "runtime.capabilities",
      capabilities: { commands: [modelCommand, exitViewCapability(session.viewGeneration)] },
    });
    this.#emit(session, {
      type: "delivery.snapshot",
      items: [...session.deliveries.values()].map(({ queueId, text, delivery, state, error }) => ({
        queueId,
        text,
        delivery,
        state,
        ...(error ? { error } : {}),
      })),
      complete: session.deliveries.size < 96,
    });
    this.syncNotifications(session.publicId);
    if (session.tasks) {
      this.#emit(session, { type: "execution.tasks", tasks: session.tasks.snapshot() });
      session.tasks.scheduleRefresh(0);
    }
  }

  #emit(session: ActiveDesktopSession, event: RuntimeEvent): void {
    this.#sink(event, session.publicId);
  }

  #publishMetadata(session: ActiveDesktopSession): void {
    this.onMetadataChange?.(this.#metadata(session));
  }

  #commandResult(
    session: ActiveDesktopSession,
    commandId: string,
    status: ReceiptStatus | "not_cancelable" | "message_id_conflict" | "already_delivered",
    error?: string,
  ): void {
    this.#emit(session, {
      type: "command.result",
      commandId,
      status,
      ok: ["pending", "success", "cancelled", "already_delivered"].includes(status),
      ...(error ? { error } : {}),
    });
  }

  #publishDelivery(session: ActiveDesktopSession, item: QueuedPrompt, state: QueueEvent["state"], error?: string): void {
    const event: QueueEvent = {
      type: "message.queued",
      queueId: item.id,
      text: item.displayText.slice(0, 4096),
      delivery: item.delivery,
      state,
      ...(error ? { error } : {}),
    };
    session.deliveries.set(item.id, event);
    if (session.deliveries.size > 96) {
      const oldest = [...session.deliveries.entries()].find(([, v]) => v.state !== "accepted");
      if (oldest) session.deliveries.delete(oldest[0]);
      else session.deliveries.delete(session.deliveries.keys().next().value!);
    }
    this.#emit(session, event);
  }

  #teardownSessionToolContent(session: ActiveDesktopSession): void {
    for (const inflight of this.#inflightToolHydrations.values()) {
      if (inflight.runtimeId === session.publicId && !inflight.settled) {
        inflight.abortReason ??= "stopped";
        if (!inflight.abortController.signal.aborted) {
          inflight.abortController.abort();
        }
        void inflight.rollbackStorePart?.();
      }
    }
    for (const [key, meta] of [...this.#hydratedToolKeys.entries()]) {
      if (meta.runtimeId === session.publicId) {
        this.#hydratedToolKeys.delete(key);
      }
    }
    if (this.#toolStore) {
      const agent: AgentKey = {
        hostId: this.#hostId,
        agentKind: AGY_DESKTOP_KIND,
        sessionId: session.publicId,
      };
      void this.#toolStore.invalidateAgent(agent).catch(() => undefined);
    }
  }

  #detachSessionView(session: ActiveDesktopSession, commandId: string): void {
    session.closing = true;
    const metadataSnapshot = this.#metadata(session);
    this.#teardownSessionToolContent(session);
    // Do NOT stop the computer's work: release pending hooks back to Desktop native dialogs (`{}`).
    this.#clearPendingInteractions(session, "owner_closed");
    this.#rejectQueuedMessages(session, "已退出手机视图，排队消息已取消");
    if (session.nativeId && session.turnActive) {
      this.#hiddenBusyNativeIds.add(session.nativeId);
    }
    session.tasks?.dispose();
    this.#commandResult(session, commandId, "success");
    session.source.flushPending();
    this.#active.delete(session.publicId);
    if (session.nativeId) {
      this.#nativeToPublic.delete(session.nativeId);
    }
    session.closing = false;
    this.onOffline?.(metadataSnapshot, "session_closed");
    this.onCatalogChange?.();
  }

  #detachArchivedSessionView(session: ActiveDesktopSession): void {
    if (session.closing || this.#active.get(session.publicId) !== session) return;
    session.closing = true;
    const metadataSnapshot = this.#metadata(session);
    this.#teardownSessionToolContent(session);
    this.#clearPendingInteractions(session, "owner_closed");
    this.#rejectQueuedMessages(session, "会话已归档");
    for (const receipt of session.receipts.values()) {
      if (receipt.status === "pending") receipt.status = "unconfirmed";
    }
    for (const cmdId of [...session.pendingTurnCommands]) {
      session.pendingTurnCommands.delete(cmdId);
      this.#commandResult(session, cmdId, "unconfirmed", "会话已归档");
    }
    for (const stopCmdId of [...session.pendingStopCommands]) {
      session.pendingStopCommands.delete(stopCmdId);
      this.#commandResult(session, stopCmdId, "unconfirmed", "会话已归档");
    }
    if (session.nativeId && session.turnActive) {
      this.#hiddenBusyNativeIds.add(session.nativeId);
    }
    session.tasks?.dispose();
    session.source.flushPending();
    this.#active.delete(session.publicId);
    if (session.nativeId) {
      this.#nativeToPublic.delete(session.nativeId);
    }
    session.closing = false;
    this.onOffline?.(metadataSnapshot, "session_archived");
    this.onCatalogChange?.();
  }

  #hasNativeSessionArtifacts(nativeId: string): boolean {
    return Boolean(
      existsSync(join(this.#paths.antigravityDataDir, "brain", nativeId, ".system_generated", "logs", "transcript_full.jsonl")) ||
      existsSync(join(this.#paths.antigravityDataDir, "brain", nativeId, ".system_generated", "logs", "transcript.jsonl")) ||
      existsSync(join(this.#paths.antigravityDataDir, "conversations", `${nativeId}.db`)) ||
      existsSync(join(this.#paths.antigravityDataDir, "conversations", `${nativeId}.pb`)),
    );
  }

  #hasSiblingCliSessionArtifacts(nativeId: string): boolean {
    const siblingCliDir = join(dirname(this.#paths.antigravityDataDir), "antigravity-cli");
    if (isPathInsideDirectory(siblingCliDir, this.#paths.antigravityDataDir)) return false;
    return Boolean(
      existsSync(join(siblingCliDir, "brain", nativeId)) ||
      existsSync(join(siblingCliDir, "conversations", `${nativeId}.db`)) ||
      existsSync(join(siblingCliDir, "conversations", `${nativeId}.pb`)),
    );
  }

  #isForeignCliHook(rootConvId: string, rawConvId: string, input: AgyHookInput): boolean {
    if (typeof input.source === "string" && input.source.trim() === "CORTEX_TRAJECTORY_SOURCE_CLI") {
      return true;
    }
    if (input.transcriptPath?.trim() && !isPathInsideDirectory(input.transcriptPath, this.#paths.antigravityDataDir)) {
      return true;
    }
    if (
      input.artifactDirectoryPath?.trim() &&
      !isPathInsideDirectory(input.artifactDirectoryPath, this.#paths.antigravityDataDir)
    ) {
      return true;
    }
    if (this.#nativeToPublic.has(rootConvId)) {
      return false;
    }
    if (
      this.#externalConversationFilter?.(rootConvId) === true ||
      (rawConvId !== rootConvId && this.#externalConversationFilter?.(rawConvId) === true)
    ) {
      return true;
    }
    if (isAgyCliConversationInDb({ antigravityDataDir: this.#paths.antigravityDataDir, nativeId: rootConvId })) {
      return true;
    }
    if (!this.#hasNativeSessionArtifacts(rootConvId) && this.#hasSiblingCliSessionArtifacts(rootConvId)) {
      return true;
    }
    return false;
  }

  async #runSerializedArchiveWrite<T>(task: () => Promise<T>): Promise<T> {
    this.#archiveWritesInFlight += 1;
    const run = this.#archiveWriteChain.then(task);
    this.#archiveWriteChain = run.then(
      () => undefined,
      () => undefined,
    );
    try {
      return await run;
    } finally {
      this.#archiveWritesInFlight = Math.max(0, this.#archiveWritesInFlight - 1);
    }
  }

  async #recordKnownArchivedState(nativeId: string, archived: boolean): Promise<void> {
    if (archived) this.#knownArchivedNativeIds.add(nativeId);
    else this.#knownArchivedNativeIds.delete(nativeId);
    const fileName = `${nativeId}.pbtxt`;
    const fullPath = join(this.#paths.antigravityDataDir, "annotations", fileName);
    const info = await stat(fullPath).catch(() => undefined);
    if (info) {
      const text = await readFile(fullPath, "utf8").catch(() => undefined);
      if (text !== undefined) {
        const parsed = parseAgyConversationAnnotationText(text);
        this.#annotationFileCache.set(fileName, {
          mtimeMs: info.mtimeMs,
          size: info.size,
          archived,
          ...(parsed.permissionPreset ? { permissionPreset: parsed.permissionPreset } : {}),
        });
      } else {
        this.#annotationFileCache.delete(fileName);
      }
    } else {
      this.#annotationFileCache.delete(fileName);
    }
  }

  async #listLiveHubCandidates(): Promise<Array<{ httpPort: number; csrfToken: string }>> {
    const daemonDir = join(this.#paths.antigravityDataDir, "daemon");
    const files = (await readdir(daemonDir).catch(() => [] as string[]))
      .filter(name => (name.startsWith("hub_") || name.startsWith("ls_")) && name.endsWith(".json"));
    const withStats = await Promise.all(
      files.map(async name => {
        const full = join(daemonDir, name);
        const info = await stat(full).catch(() => undefined);
        return info ? { full, mtimeMs: info.mtimeMs } : undefined;
      }),
    );
    const sorted = withStats
      .filter((item): item is { full: string; mtimeMs: number } => Boolean(item))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    const candidates: Array<{ httpPort: number; csrfToken: string }> = [];
    for (const candidate of sorted) {
      try {
        const rawHub = JSON.parse(await readFile(candidate.full, "utf8")) as Record<string, unknown>;
        if (!isLiveDaemonPid(rawHub.pid)) continue;
        const httpPort = typeof rawHub.httpPort === "number" && rawHub.httpPort > 0 ? rawHub.httpPort : 0;
        const csrfToken = typeof rawHub.csrfToken === "string" ? rawHub.csrfToken.trim() : "";
        if (!httpPort || !csrfToken) continue;
        candidates.push({ httpPort, csrfToken });
      } catch {
        // Ignore unreadable or malformed hub records.
      }
    }
    return candidates;
  }

  async #updateConversationArchivedViaHub(nativeId: string, archived: boolean): Promise<boolean> {
    const candidates = await this.#listLiveHubCandidates();
    if (candidates.length === 0) return false;
    const nowIso = new Date().toISOString();

    for (const hub of candidates) {
      const endpoint = [
        "http",
        `//127.0.0.1:${hub.httpPort}/exa.language_server_pb.LanguageServerService/UpdateConversationAnnotations`,
      ].join(":");
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3_000);
      timer.unref?.();
      try {
        const res = await fetch(endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "Connect-Protocol-Version": "1",
            "x-codeium-csrf-token": hub.csrfToken,
          },
          body: JSON.stringify({
            cascadeId: nativeId,
            cascadeIds: [nativeId],
            mergeAnnotations: true,
            annotations: {
              archived,
              archivalStatusTimestamp: nowIso,
            },
          }),
          signal: controller.signal,
        });
        if (!res.ok) continue;
        await res.text().catch(() => "");
        return true;
      } catch {
        // Try next live hub record.
      } finally {
        clearTimeout(timer);
      }
    }
    return false;
  }

  async #persistNativeArchived(nativeId: string, archived: boolean, fallbackTitle?: string): Promise<void> {
    const updatedViaHub = await this.#updateConversationArchivedViaHub(nativeId, archived);
    const afterHub = updatedViaHub
      ? readAgyConversationAnnotation(this.#paths.antigravityDataDir, nativeId)
      : undefined;
    if (!afterHub || afterHub.archived !== archived) {
      await writeAgyConversationAnnotationArchived({
        antigravityDataDir: this.#paths.antigravityDataDir,
        nativeId,
        archived,
        ...(fallbackTitle ? { fallbackTitle } : {}),
      });
    }
    const verified = readAgyConversationAnnotation(this.#paths.antigravityDataDir, nativeId);
    if (verified.archived !== archived) {
      throw new Error("Antigravity Desktop 会话归档状态写入后未能核验一致");
    }
  }

  #submitUserMessage(session: ActiveDesktopSession, commandId: string, command: PromptCommand): void {
    if (!command.text.trim() || command.attachments?.some(p => !validCwd(p))) {
      this.#commandResult(session, commandId, "failure", "无效的 Antigravity Desktop 消息");
      return;
    }

    const userId = command.messageId ?? randomUUID();
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([command.text, command.attachments ?? [], command.delivery ?? null]))
      .digest("base64url");

    const existing = session.receipts.get(userId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        this.#commandResult(session, commandId, "message_id_conflict");
        return;
      }
      const queuedDelivery = session.deliveries.get(userId);
      if (
        queuedDelivery?.state === "accepted" ||
        session.pendingSteers.some(q => q.id === userId) ||
        session.followUpQueue.some(q => q.id === userId)
      ) {
        if (queuedDelivery) this.#emit(session, queuedDelivery);
        this.#commandResult(session, commandId, "success");
        return;
      }
      if (existing.status === "pending") {
        session.pendingTurnCommands.add(commandId);
      }
      this.#commandResult(session, commandId, existing.status === "success" ? "already_delivered" : existing.status);
      return;
    }

    const busy = session.turnActive || session.creatingConversation;
    if (!command.delivery && busy) {
      this.#commandResult(session, commandId, "failure", "runtime_busy");
      return;
    }

    if (session.pendingSteers.length + session.followUpQueue.length >= 16) {
      this.#commandResult(session, commandId, "failure", "排队消息数量已达上限");
      return;
    }

    const promptText = withUserAttachments(command.text, command.attachments);
    session.receipts.set(userId, { fingerprint, status: "pending" });

    if (command.delivery && busy) {
      const item: QueuedPrompt = {
        id: userId,
        commandId,
        command,
        promptText,
        displayText: promptText,
        delivery: command.delivery,
        createdAt: Date.now(),
      };
      if (command.delivery === "steer") {
        session.pendingSteers.push(item);
      } else {
        session.followUpQueue.push(item);
      }
      this.#publishDelivery(session, item, "accepted");
      this.#commandResult(session, commandId, "success");
      return;
    }

    void this.#dispatchTurnViaSidecar(session, {
      userId,
      command,
      promptText,
      displayText: promptText,
      commandId,
    });
  }

  async #dispatchTurnViaSidecar(
    session: ActiveDesktopSession,
    params: {
      userId: string;
      command: PromptCommand;
      promptText: string;
      displayText: string;
      commandId?: string | undefined;
      queuedItem?: QueuedPrompt | undefined;
    },
  ): Promise<void> {
    const now = Date.now();
    const isNewConversation = !session.nativeId;
    if (isNewConversation) {
      session.creatingConversation = true;
    }

    const normDisplay = normalizeUserMatchText(params.displayText);
    const normRaw = normalizeUserMatchText(params.command.text);
    if (normDisplay) session.remotePromptNorms.add(normDisplay);
    if (normRaw) session.remotePromptNorms.add(normRaw);
    session.optimisticSends.push({
      messageId: params.userId,
      ...(params.command.messageId ? { clientMessageId: params.command.messageId } : {}),
      normalizedText: normDisplay,
      createdAt: now,
    });
    while (session.optimisticSends.length > 64) session.optimisticSends.shift();

    this.#markTurnStarted(session, now);
    session.remoteTurnActive = true;
    session.remoteAwaitingTurnStart = true;
    session.remoteObservedInputNorm = undefined;
    if (params.commandId) {
      session.pendingTurnCommands.add(params.commandId);
      this.#commandResult(session, params.commandId, "pending");
    }

    const optimisticUserMsg: ChatMessage = {
      messageId: params.userId,
      ...(params.command.messageId ? { clientMessageId: params.command.messageId } : {}),
      role: "user",
      content: [{ type: "text", text: params.displayText }],
      timestamp: now,
    };
    session.source.upsertMessage({
      message: optimisticUserMsg,
      finished: false,
      contentComplete: false,
    });

    if (!session.row.name) {
      session.row.name = params.displayText.replace(/\s+/gu, " ").trim().slice(0, 120);
      this.onCatalogChange?.();
    }
    this.#publishMetadata(session);

    const knownBefore = isNewConversation
      ? new Set(
          readAgyDesktopCatalogFromDb({ antigravityDataDir: this.#paths.antigravityDataDir }).records.map(r => r.nativeId),
        )
      : undefined;

    let result: AgySidecarCommandResult;
    try {
      await this.ensureSidecarReady();
      if (this.#active.get(session.publicId) !== session || session.closing) return;
      if (!session.selectedModelId && isNewConversation) {
        const refreshedCatalog = await this.#loadModelCatalog(true);
        if (refreshedCatalog.defaultModelId) {
          session.selectedModelId = refreshedCatalog.defaultModelId;
        }
      }
      const modelOption = session.selectedModelId ? { model: session.selectedModelId } : {};
      result = await this.#bridge.execSidecarCommand(
        isNewConversation
          ? { action: "new-conversation", prompt: params.promptText, cwd: session.row.cwd, ...modelOption }
          : { action: "send-message", conversationId: session.nativeId!, prompt: params.promptText, cwd: session.row.cwd, ...modelOption },
      );
    } catch (error) {
      session.creatingConversation = false;
      const errMsg = error instanceof Error ? error.message : String(error);
      this.#failDispatchedTurn(session, params, errMsg, {
        action: isNewConversation ? "new-conversation" : "send-message",
        stage: "dispatch",
      });
      return;
    }

    session.creatingConversation = false;
    if (this.#active.get(session.publicId) !== session || session.closing) return;

    if (!result.ok) {
      const errMsg = formatAgyDesktopSidecarError(result.stderr, result.exitCode, this.#accountHint, result.stdout);
      this.#failDispatchedTurn(session, params, errMsg, {
        action: isNewConversation ? "new-conversation" : "send-message",
        exitCode: String(result.exitCode),
      });
      return;
    }

    if (params.queuedItem) {
      this.#publishDelivery(session, params.queuedItem, "delivered");
    }

    if (isNewConversation && !session.nativeId) {
      const fromStdout = extractConversationIdFromStdout(result.stdout);
      if (fromStdout && !this.#nativeToPublic.has(fromStdout)) {
        this.#bindNativeConversation(session, fromStdout);
      } else if (knownBefore) {
        await this.#discoverNewlyCreatedConversationId(session, knownBefore, params.displayText);
      }
    }

    if (session.nativeId) {
      await this.#syncTranscript(session);
    }

    const receipt = session.receipts.get(params.userId);
    if (receipt && receipt.status === "pending") {
      receipt.status = "success";
    }
    for (const cmdId of [...session.pendingTurnCommands]) {
      session.pendingTurnCommands.delete(cmdId);
      this.#commandResult(session, cmdId, "success");
    }

    if (
      this.#active.get(session.publicId) === session &&
      !session.closing &&
      session.nativeId &&
      this.#knownArchivedNativeIds.has(session.nativeId)
    ) {
      session.row = { ...session.row, archived: true };
      this.#detachArchivedSessionView(session);
      this.onArchiveChange?.(session.publicId, true);
    }
  }

  #failDispatchedTurn(
    session: ActiveDesktopSession,
    params: { userId: string; commandId?: string | undefined; queuedItem?: QueuedPrompt | undefined },
    errorMessage: string,
    extraDetail?: Record<string, string>,
  ): void {
    const presence = this.#bridge.sidecarPresence();
    this.#recordDiagnostic({
      sessionId: session.publicId,
      category: "command",
      severity: "error",
      message: "Antigravity Desktop turn dispatch failed",
      detail: {
        error: errorMessage.slice(0, 512),
        nativeId: session.nativeId ?? "",
        sidecarOnline: String(presence.online),
        ...(presence.pid !== undefined ? { sidecarPid: String(presence.pid) } : {}),
        ...(extraDetail ?? {}),
      },
    });
    const receipt = session.receipts.get(params.userId);
    if (receipt) receipt.status = "failure";
    session.source.discardLiveMessage(params.userId);
    if (params.queuedItem) {
      this.#publishDelivery(session, params.queuedItem, "rejected", errorMessage);
    }
    for (const cmdId of [...session.pendingTurnCommands]) {
      session.pendingTurnCommands.delete(cmdId);
      this.#commandResult(session, cmdId, "failure", errorMessage);
    }
    this.#markTurnFinished(session, "failed");
  }

  #recordDiagnostic(entry: {
    readonly sessionId?: string | undefined;
    readonly category: string;
    readonly severity: "info" | "warning" | "error";
    readonly message: string;
    readonly detail?: Record<string, string> | undefined;
  }): void {
    const detailSuffix = entry.detail
      ? " " + Object.entries(entry.detail).map(([k, v]) => `${k}=${v}`).join(" ")
      : "";
    this.#options.log?.(`[agyDesktop] ${entry.message}${detailSuffix}`);
    this.onDiagnostic?.(entry);
  }

  async #discoverNewlyCreatedConversationId(
    session: ActiveDesktopSession,
    knownBefore: ReadonlySet<string>,
    displayText: string,
  ): Promise<void> {
    const normalizedTarget = normalizeUserMatchText(displayText);
    const deadline = Date.now() + 6_000;
    while (Date.now() < deadline && !session.nativeId && this.#active.get(session.publicId) === session) {
      const dbResult = readAgyDesktopCatalogFromDb({ antigravityDataDir: this.#paths.antigravityDataDir, limit: 50 });
      for (const rec of dbResult.records) {
        if (knownBefore.has(rec.nativeId) || this.#nativeToPublic.has(rec.nativeId)) continue;
        if (
          !rec.summary.name ||
          normalizeUserMatchText(rec.summary.name).startsWith(normalizedTarget.slice(0, 32)) ||
          sameWorkspaceCwd(rec.summary.cwd, session.row.cwd)
        ) {
          this.#bindNativeConversation(session, rec.nativeId);
          return;
        }
      }
      await delay(200);
    }
  }

  #cancelQueuedMessage(
    session: ActiveDesktopSession,
    messageId: string,
  ): "cancelled" | "already_delivered" | "not_cancelable" {
    const steerIdx = session.pendingSteers.findIndex(item => item.id === messageId);
    const followIdx = steerIdx < 0 ? session.followUpQueue.findIndex(item => item.id === messageId) : -1;
    const item = steerIdx >= 0
      ? session.pendingSteers.splice(steerIdx, 1)[0]
      : followIdx >= 0
        ? session.followUpQueue.splice(followIdx, 1)[0]
        : undefined;

    if (!item) {
      if (session.deliveries.get(messageId)?.state === "delivered") {
        return "already_delivered";
      }
      return "not_cancelable";
    }
    const receipt = session.receipts.get(item.id);
    if (receipt) receipt.status = "cancelled";
    this.#publishDelivery(session, item, "cancelled");
    return "cancelled";
  }

  #rejectQueuedMessages(session: ActiveDesktopSession, reason: string): void {
    for (const item of [...session.pendingSteers.splice(0), ...session.followUpQueue.splice(0)]) {
      const receipt = session.receipts.get(item.id);
      if (receipt) receipt.status = "failure";
      this.#publishDelivery(session, item, "rejected", reason);
    }
  }

  #requestStopTurn(session: ActiveDesktopSession, commandId: string): void {
    if (!session.turnActive) {
      this.#commandResult(session, commandId, "not_cancelable");
      return;
    }
    session.turnStopping = true;
    session.pendingStopCommands.add(commandId);
    this.#commandResult(session, commandId, "pending");

    // Immediately deny any blocked PreToolUse hook so Antigravity breaks out of tool wait.
    for (const [reqId, pending] of [...session.pendingInteractions]) {
      session.pendingInteractions.delete(reqId);
      clearTimeout(pending.timer);
      pending.cleanupAbort();
      pending.settle(
        { decision: "deny", reason: "已在 Orbis 移动端停止当前回合" },
        "cancelled",
      );
      this.#emit(session, { type: "interaction.cancelled", requestId: reqId, reason: "cancelled" });
    }
    this.#syncWaitingChildren(session);
    this.#publishMetadata(session);
  }

  #markTurnStarted(session: ActiveDesktopSession, startedAt = Date.now()): void {
    if (session.turnActive) return;
    session.turnActive = true;
    session.turnStopping = false;
    session.turnId = randomUUID();
    session.turnStartedAt = startedAt;
    session.tasks?.setTurnRunning(true);
    const event: RuntimeEvent = {
      type: "turn.started",
      turnId: session.turnId,
      startedAt,
    };
    session.source.observe(event);
    this.#emit(session, event);
    this.#publishMetadata(session);
  }

  #markTurnFinished(
    session: ActiveDesktopSession,
    outcome: "completed" | "cancelled" | "failed" | "unknown",
  ): void {
    if (!session.turnActive) return;
    const turnId = session.turnId ?? randomUUID();
    const startedAt = session.turnStartedAt || Date.now();
    const wasStopping = session.turnStopping;

    session.turnActive = false;
    session.remoteTurnActive = false;
    session.remoteAwaitingTurnStart = false;
    session.remoteObservedInputNorm = undefined;
    session.remotePromptNorms.clear();
    session.turnStopping = false;
    session.turnId = undefined;
    session.tasks?.setTurnRunning(false);

    // Settle any remaining interactions back to Desktop native UI (`{}`).
    this.#clearPendingInteractions(session, "cancelled");

    const finished: RuntimeEvent = {
      type: "turn.finished",
      turnId,
      startedAt,
      durationMs: Math.max(0, Date.now() - startedAt),
      outcome: wasStopping && outcome === "completed" ? "cancelled" : outcome,
      persistedMessages: [],
    };
    this.#emit(session, finished);
    session.source.transaction(() => {
      session.source.observe(finished);
      for (const opt of session.optimisticSends) {
        session.source.discardLiveMessage(opt.messageId);
      }
    });

    for (const stopCmdId of [...session.pendingStopCommands]) {
      session.pendingStopCommands.delete(stopCmdId);
      this.#commandResult(session, stopCmdId, "success");
    }

    this.#publishMetadata(session);
    this.onCatalogChange?.();

    // Flush any pending live transcript tools/messages that never received a GENERIC step before turn end.
    if (session.liveTranscriptMessages.size > 0 && session.nativeId && !session.closing) {
      void this.#syncTranscript(session, { holdPendingTools: false });
    }

    // Drain any remaining mid-turn steers (that missed PreInvocation) or queued followUp messages!
    if (outcome !== "failed" && !wasStopping && session.nativeId) {
      const nextQueued = session.pendingSteers.shift() ?? session.followUpQueue.shift();
      if (nextQueued) {
        queueMicrotask(() => {
          if (this.#active.get(session.publicId) !== session || session.closing || session.turnActive) return;
          void this.#dispatchTurnViaSidecar(session, {
            userId: nextQueued.id,
            command: nextQueued.command,
            promptText: nextQueued.promptText,
            displayText: nextQueued.displayText,
            queuedItem: nextQueued,
          });
        });
      }
    } else if (wasStopping || outcome === "failed") {
      this.#rejectQueuedMessages(session, "上一回合已终止，排队消息未发送");
    }
  }

  async #handleHook(input: AgyHookInput, signal: AbortSignal): Promise<AgyHookOutput> {
    const eventName = input.hookEventName ?? "";
    const rawConvId = input.conversationId;
    if (!isAgyConversationId(rawConvId)) {
      return eventName === "Stop" ? { decision: "" } : {};
    }

    const rootConvId = isAgyConversationId(input.rootConversationId) ? input.rootConversationId : rawConvId;
    const isSubagent = rootConvId !== rawConvId;

    // Ignore hooks fired by shared `agy server` (`cli-server`) or isolated CLI profiles sharing `~/.gemini/config`.
    if (this.#isForeignCliHook(rootConvId, rawConvId, input)) {
      return eventName === "Stop" ? { decision: "" } : {};
    }

    // 1. Bind pending brand-new conversation if an unattached new session is waiting for its native ID!
    const session = await this.#resolveOrAttachHookSession(rootConvId, input, eventName);
    if (!session) {
      if (eventName === "Stop") {
        this.#hiddenBusyNativeIds.delete(rootConvId);
        return { decision: "" };
      }
      return {};
    }

    if (!isSubagent && input.transcriptPath && existsSync(input.transcriptPath)) {
      session.transcriptPath = input.transcriptPath;
    }
    if (!isSubagent && input.modelName && input.modelName.trim()) {
      const modelId = input.modelName.trim().slice(0, 256);
      if (session.model?.id !== modelId) {
        session.model = { provider: "Antigravity", id: modelId, name: modelId };
      }
    }
    if (isSubagent) {
      session.tasks?.scheduleRefresh(0);
    }

    switch (eventName) {
      case "SessionStart": {
        if (!isSubagent) {
          void this.#syncTranscript(session);
          this.#publishMetadata(session);
          this.onCatalogChange?.();
        }
        return {};
      }

      case "PreInvocation": {
        if (!isSubagent) {
          const inputNorm = typeof input.lastUserInput === "string" ? normalizeUserMatchText(input.lastUserInput) : "";
          const invNum = input.invocationNum;
          const isTurnStartInvocation = invNum === undefined || invNum === 0;
          if (session.remoteTurnActive) {
            if (session.remoteAwaitingTurnStart) {
              session.remoteAwaitingTurnStart = false;
              session.remoteObservedInputNorm = inputNorm || undefined;
              if (inputNorm) session.remotePromptNorms.add(inputNorm);
            } else if (
              isTurnStartInvocation &&
              !session.creatingConversation &&
              session.pendingTurnCommands.size === 0 &&
              (invNum === 0 ||
                (Boolean(inputNorm) &&
                  inputNorm !== session.remoteObservedInputNorm &&
                  !session.remotePromptNorms.has(inputNorm)))
            ) {
              session.remoteTurnActive = false;
              session.remoteObservedInputNorm = undefined;
              session.remotePromptNorms.clear();
              this.#clearPendingInteractions(session, "cancelled");
            }
          }
          this.#markTurnStarted(session);
          await this.#syncSessionNativeApprovalMode(session);
          void this.#syncTranscript(session);
          if (session.turnStopping) {
            return { terminationBehavior: "terminate" };
          }
          if (session.pendingQuestionnaireInjections.length > 0 || session.pendingSteers.length > 0) {
            const answers = session.pendingQuestionnaireInjections.splice(0);
            const steers = session.pendingSteers.splice(0);
            if (steers.length > 0) {
              session.remoteTurnActive = true;
            }
            const now = Date.now();
            const injectSteps: Array<{ userMessage: string }> = [];
            for (const answerText of answers) {
              const normAnswer = normalizeUserMatchText(answerText);
              if (normAnswer) session.remotePromptNorms.add(normAnswer);
              session.optimisticSends.push({
                messageId: `questionnaire-${randomUUID()}`,
                normalizedText: normAnswer,
                createdAt: now,
              });
              injectSteps.push({ userMessage: answerText });
            }
            for (const steer of steers) {
              const receipt = session.receipts.get(steer.id);
              if (receipt) receipt.status = "success";
              const normSteer = normalizeUserMatchText(steer.displayText);
              const normSteerRaw = normalizeUserMatchText(steer.command.text);
              if (normSteer) session.remotePromptNorms.add(normSteer);
              if (normSteerRaw) session.remotePromptNorms.add(normSteerRaw);
              session.optimisticSends.push({
                messageId: steer.id,
                ...(steer.command.messageId ? { clientMessageId: steer.command.messageId } : {}),
                normalizedText: normSteer,
                createdAt: now,
              });
              this.#publishDelivery(session, steer, "delivered");
              injectSteps.push({ userMessage: steer.promptText });
            }
            return { injectSteps };
          }
        } else if (session.turnStopping) {
          return { terminationBehavior: "terminate" };
        }
        return {};
      }

      case "PostInvocation": {
        if (!isSubagent) {
          await this.#syncTranscript(session);
        }
        if (session.turnStopping) {
          return { terminationBehavior: "terminate" };
        }
        return {};
      }

      case "PreToolUse": {
        if (!isSubagent) {
          this.#markTurnStarted(session);
          void this.#syncTranscript(session);
        }
        if (session.turnStopping) {
          return { decision: "deny", reason: "已在 Orbis 移动端停止当前回合" };
        }
        return await this.#handlePreToolUseHook(
          session,
          input,
          isSubagent ? rawConvId : undefined,
          signal,
        );
      }

      case "PostToolUse": {
        if (!isSubagent) {
          await this.#syncTranscript(session);
        } else {
          session.tasks?.scheduleRefresh(0);
        }
        return {};
      }

      case "Stop": {
        if (!isSubagent) {
          session.pendingQuestionnaireInjections.length = 0;
          const willFinish = input.fullyIdle !== false && !input.continuationActive;
          await this.#syncTranscript(session, willFinish ? { holdPendingTools: false } : undefined);
          if (willFinish) {
            const outcome = input.terminationReason === "ERROR" || Boolean(input.error)
              ? "failed"
              : session.turnStopping
                ? "cancelled"
                : "completed";
            this.#markTurnFinished(session, outcome);
          }
        } else {
          session.tasks?.scheduleRefresh(0);
        }
        return { decision: "" };
      }

      default:
        return {};
    }
  }

  async #resolveOrAttachHookSession(
    rootConvId: string,
    input: AgyHookInput,
    eventName: string,
  ): Promise<ActiveDesktopSession | undefined> {
    const existingPublicId = this.#nativeToPublic.get(rootConvId);
    if (existingPublicId) {
      return this.#active.get(existingPublicId);
    }

    // Match an active new-conversation session awaiting its native conversationId!
    const inputPromptNorm = typeof input.lastUserInput === "string" ? normalizeUserMatchText(input.lastUserInput) : "";
    for (const candidate of this.#active.values()) {
      if (candidate.nativeId) continue;
      if (
        candidate.creatingConversation ||
        (inputPromptNorm && candidate.optimisticSends.some(s => s.normalizedText === inputPromptNorm))
      ) {
        this.#bindNativeConversation(candidate, rootConvId);
        await this.#syncSessionNativeApprovalMode(candidate);
        return candidate;
      }
    }

    // Respect `/quit` view-only suppression for the remainder of that busy Desktop turn.
    if (this.#hiddenBusyNativeIds.has(rootConvId)) {
      return undefined;
    }

    // Passive live discovery: when a turn starts directly in Antigravity Desktop, attach it live!
    if (eventName === "Stop") return undefined;

    const workspaces = parseAgyWorkspaceUris(input.workspacePaths);
    const cwd = normalizeWorkspaceCwd(workspaces[0] ?? (validCwd(input.cwd) ? resolve(input.cwd) : homedir()));
    const publicId = publicAgyDesktopId(rootConvId);
    const title = inputPromptNorm ? inputPromptNorm.replace(/\s+/gu, " ").slice(0, 120) : undefined;
    const now = Date.now();
    const row: AgentSessionSummary = {
      sessionId: publicId,
      cwd,
      agentKind: AGY_DESKTOP_KIND,
      hostname: localHostname(),
      ...(title ? { name: title } : {}),
      createdAt: now,
      modifiedAt: now,
      messageCount: 0,
    };
    const nativeApprovalMode = await this.#resolveNativeApprovalMode(rootConvId);
    const recheckedId = this.#nativeToPublic.get(rootConvId);
    if (recheckedId && this.#active.has(recheckedId)) {
      return this.#active.get(recheckedId);
    }
    const session = this.#createActiveSession({
      publicId,
      nativeId: rootConvId,
      row,
      approvalPolicy: AGY_DESKTOP_NATIVE_APPROVAL,
      nativeApprovalMode,
      initiallyRunning: eventName !== "SessionStart",
    });
    session.source.transaction(() => {
      session.source.reconcile([], null);
      session.source.setAvailability(true, true);
    });
    this.#publishMetadata(session);
    this.#announceSession(session);
    this.onCatalogChange?.();
    return session;
  }

  async #handlePreToolUseHook(
    session: ActiveDesktopSession,
    input: AgyHookInput,
    childConversationId: string | undefined,
    signal: AbortSignal,
  ): Promise<AgyHookOutput> {
    const toolName = input.toolCall?.name?.trim() || "tool";
    const toolArgs = input.toolCall?.args;
    const toolCallId = input.toolCall?.id;
    const classification = classifyDesktopTool(toolName, toolArgs);

    if (classification === "read") {
      return {};
    }

    if (!session.remoteTurnActive) {
      return {};
    }

    const nativeMode = await this.#syncSessionNativeApprovalMode(session);
    const effectiveMode = resolveEffectiveApprovalMode(session.approvalPolicy, nativeMode);

    if (classification === "edit" && (effectiveMode === "auto-edit" || effectiveMode === "auto-tools")) {
      return nativeMode === "auto-tools" ? {} : { decision: "allow" };
    }
    if (classification === "execute" && effectiveMode === "auto-tools") {
      return nativeMode === "auto-tools" ? {} : { decision: "allow" };
    }

    // If no reachable remote device is connected to answer, fall back immediately to Desktop's native prompt (`{}`).
    if (this.#options.hasRemoteDevice && !this.#options.hasRemoteDevice()) {
      return {};
    }
    if (session.pendingInteractions.size >= 16 || signal.aborted) {
      return {};
    }

    const requestId = randomUUID();
    const timeoutMs = Math.max(1_000, this.#options.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS);
    const expiresAt = Date.now() + timeoutMs;

    if (classification === "ask_question") {
      const built = buildAskQuestionInteraction(session.publicId, requestId, expiresAt, toolArgs);
      if (!built) return {};
      return await this.#holdHookForInteraction(session, {
        request: built.request,
        kind: "questionnaire",
        childConversationId,
        toolCallId,
        signal,
        timeoutMs,
        decode: response => {
          const formatted = built.decode(response);
          if (!formatted) return undefined;
          if (!childConversationId) {
            session.pendingQuestionnaireInjections.push(formatted);
          }
          return {
            output: {
              decision: "deny",
              reason: `已通过 Orbis 移动端问卷卡片收到用户确认（回答亦已同步至下一条用户消息）：\n${formatted}`,
            },
          };
        },
      });
    }

    const allowOnceId = "allow_once";
    const allowAutoEditId = "allow_auto_edit";
    const denyId = "deny_once";
    const description = describeToolApproval(toolName, toolArgs);

    const options: Array<{ value: string; label: string }> = [
      { value: allowOnceId, label: "允许本次" },
      ...(classification === "edit" && effectiveMode === "ask"
        ? [{ value: allowAutoEditId, label: "允许并自动批准本会话编辑" }]
        : []),
      { value: denyId, label: "拒绝" },
    ];

    const request: InteractionRequest = {
      kind: "select",
      runtimeId: session.publicId,
      requestId,
      extensionId: EXTENSION_ID,
      title: childConversationId ? `[子智能体] ${toolName}` : toolName,
      toolName: toolName.slice(0, 256),
      ...(description ? { description } : {}),
      expiresAt,
      options,
    };

    return await this.#holdHookForInteraction(session, {
      request,
      kind: "approval",
      childConversationId,
      toolCallId,
      signal,
      timeoutMs,
      decode: response => {
        if (response.kind !== "select") return undefined;
        if (response.value === allowOnceId) {
          return { output: { decision: "allow" } };
        }
        if (response.value === allowAutoEditId) {
          return { output: { decision: "allow" }, switchApprovalMode: "auto-edit" };
        }
        if (response.value === denyId) {
          return {
            output: {
              decision: "deny",
              reason: "用户在 Orbis 移动端拒绝了该工具操作",
            },
          };
        }
        return undefined;
      },
    });
  }

  #holdHookForInteraction(
    session: ActiveDesktopSession,
    params: {
      request: InteractionRequest;
      kind: "approval" | "questionnaire";
      childConversationId?: string | undefined;
      toolCallId?: string | undefined;
      signal: AbortSignal;
      timeoutMs: number;
      decode: PendingHookInteraction["decode"];
    },
  ): Promise<AgyHookOutput> {
    return new Promise<AgyHookOutput>(resolveOutput => {
      let settled = false;
      const settle = (output: AgyHookOutput) => {
        if (settled) return;
        settled = true;
        resolveOutput(output);
      };

      const onAbort = () => {
        const pending = session.pendingInteractions.get(params.request.requestId);
        if (!pending) return;
        session.pendingInteractions.delete(params.request.requestId);
        clearTimeout(pending.timer);
        pending.settle({}, "disconnected");
        this.#emit(session, {
          type: "interaction.cancelled",
          requestId: params.request.requestId,
          reason: "disconnected",
        });
        this.#syncWaitingChildren(session);
        this.#publishMetadata(session);
      };

      params.signal.addEventListener("abort", onAbort, { once: true });
      const cleanupAbort = () => params.signal.removeEventListener("abort", onAbort);

      const timer = setTimeout(() => {
        const pending = session.pendingInteractions.get(params.request.requestId);
        if (!pending) return;
        session.pendingInteractions.delete(params.request.requestId);
        pending.cleanupAbort();
        // Timeout falls back to `{}` so Antigravity Desktop shows its native confirmation dialog!
        pending.settle({}, "timeout");
        this.#emit(session, {
          type: "interaction.cancelled",
          requestId: params.request.requestId,
          reason: "timeout",
        });
        this.#syncWaitingChildren(session);
        this.#publishMetadata(session);
      }, params.timeoutMs);
      timer.unref?.();

      session.pendingInteractions.set(params.request.requestId, {
        request: params.request,
        kind: params.kind,
        ...(params.childConversationId ? { childConversationId: params.childConversationId } : {}),
        ...(params.toolCallId ? { toolCallId: params.toolCallId } : {}),
        settle,
        decode: params.decode,
        timer,
        cleanupAbort,
      });

      this.#syncWaitingChildren(session);
      this.#emit(session, { type: "interaction.requested", request: params.request });
      this.#publishMetadata(session);
    });
  }

  #respondToInteraction(
    session: ActiveDesktopSession,
    command: Extract<RuntimeCommand, { type: "interaction.respond" }>,
  ): boolean {
    const pending = session.pendingInteractions.get(command.requestId);
    if (!pending || command.extensionId !== EXTENSION_ID) return false;
    if (pending.request.expiresAt <= Date.now()) {
      session.pendingInteractions.delete(command.requestId);
      clearTimeout(pending.timer);
      pending.cleanupAbort();
      pending.settle({}, "timeout");
      this.#emit(session, { type: "interaction.cancelled", requestId: command.requestId, reason: "timeout" });
      this.#syncWaitingChildren(session);
      this.#publishMetadata(session);
      return false;
    }

    if (command.response.kind === "cancel") {
      session.pendingInteractions.delete(command.requestId);
      clearTimeout(pending.timer);
      pending.cleanupAbort();
      // Cancel on mobile defers back to Desktop native UI (`{}`).
      pending.settle({}, "cancelled");
      this.#emit(session, { type: "interaction.cancelled", requestId: command.requestId, reason: "cancelled" });
      this.#syncWaitingChildren(session);
      this.#publishMetadata(session);
      return true;
    }

    const decoded = pending.decode(command.response);
    if (!decoded) return false;

    session.pendingInteractions.delete(command.requestId);
    clearTimeout(pending.timer);
    pending.cleanupAbort();
    if (decoded.switchApprovalMode && session.approvalPolicy !== decoded.switchApprovalMode) {
      session.approvalPolicy = decoded.switchApprovalMode;
    }
    pending.settle(decoded.output);
    this.#emit(session, { type: "interaction.resolved", requestId: command.requestId, source: "remote" });
    this.#syncWaitingChildren(session);
    this.#publishMetadata(session);
    return true;
  }

  #clearPendingInteractions(
    session: ActiveDesktopSession,
    reason: "cancelled" | "disconnected" | "owner_closed",
  ): void {
    for (const [reqId, pending] of [...session.pendingInteractions]) {
      session.pendingInteractions.delete(reqId);
      clearTimeout(pending.timer);
      pending.cleanupAbort();
      pending.settle({}, reason);
      this.#emit(session, { type: "interaction.cancelled", requestId: reqId, reason });
    }
    this.#syncWaitingChildren(session);
  }

  #syncWaitingChildren(session: ActiveDesktopSession): void {
    if (!session.tasks) return;
    const waiting = new Set<string>();
    for (const item of session.pendingInteractions.values()) {
      if (item.childConversationId) waiting.add(item.childConversationId);
    }
    session.tasks.setWaitingChildren(waiting);
  }

  #resolveModelInfo(raw: RuntimeModelInfo): RuntimeModelInfo {
    const byId = this.#modelCatalog.byId.get(raw.id);
    if (byId) {
      return { provider: "Antigravity", id: byId.value, name: byId.label };
    }
    const byPlaceholder = this.#modelCatalog.byPlaceholder.get(raw.id);
    if (byPlaceholder) {
      return { provider: "Antigravity", id: byPlaceholder.value, name: byPlaceholder.label };
    }
    return raw;
  }

  async #loadModelCatalog(force = false): Promise<AgyModelCatalogSnapshot> {
    if (!force && this.#modelCatalog.models.length > 0 && Date.now() - this.#modelCatalog.fetchedAt < 30_000) {
      return this.#modelCatalog;
    }

    let lastSelectedToken: string | undefined;
    try {
      const stateText = await readFile(join(this.#paths.antigravityDataDir, "antigravity_state.pbtxt"), "utf8");
      const match = /last_selected_agent_model:\s*([A-Za-z0-9._-]+)/u.exec(stateText);
      if (match?.[1]) lastSelectedToken = match[1].trim();
    } catch {
      // Optional file when Antigravity hasn't saved state yet.
    }

    const models: AgyModelEntry[] = [];
    const byId = new Map<string, AgyModelEntry>();
    const byPlaceholder = new Map<string, AgyModelEntry>();
    let overrideToken: string | undefined;

    try {
      const sorted = await this.#listLiveHubCandidates();

      for (const candidate of sorted) {
        const { httpPort, csrfToken } = candidate;

        const endpoint = ["http", `//127.0.0.1:${httpPort}/exa.language_server_pb.LanguageServerService/GetUserStatus`].join(":");
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 2_500);
        timer.unref?.();
        try {
          const res = await fetch(endpoint, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "Connect-Protocol-Version": "1",
              "x-codeium-csrf-token": csrfToken,
            },
            body: JSON.stringify({
              metadata: { ideName: "antigravity", extensionName: "antigravity", locale: "en" },
            }),
            signal: controller.signal,
          });
          if (!res.ok) continue;
          const payload = (await res.json()) as Record<string, unknown>;
          const userStatus = isObject(payload.userStatus) ? payload.userStatus : undefined;
          const cascadeData = userStatus && isObject(userStatus.cascadeModelConfigData)
            ? userStatus.cascadeModelConfigData
            : undefined;
          const rawConfigs = cascadeData && Array.isArray(cascadeData.clientModelConfigs)
            ? cascadeData.clientModelConfigs
            : [];
          if (cascadeData && isObject(cascadeData.defaultOverrideModelConfig)) {
            const moa = isObject(cascadeData.defaultOverrideModelConfig.modelOrAlias)
              ? cascadeData.defaultOverrideModelConfig.modelOrAlias
              : undefined;
            if (moa && typeof moa.model === "string") overrideToken = moa.model.trim();
          }

          for (const item of rawConfigs) {
            if (!isObject(item)) continue;
            const modelId = typeof item.modelId === "string" ? item.modelId.trim() : "";
            const label = typeof item.label === "string" && item.label.trim() ? item.label.trim() : modelId;
            if (!modelId) continue;
            const moa = isObject(item.modelOrAlias) ? item.modelOrAlias : undefined;
            const placeholder = moa && typeof moa.model === "string" ? moa.model.trim() : undefined;
            const quotaInfo = isObject(item.quotaInfo) ? item.quotaInfo : undefined;
            const remainingFraction = quotaInfo && typeof quotaInfo.remainingFraction === "number"
              ? quotaInfo.remainingFraction
              : undefined;
            const entry: AgyModelEntry = {
              value: modelId,
              label,
              ...(placeholder ? { placeholder } : {}),
              ...(remainingFraction !== undefined ? { remainingFraction } : {}),
            };
            if (!byId.has(modelId)) {
              models.push(entry);
              byId.set(modelId, entry);
            }
            if (placeholder && !byPlaceholder.has(placeholder)) {
              byPlaceholder.set(placeholder, entry);
            }
          }
          if (!userStatus || (rawConfigs.length === 0 && !userStatus.email && !userStatus.name)) {
            this.#accountHint = "unauthenticated";
          } else if (
            models.length > 0 &&
            models.every(m => m.remainingFraction !== undefined && m.remainingFraction <= 0)
          ) {
            this.#accountHint = "quota_exhausted";
          } else {
            this.#accountHint = undefined;
          }
          if (models.length > 0) break;
        } catch {
          // Try next hub file if stale daemon record exists.
        } finally {
          clearTimeout(timer);
        }
      }
    } catch {
      // Fall back gracefully when Antigravity hub daemon is offline.
    }

    const resolveToken = (token: string | undefined): AgyModelEntry | undefined => {
      if (!token) return undefined;
      return byId.get(token) ?? byPlaceholder.get(token);
    };

    const hasQuota = (entry: AgyModelEntry | undefined): boolean =>
      Boolean(entry && (entry.remainingFraction === undefined || entry.remainingFraction > 0.01));

    const preferredFromState = resolveToken(lastSelectedToken);
    const preferredFromOverride = resolveToken(overrideToken);
    const balancedQuotaFallback =
      models.find(m => hasQuota(m) && /sonnet.*medium/iu.test(m.value)) ??
      models.find(m => hasQuota(m) && /sonnet/iu.test(m.value)) ??
      models.find(m => hasQuota(m) && !/opus/iu.test(m.value)) ??
      models.find(m => hasQuota(m));
    const defaultEntry =
      (hasQuota(preferredFromState) ? preferredFromState : undefined) ??
      (hasQuota(preferredFromOverride) ? preferredFromOverride : undefined) ??
      balancedQuotaFallback ??
      preferredFromState ??
      preferredFromOverride ??
      models[0];

    const previousIds = this.#modelCatalog.models.map(m => m.value).join(",");
    const nextIds = models.map(m => m.value).join(",");
    if (models.length > 0) {
      this.#modelCatalog = {
        models,
        byId,
        byPlaceholder,
        ...(defaultEntry ? { defaultModelId: defaultEntry.value } : {}),
        fetchedAt: Date.now(),
      };
      if (previousIds !== nextIds) {
        for (const session of this.#active.values()) {
          if (!session.closing) this.#announceSession(session);
        }
      }
    } else if (lastSelectedToken && !byId.has(lastSelectedToken) && !lastSelectedToken.startsWith("MODEL_PLACEHOLDER_")) {
      return {
        models: [],
        byId,
        byPlaceholder,
        defaultModelId: lastSelectedToken,
        fetchedAt: Date.now(),
      };
    }

    return this.#modelCatalog;
  }

  async #pollActiveTranscripts(): Promise<void> {
    if (!this.#started || this.#stopping || this.#pollingTranscripts) return;
    this.#pollingTranscripts = true;
    try {
      this.#pollTick = (this.#pollTick + 1) % 4;
      if (this.#pollTick === 0) {
        await this.#pollAnnotationsChanges();
        const globalMode = await this.#refreshGlobalNativeConfig();
        for (const session of [...this.#active.values()]) {
          if (session.closing || this.#active.get(session.publicId) !== session) continue;
          const cachedPreset = session.nativeId
            ? this.#annotationFileCache.get(`${session.nativeId}.pbtxt`)?.permissionPreset
            : undefined;
          const nextNativeMode = parseDesktopPermissionPreset(cachedPreset) ?? globalMode;
          if (session.nativeApprovalMode !== nextNativeMode) {
            session.nativeApprovalMode = nextNativeMode;
            this.#publishMetadata(session);
          }
        }
      }
      for (const session of [...this.#active.values()]) {
        if (!session.nativeId || session.closing || session.activeTranscriptSync) continue;
        if (session.turnActive || session.entries.length === 0 || session.transcriptReader.hasPendingTail) {
          void this.#syncTranscript(session);
        }
      }
    } finally {
      this.#pollingTranscripts = false;
    }
  }

  async #pollAnnotationsChanges(): Promise<void> {
    if (this.#pollingAnnotations || this.#archiveWritesInFlight > 0 || !this.#started || this.#stopping) return;
    this.#pollingAnnotations = true;
    try {
      const dir = join(this.#paths.antigravityDataDir, "annotations");
      const files = (await readdir(dir).catch(() => [] as string[])).filter(name => name.endsWith(".pbtxt"));
      const seenFiles = new Set<string>();
      const nextArchivedIds = new Set<string>();

      for (const file of files) {
        if (this.#archiveWritesInFlight > 0 || !this.#started || this.#stopping) return;
        const nativeId = file.slice(0, -".pbtxt".length);
        if (!isAgyConversationId(nativeId)) continue;
        seenFiles.add(file);
        const fullPath = join(dir, file);
        const info = await stat(fullPath).catch(() => undefined);
        if (!info) continue;
        const cached = this.#annotationFileCache.get(file);
        let archived = cached?.archived ?? false;
        if (!cached || cached.mtimeMs !== info.mtimeMs || cached.size !== info.size) {
          const text = await readFile(fullPath, "utf8").catch(() => undefined);
          if (text !== undefined) {
            const parsed = parseAgyConversationAnnotationText(text);
            archived = parsed.archived;
            this.#annotationFileCache.set(file, {
              mtimeMs: info.mtimeMs,
              size: info.size,
              archived,
              ...(parsed.permissionPreset ? { permissionPreset: parsed.permissionPreset } : {}),
            });
          }
        }
        if (archived) nextArchivedIds.add(nativeId);
      }

      for (const cachedFile of [...this.#annotationFileCache.keys()]) {
        if (!seenFiles.has(cachedFile)) this.#annotationFileCache.delete(cachedFile);
      }

      if (this.#archiveWritesInFlight > 0 || !this.#started || this.#stopping) return;

      const changed: Array<{ nativeId: string; archived: boolean }> = [];
      for (const nativeId of nextArchivedIds) {
        if (!this.#knownArchivedNativeIds.has(nativeId)) {
          this.#knownArchivedNativeIds.add(nativeId);
          changed.push({ nativeId, archived: true });
        }
      }
      for (const prevId of [...this.#knownArchivedNativeIds]) {
        if (!nextArchivedIds.has(prevId)) {
          this.#knownArchivedNativeIds.delete(prevId);
          changed.push({ nativeId: prevId, archived: false });
        }
      }

      for (const delta of changed) {
        const boundId = this.#nativeToPublic.get(delta.nativeId);
        const publicId = boundId ?? publicAgyDesktopId(delta.nativeId);
        const active = boundId ? this.#active.get(boundId) : undefined;
        if (active) {
          active.row = { ...active.row, archived: delta.archived };
          if (delta.archived) {
            this.#detachArchivedSessionView(active);
          }
        }
        this.onArchiveChange?.(publicId, delta.archived);
      }
    } finally {
      this.#pollingAnnotations = false;
    }
  }

  async #syncTranscript(
    session: ActiveDesktopSession,
    options?: { holdPendingTools?: boolean | undefined },
  ): Promise<boolean> {
    if (
      this.#stopping ||
      !session.nativeId ||
      session.closing ||
      this.#active.get(session.publicId) !== session
    ) {
      return false;
    }
    if (session.activeTranscriptSync) {
      if (!session.queuedTranscriptSync) {
        let resolveQueued!: (ok: boolean) => void;
        const promise = new Promise<boolean>(resolvePromise => {
          resolveQueued = resolvePromise;
        });
        session.queuedTranscriptSync = {
          flushPending: options?.holdPendingTools === false,
          explicitHold: options?.holdPendingTools,
          promise,
          resolve: resolveQueued,
        };
      } else if (options?.holdPendingTools === false) {
        session.queuedTranscriptSync.flushPending = true;
        session.queuedTranscriptSync.explicitHold = false;
      } else if (
        options?.holdPendingTools === true &&
        !session.queuedTranscriptSync.flushPending &&
        session.queuedTranscriptSync.explicitHold === undefined
      ) {
        session.queuedTranscriptSync.explicitHold = true;
      }
      return await session.queuedTranscriptSync.promise;
    }

    session.syncingTranscript = true;
    const pass: Promise<boolean> = this.#runSingleTranscriptSyncPass(
      session,
      options?.holdPendingTools,
      () => pass,
    );
    session.activeTranscriptSync = pass;
    return await pass;
  }

  async #runSingleTranscriptSyncPass(
    session: ActiveDesktopSession,
    explicitHold?: boolean | undefined,
    getSelfPass?: () => Promise<boolean>,
  ): Promise<boolean> {
    try {
      await Promise.resolve();
      if (
        this.#stopping ||
        !session.nativeId ||
        session.closing ||
        this.#active.get(session.publicId) !== session
      ) {
        return false;
      }
      const holdPendingTools = explicitHold ?? session.turnActive;
      const unmatchedOptimisticCount = session.optimisticSends.reduce(
        (acc, item) => acc + (item.matchedStepIndex === undefined ? 1 : 0),
        0,
      );
      const { projection: projected, changed: readerChanged } = await session.transcriptReader.readAndProject({
        antigravityDataDir: this.#paths.antigravityDataDir,
        nativeId: session.nativeId,
        sessionId: session.publicId,
        hostId: this.#hostId,
        toolContentReadable: Boolean(this.#toolStore),
        retainToolBodies: false,
        unmatchedOptimisticCount,
        holdPendingTools,
        explicitTranscriptPath: session.transcriptPath,
        reconcileUserMessage: (stepIndex, cleanText) => {
          const already = session.matchedSteps.get(stepIndex);
          if (already) return already;
          const norm = normalizeUserMatchText(cleanText);
          const candidate = session.optimisticSends.find(
            item => item.matchedStepIndex === undefined && item.normalizedText === norm,
          );
          if (!candidate) return undefined;
          candidate.matchedStepIndex = stepIndex;
          const binding = {
            messageId: candidate.messageId,
            ...(candidate.clientMessageId ? { clientMessageId: candidate.clientMessageId } : {}),
          };
          session.matchedSteps.set(stepIndex, binding);
          return binding;
        },
      });

      if (this.#active.get(session.publicId) !== session || session.closing) return false;
      if (!readerChanged && session.source.version.ready) return true;

      let metadataChanged = false;
      if (projected.model) {
        const resolvedModel = this.#resolveModelInfo(projected.model);
        if (resolvedModel.id !== session.model?.id || resolvedModel.name !== session.model?.name) {
          session.model = resolvedModel;
          metadataChanged = true;
        }
      }
      if (
        projected.contextUsage &&
        (projected.contextUsage.tokens !== session.contextUsage?.tokens ||
          projected.contextUsage.contextWindow !== session.contextUsage?.contextWindow)
      ) {
        session.contextUsage = projected.contextUsage;
        metadataChanged = true;
      }
      if (!session.row.name && projected.title) {
        session.row.name = projected.title;
        metadataChanged = true;
      }

      const merged = this.#mergeCanonicalEntries(session.entries, projected.entries);
      const nextLeaf = merged.entries.at(-1)?.entryId ?? null;
      const nextLiveMap = new Map<string, string>();
      const toUpsert: ChatMessage[] = [];
      for (const msg of projected.liveMessages) {
        const sig = JSON.stringify(msg);
        nextLiveMap.set(msg.messageId, sig);
        if (session.liveTranscriptMessages.get(msg.messageId) !== sig) {
          toUpsert.push(msg);
        }
      }
      const toDiscard: string[] = [];
      for (const prevId of session.liveTranscriptMessages.keys()) {
        if (!nextLiveMap.has(prevId)) toDiscard.push(prevId);
      }

      session.tools = projected.tools;
      if (merged.changed || toUpsert.length > 0 || toDiscard.length > 0) {
        if (merged.changed) {
          session.sourceRevision++;
          session.entries = merged.entries;
          session.row.messageCount = merged.entries.length;
          session.row.modifiedAt = Date.now();
          metadataChanged = true;
        }
        session.liveTranscriptMessages = nextLiveMap;
        session.source.transaction(() => {
          if (merged.changed) {
            for (const opt of session.optimisticSends) {
              if (opt.matchedStepIndex !== undefined) {
                session.source.discardLiveMessage(opt.messageId);
              }
            }
            session.source.reconcile(session.entries, nextLeaf);
          }
          for (const id of toDiscard) {
            session.source.discardLiveMessage(id);
          }
          for (const msg of toUpsert) {
            session.source.upsertMessage({ message: msg, finished: false, contentComplete: true });
          }
          session.source.setAvailability(true, true);
        });
      } else if (session.entries.length === 0 && session.liveTranscriptMessages.size === 0) {
        session.source.transaction(() => {
          session.source.reconcile([], null);
          session.source.setAvailability(true, true);
        });
      }

      if (metadataChanged) {
        this.#publishMetadata(session);
      }
      return true;
    } catch (error) {
      this.#options.log?.(
        `[agy-desktop] transcript sync failed (${session.publicId}): ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    } finally {
      const nextQueued = session.queuedTranscriptSync;
      session.queuedTranscriptSync = undefined;
      if (
        !nextQueued ||
        this.#stopping ||
        session.closing ||
        !session.nativeId ||
        this.#active.get(session.publicId) !== session
      ) {
        if (!getSelfPass || session.activeTranscriptSync === getSelfPass()) {
          session.activeTranscriptSync = undefined;
          session.syncingTranscript = false;
        }
        if (nextQueued) nextQueued.resolve(false);
      } else {
        const nextHold = nextQueued.flushPending ? false : nextQueued.explicitHold;
        const nextPass: Promise<boolean> = this.#runSingleTranscriptSyncPass(
          session,
          nextHold,
          () => nextPass,
        );
        session.activeTranscriptSync = nextPass;
        void nextPass.then(nextOk => nextQueued.resolve(nextOk));
      }
    }
  }

  /**
   * Preserves existing immutable entry object references across polls (ADR-0035 §2)
   * so `RecoverableSessionSource.reconcile` skips O(N) fingerprinting on unchanged
   * prefixes while still detecting edits anywhere in the entry list.
   */
  #mergeCanonicalEntries(
    prev: readonly RemoteSessionEntry[],
    next: readonly RemoteSessionEntry[],
  ): { entries: RemoteSessionEntry[]; changed: boolean } {
    let changed = prev.length !== next.length;
    const merged: RemoteSessionEntry[] = new Array(next.length);
    for (let i = 0; i < next.length; i++) {
      const incoming = next[i]!;
      const existing = prev[i];
      if (
        existing !== undefined &&
        existing.entryId === incoming.entryId &&
        existing.parentId === incoming.parentId &&
        existing.type === incoming.type &&
        existing.timestamp === incoming.timestamp &&
        JSON.stringify(existing.data) === JSON.stringify(incoming.data)
      ) {
        merged[i] = existing;
      } else {
        merged[i] = incoming;
        changed = true;
      }
    }
    return { entries: changed ? merged : (prev as RemoteSessionEntry[]), changed };
  }

  async #readToolContent(owner: string, input: ToolContentReadRequest, signal?: AbortSignal): Promise<ToolContentPage> {
    const store = this.#toolStore;
    if (!store) throw new ToolContentReadError("content_unavailable");
    const request = ToolContentReadRequestSchema.parse(input);
    const session = this.#active.get(request.runtimeId);
    if (!owner.trim() || !session || session.closing) {
      throw new ToolContentReadError("content_unavailable");
    }
    const expectedAgent: AgentKey = {
      hostId: this.#hostId,
      agentKind: AGY_DESKTOP_KIND,
      sessionId: session.publicId,
    };
    if (agentKeyId(request.locator.tool.agent) !== agentKeyId(expectedAgent)) {
      throw new ToolContentReadError("scope_mismatch");
    }

    const awaitWithAbort = <T>(work: Promise<T>): Promise<T> => {
      if (!signal) return work;
      if (signal.aborted) return Promise.reject(new ToolContentReadError("cancelled"));
      return new Promise<T>((resolveWork, rejectWork) => {
        const onAbort = () => {
          rejectWork(new ToolContentReadError("cancelled"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        work.then(
          val => {
            signal.removeEventListener("abort", onAbort);
            resolveWork(val);
          },
          err => {
            signal.removeEventListener("abort", onAbort);
            rejectWork(err);
          },
        );
      });
    };

    const ensureSessionAlive = (): void => {
      if (signal?.aborted) throw new ToolContentReadError("cancelled");
      if (!this.#started || this.#stopping || this.#active.get(request.runtimeId) !== session || session.closing) {
        throw new ToolContentReadError("content_unavailable");
      }
    };

    const computeRevisionToken = (rec: AgyDesktopToolRecord | undefined): string | undefined => {
      if (!rec) return undefined;
      const mem = agyDesktopToolPartContent(rec, request.locator);
      return mem
        ? `mem:${createHash("sha256").update(mem.body).digest("hex")}`
        : agyDesktopToolPartRevisionToken(rec, request.locator);
    };

    const abortHydration = (target: InflightToolHydration, reason: HydrationAbortReason): void => {
      if (target.settled) return;
      target.abortReason ??= reason;
      if (!target.abortController.signal.aborted) {
        target.abortController.abort();
      }
      void target.rollbackStorePart?.();
    };

    const hydrationAbortError = (target: InflightToolHydration): ToolContentReadError => {
      if (target.abortReason === "superseded") {
        return new ToolContentReadError("content_version_invalid");
      }
      if (target.abortReason === "stopped") {
        return new ToolContentReadError("content_unavailable");
      }
      return new ToolContentReadError("cancelled");
    };

    const subscribeToHydration = (entry: InflightToolHydration): Promise<void> => {
      if (signal?.aborted) return Promise.reject(new ToolContentReadError("cancelled"));
      entry.consumers += 1;
      return new Promise<void>((resolveSub, rejectSub) => {
        let detached = false;
        const releaseConsumer = (abortedByViewer: boolean) => {
          if (detached) return;
          detached = true;
          entry.consumers -= 1;
          if (abortedByViewer && entry.consumers === 0 && !entry.settled) {
            abortHydration(entry, "consumers_gone");
          }
        };
        const onAbort = () => {
          releaseConsumer(true);
          rejectSub(new ToolContentReadError("cancelled"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        entry.promise.then(
          () => {
            signal?.removeEventListener("abort", onAbort);
            releaseConsumer(false);
            resolveSub();
          },
          err => {
            signal?.removeEventListener("abort", onAbort);
            releaseConsumer(false);
            rejectSub(err);
          },
        );
      });
    };

    const readPageFromStore = async (revToken: string): Promise<ToolContentPage> => {
      const storeRequest: ToolContentReadRequest =
        request.read === null
          ? {
              ...request,
              requestId: `agy:${createHash("sha256")
                .update(`${request.requestId}\u0000${revToken}`)
                .digest("hex")
                .slice(0, 40)}`,
            }
          : request;
      const page = await store.read(owner, storeRequest, signal);
      return page.requestId === request.requestId ? page : { ...page, requestId: request.requestId };
    };

    const locatorKey = toolContentLocatorId(request.locator);

    for (let attempt = 0; attempt < MAX_TOOL_CONTENT_VERSION_RETRIES; attempt++) {
      const canRetryInitialOpen = request.read === null && attempt + 1 < MAX_TOOL_CONTENT_VERSION_RETRIES;
      ensureSessionAlive();
      if (attempt === 0) {
        const synced = await awaitWithAbort(this.#syncTranscript(session));
        ensureSessionAlive();
        if (!synced) {
          throw new ToolContentReadError("content_unavailable");
        }
      } else if (session.activeTranscriptSync) {
        const synced = await awaitWithAbort(session.activeTranscriptSync);
        ensureSessionAlive();
        if (!synced) {
          throw new ToolContentReadError("content_unavailable");
        }
      }

      const record = session.tools.get(request.locator.tool.toolCallId);
      if (!record) throw new ToolContentReadError("content_unavailable");
      const inMemoryPart = agyDesktopToolPartContent(record, request.locator);
      const revisionToken = computeRevisionToken(record);
      if (!revisionToken) throw new ToolContentReadError("content_unavailable");

      const currentTokenMatches = (): boolean =>
        this.#started &&
        !this.#stopping &&
        this.#active.get(request.runtimeId) === session &&
        !session.closing &&
        computeRevisionToken(session.tools.get(request.locator.tool.toolCallId)) === revisionToken;

      if (this.#hydratedToolKeys.get(locatorKey)?.revisionToken === revisionToken) {
        try {
          const page = await readPageFromStore(revisionToken);
          if (!currentTokenMatches()) {
            await store.cancel(owner, page.read.readId).catch(() => undefined);
            if (canRetryInitialOpen) continue;
            throw new ToolContentReadError("content_version_invalid");
          }
          return page;
        } catch (error) {
          if (
            request.read !== null ||
            !(error instanceof ToolContentReadError) ||
            !["content_expired", "content_unavailable"].includes(error.reason)
          ) {
            throw error;
          }
          if (this.#hydratedToolKeys.get(locatorKey)?.revisionToken === revisionToken) {
            this.#hydratedToolKeys.delete(locatorKey);
          }
          if (!currentTokenMatches()) {
            if (canRetryInitialOpen) continue;
            throw new ToolContentReadError("content_version_invalid");
          }
        }
      } else if (request.read !== null) {
        throw new ToolContentReadError("content_version_invalid");
      }

      if (!currentTokenMatches()) {
        if (canRetryInitialOpen) continue;
        throw new ToolContentReadError("content_version_invalid");
      }

      let inflight = this.#inflightToolHydrations.get(locatorKey);
      if (
        !inflight ||
        inflight.revisionToken !== revisionToken ||
        inflight.settled ||
        inflight.abortController.signal.aborted
      ) {
        const predecessor = inflight;
        if (predecessor && !predecessor.settled && predecessor.revisionToken !== revisionToken) {
          abortHydration(predecessor, "superseded");
        }
        const hydrationAbort = new AbortController();
        const spanForEstimate =
          request.locator.part === "arguments" ? record.argumentsSpan : record.outputSpan;
        const estimatedBytes = inMemoryPart
          ? Math.max(1024, Buffer.byteLength(inMemoryPart.body, "utf8"))
          : Math.max(4096, spanForEstimate?.byteLength ?? 4096);
        const entry: InflightToolHydration = {
          runtimeId: session.publicId,
          revisionToken,
          abortController: hydrationAbort,
          consumers: 0,
          settled: false,
          promise: Promise.resolve(),
        };
        entry.promise = (async () => {
          if (predecessor) {
            await predecessor.promise.catch(() => undefined);
          }
          if (hydrationAbort.signal.aborted) {
            throw hydrationAbortError(entry);
          }
          if (!currentTokenMatches()) {
            throw new ToolContentReadError("content_version_invalid");
          }
          if (this.#hydratedToolKeys.get(locatorKey)?.revisionToken === revisionToken) {
            return;
          }
          if (
            this.#activeHydrationCount >= MAX_CONCURRENT_TOOL_HYDRATIONS ||
            (this.#activeHydrationCount > 0 &&
              this.#activeHydrationBytes + estimatedBytes > MAX_INFLIGHT_TOOL_HYDRATION_BYTES)
          ) {
            throw new ToolContentReadError("busy");
          }
          this.#activeHydrationCount += 1;
          this.#activeHydrationBytes += estimatedBytes;
          let begunEpoch: string | undefined;
          let storePartCommitted = false;
          let rollbackPromise: Promise<void> | undefined;
          const rollbackUncommittedPart = (): Promise<void> => {
            if (storePartCommitted || begunEpoch === undefined) {
              return Promise.resolve();
            }
            if (!rollbackPromise) {
              const epochToDiscard = begunEpoch;
              if (this.#hydratedToolKeys.get(locatorKey)?.revisionToken === revisionToken) {
                this.#hydratedToolKeys.delete(locatorKey);
              }
              rollbackPromise = store.discard(request.locator, epochToDiscard).catch(() => undefined);
            }
            return rollbackPromise;
          };
          entry.rollbackStorePart = rollbackUncommittedPart;
          try {
            let part: { format: "json" | "text"; body: string } | undefined;
            if (inMemoryPart) {
              part = inMemoryPart;
            } else {
              try {
                part = await readAgyDesktopToolPartFromTranscript({
                  antigravityDataDir: this.#paths.antigravityDataDir,
                  ...(session.nativeId ? { nativeId: session.nativeId } : {}),
                  ...(session.transcriptPath ? { explicitTranscriptPath: session.transcriptPath } : {}),
                  record,
                  locator: request.locator,
                  signal: hydrationAbort.signal,
                });
              } catch (error) {
                if (error instanceof AgyTranscriptStaleSpanError) {
                  throw error;
                }
                this.#options.log?.(
                  `[agy-desktop] tool content disk read failed (${session.publicId}): ${error instanceof Error ? error.message : String(error)}`,
                );
                part = undefined;
              }
            }
            if (hydrationAbort.signal.aborted) {
              throw hydrationAbortError(entry);
            }
            if (!currentTokenMatches()) {
              throw new ToolContentReadError("content_version_invalid");
            }
            if (!part) {
              throw new ToolContentReadError("content_unavailable");
            }
            const cleanBody = LONE_SURROGATE_RE.test(part.body)
              ? Buffer.from(part.body, "utf8").toString("utf8")
              : part.body;
            const begun = await store.begin(request.locator, part.format);
            begunEpoch = begun.contentEpoch;
            this.#hydratedToolKeys.delete(locatorKey);
            if (hydrationAbort.signal.aborted) {
              throw hydrationAbortError(entry);
            }
            if (!currentTokenMatches()) {
              throw new ToolContentReadError("content_version_invalid");
            }
            for (let offset = 0; offset < cleanBody.length; ) {
              if (hydrationAbort.signal.aborted) {
                throw hydrationAbortError(entry);
              }
              if (!currentTokenMatches()) {
                throw new ToolContentReadError("content_version_invalid");
              }
              let end = Math.min(cleanBody.length, offset + 64 * 1024);
              const prevCode = cleanBody.charCodeAt(end - 1);
              if (end < cleanBody.length && prevCode >= 0xd800 && prevCode <= 0xdbff) end--;
              await store.append(request.locator, begun.contentEpoch, cleanBody.slice(offset, end));
              offset = end;
            }
            if (hydrationAbort.signal.aborted) {
              throw hydrationAbortError(entry);
            }
            if (!currentTokenMatches()) {
              throw new ToolContentReadError("content_version_invalid");
            }
            await store.finish(request.locator, begun.contentEpoch);
            if (hydrationAbort.signal.aborted) {
              throw hydrationAbortError(entry);
            }
            if (!currentTokenMatches()) {
              throw new ToolContentReadError("content_version_invalid");
            }
            storePartCommitted = true;
            this.#hydratedToolKeys.delete(locatorKey);
            this.#hydratedToolKeys.set(locatorKey, { runtimeId: session.publicId, revisionToken });
            while (this.#hydratedToolKeys.size > 512) {
              this.#hydratedToolKeys.delete(this.#hydratedToolKeys.keys().next().value!);
            }
          } finally {
            if (!storePartCommitted) {
              await rollbackUncommittedPart();
            }
            this.#activeHydrationCount -= 1;
            this.#activeHydrationBytes -= estimatedBytes;
          }
        })().finally(() => {
          entry.settled = true;
          if (this.#inflightToolHydrations.get(locatorKey) === entry) {
            this.#inflightToolHydrations.delete(locatorKey);
          }
        });
        this.#inflightToolHydrations.set(locatorKey, entry);
        inflight = entry;
      }

      try {
        await subscribeToHydration(inflight);
      } catch (error) {
        if (error instanceof AgyTranscriptStaleSpanError) {
          session.transcriptReader.markPrefixDirty();
          const resynced = await awaitWithAbort(this.#syncTranscript(session));
          if (!resynced) {
            throw new ToolContentReadError("content_unavailable");
          }
          if (canRetryInitialOpen) continue;
          throw new ToolContentReadError("content_version_invalid");
        }
        if (
          error instanceof ToolContentReadError &&
          error.reason === "content_version_invalid" &&
          canRetryInitialOpen
        ) {
          continue;
        }
        throw error;
      }

      ensureSessionAlive();
      if (!currentTokenMatches()) {
        if (canRetryInitialOpen) continue;
        throw new ToolContentReadError("content_version_invalid");
      }
      const page = await readPageFromStore(revisionToken);
      if (!currentTokenMatches()) {
        await store.cancel(owner, page.read.readId).catch(() => undefined);
        if (canRetryInitialOpen) continue;
        throw new ToolContentReadError("content_version_invalid");
      }
      return page;
    }

    throw new ToolContentReadError("content_version_invalid");
  }

  async #assertValidDirectory(cwd: string): Promise<void> {
    if (!validCwd(cwd) || !(await stat(cwd).then(s => s.isDirectory(), () => false))) {
      throw new ActivationError("cwd_missing", "工作目录不存在或不可访问");
    }
  }

  async #checkDesktopProcessRunning(): Promise<boolean> {
    if (this.#options.isProcessRunning) {
      return await this.#options.isProcessRunning().catch(() => false);
    }
    return await isAgyDesktopProcessRunning({
      ...(this.#options.platform ? { platform: this.#options.platform } : {}),
    });
  }

  async #refreshInstall(): Promise<void> {
    if (this.#options.detectInstall) {
      this.#install = await this.#options.detectInstall(this.#paths);
      return;
    }
    this.#install = await detectAgyDesktopInstall({
      paths: this.#paths,
      ...(this.#options.platform ? { platform: this.#options.platform } : {}),
      ...(this.#options.env ? { env: this.#options.env } : {}),
      ...(this.#options.homeDir ? { homeDir: this.#options.homeDir } : {}),
    });
  }

  async #launchDesktopAppOnly(signal?: AbortSignal): Promise<void> {
    if (this.#launchingApp) {
      await this.#launchingApp;
      return;
    }
    const abort = new AbortController();
    this.#launchAbort = abort;
    const combinedSignal = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
    const op = (async () => {
      if (this.#options.launchApp) {
        await this.#options.launchApp(combinedSignal);
      } else {
        await launchAgyDesktopApp({
          ...(this.#install.appPath ? { appPath: this.#install.appPath } : {}),
          ...(this.#options.platform ? { platform: this.#options.platform } : {}),
          ...(this.#options.env ? { env: this.#options.env } : {}),
          ...(this.#options.homeDir ? { homeDir: this.#options.homeDir } : {}),
          signal: combinedSignal,
        });
      }
    })();
    this.#launchingApp = op;
    this.#notifyStatusAndReady();
    try {
      await op;
    } finally {
      if (this.#launchingApp === op) {
        this.#launchingApp = undefined;
        this.#launchAbort = undefined;
        this.#notifyStatusAndReady();
      }
    }
  }

  #notifyStatusAndReady(): void {
    this.onReadyChange?.();
    this.onStatusChange?.(this.status());
  }

  async #loadAliases(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.#aliasFile, "utf8")) as unknown;
      if (!isObject(raw)) return;
      for (const [pubId, natId] of Object.entries(raw)) {
        if (isAgyDesktopId(pubId) && isAgyConversationId(natId)) {
          this.#aliasToNative.set(pubId, natId);
        }
      }
    } catch {
      // Fresh alias table.
    }
  }

  async #saveAliases(): Promise<void> {
    try {
      await mkdir(dirname(this.#aliasFile), { recursive: true });
      const entries = [...this.#aliasToNative.entries()].slice(-512);
      const tempPath = `${this.#aliasFile}.tmp-${process.pid}-${randomUUID()}`;
      await writeFile(tempPath, JSON.stringify(Object.fromEntries(entries), null, 2) + "\n", {
        encoding: "utf8",
        mode: 0o600,
      });
      await rename(tempPath, this.#aliasFile);
    } catch {
      // Best-effort alias persistence.
    }
  }
}
