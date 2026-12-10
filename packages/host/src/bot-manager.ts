import { exec, execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { type BackgroundRunPower, createBackgroundRunPower } from "./bot-power.js";
import { BotBackgroundScheduler } from "./bot-background-scheduler.js";
import type {
  AgentKind,
  BotDispatchItem,
  BotSpawnMode,
  BotStatus,
  HostBotActivatedTarget,
  HostBotResultStatus,
  HostBotSnapshot,
  SessionConfigurationValues,
} from "@orbis/protocol";
import {
  READD_GUARD_WINDOW_MS,
  TIDY_UP_OPS_MAX_LOSS,
  appendArchiveLines,
  appendJournalEntry,
  applyReaddGuard,
  buildTurnContextDelta,
  extractSelectedLines,
  formatMemoryLineRefs,
  readTopicSummaries,
  recordForgottenDiff,
  sanitizeTopicSlug,
  searchBotMemory,
  type BotDeliveredBaseline,
  type ForgottenMemoryEntry,
} from "./bot-memory.js";
import {
  DEFAULT_BOT_SOUL,
  renderBotAgentGuides,
  renderBotCliScript,
  renderWorkerDispatchPrompt,
} from "./bot-preamble.js";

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
const PREFERRED_BOT_AGENTS: readonly AgentKind[] = [
  "claude",
  "codex",
  "pi",
  "dsh",
  "opencode",
  "agy",
  "hermes",
];

export class BotError extends Error {}

type PersistedBotLedger = {
  version: 1;
  revision: number;
  enabled: boolean;
  allowApprovalDelegation: boolean;
  autoTidyUp: boolean;
  lookAroundEnabled: boolean;
  lookAroundIntervalMinutes: number;
  name: string;
  agentKind: AgentKind | null;
  spawnMode: BotSpawnMode;
  worktreeRoot: string | null;
  sessionId: string | null;
  runtimeId: string | null;
  items: BotDispatchItem[];
};

type PendingBotNotice = {
  itemId: string;
  kind: "approval" | "settled" | "wait";
  text: string;
  createdAt: number;
};

type PersistedItemMeta = {
  workerToken: string;
  keepOpen?: boolean;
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
  version: 1;
  forgotten: ForgottenMemoryEntry[];
  pendingNotices: PendingBotNotice[];
  deliveredBaseline: BotDeliveredBaseline | null;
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

export type BotHostCallbacks = {
  availableAgents: () => readonly AgentKind[];
  dispatchableAgents?: () => readonly AgentKind[];
  listSessions: () => Promise<readonly BotSessionSummary[]>;
  listKnownDirectories?: () => Promise<readonly string[]>;
  activateSession: (params: {
    target:
      | { type: "new"; agentKind: AgentKind; cwd: string }
      | { type: "resume"; agentKind: AgentKind; sessionId: string };
    spawnMode: BotSpawnMode;
    prompt?: string;
    configuration?: SessionConfigurationValues;
  }) => Promise<HostBotActivatedTarget>;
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
  onChanged?: (snapshot: HostBotSnapshot) => void;
};

export class BotManager {
  readonly #stateDir: string;
  readonly #ledgerPath: string;
  readonly #internalStatePath: string;
  readonly #homeDir: string;
  readonly #soulPath: string;
  readonly #memoryPath: string;
  readonly #binPath: string;
  readonly #autoReleaseMs: number;
  readonly #power: BackgroundRunPower;
  readonly #scheduler: BotBackgroundScheduler;
  #callbacks: BotHostCallbacks | undefined;
  #ledgerCache: PersistedBotLedger | undefined;
  #internalCache: PersistedBotInternalState | undefined;
  #flushingNotices = false;
  #disposed = false;
  readonly #autoReleaseTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #waitTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #runningWaitChecks = new Set<string>();
  readonly #lastOwnerPrompts = new Map<string, string>();
  readonly #repoRootCache = new Map<string, string | null>();
  readonly #listeners = new Set<(snapshot: HostBotSnapshot) => void>();

  constructor(stateDir: string, options?: { autoReleaseMs?: number; power?: BackgroundRunPower }) {
    this.#stateDir = resolve(stateDir);
    this.#ledgerPath = join(this.#stateDir, LEDGER_FILE);
    this.#internalStatePath = join(this.#stateDir, "bot", INTERNAL_STATE_FILE);
    this.#homeDir = join(this.#stateDir, "bot", "home");
    this.#soulPath = join(this.#homeDir, "SOUL.md");
    this.#memoryPath = join(this.#homeDir, "MEMORY.md");
    this.#binPath = join(this.#homeDir, "bin", "orbis-bot");
    this.#autoReleaseMs = Math.max(0, options?.autoReleaseMs ?? DEFAULT_AUTO_RELEASE_MS);
    this.#power = options?.power ?? createBackgroundRunPower();
    this.#scheduler = new BotBackgroundScheduler({
      power: this.#power,
      readState: () => this.#readBackgroundSchedulerState(),
      runTidyUp: () => this.#runScheduledTidyUp(),
      runLookAround: () => this.#runScheduledLookAround(),
      recordTidyUpOutcome: (outcome) => this.#recordBackgroundOutcome("tidy_up", outcome),
      recordLookAroundOutcome: (outcome) => this.#recordBackgroundOutcome("look_around", outcome),
    });
  }

  get homeDir(): string {
    return this.#homeDir;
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
  }

  async warmup(): Promise<void> {
    const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
    this.#restoreTimers(ledger, internal);
  }

  async #readBackgroundSchedulerState() {
    const [ledger, internal, files] = await Promise.all([
      this.#loadLedger(),
      this.#loadInternalState(),
      this.#readHomeFiles(),
    ]);
    const cb = this.#callbacks;
    const rtStatus =
      cb && ledger.runtimeId && ledger.sessionId
        ? cb.runtimeStatus(ledger.runtimeId, ledger.sessionId)
        : "offline";
    const botIdle = Boolean(cb && ledger.enabled && rtStatus !== "running" && rtStatus !== "needs_you");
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
      "[Orbis Bot 定时整理记忆] 请运行 `./bin/orbis-bot memory list` 检查长期记忆，将过细的项目条目用 `memory demote` 下沉到专题文件，用 `memory retire` 归档陈旧条目（单次删减不超过 25%）；若无需整理则简短回复“无需整理”。";
    const res = await this.open({ prompt });
    return res.status === "applied";
  }

  async #runScheduledLookAround(): Promise<boolean> {
    const prompt =
      "[Orbis Bot 定时巡检] 请只读运行 `./bin/orbis-bot look-around` 检查当前待审批、卡住的子任务与排队接力任务，提炼 1 到 3 条具体可执行的下一步建议；如一切正常则简短回复“当前无待处理事项”。";
    const res = await this.open({ prompt });
    return res.status === "applied";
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
    return Boolean(runtimeId && this.#ledgerCache?.enabled && this.#ledgerCache.runtimeId === runtimeId);
  }

  subscribe(listener: (snapshot: HostBotSnapshot) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  #notify(snapshot: HostBotSnapshot): void {
    this.#callbacks?.onChanged?.(snapshot);
    for (const fn of this.#listeners) fn(snapshot);
  }

  async #loadLedger(): Promise<PersistedBotLedger> {
    if (this.#ledgerCache) return this.#ledgerCache;
    try {
      const raw = JSON.parse(await readFile(this.#ledgerPath, "utf8")) as Partial<PersistedBotLedger>;
      this.#ledgerCache = {
        version: 1,
        revision: Number.isSafeInteger(raw.revision) && raw.revision! >= 0 ? raw.revision! : 0,
        enabled: raw.enabled !== false,
        allowApprovalDelegation: raw.allowApprovalDelegation === true,
        autoTidyUp: true,
        lookAroundEnabled: raw.lookAroundEnabled === true,
        lookAroundIntervalMinutes:
          typeof raw.lookAroundIntervalMinutes === "number" && Number.isFinite(raw.lookAroundIntervalMinutes)
            ? Math.min(1440, Math.max(30, Math.round(raw.lookAroundIntervalMinutes)))
            : 120,
        name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 128) : "Orbis Bot",
        agentKind: typeof raw.agentKind === "string" ? (raw.agentKind as AgentKind) : null,
        spawnMode: "headless",
        worktreeRoot: typeof raw.worktreeRoot === "string" && raw.worktreeRoot.trim() ? raw.worktreeRoot.trim() : null,
        sessionId: typeof raw.sessionId === "string" && raw.sessionId ? raw.sessionId : null,
        runtimeId: typeof raw.runtimeId === "string" && raw.runtimeId ? raw.runtimeId : null,
        items: Array.isArray(raw.items) ? raw.items.slice(0, MAX_ITEMS) : [],
      };
    } catch {
      this.#ledgerCache = {
        version: 1,
        revision: 0,
        enabled: true,
        allowApprovalDelegation: false,
        autoTidyUp: true,
        lookAroundEnabled: false,
        lookAroundIntervalMinutes: 120,
        name: "Orbis Bot",
        agentKind: null,
        spawnMode: "headless",
        worktreeRoot: null,
        sessionId: null,
        runtimeId: null,
        items: [],
      };
    }
    return this.#ledgerCache;
  }

  async #saveLedger(ledger: PersistedBotLedger): Promise<void> {
    this.#ledgerCache = ledger;
    await writeAtomicFile(this.#ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`, 0o600);
  }

  async #loadInternalState(): Promise<PersistedBotInternalState> {
    if (this.#internalCache) return this.#internalCache;
    const now = Date.now();
    try {
      const raw = JSON.parse(await readFile(this.#internalStatePath, "utf8")) as Partial<PersistedBotInternalState>;
      const forgotten = Array.isArray(raw.forgotten)
        ? raw.forgotten.filter(
            (e): e is ForgottenMemoryEntry =>
              Boolean(e && typeof e.text === "string" && typeof e.norm === "string" && typeof e.forgottenAt === "number")
              && now - e.forgottenAt <= READD_GUARD_WINDOW_MS,
          ).slice(0, 200)
        : [];
      const pendingNotices = Array.isArray(raw.pendingNotices)
        ? raw.pendingNotices.filter(
            (n): n is PendingBotNotice =>
              Boolean(
                n && typeof n.itemId === "string"
                && (n.kind === "approval" || n.kind === "settled" || n.kind === "wait")
                && typeof n.text === "string"
                && typeof n.createdAt === "number",
              ),
          ).slice(0, MAX_PENDING_NOTICES)
        : [];
      const base = raw.deliveredBaseline;
      const deliveredBaseline = base && typeof base === "object" && typeof base.sessionId === "string"
        && typeof base.soul === "string" && typeof base.memory === "string"
        ? {
            sessionId: base.sessionId,
            soul: base.soul,
            memory: base.memory,
            topicsSha: base.topicsSha && typeof base.topicsSha === "object" ? { ...base.topicsSha } : {},
            allowApprovalDelegation: base.allowApprovalDelegation === true,
          }
        : null;
      const itemMeta: Record<string, PersistedItemMeta> = {};
      if (raw.itemMeta && typeof raw.itemMeta === "object") {
        for (const [k, v] of Object.entries(raw.itemMeta)) {
          if (v && typeof v === "object" && typeof v.workerToken === "string") {
            itemMeta[k] = {
              workerToken: v.workerToken,
              ...(v.keepOpen === true ? { keepOpen: true } : {}),
              ...(v.reportedOutcome === "succeeded" || v.reportedOutcome === "failed" ? { reportedOutcome: v.reportedOutcome } : {}),
              ...(v.activeQuestion && typeof v.activeQuestion.question === "string"
                ? { activeQuestion: { question: v.activeQuestion.question, ...(Array.isArray(v.activeQuestion.options) ? { options: v.activeQuestion.options.map(String) } : {}) } }
                : {}),
              ...(typeof v.autoReleaseAt === "number" ? { autoReleaseAt: v.autoReleaseAt } : {}),
            };
          }
        }
      }
      const queuedDispatches = Array.isArray(raw.queuedDispatches)
        ? raw.queuedDispatches.filter(
            (q): q is QueuedDispatchSpec =>
              Boolean(q && typeof q.id === "string" && Array.isArray(q.afterIds) && typeof q.repoPath === "string" && typeof q.prompt === "string"),
          ).slice(0, MAX_QUEUED_DISPATCHES)
        : [];
      const waits = Array.isArray(raw.waits)
        ? raw.waits.filter(
            (w): w is PersistedBotWait =>
              Boolean(w && typeof w.id === "string" && typeof w.prompt === "string" && typeof w.deadlineAt === "number"),
          ).slice(0, MAX_ACTIVE_WAITS)
        : [];
      const retiredBotSessionIds = Array.isArray(raw.retiredBotSessionIds)
        ? [...new Set(raw.retiredBotSessionIds.filter((s): s is string => typeof s === "string" && s.trim().length > 0))].slice(-MAX_RETIRED_IDS)
        : [];
      const retiredBotRuntimeIds = Array.isArray(raw.retiredBotRuntimeIds)
        ? [...new Set(raw.retiredBotRuntimeIds.filter((s): s is string => typeof s === "string" && s.trim().length > 0))].slice(-MAX_RETIRED_IDS)
        : [];
      this.#internalCache = {
        version: 1,
        forgotten,
        pendingNotices,
        deliveredBaseline,
        itemMeta,
        queuedDispatches,
        waits,
        retiredBotSessionIds,
        retiredBotRuntimeIds,
        lastTidyUpAt: typeof raw.lastTidyUpAt === "number" ? raw.lastTidyUpAt : null,
        lastLookAroundAt: typeof raw.lastLookAroundAt === "number" ? raw.lastLookAroundAt : null,
        consecutiveTidyUpFailures: typeof raw.consecutiveTidyUpFailures === "number" ? raw.consecutiveTidyUpFailures : 0,
        consecutiveLookAroundFailures: typeof raw.consecutiveLookAroundFailures === "number" ? raw.consecutiveLookAroundFailures : 0,
      };
    } catch {
      this.#internalCache = {
        version: 1,
        forgotten: [],
        pendingNotices: [],
        deliveredBaseline: null,
        itemMeta: {},
        queuedDispatches: [],
        waits: [],
        retiredBotSessionIds: [],
        retiredBotRuntimeIds: [],
        lastTidyUpAt: null,
        lastLookAroundAt: null,
        consecutiveTidyUpFailures: 0,
        consecutiveLookAroundFailures: 0,
      };
    }
    return this.#internalCache;
  }

  async #saveInternalState(state: PersistedBotInternalState): Promise<void> {
    this.#internalCache = state;
    await writeAtomicFile(this.#internalStatePath, `${JSON.stringify(state, null, 2)}\n`, 0o600);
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
        const delay = w.check ? Math.max(50, Math.min(w.intervalMs, w.deadlineAt - now)) : Math.max(50, w.deadlineAt - now);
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
      const closed = await cb.closeRuntime({
        runtimeId: item.runtimeId,
        agentKind: item.agentKind,
        sessionId: item.sessionId,
      }).catch(() => false);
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
    const soul = await readFile(this.#soulPath, "utf8").catch(() => DEFAULT_BOT_SOUL);
    const memory = await readFile(this.#memoryPath, "utf8").catch(() => "");
    return { soul, memory };
  }

  async #captureBaseline(sessionId: string, ledger: PersistedBotLedger): Promise<BotDeliveredBaseline> {
    const files = await this.#readHomeFiles();
    const topics = await readTopicSummaries(this.#homeDir);
    return {
      sessionId,
      soul: files.soul,
      memory: files.memory,
      topicsSha: Object.fromEntries(topics.map((t) => [t.fileName, t.sha256])),
      allowApprovalDelegation: ledger.allowApprovalDelegation,
    };
  }

  #resolveAgentKind(ledger: PersistedBotLedger, available: readonly AgentKind[]): AgentKind | null {
    if (ledger.agentKind && available.includes(ledger.agentKind)) return ledger.agentKind;
    for (const candidate of PREFERRED_BOT_AGENTS) {
      if (available.includes(candidate)) return candidate;
    }
    return available[0] ?? ledger.agentKind;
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
      const topLevel = await execFileAsync(
        "git",
        ["-C", resolved, "rev-parse", "--show-toplevel"],
        { timeout: 1_500 },
      ).then((r) => r.stdout.trim(), () => "");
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

  async #discoverRepositories(ledger: PersistedBotLedger): Promise<string[]> {
    const cb = this.#callbacks;
    if (!cb) return [];
    const [sessions, knownDirs] = await Promise.all([
      cb.listSessions().catch(() => [] as readonly BotSessionSummary[]),
      cb.listKnownDirectories ? cb.listKnownDirectories().catch(() => [] as readonly string[]) : Promise.resolve([] as readonly string[]),
    ]);
    const rawCandidates: string[] = [];
    const seenRaw = new Set<string>();
    const pushCandidate = (p: string | undefined | null) => {
      const trimmed = p?.trim();
      if (!trimmed || !isAbsolute(trimmed)) return;
      const abs = resolve(trimmed);
      if (seenRaw.has(abs) || this.#isInsideBotHome(abs)) return;
      seenRaw.add(abs);
      rawCandidates.push(abs);
    };
    for (const s of sessions) pushCandidate(s.cwd);
    for (const item of ledger.items) pushCandidate(item.repoPath);
    for (const dir of knownDirs) pushCandidate(dir);

    const normalized = await Promise.all(rawCandidates.slice(0, 80).map((c) => this.#normalizeRepoDirectory(c)));
    const repos: string[] = [];
    const seenRepos = new Set<string>();
    for (const r of normalized) {
      if (!r || seenRepos.has(r)) continue;
      seenRepos.add(r);
      repos.push(r);
      if (repos.length >= 50) break;
    }
    return repos;
  }

  async ensureHome(): Promise<{ soul: string; memory: string }> {
    const ledger = await this.#loadLedger();
    const available = this.#callbacks?.availableAgents() ?? [];
    const agentKind = this.#resolveAgentKind(ledger, available);
    await mkdir(dirname(this.#binPath), { recursive: true, mode: 0o700 });
    await mkdir(join(this.#homeDir, "memory", "journal"), { recursive: true, mode: 0o700 });
    const soulExists = await stat(this.#soulPath).then((s) => s.isFile(), () => false);
    if (!soulExists) await writeAtomicFile(this.#soulPath, `${DEFAULT_BOT_SOUL}\n`, 0o600);
    const memExists = await stat(this.#memoryPath).then((s) => s.isFile(), () => false);
    if (!memExists) await writeAtomicFile(this.#memoryPath, "", 0o600);
    await writeAtomicFile(this.#binPath, renderBotCliScript(), 0o700);
    await chmod(this.#binPath, 0o700);
    const [files, topics] = await Promise.all([
      this.#readHomeFiles(),
      readTopicSummaries(this.#homeDir),
    ]);
    const guides = `${renderBotAgentGuides({
      name: ledger.name,
      agentKind,
      worktreeRoot: ledger.worktreeRoot,
      allowApprovalDelegation: ledger.allowApprovalDelegation,
      soul: files.soul,
      memory: files.memory,
      topics,
    })}\n`;
    await writeAtomicFile(join(this.#homeDir, "AGENTS.md"), guides, 0o600);
    await writeAtomicFile(join(this.#homeDir, "CLAUDE.md"), guides, 0o600);
    return files;
  }

  async prepareOwnerTurnPrompt(runtimeId: string, text: string): Promise<string> {
    const ledger = await this.#loadLedger();
    if (!ledger.enabled || !ledger.sessionId || ledger.runtimeId !== runtimeId) {
      return text;
    }
    this.#lastOwnerPrompts.set(ledger.sessionId, text);
    const internal = await this.#loadInternalState();
    const [files, topics] = await Promise.all([
      this.#readHomeFiles(),
      readTopicSummaries(this.#homeDir),
    ]);
    const nextBaseline: BotDeliveredBaseline = {
      sessionId: ledger.sessionId,
      soul: files.soul,
      memory: files.memory,
      topicsSha: Object.fromEntries(topics.map((t) => [t.fileName, t.sha256])),
      allowApprovalDelegation: ledger.allowApprovalDelegation,
    };
    if (!internal.deliveredBaseline || internal.deliveredBaseline.sessionId !== ledger.sessionId) {
      internal.deliveredBaseline = nextBaseline;
      await this.#saveInternalState(internal);
      return text;
    }
    const delta = buildTurnContextDelta(internal.deliveredBaseline, {
      soul: files.soul,
      memory: files.memory,
      topics,
      allowApprovalDelegation: ledger.allowApprovalDelegation,
    });
    internal.deliveredBaseline = nextBaseline;
    await this.#saveInternalState(internal);
    if (!delta) return text;
    await this.ensureHome();
    return `${delta}\n\n${text}`;
  }

  async read(): Promise<HostBotSnapshot> {
    const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
    const { soul, memory } = await this.#readHomeFiles();
    const availableAgents = [...(this.#callbacks?.availableAgents() ?? [])];
    const agentKind = this.#resolveAgentKind(ledger, availableAgents);
    const runningCount = ledger.items.filter((i) => i.status === "running").length;
    const needsYouCount = ledger.items.filter((i) => i.status === "needs_you").length;
    const ownStatus = this.#callbacks?.runtimeStatus(ledger.runtimeId, ledger.sessionId) ?? "offline";
    const status: BotStatus = !ledger.enabled || agentKind === null
      ? "offline"
      : needsYouCount > 0 || ownStatus === "needs_you"
        ? "needs_you"
        : runningCount > 0 || ownStatus === "running"
          ? "running"
          : "idle";
    const runtimeIds = new Set<string>();
    const sessionIds = new Set<string>();
    if (ledger.runtimeId) runtimeIds.add(ledger.runtimeId);
    if (ledger.sessionId) sessionIds.add(ledger.sessionId);
    for (const id of internal.retiredBotRuntimeIds) {
      if (id) runtimeIds.add(id);
    }
    for (const id of internal.retiredBotSessionIds) {
      if (id) sessionIds.add(id);
    }
    for (const item of ledger.items) {
      if (item.runtimeId) runtimeIds.add(item.runtimeId);
      if (item.sessionId) sessionIds.add(item.sessionId);
    }
    return {
      revision: ledger.revision,
      enabled: ledger.enabled,
      allowApprovalDelegation: ledger.allowApprovalDelegation,
      autoTidyUp: ledger.autoTidyUp,
      lookAroundEnabled: ledger.lookAroundEnabled,
      lookAroundIntervalMinutes: ledger.lookAroundIntervalMinutes,
      lastTidyUpAt: internal.lastTidyUpAt,
      lastLookAroundAt: internal.lastLookAroundAt,
      name: ledger.name,
      agentKind,
      availableAgents,
      spawnMode: ledger.spawnMode,
      homeDir: this.#homeDir,
      worktreeRoot: ledger.worktreeRoot,
      sessionId: ledger.sessionId,
      runtimeId: ledger.runtimeId,
      status,
      soul: soul.slice(0, 32_768),
      memory: memory.slice(0, 65_536),
      runningCount,
      needsYouCount,
      items: ledger.items.slice(0, MAX_ITEMS).map((i) => ({ ...i })),
      managedRuntimeIds: [...runtimeIds].slice(0, MAX_MANAGED_IDS),
      managedSessionIds: [...sessionIds].slice(0, MAX_MANAGED_IDS),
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
      agentKind?: AgentKind;
      spawnMode?: BotSpawnMode;
      worktreeRoot?: string | null;
      soul?: string;
      memory?: string;
    },
    options?: { actor?: "owner" | "bot" },
  ): Promise<{ status: HostBotResultStatus; message?: string; snapshot: HostBotSnapshot }> {
    const ledger = await this.#loadLedger();
    if (patch.expectedRevision !== undefined && patch.expectedRevision !== ledger.revision) {
      return { status: "conflict", message: "总管配置已在其他端更新", snapshot: await this.read() };
    }
    await this.ensureHome();
    const currentFiles = await this.#readHomeFiles();
    const internal = await this.#loadInternalState();
    let changed = false;
    let internalChanged = false;
    if (patch.enabled !== undefined && patch.enabled !== ledger.enabled) { ledger.enabled = patch.enabled; changed = true; }
    if (patch.allowApprovalDelegation !== undefined && patch.allowApprovalDelegation !== ledger.allowApprovalDelegation) {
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
    let outgoingToClose: { runtimeId: string; agentKind: AgentKind | null; sessionId: string | null } | undefined;
    if (patch.agentKind !== undefined && patch.agentKind !== ledger.agentKind) {
      const oldSessionId = ledger.sessionId;
      const oldRuntimeId = ledger.runtimeId;
      const oldAgentKind = ledger.agentKind;
      if (oldSessionId) {
        this.#lastOwnerPrompts.delete(oldSessionId);
        internal.retiredBotSessionIds = [...new Set([...internal.retiredBotSessionIds, oldSessionId])].slice(-MAX_RETIRED_IDS);
      }
      if (oldRuntimeId) {
        internal.retiredBotRuntimeIds = [...new Set([...internal.retiredBotRuntimeIds, oldRuntimeId])].slice(-MAX_RETIRED_IDS);
        outgoingToClose = { runtimeId: oldRuntimeId, agentKind: oldAgentKind, sessionId: oldSessionId };
      }
      ledger.agentKind = patch.agentKind;
      ledger.sessionId = null;
      ledger.runtimeId = null;
      internal.deliveredBaseline = null;
      internalChanged = true;
      changed = true;
    }
    if (patch.spawnMode !== undefined && patch.spawnMode !== ledger.spawnMode) { ledger.spawnMode = patch.spawnMode; changed = true; }
    if (patch.worktreeRoot !== undefined) {
      const normalized = patch.worktreeRoot && patch.worktreeRoot.trim() ? patch.worktreeRoot.trim() : null;
      if (normalized !== ledger.worktreeRoot) { ledger.worktreeRoot = normalized; changed = true; }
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
    await this.ensureHome();
    if (options?.actor === "bot" && ledger.sessionId) {
      internal.deliveredBaseline = await this.#captureBaseline(ledger.sessionId, ledger);
      internalChanged = true;
    }
    if (internalChanged) {
      await this.#saveInternalState(internal);
    }
    if (outgoingToClose && this.#callbacks?.closeRuntime) {
      await this.#callbacks.closeRuntime(outgoingToClose).catch(() => false);
    }
    const snapshot = await this.read();
    this.#notify(snapshot);
    return { status: "applied", snapshot };
  }

  async resetSession(): Promise<{ status: HostBotResultStatus; snapshot: HostBotSnapshot }> {
    const ledger = await this.#loadLedger();
    if (ledger.sessionId === null && ledger.runtimeId === null) {
      return { status: "unchanged", snapshot: await this.read() };
    }
    const oldSessionId = ledger.sessionId;
    const oldRuntimeId = ledger.runtimeId;
    const oldAgentKind = ledger.agentKind;
    if (oldSessionId) this.#lastOwnerPrompts.delete(oldSessionId);
    ledger.sessionId = null;
    ledger.runtimeId = null;
    ledger.revision += 1;
    await this.#saveLedger(ledger);
    const internal = await this.#loadInternalState();
    internal.deliveredBaseline = null;
    if (oldSessionId) {
      internal.retiredBotSessionIds = [...new Set([...internal.retiredBotSessionIds, oldSessionId])].slice(-MAX_RETIRED_IDS);
    }
    if (oldRuntimeId) {
      internal.retiredBotRuntimeIds = [...new Set([...internal.retiredBotRuntimeIds, oldRuntimeId])].slice(-MAX_RETIRED_IDS);
    }
    await this.#saveInternalState(internal);
    if (oldRuntimeId && this.#callbacks?.closeRuntime) {
      await this.#callbacks.closeRuntime({
        runtimeId: oldRuntimeId,
        agentKind: oldAgentKind,
        sessionId: oldSessionId,
      }).catch(() => false);
    }
    const snapshot = await this.read();
    this.#notify(snapshot);
    return { status: "applied", snapshot };
  }

  async dismissItem(input: { itemId?: string; clearCompleted?: boolean }): Promise<{ status: HostBotResultStatus; snapshot: HostBotSnapshot }> {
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
        removedIds.add(item.id);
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

  async open(input: { prompt?: string; spawnMode?: BotSpawnMode } = {}): Promise<{
    status: HostBotResultStatus;
    message?: string;
    activated?: HostBotActivatedTarget;
    snapshot: HostBotSnapshot;
  }> {
    const ledger = await this.#loadLedger();
    if (!ledger.enabled) {
      return { status: "error", message: "总管当前已停用", snapshot: await this.read() };
    }
    const cb = this.#callbacks;
    if (!cb) return { status: "error", message: "电脑端服务未就绪", snapshot: await this.read() };
    await this.ensureHome();
    const agentKind = this.#resolveAgentKind(ledger, cb.availableAgents());
    if (!agentKind) {
      return { status: "error", message: "电脑端尚未就绪可用的编码 Agent", snapshot: await this.read() };
    }
    const spawnMode = input.spawnMode ?? ledger.spawnMode;
    const rawPrompt = input.prompt?.trim() ? input.prompt.trim() : undefined;
    if (ledger.runtimeId && ledger.sessionId && cb.runtimeStatus(ledger.runtimeId, ledger.sessionId) !== "offline") {
      if (rawPrompt) {
        const prepared = await this.prepareOwnerTurnPrompt(ledger.runtimeId, rawPrompt);
        await cb.sendPrompt({ runtimeId: ledger.runtimeId, agentKind, sessionId: ledger.sessionId, text: prepared });
      }
      const activated = { agentKind, sessionId: ledger.sessionId, runtimeId: ledger.runtimeId };
      return { status: "applied", activated, snapshot: await this.read() };
    }
    const internal = await this.#loadInternalState();
    let activated: HostBotActivatedTarget;
    let startedFreshSession = false;
    let promptForLaunch = rawPrompt;
    try {
      if (ledger.sessionId) {
        if (rawPrompt && internal.deliveredBaseline?.sessionId === ledger.sessionId) {
          const [files, topics] = await Promise.all([this.#readHomeFiles(), readTopicSummaries(this.#homeDir)]);
          const delta = buildTurnContextDelta(internal.deliveredBaseline, {
            soul: files.soul,
            memory: files.memory,
            topics,
            allowApprovalDelegation: ledger.allowApprovalDelegation,
          });
          if (delta) promptForLaunch = `${delta}\n\n${rawPrompt}`;
        }
        try {
          activated = await cb.activateSession({
            target: { type: "resume", agentKind, sessionId: ledger.sessionId },
            spawnMode,
            ...(promptForLaunch !== undefined ? { prompt: promptForLaunch } : {}),
          });
        } catch {
          startedFreshSession = true;
          activated = await cb.activateSession({
            target: { type: "new", agentKind, cwd: this.#homeDir },
            spawnMode,
            ...(rawPrompt !== undefined ? { prompt: rawPrompt } : {}),
          });
        }
      } else {
        startedFreshSession = true;
        activated = await cb.activateSession({
          target: { type: "new", agentKind, cwd: this.#homeDir },
          spawnMode,
          ...(rawPrompt !== undefined ? { prompt: rawPrompt } : {}),
        });
      }
    } catch (error) {
      return { status: "error", message: error instanceof Error ? error.message : String(error), snapshot: await this.read() };
    }
    ledger.agentKind = activated.agentKind;
    ledger.sessionId = activated.sessionId;
    ledger.runtimeId = activated.runtimeId;
    ledger.revision += 1;
    await this.#saveLedger(ledger);
    let internalDirty = false;
    if (activated.runtimeId && internal.retiredBotRuntimeIds.includes(activated.runtimeId)) {
      internal.retiredBotRuntimeIds = internal.retiredBotRuntimeIds.filter((id) => id !== activated.runtimeId);
      internalDirty = true;
    }
    if (activated.sessionId) {
      if (internal.retiredBotSessionIds.includes(activated.sessionId)) {
        internal.retiredBotSessionIds = internal.retiredBotSessionIds.filter((id) => id !== activated.sessionId);
        internalDirty = true;
      }
      if (rawPrompt) this.#lastOwnerPrompts.set(activated.sessionId, rawPrompt);
      if (startedFreshSession || rawPrompt !== undefined || !internal.deliveredBaseline || internal.deliveredBaseline.sessionId !== activated.sessionId) {
        internal.deliveredBaseline = await this.#captureBaseline(activated.sessionId, ledger);
        internalDirty = true;
      }
    }
    if (internalDirty) {
      await this.#saveInternalState(internal);
    }
    if (cb.runtimeStatus(ledger.runtimeId, ledger.sessionId) === "idle" && !rawPrompt) {
      await this.#flushPendingNotices(ledger);
    }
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
    if (spec.branch) {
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
          ...(spec.upstreamSummaries && spec.upstreamSummaries.length > 0 ? { upstreamSummaries: spec.upstreamSummaries } : {}),
          prompt: spec.prompt,
        });

    const activated = await cb.activateSession({
      target: { type: "new", agentKind: spec.agentKind, cwd: targetCwd },
      spawnMode: ledger.spawnMode,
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
      ...(spec.keepOpen ? { keepOpen: true } : {}),
    };
    ledger.items = [item, ...ledger.items].slice(0, MAX_ITEMS);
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
    let files = await this.#readHomeFiles();
    let internalChanged = false;
    let diskChanged = false;

    const ownerPrompt = ledger.sessionId ? this.#lastOwnerPrompts.get(ledger.sessionId) : undefined;
    const guard = applyReaddGuard({
      memory: files.memory,
      forgotten: internal.forgotten,
      ...(ownerPrompt !== undefined ? { lastOwnerPrompt: ownerPrompt } : {}),
    });
    if (guard.strippedLines.length > 0) {
      await appendArchiveLines(this.#homeDir, "readd-blocked", guard.strippedLines);
      await writeAtomicFile(this.#memoryPath, guard.cleanedMemory, 0o600);
      files = { ...files, memory: guard.cleanedMemory };
      diskChanged = true;
      internalChanged = true;
    }
    if (guard.nextForgotten.length !== internal.forgotten.length) {
      internalChanged = true;
    }
    internal.forgotten = guard.nextForgotten;

    const topics = await readTopicSummaries(this.#homeDir);
    const nextSha = Object.fromEntries(topics.map((t) => [t.fileName, t.sha256]));
    const base = internal.deliveredBaseline;
    if (ledger.sessionId && base && base.sessionId === ledger.sessionId) {
      const topicsDiffer = JSON.stringify(base.topicsSha) !== JSON.stringify(nextSha);
      if (base.soul !== files.soul || base.memory !== files.memory || topicsDiffer) {
        diskChanged = true;
      }
      internal.deliveredBaseline = {
        sessionId: ledger.sessionId,
        soul: files.soul,
        memory: files.memory,
        topicsSha: nextSha,
        allowApprovalDelegation: ledger.allowApprovalDelegation,
      };
      internalChanged = true;
    } else if (ledger.sessionId && !base) {
      internal.deliveredBaseline = {
        sessionId: ledger.sessionId,
        soul: files.soul,
        memory: files.memory,
        topicsSha: nextSha,
        allowApprovalDelegation: ledger.allowApprovalDelegation,
      };
      internalChanged = true;
    }

    if (internalChanged) {
      await this.#saveInternalState(internal);
    }
    if (diskChanged) {
      await this.ensureHome();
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
    if (this.#flushingNotices || this.#disposed) return;
    const cb = this.#callbacks;
    if (!cb || !ledger.enabled || !ledger.runtimeId || !ledger.sessionId || !ledger.agentKind) return;
    if (cb.runtimeStatus(ledger.runtimeId, ledger.sessionId) !== "idle") return;
    const internal = await this.#loadInternalState();
    if (internal.pendingNotices.length === 0) return;

    this.#flushingNotices = true;
    const batch = [...internal.pendingNotices];
    internal.pendingNotices = [];
    await this.#saveInternalState(internal);
    try {
      const combinedText = batch.map((b) => b.text).join("\n\n");
      const sent = await cb.sendPrompt({
        runtimeId: ledger.runtimeId,
        agentKind: ledger.agentKind,
        sessionId: ledger.sessionId,
        text: combinedText,
      }).catch(() => false);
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
      return `[Orbis Bot 待审批提醒] 子会话任务「${item.title}」（${item.id}，目录 ${item.cwd}）正在等待权限确认：${promptDesc}。\n请先运行 \`./bin/orbis-bot approvals --item ${item.id}\` 核对请求内容；你已获准对常规低风险请求执行单次批准（\`./bin/orbis-bot approve --item ${item.id} --reason "<理由>"\`）或拒绝越界请求（\`deny\`）。若涉及高风险改动或需要人类输入，请用一两句短话给出选项请用户决定。`;
    }
    return `[Orbis Bot 待审批提醒] 子会话任务「${item.title}」（${item.id}，目录 ${item.cwd}）正在等待权限确认：${promptDesc}。\n当前未开启自动批准；可先运行 \`./bin/orbis-bot approvals --item ${item.id}\` 查看详情，明显不安全时可直接 \`./bin/orbis-bot deny --item ${item.id} --reason "<理由>"\`，否则请用不超过 140 字说明待确认事项并请用户在手机上处理。`;
  }

  #formatWorkerAskNotice(item: BotDispatchItem, question: string, options: readonly string[]): string {
    const optLine = options.length > 0 ? `\n候选项：${options.join(" | ")}` : "";
    return `[Orbis Bot 子会话提问] 任务「${item.title}」（${item.id}，目录 ${item.cwd}）发来澄清问题：${question}${optLine}\n若你能依据上下文或长期记忆直接解答，请运行 \`./bin/orbis-bot send --item ${item.id} --prompt "<明确答复>"\` 让子会话继续执行；若需用户拍板，请用不超过 140 字概括问题并给出推荐项。`;
  }

  #formatSettledNotice(
    item: BotDispatchItem,
    options?: { explicitReport?: boolean; cascade?: CascadeResult },
  ): string {
    const summaryLine = item.summary ? `\n结果摘要：${item.summary}` : "";
    const launchedSuffix = options?.cascade && options.cascade.launched.length > 0
      ? `\n系统已自动解锁并启动后置串联任务：${options.cascade.launched.map((x) => `「${x.title}」（${x.id}）`).join("、")}。无需重复派发，可等后置任务落定后再统一汇报。`
      : "";
    const cancelledSuffix = options?.cascade && options.cascade.cancelled.length > 0
      ? `\n受此影响，后置排队任务已自动熔断取消：${options.cascade.cancelled.map((x) => `「${x.title}」（${x.id}）`).join("、")}。`
      : "";

    if (options?.explicitReport) {
      const outcome = item.status === "completed" ? "已完成并显式交卷" : "报告无法继续（failed）";
      return `[Orbis Bot 子会话交卷] 任务「${item.title}」（${item.id}，目录 ${item.cwd}）${outcome}。${summaryLine}${launchedSuffix}${cancelledSuffix}\n如需核对细节可运行 \`./bin/orbis-bot read --item ${item.id}\`，若无待跑后置任务请用一两句简洁的话向用户汇报结论。`;
    }
    const outcome = item.status === "completed" ? "已结束当前回合（未显式调用 worker-done 交卷）" : "执行异常";
    const verifyHint = item.status === "completed"
      ? `请先运行 \`./bin/orbis-bot read --item ${item.id}\` 核对它是已完成还是停在反问上；确认完成后再向用户简要汇报（未完则用 \`send --item ${item.id}\` 继续推进）。`
      : `请先运行 \`./bin/orbis-bot read --item ${item.id}\` 查看报错原因并向用户简要说明。`;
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
  }): Promise<void> {
    const [ledger, internalForOwn] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
    const isRetiredOwn = internalForOwn.retiredBotRuntimeIds.includes(update.runtimeId)
      || Boolean(update.sessionId && internalForOwn.retiredBotSessionIds.includes(update.sessionId));
    if (
      ledger.runtimeId === update.runtimeId
      || (update.sessionId && ledger.sessionId === update.sessionId)
      || (!isRetiredOwn && update.cwd === this.#homeDir && !ledger.runtimeId)
    ) {
      let ledgerMutated = false;
      if (update.sessionId && !ledger.sessionId) {
        ledger.sessionId = update.sessionId;
        ledgerMutated = true;
      }
      if (ledger.runtimeId !== update.runtimeId) {
        ledger.runtimeId = update.runtimeId;
        ledgerMutated = true;
      }
      if (ledgerMutated) await this.#saveLedger(ledger);
      if (update.status === "idle" && !update.pendingPrompt) {
        await this.#reconcileBotDiskAfterTurn(ledger);
        await this.#flushPendingNotices(ledger);
      }
      this.#notify(await this.read());
      return;
    }

    const item = ledger.items.find(
      (entry) =>
        entry.runtimeId === update.runtimeId
        || (update.sessionId && entry.sessionId === update.sessionId)
        || (!entry.runtimeId && update.cwd === entry.cwd),
    );
    if (!item) return;

    const internal = await this.#loadInternalState();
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
      if (meta?.activeQuestion || meta?.reportedOutcome || meta?.autoReleaseAt) {
        delete meta.activeQuestion;
        delete meta.reportedOutcome;
        delete meta.autoReleaseAt;
        this.#cancelAutoRelease(item.id);
        internalChanged = true;
      }
      if (item.pendingPrompt !== null) {
        item.pendingPrompt = null;
        changed = true;
      }
      if (item.status !== "running") {
        item.status = "running";
        changed = true;
      }
    } else if (meta?.activeQuestion && !update.pendingPrompt && update.status === "idle") {
      // Worker just ended its turn right after calling `worker-ask`; preserve `needs_you` question state.
    } else if (meta?.reportedOutcome && !update.pendingPrompt && update.status === "idle") {
      // Worker just ended its turn right after calling `worker-done`; preserve explicit outcome & arm auto-release.
      if (!meta.keepOpen && this.#autoReleaseMs > 0 && item.runtimeId && !this.#autoReleaseTimers.has(item.id)) {
        meta.autoReleaseAt = Date.now() + this.#autoReleaseMs;
        internalChanged = true;
        this.#scheduleAutoRelease(item.id, this.#autoReleaseMs);
      }
    } else {
      if (update.pendingPrompt !== undefined) {
        const nextPrompt = update.pendingPrompt ? update.pendingPrompt.slice(0, 512) : null;
        if (nextPrompt && item.status !== "needs_you") { item.status = "needs_you"; changed = true; }
        if (item.pendingPrompt !== nextPrompt) { item.pendingPrompt = nextPrompt; changed = true; }
      }
      if (!item.pendingPrompt && update.status) {
        if (update.status === "running" && item.status !== "running") { item.status = "running"; changed = true; }
        else if (update.status === "error" && item.status !== "failed") { item.status = "failed"; changed = true; }
        else if (update.status === "idle" && (prevStatus === "running" || prevStatus === "needs_you")) {
          item.status = "completed";
          changed = true;
        }
      }
      if (!meta?.reportedOutcome && update.lastAssistantSummary && update.lastAssistantSummary.slice(0, 1024) !== item.summary) {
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

  async handleLoopbackRpc(body: unknown): Promise<{ ok: boolean; text?: string; error?: string; data?: unknown }> {
    const req = body && typeof body === "object" ? (body as { action?: unknown; flags?: Record<string, string>; rest?: string[] }) : {};
    const action = typeof req.action === "string" ? req.action : "status";
    const flags = req.flags && typeof req.flags === "object" ? req.flags : {};
    const rest = Array.isArray(req.rest) ? req.rest.map(String) : [];
    const cb = this.#callbacks;
    if (!cb) return { ok: false, error: "Service unavailable" };

    if (action === "status") {
      const [snap, internal] = await Promise.all([this.read(), this.#loadInternalState()]);
      const dispatchableAgents = [...(cb.dispatchableAgents ? cb.dispatchableAgents() : cb.availableAgents())];
      const dispatchSuffix = dispatchableAgents.length > 0 ? `, dispatchable=${dispatchableAgents.join(",")}` : "";
      const lines = [
        `${snap.name}: ${snap.status} (agent=${snap.agentKind ?? "none"}${dispatchSuffix}, running=${snap.runningCount}, needs_you=${snap.needsYouCount}, queued=${internal.queuedDispatches.length}, waits=${internal.waits.length})`,
        ...snap.items.map((i) => `- [${i.id}] ${i.title} | ${i.status} | ${i.agentKind} | ${i.cwd}`),
        ...internal.queuedDispatches.map((q) => `- [${q.id}] ${q.title} | queued (after ${q.afterIds.join(",")}) | ${q.agentKind} | ${q.repoPath}`),
      ];
      return {
        ok: true,
        text: lines.join("\n"),
        data: { ...snap, dispatchableAgents, queuedDispatches: internal.queuedDispatches, waits: internal.waits },
      };
    }

    if (action === "sessions") {
      const sessions = await cb.listSessions();
      const lines = sessions.length === 0
        ? ["No sessions"]
        : sessions.slice(0, 30).map((s) => `- ${s.agentKind} | ${s.status} | ${s.cwd} | ${s.title} (${s.sessionId})`);
      return { ok: true, text: lines.join("\n"), data: sessions };
    }

    if (action === "look-around") {
      const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
      const [snap, sessions, repos] = await Promise.all([
        this.read(),
        cb.listSessions(),
        this.#discoverRepositories(ledger),
      ]);
      const retiredRt = new Set(internal.retiredBotRuntimeIds);
      const retiredSess = new Set(internal.retiredBotSessionIds);
      const externalSessions = sessions.filter(
        (s) =>
          s.cwd !== this.#homeDir
          && (!ledger.runtimeId || s.runtimeId !== ledger.runtimeId)
          && (!s.runtimeId || !retiredRt.has(s.runtimeId))
          && !retiredSess.has(s.sessionId),
      );
      const approvals = cb.listApprovals
        ? (await cb.listApprovals({})).filter((a) => !ledger.runtimeId || a.runtimeId !== ledger.runtimeId)
        : [];
      const needsYouItems = snap.items.filter((i) => i.status === "needs_you");
      const runningItems = snap.items.filter((i) => i.status === "running");
      const failedItems = snap.items.filter((i) => i.status === "failed");
      const trackedRuntimes = new Set(snap.items.map((i) => i.runtimeId).filter(Boolean));
      const untrackedSessions = externalSessions.filter((s) => !s.runtimeId || !trackedRuntimes.has(s.runtimeId));
      const lines: string[] = [
        `[Look Around - 只读巡检] 待审批=${approvals.length}，运行中任务=${runningItems.length}，排队接力=${internal.queuedDispatches.length}，等待器=${internal.waits.length}，异常任务=${failedItems.length}，外部未纳管会话=${untrackedSessions.length}，已知仓库=${repos.length}`,
      ];
      if (approvals.length > 0) {
        lines.push("## 等待审批");
        for (const a of approvals.slice(0, 10)) {
          lines.push(`- [${a.requestId}] ${a.runtimeId}${a.toolName ? ` (${a.toolName})` : ""}: ${a.title}`);
        }
      }
      if (needsYouItems.length > 0 || failedItems.length > 0) {
        lines.push("## 需关注的任务卡");
        for (const i of [...needsYouItems, ...failedItems].slice(0, 10)) {
          lines.push(`- [${i.id}] ${i.title} | ${i.status} | ${i.pendingPrompt ?? i.summary ?? i.cwd}`);
        }
      }
      if (runningItems.length > 0) {
        lines.push("## 运行中的任务卡");
        for (const i of runningItems.slice(0, 10)) {
          lines.push(`- [${i.id}] ${i.title} | ${i.agentKind} | ${i.cwd}`);
        }
      }
      if (internal.queuedDispatches.length > 0) {
        lines.push("## 排队等待前序完成的任务");
        for (const q of internal.queuedDispatches.slice(0, 10)) {
          lines.push(`- [${q.id}] ${q.title} | after=${q.afterIds.join(",")} | ${q.agentKind}`);
        }
      }
      if (internal.waits.length > 0) {
        lines.push("## 活跃等待器");
        for (const w of internal.waits.slice(0, 10)) {
          lines.push(`- [${w.id}] ${w.name} | ${w.check ? `check=${w.check}` : "timer"}`);
        }
      }
      if (untrackedSessions.length > 0) {
        lines.push("## 电脑上其他活跃会话");
        for (const s of untrackedSessions.slice(0, 10)) {
          lines.push(`- ${s.runtimeId ?? s.sessionId} | ${s.agentKind} | ${s.status} | ${s.cwd} | ${s.title}`);
        }
      }
      if (repos.length > 0) {
        lines.push("## 已知代码仓库");
        for (const repo of repos.slice(0, 10)) {
          lines.push(`- ${repo}`);
        }
      }
      if (
        approvals.length === 0
        && needsYouItems.length === 0
        && failedItems.length === 0
        && runningItems.length === 0
        && internal.queuedDispatches.length === 0
        && internal.waits.length === 0
        && untrackedSessions.length === 0
      ) {
        lines.push("当前没有待审批、异常或活跃任务。");
      }
      return {
        ok: true,
        text: lines.join("\n"),
        data: {
          approvals,
          needsYouItems,
          runningItems,
          failedItems,
          queuedDispatches: internal.queuedDispatches,
          waits: internal.waits,
          untrackedSessions,
          repos,
        },
      };
    }

    if (action === "repos") {
      const ledger = await this.#loadLedger();
      const repos = await this.#discoverRepositories(ledger);
      return { ok: true, text: repos.length ? repos.join("\n") : "No repositories", data: repos };
    }

    if (action === "worker-ask") {
      const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
      const itemId = (flags.item ?? rest[0] ?? "").trim();
      const question = (flags.question ?? (flags.item ? rest.join(" ") : rest.slice(1).join(" "))).trim();
      if (!itemId || !question) {
        return { ok: false, error: "Usage: worker-ask --item <itemId> --question \"<text>\" [--options \"A|B\"]" };
      }
      const item = ledger.items.find((i) => i.id === itemId);
      if (!item) return { ok: false, error: `Unknown item: ${itemId}` };
      const meta = internal.itemMeta[item.id];
      if (flags.token && meta?.workerToken && flags.token !== meta.workerToken) {
        return { ok: false, error: "Invalid worker token" };
      }
      const options = flags.options
        ? flags.options.split("|").map((s) => s.trim()).filter(Boolean).slice(0, 6)
        : [];
      this.#cancelAutoRelease(item.id);
      internal.itemMeta[item.id] = {
        workerToken: meta?.workerToken ?? randomBytes(6).toString("hex"),
        ...(meta?.keepOpen ? { keepOpen: true } : {}),
        activeQuestion: { question, ...(options.length > 0 ? { options } : {}) },
      };
      item.status = "needs_you";
      item.pendingPrompt = (options.length > 0 ? `${question} [${options.join(" / ")}]` : question).slice(0, 512);
      item.updatedAt = Date.now();
      ledger.revision += 1;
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
        return { ok: false, error: "Usage: worker-done --item <itemId> [--outcome succeeded|failed] --summary \"<text>\"" };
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
      item.summary = summary.slice(0, 1024);
      item.updatedAt = now;

      const keepOpen = meta?.keepOpen === true;
      const autoReleaseAt = !keepOpen && this.#autoReleaseMs > 0 && item.runtimeId ? now + this.#autoReleaseMs : undefined;
      internal.itemMeta[item.id] = {
        workerToken: meta?.workerToken ?? randomBytes(6).toString("hex"),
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

    if (action === "keep-open") {
      const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
      const itemId = (flags.item ?? rest[0] ?? "").trim();
      const item = ledger.items.find((i) => i.id === itemId);
      if (!item) return { ok: false, error: `Unknown item: ${itemId}` };
      this.#cancelAutoRelease(item.id);
      const meta = internal.itemMeta[item.id];
      internal.itemMeta[item.id] = {
        workerToken: meta?.workerToken ?? randomBytes(6).toString("hex"),
        keepOpen: true,
        ...(meta?.reportedOutcome ? { reportedOutcome: meta.reportedOutcome } : {}),
        ...(meta?.activeQuestion ? { activeQuestion: meta.activeQuestion } : {}),
      };
      await this.#saveInternalState(internal);
      return { ok: true, text: `Marked [${item.id}] as keep-open` };
    }

    if (action === "wait") {
      await this.ensureHome();
      const internal = await this.#loadInternalState();
      if (internal.waits.length >= MAX_ACTIVE_WAITS) {
        return { ok: false, error: `Too many active waits (max ${MAX_ACTIVE_WAITS}); cancel an unused wait first` };
      }
      const prompt = (flags.prompt ?? rest.join(" ")).trim();
      if (!prompt) {
        return {
          ok: false,
          error: "Usage: wait [--check \"<cmd>\"] [--cwd <absPath>] [--interval 60s] (--timeout 2h | --after-sec 1800) [--name \"<label>\"] --prompt \"<text>\"",
        };
      }
      const check = flags.check?.trim() ? flags.check.trim() : null;
      const cwd = flags.cwd?.trim() ? resolve(flags.cwd.trim()) : this.#homeDir;
      if (check) {
        const cwdOk = await stat(cwd).then((s) => s.isDirectory(), () => false);
        if (!cwdOk) return { ok: false, error: `Directory not found: ${cwd}` };
      }

      const explicitMsTimeout = flags["timeout-ms"] ?? flags["after-ms"];
      const rawDuration = explicitMsTimeout !== undefined
        ? `${explicitMsTimeout}ms`
        : (flags["after-sec"] ?? flags.timeout ?? (check ? "2h" : ""));
      if (!rawDuration) {
        return { ok: false, error: "Timer wait without --check requires --after-sec <sec> or --timeout <dur>" };
      }
      let timeoutMs: number;
      let intervalMs = 30_000;
      try {
        timeoutMs = Math.max(20, Math.min(24 * 3600 * 1000, parseDurationMs(rawDuration, 1_000)));
        if (check) {
          if (flags["interval-ms"] !== undefined) {
            intervalMs = Math.max(20, Math.min(3600 * 1000, parseDurationMs(`${flags["interval-ms"]}ms`, 1)));
          } else if (flags.interval !== undefined) {
            intervalMs = Math.max(5_000, Math.min(3600 * 1000, parseDurationMs(flags.interval, 1_000)));
          }
        }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }

      const now = Date.now();
      const entry: PersistedBotWait = {
        id: `wait-${randomUUID().slice(0, 8)}`,
        name: (flags.name?.trim() || (check ? check.slice(0, 48) : prompt.slice(0, 48))).slice(0, 128),
        check,
        cwd,
        intervalMs,
        deadlineAt: now + timeoutMs,
        prompt: prompt.slice(0, 2_000),
        createdAt: now,
      };
      internal.waits.push(entry);
      await this.#saveInternalState(internal);
      const firstDelay = check ? Math.min(80, intervalMs, timeoutMs) : timeoutMs;
      this.#scheduleWait(entry.id, firstDelay);
      return {
        ok: true,
        text: check
          ? `Registered zero-token condition wait [${entry.id}] (every ${Math.round(intervalMs / 1000 * 100) / 100}s, deadline ${new Date(entry.deadlineAt).toISOString()})`
          : `Registered timer reminder [${entry.id}] (fires at ${new Date(entry.deadlineAt).toISOString()})`,
        data: entry,
      };
    }

    if (action === "waits") {
      const internal = await this.#loadInternalState();
      if (internal.waits.length === 0) return { ok: true, text: "No active waits", data: [] };
      const now = Date.now();
      const lines = internal.waits.map((w) => {
        const remSec = Math.max(0, Math.ceil((w.deadlineAt - now) / 1000));
        return `- [${w.id}] ${w.name} | ${w.check ? `check="${w.check}"` : "timer"} | remaining=${remSec}s | cwd=${w.cwd}`;
      });
      return { ok: true, text: lines.join("\n"), data: internal.waits };
    }

    if (action === "wait-cancel") {
      const internal = await this.#loadInternalState();
      if (flags.all === "true") {
        for (const w of internal.waits) this.#cancelWaitTimer(w.id);
        const count = internal.waits.length;
        internal.waits = [];
        await this.#saveInternalState(internal);
        return { ok: true, text: `Cancelled ${count} wait(s)` };
      }
      const id = (flags.id ?? rest[0] ?? "").trim();
      if (!id) return { ok: false, error: "Usage: wait-cancel --id <waitId>" };
      const before = internal.waits.length;
      internal.waits = internal.waits.filter((w) => w.id !== id);
      if (internal.waits.length === before) return { ok: false, error: `Unknown wait: ${id}` };
      this.#cancelWaitTimer(id);
      await this.#saveInternalState(internal);
      return { ok: true, text: `Cancelled ${id}` };
    }

    if (action === "memory") {
      await this.ensureHome();
      const ledger = await this.#loadLedger();
      const sub = rest[0] || "show";
      const cur = await readFile(this.#memoryPath, "utf8").catch(() => "");

      if (sub === "list") {
        const topics = await readTopicSummaries(this.#homeDir);
        const body = formatMemoryLineRefs(cur);
        const topicSuffix = topics.length > 0
          ? `\n\nTopics (${topics.length}): ${topics.map((t) => `./memory/${t.fileName} (${t.lineCount}L)`).join(", ")}`
          : "";
        return { ok: true, text: `${body}${topicSuffix}`, data: { topics } };
      }

      if (sub === "search") {
        const query = (flags.query ?? rest.slice(1).join(" ")).trim();
        if (!query) return { ok: false, error: "Usage: memory search \"<query>\"" };
        const includeArchive = flags["include-archive"] === "true";
        const limit = Number.isFinite(Number(flags.limit)) ? Number(flags.limit) : 30;
        const found = await searchBotMemory(this.#homeDir, query, { includeArchive, limit });
        return { ok: true, text: found.text, data: found.hits };
      }

      if (sub === "add") {
        const fact = (flags.fact ?? rest.slice(1).join(" ")).trim();
        if (!fact) return { ok: false, error: "Missing fact" };
        const day = new Date().toISOString().slice(0, 10);
        if (flags.topic) {
          let slug: string;
          try { slug = sanitizeTopicSlug(flags.topic); } catch (err) {
            return { ok: false, error: err instanceof Error ? err.message : String(err) };
          }
          const topicPath = join(this.#homeDir, "memory", `${slug}.md`);
          const existing = await readFile(topicPath, "utf8").catch(() => "");
          const prefix = existing.trim() ? `${existing.trimEnd()}\n` : `# ${slug}\n\n`;
          await writeAtomicFile(topicPath, `${prefix}- ${day}: ${fact}\n`, 0o600);
          await this.ensureHome();
          if (ledger.sessionId) {
            const internal = await this.#loadInternalState();
            internal.deliveredBaseline = await this.#captureBaseline(ledger.sessionId, ledger);
            await this.#saveInternalState(internal);
          }
          ledger.revision += 1;
          await this.#saveLedger(ledger);
          this.#notify(await this.read());
          return { ok: true, text: `Saved to ./memory/${slug}.md: ${fact}` };
        }
        await this.configure(
          { memory: `${cur.trimEnd()}${cur.trim() ? "\n" : ""}- ${day}: ${fact}\n` },
          { actor: "bot" },
        );
        return { ok: true, text: `Saved: ${fact}` };
      }

      if (sub === "forget") {
        const key = (flags.fact ?? rest.slice(1).join(" ")).trim();
        if (!key) return { ok: false, error: "Missing keyword" };
        const kept = cur.split(/\r?\n/).filter((l) => !l.includes(key)).join("\n");
        await this.configure(
          { memory: kept ? `${kept.trimEnd()}\n` : "" },
          { actor: "bot" },
        );
        return { ok: true, text: `Removed: ${key}` };
      }

      if (sub === "demote") {
        if (!flags.topic) return { ok: false, error: "Usage: memory demote --topic <name> --lines <L1#xxxx,L2#yyyy> [--summary \"<text>\"]" };
        let slug: string;
        let extracted: ReturnType<typeof extractSelectedLines>;
        try {
          slug = sanitizeTopicSlug(flags.topic);
          extracted = extractSelectedLines(cur, flags.lines ?? rest.slice(1).join(","));
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
        const topicPath = join(this.#homeDir, "memory", `${slug}.md`);
        const existingTopic = await readFile(topicPath, "utf8").catch(() => "");
        const topicPrefix = existingTopic.trim() ? `${existingTopic.trimEnd()}\n` : `# ${slug}\n\n`;
        await writeAtomicFile(topicPath, `${topicPrefix}${extracted.selected.join("\n")}\n`, 0o600);
        const summaryNote = flags.summary?.trim()
          ? `- ${flags.summary.trim()}（详见 ./memory/${slug}.md）`
          : "";
        const nextMem = summaryNote
          ? `${extracted.remainingMemory.trimEnd()}${extracted.remainingMemory.trim() ? "\n" : ""}${summaryNote}\n`
          : extracted.remainingMemory;
        await writeAtomicFile(this.#memoryPath, nextMem, 0o600);
        await this.ensureHome();
        if (ledger.sessionId) {
          const internal = await this.#loadInternalState();
          internal.deliveredBaseline = await this.#captureBaseline(ledger.sessionId, ledger);
          await this.#saveInternalState(internal);
        }
        ledger.revision += 1;
        await this.#saveLedger(ledger);
        this.#notify(await this.read());
        return {
          ok: true,
          text: `Demoted ${extracted.selected.length} line(s) to ./memory/${slug}.md`,
          data: { topic: slug, count: extracted.selected.length },
        };
      }

      if (sub === "retire") {
        let extracted: ReturnType<typeof extractSelectedLines>;
        try {
          extracted = extractSelectedLines(cur, flags.lines ?? rest.slice(1).join(","));
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
        if (extracted.nonEmptyBefore >= 4) {
          const maxAllowed = Math.max(1, Math.floor(extracted.nonEmptyBefore * TIDY_UP_OPS_MAX_LOSS));
          if (extracted.selected.length > maxAllowed) {
            return {
              ok: false,
              error: `Refusing to retire ${extracted.selected.length}/${extracted.nonEmptyBefore} lines in one call (>25% loss cap; max ${maxAllowed}). Use 'memory demote --topic <name>' to move details instead.`,
            };
          }
        }
        await appendArchiveLines(this.#homeDir, "retired", extracted.selected);
        await this.configure({ memory: extracted.remainingMemory }, { actor: "bot" });
        return {
          ok: true,
          text: `Retired ${extracted.selected.length} line(s) to ./memory/archive.md`,
          data: { count: extracted.selected.length },
        };
      }

      if (sub === "show") {
        if (flags.topic) {
          let slug: string;
          try { slug = sanitizeTopicSlug(flags.topic); } catch (err) {
            return { ok: false, error: err instanceof Error ? err.message : String(err) };
          }
          const topicText = await readFile(join(this.#homeDir, "memory", `${slug}.md`), "utf8").catch(() => "");
          return { ok: true, text: topicText || "(empty)" };
        }
        return { ok: true, text: cur || "(empty)" };
      }

      return { ok: false, error: `Unknown memory subcommand: ${sub}` };
    }

    const resolveTarget = async (ledger: PersistedBotLedger, fallbackToken = "") => {
      const itemId = (flags.item ?? (fallbackToken.startsWith("item-") ? fallbackToken : "")).trim();
      const reqRuntime = (flags.runtime ?? (!itemId && !flags.session && fallbackToken ? fallbackToken : "")).trim();
      const reqSession = (flags.session ?? "").trim();
      if (itemId) {
        const item = ledger.items.find((i) => i.id === itemId);
        if (!item) return { error: `Unknown item: ${itemId}` as string };
        return {
          item,
          label: item.id,
          runtimeId: item.runtimeId,
          sessionId: item.sessionId,
          agentKind: item.agentKind as AgentKind | null,
        };
      }
      if (!reqRuntime && !reqSession) return { error: "Missing target (--item, --runtime, or --session)" as string };
      const matchedItem = ledger.items.find(
        (i) => (reqRuntime && i.runtimeId === reqRuntime) || (reqSession && i.sessionId === reqSession),
      );
      const sessions = await cb.listSessions();
      const live = sessions.find(
        (s) => (reqRuntime && s.runtimeId === reqRuntime) || (reqSession && s.sessionId === reqSession),
      );
      const runtimeId = live?.runtimeId ?? matchedItem?.runtimeId ?? (reqRuntime || null);
      const sessionId = live?.sessionId ?? matchedItem?.sessionId ?? (reqSession || null);
      const agentKind = live?.agentKind ?? matchedItem?.agentKind ?? null;
      if (!live && !matchedItem) return { error: `Session not found: ${reqRuntime || reqSession}` as string };
      return {
        ...(matchedItem ? { item: matchedItem } : {}),
        label: matchedItem?.id ?? runtimeId ?? sessionId ?? "session",
        runtimeId,
        sessionId,
        agentKind,
      };
    };

    const isSelfTarget = (ledger: PersistedBotLedger, runtimeId: string | null, sessionId: string | null): boolean =>
      Boolean((runtimeId && ledger.runtimeId && runtimeId === ledger.runtimeId)
        || (sessionId && ledger.sessionId && sessionId === ledger.sessionId));

    if (action === "approvals") {
      const ledger = await this.#loadLedger();
      if (!cb.listApprovals) return { ok: false, error: "Approvals listing unavailable" };
      const hasTarget = Boolean(flags.item || flags.runtime || flags.session || rest[0]);
      let filterRuntime: string | null = null;
      let filterSession: string | null = null;
      if (hasTarget) {
        const resolved = await resolveTarget(ledger, rest[0] ?? "");
        if ("error" in resolved) return { ok: false, error: resolved.error };
        filterRuntime = resolved.runtimeId;
        filterSession = resolved.sessionId;
      }
      const all = await cb.listApprovals({ runtimeId: filterRuntime, sessionId: filterSession });
      const rows = all.filter((a) => !isSelfTarget(ledger, a.runtimeId, a.sessionId));
      const lines = rows.length === 0
        ? ["No pending approvals"]
        : rows.map((a) => {
            const opts = a.options?.length ? ` | options=[${a.options.map((o) => `${o.value}:${o.label}`).join(", ")}]` : "";
            const tool = a.toolName ? ` (${a.toolName})` : "";
            return `- [${a.requestId}] ${a.runtimeId}${tool} | ${a.kind} | ${a.title}${opts}`;
          });
      return { ok: true, text: lines.join("\n"), data: rows };
    }

    if (action === "approve" || action === "deny") {
      const ledger = await this.#loadLedger();
      if (action === "approve" && !ledger.allowApprovalDelegation) {
        return {
          ok: false,
          error: "Approval delegation is disabled. Enable '允许总管代批权限' in Orbis Bot settings first.",
        };
      }
      const reason = (flags.reason ?? "").trim();
      if (!reason) {
        return { ok: false, error: `Usage: ${action} (--item <id> | --runtime <id> | --session <id>) [--request <requestId>] --reason "<text>"` };
      }
      const resolved = await resolveTarget(ledger, rest[0] ?? "");
      if ("error" in resolved) return { ok: false, error: resolved.error };
      if (isSelfTarget(ledger, resolved.runtimeId, resolved.sessionId)) {
        return { ok: false, error: `Cannot ${action} prompts for the Orbis Bot session itself` };
      }
      if (!resolved.runtimeId) return { ok: false, error: "Target session is not running" };
      if (!cb.listApprovals || !cb.respondApproval) return { ok: false, error: "Approval control unavailable" };
      const pending = await cb.listApprovals({ runtimeId: resolved.runtimeId, sessionId: resolved.sessionId });
      if (pending.length === 0) return { ok: false, error: `No pending approval on ${resolved.label}` };
      const reqId = (flags.request ?? flags.prompt ?? "").trim();
      const targetReq = reqId
        ? pending.find((p) => p.requestId === reqId)
        : pending.length === 1
          ? pending[0]
          : undefined;
      if (!targetReq) {
        const ids = pending.map((p) => p.requestId).join(", ");
        return {
          ok: false,
          error: reqId
            ? `Pending approval not found: ${reqId} (available: ${ids})`
            : `Multiple pending approvals on ${resolved.label}; pass --request <id> (${ids})`,
        };
      }
      const outcome = await cb.respondApproval({
        runtimeId: resolved.runtimeId,
        requestId: targetReq.requestId,
        extensionId: targetReq.extensionId,
        decision: action,
        reason,
      });
      if (!outcome.ok) return { ok: false, error: outcome.error ?? `Failed to ${action} approval` };
      if (resolved.item) {
        const remaining = pending.filter((p) => p.requestId !== targetReq.requestId);
        resolved.item.pendingPrompt = remaining[0]?.title ?? null;
        if (remaining.length === 0 && resolved.item.status === "needs_you") {
          resolved.item.status = "running";
          await this.#clearPendingNotice(resolved.item.id, "approval");
        }
        resolved.item.updatedAt = Date.now();
        ledger.revision += 1;
        await this.#saveLedger(ledger);
        this.#notify(await this.read());
      }
      const verb = action === "approve" ? "Approved (once)" : "Denied";
      const labelSuffix = outcome.chosenLabel ? ` [${outcome.chosenLabel}]` : "";
      return {
        ok: true,
        text: `${verb} ${targetReq.requestId} on ${resolved.label}${labelSuffix}: ${reason}`,
        data: { requestId: targetReq.requestId, runtimeId: resolved.runtimeId, decision: action, reason, chosenLabel: outcome.chosenLabel ?? null },
      };
    }

    if (action === "read") {
      const ledger = await this.#loadLedger();
      const resolved = await resolveTarget(ledger, rest[0] ?? "");
      if ("error" in resolved) return { ok: false, error: resolved.error };
      const limit = Number.isFinite(Number(flags.limit)) ? Math.max(1, Math.min(50, Math.floor(Number(flags.limit)))) : 16;
      const out = resolved.runtimeId && cb.readSessionOutput
        ? await cb.readSessionOutput({ runtimeId: resolved.runtimeId, sessionId: resolved.sessionId, limit })
        : null;
      const status = out?.status ?? cb.runtimeStatus(resolved.runtimeId, resolved.sessionId);
      const pending = out?.pendingPrompt ?? resolved.item?.pendingPrompt ?? null;
      const entries = out?.entries ?? [];
      const header = `[${resolved.label}] status=${status}${resolved.agentKind ? ` agent=${resolved.agentKind}` : ""}${pending ? ` waiting=${pending}` : ""}`;
      const bodyLines = entries.length > 0
        ? entries.map((e) => `${e.role}${e.live ? " (live)" : ""}: ${e.text}`)
        : resolved.item?.summary
          ? [`summary: ${resolved.item.summary}`]
          : ["(no cached transcript yet)"];
      return {
        ok: true,
        text: [header, ...bodyLines].join("\n"),
        data: {
          label: resolved.label,
          runtimeId: resolved.runtimeId,
          sessionId: resolved.sessionId,
          agentKind: out?.agentKind ?? resolved.agentKind,
          status,
          pendingPrompt: pending,
          entries,
          summary: resolved.item?.summary ?? null,
        },
      };
    }

    if (action === "stop") {
      const ledger = await this.#loadLedger();
      const resolved = await resolveTarget(ledger, rest[0] ?? "");
      if ("error" in resolved) return { ok: false, error: resolved.error };
      if (isSelfTarget(ledger, resolved.runtimeId, resolved.sessionId)) {
        return { ok: false, error: "Cannot stop the Orbis Bot session itself" };
      }
      if (!resolved.runtimeId) return { ok: false, error: "Target session is not running" };
      if (!cb.stopRuntime) return { ok: false, error: "Stop command unavailable" };
      const stopped = await cb.stopRuntime({
        runtimeId: resolved.runtimeId,
        agentKind: resolved.agentKind,
        sessionId: resolved.sessionId,
      });
      if (!stopped) return { ok: false, error: "Target session offline or does not support stop" };
      if (resolved.item) {
        this.#cancelAutoRelease(resolved.item.id);
        resolved.item.pendingPrompt = null;
        resolved.item.updatedAt = Date.now();
        ledger.revision += 1;
        await this.#saveLedger(ledger);
        this.#notify(await this.read());
      }
      return { ok: true, text: `Stopped ${resolved.label}` };
    }

    if (action === "close") {
      const ledger = await this.#loadLedger();
      const resolved = await resolveTarget(ledger, rest[0] ?? "");
      if ("error" in resolved) return { ok: false, error: resolved.error };
      if (isSelfTarget(ledger, resolved.runtimeId, resolved.sessionId)) {
        return { ok: false, error: "Cannot close the Orbis Bot session itself" };
      }
      if (!resolved.runtimeId) return { ok: false, error: "Target session is already offline" };
      if (!cb.closeRuntime) return { ok: false, error: "Close command unavailable" };
      const closed = await cb.closeRuntime({
        runtimeId: resolved.runtimeId,
        agentKind: resolved.agentKind,
        sessionId: resolved.sessionId,
      });
      if (!closed) return { ok: false, error: "Target session offline or does not support close" };
      if (resolved.item) {
        this.#cancelAutoRelease(resolved.item.id);
        resolved.item.runtimeId = null;
        resolved.item.pendingPrompt = null;
        if (resolved.item.status === "running" || resolved.item.status === "needs_you") {
          resolved.item.status = "completed";
        }
        resolved.item.summary = resolved.item.summary || "已由总管关闭";
        resolved.item.updatedAt = Date.now();
        await this.#clearPendingNotice(resolved.item.id);
        await appendJournalEntry(this.#homeDir, resolved.item).catch(() => false);
        await this.#advanceDependentDispatches(ledger);
        ledger.revision += 1;
        await this.#saveLedger(ledger);
        this.#notify(await this.read());
      }
      return { ok: true, text: `Closed ${resolved.label}` };
    }

    if (action === "send") {
      const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
      const hasExplicitTarget = Boolean(flags.item || flags.runtime || flags.session);
      const targetToken = hasExplicitTarget ? "" : (rest[0] ?? "");
      const prompt = (flags.prompt ?? (hasExplicitTarget ? rest.join(" ") : rest.slice(1).join(" "))).trim();
      if (!prompt) return { ok: false, error: "Usage: send (--item <id> | --runtime <id> | --session <id>) --prompt <text>" };
      const resolved = await resolveTarget(ledger, targetToken);
      if ("error" in resolved) return { ok: false, error: resolved.error };
      if (isSelfTarget(ledger, resolved.runtimeId, resolved.sessionId)) {
        return { ok: false, error: "Cannot send to the Orbis Bot session itself" };
      }
      if (!resolved.runtimeId || !resolved.sessionId || !resolved.agentKind) {
        return { ok: false, error: "Target session has no active runtime" };
      }
      const sent = await cb.sendPrompt({
        runtimeId: resolved.runtimeId,
        agentKind: resolved.agentKind,
        sessionId: resolved.sessionId,
        text: prompt,
      });
      if (!sent) return { ok: false, error: "Target session offline" };
      if (resolved.item) {
        this.#cancelAutoRelease(resolved.item.id);
        const meta = internal.itemMeta[resolved.item.id];
        if (meta) {
          delete meta.activeQuestion;
          delete meta.reportedOutcome;
          delete meta.autoReleaseAt;
          await this.#saveInternalState(internal);
        }
        resolved.item.status = "running";
        resolved.item.pendingPrompt = null;
        resolved.item.updatedAt = Date.now();
        await this.#clearPendingNotice(resolved.item.id, "approval");
        ledger.revision += 1;
        await this.#saveLedger(ledger);
        this.#notify(await this.read());
      }
      return { ok: true, text: `Sent follow-up to ${resolved.label}` };
    }

    if (action === "dispatch") {
      const [ledger, internal] = await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
      const afterIds = flags.after
        ? [...new Set(flags.after.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean))]
        : [];
      const prompt = (flags.prompt ?? rest.join(" ")).trim();
      if (!prompt) {
        return { ok: false, error: "Usage: dispatch [--repo <absPath>] [--after <item1,item2>] [--branch <name>] [--keep-open] [--agent <kind>] [--model <id>] [--thinking <level>] --prompt <text>" };
      }

      const byItemId = new Map(ledger.items.map((i) => [i.id, i]));
      const byQueuedId = new Map(internal.queuedDispatches.map((q) => [q.id, q]));
      for (const depId of afterIds) {
        const liveDep = byItemId.get(depId);
        const queuedDep = byQueuedId.get(depId);
        if (!liveDep && !queuedDep) {
          return { ok: false, error: `Unknown dependency item in --after: ${depId}` };
        }
        if (liveDep?.status === "failed") {
          return { ok: false, error: `Dependency item ${depId} has already failed` };
        }
      }

      const firstLiveDep = afterIds.length > 0 ? byItemId.get(afterIds[0]!) : undefined;
      const firstQueuedDep = afterIds.length > 0 ? byQueuedId.get(afterIds[0]!) : undefined;
      const rawRepo = flags.repo?.trim() || firstLiveDep?.repoPath || firstQueuedDep?.repoPath || "";
      if (!rawRepo || !isAbsolute(rawRepo)) {
        return { ok: false, error: "Usage: dispatch --repo <absPath> [--branch <name>] [--after <itemId>] --prompt <text>" };
      }
      const repoPath = resolve(rawRepo);
      const repoOk = await stat(repoPath).then((s) => s.isDirectory(), () => false);
      if (!repoOk) return { ok: false, error: `Directory not found: ${repoPath}` };

      const available = cb.availableAgents();
      const dispatchable = cb.dispatchableAgents ? cb.dispatchableAgents() : available;
      const requested = flags.agent as AgentKind | undefined;
      const agentKind = requested && dispatchable.includes(requested)
        ? requested
        : this.#resolveAgentKind(ledger, available);
      if (!agentKind) return { ok: false, error: "No launchable coding agent available" };

      const branch = flags.branch
        ? sanitizeBranchName(flags.branch)
        : !flags.repo && (firstLiveDep?.branch || firstQueuedDep?.branch)
          ? (firstLiveDep?.branch ?? firstQueuedDep?.branch ?? null)
          : null;
      const inheritCwd = !flags.repo && !flags.branch
        ? (firstLiveDep?.cwd ?? firstQueuedDep?.inheritCwd ?? null)
        : null;
      const worktreeRoot = flags["worktree-root"]?.trim() || null;

      const model = flags.model?.trim();
      const thinking = (flags.thinking ?? flags.effort)?.trim();
      const configuration: SessionConfigurationValues | undefined = model || thinking
        ? { ...(model ? { model } : {}), ...(thinking ? { thinking } : {}) }
        : undefined;
      const keepOpen = flags["keep-open"] === "true";
      const noEnvelope = flags["no-envelope"] === "true";
      const itemId = `item-${randomUUID().slice(0, 8)}`;
      const title = (flags.title?.trim() || prompt.slice(0, 40) || basename(repoPath)).slice(0, 256);

      const allDepsCompleted = afterIds.every((depId) => byItemId.get(depId)?.status === "completed");
      if (afterIds.length > 0 && !allDepsCompleted) {
        if (internal.queuedDispatches.length >= MAX_QUEUED_DISPATCHES) {
          return { ok: false, error: `Too many queued dispatches (max ${MAX_QUEUED_DISPATCHES})` };
        }
        const queued: QueuedDispatchSpec = {
          id: itemId,
          afterIds,
          title,
          repoPath,
          branch,
          worktreeRoot,
          inheritCwd,
          agentKind,
          ...(configuration ? { configuration } : {}),
          keepOpen,
          noEnvelope,
          prompt,
          createdAt: Date.now(),
        };
        internal.queuedDispatches.push(queued);
        ledger.revision += 1;
        await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
        this.#notify(await this.read());
        return {
          ok: true,
          text: `Queued [${queued.id}] (${queued.agentKind}) after ${afterIds.join(", ")}`,
          data: queued,
        };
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
        worktreeRoot,
        inheritCwd,
        agentKind,
        ...(configuration ? { configuration } : {}),
        keepOpen,
        noEnvelope,
        prompt,
        upstreamSummaries,
      });
      ledger.revision += 1;
      await Promise.all([this.#saveInternalState(internal), this.#saveLedger(ledger)]);
      this.#notify(await this.read());
      return {
        ok: true,
        text: `Dispatched [${item.id}] (${item.agentKind}) in ${item.cwd}`,
        data: item,
      };
    }

    return { ok: false, error: `Unknown action: ${action}` };
  }
}

function parseDurationMs(raw: string, defaultUnitMs: number): number {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|sec|m|min|h|hr)?\s*$/i.exec(raw);
  if (!m) throw new BotError(`Invalid duration '${raw}' (examples: 30s, 5m, 2h)`);
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val <= 0) throw new BotError(`Duration must be positive: '${raw}'`);
  const unit = (m[2] ?? "").toLowerCase();
  const mult = unit === "ms"
    ? 1
    : unit === "s" || unit === "sec"
      ? 1_000
      : unit === "m" || unit === "min"
        ? 60_000
        : unit === "h" || unit === "hr"
          ? 3_600_000
          : defaultUnitMs;
  return Math.round(val * mult);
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
  const cleaned = raw.trim().replace(/[^A-Za-z0-9._/-]+/g, "-").replace(/^\/+|\/+$/g, "");
  if (!cleaned || cleaned.includes("..")) throw new BotError("Invalid branch name");
  return cleaned.slice(0, 120);
}

async function ensureGitWorktree(repoPath: string, wtRoot: string, branch: string): Promise<string> {
  const dirName = branch.replace(/\//g, "-");
  const targetDir = resolve(wtRoot, dirName);
  const existing = await stat(targetDir).then((s) => s.isDirectory(), () => false);
  if (existing) return targetDir;
  await mkdir(wtRoot, { recursive: true });
  const hasRef = await execFileAsync("git", ["-C", repoPath, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`])
    .then(() => true, () => false);
  const args = hasRef
    ? ["-C", repoPath, "worktree", "add", targetDir, branch]
    : ["-C", repoPath, "worktree", "add", "-b", branch, targetDir];
  await execFileAsync("git", args);
  return targetDir;
}

async function writeAtomicFile(path: string, content: string, mode: number): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, content, { mode });
  await rename(tmp, path);
}
