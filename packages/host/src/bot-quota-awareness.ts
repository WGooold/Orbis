import type {
  AgentKind,
  SubscriptionQuota,
  SubscriptionQuotaPool,
  SubscriptionQuotaWindow,
} from "@orbis/protocol";

export type SubscriptionQuotaAgentKind =
  | "codex"
  | "claude"
  | "agy"
  | "pi"
  | "opencode"
  | "hermes"
  | "openclaw";

export const SUBSCRIPTION_QUOTA_AGENTS: readonly SubscriptionQuotaAgentKind[] = [
  "codex",
  "claude",
  "agy",
  "pi",
  "opencode",
  "hermes",
  "openclaw",
];

export const LOW_QUOTA_THRESHOLD_PERCENT = 20;
export const DEFAULT_QUOTA_OK_TTL_MS = 90_000;
export const DEFAULT_QUOTA_ERROR_TTL_MS = 20_000;
export const DEFAULT_QUOTA_QUERY_TIMEOUT_MS = 2_800;
export const DEFAULT_AGY_QUOTA_QUERY_TIMEOUT_MS = 12_000;

export type QuotaHealthLevel = "ok" | "low" | "exhausted" | "unknown";

export type BotQuotaQueryFn = (args?: {
  agentKind?: SubscriptionQuotaAgentKind;
  includeStandby?: boolean;
}) => Promise<unknown>;

export interface RawStandbyAccountQuotaItem {
  accountId: string;
  label: string;
  upstreamProvider?: string;
  sameUpstream?: boolean;
  status: "ok" | "unavailable" | "error" | "not_probed";
  quota?: SubscriptionQuota;
  error?: string;
}

export interface RawSubscriptionQuotaResultItem {
  agentKind: SubscriptionQuotaAgentKind;
  providerId?: string;
  providerName?: string;
  activeAccountId?: string;
  activeAccountLabel?: string;
  upstreamProvider?: string;
  status: "ok" | "unavailable" | "error";
  quota?: SubscriptionQuota;
  error?: string;
  standbyAccountCount?: number;
  standbyAccounts?: readonly RawStandbyAccountQuotaItem[];
}

export interface EvaluatedPoolQuota {
  id: string;
  label: string;
  level: QuotaHealthLevel;
  minRemainingPercent: number | null;
  strictestWindow: "five_hour" | "seven_day" | null;
  resetsAt: number | null;
  windows: readonly SubscriptionQuotaWindow[];
}

export interface EvaluatedStandbyAccountQuota {
  accountId: string;
  label: string;
  upstreamProvider?: string;
  sameUpstream: boolean;
  status: "ok" | "unavailable" | "error" | "not_probed";
  error?: string;
  quota?: SubscriptionQuota;
  level: QuotaHealthLevel;
  exhausted: boolean;
  hasWarning: boolean;
  partiallyExhausted: boolean;
  minRemainingPercent: number | null;
  strictestWindow: "five_hour" | "seven_day" | null;
  resetsAt: number | null;
  windows: readonly SubscriptionQuotaWindow[];
  pools?: readonly EvaluatedPoolQuota[];
  availablePools?: readonly EvaluatedPoolQuota[];
}

export interface EvaluatedAgentQuota {
  agentKind: SubscriptionQuotaAgentKind;
  status: "ok" | "unavailable" | "error";
  checkedAt: number;
  providerId?: string;
  providerName?: string;
  activeAccountId?: string;
  activeAccountLabel?: string;
  upstreamProvider?: string;
  error?: string;
  quota?: SubscriptionQuota;
  level: QuotaHealthLevel;
  /** True only when confirmed remainingPercent <= 0 blocks all subscription models on this agent. */
  exhausted: boolean;
  /** True when any window or pool is <= 20% (including partial pool exhaustion). */
  hasWarning: boolean;
  /** True when >=1 pool is <= 0% while >=1 other pool still has remaining quota > 0%. */
  partiallyExhausted: boolean;
  minRemainingPercent: number | null;
  strictestWindow: "five_hour" | "seven_day" | null;
  resetsAt: number | null;
  windows: readonly SubscriptionQuotaWindow[];
  pools?: readonly EvaluatedPoolQuota[];
  exhaustedPools?: readonly EvaluatedPoolQuota[];
  lowPools?: readonly EvaluatedPoolQuota[];
  availablePools?: readonly EvaluatedPoolQuota[];
  standbyAccountCount: number;
  standbyAccounts?: readonly EvaluatedStandbyAccountQuota[];
  availableStandbyAccounts?: readonly EvaluatedStandbyAccountQuota[];
}

export interface CompactWindowQuotaSummary {
  name: "five_hour" | "seven_day";
  remainingPercent: number | null;
  resetsAt: number | null;
  resetsAtIso: string | null;
}

export interface CompactPoolQuotaSummary {
  id: string;
  label: string;
  level: QuotaHealthLevel;
  minRemainingPercent: number | null;
  resetsAt: number | null;
  resetsAtIso: string | null;
  windows: CompactWindowQuotaSummary[];
}

export interface CompactStandbyAccountSummary {
  accountId: string;
  label: string;
  upstreamProvider?: string;
  sameUpstream: boolean;
  status: "ok" | "unavailable" | "error" | "not_probed";
  level: QuotaHealthLevel;
  exhausted: boolean;
  partiallyExhausted?: boolean;
  minRemainingPercent: number | null;
  resetsAt: number | null;
  resetsAtIso: string | null;
  pools?: CompactPoolQuotaSummary[];
  error?: string;
}

export interface CompactQuotaSummary {
  agentKind: SubscriptionQuotaAgentKind;
  status: "ok" | "unavailable" | "error";
  level: QuotaHealthLevel;
  exhausted: boolean;
  partiallyExhausted?: boolean;
  providerName?: string;
  activeAccountId?: string;
  activeAccountLabel?: string;
  upstreamProvider?: string;
  minRemainingPercent: number | null;
  resetsAt: number | null;
  resetsAtIso: string | null;
  windows?: CompactWindowQuotaSummary[];
  pools?: CompactPoolQuotaSummary[];
  standbyAccountCount?: number;
  standbyAccounts?: CompactStandbyAccountSummary[];
  availableStandbyAccounts?: CompactStandbyAccountSummary[];
  warning?: string;
  error?: string;
}

export interface QuotaAlternativeOption {
  kind: "standby_account" | "agy_pool" | "agent";
  agentKind: AgentKind;
  accountId?: string;
  accountLabel?: string;
  upstreamProvider?: string;
  sameUpstream?: boolean;
  poolId?: string;
  poolLabel?: string;
  minRemainingPercent?: number | null;
  summary: string;
}

export type DispatchQuotaDecision =
  | {
      action: "allow";
      quota?: CompactQuotaSummary;
      quotaWarning?: string;
    }
  | {
      action: "block";
      code: "QUOTA_EXHAUSTED";
      error: string;
      quota: CompactQuotaSummary;
      matchedPool?: CompactPoolQuotaSummary;
      availableAlternatives: QuotaAlternativeOption[];
    };

export interface BotQuotaCacheOptions {
  okTtlMs?: number;
  errorTtlMs?: number;
  timeoutMs?: number;
  now?: () => number;
}

const AGENT_DISPLAY_LABELS: Record<SubscriptionQuotaAgentKind, string> = {
  codex: "Codex",
  claude: "Claude Code",
  agy: "Antigravity (AGY)",
  pi: "Pi",
  opencode: "OpenCode",
  hermes: "Hermes",
  openclaw: "OpenClaw",
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isSubscriptionQuotaAgentKind(value: unknown): value is SubscriptionQuotaAgentKind {
  return (
    value === "codex" ||
    value === "claude" ||
    value === "agy" ||
    value === "pi" ||
    value === "opencode" ||
    value === "hermes" ||
    value === "openclaw"
  );
}

export function subscriptionQuotaKindForAgent(kind: AgentKind): SubscriptionQuotaAgentKind | null {
  if (kind === "codex" || kind === "codexDesktop") return "codex";
  if (kind === "claude") return "claude";
  if (kind === "agy" || kind === "agyDesktop") return "agy";
  if (kind === "pi") return "pi";
  if (kind === "opencode") return "opencode";
  if (kind === "hermes") return "hermes";
  if (kind === "openclaw") return "openclaw";
  return null;
}

export function dispatchableSubscriptionAgents(
  dispatchable: readonly AgentKind[],
): SubscriptionQuotaAgentKind[] {
  const present = new Set<SubscriptionQuotaAgentKind>();
  for (const kind of dispatchable) {
    const mapped = subscriptionQuotaKindForAgent(kind);
    if (mapped) present.add(mapped);
  }
  return SUBSCRIPTION_QUOTA_AGENTS.filter((k) => present.has(k));
}

export function formatQuotaResetTime(resetsAt: number | null | undefined): string | null {
  if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt) || resetsAt <= 0) {
    return null;
  }
  return new Date(resetsAt).toISOString().replace(".000Z", "Z");
}

function windowLabel(name: "five_hour" | "seven_day"): string {
  return name === "five_hour" ? "5h" : "7d";
}

function formatPercent(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "未知";
  return `${Math.round(value * 100) / 100}%`;
}

export function evaluateQuotaWindows(windows: readonly SubscriptionQuotaWindow[]): {
  level: QuotaHealthLevel;
  minRemainingPercent: number | null;
  strictestWindow: "five_hour" | "seven_day" | null;
  resetsAt: number | null;
} {
  const valid = windows.filter(
    (w): w is SubscriptionQuotaWindow & { remainingPercent: number } =>
      typeof w.remainingPercent === "number" && Number.isFinite(w.remainingPercent),
  );
  if (valid.length === 0) {
    return { level: "unknown", minRemainingPercent: null, strictestWindow: null, resetsAt: null };
  }
  const exhausted = valid.filter((w) => w.remainingPercent <= 0);
  if (exhausted.length > 0) {
    // If multiple windows are at 0%, quota only recovers once the latest exhausted window resets.
    let chosen = exhausted[0]!;
    for (const candidate of exhausted.slice(1)) {
      if (
        candidate.resetsAt !== null &&
        (chosen.resetsAt === null || candidate.resetsAt > chosen.resetsAt)
      ) {
        chosen = candidate;
      }
    }
    return {
      level: "exhausted",
      minRemainingPercent: 0,
      strictestWindow: chosen.name,
      resetsAt: chosen.resetsAt,
    };
  }

  let strictest = valid[0]!;
  for (const candidate of valid.slice(1)) {
    if (candidate.remainingPercent < strictest.remainingPercent) {
      strictest = candidate;
    }
  }
  return {
    level: strictest.remainingPercent <= LOW_QUOTA_THRESHOLD_PERCENT ? "low" : "ok",
    minRemainingPercent: strictest.remainingPercent,
    strictestWindow: strictest.name,
    resetsAt: strictest.resetsAt,
  };
}

function evaluatePool(pool: SubscriptionQuotaPool): EvaluatedPoolQuota {
  const evaluated = evaluateQuotaWindows(pool.windows);
  return {
    id: pool.id,
    label: pool.label,
    level: evaluated.level,
    minRemainingPercent: evaluated.minRemainingPercent,
    strictestWindow: evaluated.strictestWindow,
    resetsAt: evaluated.resetsAt,
    windows: pool.windows,
  };
}

function evaluateQuotaPayload(quota: SubscriptionQuota): {
  level: QuotaHealthLevel;
  exhausted: boolean;
  hasWarning: boolean;
  partiallyExhausted: boolean;
  minRemainingPercent: number | null;
  strictestWindow: "five_hour" | "seven_day" | null;
  resetsAt: number | null;
  windows: readonly SubscriptionQuotaWindow[];
  pools?: readonly EvaluatedPoolQuota[];
  exhaustedPools?: readonly EvaluatedPoolQuota[];
  lowPools?: readonly EvaluatedPoolQuota[];
  availablePools?: readonly EvaluatedPoolQuota[];
} {
  if (Array.isArray(quota.pools) && quota.pools.length > 0) {
    const pools = quota.pools.map(evaluatePool);
    const knownPools = pools.filter((p) => p.level !== "unknown");
    const exhaustedPools = knownPools.filter((p) => p.level === "exhausted");
    const lowPools = knownPools.filter((p) => p.level === "low");
    const availablePools = knownPools.filter((p) => p.level === "ok" || p.level === "low");
    const allExhausted = knownPools.length > 0 && exhaustedPools.length === knownPools.length;
    const partiallyExhausted = exhaustedPools.length > 0 && availablePools.length > 0;
    const hasWarning = exhaustedPools.length > 0 || lowPools.length > 0;

    let level: QuotaHealthLevel = "unknown";
    if (knownPools.length > 0) {
      level = allExhausted ? "exhausted" : hasWarning ? "low" : "ok";
    }

    const numericMins = knownPools
      .map((p) => p.minRemainingPercent)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    const minRemainingPercent = numericMins.length > 0 ? Math.min(...numericMins) : null;

    let resetsAt: number | null = null;
    let strictestWindow: "five_hour" | "seven_day" | null = null;
    if (allExhausted) {
      const withReset = exhaustedPools.filter((p) => p.resetsAt !== null);
      withReset.sort((a, b) => a.resetsAt! - b.resetsAt!);
      const earliest = withReset[0] ?? exhaustedPools[0];
      resetsAt = earliest?.resetsAt ?? null;
      strictestWindow = earliest?.strictestWindow ?? null;
    } else if (exhaustedPools.length > 0) {
      resetsAt = exhaustedPools[0]!.resetsAt;
      strictestWindow = exhaustedPools[0]!.strictestWindow;
    } else if (lowPools.length > 0) {
      const sortedLow = [...lowPools].sort(
        (a, b) => (a.minRemainingPercent ?? 100) - (b.minRemainingPercent ?? 100),
      );
      resetsAt = sortedLow[0]!.resetsAt;
      strictestWindow = sortedLow[0]!.strictestWindow;
    }

    return {
      level,
      exhausted: allExhausted,
      hasWarning,
      partiallyExhausted,
      minRemainingPercent,
      strictestWindow,
      resetsAt,
      windows: quota.windows,
      pools,
      exhaustedPools,
      lowPools,
      availablePools,
    };
  }

  const winEval = evaluateQuotaWindows(quota.windows);
  return {
    level: winEval.level,
    exhausted: winEval.level === "exhausted",
    hasWarning: winEval.level === "exhausted" || winEval.level === "low",
    partiallyExhausted: false,
    minRemainingPercent: winEval.minRemainingPercent,
    strictestWindow: winEval.strictestWindow,
    resetsAt: winEval.resetsAt,
    windows: quota.windows,
  };
}

export function evaluateStandbyAccountQuota(
  item: RawStandbyAccountQuotaItem,
): EvaluatedStandbyAccountQuota {
  const base = {
    accountId: item.accountId,
    label: item.label,
    ...(item.upstreamProvider !== undefined ? { upstreamProvider: item.upstreamProvider } : {}),
    sameUpstream: item.sameUpstream !== false,
    status: item.status,
    ...(item.error !== undefined ? { error: item.error } : {}),
  };

  if (item.status !== "ok" || !item.quota) {
    return {
      ...base,
      level: "unknown",
      exhausted: false,
      hasWarning: false,
      partiallyExhausted: false,
      minRemainingPercent: null,
      strictestWindow: null,
      resetsAt: null,
      windows: [],
    };
  }

  const evaluated = evaluateQuotaPayload(item.quota);
  return {
    ...base,
    quota: item.quota,
    level: evaluated.level,
    exhausted: evaluated.exhausted,
    hasWarning: evaluated.hasWarning,
    partiallyExhausted: evaluated.partiallyExhausted,
    minRemainingPercent: evaluated.minRemainingPercent,
    strictestWindow: evaluated.strictestWindow,
    resetsAt: evaluated.resetsAt,
    windows: evaluated.windows,
    ...(evaluated.pools ? { pools: evaluated.pools } : {}),
    ...(evaluated.availablePools ? { availablePools: evaluated.availablePools } : {}),
  };
}

export function evaluateAgentQuota(
  item: RawSubscriptionQuotaResultItem,
  fallbackCheckedAt = Date.now(),
): EvaluatedAgentQuota {
  const checkedAt =
    typeof item.quota?.checkedAt === "number" && Number.isFinite(item.quota.checkedAt)
      ? item.quota.checkedAt
      : fallbackCheckedAt;
  const standbyAccounts = item.standbyAccounts?.map(evaluateStandbyAccountQuota);
  const availableStandbyAccounts = standbyAccounts?.filter(
    (s) => s.status === "ok" && !s.exhausted,
  );
  const standbyAccountCount =
    typeof item.standbyAccountCount === "number" && Number.isFinite(item.standbyAccountCount)
      ? Math.max(0, Math.floor(item.standbyAccountCount))
      : standbyAccounts?.length ?? 0;

  const baseOptional = {
    ...(item.providerId !== undefined ? { providerId: item.providerId } : {}),
    ...(item.providerName !== undefined ? { providerName: item.providerName } : {}),
    ...(item.activeAccountId !== undefined ? { activeAccountId: item.activeAccountId } : {}),
    ...(item.activeAccountLabel !== undefined ? { activeAccountLabel: item.activeAccountLabel } : {}),
    ...(item.upstreamProvider !== undefined ? { upstreamProvider: item.upstreamProvider } : {}),
    ...(item.error !== undefined ? { error: item.error } : {}),
    standbyAccountCount,
    ...(standbyAccounts && standbyAccounts.length > 0 ? { standbyAccounts } : {}),
    ...(availableStandbyAccounts && availableStandbyAccounts.length > 0
      ? { availableStandbyAccounts }
      : {}),
  };

  if (item.status !== "ok" || !item.quota) {
    return {
      agentKind: item.agentKind,
      status: item.status,
      checkedAt,
      ...baseOptional,
      level: "unknown",
      exhausted: false,
      hasWarning: false,
      partiallyExhausted: false,
      minRemainingPercent: null,
      strictestWindow: null,
      resetsAt: null,
      windows: [],
    };
  }

  const evaluated = evaluateQuotaPayload(item.quota);
  return {
    agentKind: item.agentKind,
    status: "ok",
    checkedAt,
    ...baseOptional,
    quota: item.quota,
    ...evaluated,
  };
}

function is3pPool(pool: Pick<EvaluatedPoolQuota, "id" | "label">): boolean {
  const id = pool.id.toLowerCase();
  const label = pool.label.toLowerCase();
  return id === "3p" || id.startsWith("3p-") || /\b3p\b|claude|gpt|anthropic|openai/.test(label);
}

function isCarbonPool(pool: Pick<EvaluatedPoolQuota, "id" | "label">): boolean {
  const id = pool.id.toLowerCase();
  const label = pool.label.toLowerCase();
  return id === "gemini-carbon" || id.startsWith("gemini-carbon-") || id.includes("carbon") || label.includes("carbon");
}

function isArgonPool(pool: Pick<EvaluatedPoolQuota, "id" | "label">): boolean {
  const id = pool.id.toLowerCase();
  const label = pool.label.toLowerCase();
  return id === "gemini-argon" || id.startsWith("gemini-argon-") || id.includes("argon") || label.includes("argon");
}

function isGeminiPool(pool: Pick<EvaluatedPoolQuota, "id" | "label">): boolean {
  if (is3pPool(pool)) return false;
  const id = pool.id.toLowerCase();
  const label = pool.label.toLowerCase();
  return id === "gemini" || id.startsWith("gemini-") || label.includes("gemini");
}

function is3pModelIdentifier(normModel: string): boolean {
  if (/claude|sonnet|opus|haiku|anthropic|gpt|chatgpt|openai/.test(normModel)) return true;
  return /(?:^|[-_/:.\s])(?:3p|o1|o3|o4)(?:$|[-_/:.\s]|mini|pro|high)/.test(normModel);
}

/**
 * Maps an Antigravity model identifier (such as `gemini-carbon-pro`, `gemini-argon`,
 * `gemini-4-neon`, `claude-sonnet-4-5`, `gpt-5`, `o3`) onto the relevant quota pool(s).
 */
export function resolveAgyTargetPools(
  model: string | null | undefined,
  pools: readonly EvaluatedPoolQuota[],
): { matched: EvaluatedPoolQuota[]; deterministic: boolean } {
  const norm = typeof model === "string" ? model.trim().toLowerCase() : "";
  if (!norm || pools.length === 0) {
    return { matched: [], deterministic: false };
  }

  const exact = pools.filter(
    (p) => p.id.toLowerCase() === norm || p.label.toLowerCase() === norm,
  );
  if (exact.length > 0) {
    return { matched: exact, deterministic: true };
  }

  if (is3pModelIdentifier(norm)) {
    const matched = pools.filter(is3pPool);
    return { matched, deterministic: matched.length > 0 };
  }

  const hasSplitGeminiSubpools = pools.some((p) => isCarbonPool(p) || isArgonPool(p));

  if (norm.includes("carbon")) {
    const carbon = pools.filter(isCarbonPool);
    if (carbon.length > 0) return { matched: carbon, deterministic: true };
    if (!hasSplitGeminiSubpools) {
      const unified = pools.filter(isGeminiPool);
      if (unified.length === 1) return { matched: unified, deterministic: true };
    }
    return { matched: [], deterministic: false };
  }

  if (norm.includes("argon")) {
    const argon = pools.filter(isArgonPool);
    if (argon.length > 0) return { matched: argon, deterministic: true };
    if (!hasSplitGeminiSubpools) {
      const unified = pools.filter(isGeminiPool);
      if (unified.length === 1) return { matched: unified, deterministic: true };
    }
    return { matched: [], deterministic: false };
  }

  if (/gemini|neon/.test(norm)) {
    const geminiPools = pools.filter(isGeminiPool);
    if (geminiPools.length === 1) {
      return { matched: geminiPools, deterministic: true };
    }
    if (geminiPools.length > 1) {
      return { matched: geminiPools, deterministic: false };
    }
  }

  return { matched: [], deterministic: false };
}

function formatWindowsInline(windows: readonly SubscriptionQuotaWindow[]): string {
  const parts: string[] = [];
  for (const w of windows) {
    if (w.remainingPercent === null) continue;
    const tag =
      w.remainingPercent <= 0
        ? " [额度已耗尽]"
        : w.remainingPercent <= LOW_QUOTA_THRESHOLD_PERCENT
          ? " [额度不足]"
          : "";
    const resetIso = formatQuotaResetTime(w.resetsAt);
    const resetSuffix =
      resetIso && w.remainingPercent <= LOW_QUOTA_THRESHOLD_PERCENT ? `（重置 ${resetIso}）` : "";
    parts.push(`${windowLabel(w.name)} 剩余 ${formatPercent(w.remainingPercent)}${tag}${resetSuffix}`);
  }
  return parts.length > 0 ? parts.join(" / ") : "未报告百分比";
}

function formatPoolBrief(pool: EvaluatedPoolQuota): string {
  const badge =
    pool.level === "exhausted"
      ? " [额度已耗尽]"
      : pool.level === "low"
        ? " [额度不足]"
        : "";
  return `${pool.label}（id=${pool.id}）${badge}：${formatWindowsInline(pool.windows)}`;
}

function formatStandbyBrief(agentKind: SubscriptionQuotaAgentKind, s: EvaluatedStandbyAccountQuota): string {
  const scopePrefix =
    s.upstreamProvider && !s.sameUpstream
      ? `跨上游 ${s.upstreamProvider} · `
      : "";
  if (s.pools && s.pools.length > 0) {
    const availPools = (s.availablePools ?? []).map(
      (p) => `${p.label} ${formatPercent(p.minRemainingPercent)}`,
    );
    return `${scopePrefix}${s.label}（accountId=${s.accountId}，可用池：${availPools.join("、") || formatPercent(s.minRemainingPercent)}）`;
  }
  const lowBadge = s.level === "low" ? " [额度不足]" : "";
  return `${scopePrefix}${s.label}（accountId=${s.accountId}，最低剩余 ${formatPercent(s.minRemainingPercent)}${lowBadge}）`;
}

export function formatAgentQuotaWarning(entry: EvaluatedAgentQuota): string | undefined {
  const label = AGENT_DISPLAY_LABELS[entry.agentKind];
  const standbySuffix =
    entry.availableStandbyAccounts && entry.availableStandbyAccounts.length > 0
      ? ` 可切换备用订阅：${entry.availableStandbyAccounts.map((s) => formatStandbyBrief(entry.agentKind, s)).join("、")}（须经用户确认后调 switch_subscription_account）。`
      : "";

  if (entry.status !== "ok") {
    if (entry.availableStandbyAccounts && entry.availableStandbyAccounts.length > 0) {
      return `${label} 当前未激活可查配额的官方订阅（${entry.error ?? "非官方订阅"}），但存在可用备用订阅：${entry.availableStandbyAccounts.map((s) => formatStandbyBrief(entry.agentKind, s)).join("、")}。`;
    }
    return undefined;
  }
  if (!entry.hasWarning) return undefined;

  if (entry.pools && entry.pools.length > 0) {
    const exhausted = entry.exhaustedPools ?? [];
    const low = entry.lowPools ?? [];
    const available = entry.availablePools ?? [];
    if (entry.exhausted) {
      const detail = exhausted.map(formatPoolBrief).join("；");
      return `${label} [额度已耗尽]：全部模型池已耗尽（${detail}）。${standbySuffix}`;
    }
    const warningParts = [...exhausted, ...low].map(formatPoolBrief).join("；");
    const availParts = available
      .filter((p) => p.level === "ok")
      .map((p) => `${p.label}（id=${p.id}，最低剩余 ${formatPercent(p.minRemainingPercent)}）`)
      .join("、");
    return `${label}${exhausted.length > 0 ? " [部分模型池额度已耗尽]" : " [额度不足]"}：${warningParts}${
      availParts ? `；仍可用充足池：${availParts}` : ""
    }。${standbySuffix}`;
  }

  const badge = entry.exhausted ? "[额度已耗尽]" : "[额度不足]";
  return `${label} ${badge}：${formatWindowsInline(entry.windows)}。${standbySuffix}`;
}

function toCompactWindow(w: SubscriptionQuotaWindow): CompactWindowQuotaSummary {
  return {
    name: w.name,
    remainingPercent: w.remainingPercent,
    resetsAt: w.resetsAt,
    resetsAtIso: formatQuotaResetTime(w.resetsAt),
  };
}

function toCompactPool(p: EvaluatedPoolQuota): CompactPoolQuotaSummary {
  return {
    id: p.id,
    label: p.label,
    level: p.level,
    minRemainingPercent: p.minRemainingPercent,
    resetsAt: p.resetsAt,
    resetsAtIso: formatQuotaResetTime(p.resetsAt),
    windows: p.windows.map(toCompactWindow),
  };
}

function toCompactStandby(s: EvaluatedStandbyAccountQuota): CompactStandbyAccountSummary {
  return {
    accountId: s.accountId,
    label: s.label,
    ...(s.upstreamProvider ? { upstreamProvider: s.upstreamProvider } : {}),
    sameUpstream: s.sameUpstream,
    status: s.status,
    level: s.level,
    exhausted: s.exhausted,
    ...(s.partiallyExhausted ? { partiallyExhausted: true } : {}),
    minRemainingPercent: s.minRemainingPercent,
    resetsAt: s.resetsAt,
    resetsAtIso: formatQuotaResetTime(s.resetsAt),
    ...(s.pools ? { pools: s.pools.map(toCompactPool) } : {}),
    ...(s.error ? { error: s.error } : {}),
  };
}

export function toCompactQuotaSummary(entry: EvaluatedAgentQuota): CompactQuotaSummary {
  const warning = formatAgentQuotaWarning(entry);
  return {
    agentKind: entry.agentKind,
    status: entry.status,
    level: entry.level,
    exhausted: entry.exhausted,
    ...(entry.partiallyExhausted ? { partiallyExhausted: true } : {}),
    ...(entry.providerName ? { providerName: entry.providerName } : {}),
    ...(entry.activeAccountId ? { activeAccountId: entry.activeAccountId } : {}),
    ...(entry.activeAccountLabel ? { activeAccountLabel: entry.activeAccountLabel } : {}),
    ...(entry.upstreamProvider ? { upstreamProvider: entry.upstreamProvider } : {}),
    minRemainingPercent: entry.minRemainingPercent,
    resetsAt: entry.resetsAt,
    resetsAtIso: formatQuotaResetTime(entry.resetsAt),
    ...(entry.status === "ok" ? { windows: entry.windows.map(toCompactWindow) } : {}),
    ...(entry.pools ? { pools: entry.pools.map(toCompactPool) } : {}),
    ...(entry.standbyAccountCount > 0 ? { standbyAccountCount: entry.standbyAccountCount } : {}),
    ...(entry.standbyAccounts ? { standbyAccounts: entry.standbyAccounts.map(toCompactStandby) } : {}),
    ...(entry.availableStandbyAccounts
      ? { availableStandbyAccounts: entry.availableStandbyAccounts.map(toCompactStandby) }
      : {}),
    ...(warning ? { warning } : {}),
    ...(entry.error ? { error: entry.error } : {}),
  };
}

export function isAgentExhaustedForDispatch(
  agentKind: AgentKind,
  requestedModel: string | null | undefined,
  quotasByKind: ReadonlyMap<SubscriptionQuotaAgentKind, EvaluatedAgentQuota>,
  confirmedDefaultModel?: string,
): boolean {
  const qk = subscriptionQuotaKindForAgent(agentKind);
  if (!qk) return false;
  const entry = quotasByKind.get(qk);
  if (!entry || entry.status !== "ok") return false;
  if (entry.exhausted) return true;
  if (qk === "agy" && entry.pools && entry.pools.length > 0) {
    const effectiveModel =
      typeof requestedModel === "string" && requestedModel.trim()
        ? requestedModel.trim()
        : typeof confirmedDefaultModel === "string" && confirmedDefaultModel.trim()
          ? confirmedDefaultModel.trim()
          : undefined;
    if (effectiveModel) {
      const { matched } = resolveAgyTargetPools(effectiveModel, entry.pools);
      const known = matched.filter((p) => p.level !== "unknown");
      if (known.length > 0 && known.every((p) => p.level === "exhausted")) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Picks the best default worker agent when `args.agentKind` is omitted:
 * 1) Excludes completely exhausted agents (unless every candidate is exhausted).
 * 2) Prefers agents without partial pool exhaustion over partially-exhausted Antigravity when no model is pinned.
 * 3) Preserves `preferredOrder` (`PREFERRED_WORKER_AGENTS`) within each tier.
 */
export function selectWorkerAgentWithQuota(
  requested: AgentKind | undefined,
  available: readonly AgentKind[],
  preferredOrder: readonly AgentKind[],
  quotasByKind: ReadonlyMap<SubscriptionQuotaAgentKind, EvaluatedAgentQuota>,
  requestedModel?: string | null,
): AgentKind | null {
  if (requested !== undefined) {
    return available.includes(requested) ? requested : null;
  }
  if (available.length === 0) return null;

  const nonExhausted = available.filter(
    (k) => !isAgentExhaustedForDispatch(k, requestedModel, quotasByKind),
  );
  const candidates = nonExhausted.length > 0 ? nonExhausted : available;

  const isPartialUnpinnedAgy = (k: AgentKind) => {
    if (k !== "agy" || (typeof requestedModel === "string" && requestedModel.trim())) return false;
    return quotasByKind.get("agy")?.partiallyExhausted === true;
  };

  const fullCandidates = candidates.filter((k) => !isPartialUnpinnedAgy(k));
  const tier = fullCandidates.length > 0 ? fullCandidates : candidates;

  for (const preferred of preferredOrder) {
    if (tier.includes(preferred)) return preferred;
  }
  return tier[0] ?? null;
}

function buildStandbyAlternativesForAgent(
  targetAgentKind: AgentKind,
  targetEntry: EvaluatedAgentQuota,
  effectiveModel?: string,
): QuotaAlternativeOption[] {
  const out: QuotaAlternativeOption[] = [];
  const standbys = targetEntry.availableStandbyAccounts ?? [];
  for (const s of standbys) {
    if (targetAgentKind === "agy" && effectiveModel && s.pools && s.pools.length > 0) {
      const { matched } = resolveAgyTargetPools(effectiveModel, s.pools);
      const known = matched.filter((p) => p.level !== "unknown");
      if (known.length > 0 && known.every((p) => p.level === "exhausted")) {
        continue;
      }
      if (known.length > 0) {
        const bestPool = known.find((p) => p.level !== "exhausted") ?? known[0]!;
        const lowNote = bestPool.level === "low" ? " [额度不足]" : "";
        out.push({
          kind: "standby_account",
          agentKind: targetAgentKind,
          accountId: s.accountId,
          accountLabel: s.label,
          sameUpstream: true,
          poolId: bestPool.id,
          poolLabel: bestPool.label,
          minRemainingPercent: bestPool.minRemainingPercent,
          summary: `${targetAgentKind} 备用账号 ${s.label}（accountId=${s.accountId}，池 ${bestPool.label} 剩余 ${formatPercent(bestPool.minRemainingPercent)}${lowNote}）`,
        });
        continue;
      }
    }

    const kindDesc =
      s.upstreamProvider && !s.sameUpstream
        ? `${targetAgentKind} 跨上游订阅 ${s.upstreamProvider} · ${s.label}`
        : `${targetAgentKind} 备用账号 ${s.label}`;
    const lowNote = s.level === "low" ? " [额度不足]" : "";
    out.push({
      kind: "standby_account",
      agentKind: targetAgentKind,
      accountId: s.accountId,
      accountLabel: s.label,
      ...(s.upstreamProvider ? { upstreamProvider: s.upstreamProvider } : {}),
      sameUpstream: s.sameUpstream,
      minRemainingPercent: s.minRemainingPercent,
      summary: `${kindDesc}（accountId=${s.accountId}，最低剩余 ${formatPercent(s.minRemainingPercent)}${lowNote}）`,
    });
  }
  return out;
}

function buildAvailableAlternatives(
  targetAgentKind: AgentKind,
  targetEntry: EvaluatedAgentQuota,
  dispatchableAgents: readonly AgentKind[],
  quotasByKind: ReadonlyMap<SubscriptionQuotaAgentKind, EvaluatedAgentQuota>,
  effectiveModel?: string,
): QuotaAlternativeOption[] {
  const alternatives: QuotaAlternativeOption[] = [
    ...buildStandbyAlternativesForAgent(targetAgentKind, targetEntry, effectiveModel),
  ];

  if (targetAgentKind === "agy" && targetEntry.availablePools && targetEntry.availablePools.length > 0) {
    for (const pool of targetEntry.availablePools) {
      const lowNote = pool.level === "low" ? " [额度不足]" : "";
      alternatives.push({
        kind: "agy_pool",
        agentKind: "agy",
        poolId: pool.id,
        poolLabel: pool.label,
        minRemainingPercent: pool.minRemainingPercent,
        summary: `agy 模型池 ${pool.label}（id=${pool.id}，剩余 ${formatPercent(pool.minRemainingPercent)}${lowNote}）`,
      });
    }
  }

  const targetQk = subscriptionQuotaKindForAgent(targetAgentKind);

  for (const other of dispatchableAgents) {
    if (other === targetAgentKind) continue;
    const otherQk = subscriptionQuotaKindForAgent(other);
    if (!otherQk) {
      alternatives.push({
        kind: "agent",
        agentKind: other,
        summary: `${other}（可用）`,
      });
      continue;
    }
    // `codex` and `codexDesktop` share the same subscription quota bucket (`codex`).
    if (otherQk === targetQk && targetEntry.exhausted) continue;

    const otherEntry = quotasByKind.get(otherQk);
    if (otherEntry?.exhausted) continue;

    if (other === "agy" && otherEntry?.partiallyExhausted && otherEntry.availablePools?.length) {
      const poolsText = otherEntry.availablePools
        .map((p) => `${p.label} ${formatPercent(p.minRemainingPercent)}`)
        .join("、");
      alternatives.push({
        kind: "agent",
        agentKind: other,
        minRemainingPercent: otherEntry.minRemainingPercent,
        summary: `agy（可用模型池：${poolsText}）`,
      });
      continue;
    }

    if (otherEntry?.status === "ok" && otherEntry.minRemainingPercent !== null) {
      const lowNote = otherEntry.level === "low" ? " [额度不足]" : "";
      alternatives.push({
        kind: "agent",
        agentKind: other,
        minRemainingPercent: otherEntry.minRemainingPercent,
        summary: `${other}（最低剩余 ${formatPercent(otherEntry.minRemainingPercent)}${lowNote}）`,
      });
    } else {
      alternatives.push({
        kind: "agent",
        agentKind: other,
        summary: `${other}（可用）`,
      });
    }
  }

  return alternatives;
}

export function evaluateDispatchQuotaDecision(input: {
  targetAgentKind: AgentKind;
  requestedModel?: string | null;
  confirmedDefaultModel?: string;
  dispatchableAgents: readonly AgentKind[];
  quotasByKind: ReadonlyMap<SubscriptionQuotaAgentKind, EvaluatedAgentQuota>;
}): DispatchQuotaDecision {
  const qk = subscriptionQuotaKindForAgent(input.targetAgentKind);
  if (!qk) return { action: "allow" };

  const entry = input.quotasByKind.get(qk);
  if (!entry || entry.status !== "ok" || !entry.quota) {
    return { action: "allow" };
  }

  const compact = toCompactQuotaSummary(entry);
  const label = AGENT_DISPLAY_LABELS[qk];
  const upstreamNote = entry.upstreamProvider ? `（当前订阅源 ${entry.upstreamProvider}）` : "";

  const effectiveModel =
    typeof input.requestedModel === "string" && input.requestedModel.trim()
      ? input.requestedModel.trim()
      : typeof input.confirmedDefaultModel === "string" && input.confirmedDefaultModel.trim()
        ? input.confirmedDefaultModel.trim()
        : undefined;

  if (qk === "agy") {
    if (entry.exhausted) {
      const alternatives = buildAvailableAlternatives(
        input.targetAgentKind,
        entry,
        input.dispatchableAgents,
        input.quotasByKind,
        effectiveModel,
      );
      const poolDetails =
        entry.pools && entry.pools.length > 0
          ? entry.pools
              .map((p) => {
                const resetIso = formatQuotaResetTime(p.resetsAt);
                return `${p.label}（id=${p.id}，剩余 0%${resetIso ? `，重置 ${resetIso}` : ""}）`;
              })
              .join("；")
          : formatWindowsInline(entry.windows);
      const hasStandby = alternatives.some((a) => a.kind === "standby_account");
      const altText =
        alternatives.length > 0
          ? `当前仍可用：${alternatives.map((a) => a.summary).join("、")}。请告知用户配额状态或通过 propose_decision 提供切换${hasStandby ? "同引擎备用订阅账号（用户确认后调 switch_subscription_account）或" : ""}其他可用 Agent 的选项，严禁后台静默切号。`
          : "当前无其他有剩余额度的备用账号或可调度 Agent，请直接告知用户配额耗尽与预计重置时间。";
      return {
        action: "block",
        code: "QUOTA_EXHAUSTED",
        error: `${label} 全部可用模型池额度已耗尽（${poolDetails}），已在创建隔离工作树前拦截派工。${altText}`,
        quota: compact,
        availableAlternatives: alternatives,
      };
    }

    if (effectiveModel && entry.pools && entry.pools.length > 0) {
      const { matched } = resolveAgyTargetPools(effectiveModel, entry.pools);
      const knownMatched = matched.filter((p) => p.level !== "unknown");
      if (knownMatched.length > 0 && knownMatched.every((p) => p.level === "exhausted")) {
        const targetPool = knownMatched[0]!;
        const alternatives = buildAvailableAlternatives(
          input.targetAgentKind,
          entry,
          input.dispatchableAgents,
          input.quotasByKind,
          effectiveModel,
        );
        const poolText = knownMatched
          .map((p) => {
            const resetIso = formatQuotaResetTime(p.resetsAt);
            return `${p.label}（id=${p.id}，剩余 0%${resetIso ? `，预计重置 ${resetIso}` : ""}）`;
          })
          .join("；");
        const hasStandby = alternatives.some((a) => a.kind === "standby_account");
        const altText =
          alternatives.length > 0
            ? `当前仍可用：${alternatives.map((a) => a.summary).join("、")}。请告知用户该模型池已耗尽与重置时间，或通过 propose_decision 提供切换${hasStandby ? "有额度的备用账号（确认后调 switch_subscription_account）、" : ""}其他模型池/Agent 的选项。`
            : "当前无其他可用备用账号、模型池或可调度 Agent，请直接告知用户配额耗尽与预计重置时间。";
        return {
          action: "block",
          code: "QUOTA_EXHAUSTED",
          error: `${label} 模型 "${effectiveModel}" 所属配额池已耗尽：${poolText}，已在创建隔离工作树前拦截派工。${altText}`,
          quota: compact,
          matchedPool: toCompactPool(targetPool),
          availableAlternatives: alternatives,
        };
      }
    }

    const warning = formatAgentQuotaWarning(entry);
    return {
      action: "allow",
      quota: compact,
      ...(warning ? { quotaWarning: warning } : {}),
    };
  }

  // Non-AGY subscription agents (`codex`, `claude`, `pi`, `opencode`, `hermes`, `openclaw`)
  if (entry.exhausted) {
    const alternatives = buildAvailableAlternatives(
      input.targetAgentKind,
      entry,
      input.dispatchableAgents,
      input.quotasByKind,
      effectiveModel,
    );
    const resetIso = formatQuotaResetTime(entry.resetsAt);
    const winText = entry.strictestWindow ? `${windowLabel(entry.strictestWindow)} ` : "";
    const hasStandby = alternatives.some((a) => a.kind === "standby_account");
    const altText =
      alternatives.length > 0
        ? `当前仍可用：${alternatives.map((a) => a.summary).join("、")}。请告知用户配额状态或通过 propose_decision 让用户选择是否切换${hasStandby ? "备用订阅账号/订阅源（用户确认后调 switch_subscription_account）或改派其他 Agent，严禁静默切号" : ""}。`
        : "当前无其他有剩余额度的备用账号或可调度 Agent，请直接告知用户配额耗尽与预计重置时间。";
    return {
      action: "block",
      code: "QUOTA_EXHAUSTED",
      error: `${label}${upstreamNote} 官方订阅额度已耗尽（${winText}剩余 0%${resetIso ? `，预计重置时间 ${resetIso}` : ""}），已在创建隔离工作树前拦截派工。${altText}`,
      quota: compact,
      availableAlternatives: alternatives,
    };
  }

  const warning = formatAgentQuotaWarning(entry);
  return {
    action: "allow",
    quota: compact,
    ...(warning ? { quotaWarning: warning } : {}),
  };
}

/**
 * Formats concise environment lines for `## 当前环境与授权` in `buildBotForemanSystemPrompt`.
 */
export function formatSubscriptionQuotasForSystemPrompt(
  quotas: readonly EvaluatedAgentQuota[] | undefined,
  availableAgents: readonly AgentKind[],
): string[] {
  if (!quotas || quotas.length === 0) return [];

  const segments: string[] = [];
  const exhaustedLabels: string[] = [];
  const availableLabels: string[] = [];
  const standbySwitchHints: string[] = [];
  const representedQuotaKinds = new Set<SubscriptionQuotaAgentKind>();

  for (const entry of quotas) {
    representedQuotaKinds.add(entry.agentKind);
    const upstreamTag = entry.upstreamProvider ? `[${entry.upstreamProvider}]` : "";
    const standbyCountNote =
      entry.standbyAccountCount > 0 && (!entry.availableStandbyAccounts || !entry.hasWarning)
        ? `，备用订阅 ${entry.standbyAccountCount} 个`
        : "";

    if (entry.availableStandbyAccounts && entry.availableStandbyAccounts.length > 0 && (entry.hasWarning || entry.status !== "ok")) {
      const standbyDesc = entry.availableStandbyAccounts
        .map((s) => formatStandbyBrief(entry.agentKind, s))
        .join("、");
      standbySwitchHints.push(`${entry.agentKind} 可切换备用订阅：${standbyDesc}`);
    }

    if (entry.status === "unavailable") {
      const standbyInfo =
        entry.availableStandbyAccounts && entry.availableStandbyAccounts.length > 0
          ? `；已检测到 ${entry.availableStandbyAccounts.length} 个有额度的备用订阅可经确认切换`
          : standbyCountNote;
      segments.push(`${entry.agentKind}${upstreamTag}：非官方订阅或未提供订阅配额（按常规可用处理${standbyInfo}）`);
      availableLabels.push(entry.agentKind);
      continue;
    }
    if (entry.status === "error") {
      segments.push(
        `${entry.agentKind}${upstreamTag}：配额暂未读到（${entry.error ?? "查询失败"}，不阻塞派工，需确认可调 query_subscription_quota${standbyCountNote}）`,
      );
      availableLabels.push(entry.agentKind);
      continue;
    }

    if (entry.pools && entry.pools.length > 0) {
      const headBadge = entry.exhausted
        ? " [额度已耗尽]"
        : entry.partiallyExhausted
          ? " [部分模型池额度已耗尽]"
          : entry.level === "low"
            ? " [额度不足]"
            : "";
      const poolText = entry.pools.map(formatPoolBrief).join("；");
      segments.push(`${entry.agentKind}${upstreamTag}${headBadge}（${poolText}${standbyCountNote}）`);
      if (entry.exhausted) {
        exhaustedLabels.push(`${entry.agentKind}（全部配额池 0%）`);
      } else {
        for (const p of entry.exhaustedPools ?? []) {
          exhaustedLabels.push(`${entry.agentKind} 池 ${p.label} (0%)`);
        }
        for (const p of entry.availablePools ?? []) {
          availableLabels.push(`${entry.agentKind} 池 ${p.label} (${formatPercent(p.minRemainingPercent)})`);
        }
      }
      continue;
    }

    const badge =
      entry.level === "exhausted"
        ? " [额度已耗尽]"
        : entry.level === "low"
          ? " [额度不足]"
          : "";
    segments.push(`${entry.agentKind}${upstreamTag}${badge}（${formatWindowsInline(entry.windows)}${standbyCountNote}）`);
    if (entry.exhausted) {
      exhaustedLabels.push(`${entry.agentKind} (0%)`);
    } else {
      availableLabels.push(
        `${entry.agentKind} (最低剩余 ${formatPercent(entry.minRemainingPercent)})`,
      );
    }
  }

  for (const agent of availableAgents) {
    const qk = subscriptionQuotaKindForAgent(agent);
    if (!qk) {
      availableLabels.push(agent);
    } else if (!representedQuotaKinds.has(qk)) {
      availableLabels.push(agent);
    }
  }

  const lines = [`- 订阅配额状态：${segments.join("；")}。`];
  if (quotas.some((q) => q.hasWarning) || standbySwitchHints.length > 0) {
    const availSummary =
      availableLabels.length > 0 ? `当前仍可用：${availableLabels.join("、")}。` : "当前无其他直接可用的编码 Agent。";
    const standbyTail =
      standbySwitchHints.length > 0
        ? ` ${standbySwitchHints.join("；")}（切号须先经 propose_decision 或用户明确确认后再调 switch_subscription_account）。`
        : "";
    if (exhaustedLabels.length > 0) {
      lines.push(`- 配额告警：${exhaustedLabels.join("、")} 已耗尽；${availSummary}${standbyTail}`);
    } else if (quotas.some((q) => q.hasWarning)) {
      lines.push(`- 配额告警：存在低额度（<=20%）订阅窗口或模型池；${availSummary}${standbyTail}`);
    } else if (standbyTail) {
      lines.push(`- 备用订阅提示：${standbySwitchHints.join("；")}。`);
    }
  }
  return lines;
}

function parseRawStandbyItems(rawList: unknown): RawStandbyAccountQuotaItem[] {
  if (!Array.isArray(rawList)) return [];
  const out: RawStandbyAccountQuotaItem[] = [];
  for (const row of rawList) {
    if (!isPlainRecord(row)) continue;
    const accountId = typeof row.accountId === "string" ? row.accountId.trim() : "";
    if (!accountId) continue;
    const label = typeof row.label === "string" && row.label.trim() ? row.label.trim() : accountId;
    const status =
      row.status === "ok" ||
      row.status === "unavailable" ||
      row.status === "error" ||
      row.status === "not_probed"
        ? row.status
        : "error";
    out.push({
      accountId,
      label,
      ...(typeof row.upstreamProvider === "string" && row.upstreamProvider.trim()
        ? { upstreamProvider: row.upstreamProvider.trim() }
        : {}),
      ...(typeof row.sameUpstream === "boolean" ? { sameUpstream: row.sameUpstream } : {}),
      status,
      ...(isPlainRecord(row.quota) && Array.isArray(row.quota.windows)
        ? { quota: row.quota as SubscriptionQuota }
        : {}),
      ...(typeof row.error === "string" ? { error: row.error } : {}),
    });
  }
  return out;
}

function parseRawQuotaItems(
  raw: unknown,
  fallbackCheckedAt: number,
): { checkedAt: number; items: RawSubscriptionQuotaResultItem[] } {
  if (!isPlainRecord(raw)) {
    return { checkedAt: fallbackCheckedAt, items: [] };
  }
  const checkedAt =
    typeof raw.checkedAt === "number" && Number.isFinite(raw.checkedAt)
      ? raw.checkedAt
      : fallbackCheckedAt;
  const results = Array.isArray(raw.results) ? raw.results : [];
  const items: RawSubscriptionQuotaResultItem[] = [];
  for (const row of results) {
    if (!isPlainRecord(row) || !isSubscriptionQuotaAgentKind(row.agentKind)) continue;
    const status =
      row.status === "ok" || row.status === "unavailable" || row.status === "error"
        ? row.status
        : "error";
    const standbyAccounts = parseRawStandbyItems(row.standbyAccounts);
    items.push({
      agentKind: row.agentKind,
      status,
      ...(typeof row.providerId === "string" ? { providerId: row.providerId } : {}),
      ...(typeof row.providerName === "string" ? { providerName: row.providerName } : {}),
      ...(typeof row.activeAccountId === "string" ? { activeAccountId: row.activeAccountId } : {}),
      ...(typeof row.activeAccountLabel === "string" ? { activeAccountLabel: row.activeAccountLabel } : {}),
      ...(typeof row.upstreamProvider === "string" ? { upstreamProvider: row.upstreamProvider } : {}),
      ...(isPlainRecord(row.quota) && Array.isArray(row.quota.windows)
        ? { quota: row.quota as SubscriptionQuota }
        : {}),
      ...(typeof row.error === "string" ? { error: row.error } : {}),
      ...(typeof row.standbyAccountCount === "number" && Number.isFinite(row.standbyAccountCount)
        ? { standbyAccountCount: row.standbyAccountCount }
        : {}),
      ...(standbyAccounts.length > 0 ? { standbyAccounts } : {}),
    });
  }
  return { checkedAt, items };
}

export function evaluateRawQuotaForAgent(
  raw: unknown,
  kind: SubscriptionQuotaAgentKind,
  fallbackCheckedAt = Date.now(),
): EvaluatedAgentQuota | null {
  const { checkedAt, items } = parseRawQuotaItems(raw, fallbackCheckedAt);
  const match = items.find((item) => item.agentKind === kind);
  return match ? evaluateAgentQuota(match, checkedAt) : null;
}

/**
 * Lightweight on-demand TTL cache with per-agent in-flight deduplication and short query timeout.
 * Zero background polling timers are created.
 */
export class BotQuotaAwarenessCache {
  readonly #okTtlMs: number;
  readonly #errorTtlMs: number;
  readonly #timeoutMs: number;
  readonly #now: () => number;
  readonly #hasExplicitTimeout: boolean;
  readonly #entries = new Map<
    SubscriptionQuotaAgentKind,
    { value: EvaluatedAgentQuota; expiresAt: number }
  >();
  readonly #inFlight = new Map<SubscriptionQuotaAgentKind, Promise<EvaluatedAgentQuota>>();
  readonly #revisions = new Map<SubscriptionQuotaAgentKind, number>();
  #epoch = 0;

  constructor(options?: BotQuotaCacheOptions) {
    this.#okTtlMs = Math.max(0, options?.okTtlMs ?? DEFAULT_QUOTA_OK_TTL_MS);
    this.#errorTtlMs = Math.max(0, options?.errorTtlMs ?? DEFAULT_QUOTA_ERROR_TTL_MS);
    this.#hasExplicitTimeout = options?.timeoutMs !== undefined;
    this.#timeoutMs = Math.max(50, options?.timeoutMs ?? DEFAULT_QUOTA_QUERY_TIMEOUT_MS);
    this.#now = options?.now ?? (() => Date.now());
  }

  #timeoutMsFor(kind: SubscriptionQuotaAgentKind): number {
    if (this.#hasExplicitTimeout) return this.#timeoutMs;
    return kind === "agy" ? DEFAULT_AGY_QUOTA_QUERY_TIMEOUT_MS : this.#timeoutMs;
  }

  clear(): void {
    this.#epoch += 1;
    this.#entries.clear();
    this.#inFlight.clear();
    this.#revisions.clear();
  }

  invalidate(kind: SubscriptionQuotaAgentKind): void {
    this.#revisions.set(kind, (this.#revisions.get(kind) ?? 0) + 1);
    this.#entries.delete(kind);
    this.#inFlight.delete(kind);
  }

  peek(kind: SubscriptionQuotaAgentKind): EvaluatedAgentQuota | null {
    const entry = this.#entries.get(kind);
    if (!entry) return null;
    if (this.#now() >= entry.expiresAt) {
      this.#entries.delete(kind);
      return null;
    }
    return entry.value;
  }

  #store(kind: SubscriptionQuotaAgentKind, evaluated: EvaluatedAgentQuota, at: number): void {
    const ttl = evaluated.status === "ok" ? this.#okTtlMs : this.#errorTtlMs;
    this.#entries.set(kind, { value: evaluated, expiresAt: at + ttl });
  }

  ingestRawResponse(raw: unknown, at = this.#now()): Map<SubscriptionQuotaAgentKind, EvaluatedAgentQuota> {
    const { checkedAt, items } = parseRawQuotaItems(raw, at);
    const updated = new Map<SubscriptionQuotaAgentKind, EvaluatedAgentQuota>();
    for (const item of items) {
      const evaluated = evaluateAgentQuota(item, checkedAt);
      this.#revisions.set(item.agentKind, (this.#revisions.get(item.agentKind) ?? 0) + 1);
      this.#store(item.agentKind, evaluated, at);
      updated.set(item.agentKind, evaluated);
    }
    return updated;
  }

  async refreshFromToolCall(
    args: { agentKind?: SubscriptionQuotaAgentKind; includeStandby?: boolean },
    queryFn: BotQuotaQueryFn,
  ): Promise<unknown> {
    const startEpoch = this.#epoch;
    try {
      const callArgs = {
        ...(args.agentKind ? { agentKind: args.agentKind } : {}),
        ...(args.includeStandby !== undefined ? { includeStandby: args.includeStandby } : {}),
      };
      const raw = await queryFn(callArgs);
      if (this.#epoch === startEpoch) {
        this.ingestRawResponse(raw, this.#now());
      }
      return raw;
    } catch (err) {
      if (this.#epoch === startEpoch) {
        const at = this.#now();
        const targets = args.agentKind ? [args.agentKind] : SUBSCRIPTION_QUOTA_AGENTS;
        const message = err instanceof Error ? err.message : "订阅配额查询失败";
        for (const kind of targets) {
          this.#revisions.set(kind, (this.#revisions.get(kind) ?? 0) + 1);
          this.#store(
            kind,
            evaluateAgentQuota({ agentKind: kind, status: "error", error: message }, at),
            at,
          );
        }
      }
      throw err;
    }
  }

  async getOne(
    kind: SubscriptionQuotaAgentKind,
    queryFn?: BotQuotaQueryFn,
  ): Promise<EvaluatedAgentQuota | null> {
    if (!queryFn) return null;
    const cached = this.peek(kind);
    if (cached) return cached;

    const existing = this.#inFlight.get(kind);
    if (existing) return existing;

    const promise = this.#fetchOne(kind, queryFn).finally(() => {
      if (this.#inFlight.get(kind) === promise) {
        this.#inFlight.delete(kind);
      }
    });
    this.#inFlight.set(kind, promise);
    return promise;
  }

  async getMany(
    kinds: readonly SubscriptionQuotaAgentKind[],
    queryFn?: BotQuotaQueryFn,
  ): Promise<Map<SubscriptionQuotaAgentKind, EvaluatedAgentQuota>> {
    const out = new Map<SubscriptionQuotaAgentKind, EvaluatedAgentQuota>();
    if (!queryFn || kinds.length === 0) return out;
    const unique = SUBSCRIPTION_QUOTA_AGENTS.filter((k) => kinds.includes(k));
    const entries = await Promise.all(unique.map((k) => this.getOne(k, queryFn)));
    for (let i = 0; i < unique.length; i += 1) {
      const val = entries[i];
      if (val) out.set(unique[i]!, val);
    }
    return out;
  }

  async #fetchOne(
    kind: SubscriptionQuotaAgentKind,
    queryFn: BotQuotaQueryFn,
  ): Promise<EvaluatedAgentQuota> {
    const startEpoch = this.#epoch;
    const startRev = this.#revisions.get(kind) ?? 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const timeoutSentinel = Symbol("quota-timeout");
    const timeoutMs = this.#timeoutMsFor(kind);
    try {
      const raced = await Promise.race([
        queryFn({ agentKind: kind }),
        new Promise<typeof timeoutSentinel>((resolve) => {
          timer = setTimeout(() => resolve(timeoutSentinel), timeoutMs);
          timer.unref?.();
        }),
      ]);

      const at = this.#now();
      let evaluated: EvaluatedAgentQuota;
      if (raced === timeoutSentinel) {
        evaluated = evaluateAgentQuota(
          { agentKind: kind, status: "error", error: "订阅配额查询超时" },
          at,
        );
      } else {
        const { checkedAt, items } = parseRawQuotaItems(raced, at);
        const match = items.find((item) => item.agentKind === kind);
        evaluated = match
          ? evaluateAgentQuota(match, checkedAt)
          : evaluateAgentQuota(
              { agentKind: kind, status: "unavailable", error: "未返回该 Agent 的订阅配额" },
              at,
            );
      }

      if (this.#epoch === startEpoch && (this.#revisions.get(kind) ?? 0) === startRev) {
        this.#store(kind, evaluated, at);
      } else {
        const newer = this.peek(kind);
        if (newer) return newer;
      }
      return evaluated;
    } catch (err) {
      const at = this.#now();
      const message = err instanceof Error ? err.message : "订阅配额查询失败";
      const evaluated = evaluateAgentQuota(
        { agentKind: kind, status: "error", error: message },
        at,
      );
      if (this.#epoch === startEpoch && (this.#revisions.get(kind) ?? 0) === startRev) {
        this.#store(kind, evaluated, at);
      } else {
        const newer = this.peek(kind);
        if (newer) return newer;
      }
      return evaluated;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
