import type { RuntimeMetadata, RuntimeSlashCommand } from "@orbis/protocol";

type Obj = Record<string, unknown>;
const object = (value: unknown): Obj => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Obj : {};

export const DSH_AGENT_PRESET_SETTING = "agent-preset";

export type DshAgentPresetView = {
  id: string;
  order?: number;
  isDefault: boolean;
  name?: string;
  description?: string;
  broken?: string;
};

/**
 * Shipped built-in presets omit `name` / `description` on the wire so clients can localize them.
 * Custom user-authored or plugin presets (and user overrides that declare `name`) carry their own
 * display fields directly on `agentPresets/list` (`@deepseek-ai/dsh-agent-preset-registry/display`).
 */
const BUILTIN_AGENT_PRESETS: Record<string, { label: string; description: string }> = {
  standard: {
    label: "标准模式",
    description: "处理代码、文件和资料，适合大多数任务。Agent 会按需使用检索、编辑和终端等工具。",
  },
  chat: {
    label: "聊天模式",
    description: "接近 DeepSeek 网页端的对话体验：按需联网搜索、阅读链接后作答。不读写文件，也不运行命令。",
  },
  ptc: {
    label: "PTC 模式",
    description: "包含标准模式的所有能力，更适合批量调用工具，并对结果进行筛选、整理、去重、统计或汇总的任务。",
  },
  minimal: {
    label: "极简模式",
    description: "Agent 使用终端和图片读取工具，并支持上下文压缩，适合测试和对比其基础表现。",
  },
  cordis: {
    label: "创造模式",
    description: "用对话定制 DSH：让 Agent 编写插件，添加新功能或界面；也能组合工具和提示词，创建自己的模式。",
  },
};

function resolvePresetCopy(preset: Pick<DshAgentPresetView, "id" | "name" | "description">): { label: string; description?: string } {
  const builtIn = preset.name === undefined ? BUILTIN_AGENT_PRESETS[preset.id] : undefined;
  if (builtIn) {
    const description = preset.description ?? builtIn.description;
    return { label: builtIn.label, ...(description ? { description } : {}) };
  }
  const label = preset.name && preset.name.trim().length > 0 ? preset.name.trim() : preset.id;
  const description = preset.description && preset.description.trim().length > 0 ? preset.description.trim() : undefined;
  return { label, ...(description ? { description } : {}) };
}

export function parseDshAgentPresets(value: unknown): DshAgentPresetView[] {
  const rawPresets = object(value).presets;
  if (!Array.isArray(rawPresets)) return [];
  const seen = new Set<string>();
  return rawPresets.flatMap(raw => {
    const item = object(raw);
    if (typeof item.id !== "string") return [];
    const id = item.id.trim();
    if (!id || id.length > 256 || /[\r\n\0]/.test(id) || seen.has(id)) return [];
    seen.add(id);
    const name = typeof item.name === "string" && item.name.trim().length > 0 ? item.name.trim() : undefined;
    const description = typeof item.description === "string" && item.description.trim().length > 0 ? item.description.trim() : undefined;
    const broken = typeof item.broken === "string" && item.broken.trim().length > 0 ? item.broken.trim() : undefined;
    const order = typeof item.order === "number" && Number.isFinite(item.order) ? item.order : undefined;
    return [{
      id,
      isDefault: item.isDefault === true,
      ...(order === undefined ? {} : { order }),
      ...(name === undefined ? {} : { name }),
      ...(description === undefined ? {} : { description }),
      ...(broken === undefined ? {} : { broken }),
    }];
  });
}

export function dshAgentPresetOptions(presets: readonly DshAgentPresetView[]): NonNullable<RuntimeSlashCommand["argument"]>["options"] {
  return presets
    .filter(preset => preset.broken === undefined)
    .map(preset => {
      const copy = resolvePresetCopy(preset);
      return { value: preset.id, label: copy.label, ...(copy.description ? { description: copy.description } : {}) };
    });
}

export function dshDefaultAgentPreset(presets: readonly DshAgentPresetView[]): string | undefined {
  const healthy = presets.filter(preset => preset.broken === undefined);
  return (healthy.find(preset => preset.isDefault) ?? healthy[0])?.id;
}

export function dshAgentPresetDisplay(
  presets: readonly DshAgentPresetView[],
  id: string | null | undefined,
): { label: string; description?: string; broken?: string } | undefined {
  if (typeof id !== "string" || !id.trim()) return undefined;
  const trimmed = id.trim();
  const matched = presets.find(preset => preset.id === trimmed);
  if (matched) {
    const copy = resolvePresetCopy(matched);
    return { ...copy, ...(matched.broken ? { broken: matched.broken } : {}) };
  }
  const copy = resolvePresetCopy({ id: trimmed });
  return copy;
}

export function dshPermissionOptions(value: unknown): NonNullable<RuntimeSlashCommand["argument"]>["options"] {
  const options = object(value).options;
  return Array.isArray(options) ? options.flatMap(raw => {
    const item = object(raw);
    if (typeof item.value !== "string" || !/^[\w-]+$/.test(item.value) || item.value === "custom") return [];
    const labels: Record<string, string> = { "workspace-write": "工作区可写", "danger-full-access": "完全访问", "read-only": "只读", auto: "自动审查" };
    const descriptions: Record<string, string> = {
      "workspace-write": "工作区内可修改；越界操作仍需单次批准。",
      "danger-full-access": "内置预设允许访问工作区外文件，审批为「不申请审批」，仍受电脑账户权限限制。",
      auto: "由 DSH 自动审查操作，审查仍可能拒绝。",
    };
    return [{ value: item.value, label: labels[item.value] ?? String(item.name ?? item.value),
      ...(descriptions[item.value] || typeof item.description === "string" ? { description: descriptions[item.value] ?? String(item.description) } : {}) }];
  }) : [];
}

export function dshPermissions(profile: string | undefined, sandbox?: string, approvalPolicy?: string): RuntimeMetadata["permissions"] {
  if (!profile && !sandbox && !approvalPolicy) return undefined;
  return { sandbox: sandbox ?? "unknown", approvalPolicy: approvalPolicy ?? "unknown", ...(profile ? { profile } : {}), reviewer: profile === "auto" ? "auto_review" : "user" };
}
