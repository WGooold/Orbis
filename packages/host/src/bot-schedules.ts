import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, realpathSync as nodeRealpathSync, statSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type {
  AgentKind,
  BotSchedule,
  BotScheduleActionKind,
  BotSchedulePreset,
  BotScheduleRun,
  BotScheduleRunStatus,
  BotScheduleRunTrigger,
  BotScheduleTriggerKind,
  BotScheduleUpsertInput,
  BotScheduleWorktreeMode,
} from "@orbis/protocol";
import { BotError } from "./bot-error.js";
import { WAKE_SETTLE_MS, watchBackgroundRun, type BackgroundRunPower } from "./bot-power.js";
import {
  buildExpressionFromPreset,
  classifyRecurringExpression,
  isKnownTimeZone,
  latestScheduleOccurrenceAtOrBefore,
  nextScheduleOccurrenceAfter,
  normalizeTimeZone,
  resolveDefaultTimeZone,
  validateRecurringExpression,
  type RecurringSchedulePreset,
} from "./bot-schedule-calendar.js";

const realpathSync = (p: string): string => (nodeRealpathSync.native ?? nodeRealpathSync)(p);

export const SCHEDULES_FILE_NAME = "schedules.json";
export const MAX_SCHEDULES_PER_BOT = 32;
export const MAX_PERSISTED_RUNS_PER_SCHEDULE = 20;
export const MAX_WIRE_RUNS_PER_SCHEDULE = 10;
export const DEFAULT_MISSED_RUN_GRACE_MINUTES = 120;
export const DEFAULT_PRECHECK_TIMEOUT_SECONDS = 60;
export const DEFAULT_COMMAND_TIMEOUT_SECONDS = 300;
export const MAX_CONSECUTIVE_SCHEDULE_FAILURES = 5;
export const AUTO_DISABLED_REASON_CONSECUTIVE_FAILURES = "连续失败已自动暂停";
export const CRASH_RECOVERY_RUN_SUMMARY = "Host 重启中断";
export const SCHEDULE_TICK_INTERVAL_MS = 60_000;
export const SHORT_TIMER_WINDOW_MS = 60_000;
export const WAKE_GATE_CREDIT_CAP_MS = WAKE_SETTLE_MS + 60_000;
const WAKE_GATE_RETRY_MS = 5_000;
const MAX_SUMMARY_CHARS = 512;

export interface PersistedBotSchedule {
  id: string;
  name: string;
  enabled: boolean;
  triggerKind: BotScheduleTriggerKind;
  expression: string | null;
  onceAt: number | null;
  timezone: string;
  preset: BotSchedulePreset;
  hour?: number;
  minute?: number;
  dayOfWeek?: number;
  deleteAfterRun?: boolean;
  actionKind: BotScheduleActionKind;
  prompt?: string | null;
  command?: string | null;
  cwd?: string | null;
  agentKind?: AgentKind | null;
  model?: string | null;
  thinking?: string | null;
  worktreeMode?: BotScheduleWorktreeMode;
  readOnly?: boolean;
  timeoutSeconds?: number;
  notifyOnFailure?: boolean;
  precheckCommand?: string | null;
  precheckCwd?: string | null;
  precheckTimeoutSeconds?: number;
  missedRunGraceMinutes?: number;
  nextRunAt: number | null;
  lastRunAt?: number | null;
  lastRunStatus?: BotScheduleRunStatus | null;
  consecutiveFailures?: number;
  autoDisabledReason?: string | null;
  runs: BotScheduleRun[];
  createdAt: number;
  updatedAt: number;
}

interface PersistedSchedulesFile {
  version: 1;
  schedules: PersistedBotSchedule[];
}

export interface BotScheduleForemanOutcome {
  ok: boolean;
  summary?: string | null;
  error?: string;
}

export interface BotScheduleWorkerOutcome {
  ok: boolean;
  summary?: string | null;
  error?: string;
  itemId?: string | null;
  sessionId?: string | null;
}

export interface BotScheduleFailureNotice {
  schedule: BotSchedule;
  kind: "command_failed" | "circuit_breaker";
  summary: string;
  exitCode?: number | null;
}

export interface BotSchedulesDeps {
  botHomeDir: string;
  power: BackgroundRunPower;
  now?: () => number;
  isBotEnabled?: () => Promise<boolean> | boolean;
  getProjectDirs: () => Promise<readonly string[]> | readonly string[];
  isPathWithinProjectScope: (candidatePath: string) => Promise<boolean> | boolean;
  runForemanAction: (schedule: BotSchedule) => Promise<BotScheduleForemanOutcome>;
  runWorkerAction: (schedule: BotSchedule) => Promise<BotScheduleWorkerOutcome>;
  notifyFailure?: (notice: BotScheduleFailureNotice) => Promise<void>;
  onChanged?: () => void;
}

export interface BotSchedulePatchInput {
  name?: string;
  enabled?: boolean;
  triggerKind?: BotScheduleTriggerKind;
  expression?: string | null;
  onceAt?: number | null;
  timezone?: string;
  preset?: BotSchedulePreset;
  hour?: number;
  minute?: number;
  dayOfWeek?: number;
  deleteAfterRun?: boolean;
  actionKind?: BotScheduleActionKind;
  prompt?: string | null;
  command?: string | null;
  cwd?: string | null;
  agentKind?: AgentKind | null;
  model?: string | null;
  thinking?: string | null;
  worktreeMode?: BotScheduleWorktreeMode;
  readOnly?: boolean;
  timeoutSeconds?: number;
  notifyOnFailure?: boolean;
  precheckCommand?: string | null;
  precheckCwd?: string | null;
  precheckTimeoutSeconds?: number;
  missedRunGraceMinutes?: number;
}

export function canonicalizeExistingPath(candidatePath: string): string {
  const abs = resolve(candidatePath);
  const parts: string[] = [];
  let current = abs;
  while (true) {
    try {
      const real = realpathSync(current);
      return parts.length > 0 ? join(real, ...parts.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) {
        return abs;
      }
      parts.push(basename(current));
      current = parent;
    }
  }
}

export function isCanonicalPathWithinRoots(
  candidatePath: string,
  roots: readonly string[],
): boolean {
  if (roots.length === 0) return true;
  if (!candidatePath || !isAbsolute(candidatePath)) return false;
  const canonCandidate = canonicalizeExistingPath(candidatePath);
  for (const root of roots) {
    if (!root) continue;
    const canonRoot = canonicalizeExistingPath(root);
    if (
      canonCandidate === canonRoot ||
      canonCandidate.startsWith(canonRoot.endsWith(sep) ? canonRoot : `${canonRoot}${sep}`)
    ) {
      return true;
    }
  }
  return false;
}

function killProcessTree(pid: number): void {
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/F", "/T", "/PID", String(pid)], {
        stdio: "ignore",
        detached: true,
        windowsHide: true,
      }).unref();
    } catch {
      // Ignore if already exited
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Ignore if already exited
    }
  }
}

import { stripVTControlCharacters } from "node:util";

function stripAnsi(input: string): string {
  return stripVTControlCharacters(input);
}

function tailSummary(raw: string, maxChars = MAX_SUMMARY_CHARS): string {
  const cleaned = stripAnsi(raw).replace(/\r\n/g, "\n").trim();
  if (!cleaned) return "";
  return cleaned.length <= maxChars ? cleaned : cleaned.slice(-maxChars);
}

interface ShellRunResult {
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  outputTail: string;
  spawnError?: string;
}

function executeShellCommand(params: {
  command: string;
  cwd: string;
  timeoutSeconds: number;
  registerAbort: (abortFn: () => void) => () => void;
}): Promise<ShellRunResult> {
  return new Promise((resolvePromise) => {
    if (!existsSync(params.cwd) || !statSync(params.cwd).isDirectory()) {
      resolvePromise({
        exitCode: -1,
        timedOut: false,
        aborted: false,
        outputTail: "",
        spawnError: `工作目录不存在: ${params.cwd}`,
      });
      return;
    }

    const isWin = process.platform === "win32";
    const shell = isWin ? process.env.ComSpec || "cmd.exe" : "/bin/sh";
    const args = isWin ? ["/d", "/s", "/c", `"${params.command}"`] : ["-c", params.command];

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(shell, args, {
        cwd: params.cwd,
        env: {
          ...process.env,
          CI: "1",
          GIT_TERMINAL_PROMPT: "0",
        },
        detached: !isWin,
        windowsVerbatimArguments: isWin,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      resolvePromise({
        exitCode: -1,
        timedOut: false,
        aborted: false,
        outputTail: "",
        spawnError: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const maxRetainedBytes = 16 * 1024;
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const pushChunk = (chunk: Buffer) => {
      totalBytes += chunk.length;
      chunks.push(chunk);
      while (totalBytes > maxRetainedBytes && chunks.length > 1) {
        const dropped = chunks.shift()!;
        totalBytes -= dropped.length;
      }
    };

    child.stdout?.on("data", pushChunk);
    child.stderr?.on("data", pushChunk);

    const terminate = () => {
      if (child.pid !== undefined) {
        killProcessTree(child.pid);
      } else {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    };

    const unregisterAbort = params.registerAbort(() => {
      if (settled) return;
      aborted = true;
      terminate();
    });

    const timeoutMs = Math.max(1_000, Math.floor(params.timeoutSeconds * 1000));
    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      terminate();
    }, timeoutMs);
    timer.unref?.();

    const finish = (exitCode: number | null, spawnError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unregisterAbort();
      const raw = chunks.length > 0 ? Buffer.concat(chunks).toString("utf8") : "";
      resolvePromise({
        exitCode,
        timedOut,
        aborted,
        outputTail: tailSummary(raw),
        ...(spawnError ? { spawnError } : {}),
      });
    };

    child.once("error", (err) => {
      finish(-1, err instanceof Error ? err.message : String(err));
    });
    child.once("close", (code) => {
      finish(code);
    });
  });
}

function toWireRun(run: BotScheduleRun): BotScheduleRun {
  return {
    runId: run.runId,
    trigger: run.trigger,
    status: run.status,
    scheduledFor: run.scheduledFor,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    ...(run.summary !== undefined ? { summary: run.summary ? run.summary.slice(0, MAX_SUMMARY_CHARS) : run.summary } : {}),
    ...(run.itemId !== undefined ? { itemId: run.itemId } : {}),
    ...(run.sessionId !== undefined ? { sessionId: run.sessionId } : {}),
    ...(run.exitCode !== undefined ? { exitCode: run.exitCode } : {}),
  };
}

export function toWireSchedule(item: PersistedBotSchedule): BotSchedule {
  const sortedRuns = [...item.runs]
    .sort((a, b) => b.startedAt - a.startedAt)
    .slice(0, MAX_WIRE_RUNS_PER_SCHEDULE)
    .map(toWireRun);

  return {
    id: item.id,
    name: item.name,
    enabled: item.enabled,
    triggerKind: item.triggerKind,
    expression: item.expression,
    onceAt: item.onceAt,
    timezone: item.timezone,
    preset: item.preset,
    ...(item.hour !== undefined ? { hour: item.hour } : {}),
    ...(item.minute !== undefined ? { minute: item.minute } : {}),
    ...(item.dayOfWeek !== undefined ? { dayOfWeek: item.dayOfWeek } : {}),
    ...(item.deleteAfterRun !== undefined ? { deleteAfterRun: item.deleteAfterRun } : {}),
    actionKind: item.actionKind,
    ...(item.prompt !== undefined ? { prompt: item.prompt } : {}),
    ...(item.command !== undefined ? { command: item.command } : {}),
    ...(item.cwd !== undefined ? { cwd: item.cwd } : {}),
    ...(item.agentKind !== undefined ? { agentKind: item.agentKind } : {}),
    ...(item.model !== undefined ? { model: item.model } : {}),
    ...(item.thinking !== undefined ? { thinking: item.thinking } : {}),
    ...(item.worktreeMode !== undefined ? { worktreeMode: item.worktreeMode } : {}),
    ...(item.readOnly !== undefined ? { readOnly: item.readOnly } : {}),
    ...(item.timeoutSeconds !== undefined ? { timeoutSeconds: item.timeoutSeconds } : {}),
    ...(item.notifyOnFailure !== undefined ? { notifyOnFailure: item.notifyOnFailure } : {}),
    ...(item.precheckCommand !== undefined ? { precheckCommand: item.precheckCommand } : {}),
    ...(item.precheckCwd !== undefined ? { precheckCwd: item.precheckCwd } : {}),
    ...(item.precheckTimeoutSeconds !== undefined
      ? { precheckTimeoutSeconds: item.precheckTimeoutSeconds }
      : {}),
    ...(item.missedRunGraceMinutes !== undefined
      ? { missedRunGraceMinutes: item.missedRunGraceMinutes }
      : {}),
    nextRunAt: item.nextRunAt,
    ...(item.lastRunAt !== undefined ? { lastRunAt: item.lastRunAt } : {}),
    ...(item.lastRunStatus !== undefined ? { lastRunStatus: item.lastRunStatus } : {}),
    ...(item.consecutiveFailures !== undefined
      ? { consecutiveFailures: item.consecutiveFailures }
      : {}),
    ...(item.autoDisabledReason !== undefined
      ? { autoDisabledReason: item.autoDisabledReason }
      : {}),
    recentRuns: sortedRuns,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

async function writeAtomicJson(filePath: string, payload: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(tmpPath, filePath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (
        process.platform === "win32" &&
        (code === "EPERM" || code === "EBUSY" || code === "EACCES") &&
        attempt < 5
      ) {
        await new Promise((r) => setTimeout(r, 30 * (attempt + 1)));
        continue;
      }
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}

function assertBoundedInt(
  value: number | undefined,
  min: number,
  max: number,
  label: string,
): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new BotError(`${label} 必须是 ${min} 到 ${max} 之间的整数`);
  }
  return value;
}

export class BotSchedulesManager {
  readonly #deps: BotSchedulesDeps;
  readonly #filePath: string;
  readonly #scheduledWakeContext = new AsyncLocalStorage<boolean>();
  #activeScheduledForemanWakeDepth = 0;

  #loaded = false;
  #loading: Promise<void> | null = null;
  #schedules: PersistedBotSchedule[] = [];
  #writeChain: Promise<void> = Promise.resolve();
  #claimChain: Promise<void> = Promise.resolve();

  #intervalTimer: ReturnType<typeof setInterval> | null = null;
  #shortTimer: ReturnType<typeof setTimeout> | null = null;
  #started = false;
  #disposed = false;
  #wakeGateHoldSince: number | null = null;

  readonly #runningScheduleIds = new Set<string>();
  readonly #inFlightRuns = new Set<Promise<unknown>>();
  readonly #childAborters = new Map<string, Set<() => void>>();

  constructor(deps: BotSchedulesDeps) {
    this.#deps = deps;
    this.#filePath = join(resolve(deps.botHomeDir), SCHEDULES_FILE_NAME);
  }

  get filePath(): string {
    return this.#filePath;
  }

  isInScheduledForemanWake(): boolean {
    return (
      this.#scheduledWakeContext.getStore() === true ||
      this.#activeScheduledForemanWakeDepth > 0
    );
  }

  #now(): number {
    return this.#deps.now ? this.#deps.now() : Date.now();
  }

  async ensureLoaded(): Promise<void> {
    if (this.#loaded) return;
    if (!this.#loading) {
      this.#loading = this.#loadFromDisk().finally(() => {
        this.#loading = null;
      });
    }
    await this.#loading;
  }

  async #loadFromDisk(): Promise<void> {
    let parsed: PersistedSchedulesFile | null = null;
    try {
      const raw = await readFile(this.#filePath, "utf8");
      const json = JSON.parse(raw) as Partial<PersistedSchedulesFile>;
      if (json && Array.isArray(json.schedules)) {
        parsed = { version: 1, schedules: json.schedules };
      }
    } catch {
      parsed = null;
    }

    const now = this.#now();
    let dirty = false;
    const loaded: PersistedBotSchedule[] = [];

    for (const rawItem of parsed?.schedules ?? []) {
      if (!rawItem || typeof rawItem !== "object" || typeof rawItem.id !== "string" || !rawItem.id.trim()) {
        continue;
      }
      const runs: BotScheduleRun[] = Array.isArray(rawItem.runs)
        ? rawItem.runs
            .filter((r): r is BotScheduleRun => Boolean(r && typeof r === "object" && typeof r.runId === "string"))
            .map((r) => {
              if (r.status === "running") {
                dirty = true;
                return {
                  ...r,
                  status: "failed" as const,
                  finishedAt: r.finishedAt ?? now,
                  summary: CRASH_RECOVERY_RUN_SUMMARY,
                };
              }
              return { ...r };
            })
            .sort((a, b) => b.startedAt - a.startedAt)
            .slice(0, MAX_PERSISTED_RUNS_PER_SCHEDULE)
        : [];

      const recoveredStatus =
        rawItem.lastRunStatus === "running" ? ("failed" as const) : rawItem.lastRunStatus;
      if (rawItem.lastRunStatus === "running") {
        dirty = true;
      }

      loaded.push({
        ...rawItem,
        runs,
        ...(recoveredStatus !== undefined ? { lastRunStatus: recoveredStatus } : {}),
      });
      if (loaded.length >= MAX_SCHEDULES_PER_BOT) break;
    }

    this.#schedules = loaded;
    this.#loaded = true;
    if (dirty) {
      await this.#persist();
    }
    if (this.#started && !this.#disposed) {
      this.#rescheduleShortTimer();
    }
  }

  async #persist(): Promise<void> {
    const payload: PersistedSchedulesFile = {
      version: 1,
      schedules: this.#schedules.map((s) => ({
        ...s,
        runs: [...s.runs]
          .sort((a, b) => b.startedAt - a.startedAt)
          .slice(0, MAX_PERSISTED_RUNS_PER_SCHEDULE),
      })),
    };
    const writeTask = this.#writeChain.then(() => writeAtomicJson(this.#filePath, payload));
    this.#writeChain = writeTask.catch(() => undefined);
    await writeTask;
  }

  #withClaimLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#claimChain.then(fn, fn);
    this.#claimChain = next.then(() => undefined, () => undefined);
    return next;
  }

  start(tickMs = SCHEDULE_TICK_INTERVAL_MS): void {
    this.#disposed = false;
    this.#started = true;
    if (!this.#intervalTimer) {
      this.#intervalTimer = setInterval(() => {
        void this.tick().catch(() => undefined);
      }, Math.max(1_000, tickMs));
      this.#intervalTimer.unref?.();
    }
    void this.ensureLoaded()
      .then(() => {
        if (this.#started && !this.#disposed) {
          this.#rescheduleShortTimer();
        }
      })
      .catch(() => undefined);
  }

  stop(): void {
    this.#started = false;
    if (this.#intervalTimer !== null) {
      clearInterval(this.#intervalTimer);
      this.#intervalTimer = null;
    }
    if (this.#shortTimer !== null) {
      clearTimeout(this.#shortTimer);
      this.#shortTimer = null;
    }
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    this.stop();
    for (const set of this.#childAborters.values()) {
      for (const abort of set) {
        try {
          abort();
        } catch {
          // ignore
        }
      }
    }
    this.#childAborters.clear();
    if (this.#inFlightRuns.size > 0) {
      await Promise.allSettled([...this.#inFlightRuns]);
    }
    await this.#writeChain;
  }

  #rescheduleShortTimer(minDelayFloorMs = 50): void {
    if (this.#shortTimer !== null) {
      clearTimeout(this.#shortTimer);
      this.#shortTimer = null;
    }
    if (!this.#started || this.#disposed || !this.#loaded) return;

    const now = this.#now();
    let earliest: number | null = null;
    for (const s of this.#schedules) {
      if (!s.enabled || s.nextRunAt === null || this.#runningScheduleIds.has(s.id)) continue;
      if (earliest === null || s.nextRunAt < earliest) {
        earliest = s.nextRunAt;
      }
    }
    if (earliest === null) return;
    const delta = earliest - now;
    if (delta >= SHORT_TIMER_WINDOW_MS) return;

    const delayMs = Math.max(minDelayFloorMs, delta);
    const timer = setTimeout(() => {
      this.#shortTimer = null;
      void this.tick().catch(() => undefined);
    }, delayMs);
    timer.unref?.();
    this.#shortTimer = timer;
  }

  #registerChildAbort(scheduleId: string, abortFn: () => void): () => void {
    let set = this.#childAborters.get(scheduleId);
    if (!set) {
      set = new Set();
      this.#childAborters.set(scheduleId, set);
    }
    set.add(abortFn);
    return () => {
      const cur = this.#childAborters.get(scheduleId);
      if (!cur) return;
      cur.delete(abortFn);
      if (cur.size === 0) {
        this.#childAborters.delete(scheduleId);
      }
    };
  }

  #abortScheduleChildren(scheduleId: string): void {
    const set = this.#childAborters.get(scheduleId);
    if (!set) return;
    for (const abort of set) {
      try {
        abort();
      } catch {
        // ignore
      }
    }
    this.#childAborters.delete(scheduleId);
  }

  async list(): Promise<BotSchedule[]> {
    await this.ensureLoaded();
    return this.#schedules.map(toWireSchedule);
  }

  async get(scheduleId: string): Promise<BotSchedule | null> {
    await this.ensureLoaded();
    const found = this.#schedules.find((s) => s.id === scheduleId);
    return found ? toWireSchedule(found) : null;
  }

  async #resolveAndValidatePath(
    rawPath: string | null | undefined,
    fallbackBase: string,
    label: string,
    projectDirs: readonly string[],
  ): Promise<string | null> {
    if (rawPath === undefined || rawPath === null) return null;
    const trimmed = rawPath.trim();
    if (!trimmed) return null;

    let resolved: string;
    if (isAbsolute(trimmed)) {
      resolved = resolve(trimmed);
    } else if (projectDirs.length > 0) {
      const lower = trimmed.toLowerCase();
      const matchedRoot =
        projectDirs.find((d) => basename(d) === trimmed) ??
        projectDirs.find((d) => basename(d).toLowerCase() === lower);
      resolved = matchedRoot ? resolve(matchedRoot) : resolve(projectDirs[0]!, trimmed);
    } else {
      resolved = resolve(fallbackBase, trimmed);
    }

    const inScope = await this.#deps.isPathWithinProjectScope(resolved);
    if (!inScope) {
      throw new BotError(`${label} "${resolved}" 不在当前项目 Bot 的管辖范围内`);
    }
    return resolved;
  }

  async upsert(
    input: BotScheduleUpsertInput,
    options?: { fromTool?: boolean },
  ): Promise<BotSchedule> {
    await this.ensureLoaded();
    return this.#withClaimLock(async () => {
      const now = this.#now();
      const requestedId = input.id?.trim() || undefined;
      const existingIndex = requestedId
        ? this.#schedules.findIndex((s) => s.id === requestedId)
        : -1;
      const existing = existingIndex >= 0 ? this.#schedules[existingIndex]! : undefined;

      if (!existing && input.triggerKind === "recurring") {
        if (
          this.#scheduledWakeContext.getStore() === true ||
          (options?.fromTool && this.isInScheduledForemanWake())
        ) {
          throw new BotError("后台定时唤醒轮次中禁止新建周期定时任务");
        }
      }

      if (!existing && this.#schedules.length >= MAX_SCHEDULES_PER_BOT) {
        throw new BotError(`单个 Bot 最多支持配置 ${MAX_SCHEDULES_PER_BOT} 条定时任务`);
      }

      const name = (input.name ?? "").trim();
      if (!name || name.length > 128) {
        throw new BotError("定时任务名称不能为空且不能超过 128 个字符");
      }

      const triggerKind = input.triggerKind;
      if (triggerKind !== "recurring" && triggerKind !== "once") {
        throw new BotError(`不支持的触发类型: ${String(triggerKind)}`);
      }

      const actionKind = input.actionKind;
      if (actionKind !== "foreman" && actionKind !== "worker" && actionKind !== "command") {
        throw new BotError(`不支持的执行动作类型: ${String(actionKind)}`);
      }

      const enabled = input.enabled ?? (existing ? existing.enabled : true);
      const rawTimezone = input.timezone?.trim() || existing?.timezone || resolveDefaultTimeZone();
      const timezone = normalizeTimeZone(rawTimezone);
      if (!isKnownTimeZone(timezone)) {
        throw new BotError(`无效的 IANA 时区: "${rawTimezone}"`);
      }

      const timeoutSeconds = assertBoundedInt(
        input.timeoutSeconds,
        5,
        3600,
        "timeoutSeconds",
      );
      const precheckTimeoutSeconds = assertBoundedInt(
        input.precheckTimeoutSeconds,
        5,
        300,
        "precheckTimeoutSeconds",
      );
      const missedRunGraceMinutes = assertBoundedInt(
        input.missedRunGraceMinutes,
        5,
        1440,
        "missedRunGraceMinutes",
      );

      let expression: string | null = null;
      let onceAt: number | null = null;
      let preset: BotSchedulePreset;
      let hour: number | undefined;
      let minute: number | undefined;
      let dayOfWeek: number | undefined;
      let deleteAfterRun: boolean | undefined;
      let nextRunAt: number | null = null;

      if (triggerKind === "recurring") {
        let candidateExpr = input.expression?.trim() || "";
        if (!candidateExpr) {
          const p = input.preset;
          if (p === "hourly" || p === "daily" || p === "weekdays" || p === "weekly") {
            try {
              candidateExpr = buildExpressionFromPreset({
                preset: p as RecurringSchedulePreset,
                ...(input.hour !== undefined ? { hour: input.hour } : {}),
                ...(input.minute !== undefined ? { minute: input.minute } : {}),
                ...(input.dayOfWeek !== undefined ? { dayOfWeek: input.dayOfWeek } : {}),
              });
            } catch (err) {
              throw new BotError(err instanceof Error ? err.message : String(err));
            }
          } else {
            throw new BotError("周期定时任务必须提供有效的 Cron / RRULE 表达式或预设频率");
          }
        }
        const validation = validateRecurringExpression(candidateExpr);
        if (!validation.ok) {
          throw new BotError(`无效的周期表达式: ${validation.error}`);
        }
        const classified = classifyRecurringExpression(candidateExpr);
        expression = candidateExpr;
        preset = classified.preset;
        hour = classified.hour;
        minute = classified.minute;
        dayOfWeek = classified.dayOfWeek;
        nextRunAt = enabled
          ? nextScheduleOccurrenceAfter(expression, now, now, timezone)
          : null;
      } else {
        if (
          typeof input.onceAt !== "number" ||
          !Number.isFinite(input.onceAt) ||
          input.onceAt < 0
        ) {
          throw new BotError("单次定时任务必须提供有效的触发时间戳 onceAt");
        }
        onceAt = Math.floor(input.onceAt);
        if (enabled && (!existing || !existing.enabled) && onceAt <= now - 60_000) {
          throw new BotError("单次定时任务触发时间不能早于当前时间");
        }
        preset = "once";
        deleteAfterRun =
          input.deleteAfterRun !== undefined ? input.deleteAfterRun : existing?.deleteAfterRun;
        nextRunAt = enabled ? onceAt : null;
      }

      const rawPrompt = input.prompt?.trim() ?? "";
      const rawCommand = input.command?.trim() ?? "";
      if (actionKind === "foreman" || actionKind === "worker") {
        if (!rawPrompt) {
          throw new BotError(`${actionKind === "foreman" ? "唤醒总管" : "直派工人"}定时任务必须提供非空 prompt`);
        }
      } else if (actionKind === "command") {
        if (!rawCommand) {
          throw new BotError("脚本命令定时任务必须提供非空 command");
        }
      }

      const projectDirs = (await this.#deps.getProjectDirs())
        .map((d) => d.trim())
        .filter(Boolean);
      const defaultProjectDir = projectDirs.length > 0 ? resolve(projectDirs[0]!) : null;
      const homeDir = resolve(this.#deps.botHomeDir);

      const explicitCwd = await this.#resolveAndValidatePath(
        input.cwd,
        defaultProjectDir ?? homeDir,
        "工作目录",
        projectDirs,
      );
      const preservedExistingCwd =
        input.cwd === undefined &&
        existing?.cwd &&
        (await this.#deps.isPathWithinProjectScope(existing.cwd))
          ? existing.cwd
          : null;
      const cwd =
        explicitCwd ??
        (input.cwd === null ? null : preservedExistingCwd) ??
        (actionKind === "worker" || actionKind === "command" ? defaultProjectDir : null);

      const precheckCommand =
        input.precheckCommand !== undefined
          ? input.precheckCommand?.trim()
            ? input.precheckCommand.trim()
            : null
          : existing?.precheckCommand ?? null;
      const explicitPrecheckCwd = await this.#resolveAndValidatePath(
        input.precheckCwd,
        cwd ?? defaultProjectDir ?? homeDir,
        "前置检查目录",
        projectDirs,
      );
      const preservedPrecheckCwd =
        input.precheckCwd === undefined &&
        existing?.precheckCwd &&
        (await this.#deps.isPathWithinProjectScope(existing.precheckCwd))
          ? existing.precheckCwd
          : null;
      const precheckCwd = precheckCommand
        ? explicitPrecheckCwd ??
          (input.precheckCwd === null ? null : preservedPrecheckCwd) ??
          cwd ??
          defaultProjectDir ??
          homeDir
        : null;

      const resolvedAgentKind =
        actionKind === "worker"
          ? input.agentKind !== undefined
            ? input.agentKind
            : existing?.agentKind
          : null;
      const resolvedModel =
        actionKind === "worker"
          ? input.model !== undefined
            ? input.model?.trim() || null
            : existing?.model
          : undefined;
      const resolvedThinking =
        actionKind === "worker"
          ? input.thinking !== undefined
            ? input.thinking?.trim() || null
            : existing?.thinking
          : undefined;
      const resolvedWorktreeMode =
        actionKind === "worker"
          ? input.worktreeMode !== undefined
            ? input.worktreeMode
            : existing?.worktreeMode
          : undefined;
      const resolvedReadOnly =
        actionKind === "worker"
          ? input.readOnly !== undefined
            ? input.readOnly
            : existing?.readOnly
          : undefined;
      const resolvedTimeoutSeconds =
        timeoutSeconds !== undefined ? timeoutSeconds : existing?.timeoutSeconds;
      const resolvedNotifyOnFailure =
        input.notifyOnFailure !== undefined ? input.notifyOnFailure : existing?.notifyOnFailure;
      const resolvedPrecheckTimeoutSeconds =
        precheckTimeoutSeconds !== undefined
          ? precheckTimeoutSeconds
          : existing?.precheckTimeoutSeconds;
      const resolvedMissedRunGraceMinutes =
        missedRunGraceMinutes !== undefined
          ? missedRunGraceMinutes
          : existing?.missedRunGraceMinutes;

      const id = existing?.id ?? requestedId ?? `sched-${randomUUID().slice(0, 8)}`;
      const record: PersistedBotSchedule = {
        id,
        name,
        enabled,
        triggerKind,
        expression,
        onceAt,
        timezone,
        preset,
        ...(hour !== undefined ? { hour } : {}),
        ...(minute !== undefined ? { minute } : {}),
        ...(dayOfWeek !== undefined ? { dayOfWeek } : {}),
        ...(deleteAfterRun !== undefined ? { deleteAfterRun } : {}),
        actionKind,
        prompt: actionKind === "foreman" || actionKind === "worker" ? rawPrompt : null,
        command: actionKind === "command" ? rawCommand : null,
        cwd,
        ...(resolvedAgentKind !== undefined ? { agentKind: resolvedAgentKind } : {}),
        ...(resolvedModel !== undefined ? { model: resolvedModel } : {}),
        ...(resolvedThinking !== undefined ? { thinking: resolvedThinking } : {}),
        ...(resolvedWorktreeMode !== undefined ? { worktreeMode: resolvedWorktreeMode } : {}),
        ...(resolvedReadOnly !== undefined ? { readOnly: resolvedReadOnly } : {}),
        ...(resolvedTimeoutSeconds !== undefined ? { timeoutSeconds: resolvedTimeoutSeconds } : {}),
        ...(resolvedNotifyOnFailure !== undefined
          ? { notifyOnFailure: resolvedNotifyOnFailure }
          : {}),
        precheckCommand,
        precheckCwd,
        ...(resolvedPrecheckTimeoutSeconds !== undefined
          ? { precheckTimeoutSeconds: resolvedPrecheckTimeoutSeconds }
          : {}),
        ...(resolvedMissedRunGraceMinutes !== undefined
          ? { missedRunGraceMinutes: resolvedMissedRunGraceMinutes }
          : {}),
        nextRunAt,
        lastRunAt: existing?.lastRunAt ?? null,
        lastRunStatus: existing?.lastRunStatus ?? null,
        consecutiveFailures: 0,
        autoDisabledReason: null,
        runs: existing ? [...existing.runs] : [],
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };

      if (existingIndex >= 0) {
        this.#schedules[existingIndex] = record;
      } else {
        this.#schedules.push(record);
      }

      await this.#persist();
      this.#rescheduleShortTimer();
      this.#deps.onChanged?.();
      return toWireSchedule(record);
    });
  }

  async update(
    scheduleId: string,
    patch: BotSchedulePatchInput,
  ): Promise<BotSchedule> {
    await this.ensureLoaded();
    const existing = this.#schedules.find((s) => s.id === scheduleId.trim());
    if (!existing) {
      throw new BotError(`未找到定时任务: ${scheduleId}`);
    }

    const triggerKind = patch.triggerKind ?? existing.triggerKind;
    let expression: string | null | undefined;
    let preset: BotSchedulePreset | undefined = patch.preset ?? existing.preset;
    const hour = patch.hour ?? existing.hour;
    const minute = patch.minute ?? existing.minute;
    const dayOfWeek = patch.dayOfWeek ?? existing.dayOfWeek;

    if (triggerKind === "recurring") {
      if (patch.expression !== undefined && patch.expression !== null && patch.expression.trim()) {
        expression = patch.expression;
      } else if (
        patch.preset !== undefined ||
        patch.hour !== undefined ||
        patch.minute !== undefined ||
        patch.dayOfWeek !== undefined
      ) {
        const candidatePreset =
          patch.preset && patch.preset !== "once" && patch.preset !== "custom"
            ? patch.preset
            : existing.preset !== "once" && existing.preset !== "custom"
              ? existing.preset
              : undefined;
        if (candidatePreset) {
          expression = null;
          preset = candidatePreset;
        } else {
          expression = patch.expression === undefined ? existing.expression : patch.expression;
        }
      } else {
        expression = existing.expression;
      }
    } else {
      expression = null;
      preset = "once";
    }

    const actionKind = patch.actionKind ?? existing.actionKind;
    const merged: BotScheduleUpsertInput = {
      id: existing.id,
      name: patch.name ?? existing.name,
      enabled: patch.enabled ?? existing.enabled,
      triggerKind,
      expression,
      onceAt: patch.onceAt !== undefined ? patch.onceAt : existing.onceAt,
      timezone: patch.timezone ?? existing.timezone,
      ...(preset !== undefined ? { preset } : {}),
      ...(hour !== undefined ? { hour } : {}),
      ...(minute !== undefined ? { minute } : {}),
      ...(dayOfWeek !== undefined ? { dayOfWeek } : {}),
      ...((patch.deleteAfterRun ?? existing.deleteAfterRun) !== undefined
        ? { deleteAfterRun: patch.deleteAfterRun ?? existing.deleteAfterRun }
        : {}),
      actionKind,
      prompt: patch.prompt !== undefined ? patch.prompt : existing.prompt,
      command: patch.command !== undefined ? patch.command : existing.command,
      cwd: patch.cwd !== undefined ? patch.cwd : existing.cwd,
      agentKind: patch.agentKind !== undefined ? patch.agentKind : existing.agentKind,
      model: patch.model !== undefined ? patch.model : existing.model,
      thinking: patch.thinking !== undefined ? patch.thinking : existing.thinking,
      ...((patch.worktreeMode ?? existing.worktreeMode) !== undefined
        ? { worktreeMode: patch.worktreeMode ?? existing.worktreeMode }
        : {}),
      ...((patch.readOnly ?? existing.readOnly) !== undefined
        ? { readOnly: patch.readOnly ?? existing.readOnly }
        : {}),
      ...((patch.timeoutSeconds ?? existing.timeoutSeconds) !== undefined
        ? { timeoutSeconds: patch.timeoutSeconds ?? existing.timeoutSeconds }
        : {}),
      ...((patch.notifyOnFailure ?? existing.notifyOnFailure) !== undefined
        ? { notifyOnFailure: patch.notifyOnFailure ?? existing.notifyOnFailure }
        : {}),
      precheckCommand:
        patch.precheckCommand !== undefined ? patch.precheckCommand : existing.precheckCommand,
      precheckCwd:
        patch.precheckCwd !== undefined ? patch.precheckCwd : existing.precheckCwd,
      ...((patch.precheckTimeoutSeconds ?? existing.precheckTimeoutSeconds) !== undefined
        ? {
            precheckTimeoutSeconds:
              patch.precheckTimeoutSeconds ?? existing.precheckTimeoutSeconds,
          }
        : {}),
      ...((patch.missedRunGraceMinutes ?? existing.missedRunGraceMinutes) !== undefined
        ? {
            missedRunGraceMinutes:
              patch.missedRunGraceMinutes ?? existing.missedRunGraceMinutes,
          }
        : {}),
    };
    return this.upsert(merged);
  }

  async toggle(scheduleId: string, enabled: boolean): Promise<BotSchedule> {
    await this.ensureLoaded();
    return this.#withClaimLock(async () => {
      const target = this.#schedules.find((s) => s.id === scheduleId.trim());
      if (!target) {
        throw new BotError(`未找到定时任务: ${scheduleId}`);
      }
      const now = this.#now();
      if (enabled) {
        if (target.triggerKind === "recurring") {
          target.nextRunAt = nextScheduleOccurrenceAfter(
            target.expression!,
            now,
            now,
            target.timezone,
          );
        } else {
          if (target.onceAt === null || target.onceAt <= now - 60_000) {
            throw new BotError("单次定时任务触发时间已过期，请修改触发时间后再启用");
          }
          target.nextRunAt = target.onceAt;
        }
        target.consecutiveFailures = 0;
        target.autoDisabledReason = null;
      } else {
        target.nextRunAt = null;
      }
      target.enabled = enabled;
      target.updatedAt = now;
      await this.#persist();
      this.#rescheduleShortTimer();
      this.#deps.onChanged?.();
      return toWireSchedule(target);
    });
  }

  async delete(scheduleId: string): Promise<{ deleted: boolean }> {
    await this.ensureLoaded();
    return this.#withClaimLock(async () => {
      const trimmed = scheduleId.trim();
      const idx = this.#schedules.findIndex((s) => s.id === trimmed);
      if (idx < 0) {
        throw new BotError(`未找到定时任务: ${scheduleId}`);
      }
      this.#abortScheduleChildren(trimmed);
      this.#schedules.splice(idx, 1);
      await this.#persist();
      this.#rescheduleShortTimer();
      this.#deps.onChanged?.();
      return { deleted: true };
    });
  }

  async startRunNow(
    scheduleId: string,
  ): Promise<{ run: BotScheduleRun; done: Promise<BotScheduleRun> }> {
    await this.ensureLoaded();
    if (this.#disposed) {
      throw new BotError("Bot 定时调度器已关闭");
    }
    if (this.#deps.isBotEnabled && !(await this.#deps.isBotEnabled())) {
      throw new BotError("Bot 当前已停用，无法运行定时任务");
    }

    const claimed = await this.#withClaimLock(async () => {
      const trimmed = scheduleId.trim();
      const schedule = this.#schedules.find((s) => s.id === trimmed);
      if (!schedule) {
        throw new BotError(`未找到定时任务: ${scheduleId}`);
      }
      if (this.#runningScheduleIds.has(schedule.id)) {
        throw new BotError(`定时任务「${schedule.name}」正在运行中`);
      }
      const now = this.#now();
      const runRecord = this.#beginRunRecord(schedule, "manual", now, now);
      await this.#persist();
      this.#rescheduleShortTimer();
      this.#deps.onChanged?.();
      return { schedule, runRecord };
    });

    const done = this.#executeClaimedRun(claimed.schedule.id, claimed.runRecord.runId, "manual");
    void done.catch(() => undefined);
    return { run: toWireRun(claimed.runRecord), done };
  }

  async runNow(scheduleId: string): Promise<BotScheduleRun> {
    const { done } = await this.startRunNow(scheduleId);
    return done;
  }

  #beginRunRecord(
    schedule: PersistedBotSchedule,
    trigger: BotScheduleRunTrigger,
    scheduledFor: number,
    now: number,
  ): BotScheduleRun {
    this.#runningScheduleIds.add(schedule.id);
    const runRecord: BotScheduleRun = {
      runId: `run-${randomUUID().slice(0, 8)}`,
      trigger,
      status: "running",
      scheduledFor,
      startedAt: now,
      finishedAt: null,
    };
    schedule.runs = [runRecord, ...schedule.runs].slice(0, MAX_PERSISTED_RUNS_PER_SCHEDULE);
    schedule.lastRunAt = now;
    schedule.lastRunStatus = "running";
    schedule.updatedAt = now;
    return runRecord;
  }

  async tick(): Promise<{
    triggered: number;
    missed: number;
    deferredByPower?: boolean;
  }> {
    if (this.#disposed) return { triggered: 0, missed: 0 };
    await this.ensureLoaded();
    if (this.#disposed) return { triggered: 0, missed: 0 };
    if (this.#deps.isBotEnabled && !(await this.#deps.isBotEnabled())) {
      this.#wakeGateHoldSince = null;
      return { triggered: 0, missed: 0 };
    }

    const decision = await this.#withClaimLock(async () => {
      if (this.#disposed) {
        return { deferredByPower: false, missedCount: 0, toRun: [] as Array<{ scheduleId: string; runId: string }> };
      }
      const now = this.#now();
      const dueCandidates = this.#schedules.filter(
        (s) =>
          s.enabled &&
          s.nextRunAt !== null &&
          s.nextRunAt <= now &&
          !this.#runningScheduleIds.has(s.id),
      );
      if (dueCandidates.length === 0) {
        if (!this.#schedules.some((s) => s.enabled && s.nextRunAt !== null && s.nextRunAt <= now)) {
          this.#wakeGateHoldSince = null;
        }
        this.#rescheduleShortTimer();
        return { deferredByPower: false, missedCount: 0, toRun: [] as Array<{ scheduleId: string; runId: string }> };
      }

      if (!this.#deps.power.settled() || !(await this.#deps.power.checkFullWake())) {
        if (this.#wakeGateHoldSince === null) {
          this.#wakeGateHoldSince = now;
        }
        this.#rescheduleShortTimer(WAKE_GATE_RETRY_MS);
        return { deferredByPower: true, missedCount: 0, toRun: [] as Array<{ scheduleId: string; runId: string }> };
      }

      const wakeNow = this.#now();
      const heldMs =
        this.#wakeGateHoldSince !== null ? Math.max(0, wakeNow - this.#wakeGateHoldSince) : 0;
      const wakeGateDelayMs = Math.min(heldMs, WAKE_GATE_CREDIT_CAP_MS);
      this.#wakeGateHoldSince = null;

      let dirty = false;
      let missedCount = 0;
      const toRun: Array<{ scheduleId: string; runId: string }> = [];

      for (const schedule of [...this.#schedules]) {
        if (
          !schedule.enabled ||
          schedule.nextRunAt === null ||
          schedule.nextRunAt > wakeNow ||
          this.#runningScheduleIds.has(schedule.id)
        ) {
          continue;
        }

        const graceMs =
          (schedule.missedRunGraceMinutes ?? DEFAULT_MISSED_RUN_GRACE_MINUTES) * 60_000 +
          wakeGateDelayMs;

        if (schedule.triggerKind === "recurring") {
          const expr = schedule.expression!;
          const anchor = schedule.nextRunAt;
          const scheduledFor =
            latestScheduleOccurrenceAtOrBefore(expr, anchor, wakeNow, schedule.timezone) ?? anchor;
          schedule.nextRunAt = nextScheduleOccurrenceAfter(
            expr,
            anchor,
            wakeNow,
            schedule.timezone,
          );
          dirty = true;

          if (wakeNow - scheduledFor > graceMs) {
            const missedRun: BotScheduleRun = {
              runId: `run-${randomUUID().slice(0, 8)}`,
              trigger: "scheduled",
              status: "missed",
              scheduledFor,
              startedAt: wakeNow,
              finishedAt: wakeNow,
              summary: "超出休眠补跑宽限期，已跳过本次周期",
            };
            schedule.runs = [missedRun, ...schedule.runs].slice(0, MAX_PERSISTED_RUNS_PER_SCHEDULE);
            schedule.lastRunAt = wakeNow;
            schedule.lastRunStatus = "missed";
            schedule.updatedAt = wakeNow;
            missedCount += 1;
            continue;
          }

          const runRecord = this.#beginRunRecord(schedule, "scheduled", scheduledFor, wakeNow);
          toRun.push({ scheduleId: schedule.id, runId: runRecord.runId });
        } else {
          const scheduledFor = schedule.onceAt ?? schedule.nextRunAt;
          dirty = true;
          if (wakeNow - scheduledFor > graceMs) {
            if (schedule.deleteAfterRun === true) {
              const idx = this.#schedules.indexOf(schedule);
              if (idx >= 0) this.#schedules.splice(idx, 1);
            } else {
              const missedRun: BotScheduleRun = {
                runId: `run-${randomUUID().slice(0, 8)}`,
                trigger: "scheduled",
                status: "missed",
                scheduledFor,
                startedAt: wakeNow,
                finishedAt: wakeNow,
                summary: "超出休眠补跑宽限期，单次任务未执行",
              };
              schedule.runs = [missedRun, ...schedule.runs].slice(
                0,
                MAX_PERSISTED_RUNS_PER_SCHEDULE,
              );
              schedule.enabled = false;
              schedule.nextRunAt = null;
              schedule.lastRunAt = wakeNow;
              schedule.lastRunStatus = "missed";
              schedule.updatedAt = wakeNow;
            }
            missedCount += 1;
            continue;
          }

          // Clear nextRunAt while executing so subsequent ticks never re-claim the one-shot schedule
          schedule.nextRunAt = null;
          const runRecord = this.#beginRunRecord(schedule, "scheduled", scheduledFor, wakeNow);
          toRun.push({ scheduleId: schedule.id, runId: runRecord.runId });
        }
      }

      if (dirty) {
        await this.#persist();
        this.#deps.onChanged?.();
      }
      this.#rescheduleShortTimer();
      return { deferredByPower: false, missedCount, toRun };
    });

    if (decision.deferredByPower) {
      return { triggered: 0, missed: 0, deferredByPower: true };
    }

    if (decision.toRun.length > 0) {
      await Promise.all(
        decision.toRun.map(({ scheduleId, runId }) =>
          this.#executeClaimedRun(scheduleId, runId, "scheduled"),
        ),
      );
    }

    return { triggered: decision.toRun.length, missed: decision.missedCount };
  }

  #executeClaimedRun(
    scheduleId: string,
    runId: string,
    trigger: BotScheduleRunTrigger,
  ): Promise<BotScheduleRun> {
    const promise = this.#runScheduleBody(scheduleId, runId, trigger).finally(() => {
      this.#inFlightRuns.delete(promise);
    });
    this.#inFlightRuns.add(promise);
    return promise;
  }

  async #runScheduleBody(
    scheduleId: string,
    runId: string,
    trigger: BotScheduleRunTrigger,
  ): Promise<BotScheduleRun> {
    const watch = watchBackgroundRun(this.#deps.power);
    let finalStatus: Exclude<BotScheduleRunStatus, "running" | "missed"> = "failed";
    let summary: string | null = null;
    let exitCode: number | null | undefined;
    let itemId: string | null | undefined;
    let sessionId: string | null | undefined;
    let commandFailedToNotify = false;

    try {
      const snapshotSchedule = this.#schedules.find((s) => s.id === scheduleId);
      if (!snapshotSchedule || this.#disposed) {
        finalStatus = "failed";
        summary = "定时任务已取消或不存在";
      } else {
        const wireSnap = toWireSchedule(snapshotSchedule);
        const projectDirs = (await this.#deps.getProjectDirs())
          .map((d) => d.trim())
          .filter(Boolean);
        const defaultProjectDir = projectDirs.length > 0 ? resolve(projectDirs[0]!) : null;
        const homeDir = resolve(this.#deps.botHomeDir);

        // 1. Zero-Token Precheck Guard (scheduled runs only; bypassed on manual runNow)
        let precheckPassed = true;
        if (trigger === "scheduled" && wireSnap.precheckCommand?.trim()) {
          const effectivePrecheckCwd =
            wireSnap.precheckCwd || wireSnap.cwd || defaultProjectDir || homeDir;
          const precheckAllowed =
            projectDirs.length === 0 && effectivePrecheckCwd === homeDir
              ? true
              : await this.#deps.isPathWithinProjectScope(effectivePrecheckCwd);

          if (!precheckAllowed) {
            precheckPassed = false;
            finalStatus = "failed";
            summary = `前置检查目录 "${effectivePrecheckCwd}" 不在当前项目管辖范围内`;
          } else {
            const timeoutSec =
              wireSnap.precheckTimeoutSeconds ?? DEFAULT_PRECHECK_TIMEOUT_SECONDS;
            const res = await executeShellCommand({
              command: wireSnap.precheckCommand,
              cwd: effectivePrecheckCwd,
              timeoutSeconds: timeoutSec,
              registerAbort: (fn) => this.#registerChildAbort(scheduleId, fn),
            });
            if (res.exitCode !== 0 || res.timedOut || res.aborted || res.spawnError) {
              precheckPassed = false;
              finalStatus = "skipped_precheck";
              exitCode = res.exitCode;
              if (res.timedOut) {
                summary = res.outputTail
                  ? `前置检查超时 (${timeoutSec}s): ${res.outputTail}`.slice(0, MAX_SUMMARY_CHARS)
                  : `前置检查超时 (${timeoutSec}s)`;
              } else if (res.spawnError) {
                summary = `前置检查启动失败: ${res.spawnError}`.slice(0, MAX_SUMMARY_CHARS);
              } else {
                summary =
                  res.outputTail || `前置检查未通过 (exit ${res.exitCode ?? -1})`;
              }
            }
          }
        }

        // 2. Main Action Execution
        if (precheckPassed && !this.#disposed) {
          if (wireSnap.actionKind === "foreman") {
            if (wireSnap.cwd) {
              const okScope = await this.#deps.isPathWithinProjectScope(wireSnap.cwd);
              if (!okScope) {
                throw new BotError(`工作目录 "${wireSnap.cwd}" 不在当前项目管辖范围内`);
              }
            }
            this.#activeScheduledForemanWakeDepth += 1;
            try {
              const res = await this.#scheduledWakeContext.run(true, () =>
                this.#deps.runForemanAction(wireSnap),
              );
              if (res.ok) {
                finalStatus = "succeeded";
                summary = (res.summary ?? "已完成定时唤醒").slice(0, MAX_SUMMARY_CHARS);
              } else {
                finalStatus = "failed";
                summary = (res.error ?? res.summary ?? "唤醒总管执行失败").slice(
                  0,
                  MAX_SUMMARY_CHARS,
                );
              }
            } finally {
              this.#activeScheduledForemanWakeDepth = Math.max(
                0,
                this.#activeScheduledForemanWakeDepth - 1,
              );
            }
          } else if (wireSnap.actionKind === "worker") {
            const effectiveWorkerCwd = wireSnap.cwd || defaultProjectDir;
            if (effectiveWorkerCwd) {
              const okScope = await this.#deps.isPathWithinProjectScope(effectiveWorkerCwd);
              if (!okScope) {
                throw new BotError(`工作目录 "${effectiveWorkerCwd}" 不在当前项目管辖范围内`);
              }
            }
            const res = await this.#deps.runWorkerAction({
              ...wireSnap,
              cwd: effectiveWorkerCwd ?? null,
            });
            itemId = res.itemId ?? null;
            sessionId = res.sessionId ?? null;
            if (res.ok) {
              finalStatus = "succeeded";
              summary = (res.summary ?? "已派发定时工人任务").slice(0, MAX_SUMMARY_CHARS);
            } else {
              finalStatus = "failed";
              summary = (res.error ?? res.summary ?? "派发编码工人失败").slice(
                0,
                MAX_SUMMARY_CHARS,
              );
            }
          } else {
            const effectiveCmdCwd = wireSnap.cwd || defaultProjectDir || homeDir;
            const cmdAllowed =
              projectDirs.length === 0 && effectiveCmdCwd === homeDir
                ? true
                : await this.#deps.isPathWithinProjectScope(effectiveCmdCwd);
            if (!cmdAllowed) {
              throw new BotError(`工作目录 "${effectiveCmdCwd}" 不在当前项目管辖范围内`);
            }
            const timeoutSec = wireSnap.timeoutSeconds ?? DEFAULT_COMMAND_TIMEOUT_SECONDS;
            const res = await executeShellCommand({
              command: wireSnap.command ?? "",
              cwd: effectiveCmdCwd,
              timeoutSeconds: timeoutSec,
              registerAbort: (fn) => this.#registerChildAbort(scheduleId, fn),
            });
            exitCode = res.exitCode;
            if (res.exitCode === 0 && !res.timedOut && !res.aborted && !res.spawnError) {
              finalStatus = "succeeded";
              summary = res.outputTail || "命令执行成功 (exit 0)";
            } else {
              finalStatus = "failed";
              if (res.timedOut) {
                summary = res.outputTail
                  ? `命令执行超时 (${timeoutSec}s): ${res.outputTail}`.slice(0, MAX_SUMMARY_CHARS)
                  : `命令执行超时 (${timeoutSec}s)`;
              } else if (res.aborted) {
                summary = "命令已中止";
              } else if (res.spawnError) {
                summary = `命令启动失败: ${res.spawnError}`.slice(0, MAX_SUMMARY_CHARS);
              } else {
                summary = res.outputTail || `命令退出码 ${res.exitCode ?? -1}`;
              }
              if (!res.aborted && wireSnap.notifyOnFailure !== false) {
                commandFailedToNotify = true;
              }
            }
          }
        }
      }
    } catch (error) {
      finalStatus = "failed";
      summary = (error instanceof Error ? error.message : String(error)).slice(
        0,
        MAX_SUMMARY_CHARS,
      );
    } finally {
      watch.releaseHold();
    }

    const sleptDuringRun = finalStatus === "failed" && watch.slept();

    const failureNotices: BotScheduleFailureNotice[] = [];
    let settledRun!: BotScheduleRun;

    await this.#withClaimLock(async () => {
      this.#runningScheduleIds.delete(scheduleId);
      const finishNow = this.#now();
      const schedule = this.#schedules.find((s) => s.id === scheduleId);

      const buildUpdatedRun = (base?: BotScheduleRun): BotScheduleRun => ({
        runId,
        trigger,
        status: finalStatus,
        scheduledFor: base?.scheduledFor ?? finishNow,
        startedAt: base?.startedAt ?? finishNow,
        finishedAt: finishNow,
        ...(summary !== null ? { summary } : {}),
        ...(itemId !== undefined ? { itemId } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
      });

      if (!schedule) {
        settledRun = buildUpdatedRun();
        return;
      }

      const runIdx = schedule.runs.findIndex((r) => r.runId === runId);
      const updatedRun = buildUpdatedRun(runIdx >= 0 ? schedule.runs[runIdx] : undefined);
      settledRun = updatedRun;
      if (runIdx >= 0) {
        schedule.runs[runIdx] = updatedRun;
      } else {
        schedule.runs = [updatedRun, ...schedule.runs].slice(0, MAX_PERSISTED_RUNS_PER_SCHEDULE);
      }

      schedule.lastRunStatus = finalStatus;
      schedule.updatedAt = finishNow;

      if (schedule.triggerKind === "once" && trigger === "scheduled") {
        if (schedule.deleteAfterRun === true) {
          const idx = this.#schedules.indexOf(schedule);
          if (idx >= 0) {
            this.#schedules.splice(idx, 1);
          }
          if (commandFailedToNotify && !this.#disposed) {
            failureNotices.push({
              schedule: toWireSchedule(schedule),
              kind: "command_failed",
              summary: summary ?? "脚本命令执行失败",
              ...(exitCode !== undefined ? { exitCode } : {}),
            });
          }
          await this.#persist();
          this.#rescheduleShortTimer();
          this.#deps.onChanged?.();
          return;
        }
        schedule.enabled = false;
        schedule.nextRunAt = null;
      } else if (schedule.triggerKind === "recurring") {
        if (finalStatus === "succeeded") {
          schedule.consecutiveFailures = 0;
          schedule.autoDisabledReason = null;
        } else if (finalStatus === "failed" && !sleptDuringRun) {
          const nextFailures = (schedule.consecutiveFailures ?? 0) + 1;
          schedule.consecutiveFailures = nextFailures;
          if (nextFailures >= MAX_CONSECUTIVE_SCHEDULE_FAILURES) {
            schedule.enabled = false;
            schedule.nextRunAt = null;
            schedule.autoDisabledReason = AUTO_DISABLED_REASON_CONSECUTIVE_FAILURES;
            if (!this.#disposed) {
              failureNotices.push({
                schedule: toWireSchedule(schedule),
                kind: "circuit_breaker",
                summary: summary ?? AUTO_DISABLED_REASON_CONSECUTIVE_FAILURES,
                ...(exitCode !== undefined ? { exitCode } : {}),
              });
            }
          }
        }
        if (
          schedule.enabled &&
          schedule.expression &&
          schedule.nextRunAt !== null &&
          schedule.nextRunAt <= finishNow
        ) {
          schedule.nextRunAt = nextScheduleOccurrenceAfter(
            schedule.expression,
            schedule.nextRunAt,
            finishNow,
            schedule.timezone,
          );
        }
      }

      if (commandFailedToNotify && !this.#disposed) {
        failureNotices.push({
          schedule: toWireSchedule(schedule),
          kind: "command_failed",
          summary: summary ?? "脚本命令执行失败",
          ...(exitCode !== undefined ? { exitCode } : {}),
        });
      }

      await this.#persist();
      this.#rescheduleShortTimer();
      this.#deps.onChanged?.();
    });

    if (this.#deps.notifyFailure && !this.#disposed) {
      for (const notice of failureNotices) {
        await this.#deps.notifyFailure(notice).catch(() => undefined);
      }
    }

    return toWireRun(settledRun);
  }
}

export { BotError };
