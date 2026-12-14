import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_OPEN_ASYNC_DECISIONS,
  formatDecisionDeliveryPayload,
  normalizePersistedAsyncDecisions,
  proposeAsyncDecision,
  respondAsyncDecision,
  toWireAsyncDecisions,
  withdrawAsyncDecision,
  type PersistedBotAsyncDecision,
} from "./bot-async-decisions.js";
import { isOrbisBotMcpToolName } from "./bot-engine.js";
import { BotManager } from "./bot-manager.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orbis-bot-async-decisions-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("bot-async-decisions pure state transitions (BOT-DECISION-01)", () => {
  it("creates, replaces by replaceKey, enforces open cap, and withdraws cards", () => {
    let list: PersistedBotAsyncDecision[] = [];
    const first = proposeAsyncDecision(
      list,
      {
        title: "是否同步修改 Android",
        prompt: "先修 iOS 端，顺手确认是否同步改 Android",
        options: [
          { id: "both", label: "双端一起改", recommended: true, tone: "primary" },
          { id: "ios_only", label: "先只改 iOS" },
        ],
        replaceKey: "scope",
        defaultHint: "默认先修 iOS",
      },
      1000,
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.updated).toBe(false);
    list = first.decisions;
    const originalId = first.decision.decisionId;

    const replaced = proposeAsyncDecision(
      list,
      {
        title: "是否同步修改 Android 与桌面端",
        options: [
          { id: "all", label: "三端一起改", recommended: true },
          { id: "ios_only", label: "先只改 iOS" },
        ],
        replaceKey: "scope",
      },
      2000,
    );
    expect(replaced.ok).toBe(true);
    if (!replaced.ok) return;
    expect(replaced.updated).toBe(true);
    expect(replaced.decision.decisionId).toBe(originalId);
    expect(replaced.decision.createdAt).toBe(1000);
    expect(replaced.decision.updatedAt).toBe(2000);
    list = replaced.decisions;

    for (let i = 2; i <= MAX_OPEN_ASYNC_DECISIONS; i++) {
      const added = proposeAsyncDecision(
        list,
        { title: `决策 ${i}`, options: [{ label: "选项 A" }] },
        2000 + i,
      );
      expect(added.ok).toBe(true);
      if (added.ok) list = added.decisions;
    }

    const overflow = proposeAsyncDecision(
      list,
      { title: "超限决策", options: [{ label: "选项 A" }] },
      3000,
    );
    expect(overflow.ok).toBe(false);
    if (!overflow.ok) {
      expect(overflow.openDecisionIds?.length).toBe(MAX_OPEN_ASYNC_DECISIONS);
    }

    const withdrawn = withdrawAsyncDecision(list, { replaceKey: "scope", reason: "用户已在聊天里说明" }, 3500);
    expect(withdrawn.withdrawn?.decisionId).toBe(originalId);
    expect(withdrawn.withdrawn?.status).toBe("withdrawn");
    expect(toWireAsyncDecisions(withdrawn.decisions, 3500).length).toBe(MAX_OPEN_ASYNC_DECISIONS - 1);
  });

  it("handles single-select, multi-select, custom reply, dismiss, expiry, and idempotency", () => {
    let list: PersistedBotAsyncDecision[] = [];
    const single = proposeAsyncDecision(
      list,
      {
        title: "方案选择",
        options: [
          { id: "a", label: "方案 A" },
          { id: "b", label: "方案 B" },
        ],
        selectionMode: "single",
        ttlMinutes: 10,
      },
      10_000,
    );
    expect(single.ok).toBe(true);
    if (!single.ok) return;
    list = single.decisions;

    const badMulti = respondAsyncDecision(
      list,
      { decisionId: single.decision.decisionId, action: "select", optionIds: ["a", "b"] },
      11_000,
    );
    expect(badMulti.status).toBe("error");

    const okSingle = respondAsyncDecision(
      list,
      { decisionId: single.decision.decisionId, action: "select", optionIds: ["b"] },
      12_000,
    );
    expect(okSingle.status).toBe("applied");
    if (okSingle.status !== "applied") return;
    expect(okSingle.shouldDeliver).toBe(true);
    expect(okSingle.decision.response?.optionLabels).toEqual(["方案 B"]);
    list = okSingle.decisions;

    const dup = respondAsyncDecision(
      list,
      { decisionId: single.decision.decisionId, action: "select", optionIds: ["a"] },
      12_500,
    );
    expect(dup.status).toBe("already_resolved");

    const multi = proposeAsyncDecision(
      list,
      {
        title: "顺带加餐项",
        options: [
          { id: "test", label: "补单测" },
          { id: "doc", label: "更新文档" },
        ],
        selectionMode: "multi",
      },
      13_000,
    );
    expect(multi.ok).toBe(true);
    if (!multi.ok) return;
    list = multi.decisions;

    const okMulti = respondAsyncDecision(
      list,
      { decisionId: multi.decision.decisionId, action: "select", optionIds: ["test", "doc"], note: "先跑核心用例" },
      14_000,
    );
    expect(okMulti.status).toBe("applied");
    if (okMulti.status !== "applied") return;
    list = okMulti.decisions;

    const batch = formatDecisionDeliveryPayload([okSingle.decision, okMulti.decision]);
    expect(batch.displayText).toContain("已选择「方案选择」：方案 B");
    expect(batch.displayText).toContain("已选择「顺带加餐项」：补单测、更新文档（先跑核心用例）");
    expect(batch.promptText).toContain("批量答复了 2 张异步决策卡片");

    const dismissable = proposeAsyncDecision(
      list,
      { title: "可选清理", options: [{ id: "clean", label: "清理" }], ttlMinutes: 5 },
      15_000,
    );
    expect(dismissable.ok).toBe(true);
    if (!dismissable.ok) return;
    list = dismissable.decisions;
    const dismissed = respondAsyncDecision(
      list,
      { decisionId: dismissable.decision.decisionId, action: "dismiss" },
      16_000,
    );
    expect(dismissed.status).toBe("applied");
    if (dismissed.status === "applied") {
      expect(dismissed.shouldDeliver).toBe(false);
    }

    const expirable = proposeAsyncDecision(
      list,
      { title: "短期建议", options: [{ id: "go", label: "执行" }], ttlMinutes: 1 },
      20_000,
    );
    expect(expirable.ok).toBe(true);
    if (!expirable.ok) return;
    const expiredRes = respondAsyncDecision(
      expirable.decisions,
      { decisionId: expirable.decision.decisionId, action: "select", optionIds: ["go"] },
      20_000 + 61_000,
    );
    expect(expiredRes.status).toBe("already_resolved");

    const restored = normalizePersistedAsyncDecisions([null, { title: "missing id" }, okSingle.decision], 25_000);
    expect(restored.changed).toBe(true);
    expect(restored.decisions.length).toBe(1);
  });
});

describe("BotManager async decision end-to-end orchestration", () => {
  it("recognizes async decision tools in MCP auto-approval allowlist for all external engines", () => {
    expect(isOrbisBotMcpToolName("mcp__orbis_bot__propose_decision")).toBe(true);
    expect(isOrbisBotMcpToolName("mcp__orbis-bot__withdraw_decision")).toBe(true);
    expect(isOrbisBotMcpToolName("orbis_bot_list_decisions")).toBe(true);
  });

  it("proposes non-blocking cards, wakes idle Bot on selection, coalesces busy selections on turn end, and clears on reset", async () => {
    const stateDir = await makeTempDir();
    const submitted: Array<{ prompt: string; displayText?: string; directOwner?: boolean }> = [];
    let simulatedForemanStatus: "idle" | "running" = "idle";
    const snapshots: Array<{ openCount: number }> = [];

    const manager = new BotManager(stateDir);
    manager.subscribe((snap) => {
      snapshots.push({ openCount: snap.asyncDecisions?.length ?? 0 });
    });
    manager.attachHost({
      availableAgents: () => ["codex"],
      listSessions: async () => [],
      activateSession: async () => {
        throw new Error("not used");
      },
      sendPrompt: async () => false,
      runtimeStatus: () => "offline",
      foremanRuntimeStatus: () => simulatedForemanStatus,
      submitForemanPrompt: async (_botId, promptText, options) => {
        submitted.push({
          prompt: promptText,
          ...(options?.displayText ? { displayText: options.displayText } : {}),
          ...(options?.directOwner !== undefined ? { directOwner: options.directOwner } : {}),
        });
        return true;
      },
    });

    try {
      const proposeTool = manager.foremanTools.find((t) => t.name === "propose_decision")!;
      const listTool = manager.foremanTools.find((t) => t.name === "list_decisions")!;
      const withdrawTool = manager.foremanTools.find((t) => t.name === "withdraw_decision")!;
      expect(proposeTool).toBeDefined();
      expect(listTool).toBeDefined();
      expect(withdrawTool).toBeDefined();

      const p1 = await proposeTool.execute("tc-1", {
        title: "同步修改 Android 端",
        prompt: "我先修 iOS 端，你定一下是否同步改 Android",
        options: [
          { id: "both", label: "双端一起改", recommended: true },
          { id: "ios_only", label: "先只改 iOS" },
        ],
      });
      const dec1Id = (p1.details as { decisionId: string }).decisionId;
      expect(dec1Id).toMatch(/^dec-/);

      const snap1 = await manager.read();
      expect(snap1.asyncDecisions).toHaveLength(1);
      expect(snap1.asyncDecisions?.[0]?.title).toBe("同步修改 Android 端");

      const r1 = await manager.respondAsyncDecision({
        decisionId: dec1Id,
        action: "select",
        optionIds: ["both"],
      });
      expect(r1.status).toBe("applied");
      expect(r1.snapshot.asyncDecisions).toHaveLength(0);
      expect(submitted).toHaveLength(1);
      expect(submitted[0]?.displayText).toBe("已选择「同步修改 Android 端」：双端一起改");
      expect(submitted[0]?.directOwner).toBe(true);

      simulatedForemanStatus = "running";
      const p2 = await proposeTool.execute("tc-2", {
        title: "补测范围",
        options: [{ id: "unit", label: "只跑单测" }, { id: "e2e", label: "单测 + E2E" }],
      });
      const p3 = await proposeTool.execute("tc-3", {
        title: "合入策略",
        options: [{ id: "merge", label: "合回 main" }, { id: "branch", label: "保留分支" }],
      });
      const dec2Id = (p2.details as { decisionId: string }).decisionId;
      const dec3Id = (p3.details as { decisionId: string }).decisionId;

      const r2 = await manager.respondAsyncDecision({
        decisionId: dec2Id,
        action: "select",
        optionIds: ["e2e"],
      });
      expect(r2.status).toBe("applied");
      expect(r2.message).toContain("当前步骤后生效");
      expect(submitted).toHaveLength(1);

      const r3 = await manager.respondAsyncDecision({
        decisionId: dec3Id,
        action: "custom",
        note: "先留分支我审一下 Diff",
      });
      expect(r3.status).toBe("applied");
      expect(submitted).toHaveLength(1);

      const listed = await listTool.execute("tc-list", { includeSettled: true, acknowledge: false });
      const pendingAnswers = (listed.details as { pendingAnswers: Array<{ decisionId: string }> }).pendingAnswers;
      expect(pendingAnswers.map((a) => a.decisionId)).toEqual([dec2Id, dec3Id]);

      simulatedForemanStatus = "idle";
      await manager.drainPendingNotices({ cancelled: false });
      expect(submitted).toHaveLength(2);
      expect(submitted[1]?.displayText).toContain("已选择「补测范围」：单测 + E2E");
      expect(submitted[1]?.displayText).toContain("已回复「合入策略」：先留分支我审一下 Diff");

      await manager.drainPendingNotices({ cancelled: false });
      expect(submitted).toHaveLength(2);

      await proposeTool.execute("tc-4", {
        title: "重置前未决卡",
        options: [{ id: "ok", label: "好的" }],
      });
      expect((await manager.read()).asyncDecisions).toHaveLength(1);
      const resetRes = await manager.resetSession();
      expect(resetRes.snapshot.asyncDecisions).toHaveLength(0);
      expect(snapshots.some((s) => s.openCount > 0)).toBe(true);
    } finally {
      await manager.dispose();
    }
  });
});
