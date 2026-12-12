import { AsyncLocalStorage } from "node:async_hooks";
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
  BotDecisionModeSchema,
  type BotDecisionMode,
  type BotDispatchItem,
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
  alreadyPublished, assertWorkspace, captureManualWorkspace, chooseDetail, createWorkspace, evaluateDelivery, publish, removeOwnedWorkspace, Rework,
  reviewOnly, stopScope, submissionTree, verifyPublished, withRepository, type Delivery, type Grant, type Workspace,
} from "./bot-delivery.js";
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
const DELIVERY_RULES = "托管交付：以用户目标为准，遵守本阶段分工，后续交由总管衔接。只要调研时不改文件、不提交，交卷摘要给出结论及仓库出处（相对路径:行号）。要求解决时，调研只是过程，应继续在分配的隔离工作树内实现、自测并提交本地 commit 后交卷。Vitest 项目为变更模块补同目录同名回归测试（如 foo.test.ts），在旧实现上失败、新实现上通过，不削弱原有测试。不得合并、推送、发布、部署、提权、清理工作树或修改授权。回执不是验收证据。";
const INTERNAL_STATE_FILE = "internal-state.json";
const MAX_ITEMS = 64;
const MAX_RETIRED_IDS = 64;
const MAX_MANAGED_IDS = 256;
const MAX_PENDING_NOTICES = 32;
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
  modelId?: string | null;
  thinkingLevel?: BotThinkingLevel;
  settledRecords?: BotSettledRecord[];
  collabGroups?: PersistedCollabGroupRecord[];
};

type PendingBotNotice = {
  itemId: string;
  kind: "approval" | "settled" | "wait";
  text: string;
  createdAt: number;
};

type PersistedItemMeta = {
  handoff?: Workspace & { requirement: string };
  workerToken: string;
  taskPrompt?: string;
  keepOpen?: boolean;
  awaitingTurnStart?: boolean;
  reportedOutcome?: "succeeded" | "failed";
  activeQuestion?: { question: string; options?: string[] };
  autoReleaseAt?: number;
};

export type QueuedDispatchSpec = {
  launchStarted?: boolean;
  grant?: Grant;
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
  pendingNotices: PendingBotNotice[];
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
    decision: "approve" | "deny";
    reason: string;
  }) => Promise<{ ok: boolean; error?: string; chosenLabel?: string }>;
  runtimeStatus: (runtimeId: string | null, sessionId: string | null) => BotStatus;
  ensureForemanOnline?: (botId: string) => Promise<{ runtimeId: string; sessionId: string } | null>;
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
  #flushingNotices = false;
  #disposed = false;
  #lastOwnerPrompt: string | undefined;
  readonly #ownerTurn = new AsyncLocalStorage<{ text: string; epoch: string }>();
  #writes: Promise<void> = Promise.resolve();
  #configs: Promise<unknown> = Promise.resolve();
  #cascade: Promise<unknown> = Promise.resolve();
  #loadingLedger?: Promise<PersistedBotLedger> | undefined;
  #loadingInternal?: Promise<PersistedBotInternalState> | undefined;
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

  // Only genuine user turns may originate a grant. Peer prompts, scheduler
  // wakes, approval callbacks and tool output never inherit the last user text.
  async promptFromBackground(...args: Parameters<BotCoreEngine["prompt"]>) {
    return this.#ownerTurn.exit(() => this.#coreEngine.prompt(...args));
  }

  async promptFromOwner(text: string, ...args: Parameters<BotCoreEngine["prompt"]>) {
    const ledger = await this.#loadLedger();
    // Direct owner command only. No tool argument, background turn, history
    // match or config migration can attach a grant to an in-flight task.
    const handoff = /^接管\s+(item-[a-f0-9]{8}|cg-[a-f0-9]{8})\s+合入本地\s*main[。！!]?$/i.exec(text.trim());
    if (handoff) {
      const message = await this.#takeOver(ledger, handoff[1]!);
      return { ok: true, outcome: "completed" as const, text: message };
    }
    // An unqualified stop revokes this generation, including launches still
    // awaiting a runtime ID. A named stop must not affect unrelated work.
    const ids = stopScope(text);
    if (ids) {
      const all = ids === "all";
      let changed = all && ledger.decisionMode !== "manual";
      if (changed) ledger.decisionEpoch = randomUUID();
      for (const item of ledger.items) {
        const d = ledger.deliveries[item.id];
        if (d && d.phase !== "stopped" && (all || ids.has(item.id))) {
          d.withdrawn = true;
          this.#pauseDelivery(item, d, "已按用户要求停止合并，保留工作树");
          changed = true;
        }
      }
      const internal = await this.#loadInternalState();
      for (const q of internal.queuedDispatches) {
        if (q.grant && (all || ids.has(q.id))) {
          q.grant.withdrawn = true;
          changed = true;
        }
      }
      for (const [id, meta] of Object.entries(internal.itemMeta)) {
        if (meta.handoff && (all || ids.has(id))) {
          delete meta.handoff;
          changed = true;
        }
      }
      if (changed) {
        await this.#saveInternalState(internal);
        await this.#checkpoint(ledger);
        return { ok: true, outcome: "completed" as const, text: "已撤回对应任务的托管授权，保留现场；不会回滚已合入的提交。" };
      }
    }
    return this.#ownerTurn.run({ text, epoch: ledger.decisionEpoch }, () => this.#coreEngine.prompt(...args));
  }

  async drainPendingNotices(): Promise<void> {
    const ledger = await this.#loadLedger();
    await this.#reconcileBotDiskAfterTurn(ledger);
    await this.#flushPendingNotices(ledger);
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
      this.dispose();
    } else {
      this.#disposed = false;
      this.#scheduler.start();
    }
  }

  dispose(): void {
    this.#disposed = true;
    this.#scheduler.stop();
    for (const timer of this.#autoReleaseTimers.values()) clearTimeout(timer);
    this.#autoReleaseTimers.clear();
    for (const timer of this.#waitTimers.values()) clearTimeout(timer);
    this.#waitTimers.clear();
    void this.#coreEngine.close().catch(() => undefined);
  }

  async warmup(): Promise<void> {
    const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
    if (ledger.enabled) {
      await this.ensureHome();
    }
    this.#restoreTimers(ledger, internal);
    let interrupted = false;
    for (const item of ledger.items) {
      const d = ledger.deliveries[item.id];
      if (d && d.phase !== "blocked" && d.phase !== "stopped") {
        this.#pauseDelivery(item, d, "Host 中断，请核对工作树后重新验证");
        interrupted = true;
      }
    }
    if (interrupted) await this.#checkpoint(ledger);
    if (ledger.enabled && this.#callbacks && internal.queuedDispatches.some(q => q.grant)) {
      await this.#advanceDependentDispatches(ledger, true);
    }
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

  async #deliverForemanTurn(prompt: string, options?: { displayText?: string }): Promise<boolean> {
    const cb = this.#callbacks;
    if (cb?.submitForemanPrompt) {
      return cb.submitForemanPrompt(this.#botId, prompt, options);
    }
    const ledger = await this.#loadLedger();
    if (!ledger.enabled) return false;
    await this.ensureHome();
    await this.#coreEngine.setThinkingLevel(ledger.thinkingLevel ?? "medium");
    const res = await this.promptFromBackground(prompt);
    await this.#reconcileBotDiskAfterTurn(ledger);
    this.#notify(await this.read());
    return res.ok;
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
    const prompt =
      "[Orbis Bot 定时整理记忆] 请调用 `memory_show` 检查长期记忆，将过细的项目条目用 `memory_demote` 下沉到专题文件，用 `memory_retire` 归档陈旧条目（单次删减不超过 25%）；若无需整理则简短回复“无需整理”。";
    return this.#deliverForemanTurn(prompt, { displayText: "定时整理长期记忆" });
  }

  async #runScheduledLookAround(): Promise<boolean> {
    const prompt =
      "[Orbis Bot 定时巡检] 请只读调用 `look_around` 检查当前待审批、卡住的子任务与排队接力任务，提炼 1 到 3 条具体可执行的下一步建议；如一切正常则简短回复“当前无待处理事项”。";
    return this.#deliverForemanTurn(prompt, { displayText: "定时巡检电脑工作台" });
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
    if (this.#ledgerCache) return this.#ledgerCache;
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
    return this.#ledgerCache;
  }

  #persist(path: string, state: unknown) {
    const bytes = `${JSON.stringify(state, null, 2)}\n`;
    // Maintain invocation order across runtime events, settings and callbacks.
    const next = this.#writes.then(() => writeAtomicFile(path, bytes, 0o600));
    this.#writes = next.catch(() => {});
    return next;
  }

  async #saveLedger(ledger: PersistedBotLedger): Promise<void> {
    this.#ledgerCache = ledger;
    await this.#persist(this.#ledgerPath, ledger);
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
      const pendingNotices = Array.isArray(raw.pendingNotices)
        ? raw.pendingNotices
            .filter(
              (n): n is PendingBotNotice =>
                Boolean(
                  n &&
                    typeof (n as PendingBotNotice).itemId === "string" &&
                    ((n as PendingBotNotice).kind === "approval" ||
                      (n as PendingBotNotice).kind === "settled" ||
                      (n as PendingBotNotice).kind === "wait") &&
                    typeof (n as PendingBotNotice).text === "string" &&
                    typeof (n as PendingBotNotice).createdAt === "number",
                ),
            )
            .slice(0, MAX_PENDING_NOTICES)
        : [];
      const itemMeta: Record<string, PersistedItemMeta> = {};
      if (raw.itemMeta && typeof raw.itemMeta === "object") {
        for (const [k, v] of Object.entries(raw.itemMeta as Record<string, PersistedItemMeta>)) {
          if (v && typeof v === "object" && typeof v.workerToken === "string") {
            itemMeta[k] = {
              workerToken: v.workerToken,
              ...(v.handoff?.manualTree === true ? { handoff: v.handoff } : {}),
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
        pendingNotices,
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
        pendingNotices: [],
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
        if (force || (await this.#loadLedger()).decisionMode !== "manual") return { status: "error", message: "模型不能代替用户清理工作树" };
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
        if ((await this.#loadLedger()).decisionMode !== "manual") return { status: "error", message: "比稿定标及清理需用户决定" };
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
          ? (await cb.listApprovals({})).filter((a) => !isBotRuntimeId(a.runtimeId))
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
        if (this.#delivery(ledger, itemId)) return { ok: false, error: "托管交付的升级请求只能由用户处理" };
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
      ? (await cb.listApprovals({})).filter((a) => !isBotRuntimeId(a.runtimeId))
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
      grant = { epoch: owner.epoch, requirement: owner.text, mode: ledger.decisionMode };
    }

    const dispatchable = cb.dispatchableAgents ? cb.dispatchableAgents() : cb.availableAgents();
    const agentKind = this.#selectWorkerAgent(args.agentKind, dispatchable);
    if (!agentKind) {
      return { ok: false, error: "电脑端当前没有可用的编码 Agent，请先在 Orbis Host 中启用至少一种编码 Agent" };
    }

    const branch = !grant && args.branch?.trim() ? sanitizeBranchName(args.branch) : null;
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
        ...(grant ? { grant } : {}),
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
      ...(grant ? { grant } : {}),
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
    if (this.#delivery(ledger, item.id)) return { ok: false, error: "请通过托管验收与返工流程处理" };

    const priorMeta = internal.itemMeta[item.id];
    if (priorMeta?.handoff) { delete priorMeta.handoff; await this.#saveInternalState(internal); }
    const promptText =
      args.attachments && args.attachments.length > 0
        ? `${args.message}\n\n[参考文件绝对路径：${args.attachments.join(", ")}]`
        : args.message;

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

    this.#cancelAutoRelease(item.id);
    const meta = internal.itemMeta[item.id];
    if (meta) {
      delete meta.activeQuestion;
      delete meta.reportedOutcome;
      delete meta.autoReleaseAt;
      meta.awaitingTurnStart = true;
      await this.#saveInternalState(internal);
    }
    item.status = "running";
    item.pendingPrompt = null;
    item.pendingAction = null;
    if (args.rework) {
      item.round = (item.round ?? 1) + 1;
    }
    item.updatedAt = Date.now();
    await this.#clearPendingNotice(item.id, "approval");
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
    if (check && (await this.#loadLedger()).decisionMode !== "manual") return { ok: false, error: "托管授权不包含 shell 等待命令" };
    const cwd = args.cwd?.trim() ? resolve(args.cwd.trim()) : this.#homeDir;
    if (check) {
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
      if (!this.#delivery(ledger, item.id) && item.runtimeId && meta?.autoReleaseAt && !meta.keepOpen && !this.#autoReleaseTimers.has(item.id)) {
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
    if (!item || this.#delivery(ledger, item.id) || !item.runtimeId || !meta || meta.keepOpen || !meta.reportedOutcome) {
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
      await this.#enqueueNotice(ledger, {
        itemId: `wait:${waitEntry.id}`,
        kind: "wait",
        text: `[Orbis Bot 定时提醒] 「${waitEntry.name}」（${waitEntry.id}）已到达设定时间。\n待办说明：${waitEntry.prompt}`,
        createdAt: Date.now(),
      });
      return;
    }

    this.#runningWaitChecks.add(waitId);
    let checkRes: { ok: boolean; code: number; output: string };
    try {
      checkRes = await runShellPrecheck(waitEntry.check, waitEntry.cwd);
    } finally {
      this.#runningWaitChecks.delete(waitId);
    }
    if (this.#disposed) return;

    const latestInternal = await this.#loadInternalState();
    const stillActive = latestInternal.waits.find((w) => w.id === waitId);
    if (!stillActive) return;

    const afterNow = Date.now();
    if (checkRes.ok) {
      latestInternal.waits = latestInternal.waits.filter((w) => w.id !== waitId);
      await this.#saveInternalState(latestInternal);
      const snippet = checkRes.output ? `\n检查输出：${checkRes.output}` : "";
      await this.#enqueueNotice(await this.#loadLedger(), {
        itemId: `wait:${stillActive.id}`,
        kind: "wait",
        text: `[Orbis Bot 等待条件达成] 「${stillActive.name}」（${stillActive.id}）检查通过（退出码 0）。\n检查命令：\`${stillActive.check}\`${snippet}\n后续处理说明：${stillActive.prompt}`,
        createdAt: afterNow,
      });
      return;
    }

    if (afterNow >= stillActive.deadlineAt) {
      latestInternal.waits = latestInternal.waits.filter((w) => w.id !== waitId);
      await this.#saveInternalState(latestInternal);
      const snippet = checkRes.output ? `\n最后输出：${checkRes.output}` : "";
      await this.#enqueueNotice(await this.#loadLedger(), {
        itemId: `wait:${stillActive.id}`,
        kind: "wait",
        text: `[Orbis Bot 等待超时] 「${stillActive.name}」（${stillActive.id}）已到达截止时间，条件仍未满足（退出码 ${checkRes.code}）。\n检查命令：\`${stillActive.check}\`${snippet}\n后续处理说明：${stillActive.prompt}`,
        createdAt: afterNow,
      });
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
      decisionMode: ledger.decisionMode,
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
      collabGroups: (ledger.collabGroups ?? []).map((r) => r.group).slice(-16),
      projectDirs: [...boundDirs],
      knownDirectories,
    };
  }

  async configure(
    patch: {
      expectedRevision?: number;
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
      modelId?: string | null;
      thinkingLevel?: BotThinkingLevel;
    },
    _options?: { actor?: "owner" | "bot" },
  ): Promise<{ status: HostBotResultStatus; message?: string; snapshot: HostBotSnapshot }> {
    const result = this.#configs.then(() => this.#applyConfig(patch, _options?.actor));
    this.#configs = result.catch(() => {});
    return result;
  }

  async #applyConfig(patch: Parameters<BotManager["configure"]>[0], actor?: "owner" | "bot"): Promise<{
    status: HostBotResultStatus; message?: string; snapshot: HostBotSnapshot;
  }> {
    const ledger = await this.#loadLedger();
    if (patch.expectedRevision !== undefined && patch.expectedRevision !== ledger.revision) {
      return { status: "conflict", message: "Bot 配置已在其他端更新", snapshot: await this.read() };
    }
    if (actor === "bot" && Object.keys(patch).some(k => !["soul", "memory"].includes(k))) {
      return { status: "error", message: "只有用户可以调整授权", snapshot: await this.read() };
    }
    if (patch.decisionMode !== undefined && (!BotDecisionModeSchema.safeParse(patch.decisionMode).success || patch.expectedRevision === undefined)) {
      return { status: "error", message: "无效的决策授权或版本", snapshot: await this.read() };
    }
    if (patch.projectDirs?.some(d => d.trim() && !isAbsolute(d.trim()))) {
      return { status: "error", message: "管辖项目目录必须是绝对路径", snapshot: await this.read() };
    }
    const dirs = patch.projectDirs === undefined ? ledger.projectDirs ?? [] : normalizeProjectDirs(patch.projectDirs ?? []).map(d => resolve(d));
    const scopeChanged = JSON.stringify(dirs) !== JSON.stringify(ledger.projectDirs ?? []);
    // Older clients can change folders without displaying the delegation scope.
    // Never transfer a previous grant to those folders silently.
    const mode = patch.decisionMode ?? (dirs.length && !scopeChanged ? ledger.decisionMode : "manual");
    if (mode !== "manual" && !dirs.length) {
      return { status: "error", message: "托管前请先绑定项目仓库", snapshot: await this.read() };
    }
    await this.ensureHome();
    const currentFiles = await this.#readHomeFiles();
    const internal = await this.#loadInternalState();
    if (patch.expectedRevision !== undefined && patch.expectedRevision !== ledger.revision) {
      return { status: "conflict", message: "工作台已更新，请重试", snapshot: await this.read() };
    }
    const boundaryChanged = mode !== ledger.decisionMode || scopeChanged ||
      (patch.enabled !== undefined && patch.enabled !== ledger.enabled) ||
      (patch.worktreeRoot !== undefined && (patch.worktreeRoot?.trim() || null) !== ledger.worktreeRoot);
    let changed = boundaryChanged;
    if (boundaryChanged) {
      ledger.decisionEpoch = randomUUID();
      ledger.decisionMode = mode;
      ledger.projectDirs = dirs;
      for (const item of ledger.items) {
        const d = ledger.deliveries[item.id];
        if (d && d.phase !== "stopped") {
          const upgrade = mode === "full" && d.mode === "smart" && !scopeChanged && !d.withdrawn &&
            patch.enabled !== false && (patch.worktreeRoot === undefined || patch.worktreeRoot === ledger.worktreeRoot);
          if (!upgrade) d.withdrawn = true;
          this.#pauseDelivery(item, d, upgrade ? `旧授权失效。可发送「接管 ${item.id} 合入本地 main」重新授权。` : "授权范围已变化，旧授权失效；请停止托管并重新派单");
        }
      }
    }
    let internalChanged = false;

    if (patch.enabled !== undefined && patch.enabled !== ledger.enabled) {
      ledger.enabled = patch.enabled;
      ledger.runtimeId = patch.enabled ? this.runtimeId : null;
      ledger.sessionId = patch.enabled ? this.runtimeId : null;
      changed = true;
    }
    if (
      patch.allowApprovalDelegation !== undefined &&
      patch.allowApprovalDelegation !== ledger.allowApprovalDelegation
    ) {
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
      if (shouldRemove && (!this.#delivery(ledger, item.id) || (ledger.deliveries[item.id]?.phase === "stopped" && !item.pipelineGroupId))) {
        delete ledger.deliveries[item.id];
        removedIds.add(item.id);
        this.#retireDispatchedItems(internal, [item]);
        this.#cancelAutoRelease(item.id);
        delete internal.itemMeta[item.id];
        if (item.status === "completed" || item.status === "failed") {
          await appendJournalEntry(this.#homeDir, item).catch(() => false);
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
      internal.pendingNotices = internal.pendingNotices.filter((n) => !removedIds.has(n.itemId));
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
        await cb.submitForemanPrompt?.(this.#botId, rawPrompt, { directOwner: true });
      } else if (this.#foremanStatus(ledger) === "idle") {
        await this.#flushPendingNotices(ledger);
      }
    } else {
      await this.#coreEngine.probeModel(ledger.modelId).catch(() => null);
      if (rawPrompt) {
        this.recordOwnerPrompt(rawPrompt);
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

  async #takeOver(ledger: PersistedBotLedger, id: string): Promise<string> {
    const internal = await this.#loadInternalState();
    const item = ledger.items.find(i => i.id === id);
    const meta = internal.itemMeta[id];
    const prior = ledger.deliveries[id];
    const saved = prior ?? meta?.handoff;
    const denied = "未接管：仅支持全程托管下有原始授权依据的专属在途任务；历史、旁路或已撤回任务不会被改动。";
    if (!this.#callbacks || !ledger.enabled || ledger.decisionMode !== "full" || !item || !saved || !meta?.taskPrompt ||
        item.origin === "watched" || !item.runtimeId || !item.sessionId || !saved.requirement || !meta.workerToken ||
        item.cwd !== saved.cwd || item.repoPath !== saved.repo || item.branch !== saved.branch ||
        !ledger.projectDirs?.includes(item.repoPath) || reviewOnly(`${saved.requirement}\n${meta.taskPrompt}`) ||
        ledger.settledRecords?.some(r => r.id === id) || meta.activeQuestion || meta.reportedOutcome ||
        ledger.items.some(i => i !== item && i.cwd === item.cwd && i.id !== prior?.pair?.reviewerId) ||
        internal.queuedDispatches.some(q => q.afterIds.includes(id) || q.inheritCwd === item.cwd)) return denied;
    // Never lift an explicit stop, replay a publishing intent, or replace
    // an already-current decision by retrying a conversational command.
    const inFlight = !prior?.submitted && this.#callbacks.runtimeStatus(item.runtimeId, item.sessionId) === "running";
    if (prior ? prior.withdrawn || prior.candidate || prior.epoch === ledger.decisionEpoch || prior.phase !== "blocked" ||
        !item.pendingAction?.requestId.startsWith("delivery-") || (!prior.submitted && !inFlight) || (prior.pair?.waiting && !prior.pair.review)
      : item.pipelineGroupId || item.status !== "running" || item.pendingAction || !saved.manualTree || !inFlight) return denied;
    const epoch = ledger.decisionEpoch;
    const head = await assertWorkspace(saved).catch(() => null);
    if (!head || (prior?.submitted && head !== prior.submitted) ||
        (inFlight && this.#callbacks.runtimeStatus(item.runtimeId, item.sessionId) !== "running") || epoch !== ledger.decisionEpoch || this.#disposed ||
        !ledger.items.includes(item) || ledger.deliveries[id] !== prior || meta !== internal.itemMeta[id] ||
        (prior ? prior.phase !== "blocked" || prior.withdrawn : item.status !== "running" || meta.handoff !== saved || item.pendingAction)) return denied;
    const d: Delivery = { ...saved, mode: "full", epoch, phase: prior?.submitted ? "submitted" : "working",
      round: prior?.round ?? 1, log: [...(prior?.log ?? []), "用户点名授权接管至本地 main"] };
    delete d.confirmation;
    ledger.deliveries[id] = d;
    delete meta.handoff;
    item.pendingAction = null;
    item.pendingPrompt = null;
    item.status = "running";
    item.activitySummary = "已接管 · 仅限本地 main";
    await this.#checkpoint(ledger);
    if (d.submitted) await this.#startDelivery(ledger, item, d, undefined, true);
    return `已接管 ${id}，继续按原需求独立验证和交付；以工作台记录为准。`;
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
        repoPath: d.repo, inheritCwd: d.cwd, branch: d.branch, worktreeRoot: null,
        keepOpen: true, noEnvelope: false, reviewFor: d,
      });
      peer.pipelineGroupId = item.id;
      peer.round = d.round;
      pair.reviewerId = reviewer.itemId = peer.id;
      reviewer.cwd = peer.cwd;
      reviewer.branch = peer.branch;
    } else {
      const peer = ledger.items.find(i => i.id === pair.reviewerId);
      if (!peer?.runtimeId || !peer.sessionId || !this.#callbacks || this.#callbacks.runtimeStatus(peer.runtimeId, peer.sessionId) !== "idle") {
        throw new BotError("无法安全复用审查会话");
      }
      const workerToken = randomBytes(24).toString("hex");
      internal.itemMeta[peer.id] = { workerToken, taskPrompt: prompt, keepOpen: true };
      peer.status = "running";
      peer.round = d.round;
      peer.summary = null;
      await this.#saveInternalState(internal);
      guard();
      pair.waiting = true;
      d.phase = "working";
      if (!await this.#callbacks.sendPrompt({ runtimeId: peer.runtimeId, sessionId: peer.sessionId, agentKind: peer.agentKind,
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

  #checkGrant(ledger: PersistedBotLedger, repo: string, grant: Grant) {
    if (grant.withdrawn || this.#disposed || !this.#callbacks || !ledger.enabled || ledger.decisionMode === "manual" ||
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

  #pauseDelivery(item: BotDispatchItem, d: Delivery, reason: string, confirmation?: string) {
    d.phase = "blocked";
    delete d.confirmation;
    if (confirmation) d.confirmation = confirmation;
    d.log = [...d.log, reason.slice(0, 256)].slice(-12);
    item.status = "needs_you";
    item.updatedAt = Date.now();
    item.pendingPrompt = reason.slice(0, 512);
    item.activitySummary = "托管暂停 · 已保留现场";
    item.pendingAction = {
      requestId: `delivery-${randomUUID()}`, kind: "confirm", title: item.title, prompt: item.pendingPrompt,
      options: [
        { id: "approve_once", label: confirmation ? "同意并复验" : "重新核验", tone: "primary" },
        { id: "reject", label: "停止托管", tone: "danger" },
      ], createdAt: item.updatedAt,
    };
  }

  readonly #choosing = new Set<string>();

  async #answerDetail(ledger: PersistedBotLedger, internal: PersistedBotInternalState, item: BotDispatchItem, d: Delivery) {
    const cb = this.#callbacks;
    const meta = internal.itemMeta[item.id];
    const ask = meta?.activeQuestion;
    const request = item.pendingAction;
    const { runtimeId, sessionId, agentKind } = item;
    if (!cb || !runtimeId || !sessionId || !meta?.taskPrompt || !ask?.options || request?.kind !== "select" ||
        (d.choices ?? 0) >= 3 || this.#choosing.has(request.requestId)) return;
    const valid = () => d.phase === "working" && item.pendingAction === request && meta.activeQuestion === ask &&
      this.#delivery(ledger, item.id) === d && cb.runtimeStatus(runtimeId, sessionId) === "idle";
    this.#choosing.add(request.requestId);
    try {
      this.#checkGrant(ledger, item.repoPath, d);
      if (!valid()) return;
      const choice = await chooseDetail(d, meta.taskPrompt, ask.question, ask.options, this.#modelResolver, ledger.modelId ?? null);
      if (choice === null || !valid()) return;
      if (cb.listApprovals && (await cb.listApprovals({ runtimeId, sessionId })).length) return;
      this.#checkGrant(ledger, item.repoPath, d);
      if (!valid()) return;
      const text = `总管选择第 ${choice + 1} 项「${ask.options[choice]}」，仅限本任务的局部实现，不授予操作权限。`;
      delete meta.activeQuestion;
      item.pendingAction = null;
      item.pendingPrompt = null;
      item.status = "running";
      d.choices = (d.choices ?? 0) + 1;
      d.log.push(text);
      item.activitySummary = text;
      await this.#saveInternalState(internal);
      await this.#checkpoint(ledger);
      this.#checkGrant(ledger, item.repoPath, d);
      if (d.phase !== "working" || item.pendingAction) return;
      if (cb.runtimeStatus(runtimeId, sessionId) !== "idle" || !await cb.sendPrompt({ runtimeId, sessionId, agentKind, text })) {
        throw new BotError("答复未送达");
      }
    } catch {
      if (!meta.activeQuestion && !item.pendingAction && d.phase === "working") {
        this.#pauseDelivery(item, d, "无法确认总管答复已送达，请核对会话");
        await this.#checkpoint(ledger);
      }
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
          const successors = () => internal.queuedDispatches.filter(q => q.grant?.epoch === d.epoch && !q.grant.withdrawn && q.afterIds.includes(item.id));
          const planned = successors();
          const evaluated = await evaluateDelivery(d, meta.taskPrompt, this.#modelResolver, ledger.modelId ?? null,
            guard, planned.map(q => q.title));
          guard();
          if (planned.map(q => q.id).join() !== successors().map(q => q.id).join()) throw new BotError("后续安排已变化，请重新核验");
          if (confirmed && confirmed !== evaluated.binding) throw new BotError("确认后目标、基线或提交已变动，请重新核验");
          if (evaluated.next !== undefined) {
            if (evaluated.major && !confirmed && d.round < 3) {
              this.#pauseDelivery(item, d, `需要决定下一步：${evaluated.next}。仅同意继续实施，不代表同意合并。`, evaluated.binding);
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
              this.#pauseDelivery(item, d, `重大事项：${c.summary}。${c.review}。允许复验后合入本地 main？${c.base.slice(0, 9)} → ${c.head.slice(0, 9)}`, evaluated.confirmation);
              await this.#checkpoint(ledger);
              return;
            }
            d.phase = "publishing";
            d.candidate = c;
            item.activitySummary = `独立核验通过 · 正在集成本地 main@${c.base.slice(0, 10)}`;
            await this.#checkpoint(ledger);
            guard();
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
          summary: c ? `本地 ${basename(d.repo).slice(0, 80) || "项目"}/main@${c.commit.slice(0, 12)} 已合并、复验，未推送或部署。${c.summary}。手验：${c.steps}。有问题可直接反馈现象或说「重开 ${item.id}」。`.slice(0, 512)
            : `调研结论（未改代码）：${conclusion}。依据：${finding?.source} @${d.start.slice(0, 10)}。反馈请回复「重开 ${item.id}」。`.slice(0, 512),
        };
        // Single atomic ledger change for removing the live item and recording
        // the verified outcome. Cleanup is best effort and never replayed.
        const members = peer ? [item, peer] : [item];
        ledger.items = ledger.items.filter(i => !members.includes(i));
        if (d.pair) ledger.collabGroups = (ledger.collabGroups ?? []).filter(r => r.group.groupId !== item.id);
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
        } catch { /* Preserve ambiguous, reused, dirty or locked worktrees. */ }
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
              text: renderWorkerDispatchPrompt({ itemId: item.id, binPath: this.#binPath, targetCwd: d.cwd, workerToken,
                prompt: `原始目标：${d.requirement}\n沿用当前成果，不重复已完成的步骤，只补足以下差距（第 ${d.round}/${limit} 轮）：${reason}\n${DELIVERY_RULES}` }) });
            if (!sent) throw new BotError("返工消息无法送达");
            await this.#checkpoint(ledger);
            return;
          } catch { reason = "无法安全退回修正，请检查会话与提交"; }
        }
        if (d.phase === "publishing") reason = `集成未确认，请核对本地 main 后复验：${reason}`;
        if (!["stopped", "blocked"].includes(d.phase) && d.attempt === requestId) {
          this.#pauseDelivery(item, d, reason);
          await this.#checkpoint(ledger);
        }
      }
    });
  }

  #launchSlots = 0;

  async #launchWorkerItem(
    ledger: PersistedBotLedger,
    internal: PersistedBotInternalState,
    spec: {
      id: string;
      grant?: Grant;
      reviewFor?: Delivery;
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

    // Reserve space before awaiting git or starting a runtime. Concurrent
    // launches and watch events must not displace a pending decision.
    if (ledger.items.length + this.#launchSlots >= MAX_ITEMS &&
        (spec.grant || this.#launchSlots || Object.keys(ledger.deliveries).length)) {
      throw new BotError("工作台已满，请先处理在途任务");
    }
    this.#launchSlots++;
    try {
      let targetCwd = spec.inheritCwd ?? spec.repoPath;
      let delivery: Delivery | undefined;
      let handoff: PersistedItemMeta["handoff"];
      if (spec.grant) {
        this.#checkGrant(ledger, spec.repoPath, spec.grant);
        const workspace = await createWorkspace(spec.repoPath, ledger.worktreeRoot);
        this.#checkGrant(ledger, spec.repoPath, spec.grant);
        if (spec.upstreamSummaries?.length && !internal.queuedDispatches.some(q => q.id === spec.id && q.launchStarted)) {
          throw new BotError("接力任务已取消，未启动工人");
        }
        delivery = { ...workspace, ...spec.grant, phase: "working", round: 1, log: [] };
        targetCwd = workspace.cwd;
      } else if (!spec.inheritCwd && spec.branch) {
        const wtRoot = spec.worktreeRoot || ledger.worktreeRoot || join(dirname(spec.repoPath), "worktrees");
        const owner = this.#ownerTurn.getStore();
        const branch = spec.branch;
        targetCwd = await ensureGitWorktree(spec.repoPath, wtRoot, branch, async cwd => {
          if (!owner || !owner.text.trim() || owner.text.length > 16_384 || spec.prompt.length > 4096 ||
              !spec.id.startsWith("item-") || spec.upstreamSummaries?.length || !ledger.projectDirs?.includes(spec.repoPath) ||
              owner.epoch !== ledger.decisionEpoch || ledger.decisionMode !== "manual") return;
          const ws = await captureManualWorkspace(spec.repoPath, cwd, branch).catch(() => null);
          if (ws) handoff = { ...ws, requirement: owner.text };
        });
      }
      if (spec.reviewFor) {
        this.#checkGrant(ledger, spec.repoPath, spec.reviewFor);
        if (spec.reviewFor.phase !== "reviewing" || targetCwd !== spec.reviewFor.cwd) throw new BotError("审查授权已失效");
      }
      if (Object.values(ledger.deliveries).some(other => resolve(targetCwd) === other.cwd && other !== spec.reviewFor)) throw new BotError("托管工作树不可复用");
      const workerToken = randomBytes(delivery || spec.reviewFor || handoff ? 24 : 6).toString("hex");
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
            prompt: delivery ? `用户原话：${delivery.requirement}\n本阶段：${spec.prompt}\n${DELIVERY_RULES}` : spec.prompt,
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
        branch: delivery?.branch ?? spec.branch,
        agentKind: activated.agentKind,
        sessionId: activated.sessionId,
        runtimeId: activated.runtimeId,
        status: "running",
        summary: null,
        pendingPrompt: null,
        createdAt: now,
        updatedAt: now,
      };

      if (delivery) {
        ledger.deliveries[item.id] = delivery;
        item.activitySummary = "托管施工中 · 目标本地 main";
        if (spec.grant?.withdrawn || ledger.decisionEpoch !== delivery.epoch) {
          delivery.withdrawn = true;
          this.#pauseDelivery(item, delivery, "授权已撤回");
        }
      }
      internal.itemMeta[item.id] = {
        workerToken,
        taskPrompt: spec.prompt.slice(0, 4096),
        ...(handoff ? { handoff } : {}),
        ...(spec.keepOpen ? { keepOpen: true } : {}),
        ...(spec.prompt.trim() ? { awaitingTurnStart: true } : {}),
      };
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
    } finally {
      this.#launchSlots--;
    }
  }

  async #advanceDependentDispatches(ledger: PersistedBotLedger, recovering = false): Promise<CascadeResult> {
    const result = this.#cascade.then(() => this.#drainDependents(ledger, recovering));
    this.#cascade = result.catch(() => {});
    return result;
  }

  async #drainDependents(ledger: PersistedBotLedger, recovering: boolean): Promise<CascadeResult> {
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
      const verified = new Map(ledger.settledRecords?.filter(r => r.delivery || r.finding).map(r => [r.id, r]));
      const queuedIds = new Set(internal.queuedDispatches.map((q) => q.id));
      const remaining: QueuedDispatchSpec[] = [];
      const batch = [...internal.queuedDispatches];
      for (const q of batch) {
        if (!internal.queuedDispatches.includes(q)) continue;
        if ((recovering && !q.grant) || ledger.items.length + this.#launchSlots >= MAX_ITEMS) { remaining.push(q); continue; }
        if (byId.has(q.id) || verified.has(q.id)) { mutated = true; continue; }

        const failedDep = q.afterIds.find((depId) => {
          const depItem = byId.get(depId);
          if (depItem) return depItem.status === "failed";
          return !queuedIds.has(depId) && !verified.has(depId);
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
          await appendJournalEntry(this.#homeDir, failedItem).catch(() => false);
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
          if (q.grant) {
            // A crash between activation and saving runtime IDs must never
            // launch a second worker. An ambiguous claim is surfaced instead.
            if (q.launchStarted) throw new BotError("接力启动曾中断，请核对会话后重新派单");
            q.launchStarted = true;
            await this.#saveInternalState(internal);
          }
          const item = await this.#launchWorkerItem(ledger, internal, {
            id: q.id,
            title: q.title,
            repoPath: q.repoPath,
            branch: q.branch,
            ...(q.grant ? { grant: q.grant } : {}),
            worktreeRoot: q.worktreeRoot,
            inheritCwd: q.inheritCwd,
            agentKind: q.agentKind,
            ...(q.configuration ? { configuration: q.configuration } : {}),
            keepOpen: q.keepOpen,
            noEnvelope: q.noEnvelope,
            prompt: q.prompt,
            upstreamSummaries,
          });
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
          cancelled.push({ id: q.id, title: q.title, failedDepId: q.id });
        }
      }
      internal.queuedDispatches = internal.queuedDispatches.filter(q => !batch.includes(q) || remaining.includes(q));
    }

    if (mutated) {
      ledger.revision += 1;
      // Record the live item (or failure) before dropping the queue claim.
      await this.#saveLedger(ledger);
      await this.#saveInternalState(internal);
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

  async #enqueueNotice(ledger: PersistedBotLedger, notice: PendingBotNotice): Promise<void> {
    const internal = await this.#loadInternalState();
    internal.pendingNotices = [
      ...internal.pendingNotices.filter((n) => n.itemId !== notice.itemId),
      notice,
    ].slice(-MAX_PENDING_NOTICES);
    await this.#saveInternalState(internal);
    await this.#flushPendingNotices(ledger);
  }

  async #clearPendingNotice(itemId: string, kind?: "approval" | "settled" | "wait"): Promise<void> {
    const internal = await this.#loadInternalState();
    const before = internal.pendingNotices.length;
    internal.pendingNotices = internal.pendingNotices.filter(
      (n) => n.itemId !== itemId || (kind !== undefined && n.kind !== kind),
    );
    if (internal.pendingNotices.length !== before) {
      await this.#saveInternalState(internal);
    }
  }

  async #flushPendingNotices(ledger: PersistedBotLedger): Promise<void> {
    if (this.#flushingNotices || this.#disposed || !ledger.enabled) return;
    if (this.#foremanStatus(ledger) !== "idle") return;
    const probe = await this.#modelResolver.resolve(ledger.modelId).catch(() => ({ ready: false as const }));
    if (!probe.ready && !this.#callbacks?.submitForemanPrompt) return;
    const internal = await this.#loadInternalState();
    if (internal.pendingNotices.length === 0) return;

    this.#flushingNotices = true;
    const batch = [...internal.pendingNotices];
    internal.pendingNotices = [];
    await this.#saveInternalState(internal);
    try {
      const combinedText = batch.map((b) => b.text).join("\n\n");
      const sent = await this.#deliverForemanTurn(combinedText).catch(() => false);
      if (!sent) {
        const latest = await this.#loadInternalState();
        const newerIds = new Set(latest.pendingNotices.map((n) => n.itemId));
        latest.pendingNotices = [
          ...batch.filter((b) => !newerIds.has(b.itemId)),
          ...latest.pendingNotices,
        ].slice(-MAX_PENDING_NOTICES);
        await this.#saveInternalState(latest);
      }
    } finally {
      this.#flushingNotices = false;
    }
  }

  #formatApprovalNotice(ledger: PersistedBotLedger, item: BotDispatchItem): string {
    const promptDesc = item.pendingPrompt ?? "等待确认";
    if (ledger.allowApprovalDelegation) {
      return `[Orbis Bot 待审批提醒] 子会话任务「${item.title}」（${item.id}，目录 ${item.cwd}）正在等待权限确认：${promptDesc}。\n请调用 \`list_approvals\` 核对请求内容；你已获准对常规低风险请求调用 \`resolve_approval\` 执行单次批准（\`approve_once\`）或驳回越界请求（\`reject\`）。若涉及高风险改动或需要人类输入，请用一两句短话给出选项请用户决定。`;
    }
    return `[Orbis Bot 待审批提醒] 子会话任务「${item.title}」（${item.id}，目录 ${item.cwd}）正在等待权限确认：${promptDesc}。\n当前未开启自动批准；可调用 \`list_approvals\` 查看详情，明显不安全时可调用 \`resolve_approval\` 执行 \`reject\`，否则请用不超过 140 字说明待确认事项并请用户在工作台处理。`;
  }

  #formatWorkerAskNotice(item: BotDispatchItem, question: string, options: readonly string[]): string {
    const optLine = options.length > 0 ? `\n候选项：${options.join(" | ")}` : "";
    return `[Orbis Bot 子会话提问] 任务「${item.title}」（${item.id}，目录 ${item.cwd}）发来澄清问题：${question}${optLine}\n若你能依据上下文或长期记忆直接解答，请调用 \`send_to_worker\`（itemId="${item.id}"）回复让子会话继续执行；若需用户确认，请用不超过 140 字概括问题并给出推荐项。`;
  }

  #formatSettledNotice(
    item: BotDispatchItem,
    options?: { explicitReport?: boolean; cascade?: CascadeResult },
  ): string {
    const summaryLine = item.summary ? `\n结果摘要：${item.summary}` : "";
    const launchedSuffix =
      options?.cascade && options.cascade.launched.length > 0
        ? `\n系统已自动解锁并启动后置串联任务：${options.cascade.launched.map((x) => `「${x.title}」（${x.id}）`).join("、")}。无需重复派发，可等后置任务落定后再统一汇报。`
        : "";
    const cancelledSuffix =
      options?.cascade && options.cascade.cancelled.length > 0
        ? `\n受此影响，后置排队任务已自动熔断取消：${options.cascade.cancelled.map((x) => `「${x.title}」（${x.id}）`).join("、")}。`
        : "";

    if (options?.explicitReport) {
      const outcome = item.status === "completed" ? "已完成并显式交卷" : "报告无法继续（failed）";
      return `[Orbis Bot 子会话交卷] 任务「${item.title}」（${item.id}，目录 ${item.cwd}）${outcome}。${summaryLine}${launchedSuffix}${cancelledSuffix}\n如需核对细节可调用 \`read_session\`（sessionId="${item.id}"），若无待跑后置任务请用一两句简洁的话向用户汇报结论。`;
    }
    const outcome = item.status === "completed" ? "已结束当前回合（未显式调用 worker-done 交卷）" : "执行异常";
    const verifyHint =
      item.status === "completed"
        ? `请先调用 \`read_session\`（sessionId="${item.id}"）核对它是已完成还是停在反问上；确认完成后再向用户简要汇报（未完则调用 \`send_to_worker\` 继续推进）。`
        : `请先调用 \`read_session\`（sessionId="${item.id}"）查看报错原因并向用户简要说明。`;
    return `[Orbis Bot 子会话回执] 任务「${item.title}」（${item.id}，目录 ${item.cwd}）${outcome}。${summaryLine}${launchedSuffix}${cancelledSuffix}\n${verifyHint}`;
  }

  async observeRuntimeUpdate(update: {
    runtimeId: string;
    sessionId?: string | null;
    cwd?: string | null;
    agentKind?: AgentKind;
    status?: "idle" | "running" | "error";
    pendingPrompt?: string | null;
    lastAssistantSummary?: string | null;
    turnCompleted?: boolean;
  }): Promise<void> {
    if (update.runtimeId === this.runtimeId) {
      const ledger = await this.#loadLedger();
      if (update.status === "idle" && !update.pendingPrompt) {
        await this.#reconcileBotDiskAfterTurn(ledger);
        await this.#flushPendingNotices(ledger);
      }
      this.#notify(await this.read());
      return;
    }
    if (isBotRuntimeId(update.runtimeId)) return;

    const ledger = await this.#loadLedger();
    const item = ledger.items.find(
      (entry) =>
        entry.runtimeId === update.runtimeId ||
        (update.sessionId && entry.sessionId === update.sessionId) ||
        (!entry.runtimeId && update.cwd === entry.cwd),
    );
    if (!item) return;

    const internal = await this.#loadInternalState();
    const meta = internal.itemMeta[item.id];
    const delivery = this.#delivery(ledger, item.id);
    if (delivery) {
      if (item.runtimeId !== update.runtimeId || (update.sessionId && item.sessionId && update.sessionId !== item.sessionId)) return;
      if (delivery.pair) {
        const isPeer = item.id === delivery.pair.reviewerId;
        const active = Boolean(delivery.pair.waiting) === isPeer;
        const owner = ledger.items.find(i => i.id === delivery.pair!.id);
        if (!owner || delivery.phase === "blocked" || delivery.phase === "stopped") return;
        if (!active) {
          if (update.status === "running" || update.pendingPrompt || update.status === "error") {
            this.#pauseDelivery(owner, delivery, "非当前写审会话发生变化，请核实");
            await this.#checkpoint(ledger);
          }
          return;
        }
        if (isPeer && delivery.phase === "submitted" && update.status === "idle") {
          await this.#startDelivery(ledger, owner, delivery);
          return;
        }
      }
      if (delivery.phase === "blocked" || delivery.phase === "stopped") return;
      if (delivery.phase !== "working") {
        if (update.pendingPrompt || update.status === "error" || (update.status === "running" && delivery.phase !== "submitted")) {
          this.#pauseDelivery(item, delivery, "交卷后会话状态变化，请核实");
          await this.#checkpoint(ledger);
        } else if (delivery.phase === "submitted" && update.status === "idle") {
          await this.#startDelivery(ledger, item, delivery);
        }
        return;
      }
      if (!update.pendingPrompt && (update.status === "idle" || update.status === "error")) {
        if (update.status === "idle" && this.#callbacks?.runtimeStatus(item.runtimeId, item.sessionId) === "running") return;
        if (update.status === "idle" && meta?.activeQuestion) {
          await this.#answerDetail(ledger, internal, item, delivery);
          return;
        }
        if (update.status === "error" || (update.turnCompleted && !meta?.activeQuestion && !item.pendingAction)) {
          this.#pauseDelivery(item, delivery, "未收到有效交卷，请确认工人提交后再核验");
          await this.#checkpoint(ledger);
        }
        return;
      }
      if (meta?.activeQuestion) return;
    }
    const prevStatus = item.status;
    const prevPrompt = item.pendingPrompt;
    let changed = false;
    let internalChanged = false;

    if (item.runtimeId !== update.runtimeId) {
      item.runtimeId = update.runtimeId;
      changed = true;
    }

    if (update.status === "running" && !update.pendingPrompt) {
      if (meta?.awaitingTurnStart) {
        delete meta.awaitingTurnStart;
        internalChanged = true;
      }
      if (meta?.activeQuestion || meta?.reportedOutcome || meta?.autoReleaseAt) {
        delete meta.activeQuestion;
        delete meta.reportedOutcome;
        delete meta.autoReleaseAt;
        this.#cancelAutoRelease(item.id);
        internalChanged = true;
      }
      if (item.pendingPrompt !== null || item.pendingAction != null) {
        item.pendingPrompt = null;
        item.pendingAction = null;
        changed = true;
      }
      if (item.status !== "running") {
        item.status = "running";
        changed = true;
      }
    } else if (meta?.activeQuestion && !update.pendingPrompt && update.status === "idle") {
      // Preserve `needs_you` question state right after `worker-ask`.
    } else if (meta?.reportedOutcome && !update.pendingPrompt && update.status === "idle") {
      if (meta.awaitingTurnStart) {
        delete meta.awaitingTurnStart;
        internalChanged = true;
      }
      if (
        item.origin !== "watched" &&
        !meta.keepOpen &&
        this.#autoReleaseMs > 0 &&
        item.runtimeId &&
        !this.#autoReleaseTimers.has(item.id)
      ) {
        meta.autoReleaseAt = Date.now() + this.#autoReleaseMs;
        internalChanged = true;
        this.#scheduleAutoRelease(item.id, this.#autoReleaseMs);
      }
    } else {
      if (update.pendingPrompt !== undefined) {
        const nextPrompt = update.pendingPrompt ? update.pendingPrompt.slice(0, 512) : null;
        if (nextPrompt && meta?.awaitingTurnStart) {
          delete meta.awaitingTurnStart;
          internalChanged = true;
        }
        if (nextPrompt && item.status !== "needs_you") {
          item.status = "needs_you";
          changed = true;
        }
        if (item.pendingPrompt !== nextPrompt) {
          item.pendingPrompt = nextPrompt;
          item.pendingAction = nextPrompt
            ? {
                requestId: `act-${randomBytes(4).toString("hex")}`,
                kind: "approval",
                title: item.title,
                prompt: nextPrompt,
                options: [
                  { id: "approve_once", label: "批准一次", tone: "primary" },
                  { id: "reject", label: "驳回", tone: "danger" },
                ],
                createdAt: Date.now(),
              }
            : null;
          changed = true;
        }
      }
      if (!item.pendingPrompt && update.status) {
        if (update.status === "running") {
          if (meta?.awaitingTurnStart) {
            delete meta.awaitingTurnStart;
            internalChanged = true;
          }
          if (item.status !== "running") {
            item.status = "running";
            item.pendingAction = null;
            changed = true;
          }
        } else if (update.status === "error" && item.status !== "failed") {
          if (meta?.awaitingTurnStart) {
            delete meta.awaitingTurnStart;
            internalChanged = true;
          }
          item.status = "failed";
          item.pendingAction = null;
          changed = true;
        } else if (update.status === "idle" && (prevStatus === "running" || prevStatus === "needs_you")) {
          const isPreTurnStartupIdle =
            Boolean(meta?.awaitingTurnStart) &&
            prevStatus === "running" &&
            !update.turnCompleted &&
            !update.lastAssistantSummary &&
            Date.now() - item.createdAt < 20_000;
          if (!isPreTurnStartupIdle) {
            if (meta?.awaitingTurnStart) {
              delete meta.awaitingTurnStart;
              internalChanged = true;
            }
            item.status = "completed";
            item.pendingAction = null;
            changed = true;
          }
        }
      }
      if (
        !meta?.reportedOutcome &&
        update.lastAssistantSummary &&
        update.lastAssistantSummary.slice(0, 1024) !== item.summary
      ) {
        item.summary = update.lastAssistantSummary.slice(0, 1024);
        changed = true;
      }
    }

    if (internalChanged) {
      await this.#saveInternalState(internal);
    }
    if (!changed) return;

    item.updatedAt = Date.now();
    ledger.revision += 1;
    await this.#saveLedger(ledger);

    if (delivery) { this.#notify(await this.read()); return; }
    if (item.status === "needs_you" && item.pendingPrompt && item.pendingPrompt !== prevPrompt) {
      this.#notify(await this.read());
      await this.#enqueueNotice(ledger, {
        itemId: item.id,
        kind: "approval",
        text: this.#formatApprovalNotice(ledger, item),
        createdAt: item.updatedAt,
      });
      return;
    }
    if (prevStatus === "needs_you" && item.status === "running" && !item.pendingPrompt) {
      this.#notify(await this.read());
      await this.#clearPendingNotice(item.id, "approval");
      return;
    }
    if ((item.status === "completed" || item.status === "failed") && prevStatus !== item.status) {
      await appendJournalEntry(this.#homeDir, item).catch(() => false);
      const inferredVerdict = parseCollabVerdictFromText(item.summary);
      await this.#syncCollabOnItemSettled(ledger, internal, item, inferredVerdict);
      const cascade = await this.#advanceDependentDispatches(ledger);
      this.#notify(await this.read());
      await this.#enqueueNotice(ledger, {
        itemId: item.id,
        kind: "settled",
        text: this.#formatSettledNotice(item, { explicitReport: false, cascade }),
        createdAt: item.updatedAt,
      });
      return;
    }
    this.#notify(await this.read());
  }

  /**
   * Loopback `/v1/bot/rpc` handler strictly scoped to isolated worker callbacks (`worker-ask`, `worker-done`).
   * All foreman actions run in-process via typed Pi Core tools.
   */
  async handleLoopbackRpc(body: unknown): Promise<{ ok: boolean; text?: string; error?: string; data?: unknown }> {
    const req =
      body && typeof body === "object"
        ? (body as { action?: unknown; flags?: Record<string, string>; rest?: string[] })
        : {};
    const action = typeof req.action === "string" ? req.action : "";
    const flags = req.flags && typeof req.flags === "object" ? req.flags : {};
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
      const d = this.#delivery(ledger, item.id);
      const isPeer = d?.pair?.reviewerId === item.id;
      if (d && (isPeer !== Boolean(d.pair?.waiting) || !meta?.workerToken || flags.token !== meta.workerToken || d.phase !== "working" || item.pendingAction)) {
        return { ok: false, error: "Invalid or stale delivery callback" };
      }
      if (flags.token && meta?.workerToken && flags.token !== meta.workerToken) {
        return { ok: false, error: "Invalid worker token" };
      }
      const options = flags.options
        ? flags.options
            .split("|")
            .map((s) => s.trim())
            .filter(Boolean)
            .slice(0, 6)
        : [];
      this.#cancelAutoRelease(item.id);
      internal.itemMeta[item.id] = {
        workerToken: meta?.workerToken ?? randomBytes(6).toString("hex"),
        ...(meta?.taskPrompt ? { taskPrompt: meta.taskPrompt } : {}),
        ...(meta?.keepOpen ? { keepOpen: true } : {}),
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
      item.updatedAt = askNow;
      ledger.revision += 1;
      await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
      this.#notify(await this.read());
      if (!d) await this.#enqueueNotice(ledger, {
        itemId: item.id,
        kind: "approval",
        text: this.#formatWorkerAskNotice(item, question, options),
        createdAt: item.updatedAt,
      });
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
      const d = this.#delivery(ledger, item.id);
      const isPeer = d?.pair?.reviewerId === item.id;
      if (d && (isPeer !== Boolean(d.pair?.waiting) || !meta?.workerToken || flags.token !== meta.workerToken || d.phase !== "working" || item.pendingAction)) {
        return { ok: false, error: "Invalid or stale delivery callback" };
      }
      if (flags.token && meta?.workerToken && flags.token !== meta.workerToken) {
        return { ok: false, error: "Invalid worker token" };
      }
      if (d) {
        if (flags.outcome !== "succeeded" && flags.outcome !== "failed") return { ok: false, error: "Missing outcome" };
        if (flags.outcome === "failed") {
          this.#pauseDelivery(item, d, "工人报告失败，待处理");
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
              d.pair.review = { head, verdict: flags.verdict, summary: summary.slice(0, 512).replaceAll(meta!.workerToken, "[redacted]") };
              reviewer.verdict = flags.verdict;
              reviewer.summary = d.pair.review.summary;
              reviewer.activitySummary = "已交审查意见 · 等待总管核验";
            } else {
              d.submitted = head;
              if (head === d.start && meta) d.report = summary.slice(0, 2000).replaceAll(meta.workerToken, "[redacted]");
            }
          } catch { if (d.phase === "submitted") this.#pauseDelivery(item, d, "无法核对授权、交卷提交或审查结论"); }
        }
        await this.#checkpoint(ledger);
        if (d.phase === "submitted") await this.#startDelivery(ledger, ledger.items.find(i => i.id === d.pair?.id) ?? item, d);
        return { ok: true, text: `收到交卷 [${item.id}]；仅 Host 独立核验后可结项。` };
      }
      const outcome: "succeeded" | "failed" = flags.outcome === "failed" ? "failed" : "succeeded";
      const now = Date.now();
      item.status = outcome === "failed" ? "failed" : "completed";
      item.pendingPrompt = null;
      item.pendingAction = null;
      item.summary = summary.slice(0, 1024);
      item.updatedAt = now;

      const keepOpen = meta?.keepOpen === true;
      const autoReleaseAt =
        !keepOpen && this.#autoReleaseMs > 0 && item.runtimeId ? now + this.#autoReleaseMs : undefined;
      internal.itemMeta[item.id] = {
        workerToken: meta?.workerToken ?? randomBytes(6).toString("hex"),
        ...(meta?.taskPrompt ? { taskPrompt: meta.taskPrompt } : {}),
        ...(keepOpen ? { keepOpen: true } : {}),
        reportedOutcome: outcome,
        ...(autoReleaseAt !== undefined ? { autoReleaseAt } : {}),
      };
      if (autoReleaseAt !== undefined) {
        this.#scheduleAutoRelease(item.id, this.#autoReleaseMs);
      }

      ledger.revision += 1;
      await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
      await appendJournalEntry(this.#homeDir, item).catch(() => false);
      const verdict: BotCollabVerdict | null =
        flags.verdict === "approve" || flags.verdict === "request_changes"
          ? flags.verdict
          : parseCollabVerdictFromText(summary);
      await this.#syncCollabOnItemSettled(ledger, internal, item, verdict);
      const cascade = await this.#advanceDependentDispatches(ledger);
      this.#notify(await this.read());
      await this.#enqueueNotice(ledger, {
        itemId: item.id,
        kind: "settled",
        text: this.#formatSettledNotice(item, { explicitReport: true, cascade }),
        createdAt: now,
      });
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
    if (ledger.items.length + this.#launchSlots >= MAX_ITEMS && (this.#launchSlots || Object.keys(ledger.deliveries).length)) {
      return { status: "error", message: "工作台已满，请先处理在途任务", snapshot: await this.read() };
    }
    ledger.items = [watchedItem, ...ledger.items].slice(0, MAX_ITEMS);
    ledger.revision += 1;
    await this.#saveLedger(ledger);
    const snap = await this.read();
    this.#notify(snap);
    return { status: "applied", message: "已加入工作台跟踪", snapshot: snap };
  }

  /** host.bot.v2: 0-Token idempotent response from Decision Dock directly to target worker/watched session. */
  async respondPendingAction(input: {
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
    if (item.status !== "needs_you" || (pending && pending.requestId !== input.actionRequestId)) {
      return { status: "already_resolved", message: "已在电脑端处理", snapshot: await this.read() };
    }

    const delivery = this.#delivery(ledger, item.id);
    if (delivery?.phase === "blocked") {
      if (!pending || !pending.requestId.startsWith("delivery-")) return { status: "error", snapshot: await this.read() };
      if (input.decision === "reject" || (input.decision === "select" && input.optionId === "reject")) {
        return this.handleControl({ action: "stop_worker", itemId: item.id });
      }
      if (input.decision !== "approve_once" && !(input.decision === "select" && input.optionId === "approve_once")) {
        return { status: "error", snapshot: await this.read() };
      }
      if (delivery.withdrawn || delivery.epoch !== ledger.decisionEpoch) return { status: "error", message: "旧授权无效，请重新派单", snapshot: await this.read() };
      const confirmation = delivery.confirmation;
      delete delivery.confirmation;
      delivery.phase = "submitted";
      item.pendingAction = null;
      item.pendingPrompt = null;
      item.status = "running";
      await this.#startDelivery(ledger, ledger.items.find(i => i.id === delivery.pair?.id) ?? item, delivery, confirmation, true);
      return { status: "applied", snapshot: await this.read() };
    }
    const cb = this.#callbacks;
    let handledViaApprovalApi = false;
    if (
      item.runtimeId &&
      cb?.listApprovals &&
      cb?.respondApproval &&
      (input.decision === "approve_once" || input.decision === "approve_session" || input.decision === "reject")
    ) {
      const approvals = await cb
        .listApprovals({ runtimeId: item.runtimeId, sessionId: item.sessionId })
        .catch(() => [] as readonly BotPendingApproval[]);
      const targetApproval = approvals[0];
      if (targetApproval) {
        const res = await cb
          .respondApproval({
            runtimeId: item.runtimeId,
            requestId: targetApproval.requestId,
            extensionId: targetApproval.extensionId,
            decision: input.decision === "reject" ? "deny" : "approve",
            reason: input.note?.trim() || (input.decision === "reject" ? "已驳回" : "已批准"),
          })
          .catch(() => ({ ok: false }));
        handledViaApprovalApi = res.ok;
      }
    }
    if (!handledViaApprovalApi && item.runtimeId && item.sessionId) {
      const replyText =
        input.decision === "reject"
          ? `已驳回当前请求${input.note ? `：${input.note}` : ""}`
          : input.decision === "select"
            ? (input.optionId ?? input.note ?? "继续")
            : "已批准，请继续执行。";
      await cb?.sendPrompt({
        runtimeId: item.runtimeId,
        agentKind: item.agentKind,
        sessionId: item.sessionId,
        text: replyText,
      });
    }

    const meta = internal.itemMeta[item.id];
    if (meta?.activeQuestion) {
      delete meta.activeQuestion;
      await this.#saveInternalState(internal);
    }
    item.status = "running";
    item.pendingPrompt = null;
    item.pendingAction = null;
    item.activitySummary = input.decision === "reject" ? "已驳回等待调整" : "已批准继续执行";
    item.updatedAt = Date.now();
    await this.#clearPendingNotice(item.id, "approval");
    ledger.revision += 1;
    await this.#saveLedger(ledger);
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
      const managed = ledger.deliveries[record.group.groupId];
      if (managed?.pair) {
        if (input.action === "cleanup_collab_group" && managed.phase === "stopped" && record.group.status === "cancelled" && !input.force) {
          const retired = ledger.items.filter(i => i.pipelineGroupId === record.group.groupId);
          this.#retireDispatchedItems(internal, retired);
          for (const member of retired) delete internal.itemMeta[member.id];
          ledger.items = ledger.items.filter(i => !retired.includes(i));
          delete ledger.deliveries[record.group.groupId];
          groups.splice(gIdx, 1);
          await this.#saveInternalState(internal);
          await this.#checkpoint(ledger);
          return { status: "applied", message: "已移出停止的写审组，保留工作树", snapshot: await this.read() };
        }
        if (input.action !== "stop_collab_group") return { status: "error", message: "托管写审组不能跳过、改派、强制批准或清理", snapshot: await this.read() };
        managed.phase = "stopped";
        await this.#saveLedger(ledger);
      }
      try {
        if (input.action === "start_collab_group") {
          startCollabGroup(record, now);
          await this.#launchReadyCollabNodes(ledger, internal, record);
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
          const cancelled = cancelCollabGroup(record, now);
          const stoppedNodes = managed ? record.group.nodes : cancelled;
          for (const node of stoppedNodes) {
            const linked = node.itemId ? ledger.items.find((i) => i.id === node.itemId) : undefined;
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
            if (linked && (managed || linked.status === "running" || linked.status === "needs_you")) {
              linked.status = "failed";
              linked.summary = "协作组已停止并取消";
              linked.pendingAction = null;
              linked.pendingPrompt = null;
              linked.updatedAt = now;
            }
          }
          ledger.revision += 1;
          await this.#saveLedger(ledger);
          if (managed) await this.#advanceDependentDispatches(ledger);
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
          ledger.revision += 1;
          await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
          const snap = await this.read();
          this.#notify(snap);
          return { status: "applied", message: "已跳过该节点并推进后续工序", snapshot: snap };
        }

        if (input.action === "approve_review_override") {
          overrideReviewApproval(record, input.nodeId ?? now, now);
          await this.#launchReadyCollabNodes(ledger, internal, record);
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
            summary: cleanedAny ? "协作组已清理临时工作树" : "协作组已验收结项",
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
      if (item.origin === "watched") {
        return { status: "error", message: "外部旁路会话不支持原地升级协作组", snapshot: await this.read() };
      }
      if ((ledger.collabGroups?.length ?? 0) >= 16 && ledger.collabGroups?.some(r => ledger.deliveries[r.group.groupId])) {
        return { status: "error", message: "协作组已满，不能覆盖在途写审组", snapshot: await this.read() };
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
      if (item.runtimeId) {
        await this.#callbacks
          ?.closeRuntime?.({
            runtimeId: item.runtimeId,
            agentKind: item.agentKind,
            sessionId: item.sessionId,
          })
          .catch(() => undefined);
      }
      item.status = "failed";
      item.summary = input.action === "stop_worker" ? "已手动停止" : "已取消后置排队工序";
      item.pendingAction = null;
      item.pendingPrompt = null;
      item.updatedAt = now;
      ledger.revision += 1;
      await this.#saveLedger(ledger);
      if (delivery) await this.#advanceDependentDispatches(ledger);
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
          ? "已清理临时工作树"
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
    if ((ledger.collabGroups?.length ?? 0) >= 16 && ledger.collabGroups?.some(r => ledger.deliveries[r.group.groupId])) throw new BotError("协作组已满，不能覆盖在途写审组");
    const now = Date.now();
    const groupId = input.groupId?.trim() || `cg-${randomBytes(4).toString("hex")}`;
    if (ledger.collabGroups?.some(r => r.group.groupId === groupId) || ledger.items.some(i => i.id === groupId) ||
        ledger.settledRecords?.some(r => r.id === groupId)) throw new BotError("重复的协作编号");
    const record = createCollabGroup({ ...input, repoPath: resolvedRepo.repoPath, groupId, now });
    const owner = this.#ownerTurn.getStore();
    if (ledger.decisionMode !== "manual" && !input.draft) {
      const writer = record.group.nodes.find(n => n.role === "implementer");
      const reviewer = record.group.nodes.find(n => n.role === "reviewer");
      if (!owner?.text.trim() || owner.text.length > 16_384 || owner.epoch !== ledger.decisionEpoch ||
          record.group.nodes.length !== 2 || !writer || writer.readOnly || !reviewer?.readOnly ||
          reviewer.dependsOn.length !== 1 || reviewer.dependsOn[0] !== writer.nodeId || reviewer.joinMode === "pick_one" || input.mode === "race" ||
          reviewOnly(owner.text) || input.nodes.some(n => n.prompt.length > 4096) || (ledger.collabGroups?.length ?? 0) >= 16) {
        throw new BotError("托管写审限本轮用户明确派单、一名实现者和依赖他的只读审查者。其他拓扑请用草案，调研请用单任务。");
      }
      reviewer.workspaceFrom = writer.nodeId;
      record.group.maxRounds = Math.min(3, reviewer.reworkTarget?.maxRounds ?? input.maxRounds ?? 3);
      const task = [input.initialContract, record.nodeMeta[writer.nodeId]!.prompt].filter(Boolean).join("\n");
      if (task.length > 4096 || reviewOnly(task)) throw new BotError("写审任务范围不明确");
      const item = await this.#launchWorkerItem(ledger, internal, { id: groupId, title: writer.title, prompt: task,
        grant: { epoch: owner.epoch, requirement: owner.text, mode: ledger.decisionMode },
        repoPath: record.group.repoPath, agentKind: writer.agentKind, branch: null, inheritCwd: null, worktreeRoot: null,
        keepOpen: true, noEnvelope: false });
      ledger.deliveries[groupId]!.pair = { id: groupId };
      writer.itemId = item.pipelineGroupId = groupId;
      writer.cwd = item.cwd;
      writer.branch = item.branch;
      writer.status = "running";
      writer.activitySummary = "在隔离工作树中实现";
      refreshEdgeActivity(record.group);
      ledger.collabGroups = [...(ledger.collabGroups ?? []), record];
      await this.#saveInternalState(internal);
      await this.#checkpoint(ledger);
      return { group: record.group, launchedNodeIds: [writer.nodeId], snapshot: await this.read() };
    }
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
    if (ledger.deliveries[groupId]) throw new BotError("托管写审组不允许改派");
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
    if (ledger.deliveries[groupId]) throw new BotError("托管写审仅接受认证回执");
    const transition = applyNodeOutcome(record, nodeId, outcome);
    const launchedNodeIds = await this.#launchReadyCollabNodes(ledger, internal, record);
    ledger.revision += 1;
    await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
    const snapshot = await this.read();
    this.#notify(snapshot);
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
    if (!item.pipelineGroupId || this.#delivery(ledger, item.id)) return;
    const record = (ledger.collabGroups ?? []).find((r) => r.group.groupId === item.pipelineGroupId);
    if (!record) return;
    const node = record.group.nodes.find((n) => n.itemId === item.id);
    if (!node || (node.status !== "running" && node.status !== "needs_you")) return;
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

async function runShellPrecheck(command: string, cwd: string): Promise<{ ok: boolean; code: number; output: string }> {
  try {
    const res = await execAsync(command, {
      cwd,
      timeout: 15_000,
      maxBuffer: 64 * 1024,
      windowsHide: true,
      ...(process.platform === "win32" ? {} : { shell: "/bin/sh" }),
      env: { ...process.env, CI: "1", GIT_TERMINAL_PROMPT: "0" },
    });
    const combined = `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim().slice(-500);
    return { ok: true, code: 0, output: combined };
  } catch (err) {
    const e = err as { code?: unknown; stdout?: string; stderr?: string; message?: string };
    const code = typeof e.code === "number" ? e.code : 1;
    const combined = `${e.stdout ?? ""}\n${e.stderr ?? ""}`.trim().slice(-500);
    return { ok: false, code, output: combined };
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

function parseCollabVerdictFromText(text: string | null | undefined): BotCollabVerdict | null {
  if (!text) return null;
  const match = /\bverdict\s*[:=]\s*(approve|request_changes)\b/i.exec(text);
  if (!match) return null;
  const norm = match[1]!.toLowerCase();
  return norm === "request_changes" ? "request_changes" : "approve";
}

async function writeAtomicFile(path: string, content: string, mode: number): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, content, { mode });
  await rename(tmp, path);
}
