import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addNodeToCollabGroup,
  applyNodeOutcome,
  attachCollabReviewer,
  buildNodeContextPrompt,
  cancelCollabGroup,
  createCollabGroup,
  findReadyNodes,
  overrideReviewApproval,
  retryCollabNode,
  selectRaceWinner,
  setCollabNodeAgent,
  skipCollabNode,
  startCollabGroup,
} from "./bot-collab.js";
import { BotManager } from "./bot-manager.js";
import { BotModelResolver } from "./bot-model-resolver.js";
import { createBotForemanTools, type BotForemanToolCallbacks } from "./bot-tools.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("ADR-0107 & ADR-0110 orthogonal multi-agent collaboration engine (bot-collab)", () => {
  it("computes deterministic DAG layers, projects queued nodes immediately, and unlocks fan-in integrator on joinMode=all", () => {
    const rec = createCollabGroup({
      groupId: "cg-dag-1",
      title: "双端工作台与协议协同改造",
      mode: "dag",
      repoPath: "/tmp/orbis",
      initialContract: "三端遵守 ADR-0051 陶瓷新拟态规范，协议层先冻结字段",
      nodes: [
        { nodeId: "proto", title: "协议扩展", role: "implementer", agentKind: "codex", prompt: "扩展 host-bot.ts" },
        { nodeId: "ios", title: "iOS 视图", role: "implementer", agentKind: "claude", prompt: "实现 SwiftUI 画布", dependsOn: ["proto"] },
        { nodeId: "android", title: "Android 视图", role: "implementer", agentKind: "pi", prompt: "实现 Compose 画布", dependsOn: ["proto"] },
        {
          nodeId: "integrate",
          title: "汇聚集成验证",
          role: "integrator",
          agentKind: "codex",
          prompt: "合入全部子分支并跑回归",
          dependsOn: ["ios", "android"],
          joinMode: "all",
        },
      ],
      now: 1000,
    });

    const layers = Object.fromEntries(rec.group.nodes.map((n) => [n.nodeId, n.layer]));
    expect(layers).toEqual({ proto: 0, ios: 1, android: 1, integrate: 2 });
    expect(rec.group.nodes.every((n) => n.status === "queued")).toBe(true);
    expect(rec.group.sharedArtifacts).toHaveLength(1);
    expect(findReadyNodes(rec.group).map((n) => n.nodeId)).toEqual(["proto"]);

    // Complete proto -> unlocks ios & android in parallel
    rec.group.nodes[0]!.status = "running";
    const t1 = applyNodeOutcome(rec, "proto", { status: "completed", summary: "协议已冻结", files: ["packages/protocol/src/host-bot.ts"], now: 1100 });
    expect(t1.readyNodeIds.sort()).toEqual(["android", "ios"]);

    // Complete ios only -> android already running, integrator still blocked (joinMode=all)
    rec.group.nodes[1]!.status = "running";
    rec.group.nodes[1]!.branch = "bot/dag-ios";
    rec.group.nodes[2]!.status = "running";
    rec.group.nodes[2]!.branch = "bot/dag-and";
    const t2 = applyNodeOutcome(rec, "ios", { status: "completed", summary: "iOS 单测全绿", diffAdditions: 162, diffDeletions: 18, now: 1200 });
    expect(t2.readyNodeIds).toEqual([]);

    // Complete android -> unlocks integrator
    const t3 = applyNodeOutcome(rec, "android", { status: "completed", summary: "Android 单测全绿", now: 1300 });
    expect(t3.readyNodeIds).toEqual(["integrate"]);

    const integratorPrompt = buildNodeContextPrompt(rec, rec.group.nodes[3]!);
    expect(integratorPrompt).toContain("bot/dag-ios");
    expect(integratorPrompt).toContain("bot/dag-and");
    expect(integratorPrompt).toContain("共享交接包");

    // Dynamic node attachment recalculates layer cleanly
    const extra = addNodeToCollabGroup(rec, {
      nodeId: "smoke",
      title: "桌面端冒烟校验",
      role: "reviewer",
      agentKind: "claude",
      prompt: "核对桌面端 QML 渲染",
      dependsOn: ["integrate"],
    }, 1350);
    expect(extra.layer).toBe(3);

    // Complete integrator & smoke -> group completes
    rec.group.nodes[3]!.status = "running";
    const t4 = applyNodeOutcome(rec, "integrate", { status: "completed", summary: "合入通过", now: 1400 });
    expect(t4.readyNodeIds).toEqual(["smoke"]);
    rec.group.nodes[4]!.status = "running";
    const t5 = applyNodeOutcome(rec, "smoke", { status: "completed", summary: "桌面端通过", now: 1500 });
    expect(t5.groupCompleted).toBe(true);
    expect(rec.group.status).toBe("completed");
  });

  it("rejects dependency cycles in DAG graphs and supports failure cascade + retry/skip", () => {
    expect(() =>
      createCollabGroup({
        groupId: "cg-cycle",
        title: "非法环图",
        mode: "dag",
        repoPath: "/tmp/orbis",
        nodes: [
          { nodeId: "a", title: "A", role: "implementer", agentKind: "codex", prompt: "A", dependsOn: ["b"] },
          { nodeId: "b", title: "B", role: "implementer", agentKind: "claude", prompt: "B", dependsOn: ["a"] },
        ],
      }),
    ).toThrow(/cycle/i);

    const rec = createCollabGroup({
      groupId: "cg-fail",
      title: "熔断与重试",
      mode: "dag",
      repoPath: "/tmp/orbis",
      nodes: [
        { nodeId: "a", title: "A", role: "implementer", agentKind: "codex", prompt: "A" },
        { nodeId: "b", title: "B", role: "integrator", agentKind: "claude", prompt: "B", dependsOn: ["a"], joinMode: "all" },
      ],
    });
    rec.group.nodes[0]!.status = "running";
    const failRes = applyNodeOutcome(rec, "a", { status: "failed", summary: "单测失败" });
    expect(failRes.groupFailed).toBe(true);
    expect(rec.group.nodes[1]!.status).toBe("skipped");

    // Retry node A re-opens B
    retryCollabNode(rec, "a");
    expect(rec.group.nodes[0]!.status).toBe("queued");
    expect(rec.group.nodes[0]!.round).toBe(2);
    expect(rec.group.nodes[1]!.status).toBe("queued");

    // Or skip node A directly to unlock B
    const unlocked = skipCollabNode(rec, "a");
    expect(unlocked).toEqual(["b"]);
  });

  it.each(["workspaceFrom", "reworkTarget"])("normalizes blank %s but still requires a real ancestor on create and append", (field) => {
    const node = { title: "节点", role: "implementer", agentKind: "codex", prompt: "实现" } as const;
    const input = { groupId: "cg-refs", title: "引用", repoPath: "/tmp/orbis", draft: true };
    const ref = (id: string) =>
      field === "workspaceFrom" ? { workspaceFrom: id } : { reworkTarget: { nodeId: id, maxRounds: 5 } };
    const root = { ...node, nodeId: "root", ...ref("  ") };
    const peer = { ...node, nodeId: "peer", dependsOn: ["root"] };
    const check = { ...node, nodeId: "check", dependsOn: ["root"] };
    const tail = { ...node, nodeId: "tail", dependsOn: ["check"] };
    const rec = createCollabGroup({ ...input, nodes: [root, peer] });
    expect(rec.group.nodes[0]).not.toHaveProperty(field);
    for (const id of ["check", "peer", "missing", "tail", "null"]) {
      const invalid = { ...check, ...ref(` ${id} `) };
      const message = `${field} '${id}' on node 'check' must reference an upstream ancestor`;
      expect(() => createCollabGroup({ ...input, nodes: [root, peer, invalid, tail] })).toThrow(message);
      expect(() => addNodeToCollabGroup(rec, invalid)).toThrow(message);
    }
    expect(rec.group.nodes).toHaveLength(2);
    expect(addNodeToCollabGroup(rec, { ...check, ...ref("") })).not.toHaveProperty(field);
    expect(addNodeToCollabGroup(rec, { ...tail, ...ref(" root ") })).toHaveProperty(field);
  });

  it("runs bounded review_loop rework on request_changes and escalates to needs_you at maxRounds", () => {
    const rec = createCollabGroup({
      groupId: "cg-loop-1",
      title: "QUIC 重连防抖修复",
      mode: "review_loop",
      repoPath: "/tmp/orbis",
      maxRounds: 2,
      nodes: [
        { nodeId: "impl", title: "编码工人", role: "implementer", agentKind: "codex", prompt: "修复重连状态机" },
        { nodeId: "rev", title: "独立审查", role: "reviewer", agentKind: "claude", prompt: "只读审查竞态问题", dependsOn: ["impl"] },
      ],
      now: 2000,
    });

    expect(rec.group.edges.some((e) => e.kind === "review_feedback")).toBe(true);
    expect(rec.group.nodes[1]!.workspaceFrom).toBe("impl");
    expect(rec.group.nodes[1]!.reworkTarget).toEqual({ nodeId: "impl", maxRounds: 2 });

    // Round 1 implementer done -> reviewer ready
    rec.group.nodes[0]!.status = "running";
    const r1Impl = applyNodeOutcome(rec, "impl", { status: "completed", summary: "第 1 轮实现完成", now: 2100 });
    expect(r1Impl.readyNodeIds).toEqual(["rev"]);

    // Round 1 reviewer requests changes -> auto rework round 2
    rec.group.nodes[1]!.status = "running";
    const noVerdict = structuredClone(rec);
    const unconfirmed = applyNodeOutcome(noVerdict, "rev", { status: "completed", summary: "verdict=approve", now: 2199 });
    expect(unconfirmed.needsEscalation).toBe(true);
    expect(noVerdict.group.status).toBe("needs_you");
    expect(noVerdict.group.nodes[1]!.verdict).toBeNull();
    const r1Rev = applyNodeOutcome(rec, "rev", {
      status: "completed",
      verdict: "request_changes",
      feedback: "存在断网重入竞态，需加互斥保护",
      now: 2200,
    });
    expect(r1Rev.reworkNodeId).toBe("impl");
    expect(r1Rev.needsEscalation).toBe(false);
    expect(rec.group.currentRound).toBe(2);
    expect(rec.group.nodes[0]!.round).toBe(2);
    expect(rec.group.nodes[0]!.status).toBe("queued");

    // Round 2 implementer done -> reviewer ready
    rec.group.nodes[0]!.status = "running";
    applyNodeOutcome(rec, "impl", { status: "completed", summary: "已加锁", now: 2300 });

    // Round 2 reviewer still requests changes -> hits maxRounds=2 -> escalates to needs_you
    rec.group.nodes[1]!.status = "running";
    const r2Rev = applyNodeOutcome(rec, "rev", {
      status: "completed",
      verdict: "request_changes",
      feedback: "边界用例仍缺 1 项",
      now: 2400,
    });
    expect(r2Rev.needsEscalation).toBe(true);
    expect(rec.group.status).toBe("needs_you");
    expect(rec.group.nodes[1]!.status).toBe("needs_you");

    // User 0-Token override approves and completes group
    overrideReviewApproval(rec, 2500);
    expect(rec.group.status).toBe("completed");
    expect(rec.group.nodes[1]!.verdict).toBe("approve");
  });

  it("orchestrates parallel race contestants and cleanly selects a winner while skipping losers", () => {
    const rec = createCollabGroup({
      groupId: "cg-race-1",
      title: "阴影渲染卡顿攻坚",
      mode: "race",
      repoPath: "/tmp/orbis",
      nodes: [
        { nodeId: "r-codex", title: "方案甲 Codex", role: "contestant", agentKind: "codex", prompt: "优化重绘" },
        { nodeId: "r-claude", title: "方案乙 Claude", role: "contestant", agentKind: "claude", prompt: "优化重绘" },
      ],
      now: 3000,
    });

    expect(findReadyNodes(rec.group).map((n) => n.nodeId).sort()).toEqual(["r-claude", "r-codex"]);
    rec.group.nodes[0]!.status = "running";
    rec.group.nodes[1]!.status = "running";

    const first = applyNodeOutcome(rec, "r-codex", { status: "completed", summary: "离屏缓存降耗 68%", now: 3100 });
    expect(first.readyForWinnerSelection).toBe(false);

    const second = applyNodeOutcome(rec, "r-claude", { status: "completed", summary: "批量几何绘制", now: 3200 });
    expect(second.readyForWinnerSelection).toBe(true);
    expect(rec.group.status).toBe("needs_you");

    const picked = selectRaceWinner(rec, "r-codex", 3300);
    expect(picked.winner.nodeId).toBe("r-codex");
    expect(picked.cleanupNodes.map((n) => n.nodeId)).toEqual(["r-claude"]);
    expect(rec.group.winnerNodeId).toBe("r-codex");
    expect(rec.group.status).toBe("completed");

    // Cancel helper check
    const stopped = cancelCollabGroup(rec, 3400);
    expect(stopped).toEqual([]);
    expect(rec.group.status).toBe("cancelled");
  });

  it("composes hybrid free topology (mid-graph pick_one gate + downstream reworkTarget loop) and enforces 4-worker cap + draft preview", () => {
    // 1. Draft preview + concurrency cap of 4
    const draftRec = createCollabGroup({
      groupId: "cg-draft-hybrid",
      title: "自由拓扑比稿集成加审查",
      draft: true,
      repoPath: "/tmp/orbis",
      nodes: [
        { nodeId: "c1", title: "方案甲 Codex", role: "contestant", agentKind: "codex", prompt: "方案甲" },
        { nodeId: "c2", title: "方案乙 Claude", role: "contestant", agentKind: "claude", prompt: "方案乙" },
        { nodeId: "p1", title: "独立模块 1", role: "implementer", agentKind: "pi", prompt: "模块 1" },
        { nodeId: "p2", title: "独立模块 2", role: "implementer", agentKind: "codex", prompt: "模块 2" },
        { nodeId: "p3", title: "独立模块 3", role: "implementer", agentKind: "claude", prompt: "模块 3" },
        {
          nodeId: "integ",
          title: "选优后集成",
          role: "integrator",
          agentKind: "codex",
          prompt: "基于胜出方案完成集成",
          dependsOn: ["c1", "c2"],
          joinMode: "pick_one",
        },
      ],
      now: 4000,
    });

    expect(draftRec.group.mode).toBe("graph");
    expect(draftRec.group.status).toBe("draft");
    // Draft groups spawn 0 ready nodes until confirmed
    expect(findReadyNodes(draftRec.group)).toEqual([]);

    // 0-Token agent swap & attach reviewer while in draft
    setCollabNodeAgent(draftRec, "integ", "pi", 4050);
    expect(draftRec.group.nodes.find((n) => n.nodeId === "integ")?.agentKind).toBe("pi");

    const revNode = attachCollabReviewer(draftRec, "integ", "claude", 4060);
    expect(revNode.workspaceFrom).toBe("integ");
    expect(revNode.readOnly).toBe(true);
    expect(revNode.reworkTarget).toEqual({ nodeId: "integ", maxRounds: 3 });

    // Start draft -> maxConcurrent=4 caps initial launch to 4 out of 5 root nodes
    const initialReady = startCollabGroup(draftRec, 4100);
    expect(draftRec.group.status).toBe("running");
    expect(initialReady).toHaveLength(4);
    for (const id of initialReady) {
      draftRec.group.nodes.find((n) => n.nodeId === id)!.status = "running";
    }
    // 5th root node stays queued while 4 are running
    expect(findReadyNodes(draftRec.group)).toHaveLength(0);

    // Finish p1, p2, p3 so slot opens for remaining root
    applyNodeOutcome(draftRec, "p1", { status: "completed", now: 4150 });
    draftRec.group.nodes.find((n) => n.nodeId === "p3")!.status = "running";
    applyNodeOutcome(draftRec, "p2", { status: "completed", now: 4160 });
    applyNodeOutcome(draftRec, "p3", { status: "completed", now: 4170 });

    // Both contestants finish -> pauses at mid-graph pick_one gate!
    draftRec.group.nodes.find((n) => n.nodeId === "c1")!.branch = "bot/c1";
    draftRec.group.nodes.find((n) => n.nodeId === "c2")!.branch = "bot/c2";
    applyNodeOutcome(draftRec, "c1", { status: "completed", summary: "方案甲通过", now: 4200 });
    const afterC2 = applyNodeOutcome(draftRec, "c2", { status: "completed", summary: "方案乙更优", now: 4250 });
    expect(afterC2.readyForWinnerSelection).toBe(true);
    expect(draftRec.group.status).toBe("needs_you");

    // Pick c2 -> marks c1 skipped and immediately unlocks mid-graph `integ`!
    const picked = selectRaceWinner(draftRec, "c2", 4300);
    expect(picked.cleanupNodes.map((n) => n.nodeId)).toEqual(["c1"]);
    expect(picked.readyNodeIds).toEqual(["integ"]);
    expect(draftRec.group.status).toBe("running");

    // Prompt for integ contains ONLY winning branch bot/c2, not skipped bot/c1
    const integNode = draftRec.group.nodes.find((n) => n.nodeId === "integ")!;
    const integPrompt = buildNodeContextPrompt(draftRec, integNode);
    expect(integPrompt).toContain("bot/c2");
    expect(integPrompt).not.toContain("bot/c1");

    // integ completes -> attached rev runs -> requests changes -> reworks integ -> approves!
    integNode.status = "running";
    const afterInteg1 = applyNodeOutcome(draftRec, "integ", { status: "completed", summary: "初版集成", now: 4400 });
    expect(afterInteg1.readyNodeIds).toEqual([revNode.nodeId]);

    revNode.status = "running";
    const afterRev1 = applyNodeOutcome(draftRec, revNode.nodeId, {
      status: "completed",
      verdict: "request_changes",
      feedback: "漏了边界空值校验",
      now: 4500,
    });
    expect(afterRev1.reworkNodeId).toBe("integ");
    expect(afterRev1.readyNodeIds).toEqual(["integ"]);

    integNode.status = "running";
    applyNodeOutcome(draftRec, "integ", { status: "completed", summary: "已补齐空值校验", now: 4600 });
    revNode.status = "running";
    const afterRev2 = applyNodeOutcome(draftRec, revNode.nodeId, {
      status: "completed",
      verdict: "approve",
      summary: "审查通过",
      now: 4700,
    });
    expect(afterRev2.groupCompleted).toBe(true);
    expect(draftRec.group.status).toBe("completed");
  });

  it("integrates collabGroups, draft controls, and Stage-3 in-place single-task upgrades end-to-end in BotManager", async () => {
    const stateDir = await makeTempDir("orbis-bot-collab-mgr-");
    const offlineResolver = new BotModelResolver({
      botAuthPath: null,
      piAgentDir: path.join(stateDir, "isolated-pi"),
      claudeConfigDir: path.join(stateDir, "isolated-claude"),
    });
    const manager = new BotManager(stateDir, { modelResolver: offlineResolver });

    // 1. Orchestrate draft group & test 0-Token set_collab_node_agent + attach_collab_reviewer + start_collab_group
    const draftCreated = await manager.orchestrateCollaboration({
      groupId: "cg-mgr-draft",
      title: "多端拆解草案",
      draft: true,
      repoPath: stateDir,
      nodes: [
        { nodeId: "n1", title: "核心逻辑", role: "implementer", agentKind: "codex", prompt: "实现核心逻辑" },
      ],
    });
    expect(draftCreated.group.status).toBe("draft");
    expect(draftCreated.launchedNodeIds).toEqual([]);
    expect(draftCreated.snapshot.needsYouCount).toBe(1);

    const swapped = await manager.handleControl({
      action: "set_collab_node_agent",
      groupId: "cg-mgr-draft",
      nodeId: "n1",
      agentKind: "pi",
    });
    expect(swapped.status).toBe("applied");
    expect(swapped.snapshot.collabGroups![0]!.nodes[0]!.agentKind).toBe("pi");

    const attached = await manager.handleControl({
      action: "attach_collab_reviewer",
      groupId: "cg-mgr-draft",
      nodeId: "n1",
      agentKind: "claude",
    });
    expect(attached.status).toBe("applied");
    expect(attached.snapshot.collabGroups![0]!.nodes).toHaveLength(2);

    const unsafe = await manager.handleControl({ action: "start_collab_group", groupId: "cg-mgr-draft" });
    expect(unsafe.status).toBe("error");
    expect(unsafe.snapshot.collabGroups![0]!.status).toBe("draft");
    const switched = await manager.handleControl({ action: "set_collab_node_agent", groupId: "cg-mgr-draft",
      nodeId: attached.snapshot.collabGroups![0]!.nodes[1]!.nodeId, agentKind: "codex" });
    expect(switched.status).toBe("applied");
    const started = await manager.handleControl({
      action: "start_collab_group",
      groupId: "cg-mgr-draft",
    });
    expect(started.status).toBe("applied");
    expect(started.snapshot.collabGroups![0]!.status).toBe("running");
    expect(started.snapshot.collabGroups![0]!.nodes[0]!.status).toBe("running");

    // 2. Stage-3 in-place upgrade of a completed single task -> review_loop & compare
    let seq = 0;
    manager.attachHost({
      availableAgents: () => ["codex", "claude", "pi"],
      listSessions: async () => [],
      activateSession: async ({ target }) => {
        seq += 1;
        return {
          agentKind: target.agentKind,
          sessionId: `sess-${seq}`,
          runtimeId: `rt-${seq}`,
        };
      },
      sendPrompt: async () => true,
      runtimeStatus: () => "idle",
    });

    const ok = async () => ({ ok: true });
    const callbacks: BotForemanToolCallbacks = {
      listWorkspaces: ok,
      searchHistory: ok,
      setSessionsArchived: ok,
      readSession: ok,
      lookAround: ok,
      watchSession: ok,
      unwatchSession: ok,
      resumeSession: ok,
      dispatchWorker: ok,
      sendToWorker: ok,
      stopWorker: ok,
      cancelQueuedWorker: ok,
      orchestrateCollaboration: vi.fn(ok),
      addCollabNode: vi.fn(ok),
      selectRaceWinner: vi.fn(ok),
      cancelCollabGroup: vi.fn(ok),
      listApprovals: ok,
      resolveApproval: ok,
      waitCondition: ok,
      cancelWait: ok,
      memoryShow: ok,
      memorySearch: ok,
      memoryUpdate: ok,
      memoryForget: ok,
      memoryDemote: ok,
      memoryRetire: ok,
    };
    const tools = createBotForemanTools(callbacks);
    const names = tools.map((t) => t.name);
    expect(names).toContain("orchestrate_collaboration");
    expect(names).toContain("add_collab_node");
    expect(names).toContain("select_race_winner");
    expect(names).toContain("cancel_collab_group");
    expect(names).not.toContain("bash");

    // Seed a completed single worker item via observeRuntimeUpdate after dispatch
    const ledgerPath = path.join(stateDir, "orbis-bot.json");
    const rawLedger = JSON.parse(await fs.readFile(ledgerPath, "utf8"));
    rawLedger.items.push({
      id: "single-1",
      title: "修复首页闪烁",
      repoPath: stateDir,
      cwd: stateDir,
      branch: null,
      agentKind: "codex",
      sessionId: "sess-single-1",
      runtimeId: "rt-single-1",
      status: "completed",
      summary: "已修复重绘闪烁 +18/-4",
      pendingPrompt: null,
      createdAt: 5000,
      updatedAt: 5100,
    });
    await fs.writeFile(ledgerPath, JSON.stringify(rawLedger, null, 2));

    const managerReloaded = new BotManager(stateDir);
    let launchedRevCwd: string | null = null;
    managerReloaded.attachHost({
      availableAgents: () => ["codex", "claude"],
      listSessions: async () => [],
      activateSession: async ({ target }) => {
        if (target.type === "new") launchedRevCwd = target.cwd;
        return { agentKind: target.agentKind, sessionId: "sess-rev", runtimeId: "rt-rev" };
      },
      sendPrompt: async () => true,
      runtimeStatus: () => "running",
    });

    const upgraded = await managerReloaded.handleControl({
      action: "upgrade_item_review",
      itemId: "single-1",
    });
    expect(upgraded.status).toBe("applied");
    const upgradedGroup = upgraded.snapshot.collabGroups!.find((g) => g.title === "修复首页闪烁")!;
    expect(upgradedGroup).toBeDefined();
    expect(upgradedGroup.nodes[0]!.status).toBe("completed");
    expect(upgradedGroup.nodes[1]!.agentKind).toBe("codex");
    expect(upgradedGroup.nodes[1]!.status).toBe("running");
    expect(launchedRevCwd).toBe(stateDir);
    manager.dispose();
    managerReloaded.dispose();
  });

  it("ignores pre-turn startup idle heartbeats and prevents re-entrant git worktree races on start_collab_group", async () => {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);

    const rootDir = await makeTempDir("orbis-collab-race-");
    const stateDir = path.join(rootDir, "state");
    const repoDir = path.join(rootDir, "repo");
    await fs.mkdir(repoDir, { recursive: true });
    await execFileAsync("git", ["init", "-b", "main"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.email", "bot@orbis.local"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.name", "Orbis Bot"], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, "calc.mjs"), "export const v = 1;\n", "utf8");
    await execFileAsync("git", ["add", "-A"], { cwd: repoDir });
    await execFileAsync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "chore: init"], { cwd: repoDir });

    const manager = new BotManager(stateDir, {
      modelResolver: new BotModelResolver({
        botAuthPath: null,
        piAgentDir: path.join(rootDir, "isolated-pi"),
        claudeConfigDir: path.join(rootDir, "isolated-claude"),
      }),
    });
    await manager.configure({ enabled: true, worktreeRoot: path.join(rootDir, "worktrees") });

    let idle = false;
    const launchedRuntimes: Array<{ runtimeId: string; sessionId: string; cwd: string }> = [];
    let seq = 0;
    manager.attachHost({
      availableAgents: () => ["opencode", "pi"],
      listSessions: async () => [],
      activateSession: async ({ target }) => {
        seq += 1;
        const runtimeId = `opencode:ses_${seq}`;
        const sessionId = `ses_${seq}`;
        const cwd = target.type === "new" ? target.cwd : repoDir;
        launchedRuntimes.push({ runtimeId, sessionId, cwd });
        // Simulate OpenCode emitting an immediate pre-turn `status: "idle"` metadata event 1ms after session creation
        setTimeout(() => {
          void manager.observeRuntimeUpdate({
            runtimeId,
            sessionId,
            cwd,
            status: "idle",
          });
        }, 0);
        await new Promise((resolve) => setTimeout(resolve, 10));
        return { agentKind: target.agentKind, sessionId, runtimeId };
      },
      sendPrompt: async () => true,
      runtimeStatus: () => idle ? "idle" : "running",
    });

    await manager.orchestrateCollaboration({
      groupId: "cg-preturn-idle",
      title: "并行新增乘法与安全除法",
      mode: "graph",
      draft: true,
      repoPath: repoDir,
      initialContract: "分别实现 mul 与 safeDiv",
      nodes: [
        {
          nodeId: "mul",
          title: "新增乘法函数",
          role: "implementer",
          agentKind: "opencode",
          branch: "feat/mul",
          prompt: "add mul",
        },
        {
          nodeId: "div",
          title: "新增安全除法",
          role: "implementer",
          agentKind: "opencode",
          branch: "feat/div",
          prompt: "add safeDiv",
        },
      ],
    });

    const started = await manager.handleControl({
      action: "start_collab_group",
      groupId: "cg-preturn-idle",
    });
    expect(started.status).toBe("applied");
    await new Promise((resolve) => setTimeout(resolve, 30));

    // Neither worker should have prematurely completed on the startup idle heartbeat, nor double-launched
    expect(launchedRuntimes).toHaveLength(2);
    const snapRunning = await manager.read();
    const runningGroup = snapRunning.collabGroups![0]!;
    expect(runningGroup.status).toBe("running");
    expect(runningGroup.nodes.find((n) => n.nodeId === "mul")?.status).toBe("running");
    expect(runningGroup.nodes.find((n) => n.nodeId === "div")?.status).toBe("running");

    idle = true;
    // Once real turn completion arrives, nodes settle to completed cleanly
    for (const rt of launchedRuntimes) {
      await manager.observeRuntimeUpdate({
        runtimeId: rt.runtimeId,
        sessionId: rt.sessionId,
        status: "idle",
        turnCompleted: true,
        lastAssistantSummary: `已完成 ${path.basename(rt.cwd)}`,
      });
    }
    expect(manager.userNotices().map(n => [n.kind, n.subject])).toEqual([["result", "cg-preturn-idle"]]);
    const snapDone = await manager.read();
    const doneGroup = snapDone.collabGroups![0]!;
    expect(doneGroup.status).toBe("completed");
    expect(doneGroup.nodes.every((n) => n.status === "completed")).toBe(true);
    manager.dispose();
  });
});

it("keeps native choices private and distinct on appended review and writer rework", () => {
  const record = createCollabGroup({ groupId: "configured", title: "group", mode: "graph", repoPath: "/tmp/repo", nodes: [
    { nodeId: "a", title: "writer", agentKind: "agy", role: "implementer", prompt: "write", model: "Neon", thinking: "highest" },
  ] });
  addNodeToCollabGroup(record, { nodeId: "b", title: "review", role: "reviewer", agentKind: "codex", prompt: "review",
    model: "different", thinking: "medium", dependsOn: ["a"], workspaceFrom: "a", readOnly: true, reworkTarget: { nodeId: "a", maxRounds: 2 } });
  const restored = JSON.parse(JSON.stringify(record)) as typeof record;
  restored.group.nodes[0]!.status = "running";
  applyNodeOutcome(restored, "a", { status: "completed", summary: "done" });
  restored.group.nodes[1]!.status = "running";
  applyNodeOutcome(restored, "b", { status: "completed", verdict: "request_changes", summary: "fix" });
  expect(restored.group.nodes[0]?.round).toBe(2);
  expect(restored.nodeMeta.a?.configuration).toEqual({ model: "Neon", thinking: "highest" });
  expect(restored.nodeMeta.b?.configuration).toEqual({ model: "different", thinking: "medium" });
  expect(JSON.stringify(restored.group)).not.toContain("Neon");
});
