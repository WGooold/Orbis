import { describe, expect, it } from "vitest";
import {
  DeviceE2ePayloadSchema,
  HOST_FEATURE_BOT,
  PROTOCOL_VERSION,
  RelayToDeviceMessageSchema,
} from "./index.js";

describe("host-bot protocol (ADR-0102)", () => {
  it("exposes host.bot.v1 capability constant and parses device requests", () => {
    expect(HOST_FEATURE_BOT).toBe("host.bot.v1");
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
      spawnMode: "auto",
    }).success).toBe(true);
    expect(DeviceE2ePayloadSchema.safeParse({
      type: "host.bot.configure",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-3",
      expectedRevision: 1,
      agentKind: "claude",
      soul: "遵守 worktree 隔离",
    }).success).toBe(true);
    expect(DeviceE2ePayloadSchema.safeParse({
      type: "host.bot.read",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-4",
      extra: true,
    }).success).toBe(false);
  });

  it("parses snapshot and result updates in RelayToDeviceMessageSchema", () => {
    const snapshot = {
      revision: 2,
      enabled: true,
      name: "Orbis Bot",
      agentKind: "codex" as const,
      availableAgents: ["codex" as const, "claude" as const],
      spawnMode: "auto" as const,
      homeDir: "/Users/test/.orbis/bot/home",
      worktreeRoot: "/Volumes/WD1TB/Orbis/worktrees",
      sessionId: "codex:thread-1",
      runtimeId: "codex:rt-1",
      status: "needs_you" as const,
      soul: "Rule 1",
      memory: "2026-11-30: repo at /Volumes/WD1TB/Orbis/orbis",
      runningCount: 0,
      needsYouCount: 1,
      items: [{
        id: "item-1",
        title: "修复登录状态",
        repoPath: "/Volumes/WD1TB/Orbis/orbis",
        cwd: "/Volumes/WD1TB/Orbis/worktrees/fix-login",
        branch: "fix-login",
        agentKind: "codex" as const,
        sessionId: "codex:worker-1",
        runtimeId: "codex:wrt-1",
        status: "needs_you" as const,
        summary: null,
        pendingPrompt: "是否清理旧缓存目录",
        createdAt: 100,
        updatedAt: 200,
      }],
    };
    expect(RelayToDeviceMessageSchema.safeParse({
      type: "host.bot.snapshot",
      requestId: "req-1",
      snapshot,
    }).success).toBe(true);
    expect(RelayToDeviceMessageSchema.safeParse({
      type: "host.bot.result",
      requestId: "req-2",
      status: "applied",
      activated: { agentKind: "codex", sessionId: "codex:thread-1", runtimeId: "codex:rt-1" },
      snapshot,
    }).success).toBe(true);
  });
});
