import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createModels } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { SubscriptionQuota } from "@orbis/protocol";
import { BotManager, type BotHostCallbacks } from "./bot-manager.js";
import { BotModelResolver } from "./bot-model-resolver.js";
import {
  BotQuotaAwarenessCache,
  DEFAULT_AGY_QUOTA_QUERY_TIMEOUT_MS,
  DEFAULT_QUOTA_QUERY_TIMEOUT_MS,
  dispatchableSubscriptionAgents,
  evaluateAgentQuota,
  evaluateDispatchQuotaDecision,
  formatSubscriptionQuotasForSystemPrompt,
  resolveAgyTargetPools,
} from "./bot-quota-awareness.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initGitRepo(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await execFileAsync("git", ["init", "-b", "main"], { cwd: dir });
  await execFileAsync("git", ["config", "user.email", "bot@orbising.com"], { cwd: dir });
  await execFileAsync("git", ["config", "user.name", "Orbis Bot"], { cwd: dir });
  await writeFile(join(dir, "README.md"), "# Quota Test Repo\n", "utf8");
  await execFileAsync("git", ["add", "."], { cwd: dir });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: dir });
}

function makeFauxResolver() {
  const faux = fauxProvider({
    provider: "faux-orbis",
    models: [{ id: "pi-foreman-quota", name: "Pi Foreman Quota" }],
  });
  const models = createModels();
  models.setProvider(faux.provider);
  const resolver = new BotModelResolver({
    modelsFactory: () => models,
    preferredModelId: "faux-orbis/pi-foreman-quota",
  });
  return { faux, resolver };
}

function makeWindowQuota(
  fiveHour: number | null,
  sevenDay: number | null,
  resetsAt5h: number | null = Date.parse("2026-12-18T22:00:00Z"),
  resetsAt7d: number | null = Date.parse("2026-12-21T12:10:09Z"),
  checkedAt = Date.parse("2026-12-18T16:00:00Z"),
): SubscriptionQuota {
  return {
    checkedAt,
    windows: [
      { name: "five_hour", remainingPercent: fiveHour, resetsAt: fiveHour === null ? null : resetsAt5h },
      { name: "seven_day", remainingPercent: sevenDay, resetsAt: sevenDay === null ? null : resetsAt7d },
    ],
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("bot-quota-awareness unit helpers & cache", () => {
  it("filters dispatchable agents strictly to supported subscription kinds and maps codexDesktop -> codex", () => {
    expect(dispatchableSubscriptionAgents(["dsh", "dshDesktop", "kimiCode", "kimiCodeDesktop"])).toEqual([]);
    expect(dispatchableSubscriptionAgents(["pi", "dsh", "opencode", "hermes"])).toEqual([
      "pi",
      "opencode",
      "hermes",
    ]);
    expect(dispatchableSubscriptionAgents(["codexDesktop", "pi", "agy"])).toEqual([
      "codex",
      "agy",
      "pi",
    ]);
    expect(dispatchableSubscriptionAgents(["agy", "claude", "codex", "codexDesktop"])).toEqual([
      "codex",
      "claude",
      "agy",
    ]);
  });

  it("handles real personal OAuth AGY response (unified 'gemini' pool 0% + '3p' pool 100%) without false all-pool exhaustion", () => {
    const resetAt = Date.parse("2026-12-21T12:10:09Z");
    const livePersonalAgyQuota: SubscriptionQuota = {
      checkedAt: Date.parse("2026-12-18T16:56:19Z"),
      windows: [
        { name: "five_hour", remainingPercent: 100, resetsAt: null },
        { name: "seven_day", remainingPercent: 0, resetsAt: resetAt },
      ],
      pools: [
        {
          id: "gemini",
          label: "Gemini",
          windows: [
            { name: "five_hour", remainingPercent: null, resetsAt: null },
            { name: "seven_day", remainingPercent: 0, resetsAt: resetAt },
          ],
        },
        {
          id: "3p",
          label: "Claude & GPT (shared)",
          windows: [
            { name: "five_hour", remainingPercent: 100, resetsAt: null },
            { name: "seven_day", remainingPercent: 100, resetsAt: null },
          ],
        },
      ],
    };

    const evaluated = evaluateAgentQuota({
      agentKind: "agy",
      status: "ok",
      quota: livePersonalAgyQuota,
    });
    expect(evaluated.exhausted).toBe(false);
    expect(evaluated.partiallyExhausted).toBe(true);
    expect(evaluated.hasWarning).toBe(true);
    expect(evaluated.exhaustedPools?.map((p) => p.id)).toEqual(["gemini"]);
    expect(evaluated.availablePools?.map((p) => p.id)).toEqual(["3p"]);

    const quotasMap = new Map([["agy" as const, evaluated]]);

    // Real Orbis AGY Gemini model `gemini-4-neon` hits the unified `gemini` pool -> blocked!
    const neonDecision = evaluateDispatchQuotaDecision({
      targetAgentKind: "agy",
      requestedModel: "gemini-4-neon",
      dispatchableAgents: ["codex", "agy"],
      quotasByKind: quotasMap,
    });
    expect(neonDecision.action).toBe("block");
    if (neonDecision.action === "block") {
      expect(neonDecision.code).toBe("QUOTA_EXHAUSTED");
      expect(neonDecision.matchedPool?.id).toBe("gemini");
      expect(neonDecision.error).toContain("2026-12-21T12:10:09Z");
      expect(neonDecision.availableAlternatives).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "agy_pool", agentKind: "agy", poolId: "3p" }),
          expect.objectContaining({ kind: "agent", agentKind: "codex" }),
        ]),
      );
    }

    // 3p models (`claude-sonnet-4-5`, `gpt-5`, `o3`) hit `3p` (100%) -> allowed with quotaWarning!
    for (const model of ["claude-sonnet-4-5", "gpt-5", "o3"]) {
      const decision = evaluateDispatchQuotaDecision({
        targetAgentKind: "agy",
        requestedModel: model,
        dispatchableAgents: ["agy"],
        quotasByKind: quotasMap,
      });
      expect(decision.action).toBe("allow");
      if (decision.action === "allow") {
        expect(decision.quotaWarning).toContain("Gemini");
        expect(decision.quotaWarning).toContain("Claude & GPT (shared)");
      }
    }
  });

  it("maps split AGY pools (gemini-carbon, gemini-argon, 3p) and blocks all-pool exhaustion even without model", () => {
    const resetCarbon = Date.parse("2026-12-19T04:00:00Z");
    const splitQuota: SubscriptionQuota = {
      checkedAt: 1_000,
      windows: [
        { name: "five_hour", remainingPercent: 0, resetsAt: resetCarbon },
        { name: "seven_day", remainingPercent: 18, resetsAt: Date.parse("2026-12-22T00:00:00Z") },
      ],
      pools: [
        {
          id: "gemini-carbon",
          label: "Gemini Carbon",
          windows: [
            { name: "five_hour", remainingPercent: 0, resetsAt: resetCarbon },
            { name: "seven_day", remainingPercent: 25, resetsAt: null },
          ],
        },
        {
          id: "gemini-argon",
          label: "Gemini Argon",
          windows: [
            { name: "five_hour", remainingPercent: 18, resetsAt: Date.parse("2026-12-18T21:00:00Z") },
            { name: "seven_day", remainingPercent: 60, resetsAt: null },
          ],
        },
        {
          id: "3p",
          label: "Claude & GPT (shared)",
          windows: [
            { name: "five_hour", remainingPercent: 90, resetsAt: null },
            { name: "seven_day", remainingPercent: 85, resetsAt: null },
          ],
        },
      ],
    };

    const evaluated = evaluateAgentQuota({ agentKind: "agy", status: "ok", quota: splitQuota });
    expect(resolveAgyTargetPools("gemini-carbon-pro", evaluated.pools!).matched.map((p) => p.id)).toEqual([
      "gemini-carbon",
    ]);
    expect(resolveAgyTargetPools("gemini-argon-flash", evaluated.pools!).matched.map((p) => p.id)).toEqual([
      "gemini-argon",
    ]);
    expect(resolveAgyTargetPools("claude-opus-4-6", evaluated.pools!).matched.map((p) => p.id)).toEqual(["3p"]);
    expect(resolveAgyTargetPools("o3-mini", evaluated.pools!).matched.map((p) => p.id)).toEqual(["3p"]);

    const map = new Map([["agy" as const, evaluated]]);
    const carbonBlocked = evaluateDispatchQuotaDecision({
      targetAgentKind: "agy",
      requestedModel: "gemini-carbon-pro",
      dispatchableAgents: ["agy"],
      quotasByKind: map,
    });
    expect(carbonBlocked.action).toBe("block");

    const argonAllowed = evaluateDispatchQuotaDecision({
      targetAgentKind: "agy",
      requestedModel: "gemini-argon-flash",
      dispatchableAgents: ["agy"],
      quotasByKind: map,
    });
    expect(argonAllowed.action).toBe("allow");
    if (argonAllowed.action === "allow") {
      expect(argonAllowed.quotaWarning).toContain("Gemini Carbon");
      expect(argonAllowed.quotaWarning).toContain("[额度不足]");
    }

    // All pools exhausted -> blocks even without requestedModel
    const allZeroQuota: SubscriptionQuota = {
      checkedAt: 2_000,
      windows: [
        { name: "five_hour", remainingPercent: 0, resetsAt: resetCarbon },
        { name: "seven_day", remainingPercent: 0, resetsAt: resetCarbon },
      ],
      pools: splitQuota.pools!.map((p) => ({
        ...p,
        windows: [
          { name: "five_hour", remainingPercent: 0, resetsAt: resetCarbon },
          { name: "seven_day", remainingPercent: 0, resetsAt: resetCarbon },
        ],
      })),
    };
    const allZeroEval = evaluateAgentQuota({ agentKind: "agy", status: "ok", quota: allZeroQuota });
    expect(allZeroEval.exhausted).toBe(true);
    const allZeroDecision = evaluateDispatchQuotaDecision({
      targetAgentKind: "agy",
      dispatchableAgents: ["agy", "pi"],
      quotasByKind: new Map([["agy" as const, allZeroEval]]),
    });
    expect(allZeroDecision).toMatchObject({
      action: "block",
      code: "QUOTA_EXHAUSTED",
      availableAlternatives: [expect.objectContaining({ kind: "agent", agentKind: "pi" })],
    });
  });

  it("deduplicates concurrent requests, enforces ok/error TTLs, times out hung queries, and syncs on explicit tool refresh", async () => {
    let clock = 10_000;
    const cache = new BotQuotaAwarenessCache({
      okTtlMs: 90_000,
      errorTtlMs: 20_000,
      timeoutMs: 60,
      now: () => clock,
    });

    let codexPercent = 75;
    const queryFn = vi.fn(async (args?: { agentKind?: string; includeStandby?: boolean }) => {
      if (args?.agentKind === "claude") {
        // Simulate a hung network request exceeding 60ms timeout
        await new Promise((resolve) => setTimeout(resolve, 250));
        return { checkedAt: clock, results: [] };
      }
      const kinds = (args?.agentKind ? [args.agentKind] : ["codex", "agy"]) as Array<"codex" | "claude" | "agy">;
      return {
        checkedAt: clock,
        results: kinds.map((k) => ({
          agentKind: k,
          status: "ok" as const,
          quota: makeWindowQuota(codexPercent, 80),
        })),
      };
    });

    // Concurrent calls for codex dedupe into 1 upstream call
    const [r1, r2, r3] = await Promise.all([
      cache.getOne("codex", queryFn),
      cache.getOne("codex", queryFn),
      cache.getMany(["codex"], queryFn),
    ]);
    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(r1?.minRemainingPercent).toBe(75);
    expect(r2?.minRemainingPercent).toBe(75);
    expect(r3.get("codex")?.minRemainingPercent).toBe(75);

    // Within 90s okTtlMs -> cached, no new call
    clock += 89_000;
    codexPercent = 40;
    expect((await cache.getOne("codex", queryFn))?.minRemainingPercent).toBe(75);
    expect(queryFn).toHaveBeenCalledTimes(1);

    // Explicit query_subscription_quota tool call refreshes cache immediately before TTL expiry
    codexPercent = 0;
    await cache.refreshFromToolCall({ agentKind: "codex" }, queryFn);
    expect(queryFn).toHaveBeenCalledTimes(2);
    expect((await cache.getOne("codex", queryFn))?.exhausted).toBe(true);
    expect(queryFn).toHaveBeenCalledTimes(2);

    // Hung claude query times out cleanly in ~60ms with exhausted=false and caches for 20s errorTtlMs
    const start = Date.now();
    const claudeTimedOut = await cache.getOne("claude", queryFn);
    expect(Date.now() - start).toBeLessThan(200);
    expect(claudeTimedOut).toMatchObject({
      agentKind: "claude",
      status: "error",
      error: "订阅配额查询超时",
      exhausted: false,
    });
    expect(queryFn).toHaveBeenCalledTimes(3);

    // Within 20s errorTtlMs -> hits short error cache without re-stalling
    clock += 15_000;
    await cache.getOne("claude", queryFn);
    expect(queryFn).toHaveBeenCalledTimes(3);

    // After 20s errorTtlMs -> expires and re-queries
    clock += 6_000;
    await cache.getOne("claude", queryFn);
    expect(queryFn).toHaveBeenCalledTimes(4);
  });

  it("formats system prompt quota lines with [额度已耗尽], [额度不足], resetsAt, and remaining alternatives", () => {
    const reset5h = Date.parse("2026-12-18T21:30:00Z");
    const reset7d = Date.parse("2026-12-21T12:10:09Z");
    const lines = formatSubscriptionQuotasForSystemPrompt(
      [
        evaluateAgentQuota({
          agentKind: "codex",
          status: "ok",
          quota: makeWindowQuota(0, 55, reset5h, reset7d),
        }),
        evaluateAgentQuota({
          agentKind: "claude",
          status: "ok",
          quota: makeWindowQuota(15, 70, reset5h, reset7d),
        }),
      ],
      ["codex", "claude", "pi"],
    );
    const joined = lines.join("\n");
    expect(joined).toContain("codex [额度已耗尽]");
    expect(joined).toContain("2026-12-18T21:30:00Z");
    expect(joined).toContain("claude [额度不足]");
    expect(joined).toContain("15%");
    expect(joined).toContain("配额告警：codex (0%) 已耗尽；当前仍可用：claude (最低剩余 15%)、pi。");
  });

  it("gives agy a 12s default CLI quota budget while keeping 2.8s for fast HTTP agents", async () => {
    expect(DEFAULT_QUOTA_QUERY_TIMEOUT_MS).toBe(2_800);
    expect(DEFAULT_AGY_QUOTA_QUERY_TIMEOUT_MS).toBe(12_000);
    vi.useFakeTimers();
    try {
      const cache = new BotQuotaAwarenessCache({ now: () => 1_000 });
      const queryFn = vi.fn(async (args?: { agentKind?: string }) => {
        await new Promise((resolve) => setTimeout(resolve, 5_600));
        return {
          checkedAt: 1_000,
          results: [
            {
              agentKind: args?.agentKind ?? "agy",
              status: "ok" as const,
              quota: makeWindowQuota(91, 79),
            },
          ],
        };
      });

      const codexPromise = cache.getOne("codex", queryFn);
      const agyPromise = cache.getOne("agy", queryFn);
      await vi.advanceTimersByTimeAsync(3_000);
      const codexResult = await codexPromise;
      expect(codexResult).toMatchObject({
        agentKind: "codex",
        status: "error",
        error: "订阅配额查询超时",
      });

      await vi.advanceTimersByTimeAsync(3_000);
      const agyResult = await agyPromise;
      expect(agyResult).toMatchObject({
        agentKind: "agy",
        status: "ok",
        minRemainingPercent: 79,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("BotManager pre-dispatch quota awareness end-to-end", () => {
  it("injects quota snapshot into system prompt, exposes quotas in look_around & worker_launch_options, only queries dispatchable agents, and refreshes on query_subscription_quota", async () => {
    const root = await makeTempDir("orbis-bot-quota-prompt-");
    const repo = join(root, "repo");
    await initGitRepo(repo);
    const { faux, resolver } = makeFauxResolver();
    const now = 100_000;
    const manager = new BotManager(root, {
      modelResolver: resolver,
      quotaCacheOptions: { okTtlMs: 90_000, errorTtlMs: 20_000, timeoutMs: 500, now: () => now },
    });

    let agyGeminiPercent = 12;
    const resetAt = Date.parse("2026-12-21T12:10:09Z");
    const queryQuota = vi.fn(async (args?: { agentKind?: string; includeStandby?: boolean }) => {
      const kinds = (args?.agentKind ? [args.agentKind] : ["codex", "claude", "agy"]) as Array<"codex" | "claude" | "agy">;
      return {
        checkedAt: now,
        results: kinds.map((kind) => {
          if (kind === "agy") {
            return {
              agentKind: "agy" as const,
              providerName: "user@gmail.com",
              status: "ok" as const,
              quota: {
                checkedAt: now,
                windows: [
                  { name: "five_hour" as const, remainingPercent: 100, resetsAt: null },
                  { name: "seven_day" as const, remainingPercent: agyGeminiPercent, resetsAt: resetAt },
                ],
                pools: [
                  {
                    id: "gemini",
                    label: "Gemini",
                    windows: [
                      { name: "five_hour" as const, remainingPercent: null, resetsAt: null },
                      { name: "seven_day" as const, remainingPercent: agyGeminiPercent, resetsAt: resetAt },
                    ],
                  },
                  {
                    id: "3p",
                    label: "Claude & GPT (shared)",
                    windows: [
                      { name: "five_hour" as const, remainingPercent: 100, resetsAt: null },
                      { name: "seven_day" as const, remainingPercent: 100, resetsAt: null },
                    ],
                  },
                ],
              },
            };
          }
          return {
            agentKind: kind,
            status: "ok" as const,
            quota: makeWindowQuota(85, 90, null, null, now),
          };
        }),
      };
    });

    // Notice `claude` is NOT in dispatchableAgents -> must NEVER be queried automatically!
    manager.attachHost({
      availableAgents: () => ["codex", "pi"],
      dispatchableAgents: () => ["codex", "pi", "agy"],
      listSessions: async () => [],
      listKnownDirectories: async () => [repo],
      runtimeStatus: () => "idle",
      activateSession: async () => ({ runtimeId: "rt-1", sessionId: "s-1", agentKind: "codex" }),
      sendPrompt: async () => true,
      workerLaunchOptions: async () => ({
        binding: "agy-acp-v1:isolated",
        defaults: {},
        models: [],
        permissions: [
          {
            id: "agy-tool-approval",
            label: "Approval",
            currentValue: "ask",
            options: [{ value: "ask", label: "Ask" }, { value: "auto-tools", label: "Auto" }],
          },
        ],
      }),
      querySubscriptionQuota: queryQuota,
    });

    try {
      const sysPrompt = await manager.buildSystemPrompt();
      expect(sysPrompt).toContain("可调度 Agent：codex、pi、agy。");
      expect(sysPrompt).toContain("订阅配额状态：");
      expect(sysPrompt).toContain("Gemini（id=gemini） [额度不足]：7d 剩余 12% [额度不足]（重置 2026-12-21T12:10:09Z）");
      expect(sysPrompt).toContain("Claude & GPT (shared)（id=3p）：5h 剩余 100% / 7d 剩余 100%");
      // Verified: only dispatchable subscription agents (`codex`, `agy`, `pi`) were queried; `claude`, `opencode`, `hermes` were skipped!
      expect(queryQuota.mock.calls.map((c) => c[0]?.agentKind).sort()).toEqual(["agy", "codex", "pi"]);

      let lookAroundResult: any;
      let launchOptionsResult: any;
      faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall("look_around", {}),
          fauxToolCall("worker_launch_options", { agentKind: "agy", repoPath: repo }),
        ]),
        (ctx) => {
          const toolMsgs = ctx.messages.filter((m) => m.role === "toolResult");
          lookAroundResult = JSON.parse(
            toolMsgs.find((m) => m.toolName === "look_around")!.content.map((c: any) => c.text).join(""),
          );
          launchOptionsResult = JSON.parse(
            toolMsgs.find((m) => m.toolName === "worker_launch_options")!.content.map((c: any) => c.text).join(""),
          );
          // Now simulate AGY Gemini pool dropping to 0% and explicitly calling query_subscription_quota
          agyGeminiPercent = 0;
          return fauxAssistantMessage([
            fauxToolCall("query_subscription_quota", { agentKind: "agy" }),
          ]);
        },
        () => fauxAssistantMessage([fauxText("巡检完成")]),
      ]);

      await manager.open({ prompt: "检查现场和启动选项" });

      // Both look_around and worker_launch_options hit the warm cache without extra queries
      expect(lookAroundResult.subscriptionQuotas).toHaveLength(3);
      expect(lookAroundResult.quotaWarnings[0]).toContain("[额度不足]");
      expect(launchOptionsResult.subscriptionQuota).toMatchObject({
        agentKind: "agy",
        level: "low",
        exhausted: false,
      });
      expect(launchOptionsResult.quotaWarning).toContain("Gemini");

      // After explicit query_subscription_quota, cache immediately reflects 0% exhausted pool!
      const updatedPrompt = await manager.buildSystemPrompt();
      expect(updatedPrompt).toContain("[部分模型池额度已耗尽]");
      expect(updatedPrompt).toContain("Gemini（id=gemini） [额度已耗尽]：7d 剩余 0% [额度已耗尽]");
    } finally {
      await manager.dispose();
    }
  });

  it("auto-selects non-exhausted agent when agentKind is omitted, and fails fast BEFORE creating orphan Git worktrees when explicitly dispatching to an exhausted agent or AGY model pool", async () => {
    const root = await makeTempDir("orbis-bot-quota-dispatch-");
    const repo = join(root, "repo");
    const wtRoot = join(root, "worktrees");
    await initGitRepo(repo);
    const { faux, resolver } = makeFauxResolver();
    const manager = new BotManager(root, { modelResolver: resolver });
    await manager.configure({ worktreeRoot: wtRoot, projectDirs: [repo] });

    const resetCodex = Date.parse("2026-12-18T23:00:00Z");
    const resetGemini = Date.parse("2026-12-21T12:10:09Z");
    const activateSession = vi.fn<BotHostCallbacks["activateSession"]>(async ({ target }) => ({
      runtimeId: `${target.agentKind}:rt-${Math.random().toString(36).slice(2, 6)}`,
      sessionId: `${target.agentKind}:sess-${Math.random().toString(36).slice(2, 6)}`,
      agentKind: target.agentKind,
      ...(target.agentKind === "agy"
        ? { binding: { requested: { model: "claude-sonnet-4-5" }, confirmed: { model: "claude-sonnet-4-5" } } }
        : {}),
    }));

    manager.attachHost({
      availableAgents: () => ["codex", "claude"],
      dispatchableAgents: () => ["codex", "claude", "agy"],
      listSessions: async () => [],
      listKnownDirectories: async () => [repo],
      runtimeStatus: () => "running",
      activateSession,
      sendPrompt: async () => true,
      querySubscriptionQuota: async ({ agentKind } = {}) => {
        const kinds = agentKind ? [agentKind] : (["codex", "claude", "agy"] as const);
        return {
          checkedAt: Date.now(),
          results: kinds.map((k) => {
            if (k === "codex") {
              // Codex 5h exhausted (0%)
              return { agentKind: "codex" as const, status: "ok" as const, quota: makeWindowQuota(0, 45, resetCodex, null) };
            }
            if (k === "claude") {
              // Claude healthy (80% / 75%)
              return { agentKind: "claude" as const, status: "ok" as const, quota: makeWindowQuota(80, 75, null, null) };
            }
            // AGY: Gemini pool 0%, 3p pool 100%
            return {
              agentKind: "agy" as const,
              status: "ok" as const,
              quota: {
                checkedAt: Date.now(),
                windows: [
                  { name: "five_hour" as const, remainingPercent: 100, resetsAt: null },
                  { name: "seven_day" as const, remainingPercent: 0, resetsAt: resetGemini },
                ],
                pools: [
                  {
                    id: "gemini",
                    label: "Gemini",
                    windows: [
                      { name: "five_hour" as const, remainingPercent: null, resetsAt: null },
                      { name: "seven_day" as const, remainingPercent: 0, resetsAt: resetGemini },
                    ],
                  },
                  {
                    id: "3p",
                    label: "Claude & GPT (shared)",
                    windows: [
                      { name: "five_hour" as const, remainingPercent: 100, resetsAt: null },
                      { name: "seven_day" as const, remainingPercent: 100, resetsAt: null },
                    ],
                  },
                ],
              },
            };
          }),
        };
      },
    });

    try {
      const results: Record<string, any> = {};
      faux.setResponses([
        // 1) Explicit dispatch to exhausted codex -> blocked before worktree creation
        fauxAssistantMessage([
          fauxToolCall("dispatch_worker", {
            title: "显式派 Codex",
            prompt: "修 bug",
            repoPath: repo,
            agentKind: "codex",
            branch: "fix/should-not-exist-codex",
          }),
        ]),
        (ctx) => {
          const last = ctx.messages.filter((m) => m.role === "toolResult").at(-1)!;
          results.explicitCodex = JSON.parse(last.content.map((c: any) => c.text).join(""));
          // 2) Explicit dispatch to AGY Gemini model -> blocked before worktree creation
          return fauxAssistantMessage([
            fauxToolCall("dispatch_worker", {
              title: "显式派 AGY Neon",
              prompt: "修 UI",
              repoPath: repo,
              agentKind: "agy",
              model: "gemini-4-neon",
              branch: "fix/should-not-exist-agy-neon",
            }),
          ]);
        },
        (ctx) => {
          const last = ctx.messages.filter((m) => m.role === "toolResult").at(-1)!;
          results.explicitAgyGemini = JSON.parse(last.content.map((c: any) => c.text).join(""));
          // 3) Auto-select dispatch (no agentKind) -> skips exhausted codex and selects claude!
          return fauxAssistantMessage([
            fauxToolCall("dispatch_worker", {
              title: "自动选引擎派工",
              prompt: "实现新功能",
              repoPath: repo,
              branch: "feat/auto-selected-claude",
            }),
          ]);
        },
        (ctx) => {
          const last = ctx.messages.filter((m) => m.role === "toolResult").at(-1)!;
          results.autoSelected = JSON.parse(last.content.map((c: any) => c.text).join(""));
          // 4) Explicit dispatch to AGY 3p model (`claude-sonnet-4-5`) -> allowed with quotaWarning!
          return fauxAssistantMessage([
            fauxToolCall("dispatch_worker", {
              title: "显式派 AGY 3p",
              prompt: "审查代码",
              repoPath: repo,
              agentKind: "agy",
              model: "claude-sonnet-4-5",
              branch: "feat/agy-3p-allowed",
            }),
          ]);
        },
        (ctx) => {
          const last = ctx.messages.filter((m) => m.role === "toolResult").at(-1)!;
          results.explicitAgy3p = JSON.parse(last.content.map((c: any) => c.text).join(""));
          return fauxAssistantMessage([fauxText("完成")]);
        },
      ]);

      await manager.open({ prompt: "测试派工配额防护" });

      // Verify 1: Explicit Codex blocked with QUOTA_EXHAUSTED, no worktree created
      expect(results.explicitCodex).toMatchObject({
        ok: false,
        code: "QUOTA_EXHAUSTED",
      });
      expect(results.explicitCodex.error).toContain("2026-12-18T23:00:00Z");
      expect(results.explicitCodex.availableAlternatives).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ agentKind: "claude" }),
          expect.objectContaining({ agentKind: "agy" }),
        ]),
      );

      // Verify 2: Explicit AGY Gemini blocked with QUOTA_EXHAUSTED, lists 3p pool & claude
      expect(results.explicitAgyGemini).toMatchObject({
        ok: false,
        code: "QUOTA_EXHAUSTED",
        matchedPool: expect.objectContaining({ id: "gemini", minRemainingPercent: 0 }),
      });
      expect(results.explicitAgyGemini.availableAlternatives).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "agy_pool", poolId: "3p" }),
          expect.objectContaining({ kind: "agent", agentKind: "claude" }),
        ]),
      );
      // Exhausted peer `codex` must NOT appear in availableAlternatives!
      expect(
        results.explicitAgyGemini.availableAlternatives.some((a: any) => a.agentKind === "codex"),
      ).toBe(false);

      // Verify 3: Auto-selected agent skipped codex and launched claude
      expect(results.autoSelected).toMatchObject({
        ok: true,
        agentKind: "claude",
        branch: "feat/auto-selected-claude",
      });

      // Verify 4: Explicit AGY 3p model succeeded and attached quotaWarning
      expect(results.explicitAgy3p).toMatchObject({
        ok: true,
        agentKind: "agy",
        branch: "feat/agy-3p-allowed",
      });
      expect(results.explicitAgy3p.quotaWarning).toContain("Gemini");

      // Verify zero orphan worktrees were created for the two blocked calls!
      expect(activateSession).toHaveBeenCalledTimes(2);
      const wtEntries = await readdir(wtRoot);
      expect(wtEntries.sort()).toEqual(["agy-3p-allowed", "auto-selected-claude"].map((s) => `feat-${s}`).sort());
    } finally {
      await manager.dispose();
    }
  });

  it("never false-blocks dispatch_worker when provider uses third-party API Key (unavailable) or quota query times out / errors", async () => {
    const root = await makeTempDir("orbis-bot-quota-degrade-");
    const repo = join(root, "repo");
    await initGitRepo(repo);
    const { faux, resolver } = makeFauxResolver();
    const manager = new BotManager(root, {
      modelResolver: resolver,
      quotaCacheOptions: { timeoutMs: 60 },
    });

    const activateSession = vi.fn<BotHostCallbacks["activateSession"]>(async ({ target }) => ({
      runtimeId: `${target.agentKind}:rt-ok`,
      sessionId: `${target.agentKind}:sess-ok`,
      agentKind: target.agentKind,
    }));

    manager.attachHost({
      availableAgents: () => ["codex", "claude"],
      dispatchableAgents: () => ["codex", "claude", "agy"],
      listSessions: async () => [],
      listKnownDirectories: async () => [repo],
      runtimeStatus: () => "running",
      activateSession,
      sendPrompt: async () => true,
      querySubscriptionQuota: async ({ agentKind } = {}) => {
        if (agentKind === "codex") {
          // Third-party API key provider -> status: unavailable
          return {
            checkedAt: Date.now(),
            results: [
              {
                agentKind: "codex" as const,
                status: "unavailable" as const,
                error: "当前启用的供应商不是官方订阅，不支持配额查询",
              },
            ],
          };
        }
        if (agentKind === "claude") {
          // Simulate hung network timeout (> 60ms)
          await new Promise((r) => setTimeout(r, 200));
          return { checkedAt: Date.now(), results: [] };
        }
        // Simulate upstream error / 429
        throw new Error("Google 配额查询过于频繁，请稍后重试");
      },
    });

    try {
      const outcomes: any[] = [];
      faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall("dispatch_worker", {
            title: "第三方 API Key Codex",
            prompt: "实现 A",
            repoPath: repo,
            agentKind: "codex",
            branch: "feat/apikey-codex",
          }),
        ]),
        (ctx) => {
          outcomes.push(
            JSON.parse(ctx.messages.filter((m) => m.role === "toolResult").at(-1)!.content.map((c: any) => c.text).join("")),
          );
          return fauxAssistantMessage([
            fauxToolCall("dispatch_worker", {
              title: "配额查询超时 Claude",
              prompt: "实现 B",
              repoPath: repo,
              agentKind: "claude",
              branch: "feat/timeout-claude",
            }),
          ]);
        },
        (ctx) => {
          outcomes.push(
            JSON.parse(ctx.messages.filter((m) => m.role === "toolResult").at(-1)!.content.map((c: any) => c.text).join("")),
          );
          return fauxAssistantMessage([
            fauxToolCall("dispatch_worker", {
              title: "配额接口报错 AGY",
              prompt: "实现 C",
              repoPath: repo,
              agentKind: "agy",
              branch: "feat/error-agy",
            }),
          ]);
        },
        (ctx) => {
          outcomes.push(
            JSON.parse(ctx.messages.filter((m) => m.role === "toolResult").at(-1)!.content.map((c: any) => c.text).join("")),
          );
          return fauxAssistantMessage([fauxText("全部放行")]);
        },
      ]);

      await manager.open({ prompt: "验证降级不误拦" });
      expect(outcomes.map((o) => ({ ok: o.ok, agentKind: o.agentKind }))).toEqual([
        { ok: true, agentKind: "codex" },
        { ok: true, agentKind: "claude" },
        { ok: true, agentKind: "agy" },
      ]);
      expect(activateSession).toHaveBeenCalledTimes(3);
    } finally {
      await manager.dispose();
    }
  });

  it("handles normal healthy quotas (>20%) without warnings, falls back on readOnly=true when Codex is 0%, blocks when ALL agents are 0%, and blocks AGY catalog-confirmed default model on exhausted pool", async () => {
    const root = await makeTempDir("orbis-bot-quota-edges-");
    const repo = join(root, "repo");
    const wtRoot = join(root, "worktrees");
    await initGitRepo(repo);
    const { faux, resolver } = makeFauxResolver();
    const manager = new BotManager(root, { modelResolver: resolver });
    await manager.configure({ worktreeRoot: wtRoot, projectDirs: [repo] });

    let mode: "healthy" | "codex_zero_claude_ok" | "all_zero" | "agy_default_exhausted" = "healthy";
    const activateSession = vi.fn<BotHostCallbacks["activateSession"]>(async ({ target }) => ({
      runtimeId: `${target.agentKind}:rt-${Math.random().toString(36).slice(2, 6)}`,
      sessionId: `${target.agentKind}:sess-${Math.random().toString(36).slice(2, 6)}`,
      agentKind: target.agentKind,
    }));

    const attachForMode = () => {
      manager.attachHost({
        availableAgents: () => ["codex", "claude"],
        dispatchableAgents: () => (mode === "agy_default_exhausted" ? ["agy"] : ["codex", "claude"]),
        listSessions: async () => [],
        listKnownDirectories: async () => [repo],
        runtimeStatus: () => "running",
        activateSession,
        sendPrompt: async () => true,
        workerLaunchOptions: async () => ({
          binding: "agy-acp-v1:isolated",
          defaults: { model: "gemini-carbon-pro" },
          models: [{ value: "gemini-carbon-pro", label: "Gemini Carbon Pro", thinking: [] }],
          permissions: [
            {
              id: "agy-tool-approval",
              label: "Approval",
              currentValue: "ask",
              options: [{ value: "ask", label: "Ask" }, { value: "auto-tools", label: "Auto" }],
            },
          ],
        }),
        querySubscriptionQuota: async ({ agentKind } = {}) => {
          const kinds = agentKind ? [agentKind] : (["codex", "claude", "agy"] as const);
          return {
            checkedAt: Date.now(),
            results: kinds.map((k) => {
              if (mode === "healthy") {
                return { agentKind: k, status: "ok" as const, quota: makeWindowQuota(85, 90, null, null) };
              }
              if (mode === "codex_zero_claude_ok") {
                return {
                  agentKind: k,
                  status: "ok" as const,
                  quota: k === "codex" ? makeWindowQuota(0, 50) : makeWindowQuota(75, 80, null, null),
                };
              }
              if (mode === "all_zero") {
                return { agentKind: k, status: "ok" as const, quota: makeWindowQuota(0, 0) };
              }
              return {
                agentKind: "agy" as const,
                status: "ok" as const,
                quota: {
                  checkedAt: Date.now(),
                  windows: [
                    { name: "five_hour" as const, remainingPercent: 0, resetsAt: Date.parse("2026-12-19T00:00:00Z") },
                    { name: "seven_day" as const, remainingPercent: 100, resetsAt: null },
                  ],
                  pools: [
                    {
                      id: "gemini-carbon",
                      label: "Gemini Carbon",
                      windows: [
                        { name: "five_hour" as const, remainingPercent: 0, resetsAt: Date.parse("2026-12-19T00:00:00Z") },
                        { name: "seven_day" as const, remainingPercent: 50, resetsAt: null },
                      ],
                    },
                    {
                      id: "3p",
                      label: "Claude & GPT (shared)",
                      windows: [
                        { name: "five_hour" as const, remainingPercent: 100, resetsAt: null },
                        { name: "seven_day" as const, remainingPercent: 100, resetsAt: null },
                      ],
                    },
                  ],
                },
              };
            }),
          };
        },
      });
    };

    try {
      // 1) Healthy mode: no alarm lines in prompt, no quotaWarning in dispatch_worker
      mode = "healthy";
      attachForMode();
      const healthyPrompt = await manager.buildSystemPrompt();
      expect(healthyPrompt).toContain(
        "- 订阅配额状态：codex（5h 剩余 85% / 7d 剩余 90%）；claude（5h 剩余 85% / 7d 剩余 90%）。",
      );
      expect(healthyPrompt).not.toContain("配额告警：");
      expect(healthyPrompt).not.toContain("[额度不足]");

      let healthyDispatch: any;
      faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall("dispatch_worker", {
            title: "正常额度派工",
            prompt: "实现功能",
            repoPath: repo,
            branch: "feat/healthy-codex",
          }),
        ]),
        (ctx) => {
          healthyDispatch = JSON.parse(
            ctx.messages.filter((m) => m.role === "toolResult").at(-1)!.content.map((c: any) => c.text).join(""),
          );
          return fauxAssistantMessage([fauxText("ok")]);
        },
      ]);
      await manager.open({ prompt: "正常派工" });
      expect(healthyDispatch).toMatchObject({ ok: true, agentKind: "codex" });
      expect(healthyDispatch.quotaWarning).toBeUndefined();

      // 2) readOnly=true without agentKind when Codex is 0% -> falls back to Claude
      mode = "codex_zero_claude_ok";
      attachForMode();
      let readOnlyFallback: any;
      faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall("dispatch_worker", {
            title: "只读审查自动避开耗尽 Codex",
            prompt: "只读审查",
            repoPath: repo,
            readOnly: true,
          }),
        ]),
        (ctx) => {
          readOnlyFallback = JSON.parse(
            ctx.messages.filter((m) => m.role === "toolResult").at(-1)!.content.map((c: any) => c.text).join(""),
          );
          return fauxAssistantMessage([fauxText("ok")]);
        },
      ]);
      await manager.open({ prompt: "只读审查" });
      expect(readOnlyFallback).toMatchObject({ ok: true, agentKind: "claude" });

      // 3) All dispatchable agents 0% -> auto-dispatch fails fast with QUOTA_EXHAUSTED and empty alternatives
      mode = "all_zero";
      attachForMode();
      let allZeroResult: any;
      faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall("dispatch_worker", {
            title: "全引擎耗尽拦截",
            prompt: "实现 X",
            repoPath: repo,
            branch: "feat/should-not-exist-all-zero",
          }),
        ]),
        (ctx) => {
          allZeroResult = JSON.parse(
            ctx.messages.filter((m) => m.role === "toolResult").at(-1)!.content.map((c: any) => c.text).join(""),
          );
          return fauxAssistantMessage([fauxText("已拦截")]);
        },
      ]);
      await manager.open({ prompt: "全耗尽测试" });
      expect(allZeroResult).toMatchObject({
        ok: false,
        code: "QUOTA_EXHAUSTED",
        availableAlternatives: [],
      });

      // 4) AGY with catalog-confirmed default model hitting exhausted gemini-carbon pool -> blocked before worktree
      mode = "agy_default_exhausted";
      attachForMode();
      let agyDefaultBlocked: any;
      faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall("dispatch_worker", {
            title: "AGY 默认模型命中耗尽池拦截",
            prompt: "实现 Y",
            repoPath: repo,
            agentKind: "agy",
            launchPermissions: [{ settingId: "agy-tool-approval", value: "auto-tools" }],
            branch: "feat/should-not-exist-agy-default",
          }),
        ]),
        (ctx) => {
          agyDefaultBlocked = JSON.parse(
            ctx.messages.filter((m) => m.role === "toolResult").at(-1)!.content.map((c: any) => c.text).join(""),
          );
          return fauxAssistantMessage([fauxText("已拦截")]);
        },
      ]);
      await manager.open({ prompt: "AGY 默认模型测试" });
      expect(agyDefaultBlocked).toMatchObject({
        ok: false,
        code: "QUOTA_EXHAUSTED",
        matchedPool: expect.objectContaining({ id: "gemini-carbon" }),
      });

      // Only the 1 worktree from step 1 (`feat-healthy-codex`) exists (step 2 was readOnly without worktree, steps 3 & 4 blocked)
      expect(await readdir(wtRoot)).toEqual(["feat-healthy-codex"]);
    } finally {
      await manager.dispose();
    }
  });
});
