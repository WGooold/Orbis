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
  inferModelTier,
  isModelAllowedInDispatchPool,
  normalizeDispatchPoolConfig,
  renderDispatchPoolForSystemPrompt,
  truncateWorkerWakeupOutput,
} from "./bot-dispatch-guidance.js";
import { WorkerProgress } from "./bot-worker-progress.js";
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
      enabledAgents: ["codex", "claude"] as ("codex" | "claude")[],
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
    expect(rendered).toContain("claude-opus-4-7 [family=anthropic, tier=flagship, 档位=high/max]");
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
        fauxAssistantMessage([fauxToolCall(name, args as Parameters<typeof fauxToolCall>[1])]),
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
      const legacySnapshot = { ...configured.snapshot };
      delete legacySnapshot.dispatchPool;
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
        fauxAssistantMessage([fauxToolCall(name, args as Parameters<typeof fauxToolCall>[1])]),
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
        fauxAssistantMessage([fauxToolCall(name, args as Parameters<typeof fauxToolCall>[1])]),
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

  it("fails closed on unknown enabledAgents, hides disallowed defaultWorker.model in prompt, and clears WorkerProgress doing on session.patch completion", () => {
    // M1: Unknown/uninstalled agentKind in enabledAgents must fail closed to `[]`, NEVER `undefined` (allow-all)
    expect(normalizeDispatchPoolConfig({ enabledAgents: ["uninstalledExt"] })).toEqual({
      enabledAgents: [],
    });
    expect(
      normalizeDispatchPoolConfig({
        enabledAgents: ["codex", "uninstalledExt"],
        allowedModels: { codex: [] },
        defaultWorker: { agentKind: "uninstalledExt", model: "x" },
      }),
    ).toEqual({
      enabledAgents: ["codex"],
      allowedModels: { codex: [] },
    });

    // M6: renderDispatchPoolForSystemPrompt hides defaultWorker.model when disallowed by allowedModels
    const promptLines = renderDispatchPoolForSystemPrompt({
      dispatchableAgents: ["codex"],
      pool: {
        enabledAgents: ["codex"],
        allowedModels: { codex: ["gpt-5.4"] },
        defaultWorker: { agentKind: "codex", model: "gpt-4o-disallowed", thinking: "high" },
      },
    }).join("\n");
    expect(promptLines).toContain("默认兜底工人");
    expect(promptLines).not.toContain("gpt-4o-disallowed");
    expect(promptLines).toContain("thinking=high");

    // M6: WorkerProgress clears doing when a tool started via tool.started completes via session.patch
    const dummyItem: any = { id: "item-wp", status: "running" };
    const wp = new WorkerProgress(dummyItem, "s-wp", 1, "t-wp", () => false, () => true, () => {});
    wp.observe({
      type: "tool.started",
      toolCallId: "tc-1",
      toolName: "bash",
      arguments: { command: "ls -la" },
    } as any);
    expect(wp.doing).toBe("正在执行 bash: ls -la");
    wp.observe({
      type: "session.patch",
      sessionId: "s-wp",
      source: { ready: true },
      live: {
        turn: { turnId: "t-wp" },
        messages: [],
        tools: [{ toolCallId: "tc-1", toolName: "bash", state: "completed" }],
      },
    } as any);
    expect(wp.doing).toBeNull();
    wp.dispose();
  });

  it("wakes compare group on manual stop_worker, reconciles queued dependsOn across Host restart, enforces dispatchPool on send_to_worker/rebuild cleanup, and handles 0-commit git repos", async () => {
    const { root, repoDir, stateDir } = await makeTempGitRepo("orbis-adr0119-review-fixes-");
    const zeroCommitRepo = join(root, "zero-commit-repo");
    await mkdir(zeroCommitRepo, { recursive: true });
    await execFileAsync("git", ["-C", zeroCommitRepo, "init", "-b", "main"]);

    const { faux, resolver } = makeFauxResolver();
    const onlineRuntimes = new Set<string>();
    const evictedSessions = new Set<string>();
    const closedRuntimes: Array<{ runtimeId: string; freshWorkerOnly?: boolean }> = [];
    const sentPrompts = new Map<string, string>();
    const wakeups: string[] = [];
    let counter = 0;
    let failNextRebuildSend = false;

    const makeHost = (): BotHostCallbacks => ({
      availableAgents: () => ["codex", "claude", "pi"],
      listSessions: async () => [],
      runtimeStatus: (runtimeId) => (runtimeId && onlineRuntimes.has(runtimeId) ? "running" : "offline"),
      closeRuntime: async (params) => {
        closedRuntimes.push({
          runtimeId: params.runtimeId,
          ...(params.freshWorkerOnly !== undefined ? { freshWorkerOnly: params.freshWorkerOnly } : {}),
        });
        onlineRuntimes.delete(params.runtimeId);
        return true;
      },
      activateSession: async (params) => {
        if (params.target.type === "resume" && evictedSessions.has(params.target.sessionId)) {
          throw new Error("Session evicted");
        }
        counter += 1;
        const runtimeId = `${params.target.agentKind}:r${counter}`;
        const sessionId = params.target.type === "resume" ? params.target.sessionId : `s${counter}`;
        onlineRuntimes.add(runtimeId);
        return {
          agentKind: params.target.agentKind,
          runtimeId,
          sessionId,
          ...(params.configuration?.model
            ? { binding: { requested: { model: params.configuration.model }, confirmed: { model: params.configuration.model } } }
            : {}),
        };
      },
      sendPrompt: async (params) => {
        if (failNextRebuildSend) {
          failNextRebuildSend = false;
          return false;
        }
        sentPrompts.set(params.runtimeId, params.text);
        return true;
      },
      submitForemanPrompt: async (_botId, prompt) => {
        wakeups.push(prompt);
        return true;
      },
    });

    const manager = new BotManager(stateDir, { modelResolver: resolver });
    manager.attachHost(makeHost());

    const callTool = async (mgr: BotManager, name: string, args: Record<string, unknown>) => {
      let raw = "";
      let isError = false;
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall(name, args as Parameters<typeof fauxToolCall>[1])]),
        (ctx) => {
          const last = ctx.messages.at(-1);
          if (last?.role === "toolResult") {
            isError = Boolean((last as { isError?: boolean }).isError);
            if (last.content[0]?.type === "text") raw = last.content[0].text;
          }
          return fauxAssistantMessage([fauxText("ok")]);
        },
      ]);
      await mgr.promptFromOwner(name, name);
      if (isError) return { ok: false, error: raw };
      return JSON.parse(raw);
    };

    try {
      await manager.configure({ projectDirs: [repoDir, zeroCommitRepo] });

      // 1) H1 + H2: Compare peer A completes (1/2), peer B is manually stopped -> wakes Foreman with 2/2 and passes freshWorkerOnly: true
      const cmpA = await callTool(manager, "dispatch_worker", {
        title: "Compare A",
        prompt: "Solve A",
        repoPath: repoDir,
        agentKind: "codex",
      });
      const cmpB = await callTool(manager, "dispatch_worker", {
        title: "Compare B",
        prompt: "Solve B",
        repoPath: repoDir,
        agentKind: "pi",
        relation: "compare",
        relatedItemIds: [cmpA.itemId],
      });
      onlineRuntimes.delete(cmpA.runtimeId);
      await manager.observeRuntimeUpdate({
        runtimeId: cmpA.runtimeId,
        sessionId: cmpA.sessionId,
        agentKind: "codex",
        turnId: "turn-cmp-a",
        turnCompleted: true,
        status: "idle",
        lastAssistantSummary: "Compare A finished",
      });
      expect(wakeups).toHaveLength(0);

      const stopRes = await manager.handleControl({ action: "stop_worker", itemId: cmpB.itemId });
      expect(stopRes.status).toBe("applied");
      expect(closedRuntimes).toContainEqual({ runtimeId: cmpB.runtimeId, freshWorkerOnly: true });
      expect(wakeups).toHaveLength(1);
      expect(wakeups[0]).toContain("比稿全部交卷 (2/2)");

      // 2) H4 + H5: Failed continuity rebuild closes new orphan runtime, and disabling agent blocks send_to_worker
      evictedSessions.add(cmpA.sessionId);
      failNextRebuildSend = true;
      const countBeforeFailedRebuild = closedRuntimes.length;
      const failedRebuildRes = await callTool(manager, "send_to_worker", {
        itemId: cmpA.itemId,
        message: "Trigger failed rebuild",
      });
      expect(failedRebuildRes.ok).toBe(false);
      expect(closedRuntimes.length).toBe(countBeforeFailedRebuild + 1);
      // Old session ID is preserved on item so a subsequent retry or read_session still works
      expect((await manager.read()).items.find((i) => i.id === cmpA.itemId)?.sessionId).toBe(cmpA.sessionId);

      // Now remove codex from dispatchPool -> send_to_worker must reject!
      const revBeforePool = (await manager.read()).revision;
      await manager.configure({
        expectedRevision: revBeforePool,
        dispatchPool: { enabledAgents: ["pi", "claude"] },
      });
      const blockedSend = await callTool(manager, "send_to_worker", {
        itemId: cmpA.itemId,
        message: "Should be blocked by dispatchPool",
      });
      expect(blockedSend.ok).toBe(false);
      expect(blockedSend.error).toContain("可调度池");

      // Re-enable all agents for subsequent tests
      await manager.configure({
        expectedRevision: (await manager.read()).revision,
        dispatchPool: null,
      });

      // 3) H6: 0-commit repo diff handoff captures untracked files instead of returning null on invalid HEAD
      const z1 = await callTool(manager, "dispatch_worker", {
        title: "Zero commit writer",
        prompt: "Create initial file",
        repoPath: zeroCommitRepo,
        agentKind: "pi",
        worktree: false,
      });
      await writeFile(join(zeroCommitRepo, "bootstrap.ts"), "export const ready = true;\n", "utf8");
      onlineRuntimes.delete(z1.runtimeId);
      await manager.observeRuntimeUpdate({
        runtimeId: z1.runtimeId,
        sessionId: z1.sessionId,
        agentKind: "pi",
        turnId: "turn-z1",
        turnCompleted: true,
        status: "idle",
        lastAssistantSummary: "Created bootstrap.ts",
      });
      const z2 = await callTool(manager, "dispatch_worker", {
        title: "Zero commit reviewer",
        prompt: "Review bootstrap.ts",
        repoPath: zeroCommitRepo,
        agentKind: "claude",
        readOnly: true,
        relation: "review",
        relatedItemIds: [z1.itemId],
      });
      expect(sentPrompts.get(z2.runtimeId)).toContain("bootstrap.ts | untracked");

      // 4) H3: Queued dependsOn reconciliation on Host restart
      const up = await callTool(manager, "dispatch_worker", {
        title: "Pre-restart upstream",
        prompt: "Upstream work",
        repoPath: repoDir,
        agentKind: "pi",
      });
      const down = await callTool(manager, "dispatch_worker", {
        title: "Post-restart queued downstream",
        prompt: "Downstream work",
        repoPath: repoDir,
        agentKind: "claude",
        dependsOn: [up.itemId],
      });
      expect(down.status).toBe("queued");

      // Simulate Host crash where upstream settled in ledger on disk BEFORE cascade activated `down`
      manager.dispose();
      const ledgerPath = join(stateDir, "orbis-bot.json");
      const { readFile } = await import("node:fs/promises");
      const rawLedger = JSON.parse(await readFile(ledgerPath, "utf8"));
      const diskUp = rawLedger.items.find((i: any) => i.id === up.itemId);
      diskUp.status = "completed";
      diskUp.summary = "Finished right before crash";
      await writeFile(ledgerPath, JSON.stringify(rawLedger, null, 2), "utf8");

      const { resolver: resolver2 } = makeFauxResolver();
      const manager2 = new BotManager(stateDir, { modelResolver: resolver2 });
      manager2.attachHost(makeHost());
      try {
        await manager2.warmup();
        const reloadedDown = (await manager2.read()).items.find((i) => i.id === down.itemId)!;
        expect(reloadedDown.sessionId).toBeTruthy();
        expect(reloadedDown.runtimeId).toBeTruthy();
        expect(reloadedDown.status).toBe("running");
      } finally {
        manager2.dispose();
      }
    } finally {
      manager.dispose();
    }
  }, 30_000);

  it("infers flagship/workhorse/fast model tiers accurately, auto-warms catalog on Turn 1 without manual refresh, and persists cached models across restarts", async () => {
    expect(inferModelTier("gpt-5.4")).toBe("flagship");
    expect(inferModelTier("gpt-5.3-codex")).toBe("flagship");
    expect(inferModelTier("gpt-5.4-mini")).toBe("fast");
    expect(inferModelTier("o4-mini")).toBe("fast");
    expect(inferModelTier("anthropic/claude-opus-4-7")).toBe("flagship");
    expect(inferModelTier("claude-sonnet-4-6")).toBe("workhorse");
    expect(inferModelTier("claude-haiku-4-5")).toBe("fast");
    expect(inferModelTier("gemini-3.1-pro")).toBe("flagship");
    expect(inferModelTier("gemini-3-flash")).toBe("fast");
    expect(inferModelTier("deepseek-reasoner")).toBe("flagship");
    expect(inferModelTier("deepseek-chat")).toBe("workhorse");
    expect(inferModelTier("qwen3-coder-plus")).toBe("workhorse");
    expect(inferModelTier("qwen3-max")).toBe("flagship");
    expect(inferModelTier("kimi-k2.5")).toBe("workhorse");
    expect(inferModelTier("kimi-k2-thinking")).toBe("flagship");
    expect(inferModelTier("glm-5")).toBe("workhorse");
    // "minimax" must NOT falsely match "mini" (fast) or "max" (flagship)
    expect(inferModelTier("minimax/minimax-m2.5")).toBe("workhorse");
    // OpenCode JSON tuple, DSH JSON object, context window suffix [1m], and *-fast suffix
    expect(inferModelTier('["openai","gpt-6.3-astra"]')).toBe("flagship");
    expect(inferModelTier('["openai","gpt-6.3-astra-fast"]')).toBe("fast");
    expect(inferModelTier('{"provider":"custom","model":"gpt-6.2-sol"}')).toBe("flagship");
    expect(inferModelTier("claude-fable-5-2[1m]")).toBe("workhorse");
    expect(
      isModelAllowedInDispatchPool("opencode", '["openai","gpt-6.3-astra"]', {
        allowedModels: { opencode: ["gpt-6.3-astra"] },
      }),
    ).toBe(true);
    expect(
      isModelAllowedInDispatchPool("dsh", '{"provider":"custom","model":"gpt-6.2-sol"}', {
        allowedModels: { dsh: ["gpt-6.2-sol"] },
      }),
    ).toBe(true);

    const { repoDir, stateDir } = await makeTempGitRepo("orbis-adr0119-autowarm-");
    const { resolver } = makeFauxResolver();
    const probeCalls: string[] = [];

    const manager1 = new BotManager(stateDir, { modelResolver: resolver });
    manager1.attachHost({
      availableAgents: () => ["codex", "claude", "agy"],
      listSessions: async () => [],
      runtimeStatus: () => "idle",
      activateSession: async (launch) => ({
        runtimeId: "rt-1",
        sessionId: "s-1",
        agentKind: launch.target.agentKind,
        cwd: repoDir,
      }),
      sendPrompt: async () => true,
      workerLaunchOptions: async (kind) => {
        probeCalls.push(kind);
        if (kind === "codex") {
          return {
            binding: "codex-native",
            defaults: { model: "gpt-5.4" },
            models: [
              {
                value: "gpt-5.4",
                label: "GPT-5.4",
                thinking: [
                  { value: "low", label: "low" },
                  { value: "medium", label: "medium" },
                  { value: "high", label: "high" },
                  { value: "xhigh", label: "xhigh" },
                ],
              },
              {
                value: "gpt-5.4-mini",
                label: "GPT-5.4 Mini",
                thinking: [{ value: "low", label: "low" }],
              },
            ],
            permissions: [],
          };
        }
        if (kind === "claude") {
          return {
            binding: "claude-native",
            defaults: { model: "claude-sonnet-4-6" },
            models: [
              { value: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", thinking: [{ value: "medium", label: "medium" }, { value: "high", label: "high" }] },
              { value: "claude-opus-4-7", label: "Claude Opus 4.7", thinking: [{ value: "high", label: "high" }, { value: "max", label: "max" }] },
              { value: "claude-haiku-4-5", label: "Claude Haiku 4.5", thinking: [] },
            ],
            permissions: [
              {
                id: "mode",
                label: "Mode",
                options: [
                  { value: "default", label: "Default" },
                  { value: "plan", label: "Plan (Read-Only)" },
                ],
              },
            ],
          };
        }
        return { binding: "agy-isolated", defaults: {}, models: [], permissions: [] };
      },
    });

    try {
      await manager1.configure({ projectDirs: [repoDir] });
      // Cold Turn 1: without ever clicking UI Refresh, buildSystemPrompt() auto-warms all enabled agents once
      const prompt1 = await manager1.buildSystemPrompt();
      expect(probeCalls.sort()).toEqual(["agy", "claude", "codex"]);
      expect(prompt1).toContain("gpt-5.4 [family=openai, tier=flagship, 档位=low/medium/high/xhigh]");
      expect(prompt1).toContain("gpt-5.4-mini [family=openai, tier=fast, 档位=low]");
      expect(prompt1).toContain("claude-sonnet-4-6 [family=anthropic, tier=workhorse, 档位=medium/high]");
      expect(prompt1).toContain("claude-opus-4-7 [family=anthropic, tier=flagship, 档位=high/max]");
      expect(prompt1).toContain("claude-haiku-4-5 [family=anthropic, tier=fast]");
      expect(prompt1).toContain("agy：未暴露启动前模型清单（派工保持 model 留空，使用其原生当前模型）");

      // Turn 2 hits in-memory cache with zero redundant subprocess probes (even for empty AGY)
      probeCalls.length = 0;
      await manager1.buildSystemPrompt();
      expect(probeCalls).toEqual([]);

      // OpenAI strict-schema empty launchPermissions: [] and Claude mode=plan both succeed on readOnly=true,
      // while Claude mode=default is still blocked from overriding readOnly protection
      const { resolver: resolverRo, faux } = makeFauxResolver();
      const mgrRo = new BotManager(join(stateDir, "ro-substate"), { modelResolver: resolverRo });
      let roSeq = 0;
      mgrRo.attachHost({
        availableAgents: () => ["claude"],
        listSessions: async () => [],
        runtimeStatus: () => "running",
        activateSession: async (launch) => ({
          runtimeId: `rt-ro-${++roSeq}`,
          sessionId: `s-ro-${roSeq}`,
          agentKind: launch.target.agentKind,
          cwd: repoDir,
          binding: { requested: launch.configuration ?? {}, confirmed: launch.configuration ?? {} },
        }),
        sendPrompt: async () => true,
        workerLaunchOptions: async () => ({
          binding: "claude-native",
          defaults: { model: "claude-sonnet-4-6" },
          models: [{ value: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", thinking: [] }],
          permissions: [
            {
              id: "mode",
              label: "Mode",
              options: [
                { value: "default", label: "Default" },
                { value: "plan", label: "Plan" },
              ],
            },
          ],
        }),
      });
      try {
        await mgrRo.configure({ projectDirs: [repoDir] });
        const runCall = async (args: Record<string, unknown>) => {
          let out = "";
          let err = false;
          faux.setResponses([
            fauxAssistantMessage([fauxToolCall("dispatch_worker", args as Parameters<typeof fauxToolCall>[1])]),
            (ctx) => {
              const last = ctx.messages.at(-1);
              if (last?.role === "toolResult") {
                err = Boolean((last as { isError?: boolean }).isError);
                if (last.content[0]?.type === "text") out = last.content[0].text;
              }
              return fauxAssistantMessage([fauxText("done")]);
            },
          ]);
          await mgrRo.promptFromOwner("go", "go");
          return { err, out };
        };
        const emptyArrRes = await runCall({
          title: "RO empty launchPermissions",
          prompt: "audit",
          repoPath: repoDir,
          agentKind: "claude",
          readOnly: true,
          launchPermissions: [],
        });
        expect(emptyArrRes.err).toBe(false);

        const planRes = await runCall({
          title: "RO claude plan",
          prompt: "audit",
          repoPath: repoDir,
          agentKind: "claude",
          readOnly: true,
          launchPermissions: [{ settingId: "mode", value: "plan" }],
        });
        expect(planRes.err).toBe(false);

        const writableBlockedRes = await runCall({
          title: "RO claude writable blocked",
          prompt: "audit",
          repoPath: repoDir,
          agentKind: "claude",
          readOnly: true,
          launchPermissions: [{ settingId: "mode", value: "default" }],
        });
        expect(writableBlockedRes.err).toBe(true);
        expect(writableBlockedRes.out).toContain("不得覆盖只读派工保护");
      } finally {
        await mgrRo.dispose();
      }
    } finally {
      await manager1.dispose();
    }

    // Restart: new BotManager loads persisted cachedCatalogModels from bot-internal.json immediately
    // before any new CLI probe runs
    const { resolver: resolver2 } = makeFauxResolver();
    const manager2 = new BotManager(stateDir, { modelResolver: resolver2 });
    manager2.attachHost({
      availableAgents: () => ["codex", "claude", "agy"],
      listSessions: async () => [],
      runtimeStatus: () => "idle",
      activateSession: async (launch) => ({
        runtimeId: "rt-2",
        sessionId: "s-2",
        agentKind: launch.target.agentKind,
        cwd: repoDir,
      }),
      sendPrompt: async () => true,
      // No workerLaunchOptions needed to read persisted models on UI open!
    });
    try {
      const snap2 = await manager2.read();
      const codexPool = snap2.dispatchPool?.agents.find((a) => a.agentKind === "codex");
      const claudePool = snap2.dispatchPool?.agents.find((a) => a.agentKind === "claude");
      expect(codexPool?.models?.map((m) => m.id)).toEqual(["gpt-5.4", "gpt-5.4-mini"]);
      expect(claudePool?.models?.map((m) => m.id)).toEqual([
        "claude-sonnet-4-6",
        "claude-opus-4-7",
        "claude-haiku-4-5",
      ]);
    } finally {
      await manager2.dispose();
    }
  });
});
