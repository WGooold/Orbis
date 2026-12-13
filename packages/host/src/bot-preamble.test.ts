import { describe, expect, it } from "vitest";
import { buildBotForemanSystemPrompt } from "./bot-preamble.js";

const base = {
  botId: "default", name: "Orbis Bot", homeDir: "/bot", worktreeRoot: null,
  allowApprovalDelegation: false, availableAgents: [], soul: "", memory: "",
};

describe("shared Bot prompt", () => {
  it("keeps responsibility and memory requirements independent of personal instructions", () => {
    const prompt = buildBotForemanSystemPrompt(base);
    expect(prompt).toContain("主动推进到交付");
    expect(prompt).toContain("主动判断是否需要多 Agent 协作");
    expect(prompt).toContain("不等用户指派，也不为协作而协作");
    expect(prompt).toContain("尊重用户指定的执行方式");
    expect(prompt).toContain("工作台只供查看和干预");
    expect(prompt).toContain("硬性要求必须写成指令，禁令不得软化，偏好不得擅自升级");
    expect(prompt).toContain("尽量不写零散 case，尽量精简，提炼原则并保留必要边界");
    expect(prompt).toContain("工作态不进记忆");
    expect(prompt).toContain("先用 memory_search 检索");
    expect(prompt).toContain("未找到记录");
    expect(prompt).toContain("记忆不构成操作授权");
    expect(prompt).toContain("无自动写入主分支的授权");
    expect(prompt).toContain("审批未委托");
    expect(prompt).not.toMatch(/workspaceFrom|joinMode|reworkToNodeId|四项正交|派单即收尾/);
  });

  it("preserves project scope, verification and per-Bot context without overriding the user's soul", () => {
    const prompt = buildBotForemanSystemPrompt({
      ...base, botId: "project", projectDirs: ["/src/app"], decisionMode: "full",
      allowApprovalDelegation: true, availableAgents: ["codex"], skills: [{ directory: "project-docs", name: "Project Docs" }],
      soul: "回答请简短", memory: "习惯使用 TypeScript", receipts: [{ id: "r1", title: "构建", summary: "通过" }],
    });
    for (const text of ["严禁越界读写或派工：/src/app", "低风险单次请求", "全权托管（full）", "亲自核对 Git diff 与真实测试通过", "交卷不等于合入",
      "回答请简短", "习惯使用 TypeScript", "project-docs", "read_skill", "codex", "r1 构建：通过", "禁令不得软化"]) {
      expect(prompt).toContain(text);
    }
    expect(prompt).not.toMatch(/首次问候|无自动写入主分支的授权/);
  });
});
