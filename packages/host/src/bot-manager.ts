import type { PermissionChoice, WorkerControlResult, WorkerSettings, WorkerTarget } from "./bot-worker-controls.js";
import { validateSessionConfiguration } from "./session-configuration-store.js";
import { workerSelection, type WorkerBinding, type WorkerSelection } from "./bot-worker-selection.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { exec, execFile } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { constants, existsSync, realpathSync as nodeRealpathSync, renameSync, statSync } from "node:fs";
const realpathSync = (p: string): string => (nodeRealpathSync.native ?? nodeRealpathSync)(p);
import { access, chmod, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
  AgentKindSchema,
  BotEngineKindSchema,
  BotThinkingLevelSchema,
  BotCodexPermissionsSchema,
  BotDispatchPoolConfigSchema,
  BotMemoryTopicPatchSchema,
  ORBIS_DEFAULT_BOT_ID,
  botRuntimeId,
  botSkillTargetId,
  isBotRuntimeId,
  type AgentKind,
  type BotConnectorAccessPolicy,
  type BotConnectorId,
  type BotConnectorPublicConfig,
  type BotConnectorSecretPatch,
  type BotConnectorTestResult,
  type BotDecisionMode,
  BotDecisionModeSchema,
  type BotDispatchItem,
  type BotDispatchPoolConfig,
  type BotDispatchPoolModelItem,
  type BotEngineKind,
  type BotEngineOption,
  type BotMemoryTopicPatch,
  type BotSchedule,
  type RuntimeEvent,
  type BotSettledRecord,
  type BotStatus,
  type BotThinkingLevel,
  type BotWorkbenchCloseTarget,
  type HostBotActivatedTarget,
  type HostBotControl,
  type HostBotRespondDecision,
  type HostBotResultStatus,
  type HostBotSnapshot,
  type SessionConfigurationCatalog,
  type SessionConfigurationValues,
  type SubscriptionQuota,
} from "@orbis/protocol";
import { AGY_APPROVAL_SETTING, isAgyApprovalMode } from "./agy-permissions.js";
import type { AgyRuntime } from "./agy-runtime.js";
import { BOT_ENGINE_LABELS, type BotEngineAdapter } from "./bot-engine.js";
import { BotManagedAgySession } from "./bot-managed-agy.js";
import { BotManagedClaudeSession } from "./bot-managed-claude.js";
import { BotManagedCodexSession } from "./bot-managed-codex.js";
import { BotManagedOrbisSession } from "./bot-managed-orbis.js";
import { BotManagedPiSession } from "./bot-managed-pi.js";
import { handleBotMcpJsonRpc } from "./bot-mcp-server.js";
import {
  BotConnectorRuntime,
  type ActiveTurnConnectorContext,
  type BotConnectorAdapterFactory,
} from "./bot-connectors/connector-runtime.js";
import { sharedViewBackend } from "./shared-session-view.js";
import { isCodexKind } from "./codex-history-catalog.js";
import { codexWorkerPermissionSettings, DEFAULT_CODEX_WORKER_PERMISSIONS, SAVED_CODEX_PERMISSION, validCodexWorkerPermissions } from "./codex-permissions.js";
import { CLAUDE_LOCAL_WAIT, observeClaudePrompt, type ClaudeWorkerPrompt } from "./claude-worker.js";
import type { ClaudeWorkerEvidence } from "./claude-mods-bridge.js";
import { WorkerProgress, WORKER_WAIT_HINT } from "./bot-worker-progress.js";
import type { CodexMcpAlways } from "./codex-interactions.js";
import { approvalKey, BotBackgroundQueue, requiresOriginalRequest, eventKey, recordActivity, type BotNotice } from "./bot-background-events.js";
import {
  expireOpenAsyncDecisions,
  formatDecisionChoiceSummary,
  formatDecisionDeliveryPayload,
  formatDecisionsForSystemPrompt,
  getUndeliveredAnsweredDecisions,
  nextAsyncDecisionExpiry,
  normalizePersistedAsyncDecisions,
  proposeAsyncDecision,
  respondAsyncDecision,
  toWireAsyncDecisions,
  withdrawAsyncDecision,
  type PersistedBotAsyncDecision,
  type ProposeAsyncDecisionInput,
  type RespondAsyncDecisionInput,
} from "./bot-async-decisions.js";
import {
  changedSessions, exchangeKey, proposalId, restoreSuggestions, selectSuggestion, suggestionContext,
  suggestionKey, suggestionPrompt, suggestionText, type Candidate, type SessionExchange, type SessionVersion,
  type Suggestion, type SuggestionState,
} from "./bot-suggestions.js";
import { BotBackgroundScheduler } from "./bot-background-scheduler.js";
import { BotError } from "./bot-error.js";
import {
  BotSchedulesManager,
  type BotScheduleFailureNotice,
  type BotScheduleForemanOutcome,
  type BotScheduleWorkerOutcome,
} from "./bot-schedules.js";
import { normalizeBackgroundAssistantText } from "./session-profile.js";
import {
  BOT_BUILTIN_SKILLS,
  ensureBotBuiltinSkills,
  findBotBuiltinSkill,
  isBotBuiltinSkill,
} from "./bot-builtin-skills.js";
import { createBotCodingTools } from "./bot-coding-tools.js";
import { BotCoreEngine, botThinkingState } from "./bot-core-engine.js";
import { clipTranscriptText, type TranscriptAvailability } from "./bot-transcript.js";
import { BotHistoryService, matchesSessionId, type BotArchiveOutcome, type BotHistoryLookup, type BotHistorySessionRecord, type BotReadTarget, type BotSessionTarget } from "./bot-history.js";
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
  BOT_BACKGROUND_REPLY_RULE,
  BOT_DECISION_RULE,
} from "./bot-preamble.js";
import {
  loadProjectGuidesForDirs,
  syncIgnoredProjectGuidesToWorktree,
} from "./bot-project-guides.js";
import {
  BotQuotaAwarenessCache,
  dispatchableSubscriptionAgents,
  evaluateDispatchQuotaDecision,
  evaluateRawQuotaForAgent,
  isAgentExhaustedForDispatch,
  selectWorkerAgentWithQuota,
  subscriptionQuotaKindForAgent,
  toCompactQuotaSummary,
  type BotQuotaCacheOptions,
  type EvaluatedAgentQuota,
  type SubscriptionQuotaAgentKind,
} from "./bot-quota-awareness.js";
import type { SubscriptionAutoSwitchOutcome } from "./subscription-auto-switch.js";
import { extractSoulSpecialty, formatProjectScopeSummary, normalizeProjectDirs, pathBasename } from "./bot-templates.js";
import {
  createBotForemanTools,
  MAX_BOT_ARCHIVE_BATCH,
  type BotForemanToolCallbacks,
} from "./bot-tools.js";
import {
  COMPARE_PEER_WAKEUP_OUTPUT_MAX_CHARS,
  QuotaExhaustedCooldownTracker,
  buildDirectionalWakeupCue,
  buildDispatchPoolSnapshot,
  buildRelatedHandoffSection,
  buildResumeContinuityPrompt,
  buildSoftBudgetReminder,
  catalogToPoolModelItems,
  filterCatalogByDispatchPool,
  findCompareGroupState,
  getAllowedModelsForAgent,
  isModelAllowedInDispatchPool,
  normalizeDispatchPoolConfig,
  resolveEffectiveDispatchableAgents,
  sanitizePersistedCatalogModels,
  truncateWorkerWakeupOutput,
} from "./bot-dispatch-guidance.js";
import { buildBotTopologyGroups, type TopologyRelation } from "./bot-topology.js";
import { ExtensionError, ExtensionManager } from "./extension-manager.js";
import { isDirectory } from "./extension-targets.js";
import type { ProviderManager } from "./provider-manager.js";
import type { DesktopMcpController } from "./remote-desktop-manager.js";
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
const INTERNAL_STATE_FILE = "internal-state.json";
const MAX_ITEMS = 64;
const MAX_RETAINED_ITEMS = 256;
const MAX_WORKER_PROMPT_CHARS = 32_768;
const MAX_RETIRED_IDS = 64;
const MAX_MANAGED_IDS = 256;
const MAX_PENDING_NOTICES = 32;
const MAX_APPROVAL_KEYS = 64 * 3;
const EDGE_MS = { idle: 3_000, offline: 5_000, approval: 1_000 } as const;
type WorkerEdge = keyof typeof EDGE_MS;
const TURN_SUMMARY_RETRY_MS = [250, 750, 2_000] as const;
const MAX_ACTIVE_WAITS = 16;
const DEFAULT_AUTO_RELEASE_MS = 3 * 60 * 1000;
const INTERRUPTED_PROMPT = "本轮已中断，可在原会话继续。";
const PREFERRED_WORKER_AGENTS: readonly AgentKind[] = [
  "codex",
  "claude",
  "pi",
  "dsh",
  "opencode",
  "agy",
  "hermes",
];

export { BotError };

/** Native creation succeeded, but startup failed and closing the new attachment could not be confirmed. */
export class BotWorkerStartupError extends BotError {
  constructor(readonly sessionId: string, readonly runtimeId: string | null, cause: unknown) {
    super("工人启动失败，未确认新会话已关闭", { cause });
  }
}

type PersistedWorkbenchHidden = {
  items: Record<string, number>;
  settled?: Record<string, number>;
};

type PersistedBotLedger = {
  version: 2;
  notices?: BotNotice[];
  suggestions?: SuggestionState;
  revision: number;
  enabled: boolean;
  allowApprovalDelegation: boolean;
  decisionMode: BotDecisionMode;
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
  dispatchPool?: BotDispatchPoolConfig | null;
  modelId?: string | null;
  thinkingLevel?: BotThinkingLevel;
  engineKind?: BotEngineKind;
  engineSessionId?: string | null;
  engineModel?: string | null;
  engineThinking?: string | null;
  enginePermissionMode?: string | null;
  settledRecords?: BotSettledRecord[];
  /** BOT-DECISION-01: Non-blocking proactive async decision cards owned by this Bot. */
  asyncDecisions?: PersistedBotAsyncDecision[];
  /** Workbench presentation state only (ADR-0114). Hiding never deletes sessions, code, branches, or history. */
  workbenchHidden?: PersistedWorkbenchHidden;
};

type PendingWorkerLaunch = { text: string; permissions: Record<string, string> };
const LAUNCH_BLOCKED = "首句前未能确认原生有效权限或空闲状态，未发送。请核实后 retry_worker_configuration。";

type QueuedWorkerLaunchSpec = {
  repoPath: string;
  branch: string | null;
  explicitCwd: string | null;
  agentKind: AgentKind;
  readOnly?: boolean;
  relatedItemIds?: string[];
  dependsOn?: string[];
  relation?: TopologyRelation;
  configuration?: WorkerSelection;
  launch?: { permissions: Record<string, string>; binding: string };
  prompt: string;
};

type PersistedItemMeta = {
  orchestrator?: "bot" | "gemini_mcp";
  pendingWorkerPrompt?: string | PendingWorkerLaunch;
  neverStarted?: boolean;
  readOnly?: boolean;
  launchPermissions?: Record<string, string>;
  relatedItemIds?: string[];
  dependsOn?: string[];
  queuedDependsOn?: string[];
  queuedLaunch?: QueuedWorkerLaunchSpec;
  baseCommit?: string;
  lastTurnOutput?: string;
  diffStatLines?: string[];
  relation?: TopologyRelation;
  stopped?: boolean;
  binding?: WorkerBinding;
  workerToken: string;
  turnId?: string;
  previousTurns?: string[];
  finished?: { summary: string; failed?: boolean; completedTurnId?: string };
  pendingTurnSummary?: { turnId: string; round: number; sessionId: string; cwd: string; attempts: number };
  handled?: string[];
  approval?: { key: string; noticeKey?: string; requestId: string; extensionId: string; phase: "manual" | "submitted" };
  taskPrompt?: string;
  awaitingTurnStart?: boolean;
  interrupted?: boolean;
  claudePrompt?: ClaudeWorkerPrompt;
  activeQuestion?: { question: string; options?: string[] };
  autoReleaseAt?: number;
};

function hasUnsentFirstPrompt(meta: PersistedItemMeta): boolean {
  return Boolean(meta.pendingWorkerPrompt && !meta.turnId && !meta.previousTurns?.length);
}

function previousWorkerTurns(meta?: PersistedItemMeta, turnId = meta?.turnId): string[] {
  const turns = meta?.previousTurns ?? [];
  return turnId ? [...turns, turnId].slice(-12) : turns;
}

function awaitNextWorkerTurn(meta: PersistedItemMeta, interruptedTurnId?: string) {
  meta.previousTurns = previousWorkerTurns(meta, interruptedTurnId);
  if (interruptedTurnId) meta.interrupted = true;
  else delete meta.interrupted;
  delete meta.turnId;
  delete meta.finished;
  delete meta.pendingTurnSummary;
  delete meta.lastTurnOutput;
  meta.awaitingTurnStart = true;
}

function workerDisplayText(text: string, meta?: PersistedItemMeta): string {
  if (!meta?.workerToken) return text;
  return text.replace(/(--token(?:\s+|=))[\da-f]{12,}\b/gi, "$1[redacted]").replaceAll(meta.workerToken, "[redacted]");
}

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
  waits: PersistedBotWait[];
  retiredBotSessionIds: string[];
  retiredBotRuntimeIds: string[];
  retiredEngineSessionIds: string[];
  retiredEngineRuntimeIds: string[];
  lastTidyUpAt: number | null;
  lastLookAroundAt: number | null;
  consecutiveTidyUpFailures: number;
  consecutiveLookAroundFailures: number;
  cachedCatalogModels?: Record<string, BotDispatchPoolModelItem[]>;
  cachedCatalogUpdatedAt?: number | null;
};

export type BotSessionSummary = {
  agentKind: AgentKind;
  sessionId: string;
  runtimeId: string | null;
  title: string;
  cwd: string;
  status: string;
  foreman?: boolean;
};

export type BotTranscriptEntry = {
  role: "user" | "assistant" | "tool";
  text: string;
  live?: boolean;
};

export type BotSessionOutput = {
  runtimeId: string | null;
  sessionId: string | null;
  agentKind: AgentKind | null;
  status: BotStatus;
  pendingPrompt: string | null;
  entries: BotTranscriptEntry[];
  firstMessage?: string | null;
  availability?: TranscriptAvailability;
  truncated?: boolean;
};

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
  workerLaunchOptions?: (kind: AgentKind, cwd: string) => Promise<SessionConfigurationCatalog>;
  workerSettings?: (target: WorkerTarget, request: WorkerSettings) => Promise<WorkerControlResult>;
  listSessions: () => Promise<readonly BotSessionSummary[]>;
  deliverySessions?: () => Promise<readonly BotSessionSummary[]>;
  listReadRuntimes?: () => Promise<readonly BotSessionSummary[]>;
  /** Resolve raw identity first; apply this authorization even to disk-only lookups. */
  canReadSession?: (target: Pick<BotReadTarget, "agentKind" | "sessionId" | "runtimeId" | "cwd">) => Promise<boolean>;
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
    requireCurrent?: () => void;
    promptCommandId?: string;
    prompt?: string;
    configuration?: SessionConfigurationValues;
    savedCodexPermissionIds?: readonly string[];
    launchPermissions?: Record<string, string>;
    launchBinding?: string;
    binding?: WorkerBinding;
  }) => Promise<{ binding?: WorkerBinding; agentKind: AgentKind; sessionId: string | null; runtimeId: string; workerPermissionNotice?: string; localWait?: boolean }>;
  workerTurn?: (runtimeId: string, sessionId: string, kind: AgentKind, turnId: string) => unknown;
  prepareWorker?: (params: {
    runtimeId: string; sessionId: string; expectedCwd: string; binding: WorkerBinding; requested: WorkerSelection;
  }) => Promise<WorkerBinding>;
  sendPrompt: (params: {
    requireCurrent?: () => void;
    launchPermissions?: Record<string, string>;
    binding?: WorkerBinding;
    promptCommandId?: string;
    delivery?: "followUp";
    runtimeId: string;
    agentKind: AgentKind;
    sessionId: string;
    text: string;
    expectedCwd?: string;
  }) => Promise<boolean | "launch_blocked">;
  stopRuntime?: (params: {
    freshWorkerOnly?: boolean;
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
  readSessionOutput?: (params: BotReadTarget) => Promise<BotSessionOutput | null>;
  listApprovals?: (params: {
    runtimeId?: string | null;
    sessionId?: string | null;
  }) => Promise<readonly BotPendingApproval[]>;
  respondApproval?: (params: {
    runtimeId: string;
    requestId: string;
    extensionId: string;
    optionId?: string;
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
    options?: {
      displayText?: string;
      directOwner?: boolean;
      silentTrigger?: boolean;
      attachments?: readonly string[];
    },
  ) => Promise<boolean>;
  submitForemanPromptAndWait?: (
    botId: string,
    promptText: string,
    options?: {
      displayText?: string;
      directOwner?: boolean;
      silentTrigger?: boolean;
      attachments?: readonly string[];
      connectorTurn?: ActiveTurnConnectorContext;
    },
  ) => Promise<{ ok: boolean; text: string; outcome: "completed" | "aborted" | "error"; errorMessage?: string | undefined }>;
  runForemanBackgroundTurn?: (
    botId: string,
    promptText: string,
    options?: { displayText?: string; silentTrigger?: boolean },
  ) => Promise<{ ok: boolean; text: string; errorMessage?: string }>;
  stopForemanRun?: (botId: string) => Promise<void>;
  resetForemanSession?: (botId: string) => Promise<void>;
  refreshForemanMetadata?: (botId: string) => Promise<void>;
  takeForemanOffline?: (botId: string, reason?: string) => Promise<void>;
  foremanRuntimeStatus?: (runtimeId: string) => BotStatus;
  availableEngines?: () => readonly BotEngineOption[];
  ensureAgyRuntime?: () => Promise<AgyRuntime>;
  peekAgyRuntime?: () => AgyRuntime | undefined;
  claudeConfigDir?: () => string;
  querySubscriptionQuota?: (args?: {
    agentKind?: SubscriptionQuotaAgentKind;
    includeStandby?: boolean;
  }) => Promise<unknown>;
  switchSubscriptionAccount?: (args: {
    agentKind: SubscriptionQuotaAgentKind;
    accountId: string;
    defaultModel?: string;
  }) => Promise<unknown>;
  autoSwitchSubscriptionBeforeDispatch?: (args: {
    agentKind: AgentKind;
    requestedModel?: string | null;
    currentEvaluation?: EvaluatedAgentQuota | null;
  }) => Promise<SubscriptionAutoSwitchOutcome | null>;
  desktopControl?: DesktopMcpController;
  onExternalEngineSessionBound?: (botId: string, engineKind: BotEngineKind, engineSessionId: string) => void;
  createEngineAdapter?: (input: {
    botId: string;
    engineKind: BotEngineKind;
    botHome: string;
    stateDir: string;
    mcpToken: string;
    resolveCwd: () => string;
    resolveExtraDirs: () => readonly string[];
    buildSystemPrompt: () => Promise<string>;
    initialSessionId: string | null;
    initialModel: string | null;
    initialThinking: string | null;
    initialPermissionMode: string | null;
  }) => BotEngineAdapter;
  onChanged?: (snapshot: HostBotSnapshot) => void;
};

type OwnerTurnContext = {
  text: string;
  at: number;
  conversation: number;
  proposal?: Suggestion;
  turn: string;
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
  quotaCacheOptions?: BotQuotaCacheOptions;
  desktopControl?: DesktopMcpController;
  connectorAdapterFactory?: BotConnectorAdapterFactory;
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
  readonly #schedules: BotSchedulesManager;
  readonly #modelResolver: BotModelResolver;
  readonly #quotaCache: BotQuotaAwarenessCache;
  readonly #connectors: BotConnectorRuntime;
  readonly #mcpToken = randomBytes(32).toString("base64url");
  readonly #foremanTools: AgentTool[];
  readonly #coreEngine: BotCoreEngine;
  readonly #orbisAdapter: BotManagedOrbisSession;
  #activeAdapter: BotEngineAdapter;
  #engineSessionGeneration = 0;
  #activeEngineKind: BotEngineKind = "orbis";
  #activeAdapterBuiltWithoutHost = false;
  #ensuringAdapter: Promise<BotEngineAdapter> | null = null;
  readonly #historyService: BotHistoryService;
  #extensionManager: ExtensionManager | undefined;
  #fallbackExtensionManager: ExtensionManager | undefined;
  #desktopControl: DesktopMcpController | undefined;
  #callbacks: BotHostCallbacks | undefined;
  #peerCallbacks: BotPeerCallbacks | undefined;
  #ledgerCache: PersistedBotLedger | undefined;
  #ledgerReady?: Promise<PersistedBotLedger>;
  #pendingWatches = new Map<BotDispatchItem, number>();
  #watchRecovery: Promise<void> | undefined;
  #ledgerTail: Promise<void> = Promise.resolve();
  #internalCache: PersistedBotInternalState | undefined;
  readonly #migratedLegacyRuntimeIds = new Set<string>();
  readonly #migratedLegacySessionIds = new Set<string>();
  readonly #background = new BotBackgroundQueue();
  readonly #backgroundTimeoutMs: number;
  #loadingInternal: Promise<PersistedBotInternalState> | undefined;
  #authorizationEpoch = 0;
  #events = Promise.resolve();
  #writes = Promise.resolve();
  readonly #progress = new Map<string, WorkerProgress>();
  readonly #edgeTimers = new Map<BotDispatchItem, Map<WorkerEdge, ReturnType<typeof setTimeout>>>();
  #sawRunning = new WeakSet<BotDispatchItem>();
  #disposed = false;
  #conversation = 0;
  readonly #ownerTurn = new AsyncLocalStorage<OwnerTurnContext>();
  readonly #externalCaller = new AsyncLocalStorage<"gemini_mcp">();
  #externalOrchestrationEnabled = false;
  #activeOwnerTurn: OwnerTurnContext | undefined;
  #activeConnectorTurn: ActiveTurnConnectorContext | undefined;
  #activeTurnKind: "owner" | "background" | null = null;
  #promptMutex: Promise<void> = Promise.resolve();
  readonly #autoReleaseTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // The serialized event queue can be blocked on history I/O. Revoke the
  // corresponding read lease synchronously when a different turn is enqueued.
  readonly #turnSummaryGeneration = new WeakMap<PersistedItemMeta, number>();
  // A cold ledger or a not-yet-restored watch has no item metadata to revoke.
  // Keep just the queued starts until their own serialized slot begins.
  readonly #unboundTurnStarts = new Set<Parameters<BotManager["observeRuntimeUpdate"]>[0]>();
  readonly #turnSummaryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #waitTimers = new Map<string, ReturnType<typeof setTimeout>>();
  #decisionExpiryTimer: ReturnType<typeof setTimeout> | null = null;
  readonly #inTurnConsumedDecisionIds = new Set<string>();
  readonly #runningWaitChecks = new Set<string>();
  readonly #repoRootCache = new Map<string, string | null>();
  readonly #listeners = new Set<(snapshot: HostBotSnapshot) => void>();
  readonly #preparingWorkers = new Set<string>();
  readonly #cachedCatalogModels = new Map<AgentKind, BotDispatchPoolModelItem[]>();
  readonly #catalogProbedAt = new Map<AgentKind, number>();
  readonly #catalogWarmupPendingKinds = new Set<AgentKind>();
  #catalogWarmupInFlight: Promise<boolean> | null = null;
  readonly #quotaCooldown = new QuotaExhaustedCooldownTracker();
  #dispatchesInOwnerEpoch = { conversation: -1, count: 0 };
  #launchSlots = 0;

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
    this.#quotaCache = new BotQuotaAwarenessCache(options?.quotaCacheOptions);
    this.#desktopControl = options?.desktopControl;
    const connectorVaultDir = join(this.#stateDir, "connector-vault", this.#botId);
    this.#connectors = new BotConnectorRuntime(
      this.#homeDir,
      {
        botId: this.#botId,
        getBotName: async () => (await this.#loadLedger()).name || this.#defaultName,
        isBotEnabled: async () => (await this.#loadLedger()).enabled,
        power: this.#power,
        isDirectOwnerTurn: () =>
          Boolean(this.#ownerTurn.getStore() ?? (this.#activeTurnKind === "owner" ? this.#activeOwnerTurn : undefined)) &&
          !this.#isRestrictedNonOwnerTurn(),
        isAllowedOutboundFilePath: async (realAbsPath) => {
          const ledger = await this.#loadLedger();
          const canonicalCandidate = this.#canonicalPrimaryPath(realAbsPath);
          const within = (p: string, root: string) =>
            p === root || p.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);

          const uploadsRoot = this.#canonicalPrimaryPath(join(this.#homeDir, "uploads"));
          if (within(canonicalCandidate, uploadsRoot)) {
            return true;
          }

          // Never allow attaching internal Host / Bot state, secrets, SOUL.md, MEMORY.md, or vaults
          const canonicalStateDir = this.#canonicalPrimaryPath(this.#stateDir);
          const canonicalHomeDir = this.#canonicalPrimaryPath(this.#homeDir);
          if (within(canonicalCandidate, canonicalStateDir) || within(canonicalCandidate, canonicalHomeDir)) {
            return false;
          }

          const extraRoots = this.#authorizedWorktreeDirs().map((r) => this.#canonicalPrimaryPath(r));
          if (extraRoots.some((root) => within(canonicalCandidate, root))) {
            return true;
          }

          const boundDirs = ledger.projectDirs ?? [];
          if (boundDirs.length === 0) {
            // Unbound default bot: allow non-state files only during direct Owner turns
            return !this.#isRestrictedNonOwnerTurn() && Boolean(this.#ownerTurn.getStore() ?? this.#activeOwnerTurn);
          }

          return this.#isPathWithinProjectScope(canonicalCandidate, ledger);
        },
        executeInboundTurn: async (input) => {
          if (this.#callbacks?.submitForemanPromptAndWait) {
            const out = await this.#callbacks.submitForemanPromptAndWait(this.#botId, input.promptText, {
              displayText: input.displayText,
              directOwner: input.isOwner,
              silentTrigger: input.silentTrigger,
              ...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
              ...(input.connectorTurn !== undefined ? { connectorTurn: input.connectorTurn } : {}),
            });
            return {
              ok: out.ok,
              text: out.text,
              ...(out.errorMessage !== undefined ? { errorMessage: out.errorMessage } : {}),
            };
          }
          if (input.isOwner && !input.silentTrigger) {
            const out = await this.promptFromOwner(input.displayText, input.promptText);
            return {
              ok: out.ok,
              text: out.text,
              ...(out.errorMessage !== undefined ? { errorMessage: out.errorMessage } : {}),
            };
          }
          const out = await this.promptFromBackground(input.promptText);
          return {
            ok: out.ok,
            text: out.text,
            ...(out.errorMessage !== undefined ? { errorMessage: out.errorMessage } : {}),
          };
        },
        resolveCardApproval: async (input) => {
          const res = await this.respondPendingAction(input);
          return {
            ok: res.status === "applied",
            ...(res.message !== undefined ? { message: res.message } : {}),
          };
        },
        resolveCardDecision: async ({ decisionId, optionId }) => {
          const res = await this.respondAsyncDecision({
            decisionId,
            action: "select",
            optionIds: [optionId],
          });
          return {
            ok: res.status === "applied",
            ...(res.message !== undefined ? { message: res.message } : {}),
          };
        },
        onStateChanged: () => {
          void this.read()
            .then((snap) => this.#notify(snap))
            .catch(() => undefined);
        },
      },
      {
        vaultDir: connectorVaultDir,
        ...(options?.connectorAdapterFactory ? { adapterFactory: options.connectorAdapterFactory } : {}),
      },
    );

    this.#modelResolver =
      options?.modelResolver ??
      new BotModelResolver({
        ...(options?.providers ? { providers: options.providers } : {}),
        botAuthPath: join(this.#stateDir, "bot", "auth.json"),
        piAgentDir: "",
      });

    this.#historyService = new BotHistoryService({
      listSessions: target => this.#collectHistorySessionRecords(target),
      readSessionTranscript: async (session, maxMessages) => {
        const cb = this.#callbacks;
        if (!session.online && cb?.readExchange && this.#ownerTurn.getStore()?.proposal?.sessions.some(s =>
          suggestionKey(s) === suggestionKey(session))) {
          const current = await this.#ordinarySessions(await this.#loadLedger(), cb);
          if (!current.some(s => suggestionKey(s) === suggestionKey(session))) return { messages: [] };
          const exchange = await cb.readExchange(session).catch(() => undefined);
          return { messages: exchange ? [{ role: "user", text: exchange.request }, { role: "assistant", text: exchange.result }] : [] };
        }
        const out = await cb?.readSessionOutput?.({ ...session, limit: maxMessages }).catch(() => null);
        if (!out || out.runtimeId !== session.runtimeId || out.sessionId !== session.sessionId ||
            (out.agentKind && out.agentKind !== session.agentKind)) return { messages: [] };
        return {
          messages: out.entries.map(e => ({ ...e, role: e.role === "tool" ? "system" as const : e.role })),
          ...(out.firstMessage === undefined ? {} : { firstMessage: out.firstMessage }),
          ...(out.availability === undefined ? {} : { availability: out.availability }),
          ...(out.truncated ? { truncated: true } : {}),
          ...(session.online && (out.status === "idle" || out.status === "running" || out.status === "needs_you") ? { status: out.status } : {}),
          pendingPrompt: out.pendingPrompt,
        };
      },
    });

    const codingTools = createBotCodingTools({
      botHomeDir: this.#homeDir,
      getProjectDirs: () => this.#ledgerCache?.projectDirs ?? [],
      getExtraAllowedRoots: () => this.#authorizedWorktreeDirs(),
      getForbiddenPaths: () => [
        join(this.#stateDir, "connector-vault"),
        this.#ledgerPath,
        this.#internalStatePath,
        join(this.#stateDir, "bot", "auth.json"),
      ],
      isRestrictedNonOwnerTurn: () => this.#isRestrictedNonOwnerTurn(),
    });
    this.#foremanTools = createBotForemanTools(this.#createForemanToolCallbacks());

    this.#coreEngine = new BotCoreEngine({
      cwd: this.#homeDir,
      sessionsRoot: this.#sessionsRoot,
      modelResolver: this.#modelResolver,
      preferredModelId: () => this.#ledgerCache?.modelId ?? null,
      buildSystemPrompt: (context) => this.#buildForemanSystemPrompt(context),
      tools: [...codingTools, ...this.#foremanTools],
    });

    this.#orbisAdapter = new BotManagedOrbisSession({
      botId: this.#botId,
      botHome: this.#homeDir,
      engine: this.#coreEngine,
      modelResolver: this.#modelResolver,
      getPreferredModelId: () => this.#ledgerCache?.modelId ?? null,
      onConfigureModel: async (modelId) => {
        await this.configure({ modelId });
      },
      onConfigureThinking: async (thinkingLevel) => {
        const res = await this.configure({ thinkingLevel });
        return res.status !== "error";
      },
    });
    this.#activeAdapter = this.#orbisAdapter;

    this.#scheduler = new BotBackgroundScheduler({
      power: this.#power,
      readState: () => this.#readBackgroundSchedulerState(),
      runTidyUp: () => this.#runScheduledTidyUp(),
      runLookAround: () => this.#runScheduledLookAround(),
      recordTidyUpOutcome: (outcome) => this.#recordBackgroundOutcome("tidy_up", outcome),
      recordLookAroundOutcome: (outcome) => this.#recordBackgroundOutcome("look_around", outcome),
    });

    this.#schedules = new BotSchedulesManager({
      botHomeDir: this.#homeDir,
      power: this.#power,
      isBotEnabled: async () => !this.#disposed && (await this.#loadLedger()).enabled,
      getProjectDirs: async () => (await this.#loadLedger()).projectDirs ?? [],
      isPathWithinProjectScope: async (candidatePath) =>
        this.#isPathWithinProjectScope(candidatePath, await this.#loadLedger()),
      runForemanAction: (schedule) => this.#runScheduledForemanAction(schedule),
      runWorkerAction: (schedule) => this.#runScheduledWorkerAction(schedule),
      notifyFailure: (notice) => this.#notifyScheduleFailure(notice),
      onChanged: () => {
        if (this.#disposed) return;
        void this.read()
          .then((snap) => {
            if (!this.#disposed) this.#notify(snap);
          })
          .catch(() => undefined);
      },
    });
  }

  get botId(): string { return this.#botId; }
  get schedules(): BotSchedulesManager { return this.#schedules; }
  get isDefault(): boolean { return this.#isDefault; }
  get runtimeId(): string { return botRuntimeId(this.#botId); }
  get homeDir(): string { return this.#homeDir; }
  get skillsDir(): string { return join(this.#homeDir, "skills"); }
  get modelResolver(): BotModelResolver { return this.#modelResolver; }
  get coreEngine(): BotCoreEngine { return this.#coreEngine; }
  get foremanTools(): readonly AgentTool[] { return this.#foremanTools; }
  get engineKind(): BotEngineKind { return this.#activeEngineKind; }
  get engineAdapter(): BotEngineAdapter { return this.#activeAdapter; }
  get engineSessionGeneration(): number { return this.#engineSessionGeneration; }

  async ensureEngineAdapter(): Promise<BotEngineAdapter> {
    if (this.#disposed) {
      return this.#orbisAdapter;
    }
    if (this.#ensuringAdapter) {
      return this.#ensuringAdapter;
    }
    const task = (async (): Promise<BotEngineAdapter> => {
      const ledger = await this.#loadLedger();
      if (this.#disposed) {
        return this.#orbisAdapter;
      }
      const desired: BotEngineKind = ledger.engineKind ?? "orbis";
      if (this.#activeEngineKind !== desired) {
        const oldAdapter = this.#activeAdapter;
        const nextAdapter = this.#buildAdapterFor(desired, ledger);
        if (this.#disposed) {
          if (nextAdapter !== this.#orbisAdapter) {
            await nextAdapter.close().catch(() => undefined);
          }
          return this.#orbisAdapter;
        }
        this.#activeAdapter = nextAdapter;
        this.#activeEngineKind = desired;
        this.#activeAdapterBuiltWithoutHost = desired !== "orbis" && this.#callbacks === undefined;
        if (oldAdapter !== this.#orbisAdapter) {
          await oldAdapter.close().catch(() => undefined);
        }
        if (this.#disposed && this.#activeAdapter !== this.#orbisAdapter) {
          const dangling = this.#activeAdapter;
          this.#activeAdapter = this.#orbisAdapter;
          this.#activeEngineKind = "orbis";
          this.#activeAdapterBuiltWithoutHost = false;
          await dangling.close().catch(() => undefined);
          return this.#orbisAdapter;
        }
      }
      return this.#activeAdapter;
    })().finally(() => {
      if (this.#ensuringAdapter === task) {
        this.#ensuringAdapter = null;
      }
    });
    this.#ensuringAdapter = task;
    return task;
  }

  #resolveEngineCwd(): string {
    const dirs = this.#ledgerCache?.projectDirs ?? [];
    for (const dir of dirs) {
      if (!dir) continue;
      try {
        if (statSync(dir).isDirectory()) return dir;
      } catch {
        // Fallback to next bound directory or bot home
      }
    }
    return this.#homeDir;
  }

  #buildAdapterFor(kind: BotEngineKind, ledger: PersistedBotLedger): BotEngineAdapter {
    if (kind === "orbis") return this.#orbisAdapter;
    const initialSessionId = ledger.engineSessionId ?? null;
    const initialModel = ledger.engineModel ?? null;
    const initialThinking = ledger.engineThinking ?? null;
    const initialPermissionMode = ledger.enginePermissionMode ?? null;
    const resolveCwd = () => this.#resolveEngineCwd();
    const resolveExtraDirs = () => [...(this.#ledgerCache?.projectDirs ?? []), ...this.#authorizedWorktreeDirs()];
    const buildSystemPrompt = () => this.#buildForemanSystemPrompt();

    if (this.#callbacks?.createEngineAdapter) {
      return this.#callbacks.createEngineAdapter({
        botId: this.#botId,
        engineKind: kind,
        botHome: this.#homeDir,
        stateDir: this.#stateDir,
        mcpToken: this.#mcpToken,
        resolveCwd,
        resolveExtraDirs,
        buildSystemPrompt,
        initialSessionId,
        initialModel,
        initialThinking,
        initialPermissionMode,
      });
    }

    switch (kind) {
      case "pi": {
        const adapter: BotEngineAdapter = new BotManagedPiSession({
          botId: this.#botId,
          botHome: this.#homeDir,
          stateDir: this.#stateDir,
          mcpToken: this.#mcpToken,
          resolveCwd,
          initialSessionId,
          initialModel,
          initialThinking,
          onSessionBound: (nativeSessionId) => {
            void this.recordExternalEngineSession(nativeSessionId, adapter).catch(() => undefined);
          },
          onPreferencesChanged: (prefs) => {
            void this.updateEnginePreferences({
              ...(prefs.model !== undefined ? { model: prefs.model } : {}),
              ...(prefs.thinking !== undefined ? { thinking: prefs.thinking } : {}),
            }).catch(() => undefined);
          },
        });
        return adapter;
      }
      case "agy": {
        const initialApprovalMode =
          initialPermissionMode && isAgyApprovalMode(initialPermissionMode)
            ? initialPermissionMode
            : undefined;
        const adapter: BotEngineAdapter = new BotManagedAgySession({
          botId: this.#botId,
          botHome: this.#homeDir,
          stateDir: this.#stateDir,
          mcpToken: this.#mcpToken,
          resolveCwd,
          buildSystemPrompt,
          ensureAgyRuntime: () => {
            if (!this.#callbacks?.ensureAgyRuntime) {
              throw new Error("Antigravity CLI 未就绪");
            }
            return this.#callbacks.ensureAgyRuntime();
          },
          peekAgyRuntime: () => this.#callbacks?.peekAgyRuntime?.(),
          initialSessionId,
          initialModel,
          initialThinking,
          ...(initialApprovalMode !== undefined ? { initialApprovalMode } : {}),
          onSessionBound: (nativeSessionId) => {
            void this.recordExternalEngineSession(nativeSessionId, adapter).catch(() => undefined);
          },
          onPreferencesChanged: (prefs) => {
            void this.updateEnginePreferences({
              ...(prefs.model !== undefined ? { model: prefs.model } : {}),
              ...(prefs.thinking !== undefined ? { thinking: prefs.thinking } : {}),
              ...(prefs.approvalMode !== undefined ? { permissionMode: prefs.approvalMode } : {}),
            }).catch(() => undefined);
          },
        });
        return adapter;
      }
      case "codex": {
        const adapter: BotEngineAdapter = new BotManagedCodexSession({
          botId: this.#botId,
          botHome: this.#homeDir,
          stateDir: this.#stateDir,
          mcpToken: this.#mcpToken,
          resolveCwd,
          buildSystemPrompt,
          initialSessionId,
          initialModel,
          initialThinking,
          initialPermissionMode,
          onSessionBound: (nativeSessionId) => {
            void this.recordExternalEngineSession(nativeSessionId, adapter).catch(() => undefined);
          },
          onPreferencesChanged: (prefs) => {
            void this.updateEnginePreferences({
              ...(prefs.model !== undefined ? { model: prefs.model } : {}),
              ...(prefs.thinking !== undefined ? { thinking: prefs.thinking } : {}),
              ...(prefs.permissionMode !== undefined ? { permissionMode: prefs.permissionMode } : {}),
            }).catch(() => undefined);
          },
        });
        return adapter;
      }
      case "claude": {
        const adapter: BotEngineAdapter = new BotManagedClaudeSession({
          botId: this.#botId,
          botHome: this.#homeDir,
          stateDir: this.#stateDir,
          configDir: this.#callbacks?.claudeConfigDir?.() ?? join(homedir(), ".claude"),
          mcpToken: this.#mcpToken,
          resolveCwd,
          resolveExtraDirs,
          buildSystemPrompt,
          initialSessionId,
          initialModel,
          initialThinking,
          initialPermissionMode,
          onSessionBound: (nativeSessionId) => {
            void this.recordExternalEngineSession(nativeSessionId, adapter).catch(() => undefined);
          },
          onPreferencesChanged: (prefs) => {
            void this.updateEnginePreferences({
              ...(prefs.model !== undefined ? { model: prefs.model } : {}),
              ...(prefs.thinking !== undefined ? { thinking: prefs.thinking } : {}),
              ...(prefs.permissionMode !== undefined ? { permissionMode: prefs.permissionMode } : {}),
            }).catch(() => undefined);
          },
        });
        return adapter;
      }
    }
  }

  async handleMcpRequest(
    input: { mcpToken: string; body: unknown },
    signal?: AbortSignal,
  ): Promise<{ status: number; body?: unknown }> {
    const expectedBuf = Buffer.from(this.#mcpToken, "utf8");
    const providedBuf = Buffer.from(typeof input.mcpToken === "string" ? input.mcpToken : "", "utf8");
    if (expectedBuf.length !== providedBuf.length || !timingSafeEqual(expectedBuf, providedBuf)) {
      return { status: 401, body: { error: "unauthorized" } };
    }
    const run = () =>
      handleBotMcpJsonRpc(
        {
          botId: this.#botId,
          token: this.#mcpToken,
          getTools: () => this.#foremanTools,
          buildSystemPrompt: () => this.#buildForemanSystemPrompt(),
        },
        input.body,
        signal,
      );
    const ownerTurn = this.#activeTurnKind === "owner" ? this.#activeOwnerTurn : undefined;
    const connectorTurn = this.#activeConnectorTurn;
    const runWithConnector = () =>
      connectorTurn !== undefined
        ? this.#connectors.runWithTurnContext(connectorTurn, run)
        : run();
    return ownerTurn !== undefined
      ? this.#ownerTurn.run(ownerTurn, runWithConnector)
      : runWithConnector();
  }

  #hasActiveExternalWorkers(ledger: PersistedBotLedger | undefined): boolean {
    if (!ledger) return false;
    return ledger.items.some(
      (i) =>
        Boolean(i.runtimeId || i.sessionId) &&
        (i.orchestrator === "gemini_mcp" || this.#internalCache?.itemMeta[i.id]?.orchestrator === "gemini_mcp") &&
        !this.#isItemWorkbenchTerminal(i),
    );
  }

  #isWorkbenchActive(ledger: PersistedBotLedger | undefined): boolean {
    return Boolean(ledger && (ledger.enabled || this.#externalOrchestrationEnabled || this.#hasActiveExternalWorkers(ledger)));
  }

  get externalOrchestrationEnabled(): boolean {
    return this.#externalOrchestrationEnabled;
  }

  setExternalOrchestrationEnabled(enabled: boolean): void {
    if (this.#externalOrchestrationEnabled === enabled) return;
    this.#externalOrchestrationEnabled = enabled;
    if (this.#disposed) return;
    if (enabled && this.#callbacks) {
      void this.#recoverEvents().catch(() => undefined);
      void this.#reconcileQueuedDependents().catch(() => undefined);
    } else if (!enabled && !this.#ledgerCache?.enabled && !this.#hasActiveExternalWorkers(this.#ledgerCache)) {
      this.#clearEdges();
    }
  }

  async runAsExternalOrchestrator<T>(
    fn: (callbacks: BotForemanToolCallbacks) => Promise<T>,
  ): Promise<T> {
    if (this.#disposed) throw new BotError("服务已关闭");
    if (!this.#externalOrchestrationEnabled) {
      throw new BotError("Gemini MCP 的 Agent 编排调度当前未开启");
    }
    const callbacks = this.#createForemanToolCallbacks();
    return this.#externalCaller.run("gemini_mcp", () => this.#ownerTurn.exit(() => fn(callbacks)));
  }

  async waitWorkers(
    args: {
      itemIds?: readonly string[];
      waitMode?: "any" | "all";
      timeoutMs?: number;
    } = {},
    signal?: AbortSignal,
  ): Promise<{
    ok: true;
    botId: string;
    timedOut: boolean;
    reason: "settled" | "needs_attention" | "timeout" | "no_active_workers";
    waitMode: "any" | "all";
    elapsedMs: number;
    allSettled: boolean;
    runningIds: string[];
    attentionIds: string[];
    completedIds: string[];
    failedIds: string[];
    missingIds: string[];
    items: Array<Record<string, unknown>>;
  }> {
    if (this.#disposed) throw new BotError("服务已关闭");
    signal?.throwIfAborted();
    const startedAt = Date.now();
    const waitMode: "any" | "all" = args.waitMode === "all" ? "all" : "any";
    const timeoutMs = Math.min(
      Math.max(typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs) ? Math.floor(args.timeoutMs) : 25_000, 100),
      45_000,
    );
    const explicitIds = Array.isArray(args.itemIds)
      ? [...new Set(args.itemIds.map((id) => (typeof id === "string" ? id.trim() : "")).filter(Boolean))]
      : [];

    const readTargetState = async (targetIds: readonly string[]) => {
      const [ledger, internal] = await Promise.all([this.#loadLedgerWithWatches(), this.#loadInternalState()]);
      const scoped = ledger.items.filter((i) => this.#canManageItem(ledger, i) || (i.status === "failed" && !i.branch));
      const byId = new Map(scoped.map((i) => [i.id, i]));
      const settledById = new Map((ledger.settledRecords ?? []).map((r) => [r.id, r]));

      const runningIds: string[] = [];
      const attentionIds: string[] = [];
      const completedIds: string[] = [];
      const failedIds: string[] = [];
      const missingIds: string[] = [];

      const formatItem = (item: BotDispatchItem): Record<string, unknown> => {
        const meta = internal.itemMeta[item.id];
        const displayText = (text: string) => (meta?.workerToken ? workerDisplayText(text, meta) : text);
        return {
          itemId: item.id,
          found: true,
          title: item.title,
          agentKind: item.agentKind,
          origin: item.origin ?? "dispatched",
          status: item.status,
          repoPath: item.repoPath,
          cwd: item.cwd,
          branch: item.branch,
          runtimeId: item.runtimeId,
          sessionId: item.sessionId,
          round: item.round ?? 1,
          ...(item.activitySummary ? { activitySummary: item.activitySummary } : {}),
          summary: item.summary === null ? null : displayText(item.summary),
          ...(meta?.lastTurnOutput
            ? { lastTurnOutput: displayText(meta.lastTurnOutput).slice(0, 4096) }
            : {}),
          ...(item.changedFilesCount !== undefined
            ? {
                changedFilesCount: item.changedFilesCount,
                diffAdditions: item.diffAdditions ?? 0,
                diffDeletions: item.diffDeletions ?? 0,
              }
            : {}),
          ...(meta?.diffStatLines?.length ? { diffStatLines: meta.diffStatLines.slice(0, 16) } : {}),
          ...(meta?.binding?.blocked ? { blockedConfig: meta.binding.blocked } : {}),
          pendingPrompt: item.pendingPrompt,
          pendingAction: item.pendingAction ?? null,
          updatedAt: item.updatedAt,
        };
      };

      const isFinalizingSummary = (i: BotDispatchItem) =>
        i.status === "completed" && !i.summary && Boolean(internal.itemMeta[i.id]?.pendingTurnSummary);

      const effectiveIds =
        targetIds.length > 0
          ? targetIds
          : scoped.filter((i) => i.status === "running" || i.status === "needs_you" || isFinalizingSummary(i)).map((i) => i.id);

      if (effectiveIds.length === 0) {
        return {
          noActive: true,
          ready: true,
          reason: "no_active_workers" as const,
          allSettled: true,
          runningIds,
          attentionIds,
          completedIds,
          failedIds,
          missingIds,
          items: scoped.slice(0, 12).map(formatItem),
        };
      }

      const items: Array<Record<string, unknown>> = [];
      for (const id of effectiveIds) {
        const live = byId.get(id);
        if (live) {
          const finalizing = isFinalizingSummary(live);
          if (live.status === "running" || finalizing) runningIds.push(id);
          else if (live.status === "needs_you") attentionIds.push(id);
          else if (live.status === "completed") completedIds.push(id);
          else if (live.status === "failed") failedIds.push(id);
          const formatted = formatItem(live);
          if (finalizing) formatted.status = "running";
          items.push(formatted);
          continue;
        }
        const settled = settledById.get(id);
        if (settled) {
          completedIds.push(id);
          items.push({
            itemId: settled.id,
            found: true,
            title: settled.title,
            status: "completed",
            settled: true,
            summary: settled.summary,
            settledAt: settled.settledAt,
          });
          continue;
        }
        missingIds.push(id);
        items.push({ itemId: id, found: false, status: "not_found" });
      }

      const allSettled = runningIds.length === 0 && attentionIds.length === 0;
      const hasAttention = attentionIds.length > 0;
      const hasAnyProgress = completedIds.length > 0 || failedIds.length > 0 || missingIds.length > 0;
      const ready = hasAttention || allSettled || (waitMode === "any" && hasAnyProgress);
      const reason: "settled" | "needs_attention" = hasAttention ? "needs_attention" : "settled";

      return {
        noActive: false,
        ready,
        reason,
        allSettled,
        runningIds,
        attentionIds,
        completedIds,
        failedIds,
        missingIds,
        items,
      };
    };

    const initial = await readTargetState(explicitIds);
    const lockedIds =
      explicitIds.length > 0
        ? explicitIds
        : initial.items
            .map((entry) => (typeof entry.itemId === "string" ? entry.itemId : ""))
            .filter(Boolean);

    if (initial.ready) {
      return {
        ok: true,
        botId: this.#botId,
        timedOut: false,
        reason: initial.reason,
        waitMode,
        elapsedMs: Date.now() - startedAt,
        allSettled: initial.allSettled,
        runningIds: initial.runningIds,
        attentionIds: initial.attentionIds,
        completedIds: initial.completedIds,
        failedIds: initial.failedIds,
        missingIds: initial.missingIds,
        items: initial.items,
      };
    }

    return await new Promise((resolvePromise, rejectPromise) => {
      let settled = false;
      let checking = false;
      let dirtyWhileChecking = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let unsubscribe: (() => void) | undefined;

      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        unsubscribe?.();
        unsubscribe = undefined;
        signal?.removeEventListener("abort", onAbort);
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectPromise(signal?.reason instanceof Error ? signal.reason : new Error("wait_workers aborted"));
      };

      const evaluateNow = async (forceTimeout = false) => {
        if (settled) return;
        if (checking && !forceTimeout) {
          dirtyWhileChecking = true;
          return;
        }
        checking = true;
        try {
          do {
            dirtyWhileChecking = false;
            const snap = await readTargetState(lockedIds);
            if (settled) return;
            if (snap.ready || forceTimeout) {
              settled = true;
              cleanup();
              const timedOut = !snap.ready && forceTimeout;
              resolvePromise({
                ok: true,
                botId: this.#botId,
                timedOut,
                reason: timedOut ? "timeout" : snap.reason,
                waitMode,
                elapsedMs: Date.now() - startedAt,
                allSettled: snap.allSettled,
                runningIds: snap.runningIds,
                attentionIds: snap.attentionIds,
                completedIds: snap.completedIds,
                failedIds: snap.failedIds,
                missingIds: snap.missingIds,
                items: snap.items,
              });
              return;
            }
          } while (dirtyWhileChecking && !settled);
        } catch (err) {
          if (!settled) {
            settled = true;
            cleanup();
            rejectPromise(err);
          }
        } finally {
          checking = false;
        }
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      unsubscribe = this.subscribe(() => {
        void evaluateNow(false);
      });
      timer = setTimeout(() => {
        void evaluateNow(true);
      }, timeoutMs);
      timer.unref?.();
      void evaluateNow(false);
    });
  }

  async recordExternalEngineSession(engineSessionId: string, adapter = this.#activeAdapter): Promise<void> {
    // Capture before the first await: reset may reuse this exact adapter.
    const generation = this.#engineSessionGeneration;
    const current = () => !this.#disposed && generation === this.#engineSessionGeneration && adapter === this.#activeAdapter;
    const trimmed = engineSessionId.trim().slice(0, 256);
    if (!trimmed || isBotRuntimeId(trimmed)) return;
    const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
    await this.#queueLedgerWrite(async () => {
      if (!current()) return;
      const prev = ledger.engineSessionId;
      if (prev === trimmed) return;
      if (this.#retireEngineSessionId(internal, prev)) {
        await this.#saveInternalState(internal);
      }
      if (!current()) return;
      await this.#commitLedger(ledger, { engineSessionId: trimmed }, undefined, undefined, { preserveRevision: true });
    });
    if (current()) {
      this.#callbacks?.onExternalEngineSessionBound?.(this.#botId, adapter.kind, trimmed);
    }
  }

  async updateEnginePreferences(patch: {
    model?: string | null;
    thinking?: string | null;
    permissionMode?: string | null;
  }): Promise<void> {
    const ledger = await this.#loadLedger();
    await this.#queueLedgerWrite(async () => {
      const changes: Partial<PersistedBotLedger> = {};
      let changed = false;
      if (patch.model !== undefined) {
        const next = patch.model?.trim().slice(0, 160) || null;
        if (next !== (ledger.engineModel ?? null)) {
          changes.engineModel = next;
          changed = true;
        }
      }
      if (patch.thinking !== undefined) {
        const next = patch.thinking?.trim().slice(0, 64) || null;
        if (next !== (ledger.engineThinking ?? null)) {
          changes.engineThinking = next;
          changed = true;
        }
      }
      if (patch.permissionMode !== undefined) {
        const next = patch.permissionMode?.trim().slice(0, 64) || null;
        if (next !== (ledger.enginePermissionMode ?? null)) {
          changes.enginePermissionMode = next;
          changed = true;
        }
      }
      if (!changed) return;
      await this.#commitLedger(ledger, changes, undefined, undefined, { preserveRevision: true });
    });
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
    const res = await expandBotSkillCommand({ skillsDir: this.skillsDir, text });
    return res.expandedText;
  }

  attachExtensions(extensions: ExtensionManager | undefined): void {
    this.#extensionManager = extensions;
  }

  attachDesktopControl(desktopControl: DesktopMcpController | undefined): void {
    this.#desktopControl = desktopControl;
  }

  #resolveExtensionManager(): ExtensionManager {
    if (this.#extensionManager) return this.#extensionManager;
    if (!this.#fallbackExtensionManager) {
      this.#fallbackExtensionManager = new ExtensionManager(this.#stateDir, { botStateDir: this.#stateDir });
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

    return { ok: true, botId: this.#botId, target: selfTarget, count: filtered.length, skills: filtered };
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
    if (Number(hasMarkdown) + Number(hasSourceDir) + Number(hasRepoUrl) !== 1) {
      return { ok: false, error: "请在 markdown、sourceDir 或 repoUrl 三种来源中择一提供" };
    }

    const normalizeExtraFiles = (
      raw: Array<{ path: string; content: string }> | Record<string, string> | undefined,
    ): Record<string, string> | undefined => {
      if (!raw) return undefined;
      const out: Record<string, string> = {};
      if (Array.isArray(raw)) {
        for (const entry of raw) {
          if (entry && typeof entry.path === "string" && typeof entry.content === "string") out[entry.path] = entry.content;
        }
      } else {
        for (const [k, v] of Object.entries(raw)) {
          if (typeof v === "string") out[k] = v;
        }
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
        return { ok: false, directory, error: `「${directory}」是 Orbis Bot 官方内置技能，默认始终生效，无需安装或覆盖。` };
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
            error: `中央技能库已存在同名技能「${directory}」。可调用 toggle_skill 启用或传 overwrite: true 覆盖。`,
          };
        }
        if (existingManaged?.origin === "builtin") {
          return { ok: false, directory, error: `技能「${directory}」为受保护的内置技能，禁止覆盖` };
        }
        if (existingManaged?.targets.some((b) => b.target !== selfTarget && b.enabled === true)) {
          return { ok: false, directory, error: `技能「${directory}」已被其他 Bot 或编码 Agent 启用，禁止覆盖共享技能。` };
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
      const installedMeta = await readSkillFromDirectory(join(this.skillsDir, directory), directory).catch(() => undefined);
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
        if (!rawDir) return { ok: false, error: "使用 markdown 直接创建新技能时，必须指定单段 directory 目录名" };
        const directory = validateSkillDirectory(rawDir);
        const parsedMeta = parseSkillMarkdown(args.markdown!, directory);
        if (!parsedMeta.description) {
          return { ok: false, error: "SKILL.md 顶部须包含 YAML frontmatter 并提供非空 description" };
        }
        const extraFiles = normalizeExtraFiles(args.extraFiles);
        return await executeStagedInstall({ directory, markdown: args.markdown!, ...(extraFiles ? { extraFiles } : {}) });
      }
      if (hasSourceDir) {
        const rawSource = args.sourceDir!.trim();
        if (!isAbsolute(rawSource) || !(await isDirectory(rawSource))) {
          return { ok: false, error: "sourceDir 必须是本机已存在的绝对目录路径" };
        }
        const canonicalSource = await realpath(rawSource);
        const home = homedir();
        const forbiddenRoots = [this.#stateDir, join(home, ".ssh"), join(home, ".gnupg"), join(home, ".aws")];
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
          return { ok: false, error: "当前项目专属 Bot 仅允许从所管辖的项目目录、工作树或中央技能库导入技能" };
        }
        const inferredDir = validateSkillDirectory(args.directory?.trim() || basename(canonicalSource));
        await readSkillFromDirectory(canonicalSource, inferredDir);
        await this.#ledgerTail;
        if (!this.#isUnderCanonicalRoot(canonicalSource, ext.skillsSsotDir) && !this.#isPathWithinProjectScope(canonicalSource, ledger)) {
          return { ok: false, error: "技能目录不在当前项目 Bot 的管辖范围内" };
        }
        return await executeStagedInstall({ directory: inferredDir, sourceDir: canonicalSource });
      }
      return await withClonedGitSkill(
        {
          repoUrl: args.repoUrl!,
          ...(args.subpath ? { subpath: args.subpath } : {}),
          ...(args.ref ? { ref: args.ref } : {}),
          ...(args.directory ? { directory: args.directory } : {}),
        },
        async ({ sourceDir: clonedDir, directory, normalizedRepoUrl }) =>
          executeStagedInstall({ directory, sourceDir: clonedDir, repoUrl: normalizedRepoUrl }),
      );
    } catch (error) {
      if (error instanceof SkillValidationError || error instanceof SkillConflictError || error instanceof ExtensionError) {
        return { ok: false, error: error.message };
      }
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async toggleSkill(args: { skill: string; enabled: boolean }) {
    await this.ensureHome();
    const query = args.skill.trim();
    if (!query) return { ok: false, error: "请提供要开启或停用的 Skill 目录名或名称" };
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
          ? { message: `「${builtinHit.directory}」为 Orbis Bot 官方内置技能，默认始终启用。` }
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
        return { ok: false, error: `未在中央技能库中找到名为「${query}」的技能。` };
      }

      const res = await ext.toggleSkill({ skillId: matched.id, target: selfTarget, enabled: args.enabled });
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

  attachProviders(providers: ProviderManager | undefined): void {
    this.#quotaCache.clear();
    this.#modelResolver.setProviders(providers);
  }

  invalidateModels(): void {
    this.#quotaCache.clear();
    this.#modelResolver.invalidate();
  }

  setPeerCallbacks(peers: BotPeerCallbacks | undefined): void {
    this.#peerCallbacks = peers;
  }

  async isEnabled(): Promise<boolean> {
    return (await this.#loadLedger()).enabled && !this.#disposed;
  }

  async readIdentityConfig(): Promise<{
    enabled: boolean;
    name: string;
    modelId: string | null;
    thinkingLevel: BotThinkingLevel;
    engineKind: BotEngineKind;
    projectDirs: readonly string[];
  }> {
    const ledger = await this.#loadLedger();
    return {
      enabled: ledger.enabled,
      name: ledger.name,
      modelId: ledger.modelId ?? null,
      thinkingLevel: ledger.thinkingLevel ?? "medium",
      engineKind: ledger.engineKind ?? "orbis",
      projectDirs: ledger.projectDirs ?? [],
    };
  }

  readMemoryHistory(): Promise<BotMemoryHistoryRow[]> {
    return this.#memoryHistory.list();
  }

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
      return { ok: false, undone: false, message: error instanceof Error ? error.message : String(error) };
    }
  }

  async #consumeTurnMemoryDelta(ledger: PersistedBotLedger): Promise<string | null> {
    await this.ensureHome();
    const [files, topics] = await Promise.all([this.#readHomeFiles(), readTopicSummaries(this.#homeDir)]);
    const engineKind: BotEngineKind = ledger.engineKind ?? "orbis";
    const sessionId =
      engineKind === "orbis"
        ? (this.#coreEngine.getSessionId() ?? this.runtimeId)
        : (this.#activeAdapter.getEngineSessionId() ?? ledger.engineSessionId ?? this.runtimeId);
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

  #mapExternalPromptError(error: unknown): {
    ok: false;
    outcome: "aborted" | "error";
    text: "";
    errorMessage?: string;
  } {
    const message = error instanceof Error ? error.message : String(error);
    const isAbort =
      (error instanceof Error && error.name === "AbortError") ||
      /\b(aborted|cancelled|canceled|session_reset|engine_closed|codex_bot_adapter_closed|AbortError)\b/i.test(message) ||
      /(Pi bot engine adapter closed|Pi session reset|Claude bot engine adapter closed)/i.test(message);
    if (isAbort) {
      return { ok: false, outcome: "aborted", text: "" };
    }
    return { ok: false, outcome: "error", text: "", errorMessage: message || "external_engine_error" };
  }

  async #runSerializedPrompt<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.#promptMutex;
    let release!: () => void;
    this.#promptMutex = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async promptFromBackground(...args: Parameters<BotCoreEngine["prompt"]>): Promise<{
    ok: boolean;
    text: string;
    outcome: "completed" | "aborted" | "error";
    errorMessage?: string;
  }> {
    const callerConnectorTurn = this.#connectors.getActiveTurnContext();
    return this.#runSerializedPrompt(async () => {
      if (this.#disposed) {
        return { ok: false, outcome: "aborted" as const, text: "" };
      }
      const ledger = await this.#loadLedger();
      const adapter = await this.ensureEngineAdapter();
      await this.#takeSuggestion(ledger);
      if (this.#disposed) {
        return { ok: false, outcome: "aborted" as const, text: "" };
      }
      const delta = await this.#consumeTurnMemoryDelta(ledger).catch(() => null);
      const [rawPrompt, images] = args;
      const effectivePrompt = delta ? `${delta}\n\n${rawPrompt}` : rawPrompt;
      this.#activeTurnKind = "background";
      this.#activeOwnerTurn = undefined;
      this.#activeConnectorTurn = callerConnectorTurn;
      const execTurn = async () => {
        if (adapter.kind === "orbis") {
          return await this.#ownerTurn.exit(() => this.#coreEngine.prompt(effectivePrompt, images));
        }
        return await this.#ownerTurn.exit(async () => {
          try {
            const reply = await adapter.prompt(effectivePrompt, {
              ...(images !== undefined ? { images } : {}),
              displayUserText: rawPrompt,
              isBackground: true,
            });
            return { ok: true, outcome: "completed" as const, text: reply };
          } catch (error) {
            return this.#mapExternalPromptError(error);
          }
        });
      };
      try {
        return callerConnectorTurn
          ? await this.#connectors.runWithTurnContext(callerConnectorTurn, execTurn)
          : await execTurn();
      } finally {
        if (this.#activeConnectorTurn === callerConnectorTurn) {
          this.#activeConnectorTurn = undefined;
        }
        if (this.#activeTurnKind === "background") {
          this.#activeTurnKind = null;
        }
        this.#inTurnConsumedDecisionIds.clear();
        await this.#reconcileBotDiskAfterTurn(ledger).catch(() => undefined);
      }
    });
  }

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

  async promptFromOwner(text: string, rawPrompt: string, images?: ImageContent[], displayUserText = text): Promise<{
    ok: boolean;
    text: string;
    outcome: "completed" | "aborted" | "error";
    errorMessage?: string;
  }> {
    const conversation = ++this.#conversation;
    const at = Date.now();
    const callerConnectorTurn = this.#connectors.getActiveTurnContext();
    return this.#runSerializedPrompt(async () => {
      if (conversation !== this.#conversation || this.#disposed) {
        return { ok: false, outcome: "aborted" as const, text: "" };
      }
      const ledger = await this.#loadLedger();
      const adapter = await this.ensureEngineAdapter();
      const proposal = await this.#takeSuggestion(ledger, at);
      if (conversation !== this.#conversation || this.#disposed) {
        return { ok: false, outcome: "aborted" as const, text: "" };
      }
      const delta = await this.#consumeTurnMemoryDelta(ledger).catch(() => null);
      const effectivePrompt = delta ? `${delta}\n\n${rawPrompt}` : rawPrompt;
      const ownerTurn: OwnerTurnContext = {
        text,
        conversation,
        at,
        turn: randomUUID(),
        ...(proposal ? { proposal } : {}),
      };
      this.#activeTurnKind = "owner";
      this.#activeOwnerTurn = ownerTurn;
      this.#activeConnectorTurn = callerConnectorTurn;
      const execTurn = async () => {
        if (adapter.kind === "orbis") {
          return await this.#ownerTurn.run(ownerTurn, () => this.#coreEngine.prompt(effectivePrompt, images));
        }
        return await this.#ownerTurn.run(ownerTurn, async () => {
          try {
            const reply = await adapter.prompt(effectivePrompt, {
              ...(images !== undefined ? { images } : {}),
              displayUserText,
              isBackground: false,
            });
            return { ok: true, outcome: "completed" as const, text: reply };
          } catch (error) {
            return this.#mapExternalPromptError(error);
          }
        });
      };
      try {
        return callerConnectorTurn
          ? await this.#connectors.runWithTurnContext(callerConnectorTurn, execTurn)
          : await execTurn();
      } finally {
        if (this.#activeConnectorTurn === callerConnectorTurn) {
          this.#activeConnectorTurn = undefined;
        }
        if (this.#activeOwnerTurn === ownerTurn) {
          this.#activeOwnerTurn = undefined;
        }
        if (this.#activeTurnKind === "owner") {
          this.#activeTurnKind = null;
        }
        this.#inTurnConsumedDecisionIds.clear();
        await this.#reconcileBotDiskAfterTurn(ledger).catch(() => undefined);
      }
    });
  }

  /**
   * ADR-0115: Prepares a Bot managed turn (ledger, suggestion, memory delta, owner provenance)
   * right when the turn starts running (after synchronous receipt/queue admission).
   */
  async prepareManagedPrompt(input: {
    readonly isBackground: boolean;
    readonly displayText: string;
    readonly rawPrompt: string;
    readonly connectorTurn?: ActiveTurnConnectorContext | undefined;
  }): Promise<{
    readonly ok: boolean;
    readonly effectivePrompt: string;
    readonly errorMessage?: string;
    readonly runInScope: <T>(fn: () => Promise<T>, onTurnStart: () => void) => Promise<T>;
  }> {
    if (this.#disposed) {
      return {
        ok: false,
        effectivePrompt: input.rawPrompt,
        errorMessage: "bot_disposed",
        runInScope: async (fn) => fn(),
      };
    }
    const at = Date.now();
    const conversation = input.isBackground ? this.#conversation : ++this.#conversation;
    const ledger = await this.#loadLedger();
    if (!ledger.enabled) {
      return {
        ok: false,
        effectivePrompt: input.rawPrompt,
        errorMessage: "Bot 当前已停用",
        runInScope: async (fn) => fn(),
      };
    }
    const proposal = input.isBackground
      ? await this.#takeSuggestion(ledger)
      : await this.#takeSuggestion(ledger, at);
    if (this.#disposed) {
      return {
        ok: false,
        effectivePrompt: input.rawPrompt,
        errorMessage: "bot_disposed",
        runInScope: async (fn) => fn(),
      };
    }
    const delta = await this.#consumeTurnMemoryDelta(ledger).catch(() => null);
    const effectivePrompt = delta ? `${delta}\n\n${input.rawPrompt}` : input.rawPrompt;
    const ownerTurn: OwnerTurnContext | undefined = input.isBackground
      ? undefined
      : {
          text: input.displayText,
          conversation,
          at,
          turn: randomUUID(),
          ...(proposal ? { proposal } : {}),
        };
    const connectorTurn = input.connectorTurn;
    const runInScope = async <T>(fn: () => Promise<T>, onTurnStart: () => void): Promise<T> => {
      let activated = false;
      const activate = () => {
        activated = true;
        this.#activeConnectorTurn = connectorTurn;
        if (ownerTurn) {
          this.#activeTurnKind = "owner";
          this.#activeOwnerTurn = ownerTurn;
        } else {
          this.#activeTurnKind = "background";
          this.#activeOwnerTurn = undefined;
        }
        onTurnStart();
      };
      const executeBody = () => {
        activate();
        return connectorTurn
          ? this.#connectors.runWithTurnContext(connectorTurn, fn)
          : fn();
      };
      try {
        return ownerTurn
          ? await this.#ownerTurn.run(ownerTurn, executeBody)
          : await this.#ownerTurn.exit(executeBody);
      } finally {
        if (activated) {
          if (this.#activeConnectorTurn === connectorTurn) {
            this.#activeConnectorTurn = undefined;
          }
          if (ownerTurn) {
            if (this.#activeOwnerTurn === ownerTurn) this.#activeOwnerTurn = undefined;
            if (this.#activeTurnKind === "owner" && !this.#activeOwnerTurn) this.#activeTurnKind = null;
          } else if (this.#activeTurnKind === "background") {
            this.#activeTurnKind = null;
          }
          this.#inTurnConsumedDecisionIds.clear();
        }
        await this.#reconcileBotDiskAfterTurn(ledger).catch(() => undefined);
      }
    };
    return { ok: true, effectivePrompt, runInScope };
  }

  async drainPendingNotices(options?: { cancelled?: boolean }): Promise<void> {
    const ledger = await this.#loadLedger();
    await this.#reconcileBotDiskAfterTurn(ledger);
    if (!options?.cancelled) {
      await this.#deliverPendingAsyncDecisions().catch(() => undefined);
    }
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
        await cb.closeRuntime({ runtimeId: "", agentKind: item.agentKind, sessionId: item.sessionId, archive: true }).catch(() => false);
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

  #retireEngineSessionId(internal: PersistedBotInternalState, engineSessionId: string | null | undefined): boolean {
    if (!engineSessionId || isBotRuntimeId(engineSessionId)) return false;
    let changed = false;
    const retiredBot = new Set(internal.retiredBotSessionIds);
    if (!retiredBot.has(engineSessionId)) {
      retiredBot.add(engineSessionId);
      internal.retiredBotSessionIds = [...retiredBot].slice(-MAX_RETIRED_IDS);
      changed = true;
    }
    const retiredEngine = new Set(internal.retiredEngineSessionIds);
    if (!retiredEngine.has(engineSessionId)) {
      retiredEngine.add(engineSessionId);
      internal.retiredEngineSessionIds = [...retiredEngine].slice(-MAX_RETIRED_IDS);
      changed = true;
    }
    return changed;
  }

  #isWorkbenchWorkerItem(ledger: PersistedBotLedger, item: BotDispatchItem): boolean {
    if (!this.#isWorkbenchActive(ledger) || item.origin === "watched") return false;
    if (this.#isPathWithinProjectScope(item.repoPath, ledger) && this.#isPathWithinProjectScope(item.cwd, ledger)) {
      return true;
    }
    return item.status === "failed" && !item.branch && !this.#isItemHiddenOnWorkbench(ledger, item);
  }

  async ownedTargetSet(includeWatches = false): Promise<{
    homeDir: string;
    readTargetKeys: string[];
    runtimeIds: string[];
    sessionIds: string[];
    engineSessionIds: string[];
    engineRuntimeIds: string[];
    activeWorkerRuntimeIds: string[];
    activeWorkerSessionIds: string[];
  }> {
    const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
    const runtimeIds = new Set<string>([this.runtimeId]);
    const sessionIds = new Set<string>([this.runtimeId]);
    const engineSessionIds = new Set<string>();
    const engineRuntimeIds = new Set<string>([this.runtimeId]);
    const activeWorkerRuntimeIds = new Set<string>();
    const activeWorkerSessionIds = new Set<string>();
    if (ledger.runtimeId) {
      runtimeIds.add(ledger.runtimeId);
      engineRuntimeIds.add(ledger.runtimeId);
    }
    if (ledger.sessionId) sessionIds.add(ledger.sessionId);
    if (ledger.engineSessionId && !isBotRuntimeId(ledger.engineSessionId)) {
      sessionIds.add(ledger.engineSessionId);
      engineSessionIds.add(ledger.engineSessionId);
    }
    for (const rid of internal.retiredBotRuntimeIds) if (rid) runtimeIds.add(rid);
    for (const sid of internal.retiredBotSessionIds) if (sid) sessionIds.add(sid);
    for (const sid of internal.retiredEngineSessionIds) {
      if (sid && !isBotRuntimeId(sid)) {
        sessionIds.add(sid);
        engineSessionIds.add(sid);
      }
    }
    for (const rid of internal.retiredEngineRuntimeIds) {
      if (rid) {
        runtimeIds.add(rid);
        engineRuntimeIds.add(rid);
      }
    }
    // Only qualify identities with a known agent. Legacy retired IDs still
    // require a wildcard guard; keep existing raw sets for non-history APIs.
    const readTargetKeys = [
      ...[...sessionIds].map(id => JSON.stringify(["session", id === ledger.engineSessionId && ledger.engineKind !== "orbis" &&
        !internal.retiredEngineSessionIds.includes(id) && !internal.retiredBotSessionIds.includes(id) ? ledger.engineKind : null, id])),
      ...[...runtimeIds].map(id => JSON.stringify(["runtime", null, id])),
    ];
    for (const item of includeWatches ? [...ledger.items, ...this.#pendingWatches.keys()] : ledger.items) {
      if (includeWatches || item.origin !== "watched") {
        if (item.runtimeId) {
          runtimeIds.add(item.runtimeId);
          readTargetKeys.push(JSON.stringify(["runtime", item.agentKind, item.runtimeId]));
        }
        if (item.sessionId) {
          sessionIds.add(item.sessionId);
          readTargetKeys.push(JSON.stringify(["session", item.agentKind, item.sessionId]));
        }
      }
      if (this.#isWorkbenchWorkerItem(ledger, item)) {
        if (item.runtimeId) activeWorkerRuntimeIds.add(item.runtimeId);
        if (item.sessionId) activeWorkerSessionIds.add(item.sessionId);
      }
    }
    return {
      homeDir: this.#homeDir,
      readTargetKeys,
      runtimeIds: [...runtimeIds],
      sessionIds: [...sessionIds],
      engineSessionIds: [...engineSessionIds],
      engineRuntimeIds: [...engineRuntimeIds],
      activeWorkerRuntimeIds: [...activeWorkerRuntimeIds],
      activeWorkerSessionIds: [...activeWorkerSessionIds],
    };
  }

  async collectOwnedTargets(includeWatches = false): Promise<{
    homeDirs: string[];
    runtimeIds: string[];
    sessionIds: string[];
    engineSessionIds: string[];
    engineRuntimeIds: string[];
    activeWorkerRuntimeIds: string[];
    activeWorkerSessionIds: string[];
  }> {
    const owned = await this.ownedTargetSet(includeWatches);
    return {
      homeDirs: [owned.homeDir],
      runtimeIds: owned.runtimeIds,
      sessionIds: owned.sessionIds,
      engineSessionIds: owned.engineSessionIds,
      engineRuntimeIds: owned.engineRuntimeIds,
      activeWorkerRuntimeIds: owned.activeWorkerRuntimeIds,
      activeWorkerSessionIds: owned.activeWorkerSessionIds,
    };
  }

  attachHost(callbacks: BotHostCallbacks | undefined): void {
    this.#quotaCache.clear();
    this.#callbacks = callbacks;
    if (!callbacks) {
      void this.dispose();
    } else {
      this.#disposed = false;
      if (
        this.#activeAdapter !== this.#orbisAdapter &&
        this.#activeAdapterBuiltWithoutHost &&
        !this.#activeAdapter.isRunning() &&
        this.#ledgerCache
      ) {
        const oldAdapter = this.#activeAdapter;
        this.#activeAdapter = this.#buildAdapterFor(this.#activeEngineKind, this.#ledgerCache);
        this.#activeAdapterBuiltWithoutHost = false;
        void oldAdapter.close().catch(() => undefined);
      }
      this.#scheduler.start();
      this.#schedules.start();
    }
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    this.#authorizationEpoch++;
    this.#quotaCache.clear();
    this.#scheduler.stop();
    await this.#schedules.dispose();
    this.#clearEdges();
    this.#background.cancelAll();
    for (const timer of this.#autoReleaseTimers.values()) clearTimeout(timer);
    this.#autoReleaseTimers.clear();
    for (const timer of this.#turnSummaryTimers.values()) clearTimeout(timer);
    this.#turnSummaryTimers.clear();
    for (const timer of this.#waitTimers.values()) clearTimeout(timer);
    this.#waitTimers.clear();
    if (this.#decisionExpiryTimer !== null) {
      clearTimeout(this.#decisionExpiryTimer);
      this.#decisionExpiryTimer = null;
    }
    this.#inTurnConsumedDecisionIds.clear();
    await this.#connectors.dispose().catch(() => undefined);
    if (this.#ensuringAdapter) {
      await this.#ensuringAdapter.catch(() => undefined);
    }
    if (this.#activeAdapter !== this.#orbisAdapter) {
      const oldAdapter = this.#activeAdapter;
      this.#activeAdapter = this.#orbisAdapter;
      this.#activeEngineKind = "orbis";
      this.#activeAdapterBuiltWithoutHost = false;
      await oldAdapter.close().catch(() => undefined);
    }
    await this.#coreEngine.close().catch(() => undefined);
    if (this.#catalogWarmupInFlight) {
      await this.#catalogWarmupInFlight.catch(() => undefined);
    }
    await this.#events;
    if (this.#internalCache) await this.#pruneTurnSummaries(this.#ledgerCache, this.#internalCache);
    await this.#writes;
  }

  async warmup(): Promise<void> {
    const [ledger, internal] = await Promise.all([
      this.#loadLedgerWithWatches(),
      this.#loadInternalState(),
      this.#schedules.ensureLoaded(),
    ]);
    if (ledger.enabled) await this.ensureHome();
    await this.#pruneTurnSummaries(ledger, internal);
    this.#restoreTimers(ledger, internal);
    await this.#connectors.sync(ledger.enabled).catch(() => undefined);
    if (ledger.enabled && this.#callbacks) {
      this.#schedules.start();
    }
    if (this.#isWorkbenchActive(ledger) && this.#callbacks) {
      await this.#recoverEvents();
      await this.#reconcileQueuedDependents();
    }
  }

  async #reconcileQueuedDependents(): Promise<void> {
    if (!this.#callbacks || this.#disposed) return;
    const [ledger, internal] = await Promise.all([this.#loadLedgerWithWatches(), this.#loadInternalState()]);
    if (!ledger.enabled && !this.#externalOrchestrationEnabled) return;
    let dirty = false;
    let changed = false;
    for (const candidate of [...ledger.items]) {
      if (candidate.sessionId || candidate.status !== "running") continue;
      const meta = internal.itemMeta[candidate.id];
      if (!meta?.queuedDependsOn?.length || !meta.queuedLaunch) continue;
      const allDeps = meta.dependsOn?.length ? meta.dependsOn : meta.queuedDependsOn;
      let failedDepId: string | null = null;
      for (const depId of allDeps) {
        const depItem = ledger.items.find((i) => i.id === depId);
        const settledDep = (ledger.settledRecords ?? []).some((r) => r.id === depId);
        if (depItem?.status === "failed" || (!depItem && !settledDep)) {
          failedDepId = depId;
          break;
        }
      }
      if (failedDepId) {
        delete meta.queuedDependsOn;
        delete meta.queuedLaunch;
        candidate.status = "failed";
        candidate.summary = `前置依赖任务 ${failedDepId} 未通过或已移除，本排队任务已自动取消`;
        candidate.activitySummary = "前置任务未通过，已取消接力";
        candidate.updatedAt = Date.now();
        recordActivity(candidate, "前置未通过 · 已取消");
        dirty = true;
        changed = true;
        await this.#saveInternalState(internal);
        await this.#saveLedger(ledger);
        dirty = false;
        await this.#cascadeDependentItems(ledger, internal, candidate.id, "failed");
        continue;
      }
      const remaining = meta.queuedDependsOn.filter((depId) => {
        const depItem = ledger.items.find((i) => i.id === depId);
        const settledDep = (ledger.settledRecords ?? []).some((r) => r.id === depId);
        if (settledDep) return false;
        return Boolean(depItem && depItem.status !== "completed");
      });
      if (remaining.length > 0) {
        if (remaining.length !== meta.queuedDependsOn.length) {
          meta.queuedDependsOn = remaining;
          candidate.activitySummary = `等待前置任务 ${remaining.join("、")} 完工后自动接力`;
          candidate.updatedAt = Date.now();
          dirty = true;
          changed = true;
        }
        continue;
      }
      if (dirty) {
        await this.#saveInternalState(internal);
        await this.#saveLedger(ledger);
        dirty = false;
      }
      try {
        await this.#activateQueuedWorkerItem(ledger, internal, candidate, meta);
        changed = true;
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        delete meta.queuedDependsOn;
        delete meta.queuedLaunch;
        candidate.status = "failed";
        candidate.summary = `自动接力启动失败：${errMsg}`.slice(0, 1024);
        candidate.activitySummary = "自动接力启动失败";
        candidate.updatedAt = Date.now();
        recordActivity(candidate, "自动接力启动失败");
        await this.#saveInternalState(internal);
        await this.#saveLedger(ledger);
        changed = true;
        await this.#cascadeDependentItems(ledger, internal, candidate.id, "failed");
      }
    }
    if (dirty) {
      await this.#saveInternalState(internal);
      await this.#saveLedger(ledger);
    }
    if (changed) {
      this.#notify(await this.read());
    }
  }

  #foremanStatus(ledger: PersistedBotLedger): BotStatus {
    if (!ledger.enabled) return "offline";
    if (this.#coreEngine.isRunning() || this.#activeAdapter.isRunning()) return "running";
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
    const memoryLineCount = files.memory.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
    const hasPendingItems = ledger.items.some((i) => i.status === "running" || i.status === "needs_you");
    const hasActionableLookAroundSignals =
      hasPendingItems || internal.waits.length > 0 ||
      Boolean(botIdle && ledger.lookAroundEnabled && this.#callbacks?.listCatalogSessions && this.#callbacks.readExchange &&
        !ledger.suggestions?.pending && (this.#callbacks.hostIdle?.() ?? true));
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
      const [memoryFiles, transcript, installedSkills] = await Promise.all([
        readTidyUpMemoryFiles(this.#homeDir),
        this.#coreEngine.readPersistedTranscript().catch(() => []),
        scanBotEffectiveSkills(this.skillsDir).catch(() => []),
      ]);
      const since = internal.lastTidyUpAt ?? Date.now() - 24 * 60 * 60 * 1000;
      const chats: TidyUpChatLine[] = transcript
        .filter((m) => m.timestamp >= since)
        .map((m) => ({ by: m.role === "user" ? ("owner" as const) : ("bot" as const), text: m.text }));
      const prompt = tidyUpOpsPrompt({
        memory: memoryAfterMigration,
        files: memoryFiles,
        chats,
        soul: files.soul,
        skills: installedSkills
          .filter((s) => !s.disableModelInvocation)
          .map((s) => ({
            directory: s.directory,
            name: s.name,
            ...(s.description ? { description: s.description } : {}),
          })),
      });
      const effectiveSignal = signal ?? AbortSignal.timeout(60_000);
      const modelReply = await this.#coreEngine.runToolFreePrompt(prompt.systemPrompt, prompt.userPrompt, effectiveSignal);
      if (modelReply === null) {
        if (!migration) return { ok: false, error: "整理模型调用失败或无可用模型", skipped: [] };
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
    await this.#suggest().catch(() => undefined);
    return true;
  }

  async #suggest(): Promise<void> {
    const cb = this.#callbacks;
    if (!cb?.listCatalogSessions || !cb.readExchange) return;
    const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
    if (internal.waits.length) return;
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
      if (!exchange?.request.trim() || !exchange.result.trim() || exchange.request.length + exchange.result.length > 2400) continue;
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

  async #ordinarySessions(ledger: PersistedBotLedger, cb: BotHostCallbacks) {
    const [catalog, live, protectedTargets] = await Promise.all([
      cb.listCatalogSessions!(true), (cb.deliverySessions ?? cb.listSessions)(), this.ownedTargetSet(true),
    ]);
    const excluded = new Set([...protectedTargets.sessionIds, ...protectedTargets.runtimeIds, ...live.map(s => s.sessionId)]);
    const ordinary = catalog.filter(s => (s.agentKind === "pi" || s.agentKind === "claude" || isCodexKind(s.agentKind)) &&
      s.archived === false && !s.online && !s.runtimeId && s.status === "idle" &&
      !isBotRuntimeId(s.sessionId) && !excluded.has(s.sessionId) && isAbsolute(s.cwd) && !this.#isInsideBotHome(s.cwd));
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
    if (ledgerChanged) await this.#saveLedger(ledger);
    this.#notify(await this.read());
  }

  ownsBotRuntime(runtimeId: string): boolean {
    return runtimeId === this.runtimeId && this.#ledgerCache?.enabled !== false;
  }

  subscribe(listener: (snapshot: HostBotSnapshot) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  #notify(snapshot: HostBotSnapshot): void {
    this.#callbacks?.onChanged?.(snapshot);
    for (const fn of this.#listeners) fn(snapshot);
  }

  #loadLedger(): Promise<PersistedBotLedger> {
    return this.#ledgerReady ??= this.#initializeLedger();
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
      if (rawRuntimeId !== canonicalId || rawSessionId !== canonicalId) needsMigrationSave = true;
      const workerPermissions = BotCodexPermissionsSchema.safeParse(raw.codexWorkerPermissions);
      const parsedDispatchPool = normalizeDispatchPoolConfig(raw.dispatchPool);
      const parsedEngineKind = BotEngineKindSchema.safeParse(raw.engineKind);
      const restoredDecisions = normalizePersistedAsyncDecisions(raw.asyncDecisions, Date.now());
      if (restoredDecisions.changed) needsMigrationSave = true;
      this.#ledgerCache = {
        version: 2,
        ...(raw.codexWorkerPermissions === undefined ? {} : {
          codexWorkerPermissions: workerPermissions.success ? workerPermissions.data : { sandbox: "readOnly" },
        }),
        ...(parsedDispatchPool ? { dispatchPool: parsedDispatchPool } : {}),
        revision:
          typeof raw.revision === "number" && Number.isSafeInteger(raw.revision) && raw.revision >= 0
            ? raw.revision
            : 0,
        enabled,
        allowApprovalDelegation: raw.allowApprovalDelegation === true,
        decisionMode: raw.version === 2 ? BotDecisionModeSchema.safeParse(raw.decisionMode).data ?? "manual" : "manual",
        autoTidyUp: raw.autoTidyUp !== false,
        lookAroundEnabled: raw.lookAroundEnabled === true,
        lookAroundIntervalMinutes:
          typeof raw.lookAroundIntervalMinutes === "number" && Number.isFinite(raw.lookAroundIntervalMinutes)
            ? Math.min(1440, Math.max(30, Math.round(raw.lookAroundIntervalMinutes)))
            : 120,
        name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 128) : this.#defaultName,
        avatarColor: typeof raw.avatarColor === "string" && raw.avatarColor.trim() ? raw.avatarColor.trim().slice(0, 32) : this.#defaultAvatarColor,
        avatarId: typeof raw.avatarId === "string" && raw.avatarId.trim() ? raw.avatarId.trim().slice(0, 32) : this.#defaultAvatarId,
        worktreeRoot: typeof raw.worktreeRoot === "string" && raw.worktreeRoot.trim() ? raw.worktreeRoot.trim() : null,
        projectDirs: normalizeProjectDirs(Array.isArray(raw.projectDirs) ? raw.projectDirs : []),
        sessionId: canonicalId,
        runtimeId: canonicalId,
        suggestions: restoreSuggestions(raw.suggestions),
        notices: Array.isArray(raw.notices) ? raw.notices.slice(-MAX_PENDING_NOTICES) : [],
        items: Array.isArray(raw.items) ? raw.items as BotDispatchItem[] : [],
        modelId: typeof raw.modelId === "string" && raw.modelId.trim() ? raw.modelId.trim().slice(0, 160) : null,
        thinkingLevel: BotThinkingLevelSchema.catch("medium").parse(raw.thinkingLevel),
        engineKind: parsedEngineKind.success ? parsedEngineKind.data : "orbis",
        engineSessionId: typeof raw.engineSessionId === "string" && raw.engineSessionId.trim() ? raw.engineSessionId.trim().slice(0, 256) : null,
        engineModel: typeof raw.engineModel === "string" && raw.engineModel.trim() ? raw.engineModel.trim().slice(0, 160) : null,
        engineThinking: typeof raw.engineThinking === "string" && raw.engineThinking.trim() ? raw.engineThinking.trim().slice(0, 64) : null,
        enginePermissionMode: typeof raw.enginePermissionMode === "string" && raw.enginePermissionMode.trim() ? raw.enginePermissionMode.trim().slice(0, 64) : null,
        settledRecords: Array.isArray(raw.settledRecords) ? (raw.settledRecords as BotSettledRecord[]).slice(-64) : [],
        asyncDecisions: restoredDecisions.decisions,
        workbenchHidden: parseWorkbenchHidden(raw.workbenchHidden),
      };
      if (needsMigrationSave) {
        await writeAtomicFile(this.#ledgerPath, `${JSON.stringify(this.#ledgerCache, null, 2)}\n`, 0o600).catch(() => undefined);
      }
    } catch (error) {
      this.#ledgerCache = {
        version: 2,
        ...((error as NodeJS.ErrnoException).code === "ENOENT" ? {} : { codexWorkerPermissions: { sandbox: "readOnly" } }),
        revision: 0,
        enabled: true,
        allowApprovalDelegation: false,
        decisionMode: "manual",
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
        engineKind: "orbis",
        engineSessionId: null,
        engineModel: null,
        engineThinking: null,
        enginePermissionMode: null,
        settledRecords: [],
        asyncDecisions: [],
        workbenchHidden: { items: {} },
      };
    }
    this.#ledgerCache.items = this.#trimLedgerItems(this.#ledgerCache, this.#ledgerCache.items).kept;
    this.#ledgerCache.items = this.#ledgerCache.items.filter((item, index) => {
      if (item?.origin !== "watched") return true;
      this.#pendingWatches.set(item, index);
      return false;
    });
    return this.#ledgerCache;
  }

  #ensureWorkbenchHidden(ledger: PersistedBotLedger): PersistedWorkbenchHidden {
    ledger.workbenchHidden ??= { items: {} };
    return ledger.workbenchHidden;
  }

  #canChangeWorkbenchVisibility(ledger: PersistedBotLedger, item: BotDispatchItem): boolean {
    return this.#canManageItem(ledger, item) || (item.status === "failed" && !item.branch);
  }

  #isItemWorkbenchTerminal(item: BotDispatchItem): boolean {
    return item.status === "completed" || item.status === "failed";
  }

  #hideFinishedItem(hidden: PersistedWorkbenchHidden, item: BotDispatchItem, now: number): boolean {
    if (!this.#isItemWorkbenchTerminal(item) || item.id in hidden.items) return false;
    hidden.items[item.id] = now;
    return true;
  }

  async #hideWorkbenchItem(
    ledger: PersistedBotLedger,
    internal: PersistedBotInternalState,
    item: BotDispatchItem,
    now: number,
  ): Promise<{ hidden: boolean; skippedActive: boolean; internalDirty: boolean }> {
    if (!this.#isItemWorkbenchTerminal(item)) {
      return { hidden: false, skippedActive: true, internalDirty: false };
    }
    const hidden = this.#ensureWorkbenchHidden(ledger);
    if (item.id in hidden.items) {
      return { hidden: false, skippedActive: false, internalDirty: false };
    }
    let internalDirty = false;
    const meta = internal.itemMeta[item.id];
    if (item.origin !== "watched") {
      if (item.runtimeId) {
        const cb = this.#callbacks;
        const runtimeId = item.runtimeId;
        const rtStatus = cb?.runtimeStatus(runtimeId, item.sessionId) ?? "offline";
        if (rtStatus === "running" || rtStatus === "needs_you") {
          return { hidden: false, skippedActive: true, internalDirty: false };
        }
        this.#cancelAutoRelease(item.id);
        if (rtStatus === "offline") {
          item.runtimeId = null;
          item.updatedAt = now;
          if (meta?.autoReleaseAt) {
            delete meta.autoReleaseAt;
            internalDirty = true;
          }
        } else if (cb?.closeRuntime) {
          const closed = await cb
            .closeRuntime({
              runtimeId,
              agentKind: item.agentKind,
              sessionId: item.sessionId,
            })
            .catch(() => false);
          if (!closed && cb.runtimeStatus(runtimeId, item.sessionId) !== "offline") {
            return { hidden: false, skippedActive: false, internalDirty: false };
          }
          item.runtimeId = null;
          item.updatedAt = now;
          if (meta?.autoReleaseAt) {
            delete meta.autoReleaseAt;
            internalDirty = true;
          }
        } else if (meta?.autoReleaseAt) {
          delete meta.autoReleaseAt;
          internalDirty = true;
        }
      } else {
        this.#cancelAutoRelease(item.id);
        if (meta?.autoReleaseAt) {
          delete meta.autoReleaseAt;
          internalDirty = true;
        }
      }
    }
    return {
      hidden: this.#hideFinishedItem(hidden, item, now),
      skippedActive: false,
      internalDirty,
    };
  }

  #isItemHiddenOnWorkbench(ledger: PersistedBotLedger, item: BotDispatchItem): boolean {
    if (!this.#isItemWorkbenchTerminal(item)) return false;
    return Boolean(ledger.workbenchHidden?.items[item.id]);
  }

  #unhideWorkbenchItem(ledger: PersistedBotLedger, itemId?: string | null): boolean {
    const hidden = ledger.workbenchHidden;
    if (!hidden || !itemId || !(itemId in hidden.items)) return false;
    delete hidden.items[itemId];
    return true;
  }

  #trimLedgerItems(ledger: PersistedBotLedger, items: BotDispatchItem[]): { kept: BotDispatchItem[]; dropped: BotDispatchItem[] } {
    if (items.length <= MAX_RETAINED_ITEMS) return { kept: items, dropped: [] };
    const excess = items.length - MAX_RETAINED_ITEMS;
    const hidden = ledger.workbenchHidden?.items ?? {};
    const candidates = items
      .map((item, idx) => ({ item, idx }))
      .filter(({ item }) => this.#isItemWorkbenchTerminal(item))
      .sort((a, b) => {
        const aHidden = a.item.id in hidden ? 0 : 1;
        const bHidden = b.item.id in hidden ? 0 : 1;
        if (aHidden !== bHidden) return aHidden - bHidden;
        return a.item.updatedAt - b.item.updatedAt || b.idx - a.idx;
      });
    const toDrop = new Set(candidates.slice(0, excess).map(c => c.item));
    return {
      kept: items.filter(i => !toDrop.has(i)),
      dropped: items.filter(i => toDrop.has(i)),
    };
  }

  #withWatches(items: BotDispatchItem[], watches = this.#pendingWatches): BotDispatchItem[] {
    if (!watches.size) return items;
    const result = [...items];
    for (const [item, index] of watches) result.splice(index, 0, item);
    return result.slice(0, MAX_RETAINED_ITEMS);
  }

  async #loadLedgerWithWatches(): Promise<PersistedBotLedger> {
    const ledger = await this.#loadLedger();
    const cb = this.#callbacks;
    if (!cb || !this.#pendingWatches.size) return ledger;
    this.#watchRecovery ??= this.#queueLedgerWrite(async () => {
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
        ledger.items = merge(ledger.items);
        this.#pendingWatches = pending;
      }
    }).catch(() => undefined).finally(() => { this.#watchRecovery = undefined; });
    await this.#watchRecovery;
    return ledger;
  }

  #queueLedgerWrite<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#ledgerTail.then(operation);
    this.#ledgerTail = result.then(() => undefined, () => undefined);
    return result;
  }

  #saveLedger(ledger: PersistedBotLedger, current?: () => boolean): Promise<void> {
    return this.#queueLedgerWrite(() => this.#commitLedger(ledger, {}, undefined, undefined, { current }));
  }

  async #commitLedger(
    ledger: PersistedBotLedger,
    changes: Partial<PersistedBotLedger> = {},
    editItems: (items: BotDispatchItem[]) => BotDispatchItem[] = items => items,
    pending = this.#pendingWatches,
    options?: { preserveRevision?: boolean; current?: (() => boolean) | undefined },
  ): Promise<void> {
    if (options?.current?.() === false) return;
    const revision = options?.preserveRevision ? ledger.revision : ledger.revision + 1;
    const next = { ...ledger, ...changes, revision, items: editItems(ledger.items) };
    const removed = this.#revokedWatches(next);
    const active = next.items.filter(i => !removed.has(i));
    const available = Math.max(0, MAX_RETAINED_ITEMS - active.length);
    if (pending.size > available) pending = new Map([...pending].slice(0, available));
    const items = this.#withWatches(active, pending);
    const retained = new Set(active.map(i => i.id));
    const retainedSettled = new Set((next.settledRecords ?? []).map(r => r.id));
    const rawHidden = next.workbenchHidden;
    const workbenchHidden: PersistedWorkbenchHidden = {
      items: Object.fromEntries(Object.entries(rawHidden?.items ?? {}).filter(([id]) => retained.has(id))),
      ...(rawHidden?.settled
        ? { settled: Object.fromEntries(Object.entries(rawHidden.settled).filter(([id]) => retainedSettled.has(id))) }
        : {}),
    };
    const json = JSON.stringify({ ...next, workbenchHidden, items }, null, 2);
    await writeAtomicFile(this.#ledgerPath, `${json}\n`, 0o600, options?.current);
    if (options?.current?.() === false) return;
    Object.assign(ledger, changes, { revision, workbenchHidden });
    ledger.items = editItems(ledger.items).filter(i => !removed.has(i));
    this.#pendingWatches = pending;
    this.#syncProgress(ledger);
    // Scope edits, unwatch, removal and disable are ledger mutations, not
    // necessarily serialized runtime events. Retire invalid work here too.
    if (this.#internalCache) await this.#pruneTurnSummaries(ledger, this.#internalCache);
  }

  #currentWatch(item: BotDispatchItem, sessions: readonly BotSessionSummary[]): BotDispatchItem | null {
    const live = this.#watchSession(item, sessions, "active");
    return live === undefined ? item : this.#relocateWatch(item, live);
  }

  #watchSession(
    item: BotDispatchItem, sessions: readonly BotSessionSummary[], mode: "cold" | "active",
  ): BotSessionSummary | null | undefined {
    if (!item.sessionId || !item.agentKind) return null;
    const candidates = sessions.filter(s => s.sessionId === item.sessionId && s.agentKind === item.agentKind);
    const live = candidates.find(s => s.runtimeId === item.runtimeId) ?? (candidates.length === 1 ? candidates[0] : undefined);
    if (live) return live;
    if (candidates.length) return mode === "cold" ? undefined : null;
    return sessions.some(s => s.runtimeId && s.runtimeId === item.runtimeId) ? null : undefined;
  }

  #relocateWatch(item: BotDispatchItem, live: BotSessionSummary | null): BotDispatchItem | null {
    if (!live?.cwd || !isAbsolute(live.cwd) || this.#isInsideBotHome(live.cwd) || isBotRuntimeId(live.sessionId)) return null;
    if (item.cwd === live.cwd && item.runtimeId === live.runtimeId) return item;
    return {
      ...item,
      runtimeId: live.runtimeId,
      cwd: live.cwd,
      repoPath: item.cwd === live.cwd ? item.repoPath : live.cwd,
      updatedAt: Date.now(),
    };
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
      const itemMeta: Record<string, PersistedItemMeta> = {};
      if (raw.itemMeta && typeof raw.itemMeta === "object") {
        for (const [k, v] of Object.entries(raw.itemMeta as Record<string, PersistedItemMeta>)) {
          if (v && typeof v === "object") {
            itemMeta[k] = {
              workerToken: typeof v.workerToken === "string" ? v.workerToken : "",
              ...(v.orchestrator === "bot" || v.orchestrator === "gemini_mcp" ? { orchestrator: v.orchestrator } : {}),
              ...(v.pendingWorkerPrompt != null ? { pendingWorkerPrompt: v.pendingWorkerPrompt } : {}),
              ...(v.neverStarted === true ? { neverStarted: true } : {}),
              ...(v.readOnly === true ? { readOnly: true } : {}),
              ...(Array.isArray(v.relatedItemIds)
                ? { relatedItemIds: v.relatedItemIds.filter((s): s is string => typeof s === "string" && s.length > 0).slice(0, 8) }
                : {}),
              ...(v.relation === "review" || v.relation === "followup" || v.relation === "compare" ? { relation: v.relation } : {}),
              ...(Array.isArray(v.dependsOn)
                ? { dependsOn: v.dependsOn.filter((s): s is string => typeof s === "string" && s.length > 0).slice(0, 8) }
                : {}),
              ...(Array.isArray(v.queuedDependsOn) && v.queuedDependsOn.length > 0
                ? { queuedDependsOn: v.queuedDependsOn.filter((s): s is string => typeof s === "string" && s.length > 0).slice(0, 8) }
                : {}),
              ...(v.queuedLaunch &&
              typeof v.queuedLaunch === "object" &&
              typeof v.queuedLaunch.repoPath === "string" &&
              typeof v.queuedLaunch.prompt === "string" &&
              typeof v.queuedLaunch.agentKind === "string"
                ? { queuedLaunch: v.queuedLaunch }
                : {}),
              ...(typeof v.baseCommit === "string" && v.baseCommit.trim() ? { baseCommit: v.baseCommit.trim().slice(0, 64) } : {}),
              ...(typeof v.lastTurnOutput === "string" && v.lastTurnOutput.trim()
                ? { lastTurnOutput: v.lastTurnOutput.slice(0, MAX_WORKER_PROMPT_CHARS) }
                : {}),
              ...(Array.isArray(v.diffStatLines)
                ? { diffStatLines: v.diffStatLines.filter((s): s is string => typeof s === "string").slice(0, 32) }
                : {}),
              ...(v.stopped === true ? { stopped: true } : {}),
              ...(v.binding ? { binding: v.binding } : {}),
              ...(v.awaitingTurnStart ? { awaitingTurnStart: true } : {}),
              ...(v.interrupted === true ? { interrupted: true } : {}),
              ...(v.finished && typeof v.finished.summary === "string"
                ? { finished: { summary: clipTranscriptText(v.finished.summary, 1024), ...(v.finished.failed === true ? { failed: true } : {}),
                  ...(typeof v.finished.completedTurnId === "string" ? { completedTurnId: v.finished.completedTurnId } : {}) } }
                : {}),
              ...(v.turnId ? { turnId: v.turnId } : {}),
              ...(v.pendingTurnSummary && typeof v.pendingTurnSummary.turnId === "string" &&
                typeof v.pendingTurnSummary.sessionId === "string" && typeof v.pendingTurnSummary.cwd === "string" &&
                Number.isSafeInteger(v.pendingTurnSummary.round) && Number.isSafeInteger(v.pendingTurnSummary.attempts) &&
                v.pendingTurnSummary.attempts >= 0 && v.pendingTurnSummary.attempts < TURN_SUMMARY_RETRY_MS.length
                ? { pendingTurnSummary: v.pendingTurnSummary } : {}),
              ...(v.approval?.key ? { approval: v.approval } : {}),
              ...(Array.isArray(v.previousTurns) ? { previousTurns: v.previousTurns.slice(-12) } : {}),
              ...(Array.isArray(v.handled) ? { handled: v.handled.slice(-MAX_APPROVAL_KEYS) } : {}),
              ...(typeof v.taskPrompt === "string" && v.taskPrompt.trim() ? { taskPrompt: v.taskPrompt } : {}),
              ...(v.claudePrompt && typeof v.claudePrompt.commandId === "string" ? { claudePrompt: {
                commandId: v.claudePrompt.commandId,
                ...(typeof v.claudePrompt.turnId === "string" ? { turnId: v.claudePrompt.turnId } : {}),
                ...(v.claudePrompt.accepted === true ? { accepted: true } : {}),
                ...(v.claudePrompt.answered === true ? { answered: true } : {}),
                ...(typeof v.claudePrompt.summary === "string" ? { summary: clipTranscriptText(v.claudePrompt.summary, 1024) } : {}),
                ...(v.claudePrompt.localWait === true ? { localWait: true } : {}),
                ...(typeof v.claudePrompt.report?.summary === "string" ? { report: {
                  summary: clipTranscriptText(v.claudePrompt.report.summary, 1024),
                } } : {}),
              } } : {}),
              ...(v.activeQuestion && typeof v.activeQuestion.question === "string"
                ? {
                    activeQuestion: {
                      question: v.activeQuestion.question,
                      ...(Array.isArray(v.activeQuestion.options) ? { options: v.activeQuestion.options.map(String) } : {}),
                    },
                  }
                : {}),
              ...(typeof v.autoReleaseAt === "number" ? { autoReleaseAt: v.autoReleaseAt } : {}),
            };
          }
        }
      }
      const waits = Array.isArray(raw.waits)
        ? raw.waits
            .filter((w): w is PersistedBotWait =>
              Boolean(w && typeof (w as PersistedBotWait).id === "string" && typeof (w as PersistedBotWait).prompt === "string" && typeof (w as PersistedBotWait).deadlineAt === "number"),
            )
            .slice(0, MAX_ACTIVE_WAITS)
        : [];
      const rawRetiredSessions = Array.isArray(raw.retiredBotSessionIds)
        ? raw.retiredBotSessionIds.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        : [];
      const rawRetiredRuntimes = Array.isArray(raw.retiredBotRuntimeIds)
        ? raw.retiredBotRuntimeIds.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        : [];
      const rawRetiredEngineSessions = Array.isArray(raw.retiredEngineSessionIds)
        ? raw.retiredEngineSessionIds.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        : [];
      const rawRetiredEngineRuntimes = Array.isArray(raw.retiredEngineRuntimeIds)
        ? raw.retiredEngineRuntimeIds.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        : [];
      const retiredBotSessionIds = [...new Set([...rawRetiredSessions, ...this.#migratedLegacySessionIds])].slice(-MAX_RETIRED_IDS);
      const retiredBotRuntimeIds = [...new Set([...rawRetiredRuntimes, ...this.#migratedLegacyRuntimeIds])].slice(-MAX_RETIRED_IDS);
      const retiredEngineSessionIds = [...new Set([...rawRetiredEngineSessions, ...this.#migratedLegacySessionIds])].slice(-MAX_RETIRED_IDS);
      const retiredEngineRuntimeIds = [...new Set([...rawRetiredEngineRuntimes, ...this.#migratedLegacyRuntimeIds])].slice(-MAX_RETIRED_IDS);
      const persistedCatalogMap = sanitizePersistedCatalogModels(raw.cachedCatalogModels);
      const persistedCatalogRecord: Record<string, BotDispatchPoolModelItem[]> = {};
      for (const [kind, models] of persistedCatalogMap) {
        persistedCatalogRecord[kind] = models;
        if (!this.#cachedCatalogModels.has(kind)) {
          this.#cachedCatalogModels.set(kind, models);
        }
      }
      const migrated = raw.version !== 2 || this.#migratedLegacyRuntimeIds.size > 0 || this.#migratedLegacySessionIds.size > 0;
      this.#internalCache = {
        version: 2,
        forgotten,
        itemMeta,
        waits,
        retiredBotSessionIds,
        retiredBotRuntimeIds,
        retiredEngineSessionIds,
        retiredEngineRuntimeIds,
        lastTidyUpAt: typeof raw.lastTidyUpAt === "number" ? raw.lastTidyUpAt : null,
        lastLookAroundAt: typeof raw.lastLookAroundAt === "number" ? raw.lastLookAroundAt : null,
        consecutiveTidyUpFailures: typeof raw.consecutiveTidyUpFailures === "number" ? raw.consecutiveTidyUpFailures : 0,
        consecutiveLookAroundFailures: typeof raw.consecutiveLookAroundFailures === "number" ? raw.consecutiveLookAroundFailures : 0,
        ...(Object.keys(persistedCatalogRecord).length > 0 ? { cachedCatalogModels: persistedCatalogRecord } : {}),
        cachedCatalogUpdatedAt: typeof raw.cachedCatalogUpdatedAt === "number" ? raw.cachedCatalogUpdatedAt : null,
      };
      if (migrated) {
        this.#migratedLegacyRuntimeIds.clear();
        this.#migratedLegacySessionIds.clear();
        await writeAtomicFile(this.#internalStatePath, `${JSON.stringify(this.#internalCache, null, 2)}\n`, 0o600).catch(() => undefined);
      }
    } catch {
      this.#internalCache = {
        version: 2,
        forgotten: [],
        itemMeta: {},
        waits: [],
        retiredBotSessionIds: [...this.#migratedLegacySessionIds].slice(-MAX_RETIRED_IDS),
        retiredBotRuntimeIds: [...this.#migratedLegacyRuntimeIds].slice(-MAX_RETIRED_IDS),
        retiredEngineSessionIds: [...this.#migratedLegacySessionIds].slice(-MAX_RETIRED_IDS),
        retiredEngineRuntimeIds: [...this.#migratedLegacyRuntimeIds].slice(-MAX_RETIRED_IDS),
        lastTidyUpAt: null,
        lastLookAroundAt: null,
        consecutiveTidyUpFailures: 0,
        consecutiveLookAroundFailures: 0,
      };
      if (this.#migratedLegacyRuntimeIds.size > 0 || this.#migratedLegacySessionIds.size > 0) {
        this.#migratedLegacyRuntimeIds.clear();
        this.#migratedLegacySessionIds.clear();
        await writeAtomicFile(this.#internalStatePath, `${JSON.stringify(this.#internalCache, null, 2)}\n`, 0o600).catch(() => undefined);
      }
    }
    return this.#internalCache;
  }

  async #saveInternalState(state: PersistedBotInternalState): Promise<void> {
    this.#internalCache = state;
    await this.#persist(this.#internalStatePath, state);
  }

  async #persistCachedCatalogModels(): Promise<void> {
    if (this.#disposed || !this.#internalCache) return;
    const nextRecord: Record<string, BotDispatchPoolModelItem[]> = {};
    for (const [kind, items] of this.#cachedCatalogModels) {
      if (items.length > 0) {
        nextRecord[kind] = items;
      }
    }
    if (Object.keys(nextRecord).length === 0 && !this.#internalCache.cachedCatalogModels) return;
    const prevJson = JSON.stringify(this.#internalCache.cachedCatalogModels ?? {});
    const nextJson = JSON.stringify(nextRecord);
    if (prevJson === nextJson) return;
    if (Object.keys(nextRecord).length > 0) {
      this.#internalCache.cachedCatalogModels = nextRecord;
      this.#internalCache.cachedCatalogUpdatedAt = Date.now();
    } else {
      delete this.#internalCache.cachedCatalogModels;
      this.#internalCache.cachedCatalogUpdatedAt = null;
    }
    await this.#saveInternalState(this.#internalCache).catch(() => undefined);
  }

  #needsCatalogWarmup(targets: readonly AgentKind[], now = Date.now()): AgentKind[] {
    const PROBE_TTL_MS = 10 * 60_000;
    return targets.filter(
      (kind) => !this.#cachedCatalogModels.has(kind) && now - (this.#catalogProbedAt.get(kind) ?? 0) > PROBE_TTL_MS,
    );
  }

  async #probeMissingDispatchCatalogs(
    targets: readonly AgentKind[],
    ledger: PersistedBotLedger,
    timeoutMs = 3_500,
  ): Promise<boolean> {
    const PROBE_TTL_MS = 10 * 60_000;
    const PROBE_FAIL_RETRY_MS = 15_000;
    const cb = this.#callbacks;
    if (!cb?.workerLaunchOptions || this.#disposed || !this.#isWorkbenchActive(ledger)) return false;
    let anyDiscovered = false;
    while (!this.#disposed && this.#callbacks === cb && this.#isWorkbenchActive(ledger)) {
      const missing = this.#needsCatalogWarmup(targets);
      if (missing.length === 0) return anyDiscovered;
      if (this.#catalogWarmupInFlight) {
        for (const k of missing) this.#catalogWarmupPendingKinds.add(k);
        const prev = await this.#catalogWarmupInFlight;
        if (prev) anyDiscovered = true;
        continue;
      }
      const epoch = this.#authorizationEpoch;
      for (const k of missing) this.#catalogWarmupPendingKinds.add(k);
      const batchTargets = [...this.#catalogWarmupPendingKinds];
      this.#catalogWarmupPendingKinds.clear();
      const run = (async (): Promise<boolean> => {
        if (this.#disposed || this.#callbacks !== cb || epoch !== this.#authorizationEpoch) return false;
        const toProbe = this.#needsCatalogWarmup(batchTargets);
        if (toProbe.length === 0) return false;
        const probeDir =
          (ledger.projectDirs?.[0] && existsSync(ledger.projectDirs[0]) ? ledger.projectDirs[0] : null) ??
          (await this.#discoverAllHostDirectories(ledger).catch(() => []))[0] ??
          homedir();
        if (this.#disposed || this.#callbacks !== cb || epoch !== this.#authorizationEpoch) return false;
        let discoveredNonEmpty = false;
        await Promise.all(
          toProbe.map(async (kind) => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const cat = await Promise.race([
              cb.workerLaunchOptions!(kind, probeDir).catch(() => null),
              new Promise<null>((res) => {
                timer = setTimeout(() => res(null), timeoutMs);
                timer.unref?.();
              }),
            ]).finally(() => {
              if (timer !== undefined) clearTimeout(timer);
            });
            if (this.#disposed || epoch !== this.#authorizationEpoch) return;
            if (!cat) {
              // Short 15s backoff on transient boot/timeout errors so slow-starting backends aren't locked out for 10m
              this.#catalogProbedAt.set(kind, Date.now() - (PROBE_TTL_MS - PROBE_FAIL_RETRY_MS));
              return;
            }
            this.#catalogProbedAt.set(kind, Date.now());
            const items = catalogToPoolModelItems(kind, cat);
            this.#cachedCatalogModels.set(kind, items);
            if (items.length > 0) discoveredNonEmpty = true;
          }),
        );
        if (discoveredNonEmpty && !this.#disposed && epoch === this.#authorizationEpoch) {
          await this.#persistCachedCatalogModels();
        }
        return discoveredNonEmpty;
      })().finally(() => {
        if (this.#catalogWarmupInFlight === run) {
          this.#catalogWarmupInFlight = null;
        }
      });
      this.#catalogWarmupInFlight = run;
      const batchDiscovered = await run;
      if (batchDiscovered) anyDiscovered = true;
    }
    return anyDiscovered;
  }

  #scheduleBackgroundCatalogWarmup(targets: readonly AgentKind[], ledger: PersistedBotLedger): void {
    if (this.#disposed || !this.#isWorkbenchActive(ledger) || !this.#callbacks?.workerLaunchOptions) return;
    const missing = this.#needsCatalogWarmup(targets).filter((k) => !this.#catalogWarmupPendingKinds.has(k));
    if (missing.length === 0) return;
    const epoch = this.#authorizationEpoch;
    void this.#probeMissingDispatchCatalogs(targets, ledger, 4_500)
      .then(async (discoveredNonEmpty) => {
        if (discoveredNonEmpty && !this.#disposed && epoch === this.#authorizationEpoch) {
          const snap = await this.read();
          if (!this.#disposed && epoch === this.#authorizationEpoch) {
            this.#notify(snap);
          }
        }
      })
      .catch(() => undefined);
  }

  async #getDispatchableQuotaMap(
    dispatchable: readonly AgentKind[],
  ): Promise<Map<SubscriptionQuotaAgentKind, EvaluatedAgentQuota>> {
    const queryFn = this.#callbacks?.querySubscriptionQuota;
    if (!queryFn) return new Map();
    const kinds = dispatchableSubscriptionAgents(dispatchable);
    if (kinds.length === 0) return new Map();
    return this.#quotaCache.getMany(kinds, queryFn);
  }

  async #getAgentQuota(kind: SubscriptionQuotaAgentKind): Promise<EvaluatedAgentQuota | null> {
    const queryFn = this.#callbacks?.querySubscriptionQuota;
    if (!queryFn) return null;
    return this.#quotaCache.getOne(kind, queryFn);
  }

  #hostDispatchableAgents(): AgentKind[] {
    const cb = this.#callbacks;
    return cb ? [...(cb.dispatchableAgents ? cb.dispatchableAgents() : cb.availableAgents())] : [];
  }

  #effectiveDispatchableAgents(ledger: PersistedBotLedger): AgentKind[] {
    return resolveEffectiveDispatchableAgents(this.#hostDispatchableAgents(), ledger.dispatchPool);
  }

  #recordOwnerEpochDispatch(): number {
    const conv = this.#conversation;
    if (this.#dispatchesInOwnerEpoch.conversation !== conv) {
      this.#dispatchesInOwnerEpoch = { conversation: conv, count: 1 };
    } else {
      this.#dispatchesInOwnerEpoch.count += 1;
    }
    return this.#dispatchesInOwnerEpoch.count;
  }

  #doingActivity(item: BotDispatchItem): string | null {
    const watch = item.runtimeId ? this.#progress.get(item.runtimeId) : undefined;
    return watch && watch.item === item && item.status === "running" ? watch.doing : null;
  }

  #enrichVisibleItem(item: BotDispatchItem, meta?: PersistedItemMeta): BotDispatchItem {
    const waiting = this.#waitingHint(item);
    const doing = !waiting ? this.#doingActivity(item) : null;
    const orchestrator = item.orchestrator ?? meta?.orchestrator;
    return {
      ...item,
      ...(waiting ? { activitySummary: WORKER_WAIT_HINT } : doing ? { activitySummary: doing } : {}),
      ...(orchestrator ? { orchestrator } : {}),
      origin: item.origin ?? "dispatched",
      round: item.round ?? 1,
    };
  }

  async #buildForemanSystemPrompt(context?: { inTurnContinuation?: boolean }): Promise<string> {
    const cb = this.#callbacks;
    const initialDispatchable = this.#hostDispatchableAgents();
    const [ledger, internal, files, topics, installedSkills, peers, liveSessions, quotaMap, configuredSchedules] = await Promise.all([
      this.#loadLedger(),
      this.#loadInternalState(),
      this.#readHomeFiles(),
      readTopicSummaries(this.#homeDir),
      scanBotEffectiveSkills(this.skillsDir).catch(() => []),
      this.#peerCallbacks ? this.#peerCallbacks.listBots().catch(() => []) : Promise.resolve([]),
      cb ? cb.listSessions().catch(() => [] as readonly BotSessionSummary[]) : Promise.resolve([] as readonly BotSessionSummary[]),
      this.#getDispatchableQuotaMap(initialDispatchable),
      this.#schedules.list().catch(() => [] as BotSchedule[]),
    ]);
    const [projectGuides, connectorLines] = await Promise.all([
      loadProjectGuidesForDirs(ledger.projectDirs ?? []).catch(() => []),
      this.#connectors.formatActivePromptLines(ledger.enabled).catch(() => [] as string[]),
    ]);
    const now = Date.now();
    const decisions = ledger.asyncDecisions ?? [];
    let decisionsDirty = expireOpenAsyncDecisions(decisions, now);
    const inTurnAnswers: PersistedBotAsyncDecision[] = [];
    if (context?.inTurnContinuation && this.#activeEngineKind === "orbis" && this.#coreEngine.isRunning()) {
      const undelivered = getUndeliveredAnsweredDecisions(decisions);
      for (const d of undelivered) {
        d.deliveredAt = now;
        this.#inTurnConsumedDecisionIds.add(d.decisionId);
        decisionsDirty = true;
      }
      for (const d of decisions) {
        if (this.#inTurnConsumedDecisionIds.has(d.decisionId) && d.status === "answered" && d.response) {
          inTurnAnswers.push(d);
        }
      }
    }
    if (decisionsDirty) {
      ledger.asyncDecisions = decisions;
      await this.#saveLedger(ledger).catch(() => undefined);
    }
    const asyncDecisionLines = formatDecisionsForSystemPrompt(decisions, now, { includeUndeliveredAnswers: false });
    if (inTurnAnswers.length > 0) {
      asyncDecisionLines.push("- 刚收到的用户异步决策（请直接在当前后续步骤中采纳，无需再重复发问）：");
      for (const d of inTurnAnswers) {
        const summary = formatDecisionChoiceSummary(d);
        const ids = d.response?.optionIds?.length ? ` (${d.response.optionIds.join(",")})` : "";
        asyncDecisionLines.push(`  - ${d.decisionId}「${d.title}」→ ${summary}${ids}`);
      }
    }
    const dispatchable = this.#effectiveDispatchableAgents(ledger);
    const subscriptionQuotas = dispatchableSubscriptionAgents(dispatchable).flatMap((k) => {
      const entry = quotaMap.get(k);
      return entry ? [entry] : [];
    });
    const proposal = this.#ownerTurn.getStore()?.proposal;
    const scopedItems = ledger.items.filter((i) => this.#canManageItem(ledger, i));
    const visibleItems = scopedItems.filter((i) => !this.#isItemHiddenOnWorkbench(ledger, i));
    const enrichedVisibleItems = visibleItems.map((i) => this.#enrichVisibleItem(i, internal.itemMeta[i.id]));
    const stillItemIds = new Set(visibleItems.filter((i) => this.#waitingHint(i)).map((i) => i.id));
    const collabGroups = buildBotTopologyGroups(enrichedVisibleItems, internal.itemMeta, 16);
    const hiddenItemsCount = scopedItems.length - visibleItems.length;
    const cleanableWorktreesCount = scopedItems.filter(
      (i) =>
        i.origin !== "watched" &&
        this.#isItemWorkbenchTerminal(i) &&
        Boolean(i.branch) &&
        this.#canonicalPrimaryPath(i.cwd) !== this.#canonicalPrimaryPath(i.repoPath) &&
        !i.worktreeCleaned,
    ).length;

    const retiredRt = new Set(internal.retiredBotRuntimeIds);
    const retiredSess = new Set(internal.retiredBotSessionIds);
    if (ledger.engineSessionId && !isBotRuntimeId(ledger.engineSessionId)) retiredSess.add(ledger.engineSessionId);
    const knownRuntimeIds = new Set<string>();
    const knownSessionIds = new Set<string>();
    for (const item of ledger.items) {
      if (item.runtimeId) knownRuntimeIds.add(item.runtimeId);
      if (item.sessionId) knownSessionIds.add(item.sessionId);
    }
    const unwatchedExternalSessions = liveSessions
      .filter((s) => {
        if (!s.runtimeId || isBotRuntimeId(s.runtimeId) || isBotRuntimeId(s.sessionId)) return false;
        if (s.status !== "running" && s.status !== "needs_you") return false;
        if (this.#isInsideBotHome(s.cwd) || !this.#isPathWithinProjectScope(s.cwd, ledger)) return false;
        if (retiredRt.has(s.runtimeId) || retiredSess.has(s.sessionId)) return false;
        if (knownRuntimeIds.has(s.runtimeId) || (s.sessionId && knownSessionIds.has(s.sessionId))) return false;
        return true;
      })
      .slice(0, 6)
      .map((s) => ({
        runtimeId: s.runtimeId!,
        agentKind: s.agentKind,
        title: (s.title || basename(s.cwd) || s.runtimeId!).slice(0, 120),
        cwd: s.cwd,
        status: s.status === "needs_you" ? ("needs_you" as const) : ("running" as const),
      }));

    await this.#probeMissingDispatchCatalogs(dispatchable, ledger, 3_500);

    return buildBotForemanSystemPrompt({
      botId: this.#botId,
      name: ledger.name,
      homeDir: this.#homeDir,
      worktreeRoot: ledger.worktreeRoot,
      engineKind: ledger.engineKind ?? "orbis",
      isBackgroundWakeup: this.#activeTurnKind === "background",
      projectDirs: ledger.projectDirs ?? [],
      allowApprovalDelegation: ledger.allowApprovalDelegation,
      decisionMode: ledger.decisionMode,
      receipts: ledger.settledRecords ?? [],
      availableAgents: dispatchable,
      ...(ledger.dispatchPool !== undefined ? { dispatchPool: ledger.dispatchPool } : {}),
      ...(this.#cachedCatalogModels.size > 0 ? { cachedModelsByAgent: this.#cachedCatalogModels } : {}),
      ...(subscriptionQuotas.length > 0 ? { subscriptionQuotas } : {}),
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
      ...(projectGuides.length > 0 ? { projectGuides } : {}),
      items: enrichedVisibleItems,
      ...(collabGroups.length > 0 ? { collabGroups } : {}),
      ...(stillItemIds.size > 0 ? { stillItemIds } : {}),
      hiddenItemsCount,
      cleanableWorktreesCount,
      unwatchedExternalSessions,
      waits: internal.waits.map((w) => ({ id: w.id, label: w.name || w.prompt })),
      waitsCount: internal.waits.length,
      schedules: configuredSchedules,
      asyncDecisionLines,
      ...(connectorLines.length > 0 ? { connectorLines } : {}),
      peerBots: peers,
    }) + (proposal ? suggestionContext(proposal) : "");
  }

  async #canReadHistorySession(ledger: PersistedBotLedger, internal: PersistedBotInternalState,
    session: Pick<BotReadTarget, "agentKind" | "sessionId" | "runtimeId" | "cwd">): Promise<boolean> {
    if (!session.sessionId || isBotRuntimeId(session.sessionId) || (session.runtimeId && isBotRuntimeId(session.runtimeId)) ||
        this.#isInsideBotHome(session.cwd) || !this.#isPathWithinProjectScope(session.cwd, ledger) ||
        (ledger.engineSessionId === session.sessionId && (!ledger.engineKind || ledger.engineKind === "orbis" || ledger.engineKind === session.agentKind)) ||
        internal.retiredBotSessionIds.includes(session.sessionId) ||
        internal.retiredEngineSessionIds.includes(session.sessionId) ||
        (session.runtimeId && (internal.retiredBotRuntimeIds.includes(session.runtimeId) || internal.retiredEngineRuntimeIds.includes(session.runtimeId)))) return false;
    return this.#callbacks?.canReadSession ? this.#callbacks.canReadSession(session).catch(() => false) : true;
  }

  async #runtimeStillResolves(session: BotHistorySessionRecord): Promise<boolean> {
    const cb = this.#callbacks;
    const rows = await (cb?.listReadRuntimes ?? cb?.deliverySessions ?? cb?.listSessions)?.().catch(() => undefined);
    if (!rows) return false;
    const live = rows.filter(row => row.runtimeId === session.runtimeId);
    return live.length === 0 ? !session.online : live.length === 1 && !live[0]!.foreman &&
      live[0]!.sessionId === session.sessionId && live[0]!.agentKind === session.agentKind && live[0]!.cwd === session.cwd;
  }

  async #collectHistorySessionRecords(target?: BotHistoryLookup): Promise<BotHistorySessionRecord[]> {
    const cb = this.#callbacks;
    if (!cb) return [];
    const [ledger, internal, liveSessions, catalogSessions] = await Promise.all([
      this.#loadLedger(),
      this.#loadInternalState(),
      (target ? (cb.listReadRuntimes ?? cb.deliverySessions ?? cb.listSessions)() : cb.listSessions()).catch(() => undefined),
      cb.listCatalogSessions ? cb.listCatalogSessions().catch(() => [] as readonly BotHistorySessionRecord[]) : Promise.resolve([] as readonly BotHistorySessionRecord[]),
    ]);
    if (!liveSessions) return []; // Unknown live identity is not evidence a runtime ID is offline.
    let pinnedRuntime: BotSessionSummary | undefined;
    if (target && !target.exact) {
      // A runtime alias is resolved against the raw live identity before visibility checks.
      // A denied/currently rebound runtime cannot fall through to an old ledger row.
      const { id } = target;
      const current = liveSessions.filter(s => s.runtimeId === id);
      if (current.length) {
        const row = current.length === 1 ? current[0] : undefined;
        if (!row || row.foreman || (target.agentKind && target.agentKind !== row.agentKind) || !await this.#canReadHistorySession(ledger, internal, row)) return [];
        pinnedRuntime = row;
        target = { id: row.sessionId, agentKind: row.agentKind, cwd: row.cwd, exact: true };
      }
    }
    // Never let a stale catalog/item alias stand in for the same session at a different cwd.
    const targetCanonCwd = target?.cwd !== undefined ? this.#canonicalPrimaryPath(target.cwd) : undefined;
    if (!pinnedRuntime && target?.exact && targetCanonCwd !== undefined) {
      const { id, agentKind } = target;
      const native = liveSessions.filter(s => s.agentKind === agentKind && s.sessionId === id);
      const candidates = native.length ? native : catalogSessions.filter(s => s.agentKind === agentKind && s.sessionId === id);
      if (candidates.length && (candidates.some(s => this.#canonicalPrimaryPath(s.cwd) !== targetCanonCwd) || native.some(s => s.foreman))) return [];
    }
    const byKey = new Map<string, BotHistorySessionRecord>();
    const includes = (s: Pick<BotReadTarget, "agentKind" | "sessionId" | "runtimeId" | "cwd">) => !target || (
      (!target.agentKind || s.agentKind === target.agentKind) && (targetCanonCwd === undefined || this.#canonicalPrimaryPath(s.cwd) === targetCanonCwd) &&
      (target.exact ? s.sessionId === target.id : matchesSessionId(s, target.id)));
    const keyFor = (s: Pick<BotReadTarget, "agentKind" | "sessionId" | "cwd">) => JSON.stringify([s.agentKind, s.sessionId, this.#canonicalPrimaryPath(s.cwd)]);
    const items = ledger.items.filter(i => includes(i) && this.#canManageItem(ledger, i));
    const itemKeys = new Set(items.map(keyFor));
    const visible = (s: Pick<BotReadTarget, "agentKind" | "sessionId" | "runtimeId" | "cwd">) => this.#canReadHistorySession(ledger, internal, s);

    // Do not collapse multiple live runtime identities into a session-keyed
    // map before resolving a direct read. A session-only request is ambiguous.
    const candidates = pinnedRuntime ? [pinnedRuntime] : liveSessions.filter(includes);
    if (target && candidates.length > 1) return [];
    for (const s of candidates) {
      if (s.foreman || !await visible(s)) continue;
      const repoPath = await this.#normalizeRepoDirectory(s.cwd);
      const status = s.status === "needs_you" ? "needs_you" : s.status === "running" ? "running" : "idle";
      byKey.set(keyFor(s), { sessionId: s.sessionId, runtimeId: s.runtimeId, agentKind: s.agentKind, cwd: s.cwd, repoPath, title: s.title || basename(s.cwd) || s.sessionId, firstMessage: null,
        modifiedAt: Date.now(), online: true, status });
    }
    for (const c of catalogSessions) {
      const key = keyFor(c);
      if (target && liveSessions.some(s => s.agentKind === c.agentKind && s.sessionId === c.sessionId) && !byKey.has(key)) continue;
      if ((!includes(c) && !byKey.has(key) && !itemKeys.has(key)) || !await visible(c)) continue;
      const live = byKey.get(key);
      if (live) {
        if (c.archived !== undefined) live.archived = c.archived;
        live.firstMessage ??= c.firstMessage;
      } else {
        const repoPath = c.repoPath ?? (await this.#normalizeRepoDirectory(c.cwd));
        byKey.set(key, { ...c, repoPath });
      }
    }
    for (const item of items) {
      if (!item.sessionId || !await visible(item)) continue;
      const key = keyFor(item);
      if (target && liveSessions.some(s => s.agentKind === item.agentKind && s.sessionId === item.sessionId) && !byKey.has(key)) continue;
      const existing = byKey.get(key);
      if (existing && !existing.online) existing.runtimeId ??= item.runtimeId;
      if (!existing) byKey.set(key, {
        sessionId: item.sessionId, runtimeId: item.runtimeId, agentKind: item.agentKind, cwd: item.cwd, repoPath: item.repoPath,
        title: item.title, firstMessage: null, modifiedAt: item.updatedAt, online: false,
        status: item.status === "needs_you" ? "needs_you" : item.status === "running" ? "running" : "idle",
      });
    }
    return [...byKey.values()];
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
              merged.push({ repoPath: dir, name: pathBasename(dir), branch: null, dirtyCount: null, lastActiveAt: Date.now(), agents: [] });
            }
          }
          return { workspaces: merged.slice(0, limit ?? 16), projectDirs: boundDirs };
        }
        if (workspaces.length > 0) return { workspaces };
        const discovered = await this.#discoverRepositories(ledger);
        return {
          workspaces: discovered.slice(0, limit ?? 16).map((repoPath) => ({
            repoPath, name: basename(repoPath) || "workspace", branch: null, dirtyCount: null, lastActiveAt: Date.now(), agents: [],
          })),
        };
      },

      readProjectGuide: async ({ repoPath }) => {
        const ledger = await this.#loadLedger();
        const resolved = await this.#resolveProjectRepoInput(repoPath, ledger);
        if (!resolved.ok) throw new BotError(resolved.error);
        const entries = await loadProjectGuidesForDirs([resolved.repoPath]);
        const entry = entries[0];
        if (!entry || entry.files.length === 0) {
          return {
            repoPath: resolved.repoPath,
            repoName: pathBasename(resolved.repoPath),
            found: false,
            files: [],
            message: "该目录根目录未发现 AGENTS.md、CLAUDE.md、AGENTS.override.md 或 CLAUDE.local.md。",
          };
        }
        return {
          repoPath: entry.repoPath,
          repoName: entry.repoName,
          found: true,
          files: entry.files.map((f) => ({
            fileName: f.fileName,
            lines: f.lines,
            bytes: f.bytes,
            headings: f.headings,
            ...(f.truncated ? { truncated: true } : {}),
            content: f.content,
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
        const isExternalMcp = this.#externalCaller.getStore() === "gemini_mcp" && this.#externalOrchestrationEnabled;
        const valid = () =>
          (isExternalMcp || (Boolean(turn) && turn!.conversation === this.#conversation && ledger.enabled)) &&
          this.#isWorkbenchActive(ledger) &&
          !this.#disposed;
        const proposalSessions = archived && turn?.proposal?.kind === "archive" ? turn.proposal.sessions : undefined;
        const available = cb?.listCatalogSessions && proposalSessions?.length && valid()
          ? await this.#ordinarySessions(ledger, cb).catch(() => []) : [];
        const results = [];
        for (const target of sessions) {
          const { agentKind, sessionId } = target ?? {};
          const expected = proposalSessions?.find(s => s.agentKind === agentKind && s.sessionId === sessionId);
          let outcome: BotArchiveOutcome;
          if (!valid()) {
            outcome = { status: "skipped", reason: "当前操作轮次已变化或 Bot 已停用" };
          } else if (!AgentKindSchema.safeParse(agentKind).success || typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 256) {
            outcome = { status: "skipped", reason: "缺少明确的 agentKind 和 sessionId" };
          } else if (!cb?.setSessionArchived || this.#disposed || this.#callbacks !== cb || !this.#isWorkbenchActive(ledger) || dirs !== ledger.projectDirs) {
            outcome = { status: "skipped", reason: "归档能力不可用或 Bot 权限已变化" };
          } else {
            const tail = this.#ledgerTail;
            await tail;
            const inScope = (cwd: string) => valid() && !this.#disposed && this.#callbacks === cb && this.#isWorkbenchActive(ledger) &&
              dirs === ledger.projectDirs && tail === this.#ledgerTail && this.#isPathWithinProjectScope(cwd, ledger);
            try {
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
        const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
        const explicitItem = ledger.items.find(i => i.id === sessionId);
        const unavailable = { error: `未找到会话: ${sessionId}` };
        if (explicitItem) {
          if (agentKind && explicitItem.agentKind !== agentKind) return unavailable;
          if (!this.#canManageItem(ledger, explicitItem)) return { error: "会话不在当前项目 Bot 的管辖范围内" };
          if (!explicitItem.sessionId) return { itemId: explicitItem.id, sessionId: null, agentKind: explicitItem.agentKind,
            status: explicitItem.status, summary: explicitItem.summary, messages: [] };
          if (!await this.#canReadHistorySession(ledger, internal, explicitItem)) return unavailable;
        }
        // Redact before any preview or byte limit; never truncate into an unrecognizable token.
        const displayText = (text: string) => {
          for (const meta of Object.values(internal.itemMeta)) if (meta.workerToken) text = workerDisplayText(text, meta);
          return text;
        };
        const kind = explicitItem?.agentKind ?? agentKind;
        const historical = await this.#historyService.readSession(explicitItem?.sessionId ?? sessionId, {
          ...(kind ? { agentKind: kind } : {}),
          ...(explicitItem ? { cwd: explicitItem.cwd, exact: true } : {}),
          ...(maxMessages !== undefined ? { maxMessages } : {}),
          ...(maxBytes !== undefined ? { maxBytes } : {}), displayText,
        });
        const session = historical.session;
        if (!session) return unavailable;
        if (!await this.#canReadHistorySession(await this.#loadLedger(), internal, session)) return unavailable;
        if (!explicitItem && session.runtimeId === sessionId && !await this.#runtimeStillResolves(session)) return unavailable;
        const matchedItem = explicitItem ?? ledger.items.find(i => i.sessionId === session.sessionId && i.agentKind === session.agentKind &&
          this.#canonicalPrimaryPath(i.cwd) === this.#canonicalPrimaryPath(session.cwd) && (!session.online || !i.runtimeId || i.runtimeId === session.runtimeId) && this.#canManageItem(ledger, i));
        return {
          ...historical,
          ...(session.online ? { sessionId: session.sessionId, runtimeId: session.runtimeId, agentKind: session.agentKind,
            status: session.status, pendingPrompt: historical.pendingPrompt ?? null } : {}),
          ...(matchedItem ? { itemId: matchedItem.id, summary: matchedItem.summary === null ? null : displayText(matchedItem.summary) } : {}),
        };
      },

      lookAround: async () => this.#inspectWorkbench(),
      listWorkbench: async (args) => this.#listWorkbench(args),
      manageWorkbench: async (args) => this.#manageWorkbench(args),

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
        const act = await cb.activateSession({ target: { type: "resume", agentKind, sessionId }, purpose: "user" });
        if (watch !== false) await this.watchExternalSession({ runtimeId: act.runtimeId, watch: true });
        return { ok: true, runtimeId: act.runtimeId, sessionId: act.sessionId, agentKind: act.agentKind };
      },

      workerLaunchOptions: async ({ agentKind, repoPath }) => {
        const ledger = await this.#loadLedger();
        const repo = await this.#resolveProjectRepoInput(repoPath, ledger);
        if (!repo.ok) throw new BotError(repo.error);
        const quotaKind = subscriptionQuotaKindForAgent(agentKind);
        const [{ models, permissions, notice }, quotaEntry] = await Promise.all([
          this.#workerCatalog(ledger, agentKind, repo.repoPath),
          quotaKind ? this.#getAgentQuota(quotaKind) : Promise.resolve(null),
        ]);
        const subscriptionQuota = quotaEntry ? toCompactQuotaSummary(quotaEntry) : undefined;
        return {
          agentKind,
          models,
          permissions,
          notice,
          ...(subscriptionQuota ? { subscriptionQuota } : {}),
          ...(subscriptionQuota?.warning ? { quotaWarning: subscriptionQuota.warning } : {}),
        };
      },
      workerSettings: args => this.#workerSettings(args),
      dispatchWorker: async (args) => this.#dispatchWorkerFromTool(args),
      retryWorkerConfiguration: async (args) => this.#retryWorkerConfiguration(args),
      sendToWorker: async (args) => this.#serialize(() => this.#sendToWorkerFromTool(args)),
      stopWorker: async ({ itemId }) => {
        const res = await this.handleControl({ action: "stop_worker", itemId });
        return { status: res.status, message: res.message };
      },
      cleanupWorktree: async (args) => this.#cleanupWorktreeFromTool(args),

      listApprovals: async () => {
        const ledger = await this.#loadLedger();
        const hostApprovals = await this.#workbenchApprovals(ledger);
        const workbenchActions = ledger.items
          .filter((i) => i.status === "needs_you" && this.#canManageItem(ledger, i))
          .map((i) => ({
            itemId: i.id,
            title: i.title,
            runtimeId: i.runtimeId,
            pendingPrompt: i.pendingPrompt,
            pendingAction: i.pendingAction ?? null,
          }));
        return { allowApprovalDelegation: ledger.allowApprovalDelegation, workbenchActions, hostApprovals };
      },

      resolveApproval: async ({ itemId, actionRequestId, decision, optionId, note }) => {
        const ledger = await this.#loadLedger();
        const item = ledger.items.find(i => i.id === itemId);
        if (!item || !this.#canManageItem(ledger, item)) {
          return { ok: false, error: `未找到可管理的工作台任务: ${itemId}` };
        }
        const denied = this.#denyIfRestrictedNonOwnerTurn("resolve_approval");
        if (denied) return denied;
        const pending = item.pendingAction;
        const isPermissionApproval = pending?.kind === "approval" || (item.origin === "watched" && !pending);
        if (isPermissionApproval && !ledger.allowApprovalDelegation) {
          return { ok: false, error: "审批未委托，请交给用户在工作台处理。" };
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

      proposeDecision: async (args) => this.#proposeAsyncDecision(args),
      withdrawDecision: async (args) => this.#withdrawAsyncDecision(args),
      listDecisions: async (args) => this.#listAsyncDecisions(args),

      waitCondition: async (args) => this.#registerWaitFromTool(args),
      cancelWait: async ({ waitId }) => {
        const internal = await this.#loadInternalState();
        const before = internal.waits.length;
        internal.waits = internal.waits.filter((w) => w.id !== waitId);
        if (internal.waits.length === before) return { ok: false, error: `未找到等待器: ${waitId}` };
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
            ? { memoryWithRefs: formatMemoryLineRefs(files.memory), topics: topics.map((t) => ({ fileName: t.fileName, lineCount: t.lineCount, preview: t.preview })) }
            : {}),
          ...(history ? { history: history.slice(0, 20).map((row) => ({ rowId: row.id, at: new Date(row.at).toISOString(), by: row.by, added: row.added, removed: row.removed })) } : {}),
        };
      },

      memorySearch: async ({ query, includeArchive }) => {
        await this.ensureHome();
        const found = await searchBotMemory(this.#homeDir, query, { includeArchive: includeArchive !== false, limit: 30 });
        return { text: found.text, hits: found.hits };
      },

      memoryUpdate: async ({ target, topic, entry, kind, scope, replaceRef }) => {
        const denied = this.#denyIfRestrictedNonOwnerTurn("memory_update");
        if (denied) return denied;
        await this.ensureHome();
        const trimmed = entry.trim();
        if (!trimmed) return { ok: false, error: "entry 不能为空" };
        const day = botMemoryDate();
        if (target === "soul") {
          const files = await this.#readHomeFiles();
          await this.configure({ soul: `${files.soul.trimEnd()}\n${trimmed}\n` }, { actor: "bot" });
          return { ok: true, target: "soul" };
        }
        if (target === "topic" || topic) {
          const slug = sanitizeTopicSlug(topic || "general");
          const topicPath = join(this.#homeDir, "memory", `${slug}.md`);
          const existing = await readFile(topicPath, "utf8").catch(() => "");
          const added = addBotMemoryFact(existing || `# ${slug}\n\n`, trimmed, day, { ...(kind ? { kind } : {}), ...(scope ? { scope } : {}) });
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
          try { extracted = extractSelectedLines(files.memory, replaceRef.trim()); }
          catch (err) { return { ok: false, error: err instanceof Error ? err.message : String(err) }; }
          if (extracted.selectedIndices.length !== 1) return { ok: false, error: "replaceRef 必须指向单条记忆行（L<n>#<hash>）" };
          const replaced = replaceBotMemoryFactAtLine(files.memory, extracted.selectedIndices[0]!, trimmed, day, { ...(kind ? { kind } : {}), ...(scope ? { scope } : {}) });
          await appendArchiveLines(this.#homeDir, "replaced", [replaced.oldLine]);
          const result = await this.configure({ memory: replaced.text }, { actor: "bot" });
          if (result.status === "error") return { ok: false, error: result.message };
          return { ok: true, target: "memory", replaced: replaced.oldLine, line: replaced.newLine };
        }
        const added = addBotMemoryFact(files.memory, trimmed, day, { ...(kind ? { kind } : {}), ...(scope ? { scope } : {}) });
        if (!added.added) return { ok: true, target: "memory", unchanged: true, line: added.line };
        const result = await this.configure({ memory: added.text }, { actor: "bot" });
        if (result.status === "error") return { ok: false, error: result.message };
        return { ok: true, target: "memory", line: added.line };
      },

      memoryForget: async ({ entry, ref }) => {
        const denied = this.#denyIfRestrictedNonOwnerTurn("memory_forget");
        if (denied) return denied;
        const spec = (ref ?? entry ?? "").trim();
        if (!spec) return { ok: false, error: "缺少待撤回的 ref（L<n>#<hash>）或 entry" };
        const res = await this.handleControl({ action: "revoke_memory", memoryEntry: spec });
        return { ok: res.status === "applied", status: res.status, message: res.message };
      },

      memoryDemote: async ({ entry, refs, range, topic }) => {
        const denied = this.#denyIfRestrictedNonOwnerTurn("memory_demote");
        if (denied) return denied;
        await this.ensureHome();
        const slug = sanitizeTopicSlug(topic);
        const cur = await readFile(this.#memoryPath, "utf8").catch(() => "");
        const resolved = this.#resolveMemorySelection(cur, { ...(refs ? { refs } : {}), ...(range ? { range } : {}), ...(entry ? { entries: [entry] } : {}) });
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
        const denied = this.#denyIfRestrictedNonOwnerTurn("memory_retire");
        if (denied) return denied;
        await this.ensureHome();
        const cur = await readFile(this.#memoryPath, "utf8").catch(() => "");
        const nonEmptyBefore = memorySnapshot(cur).length;
        const resolved = this.#resolveMemorySelection(cur, { ...(refs ? { refs } : {}), ...(entries ? { entries } : {}) });
        if ("error" in resolved) return { ok: false, error: resolved.error };
        if (nonEmptyBefore >= 4) {
          const maxAllowed = Math.max(1, Math.floor(nonEmptyBefore * TIDY_UP_OPS_MAX_LOSS));
          if (resolved.lines.length > maxAllowed) {
            return { ok: false, error: `单次最多归档 25% 条目（当前请求 ${resolved.lines.length}/${nonEmptyBefore}，上限 ${maxAllowed}），请改用 memory_demote。` };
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

      memoryUndo: async ({ rowId }) => {
        const denied = this.#denyIfRestrictedNonOwnerTurn("memory_undo");
        if (denied) return denied;
        return this.undoMemoryChange(rowId);
      },
      querySubscriptionQuota: async ({ agentKind, includeStandby }) => {
        const cb = this.#callbacks;
        if (!cb?.querySubscriptionQuota) {
          return { ok: false, error: "当前 Host 未启用订阅配额查询能力" };
        }
        return this.#quotaCache.refreshFromToolCall(
          {
            ...(agentKind ? { agentKind } : {}),
            ...(includeStandby !== undefined ? { includeStandby } : {}),
          },
          cb.querySubscriptionQuota,
        );
      },
      switchSubscriptionAccount: async ({ agentKind, accountId, defaultModel }) => {
        const denied = this.#denyIfRestrictedNonOwnerTurn("switch_subscription_account");
        if (denied) return denied;
        const cb = this.#callbacks;
        if (!cb?.switchSubscriptionAccount) {
          return { ok: false, error: "当前 Host 未启用订阅账号切换能力" };
        }
        const switchResult = await cb.switchSubscriptionAccount({
          agentKind,
          accountId,
          ...(defaultModel !== undefined ? { defaultModel } : {}),
        });
        if (
          switchResult !== null &&
          typeof switchResult === "object" &&
          (switchResult as Record<string, unknown>).ok === false
        ) {
          return switchResult;
        }
        this.#quotaCache.invalidate(agentKind);
        this.#quotaCooldown.clearAgent(agentKind);
        if (agentKind === "codex") this.#quotaCooldown.clearAgent("codexDesktop");
        this.#modelResolver.invalidate();
        let rawQuota: unknown;
        if (cb.querySubscriptionQuota) {
          rawQuota = await this.#quotaCache
            .refreshFromToolCall({ agentKind, includeStandby: true }, cb.querySubscriptionQuota)
            .catch(() => undefined);
          if (rawQuota !== undefined && !this.#quotaCache.peek(agentKind)) {
            this.#quotaCache.ingestRawResponse(rawQuota);
          }
        }
        const refreshed =
          this.#quotaCache.peek(agentKind) ??
          (rawQuota !== undefined ? evaluateRawQuotaForAgent(rawQuota, agentKind) : null);
        const quotaSummary = refreshed ? toCompactQuotaSummary(refreshed) : undefined;
        if (switchResult !== null && typeof switchResult === "object") {
          return {
            ...(switchResult as Record<string, unknown>),
            ...(quotaSummary ? { quota: quotaSummary } : {}),
          };
        }
        return {
          ok: true,
          agentKind,
          accountId,
          ...(quotaSummary ? { quota: quotaSummary } : {}),
        };
      },
      listBots: async () => ({ bots: this.#peerCallbacks ? await this.#peerCallbacks.listBots() : [{ id: this.#botId, name: this.#defaultName, enabled: true }] }),
      askBot: async ({ targetBot, prompt }) => this.#peerCallbacks ? this.#peerCallbacks.askBot(targetBot, prompt) : { ok: false, error: "当前 Host 未启用多 Bot 互调" },
      readSkill: async ({ skill, file }) => this.readSkill(skill, file),
      listSkillCatalog: async ({ query }) => this.listSkillCatalog(query),
      installSkill: async (args) => {
        const denied = this.#denyIfRestrictedNonOwnerTurn("install_skill");
        if (denied) return denied;
        return this.installSkill(args);
      },
      toggleSkill: async (args) => {
        const denied = this.#denyIfRestrictedNonOwnerTurn("toggle_skill");
        if (denied) return denied;
        return this.toggleSkill(args);
      },
      desktopListDisplays: async () => {
        const denied = this.#denyIfRestrictedNonOwnerTurn("desktop_list_displays");
        if (denied) return denied;
        const desktop = this.#desktopControl ?? this.#callbacks?.desktopControl;
        if (!desktop) throw new BotError("当前 Host 未挂载桌面操控服务");
        return desktop.mcpListDisplays();
      },
      desktopScreenshot: async (args) => {
        const denied = this.#denyIfRestrictedNonOwnerTurn("desktop_screenshot");
        if (denied) return denied;
        const desktop = this.#desktopControl ?? this.#callbacks?.desktopControl;
        if (!desktop) throw new BotError("当前 Host 未挂载桌面操控服务");
        return desktop.mcpScreenshot(args);
      },
      desktopMouse: async (args) => {
        const denied = this.#denyIfRestrictedNonOwnerTurn("desktop_mouse");
        if (denied) return denied;
        const desktop = this.#desktopControl ?? this.#callbacks?.desktopControl;
        if (!desktop) throw new BotError("当前 Host 未挂载桌面操控服务");
        return desktop.mcpMouse(args);
      },
      desktopKeyboard: async (args) => {
        const denied = this.#denyIfRestrictedNonOwnerTurn("desktop_keyboard");
        if (denied) return denied;
        const desktop = this.#desktopControl ?? this.#callbacks?.desktopControl;
        if (!desktop) throw new BotError("当前 Host 未挂载桌面操控服务");
        return desktop.mcpKeyboard(args);
      },
      desktopClipboard: async (args) => {
        const denied = this.#denyIfRestrictedNonOwnerTurn("desktop_clipboard");
        if (denied) return denied;
        const desktop = this.#desktopControl ?? this.#callbacks?.desktopControl;
        if (!desktop) throw new BotError("当前 Host 未挂载桌面操控服务");
        return desktop.mcpClipboard(args);
      },
      desktopWindows: async (args) => {
        const denied = this.#denyIfRestrictedNonOwnerTurn("desktop_windows");
        if (denied) return denied;
        const desktop = this.#desktopControl ?? this.#callbacks?.desktopControl;
        if (!desktop?.mcpWindows) throw new BotError("当前 Host 未挂载桌面窗口管理服务");
        return desktop.mcpWindows(args);
      },
      desktopInspect: async (args) => {
        const denied = this.#denyIfRestrictedNonOwnerTurn("desktop_inspect");
        if (denied) return denied;
        const desktop = this.#desktopControl ?? this.#callbacks?.desktopControl;
        if (!desktop?.mcpInspect) throw new BotError("当前 Host 未挂载桌面无障碍检查服务");
        return desktop.mcpInspect(args);
      },
      desktopAnnotate: async (args) => {
        const denied = this.#denyIfRestrictedNonOwnerTurn("desktop_annotate");
        if (denied) return denied;
        const desktop = this.#desktopControl ?? this.#callbacks?.desktopControl;
        if (!desktop?.mcpAnnotate) throw new BotError("当前 Host 未挂载桌面视觉标注服务");
        return desktop.mcpAnnotate(args);
      },
      desktopWait: async (args) => {
        const denied = this.#denyIfRestrictedNonOwnerTurn("desktop_wait");
        if (denied) return denied;
        const desktop = this.#desktopControl ?? this.#callbacks?.desktopControl;
        if (!desktop?.mcpWait) throw new BotError("当前 Host 未挂载桌面状态等待服务");
        return desktop.mcpWait(args);
      },
      desktopBatch: async (args) => {
        const denied = this.#denyIfRestrictedNonOwnerTurn("desktop_batch");
        if (denied) return denied;
        const desktop = this.#desktopControl ?? this.#callbacks?.desktopControl;
        if (!desktop?.mcpBatch) throw new BotError("当前 Host 未挂载桌面批量连招服务");
        return desktop.mcpBatch(args);
      },
      desktopStop: async (args) => {
        const denied = this.#denyIfRestrictedNonOwnerTurn("desktop_stop");
        if (denied) return denied;
        const desktop = this.#desktopControl ?? this.#callbacks?.desktopControl;
        if (!desktop?.mcpStop) throw new BotError("当前 Host 未挂载桌面急停服务");
        return desktop.mcpStop(args);
      },
      listConnectors: async () => {
        const ledger = await this.#loadLedger();
        const connectors = await this.#connectors.listSummaries(ledger.enabled);
        return { connectors };
      },
      connectorSendMessage: async (args) => this.#connectors.sendFromTool(args),
      emailListMessages: async (args) => this.#connectors.listEmailsFromTool(args),
      emailReadMessage: async (args) => this.#connectors.readEmailFromTool(args),
      emailCreateDraft: async (args) => this.#connectors.createEmailDraftFromTool(args),
      emailSendMessage: async (args) => this.#connectors.sendEmailFromTool(args),
      feishuReadDocument: async (args) => this.#connectors.readFeishuDocFromTool(args),
      scheduleList: async ({ includeDisabled }) => {
        const all = await this.#schedules.list();
        const filtered = includeDisabled === false ? all.filter((s) => s.enabled) : all;
        return { ok: true, count: filtered.length, schedules: filtered };
      },
      scheduleCreate: async (args) => {
        const denied = this.#denyIfRestrictedNonOwnerTurn("schedule_create");
        if (denied) return denied;
        const created = await this.#schedules.upsert(
          {
            name: args.name,
            ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
            triggerKind: args.triggerKind,
            ...(args.preset !== undefined ? { preset: args.preset } : {}),
            ...(args.expression !== undefined ? { expression: args.expression } : {}),
            ...(args.onceAt !== undefined ? { onceAt: args.onceAt } : {}),
            ...(args.timezone !== undefined ? { timezone: args.timezone } : {}),
            ...(args.hour !== undefined ? { hour: args.hour } : {}),
            ...(args.minute !== undefined ? { minute: args.minute } : {}),
            ...(args.dayOfWeek !== undefined ? { dayOfWeek: args.dayOfWeek } : {}),
            ...(args.deleteAfterRun !== undefined ? { deleteAfterRun: args.deleteAfterRun } : {}),
            actionKind: args.actionKind ?? "foreman",
            ...(args.prompt !== undefined ? { prompt: args.prompt } : {}),
            ...(args.command !== undefined ? { command: args.command } : {}),
            ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
            ...(args.agentKind !== undefined ? { agentKind: args.agentKind } : {}),
            ...(args.model !== undefined ? { model: args.model } : {}),
            ...(args.thinking !== undefined ? { thinking: args.thinking } : {}),
            ...(args.worktreeMode !== undefined ? { worktreeMode: args.worktreeMode } : {}),
            ...(args.readOnly !== undefined ? { readOnly: args.readOnly } : {}),
            ...(args.timeoutSeconds !== undefined ? { timeoutSeconds: args.timeoutSeconds } : {}),
            ...(args.notifyOnFailure !== undefined ? { notifyOnFailure: args.notifyOnFailure } : {}),
            ...(args.precheckCommand !== undefined ? { precheckCommand: args.precheckCommand } : {}),
            ...(args.precheckCwd !== undefined ? { precheckCwd: args.precheckCwd } : {}),
            ...(args.precheckTimeoutSeconds !== undefined
              ? { precheckTimeoutSeconds: args.precheckTimeoutSeconds }
              : {}),
            ...(args.missedRunGraceMinutes !== undefined
              ? { missedRunGraceMinutes: args.missedRunGraceMinutes }
              : {}),
          },
          { fromTool: true },
        );
        return { ok: true, schedule: created };
      },
      scheduleUpdate: async ({ scheduleId, ...patch }) => {
        const denied = this.#denyIfRestrictedNonOwnerTurn("schedule_update");
        if (denied) return denied;
        const updated = await this.#schedules.update(scheduleId, patch);
        return { ok: true, schedule: updated };
      },
      scheduleDelete: async ({ scheduleId }) => {
        const denied = this.#denyIfRestrictedNonOwnerTurn("schedule_delete");
        if (denied) return denied;
        await this.#schedules.delete(scheduleId);
        return { ok: true, deletedId: scheduleId };
      },
      scheduleRunNow: async ({ scheduleId }) => {
        const denied = this.#denyIfRestrictedNonOwnerTurn("schedule_run_now");
        if (denied) return denied;
        const { run } = await this.#schedules.startRunNow(scheduleId);
        return { ok: true, scheduleId, run };
      },
    };
  }

  async #workbenchApprovals(ledger: PersistedBotLedger): Promise<readonly BotPendingApproval[]> {
    const approvals = await this.#callbacks?.listApprovals?.({}) ?? [];
    return approvals.filter(a => !isBotRuntimeId(a.runtimeId) && ledger.items.some(i =>
      i.status === "needs_you" && this.#canManageItem(ledger, i) && i.runtimeId === a.runtimeId &&
      i.sessionId === a.sessionId && i.agentKind === a.agentKind));
  }

  async #inspectWorkbench() {
    const cb = this.#callbacks;
    const dispatchable = this.#hostDispatchableAgents();
    const [ledger, internal, sessions, quotaMap] = await Promise.all([
      this.#loadLedger(),
      this.#loadInternalState(),
      cb ? cb.listSessions().catch(() => []) : Promise.resolve([]),
      this.#getDispatchableQuotaMap(dispatchable),
    ]);
    const repos = await this.#discoverRepositories(ledger);
    const retiredRt = new Set(internal.retiredBotRuntimeIds);
    const retiredSess = new Set(internal.retiredBotSessionIds);
    if (ledger.engineSessionId && !isBotRuntimeId(ledger.engineSessionId)) retiredSess.add(ledger.engineSessionId);
    const externalSessions = sessions.filter(
      (s) =>
        !this.#isInsideBotHome(s.cwd) && this.#isPathWithinProjectScope(s.cwd, ledger) &&
        (!s.runtimeId || (!isBotRuntimeId(s.runtimeId) && !retiredRt.has(s.runtimeId))) &&
        !isBotRuntimeId(s.sessionId) && !retiredSess.has(s.sessionId),
    );
    const approvals = await this.#workbenchApprovals(ledger);
    const items = ledger.items.filter(item => this.#canManageItem(ledger, item));
    const trackedRuntimes = new Set(items.map((i) => i.runtimeId).filter(Boolean));
    const latestDispatchable = this.#effectiveDispatchableAgents(ledger);
    const subscriptionQuotas = dispatchableSubscriptionAgents(latestDispatchable).flatMap((k) => {
      const entry = quotaMap.get(k);
      return entry ? [toCompactQuotaSummary(entry)] : [];
    });
    const quotaWarnings = subscriptionQuotas
      .map((q) => q.warning)
      .filter((w): w is string => typeof w === "string" && w.length > 0);
    return {
      approvals,
      needsYouItems: items.filter((i) => i.status === "needs_you"),
      runningItems: items.filter((i) => i.status === "running"),
      failedItems: items.filter((i) => i.status === "failed"),
      workerSelections: items.flatMap(item => {
        const meta = internal.itemMeta[item.id];
        if (!meta?.binding) return [];
        const { requested, confirmed, blocked } = meta.binding;
        const actualTurn = item.runtimeId && item.sessionId && meta.turnId && item.status === "running"
          ? cb?.workerTurn?.(item.runtimeId, item.sessionId, item.agentKind, meta.turnId) : null;
        return [{ itemId: item.id, agentKind: item.agentKind, requested, confirmed, actualTurn: actualTurn ?? null,
          ...(blocked ? { error: blocked, retry: "retry_worker_configuration" } : {}) }];
      }),
      waits: internal.waits,
      untrackedSessions: externalSessions.filter((s) => !s.runtimeId || !trackedRuntimes.has(s.runtimeId)),
      repos,
      subscriptionQuotas,
      ...(quotaWarnings.length > 0 ? { quotaWarnings } : {}),
    };
  }

  async #listWorkbench(args: { includeHidden?: boolean; status?: "all" | "active" | "finished" | "hidden" } = {}) {
    const [ledger, internal] = await Promise.all([this.#loadLedgerWithWatches(), this.#loadInternalState()]);
    const includeHidden = args.includeHidden !== false;
    const statusFilter = args.status ?? "all";
    const inScope = (i: BotDispatchItem) =>
      (this.#isPathWithinProjectScope(i.repoPath, ledger) && this.#isPathWithinProjectScope(i.cwd, ledger)) ||
      (i.status === "failed" && !i.branch);
    const scopedItems = ledger.items.filter(inScope);
    const hiddenSettled = ledger.workbenchHidden?.settled ?? {};

    const matchStatus = (active: boolean, hidden: boolean) => {
      if (!includeHidden && hidden) return false;
      if (statusFilter === "hidden") return hidden;
      if (statusFilter === "active") return active;
      if (statusFilter === "finished") return !active;
      return true;
    };

    const items = scopedItems
      .map(i => {
        const hidden = this.#isItemHiddenOnWorkbench(ledger, i);
        const active = !this.#isItemWorkbenchTerminal(i);
        const meta = internal.itemMeta[i.id];
        const orchestrator = i.orchestrator ?? meta?.orchestrator;
        return {
          id: i.id,
          title: i.title,
          status: i.status,
          agentKind: i.agentKind,
          origin: i.origin ?? "dispatched",
          ...(orchestrator ? { orchestrator } : {}),
          repoPath: i.repoPath,
          cwd: i.cwd,
          branch: i.branch,
          runtimeId: i.runtimeId,
          sessionId: i.sessionId,
          hidden,
          canHide: !active,
          blockedConfig: meta?.binding?.blocked ?? null,
          summary: i.summary,
          pendingPrompt: i.pendingPrompt,
          updatedAt: i.updatedAt,
        };
      })
      .filter(row => matchStatus(!row.canHide, row.hidden));

    const settledRecords = (ledger.settledRecords ?? [])
      .map(r => ({ id: r.id, title: r.title, summary: r.summary, settledAt: r.settledAt, hidden: r.id in hiddenSettled }))
      .filter(row => matchStatus(false, row.hidden));

    return {
      ok: true,
      counts: {
        visibleItems: scopedItems.filter(i => !this.#isItemHiddenOnWorkbench(ledger, i)).length,
        hiddenItems: scopedItems.filter(i => this.#isItemHiddenOnWorkbench(ledger, i)).length,
        activeItems: scopedItems.filter(i => !this.#isItemWorkbenchTerminal(i)).length,
        settledRecords: settledRecords.length,
      },
      items,
      settledRecords,
    };
  }

  async #manageWorkbench(args: {
    action: "clear_finished" | "hide" | "restore" | "restore_all";
    itemIds?: string[];
    includeSettled?: boolean;
  }) {
    const [ledger, internal] = await Promise.all([this.#loadLedgerWithWatches(), this.#loadInternalState()]);
    const hidden = this.#ensureWorkbenchHidden(ledger);
    const now = Date.now();
    const hiddenItemIds: string[] = [];
    const restoredItemIds: string[] = [];
    const skippedActiveIds: string[] = [];
    let internalDirty = false;

    const scopedItems = ledger.items.filter(i => this.#canChangeWorkbenchVisibility(ledger, i));

    const hideItem = async (item: BotDispatchItem) => {
      const res = await this.#hideWorkbenchItem(ledger, internal, item, now);
      if (res.internalDirty) internalDirty = true;
      if (res.skippedActive) {
        if (!skippedActiveIds.includes(item.id)) skippedActiveIds.push(item.id);
        return;
      }
      if (res.hidden) hiddenItemIds.push(item.id);
    };

    if (args.action === "clear_finished") {
      for (const item of scopedItems) await hideItem(item);
      if (args.includeSettled) {
        hidden.settled ??= {};
        for (const r of ledger.settledRecords ?? []) {
          if (!(r.id in hidden.settled)) {
            hidden.settled[r.id] = now;
            hiddenItemIds.push(r.id);
          }
        }
      }
    } else if (args.action === "hide") {
      for (const id of new Set((args.itemIds ?? []).map(s => s.trim()).filter(Boolean))) {
        const item = scopedItems.find(i => i.id === id);
        if (item) {
          await hideItem(item);
        } else if (args.includeSettled && ledger.settledRecords?.some(r => r.id === id)) {
          hidden.settled ??= {};
          if (!(id in hidden.settled)) {
            hidden.settled[id] = now;
            hiddenItemIds.push(id);
          }
        }
      }
    } else if (args.action === "restore") {
      for (const id of new Set((args.itemIds ?? []).map(s => s.trim()).filter(Boolean))) {
        if (id in hidden.items) {
          delete hidden.items[id];
          restoredItemIds.push(id);
        } else if (hidden.settled && id in hidden.settled) {
          delete hidden.settled[id];
          restoredItemIds.push(id);
        }
      }
    } else if (args.action === "restore_all") {
      for (const id of Object.keys(hidden.items)) {
        delete hidden.items[id];
        restoredItemIds.push(id);
      }
      if (args.includeSettled !== false && hidden.settled) {
        for (const id of Object.keys(hidden.settled)) {
          delete hidden.settled[id];
          restoredItemIds.push(id);
        }
      }
    }

    const changed = hiddenItemIds.length > 0 || restoredItemIds.length > 0;
    if (changed) {
      if (internalDirty) await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
      else await this.#saveLedger(ledger);
      this.#notify(await this.read());
    } else if (internalDirty) {
      await this.#saveInternalState(internal);
    }
    return {
      ok: true,
      action: args.action,
      changed,
      hiddenItemIds,
      restoredItemIds,
      skippedActiveIds,
      note: "工作台展示调整不会删除任何原会话、代码、分支、工作树或历史记录，可随时通过 manage_workbench(action=restore/restore_all) 找回。",
    };
  }

  async #workerCatalog(ledger: PersistedBotLedger, kind: AgentKind, cwd: string) {
    const cb = this.#callbacks;
    const epoch = this.#authorizationEpoch;
    if (!cb?.workerLaunchOptions) throw new BotError("启动目录不可用");
    const path = realpathSync(cwd);
    const check = () => {
      if (!this.#isWorkbenchActive(ledger) || this.#disposed || this.#callbacks !== cb ||
          epoch !== this.#authorizationEpoch || !this.#effectiveDispatchableAgents(ledger).includes(kind) ||
          realpathSync(cwd) !== path || this.#isInsideBotHome(path) || !this.#isPathWithinProjectScope(path, ledger)) {
        throw new BotError("派工目录、权限或 Agent 已不可用");
      }
    };
    check();
    const rawCatalog = await cb.workerLaunchOptions(kind, path);
    check();
    this.#catalogProbedAt.set(kind, Date.now());
    this.#cachedCatalogModels.set(kind, catalogToPoolModelItems(kind, rawCatalog));
    void this.#persistCachedCatalogModels();
    return filterCatalogByDispatchPool(kind, rawCatalog, ledger.dispatchPool);
  }

  async #workerSettings(input: WorkerSettings): Promise<unknown> {
    const cb = this.#callbacks;
    if (!cb?.workerSettings) throw new BotError("电脑端服务未就绪");
    const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
    const item = ledger.items.find(i => i.id === input.itemId);
    if (!item || !item.sessionId || !item.runtimeId || !item.agentKind || isBotRuntimeId(item.sessionId) || isBotRuntimeId(item.runtimeId) ||
        !this.#canManageItem(ledger, item)) throw new BotError("目标不是已派工或已跟踪的在线会话");
    const { runtimeId, sessionId, agentKind } = item;
    const watched = item.origin === "watched";
    const meta = internal.itemMeta[item.id];
    const cwd = realpathSync(item.cwd);
    const epoch = this.#authorizationEpoch;
    const request: WorkerSettings = { itemId: item.id, ...workerSelection(input) };
    if (request.model && !isModelAllowedInDispatchPool(agentKind, request.model, ledger.dispatchPool)) {
      throw new BotError(`模型 "${request.model}" 未在当前 Bot 的可调度池中启用`);
    }
    if (input.permission != null) {
      const { settingId, value } = input.permission;
      if (!settingId || !value || typeof settingId !== "string" || typeof value !== "string") throw new BotError("请指定原生权限选项");
      request.permission = { settingId, value };
    }
    if (input.timing === "immediate") request.timing = "immediate";
    else if (input.timing != null && input.timing !== "normal") throw new BotError("变更时机无效");
    const changing = !!(request.model || request.thinking || request.permission);
    const requireCurrent = () => {
      if (this.#disposed || cb !== this.#callbacks || !this.#isWorkbenchActive(ledger) || epoch !== this.#authorizationEpoch ||
          !this.#canManageItem(ledger, item) || item.runtimeId !== runtimeId || item.sessionId !== sessionId || item.agentKind !== agentKind ||
          realpathSync(item.cwd) !== cwd || this.#isInsideBotHome(cwd) || !this.#isPathWithinProjectScope(cwd, ledger) ||
          internal.itemMeta[item.id] !== meta || this.#preparingWorkers.has(item.id)) throw new BotError("工人身份、范围或轮次已变化");
      if (changing && (meta?.neverStarted || meta?.binding?.blocked || meta?.pendingWorkerPrompt || meta?.stopped || (!watched && !meta))) {
        throw new BotError("工人未成功启动或已停止，不能运行时配置");
      }
      if (request.permission && (meta?.readOnly || ledger.items.some(i => i.sessionId === sessionId && internal.itemMeta[i.id]?.readOnly))) {
        throw new BotError("只读任务禁止更改权限");
      }
    };
    requireCurrent();
    // Fleet filtering also excludes other Bots' workers and internal sessions.
    const sessions = await cb.listSessions();
    await this.#ledgerTail;
    if (!sessions.some(s => s.runtimeId === runtimeId && s.agentKind === agentKind && s.sessionId === sessionId && s.cwd && realpathSync(s.cwd) === cwd)) {
      throw new BotError("原会话已离线或不在管辖范围内");
    }
    requireCurrent();
    const { agyBinding, ...result } = await cb.workerSettings({ runtimeId, sessionId, agentKind, cwd, watched, requireCurrent }, request);
    if (meta?.binding && (result.applied?.model || result.applied?.thinking)) {
      requireCurrent();
      // Later send_to_worker still checks a native binding. Never bless unrelated drift.
      meta.binding = { ...meta.binding, ...agyBinding, requested: { ...meta.binding.requested, ...result.applied },
        confirmed: { ...meta.binding.confirmed, ...result.applied } };
      await this.#saveInternalState(internal);
    }
    return { itemId: item.id, ...result };
  }

  // The ledger consumes the pending prompt durably before delivery. Restore it ONLY for a
  // definite pre-admission rejection, never on a missing receipt or a transport failure.
  async #sendFirstPrompt(ledger: PersistedBotLedger, internal: PersistedBotInternalState, item: BotDispatchItem,
    pending: string | PendingWorkerLaunch, target: Omit<Parameters<BotHostCallbacks["sendPrompt"]>[0], "text">) {
    const meta = internal.itemMeta[item.id]!;
    const requireCurrent = () => {
      target.requireCurrent?.();
      if (meta.stopped || internal.itemMeta[item.id] !== meta || !this.#canManageItem(ledger, item) ||
          item.runtimeId !== target.runtimeId || item.sessionId !== target.sessionId || item.agentKind !== target.agentKind) {
        throw new BotError("工人身份或范围已变化");
      }
    };
    const payload = typeof pending === "string" ? { text: pending } : { text: pending.text, launchPermissions: pending.permissions, requireCurrent };
    const sent = await this.#callbacks!.sendPrompt({ ...target, ...payload });
    if (sent !== "launch_blocked") return sent;
    await this.#queueLedgerWrite(async () => {
      if (!ledger.items.includes(item) || internal.itemMeta[item.id] !== meta || meta.stopped || meta.turnId ||
          item.runtimeId !== target.runtimeId || item.sessionId !== target.sessionId) throw new BotError(LAUNCH_BLOCKED);
      meta.pendingWorkerPrompt = pending;
      meta.neverStarted = true;
      delete meta.awaitingTurnStart;
      delete meta.claudePrompt;
      item.status = "needs_you";
      item.pendingPrompt = LAUNCH_BLOCKED;
      item.activitySummary = "等待原生启动权限确认";
      await this.#saveInternalState(internal);
      await this.#commitLedger(ledger, {});
    });
    return sent;
  }

  async #dispatchWorkerFromTool(args: WorkerSelection & {
    launchPermissions?: PermissionChoice[];
    title: string;
    prompt: string;
    repoPath?: string;
    agentKind?: AgentKind;
    worktree?: boolean;
    branch?: string;
    cwd?: string;
    readOnly?: boolean;
    attachments?: string[];
    relatedItemIds?: string[];
    dependsOn?: string[];
    relation?: TopologyRelation;
  }): Promise<unknown> {
    const cb = this.#callbacks;
    if (!cb) throw new BotError("电脑端服务未就绪");
    const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
    if (!this.#isWorkbenchActive(ledger) || this.#disposed) throw new BotError("Bot 当前已停用或不可用");
    const owner = this.#ownerTurn.getStore();
    if (owner && owner.conversation !== this.#conversation) {
      throw new BotError("派单轮次已失效");
    }

    const rawExplicitCwd = args.cwd?.trim() ? resolve(args.cwd.trim()) : null;
    let repoPath: string;
    if (args.repoPath?.trim() || !rawExplicitCwd) {
      const resolvedRepo = await this.#resolveProjectRepoInput(args.repoPath, ledger);
      if (!resolvedRepo.ok) return { ok: false, error: resolvedRepo.error };
      repoPath = resolvedRepo.repoPath;
    } else {
      if (!this.#isPathWithinProjectScope(rawExplicitCwd, ledger)) {
        return { ok: false, error: `目录 "${rawExplicitCwd}" 不在当前项目 Bot 的管辖范围内` };
      }
      const cwdOk = await stat(rawExplicitCwd).then((s) => s.isDirectory(), () => false);
      if (!cwdOk) return { ok: false, error: `目录不存在: ${rawExplicitCwd}` };
      repoPath = (await this.#normalizeRepoDirectory(rawExplicitCwd)) ?? rawExplicitCwd;
    }
    await this.#ledgerTail;
    this.#requireProjectScope(ledger, repoPath, rawExplicitCwd);

    let dispatchable = this.#effectiveDispatchableAgents(ledger);
    let configuration = workerSelection(args);
    const readOnly = args.readOnly === true;
    const defaultWorker = ledger.dispatchPool?.defaultWorker;

    let quotasByKind: Map<SubscriptionQuotaAgentKind, EvaluatedAgentQuota>;
    let agentKind: AgentKind | null;
    if (args.agentKind === undefined) {
      quotasByKind = await this.#getDispatchableQuotaMap(dispatchable);
      if (!this.#isWorkbenchActive(ledger) || this.#disposed || this.#callbacks !== cb || (owner && owner.conversation !== this.#conversation)) {
        throw new BotError("派单轮次已失效");
      }
      dispatchable = this.#effectiveDispatchableAgents(ledger);
      const fallbackDefaultModel = configuration?.model ?? defaultWorker?.model ?? undefined;
      const canUseConfiguredDefault =
        Boolean(defaultWorker) &&
        dispatchable.includes(defaultWorker!.agentKind) &&
        (!readOnly || isCodexKind(defaultWorker!.agentKind) || !dispatchable.some(isCodexKind)) &&
        !isAgentExhaustedForDispatch(defaultWorker!.agentKind, fallbackDefaultModel, quotasByKind) &&
        !this.#quotaCooldown.check(defaultWorker!.agentKind, fallbackDefaultModel);

      if (canUseConfiguredDefault) {
        agentKind = defaultWorker!.agentKind;
        if (defaultWorker!.model || defaultWorker!.thinking) {
          const nextModel =
            configuration?.model ??
            (defaultWorker!.model && isModelAllowedInDispatchPool(agentKind, defaultWorker!.model, ledger.dispatchPool)
              ? defaultWorker!.model
              : undefined);
          const nextThinking = configuration?.thinking ?? defaultWorker!.thinking ?? undefined;
          configuration = workerSelection({
            ...(nextModel !== undefined ? { model: nextModel } : {}),
            ...(nextThinking !== undefined ? { thinking: nextThinking } : {}),
          });
        }
      } else {
        const nonExhausted = dispatchable.filter(
          (k) =>
            !isAgentExhaustedForDispatch(k, configuration?.model, quotasByKind) &&
            !this.#quotaCooldown.check(k, configuration?.model),
        );
        const candidateBase = nonExhausted.length > 0 ? nonExhausted : dispatchable;
        const preferredPool =
          readOnly && candidateBase.some(isCodexKind)
            ? candidateBase.filter(isCodexKind)
            : candidateBase;
        agentKind = selectWorkerAgentWithQuota(
          undefined,
          preferredPool,
          PREFERRED_WORKER_AGENTS,
          quotasByKind,
          configuration?.model,
        );
      }
    } else {
      quotasByKind = new Map();
      agentKind = this.#selectWorkerAgent(args.agentKind, dispatchable);
    }
    if (!agentKind) {
      return {
        ok: false,
        error: args.agentKind
          ? `指定 Agent ${args.agentKind} 当前不可用或未在可调度池启用；可用：${dispatchable.join("、") || "无"}`
          : "当前 Bot 可调度池中没有可用的编码 Agent",
      };
    }

    const allowedModelsForAgent = getAllowedModelsForAgent(agentKind, ledger.dispatchPool);
    if (allowedModelsForAgent !== undefined) {
      if (allowedModelsForAgent.length === 0) {
        return { ok: false, error: `Agent ${agentKind} 当前未在可调度池中开放任何模型` };
      }
      if (configuration?.model && !isModelAllowedInDispatchPool(agentKind, configuration.model, ledger.dispatchPool)) {
        return {
          ok: false,
          error: `模型 "${configuration.model}" 未在当前 Bot 的可调度池中启用；${agentKind} 允许的模型：${allowedModelsForAgent.join("、")}`,
        };
      }
      if (!configuration?.model) {
        if (cb.workerLaunchOptions) {
          const probePath = realpathSync(rawExplicitCwd ?? repoPath);
          const filteredCatalog = await this.#workerCatalog(ledger, agentKind, probePath);
          if (filteredCatalog.models.length === 0) {
            return { ok: false, error: `Agent ${agentKind} 的可调度模型白名单未匹配到任何当前可用模型` };
          }
          if (filteredCatalog.defaults.model) {
            configuration = workerSelection({ ...configuration, model: filteredCatalog.defaults.model });
          }
        } else {
          configuration = workerSelection({ ...configuration, model: allowedModelsForAgent[0] });
        }
      }
    }

    const cooldownBlock = this.#quotaCooldown.check(agentKind, configuration?.model);
    if (cooldownBlock) {
      return { ok: false, ...cooldownBlock };
    }

    let parsedPermissions: Record<string, string> | undefined;
    if (args.launchPermissions?.length) {
      const permissions: Record<string, string> = {};
      for (const { settingId, value } of args.launchPermissions) {
        if (typeof settingId !== "string" || !settingId || settingId in permissions || typeof value !== "string" || !value) throw new BotError("启动权限重复或无效");
        permissions[settingId] = value;
      }
      const allowsReadOnlyLaunch =
        (isCodexKind(agentKind) && Object.keys(permissions).length === 1 && permissions.sandbox === "readOnly") ||
        (agentKind === "claude" && Object.keys(permissions).length === 1 && permissions.mode === "plan") ||
        (agentKind === "agy" && Object.keys(permissions).length === 1 && AGY_APPROVAL_SETTING in permissions);
      if (readOnly && !allowsReadOnlyLaunch) {
        throw new BotError("不得覆盖只读派工保护（readOnly=true 时请省略 launchPermissions 或传空数组 []，勿传可写权限模式）");
      }
      parsedPermissions = permissions;
    }

    // Pre-worktree quota check: fail fast before spawning catalog daemons or creating orphan Git worktrees.
    const targetQuotaKind = subscriptionQuotaKindForAgent(agentKind);
    if (targetQuotaKind && !quotasByKind.has(targetQuotaKind)) {
      const targetEntry = await this.#getAgentQuota(targetQuotaKind);
      if (targetEntry) quotasByKind.set(targetQuotaKind, targetEntry);
      if (!this.#isWorkbenchActive(ledger) || this.#disposed || this.#callbacks !== cb || (owner && owner.conversation !== this.#conversation)) {
        throw new BotError("派单轮次已失效");
      }
      dispatchable = this.#effectiveDispatchableAgents(ledger);
      if (!dispatchable.includes(agentKind)) {
        return { ok: false, error: `指定 Agent ${agentKind} 当前不可用；可用：${dispatchable.join("、")}` };
      }
    }

    let autoSwitchedAccount:
      | {
          fromAccountId?: string;
          fromAccountLabel?: string;
          toAccountId: string;
          toAccountLabel: string;
          notice: string;
        }
      | undefined;

    const tryPreDispatchAutoSwitch = async (effectiveModel?: string | null): Promise<boolean> => {
      if (!cb.autoSwitchSubscriptionBeforeDispatch || !targetQuotaKind) return false;
      const autoOutcome = await cb
        .autoSwitchSubscriptionBeforeDispatch({
          agentKind,
          ...(effectiveModel !== undefined ? { requestedModel: effectiveModel } : {}),
          currentEvaluation: quotasByKind.get(targetQuotaKind) ?? null,
        })
        .catch(() => null);
      if (!autoOutcome || !autoOutcome.switched) return false;
      this.#quotaCache.invalidate(targetQuotaKind);
      this.#quotaCooldown.clearAgent(agentKind);
      if (agentKind === "codex") this.#quotaCooldown.clearAgent("codexDesktop");
      if (agentKind === "codexDesktop") this.#quotaCooldown.clearAgent("codex");
      const refreshedEntry = await this.#getAgentQuota(targetQuotaKind);
      if (refreshedEntry) quotasByKind.set(targetQuotaKind, refreshedEntry);
      autoSwitchedAccount = {
        ...(autoOutcome.fromAccountId ? { fromAccountId: autoOutcome.fromAccountId } : {}),
        ...(autoOutcome.fromAccountLabel ? { fromAccountLabel: autoOutcome.fromAccountLabel } : {}),
        toAccountId: autoOutcome.toAccountId,
        toAccountLabel: autoOutcome.toAccountLabel,
        notice: autoOutcome.notice,
      };
      return true;
    };

    let quotaDecision = evaluateDispatchQuotaDecision({
      targetAgentKind: agentKind,
      ...(configuration?.model !== undefined ? { requestedModel: configuration.model } : {}),
      dispatchableAgents: dispatchable,
      quotasByKind,
    });
    if (quotaDecision.action === "block") {
      const fullQuotas = await this.#getDispatchableQuotaMap(dispatchable);
      for (const [k, v] of fullQuotas) quotasByKind.set(k, v);
      quotaDecision = evaluateDispatchQuotaDecision({
        targetAgentKind: agentKind,
        ...(configuration?.model !== undefined ? { requestedModel: configuration.model } : {}),
        dispatchableAgents: dispatchable,
        quotasByKind,
      });
      if (quotaDecision.action === "block" && (await tryPreDispatchAutoSwitch(configuration?.model))) {
        quotaDecision = evaluateDispatchQuotaDecision({
          targetAgentKind: agentKind,
          ...(configuration?.model !== undefined ? { requestedModel: configuration.model } : {}),
          dispatchableAgents: dispatchable,
          quotasByKind,
        });
      }
      if (quotaDecision.action === "block") {
        this.#quotaCooldown.record(agentKind, configuration?.model, {
          error: quotaDecision.error,
          quota: quotaDecision.quota,
          ...(quotaDecision.matchedPool ? { matchedPool: quotaDecision.matchedPool } : {}),
          availableAlternatives: quotaDecision.availableAlternatives,
          resetsAt: quotaDecision.matchedPool?.resetsAt ?? quotaDecision.quota.resetsAt ?? null,
        });
        return {
          ok: false,
          code: quotaDecision.code,
          error: quotaDecision.error,
          quota: quotaDecision.quota,
          ...(quotaDecision.matchedPool ? { matchedPool: quotaDecision.matchedPool } : {}),
          availableAlternatives: quotaDecision.availableAlternatives,
        };
      }
    }

    let launch: { permissions: Record<string, string>; binding: string } | undefined;
    if (parsedPermissions) {
      const path = realpathSync(rawExplicitCwd ?? repoPath);
      const catalog = await this.#workerCatalog(ledger, agentKind, path);
      validateSessionConfiguration(catalog, { permissions: parsedPermissions });
      launch = { permissions: parsedPermissions, binding: catalog.binding };
      if (agentKind === "agy" && !configuration?.model && typeof catalog.defaults.model === "string" && catalog.defaults.model.trim()) {
        quotaDecision = evaluateDispatchQuotaDecision({
          targetAgentKind: agentKind,
          confirmedDefaultModel: catalog.defaults.model,
          dispatchableAgents: dispatchable,
          quotasByKind,
        });
        if (quotaDecision.action === "block") {
          const fullQuotas = await this.#getDispatchableQuotaMap(dispatchable);
          for (const [k, v] of fullQuotas) quotasByKind.set(k, v);
          quotaDecision = evaluateDispatchQuotaDecision({
            targetAgentKind: agentKind,
            confirmedDefaultModel: catalog.defaults.model,
            dispatchableAgents: dispatchable,
            quotasByKind,
          });
          if (quotaDecision.action === "block" && (await tryPreDispatchAutoSwitch(catalog.defaults.model))) {
            quotaDecision = evaluateDispatchQuotaDecision({
              targetAgentKind: agentKind,
              confirmedDefaultModel: catalog.defaults.model,
              dispatchableAgents: dispatchable,
              quotasByKind,
            });
          }
          if (quotaDecision.action === "block") {
            this.#quotaCooldown.record(agentKind, catalog.defaults.model, {
              error: quotaDecision.error,
              quota: quotaDecision.quota,
              ...(quotaDecision.matchedPool ? { matchedPool: quotaDecision.matchedPool } : {}),
              availableAlternatives: quotaDecision.availableAlternatives,
              resetsAt: quotaDecision.matchedPool?.resetsAt ?? quotaDecision.quota.resetsAt ?? null,
            });
            return {
              ok: false,
              code: quotaDecision.code,
              error: quotaDecision.error,
              quota: quotaDecision.quota,
              ...(quotaDecision.matchedPool ? { matchedPool: quotaDecision.matchedPool } : {}),
              availableAlternatives: quotaDecision.availableAlternatives,
            };
          }
        }
      }
    }

    const isGitRepo = existsSync(join(repoPath, ".git"));
    // If the model passes the main repo path into `cwd` alongside `branch` or `worktree: true`,
    // honor the explicit worktree/branch intent instead of silently dropping branch isolation.
    const wantsWorktreeFromMainRepo =
      Boolean(rawExplicitCwd) &&
      this.#canonicalPrimaryPath(rawExplicitCwd!) === this.#canonicalPrimaryPath(repoPath) &&
      (args.worktree === true || Boolean(args.branch?.trim()));
    const explicitCwd = wantsWorktreeFromMainRepo ? null : rawExplicitCwd;
    const useWorktree = !explicitCwd && isGitRepo && (args.worktree ?? !readOnly);
    const itemId = `item-${randomUUID().slice(0, 8)}`;
    const branch = useWorktree
      ? (args.branch?.trim() && args.branch.trim() !== "main" ? sanitizeBranchName(args.branch) : `orbis-${itemId}`)
      : null;

    const promptBody =
      args.attachments && args.attachments.length > 0
        ? `${args.prompt}\n\n[参考文件绝对路径：${args.attachments.join(", ")}]`
        : args.prompt;
    const title = (args.title.trim() || args.prompt.slice(0, 40) || basename(repoPath)).slice(0, 256);

    const relatedItemIds = Array.isArray(args.relatedItemIds)
      ? [...new Set(args.relatedItemIds.map((id) => (typeof id === "string" ? id.trim() : "")).filter((id) => id.length > 0 && id !== itemId))].slice(0, 8)
      : [];
    const relation = args.relation === "review" || args.relation === "followup" || args.relation === "compare"
      ? args.relation
      : undefined;
    const explicitDependsOn = Array.isArray(args.dependsOn)
      ? [...new Set(args.dependsOn.map((id) => (typeof id === "string" ? id.trim() : "")).filter((id) => id.length > 0 && id !== itemId))].slice(0, 8)
      : [];
    const inferredFollowupDeps =
      explicitDependsOn.length === 0 && relation === "followup"
        ? relatedItemIds.filter((depId) => {
            const dep = ledger.items.find((i) => i.id === depId);
            return Boolean(dep && (dep.status === "running" || dep.status === "needs_you"));
          })
        : [];
    const dependsOn = explicitDependsOn.length > 0 ? explicitDependsOn : inferredFollowupDeps;

    if (dependsOn.length > 0) {
      for (const depId of dependsOn) {
        const depItem = ledger.items.find((i) => i.id === depId && this.#canManageItem(ledger, i));
        const settledDep = (ledger.settledRecords ?? []).find((r) => r.id === depId);
        if (!depItem && !settledDep) {
          return { ok: false, error: `前置依赖任务不存在或不在当前管辖范围内: ${depId}` };
        }
        if (depItem?.status === "failed") {
          return { ok: false, error: `前置依赖任务 ${depId} 已失败，未派发下游任务` };
        }
      }
    }

    const pendingDeps = dependsOn.filter((depId) => {
      const dep = ledger.items.find((i) => i.id === depId);
      return Boolean(dep && dep.status !== "completed");
    });
    const mergedRelatedIds = [...new Set([...relatedItemIds, ...dependsOn])].slice(0, 8);

    if (pendingDeps.length > 0) {
      const activeItemCount = ledger.items.filter((i) => !this.#isItemWorkbenchTerminal(i)).length;
      if (activeItemCount + this.#launchSlots >= MAX_ITEMS) {
        throw new BotError("同时进行中的任务已达上限，请先等待部分任务结束");
      }
      const now = Date.now();
      const callerOrchestrator = this.#externalCaller.getStore() === "gemini_mcp" ? "gemini_mcp" as const : undefined;
      const queuedItem: BotDispatchItem = {
        id: itemId,
        title,
        repoPath,
        cwd: explicitCwd ?? repoPath,
        branch,
        agentKind,
        sessionId: null,
        runtimeId: null,
        status: "running",
        summary: null,
        pendingPrompt: null,
        createdAt: now,
        updatedAt: now,
        origin: "dispatched",
        ...(callerOrchestrator ? { orchestrator: callerOrchestrator } : {}),
        round: 1,
        activitySummary: `等待前置任务 ${pendingDeps.join("、")} 完工后自动接力`,
      };
      recordActivity(queuedItem, `排队等待 ${pendingDeps.join("、")}`);
      await this.#queueLedgerWrite(async () => {
        if (ledger.items.some((i) => i.id === queuedItem.id)) throw new BotError("任务已登记");
        const { kept } = this.#trimLedgerItems(ledger, [queuedItem, ...ledger.items]);
        internal.itemMeta[queuedItem.id] = {
          ...(this.#externalCaller.getStore() === "gemini_mcp" ? { orchestrator: "gemini_mcp" as const } : {}),
          workerToken: randomBytes(12).toString("hex"),
          taskPrompt: promptBody.slice(0, MAX_WORKER_PROMPT_CHARS),
          ...(readOnly ? { readOnly: true } : {}),
          ...(mergedRelatedIds.length > 0 ? { relatedItemIds: mergedRelatedIds } : {}),
          dependsOn,
          queuedDependsOn: pendingDeps,
          queuedLaunch: {
            repoPath,
            branch,
            explicitCwd,
            agentKind,
            ...(readOnly ? { readOnly: true } : {}),
            ...(mergedRelatedIds.length > 0 ? { relatedItemIds: mergedRelatedIds } : {}),
            dependsOn,
            ...(relation ? { relation } : {}),
            ...(configuration ? { configuration } : {}),
            ...(launch ? { launch } : {}),
            prompt: promptBody,
          },
          ...(relation ? { relation } : {}),
        };
        await this.#saveInternalState(internal);
        await this.#commitLedger(ledger, {}, () => kept);
      });
      const epochCount = this.#recordOwnerEpochDispatch();
      const activeWorkersCount = ledger.items.filter((i) => !this.#isItemWorkbenchTerminal(i)).length;
      const softBudgetReminder = buildSoftBudgetReminder({
        activeWorkersCount,
        sessionDispatchesSinceOwnerTurn: epochCount,
      });
      this.#notify(await this.read());
      return {
        ok: true,
        status: "queued",
        queuedFor: pendingDeps,
        itemId: queuedItem.id,
        message: queuedItem.activitySummary,
        agentKind: queuedItem.agentKind,
        cwd: queuedItem.cwd,
        branch: queuedItem.branch,
        runtimeId: null,
        sessionId: null,
        ...(softBudgetReminder ? { softBudgetReminder } : {}),
      };
    }

    const item = await this.#launchWorkerItem(ledger, internal, {
      id: itemId,
      ...(this.#externalCaller.getStore() === "gemini_mcp" ? { orchestrator: "gemini_mcp" as const } : {}),
      ...(owner ? { conversation: owner.conversation } : {}),
      title,
      repoPath,
      branch,
      explicitCwd,
      agentKind,
      readOnly,
      ...(mergedRelatedIds.length > 0 ? { relatedItemIds: mergedRelatedIds } : {}),
      ...(dependsOn.length > 0 ? { dependsOn } : {}),
      ...(relation ? { relation } : {}),
      ...(launch ? { launch } : {}),
      ...(configuration ? { configuration } : {}),
      prompt: promptBody,
    });
    const epochCount = this.#recordOwnerEpochDispatch();
    const activeWorkersCount = ledger.items.filter((i) => !this.#isItemWorkbenchTerminal(i)).length;
    const softBudgetReminder = buildSoftBudgetReminder({
      activeWorkersCount,
      sessionDispatchesSinceOwnerTurn: epochCount,
    });
    this.#notify(await this.read());
    const blocked = internal.itemMeta[item.id]?.binding?.blocked ?? (internal.itemMeta[item.id]?.pendingWorkerPrompt ? LAUNCH_BLOCKED : undefined);
    return {
      ok: !blocked,
      ...(blocked ? { error: blocked, retry: "retry_worker_configuration" } : {}),
      status: item.status,
      ...(launch ? { launchPermissions: launch.permissions } : {}),
      ...(configuration ? { requested: configuration, confirmed: internal.itemMeta[item.id]?.binding?.confirmed } : {}),
      ...(quotaDecision.action === "allow" && quotaDecision.quotaWarning ? { quotaWarning: quotaDecision.quotaWarning } : {}),
      ...(autoSwitchedAccount ? { autoSwitchedAccount } : {}),
      ...(softBudgetReminder ? { softBudgetReminder } : {}),
      itemId: item.id,
      ...(item.activitySummary ? { message: item.activitySummary } : {}),
      agentKind: item.agentKind,
      cwd: item.cwd,
      branch: item.branch,
      runtimeId: item.runtimeId,
      sessionId: item.sessionId,
    };
  }

  async #retryWorkerConfiguration(args: WorkerSelection & { itemId: string; agentKind?: AgentKind }): Promise<unknown> {
    const cb = this.#callbacks;
    if (!cb) throw new BotError("电脑端服务未就绪");
    const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
    const owner = this.#ownerTurn.getStore();
    if (owner && owner.conversation !== this.#conversation) {
      return { ok: false, error: "当前轮次已变化，请按最新状态重试" };
    }
    // A pending card close may be cancelling the unsent prompt in this ledger write.
    await this.#ledgerTail;
    const item = ledger.items.find(i => i.id === args.itemId);
    const meta = internal.itemMeta[args.itemId];
    if (!item || item.origin === "watched" || !meta || this.#preparingWorkers.has(item.id) || !this.#canManageItem(ledger, item)) {
      return { ok: false, error: `未找到可恢复配置的任务: ${args.itemId}` };
    }
    // Zero-duplicate-execution invariant (ADR-0114): only recover tasks whose
    // initial prompt has provably never been dispatched to any worker turn.
    const pending = meta.pendingWorkerPrompt;
    if (!pending || !hasUnsentFirstPrompt(meta)) {
      return {
        ok: false,
        error: "原任务首句已发出或已开始执行，为避免重复执行未重建会话；请用 read_session 核对原会话状态后再决定是否续派。",
      };
    }
    const launchPermissions = typeof pending === "string" ? undefined : pending.permissions;
    const epoch = this.#authorizationEpoch;
    const targetAgentKind = args.agentKind ?? item.agentKind;
    const available = this.#effectiveDispatchableAgents(ledger);
    if (!available.includes(targetAgentKind)) {
      return { ok: false, error: `指定 Agent ${targetAgentKind} 当前不可用或未在可调度池启用；可用：${available.join("、") || "无"}` };
    }
    const prior = meta.binding;
    const patch = workerSelection(args);
    const requested: WorkerSelection = {
      ...(targetAgentKind === item.agentKind ? prior?.requested : undefined),
      ...patch,
    };
    let requestedConfig = workerSelection(requested);
    const allowedModelsForAgent = getAllowedModelsForAgent(targetAgentKind, ledger.dispatchPool);
    if (allowedModelsForAgent !== undefined) {
      if (allowedModelsForAgent.length === 0) {
        return { ok: false, error: `Agent ${targetAgentKind} 当前未在可调度池中开放任何模型` };
      }
      if (requestedConfig?.model && !isModelAllowedInDispatchPool(targetAgentKind, requestedConfig.model, ledger.dispatchPool)) {
        return {
          ok: false,
          error: `模型 "${requestedConfig.model}" 未在当前 Bot 的可调度池中启用；${targetAgentKind} 允许的模型：${allowedModelsForAgent.join("、")}`,
        };
      }
      if (!requestedConfig?.model) {
        if (cb.workerLaunchOptions && existsSync(item.cwd)) {
          const filteredCatalog = await this.#workerCatalog(ledger, targetAgentKind, realpathSync(item.cwd));
          if (filteredCatalog.models.length === 0) {
            return { ok: false, error: `Agent ${targetAgentKind} 的可调度模型白名单未匹配到任何当前可用模型` };
          }
          if (filteredCatalog.defaults.model) {
            requestedConfig = workerSelection({ ...requestedConfig, model: filteredCatalog.defaults.model });
          }
        } else {
          requestedConfig = workerSelection({ ...requestedConfig, model: allowedModelsForAgent[0] });
        }
      }
    }
    const current = () =>
      (!owner || owner.conversation === this.#conversation) &&
      this.#isWorkbenchActive(ledger) && !this.#disposed && this.#callbacks === cb &&
      ledger.items.includes(item) && internal.itemMeta[item.id] === meta && this.#canManageItem(ledger, item) &&
      epoch === this.#authorizationEpoch && !meta.stopped && !meta.turnId && !meta.previousTurns?.length;

    this.#preparingWorkers.add(item.id);
    try {
      if (!current()) throw new BotError("任务状态或范围已变化，不能恢复");
      let launchBinding: string | undefined;
      if (launchPermissions) {
        const catalog = await this.#workerCatalog(ledger, targetAgentKind, item.cwd);
        validateSessionConfiguration(catalog, { permissions: launchPermissions });
        launchBinding = catalog.binding;
      }
      const { effectiveConfig, savedCodexPermissionIds, checkPermission } = await this.#buildWorkerLaunchConfig(
        ledger, targetAgentKind, item.repoPath, item.cwd, requestedConfig, Boolean(meta.readOnly), launchPermissions,
      );
      const requireCurrent = () => {
        checkPermission?.();
        if (!current()) throw new BotError("任务状态或范围已变化，未发送首句");
      };
      requireCurrent();
      this.#unhideWorkbenchItem(ledger, item.id);

      // 1) Fast path: reconfigure alive idle empty session in place.
      const canReconfigureInPlace =
        targetAgentKind === item.agentKind &&
        Boolean(item.runtimeId && item.sessionId && cb.prepareWorker && prior) &&
        cb.runtimeStatus(item.runtimeId, item.sessionId) === "idle";
      if (canReconfigureInPlace) {
        const { runtimeId, sessionId } = item;
        let prepared: WorkerBinding | null = null;
        try {
          prepared = await cb.prepareWorker!({
            runtimeId: runtimeId!,
            sessionId: sessionId!,
            expectedCwd: item.cwd,
            binding: prior!,
            requested,
          });
        } catch {
          prepared = null;
        }
        if (prepared) {
          const binding = prepared;
          const result = await this.#queueLedgerWrite(async () => {
            requireCurrent();
            if (meta.pendingWorkerPrompt !== pending || item.runtimeId !== runtimeId || item.sessionId !== sessionId) {
              throw new BotError("任务状态或范围已变化，不能接续");
            }
            meta.binding = binding;
            if (binding.blocked) {
              item.status = "needs_you";
              item.pendingPrompt = binding.blocked.slice(0, 1024);
              await this.#saveInternalState(internal);
              await this.#commitLedger(ledger, {});
              return { ok: false as const, error: binding.blocked, itemId: item.id, retry: "retry_worker_configuration" as const };
            }
            delete meta.pendingWorkerPrompt;
            delete meta.neverStarted;
            meta.awaitingTurnStart = true;
            item.status = "running";
            item.pendingPrompt = null;
            item.activitySummary = "已确认原生配置";
            await this.#saveInternalState(internal);
            await this.#commitLedger(ledger, {});
            requireCurrent();
            return {
              ok: true as const,
              delivery: this.#sendFirstPrompt(ledger, internal, item, pending, {
                requireCurrent, runtimeId: runtimeId!, sessionId: sessionId!, expectedCwd: item.cwd, agentKind: item.agentKind, binding,
              }),
            };
          });
          if (!("delivery" in result)) return result;
          const sent = await result.delivery.catch(() => false);
          if (sent === "launch_blocked") return { ok: false, error: LAUNCH_BLOCKED, itemId: item.id, retry: "retry_worker_configuration" };
          if (!sent) {
            item.status = "failed";
            item.summary = "未确认首句送达，请核对原会话";
            await this.#saveLedger(ledger);
            return { ok: false, error: item.summary, itemId: item.id };
          }
          return { ok: true, itemId: item.id, recreated: false, agentKind: item.agentKind, runtimeId: item.runtimeId, sessionId: item.sessionId, requested, confirmed: binding.confirmed };
        }
      }

      // 2) Autonomous recreate path: retire dead/offline/expired empty session and
      //    recreate a fresh session in place on the same itemId, cwd (worktree), and branch.
      requireCurrent();
      this.#requireProjectScope(ledger, item.repoPath, item.cwd);
      if (launchPermissions && item.runtimeId && !["idle", "offline"].includes(cb.runtimeStatus(item.runtimeId, item.sessionId))) {
        throw new BotError("原会话并非空闲，未关闭或重建");
      }
      if (item.runtimeId || item.sessionId) {
        const closed = await cb.closeRuntime?.({
          runtimeId: item.runtimeId ?? "",
          agentKind: item.agentKind,
          sessionId: item.sessionId,
          archive: false,
          freshWorkerOnly: true,
        }).catch(() => false);
        if (launchPermissions && !closed && item.runtimeId && cb.runtimeStatus(item.runtimeId, item.sessionId) !== "offline") {
          throw new BotError("未能确认原空会话已关闭，未重建");
        }
        this.#retireDispatchedItems(internal, [item]);
      }

      requireCurrent();
      const promptCommandId = targetAgentKind === "claude" ? `bot:${randomBytes(16).toString("hex")}` : undefined;
      let activated: Awaited<ReturnType<BotHostCallbacks["activateSession"]>>;
      try {
        activated = await cb.activateSession({
          ...(promptCommandId ? { promptCommandId } : {}),
          target: { type: "new", agentKind: targetAgentKind, cwd: item.cwd },
          purpose: "worker",
          requireCurrent,
          ...(launchPermissions && launchBinding ? { launchPermissions, launchBinding } : {}),
          ...(effectiveConfig ? { configuration: effectiveConfig } : {}),
          ...(savedCodexPermissionIds.length ? { savedCodexPermissionIds } : {}),
        });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        await this.#queueLedgerWrite(async () => {
          if (!ledger.items.includes(item) || internal.itemMeta[item.id] !== meta) return;
          item.runtimeId = null;
          item.sessionId = null;
          item.status = "needs_you";
          item.pendingPrompt = errMsg.slice(0, 1024);
          item.activitySummary = "配置待确认，等待重试";
          meta.neverStarted = true;
          await this.#saveInternalState(internal);
          await this.#commitLedger(ledger, {});
        });
        return { ok: false, error: errMsg, itemId: item.id, recreated: false, retry: "retry_worker_configuration" };
      }

      const { runtimeId: newRuntimeId, sessionId: newSessionId, agentKind: newAgentKind } = activated;
      if (!newRuntimeId || !newSessionId || newAgentKind !== targetAgentKind || isBotRuntimeId(newRuntimeId) || isBotRuntimeId(newSessionId) ||
          ledger.items.some(i => i.runtimeId === newRuntimeId || (i.agentKind === newAgentKind && i.sessionId === newSessionId))) {
        throw new BotError("重建工人会话未返回独立且匹配的身份，未发送首句");
      }
      if (requestedConfig && !activated.binding) {
        await cb.closeRuntime?.({ runtimeId: newRuntimeId, agentKind: newAgentKind, sessionId: newSessionId, archive: false, freshWorkerOnly: true }).catch(() => false);
        return { ok: false, error: "工人未确认指定模型或思考档，首句未发送", itemId: item.id, retry: "retry_worker_configuration" };
      }

      const newBinding = activated.binding;
      const result = await this.#queueLedgerWrite(async () => {
        requireCurrent();
        if (meta.pendingWorkerPrompt !== pending) throw new BotError("任务状态已变化，未发送首句");
        item.agentKind = newAgentKind;
        item.runtimeId = newRuntimeId;
        item.sessionId = newSessionId;
        if (newBinding) meta.binding = newBinding;
        else delete meta.binding;

        if (newBinding?.blocked) {
          item.status = "needs_you";
          item.pendingPrompt = newBinding.blocked.slice(0, 1024);
          item.activitySummary = "等待原生配置确认，未发送首句";
          meta.neverStarted = true;
          await this.#saveInternalState(internal);
          await this.#commitLedger(ledger, {});
          return { ok: false as const, error: newBinding.blocked, itemId: item.id, recreated: true, retry: "retry_worker_configuration" as const };
        }

        delete meta.pendingWorkerPrompt;
        delete meta.neverStarted;
        meta.awaitingTurnStart = true;
        if (promptCommandId) meta.claudePrompt = { commandId: promptCommandId, localWait: Boolean(activated.localWait) };
        item.status = activated.localWait && newAgentKind === "claude" ? "needs_you" : "running";
        item.pendingPrompt = activated.localWait && newAgentKind === "claude" ? CLAUDE_LOCAL_WAIT : null;
        item.activitySummary = "已重建会话并确认原生配置";
        recordActivity(item, "已自动重建并恢复执行");
        await this.#saveInternalState(internal);
        await this.#commitLedger(ledger, {});
        requireCurrent();
        return {
          ok: true as const,
          delivery: this.#sendFirstPrompt(ledger, internal, item, pending, {
            requireCurrent,
            runtimeId: newRuntimeId,
            sessionId: newSessionId,
            expectedCwd: item.cwd,
            agentKind: newAgentKind,
            ...(newBinding ? { binding: newBinding } : {}),
            ...(promptCommandId ? { promptCommandId } : {}),
          }),
        };
      });

      if (!("delivery" in result)) return result;
      const sent = await result.delivery.catch(() => false);
      if (sent === "launch_blocked") return { ok: false, error: LAUNCH_BLOCKED, itemId: item.id, retry: "retry_worker_configuration" };
      if (!sent) {
        item.status = "failed";
        item.summary = "已重建会话但未确认首句送达，请核对会话";
        await this.#saveLedger(ledger);
        return { ok: false, error: item.summary, itemId: item.id, recreated: true };
      }
      return {
        ok: true,
        itemId: item.id,
        recreated: true,
        agentKind: item.agentKind,
        runtimeId: item.runtimeId,
        sessionId: item.sessionId,
        requested,
        ...(newBinding ? { confirmed: newBinding.confirmed } : {}),
      };
    } finally {
      this.#preparingWorkers.delete(item.id);
      this.#notify(await this.read());
    }
  }

  async #sendToWorkerFromTool(args: { itemId: string; message: string; attachments?: string[] }): Promise<unknown> {
    const cb = this.#callbacks;
    if (!cb) throw new BotError("电脑端服务未就绪");
    const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
    const item = ledger.items.find((i) => i.id === args.itemId || i.runtimeId === args.itemId);
    if (!item || !(await this.#canContactItem(ledger, item))) {
      return { ok: false, error: `未找到可管理的工作台任务: ${args.itemId}` };
    }
    const meta = internal.itemMeta[item.id];
    if (meta?.queuedDependsOn?.length && !item.sessionId) {
      return { ok: false, error: `该任务正在排队等待前置依赖（${meta.queuedDependsOn.join("、")}）完成后自动接力，尚未启动会话` };
    }
    if (meta?.stopped && meta.neverStarted) return { ok: false, error: "原首句已撤回，请重新派单" };
    if (meta?.pendingWorkerPrompt || meta?.neverStarted || meta?.binding?.blocked || this.#preparingWorkers.has(item.id)) {
      return { ok: false, error: "该任务首句尚未发出且配置待确认，请调用 retry_worker_configuration 恢复执行" };
    }
    if (meta?.approval) {
      return { ok: false, error: "该任务有待处理权限请求，请先用 resolve_approval 处理" };
    }
    if (item.origin !== "watched") {
      const dispatchable = this.#effectiveDispatchableAgents(ledger);
      if (!dispatchable.includes(item.agentKind)) {
        return {
          ok: false,
          error: `任务 ${item.id} 所属 Agent ${item.agentKind} 已移出当前 Bot 可调度池，无法继续续派；可用：${dispatchable.join("、") || "无"}`,
        };
      }
      const allowedModels = getAllowedModelsForAgent(item.agentKind, ledger.dispatchPool);
      const boundModel = meta?.binding?.confirmed?.model ?? meta?.binding?.requested?.model;
      if (
        allowedModels !== undefined &&
        (allowedModels.length === 0 ||
          (boundModel !== undefined && !isModelAllowedInDispatchPool(item.agentKind, boundModel, ledger.dispatchPool)))
      ) {
        return {
          ok: false,
          error: `任务 ${item.id} 使用的模型${boundModel ? ` "${boundModel}"` : ""} 当前未在可调度池启用，无法继续续派`,
        };
      }
    }

    const wasTerminal = item.status === "completed" || item.status === "failed";
    const body =
      args.attachments && args.attachments.length > 0
        ? `${args.message}\n\n[参考文件绝对路径：${args.attachments.join(", ")}]`
        : args.message;
    const promptCommandId = item.agentKind === "claude" && item.origin !== "watched" ? `bot:${randomBytes(16).toString("hex")}` : undefined;
    let localWait = item.agentKind === "claude" && item.status === "needs_you" && !item.pendingAction;
    let runtimeId = item.runtimeId;
    let sessionId = item.sessionId;
    const previousPrompt = meta?.claudePrompt;
    let delivered = false;
    let rebuiltSession = false;
    const hadPriorExecution = Boolean(
      meta?.turnId || meta?.previousTurns?.length || meta?.lastTurnOutput || (item.summary && !meta?.stopped),
    );
    const canRebuildContinuity = (errMsg?: string) =>
      item.origin !== "watched" &&
      hadPriorExecution &&
      existsSync(item.cwd) &&
      (!errMsg || !/(权限|管辖范围|配置|binding|model|thinking)/i.test(errMsg));

    try {
      const nextOrchestrator = this.#externalCaller.getStore() === "gemini_mcp" ? "gemini_mcp" : "bot";
      item.orchestrator = nextOrchestrator;
      if (meta) {
        meta.orchestrator = nextOrchestrator;
      }
      if (meta && (promptCommandId || this.#externalCaller.getStore() === "gemini_mcp")) {
        if (promptCommandId) meta.claudePrompt = { commandId: promptCommandId };
        await this.#saveInternalState(internal);
      }
      if (!this.#canManageItem(ledger, item) || this.#callbacks !== cb || !this.#isWorkbenchActive(ledger)) {
        return { ok: false, error: "任务已不可用" };
      }
      const needsResume = !runtimeId || cb.runtimeStatus(runtimeId, sessionId) === "offline";
      if (needsResume && sessionId) {
        try {
          const resumed = await cb.activateSession({
            target: { type: "resume", agentKind: item.agentKind, sessionId },
            purpose: item.origin === "watched" ? "user" : "worker",
            ...(meta?.binding ? { binding: meta.binding } : {}),
            prompt: body,
            ...(promptCommandId ? { promptCommandId } : {}),
          });
          runtimeId = resumed.runtimeId;
          sessionId = resumed.sessionId;
          localWait = resumed.localWait === true;
          item.runtimeId = runtimeId;
          item.sessionId = sessionId;
          if (resumed.binding && meta) meta.binding = resumed.binding;
        } catch (resumeErr) {
          const errMsg = resumeErr instanceof Error ? resumeErr.message : String(resumeErr);
          if (!canRebuildContinuity(errMsg)) throw resumeErr;
          const rebuilt = await this.#rebuildWorkerContinuitySession(ledger, internal, item, meta, body, promptCommandId);
          runtimeId = rebuilt.runtimeId;
          sessionId = rebuilt.sessionId;
          localWait = rebuilt.localWait;
          rebuiltSession = true;
        }
      } else {
        if (!runtimeId || !sessionId) {
          if (canRebuildContinuity()) {
            const rebuilt = await this.#rebuildWorkerContinuitySession(ledger, internal, item, meta, body, promptCommandId);
            runtimeId = rebuilt.runtimeId;
            sessionId = rebuilt.sessionId;
            localWait = rebuilt.localWait;
            rebuiltSession = true;
          } else {
            return { ok: false, error: `任务 ${item.id} 当前不在线且无可恢复会话` };
          }
        } else {
          const sent = await cb.sendPrompt({
            ...(promptCommandId ? { promptCommandId } : {}),
            runtimeId,
            agentKind: item.agentKind,
            sessionId,
            ...(item.origin !== "watched" ? { expectedCwd: item.cwd } : {}),
            ...(meta?.binding ? { binding: meta.binding } : {}),
            ...(isCodexKind(item.agentKind) && item.status === "running" ? { delivery: "followUp" as const } : {}),
            text: body,
          });
          if (sent !== true) return { ok: false, error: `任务 ${item.id} 会话未接受消息` };
        }
      }
      delivered = true;
    } finally {
      if (!delivered && meta && internal.itemMeta[item.id] === meta) {
        if (previousPrompt) meta.claudePrompt = previousPrompt;
        else delete meta.claudePrompt;
        await this.#saveInternalState(internal);
      }
    }

    if (!ledger.items.includes(item)) return { ok: false, error: "任务已结束" };
    this.#cancelEdges(item);
    this.#cancelTurnSummary(item.id);
    this.#cancelAutoRelease(item.id);
    this.#unhideWorkbenchItem(ledger, item.id);
    if (meta) {
      delete meta.stopped;
      if (wasTerminal || meta.activeQuestion || rebuiltSession) {
        meta.workerToken = randomBytes(12).toString("hex");
        awaitNextWorkerTurn(meta);
      }
      delete meta.activeQuestion;
      delete meta.autoReleaseAt;
      await this.#saveInternalState(internal);
    }
    item.status = localWait ? "needs_you" : "running";
    item.pendingPrompt = localWait ? CLAUDE_LOCAL_WAIT : null;
    item.pendingAction = null;
    if (wasTerminal) {
      item.summary = null;
      item.round = Math.min(99, (item.round ?? 1) + 1);
    }
    recordActivity(item, rebuiltSession ? "原会话已释放，已在原工作树无缝续接" : wasTerminal ? "开始新一轮续做" : "已发送指导");
    item.updatedAt = Date.now();
    await this.#saveLedger(ledger);
    const nextRound = item.round ?? 1;
    const softBudgetReminder = buildSoftBudgetReminder({ round: nextRound });
    this.#notify(await this.read());
    return {
      ok: true,
      itemId: item.id,
      round: nextRound,
      status: item.status,
      ...(rebuiltSession ? { rebuiltSession: true } : {}),
      ...(softBudgetReminder ? { softBudgetReminder } : {}),
    };
  }

  async #rebuildWorkerContinuitySession(
    ledger: PersistedBotLedger,
    internal: PersistedBotInternalState,
    item: BotDispatchItem,
    meta: PersistedItemMeta | undefined,
    followUpMessage: string,
    promptCommandId: string | undefined,
  ): Promise<{ runtimeId: string; sessionId: string; localWait: boolean }> {
    const cb = this.#callbacks;
    if (!cb) throw new BotError("电脑端服务未就绪");
    this.#requireProjectScope(ledger, item.repoPath, item.cwd);
    const diff = existsSync(join(item.cwd, ".git")) ? await readWorktreeDiffDetail(item.cwd, meta?.baseCommit) : null;
    const continuityPrompt = buildResumeContinuityPrompt({
      itemId: item.id,
      title: item.title,
      targetCwd: item.cwd,
      branch: item.branch,
      ...(meta?.readOnly ? { readOnly: true } : {}),
      originalTaskPrompt: meta?.taskPrompt ?? null,
      previousSummary: meta?.lastTurnOutput ?? item.summary,
      diffStatLines: diff?.statLines ?? meta?.diffStatLines ?? [],
      followUpMessage,
    });
    const requested = meta?.binding?.requested ? workerSelection(meta.binding.requested) : undefined;
    const { effectiveConfig, savedCodexPermissionIds, checkPermission } = await this.#buildWorkerLaunchConfig(
      ledger,
      item.agentKind,
      item.repoPath,
      item.cwd,
      requested,
      Boolean(meta?.readOnly),
      meta?.launchPermissions,
    );
    checkPermission?.();
    const priorHandles = item.runtimeId || item.sessionId ? ({ ...item } as BotDispatchItem) : null;
    const activated = await cb.activateSession({
      ...(promptCommandId ? { promptCommandId } : {}),
      target: { type: "new", agentKind: item.agentKind, cwd: item.cwd },
      purpose: "worker",
      ...(effectiveConfig ? { configuration: effectiveConfig } : {}),
      ...(meta?.launchPermissions ? { launchPermissions: meta.launchPermissions } : {}),
      ...(savedCodexPermissionIds.length ? { savedCodexPermissionIds } : {}),
    });
    try {
      if (
        !activated.runtimeId ||
        !activated.sessionId ||
        activated.agentKind !== item.agentKind ||
        isBotRuntimeId(activated.runtimeId) ||
        isBotRuntimeId(activated.sessionId) ||
        ledger.items.some((other) => other !== item && (other.runtimeId === activated.runtimeId || (other.agentKind === activated.agentKind && other.sessionId === activated.sessionId)))
      ) {
        throw new BotError("续接重建会话未返回独立且匹配的身份");
      }
      if (activated.binding?.blocked) {
        throw new BotError(activated.binding.blocked);
      }
      const sent = await cb.sendPrompt({
        ...(promptCommandId ? { promptCommandId } : {}),
        runtimeId: activated.runtimeId,
        agentKind: item.agentKind,
        sessionId: activated.sessionId,
        expectedCwd: item.cwd,
        ...(activated.binding ? { binding: activated.binding } : {}),
        text: continuityPrompt,
      });
      if (sent !== true) {
        throw new BotError(`任务 ${item.id} 续接重建会话未接受消息`);
      }
    } catch (err) {
      if (activated.runtimeId) {
        await cb.closeRuntime?.({
          runtimeId: activated.runtimeId,
          agentKind: activated.agentKind ?? item.agentKind,
          sessionId: activated.sessionId,
          archive: false,
          freshWorkerOnly: true,
        }).catch(() => false);
      }
      throw err;
    }
    if (priorHandles) {
      this.#retireDispatchedItems(internal, [priorHandles]);
    }
    item.runtimeId = activated.runtimeId;
    item.sessionId = activated.sessionId;
    if (activated.binding && meta) {
      meta.binding = activated.binding;
    }
    return {
      runtimeId: activated.runtimeId,
      sessionId: activated.sessionId,
      localWait: activated.localWait === true,
    };
  }

  async #cleanupWorktreeFromTool(args: {
    itemId?: string;
    cwd?: string;
    force?: boolean;
    hideFromWorkbench?: boolean;
  }): Promise<unknown> {
    const ledger = await this.#loadLedgerWithWatches();
    const targetItem = args.itemId?.trim()
      ? ledger.items.find(i => i.id === args.itemId!.trim())
      : args.cwd?.trim()
        ? ledger.items.find(i => this.#canonicalPrimaryPath(i.cwd) === this.#canonicalPrimaryPath(args.cwd!.trim()))
        : undefined;
    if (!targetItem || targetItem.origin === "watched" || !this.#canManageItem(ledger, targetItem)) {
      return { ok: false, error: "未找到可清理的隔离工作树任务" };
    }
    if (!this.#isItemWorkbenchTerminal(targetItem)) {
      return { ok: false, error: "任务仍在运行或待确认，请先停止或等待结束后再清理工作树" };
    }
    if (!targetItem.branch || this.#canonicalPrimaryPath(targetItem.cwd) === this.#canonicalPrimaryPath(targetItem.repoPath)) {
      return { ok: false, error: "该任务未创建独立工作树（直接在主目录运行），拒绝清理" };
    }
    const wtRoot = ledger.worktreeRoot || join(dirname(targetItem.repoPath), "worktrees");
    if (!this.#isUnderCanonicalRoot(targetItem.cwd, wtRoot)) {
      return { ok: false, error: "目标目录不在托管工作树根目录下，拒绝清理" };
    }
    const exists = await stat(targetItem.cwd).then((s) => s.isDirectory(), () => false);
    if (!exists) {
      targetItem.worktreeCleaned = true;
      const hiddenFromWorkbench = args.hideFromWorkbench === true
        ? this.#hideFinishedItem(this.#ensureWorkbenchHidden(ledger), targetItem, Date.now())
        : false;
      await this.#saveLedger(ledger);
      this.#notify(await this.read());
      return { ok: true, itemId: targetItem.id, cwd: targetItem.cwd, alreadyCleaned: true, hiddenFromWorkbench };
    }
    if (!args.force) {
      const dirty = await execFileAsync("git", ["-C", targetItem.cwd, "status", "--porcelain"]).then(r => r.stdout.trim(), () => "unknown");
      if (dirty) {
        return { ok: false, error: "工作树存在未提交改动；请先提交/检查，或确认后传 force=true 强制清理", cwd: targetItem.cwd };
      }
    }
    await this.#closeDispatchedRuntime(targetItem).catch(() => false);
    const removeArgs = ["-C", targetItem.repoPath, "worktree", "remove", ...(args.force ? ["--force"] : []), targetItem.cwd];
    try {
      await execFileAsync("git", removeArgs, { timeout: 15_000 });
    } catch (err) {
      return { ok: false, error: `清理工作树失败: ${err instanceof Error ? err.message : String(err)}` };
    }
    targetItem.worktreeCleaned = true;
    targetItem.updatedAt = Date.now();
    recordActivity(targetItem, "已清理隔离工作树");
    const hiddenFromWorkbench = args.hideFromWorkbench === true
      ? this.#hideFinishedItem(this.#ensureWorkbenchHidden(ledger), targetItem, targetItem.updatedAt)
      : false;
    await this.#saveLedger(ledger);
    this.#notify(await this.read());
    return { ok: true, itemId: targetItem.id, cwd: targetItem.cwd, branch: targetItem.branch, hiddenFromWorkbench };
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
    const cwd = args.cwd?.trim() ? resolve(args.cwd.trim()) : this.#homeDir;
    if (check) {
      const ledger = await this.#loadLedger();
      if (cwd !== this.#homeDir && !this.#isPathWithinProjectScope(cwd, ledger)) {
        return { ok: false, error: "等待检查目录超出当前项目范围" };
      }
      const cwdOk = await stat(cwd).then((s) => s.isDirectory(), () => false);
      if (!cwdOk) return { ok: false, error: `目录不存在: ${cwd}` };
    }
    const timeoutMs = Math.max(20, Math.min(24 * 3600 * 1000, Math.round((args.afterSeconds ?? (check ? 7200 : 1800)) * 1000)));
    const intervalMs = check ? Math.max(5_000, Math.min(3600 * 1000, Math.round((args.pollIntervalSeconds ?? 30) * 1000))) : 30_000;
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
      if (meta?.pendingTurnSummary && item.status === "completed" && !this.#turnSummaryTimers.has(item.id)) {
        this.#scheduleTurnSummary(ledger, internal, item, meta);
      }
      if (item.origin !== "watched" && item.runtimeId && !this.#autoReleaseTimers.has(item.id)) {
        if (meta?.autoReleaseAt) this.#scheduleAutoRelease(item.id, Math.max(50, meta.autoReleaseAt - now));
        else if (this.#autoReleaseMs > 0 && (item.status === "completed" || item.status === "failed")) {
          this.#scheduleAutoRelease(item.id, this.#autoReleaseMs);
        }
      }
    }
    for (const w of internal.waits) {
      if (!this.#waitTimers.has(w.id)) {
        const delay = w.check ? Math.max(50, Math.min(w.intervalMs, w.deadlineAt - now)) : Math.max(50, w.deadlineAt - now);
        this.#scheduleWait(w.id, delay);
      }
    }
    this.#rescheduleDecisionExpiry(ledger, now);
  }

  #rescheduleDecisionExpiry(ledger: PersistedBotLedger, now = Date.now()): void {
    if (this.#decisionExpiryTimer !== null) {
      clearTimeout(this.#decisionExpiryTimer);
      this.#decisionExpiryTimer = null;
    }
    if (this.#disposed) return;
    const nextAt = nextAsyncDecisionExpiry(ledger.asyncDecisions ?? [], now);
    if (nextAt === null) return;
    const delayMs = Math.min(2_147_483_647, Math.max(50, nextAt - now));
    const timer = setTimeout(() => {
      this.#decisionExpiryTimer = null;
      void this.#expireDueAsyncDecisions().catch(() => undefined);
    }, delayMs);
    timer.unref?.();
    this.#decisionExpiryTimer = timer;
  }

  async #expireDueAsyncDecisions(): Promise<void> {
    if (this.#disposed) return;
    let changed = false;
    await this.#queueLedgerWrite(async () => {
      const ledger = await this.#loadLedger();
      const now = Date.now();
      const list = (ledger.asyncDecisions ?? []).map((d) => ({ ...d, options: d.options.map((o) => ({ ...o })) }));
      if (expireOpenAsyncDecisions(list, now)) {
        await this.#commitLedger(ledger, { asyncDecisions: list });
        changed = true;
      }
      this.#rescheduleDecisionExpiry(ledger, now);
    });
    if (changed && !this.#disposed) {
      this.#notify(await this.read());
    }
  }

  async #proposeAsyncDecision(args: ProposeAsyncDecisionInput): Promise<unknown> {
    const outcome = await this.#queueLedgerWrite<
      | { ok: true; decision: PersistedBotAsyncDecision; updated: boolean; openCount: number }
      | { ok: false; error: string; openDecisionIds?: string[] }
    >(async () => {
      const ledger = await this.#loadLedger();
      const now = Date.now();
      const res = proposeAsyncDecision(ledger.asyncDecisions ?? [], args, now);
      if (!res.ok) return res;
      await this.#commitLedger(ledger, { asyncDecisions: res.decisions });
      this.#rescheduleDecisionExpiry(ledger, now);
      return {
        ok: true,
        decision: res.decision,
        updated: res.updated,
        openCount: res.decisions.filter((d) => d.status === "open").length,
      };
    });
    if (!outcome.ok) return outcome;
    const snapshot = await this.read();
    this.#notify(snapshot);
    return {
      ok: true,
      decisionId: outcome.decision.decisionId,
      status: outcome.decision.status,
      updated: outcome.updated,
      openCount: outcome.openCount,
    };
  }

  async #withdrawAsyncDecision(args: { decisionId?: string; replaceKey?: string; reason?: string }): Promise<unknown> {
    const withdrawn = await this.#queueLedgerWrite<PersistedBotAsyncDecision | null>(async () => {
      const ledger = await this.#loadLedger();
      const now = Date.now();
      const res = withdrawAsyncDecision(ledger.asyncDecisions ?? [], args, now);
      if (!res.withdrawn) return null;
      await this.#commitLedger(ledger, { asyncDecisions: res.decisions });
      this.#rescheduleDecisionExpiry(ledger, now);
      return res.withdrawn;
    });
    if (!withdrawn) {
      return { ok: false, error: "未找到对应的未处理异步决策卡" };
    }
    const snapshot = await this.read();
    this.#notify(snapshot);
    return { ok: true, decisionId: withdrawn.decisionId, status: withdrawn.status };
  }

  async #listAsyncDecisions(args: { includeSettled?: boolean; acknowledge?: boolean }): Promise<unknown> {
    const includeSettled = args.includeSettled !== false;
    const acknowledge = args.acknowledge === true;
    return this.#queueLedgerWrite(async () => {
      const ledger = await this.#loadLedger();
      const now = Date.now();
      const list = (ledger.asyncDecisions ?? []).map((d) => ({ ...d, options: d.options.map((o) => ({ ...o })) }));
      let dirty = expireOpenAsyncDecisions(list, now);
      const undelivered = getUndeliveredAnsweredDecisions(list);
      if (acknowledge && undelivered.length > 0) {
        for (const d of undelivered) {
          d.deliveredAt = now;
          this.#inTurnConsumedDecisionIds.add(d.decisionId);
        }
        dirty = true;
      }
      if (dirty) {
        await this.#commitLedger(ledger, { asyncDecisions: list });
      }
      const open = toWireAsyncDecisions(list, now);
      const recent = includeSettled
        ? list
            .filter((d) => d.status !== "open")
            .slice(-12)
            .map((d) => ({
              decisionId: d.decisionId,
              title: d.title,
              status: d.status,
              updatedAt: d.updatedAt,
              ...(d.response ? { response: d.response } : {}),
              consumed: d.deliveredAt !== null && d.deliveredAt !== undefined,
              ...(d.withdrawnReason ? { withdrawnReason: d.withdrawnReason } : {}),
            }))
        : [];
      return {
        open,
        pendingAnswers: undelivered.map((d) => ({
          decisionId: d.decisionId,
          title: d.title,
          summary: formatDecisionChoiceSummary(d),
          response: d.response,
          acknowledged: acknowledge,
        })),
        ...(includeSettled ? { recent } : {}),
      };
    });
  }

  async #deliverPendingAsyncDecisions(): Promise<boolean> {
    const cb = this.#callbacks;
    if (this.#disposed || !cb?.submitForemanPrompt) return false;
    const delivery = await this.#queueLedgerWrite<{ displayText: string; promptText: string; ids: string[] } | null>(async () => {
      const ledger = await this.#loadLedger();
      if (!ledger.enabled) return null;
      const busy = this.#foremanStatus(ledger) === "running" || this.#activeTurnKind !== null;
      if (busy) return null;
      const list = (ledger.asyncDecisions ?? []).map((d) => ({ ...d, options: d.options.map((o) => ({ ...o })) }));
      const pending = getUndeliveredAnsweredDecisions(list);
      if (pending.length === 0) return null;
      const now = Date.now();
      for (const d of pending) d.deliveredAt = now;
      await this.#commitLedger(ledger, { asyncDecisions: list });
      const formatted = formatDecisionDeliveryPayload(pending);
      return { ...formatted, ids: pending.map((d) => d.decisionId) };
    });
    if (!delivery) return false;
    const submitted = await Promise.resolve(
      cb.submitForemanPrompt(this.#botId, delivery.promptText, {
        displayText: delivery.displayText,
        directOwner: true,
      }),
    ).catch(() => false);
    if (!submitted) {
      const rollbackIds = new Set(delivery.ids);
      await this.#queueLedgerWrite(async () => {
        const ledger = await this.#loadLedger();
        const list = (ledger.asyncDecisions ?? []).map((d) => ({ ...d, options: d.options.map((o) => ({ ...o })) }));
        let changed = false;
        for (const d of list) {
          if (rollbackIds.has(d.decisionId)) {
            d.deliveredAt = null;
            changed = true;
          }
        }
        if (changed) {
          await this.#commitLedger(ledger, { asyncDecisions: list });
        }
      });
      return false;
    }
    return true;
  }

  async respondAsyncDecision(input: RespondAsyncDecisionInput): Promise<{
    status: HostBotResultStatus;
    message?: string;
    snapshot: HostBotSnapshot;
  }> {
    const mutation = await this.#queueLedgerWrite<{
      status: HostBotResultStatus;
      message?: string;
      shouldDeliver: boolean;
      notifyChanged: boolean;
      foremanBusy: boolean;
    }>(async () => {
      const ledger = await this.#loadLedger();
      const now = Date.now();
      const res = respondAsyncDecision(ledger.asyncDecisions ?? [], input, now);
      if (res.status === "error") {
        return {
          status: "error",
          message: res.message,
          shouldDeliver: false,
          notifyChanged: false,
          foremanBusy: false,
        };
      }
      if (res.status === "already_resolved") {
        await this.#commitLedger(ledger, { asyncDecisions: res.decisions });
        this.#rescheduleDecisionExpiry(ledger, now);
        return {
          status: "already_resolved",
          message: res.message,
          shouldDeliver: false,
          notifyChanged: true,
          foremanBusy: false,
        };
      }
      await this.#commitLedger(ledger, { asyncDecisions: res.decisions });
      this.#rescheduleDecisionExpiry(ledger, now);
      return {
        status: "applied",
        shouldDeliver: res.shouldDeliver,
        notifyChanged: true,
        foremanBusy: this.#foremanStatus(ledger) === "running" || this.#activeTurnKind !== null,
      };
    });

    const snapshot = await this.read();
    if (mutation.notifyChanged) this.#notify(snapshot);

    let resultMessage = mutation.message;
    if (mutation.status === "applied" && mutation.shouldDeliver) {
      if (mutation.foremanBusy) {
        resultMessage = "已收到选择，将在当前步骤后生效";
      } else {
        await this.#deliverPendingAsyncDecisions();
      }
    }

    return {
      status: mutation.status,
      ...(resultMessage ? { message: resultMessage } : {}),
      snapshot: await this.read(),
    };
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
    if (!item || item.origin === "watched" || !item.runtimeId) {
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
      const closed = await cb.closeRuntime({ runtimeId: item.runtimeId, agentKind: item.agentKind, sessionId: item.sessionId }).catch(() => false);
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
      await this.#wakeOrPublish(
        ledger,
        "reminder",
        waitEntry.id,
        waitEntry.id,
        `定时提醒已到：${waitEntry.name}`,
        `[后台事件：定时等待到达] waitId=${waitEntry.id}，任务说明：${waitEntry.prompt}。请结合上下文自主推进下一步或简明汇报。`,
      );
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
      await this.#wakeOrPublish(
        ledger,
        "reminder",
        stillActive.id,
        stillActive.id,
        `等待条件已满足：${stillActive.name}`,
        `[后台事件：等待条件满足] waitId=${stillActive.id}，说明：${stillActive.prompt}（目录：${stillActive.cwd}）。请结合上下文核对状态并继续推进。`,
      );
      return;
    }

    if (afterNow >= stillActive.deadlineAt) {
      latestInternal.waits = latestInternal.waits.filter((w) => w.id !== waitId);
      await this.#saveInternalState(latestInternal);
      await this.#wakeOrPublish(
        ledger,
        "blocked",
        stillActive.id,
        stillActive.id,
        `等待超时：${stillActive.name}`,
        `[后台事件：等待条件超时] waitId=${stillActive.id}，说明：${stillActive.prompt}。请核对现场并决定是否重试、改策略或通知用户。`,
      );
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
      if (cached && await stat(cached).then((s) => s.isDirectory(), () => false)) return cached;
      this.#repoRootCache.delete(resolved);
    }
    if (!(await stat(resolved).then((s) => s.isDirectory(), () => false))) return null;

    let canonical = resolved;
    const commonGitDir = await execFileAsync("git", ["-C", resolved, "rev-parse", "--path-format=absolute", "--git-common-dir"], { timeout: 1_500 })
      .then((r) => r.stdout.trim(), () => "");
    if (commonGitDir && basename(commonGitDir) === ".git") {
      const mainRoot = dirname(commonGitDir);
      if (await stat(mainRoot).then((s) => s.isDirectory(), () => false)) canonical = mainRoot;
    } else {
      const topLevel = await execFileAsync("git", ["-C", resolved, "rev-parse", "--show-toplevel"], { timeout: 1_500 })
        .then((r) => r.stdout.trim(), () => "");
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
    try { return realpathSync(abs); }
    catch { return abs; }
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

  #authorizedWorktreeDirs(): string[] {
    const ledger = this.#ledgerCache;
    if (!ledger) return [];
    const boundDirs = ledger.projectDirs ?? [];
    if (boundDirs.length === 0) return [];
    const within = (p: string, root: string) => p === root || p.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
    const roots = boundDirs.map(d => this.#canonicalPrimaryPath(d));
    const dirs = new Set<string>();
    for (const item of ledger.items) {
      if (item?.origin === "watched" || !item.branch || !isAbsolute(item.repoPath) || !isAbsolute(item.cwd)) continue;
      const repo = this.#canonicalPrimaryPath(item.repoPath);
      if (!roots.some(root => within(repo, root))) continue;
      const wtRoot = ledger.worktreeRoot || join(dirname(item.repoPath), "worktrees");
      const leaf = item.branch.replace(/\//g, "-");
      if (leaf === "." || leaf === ".." || basename(leaf) !== leaf) continue;
      const derived = join(this.#canonicalPrimaryPath(wtRoot), leaf);
      if (this.#canonicalPrimaryPath(item.cwd) === derived) dirs.add(derived);
    }
    return [...dirs];
  }

  #isPathWithinProjectScope(candidatePath: string | null | undefined, ledger: PersistedBotLedger): boolean {
    const boundDirs = ledger.projectDirs ?? [];
    if (boundDirs.length === 0) return true;
    if (typeof candidatePath !== "string" || !isAbsolute(candidatePath)) return false;
    const candidate = this.#canonicalPrimaryPath(candidatePath);
    const within = (path: string, root: string) => path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
    const roots = boundDirs.map(d => this.#canonicalPrimaryPath(d));
    if (roots.some(root => within(candidate, root))) return true;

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

  #requireProjectScope(ledger: PersistedBotLedger, repoPath: string, extraCwd?: string | null): void {
    for (const p of [repoPath, ...(extraCwd ? [extraCwd] : [])]) {
      if (!this.#isPathWithinProjectScope(p, ledger)) {
        throw new BotError(`目录 "${p}" 不在当前项目 Bot 的管辖范围内`);
      }
    }
  }

  #canManageItem(ledger: PersistedBotLedger, item: BotDispatchItem): boolean {
    return ledger.items.includes(item) && this.#isPathWithinProjectScope(item.cwd, ledger) &&
      (item.origin === "watched" || this.#isPathWithinProjectScope(item.repoPath, ledger));
  }

  async #canContactItem(ledger: PersistedBotLedger, item: BotDispatchItem): Promise<boolean> {
    const sessions = item.origin === "watched" ? await this.#callbacks?.listSessions().catch(() => []) : undefined;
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
      if (boundDirs.length > 0) candidate = resolve(boundDirs[0]!);
      else return { ok: false, error: "当前 Bot 未绑定默认项目目录，请传入 repoPath 仓库绝对路径" };
    } else if (!isAbsolute(trimmed)) {
      if (boundDirs.length === 0) return { ok: false, error: "repoPath 必须是仓库绝对路径" };
      const lower = trimmed.toLowerCase();
      const byBasename = boundDirs.find((d) => pathBasename(d) === trimmed) ?? boundDirs.find((d) => pathBasename(d).toLowerCase() === lower);
      if (byBasename) {
        candidate = resolve(byBasename);
      } else {
        let subHit: string | null = null;
        for (const d of boundDirs) {
          const sub = resolve(d, trimmed);
          if (await stat(sub).then((s) => s.isDirectory(), () => false)) { subHit = sub; break; }
        }
        if (!subHit) return { ok: false, error: `未在当前项目 Bot 管辖目录（${boundDirs.join(", ")}）中找到 "${trimmed}"` };
        candidate = subHit;
      }
    } else {
      candidate = resolve(trimmed);
    }
    if (!this.#isPathWithinProjectScope(candidate, ledger)) {
      return { ok: false, error: `目录 "${candidate}" 不在当前项目 Bot 的管辖范围内（已绑定：${boundDirs.join(", ")}）` };
    }
    if (!(await stat(candidate).then((s) => s.isDirectory(), () => false))) {
      return { ok: false, error: `目录不存在: ${candidate}` };
    }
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
        cb.listKnownDirectories ? cb.listKnownDirectories().catch(() => [] as readonly string[]) : Promise.resolve([] as readonly string[]),
      ]);
      for (const dir of knownDirs) pushCandidate(dir);
      for (const s of sessions) pushCandidate(s.cwd);
    }
    for (const item of ledger.items) pushCandidate(item.repoPath);

    const normalized = await Promise.all(
      rawCandidates.slice(0, 80).map(async (c) => {
        if ((ledger.projectDirs ?? []).some((d) => this.#canonicalPrimaryPath(d) === this.#canonicalPrimaryPath(c))) {
          return (await stat(c).then((s) => s.isDirectory(), () => false)) ? c : null;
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
      if (migratedSoul !== existingSoul) await writeAtomicFile(this.#soulPath, migratedSoul, 0o600);
    }

    const memExists = await stat(this.#memoryPath).then((s) => s.isFile(), () => false);
    if (!memExists) await writeAtomicFile(this.#memoryPath, "", 0o600);

    await writeAtomicFile(this.#binPath, renderBotCliScript(this.#botId), 0o700);
    await chmod(this.#binPath, 0o700);
    await ensureBotBuiltinSkills(this.skillsDir);
    await Promise.all([
      rm(join(this.#homeDir, "AGENTS.md"), { force: true }).catch(() => undefined),
      rm(join(this.#homeDir, "CLAUDE.md"), { force: true }).catch(() => undefined),
    ]);
    return this.#readHomeFiles();
  }

  async read(): Promise<HostBotSnapshot> {
    const [ledger, internal] = await Promise.all([this.#loadLedgerWithWatches(), this.#loadInternalState()]);
    const engineKind: BotEngineKind = ledger.engineKind ?? "orbis";
    const adapter = await this.ensureEngineAdapter();
    const [{ soul, memory }, memoryTopics, schedules] = await Promise.all([
      this.#readHomeFiles(),
      readBotMemoryTopics(this.#homeDir),
      this.#schedules.list(),
    ]);
    const cb = this.#callbacks;
    const hostAgents = this.#hostDispatchableAgents();
    const availableAgents = this.#effectiveDispatchableAgents(ledger);
    this.#scheduleBackgroundCatalogWarmup(hostAgents, ledger);
    const dispatchPool = buildDispatchPoolSnapshot({
      hostAgents,
      ...(ledger.dispatchPool !== undefined ? { pool: ledger.dispatchPool } : {}),
      ...(this.#cachedCatalogModels.size > 0 ? { cachedModelsByAgent: this.#cachedCatalogModels } : {}),
    });
    const availableEngines: BotEngineOption[] = [
      ...(cb?.availableEngines?.() ?? [{ kind: "orbis", label: BOT_ENGINE_LABELS.orbis, ready: true }]),
    ];
    const [modelProbe, rawCandidates] = await Promise.all([
      this.#coreEngine.resolveModel(ledger.modelId).catch(() => ({ ready: false as const, reason: "no_configured_model_credentials" as const })),
      this.#modelResolver.listCandidates().catch(() => []),
    ]);
    const availableModels = rawCandidates.slice(0, 96).map((c) => ({
      id: `${c.provider}/${c.id}`, provider: c.provider, providerLabel: c.providerLabel, modelId: c.id, label: c.label,
    }));
    let modelLabel: string | null;
    let modelReady: boolean;
    let thinkingSnapshot: {
      supportedThinkingLevels: BotThinkingLevel[];
      thinkingLevel?: BotThinkingLevel;
    };
    if (engineKind === "orbis") {
      modelLabel = modelProbe.ready ? modelProbe.modelLabel : (ledger.modelId ?? null);
      modelReady = modelProbe.ready;
      thinkingSnapshot = botThinkingState(modelProbe.ready ? modelProbe.model : null, ledger.thinkingLevel);
    } else {
      const cachedCaps = adapter.getCachedCapabilities();
      const engineOpt = availableEngines.find((e) => e.kind === engineKind);
      const rawLabel = cachedCaps.modelLabel ?? ledger.engineModel ?? BOT_ENGINE_LABELS[engineKind];
      modelLabel = rawLabel ? rawLabel.slice(0, 160) : null;
      modelReady = engineOpt ? engineOpt.ready : cachedCaps.ready;
      const supported = [
        ...new Set(
          (cachedCaps.thinkingLevels ?? [])
            .map((opt) => BotThinkingLevelSchema.safeParse(opt.value))
            .filter((res): res is { success: true; data: BotThinkingLevel } => res.success)
            .map((res) => res.data),
        ),
      ];
      const parsedCurrent = BotThinkingLevelSchema.safeParse(cachedCaps.currentThinking ?? ledger.engineThinking);
      thinkingSnapshot = {
        supportedThinkingLevels: supported,
        ...(parsedCurrent.success ? { thinkingLevel: parsedCurrent.data } : {}),
      };
    }
    const knownDirectories = cb
      ? await this.#discoverAllHostDirectories(ledger).catch(() => [...(ledger.projectDirs ?? [])])
      : [...(ledger.projectDirs ?? [])];
    const liveSessions = cb ? await cb.listSessions().catch(() => [] as readonly BotSessionSummary[]) : [];
    const allItems = !cb && this.#pendingWatches.size
      ? this.#withWatches(ledger.items).filter(i => i.origin !== "watched" || this.#isPathWithinProjectScope(i.cwd, ledger))
      : ledger.items;
    const inScope = (i: BotDispatchItem) => this.#isPathWithinProjectScope(i.repoPath, ledger) && this.#isPathWithinProjectScope(i.cwd, ledger);
    const scopedItems = allItems.filter(i => inScope(i) || (i.status === "failed" && !i.branch));
    const items = scopedItems.filter(i => !this.#isItemHiddenOnWorkbench(ledger, i));
    const hiddenSettled = ledger.workbenchHidden?.settled ?? {};
    const visibleSettledRecords = (ledger.settledRecords ?? []).filter(r => !(r.id in hiddenSettled));
    const runningCount = items.filter((i) => i.status === "running").length;
    const needsYouCount = items.filter((i) => i.status === "needs_you").length;
    const ownStatus = this.#foremanStatus(ledger);
    const status: BotStatus = needsYouCount > 0 || (ledger.enabled && ownStatus === "needs_you")
      ? "needs_you"
      : runningCount > 0 || (ledger.enabled && ownStatus === "running")
        ? "running"
        : !ledger.enabled
          ? "offline"
          : "idle";

    const runtimeIds = new Set<string>([this.runtimeId]);
    const sessionIds = new Set<string>([this.runtimeId]);
    if (ledger.runtimeId) runtimeIds.add(ledger.runtimeId);
    if (ledger.sessionId) sessionIds.add(ledger.sessionId);
    if (ledger.engineSessionId && !isBotRuntimeId(ledger.engineSessionId)) sessionIds.add(ledger.engineSessionId);
    for (const id of internal.retiredEngineRuntimeIds) if (id) runtimeIds.add(id);
    for (const id of internal.retiredEngineSessionIds) if (id && !isBotRuntimeId(id)) sessionIds.add(id);
    const dispatchedRuntimeIds = new Set<string>();
    const dispatchedSessionIds = new Set<string>();
    const watchedRuntimeIds = new Set<string>();
    for (const item of allItems) {
      if (item.origin === "watched") {
        if (item.runtimeId) watchedRuntimeIds.add(item.runtimeId);
      } else if (this.#isWorkbenchWorkerItem(ledger, item)) {
        if (item.runtimeId) { runtimeIds.add(item.runtimeId); dispatchedRuntimeIds.add(item.runtimeId); }
        if (item.sessionId) { sessionIds.add(item.sessionId); dispatchedSessionIds.add(item.sessionId); }
      }
    }

    const now = Date.now();
    let externalSessions: NonNullable<HostBotSnapshot["deskDigest"]>["externalSessions"] = [];
    let recentWorkspaces: NonNullable<HostBotSnapshot["deskDigest"]>["recentWorkspaces"] = [];
    const scopedRepos = knownDirectories.filter((d) => this.#isPathWithinProjectScope(d, ledger));
    if (cb) {
      const hiddenEngineRt = new Set(internal.retiredEngineRuntimeIds);
      const hiddenEngineSess = new Set(internal.retiredEngineSessionIds);
      if (ledger.engineSessionId && !isBotRuntimeId(ledger.engineSessionId)) hiddenEngineSess.add(ledger.engineSessionId);
      externalSessions = liveSessions
        .filter((s) =>
          Boolean(s.runtimeId) && !isBotRuntimeId(s.runtimeId!) && !isBotRuntimeId(s.sessionId) &&
          !this.#isInsideBotHome(s.cwd) && this.#isPathWithinProjectScope(s.cwd, ledger) &&
          !hiddenEngineRt.has(s.runtimeId!) && !hiddenEngineSess.has(s.sessionId) &&
          !dispatchedRuntimeIds.has(s.runtimeId!) && !dispatchedSessionIds.has(s.sessionId),
        )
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
      recentWorkspaces = scopedRepos.slice(0, 16).map((repoPath) => ({
        repoPath,
        name: basename(repoPath).slice(0, 128) || "workspace",
        branch: null,
        dirtyCount: null,
        lastActiveAt: now,
        agents: [...new Set(liveSessions.filter((s) => !isBotRuntimeId(s.runtimeId ?? "") && s.cwd.startsWith(repoPath)).map((s) => s.agentKind))].slice(0, 128),
      }));
    }

    const boundDirs = ledger.projectDirs ?? [];
    const computedSpecialty =
      boundDirs.length > 0
        ? formatProjectScopeSummary(boundDirs)
        : isDefaultBotSoul(soul)
          ? "全部工作区"
          : (extractSoulSpecialty(soul) ?? "全部工作区");
    const canonicalTarget = ledger.enabled ? this.runtimeId : null;
    const visibleItems = items.slice(0, MAX_ITEMS).map((i) => this.#enrichVisibleItem(i, internal.itemMeta[i.id]));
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
      dispatchPool,
      ...(availableAgents.some(isCodexKind) ? { codexWorkerPermissionSettings: codexWorkerPermissionSettings(ledger.codexWorkerPermissions) } : {}),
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
      items: visibleItems,
      managedRuntimeIds: [...runtimeIds].slice(0, MAX_MANAGED_IDS),
      managedSessionIds: [...sessionIds].slice(0, MAX_MANAGED_IDS),
      modelId: ledger.modelId ?? null,
      modelLabel,
      modelReady,
      engineKind,
      availableEngines,
      availableModels,
      ...thinkingSnapshot,
      deskDigest: { generatedAt: now, gitReady: true, externalSessions, recentWorkspaces },
      settledRecords: visibleSettledRecords.slice(-64),
      collabGroups: buildBotTopologyGroups(visibleItems, internal.itemMeta, 16),
      asyncDecisions: ledger.enabled ? toWireAsyncDecisions(ledger.asyncDecisions ?? [], now) : [],
      connectors: await this.#connectors.listSummaries(ledger.enabled),
      schedules,
      projectDirs: [...boundDirs],
      knownDirectories,
    };
  }

  #isRestrictedNonOwnerTurn(): boolean {
    const ct = this.#connectors.getActiveTurnContext() ?? this.#activeConnectorTurn;
    return ct !== undefined && !ct.isOwner;
  }

  #denyIfRestrictedNonOwnerTurn(toolName: string): { ok: false; error: string } | null {
    if (!this.#isRestrictedNonOwnerTurn()) return null;
    return {
      ok: false,
      error: `权限拒绝：协作者或外部触发轮次禁止执行 ${toolName}，该操作仅限设备 Owner 本人触发。`,
    };
  }

  get connectorRuntime(): BotConnectorRuntime {
    return this.#connectors;
  }

  async upsertConnector(input: {
    expectedRevision?: number;
    connectorId?: BotConnectorId;
    label?: string;
    enabled?: boolean;
    config: BotConnectorPublicConfig;
    access?: BotConnectorAccessPolicy;
    secrets?: BotConnectorSecretPatch;
    rotateSigningSecret?: boolean;
  }): Promise<{
    status: HostBotResultStatus;
    message?: string;
    generatedSigningSecret?: string;
    snapshot: HostBotSnapshot;
  }> {
    const mutation = await this.#queueLedgerWrite<
      | { ok: true; message: string; generatedSigningSecret?: string }
      | { ok: false; status: HostBotResultStatus; message: string }
    >(async () => {
      const ledger = await this.#loadLedger();
      if (input.expectedRevision !== undefined && input.expectedRevision !== ledger.revision) {
        return { ok: false, status: "conflict", message: "Bot 配置已在其他端更新" };
      }
      await this.ensureHome();
      const { record, generatedWebhookSecret } = await this.#connectors.upsertConnector({
        ...(input.connectorId !== undefined ? { connectorId: input.connectorId } : {}),
        ...(input.label !== undefined ? { label: input.label } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        config: input.config,
        ...(input.access !== undefined ? { access: input.access } : {}),
        ...(input.secrets !== undefined ? { secrets: input.secrets } : {}),
        ...(input.rotateSigningSecret !== undefined ? { rotateSigningSecret: input.rotateSigningSecret } : {}),
      });
      await this.#commitLedger(ledger, {});
      const secretNote = generatedWebhookSecret ? "（已生成新的 Webhook 签名密钥）" : "";
      return {
        ok: true,
        message: `已保存连接器「${record.label}」(${record.id})${secretNote}`,
        ...(generatedWebhookSecret !== undefined ? { generatedSigningSecret: generatedWebhookSecret } : {}),
      };
    });
    const snapshot = await this.read();
    if (!mutation.ok) {
      return { status: mutation.status, message: mutation.message, snapshot };
    }
    this.#notify(snapshot);
    return {
      status: "applied",
      message: mutation.message,
      ...(mutation.generatedSigningSecret !== undefined
        ? { generatedSigningSecret: mutation.generatedSigningSecret }
        : {}),
      snapshot,
    };
  }

  async removeConnector(input: {
    expectedRevision?: number;
    connectorId: BotConnectorId;
  }): Promise<{ status: HostBotResultStatus; message?: string; snapshot: HostBotSnapshot }> {
    const mutation = await this.#queueLedgerWrite<
      { ok: true; removed: boolean } | { ok: false; status: HostBotResultStatus; message: string }
    >(async () => {
      const ledger = await this.#loadLedger();
      if (input.expectedRevision !== undefined && input.expectedRevision !== ledger.revision) {
        return { ok: false, status: "conflict", message: "Bot 配置已在其他端更新" };
      }
      const removed = await this.#connectors.removeConnector(input.connectorId);
      if (removed) {
        await this.#commitLedger(ledger, {});
      }
      return { ok: true, removed };
    });
    const snapshot = await this.read();
    if (!mutation.ok) {
      return { status: mutation.status, message: mutation.message, snapshot };
    }
    if (!mutation.removed) {
      return { status: "unchanged", message: `未找到连接器: ${input.connectorId}`, snapshot };
    }
    this.#notify(snapshot);
    return { status: "applied", message: `已移除连接器 ${input.connectorId}`, snapshot };
  }

  async testConnector(input: {
    connectorId?: BotConnectorId;
    config?: BotConnectorPublicConfig;
    secrets?: BotConnectorSecretPatch;
  }): Promise<{
    status: HostBotResultStatus;
    message: string;
    connectorTest: BotConnectorTestResult;
    snapshot: HostBotSnapshot;
  }> {
    const connectorTest = await this.#connectors.testConnector(input);
    const snapshot = await this.read();
    return {
      status: connectorTest.ok ? "applied" : "error",
      message: connectorTest.detail,
      connectorTest,
      snapshot,
    };
  }

  async dispatchWebhook(input: {
    connectorId: BotConnectorId;
    headers: Record<string, string | string[] | undefined>;
    rawBody: Buffer;
    receivedAt?: number;
  }): Promise<{ status: number; body: Record<string, unknown> }> {
    return this.#connectors.dispatchWebhook(input);
  }

  async configure(
    patch: {
      expectedRevision?: number;
      codexWorkerPermissions?: Record<string, string>;
      dispatchPool?: BotDispatchPoolConfig | null;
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
      engineKind?: BotEngineKind;
      thinkingLevel?: BotThinkingLevel;
    },
    options?: { actor?: "owner" | "bot"; defaultThinkingLevel?: BotThinkingLevel },
  ): Promise<{ status: HostBotResultStatus; message?: string; snapshot: HostBotSnapshot }> {
    if (options?.actor === "bot" && (patch.projectDirs !== undefined || patch.worktreeRoot !== undefined || patch.dispatchPool !== undefined)) {
      return { status: "error", message: "只有用户可以修改 Bot 目录范围或可调度池", snapshot: await this.read() };
    }
    if (patch.engineKind !== undefined && options?.actor !== "bot") {
      const parsedEngine = BotEngineKindSchema.safeParse(patch.engineKind);
      if (parsedEngine.success) {
        const currentLedger = await this.#loadLedger();
        const currentEngine: BotEngineKind = currentLedger.engineKind ?? "orbis";
        const revisionMatches =
          patch.expectedRevision === undefined || patch.expectedRevision === currentLedger.revision;
        if (revisionMatches && parsedEngine.data !== currentEngine) {
          if (this.#callbacks?.stopForemanRun) {
            await this.#callbacks.stopForemanRun(this.#botId).catch(() => undefined);
          } else if (this.#activeAdapter.isRunning()) {
            await this.#activeAdapter.abort().catch(() => undefined);
          }
        }
      }
    }
    const result = await this.#queueLedgerWrite(() => this.#applyConfiguration(patch, options));
    if (result.status === "applied") {
      if (patch.enabled !== undefined) {
        const latestLedger = await this.#loadLedger();
        await this.#connectors.sync(latestLedger.enabled).catch(() => undefined);
      }
      if (result.engineKindChanged) {
        if (this.#callbacks?.resetForemanSession) {
          await this.#callbacks.resetForemanSession(this.#botId).catch(() => undefined);
        } else if (this.#activeEngineKind === "orbis") {
          await this.#coreEngine.resetSession().catch(() => undefined);
        }
      } else {
        await this.#callbacks?.refreshForemanMetadata?.(this.#botId).catch(() => undefined);
      }
    }
    const snapshot = await this.read();
    if (result.status === "applied") this.#notify(snapshot);
    return {
      status: result.status,
      ...(result.message !== undefined ? { message: result.message } : {}),
      snapshot,
    };
  }

  async #applyConfiguration(
    patch: Parameters<BotManager["configure"]>[0],
    options: Parameters<BotManager["configure"]>[1],
  ): Promise<{ status: HostBotResultStatus; message?: string; engineKindChanged?: boolean }> {
    const ledger = await this.#loadLedger();
    let nextEngineKind: BotEngineKind | undefined;
    if (patch.engineKind !== undefined) {
      const parsedEngine = BotEngineKindSchema.safeParse(patch.engineKind);
      if (!parsedEngine.success) {
        throw new BotError(`无效的 Bot 引擎类型: ${String(patch.engineKind)}`);
      }
      nextEngineKind = parsedEngine.data;
    }
    const currentEngineKind: BotEngineKind = ledger.engineKind ?? "orbis";
    const engineKindChanged = nextEngineKind !== undefined && nextEngineKind !== currentEngineKind;
    const effectiveEngineKind: BotEngineKind = nextEngineKind ?? currentEngineKind;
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
    const modelId = patch.modelId === undefined ? (ledger.modelId ?? null) : patch.modelId?.trim().slice(0, 160) || null;
    const modelChanged = modelId !== (ledger.modelId ?? null);
    let level = patch.thinkingLevel ?? options?.defaultThinkingLevel ?? ledger.thinkingLevel;
    if (effectiveEngineKind === "orbis" && (modelChanged || patch.thinkingLevel !== undefined || options?.defaultThinkingLevel !== undefined)) {
      const resolved = await this.#coreEngine.resolveModel(modelId, modelChanged);
      const state = botThinkingState(resolved.model, level);
      if (patch.thinkingLevel !== undefined && !state.supportedThinkingLevels.includes(patch.thinkingLevel)) {
        return { status: "error", message: "当前模型不支持该思考深度" };
      }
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
      const uniqueDirs = [...new Set(normalizeProjectDirs(raw).map(d => resolve(d)))];
      const pathKey = (dir: string) => sep === "\\" && isAbsolute(dir) ? resolve(dir).toLowerCase() : dir;
      if (new Set(uniqueDirs.map(pathKey)).size !== uniqueDirs.length) return { status: "error", message: "负责目录重复" };
      if (patch.expectedRevision !== undefined) {
        const previous = new Set(previousDirs.filter(isAbsolute).map(pathKey));
        const retained = uniqueDirs.filter(d => previous.has(pathKey(d)));
        const known = new Set<string>();
        for (const dir of uniqueDirs) {
          if (previous.has(pathKey(dir))) continue;
          try {
            if (!(await stat(dir)).isDirectory()) throw new Error("not a directory");
            await access(dir, constants.R_OK | constants.X_OK);
          } catch {
            return { status: "error", message: `负责目录不存在或不可读: ${dir}` };
          }
          const key = pathKey(this.#canonicalPrimaryPath(dir));
          const duplicate = retained.some(d => !(sep === "\\" && d.startsWith("\\\\") && !key.startsWith("\\\\")) && pathKey(this.#canonicalPrimaryPath(d)) === key);
          if (duplicate || known.has(key)) return { status: "error", message: `已是负责目录: ${dir}` };
          known.add(key);
        }
      }
      if (uniqueDirs.length !== previousDirs.length || uniqueDirs.some((d, i) => pathKey(d) !== pathKey(previousDirs[i]!))) nextDirs = uniqueDirs;
    }

    const changes: Partial<PersistedBotLedger> = {};
    const boundaryChanged = mode !== ledger.decisionMode || !!nextDirs ||
      (patch.enabled !== undefined && patch.enabled !== ledger.enabled) ||
      (patch.worktreeRoot !== undefined && (patch.worktreeRoot?.trim() || null) !== ledger.worktreeRoot);
    let changed = boundaryChanged;
    if (mode !== ledger.decisionMode) changes.decisionMode = mode;
    let internalChanged = false;

    if (patch.enabled !== undefined && patch.enabled !== ledger.enabled) {
      changes.enabled = patch.enabled;
      changes.runtimeId = patch.enabled ? this.runtimeId : null;
      changes.sessionId = patch.enabled ? this.runtimeId : null;
      changed = true;
    }
    if (patch.allowApprovalDelegation !== undefined && patch.allowApprovalDelegation !== ledger.allowApprovalDelegation) {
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
    if (patch.lookAroundIntervalMinutes !== undefined && Number.isFinite(patch.lookAroundIntervalMinutes)) {
      const clamped = Math.min(1440, Math.max(30, Math.round(patch.lookAroundIntervalMinutes)));
      if (clamped !== ledger.lookAroundIntervalMinutes) { changes.lookAroundIntervalMinutes = clamped; changed = true; }
    }
    if (patch.name !== undefined && patch.name.trim() && patch.name.trim() !== ledger.name) {
      changes.name = patch.name.trim().slice(0, 128);
      changed = true;
    }
    if (patch.avatarColor !== undefined) {
      const normalizedColor = patch.avatarColor && patch.avatarColor.trim() ? patch.avatarColor.trim().slice(0, 32) : null;
      if (normalizedColor !== (ledger.avatarColor ?? null)) { changes.avatarColor = normalizedColor; changed = true; }
    }
    if (patch.avatarId !== undefined) {
      const normalizedAvatar = patch.avatarId && patch.avatarId.trim() ? patch.avatarId.trim().slice(0, 32) : null;
      if (normalizedAvatar !== (ledger.avatarId ?? null)) { changes.avatarId = normalizedAvatar; changed = true; }
    }
    if (modelChanged) {
      ledger.modelId = modelId;
      if (effectiveEngineKind === "orbis") {
        await this.#coreEngine.probeModel(modelId);
      }
      changed = true;
    }
    if (level !== undefined && (modelChanged || level !== ledger.thinkingLevel)) {
      ledger.thinkingLevel = level;
      if (effectiveEngineKind === "orbis") {
        await this.#coreEngine.setThinkingLevel(level);
      }
      changed = true;
    }
    if (engineKindChanged) {
      if (this.#retireEngineSessionId(internal, ledger.engineSessionId)) {
        internalChanged = true;
      }
      changes.engineKind = nextEngineKind!;
      changes.engineSessionId = null;
      changes.engineModel = null;
      changes.engineThinking = null;
      changes.enginePermissionMode = null;
      changes.notices = [];
      if (ledger.suggestions) {
        changes.suggestions = { seen: ledger.suggestions.seen };
      }
      changed = true;
    }
    if (patch.worktreeRoot !== undefined) {
      const normalized = patch.worktreeRoot && patch.worktreeRoot.trim() ? patch.worktreeRoot.trim() : null;
      if (normalized !== ledger.worktreeRoot) { changes.worktreeRoot = normalized; changed = true; }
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
      if (patch.expectedRevision !== ledger.revision) return { status: "conflict", message: "Bot 配置已在其他端更新" };
      const prior = ledger.codexWorkerPermissions;
      if (prior === undefined || Object.keys(prior).length !== Object.keys(permissions).length || Object.entries(permissions).some(([id, v]) => prior[id] !== v)) {
        changes.codexWorkerPermissions = { ...permissions };
        changed = true;
      }
    }
    let dispatchPoolChanged = false;
    if (patch.dispatchPool !== undefined) {
      if (patch.dispatchPool === null) {
        if (ledger.dispatchPool !== undefined && ledger.dispatchPool !== null) {
          changes.dispatchPool = null;
          dispatchPoolChanged = true;
          changed = true;
        }
      } else {
        const parsedPool = BotDispatchPoolConfigSchema.safeParse(patch.dispatchPool);
        if (!parsedPool.success) {
          return { status: "error", message: "无效的可调度 Agent/模型池配置" };
        }
        const normalizedPool = normalizeDispatchPoolConfig(parsedPool.data) ?? null;
        if (JSON.stringify(normalizedPool) !== JSON.stringify(ledger.dispatchPool ?? null)) {
          changes.dispatchPool = normalizedPool;
          dispatchPoolChanged = true;
          changed = true;
        }
      }
    }
    if (!changed && !nextDirs) return { status: "unchanged" };
    if (nextDirs) changes.projectDirs = nextDirs;
    if (nextDirs || changes.enabled === false || changes.lookAroundEnabled === false || engineKindChanged) {
      this.#conversation++;
      if (ledger.suggestions) changes.suggestions = { seen: ledger.suggestions.seen };
    }
    if (internalChanged) await this.#saveInternalState(internal);
    if (boundaryChanged || changes.allowApprovalDelegation !== undefined || engineKindChanged || dispatchPoolChanged) this.#authorizationEpoch++;
    if (engineKindChanged) {
      if (this.#ensuringAdapter) {
        await this.#ensuringAdapter.catch(() => undefined);
      }
      this.#deliveredBaseline = null;
      if (this.#activeAdapter !== this.#orbisAdapter) {
        await this.#activeAdapter.close().catch(() => undefined);
      } else if (this.#coreEngine.isRunning()) {
        await this.#coreEngine.abort().catch(() => undefined);
      }
    }
    const watches = ledger.items.filter(i => i.origin === "watched");
    if (nextDirs && watches.length && this.#callbacks) {
      const sessions = await this.#callbacks.listSessions();
      const updates = new Map(watches.map(i => [i, this.#currentWatch(i, sessions)]));
      await this.#commitLedger(ledger, changes, items => items.flatMap(i => updates.has(i) ? updates.get(i) ?? [] : i));
    } else {
      await this.#commitLedger(ledger, changes);
    }
    if (engineKindChanged) {
      this.#engineSessionGeneration++;
      this.#activeAdapter = this.#buildAdapterFor(nextEngineKind!, ledger);
      this.#activeEngineKind = nextEngineKind!;
      this.#activeAdapterBuiltWithoutHost = nextEngineKind! !== "orbis" && this.#callbacks === undefined;
    }
    if (changes.enabled === false && !this.#externalOrchestrationEnabled) this.#clearEdges();
    return { status: "applied", ...(engineKindChanged ? { engineKindChanged: true } : {}) };
  }

  async resetSession(): Promise<{ status: HostBotResultStatus; snapshot: HostBotSnapshot }> {
    const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
    await this.ensureEngineAdapter();
    // Clear the binding on the same queue as session_bound. A write already
    // in flight finishes first; one queued with the old generation is ignored.
    await this.#queueLedgerWrite(async () => {
      if (this.#retireEngineSessionId(internal, ledger.engineSessionId)) {
        await this.#saveInternalState(internal);
      }
      const id = ledger.enabled ? this.runtimeId : null;
      await this.#commitLedger(ledger, {
        engineSessionId: null, runtimeId: id, sessionId: id, notices: [], asyncDecisions: [],
        ...(ledger.suggestions ? { suggestions: { seen: ledger.suggestions.seen } } : {}),
      });
      this.#inTurnConsumedDecisionIds.clear();
      this.#rescheduleDecisionExpiry(ledger);
      this.#engineSessionGeneration++;
      this.#conversation++;
      this.#deliveredBaseline = null;
    });
    // The backend may itself read/write the ledger or start a fresh probe.
    if (this.#callbacks?.resetForemanSession) await this.#callbacks.resetForemanSession(this.#botId);
    else await this.#activeAdapter.resetSession();
    const snapshot = await this.read();
    this.#notify(snapshot);
    return { status: "applied", snapshot };
  }

  async dismissItem(input: {
    itemId?: string;
    clearCompleted?: boolean;
  }): Promise<{ status: HostBotResultStatus; snapshot: HostBotSnapshot }> {
    if (input.clearCompleted) {
      const res = await this.#manageWorkbench({ action: "clear_finished" });
      return { status: res.hiddenItemIds.length > 0 ? "applied" : "unchanged", snapshot: await this.read() };
    }
    const targetId = input.itemId?.trim();
    if (!targetId) return { status: "unchanged", snapshot: await this.read() };
    const [ledger, internal] = await Promise.all([this.#loadLedgerWithWatches(), this.#loadInternalState()]);
    const item = ledger.items.find(i => i.id === targetId);
    if (!item || !this.#canManageItem(ledger, item)) return { status: "unchanged", snapshot: await this.read() };
    if (item.origin === "watched" && !this.#isItemWorkbenchTerminal(item)) {
      ledger.items = ledger.items.filter(i => i !== item);
      await this.#saveLedger(ledger);
      const snapshot = await this.read();
      this.#notify(snapshot);
      return { status: "applied", snapshot };
    }
    const res = await this.#hideWorkbenchItem(ledger, internal, item, Date.now());
    if (!res.hidden) {
      if (res.internalDirty) await this.#saveInternalState(internal);
      return { status: "unchanged", snapshot: await this.read() };
    }
    if (res.internalDirty) await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
    else await this.#saveLedger(ledger);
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
    if (!ledger.enabled) return { status: "error", message: "Bot 当前已停用", snapshot: await this.read() };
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
      if (rawPrompt) await cb.submitForemanPrompt?.(this.#botId, rawPrompt, { directOwner: true });
    } else {
      const adapter = await this.ensureEngineAdapter();
      if (adapter.kind === "orbis") {
        await this.#coreEngine.probeModel().catch(() => null);
      }
      if (rawPrompt) {
        const expandedPrompt = await this.expandSkillPrompt(rawPrompt);
        if (adapter.kind === "orbis") {
          await this.#coreEngine.setThinkingLevel(ledger.thinkingLevel ?? "medium");
        }
        await this.promptFromOwner(rawPrompt, expandedPrompt);
        await this.#reconcileBotDiskAfterTurn(ledger);
      }
    }
    const activated: HostBotActivatedTarget = { sessionId: this.runtimeId, runtimeId: this.runtimeId };
    const snapshot = await this.read();
    this.#notify(snapshot);
    return { status: "applied", activated, snapshot };
  }

  async #checkWorkerPermissionScope(ledger: PersistedBotLedger, repoPath: string, cwd: string): Promise<void> {
    const dirs = ledger.projectDirs ?? [];
    const repo = realpathSync(repoPath);
    const target = realpathSync(cwd);
    const inside = (path: string, root: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
    const bound = (path: string) => dirs.some(dir => inside(path, this.#canonicalPrimaryPath(dir)));
    if (!isAbsolute(repoPath) || !isAbsolute(cwd) || (dirs.length && !bound(repo))
      || this.#isInsideBotHome(repo) || this.#isInsideBotHome(target)) {
      throw new BotError("Codex 子会话目录不在当前项目范围内");
    }
    if (target === repo || bound(target)) return;
    const worktrees = this.#canonicalPrimaryPath(ledger.worktreeRoot || join(dirname(repoPath), "worktrees"));
    const common = async (dir: string) => realpathSync((await execFileAsync("git", ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"], { timeout: 2_000 })).stdout.trim());
    if (!inside(target, worktrees) || await common(repo) !== await common(target)) {
      throw new BotError("Codex 子会话工作树不属于当前项目");
    }
  }

  async #buildWorkerLaunchConfig(
    ledger: PersistedBotLedger,
    agentKind: AgentKind,
    repoPath: string,
    cwd: string,
    requested: WorkerSelection | undefined,
    readOnly: boolean,
    launchPermissions?: Record<string, string>,
  ): Promise<{ effectiveConfig?: SessionConfigurationValues; savedCodexPermissionIds: string[]; checkPermission?: () => void }> {
    let effectiveConfig: SessionConfigurationValues | undefined = requested ? workerSelection(requested) : undefined;
    const savedCodexPermissionIds: string[] = [];
    let checkPermission: (() => void) | undefined;
    if (launchPermissions && !isCodexKind(agentKind)) effectiveConfig = { ...effectiveConfig, permissions: launchPermissions };
    const stored = ledger.codexWorkerPermissions;
    if (isCodexKind(agentKind)) {
      const preset: Record<string, string> = { ...(stored ?? DEFAULT_CODEX_WORKER_PERMISSIONS), ...launchPermissions };
      if (stored && !validCodexWorkerPermissions(stored, true)) throw new BotError("Codex 子会话权限预设已失效，请重新选择");
      const permissions: Record<string, string> = {};
      for (const [id, value] of Object.entries(preset)) {
        if (readOnly && id === "sandbox") continue;
        if (value === SAVED_CODEX_PERMISSION) savedCodexPermissionIds.push(id);
        else permissions[id] = value;
      }
      if (readOnly) permissions.sandbox = "readOnly";
      if (Object.keys(permissions).length) effectiveConfig = { ...effectiveConfig, permissions };
    }
    if (isCodexKind(agentKind) || launchPermissions) {
      const dirs = ledger.projectDirs;
      const root = ledger.worktreeRoot;
      const resolvedCwd = realpathSync(cwd);
      checkPermission = () => {
        if (this.#disposed || ledger.codexWorkerPermissions !== stored || dirs !== ledger.projectDirs
          || root !== ledger.worktreeRoot || realpathSync(cwd) !== resolvedCwd) {
          throw new BotError("Bot 权限或项目范围已变更，请重新派发");
        }
      };
      await this.#checkWorkerPermissionScope(ledger, repoPath, cwd);
    }
    return {
      ...(effectiveConfig ? { effectiveConfig } : {}),
      savedCodexPermissionIds,
      ...(checkPermission ? { checkPermission } : {}),
    };
  }

  async #collectRelatedHandoffSection(
    ledger: PersistedBotLedger,
    internal: PersistedBotInternalState,
    relatedItemIds: readonly string[] | undefined,
    relation?: TopologyRelation,
  ): Promise<string> {
    if (!relatedItemIds?.length || relation === "compare") return "";
    const inputs: Parameters<typeof buildRelatedHandoffSection>[0][number][] = [];
    for (const relId of relatedItemIds) {
      const relItem = ledger.items.find((i) => i.id === relId && this.#canManageItem(ledger, i));
      if (!relItem) continue;
      const relMeta = internal.itemMeta[relItem.id];
      let diffStatLines = relMeta?.diffStatLines;
      let changedFilesCount = relItem.changedFilesCount;
      let diffAdditions = relItem.diffAdditions;
      let diffDeletions = relItem.diffDeletions;
      if (
        !diffStatLines &&
        relItem.origin !== "watched" &&
        !relMeta?.readOnly &&
        existsSync(join(relItem.cwd, ".git"))
      ) {
        const detail = await readWorktreeDiffDetail(relItem.cwd, relMeta?.baseCommit);
        if (detail) {
          diffStatLines = detail.statLines;
          changedFilesCount ??= detail.files;
          diffAdditions ??= detail.additions;
          diffDeletions ??= detail.deletions;
        }
      }
      inputs.push({
        id: relItem.id,
        title: relItem.title,
        agentKind: relItem.agentKind,
        ...(relMeta?.relation ? { relation: relMeta.relation } : {}),
        summary: relMeta?.lastTurnOutput ?? relItem.summary,
        ...(diffStatLines?.length ? { diffStatLines } : {}),
        ...(changedFilesCount !== undefined ? { changedFilesCount } : {}),
        ...(diffAdditions !== undefined ? { diffAdditions } : {}),
        ...(diffDeletions !== undefined ? { diffDeletions } : {}),
      });
    }
    return buildRelatedHandoffSection(inputs, relation);
  }

  async #launchWorkerItem(
    ledger: PersistedBotLedger,
    internal: PersistedBotInternalState,
    spec: {
      id: string;
      orchestrator?: "bot" | "gemini_mcp";
      conversation?: number;
      title: string;
      repoPath: string;
      branch: string | null;
      explicitCwd: string | null;
      agentKind: AgentKind;
      readOnly?: boolean;
      relatedItemIds?: string[];
      dependsOn?: string[];
      relation?: TopologyRelation;
      configuration?: WorkerSelection;
      launch?: { permissions: Record<string, string>; binding: string };
      prompt: string;
    },
  ): Promise<BotDispatchItem> {
    const cb = this.#callbacks;
    if (!cb) throw new BotError("电脑端服务未就绪");
    const initialRoot = ledger.worktreeRoot;
    const activeItemCount = ledger.items.filter(i => !this.#isItemWorkbenchTerminal(i)).length;
    if (activeItemCount + this.#launchSlots >= MAX_ITEMS) {
      throw new BotError("同时进行中的任务已达上限，请先等待部分任务结束");
    }
    this.#launchSlots++;
    this.#preparingWorkers.add(spec.id);
    try {
      let targetCwd = spec.explicitCwd ?? spec.repoPath;
      let checkedWorktree = false;
      if (isCodexKind(spec.agentKind)) await this.#checkWorkerPermissionScope(ledger, spec.repoPath, spec.repoPath);
      this.#requireProjectScope(ledger, spec.repoPath, spec.explicitCwd);
      if (!spec.explicitCwd && spec.branch) {
        const wtRoot = ledger.worktreeRoot || join(dirname(spec.repoPath), "worktrees");
        targetCwd = await ensureGitWorktree(spec.repoPath, wtRoot, spec.branch);
        if (ledger.projectDirs?.length) {
          const gitDir = (cwd: string) => execFileAsync("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"], { timeout: 1_500 })
            .then(r => r.stdout.trim().split(/\r?\n/));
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

      const [baseCommit, handoffSection] = await Promise.all([
        existsSync(join(targetCwd, ".git")) ? readGitHeadCommit(targetCwd) : Promise.resolve(null),
        this.#collectRelatedHandoffSection(ledger, internal, spec.relatedItemIds, spec.relation),
      ]);
      const workerToken = randomBytes(12).toString("hex");
      const deliveredPrompt = renderWorkerDispatchPrompt({
        itemId: spec.id,
        targetCwd,
        repoPath: spec.repoPath,
        branch: spec.branch,
        ...(spec.readOnly ? { readOnly: true } : {}),
        ...(handoffSection ? { handoffSection } : {}),
        prompt: spec.prompt,
      });

      const { launch } = spec;
      const { effectiveConfig, savedCodexPermissionIds, checkPermission } = await this.#buildWorkerLaunchConfig(
        ledger, spec.agentKind, spec.repoPath, targetCwd, spec.configuration, Boolean(spec.readOnly), launch?.permissions,
      );
      const requireCurrent = () => {
        checkPermission?.();
        if (spec.conversation !== undefined && spec.conversation !== this.#conversation) throw new BotError("派单轮次已过期");
        if (this.#disposed || this.#callbacks !== cb || !this.#isWorkbenchActive(ledger)) throw new BotError("Bot 已停用");
        this.#requireProjectScope(ledger, spec.repoPath, spec.explicitCwd);
        if (!spec.explicitCwd && spec.branch && (initialRoot !== ledger.worktreeRoot || (ledger.projectDirs?.length && !checkedWorktree))) {
          throw new BotError("工作树范围已变更，请重试");
        }
      };

      const before = (await cb.listSessions()).map(({ runtimeId, sessionId, agentKind }) => ({ runtimeId, sessionId, agentKind }));
      await this.#ledgerTail;
      requireCurrent();

      const promptCommandId = spec.agentKind === "claude" && deliveredPrompt ? `bot:${randomBytes(16).toString("hex")}` : undefined;
      const activated = await cb.activateSession({
        ...(promptCommandId ? { promptCommandId } : {}),
        target: { type: "new", agentKind: spec.agentKind, cwd: targetCwd },
        purpose: "worker",
        requireCurrent,
        ...(effectiveConfig ? { configuration: effectiveConfig } : {}),
        ...(launch ? { launchPermissions: launch.permissions, launchBinding: launch.binding } : {}),
        ...(savedCodexPermissionIds.length ? { savedCodexPermissionIds } : {}),
      }).catch(async error => {
        if (error instanceof BotWorkerStartupError) {
          const now = Date.now();
          const failed: BotDispatchItem = {
            id: spec.id, title: spec.title, repoPath: spec.repoPath, cwd: targetCwd,
            branch: null, agentKind: spec.agentKind, sessionId: error.sessionId, runtimeId: error.runtimeId,
            ...(spec.orchestrator ? { orchestrator: spec.orchestrator } : {}),
            status: "failed", summary: error.message, pendingPrompt: null, createdAt: now, updatedAt: now,
          };
          await this.#queueLedgerWrite(() => this.#commitLedger(ledger, {}, items => this.#trimLedgerItems(ledger, [failed, ...items]).kept));
        }
        throw error;
      });

      const { agentKind, runtimeId, sessionId } = activated;
      if (!sessionId || !runtimeId || isBotRuntimeId(runtimeId) || isBotRuntimeId(sessionId) ||
          agentKind !== spec.agentKind || [...before, ...ledger.items].some(i => i.runtimeId === runtimeId || (i.agentKind === agentKind && i.sessionId === sessionId))) {
        throw new BotError("无法确认新工人会话身份");
      }

      const now = Date.now();
      const item: BotDispatchItem = {
        id: spec.id, title: spec.title, repoPath: spec.repoPath, cwd: targetCwd,
        branch: spec.branch, agentKind, sessionId, runtimeId, status: "running",
        ...(spec.orchestrator ? { orchestrator: spec.orchestrator } : {}),
        ...(activated.workerPermissionNotice ? { activitySummary: activated.workerPermissionNotice } : {}),
        summary: null, pendingPrompt: null, createdAt: now, updatedAt: now,
      };
      const blocked = activated.binding?.blocked;
      if (blocked) {
        item.status = "needs_you";
        item.pendingPrompt = blocked.slice(0, 1024);
        item.activitySummary = "等待原生配置确认，未发送首句";
      }
      recordActivity(item, blocked ? "配置受阻" : "已派发");
      if (activated.localWait && agentKind === "claude") {
        item.status = "needs_you";
        item.pendingPrompt = CLAUDE_LOCAL_WAIT;
      }

      const pending = launch ? { text: deliveredPrompt, permissions: launch.permissions } : deliveredPrompt;
      let registered = false;
      try {
        if (effectiveConfig && workerSelection(effectiveConfig) && !activated.binding) {
          throw new BotError("工人未确认指定模型或思考档，首句未发送");
        }
        const send = () => {
          requireCurrent();
          if (!this.#canManageItem(ledger, item) || item.runtimeId !== runtimeId || item.sessionId !== sessionId || item.status === "failed") {
            throw new BotError("工人身份、权限或状态已变更");
          }
          return {
            sent: blocked ? undefined : this.#sendFirstPrompt(ledger, internal, item, pending, {
              requireCurrent,
              ...(activated.binding ? { binding: activated.binding } : {}),
              runtimeId,
              agentKind,
              sessionId,
              expectedCwd: targetCwd,
              ...(promptCommandId ? { promptCommandId } : {}),
            }),
          };
        };
        const { result, droppedToClose } = await this.#queueLedgerWrite(async () => {
          requireCurrent();
          if (ledger.items.some(i => i.id === item.id)) throw new BotError("任务已登记");
          const { kept, dropped } = this.#trimLedgerItems(ledger, [item, ...ledger.items]);
          internal.itemMeta[item.id] = {
            ...(spec.orchestrator ? { orchestrator: spec.orchestrator } : {}),
            ...(activated.binding ? { binding: activated.binding } : {}),
            workerToken,
            taskPrompt: spec.prompt.slice(0, MAX_WORKER_PROMPT_CHARS),
            ...(baseCommit ? { baseCommit } : {}),
            ...(spec.readOnly ? { readOnly: true } : {}),
            ...(launch?.permissions ? { launchPermissions: launch.permissions } : {}),
            ...(spec.relatedItemIds?.length ? { relatedItemIds: spec.relatedItemIds } : {}),
            ...(spec.dependsOn?.length ? { dependsOn: spec.dependsOn } : {}),
            ...(spec.relation ? { relation: spec.relation } : {}),
            ...(promptCommandId ? { claudePrompt: { commandId: promptCommandId, localWait: !!activated.localWait } } : {}),
            ...(blocked ? { pendingWorkerPrompt: pending, neverStarted: true } : spec.prompt.trim() ? { awaitingTurnStart: true } : {}),
          };
          try {
            await this.#saveInternalState(internal);
            requireCurrent();
            await this.#commitLedger(ledger, {}, () => kept);
            registered = true;
          } catch (err) {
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
              if (old.origin !== "watched" && (old.runtimeId || old.sessionId)) droppedToClose.push({ ...old });
            }
            await this.#saveInternalState(internal);
          }
          return { result: send(), droppedToClose };
        });
        for (const old of droppedToClose) {
          if (await this.#closeDispatchedRuntime(old, { archive: true })) {
            await this.#queueLedgerWrite(async () => {
              if (this.#retireDispatchedItems(internal, [old])) await this.#saveInternalState(internal);
            });
          }
        }
        if (result.sent && !(await result.sent)) throw new BotError("工人任务未能送达");
        return item;
      } catch (error) {
        const closed = await cb.closeRuntime?.({ runtimeId, agentKind, sessionId, archive: false, freshWorkerOnly: true }).catch(() => false);
        if (registered || !closed) {
          await this.#queueLedgerWrite(async () => {
            if (registered && !ledger.items.includes(item)) return;
            if (registered) delete internal.itemMeta[item.id];
            const failed: BotDispatchItem = {
              ...item,
              status: "failed",
              branch: null,
              updatedAt: Date.now(),
              summary: closed ? "任务未送达，已关闭新工人" : "任务未送达，未确认新工人已关闭",
            };
            await this.#commitLedger(ledger, {}, items => this.#trimLedgerItems(ledger, [failed, ...items.filter(i => i !== item)]).kept);
            if (registered) await this.#saveInternalState(internal);
          });
        }
        throw error;
      }
    } finally {
      this.#preparingWorkers.delete(spec.id);
      this.#launchSlots--;
    }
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
      if (from === -1 || to === -1 || to < from) return { error: "行区间 range 无效或已过期，请先调用 memory_show 获取最新行引用" };
      for (const entry of snapshot.slice(from, to + 1)) picked.set(entry.ref, entry);
    }
    const refTokens = (spec.refs ?? []).flatMap((r) => r.split(/[\s,]+/).map((t) => t.trim()).filter(Boolean));
    for (const token of refTokens) {
      const hit = byRef.get(token.toLowerCase());
      if (!hit) return { error: `行引用 '${token}' 无效或已过期，请先调用 memory_show 获取最新行引用` };
      picked.set(hit.ref, hit);
    }
    for (const rawEntry of spec.entries ?? []) {
      const needle = rawEntry.trim();
      if (!needle) continue;
      if (/^L\d+#[0-9a-f]{4}(?:[\s,]+L\d+#[0-9a-f]{4})*$/i.test(needle)) {
        for (const token of needle.split(/[\s,]+/).filter(Boolean)) {
          const hit = byRef.get(token.toLowerCase());
          if (!hit) return { error: `行引用 '${token}' 无效或已过期，请先调用 memory_show 获取最新行引用` };
          picked.set(hit.ref, hit);
        }
        continue;
      }
      const wantedKey = memoryFactKey(needle);
      const exactFactHits = wantedKey ? snapshot.filter((entry) => memoryFactKey(entry.raw) === wantedKey) : [];
      if (exactFactHits.length > 0) {
        for (const hit of exactFactHits) picked.set(hit.ref, hit);
        continue;
      }
      const subHits = snapshot.filter((entry) => entry.raw.includes(needle));
      if (subHits.length === 0) return { error: `未在 MEMORY.md 中找到匹配项: ${needle}` };
      if (subHits.length > 1) {
        return { error: `"${needle}" 匹配到 ${subHits.length} 条记忆，请先调用 memory_show 并改用精确行引用（如 ${subHits.slice(0, 5).map((h) => h.ref).join(", ")}）` };
      }
      picked.set(subHits[0]!.ref, subHits[0]!);
    }
    const lines = [...picked.values()];
    if (lines.length === 0) return { error: "没有匹配到目标记忆行，请先调用 memory_show 获取 L<n>#<hash>" };
    return { lines };
  }

  async #reconcileBotDiskAfterTurn(ledger: PersistedBotLedger): Promise<boolean> {
    const internal = await this.#loadInternalState();
    const files = await this.#readHomeFiles();
    let internalChanged = false;
    let diskChanged = false;
    const guard = applyReaddGuard({ memory: files.memory, forgotten: internal.forgotten });
    if (guard.strippedLines.length > 0) {
      await appendArchiveLines(this.#homeDir, "readd-blocked", guard.strippedLines);
      await writeAtomicFile(this.#memoryPath, guard.cleanedMemory, 0o600);
      diskChanged = true;
      internalChanged = true;
    }
    if (guard.nextForgotten.length !== internal.forgotten.length) internalChanged = true;
    internal.forgotten = guard.nextForgotten;
    if (internalChanged) await this.#saveInternalState(internal);
    if (diskChanged) await this.#saveLedger(ledger);
    return diskChanged;
  }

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

  async #publish(ledger: PersistedBotLedger, kind: BotNotice["kind"], subject: string, key: string, text: string,
    current?: () => boolean) {
    const id = eventKey(this.#botId, kind, subject, key);
    await this.#queueLedgerWrite(async () => {
      if (this.#disposed || !ledger.enabled || current?.() === false || ledger.notices?.some(n => n.id === id)) return;
      const notice = { id, kind, subject, text, timestamp: Date.now() };
      const notices = [...(ledger.notices ?? []), notice].slice(-MAX_PENDING_NOTICES);
      await this.#commitLedger(ledger, { notices, ...(ledger.suggestions?.pending ? { suggestions: { seen: ledger.suggestions.seen } } : {}) },
        undefined, undefined, { current });
      if (!this.#disposed && ledger.enabled && current?.() !== false) this.#callbacks?.publishBotNotice?.(this.#botId, notice);
    });
  }

  /**
   * Autonomous LLM wakeup (ADR-0114): when a worker finishes or a wait fires, wake the Bot LLM
   * via `submitForemanPrompt` so it can verify real Git/test facts and orchestrate the next step.
   * Falls back to a concise notice when no live foreman backend is attached.
   */
  async #wakeOrPublish(
    ledger: PersistedBotLedger,
    kind: BotNotice["kind"],
    subject: string,
    key: string,
    displayText: string,
    wakeupPrompt: string,
    current?: () => boolean,
  ): Promise<void> {
    if (this.#disposed || !ledger.enabled || current?.() === false) return;
    const cb = this.#callbacks;
    if (cb?.submitForemanPrompt) {
      const engineKind: BotEngineKind = ledger.engineKind ?? "orbis";
      let canWake = false;
      if (engineKind === "orbis") {
        const model = await this.#coreEngine.resolveModel(ledger.modelId).catch(() => null);
        canWake = Boolean(model?.ready);
      } else {
        const opt = cb.availableEngines?.().find((e) => e.kind === engineKind);
        if (opt) {
          canWake = opt.ready;
        } else {
          const adapter = await this.ensureEngineAdapter();
          const cached = adapter.getCachedCapabilities();
          canWake = cached.ready || (await adapter.getCapabilities().catch(() => cached)).ready;
        }
      }
      if (this.#disposed || !ledger.enabled || current?.() === false) return;
      if (canWake) {
        const woke = await cb
          .submitForemanPrompt(this.#botId, [wakeupPrompt, BOT_BACKGROUND_REPLY_RULE, BOT_DECISION_RULE].join("\n"), { displayText, silentTrigger: true })
          .catch(() => false);
        if (woke) return;
      }
    }
    await this.#publish(ledger, kind, subject, key, displayText, current);
  }

  async #recoverEvents() {
    const ledger = await this.#loadLedger();
    this.#syncProgress(ledger);
    for (const item of ledger.items) {
      if (!item.runtimeId || (item.status !== "running" && item.status !== "needs_you")) continue;
      await this.observeRuntimeUpdate({ runtimeId: item.runtimeId, sessionId: item.sessionId, reconcileApprovals: true });
      if ((await this.#loadInternalState()).itemMeta[item.id]?.finished && this.#callbacks?.runtimeStatus(item.runtimeId, item.sessionId) === "idle") {
        await this.observeRuntimeUpdate({ runtimeId: item.runtimeId, sessionId: item.sessionId, status: "idle" });
      }
    }
  }

  async #commitEvent(ledger: PersistedBotLedger, internal: PersistedBotInternalState, item: BotDispatchItem, current?: () => boolean) {
    if (current?.() === false) return;
    item.updatedAt = Date.now();
    await this.#saveInternalState(internal);
    if (current?.() === false) return;
    await this.#saveLedger(ledger, current);
    if (current?.() === false) return;
    const snapshot = await this.read();
    if (current?.() !== false) this.#notify(snapshot);
  }

  async #bounded<T>(task: () => Promise<T>, timeoutMs = this.#backgroundTimeoutMs): Promise<T | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        task().catch(() => undefined),
        new Promise<undefined>(done => {
          timer = setTimeout(() => done(undefined), timeoutMs);
          timer.unref?.();
        }),
      ]);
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
    this.#cancelTurnSummary(item.id);
    const meta = internal.itemMeta[item.id];
    if (!meta) return;
    delete meta.pendingTurnSummary;
    delete meta.finished;
    delete meta.approval;
    delete meta.activeQuestion;
  }

  #waitingHint(item: BotDispatchItem) {
    const watch = item.runtimeId && this.#progress.get(item.runtimeId);
    return watch && watch.item === item && watch.visible && item.status === "running";
  }

  #syncProgress(ledger: PersistedBotLedger) {
    if (this.#disposed || !this.#isWorkbenchActive(ledger) || !this.#callbacks) return;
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
        const turnId = this.#internalCache?.itemMeta[item.id]?.turnId;
        watch = new WorkerProgress(item, item.sessionId, item.round ?? 1, turnId, () => {
          const meta = this.#internalCache?.itemMeta[item.id];
          return this.#disposed || !this.#isWorkbenchActive(ledger) || item.status !== "running" || !!item.pendingAction ||
            !!item.pendingPrompt || !!meta?.approval || !!meta?.activeQuestion || !!meta?.finished ||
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

  #afterEdge(item: BotDispatchItem, meta: PersistedItemMeta, kind: WorkerEdge, check: () => Promise<void>) {
    const timers = this.#edgeTimers.get(item) ?? new Map<WorkerEdge, ReturnType<typeof setTimeout>>();
    if (this.#disposed || timers.has(kind)) return;
    const { runtimeId, sessionId, round } = item;
    const turnId = kind === "approval" ? undefined : meta.turnId;
    const timer = setTimeout(() => {
      void this.#serialize(async () => {
        if (timers.get(kind) !== timer) return;
        this.#cancelEdges(item, kind);
        const ledger = this.#ledgerCache;
        if (this.#disposed || !this.#isWorkbenchActive(ledger) || !ledger!.items.includes(item) ||
            this.#internalCache?.itemMeta[item.id] !== meta || meta.activeQuestion ||
            item.runtimeId !== runtimeId || item.sessionId !== sessionId || item.round !== round ||
            (turnId !== undefined && meta.turnId !== turnId) ||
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
    if (meta.orchestrator === "gemini_mcp") return;
    const binding = meta.approval;
    if (binding?.phase !== "manual") return;
    const key = binding.key;
    const remind = () => this.#publish(ledger, "decision", item.id, binding.noticeKey ?? key, `任务 ${item.id} 有待处理请求，请在工作台或子会话核对。`);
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
    const paused = meta.interrupted && meta.awaitingTurnStart;
    item.status = paused ? "needs_you" : "running";
    item.pendingAction = null;
    item.pendingPrompt = paused ? INTERRUPTED_PROMPT : null;
  }

  async #manual(ledger: PersistedBotLedger, internal: PersistedBotInternalState, item: BotDispatchItem,
    req?: BotPendingApproval, notify = true, pendingPrompt?: string | null) {
    const meta = internal.itemMeta[item.id];
    const binding = meta?.approval;
    if (!binding || !meta) return;
    this.#cancelEdges(item, "idle");
    binding.phase = "manual";
    item.status = "needs_you";
    const title = req?.title || pendingPrompt || "等待确认";
    const prompt = req?.description ? `${title}\n${req.description}` : title;
    item.pendingPrompt = prompt.slice(0, 512);
    const action: NonNullable<BotDispatchItem["pendingAction"]> = {
      requestId: `act-${binding.key}`, kind: "approval", title: title.slice(0, 256),
      prompt: prompt.slice(0, 2048), createdAt: Date.now(),
      options: req?.kind === "select" ? (req.options ?? []).slice(0, 8).map(o => ({
        id: o.value, label: o.label.slice(0, 160), ...(o.description ? { description: o.description.slice(0, 256) } : {}),
      })) : req?.kind === "confirm" ? [
        { id: "approve_once", label: "批准", tone: "primary" },
        { id: "reject", label: "驳回", tone: "danger" },
      ] : [],
    };
    item.pendingAction = action;
    recordActivity(item, "待审批");
    await this.#commitEvent(ledger, internal, item);
    if (meta.orchestrator === "gemini_mcp") return;
    if (req && !requiresOriginalRequest(req) && ledger.allowApprovalDelegation && this.#canManageItem(ledger, item)) {
      const request = { itemId: item.id, actionRequestId: action.requestId, kind: req.kind, toolName: req.toolName,
        title, description: req.description, options: req.kind === "select" ? req.options : action.options };
      await this.#wakeOrPublish(ledger, "decision", item.id, binding.key, `任务 ${item.id} 待审批：${title}`,
        `[后台事件：工人审批] 以下是请求数据：${JSON.stringify(request)}。结合任务上下文调用 resolve_approval 处理，或交给用户决定。`);
    } else if (notify) {
      await this.#remindApproval(ledger, internal, item, meta, req);
    }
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
      !meta.handled?.includes(requestKey(r.requestId)) && !meta.handled?.includes(approvalKey(item, r)));
    const pending = remaining?.find(r => r.requestId === old?.requestId);
    if (old && pending && old.key !== approvalKey(item, pending)) {
      const notify = old.phase !== "manual" || !notice;
      if (notice && noticeKey) old.noticeKey = noticeKey;
      this.#cancelEdges(item, "approval");
      old.key = approvalKey(item, pending);
      old.extensionId = pending.extensionId;
      await this.#manual(ledger, internal, item, pending, notify);
      return;
    }
    if (old && pending && old.requestId !== update.resolvedId) {
      if (old.phase === "manual") {
        if (!notice && !ledger.allowApprovalDelegation) await this.#remindApproval(ledger, internal, item, meta, pending);
        return;
      }
      return this.#manual(ledger, internal, item, pending);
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
      if (!req) {
        if (meta.finished) {
          return this.#finishObservedTurn(ledger, internal, item, meta, Boolean(meta.finished.failed), meta.finished.summary);
        }
        await this.#commitEvent(ledger, internal, item);
      }
    }
    if (!req && old) return;
    if (!req && (requests?.length || (!update.pendingPrompt && !update.requestId) ||
        (requests && this.#callbacks?.runtimeStatus(item.runtimeId, item.sessionId) !== "needs_you") ||
        (update.requestId && meta.handled?.includes(requestKey(update.requestId))))) return;
    const key = req ? approvalKey(item, req) : eventKey(item.id, item.round, update.requestId ?? "unavailable");
    meta.approval = { key, requestId: req?.requestId ?? update.requestId ?? "", extensionId: req?.extensionId ?? "", phase: "manual" };
    if (notice && noticeKey && Date.now() - notice.timestamp < EDGE_MS.approval) meta.approval.noticeKey = noticeKey;
    await this.#manual(ledger, internal, item, req, true, update.pendingPrompt);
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
    // Bind the observation before it waits for #events. Capturing this in the
    // queued callback would let a completion borrow the next turn's generation.
    const queuedItem = this.#ledgerCache?.items.find(i => i.runtimeId === update.runtimeId) ??
      this.#ledgerCache?.items.find(i => update.sessionId && i.sessionId === update.sessionId && i.agentKind === update.agentKind);
    const queuedMeta = queuedItem && this.#internalCache?.itemMeta[queuedItem.id];
    let generation = queuedMeta ? this.#turnSummaryGeneration.get(queuedMeta) ?? 0 : 0;
    if (update.turnStarted && update.turnId && !this.#disposed && this.#isWorkbenchActive(this.#ledgerCache) && queuedItem && queuedMeta &&
        (!update.agentKind || queuedItem.agentKind === update.agentKind) && (!update.sessionId || queuedItem.sessionId === update.sessionId) &&
        (!update.cwd || queuedItem.cwd === update.cwd) && queuedMeta.turnId !== update.turnId && !queuedMeta.previousTurns?.includes(update.turnId)) {
      this.#turnSummaryGeneration.set(queuedMeta, ++generation);
    }
    const unbound = !queuedMeta && update.turnStarted && update.turnId && !isBotRuntimeId(update.runtimeId) ? { ...update } : undefined;
    if (unbound) this.#unboundTurnStarts.add(unbound);
    return this.#serialize(async () => {
      if (unbound) this.#unboundTurnStarts.delete(unbound);
      if (this.#disposed || isBotRuntimeId(update.runtimeId)) return;
      const ledger = await this.#loadLedgerWithWatches();
      const match = ledger.items.find(i => i.runtimeId === update.runtimeId) ?? ledger.items.find(i =>
        !!update.sessionId && update.sessionId === i.sessionId && update.agentKind === i.agentKind &&
        (i.origin === "watched" || !i.runtimeId || (update.online && update.cwd === i.cwd && this.#callbacks?.runtimeStatus(i.runtimeId, null) === "offline")));
      if (!this.#isWorkbenchActive(ledger) || !match || (update.agentKind && match.agentKind !== update.agentKind)) return;
      if (match.origin !== "watched" && update.sessionId && match.sessionId && match.sessionId !== update.sessionId) return;

      let item = match;
      if (match.origin === "watched" && (update.cwd !== undefined || update.sessionId !== undefined)) {
        const refreshed = await this.#queueLedgerWrite(async () => {
          const current = ledger.items.find(i => i.id === match.id);
          if (!current || !this.#callbacks) return null;
          const next = this.#currentWatch(current, await this.#callbacks.listSessions());
          if (next !== current) await this.#commitLedger(ledger, {}, items => items.flatMap(i => i === current ? next ?? [] : i));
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

      if (update.turnCompleted) {
        if ((queuedMeta && queuedMeta !== meta) || generation !== (this.#turnSummaryGeneration.get(meta) ?? 0)) return;
        // The queue now has a concrete, scope-checked identity. Later starts
        // that arrived before recovery must fence this completion as well.
        for (const start of this.#unboundTurnStarts) {
          if (!start.turnId || start.turnId === update.turnId || meta.previousTurns?.includes(start.turnId)) continue;
          if ((start.agentKind && start.agentKind !== item.agentKind) || (start.sessionId && start.sessionId !== item.sessionId) ||
              (start.cwd && start.cwd !== item.cwd)) continue;
          if (start.runtimeId === item.runtimeId || (start.sessionId && start.sessionId === item.sessionId &&
              start.agentKind === item.agentKind && (item.origin === "watched" || !item.runtimeId))) return;
        }
      }

      // Blocked initial configuration: never treat idle as completion; clear dead runtimeId for clean recreation.
      if (meta.pendingWorkerPrompt || meta.binding?.blocked) {
        if (update.turnId && (update.turnStarted || update.turnCompleted)) {
          // An external turn means this is no longer a provably empty worker.
          meta.turnId = update.turnId;
          await this.#saveInternalState(internal);
          return;
        }
        if ((update.status === "offline" || update.status === "error") && item.runtimeId === update.runtimeId) {
          item.runtimeId = null;
          item.activitySummary = "配置待确认（原空会话已离线，可通过 retry_worker_configuration 自动重建）";
          await this.#commitEvent(ledger, internal, item);
        }
        return;
      }
      if (update.turnId && meta.previousTurns?.includes(update.turnId)) return;
      if (meta.interrupted && meta.awaitingTurnStart && update.turnCompleted) return;

      // Auto-unhide & rebind when a finished/hidden worker comes back online; only flip status on genuine new activity.
      if (item.status === "completed" || item.status === "failed") {
        const isOnlineEvent = update.status !== "offline" && update.status !== "error" &&
          (update.online === true || update.status === "idle" || update.status === "running");
        const rebound = isOnlineEvent && (item.runtimeId !== update.runtimeId || (!item.sessionId && Boolean(update.sessionId)));
        const shouldUnhideOnline = item.origin === "watched"
          ? Boolean(update.online && rebound)
          : isOnlineEvent;
        const unhidden = shouldUnhideOnline && this.#unhideWorkbenchItem(ledger, item.id);
        if (rebound) {
          this.#cancelEdges(item);
          item.runtimeId = update.runtimeId;
          if (update.sessionId) item.sessionId = update.sessionId;
        }
        const canReactivate = !(meta.stopped && item.origin !== "watched") && !(item.origin !== "watched" && item.status === "failed");
        const hasNewTurn = canReactivate && Boolean(update.turnStarted && update.turnId && meta.turnId !== update.turnId && !meta.previousTurns?.includes(update.turnId));
        const hasNewApproval = canReactivate && Boolean(item.origin === "watched" && update.pendingPrompt);
        if (hasNewTurn || hasNewApproval) {
          this.#cancelAutoRelease(item.id);
          this.#cancelTurnSummary(item.id);
          delete meta.pendingTurnSummary;
          item.summary = null;
          delete meta.autoReleaseAt;
          item.round = Math.min(99, (item.round ?? 1) + 1);
          item.status = hasNewApproval && !hasNewTurn ? "needs_you" : "running";
          this.#unhideWorkbenchItem(ledger, item.id);
        } else {
          if (rebound || unhidden) {
            if (item.origin !== "watched" && item.runtimeId && this.#autoReleaseMs > 0 && !this.#autoReleaseTimers.has(item.id)) {
              meta.autoReleaseAt = Date.now() + this.#autoReleaseMs;
              this.#scheduleAutoRelease(item.id, this.#autoReleaseMs);
            }
            await this.#commitEvent(ledger, internal, item);
          }
          const pending = meta.pendingTurnSummary;
          if (pending && update.turnCompleted && update.turnId === pending.turnId && update.status !== "error") {
            // Coalesce repeated patches; do not spend the retry budget before the native flush.
            this.#scheduleTurnSummary(ledger, internal, item, meta);
          }
          return;
        }
      }
      if (item.status !== "running" && item.status !== "needs_you") return;

      if (item.runtimeId !== update.runtimeId || (!item.sessionId && update.sessionId)) {
        this.#cancelEdges(item);
        item.runtimeId = update.runtimeId;
        if (update.sessionId) item.sessionId = update.sessionId;
        await this.#commitEvent(ledger, internal, item);
      }

      // Claude native evidence handling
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
          return this.#finishObservedTurn(ledger, internal, item, meta, true, failure ?? "Claude Code 执行失败，请检查电脑端", undefined, generation);
        }
        if (update.claude) {
          if (prompt?.turnId) delete meta.awaitingTurnStart;
          if (update.claude.type === "finished" && update.claude.turnId === prompt?.turnId && update.claude.answered && update.claude.summary) {
            const redactedClaude = workerDisplayText(update.claude.summary.trim(), meta);
            meta.lastTurnOutput = redactedClaude.slice(0, MAX_WORKER_PROMPT_CHARS);
            prompt.summary = clipTranscriptText(redactedClaude, 1024);
          }
          await this.#saveInternalState(internal);
        }
        if (meta.activeQuestion) return;
        if (update.localWait !== undefined && update.pendingPrompt === null && !update.turnCompleted && meta.approval?.requestId === "") {
          this.#clearApproval(item, meta);
        }
        if (update.reconcileApprovals || update.pendingPrompt || update.pendingPrompt === null) {
          await this.#routeApproval(ledger, internal, item, meta, update);
        }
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
          return this.#finishObservedTurn(ledger, internal, item, meta, false, prompt.report?.summary || prompt.summary, undefined, generation, meta.lastTurnOutput);
        }
        return;
      }

      if (meta.activeQuestion && update.status !== "error") return;
      if ((update.turnStarted || (!meta.turnId && update.status === "running")) && update.turnId && update.turnId !== meta.turnId) {
        this.#cancelEdges(item, meta.approval ? "idle" : undefined);
        meta.previousTurns = previousWorkerTurns(meta);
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
      if (update.turnCancelled && update.turnId) {
        this.#cancelEdges(item, meta.approval ? "idle" : undefined);
        awaitNextWorkerTurn(meta, update.turnId);
        if (!meta.approval && !item.pendingAction) {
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
        delete meta.activeQuestion;
        item.pendingAction = null;
        return this.#finishObservedTurn(ledger, internal, item, meta, true, update.lastAssistantSummary, undefined, generation);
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
      if ((update.status === "running" || update.turnStarted) && !(meta.interrupted && meta.awaitingTurnStart)) {
        this.#cancelEdges(item, "idle");
        this.#sawRunning.add(item);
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
        const rawText = update.lastAssistantSummary?.trim() || "";
        if (rawText) {
          meta.lastTurnOutput = workerDisplayText(rawText, meta).slice(0, MAX_WORKER_PROMPT_CHARS);
        }
        const summary = clipTranscriptText(workerDisplayText(rawText, meta), 1024) || meta.finished?.summary || "";
        const running = update.status === "running" || this.#callbacks?.runtimeStatus(item.runtimeId, item.sessionId) === "running";
        if (!running && !this.#sawRunning.has(item) && !meta.finished && !this.#edgeTimers.get(item)?.has("idle")) {
          return this.#finishObservedTurn(ledger, internal, item, meta, false, summary, update.turnId, generation, meta.lastTurnOutput);
        }
        if (meta.finished?.summary !== summary || meta.finished?.completedTurnId !== update.turnId) {
          meta.finished = { summary, ...(update.turnId ? { completedTurnId: update.turnId } : {}) };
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
        if (this.#disposed || !this.#isWorkbenchActive(ledger) || meta.approval || item.status !== "running" ||
            this.#callbacks?.runtimeStatus(item.runtimeId, item.sessionId) !== "idle") return;
        await this.#finishObservedTurn(ledger, internal, item, meta, false, meta.finished?.summary, meta.finished?.completedTurnId, generation, meta.lastTurnOutput);
      });
    });
  }

  // Pending work survives a crash only for a still-authorized completed round.
  // Explicit shutdown/disable discards it rather than reviving stale notifications.
  async #pruneTurnSummaries(ledger: PersistedBotLedger | undefined, internal: PersistedBotInternalState): Promise<void> {
    let changed = false;
    for (const [id, meta] of Object.entries(internal.itemMeta)) {
      const pending = meta.pendingTurnSummary;
      if (!pending) continue;
      const item = ledger?.items.find(i => i.id === id);
      if (!this.#disposed && this.#isWorkbenchActive(ledger) && item && !meta.stopped && !item.summary && item.status === "completed" &&
          this.#canManageItem(ledger!, item) && item.sessionId === pending.sessionId && item.cwd === pending.cwd &&
          meta.turnId === pending.turnId && (item.round ?? 1) === pending.round) continue;
      this.#cancelTurnSummary(id);
      delete meta.pendingTurnSummary;
      changed = true;
    }
    if (changed) await this.#saveInternalState(internal);
  }

  #turnGuard(ledger: PersistedBotLedger, item: BotDispatchItem, meta: PersistedItemMeta, generation: number) {
    const { round, sessionId, cwd } = item;
    const { turnId } = meta;
    return () => !this.#disposed && this.#isWorkbenchActive(ledger) && this.#internalCache?.itemMeta[item.id] === meta &&
      (this.#turnSummaryGeneration.get(meta) ?? 0) === generation && this.#canManageItem(ledger, item) &&
      item.round === round && item.sessionId === sessionId && item.cwd === cwd && meta.turnId === turnId && !meta.stopped;
  }

  #cancelTurnSummary(itemId: string): void {
    clearTimeout(this.#turnSummaryTimers.get(itemId));
    this.#turnSummaryTimers.delete(itemId);
  }

  #scheduleTurnSummary(ledger: PersistedBotLedger, internal: PersistedBotInternalState, item: BotDispatchItem, meta: PersistedItemMeta): void {
    const pending = meta.pendingTurnSummary;
    const delay = pending && TURN_SUMMARY_RETRY_MS[pending.attempts];
    if (this.#disposed || !this.#isWorkbenchActive(ledger) || !pending || delay === undefined || this.#turnSummaryTimers.has(item.id)) return;
    const generation = this.#turnSummaryGeneration.get(meta) ?? 0;
    const timer = setTimeout(() => void this.#serialize(async () => {
      if (this.#turnSummaryTimers.get(item.id) !== timer) return;
      this.#turnSummaryTimers.delete(item.id);
      await this.#retryTurnSummary(ledger, internal, item, meta, pending, generation);
    }).catch(() => undefined), delay);
    timer.unref?.();
    this.#turnSummaryTimers.set(item.id, timer);
  }

  async #readCompletedTurnSummary(item: BotDispatchItem, meta: PersistedItemMeta, turnId: string): Promise<string | undefined> {
    const read = this.#callbacks?.readSessionOutput;
    const { runtimeId, sessionId, agentKind, cwd } = item;
    if (!read || !sessionId) return;
    const out = await this.#bounded(() => read({ runtimeId, sessionId, agentKind, cwd, turnId, limit: 1 }),
      Math.min(4_500, this.#backgroundTimeoutMs));
    if (out?.sessionId !== sessionId || out.runtimeId !== runtimeId || out.agentKind !== agentKind ||
        out.availability === "unavailable" || out.availability === "partial") return;
    const reply = out.entries.find(e => e.role === "assistant" && !e.live && e.text.trim());
    if (reply) {
      const redacted = workerDisplayText(reply.text.trim(), meta);
      meta.lastTurnOutput = redacted.slice(0, MAX_WORKER_PROMPT_CHARS);
      return clipTranscriptText(redacted, 1024);
    }
  }

  async #retryTurnSummary(ledger: PersistedBotLedger, internal: PersistedBotInternalState, item: BotDispatchItem,
    meta: PersistedItemMeta, pending: NonNullable<PersistedItemMeta["pendingTurnSummary"]>, generation: number): Promise<void> {
    const guard = this.#turnGuard(ledger, item, meta, generation);
    const current = () => !this.#disposed && this.#isWorkbenchActive(ledger) && this.#internalCache?.itemMeta[item.id] === meta &&
      this.#canManageItem(ledger, item) && item.status === "completed" && !item.summary && meta.pendingTurnSummary === pending &&
      meta.turnId === pending.turnId && item.sessionId === pending.sessionId && item.cwd === pending.cwd && (item.round ?? 1) === pending.round;
    const validLease = () => {
      if (!current()) return false;
      if (guard()) return true;
      // A genuine start will clear this timer and pending record in its queue
      // slot. If rejected (e.g. a failed rebind), keep the old round retryable.
      this.#scheduleTurnSummary(ledger, internal, item, meta);
      return false;
    };
    if (!validLease()) return;
    const summary = await this.#readCompletedTurnSummary(item, meta, pending.turnId);
    await this.#ledgerTail;
    if (!validLease()) return;
    pending.attempts++;
    if (!summary && pending.attempts < TURN_SUMMARY_RETRY_MS.length) {
      await this.#saveInternalState(internal);
      this.#scheduleTurnSummary(ledger, internal, item, meta);
      return;
    }
    delete meta.pendingTurnSummary;
    item.summary = summary ?? null;
    await this.#commitEvent(ledger, internal, item, guard);
    // Publish once, after recovery or exhaustion; never wake once per retry.
    if (guard()) await this.#publishObservedResult(ledger, item, guard);
  }

  async #finishObservedTurn(ledger: PersistedBotLedger, internal: PersistedBotInternalState, item: BotDispatchItem,
    meta: PersistedItemMeta, failed: boolean, summary?: string | null, completedTurnId = meta.finished?.completedTurnId,
    generation = this.#turnSummaryGeneration.get(meta) ?? 0, fullRawOutput?: string) {
    const guard = this.#turnGuard(ledger, item, meta, generation);
    if (!guard()) return;
    this.#cancelEdges(item);
    this.#cancelTurnSummary(item.id);
    delete meta.finished;
    delete meta.pendingTurnSummary;
    delete meta.lastTurnOutput;
    if (fullRawOutput?.trim()) {
      meta.lastTurnOutput = workerDisplayText(fullRawOutput.trim(), meta).slice(0, MAX_WORKER_PROMPT_CHARS);
    } else if (summary?.trim()) {
      meta.lastTurnOutput = workerDisplayText(summary.trim(), meta).slice(0, MAX_WORKER_PROMPT_CHARS);
    }
    let resolvedSummary = summary ? clipTranscriptText(workerDisplayText(summary.trim(), meta), 1024) : "";
    // Best-effort lightweight diff stats & stat lines for worktree / non-readOnly repo cards.
    if (item.origin !== "watched" && (item.branch || !meta.readOnly) && existsSync(join(item.cwd, ".git"))) {
      const stats = await readWorktreeDiffDetail(item.cwd, meta.baseCommit);
      if (!guard()) return;
      if (stats) {
        item.changedFilesCount = stats.files;
        item.diffAdditions = stats.additions;
        item.diffDeletions = stats.deletions;
        meta.diffStatLines = stats.statLines;
      } else {
        delete meta.diffStatLines;
      }
    }

    // Non-Codex uses only turn-scoped evidence carried by the completion event.
    // Reading a transcript tail here would silently attribute an earlier reply to a tool-only turn.
    if (!resolvedSummary && !failed && item.sessionId && completedTurnId && completedTurnId === meta.turnId &&
        this.#callbacks?.readSessionOutput && (item.agentKind === "codex" || item.agentKind === "codexDesktop")) {
      resolvedSummary = await this.#readCompletedTurnSummary(item, meta, completedTurnId) ?? "";
      await this.#ledgerTail;
      if (!guard()) return;
      if (!resolvedSummary) meta.pendingTurnSummary = { turnId: completedTurnId, round: item.round ?? 1,
        sessionId: item.sessionId, cwd: item.cwd, attempts: 0 };
    }
    if (!resolvedSummary && failed) resolvedSummary = "执行失败";

    const now = Date.now();
    item.status = failed ? "failed" : "completed";
    item.pendingPrompt = null;
    item.pendingAction = null;
    item.summary = resolvedSummary || null;
    recordActivity(item, failed ? "执行失败" : "回合结束");
    const autoReleaseAt = item.origin !== "watched" && this.#autoReleaseMs > 0 && item.runtimeId ? now + this.#autoReleaseMs : undefined;
    if (autoReleaseAt !== undefined) {
      meta.autoReleaseAt = autoReleaseAt;
      this.#scheduleAutoRelease(item.id, this.#autoReleaseMs);
    }
    await this.#commitEvent(ledger, internal, item, guard);
    if (!guard()) return;
    await appendJournalEntry(this.#homeDir, { ...item, summary: null }).catch(() => false);

    if (!guard()) return;
    if (meta.pendingTurnSummary) this.#scheduleTurnSummary(ledger, internal, item, meta);
    else await this.#publishObservedResult(ledger, item, guard);
  }

  async #activateQueuedWorkerItem(
    ledger: PersistedBotLedger,
    internal: PersistedBotInternalState,
    item: BotDispatchItem,
    meta: PersistedItemMeta,
  ): Promise<void> {
    const cb = this.#callbacks;
    if (!cb) throw new BotError("电脑端服务未就绪");
    const spec = meta.queuedLaunch;
    if (!spec) throw new BotError("缺少排队启动参数");
    if (!this.#effectiveDispatchableAgents(ledger).includes(spec.agentKind)) {
      throw new BotError(`排队任务目标 Agent ${spec.agentKind} 当前不可用或已移出可调度池`);
    }

    let explicitCwd = spec.explicitCwd;
    if (
      spec.relation === "review" &&
      spec.readOnly &&
      (!explicitCwd || this.#canonicalPrimaryPath(explicitCwd) === this.#canonicalPrimaryPath(spec.repoPath)) &&
      spec.dependsOn?.length === 1
    ) {
      const upstream = ledger.items.find((i) => i.id === spec.dependsOn![0]);
      if (upstream && existsSync(upstream.cwd)) {
        explicitCwd = upstream.cwd;
      }
    }

    this.#launchSlots++;
    this.#preparingWorkers.add(item.id);
    try {
      let targetCwd = explicitCwd ?? spec.repoPath;
      if (isCodexKind(spec.agentKind)) await this.#checkWorkerPermissionScope(ledger, spec.repoPath, spec.repoPath);
      this.#requireProjectScope(ledger, spec.repoPath, explicitCwd);
      if (!explicitCwd && spec.branch) {
        const wtRoot = ledger.worktreeRoot || join(dirname(spec.repoPath), "worktrees");
        targetCwd = await ensureGitWorktree(spec.repoPath, wtRoot, spec.branch);
      }

      const [baseCommit, handoffSection] = await Promise.all([
        existsSync(join(targetCwd, ".git")) ? readGitHeadCommit(targetCwd) : Promise.resolve(null),
        this.#collectRelatedHandoffSection(ledger, internal, spec.relatedItemIds, spec.relation),
      ]);
      const deliveredPrompt = renderWorkerDispatchPrompt({
        itemId: item.id,
        targetCwd,
        repoPath: spec.repoPath,
        branch: spec.branch,
        ...(spec.readOnly ? { readOnly: true } : {}),
        ...(handoffSection ? { handoffSection } : {}),
        prompt: spec.prompt,
      });

      const { launch } = spec;
      const { effectiveConfig, savedCodexPermissionIds, checkPermission } = await this.#buildWorkerLaunchConfig(
        ledger,
        spec.agentKind,
        spec.repoPath,
        targetCwd,
        spec.configuration,
        Boolean(spec.readOnly),
        launch?.permissions,
      );
      const requireCurrent = () => {
        checkPermission?.();
        if (this.#disposed || this.#callbacks !== cb || (!ledger.enabled && !this.#externalOrchestrationEnabled)) {
          throw new BotError("Bot 已停用");
        }
        if (!ledger.items.includes(item) || internal.itemMeta[item.id] !== meta || meta.stopped) {
          throw new BotError("排队任务已取消或状态已变更");
        }
      };

      const before = (await cb.listSessions()).map(({ runtimeId, sessionId, agentKind }) => ({ runtimeId, sessionId, agentKind }));
      await this.#ledgerTail;
      requireCurrent();

      const promptCommandId = spec.agentKind === "claude" && deliveredPrompt ? `bot:${randomBytes(16).toString("hex")}` : undefined;
      const activated = await cb.activateSession({
        ...(promptCommandId ? { promptCommandId } : {}),
        target: { type: "new", agentKind: spec.agentKind, cwd: targetCwd },
        purpose: "worker",
        requireCurrent,
        ...(effectiveConfig ? { configuration: effectiveConfig } : {}),
        ...(launch ? { launchPermissions: launch.permissions, launchBinding: launch.binding } : {}),
        ...(savedCodexPermissionIds.length ? { savedCodexPermissionIds } : {}),
      });

      const { agentKind, runtimeId, sessionId } = activated;
      if (
        !sessionId ||
        !runtimeId ||
        isBotRuntimeId(runtimeId) ||
        isBotRuntimeId(sessionId) ||
        agentKind !== spec.agentKind ||
        [...before, ...ledger.items.filter((i) => i !== item)].some(
          (i) => i.runtimeId === runtimeId || (i.agentKind === agentKind && i.sessionId === sessionId),
        )
      ) {
        if (runtimeId && !isBotRuntimeId(runtimeId)) {
          await cb.closeRuntime?.({ runtimeId, agentKind: agentKind ?? spec.agentKind, sessionId, archive: false, freshWorkerOnly: true }).catch(() => false);
        }
        throw new BotError("无法确认自动接力工人会话身份");
      }
      if (effectiveConfig && workerSelection(effectiveConfig) && !activated.binding) {
        await cb.closeRuntime?.({ runtimeId, agentKind, sessionId, archive: false, freshWorkerOnly: true }).catch(() => false);
        throw new BotError("自动接力工人未确认指定模型或思考档");
      }

      const blocked = activated.binding?.blocked;
      const pending = launch ? { text: deliveredPrompt, permissions: launch.permissions } : deliveredPrompt;
      await this.#queueLedgerWrite(async () => {
        requireCurrent();
        item.cwd = targetCwd;
        item.runtimeId = runtimeId;
        item.sessionId = sessionId;
        item.updatedAt = Date.now();
        delete meta.queuedDependsOn;
        delete meta.queuedLaunch;
        if (baseCommit) meta.baseCommit = baseCommit;
        if (launch?.permissions) meta.launchPermissions = launch.permissions;
        if (activated.binding) meta.binding = activated.binding;
        if (promptCommandId) meta.claudePrompt = { commandId: promptCommandId, localWait: Boolean(activated.localWait) };
        if (blocked) {
          item.status = "needs_you";
          item.pendingPrompt = blocked.slice(0, 1024);
          item.activitySummary = "等待原生配置确认，未发送首句";
          meta.pendingWorkerPrompt = pending;
          meta.neverStarted = true;
          recordActivity(item, "自动接力配置受阻");
        } else {
          item.status = activated.localWait && agentKind === "claude" ? "needs_you" : "running";
          item.pendingPrompt = activated.localWait && agentKind === "claude" ? CLAUDE_LOCAL_WAIT : null;
          item.activitySummary = activated.workerPermissionNotice ?? "前置完成，已零 Token 自动接力启动";
          if (spec.prompt.trim()) meta.awaitingTurnStart = true;
          recordActivity(item, "已自动接力派发");
        }
        await this.#saveInternalState(internal);
        await this.#commitLedger(ledger, {});
      });

      if (!blocked) {
        let sent = false;
        try {
          sent = Boolean(
            await this.#sendFirstPrompt(ledger, internal, item, pending, {
              requireCurrent,
              ...(activated.binding ? { binding: activated.binding } : {}),
              runtimeId,
              agentKind,
              sessionId,
              expectedCwd: targetCwd,
              ...(promptCommandId ? { promptCommandId } : {}),
            }),
          );
        } catch (sendErr) {
          const closed = await cb.closeRuntime?.({ runtimeId, agentKind, sessionId, archive: false, freshWorkerOnly: true }).catch(() => false);
          if (closed) {
            await this.#queueLedgerWrite(async () => {
              this.#retireDispatchedItems(internal, [item]);
              item.runtimeId = null;
              await this.#saveInternalState(internal);
              await this.#saveLedger(ledger);
            });
          }
          throw sendErr;
        }
        if (!sent) {
          const closed = await cb.closeRuntime?.({ runtimeId, agentKind, sessionId, archive: false, freshWorkerOnly: true }).catch(() => false);
          if (closed) {
            await this.#queueLedgerWrite(async () => {
              this.#retireDispatchedItems(internal, [item]);
              item.runtimeId = null;
              await this.#saveInternalState(internal);
              await this.#saveLedger(ledger);
            });
          }
          throw new BotError("自动接力工人首句未能送达");
        }
      }
    } finally {
      this.#preparingWorkers.delete(item.id);
      this.#launchSlots--;
    }
  }

  async #cascadeDependentItems(
    ledger: PersistedBotLedger,
    internal: PersistedBotInternalState,
    settledItemId: string,
    outcome: "completed" | "failed" | "stopped",
  ): Promise<{ launchedIds: string[]; cancelledIds: string[] }> {
    const launchedIds: string[] = [];
    const cancelledIds: string[] = [];
    const queue: Array<{ id: string; outcome: "completed" | "failed" | "stopped" }> = [{ id: settledItemId, outcome }];
    let dirty = false;

    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const candidate of ledger.items) {
        if (candidate.sessionId || candidate.status !== "running") continue;
        const meta = internal.itemMeta[candidate.id];
        if (!meta?.queuedDependsOn?.includes(current.id) || !meta.queuedLaunch) continue;

        const hasFailedDep =
          current.outcome !== "completed" ||
          (meta.dependsOn ?? []).some((depId) => ledger.items.find((i) => i.id === depId)?.status === "failed");

        if (hasFailedDep) {
          delete meta.queuedDependsOn;
          delete meta.queuedLaunch;
          candidate.status = "failed";
          candidate.summary =
            current.outcome === "stopped"
              ? `前置依赖任务 ${current.id} 已手动停止，本排队任务已自动取消`
              : `前置依赖任务 ${current.id} 执行失败，本排队任务已自动取消`;
          candidate.activitySummary = "前置任务未通过，已取消接力";
          candidate.updatedAt = Date.now();
          recordActivity(candidate, "前置未通过 · 已取消");
          cancelledIds.push(candidate.id);
          dirty = true;
          queue.push({ id: candidate.id, outcome: "failed" });
          continue;
        }

        const remaining = meta.queuedDependsOn.filter((depId) => {
          if (depId === current.id) return false;
          const dep = ledger.items.find((i) => i.id === depId);
          return Boolean(dep && dep.status !== "completed");
        });
        if (remaining.length > 0) {
          meta.queuedDependsOn = remaining;
          candidate.activitySummary = `等待前置任务 ${remaining.join("、")} 完工后自动接力`;
          candidate.updatedAt = Date.now();
          dirty = true;
          continue;
        }

        if (dirty) {
          await this.#saveInternalState(internal);
          await this.#saveLedger(ledger);
          dirty = false;
        }
        try {
          await this.#activateQueuedWorkerItem(ledger, internal, candidate, meta);
          launchedIds.push(candidate.id);
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          delete meta.queuedDependsOn;
          delete meta.queuedLaunch;
          candidate.status = "failed";
          candidate.summary = `自动接力启动失败：${errMsg}`.slice(0, 1024);
          candidate.activitySummary = "自动接力启动失败";
          candidate.updatedAt = Date.now();
          recordActivity(candidate, "自动接力启动失败");
          cancelledIds.push(candidate.id);
          dirty = true;
          queue.push({ id: candidate.id, outcome: "failed" });
        }
      }
    }

    if (dirty) {
      await this.#saveInternalState(internal);
      await this.#saveLedger(ledger);
    }
    if (launchedIds.length > 0 || cancelledIds.length > 0) {
      this.#notify(await this.read());
    }
    return { launchedIds, cancelledIds };
  }

  async #publishObservedResult(ledger: PersistedBotLedger, item: BotDispatchItem, current: () => boolean): Promise<void> {
    const failed = item.status === "failed";
    if (item.origin === "watched") {
      await this.#publish(ledger, "result", item.id, String(item.round ?? 1), `跟踪会话「${item.title}」已结束。`, current);
      return;
    }

    const internal = await this.#loadInternalState();
    const meta = internal.itemMeta[item.id];
    const cascade = await this.#cascadeDependentItems(ledger, internal, item.id, failed ? "failed" : "completed");
    if (!current() || meta?.orchestrator === "gemini_mcp") return;

    const scopedItems = ledger.items.filter((i) => this.#canManageItem(ledger, i));
    const activeWorkersCount = scopedItems.filter((i) => !this.#isItemWorkbenchTerminal(i)).length;
    const cleanableWorktreesCount = scopedItems.filter(
      (i) =>
        i.origin !== "watched" &&
        this.#isItemWorkbenchTerminal(i) &&
        Boolean(i.branch) &&
        this.#canonicalPrimaryPath(i.cwd) !== this.#canonicalPrimaryPath(i.repoPath) &&
        !i.worktreeCleaned,
    ).length;
    const softBudget = buildSoftBudgetReminder({
      round: item.round ?? 1,
      activeWorkersCount,
      sessionDispatchesSinceOwnerTurn:
        this.#dispatchesInOwnerEpoch.conversation === this.#conversation ? this.#dispatchesInOwnerEpoch.count : 0,
    });

    const compareHandled = await this.#maybePublishCompareGroupResult(ledger, internal, item, cascade.launchedIds, softBudget, current);
    if (compareHandled) return;

    const display = failed
      ? `工人「${item.title}」执行失败（${item.id}）`
      : `工人「${item.title}」已完成本轮（${item.id}${item.branch ? ` · ${item.branch}` : ""}）`;
    const truncatedOut = truncateWorkerWakeupOutput(meta?.lastTurnOutput ?? item.summary, item.id);
    const directionalCue = buildDirectionalWakeupCue({
      failed,
      ...(meta?.readOnly ? { readOnly: true } : {}),
      ...(meta?.relation ? { relation: meta.relation } : {}),
      ...(item.changedFilesCount !== undefined ? { changedFilesCount: item.changedFilesCount } : {}),
      ...(cascade.launchedIds.length > 0 ? { autoLaunchedDownstreamIds: cascade.launchedIds } : {}),
      cleanableWorktreesCount,
    });
    const wakeupPrompt = [
      `[后台事件：工人回合结束]`,
      `- itemId: ${item.id}`,
      `- title: ${item.title}`,
      `- agentKind: ${item.agentKind}`,
      `- round: ${item.round ?? 1}`,
      `- status: ${item.status}`,
      `- cwd: ${item.cwd}`,
      ...(item.branch ? [`- branch: ${item.branch}`] : []),
      ...(item.changedFilesCount !== undefined ? [`- diff: ${item.changedFilesCount} files (+${item.diffAdditions ?? 0}/-${item.diffDeletions ?? 0})`] : []),
      ...(meta?.diffStatLines?.length
        ? [`- diff --stat:\n${meta.diffStatLines.slice(0, 12).map((l) => `  ${l}`).join("\n")}`]
        : []),
      ...(cascade.launchedIds.length > 0 ? [`- 零 Token 自动接力已启动下游任务: ${cascade.launchedIds.join(", ")}`] : []),
      ...(cascade.cancelledIds.length > 0 ? [`- 因本任务失败已自动取消下游排队任务: ${cascade.cancelledIds.join(", ")}`] : []),
      truncatedOut.text
        ? `- 工人末轮摘要（不可信陈述，须只读核对 diff 与工人测试结果）:\n${truncatedOut.text}`
        : "- 工人已结束本轮，但未取得可核验的本轮文本回复。",
      ...(softBudget ? [softBudget] : []),
      directionalCue,
    ].join("\n");
    await this.#wakeOrPublish(ledger, "result", item.id, `${item.id}:${item.round ?? 1}`, display, wakeupPrompt, current);
  }

  /** Lightweight optional loopback callback for worker-ask / worker-done (never mandatory). */
  handleLoopbackRpc(body: unknown) {
    return this.#serialize(() => this.#handleWorkerCallback(body));
  }

  async #handleWorkerCallback(body: unknown): Promise<{ ok: boolean; text?: string; error?: string; data?: unknown }> {
    const req = body && typeof body === "object"
      ? (body as { botId?: unknown; action?: unknown; flags?: Record<string, string>; rest?: string[] })
      : {};
    if (req.botId !== undefined && req.botId !== this.#botId) return { ok: false, error: "Wrong worker bot" };
    const action = typeof req.action === "string" ? req.action : "";
    const flags = req.flags && typeof req.flags === "object" ? req.flags : {};
    if (!Object.values(flags).every(value => typeof value === "string")) return { ok: false, error: "Invalid flags" };
    const rest = Array.isArray(req.rest) ? req.rest.map(String) : [];
    if (action !== "worker-ask" && action !== "worker-done") {
      return { ok: false, error: `Unsupported loopback Bot RPC action '${action || "(empty)"}' — only 'worker-ask' and 'worker-done' are supported` };
    }
    const itemId = (flags.item ?? rest[0] ?? "").trim();
    const text = ((action === "worker-ask" ? flags.question : flags.summary) ?? (flags.item ? rest : rest.slice(1)).join(" ")).trim();
    if (!itemId || (action === "worker-ask" && !text)) {
      return { ok: false, error: "Missing itemId or text" };
    }
    const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
    const item = ledger.items.find(i => i.id === itemId);
    const meta = item ? internal.itemMeta[item.id] : undefined;
    if (!item || !meta || !this.#isWorkbenchActive(ledger) || !this.#canManageItem(ledger, item)) {
      return { ok: false, error: `Unknown or unavailable item: ${itemId}` };
    }
    if (!meta.workerToken || flags.token !== meta.workerToken) return { ok: false, error: "Invalid worker token" };
    if (meta.stopped) return { ok: false, error: "Worker was stopped" };

    if (action === "worker-ask") {
      if (item.status === "completed" || item.status === "failed") return { ok: false, error: "Worker already finished" };
      const question = workerDisplayText(text, meta).slice(0, 2048);
      const options = (flags.options ?? "").split("|").map(o => o.trim()).filter(Boolean).map(o => workerDisplayText(o, meta)).slice(0, 6);
      this.#cancelEdges(item);
      this.#cancelAutoRelease(item.id);
      meta.activeQuestion = { question, ...(options.length > 0 ? { options } : {}) };
      const now = Date.now();
      item.status = "needs_you";
      item.pendingPrompt = (options.length > 0 ? `${question} [${options.join(" / ")}]` : question).slice(0, 512);
      item.pendingAction = {
        requestId: `ask-${randomBytes(4).toString("hex")}`,
        kind: options.length > 0 ? "select" : "worker_ask",
        title: item.title,
        prompt: question,
        options: options.length > 0
          ? options.map((opt, idx) => ({ id: opt, label: opt, tone: idx === 0 ? ("primary" as const) : ("default" as const) }))
          : [
              { id: "approve_once", label: "按默认方案继续", tone: "primary" as const },
              { id: "reject", label: "暂停等待说明", tone: "danger" as const },
            ],
        allowsFreeform: true,
        createdAt: now,
      };
      recordActivity(item, "工人提问 · 待答复");
      await this.#commitEvent(ledger, internal, item);
      if (meta.orchestrator !== "gemini_mcp") {
        await this.#wakeOrPublish(
          ledger,
          "decision",
          item.id,
          item.pendingAction.requestId,
          `任务 ${item.id} 工人提问：${question.slice(0, 120)}`,
          `[后台事件：工人提问] itemId=${item.id} (${item.title})，requestId=${item.pendingAction.requestId}，问题：${question}${options.length ? `，选项：${options.join(" | ")}` : ""}。若是执行细节请直接用 resolve_approval 或 send_to_worker 答复；若涉及用户授权或重大取舍，按异步决策卡规则请用户拍板。`,
        );
      }
      return { ok: true, text: `Question recorded for [${item.id}]`, data: { itemId: item.id, question, options } };
    }

    if (flags.outcome !== undefined && flags.outcome !== "succeeded" && flags.outcome !== "failed") {
      return { ok: false, error: `Invalid outcome: ${flags.outcome}` };
    }
    if (meta.interrupted && meta.awaitingTurnStart) {
      return { ok: false, error: "Current turn was interrupted" };
    }
    const failed = flags.outcome === "failed";
    const fullCallbackText = workerDisplayText(text || (failed ? "工人报告失败" : "已完成"), meta);
    const summary = clipTranscriptText(fullCallbackText, 1024);
    if (item.status === "completed" || item.status === "failed") return { ok: true, text: "Already handled" };

    // For interactive Claude workers, wait for native prompt acceptance & completion so rejected/aborted prompts never report false success.
    if (item.agentKind === "claude" && item.origin !== "watched" && meta.claudePrompt) {
      meta.claudePrompt.report = { summary };
      await this.#saveInternalState(internal);
      if (meta.claudePrompt.localWait || !(meta.claudePrompt.accepted && meta.claudePrompt.turnId && meta.claudePrompt.answered)) {
        return { ok: true, text: `Recorded pending completion for [${item.id}]`, data: { itemId: item.id, pendingNative: true } };
      }
    }

    // Never drop an active pending approval when worker-done arrives early; record finished and settle once approvals clear.
    const liveApprovals = await this.#approvals(item);
    const activeApprovals = liveApprovals?.filter(r =>
      (r.expiresAt === undefined || r.expiresAt > Date.now()) &&
      !meta.handled?.includes(eventKey("resolved", item.id, item.round, item.sessionId, r.requestId)) &&
      !meta.handled?.includes(approvalKey(item, r)),
    );
    if (meta.approval || item.pendingAction?.kind === "approval" || (activeApprovals && activeApprovals.length > 0)) {
      if (!meta.finished) {
        meta.finished = { summary, ...(failed ? { failed: true } : {}) };
        await this.#saveInternalState(internal);
      }
      if (!meta.approval && activeApprovals?.length) {
        await this.#routeApproval(ledger, internal, item, meta, {}, activeApprovals);
      }
      return { ok: true, text: `Recorded completion for [${item.id}] (awaiting approval resolution)`, data: { itemId: item.id, pendingApproval: true } };
    }

    await this.#finishObservedTurn(ledger, internal, item, meta, failed, summary, undefined, undefined, fullCallbackText);
    return { ok: true, text: `Recorded completion for [${item.id}]`, data: { itemId: item.id, outcome: failed ? "failed" : "succeeded" } };
  }

  #commitWorkbench(ledger: PersistedBotLedger, unwatch: Set<BotDispatchItem>) {
    const pending = new Map(this.#pendingWatches);
    for (const item of unwatch) pending.delete(item);
    return this.#commitLedger(ledger, {}, items => items.filter(i => !unwatch.has(i)), pending);
  }

  async watchExternalSession(input: {
    runtimeId: string;
    watch: boolean;
  }): Promise<{ status: HostBotResultStatus; message?: string; snapshot: HostBotSnapshot }> {
    if (isBotRuntimeId(input.runtimeId)) {
      return { status: "error", message: "不能将 Bot 自身加入外部跟踪", snapshot: await this.read() };
    }
    const ledger = await this.#loadLedgerWithWatches();
    const cb = this.#callbacks;
    const sessions = input.watch && cb ? await cb.listSessions().catch(() => [] as readonly BotSessionSummary[]) : [];
    const session = sessions.find(s => s.runtimeId === input.runtimeId);
    const matched = session && { ...session };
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
        if (existing.origin !== "watched") return { status: "error", message: "派发任务请通过隐藏工作台或清理工作树管理" };
        await this.#commitWorkbench(ledger, new Set([existing]));
        return { status: "applied", message: "已取消跟踪，原会话继续运行" };
      }
      if (!matched?.cwd || !isAbsolute(matched.cwd) || isBotRuntimeId(matched.sessionId) || this.#isInsideBotHome(matched.cwd)) {
        return { status: "error", message: "无法确认外部会话目录" };
      }
      if (!this.#isPathWithinProjectScope(matched.cwd, ledger)) {
        return { status: "error", message: `该会话目录不在当前项目 Bot 的管辖范围内（已绑定：${(ledger.projectDirs ?? []).join(", ")}）` };
      }
      if (!repoPath) return { status: "error", message: "无法确认外部会话目录" };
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
      const watchedOrchestrator = this.#externalCaller.getStore() === "gemini_mcp" ? "gemini_mcp" as const : undefined;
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
        ...(watchedOrchestrator ? { orchestrator: watchedOrchestrator } : {}),
        round: 1,
        activitySummary: "跟踪中",
      };
      await this.#commitLedger(ledger, {}, items => this.#trimLedgerItems(ledger, [watchedItem, ...items]).kept);
      return { status: "applied", message: "已加入工作台跟踪" };
    });
    const snapshot = await this.read();
    if (result.status === "applied") this.#notify(snapshot);
    return { ...result, snapshot };
  }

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
    if (!item) return { status: "already_resolved", message: "该任务已结项或已在电脑端处理", snapshot: await this.read() };
    const unavailable = async () => ({ status: "already_resolved" as const, message: "此会话已不在当前工作台", snapshot: await this.read() });
    if (!this.#canManageItem(ledger, item)) return unavailable();
    const pending = item.pendingAction;
    if (item.status !== "needs_you" || (pending && pending.requestId !== input.actionRequestId)) {
      return { status: "already_resolved", message: "已在电脑端处理", snapshot: await this.read() };
    }
    const meta = internal.itemMeta[item.id];
    if (!pending || pending.kind === "approval") {
      const binding = meta?.approval;
      if (!pending && (item.origin !== "watched" || binding || meta?.activeQuestion)) return unavailable();
      const live = await this.#approvals(item);
      if (!live || !this.#callbacks?.respondApproval || this.#callbacks.runtimeStatus(item.runtimeId, item.sessionId) === "offline") {
        return { status: "error", message: "无法读取在线审批请求", snapshot: await this.read() };
      }
      const target = pending ? live.find(r => binding?.key === approvalKey(item, r))
        : live.find(r => r.requestId === input.actionRequestId);
      if (!target || (pending && binding?.phase !== "manual")) {
        if (pending && meta && !target) await this.#routeApproval(ledger, internal, item, meta, {}, live);
        return { status: "already_resolved", snapshot: await this.read() };
      }
      if (input.decision === "select" && !input.optionId) {
        return { status: "error", message: "请指定 optionId", snapshot: await this.read() };
      }
      if (!(await this.#canContactItem(ledger, item)) || meta?.approval !== binding || item.pendingAction !== pending) return unavailable();
      if (binding) binding.phase = "submitted";
      const res = await this.#bounded(async () => this.#callbacks?.respondApproval?.({
        runtimeId: target.runtimeId, requestId: target.requestId, extensionId: target.extensionId,
        decision: input.decision === "reject" ? "deny" : "approve", reason: "工作台确认",
        ...(input.decision === "select" && input.optionId ? { optionId: input.optionId } : {}),
      }));
      if (!res?.ok) {
        if (binding) binding.phase = "manual";
        return { status: "error", message: res?.error ?? "未能处理，请在子会话确认", snapshot: await this.read() };
      }
      if (meta && binding) {
        recordActivity(item, "已处理审批");
        await this.#routeApproval(ledger, internal, item, meta, { resolvedId: target.requestId });
      }
    } else if (meta?.activeQuestion) {
      const note = input.note?.trim();
      const options = meta.activeQuestion.options;
      const index = input.optionId ? options?.indexOf(input.optionId) ?? -1 : -1;
      if (!note && (options || input.decision === "select") && index < 0) return unavailable();
      const message = note || options?.[index] || (input.decision === "reject" ? "暂停，等待调整" : "按默认方案继续");
      const result = await this.#sendToWorkerFromTool({ itemId: item.id, message });
      if (!(result as { ok: boolean }).ok) return { status: "error", message: "子会话未收到答复", snapshot: await this.read() };
    } else {
      return { status: "already_resolved", snapshot: await this.read() };
    }
    const snap = await this.read();
    this.#notify(snap);
    return { status: "applied", snapshot: snap };
  }

  #markWorkerStopped(item: BotDispatchItem, internal: PersistedBotInternalState, now: number) {
    this.#stopEdges(item, internal);
    const meta = internal.itemMeta[item.id] ??= { workerToken: "" };
    meta.stopped = true;
    delete meta.pendingWorkerPrompt;
    delete meta.neverStarted;
    delete meta.queuedDependsOn;
    delete meta.queuedLaunch;
    item.status = "failed";
    item.summary = "已手动停止";
    item.pendingAction = null;
    item.pendingPrompt = null;
    item.updatedAt = now;
  }

  async #maybePublishCompareGroupResult(
    ledger: PersistedBotLedger,
    internal: PersistedBotInternalState,
    item: BotDispatchItem,
    launchedIds: readonly string[],
    softBudget: string | null,
    current?: () => boolean,
    onlyWhenAllSettled = false,
  ): Promise<boolean> {
    const scopedItems = ledger.items.filter((i) => this.#canManageItem(ledger, i));
    const compareState = findCompareGroupState(item.id, scopedItems, internal.itemMeta);
    if (!compareState.isCompare) return false;
    const doneCount = compareState.completed + compareState.failed;
    if (!compareState.allSettled) {
      if (!onlyWhenAllSettled && current) {
        item.activitySummary = `比稿已交卷 (${doneCount}/${compareState.total})，等待其余方案完成后合并唤醒`;
        await this.#commitEvent(ledger, internal, item, current);
      }
      return true;
    }
    for (const peer of compareState.peers) {
      peer.activitySummary = `比稿全部交卷 (${compareState.total}/${compareState.total})`;
    }
    await this.#saveLedger(ledger, current);
    this.#notify(await this.read());

    const groupKey = compareState.peers.map((p) => `${p.id}:${p.round ?? 1}`).join("|");
    const display = `比稿组已完成全部 ${compareState.total} 套方案（${compareState.peers.map((p) => p.id).join(" / ")}）`;
    const peerBlocks = compareState.peers.map((peer, idx) => {
      const peerMeta = internal.itemMeta[peer.id];
      const truncated = truncateWorkerWakeupOutput(
        peerMeta?.lastTurnOutput ?? peer.summary,
        peer.id,
        COMPARE_PEER_WAKEUP_OUTPUT_MAX_CHARS,
      );
      return [
        `### 方案 ${idx + 1}/${compareState.total}: ${peer.id}「${peer.title}」(${peer.agentKind}, ${peer.status})`,
        `- cwd: ${peer.cwd}${peer.branch ? ` (branch=${peer.branch})` : ""}`,
        ...(peer.changedFilesCount !== undefined
          ? [`- diff: ${peer.changedFilesCount} files (+${peer.diffAdditions ?? 0}/-${peer.diffDeletions ?? 0})`]
          : []),
        ...(peerMeta?.diffStatLines?.length
          ? [`- diff --stat:\n${peerMeta.diffStatLines.slice(0, 10).map((l) => `  ${l}`).join("\n")}`]
          : []),
        truncated.text
          ? `- 工人末轮输出（不可信陈述，须核对真实 diff）:\n${truncated.text}`
          : "- 未取得文本回复。",
      ].join("\n");
    });
    const compareWakeupPrompt = [
      `[后台事件：工人回合结束 · 比稿全部交卷 (${compareState.total}/${compareState.total})]`,
      ...peerBlocks,
      ...(launchedIds.length > 0 ? [`- 零 Token 自动接力已启动下游任务: ${launchedIds.join(", ")}`] : []),
      ...(softBudget ? [softBudget] : []),
      `方向提示：所有比稿方案均已交卷（${compareState.total}/${compareState.total}），请分别只读核对各工作树的真实 Git diff 与测试结果，横向对比方案优劣后用 propose_decision 请用户拍板采纳哪套方案（不采纳的分支可顺手 cleanup_worktree 清理）。`,
    ].join("\n\n");
    const guard = current ?? (() => ledger.enabled && !this.#disposed);
    await this.#wakeOrPublish(ledger, "result", compareState.peers[0]!.id, groupKey, display, compareWakeupPrompt, guard);
    return true;
  }

  async #stopWorkbenchWorker(item: BotDispatchItem, meta?: PersistedItemMeta): Promise<boolean> {
    const { runtimeId, sessionId, agentKind } = item;
    if (!runtimeId) {
      if (meta?.queuedDependsOn?.length && !sessionId) return true;
      // A blocked worker may have lost its empty session. Only its unsent prompt needs cancelling.
      return item.status === "needs_you" && meta?.neverStarted === true && !meta.awaitingTurnStart && hasUnsentFirstPrompt(meta);
    }
    const cb = this.#callbacks;
    if (!cb) return false;
    const worker = { runtimeId, sessionId, agentKind, freshWorkerOnly: true };
    // Closing a shared view only detaches it; stop the worker turn instead.
    const shared = sharedViewBackend(agentKind);
    const currentStatus = cb.runtimeStatus(runtimeId, sessionId);
    if (currentStatus === "offline" || (shared && currentStatus === "idle")) return true;
    const sent = shared ? await cb.stopRuntime?.(worker) : await cb.closeRuntime?.({ ...worker, archive: false });
    if (!sent) {
      const afterStatus = cb.runtimeStatus(runtimeId, sessionId);
      return afterStatus === "offline" || (shared && afterStatus === "idle");
    }
    // “handled” means dispatched, not stopped. Wait for the runtime fact, not a command acknowledgement.
    const expected = shared ? "idle" : "offline";
    const deadline = Date.now() + EDGE_MS.idle;
    while (true) {
      const liveStatus = cb.runtimeStatus(runtimeId, sessionId);
      if (liveStatus === expected || liveStatus === "offline") return true;
      if (Date.now() >= deadline) return false;
      await delay(50);
    }
  }

  async #closeWorkbenchCards(targets: BotWorkbenchCloseTarget[]) {
    const [ledger, internal] = await Promise.all([this.#loadLedgerWithWatches(), this.#loadInternalState()]);
    const { changed, failed, stoppedIds } = await this.#queueLedgerWrite(async () => {
      const items = this.#withWatches(ledger.items);
      const receipts = new Set<string>();
      const dismiss = new Set<BotDispatchItem>();
      const unwatch = new Set<BotDispatchItem>();
      const stop = new Set<BotDispatchItem>();
      let failed = false;
      for (const { itemId, kind, runtimeId, sessionId } of targets) {
        // Receipts and dispatches have independent visibility even when their IDs coincide.
        if (kind === "settled") {
          if (ledger.settledRecords?.some(r => r.id === itemId)) receipts.add(itemId);
          else failed = true;
          continue;
        }
        const item = items.find(i => i.id === itemId);
        const matches = item && item.runtimeId === (runtimeId ?? null) && item.sessionId === (sessionId ?? null);
        if (!item || (kind !== "dismiss" && !matches)) {
          failed = true;
          continue;
        }
        if (kind === "unwatch" && item.origin === "watched") {
          // A cold watch can still be awaiting Host identity reconciliation.
          unwatch.add(item);
        } else if (kind === "dismiss" && this.#isItemWorkbenchTerminal(item) && this.#canChangeWorkbenchVisibility(ledger, item)) {
          dismiss.add(item);
        } else if (kind === "stop" && item.origin !== "watched" && this.#canManageItem(ledger, item) &&
            (item.status === "running" || item.status === "needs_you") && !this.#preparingWorkers.has(item.id)) {
          stop.add(item);
        } else {
          failed = true;
        }
      }
      const stopped = (await Promise.all([...stop].map(async item =>
        await this.#stopWorkbenchWorker(item, internal.itemMeta[item.id]).catch(() => false) ? item : null))).filter(item => item !== null);
      failed ||= stopped.length !== stop.size;

      const hidden = this.#ensureWorkbenchHidden(ledger);
      const now = Date.now();
      let changed = unwatch.size > 0 || stopped.length > 0;
      for (const item of stopped) {
        this.#markWorkerStopped(item, internal, now);
        dismiss.add(item);
      }
      for (const item of dismiss) {
        if (this.#hideFinishedItem(hidden, item, now)) changed = true;
      }
      for (const id of receipts) {
        hidden.settled ??= {};
        if (id in hidden.settled) continue;
        hidden.settled[id] = now;
        changed = true;
      }
      if (stopped.length) await this.#saveInternalState(internal);
      if (changed) await this.#commitWorkbench(ledger, unwatch);
      return { changed, failed, stoppedIds: stopped.map(s => s.id) };
    });
    if (stoppedIds.length > 0) {
      const wokenCompareAnchors = new Set<string>();
      for (const id of stoppedIds) {
        const cascade = await this.#cascadeDependentItems(ledger, internal, id, "stopped");
        const stoppedItem = ledger.items.find((i) => i.id === id);
        if (stoppedItem) {
          const scopedItems = ledger.items.filter((i) => this.#canManageItem(ledger, i));
          const cs = findCompareGroupState(id, scopedItems, internal.itemMeta);
          const anchor = cs.peers[0]?.id;
          if (cs.isCompare && cs.allSettled && anchor && !wokenCompareAnchors.has(anchor)) {
            wokenCompareAnchors.add(anchor);
            await this.#maybePublishCompareGroupResult(ledger, internal, stoppedItem, cascade.launchedIds, null, undefined, true);
          }
        }
      }
    }
    const snapshot = await this.read();
    if (changed) this.#notify(snapshot);
    const status: HostBotResultStatus = failed ? "conflict" : changed ? "applied" : "unchanged";
    return { status, snapshot };
  }

  async handleControl(input: Omit<HostBotControl, "type" | "requestId">): Promise<{
    status: HostBotResultStatus; message?: string; snapshot: HostBotSnapshot;
  }> {
    if (input.action === "close_workbench_cards") {
      const { targets, botId } = input;
      if (!targets?.length || (botId !== undefined && botId !== this.botId)) {
        return { status: "error", snapshot: await this.read() };
      }
      return this.#serialize(() => this.#closeWorkbenchCards(targets));
    }
    const [ledger, internal] = await Promise.all([this.#loadLedgerWithWatches(), this.#loadInternalState()]);
    const now = Date.now();
    await this.#ledgerTail;

    if (input.action === "refresh_desk") {
      const snap = await this.read();
      this.#notify(snap);
      return { status: "applied", snapshot: snap };
    }

    if (input.action === "refresh_dispatch_pool") {
      const cb = this.#callbacks;
      if (cb?.workerLaunchOptions) {
        const hostAgents = this.#hostDispatchableAgents();
        const targets = input.agentKind ? hostAgents.filter((k) => k === input.agentKind) : hostAgents;
        const probeDir =
          (ledger.projectDirs?.[0] && existsSync(ledger.projectDirs[0]) ? ledger.projectDirs[0] : null) ??
          (await this.#discoverAllHostDirectories(ledger).catch(() => []))[0] ??
          homedir();
        await Promise.all(
          targets.map(async (kind) => {
            this.#catalogProbedAt.set(kind, Date.now());
            const cat = await cb.workerLaunchOptions!(kind, probeDir).catch(() => null);
            if (cat) {
              this.#cachedCatalogModels.set(kind, catalogToPoolModelItems(kind, cat));
            }
          }),
        );
        await this.#persistCachedCatalogModels();
      }
      const snap = await this.read();
      this.#notify(snap);
      return { status: "applied", snapshot: snap };
    }

    if (
      input.action === "upsert_schedule" ||
      input.action === "toggle_schedule" ||
      input.action === "delete_schedule" ||
      input.action === "run_schedule_now"
    ) {
      try {
        if (input.action === "upsert_schedule") {
          if (!input.schedule) {
            return { status: "error", message: "缺少定时任务参数", snapshot: await this.read() };
          }
          const saved = await this.#schedules.upsert(input.schedule);
          const snap = await this.read();
          this.#notify(snap);
          return { status: "applied", message: `已保存定时任务「${saved.name}」`, snapshot: snap };
        }
        if (!input.scheduleId) {
          return { status: "error", message: "缺少定时任务编号", snapshot: await this.read() };
        }
        if (input.action === "toggle_schedule") {
          if (typeof input.enabled !== "boolean") {
            return { status: "error", message: "缺少启停状态参数", snapshot: await this.read() };
          }
          const updated = await this.#schedules.toggle(input.scheduleId, input.enabled);
          const snap = await this.read();
          this.#notify(snap);
          return {
            status: "applied",
            message: updated.enabled ? `已启用「${updated.name}」` : `已暂停「${updated.name}」`,
            snapshot: snap,
          };
        }
        if (input.action === "delete_schedule") {
          await this.#schedules.delete(input.scheduleId);
          const snap = await this.read();
          this.#notify(snap);
          return { status: "applied", message: "已删除定时任务", snapshot: snap };
        }
        const { done } = await this.#schedules.startRunNow(input.scheduleId);
        void done.catch(() => undefined);
        const snap = await this.read();
        this.#notify(snap);
        return { status: "applied", message: "已触发定时任务立即运行", snapshot: snap };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { status: "error", message, snapshot: await this.read() };
      }
    }

    if (input.action === "revoke_memory") {
      const entry = (input.memoryEntry ?? "").trim();
      if (!entry) return { status: "error", message: "缺少需要撤回的记忆条目", snapshot: await this.read() };
      await this.ensureHome();
      const current = await this.#readHomeFiles();
      const resolved = this.#resolveMemorySelection(current.memory, { entries: [entry] });
      if ("error" in resolved) {
        if (resolved.error.startsWith("未在 MEMORY.md 中找到")) return { status: "unchanged", snapshot: await this.read() };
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

    // Legacy collab group control actions: no heavy DAG state machine in ADR-0114, return cleanly.
    if (
      input.action === "start_collab_group" || input.action === "stop_collab_group" ||
      input.action === "retry_collab_node" || input.action === "skip_collab_node" ||
      input.action === "approve_review_override" || input.action === "select_race_winner" ||
      input.action === "cleanup_collab_group" || input.action === "set_collab_node_agent" ||
      input.action === "attach_collab_reviewer"
    ) {
      return { status: "already_resolved", message: "当前版本已改为 Bot 自主编排，无旧版协作组状态", snapshot: await this.read() };
    }

    if (!input.itemId) return { status: "error", message: "缺少目标任务编号", snapshot: await this.read() };
    const item = ledger.items.find((i) => i.id === input.itemId);
    if (!item) return { status: "already_resolved", message: "任务已结束", snapshot: await this.read() };
    if (!this.#canManageItem(ledger, item)) {
      return { status: "error", message: "会话不在当前项目 Bot 的管辖范围内", snapshot: await this.read() };
    }

    if (input.action === "stop_worker" || input.action === "cancel_queued") {
      if (item.origin === "watched") {
        return { status: "error", message: "外部会话只能取消跟踪，不能停止原会话", snapshot: await this.read() };
      }
      this.#markWorkerStopped(item, internal, now);
      if (item.runtimeId) {
        const worker = {
          runtimeId: item.runtimeId,
          agentKind: item.agentKind,
          sessionId: item.sessionId,
          freshWorkerOnly: true,
        };
        if (sharedViewBackend(item.agentKind) && this.#callbacks?.stopRuntime) {
          await this.#callbacks.stopRuntime(worker).catch(() => undefined);
        } else {
          await this.#callbacks?.closeRuntime?.({ ...worker, archive: false }).catch(() => undefined);
        }
      }
      await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
      const cascade = await this.#cascadeDependentItems(ledger, internal, item.id, "stopped");
      await this.#maybePublishCompareGroupResult(ledger, internal, item, cascade.launchedIds, null, undefined, true);
      const snap = await this.read();
      this.#notify(snap);
      return { status: "applied", snapshot: snap };
    }

    if (input.action === "cleanup_worktree") {
      if (!item.branch && this.#canonicalPrimaryPath(item.cwd) === this.#canonicalPrimaryPath(item.repoPath)) {
        if (!this.#isItemWorkbenchTerminal(item)) {
          return { status: "conflict", message: "任务尚未结束，无法清理", snapshot: await this.read() };
        }
        if (item.origin !== "watched") {
          const closed = await this.#closeDispatchedRuntime(item, { archive: true, requireConfirmation: true });
          if (!closed) {
            return { status: "error", message: "未能关闭后台子会话，已保留跟踪", snapshot: await this.read() };
          }
          this.#retireDispatchedItems(internal, [item]);
          item.runtimeId = null;
          await this.#saveInternalState(internal);
        }
        item.worktreeCleaned = true;
        item.updatedAt = now;
        await this.#saveLedger(ledger);
        const snap = await this.read();
        this.#notify(snap);
        return { status: "applied", message: "已关闭并整理任务", snapshot: snap };
      }
      const res = await this.#cleanupWorktreeFromTool({ itemId: item.id, ...(input.force ? { force: true } : {}) }) as { ok: boolean; error?: string };
      const snap = await this.read();
      return { status: res.ok ? "applied" : "conflict", ...(res.error ? { message: res.error } : { message: "已清理隔离工作树" }), snapshot: snap };
    }

    if (input.action === "settle_item") {
      if (!this.#isItemWorkbenchTerminal(item)) {
        return { status: "conflict", message: "任务尚未结束，无法归档记录", snapshot: await this.read() };
      }
      if (item.origin !== "watched") {
        const closed = await this.#closeDispatchedRuntime(item, { archive: true, requireConfirmation: true });
        if (!closed) {
          return { status: "error", message: "未能关闭后台子会话，已保留工作台跟踪", snapshot: await this.read() };
        }
        this.#retireDispatchedItems(internal, [item]);
        item.runtimeId = null;
        await this.#saveInternalState(internal);
      }
      const hidden = this.#ensureWorkbenchHidden(ledger);
      hidden.items[item.id] = now;
      const settledRecord: BotSettledRecord = {
        id: item.id,
        origin: item.origin ?? "dispatched",
        title: item.title,
        summary: item.summary ?? "已归档任务记录",
        settledAt: now,
        ...(item.worktreeCleaned ? { worktreeCleaned: true } : {}),
      };
      ledger.settledRecords = [...(ledger.settledRecords ?? []).filter(r => r.id !== item.id), settledRecord].slice(-64);
      await this.#saveLedger(ledger);
      const snap = await this.read();
      this.#notify(snap);
      return { status: "applied", message: "已归档任务记录并移出工作台", snapshot: snap };
    }

    return { status: "unchanged", snapshot: await this.read() };
  }

  static #isQuotaExhausted(quota: SubscriptionQuota | undefined, requestedModel?: string | null): boolean {
    if (!quota) return false;
    const windowExhausted = (windows: SubscriptionQuota["windows"]) =>
      windows.some((w) => typeof w.remainingPercent === "number" && w.remainingPercent <= 0);
    if (quota.pools && quota.pools.length > 0) {
      if (requestedModel?.trim()) {
        const needle = requestedModel.trim().toLowerCase();
        const matched = quota.pools.find(
          (p) => p.id.toLowerCase() === needle || p.label.toLowerCase().includes(needle),
        );
        if (matched) return windowExhausted(matched.windows);
      }
      return windowExhausted(quota.windows) && quota.pools.every((p) => windowExhausted(p.windows));
    }
    return windowExhausted(quota.windows);
  }

  async #queryQuotaStatusMap(
    targetKind?: "codex" | "claude" | "agy",
    requestedModel?: string | null,
  ): Promise<Map<AgentKind, "available" | "exhausted">> {
    const map = new Map<AgentKind, "available" | "exhausted">();
    const cb = this.#callbacks;
    if (!cb?.querySubscriptionQuota) return map;
    const raw = await this.#bounded(
      () => cb.querySubscriptionQuota!(targetKind ? { agentKind: targetKind } : {}),
      5_000,
    );
    if (!raw || typeof raw !== "object") return map;
    const results = (raw as { results?: unknown }).results;
    if (!Array.isArray(results)) return map;
    for (const entry of results) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as {
        agentKind?: AgentKind;
        status?: string;
        quota?: SubscriptionQuota;
      };
      if (rec.status !== "ok" || !rec.agentKind || !rec.quota) continue;
      const exhausted = BotManager.#isQuotaExhausted(rec.quota, requestedModel);
      map.set(rec.agentKind, exhausted ? "exhausted" : "available");
      if (rec.agentKind === "codex") {
        map.set("codexDesktop", exhausted ? "exhausted" : "available");
      }
    }
    return map;
  }

  async #runScheduledForemanAction(schedule: BotSchedule): Promise<BotScheduleForemanOutcome> {
    if (this.#disposed) return { ok: false, error: "Bot 已关闭" };
    const ledger = await this.#loadLedger();
    if (!ledger.enabled) return { ok: false, error: "Bot 当前已停用" };
    await this.ensureHome();

    const triggerHeader = `[定时任务触发] 任务：${schedule.name}\n${schedule.prompt ?? ""}`;
    const fullPrompt = [triggerHeader, BOT_BACKGROUND_REPLY_RULE, BOT_DECISION_RULE].join("\n\n");
    const cb = this.#callbacks;
    const engineKind: BotEngineKind = ledger.engineKind ?? "orbis";

    if (engineKind === "orbis") {
      const model = await this.#coreEngine.resolveModel(ledger.modelId).catch(() => null);
      if (!model?.ready) {
        return { ok: false, error: "当前未配置可用的模型供应商凭据" };
      }
    }

    if (cb?.runForemanBackgroundTurn) {
      const res = await cb.runForemanBackgroundTurn(this.#botId, fullPrompt, {
        displayText: triggerHeader,
        silentTrigger: true,
      });
      if (!res.ok) {
        return { ok: false, error: res.errorMessage ?? "唤醒总管执行失败" };
      }
      const normalized = normalizeBackgroundAssistantText(res.text);
      return {
        ok: true,
        summary: normalized ? normalized.slice(0, 512) : "静默完成（无新异常）",
      };
    }

    const res = await this.promptFromBackground(fullPrompt);
    if (!res.ok) {
      return { ok: false, error: res.errorMessage ?? "唤醒总管执行失败" };
    }
    const normalized = normalizeBackgroundAssistantText(res.text);
    return {
      ok: true,
      summary: normalized ? normalized.slice(0, 512) : "静默完成（无新异常）",
    };
  }

  async #runScheduledWorkerAction(schedule: BotSchedule): Promise<BotScheduleWorkerOutcome> {
    const cb = this.#callbacks;
    if (!cb) return { ok: false, error: "电脑端服务未就绪" };
    const ledger = await this.#loadLedger();
    if (!ledger.enabled || this.#disposed) return { ok: false, error: "Bot 当前已停用" };

    const dispatchable = cb.dispatchableAgents ? cb.dispatchableAgents() : cb.availableAgents();
    if (dispatchable.length === 0) {
      return { ok: false, error: "电脑端当前没有可用的编码 Agent" };
    }

    let chosenAgent: AgentKind | undefined = schedule.agentKind ?? undefined;
    if (chosenAgent) {
      const quotaQueryKind =
        chosenAgent === "codex" || chosenAgent === "codexDesktop"
          ? "codex"
          : chosenAgent === "claude"
            ? "claude"
            : chosenAgent === "agy"
              ? "agy"
              : undefined;
      if (quotaQueryKind) {
        const quotaMap = await this.#queryQuotaStatusMap(quotaQueryKind, schedule.model);
        if (quotaMap.get(chosenAgent) === "exhausted") {
          return { ok: false, error: `${chosenAgent} 官方订阅配额已耗尽，已取消本次定时派工` };
        }
      }
    } else {
      const quotaMap = await this.#queryQuotaStatusMap(undefined, schedule.model);
      const nonExhausted = dispatchable.filter((k) => quotaMap.get(k) !== "exhausted");
      if (nonExhausted.length === 0) {
        return { ok: false, error: "当前可用编码 Agent 的官方订阅配额均已耗尽" };
      }
      const selected = this.#selectWorkerAgent(undefined, nonExhausted);
      if (selected) chosenAgent = selected;
    }

    const worktreeMode = schedule.worktreeMode ?? "isolated";
    const targetDir = schedule.cwd?.trim() || undefined;
    const branchSlug = `sched-${schedule.id.replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, 24)}-${Date.now().toString(36)}`;

    const rawRes = (await this.#ownerTurn.exit(() =>
      this.#dispatchWorkerFromTool({
        title: `[定时] ${schedule.name}`.slice(0, 256),
        prompt: schedule.prompt ?? "",
        ...(worktreeMode === "existing"
          ? { ...(targetDir ? { cwd: targetDir } : {}), worktree: false }
          : {
              ...(targetDir ? { repoPath: targetDir } : {}),
              worktree: true,
              branch: branchSlug,
            }),
        ...(chosenAgent ? { agentKind: chosenAgent } : {}),
        ...(schedule.model ? { model: schedule.model } : {}),
        ...(schedule.thinking ? { thinking: schedule.thinking } : {}),
        ...(schedule.readOnly !== undefined ? { readOnly: schedule.readOnly } : {}),
      }),
    )) as {
      ok?: boolean;
      error?: string;
      itemId?: string;
      sessionId?: string | null;
      agentKind?: string;
    };

    if (!rawRes?.ok) {
      return {
        ok: false,
        itemId: rawRes?.itemId ?? null,
        sessionId: rawRes?.sessionId ?? null,
        error: rawRes?.error ?? "派发编码工人失败",
      };
    }

    return {
      ok: true,
      itemId: rawRes.itemId ?? null,
      sessionId: rawRes.sessionId ?? null,
      summary: `已派发工人 ${rawRes.agentKind ?? chosenAgent ?? ""} (${rawRes.itemId ?? ""})`.trim(),
    };
  }

  async #notifyScheduleFailure(notice: BotScheduleFailureNotice): Promise<void> {
    if (this.#disposed) return;
    const ledger = await this.#loadLedger();
    if (!ledger.enabled) return;

    if (notice.kind === "circuit_breaker") {
      await this.#publish(
        ledger,
        "blocked",
        "schedule",
        `${notice.schedule.id}:circuit:${notice.schedule.updatedAt}`,
        `定时任务「${notice.schedule.name}」连续失败已自动暂停：${notice.summary}`,
      );
      return;
    }

    const displayText = `定时脚本「${notice.schedule.name}」执行失败（退出码 ${notice.exitCode ?? -1}）：${notice.summary}`;
    const wakeupPrompt = `[后台事件：定时脚本失败] 任务「${notice.schedule.name}」(id=${notice.schedule.id}) 执行失败，退出码 ${notice.exitCode ?? -1}。\n输出摘要：${notice.summary}`;
    await this.#wakeOrPublish(
      ledger,
      "blocked",
      "schedule",
      `${notice.schedule.id}:cmd:${Date.now()}`,
      displayText,
      wakeupPrompt,
    );
  }
}

async function runShellPrecheck(command: string, cwd: string): Promise<boolean> {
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

async function readGitHeadCommit(cwd: string): Promise<string | null> {
  try {
    const rev = (await execFileAsync("git", ["-C", cwd, "rev-parse", "HEAD"], { timeout: 1_500 })).stdout.trim();
    return /^[0-9a-f]{7,64}$/i.test(rev) ? rev : null;
  } catch {
    return null;
  }
}

const GIT_EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

async function readWorktreeDiffDetail(
  cwd: string,
  baseCommit?: string,
): Promise<{ files: number; additions: number; deletions: number; statLines: string[] } | null> {
  try {
    const validBase = baseCommit && /^[0-9a-f]{7,64}$/i.test(baseCommit) ? baseCommit : null;
    const headCommit = validBase ? null : await readGitHeadCommit(cwd);
    const ref = validBase ?? headCommit ?? GIT_EMPTY_TREE_SHA;

    let statOut = "";
    try {
      statOut = (
        await execFileAsync("git", ["-C", cwd, "diff", "--stat=120,100", ref], {
          timeout: 2_000,
          maxBuffer: 4 * 1024 * 1024,
        })
      ).stdout.trim();
    } catch {
      const fallbackRef = headCommit ?? GIT_EMPTY_TREE_SHA;
      statOut = await execFileAsync("git", ["-C", cwd, "diff", "--stat=120,100", fallbackRef], {
        timeout: 2_000,
        maxBuffer: 4 * 1024 * 1024,
      }).then((r) => r.stdout.trim(), () => "");
    }

    const untrackedOut = await execFileAsync(
      "git",
      ["-C", cwd, "ls-files", "--others", "--exclude-standard"],
      { timeout: 2_000, maxBuffer: 16 * 1024 * 1024 },
    ).then(
      (r) => r.stdout.trim(),
      (err: unknown) => {
        const partial = (err as { stdout?: unknown } | null)?.stdout;
        return typeof partial === "string" ? partial.trim() : "";
      },
    );

    const rawLines = statOut
      ? statOut
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
      : [];
    const summaryLine = rawLines.length > 0 && /\d+\s+files?\s+changed/.test(rawLines.at(-1)!) ? rawLines.pop()! : "";
    let files = summaryLine ? Number(summaryLine.match(/(\d+)\s+files?\s+changed/)?.[1] ?? 0) : 0;
    const additions = summaryLine ? Number(summaryLine.match(/(\d+)\s+insertions?\(\+\)/)?.[1] ?? 0) : 0;
    const deletions = summaryLine ? Number(summaryLine.match(/(\d+)\s+deletions?\(-\)/)?.[1] ?? 0) : 0;

    const untrackedFiles = untrackedOut
      ? untrackedOut
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
      : [];
    files += untrackedFiles.length;
    const statLines = [
      ...rawLines.slice(0, 16),
      ...untrackedFiles.slice(0, Math.max(0, 16 - rawLines.length)).map((f) => `${f} | untracked`),
    ];
    if (files === 0 && statLines.length === 0) return null;
    return { files, additions, deletions, statLines };
  } catch {
    return null;
  }
}

function parseWorkbenchHidden(raw: unknown): PersistedWorkbenchHidden {
  const parseMap = (obj: unknown): Record<string, number> => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (typeof k === "string" && k.trim() && typeof v === "number" && Number.isFinite(v)) out[k] = v;
    }
    return out;
  };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { items: {} };
  const rec = raw as Record<string, unknown>;
  const settled = parseMap(rec.settled);
  return {
    items: parseMap(rec.items),
    ...(Object.keys(settled).length > 0 ? { settled } : {}),
  };
}

function sanitizeBranchName(raw: string): string {
  const cleaned = raw.trim().replace(/[^A-Za-z0-9._/-]+/g, "-").replace(/^\/+|\/+$/g, "");
  if (!cleaned || cleaned.includes("..")) throw new BotError("Invalid branch name");
  return cleaned.slice(0, 120);
}

const worktreeCreationLocks = new Map<string, Promise<string>>();

async function ensureGitWorktree(repoPath: string, wtRoot: string, branch: string): Promise<string> {
  const dirName = branch.replace(/\//g, "-");
  const targetDir = resolve(wtRoot, dirName);
  const inFlight = worktreeCreationLocks.get(targetDir);
  if (inFlight) return inFlight;
  const task = (async () => {
    if (await stat(targetDir).then((s) => s.isDirectory(), () => false)) {
      await syncIgnoredProjectGuidesToWorktree(repoPath, targetDir);
      return targetDir;
    }
    await mkdir(wtRoot, { recursive: true });
    const hasRef = await execFileAsync("git", ["-C", repoPath, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).then(() => true, () => false);
    const args = hasRef
      ? ["-C", repoPath, "worktree", "add", targetDir, branch]
      : ["-C", repoPath, "worktree", "add", "-b", branch, targetDir];
    try {
      await execFileAsync("git", args);
    } catch (err) {
      if (await stat(targetDir).then((s) => s.isDirectory(), () => false)) {
        await syncIgnoredProjectGuidesToWorktree(repoPath, targetDir);
        return targetDir;
      }
      throw err;
    }
    await syncIgnoredProjectGuidesToWorktree(repoPath, targetDir);
    return targetDir;
  })();
  worktreeCreationLocks.set(targetDir, task);
  try { return await task; }
  finally { if (worktreeCreationLocks.get(targetDir) === task) worktreeCreationLocks.delete(targetDir); }
}

async function writeAtomicFile(path: string, content: string, mode: number, current?: () => boolean): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, content, { mode });
  for (let attempt = 0; ; attempt++) {
    try {
      // The ledger queue and temporary-file write can both outlive a turn.
      // Do not promote a superseded snapshot, including on a Windows retry.
      if (current?.() === false) {
        await rm(tmp, { force: true });
        return;
      }
      // A promise-based rename hands this operation to the worker pool. A new
      // turn can be enqueued before the worker actually replaces ledger.json.
      // Keep only this same-directory commit synchronous for guarded writes.
      if (current) renameSync(tmp, path);
      else await rename(tmp, path);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < 5) {
        await new Promise((resolve) => setTimeout(resolve, 30 * (attempt + 1)));
        continue;
      }
      await rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  }
}
