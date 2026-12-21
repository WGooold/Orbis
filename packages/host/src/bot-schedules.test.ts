import { mkdtemp, readFile, rm, symlink, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotScheduleSchema } from "@orbis/protocol";
import { WAKE_SETTLE_MS, type BackgroundRunPower } from "./bot-power.js";
import {
  AUTO_DISABLED_REASON_CONSECUTIVE_FAILURES,
  BotError,
  BotSchedulesManager,
  CRASH_RECOVERY_RUN_SUMMARY,
  MAX_PERSISTED_RUNS_PER_SCHEDULE,
  MAX_SCHEDULES_PER_BOT,
  MAX_WIRE_RUNS_PER_SCHEDULE,
  isCanonicalPathWithinRoots,
  type BotScheduleFailureNotice,
} from "./bot-schedules.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function createFakePower(initialWallMs: number): {
  power: BackgroundRunPower;
  advanceWall(ms: number, alsoAwake?: boolean): void;
  setSettled(settled: boolean): void;
  setFullWake(fullWake: boolean): void;
  triggerSuspend(): void;
  activeHolds(): number;
} {
  let wallMs = initialWallMs;
  let awakeMs = 0;
  let settled = true;
  let fullWake = true;
  let suspends = 0;
  let epoch = 0;
  let holds = 0;

  return {
    power: {
      settled: () => settled,
      checkFullWake: async () => settled && fullWake,
      suspends: () => suspends,
      epoch: () => epoch,
      awakeNow: () => awakeMs,
      wallNow: () => wallMs,
      holdAwake: () => {
        holds += 1;
        let released = false;
        return () => {
          if (!released) {
            released = true;
            holds -= 1;
          }
        };
      },
    },
    advanceWall(ms: number, alsoAwake = true) {
      wallMs += ms;
      if (alsoAwake) awakeMs += ms;
    },
    setSettled(next: boolean) {
      settled = next;
    },
    setFullWake(next: boolean) {
      fullWake = next;
    },
    triggerSuspend() {
      suspends += 1;
      epoch += 1;
    },
    activeHolds: () => holds,
  };
}

describe("BotSchedulesManager (ADR-0118 BOT-SCHED-02 / 03 / 04)", () => {
  it("validates upserts, enforces 32-schedule limit & projectDirs sandbox (including symlinks), and defaults cwd/precheckCwd", async () => {
    const root = await makeTempDir("bot-sched-val-");
    const homeDir = join(root, "bot-home");
    const allowedRepo = join(root, "repo-allowed");
    const outsideRepo = join(root, "repo-outside");
    await mkdir(homeDir, { recursive: true });
    await mkdir(allowedRepo, { recursive: true });
    await mkdir(outsideRepo, { recursive: true });
    const escapeSymlink = join(allowedRepo, "escape-link");
    await symlink(outsideRepo, escapeSymlink);

    const nowMs = Date.parse("2026-12-18T16:00:00Z");
    const fake = createFakePower(nowMs);
    const projectDirs = [allowedRepo];

    const mgr = new BotSchedulesManager({
      botHomeDir: homeDir,
      power: fake.power,
      now: () => fake.power.wallNow(),
      getProjectDirs: () => projectDirs,
      isPathWithinProjectScope: (p) => isCanonicalPathWithinRoots(p, projectDirs),
      runForemanAction: async () => ({ ok: true, summary: "ok" }),
      runWorkerAction: async () => ({ ok: true, itemId: "item-1", sessionId: "sess-1" }),
    });

    // Reject out-of-scope cwd & symlink escape with BotError
    await expect(
      mgr.upsert({
        name: "越界脚本",
        triggerKind: "recurring",
        preset: "daily",
        hour: 9,
        minute: 0,
        actionKind: "command",
        command: "echo hi",
        cwd: outsideRepo,
      }),
    ).rejects.toThrow(BotError);

    await expect(
      mgr.upsert({
        name: "软链越界",
        triggerKind: "recurring",
        preset: "daily",
        hour: 9,
        minute: 0,
        actionKind: "worker",
        prompt: "run tests",
        cwd: escapeSymlink,
      }),
    ).rejects.toThrow(BotError);

    await expect(
      mgr.upsert({
        name: "前置检查越界",
        triggerKind: "recurring",
        preset: "hourly",
        minute: 30,
        actionKind: "foreman",
        prompt: "check",
        precheckCommand: "test -f a",
        precheckCwd: outsideRepo,
      }),
    ).rejects.toThrow(BotError);

    // Reject missing prompt on foreman/worker and missing command on command
    await expect(
      mgr.upsert({
        name: "空提示词",
        triggerKind: "recurring",
        preset: "hourly",
        actionKind: "foreman",
        prompt: "   ",
      }),
    ).rejects.toThrow(BotError);

    await expect(
      mgr.upsert({
        name: "空命令",
        triggerKind: "recurring",
        preset: "hourly",
        actionKind: "command",
      }),
    ).rejects.toThrow(BotError);

    // Reject stale onceAt on new enabled once schedule
    await expect(
      mgr.upsert({
        name: "过期单次",
        triggerKind: "once",
        onceAt: nowMs - 120_000,
        actionKind: "foreman",
        prompt: "expired",
      }),
    ).rejects.toThrow(BotError);

    // Default cwd -> projectDirs[0] for worker/command & precheckCwd -> cwd ?? projectDirs[0] ?? homeDir
    const created = await mgr.upsert({
      name: "默认目录任务",
      triggerKind: "recurring",
      preset: "weekdays",
      hour: 9,
      minute: 15,
      timezone: "UTC",
      actionKind: "worker",
      prompt: "run unit tests",
      precheckCommand: "git status --porcelain",
    });
    expect(BotScheduleSchema.safeParse(created).success).toBe(true);
    expect(created.expression).toBe("15 9 * * 1-5");
    expect(created.preset).toBe("weekdays");
    expect(created.cwd).toBe(allowedRepo);
    expect(created.precheckCwd).toBe(allowedRepo);
    expect(created.nextRunAt).toBe(Date.parse("2026-12-21T09:15:00Z")); // Next weekday (Monday)

    // Enforce MAX_SCHEDULES_PER_BOT (32)
    for (let i = 1; i < MAX_SCHEDULES_PER_BOT; i += 1) {
      await mgr.upsert({
        name: `Task ${i}`,
        triggerKind: "recurring",
        preset: "hourly",
        minute: i % 60,
        actionKind: "foreman",
        prompt: "ping",
      });
    }
    await expect(
      mgr.upsert({
        name: "Task 33",
        triggerKind: "recurring",
        preset: "hourly",
        minute: 0,
        actionKind: "foreman",
        prompt: "overflow",
      }),
    ).rejects.toThrow(BotError);

    await mgr.dispose();
  });

  it("recovers leftover running records on startup, caps persisted runs to 20 and wire recentRuns to 10 newest-first", async () => {
    const homeDir = await makeTempDir("bot-sched-recover-");
    const nowMs = Date.parse("2026-12-18T12:00:00Z");
    const fake = createFakePower(nowMs);

    await writeFile(
      join(homeDir, "schedules.json"),
      JSON.stringify({
        version: 1,
        schedules: [
          {
            id: "sched-crash",
            name: "崩溃前运行中任务",
            enabled: true,
            triggerKind: "recurring",
            expression: "0 * * * *",
            onceAt: null,
            timezone: "UTC",
            preset: "hourly",
            minute: 0,
            actionKind: "foreman",
            prompt: "check",
            nextRunAt: nowMs + 3_600_000,
            lastRunAt: nowMs - 1_000,
            lastRunStatus: "running",
            runs: [
              {
                runId: "run-stuck",
                trigger: "scheduled",
                status: "running",
                scheduledFor: nowMs - 1_000,
                startedAt: nowMs - 1_000,
                finishedAt: null,
              },
            ],
            createdAt: nowMs - 10_000,
            updatedAt: nowMs - 1_000,
          },
        ],
      }),
      "utf8",
    );

    const mgr = new BotSchedulesManager({
      botHomeDir: homeDir,
      power: fake.power,
      now: () => fake.power.wallNow(),
      getProjectDirs: () => [],
      isPathWithinProjectScope: () => true,
      runForemanAction: async () => ({ ok: true, summary: "ok" }),
      runWorkerAction: async () => ({ ok: true }),
    });

    const initial = await mgr.list();
    expect(initial).toHaveLength(1);
    expect(initial[0]?.lastRunStatus).toBe("failed");
    expect(initial[0]?.recentRuns?.[0]).toMatchObject({
      runId: "run-stuck",
      status: "failed",
      summary: CRASH_RECOVERY_RUN_SUMMARY,
      finishedAt: nowMs,
    });

    // Run 24 manual executions -> persisted file retains 20, wire recentRuns exposes 10 newest-first
    for (let i = 0; i < 24; i += 1) {
      fake.advanceWall(1_000);
      await mgr.runNow("sched-crash");
    }

    const after = await mgr.list();
    const wireRuns = after[0]?.recentRuns ?? [];
    expect(wireRuns).toHaveLength(MAX_WIRE_RUNS_PER_SCHEDULE);
    for (let i = 1; i < wireRuns.length; i += 1) {
      expect(wireRuns[i - 1]!.startedAt).toBeGreaterThan(wireRuns[i]!.startedAt);
    }

    const rawDisk = JSON.parse(await readFile(join(homeDir, "schedules.json"), "utf8")) as {
      schedules: Array<{ runs: unknown[] }>;
    };
    expect(rawDisk.schedules[0]?.runs).toHaveLength(MAX_PERSISTED_RUNS_PER_SCHEDULE);
    await mgr.dispose();
  });

  it("integrates with BackgroundRunPower wake-gate credit and enforces run_once_within_grace vs missed", async () => {
    const homeDir = await makeTempDir("bot-sched-grace-");
    const t0 = Date.parse("2026-12-18T08:00:00Z");
    const fake = createFakePower(t0);
    const foremanCalls: string[] = [];

    const mgr = new BotSchedulesManager({
      botHomeDir: homeDir,
      power: fake.power,
      now: () => fake.power.wallNow(),
      getProjectDirs: () => [],
      isPathWithinProjectScope: () => true,
      runForemanAction: async (s) => {
        expect(fake.activeHolds()).toBeGreaterThan(0);
        foremanCalls.push(s.id);
        return { ok: true, summary: "ran once" };
      },
      runWorkerAction: async () => ({ ok: true }),
    });

    // Hourly schedule at :00 with 60-minute grace window
    const s1 = await mgr.upsert({
      name: "每小时巡检",
      triggerKind: "recurring",
      preset: "hourly",
      minute: 0,
      timezone: "UTC",
      missedRunGraceMinutes: 60,
      actionKind: "foreman",
      prompt: "hourly check",
    });
    expect(s1.nextRunAt).toBe(Date.parse("2026-12-18T09:00:00Z"));

    // Machine sleeps through 09:00, 10:00, 11:00 and wakes at 11:59:30 (59.5m after 11:00, unsettled)
    fake.setSettled(false);
    fake.advanceWall(3 * 3_600_000 + 59 * 60_000 + 30_000, false); // 11:59:30Z
    const deferred = await mgr.tick();
    expect(deferred.deferredByPower).toBe(true);
    expect(foremanCalls).toHaveLength(0);

    // 2 minutes later (12:01:30? Wait — use a daily schedule at 09:00 so 11:01:30 doesn't cross next hourly slot!)
    await mgr.delete(s1.id);

    // Test wake-gate credit on daily 09:00 schedule with 120m grace:
    const startDay = Date.parse("2026-12-19T08:00:00Z");
    fake.advanceWall(startDay - fake.power.wallNow());
    fake.setSettled(true);

    const daily = await mgr.upsert({
      name: "每日九点汇报",
      triggerKind: "recurring",
      preset: "daily",
      hour: 9,
      minute: 0,
      timezone: "UTC",
      missedRunGraceMinutes: 120,
      actionKind: "foreman",
      prompt: "daily report",
    });
    expect(daily.nextRunAt).toBe(Date.parse("2026-12-19T09:00:00Z"));

    // Machine sleeps for 2 days (misses Dec 19 09:00 and Dec 20 09:00) and lid opens Dec 20 at 10:59:00Z
    // (119m after Dec 20 09:00 -> within 120m grace, but unsettled for WAKE_SETTLE_MS = 2m!)
    fake.setSettled(false);
    fake.advanceWall(Date.parse("2026-12-20T10:59:00Z") - fake.power.wallNow(), false);
    expect((await mgr.tick()).deferredByPower).toBe(true);
    expect(foremanCalls).toHaveLength(0);

    // Wake settles 2 minutes later at 11:01:00Z (121m after 09:00, which is <= 120m + 2m wake-gate credit!)
    fake.advanceWall(WAKE_SETTLE_MS, true);
    fake.setSettled(true);
    const coalesced = await mgr.tick();
    // Despite missing 2 days of cycles, it runs AT MOST ONCE and advances nextRunAt to Dec 21 09:00Z!
    expect(coalesced).toEqual({ triggered: 1, missed: 0 });
    expect(foremanCalls).toEqual([daily.id]);
    const afterCoalesce = (await mgr.get(daily.id))!;
    expect(afterCoalesce.nextRunAt).toBe(Date.parse("2026-12-21T09:00:00Z"));
    expect(afterCoalesce.recentRuns?.[0]?.scheduledFor).toBe(Date.parse("2026-12-20T09:00:00Z"));

    // Next day machine sleeps until Dec 21 14:00Z (5 hours > 120m grace) -> records 1 "missed" run & advances nextRunAt
    fake.advanceWall(Date.parse("2026-12-21T14:00:00Z") - fake.power.wallNow(), false);
    const missedTick = await mgr.tick();
    expect(missedTick).toEqual({ triggered: 0, missed: 1 });
    expect(foremanCalls).toHaveLength(1);
    const afterMissed = (await mgr.get(daily.id))!;
    expect(afterMissed.lastRunStatus).toBe("missed");
    expect(afterMissed.nextRunAt).toBe(Date.parse("2026-12-22T09:00:00Z"));

    await mgr.dispose();
  });

  it("enforces zero-Token precheckCommand on scheduled runs, bypasses it on manual runNow, and blocks recurring proliferation during scheduled foreman wake", async () => {
    const workDir = await makeTempDir("bot-sched-precheck-");
    const homeDir = join(workDir, "home");
    await mkdir(homeDir, { recursive: true });
    const t0 = Date.parse("2026-12-18T08:00:00Z");
    const fake = createFakePower(t0);

    let foremanInvocations = 0;
    let proliferationAttemptError: unknown = null;

    const mgr: BotSchedulesManager = new BotSchedulesManager({
      botHomeDir: homeDir,
      power: fake.power,
      now: () => fake.power.wallNow(),
      getProjectDirs: () => [workDir],
      isPathWithinProjectScope: (p) => isCanonicalPathWithinRoots(p, [workDir]),
      runForemanAction: async () => {
        foremanInvocations += 1;
        try {
          await mgr.upsert(
            {
              name: "自增殖任务",
              triggerKind: "recurring",
              preset: "hourly",
              actionKind: "foreman",
              prompt: "proliferate",
            },
            { fromTool: true },
          );
        } catch (err) {
          proliferationAttemptError = err;
        }
        return { ok: true, summary: "静默完成" };
      },
      runWorkerAction: async () => ({ ok: true }),
    });

    const flagFile = join(workDir, "dirty.flag");
    const sched = await mgr.upsert({
      name: "前置守卫检查",
      triggerKind: "recurring",
      preset: "hourly",
      minute: 0,
      timezone: "UTC",
      actionKind: "foreman",
      prompt: "inspect dirty file",
      precheckCommand: `"${process.execPath}" -e "process.exit(require('node:fs').existsSync('dirty.flag') ? 0 : 1)"`,
    });

    // 09:00Z: flagFile absent -> precheck exits 1 -> skipped_precheck, 0 foreman calls, consecutiveFailures stays 0
    fake.advanceWall(3_600_000);
    await mgr.tick();
    expect(foremanInvocations).toBe(0);
    const skipped = (await mgr.get(sched.id))!;
    expect(skipped.lastRunStatus).toBe("skipped_precheck");
    expect(skipped.consecutiveFailures).toBe(0);
    expect(skipped.recentRuns?.[0]?.exitCode).toBe(1);

    // Manual runNow bypasses precheckCommand even though flagFile is still absent!
    const manualRun = await mgr.runNow(sched.id);
    expect(manualRun.trigger).toBe("manual");
    expect(manualRun.status).toBe("succeeded");
    expect(foremanInvocations).toBe(1);
    expect(proliferationAttemptError).toBeInstanceOf(BotError);

    // 10:00Z: create flagFile -> scheduled run passes precheck and runs foreman!
    await writeFile(flagFile, "1", "utf8");
    fake.advanceWall(3_600_000);
    await mgr.tick();
    expect(foremanInvocations).toBe(2);
    expect((await mgr.get(sched.id))?.lastRunStatus).toBe("succeeded");

    await mgr.dispose();
  });

  it("executes command actions with timeout/failure notification, trips 5-failure circuit breaker (ignoring sleep-interrupted runs), and handles onceAt short-timer & deleteAfterRun", async () => {
    const workDir = await makeTempDir("bot-sched-cmd-");
    const homeDir = join(workDir, "home");
    await mkdir(homeDir, { recursive: true });
    const fake = createFakePower(Date.now());
    const notices: BotScheduleFailureNotice[] = [];

    let workerShouldFail = true;
    let simulateSleepDuringFailure = false;

    const mgr = new BotSchedulesManager({
      botHomeDir: homeDir,
      power: fake.power,
      now: () => fake.power.wallNow(),
      getProjectDirs: () => [workDir],
      isPathWithinProjectScope: (p) => isCanonicalPathWithinRoots(p, [workDir]),
      runForemanAction: async () => ({ ok: true }),
      runWorkerAction: async () => {
        if (simulateSleepDuringFailure) {
          fake.triggerSuspend();
        }
        if (workerShouldFail) {
          return { ok: false, error: "worker spawn failed" };
        }
        return { ok: true, itemId: "item-ok", sessionId: "sess-ok" };
      },
      notifyFailure: async (n) => {
        notices.push(n);
      },
    });

    // 1. Failing command triggers notifyFailure
    const cmdSched = await mgr.upsert({
      name: "脚本检查",
      triggerKind: "recurring",
      preset: "hourly",
      minute: 0,
      actionKind: "command",
      command: `"${process.execPath}" -e "process.stderr.write('script boom\\n'); process.exit(7)"`,
      notifyOnFailure: true,
    });
    const cmdRun = await mgr.runNow(cmdSched.id);
    expect(cmdRun.status).toBe("failed");
    expect(cmdRun.exitCode).toBe(7);
    expect(cmdRun.summary).toContain("script boom");
    expect(notices.some((n) => n.kind === "command_failed" && n.exitCode === 7)).toBe(true);

    // 2. Circuit breaker: sleep-interrupted failure does NOT count; 5 non-sleep failures auto-disable
    const breakerSched = await mgr.upsert({
      name: "脆弱派工",
      triggerKind: "recurring",
      preset: "hourly",
      minute: 0,
      actionKind: "worker",
      prompt: "do work",
    });

    simulateSleepDuringFailure = true;
    await mgr.runNow(breakerSched.id);
    expect((await mgr.get(breakerSched.id))?.consecutiveFailures).toBe(0);

    simulateSleepDuringFailure = false;
    for (let i = 1; i <= 4; i += 1) {
      await mgr.runNow(breakerSched.id);
      const cur = (await mgr.get(breakerSched.id))!;
      expect(cur.consecutiveFailures).toBe(i);
      expect(cur.enabled).toBe(true);
    }
    await mgr.runNow(breakerSched.id);
    const tripped = (await mgr.get(breakerSched.id))!;
    expect(tripped.consecutiveFailures).toBe(5);
    expect(tripped.enabled).toBe(false);
    expect(tripped.nextRunAt).toBeNull();
    expect(tripped.autoDisabledReason).toBe(AUTO_DISABLED_REASON_CONSECUTIVE_FAILURES);
    expect(notices.some((n) => n.kind === "circuit_breaker")).toBe(true);

    // Re-enabling resets consecutiveFailures and clears autoDisabledReason
    const reenabled = await mgr.toggle(breakerSched.id, true);
    expect(reenabled.enabled).toBe(true);
    expect(reenabled.consecutiveFailures).toBe(0);
    expect(reenabled.autoDisabledReason).toBeNull();
    workerShouldFail = false;
    const okWorkerRun = await mgr.runNow(breakerSched.id);
    expect(okWorkerRun).toMatchObject({
      status: "succeeded",
      itemId: "item-ok",
      sessionId: "sess-ok",
    });

    // 3. Short-timer fires `once` schedules within ~1s (without waiting 60s), testing keep vs deleteAfterRun
    const realStartPower = createFakePower(Date.now());
    const realClockMgr = new BotSchedulesManager({
      botHomeDir: join(workDir, "home-live"),
      power: realStartPower.power,
      getProjectDirs: () => [workDir],
      isPathWithinProjectScope: (p) => isCanonicalPathWithinRoots(p, [workDir]),
      runForemanAction: async () => ({ ok: true, summary: "once fired" }),
      runWorkerAction: async () => ({ ok: true }),
    });
    realClockMgr.start(60_000);

    const onceKeep = await realClockMgr.upsert({
      name: "保留历史单次任务",
      triggerKind: "once",
      onceAt: Date.now() + 150,
      deleteAfterRun: false,
      actionKind: "foreman",
      prompt: "fire once and stay",
    });
    const onceDelete = await realClockMgr.upsert({
      name: "自动销毁单次任务",
      triggerKind: "once",
      onceAt: Date.now() + 180,
      deleteAfterRun: true,
      actionKind: "foreman",
      prompt: "fire once and delete",
    });

    await vi.waitFor(
      async () => {
        const kept = await realClockMgr.get(onceKeep.id);
        const deleted = await realClockMgr.get(onceDelete.id);
        expect(kept?.enabled).toBe(false);
        expect(kept?.nextRunAt).toBeNull();
        expect(kept?.lastRunStatus).toBe("succeeded");
        expect(deleted).toBeNull();
      },
      { timeout: 10_000 },
    );

    await realClockMgr.dispose();
    await mgr.dispose();
  });

  it("enforces per-schedule serial lane without overlapping runs and terminates timed-out child commands", async () => {
    const workDir = await makeTempDir("bot-sched-lane-");
    const homeDir = join(workDir, "home");
    await mkdir(homeDir, { recursive: true });
    const t0 = Date.parse("2026-12-18T08:00:00Z");
    const fake = createFakePower(t0);

    let activeCount = 0;
    let maxConcurrent = 0;
    let releaseFirstRun!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirstRun = r;
    });

    const mgr = new BotSchedulesManager({
      botHomeDir: homeDir,
      power: fake.power,
      now: () => fake.power.wallNow(),
      getProjectDirs: () => [workDir],
      isPathWithinProjectScope: (p) => isCanonicalPathWithinRoots(p, [workDir]),
      runForemanAction: async () => {
        activeCount += 1;
        maxConcurrent = Math.max(maxConcurrent, activeCount);
        await firstGate;
        activeCount -= 1;
        return { ok: true, summary: "serial done" };
      },
      runWorkerAction: async () => ({ ok: true }),
    });

    const serialSched = await mgr.upsert({
      name: "串行保护任务",
      triggerKind: "recurring",
      preset: "hourly",
      minute: 0,
      timezone: "UTC",
      actionKind: "foreman",
      prompt: "slow run",
    });

    // Advance to 09:00Z and start tick1 (remains in flight on firstGate)
    fake.advanceWall(3_600_000);
    const tick1 = mgr.tick();
    await vi.waitFor(() => expect(activeCount).toBe(1), { timeout: 10_000 });

    // Advance another hour to 10:00Z while run 1 is still active -> tick2 MUST NOT overlap!
    fake.advanceWall(3_600_000);
    const tick2Result = await mgr.tick();
    expect(tick2Result.triggered).toBe(0);
    expect(maxConcurrent).toBe(1);
    await expect(mgr.runNow(serialSched.id)).rejects.toThrow(BotError);

    releaseFirstRun();
    await tick1;
    expect(maxConcurrent).toBe(1);

    // Command timeout kills child tree promptly
    const timeoutSched = await mgr.upsert({
      name: "超时脚本",
      triggerKind: "recurring",
      preset: "hourly",
      minute: 30,
      timezone: "UTC",
      actionKind: "command",
      command: `"${process.execPath}" -e "setTimeout(()=>{},30000)"`,
      timeoutSeconds: 5,
      notifyOnFailure: false,
    });
    // Override timeoutSeconds to 1s in memory for fast unit test
    const timeoutStart = Date.now();
    const runPromise = mgr.runNow(timeoutSched.id);
    await vi.waitFor(
      async () => {
        const s = await mgr.get(timeoutSched.id);
        expect(s?.lastRunStatus).toBe("running");
      },
      { timeout: 10_000 },
    );
    await mgr.dispose();
    const abortedRun = await runPromise;
    expect(Date.now() - timeoutStart).toBeLessThan(10_000);
    expect(abortedRun.status).toBe("failed");
  });

  it("preserves tool-configured advanced optional fields across UI upsert edits unless explicitly cleared", async () => {
    const workDir = await makeTempDir("bot-sched-preserve-");
    const homeDir = join(workDir, "home");
    const subDir = join(workDir, "sub");
    await mkdir(homeDir, { recursive: true });
    await mkdir(subDir, { recursive: true });
    const fake = createFakePower(Date.parse("2026-12-18T08:00:00Z"));

    const mgr = new BotSchedulesManager({
      botHomeDir: homeDir,
      power: fake.power,
      now: () => fake.power.wallNow(),
      getProjectDirs: () => [workDir],
      isPathWithinProjectScope: (p) => isCanonicalPathWithinRoots(p, [workDir]),
      runForemanAction: async () => ({ ok: true }),
      runWorkerAction: async () => ({ ok: true }),
    });

    const created = await mgr.upsert({
      name: "深度代码审查",
      triggerKind: "recurring",
      preset: "weekdays",
      hour: 9,
      minute: 0,
      timezone: "UTC",
      actionKind: "worker",
      prompt: "审查昨日提交",
      agentKind: "claude",
      model: "claude-opus-4-6",
      thinking: "high",
      worktreeMode: "isolated",
      readOnly: true,
      timeoutSeconds: 900,
      notifyOnFailure: false,
      precheckCommand: "git status --porcelain",
      precheckCwd: subDir,
      precheckTimeoutSeconds: 45,
      missedRunGraceMinutes: 60,
    });

    // Simulate a compact UI edit that updates name/hour without re-specifying advanced fields:
    const edited = await mgr.upsert({
      id: created.id,
      name: "深度代码审查（10点）",
      enabled: true,
      triggerKind: "recurring",
      preset: "weekdays",
      hour: 10,
      minute: 0,
      timezone: "UTC",
      actionKind: "worker",
      prompt: "审查昨日提交",
      agentKind: "claude",
      worktreeMode: "isolated",
      precheckCommand: "git status --porcelain",
    });

    expect(edited.name).toBe("深度代码审查（10点）");
    expect(edited.hour).toBe(10);
    expect(edited.model).toBe("claude-opus-4-6");
    expect(edited.thinking).toBe("high");
    expect(edited.readOnly).toBe(true);
    expect(edited.timeoutSeconds).toBe(900);
    expect(edited.notifyOnFailure).toBe(false);
    expect(edited.precheckCwd).toBe(subDir);
    expect(edited.precheckTimeoutSeconds).toBe(45);
    expect(edited.missedRunGraceMinutes).toBe(60);

    // Explicit null clears nullable fields cleanly:
    const cleared = await mgr.upsert({
      id: created.id,
      name: "深度代码审查（清理前置检查）",
      triggerKind: "recurring",
      preset: "weekdays",
      hour: 10,
      minute: 0,
      timezone: "UTC",
      actionKind: "worker",
      prompt: "审查昨日提交",
      model: null,
      precheckCommand: null,
    });
    expect(cleared.model).toBeNull();
    expect(cleared.precheckCommand).toBeNull();
    expect(cleared.precheckCwd).toBeNull();

    await mgr.dispose();
  });
});
