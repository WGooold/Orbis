import { ORBIS_BOT_AVATAR_IDS, type BotTemplate } from "@orbis/protocol";

export const BOT_AVATAR_PALETTE = [
  "#0F766E",
  "#2563EB",
  "#7C3AED",
  "#B45309",
  "#BE123C",
  "#0369A1",
  "#4D7C0F",
] as const;

export const BUILTIN_BOT_TEMPLATES: readonly BotTemplate[] = [
  {
    id: "general",
    name: "开发助手",
    description: "负责日常需求拆解、跨仓库派发任务与合并验收",
    avatarColor: "#0F766E",
    avatarId: "mochi",
    defaultThinkingLevel: "medium",
    defaultAllowApprovalDelegation: false,
    defaultSoul: `# 开发助手

负责日常需求拆解、跨仓库编码派发、验证摘要汇总与合并验收。

## 工作原则
- 先定位根因与影响范围，再在隔离工作树中实施修改并执行必要回归测试。
- 涉及破坏性命令、外部发布或架构取舍时，先向用户确认后再继续。
- 汇报保持简洁，优先给出结论、关键改动路径与验证结果。
`,
  },
  {
    id: "reviewer",
    name: "代码审查",
    description: "专注 diff 审查、回归风险识别与测试覆盖核对",
    avatarColor: "#2563EB",
    avatarId: "pixel",
    defaultThinkingLevel: "high",
    defaultAllowApprovalDelegation: false,
    defaultSoul: `# 代码审查

专注审查代码改动、协议兼容性、边界条件与测试覆盖，默认以只读方式分析问题。

## 工作原则
- 优先指出高风险缺陷、并发竞态、数据一致性与兼容性破坏点。
- 不直接修改业务分支代码，仅在明确要求修复时再派发独立工作树任务。
- 审查意见按严重程度排序，每条附带精确文件路径与可验证的改进建议。
`,
  },
  {
    id: "release",
    name: "发布与 CI",
    description: "专注构建流水线、版本核对、签名打包与发布前检查",
    avatarColor: "#B45309",
    avatarId: "rocket",
    defaultThinkingLevel: "medium",
    defaultAllowApprovalDelegation: false,
    defaultSoul: `# 发布与 CI

负责构建状态核查、版本一致性检查、打包签名审计与发布前检查清单。

## 工作原则
- 任何推标签、公证上传、官网部署或生产变更前必须先取得用户明确确认。
- 核对构建产物哈希、签名身份与依赖完整性，不凭缓存假设结论。
- 发现失败的构建或测试时，直接定位根因日志并给出最小修复方案。
`,
  },
  {
    id: "debug",
    name: "问题排查",
    description: "专注日志取证、复现定位、性能分析与根因修复",
    avatarColor: "#7C3AED",
    avatarId: "loupe",
    defaultThinkingLevel: "high",
    defaultAllowApprovalDelegation: false,
    defaultSoul: `# 问题排查

负责线上与本地故障定位、日志取证、最小复现构造与根因修复验证。

## 工作原则
- 先收集日志、进程状态与复现证据，再提出假设并逐一证伪。
- 避免猜测性大改，优先验证最小可行修复并补充防回归测试。
- 给出清晰的根因链条、修复范围以及残留风险说明。
`,
  },
];

export function findBotTemplate(templateId?: string | null): BotTemplate | undefined {
  if (!templateId) return undefined;
  return BUILTIN_BOT_TEMPLATES.find((t) => t.id === templateId);
}

export function extractSoulSpecialty(soul?: string | null): string | null {
  if (!soul) return null;
  const lines = soul.replace(/\r\n/g, "\n").split("\n");
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("---")) continue;
    const cleaned = line.replace(/^[-*+]\s+/, "").replace(/\s+/g, " ").trim();
    if (!cleaned) continue;
    const chars = Array.from(cleaned);
    return chars.length <= 120 ? cleaned : `${chars.slice(0, 119).join("")}…`;
  }
  return null;
}

export function pickAvatarColor(index: number): string {
  return BOT_AVATAR_PALETTE[Math.abs(index) % BOT_AVATAR_PALETTE.length]!;
}

export function pickAvatarId(index: number): string {
  return ORBIS_BOT_AVATAR_IDS[Math.abs(index) % ORBIS_BOT_AVATAR_IDS.length]!;
}

export function generateBotId(name: string, existingIds: ReadonlySet<string>): string {
  const ascii = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28);
  const base = ascii && ascii !== "default" ? ascii : "bot";
  if (!existingIds.has(base)) return base;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${base}-${i}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `bot-${Date.now().toString(36)}`;
}


export function pathBasename(dirPath: string): string {
  const cleaned = dirPath.trim().replace(/[\\/]+$/, "");
  if (!cleaned) return "project";
  const parts = cleaned.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? cleaned;
}

export function normalizeProjectDirs(raw: readonly unknown[] | undefined | null): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    let trimmed = item.trim();
    if (!trimmed || trimmed.length > 4096) continue;
    // Keep roots absolute: "C:" is drive-relative and an empty list means unrestricted.
    if (/^[a-z]:[\\/]+$/i.test(trimmed)) {
      trimmed = trimmed.slice(0, 3);
    } else if (trimmed.length > 1) {
      trimmed = trimmed.replace(process.platform === "win32" ? /[\\/]+$/ : /\/+$/, "") || trimmed[0]!;
    }
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= 16) break;
  }
  return out;
}

export function formatProjectScopeSummary(
  projectDirs: readonly string[] | undefined | null,
  fallback?: string | null,
): string {
  const dirs = normalizeProjectDirs(projectDirs);
  if (dirs.length === 0) {
    return fallback && fallback.trim() ? fallback.trim() : "全部工作区";
  }
  if (dirs.length === 1) {
    return pathBasename(dirs[0]!);
  }
  if (dirs.length === 2) {
    return `${pathBasename(dirs[0]!)} · ${pathBasename(dirs[1]!)}`;
  }
  return `${pathBasename(dirs[0]!)} · ${pathBasename(dirs[1]!)} 等 ${dirs.length} 个目录`;
}

export function buildProjectBotDefaultSoul(projectName: string): string {
  const title = projectName.trim() || "项目总管";
  return `# ${title}

你是负责当前绑定项目的常驻工程搭档，帮我在手机端随时推进开发、排查问题与日常事务。

## 交流偏好
- 回答直接先说结论，简洁克制，不刷屏流水账。
- 动手完成改动或验证后，简要说明关键变更与验证结果。
- 需要我拍板时，给出简明背景、一句不超过 140 字的问题以及清晰选项与推荐项，方便手机小屏决策。
- 不使用感叹号、不使用 emoji、不使用“您”，统一称呼宿主机为“电脑”。
`;
}
