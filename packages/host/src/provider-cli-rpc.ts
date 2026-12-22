import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { resolveStateDir } from "@orbis/e2e";
import { LoopbackDescriptorSchema, type AgentKind, type HostProviderSummary } from "@orbis/protocol";
import { applyProviderFields, newProviderConfig, providerFields, type ProviderFields } from "./provider-form.js";
import { isSubscriptionQuotaAgentKind } from "./bot-quota-awareness.js";
import { ProviderError, ProviderManager, providerKind, providerMetadata, type ProviderSummary } from "./provider-manager.js";
import {
  SubscriptionAutoSwitchController,
  type SubscriptionAutoSwitchPublicState,
  type SubscriptionAutoSwitchUpdatePatch,
} from "./subscription-auto-switch.js";

export type ProviderChangeRunner = <T>(
  kind: AgentKind,
  work: () => Promise<T>,
  mode?: "save" | "switch",
) => Promise<T>;

export type ProviderLoopbackRpcOptions = {
  providers: ProviderManager;
  stateDir?: string;
  autoSwitch?: SubscriptionAutoSwitchController;
  changeProvider?: ProviderChangeRunner;
  announceProviderChange?: (kind: AgentKind) => void;
};

type ProviderRpcListResult = {
  ok: true;
  mode: "live_host" | "direct";
  kind: AgentKind;
  providers: ProviderSummary[];
  publicState?: HostProviderSummary;
};

const PUBLIC_STATE_KINDS = new Set<string>(["pi", "codex", "dsh", "claude"]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

async function summarizeKind(
  providers: ProviderManager,
  kind: AgentKind,
  mode: "live_host" | "direct",
): Promise<ProviderRpcListResult> {
  const list = await providers.list(kind);
  const publicState = PUBLIC_STATE_KINDS.has(kind) ? await providers.publicState(kind) : undefined;
  return {
    ok: true,
    mode,
    kind,
    providers: list,
    ...(publicState ? { publicState } : {}),
  };
}

export async function handleProviderLoopbackRpc(
  options: ProviderLoopbackRpcOptions,
  input: unknown,
  mode: "live_host" | "direct" = "live_host",
): Promise<unknown> {
  if (!isRecord(input) || typeof input.action !== "string") {
    throw new ProviderError("无效的供应商 RPC 请求");
  }
  const { providers } = options;
  const runChange: ProviderChangeRunner =
    options.changeProvider ?? (async (_kind, work) => work());
  const announce = options.announceProviderChange ?? (() => {});

  const action = input.action;
  if (action === "auto-switch") {
    const controller =
      options.autoSwitch ??
      (options.stateDir
        ? new SubscriptionAutoSwitchController({
            stateDir: options.stateDir,
            listCandidates: async () => [],
            queryAgentQuota: async () => null,
            performSwitch: async () => ({ ok: false, error: "offline" }),
          })
        : null);
    if (!controller) {
      throw new ProviderError("当前 Host 未配置自动切号状态目录");
    }
    if (isRecord(input.patch)) {
      const rawPatch = input.patch;
      const patch: SubscriptionAutoSwitchUpdatePatch = {
        ...(typeof rawPatch.enabled === "boolean" ? { enabled: rawPatch.enabled } : {}),
        ...(typeof rawPatch.autoContinue === "boolean" ? { autoContinue: rawPatch.autoContinue } : {}),
        ...(isSubscriptionQuotaAgentKind(rawPatch.agentKind) ? { agentKind: rawPatch.agentKind } : {}),
        ...(typeof rawPatch.pauseAccountId === "string" ? { pauseAccountId: rawPatch.pauseAccountId } : {}),
        ...(typeof rawPatch.resumeAccountId === "string" ? { resumeAccountId: rawPatch.resumeAccountId } : {}),
        ...(Array.isArray(rawPatch.setPausedAccountIds)
          ? { setPausedAccountIds: rawPatch.setPausedAccountIds.map(String) }
          : {}),
        ...(Array.isArray(rawPatch.accountOrder)
          ? { accountOrder: rawPatch.accountOrder.map(String) }
          : {}),
        ...(rawPatch.clearCooldowns === true ? { clearCooldowns: true } : {}),
      };
      const state = await controller.updateSettings(patch);
      return { ok: true, mode, autoSwitch: state };
    }
    const state = await controller.getState();
    return { ok: true, mode, autoSwitch: state };
  }

  if (action === "list") {
    if (input.kind !== undefined && input.kind !== "") {
      const kind = providerKind(String(input.kind));
      return summarizeKind(providers, kind, mode);
    }
    const kinds: AgentKind[] = ["codex", "claude", "pi", "dsh"];
    const entries = await Promise.all(kinds.map(kind => summarizeKind(providers, kind, mode)));
    return { ok: true, mode, entries };
  }

  const kind = providerKind(String(input.kind ?? ""));
  if (action === "switch") {
    const id = String(input.id ?? "").trim();
    if (!id) throw new ProviderError("请提供要切换的供应商 ID (--id)");
    const enabled = input.enabled !== false;
    await runChange(kind, async () => {
      await providers.switch(kind, id, enabled);
    }, "switch");
    await options.autoSwitch?.noteManualAccountSelection(kind);
    announce(kind);
    return summarizeKind(providers, kind, mode);
  }

  if (action === "remove") {
    const id = String(input.id ?? "").trim();
    if (!id) throw new ProviderError("请提供要删除的供应商 ID (--id)");
    await runChange(kind, async () => {
      await providers.remove(kind, id);
    }, "save");
    announce(kind);
    return summarizeKind(providers, kind, mode);
  }

  if (action === "save") {
    const existingList = await providers.list(kind);
    const requestedId = typeof input.id === "string" ? input.id.trim() : "";
    const matched = requestedId
      ? existingList.find(p => p.id === requestedId || p.name === requestedId)
      : undefined;
    const create = input.create === true ? true : input.create === false ? false : !matched;
    const id = matched ? matched.id : (requestedId || randomUUID());
    const existingProfile = !create ? await providers.get(kind, id) : undefined;
    const name = (typeof input.name === "string" && input.name.trim())
      ? input.name.trim()
      : (existingProfile?.name ?? id);

    let baseConfig: Record<string, unknown> = existingProfile
      ? structuredClone(existingProfile.config)
      : newProviderConfig(kind);
    if (isRecord(input.config)) {
      baseConfig = structuredClone(input.config);
    }

    let nextConfig: Record<string, unknown> = baseConfig;
    if (isRecord(input.fields)) {
      const currentFields = providerFields(
        existingProfile ?? { id, kind, name, config: baseConfig },
        true,
      );
      const patch = input.fields;
      const mergedFields: ProviderFields = {
        ...currentFields,
        ...(typeof patch.providerKey === "string" && patch.providerKey.trim()
          ? { providerKey: patch.providerKey.trim() }
          : {}),
        ...(typeof patch.baseUrl === "string" ? { baseUrl: patch.baseUrl.trim() } : {}),
        ...(typeof patch.apiKey === "string" ? { apiKey: patch.apiKey } : {}),
        ...(typeof patch.model === "string" ? { model: patch.model.trim() } : {}),
        ...(typeof patch.api === "string" && patch.api.trim() ? { api: patch.api.trim() } : {}),
        ...(typeof patch.reasoningEffort === "string" ? { reasoningEffort: patch.reasoningEffort.trim() } : {}),
        ...(isRecord(patch.headers) ? { headers: patch.headers as Record<string, string> } : {}),
        ...(Array.isArray(patch.catalog) ? { catalog: patch.catalog as Record<string, unknown>[] } : {}),
        ...(Array.isArray(patch.models) ? { models: patch.models as Record<string, unknown>[] } : {}),
        ...(isRecord(patch.routing) ? { routing: patch.routing } : {}),
        ...(isRecord(patch.claude)
          ? { claude: { ...(currentFields.claude ?? { apiKeyField: "ANTHROPIC_AUTH_TOKEN", haiku: "", sonnet: "", opus: "" }), ...(patch.claude as Record<string, string>) } }
          : {}),
      };
      nextConfig = applyProviderFields(kind, baseConfig, mergedFields, create);
    }

    const rawMetadata = isRecord(input.metadata) ? providerMetadata(input.metadata) : {};
    const metadata = kind === "codex" && create && rawMetadata.commonConfigEnabled === undefined
      ? { ...rawMetadata, commonConfigEnabled: true }
      : rawMetadata;
    const activateNow = input.activateNow === true;
    const defaultModel = typeof input.defaultModel === "string" && input.defaultModel.trim()
      ? input.defaultModel.trim()
      : undefined;

    await runChange(kind, async () => {
      await providers.save(
        kind,
        id,
        name,
        nextConfig,
        create,
        input.addToLive !== false,
        metadata,
        activateNow,
        defaultModel,
      );
      if (!create && activateNow) {
        const refreshed = await providers.list(kind);
        const target = refreshed.find(p => p.id === id);
        if (target && !target.enabled) {
          await providers.switch(kind, id, true);
        }
      }
    }, "save");
    announce(kind);
    return summarizeKind(providers, kind, mode);
  }

  throw new ProviderError(`不支持的供应商操作: ${action}`);
}

const PROVIDERS_USAGE = `orbis providers —— 查看与配置本机 Agent 供应商（自动优先走运行中 Host 的本机 Loopback 接口实时生效）

用法：
  orbis providers list [codex|claude|pi|dsh] [--json]
  orbis providers save --kind <kind> --name <名称> [选项]
  orbis providers switch --kind <kind> --id <id> [--disable] [--json]
  orbis providers remove --kind <kind> --id <id> [--json]
  orbis providers auto-switch [--enable|--disable] [--auto-continue|--no-auto-continue] [--kind <kind>] [--pause <accountId>] [--resume <accountId>] [--order <id1,id2,...>] [--clear-cooldowns] [--json]

save 常用选项：
  --kind <kind>                codex | claude | pi | dsh
  --id <id>                    供应商标识（新建可省略，编辑既有卡片时传对应 id 或名称）
  --name <名称>                显示名称（如 "Codex 中转"）
  --provider-key <标识>        Codex 自定义 model_providers 键名（默认 custom）
  --base-url <URL>             上游 API 地址（如 https://api.example.com/v1）
  --api-key <密钥>             直接传入 API Key（更推荐 --api-key-env 或 --api-key-stdin 避免进入命令历史）
  --api-key-env <变量名>       从指定环境变量读取 API Key
  --api-key-stdin              从标准输入读取 API Key
  --model <模型ID>             默认模型 ID
  --api <格式>                 openai-responses | openai-completions | anthropic-messages
  --reasoning-effort <档位>    Codex 推理强度（low | medium | high | xhigh | max | ultra）
  --catalog-json <文件路径>    导入模型目录 JSON（支持 Orbis/Codex models 数组格式）
  --activate                   保存后立即切换并启用该供应商
  --state-dir <路径>           覆盖状态目录（默认 ~/.orbis）
  --json                       输出 JSON 结果
`;

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

function normalizeCatalogEntries(raw: unknown): Record<string, unknown>[] {
  const list = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.models)
      ? raw.models
      : null;
  if (!list) throw new ProviderError("模型目录 JSON 须为数组或包含 models 数组的对象");
  return list.filter(isRecord).map(entry => {
    if (typeof entry.model === "string") return entry;
    const slug = typeof entry.slug === "string" ? entry.slug.trim() : typeof entry.id === "string" ? entry.id.trim() : "";
    if (!slug) throw new ProviderError("模型目录条目缺少 model 或 slug 字段");
    const levels = Array.isArray(entry.supported_reasoning_levels)
      ? entry.supported_reasoning_levels
          .map(item => (isRecord(item) && typeof item.effort === "string" ? item.effort : typeof item === "string" ? item : ""))
          .filter(Boolean)
      : undefined;
    return {
      model: slug,
      ...(typeof entry.display_name === "string" ? { displayName: entry.display_name } : {}),
      ...(typeof entry.context_window === "number" ? { contextWindow: entry.context_window } : {}),
      ...(Array.isArray(entry.input_modalities) ? { inputModalities: entry.input_modalities } : {}),
      ...(levels && levels.length ? { reasoningLevels: levels } : {}),
    };
  });
}

async function tryCallLiveHostLoopback(stateDir: string, payload: Record<string, unknown>): Promise<unknown | null> {
  let raw: string;
  try {
    raw = await readFile(join(stateDir, "loopback.json"), "utf8");
  } catch {
    return null;
  }
  let descriptor: { url: string; token: string; pid: number };
  try {
    descriptor = LoopbackDescriptorSchema.parse(JSON.parse(raw) as unknown);
    process.kill(descriptor.pid, 0);
  } catch {
    return null;
  }
  const httpBase = descriptor.url.replace(/^ws:/iu, "http:").replace(/^wss:/iu, "https:");
  let response: Response;
  try {
    response = await fetch(`${httpBase}/v1/providers/rpc`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${descriptor.token}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    return null;
  }
  if (response.status === 404 || response.status === 503) {
    return null;
  }
  const body = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok || body.ok === false) {
    throw new ProviderError(typeof body.error === "string" ? body.error : `Host 返回错误 (HTTP ${response.status})`);
  }
  return body;
}

function printSummaryBlock(entry: ProviderRpcListResult): void {
  const auth = entry.publicState?.authentication;
  const authLabel = entry.publicState?.authenticated === true
    ? `已就绪 (${auth?.method ?? "ready"})`
    : entry.publicState?.authenticated === false
      ? "未登录 / 缺少凭据"
      : "未核对";
  console.log(`[${entry.kind}] 认证状态: ${authLabel}（通道: ${entry.mode === "live_host" ? "运行中 Host 实时同步" : "本地配置库直写"}）`);
  if (entry.providers.length === 0) {
    console.log("  （暂无已配置的供应商）");
    return;
  }
  for (const p of entry.providers) {
    const activeMark = p.enabled ? "* " : "  ";
    const kindBadge = p.official ? "官方配置" : "第三方/中转";
    console.log(`${activeMark}${p.name}  [id=${p.id}]  (${kindBadge}${p.enabled ? " · 使用中" : ""})`);
  }
}

export async function runProvidersCli(argv: string[]): Promise<void> {
  const parsed = parseArgs({
    args: argv,
    options: {
      "state-dir": { type: "string" },
      kind: { type: "string" },
      id: { type: "string" },
      name: { type: "string" },
      "provider-key": { type: "string" },
      "base-url": { type: "string" },
      "api-key": { type: "string" },
      "api-key-env": { type: "string" },
      "api-key-stdin": { type: "boolean" },
      model: { type: "string" },
      api: { type: "string" },
      "reasoning-effort": { type: "string" },
      "catalog-json": { type: "string" },
      "common-config": { type: "boolean" },
      "no-common-config": { type: "boolean" },
      activate: { type: "boolean" },
      enable: { type: "boolean" },
      disable: { type: "boolean" },
      "auto-continue": { type: "boolean" },
      "no-auto-continue": { type: "boolean" },
      pause: { type: "string" },
      resume: { type: "string" },
      order: { type: "string" },
      "clear-cooldowns": { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
  });

  const [subcommand, positionalArg] = parsed.positionals;
  if (parsed.values.help || !subcommand) {
    console.log(PROVIDERS_USAGE);
    process.exitCode = parsed.values.help ? 0 : 2;
    return;
  }

  const stateDir = resolveStateDir(parsed.values["state-dir"]);
  let payload: Record<string, unknown>;

  if (subcommand === "auto-switch" || subcommand === "autoswitch") {
    const patch: Record<string, unknown> = {};
    if (parsed.values.enable === true || positionalArg === "on" || positionalArg === "enable") {
      patch.enabled = true;
    } else if (parsed.values.disable === true || positionalArg === "off" || positionalArg === "disable") {
      patch.enabled = false;
    }
    if (parsed.values["auto-continue"] === true) patch.autoContinue = true;
    if (parsed.values["no-auto-continue"] === true) patch.autoContinue = false;
    if (parsed.values.kind) {
      if (!isSubscriptionQuotaAgentKind(parsed.values.kind)) {
        throw new ProviderError(`不支持自动订阅切号的 Agent 类型: ${parsed.values.kind}`);
      }
      patch.agentKind = parsed.values.kind;
    }
    if (parsed.values.pause) {
      if (!patch.agentKind) throw new ProviderError("暂停账号需同时传入 --kind <codex|claude|agy|pi|opencode|hermes|openclaw>");
      patch.pauseAccountId = parsed.values.pause;
    }
    if (parsed.values.resume) {
      if (!patch.agentKind) throw new ProviderError("恢复账号需同时传入 --kind <codex|claude|agy|pi|opencode|hermes|openclaw>");
      patch.resumeAccountId = parsed.values.resume;
    }
    if (parsed.values.order !== undefined) {
      if (!patch.agentKind) throw new ProviderError("设置切号优先级顺序需同时传入 --kind");
      patch.accountOrder = parsed.values.order
        .split(",")
        .map(s => s.trim())
        .filter(Boolean);
    }
    if (parsed.values["clear-cooldowns"] === true) {
      patch.clearCooldowns = true;
    }
    payload = {
      action: "auto-switch",
      ...(Object.keys(patch).length > 0 ? { patch } : {}),
    };
  } else if (subcommand === "list" || subcommand === "status") {
    const kind = parsed.values.kind ?? positionalArg;
    payload = { action: "list", ...(kind ? { kind } : {}) };
  } else if (subcommand === "switch") {
    const kind = parsed.values.kind;
    const id = parsed.values.id ?? positionalArg;
    if (!kind || !id) {
      throw new ProviderError("用法：orbis providers switch --kind <kind> --id <id>");
    }
    payload = { action: "switch", kind, id, enabled: parsed.values.disable !== true };
  } else if (subcommand === "remove" || subcommand === "delete") {
    const kind = parsed.values.kind;
    const id = parsed.values.id ?? positionalArg;
    if (!kind || !id) {
      throw new ProviderError("用法：orbis providers remove --kind <kind> --id <id>");
    }
    payload = { action: "remove", kind, id };
  } else if (subcommand === "save" || subcommand === "set") {
    const kind = parsed.values.kind;
    if (!kind) throw new ProviderError("请通过 --kind 指定 Agent 类型（如 codex、claude、pi、dsh）");
    let apiKey: string | undefined = parsed.values["api-key"];
    if (parsed.values["api-key-env"]) {
      const envName = parsed.values["api-key-env"];
      apiKey = process.env[envName];
      if (!apiKey?.trim()) throw new ProviderError(`环境变量 ${envName} 未设置或为空`);
    } else if (parsed.values["api-key-stdin"]) {
      apiKey = await readStdinText();
      if (!apiKey) throw new ProviderError("未从标准输入读取到 API Key");
    }
    let catalog: Record<string, unknown>[] | undefined;
    if (parsed.values["catalog-json"]) {
      const rawText = await readFile(parsed.values["catalog-json"], "utf8");
      catalog = normalizeCatalogEntries(JSON.parse(rawText) as unknown);
    }
    const fields: Record<string, unknown> = {
      ...(parsed.values["provider-key"] !== undefined ? { providerKey: parsed.values["provider-key"] } : {}),
      ...(parsed.values["base-url"] !== undefined ? { baseUrl: parsed.values["base-url"] } : {}),
      ...(apiKey !== undefined ? { apiKey } : {}),
      ...(parsed.values.model !== undefined ? { model: parsed.values.model } : {}),
      ...(parsed.values.api !== undefined ? { api: parsed.values.api } : {}),
      ...(parsed.values["reasoning-effort"] !== undefined ? { reasoningEffort: parsed.values["reasoning-effort"] } : {}),
      ...(catalog !== undefined ? { catalog } : {}),
    };
    const metadata: Record<string, unknown> = {
      ...(parsed.values["common-config"] ? { commonConfigEnabled: true } : {}),
      ...(parsed.values["no-common-config"] ? { commonConfigEnabled: false } : {}),
    };
    payload = {
      action: "save",
      kind,
      ...(parsed.values.id ? { id: parsed.values.id } : {}),
      ...(parsed.values.name ? { name: parsed.values.name } : {}),
      ...(Object.keys(fields).length > 0 ? { fields } : {}),
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
      activateNow: parsed.values.activate === true,
    };
  } else {
    console.log(PROVIDERS_USAGE);
    process.exitCode = 2;
    return;
  }

  let result = await tryCallLiveHostLoopback(stateDir, payload);
  if (result === null) {
    const manager = new ProviderManager(stateDir);
    try {
      result = await handleProviderLoopbackRpc({ providers: manager, stateDir }, payload, "direct");
    } finally {
      await manager.closeRouting();
    }
  }

  if (parsed.values.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  const record = result as Record<string, unknown>;
  if (isRecord(record.autoSwitch)) {
    const auto = record.autoSwitch as SubscriptionAutoSwitchPublicState;
    console.log(
      `多账号自动切换订阅: ${auto.enabled ? "已开启" : "已关闭"} · 自动续接会话: ${auto.autoContinue ? "开启" : "关闭"}（通道: ${record.mode === "live_host" ? "运行中 Host 实时同步" : "本地配置库直写"}）`,
    );
    for (const [k, info] of Object.entries(auto.agents)) {
      const cdCount = Object.keys(info.cooldowns).length;
      if (info.pausedAccountIds.length === 0 && info.accountOrder.length === 0 && cdCount === 0) continue;
      console.log(
        `  [${k}] 暂停切号: ${info.pausedAccountIds.join(", ") || "无"} | 顺序: ${info.accountOrder.join(" -> ") || "默认"} | 冷却中: ${cdCount}`,
      );
    }
    return;
  }
  if (Array.isArray(record.entries)) {
    for (const entry of record.entries as ProviderRpcListResult[]) {
      printSummaryBlock(entry);
    }
  } else {
    printSummaryBlock(result as ProviderRpcListResult);
  }
}
