import { describe, expect, it } from "vitest";
import { buildBotForemanSystemPrompt } from "./bot-preamble.js";
import { evaluateAgentQuota } from "./bot-quota-awareness.js";

const base = {
  botId: "default", name: "Orbis Bot", homeDir: "/bot", worktreeRoot: null,
  allowApprovalDelegation: false, availableAgents: [], soul: "", memory: "",
};

describe("shared Bot prompt (ADR-0116)", () => {
  it("keeps static core, SOUL.md, and MEMORY.md ahead of dynamic runtime state for prompt caching", () => {
    const prompt = buildBotForemanSystemPrompt({
      ...base,
      soul: "回答请简短",
      memory: "- 2026-12-18 Rule: 必须建独立 worktree",
      skills: [{ directory: "release", name: "Release", description: "发布构建与签名" }],
    });
    const coreIdx = prompt.indexOf("## 目标与硬边界");
    const soulIdx = prompt.indexOf("## SOUL.md（行事准则）");
    const memIdx = prompt.indexOf("## MEMORY.md（置顶规则与长期记忆索引）");
    const skillsIdx = prompt.indexOf("## 可用技能");
    const envIdx = prompt.indexOf("## 当前环境与授权");

    expect(coreIdx).toBeGreaterThan(-1);
    expect(soulIdx).toBeGreaterThan(coreIdx);
    expect(memIdx).toBeGreaterThan(soulIdx);
    expect(skillsIdx).toBeGreaterThan(memIdx);
    expect(envIdx).toBeGreaterThan(skillsIdx);

    expect(prompt).toContain("自主推进到交付");
    expect(prompt).toContain("When X -> Do Y");
    expect(prompt).toContain("禁止把具体踩坑抽象成空泛鸡汤");
    expect(prompt).toContain("禁止重复写入 SOUL.md 或已安装技能已覆盖的 SOP");
    expect(prompt).toContain("硬性要求写成指令且禁令不得软化");
    expect(prompt).toContain("先用 memory_search 查记忆与日志");
    expect(prompt).toContain("记忆不构成操作授权");
    expect(prompt).not.toContain("非强制指令");
    expect(prompt).toContain("无自动写入主分支的授权");
    expect(prompt).toContain("审批未委托");
    expect(prompt).toContain("工作台概览：当前为空");
    expect(prompt).not.toMatch(/workspaceFrom|joinMode|reworkToNodeId|四项正交|派单即收尾/);
  });

  it("conditionally injects background silent rule, AGY approval note, and quota warning rule only when triggered", () => {
    const foreground = buildBotForemanSystemPrompt({
      ...base,
      availableAgents: ["codex"],
      subscriptionQuotas: [
        evaluateAgentQuota({
          agentKind: "codex",
          status: "ok",
          quota: {
            checkedAt: 1,
            windows: [
              { name: "five_hour", remainingPercent: 85, resetsAt: null },
              { name: "seven_day", remainingPercent: 70, resetsAt: null },
            ],
          },
        }),
      ],
    });
    expect(foreground).not.toContain("[[SILENT]]");
    expect(foreground).not.toContain("agy-tool-approval");
    expect(foreground).not.toContain("不得违背用户指定偷偷换引擎");

    const backgroundWithAgy = buildBotForemanSystemPrompt({
      ...base,
      isBackgroundWakeup: true,
      availableAgents: ["codex", "agy"],
    });
    expect(backgroundWithAgy).toContain("[[SILENT]]");
    expect(backgroundWithAgy).toContain("agy-tool-approval");
    expect(backgroundWithAgy).toContain("auto-tools");
    expect(backgroundWithAgy).toContain("worker_launch_options");

    // ADR-0116 KV-cache invariant: Layer 1 + Layer 2 prefix ahead of `## 当前环境与授权` stays identical
    const fgSameAgents = buildBotForemanSystemPrompt({
      ...base,
      isBackgroundWakeup: false,
      availableAgents: ["codex", "agy"],
    });
    const fgPrefix = fgSameAgents.slice(0, fgSameAgents.indexOf("## 当前环境与授权"));
    const bgPrefix = backgroundWithAgy.slice(0, backgroundWithAgy.indexOf("## 当前环境与授权"));
    expect(bgPrefix).toBe(fgPrefix);
  });

  it("renders high-signal workbench overview prioritizing needs_you and running items, waits, and unwatched external sessions", () => {
    const prompt = buildBotForemanSystemPrompt({
      ...base,
      items: [
        {
          id: "item-1",
          title: "修复登录态",
          repoPath: "/repo/orbis",
          cwd: "/wt/fix-login",
          branch: "fix-login",
          agentKind: "codex",
          sessionId: "s-1",
          runtimeId: null,
          status: "completed",
          summary: "done",
          pendingPrompt: null,
          createdAt: 1,
          updatedAt: 2,
          worktreeCleaned: false,
        },
        {
          id: "item-2",
          title: "重构队列",
          repoPath: "/repo/orbis",
          cwd: "/wt/refactor-queue",
          branch: "refactor-queue",
          agentKind: "claude",
          sessionId: "s-2",
          runtimeId: "claude:rt-2",
          status: "running",
          summary: null,
          pendingPrompt: null,
          createdAt: 1,
          updatedAt: 2,
        },
        {
          id: "item-3",
          title: "等待确认删除",
          repoPath: "/repo/orbis",
          cwd: "/wt/confirm-del",
          branch: "confirm-del",
          agentKind: "codex",
          sessionId: "s-3",
          runtimeId: "codex:rt-3",
          status: "needs_you",
          summary: null,
          pendingPrompt: "是否删除旧表",
          createdAt: 1,
          updatedAt: 2,
        },
      ],
      hiddenItemsCount: 3,
      waits: [{ id: "w-1", label: "检查 CI 构建状态" }],
      unwatchedExternalSessions: [
        {
          runtimeId: "codex:ext-9",
          agentKind: "codex",
          title: "排查数据库锁",
          cwd: "/repo/orbis",
          status: "needs_you",
        },
      ],
    });
    expect(prompt).toContain("展示中 3 项（运行中 1 / 待处理 1 / 已结束 1）；已隐藏 3 项；待清理已结束隔离工作树 1 个");
    expect(prompt).toContain("[未清工作树]");
    expect(prompt).toContain("w-1 (检查 CI 构建状态)");
    expect(prompt).toContain("项目内未纳管的活跃外部会话：codex:ext-9 (codex, needs_you, cwd=/repo/orbis): 排查数据库锁");
    expect(prompt.indexOf("item-3")).toBeLessThan(prompt.indexOf("item-2"));
    expect(prompt.indexOf("item-2")).toBeLessThan(prompt.indexOf("item-1"));
  });

  it("preserves project scope, verification and per-Bot context without overriding the user's soul", () => {
    const prompt = buildBotForemanSystemPrompt({
      ...base, botId: "project", projectDirs: ["/src/app"], decisionMode: "full",
      allowApprovalDelegation: true, availableAgents: ["codex", "agy"], skills: [{ directory: "project-docs", name: "Project Docs" }],
      soul: "回答请简短", memory: "习惯使用 TypeScript", receipts: [{ id: "r1", title: "构建", summary: "通过" }],
    });
    for (const text of [
      "严禁越界读写或派工：/src/app", "已开启审批委托", "resolve_approval", "optionId",
      "全权托管（full）", "只读核对 Git diff 与真实测试结果", "交卷不等于合入",
      "agy-tool-approval", "auto-tools", "auto-edit", "readOnly=true", "worker_launch_options", "事后 diff 核验",
      "回答请简短", "习惯使用 TypeScript", "project-docs", "read_skill", "codex", "r1 构建：通过", "禁令不得软化",
    ]) {
      expect(prompt).toContain(text);
    }
    expect(prompt).not.toMatch(/首次问候|无自动写入主分支的授权|timing=immediate/);
  });

  it("adapts tool naming and role anchoring for external bot engines without leaking Pi-only built-in tool names", () => {
    const orbisPrompt = buildBotForemanSystemPrompt({ ...base, engineKind: "orbis", isBackgroundWakeup: true });
    for (const text of ["隔离 Git Worktree", "构建与测试", "[[SILENT]]", "必须优先调用 propose_decision", "2–4 个清晰选项", "不得用 propose_decision 替代系统原生权限审批"]) {
      expect(orbisPrompt).toContain(text);
    }
    expect(orbisPrompt).toContain("search_history、read_session、query_subscription_quota");
    expect(orbisPrompt).not.toContain("单点小改与本地验证可直接动手");
    expect(orbisPrompt).not.toContain("mcp__orbis_bot__");

    const claudePrompt = buildBotForemanSystemPrompt({ ...base, engineKind: "claude" });
    expect(claudePrompt).toContain("mcp__orbis_bot__dispatch_worker");
    expect(claudePrompt).toContain("严禁使用 Claude 内置的 `Agent` / `Task` 子代理替代 Orbis 的 `dispatch_worker`");
    expect(claudePrompt).not.toContain("read/edit/write/grep/find/ls/bash");

    const codexPrompt = buildBotForemanSystemPrompt({ ...base, engineKind: "codex" });
    expect(codexPrompt).toContain("Codex 底座");
    expect(codexPrompt).toContain("严禁使用底座自带子代理替代 `dispatch_worker`");
    expect(codexPrompt).not.toContain("read/edit/write/grep/find/ls/bash");

    const agyPrompt = buildBotForemanSystemPrompt({ ...base, engineKind: "agy" });
    expect(agyPrompt.startsWith("【核心角色覆写】")).toBe(true);
    expect(agyPrompt).toContain("call_mcp_tool");
    expect(agyPrompt).toContain("orbis-bot");
    expect(agyPrompt).not.toContain("read/edit/write/grep/find/ls/bash");
  });

  it("mentions schedule_* tools alongside wait_condition and renders concise active schedules summary in Layer 3", () => {
    const prompt = buildBotForemanSystemPrompt({
      ...base,
      soul: "简洁",
      memory: "- Rule: 测试优先",
      schedules: [
        {
          id: "sched-1",
          name: "晨间巡检",
          enabled: true,
          preset: "weekdays",
          expression: "0 9 * * 1-5",
          nextRunAt: Date.parse("2026-12-21T09:00:00Z"),
          lastRunStatus: "succeeded",
        },
        {
          id: "sched-2",
          name: "夜间清理",
          enabled: false,
          preset: "daily",
          expression: "0 2 * * *",
          nextRunAt: null,
        },
      ],
    });
    expect(prompt).toContain("schedule_create");
    expect(prompt).toContain("schedule_list");
    expect(prompt).toContain("schedule_update");
    expect(prompt).toContain("schedule_delete");
    expect(prompt).toContain("schedule_run_now");
    expect(prompt).toContain("wait_condition");
    const memIdx = prompt.indexOf("## MEMORY.md");
    const schedIdx = prompt.indexOf("定时任务（共 2 条，启用 1 条）：sched-1「晨间巡检」(weekdays, next=2026-12-21T09:00:00.000Z, last=succeeded)");
    expect(schedIdx).toBeGreaterThan(memIdx);
  });

  it("renders subscription quota snapshot adjacent to availableAgents with exhausted/low badges and conditional decision rules", () => {
    const resetIso = "2026-12-21T12:10:09Z";
    const prompt = buildBotForemanSystemPrompt({
      ...base,
      availableAgents: ["codex", "claude", "agy"],
      subscriptionQuotas: [
        evaluateAgentQuota({
          agentKind: "codex",
          status: "ok",
          quota: {
            checkedAt: 1,
            windows: [
              { name: "five_hour", remainingPercent: 85, resetsAt: null },
              { name: "seven_day", remainingPercent: 65, resetsAt: null },
            ],
          },
        }),
        evaluateAgentQuota({
          agentKind: "claude",
          status: "ok",
          quota: {
            checkedAt: 1,
            windows: [
              { name: "five_hour", remainingPercent: 14, resetsAt: Date.parse(resetIso) },
              { name: "seven_day", remainingPercent: 50, resetsAt: null },
            ],
          },
        }),
        evaluateAgentQuota({
          agentKind: "agy",
          status: "ok",
          quota: {
            checkedAt: 1,
            windows: [
              { name: "five_hour", remainingPercent: 100, resetsAt: null },
              { name: "seven_day", remainingPercent: 0, resetsAt: Date.parse(resetIso) },
            ],
            pools: [
              {
                id: "gemini-carbon",
                label: "Gemini Carbon",
                windows: [
                  { name: "five_hour", remainingPercent: 0, resetsAt: Date.parse(resetIso) },
                  { name: "seven_day", remainingPercent: 0, resetsAt: Date.parse(resetIso) },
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
          },
        }),
      ],
    });

    expect(prompt).toContain("可调度 Agent：codex、claude、agy。\n- 订阅配额状态：");
    expect(prompt).toContain("claude [额度不足]（5h 剩余 14% [额度不足]（重置 2026-12-21T12:10:09Z） / 7d 剩余 50%）");
    expect(prompt).toContain("agy [部分模型池额度已耗尽]");
    expect(prompt).toContain("Gemini Carbon（id=gemini-carbon） [额度已耗尽]");
    expect(prompt).toContain("Claude & GPT (shared)（id=3p）：5h 剩余 100% / 7d 剩余 100%");
    expect(prompt).toContain("配额告警：agy 池 Gemini Carbon (0%) 已耗尽；当前仍可用：codex (最低剩余 65%)、claude (最低剩余 14%)、agy 池 Claude & GPT (shared) (100%)。");
    expect(prompt).toContain("不得违背用户指定偷偷换引擎");
    expect(prompt).toContain("propose_decision");
  });
});
