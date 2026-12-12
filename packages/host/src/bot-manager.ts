import { exec, execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { constants, realpathSync } from "node:fs";
import { access, chmod, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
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

/** Native creation succeeded, but startup failed and closing the new attachment
 * could not be confirmed. Account for its identity without issuing a task. */
export class BotWorkerStartupError extends BotError {
  constructor(readonly sessionId: string, readonly runtimeId: string | null, cause: unknown) {
    super("工人启动失败，未确认新会话已关闭", { cause });
  }
}

type PersistedBotLedger = {
  version: 2;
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

type PendingBotNotice = {
  itemId: string;
  kind: "approval" | "settled" | "wait";
  text: string;
  createdAt: number;
};

type PersistedItemMeta = {
  workerToken: string;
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
  listCatalogSessions?: () => Promise<readonly BotHistorySessionRecord[]>;
  listKnownDirectories?: () => Promise<readonly string[]>;
  activateSession: (params: {
    target:
      | { type: "new"; agentKind: AgentKind; cwd: string }
      | { type: "resume"; agentKind: AgentKind; sessionId: string };
    purpose?: "worker" | "user";
    /** Synchronous authorization check immediately before native creation. */
    requireCurrent?: () => void;
    prompt?: string;
    configuration?: SessionConfigurationValues;
  }) => Promise<{ agentKind: AgentKind; sessionId: string | null; runtimeId: string }>;
  sendPrompt: (params: {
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
    decision: "approve" | "deny";
    reason: string;
  }) => Promise<{ ok: boolean; error?: string; chosenLabel?: string }>;
  runtimeStatus: (runtimeId: string | null, sessionId: string | null) => BotStatus;
  ensureForemanOnline?: (botId: string) => Promise<{ runtimeId: string; sessionId: string } | null>;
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
  #flushingNotices = false;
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

  recordOwnerPrompt(text: string): void {
    this.#lastOwnerPrompt = text;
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
    const [ledger, internal] = await Promise.all([this.#loadLedgerWithWatches(), this.#loadInternalState()]);
    if (ledger.enabled) {
      await this.ensureHome();
    }
    this.#restoreTimers(ledger, internal);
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
    const res = await this.#coreEngine.prompt(prompt);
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
    const json = JSON.stringify({ ...next, items }, null, 2);
    await writeAtomicFile(this.#ledgerPath, `${json}\n`, 0o600);
    Object.assign(ledger, changes, { revision });
    ledger.items = editItems(ledger.items).filter(i => !removed.has(i));
    this.#pendingWatches = pending;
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
    await writeAtomicFile(this.#internalStatePath, `${JSON.stringify(state, null, 2)}\n`, 0o600);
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

      readSession: async ({ sessionId, maxMessages, maxBytes }) => {
        const ledger = await this.#loadLedger();
        const cb = this.#callbacks;
        const limit = Math.max(1, Math.min(50, maxMessages ?? 20));
        const matchedItem = ledger.items.find(
          (i) => i.id === sessionId || i.runtimeId === sessionId || i.sessionId === sessionId,
        );
        const liveSessions = cb ? await cb.listSessions().catch(() => []) : [];
        const matchedLive = liveSessions.find(
          (s) => s.runtimeId === (matchedItem?.runtimeId ?? sessionId) || s.sessionId === (matchedItem?.sessionId ?? sessionId),
        );
        if ((matchedItem && !this.#canManageItem(ledger, matchedItem)) ||
            (matchedLive && !this.#isPathWithinProjectScope(matchedLive.cwd, ledger))) {
          return { error: "会话不在当前项目 Bot 的管辖范围内" };
        }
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
        return {
          allowApprovalDelegation: ledger.allowApprovalDelegation,
          workbenchActions,
          hostApprovals,
        };
      },

      resolveApproval: async ({ itemId, actionRequestId, decision, optionId, note }) => {
        const ledger = await this.#loadLedger();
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

  async #workbenchApprovals(ledger: PersistedBotLedger): Promise<readonly BotPendingApproval[]> {
    const approvals = await this.#callbacks?.listApprovals?.({}) ?? [];
    return approvals.filter(a => !isBotRuntimeId(a.runtimeId) && (!ledger.projectDirs?.length ||
      ledger.items.some(i => i.runtimeId === a.runtimeId && this.#canManageItem(ledger, i))));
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
    await this.#ledgerTail;
    this.#requireProjectScope(ledger, repoPath);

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
      inheritCwd,
      agentKind,
      keepOpen: false,
      noEnvelope: false,
      prompt: promptWithFiles,
      upstreamSummaries,
    });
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
    if (!item || !(await this.#canContactItem(ledger, item))) {
      return { ok: false, error: `未找到可管理的工作台任务: ${args.itemId}` };
    }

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
    if (!item || item.origin === "watched" || !item.runtimeId || !meta || meta.keepOpen || !meta.reportedOutcome) {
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
    // Finish all asynchronous probes before deriving item counts, watched flags
    // and scope so a commit mid-read cannot mix two revisions in one snapshot.
    const knownDirectories = cb
      ? await this.#discoverAllHostDirectories(ledger).catch(() => [...(ledger.projectDirs ?? [])])
      : [...(ledger.projectDirs ?? [])];
    const liveSessions = cb ? await cb.listSessions().catch(() => [] as readonly BotSessionSummary[]) : [];
    // Preserve the offline display of in-scope history without making an
    // unverified watch available to controls, notices or runtime updates.
    const items = !cb && this.#pendingWatches.size
      ? this.#withWatches(ledger.items).filter(i => i.origin !== "watched" || this.#isPathWithinProjectScope(i.cwd, ledger))
      : ledger.items;
    const runningCount = items.filter((i) => i.status === "running").length;
    const itemNeedsYouIds = new Set(items.filter((i) => i.status === "needs_you").map((i) => i.id));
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
    for (const item of items) {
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
      items: items.slice(0, MAX_ITEMS).map((i) => ({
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
    options?: { actor?: "owner" | "bot" },
  ): Promise<{ status: HostBotResultStatus; message?: string; snapshot: HostBotSnapshot }> {
    if (options?.actor === "bot" && (patch.projectDirs !== undefined || patch.worktreeRoot !== undefined)) {
      return { status: "error", message: "只有用户可以修改 Bot 目录范围", snapshot: await this.read() };
    }
    const result = await this.#queueLedgerWrite(() => this.#applyConfiguration(patch));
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
  ): Promise<{ status: HostBotResultStatus; message?: string }> {
    const ledger = await this.#loadLedger();
    if (patch.expectedRevision !== undefined && patch.expectedRevision !== ledger.revision) {
      return { status: "conflict", message: "Bot 配置已在其他端更新" };
    }
    const currentFiles = await this.ensureHome();
    const internal = await this.#loadInternalState();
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
    let changed = false;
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
    if (patch.modelId !== undefined) {
      const normalizedModel =
        patch.modelId && patch.modelId.trim() ? patch.modelId.trim().slice(0, 160) : null;
      if (normalizedModel !== (ledger.modelId ?? null)) {
        changes.modelId = normalizedModel;
        await this.#coreEngine.probeModel(normalizedModel).catch(() => null);
        changed = true;
      }
    }
    if (patch.thinkingLevel !== undefined && patch.thinkingLevel !== ledger.thinkingLevel) {
      changes.thinkingLevel = patch.thinkingLevel;
      await this.#coreEngine.setThinkingLevel(patch.thinkingLevel);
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
      await writeAtomicFile(this.#soulPath, patch.soul, 0o600);
      changed = true;
    }
    if (patch.memory !== undefined && patch.memory !== currentFiles.memory) {
      internal.forgotten = recordForgottenDiff(currentFiles.memory, patch.memory, internal.forgotten);
      internalChanged = true;
      await writeAtomicFile(this.#memoryPath, patch.memory, 0o600);
      changed = true;
    }

    if (!changed && !nextDirs) return { status: "unchanged" };
    if (nextDirs) changes.projectDirs = nextDirs;
    if (internalChanged) await this.#saveInternalState(internal);
    // Metadata events can lag a scope edit. Stage the current identity/location
    // and removals together, so a failed rename changes neither in memory.
    const watches = ledger.items.filter(i => i.origin === "watched");
    if (nextDirs && watches.length && this.#callbacks) {
      const sessions = await this.#callbacks.listSessions();
      const updates = new Map(watches.map(i => [i, this.#currentWatch(i, sessions)]));
      await this.#commitLedger(ledger, changes, items => items.flatMap(i => updates.has(i) ? updates.get(i) ?? [] : i));
    } else {
      await this.#commitLedger(ledger, changes);
    }
    return { status: "applied" };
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
      const shouldRemove = input.clearCompleted
        ? item.status === "completed" || item.status === "failed"
        : Boolean(input.itemId && item.id === input.itemId);
      if (shouldRemove) {
        removedIds.add(item.id);
        this.#retireDispatchedItems(internal, [item]);
        this.#cancelAutoRelease(item.id);
        delete internal.itemMeta[item.id];
        if (item.status === "completed" || item.status === "failed") {
          await appendJournalEntry(this.#homeDir, item).catch(() => false);
        }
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
    // Journal I/O may have overlapped a watch or scope commit. Remove by identity
    // from the current list instead of restoring a pre-await copy.
    ledger.items = ledger.items.filter(item => !removedIds.has(item.id));
    if (!removedIds.size) {
      return { status: "unchanged", snapshot: await this.read() };
    }
    internal.pendingNotices = internal.pendingNotices.filter((n) => !removedIds.has(n.itemId));
    await this.#saveInternalState(internal);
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
      await this.#saveLedger(ledger);
    }

    const rawPrompt = input.prompt?.trim() ? input.prompt.trim() : undefined;
    const cb = this.#callbacks;
    if (cb?.ensureForemanOnline) {
      await cb.ensureForemanOnline(this.#botId);
      if (rawPrompt) {
        this.recordOwnerPrompt(rawPrompt);
        await cb.submitForemanPrompt?.(this.#botId, rawPrompt);
      } else if (this.#foremanStatus(ledger) === "idle") {
        await this.#flushPendingNotices(ledger);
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
      inheritCwd: string | null;
      agentKind: AgentKind;
      configuration?: SessionConfigurationValues;
      keepOpen: boolean;
      noEnvelope: boolean;
      prompt: string;
      collaboration?: { groupId: string; node: BotCollabNode; activity: string };
      upstreamSummaries?: readonly { id: string; title: string; summary: string | null }[];
    },
  ): Promise<BotDispatchItem> {
    const cb = this.#callbacks;
    if (!cb) throw new BotError("Service unavailable");
    await this.ensureHome();

    // Deferred dependencies and collaboration retries can outlive their initial
    // scope check. Do not hold the ledger queue across re-entrant Host callbacks.
    await this.#ledgerTail;
    this.#requireProjectScope(ledger, spec.repoPath, spec.inheritCwd);
    const initialRoot = ledger.worktreeRoot;
    let checkedWorktree = false;
    let targetCwd = spec.inheritCwd ?? spec.repoPath;
    if (!spec.inheritCwd && spec.branch) {
      const wtRoot = ledger.worktreeRoot || join(dirname(spec.repoPath), "worktrees");
      targetCwd = await ensureGitWorktree(spec.repoPath, wtRoot, spec.branch);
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

    const requireCurrent = () => {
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
    const activated = await cb.activateSession({
      target: { type: "new", agentKind: spec.agentKind, cwd: targetCwd },
      purpose: "worker",
      requireCurrent,
      ...(spec.configuration ? { configuration: spec.configuration } : {}),
    }).catch(async error => {
      if (error instanceof BotWorkerStartupError) {
        const now = Date.now();
        const failed: BotDispatchItem = {
          id: spec.id, title: spec.title, repoPath: spec.repoPath, cwd: targetCwd,
          branch: null, agentKind: spec.agentKind, sessionId: error.sessionId, runtimeId: error.runtimeId,
          status: "failed", summary: error.message, pendingPrompt: null, createdAt: now, updatedAt: now,
        };
        await this.#queueLedgerWrite(() => this.#commitLedger(ledger, {}, items => [failed, ...items].slice(0, MAX_ITEMS)));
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
      branch: spec.branch, agentKind, sessionId, runtimeId, status: "running",
      summary: null, pendingPrompt: null, createdAt: now, updatedAt: now,
      ...(collab ? { pipelineGroupId: collab.groupId, round: collab.node.round } : {}),
    };
    let registered = false;
    try {
      const { delivery } = await this.#queueLedgerWrite(async () => {
        requireCurrent();
        if (ledger.items.some(i => i.id === item.id)) throw new BotError("任务已登记");
        const dropped = ledger.items.slice(MAX_ITEMS - 1);
        internal.itemMeta[item.id] = {
          workerToken, taskPrompt: spec.prompt.slice(0, 4096),
          ...(spec.keepOpen ? { keepOpen: true } : {}),
          ...(spec.prompt.trim() ? { awaitingTurnStart: true } : {}),
        };
        // Do not replay a dependent dispatch after a successful handoff/reload.
        internal.queuedDispatches = internal.queuedDispatches.filter(q => q.id !== item.id);
        try {
          await this.#saveInternalState(internal);
          if (collab) Object.assign(collab.node, { status: "running", itemId: item.id, cwd: item.cwd,
            branch: item.branch, activitySummary: collab.activity, updatedAt: now });
          await this.#commitLedger(ledger, {}, items => [item, ...items].slice(0, MAX_ITEMS));
          registered = true;
        } catch (err) {
          if (collab) Object.assign(collab.node, originalNode);
          delete internal.itemMeta[item.id];
          await this.#saveInternalState(internal);
          throw err;
        }
        if (dropped.length) {
          this.#retireDispatchedItems(internal, dropped);
          for (const old of dropped) {
            this.#cancelAutoRelease(old.id);
            delete internal.itemMeta[old.id];
          }
          await this.#saveInternalState(internal);
        }
        requireCurrent();
        if (!this.#canManageItem(ledger, item)) throw new BotError("工人目录不在管辖范围内");
        // The Host validates identity/cwd and hands off synchronously. Return the
        // promise boxed: never hold the ledger queue waiting on a Host callback.
        return { delivery: cb.sendPrompt({ runtimeId, agentKind, sessionId, expectedCwd: targetCwd, text: deliveredPrompt }) };
      });
      if (!(await delivery)) throw new BotError("工人任务未能送达");
      return item;
    } catch (error) {
      const closed = await cb.closeRuntime?.({ runtimeId, agentKind, sessionId, archive: false, freshWorkerOnly: true }).catch(() => false);
      if (registered || !closed) {
        await this.#queueLedgerWrite(async () => {
          if (collab && collab.node.itemId === item.id) Object.assign(collab.node, originalNode);
          if (registered) delete internal.itemMeta[item.id];
          // Keep a visible failure receipt when cleanup cannot be confirmed.
          // It must not confer a derived worktree grant or a usable task token.
          const failed: BotDispatchItem = { ...item, status: "failed", branch: null, updatedAt: Date.now(),
            summary: closed ? "任务未送达，已关闭新工人" : "任务未送达，未确认新工人已关闭" };
          await this.#commitLedger(ledger, {}, items => [failed, ...items.filter(i => i !== item)].slice(0, MAX_ITEMS));
          if (registered) await this.#saveInternalState(internal);
        });
      }
      throw error;
    }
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
          await appendJournalEntry(this.#homeDir, failedItem).catch(() => false);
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
          if (!ledger.items.some(i => i.id === q.id)) ledger.items = [errItem, ...ledger.items].slice(0, MAX_ITEMS);
          cancelled.push({ id: q.id, title: q.title, failedDepId: q.id });
        }
      }
      internal.queuedDispatches = remaining;
    }

    if (mutated) {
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
    const batch = internal.pendingNotices.filter(n => !n.itemId.startsWith("watch-") ||
      ledger.items.some(i => i.id === n.itemId && this.#canManageItem(ledger, i)));
    internal.pendingNotices = [];
    await this.#saveInternalState(internal);
    try {
      if (!batch.length) return;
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

    const ledger = await this.#loadLedgerWithWatches();
    const match = ledger.items.find(entry => entry.runtimeId === update.runtimeId ||
      (update.sessionId && entry.sessionId === update.sessionId) ||
      (entry.origin !== "watched" && !entry.runtimeId && !entry.sessionId && entry.status !== "failed" && update.cwd === entry.cwd));
    if (!match) return;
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
    const meta = internal.itemMeta[item.id];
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
    await this.#saveLedger(ledger);
    if (!this.#canManageItem(ledger, item)) return;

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
      await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
      this.#notify(await this.read());
      await this.#enqueueNotice(ledger, {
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
      if (flags.token && meta?.workerToken && flags.token !== meta.workerToken) {
        return { ok: false, error: "Invalid worker token" };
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
  async respondPendingAction(input: {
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
        if (!(await this.#canContactItem(ledger, item))) return unavailable();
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
      if (!(await this.#canContactItem(ledger, item))) return unavailable();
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
      const lines = current.memory.split(/\r?\n/);
      const filtered = lines.filter((line) => !line.includes(entry));
      if (filtered.length === lines.length) {
        return { status: "unchanged", snapshot: await this.read() };
      }
      const nextMemory = filtered.join("\n");
      internal.forgotten = recordForgottenDiff(current.memory, nextMemory, internal.forgotten);
      await writeAtomicFile(this.#memoryPath, nextMemory, 0o600);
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
        this.#requireProjectScope(ledger, record.group.repoPath);
        if (input.action === "start_collab_group") {
          startCollabGroup(record, now);
          await this.#launchReadyCollabNodes(ledger, internal, record);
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
          const reviewerKind = input.agentKind ?? this.#pickDistinctWorkerAgent(targetNode.agentKind);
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
          const stoppedNodes = cancelCollabGroup(record, now);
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
            if (linked && (linked.status === "running" || linked.status === "needs_you")) {
              linked.status = "failed";
              linked.summary = "协作组已停止并取消";
              linked.pendingAction = null;
              linked.pendingPrompt = null;
              linked.updatedAt = now;
            }
          }
          await this.#saveLedger(ledger);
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
          await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
          const snap = await this.read();
          this.#notify(snap);
          return { status: "applied", message: "已跳过该节点并推进后续工序", snapshot: snap };
        }

        if (input.action === "approve_review_override") {
          overrideReviewApproval(record, input.nodeId ?? now, now);
          await this.#launchReadyCollabNodes(ledger, internal, record);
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
    if (!this.#canManageItem(ledger, item)) {
      return { status: "error", message: "会话不在当前项目 Bot 的管辖范围内", snapshot: await this.read() };
    }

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
      await this.#saveLedger(ledger);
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
    const resolvedRepo = await this.#resolveProjectRepoInput(input.repoPath, ledger);
    if (!resolvedRepo.ok) {
      throw new BotError(resolvedRepo.error);
    }
    await this.#ledgerTail;
    this.#requireProjectScope(ledger, resolvedRepo.repoPath);
    const now = Date.now();
    const groupId = input.groupId?.trim() || `cg-${randomBytes(4).toString("hex")}`;
    const record = createCollabGroup({ ...input, repoPath: resolvedRepo.repoPath, groupId, now });
    ledger.collabGroups = [...(ledger.collabGroups ?? []), record].slice(-16);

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
    const node = addNodeToCollabGroup(record, nodeInput, Date.now());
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
    const transition = applyNodeOutcome(record, nodeId, outcome);
    const launchedNodeIds = await this.#launchReadyCollabNodes(ledger, internal, record);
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
    if (node.status !== "queued" || this.#launchingNodes.has(node)) return false;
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
    // Reserve only in memory: a concurrent configuration save must not persist
    // a running node for an activation that has not produced a worker yet.
    this.#launchingNodes.add(node);
    try {
      await this.#launchWorkerItem(ledger, internal, {
        id: itemId, title: node.title, repoPath: group.repoPath, branch, inheritCwd,
        agentKind: node.agentKind, keepOpen: false, noEnvelope: false, prompt,
        collaboration: { groupId: group.groupId, node,
          activity: isReadOnlyReviewer ? "正在只读审查工作树" : "在隔离工作树中执行" },
      });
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
    if (!item.pipelineGroupId) return;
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
