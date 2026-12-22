import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createModels } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  accountsAfterInOrder,
  accountCooldownUntil,
  DEFAULT_FALLBACK_COOLDOWN_MS,
  detectSignOutFailure,
  detectUsageLimitFailure,
  encodeCooldownKey,
  parseClaudeResetFromText,
  parseCodexResetFromText,
  SubscriptionAutoSwitchController,
  type AutoSwitchCandidateInfo,
} from "./subscription-auto-switch.js";
import type { RawSubscriptionQuotaResultItem } from "./bot-quota-awareness.js";
import { BotManager } from "./bot-manager.js";
import { BotModelResolver } from "./bot-model-resolver.js";
import { ProviderManager } from "./provider-manager.js";
import { handleProviderLoopbackRpc } from "./provider-cli-rpc.js";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
async function makeTempDir(prefix = "orbis-autoswitch-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("subscription-auto-switch multi-dialect usage-limit & reset parsers", () => {
  const fixedNow = Date.parse("2026-06-15T14:00:00Z");

  it("parses Codex typed usageLimitExceeded, wall-clock 'try again at', and overnight rollover", () => {
    const typed = detectUsageLimitFailure({
      agentKind: "codex",
      errorCode: "usageLimitExceeded",
      errorText: "You've hit your usage limit. Upgrade to Pro or try again at Jun 16th, 2026 9:30 AM.",
      now: fixedNow,
    });
    expect(typed).not.toBeNull();
    expect(typed?.kind).toBe("quota");
    expect(typed?.scope).toBe("all");
    expect(typed?.resetsAt).toBeGreaterThan(fixedNow);

    const desktopHit = detectUsageLimitFailure({
      agentKind: "codexDesktop",
      errorText: "Usage limit reached, try again in 2h 15m.",
      now: fixedNow,
    });
    expect(desktopHit?.resetsAt).toBe(fixedNow + (2 * 3600 + 15 * 60) * 1000);

    const parsedExplicit = parseCodexResetFromText(
      "try again at Jun 18th, 2026 2:15 PM",
      fixedNow,
    );
    expect(parsedExplicit).toBeGreaterThan(fixedNow);
  });

  it("parses Claude zoned reset timestamps, legacy epoch pipe format, and model/meter scopes", () => {
    const epochSec = Math.floor((fixedNow + 3 * 3600 * 1000) / 1000);
    const legacy = detectUsageLimitFailure({
      agentKind: "claude",
      errorText: `Claude AI usage limit reached|${epochSec}`,
      model: "claude-sonnet-4-6",
      now: fixedNow,
    });
    expect(legacy).not.toBeNull();
    expect(legacy?.scope).toBe("ordinaryWeekly");
    expect(legacy?.resetsAt).toBe(epochSec * 1000);

    const fableWeekly = detectUsageLimitFailure({
      agentKind: "claude",
      errorCode: "rate_limit",
      errorText: "You’ve hit your fable limit · resets Jun 17 at 4pm (UTC)",
      model: "claude-fable-4",
      now: fixedNow,
    });
    expect(fableWeekly).not.toBeNull();
    expect(fableWeekly?.scope).toBe("fableWeekly");
    expect(fableWeekly?.resetsAt).toBe(Date.parse("2026-06-17T16:00:00Z"));

    const session5h = detectUsageLimitFailure({
      agentKind: "claude",
      errorText: "You've hit your session limit · resets 7:30pm (UTC)",
      now: fixedNow,
    });
    expect(session5h?.scope).toBe("5h");
    expect(session5h?.resetsAt).toBe(Date.parse("2026-06-15T19:30:00Z"));

    expect(
      parseClaudeResetFromText("resets Jun 16, 2026, 9am (America/New_York)", fixedNow),
    ).toBe(Date.parse("2026-06-16T13:00:00Z"));
  });

  it("parses Antigravity per-pool quota notices, AI credits exhaustion, and prediction-denied permissions", () => {
    const thirdParty = detectUsageLimitFailure({
      agentKind: "agy",
      errorText: "Individual third-party usage quota reached for Claude Sonnet. Try again in 45m.",
      model: "claude-3-7-sonnet",
      now: fixedNow,
    });
    expect(thirdParty).toEqual({
      kind: "quota",
      scope: "3p",
      resetsAt: fixedNow + 45 * 60 * 1000,
      detail: "Individual third-party usage quota reached for Claude Sonnet. Try again in 45m.",
    });

    const geminiPool = detectUsageLimitFailure({
      agentKind: "agyDesktop",
      errorText: "You have exhausted your capacity on this model. Resets at 2026-06-15T18:00:00Z",
      model: "gemini-2.5-pro",
      now: fixedNow,
    });
    expect(geminiPool?.kind).toBe("quota");
    expect(geminiPool?.scope).toBe("gemini");
    expect(geminiPool?.resetsAt).toBe(Date.parse("2026-06-15T18:00:00Z"));

    const denied = detectUsageLimitFailure({
      agentKind: "agy",
      errorText: "Caller does not have permission 'cloudaicompanion.companions.generateChat'",
      model: "gemini-2.5-pro",
      now: fixedNow,
    });
    expect(denied?.kind).toBe("prediction_denied");
    expect(denied?.scope).toBe("gemini");
  });

  it("distinguishes sign-out / expired auth from usage limits and covers pi/opencode/hermes/openclaw", () => {
    expect(detectSignOutFailure("OAuth refresh_token expired, please log in again")).toBe(true);
    expect(
      detectUsageLimitFailure({
        agentKind: "codex",
        errorText: "OAuth refresh_token expired, please log in again",
        now: fixedNow,
      }),
    ).toBeNull();

    for (const kind of ["pi", "opencode", "hermes", "openclaw"] as const) {
      const hit = detectUsageLimitFailure({
        agentKind: kind,
        errorText: "HTTP 429: usage_limit_exceeded, retry in 30m",
        now: fixedNow,
      });
      expect(hit?.kind).toBe("quota");
      expect(hit?.resetsAt).toBe(fixedNow + 30 * 60 * 1000);
    }
  });
});

describe("SubscriptionAutoSwitchController rotation, admission, cooldowns, floors & hops", () => {
  it("rotates circularly with custom accountOrder, skips paused/spent/signed-out, and prefers confirmed room over unknown", async () => {
    const stateDir = await makeTempDir();
    let now = 1_750_000_000_000;
    let activeId = "acc-b";
    const switchedTo: string[] = [];

    const candidates = (): AutoSwitchCandidateInfo[] => [
      { id: "acc-a", label: "Account A", active: activeId === "acc-a", sameUpstream: true },
      { id: "acc-b", label: "Account B", active: activeId === "acc-b", sameUpstream: true },
      { id: "acc-c", label: "Account C", active: activeId === "acc-c", sameUpstream: true },
      { id: "acc-d", label: "Account D", active: activeId === "acc-d", sameUpstream: true },
    ];

    expect(accountsAfterInOrder(candidates(), "acc-b").map((c) => c.id)).toEqual([
      "acc-c",
      "acc-d",
      "acc-a",
    ]);
    expect(
      accountsAfterInOrder(candidates(), "acc-b", ["acc-d", "acc-b", "acc-a", "acc-c"]).map((c) => c.id),
    ).toEqual(["acc-a", "acc-c", "acc-d"]);

    const quotaSnapshot = (): RawSubscriptionQuotaResultItem => ({
      agentKind: "codex",
      providerId: "prov-b",
      providerName: "Account B",
      activeAccountId: activeId,
      activeAccountLabel: activeId,
      status: "ok",
      quota: {
        checkedAt: now,
        windows: [{ name: "five_hour", remainingPercent: 0, resetsAt: now + 3600_000 }],
      },
      standbyAccounts: [
        // acc-c is next in circular order, but has 0% spent -> must NEVER be selected
        {
          accountId: "acc-c",
          label: "Account C",
          status: "ok",
          sameUpstream: true,
          quota: {
            checkedAt: now,
            windows: [{ name: "five_hour", remainingPercent: 0, resetsAt: now + 7200_000 }],
          },
        },
        // acc-d has unknown quota (probe error) -> Tier 2
        {
          accountId: "acc-d",
          label: "Account D",
          status: "error",
          sameUpstream: true,
          error: "timeout",
        },
        // acc-a has confirmed 64% room -> Tier 1 (must beat Tier 2 acc-d even though acc-a wraps around!)
        {
          accountId: "acc-a",
          label: "Account A",
          status: "ok",
          sameUpstream: true,
          quota: {
            checkedAt: now,
            windows: [{ name: "five_hour", remainingPercent: 64, resetsAt: now + 3600_000 }],
          },
        },
      ],
    });

    const continuedSessions: string[] = [];
    const controller = new SubscriptionAutoSwitchController({
      stateDir,
      now: () => now,
      listCandidates: async () => candidates(),
      queryAgentQuota: async () => quotaSnapshot(),
      performSwitch: async (_qk, targetId) => {
        activeId = targetId;
        switchedTo.push(targetId);
        return { ok: true, accountId: targetId, accountLabel: `Label(${targetId})` };
      },
      continueSession: async ({ sessionId, toAccountId }) => {
        continuedSessions.push(`${sessionId}->${toAccountId}`);
        return true;
      },
    });

    // Disabled by default -> returns reason: "disabled"
    const whenOff = await controller.handleRuntimeUsageLimit({
      runtimeId: "rt-1",
      sessionId: "sess-1",
      agentKind: "codex",
      turnId: "turn-1",
      errorCode: "usageLimitExceeded",
      errorText: "You've hit your usage limit",
    });
    expect(whenOff).toEqual({ switched: false, agentKind: "codex", reason: "disabled" });

    // Enable auto-switch and pause acc-a first: then Tier 2 acc-d should be chosen (acc-c is spent, acc-a is paused)
    await controller.updateSettings({
      enabled: true,
      agentKind: "codex",
      pauseAccountId: "acc-a",
    });

    const outcome1 = await controller.handleRuntimeUsageLimit({
      runtimeId: "rt-1",
      sessionId: "sess-1",
      agentKind: "codex",
      turnId: "turn-1",
      errorCode: "usageLimitExceeded",
      errorText: "You've hit your usage limit",
    });
    expect(outcome1?.switched).toBe(true);
    if (outcome1?.switched) {
      expect(outcome1.toAccountId).toBe("acc-d");
      expect(outcome1.continued).toBe(true);
    }
    expect(continuedSessions).toEqual(["sess-1->acc-d"]);

    // Duplicate event for the exact same turnId is deduplicated
    const dup = await controller.handleRuntimeUsageLimit({
      runtimeId: "rt-1",
      sessionId: "sess-1",
      agentKind: "codex",
      turnId: "turn-1",
      errorCode: "usageLimitExceeded",
      errorText: "You've hit your usage limit",
    });
    expect(dup).toEqual({ switched: false, agentKind: "codex", reason: "already-handled" });

    // Resume acc-a; now when acc-d hits limit, Tier 1 acc-a is chosen
    await controller.updateSettings({ agentKind: "codex", resumeAccountId: "acc-a" });
    now += 1_000;
    const outcome2 = await controller.handleRuntimeUsageLimit({
      runtimeId: "rt-1",
      sessionId: "sess-1",
      agentKind: "codex",
      turnId: "turn-2",
      errorCode: "usageLimitExceeded",
      errorText: "You've hit your usage limit",
    });
    expect(outcome2?.switched).toBe(true);
    if (outcome2?.switched) {
      expect(outcome2.toAccountId).toBe("acc-a");
    }
  });

  it("clears guessed fallback cooldowns early when a fresh quota probe shows room, and enforces manual switchFloors", async () => {
    const stateDir = await makeTempDir();
    let now = 1_750_100_000_000;
    let activeId = "claude-1";
    let claude2Remaining = 0;

    const controller = new SubscriptionAutoSwitchController({
      stateDir,
      now: () => now,
      listCandidates: async () => [
        { id: "claude-1", label: "Claude 1", active: activeId === "claude-1" },
        { id: "claude-2", label: "Claude 2", active: activeId === "claude-2" },
      ],
      queryAgentQuota: async () => ({
        agentKind: "claude",
        providerId: activeId,
        providerName: activeId,
        activeAccountId: activeId,
        status: "ok",
        quota: { checkedAt: now, windows: [{ name: "five_hour", remainingPercent: 0, resetsAt: null }] },
        standbyAccounts: [
          {
            accountId: activeId === "claude-1" ? "claude-2" : "claude-1",
            label: activeId === "claude-1" ? "Claude 2" : "Claude 1",
            status: "ok",
            quota: {
              checkedAt: now,
              windows: [
                {
                  name: "five_hour",
                  remainingPercent: activeId === "claude-1" ? claude2Remaining : 80,
                  resetsAt: null,
                },
              ],
            },
          },
        ],
      }),
      performSwitch: async (_qk, targetId) => {
        activeId = targetId;
        return { ok: true, accountId: targetId, accountLabel: targetId };
      },
    });

    await controller.updateSettings({ enabled: true });

    // Both claude-1 and claude-2 report 0% without reset timestamp -> fallback 5h cooldown recorded on both
    const allSpent = await controller.handleRuntimeUsageLimit({
      runtimeId: "rt-c",
      sessionId: "sess-c",
      agentKind: "claude",
      turnId: "t1",
      errorText: "You've hit your limit",
    });
    expect(allSpent?.switched).toBe(false);
    if (allSpent && !allSpent.switched) {
      expect(allSpent.reason).toBe("all-cooling-down");
      expect(allSpent.resetsAt).toBe(now + DEFAULT_FALLBACK_COOLDOWN_MS);
    }

    // 10 minutes later, claude-2 actually regained 75% quota -> fallback cooldown must self-heal!
    now += 10 * 60_000;
    claude2Remaining = 75;
    const recovered = await controller.handleRuntimeUsageLimit({
      runtimeId: "rt-c",
      sessionId: "sess-c",
      agentKind: "claude",
      turnId: "t2",
      errorText: "You've hit your limit",
    });
    expect(recovered?.switched).toBe(true);
    if (recovered?.switched) {
      expect(recovered.toAccountId).toBe("claude-2");
    }

    // User manually selects an account at `now + 5_000` -> a late usage-limit event from `now + 2_000` must be ignored
    now += 5_000;
    await controller.noteManualAccountSelection("claude");
    const superseded = await controller.handleRuntimeUsageLimit({
      runtimeId: "rt-c",
      sessionId: "sess-c",
      agentKind: "claude",
      turnId: "t-stale",
      turnEndedAt: now - 3_000,
      errorText: "You've hit your limit",
    });
    expect(superseded).toEqual({
      switched: false,
      agentKind: "claude",
      reason: "superseded-by-manual-choice",
    });
  });

  it("supports Antigravity per-pool (gemini vs 3p) scoped cooldowns, enterprise history guard, onward sign-out hops, and busy deferral", async () => {
    // 1. Pool-scoped cooldowns: 3p cooldown does NOT block gemini demand!
    const now = 1_750_200_000_000;
    const cd = { [encodeCooldownKey("agy-1", "3p")]: now + 3600_000 };
    expect(accountCooldownUntil(cd, "agy-1", "3p", now)).toBe(now + 3600_000);
    expect(accountCooldownUntil(cd, "agy-1", "gemini", now)).toBeUndefined();

    // 2. Enterprise isolated history guard (`oauth-business`) + busy deferral + onward sign-out hop
    const stateDir = await makeTempDir();
    let activeId = "agy-p1";
    let busy = true;
    const candidates = (): AutoSwitchCandidateInfo[] => [
      { id: "agy-p1", label: "Personal 1", active: activeId === "agy-p1", authMethod: "oauth-personal" },
      { id: "agy-biz", label: "Enterprise Biz", active: activeId === "agy-biz", authMethod: "oauth-business" },
      { id: "agy-p2", label: "Personal 2", active: activeId === "agy-p2", authMethod: "oauth-personal" },
      { id: "agy-p3", label: "Personal 3", active: activeId === "agy-p3", authMethod: "oauth-personal" },
    ];

    const controller = new SubscriptionAutoSwitchController({
      stateDir,
      now: () => now,
      listCandidates: async () => candidates(),
      queryAgentQuota: async () => null,
      isAgentBusy: (_qk, excludeRid) => busy && excludeRid !== "other",
      performSwitch: async (_qk, targetId) => {
        activeId = targetId;
        return { ok: true, accountId: targetId, accountLabel: targetId };
      },
    });
    await controller.updateSettings({ enabled: true });

    // Busy sibling session defers switch
    const deferred = await controller.handleRuntimeUsageLimit({
      runtimeId: "rt-agy-1",
      sessionId: "sess-agy-1",
      agentKind: "agy",
      turnId: "turn-a1",
      model: "gemini-2.5-pro",
      errorText: "You have exhausted your capacity on this model",
    });
    expect(deferred?.switched).toBe(false);
    if (deferred && !deferred.switched) expect(deferred.reason).toBe("agent-busy-deferred");
    expect(activeId).toBe("agy-p1");

    // Once idle, drainDeferredIfIdle skips `agy-biz` (isolated enterprise history cannot move mid-session) and switches to `agy-p2`!
    busy = false;
    const drained = await controller.drainDeferredIfIdle("agy");
    expect(drained?.switched).toBe(true);
    if (drained?.switched) {
      expect(drained.toAccountId).toBe("agy-p2");
    }

    // Suppose continuation on `agy-p2` immediately fails with sign-out -> automatically hops onward to `agy-p3`!
    const hop2 = await controller.handleRuntimeUsageLimit({
      runtimeId: "rt-agy-1",
      sessionId: "sess-agy-1",
      agentKind: "agy",
      turnId: "turn-a2",
      model: "gemini-2.5-pro",
      errorText: "Authentication failed: refresh_token revoked, please sign in",
    });
    expect(hop2?.switched).toBe(true);
    if (hop2?.switched) {
      expect(hop2.toAccountId).toBe("agy-p3");
      expect(hop2.hop).toBe(2);
    }
  });

  it("proactively auto-switches exhausted Bot worker accounts before dispatch_worker creates a worktree, and exposes CLI/loopback RPC", async () => {
    const stateDir = await makeTempDir();
    const botDir = await makeTempDir("orbis-bot-autoswitch-");
    const projectDir = await makeTempDir("orbis-proj-autoswitch-");
    let activeAccount = "codex-a";
    let autoSwitchCalled = 0;

    const controller = new SubscriptionAutoSwitchController({
      stateDir,
      listCandidates: async () => [
        { id: "codex-a", label: "Codex A", active: activeAccount === "codex-a" },
        { id: "codex-b", label: "Codex B", active: activeAccount === "codex-b" },
      ],
      queryAgentQuota: async () => ({
        agentKind: "codex",
        providerId: activeAccount,
        providerName: activeAccount,
        activeAccountId: activeAccount,
        status: "ok",
        quota: {
          checkedAt: Date.now(),
          windows: [
            {
              name: "five_hour",
              remainingPercent: activeAccount === "codex-a" ? 0 : 88,
              resetsAt: Date.now() + 3600_000,
            },
          ],
        },
        standbyAccounts:
          activeAccount === "codex-a"
            ? [
                {
                  accountId: "codex-b",
                  label: "Codex B",
                  status: "ok",
                  quota: {
                    checkedAt: Date.now(),
                    windows: [{ name: "five_hour", remainingPercent: 88, resetsAt: null }],
                  },
                },
              ]
            : [],
      }),
      performSwitch: async (_qk, targetId) => {
        activeAccount = targetId;
        return { ok: true, accountId: targetId, accountLabel: "Codex B" };
      },
    });

    // Test CLI / Loopback RPC state & patch mutation
    const providers = new ProviderManager(stateDir);
    try {
      const rpcUpdated = (await handleProviderLoopbackRpc(
        { providers, stateDir, autoSwitch: controller },
        {
          action: "auto-switch",
          patch: {
            enabled: true,
            agentKind: "codex",
            accountOrder: ["codex-b", "codex-a"],
          },
        },
        "live_host",
      )) as { ok: boolean; autoSwitch: { enabled: boolean; agents: { codex: { accountOrder: string[] } } } };
      expect(rpcUpdated.ok).toBe(true);
      expect(rpcUpdated.autoSwitch.enabled).toBe(true);
      expect(rpcUpdated.autoSwitch.agents.codex.accountOrder).toEqual(["codex-b", "codex-a"]);
    } finally {
      await providers.closeRouting();
    }

    const spawnedWorkers: string[] = [];
    const repoDir = join(projectDir, "repo");
    await mkdir(repoDir, { recursive: true });
    await execFileAsync("git", ["init", "-b", "main"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.email", "bot@orbising.com"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.name", "Orbis Bot"], { cwd: repoDir });
    await writeFile(join(repoDir, "README.md"), "# AutoSwitch Test\n", "utf8");
    await execFileAsync("git", ["add", "."], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir });

    const faux = fauxProvider({
      provider: "faux-orbis",
      models: [{ id: "pi-foreman-autoswitch", name: "Pi Foreman AutoSwitch" }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    const resolver = new BotModelResolver({
      modelsFactory: () => models,
      preferredModelId: "faux-orbis/pi-foreman-autoswitch",
    });

    const bot = new BotManager(botDir, { modelResolver: resolver });
    await bot.configure(
      {
        enabled: true,
        worktreeRoot: join(projectDir, "worktrees"),
        projectDirs: [repoDir],
      },
      { actor: "owner" },
    );
    bot.attachHost({
      availableAgents: () => ["codex"],
      dispatchableAgents: () => ["codex"],
      listSessions: async () => [],
      listKnownDirectories: async () => [repoDir],
      runtimeStatus: () => "running",
      querySubscriptionQuota: async () => ({
        checkedAt: Date.now(),
        results: [
          {
            agentKind: "codex",
            providerId: activeAccount,
            providerName: activeAccount,
            activeAccountId: activeAccount,
            status: "ok",
            quota: {
              checkedAt: Date.now(),
              windows: [
                {
                  name: "five_hour",
                  remainingPercent: activeAccount === "codex-a" ? 0 : 88,
                  resetsAt: Date.now() + 3600_000,
                },
              ],
            },
            standbyAccounts:
              activeAccount === "codex-a"
                ? [
                    {
                      accountId: "codex-b",
                      label: "Codex B",
                      status: "ok",
                      quota: {
                        checkedAt: Date.now(),
                        windows: [{ name: "five_hour", remainingPercent: 88, resetsAt: null }],
                      },
                    },
                  ]
                : [],
          },
        ],
      }),
      autoSwitchSubscriptionBeforeDispatch: async (args) => {
        autoSwitchCalled += 1;
        return controller.ensureQuotaBeforeDispatch(args);
      },
      activateSession: async ({ target }) => {
        spawnedWorkers.push(`${target.agentKind}:${activeAccount}`);
        return { runtimeId: "rt-worker-1", sessionId: "sess-worker-1", agentKind: target.agentKind };
      },
      sendPrompt: async () => true,
    });

    try {
      let dispatched: Record<string, unknown> = {};
      faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall("dispatch_worker", {
            title: "Implement parser test",
            prompt: "Run unit tests and verify parser behavior.",
            repoPath: repoDir,
            agentKind: "codex",
            branch: "feat/autoswitch-codex-b",
          }),
        ]),
        (ctx) => {
          const last = ctx.messages.filter((m) => m.role === "toolResult").at(-1)!;
          dispatched = JSON.parse(last.content.map((c) => ("text" in c ? c.text : "")).join(""));
          return fauxAssistantMessage([fauxText("done")]);
        },
      ]);

      await bot.open({ prompt: "派 Codex 执行测试" });

      expect(autoSwitchCalled).toBe(1);
      expect(activeAccount).toBe("codex-b");
      expect(dispatched.ok).toBe(true);
      expect(dispatched.runtimeId).toBe("rt-worker-1");
      expect(spawnedWorkers).toEqual(["codex:codex-b"]);
    } finally {
      await bot.dispose();
    }
  });
});
