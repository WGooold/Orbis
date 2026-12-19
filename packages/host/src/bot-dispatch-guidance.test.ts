import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
  DEVICE_FEATURE_AGY,
  HOST_FEATURE_BOT_DISPATCH_POOL,
  HostBotSnapshotSchema,
  type SessionConfigurationCatalog,
} from "@orbis/protocol";
import {
  QuotaExhaustedCooldownTracker,
  WORKER_WAKEUP_OUTPUT_MAX_CHARS,
  buildDirectionalWakeupCue,
  buildDispatchPoolSnapshot,
  buildRelatedHandoffSection,
  buildResumeContinuityPrompt,
  buildSoftBudgetReminder,
  catalogToPoolModelItems,
  extractDoingActivitySummary,
  filterCatalogByDispatchPool,
  getHarnessCapabilities,
  inferModelFamily,
  isModelAllowedInDispatchPool,
  renderDispatchPoolForSystemPrompt,
  truncateWorkerWakeupOutput,
} from "./bot-dispatch-guidance.js";
import { BotManager, type BotHostCallbacks } from "./bot-manager.js";
import { BotModelResolver } from "./bot-model-resolver.js";
import { deviceAgentView, projectAgentMessage } from "./device-agent-visibility.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempGitRepo(prefix = "orbis-adr0119-"): Promise<{ root: string; repoDir: string; stateDir: string }> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(root);
  const repoDir = join(root, "repo");
  const stateDir = join(root, "state");
  await mkdir(repoDir, { recursive: true });
  await execFileAsync("git", ["-C", repoDir, "init", "-b", "main"]);
  await execFileAsync("git", ["-C", repoDir, "config", "user.email", "test@orbis.local"]);
  await execFileAsync("git", ["-C", repoDir, "config", "user.name", "Orbis Test"]);
  await writeFile(join(repoDir, "README.md"), "# Demo\n", "utf8");
  await execFileAsync("git", ["-C", repoDir, "add", "README.md"]);
  await execFileAsync("git", ["-C", repoDir, "commit", "-m", "init"]);
  return { root, repoDir, stateDir };
}

function makeFauxResolver() {
  const faux = fauxProvider({
    provider: "faux-orbis",
    models: [{ id: "pi-foreman-v2", name: "Pi Foreman v2" }],
  });
  const models = createModels();
  models.setProvider(faux.provider);
  const resolver = new BotModelResolver({
    modelsFactory: () => models,
    preferredModelId: "faux-orbis/pi-foreman-v2",
  });
  return { faux, resolver };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("ADR-0119 pure guidance & dispatch pool engine", () => {
  it("separates objective Harness capabilities from Model family metadata without subjective role labels", () => {
    expect(getHarnessCapabilities("codex")).toEqual({
      agentKind: "codex",
      nativeReadOnlySandbox: true,
      livePermissionChange: true,
      liveModelChange: true,
      summaryTag: "原生只读沙箱/可下轮改权限与模型",
    });
    expect(getHarnessCapabilities("agy")).toMatchObject({
      nativeReadOnlySandbox: false,
      livePermissionChange: true,
      liveModelChange: false,
    });

    expect(inferModelFamily("gpt-5.4")).toBe("openai");
    expect(inferModelFamily("anthropic/claude-opus-4-7")).toBe("anthropic");
    expect(inferModelFamily("gemini-3.1-pro")).toBe("google");
    expect(inferModelFamily("deepseek-reasoner")).toBe("deepseek");
    expect(inferModelFamily("qwen3-coder-plus")).toBe("qwen");
    expect(inferModelFamily("kimi-k2.5")).toBe("moonshot");
    expect(inferModelFamily("glm-5")).toBe("zhipu");
    expect(inferModelFamily("grok-4")).toBe("xai");

    const sampleCatalog: SessionConfigurationCatalog = {
      binding: "claude-native",
      defaults: { model: "claude-sonnet-4-6" },
      permissions: [],
      models: [
        {
          value: "claude-sonnet-4-6",
          label: "Claude Sonnet 4.6",
          thinking: [{ value: "low", label: "Low" }, { value: "high", label: "High" }],
        },
        {
          value: "claude-opus-4-7",
          label: "Claude Opus 4.7",
          thinking: [{ value: "high", label: "High" }, { value: "max", label: "Max" }],
        },
      ],
    };
    const items = catalogToPoolModelItems("claude", sampleCatalog);
    expect(items).toEqual([
      { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", family: "anthropic", thinkingLevels: ["low", "high"] },
      { id: "claude-opus-4-7", label: "Claude Opus 4.7", family: "anthropic", thinkingLevels: ["high", "max"] },
    ]);

    const pool = {
      enabledAgents: ["codex", "claude"] as const,
      allowedModels: { claude: ["claude-opus-4-7"] },
      defaultWorker: { agentKind: "claude" as const, model: "claude-opus-4-7", thinking: "high" },
    };
    expect(isModelAllowedInDispatchPool("claude", "claude-sonnet-4-6", pool)).toBe(false);
    expect(isModelAllowedInDispatchPool("claude", "anthropic/claude-opus-4-7", pool)).toBe(true);
    expect(isModelAllowedInDispatchPool("codex", "gpt-5.4", pool)).toBe(true);

    const filtered = filterCatalogByDispatchPool("claude", sampleCatalog, pool);
    expect(filtered.models.map((m) => m.value)).toEqual(["claude-opus-4-7"]);
    expect(filtered.defaults.model).toBe("claude-opus-4-7");

    const rendered = renderDispatchPoolForSystemPrompt({
      dispatchableAgents: ["codex", "claude"],
      pool,
      cachedModelsByAgent: new Map([["claude", items]]),
    }).join("\n");
    expect(rendered).toContain("Harness 执行壳特性：codex（原生只读沙箱/可下轮改权限与模型）；claude（可运行时改权限与模型）");
    expect(rendered).toContain("claude-opus-4-7 [family=anthropic, 档位=high/max]");
    expect(rendered).not.toContain("claude-sonnet-4-6");
    expect(rendered).toContain("默认兜底工人（用户与记忆均未指定时采用）：claude, model=claude-opus-4-7, thinking=high");
  });

  it("enforces hard compare isolation on handoff assembly, 4000-char truncation with read_session handle, doing summary, and quota cooldown", () => {
    const related = [
      {
        id: "item-impl",
        title: "Implement auth",
        agentKind: "codex" as const,
        summary: "Added JWT validator\nExtra verbose lines omitted",
        changedFilesCount: 2,
        diffAdditions: 42,
        diffDeletions: 5,
        diffStatLines: ["src/auth.ts | 45 ++++-", "src/index.ts | 2 +-"],
      },
    ];
    const reviewHandoff = buildRelatedHandoffSection(related, "review");
    expect(reviewHandoff).toContain("item-impl「Implement auth」");
    expect(reviewHandoff).toContain("结论摘要：Added JWT validator");
    expect(reviewHandoff).toContain("diff: src/auth.ts | 45 ++++-");
    expect(buildRelatedHandoffSection(related, "compare")).toBe("");

    const longText = "A".repeat(WORKER_WAKEUP_OUTPUT_MAX_CHARS + 500);
    const truncated = truncateWorkerWakeupOutput(longText, "item-long");
    expect(truncated.truncated).toBe(true);
    expect(truncated.text).toContain(`read_session({ sessionId: "item-long" })`);
    expect(truncated.text.startsWith("A".repeat(100))).toBe(true);

    expect(
      extractDoingActivitySummary({
        type: "tool.started",
        toolCallId: "tc-1",
        toolName: "bash",
        arguments: { command: "npx vitest run --token 1234567890abcdef" },
      }),
    ).toBe("正在执行 bash: npx vitest run [redacted]");

    let now = 1_000;
    const tracker = new QuotaExhaustedCooldownTracker({ cooldownMs: 30_000, now: () => now });
    tracker.record("codex", undefined, {
      error: "Codex 额度已耗尽",
      quota: { exhausted: true },
      availableAlternatives: [{ kind: "agent", agentKind: "claude" }],
    });
    expect(tracker.check("codex", "gpt-5.4")).toMatchObject({ code: "QUOTA_EXHAUSTED" });
    expect(tracker.check("claude", "claude-opus-4-7")).toBeNull();
    tracker.clearAgent("codex");
    expect(tracker.check("codex", "gpt-5.4")).toBeNull();

    tracker.record("agy", "claude-opus-4-7", {
      error: "AGY Claude pool exhausted",
      quota: { partiallyExhausted: true },
      availableAlternatives: [],
    });
    expect(tracker.check("agy", "claude-opus-4-7")).toMatchObject({ code: "QUOTA_EXHAUSTED" });
    expect(tracker.check("agy", "gemini-3.1-pro")).toBeNull();
    now += 31_000;
    expect(tracker.check("agy", "claude-opus-4-7")).toBeNull();

    expect(buildSoftBudgetReminder({ round: 3, sessionDispatchesSinceOwnerTurn: 5 })).toBeNull();
    expect(buildSoftBudgetReminder({ round: 4, sessionDispatchesSinceOwnerTurn: 6 })).toContain("[软预算提醒]");
    expect(
      buildDirectionalWakeupCue({
        failed: false,
        changedFilesCount: 3,
        cleanableWorktreesCount: 3,
      }),
    ).toContain("cleanup_worktree");
    expect(
      buildResumeContinuityPrompt({
        itemId: "item-1",
        title: "Fix parser",
        targetCwd: "/tmp/wt",
        branch: "orbis-item-1",
        originalTaskPrompt: "Fix edge case in parser.ts",
        previousSummary: "Halfway through tokenizer",
        diffStatLines: ["src/parser.ts | 12 ++++"],
        followUpMessage: "Finish AST node validation",
      }),
    ).toContain("src/parser.ts | 12 ++++");
  });

  it("projects snapshot.dispatchPool cleanly through device-agent-visibility and HostBotSnapshotSchema", () => {
    const poolSnap = buildDispatchPoolSnapshot({
      hostAgents: ["codex", "claude", "agy"],
      pool: {
        enabledAgents: ["codex", "agy"],
        allowedModels: { agy: ["gemini-3.1-pro"] },
        defaultWorker: { agentKind: "agy", model: "gemini-3.1-pro" },
      },
    });
    const viewWithoutAgy = deviceAgentView(new Set<string>());
    const viewWithAgy = deviceAgentView(new Set<string>([DEVICE_FEATURE_AGY, HOST_FEATURE_BOT_DISPATCH_POOL]));
    const fakeSnapshot = {
      availableAgents: ["codex", "agy"],
      dispatchPool: poolSnap,
    };
    const projectedNoAgy = projectAgentMessage(viewWithoutAgy, {
      type: "host.bot.snapshot",
      snapshot: fakeSnapshot,
    }) as { snapshot: { availableAgents: string[]; dispatchPool: typeof poolSnap } };
    expect(projectedNoAgy.snapshot.availableAgents).toEqual(["codex"]);
    expect(projectedNoAgy.snapshot.dispatchPool.agents.map((a) => a.agentKind)).toEqual(["codex", "claude"]);
    expect(projectedNoAgy.snapshot.dispatchPool.config.enabledAgents).toEqual(["codex"]);
    expect(projectedNoAgy.snapshot.dispatchPool.config.defaultWorker).toBeNull();
    expect(projectedNoAgy.snapshot.dispatchPool.config.allowedModels).toEqual({});

    const projectedWithAgy = projectAgentMessage(viewWithAgy, {
      type: "host.bot.snapshot",
      snapshot: fakeSnapshot,
    }) as { snapshot: { dispatchPool: typeof poolSnap } };
    expect(projectedWithAgy.snapshot.dispatchPool.agents.map((a) => a.agentKind)).toEqual(["codex", "claude", "agy"]);
    expect(projectedWithAgy.snapshot.dispatchPool.config.defaultWorker).toEqual({
      agentKind: "agy",
      model: "gemini-3.1-pro",
    });
  });
});

describe("ADR-0119 BotManager end-to-end multi-worker guidance, dispatchPool & UX ergonomics", () => {
  it("enforces UI dispatchPool agent/model whitelist, defaultWorker fallback, owner-only config, and v0.1.34 schema validity", async () => {
    const { repoDir, stateDir } = await makeTempGitRepo("orbis-pool-");
    const { resolver, faux } = makeFauxResolver();
    const manager = new BotManager(stateDir, { modelResolver: resolver });
    const launches: Parameters<BotHostCallbacks["activateSession"]>[0][] = [];

    const host: BotHostCallbacks = {
      availableAgents: () => ["codex", "claude", "pi"],
      listSessions: async () => [],
      runtimeStatus: () => "running",
      workerLaunchOptions: async (kind) => ({
        binding: `${kind}-binding`,
        defaults: { model: kind === "claude" ? "claude-sonnet-4-6" : "gpt-5.4" },
        permissions: [],
        models:
          kind === "claude"
            ? [
                { value: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", thinking: [{ value: "medium", label: "Medium" }] },
                { value: "claude-opus-4-7", label: "Claude Opus 4.7", thinking: [{ value: "high", label: "High" }] },
              ]
            : [{ value: "gpt-5.4", label: "GPT-5.4", thinking: [{ value: "high", label: "High" }] }],
      }),
      activateSession: async (params) => {
        launches.push(params);
        const n = launches.length;
        const kind = params.target.agentKind;
        return {
          agentKind: kind,
          runtimeId: `${kind}:r${n}`,
          sessionId: `s${n}`,
          ...(params.configuration
            ? {
                binding: {
                  requested: {
                    ...(params.configuration.model ? { model: params.configuration.model } : {}),
                    ...(params.configuration.thinking ? { thinking: params.configuration.thinking } : {}),
                  },
                  confirmed: {
                    ...(params.configuration.model ? { model: params.configuration.model } : {}),
                    ...(params.configuration.thinking ? { thinking: params.configuration.thinking } : {}),
                  },
                },
              }
            : {}),
        };
      },
      sendPrompt: async () => true,
    };
    manager.attachHost(host);

    const callTool = async (name: string, args: Record<string, unknown>) => {
      let raw = "";
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall(name, args)]),
        (ctx) => {
          const last = ctx.messages.at(-1);
          if (last?.role === "toolResult" && last.content[0]?.type === "text") raw = last.content[0].text;
          return fauxAssistantMessage([fauxText("ok")]);
        },
      ]);
      await manager.promptFromOwner(name, name);
      return JSON.parse(raw);
    };

    try {
      await manager.configure({ projectDirs: [repoDir] });
      // Bot actor cannot mutate dispatchPool
      const botAttempt = await manager.configure(
        { dispatchPool: { enabledAgents: ["claude"] } },
        { actor: "bot" },
      );
      expect(botAttempt.status).toBe("error");

      // Refresh catalog via control action so UI receives full model list
      const refreshed = await manager.handleControl({ action: "refresh_dispatch_pool" });
      expect(refreshed.status).toBe("applied");
      expect(refreshed.snapshot.dispatchPool?.agents.find((a) => a.agentKind === "claude")?.models).toHaveLength(2);

      // Owner configures dispatchPool: only claude enabled, only claude-opus-4-7 allowed, defaultWorker set
      const configured = await manager.configure(
        {
          expectedRevision: refreshed.snapshot.revision,
          dispatchPool: {
            enabledAgents: ["claude"],
            allowedModels: { claude: ["claude-opus-4-7"] },
            defaultWorker: { agentKind: "claude", model: "claude-opus-4-7", thinking: "high" },
          },
        },
        { actor: "owner" },
      );
      expect(configured.status).toBe("applied");
      expect(configured.snapshot.availableAgents).toEqual(["claude"]);
      expect(HostBotSnapshotSchema.safeParse(configured.snapshot).success).toBe(true);
      // Stripped snapshot (for legacy v0.1.34 clients lacking HOST_FEATURE_BOT_DISPATCH_POOL) also validates cleanly
      const { dispatchPool: _omitted, ...legacySnapshot } = configured.snapshot;
      expect(HostBotSnapshotSchema.safeParse(legacySnapshot).success).toBe(true);

      // Unchecked agent (codex) is rejected
      const rejectedAgent = await callTool("dispatch_worker", {
        title: "try codex",
        prompt: "fix",
        repoPath: repoDir,
        agentKind: "codex",
      });
      expect(rejectedAgent.ok).toBe(false);
      expect(rejectedAgent.error).toContain("codex");

      // Unchecked model (claude-sonnet-4-6) is rejected
      const rejectedModel = await callTool("dispatch_worker", {
        title: "try sonnet",
        prompt: "fix",
        repoPath: repoDir,
        agentKind: "claude",
        model: "claude-sonnet-4-6",
      });
      expect(rejectedModel.ok).toBe(false);
      expect(rejectedModel.error).toContain("claude-sonnet-4-6");

      // Unspecified worker uses configured defaultWorker (claude + claude-opus-4-7 + high)
      const defaultDispatched = await callTool("dispatch_worker", {
        title: "use default pool worker",
        prompt: "implement feature",
        repoPath: repoDir,
      });
      expect(defaultDispatched).toMatchObject({
        ok: true,
        agentKind: "claude",
        requested: { model: "claude-opus-4-7", thinking: "high" },
      });
    } finally {
      manager.dispose();
    }
  });

  it("executes 0-Token dependsOn auto-relay with real git diff handoff, and cascade-cancels downstream tasks on upstream failure", async () => {
    const { repoDir, stateDir } = await makeTempGitRepo("orbis-depends-");
    const { resolver, faux } = makeFauxResolver();
    const manager = new BotManager(stateDir, { modelResolver: resolver });
    const sentPrompts = new Map<string, string>();
    const wakeups: string[] = [];
    let counter = 0;

    const host: BotHostCallbacks = {
      availableAgents: () => ["codex", "claude"],
      listSessions: async () => [],
      runtimeStatus: () => "idle",
      activateSession: async (params) => {
        counter += 1;
        return {
          agentKind: params.target.agentKind,
          runtimeId: `${params.target.agentKind}:r${counter}`,
          sessionId: `s${counter}`,
        };
      },
      sendPrompt: async (params) => {
        sentPrompts.set(params.runtimeId, params.text);
        return true;
      },
      submitForemanPrompt: async (_botId, prompt) => {
        wakeups.push(prompt);
        return true;
      },
    };
    manager.attachHost(host);

    const callTool = async (name: string, args: Record<string, unknown>) => {
      let raw = "";
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall(name, args)]),
        (ctx) => {
          const last = ctx.messages.at(-1);
          if (last?.role === "toolResult" && last.content[0]?.type === "text") raw = last.content[0].text;
          return fauxAssistantMessage([fauxText("ok")]);
        },
      ]);
      await manager.promptFromOwner(name, name);
      return JSON.parse(raw);
    };

    try {
      await manager.configure({ projectDirs: [repoDir] });

      // 1) Dispatch upstream writer (Codex) and downstream queued reviewer (Claude) in one batch
      const impl = await callTool("dispatch_worker", {
        title: "Implement feature",
        prompt: "Add feature.ts and commit or save",
        repoPath: repoDir,
        agentKind: "codex",
      });
      expect(impl.ok).toBe(true);

      const review = await callTool("dispatch_worker", {
        title: "Independent cross-family review",
        prompt: "Review feature.ts changes for bugs",
        repoPath: repoDir,
        cwd: impl.cwd,
        agentKind: "claude",
        readOnly: true,
        relation: "review",
        relatedItemIds: [impl.itemId],
        dependsOn: [impl.itemId],
      });
      expect(review).toMatchObject({
        ok: true,
        status: "queued",
        queuedFor: [impl.itemId],
        runtimeId: null,
        sessionId: null,
      });

      // Topology projects the downstream node as "queued"
      const snapWhileQueued = await manager.read();
      const reviewNode = snapWhileQueued.collabGroups?.[0]?.nodes.find((n) => n.itemId === review.itemId);
      expect(reviewNode?.status).toBe("queued");

      // Upstream writer creates a new file and commits in its worktree, then finishes
      await writeFile(join(impl.cwd, "feature.ts"), "export const answer = 42;\n", "utf8");
      await execFileAsync("git", ["-C", impl.cwd, "add", "feature.ts"]);
      await execFileAsync("git", ["-C", impl.cwd, "commit", "-m", "feat: add answer"]);

      await manager.observeRuntimeUpdate({
        runtimeId: impl.runtimeId,
        sessionId: impl.sessionId,
        agentKind: "codex",
        turnId: "t-impl-1",
        turnCompleted: true,
        status: "idle",
        lastAssistantSummary: "Implemented feature.ts with exported answer constant.",
      });

      // Downstream reviewer automatically launched with 0 LLM tokens and received upstream diff handoff!
      const snapAfterRelay = await manager.read();
      const launchedReview = snapAfterRelay.items.find((i) => i.id === review.itemId)!;
      expect(launchedReview.runtimeId).toBe("claude:r2");
      expect(launchedReview.status).toBe("running");
      const reviewDeliveredPrompt = sentPrompts.get("claude:r2") ?? "";
      expect(reviewDeliveredPrompt).toContain("[前置关联任务交接包");
      expect(reviewDeliveredPrompt).toContain("feature.ts");
      expect(reviewDeliveredPrompt).toContain("Implemented feature.ts with exported answer constant.");
      expect(wakeups.at(-1)).toContain(review.itemId);

      // 2) Failure cascade check: upstream failure cancels queued downstream task
      const failingUpstream = await callTool("dispatch_worker", {
        title: "Broken migration",
        prompt: "Run migration",
        repoPath: repoDir,
        agentKind: "codex",
      });
      const queuedFollowup = await callTool("dispatch_worker", {
        title: "Post-migration verification",
        prompt: "Verify migration",
        repoPath: repoDir,
        agentKind: "claude",
        relation: "followup",
        relatedItemIds: [failingUpstream.itemId],
        dependsOn: [failingUpstream.itemId],
      });
      expect(queuedFollowup.status).toBe("queued");

      await manager.observeRuntimeUpdate({
        runtimeId: failingUpstream.runtimeId,
        sessionId: failingUpstream.sessionId,
        agentKind: "codex",
        status: "error",
        lastAssistantSummary: "Migration syntax error",
      });

      const snapAfterFailure = await manager.read();
      const cancelledFollowup = snapAfterFailure.items.find((i) => i.id === queuedFollowup.itemId)!;
      expect(cancelledFollowup.status).toBe("failed");
      expect(cancelledFollowup.runtimeId).toBeNull();
      expect(cancelledFollowup.summary).toContain(failingUpstream.itemId);
    } finally {
      manager.dispose();
    }
  });

  it("batches compare k/N wakeups with hard sibling isolation, truncates >4000-char output, tracks live doing without extra broadcasts, and rebuilds evicted worktree sessions on send_to_worker", async () => {
    const { repoDir, stateDir } = await makeTempGitRepo("orbis-compare-ux-");
    const { resolver, faux } = makeFauxResolver();
    const manager = new BotManager(stateDir, { modelResolver: resolver });
    const sentPrompts = new Map<string, string>();
    const wakeups: string[] = [];
    const onChanged = vi.fn();
    const evictedSessions = new Set<string>();
    const onlineRuntimes = new Set<string>();
    let counter = 0;

    const host: BotHostCallbacks = {
      availableAgents: () => ["codex", "claude", "pi"],
      listSessions: async () => [],
      runtimeStatus: (runtimeId) => (runtimeId && onlineRuntimes.has(runtimeId) ? "running" : "offline"),
      onChanged,
      activateSession: async (params) => {
        if (params.target.type === "resume" && evictedSessions.has(params.target.sessionId)) {
          throw new Error("Session transcript evicted after sleep");
        }
        counter += 1;
        const runtimeId = `${params.target.agentKind}:r${counter}`;
        const sessionId = params.target.type === "resume" ? params.target.sessionId : `s${counter}`;
        onlineRuntimes.add(runtimeId);
        return {
          agentKind: params.target.agentKind,
          runtimeId,
          sessionId,
        };
      },
      sendPrompt: async (params) => {
        sentPrompts.set(params.runtimeId, params.text);
        return true;
      },
      submitForemanPrompt: async (_botId, prompt) => {
        wakeups.push(prompt);
        return true;
      },
    };
    manager.attachHost(host);

    const callTool = async (name: string, args: Record<string, unknown>) => {
      let raw = "";
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall(name, args)]),
        (ctx) => {
          const last = ctx.messages.at(-1);
          if (last?.role === "toolResult" && last.content[0]?.type === "text") raw = last.content[0].text;
          return fauxAssistantMessage([fauxText("ok")]);
        },
      ]);
      await manager.promptFromOwner(name, name);
      return JSON.parse(raw);
    };

    try {
      await manager.configure({ projectDirs: [repoDir] });

      // 1) Dispatch 2 compare workers; peer B links peer A with relation="compare"
      const peerA = await callTool("dispatch_worker", {
        title: "Compare Plan A",
        prompt: "Implement approach A",
        repoPath: repoDir,
        agentKind: "codex",
      });
      await writeFile(join(peerA.cwd, "plan-a.ts"), "export const plan = 'A';\n", "utf8");

      const peerB = await callTool("dispatch_worker", {
        title: "Compare Plan B",
        prompt: "Implement approach B",
        repoPath: repoDir,
        agentKind: "pi",
        relation: "compare",
        relatedItemIds: [peerA.itemId],
      });
      // Hard compare isolation: peer B's prompt must NOT leak peer A's files or summary
      expect(sentPrompts.get(peerB.runtimeId)).not.toContain("[前置关联任务交接包");
      expect(sentPrompts.get(peerB.runtimeId)).not.toContain("plan-a.ts");

      // Live doing tracking without triggering extra onChanged snapshot broadcasts
      const changesBeforeDoing = onChanged.mock.calls.length;
      manager.observeWorkerActivity(peerA.runtimeId, peerA.sessionId, {
        type: "tool.started",
        toolCallId: "tc-run-1",
        toolName: "bash",
        arguments: { command: "npm test" },
      });
      expect(onChanged.mock.calls.length).toBe(changesBeforeDoing);
      expect((await manager.read()).items.find((i) => i.id === peerA.itemId)?.activitySummary).toBe("正在执行 bash: npm test");

      // Peer A finishes first -> k/N (1/2) recorded, NO premature Foreman wakeup!
      onlineRuntimes.delete(peerA.runtimeId);
      await manager.observeRuntimeUpdate({
        runtimeId: peerA.runtimeId,
        sessionId: peerA.sessionId,
        agentKind: "codex",
        turnId: "t-a",
        turnCompleted: true,
        status: "idle",
        lastAssistantSummary: "Plan A finished cleanly",
      });
      expect(wakeups).toHaveLength(0);
      expect((await manager.read()).items.find((i) => i.id === peerA.itemId)?.activitySummary).toContain("1/2");

      // Peer B finishes with a >4000 char output -> single batched 2/2 wakeup fires!
      await writeFile(join(peerB.cwd, "plan-b.ts"), "export const plan = 'B';\n", "utf8");
      const hugeReport = `Plan B conclusion line\n${"X".repeat(5_200)}`;
      onlineRuntimes.delete(peerB.runtimeId);
      await manager.observeRuntimeUpdate({
        runtimeId: peerB.runtimeId,
        sessionId: peerB.sessionId,
        agentKind: "pi",
        turnId: "t-b",
        turnCompleted: true,
        status: "idle",
        lastAssistantSummary: hugeReport,
      });
      expect(wakeups).toHaveLength(1);
      expect(wakeups[0]).toContain("比稿全部交卷 (2/2)");
      expect(wakeups[0]).toContain("plan-a.ts");
      expect(wakeups[0]).toContain("plan-b.ts");
      expect(wakeups[0]).toContain(`read_session({ sessionId: "${peerB.itemId}" })`);

      // Wire summary stays <= 1024 chars (v0.1.34 strict schema invariant)
      const snapAfterCompare = await manager.read();
      expect(HostBotSnapshotSchema.safeParse(snapAfterCompare).success).toBe(true);
      expect((snapAfterCompare.items.find((i) => i.id === peerB.itemId)?.summary ?? "").length).toBeLessThanOrEqual(1024);

      // 2) Sleep/disconnect worktree continuity: peerA's session is evicted, send_to_worker seamlessly rebuilds in peerA.cwd!
      evictedSessions.add(peerA.sessionId);
      const continued = await callTool("send_to_worker", {
        itemId: peerA.itemId,
        message: "Add unit tests to plan-a.ts",
      });
      expect(continued).toMatchObject({
        ok: true,
        itemId: peerA.itemId,
        round: 2,
        rebuiltSession: true,
      });
      const rebuiltItem = (await manager.read()).items.find((i) => i.id === peerA.itemId)!;
      expect(rebuiltItem.runtimeId).not.toBe(peerA.runtimeId);
      const rebuiltPrompt = sentPrompts.get(rebuiltItem.runtimeId!) ?? "";
      expect(rebuiltPrompt).toContain("Orbis Bot 会话断线续接");
      expect(rebuiltPrompt).toContain("plan-a.ts");
      expect(rebuiltPrompt).toContain("Add unit tests to plan-a.ts");
    } finally {
      manager.dispose();
    }
  });
});
