import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { InstalledSkillInfo } from "./skill-library.js";

export interface BotBuiltinSkillDefinition {
  readonly directory: string;
  readonly name: string;
  readonly description: string;
  readonly markdown: string;
  readonly extraFiles: Readonly<Record<string, string>>;
}

const SKILL_CREATOR_MARKDOWN = `---
name: skill-creator
description: 创建、编写或迭代当前 Bot 专属 Skill（包含精炼的 SKILL.md 与按需加载的 references/scripts/assets）。当用户希望沉淀工作流规范、定制某类固定作业模板或让当前 Bot 自己写一个新技能时调用。
metadata:
  builtin: true
  short-description: 为当前 Bot 设计并创建专属 Skill
---

# Skill Creator（Orbis Bot 官方内置）

为当前 Bot 设计高信噪比、边界清晰的专属 Skill，并通过受控工具 \`install_skill\` 直接落库到 \`~/.agents/skills/<directory>\` 且自动挂载给当前 Bot（其他 Bot 不受影响）。

## 核心设计原则

1. **只写改变决策的非显而易见信息**：假设模型已具备常规常识，剔除空泛套话，聚焦具体触发条件、领域不变量、核查清单、命令参数或输出契约。
2. **三层渐进式披露（Progressive Disclosure）**：
   - **发现层（Frontmatter \`name\` + \`description\`）**：常驻在当前 Bot 系统提示词中（除非设置 \`disable-model-invocation: true\` 仅允许 \`/skill:<name>\` 手动调用）。\`description\` 必须一句话写清「做什么 + 什么时候触发」。
   - **入口层（\`SKILL.md\` 正文）**：仅在命中技能并调用 \`read_skill\` 时加载，保留核心流程、硬性约束与分支路由，控制篇幅精炼。
   - **参考与资源层（\`references/*\`、\`scripts/*\`、\`assets/*\`）**：大段协议规范、多分支细则、示例模板或确定性辅助脚本拆入子文件，在 \`SKILL.md\` 中注明何时通过 \`read_skill({ skill, file })\` 按需读取，避免一次性塞满上下文。
3. **贴合 Orbis Bot 能力边界**：
   - Orbis Bot 既具备内置编码与命令工具（\`read\` / \`grep\` / \`find\` / \`ls\` / \`edit\` / \`write\` / \`bash\`），也具备工作台、历史、记忆与多 Agent 编排工具。
   - 若技能用于**直接执行、编排、审查、汇报或记忆治理**，直接在 \`SKILL.md\` 写明工具组合与输出规范；
   - 若技能需要派发外部编码 Worker 在隔离工作树执行，在 \`SKILL.md\` 中写明调用 \`dispatch_worker\` / \`send_to_worker\` 时应传递的关键约束或脚本路径（\`~/.agents/skills/<directory>/scripts/...\`）。

详细的目录解剖、Frontmatter 字段规范（含 \`disable-model-invocation: true\`）与标准模板请按需读取 \`references/skill-spec.md\`。

## 创建与更新步骤

1. **先查重避免冲突**：调用 \`list_skill_catalog\` 检查中央技能库是否已有同名或同职责技能；若已有可直接复用的技能，优先用 \`toggle_skill\` 启用，无需重复造轮子。
2. **规划目录与文件拆分**：选定单段小写连字符目录名（如 \`release-gate\`、\`api-compat-audit\`），编写带合法 YAML frontmatter（必须含非空 \`name\` 与 \`description\`）的 \`markdown\` 及必要的 \`extraFiles\`。
3. **落库并自检**：
   - 新建时调用 \`install_skill({ directory, markdown, extraFiles })\`；
   - 更新当前 Bot 独占的自建技能时传 \`overwrite: true\`（若某技能已被其他 Bot 或编码 Agent 共享启用，禁止覆盖，应改用新 \`directory\` 名称）；
   - 安装返回成功后，该技能已对当前 Bot 立即生效，无需任何桌面手动勾选或重启。
`;

const SKILL_CREATOR_SPEC_REF = `# Orbis Bot Skill 规范与标准模板

## 标准目录结构

\`\`\`text
<directory>/
├── SKILL.md                 # 必填：YAML frontmatter + 核心执行指南
├── references/              # 可选：按需读取的详细规范、Schema、对照表或长示例
│   └── detail.md
├── scripts/                 # 可选：供派发的编码 Worker 执行的确定性脚本
│   └── check.py
└── assets/                  # 可选：静态模板或样板资产
\`\`\`

## YAML Frontmatter 字段

\`\`\`yaml
---
name: my-domain-skill
description: 明确说明技能处理的任务与触发时机（必填，建议 20–200 字，具体且有区分度）。
disable-model-invocation: false # 可选：设为 true 时隐藏自动提示词注入，仅在用户输入 /skill:my-domain-skill 时触发
---
\`\`\`

- \`directory\` 与 \`name\` 建议使用 \`1–64\` 位小写字母、数字与单连字符（如 \`ios-testflight-check\`），不以点或连字符开头。
- 禁止在技能目录中混入 \`README.md\`、\`CHANGELOG.md\` 或任何真实密钥/Token。

## install_skill 调用示例

\`\`\`json
{
  "directory": "pr-compat-gate",
  "markdown": "---\\nname: pr-compat-gate\\ndescription: 涉及协议或持久化字段变更时的跨版本兼容核查清单。\\n---\\n\\n# PR 兼容核查\\n\\n1. 核对新增字段是否对旧版客户端可选或已在出站投影层裁剪。\\n2. 详细字段兼容矩阵见 \`references/matrix.md\`（调用 \`read_skill\` 读取）。\\n3. 派发编码 Worker 时要求补充新旧握手回归单测。",
  "extraFiles": [
    {
      "path": "references/matrix.md",
      "content": "# 跨版本兼容核对项\\n- strictObject 旧端不得收到未协商的新字段\\n- 回退旧版仍能读取已有台账"
    }
  ]
}
\`\`\`
`;

const SKILL_INSTALLER_MARKDOWN = `---
name: skill-installer
description: 为当前 Bot 查找、复用、从本机目录导入或从 GitHub 仓库拉取安装专属 Skill，以及开关当前 Bot 自身的已启用技能。当用户询问有哪些可装技能、要求安装某个现成/开源技能或停用某项技能时调用。
metadata:
  builtin: true
  short-description: 为当前 Bot 查找、导入、克隆安装或开关 Skill
---

# Skill Installer（Orbis Bot 官方内置）

在严格隔离多 Bot 作用域的前提下，为**当前 Bot**检索、挂载、导入或从 GitHub 浅克隆安装 Skill（所有开关与安装结果实时同步至桌面端「Skill 与 MCP」页面，绝不影响其他 Bot 或外部编码 Agent）。

## 标准安装与启停流程

1. **优先检索本机中央技能库（零重复下载）**：
   - 先调用 \`list_skill_catalog({ query })\` 检查 \`~/.agents/skills\` 是否已存在目标技能。
   - 若中央库已有该技能且 \`enabled: false\`，直接调用 \`toggle_skill({ skill: "<directory>", enabled: true })\` 即可在当前 Bot 秒级启用。
2. **从 GitHub / Git 仓库拉取安装**：
   - 当用户提供 GitHub 仓库、\`owner/repo\` 简写或 \`https://github.com/<owner>/<repo>/tree/<branch>/<subpath>\` 子目录链接时，调用 \`install_skill({ repoUrl, subpath, ref, directory })\`。
   - 若多技能仓库未指定 \`subpath\`，工具会返回仓库内检测到的全部可用技能子目录列表；根据用户意图选中对应 \`subpath\` 再次调用即可（常见开源技能仓路径约定可按需读取 \`references/repositories.md\`）。
3. **从本机现成目录收编导入**：
   - 当用户指定本机或管辖项目内的现成技能目录（含 \`SKILL.md\`）时，调用 \`install_skill({ sourceDir, directory })\` 安全校验符号链接并收编入库。
4. **停用当前 Bot 不再需要的技能**：
   - 调用 \`toggle_skill({ skill: "<directory>", enabled: false })\` 仅关闭当前 Bot 的挂载，不会删除中央库文件，也不会影响其他正在使用该技能的 Bot。

完成安装或开启后，简短告知用户该技能已在当前 Bot 生效（下一轮自动按需触发，或随时通过 \`/skill:<directory>\` 显式调用）。
`;

const SKILL_INSTALLER_REPOS_REF = `# 常见 GitHub 技能仓库与路径约定

调用 \`install_skill\` 从 GitHub 拉取技能时仅支持安全的 \`https://\` 地址或 \`owner/repo\` 简写：

1. **直接传 GitHub 子目录浏览链接（自动解析分支与 subpath）**：
   - \`repoUrl: "https://github.com/openai/skills/tree/main/skills/.curated/<skill-name>"\`
   - \`repoUrl: "https://github.com/anthropics/skills/tree/main/skills/<skill-name>"\`
   - \`repoUrl: "https://github.com/badlogic/pi-skills/tree/main/<skill-name>"\`
2. **传 \`owner/repo\` + \`subpath\`**：
   - OpenAI Curated Skills：\`repoUrl: "openai/skills"\`, \`subpath: "skills/.curated/<skill-name>"\`（实验技能位于 \`skills/.experimental/<skill-name>\`）
   - Anthropic Skills：\`repoUrl: "anthropics/skills"\`, \`subpath: "skills/<skill-name>"\`
   - Pi Skills：\`repoUrl: "badlogic/pi-skills"\`, \`subpath: "<skill-name>"\`
3. **探测多技能仓库内有哪些子技能**：
   - 对未知结构的多技能仓库，可先传 \`repoUrl: "<owner>/<repo>"\`（不传 \`subpath\`），\`install_skill\` 若在根目录未发现 \`SKILL.md\`，会自动扫描并返回该仓库内所有包含 \`SKILL.md\` 的候选 \`subpath\` 清单，随后可向用户展示或挑选匹配的 \`subpath\` 完成安装。
`;

export const BOT_BUILTIN_SKILLS: readonly BotBuiltinSkillDefinition[] = [
  {
    directory: "skill-creator",
    name: "skill-creator",
    description:
      "创建、编写或迭代当前 Bot 专属 Skill（包含精炼的 SKILL.md 与按需加载的 references/scripts/assets）。当用户希望沉淀工作流规范、定制某类固定作业模板或让当前 Bot 自己写一个新技能时调用。",
    markdown: SKILL_CREATOR_MARKDOWN,
    extraFiles: {
      "references/skill-spec.md": SKILL_CREATOR_SPEC_REF,
    },
  },
  {
    directory: "skill-installer",
    name: "skill-installer",
    description:
      "为当前 Bot 查找、复用、从本机目录导入或从 GitHub 仓库拉取安装专属 Skill，以及开关当前 Bot 自身的已启用技能。当用户询问有哪些可装技能、要求安装某个现成/开源技能或停用某项技能时调用。",
    markdown: SKILL_INSTALLER_MARKDOWN,
    extraFiles: {
      "references/repositories.md": SKILL_INSTALLER_REPOS_REF,
    },
  },
];

function computeBuiltinDigest(def: BotBuiltinSkillDefinition): string {
  const hash = createHash("sha256");
  const files: Array<[string, string]> = [
    ["SKILL.md", def.markdown],
    ...Object.entries(def.extraFiles).sort(([a], [b]) => a.localeCompare(b)),
  ];
  for (const [rel, content] of files) {
    hash.update(`${rel}\0${content}\0`, "utf8");
  }
  return hash.digest("hex");
}

const BUILTIN_DIGESTS = new Map<string, string>(
  BOT_BUILTIN_SKILLS.map((def) => [def.directory, computeBuiltinDigest(def)]),
);

export function findBotBuiltinSkill(query: string): BotBuiltinSkillDefinition | undefined {
  const trimmed = query.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  return (
    BOT_BUILTIN_SKILLS.find((s) => s.directory === trimmed) ??
    BOT_BUILTIN_SKILLS.find((s) => s.directory.toLowerCase() === lower || s.name.toLowerCase() === lower)
  );
}

export function isBotBuiltinSkill(query: string): boolean {
  return findBotBuiltinSkill(query) !== undefined;
}

export function listBotBuiltinSkillInfos(botSkillsDir: string): InstalledSkillInfo[] {
  const systemRoot = join(botSkillsDir, ".system");
  return BOT_BUILTIN_SKILLS.map((def) => {
    const digest = BUILTIN_DIGESTS.get(def.directory)!;
    return {
      directory: def.directory,
      name: def.name,
      description: def.description,
      builtin: true,
      contentHash: digest,
      treeHash: digest,
      ssotPath: join(systemRoot, def.directory),
    };
  });
}

async function writeIfChanged(filePath: string, content: string): Promise<void> {
  const existing = await readFile(filePath, "utf8").catch(() => null);
  if (existing === content) return;
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf8");
}

/**
 * Idempotently materializes official built-in Orbis Bot system skills under `<botSkillsDir>/.system/<directory>/`
 * (mirroring Codex's `~/.codex/skills/.system/` layout so `.system` is naturally classified as `origin: "builtin"`).
 */
export async function ensureBotBuiltinSkills(botSkillsDir: string): Promise<void> {
  const systemRoot = join(botSkillsDir, ".system");
  await mkdir(systemRoot, { recursive: true });
  for (const def of BOT_BUILTIN_SKILLS) {
    const skillRoot = join(systemRoot, def.directory);
    await writeIfChanged(join(skillRoot, "SKILL.md"), def.markdown);
    for (const [relPath, body] of Object.entries(def.extraFiles)) {
      await writeIfChanged(join(skillRoot, relPath), body);
    }
  }
}

export function readBotBuiltinSkillResource(input: {
  skill: string;
  file?: string | undefined;
}):
  | {
      ok: true;
      directory: string;
      name: string;
      description: string;
      builtin: true;
      file: string;
      content: string;
      truncated: false;
      availableFiles: string[];
    }
  | {
      ok: false;
      directory: string;
      name: string;
      builtin: true;
      availableFiles: string[];
      error: string;
    }
  | undefined {
  const matched = findBotBuiltinSkill(input.skill);
  if (!matched) return undefined;
  const rawRel = (input.file ?? "SKILL.md").trim().replaceAll("\\", "/").replace(/^(?:\.\/)+/u, "");
  const availableFiles = ["SKILL.md", ...Object.keys(matched.extraFiles).sort()];
  if (!rawRel || rawRel.startsWith("/") || rawRel.split("/").some((seg) => !seg || seg === "." || seg === "..")) {
    return {
      ok: false,
      directory: matched.directory,
      name: matched.name,
      builtin: true,
      availableFiles,
      error: `无效的技能内相对文件路径：${input.file ?? ""}`,
    };
  }
  const content = rawRel === "SKILL.md" ? matched.markdown : matched.extraFiles[rawRel];
  if (content === undefined) {
    return {
      ok: false,
      directory: matched.directory,
      name: matched.name,
      builtin: true,
      availableFiles,
      error: `官方内置技能 ${matched.directory} 内不存在文件：${rawRel}`,
    };
  }
  return {
    ok: true,
    directory: matched.directory,
    name: matched.name,
    description: matched.description,
    builtin: true,
    file: rawRel,
    content,
    truncated: false,
    availableFiles,
  };
}
