import { describe, expect, it } from "vitest";
import {
  BOT_ENGINE_KINDS,
  BotEngineKindSchema,
  BotEngineOptionSchema,
  DeviceE2ePayloadSchema,
  HOST_FEATURE_BOT,
  HOST_FEATURE_BOT_SCHEDULES,
  ORBIS_BOT_RUNTIME_ID,
  PROTOCOL_VERSION,
  RelayToDeviceMessageSchema,
  RuntimeMetadataSchema,
  type BotEngineKind,
  type BotEngineOption,
  type BotSchedule,
  type HostBotSnapshot,
} from "./index.js";

describe("host-bot protocol (ADR-0107 v2)", () => {
  it("binds single and mixed card closes to a Bot and preserves the original session identities", () => {
    const control = {
      type: "host.bot.control", protocolVersion: PROTOCOL_VERSION, requestId: "close-1",
      botId: "default", action: "close_workbench_cards",
    };
    const targets = [
      { itemId: "same", kind: "dismiss" },
      { itemId: "same", kind: "settled" },
      { itemId: "worker", kind: "stop", runtimeId: "rt", sessionId: "s" },
      { itemId: "watch", kind: "unwatch", runtimeId: null },
    ];
    for (const batch of [targets, targets.slice(2, 3)]) {
      const request = { ...control, targets: batch };
      expect(DeviceE2ePayloadSchema.parse(request)).toEqual(request);
    }
    for (const patch of [{}, { targets: [] }, { targets, botId: undefined }, { targets, action: "stop_worker" },
      { targets: [{ itemId: "x", kind: "delete" }] }, { targets: [{ itemId: "", kind: "stop" }] }]) {
      expect(DeviceE2ePayloadSchema.safeParse({ ...control, ...patch }).success).toBe(false);
    }
  });

  it("accepts Codex worker presets and reset only on configuration requests", () => {
    const request = { type: "host.bot.configure", requestId: "cfg", protocolVersion: PROTOCOL_VERSION, expectedRevision: 1 };
    const codexWorkerPermissions = { sandbox: "workspaceWrite", approvals: "saved" };
    for (const patch of [codexWorkerPermissions, {}]) {
      expect(DeviceE2ePayloadSchema.safeParse({ ...request, codexWorkerPermissions: patch }).success).toBe(true);
    }
    expect(DeviceE2ePayloadSchema.safeParse({ ...request, codexWorkerPermissions: { roots: "/" } }).success).toBe(false);
    expect(DeviceE2ePayloadSchema.safeParse({ type: "host.bot.open", requestId: "open", protocolVersion: PROTOCOL_VERSION, codexWorkerPermissions }).success).toBe(false);
  });

  it("exposes host.bot.v2 capability constant and validates all v2 device requests", () => {
    expect(HOST_FEATURE_BOT).toBe("host.bot.v2");
    expect(ORBIS_BOT_RUNTIME_ID).toBe("orbis-bot");

    expect(DeviceE2ePayloadSchema.safeParse({
      type: "host.bot.read",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-1",
    }).success).toBe(true);
    expect(DeviceE2ePayloadSchema.safeParse({
      type: "host.bot.open",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-2",
      prompt: "检查仓库状态并创建 worktree",
    }).success).toBe(true);
    expect(DeviceE2ePayloadSchema.safeParse({
      type: "host.bot.open",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-2-legacy",
      spawnMode: "auto",
    }).success).toBe(false);
    expect(DeviceE2ePayloadSchema.safeParse({
      type: "host.bot.configure",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-3-legacy",
      expectedRevision: 1,
      agentKind: "claude",
    }).success).toBe(false);
    expect(RuntimeMetadataSchema.safeParse({
      runtimeId: "orbis-bot",
      name: "Orbis Bot",
      cwd: "/Users/test/.orbis/bot",
      status: "idle",
      botRole: "foreman",
    }).success).toBe(true);
    expect(RuntimeMetadataSchema.safeParse({
      runtimeId: "codex:worker-1",
      name: "worker",
      cwd: "/Users/test/repo",
      status: "running",
      botRole: "worker",
    }).success).toBe(true);
    expect(DeviceE2ePayloadSchema.safeParse({
      type: "host.bot.configure",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-3",
      expectedRevision: 1,
      modelId: "claude-sonnet-4-5",
      thinkingLevel: "max",
      soul: "遵守 worktree 隔离",
    }).success).toBe(true);
    expect(DeviceE2ePayloadSchema.safeParse({
      type: "host.bot.watch",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-w1",
      runtimeId: "claude:rt-42",
      watch: true,
    }).success).toBe(true);
    expect(DeviceE2ePayloadSchema.safeParse({
      type: "host.bot.respond",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-r1",
      itemId: "item-1",
      actionRequestId: "act-99",
      decision: "approve_once",
    }).success).toBe(true);
    expect(DeviceE2ePayloadSchema.safeParse({
      type: "host.bot.control",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-c1",
      action: "settle_item",
      itemId: "item-1",
    }).success).toBe(true);
    expect(DeviceE2ePayloadSchema.safeParse({
      type: "host.bot.read",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-4",
      extra: true,
    }).success).toBe(false);
  });

  it("validates live workbench snapshot, deskDigest, settledRecords, and pendingAction", () => {
    const v2Snapshot: HostBotSnapshot = {
      revision: 3,
      enabled: true,
      name: "Orbis Bot",
      availableAgents: ["codex", "claude"],
      homeDir: "/Users/test/.orbis/bot/home",
      worktreeRoot: "/Volumes/WD1TB/Orbis/worktrees",
      sessionId: "orbis-bot:main",
      runtimeId: ORBIS_BOT_RUNTIME_ID,
      status: "needs_you",
      soul: "Rule 1",
      memory: "2026-12-04: repo at /Volumes/WD1TB/Orbis/orbis",
      runningCount: 1,
      needsYouCount: 1,
      modelLabel: "Claude Sonnet 4.5",
      modelReady: true,
      thinkingLevel: "max",
      supportedThinkingLevels: ["minimal", "high", "xhigh", "max"],
      deskDigest: {
        generatedAt: 300,
        gitReady: true,
        externalSessions: [{
          runtimeId: "codex:ext-1",
          sessionId: "codex:sess-1",
          agentKind: "codex",
          title: "重构重连队列",
          cwd: "/Volumes/WD1TB/Orbis/orbis",
          status: "running",
          watched: true,
          updatedAt: 299,
        }],
        recentWorkspaces: [{
          repoPath: "/Volumes/WD1TB/Orbis/orbis",
          name: "orbis",
          branch: "orbis-bot-v2",
          dirtyCount: 2,
          lastActiveAt: 299,
          agents: ["codex", "claude"],
        }],
      },
      settledRecords: [{
        id: "item-0",
        origin: "dispatched",
        title: "修复底部安全区",
        summary: "已合回 main 并清理工作树",
        settledAt: 250,
        worktreeCleaned: true,
      }],
      items: [{
        id: "item-1",
        title: "修复登录状态",
        repoPath: "/Volumes/WD1TB/Orbis/orbis",
        cwd: "/Volumes/WD1TB/Orbis/worktrees/fix-login",
        branch: "fix-login",
        agentKind: "codex",
        sessionId: "codex:worker-1",
        runtimeId: "codex:wrt-1",
        status: "needs_you",
        summary: null,
        pendingPrompt: "是否清理旧缓存目录",
        createdAt: 100,
        updatedAt: 200,
        origin: "dispatched",
        pipelineGroupId: "pipe-1",
        pipelineStageIndex: 0,
        pipelineStageTotal: 2,
        round: 2,
        worktreeCleaned: false,
        activitySummary: "等待写入确认",
        changedFilesCount: 3,
        diffAdditions: 42,
        diffDeletions: 11,
        pendingAction: {
          requestId: "act-1",
          kind: "approval",
          title: "修改主题文件",
          prompt: "是否允许修改 OrbisBotViews.swift",
          commandPreview: "apply_patch ios/Orbis/Orbis/OrbisBotViews.swift",
          options: [
            { id: "approve_once", label: "批准一次", tone: "primary" },
            { id: "reject", label: "驳回", tone: "danger" },
          ],
          createdAt: 200,
        },
        settledAt: null,
      }],
    };

    expect(RelayToDeviceMessageSchema.safeParse({
      type: "host.bot.snapshot",
      requestId: "req-1",
      snapshot: v2Snapshot,
    }).success).toBe(true);

    const v2Result = {
      type: "host.bot.result" as const,
      requestId: "req-2",
      status: "already_resolved" as const,
      message: "已在电脑端处理",
      activated: { sessionId: "orbis-bot:main", runtimeId: ORBIS_BOT_RUNTIME_ID },
      snapshot: v2Snapshot,
    };
    expect(RelayToDeviceMessageSchema.safeParse(v2Result).success).toBe(true);
  });

  it("validates collabGroups (DAG, review_loop, race) and collab control actions", () => {
    expect(DeviceE2ePayloadSchema.safeParse({
      type: "host.bot.control",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-cg-1",
      action: "select_race_winner",
      groupId: "cg-race-1",
      nodeId: "n-codex",
    }).success).toBe(true);

    expect(DeviceE2ePayloadSchema.safeParse({
      type: "host.bot.control",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-cg-2",
      action: "cleanup_collab_group",
      groupId: "cg-dag-1",
      force: true,
    }).success).toBe(true);

    const collabSnapshot: HostBotSnapshot = {
      revision: 8,
      enabled: true,
      name: "Orbis Bot",
      availableAgents: ["codex", "claude", "pi"],
      homeDir: "/Users/test/.orbis/bot/home",
      worktreeRoot: "/Volumes/WD1TB/Orbis/worktrees",
      sessionId: "orbis-bot:main",
      runtimeId: ORBIS_BOT_RUNTIME_ID,
      status: "running",
      soul: "Rule 1",
      memory: "",
      runningCount: 2,
      needsYouCount: 0,
      items: [],
      collabGroups: [
        {
          groupId: "cg-dag-1",
          title: "双端工作台与协议协同改造",
          mode: "dag",
          status: "running",
          repoPath: "/Volumes/WD1TB/Orbis/orbis",
          maxRounds: 3,
          currentRound: 1,
          winnerNodeId: null,
          nodes: [
            {
              nodeId: "n-proto",
              itemId: "item-p",
              title: "协议扩展",
              role: "implementer",
              agentKind: "codex",
              status: "completed",
              layer: 0,
              dependsOn: [],
              joinMode: "all",
              branch: "bot/dag-proto",
              cwd: "/Volumes/WD1TB/Orbis/worktrees/bot-dag-proto",
              round: 1,
              activitySummary: null,
              summary: "已导出 collabGroups",
              diffAdditions: 84,
              diffDeletions: 12,
              verdict: null,
              updatedAt: 500,
            },
            {
              nodeId: "n-int",
              itemId: null,
              title: "汇聚集成验证",
              role: "integrator",
              agentKind: "claude",
              status: "queued",
              layer: 1,
              dependsOn: ["n-proto"],
              joinMode: "all",
              branch: null,
              cwd: null,
              round: 1,
              activitySummary: "等待上游绿灯",
              summary: null,
              updatedAt: 500,
            },
          ],
          edges: [
            { fromNodeId: "n-proto", toNodeId: "n-int", kind: "depends_on", active: true },
          ],
          sharedArtifacts: [
            {
              id: "art-1",
              nodeId: "n-proto",
              kind: "handoff",
              summary: "协议 schema 已就绪",
              files: ["packages/protocol/src/host-bot.ts"],
              createdAt: 500,
            },
          ],
          createdAt: 400,
          updatedAt: 500,
        },
      ],
    };

    expect(RelayToDeviceMessageSchema.safeParse({
      type: "host.bot.snapshot",
      requestId: "req-cg-snap",
      snapshot: collabSnapshot,
    }).success).toBe(true);
  });

  it("validates ADR-0110 orthogonal graph primitives, draft status, pick_one join gate, and progressive 0-Token control actions", () => {
    for (const action of [
      "start_collab_group",
      "set_collab_node_agent",
      "attach_collab_reviewer",
      "upgrade_item_review",
      "upgrade_item_compare",
    ] as const) {
      expect(DeviceE2ePayloadSchema.safeParse({
        type: "host.bot.control",
        protocolVersion: PROTOCOL_VERSION,
        requestId: `req-${action}`,
        action,
        groupId: "cg-graph-1",
        nodeId: "n-1",
        itemId: "item-1",
        agentKind: "claude",
      }).success).toBe(true);
    }

    const hybridGraphSnapshot: HostBotSnapshot = {
      revision: 12,
      enabled: true,
      name: "Orbis Bot",
      availableAgents: ["codex", "claude", "pi"],
      homeDir: "/Users/test/.orbis/bot/home",
      worktreeRoot: "/Volumes/WD1TB/Orbis/worktrees",
      sessionId: "orbis-bot",
      runtimeId: ORBIS_BOT_RUNTIME_ID,
      status: "needs_you",
      soul: "Rule 1",
      memory: "",
      runningCount: 0,
      needsYouCount: 1,
      items: [],
      collabGroups: [
        {
          groupId: "cg-hybrid-1",
          title: "赛马择优后分治加审查",
          mode: "graph",
          status: "draft",
          repoPath: "/Volumes/WD1TB/Orbis/orbis",
          maxRounds: 3,
          currentRound: 1,
          winnerNodeId: null,
          nodes: [
            {
              nodeId: "c-codex",
              itemId: null,
              title: "方案 A",
              role: "contestant",
              agentKind: "codex",
              status: "queued",
              layer: 0,
              dependsOn: [],
              joinMode: "all",
              branch: null,
              cwd: null,
              round: 1,
              activitySummary: "待启动",
              summary: null,
              updatedAt: 600,
            },
            {
              nodeId: "c-claude",
              itemId: null,
              title: "方案 B",
              role: "contestant",
              agentKind: "claude",
              status: "queued",
              layer: 0,
              dependsOn: [],
              joinMode: "all",
              branch: null,
              cwd: null,
              round: 1,
              activitySummary: "待启动",
              summary: null,
              updatedAt: 600,
            },
            {
              nodeId: "impl-ui",
              itemId: null,
              title: "基于胜出方案完成双端适配",
              role: "implementer",
              agentKind: "codex",
              status: "queued",
              layer: 1,
              dependsOn: ["c-codex", "c-claude"],
              joinMode: "pick_one",
              selectedUpstreamId: null,
              branch: null,
              cwd: null,
              round: 1,
              activitySummary: "等待择优解锁",
              summary: null,
              updatedAt: 600,
            },
            {
              nodeId: "rev-ui",
              itemId: null,
              title: "独立只读审查",
              role: "reviewer",
              agentKind: "claude",
              status: "queued",
              layer: 2,
              dependsOn: ["impl-ui"],
              joinMode: "all",
              workspaceFrom: "impl-ui",
              readOnly: true,
              reworkTarget: { nodeId: "impl-ui", maxRounds: 3 },
              branch: null,
              cwd: null,
              round: 1,
              activitySummary: "等待实现完成",
              summary: null,
              updatedAt: 600,
            },
          ],
          edges: [
            { fromNodeId: "c-codex", toNodeId: "impl-ui", kind: "race_compete", active: false },
            { fromNodeId: "c-claude", toNodeId: "impl-ui", kind: "race_compete", active: false },
            { fromNodeId: "impl-ui", toNodeId: "rev-ui", kind: "depends_on", active: false },
            { fromNodeId: "rev-ui", toNodeId: "impl-ui", kind: "review_feedback", label: "第 1/3 轮", active: false },
          ],
          sharedArtifacts: [],
          createdAt: 600,
          updatedAt: 600,
        },
      ],
    };

    expect(RelayToDeviceMessageSchema.safeParse({
      type: "host.bot.snapshot",
      requestId: "req-hybrid-snap",
      snapshot: hybridGraphSnapshot,
    }).success).toBe(true);
  });

  it("validates ADR-0111 projectDirs and knownDirectories across create, configure, and snapshot", () => {
    expect(DeviceE2ePayloadSchema.safeParse({
      type: "host.bot.create",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-create-proj",
      name: "Orbis Web & API",
      avatarId: "rocket",
      projectDirs: ["/Volumes/WD1TB/Projects/api-server", "/Volumes/WD1TB/Projects/web-app"],
    }).success).toBe(true);

    expect(DeviceE2ePayloadSchema.safeParse({
      type: "host.bot.configure",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-cfg-proj",
      botId: "orbis-web-api",
      expectedRevision: 3,
      projectDirs: ["/Volumes/WD1TB/Projects/api-server"],
    }).success).toBe(true);

    expect(DeviceE2ePayloadSchema.safeParse({
      type: "host.bot.create",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-too-many-dirs",
      projectDirs: Array.from({ length: 17 }, (_, i) => `/tmp/dir-${i}`),
    }).success).toBe(false);
  });

  it("validates memoryTopics in snapshot and configure patches (including deletion and reserved name rejection)", () => {
    expect(DeviceE2ePayloadSchema.safeParse({
      type: "host.bot.configure",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-topic-edit",
      expectedRevision: 2,
      memoryTopics: [
        { topic: "orbis", content: "- 2026-12-13 Rule: keep edits focused\n" },
        { topic: "obsolete-topic", content: null },
      ],
    }).success).toBe(true);

    expect(DeviceE2ePayloadSchema.safeParse({
      type: "host.bot.configure",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-topic-reserved",
      expectedRevision: 2,
      memoryTopics: [{ topic: "archive", content: "nope" }],
    }).success).toBe(false);

    expect(DeviceE2ePayloadSchema.safeParse({
      type: "host.bot.configure",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-topic-traversal",
      expectedRevision: 2,
      memoryTopics: [{ topic: "../evil", content: "nope" }],
    }).success).toBe(false);

    const snap: HostBotSnapshot = {
      revision: 4,
      enabled: true,
      name: "Orbis Bot",
      availableAgents: ["codex"],
      homeDir: "/Users/test/.orbis/bot",
      worktreeRoot: null,
      sessionId: "orbis-bot",
      runtimeId: ORBIS_BOT_RUNTIME_ID,
      status: "idle",
      soul: "Rule 1",
      memory: "- 2026-12-13 Fact: main\n",
      memoryTopics: [{ topic: "orbis", content: "- 2026-12-13 Fact: detail\n" }],
      runningCount: 0,
      needsYouCount: 0,
      items: [],
    };
    expect(RelayToDeviceMessageSchema.safeParse({
      type: "host.bot.snapshot",
      requestId: "req-topic-snap",
      snapshot: snap,
    }).success).toBe(true);
  });

  it("validates multi-engine bot backend fields (engineKind and availableEngines) and rejects invalid values", () => {
    expect(BOT_ENGINE_KINDS).toEqual(["orbis", "claude", "codex", "agy", "pi"]);

    for (const kind of BOT_ENGINE_KINDS) {
      const parsed: BotEngineKind = BotEngineKindSchema.parse(kind);
      expect(parsed).toBe(kind);

      expect(DeviceE2ePayloadSchema.safeParse({
        type: "host.bot.create",
        protocolVersion: PROTOCOL_VERSION,
        requestId: `req-create-${kind}`,
        name: `Bot ${kind}`,
        engineKind: kind,
      }).success).toBe(true);

      expect(DeviceE2ePayloadSchema.safeParse({
        type: "host.bot.configure",
        protocolVersion: PROTOCOL_VERSION,
        requestId: `req-cfg-${kind}`,
        expectedRevision: 1,
        engineKind: kind,
      }).success).toBe(true);
    }

    expect(BotEngineKindSchema.safeParse("dsh").success).toBe(false);
    expect(BotEngineKindSchema.safeParse("").success).toBe(false);
    expect(DeviceE2ePayloadSchema.safeParse({
      type: "host.bot.create",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-create-bad-engine",
      engineKind: "opencode",
    }).success).toBe(false);
    expect(DeviceE2ePayloadSchema.safeParse({
      type: "host.bot.configure",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-cfg-bad-engine",
      expectedRevision: 1,
      engineKind: "invalid",
    }).success).toBe(false);

    const engines: BotEngineOption[] = [
      { kind: "orbis", label: "Orbis Bot", ready: true },
      { kind: "claude", label: "Claude Code", ready: true },
      { kind: "codex", label: "Codex", ready: false, reason: "CLI not installed" },
      { kind: "agy", label: "Antigravity", ready: false, reason: "Not logged in" },
      { kind: "pi", label: "Pi", ready: true },
    ];
    for (const option of engines) {
      expect(BotEngineOptionSchema.parse(option)).toEqual(option);
    }
    expect(BotEngineOptionSchema.safeParse({ kind: "orbis", label: "", ready: true }).success).toBe(false);
    expect(BotEngineOptionSchema.safeParse({ kind: "orbis", label: "Orbis", ready: true, extra: 1 }).success).toBe(false);
    expect(BotEngineOptionSchema.safeParse({ kind: "unknown", label: "Other", ready: true }).success).toBe(false);

    const snapshot: HostBotSnapshot = {
      revision: 5,
      enabled: true,
      name: "Claude Foreman",
      availableAgents: ["claude", "codex"],
      homeDir: "/Users/test/.orbis/bot",
      worktreeRoot: null,
      sessionId: "orbis-bot",
      runtimeId: ORBIS_BOT_RUNTIME_ID,
      status: "idle",
      soul: "Rule 1",
      memory: "",
      runningCount: 0,
      needsYouCount: 0,
      items: [],
      engineKind: "claude",
      availableEngines: engines,
      bots: [
        {
          id: "default",
          name: "Claude Foreman",
          enabled: true,
          status: "idle",
          runtimeId: ORBIS_BOT_RUNTIME_ID,
          engineKind: "claude",
          runningCount: 0,
          needsYouCount: 0,
          updatedAt: 1000,
        },
      ],
    };

    expect(RelayToDeviceMessageSchema.safeParse({
      type: "host.bot.snapshot",
      requestId: "req-engine-snap",
      snapshot,
    }).success).toBe(true);

    // Reject > 8 availableEngines entries
    expect(RelayToDeviceMessageSchema.safeParse({
      type: "host.bot.snapshot",
      requestId: "req-engine-too-many",
      snapshot: {
        ...snapshot,
        availableEngines: Array.from({ length: 9 }, () => ({ kind: "orbis", label: "Orbis Bot", ready: true })),
      },
    }).success).toBe(false);

    // Reject unknown engineKind on snapshot and bot summary
    expect(RelayToDeviceMessageSchema.safeParse({
      type: "host.bot.snapshot",
      requestId: "req-engine-bad-snap",
      snapshot: { ...snapshot, engineKind: "unknown" },
    }).success).toBe(false);
    expect(RelayToDeviceMessageSchema.safeParse({
      type: "host.bot.snapshot",
      requestId: "req-engine-bad-summary",
      snapshot: {
        ...snapshot,
        bots: [{ ...snapshot.bots![0]!, engineKind: "unknown" }],
      },
    }).success).toBe(false);

    // Legacy rejected fields remain forbidden on HostBotSnapshotSchema
    expect(RelayToDeviceMessageSchema.safeParse({
      type: "host.bot.snapshot",
      requestId: "req-legacy-agent-kind",
      snapshot: { ...snapshot, agentKind: "claude" },
    }).success).toBe(false);
    expect(RelayToDeviceMessageSchema.safeParse({
      type: "host.bot.snapshot",
      requestId: "req-legacy-spawn-mode",
      snapshot: { ...snapshot, spawnMode: "headless" },
    }).success).toBe(false);
  });

  it("validates async decision cards on snapshot and host.bot.decision.respond requests (BOT-DECISION-01)", () => {
    const decision = {
      decisionId: "dec-1",
      title: "是否同步修改 Android",
      prompt: "我先修 iOS 端，你顺手定一下要不要一起改 Android 端",
      options: [
        { id: "both", label: "双端一起改", description: "保持双端行为一致", recommended: true, tone: "primary" as const },
        { id: "ios_only", label: "先只改 iOS" },
      ],
      selectionMode: "single" as const,
      allowCustomInput: true,
      defaultHint: "默认先修 iOS 端",
      relatedItemId: "item-42",
      replaceKey: "platform-scope",
      createdAt: 1000,
      updatedAt: 1000,
      expiresAt: 2000,
    };

    const snap: HostBotSnapshot = {
      revision: 9,
      enabled: true,
      name: "Orbis Bot",
      availableAgents: ["codex"],
      homeDir: "/Users/test/.orbis/bot/home",
      worktreeRoot: null,
      sessionId: "orbis-bot",
      runtimeId: ORBIS_BOT_RUNTIME_ID,
      status: "running",
      soul: "Rule",
      memory: "",
      runningCount: 1,
      needsYouCount: 0,
      items: [],
      asyncDecisions: [decision],
      bots: [
        {
          id: "default",
          name: "Orbis Bot",
          enabled: true,
          status: "running",
          runtimeId: ORBIS_BOT_RUNTIME_ID,
          runningCount: 1,
          needsYouCount: 0,
          asyncDecisionCount: 1,
          updatedAt: 1000,
        },
      ],
    };

    expect(RelayToDeviceMessageSchema.safeParse({
      type: "host.bot.snapshot",
      requestId: "req-dec-snap",
      snapshot: snap,
    }).success).toBe(true);

    // Valid responses: single-select, multi-select with note, custom text, dismiss
    expect(DeviceE2ePayloadSchema.safeParse({
      type: "host.bot.decision.respond",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-d1",
      botId: "default",
      decisionId: "dec-1",
      action: "select",
      optionIds: ["both"],
    }).success).toBe(true);

    expect(DeviceE2ePayloadSchema.safeParse({
      type: "host.bot.decision.respond",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-d2",
      decisionId: "dec-1",
      action: "select",
      optionIds: ["both", "ios_only"],
      note: "先跑单测",
    }).success).toBe(true);

    expect(DeviceE2ePayloadSchema.safeParse({
      type: "host.bot.decision.respond",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-d3",
      decisionId: "dec-1",
      action: "custom",
      note: "顺便也检查下桌面端",
    }).success).toBe(true);

    expect(DeviceE2ePayloadSchema.safeParse({
      type: "host.bot.decision.respond",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-d4",
      decisionId: "dec-1",
      action: "dismiss",
    }).success).toBe(true);

    // Invalid responses rejected strictly
    for (const invalid of [
      { action: "select" },
      { action: "select", optionIds: [] },
      { action: "custom" },
      { action: "custom", note: "   " },
      { action: "custom", note: "ok", optionIds: ["both"] },
      { action: "dismiss", optionIds: ["both"] },
      { action: "select", optionIds: ["both"], extra: true },
    ]) {
      expect(DeviceE2ePayloadSchema.safeParse({
        type: "host.bot.decision.respond",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-bad",
        decisionId: "dec-1",
        ...invalid,
      }).success).toBe(false);
    }
  });

  it("validates Bot schedules on snapshot and host.bot.control schedule actions (ADR-0116 BOT-SCHED-06)", () => {
    expect(HOST_FEATURE_BOT_SCHEDULES).toBe("host.bot.schedules.v1");

    const schedule: BotSchedule = {
      id: "sched-morning",
      name: "晨间单测巡检",
      enabled: true,
      triggerKind: "recurring",
      expression: "0 9 * * 1-5",
      onceAt: null,
      timezone: "America/Los_Angeles",
      preset: "weekdays",
      hour: 9,
      minute: 0,
      actionKind: "foreman",
      prompt: "检查 main 分支单测与脏工作树",
      precheckCommand: "git status --porcelain | grep -q .",
      precheckTimeoutSeconds: 60,
      missedRunGraceMinutes: 120,
      nextRunAt: 1800000000000,
      lastRunAt: 1799913600000,
      lastRunStatus: "skipped_precheck",
      consecutiveFailures: 0,
      recentRuns: [
        {
          runId: "run-1",
          trigger: "scheduled",
          status: "skipped_precheck",
          scheduledFor: 1799913600000,
          startedAt: 1799913601000,
          finishedAt: 1799913601200,
          exitCode: 1,
        },
      ],
      createdAt: 1799000000000,
      updatedAt: 1799913601200,
    };

    const snap: HostBotSnapshot = {
      revision: 12,
      enabled: true,
      name: "Orbis Bot",
      availableAgents: ["codex"],
      homeDir: "/Users/test/.orbis/bot/home",
      worktreeRoot: null,
      sessionId: "orbis-bot",
      runtimeId: ORBIS_BOT_RUNTIME_ID,
      status: "idle",
      soul: "Rule",
      memory: "",
      runningCount: 0,
      needsYouCount: 0,
      items: [],
      schedules: [schedule],
    };

    expect(RelayToDeviceMessageSchema.safeParse({
      type: "host.bot.snapshot",
      requestId: "req-sched-snap",
      snapshot: snap,
    }).success).toBe(true);

    expect(DeviceE2ePayloadSchema.safeParse({
      type: "host.bot.control",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-s-upsert",
      botId: "default",
      action: "upsert_schedule",
      schedule: {
        name: "晨间单测巡检",
        triggerKind: "recurring",
        preset: "weekdays",
        hour: 9,
        minute: 0,
        timezone: "America/Los_Angeles",
        actionKind: "foreman",
        prompt: "检查 main 分支单测",
      },
    }).success).toBe(true);

    expect(DeviceE2ePayloadSchema.safeParse({
      type: "host.bot.control",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-s-toggle",
      botId: "default",
      action: "toggle_schedule",
      scheduleId: "sched-morning",
      enabled: false,
    }).success).toBe(true);

    expect(DeviceE2ePayloadSchema.safeParse({
      type: "host.bot.control",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-s-run",
      action: "run_schedule_now",
      scheduleId: "sched-morning",
    }).success).toBe(true);

    expect(DeviceE2ePayloadSchema.safeParse({
      type: "host.bot.control",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-s-del",
      action: "delete_schedule",
      scheduleId: "sched-morning",
    }).success).toBe(true);

    // Reject missing or leaked schedule parameters across actions
    for (const invalid of [
      { action: "upsert_schedule" },
      { action: "upsert_schedule", scheduleId: "sched-morning", schedule: { name: "A", triggerKind: "once", actionKind: "foreman" } },
      { action: "toggle_schedule", scheduleId: "sched-morning" },
      { action: "toggle_schedule", enabled: true },
      { action: "delete_schedule" },
      { action: "delete_schedule", scheduleId: "sched-morning", enabled: false },
      { action: "run_schedule_now" },
      { action: "stop_worker", scheduleId: "sched-morning" },
    ]) {
      expect(DeviceE2ePayloadSchema.safeParse({
        type: "host.bot.control",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-s-bad",
        ...invalid,
      }).success).toBe(false);
    }
  });
});
