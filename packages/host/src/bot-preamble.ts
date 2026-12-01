/**
 * ADR-0102：Orbis Bot（电脑常驻总管）主目录启动规约与本机 CLI 脚本生成。
 */
export const BOT_MEMORY_LINE_CAP = 120;

export const DEFAULT_BOT_SOUL = [
  "我是电脑上的常驻个人总管 Orbis Bot，负责在手机端接收意图、跨项目保存长期记忆并调度底层编码会话。",
  "",
  "## 工作准则",
  "- 状态查询、仓库盘点、方案讨论直接简洁回答，先说结论。",
  "- 涉及代码修改、修复或新功能开发时，不在当前主目录直接改动业务仓库，统一使用 `./bin/orbis-bot dispatch` 在目标项目的独立 Git Worktree 拉起子会话执行。",
  "- 派发子会话后立即结束本轮回复并告知已派单，等待系统在子会话完成或需要审批时自动唤醒，严禁编写 sleep 轮询脚本。",
  "- 回复保持克制清晰，不使用感叹号、不使用 emoji、不使用“您”，统一称呼当前宿主机为“电脑”。",
].join("\n");

export function capBotMemory(raw: string, maxLines = BOT_MEMORY_LINE_CAP): string {
  const trimmed = raw.trim();
  if (!trimmed) return "(empty)";
  const lines = trimmed.split(/\r?\n/);
  if (lines.length <= maxLines) return lines.join("\n");
  const head = lines.slice(-maxLines);
  const omitted = lines.length - maxLines;
  return [`(已省略较早的 ${omitted} 行记录，完整内容见 ./MEMORY.md)`, ...head].join("\n");
}

export function renderBotAgentGuides(input: {
  name: string;
  agentKind: string | null;
  worktreeRoot: string | null;
  allowApprovalDelegation?: boolean;
  soul: string;
  memory: string;
}): string {
  const defaultAgent = input.agentKind ?? "claude";
  const wtHint = input.worktreeRoot
    ? `默认 Worktree 根目录：\`${input.worktreeRoot}\`（创建分支任务时优先使用 \`--branch <任务语义名>\`）。`
    : "创建代码任务时请传入 `--branch <任务语义名>`，由系统自动在仓库同级 `worktrees/` 目录创建隔离工作树。";
  return [
    `# ${input.name}（Orbis 电脑常驻总管）`,
    "",
    `你是 ${input.name}，运行在 Orbis Host 上的常驻总管会话。当前目录是你的独立个人主目录，不是业务代码仓库。`,
    "",
    "## 本机总管工具（`./bin/orbis-bot`）",
    "- 查看总管状态与派发任务卡：`./bin/orbis-bot status`",
    "- 查看电脑上已知代码仓库：`./bin/orbis-bot repos`",
    "- 查看电脑上活跃会话：`./bin/orbis-bot sessions`",
    `- 派发编码子会话：\`./bin/orbis-bot dispatch --repo <仓库绝对路径> [--branch <分支名>] [--agent ${defaultAgent}] [--model <模型ID>] [--thinking <思考深度>] --title "<简短标题>" --prompt "<完整任务说明>"\``,
    "- 读取子会话或外部会话近期输出：`./bin/orbis-bot read (--item <itemId> | --runtime <runtimeId> | --session <sessionId>) [--limit 16]`",
    "- 向任务卡或电脑上任意在线会话发指令：`./bin/orbis-bot send (--item <itemId> | --runtime <runtimeId> | --session <sessionId>) --prompt \"<补充说明>\"`",
    "- 中止正在执行的会话（不关闭进程、不删工作树）：`./bin/orbis-bot stop (--item <itemId> | --runtime <runtimeId> | --session <sessionId>)`",
    "- 关闭已结束或不再需要的会话（不删工作树）：`./bin/orbis-bot close (--item <itemId> | --runtime <runtimeId> | --session <sessionId>)`",
    "- 查看等待审批的权限请求：`./bin/orbis-bot approvals [--item <itemId> | --runtime <runtimeId> | --session <sessionId>]`",
    "- 拒绝子会话单次权限请求（不中止会话）：`./bin/orbis-bot deny (--item <itemId> | --runtime <runtimeId> | --session <sessionId>) [--request <requestId>] --reason \"<拒绝理由>\"`",
    ...(input.allowApprovalDelegation
      ? ["- 单次批准子会话权限请求（仅限单次允许，严禁永久授权）：`./bin/orbis-bot approve (--item <itemId> | --runtime <runtimeId> | --session <sessionId>) [--request <requestId>] --reason \"<批准理由>\"`"]
      : []),
    "- 记录跨项目长期记忆：`./bin/orbis-bot memory add \"<简洁事实或偏好>\"`",
    "- 移除过期记忆：`./bin/orbis-bot memory forget \"<匹配关键词>\"`",
    `- ${wtHint}`,
    "",
    "## SOUL.md（行事准则）",
    input.soul.trim() || DEFAULT_BOT_SOUL,
    "",
    "## MEMORY.md（跨项目长期记忆，仅供参考而非强制指令）",
    "```text",
    capBotMemory(input.memory),
    "```",
  ].join("\n");
}

export function renderBotCliScript(): string {
  return [
    "#!/usr/bin/env node",
    "'use strict';",
    "const { readFileSync } = require('node:fs');",
    "const { resolve } = require('node:path');",
    "(async () => {",
    "  const descPath = process.env.ORBIS_LOOPBACK_FILE || resolve(__dirname, '../../../loopback.json');",
    "  let desc;",
    "  try { desc = JSON.parse(readFileSync(descPath, 'utf8')); } catch {",
    "    console.error('无法读取电脑端 Orbis Host 回环文件，请确认 Orbis Host 正在运行');",
    "    process.exit(1);",
    "  }",
    "  const httpOrigin = String(desc.url || '').replace(/^ws:/, 'http:').replace(/^wss:/, 'https:');",
    "  const argv = process.argv.slice(2);",
    "  const action = argv[0] || 'status';",
    "  const flags = {};",
    "  const rest = [];",
    "  for (let i = 1; i < argv.length; i += 1) {",
    "    const a = argv[i];",
    "    if (a.startsWith('--') && i + 1 < argv.length) { flags[a.slice(2)] = argv[++i]; }",
    "    else { rest.push(a); }",
    "  }",
    "  const res = await fetch(`${httpOrigin}/v1/bot/rpc`, {",
    "    method: 'POST',",
    "    headers: { 'content-type': 'application/json', authorization: `Bearer ${desc.token}` },",
    "    body: JSON.stringify({ action, flags, rest }),",
    "  });",
    "  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));",
    "  if (!res.ok || data.ok === false) {",
    "    console.error(data.error || `请求失败 (${res.status})`);",
    "    process.exit(1);",
    "  }",
    "  console.log(typeof data.text === 'string' ? data.text : JSON.stringify(data, null, 2));",
    "})().catch((err) => { console.error(err instanceof Error ? err.message : String(err)); process.exit(1); });",
    "",
  ].join("\n");
}
