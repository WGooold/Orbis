import { workerSelection, type WorkerBinding, type WorkerSelection } from "./bot-worker-selection.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { exec, execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { constants, existsSync, realpathSync } from "node:fs";
import { access, chmod, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import {
  AgentKindSchema,
  BotThinkingLevelSchema,
  BotCodexPermissionsSchema,
  BotMemoryTopicPatchSchema,
  ORBIS_DEFAULT_BOT_ID,
  botRuntimeId,
  botSkillTargetId,
  isBotRuntimeId,
  type AgentKind,
  type BotCollabGroup,
  type BotCollabNode,
  type BotCollabVerdict,
  BotDecisionModeSchema,
  type BotDecisionMode,
  type BotDispatchItem,
  type BotMemoryTopicPatch,
  type RuntimeEvent,
  type BotSettledRecord,
  type BotStatus,
  type BotThinkingLevel,
  type HostBotActivatedTarget,
  type HostBotControlAction,
  type HostBotRespondDecision,
  type HostBotResultStatus,
  type HostBotSnapshot,
  type SessionConfigurationValues,
} from "@orbis/protocol";
import {
  limitStage, parseTaskIntent, questionDecision, questionPrompt, taskIntentPrompt, validContract,
  type TaskContract, type TaskIntent, type TaskScope, type TaskTarget,
} from "./bot-task-intent.js";
import { isCodexKind } from "./codex-history-catalog.js";
import { codexWorkerPermissionSettings, DEFAULT_CODEX_WORKER_PERMISSIONS, SAVED_CODEX_PERMISSION, validCodexWorkerPermissions } from "./codex-permissions.js";
import {
  alreadyPublished, assertWorkspace, captureManualWorkspace, createWorkspace, evaluateDelivery, publish, removeOwnedWorkspace, Rework,
  inspectRetainedWorkspace, submissionTree, verifyPublished, withRepository, type Delivery, type Grant, type Workspace,
} from "./bot-delivery.js";
import { CLAUDE_LOCAL_WAIT, observeClaudePrompt, type ClaudeWorkerPrompt } from "./claude-worker.js";
import type { ClaudeWorkerEvidence } from "./claude-mods-bridge.js";
import { dispatchLink, dispatchTopology, validParents, type DispatchLink } from "./bot-dispatch-topology.js";
import { WorkerProgress, WORKER_WAIT_HINT } from "./bot-worker-progress.js";
import { appToolScope, CODEX_MCP_REQUEST, type CodexMcpAlways } from "./codex-interactions.js";
import { approvalKey, BotBackgroundQueue, eligibleApproval, requiresOriginalRequest, eventKey, recordActivity, type BotNotice } from "./bot-background-events.js";
import {
  allowedArchive, archiveIntentPrompt, changedSessions, exchangeKey, proposalId, restoreSuggestions, selectSuggestion, suggestionContext,
  suggestionKey, suggestionPrompt, suggestionText, type Candidate, type SessionExchange, type SessionVersion,
  type Suggestion, type SuggestionState,
} from "./bot-suggestions.js";
import { BotBackgroundScheduler } from "./bot-background-scheduler.js";
import {
  BOT_BUILTIN_SKILLS,
  ensureBotBuiltinSkills,
  findBotBuiltinSkill,
  isBotBuiltinSkill,
} from "./bot-builtin-skills.js";
import {
  addNodeToCollabGroup,
  applyNodeOutcome,
  attachCollabReviewer,
  buildNodeContextPrompt,
  cancelCollabGroup,
  createCollabGroup,
  findReadyNodes,
  overrideReviewApproval,
  refreshEdgeActivity,
  retryCollabNode,
  selectRaceWinner,
  setCollabNodeAgent,
  skipCollabNode,
  startCollabGroup,
  type CollabNodeInput,
  type CreateCollabGroupInput,
  type NodeOutcomeInput,
  type NodeOutcomeTransition,
  type PersistedCollabGroupRecord,
} from "./bot-collab.js";
import { createBotCodingTools } from "./bot-coding-tools.js";
import { BotCoreEngine, botThinkingState } from "./bot-core-engine.js";
import { BotHistoryService, type BotArchiveOutcome, type BotHistorySessionRecord, type BotSessionTarget } from "./bot-history.js";
import {
  BotMemoryHistoryStore,
  READD_GUARD_WINDOW_MS,
  TIDY_UP_OPS_MAX_LOSS,
  addBotMemoryFact,
  appendArchiveLines,
  appendJournalEntry,
  applyReaddGuard,
  botMemoryDate,
  buildTurnContextDelta,
  computeUndoMemory,
  extractSelectedLines,
  formatMemoryLineRefs,
  memoryFactKey,
  memorySnapshot,
  normalizeMemoryFact,
  readBotMemoryTopics,
  readTopicSummaries,
  recordForgottenDiff,
  replaceBotMemoryFactAtLine,
  sanitizeTopicSlug,
  searchBotMemory,
  similarityScore,
  type BotDeliveredBaseline,
  type BotMemoryHistoryRow,
  type ForgottenMemoryEntry,
  type MemorySnapshotLine,
} from "./bot-memory.js";
import {
  applyTidyUpOps,
  readTidyUpMemoryFiles,
  statusMigrationPlan,
  tidyUpOpsPrompt,
  type TidyUpApplyResult,
  type TidyUpChatLine,
} from "./bot-memory-tidy-up.js";
import { BotModelResolver } from "./bot-model-resolver.js";
import { type BackgroundRunPower, createBackgroundRunPower } from "./bot-power.js";
import {
  DEFAULT_BOT_SOUL,
  buildBotForemanSystemPrompt,
  isDefaultBotSoul,
  migrateLegacyDefaultSoul,
  renderBotCliScript,
  renderWorkerDispatchPrompt,
  renderWorkerReceiptPrompt,
} from "./bot-preamble.js";
import { extractSoulSpecialty, formatProjectScopeSummary, normalizeProjectDirs, pathBasename } from "./bot-templates.js";
import {
  createBotForemanTools,
  MAX_BOT_ARCHIVE_BATCH,
  type BotForemanCollabNodeToolInput,
  type BotForemanToolCallbacks,
} from "./bot-tools.js";
import { ExtensionError, ExtensionManager } from "./extension-manager.js";
import { isDirectory } from "./extension-targets.js";
import type { ProviderManager } from "./provider-manager.js";
import {
  SkillConflictError,
  SkillValidationError,
  expandBotSkillCommand,
  parseSkillMarkdown,
  readBotSkillResource,
  readSkillFromDirectory,
  scanBotEffectiveSkills,
  scanSkillsDirectory,
  validateSkillDirectory,
  withClonedGitSkill,
  type InstalledSkillInfo,
} from "./skill-library.js";

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);
const LEDGER_FILE = "orbis-bot.json";
const DELIVERY_RULES = "托管交付：以用户目标为准，遵守本阶段分工，后续交由总管衔接。只要调研时不改文件、不提交，交卷摘要给出结论及仓库出处（相对路径:行号）。要求解决时，调研只是过程，应继续在分配的隔离工作树内实现、自测并提交本地 commit 后交卷。Vitest 项目为变更模块补同目录同名回归测试（如 foo.test.ts），在旧实现上失败、新实现上通过，不削弱原有测试。不得合并、推送、发布、部署、提权、清理工作树或修改授权。回执不是验收证据。";
const INTERNAL_STATE_FILE = "internal-state.json";
const MAX_ITEMS = 64;
const MAX_GROUPS = 16;
const STOP_PENDING_HINT = "停止待确认，请重试停止协作组";
const MAX_RETIRED_IDS = 64;
const MAX_MANAGED_IDS = 256;
const MAX_PENDING_NOTICES = 32;
// Delay only business inferences and non-urgent reminders, never the runtime or the chat queue.
// Snapshot limit: 64 interactions, each with review, submission and resolution identities.
const MAX_APPROVAL_KEYS = 64 * 3;
const EDGE_MS = { idle: 3_000, offline: 5_000, approval: 1_000 } as const;
type WorkerEdge = keyof typeof EDGE_MS;
const MAX_QUEUED_DISPATCHES = 32;
const MAX_ACTIVE_WAITS = 16;
const DEFAULT_AUTO_RELEASE_MS = 3 * 60 * 1000;
const PREFERRED_WORKER_AGENTS: readonly AgentKind[] = [
  "codex",
  "claude",
  "pi",
  "dsh",
  "opencode",
  "agy",
  "hermes",
];

export class BotError extends Error {}

function requireReadOnlyAgent(kind: AgentKind) {
  if (!isCodexKind(kind)) throw new BotError("该 Agent 无独立只读沙箱，请选择 Codex 或 Codex Desktop");
}

/** Native creation succeeded, but startup failed and closing the new attachment
 * could not be confirmed. Account for its identity without issuing a task. */
export class BotWorkerStartupError extends BotError {
  constructor(readonly sessionId: string, readonly runtimeId: string | null, cause: unknown) {
    super("工人启动失败，未确认新会话已关闭", { cause });
  }
}

type PersistedBotLedger = {
  version: 2;
  notices?: BotNotice[];
  suggestions?: SuggestionState;
  // Durable hand-off between terminal receipt and notification / dependent launch.
  settling?: string;
  revision: number;
  enabled: boolean;
  allowApprovalDelegation: boolean;
  decisionMode: BotDecisionMode;
  decisionEpoch: string;
  deliveries: Record<string, Delivery>;
  autoTidyUp: boolean;
  lookAroundEnabled: boolean;
  lookAroundIntervalMinutes: number;
  name: string;
  avatarColor?: string | null;
  avatarId?: string | null;
  worktreeRoot: string | null;
  projectDirs?: string[];
  sessionId: string | null;
  runtimeId: string | null;
  items: BotDispatchItem[];
  codexWorkerPermissions?: Record<string, string>;
  modelId?: string | null;
  thinkingLevel?: BotThinkingLevel;
  settledRecords?: BotSettledRecord[];
  collabGroups?: PersistedCollabGroupRecord[];
  // Snapshot-only topology is reconstructed from these facts, never from scheduler ownership.
  dispatchLinks?: Record<string, DispatchLink>;
  // A checkout observed at completion, not a path or hash supplied by a worker.
  dispatchResults?: Record<string, { head: string; root: string; gitDir: string; branch: string }>;
};

type PersistedItemMeta = {
  pendingWorkerPrompt?: string;
  binding?: WorkerBinding;
  result?: string;
  contract?: TaskContract;
  handoff?: Workspace & { requirement: string; contract?: TaskContract; submitted?: string };
  workerToken: string;
  /** Latest in-flight instruction, not an authorization. Only its prompt can attest coverage. */
  guidanceId?: string;
  /** After a queued handoff, a bare turn end cannot identify the assignment it ran. */
  receiptRequired?: boolean;
  turnId?: string;
  previousTurns?: string[];
  /** turn.finished can precede the idle metadata. Only a matching idle may drain it. */
  finished?: { summary: string };
  inferredIdle?: boolean;
  /** Only a malformed report authenticated for the current turn can set this. */
  invalidReceipt?: boolean;
  handled?: string[];
  approval?: { key: string; noticeKey?: string; requestId: string; extensionId: string; phase: "checking" | "manual" | "submitted" };
  taskPrompt?: string;
  keepOpen?: boolean;
  awaitingTurnStart?: boolean;
  /** A resumed assignment needs its authenticated receipt, not timestamp-matched transcript prose. */
  interrupted?: boolean;
  claudePrompt?: ClaudeWorkerPrompt;
  // A report can race a still-live native interaction. Managed successes bind the head in Delivery instead.
  pendingReport?: { outcome: "succeeded" | "failed"; summary: string; verdict?: BotCollabVerdict };
  reportedOutcome?: "succeeded" | "failed";
  activeQuestion?: { question: string; options?: string[]; choice?: number };
  autoReleaseAt?: number;
};

const INTERRUPTED_PROMPT = "本轮已中断，可在原会话继续。";

// Reused sessions can still emit turn.finished for the preceding assignment.
function previousWorkerTurns(meta?: PersistedItemMeta, turnId = meta?.turnId): string[] {
  const turns = meta?.previousTurns ?? [];
  return turnId ? [...turns, turnId].slice(-12) : turns;
}

// Retire only the execution. The caller owns the assignment and its receipt requirements.
function awaitNextWorkerTurn(meta: PersistedItemMeta, interruptedTurnId?: string) {
  meta.previousTurns = previousWorkerTurns(meta, interruptedTurnId);
  if (interruptedTurnId) meta.interrupted = true;
  else delete meta.interrupted;
  delete meta.turnId;
  delete meta.finished;
  meta.awaitingTurnStart = true;
}

function workerDisplayText(text: string, meta: PersistedItemMeta): string {
  if (!meta.workerToken) return text;
  // Scrub before truncation, including commands echoed from an older round.
  return text.replace(/(--token(?:\s+|=))[\da-f]{12,}\b/gi, "$1[redacted]").replaceAll(meta.workerToken, "[redacted]");
}

export type QueuedDispatchSpec = {
  launchStarted?: boolean;
  contract?: TaskContract;
  withdrawn?: boolean;
  grant?: Grant;
  readOnly?: boolean;
  id: string;
  afterIds: string[];
  dependencyKind?: "relay" | "review";
  dispatchEpoch?: string;
  title: string;
  repoPath: string;
  branch: string | null;
  worktreeRoot: string | null;
  inheritCwd: string | null;
  agentKind: AgentKind;
  configuration?: SessionConfigurationValues;
  keepOpen: boolean;
  noEnvelope: boolean;
  prompt: string;
  createdAt: number;
};

export type PersistedBotWait = {
  id: string;
  name: string;
  check: string | null;
  cwd: string;
  intervalMs: number;
  deadlineAt: number;
  prompt: string;
  createdAt: number;
};

type PersistedBotInternalState = {
  version: 2;
  forgotten: ForgottenMemoryEntry[];
  itemMeta: Record<string, PersistedItemMeta>;
  queuedDispatches: QueuedDispatchSpec[];
  waits: PersistedBotWait[];
  retiredBotSessionIds: string[];
  retiredBotRuntimeIds: string[];
  lastTidyUpAt: number | null;
  lastLookAroundAt: number | null;
  consecutiveTidyUpFailures: number;
  consecutiveLookAroundFailures: number;
};

type CascadeResult = {
  launched: BotDispatchItem[];
  cancelled: Array<{ id: string; title: string; failedDepId: string }>;
};

export type BotSessionSummary = {
  agentKind: AgentKind;
  sessionId: string;
  runtimeId: string | null;
  title: string;
  cwd: string;
  status: string;
};

export type BotTranscriptEntry = {
  role: "user" | "assistant" | "tool";
  text: string;
  live?: boolean;
};

export type BotSessionOutput = {
  runtimeId: string;
  sessionId: string | null;
  agentKind: AgentKind | null;
  status: BotStatus;
  pendingPrompt: string | null;
  entries: BotTranscriptEntry[];
};

const DELEGATE_MCP_ALWAYS = "delegate_mcp_always";

export type BotPendingApproval = {
  runtimeId: string;
  sessionId: string | null;
  agentKind: AgentKind | null;
  requestId: string;
  extensionId: string;
  kind: "confirm" | "select" | "multi-select" | "input" | "questionnaire";
  title: string;
  description?: string;
  expiresAt?: number;
  readOnly?: { operation: string; cwd: string; once: string };
  mcpAlways?: CodexMcpAlways;
  toolName?: string;
  options?: Array<{ value: string; label: string; description?: string }>;
};

export type BotPeerCallbacks = {
  listBots: () => Promise<readonly { id: string; name: string; specialty?: string | null; enabled: boolean }[]>;
  askBot: (targetBot: string, prompt: string) => Promise<unknown>;
};

export type BotHostCallbacks = {
  availableAgents: () => readonly AgentKind[];
  dispatchableAgents?: () => readonly AgentKind[];
  listSessions: () => Promise<readonly BotSessionSummary[]>;
  deliverySessions?: () => Promise<readonly BotSessionSummary[]>;
  hostIdle?: () => boolean;
  readExchange?: (session: SessionVersion) => Promise<SessionExchange | undefined>;
  listCatalogSessions?: (ordinaryOnly?: boolean) => Promise<readonly BotHistorySessionRecord[]>;
  setSessionArchived?: (target: BotSessionTarget, archived: boolean, inScope: (cwd: string) => boolean, expected?: SessionVersion) => Promise<BotArchiveOutcome>;
  listKnownDirectories?: () => Promise<readonly string[]>;
  activateSession: (params: {
    target:
      | { type: "new"; agentKind: AgentKind; cwd: string }
      | { type: "resume"; agentKind: AgentKind; sessionId: string };
    purpose?: "worker" | "user";
    /** Synchronous authorization check immediately before native creation. */
    requireCurrent?: () => void;
    promptCommandId?: string;
    prompt?: string;
    configuration?: SessionConfigurationValues;
    savedCodexPermissionIds?: readonly string[];
    binding?: WorkerBinding;
  }) => Promise<{ binding?: WorkerBinding; agentKind: AgentKind; sessionId: string | null; runtimeId: string; workerPermissionNotice?: string; localWait?: boolean }>;
  workerTurn?: (runtimeId: string, sessionId: string, kind: AgentKind, turnId: string) => unknown;
  prepareWorker?: (params: {
    runtimeId: string; sessionId: string; expectedCwd: string; binding: WorkerBinding; requested: WorkerSelection;
  }) => Promise<WorkerBinding>;
  sendPrompt: (params: {
    binding?: WorkerBinding;
    promptCommandId?: string;
    delivery?: "followUp";
    runtimeId: string;
    agentKind: AgentKind;
    sessionId: string;
    text: string;
    expectedCwd?: string;
  }) => Promise<boolean>;
  stopRuntime?: (params: {
    runtimeId: string;
    agentKind: AgentKind | null;
    sessionId: string | null;
  }) => Promise<boolean>;
  closeRuntime?: (params: {
    runtimeId: string;
    agentKind: AgentKind | null;
    sessionId: string | null;
    archive?: boolean;
    freshWorkerOnly?: boolean;
  }) => Promise<boolean>;
  readSessionOutput?: (params: {
    runtimeId: string;
    sessionId: string | null;
    limit?: number;
  }) => Promise<BotSessionOutput | null>;
  listApprovals?: (params: {
    runtimeId?: string | null;
    sessionId?: string | null;
  }) => Promise<readonly BotPendingApproval[]>;
  respondApproval?: (params: {
    runtimeId: string;
    requestId: string;
    extensionId: string;
    once?: string;
    mcpAlways?: CodexMcpAlways;
    decision: "approve" | "deny";
    reason: string;
  }) => Promise<{ ok: boolean; error?: string; chosenLabel?: string }>;
  runtimeStatus: (runtimeId: string | null, sessionId: string | null) => BotStatus;
  hasKnownWorkerWait?: (runtimeId: string, sessionId: string | null, turnId?: string) => boolean;
  ensureForemanOnline?: (botId: string) => Promise<{ runtimeId: string; sessionId: string } | null>;
  publishBotNotice?: (botId: string, notice: BotNotice) => void;
  submitForemanPrompt?: (
    botId: string,
    promptText: string,
    options?: { displayText?: string; directOwner?: boolean },
  ) => Promise<boolean>;
  resetForemanSession?: (botId: string) => Promise<void>;
  refreshForemanMetadata?: (botId: string) => Promise<void>;
  takeForemanOffline?: (botId: string, reason?: string) => Promise<void>;
  foremanRuntimeStatus?: (runtimeId: string) => BotStatus;
  onChanged?: (snapshot: HostBotSnapshot) => void;
};

export type BotManagerOptions = {
  botId?: string;
  isDefault?: boolean;
  ledgerPath?: string;
  internalStatePath?: string;
  homeDir?: string;
  defaultName?: string;
  avatarColor?: string | null;
  avatarId?: string | null;
  initialSoul?: string;
  backgroundTimeoutMs?: number;
  autoReleaseMs?: number;
  power?: BackgroundRunPower;
  providers?: ProviderManager;
  modelResolver?: BotModelResolver;
  extensionManager?: ExtensionManager;
};

export class BotManager {
  readonly #botId: string;
  readonly #isDefault: boolean;
  readonly #defaultName: string;
  readonly #defaultAvatarColor: string | null;
  readonly #defaultAvatarId: string | null;
  readonly #initialSoul: string;
  readonly #stateDir: string;
  readonly #ledgerPath: string;
  readonly #internalStatePath: string;
  readonly #homeDir: string;
  readonly #soulPath: string;
  readonly #memoryPath: string;
  readonly #binPath: string;
  readonly #sessionsRoot: string;
  readonly #memoryHistory: BotMemoryHistoryStore;
  #deliveredBaseline: BotDeliveredBaseline | null = null;
  readonly #autoReleaseMs: number;
  readonly #power: BackgroundRunPower;
  readonly #scheduler: BotBackgroundScheduler;
  readonly #modelResolver: BotModelResolver;
  readonly #coreEngine: BotCoreEngine;
  readonly #historyService: BotHistoryService;
  #extensionManager: ExtensionManager | undefined;
  #fallbackExtensionManager: ExtensionManager | undefined;
  #callbacks: BotHostCallbacks | undefined;
  #peerCallbacks: BotPeerCallbacks | undefined;
  #ledgerCache: PersistedBotLedger | undefined;
  // Split history from the live ledger once, not at every consumer (including tools,
  // approvals and recovery). Recombine only for persistence, never for the wire.
  #cancelledGroups: { record: PersistedCollabGroupRecord; members: BotDispatchItem[] }[] = [];
  #ledgerReady?: Promise<PersistedBotLedger>;
  // Unverified disk records are not active items. Keep their positions for lossless
  // serialization while Host is starting up or the session list is incomplete.
  #pendingWatches = new Map<BotDispatchItem, number>();
  #watchRecovery: Promise<void> | undefined;
  #ledgerTail: Promise<void> = Promise.resolve();
  readonly #launchingNodes = new WeakSet<BotCollabNode>();
  #internalCache: PersistedBotInternalState | undefined;
  readonly #migratedLegacyRuntimeIds = new Set<string>();
  readonly #migratedLegacySessionIds = new Set<string>();
  readonly #background = new BotBackgroundQueue();
  readonly #backgroundTimeoutMs: number;
  #loadingInternal: Promise<PersistedBotInternalState> | undefined;
  #authorizationEpoch = 0;
  #events = Promise.resolve();
  #writes = Promise.resolve();
  readonly #checking = new Set<string>();
  readonly #progress = new Map<string, WorkerProgress>();
  readonly #edgeTimers = new Map<BotDispatchItem, Map<WorkerEdge, ReturnType<typeof setTimeout>>>();
  #sawRunning = new WeakSet<BotDispatchItem>();
  #disposed = false;
  #conversation = 0;
  // Enter synchronously, before even loading the ledger. Publication guards
  // cannot race past a potential revocation while the foreman is thinking.
  readonly #pendingIntent = new Set<Promise<void>>();
  readonly #ownerTurn = new AsyncLocalStorage<{
    text: string; epoch: string; at: number; conversation: number; proposal?: Suggestion; intent?: Promise<unknown>;
    task: () => Promise<TaskIntent>; turn: string;
  }>();
  #cascade: Promise<unknown> = Promise.resolve();
  readonly #autoReleaseTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #waitTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #runningWaitChecks = new Set<string>();
  readonly #repoRootCache = new Map<string, string | null>();
  readonly #listeners = new Set<(snapshot: HostBotSnapshot) => void>();

  constructor(stateDir: string, options?: BotManagerOptions) {
    this.#botId = options?.botId?.trim() || ORBIS_DEFAULT_BOT_ID;
    this.#isDefault = options?.isDefault ?? (this.#botId === ORBIS_DEFAULT_BOT_ID);
    this.#defaultName = options?.defaultName?.trim() || "Orbis Bot";
    this.#defaultAvatarColor = options?.avatarColor ?? null;
    this.#defaultAvatarId = options?.avatarId ?? "mochi";
    this.#initialSoul = options?.initialSoul?.trim() ? options.initialSoul : DEFAULT_BOT_SOUL;
    this.#stateDir = resolve(stateDir);
    this.#ledgerPath = options?.ledgerPath ? resolve(options.ledgerPath) : join(this.#stateDir, LEDGER_FILE);
    this.#internalStatePath = options?.internalStatePath
      ? resolve(options.internalStatePath)
      : join(this.#stateDir, "bot", INTERNAL_STATE_FILE);
    this.#homeDir = options?.homeDir ? resolve(options.homeDir) : join(this.#stateDir, "bot", "home");
    this.#soulPath = join(this.#homeDir, "SOUL.md");
    this.#memoryPath = join(this.#homeDir, "MEMORY.md");
    this.#binPath = join(this.#homeDir, "bin", "orbis-bot");
    this.#sessionsRoot = join(this.#homeDir, "sessions");
    this.#memoryHistory = new BotMemoryHistoryStore(join(this.#homeDir, "memory", "history.json"));
    this.#backgroundTimeoutMs = options?.backgroundTimeoutMs ?? 15_000;
    this.#autoReleaseMs = Math.max(0, options?.autoReleaseMs ?? DEFAULT_AUTO_RELEASE_MS);
    this.#power = options?.power ?? createBackgroundRunPower();
    this.#extensionManager = options?.extensionManager;

    this.#modelResolver =
      options?.modelResolver ??
      new BotModelResolver({
        ...(options?.providers ? { providers: options.providers } : {}),
        botAuthPath: join(this.#stateDir, "bot", "auth.json"),
        piAgentDir: "",
      });

    this.#historyService = new BotHistoryService({
      listSessions: () => this.#collectHistorySessionRecords(),
      readSessionTranscript: async (session, maxMessages) => {
        const cb = this.#callbacks;
        if (!session.runtimeId && cb?.readExchange && this.#ownerTurn.getStore()?.proposal?.sessions.some(s =>
          suggestionKey(s) === suggestionKey(session))) {
          const current = await this.#ordinarySessions(await this.#loadLedger(), cb);
          if (!current.some(s => suggestionKey(s) === suggestionKey(session))) return [];
          const exchange = await cb.readExchange(session).catch(() => undefined);
          return exchange ? [{ role: "user", text: exchange.request }, { role: "assistant", text: exchange.result }] : [];
        }
        if (!session.runtimeId || !this.#callbacks?.readSessionOutput) return [];
        const out = await this.#callbacks
          .readSessionOutput({
            runtimeId: session.runtimeId,
            sessionId: session.sessionId,
            limit: maxMessages,
          })
          .catch(() => null);
        if (!out || out.runtimeId !== session.runtimeId || out.sessionId !== session.sessionId ||
            (out.agentKind && out.agentKind !== session.agentKind)) return [];
        return out.entries.map((e) => ({
          role: e.role === "tool" ? ("system" as const) : e.role,
          text: e.text,
        }));
      },
    });

    this.#coreEngine = new BotCoreEngine({
      cwd: this.#homeDir,
      sessionsRoot: this.#sessionsRoot,
      modelResolver: this.#modelResolver,
      preferredModelId: () => this.#ledgerCache?.modelId ?? null,
      buildSystemPrompt: () => this.#buildForemanSystemPrompt(),
      tools: [
        ...createBotCodingTools({
          botHomeDir: this.#homeDir,
          getProjectDirs: () => this.#ledgerCache?.projectDirs ?? [],
        }),
        ...createBotForemanTools(this.#createForemanToolCallbacks()),
      ],
    });

    this.#scheduler = new BotBackgroundScheduler({
      power: this.#power,
      readState: () => this.#readBackgroundSchedulerState(),
      runTidyUp: () => this.#runScheduledTidyUp(),
      runLookAround: () => this.#runScheduledLookAround(),
      recordTidyUpOutcome: (outcome) => this.#recordBackgroundOutcome("tidy_up", outcome),
      recordLookAroundOutcome: (outcome) => this.#recordBackgroundOutcome("look_around", outcome),
    });
  }

  get botId(): string {
    return this.#botId;
  }

  get isDefault(): boolean {
    return this.#isDefault;
  }

  get runtimeId(): string {
    return botRuntimeId(this.#botId);
  }

  get homeDir(): string {
    return this.#homeDir;
  }

  get skillsDir(): string {
    return join(this.#homeDir, "skills");
  }

  buildSystemPrompt(): Promise<string> {
    return this.#buildForemanSystemPrompt();
  }

  readSkill(skill: string, file?: string) {
    return readBotSkillResource({
      skillsDir: this.skillsDir,
      skill,
      ...(file !== undefined ? { file } : {}),
    });
  }

  listInstalledSkills(): Promise<InstalledSkillInfo[]> {
    return scanBotEffectiveSkills(this.skillsDir).catch(() => []);
  }

  async expandSkillPrompt(text: string): Promise<string> {
    const res = await expandBotSkillCommand({
      skillsDir: this.skillsDir,
      text,
    });
    return res.expandedText;
  }

  attachExtensions(extensions: ExtensionManager | undefined): void {
    this.#extensionManager = extensions;
  }

  #resolveExtensionManager(): ExtensionManager {
    if (this.#extensionManager) return this.#extensionManager;
    if (!this.#fallbackExtensionManager) {
      this.#fallbackExtensionManager = new ExtensionManager(this.#stateDir, {
        botStateDir: this.#stateDir,
      });
    }
    return this.#fallbackExtensionManager;
  }

  #isUnderCanonicalRoot(candidatePath: string, rootPath: string): boolean {
    const candVariants = this.#canonicalPathVariants(candidatePath);
    for (const rv of this.#canonicalPathVariants(rootPath)) {
      const prefix = rv.endsWith(sep) ? rv : `${rv}${sep}`;
      for (const cv of candVariants) {
        if (cv === rv || cv.startsWith(prefix)) return true;
      }
    }
    return false;
  }

  async listSkillCatalog(query?: string) {
    const ext = this.#resolveExtensionManager();
    const selfTarget = botSkillTargetId(this.#botId);
    const [snapshot, diskSsotSkills] = await Promise.all([
      ext.read(),
      scanSkillsDirectory(ext.skillsSsotDir).catch(() => []),
    ]);
    const diskByDir = new Map(diskSsotSkills.map((s) => [s.directory, s]));
    const seen = new Set<string>();
    const items: Array<{
      directory: string;
      name: string;
      description?: string;
      enabled: boolean;
      state: string;
      managed: boolean;
      builtin?: boolean;
      disableModelInvocation?: boolean;
      repoUrl?: string;
      sharedWithOtherTargets: boolean;
    }> = [];

    for (const def of BOT_BUILTIN_SKILLS) {
      seen.add(def.directory);
      items.push({
        directory: def.directory,
        name: def.name,
        description: def.description,
        enabled: true,
        state: "builtin",
        managed: false,
        builtin: true,
        sharedWithOtherTargets: false,
      });
    }

    for (const s of snapshot.skills) {
      if (s.origin === "builtin" || seen.has(s.directory)) continue;
      seen.add(s.directory);
      const selfBind = s.targets.find((b) => b.target === selfTarget);
      const diskMeta = diskByDir.get(s.directory);
      const sharedWithOtherTargets = s.targets.some((b) => b.target !== selfTarget && b.enabled === true);
      items.push({
        directory: s.directory,
        name: s.name,
        ...(s.description ? { description: s.description } : {}),
        enabled: selfBind?.enabled === true,
        state: selfBind?.state ?? "disabled",
        managed: true,
        ...(diskMeta?.disableModelInvocation ? { disableModelInvocation: true } : {}),
        ...(s.repoUrl ? { repoUrl: s.repoUrl } : {}),
        sharedWithOtherTargets,
      });
    }

    for (const d of diskSsotSkills) {
      if (seen.has(d.directory)) continue;
      items.push({
        directory: d.directory,
        name: d.name,
        ...(d.description ? { description: d.description } : {}),
        enabled: false,
        state: "unmanaged",
        managed: false,
        ...(d.disableModelInvocation ? { disableModelInvocation: true } : {}),
        sharedWithOtherTargets: false,
      });
    }

    const q = query?.trim().toLowerCase() ?? "";
    const filtered = q
      ? items.filter(
          (item) =>
            item.directory.toLowerCase().includes(q) ||
            item.name.toLowerCase().includes(q) ||
            (item.description ?? "").toLowerCase().includes(q),
        )
      : items;

    return {
      ok: true,
      botId: this.#botId,
      target: selfTarget,
      count: filtered.length,
      skills: filtered,
    };
  }

  async installSkill(args: {
    directory?: string;
    markdown?: string;
    extraFiles?: Array<{ path: string; content: string }> | Record<string, string>;
    sourceDir?: string;
    repoUrl?: string;
    subpath?: string;
    ref?: string;
    overwrite?: boolean;
  }) {
    await this.ensureHome();
    const ext = this.#resolveExtensionManager();
    const selfTarget = botSkillTargetId(this.#botId);
    const hasMarkdown = typeof args.markdown === "string" && args.markdown.trim().length > 0;
    const hasSourceDir = typeof args.sourceDir === "string" && args.sourceDir.trim().length > 0;
    const hasRepoUrl = typeof args.repoUrl === "string" && args.repoUrl.trim().length > 0;
    const modeCount = Number(hasMarkdown) + Number(hasSourceDir) + Number(hasRepoUrl);
    if (modeCount !== 1) {
      return {
        ok: false,
        error: "请在 markdown（直接编写）、sourceDir（本机目录导入）或 repoUrl（Git 仓库拉取）三种来源中择一提供",
      };
    }

    const normalizeExtraFiles = (
      raw: Array<{ path: string; content: string }> | Record<string, string> | undefined,
    ): Record<string, string> | undefined => {
      if (!raw) return undefined;
      if (Array.isArray(raw)) {
        const out: Record<string, string> = {};
        for (const entry of raw) {
          if (entry && typeof entry.path === "string" && typeof entry.content === "string") {
            out[entry.path] = entry.content;
          }
        }
        return Object.keys(out).length > 0 ? out : undefined;
      }
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw)) {
        if (typeof v === "string") out[k] = v;
      }
      return Object.keys(out).length > 0 ? out : undefined;
    };

    const executeStagedInstall = async (staged: {
      directory: string;
      markdown?: string;
      extraFiles?: Record<string, string>;
      sourceDir?: string;
      repoUrl?: string;
    }) => {
      const directory = validateSkillDirectory(staged.directory);
      if (isBotBuiltinSkill(directory)) {
        return {
          ok: false,
          directory,
          error: `「${directory}」是 Orbis Bot 官方内置技能，默认对所有 Bot 自动生效，无需安装或覆盖；请为新技能使用其他 directory 名称。`,
        };
      }
      const [snapshot, existingOnDisk] = await Promise.all([
        ext.read(),
        isDirectory(join(ext.skillsSsotDir, directory)),
      ]);
      const existingManaged = snapshot.skills.find((s) => s.id === directory || s.directory === directory);

      if (existingManaged || existingOnDisk) {
        if (args.overwrite !== true) {
          const alreadyEnabled = existingManaged?.targets.find((b) => b.target === selfTarget)?.enabled === true;
          return {
            ok: false,
            alreadyExists: true,
            directory,
            enabled: alreadyEnabled,
            error: `中央技能库已存在同名技能「${directory}」。若只需对当前 Bot 启用现有技能，请直接调用 toggle_skill({ skill: "${directory}", enabled: true })；若确需覆盖更新，请传 overwrite: true。`,
          };
        }
        if (existingManaged?.origin === "builtin") {
          return { ok: false, directory, error: `技能「${directory}」为受保护的内置技能，禁止覆盖` };
        }
        const usedByOtherTargets =
          existingManaged?.targets.some((b) => b.target !== selfTarget && b.enabled === true) ?? false;
        if (usedByOtherTargets) {
          return {
            ok: false,
            directory,
            error: `技能「${directory}」当前已被其他 Bot 或编码 Agent 启用，为保障多端隔离禁止覆盖共享技能；请改用新的 directory 名称，或调用 toggle_skill 直接启用现有技能。`,
          };
        }
      }

      const res = await ext.installSkill({
        directory,
        ...(staged.sourceDir ? { sourceDir: staged.sourceDir } : {}),
        ...(staged.markdown ? { markdown: staged.markdown } : {}),
        ...(staged.extraFiles ? { extraFiles: staged.extraFiles } : {}),
        ...(staged.repoUrl ? { repoUrl: staged.repoUrl } : {}),
        overwriteExisting: Boolean(args.overwrite),
        enabledTargets: { [selfTarget]: true },
      });
      await this.#callbacks?.refreshForemanMetadata?.(this.#botId).catch(() => undefined);
      const installedMeta = await readSkillFromDirectory(join(this.skillsDir, directory), directory).catch(
        () => undefined,
      );
      return {
        ok: res.status === "applied" || res.status === "unchanged",
        status: res.status,
        directory,
        name: installedMeta?.name ?? directory,
        ...(installedMeta?.description ? { description: installedMeta.description } : {}),
        disableModelInvocation: installedMeta?.disableModelInvocation === true,
        target: selfTarget,
        enabled: true,
        ...(res.message ? { message: res.message } : {}),
      };
    };

    try {
      if (hasMarkdown) {
        const rawDir = args.directory?.trim() ?? "";
        if (!rawDir) {
          return { ok: false, error: "使用 markdown 直接创建新技能时，必须指定单段 directory 目录名" };
        }
        const directory = validateSkillDirectory(rawDir);
        const parsedMeta = parseSkillMarkdown(args.markdown!, directory);
        if (!parsedMeta.description) {
          return {
            ok: false,
            error: "SKILL.md 顶部须包含 YAML frontmatter 并提供非空 description（例如 ---\\nname: my-skill\\ndescription: 触发条件与技能用途\\n---）",
          };
        }
        const extraFiles = normalizeExtraFiles(args.extraFiles);
        return await executeStagedInstall({
          directory,
          markdown: args.markdown!,
          ...(extraFiles ? { extraFiles } : {}),
        });
      }

      if (hasSourceDir) {
        const rawSource = args.sourceDir!.trim();
        if (!isAbsolute(rawSource) || !(await isDirectory(rawSource))) {
          return { ok: false, error: "sourceDir 必须是本机已存在的绝对目录路径" };
        }
        const canonicalSource = await realpath(rawSource);
        const home = homedir();
        const forbiddenRoots = [
          this.#stateDir,
          join(home, ".ssh"),
          join(home, ".gnupg"),
          join(home, ".aws"),
        ];
        if (forbiddenRoots.some((root) => this.#isUnderCanonicalRoot(canonicalSource, root))) {
          return { ok: false, error: "禁止从受保护配置或凭据目录导入技能" };
        }
        const ledger = await this.#loadLedger();
        await this.#ledgerTail;
        if (
          (ledger.projectDirs ?? []).length > 0 &&
          !this.#isPathWithinProjectScope(canonicalSource, ledger) &&
          !this.#isUnderCanonicalRoot(canonicalSource, ext.skillsSsotDir)
        ) {
          return {
            ok: false,
            error: "当前项目专属 Bot 仅允许从所管辖的项目目录、工作树或中央技能库导入技能",
          };
        }
        const inferredDir = validateSkillDirectory(args.directory?.trim() || basename(canonicalSource));
        await readSkillFromDirectory(canonicalSource, inferredDir);
        await this.#ledgerTail;
        if (!this.#isUnderCanonicalRoot(canonicalSource, ext.skillsSsotDir) && !this.#isPathWithinProjectScope(canonicalSource, ledger)) {
          return { ok: false, error: "技能目录不在当前项目 Bot 的管辖范围内" };
        }
        return await executeStagedInstall({
          directory: inferredDir,
          sourceDir: canonicalSource,
        });
      }

      return await withClonedGitSkill(
        {
          repoUrl: args.repoUrl!,
          ...(args.subpath ? { subpath: args.subpath } : {}),
          ...(args.ref ? { ref: args.ref } : {}),
          ...(args.directory ? { directory: args.directory } : {}),
        },
        async ({ sourceDir: clonedDir, directory, normalizedRepoUrl }) =>
          executeStagedInstall({
            directory,
            sourceDir: clonedDir,
            repoUrl: normalizedRepoUrl,
          }),
      );
    } catch (error) {
      if (
        error instanceof SkillValidationError ||
        error instanceof SkillConflictError ||
        error instanceof ExtensionError
      ) {
        return { ok: false, error: error.message };
      }
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async toggleSkill(args: { skill: string; enabled: boolean }) {
    await this.ensureHome();
    const query = args.skill.trim();
    if (!query) {
      return { ok: false, error: "请提供要开启或停用的 Skill 目录名或名称" };
    }
    const builtinHit = findBotBuiltinSkill(query);
    if (builtinHit) {
      return {
        ok: args.enabled,
        status: "unchanged" as const,
        directory: builtinHit.directory,
        name: builtinHit.name,
        builtin: true,
        target: botSkillTargetId(this.#botId),
        enabled: true,
        ...(args.enabled
          ? { message: `「${builtinHit.directory}」为 Orbis Bot 官方内置技能，默认始终启用，无需手动勾选。` }
          : { error: `「${builtinHit.directory}」为 Orbis Bot 官方内置技能，不支持停用。` }),
      };
    }
    const ext = this.#resolveExtensionManager();
    const selfTarget = botSkillTargetId(this.#botId);
    try {
      const snapshot = await ext.read();
      const lower = query.toLowerCase();
      const matched =
        snapshot.skills.find((s) => s.origin !== "builtin" && (s.id === query || s.directory === query)) ??
        snapshot.skills.find((s) => s.origin !== "builtin" && s.directory.toLowerCase() === lower) ??
        snapshot.skills.find((s) => s.origin !== "builtin" && s.name.toLowerCase() === lower);

      if (!matched) {
        if (args.enabled) {
          const diskSkills = await scanSkillsDirectory(ext.skillsSsotDir).catch(() => []);
          const diskMatch =
            diskSkills.find((s) => s.directory === query) ??
            diskSkills.find((s) => s.directory.toLowerCase() === lower) ??
            diskSkills.find((s) => s.name.toLowerCase() === lower);
          if (diskMatch) {
            const adopted = await ext.installSkill({
              directory: diskMatch.directory,
              sourceDir: diskMatch.ssotPath,
              overwriteExisting: false,
              enabledTargets: { [selfTarget]: true },
            });
            await this.#callbacks?.refreshForemanMetadata?.(this.#botId).catch(() => undefined);
            return {
              ok: adopted.status === "applied" || adopted.status === "unchanged",
              status: adopted.status,
              directory: diskMatch.directory,
              name: diskMatch.name,
              target: selfTarget,
              enabled: true,
              ...(adopted.message ? { message: adopted.message } : {}),
            };
          }
        }
        return {
          ok: false,
          error: `未在中央技能库中找到名为「${query}」的技能，请先调用 list_skill_catalog 查看可用技能或使用 install_skill 安装。`,
        };
      }

      const res = await ext.toggleSkill({
        skillId: matched.id,
        target: selfTarget,
        enabled: args.enabled,
      });
      await this.#callbacks?.refreshForemanMetadata?.(this.#botId).catch(() => undefined);
      return {
        ok: res.status === "applied" || res.status === "unchanged",
        status: res.status,
        directory: matched.directory,
        name: matched.name,
        target: selfTarget,
        enabled: args.enabled,
        ...(res.message ? { message: res.message } : {}),
      };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  get modelResolver(): BotModelResolver {
    return this.#modelResolver;
  }

  get coreEngine(): BotCoreEngine {
    return this.#coreEngine;
  }

  attachProviders(providers: ProviderManager | undefined): void {
    this.#modelResolver.setProviders(providers);
  }

  invalidateModels(): void {
    this.#modelResolver.invalidate();
  }

  setPeerCallbacks(peers: BotPeerCallbacks | undefined): void {
    this.#peerCallbacks = peers;
  }

  async isEnabled(): Promise<boolean> {
    const ledger = await this.#loadLedger();
    return ledger.enabled;
  }

  async readIdentityConfig(): Promise<{
    enabled: boolean;
    name: string;
    modelId: string | null;
    thinkingLevel: BotThinkingLevel;
    projectDirs: readonly string[];
  }> {
    const ledger = await this.#loadLedger();
    return {
      enabled: ledger.enabled,
      name: ledger.name,
      modelId: ledger.modelId ?? null,
      thinkingLevel: ledger.thinkingLevel ?? "medium",
      projectDirs: ledger.projectDirs ?? [],
    };
  }

  /** Returns recent memory change history (newest first) for Undo. */
  readMemoryHistory(): Promise<BotMemoryHistoryRow[]> {
    return this.#memoryHistory.list();
  }

  /** Reverts one memory history row against current MEMORY.md. */
  async undoMemoryChange(rowId: string): Promise<{ ok: boolean; undone: boolean; message: string }> {
    await this.ensureHome();
    try {
      const [files, rows] = await Promise.all([this.#readHomeFiles(), this.#memoryHistory.list()]);
      const res = computeUndoMemory(files.memory, rows, rowId);
      if (res.restored.length === 0 && res.removed.length === 0) {
        return { ok: false, undone: false, message: "该记录已被后续变更覆盖，没有可撤销的条目" };
      }
      await writeAtomicFile(this.#memoryPath, res.nextMemory, 0o600);
      await this.#memoryHistory.append("undo", files.memory, res.nextMemory);
      const ledger = await this.#loadLedger();
      await this.#saveLedger(ledger);
      this.#notify(await this.read());
      return {
        ok: true,
        undone: true,
        message: `已撤销记忆变更（恢复 ${res.restored.length} 条，移除 ${res.removed.length} 条）`,
      };
    } catch (error) {
      return {
        ok: false,
        undone: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async #consumeTurnMemoryDelta(ledger: PersistedBotLedger): Promise<string | null> {
    await this.ensureHome();
    const [files, topics] = await Promise.all([
      this.#readHomeFiles(),
      readTopicSummaries(this.#homeDir),
    ]);
    const sessionId = this.#coreEngine.getSessionId() ?? this.runtimeId;
    const nextTopicsSha = Object.fromEntries(topics.map((t) => [t.fileName, t.sha256]));
    const prev = this.#deliveredBaseline;
    if (!prev || prev.sessionId !== sessionId) {
      this.#deliveredBaseline = {
        sessionId,
        soul: files.soul,
        memory: files.memory,
        topicsSha: nextTopicsSha,
        allowApprovalDelegation: ledger.allowApprovalDelegation,
      };
      return null;
    }
    const delta = buildTurnContextDelta(prev, {
      soul: files.soul,
      memory: files.memory,
      topics,
      allowApprovalDelegation: ledger.allowApprovalDelegation,
    });
    this.#deliveredBaseline = {
      sessionId,
      soul: files.soul,
      memory: files.memory,
      topicsSha: nextTopicsSha,
      allowApprovalDelegation: ledger.allowApprovalDelegation,
    };
    return delta;
  }

  // Only genuine user turns may originate a grant. Peer prompts, scheduler
  // wakes, approval callbacks and tool output never inherit the last user text.
  async promptFromBackground(...args: Parameters<BotCoreEngine["prompt"]>) {
    this.#conversation++;
    const ledger = await this.#loadLedger();
    await this.#takeSuggestion(ledger);
    const delta = await this.#consumeTurnMemoryDelta(ledger).catch(() => null);
    const [rawPrompt, ...rest] = args;
    const effectivePrompt = delta ? `${delta}\n\n${rawPrompt}` : rawPrompt;
    try {
      return await this.#ownerTurn.exit(() => this.#coreEngine.prompt(effectivePrompt, ...rest));
    } finally {
      await this.#reconcileBotDiskAfterTurn(ledger).catch(() => undefined);
    }
  }

  // Consume even on refusal, topic change or interruption. Serialize with a
  // scan still publishing its ledger write. Only an adjacent owner turn gets it.
  #takeSuggestion(ledger: PersistedBotLedger, ownerAt?: number) {
    return this.#queueLedgerWrite(async () => {
      const state = ledger.suggestions;
      if (!state?.pending) return;
      const pending = state.pending;
      const last = ledger.notices?.at(-1);
      await this.#commitLedger(ledger, { suggestions: { seen: state.seen } });
      if (ownerAt !== undefined && ledger.enabled && ledger.lookAroundEnabled &&
          last?.id === proposalId(this.#botId, pending) && last.timestamp <= ownerAt) return pending;
    });
  }

  async #taskContract(ledger: PersistedBotLedger): Promise<TaskContract> {
    const owner = this.#ownerTurn.getStore();
    const goal = await owner?.task();
    await this.#ledgerTail;
    if (!owner || goal?.action !== "task" || owner.conversation !== this.#conversation ||
        owner.epoch !== ledger.decisionEpoch || this.#pendingIntent.size || !ledger.enabled || this.#disposed) {
      throw new BotError("本轮没有明确、有效的用户任务契约，请澄清目标和范围");
    }
    return Object.freeze({ turn: owner.turn, requirement: owner.text, scope: goal.scope, risk: goal.risk });
  }

  async #withdraw(ledger: PersistedBotLedger, internal: PersistedBotInternalState, targets: "all" | string[]) {
    const matches = (id: string) => targets === "all" || targets.includes(id);
    if (targets === "all" && ledger.decisionMode !== "manual") ledger.decisionEpoch = randomUUID();
    // Invalidate every affected capability before the first notification/await.
    const stopped = ledger.items.filter(i => matches(i.id) && ledger.deliveries[i.id] && ledger.deliveries[i.id]!.phase !== "stopped");
    for (const item of stopped) ledger.deliveries[item.id]!.withdrawn = true;
    for (const q of internal.queuedDispatches) {
      if (!matches(q.id)) continue;
      q.withdrawn = true;
      if (q.grant) q.grant.withdrawn = true;
    }
    for (const [id, meta] of Object.entries(internal.itemMeta)) {
      if (!matches(id)) continue;
      delete meta.handoff;
      delete meta.pendingWorkerPrompt;
    }
    for (const item of stopped) await this.#pauseDelivery(ledger, item, ledger.deliveries[item.id]!, "已按用户要求停止合并，保留工作树");
    await this.#saveInternalState(internal);
    await this.#checkpoint(ledger);
  }

  async promptFromOwner(text: string, ...args: Parameters<BotCoreEngine["prompt"]>) {
    const conversation = ++this.#conversation;
    const at = Date.now();
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const earlier = [...this.#pendingIntent];
    this.#pendingIntent.add(barrier);
    const finish = () => { this.#pendingIntent.delete(barrier); release(); };
    try {
      const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
      const proposal = await this.#takeSuggestion(ledger, at);
      const epoch = ledger.decisionEpoch;
      const tasks: TaskTarget[] = [
        ...ledger.items.filter(i => i.origin !== "watched" && (!i.pipelineGroupId || i.pipelineGroupId === i.id) &&
          !internal.queuedDispatches.some(q => q.id === i.id) && this.#canManageItem(ledger, i))
          .map(({ id, title }) => ({ id, title })),
        ...internal.queuedDispatches.filter(q => this.#isPathWithinProjectScope(q.repoPath, ledger) &&
          (!q.inheritCwd || this.#isPathWithinProjectScope(q.inheritCwd, ledger))).map(({ id, title }) => ({ id, title, queued: true })),
      ];
      // Snapshot context BEFORE this turn can add tool output. One decision per
      // direct owner turn, lazy unless an outstanding capability can be revoked.
      const chat = (await this.#coreEngine.readPersistedTranscript()).slice(-6).map(m => ({ role: m.role, text: m.text.slice(-480) }));
      let decision: Promise<TaskIntent> | undefined;
      const task = () => decision ??= this.#background.run(signal => {
        if (!text.trim() || text.length > 16_384) return Promise.resolve(undefined);
        return this.#coreEngine.reviewJson(taskIntentPrompt, { owner: text, chat, tasks }, signal);
      }, this.#backgroundTimeoutMs).then(value => parseTaskIntent(value, text, tasks));
      const active = this.#launchSlots || internal.queuedDispatches.length ||
        tasks.some(t => ledger.deliveries[t.id] || internal.itemMeta[t.id]?.handoff || internal.itemMeta[t.id]?.pendingWorkerPrompt);
      const action = active ? await task() : undefined;
      if (action?.action === "stop") {
        await this.#withdraw(ledger, internal, action.targets);
        return { ok: true, outcome: "completed" as const, text: "已撤回对应任务的托管授权，保留现场；不会回滚已合入的提交。" };
      }
      await Promise.all(earlier);
      if (conversation !== this.#conversation || epoch !== ledger.decisionEpoch || this.#disposed) {
        return { ok: false, outcome: "aborted" as const, text: "" };
      }
      if (action?.action === "unresolved") {
        return { ok: true, outcome: "completed" as const, text: "无法唯一定位原任务，请提供准确任务编号。" };
      }
      if (action?.action === "unclear") {
        // No guessed target, no new grant. Hold active publication on an
        // unresolved possible stop, without silently revoking unrelated tasks.
        for (const item of ledger.items) {
          const d = ledger.deliveries[item.id];
          if (d && !d.withdrawn && d.phase !== "stopped" && d.phase !== "blocked") {
            await this.#pauseDelivery(ledger, item, d, "无法确认本轮任务范围，暂停托管，请核实");
          }
        }
        await this.#checkpoint(ledger);
        return { ok: true, outcome: "completed" as const, text: "未能确认任务目标或范围，请说明要处理的任务编号和限制。" };
      }
      finish();
      if (action?.action === "resume") {
        const previous = ledger.notices?.at(-1);
        const message = await this.#takeOver(ledger, action.id, conversation, epoch);
        const latest = ledger.notices?.at(-1);
        const notified = this.#callbacks?.publishBotNotice && latest !== previous && latest?.subject === action.id;
        return { ok: true, outcome: "completed" as const, text: notified ? "" : message };
      }
      const delta = await this.#consumeTurnMemoryDelta(ledger).catch(() => null);
      const [rawPrompt, ...rest] = args;
      const effectivePrompt = delta ? `${delta}\n\n${rawPrompt}` : rawPrompt;
      try {
        return await this.#ownerTurn.run(
          { text, epoch, conversation, at, task, turn: randomUUID(), ...(proposal ? { proposal } : {}) },
          () => this.#coreEngine.prompt(effectivePrompt, ...rest),
        );
      } finally {
        await this.#reconcileBotDiskAfterTurn(ledger).catch(() => undefined);
      }
    } finally { finish(); }
  }

  async drainPendingNotices(): Promise<void> {
    const ledger = await this.#loadLedger();
    await this.#reconcileBotDiskAfterTurn(ledger);
  }

  async #closeDispatchedRuntime(
    item: BotDispatchItem,
    options?: { archive?: boolean; requireConfirmation?: boolean },
  ): Promise<boolean> {
    if (item.origin === "watched") return false;
    this.#cancelAutoRelease(item.id);
    if (!item.runtimeId && !item.sessionId) return true;
    const cb = this.#callbacks;
    if (!cb?.closeRuntime) {
      return !options?.requireConfirmation || cb?.runtimeStatus(item.runtimeId, item.sessionId) === "offline";
    }
    const before = cb.runtimeStatus(item.runtimeId, item.sessionId);
    if (!item.runtimeId && before === "offline") {
      if (options?.archive && item.sessionId) {
        await cb
          .closeRuntime({
            runtimeId: "",
            agentKind: item.agentKind,
            sessionId: item.sessionId,
            archive: true,
          })
          .catch(() => false);
      }
      return true;
    }
    const closed = await cb
      .closeRuntime({
        runtimeId: item.runtimeId ?? "",
        agentKind: item.agentKind,
        sessionId: item.sessionId,
        ...(options?.archive ? { archive: true } : {}),
      })
      .catch(() => false);
    return closed || before === "offline" || cb.runtimeStatus(item.runtimeId, item.sessionId) === "offline";
  }

  #retireDispatchedItems(internal: { retiredBotRuntimeIds: string[]; retiredBotSessionIds: string[] }, items: readonly BotDispatchItem[]): boolean {
    let changed = false;
    const rtSet = new Set(internal.retiredBotRuntimeIds);
    const sessSet = new Set(internal.retiredBotSessionIds);
    for (const item of items) {
      if (item.origin === "watched") continue;
      if (item.runtimeId && !rtSet.has(item.runtimeId)) {
        rtSet.add(item.runtimeId);
        changed = true;
      }
      if (item.sessionId && !sessSet.has(item.sessionId)) {
        sessSet.add(item.sessionId);
        changed = true;
      }
    }
    if (changed) {
      internal.retiredBotRuntimeIds = [...rtSet].slice(-MAX_RETIRED_IDS);
      internal.retiredBotSessionIds = [...sessSet].slice(-MAX_RETIRED_IDS);
    }
    return changed;
  }

  async ownedTargetSet(includeWatches = false): Promise<{ homeDir: string; runtimeIds: string[]; sessionIds: string[] }> {
    const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
    const runtimeIds = new Set<string>([this.runtimeId]);
    const sessionIds = new Set<string>([this.runtimeId]);
    if (ledger.runtimeId) runtimeIds.add(ledger.runtimeId);
    if (ledger.sessionId) sessionIds.add(ledger.sessionId);
    for (const rid of internal.retiredBotRuntimeIds) if (rid) runtimeIds.add(rid);
    for (const sid of internal.retiredBotSessionIds) if (sid) sessionIds.add(sid);
    // Watches are not owned workers. Include even quarantined watches only as
    // a veto for ordinary-session changes, never to hide them from the catalog.
    for (const item of includeWatches ? [...ledger.items, ...this.#pendingWatches.keys()] : ledger.items) {
      if (includeWatches || item.origin !== "watched") {
        if (item.runtimeId) runtimeIds.add(item.runtimeId);
        if (item.sessionId) sessionIds.add(item.sessionId);
      }
    }
    return {
      homeDir: this.#homeDir,
      runtimeIds: [...runtimeIds],
      sessionIds: [...sessionIds],
    };
  }

  async collectOwnedTargets(includeWatches = false): Promise<{ homeDirs: string[]; runtimeIds: string[]; sessionIds: string[] }> {
    const owned = await this.ownedTargetSet(includeWatches);
    return {
      homeDirs: [owned.homeDir],
      runtimeIds: owned.runtimeIds,
      sessionIds: owned.sessionIds,
    };
  }

  attachHost(callbacks: BotHostCallbacks | undefined): void {
    this.#callbacks = callbacks;
    if (!callbacks) {
      void this.dispose();
    } else {
      this.#disposed = false;
      this.#scheduler.start();
    }
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    this.#authorizationEpoch++;
    this.#scheduler.stop();
    this.#clearEdges();
    this.#background.cancelAll();
    for (const timer of this.#autoReleaseTimers.values()) clearTimeout(timer);
    this.#autoReleaseTimers.clear();
    for (const timer of this.#waitTimers.values()) clearTimeout(timer);
    this.#waitTimers.clear();
    await this.#coreEngine.close().catch(() => undefined);
    await this.#events;
    await this.#writes;
  }

  async warmup(): Promise<void> {
    const [ledger, internal] = await Promise.all([this.#loadLedgerWithWatches(), this.#loadInternalState()]);
    if (ledger.enabled) {
      await this.ensureHome();
    }
    this.#restoreTimers(ledger, internal);
    let interrupted = false;
    for (const item of ledger.items) {
      const d = ledger.deliveries[item.id];
      if (d && d.phase !== "blocked" && d.phase !== "stopped") {
        await this.#pauseDelivery(ledger, item, d, "Host 中断，请核对工作树后重新验证");
        interrupted = true;
      }
    }
    if (interrupted) await this.#checkpoint(ledger);
    if (ledger.enabled && this.#callbacks && internal.queuedDispatches.length) {
      await this.#advanceDependentDispatches(ledger);
    }
    if (ledger.enabled && this.#callbacks) await this.#recoverEvents();
  }

  #foremanStatus(ledger: PersistedBotLedger): BotStatus {
    if (!ledger.enabled) return "offline";
    if (this.#coreEngine.isRunning()) return "running";
    if (this.#callbacks?.foremanRuntimeStatus) {
      const st = this.#callbacks.foremanRuntimeStatus(this.runtimeId);
      if (st !== "offline") return st;
    }
    return "idle";
  }

  async #readBackgroundSchedulerState() {
    const [ledger, internal, files] = await Promise.all([
      this.#loadLedger(),
      this.#loadInternalState(),
      this.#readHomeFiles(),
    ]);
    const ownStatus = this.#foremanStatus(ledger);
    const botIdle = Boolean(this.#callbacks && ledger.enabled && ownStatus === "idle");
    const memoryLineCount = files.memory
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0).length;
    const hasPendingItems = ledger.items.some((i) => i.status === "running" || i.status === "needs_you");
    const hasActionableLookAroundSignals =
      hasPendingItems || internal.queuedDispatches.length > 0 || internal.waits.length > 0 ||
      Boolean(botIdle && ledger.lookAroundEnabled && this.#callbacks?.listCatalogSessions && this.#callbacks.readExchange && !ledger.suggestions?.pending &&
        (this.#callbacks.hostIdle?.() ?? true));
    return {
      enabled: ledger.enabled,
      autoTidyUp: ledger.autoTidyUp,
      lookAroundEnabled: ledger.lookAroundEnabled,
      lookAroundIntervalMinutes: ledger.lookAroundIntervalMinutes,
      botIdle,
      memoryLineCount,
      lastTidyUpAt: internal.lastTidyUpAt,
      lastLookAroundAt: internal.lastLookAroundAt,
      consecutiveTidyUpFailures: internal.consecutiveTidyUpFailures,
      consecutiveLookAroundFailures: internal.consecutiveLookAroundFailures,
      hasActionableLookAroundSignals,
    };
  }

  /** Runs two-phase Tidy-up (zero-LLM status migration + tool-free JSON ops). */
  async tidyMemoryNow(signal?: AbortSignal): Promise<TidyUpApplyResult> {
    await this.ensureHome();
    const [files, internal] = await Promise.all([this.#readHomeFiles(), this.#loadInternalState()]);
    const today = botMemoryDate();
    const migration = statusMigrationPlan(files.memory, today);
    const rawLines = files.memory.replace(/\r\n/g, "\n").split("\n");
    if (rawLines.at(-1) === "") rawLines.pop();
    const memoryAfterMigration = migration
      ? rawLines.filter((_, idx) => !migration.removeIndices.has(idx)).join("\n")
      : files.memory;
    const postSnapshot = memorySnapshot(memoryAfterMigration);

    let reply = "[]";
    if (postSnapshot.length > 0) {
      const [memoryFiles, transcript] = await Promise.all([
        readTidyUpMemoryFiles(this.#homeDir),
        this.#coreEngine.readPersistedTranscript().catch(() => []),
      ]);
      const since = internal.lastTidyUpAt ?? Date.now() - 24 * 60 * 60 * 1000;
      const chats: TidyUpChatLine[] = transcript
        .filter((m) => m.timestamp >= since)
        .map((m) => ({ by: m.role === "user" ? ("owner" as const) : ("bot" as const), text: m.text }));
      const prompt = tidyUpOpsPrompt({ memory: memoryAfterMigration, files: memoryFiles, chats });
      const effectiveSignal = signal ?? AbortSignal.timeout(60_000);
      const modelReply = await this.#coreEngine.runToolFreePrompt(prompt.systemPrompt, prompt.userPrompt, effectiveSignal);
      if (modelReply === null) {
        if (!migration) {
          return { ok: false, error: "整理模型调用失败或无可用模型", skipped: [] };
        }
        reply = "";
      } else {
        reply = modelReply;
      }
    }

    const result = await applyTidyUpOps({
      homeDir: this.#homeDir,
      history: this.#memoryHistory,
      originalMemory: files.memory,
      memoryAfterMigration,
      reply,
      migration,
      today,
    });
    if (result.ok) {
      const ledger = await this.#loadLedger();
      await this.#saveLedger(ledger);
      this.#notify(await this.read());
    }
    return result;
  }

  async #runScheduledTidyUp(): Promise<boolean> {
    const res = await this.#background.run(signal => this.tidyMemoryNow(signal), 60_000);
    return Boolean(res?.ok);
  }

  async #runScheduledLookAround(): Promise<boolean> {
    await this.#recoverEvents();
    // Optional help must not count a missing model or a partial catalog as a
    // failure of the existing work recovery schedule.
    await this.#suggest().catch(() => undefined);
    return true;
  }

  async #suggest(): Promise<void> {
    const cb = this.#callbacks;
    if (!cb?.listCatalogSessions || !cb.readExchange) return;
    const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
    if (internal.waits.length || internal.queuedDispatches.length) return;
    const conversation = this.#conversation, power = this.#power.epoch(), revision = ledger.revision;
    const current = () => !this.#disposed && cb === this.#callbacks && ledger.enabled && ledger.lookAroundEnabled &&
      !ledger.suggestions?.pending && conversation === this.#conversation && revision === ledger.revision &&
      this.#foremanStatus(ledger) === "idle" && (cb.hostIdle?.() ?? true) && power === this.#power.epoch() && this.#power.settled();
    if (!current() || ledger.items.some(i => i.status === "running" || i.status === "needs_you")) return;
    const seen = ledger.suggestions?.seen ?? [];
    const changes = changedSessions(await this.#ordinarySessions(ledger, cb), seen);
    if (!changes.length || !current()) return;
    const observed = changes.map(suggestionKey);
    const candidates: Candidate[] = [];
    const evidence: (SessionExchange & { index: number; project: string; agent: AgentKind })[] = [];
    for (const session of changes) {
      if (!current()) return;
      const exchange = await cb.readExchange(session).catch(() => undefined);
      // Never truncate away a caveat, remaining task or a condition on delivery.
      if (!exchange?.request.trim() || !exchange.result.trim() || exchange.request.length + exchange.result.length > 2400) continue;
      // Renaming a chat or touching its file isn't a new reason to ask.
      const key = exchangeKey(exchange);
      const content = eventKey(session.agentKind, session.sessionId, session.cwd, key);
      observed.push(content);
      if (seen.includes(content)) continue;
      evidence.push({ index: candidates.length, project: session.cwd, agent: session.agentKind,
        request: exchange.request, result: exchange.result });
      candidates.push({ ...session, exchangeKey: key });
    }
    let pending: Suggestion | undefined;
    if (candidates.length && current()) {
      const chat = (await this.#coreEngine.readPersistedTranscript()).slice(-6).map(m => ({ role: m.role, text: m.text.slice(-480) }));
      if (!current()) return;
      const answer = await this.#background.run(signal => this.#coreEngine.reviewJson(suggestionPrompt, { chat, evidence }, signal), this.#backgroundTimeoutMs);
      pending = selectSuggestion(answer, candidates);
      if (pending && current()) {
        const fresh = new Set((await this.#ordinarySessions(ledger, cb)).map(suggestionKey));
        if (pending.sessions.some(s => !fresh.has(suggestionKey(s)))) pending = undefined;
      }
    }
    const next = { seen: [...seen.filter(k => !observed.includes(k)), ...observed].slice(-256) };
    await this.#queueLedgerWrite(async () => {
      if (!current()) return;
      if (!pending) return this.#commitLedger(ledger, { suggestions: next });
      const notice: BotNotice = { id: proposalId(this.#botId, pending), kind: "suggestion", subject: pending.kind,
        text: suggestionText(pending), timestamp: Date.now() };
      const notices = [...(ledger.notices ?? []), notice].slice(-MAX_PENDING_NOTICES);
      await this.#commitLedger(ledger, { suggestions: { ...next, pending }, notices });
      if (conversation !== this.#conversation || this.#disposed || cb !== this.#callbacks || !ledger.lookAroundEnabled ||
          this.#foremanStatus(ledger) !== "idle" || !(cb.hostIdle?.() ?? true) || power !== this.#power.epoch()) {
        await this.#commitLedger(ledger, { suggestions: next, notices: ledger.notices?.filter(n => n.id !== notice.id) ?? [] });
        return;
      }
      cb.publishBotNotice?.(this.#botId, notice);
    });
  }

  // Unlike search_history, this path needs neither repository discovery nor
  // live titles and synthetic timestamps. The Host also excludes fleet targets.
  async #ordinarySessions(ledger: PersistedBotLedger, cb: BotHostCallbacks) {
    const [catalog, live, protectedTargets] = await Promise.all([
      cb.listCatalogSessions!(true), (cb.deliverySessions ?? cb.listSessions)(), this.ownedTargetSet(true),
    ]);
    const excluded = new Set([...protectedTargets.sessionIds, ...protectedTargets.runtimeIds, ...live.map(s => s.sessionId)]);
    const ordinary = catalog.filter(s => (s.agentKind === "pi" || s.agentKind === "claude" || isCodexKind(s.agentKind)) &&
      s.archived === false && !s.online && !s.runtimeId && s.status === "idle" &&
      !isBotRuntimeId(s.sessionId) && !excluded.has(s.sessionId) && isAbsolute(s.cwd) && !this.#isInsideBotHome(s.cwd));
    // Resolve each distinct directory asynchronously, not synchronously per catalog
    // row. For unsolicited help stick to explicit projects, not derived worktrees.
    const canonical = (dir: string) => realpath(dir).catch(() => undefined);
    const roots = await Promise.all((ledger.projectDirs ?? []).map(canonical));
    const home = await canonical(this.#homeDir);
    const permitted = new Set<string>();
    await Promise.all([...new Set(ordinary.map(s => s.cwd))].map(async dir => {
      const cwd = await canonical(dir);
      if (!cwd || (home && (cwd === home || cwd.startsWith(home + sep)))) return;
      if (!roots.length || roots.some(root => root && (cwd === root || cwd.startsWith(root.endsWith(sep) ? root : root + sep)))) permitted.add(dir);
    }));
    return ordinary.filter(s => permitted.has(s.cwd));
  }

  async #recordBackgroundOutcome(
    kind: "tidy_up" | "look_around",
    outcome: { ok: boolean; slept: boolean; at: number; autoDisabled: boolean },
  ): Promise<void> {
    const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
    let ledgerChanged = false;
    if (kind === "tidy_up") {
      if (outcome.ok) {
        internal.lastTidyUpAt = outcome.at;
        internal.consecutiveTidyUpFailures = 0;
      } else if (!outcome.slept) {
        internal.consecutiveTidyUpFailures += 1;
        if (outcome.autoDisabled && ledger.autoTidyUp) {
          ledger.autoTidyUp = false;
          ledgerChanged = true;
        }
      }
    } else {
      if (outcome.ok) {
        internal.lastLookAroundAt = outcome.at;
        internal.consecutiveLookAroundFailures = 0;
      } else if (!outcome.slept) {
        internal.consecutiveLookAroundFailures += 1;
        if (outcome.autoDisabled && ledger.lookAroundEnabled) {
          ledger.lookAroundEnabled = false;
          ledgerChanged = true;
        }
      }
    }
    await this.#saveInternalState(internal);
    if (ledgerChanged) {
      await this.#saveLedger(ledger);
    }
    this.#notify(await this.read());
  }

  ownsBotRuntime(runtimeId: string): boolean {
    return runtimeId === this.runtimeId && this.#ledgerCache?.enabled !== false;
  }

  subscribe(listener: (snapshot: HostBotSnapshot) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #notify(snapshot: HostBotSnapshot): void {
    this.#callbacks?.onChanged?.(snapshot);
    for (const fn of this.#listeners) fn(snapshot);
  }

  #loadLedger(): Promise<PersistedBotLedger> {
    // All writers must keep the same live object, including during cold start/migration.
    return this.#ledgerReady ??= this.#initializeLedger();
  }

  // As on the clients, explicit ownership includes earlier rounds. A stale or
  // ambiguous node link cannot confer authority over a watch or another task.
  #collabOwner(ledger: PersistedBotLedger, item: BotDispatchItem) {
    if (item.origin === "watched") return;
    const groups = ledger.collabGroups ?? [];
    if (!groups.length) return;
    if (item.pipelineGroupId) return groups.find(r => r.group.groupId === item.pipelineGroupId);
    const delivery = this.#delivery(ledger, item.id);
    if (delivery) return groups.find(r => r.group.groupId === delivery.pair?.id);
    const owners = groups.filter(r => r.group.nodes.some(n => n.itemId === item.id));
    return owners.length === 1 ? owners[0] : undefined;
  }

  #detachCancelled(ledger: PersistedBotLedger) {
    const groups = ledger.collabGroups ?? [];
    const cancelled = groups.filter(r => r.group.status === "cancelled");
    if (!cancelled.length) return;
    const members = new Map(cancelled.map(r => [r, [] as BotDispatchItem[]]));
    ledger.items = ledger.items.filter(item => {
      const owner = this.#collabOwner(ledger, item);
      const bucket = owner && members.get(owner);
      if (!bucket) return true;
      bucket.push(item);
      if (ledger.settling === item.id) delete ledger.settling;
      return false;
    });
    ledger.collabGroups = groups.filter(r => !members.has(r));
    for (const [record, items] of members) this.#cancelledGroups.push({ record, members: items });
    this.#cancelledGroups = this.#cancelledGroups.slice(-MAX_GROUPS);
  }

  async #initializeLedger(): Promise<PersistedBotLedger> {
    try {
      const raw = JSON.parse(await readFile(this.#ledgerPath, "utf8")) as Record<string, unknown>;
      const enabled = raw.enabled !== false;
      const rawRuntimeId = typeof raw.runtimeId === "string" && raw.runtimeId.trim() ? raw.runtimeId.trim() : null;
      const rawSessionId = typeof raw.sessionId === "string" && raw.sessionId.trim() ? raw.sessionId.trim() : null;
      let needsMigrationSave = raw.version !== 2 || "agentKind" in raw || "spawnMode" in raw;
      if (rawRuntimeId && !isBotRuntimeId(rawRuntimeId)) {
        this.#migratedLegacyRuntimeIds.add(rawRuntimeId);
        needsMigrationSave = true;
      }
      if (rawSessionId && !isBotRuntimeId(rawSessionId)) {
        this.#migratedLegacySessionIds.add(rawSessionId);
        needsMigrationSave = true;
      }
      const canonicalId = enabled ? this.runtimeId : null;
      if (rawRuntimeId !== canonicalId || rawSessionId !== canonicalId) {
        needsMigrationSave = true;
      }
      const workerPermissions = BotCodexPermissionsSchema.safeParse(raw.codexWorkerPermissions);
      this.#ledgerCache = {
        version: 2,
        // Old ledgers without the field use the new default. Malformed or unreadable
        // settings must never be interpreted as permission to use full access.
        ...(raw.codexWorkerPermissions === undefined ? {} : {
          codexWorkerPermissions: workerPermissions.success ? workerPermissions.data : { sandbox: "readOnly" },
        }),
        revision:
          typeof raw.revision === "number" && Number.isSafeInteger(raw.revision) && raw.revision >= 0
            ? raw.revision
            : 0,
        enabled,
        allowApprovalDelegation: raw.allowApprovalDelegation === true,
        decisionMode: raw.version === 2 && typeof raw.decisionEpoch === "string" && raw.decisionEpoch
          ? BotDecisionModeSchema.safeParse(raw.decisionMode).data ?? "manual" : "manual",
        decisionEpoch: typeof raw.decisionEpoch === "string" && raw.decisionEpoch ? raw.decisionEpoch : randomUUID(),
        deliveries: (raw.deliveries ?? {}) as Record<string, Delivery>,
        autoTidyUp: raw.autoTidyUp !== false,
        lookAroundEnabled: raw.lookAroundEnabled === true,
        lookAroundIntervalMinutes:
          typeof raw.lookAroundIntervalMinutes === "number" && Number.isFinite(raw.lookAroundIntervalMinutes)
            ? Math.min(1440, Math.max(30, Math.round(raw.lookAroundIntervalMinutes)))
            : 120,
        name:
          typeof raw.name === "string" && raw.name.trim()
            ? raw.name.trim().slice(0, 128)
            : this.#defaultName,
        avatarColor:
          typeof raw.avatarColor === "string" && raw.avatarColor.trim()
            ? raw.avatarColor.trim().slice(0, 32)
            : this.#defaultAvatarColor,
        avatarId:
          typeof raw.avatarId === "string" && raw.avatarId.trim()
            ? raw.avatarId.trim().slice(0, 32)
            : this.#defaultAvatarId,
        worktreeRoot:
          typeof raw.worktreeRoot === "string" && raw.worktreeRoot.trim()
            ? raw.worktreeRoot.trim()
            : null,
        projectDirs: normalizeProjectDirs(Array.isArray(raw.projectDirs) ? raw.projectDirs : []),
        sessionId: canonicalId,
        runtimeId: canonicalId,
        ...(typeof raw.settling === "string" ? { settling: raw.settling } : {}),
        suggestions: restoreSuggestions(raw.suggestions),
        notices: Array.isArray(raw.notices) ? raw.notices.slice(-MAX_PENDING_NOTICES) : [],
        items: Array.isArray(raw.items) ? raw.items as BotDispatchItem[] : [],
        modelId:
          typeof raw.modelId === "string" && raw.modelId.trim()
            ? raw.modelId.trim().slice(0, 160)
            : null,
        thinkingLevel: BotThinkingLevelSchema.catch("medium").parse(raw.thinkingLevel),
        settledRecords: Array.isArray(raw.settledRecords)
          ? (raw.settledRecords as BotSettledRecord[]).slice(-64)
          : [],
        dispatchResults: Object.fromEntries(Object.entries(raw.dispatchResults ?? {}).filter(([, result]) =>
          result && [result.head, result.root, result.gitDir, result.branch].every(v => typeof v === "string"))),
        dispatchLinks: Object.fromEntries(Object.entries(raw.dispatchLinks ?? {}).filter(([, link]) =>
          link && validParents(link.afterIds) && (link.dependencyKind === "relay" ||
            (link.dependencyKind === "review" && link.afterIds.length === 1)))),
        collabGroups: Array.isArray(raw.collabGroups)
          ? (raw.collabGroups as PersistedCollabGroupRecord[]).map(record => {
              // Older drafts never recorded the owner's restrictions. Do not
              // turn an old implementation label into a full-access request.
              if (record.group.status !== "cancelled" && !validContract(record.contract)) {
                delete record.contract;
                for (const node of record.group.nodes) node.readOnly = true;
              }
              return record;
            })
          : [],
      };
      if (needsMigrationSave) {
        await writeAtomicFile(this.#ledgerPath, `${JSON.stringify(this.#ledgerCache, null, 2)}\n`, 0o600).catch(
          () => undefined,
        );
      }
    } catch (error) {
      this.#ledgerCache = {
        version: 2,
        ...((error as NodeJS.ErrnoException).code === "ENOENT" ? {} : { codexWorkerPermissions: { sandbox: "readOnly" } }),
        revision: 0,
        enabled: true,
        allowApprovalDelegation: false,
        decisionMode: "manual", decisionEpoch: randomUUID(), deliveries: {},
        autoTidyUp: true,
        lookAroundEnabled: false,
        lookAroundIntervalMinutes: 120,
        name: this.#defaultName,
        avatarColor: this.#defaultAvatarColor,
        avatarId: this.#defaultAvatarId,
        worktreeRoot: null,
        projectDirs: [],
        sessionId: this.runtimeId,
        runtimeId: this.runtimeId,
        items: [],
        modelId: null,
        settledRecords: [],
        collabGroups: [],
      };
    }
    // Partition before applying the live limits: cancelled groups must neither
    // occupy a slot nor lose ownership of old rounds when a new group arrives.
    this.#detachCancelled(this.#ledgerCache);
    this.#ledgerCache.collabGroups = (this.#ledgerCache.collabGroups ?? []).slice(-MAX_GROUPS);
    this.#ledgerCache.items = this.#ledgerCache.items.slice(0, MAX_ITEMS);
    // A saved cwd can be stale in either direction. Do not prune from it, or
    // call listSessions here: Fleet's filter re-enters #loadLedger via ownedTargetSet.
    this.#ledgerCache.items = this.#ledgerCache.items.filter((item, index) => {
      if (item?.origin !== "watched") return true;
      this.#pendingWatches.set(item, index);
      return false;
    });
    return this.#ledgerCache;
  }

  #withWatches(items: BotDispatchItem[], watches = this.#pendingWatches): BotDispatchItem[] {
    if (!watches.size) return items;
    const result = [...items];
    for (const [item, index] of watches) result.splice(index, 0, item);
    return result.slice(0, MAX_ITEMS);
  }

  async #loadLedgerWithWatches(): Promise<PersistedBotLedger> {
    const ledger = await this.#loadLedger();
    const cb = this.#callbacks;
    if (!cb || !this.#pendingWatches.size) return ledger;
    this.#watchRecovery ??= this.#queueLedgerWrite(async () => {
      // HostService substitutes runtimeId for a missing native sessionId. It
      // proves neither that a watch has returned nor that its ID was reused.
      const sessions = (await cb.listSessions()).filter(s => s.runtimeId && !isBotRuntimeId(s.runtimeId) &&
        s.agentKind && s.sessionId && s.sessionId !== s.runtimeId);
      if (cb !== this.#callbacks || !sessions.length) return;
      const pending = new Map<BotDispatchItem, number>();
      const restored = new Map<BotDispatchItem, number>();
      let removed = 0;
      let changed = false;
      for (const [item, index] of this.#pendingWatches) {
        const live = this.#watchSession(item, sessions, "cold");
        if (live === undefined || (live && (!live.cwd || !isAbsolute(live.cwd)))) {
          pending.set(item, index - removed);
          continue;
        }
        const next = this.#relocateWatch(item, live);
        if (next && this.#isPathWithinProjectScope(next.cwd, ledger)) {
          restored.set(next, index - removed - pending.size);
          if (next !== item) changed = true;
        } else {
          removed++;
        }
      }
      const merge = (items: BotDispatchItem[]) => this.#withWatches(items, restored);
      if (removed || changed) {
        await this.#commitLedger(ledger, {}, merge, pending);
      } else {
        // Identical records are already durable; don't churn the revision on restart.
        ledger.items = merge(ledger.items);
        this.#pendingWatches = pending;
      }
    }).catch(() => {
      // A failed probe or rename leaves all records quarantined for the next
      // read/runtime event, never falling back to a new unrestricted ledger.
    }).finally(() => { this.#watchRecovery = undefined; });
    await this.#watchRecovery;
    return ledger;
  }

  // Serialize the revision check, configuration work and replacement with every other
  // ledger writer for this Bot. A rejected operation must not poison the queue.
  #queueLedgerWrite<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#ledgerTail.then(operation);
    this.#ledgerTail = result.then(() => undefined, () => undefined);
    return result;
  }

  #saveLedger(ledger: PersistedBotLedger): Promise<void> {
    return this.#queueLedgerWrite(() => this.#commitLedger(ledger));
  }

  // Only called inside #queueLedgerWrite. Serialize at the head of the queue so a
  // waiting item update picks up the last *successful* scope. Publish only the delta:
  // workers can still update items on the live object while rename is pending.
  async #commitLedger(
    ledger: PersistedBotLedger,
    changes: Partial<PersistedBotLedger> = {},
    editItems: (items: BotDispatchItem[]) => BotDispatchItem[] = items => items,
    pending = this.#pendingWatches,
  ): Promise<void> {
    const revision = ledger.revision + 1;
    const next = { ...ledger, ...changes, revision, items: editItems(ledger.items) };
    // Detach only the watch, never retire, stop or archive an external session.
    // The candidate scope and the removals must become durable in the same rename.
    const removed = this.#revokedWatches(next);
    const active = next.items.filter(i => !removed.has(i));
    // Never evict an active worker on disk to make room for offline history.
    const available = Math.max(0, MAX_ITEMS - active.length);
    if (pending.size > available) pending = new Map([...pending].slice(0, available));
    const items = this.#withWatches(active, pending);
    const retained = new Set(active.map(i => i.id));
    const dispatchResults = Object.fromEntries(Object.entries(next.dispatchResults ?? {}).filter(([id]) => retained.has(id)));
    const dispatchLinks = Object.fromEntries(Object.entries(next.dispatchLinks ?? {}).filter(([id]) => retained.has(id)));
    const json = JSON.stringify({
      ...next, dispatchLinks, dispatchResults,
      items: [...items, ...this.#cancelledGroups.flatMap(c => c.members)],
      collabGroups: [...this.#cancelledGroups.map(c => c.record), ...(next.collabGroups ?? [])],
    }, null, 2);
    await writeAtomicFile(this.#ledgerPath, `${json}\n`, 0o600);
    Object.assign(ledger, changes, { revision, dispatchLinks, dispatchResults });
    ledger.items = editItems(ledger.items).filter(i => !removed.has(i));
    this.#pendingWatches = pending;
    this.#syncProgress(ledger);
  }

  // A runtime id can be reused; the agent + native session is the watch's
  // identity. Never transfer a watch by cwd. Offline sessions keep their last
  // trusted location, but a conflicting live identity invalidates the binding.
  #currentWatch(item: BotDispatchItem, sessions: readonly BotSessionSummary[]): BotDispatchItem | null {
    const live = this.#watchSession(item, sessions, "active");
    return live === undefined ? item : this.#relocateWatch(item, live);
  }

  // undefined: no live evidence yet; null: invalid or conflicting identity.
  #watchSession(
    item: BotDispatchItem, sessions: readonly BotSessionSummary[], mode: "cold" | "active",
  ): BotSessionSummary | null | undefined {
    if (!item.sessionId || !item.agentKind) return null;
    const candidates = sessions.filter(s => s.sessionId === item.sessionId && s.agentKind === item.agentKind);
    const live = candidates.find(s => s.runtimeId === item.runtimeId) ?? (candidates.length === 1 ? candidates[0] : undefined);
    if (live) return live;
    // Ambiguous rebinding must invalidate an active grant. A cold record has no
    // grant, so it can safely wait for one authoritative runtime instead.
    if (candidates.length) return mode === "cold" ? undefined : null;
    return sessions.some(s => s.runtimeId && s.runtimeId === item.runtimeId) ? null : undefined;
  }

  #relocateWatch(item: BotDispatchItem, live: BotSessionSummary | null): BotDispatchItem | null {
    if (!live?.cwd || !isAbsolute(live.cwd) || this.#isInsideBotHome(live.cwd) || isBotRuntimeId(live.sessionId)) return null;
    if (item.cwd === live.cwd && item.runtimeId === live.runtimeId) return item;
    // Don't discover a Git root in a potentially revoked directory.
    return { ...item, runtimeId: live.runtimeId, cwd: live.cwd,
      repoPath: item.cwd === live.cwd ? item.repoPath : live.cwd, updatedAt: Date.now() };
  }

  #revokedWatches(ledger: PersistedBotLedger): Set<BotDispatchItem> {
    return new Set(ledger.items.filter(i => i?.origin === "watched" && !this.#isPathWithinProjectScope(i.cwd, ledger)));
  }

  async #loadInternalState(): Promise<PersistedBotInternalState> {
    if (this.#internalCache) return this.#internalCache;
    return this.#loadingInternal ??= this.#readInternalState().finally(() => { this.#loadingInternal = undefined; });
  }

  async #readInternalState(): Promise<PersistedBotInternalState> {
    if (this.#internalCache) return this.#internalCache;
    await this.#loadLedger();
    const now = Date.now();
    try {
      const raw = JSON.parse(await readFile(this.#internalStatePath, "utf8")) as Record<string, unknown>;
      const forgotten = Array.isArray(raw.forgotten)
        ? raw.forgotten
            .filter(
              (e): e is ForgottenMemoryEntry =>
                Boolean(
                  e &&
                    typeof (e as ForgottenMemoryEntry).text === "string" &&
                    typeof (e as ForgottenMemoryEntry).norm === "string" &&
                    typeof (e as ForgottenMemoryEntry).forgottenAt === "number",
                ) && now - (e as ForgottenMemoryEntry).forgottenAt <= READD_GUARD_WINDOW_MS,
            )
            .slice(0, 200)
        : [];
      // v2 pendingNotices contained model instructions, never replay them.
      const itemMeta: Record<string, PersistedItemMeta> = {};
      if (raw.itemMeta && typeof raw.itemMeta === "object") {
        for (const [k, v] of Object.entries(raw.itemMeta as Record<string, PersistedItemMeta>)) {
          if (v && typeof v === "object" && typeof v.workerToken === "string") {
            itemMeta[k] = {
              workerToken: v.workerToken,
              ...(typeof v.guidanceId === "string" && v.guidanceId ? { guidanceId: v.guidanceId } : {}),
              ...(v.receiptRequired === true ? { receiptRequired: true } : {}),
              ...(typeof v.result === "string" ? { result: v.result.slice(0, 256) } : {}),
              ...(validContract(v.contract) ? { contract: v.contract } : {}),
              ...(typeof v.pendingWorkerPrompt === "string" ? { pendingWorkerPrompt: v.pendingWorkerPrompt } : {}),
              ...(v.binding ? { binding: v.binding } : {}),
              ...(v.handoff?.manualTree === true ? { handoff: v.handoff } : {}),
              ...(v.awaitingTurnStart ? { awaitingTurnStart: true } : {}),
              ...(v.interrupted === true ? { interrupted: true } : {}),
              ...(v.inferredIdle ? { inferredIdle: true } : {}),
              ...(v.invalidReceipt ? { invalidReceipt: true } : {}),
              ...(v.finished && typeof v.finished.summary === "string" ? { finished: { summary: v.finished.summary.slice(0, 1024) } } : {}),
              ...(v.turnId ? { turnId: v.turnId } : {}),
              ...(v.approval?.key ? { approval: v.approval } : {}),
              ...(Array.isArray(v.previousTurns) ? { previousTurns: v.previousTurns.slice(-12) } : {}),
              ...(Array.isArray(v.handled) ? { handled: v.handled.slice(-MAX_APPROVAL_KEYS) } : {}),
              ...(typeof v.taskPrompt === "string" && v.taskPrompt.trim() ? { taskPrompt: v.taskPrompt } : {}),
              ...(v.claudePrompt && typeof v.claudePrompt.commandId === "string" ? { claudePrompt: {
                commandId: v.claudePrompt.commandId,
                ...(typeof v.claudePrompt.turnId === "string" ? { turnId: v.claudePrompt.turnId } : {}),
                ...(v.claudePrompt.accepted === true ? { accepted: true } : {}),
                ...(v.claudePrompt.answered === true ? { answered: true } : {}),
                ...(typeof v.claudePrompt.report?.summary === "string" ? { report: {
                  summary: v.claudePrompt.report.summary.slice(0, 1024),
                  ...(v.claudePrompt.report.verdict === "approve" || v.claudePrompt.report.verdict === "request_changes"
                    ? { verdict: v.claudePrompt.report.verdict } : {}),
                } } : {}),
              } } : {}),
              ...(v.keepOpen === true ? { keepOpen: true } : {}),
              ...(typeof v.pendingReport?.summary === "string" && (v.pendingReport.outcome === "failed" || v.pendingReport.outcome === "succeeded")
                ? { pendingReport: v.pendingReport } : {}),
              ...(v.reportedOutcome === "succeeded" || v.reportedOutcome === "failed"
                ? { reportedOutcome: v.reportedOutcome }
                : {}),
              ...(v.activeQuestion && typeof v.activeQuestion.question === "string"
                ? {
                    activeQuestion: {
                      question: v.activeQuestion.question,
                      ...(Array.isArray(v.activeQuestion.options)
                        ? { options: v.activeQuestion.options.map(String) }
                        : {}),
                    },
                  }
                : {}),
              ...(typeof v.autoReleaseAt === "number" ? { autoReleaseAt: v.autoReleaseAt } : {}),
            };
          }
        }
      }
      const queuedDispatches = Array.isArray(raw.queuedDispatches)
        ? raw.queuedDispatches
            .filter((q): q is QueuedDispatchSpec =>
              Boolean(
                q &&
                  typeof (q as QueuedDispatchSpec).id === "string" &&
                  validParents((q as QueuedDispatchSpec).afterIds) &&
                  AgentKindSchema.safeParse((q as QueuedDispatchSpec).agentKind).success &&
                  typeof (q as QueuedDispatchSpec).repoPath === "string" &&
                  typeof (q as QueuedDispatchSpec).prompt === "string",
              ),
            )
            .slice(0, MAX_QUEUED_DISPATCHES)
        : [];
      const waits = Array.isArray(raw.waits)
        ? raw.waits
            .filter((w): w is PersistedBotWait =>
              Boolean(
                w &&
                  typeof (w as PersistedBotWait).id === "string" &&
                  typeof (w as PersistedBotWait).prompt === "string" &&
                  typeof (w as PersistedBotWait).deadlineAt === "number",
              ),
            )
            .slice(0, MAX_ACTIVE_WAITS)
        : [];
      const rawRetiredSessions = Array.isArray(raw.retiredBotSessionIds)
        ? raw.retiredBotSessionIds.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        : [];
      const rawRetiredRuntimes = Array.isArray(raw.retiredBotRuntimeIds)
        ? raw.retiredBotRuntimeIds.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        : [];
      const retiredBotSessionIds = [
        ...new Set([...rawRetiredSessions, ...this.#migratedLegacySessionIds]),
      ].slice(-MAX_RETIRED_IDS);
      const retiredBotRuntimeIds = [
        ...new Set([...rawRetiredRuntimes, ...this.#migratedLegacyRuntimeIds]),
      ].slice(-MAX_RETIRED_IDS);
      const migrated =
        raw.version !== 2 ||
        this.#migratedLegacyRuntimeIds.size > 0 ||
        this.#migratedLegacySessionIds.size > 0;
      this.#internalCache = {
        version: 2,
        forgotten,
        itemMeta,
        queuedDispatches,
        waits,
        retiredBotSessionIds,
        retiredBotRuntimeIds,
        lastTidyUpAt: typeof raw.lastTidyUpAt === "number" ? raw.lastTidyUpAt : null,
        lastLookAroundAt: typeof raw.lastLookAroundAt === "number" ? raw.lastLookAroundAt : null,
        consecutiveTidyUpFailures:
          typeof raw.consecutiveTidyUpFailures === "number" ? raw.consecutiveTidyUpFailures : 0,
        consecutiveLookAroundFailures:
          typeof raw.consecutiveLookAroundFailures === "number" ? raw.consecutiveLookAroundFailures : 0,
      };
      if (migrated) {
        this.#migratedLegacyRuntimeIds.clear();
        this.#migratedLegacySessionIds.clear();
        await writeAtomicFile(
          this.#internalStatePath,
          `${JSON.stringify(this.#internalCache, null, 2)}\n`,
          0o600,
        ).catch(() => undefined);
      }
    } catch {
      this.#internalCache = {
        version: 2,
        forgotten: [],
        itemMeta: {},
        queuedDispatches: [],
        waits: [],
        retiredBotSessionIds: [...this.#migratedLegacySessionIds].slice(-MAX_RETIRED_IDS),
        retiredBotRuntimeIds: [...this.#migratedLegacyRuntimeIds].slice(-MAX_RETIRED_IDS),
        lastTidyUpAt: null,
        lastLookAroundAt: null,
        consecutiveTidyUpFailures: 0,
        consecutiveLookAroundFailures: 0,
      };
      if (this.#migratedLegacyRuntimeIds.size > 0 || this.#migratedLegacySessionIds.size > 0) {
        this.#migratedLegacyRuntimeIds.clear();
        this.#migratedLegacySessionIds.clear();
        await writeAtomicFile(
          this.#internalStatePath,
          `${JSON.stringify(this.#internalCache, null, 2)}\n`,
          0o600,
        ).catch(() => undefined);
      }
    }
    // Before retry was available an empty turn only set inferredIdle and a prompt.
    for (const item of this.#ledgerCache!.items) {
      const meta = this.#internalCache.itemMeta[item.id];
      if (meta?.inferredIdle && !meta.awaitingTurnStart && !meta.activeQuestion && !meta.approval && !meta.reportedOutcome &&
          item.status === "needs_you" && !item.pendingAction && item.origin !== "watched") {
        this.#offerReceipt(item, meta);
      }
    }
    // Legacy stops did not retire their identities. Do not offer the same
    // session again as an external task when reconnecting to the Host.
    this.#retireDispatchedItems(this.#internalCache, this.#cancelledGroups.flatMap(c => c.members));
    return this.#internalCache;
  }

  async #saveInternalState(state: PersistedBotInternalState): Promise<void> {
    this.#internalCache = state;
    await this.#persist(this.#internalStatePath, state);
  }

  async #buildForemanSystemPrompt(): Promise<string> {
    const [ledger, internal, files, topics, installedSkills, peers] = await Promise.all([
      this.#loadLedger(),
      this.#loadInternalState(),
      this.#readHomeFiles(),
      readTopicSummaries(this.#homeDir),
      scanBotEffectiveSkills(this.skillsDir).catch(() => []),
      this.#peerCallbacks ? this.#peerCallbacks.listBots().catch(() => []) : Promise.resolve([]),
    ]);
    const cb = this.#callbacks;
    const dispatchable = cb ? [...(cb.dispatchableAgents ? cb.dispatchableAgents() : cb.availableAgents())] : [];
    const proposal = this.#ownerTurn.getStore()?.proposal;
    return buildBotForemanSystemPrompt({
      botId: this.#botId,
      name: ledger.name,
      homeDir: this.#homeDir,
      worktreeRoot: ledger.worktreeRoot,
      projectDirs: ledger.projectDirs ?? [],
      allowApprovalDelegation: ledger.allowApprovalDelegation,
      decisionMode: ledger.decisionMode,
      receipts: ledger.settledRecords?.filter(r => r.delivery || r.finding) ?? [],
      availableAgents: dispatchable,
      soul: files.soul,
      memory: files.memory,
      topics,
      skills: installedSkills
        .filter((s) => !s.disableModelInvocation)
        .map((s) => ({
          directory: s.directory,
          name: s.name,
          ...(s.description ? { description: s.description } : {}),
          ...(s.builtin ? { builtin: true } : {}),
        })),
      items: ledger.items.filter(i => this.#canManageItem(ledger, i)),
      collabGroups: (ledger.collabGroups ?? []).filter(r => this.#isPathWithinProjectScope(r.group.repoPath, ledger)).map(r => r.group),
      queuedCount: internal.queuedDispatches.filter(q => this.#inDispatchScope(ledger, q)).length,
      waitsCount: internal.waits.length,
      peerBots: peers,
    }) + (proposal ? suggestionContext(proposal) : "");
  }

  async #collectHistorySessionRecords(): Promise<BotHistorySessionRecord[]> {
    const cb = this.#callbacks;
    if (!cb) return [];
    const [ledger, internal, liveSessions, catalogSessions] = await Promise.all([
      this.#loadLedger(),
      this.#loadInternalState(),
      cb.listSessions().catch(() => [] as readonly BotSessionSummary[]),
      cb.listCatalogSessions ? cb.listCatalogSessions().catch(() => [] as readonly BotHistorySessionRecord[]) : Promise.resolve([] as readonly BotHistorySessionRecord[]),
    ]);
    const retiredRt = new Set(internal.retiredBotRuntimeIds);
    const retiredSess = new Set(internal.retiredBotSessionIds);
    const byKey = new Map<string, BotHistorySessionRecord>();

    for (const s of liveSessions) {
      if (s.runtimeId && isBotRuntimeId(s.runtimeId)) continue;
      if (isBotRuntimeId(s.sessionId)) continue;
      if (this.#isInsideBotHome(s.cwd)) continue;
      if (!this.#isPathWithinProjectScope(s.cwd, ledger)) continue;
      if ((s.runtimeId && retiredRt.has(s.runtimeId)) || retiredSess.has(s.sessionId)) continue;
      const repoPath = await this.#normalizeRepoDirectory(s.cwd);
      const status = s.status === "needs_you" ? "needs_you" : s.status === "running" ? "running" : "idle";
      byKey.set(`${s.agentKind}:${s.sessionId}`, {
        sessionId: s.sessionId,
        runtimeId: s.runtimeId,
        agentKind: s.agentKind,
        cwd: s.cwd,
        repoPath,
        title: s.title || basename(s.cwd) || s.sessionId,
        firstMessage: null,
        modifiedAt: Date.now(),
        online: true,
        status,
      });
    }

    for (const c of catalogSessions) {
      if (isBotRuntimeId(c.sessionId) || (c.runtimeId && isBotRuntimeId(c.runtimeId))) continue;
      if (this.#isInsideBotHome(c.cwd)) continue;
      if (!this.#isPathWithinProjectScope(c.cwd, ledger)) continue;
      if ((c.runtimeId && retiredRt.has(c.runtimeId)) || retiredSess.has(c.sessionId)) continue;
      const key = `${c.agentKind}:${c.sessionId}`;
      const live = byKey.get(key);
      if (live) {
        if (c.archived !== undefined) live.archived = c.archived;
        live.firstMessage ??= c.firstMessage;
      } else {
        const repoPath = c.repoPath ?? (await this.#normalizeRepoDirectory(c.cwd));
        byKey.set(key, { ...c, repoPath });
      }
    }

    for (const item of ledger.items) {
      if (!item.sessionId || isBotRuntimeId(item.sessionId)) continue;
      if (!this.#canManageItem(ledger, item)) continue;
      const key = `${item.agentKind}:${item.sessionId}`;
      if (!byKey.has(key)) {
        byKey.set(key, {
          sessionId: item.sessionId,
          runtimeId: item.runtimeId,
          agentKind: item.agentKind,
          cwd: item.cwd,
          repoPath: item.repoPath,
          title: item.title,
          firstMessage: item.summary,
          modifiedAt: item.updatedAt,
          online: Boolean(item.runtimeId),
          status: item.status === "needs_you" ? "needs_you" : item.status === "running" ? "running" : "idle",
        });
      }
    }

    return [...byKey.values()].filter(s => this.#isPathWithinProjectScope(s.cwd, ledger));
  }

  #createForemanToolCallbacks(): BotForemanToolCallbacks {
    return {
      listWorkspaces: async ({ refreshGit, limit }) => {
        const [ledger, workspaces] = await Promise.all([
          this.#loadLedger(),
          this.#historyService.listWorkspaces({
            ...(refreshGit !== undefined ? { refreshGit } : {}),
            ...(limit !== undefined ? { limit } : {}),
          }),
        ]);
        const boundDirs = ledger.projectDirs ?? [];
        if (boundDirs.length > 0) {
          const existingSet = new Set(workspaces.map((w) => this.#canonicalPrimaryPath(w.repoPath)));
          const merged = [...workspaces];
          for (const dir of boundDirs) {
            const key = this.#canonicalPrimaryPath(dir);
            if (!existingSet.has(key)) {
              existingSet.add(key);
              merged.push({
                repoPath: dir,
                name: pathBasename(dir),
                branch: null,
                dirtyCount: null,
                lastActiveAt: Date.now(),
                agents: [],
              });
            }
          }
          return { workspaces: merged.slice(0, limit ?? 16), projectDirs: boundDirs };
        }
        if (workspaces.length > 0) return { workspaces };
        const discovered = await this.#discoverRepositories(ledger);
        return {
          workspaces: discovered.slice(0, limit ?? 16).map((repoPath) => ({
            repoPath,
            name: basename(repoPath) || "workspace",
            branch: null,
            dirtyCount: null,
            lastActiveAt: Date.now(),
            agents: [],
          })),
        };
      },

      searchHistory: async (args) => {
        const hits = await this.#historyService.searchHistory(args);
        return { count: hits.length, sessions: hits };
      },

      setSessionsArchived: async ({ sessions, archived }) => {
        if (typeof archived !== "boolean" || !Array.isArray(sessions) || !sessions.length || sessions.length > MAX_BOT_ARCHIVE_BATCH) {
          throw new BotError(`请指定归档状态和 1–${MAX_BOT_ARCHIVE_BATCH} 个会话`);
        }
        const cb = this.#callbacks;
        const ledger = await this.#loadLedger();
        await this.#ledgerTail;
        const dirs = ledger.projectDirs;
        const turn = this.#ownerTurn.getStore();
        const valid = () => turn?.conversation === this.#conversation && (!turn.proposal || ledger.lookAroundEnabled);
        if (turn && valid()) {
          turn.intent ??= this.#background.run(signal => this.#coreEngine.reviewJson(archiveIntentPrompt,
            { proposal: turn.proposal?.kind ?? null, reply: turn.text }, signal), this.#backgroundTimeoutMs);
        }
        const allowed = turn && allowedArchive(await turn.intent, turn.proposal, turn.at, archived);
        // One discovery snapshot per batch. The Host still revalidates each
        // identity, scope, native version and runtime inside its own write lane.
        const available = cb?.listCatalogSessions && Array.isArray(allowed) && allowed.length && valid()
          ? await this.#ordinarySessions(ledger, cb).catch(() => []) : [];
        const results = [];
        for (const target of sessions) {
          const { agentKind, sessionId } = target ?? {};
          const expected = Array.isArray(allowed) ? allowed.find(s => s.agentKind === agentKind && s.sessionId === sessionId) : undefined;
          let outcome: BotArchiveOutcome;
          if (!valid() || (allowed !== true && !expected)) {
            outcome = { status: "skipped", reason: "本轮未获用户委托或超出确认范围" };
          } else if (!AgentKindSchema.safeParse(agentKind).success || typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 256) {
            outcome = { status: "skipped", reason: "缺少明确的 agentKind 和 sessionId" };
          } else if (!cb?.setSessionArchived || this.#disposed || this.#callbacks !== cb || !ledger.enabled || dirs !== ledger.projectDirs) {
            outcome = { status: "skipped", reason: "归档能力不可用或 Bot 权限已变化" };
          } else {
            // The Host supplies the native cwd inside the session lane, never a tool argument.
            const tail = this.#ledgerTail;
            await tail;
            const inScope = (cwd: string) => valid() && !this.#disposed && this.#callbacks === cb && ledger.enabled &&
              dirs === ledger.projectDirs && tail === this.#ledgerTail && this.#isPathWithinProjectScope(cwd, ledger);
            try {
              // Modification times alone can alias two turns (e.g. Unix seconds).
              const current = expected && available.find(s => suggestionKey(s) === suggestionKey(expected));
              const exchange = current && await cb.readExchange?.(current).catch(() => undefined);
              if (expected && (!exchange || exchangeKey(exchange) !== expected.exchangeKey || !inScope(expected.cwd))) {
                outcome = { status: "skipped", reason: "会话已变化或无法核实，已保留" };
              } else {
                outcome = await cb.setSessionArchived({ agentKind, sessionId }, archived, inScope, expected);
              }
            } catch {
              outcome = { status: "failed", reason: "归档请求异常，结果未确认，请重新检索" };
            }
          }
          results.push({ agentKind, sessionId, ...outcome });
        }
        return { archived, results };
      },

      readSession: async ({ sessionId, agentKind, maxMessages, maxBytes }) => {
        const ledger = await this.#loadLedger();
        const cb = this.#callbacks;
        const limit = Math.max(1, Math.min(50, maxMessages ?? 20));
        const matchedItem = ledger.items.find(
          (i) => agentKind ? i.agentKind === agentKind && i.sessionId === sessionId
            : i.id === sessionId || i.runtimeId === sessionId || i.sessionId === sessionId,
        );
        const liveSessions = cb ? await cb.listSessions().catch(() => []) : [];
        const matchedLive = liveSessions.find(
          (s) => agentKind ? s.agentKind === agentKind && s.sessionId === sessionId
            : s.runtimeId === (matchedItem?.runtimeId ?? sessionId) || s.sessionId === (matchedItem?.sessionId ?? sessionId),
        );
        if ((matchedItem && !this.#canManageItem(ledger, matchedItem)) ||
            (matchedLive && !this.#isPathWithinProjectScope(matchedLive.cwd, ledger))) {
          return { error: "会话不在当前项目 Bot 的管辖范围内" };
        }
        const targetRuntime = agentKind ? matchedLive?.runtimeId : matchedItem?.runtimeId ?? matchedLive?.runtimeId ?? null;
        const targetSession = matchedItem?.sessionId ?? matchedLive?.sessionId ?? sessionId;
        if (targetRuntime && cb?.readSessionOutput) {
          const out = await cb.readSessionOutput({
            runtimeId: targetRuntime,
            sessionId: targetSession,
            limit,
          });
          if (out && out.entries.length > 0 && (!agentKind || (out.runtimeId === targetRuntime &&
              out.sessionId === targetSession && (!out.agentKind || out.agentKind === agentKind)))) {
            return {
              sessionId: targetSession,
              runtimeId: targetRuntime,
              agentKind: out.agentKind ?? matchedItem?.agentKind ?? matchedLive?.agentKind ?? null,
              status: out.status,
              pendingPrompt: out.pendingPrompt,
              messages: out.entries,
            };
          }
        }
        const historical = await this.#historyService.readSession(targetSession ?? sessionId, {
          ...(agentKind ? { agentKind } : {}),
          ...(maxMessages !== undefined ? { maxMessages } : {}),
          ...(maxBytes !== undefined ? { maxBytes } : {}),
        });
        if (historical.session) {
          return historical;
        }
        if (matchedItem) {
          return {
            itemId: matchedItem.id,
            sessionId: matchedItem.sessionId,
            runtimeId: matchedItem.runtimeId,
            agentKind: matchedItem.agentKind,
            status: matchedItem.status,
            summary: matchedItem.summary,
            pendingPrompt: matchedItem.pendingPrompt,
            messages: [],
          };
        }
        return { error: `未找到会话: ${sessionId}` };
      },

      lookAround: async () => this.#inspectWorkbench(),

      watchSession: async ({ runtimeId }) => {
        const res = await this.watchExternalSession({ runtimeId, watch: true });
        return { status: res.status, message: res.message };
      },

      unwatchSession: async ({ runtimeId }) => {
        const res = await this.watchExternalSession({ runtimeId, watch: false });
        return { status: res.status, message: res.message };
      },

      resumeSession: async ({ sessionId, agentKind, watch }) => {
        const cb = this.#callbacks;
        if (!cb) throw new BotError("电脑端服务未就绪");
        const ledger = await this.#loadLedger();
        await this.#ledgerTail;
        if (ledger.projectDirs?.length) {
          const sessions = await this.#collectHistorySessionRecords();
          const session = sessions.find(s => s.sessionId === sessionId && s.agentKind === agentKind);
          await this.#ledgerTail;
          if (!session || !this.#isPathWithinProjectScope(session.cwd, ledger)) {
            return { ok: false, error: "会话不在当前项目 Bot 的管辖范围内" };
          }
        }
        const act = await cb.activateSession({
          target: { type: "resume", agentKind, sessionId },
          purpose: "user",
        });
        if (watch !== false) {
          await this.watchExternalSession({ runtimeId: act.runtimeId, watch: true });
        }
        return { ok: true, runtimeId: act.runtimeId, sessionId: act.sessionId, agentKind: act.agentKind };
      },

      dispatchWorker: async (args) => this.#dispatchWorkerFromTool(args),
      retryWorkerConfiguration: async args => this.#retryWorkerConfiguration(args),

      // Dock replies already run in this queue. A direct follow-up must use it too:
      // the worker can report before the Host returns from sending the prompt.
      sendToWorker: async (args) => {
        const goal = limitStage(await this.#taskContract(await this.#loadLedger()), args.stage);
        return this.#serialize(() => this.#sendToWorkerFromTool(args, goal));
      },

      stopWorker: async ({ itemId }) => {
        const res = await this.handleControl({ action: "stop_worker", itemId });
        return { status: res.status, message: res.message };
      },

      cancelQueuedWorker: async ({ itemId }) => {
        const res = await this.handleControl({ action: "cancel_queued", itemId });
        return { status: res.status, message: res.message };
      },

      orchestrateCollaboration: async (args) => {
        if (!this.#ownerTurn.getStore()) throw new BotError("协作仅支持本轮用户派单");
        const res = await this.orchestrateCollaboration({
          title: args.title,
          mode: args.mode ?? "graph",
          ...(args.draft !== undefined ? { draft: args.draft } : {}),
          ...(args.repoPath !== undefined ? { repoPath: args.repoPath } : {}),
          ...(args.maxRounds !== undefined ? { maxRounds: args.maxRounds } : {}),
          ...(args.initialContract !== undefined ? { initialContract: args.initialContract } : {}),
          nodes: args.nodes.map(collabNodeFromTool),
        });
        return {
          groupId: res.group.groupId,
          mode: res.group.mode,
          status: res.group.status,
          launchedNodeIds: res.launchedNodeIds,
          ...this.#nodeConfigurationFeedback(res.group.nodes, await this.#loadInternalState()),
        };
      },

      addCollabNode: async ({ groupId, ...n }) => {
        if (!this.#ownerTurn.getStore()) throw new BotError("追加节点仅支持本轮用户派单");
        const res = await this.addCollabNode(groupId, collabNodeFromTool(n));
        return { nodeId: res.node.nodeId, launched: res.launched,
          ...this.#nodeConfigurationFeedback([res.node], await this.#loadInternalState()) };
      },

      selectRaceWinner: async ({ groupId, nodeId }) => {
        if (!this.#ownerTurn.getStore() || (await this.#loadLedger()).decisionMode !== "manual") {
          return { status: "error", message: "当前授权不支持比稿后启动下游，保留各方案" };
        }
        const res = await this.handleControl({ action: "select_race_winner", groupId, nodeId });
        return { status: res.status, message: res.message };
      },

      cancelCollabGroup: async ({ groupId }) => {
        const res = await this.handleControl({ action: "stop_collab_group", groupId });
        return { status: res.status, message: res.message };
      },

      listApprovals: async () => {
        const ledger = await this.#loadLedger();
        const hostApprovals = await this.#workbenchApprovals(ledger);
        const workbenchActions = ledger.items
          .filter((i) => i.status === "needs_you" && !i.pendingAction?.requestId.startsWith("delivery-") && this.#canManageItem(ledger, i))
          .map((i) => ({
            itemId: i.id,
            title: i.title,
            runtimeId: i.runtimeId,
            pendingPrompt: i.pendingPrompt,
            pendingAction: i.pendingAction ?? null,
          }));
        return {
          allowApprovalDelegation: ledger.allowApprovalDelegation,
          workbenchActions,
          hostApprovals,
        };
      },

      resolveApproval: async ({ itemId, actionRequestId, decision, optionId, note }) => {
        if (optionId === DELEGATE_MCP_ALWAYS) return { ok: false, error: "持续权限委托仅限用户本人确认" };
        const ledger = await this.#loadLedger();
        if (this.#delivery(ledger, itemId)) return { ok: false, error: "不能通过审批工具改变交付范围或代批权限" };
        const item = ledger.items.find(i => i.id === itemId);
        if (item?.pendingAction?.requestId.startsWith("ask-")) return { ok: false, error: "待澄清的问题请由用户在工作台答复" };
        if (item?.pendingAction?.requestId.startsWith("receipt-")) {
          return { ok: false, error: "仅用户可在工作台请求补交回执" };
        }
        if (item?.pendingAction?.kind === "approval" || (item?.origin === "watched" && !item.pendingAction)) {
          return { ok: false, error: "权限请求仅由后台受限委托或用户本人在工作台处理。" };
        }
        if (decision === "approve_once" && !ledger.allowApprovalDelegation) {
          return {
            ok: false,
            error: "当前未开启低风险自动审批委托（允许自动审批低风险权限），请留给用户在工作台确认，或仅对明显越界请求执行 reject。",
          };
        }
        const res = await this.respondPendingAction({
          itemId,
          actionRequestId,
          decision,
          ...(optionId !== undefined ? { optionId } : {}),
          ...(note !== undefined ? { note } : {}),
        });
        return { ok: res.status === "applied", status: res.status, message: res.message };
      },

      waitCondition: async ({ label, afterSeconds, command, cwd, pollIntervalSeconds }) =>
        this.#registerWaitFromTool({
          label,
          ...(afterSeconds !== undefined ? { afterSeconds } : {}),
          ...(command !== undefined ? { command } : {}),
          ...(cwd !== undefined ? { cwd } : {}),
          ...(pollIntervalSeconds !== undefined ? { pollIntervalSeconds } : {}),
        }),

      cancelWait: async ({ waitId }) => {
        const internal = await this.#loadInternalState();
        const before = internal.waits.length;
        internal.waits = internal.waits.filter((w) => w.id !== waitId);
        if (internal.waits.length === before) {
          return { ok: false, error: `未找到等待器: ${waitId}` };
        }
        this.#cancelWaitTimer(waitId);
        await this.#saveInternalState(internal);
        return { ok: true, cancelled: waitId };
      },

      memoryShow: async ({ target, topic, includeHistory }) => {
        await this.ensureHome();
        if (topic) {
          const slug = sanitizeTopicSlug(topic);
          const text = await readFile(join(this.#homeDir, "memory", `${slug}.md`), "utf8").catch(() => "");
          return { topic: slug, content: text || "(empty)" };
        }
        const [files, topics, history] = await Promise.all([
          this.#readHomeFiles(),
          readTopicSummaries(this.#homeDir),
          includeHistory ? this.#memoryHistory.list() : Promise.resolve(undefined),
        ]);
        const mode = target ?? "memory";
        return {
          ...(mode === "soul" || mode === "all" ? { soul: files.soul } : {}),
          ...(mode === "memory" || mode === "all"
            ? {
                memoryWithRefs: formatMemoryLineRefs(files.memory),
                topics: topics.map((t) => ({ fileName: t.fileName, lineCount: t.lineCount, preview: t.preview })),
              }
            : {}),
          ...(history
            ? {
                history: history.slice(0, 20).map((row) => ({
                  rowId: row.id,
                  at: new Date(row.at).toISOString(),
                  by: row.by,
                  added: row.added,
                  removed: row.removed,
                })),
              }
            : {}),
        };
      },

      memorySearch: async ({ query, includeArchive }) => {
        await this.ensureHome();
        const found = await searchBotMemory(this.#homeDir, query, {
          includeArchive: includeArchive !== false,
          limit: 30,
        });
        return { text: found.text, hits: found.hits };
      },

      memoryUpdate: async ({ target, topic, entry, kind, scope, replaceRef }) => {
        await this.ensureHome();
        const trimmed = entry.trim();
        if (!trimmed) return { ok: false, error: "entry 不能为空" };
        const day = botMemoryDate();

        if (target === "soul") {
          const files = await this.#readHomeFiles();
          const nextSoul = `${files.soul.trimEnd()}\n${trimmed}\n`;
          await this.configure({ soul: nextSoul }, { actor: "bot" });
          return { ok: true, target: "soul" };
        }
        if (target === "topic" || topic) {
          const slug = sanitizeTopicSlug(topic || "general");
          const topicPath = join(this.#homeDir, "memory", `${slug}.md`);
          const existing = await readFile(topicPath, "utf8").catch(() => "");
          const added = addBotMemoryFact(existing || `# ${slug}\n\n`, trimmed, day, {
            ...(kind ? { kind } : {}),
            ...(scope ? { scope } : {}),
          });
          if (!added.added) return { ok: true, target: "topic", topic: slug, unchanged: true };
          await writeAtomicFile(topicPath, added.text, 0o600);
          const ledger = await this.#loadLedger();
          await this.#saveLedger(ledger);
          this.#notify(await this.read());
          return { ok: true, target: "topic", topic: slug, line: added.line };
        }

        const files = await this.#readHomeFiles();
        if (replaceRef?.trim()) {
          let extracted: ReturnType<typeof extractSelectedLines>;
          try {
            extracted = extractSelectedLines(files.memory, replaceRef.trim());
          } catch (err) {
            return { ok: false, error: err instanceof Error ? err.message : String(err) };
          }
          if (extracted.selectedIndices.length !== 1) {
            return { ok: false, error: "replaceRef 必须指向单条记忆行（L<n>#<hash>）" };
          }
          const replaced = replaceBotMemoryFactAtLine(
            files.memory,
            extracted.selectedIndices[0]!,
            trimmed,
            day,
            { ...(kind ? { kind } : {}), ...(scope ? { scope } : {}) },
          );
          await appendArchiveLines(this.#homeDir, "replaced", [replaced.oldLine]);
          const result = await this.configure({ memory: replaced.text }, { actor: "bot" });
          if (result.status === "error") return { ok: false, error: result.message };
          return { ok: true, target: "memory", replaced: replaced.oldLine, line: replaced.newLine };
        }

        const added = addBotMemoryFact(files.memory, trimmed, day, {
          ...(kind ? { kind } : {}),
          ...(scope ? { scope } : {}),
        });
        if (!added.added) return { ok: true, target: "memory", unchanged: true, line: added.line };
        const result = await this.configure({ memory: added.text }, { actor: "bot" });
        if (result.status === "error") return { ok: false, error: result.message };
        return { ok: true, target: "memory", line: added.line };
      },

      memoryForget: async ({ entry, ref }) => {
        const spec = (ref ?? entry ?? "").trim();
        if (!spec) return { ok: false, error: "缺少待撤回的 ref（L<n>#<hash>）或 entry" };
        const res = await this.handleControl({ action: "revoke_memory", memoryEntry: spec });
        return { ok: res.status === "applied", status: res.status, message: res.message };
      },

      memoryDemote: async ({ entry, refs, range, topic }) => {
        await this.ensureHome();
        const slug = sanitizeTopicSlug(topic);
        const cur = await readFile(this.#memoryPath, "utf8").catch(() => "");
        const resolved = this.#resolveMemorySelection(cur, {
          ...(refs ? { refs } : {}),
          ...(range ? { range } : {}),
          ...(entry ? { entries: [entry] } : {}),
        });
        if ("error" in resolved) return { ok: false, error: resolved.error };

        const selectedRaw = resolved.lines.map((l) => l.raw.trimEnd());
        const topicPath = join(this.#homeDir, "memory", `${slug}.md`);
        const existingTopic = await readFile(topicPath, "utf8").catch(() => "");
        const existingSet = new Set(existingTopic.split(/\r?\n/).map((l) => l.trim()));
        const fresh = selectedRaw.filter((line) => !existingSet.has(line.trim()));
        if (fresh.length > 0) {
          const topicPrefix = existingTopic.trim() ? `${existingTopic.trimEnd()}\n` : `# ${slug}\n\n`;
          await writeAtomicFile(topicPath, `${topicPrefix}${fresh.join("\n")}\n`, 0o600);
        }

        const dropIndices = new Set(resolved.lines.map((l) => l.lineIndex));
        const curLines = cur.replace(/\r\n/g, "\n").split("\n");
        if (curLines.at(-1) === "") curLines.pop();
        const remaining = curLines.filter((_, idx) => !dropIndices.has(idx)).join("\n").trimEnd();
        const nextMemory = remaining ? `${remaining}\n` : "";
        await writeAtomicFile(this.#memoryPath, nextMemory, 0o600);
        await this.#memoryHistory.append("bot", cur, nextMemory);
        const ledger = await this.#loadLedger();
        await this.#saveLedger(ledger);
        this.#notify(await this.read());
        return { ok: true, topic: slug, count: selectedRaw.length };
      },

      memoryRetire: async ({ entries, refs, reason }) => {
        await this.ensureHome();
        const cur = await readFile(this.#memoryPath, "utf8").catch(() => "");
        const nonEmptyBefore = memorySnapshot(cur).length;
        const resolved = this.#resolveMemorySelection(cur, {
          ...(refs ? { refs } : {}),
          ...(entries ? { entries } : {}),
        });
        if ("error" in resolved) return { ok: false, error: resolved.error };
        if (nonEmptyBefore >= 4) {
          const maxAllowed = Math.max(1, Math.floor(nonEmptyBefore * TIDY_UP_OPS_MAX_LOSS));
          if (resolved.lines.length > maxAllowed) {
            return {
              ok: false,
              error: `单次最多归档 25% 条目（当前请求 ${resolved.lines.length}/${nonEmptyBefore}，上限 ${maxAllowed}），请改用 memory_demote 下沉到专题文件。`,
            };
          }
        }
        const retiredRaw = resolved.lines.map((l) => l.raw.trimEnd());
        await appendArchiveLines(this.#homeDir, "retired", retiredRaw, Date.now(), reason);
        const dropIndices = new Set(resolved.lines.map((l) => l.lineIndex));
        const curLines = cur.replace(/\r\n/g, "\n").split("\n");
        if (curLines.at(-1) === "") curLines.pop();
        const remaining = curLines.filter((_, idx) => !dropIndices.has(idx)).join("\n").trimEnd();
        const nextMemory = remaining ? `${remaining}\n` : "";
        const result = await this.configure({ memory: nextMemory }, { actor: "bot" });
        if (result.status === "error") return { ok: false, error: result.message };
        return { ok: true, count: retiredRaw.length };
      },

      memoryUndo: async ({ rowId }) => this.undoMemoryChange(rowId),

      listBots: async () => {
        if (!this.#peerCallbacks) {
          return { bots: [{ id: this.#botId, name: this.#defaultName, enabled: true }] };
        }
        return { bots: await this.#peerCallbacks.listBots() };
      },

      askBot: async ({ targetBot, prompt }) => {
        if (!this.#peerCallbacks) {
          return { ok: false, error: "当前 Host 未启用多 Bot 互调" };
        }
        return this.#peerCallbacks.askBot(targetBot, prompt);
      },

      readSkill: async ({ skill, file }) =>
        this.readSkill(skill, file),

      listSkillCatalog: async ({ query }) =>
        this.listSkillCatalog(query),

      installSkill: async (args) =>
        this.installSkill(args),

      toggleSkill: async (args) =>
        this.toggleSkill(args),
    };
  }

  async #workbenchApprovals(ledger: PersistedBotLedger): Promise<readonly BotPendingApproval[]> {
    const approvals = await this.#callbacks?.listApprovals?.({}) ?? [];
    return approvals.filter(a => !isBotRuntimeId(a.runtimeId) && ledger.items.some(i =>
      i.status === "needs_you" && this.#canManageItem(ledger, i) && i.runtimeId === a.runtimeId &&
      i.sessionId === a.sessionId && i.agentKind === a.agentKind)).map(a => ({
      runtimeId: a.runtimeId, sessionId: a.sessionId, agentKind: a.agentKind, kind: a.kind,
      requestId: a.requestId, extensionId: a.extensionId, title: "请在子会话核对原始请求",
      // The adapter builds these labels. Never forward elicitor text, arguments or descriptions.
      ...(a.extensionId === "codex" && a.toolName === CODEX_MCP_REQUEST && a.kind === "select" ? {
        description: a.mcpAlways ? appToolScope(a.mcpAlways) : "权限范围未核实，仅用户可选",
        options: (a.options ?? []).map(({ value, label }) => ({ value, label })),
      } : {}),
    }));
  }

  #nodeConfigurationFeedback(nodes: BotCollabNode[], internal: PersistedBotInternalState) {
    const selections = nodes.flatMap(node => {
      const binding = node.itemId ? internal.itemMeta[node.itemId]?.binding : undefined;
      if (!binding) return [];
      const { requested, confirmed, blocked } = binding;
      return [{ nodeId: node.nodeId, itemId: node.itemId, requested, confirmed,
        ...(blocked ? { error: blocked, retry: "retry_worker_configuration" } : {}) }];
    });
    return selections.length ? { selections } : {};
  }

  async #inspectWorkbench() {
    const cb = this.#callbacks;
    const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
    const sessions = cb ? await cb.listSessions().catch(() => []) : [];
    const repos = await this.#discoverRepositories(ledger);
    const retiredRt = new Set(internal.retiredBotRuntimeIds);
    const retiredSess = new Set(internal.retiredBotSessionIds);
    const externalSessions = sessions.filter(
      (s) =>
        !this.#isInsideBotHome(s.cwd) && this.#isPathWithinProjectScope(s.cwd, ledger) &&
        (!s.runtimeId || (!isBotRuntimeId(s.runtimeId) && !retiredRt.has(s.runtimeId))) &&
        !isBotRuntimeId(s.sessionId) &&
        !retiredSess.has(s.sessionId),
    );
    const approvals = await this.#workbenchApprovals(ledger);
    const items = ledger.items.filter(item => this.#canManageItem(ledger, item));
    const needsYouItems = items.filter((i) => i.status === "needs_you");
    const runningItems = items.filter((i) => i.status === "running");
    const failedItems = items.filter((i) => i.status === "failed");
    const trackedRuntimes = new Set(items.map((i) => i.runtimeId).filter(Boolean));
    const untrackedSessions = externalSessions.filter((s) => !s.runtimeId || !trackedRuntimes.has(s.runtimeId));
    return {
      approvals,
      needsYouItems,
      runningItems,
      failedItems,
      workerSelections: items.flatMap(item => {
        const meta = internal.itemMeta[item.id];
        if (!meta?.binding) return [];
        const { requested, confirmed, blocked } = meta.binding;
        const actualTurn = item.runtimeId && item.sessionId && meta.turnId && item.status === "running"
          ? cb?.workerTurn?.(item.runtimeId, item.sessionId, item.agentKind, meta.turnId) : null;
        return [{ itemId: item.id, agentKind: item.agentKind, requested, confirmed, actualTurn: actualTurn ?? null,
          ...(blocked ? { error: blocked, retry: "retry_worker_configuration" } : {}) }];
      }),
      queuedDispatches: internal.queuedDispatches.filter(q => this.#inDispatchScope(ledger, q)),
      waits: internal.waits,
      untrackedSessions,
      repos,
    };
  }

  async #dispatchWorkerFromTool(args: WorkerSelection & {
    stage: TaskScope;
    title: string;
    repoPath?: string;
    prompt: string;
    agentKind?: AgentKind;
    branch?: string;
    afterIds?: string[];
    dependencyKind?: "relay" | "review";
    attachments?: string[];
    inheritCwd?: string;
  }): Promise<unknown> {
    const cb = this.#callbacks;
    if (!cb) throw new BotError("电脑端服务未就绪");
    const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
    const goal = limitStage(await this.#taskContract(ledger), args.stage);
    const conversation = this.#ownerTurn.getStore()!.conversation;
    if (args.afterIds?.some(id => !id.trim()) || (args.dependencyKind != null && !["review", "relay"].includes(args.dependencyKind))) {
      return { ok: false, error: "请指定有效的任务 ID 和依赖类型" };
    }
    const afterIds = [...new Set(args.afterIds?.map(id => id.trim()))];
    const dependencyKind = args.dependencyKind ?? "relay";
    const review = dependencyKind === "review";
    const contract = review ? limitStage(goal, "research") : goal;
    if (review && (afterIds.length !== 1 || args.inheritCwd || args.branch || ledger.decisionMode !== "manual")) {
      return { ok: false, error: "独立只读审查仅支持手动交付下的一个原任务，不能另指定分支或目录；托管请沿用写审流程" };
    }
    const resolvedRepo = await this.#resolveProjectRepoInput(args.repoPath, ledger);
    if (!resolvedRepo.ok) return { ok: false, error: resolvedRepo.error };
    const repoPath = resolvedRepo.repoPath;
    await this.#ledgerTail;
    this.#requireProjectScope(ledger, repoPath);
    const byItemId = new Map(ledger.items.map((i) => [i.id, i]));
    const byQueuedId = new Map(internal.queuedDispatches.map((q) => [q.id, q]));

    for (const depId of afterIds) {
      const liveDep = byItemId.get(depId);
      if (!this.#validDispatchParent(ledger, internal, repoPath, depId)) {
        return { ok: false, error: `未知、重复或不在本项目内的前置任务: ${depId}` };
      }
      if (liveDep?.status === "failed") {
        return { ok: false, error: `前置任务 ${depId} 已失败` };
      }
    }

    if (conversation !== this.#conversation || this.#ownerTurn.getStore()!.epoch !== ledger.decisionEpoch) throw new BotError("派单轮次已失效");
    let grant: Grant | undefined;
    if (ledger.decisionMode !== "manual") {
      const owner = this.#ownerTurn.getStore();
      if (!owner?.text.trim() || owner.epoch !== ledger.decisionEpoch || !ledger.enabled || args.inheritCwd ||
          !ledger.projectDirs?.includes(repoPath) || owner.text.length > 16_384 || args.prompt.length > 4096) {
        return { ok: false, error: "托管仅支持用户本轮明确派单、已绑定仓库根目录和新建隔离工作树" };
      }
      if (afterIds.some(id => (ledger.deliveries[id] ?? byQueuedId.get(id)?.grant)?.epoch !== ledger.decisionEpoch)) {
        return { ok: false, error: "托管依赖只能来自同一授权下的交付任务" };
      }
      grant = { epoch: owner.epoch, requirement: owner.text, mode: ledger.decisionMode, contract };
    }

    const dispatchable = cb.dispatchableAgents ? cb.dispatchableAgents() : cb.availableAgents();
    if (afterIds.length && args.agentKind && !dispatchable.includes(args.agentKind)) {
      return { ok: false, error: "指定的接续引擎不可用，未切换到其他引擎" };
    }
    const configuration = workerSelection(args);
    const research = contract.scope === "research";
    if (research && args.agentKind) requireReadOnlyAgent(args.agentKind);
    const agentKind = this.#selectWorkerAgent(args.agentKind, research ? dispatchable.filter(isCodexKind) : dispatchable);
    if (!agentKind) {
      if (research) throw new BotError("没有支持只读沙箱的可用 Agent");
      return { ok: false, error: "电脑端当前没有可用的编码 Agent，请先在 Orbis Host 中启用至少一种编码 Agent" };
    }

    const isolated = !grant && !args.inheritCwd && contract.scope !== "research" &&
      (afterIds.length > 0 || contract.scope === "branch" || ledger.projectDirs?.includes(repoPath)) && existsSync(join(repoPath, ".git"));
    if (contract.scope === "branch" && !grant && !isolated) return { ok: false, error: "仅分支任务需要独立的 Git 工作树" };
    const branch = !grant && args.branch?.trim() && (!isolated || args.branch.trim() !== "main") ? sanitizeBranchName(args.branch)
      : isolated ? `orbis-task-${randomUUID()}` : null;
    const inheritCwd = args.inheritCwd?.trim() ? resolve(args.inheritCwd.trim()) : null;
    if (inheritCwd && !this.#isPathWithinProjectScope(inheritCwd, ledger)) {
      return {
        ok: false,
        error: `目录 "${inheritCwd}" 不在当前项目 Bot 的管辖范围内（已绑定：${(ledger.projectDirs ?? []).join(", ")}）`,
      };
    }
    const promptWithFiles =
      args.attachments && args.attachments.length > 0
        ? `${args.prompt}\n\n[参考文件绝对路径：${args.attachments.join(", ")}]`
        : args.prompt;
    const itemId = `item-${randomUUID().slice(0, 8)}`;
    const title = (args.title.trim() || args.prompt.slice(0, 40) || basename(repoPath)).slice(0, 256);

    const allDepsCompleted = afterIds.every((depId) => byItemId.get(depId)?.status === "completed");
    if (afterIds.length > 0 && !allDepsCompleted) {
      if (internal.queuedDispatches.length >= MAX_QUEUED_DISPATCHES) {
        return { ok: false, error: `排队任务已达上限 (${MAX_QUEUED_DISPATCHES})` };
      }
      const queued: QueuedDispatchSpec = {
        dependencyKind, dispatchEpoch: ledger.decisionEpoch,
        ...(grant ? { grant } : { contract }),
        id: itemId,
        afterIds,
        title,
        repoPath,
        branch,
        worktreeRoot: ledger.worktreeRoot,
        inheritCwd,
        agentKind,
        ...(configuration ? { configuration } : {}),
        keepOpen: false,
        noEnvelope: false,
        prompt: promptWithFiles,
        createdAt: Date.now(),
      };
      internal.queuedDispatches.push(queued);
      await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
      this.#notify(await this.read());
      return { ok: true, status: "queued", itemId: queued.id, agentKind, afterIds, ...(configuration ? { requested: configuration } : {}) };
    }

    const upstreamSummaries = afterIds.map((depId) => {
      const dep = byItemId.get(depId)!;
      return { id: dep.id, title: dep.title, summary: dep.summary };
    });
    const item = await this.#launchWorkerItem(ledger, internal, {
      id: itemId, conversation,
      ...(grant ? { grant } : { contract }),
      ...(afterIds.length ? { link: { afterIds, dependencyKind } } : {}),
      title,
      repoPath,
      branch,
      inheritCwd,
      agentKind,
      ...(configuration ? { configuration } : {}),
      keepOpen: false,
      noEnvelope: false,
      prompt: promptWithFiles,
      upstreamSummaries,
    });
    this.#notify(await this.read());
    const blocked = internal.itemMeta[item.id]?.binding?.blocked;
    return {
      ok: !blocked,
      ...(blocked ? { error: blocked, retry: "retry_worker_configuration" } : {}),
      status: item.status,
      ...(configuration ? { requested: configuration, confirmed: internal.itemMeta[item.id]?.binding?.confirmed } : {}),
      itemId: item.id,
      ...(item.activitySummary ? { message: item.activitySummary } : {}),
      agentKind: item.agentKind,
      cwd: item.cwd,
      branch: item.branch,
      runtimeId: item.runtimeId,
      sessionId: item.sessionId,
    };
  }

  readonly #preparingWorkers = new Set<string>();

  async #retryWorkerConfiguration(args: WorkerSelection & { itemId: string }): Promise<unknown> {
    const cb = this.#callbacks;
    const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
    const goal = await this.#taskContract(ledger);
    const owner = this.#ownerTurn.getStore()!;
    const item = ledger.items.find(i => i.id === args.itemId);
    const meta = internal.itemMeta[args.itemId];
    const prior = meta?.binding;
    if (!cb?.prepareWorker || !item?.runtimeId || !item.sessionId || item.agentKind !== "agy" || item.origin === "watched" ||
      !meta?.pendingWorkerPrompt || !prior?.blocked || item.status !== "needs_you" || this.#preparingWorkers.has(item.id)) {
      return { ok: false, error: "没有可接续的未发送配置，请核对原会话" };
    }
    // A configuration retry still hands off the original, unsent task. A new
    // turn cannot authorize a broader scope or revive a withdrawn prompt.
    const original = this.#delivery(ledger, item.id)?.contract ?? meta.contract;
    if (!validContract(original) || original.scope === "research" || limitStage(original, goal.scope).scope !== original.scope) {
      return { ok: false, error: "无法按本轮范围接续原任务，请重新派单" };
    }
    const current = () => owner.conversation === this.#conversation && owner.epoch === ledger.decisionEpoch &&
      !this.#pendingIntent.size && (this.#delivery(ledger, item.id)?.contract ?? meta.contract) === original;
    const { runtimeId, sessionId } = item;
    const requested = { ...prior.requested, ...workerSelection(args) };
    const check = () => {
      if (!current() || !meta.pendingWorkerPrompt || !ledger.enabled || this.#disposed || this.#callbacks !== cb || !ledger.items.includes(item) ||
        internal.itemMeta[item.id] !== meta || meta.binding !== prior || item.runtimeId !== runtimeId || item.sessionId !== sessionId ||
        item.status !== "needs_you" || !this.#canManageItem(ledger, item) || cb.runtimeStatus(runtimeId, sessionId) !== "idle") {
        throw new BotError("任务状态或范围已变化，不能接续");
      }
      const d = this.#delivery(ledger, item.id);
      if (d) {
        this.#checkGrant(ledger, item.repoPath, d);
        if (d.phase !== "working") throw new BotError("请先核对托管任务状态");
      }
    };
    this.#preparingWorkers.add(item.id);
    try {
      check();
      const binding = await cb.prepareWorker({ runtimeId, sessionId, expectedCwd: item.cwd, binding: prior, requested });
      const result = await this.#queueLedgerWrite(async () => {
        check();
        meta.binding = binding;
        if (binding.blocked) {
          item.pendingPrompt = binding.blocked.slice(0, 512);
          await this.#saveInternalState(internal);
          await this.#commitLedger(ledger, {});
          return { ok: false, error: binding.blocked, itemId: item.id };
        }
        const text = meta.pendingWorkerPrompt!;
        // Claim durably before handing off. An ambiguous send must not be replayed.
        delete meta.pendingWorkerPrompt;
        meta.awaitingTurnStart = true;
        item.status = "running";
        item.pendingPrompt = null;
        item.activitySummary = "已确认原生配置";
        const record = ledger.collabGroups?.find(r => r.group.groupId === item.pipelineGroupId);
        const node = record?.group.nodes.find(n => n.itemId === item.id);
        if (record && node) {
          record.nodeMeta[node.nodeId]!.configuration = requested;
          node.status = "running";
          node.activitySummary = item.activitySummary;
          refreshEdgeActivity(record.group);
        }
        await this.#saveInternalState(internal);
        await this.#commitLedger(ledger, {});
        if (!current() || this.#callbacks !== cb || !ledger.enabled || !this.#canManageItem(ledger, item)) throw new BotError("任务状态已变化");
        return { ok: true, delivery: cb.sendPrompt({ runtimeId, sessionId, expectedCwd: item.cwd, agentKind: "agy", text, binding }) };
      });
      if (!result.delivery) return result;
      if (!await result.delivery.catch(() => false)) {
        item.status = "failed";
        item.summary = "未确认首句送达，请核对原会话";
        await this.#saveLedger(ledger);
        return { ok: false, error: item.summary };
      }
      return { ok: true, itemId: item.id, requested, confirmed: binding.confirmed };
    } finally {
      this.#preparingWorkers.delete(item.id);
      this.#notify(await this.read());
    }
  }

  async #sendToWorkerFromTool(args: {
    itemId: string;
    message: string;
    attachments?: string[];
    rework?: boolean;
  }, goal?: TaskContract): Promise<unknown> {
    const cb = this.#callbacks;
    if (!cb) throw new BotError("电脑端服务未就绪");
    const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
    const item = ledger.items.find((i) => i.id === args.itemId || i.runtimeId === args.itemId);
    if (!item || !(await this.#canContactItem(ledger, item))) {
      return { ok: false, error: `未找到可管理的工作台任务: ${args.itemId}` };
    }

    if (this.#delivery(ledger, item.id)) return { ok: false, error: "请通过托管验收与返工流程处理" };
    const reviewLink = ledger.dispatchLinks?.[item.id];
    if (reviewLink?.dependencyKind === "review") {
      if (!item.runtimeId || !item.sessionId || cb.runtimeStatus(item.runtimeId, item.sessionId) === "offline" ||
          reviewLink.verdict || item.status === "failed" || item.status === "completed") {
        return { ok: false, error: "离线或已结束的审查不能恢复为写入任务，请针对原任务重新派审" };
      }
      try { await this.#reviewSource(ledger, item.repoPath, reviewLink); }
      catch { return { ok: false, error: "审查原成果已变化" }; }
    }
    const current = () => {
      const owner = this.#ownerTurn.getStore();
      return !goal || owner?.conversation === this.#conversation && owner.epoch === ledger.decisionEpoch && owner.turn === goal.turn;
    };
    if (!current()) return { ok: false, error: "接续轮次已失效" };
    const priorMeta = internal.itemMeta[item.id];
    // Neither sendPrompt nor resume can attest or change a live sandbox.
    // Refuse before invalidating a handoff or rotating the receipt token. A
    // dock reply (no goal) answers the pending question in the existing task.
    const node = this.#collabOwner(ledger, item)?.group.nodes.find(n => n.itemId === item.id);
    const readOnly = reviewLink?.dependencyKind === "review" || priorMeta?.contract?.scope === "research" || node?.readOnly || node?.role === "reviewer";
    if (goal) {
      if (priorMeta?.activeQuestion) return { ok: false, error: "请先在工作台答复工人问题" };
      if (goal.scope === "research" || readOnly) {
        return { ok: false, error: "不能原位切换或确认沙箱。请用 dispatch_worker 新建独立的只读核查会话" };
      }
      if (!validContract(priorMeta?.contract) || (goal.scope === "branch" && (!item.branch || item.cwd === item.repoPath))) {
        return { ok: false, error: "无法核实原始契约或独立分支，请重新派单" };
      }
    } else if (!priorMeta?.activeQuestion || !item.runtimeId || !item.sessionId || (readOnly && !isCodexKind(item.agentKind))) {
      return { ok: false, error: "无法确认原提问会话，请核对工作台" };
    }
    if (priorMeta?.binding?.blocked || this.#preparingWorkers.has(item.id)) return { ok: false, error: "请先用 retry_worker_configuration 确认原会话配置" };
    if (priorMeta?.handoff) { delete priorMeta.handoff; await this.#saveInternalState(internal); }
    const meta = internal.itemMeta[item.id];
    if (meta?.approval) return { ok: false, error: "请先处理当前请求" };
    const rework = args.rework === true || (!!meta?.workerToken && (item.status === "completed" || item.status === "failed"));
    // A live instruction extends the same assignment. A reply to a question, a
    // resumed session or a rework starts a new execution with a fresh capability.
    const guiding = !rework && item.status === "running" && !!item.runtimeId && !!item.sessionId &&
      !!meta?.workerToken && !meta.activeQuestion && !meta.reportedOutcome && !meta.inferredIdle;
    const guidanceId = guiding ? randomUUID() : undefined;
    const token = guiding ? meta.workerToken : meta?.workerToken ? randomBytes(12).toString("hex") : undefined;
    const codexFollowUp = !!token && isCodexKind(item.agentKind);
    const constraints = [meta?.contract?.requirement, goal?.requirement].filter(Boolean);
    const message = constraints.length
      ? `保留原始委托和限制：${constraints.join("\n")}\n${readOnly ? "只读，不改文件。" : "不得合并或清理工作树。"}\n${args.message}` : args.message;
    const body =
      args.attachments && args.attachments.length > 0
        ? `${message}\n\n[参考文件绝对路径：${args.attachments.join(", ")}]`
        : message;

    const promptCommandId = item.agentKind === "claude" && item.origin !== "watched" ? `bot:${randomBytes(16).toString("hex")}` : undefined;
    let localWait = item.agentKind === "claude" && item.status === "needs_you" && !item.pendingAction;
    const promptText = token ? renderWorkerDispatchPrompt({
      itemId: item.id, binPath: this.#binPath, targetCwd: item.cwd, workerToken: token, prompt: body, ...(guidanceId ? { guidanceId } : {}),
    }) : body;
    let runtimeId = item.runtimeId;
    let sessionId = item.sessionId;
    const previousToken = meta?.workerToken;
    const previousGuidance = meta?.guidanceId;
    const previousPrompt = meta?.claudePrompt;
    let delivered = false;
    try {
      if (token && meta) {
        meta.workerToken = token;
        if (guidanceId) meta.guidanceId = guidanceId;
        else delete meta.guidanceId;
        // A deferred native report belongs only to the prompt which accepted it.
        if (promptCommandId) meta.claudePrompt = { commandId: promptCommandId };
        await this.#saveInternalState(internal);
        if (!this.#canManageItem(ledger, item) || this.#callbacks !== cb || !ledger.enabled) {
          return { ok: false, error: "任务已不可用" };
        }
      }
      if (!current() || this.#delivery(ledger, item.id)) return { ok: false, error: "接续轮次已失效" };
      if (!runtimeId && sessionId) {
        const resumed = await cb.activateSession({
          target: { type: "resume", agentKind: item.agentKind, sessionId },
          purpose: item.origin === "watched" ? "user" : "worker",
          ...(meta?.binding ? { binding: meta.binding } : {}),
          prompt: promptText,
          ...(promptCommandId ? { promptCommandId } : {}),
        });
        runtimeId = resumed.runtimeId;
        sessionId = resumed.sessionId;
        localWait = resumed.localWait === true;
        item.runtimeId = runtimeId;
        item.sessionId = sessionId;
      } else {
        if (!runtimeId || !sessionId) {
          return { ok: false, error: `任务 ${item.id} 当前不在线且无可恢复会话` };
        }
        const sent = await cb.sendPrompt({
          ...(promptCommandId ? { promptCommandId } : {}),
          runtimeId,
          agentKind: item.agentKind,
          sessionId,
          ...(token ? { expectedCwd: item.cwd } : {}),
          ...(meta?.binding ? { binding: meta.binding } : {}),
          ...(codexFollowUp ? { delivery: "followUp" } : {}),
          text: promptText,
        });
        if (!sent) return { ok: false, error: `任务 ${item.id} 会话未接受消息` };
      }
      delivered = true;
    } finally {
      if (!delivered && meta && previousToken && internal.itemMeta[item.id] === meta) {
        meta.workerToken = previousToken;
        if (previousGuidance) meta.guidanceId = previousGuidance;
        else delete meta.guidanceId;
        if (previousPrompt) meta.claudePrompt = previousPrompt;
        else delete meta.claudePrompt;
        await this.#saveInternalState(internal);
      }
    }
    if (!ledger.items.includes(item) || internal.itemMeta[item.id] !== meta) return { ok: false, error: "任务已结束" };
    this.#cancelEdges(item);
    this.#cancelAutoRelease(item.id);
    if (reviewLink) delete reviewLink.verdict;
    if (meta) {
      delete meta.handoff;
      delete meta.invalidReceipt;
      // Codex turns queued before a rework or answer may not have a turnId yet.
      if (codexFollowUp) meta.receiptRequired = true;
      if (!guiding) awaitNextWorkerTurn(meta);
      delete meta.inferredIdle;
      delete meta.activeQuestion;
      delete meta.reportedOutcome;
      delete meta.result;
      delete meta.autoReleaseAt;
      if (promptCommandId && !token) meta.claudePrompt = { commandId: promptCommandId };
      await this.#saveInternalState(internal);
    }
    item.status = localWait ? "needs_you" : "running";
    item.pendingPrompt = localWait ? CLAUDE_LOCAL_WAIT : null;
    item.pendingAction = null;
    if (promptCommandId || rework) item.summary = null;
    if (rework) item.round = Math.min(99, (item.round ?? 1) + 1);
    recordActivity(item, rework ? "开始返工" : guiding ? "已追加指导" : "已回复子会话");
    item.updatedAt = Date.now();
    await this.#saveLedger(ledger);
    this.#notify(await this.read());
    return { ok: true, itemId: item.id, round: item.round ?? 1, status: item.status };
  }

  async #registerWaitFromTool(args: {
    label: string;
    afterSeconds?: number;
    command?: string;
    cwd?: string;
    pollIntervalSeconds?: number;
  }): Promise<unknown> {
    await this.ensureHome();
    const internal = await this.#loadInternalState();
    if (internal.waits.length >= MAX_ACTIVE_WAITS) {
      return { ok: false, error: `活跃等待器已达上限 (${MAX_ACTIVE_WAITS})` };
    }
    const check = args.command?.trim() ? args.command.trim() : null;
    if (check && (await this.#loadLedger()).decisionMode !== "manual") return { ok: false, error: "托管授权不包含 shell 等待命令" };
    const cwd = args.cwd?.trim() ? resolve(args.cwd.trim()) : this.#homeDir;
    if (check) {
      const ledger = await this.#loadLedger();
      if (cwd !== this.#homeDir && !this.#isPathWithinProjectScope(cwd, ledger)) {
        return { ok: false, error: "等待检查目录超出当前项目范围" };
      }
      const cwdOk = await stat(cwd).then((s) => s.isDirectory(), () => false);
      if (!cwdOk) return { ok: false, error: `目录不存在: ${cwd}` };
    }
    const timeoutMs = Math.max(
      20,
      Math.min(24 * 3600 * 1000, Math.round((args.afterSeconds ?? (check ? 7200 : 1800)) * 1000)),
    );
    const intervalMs = check
      ? Math.max(5_000, Math.min(3600 * 1000, Math.round((args.pollIntervalSeconds ?? 30) * 1000)))
      : 30_000;
    const now = Date.now();
    const entry: PersistedBotWait = {
      id: `wait-${randomUUID().slice(0, 8)}`,
      name: args.label.trim().slice(0, 128) || "定时等待",
      check,
      cwd,
      intervalMs,
      deadlineAt: now + timeoutMs,
      prompt: args.label.trim().slice(0, 2_000),
      createdAt: now,
    };
    internal.waits.push(entry);
    await this.#saveInternalState(internal);
    this.#scheduleWait(entry.id, check ? Math.min(80, intervalMs, timeoutMs) : timeoutMs);
    return { ok: true, waitId: entry.id, deadlineAt: entry.deadlineAt };
  }

  #selectWorkerAgent(requested: AgentKind | undefined, available: readonly AgentKind[]): AgentKind | null {
    if (requested !== undefined) return available.includes(requested) ? requested : null;
    for (const candidate of PREFERRED_WORKER_AGENTS) {
      if (available.includes(candidate)) return candidate;
    }
    return available[0] ?? null;
  }

  #restoreTimers(ledger: PersistedBotLedger, internal: PersistedBotInternalState): void {
    if (this.#disposed || !this.#callbacks) return;
    const now = Date.now();
    for (const item of ledger.items) {
      const meta = internal.itemMeta[item.id];
      if (!this.#delivery(ledger, item.id) && item.origin !== "watched" && item.runtimeId && !meta?.keepOpen && !this.#autoReleaseTimers.has(item.id)) {
        if (meta?.autoReleaseAt) {
          this.#scheduleAutoRelease(item.id, Math.max(50, meta.autoReleaseAt - now));
        } else if (this.#autoReleaseMs > 0 && (item.status === "completed" || item.status === "failed")) {
          this.#scheduleAutoRelease(item.id, this.#autoReleaseMs);
        }
      }
    }
    for (const w of internal.waits) {
      if (!this.#waitTimers.has(w.id)) {
        const delay = w.check
          ? Math.max(50, Math.min(w.intervalMs, w.deadlineAt - now))
          : Math.max(50, w.deadlineAt - now);
        this.#scheduleWait(w.id, delay);
      }
    }
  }

  #cancelAutoRelease(itemId: string): void {
    const existing = this.#autoReleaseTimers.get(itemId);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.#autoReleaseTimers.delete(itemId);
    }
  }

  #scheduleAutoRelease(itemId: string, delayMs: number): void {
    this.#cancelAutoRelease(itemId);
    if (this.#disposed || this.#autoReleaseMs <= 0) return;
    const timer = setTimeout(() => {
      this.#autoReleaseTimers.delete(itemId);
      void this.#runAutoRelease(itemId).catch(() => undefined);
    }, Math.max(20, delayMs));
    timer.unref?.();
    this.#autoReleaseTimers.set(itemId, timer);
  }

  async #runAutoRelease(itemId: string): Promise<void> {
    if (this.#disposed) return;
    const cb = this.#callbacks;
    if (!cb?.closeRuntime) return;
    const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
    const item = ledger.items.find((i) => i.id === itemId);
    const meta = internal.itemMeta[itemId];
    if (!item || this.#delivery(ledger, item.id) || item.origin === "watched" || !item.runtimeId || meta?.keepOpen) {
      if (meta?.autoReleaseAt) {
        delete meta.autoReleaseAt;
        await this.#saveInternalState(internal);
      }
      return;
    }
    if (item.status !== "completed" && item.status !== "failed") return;
    const rtStatus = cb.runtimeStatus(item.runtimeId, item.sessionId);
    if (rtStatus === "running" || rtStatus === "needs_you") {
      if (meta) {
        meta.autoReleaseAt = Date.now() + this.#autoReleaseMs;
        await this.#saveInternalState(internal);
      }
      this.#scheduleAutoRelease(itemId, this.#autoReleaseMs);
      return;
    }
    if (rtStatus !== "offline") {
      const closed = await cb
        .closeRuntime({
          runtimeId: item.runtimeId,
          agentKind: item.agentKind,
          sessionId: item.sessionId,
        })
        .catch(() => false);
      if (!closed && cb.runtimeStatus(item.runtimeId, item.sessionId) !== "offline") return;
    }
    item.runtimeId = null;
    item.updatedAt = Date.now();
    if (meta?.autoReleaseAt) {
      delete meta.autoReleaseAt;
      await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
    } else {
      await this.#saveLedger(ledger);
    }
    this.#notify(await this.read());
  }

  #cancelWaitTimer(waitId: string): void {
    const existing = this.#waitTimers.get(waitId);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.#waitTimers.delete(waitId);
    }
  }

  #scheduleWait(waitId: string, delayMs: number): void {
    this.#cancelWaitTimer(waitId);
    if (this.#disposed) return;
    const timer = setTimeout(() => {
      this.#waitTimers.delete(waitId);
      void this.#tickWait(waitId).catch(() => undefined);
    }, Math.max(15, delayMs));
    timer.unref?.();
    this.#waitTimers.set(waitId, timer);
  }

  async #tickWait(waitId: string): Promise<void> {
    if (this.#disposed || this.#runningWaitChecks.has(waitId)) return;
    const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
    const waitEntry = internal.waits.find((w) => w.id === waitId);
    if (!waitEntry) return;

    const now = Date.now();
    if (!waitEntry.check) {
      if (now < waitEntry.deadlineAt) {
        this.#scheduleWait(waitEntry.id, waitEntry.deadlineAt - now);
        return;
      }
      internal.waits = internal.waits.filter((w) => w.id !== waitId);
      await this.#saveInternalState(internal);
      await this.#publish(ledger, "reminder", waitEntry.id, waitEntry.id, "定时提醒已到，请查看待办。");
      return;
    }

    this.#runningWaitChecks.add(waitId);
    let satisfied: boolean;
    try {
      satisfied = (waitEntry.cwd === this.#homeDir || this.#isPathWithinProjectScope(waitEntry.cwd, ledger)) &&
        await runShellPrecheck(waitEntry.check, waitEntry.cwd);
    } finally {
      this.#runningWaitChecks.delete(waitId);
    }
    if (this.#disposed) return;

    const latestInternal = await this.#loadInternalState();
    const stillActive = latestInternal.waits.find((w) => w.id === waitId);
    if (!stillActive) return;

    const afterNow = Date.now();
    if (satisfied) {
      latestInternal.waits = latestInternal.waits.filter((w) => w.id !== waitId);
      await this.#saveInternalState(latestInternal);
      await this.#publish(ledger, "reminder", stillActive.id, stillActive.id, "等待条件已满足，请查看待办。");
      return;
    }

    if (afterNow >= stillActive.deadlineAt) {
      latestInternal.waits = latestInternal.waits.filter((w) => w.id !== waitId);
      await this.#saveInternalState(latestInternal);
      await this.#publish(ledger, "blocked", stillActive.id, stillActive.id, "等待超时，条件仍未满足，请检查任务。");
      return;
    }

    const nextDelay = Math.max(20, Math.min(stillActive.intervalMs, stillActive.deadlineAt - afterNow));
    this.#scheduleWait(stillActive.id, nextDelay);
  }

  async #readHomeFiles(): Promise<{ soul: string; memory: string }> {
    const soul = await readFile(this.#soulPath, "utf8").catch(() => this.#initialSoul);
    const memory = await readFile(this.#memoryPath, "utf8").catch(() => "");
    return { soul, memory };
  }

  #isInsideBotHome(candidatePath: string): boolean {
    const norm = resolve(candidatePath);
    return norm === this.#homeDir || norm.startsWith(`${this.#homeDir}${sep}`);
  }

  async #normalizeRepoDirectory(rawPath: string): Promise<string | null> {
    const resolved = resolve(rawPath);
    if (this.#isInsideBotHome(resolved)) return null;
    if (this.#repoRootCache.has(resolved)) {
      const cached = this.#repoRootCache.get(resolved) ?? null;
      if (cached) {
        const stillExists = await stat(cached).then((s) => s.isDirectory(), () => false);
        if (stillExists) return cached;
      }
      this.#repoRootCache.delete(resolved);
    }
    const exists = await stat(resolved).then((s) => s.isDirectory(), () => false);
    if (!exists) return null;

    let canonical = resolved;
    const commonGitDir = await execFileAsync(
      "git",
      ["-C", resolved, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { timeout: 1_500 },
    ).then((r) => r.stdout.trim(), () => "");
    if (commonGitDir && basename(commonGitDir) === ".git") {
      const mainRoot = dirname(commonGitDir);
      const mainOk = await stat(mainRoot).then((s) => s.isDirectory(), () => false);
      if (mainOk) canonical = mainRoot;
    } else {
      const topLevel = await execFileAsync("git", ["-C", resolved, "rev-parse", "--show-toplevel"], {
        timeout: 1_500,
      }).then((r) => r.stdout.trim(), () => "");
      if (topLevel) canonical = resolve(topLevel);
    }
    if (this.#isInsideBotHome(canonical)) return null;
    if (this.#repoRootCache.size >= 256) {
      const oldestKey = this.#repoRootCache.keys().next().value;
      if (oldestKey !== undefined) this.#repoRootCache.delete(oldestKey);
    }
    this.#repoRootCache.set(resolved, canonical);
    return canonical;
  }

  #canonicalPrimaryPath(p: string): string {
    const abs = resolve(p);
    try {
      return realpathSync(abs);
    } catch {
      return abs;
    }
  }

  #canonicalPathVariants(p: string): string[] {
    const abs = resolve(p);
    try {
      const real = realpathSync(abs);
      return real === abs ? [abs] : [abs, real];
    } catch {
      return [abs];
    }
  }

  #isPathWithinProjectScope(candidatePath: string | null | undefined, ledger: PersistedBotLedger): boolean {
    const boundDirs = ledger.projectDirs ?? [];
    if (boundDirs.length === 0) return true;
    if (typeof candidatePath !== "string" || !isAbsolute(candidatePath)) return false;
    const candidate = this.#canonicalPrimaryPath(candidatePath);
    const within = (path: string, root: string) => path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
    const roots = boundDirs.map(d => this.#canonicalPrimaryPath(d));
    if (roots.some(root => within(candidate, root))) return true;

    // History is not authority. Neither a watch nor an inherited node cwd grants
    // access. Only a dispatched worktree derived from a still-bound repo does;
    // the parent worktrees directory and its other children are not grants.
    return ledger.items.some(item => {
      if (item?.origin === "watched" || !item?.branch || typeof item.branch !== "string" ||
          typeof item.cwd !== "string" || typeof item.repoPath !== "string" || !isAbsolute(item.repoPath)) return false;
      const repo = this.#canonicalPrimaryPath(item.repoPath);
      if (!roots.some(root => within(repo, root))) return false;
      const wtRoot = ledger.worktreeRoot || join(dirname(item.repoPath), "worktrees");
      const leaf = item.branch.replace(/\//g, "-");
      if (leaf === "." || leaf === ".." || basename(leaf) !== leaf) return false;
      const derived = join(this.#canonicalPrimaryPath(wtRoot), leaf);
      return this.#canonicalPrimaryPath(item.cwd) === derived && within(candidate, derived);
    });
  }

  #requireProjectScope(ledger: PersistedBotLedger, repoPath: string, inheritCwd?: string | null): void {
    for (const path of [repoPath, ...(inheritCwd ? [inheritCwd] : [])]) {
      if (!this.#isPathWithinProjectScope(path, ledger)) {
        throw new BotError(`目录 "${path}" 不在当前项目 Bot 的管辖范围内`);
      }
    }
  }

  #canManageItem(ledger: PersistedBotLedger, item: BotDispatchItem): boolean {
    if (ledger.collabGroups?.some(r => r.stopPending) && this.#collabOwner(ledger, item)?.stopPending) return false;
    return ledger.items.includes(item) && this.#isPathWithinProjectScope(item.cwd, ledger) &&
      (item.origin === "watched" || this.#isPathWithinProjectScope(item.repoPath, ledger));
  }

  // A UI/tool action may have waited for live session data or an approval. Check
  // both the watch identity and the current Host cwd just before handing it off.
  async #canContactItem(ledger: PersistedBotLedger, item: BotDispatchItem): Promise<boolean> {
    const sessions = item.origin === "watched"
      ? await this.#callbacks?.listSessions().catch(() => []) : undefined;
    await this.#ledgerTail;
    if (!this.#canManageItem(ledger, item)) return false;
    if (item.origin !== "watched") return true;
    const live = sessions?.find(s => s.runtimeId === item.runtimeId && s.sessionId === item.sessionId && s.agentKind === item.agentKind);
    return !!live?.cwd && isAbsolute(live.cwd) && !this.#isInsideBotHome(live.cwd) && this.#isPathWithinProjectScope(live.cwd, ledger);
  }

  async #resolveProjectRepoInput(
    rawInput: string | undefined | null,
    ledger: PersistedBotLedger,
  ): Promise<{ ok: true; repoPath: string } | { ok: false; error: string }> {
    const boundDirs = ledger.projectDirs ?? [];
    const trimmed = (rawInput ?? "").trim();
    let candidate: string;
    if (!trimmed) {
      if (boundDirs.length > 0) {
        candidate = resolve(boundDirs[0]!);
      } else {
        return { ok: false, error: "当前 Bot 未绑定默认项目目录，请传入 repoPath 仓库绝对路径" };
      }
    } else if (!isAbsolute(trimmed)) {
      if (boundDirs.length === 0) {
        return { ok: false, error: "repoPath 必须是仓库绝对路径" };
      }
      const lower = trimmed.toLowerCase();
      const byBasename =
        boundDirs.find((d) => pathBasename(d) === trimmed) ??
        boundDirs.find((d) => pathBasename(d).toLowerCase() === lower);
      if (byBasename) {
        candidate = resolve(byBasename);
      } else {
        let subHit: string | null = null;
        for (const d of boundDirs) {
          const sub = resolve(d, trimmed);
          if (await stat(sub).then((s) => s.isDirectory(), () => false)) {
            subHit = sub;
            break;
          }
        }
        if (!subHit) {
          return {
            ok: false,
            error: `未在当前项目 Bot 管辖目录（${boundDirs.join(", ")}）中找到 "${trimmed}"`,
          };
        }
        candidate = subHit;
      }
    } else {
      candidate = resolve(trimmed);
    }

    if (!this.#isPathWithinProjectScope(candidate, ledger)) {
      return {
        ok: false,
        error: `目录 "${candidate}" 不在当前项目 Bot 的管辖范围内（已绑定：${boundDirs.join(", ")}）`,
      };
    }
    const repoOk = await stat(candidate).then((s) => s.isDirectory(), () => false);
    if (!repoOk) return { ok: false, error: `目录不存在: ${candidate}` };
    return { ok: true, repoPath: candidate };
  }

  async #discoverAllHostDirectories(ledger: PersistedBotLedger): Promise<string[]> {
    const cb = this.#callbacks;
    const rawCandidates: string[] = [];
    const seenCanonical = new Set<string>();
    const wtRootCanon = ledger.worktreeRoot ? this.#canonicalPrimaryPath(ledger.worktreeRoot) : null;
    const pushCandidate = (p: string | undefined | null) => {
      const trimmed = p?.trim();
      if (!trimmed || !isAbsolute(trimmed)) return;
      const abs = resolve(trimmed);
      if (this.#isInsideBotHome(abs)) return;
      const canon = this.#canonicalPrimaryPath(abs);
      if (wtRootCanon && (canon === wtRootCanon || canon.startsWith(`${wtRootCanon}${sep}`))) return;
      if (canon.includes(`${sep}worktrees${sep}`)) return;
      if (seenCanonical.has(canon)) return;
      seenCanonical.add(canon);
      rawCandidates.push(abs);
    };
    for (const dir of ledger.projectDirs ?? []) pushCandidate(dir);
    if (cb) {
      const [sessions, knownDirs] = await Promise.all([
        cb.listSessions().catch(() => [] as readonly BotSessionSummary[]),
        cb.listKnownDirectories
          ? cb.listKnownDirectories().catch(() => [] as readonly string[])
          : Promise.resolve([] as readonly string[]),
      ]);
      for (const dir of knownDirs) pushCandidate(dir);
      for (const s of sessions) pushCandidate(s.cwd);
    }
    for (const item of ledger.items) pushCandidate(item.repoPath);

    const normalized = await Promise.all(
      rawCandidates.slice(0, 80).map(async (c) => {
        if ((ledger.projectDirs ?? []).some((d) => this.#canonicalPrimaryPath(d) === this.#canonicalPrimaryPath(c))) {
          const exists = await stat(c).then((s) => s.isDirectory(), () => false);
          return exists ? c : null;
        }
        return (await this.#normalizeRepoDirectory(c)) ?? ((await stat(c).then((s) => s.isDirectory(), () => false)) ? c : null);
      }),
    );
    const out: string[] = [];
    const seenOut = new Set<string>();
    for (const r of normalized) {
      if (!r) continue;
      const key = this.#canonicalPrimaryPath(r);
      if (seenOut.has(key)) continue;
      seenOut.add(key);
      out.push(r);
      if (out.length >= 64) break;
    }
    return out;
  }

  async #discoverRepositories(ledger: PersistedBotLedger): Promise<string[]> {
    const allDirs = await this.#discoverAllHostDirectories(ledger);
    return allDirs.filter((d) => this.#isPathWithinProjectScope(d, ledger)).slice(0, 50);
  }

  async ensureHome(): Promise<{ soul: string; memory: string }> {
    await mkdir(dirname(this.#binPath), { recursive: true, mode: 0o700 });
    await mkdir(join(this.#homeDir, "memory", "journal"), { recursive: true, mode: 0o700 });
    await mkdir(this.#sessionsRoot, { recursive: true, mode: 0o700 });

    const soulExists = await stat(this.#soulPath).then((s) => s.isFile(), () => false);
    if (!soulExists) {
      await writeAtomicFile(this.#soulPath, `${this.#initialSoul.trimEnd()}\n`, 0o600);
    } else {
      const existingSoul = await readFile(this.#soulPath, "utf8").catch(() => "");
      const migratedSoul = migrateLegacyDefaultSoul(existingSoul);
      if (migratedSoul !== existingSoul) {
        await writeAtomicFile(this.#soulPath, migratedSoul, 0o600);
      }
    }

    const memExists = await stat(this.#memoryPath).then((s) => s.isFile(), () => false);
    if (!memExists) await writeAtomicFile(this.#memoryPath, "", 0o600);

    await writeAtomicFile(this.#binPath, renderBotCliScript(this.#botId), 0o700);
    await chmod(this.#binPath, 0o700);
    await ensureBotBuiltinSkills(this.skillsDir);

    // Clean up obsolete v1 external-CLI guides so zero legacy v1 files linger in Bot home.
    await Promise.all([
      rm(join(this.#homeDir, "AGENTS.md"), { force: true }).catch(() => undefined),
      rm(join(this.#homeDir, "CLAUDE.md"), { force: true }).catch(() => undefined),
    ]);

    return this.#readHomeFiles();
  }

  async read(): Promise<HostBotSnapshot> {
    const [ledger, internal] = await Promise.all([this.#loadLedgerWithWatches(), this.#loadInternalState()]);
    const [{ soul, memory }, memoryTopics] = await Promise.all([
      this.#readHomeFiles(),
      readBotMemoryTopics(this.#homeDir),
    ]);
    const cb = this.#callbacks;
    const availableAgents = cb
      ? [...(cb.dispatchableAgents ? cb.dispatchableAgents() : cb.availableAgents())]
      : [];
    const [modelProbe, rawCandidates] = await Promise.all([
      this.#coreEngine.resolveModel(ledger.modelId).catch(() => ({
        ready: false as const,
        reason: "no_configured_model_credentials" as const,
      })),
      this.#modelResolver.listCandidates().catch(() => []),
    ]);
    const availableModels = rawCandidates.slice(0, 96).map((c) => ({
      id: `${c.provider}/${c.id}`,
      provider: c.provider,
      providerLabel: c.providerLabel,
      modelId: c.id,
      label: c.label,
    }));
    const modelLabel = modelProbe.ready ? modelProbe.modelLabel : (ledger.modelId ?? null);
    // Finish all asynchronous probes before deriving item counts, watched flags
    // and scope so a commit mid-read cannot mix two revisions in one snapshot.
    const knownDirectories = cb
      ? await this.#discoverAllHostDirectories(ledger).catch(() => [...(ledger.projectDirs ?? [])])
      : [...(ledger.projectDirs ?? [])];
    const liveSessions = cb ? await cb.listSessions().catch(() => [] as readonly BotSessionSummary[]) : [];
    // Preserve the offline display of in-scope history without making an
    // unverified watch available to controls, notices or runtime updates.
    const allItems = !cb && this.#pendingWatches.size
      ? this.#withWatches(ledger.items).filter(i => i.origin !== "watched" || this.#isPathWithinProjectScope(i.cwd, ledger))
      : ledger.items;
    // Retain historical drafts and failed startup receipts for the owner, never
    // make either an authority for a new edge across a scope change.
    const inScope = (i: BotDispatchItem) => this.#isPathWithinProjectScope(i.repoPath, ledger) &&
      this.#isPathWithinProjectScope(i.cwd, ledger);
    const items = allItems.filter(i => inScope(i) || (i.status === "failed" && !i.branch && !ledger.dispatchLinks?.[i.id]));
    const visibleGroups = (ledger.collabGroups ?? []).filter(({ group }) => group.status === "draft" ||
      this.#isPathWithinProjectScope(group.repoPath, ledger));
    const runningCount = items.filter((i) => i.status === "running").length;
    const itemNeedsYouIds = new Set(items.filter((i) => i.status === "needs_you").map((i) => i.id));
    const groupActionableCount = visibleGroups.filter(
      (r) =>
        (r.group.status === "needs_you" || r.group.status === "draft") &&
        !r.group.nodes.some((n) => n.itemId !== null && itemNeedsYouIds.has(n.itemId)),
    ).length;
    const needsYouCount = itemNeedsYouIds.size + groupActionableCount;
    const ownStatus = this.#foremanStatus(ledger);
    const status: BotStatus = !ledger.enabled
      ? "offline"
      : needsYouCount > 0 || ownStatus === "needs_you"
        ? "needs_you"
        : runningCount > 0 || ownStatus === "running"
          ? "running"
          : "idle";

    const runtimeIds = new Set<string>([this.runtimeId]);
    const sessionIds = new Set<string>([this.runtimeId]);
    if (ledger.runtimeId) runtimeIds.add(ledger.runtimeId);
    if (ledger.sessionId) sessionIds.add(ledger.sessionId);
    for (const id of internal.retiredBotRuntimeIds) {
      if (id) runtimeIds.add(id);
    }
    for (const id of internal.retiredBotSessionIds) {
      if (id) sessionIds.add(id);
    }
    const dispatchedRuntimeIds = new Set<string>();
    const dispatchedSessionIds = new Set<string>();
    const watchedRuntimeIds = new Set<string>();
    for (const item of allItems) {
      if (item.origin === "watched") {
        if (item.runtimeId) watchedRuntimeIds.add(item.runtimeId);
      } else {
        if (item.runtimeId) {
          runtimeIds.add(item.runtimeId);
          dispatchedRuntimeIds.add(item.runtimeId);
        }
        if (item.sessionId) {
          sessionIds.add(item.sessionId);
          dispatchedSessionIds.add(item.sessionId);
        }
      }
    }

    const now = Date.now();
    let externalSessions: NonNullable<HostBotSnapshot["deskDigest"]>["externalSessions"] = [];
    let recentWorkspaces: NonNullable<HostBotSnapshot["deskDigest"]>["recentWorkspaces"] = [];
    const scopedRepos = knownDirectories.filter((d) => this.#isPathWithinProjectScope(d, ledger));
    if (cb) {
      const retiredRt = new Set(internal.retiredBotRuntimeIds);
      const retiredSess = new Set(internal.retiredBotSessionIds);
      externalSessions = liveSessions
        .filter((s) => {
          if (!s.runtimeId || isBotRuntimeId(s.runtimeId) || isBotRuntimeId(s.sessionId)) return false;
          if (this.#isInsideBotHome(s.cwd)) return false;
          if (!this.#isPathWithinProjectScope(s.cwd, ledger)) return false;
          if (retiredRt.has(s.runtimeId) || retiredSess.has(s.sessionId)) return false;
          if (dispatchedRuntimeIds.has(s.runtimeId) || dispatchedSessionIds.has(s.sessionId)) return false;
          return true;
        })
        .slice(0, 64)
        .map((s) => ({
          runtimeId: s.runtimeId!,
          sessionId: s.sessionId || null,
          agentKind: s.agentKind,
          title: (s.title || basename(s.cwd) || s.runtimeId!).slice(0, 256),
          cwd: s.cwd,
          status: s.status === "needs_you" ? "needs_you" : s.status === "running" ? "running" : "idle",
          watched: watchedRuntimeIds.has(s.runtimeId!),
          updatedAt: now,
        }));
      recentWorkspaces = scopedRepos.slice(0, 16).map((repoPath) => {
        const agents = [
          ...new Set(
            liveSessions
              .filter((s) => !isBotRuntimeId(s.runtimeId ?? "") && s.cwd.startsWith(repoPath))
              .map((s) => s.agentKind),
          ),
        ].slice(0, 16);
        return {
          repoPath,
          name: basename(repoPath).slice(0, 128) || "workspace",
          branch: null,
          dirtyCount: null,
          lastActiveAt: now,
          agents,
        };
      });
    }

    const boundDirs = ledger.projectDirs ?? [];
    const computedSpecialty =
      boundDirs.length > 0
        ? formatProjectScopeSummary(boundDirs)
        : isDefaultBotSoul(soul)
          ? "全部工作区"
          : (extractSoulSpecialty(soul) ?? "全部工作区");
    const canonicalTarget = ledger.enabled ? this.runtimeId : null;
    return {
      botId: this.#botId,
      specialty: computedSpecialty,
      avatarColor: ledger.avatarColor ?? this.#defaultAvatarColor,
      avatarId: ledger.avatarId ?? this.#defaultAvatarId,
      isDefault: this.#isDefault,
      revision: ledger.revision,
      enabled: ledger.enabled,
      allowApprovalDelegation: ledger.allowApprovalDelegation,
      decisionMode: ledger.decisionMode,
      autoTidyUp: ledger.autoTidyUp,
      lookAroundEnabled: ledger.lookAroundEnabled,
      lookAroundIntervalMinutes: ledger.lookAroundIntervalMinutes,
      lastTidyUpAt: internal.lastTidyUpAt,
      lastLookAroundAt: internal.lastLookAroundAt,
      name: ledger.name,
      availableAgents,
      ...(availableAgents.some(isCodexKind)
        ? { codexWorkerPermissionSettings: codexWorkerPermissionSettings(ledger.codexWorkerPermissions) } : {}),
      homeDir: this.#homeDir,
      worktreeRoot: ledger.worktreeRoot,
      sessionId: canonicalTarget,
      runtimeId: canonicalTarget,
      status,
      soul: soul.slice(0, 32_768),
      memory: memory.slice(0, 65_536),
      memoryTopics,
      runningCount,
      needsYouCount,
      items: items.slice(0, MAX_ITEMS).map((i) => ({
        ...i,
        ...(this.#waitingHint(i) ? { activitySummary: WORKER_WAIT_HINT } : {}),
        origin: i.origin ?? "dispatched",
        round: i.round ?? 1,
      })),
      managedRuntimeIds: [...runtimeIds].slice(0, MAX_MANAGED_IDS),
      managedSessionIds: [...sessionIds].slice(0, MAX_MANAGED_IDS),
      modelId: ledger.modelId ?? null,
      modelLabel,
      modelReady: modelProbe.ready,
      availableModels,
      ...botThinkingState(modelProbe.ready ? modelProbe.model : null, ledger.thinkingLevel),
      deskDigest: {
        generatedAt: now,
        gitReady: true,
        externalSessions,
        recentWorkspaces,
      },
      settledRecords: (ledger.settledRecords ?? []).slice(-64),
      collabGroups: dispatchTopology(items.slice(0, MAX_ITEMS).filter(inScope), visibleGroups.map(({ group }) => ({
        ...group, nodes: group.nodes.map(n => {
          const item = ledger.items.find(i => i.id === n.itemId);
          return { ...n, activityLog: item?.activityLog ?? n.activityLog ?? [],
            ...(n.status === "running" && item && this.#waitingHint(item) ? { activitySummary: WORKER_WAIT_HINT } : {}) };
        }),
      })).slice(-MAX_GROUPS), internal.queuedDispatches.filter(q => this.#inDispatchScope(ledger, q) && !items.some(i => i.id === q.id)),
      ledger.dispatchLinks ?? {}, MAX_GROUPS),
      projectDirs: [...boundDirs],
      knownDirectories,
    };
  }

  async configure(
    patch: {
      expectedRevision?: number;
      codexWorkerPermissions?: Record<string, string>;
      decisionMode?: BotDecisionMode;
      enabled?: boolean;
      allowApprovalDelegation?: boolean;
      autoTidyUp?: boolean;
      lookAroundEnabled?: boolean;
      lookAroundIntervalMinutes?: number;
      name?: string;
      avatarColor?: string | null;
      avatarId?: string | null;
      worktreeRoot?: string | null;
      projectDirs?: readonly string[] | null;
      soul?: string;
      memory?: string;
      memoryTopics?: readonly BotMemoryTopicPatch[];
      modelId?: string | null;
      thinkingLevel?: BotThinkingLevel;
    },
    options?: { actor?: "owner" | "bot"; defaultThinkingLevel?: BotThinkingLevel },
  ): Promise<{ status: HostBotResultStatus; message?: string; snapshot: HostBotSnapshot }> {
    if (options?.actor === "bot" && (patch.projectDirs !== undefined || patch.worktreeRoot !== undefined)) {
      return { status: "error", message: "只有用户可以修改 Bot 目录范围", snapshot: await this.read() };
    }
    const result = await this.#queueLedgerWrite(() => this.#applyConfiguration(patch, options));
    // Notifications and callbacks can themselves read or change the Bot.
    if (result.status === "applied") {
      await this.#callbacks?.refreshForemanMetadata?.(this.#botId).catch(() => undefined);
    }
    const snapshot = await this.read();
    if (result.status === "applied") this.#notify(snapshot);
    return { ...result, snapshot };
  }

  async #applyConfiguration(
    patch: Parameters<BotManager["configure"]>[0],
    options: Parameters<BotManager["configure"]>[1],
  ): Promise<{ status: HostBotResultStatus; message?: string }> {
    const ledger = await this.#loadLedger();
    const permissions = patch.codexWorkerPermissions;
    if (permissions !== undefined && (options?.actor !== "owner" || patch.expectedRevision === undefined
      || !BotCodexPermissionsSchema.safeParse(permissions).success || !validCodexWorkerPermissions(permissions, true)
      || !(this.#callbacks?.dispatchableAgents?.() ?? this.#callbacks?.availableAgents() ?? []).some(isCodexKind))) {
      return { status: "error", message: "请在 Bot 设置中选择可用的 Codex 子会话权限" };
    }
    if (permissions?.sandbox === "dangerFullAccess" && permissions.network && permissions.network !== "enabled") {
      return { status: "error", message: "完全访问包含联网。请先改选工作区可写、只读或跟随原生默认，再单独设置网络。" };
    }
    if (patch.expectedRevision !== undefined && patch.expectedRevision !== ledger.revision) {
      return { status: "conflict", message: "Bot 配置已在其他端更新" };
    }
    // Validate against the target (not the previous model), before mutating any part of the patch.
    const modelId = patch.modelId === undefined ? (ledger.modelId ?? null) : patch.modelId?.trim().slice(0, 160) || null;
    const modelChanged = modelId !== (ledger.modelId ?? null);
    let level = patch.thinkingLevel ?? options?.defaultThinkingLevel ?? ledger.thinkingLevel;
    if (modelChanged || patch.thinkingLevel !== undefined || options?.defaultThinkingLevel !== undefined) {
      const resolved = await this.#coreEngine.resolveModel(modelId, modelChanged);
      const state = botThinkingState(resolved.model, level);
      if (patch.thinkingLevel !== undefined && !state.supportedThinkingLevels.includes(patch.thinkingLevel)) {
        return { status: "error", message: "当前模型不支持该思考深度" };
      }
      // A missing credential is not evidence that a saved preference is invalid.
      if (resolved.ready) level = state.thinkingLevel;
    }
    if (options?.actor === "bot" && Object.keys(patch).some(k => !["soul", "memory"].includes(k))) {
      return { status: "error", message: "只有用户可以调整授权" };
    }
    if (patch.decisionMode !== undefined && (!BotDecisionModeSchema.safeParse(patch.decisionMode).success || patch.expectedRevision === undefined)) {
      return { status: "error", message: "无效的决策授权或版本" };
    }
    if (patch.projectDirs?.some(d => d.trim() && !isAbsolute(d.trim()))) {
      return { status: "error", message: "管辖项目目录必须是绝对路径" };
    }
    const dirs = patch.projectDirs === undefined ? ledger.projectDirs ?? [] : normalizeProjectDirs(patch.projectDirs ?? []).map(d => resolve(d));
    const scopeChanged = JSON.stringify(dirs) !== JSON.stringify(ledger.projectDirs ?? []);
    // Older clients can change folders without displaying the delegation scope.
    // Never transfer a previous grant to those folders silently.
    const mode = patch.decisionMode ?? (dirs.length && !scopeChanged ? ledger.decisionMode : "manual");
    if (mode !== "manual" && !dirs.length) {
      return { status: "error", message: "托管前请先绑定项目仓库" };
    }
    await this.ensureHome();
    const currentFiles = await this.#readHomeFiles();
    const internal = await this.#loadInternalState();
    if (patch.memory !== undefined && options?.actor !== "owner" &&
        applyReaddGuard({ memory: patch.memory, forgotten: internal.forgotten }).strippedLines.length) {
      return { status: "error", message: "已移除的记忆处于防回写期，仅用户可在设置中恢复" };
    }
    let parsedTopics: BotMemoryTopicPatch[] | undefined;
    if (patch.memoryTopics !== undefined) {
      if (patch.memoryTopics.length > 32) {
        return { status: "error", message: "单次最多更新 32 个专题记忆" };
      }
      parsedTopics = [];
      for (const entry of patch.memoryTopics) {
        const parsed = BotMemoryTopicPatchSchema.safeParse(entry);
        if (!parsed.success) {
          return { status: "error", message: "无效的专题记忆名称或内容" };
        }
        parsedTopics.push(parsed.data);
      }
    }
    const previousDirs = ledger.projectDirs ?? [];
    let nextDirs: string[] | undefined;
    if (patch.projectDirs !== undefined) {
      const raw = patch.projectDirs ?? [];
      if (raw.length > 16 || raw.some(d => !d.trim() || d.length > 4096 || d.includes("\0") || !isAbsolute(d.trim()))) {
        return { status: "error", message: "负责目录须为最多 16 个有效绝对路径" };
      }
      const dirs = [...new Set(normalizeProjectDirs(raw).map(d => resolve(d)))];
      // Use Host-native lexical identity, not a filesystem lookup: old Windows
      // ledgers can spell an offline UNC root as //server/share. Unix retains
      // literal backslashes and case-sensitive names.
      const pathKey = (dir: string) => sep === "\\" && isAbsolute(dir) ? resolve(dir).toLowerCase() : dir;
      if (new Set(dirs.map(pathKey)).size !== dirs.length) {
        return { status: "error", message: "负责目录重复" };
      }
      // Revisioned edits can come from a stale workspace listing. Check only additions:
      // an offline volume already in the list must not prevent unrelated edits/removal.
      if (patch.expectedRevision !== undefined) {
        const previous = new Set(previousDirs.filter(isAbsolute).map(pathKey));
        const retained = dirs.filter(d => previous.has(pathKey(d)));
        const known = new Set<string>();
        for (const dir of dirs) {
          if (previous.has(pathKey(dir))) continue;
          try {
            if (!(await stat(dir)).isDirectory()) throw new Error("not a directory");
            await access(dir, constants.R_OK | constants.X_OK);
          } catch {
            return { status: "error", message: `负责目录不存在或不可读: ${dir}` };
          }
          const key = pathKey(this.#canonicalPrimaryPath(dir));
          // Don't probe an offline share for a local target. A junction into
          // the share still has a UNC realpath and takes the full alias check.
          const duplicate = retained.some(d => {
            if (sep === "\\" && d.startsWith("\\\\") && !key.startsWith("\\\\")) return false;
            return pathKey(this.#canonicalPrimaryPath(d)) === key;
          });
          if (duplicate || known.has(key)) return { status: "error", message: `已是负责目录: ${dir}` };
          known.add(key);
        }
      }
      if (dirs.length !== previousDirs.length || dirs.some((d, i) => pathKey(d) !== pathKey(previousDirs[i]!))) nextDirs = dirs;
    }
    const changes: Partial<PersistedBotLedger> = {};
    const boundaryChanged = mode !== ledger.decisionMode || !!nextDirs ||
      (patch.enabled !== undefined && patch.enabled !== ledger.enabled) ||
      (patch.worktreeRoot !== undefined && (patch.worktreeRoot?.trim() || null) !== ledger.worktreeRoot);
    let changed = boundaryChanged;
    if (boundaryChanged) {
      changes.decisionEpoch = randomUUID();
      changes.decisionMode = mode;
    }
    let internalChanged = false;

    if (patch.enabled !== undefined && patch.enabled !== ledger.enabled) {
      changes.enabled = patch.enabled;
      changes.runtimeId = patch.enabled ? this.runtimeId : null;
      changes.sessionId = patch.enabled ? this.runtimeId : null;
      changed = true;
    }
    if (
      patch.allowApprovalDelegation !== undefined &&
      patch.allowApprovalDelegation !== ledger.allowApprovalDelegation
    ) {
      changes.allowApprovalDelegation = patch.allowApprovalDelegation;
      changed = true;
    }
    if (patch.autoTidyUp !== undefined && patch.autoTidyUp !== ledger.autoTidyUp) {
      changes.autoTidyUp = patch.autoTidyUp;
      changed = true;
    }
    if (patch.lookAroundEnabled !== undefined && patch.lookAroundEnabled !== ledger.lookAroundEnabled) {
      changes.lookAroundEnabled = patch.lookAroundEnabled;
      changed = true;
    }
    if (
      patch.lookAroundIntervalMinutes !== undefined &&
      Number.isFinite(patch.lookAroundIntervalMinutes)
    ) {
      const clamped = Math.min(1440, Math.max(30, Math.round(patch.lookAroundIntervalMinutes)));
      if (clamped !== ledger.lookAroundIntervalMinutes) {
        changes.lookAroundIntervalMinutes = clamped;
        changed = true;
      }
    }
    if (patch.name !== undefined && patch.name.trim() && patch.name.trim() !== ledger.name) {
      changes.name = patch.name.trim().slice(0, 128);
      changed = true;
    }
    if (patch.avatarColor !== undefined) {
      const normalizedColor =
        patch.avatarColor && patch.avatarColor.trim() ? patch.avatarColor.trim().slice(0, 32) : null;
      if (normalizedColor !== (ledger.avatarColor ?? null)) {
        changes.avatarColor = normalizedColor;
        changed = true;
      }
    }
    if (patch.avatarId !== undefined) {
      const normalizedAvatar =
        patch.avatarId && patch.avatarId.trim() ? patch.avatarId.trim().slice(0, 32) : null;
      if (normalizedAvatar !== (ledger.avatarId ?? null)) {
        changes.avatarId = normalizedAvatar;
        changed = true;
      }
    }
    if (modelChanged) {
      ledger.modelId = modelId;
      await this.#coreEngine.probeModel(modelId);
      changed = true;
    }
    if (level !== undefined && (modelChanged || level !== ledger.thinkingLevel)) {
      ledger.thinkingLevel = level;
      await this.#coreEngine.setThinkingLevel(level);
      changed = true;
    }
    if (patch.worktreeRoot !== undefined) {
      const normalized =
        patch.worktreeRoot && patch.worktreeRoot.trim() ? patch.worktreeRoot.trim() : null;
      if (normalized !== ledger.worktreeRoot) {
        changes.worktreeRoot = normalized;
        changed = true;
      }
    }
    if (patch.soul !== undefined && patch.soul !== currentFiles.soul) {
      const truncatedUnchanged =
        currentFiles.soul.length > 32_768 && patch.soul === currentFiles.soul.slice(0, 32_768);
      if (!truncatedUnchanged) {
        await writeAtomicFile(this.#soulPath, patch.soul, 0o600);
        changed = true;
      }
    }
    if (patch.memory !== undefined && patch.memory !== currentFiles.memory) {
      const truncatedUnchanged =
        currentFiles.memory.length > 65_536 && patch.memory === currentFiles.memory.slice(0, 65_536);
      if (!truncatedUnchanged) {
        internal.forgotten = recordForgottenDiff(currentFiles.memory, patch.memory, internal.forgotten);
        // Owner settings edits clear matching 14-day tombstones using the same >= 0.8 similarity threshold as applyReaddGuard.
        if (options?.actor === "owner" && internal.forgotten.length) {
          const nextNorms = patch.memory
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter((l) => l.length > 0 && !l.startsWith("#"))
            .map(normalizeMemoryFact)
            .filter((n) => n.length >= 2);
          if (nextNorms.length > 0) {
            internal.forgotten = internal.forgotten.filter(
              (f) => !nextNorms.some((norm) => similarityScore(norm, f.norm) >= 0.8),
            );
          }
        }
        internalChanged = true;
        await writeAtomicFile(this.#memoryPath, patch.memory, 0o600);
        await this.#memoryHistory.append(options?.actor === "bot" ? "bot" : "owner", currentFiles.memory, patch.memory);
        changed = true;
      }
    }
    if (parsedTopics && parsedTopics.length > 0) {
      const memDir = join(this.#homeDir, "memory");
      for (const item of parsedTopics) {
        const slug = sanitizeTopicSlug(item.topic);
        const topicPath = join(memDir, `${slug}.md`);
        const existingRaw = await readFile(topicPath, "utf8").catch(() => null);
        if (item.content === null) {
          if (existingRaw !== null) {
            await rm(topicPath, { force: true });
            changed = true;
          }
          continue;
        }
        if (existingRaw !== null) {
          if (item.content === existingRaw) continue;
          if (existingRaw.length > 65_536 && item.content === existingRaw.slice(0, 65_536)) continue;
        }
        await writeAtomicFile(topicPath, item.content, 0o600);
        changed = true;
      }
    }

    if (permissions !== undefined) {
      // The host may have accepted another settings save while loading the home files.
      if (patch.expectedRevision !== ledger.revision) {
        return { status: "conflict", message: "Bot 配置已在其他端更新" };
      }
      const prior = ledger.codexWorkerPermissions;
      if (prior === undefined || Object.keys(prior).length !== Object.keys(permissions).length || Object.entries(permissions).some(([id, v]) => prior[id] !== v)) {
        changes.codexWorkerPermissions = { ...permissions };
        changed = true;
      }
    }
    if (!changed && !nextDirs) return { status: "unchanged" };
    if (nextDirs) changes.projectDirs = nextDirs;
    if (nextDirs || changes.enabled === false || changes.lookAroundEnabled === false) {
      this.#conversation++;
      if (ledger.suggestions) changes.suggestions = { seen: ledger.suggestions.seen };
    }
    if (nextDirs || changes.worktreeRoot !== undefined || changes.enabled === false ||
        (changes.decisionMode === "manual" && ledger.decisionMode !== "manual")) {
      for (const meta of Object.values(internal.itemMeta)) {
        if (meta.handoff) {
          delete meta.handoff;
          internalChanged = true;
        }
      }
    }
    if (internalChanged) await this.#saveInternalState(internal);
    // Metadata events can lag a scope edit. Stage the current identity/location
    // and removals together, so a failed rename changes neither in memory.
    if (boundaryChanged || changes.allowApprovalDelegation !== undefined) this.#authorizationEpoch++;
    const watches = ledger.items.filter(i => i.origin === "watched");
    if (nextDirs && watches.length && this.#callbacks) {
      const sessions = await this.#callbacks.listSessions();
      const updates = new Map(watches.map(i => [i, this.#currentWatch(i, sessions)]));
      await this.#commitLedger(ledger, changes, items => items.flatMap(i => updates.has(i) ? updates.get(i) ?? [] : i));
    } else {
      await this.#commitLedger(ledger, changes);
    }
    if (changes.enabled === false) this.#clearEdges();
    if (boundaryChanged && Object.keys(ledger.deliveries).length) {
      for (const item of ledger.items) {
        const d = ledger.deliveries[item.id];
        if (d && d.phase !== "stopped") {
          const upgrade = mode === "full" && d.mode === "smart" && !scopeChanged && !d.withdrawn &&
            patch.enabled !== false && (patch.worktreeRoot === undefined || patch.worktreeRoot === ledger.worktreeRoot);
          if (!upgrade) d.withdrawn = true;
          // Already in the ledger write queue; the scope commit below persists this change.
          await this.#pauseDelivery(null, item, d, upgrade ? `授权已变化，保留原成果，未自动沿用旧授权。` : "授权范围已变化，旧授权失效");
        }
      }
      await this.#commitLedger(ledger);
    }
    return { status: "applied" };
  }

  async resetSession(): Promise<{ status: HostBotResultStatus; snapshot: HostBotSnapshot }> {
    const ledger = await this.#loadLedger();
    this.#conversation++;
    this.#deliveredBaseline = null;
    if (ledger.suggestions) delete ledger.suggestions.pending;
    ledger.notices = [];
    if (this.#callbacks?.resetForemanSession) {
      await this.#callbacks.resetForemanSession(this.#botId);
    } else {
      await this.#coreEngine.resetSession();
    }
    ledger.runtimeId = ledger.enabled ? this.runtimeId : null;
    ledger.sessionId = ledger.enabled ? this.runtimeId : null;
    await this.#saveLedger(ledger);
    const snapshot = await this.read();
    this.#notify(snapshot);
    return { status: "applied", snapshot };
  }

  async dismissItem(input: {
    itemId?: string;
    clearCompleted?: boolean;
  }): Promise<{ status: HostBotResultStatus; snapshot: HostBotSnapshot }> {
    const ledger = await this.#loadLedger();
    const internal = await this.#loadInternalState();
    const removedIds = new Set<string>();
    for (const item of ledger.items) {
      if (this.#collabOwner(ledger, item)?.stopPending) continue;
      const shouldRemove = input.clearCompleted
        ? item.status === "completed" || item.status === "failed"
        : Boolean(input.itemId && item.id === input.itemId);
      // A stale group id alone does not imply a live owner or a separate worktree.
      const isolated = item.origin !== "watched" && (this.#collabOwner(ledger, item) || !item.cwd || item.cwd !== item.repoPath);
      if (shouldRemove && !isolated && !this.#delivery(ledger, item.id)) {
        if (item.origin !== "watched" && !(await this.#closeDispatchedRuntime(item, { archive: true }))) {
          continue;
        }
        this.#stopEdges(item, internal);
        delete ledger.deliveries[item.id];
        removedIds.add(item.id);
        this.#retireDispatchedItems(internal, [item]);
        this.#cancelAutoRelease(item.id);
        delete internal.itemMeta[item.id];
        if (item.status === "completed" || item.status === "failed") {
          await appendJournalEntry(this.#homeDir, { ...item, summary: null }).catch(() => false);
        }
      }
    }
    if (input.itemId) {
      internal.queuedDispatches = internal.queuedDispatches.filter((q) => {
        if (q.id === input.itemId && this.#inDispatchScope(ledger, q)) {
          removedIds.add(q.id);
          return false;
        }
        return true;
      });
    }
    // Journal I/O may have overlapped a watch or scope commit. Remove by identity
    // from the current list instead of restoring a pre-await copy.
    ledger.items = ledger.items.filter(item => !removedIds.has(item.id));
    if (!removedIds.size) {
      return { status: "unchanged", snapshot: await this.read() };
    }
    await this.#saveInternalState(internal);
    await this.#saveLedger(ledger);
    await this.#advanceDependentDispatches(ledger);
    const snapshot = await this.read();
    this.#notify(snapshot);
    return { status: "applied", snapshot };
  }

  async open(input: { prompt?: string } = {}): Promise<{
    status: HostBotResultStatus;
    message?: string;
    activated?: HostBotActivatedTarget;
    snapshot: HostBotSnapshot;
  }> {
    const ledger = await this.#loadLedger();
    if (!ledger.enabled) {
      return { status: "error", message: "Bot 当前已停用", snapshot: await this.read() };
    }
    await this.ensureHome();
    if (ledger.runtimeId !== this.runtimeId || ledger.sessionId !== this.runtimeId) {
      ledger.runtimeId = this.runtimeId;
      ledger.sessionId = this.runtimeId;
      await this.#saveLedger(ledger);
    }

    const rawPrompt = input.prompt?.trim() ? input.prompt.trim() : undefined;
    const cb = this.#callbacks;
    if (cb?.ensureForemanOnline) {
      await cb.ensureForemanOnline(this.#botId);
      if (rawPrompt) {
        await cb.submitForemanPrompt?.(this.#botId, rawPrompt, { directOwner: true });
      }
    } else {
      await this.#coreEngine.probeModel().catch(() => null);
      if (rawPrompt) {
        const expandedPrompt = await this.expandSkillPrompt(rawPrompt);
        await this.#coreEngine.setThinkingLevel(ledger.thinkingLevel ?? "medium");
        await this.promptFromOwner(rawPrompt, expandedPrompt);
        await this.#reconcileBotDiskAfterTurn(ledger);
      }
    }

    const activated: HostBotActivatedTarget = {
      sessionId: this.runtimeId,
      runtimeId: this.runtimeId,
    };
    const snapshot = await this.read();
    this.#notify(snapshot);
    return { status: "applied", activated, snapshot };
  }

  // A previously queued/linked path or a symlink must not extend an owner's preset
  // beyond the current project. A sibling worktree must actually belong to this repo.
  async #checkWorkerPermissionScope(ledger: PersistedBotLedger, repoPath: string, cwd: string): Promise<void> {
    const dirs = ledger.projectDirs ?? [];
    const repo = await realpath(repoPath);
    const target = await realpath(cwd);
    const inside = (path: string, root: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
    const bound = (path: string) => dirs.some(dir => inside(path, this.#canonicalPrimaryPath(dir)));
    if (!isAbsolute(repoPath) || !isAbsolute(cwd) || (dirs.length && !bound(repo))
      || this.#isInsideBotHome(repo) || this.#isInsideBotHome(target)) {
      throw new BotError("Codex 子会话目录不在当前项目范围内");
    }
    if (target === repo || bound(target)) return;
    const worktrees = this.#canonicalPrimaryPath(ledger.worktreeRoot || join(dirname(repoPath), "worktrees"));
    const common = async (dir: string) => realpath((await execFileAsync("git", ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"], { timeout: 2_000 })).stdout.trim());
    if (!inside(target, worktrees) || await common(repo) !== await common(target)) {
      throw new BotError("Codex 子会话工作树不属于当前项目");
    }
  }

  async #takeOver(ledger: PersistedBotLedger, id: string, conversation: number, turnEpoch: string): Promise<string> {
    const internal = await this.#loadInternalState();
    const item = ledger.items.find(i => i.id === id);
    const meta = internal.itemMeta[id];
    const prior = ledger.deliveries[id];
    const saved = prior ?? meta?.handoff;
    const receipt = ledger.settledRecords?.find(r => r.id === id);
    if (receipt?.delivery || receipt?.finding) return receipt.summary;
    const denied = "未改动：无法核实独立工作树、原始需求或本轮有效交卷，已保留现场。";
    const current = () => turnEpoch === ledger.decisionEpoch && conversation === this.#conversation && !this.#pendingIntent.size;
    if (!current() || !item || !this.#callbacks || !ledger.enabled || item.origin === "watched" ||
        !this.#canManageItem(ledger, item) || !ledger.projectDirs?.includes(item.repoPath)) return denied;
    if (!validContract(saved?.contract) || saved.contract.requirement !== saved.requirement || saved.contract.scope !== "implement") return denied;
    // A retry never consumes a major-decision confirmation or renews a revoked grant.
    if (prior && prior.epoch === ledger.decisionEpoch && prior.phase === "blocked") {
      if (prior.withdrawn || prior.confirmation || !prior.submitted || !item.pendingAction?.requestId.startsWith("delivery-") ||
          prior.pair?.waiting && !prior.pair.review) return item.pendingPrompt || denied;
      prior.phase = "submitted";
      item.pendingAction = null;
      item.pendingPrompt = null;
      item.status = "running";
      await this.#startDelivery(ledger, item, prior, undefined, true);
      return item.pendingPrompt ?? ledger.settledRecords?.find(r => r.id === id)?.summary ?? item.activitySummary ?? denied;
    }
    if (!prior && item.status === "completed" && meta?.handoff && !saved.submitted) {
      // Older receipts had no commit pin. Current Git facts can inform the
      // owner, but must never retroactively attest to what the worker submitted.
      if (saved.cwd !== item.cwd || saved.repo !== item.repoPath || saved.branch !== item.branch) return denied;
      try {
        const { detail } = await inspectRetainedWorkspace(saved);
        return `${detail}。缺少交卷时的提交凭据，已保留，未合入。`;
      } catch { return denied; }
    }
    if (ledger.decisionMode !== "full") return meta?.result ?? "没有主分支写入授权，保留原任务和工作树。";
    const submitted = saved.submitted;
    const completed = !prior && item.status === "completed" && meta?.reportedOutcome === "succeeded" && !!submitted && submitted !== saved.start;
    if (!meta?.taskPrompt || !saved.requirement || !meta.workerToken || meta.approval ||
        (!completed && (!item.runtimeId || !item.sessionId)) ||
        item.cwd !== saved.cwd || item.repoPath !== saved.repo || item.branch !== saved.branch ||
        receipt || meta.activeQuestion || (meta.reportedOutcome && !completed) ||
        ledger.items.some(i => i !== item && i.cwd === item.cwd && i.id !== prior?.pair?.reviewerId) ||
        internal.queuedDispatches.some(q => q.afterIds.includes(id) || q.inheritCwd === item.cwd)) return denied;
    // Never lift an explicit stop, replay a publishing intent, or replace
    // an already-current decision by retrying a conversational command.
    const inFlight = !submitted && this.#callbacks.runtimeStatus(item.runtimeId, item.sessionId) === "running";
    if (prior ? prior.withdrawn || prior.candidate || prior.epoch === ledger.decisionEpoch || prior.phase !== "blocked" ||
        !item.pendingAction?.requestId.startsWith("delivery-") || (!prior.submitted && !inFlight) || (prior.pair?.waiting && !prior.pair.review)
      : item.pipelineGroupId || item.pendingAction || !saved.manualTree || (!completed && (item.status !== "running" || !inFlight))) return denied;
    const epoch = ledger.decisionEpoch;
    const head = await assertWorkspace(saved).catch(() => null);
    if (!current() || !head || (submitted && head !== submitted) ||
        (inFlight && this.#callbacks.runtimeStatus(item.runtimeId, item.sessionId) !== "running") || epoch !== ledger.decisionEpoch || this.#disposed ||
        !ledger.items.includes(item) || ledger.deliveries[id] !== prior || meta !== internal.itemMeta[id] ||
        (prior ? prior.phase !== "blocked" || prior.withdrawn : item.status !== (completed ? "completed" : "running") || meta.handoff !== saved || item.pendingAction)) return denied;
    const d: Delivery = { ...saved, mode: "full", epoch, phase: submitted ? "submitted" : "working",
      round: prior?.round ?? 1, log: [...(prior?.log ?? []), "用户要求继续核对原任务"] };
    delete d.confirmation;
    this.#cancelAutoRelease(id);
    ledger.deliveries[id] = d;
    delete meta.handoff;
    delete meta.reportedOutcome;
    delete meta.result;
    delete meta.autoReleaseAt;
    item.pendingAction = null;
    item.pendingPrompt = null;
    item.status = "running";
    item.activitySummary = "继续核对原任务与实际变更";
    await this.#checkpoint(ledger);
    await this.#saveInternalState(internal);
    if (d.submitted) await this.#startDelivery(ledger, item, d, undefined, true);
    return item.pendingPrompt ?? ledger.settledRecords?.find(r => r.id === id)?.summary ?? item.activitySummary;
  }

  // A write/review group owns ONE grant, workspace, round counter and receipt.
  // Its second, read-only session can submit advice, never a publish decision.
  #delivery(ledger: PersistedBotLedger, id: string) {
    return ledger.deliveries[id] ?? Object.values(ledger.deliveries).find(d => d.pair?.reviewerId === id);
  }

  #pair(ledger: PersistedBotLedger, d: Delivery) {
    const record = ledger.collabGroups?.find(r => r.group.groupId === d.pair?.id);
    const writer = record?.group.nodes.find(n => n.role === "implementer");
    const reviewer = record?.group.nodes.find(n => n.role === "reviewer");
    if (!record || !writer || !reviewer || record.group.status !== "running" || writer.itemId !== d.pair?.id ||
        (reviewer.itemId ?? undefined) !== d.pair.reviewerId) throw new BotError("协作归属已变化");
    return { record, writer, reviewer };
  }

  async #requestPeerReview(ledger: PersistedBotLedger, internal: PersistedBotInternalState, item: BotDispatchItem,
    d: Delivery, guard: () => void) {
    const pair = d.pair!;
    const { record, writer, reviewer } = this.#pair(ledger, d);
    requireReadOnlyAgent(reviewer.agentKind);
    if (await assertWorkspace(d) !== d.submitted) throw new BotError("写审交接时提交已变化");
    if (d.returnedTree === await submissionTree(d)) throw new BotError("退回后没有新进展，不重复审查");
    guard();
    const prompt = `只读审查，不改动文件、分支或授权，不执行发布或清理。核对原始需求：${d.requirement}\n审查任务：${record.nodeMeta[reviewer.nodeId]?.prompt}\n检查 ${d.start}..${d.submitted} 的实际差异及测试，交卷必须附 --verdict approve 或 --verdict request_changes，并在摘要说明依据。`;
    writer.status = "completed";
    writer.activitySummary = "已提交 · 等待复核";
    reviewer.status = "running";
    reviewer.round = d.round;
    reviewer.activitySummary = "独立只读审查";
    item.activitySummary = `已交卷 · 第 ${d.round} 轮协作审查`;
    refreshEdgeActivity(record.group);
    if (!pair.reviewerId) {
      const peer = await this.#launchWorkerItem(ledger, internal, {
        id: `${item.id}-review`, title: reviewer.title, agentKind: reviewer.agentKind, prompt,
        ...nodeConfiguration(record, reviewer),
        repoPath: d.repo, inheritCwd: d.cwd, branch: d.branch,
        keepOpen: true, noEnvelope: false, readOnly: true, reviewFor: d,
      });
      peer.pipelineGroupId = item.id;
      peer.round = d.round;
      pair.reviewerId = reviewer.itemId = peer.id;
      reviewer.cwd = peer.cwd;
      reviewer.branch = peer.branch;
      if (internal.itemMeta[peer.id]?.binding?.blocked) reviewer.status = "needs_you";
    } else {
      const peer = ledger.items.find(i => i.id === pair.reviewerId);
      if (!peer?.runtimeId || !peer.sessionId || peer.agentKind !== reviewer.agentKind || !this.#callbacks || this.#callbacks.runtimeStatus(peer.runtimeId, peer.sessionId) !== "idle") {
        throw new BotError("无法安全复用审查会话");
      }
      const workerToken = randomBytes(24).toString("hex");
      const promptCommandId = peer.agentKind === "claude" ? `bot:${randomBytes(16).toString("hex")}` : undefined;
      internal.itemMeta[peer.id] = { ...workerGuard(internal.itemMeta[peer.id]), workerToken, taskPrompt: prompt, keepOpen: true,
        previousTurns: previousWorkerTurns(internal.itemMeta[peer.id]),
        ...(promptCommandId ? { claudePrompt: { commandId: promptCommandId } } : {}) };
      peer.status = "running";
      peer.round = d.round;
      peer.summary = null;
      await this.#saveInternalState(internal);
      guard();
      pair.waiting = true;
      d.phase = "working";
      if (!await this.#callbacks.sendPrompt({ runtimeId: peer.runtimeId, sessionId: peer.sessionId, agentKind: peer.agentKind,
        ...workerGuard(internal.itemMeta[peer.id]), expectedCwd: d.cwd, ...(promptCommandId ? { promptCommandId } : {}),
        text: renderWorkerDispatchPrompt({ itemId: peer.id, binPath: this.#binPath, targetCwd: d.cwd, workerToken, prompt }) })) {
        throw new BotError("无法送达复审任务");
      }
    }
    await this.#saveInternalState(internal);
    this.#checkGrant(ledger, item.repoPath, d);
    if (d.phase === "reviewing") {
      pair.waiting = true;
      d.phase = "working";
    }
    await this.#checkpoint(ledger);
  }

  #checkGrant(ledger: PersistedBotLedger, repo: string, grant: Grant, phase: "idle-queue" | "active" = "active") {
    if ((phase === "active" && this.#pendingIntent.size) || !validContract(grant.contract) || grant.contract.requirement !== grant.requirement ||
        grant.withdrawn || this.#disposed || !this.#callbacks || !ledger.enabled || ledger.decisionMode === "manual" ||
        ledger.decisionEpoch !== grant.epoch || ledger.decisionMode !== grant.mode ||
        !ledger.projectDirs?.includes(repo) || !grant.requirement?.trim()) {
      throw new BotError("托管未授权或已撤回");
    }
  }

  async #checkpoint(ledger: PersistedBotLedger) {
    ledger.revision++;
    await this.#saveLedger(ledger);
    this.#notify(await this.read());
  }

  async #pauseDelivery(ledger: PersistedBotLedger | null, item: BotDispatchItem, d: Delivery, reason: string, confirmation?: string) {
    d.phase = "blocked";
    delete d.confirmation;
    if (confirmation) d.confirmation = confirmation;
    d.log = [...d.log, reason.slice(0, 256)].slice(-12);
    item.status = "needs_you";
    item.updatedAt = Date.now();
    item.pendingPrompt = reason.slice(0, 512);
    item.activitySummary = "已暂停 · 已保留现场";
    item.pendingAction = {
      requestId: `delivery-${randomUUID()}`, kind: "confirm", title: item.title, prompt: item.pendingPrompt,
      options: [{ id: "reject", label: "停止", tone: "danger" }], createdAt: item.updatedAt,
    };
    if (ledger) await this.#publish(ledger, "blocked", d.pair?.id ?? item.id, item.pendingAction.requestId,
      `「${item.title}」已暂停，保留现场。${item.pendingPrompt}`);
  }

  readonly #choosing = new Set<string>();

  async #answerQuestion(ledger: PersistedBotLedger, internal: PersistedBotInternalState, item: BotDispatchItem, d: Delivery,
    ownerReply?: string) {
    const cb = this.#callbacks;
    const meta = internal.itemMeta[item.id];
    const ask = meta?.activeQuestion;
    const request = item.pendingAction;
    const { runtimeId, sessionId, agentKind } = item;
    if (!cb || !runtimeId || !sessionId || !meta?.taskPrompt || !ask || !request?.requestId.startsWith("ask-") ||
        this.#choosing.has(request.requestId)) return false;
    const choice = ask.choice;
    if (!ownerReply && (choice === undefined || !ask.options || request.kind !== "select" || (d.choices ?? 0) >= 3)) return false;
    const live = () => this.#callbacks === cb && this.#canManageItem(ledger, item) && internal.itemMeta[item.id] === meta &&
      item.runtimeId === runtimeId && item.sessionId === sessionId && item.cwd === d.cwd && !meta.approval &&
      (d.pair?.reviewerId === item.id) === Boolean(d.pair?.waiting) && d.phase === "working" &&
      this.#delivery(ledger, item.id) === d && cb.runtimeStatus(runtimeId, sessionId) === "idle";
    const valid = () => live() && item.pendingAction === request && meta.activeQuestion === ask;
    this.#choosing.add(request.requestId);
    try {
      this.#checkGrant(ledger, item.repoPath, d);
      if (!valid()) return false;
      if (cb.listApprovals && (await cb.listApprovals({ runtimeId, sessionId })).length) return false;
      this.#checkGrant(ledger, item.repoPath, d);
      if (!valid()) return false;
      const text = ownerReply ? `用户答复（仅澄清原任务，不改变范围、权限或审批）：${ownerReply}`
        : `总管选择第 ${choice! + 1} 项，仅限本任务的局部实现，不授予操作权限。`;
      delete meta.activeQuestion;
      meta.previousTurns = previousWorkerTurns(meta);
      delete meta.turnId;
      item.pendingAction = null;
      item.pendingPrompt = null;
      item.status = "running";
      const promptCommandId = agentKind === "claude" ? `bot:${randomBytes(16).toString("hex")}` : undefined;
      if (promptCommandId) meta.claudePrompt = { commandId: promptCommandId };
      if (!ownerReply) d.choices = (d.choices ?? 0) + 1;
      item.activitySummary = ownerReply ? "用户已答复子会话" : text;
      d.log.push(item.activitySummary);
      await this.#saveInternalState(internal);
      await this.#checkpoint(ledger);
      this.#checkGrant(ledger, item.repoPath, d);
      if (!live() || item.pendingAction || !await cb.sendPrompt({ runtimeId, sessionId, agentKind, text,
        ...workerGuard(meta), expectedCwd: d.cwd, ...(promptCommandId ? { promptCommandId } : {}) })) {
        throw new BotError("答复未送达");
      }
      return true;
    } catch {
      if (!meta.activeQuestion && !item.pendingAction && d.phase === "working") {
        await this.#pauseDelivery(ledger, item, d, "无法确认总管答复已送达，请核对会话");
        await this.#checkpoint(ledger);
      }
      return false;
    } finally { this.#choosing.delete(request.requestId); }
  }

  async #startDelivery(ledger: PersistedBotLedger, item: BotDispatchItem, d: Delivery, confirmed?: string, retry = false) {
    if (d.phase !== "submitted" || !this.#callbacks || (!retry && (!d.submitted || (d.pair?.waiting && !d.pair.review)))) return;
    const cb = this.#callbacks;
    const status = () => cb.runtimeStatus(item.runtimeId, item.sessionId);
    const peer = ledger.items.find(i => i.id === d.pair?.reviewerId);
    const peerStatus = () => peer && cb.runtimeStatus(peer.runtimeId, peer.sessionId);
    if (!retry && (status() === "running" || peerStatus() === "running")) return; // Never close a worker from inside its own RPC.
    d.phase = "reviewing";
    const requestId = randomUUID();
    d.attempt = requestId;
    item.activitySummary = "总管正在审查实际变更并验证集成";
    const guard = () => {
      this.#checkGrant(ledger, item.repoPath, d);
      if (d.pair) {
        this.#pair(ledger, d);
        if (d.pair.id !== item.id || (d.pair.reviewerId && (!peer || peer.pipelineGroupId !== item.id || peer.pendingAction ||
          peer.origin === "watched" || peer.cwd !== d.cwd || peer.branch !== d.branch || peer.runtimeId === item.runtimeId ||
          (peerStatus() !== "idle" && !(retry && peerStatus() === "offline"))))) throw new BotError("协作审查会话状态不匹配");
      }
      if (d.attempt !== requestId || !["reviewing", "publishing"].includes(d.phase) || !ledger.items.includes(item) ||
          (item.pipelineGroupId ?? undefined) !== d.pair?.id || item.origin === "watched" || item.cwd !== d.cwd || item.branch !== d.branch ||
          realpathSync(item.repoPath) !== d.repo || item.pendingAction || status() !== "idle" && !(retry && status() === "offline")) {
        throw new BotError("任务所有权、工作目录或会话状态不匹配");
      }
    };
    await withRepository(d.repo, async () => {
      try {
        guard();
        const internal = await this.#loadInternalState();
        const meta = internal.itemMeta[item.id];
        if (!meta?.taskPrompt) throw new BotError("缺少原始任务");
        const checkApprovals = async () => {
          for (const member of peer ? [item, peer] : [item]) {
            const state = internal.itemMeta[member.id];
            if (!state || state.activeQuestion || state.approval || (member.runtimeId && cb.listApprovals &&
                (await cb.listApprovals({ runtimeId: member.runtimeId, sessionId: member.sessionId })).length)) {
              throw new BotError("会话还有未处理的提问或权限请求，未继续集成");
            }
          }
          guard();
        };
        await checkApprovals();
        if (!d.submitted) throw new BotError("没有有效交卷，不能代替工人提交或验收");
        await this.#checkpoint(ledger);
        guard();
        if (d.pair && d.submitted !== d.start && !d.pair.review) {
          if (d.pair.waiting) throw new BotError("缺少绑定交卷的审查结果");
          await this.#requestPeerReview(ledger, internal, item, d, guard);
          return;
        }
        let c = d.candidate;
        let finding: BotSettledRecord["finding"];
        let conclusion = "";
        // A durable publishing intent is not a receipt. A retry after interruption
        // can only finish an exact, independently revalidated published commit.
        if (!c || !await alreadyPublished(d, c)) {
          delete d.candidate;
          const successors = () => internal.queuedDispatches.filter(q => !q.withdrawn && q.grant?.epoch === d.epoch &&
            validContract(q.grant.contract) && q.grant.contract.requirement === q.grant.requirement && !q.grant.withdrawn && q.afterIds.includes(item.id));
          const planned = successors();
          const evaluated = await evaluateDelivery(d, meta.taskPrompt, this.#modelResolver, ledger.modelId ?? null,
            guard, planned.map(q => q.title));
          await Promise.all(this.#pendingIntent);
          guard();
          if (planned.map(q => q.id).join() !== successors().map(q => q.id).join()) throw new BotError("后续安排已变化，请重新核验");
          if (confirmed && confirmed !== evaluated.binding) throw new BotError("确认后目标、基线或提交已变动，请重新核验");
          if (evaluated.next !== undefined) {
            if (evaluated.major && !confirmed && d.round < 3) {
              await this.#pauseDelivery(ledger, item, d, `下一步涉及超出当前授权的重大变更，尚未继续：${evaluated.next}`, evaluated.binding);
              await this.#checkpoint(ledger);
              return;
            }
            throw new Rework(evaluated.next);
          }
          if (evaluated.finding !== undefined) {
            finding = evaluated.finding;
            conclusion = evaluated.summary;
          } else {
            c = evaluated.candidate;
            if (!c) throw new BotError("缺少核验候选");
            if (evaluated.confirmation && evaluated.confirmation !== confirmed) {
              await this.#pauseDelivery(ledger, item, d, `变更涉及超出当前授权的重大取舍，未合入：${c.review}`, evaluated.confirmation);
              await this.#checkpoint(ledger);
              return;
            }
            d.phase = "publishing";
            d.candidate = c;
            item.activitySummary = `独立核验通过 · 正在集成本地 main@${c.base.slice(0, 10)}`;
            await this.#checkpoint(ledger);
            await checkApprovals();
            await publish(d, c, guard);
          }
        }
        if (c) await verifyPublished(d, c);
        guard();
        if (ledger.settledRecords?.some(r => r.id === item.id)) throw new BotError("任务已有结项记录");
        if (!c && !finding) throw new BotError("缺少交付证据");
        const review = d.pair?.review ? `写审 ${d.round} 轮 · ${d.pair.review.head.slice(0, 10)} 复核通过 · ${c?.review}` : c?.review;
        const proof = c ? { delivery: { target: c.target, head: c.head, base: c.base, commit: c.commit, checks: c.checks, review: review ?? c.review } } : { finding };
        const receipt: BotSettledRecord = {
          id: item.id, title: d.pair ? this.#pair(ledger, d).record.group.title : item.title, origin: "dispatched", settledAt: Date.now(), ...proof,
          summary: c ? `本地 ${basename(d.repo).slice(0, 80) || "项目"}/main@${c.commit.slice(0, 12)} 已合并、复验，未推送或部署。${c.summary}。手验：${c.steps}。`.slice(0, 512)
            : `调研结论（未改代码）：${conclusion}。依据：${finding?.source} @${d.start.slice(0, 10)}。`.slice(0, 512),
        };
        // Single atomic ledger change for removing the live item and recording
        // the verified outcome. Cleanup is best effort and never replayed.
        const members = peer ? [item, peer] : [item];
        ledger.items = ledger.items.filter(i => !members.includes(i));
        if (d.pair) ledger.collabGroups = (ledger.collabGroups ?? []).filter(r => r.group.groupId !== item.id);
        this.#stopEdges(item, internal);
        delete ledger.deliveries[item.id];
        ledger.settledRecords = [...(ledger.settledRecords ?? []), receipt].slice(-64);
        this.#retireDispatchedItems(internal, members);
        for (const member of members) delete internal.itemMeta[member.id];
        ledger.revision++;
        await this.#saveLedger(ledger);
        await this.#saveInternalState(internal);
        await appendJournalEntry(this.#homeDir, { ...item, status: "completed", summary: receipt.summary }).catch(() => false);
        try {
          const cleanupGuard = () => {
            this.#checkGrant(ledger, item.repoPath, d);
            if (ledger.items.some(i => i.cwd === d.cwd) || internal.queuedDispatches.some(q => q.inheritCwd === d.cwd) ||
              ledger.collabGroups?.some(r => r.group.nodes.some(n => n.cwd === d.cwd))) throw new BotError("工作树仍被引用");
          };
          cleanupGuard();
          const closed = await Promise.all(members.map(async m => m.runtimeId && cb.runtimeStatus(m.runtimeId, m.sessionId) === "idle" &&
            await cb.closeRuntime?.({ runtimeId: m.runtimeId, sessionId: m.sessionId, agentKind: m.agentKind, archive: true }) &&
            cb.runtimeStatus(m.runtimeId, m.sessionId) === "offline"));
          if (closed.every(Boolean) && !(await (cb.deliverySessions ?? cb.listSessions)()).some(s => {
            if (!s.cwd) return members.some(m => s.runtimeId === m.runtimeId || s.sessionId === m.sessionId);
            const path = this.#canonicalPrimaryPath(s.cwd);
            return path === d.cwd || path.startsWith(d.cwd + sep);
          })) {
            await removeOwnedWorkspace(d, c ?? { head: d.start, commit: d.start }, cleanupGuard);
            receipt.worktreeCleaned = true;
            ledger.revision++;
            await this.#saveLedger(ledger);
          }
        } catch { /* Never retry removal on a changed or locked tree. */ }
        const retained = receipt.worktreeCleaned ? "" : ` 工作树已保留：${d.branch}。`;
        await this.#publish(ledger, "result", item.id, c?.commit ?? d.start, `「${receipt.title}」${receipt.summary}${retained}`);
        await this.#advanceDependentDispatches(ledger);
        this.#notify(await this.read());
      } catch (err) {
        if (this.#disposed || d.attempt !== requestId || ledger.deliveries[item.id] !== d ||
          d.phase === "blocked" || d.phase === "stopped") return;
        let reason = err instanceof Error ? err.message : "交付未能完成";
        const limit = d.pair ? ledger.collabGroups?.find(r => r.group.groupId === item.id)?.group.maxRounds ?? 1 : 3;
        if (err instanceof Rework && d.round < Math.min(3, limit) && !d.candidate && item.runtimeId && item.sessionId) {
          try {
            guard();
            if (await assertWorkspace(d) !== d.submitted) throw new BotError("提交已变化");
            const tree = await submissionTree(d);
            if (tree === d.returnedTree && !d.awaitingSource) throw new BotError("无新进展");
            d.returnedTree = tree;
            d.awaitingSource = err.sourceOnly;
            const internal = await this.#loadInternalState();
            const workerToken = randomBytes(24).toString("hex");
            const meta = internal.itemMeta[item.id]!;
            meta.workerToken = workerToken;
            meta.previousTurns = previousWorkerTurns(meta);
            delete meta.turnId;
            delete meta.invalidReceipt;
            const promptCommandId = item.agentKind === "claude" ? `bot:${randomBytes(16).toString("hex")}` : undefined;
            if (promptCommandId) meta.claudePrompt = { commandId: promptCommandId };
            item.round = ++d.round;
            if (d.pair) {
              const { record, writer, reviewer } = this.#pair(ledger, d);
              record.group.currentRound = writer.round = d.round;
              writer.status = "running";
              reviewer.status = "queued";
              reviewer.verdict = null;
              reviewer.activitySummary = "等待修正后复审";
              delete d.pair.waiting;
              delete d.pair.review;
              refreshEdgeActivity(record.group);
            }
            item.activitySummary = `继续跟进 ${d.round}/${limit}：${reason}`.slice(0, 256);
            d.log.push(item.activitySummary);
            await this.#saveInternalState(internal);
            await this.#checkpoint(ledger);
            guard();
            d.phase = "working";
            delete d.submitted;
            delete d.report;
            const sent = await cb.sendPrompt({ runtimeId: item.runtimeId, sessionId: item.sessionId, agentKind: item.agentKind,
              ...workerGuard(internal.itemMeta[item.id]), expectedCwd: d.cwd, ...(promptCommandId ? { promptCommandId } : {}),
              text: renderWorkerDispatchPrompt({ itemId: item.id, binPath: this.#binPath, targetCwd: d.cwd, workerToken,
                prompt: `原始目标：${d.requirement}\n沿用当前成果，不重复已完成的步骤，只补足以下差距（第 ${d.round}/${limit} 轮）：${reason}\n${DELIVERY_RULES}` }) });
            if (!sent) throw new BotError("返工消息无法送达");
            await this.#checkpoint(ledger);
            return;
          } catch { reason = "无法安全退回修正，请检查会话与提交"; }
        }
        if (d.phase === "publishing") reason = `集成未确认，请核对本地 main 后复验：${reason}`;
        if (!["stopped", "blocked"].includes(d.phase) && d.attempt === requestId) {
          await this.#pauseDelivery(ledger, item, d, reason);
          await this.#checkpoint(ledger);
        }
      }
    });
  }

  #inDispatchScope(ledger: PersistedBotLedger, q: QueuedDispatchSpec): boolean {
    return this.#isPathWithinProjectScope(q.repoPath, ledger) && (!q.inheritCwd || this.#isPathWithinProjectScope(q.inheritCwd, ledger));
  }

  #validDispatchParent(ledger: PersistedBotLedger, internal: PersistedBotInternalState, repo: string, id: string): boolean {
    const items = ledger.items.filter(i => i.id === id);
    const queued = internal.queuedDispatches.filter(q => q.id === id);
    if (items.length + queued.length !== 1) return false;
    const [item] = items;
    if (!item) return queued[0]!.repoPath === repo && this.#inDispatchScope(ledger, queued[0]!);
    return item.origin !== "watched" && item.repoPath === repo && this.#canManageItem(ledger, item);
  }

  // A summary, a branch name and a nearby checkout are not proof of the reviewed tree.
  async #reviewSource(ledger: PersistedBotLedger, repo: string, link: DispatchLink) {
    const parents = ledger.items.filter(i => i.id === link.afterIds[0]);
    const [parent] = parents;
    if (link.afterIds.length !== 1 || parents.length !== 1 || !parent || parent.status !== "completed" ||
        parent.origin === "watched" || parent.worktreeCleaned || parent.repoPath !== repo || parent.pendingAction ||
        ledger.decisionMode !== "manual" || this.#delivery(ledger, parent.id) || !this.#canManageItem(ledger, parent)) {
      throw new BotError("无法核实唯一的原审查任务");
    }
    const saved = ledger.dispatchResults?.[parent.id];
    if (!saved || ledger.items.some(i => i !== parent && (i.status === "running" || i.status === "needs_you") &&
        ledger.dispatchLinks?.[i.id]?.dependencyKind !== "review" && this.#canonicalPrimaryPath(i.cwd) === saved.root)) {
      throw new BotError("没有可验证的独立交卷位置，不能派审");
    }
    const current = await this.#dispatchCheckout(parent);
    if (current.root !== saved.root || current.gitDir !== saved.gitDir || current.branch !== saved.branch ||
        current.head !== saved.head || (link.reviewHead && link.reviewHead !== current.head)) {
      throw new BotError("审查成果位置、分支或提交已变化");
    }
    return { parent, cwd: parent.cwd, head: current.head };
  }

  async #rememberDispatchResult(ledger: PersistedBotLedger, internal: PersistedBotInternalState,
    item: BotDispatchItem, meta: PersistedItemMeta, succeeded: boolean) {
    // Do not treat a later HEAD as the result of an earlier task. A failed probe
    // only prevents a future review; it never changes the delivery outcome.
    const result = succeeded && item.origin !== "watched" && ledger.decisionMode === "manual" &&
      ledger.dispatchLinks?.[item.id]?.dependencyKind !== "review" && existsSync(join(item.cwd, ".git"))
      ? await this.#dispatchCheckout(item).catch(() => null) : null;
    if (internal.itemMeta[item.id] !== meta || meta.reportedOutcome || !this.#canManageItem(ledger, item) ||
        !["running", "needs_you"].includes(item.status)) return false;
    if (result) (ledger.dispatchResults ??= {})[item.id] = result;
    else if (ledger.dispatchResults) delete ledger.dispatchResults[item.id];
    return true;
  }

  async #dispatchCheckout({ repoPath: repo, cwd, branch: expected }: BotDispatchItem) {
    const git = async (dir: string, ...args: string[]) => (await execFileAsync("git", ["-C", dir, ...args], { timeout: 3000 })).stdout.trim();
    const common = async (dir: string) => realpath(await git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir"));
    const [root, repoGit, treeGit, top, head, branch, changes] = await Promise.all([
      realpath(cwd), common(repo), common(cwd), git(cwd, "rev-parse", "--show-toplevel"), git(cwd, "rev-parse", "--verify", "HEAD"),
      git(cwd, "branch", "--show-current"), git(cwd, "--no-optional-locks", "status", "--porcelain"),
    ]);
    if (root !== await realpath(top) || repoGit !== treeGit || (expected && expected !== branch) || changes) {
      throw new BotError("审查成果位置或工作树状态已变化");
    }
    return { root, head, gitDir: treeGit, branch };
  }

  #launchSlots = 0;

  async #launchWorkerItem(
    ledger: PersistedBotLedger,
    internal: PersistedBotInternalState,
    spec: {
      id: string;
      grant?: Grant;
      contract?: TaskContract;
      conversation?: number;
      queue?: QueuedDispatchSpec;
      reviewFor?: Delivery;
      link?: DispatchLink;
      title: string;
      repoPath: string;
      branch: string | null;
      inheritCwd: string | null;
      agentKind: AgentKind;
      configuration?: SessionConfigurationValues;
      readOnly?: boolean;
      keepOpen: boolean;
      noEnvelope: boolean;
      prompt: string;
      collaboration?: { groupId: string; node: BotCollabNode; activity: string };
      upstreamSummaries?: readonly { id: string; title: string; summary: string | null }[];
    },
  ): Promise<BotDispatchItem> {
    const cb = this.#callbacks;
    if (!cb) throw new BotError("Service unavailable");
    const contract = spec.grant?.contract ?? spec.contract;
    const readOnly = spec.link?.dependencyKind === "review" || spec.readOnly || contract?.scope === "research";
    if (readOnly) requireReadOnlyAgent(spec.agentKind);
    const queue = spec.queue;
    const requireQueued = () => {
      if (queue && (!queue.launchStarted || queue.withdrawn || !internal.queuedDispatches.includes(queue))) throw new BotError("接力任务已撤回");
    };
    const available = cb.dispatchableAgents?.();
    if (available && !available.includes(spec.agentKind)) throw new BotError(`指定 Agent ${spec.agentKind} 不可用；可用：${available.join("、")}`);
    await this.ensureHome();

    // Deferred dependencies and collaboration retries can outlive their initial
    // scope check. Do not hold the ledger queue across re-entrant Host callbacks.
    await this.#ledgerTail;
    this.#requireProjectScope(ledger, spec.repoPath, spec.inheritCwd);
    const initialRoot = ledger.worktreeRoot;
    const epoch = ledger.decisionEpoch;
    const link = spec.link;
    const review = link?.dependencyKind === "review";
    if (review) {
      if (!isCodexKind(spec.agentKind) || spec.grant || spec.inheritCwd || spec.branch || spec.noEnvelope) {
        throw new BotError("只读审查配置无效，未派工");
      }
      const { parent, head, cwd } = await this.#reviewSource(ledger, spec.repoPath, link);
      link.reviewHead = head;
      spec = { ...spec, inheritCwd: cwd, branch: null,
        prompt: `独立只读审查任务 ${parent.id} 的原成果 ${head}（${cwd}）。不得改动文件、分支、审批或合入，交卷必须附 --verdict approve 或 --verdict request_changes。\n${spec.prompt}` };
    }
    const relation = () => link ? { dispatchLinks: { ...ledger.dispatchLinks, [spec.id]: link } } : {};
    let checkedWorktree = false;
    // Reserve space before awaiting git or starting a runtime. Concurrent
    // launches and watch events must not displace a pending decision. Archived
    // grants still protect their worktree paths but do not occupy live slots.
    if (ledger.items.length + this.#launchSlots >= MAX_ITEMS &&
        (spec.grant || this.#launchSlots || ledger.items.some(i => this.#delivery(ledger, i.id)))) {
      throw new BotError("工作台已满，请先处理在途任务");
    }
    this.#launchSlots++;
    try {
      let targetCwd = spec.inheritCwd ?? spec.repoPath;
      let delivery: Delivery | undefined;
      let handoff: PersistedItemMeta["handoff"];
      if (isCodexKind(spec.agentKind)) await this.#checkWorkerPermissionScope(ledger, spec.repoPath, spec.repoPath);
      while (queue && this.#pendingIntent.size) await Promise.all(this.#pendingIntent);
      requireQueued();
      this.#requireProjectScope(ledger, spec.repoPath, spec.inheritCwd);
      if (spec.grant) {
        this.#checkGrant(ledger, spec.repoPath, spec.grant);
        const workspace = await createWorkspace(spec.repoPath, ledger.worktreeRoot);
        while (queue && this.#pendingIntent.size) await Promise.all(this.#pendingIntent);
        requireQueued();
        this.#checkGrant(ledger, spec.repoPath, spec.grant);
        delivery = { ...workspace, ...spec.grant, phase: "working", round: 1, log: [] };
        targetCwd = workspace.cwd;
      } else if (!spec.inheritCwd && spec.branch) {
        const wtRoot = ledger.worktreeRoot || join(dirname(spec.repoPath), "worktrees");
        const branch = spec.branch;
        targetCwd = await ensureGitWorktree(spec.repoPath, wtRoot, branch, async cwd => {
          if (!validContract(contract) || spec.prompt.length > 4096 ||
              !spec.id.startsWith("item-") || spec.upstreamSummaries?.length || !ledger.projectDirs?.includes(spec.repoPath) ||
              ledger.decisionMode !== "manual") return;
          const ws = await captureManualWorkspace(spec.repoPath, cwd, branch).catch(() => null);
          if (ws) handoff = { ...ws, requirement: contract.requirement, contract };
        });
      }
      if (!spec.inheritCwd && (spec.branch || delivery)) {
        const wtRoot = ledger.worktreeRoot || join(dirname(spec.repoPath), "worktrees");
        // ensureGitWorktree can reuse an existing folder. A matching name alone
        // must not let an unrelated checkout inherit this project's authority.
        if (ledger.projectDirs?.length) {
          const gitDir = (cwd: string) => execFileAsync("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"],
            { timeout: 1_500 }).then(r => r.stdout.trim().split(/\r?\n/));
          const [[repoGit], [workerGit, top]] = await Promise.all([gitDir(spec.repoPath), gitDir(targetCwd)]);
          const physical = this.#canonicalPrimaryPath(targetCwd);
          if (!repoGit || !workerGit || !top || this.#canonicalPrimaryPath(repoGit) !== this.#canonicalPrimaryPath(workerGit) ||
              this.#canonicalPrimaryPath(top) !== physical || dirname(physical) !== this.#canonicalPrimaryPath(wtRoot)) {
            throw new BotError("工作树不属于当前项目");
          }
          checkedWorktree = true;
        }
        await this.#ledgerTail;
        this.#requireProjectScope(ledger, spec.repoPath);
        if (wtRoot !== (ledger.worktreeRoot || join(dirname(spec.repoPath), "worktrees"))) {
          throw new BotError("工作树目录已变更，请重试");
        }
      }
      if (link && !review && !spec.inheritCwd && existsSync(join(targetCwd, ".git")) && ledger.items.some(i => link.afterIds.includes(i.id) &&
          this.#canonicalPrimaryPath(i.cwd) === this.#canonicalPrimaryPath(targetCwd))) {
        throw new BotError("接力不能隐式复用上游分支，请指定独立分支");
      }
      if (spec.reviewFor) {
        this.#checkGrant(ledger, spec.repoPath, spec.reviewFor);
        if (spec.reviewFor.phase !== "reviewing" || targetCwd !== spec.reviewFor.cwd) throw new BotError("审查授权已失效");
      }
      if (Object.values(ledger.deliveries).some(other => resolve(targetCwd) === other.cwd && other !== spec.reviewFor)) throw new BotError("托管工作树不可复用");
      const workerToken = randomBytes(delivery || spec.reviewFor || handoff ? 24 : 6).toString("hex");
      const requirement = contract?.requirement;
      const deliveredPrompt = spec.noEnvelope
        ? spec.prompt
        : renderWorkerDispatchPrompt({
            itemId: spec.id,
            binPath: this.#binPath,
            targetCwd,
            workerToken,
            ...(spec.upstreamSummaries && spec.upstreamSummaries.length > 0
              ? { upstreamSummaries: spec.upstreamSummaries }
              : {}),
            prompt: contract
              ? `用户原话：${requirement}\n本阶段：${spec.prompt}\n${readOnly ? "只读任务：不得修改文件、提交或合并，只报告结论与仓库出处（相对路径:行号）。" : DELIVERY_RULES}`
              : readOnly ? `本任务只读，不修改文件或执行合并。\n${spec.prompt}` : spec.prompt,
          });

    let checkPermission: (() => void) | undefined;
    const requireCurrent = () => {
      checkPermission?.();
      requireQueued();
      if (spec.conversation !== undefined && spec.conversation !== this.#conversation) throw new BotError("派单轮次已过期");
      if (delivery || spec.reviewFor) this.#checkGrant(ledger, spec.repoPath, (delivery ?? spec.reviewFor)!, queue ? "idle-queue" : "active");
      if (link && (ledger.decisionEpoch !== epoch || (!spec.grant && link.afterIds.some(id => {
        const parent = ledger.items.find(i => i.id === id);
        return !parent || parent.status !== "completed" || !this.#validDispatchParent(ledger, internal, spec.repoPath, id) ||
          (review && parent.cwd !== spec.inheritCwd);
      })))) throw new BotError("前置任务或授权已变化，未派工");
      if (spec.collaboration && !ledger.collabGroups?.some(r => r.group.groupId === spec.collaboration!.groupId && !r.stopPending)) {
        throw new BotError("协作组已停止");
      }
      if (this.#disposed || this.#callbacks !== cb || !ledger.enabled) throw new BotError("Bot 已停用");
      this.#requireProjectScope(ledger, spec.repoPath, spec.inheritCwd);
      if (!spec.inheritCwd && spec.branch && (initialRoot !== ledger.worktreeRoot ||
          (ledger.projectDirs?.length && !checkedWorktree))) throw new BotError("工作树范围已变更，请重试");
    };
    // Start idle. Native startup may re-enter the Host or take seconds; a scope
    // commit must be able to finish during that time. Never send a task here.
    const before = (await cb.listSessions()).map(({ runtimeId, sessionId, agentKind }) => ({ runtimeId, sessionId, agentKind }));
    await this.#ledgerTail;
    requireCurrent();
    // Resolve at launch, not at enqueue time. Neither the foreman nor a persisted queue
    // entry is an authority for Codex worker permissions. Keep unrelated launch options.
    // Only Codex exposes a sandbox independent of approvals. DeepSeek's full preset
    // also selects `never`; Claude's bypass mode skips permission checks.
    let configuration: SessionConfigurationValues | undefined = spec.configuration ? workerSelection(spec.configuration) : undefined;
    const savedCodexPermissionIds: string[] = [];
    if (isCodexKind(spec.agentKind)) {
      const { model, thinking } = configuration ?? {};
      configuration = model === undefined && thinking === undefined ? undefined
        : { ...(model === undefined ? {} : { model }), ...(thinking === undefined ? {} : { thinking }) };
      const stored = ledger.codexWorkerPermissions;
      const preset: Record<string, string> = stored ?? DEFAULT_CODEX_WORKER_PERMISSIONS;
      if (!validCodexWorkerPermissions(preset, true)) throw new BotError("Codex 子会话权限预设已失效，请重新选择");
      const permissions: Record<string, string> = {};
      for (const [id, value] of Object.entries(preset)) {
        if (readOnly && id === "sandbox") continue;
        if (value === SAVED_CODEX_PERMISSION) savedCodexPermissionIds.push(id);
        else permissions[id] = value;
      }
      if (readOnly) permissions.sandbox = "readOnly";
      if (Object.keys(permissions).length) configuration = { ...configuration, permissions };
      const dirs = ledger.projectDirs;
      const root = ledger.worktreeRoot;
      const resolvedCwd = await realpath(targetCwd);
      checkPermission = () => {
        if (this.#disposed || ledger.codexWorkerPermissions !== stored || dirs !== ledger.projectDirs
          || root !== ledger.worktreeRoot || realpathSync(targetCwd) !== resolvedCwd) {
          throw new BotError("Bot 权限或项目范围已变更，请重新派发");
        }
      };
      await this.#checkWorkerPermissionScope(ledger, spec.repoPath, targetCwd);
      requireCurrent();
    }
    const promptCommandId = spec.agentKind === "claude" && deliveredPrompt ? `bot:${randomBytes(16).toString("hex")}` : undefined;
    while (queue && this.#pendingIntent.size) await Promise.all(this.#pendingIntent);
    requireCurrent();
    const activated = await cb.activateSession({
      ...(promptCommandId ? { promptCommandId } : {}),
      target: { type: "new", agentKind: spec.agentKind, cwd: targetCwd },
      purpose: "worker",
      requireCurrent,
      ...(configuration ? { configuration } : {}),
      ...(savedCodexPermissionIds.length ? { savedCodexPermissionIds } : {}),
    }).catch(async error => {
      if (error instanceof BotWorkerStartupError) {
        const now = Date.now();
        const failed: BotDispatchItem = {
          id: spec.id, title: spec.title, repoPath: spec.repoPath, cwd: targetCwd,
          branch: null, agentKind: spec.agentKind, sessionId: error.sessionId, runtimeId: error.runtimeId,
          status: "failed", summary: error.message, pendingPrompt: null, createdAt: now, updatedAt: now,
        };
        await this.#queueLedgerWrite(() => this.#commitLedger(ledger, relation(), items => [failed, ...items].slice(0, MAX_ITEMS)));
      }
      throw error;
    });
    const { agentKind, runtimeId, sessionId } = activated;
    if (!sessionId || !runtimeId || isBotRuntimeId(runtimeId) || isBotRuntimeId(sessionId) ||
        agentKind !== spec.agentKind || [...before, ...ledger.items].some(i => i.runtimeId === runtimeId ||
          (i.agentKind === agentKind && i.sessionId === sessionId))) {
      // No proof of ownership: do not contact, stop or close this session.
      throw new BotError("无法确认新工人会话身份");
    }
    const now = Date.now();
    const collab = spec.collaboration;
    const originalNode = collab && { ...collab.node };
    const item: BotDispatchItem = {
      id: spec.id, title: spec.title, repoPath: spec.repoPath, cwd: targetCwd,
      branch: delivery?.branch ?? spec.branch, agentKind, sessionId, runtimeId, status: "running",
      ...(activated.workerPermissionNotice ? { activitySummary: activated.workerPermissionNotice } : {}),
      summary: null, pendingPrompt: null, createdAt: now, updatedAt: now,
      ...(collab ? { pipelineGroupId: collab.groupId, round: collab.node.round } : {}),
      ...(spec.reviewFor?.pair ? { pipelineGroupId: spec.reviewFor.pair.id } : {}),
    };
    const blocked = activated.binding?.blocked;
    if (blocked) {
      item.status = "needs_you";
      item.pendingPrompt = blocked.slice(0, 512);
      item.activitySummary = "等待原生配置确认，未发送首句";
    }
    recordActivity(item, blocked ? "配置受阻" : "已派发");
    if (activated.localWait && agentKind === "claude") {
      item.status = "needs_you";
      item.pendingPrompt = CLAUDE_LOCAL_WAIT;
    }
    let registered = false;
    try {
      if (configuration && workerSelection(configuration) && !activated.binding) throw new BotError("工人未确认指定模型或思考档，首句未发送");
      if (review) await this.#reviewSource(ledger, spec.repoPath, link);
      const send = () => {
        requireCurrent();
        if (!this.#canManageItem(ledger, item) || internal.itemMeta[item.id]?.workerToken !== workerToken ||
            item.runtimeId !== runtimeId || item.sessionId !== sessionId || item.status === "failed" ||
            (delivery && (ledger.deliveries[item.id] !== delivery || delivery.phase !== "working"))) {
          throw new BotError("工人身份、权限或状态已变更");
        }
        // Box the promise: do not await the Host while holding the ledger lane.
        return { sent: blocked ? undefined : cb.sendPrompt({ ...(activated.binding ? { binding: activated.binding } : {}), runtimeId, agentKind, sessionId, expectedCwd: targetCwd, text: deliveredPrompt, ...(promptCommandId ? { promptCommandId } : {}) }) };
      };
      while (queue && this.#pendingIntent.size) await Promise.all(this.#pendingIntent);
      const { result, droppedToClose } = await this.#queueLedgerWrite(async () => {
        requireCurrent();
        if (ledger.items.some(i => i.id === item.id)) throw new BotError("任务已登记");
        const dropped = ledger.items.slice(MAX_ITEMS - 1);
        internal.itemMeta[item.id] = {
          ...(activated.binding ? { binding: activated.binding } : {}),
          workerToken, taskPrompt: spec.prompt.slice(0, 4096),
          ...(contract && !delivery ? { contract } : {}),
          ...(handoff ? { handoff } : {}),
          ...(promptCommandId ? { claudePrompt: { commandId: promptCommandId, localWait: !!activated.localWait } } : {}),
          ...(spec.keepOpen ? { keepOpen: true } : {}),
          ...(blocked ? { pendingWorkerPrompt: deliveredPrompt } : spec.prompt.trim() ? { awaitingTurnStart: true } : {}),
        };
        // Keep the queue claim visible to withdrawal through the first prompt.
        // The cascade retires it; recovery checks the registered item first.
        try {
          await this.#saveInternalState(internal);
          requireCurrent();
          if (delivery) {
            ledger.deliveries[item.id] = delivery;
            if (!blocked) item.activitySummary = readOnly ? "正在只读核查" : "在隔离工作树中处理，尚未集成";
          }
          if (collab) Object.assign(collab.node, { status: blocked ? "needs_you" : "running", itemId: item.id, cwd: item.cwd,
            branch: item.branch, activitySummary: blocked ? item.activitySummary : collab.activity, updatedAt: now });
          await this.#commitLedger(ledger, relation(), items => [item, ...items].slice(0, MAX_ITEMS));
          registered = true;
        } catch (err) {
          if (delivery) delete ledger.deliveries[item.id];
          if (collab) Object.assign(collab.node, originalNode);
          delete internal.itemMeta[item.id];
          await this.#saveInternalState(internal);
          throw err;
        }
        const droppedToClose: BotDispatchItem[] = [];
        if (dropped.length) {
          const alreadyOffline = dropped.filter(old =>
            old.origin === "watched" || (!old.runtimeId && !old.sessionId) || cb.runtimeStatus(old.runtimeId, old.sessionId) === "offline",
          );
          this.#retireDispatchedItems(internal, alreadyOffline);
          for (const old of dropped) {
            this.#stopEdges(old, internal);
            this.#cancelAutoRelease(old.id);
            delete internal.itemMeta[old.id];
            if (old.origin !== "watched" && (old.runtimeId || old.sessionId)) {
              droppedToClose.push({ ...old });
            }
          }
          await this.#saveInternalState(internal);
        }
        return { result: queue && this.#pendingIntent.size ? undefined : send(), droppedToClose };
      });
      // A turn can enter during registration. It needs the ledger lane itself:
      // release it, wait, then re-check and hand off atomically, never re-launch.
      let pending = result;
      while (!pending) {
        await Promise.all(this.#pendingIntent);
        pending = await this.#queueLedgerWrite(async () => this.#pendingIntent.size ? undefined : send());
      }
      for (const old of droppedToClose) {
        if (await this.#closeDispatchedRuntime(old, { archive: true })) {
          await this.#queueLedgerWrite(async () => {
            if (this.#retireDispatchedItems(internal, [old])) {
              await this.#saveInternalState(internal);
            }
          });
        }
      }
      if (pending.sent && !(await pending.sent)) throw new BotError("工人任务未能送达");
      return item;
    } catch (error) {
      // A changed AGY attachment might now be user-owned, even under the same native id.
      const closed = agentKind === "agy" && activated.binding ? false
        : await cb.closeRuntime?.({ runtimeId, agentKind, sessionId, archive: false, freshWorkerOnly: true }).catch(() => false);
      if (registered || !closed) {
        await this.#queueLedgerWrite(async () => {
          // A stop can retire a registered member while sendPrompt is pending.
          // Do not roll back its archived node or resurrect a failed solo task.
          if (registered && !ledger.items.includes(item)) return;
          if (collab && collab.node.itemId === item.id) Object.assign(collab.node, originalNode);
          if (registered) {
            delete internal.itemMeta[item.id];
            if (delivery && ledger.deliveries[item.id] === delivery) delete ledger.deliveries[item.id];
          }
          // Keep a visible failure receipt when cleanup cannot be confirmed.
          // It must not confer a derived worktree grant or a usable task token.
          const failed: BotDispatchItem = { ...item, status: "failed", branch: null, updatedAt: Date.now(),
            summary: closed ? "任务未送达，已关闭新工人" : "任务未送达，未确认新工人已关闭" };
          await this.#commitLedger(ledger, relation(), items => [failed, ...items.filter(i => i !== item)].slice(0, MAX_ITEMS));
          if (registered) await this.#saveInternalState(internal);
        });
      }
      throw error;
    }
    } finally {
      this.#launchSlots--;
    }
  }

  async #advanceDependentDispatches(ledger: PersistedBotLedger): Promise<CascadeResult> {
    const result = this.#cascade.then(() => this.#drainDependents(ledger));
    this.#cascade = result.catch(() => {});
    return result;
  }

  async #drainDependents(ledger: PersistedBotLedger): Promise<CascadeResult> {
    const internal = await this.#loadInternalState();
    const launched: BotDispatchItem[] = [];
    const cancelled: Array<{ id: string; title: string; failedDepId: string }> = [];
    if (internal.queuedDispatches.length === 0) {
      return { launched, cancelled };
    }

    let progress = true;
    let mutated = false;
    while (progress && internal.queuedDispatches.length > 0) {
      // A pending owner interpretation is not a failed dependency. A stop
      // invalidates the queue object before releasing its barrier.
      while (this.#pendingIntent.size) await Promise.all(this.#pendingIntent);
      progress = false;
      const byId = new Map(ledger.items.map((i) => [i.id, i]));
      const verified = new Map(ledger.settledRecords?.filter(r => r.delivery || r.finding).map(r => [r.id, r]));
      const remaining: QueuedDispatchSpec[] = [];
      const batch = [...internal.queuedDispatches];
      for (const q of batch) {
        if (!internal.queuedDispatches.includes(q)) continue;
        if (byId.has(q.id) || verified.has(q.id)) { mutated = true; continue; }
        if (ledger.items.length + this.#launchSlots >= MAX_ITEMS) { remaining.push(q); continue; }

        const failedDep = q.afterIds.find((depId) => {
          const depItem = byId.get(depId);
          if (!depItem && verified.has(depId)) return !q.grant;
          return depItem?.status === "failed" || !this.#validDispatchParent(ledger, internal, q.repoPath, depId);
        });
        if (failedDep) {
          mutated = true;
          progress = true;
          cancelled.push({ id: q.id, title: q.title, failedDepId: failedDep });
          const now = Date.now();
          const failedItem: BotDispatchItem = {
            id: q.id,
            title: q.title,
            repoPath: q.repoPath,
            cwd: q.inheritCwd ?? q.repoPath,
            branch: q.branch,
            agentKind: q.agentKind,
            sessionId: null,
            runtimeId: null,
            status: "failed",
            summary: `因前序任务 ${failedDep} 未成功，排队任务已自动熔断取消`,
            pendingPrompt: null,
            createdAt: q.createdAt,
            updatedAt: now,
          };
          (ledger.dispatchLinks ??= {})[q.id] = dispatchLink(q);
          ledger.items = [failedItem, ...ledger.items].slice(0, MAX_ITEMS);
          await appendJournalEntry(this.#homeDir, { ...failedItem, summary: null }).catch(() => false);
          continue;
        }

        const allCompleted = q.afterIds.every(depId => verified.has(depId) || (!q.grant && byId.get(depId)?.status === "completed"));
        if (!allCompleted) {
          remaining.push(q);
          continue;
        }

        mutated = true;
        progress = true;
        const upstreamSummaries = q.afterIds.map((depId) => {
          const dep = verified.get(depId) ?? byId.get(depId)!;
          return { id: dep.id, title: dep.title, summary: dep.summary };
        });
        try {
          if (q.withdrawn || !validContract(q.grant ? q.grant.contract : q.contract)) throw new BotError("排队任务已撤回或缺少原始契约");
          // A crash between activation and saving runtime IDs must never
          // launch a second worker. An ambiguous claim is surfaced instead.
          if ((q.dispatchEpoch && q.dispatchEpoch !== ledger.decisionEpoch) || !this.#inDispatchScope(ledger, q) ||
              (q.dependencyKind && q.dependencyKind !== "relay" && q.dependencyKind !== "review")) throw new BotError("排队任务的授权或配置失效");
          if (q.launchStarted) throw new BotError("接力启动曾中断，请核对会话后重新派单");
          q.launchStarted = true;
          await this.#saveInternalState(internal);
          const item = await this.#launchWorkerItem(ledger, internal, {
            id: q.id, link: dispatchLink(q),
            title: q.title,
            repoPath: q.repoPath,
            branch: q.branch,
            queue: q, ...(q.grant ? { grant: q.grant } : { contract: q.contract! }),
            inheritCwd: q.inheritCwd,
            agentKind: q.agentKind,
            ...(q.configuration ? { configuration: q.configuration } : {}),
            keepOpen: q.keepOpen,
            noEnvelope: q.noEnvelope,
            prompt: q.prompt,
            ...(q.readOnly ? { readOnly: true } : {}),
            upstreamSummaries,
          });
          // Keep the claim through first send so an owner can still withdraw it.
          // Later dependents in this batch must see only the registered parent.
          internal.queuedDispatches = internal.queuedDispatches.filter(entry => entry !== q);
          launched.push(item);
        } catch (err) {
          const now = Date.now();
          const errItem: BotDispatchItem = {
            id: q.id,
            title: q.title,
            repoPath: q.repoPath,
            cwd: q.inheritCwd ?? q.repoPath,
            branch: q.branch,
            agentKind: q.agentKind,
            sessionId: null,
            runtimeId: null,
            status: "failed",
            summary: `自动接力启动失败：${err instanceof Error ? err.message : String(err)}`.slice(0, 1024),
            pendingPrompt: null,
            createdAt: q.createdAt,
            updatedAt: now,
          };
          if (!ledger.items.some(i => i.id === q.id) && internal.queuedDispatches.includes(q)) {
            (ledger.dispatchLinks ??= {})[q.id] = dispatchLink(q);
            ledger.items = [errItem, ...ledger.items].slice(0, MAX_ITEMS);
          }
          cancelled.push({ id: q.id, title: q.title, failedDepId: q.id });
        }
      }
      internal.queuedDispatches = internal.queuedDispatches.filter(q => !batch.includes(q) || remaining.includes(q));
    }

    if (mutated) {
      // Record the live item (or failure) before dropping the queue claim.
      await this.#saveLedger(ledger);
      await this.#saveInternalState(internal);
    }
    return { launched, cancelled };
  }

  #resolveMemorySelection(
    memory: string,
    spec: { refs?: readonly string[]; range?: readonly [string, string]; entries?: readonly string[] },
  ): { lines: MemorySnapshotLine[] } | { error: string } {
    const snapshot = memorySnapshot(memory);
    const byRef = new Map(snapshot.map((entry) => [entry.ref.toLowerCase(), entry]));
    const picked = new Map<string, MemorySnapshotLine>();

    if (spec.range) {
      const from = snapshot.findIndex((entry) => entry.ref.toLowerCase() === spec.range![0].trim().toLowerCase());
      const to = snapshot.findIndex((entry) => entry.ref.toLowerCase() === spec.range![1].trim().toLowerCase());
      if (from === -1 || to === -1 || to < from) {
        return { error: "行区间 range 无效或已过期，请先调用 memory_show 获取最新行引用" };
      }
      for (const entry of snapshot.slice(from, to + 1)) picked.set(entry.ref, entry);
    }

    const refTokens = (spec.refs ?? []).flatMap((r) => r.split(/[\s,]+/).map((t) => t.trim()).filter(Boolean));
    for (const token of refTokens) {
      const hit = byRef.get(token.toLowerCase());
      if (!hit) {
        return { error: `行引用 '${token}' 无效或已过期，请先调用 memory_show 获取最新行引用` };
      }
      picked.set(hit.ref, hit);
    }

    for (const rawEntry of spec.entries ?? []) {
      const needle = rawEntry.trim();
      if (!needle) continue;
      if (/^L\d+#[0-9a-f]{4}(?:[\s,]+L\d+#[0-9a-f]{4})*$/i.test(needle)) {
        for (const token of needle.split(/[\s,]+/).filter(Boolean)) {
          const hit = byRef.get(token.toLowerCase());
          if (!hit) {
            return { error: `行引用 '${token}' 无效或已过期，请先调用 memory_show 获取最新行引用` };
          }
          picked.set(hit.ref, hit);
        }
        continue;
      }
      const wantedKey = memoryFactKey(needle);
      const exactFactHits = wantedKey
        ? snapshot.filter((entry) => memoryFactKey(entry.raw) === wantedKey)
        : [];
      if (exactFactHits.length > 0) {
        for (const hit of exactFactHits) picked.set(hit.ref, hit);
        continue;
      }
      const subHits = snapshot.filter((entry) => entry.raw.includes(needle));
      if (subHits.length === 0) {
        return { error: `未在 MEMORY.md 中找到匹配项: ${needle}` };
      }
      if (subHits.length > 1) {
        const candidates = subHits.slice(0, 5).map((h) => h.ref).join(", ");
        return { error: `"${needle}" 匹配到 ${subHits.length} 条记忆，请先调用 memory_show 并改用精确行引用（如 ${candidates}）` };
      }
      picked.set(subHits[0]!.ref, subHits[0]!);
    }

    const lines = [...picked.values()];
    if (lines.length === 0) {
      return { error: "没有匹配到目标记忆行，请先调用 memory_show 获取 L<n>#<hash>" };
    }
    return { lines };
  }

  async #reconcileBotDiskAfterTurn(ledger: PersistedBotLedger): Promise<boolean> {
    const internal = await this.#loadInternalState();
    const files = await this.#readHomeFiles();
    let internalChanged = false;
    let diskChanged = false;

    const guard = applyReaddGuard({
      memory: files.memory,
      forgotten: internal.forgotten,
    });
    if (guard.strippedLines.length > 0) {
      await appendArchiveLines(this.#homeDir, "readd-blocked", guard.strippedLines);
      await writeAtomicFile(this.#memoryPath, guard.cleanedMemory, 0o600);
      diskChanged = true;
      internalChanged = true;
    }
    if (guard.nextForgotten.length !== internal.forgotten.length) {
      internalChanged = true;
    }
    internal.forgotten = guard.nextForgotten;

    if (internalChanged) {
      await this.#saveInternalState(internal);
    }
    if (diskChanged) {
      await this.#saveLedger(ledger);
    }
    return diskChanged;
  }

  // Serialize worker transitions, not the foreground engine and never a model call.
  #serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#events.then(work);
    this.#events = next.then(() => undefined, () => undefined);
    return next;
  }

  #persist(path: string, value: object): Promise<void> {
    const bytes = `${JSON.stringify(value, null, 2)}\n`;
    const next = this.#writes.then(() => writeAtomicFile(path, bytes, 0o600));
    this.#writes = next.catch(() => undefined);
    return next;
  }

  userNotices(): readonly BotNotice[] {
    return this.#ledgerCache?.notices ?? [];
  }

  async #publish(ledger: PersistedBotLedger, kind: BotNotice["kind"], subject: string, key: string, text: string) {
    const id = eventKey(this.#botId, kind, subject, key);
    // Serialize with suggestion publication: neither notice may replace a
    // concurrent one. A newer visible event also ends the reply context.
    await this.#queueLedgerWrite(async () => {
      if (this.#disposed || !ledger.enabled || ledger.notices?.some(n => n.id === id)) return;
      const notice = { id, kind, subject, text, timestamp: Date.now() };
      const notices = [...(ledger.notices ?? []), notice].slice(-MAX_PENDING_NOTICES);
      await this.#commitLedger(ledger, { notices,
        ...(ledger.suggestions?.pending ? { suggestions: { seen: ledger.suggestions.seen } } : {}),
      });
      this.#callbacks?.publishBotNotice?.(this.#botId, notice);
    });
  }

  async #groupNotice(ledger: PersistedBotLedger, group: BotCollabGroup) {
    const id = group.groupId;
    if (group.status === "completed" || group.status === "failed") {
      const count = group.nodes.filter(n => n.status === "completed").length;
      await this.#publish(ledger, "result", id, group.status, `协作 ${id} ${group.status === "completed" ? "已交卷" : "未能完成"}（${count}/${group.nodes.length} 个节点完成）。没有统一核验的集成结果，保留各工作树。`);
    } else if (group.status === "needs_you") {
      const key = eventKey(group.nodes.filter(n => n.status === "needs_you" || n.status === "failed" ||
        (n.joinMode === "pick_one" && !n.selectedUpstreamId)).map(n => [n.nodeId, n.round]));
      const reason = group.nodes.some(n => n.status === "failed") ? "节点执行失败"
        : group.nodes.some(n => n.status === "needs_you") ? "有待处理的请求或未通过的审查" : "多个候选尚未核定";
      await this.#publish(ledger, "decision", id, key, `协作 ${id} 已暂停：${reason}，保留各方案和现场。`);
    }
  }

  async #settled(ledger: PersistedBotLedger, internal: PersistedBotInternalState, item: BotDispatchItem, verdict: BotCollabVerdict | null) {
    try {
      await this.#syncCollabOnItemSettled(ledger, internal, item, verdict);
      const cascade = await this.#advanceDependentDispatches(ledger);
      const group = ledger.collabGroups?.find(r => r.group.groupId === item.pipelineGroupId)?.group;
      if (group) {
        if (group.status === "running") recordActivity(item, "协作已自动推进");
        await this.#groupNotice(ledger, group);
      } else if (!item.pipelineGroupId) {
        const related = dispatchTopology(ledger.items, [], internal.queuedDispatches, ledger.dispatchLinks ?? {}, MAX_ITEMS)
          .find(g => g.nodes.some(n => n.itemId === item.id));
        const root = related?.nodes[0]?.itemId ?? item.id;
        const members = ledger.items.filter(i => i === item || related?.nodes.some(n => n.itemId === i.id));
        const unfinished = internal.queuedDispatches.some(q => q.afterIds.some(id => members.some(i => i.id === id))) ||
          members.some(i => i.status === "running" || i.status === "needs_you");
        if (unfinished) {
          recordActivity(item, "等待接力完成");
        } else {
          const failed = members.some(i => i.status === "failed") || cascade.cancelled.some(c => members.some(i => i.id === c.failedDepId));
          const detail = failed ? "执行失败，已保留现场。" : item.origin === "watched" ? "原会话已结束，未改动其工作树。"
            : internal.itemMeta[item.id]?.result ?? "已交卷，未核实独立提交或集成结果，保留现场。";
          await this.#publish(ledger, "result", root, related ? `${item.id}:${item.round ?? 1}` : String(item.round ?? 1), `任务 ${root} ${detail}详情见工作台。`);
        }
      }
    } catch {
      const group = ledger.collabGroups?.find(r => r.group.groupId === item.pipelineGroupId)?.group;
      if (!ledger.items.includes(item)) return;
      if (group) group.status = "needs_you";
      recordActivity(item, "自动推进受阻");
      await this.#publish(ledger, "blocked", item.pipelineGroupId ?? item.id, item.id, "自动推进受阻，请在工作台检查任务。");
    }
    delete ledger.settling;
    await this.#saveLedger(ledger);
    this.#notify(await this.read());
  }

  async #recoverEvents() {
    const ledger = await this.#loadLedger();
    this.#syncProgress(ledger);
    if (ledger.settling) await this.#serialize(async () => {
      const item = ledger.items.find(i => i.id === ledger.settling);
      if (!item) return;
      const internal = await this.#loadInternalState();
      const group = ledger.collabGroups?.find(r => r.group.groupId === item.pipelineGroupId)?.group;
      // A launch might already have crossed the process boundary. Never replay it
      // speculatively. Only resume notification when no further effect is needed.
      if (group && (group.status === "completed" || group.status === "failed" || group.status === "needs_you")) {
        await this.#groupNotice(ledger, group);
      } else if (!item.pipelineGroupId && !internal.queuedDispatches.length) {
        return this.#settled(ledger, internal, item, null);
      } else {
        recordActivity(item, "推进中断 · 待核对");
        await this.#publish(ledger, "blocked", item.pipelineGroupId ?? item.id, item.id, "自动推进中断，请在工作台核对子会话后继续。");
      }
      delete ledger.settling;
      await this.#saveLedger(ledger);
    });
    for (const item of ledger.items) {
      if (!item.runtimeId || (item.status !== "running" && item.status !== "needs_you")) continue;
      await this.observeRuntimeUpdate({ runtimeId: item.runtimeId, sessionId: item.sessionId, reconcileApprovals: true });
      if ((await this.#loadInternalState()).itemMeta[item.id]?.finished && this.#callbacks?.runtimeStatus(item.runtimeId, item.sessionId) === "idle") {
        await this.observeRuntimeUpdate({ runtimeId: item.runtimeId, sessionId: item.sessionId, status: "idle" });
      }
    }
  }

  async #commitEvent(ledger: PersistedBotLedger, internal: PersistedBotInternalState, item: BotDispatchItem) {
    item.updatedAt = Date.now();
    ledger.revision++;
    await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
    this.#notify(await this.read());
  }

  async #bounded<T>(work: () => Promise<T>): Promise<T | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work(), new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), this.#backgroundTimeoutMs); }),
      ]);
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  async #approvals(item: BotDispatchItem) {
    const cb = this.#callbacks;
    if (!item.runtimeId || !cb?.listApprovals) return undefined;
    const requests = await this.#bounded(() => cb.listApprovals!({ runtimeId: item.runtimeId, sessionId: item.sessionId }));
    return requests?.filter(a => a.runtimeId === item.runtimeId && a.sessionId === item.sessionId && a.agentKind === item.agentKind);
  }

  #stopEdges(item: BotDispatchItem, internal: PersistedBotInternalState) {
    this.#cancelEdges(item);
    const meta = internal.itemMeta[item.id];
    if (!meta) return;
    delete meta.inferredIdle;
    delete meta.finished;
    delete meta.approval;
    delete meta.pendingReport;
    delete meta.activeQuestion;
  }

  // These are presentation-only projections. Never persist a hint, append an activity,
  // change the optimistic ledger revision, enqueue a prompt or publish a Bot notice.
  #waitingHint(item: BotDispatchItem) {
    const watch = item.runtimeId && this.#progress.get(item.runtimeId);
    return watch && watch.item === item && watch.visible && item.status === "running";
  }

  #syncProgress(ledger: PersistedBotLedger) {
    if (this.#disposed || !ledger.enabled || !this.#callbacks) return;
    for (const [id, watch] of this.#progress) {
      const item = watch.item;
      if (!ledger.items.includes(item) || item.runtimeId !== id || item.sessionId !== watch.sessionId ||
          item.status !== "running" || (item.round ?? 1) !== watch.round ||
          this.#internalCache?.itemMeta[item.id]?.turnId !== watch.turnId) {
        watch.dispose();
        this.#progress.delete(id);
      }
    }
    for (const item of ledger.items) {
      const id = item.runtimeId;
      if (!id || item.status !== "running" || isBotRuntimeId(id)) continue;
      let watch = this.#progress.get(id);
      if (!watch) {
        // Start at dispatch, not first output/turn.started. A read-only reviewer can
        // be stuck after the initial user message and never emit either event.
        const turnId = this.#internalCache?.itemMeta[item.id]?.turnId;
        watch = new WorkerProgress(item, item.sessionId, item.round ?? 1, turnId, () => {
          const meta = this.#internalCache?.itemMeta[item.id];
          const group = item.pipelineGroupId && ledger.collabGroups?.find(r => r.group.groupId === item.pipelineGroupId)?.group;
          if (group && !group.nodes.some(n => n.itemId === item.id && n.round === (item.round ?? 1) && n.status === "running")) return true;
          return this.#disposed || !ledger.enabled || item.status !== "running" || !!item.pendingAction ||
            !!item.pendingPrompt || !!meta?.approval || !!meta?.activeQuestion || !!meta?.reportedOutcome || !!meta?.finished ||
            !!this.#callbacks?.hasKnownWorkerWait?.(id, item.sessionId, turnId);
        }, () => this.#callbacks?.runtimeStatus(id, null) === "running", () => {
          void this.#serialize(async () => {
            if (this.#disposed || this.#progress.get(id) !== watch) return;
            const snapshot = await this.read();
            if (!this.#disposed && this.#progress.get(id) === watch) this.#notify(snapshot);
          }).catch(() => undefined);
        });
        this.#progress.set(id, watch);
      }
      watch.sync();
    }
  }

  // Streaming updates take the fast path: no ledger read, async queue or broadcast per token.
  observeWorkerActivity(runtimeId: string, sessionId: string | undefined, event: RuntimeEvent) {
    const watch = this.#progress.get(runtimeId);
    if (!watch || (sessionId && watch.sessionId && watch.sessionId !== sessionId)) return;
    watch.observe(event);
  }

  #clearEdges() {
    for (const watch of this.#progress.values()) watch.dispose();
    this.#progress.clear();
    for (const item of this.#edgeTimers.keys()) this.#cancelEdges(item);
    this.#sawRunning = new WeakSet();
  }

  #cancelEdges(item: BotDispatchItem, kind?: WorkerEdge) {
    if (!kind) {
      this.#sawRunning.delete(item);
      if (item.runtimeId && this.#progress.get(item.runtimeId)?.item === item) {
        this.#progress.get(item.runtimeId)?.dispose();
        this.#progress.delete(item.runtimeId);
      }
    }
    const timers = this.#edgeTimers.get(item);
    if (!timers) return;
    for (const [edge, timer] of timers) {
      if (kind && kind !== edge) continue;
      clearTimeout(timer);
      timers.delete(edge);
    }
    if (!timers.size) this.#edgeTimers.delete(item);
  }

  /** One leading deadline per edge. Keep the slot until the serialized callback
   * runs: a cancellation can still win after setTimeout has queued its work. */
  #afterEdge(item: BotDispatchItem, meta: PersistedItemMeta, kind: WorkerEdge, check: () => Promise<void>) {
    const timers = this.#edgeTimers.get(item) ?? new Map<WorkerEdge, ReturnType<typeof setTimeout>>();
    if (this.#disposed || timers.has(kind)) return;
    const { runtimeId, sessionId, round, pipelineGroupId } = item;
    // Approval reminders revalidate their own request key, not the execution.
    const turnId = kind === "approval" ? undefined : meta.turnId;
    const timer = setTimeout(() => {
      void this.#serialize(async () => {
        if (timers.get(kind) !== timer) return;
        this.#cancelEdges(item, kind);
        const ledger = this.#ledgerCache;
        if (this.#disposed || !ledger?.enabled || !ledger.items.includes(item) ||
            this.#internalCache?.itemMeta[item.id] !== meta || meta.reportedOutcome || meta.activeQuestion ||
            item.runtimeId !== runtimeId || item.sessionId !== sessionId || item.round !== round ||
            item.pipelineGroupId !== pipelineGroupId || (turnId !== undefined && meta.turnId !== turnId) ||
            (item.status !== "running" && item.status !== "needs_you")) return;
        await check();
      }).catch(() => undefined);
    }, EDGE_MS[kind]);
    timer.unref?.();
    timers.set(kind, timer);
    this.#edgeTimers.set(item, timers);
  }

  #remindApproval(ledger: PersistedBotLedger, internal: PersistedBotInternalState, item: BotDispatchItem,
    meta: PersistedItemMeta, req?: BotPendingApproval) {
    const binding = meta.approval;
    if (binding?.phase !== "manual") return;
    const key = binding.key;
    const remind = () => this.#publish(ledger, "decision", item.id, binding.noticeKey ?? key, `任务 ${item.id} 有待处理请求，请在工作台或子会话核对。`);
    // Questions, missing registry proof and expiring requests cannot safely wait.
    if (!req || (req.kind !== "select" && req.kind !== "confirm") ||
        (req.expiresAt !== undefined && req.expiresAt <= Date.now() + EDGE_MS.approval)) return remind();
    this.#afterEdge(item, meta, "approval", async () => {
      const live = await this.#approvals(item);
      if (this.#disposed || meta.approval?.key !== key || meta.approval.phase !== "manual" ||
          item.pendingAction?.requestId !== `act-${key}` || item.status !== "needs_you" ||
          this.#callbacks?.runtimeStatus(item.runtimeId, item.sessionId) === "offline") return;
      if (live && !live.some(a => approvalKey(item, a) === key && (a.expiresAt === undefined || a.expiresAt > Date.now()))) {
        await this.#routeApproval(ledger, internal, item, meta, {}, live);
        return;
      }
      await remind();
    });
  }

  #clearApproval(item: BotDispatchItem, meta: PersistedItemMeta) {
    this.#cancelEdges(item, "approval");
    if (meta.approval) meta.handled = [...(meta.handled ?? []), meta.approval.key].slice(-MAX_APPROVAL_KEYS);
    delete meta.approval;
    if (meta.inferredIdle && !meta.awaitingTurnStart && !meta.pendingReport) return this.#offerReceipt(item, meta);
    const paused = meta.interrupted && meta.awaitingTurnStart;
    item.status = paused ? "needs_you" : "running";
    item.pendingAction = null;
    item.pendingPrompt = paused ? INTERRUPTED_PROMPT : null;
  }

  async #manual(ledger: PersistedBotLedger, internal: PersistedBotInternalState, item: BotDispatchItem,
    req?: BotPendingApproval, notify = true) {
    const meta = internal.itemMeta[item.id];
    const binding = meta?.approval;
    if (!binding || !meta) return;
    this.#cancelEdges(item, "idle");
    binding.phase = "manual";
    item.status = "needs_you";
    const policy = req?.mcpAlways && !meta.handled?.includes(eventKey("review", binding.key)) &&
      this.#canReview(ledger, item, req, req.mcpAlways) ? req.mcpAlways : undefined;
    item.pendingPrompt = policy ? `${appToolScope(policy)}仅委托 Bot 判断这次是否选择「始终允许」，也可在原会话亲自决定。`
      : "请进入子会话核对原始请求和权限范围后再决定。";
    item.pendingAction = {
      requestId: `act-${binding.key}`, kind: "approval", title: item.title,
      prompt: item.pendingPrompt, createdAt: Date.now(),
      options: policy ? [{ id: DELEGATE_MCP_ALWAYS, label: "委托 Bot 判断始终允许", tone: "primary" }]
        : req && !requiresOriginalRequest(req) ? [
        { id: "approve_once", label: "批准一次", tone: "primary" },
        { id: "reject", label: "驳回", tone: "danger" },
      ] : [],
    };
    recordActivity(item, "待人工确认");
    await this.#commitEvent(ledger, internal, item);
    if (notify) await this.#remindApproval(ledger, internal, item, meta, req);
  }

  #canReview(ledger: PersistedBotLedger, item: BotDispatchItem, req: BotPendingApproval, policy?: CodexMcpAlways) {
    const meta = this.#internalCache?.itemMeta[item.id];
    if (policy) {
      // A live Apps proof enables an offer, never a standing grant. Only #respond can start this check.
      if (item.origin === "watched" || !item.sessionId || item.sessionId !== req.sessionId || item.runtimeId !== req.runtimeId ||
          (item.agentKind !== "codex" && item.agentKind !== "codexDesktop") || req.agentKind !== item.agentKind ||
          req.extensionId !== "codex" || req.toolName !== CODEX_MCP_REQUEST || req.kind !== "select" || !req.requestId ||
          // The live backend binds the active native turn even if the projected turn.started was missed.
          !meta || meta.inferredIdle || meta.awaitingTurnStart || meta.finished || !policy.turnId ||
          (meta.turnId && meta.turnId !== policy.turnId) || meta.previousTurns?.includes(policy.turnId) || policy.server !== "codex_apps" ||
          req.mcpAlways?.connector !== policy.connector || req.mcpAlways.tool !== policy.tool ||
          req.mcpAlways.turnId !== policy.turnId || req.mcpAlways.value !== policy.value ||
          !req.options?.some(o => o.value === policy.value)) return false;
    } else if (!ledger.allowApprovalDelegation || !eligibleApproval(item, req)) return false;
    const delivery = this.#delivery(ledger, item.id);
    if (meta?.pendingReport || (delivery && delivery.phase !== "working")) return false;
    const dirs = ledger.projectDirs ?? [];
    if (this.#pendingIntent.size || !this.#canManageItem(ledger, item) || !isAbsolute(item.cwd) || !isAbsolute(item.repoPath)) return false;
    const repo = this.#canonicalPrimaryPath(item.repoPath);
    const cwd = this.#canonicalPrimaryPath(item.cwd);
    const trees = this.#canonicalPrimaryPath(ledger.worktreeRoot || join(dirname(repo), "worktrees"));
    if (cwd !== repo && !cwd.startsWith(repo + sep) && !(item.branch && cwd.startsWith(trees + sep))) return false;
    return ledger.enabled && !!this.#callbacks?.respondApproval &&
      this.#callbacks.runtimeStatus(item.runtimeId, item.sessionId) !== "offline" &&
      (req.expiresAt === undefined || req.expiresAt > Date.now() + EDGE_MS.approval) &&
      !this.#isInsideBotHome(item.cwd) &&
      (!dirs.length || dirs.some(d => {
        const root = this.#canonicalPrimaryPath(d);
        return repo === root || repo.startsWith(root + sep);
      }));
  }

  async #routeApproval(ledger: PersistedBotLedger, internal: PersistedBotInternalState, item: BotDispatchItem,
    meta: PersistedItemMeta, update: { requestId?: string; resolvedId?: string; pendingPrompt?: string | null },
    snapshot?: BotPendingApproval[]) {
    const requestKey = (id: string) => eventKey("resolved", item.id, item.round, item.sessionId, id);
    if (update.resolvedId && !meta.handled?.includes(requestKey(update.resolvedId))) {
      meta.handled = [...(meta.handled ?? []), requestKey(update.resolvedId)].slice(-MAX_APPROVAL_KEYS);
      await this.#saveInternalState(internal);
    }
    const requests = snapshot ?? await this.#approvals(item);
    const old = meta.approval;
    const noticeKey = old?.noticeKey ?? old?.key;
    const notice = noticeKey && ledger.notices?.find(n => n.id === eventKey(this.#botId, "decision", item.id, noticeKey));
    const remaining = requests?.filter(r => (r.expiresAt === undefined || r.expiresAt > Date.now()) &&
      !meta.handled?.includes(requestKey(r.requestId)) &&
      !meta.handled?.includes(approvalKey(item, r)));
    const pending = remaining?.find(r => r.requestId === old?.requestId);
    // A temporarily unavailable registry or runtime rebind must not upgrade a
    // request already handed to a human back into an automatic grant.
    if (old && remaining && pending && old.key !== approvalKey(item, pending)) {
      const notify = old.phase !== "manual" || !notice;
      if (notice && noticeKey) old.noticeKey = noticeKey;
      this.#cancelEdges(item, "approval");
      old.key = approvalKey(item, pending);
      old.extensionId = pending.extensionId;
      await this.#manual(ledger, internal, item, pending, notify);
      return this.#checkFollowing(ledger, internal, item, meta, remaining);
    }
    if (old && old.requestId !== update.resolvedId && remaining?.some(a => approvalKey(item, a) === old.key)) {
      if (old.phase === "manual") {
        // Re-arm unresolved reminders on restart. A duplicate snapshot must not move the deadline.
        if (!notice) await this.#remindApproval(ledger, internal, item, meta, pending);
        return this.#checkFollowing(ledger, internal, item, meta, remaining);
      }
      if (this.#checking.has(old.key)) return;
      // Lost in-flight operation on restart: never resubmit an ambiguous approval.
      return this.#manual(ledger, internal, item, remaining.find(a => approvalKey(item, a) === old.key));
    }
    if (old && !remaining && old.requestId !== update.resolvedId) {
      if (old.phase !== "manual") await this.#manual(ledger, internal, item);
      return;
    }
    if (old && !remaining?.length && old.requestId !== update.resolvedId &&
        this.#callbacks?.runtimeStatus(item.runtimeId, item.sessionId) === "offline") return;
    const req = remaining?.[0];
    if (old || item.pendingAction?.kind === "approval") {
      this.#clearApproval(item, meta);
      if (old?.phase !== "submitted") recordActivity(item, "请求已处理");
      if (!req && !meta.pendingReport) await this.#commitEvent(ledger, internal, item);
    }
    if (!req && meta.pendingReport) {
      const report = meta.pendingReport;
      delete meta.pendingReport;
      await this.#applyReport(ledger, internal, item, report);
      return;
    }
    if (!req && old) {
      const d = this.#delivery(ledger, item.id);
      if (d?.phase === "submitted") await this.#startDelivery(ledger, ledger.items.find(i => i.id === d.pair?.id) ?? item, d);
      return;
    }
    if (!req && (requests?.length || (!update.pendingPrompt && !update.requestId) ||
        (requests && this.#callbacks?.runtimeStatus(item.runtimeId, item.sessionId) !== "needs_you") ||
        (update.requestId && meta.handled?.includes(requestKey(update.requestId))))) return;
    const key = req ? approvalKey(item, req) : eventKey(item.id, item.round, update.requestId ?? "unavailable");
    meta.approval = { key, requestId: req?.requestId ?? update.requestId ?? "", extensionId: req?.extensionId ?? "", phase: "checking" };
    // Share only the reminder while handing off an overlapping burst. A drained
    // registry ends the burst; every decision still has its own binding.
    if (notice && noticeKey && Date.now() - notice.timestamp < EDGE_MS.approval) meta.approval.noticeKey = noticeKey;
    if (!req || item.status !== "running" || meta.handled?.includes(eventKey("review", key)) || !this.#canReview(ledger, item, req)) {
      await this.#manual(ledger, internal, item, req);
      if (req && remaining) await this.#checkFollowing(ledger, internal, item, meta, remaining);
      return;
    }
    await this.#reviewApproval(ledger, internal, item, meta, req);
  }

  // The visible request stays pinned. Use the existing registry (not a second
  // queue) to find one independent, provably delegated read at a time.
  async #checkFollowing(ledger: PersistedBotLedger, internal: PersistedBotInternalState, item: BotDispatchItem,
    meta: PersistedItemMeta, remaining: BotPendingApproval[]) {
    const current = meta.approval;
    if (!current || current.phase !== "manual" || item.status !== "needs_you" || meta.inferredIdle ||
        !current.extensionId || this.#checking.has(current.key)) return;
    const next = remaining.find(r => r.requestId !== current.requestId &&
      !meta.handled?.includes(eventKey("review", approvalKey(item, r))) && this.#canReview(ledger, item, r));
    if (next) await this.#reviewApproval(ledger, internal, item, meta, next);
  }

  async #reviewApproval(ledger: PersistedBotLedger, internal: PersistedBotInternalState, item: BotDispatchItem,
    meta: PersistedItemMeta, req: BotPendingApproval, policy?: CodexMcpAlways) {
    const binding = meta.approval!;
    const key = approvalKey(item, req);
    const primary = binding.key === key;
    const owner = binding.key;
    const current = () => !this.#disposed && ledger.enabled && ledger.items.includes(item) &&
      internal.itemMeta[item.id] === meta && meta.approval === binding && binding.key === owner &&
      (primary ? item.status === "running" : item.status === "needs_you" && binding.phase === "manual" &&
        item.pendingAction?.requestId === `act-${owner}`);
    // Consume the click before scheduling. A lost/vetoed review must never be retried.
    if (policy) {
      binding.phase = "checking";
      item.status = "running";
      item.pendingAction = null;
      item.pendingPrompt = null;
    }
    if (!primary || policy) meta.handled = [...(meta.handled ?? []), eventKey("review", key)].slice(-MAX_APPROVAL_KEYS);
    const epoch = this.#authorizationEpoch;
    const turnId = meta.turnId;
    const proof = req.readOnly && { ...req.readOnly };
    const eligible = (target: BotPendingApproval) => this.#canReview(ledger, item, target, policy) &&
      (policy ? approvalKey(item, target) === key : !!proof && target.readOnly?.operation === proof.operation &&
        target.readOnly.once === proof.once && target.readOnly.cwd === proof.cwd);
    this.#checking.add(owner);
    recordActivity(item, policy ? "核对本次持续权限委托" : "核对单次只读授权");
    await this.#commitEvent(ledger, internal, item);
    void this.#background.run(signal => policy ? this.#coreEngine.reviewMcpAlways({
      task: item.title, scope: appToolScope(policy), choices: req.options!.map(o => `${o.value}: ${o.label}`),
    }, signal) : this.#coreEngine.reviewReadOnly(proof!.operation, signal), this.#backgroundTimeoutMs)
      .then(allow => this.#serialize(async () => {
        this.#checking.delete(owner);
        if (!current() || (primary && binding.phase !== "checking")) return;
        const live = await this.#approvals(item);
        const resolved = meta.handled?.includes(eventKey("resolved", item.id, item.round, item.sessionId, req.requestId));
        const target = !resolved ? live?.find(a => approvalKey(item, a) === key) : undefined;
        if (!current()) return;
        if (live && !target && this.#callbacks?.runtimeStatus(item.runtimeId, item.sessionId) !== "offline") {
          return this.#routeApproval(ledger, internal, item, meta, {}, live);
        }
        if (allow && epoch === this.#authorizationEpoch && turnId === meta.turnId && target && eligible(target)) {
          if (primary) binding.phase = "submitted";
          await this.#saveInternalState(internal);
          const res = await this.#bounded(async () => {
            if (!(await this.#canContactItem(ledger, item)) || !current() || epoch !== this.#authorizationEpoch ||
                turnId !== meta.turnId || !eligible(target)) return;
            return this.#callbacks?.respondApproval?.({ runtimeId: target.runtimeId, requestId: target.requestId,
              extensionId: target.extensionId, decision: "approve", ...(policy
                ? { mcpAlways: policy, reason: "本请求已明确委托判断始终允许" }
                : { once: proof!.once, reason: "已委托的单次只读操作" }) });
          });
          if (!current()) return;
          if (res?.ok) {
            recordActivity(item, policy ? "已提交始终允许" : "已代批 · 仅本次");
            if (!primary) {
              meta.handled = [...(meta.handled ?? []), key].slice(-MAX_APPROVAL_KEYS);
              await this.#commitEvent(ledger, internal, item);
            }
            return this.#routeApproval(ledger, internal, item, meta, primary ? { resolvedId: req.requestId } : {});
          }
        }
        if (primary) await this.#manual(ledger, internal, item, target);
        if (live && (!primary || live.length > 1)) await this.#routeApproval(ledger, internal, item, meta, {}, live);
      })).catch(() => undefined);
  }

  observeRuntimeUpdate(update: {
    runtimeId: string;
    sessionId?: string | null;
    cwd?: string | null;
    agentKind?: AgentKind;
    status?: "idle" | "running" | "error" | "offline";
    pendingPrompt?: string | null;
    lastAssistantSummary?: string | null;
    turnCompleted?: boolean;
    turnCancelled?: boolean;
    claude?: ClaudeWorkerEvidence;
    localWait?: boolean;
    turnId?: string;
    turnStarted?: boolean;
    online?: boolean;
    reconcileApprovals?: boolean;
    requestId?: string;
    resolvedId?: string;
  }): Promise<void> {
    return this.#serialize(async () => {
      if (this.#disposed || isBotRuntimeId(update.runtimeId)) return;
      const ledger = await this.#loadLedgerWithWatches();
      const match = ledger.items.find(i => i.runtimeId === update.runtimeId) ?? ledger.items.find(i =>
        !!update.sessionId && update.sessionId === i.sessionId && update.agentKind === i.agentKind &&
        (i.origin === "watched" || !i.runtimeId || (update.online && update.cwd === i.cwd && this.#callbacks?.runtimeStatus(i.runtimeId, null) === "offline")));
      if (!ledger.enabled || !match || (update.agentKind && match.agentKind !== update.agentKind)) return;
      if (match.origin !== "watched" && update.sessionId && match.sessionId && match.sessionId !== update.sessionId) return;

      let item = match;
      if (match.origin === "watched" && (update.cwd !== undefined || update.sessionId !== undefined)) {
        const refreshed = await this.#queueLedgerWrite(async () => {
          const current = ledger.items.find(i => i.id === match.id);
          if (!current || !this.#callbacks) return null;
          const next = this.#currentWatch(current, await this.#callbacks.listSessions());
          if (next !== current) {
            await this.#commitLedger(ledger, {}, items => items.flatMap(i => i === current ? next ?? [] : i));
          }
          return next;
        });
        if (refreshed !== match) this.#notify(await this.read());
        if (!refreshed || refreshed.runtimeId !== update.runtimeId ||
            (update.sessionId && refreshed.sessionId !== update.sessionId) ||
            (update.agentKind && refreshed.agentKind !== update.agentKind) ||
            (update.cwd != null && refreshed.cwd !== update.cwd)) return;
        item = refreshed;
      }
      const internal = await this.#loadInternalState();
      await this.#ledgerTail;
      if (!this.#canManageItem(ledger, item)) return;
      if (update.cwd != null && !this.#isPathWithinProjectScope(update.cwd, ledger)) {
        if (item.origin === "watched" && item.runtimeId === update.runtimeId) {
          await this.watchExternalSession({ runtimeId: update.runtimeId, watch: false });
        }
        return;
      }
      const meta = internal.itemMeta[item.id] ??= { workerToken: "" };
      if (meta.binding?.blocked) return; // Idle metadata is not a first turn or a configuration acknowledgement.
      if (update.turnId && meta.previousTurns?.includes(update.turnId)) return;
      if (meta.interrupted && meta.awaitingTurnStart && update.turnCompleted) return;
      const delivery = this.#delivery(ledger, item.id);
      if (delivery) {
        if (item.runtimeId !== update.runtimeId || (update.sessionId && item.sessionId && update.sessionId !== item.sessionId)) return;
        if (update.turnCompleted && update.turnId) {
          if (meta.turnId && meta.turnId !== update.turnId) return;
          meta.turnId = update.turnId;
        }
        if (delivery.pair) {
          const isPeer = item.id === delivery.pair.reviewerId;
          const active = Boolean(delivery.pair.waiting) === isPeer;
          const owner = ledger.items.find(i => i.id === delivery.pair!.id);
          if (!owner || delivery.phase === "blocked" || delivery.phase === "stopped") return;
          if (!active) {
            if (update.status === "running" || update.pendingPrompt || update.status === "error") {
              await this.#pauseDelivery(ledger, owner, delivery, "非当前写审会话发生变化，请核实");
              await this.#checkpoint(ledger);
            }
            return;
          }
          if (isPeer && delivery.phase === "submitted" && !meta.approval && update.status === "idle") {
            await this.#startDelivery(ledger, owner, delivery);
            return;
          }
        }
        if (delivery.phase === "blocked" || delivery.phase === "stopped") return;
        if (delivery.phase !== "working") {
          if (delivery.phase === "submitted" && meta.approval && update.status !== "error") {
            return this.#routeApproval(ledger, internal, item, meta, update);
          }
          if (update.pendingPrompt || update.status === "error" || (update.status === "running" && delivery.phase !== "submitted")) {
            await this.#pauseDelivery(ledger, item, delivery, "交卷后会话状态变化，请核实");
            await this.#checkpoint(ledger);
          } else if (delivery.phase === "submitted" && update.status === "idle") {
            await this.#startDelivery(ledger, item, delivery);
          }
          return;
        }
        // Claude can report idle before the matching native submit/start/end.
        // Do not treat an uncorrelated idle as a missing delivery receipt.
        if (item.agentKind !== "claude" && !update.pendingPrompt && (update.status === "idle" || update.status === "error")) {
          if (update.status === "idle" && this.#callbacks?.runtimeStatus(item.runtimeId, item.sessionId) === "running") return;
          if (update.status === "idle" && meta?.activeQuestion) {
            await this.#answerQuestion(ledger, internal, item, delivery);
            return;
          }
          if (update.status === "error") {
            await this.#pauseDelivery(ledger, item, delivery, "子会话执行出错，请核对工作树和交付状态");
            await this.#checkpoint(ledger);
          } else if (update.turnCompleted && !meta.activeQuestion && !meta.approval && !item.pendingAction) {
            // Idle can race a valid CLI report. Keep the same working grant; only
            // worker-done, never a retry click or assistant prose, may submit it.
            await this.#finishObservedTurn(ledger, internal, item, meta, false);
          }
          return;
        }
        if (meta?.activeQuestion && item.agentKind !== "claude") return;
      }
      if (meta.reportedOutcome || item.status === "completed" || item.status === "failed") {
        if (item.origin !== "watched" || !update.turnStarted || !update.turnId || meta.turnId === update.turnId) return;
        item.round = Math.min(99, (item.round ?? 1) + 1);
        item.status = "running";
      }
      if (item.status !== "running" && item.status !== "needs_you") return;
      if (item.runtimeId !== update.runtimeId || (!item.sessionId && update.sessionId)) {
        this.#cancelEdges(item);
        item.runtimeId = update.runtimeId;
        if (update.sessionId) item.sessionId = update.sessionId;
        await this.#commitEvent(ledger, internal, item);
      }
      if (item.agentKind === "claude" && item.origin !== "watched") {
        const prompt = meta.claudePrompt;
        if (prompt && update.localWait !== undefined && prompt.localWait !== update.localWait) {
          prompt.localWait = update.localWait;
          await this.#saveInternalState(internal);
        }
        const failure = prompt && update.claude ? observeClaudePrompt(prompt, update.claude) : undefined;
        if (failure || update.status === "error") {
          delete meta.activeQuestion;
          item.pendingAction = null;
          item.pendingPrompt = null;
          if (delivery) {
            await this.#pauseDelivery(ledger, item, delivery, failure ?? "Claude Code 执行失败，请检查电脑端");
            return this.#checkpoint(ledger);
          }
          return this.#finishObservedTurn(ledger, internal, item, meta, true, failure ?? "Claude Code 执行失败，请检查电脑端");
        }
        if (update.claude) {
          if (prompt?.turnId) delete meta.awaitingTurnStart;
          if (!meta.guidanceId && update.claude.type === "finished" && update.claude.turnId === prompt?.turnId &&
              update.claude.answered && update.claude.summary) {
            item.summary = workerDisplayText(update.claude.summary, meta).slice(0, 1024);
          }
          await this.#saveInternalState(internal);
        }
        if (meta.activeQuestion) {
          if (delivery && !prompt?.localWait && prompt?.accepted && prompt.turnId && prompt.answered) {
            await this.#answerQuestion(ledger, internal, item, delivery);
          }
          return;
        }
        // Only an explicit local-interaction snapshot can retire a legacy,
        // unkeyed placeholder; an ordinary turn.finished must not clear it.
        if (update.localWait !== undefined && update.pendingPrompt === null && !update.turnCompleted &&
            meta.approval?.requestId === "") this.#clearApproval(item, meta);
        if (update.reconcileApprovals || update.pendingPrompt || update.pendingPrompt === null) await this.#routeApproval(ledger, internal, item, meta, update);
        if (item.pendingAction || meta.approval) return;
        if (prompt?.localWait || update.localWait === true || (update.localWait !== false && item.pendingPrompt === CLAUDE_LOCAL_WAIT)) {
          item.status = "needs_you";
          item.pendingPrompt = CLAUDE_LOCAL_WAIT;
          return this.#commitEvent(ledger, internal, item);
        }
        if (item.pendingPrompt === CLAUDE_LOCAL_WAIT) {
          item.pendingPrompt = null;
          item.status = "running";
          await this.#commitEvent(ledger, internal, item);
        }
        if (prompt?.accepted && prompt.turnId && prompt.answered) {
          if (prompt.report) {
            await this.#workerReceipt({ action: "worker-done", flags: { item: item.id, token: meta.workerToken, outcome: "succeeded",
              ...(meta.guidanceId ? { guidance: meta.guidanceId } : {}),
              summary: prompt.report.summary, ...(prompt.report.verdict ? { verdict: prompt.report.verdict } : {}) } });
            return;
          }
          // An authenticated answer can lack a displayable summary. Unlike an
          // inferred idle, it still proves that the correlated main turn ran.
          if (!delivery) return this.#finishObservedTurn(ledger, internal, item, meta, false, item.summary || "Claude Code 已答复");
        }
        return;
      }
      if (meta.activeQuestion && update.status !== "error") return;
      if ((update.turnStarted || (!meta.turnId && update.status === "running")) && update.turnId && update.turnId !== meta.turnId) {
        this.#cancelEdges(item, meta.approval ? "idle" : undefined);
        meta.previousTurns = previousWorkerTurns(meta);
        if (meta.turnId) delete meta.pendingReport;
        if (meta.approval) delete meta.inferredIdle;
        meta.turnId = update.turnId;
        if (meta.interrupted && meta.awaitingTurnStart && item.status === "needs_you" && !meta.approval && !item.pendingAction) {
          item.status = "running";
          item.pendingPrompt = null;
          recordActivity(item, "已在原会话继续");
        }
        delete meta.finished;
        delete meta.awaitingTurnStart;
        await this.#commitEvent(ledger, internal, item);
      }
      if (update.turnId && meta.turnId && update.turnId !== meta.turnId) return;
      // Intervention is not a settlement or a request to replay the prompt.
      // A duplicate live patch or trailing idle belongs to the retired turn.
      if (update.turnCancelled && update.turnId) {
        this.#cancelEdges(item, meta.approval ? "idle" : undefined);
        awaitNextWorkerTurn(meta, update.turnId);
        if (!meta.approval && (!item.pendingAction || meta.inferredIdle)) {
          item.status = "needs_you";
          item.pendingAction = null;
          item.pendingPrompt = INTERRUPTED_PROMPT;
          recordActivity(item, "本轮已中断");
        }
        return this.#commitEvent(ledger, internal, item);
      }
      if (update.status || update.turnStarted || update.turnCompleted) {
        this.#progress.get(update.runtimeId)?.sync(!update.turnCompleted && (update.status === "running" || !!update.turnStarted));
      }
      if (update.status === "error") {
        this.#cancelEdges(item);
        if (meta.approval) this.#clearApproval(item, meta);
        delete meta.pendingReport;
        delete meta.activeQuestion;
        item.pendingAction = null;
        return this.#finishObservedTurn(ledger, internal, item, meta, true, update.lastAssistantSummary);
      }
      if (update.status === "offline") {
        this.#cancelEdges(item, "idle");
        this.#cancelEdges(item, "approval");
        this.#afterEdge(item, meta, "offline", async () => {
          if (this.#callbacks?.runtimeStatus(item.runtimeId, item.sessionId) !== "offline") return;
          const key = eventKey("offline", item.sessionId, item.round, meta.turnId);
          await this.#publish(ledger, "blocked", item.id, key, `任务 ${item.id} 的子会话已离线，请在工作台检查连接。`);
        });
        return;
      }
      if (update.online || update.status === "running" || update.status === "idle" || update.turnStarted) {
        this.#cancelEdges(item, "offline");
      }
      // An unkeyed heartbeat cannot establish a new turn after an interruption.
      if ((update.status === "running" || update.turnStarted) && !(meta.interrupted && meta.awaitingTurnStart)) {
        this.#cancelEdges(item, "idle");
        this.#sawRunning.add(item);
        if (meta.inferredIdle && item.status === "needs_you" && !meta.approval &&
            (!item.pendingAction || item.pendingAction.requestId.startsWith("receipt-"))) {
          delete meta.inferredIdle;
          item.pendingAction = null;
          item.status = "running";
          item.pendingPrompt = null;
          await this.#commitEvent(ledger, internal, item);
        }
        if (meta.awaitingTurnStart || meta.finished) {
          delete meta.awaitingTurnStart;
          delete meta.finished;
          await this.#saveInternalState(internal);
        }
      }
      if (update.online || update.reconcileApprovals || update.pendingPrompt || (update.pendingPrompt === null && meta.approval)) {
        await this.#routeApproval(ledger, internal, item, meta, update);
        if (update.reconcileApprovals || update.pendingPrompt) return;
      }
      if (meta.approval || item.pendingAction) return;
      if (meta.awaitingTurnStart && meta.previousTurns?.length && !update.turnId) return;
      if (update.turnCompleted) {
        if (update.turnId) meta.turnId = update.turnId;
        // Only an explicit turn receipt can supply a fallback result. Metadata
        // (even if it contains prose) is never proof of a successful task.
        // A same-second continuation can still see the interrupted answer in its transcript window.
        const summary = meta.invalidReceipt || meta.inferredIdle || (meta.interrupted && meta.workerToken) ? "" :
          workerDisplayText(update.lastAssistantSummary?.trim() || "", meta).slice(0, 1024) || meta.finished?.summary || "";
        const running = update.status === "running" || this.#callbacks?.runtimeStatus(item.runtimeId, item.sessionId) === "running";
        // Keep the existing explicit-receipt path for sessions with no observed
        // running edge. A late patch must not bypass or reset an armed deadline.
        if (!running && summary && !this.#sawRunning.has(item) && !meta.finished && !this.#edgeTimers.get(item)?.has("idle")) {
          return this.#finishObservedTurn(ledger, internal, item, meta, false, summary);
        }
        if (meta.finished?.summary !== summary) {
          meta.finished = { summary };
          await this.#saveInternalState(internal);
        }
        if (running) return;
      }
      if ((!update.turnCompleted && update.status !== "idle") || (!this.#sawRunning.has(item) && !meta.finished)) return;
      this.#afterEdge(item, meta, "idle", async () => {
        if (this.#callbacks?.runtimeStatus(item.runtimeId, item.sessionId) !== "idle" ||
            meta.approval || item.pendingAction || item.status !== "running") return;
        const requests = await this.#approvals(item);
        if (requests?.length) await this.#routeApproval(ledger, internal, item, meta, {}, requests);
        if (this.#disposed || !ledger.enabled || meta.approval || item.status !== "running" ||
            this.#callbacks?.runtimeStatus(item.runtimeId, item.sessionId) !== "idle") return;
        await this.#finishObservedTurn(ledger, internal, item, meta, false, meta.finished?.summary);
      });
    });
  }

  #offerReceipt(item: BotDispatchItem, meta: PersistedItemMeta, reason?: string) {
    meta.inferredIdle = true;
    item.status = "needs_you";
    const retry = item.origin !== "watched" && !meta.guidanceId && !!meta.workerToken && !!item.runtimeId && !!item.sessionId;
    item.pendingPrompt = reason ?? (meta.invalidReceipt ? "本轮回执格式有误，未被接受。" : "尚未收到本轮有效回执。") +
      (retry ? "可请求原子会话仅补交已有结果，或打开会话检查。" : "请打开原会话检查结果。");
    item.pendingAction = retry ? {
      requestId: `receipt-${randomUUID()}`, kind: "select", title: item.title,
      prompt: item.pendingPrompt, createdAt: Date.now(),
      options: [{ id: "resubmit_receipt", label: "重新提交回执", tone: "primary" }],
    } : null;
  }

  async #finishObservedTurn(ledger: PersistedBotLedger, internal: PersistedBotInternalState, item: BotDispatchItem,
    meta: PersistedItemMeta, failed: boolean, summary?: string | null) {
    this.#cancelEdges(item);
    delete meta.finished;
    // Neither turn prose nor a receipt-only re-prompt proves that queued guidance ran.
    if (!failed && (!summary || meta.guidanceId || meta.receiptRequired || meta.invalidReceipt || meta.inferredIdle || ledger.dispatchLinks?.[item.id]?.dependencyKind === "review")) {
      if (item.status === "needs_you") return;
      this.#offerReceipt(item, meta);
      recordActivity(item, meta.invalidReceipt ? "回执格式有误" : "未收到有效回执");
      await this.#commitEvent(ledger, internal, item);
      await this.#publish(ledger, "blocked", item.id, meta.turnId ?? String(item.round), `任务 ${item.id} 未收到有效回执，请在工作台处理。`);
      return;
    }
    if (item.origin !== "watched" && !await this.#rememberDispatchResult(ledger, internal, item, meta, !failed)) return;
    delete meta.inferredIdle;
    const now = Date.now();
    item.status = failed ? "failed" : "completed";
    item.pendingPrompt = null;
    item.summary = summary == null ? null : workerDisplayText(summary.trim(), meta).slice(0, 1024);
    ledger.settling = item.id;
    recordActivity(item, failed ? "执行失败" : "回合结束");
    const autoReleaseAt =
      item.origin !== "watched" &&
      !this.#delivery(ledger, item.id) &&
      !meta.keepOpen &&
      this.#autoReleaseMs > 0 &&
      item.runtimeId
        ? now + this.#autoReleaseMs
        : undefined;
    if (autoReleaseAt !== undefined) {
      meta.autoReleaseAt = autoReleaseAt;
      this.#scheduleAutoRelease(item.id, this.#autoReleaseMs);
    }
    await this.#commitEvent(ledger, internal, item);
    await appendJournalEntry(this.#homeDir, { ...item, summary: null }).catch(() => false);
    await this.#settled(ledger, internal, item, null);
  }

  /**
   * Loopback `/v1/bot/rpc` handler strictly scoped to isolated worker callbacks (`worker-ask`, `worker-done`).
   * All foreman actions run in-process via typed Pi Core tools.
   */
  handleLoopbackRpc(body: unknown) {
    return this.#serialize(() => this.#workerReceipt(body));
  }

  async #workerReceipt(body: unknown): Promise<{ ok: boolean; text?: string; error?: string; data?: unknown }> {
    const req =
      body && typeof body === "object"
        ? (body as { botId?: unknown; action?: unknown; flags?: Record<string, string>; rest?: string[] })
        : {};
    if (req.botId !== undefined && req.botId !== this.#botId) return { ok: false, error: "Wrong worker bot" };
    const action = typeof req.action === "string" ? req.action : "";
    const flags = req.flags && typeof req.flags === "object" ? req.flags : {};
    if (!Object.values(flags).every(value => typeof value === "string")) return { ok: false, error: "Invalid flags" };
    const rest = Array.isArray(req.rest) ? req.rest.map(String) : [];

    if (action !== "worker-ask" && action !== "worker-done") {
      return { ok: false, error: `Unsupported loopback Bot RPC action '${action || "(empty)"}': only 'worker-ask' and 'worker-done' are accepted in Bot v2.` };
    }
    const itemId = (flags.item ?? rest[0] ?? "").trim();
    const text = ((action === "worker-ask" ? flags.question : flags.summary) ?? (flags.item ? rest : rest.slice(1)).join(" ")).trim();
    if (!itemId || (action === "worker-ask" && !text)) {
      return { ok: false, error: action === "worker-ask"
        ? 'Usage: worker-ask --item <itemId> --question "<text>" [--options "A|B"]'
        : 'Usage: worker-done --item <itemId> [--outcome succeeded|failed] --summary "<text>"' };
    }
    const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
    const item = ledger.items.find(i => i.id === itemId);
    if (!item) return { ok: false, error: `Unknown item: ${itemId}` };
    const meta = internal.itemMeta[item.id];
    const d = this.#delivery(ledger, item.id);
    const isPeer = d?.pair?.reviewerId === item.id;
    if (!meta?.workerToken || flags.token !== meta.workerToken) return { ok: false, error: "Invalid worker token" };
    if (!ledger.enabled || !this.#canManageItem(ledger, item)) return { ok: false, error: "Bot or task unavailable" };
    if (meta.interrupted && meta.awaitingTurnStart) return { ok: false, error: "等待原会话继续执行" };
    const receiptPending = meta.inferredIdle && item.pendingAction?.requestId.startsWith("receipt-");
    const reportingDuringApproval = action === "worker-done" && meta.approval && item.pendingAction?.kind === "approval";
    if (d && (isPeer !== Boolean(d.pair?.waiting) || d.phase !== "working" || (item.pendingAction && !receiptPending && !reportingDuringApproval))) {
      return { ok: false, error: "Invalid or stale delivery callback" };
    }

    if (action === "worker-ask") {
      const question = workerDisplayText(text, meta);
      if (item.agentKind === "claude" && (item.status === "completed" || item.status === "failed")) {
        return { ok: false, error: "Claude Code 任务已结算" };
      }
      if (meta.reportedOutcome || meta.activeQuestion || meta.approval || (item.status !== "running" && !meta.inferredIdle)) {
        return { ok: true, text: "Already handled" };
      }
      const options = (flags.options ?? "").split("|").map(o => o.trim()).filter(Boolean).map(o => workerDisplayText(o, meta));
      if (options.length > 6 || options.some(o => o.length > 120) || question.length > 2048) return { ok: false, error: "问题或选项过长" };
      const data = { owner: d?.requirement ?? meta.contract?.requirement, task: meta.taskPrompt, question, options };
      const response = await this.#background.run(signal => this.#coreEngine.reviewJson(questionPrompt, data, signal), this.#backgroundTimeoutMs);
      const decision = questionDecision(response, question, options);
      if (decision?.kind === "forbidden") {
        return { ok: false, error: "不要合并或清理工作树。按原需求完成自测并交卷，Host 会独立核验。" };
      }
      // A receipt, owner stop, native approval, or a parallel ask may have won.
      if (meta !== internal.itemMeta[item.id] || meta.workerToken !== flags.token || meta.reportedOutcome || meta.activeQuestion || meta.approval ||
          !ledger.items.includes(item) || !ledger.enabled || !this.#canManageItem(ledger, item) || this.#disposed ||
          (item.status !== "running" && !meta.inferredIdle) || d !== this.#delivery(ledger, item.id) || (d && d.phase !== "working")) {
        return { ok: false, error: "问题已失效" };
      }
      const choice = decision?.kind === "detail" && !isPeer && d?.contract?.scope === "implement" &&
        d.contract.risk === "routine" ? decision.choice : undefined;
      this.#cancelEdges(item);
      delete meta.inferredIdle;
      delete meta.finished;
      this.#cancelAutoRelease(item.id);
      internal.itemMeta[item.id] = {
        workerToken: meta.workerToken,
        ...(meta.guidanceId ? { guidanceId: meta.guidanceId } : {}),
        ...(meta.receiptRequired ? { receiptRequired: true } : {}),
        // The question's own idle may still be needed to route a managed reply.
        ...(meta.turnId ? { turnId: meta.turnId } : {}),
        ...(meta.previousTurns ? { previousTurns: meta.previousTurns } : {}),
        ...(meta?.taskPrompt ? { taskPrompt: meta.taskPrompt } : {}),
        ...(meta.contract ? { contract: meta.contract } : {}),
        ...(meta?.keepOpen ? { keepOpen: true } : {}),
        ...(meta?.claudePrompt ? { claudePrompt: meta.claudePrompt } : {}),
        activeQuestion: { question, ...(options.length > 0 ? { options } : {}), ...(choice !== undefined ? { choice } : {}) },
      };
      const askNow = Date.now();
      item.status = "needs_you";
      item.pendingPrompt = (options.length > 0 ? `${question} [${options.join(" / ")}]` : question).slice(
        0,
        512,
      );
      item.pendingAction = {
        requestId: `ask-${randomBytes(4).toString("hex")}`,
        kind: options.length > 0 ? "select" : "worker_ask",
        title: item.title,
        prompt: question.slice(0, 2048),
        options:
          options.length > 0
            ? options.map((opt, idx) => ({
                id: opt,
                label: opt,
                tone: idx === 0 ? ("primary" as const) : ("default" as const),
              }))
            : [
                { id: "approve_once", label: "按默认方案继续", tone: "primary" as const },
                { id: "reject", label: "暂停等待说明", tone: "danger" as const },
              ],
        allowsFreeform: true,
        createdAt: askNow,
      };
      recordActivity(item, "工人提问 · 待答复");
      item.updatedAt = askNow;
      await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
      this.#notify(await this.read());
      await this.#publish(ledger, "decision", item.id, item.pendingAction.requestId, `任务 ${item.id} 需要你回答问题，请在工作台选择或回复。`);
      return {
        ok: true,
        text: `Question delivered to Orbis Bot for [${item.id}]; end your turn now and wait for reply.`,
        data: { itemId: item.id, question, options },
      };
    }

    // Authentication and coverage are independent: an earlier prompt can ask
    // for help, but cannot settle requirements the worker has not received.
    const coversLatest = flags.guidance === meta.guidanceId;
    const summary = workerDisplayText(text, meta);
    if (!summary || ((flags.outcome || d) && flags.outcome !== "succeeded" && flags.outcome !== "failed")) {
      // Never attribute unauthenticated traffic (including a previous turn) to this card.
      if (coversLatest && !meta.reportedOutcome && !meta.approval && !meta.activeQuestion &&
          (item.status === "running" || meta.inferredIdle)) {
        meta.invalidReceipt = true;
        if (item.status === "needs_you" && meta.inferredIdle) {
          this.#offerReceipt(item, meta);
          await this.#commitEvent(ledger, internal, item);
        } else await this.#saveInternalState(internal);
      }
      return { ok: false, error: !summary ? "Missing worker summary" : "Invalid outcome" };
    }
    if (!coversLatest) {
      if (!meta.guidanceId) return { ok: false, error: "Unexpected worker guidance" };
      if (meta.reportedOutcome || meta.activeQuestion || (item.status !== "running" && !meta.inferredIdle)) {
        return { ok: true, text: "Already handled" };
      }
      return { ok: true, text: "收到此前指令的回执，任务仍有追加指导，尚未结项。请按最新指导完成后使用该条交卷命令。" };
    }
    const outcome = flags.outcome === "failed" ? "failed" : "succeeded";
    const verdict = flags.verdict === "approve" || flags.verdict === "request_changes" ? flags.verdict : undefined;
    if (item.agentKind === "claude" && item.origin !== "watched") {
      if (item.status === "completed" || item.status === "failed") {
        return (item.status === "completed") === (outcome === "succeeded")
          ? { ok: true, text: "Claude Code 任务已结算" }
          : { ok: false, error: "不能用迟到的交卷更改已结算的 Claude Code 任务" };
      }
      const awaitingOnlyReceipt = meta.inferredIdle && !meta.approval && !meta.activeQuestion && !item.pendingAction;
      if (outcome === "succeeded" && !(meta.claudePrompt?.accepted && meta.claudePrompt.turnId && meta.claudePrompt.answered &&
          !meta.claudePrompt.localWait && (!item.pendingPrompt || awaitingOnlyReceipt))) {
        const prompt = meta?.claudePrompt;
        if (!prompt || !flags.token || meta?.activeQuestion) return { ok: false, error: "Claude Code 任务消息尚未确认" };
        // A tool invocation usually precedes turn.complete, and can even
        // precede the submit receipt. A report is not proof of either.
        prompt.report ??= { summary: summary.slice(0, 1024), ...(verdict ? { verdict } : {}) };
        await this.#saveInternalState(internal);
        return { ok: true, text: `已记录 [${item.id}] 交卷，等待 Claude Code 确认本轮执行结果` };
      }
    }
    // The registry can already contain a request while its notification is
    // still waiting for the same serialized commit as this receipt.
    const live = item.agentKind !== "claude" && !meta.reportedOutcome && !meta.activeQuestion
      ? await this.#approvals(item) : undefined;
    if (!d && (meta.reportedOutcome || meta.activeQuestion || (item.status !== "running" && item.status !== "needs_you"))) {
      return { ok: true, text: "Already handled" };
    }
    if (meta.pendingReport || ((!d || outcome === "failed") && (meta.approval || live?.length))) {
      meta.pendingReport ??= { outcome, summary: summary.slice(0, 1024), ...(verdict ? { verdict } : {}) };
      await this.#saveInternalState(internal);
      await this.#routeApproval(ledger, internal, item, meta, {}, live);
      return { ok: true, text: meta.pendingReport ? "交卷已记录，原会话仍有待处理请求" : "交卷已处理" };
    }
    return this.#applyReport(ledger, internal, item, { outcome, summary, ...(verdict ? { verdict } : {}) }, live);
  }

  // Deferred receipts follow exactly the same delivery checks and failure path as immediate ones.
  async #applyReport(ledger: PersistedBotLedger, internal: PersistedBotInternalState, item: BotDispatchItem,
    flags: NonNullable<PersistedItemMeta["pendingReport"]>, live?: BotPendingApproval[]) {
    const { outcome, summary, verdict } = flags;
    const meta = internal.itemMeta[item.id]!;
    const d = this.#delivery(ledger, item.id);
    if (d) {
      const isPeer = item.id === d.pair?.reviewerId;
      if (meta.inferredIdle) {
        this.#cancelEdges(item, "idle");
        delete meta.awaitingTurnStart;
        delete meta.inferredIdle;
        delete meta.invalidReceipt;
        if (!meta.approval) {
          item.pendingAction = null;
          item.pendingPrompt = null;
          item.status = "running";
        }
        await this.#saveInternalState(internal);
      }
      if (flags.outcome === "failed") {
        await this.#pauseDelivery(ledger, item, d, "工人报告失败，待处理");
      } else {
        d.phase = "submitted";
        item.activitySummary = "已交卷 · 等待会话空闲后独立核验";
        try {
          this.#checkGrant(ledger, item.repoPath, d);
          const head = await assertWorkspace(d);
          if (d.phase !== "submitted" || this.#delivery(ledger, item.id) !== d) return { ok: false, error: "交卷已失效" };
          if (isPeer && d.pair) {
            const { reviewer } = this.#pair(ledger, d);
            if (head !== d.submitted || (flags.verdict !== "approve" && flags.verdict !== "request_changes")) {
              throw new BotError("审查未绑定写入提交或未给出明确结论");
            }
            d.pair.review = { head, verdict: flags.verdict, summary: summary.slice(0, 512) };
            reviewer.verdict = flags.verdict;
            reviewer.summary = d.pair.review.summary;
            reviewer.activitySummary = "已交审查意见 · 等待总管核验";
          } else {
            d.submitted = head;
            if (head === d.start) d.report = summary.slice(0, 2000);
          }
        } catch { if (d.phase === "submitted") await this.#pauseDelivery(ledger, item, d, "无法核对授权、交卷提交或审查结论"); }
      }
      await this.#commitEvent(ledger, internal, item);
      if (d.phase === "submitted") {
        if (meta.approval || live?.length) await this.#routeApproval(ledger, internal, item, meta, {}, live);
        if (!meta.approval && d.phase === "submitted") await this.#startDelivery(ledger, ledger.items.find(i => i.id === d.pair?.id) ?? item, d);
      }
      return { ok: true, text: `收到交卷 [${item.id}]；仅 Host 独立核验后可结项。` };
    }
    if (meta.reportedOutcome || meta.activeQuestion || (item.status !== "running" && item.status !== "needs_you")) {
      return { ok: true, text: "Already handled" };
    }
    const reviewLink = ledger.dispatchLinks?.[item.id];
    if (reviewLink?.dependencyKind === "review" && outcome === "succeeded") {
      if (!verdict) return { ok: false, error: "只读审查需要明确的 verdict" };
      try { await this.#reviewSource(ledger, item.repoPath, reviewLink); }
      catch { return { ok: false, error: "原审查成果已变化，不能确认本轮审查" }; }
      if (internal.itemMeta[item.id] !== meta || !this.#canManageItem(ledger, item) || !["running", "needs_you"].includes(item.status)) {
        return { ok: false, error: "审查已失效" };
      }
      reviewLink.verdict = verdict;
    }
    if (meta.approval) this.#clearApproval(item, meta);
    return await this.#settleWorkerReport(ledger, internal, item, outcome, summary, verdict);
  }

  async #settleWorkerReport(
    ledger: PersistedBotLedger, internal: PersistedBotInternalState, item: BotDispatchItem,
    outcome: "succeeded" | "failed", summary: string, explicitVerdict?: BotCollabVerdict,
  ) {
    const meta = internal.itemMeta[item.id]!;
    if (!await this.#rememberDispatchResult(ledger, internal, item, meta, outcome === "succeeded")) {
      return { ok: false, error: "交卷已失效" };
    }
    this.#cancelEdges(item);
    const now = Date.now();
    item.status = outcome === "failed" ? "failed" : "completed";
    item.pendingPrompt = null;
    item.pendingAction = null;
    item.summary = summary.slice(0, 1024);

    delete meta.finished;
    delete meta.inferredIdle;
    delete meta.invalidReceipt;
    ledger.settling = item.id;
    recordActivity(item, outcome === "failed" ? "工人报告失败" : "已交卷");
    const keepOpen = meta?.keepOpen === true;
    const autoReleaseAt =
      !keepOpen && this.#autoReleaseMs > 0 && item.runtimeId ? now + this.#autoReleaseMs : undefined;
    if (outcome === "succeeded" && meta.handoff && !item.pipelineGroupId) {
      const ws = meta.handoff;
      try {
        const { head, detail } = await inspectRetainedWorkspace(ws);
        if (meta.handoff !== ws || !ledger.projectDirs?.includes(ws.repo)) throw new BotError("授权范围发生变化");
        const restricted = !validContract(ws.contract) || ws.contract.scope !== "implement" || ws.contract.requirement !== ws.requirement;
        if (!restricted && head !== ws.start) ws.submitted = head;
        meta.result = `${detail}。${restricted ? "按原要求保留" : "没有主分支写入授权"}，未合入。`;
      } catch (err) {
        delete meta.handoff;
        meta.result = `未合入，保留现场：${err instanceof Error ? err.message : "无法核实交卷来源"}`;
      }
      item.activitySummary = meta.result = meta.result.slice(0, 256);
    }
    internal.itemMeta[item.id] = {
      ...meta, awaitingTurnStart: false,
      reportedOutcome: outcome,
      ...(autoReleaseAt !== undefined ? { autoReleaseAt } : {}),
    };
    if (autoReleaseAt !== undefined) {
      this.#scheduleAutoRelease(item.id, this.#autoReleaseMs);
    }

    // Publish the cleared action before any dependent launch or verification can block.
    await this.#commitEvent(ledger, internal, item);
    await appendJournalEntry(this.#homeDir, { ...item, summary: null }).catch(() => false);
    await this.#settled(ledger, internal, item, explicitVerdict ?? null);
    return {
      ok: true,
      text: `Reported worker-done (${outcome}) for [${item.id}]`,
      data: { itemId: item.id, outcome, autoReleaseAt: autoReleaseAt ?? null },
    };
  }

  /** host.bot.v2: 0-Token non-invasive watch/unwatch for an external coding session on this computer. */
  async watchExternalSession(input: {
    runtimeId: string;
    watch: boolean;
  }): Promise<{ status: HostBotResultStatus; message?: string; snapshot: HostBotSnapshot }> {
    if (isBotRuntimeId(input.runtimeId)) {
      return { status: "error", message: "不能将 Bot 自身加入外部跟踪", snapshot: await this.read() };
    }
    const ledger = await this.#loadLedgerWithWatches();
    // Resolve the external session outside the ledger queue. Its cwd is evidence,
    // not a pre-approved grant: admission and dedup use the last committed scope.
    const cb = this.#callbacks;
    const sessions = input.watch && cb ? await cb.listSessions().catch(() => [] as readonly BotSessionSummary[]) : [];
    const session = sessions.find(s => s.runtimeId === input.runtimeId);
    const matched = session && { ...session };
    // Do not run repository discovery in an unauthorized directory, even for a
    // request that will subsequently fail its final check in the queue.
    if (input.watch) await this.#ledgerTail;
    const repoPath = matched?.cwd && isAbsolute(matched.cwd) && this.#isPathWithinProjectScope(matched.cwd, ledger)
      ? await this.#normalizeRepoDirectory(matched.cwd) : null;
    const result = await this.#queueLedgerWrite<{ status: HostBotResultStatus; message?: string }>(async () => {
      const pending = [...this.#pendingWatches.keys()].find(i => i.runtimeId === input.runtimeId ||
        (matched && i.sessionId === matched.sessionId && i.agentKind === matched.agentKind));
      if (pending && input.watch) return { status: "error", message: "会话身份尚未确认，请刷新后重试" };
      const existing = ledger.items.find(i => i.runtimeId === input.runtimeId) ?? pending;
      if (!input.watch) {
        if (!existing) return { status: "unchanged" };
        if (existing.origin !== "watched") return { status: "error", message: "工作树任务请通过结项或清理移出" };
        const remaining = new Map(this.#pendingWatches);
        remaining.delete(existing);
        await this.#commitLedger(ledger, {}, items => items.filter(i => i !== existing), remaining);
        return { status: "applied", message: "已取消跟踪，原会话继续运行" };
      }
      if (!matched?.cwd || !isAbsolute(matched.cwd) || isBotRuntimeId(matched.sessionId) || this.#isInsideBotHome(matched.cwd)) {
        return { status: "error", message: "无法确认外部会话目录" };
      }
      if (!this.#isPathWithinProjectScope(matched.cwd, ledger)) {
        return { status: "error", message: `该会话目录不在当前项目 Bot 的管辖范围内（已绑定：${(ledger.projectDirs ?? []).join(", ")}）` };
      }
      if (!repoPath) return { status: "error", message: "无法确认外部会话目录" };
      // Admission may have waited behind a rename or Git discovery. Reject a
      // changed identity/location instead of binding stale directory evidence.
      const live = await cb?.listSessions();
      if (!live?.some(s => s.runtimeId === input.runtimeId && s.sessionId === matched.sessionId &&
          s.agentKind === matched.agentKind && s.cwd === matched.cwd)) {
        return { status: "error", message: "会话或目录已变更，请刷新后重试" };
      }
      const prior = existing ?? ledger.items.find(i => i.origin === "watched" &&
        i.sessionId === matched.sessionId && i.agentKind === matched.agentKind);
      if (prior) {
        if (prior.origin !== "watched") return { status: "unchanged" };
        const refreshed = this.#currentWatch(prior, live);
        if (refreshed === prior) return { status: "unchanged" };
        await this.#commitLedger(ledger, {}, items => items.flatMap(i => i === prior ? refreshed ?? [] : i));
        return refreshed ? { status: "applied" } : { status: "error", message: "会话身份已变更，请刷新后重试" };
      }
      const now = Date.now();
      const watchedItem: BotDispatchItem = {
        id: `watch-${randomBytes(4).toString("hex")}`,
        title: (matched.title.trim() || basename(matched.cwd) || `跟踪会话 ${input.runtimeId}`).slice(0, 256),
        repoPath,
        cwd: matched.cwd,
        branch: null,
        agentKind: matched.agentKind,
        sessionId: matched.sessionId,
        runtimeId: input.runtimeId,
        status: matched.status === "needs_you" ? "needs_you" : "running",
        summary: null,
        pendingPrompt: null,
        createdAt: now,
        updatedAt: now,
        origin: "watched",
        round: 1,
        activitySummary: "跟踪中",
      };
      await this.#commitLedger(ledger, {}, items => [watchedItem, ...items].slice(0, MAX_ITEMS));
      return { status: "applied", message: "已加入工作台跟踪" };
    });
    const snapshot = await this.read();
    if (result.status === "applied") this.#notify(snapshot);
    return { ...result, snapshot };
  }

  /** host.bot.v2: 0-Token idempotent response from Decision Dock directly to target worker/watched session. */
  respondPendingAction(input: {
    itemId: string; actionRequestId: string; decision: HostBotRespondDecision; optionId?: string; note?: string;
  }) {
    return this.#serialize(() => this.#respond(input));
  }

  async #respond(input: {
    itemId: string;
    actionRequestId: string;
    decision: HostBotRespondDecision;
    optionId?: string;
    note?: string;
  }): Promise<{ status: HostBotResultStatus; message?: string; snapshot: HostBotSnapshot }> {
    const [ledger, internal] = await Promise.all([this.#loadLedgerWithWatches(), this.#loadInternalState()]);
    const item = ledger.items.find((i) => i.id === input.itemId);
    if (!item) {
      return { status: "already_resolved", message: "该任务已结项或已在电脑端处理", snapshot: await this.read() };
    }
    const unavailable = async () => ({ status: "already_resolved" as const, message: "此会话已不在当前工作台", snapshot: await this.read() });
    if (!this.#canManageItem(ledger, item)) return unavailable();
    const pending = item.pendingAction;
    if (item.status !== "needs_you" || (pending && pending.requestId !== input.actionRequestId)) {
      return { status: "already_resolved", message: "已在电脑端处理", snapshot: await this.read() };
    }

    const delivery = this.#delivery(ledger, item.id);
    const meta = internal.itemMeta[item.id];
    if (pending?.requestId.startsWith("receipt-")) {
      const cb = this.#callbacks;
      const { runtimeId, sessionId, agentKind } = item;
      if (input.decision !== "select" || input.optionId !== "resubmit_receipt" || !ledger.enabled ||
          !meta?.inferredIdle || !meta.workerToken || meta.guidanceId || meta.approval || meta.activeQuestion || meta.reportedOutcome ||
          !cb || !runtimeId || !sessionId || item.origin === "watched") return unavailable();
      if (delivery) {
        if (delivery.phase !== "working" || (delivery.pair?.reviewerId === item.id) !== Boolean(delivery.pair?.waiting)) return unavailable();
        try { this.#checkGrant(ledger, item.repoPath, delivery); } catch { return unavailable(); }
      }
      // Same round, token, native session and checked directory. Do not activate a
      // replacement session, replay the task, or treat delivery of this message as success.
      const idle = cb.runtimeStatus(runtimeId, sessionId) === "idle";
      const sent = idle && await cb.sendPrompt({ runtimeId, sessionId, agentKind, ...workerGuard(meta), expectedCwd: item.cwd,
        text: renderWorkerReceiptPrompt(this.#binPath, item.id, meta.workerToken),
      }).catch(() => false);
      if (item.pendingAction !== pending || !this.#canManageItem(ledger, item)) return unavailable();
      if (!sent) {
        this.#offerReceipt(item, meta, idle ? "补交请求未送达，请检查原会话后重试。" : "原会话离线或仍在运行，请等会话空闲后重试。");
        await this.#commitEvent(ledger, internal, item);
        return { status: "error", message: item.pendingPrompt!, snapshot: await this.read() };
      }
      this.#cancelEdges(item);
      awaitNextWorkerTurn(meta);
      delete meta.invalidReceipt;
      item.status = "running";
      item.pendingAction = null;
      item.pendingPrompt = null;
      recordActivity(item, "已请求补交，等待有效回执");
      await this.#commitEvent(ledger, internal, item);
      // A successful handoff need not start a turn. Recheck once, never resend.
      this.#afterEdge(item, meta, "idle", async () => {
        if (meta.inferredIdle && meta.awaitingTurnStart && item.status === "running" && !item.pendingAction && !meta.approval &&
            this.#callbacks?.runtimeStatus(runtimeId, sessionId) === "idle") {
          await this.#finishObservedTurn(ledger, internal, item, meta, false);
        }
      });
      return { status: "applied", message: "已请求原会话补交回执", snapshot: await this.read() };
    }
    if (delivery?.phase === "blocked") {
      if (!pending || !pending.requestId.startsWith("delivery-")) return { status: "error", snapshot: await this.read() };
      if (input.decision === "reject" || (input.decision === "select" && input.optionId === "reject")) {
        return this.handleControl({ action: "stop_worker", itemId: item.id });
      }
      if (input.decision !== "approve_once" && !(input.decision === "select" && input.optionId === "approve_once")) {
        return { status: "error", snapshot: await this.read() };
      }
      if (delivery.withdrawn || delivery.epoch !== ledger.decisionEpoch) return { status: "error", message: "旧授权无效，请重新派单", snapshot: await this.read() };
      // Only a previously advertised legacy confirmation can consume a
      // one-shot grant. A new stop-only blocker is not an approval prompt.
      if (!pending.options.some(o => o.id === "approve_once")) {
        return { status: "error", message: "这不是权限请求，保留现场", snapshot: await this.read() };
      }
      const confirmation = delivery.confirmation;
      delete delivery.confirmation;
      delivery.phase = "submitted";
      item.pendingAction = null;
      item.pendingPrompt = null;
      item.status = "running";
      await this.#startDelivery(ledger, ledger.items.find(i => i.id === delivery.pair?.id) ?? item, delivery, confirmation, true);
      return { status: "applied", snapshot: await this.read() };
    }
    if (!pending) {
      // Watches imported from a live session can predate a local action binding.
      // A native wait is not a grant: require one exact, still-live request.
      if (item.origin !== "watched" || meta?.approval || meta?.activeQuestion || input.decision === "select") return unavailable();
      const matches = (await this.#approvals(item))?.filter(r => r.requestId === input.actionRequestId);
      const target = matches?.length === 1 ? matches[0] : undefined;
      if (!target || requiresOriginalRequest(target) || !this.#callbacks?.respondApproval || !(await this.#canContactItem(ledger, item)) ||
          item.pendingAction || item.status !== "needs_you" || this.#callbacks.runtimeStatus(item.runtimeId, item.sessionId) === "offline") return unavailable();
      const res = await this.#bounded(async () => this.#callbacks?.respondApproval?.({ runtimeId: target.runtimeId,
        requestId: target.requestId, extensionId: target.extensionId,
        decision: input.decision === "reject" ? "deny" : "approve", reason: "工作台确认" }));
      return { status: res?.ok ? "applied" : "error", snapshot: await this.read() };
    }
    if (pending.kind === "approval") {
      const binding = meta?.approval;
      const live = await this.#approvals(item);
      const target = live?.find(r => binding && binding.key === approvalKey(item, r));
      if (!binding || !meta || !live || !this.#callbacks?.respondApproval ||
          this.#callbacks.runtimeStatus(item.runtimeId, item.sessionId) === "offline") {
        return { status: "error", message: "请在原会话中核对请求", snapshot: await this.read() };
      }
      if (!target || binding.phase !== "manual" || item.pendingAction !== pending) {
        if (!target && item.pendingAction === pending) {
          await this.#routeApproval(ledger, internal, item, meta, {}, live);
        }
        return { status: "already_resolved", snapshot: await this.read() };
      }
      if (input.decision === "select") {
        if (!target.mcpAlways || input.optionId !== DELEGATE_MCP_ALWAYS || !pending.options.some(o => o.id === input.optionId) ||
            pending.requestId !== `act-${binding.key}` || meta.handled?.includes(eventKey("review", binding.key)) ||
            !this.#canReview(ledger, item, target, target.mcpAlways)) return unavailable();
        if (this.#checking.has(binding.key)) return { status: "error", message: "正在核对另一项请求", snapshot: await this.read() };
        await this.#reviewApproval(ledger, internal, item, meta, target, { ...target.mcpAlways });
        return { status: "applied", snapshot: await this.read() };
      }
      if (!pending.options.length || requiresOriginalRequest(target)) return { status: "error", message: "请在原会话中核对请求", snapshot: await this.read() };
      if (!(await this.#canContactItem(ledger, item)) || meta.approval !== binding || item.pendingAction !== pending) return unavailable();
      binding.phase = "submitted";
      const res = await this.#bounded(async () => this.#callbacks?.respondApproval?.({ runtimeId: target.runtimeId,
        requestId: target.requestId, extensionId: target.extensionId,
        decision: input.decision === "reject" ? "deny" : "approve", reason: "工作台确认" }));
      if (!res?.ok) {
        binding.phase = "manual";
        return { status: "error", message: "未能处理，请在子会话确认", snapshot: await this.read() };
      }
      recordActivity(item, "已人工处理");
      await this.#routeApproval(ledger, internal, item, meta, { resolvedId: target.requestId });
    } else if (meta?.activeQuestion) {
      const note = input.note?.trim();
      const options = meta.activeQuestion.options;
      const index = input.optionId ? options?.indexOf(input.optionId) ?? -1 : -1;
      if (!note && (options || input.decision === "select") && index < 0) return unavailable();
      const message = note || options?.[index] || (input.decision === "reject" ? "暂停，等待调整" : "按默认方案继续");
      if (delivery) {
        // A dock answer is not a new task or an approval. The general-purpose
        // worker tool must not be able to reopen or replace a managed session.
        const sent = await this.#answerQuestion(ledger, internal, item, delivery, note || index < 0 ? message : `选择第 ${index + 1} 项`);
        return { status: sent ? "applied" : "error", snapshot: await this.read() };
      }
      const result = await this.#sendToWorkerFromTool({ itemId: item.id, message });
      if (!(result as { ok: boolean }).ok) return { status: "error", message: "子会话未收到答复", snapshot: await this.read() };
    } else return { status: "already_resolved", snapshot: await this.read() };
    const snap = await this.read();
    this.#notify(snap);
    return { status: "applied", snapshot: snap };
  }

  /** host.bot.v2: 0-Token deterministic control actions (settle, stop, worktree cleanup, memory undo, collab orchestration). */
  async handleControl(input: {
    action: HostBotControlAction;
    itemId?: string;
    groupId?: string;
    nodeId?: string;
    agentKind?: AgentKind;
    memoryEntry?: string;
    force?: boolean;
  }): Promise<{ status: HostBotResultStatus; message?: string; snapshot: HostBotSnapshot }> {
    const [ledger, internal] = await Promise.all([this.#loadLedgerWithWatches(), this.#loadInternalState()]);
    const now = Date.now();

    await this.#ledgerTail;
    if (input.action === "refresh_desk") {
      const snap = await this.read();
      this.#notify(snap);
      return { status: "applied", snapshot: snap };
    }

    if (input.action === "revoke_memory") {
      const entry = (input.memoryEntry ?? "").trim();
      if (!entry) {
        return { status: "error", message: "缺少需要撤回的记忆条目", snapshot: await this.read() };
      }
      await this.ensureHome();
      const current = await this.#readHomeFiles();
      const resolved = this.#resolveMemorySelection(current.memory, { entries: [entry] });
      if ("error" in resolved) {
        if (resolved.error.startsWith("未在 MEMORY.md 中找到")) {
          return { status: "unchanged", snapshot: await this.read() };
        }
        return { status: "error", message: resolved.error, snapshot: await this.read() };
      }
      const dropIndices = new Set(resolved.lines.map((l) => l.lineIndex));
      const curLines = current.memory.replace(/\r\n/g, "\n").split("\n");
      if (curLines.at(-1) === "") curLines.pop();
      const remaining = curLines.filter((_, idx) => !dropIndices.has(idx)).join("\n").trimEnd();
      const nextMemory = remaining ? `${remaining}\n` : "";
      internal.forgotten = recordForgottenDiff(current.memory, nextMemory, internal.forgotten);
      await writeAtomicFile(this.#memoryPath, nextMemory, 0o600);
      await this.#memoryHistory.append("bot", current.memory, nextMemory);
      await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
      const snap = await this.read();
      this.#notify(snap);
      return { status: "applied", message: "已撤回该条记忆并写入 14 天防回写保护", snapshot: snap };
    }

    if (
      input.action === "start_collab_group" ||
      input.action === "stop_collab_group" ||
      input.action === "retry_collab_node" ||
      input.action === "skip_collab_node" ||
      input.action === "approve_review_override" ||
      input.action === "select_race_winner" ||
      input.action === "cleanup_collab_group" ||
      input.action === "set_collab_node_agent" ||
      input.action === "attach_collab_reviewer"
    ) {
      if (!input.groupId) {
        return { status: "error", message: "缺少协作组编号", snapshot: await this.read() };
      }
      const groups = ledger.collabGroups ?? [];
      const gIdx = groups.findIndex((r) => r.group.groupId === input.groupId);
      if (gIdx < 0) {
        const cancelled = this.#cancelledGroups.some(c => c.record.group.groupId === input.groupId);
        return { status: "already_resolved", message: cancelled ? "协作组已取消" : "协作组已结项", snapshot: await this.read() };
      }
      const record = groups[gIdx]!;
      const managed = ledger.deliveries[record.group.groupId];
      if (input.action !== "stop_collab_group") {
        if (record.stopPending) return { status: "error", message: "请重试停止协作组", snapshot: await this.read() };
        if (managed?.pair) return { status: "error", message: "托管写审组不能跳过、改派、强制批准或清理", snapshot: await this.read() };
      }
      try {
        if (input.action === "start_collab_group") {
          // Recheck the current scope before mutating a draft created under an older scope.
          if (!this.#isPathWithinProjectScope(record.group.repoPath, ledger)) {
            return { status: "error", message: "协作组已不在当前管辖范围内", snapshot: await this.read() };
          }
          this.#checkReviewAgents(record);
          startCollabGroup(record, now);
          await this.#launchReadyCollabNodes(ledger, internal, record);
          await this.#groupNotice(ledger, record.group);
          await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
          const snap = await this.read();
          this.#notify(snap);
          return { status: "applied", message: "已启动协作阵型执行", snapshot: snap };
        }

        if (input.action === "set_collab_node_agent") {
          if (!input.nodeId || !input.agentKind) {
            return { status: "error", message: "缺少目标节点或模型标识", snapshot: await this.read() };
          }
          const updatedNode = setCollabNodeAgent(record, input.nodeId, input.agentKind, now);
          await this.#saveLedger(ledger);
          const snap = await this.read();
          this.#notify(snap);
          return {
            status: "applied",
            message: `已将「${updatedNode.title}」切换为 ${updatedNode.agentKind}`,
            snapshot: snap,
          };
        }

        if (input.action === "attach_collab_reviewer") {
          if (!input.nodeId) {
            return { status: "error", message: "缺少被审查节点编号", snapshot: await this.read() };
          }
          const targetNode = record.group.nodes.find((n) => n.nodeId === input.nodeId);
          if (!targetNode) {
            return { status: "error", message: `未找到节点: ${input.nodeId}`, snapshot: await this.read() };
          }
          const reviewerKind = input.agentKind ?? this.#pickDistinctWorkerAgent(targetNode.agentKind, true);
          if (record.group.status !== "draft") requireReadOnlyAgent(reviewerKind);
          const added = attachCollabReviewer(record, input.nodeId, reviewerKind, now);
          if (record.group.status !== "draft") {
            await this.#launchReadyCollabNodes(ledger, internal, record);
          }
          await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
          const snap = await this.read();
          this.#notify(snap);
          return {
            status: "applied",
            message: `已为「${targetNode.title}」加挂 ${added.agentKind} 只读审查闭环`,
            snapshot: snap,
          };
        }

        if (input.action === "stop_collab_group") {
          // Revoke delivery before the first await. A failed or interrupted close
          // must leave a retryable group, never a successful settlement.
          if (managed?.pair) {
            managed.phase = "stopped";
            managed.withdrawn = true;
          }
          record.stopPending = true;
          record.group.status = "needs_you";
          const members = ledger.items.filter(i => this.#collabOwner(ledger, i) === record);
          for (const member of members) {
            this.#stopEdges(member, internal);
            this.#cancelAutoRelease(member.id);
            if (member.status === "running" || member.status === "needs_you") {
              member.status = "failed";
              member.pendingAction = null;
              member.pendingPrompt = null;
              member.activitySummary = STOP_PENDING_HINT;
              member.updatedAt = now;
            }
          }
          await this.#saveLedger(ledger);
          const closed = await Promise.all(members.map(member =>
            this.#closeDispatchedRuntime(member, { archive: true, requireConfirmation: true })));
          if (!ledger.collabGroups?.includes(record)) {
            return { status: "already_resolved", message: "协作组已取消", snapshot: await this.read() };
          }
          if (!closed.every(Boolean)) {
            const snapshot = await this.read();
            this.#notify(snapshot);
            return { status: "error", message: "未能关闭协作组后台子会话，请重试停止", snapshot };
          }
          delete record.stopPending;
          for (const member of members) {
            if (member.activitySummary === STOP_PENDING_HINT) member.activitySummary = "协作组已停止并取消";
          }
          cancelCollabGroup(record, now);
          this.#detachCancelled(ledger);
          this.#retireDispatchedItems(internal, members);
          for (const member of members) delete internal.itemMeta[member.id];
          await this.#saveLedger(ledger);
          await this.#saveInternalState(internal);
          await this.#advanceDependentDispatches(ledger);
          const snap = await this.read();
          this.#notify(snap);
          return { status: "applied", message: "已停止并取消协作组，保留工作树", snapshot: snap };
        }

        if (input.action === "retry_collab_node") {
          if (!input.nodeId) {
            return { status: "error", message: "缺少目标节点编号", snapshot: await this.read() };
          }
          retryCollabNode(record, input.nodeId, now);
          await this.#launchReadyCollabNodes(ledger, internal, record);
          await this.#groupNotice(ledger, record.group);
          await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
          const snap = await this.read();
          this.#notify(snap);
          return { status: "applied", message: "已重新派发协作节点", snapshot: snap };
        }

        if (input.action === "skip_collab_node") {
          if (!input.nodeId) {
            return { status: "error", message: "缺少目标节点编号", snapshot: await this.read() };
          }
          skipCollabNode(record, input.nodeId, now);
          await this.#launchReadyCollabNodes(ledger, internal, record);
          await this.#groupNotice(ledger, record.group);
          await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
          const snap = await this.read();
          this.#notify(snap);
          return { status: "applied", message: "已跳过该节点并推进后续工序", snapshot: snap };
        }

        if (input.action === "approve_review_override") {
          overrideReviewApproval(record, input.nodeId ?? now, now);
          await this.#launchReadyCollabNodes(ledger, internal, record);
          await this.#groupNotice(ledger, record.group);
          await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
          const snap = await this.read();
          this.#notify(snap);
          return { status: "applied", message: "已强制通过审查闭环", snapshot: snap };
        }

        if (input.action === "select_race_winner") {
          if (!input.nodeId) {
            return { status: "error", message: "缺少胜出节点编号", snapshot: await this.read() };
          }
          const { winner } = selectRaceWinner(record, input.nodeId, now);
          await this.#launchReadyCollabNodes(ledger, internal, record);
          await this.#groupNotice(ledger, record.group);
          await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
          const snap = await this.read();
          this.#notify(snap);
          return { status: "applied", message: `已采纳 ${winner.title}，保留各方案工作树`, snapshot: snap };
        }

        if (input.action === "cleanup_collab_group") {
          // Old clients may call this action “merge”. It never authorizes deletion.
          if (input.force || record.group.status !== "completed" || record.group.nodes.some(n => !n.cwd || n.cwd !== record.group.repoPath)) {
            return { status: "conflict", message: "无法证明协作成果已集成，保留任务和工作树", snapshot: await this.read() };
          }
          const removedCollabItems = ledger.items.filter(i => this.#collabOwner(ledger, i) === record);
          for (const member of removedCollabItems) {
            if (!(await this.#closeDispatchedRuntime(member, { archive: true }))) {
              return {
                status: "error",
                message: "未能关闭协作组后台子会话，请稍后重试",
                snapshot: await this.read(),
              };
            }
          }

          if (removedCollabItems.length > 0) {
            for (const member of removedCollabItems) {
              this.#stopEdges(member, internal);
              delete internal.itemMeta[member.id];
            }
            this.#retireDispatchedItems(internal, removedCollabItems);
            await this.#saveInternalState(internal);
          }
          ledger.items = ledger.items.filter(i => !removedCollabItems.includes(i));
          groups.splice(gIdx, 1);
          ledger.collabGroups = groups;

          const settledRecord: BotSettledRecord = {
            id: record.group.groupId,
            origin: "dispatched",
            title: record.group.title,
            summary: "已归档协作记录，未执行合并或清理",
            settledAt: now,
          };
          ledger.settledRecords = [...(ledger.settledRecords ?? []), settledRecord].slice(-64);
          await this.#saveLedger(ledger);
          const snap = await this.read();
          this.#notify(snap);
          return { status: "applied", message: settledRecord.summary, snapshot: snap };
        }
      } catch (err) {
        return {
          status: "error",
          message: err instanceof Error ? err.message : "协作组操作失败",
          snapshot: await this.read(),
        };
      }
    }

    if (!input.itemId) {
      return { status: "error", message: "缺少目标任务编号", snapshot: await this.read() };
    }
    const idx = ledger.items.findIndex((i) => i.id === input.itemId);
    if (input.action === "cancel_queued" && idx < 0) {
      const pending = internal.queuedDispatches.filter(q => q.id === input.itemId);
      if (pending.length === 1 && this.#inDispatchScope(ledger, pending[0]!)) {
        internal.queuedDispatches = internal.queuedDispatches.filter(q => q !== pending[0]);
        await this.#saveInternalState(internal);
        await this.#saveLedger(ledger);
        await this.#advanceDependentDispatches(ledger);
        const snapshot = await this.read();
        this.#notify(snapshot);
        return { status: "applied", message: `已取消排队任务 ${input.itemId}`, snapshot };
      }
    }
    if (idx < 0) {
      return { status: "already_resolved", message: "任务已结项", snapshot: await this.read() };
    }
    const item = ledger.items[idx]!;
    if (!this.#canManageItem(ledger, item)) {
      return { status: "error", message: "会话不在当前项目 Bot 的管辖范围内", snapshot: await this.read() };
    }
    const delivery = this.#delivery(ledger, item.id);
    if (delivery) {
      if (input.action !== "stop_worker" && input.action !== "cancel_queued") {
        return { status: "error", message: "托管任务必须经过 Host 验收，不能手动冒充结项或强删", snapshot: await this.read() };
      }
      if (delivery.pair) return this.handleControl({ action: "stop_collab_group", groupId: delivery.pair.id });
      delivery.phase = "stopped";
      await this.#saveLedger(ledger);
    }

    if (input.action === "upgrade_item_review" || input.action === "upgrade_item_compare") {
      if (ledger.dispatchLinks?.[item.id]?.dependencyKind === "review") {
        return { status: "conflict", message: "只读审查不是可升级的写入任务", snapshot: await this.read() };
      }
      if (item.origin === "watched") {
        return { status: "error", message: "外部旁路会话不支持原地升级协作组", snapshot: await this.read() };
      }
      if ((ledger.collabGroups?.length ?? 0) >= MAX_GROUPS && ledger.collabGroups?.some(r => ledger.deliveries[r.group.groupId])) {
        return { status: "error", message: "协作组已满，不能覆盖在途写审组", snapshot: await this.read() };
      }
      if (item.pipelineGroupId) {
        return { status: "already_resolved", message: "该任务已归属协作组", snapshot: await this.read() };
      }
      if (item.status !== "completed") {
        return { status: "error", message: "请等待当前单任务完成后再升级审查或比稿", snapshot: await this.read() };
      }
      const originalPrompt = internal.itemMeta[item.id]?.taskPrompt ?? item.title;
      const original = internal.itemMeta[item.id]?.contract;
      if (input.action === "upgrade_item_compare" && (!validContract(original) || original.scope === "research")) {
        return { status: "error", message: "缺少可实施的原始委托，不启动写入比稿", snapshot: await this.read() };
      }
      const groupId = `cg-${randomBytes(4).toString("hex")}`;
      const prevGroups = [...(ledger.collabGroups ?? [])];
      const prevPipelineGroupId = item.pipelineGroupId;

      try {
        const peerAgent = input.agentKind ?? this.#pickDistinctWorkerAgent(item.agentKind, input.action === "upgrade_item_review");
        if (input.action === "upgrade_item_review") {
          requireReadOnlyAgent(peerAgent);
          const record = createCollabGroup({
            groupId,
            title: item.title,
            mode: "review_loop",
            repoPath: item.repoPath,
            maxRounds: 3,
            nodes: [
              {
                nodeId: "impl",
                title: item.title,
                role: "implementer",
                agentKind: item.agentKind,
                ...internal.itemMeta[item.id]?.binding?.requested,
                prompt: originalPrompt,
                branch: item.branch,
              },
              {
                nodeId: "rev",
                title: `只读审查 · ${peerAgent}`,
                role: "reviewer",
                agentKind: peerAgent,
                prompt: `请独立只读审查当前工作树针对「${item.title}」的改动并跑必要验证，调用 worker-done 时附上 --verdict approve 或 --verdict request_changes。`,
                dependsOn: ["impl"],
                workspaceFrom: "impl",
                readOnly: true,
                reworkTarget: { nodeId: "impl", maxRounds: 3 },
              },
            ],
            now,
          });
          if (validContract(original)) record.contract = original;
          else for (const node of record.group.nodes) node.readOnly = true;
          const implNode = record.group.nodes[0]!;
          implNode.itemId = item.id;
          implNode.status = "completed";
          implNode.cwd = item.cwd;
          implNode.branch = item.branch;
          implNode.summary = item.summary;
          implNode.activitySummary = null;
          if (item.diffAdditions !== undefined) implNode.diffAdditions = item.diffAdditions;
          if (item.diffDeletions !== undefined) implNode.diffDeletions = item.diffDeletions;
          if (item.summary) {
            record.group.sharedArtifacts.push({
              id: `art-seed-${implNode.nodeId}-${now}`,
              nodeId: implNode.nodeId,
              kind: "handoff",
              summary: item.summary.slice(0, 1024),
              createdAt: now,
            });
          }
          item.pipelineGroupId = groupId;
          ledger.collabGroups = [...(ledger.collabGroups ?? []), record].slice(-MAX_GROUPS);
          await this.#launchReadyCollabNodes(ledger, internal, record);
          await this.#groupNotice(ledger, record.group);
          await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
          const snap = await this.read();
          this.#notify(snap);
          return {
            status: "applied",
            message: `已原地升级为写+审闭环，已派发 ${peerAgent} 只读审查`,
            snapshot: snap,
          };
        }

        const record = createCollabGroup({
          groupId,
          title: `${item.title} · 双模型比稿`.slice(0, 256),
          mode: "race",
          repoPath: item.repoPath,
          nodes: [
            {
              nodeId: "c1",
              title: `方案甲 · ${item.agentKind}`,
              role: "contestant",
              agentKind: item.agentKind,
              ...internal.itemMeta[item.id]?.binding?.requested,
              prompt: originalPrompt,
              branch: item.branch,
            },
            {
              nodeId: "c2",
              title: `方案乙 · ${peerAgent}`,
              role: "contestant",
              agentKind: peerAgent,
              prompt: originalPrompt,
            },
          ],
          now,
        });
        if (validContract(original)) record.contract = original;
        const c1Node = record.group.nodes[0]!;
        c1Node.itemId = item.id;
        c1Node.status = "completed";
        c1Node.cwd = item.cwd;
        c1Node.branch = item.branch;
        c1Node.summary = item.summary;
        c1Node.activitySummary = null;
        if (item.diffAdditions !== undefined) c1Node.diffAdditions = item.diffAdditions;
        if (item.diffDeletions !== undefined) c1Node.diffDeletions = item.diffDeletions;
        if (item.summary) {
          record.group.sharedArtifacts.push({
            id: `art-seed-${c1Node.nodeId}-${now}`,
            nodeId: c1Node.nodeId,
            kind: "handoff",
            summary: item.summary.slice(0, 1024),
            createdAt: now,
          });
        }
        item.pipelineGroupId = groupId;
        ledger.collabGroups = [...(ledger.collabGroups ?? []), record].slice(-MAX_GROUPS);
        await this.#launchReadyCollabNodes(ledger, internal, record);
        await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
        const snap = await this.read();
        this.#notify(snap);
        return {
          status: "applied",
          message: `已原地升级为双模型比稿，已派发 ${peerAgent} 平行求解`,
          snapshot: snap,
        };
      } catch (err) {
        if (prevPipelineGroupId === undefined) {
          delete item.pipelineGroupId;
        } else {
          item.pipelineGroupId = prevPipelineGroupId;
        }
        ledger.collabGroups = prevGroups;
        return {
          status: "error",
          message: err instanceof Error ? err.message : "单任务升级失败",
          snapshot: await this.read(),
        };
      }
    }

    if (input.action === "stop_worker" || input.action === "cancel_queued") {
      if (item.origin === "watched") {
        return { status: "error", message: "外部会话只能取消跟踪，不能停止原会话", snapshot: await this.read() };
      }
      this.#stopEdges(item, internal);
      item.status = "failed";
      if (item.runtimeId) {
        await this.#callbacks
          ?.closeRuntime?.({
            runtimeId: item.runtimeId,
            agentKind: item.agentKind,
            sessionId: item.sessionId,
          })
          .catch(() => undefined);
      }
      item.summary = input.action === "stop_worker" ? "已手动停止" : "已取消后置排队工序";
      item.pendingAction = null;
      item.pendingPrompt = null;
      item.updatedAt = now;
      await this.#saveLedger(ledger);
      await this.#advanceDependentDispatches(ledger);
      const snap = await this.read();
      this.#notify(snap);
      return { status: "applied", snapshot: snap };
    }

    if (input.action === "settle_item" || input.action === "cleanup_worktree") {
      if (item.origin !== "watched") {
        if (input.force || item.status !== "completed" || item.pipelineGroupId || !item.cwd || item.cwd !== item.repoPath) {
          return { status: "conflict", message: "尚无独立核验的集成记录，保留任务和工作树", snapshot: await this.read() };
        }
        const closed = await this.#closeDispatchedRuntime(item, { archive: true });
        if (!closed) {
          return {
            status: "error",
            message: "未能关闭后台子会话，请稍后重试",
            snapshot: await this.read(),
          };
        }
      }

      this.#stopEdges(item, internal);
      this.#cancelAutoRelease(item.id);
      const settledRecord: BotSettledRecord = {
        id: item.id,
        origin: item.origin ?? "dispatched",
        title: item.title,
        summary: item.origin === "watched" ? "已取消跟踪（原会话保留）" : "已归档任务记录，未执行合并或清理",
        settledAt: now,
      };
      delete internal.itemMeta[item.id];
      this.#retireDispatchedItems(internal, [item]);
      await this.#saveInternalState(internal);
      ledger.items = ledger.items.filter(current => current !== item);
      ledger.settledRecords = [...(ledger.settledRecords ?? []), settledRecord].slice(-64);
      await this.#saveLedger(ledger);
      await appendJournalEntry(this.#homeDir, {
        ...item,
        status: "completed",
        summary: settledRecord.summary,
        updatedAt: now,
      }).catch(() => undefined);
      const snap = await this.read();
      this.#notify(snap);
      return { status: "applied", message: settledRecord.summary, snapshot: snap };
    }

    return { status: "unchanged", snapshot: await this.read() };
  }

  /** Phase 4: Atomically create and start a controlled multi-agent collaboration group (DAG / review_loop / race). */
  async orchestrateCollaboration(
    input: Omit<CreateCollabGroupInput, "groupId" | "now" | "repoPath"> & { groupId?: string; repoPath?: string },
  ): Promise<{ group: BotCollabGroup; launchedNodeIds: string[]; snapshot: HostBotSnapshot }> {
    const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
    const owner = this.#ownerTurn.getStore();
    const contract = owner ? await this.#taskContract(ledger) : undefined;
    const resolvedRepo = await this.#resolveProjectRepoInput(input.repoPath, ledger);
    if (!resolvedRepo.ok) {
      throw new BotError(resolvedRepo.error);
    }
    await this.#ledgerTail;
    this.#requireProjectScope(ledger, resolvedRepo.repoPath);
    if ((ledger.collabGroups?.length ?? 0) >= MAX_GROUPS && ledger.collabGroups?.some(r => ledger.deliveries[r.group.groupId])) throw new BotError("协作组已满，不能覆盖在途写审组");
    const now = Date.now();
    const groupId = input.groupId?.trim() || `cg-${randomBytes(4).toString("hex")}`;
    if (ledger.deliveries[groupId] || this.#cancelledGroups.some(c => c.record.group.groupId === groupId) ||
        ledger.collabGroups?.some(r => r.group.groupId === groupId) || ledger.items.some(i => i.id === groupId) ||
        ledger.settledRecords?.some(r => r.id === groupId)) throw new BotError("重复的协作编号");
    const record = createCollabGroup({ ...input, repoPath: resolvedRepo.repoPath, groupId, now });
    if (owner && (owner.conversation !== this.#conversation || owner.epoch !== ledger.decisionEpoch)) throw new BotError("协作轮次已失效");
    if (contract) record.contract = contract;
    if (!input.draft) this.#checkReviewAgents(record);
    if (contract?.scope === "research" && record.group.nodes.some(n => n.role !== "reviewer" && !n.readOnly)) {
      throw new BotError("原始需求只读，不能启动写入节点");
    }
    if (ledger.decisionMode !== "manual" && !input.draft) {
      const writer = record.group.nodes.find(n => n.role === "implementer");
      const reviewer = record.group.nodes.find(n => n.role === "reviewer");
      if (!owner?.text.trim() || owner.text.length > 16_384 || owner.epoch !== ledger.decisionEpoch ||
          record.group.nodes.length !== 2 || !writer || writer.readOnly || !reviewer?.readOnly ||
          reviewer.dependsOn.length !== 1 || reviewer.dependsOn[0] !== writer.nodeId || reviewer.joinMode === "pick_one" || input.mode === "race" ||
          contract?.scope !== "implement" || input.nodes.some(n => n.prompt.length > 4096) || (ledger.collabGroups?.length ?? 0) >= MAX_GROUPS) {
        throw new BotError("托管写审限本轮用户明确派单、一名实现者和依赖他的只读审查者。其他拓扑请用草案，调研请用单任务。");
      }
      reviewer.workspaceFrom = writer.nodeId;
      record.group.maxRounds = Math.min(3, reviewer.reworkTarget?.maxRounds ?? input.maxRounds ?? 3);
      const task = [input.initialContract, record.nodeMeta[writer.nodeId]!.prompt].filter(Boolean).join("\n");
      if (task.length > 4096) throw new BotError("写审任务范围不明确");
      const item = await this.#launchWorkerItem(ledger, internal, { id: groupId, title: writer.title, prompt: task,
        ...nodeConfiguration(record, writer),
        conversation: owner.conversation, grant: { epoch: owner.epoch, requirement: owner.text, mode: ledger.decisionMode, contract },
        repoPath: record.group.repoPath, agentKind: writer.agentKind, branch: null, inheritCwd: null,
        keepOpen: true, noEnvelope: false });
      ledger.deliveries[groupId]!.pair = { id: groupId };
      writer.itemId = item.pipelineGroupId = groupId;
      writer.cwd = item.cwd;
      writer.branch = item.branch;
      writer.status = item.status === "needs_you" ? "needs_you" : "running";
      writer.activitySummary = item.status === "needs_you" ? "等待配置确认" : "在隔离工作树中实现";
      refreshEdgeActivity(record.group);
      ledger.collabGroups = [...(ledger.collabGroups ?? []), record];
      await this.#saveInternalState(internal);
      await this.#checkpoint(ledger);
      return { group: record.group, launchedNodeIds: [writer.nodeId], snapshot: await this.read() };
    }
    ledger.collabGroups = [...(ledger.collabGroups ?? []), record].slice(-MAX_GROUPS);

    const launchedNodeIds = await this.#launchReadyCollabNodes(ledger, internal, record);
    await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
    const snapshot = await this.read();
    this.#notify(snapshot);
    return { group: record.group, launchedNodeIds, snapshot };
  }

  /** Phase 4: Dynamically attach a new node to an active collaboration group. */
  async addCollabNode(
    groupId: string,
    nodeInput: CollabNodeInput,
  ): Promise<{ node: BotCollabNode; launched: boolean; snapshot: HostBotSnapshot }> {
    const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
    const record = (ledger.collabGroups ?? []).find((r) => r.group.groupId === groupId);
    if (!record) {
      throw new BotError(`Unknown collaboration group: ${groupId}`);
    }
    await this.#ledgerTail;
    this.#requireProjectScope(ledger, record.group.repoPath);
    if (record.stopPending || record.group.status === "cancelled") throw new BotError("协作组已停止");
    if (ledger.deliveries[groupId]) throw new BotError("托管写审组不允许改派");
    const current = this.#ownerTurn.getStore() ? await this.#taskContract(ledger) : undefined;
    if (!ledger.collabGroups?.includes(record) || record.stopPending || ledger.deliveries[groupId]) throw new BotError("协作组状态发生变化");
    this.#requireProjectScope(ledger, record.group.repoPath);
    if ((current?.scope === "research" || record.contract?.scope === "research") && nodeInput.role !== "reviewer" && !nodeInput.readOnly) {
      throw new BotError("只读任务不能追加写入节点");
    }
    if (record.group.status !== "draft" && (nodeInput.readOnly || nodeInput.role === "reviewer")) requireReadOnlyAgent(nodeInput.agentKind);
    const node = addNodeToCollabGroup(record, nodeInput, Date.now());
    if (current) record.nodeMeta[node.nodeId]!.prompt = `追加委托：${current.requirement}\n${nodeInput.prompt}`;
    const launchedIds = await this.#launchReadyCollabNodes(ledger, internal, record);
    await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
    const snapshot = await this.read();
    this.#notify(snapshot);
    return { node, launched: launchedIds.includes(node.nodeId), snapshot };
  }

  /** Phase 4: Apply a node outcome (including review verdict or race completion) and deterministically advance the graph. */
  async reportCollabNodeOutcome(
    groupId: string,
    nodeId: string,
    outcome: NodeOutcomeInput,
  ): Promise<{ transition: NodeOutcomeTransition; launchedNodeIds: string[]; snapshot: HostBotSnapshot }> {
    const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
    const record = (ledger.collabGroups ?? []).find((r) => r.group.groupId === groupId);
    if (!record) {
      throw new BotError(`Unknown collaboration group: ${groupId}`);
    }
    await this.#ledgerTail;
    this.#requireProjectScope(ledger, record.group.repoPath);
    if (record.stopPending || record.group.status === "cancelled") throw new BotError("协作组已停止");
    if (ledger.deliveries[groupId]) throw new BotError("托管写审仅接受认证回执");
    const transition = applyNodeOutcome(record, nodeId, outcome);
    const launchedNodeIds = await this.#launchReadyCollabNodes(ledger, internal, record);
    await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
    const snapshot = await this.read();
    this.#notify(snapshot);
    await this.#groupNotice(ledger, record.group);
    return { transition, launchedNodeIds, snapshot };
  }

  async #launchReadyCollabNodes(
    ledger: PersistedBotLedger,
    internal: PersistedBotInternalState,
    record: PersistedCollabGroupRecord,
  ): Promise<string[]> {
    const ready = findReadyNodes(record.group);
    const launched: string[] = [];
    for (const node of ready) {
      const ok = await this.#launchCollabNode(ledger, internal, record, node);
      if (ok) launched.push(node.nodeId);
    }
    refreshEdgeActivity(record.group);
    return launched;
  }

  #checkReviewAgents(record: PersistedCollabGroupRecord) {
    for (const node of record.group.nodes) {
      if (node.readOnly || node.role === "reviewer" || record.contract?.scope === "research") requireReadOnlyAgent(node.agentKind);
    }
  }

  #pickDistinctWorkerAgent(excludeKind: AgentKind, readOnly = false): AgentKind {
    const cb = this.#callbacks;
    const available = cb ? [...(cb.dispatchableAgents ? cb.dispatchableAgents() : cb.availableAgents())] : [];
    if (readOnly) {
      const candidates = available.filter(isCodexKind);
      const kind = candidates.find(a => a !== excludeKind) ?? candidates[0];
      if (!kind) throw new BotError("没有支持只读沙箱的可用 Agent");
      return kind;
    }
    for (const candidate of PREFERRED_WORKER_AGENTS) {
      if (candidate !== excludeKind && available.includes(candidate)) {
        return candidate;
      }
    }
    const anyDifferent = available.find((a) => a !== excludeKind);
    if (anyDifferent) return anyDifferent;
    if (available.includes(excludeKind)) return excludeKind;
    return excludeKind === "codex" ? "claude" : "codex";
  }

  async #launchCollabNode(
    ledger: PersistedBotLedger,
    internal: PersistedBotInternalState,
    record: PersistedCollabGroupRecord,
    node: BotCollabNode,
  ): Promise<boolean> {
    if (record.stopPending || node.status !== "queued" || this.#launchingNodes.has(node)) return false;
    const { group } = record;
    const now = Date.now();
    let inheritCwd: string | null = node.cwd;
    let inheritedBranch: string | null = node.branch;
    if (!inheritCwd && node.workspaceFrom) {
      const sourceNode = group.nodes.find((n) => n.nodeId === node.workspaceFrom);
      if (sourceNode?.cwd) {
        inheritCwd = sourceNode.cwd;
        inheritedBranch = inheritedBranch ?? sourceNode.branch;
      }
    }
    if (!inheritCwd && group.mode === "review_loop") {
      const impl = group.nodes.find((n) => n.role === "implementer");
      if (impl?.cwd) {
        inheritCwd = impl.cwd;
        inheritedBranch = inheritedBranch ?? impl.branch;
      }
    }

    this.#requireProjectScope(ledger, group.repoPath, inheritCwd);
    const prompt = buildNodeContextPrompt(record, node);
    const branch = inheritCwd
      ? inheritedBranch
      : (node.branch ?? `bot/${group.groupId.slice(0, 10)}-${node.nodeId}`);
    const isReadOnlyReviewer = node.readOnly === true || node.role === "reviewer" || record.contract?.scope === "research";

    if (!this.#callbacks) {
      node.status = "running";
      node.branch = branch;
      node.cwd = inheritCwd ?? group.repoPath;
      node.activitySummary = isReadOnlyReviewer ? "正在只读审查工作树" : "在隔离工作树中执行";
      node.updatedAt = now;
      return true;
    }

    const itemId = `${group.groupId}-${node.nodeId}-r${node.round}-${randomBytes(2).toString("hex")}`;
    // Reserve only in memory: a concurrent configuration save must not persist
    // a running node for an activation that has not produced a worker yet.
    this.#launchingNodes.add(node);
    try {
      const item = await this.#launchWorkerItem(ledger, internal, {
        id: itemId, title: node.title, repoPath: group.repoPath, branch, inheritCwd,
        ...(record.contract ? { contract: record.contract } : {}),
        ...nodeConfiguration(record, node), agentKind: node.agentKind, readOnly: isReadOnlyReviewer, keepOpen: false, noEnvelope: false, prompt,
        collaboration: { groupId: group.groupId, node,
          activity: isReadOnlyReviewer ? "正在只读审查工作树" : "在隔离工作树中执行" },
      });
      item.pipelineGroupId = group.groupId;
      item.round = node.round;
      item.activityLog = [...(node.activityLog ?? []), ...(item.activityLog ?? [])].slice(-12);

      node.itemId = item.id;
      node.cwd = item.cwd;
      if (item.activitySummary) node.activitySummary = item.activitySummary;
      node.branch = item.branch;
      node.updatedAt = Date.now();
      return true;
    } finally {
      this.#launchingNodes.delete(node);
    }
  }

  async #syncCollabOnItemSettled(
    ledger: PersistedBotLedger,
    internal: PersistedBotInternalState,
    item: BotDispatchItem,
    verdict?: BotCollabVerdict | null,
  ): Promise<void> {
    if (!item.pipelineGroupId || this.#delivery(ledger, item.id)) return;
    const record = (ledger.collabGroups ?? []).find((r) => r.group.groupId === item.pipelineGroupId);
    if (!record || record.stopPending) return;
    const node = record.group.nodes.find((n) => n.itemId === item.id);
    if (!node || node.round !== (item.round ?? 1) || (node.status !== "running" && node.status !== "needs_you")) return;
    node.activityLog = item.activityLog ?? [];
    applyNodeOutcome(record, node.nodeId, {
      status: item.status === "failed" ? "failed" : "completed",
      summary: item.summary,
      ...(item.diffAdditions !== undefined ? { diffAdditions: item.diffAdditions } : {}),
      ...(item.diffDeletions !== undefined ? { diffDeletions: item.diffDeletions } : {}),
      ...(verdict ? { verdict } : {}),
      now: item.updatedAt,
    });
    await this.#launchReadyCollabNodes(ledger, internal, record);
    await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
  }
}

async function runShellPrecheck(command: string, cwd: string): Promise<boolean> {
  // Only the exit status is relevant. Never include stdout/stderr in a notice or prompt.
  try {
    await execAsync(command, {
      cwd, timeout: 15_000, maxBuffer: 64 * 1024, windowsHide: true,
      ...(process.platform === "win32" ? {} : { shell: "/bin/sh" }),
      env: { ...process.env, CI: "1", GIT_TERMINAL_PROMPT: "0" },
    });
    return true;
  } catch {
    return false;
  }
}

function workerGuard(meta: PersistedItemMeta | undefined) {
  return meta?.binding ? { binding: meta.binding } : {};
}

function nodeConfiguration(record: PersistedCollabGroupRecord, node: BotCollabNode) {
  const configuration = record.nodeMeta[node.nodeId]?.configuration;
  return configuration ? { configuration } : {};
}

function collabNodeFromTool(n: BotForemanCollabNodeToolInput): CollabNodeInput {
  const workspaceFrom = n.workspaceFrom?.trim();
  const reworkToNodeId = n.reworkToNodeId?.trim();
  return {
    ...workerSelection(n),
    nodeId: n.nodeId,
    title: n.title,
    role: n.role,
    agentKind: n.agentKind,
    prompt: n.prompt,
    ...(n.dependsOn !== undefined ? { dependsOn: n.dependsOn } : {}),
    ...(n.joinMode !== undefined ? { joinMode: n.joinMode } : {}),
    ...(n.branch !== undefined ? { branch: n.branch } : {}),
    ...(workspaceFrom ? { workspaceFrom } : {}),
    ...(n.readOnly !== undefined ? { readOnly: n.readOnly } : {}),
    ...(reworkToNodeId ? { reworkTarget: { nodeId: reworkToNodeId, maxRounds: n.maxReworkRounds ?? 3 } } : {}),
  };
}

function sanitizeBranchName(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9._/-]+/g, "-")
    .replace(/^\/+|\/+$/g, "");
  if (!cleaned || cleaned.includes("..")) throw new BotError("Invalid branch name");
  return cleaned.slice(0, 120);
}

const worktreeCreationLocks = new Map<string, Promise<string>>();

async function ensureGitWorktree(repoPath: string, wtRoot: string, branch: string, created: (cwd: string) => Promise<void>): Promise<string> {
  const dirName = branch.replace(/\//g, "-");
  const targetDir = resolve(wtRoot, dirName);
  const inFlight = worktreeCreationLocks.get(targetDir);
  if (inFlight) return inFlight;
  const task = (async () => {
    const existing = await stat(targetDir).then((s) => s.isDirectory(), () => false);
    if (existing) return targetDir;
    await mkdir(wtRoot, { recursive: true });
    const hasRef = await execFileAsync("git", [
      "-C",
      repoPath,
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${branch}`,
    ]).then(() => true, () => false);
    const args = hasRef
      ? ["-C", repoPath, "worktree", "add", targetDir, branch]
      : ["-C", repoPath, "worktree", "add", "-b", branch, targetDir];
    try {
      await execFileAsync("git", args);
      if (!hasRef) await created(targetDir);
    } catch (err) {
      const afterStat = await stat(targetDir).then((s) => s.isDirectory(), () => false);
      if (afterStat) return targetDir;
      throw err;
    }
    return targetDir;
  })();
  worktreeCreationLocks.set(targetDir, task);
  try {
    return await task;
  } finally {
    if (worktreeCreationLocks.get(targetDir) === task) {
      worktreeCreationLocks.delete(targetDir);
    }
  }
}

async function writeAtomicFile(path: string, content: string, mode: number): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, content, { mode });
  await rename(tmp, path);
}
