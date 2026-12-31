import {
  AgentKindSchema,
  BotDispatchPoolConfigSchema,
  type AgentKind,
  type BotDispatchItem,
  type BotDispatchPoolCatalogAgent,
  type BotDispatchPoolConfig,
  type BotDispatchPoolModelItem,
  type BotDispatchPoolSnapshot,
  type RuntimeEvent,
  type SessionConfigurationCatalog,
} from "@orbis/protocol";
import { isCodexKind } from "./codex-history-catalog.js";
import type { TopologyRelation } from "./bot-topology.js";

export const WORKER_WAKEUP_OUTPUT_MAX_CHARS = 4_000;
export const COMPARE_PEER_WAKEUP_OUTPUT_MAX_CHARS = 2_500;
export const SOFT_BUDGET_REWORK_ROUNDS = 4;
export const SOFT_BUDGET_TURN_DISPATCHES = 6;
export const DEFAULT_QUOTA_EXHAUSTED_COOLDOWN_MS = 45_000;

export interface HarnessObjectiveCapabilities {
  agentKind: AgentKind;
  nativeReadOnlySandbox: boolean;
  livePermissionChange: boolean;
  liveModelChange: boolean;
  summaryTag: string;
}

/**
 * ADR-0119: Purely objective system-level capabilities per Agent Harness.
 * Never embeds subjective "coding vs review" role labels.
 */
export function getHarnessCapabilities(agentKind: AgentKind): HarnessObjectiveCapabilities {
  if (isCodexKind(agentKind)) {
    return {
      agentKind,
      nativeReadOnlySandbox: true,
      livePermissionChange: true,
      liveModelChange: true,
      summaryTag: "原生只读沙箱/可下轮改权限与模型",
    };
  }
  switch (agentKind) {
    case "claude":
      return {
        agentKind,
        nativeReadOnlySandbox: false,
        livePermissionChange: true,
        liveModelChange: true,
        summaryTag: "可运行时改权限与模型",
      };
    case "agy":
      return {
        agentKind,
        nativeReadOnlySandbox: false,
        livePermissionChange: true,
        liveModelChange: false,
        summaryTag: "无原生只读沙箱/热改权限仅作用于新审批/空闲改模型",
      };
    case "agyDesktop":
      return {
        agentKind,
        nativeReadOnlySandbox: false,
        livePermissionChange: true,
        liveModelChange: true,
        summaryTag: "桌面桥接会话/可热改审批与下轮模型",
      };
    case "geminiWeb":
      return {
        agentKind,
        nativeReadOnlySandbox: false,
        livePermissionChange: false,
        liveModelChange: false,
        summaryTag: "登录态 Chrome Gemini Web 桥接；结果须独立核对文件与 Git 状态",
      };
    case "hermes":
      return {
        agentKind,
        nativeReadOnlySandbox: false,
        livePermissionChange: false,
        liveModelChange: false,
        summaryTag: "空闲改模型",
      };
    case "pi":
      return {
        agentKind,
        nativeReadOnlySandbox: false,
        livePermissionChange: false,
        liveModelChange: true,
        summaryTag: "可下轮改模型",
      };
    case "dsh":
    case "dshDesktop":
    case "opencode":
      return {
        agentKind,
        nativeReadOnlySandbox: false,
        livePermissionChange: true,
        liveModelChange: true,
        summaryTag: "可运行时改权限与模型",
      };
    default:
      return {
        agentKind,
        nativeReadOnlySandbox: false,
        livePermissionChange: false,
        liveModelChange: false,
        summaryTag: "标准外部会话",
      };
  }
}

function extractCanonicalModelParts(rawModelId: string): { providerPrefix: string; leaf: string } {
  const trimmed = rawModelId.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed) && parsed.length >= 2 && typeof parsed[0] === "string" && typeof parsed[1] === "string") {
        return {
          providerPrefix: parsed[0].trim().toLowerCase(),
          leaf: parsed[1].trim().toLowerCase().replace(/\[\d+[km]\]$/i, ""),
        };
      }
    } catch {
      // fall through
    }
  } else if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && typeof parsed.model === "string") {
        return {
          providerPrefix: typeof parsed.provider === "string" ? parsed.provider.trim().toLowerCase() : "",
          leaf: parsed.model.trim().toLowerCase().replace(/\[\d+[km]\]$/i, ""),
        };
      }
    } catch {
      // fall through
    }
  }
  const slug = trimmed.toLowerCase();
  const rawLeaf = slug.includes("/") ? slug.slice(slug.lastIndexOf("/") + 1) : slug;
  const providerPrefix = slug.includes("/") ? slug.slice(0, slug.indexOf("/")) : "";
  return {
    providerPrefix,
    leaf: rawLeaf.replace(/\[\d+[km]\]$/i, ""),
  };
}

/**
 * ADR-0119: Objective model family inference (solely for cross-family review & compare diversity).
 */
export function inferModelFamily(modelId: string, label?: string, agentKind?: AgentKind): string {
  const raw = `${modelId} ${label ?? ""}`.trim().toLowerCase();
  const { providerPrefix, leaf } = extractCanonicalModelParts(modelId);

  if (
    /^(gpt-|o1\b|o1-|o3\b|o3-|o4\b|o4-|codex\b|codex-|chatgpt-)/.test(leaf) ||
    providerPrefix === "openai" ||
    providerPrefix === "openai-codex" ||
    /\b(gpt-\d|o3-mini|o4-mini|codex)\b/.test(raw)
  ) {
    return "openai";
  }
  if (/^claude-|\b(claude|sonnet|opus|haiku)\b/.test(leaf) || providerPrefix === "anthropic" || /\bclaude\b/.test(raw)) {
    return "anthropic";
  }
  if (/^gemini-|\bgemini\b/.test(leaf) || providerPrefix === "google" || /\bgemini\b/.test(raw)) {
    return "google";
  }
  if (/^deepseek-|\bdeepseek\b/.test(leaf) || providerPrefix === "deepseek" || /\bdeepseek\b/.test(raw)) {
    return "deepseek";
  }
  if (/^qwen|\bqwen\b/.test(leaf) || /\bqwen\b/.test(raw)) {
    return "qwen";
  }
  if (/^(kimi|moonshot)|\b(kimi|moonshot)\b/.test(leaf) || providerPrefix.startsWith("moonshot") || providerPrefix.startsWith("kimi")) {
    return "moonshot";
  }
  if (/^glm-|\bglm\b/.test(leaf) || providerPrefix.startsWith("zai")) {
    return "zhipu";
  }
  if (/^grok-|\bgrok\b/.test(leaf) || providerPrefix === "xai") {
    return "xai";
  }
  if (/^minimax|\bminimax\b/.test(leaf) || providerPrefix.startsWith("minimax")) {
    return "minimax";
  }
  if (/^(mistral|codestral|ministral)|\b(mistral|codestral)\b/.test(leaf) || providerPrefix === "mistral") {
    return "mistral";
  }
  if (/^llama|\bllama\b/.test(leaf)) {
    return "meta";
  }
  if (providerPrefix && /^[a-z0-9_-]{2,32}$/.test(providerPrefix)) {
    return providerPrefix;
  }
  if (agentKind && isCodexKind(agentKind)) return "openai";
  if (agentKind === "claude") return "anthropic";
  if (agentKind === "dsh" || agentKind === "dshDesktop") return "deepseek";
  return "other";
}

export type ModelCapabilityTier = "flagship" | "workhorse" | "fast";

/**
 * ADR-0119: Structural model capability tier inference (`flagship` | `workhorse` | `fast`)
 * so out-of-the-box L1–L4 routing stays accurate across new model releases without hardcoded version locks.
 */
export function inferModelTier(modelId: string, label?: string, agentKind?: AgentKind): ModelCapabilityTier {
  const { leaf } = extractCanonicalModelParts(modelId);
  const combined = `${leaf} ${(label ?? "").trim().toLowerCase()}`;

  // 1. Fast / lightweight models (word/separator bounded so "minimax" never matches "mini")
  if (/(?:^|[-_/.\s])(haiku|mini|nano|flash|lite|spark|instant|small|fast)(?:$|[-_/.\s\d])/.test(combined)) {
    return "fast";
  }

  // 2. Flagship / deep-reasoning models
  if (
    /(?:^|[-_/.\s])(opus|ultra|reasoner|r1|qwq|o1|o3)(?:$|[-_/.\s\d])/.test(combined) ||
    /(?:^|[-_/.\s])(pro|max)(?:$|[-_/.\s\d])/.test(combined) ||
    /(?:^|[-_/.\s])thinking(?:$|[-_/.\s])/.test(combined) ||
    /^gpt-[5-9](?:$|[-_.])/.test(leaf) ||
    /^(?:gpt-[\d.]+-)?codex(?:$|[-_.])/.test(leaf)
  ) {
    return "flagship";
  }

  // 3. Default daily coding workhorse (Sonnet, Qwen-Coder, DeepSeek-V3/Chat, Kimi-K2.5, GLM-5, MiniMax-M2.5, etc.)
  void agentKind;
  return "workhorse";
}

export function sanitizePersistedCatalogModels(
  raw: unknown,
): Map<AgentKind, BotDispatchPoolModelItem[]> {
  const out = new Map<AgentKind, BotDispatchPoolModelItem[]>();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [rawKind, list] of Object.entries(raw as Record<string, unknown>)) {
    const kp = AgentKindSchema.safeParse(rawKind.trim());
    if (!kp.success || !Array.isArray(list)) continue;
    const items: BotDispatchPoolModelItem[] = [];
    const seen = new Set<string>();
    for (const entry of list) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      const id = typeof rec.id === "string" ? rec.id.trim().slice(0, 1024) : "";
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const label =
        typeof rec.label === "string" && rec.label.trim() ? rec.label.trim().slice(0, 512) : id.slice(0, 512);
      const family =
        typeof rec.family === "string" && rec.family.trim()
          ? rec.family.trim().slice(0, 64)
          : inferModelFamily(id, label, kp.data);
      const thinkingLevels = Array.isArray(rec.thinkingLevels)
        ? rec.thinkingLevels
            .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
            .map((t) => t.trim().slice(0, 64))
            .slice(0, 32)
        : [];
      items.push({
        id,
        label,
        family,
        ...(thinkingLevels.length > 0 ? { thinkingLevels } : {}),
      });
      if (items.length >= 256) break;
    }
    if (items.length > 0) {
      out.set(kp.data, items);
    }
  }
  return out;
}

export function catalogToPoolModelItems(
  agentKind: AgentKind,
  catalog: Pick<SessionConfigurationCatalog, "models">,
): BotDispatchPoolModelItem[] {
  const seen = new Set<string>();
  const out: BotDispatchPoolModelItem[] = [];
  for (const m of catalog.models) {
    const id = m.value.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const thinkingLevels = m.thinking
      .map((t) => t.value.trim())
      .filter((v) => v.length > 0)
      .slice(0, 32);
    out.push({
      id,
      label: (m.label.trim() || id).slice(0, 512),
      family: inferModelFamily(id, m.label, agentKind),
      ...(thinkingLevels.length > 0 ? { thinkingLevels } : {}),
    });
    if (out.length >= 256) break;
  }
  return out;
}

export function normalizeDispatchPoolConfig(raw: unknown): BotDispatchPoolConfig | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;

  // Fail-closed field-by-field parsing: unknown/uninstalled agentKinds are dropped individually
  // without wiping a restricted enabledAgents list back to `undefined` (which would fail open to allow-all).
  let enabledAgents: AgentKind[] | undefined;
  if (Array.isArray(rec.enabledAgents)) {
    const valid: AgentKind[] = [];
    for (const entry of rec.enabledAgents) {
      if (typeof entry !== "string") continue;
      const kp = AgentKindSchema.safeParse(entry.trim());
      if (kp.success) valid.push(kp.data);
    }
    enabledAgents = [...new Set(valid)].slice(0, 128);
  }

  let allowedModels: Record<string, string[]> | undefined;
  if (rec.allowedModels && typeof rec.allowedModels === "object" && !Array.isArray(rec.allowedModels)) {
    const clean: Record<string, string[]> = {};
    for (const [rawKind, list] of Object.entries(rec.allowedModels as Record<string, unknown>)) {
      const kindParsed = AgentKindSchema.safeParse(rawKind.trim());
      if (!kindParsed.success || !Array.isArray(list)) continue;
      const deduped = [
        ...new Set(
          list
            .filter((m): m is string => typeof m === "string")
            .map((m) => m.trim().slice(0, 1024))
            .filter(Boolean),
        ),
      ].slice(0, 256);
      clean[kindParsed.data] = deduped;
    }
    if (Object.keys(clean).length > 0) allowedModels = clean;
  }

  let defaultWorker: BotDispatchPoolConfig["defaultWorker"] | undefined;
  if (rec.defaultWorker && typeof rec.defaultWorker === "object" && !Array.isArray(rec.defaultWorker)) {
    const dw = rec.defaultWorker as Record<string, unknown>;
    const kp = typeof dw.agentKind === "string" ? AgentKindSchema.safeParse(dw.agentKind.trim()) : null;
    if (kp?.success) {
      const model = typeof dw.model === "string" && dw.model.trim() ? dw.model.trim().slice(0, 1024) : undefined;
      const thinking = typeof dw.thinking === "string" && dw.thinking.trim() ? dw.thinking.trim().slice(0, 64) : undefined;
      defaultWorker = {
        agentKind: kp.data,
        ...(model ? { model } : {}),
        ...(thinking ? { thinking } : {}),
      };
    }
  }

  if (enabledAgents === undefined && allowedModels === undefined && defaultWorker === undefined) {
    return undefined;
  }
  const candidate: BotDispatchPoolConfig = {
    ...(enabledAgents !== undefined ? { enabledAgents } : {}),
    ...(allowedModels !== undefined ? { allowedModels } : {}),
    ...(defaultWorker !== undefined ? { defaultWorker } : {}),
  };
  const checked = BotDispatchPoolConfigSchema.safeParse(candidate);
  return checked.success ? checked.data : (enabledAgents !== undefined ? { enabledAgents } : undefined);
}

export function resolveEffectiveDispatchableAgents(
  hostAgents: readonly AgentKind[],
  pool?: BotDispatchPoolConfig | null,
): AgentKind[] {
  if (!pool || !Array.isArray(pool.enabledAgents)) return [...hostAgents];
  const allowed = new Set(pool.enabledAgents);
  return hostAgents.filter((kind) => allowed.has(kind));
}

function normalizeModelToken(id: string): string {
  return id.trim().toLowerCase();
}

function matchesAllowedModelEntry(candidate: string, allowedEntry: string): boolean {
  const c = normalizeModelToken(candidate);
  const a = normalizeModelToken(allowedEntry);
  if (!c || !a) return false;
  if (c === a) return true;
  const { providerPrefix: cProv, leaf: cLeaf } = extractCanonicalModelParts(candidate);
  const { providerPrefix: aProv, leaf: aLeaf } = extractCanonicalModelParts(allowedEntry);
  if (!aProv && cLeaf === aLeaf) return true;
  if (!cProv && cLeaf === aLeaf) return true;
  return false;
}

export function getAllowedModelsForAgent(
  agentKind: AgentKind,
  pool?: BotDispatchPoolConfig | null,
): readonly string[] | undefined {
  if (!pool?.allowedModels) return undefined;
  if (Object.prototype.hasOwnProperty.call(pool.allowedModels, agentKind)) {
    return pool.allowedModels[agentKind];
  }
  return undefined;
}

export function isModelAllowedInDispatchPool(
  agentKind: AgentKind,
  modelId: string,
  pool?: BotDispatchPoolConfig | null,
): boolean {
  const allowed = getAllowedModelsForAgent(agentKind, pool);
  if (allowed === undefined) return true;
  if (allowed.length === 0) return false;
  return allowed.some((entry) => matchesAllowedModelEntry(modelId, entry));
}

export function filterCatalogByDispatchPool(
  agentKind: AgentKind,
  catalog: SessionConfigurationCatalog,
  pool?: BotDispatchPoolConfig | null,
): SessionConfigurationCatalog {
  const allowed = getAllowedModelsForAgent(agentKind, pool);
  if (allowed === undefined) return catalog;

  const filteredModels = catalog.models.filter((m) =>
    allowed.some((entry) => matchesAllowedModelEntry(m.value, entry)),
  );

  let nextDefaultModel = catalog.defaults.model;
  if (nextDefaultModel && !filteredModels.some((m) => m.value === nextDefaultModel)) {
    const preferredFromPool =
      pool?.defaultWorker?.agentKind === agentKind && pool.defaultWorker.model
        ? filteredModels.find((m) => matchesAllowedModelEntry(m.value, pool.defaultWorker!.model!))?.value
        : undefined;
    nextDefaultModel = preferredFromPool ?? filteredModels[0]?.value;
  }
  const nextDefaults = { ...catalog.defaults };
  if (nextDefaultModel) nextDefaults.model = nextDefaultModel;
  else delete nextDefaults.model;

  return {
    ...catalog,
    defaults: nextDefaults,
    models: filteredModels,
  };
}

export function buildDispatchPoolSnapshot(params: {
  hostAgents: readonly AgentKind[];
  pool?: BotDispatchPoolConfig | null;
  cachedModelsByAgent?: ReadonlyMap<AgentKind, readonly BotDispatchPoolModelItem[]>;
}): BotDispatchPoolSnapshot {
  const normalizedConfig = normalizeDispatchPoolConfig(params.pool) ?? {};
  const enabledSet = new Set(resolveEffectiveDispatchableAgents(params.hostAgents, normalizedConfig));
  const agents: BotDispatchPoolCatalogAgent[] = params.hostAgents.slice(0, 128).map((agentKind) => {
    const caps = getHarnessCapabilities(agentKind);
    const cachedModels = params.cachedModelsByAgent?.get(agentKind);
    const configuredIds = getAllowedModelsForAgent(agentKind, normalizedConfig);
    let models: BotDispatchPoolModelItem[] | undefined;
    if (cachedModels && cachedModels.length > 0) {
      models = [...cachedModels].slice(0, 256);
    } else if (configuredIds && configuredIds.length > 0) {
      models = configuredIds.slice(0, 256).map((id) => ({
        id,
        label: id,
        family: inferModelFamily(id, undefined, agentKind),
      }));
    }
    return {
      agentKind,
      enabled: enabledSet.has(agentKind),
      nativeReadOnlySandbox: caps.nativeReadOnlySandbox,
      livePermissionChange: caps.livePermissionChange,
      liveModelChange: caps.liveModelChange,
      ...(models && models.length > 0 ? { models } : {}),
    };
  });
  return {
    config: normalizedConfig,
    agents,
  };
}

/**
 * ADR-0119 Layer 3: Objective Harness capability table + whitelisted Model metadata table.
 */
export function renderDispatchPoolForSystemPrompt(params: {
  dispatchableAgents: readonly AgentKind[];
  pool?: BotDispatchPoolConfig | null;
  cachedModelsByAgent?: ReadonlyMap<AgentKind, readonly BotDispatchPoolModelItem[]>;
}): string[] {
  const { dispatchableAgents, pool, cachedModelsByAgent } = params;
  if (dispatchableAgents.length === 0) return [];
  const lines: string[] = [];

  const harnessSummaries = dispatchableAgents.map((kind) => {
    const caps = getHarnessCapabilities(kind);
    return `${kind}（${caps.summaryTag}）`;
  });
  lines.push(`- Harness 执行壳特性：${harnessSummaries.join("；")}。`);

  const modelRows: string[] = [];
  for (const kind of dispatchableAgents) {
    const allowed = getAllowedModelsForAgent(kind, pool);
    const hasProbedCache = cachedModelsByAgent?.has(kind) ?? false;
    const cached = cachedModelsByAgent?.get(kind) ?? [];
    const visibleCached =
      allowed === undefined
        ? cached
        : cached.filter((m) => allowed.some((entry) => matchesAllowedModelEntry(m.id, entry)));

    if (visibleCached.length > 0) {
      const shown = visibleCached.slice(0, 12).map((m) => {
        const tier = inferModelTier(m.id, m.label, kind);
        const tiers = m.thinkingLevels?.length ? `, 档位=${m.thinkingLevels.join("/")}` : "";
        return `${m.id} [family=${m.family}, tier=${tier}${tiers}]`;
      });
      const extra = visibleCached.length > 12 ? ` 等共 ${visibleCached.length} 个（全量可查 worker_launch_options）` : "";
      modelRows.push(`  - ${kind}：${shown.join("、")}${extra}`);
    } else if (allowed && allowed.length > 0) {
      const shown = allowed
        .slice(0, 12)
        .map((id) => `${id} [family=${inferModelFamily(id, undefined, kind)}, tier=${inferModelTier(id, undefined, kind)}]`);
      const extra = allowed.length > 12 ? ` 等共 ${allowed.length} 个` : "";
      modelRows.push(`  - ${kind}（白名单限定）：${shown.join("、")}${extra}`);
    } else if (allowed && allowed.length === 0) {
      modelRows.push(`  - ${kind}：当前未开放可调度模型`);
    } else if (hasProbedCache && cached.length === 0) {
      modelRows.push(`  - ${kind}：未暴露启动前模型清单（派工保持 model 留空，使用其原生当前模型）`);
    }
  }
  if (modelRows.length > 0) {
    lines.push("- 可调度 Model 元数据（family 供跨家族互审与场景分工，tier=flagship/workhorse/fast 供 L1–L4 按难度挂挡）：", ...modelRows);
  }

  const def = pool?.defaultWorker;
  if (def && dispatchableAgents.includes(def.agentKind)) {
    const modelAllowed = def.model ? isModelAllowedInDispatchPool(def.agentKind, def.model, pool) : false;
    const parts = [
      def.agentKind,
      ...(def.model && modelAllowed ? [`model=${def.model}`] : []),
      ...(def.thinking ? [`thinking=${def.thinking}`] : []),
    ];
    lines.push(`- 默认兜底工人（用户与记忆均未指定时采用）：${parts.join(", ")}。`);
  }

  return lines;
}

export interface RelatedHandoffInput {
  id: string;
  title: string;
  agentKind: AgentKind;
  relation?: TopologyRelation;
  summary?: string | null;
  diffStatLines?: readonly string[];
  changedFilesCount?: number;
  diffAdditions?: number;
  diffDeletions?: number;
}

export function extractOneLineConclusion(summary: string | null | undefined, maxChars = 240): string | null {
  if (!summary) return null;
  const firstLine = summary
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return null;
  return firstLine.length > maxChars ? `${firstLine.slice(0, maxChars - 1)}…` : firstLine;
}

/**
 * ADR-0119 §1.2: Host-assembled related task handoff package.
 * Enforces hard compare isolation: when `currentRelation === "compare"`, sibling outputs are strictly omitted.
 */
export function buildRelatedHandoffSection(
  related: readonly RelatedHandoffInput[],
  currentRelation?: TopologyRelation,
): string {
  if (currentRelation === "compare" || related.length === 0) return "";
  const blocks: string[] = ["[前置关联任务交接包（Host 自动装配，仍须以实际工作区文件为准）]"];
  for (const item of related) {
    const diffSummary =
      item.changedFilesCount !== undefined
        ? `（改动 ${item.changedFilesCount} 个文件, +${item.diffAdditions ?? 0}/-${item.diffDeletions ?? 0}）`
        : "";
    blocks.push(`- ${item.id}「${item.title}」(${item.agentKind})${diffSummary}`);
    const conclusion = extractOneLineConclusion(item.summary);
    if (conclusion) {
      blocks.push(`  结论摘要：${conclusion}`);
    }
    if (item.diffStatLines && item.diffStatLines.length > 0) {
      for (const line of item.diffStatLines.slice(0, 16)) {
        blocks.push(`  diff: ${line}`);
      }
      if (item.diffStatLines.length > 16) {
        blocks.push(`  diff: …其余 ${item.diffStatLines.length - 16} 项省略`);
      }
    }
  }
  return blocks.join("\n");
}

/**
 * ADR-0119 §1.2: Seamless continuity prompt when a disconnected/evicted worker session must be recreated in its existing worktree.
 */
export function buildResumeContinuityPrompt(params: {
  itemId: string;
  title: string;
  targetCwd: string;
  branch?: string | null;
  readOnly?: boolean;
  originalTaskPrompt?: string | null;
  previousSummary?: string | null;
  diffStatLines?: readonly string[];
  followUpMessage: string;
}): string {
  const lines: string[] = [
    `[Orbis Bot 会话断线续接 ${params.itemId}「${params.title}」]`,
    `原会话已断开或释放，现已在同一工作目录重建会话：${params.targetCwd}${params.branch ? `（分支：${params.branch}）` : ""}。`,
  ];
  if (params.originalTaskPrompt?.trim()) {
    const clippedGoal = params.originalTaskPrompt.trim().slice(0, 1_200);
    lines.push(`原任务目标：${clippedGoal}${params.originalTaskPrompt.trim().length > 1_200 ? "…" : ""}`);
  }
  const prevConclusion = extractOneLineConclusion(params.previousSummary);
  if (prevConclusion) {
    lines.push(`前序进度摘要：${prevConclusion}`);
  }
  if (params.diffStatLines && params.diffStatLines.length > 0) {
    lines.push("当前工作树已有改动（git diff --stat）：");
    for (const statLine of params.diffStatLines.slice(0, 16)) {
      lines.push(`  ${statLine}`);
    }
  } else {
    lines.push("当前工作树尚无已记录的文件差异，请先核对现场状态。");
  }
  lines.push(
    params.readOnly
      ? "当前仍为只读任务：禁止修改文件，请基于现有工作区直接回答下方追加指令。"
      : "请直接基于当前工作树已有改动继续推进下方追加指令，无需从头重做已完成部分。",
    "",
    params.followUpMessage,
  );
  return lines.join("\n");
}

/**
 * ADR-0119 §1.3: Long-output hard truncation (default 4,000 chars) with on-demand `read_session` handle.
 */
export function truncateWorkerWakeupOutput(
  rawText: string | null | undefined,
  itemId: string,
  maxChars = WORKER_WAKEUP_OUTPUT_MAX_CHARS,
): { text: string; truncated: boolean; originalLength: number } {
  const trimmed = (rawText ?? "").trim();
  if (!trimmed) {
    return { text: "", truncated: false, originalLength: 0 };
  }
  if (trimmed.length <= maxChars) {
    return { text: trimmed, truncated: false, originalLength: trimmed.length };
  }
  const head = trimmed.slice(0, maxChars).trimEnd();
  const suffix = `\n…[输出共 ${trimmed.length} 字符，已截断前 ${maxChars} 字符；如需查看完整输出请按需调用 read_session({ sessionId: "${itemId}" })]`;
  return {
    text: `${head}${suffix}`,
    truncated: true,
    originalLength: trimmed.length,
  };
}

function sanitizeDoingSnippet(raw: string, maxLen = 72): string {
  const oneLine = raw
    .replace(/\r?\n+/g, " ")
    .replace(/(--token(?:\s+|=)|bearer\s+|sk-[a-z0-9_-]{8,}|ghp_[a-z0-9_]{8,})[^\s"']*/gi, "[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  if (!oneLine) return "";
  return oneLine.length > maxLen ? `${oneLine.slice(0, maxLen - 1)}…` : oneLine;
}

/**
 * ADR-0119 §1.3: Extract a lightweight 1-line `doing` summary from live worker tool events to eliminate black-box anxiety.
 */
export function extractDoingActivitySummary(event: RuntimeEvent): string | null {
  if (event.type === "tool.activity") {
    const { toolName, inputSummary, phase } = event.summary;
    if (phase !== "started" && phase !== "running") return null;
    const name = sanitizeDoingSnippet(toolName || "", 40);
    const detail = inputSummary?.text ? sanitizeDoingSnippet(inputSummary.text, 52) : "";
    if (!name && !detail) return null;
    return detail ? `正在执行 ${name || "工具"}: ${detail}` : `正在执行：${name}`;
  }
  if (event.type === "tool.started") {
    const name = sanitizeDoingSnippet(event.toolName || "", 40);
    let detail = "";
    const args = event.arguments;
    if (args && typeof args === "object" && !Array.isArray(args)) {
      const rec = args as Record<string, unknown>;
      const candidate =
        rec.command ?? rec.cmd ?? rec.file_path ?? rec.path ?? rec.filePath ?? rec.pattern ?? rec.query ?? rec.description;
      if (typeof candidate === "string" && candidate.trim()) {
        detail = sanitizeDoingSnippet(candidate, 52);
      }
    }
    if (!name && !detail) return null;
    return detail ? `正在执行 ${name || "工具"}: ${detail}` : `正在执行：${name}`;
  }
  if (event.type === "session.patch") {
    const runningTool = event.live.tools.find((t) => t.state === "started" || t.state === "updated");
    if (!runningTool) return null;
    const name = sanitizeDoingSnippet(runningTool.toolName || "", 40);
    const detail = runningTool.summary?.inputSummary?.text
      ? sanitizeDoingSnippet(runningTool.summary.inputSummary.text, 52)
      : "";
    if (!name && !detail) return null;
    return detail ? `正在执行 ${name || "工具"}: ${detail}` : `正在执行：${name}`;
  }
  return null;
}

export interface CompareGroupProgress {
  isCompare: boolean;
  peers: BotDispatchItem[];
  total: number;
  completed: number;
  failed: number;
  running: number;
  needsYou: number;
  allSettled: boolean;
}

/**
 * Resolves the connected `compare` group for `itemId` so Host can annotate `k/N` progress and batch wakeups until `N/N` settle.
 */
export function findCompareGroupState(
  itemId: string,
  items: readonly BotDispatchItem[],
  itemMeta: Readonly<Record<string, { relatedItemIds?: string[]; relation?: TopologyRelation; queuedDependsOn?: string[] } | undefined>>,
): CompareGroupProgress {
  const byId = new Map(items.map((item) => [item.id, item]));
  if (!byId.has(itemId)) {
    return { isCompare: false, peers: [], total: 0, completed: 0, failed: 0, running: 0, needsYou: 0, allSettled: false };
  }

  const adj = new Map<string, Set<string>>();
  const link = (a: string, b: string) => {
    if (a === b || !byId.has(a) || !byId.has(b)) return;
    if (!adj.has(a)) adj.set(a, new Set());
    if (!adj.has(b)) adj.set(b, new Set());
    adj.get(a)!.add(b);
    adj.get(b)!.add(a);
  };

  for (const item of items) {
    const meta = itemMeta[item.id];
    if (meta?.relation !== "compare" || !meta.relatedItemIds?.length) continue;
    for (const relId of meta.relatedItemIds) {
      link(item.id, relId);
    }
  }

  if (!adj.has(itemId)) {
    return { isCompare: false, peers: [], total: 0, completed: 0, failed: 0, running: 0, needsYou: 0, allSettled: false };
  }

  const visited = new Set<string>([itemId]);
  const queue = [itemId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const next of adj.get(cur) ?? []) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }

  const peers = [...visited]
    .map((id) => byId.get(id)!)
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));

  let completed = 0;
  let failed = 0;
  let running = 0;
  let needsYou = 0;
  for (const p of peers) {
    if (p.status === "completed") completed += 1;
    else if (p.status === "failed") failed += 1;
    else if (p.status === "needs_you") needsYou += 1;
    else running += 1;
  }

  return {
    isCompare: peers.length >= 2,
    peers,
    total: peers.length,
    completed,
    failed,
    running,
    needsYou,
    allSettled: running === 0 && needsYou === 0,
  };
}

export function buildSoftBudgetReminder(params: {
  round?: number;
  activeWorkersCount?: number;
  sessionDispatchesSinceOwnerTurn?: number;
}): string | null {
  const notes: string[] = [];
  if ((params.round ?? 1) >= SOFT_BUDGET_REWORK_ROUNDS) {
    notes.push(
      `当前工人已累计执行 ${params.round} 轮：若连续 2 轮无实质进展或方向有误，建议立即止损重拆，或用 propose_decision 请用户拍板是否继续，避免空转消耗配额。`,
    );
  }
  if ((params.sessionDispatchesSinceOwnerTurn ?? 0) >= SOFT_BUDGET_TURN_DISPATCHES) {
    notes.push(
      `本轮用户请求以来已累计派发 ${params.sessionDispatchesSinceOwnerTurn} 个工人（当前活跃 ${params.activeWorkersCount ?? 0} 个）：请注意配额消耗，非必要不继续扩派，阶段收敛后可向用户确认下一步。`,
    );
  }
  return notes.length > 0 ? `[软预算提醒] ${notes.join(" ")}` : null;
}

export function buildDirectionalWakeupCue(params: {
  failed: boolean;
  readOnly?: boolean;
  relation?: TopologyRelation;
  changedFilesCount?: number;
  autoLaunchedDownstreamIds?: readonly string[];
  cleanableWorktreesCount?: number;
}): string {
  const cleanHint =
    (params.cleanableWorktreesCount ?? 0) >= 3
      ? `（工作台当前有 ${params.cleanableWorktreesCount} 个已结束隔离工作树未清理，已办结任务可顺手调 cleanup_worktree 收尾）`
      : "";
  if (params.failed) {
    return `方向提示：该工人执行失败，请先核查报错原因与现场状态；可精准纠偏返工（send_to_worker），若前提受阻或连续失败请向用户如实汇报${cleanHint}。`;
  }
  if (params.autoLaunchedDownstreamIds && params.autoLaunchedDownstreamIds.length > 0) {
    return `方向提示：Host 已零 Token 自动接力拉起下游依赖任务（${params.autoLaunchedDownstreamIds.join("、")}）；若当前无需用户介入，直接回复 [[SILENT]] 静默等待下游完成${cleanHint}。`;
  }
  if (params.relation === "review") {
    return `方向提示：独立审查已返回结论，请对照原实现工作树的真实 diff 判断：无阻塞问题即可进入验收/汇报，有明确缺陷则调 send_to_worker 让原实现工人精准返修${cleanHint}。`;
  }
  if (params.readOnly) {
    return `方向提示：只读调研已完成，请结合核实到的代码证据形成结论，决定下一步派写工人实施、用 propose_decision 请用户拍板方案，或直接倒金字塔汇报${cleanHint}。`;
  }
  const files = params.changedFilesCount ?? 0;
  if (files > 0) {
    return `方向提示：实现工人已完工（检测到 ${files} 个文件变更），请只读核对真实 Git diff 与测试退出码，决定直接验收汇报、用 send_to_worker 返修，或复用同一 cwd 派跨 family 的 readOnly=true 独立审查${cleanHint}。`;
  }
  return `方向提示：工人已结束本轮但工作树未检测到文件差异，请核实其是否遗漏落盘修改或仅完成了核查，再决定追问返工或向用户汇报${cleanHint}。`;
}

interface ExhaustedCooldownEntry {
  expiresAt: number;
  error: string;
  code: "QUOTA_EXHAUSTED";
  quota: unknown;
  matchedPool?: unknown;
  availableAlternatives: unknown;
}

/**
 * ADR-0119 §1.4: Short-term in-memory anti-blind-retry guard after `QUOTA_EXHAUSTED`.
 * Prevents repeated daemon spawns and futile retries against the exact same exhausted pool/account.
 */
export class QuotaExhaustedCooldownTracker {
  readonly #entries = new Map<string, ExhaustedCooldownEntry>();
  readonly #cooldownMs: number;
  readonly #now: () => number;

  constructor(options?: { cooldownMs?: number; now?: () => number }) {
    this.#cooldownMs = options?.cooldownMs ?? DEFAULT_QUOTA_EXHAUSTED_COOLDOWN_MS;
    this.#now = options?.now ?? (() => Date.now());
  }

  #key(agentKind: AgentKind, requestedModel?: string): string {
    return `${agentKind}::${(requestedModel ?? "*").trim().toLowerCase()}`;
  }

  record(
    agentKind: AgentKind,
    requestedModel: string | undefined,
    payload: {
      error: string;
      quota: unknown;
      matchedPool?: unknown;
      availableAlternatives: unknown;
      resetsAt?: number | null;
    },
  ): void {
    const now = this.#now();
    const untilReset =
      typeof payload.resetsAt === "number" && payload.resetsAt > now
        ? Math.min(this.#cooldownMs, payload.resetsAt - now)
        : this.#cooldownMs;
    if (untilReset <= 0) return;
    this.#entries.set(this.#key(agentKind, requestedModel), {
      expiresAt: now + untilReset,
      code: "QUOTA_EXHAUSTED",
      error: payload.error,
      quota: payload.quota,
      ...(payload.matchedPool !== undefined ? { matchedPool: payload.matchedPool } : {}),
      availableAlternatives: payload.availableAlternatives,
    });
  }

  check(agentKind: AgentKind, requestedModel?: string): Omit<ExhaustedCooldownEntry, "expiresAt"> | null {
    const now = this.#now();
    for (const k of [this.#key(agentKind, requestedModel), this.#key(agentKind, undefined)]) {
      const hit = this.#entries.get(k);
      if (!hit) continue;
      if (hit.expiresAt <= now) {
        this.#entries.delete(k);
        continue;
      }
      // A wildcard block (`agentKind::*`) blocks all models on that agent; a model-specific block only blocks that model.
      if (k.endsWith("::*") || k === this.#key(agentKind, requestedModel)) {
        return {
          code: hit.code,
          error: `${hit.error}（短时防盲重试已生效：请勿重复拉起同一已耗尽引擎/模型池，请改用 availableAlternatives 或调用 propose_decision 请用户确认切流）`,
          quota: hit.quota,
          ...(hit.matchedPool !== undefined ? { matchedPool: hit.matchedPool } : {}),
          availableAlternatives: hit.availableAlternatives,
        };
      }
    }
    return null;
  }

  clearAgent(agentKind: AgentKind): void {
    const prefix = `${agentKind}::`;
    for (const key of this.#entries.keys()) {
      if (key.startsWith(prefix)) this.#entries.delete(key);
    }
  }

  clearAll(): void {
    this.#entries.clear();
  }
}
