export interface ModelPricingEntry {
  readonly id: string;
  readonly inputPerMillion: number;
  readonly outputPerMillion: number;
  readonly cacheReadPerMillion: number;
  readonly cacheCreationPerMillion: number;
}

export interface TokenCostResult {
  readonly costUsd: number;
  readonly priced: boolean;
  readonly matchedModel?: string;
}

export interface TokenCounts {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
}

/**
 * Built-in model pricing catalog (USD per 1M tokens), aligned with cc-switch defaults.
 * All input prices use fresh-input semantics (cache read & cache creation priced separately).
 */
const BUILTIN_PRICING: readonly ModelPricingEntry[] = [
  // Anthropic Claude
  { id: "claude-opus-4-6", inputPerMillion: 5, outputPerMillion: 25, cacheReadPerMillion: 0.5, cacheCreationPerMillion: 6.25 },
  { id: "claude-opus-4-5", inputPerMillion: 5, outputPerMillion: 25, cacheReadPerMillion: 0.5, cacheCreationPerMillion: 6.25 },
  { id: "claude-opus-4-1", inputPerMillion: 15, outputPerMillion: 75, cacheReadPerMillion: 1.5, cacheCreationPerMillion: 18.75 },
  { id: "claude-opus-4", inputPerMillion: 15, outputPerMillion: 75, cacheReadPerMillion: 1.5, cacheCreationPerMillion: 18.75 },
  { id: "claude-sonnet-5-5", inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3, cacheCreationPerMillion: 3.75 },
  { id: "claude-sonnet-5", inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3, cacheCreationPerMillion: 3.75 },
  { id: "claude-sonnet-4-6", inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3, cacheCreationPerMillion: 3.75 },
  { id: "claude-sonnet-4-5", inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3, cacheCreationPerMillion: 3.75 },
  { id: "claude-sonnet-4", inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3, cacheCreationPerMillion: 3.75 },
  { id: "claude-3-7-sonnet", inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3, cacheCreationPerMillion: 3.75 },
  { id: "claude-3-5-sonnet", inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3, cacheCreationPerMillion: 3.75 },
  { id: "claude-haiku-4-5", inputPerMillion: 1, outputPerMillion: 5, cacheReadPerMillion: 0.1, cacheCreationPerMillion: 1.25 },
  { id: "claude-3-5-haiku", inputPerMillion: 0.8, outputPerMillion: 4, cacheReadPerMillion: 0.08, cacheCreationPerMillion: 1 },

  // OpenAI / Codex
  { id: "gpt-5.6-cyber", inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.4, cacheCreationPerMillion: 5 },
  { id: "gpt-5.6-sol", inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.4, cacheCreationPerMillion: 5 },
  { id: "gpt-5.6-terra", inputPerMillion: 2, outputPerMillion: 12, cacheReadPerMillion: 0.2, cacheCreationPerMillion: 2.5 },
  { id: "gpt-5.6-luna", inputPerMillion: 0.8, outputPerMillion: 4.8, cacheReadPerMillion: 0.08, cacheCreationPerMillion: 1 },
  { id: "gpt-5.6", inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.4, cacheCreationPerMillion: 5 },
  { id: "gpt-5.5", inputPerMillion: 5, outputPerMillion: 30, cacheReadPerMillion: 0.5, cacheCreationPerMillion: 0 },
  { id: "gpt-5.4-nano", inputPerMillion: 0.2, outputPerMillion: 1.25, cacheReadPerMillion: 0.02, cacheCreationPerMillion: 0 },
  { id: "gpt-5.4-mini", inputPerMillion: 0.75, outputPerMillion: 4.5, cacheReadPerMillion: 0.075, cacheCreationPerMillion: 0 },
  { id: "gpt-5.4", inputPerMillion: 2.5, outputPerMillion: 15, cacheReadPerMillion: 0.25, cacheCreationPerMillion: 0 },
  { id: "gpt-5.3-codex", inputPerMillion: 1.75, outputPerMillion: 14, cacheReadPerMillion: 0.175, cacheCreationPerMillion: 0 },
  { id: "gpt-5.2-codex", inputPerMillion: 1.75, outputPerMillion: 14, cacheReadPerMillion: 0.175, cacheCreationPerMillion: 0 },
  { id: "gpt-5.2", inputPerMillion: 1.75, outputPerMillion: 14, cacheReadPerMillion: 0.175, cacheCreationPerMillion: 0 },
  { id: "gpt-5.1-codex-mini", inputPerMillion: 0.25, outputPerMillion: 2, cacheReadPerMillion: 0.025, cacheCreationPerMillion: 0 },
  { id: "gpt-5.1-codex", inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.125, cacheCreationPerMillion: 0 },
  { id: "gpt-5.1", inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.125, cacheCreationPerMillion: 0 },
  { id: "gpt-5-nano", inputPerMillion: 0.05, outputPerMillion: 0.4, cacheReadPerMillion: 0.005, cacheCreationPerMillion: 0 },
  { id: "gpt-5-mini", inputPerMillion: 0.25, outputPerMillion: 2, cacheReadPerMillion: 0.025, cacheCreationPerMillion: 0 },
  { id: "gpt-5-codex", inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.125, cacheCreationPerMillion: 0 },
  { id: "gpt-5", inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.125, cacheCreationPerMillion: 0 },
  { id: "gpt-4.1-nano", inputPerMillion: 0.1, outputPerMillion: 0.4, cacheReadPerMillion: 0.025, cacheCreationPerMillion: 0 },
  { id: "gpt-4.1-mini", inputPerMillion: 0.4, outputPerMillion: 1.6, cacheReadPerMillion: 0.1, cacheCreationPerMillion: 0 },
  { id: "gpt-4.1", inputPerMillion: 2, outputPerMillion: 8, cacheReadPerMillion: 0.5, cacheCreationPerMillion: 0 },
  { id: "gpt-4o-mini", inputPerMillion: 0.15, outputPerMillion: 0.6, cacheReadPerMillion: 0.075, cacheCreationPerMillion: 0 },
  { id: "gpt-4o", inputPerMillion: 2.5, outputPerMillion: 10, cacheReadPerMillion: 1.25, cacheCreationPerMillion: 0 },
  { id: "codex-mini-latest", inputPerMillion: 1.5, outputPerMillion: 6, cacheReadPerMillion: 0.375, cacheCreationPerMillion: 0 },
  { id: "o4-mini", inputPerMillion: 1.1, outputPerMillion: 4.4, cacheReadPerMillion: 0.275, cacheCreationPerMillion: 0 },
  { id: "o3-mini", inputPerMillion: 1.1, outputPerMillion: 4.4, cacheReadPerMillion: 0.55, cacheCreationPerMillion: 0 },
  { id: "o3", inputPerMillion: 2, outputPerMillion: 8, cacheReadPerMillion: 0.5, cacheCreationPerMillion: 0 },

  // DeepSeek
  { id: "deepseek-reasoner", inputPerMillion: 0.28, outputPerMillion: 0.42, cacheReadPerMillion: 0.028, cacheCreationPerMillion: 0 },
  { id: "deepseek-chat", inputPerMillion: 0.28, outputPerMillion: 0.42, cacheReadPerMillion: 0.028, cacheCreationPerMillion: 0 },
  { id: "deepseek-v3.2", inputPerMillion: 0.28, outputPerMillion: 0.42, cacheReadPerMillion: 0.028, cacheCreationPerMillion: 0 },
  { id: "deepseek-v3", inputPerMillion: 0.28, outputPerMillion: 0.42, cacheReadPerMillion: 0.028, cacheCreationPerMillion: 0 },
  { id: "deepseek-r1", inputPerMillion: 0.55, outputPerMillion: 2.19, cacheReadPerMillion: 0.14, cacheCreationPerMillion: 0 },
  { id: "deepseek-flash", inputPerMillion: 0.14, outputPerMillion: 0.28, cacheReadPerMillion: 0.014, cacheCreationPerMillion: 0 },

  // Kimi / Moonshot
  { id: "kimi-k2-turbo", inputPerMillion: 1.11, outputPerMillion: 8.06, cacheReadPerMillion: 0.14, cacheCreationPerMillion: 0 },
  { id: "kimi-k2-thinking", inputPerMillion: 0.55, outputPerMillion: 2.2, cacheReadPerMillion: 0.1, cacheCreationPerMillion: 0 },
  { id: "kimi-k2.5", inputPerMillion: 0.55, outputPerMillion: 2.2, cacheReadPerMillion: 0.1, cacheCreationPerMillion: 0 },
  { id: "kimi-k2", inputPerMillion: 0.55, outputPerMillion: 2.2, cacheReadPerMillion: 0.1, cacheCreationPerMillion: 0 },
  { id: "kimi-for-coding", inputPerMillion: 0.55, outputPerMillion: 2.2, cacheReadPerMillion: 0.1, cacheCreationPerMillion: 0 },

  // Google Gemini / Antigravity
  { id: "gemini-4-hydrogen", inputPerMillion: 0.5, outputPerMillion: 3, cacheReadPerMillion: 0.05, cacheCreationPerMillion: 0 },
  { id: "gemini-flash-worker-agy", inputPerMillion: 0.5, outputPerMillion: 3, cacheReadPerMillion: 0.05, cacheCreationPerMillion: 0 },
  { id: "gemini-3.1-pro", inputPerMillion: 2, outputPerMillion: 12, cacheReadPerMillion: 0.2, cacheCreationPerMillion: 0 },
  { id: "gemini-3-pro", inputPerMillion: 2, outputPerMillion: 12, cacheReadPerMillion: 0.2, cacheCreationPerMillion: 0 },
  { id: "gemini-3-flash", inputPerMillion: 0.5, outputPerMillion: 3, cacheReadPerMillion: 0.05, cacheCreationPerMillion: 0 },
  { id: "gemini-2.5-pro", inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.125, cacheCreationPerMillion: 0 },
  { id: "gemini-2.5-flash-lite", inputPerMillion: 0.1, outputPerMillion: 0.4, cacheReadPerMillion: 0.01, cacheCreationPerMillion: 0 },
  { id: "gemini-2.5-flash", inputPerMillion: 0.3, outputPerMillion: 2.5, cacheReadPerMillion: 0.03, cacheCreationPerMillion: 0 },
  { id: "gemini-2.0-flash", inputPerMillion: 0.1, outputPerMillion: 0.4, cacheReadPerMillion: 0.025, cacheCreationPerMillion: 0 },

  // GLM / Qwen / MiniMax
  { id: "glm-4.7", inputPerMillion: 0.6, outputPerMillion: 2.2, cacheReadPerMillion: 0.11, cacheCreationPerMillion: 0 },
  { id: "glm-4.6", inputPerMillion: 0.6, outputPerMillion: 2.2, cacheReadPerMillion: 0.11, cacheCreationPerMillion: 0 },
  { id: "glm-4.5", inputPerMillion: 0.6, outputPerMillion: 2.2, cacheReadPerMillion: 0.11, cacheCreationPerMillion: 0 },
  { id: "qwen3-coder", inputPerMillion: 0.3, outputPerMillion: 1.2, cacheReadPerMillion: 0.06, cacheCreationPerMillion: 0 },
  { id: "qwen3-max", inputPerMillion: 1.2, outputPerMillion: 6, cacheReadPerMillion: 0.24, cacheCreationPerMillion: 0 },
  { id: "minimax-m2.5", inputPerMillion: 0.3, outputPerMillion: 1.2, cacheReadPerMillion: 0.03, cacheCreationPerMillion: 0 },
  { id: "minimax-m2.1", inputPerMillion: 0.3, outputPerMillion: 1.2, cacheReadPerMillion: 0.03, cacheCreationPerMillion: 0 },
];

const EXACT_MAP = new Map<string, ModelPricingEntry>(
  BUILTIN_PRICING.map((entry) => [entry.id, entry]),
);

// Longest IDs first so prefix matching picks "gpt-5.4-mini" before "gpt-5.4" or "gpt-5".
const PREFIX_SORTED = [...BUILTIN_PRICING].sort((a, b) => b.id.length - a.id.length);

export function normalizeModelId(raw: string | undefined | null): string {
  const trimmed = String(raw ?? "").trim().toLowerCase();
  if (!trimmed) return "unknown";
  // Strip provider prefix like "anthropic/claude-sonnet-4-6" or "openai/gpt-5.4"
  const slashIdx = trimmed.lastIndexOf("/");
  let id = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
  // Strip "@version" or ":variant" suffix
  id = id.replace(/[@:].*$/, "");
  // Normalize dot/underscore in claude version names ("claude-4.5-sonnet" / "claude-sonnet-4.6")
  if (id.startsWith("claude-")) {
    id = id.replace(/(\d+)\.(\d+)/g, "$1-$2");
  }
  return id || "unknown";
}

function stripTrailingQualifiers(id: string): string {
  return id
    .replace(/-(?:20\d{6}|20\d{2}-\d{2}-\d{2})$/, "")
    .replace(/-(?:xhigh|high|medium|low|minimal|fast|spark|tiered|orchestrator|latest)$/, "");
}

export function lookupModelPricing(rawModel: string | undefined | null): ModelPricingEntry | null {
  const norm = normalizeModelId(rawModel);
  if (norm === "unknown") return null;

  const exact = EXACT_MAP.get(norm);
  if (exact) return exact;

  let stripped = stripTrailingQualifiers(norm);
  // Run twice to peel both effort + date suffix (e.g. "-20260217-high")
  stripped = stripTrailingQualifiers(stripped);
  const exactStripped = EXACT_MAP.get(stripped);
  if (exactStripped) return exactStripped;

  for (const entry of PREFIX_SORTED) {
    if (norm === entry.id || norm.startsWith(`${entry.id}-`) || norm.startsWith(`${entry.id}.`) || stripped === entry.id || stripped.startsWith(`${entry.id}-`)) {
      return entry;
    }
  }
  return null;
}

export function estimateTokenCost(
  rawModel: string | undefined | null,
  counts: TokenCounts,
  reportedCostUsd?: number | null,
): TokenCostResult {
  const pricing = lookupModelPricing(rawModel);
  if (pricing) {
    const costUsd =
      (counts.inputTokens * pricing.inputPerMillion +
        counts.outputTokens * pricing.outputPerMillion +
        counts.cacheReadTokens * pricing.cacheReadPerMillion +
        counts.cacheCreationTokens * pricing.cacheCreationPerMillion) /
      1_000_000;
    return {
      costUsd: Number.isFinite(costUsd) && costUsd > 0 ? costUsd : 0,
      priced: true,
      matchedModel: pricing.id,
    };
  }
  if (typeof reportedCostUsd === "number" && Number.isFinite(reportedCostUsd) && reportedCostUsd > 0) {
    return { costUsd: reportedCostUsd, priced: true };
  }
  return { costUsd: 0, priced: false };
}
