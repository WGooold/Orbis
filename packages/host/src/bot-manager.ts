import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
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
import { DEFAULT_BOT_SOUL, renderBotAgentGuides, renderBotCliScript } from "./bot-preamble.js";

const execFileAsync = promisify(execFile);
const LEDGER_FILE = "orbis-bot.json";
const MAX_ITEMS = 64;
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
  readonly #homeDir: string;
  readonly #soulPath: string;
  readonly #memoryPath: string;
  readonly #binPath: string;
  #callbacks: BotHostCallbacks | undefined;
  #ledgerCache: PersistedBotLedger | undefined;
  readonly #listeners = new Set<(snapshot: HostBotSnapshot) => void>();

  constructor(stateDir: string) {
    this.#stateDir = resolve(stateDir);
    this.#ledgerPath = join(this.#stateDir, LEDGER_FILE);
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

  async #readHomeFiles(): Promise<{ soul: string; memory: string }> {
    const soul = await readFile(this.#soulPath, "utf8").catch(() => DEFAULT_BOT_SOUL);
    const memory = await readFile(this.#memoryPath, "utf8").catch(() => "");
    return { soul, memory };
  }

  #resolveAgentKind(ledger: PersistedBotLedger, available: readonly AgentKind[]): AgentKind | null {
    if (ledger.agentKind && available.includes(ledger.agentKind)) return ledger.agentKind;
    for (const candidate of PREFERRED_BOT_AGENTS) {
      if (available.includes(candidate)) return candidate;
    }
    return available[0] ?? ledger.agentKind;
  }

  async ensureHome(): Promise<{ soul: string; memory: string }> {
    const ledger = await this.#loadLedger();
    const available = this.#callbacks?.availableAgents() ?? [];
    const agentKind = this.#resolveAgentKind(ledger, available);
    await mkdir(dirname(this.#binPath), { recursive: true, mode: 0o700 });
    const soulExists = await stat(this.#soulPath).then((s) => s.isFile(), () => false);
    if (!soulExists) await writeAtomicFile(this.#soulPath, `${DEFAULT_BOT_SOUL}\n`, 0o600);
    const memExists = await stat(this.#memoryPath).then((s) => s.isFile(), () => false);
    if (!memExists) await writeAtomicFile(this.#memoryPath, "", 0o600);
    await writeAtomicFile(this.#binPath, renderBotCliScript(), 0o700);
    await chmod(this.#binPath, 0o700);
    const files = await this.#readHomeFiles();
    const guides = `${renderBotAgentGuides({
      name: ledger.name,
      agentKind,
      worktreeRoot: ledger.worktreeRoot,
      allowApprovalDelegation: ledger.allowApprovalDelegation,
      soul: files.soul,
      memory: files.memory,
    })}\n`;
    await writeAtomicFile(join(this.#homeDir, "AGENTS.md"), guides, 0o600);
    await writeAtomicFile(join(this.#homeDir, "CLAUDE.md"), guides, 0o600);
    return files;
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

  async configure(patch: {
    expectedRevision?: number;
    enabled?: boolean;
    allowApprovalDelegation?: boolean;
    name?: string;
    agentKind?: AgentKind;
    spawnMode?: BotSpawnMode;
    worktreeRoot?: string | null;
    soul?: string;
    memory?: string;
  }): Promise<{ status: HostBotResultStatus; message?: string; snapshot: HostBotSnapshot }> {
    const ledger = await this.#loadLedger();
    if (patch.expectedRevision !== undefined && patch.expectedRevision !== ledger.revision) {
      return { status: "conflict", message: "总管配置已在其他端更新", snapshot: await this.read() };
    }
    await this.ensureHome();
    const currentFiles = await this.#readHomeFiles();
    let changed = false;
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
      await writeAtomicFile(this.#memoryPath, patch.memory, 0o600);
      changed = true;
    }
    if (!changed) return { status: "unchanged", snapshot: await this.read() };
    ledger.revision += 1;
    await this.#saveLedger(ledger);
    await this.ensureHome();
    const snapshot = await this.read();
    this.#notify(snapshot);
    return { status: "applied", snapshot };
  }

  async resetSession(): Promise<{ status: HostBotResultStatus; snapshot: HostBotSnapshot }> {
    const ledger = await this.#loadLedger();
    if (ledger.sessionId === null && ledger.runtimeId === null) {
      return { status: "unchanged", snapshot: await this.read() };
    }
    ledger.sessionId = null;
    ledger.runtimeId = null;
    ledger.revision += 1;
    await this.#saveLedger(ledger);
    const snapshot = await this.read();
    this.#notify(snapshot);
    return { status: "applied", snapshot };
  }

  async dismissItem(input: { itemId?: string; clearCompleted?: boolean }): Promise<{ status: HostBotResultStatus; snapshot: HostBotSnapshot }> {
    const ledger = await this.#loadLedger();
    const before = ledger.items.length;
    if (input.clearCompleted) {
      ledger.items = ledger.items.filter((i) => i.status !== "completed" && i.status !== "failed");
    } else if (input.itemId) {
      ledger.items = ledger.items.filter((i) => i.id !== input.itemId);
    }
    if (ledger.items.length === before) return { status: "unchanged", snapshot: await this.read() };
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
    const prompt = input.prompt?.trim() ? input.prompt.trim() : undefined;
    if (ledger.runtimeId && ledger.sessionId && cb.runtimeStatus(ledger.runtimeId, ledger.sessionId) !== "offline") {
      if (prompt) await cb.sendPrompt({ runtimeId: ledger.runtimeId, agentKind, sessionId: ledger.sessionId, text: prompt });
      const activated = { agentKind, sessionId: ledger.sessionId, runtimeId: ledger.runtimeId };
      return { status: "applied", activated, snapshot: await this.read() };
    }
    let activated: HostBotActivatedTarget;
    try {
      if (ledger.sessionId) {
        try {
          activated = await cb.activateSession({ target: { type: "resume", agentKind, sessionId: ledger.sessionId }, spawnMode, ...(prompt !== undefined ? { prompt } : {}) });
        } catch {
          activated = await cb.activateSession({ target: { type: "new", agentKind, cwd: this.#homeDir }, spawnMode, ...(prompt !== undefined ? { prompt } : {}) });
        }
      } else {
        activated = await cb.activateSession({ target: { type: "new", agentKind, cwd: this.#homeDir }, spawnMode, ...(prompt !== undefined ? { prompt } : {}) });
      }
    } catch (error) {
      return { status: "error", message: error instanceof Error ? error.message : String(error), snapshot: await this.read() };
    }
    ledger.agentKind = activated.agentKind;
    ledger.sessionId = activated.sessionId;
    ledger.runtimeId = activated.runtimeId;
    ledger.revision += 1;
    await this.#saveLedger(ledger);
    const snapshot = await this.read();
    this.#notify(snapshot);
    return { status: "applied", activated, snapshot };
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
    if (ledger.runtimeId === update.runtimeId || (update.sessionId && ledger.sessionId === update.sessionId) || (update.cwd === this.#homeDir && !ledger.runtimeId)) {
      if (update.sessionId && !ledger.sessionId) ledger.sessionId = update.sessionId;
      if (ledger.runtimeId !== update.runtimeId) {
        ledger.runtimeId = update.runtimeId;
        await this.#saveLedger(ledger);
      }
      this.#notify(await this.read());
      return;
    }
    const item = ledger.items.find(
      (entry) => entry.runtimeId === update.runtimeId || (update.sessionId && entry.sessionId === update.sessionId) || (!entry.runtimeId && update.cwd === entry.cwd),
    );
    if (!item) return;
    const prevStatus = item.status;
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
    if ((item.status === "completed" || item.status === "failed") && prevStatus !== item.status) {
      await this.#notifyBotOfSettledItem(ledger, item);
    }
  }

  async #notifyBotOfSettledItem(ledger: PersistedBotLedger, item: BotDispatchItem): Promise<void> {
    const cb = this.#callbacks;
    if (!cb || !ledger.enabled || !ledger.runtimeId || !ledger.sessionId || !ledger.agentKind) return;
    if (cb.runtimeStatus(ledger.runtimeId, ledger.sessionId) !== "idle") return;
    const outcome = item.status === "completed" ? "已完成" : "执行异常";
    const summaryLine = item.summary ? `\n结果摘要：${item.summary}` : "";
    const text = `[Orbis Bot 子会话回执] 任务「${item.title}」（${item.id}，目录 ${item.cwd}）${outcome}。${summaryLine}\n如需核对细节可先运行 \`./bin/orbis-bot read --item ${item.id}\`，然后用一两句简洁的话向用户汇报结论（若有阻塞或待拍板项请一并给出简短选项）。`;
    await cb.sendPrompt({ runtimeId: ledger.runtimeId, agentKind: ledger.agentKind, sessionId: ledger.sessionId, text }).catch(() => false);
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
      const snap = await this.read();
      const sessions = await cb.listSessions();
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
        `[Look Around - 只读巡检] 待审批=${approvals.length}，运行中任务=${runningItems.length}，异常任务=${failedItems.length}，外部未纳管会话=${untrackedSessions.length}`,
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
      if (approvals.length === 0 && needsYouItems.length === 0 && failedItems.length === 0 && runningItems.length === 0 && untrackedSessions.length === 0) {
        lines.push("当前没有待审批、异常或活跃任务。");
      }
      return {
        ok: true,
        text: lines.join("\n"),
        data: { approvals, needsYouItems, runningItems, failedItems, untrackedSessions },
      };
    }
    if (action === "repos") {
      const sessions = await cb.listSessions();
      const repos = [...new Set(sessions.map((s) => s.cwd).filter((c) => c && c !== this.#homeDir))].slice(0, 50);
      return { ok: true, text: repos.length ? repos.join("\n") : "No repositories", data: repos };
    }
    if (action === "memory") {
      await this.ensureHome();
      const sub = rest[0] || "show";
      const cur = await readFile(this.#memoryPath, "utf8").catch(() => "");
      if (sub === "add") {
        const fact = (flags.fact ?? rest.slice(1).join(" ")).trim();
        if (!fact) return { ok: false, error: "Missing fact" };
        const day = new Date().toISOString().slice(0, 10);
        await this.configure({ memory: `${cur.trimEnd()}${cur.trim() ? "\n" : ""}- ${day}: ${fact}\n` });
        return { ok: true, text: `Saved: ${fact}` };
      }
      if (sub === "forget") {
        const key = (flags.fact ?? rest.slice(1).join(" ")).trim();
        if (!key) return { ok: false, error: "Missing keyword" };
        const kept = cur.split(/\r?\n/).filter((l) => !l.includes(key)).join("\n");
        await this.configure({ memory: kept ? `${kept.trimEnd()}\n` : "" });
        return { ok: true, text: `Removed: ${key}` };
      }
      return { ok: true, text: cur || "(empty)" };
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
