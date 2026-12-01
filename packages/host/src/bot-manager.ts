import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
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
import { DEFAULT_BOT_SOUL, renderBotAgentGuides, renderBotCliScript } from "./bot-preamble.js";

const execFileAsync = promisify(execFile);
const LEDGER_FILE = "orbis-bot.json";
const INTERNAL_STATE_FILE = "internal-state.json";
const MAX_ITEMS = 64;
const MAX_PENDING_NOTICES = 32;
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
  kind: "approval" | "settled";
  text: string;
  createdAt: number;
};

type PersistedBotInternalState = {
  version: 1;
  forgotten: ForgottenMemoryEntry[];
  pendingNotices: PendingBotNotice[];
  deliveredBaseline: BotDeliveredBaseline | null;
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
  #callbacks: BotHostCallbacks | undefined;
  #ledgerCache: PersistedBotLedger | undefined;
  #internalCache: PersistedBotInternalState | undefined;
  #flushingNotices = false;
  readonly #lastOwnerPrompts = new Map<string, string>();
  readonly #repoRootCache = new Map<string, string | null>();
  readonly #listeners = new Set<(snapshot: HostBotSnapshot) => void>();

  constructor(stateDir: string) {
    this.#stateDir = resolve(stateDir);
    this.#ledgerPath = join(this.#stateDir, LEDGER_FILE);
    this.#internalStatePath = join(this.#stateDir, "bot", INTERNAL_STATE_FILE);
    this.#homeDir = join(this.#stateDir, "bot", "home");
    this.#soulPath = join(this.#homeDir, "SOUL.md");
    this.#memoryPath = join(this.#homeDir, "MEMORY.md");
    this.#binPath = join(this.#homeDir, "bin", "orbis-bot");
  }

  get homeDir(): string {
    return this.#homeDir;
  }

  attachHost(callbacks: BotHostCallbacks | undefined): void {
    this.#callbacks = callbacks;
  }

  async warmup(): Promise<void> {
    await Promise.all([this.#loadLedger(), this.#loadInternalState()]);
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
        name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 128) : "Orbis Bot",
        agentKind: typeof raw.agentKind === "string" ? (raw.agentKind as AgentKind) : null,
        spawnMode: raw.spawnMode === "tui" || raw.spawnMode === "headless" ? raw.spawnMode : "auto",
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
        name: "Orbis Bot",
        agentKind: null,
        spawnMode: "auto",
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
                && (n.kind === "approval" || n.kind === "settled")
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
      this.#internalCache = { version: 1, forgotten, pendingNotices, deliveredBaseline };
    } catch {
      this.#internalCache = { version: 1, forgotten: [], pendingNotices: [], deliveredBaseline: null };
    }
    return this.#internalCache;
  }

  async #saveInternalState(state: PersistedBotInternalState): Promise<void> {
    this.#internalCache = state;
    await writeAtomicFile(this.#internalStatePath, `${JSON.stringify(state, null, 2)}\n`, 0o600);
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
    const ledger = await this.#loadLedger();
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
    return {
      revision: ledger.revision,
      enabled: ledger.enabled,
      allowApprovalDelegation: ledger.allowApprovalDelegation,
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
    };
  }

  async configure(
    patch: {
      expectedRevision?: number;
      enabled?: boolean;
      allowApprovalDelegation?: boolean;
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
    if (patch.name !== undefined && patch.name.trim() && patch.name.trim() !== ledger.name) {
      ledger.name = patch.name.trim().slice(0, 128);
      changed = true;
    }
    if (patch.agentKind !== undefined && patch.agentKind !== ledger.agentKind) {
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
    const snapshot = await this.read();
    this.#notify(snapshot);
    return { status: "applied", snapshot };
  }

  async resetSession(): Promise<{ status: HostBotResultStatus; snapshot: HostBotSnapshot }> {
    const ledger = await this.#loadLedger();
    if (ledger.sessionId === null && ledger.runtimeId === null) {
      return { status: "unchanged", snapshot: await this.read() };
    }
    if (ledger.sessionId) this.#lastOwnerPrompts.delete(ledger.sessionId);
    ledger.sessionId = null;
    ledger.runtimeId = null;
    ledger.revision += 1;
    await this.#saveLedger(ledger);
    const internal = await this.#loadInternalState();
    internal.deliveredBaseline = null;
    await this.#saveInternalState(internal);
    const snapshot = await this.read();
    this.#notify(snapshot);
    return { status: "applied", snapshot };
  }

  async dismissItem(input: { itemId?: string; clearCompleted?: boolean }): Promise<{ status: HostBotResultStatus; snapshot: HostBotSnapshot }> {
    const ledger = await this.#loadLedger();
    const before = ledger.items.length;
    const removedIds = new Set<string>();
    const kept: BotDispatchItem[] = [];
    for (const item of ledger.items) {
      const shouldRemove = input.clearCompleted
        ? item.status === "completed" || item.status === "failed"
        : Boolean(input.itemId && item.id === input.itemId);
      if (shouldRemove) {
        removedIds.add(item.id);
        if (item.status === "completed" || item.status === "failed") {
          await appendJournalEntry(this.#homeDir, item).catch(() => false);
        }
      } else {
        kept.push(item);
      }
    }
    ledger.items = kept;
    if (ledger.items.length === before) return { status: "unchanged", snapshot: await this.read() };
    if (removedIds.size > 0) {
      const internal = await this.#loadInternalState();
      const beforeNotices = internal.pendingNotices.length;
      internal.pendingNotices = internal.pendingNotices.filter((n) => !removedIds.has(n.itemId));
      if (internal.pendingNotices.length !== beforeNotices) await this.#saveInternalState(internal);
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
    if (activated.sessionId) {
      if (rawPrompt) this.#lastOwnerPrompts.set(activated.sessionId, rawPrompt);
      if (startedFreshSession || rawPrompt !== undefined || !internal.deliveredBaseline || internal.deliveredBaseline.sessionId !== activated.sessionId) {
        internal.deliveredBaseline = await this.#captureBaseline(activated.sessionId, ledger);
        await this.#saveInternalState(internal);
      }
    }
    if (cb.runtimeStatus(ledger.runtimeId, ledger.sessionId) === "idle" && !rawPrompt) {
      await this.#flushPendingNotices(ledger);
    }
    const snapshot = await this.read();
    this.#notify(snapshot);
    return { status: "applied", activated, snapshot };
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

  async #clearPendingNotice(itemId: string, kind?: "approval" | "settled"): Promise<void> {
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
    if (this.#flushingNotices) return;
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

  #formatSettledNotice(item: BotDispatchItem): string {
    const outcome = item.status === "completed" ? "已完成" : "执行异常";
    const summaryLine = item.summary ? `\n结果摘要：${item.summary}` : "";
    return `[Orbis Bot 子会话回执] 任务「${item.title}」（${item.id}，目录 ${item.cwd}）${outcome}。${summaryLine}\n如需核对细节可先运行 \`./bin/orbis-bot read --item ${item.id}\`，然后用一两句简洁的话向用户汇报结论（若有阻塞或待拍板项请一并给出简短选项）。`;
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
    const ledger = await this.#loadLedger();
    if (
      ledger.runtimeId === update.runtimeId
      || (update.sessionId && ledger.sessionId === update.sessionId)
      || (update.cwd === this.#homeDir && !ledger.runtimeId)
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
    const prevStatus = item.status;
    const prevPrompt = item.pendingPrompt;
    let changed = false;
    if (item.runtimeId !== update.runtimeId) { item.runtimeId = update.runtimeId; changed = true; }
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
    if (update.lastAssistantSummary && update.lastAssistantSummary.slice(0, 1024) !== item.summary) {
      item.summary = update.lastAssistantSummary.slice(0, 1024);
      changed = true;
    }
    if (!changed) return;
    item.updatedAt = Date.now();
    ledger.revision += 1;
    await this.#saveLedger(ledger);
    const snapshot = await this.read();
    this.#notify(snapshot);

    if (item.status === "needs_you" && item.pendingPrompt && item.pendingPrompt !== prevPrompt) {
      await this.#enqueueNotice(ledger, {
        itemId: item.id,
        kind: "approval",
        text: this.#formatApprovalNotice(ledger, item),
        createdAt: item.updatedAt,
      });
      return;
    }
    if (prevStatus === "needs_you" && item.status === "running" && !item.pendingPrompt) {
      await this.#clearPendingNotice(item.id, "approval");
      return;
    }
    if ((item.status === "completed" || item.status === "failed") && prevStatus !== item.status) {
      await appendJournalEntry(this.#homeDir, item).catch(() => false);
      await this.#enqueueNotice(ledger, {
        itemId: item.id,
        kind: "settled",
        text: this.#formatSettledNotice(item),
        createdAt: item.updatedAt,
      });
    }
  }

  async handleLoopbackRpc(body: unknown): Promise<{ ok: boolean; text?: string; error?: string; data?: unknown }> {
    const req = body && typeof body === "object" ? (body as { action?: unknown; flags?: Record<string, string>; rest?: string[] }) : {};
    const action = typeof req.action === "string" ? req.action : "status";
    const flags = req.flags && typeof req.flags === "object" ? req.flags : {};
    const rest = Array.isArray(req.rest) ? req.rest.map(String) : [];
    const cb = this.#callbacks;
    if (!cb) return { ok: false, error: "Service unavailable" };

    if (action === "status") {
      const snap = await this.read();
      const lines = [
        `${snap.name}: ${snap.status} (agent=${snap.agentKind ?? "none"}, running=${snap.runningCount}, needs_you=${snap.needsYouCount})`,
        ...snap.items.map((i) => `- [${i.id}] ${i.title} | ${i.status} | ${i.agentKind} | ${i.cwd}`),
      ];
      return { ok: true, text: lines.join("\n"), data: snap };
    }
    if (action === "sessions") {
      const sessions = await cb.listSessions();
      const lines = sessions.length === 0
        ? ["No sessions"]
        : sessions.slice(0, 30).map((s) => `- ${s.agentKind} | ${s.status} | ${s.cwd} | ${s.title} (${s.sessionId})`);
      return { ok: true, text: lines.join("\n"), data: sessions };
    }
    if (action === "look-around") {
      const ledger = await this.#loadLedger();
      const [snap, sessions, repos] = await Promise.all([
        this.read(),
        cb.listSessions(),
        this.#discoverRepositories(ledger),
      ]);
      const externalSessions = sessions.filter(
        (s) => s.cwd !== this.#homeDir && (!ledger.runtimeId || s.runtimeId !== ledger.runtimeId),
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
        `[Look Around - 只读巡检] 待审批=${approvals.length}，运行中任务=${runningItems.length}，异常任务=${failedItems.length}，外部未纳管会话=${untrackedSessions.length}，已知仓库=${repos.length}`,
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
      if (approvals.length === 0 && needsYouItems.length === 0 && failedItems.length === 0 && runningItems.length === 0 && untrackedSessions.length === 0) {
        lines.push("当前没有待审批、异常或活跃任务。");
      }
      return {
        ok: true,
        text: lines.join("\n"),
        data: { approvals, needsYouItems, runningItems, failedItems, untrackedSessions, repos },
      };
    }
    if (action === "repos") {
      const ledger = await this.#loadLedger();
      const repos = await this.#discoverRepositories(ledger);
      return { ok: true, text: repos.length ? repos.join("\n") : "No repositories", data: repos };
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
        resolved.item.runtimeId = null;
        resolved.item.pendingPrompt = null;
        if (resolved.item.status === "running" || resolved.item.status === "needs_you") {
          resolved.item.status = "completed";
        }
        resolved.item.summary = resolved.item.summary || "已由总管关闭";
        resolved.item.updatedAt = Date.now();
        await this.#clearPendingNotice(resolved.item.id);
        await appendJournalEntry(this.#homeDir, resolved.item).catch(() => false);
        ledger.revision += 1;
        await this.#saveLedger(ledger);
        this.#notify(await this.read());
      }
      return { ok: true, text: `Closed ${resolved.label}` };
    }

    if (action === "send") {
      const ledger = await this.#loadLedger();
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
      const ledger = await this.#loadLedger();
      const repoPath = resolve(flags.repo ?? "");
      const prompt = (flags.prompt ?? rest.join(" ")).trim();
      if (!flags.repo || !isAbsolute(flags.repo) || !prompt) {
        return { ok: false, error: "Usage: dispatch --repo <absPath> [--branch <name>] [--agent <kind>] [--model <id>] [--thinking <level>] --prompt <text>" };
      }
      const repoOk = await stat(repoPath).then((s) => s.isDirectory(), () => false);
      if (!repoOk) return { ok: false, error: `Directory not found: ${repoPath}` };
      const available = cb.availableAgents();
      const requested = flags.agent as AgentKind | undefined;
      const agentKind = requested && available.includes(requested)
        ? requested
        : this.#resolveAgentKind(ledger, available);
      if (!agentKind) return { ok: false, error: "No launchable coding agent available" };
      const branch = flags.branch ? sanitizeBranchName(flags.branch) : null;
      let targetCwd = repoPath;
      if (branch) {
        const wtRoot = flags["worktree-root"]?.trim() || ledger.worktreeRoot || join(dirname(repoPath), "worktrees");
        targetCwd = await ensureGitWorktree(repoPath, wtRoot, branch);
      }
      const model = flags.model?.trim();
      const thinking = (flags.thinking ?? flags.effort)?.trim();
      const configuration: SessionConfigurationValues | undefined = model || thinking
        ? { ...(model ? { model } : {}), ...(thinking ? { thinking } : {}) }
        : undefined;
      const activated = await cb.activateSession({
        target: { type: "new", agentKind, cwd: targetCwd },
        spawnMode: ledger.spawnMode,
        prompt,
        ...(configuration ? { configuration } : {}),
      });
      const now = Date.now();
      const item: BotDispatchItem = {
        id: `item-${randomUUID().slice(0, 8)}`,
        title: (flags.title?.trim() || prompt.slice(0, 40) || basename(targetCwd)).slice(0, 256),
        repoPath,
        cwd: targetCwd,
        branch,
        agentKind: activated.agentKind,
        sessionId: activated.sessionId,
        runtimeId: activated.runtimeId,
        status: "running",
        summary: null,
        pendingPrompt: null,
        createdAt: now,
        updatedAt: now,
      };
      ledger.items = [item, ...ledger.items].slice(0, MAX_ITEMS);
      ledger.revision += 1;
      await this.#saveLedger(ledger);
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
