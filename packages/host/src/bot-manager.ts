import { exec, execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { chmod, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import {
  ORBIS_DEFAULT_BOT_ID,
  botRuntimeId,
  botSkillTargetId,
  isBotRuntimeId,
  type AgentKind,
  type BotCollabGroup,
  type BotCollabNode,
  type BotCollabVerdict,
  type BotDispatchItem,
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
import { WorkerProgress, WORKER_WAIT_HINT } from "./bot-worker-progress.js";
import { approvalKey, BotBackgroundQueue, eligibleApproval, eventKey, recordActivity, type BotNotice } from "./bot-background-events.js";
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
import { BotCoreEngine } from "./bot-core-engine.js";
import { BotHistoryService, type BotHistorySessionRecord } from "./bot-history.js";
import {
  READD_GUARD_WINDOW_MS,
  TIDY_UP_OPS_MAX_LOSS,
  appendArchiveLines,
  appendJournalEntry,
  applyReaddGuard,
  extractSelectedLines,
  formatMemoryLineRefs,
  readTopicSummaries,
  recordForgottenDiff,
  sanitizeTopicSlug,
  searchBotMemory,
  type ForgottenMemoryEntry,
} from "./bot-memory.js";
import { BotModelResolver } from "./bot-model-resolver.js";
import { type BackgroundRunPower, createBackgroundRunPower } from "./bot-power.js";
import {
  DEFAULT_BOT_SOUL,
  buildBotForemanSystemPrompt,
  isDefaultBotSoul,
  migrateLegacyDefaultSoul,
  renderBotCliScript,
  renderWorkerDispatchPrompt,
} from "./bot-preamble.js";
import { extractSoulSpecialty, formatProjectScopeSummary, normalizeProjectDirs, pathBasename } from "./bot-templates.js";
import {
  createBotForemanTools,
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
const INTERNAL_STATE_FILE = "internal-state.json";
const MAX_ITEMS = 64;
const MAX_RETIRED_IDS = 64;
const MAX_MANAGED_IDS = 256;
const MAX_PENDING_NOTICES = 32;
// Delay only business inferences and non-urgent reminders, never the runtime or the chat queue.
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

type PersistedBotLedger = {
  version: 2;
  notices?: BotNotice[];
  // Durable hand-off between terminal receipt and notification / dependent launch.
  settling?: string;
  revision: number;
  enabled: boolean;
  allowApprovalDelegation: boolean;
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
  modelId?: string | null;
  thinkingLevel?: BotThinkingLevel;
  settledRecords?: BotSettledRecord[];
  collabGroups?: PersistedCollabGroupRecord[];
};

type PersistedItemMeta = {
  workerToken: string;
  turnId?: string;
  previousTurns?: string[];
  /** turn.finished can precede the idle metadata. Only a matching idle may drain it. */
  finished?: { summary: string };
  inferredIdle?: boolean;
  handled?: string[];
  approval?: { key: string; requestId: string; extensionId: string; phase: "checking" | "manual" | "submitted" };
  chainId?: string;
  taskPrompt?: string;
  keepOpen?: boolean;
  awaitingTurnStart?: boolean;
  reportedOutcome?: "succeeded" | "failed";
  activeQuestion?: { question: string; options?: string[] };
  autoReleaseAt?: number;
};

export type QueuedDispatchSpec = {
  id: string;
  afterIds: string[];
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
  listCatalogSessions?: () => Promise<readonly BotHistorySessionRecord[]>;
  listKnownDirectories?: () => Promise<readonly string[]>;
  activateSession: (params: {
    target:
      | { type: "new"; agentKind: AgentKind; cwd: string }
      | { type: "resume"; agentKind: AgentKind; sessionId: string };
    purpose?: "worker" | "user";
    prompt?: string;
    configuration?: SessionConfigurationValues;
  }) => Promise<{ agentKind: AgentKind; sessionId: string | null; runtimeId: string }>;
  sendPrompt: (params: {
    runtimeId: string;
    agentKind: AgentKind;
    sessionId: string;
    text: string;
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
    options?: { displayText?: string },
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
  #internalCache: PersistedBotInternalState | undefined;
  readonly #migratedLegacyRuntimeIds = new Set<string>();
  readonly #migratedLegacySessionIds = new Set<string>();
  readonly #background = new BotBackgroundQueue();
  readonly #backgroundTimeoutMs: number;
  #loadingLedger: Promise<PersistedBotLedger> | undefined;
  #loadingInternal: Promise<PersistedBotInternalState> | undefined;
  #authorizationEpoch = 0;
  #events = Promise.resolve();
  #writes = Promise.resolve();
  readonly #checking = new Set<string>();
  readonly #progress = new Map<string, WorkerProgress>();
  readonly #edgeTimers = new Map<BotDispatchItem, Map<WorkerEdge, ReturnType<typeof setTimeout>>>();
  #sawRunning = new WeakSet<BotDispatchItem>();
  #disposed = false;
  #lastOwnerPrompt: string | undefined;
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
    this.#backgroundTimeoutMs = options?.backgroundTimeoutMs ?? 15_000;
    this.#autoReleaseMs = Math.max(0, options?.autoReleaseMs ?? DEFAULT_AUTO_RELEASE_MS);
    this.#power = options?.power ?? createBackgroundRunPower();
    this.#extensionManager = options?.extensionManager;

    this.#modelResolver =
      options?.modelResolver ??
      new BotModelResolver({
        ...(options?.providers ? { providers: options.providers } : {}),
        botAuthPath: join(this.#stateDir, "bot", "auth.json"),
      });

    this.#historyService = new BotHistoryService({
      listSessions: () => this.#collectHistorySessionRecords(),
      readSessionTranscript: async (session, maxMessages) => {
        if (!session.runtimeId || !this.#callbacks?.readSessionOutput) return [];
        const out = await this.#callbacks
          .readSessionOutput({
            runtimeId: session.runtimeId,
            sessionId: session.sessionId,
            limit: maxMessages,
          })
          .catch(() => null);
        if (!out) return [];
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
      tools: createBotForemanTools(this.#createForemanToolCallbacks()),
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

  recordOwnerPrompt(text: string): void {
    this.#lastOwnerPrompt = text;
  }

  async drainPendingNotices(): Promise<void> {
    const ledger = await this.#loadLedger();
    await this.#reconcileBotDiskAfterTurn(ledger);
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

  async ownedTargetSet(): Promise<{ homeDir: string; runtimeIds: string[]; sessionIds: string[] }> {
    const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
    const runtimeIds = new Set<string>([this.runtimeId]);
    const sessionIds = new Set<string>([this.runtimeId]);
    if (ledger.runtimeId) runtimeIds.add(ledger.runtimeId);
    if (ledger.sessionId) sessionIds.add(ledger.sessionId);
    for (const rid of internal.retiredBotRuntimeIds) if (rid) runtimeIds.add(rid);
    for (const sid of internal.retiredBotSessionIds) if (sid) sessionIds.add(sid);
    for (const item of ledger.items) {
      if (item.origin !== "watched") {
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

  async collectOwnedTargets(): Promise<{ homeDirs: string[]; runtimeIds: string[]; sessionIds: string[] }> {
    const owned = await this.ownedTargetSet();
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
    const ledger = await this.#loadLedger();
    const internal = await this.#loadInternalState();
    if (ledger.enabled) {
      await this.ensureHome();
    }
    this.#restoreTimers(ledger, internal);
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
      hasPendingItems || internal.queuedDispatches.length > 0 || internal.waits.length > 0;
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

  async #runScheduledTidyUp(): Promise<boolean> {
    return (await this.#background.run(signal => this.#coreEngine.tidyMemory(signal), 60_000)) ?? false;
  }

  async #runScheduledLookAround(): Promise<boolean> {
    await this.#recoverEvents();
    return true;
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
      ledger.revision += 1;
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

  async #loadLedger(): Promise<PersistedBotLedger> {
    if (this.#ledgerCache) return this.#ledgerCache;
    return this.#loadingLedger ??= this.#readLedger().finally(() => { this.#loadingLedger = undefined; });
  }

  async #readLedger(): Promise<PersistedBotLedger> {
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
      this.#ledgerCache = {
        version: 2,
        revision:
          typeof raw.revision === "number" && Number.isSafeInteger(raw.revision) && raw.revision >= 0
            ? raw.revision
            : 0,
        enabled,
        allowApprovalDelegation: raw.allowApprovalDelegation === true,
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
        notices: Array.isArray(raw.notices) ? raw.notices.slice(-MAX_PENDING_NOTICES) : [],
        items: Array.isArray(raw.items) ? (raw.items as BotDispatchItem[]).slice(0, MAX_ITEMS) : [],
        modelId:
          typeof raw.modelId === "string" && raw.modelId.trim()
            ? raw.modelId.trim().slice(0, 160)
            : null,
        ...(typeof raw.thinkingLevel === "string"
          ? { thinkingLevel: raw.thinkingLevel as BotThinkingLevel }
          : {}),
        settledRecords: Array.isArray(raw.settledRecords)
          ? (raw.settledRecords as BotSettledRecord[]).slice(-64)
          : [],
        collabGroups: Array.isArray(raw.collabGroups)
          ? (raw.collabGroups as PersistedCollabGroupRecord[]).slice(-16)
          : [],
      };
      if (needsMigrationSave) {
        await writeAtomicFile(this.#ledgerPath, `${JSON.stringify(this.#ledgerCache, null, 2)}\n`, 0o600).catch(
          () => undefined,
        );
      }
    } catch {
      this.#ledgerCache = {
        version: 2,
        revision: 0,
        enabled: true,
        allowApprovalDelegation: false,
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
    return this.#ledgerCache;
  }

  async #saveLedger(ledger: PersistedBotLedger): Promise<void> {
    this.#ledgerCache = ledger;
    this.#syncProgress(ledger);
    await this.#persist(this.#ledgerPath, ledger);
  }

  async #loadInternalState(): Promise<PersistedBotInternalState> {
    if (this.#internalCache) return this.#internalCache;
    return this.#loadingInternal ??= this.#readInternal().finally(() => { this.#loadingInternal = undefined; });
  }

  async #readInternal(): Promise<PersistedBotInternalState> {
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
              ...(v.awaitingTurnStart ? { awaitingTurnStart: true } : {}),
              ...(v.inferredIdle ? { inferredIdle: true } : {}),
              ...(v.finished && typeof v.finished.summary === "string" ? { finished: { summary: v.finished.summary.slice(0, 1024) } } : {}),
              ...(v.turnId ? { turnId: v.turnId } : {}),
              ...(v.chainId ? { chainId: v.chainId } : {}),
              ...(v.approval?.key ? { approval: v.approval } : {}),
              ...(Array.isArray(v.previousTurns) ? { previousTurns: v.previousTurns.slice(-12) } : {}),
              ...(Array.isArray(v.handled) ? { handled: v.handled.slice(-32) } : {}),
              ...(typeof v.taskPrompt === "string" && v.taskPrompt.trim() ? { taskPrompt: v.taskPrompt } : {}),
              ...(v.keepOpen === true ? { keepOpen: true } : {}),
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
                  Array.isArray((q as QueuedDispatchSpec).afterIds) &&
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
    return buildBotForemanSystemPrompt({
      botId: this.#botId,
      name: ledger.name,
      homeDir: this.#homeDir,
      worktreeRoot: ledger.worktreeRoot,
      projectDirs: ledger.projectDirs ?? [],
      allowApprovalDelegation: ledger.allowApprovalDelegation,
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
      items: ledger.items,
      collabGroups: (ledger.collabGroups ?? []).map((r) => r.group),
      queuedCount: internal.queuedDispatches.length,
      waitsCount: internal.waits.length,
      peerBots: peers,
    });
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
      if (!byKey.has(key)) {
        const repoPath = c.repoPath ?? (await this.#normalizeRepoDirectory(c.cwd));
        byKey.set(key, { ...c, repoPath });
      }
    }

    for (const item of ledger.items) {
      if (!item.sessionId || isBotRuntimeId(item.sessionId)) continue;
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

      readSession: async ({ sessionId, maxMessages, maxBytes }) => {
        const ledger = await this.#loadLedger();
        const cb = this.#callbacks;
        const limit = Math.max(1, Math.min(50, maxMessages ?? 20));
        const matchedItem = ledger.items.find(
          (i) => i.id === sessionId || i.runtimeId === sessionId || i.sessionId === sessionId,
        );
        const liveSessions = cb ? await cb.listSessions().catch(() => []) : [];
        const matchedLive = liveSessions.find(
          (s) => s.runtimeId === sessionId || s.sessionId === sessionId,
        );
        const targetRuntime = matchedItem?.runtimeId ?? matchedLive?.runtimeId ?? null;
        const targetSession = matchedItem?.sessionId ?? matchedLive?.sessionId ?? sessionId;
        if (targetRuntime && cb?.readSessionOutput) {
          const out = await cb.readSessionOutput({
            runtimeId: targetRuntime,
            sessionId: targetSession,
            limit,
          });
          if (out && out.entries.length > 0) {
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

      sendToWorker: async (args) => this.#sendToWorkerFromTool(args),

      stopWorker: async ({ itemId }) => {
        const res = await this.handleControl({ action: "stop_worker", itemId });
        return { status: res.status, message: res.message };
      },

      cancelQueuedWorker: async ({ itemId }) => {
        const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
        const before = internal.queuedDispatches.length;
        internal.queuedDispatches = internal.queuedDispatches.filter((q) => q.id !== itemId);
        if (internal.queuedDispatches.length < before) {
          ledger.revision += 1;
          await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
          this.#notify(await this.read());
          return { status: "applied", message: `已取消排队任务 ${itemId}` };
        }
        const res = await this.handleControl({ action: "cancel_queued", itemId });
        return { status: res.status, message: res.message };
      },

      cleanupWorktree: async ({ itemId, force }) => {
        const res = await this.handleControl({
          action: "cleanup_worktree",
          itemId,
          ...(force !== undefined ? { force } : {}),
        });
        return { status: res.status, message: res.message };
      },

      orchestrateCollaboration: async (args) => {
        const mapNode = (n: BotForemanCollabNodeToolInput): CollabNodeInput => ({
          nodeId: n.nodeId,
          title: n.title,
          role: n.role,
          agentKind: n.agentKind,
          prompt: n.prompt,
          ...(n.dependsOn !== undefined ? { dependsOn: n.dependsOn } : {}),
          ...(n.joinMode !== undefined ? { joinMode: n.joinMode } : {}),
          ...(n.branch !== undefined ? { branch: n.branch } : {}),
          ...(n.workspaceFrom !== undefined ? { workspaceFrom: n.workspaceFrom } : {}),
          ...(n.readOnly !== undefined ? { readOnly: n.readOnly } : {}),
          ...(n.reworkToNodeId
            ? { reworkTarget: { nodeId: n.reworkToNodeId, maxRounds: n.maxReworkRounds ?? 3 } }
            : {}),
        });
        const res = await this.orchestrateCollaboration({
          title: args.title,
          mode: args.mode ?? "graph",
          ...(args.draft !== undefined ? { draft: args.draft } : {}),
          ...(args.repoPath !== undefined ? { repoPath: args.repoPath } : {}),
          ...(args.maxRounds !== undefined ? { maxRounds: args.maxRounds } : {}),
          ...(args.initialContract !== undefined ? { initialContract: args.initialContract } : {}),
          nodes: args.nodes.map(mapNode),
        });
        return {
          groupId: res.group.groupId,
          mode: res.group.mode,
          status: res.group.status,
          launchedNodeIds: res.launchedNodeIds,
        };
      },

      addCollabNode: async ({ groupId, ...n }) => {
        const res = await this.addCollabNode(groupId, {
          nodeId: n.nodeId,
          title: n.title,
          role: n.role,
          agentKind: n.agentKind,
          prompt: n.prompt,
          ...(n.dependsOn !== undefined ? { dependsOn: n.dependsOn } : {}),
          ...(n.joinMode !== undefined ? { joinMode: n.joinMode } : {}),
          ...(n.branch !== undefined ? { branch: n.branch } : {}),
          ...(n.workspaceFrom !== undefined ? { workspaceFrom: n.workspaceFrom } : {}),
          ...(n.readOnly !== undefined ? { readOnly: n.readOnly } : {}),
          ...(n.reworkToNodeId
            ? { reworkTarget: { nodeId: n.reworkToNodeId, maxRounds: n.maxReworkRounds ?? 3 } }
            : {}),
        });
        return { nodeId: res.node.nodeId, launched: res.launched };
      },

      selectRaceWinner: async ({ groupId, nodeId }) => {
        const res = await this.handleControl({ action: "select_race_winner", groupId, nodeId });
        return { status: res.status, message: res.message };
      },

      cancelCollabGroup: async ({ groupId }) => {
        const res = await this.handleControl({ action: "stop_collab_group", groupId });
        return { status: res.status, message: res.message };
      },

      listApprovals: async () => {
        const ledger = await this.#loadLedger();
        const cb = this.#callbacks;
        const hostApprovals = cb?.listApprovals
          ? this.#visibleApprovals(ledger, await cb.listApprovals({}))
          : [];
        const workbenchActions = ledger.items
          .filter((i) => i.status === "needs_you")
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
        const ledger = await this.#loadLedger();
        const item = ledger.items.find(i => i.id === itemId);
        if (item?.pendingAction?.kind === "approval") {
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

      memoryShow: async ({ target, topic }) => {
        await this.ensureHome();
        if (topic) {
          const slug = sanitizeTopicSlug(topic);
          const text = await readFile(join(this.#homeDir, "memory", `${slug}.md`), "utf8").catch(() => "");
          return { topic: slug, content: text || "(empty)" };
        }
        const [files, topics] = await Promise.all([this.#readHomeFiles(), readTopicSummaries(this.#homeDir)]);
        const mode = target ?? "memory";
        return {
          ...(mode === "soul" || mode === "all" ? { soul: files.soul } : {}),
          ...(mode === "memory" || mode === "all"
            ? {
                memoryWithRefs: formatMemoryLineRefs(files.memory),
                topics: topics.map((t) => ({ fileName: t.fileName, lineCount: t.lineCount })),
              }
            : {}),
        };
      },

      memorySearch: async ({ query }) => {
        await this.ensureHome();
        const found = await searchBotMemory(this.#homeDir, query, { includeArchive: true, limit: 30 });
        return { text: found.text, hits: found.hits };
      },

      memoryUpdate: async ({ target, topic, entry }) => {
        await this.ensureHome();
        const trimmed = entry.trim();
        if (!trimmed) return { ok: false, error: "entry 不能为空" };
        const day = new Date().toISOString().slice(0, 10);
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
          const prefix = existing.trim() ? `${existing.trimEnd()}\n` : `# ${slug}\n\n`;
          await writeAtomicFile(topicPath, `${prefix}- ${day}: ${trimmed}\n`, 0o600);
          const ledger = await this.#loadLedger();
          ledger.revision += 1;
          await this.#saveLedger(ledger);
          this.#notify(await this.read());
          return { ok: true, target: "topic", topic: slug };
        }
        const files = await this.#readHomeFiles();
        const line = trimmed.startsWith("- ") ? trimmed : `- ${day}: ${trimmed}`;
        const nextMem = `${files.memory.trimEnd()}${files.memory.trim() ? "\n" : ""}${line}\n`;
        await this.configure({ memory: nextMem }, { actor: "bot" });
        return { ok: true, target: "memory" };
      },

      memoryForget: async ({ entry }) => {
        const res = await this.handleControl({ action: "revoke_memory", memoryEntry: entry });
        return { ok: res.status === "applied", status: res.status, message: res.message };
      },

      memoryDemote: async ({ entry, topic }) => {
        await this.ensureHome();
        const slug = sanitizeTopicSlug(topic);
        const cur = await readFile(this.#memoryPath, "utf8").catch(() => "");
        let selectedLines: string[] = [];
        let remainingMemory = cur;
        if (/^L\d+#[0-9a-f]{4}/i.test(entry.trim())) {
          const extracted = extractSelectedLines(cur, entry.trim());
          selectedLines = extracted.selected;
          remainingMemory = extracted.remainingMemory;
        } else {
          const lines = cur.split(/\r?\n/);
          const kept: string[] = [];
          for (const line of lines) {
            if (line.includes(entry.trim())) selectedLines.push(line);
            else kept.push(line);
          }
          if (selectedLines.length === 0) {
            return { ok: false, error: `未在 MEMORY.md 中找到匹配项: ${entry}` };
          }
          remainingMemory = kept.join("\n").trim() ? `${kept.join("\n").trimEnd()}\n` : "";
        }
        const topicPath = join(this.#homeDir, "memory", `${slug}.md`);
        const existingTopic = await readFile(topicPath, "utf8").catch(() => "");
        const topicPrefix = existingTopic.trim() ? `${existingTopic.trimEnd()}\n` : `# ${slug}\n\n`;
        await writeAtomicFile(topicPath, `${topicPrefix}${selectedLines.join("\n")}\n`, 0o600);
        await writeAtomicFile(this.#memoryPath, remainingMemory, 0o600);
        const ledger = await this.#loadLedger();
        ledger.revision += 1;
        await this.#saveLedger(ledger);
        this.#notify(await this.read());
        return { ok: true, topic: slug, count: selectedLines.length };
      },

      memoryRetire: async ({ entries }) => {
        await this.ensureHome();
        const cur = await readFile(this.#memoryPath, "utf8").catch(() => "");
        const nonEmptyBefore = cur.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
        const lines = cur.split(/\r?\n/);
        const retired: string[] = [];
        const kept: string[] = [];
        const needles = entries.map((e) => e.trim()).filter(Boolean);
        if (needles.length === 1 && /^L\d+#[0-9a-f]{4}/i.test(needles[0]!)) {
          const extracted = extractSelectedLines(cur, needles[0]!);
          retired.push(...extracted.selected);
          kept.push(...extracted.remainingMemory.split(/\r?\n/));
        } else {
          for (const line of lines) {
            if (line.trim() && needles.some((needle) => line.includes(needle))) {
              retired.push(line);
            } else {
              kept.push(line);
            }
          }
        }
        if (retired.length === 0) {
          return { ok: false, error: "没有匹配到待归档的记忆行" };
        }
        if (nonEmptyBefore >= 4) {
          const maxAllowed = Math.max(1, Math.floor(nonEmptyBefore * TIDY_UP_OPS_MAX_LOSS));
          if (retired.length > maxAllowed) {
            return {
              ok: false,
              error: `单次最多归档 25% 条目（当前请求 ${retired.length}/${nonEmptyBefore}，上限 ${maxAllowed}），请改用 memory_demote 下沉到专题文件。`,
            };
          }
        }
        await appendArchiveLines(this.#homeDir, "retired", retired);
        const nextMemory = kept.join("\n").trim() ? `${kept.join("\n").trimEnd()}\n` : "";
        await this.configure({ memory: nextMemory }, { actor: "bot" });
        return { ok: true, count: retired.length };
      },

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

  #visibleApprovals(ledger: PersistedBotLedger, approvals: readonly BotPendingApproval[]) {
    return approvals.filter(a => ledger.items.some(i => i.status === "needs_you" && i.runtimeId === a.runtimeId &&
      i.sessionId === a.sessionId && i.agentKind === a.agentKind)).map(a => ({
      runtimeId: a.runtimeId, sessionId: a.sessionId, agentKind: a.agentKind, kind: a.kind,
      requestId: a.requestId, extensionId: a.extensionId, title: "请在子会话核对原始请求",
    }));
  }

  async #inspectWorkbench() {
    const cb = this.#callbacks;
    const [ledger, internal, snap] = await Promise.all([
      this.#loadLedger(),
      this.#loadInternalState(),
      this.read(),
    ]);
    const sessions = cb ? await cb.listSessions().catch(() => []) : [];
    const repos = await this.#discoverRepositories(ledger);
    const retiredRt = new Set(internal.retiredBotRuntimeIds);
    const retiredSess = new Set(internal.retiredBotSessionIds);
    const externalSessions = sessions.filter(
      (s) =>
        !this.#isInsideBotHome(s.cwd) &&
        (!s.runtimeId || (!isBotRuntimeId(s.runtimeId) && !retiredRt.has(s.runtimeId))) &&
        !isBotRuntimeId(s.sessionId) &&
        !retiredSess.has(s.sessionId),
    );
    const approvals = cb?.listApprovals
      ? this.#visibleApprovals(ledger, await cb.listApprovals({}))
      : [];
    const needsYouItems = snap.items.filter((i) => i.status === "needs_you");
    const runningItems = snap.items.filter((i) => i.status === "running");
    const failedItems = snap.items.filter((i) => i.status === "failed");
    const trackedRuntimes = new Set(snap.items.map((i) => i.runtimeId).filter(Boolean));
    const untrackedSessions = externalSessions.filter((s) => !s.runtimeId || !trackedRuntimes.has(s.runtimeId));
    return {
      approvals,
      needsYouItems,
      runningItems,
      failedItems,
      queuedDispatches: internal.queuedDispatches,
      waits: internal.waits,
      untrackedSessions,
      repos,
    };
  }

  async #dispatchWorkerFromTool(args: {
    title: string;
    repoPath?: string;
    prompt: string;
    agentKind?: AgentKind;
    branch?: string;
    afterIds?: string[];
    attachments?: string[];
    inheritCwd?: string;
  }): Promise<unknown> {
    const cb = this.#callbacks;
    if (!cb) throw new BotError("电脑端服务未就绪");
    const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
    const afterIds = args.afterIds ? [...new Set(args.afterIds.map((s) => s.trim()).filter(Boolean))] : [];
    const byItemId = new Map(ledger.items.map((i) => [i.id, i]));
    const byQueuedId = new Map(internal.queuedDispatches.map((q) => [q.id, q]));

    for (const depId of afterIds) {
      const liveDep = byItemId.get(depId);
      const queuedDep = byQueuedId.get(depId);
      if (!liveDep && !queuedDep) {
        return { ok: false, error: `未知的前置任务: ${depId}` };
      }
      if (liveDep?.status === "failed") {
        return { ok: false, error: `前置任务 ${depId} 已失败` };
      }
    }

    const resolvedRepo = await this.#resolveProjectRepoInput(args.repoPath, ledger);
    if (!resolvedRepo.ok) {
      return { ok: false, error: resolvedRepo.error };
    }
    const repoPath = resolvedRepo.repoPath;

    const dispatchable = cb.dispatchableAgents ? cb.dispatchableAgents() : cb.availableAgents();
    const agentKind = this.#selectWorkerAgent(args.agentKind, dispatchable);
    if (!agentKind) {
      return { ok: false, error: "电脑端当前没有可用的编码 Agent，请先在 Orbis Host 中启用至少一种编码 Agent" };
    }

    const branch = args.branch?.trim() ? sanitizeBranchName(args.branch) : null;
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
        id: itemId,
        afterIds,
        title,
        repoPath,
        branch,
        worktreeRoot: ledger.worktreeRoot,
        inheritCwd,
        agentKind,
        keepOpen: false,
        noEnvelope: false,
        prompt: promptWithFiles,
        createdAt: Date.now(),
      };
      internal.queuedDispatches.push(queued);
      ledger.revision += 1;
      await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
      this.#notify(await this.read());
      return { ok: true, status: "queued", itemId: queued.id, agentKind, afterIds };
    }

    const upstreamSummaries = afterIds.map((depId) => {
      const dep = byItemId.get(depId)!;
      return { id: dep.id, title: dep.title, summary: dep.summary };
    });
    const item = await this.#launchWorkerItem(ledger, internal, {
      id: itemId,
      title,
      repoPath,
      branch,
      worktreeRoot: ledger.worktreeRoot,
      inheritCwd,
      agentKind,
      keepOpen: false,
      noEnvelope: false,
      prompt: promptWithFiles,
      upstreamSummaries,
    });
    ledger.revision += 1;
    await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
    this.#notify(await this.read());
    return {
      ok: true,
      status: "running",
      itemId: item.id,
      agentKind: item.agentKind,
      cwd: item.cwd,
      branch: item.branch,
      runtimeId: item.runtimeId,
      sessionId: item.sessionId,
    };
  }

  async #sendToWorkerFromTool(args: {
    itemId: string;
    message: string;
    attachments?: string[];
    rework?: boolean;
  }): Promise<unknown> {
    const cb = this.#callbacks;
    if (!cb) throw new BotError("电脑端服务未就绪");
    const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
    const item = ledger.items.find((i) => i.id === args.itemId || i.runtimeId === args.itemId);
    if (!item) return { ok: false, error: `未找到工作台任务: ${args.itemId}` };

    const meta = internal.itemMeta[item.id];
    if (meta?.approval) return { ok: false, error: "请先处理当前请求" };
    const token = meta?.workerToken ? randomBytes(12).toString("hex") : undefined;
    const body =
      args.attachments && args.attachments.length > 0
        ? `${args.message}\n\n[参考文件绝对路径：${args.attachments.join(", ")}]`
        : args.message;

    // A new owner-authorized turn retires the previous worker capability.
    const promptText = token ? renderWorkerDispatchPrompt({
      itemId: item.id, binPath: this.#binPath, targetCwd: item.cwd, workerToken: token, prompt: body,
    }) : body;
    let runtimeId = item.runtimeId;
    let sessionId = item.sessionId;
    if (!runtimeId && sessionId) {
      const resumed = await cb.activateSession({
        target: { type: "resume", agentKind: item.agentKind, sessionId },
        purpose: item.origin === "watched" ? "user" : "worker",
        prompt: promptText,
      });
      runtimeId = resumed.runtimeId;
      sessionId = resumed.sessionId;
      item.runtimeId = runtimeId;
      item.sessionId = sessionId;
    } else {
      if (!runtimeId || !sessionId) {
        return { ok: false, error: `任务 ${item.id} 当前不在线且无可恢复会话` };
      }
      const sent = await cb.sendPrompt({
        runtimeId,
        agentKind: item.agentKind,
        sessionId,
        text: promptText,
      });
      if (!sent) return { ok: false, error: `任务 ${item.id} 会话不在线` };
    }

    this.#cancelEdges(item);
    this.#cancelAutoRelease(item.id);
    if (meta) {
      if (token) meta.workerToken = token;
      if (meta.turnId) meta.previousTurns = [...(meta.previousTurns ?? []), meta.turnId].slice(-12);
      delete meta.turnId;
      delete meta.inferredIdle;
      delete meta.finished;
      delete meta.activeQuestion;
      delete meta.reportedOutcome;
      delete meta.autoReleaseAt;
      meta.awaitingTurnStart = true;
      await this.#saveInternalState(internal);
    }
    item.status = "running";
    item.pendingPrompt = null;
    item.pendingAction = null;
    if (args.rework) item.round = Math.min(99, (item.round ?? 1) + 1);
    recordActivity(item, args.rework ? "开始返工" : "已回复子会话");
    item.updatedAt = Date.now();
    ledger.revision += 1;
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
    if (requested && available.includes(requested)) return requested;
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
      if (item.runtimeId && meta?.autoReleaseAt && !meta.keepOpen && !this.#autoReleaseTimers.has(item.id)) {
        this.#scheduleAutoRelease(item.id, Math.max(50, meta.autoReleaseAt - now));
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
    if (!item || !item.runtimeId || !meta || meta.keepOpen || !meta.reportedOutcome) {
      if (meta?.autoReleaseAt) {
        delete meta.autoReleaseAt;
        await this.#saveInternalState(internal);
      }
      return;
    }
    if (item.status !== "completed" && item.status !== "failed") return;
    const rtStatus = cb.runtimeStatus(item.runtimeId, item.sessionId);
    if (rtStatus === "running" || rtStatus === "needs_you") {
      meta.autoReleaseAt = Date.now() + this.#autoReleaseMs;
      await this.#saveInternalState(internal);
      this.#scheduleAutoRelease(itemId, this.#autoReleaseMs);
      return;
    }
    if (rtStatus === "idle") {
      const closed = await cb
        .closeRuntime({
          runtimeId: item.runtimeId,
          agentKind: item.agentKind,
          sessionId: item.sessionId,
        })
        .catch(() => false);
      if (!closed) return;
    }
    item.runtimeId = null;
    item.updatedAt = Date.now();
    delete meta.autoReleaseAt;
    ledger.revision += 1;
    await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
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
    const trimmed = candidatePath?.trim();
    if (!trimmed || !isAbsolute(trimmed)) return false;
    const candVariants = this.#canonicalPathVariants(trimmed);
    const allowedRoots: string[] = [...boundDirs];
    if (ledger.worktreeRoot) allowedRoots.push(ledger.worktreeRoot);
    for (const item of ledger.items) {
      if (item.cwd) allowedRoots.push(item.cwd);
    }
    for (const rec of ledger.collabGroups ?? []) {
      for (const n of rec.group.nodes) {
        if (n.cwd) allowedRoots.push(n.cwd);
      }
    }
    for (const root of allowedRoots) {
      for (const rv of this.#canonicalPathVariants(root)) {
        const prefix = rv.endsWith(sep) ? rv : `${rv}${sep}`;
        for (const cv of candVariants) {
          if (cv === rv || cv.startsWith(prefix)) return true;
        }
      }
    }
    return false;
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
    const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
    const { soul, memory } = await this.#readHomeFiles();
    const cb = this.#callbacks;
    const availableAgents = cb
      ? [...(cb.dispatchableAgents ? cb.dispatchableAgents() : cb.availableAgents())]
      : [];
    const [modelProbe, rawCandidates] = await Promise.all([
      this.#modelResolver.resolve(ledger.modelId).catch(() => ({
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
    const activeInfo = this.#coreEngine.getActiveModelInfo();
    const modelLabel = activeInfo
      ? `${activeInfo.provider}/${activeInfo.id}`
      : modelProbe.ready
        ? modelProbe.modelLabel
        : (ledger.modelId ?? null);
    const runningCount = ledger.items.filter((i) => i.status === "running").length;
    const itemNeedsYouIds = new Set(ledger.items.filter((i) => i.status === "needs_you").map((i) => i.id));
    const groupActionableCount = (ledger.collabGroups ?? []).filter(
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
    for (const item of ledger.items) {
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
    const knownDirectories = cb
      ? await this.#discoverAllHostDirectories(ledger).catch(() => [...(ledger.projectDirs ?? [])])
      : [...(ledger.projectDirs ?? [])];
    const scopedRepos = knownDirectories.filter((d) => this.#isPathWithinProjectScope(d, ledger));
    if (cb) {
      const liveSessions = await cb.listSessions().catch(() => [] as readonly BotSessionSummary[]);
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
      autoTidyUp: ledger.autoTidyUp,
      lookAroundEnabled: ledger.lookAroundEnabled,
      lookAroundIntervalMinutes: ledger.lookAroundIntervalMinutes,
      lastTidyUpAt: internal.lastTidyUpAt,
      lastLookAroundAt: internal.lastLookAroundAt,
      name: ledger.name,
      availableAgents,
      homeDir: this.#homeDir,
      worktreeRoot: ledger.worktreeRoot,
      sessionId: canonicalTarget,
      runtimeId: canonicalTarget,
      status,
      soul: soul.slice(0, 32_768),
      memory: memory.slice(0, 65_536),
      runningCount,
      needsYouCount,
      items: ledger.items.slice(0, MAX_ITEMS).map((i) => ({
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
      thinkingLevel: ledger.thinkingLevel ?? "medium",
      deskDigest: {
        generatedAt: now,
        gitReady: true,
        externalSessions,
        recentWorkspaces,
      },
      settledRecords: (ledger.settledRecords ?? []).slice(-64),
      collabGroups: (ledger.collabGroups ?? []).map(({ group }) => ({
        ...group, nodes: group.nodes.map(n => {
          const item = ledger.items.find(i => i.id === n.itemId);
          return { ...n, activityLog: item?.activityLog ?? n.activityLog ?? [],
            ...(n.status === "running" && item && this.#waitingHint(item) ? { activitySummary: WORKER_WAIT_HINT } : {}) };
        }),
      })).slice(-16),
      projectDirs: [...boundDirs],
      knownDirectories,
    };
  }

  async configure(
    patch: {
      expectedRevision?: number;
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
      modelId?: string | null;
      thinkingLevel?: BotThinkingLevel;
    },
    _options?: { actor?: "owner" | "bot" },
  ): Promise<{ status: HostBotResultStatus; message?: string; snapshot: HostBotSnapshot }> {
    void _options;
    const ledger = await this.#loadLedger();
    if (patch.expectedRevision !== undefined && patch.expectedRevision !== ledger.revision) {
      return { status: "conflict", message: "Bot 配置已在其他端更新", snapshot: await this.read() };
    }
    await this.ensureHome();
    const currentFiles = await this.#readHomeFiles();
    const internal = await this.#loadInternalState();
    let changed = false;
    let internalChanged = false;

    if (patch.enabled !== undefined && patch.enabled !== ledger.enabled) {
      this.#authorizationEpoch++;
      if (!patch.enabled) {
        this.#clearEdges();
        this.#background.cancelAll();
      }
      ledger.enabled = patch.enabled;
      ledger.runtimeId = patch.enabled ? this.runtimeId : null;
      ledger.sessionId = patch.enabled ? this.runtimeId : null;
      changed = true;
    }
    if (
      patch.allowApprovalDelegation !== undefined &&
      patch.allowApprovalDelegation !== ledger.allowApprovalDelegation
    ) {
      this.#authorizationEpoch++;
      ledger.allowApprovalDelegation = patch.allowApprovalDelegation;
      changed = true;
    }
    if (patch.autoTidyUp !== undefined && patch.autoTidyUp !== ledger.autoTidyUp) {
      ledger.autoTidyUp = patch.autoTidyUp;
      changed = true;
    }
    if (patch.lookAroundEnabled !== undefined && patch.lookAroundEnabled !== ledger.lookAroundEnabled) {
      ledger.lookAroundEnabled = patch.lookAroundEnabled;
      changed = true;
    }
    if (
      patch.lookAroundIntervalMinutes !== undefined &&
      Number.isFinite(patch.lookAroundIntervalMinutes)
    ) {
      const clamped = Math.min(1440, Math.max(30, Math.round(patch.lookAroundIntervalMinutes)));
      if (clamped !== ledger.lookAroundIntervalMinutes) {
        ledger.lookAroundIntervalMinutes = clamped;
        changed = true;
      }
    }
    if (patch.name !== undefined && patch.name.trim() && patch.name.trim() !== ledger.name) {
      ledger.name = patch.name.trim().slice(0, 128);
      changed = true;
    }
    if (patch.avatarColor !== undefined) {
      const normalizedColor =
        patch.avatarColor && patch.avatarColor.trim() ? patch.avatarColor.trim().slice(0, 32) : null;
      if (normalizedColor !== (ledger.avatarColor ?? null)) {
        ledger.avatarColor = normalizedColor;
        changed = true;
      }
    }
    if (patch.avatarId !== undefined) {
      const normalizedAvatar =
        patch.avatarId && patch.avatarId.trim() ? patch.avatarId.trim().slice(0, 32) : null;
      if (normalizedAvatar !== (ledger.avatarId ?? null)) {
        ledger.avatarId = normalizedAvatar;
        changed = true;
      }
    }
    if (patch.modelId !== undefined) {
      const normalizedModel =
        patch.modelId && patch.modelId.trim() ? patch.modelId.trim().slice(0, 160) : null;
      if (normalizedModel !== (ledger.modelId ?? null)) {
        ledger.modelId = normalizedModel;
        await this.#coreEngine.probeModel(normalizedModel).catch(() => null);
        changed = true;
      }
    }
    if (patch.thinkingLevel !== undefined && patch.thinkingLevel !== ledger.thinkingLevel) {
      ledger.thinkingLevel = patch.thinkingLevel;
      await this.#coreEngine.setThinkingLevel(patch.thinkingLevel);
      changed = true;
    }
    if (patch.worktreeRoot !== undefined) {
      const normalized =
        patch.worktreeRoot && patch.worktreeRoot.trim() ? patch.worktreeRoot.trim() : null;
      if (normalized !== ledger.worktreeRoot) {
        ledger.worktreeRoot = normalized;
        changed = true;
      }
    }
    if (patch.projectDirs !== undefined) {
      const rawList = patch.projectDirs ?? [];
      for (const rawEntry of rawList) {
        const t = typeof rawEntry === "string" ? rawEntry.trim() : "";
        if (t && !isAbsolute(t)) {
          return { status: "error", message: `管辖项目目录必须是绝对路径: ${t}`, snapshot: await this.read() };
        }
      }
      const nextDirs = normalizeProjectDirs(rawList).map((d) => resolve(d));
      const curDirs = ledger.projectDirs ?? [];
      if (nextDirs.length !== curDirs.length || nextDirs.some((d, idx) => d !== curDirs[idx])) {
        ledger.projectDirs = nextDirs;
        changed = true;
      }
    }
    if (patch.soul !== undefined && patch.soul !== currentFiles.soul) {
      await writeAtomicFile(this.#soulPath, patch.soul, 0o600);
      changed = true;
    }
    if (patch.memory !== undefined && patch.memory !== currentFiles.memory) {
      internal.forgotten = recordForgottenDiff(currentFiles.memory, patch.memory, internal.forgotten);
      internalChanged = true;
      await writeAtomicFile(this.#memoryPath, patch.memory, 0o600);
      changed = true;
    }

    if (!changed) return { status: "unchanged", snapshot: await this.read() };

    ledger.revision += 1;
    await this.#saveLedger(ledger);
    if (internalChanged) {
      await this.#saveInternalState(internal);
    }
    await this.#callbacks?.refreshForemanMetadata?.(this.#botId).catch(() => undefined);
    const snapshot = await this.read();
    this.#notify(snapshot);
    return { status: "applied", snapshot };
  }

  async resetSession(): Promise<{ status: HostBotResultStatus; snapshot: HostBotSnapshot }> {
    const ledger = await this.#loadLedger();
    ledger.notices = [];
    this.#lastOwnerPrompt = undefined;
    if (this.#callbacks?.resetForemanSession) {
      await this.#callbacks.resetForemanSession(this.#botId);
    } else {
      await this.#coreEngine.resetSession();
    }
    ledger.runtimeId = ledger.enabled ? this.runtimeId : null;
    ledger.sessionId = ledger.enabled ? this.runtimeId : null;
    ledger.revision += 1;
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
    const before = ledger.items.length;
    const beforeQueued = internal.queuedDispatches.length;
    const removedIds = new Set<string>();
    const kept: BotDispatchItem[] = [];
    for (const item of ledger.items) {
      const shouldRemove = input.clearCompleted
        ? item.status === "completed" || item.status === "failed"
        : Boolean(input.itemId && item.id === input.itemId);
      if (shouldRemove) {
        this.#cancelEdges(item);
        removedIds.add(item.id);
        this.#retireDispatchedItems(internal, [item]);
        this.#cancelAutoRelease(item.id);
        delete internal.itemMeta[item.id];
        if (item.status === "completed" || item.status === "failed") {
          await appendJournalEntry(this.#homeDir, { ...item, summary: null }).catch(() => false);
        }
      } else {
        kept.push(item);
      }
    }
    if (input.itemId) {
      internal.queuedDispatches = internal.queuedDispatches.filter((q) => {
        if (q.id === input.itemId) {
          removedIds.add(q.id);
          return false;
        }
        return true;
      });
    }
    ledger.items = kept;
    if (ledger.items.length === before && internal.queuedDispatches.length === beforeQueued) {
      return { status: "unchanged", snapshot: await this.read() };
    }
    if (removedIds.size > 0) {
      await this.#saveInternalState(internal);
    }
    ledger.revision += 1;
    await this.#saveLedger(ledger);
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
      ledger.revision += 1;
      await this.#saveLedger(ledger);
    }

    const rawPrompt = input.prompt?.trim() ? input.prompt.trim() : undefined;
    const cb = this.#callbacks;
    if (cb?.ensureForemanOnline) {
      await cb.ensureForemanOnline(this.#botId);
      if (rawPrompt) {
        this.recordOwnerPrompt(rawPrompt);
        await cb.submitForemanPrompt?.(this.#botId, rawPrompt);
      }
    } else {
      await this.#coreEngine.probeModel(ledger.modelId).catch(() => null);
      if (rawPrompt) {
        this.recordOwnerPrompt(rawPrompt);
        const expandedPrompt = await this.expandSkillPrompt(rawPrompt);
        await this.#coreEngine.setThinkingLevel(ledger.thinkingLevel ?? "medium");
        await this.#coreEngine.prompt(expandedPrompt);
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

  async #launchWorkerItem(
    ledger: PersistedBotLedger,
    internal: PersistedBotInternalState,
    spec: {
      id: string;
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
      upstreamSummaries?: readonly { id: string; title: string; summary: string | null }[];
    },
  ): Promise<BotDispatchItem> {
    const cb = this.#callbacks;
    if (!cb) throw new BotError("Service unavailable");
    await this.ensureHome();

    let targetCwd = spec.inheritCwd ?? spec.repoPath;
    if (!spec.inheritCwd && spec.branch) {
      const wtRoot = spec.worktreeRoot || ledger.worktreeRoot || join(dirname(spec.repoPath), "worktrees");
      targetCwd = await ensureGitWorktree(spec.repoPath, wtRoot, spec.branch);
    }
    const workerToken = randomBytes(6).toString("hex");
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
          prompt: spec.prompt,
        });

    const activated = await cb.activateSession({
      target: { type: "new", agentKind: spec.agentKind, cwd: targetCwd },
      purpose: "worker",
      prompt: deliveredPrompt,
      ...(spec.configuration ? { configuration: spec.configuration } : {}),
    });

    const now = Date.now();
    const item: BotDispatchItem = {
      id: spec.id,
      title: spec.title,
      repoPath: spec.repoPath,
      cwd: targetCwd,
      branch: spec.branch,
      agentKind: activated.agentKind,
      sessionId: activated.sessionId,
      runtimeId: activated.runtimeId,
      status: "running",
      summary: null,
      pendingPrompt: null,
      createdAt: now,
      updatedAt: now,
    };

    internal.itemMeta[item.id] = {
      workerToken,
      taskPrompt: spec.prompt.slice(0, 4096),
      ...(spec.keepOpen ? { keepOpen: true } : {}),
      ...(spec.prompt.trim() ? { awaitingTurnStart: true } : {}),
    };
    recordActivity(item, "已派发");
    const allItems = [item, ...ledger.items];
    if (allItems.length > MAX_ITEMS) {
      this.#retireDispatchedItems(internal, allItems.slice(MAX_ITEMS));
    }
    ledger.items = allItems.slice(0, MAX_ITEMS);
    const activeIds = new Set(ledger.items.map((i) => i.id));
    for (const key of Object.keys(internal.itemMeta)) {
      if (!activeIds.has(key)) {
        this.#cancelAutoRelease(key);
        delete internal.itemMeta[key];
      }
    }
    return item;
  }

  async #advanceDependentDispatches(ledger: PersistedBotLedger): Promise<CascadeResult> {
    const internal = await this.#loadInternalState();
    const launched: BotDispatchItem[] = [];
    const cancelled: Array<{ id: string; title: string; failedDepId: string }> = [];
    if (internal.queuedDispatches.length === 0) {
      return { launched, cancelled };
    }

    let progress = true;
    let mutated = false;
    while (progress && internal.queuedDispatches.length > 0) {
      progress = false;
      const byId = new Map(ledger.items.map((i) => [i.id, i]));
      const queuedIds = new Set(internal.queuedDispatches.map((q) => q.id));
      const remaining: QueuedDispatchSpec[] = [];

      for (const q of internal.queuedDispatches) {
        const failedDep = q.afterIds.find((depId) => {
          const depItem = byId.get(depId);
          if (depItem) return depItem.status === "failed";
          return !queuedIds.has(depId);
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
          ledger.items = [failedItem, ...ledger.items].slice(0, MAX_ITEMS);
          await appendJournalEntry(this.#homeDir, { ...failedItem, summary: null }).catch(() => false);
          continue;
        }

        const allCompleted = q.afterIds.every((depId) => byId.get(depId)?.status === "completed");
        if (!allCompleted) {
          remaining.push(q);
          continue;
        }

        mutated = true;
        progress = true;
        const upstreamSummaries = q.afterIds.map((depId) => {
          const dep = byId.get(depId)!;
          return { id: dep.id, title: dep.title, summary: dep.summary };
        });
        try {
          const item = await this.#launchWorkerItem(ledger, internal, {
            id: q.id,
            title: q.title,
            repoPath: q.repoPath,
            branch: q.branch,
            worktreeRoot: q.worktreeRoot,
            inheritCwd: q.inheritCwd,
            agentKind: q.agentKind,
            ...(q.configuration ? { configuration: q.configuration } : {}),
            keepOpen: q.keepOpen,
            noEnvelope: q.noEnvelope,
            prompt: q.prompt,
            upstreamSummaries,
          });
          const meta = internal.itemMeta[item.id];
          const root = internal.itemMeta[q.afterIds[0] ?? ""]?.chainId ?? q.afterIds[0] ?? item.id;
          if (meta) meta.chainId = root;
          for (const id of q.afterIds) {
            const parent = internal.itemMeta[id];
            if (parent) parent.chainId = root;
          }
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
          ledger.items = [errItem, ...ledger.items].slice(0, MAX_ITEMS);
          internal.itemMeta[q.id] = { workerToken: "", chainId: internal.itemMeta[q.afterIds[0] ?? ""]?.chainId ?? q.afterIds[0] ?? q.id };
          cancelled.push({ id: q.id, title: q.title, failedDepId: q.id });
        }
      }
      internal.queuedDispatches = remaining;
    }

    if (mutated) {
      ledger.revision += 1;
      await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
    }
    return { launched, cancelled };
  }

  async #reconcileBotDiskAfterTurn(ledger: PersistedBotLedger): Promise<boolean> {
    const internal = await this.#loadInternalState();
    const files = await this.#readHomeFiles();
    let internalChanged = false;
    let diskChanged = false;

    const guard = applyReaddGuard({
      memory: files.memory,
      forgotten: internal.forgotten,
      ...(this.#lastOwnerPrompt !== undefined ? { lastOwnerPrompt: this.#lastOwnerPrompt } : {}),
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
      ledger.revision += 1;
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
    if (this.#disposed || !ledger.enabled || ledger.notices?.some(n => n.id === id)) return;
    const notice = { id, kind, subject, text, timestamp: Date.now() };
    ledger.notices = [...(ledger.notices ?? []), notice].slice(-MAX_PENDING_NOTICES);
    await this.#saveLedger(ledger);
    this.#callbacks?.publishBotNotice?.(this.#botId, notice);
  }

  async #groupNotice(ledger: PersistedBotLedger, group: BotCollabGroup) {
    const id = group.groupId;
    if (group.status === "completed" || group.status === "failed") {
      const count = group.nodes.filter(n => n.status === "completed").length;
      await this.#publish(ledger, "result", id, group.status, `协作 ${id} ${group.status === "completed" ? "已完成" : "未能完成"}（${count}/${group.nodes.length} 个节点完成）。详情见工作台。`);
    } else if (group.status === "needs_you") {
      const key = eventKey(group.nodes.filter(n => n.status === "needs_you" || n.status === "failed" ||
        (n.joinMode === "pick_one" && !n.selectedUpstreamId)).map(n => [n.nodeId, n.round]));
      await this.#publish(ledger, "decision", id, key, `协作 ${id} 需要你在工作台选择下一步。`);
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
        const root = internal.itemMeta[item.id]?.chainId ?? item.id;
        const members = ledger.items.filter(i => i.id === root || internal.itemMeta[i.id]?.chainId === root);
        const unfinished = internal.queuedDispatches.some(q => q.afterIds.some(id => members.some(i => i.id === id))) ||
          members.some(i => i.status === "running" || i.status === "needs_you");
        if (unfinished) {
          recordActivity(item, "等待接力完成");
        } else {
          const failed = members.some(i => i.status === "failed") || cascade.cancelled.some(c => members.some(i => i.id === c.failedDepId));
          await this.#publish(ledger, "result", root, String(item.round ?? 1), `任务 ${root} ${failed ? "未能完成，请检查阻塞" : "已完成"}，详情见工作台。`);
        }
      }
    } catch {
      const group = ledger.collabGroups?.find(r => r.group.groupId === item.pipelineGroupId)?.group;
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
    const turnId = meta.turnId;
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
    const remind = () => this.#publish(ledger, "decision", item.id, key, `任务 ${item.id} 有待处理请求，请在工作台或子会话核对。`);
    // Questions, missing registry proof and expiring requests cannot safely wait.
    if (!req || (req.kind !== "select" && req.kind !== "confirm") ||
        (req.expiresAt !== undefined && req.expiresAt <= Date.now() + EDGE_MS.approval)) return remind();
    this.#afterEdge(item, meta, "approval", async () => {
      const live = await this.#approvals(item);
      if (this.#disposed || meta.approval?.key !== key || meta.approval.phase !== "manual" ||
          item.pendingAction?.requestId !== `act-${key}` || item.status !== "needs_you" ||
          this.#callbacks?.runtimeStatus(item.runtimeId, item.sessionId) === "offline") return;
      if (live && !live.some(a => approvalKey(item, a) === key && (a.expiresAt === undefined || a.expiresAt > Date.now()))) {
        this.#clearApproval(item, meta);
        recordActivity(item, "请求已处理或已过期");
        await this.#commitEvent(ledger, internal, item);
        if (live.length) await this.#routeApproval(ledger, internal, item, meta, {});
        return;
      }
      await remind();
    });
  }

  #clearApproval(item: BotDispatchItem, meta: PersistedItemMeta) {
    this.#cancelEdges(item, "approval");
    if (meta.approval) meta.handled = [...(meta.handled ?? []), meta.approval.key].slice(-32);
    delete meta.approval;
    item.status = "running";
    item.pendingAction = null;
    item.pendingPrompt = null;
  }

  async #manual(ledger: PersistedBotLedger, internal: PersistedBotInternalState, item: BotDispatchItem,
    req?: BotPendingApproval, notify = true) {
    const meta = internal.itemMeta[item.id];
    const binding = meta?.approval;
    if (!binding || !meta) return;
    this.#cancelEdges(item, "idle");
    binding.phase = "manual";
    item.status = "needs_you";
    item.pendingPrompt = "请进入子会话核对原始请求和权限范围后再决定。";
    item.pendingAction = {
      requestId: `act-${binding.key}`, kind: "approval", title: item.title,
      prompt: item.pendingPrompt, createdAt: Date.now(),
      options: req && (req.kind === "confirm" || req.kind === "select") ? [
        { id: "approve_once", label: "批准一次", tone: "primary" },
        { id: "reject", label: "驳回", tone: "danger" },
      ] : [],
    };
    recordActivity(item, "待人工确认");
    await this.#commitEvent(ledger, internal, item);
    if (notify) await this.#remindApproval(ledger, internal, item, meta, req);
  }

  #canReview(ledger: PersistedBotLedger, item: BotDispatchItem, req: BotPendingApproval) {
    const dirs = ledger.projectDirs ?? [];
    if (!isAbsolute(item.cwd) || !isAbsolute(item.repoPath)) return false;
    const repo = this.#canonicalPrimaryPath(item.repoPath);
    const cwd = this.#canonicalPrimaryPath(item.cwd);
    const trees = this.#canonicalPrimaryPath(ledger.worktreeRoot || join(dirname(repo), "worktrees"));
    if (cwd !== repo && !cwd.startsWith(repo + sep) && !(item.branch && cwd.startsWith(trees + sep))) return false;
    return ledger.enabled && ledger.allowApprovalDelegation && !!this.#callbacks?.respondApproval &&
      this.#callbacks.runtimeStatus(item.runtimeId, item.sessionId) !== "offline" &&
      (req.expiresAt === undefined || req.expiresAt > Date.now() + EDGE_MS.approval) &&
      eligibleApproval(item, req) && !this.#isInsideBotHome(item.cwd) &&
      (!dirs.length || dirs.some(d => {
        const root = this.#canonicalPrimaryPath(d);
        return repo === root || repo.startsWith(root + sep);
      }));
  }

  async #routeApproval(ledger: PersistedBotLedger, internal: PersistedBotInternalState, item: BotDispatchItem,
    meta: PersistedItemMeta, update: { requestId?: string; resolvedId?: string; pendingPrompt?: string | null }) {
    const requestKey = (id: string) => eventKey("resolved", item.id, item.round, item.sessionId, id);
    if (update.resolvedId && !meta.handled?.includes(requestKey(update.resolvedId))) {
      meta.handled = [...(meta.handled ?? []), requestKey(update.resolvedId)].slice(-32);
      await this.#saveInternalState(internal);
    }
    const requests = await this.#approvals(item);
    const old = meta.approval;
    const remaining = requests?.filter(r => (r.expiresAt === undefined || r.expiresAt > Date.now()) &&
      !meta.handled?.includes(requestKey(r.requestId)) &&
      !meta.handled?.includes(approvalKey(item, r)));
    const pending = remaining?.find(r => r.requestId === old?.requestId);
    // A temporarily unavailable registry or runtime rebind must not upgrade a
    // request already handed to a human back into an automatic grant.
    if (old && pending && old.key !== approvalKey(item, pending)) {
      const notify = old.phase !== "manual" || !ledger.notices?.some(n => n.id === eventKey(this.#botId, "decision", item.id, old.key));
      this.#cancelEdges(item, "approval");
      old.key = approvalKey(item, pending);
      old.extensionId = pending.extensionId;
      return this.#manual(ledger, internal, item, pending, notify);
    }
    if (old && old.requestId !== update.resolvedId && remaining?.some(a => approvalKey(item, a) === old.key)) {
      if (old.phase === "manual") {
        // Re-arm unresolved reminders on restart. A duplicate snapshot must not move the deadline.
        if (!ledger.notices?.some(n => n.id === eventKey(this.#botId, "decision", item.id, old.key))) {
          await this.#remindApproval(ledger, internal, item, meta, pending);
        }
        return;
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
    if (old || item.pendingAction?.kind === "approval") {
      this.#clearApproval(item, meta);
      recordActivity(item, "请求已处理");
      await this.#commitEvent(ledger, internal, item);
    }
    const req = remaining?.[0];
    if (!req && (requests?.length || (!update.pendingPrompt && !update.requestId) ||
        (requests && this.#callbacks?.runtimeStatus(item.runtimeId, item.sessionId) !== "needs_you") ||
        (update.requestId && meta.handled?.includes(requestKey(update.requestId))))) return;
    const key = req ? approvalKey(item, req) : eventKey(item.id, item.round, update.requestId ?? "unavailable");
    meta.approval = { key, requestId: req?.requestId ?? update.requestId ?? "", extensionId: req?.extensionId ?? "", phase: "checking" };
    if (!req || item.status !== "running" || !this.#canReview(ledger, item, req)) return this.#manual(ledger, internal, item, req);
    const epoch = this.#authorizationEpoch;
    const turnId = meta.turnId;
    const proof = { ...req.readOnly! };
    this.#checking.add(key);
    recordActivity(item, "核对单次只读授权");
    await this.#commitEvent(ledger, internal, item);
    void this.#background.run(signal => this.#coreEngine.reviewReadOnly(proof.operation, signal), this.#backgroundTimeoutMs)
      .then(allow => this.#serialize(async () => {
        this.#checking.delete(key);
        if (this.#disposed || !ledger.enabled || !ledger.items.includes(item) || internal.itemMeta[item.id] !== meta ||
            meta.approval?.key !== key || meta.approval.phase !== "checking" || item.status !== "running") return;
        const live = await this.#approvals(item);
        const target = live?.find(a => approvalKey(item, a) === key);
        if (this.#disposed || item.status !== "running" || meta.approval?.key !== key) return;
        if (live && !target && this.#callbacks?.runtimeStatus(item.runtimeId, item.sessionId) !== "offline") {
          this.#clearApproval(item, meta);
          recordActivity(item, "请求已在别处处理");
          await this.#commitEvent(ledger, internal, item);
          if (live.length) await this.#routeApproval(ledger, internal, item, meta, {});
          return;
        }
        if (allow && epoch === this.#authorizationEpoch && turnId === meta.turnId && target &&
            target.readOnly?.operation === proof.operation && target.readOnly.once === proof.once &&
            target.readOnly.cwd === proof.cwd && this.#canReview(ledger, item, target)) {
          meta.approval.phase = "submitted";
          await this.#saveInternalState(internal);
          const res = await this.#bounded(async () => {
            if (this.#disposed || item.status !== "running" || epoch !== this.#authorizationEpoch || !this.#canReview(ledger, item, target) ||
                !ledger.items.includes(item) || meta.approval?.key !== key || target.readOnly?.operation !== proof.operation ||
                target.readOnly.once !== proof.once || target.readOnly.cwd !== proof.cwd) return;
            return this.#callbacks?.respondApproval?.({ runtimeId: target.runtimeId, requestId: target.requestId,
              extensionId: target.extensionId, decision: "approve", once: proof.once, reason: "已委托的单次只读操作" });
          });
          if (this.#disposed || item.status !== "running" || meta.approval?.key !== key) return;
          if (res?.ok) {
            this.#clearApproval(item, meta);
            recordActivity(item, "已代批 · 仅本次");
            await this.#commitEvent(ledger, internal, item);
            if (live && live.length > 1) await this.#routeApproval(ledger, internal, item, meta, {});
            return;
          }
        }
        await this.#manual(ledger, internal, item, target);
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
    turnId?: string;
    turnStarted?: boolean;
    online?: boolean;
    reconcileApprovals?: boolean;
    requestId?: string;
    resolvedId?: string;
  }): Promise<void> {
    return this.#serialize(async () => {
      if (this.#disposed || isBotRuntimeId(update.runtimeId)) return;
      const ledger = await this.#loadLedger();
      if (!ledger.enabled) return;
      const item = ledger.items.find(i => i.runtimeId === update.runtimeId) ?? ledger.items.find(i =>
        !!update.sessionId && update.sessionId === i.sessionId && update.agentKind === i.agentKind &&
        (!i.runtimeId || (update.online && update.cwd === i.cwd && this.#callbacks?.runtimeStatus(i.runtimeId, null) === "offline")));
      if (!item || (update.sessionId && item.sessionId && update.sessionId !== item.sessionId) ||
          (update.agentKind && update.agentKind !== item.agentKind) || (update.cwd && update.cwd !== item.cwd)) return;
      const internal = await this.#loadInternalState();
      const meta = internal.itemMeta[item.id] ??= { workerToken: "" };
      if (update.turnId && meta.previousTurns?.includes(update.turnId)) return;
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
      if (meta.activeQuestion && update.status !== "error") return;
      if ((update.turnStarted || (!meta.turnId && update.status === "running")) && update.turnId && update.turnId !== meta.turnId) {
        this.#cancelEdges(item);
        if (meta.turnId) meta.previousTurns = [...(meta.previousTurns ?? []), meta.turnId].slice(-12);
        meta.turnId = update.turnId;
        delete meta.finished;
        delete meta.awaitingTurnStart;
        await this.#commitEvent(ledger, internal, item);
      }
      if (update.turnId && meta.turnId && update.turnId !== meta.turnId) return;
      if (update.status || update.turnStarted || update.turnCompleted) {
        this.#progress.get(update.runtimeId)?.sync(!update.turnCompleted && (update.status === "running" || !!update.turnStarted));
      }
      if (update.status === "error") {
        this.#cancelEdges(item);
        if (meta.approval) this.#clearApproval(item, meta);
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
      if (update.status === "running" || update.turnStarted) {
        this.#cancelEdges(item, "idle");
        this.#sawRunning.add(item);
        if (meta.inferredIdle && !item.pendingAction && !meta.approval) {
          delete meta.inferredIdle;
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
        const summary = update.lastAssistantSummary?.trim().slice(0, 1024) || meta.finished?.summary || "";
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
        if (requests?.length) await this.#routeApproval(ledger, internal, item, meta, {});
        if (this.#disposed || !ledger.enabled || meta.approval || item.status !== "running" ||
            this.#callbacks?.runtimeStatus(item.runtimeId, item.sessionId) !== "idle") return;
        await this.#finishObservedTurn(ledger, internal, item, meta, false, meta.finished?.summary);
      });
    });
  }

  async #finishObservedTurn(ledger: PersistedBotLedger, internal: PersistedBotInternalState, item: BotDispatchItem,
    meta: PersistedItemMeta, failed: boolean, summary?: string | null) {
    this.#cancelEdges(item);
    delete meta.finished;
    delete meta.inferredIdle;
    if (!failed && !summary) {
      if (item.status === "needs_you") return;
      meta.inferredIdle = true;
      item.status = "needs_you";
      item.pendingPrompt = "本轮没有有效回执，请检查子会话。";
      recordActivity(item, "空回执 · 待检查");
      await this.#commitEvent(ledger, internal, item);
      await this.#publish(ledger, "blocked", item.id, meta.turnId ?? String(item.round), `任务 ${item.id} 未返回结论，请检查子会话。`);
      return;
    }
    item.status = failed ? "failed" : "completed";
    item.pendingPrompt = null;
    item.summary = summary?.trim().slice(0, 1024) ?? null;
    ledger.settling = item.id;
    recordActivity(item, failed ? "执行失败" : "回合结束");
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
    const action = typeof req.action === "string" ? req.action : "";
    const flags = req.flags && typeof req.flags === "object" ? req.flags : {};
    if (!Object.values(flags).every(value => typeof value === "string")) return { ok: false, error: "Invalid flags" };
    const rest = Array.isArray(req.rest) ? req.rest.map(String) : [];

    if (action === "worker-ask") {
      const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
      const itemId = (flags.item ?? rest[0] ?? "").trim();
      const question = (flags.question ?? (flags.item ? rest.join(" ") : rest.slice(1).join(" "))).trim();
      if (!itemId || !question) {
        return { ok: false, error: 'Usage: worker-ask --item <itemId> --question "<text>" [--options "A|B"]' };
      }
      const item = ledger.items.find((i) => i.id === itemId);
      if (!item) return { ok: false, error: `Unknown item: ${itemId}` };
      const meta = internal.itemMeta[item.id];
      if (!ledger.enabled || !meta?.workerToken || flags.token !== meta.workerToken || item.origin === "watched" ||
          (req.botId !== undefined && req.botId !== this.#botId)) {
        return { ok: false, error: "Invalid worker token" };
      }
      if (meta.reportedOutcome || meta.activeQuestion || meta.approval || (item.status !== "running" && !meta.inferredIdle)) {
        return { ok: true, text: "Already handled" };
      }
      this.#cancelEdges(item);
      delete meta.inferredIdle;
      delete meta.finished;
      const options = flags.options
        ? flags.options
            .split("|")
            .map((s) => s.trim())
            .filter(Boolean)
            .slice(0, 6).map(s => s.slice(0, 120))
        : [];
      this.#cancelAutoRelease(item.id);
      internal.itemMeta[item.id] = {
        ...meta, awaitingTurnStart: false,
        activeQuestion: { question, ...(options.length > 0 ? { options } : {}) },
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
      ledger.revision += 1;
      await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
      this.#notify(await this.read());
      await this.#publish(ledger, "decision", item.id, item.pendingAction.requestId, `任务 ${item.id} 需要你回答问题，请在工作台选择或回复。`);
      return {
        ok: true,
        text: `Question delivered to Orbis Bot for [${item.id}]; end your turn now and wait for reply.`,
        data: { itemId: item.id, question, options },
      };
    }

    if (action === "worker-done") {
      const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
      const itemId = (flags.item ?? rest[0] ?? "").trim();
      const summary = (flags.summary ?? (flags.item ? rest.join(" ") : rest.slice(1).join(" "))).trim();
      if (!itemId || !summary) {
        return {
          ok: false,
          error: 'Usage: worker-done --item <itemId> [--outcome succeeded|failed] --summary "<text>"',
        };
      }
      const item = ledger.items.find((i) => i.id === itemId);
      if (!item) return { ok: false, error: `Unknown item: ${itemId}` };
      const meta = internal.itemMeta[item.id];
      if (!ledger.enabled || !meta?.workerToken || flags.token !== meta.workerToken || item.origin === "watched" ||
          (req.botId !== undefined && req.botId !== this.#botId)) {
        return { ok: false, error: "Invalid worker token" };
      }
      if (meta.reportedOutcome || meta.activeQuestion || (item.status !== "running" && item.status !== "needs_you")) {
        return { ok: true, text: "Already handled" };
      }
      if (flags.outcome && !["succeeded", "failed"].includes(flags.outcome)) return { ok: false, error: "Invalid outcome" };
      this.#cancelEdges(item);
      if (meta.approval) this.#clearApproval(item, meta);
      const outcome: "succeeded" | "failed" = flags.outcome === "failed" ? "failed" : "succeeded";
      const now = Date.now();
      item.status = outcome === "failed" ? "failed" : "completed";
      item.pendingPrompt = null;
      item.pendingAction = null;
      item.summary = summary.slice(0, 1024);
      item.updatedAt = now;

      delete meta.finished;
      delete meta.inferredIdle;
      ledger.settling = item.id;
      recordActivity(item, outcome === "failed" ? "工人报告失败" : "已交卷");
      const keepOpen = meta?.keepOpen === true;
      const autoReleaseAt =
        !keepOpen && this.#autoReleaseMs > 0 && item.runtimeId ? now + this.#autoReleaseMs : undefined;
      internal.itemMeta[item.id] = {
        ...meta, awaitingTurnStart: false,
        reportedOutcome: outcome,
        ...(autoReleaseAt !== undefined ? { autoReleaseAt } : {}),
      };
      if (autoReleaseAt !== undefined) {
        this.#scheduleAutoRelease(item.id, this.#autoReleaseMs);
      }

      ledger.revision += 1;
      await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
      await appendJournalEntry(this.#homeDir, { ...item, summary: null }).catch(() => false);
      const verdict = flags.verdict === "approve" || flags.verdict === "request_changes" ? flags.verdict : null;
      await this.#settled(ledger, internal, item, verdict);
      return {
        ok: true,
        text: `Reported worker-done (${outcome}) for [${item.id}]`,
        data: { itemId: item.id, outcome, autoReleaseAt: autoReleaseAt ?? null },
      };
    }

    return {
      ok: false,
      error: `Unsupported loopback Bot RPC action '${action || "(empty)"}': only 'worker-ask' and 'worker-done' are accepted in Bot v2.`,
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
    const ledger = await this.#loadLedger();
    const existingIdx = ledger.items.findIndex((i) => i.runtimeId === input.runtimeId);

    if (!input.watch) {
      if (existingIdx < 0) {
        return { status: "unchanged", snapshot: await this.read() };
      }
      const existing = ledger.items[existingIdx]!;
      if (existing.origin !== "watched") {
        return { status: "error", message: "工作树任务请通过结项或清理移出", snapshot: await this.read() };
      }
      this.#cancelEdges(existing);
      ledger.items.splice(existingIdx, 1);
      ledger.revision += 1;
      await this.#saveLedger(ledger);
      const snap = await this.read();
      this.#notify(snap);
      return { status: "applied", message: "已取消跟踪，原会话继续运行", snapshot: snap };
    }

    if (existingIdx >= 0) {
      return { status: "unchanged", snapshot: await this.read() };
    }
    const now = Date.now();
    const cb = this.#callbacks;
    const liveSessions = cb ? await cb.listSessions().catch(() => [] as readonly BotSessionSummary[]) : [];
    const matched = liveSessions.find((s) => s.runtimeId === input.runtimeId);
    // The Fleet callback filters peer-owned runtimes. Never manufacture a fallback
    // identity for a hidden or unknown session supplied by a caller.
    if (!matched) return { status: "error", message: "会话不可用或不属于当前 Bot", snapshot: await this.read() };
    if (matched?.cwd && !this.#isPathWithinProjectScope(matched.cwd, ledger)) {
      return {
        status: "error",
        message: `该会话目录不在当前项目 Bot 的管辖范围内（已绑定：${(ledger.projectDirs ?? []).join(", ")}）`,
        snapshot: await this.read(),
      };
    }
    const available = cb?.availableAgents() ?? [];
    const fallbackAgent: AgentKind = matched?.agentKind ?? available[0] ?? "codex";
    const resolvedCwd = matched?.cwd || this.#homeDir;
    const normalizedRepo = matched?.cwd
      ? ((await this.#normalizeRepoDirectory(matched.cwd)) ?? matched.cwd)
      : this.#homeDir;
    const liveStatus = matched?.status === "needs_you" ? "needs_you" : "running";
    const watchedItem: BotDispatchItem = {
      id: `watch-${randomBytes(4).toString("hex")}`,
      title: (matched?.title?.trim() || basename(resolvedCwd) || `跟踪会话 ${input.runtimeId}`).slice(0, 256),
      repoPath: normalizedRepo,
      cwd: resolvedCwd,
      branch: null,
      agentKind: fallbackAgent,
      sessionId: matched?.sessionId ?? null,
      runtimeId: input.runtimeId,
      status: liveStatus,
      summary: null,
      pendingPrompt: null,
      createdAt: now,
      updatedAt: now,
      origin: "watched",
      round: 1,
      activitySummary: "跟踪中",
    };
    ledger.items = [watchedItem, ...ledger.items].slice(0, MAX_ITEMS);
    ledger.revision += 1;
    await this.#saveLedger(ledger);
    const snap = await this.read();
    this.#notify(snap);
    return { status: "applied", message: "已加入工作台跟踪", snapshot: snap };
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
    const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
    const item = ledger.items.find((i) => i.id === input.itemId);
    if (!item) {
      return { status: "already_resolved", message: "该任务已结项或已在电脑端处理", snapshot: await this.read() };
    }
    const pending = item.pendingAction;
    if (item.status !== "needs_you" || !pending || pending.requestId !== input.actionRequestId) {
      return { status: "already_resolved", message: "已在电脑端处理", snapshot: await this.read() };
    }
    const meta = internal.itemMeta[item.id];
    if (pending.kind === "approval") {
      const binding = meta?.approval;
      const live = await this.#approvals(item);
      const target = live?.find(r => binding && binding.key === approvalKey(item, r));
      if (!binding || !meta || !live || !this.#callbacks?.respondApproval || input.decision === "select" ||
          this.#callbacks.runtimeStatus(item.runtimeId, item.sessionId) === "offline") {
        return { status: "error", message: "请在原会话中核对请求", snapshot: await this.read() };
      }
      if (!target || binding.phase !== "manual" || item.pendingAction !== pending) {
        if (!target && item.pendingAction === pending) {
          this.#clearApproval(item, meta);
          await this.#commitEvent(ledger, internal, item);
        }
        if (!target && live.length) await this.#routeApproval(ledger, internal, item, meta, {});
        return { status: "already_resolved", snapshot: await this.read() };
      }
      binding.phase = "submitted";
      const res = await this.#bounded(async () => this.#callbacks?.respondApproval?.({ runtimeId: target.runtimeId,
        requestId: target.requestId, extensionId: target.extensionId,
        decision: input.decision === "reject" ? "deny" : "approve", reason: "工作台确认" }));
      if (!res?.ok) {
        binding.phase = "manual";
        return { status: "error", message: "未能处理，请在子会话确认", snapshot: await this.read() };
      }
      this.#clearApproval(item, meta);
      recordActivity(item, "已人工处理");
      await this.#commitEvent(ledger, internal, item);
      if (live.length > 1) await this.#routeApproval(ledger, internal, item, meta, {});
    } else if (meta?.activeQuestion) {
      const message = input.note?.trim() || input.optionId || (input.decision === "reject" ? "暂停，等待调整" : "按默认方案继续");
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
    const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
    const now = Date.now();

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
      const lines = current.memory.split(/\r?\n/);
      const filtered = lines.filter((line) => !line.includes(entry));
      if (filtered.length === lines.length) {
        return { status: "unchanged", snapshot: await this.read() };
      }
      const nextMemory = filtered.join("\n");
      internal.forgotten = recordForgottenDiff(current.memory, nextMemory, internal.forgotten);
      await writeAtomicFile(this.#memoryPath, nextMemory, 0o600);
      ledger.revision += 1;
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
        return { status: "already_resolved", message: "协作组已结项", snapshot: await this.read() };
      }
      const record = groups[gIdx]!;
      try {
        if (input.action === "start_collab_group") {
          startCollabGroup(record, now);
          await this.#launchReadyCollabNodes(ledger, internal, record);
          await this.#groupNotice(ledger, record.group);
          ledger.revision += 1;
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
          ledger.revision += 1;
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
          const reviewerKind = input.agentKind ?? this.#pickDistinctWorkerAgent(targetNode.agentKind);
          const added = attachCollabReviewer(record, input.nodeId, reviewerKind, now);
          if (record.group.status !== "draft") {
            await this.#launchReadyCollabNodes(ledger, internal, record);
          }
          ledger.revision += 1;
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
          const stoppedNodes = cancelCollabGroup(record, now);
          // Retire all edges before awaiting even the first connection close.
          const workers = stoppedNodes.map(node => ledger.items.find(i => i.id === node.itemId));
          for (const linked of workers) {
            if (linked && (linked.status === "running" || linked.status === "needs_you")) {
              this.#stopEdges(linked, internal);
              linked.status = "failed";
              linked.summary = "协作组已停止并取消";
              linked.pendingAction = null;
              linked.pendingPrompt = null;
              linked.updatedAt = now;
            }
          }
          for (const linked of workers) {
            if (linked?.runtimeId) {
              await this.#callbacks
                ?.closeRuntime?.({
                  runtimeId: linked.runtimeId,
                  agentKind: linked.agentKind,
                  sessionId: linked.sessionId,
                  archive: true,
                })
                .catch(() => undefined);
            }
          }
          ledger.revision += 1;
          await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
          const snap = await this.read();
          this.#notify(snap);
          return { status: "applied", message: "已停止并取消协作组", snapshot: snap };
        }

        if (input.action === "retry_collab_node") {
          if (!input.nodeId) {
            return { status: "error", message: "缺少目标节点编号", snapshot: await this.read() };
          }
          retryCollabNode(record, input.nodeId, now);
          await this.#launchReadyCollabNodes(ledger, internal, record);
          await this.#groupNotice(ledger, record.group);
          ledger.revision += 1;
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
          ledger.revision += 1;
          await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
          const snap = await this.read();
          this.#notify(snap);
          return { status: "applied", message: "已跳过该节点并推进后续工序", snapshot: snap };
        }

        if (input.action === "approve_review_override") {
          overrideReviewApproval(record, input.nodeId ?? now, now);
          await this.#launchReadyCollabNodes(ledger, internal, record);
          await this.#groupNotice(ledger, record.group);
          ledger.revision += 1;
          await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
          const snap = await this.read();
          this.#notify(snap);
          return { status: "applied", message: "已强制通过审查闭环", snapshot: snap };
        }

        if (input.action === "select_race_winner") {
          if (!input.nodeId) {
            return { status: "error", message: "缺少胜出节点编号", snapshot: await this.read() };
          }
          const { winner, cleanupNodes } = selectRaceWinner(record, input.nodeId, now);
          for (const loser of cleanupNodes) {
            const linked = loser.itemId ? ledger.items.find((i) => i.id === loser.itemId) : undefined;
            if (linked?.runtimeId) {
              await this.#callbacks
                ?.closeRuntime?.({
                  runtimeId: linked.runtimeId,
                  agentKind: linked.agentKind,
                  sessionId: linked.sessionId,
                })
                .catch(() => undefined);
            }
            if (loser.cwd && loser.cwd !== record.group.repoPath) {
              await execFileAsync("git", ["-C", record.group.repoPath, "worktree", "remove", "--force", loser.cwd]).catch(
                () => undefined,
              );
            }
          }
          await this.#launchReadyCollabNodes(ledger, internal, record);
          await this.#groupNotice(ledger, record.group);
          ledger.revision += 1;
          await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
          const snap = await this.read();
          this.#notify(snap);
          return { status: "applied", message: `已采纳 ${winner.title} 并清理落选工作树`, snapshot: snap };
        }

        if (input.action === "cleanup_collab_group") {
          const uniqueWorktrees = new Set<string>();
          for (const n of record.group.nodes) {
            if (n.cwd && n.cwd !== record.group.repoPath) {
              uniqueWorktrees.add(n.cwd);
            }
            const linked = n.itemId ? ledger.items.find((i) => i.id === n.itemId) : undefined;
            if (linked?.runtimeId) {
              await this.#callbacks
                ?.closeRuntime?.({
                  runtimeId: linked.runtimeId,
                  agentKind: linked.agentKind,
                  sessionId: linked.sessionId,
                })
                .catch(() => undefined);
            }
          }
          let cleanedAny = false;
          for (const wt of uniqueWorktrees) {
            try {
              if (!input.force) {
                const { stdout } = await execFileAsync("git", ["-C", wt, "status", "--porcelain"]);
                if (stdout.trim().length > 0) {
                  return {
                    status: "conflict",
                    message: "协作组工作树仍有未提交修改，已暂停删除目录",
                    snapshot: await this.read(),
                  };
                }
              }
              await execFileAsync("git", [
                "-C",
                record.group.repoPath,
                "worktree",
                "remove",
                ...(input.force ? ["--force"] : []),
                wt,
              ]);
              cleanedAny = true;
            } catch {
              // Ignore already-removed worktrees during group cleanup.
            }
          }

          const linkedIds = new Set(
            record.group.nodes.map((n) => n.itemId).filter((id): id is string => Boolean(id)),
          );
          const removedCollabItems = ledger.items.filter(
            (i) => linkedIds.has(i.id) || i.pipelineGroupId === record.group.groupId,
          );
          if (removedCollabItems.length > 0) {
            const internal = await this.#loadInternalState();
            if (this.#retireDispatchedItems(internal, removedCollabItems)) {
              await this.#saveInternalState(internal);
            }
          }
          ledger.items = ledger.items.filter(
            (i) => !linkedIds.has(i.id) && i.pipelineGroupId !== record.group.groupId,
          );
          groups.splice(gIdx, 1);
          ledger.collabGroups = groups;

          const settledRecord: BotSettledRecord = {
            id: record.group.groupId,
            origin: "dispatched",
            title: record.group.title,
            summary: cleanedAny ? "协作组已合并并清理临时工作树" : "协作组已验收结项",
            settledAt: now,
            ...(cleanedAny ? { worktreeCleaned: true } : {}),
          };
          ledger.settledRecords = [...(ledger.settledRecords ?? []), settledRecord].slice(-64);
          ledger.revision += 1;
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
    if (idx < 0) {
      return { status: "already_resolved", message: "任务已结项", snapshot: await this.read() };
    }
    const item = ledger.items[idx]!;

    if (input.action === "upgrade_item_review" || input.action === "upgrade_item_compare") {
      if (item.origin === "watched") {
        return { status: "error", message: "外部旁路会话不支持原地升级协作组", snapshot: await this.read() };
      }
      if (item.pipelineGroupId) {
        return { status: "already_resolved", message: "该任务已归属协作组", snapshot: await this.read() };
      }
      if (item.status !== "completed") {
        return { status: "error", message: "请等待当前单任务完成后再升级审查或比稿", snapshot: await this.read() };
      }
      const peerAgent = input.agentKind ?? this.#pickDistinctWorkerAgent(item.agentKind);
      const originalPrompt = internal.itemMeta[item.id]?.taskPrompt ?? item.title;
      const groupId = `cg-${randomBytes(4).toString("hex")}`;
      const prevGroups = [...(ledger.collabGroups ?? [])];
      const prevPipelineGroupId = item.pipelineGroupId;

      try {
        if (input.action === "upgrade_item_review") {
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
          ledger.collabGroups = [...(ledger.collabGroups ?? []), record].slice(-16);
          await this.#launchReadyCollabNodes(ledger, internal, record);
          await this.#groupNotice(ledger, record.group);
          ledger.revision += 1;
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
        ledger.collabGroups = [...(ledger.collabGroups ?? []), record].slice(-16);
        await this.#launchReadyCollabNodes(ledger, internal, record);
        ledger.revision += 1;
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
      ledger.revision += 1;
      await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
      const snap = await this.read();
      this.#notify(snap);
      return { status: "applied", snapshot: snap };
    }

    if (input.action === "settle_item" || input.action === "cleanup_worktree") {
      let cleaned = false;
      if (
        input.action === "cleanup_worktree" &&
        item.origin !== "watched" &&
        item.cwd &&
        item.repoPath &&
        item.cwd !== item.repoPath
      ) {
        try {
          if (!input.force) {
            const { stdout } = await execFileAsync("git", ["-C", item.cwd, "status", "--porcelain"]);
            if (stdout.trim().length > 0) {
              return {
                status: "conflict",
                message: "工作树仍有未提交修改，已暂停删除目录",
                snapshot: await this.read(),
              };
            }
          }
          if (item.runtimeId || item.sessionId) {
            await this.#callbacks
              ?.closeRuntime?.({
                runtimeId: item.runtimeId ?? "",
                agentKind: item.agentKind,
                sessionId: item.sessionId,
                archive: true,
              })
              .catch(() => undefined);
          }
          await execFileAsync("git", [
            "-C",
            item.repoPath,
            "worktree",
            "remove",
            ...(input.force ? ["--force"] : []),
            item.cwd,
          ]);
          cleaned = true;
        } catch (err) {
          return {
            status: "error",
            message: err instanceof Error ? err.message : "清理工作树失败",
            snapshot: await this.read(),
          };
        }
      }

      const settledRecord: BotSettledRecord = {
        id: item.id,
        origin: item.origin ?? "dispatched",
        title: item.title,
        summary: cleaned
          ? "已合并并清理临时工作树"
          : item.origin === "watched"
            ? "已确认结项（原会话保留）"
            : (item.summary ?? "已验收结项"),
        settledAt: now,
        ...(cleaned ? { worktreeCleaned: true } : {}),
      };
      {
        const internal = await this.#loadInternalState();
        if (this.#retireDispatchedItems(internal, [item])) {
          await this.#saveInternalState(internal);
        }
      }
      ledger.items.splice(idx, 1);
      ledger.settledRecords = [...(ledger.settledRecords ?? []), settledRecord].slice(-64);
      ledger.revision += 1;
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
    const resolvedRepo = await this.#resolveProjectRepoInput(input.repoPath, ledger);
    if (!resolvedRepo.ok) {
      throw new BotError(resolvedRepo.error);
    }
    const now = Date.now();
    const groupId = input.groupId?.trim() || `cg-${randomBytes(4).toString("hex")}`;
    const record = createCollabGroup({ ...input, repoPath: resolvedRepo.repoPath, groupId, now });
    ledger.collabGroups = [...(ledger.collabGroups ?? []), record].slice(-16);

    const launchedNodeIds = await this.#launchReadyCollabNodes(ledger, internal, record);
    ledger.revision += 1;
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
    const node = addNodeToCollabGroup(record, nodeInput, Date.now());
    const launchedIds = await this.#launchReadyCollabNodes(ledger, internal, record);
    ledger.revision += 1;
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
    const transition = applyNodeOutcome(record, nodeId, outcome);
    const launchedNodeIds = await this.#launchReadyCollabNodes(ledger, internal, record);
    ledger.revision += 1;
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

  #pickDistinctWorkerAgent(excludeKind: AgentKind): AgentKind {
    const cb = this.#callbacks;
    const available = cb ? [...(cb.dispatchableAgents ? cb.dispatchableAgents() : cb.availableAgents())] : [];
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
    if (node.status !== "queued") return false;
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

    const prompt = buildNodeContextPrompt(record, node);
    const branch = inheritCwd
      ? inheritedBranch
      : (node.branch ?? `bot/${group.groupId.slice(0, 10)}-${node.nodeId}`);
    const isReadOnlyReviewer = node.readOnly === true || node.role === "reviewer";

    if (!this.#callbacks) {
      node.status = "running";
      node.branch = branch;
      node.cwd = inheritCwd ?? group.repoPath;
      node.activitySummary = isReadOnlyReviewer ? "正在只读审查工作树" : "在隔离工作树中执行";
      node.updatedAt = now;
      return true;
    }

    const itemId = `${group.groupId}-${node.nodeId}-r${node.round}-${randomBytes(2).toString("hex")}`;
    // Synchronously reserve node status before awaiting session/worktree creation to prevent re-entrant double launch.
    node.status = "running";
    node.itemId = itemId;
    node.branch = branch;
    node.activitySummary = isReadOnlyReviewer ? "正在只读审查工作树" : "在隔离工作树中执行";
    node.updatedAt = now;
    try {
      const item = await this.#launchWorkerItem(ledger, internal, {
        id: itemId,
        title: node.title,
        repoPath: group.repoPath,
        branch,
        worktreeRoot: ledger.worktreeRoot,
        inheritCwd,
        agentKind: node.agentKind,
        keepOpen: false,
        noEnvelope: false,
        prompt,
        upstreamSummaries: [],
      });
      item.pipelineGroupId = group.groupId;
      item.round = node.round;
      item.activityLog = [...(node.activityLog ?? []), ...(item.activityLog ?? [])].slice(-12);

      node.itemId = item.id;
      node.cwd = item.cwd;
      node.branch = item.branch;
      node.updatedAt = Date.now();
      return true;
    } catch (err) {
      node.status = "queued";
      node.itemId = null;
      node.activitySummary = null;
      throw err;
    }
  }

  async #syncCollabOnItemSettled(
    ledger: PersistedBotLedger,
    internal: PersistedBotInternalState,
    item: BotDispatchItem,
    verdict?: BotCollabVerdict | null,
  ): Promise<void> {
    if (!item.pipelineGroupId) return;
    const record = (ledger.collabGroups ?? []).find((r) => r.group.groupId === item.pipelineGroupId);
    if (!record) return;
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

function sanitizeBranchName(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9._/-]+/g, "-")
    .replace(/^\/+|\/+$/g, "");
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
