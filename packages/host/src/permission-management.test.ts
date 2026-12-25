import { describe, expect, it } from "vitest";
import { PermissionManagementSchema } from "@orbis/protocol";
import { CODEX_PERMISSION_COMMANDS, codexPermissions } from "./codex-permissions.js";
import {
  DSH_AGENT_PRESET_SETTING,
  dshAgentPresetDisplay,
  dshAgentPresetOptions,
  dshDefaultAgentPreset,
  dshPermissionOptions,
  dshPermissions,
  parseDshAgentPresets,
} from "./dsh-permissions.js";
import { codexPermissionManagement, dshPermissionManagement } from "./permission-management.js";

const nativeOptions = dshPermissionOptions({ options: [
  { value: "workspace-write", name: "Workspace" },
  { value: "danger-full-access", name: "Full" },
  { value: "auto", name: "Auto" },
] }) ?? [];

describe("Codex permission management projection", () => {
  it("projects native facts and the existing command catalogue into opaque settings", () => {
    const raw = codexPermissions({ sandboxPolicy: { type: "workspaceWrite", networkAccess: false,
      writableRoots: ["D:/shared"], readOnlyAccess: { readableRoots: ["D:/read"] } },
    approvalPolicy: "on-request", approvalsReviewer: "auto_review" });
    const result = codexPermissionManagement(raw);
    expect(result.tone).toBe("restricted");
    expect(result.summary).toBe("工作区可写，按需询问");
    expect(result.settings.map(setting => [setting.id, setting.currentValue])).toEqual([
      ["sandbox", "workspaceWrite"], ["network", "restricted"], ["approvals", "on-request"], ["approval-reviewer", "auto_review"],
    ]);
    for (const command of CODEX_PERMISSION_COMMANDS) {
      expect(result.settings.find(setting => setting.id === command.name)?.options).toEqual(command.argument?.options);
    }
    expect(result.details).toContain("D:/shared");
    expect(result.details).toContain("D:/read");
    expect(result.details).toContain("自动审查");
    expect(result.details).toContain("持久权限设置");
    expect(result.details).toContain("once");
    expect(PermissionManagementSchema.parse(result)).toEqual(result);
  });

  it("keeps missing and future native values unknown without selecting a guessed option", () => {
    const missing = codexPermissionManagement(undefined);
    expect(missing.tone).toBe("unknown");
    expect(missing.settings.every(setting => setting.currentValue === undefined)).toBe(true);
    expect(missing.details).toContain("网络：未知");
    const future = codexPermissionManagement({ sandbox: "future-sandbox", approvalPolicy: "future-approval", reviewer: "future-reviewer", profile: "full" });
    expect(future.tone).toBe("unknown");
    expect(future.details).toContain("future-sandbox");
    expect(future.details).toContain("future-approval");
    expect(future.details).toContain("future-reviewer");
    expect(future.settings.every(setting => setting.currentValue === undefined)).toBe(true);
  });

  // SC73: active turns allow later configuration; an update or recovery still blocks conflicting writes.
  it("disables network in full access and blocks settings during configuration updates or recovery", () => {
    const raw = codexPermissions({ sandboxPolicy: { type: "dangerFullAccess" }, approvalPolicy: "never" });
    const result = codexPermissionManagement(raw);
    expect(result.tone).toBe("full");
    expect(result.settings.find(setting => setting.id === "network")).toMatchObject({ currentValue: "enabled", disabledReason: expect.stringContaining("无法单独限制网络") });
    expect(result.settings.find(setting => setting.id === "sandbox")?.disabledReason).toBeUndefined();
    expect(result.details).toContain("这不代表自动批准所有操作");
    expect(codexPermissionManagement(raw, true).settings.every(setting => setting.disabledReason === "会话配置正在更新或恢复，请稍后重试。")).toBe(true);
  });

  it("preserves reported problems with an actionable problem tone", () => {
    const result = codexPermissionManagement({ sandbox: "workspaceWrite", approvalPolicy: "untrusted", networkAccess: true, problem: "Windows 沙箱初始化失败" });
    expect(result.tone).toBe("problem");
    expect(result.details).toContain("Windows 沙箱初始化失败");
  });
});

describe("DSH permission management projection", () => {
  it("uses the native preset catalogue and never infers scope or network from a preset", () => {
    const result = dshPermissionManagement(dshPermissions("danger-full-access"), nativeOptions)!;
    expect(result.tone).toBe("unknown");
    expect(result.settings).toEqual([{ id: "permission-preset", label: "会话权限预设", currentValue: "danger-full-access", options: nativeOptions }]);
    // The preset changes approvals too, but its name is not proof of the current policy.
    expect(nativeOptions.find(option => option.value === "danger-full-access")?.description).toContain("不申请审批");
    expect(result.details).toContain("文件范围：未知");
    expect(result.details).toContain("网络：未知");
    expect(result.details).toContain("审批：未知");
    expect(PermissionManagementSchema.parse(result)).toEqual(result);
    expect(dshPermissionManagement(undefined, [])).toBeUndefined();
  });

  it("describes custom configuration from facts and retains an unknown profile", () => {
    const custom = dshPermissionManagement({ sandbox: "workspace-write", approvalPolicy: "ask", profile: "custom", networkAccess: false }, nativeOptions)!;
    expect(custom.summary).toBe("自定义，工作区可写，需要时询问");
    expect(custom.tone).toBe("restricted");
    expect(custom.settings[0]?.currentValue).toBe("custom");
    expect(custom.settings[0]?.options.some(option => option.value === "custom")).toBe(false);
    expect(custom.details).toContain("网络：受限");
    const future = dshPermissionManagement({ sandbox: "read-only", approvalPolicy: "ask", profile: "future-native-preset" }, nativeOptions)!;
    expect(future.tone).toBe("restricted");
    expect(future.settings[0]?.currentValue).toBe("future-native-preset");
    expect(future.details).toContain("未知（future-native-preset）");
    expect(dshPermissionManagement(undefined, nativeOptions)?.settings[0]?.currentValue).toBeUndefined();
  });

  it.each([
    ["ask", "受限操作会请求审批"],
    ["never", "受限操作会直接失败"],
    ["auto", "审查仍可能拒绝"],
  ])("explains %s approval semantics separately from once and durable session settings", (approvalPolicy, text) => {
    const result = dshPermissionManagement({ sandbox: "workspace-write", approvalPolicy, profile: "custom" }, nativeOptions)!;
    expect(result.details).toContain(text);
    expect(result.details).toContain("once");
    expect(result.details).toContain("持久权限设置");
    expect(result.details).toContain("网络：未知");
  });

  // SC73: a native problem remains visible while concurrent configuration writes are blocked.
  it("keeps unknown approval policies unknown and reports configuration recovery and problems", () => {
    const unknown = dshPermissionManagement({ sandbox: "danger-full-access", approvalPolicy: "future-policy" }, nativeOptions)!;
    expect(unknown.tone).toBe("unknown");
    expect(unknown.details).toContain("future-policy");
    const busy = dshPermissionManagement({ sandbox: "danger-full-access", approvalPolicy: "never", profile: "danger-full-access", problem: "原生权限配置失败" }, nativeOptions, true)!;
    expect(busy.tone).toBe("problem");
    expect(busy.details).toContain("原生权限配置失败");
    expect(busy.settings.every(setting => setting.disabledReason === "会话配置正在更新或恢复，请稍后重试。")).toBe(true);
  });

  it("resolves built-in and user-developed DSH agent presets while filtering broken entries", () => {
    const presets = parseDshAgentPresets({
      presets: [
        { id: "standard", order: 1, isDefault: false },
        { id: "chat", order: 2, isDefault: false },
        { id: "ptc", order: 3, isDefault: false },
        { id: "data", order: 4, isDefault: true, name: "数据模式", description: "连接数据库，用自然语言完成数据探索、SQL编写与业务分析。" },
        { id: "minimal", order: 5, isDefault: false },
        { id: "cordis", order: 6, isDefault: false },
        { id: "desktop-control", order: 7, isDefault: false, name: "电脑操控", description: "Windows 桌面操控子智能体" },
        { id: "broken-custom", order: 8, isDefault: false, name: "异常模式", broken: "Plugin failed to start" },
      ],
    });
    const options = dshAgentPresetOptions(presets)!;
    expect(options.map(option => [option.value, option.label])).toEqual([
      ["standard", "标准模式"],
      ["chat", "聊天模式"],
      ["ptc", "PTC 模式"],
      ["data", "数据模式"],
      ["minimal", "极简模式"],
      ["cordis", "创造模式"],
      ["desktop-control", "电脑操控"],
    ]);
    expect(options.find(option => option.value === "standard")?.description).toContain("检索、编辑和终端");
    expect(options.find(option => option.value === "desktop-control")?.description).toBe("Windows 桌面操控子智能体");
    expect(dshDefaultAgentPreset(presets)).toBe("data");

    // User override on a built-in id that supplies `name` uses the user's display fields verbatim.
    const overridden = parseDshAgentPresets({ presets: [{ id: "standard", isDefault: true, name: "自定义标准" }] });
    expect(dshAgentPresetOptions(overridden)).toEqual([{ value: "standard", label: "自定义标准" }]);

    // Recorded session using an uninstalled or broken custom preset still displays cleanly.
    expect(dshAgentPresetDisplay(presets, "broken-custom")).toMatchObject({ label: "异常模式", broken: "Plugin failed to start" });
    expect(dshAgentPresetDisplay(presets, "uninstalled-preset")).toEqual({ label: "uninstalled-preset" });

    const editable = dshPermissionManagement(
      { sandbox: "workspace-write", approvalPolicy: "ask", profile: "workspace-write" },
      nativeOptions,
      false,
      { options, currentValue: "desktop-control", currentLabel: "电脑操控", selectable: true, running: false },
    )!;
    expect(editable.summary).toBe("电脑操控 · 工作区可写，工作区可写，需要时询问");
    expect(editable.details).toContain("会话模式：电脑操控。");
    expect(editable.settings.map(setting => [setting.id, setting.currentValue, setting.disabledReason])).toEqual([
      [DSH_AGENT_PRESET_SETTING, "desktop-control", undefined],
      ["permission-preset", "workspace-write", undefined],
    ]);
    expect(PermissionManagementSchema.parse(editable)).toEqual(editable);

    const locked = dshPermissionManagement(
      { sandbox: "workspace-write", approvalPolicy: "ask", profile: "workspace-write" },
      nativeOptions,
      false,
      { options, currentValue: "uninstalled-preset", currentLabel: "旧自定义模式", selectable: false, running: false },
    )!;
    const lockedSetting = locked.settings.find(setting => setting.id === DSH_AGENT_PRESET_SETTING)!;
    expect(lockedSetting.currentValue).toBe("uninstalled-preset");
    expect(lockedSetting.disabledReason).toContain("会话模式已固定");
    expect(lockedSetting.options.some(option => option.value === "uninstalled-preset")).toBe(true);
    // Permission preset remains editable even after agentPreset locks on turn 1.
    expect(locked.settings.find(setting => setting.id === "permission-preset")?.disabledReason).toBeUndefined();
  });
});
