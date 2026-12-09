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
 * Built-in model pricing catalog (USD per 1M tokens), aligned 1-to-1 with cc-switch's seeded catalog.
 * All input prices use fresh-input semantics (cache read & cache creation priced separately).
 */
const BUILTIN_PRICING: readonly ModelPricingEntry[] = [
  { id: "claude-fable-5-2", inputPerMillion: 8, outputPerMillion: 40, cacheReadPerMillion: 0.2, cacheCreationPerMillion: 10 },
  { id: "claude-fable-5-1", inputPerMillion: 10, outputPerMillion: 50, cacheReadPerMillion: 0.25, cacheCreationPerMillion: 12.5 },
  { id: "claude-mythos-5-1", inputPerMillion: 10, outputPerMillion: 50, cacheReadPerMillion: 0.25, cacheCreationPerMillion: 12.5 },
  { id: "claude-fable-5", inputPerMillion: 10, outputPerMillion: 50, cacheReadPerMillion: 1, cacheCreationPerMillion: 12.5 },
  { id: "claude-mythos-5", inputPerMillion: 10, outputPerMillion: 50, cacheReadPerMillion: 1, cacheCreationPerMillion: 12.5 },
  { id: "claude-opus-5-5", inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.2, cacheCreationPerMillion: 5 },
  { id: "claude-opus-5", inputPerMillion: 5, outputPerMillion: 25, cacheReadPerMillion: 0.5, cacheCreationPerMillion: 6.25 },
  { id: "claude-opus-4-8", inputPerMillion: 5, outputPerMillion: 25, cacheReadPerMillion: 0.5, cacheCreationPerMillion: 6.25 },
  { id: "claude-sonnet-5-5", inputPerMillion: 2, outputPerMillion: 10, cacheReadPerMillion: 0.1, cacheCreationPerMillion: 2.5 },
  { id: "claude-haiku-5-5", inputPerMillion: 0.1, outputPerMillion: 0.5, cacheReadPerMillion: 0.01, cacheCreationPerMillion: 0.125 },
  { id: "claude-sonnet-5", inputPerMillion: 2, outputPerMillion: 10, cacheReadPerMillion: 0.2, cacheCreationPerMillion: 2.5 },
  { id: "claude-opus-4-7", inputPerMillion: 5, outputPerMillion: 25, cacheReadPerMillion: 0.5, cacheCreationPerMillion: 6.25 },
  { id: "claude-opus-4-6", inputPerMillion: 5, outputPerMillion: 25, cacheReadPerMillion: 0.5, cacheCreationPerMillion: 6.25 },
  { id: "claude-sonnet-4-6", inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3, cacheCreationPerMillion: 3.75 },
  { id: "claude-opus-4-6-20260206", inputPerMillion: 5, outputPerMillion: 25, cacheReadPerMillion: 0.5, cacheCreationPerMillion: 6.25 },
  { id: "claude-sonnet-4-6-20260217", inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3, cacheCreationPerMillion: 3.75 },
  { id: "claude-opus-4-5-20251101", inputPerMillion: 5, outputPerMillion: 25, cacheReadPerMillion: 0.5, cacheCreationPerMillion: 6.25 },
  { id: "claude-sonnet-4-5-20250929", inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3, cacheCreationPerMillion: 3.75 },
  { id: "claude-haiku-4-5-20251001", inputPerMillion: 1, outputPerMillion: 5, cacheReadPerMillion: 0.1, cacheCreationPerMillion: 1.25 },
  { id: "claude-opus-4-20250514", inputPerMillion: 15, outputPerMillion: 75, cacheReadPerMillion: 1.5, cacheCreationPerMillion: 18.75 },
  { id: "claude-opus-4-1-20250805", inputPerMillion: 15, outputPerMillion: 75, cacheReadPerMillion: 1.5, cacheCreationPerMillion: 18.75 },
  { id: "claude-sonnet-4-20250514", inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3, cacheCreationPerMillion: 3.75 },
  { id: "claude-3-5-haiku-20241022", inputPerMillion: 0.8, outputPerMillion: 4, cacheReadPerMillion: 0.08, cacheCreationPerMillion: 1 },
  { id: "claude-3-5-sonnet-20241022", inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3, cacheCreationPerMillion: 3.75 },
  { id: "gpt-6-astra", inputPerMillion: 10, outputPerMillion: 50, cacheReadPerMillion: 1, cacheCreationPerMillion: 12.5 },
  { id: "gpt-6.2-sol", inputPerMillion: 2, outputPerMillion: 10, cacheReadPerMillion: 0.1, cacheCreationPerMillion: 2.5 },
  { id: "gpt-6.2-astra", inputPerMillion: 8, outputPerMillion: 40, cacheReadPerMillion: 0.4, cacheCreationPerMillion: 10 },
  { id: "gpt-6.1-sol", inputPerMillion: 2, outputPerMillion: 10, cacheReadPerMillion: 0.1, cacheCreationPerMillion: 2.5 },
  { id: "gpt-6.1-terra", inputPerMillion: 1, outputPerMillion: 5, cacheReadPerMillion: 0.05, cacheCreationPerMillion: 1.25 },
  { id: "gpt-6-sol", inputPerMillion: 2, outputPerMillion: 10, cacheReadPerMillion: 0.2, cacheCreationPerMillion: 2.5 },
  { id: "gpt-6-luna", inputPerMillion: 0.1, outputPerMillion: 0.5, cacheReadPerMillion: 0.01, cacheCreationPerMillion: 0.125 },
  { id: "gpt-5.6-sol", inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.4, cacheCreationPerMillion: 5 },
  { id: "gpt-5.6-terra", inputPerMillion: 2, outputPerMillion: 12, cacheReadPerMillion: 0.2, cacheCreationPerMillion: 2.5 },
  { id: "gpt-5.6-luna", inputPerMillion: 0.2, outputPerMillion: 1.2, cacheReadPerMillion: 0.02, cacheCreationPerMillion: 0.25 },
  { id: "gpt-5.6-cyber", inputPerMillion: 12.5, outputPerMillion: 75, cacheReadPerMillion: 1.25, cacheCreationPerMillion: 15.625 },
  { id: "gpt-5.6", inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.4, cacheCreationPerMillion: 5 },
  { id: "gpt-5.6-low", inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.4, cacheCreationPerMillion: 5 },
  { id: "gpt-5.6-medium", inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.4, cacheCreationPerMillion: 5 },
  { id: "gpt-5.6-high", inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.4, cacheCreationPerMillion: 5 },
  { id: "gpt-5.6-xhigh", inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.4, cacheCreationPerMillion: 5 },
  { id: "gpt-5.6-minimal", inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.4, cacheCreationPerMillion: 5 },
  { id: "gpt-5.5", inputPerMillion: 5, outputPerMillion: 30, cacheReadPerMillion: 0.5, cacheCreationPerMillion: 0 },
  { id: "gpt-5.5-low", inputPerMillion: 5, outputPerMillion: 30, cacheReadPerMillion: 0.5, cacheCreationPerMillion: 0 },
  { id: "gpt-5.5-medium", inputPerMillion: 5, outputPerMillion: 30, cacheReadPerMillion: 0.5, cacheCreationPerMillion: 0 },
  { id: "gpt-5.5-high", inputPerMillion: 5, outputPerMillion: 30, cacheReadPerMillion: 0.5, cacheCreationPerMillion: 0 },
  { id: "gpt-5.5-xhigh", inputPerMillion: 5, outputPerMillion: 30, cacheReadPerMillion: 0.5, cacheCreationPerMillion: 0 },
  { id: "gpt-5.5-minimal", inputPerMillion: 5, outputPerMillion: 30, cacheReadPerMillion: 0.5, cacheCreationPerMillion: 0 },
  { id: "gpt-5.4", inputPerMillion: 2.5, outputPerMillion: 15, cacheReadPerMillion: 0.25, cacheCreationPerMillion: 0 },
  { id: "gpt-5.4-mini", inputPerMillion: 0.75, outputPerMillion: 4.5, cacheReadPerMillion: 0.075, cacheCreationPerMillion: 0 },
  { id: "gpt-5.4-nano", inputPerMillion: 0.2, outputPerMillion: 1.25, cacheReadPerMillion: 0.02, cacheCreationPerMillion: 0 },
  { id: "gpt-5.2", inputPerMillion: 1.75, outputPerMillion: 14, cacheReadPerMillion: 0.175, cacheCreationPerMillion: 0 },
  { id: "gpt-5.2-low", inputPerMillion: 1.75, outputPerMillion: 14, cacheReadPerMillion: 0.175, cacheCreationPerMillion: 0 },
  { id: "gpt-5.2-medium", inputPerMillion: 1.75, outputPerMillion: 14, cacheReadPerMillion: 0.175, cacheCreationPerMillion: 0 },
  { id: "gpt-5.2-high", inputPerMillion: 1.75, outputPerMillion: 14, cacheReadPerMillion: 0.175, cacheCreationPerMillion: 0 },
  { id: "gpt-5.2-xhigh", inputPerMillion: 1.75, outputPerMillion: 14, cacheReadPerMillion: 0.175, cacheCreationPerMillion: 0 },
  { id: "gpt-5.2-codex", inputPerMillion: 1.75, outputPerMillion: 14, cacheReadPerMillion: 0.175, cacheCreationPerMillion: 0 },
  { id: "gpt-5.2-codex-low", inputPerMillion: 1.75, outputPerMillion: 14, cacheReadPerMillion: 0.175, cacheCreationPerMillion: 0 },
  { id: "gpt-5.2-codex-medium", inputPerMillion: 1.75, outputPerMillion: 14, cacheReadPerMillion: 0.175, cacheCreationPerMillion: 0 },
  { id: "gpt-5.2-codex-high", inputPerMillion: 1.75, outputPerMillion: 14, cacheReadPerMillion: 0.175, cacheCreationPerMillion: 0 },
  { id: "gpt-5.2-codex-xhigh", inputPerMillion: 1.75, outputPerMillion: 14, cacheReadPerMillion: 0.175, cacheCreationPerMillion: 0 },
  { id: "gpt-5.3-codex", inputPerMillion: 1.75, outputPerMillion: 14, cacheReadPerMillion: 0.175, cacheCreationPerMillion: 0 },
  { id: "gpt-5.3-codex-spark", inputPerMillion: 1.75, outputPerMillion: 14, cacheReadPerMillion: 0.175, cacheCreationPerMillion: 0 },
  { id: "gpt-5.3-codex-low", inputPerMillion: 1.75, outputPerMillion: 14, cacheReadPerMillion: 0.175, cacheCreationPerMillion: 0 },
  { id: "gpt-5.3-codex-medium", inputPerMillion: 1.75, outputPerMillion: 14, cacheReadPerMillion: 0.175, cacheCreationPerMillion: 0 },
  { id: "gpt-5.3-codex-high", inputPerMillion: 1.75, outputPerMillion: 14, cacheReadPerMillion: 0.175, cacheCreationPerMillion: 0 },
  { id: "gpt-5.3-codex-xhigh", inputPerMillion: 1.75, outputPerMillion: 14, cacheReadPerMillion: 0.175, cacheCreationPerMillion: 0 },
  { id: "gpt-5.1", inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.125, cacheCreationPerMillion: 0 },
  { id: "gpt-5.1-low", inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.125, cacheCreationPerMillion: 0 },
  { id: "gpt-5.1-medium", inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.125, cacheCreationPerMillion: 0 },
  { id: "gpt-5.1-high", inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.125, cacheCreationPerMillion: 0 },
  { id: "gpt-5.1-minimal", inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.125, cacheCreationPerMillion: 0 },
  { id: "gpt-5.1-codex", inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.125, cacheCreationPerMillion: 0 },
  { id: "gpt-5.1-codex-mini", inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.125, cacheCreationPerMillion: 0 },
  { id: "gpt-5.1-codex-max", inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.125, cacheCreationPerMillion: 0 },
  { id: "gpt-5.1-codex-max-high", inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.125, cacheCreationPerMillion: 0 },
  { id: "gpt-5.1-codex-max-xhigh", inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.125, cacheCreationPerMillion: 0 },
  { id: "gpt-5", inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.125, cacheCreationPerMillion: 0 },
  { id: "gpt-5-low", inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.125, cacheCreationPerMillion: 0 },
  { id: "gpt-5-medium", inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.125, cacheCreationPerMillion: 0 },
  { id: "gpt-5-high", inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.125, cacheCreationPerMillion: 0 },
  { id: "gpt-5-minimal", inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.125, cacheCreationPerMillion: 0 },
  { id: "gpt-5-codex", inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.125, cacheCreationPerMillion: 0 },
  { id: "gpt-5-codex-low", inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.125, cacheCreationPerMillion: 0 },
  { id: "gpt-5-codex-medium", inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.125, cacheCreationPerMillion: 0 },
  { id: "gpt-5-codex-high", inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.125, cacheCreationPerMillion: 0 },
  { id: "gpt-5-codex-mini", inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.125, cacheCreationPerMillion: 0 },
  { id: "gpt-5-codex-mini-medium", inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.125, cacheCreationPerMillion: 0 },
  { id: "gpt-5-codex-mini-high", inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.125, cacheCreationPerMillion: 0 },
  { id: "o3", inputPerMillion: 2, outputPerMillion: 8, cacheReadPerMillion: 0.5, cacheCreationPerMillion: 0 },
  { id: "o4-mini", inputPerMillion: 1.1, outputPerMillion: 4.4, cacheReadPerMillion: 0.275, cacheCreationPerMillion: 0 },
  { id: "gpt-4.1", inputPerMillion: 2, outputPerMillion: 8, cacheReadPerMillion: 0.5, cacheCreationPerMillion: 0 },
  { id: "gpt-4.1-mini", inputPerMillion: 0.4, outputPerMillion: 1.6, cacheReadPerMillion: 0.1, cacheCreationPerMillion: 0 },
  { id: "gpt-4.1-nano", inputPerMillion: 0.1, outputPerMillion: 0.4, cacheReadPerMillion: 0.025, cacheCreationPerMillion: 0 },
  { id: "gpt-5.5-pro", inputPerMillion: 30, outputPerMillion: 180, cacheReadPerMillion: 0, cacheCreationPerMillion: 0 },
  { id: "gpt-5.4-pro", inputPerMillion: 30, outputPerMillion: 180, cacheReadPerMillion: 0, cacheCreationPerMillion: 0 },
  { id: "gpt-5.2-pro", inputPerMillion: 21, outputPerMillion: 168, cacheReadPerMillion: 0, cacheCreationPerMillion: 0 },
  { id: "gpt-4o", inputPerMillion: 2.5, outputPerMillion: 10, cacheReadPerMillion: 1.25, cacheCreationPerMillion: 0 },
  { id: "gpt-4o-mini", inputPerMillion: 0.15, outputPerMillion: 0.6, cacheReadPerMillion: 0.075, cacheCreationPerMillion: 0 },
  { id: "gemini-4-neon", inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.15, cacheCreationPerMillion: 0 },
  { id: "gemini-4-argon", inputPerMillion: 2, outputPerMillion: 10, cacheReadPerMillion: 0.1, cacheCreationPerMillion: 0 },
  { id: "gemini-4-carbon", inputPerMillion: 2, outputPerMillion: 10, cacheReadPerMillion: 0.1, cacheCreationPerMillion: 0 },
  { id: "gemini-4-hydrogen", inputPerMillion: 1.5, outputPerMillion: 7.5, cacheReadPerMillion: 0.075, cacheCreationPerMillion: 0 },
  { id: "gemini-3.8-flash", inputPerMillion: 0.75, outputPerMillion: 3.75, cacheReadPerMillion: 0.075, cacheCreationPerMillion: 0 },
  { id: "gemini-3.7-flash", inputPerMillion: 0.75, outputPerMillion: 3.75, cacheReadPerMillion: 0.075, cacheCreationPerMillion: 0 },
  { id: "gemini-3.6-flash", inputPerMillion: 0.75, outputPerMillion: 3.75, cacheReadPerMillion: 0.075, cacheCreationPerMillion: 0 },
  { id: "gemini-3.5-flash", inputPerMillion: 1.5, outputPerMillion: 9, cacheReadPerMillion: 0.15, cacheCreationPerMillion: 0 },
  { id: "gemini-3.5-flash-lite", inputPerMillion: 0.3, outputPerMillion: 2.5, cacheReadPerMillion: 0.03, cacheCreationPerMillion: 0 },
  { id: "gemini-3.1-pro-preview", inputPerMillion: 2, outputPerMillion: 12, cacheReadPerMillion: 0.2, cacheCreationPerMillion: 0 },
  { id: "gemini-3.1-flash-lite", inputPerMillion: 0.25, outputPerMillion: 1.5, cacheReadPerMillion: 0.025, cacheCreationPerMillion: 0 },
  { id: "gemini-3.1-flash-lite-preview", inputPerMillion: 0.25, outputPerMillion: 1.5, cacheReadPerMillion: 0.025, cacheCreationPerMillion: 0 },
  { id: "gemini-3-pro-preview", inputPerMillion: 2, outputPerMillion: 12, cacheReadPerMillion: 0.2, cacheCreationPerMillion: 0 },
  { id: "gemini-3-flash-preview", inputPerMillion: 0.5, outputPerMillion: 3, cacheReadPerMillion: 0.05, cacheCreationPerMillion: 0 },
  { id: "gemini-2.5-pro", inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.125, cacheCreationPerMillion: 0 },
  { id: "gemini-2.5-flash", inputPerMillion: 0.3, outputPerMillion: 2.5, cacheReadPerMillion: 0.03, cacheCreationPerMillion: 0 },
  { id: "gemini-2.5-flash-lite", inputPerMillion: 0.1, outputPerMillion: 0.4, cacheReadPerMillion: 0.01, cacheCreationPerMillion: 0 },
  { id: "gemini-2.0-flash", inputPerMillion: 0.1, outputPerMillion: 0.4, cacheReadPerMillion: 0.025, cacheCreationPerMillion: 0 },
  { id: "step-5-preview", inputPerMillion: 0.98, outputPerMillion: 2.8, cacheReadPerMillion: 0.1, cacheCreationPerMillion: 0 },
  { id: "step-3.7-flash", inputPerMillion: 0.19, outputPerMillion: 1.13, cacheReadPerMillion: 0.04, cacheCreationPerMillion: 0 },
  { id: "step-3.5-flash", inputPerMillion: 0.1, outputPerMillion: 0.3, cacheReadPerMillion: 0.02, cacheCreationPerMillion: 0 },
  { id: "step-3.5-flash-2603", inputPerMillion: 0.1, outputPerMillion: 0.3, cacheReadPerMillion: 0.02, cacheCreationPerMillion: 0 },
  { id: "doubao-seed-2-1-pro", inputPerMillion: 0.84, outputPerMillion: 4.2, cacheReadPerMillion: 0.17, cacheCreationPerMillion: 0 },
  { id: "doubao-seed-2-1-turbo", inputPerMillion: 0.42, outputPerMillion: 2.1, cacheReadPerMillion: 0.08, cacheCreationPerMillion: 0 },
  { id: "doubao-seed-code", inputPerMillion: 0.17, outputPerMillion: 1.11, cacheReadPerMillion: 0.02, cacheCreationPerMillion: 0 },
  { id: "doubao-seed-2-0-pro", inputPerMillion: 0.47, outputPerMillion: 2.37, cacheReadPerMillion: 0.09, cacheCreationPerMillion: 0 },
  { id: "doubao-seed-2-0-code", inputPerMillion: 0.47, outputPerMillion: 2.37, cacheReadPerMillion: 0.09, cacheCreationPerMillion: 0 },
  { id: "doubao-seed-2-0-code-preview-latest", inputPerMillion: 0.47, outputPerMillion: 2.37, cacheReadPerMillion: 0.09, cacheCreationPerMillion: 0 },
  { id: "doubao-seed-2-0-lite", inputPerMillion: 0.08, outputPerMillion: 0.5, cacheReadPerMillion: 0.017, cacheCreationPerMillion: 0 },
  { id: "doubao-seed-2-0-mini", inputPerMillion: 0.03, outputPerMillion: 0.31, cacheReadPerMillion: 0.0056, cacheCreationPerMillion: 0 },
  { id: "deepseek-v3.2", inputPerMillion: 0.28, outputPerMillion: 0.42, cacheReadPerMillion: 0.028, cacheCreationPerMillion: 0 },
  { id: "deepseek-v3.1", inputPerMillion: 0.55, outputPerMillion: 1.67, cacheReadPerMillion: 0.055, cacheCreationPerMillion: 0 },
  { id: "deepseek-v3", inputPerMillion: 0.28, outputPerMillion: 1.11, cacheReadPerMillion: 0.028, cacheCreationPerMillion: 0 },
  { id: "deepseek-chat", inputPerMillion: 0.44, outputPerMillion: 1.32, cacheReadPerMillion: 0.014, cacheCreationPerMillion: 0 },
  { id: "deepseek-reasoner", inputPerMillion: 0.44, outputPerMillion: 1.32, cacheReadPerMillion: 0.014, cacheCreationPerMillion: 0 },
  { id: "deepseek-flash", inputPerMillion: 0.3, outputPerMillion: 1.2, cacheReadPerMillion: 0.006, cacheCreationPerMillion: 0 },
  { id: "deepseek-v4.1-flash", inputPerMillion: 0.3, outputPerMillion: 1.2, cacheReadPerMillion: 0.006, cacheCreationPerMillion: 0 },
  { id: "deepseek-v4-flash", inputPerMillion: 0.3, outputPerMillion: 1.2, cacheReadPerMillion: 0.006, cacheCreationPerMillion: 0 },
  { id: "deepseek-v4-flash-0731", inputPerMillion: 0.3, outputPerMillion: 1.2, cacheReadPerMillion: 0.006, cacheCreationPerMillion: 0 },
  { id: "deepseek-v4-flash-vision-exp", inputPerMillion: 0.3, outputPerMillion: 1.2, cacheReadPerMillion: 0.006, cacheCreationPerMillion: 0 },
  { id: "deepseek-v4-pro", inputPerMillion: 1.32, outputPerMillion: 3.96, cacheReadPerMillion: 0.044, cacheCreationPerMillion: 0 },
  { id: "kimi-k2-thinking", inputPerMillion: 0.55, outputPerMillion: 2.2, cacheReadPerMillion: 0.1, cacheCreationPerMillion: 0 },
  { id: "kimi-k2-0905", inputPerMillion: 0.55, outputPerMillion: 2.2, cacheReadPerMillion: 0.1, cacheCreationPerMillion: 0 },
  { id: "kimi-k2-turbo", inputPerMillion: 1.11, outputPerMillion: 8.06, cacheReadPerMillion: 0.14, cacheCreationPerMillion: 0 },
  { id: "kimi-k2.5", inputPerMillion: 0.6, outputPerMillion: 3, cacheReadPerMillion: 0.1, cacheCreationPerMillion: 0 },
  { id: "kimi-k2.6", inputPerMillion: 0.95, outputPerMillion: 4, cacheReadPerMillion: 0.16, cacheCreationPerMillion: 0 },
  { id: "kimi-k2.7-code", inputPerMillion: 0.95, outputPerMillion: 4, cacheReadPerMillion: 0.19, cacheCreationPerMillion: 0 },
  { id: "kimi-k2.7-code-highspeed", inputPerMillion: 1.9, outputPerMillion: 8, cacheReadPerMillion: 0.38, cacheCreationPerMillion: 0 },
  { id: "kimi-k3", inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3, cacheCreationPerMillion: 3 },
  { id: "k3", inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3, cacheCreationPerMillion: 3 },
  { id: "kimi-k3.1-pro", inputPerMillion: 2, outputPerMillion: 10, cacheReadPerMillion: 0.2, cacheCreationPerMillion: 2 },
  { id: "kimi-k3.1-pro-highspeed", inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.2, cacheCreationPerMillion: 4 },
  { id: "k3.1-pro", inputPerMillion: 2, outputPerMillion: 10, cacheReadPerMillion: 0.2, cacheCreationPerMillion: 2 },
  { id: "k3.1-pro-highspeed", inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.2, cacheCreationPerMillion: 4 },
  { id: "hunyuan-hy3", inputPerMillion: 0.14, outputPerMillion: 0.56, cacheReadPerMillion: 0.035, cacheCreationPerMillion: 0 },
  { id: "hy3", inputPerMillion: 0.14, outputPerMillion: 0.56, cacheReadPerMillion: 0.035, cacheCreationPerMillion: 0 },
  { id: "hy4-preview", inputPerMillion: 0.84, outputPerMillion: 2.52, cacheReadPerMillion: 0.042, cacheCreationPerMillion: 0 },
  { id: "minimax-m2.1", inputPerMillion: 0.3, outputPerMillion: 1.2, cacheReadPerMillion: 0.03, cacheCreationPerMillion: 0.375 },
  { id: "minimax-m2.1-lightning", inputPerMillion: 0.27, outputPerMillion: 2.33, cacheReadPerMillion: 0.03, cacheCreationPerMillion: 0 },
  { id: "minimax-m2", inputPerMillion: 0.3, outputPerMillion: 1.2, cacheReadPerMillion: 0.03, cacheCreationPerMillion: 0.375 },
  { id: "minimax-m2.5", inputPerMillion: 0.3, outputPerMillion: 1.2, cacheReadPerMillion: 0.03, cacheCreationPerMillion: 0.375 },
  { id: "minimax-m2.5-lightning", inputPerMillion: 0.3, outputPerMillion: 2.4, cacheReadPerMillion: 0.03, cacheCreationPerMillion: 0 },
  { id: "minimax-m2.7", inputPerMillion: 0.3, outputPerMillion: 1.2, cacheReadPerMillion: 0.06, cacheCreationPerMillion: 0.375 },
  { id: "minimax-m2.7-highspeed", inputPerMillion: 0.6, outputPerMillion: 2.4, cacheReadPerMillion: 0.06, cacheCreationPerMillion: 0.375 },
  { id: "minimax-m3", inputPerMillion: 0.3, outputPerMillion: 1.2, cacheReadPerMillion: 0.06, cacheCreationPerMillion: 0 },
  { id: "minimax-m3.1-flash", inputPerMillion: 0.15, outputPerMillion: 0.6, cacheReadPerMillion: 0.015, cacheCreationPerMillion: 0 },
  { id: "glm-4.7", inputPerMillion: 0.6, outputPerMillion: 2.2, cacheReadPerMillion: 0.11, cacheCreationPerMillion: 0 },
  { id: "glm-4.6", inputPerMillion: 0.6, outputPerMillion: 2.2, cacheReadPerMillion: 0.11, cacheCreationPerMillion: 0 },
  { id: "glm-5", inputPerMillion: 1, outputPerMillion: 3.2, cacheReadPerMillion: 0.2, cacheCreationPerMillion: 0 },
  { id: "glm-5.1", inputPerMillion: 1.4, outputPerMillion: 4.4, cacheReadPerMillion: 0.26, cacheCreationPerMillion: 0 },
  { id: "glm-5.2", inputPerMillion: 1.4, outputPerMillion: 4.4, cacheReadPerMillion: 0.26, cacheCreationPerMillion: 0 },
  { id: "glm-5.3", inputPerMillion: 1.4, outputPerMillion: 4.4, cacheReadPerMillion: 0.26, cacheCreationPerMillion: 0 },
  { id: "glm-5.3-flash", inputPerMillion: 0.15, outputPerMillion: 0.5, cacheReadPerMillion: 0.03, cacheCreationPerMillion: 0 },
  { id: "glm-5.3-flashx", inputPerMillion: 0.37, outputPerMillion: 1.25, cacheReadPerMillion: 0.075, cacheCreationPerMillion: 0 },
  { id: "glm-5-turbo", inputPerMillion: 1.2, outputPerMillion: 4, cacheReadPerMillion: 0.24, cacheCreationPerMillion: 0 },
  { id: "glm-5v-turbo", inputPerMillion: 1.2, outputPerMillion: 4, cacheReadPerMillion: 0.24, cacheCreationPerMillion: 0 },
  { id: "mimo-v2-flash", inputPerMillion: 0.09, outputPerMillion: 0.29, cacheReadPerMillion: 0.009, cacheCreationPerMillion: 0 },
  { id: "mimo-v2-pro", inputPerMillion: 0.435, outputPerMillion: 0.87, cacheReadPerMillion: 0.0036, cacheCreationPerMillion: 0 },
  { id: "mimo-v2.5", inputPerMillion: 0.14, outputPerMillion: 0.28, cacheReadPerMillion: 0.0028, cacheCreationPerMillion: 0 },
  { id: "mimo-v2.5-pro", inputPerMillion: 0.435, outputPerMillion: 0.87, cacheReadPerMillion: 0.0036, cacheCreationPerMillion: 0 },
  { id: "qwen4-max", inputPerMillion: 1.5, outputPerMillion: 4.5, cacheReadPerMillion: 0.075, cacheCreationPerMillion: 1.875 },
  { id: "qwen3.8-max", inputPerMillion: 2, outputPerMillion: 6, cacheReadPerMillion: 0.25, cacheCreationPerMillion: 2.5 },
  { id: "qwen3.8-flash", inputPerMillion: 0.15, outputPerMillion: 0.47, cacheReadPerMillion: 0.016, cacheCreationPerMillion: 0.2 },
  { id: "qwen3.8-2.4t-a95b", inputPerMillion: 2, outputPerMillion: 6, cacheReadPerMillion: 0.25, cacheCreationPerMillion: 2.5 },
  { id: "qwen3.8-27b", inputPerMillion: 0.5, outputPerMillion: 3, cacheReadPerMillion: 0.1, cacheCreationPerMillion: 0.625 },
  { id: "qwen3.7-max", inputPerMillion: 2.5, outputPerMillion: 7.5, cacheReadPerMillion: 0.25, cacheCreationPerMillion: 0 },
  { id: "qwen3.7-plus", inputPerMillion: 0.4, outputPerMillion: 1.6, cacheReadPerMillion: 0.08, cacheCreationPerMillion: 0 },
  { id: "qwen3.7-flash", inputPerMillion: 0.03, outputPerMillion: 0.13, cacheReadPerMillion: 0.006, cacheCreationPerMillion: 0.0375 },
  { id: "qwen3.6-27b", inputPerMillion: 0.6, outputPerMillion: 3.6, cacheReadPerMillion: 0, cacheCreationPerMillion: 0 },
  { id: "qwen3.8-omni-flash", inputPerMillion: 0.15, outputPerMillion: 0.47, cacheReadPerMillion: 0.016, cacheCreationPerMillion: 0 },
  { id: "qwen3.6-plus", inputPerMillion: 0.325, outputPerMillion: 1.95, cacheReadPerMillion: 0.065, cacheCreationPerMillion: 0 },
  { id: "qwen3.6-flash", inputPerMillion: 0.1875, outputPerMillion: 1.125, cacheReadPerMillion: 0.0375, cacheCreationPerMillion: 0 },
  { id: "qwen3.5-plus", inputPerMillion: 0.26, outputPerMillion: 1.56, cacheReadPerMillion: 0.052, cacheCreationPerMillion: 0 },
  { id: "qwen3-max", inputPerMillion: 0.78, outputPerMillion: 3.9, cacheReadPerMillion: 0, cacheCreationPerMillion: 0 },
  { id: "qwen3-235b-a22b", inputPerMillion: 0.7, outputPerMillion: 8.4, cacheReadPerMillion: 0, cacheCreationPerMillion: 0 },
  { id: "qwen3-coder-plus", inputPerMillion: 0.65, outputPerMillion: 3.25, cacheReadPerMillion: 0.13, cacheCreationPerMillion: 0 },
  { id: "qwen3-coder-480b", inputPerMillion: 0.65, outputPerMillion: 3.25, cacheReadPerMillion: 0, cacheCreationPerMillion: 0 },
  { id: "qwen3-coder-480b-a35b-instruct", inputPerMillion: 0.65, outputPerMillion: 3.25, cacheReadPerMillion: 0, cacheCreationPerMillion: 0 },
  { id: "qwen3-coder-flash", inputPerMillion: 0.195, outputPerMillion: 0.975, cacheReadPerMillion: 0.039, cacheCreationPerMillion: 0 },
  { id: "qwen3-coder-next", inputPerMillion: 0.12, outputPerMillion: 0.75, cacheReadPerMillion: 0, cacheCreationPerMillion: 0 },
  { id: "qwq-plus", inputPerMillion: 0.8, outputPerMillion: 2.4, cacheReadPerMillion: 0, cacheCreationPerMillion: 0 },
  { id: "qwq-32b", inputPerMillion: 0.2, outputPerMillion: 0.6, cacheReadPerMillion: 0, cacheCreationPerMillion: 0 },
  { id: "qwen3-32b", inputPerMillion: 0.16, outputPerMillion: 0.64, cacheReadPerMillion: 0, cacheCreationPerMillion: 0 },
  { id: "grok-4.7", inputPerMillion: 2, outputPerMillion: 6, cacheReadPerMillion: 0.5, cacheCreationPerMillion: 0 },
  { id: "grok-4.6", inputPerMillion: 2, outputPerMillion: 6, cacheReadPerMillion: 0.5, cacheCreationPerMillion: 0 },
  { id: "grok-4.5", inputPerMillion: 2, outputPerMillion: 6, cacheReadPerMillion: 0.3, cacheCreationPerMillion: 0 },
  { id: "grok-4.5-build", inputPerMillion: 2, outputPerMillion: 6, cacheReadPerMillion: 0.3, cacheCreationPerMillion: 0 },
  { id: "grok-4.6-build", inputPerMillion: 2, outputPerMillion: 6, cacheReadPerMillion: 0.5, cacheCreationPerMillion: 0 },
  { id: "grok-4.7-build", inputPerMillion: 2, outputPerMillion: 6, cacheReadPerMillion: 0.5, cacheCreationPerMillion: 0 },
  { id: "grok-4.7-build-fast", inputPerMillion: 4, outputPerMillion: 12, cacheReadPerMillion: 1, cacheCreationPerMillion: 0 },
  { id: "grok-4.3", inputPerMillion: 1.25, outputPerMillion: 2.5, cacheReadPerMillion: 0.2, cacheCreationPerMillion: 0 },
  { id: "grok-4.20-0309-reasoning", inputPerMillion: 1.25, outputPerMillion: 2.5, cacheReadPerMillion: 0.2, cacheCreationPerMillion: 0 },
  { id: "grok-4.20-0309-non-reasoning", inputPerMillion: 1.25, outputPerMillion: 2.5, cacheReadPerMillion: 0.2, cacheCreationPerMillion: 0 },
  { id: "grok-4-1-fast-reasoning", inputPerMillion: 0.2, outputPerMillion: 0.5, cacheReadPerMillion: 0.05, cacheCreationPerMillion: 0 },
  { id: "grok-4-1-fast-non-reasoning", inputPerMillion: 0.2, outputPerMillion: 0.5, cacheReadPerMillion: 0.05, cacheCreationPerMillion: 0 },
  { id: "grok-4", inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.75, cacheCreationPerMillion: 0 },
  { id: "grok-code-fast-1", inputPerMillion: 1, outputPerMillion: 2, cacheReadPerMillion: 0.2, cacheCreationPerMillion: 0 },
  { id: "grok-build-0.1", inputPerMillion: 1, outputPerMillion: 2, cacheReadPerMillion: 0.2, cacheCreationPerMillion: 0 },
  { id: "grok-3", inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.75, cacheCreationPerMillion: 0 },
  { id: "grok-3-mini", inputPerMillion: 0.25, outputPerMillion: 0.5, cacheReadPerMillion: 0.075, cacheCreationPerMillion: 0 },
  { id: "mistral-medium-3.5", inputPerMillion: 1.5, outputPerMillion: 7.5, cacheReadPerMillion: 0, cacheCreationPerMillion: 0 },
  { id: "mistral-small-4", inputPerMillion: 0.1, outputPerMillion: 0.3, cacheReadPerMillion: 0.01, cacheCreationPerMillion: 0 },
  { id: "devstral-small-2-2512", inputPerMillion: 0.1, outputPerMillion: 0.3, cacheReadPerMillion: 0.01, cacheCreationPerMillion: 0 },
  { id: "magistral-small", inputPerMillion: 0.5, outputPerMillion: 1.5, cacheReadPerMillion: 0, cacheCreationPerMillion: 0 },
  { id: "codestral-2508", inputPerMillion: 0.3, outputPerMillion: 0.9, cacheReadPerMillion: 0.03, cacheCreationPerMillion: 0 },
  { id: "devstral-small-1.1", inputPerMillion: 0.07, outputPerMillion: 0.28, cacheReadPerMillion: 0.01, cacheCreationPerMillion: 0 },
  { id: "devstral-2-2512", inputPerMillion: 0.4, outputPerMillion: 2, cacheReadPerMillion: 0.04, cacheCreationPerMillion: 0 },
  { id: "devstral-medium", inputPerMillion: 0.4, outputPerMillion: 2, cacheReadPerMillion: 0.04, cacheCreationPerMillion: 0 },
  { id: "mistral-large-3-2512", inputPerMillion: 0.5, outputPerMillion: 1.5, cacheReadPerMillion: 0.05, cacheCreationPerMillion: 0 },
  { id: "mistral-medium-3.1", inputPerMillion: 0.4, outputPerMillion: 2, cacheReadPerMillion: 0.04, cacheCreationPerMillion: 0 },
  { id: "mistral-small-3.2-24b", inputPerMillion: 0.075, outputPerMillion: 0.2, cacheReadPerMillion: 0.01, cacheCreationPerMillion: 0 },
  { id: "magistral-medium", inputPerMillion: 2, outputPerMillion: 5, cacheReadPerMillion: 0, cacheCreationPerMillion: 0 },
  { id: "command-a", inputPerMillion: 2.5, outputPerMillion: 10, cacheReadPerMillion: 0, cacheCreationPerMillion: 0 },
  { id: "command-r-plus", inputPerMillion: 2.5, outputPerMillion: 10, cacheReadPerMillion: 0, cacheCreationPerMillion: 0 },
  { id: "command-r", inputPerMillion: 0.15, outputPerMillion: 0.6, cacheReadPerMillion: 0, cacheCreationPerMillion: 0 },
  { id: "o3-pro", inputPerMillion: 20, outputPerMillion: 80, cacheReadPerMillion: 0, cacheCreationPerMillion: 0 },
  { id: "o3-mini", inputPerMillion: 1.1, outputPerMillion: 4.4, cacheReadPerMillion: 0.55, cacheCreationPerMillion: 0 },
  { id: "o1", inputPerMillion: 15, outputPerMillion: 60, cacheReadPerMillion: 7.5, cacheCreationPerMillion: 0 },
  { id: "o1-mini", inputPerMillion: 0.55, outputPerMillion: 2.2, cacheReadPerMillion: 0.55, cacheCreationPerMillion: 0 },
  { id: "codex-mini", inputPerMillion: 0.75, outputPerMillion: 3, cacheReadPerMillion: 0.025, cacheCreationPerMillion: 0 },
  { id: "gpt-5-mini", inputPerMillion: 0.25, outputPerMillion: 2, cacheReadPerMillion: 0.025, cacheCreationPerMillion: 0 },
  { id: "gpt-5-nano", inputPerMillion: 0.05, outputPerMillion: 0.4, cacheReadPerMillion: 0.005, cacheCreationPerMillion: 0 },
  { id: "mimo-v2.6-pro", inputPerMillion: 0.435, outputPerMillion: 0.87, cacheReadPerMillion: 0.0036, cacheCreationPerMillion: 0 },
  { id: "mimo-v2.6-flash", inputPerMillion: 0.14, outputPerMillion: 0.28, cacheReadPerMillion: 0.0028, cacheCreationPerMillion: 0 },
  { id: "mimo-v2.6-pro-ultraspeed", inputPerMillion: 4.35, outputPerMillion: 8.7, cacheReadPerMillion: 0.036, cacheCreationPerMillion: 0 },
  { id: "claude-sonnet-4", inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3, cacheCreationPerMillion: 3.75 },
  { id: "claude-sonnet-4-5", inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3, cacheCreationPerMillion: 3.75 },
  { id: "claude-opus-4-5", inputPerMillion: 5, outputPerMillion: 25, cacheReadPerMillion: 0.5, cacheCreationPerMillion: 6.25 },
  { id: "claude-opus-4-1", inputPerMillion: 15, outputPerMillion: 75, cacheReadPerMillion: 1.5, cacheCreationPerMillion: 18.75 },
  { id: "claude-opus-4", inputPerMillion: 15, outputPerMillion: 75, cacheReadPerMillion: 1.5, cacheCreationPerMillion: 18.75 },
  { id: "claude-haiku-4-5", inputPerMillion: 1, outputPerMillion: 5, cacheReadPerMillion: 0.1, cacheCreationPerMillion: 1.25 },
  { id: "claude-3-7-sonnet", inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3, cacheCreationPerMillion: 3.75 },
  { id: "claude-3-5-sonnet", inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3, cacheCreationPerMillion: 3.75 },
  { id: "claude-3-5-haiku", inputPerMillion: 0.8, outputPerMillion: 4, cacheReadPerMillion: 0.08, cacheCreationPerMillion: 1 },
  { id: "codex-mini-latest", inputPerMillion: 1.5, outputPerMillion: 6, cacheReadPerMillion: 0.375, cacheCreationPerMillion: 0 },
  { id: "deepseek-r1", inputPerMillion: 0.55, outputPerMillion: 2.19, cacheReadPerMillion: 0.14, cacheCreationPerMillion: 0 },
  { id: "kimi-k2", inputPerMillion: 0.55, outputPerMillion: 2.2, cacheReadPerMillion: 0.1, cacheCreationPerMillion: 0 },
  { id: "kimi-for-coding", inputPerMillion: 0.55, outputPerMillion: 2.2, cacheReadPerMillion: 0.1, cacheCreationPerMillion: 0 },
  { id: "gemini-flash-worker-agy", inputPerMillion: 0.5, outputPerMillion: 3, cacheReadPerMillion: 0.05, cacheCreationPerMillion: 0 },
  { id: "gemini-3.8-pro", inputPerMillion: 2, outputPerMillion: 12, cacheReadPerMillion: 0.2, cacheCreationPerMillion: 0 },
  { id: "gemini-3.1-pro", inputPerMillion: 2, outputPerMillion: 12, cacheReadPerMillion: 0.2, cacheCreationPerMillion: 0 },
  { id: "gemini-3-pro", inputPerMillion: 2, outputPerMillion: 12, cacheReadPerMillion: 0.2, cacheCreationPerMillion: 0 },
  { id: "gemini-3-flash", inputPerMillion: 0.5, outputPerMillion: 3, cacheReadPerMillion: 0.05, cacheCreationPerMillion: 0 },
  { id: "glm-4.5", inputPerMillion: 0.6, outputPerMillion: 2.2, cacheReadPerMillion: 0.11, cacheCreationPerMillion: 0 },
  { id: "qwen3-coder", inputPerMillion: 0.3, outputPerMillion: 1.2, cacheReadPerMillion: 0.06, cacheCreationPerMillion: 0 },
];

const EXACT_MAP = new Map<string, ModelPricingEntry>(
  BUILTIN_PRICING.map((entry) => [entry.id, entry]),
);

// Longest IDs first so prefix matching picks "gpt-5.4-mini" before "gpt-5.4" or "gpt-5".
const PREFIX_SORTED = [...BUILTIN_PRICING].sort((a, b) => b.id.length - a.id.length);

export function normalizeModelId(raw: string | undefined | null): string {
  const trimmed = String(raw ?? "").trim().toLowerCase();
  if (!trimmed || trimmed === "unknown" || trimmed === "agent-loop") return "unknown";
  // Strip provider prefix like "anthropic/claude-sonnet-4-6" or "openai/gpt-5.4"
  const slashIdx = trimmed.lastIndexOf("/");
  let id = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
  // Strip Bedrock / regional wrapper prefixes like "global.anthropic.claude-opus-4-6-v1:0"
  id = id.replace(/^(?:global|us|eu|apac)\.anthropic\./, "");
  // Strip ":variant" suffix and "[1m]" context tag, convert "@effort" / "@date" to "-"
  id = id.replace(/:.*$/, "").replace(/\[1m\]$/, "").replace(/@/g, "-");
  // Strip Bedrock "-v1" / "-v2" revision suffix
  id = id.replace(/-v\d+$/, "");
  // Normalize dot/underscore in claude version names ("claude-4.5-sonnet" / "claude-sonnet-4.6")
  if (id.startsWith("claude-")) {
    id = id.replace(/(\d+)\.(\d+)/g, "$1-$2");
  }
  return id || "unknown";
}

function stripTrailingQualifiers(id: string): string {
  return id
    .replace(/-(?:20\d{6}|20\d{2}-\d{2}-\d{2})$/, "")
    .replace(/-(?:xhigh|high|medium|low|minimal|fast|spark|tiered|orchestrator|preview|thinking|latest)$/, "");
}

export function lookupModelPricing(rawModel: string | undefined | null): ModelPricingEntry | null {
  const norm = normalizeModelId(rawModel);
  if (norm === "unknown") return null;

  const exact = EXACT_MAP.get(norm);
  if (exact) return exact;

  let stripped = stripTrailingQualifiers(norm);
  stripped = stripTrailingQualifiers(stripped);
  stripped = stripTrailingQualifiers(stripped);
  const exactStripped = EXACT_MAP.get(stripped);
  if (exactStripped) return exactStripped;

  for (const entry of PREFIX_SORTED) {
    if (
      norm === entry.id ||
      norm.startsWith(`${entry.id}-`) ||
      norm.startsWith(`${entry.id}.`) ||
      stripped === entry.id ||
      stripped.startsWith(`${entry.id}-`)
    ) {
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
