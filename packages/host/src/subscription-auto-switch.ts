import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AgentKind } from "@orbis/protocol";
import {
  evaluateAgentQuota,
  evaluateStandbyAccountQuota,
  isSubscriptionQuotaAgentKind,
  resolveAgyTargetPools,
  SUBSCRIPTION_QUOTA_AGENTS,
  subscriptionQuotaKindForAgent,
  type EvaluatedAgentQuota,
  type EvaluatedStandbyAccountQuota,
  type RawStandbyAccountQuotaItem,
  type RawSubscriptionQuotaResultItem,
  type SubscriptionQuotaAgentKind,
} from "./bot-quota-awareness.js";

/** Fallback cooldown when a usage-limit stop reports no explicit reset timestamp (5 hours, matching Orca). */
export const DEFAULT_FALLBACK_COOLDOWN_MS = 5 * 60 * 60 * 1000;
/** Maximum accepted future reset horizon (31 days); anything beyond is treated as unbounded/unknown reset. */
export const MAX_ACCEPTABLE_RESET_HORIZON_MS = 31 * 24 * 60 * 60 * 1000;
/** Maximum onward hops across consecutive signed-out or immediately-limited standby accounts. */
export const MAX_ONWARD_SWITCH_HOPS = 3;
/** Maximum handled cut IDs retained per subscription agent family. */
const MAX_HANDLED_CUTS_PER_AGENT = 128;

export type UsageLimitScope =
  | "all"
  | "5h"
  | "7d"
  | "fableWeekly"
  | "ordinaryWeekly"
  | "gemini"
  | "gemini-carbon"
  | "gemini-argon"
  | "3p";

export type DetectedUsageLimit = {
  kind: "quota" | "prediction_denied";
  scope: UsageLimitScope;
  resetsAt?: number;
  detail: string;
};

export type AutomaticSwitchSkipReason =
  | "disabled"
  | "superseded-by-manual-choice"
  | "already-handled"
  | "no-other-account"
  | "all-paused"
  | "all-cooling-down"
  | "not-signed-in"
  | "history-cannot-move"
  | "agent-busy-deferred"
  | "switch-failed";

export type SubscriptionAutoSwitchPersistedState = {
  version: 1;
  /** Whether automatic multi-account subscription switching is enabled on this Host. */
  enabled: boolean;
  /** Whether interrupted live sessions / Bot workers automatically continue after switching accounts. */
  autoContinue: boolean;
  /** Per-agent paused account IDs (skipped by automatic switching; manual switching still works). */
  pausedAccounts: Partial<Record<SubscriptionQuotaAgentKind, string[]>>;
  /** Per-agent explicit account priority order. Unlisted accounts follow their natural saved order. */
  accountOrder: Partial<Record<SubscriptionQuotaAgentKind, string[]>>;
  /** Proven cooldown timestamps (`<accountKey>` or `<accountKey>#<scope>` -> epoch ms). */
  accountCooldowns: Partial<Record<SubscriptionQuotaAgentKind, Record<string, number>>>;
  /** Guessed fallback cooldown timestamps written when no reset time was given; cleared early when quota shows room. */
  fallbackCooldowns: Partial<Record<SubscriptionQuotaAgentKind, Record<string, number>>>;
  /** Epoch ms when the user last manually selected an account or turned switching off per agent. */
  switchFloors: Partial<Record<SubscriptionQuotaAgentKind, number>>;
  /** Recently handled cut identities (`<sessionKey>:<turnId>`) per agent to prevent duplicate rotations. */
  handledCuts: Partial<Record<SubscriptionQuotaAgentKind, string[]>>;
};

export type SubscriptionAutoSwitchPublicAgentState = {
  agentKind: SubscriptionQuotaAgentKind;
  pausedAccountIds: string[];
  accountOrder: string[];
  cooldowns: Record<string, number>;
  switchFloor: number;
};

export type SubscriptionAutoSwitchPublicState = {
  enabled: boolean;
  autoContinue: boolean;
  agents: Record<SubscriptionQuotaAgentKind, SubscriptionAutoSwitchPublicAgentState>;
};

export type SubscriptionAutoSwitchUpdatePatch = {
  enabled?: boolean;
  autoContinue?: boolean;
  agentKind?: SubscriptionQuotaAgentKind;
  pauseAccountId?: string;
  resumeAccountId?: string;
  setPausedAccountIds?: string[];
  accountOrder?: string[];
  moveAccountOrder?: { accountId: string; delta: number; currentIds?: string[] };
  clearCooldowns?: boolean;
};

export type RuntimeUsageLimitCutInput = {
  runtimeId: string;
  sessionId?: string | null;
  agentKind: AgentKind;
  turnId: string;
  turnEndedAt?: number;
  model?: string | null;
  errorText?: string | null;
  errorCode?: string | null;
  /** When set, indicates a continuation attempt on an auto-switched account failed immediately. */
  onwardFromAccountId?: string;
  onwardCause?: "signed-out" | "quota";
};

export type SubscriptionAutoSwitchOutcome =
  | {
      switched: true;
      agentKind: SubscriptionQuotaAgentKind;
      fromAccountId?: string;
      fromAccountLabel?: string;
      toAccountId: string;
      toAccountLabel: string;
      hop: number;
      continued: boolean;
      notice: string;
    }
  | {
      switched: false;
      agentKind: SubscriptionQuotaAgentKind;
      reason: AutomaticSwitchSkipReason;
      resetsAt?: number;
      notice?: string;
    };

type Obj = Record<string, unknown>;
const isObject = (value: unknown): value is Obj =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAY_MS = 24 * 60 * 60 * 1000;

function validFutureReset(value: number | undefined, now: number): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= now) return undefined;
  return value - now <= MAX_ACCEPTABLE_RESET_HORIZON_MS ? Math.round(value) : undefined;
}

/**
 * Circular candidate ordering matching Orca's `accountsAfterInOrder`:
 * walks saved accounts after `currentId` in `ordered`, wrapping around to earlier accounts.
 */
export function accountsAfterInOrder<T extends { id: string }>(
  items: readonly T[],
  currentId: string | null | undefined,
  customOrder?: readonly string[],
): T[] {
  const ordered = applyAccountOrder(items, customOrder);
  const idx = currentId ? ordered.findIndex((item) => item.id === currentId) : -1;
  if (idx < 0) {
    return ordered.filter((item) => item.id !== currentId);
  }
  return [...ordered.slice(idx + 1), ...ordered.slice(0, idx)];
}

export function applyAccountOrder<T extends { id: string; isNative?: boolean }>(
  items: readonly T[],
  customOrder?: readonly string[],
): T[] {
  if (!customOrder || customOrder.length === 0) return [...items];
  const rank = new Map<string, number>();
  customOrder.forEach((id, idx) => {
    if (!rank.has(id)) rank.set(id, idx);
  });
  const rankOf = (item: T): number | undefined =>
    rank.get(item.id) ?? (item.isNative ? (rank.get("native") ?? rank.get("__native__")) : undefined);
  return [...items].sort((a, b) => {
    const ra = rankOf(a);
    const rb = rankOf(b);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return 0;
  });
}

// --- Multi-dialect reset-time & usage-limit parsers (modeled on Orca) ---

const CODEX_TRY_AGAIN_AT =
  /\btry again at (?:([a-z]{3}) (\d{1,2})(?:st|nd|rd|th)?, (\d{4}) )?(\d{1,2}):(\d{2}) ([ap]m)\b/i;

export function parseCodexResetFromText(text: string, now: number, failureAt = now): number | undefined {
  const match = CODEX_TRY_AGAIN_AT.exec(text);
  if (!match) return undefined;
  const [, monthName, dayText, yearText, hourText, minuteText, meridiem] = match;
  const hour = Number(hourText);
  const minute = Number(minuteText);
  if (hour < 1 || hour > 12 || minute > 59) return undefined;
  const failureDate = new Date(failureAt);
  const month = monthName ? MONTHS.indexOf(monthName.toLowerCase()) : failureDate.getMonth();
  const day = dayText ? Number(dayText) : failureDate.getDate();
  const year = yearText ? Number(yearText) : failureDate.getFullYear();
  if (month < 0) return undefined;
  const localHour = (hour % 12) + (meridiem!.toLowerCase() === "pm" ? 12 : 0);
  const wall = Date.UTC(year, month, day, localHour, minute);
  const offsets = new Set([
    new Date(wall - DAY_MS).getTimezoneOffset(),
    new Date(wall + DAY_MS).getTimezoneOffset(),
  ]);
  let reset = Infinity;
  for (const offset of offsets) {
    const at = new Date(wall + offset * 60_000);
    if (
      at.getFullYear() !== year ||
      at.getMonth() !== month ||
      at.getDate() !== day ||
      at.getHours() !== localHour ||
      at.getMinutes() !== minute
    ) {
      continue;
    }
    const minuteEnd = at.getTime() + 60_000;
    if (minuteEnd > failureAt) reset = Math.min(reset, minuteEnd);
  }
  if (!Number.isFinite(reset) && !monthName) {
    // Next-day rollover for bare "try again at 1:05 AM" when failure was late at night
    const nextDay = new Date(failureAt + DAY_MS);
    nextDay.setHours(localHour, minute, 0, 0);
    if (nextDay.getTime() + 60_000 > now) return validFutureReset(nextDay.getTime() + 60_000, now);
  }
  return Number.isFinite(reset) ? validFutureReset(reset, now) : undefined;
}

const CLAUDE_LEGACY_LIMIT = /Claude AI usage limit reached\|(\d{9,11})\b/i;
const CLAUDE_HIT_LIMIT = /\bYou(?:'|\u2019)ve hit your ((?:[\w-]+ )*)limit\b/i;
const CLAUDE_POOLED_LIMIT = /all available accounts have exhausted a shared session or weekly usage limit/i;
const ISO_RESET_RE = /(?:earliest reset at|resets? at)\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z)/i;
const CLAUDE_RESET_RE =
  /\bresets (?:([A-Za-z]{3}) (\d{1,2})(?:, (\d{4}))?(?:,| at) )?(\d{1,2})(?::(\d{2}))? ?(am|pm)\b(?: \(([^)]+)\))?/i;

type WallClock = { year: number; month: number; day: number; hour: number; minute: number };

function zonedDate(format: Intl.DateTimeFormat, epoch: number): WallClock {
  const parts = format.formatToParts(epoch);
  const part = (type: string) => Number(parts.find((e) => e.type === type)?.value);
  return {
    year: part("year"),
    month: part("month") - 1,
    day: part("day"),
    hour: part("hour"),
    minute: part("minute"),
  };
}

function wallEpoch(clock: WallClock): number {
  return Date.UTC(clock.year, clock.month, clock.day, clock.hour, clock.minute);
}

function zonedMatches(format: Intl.DateTimeFormat, clock: WallClock): number[] {
  const wall = wallEpoch(clock);
  const offsetAt = (at: number) => wallEpoch(zonedDate(format, at)) - at;
  const before = offsetAt(wall - DAY_MS);
  const after = offsetAt(wall + DAY_MS);
  const matches: number[] = [];
  for (const offset of new Set([before, after])) {
    const at = wall - offset;
    const seen = zonedDate(format, at);
    if (
      seen.year === clock.year &&
      seen.month === clock.month &&
      seen.day === clock.day &&
      seen.hour === clock.hour &&
      seen.minute === clock.minute
    ) {
      matches.push(at);
    }
  }
  return matches.sort((a, b) => a - b);
}

export function parseClaudeResetFromText(text: string, now: number): number | undefined {
  const legacy = CLAUDE_LEGACY_LIMIT.exec(text)?.[1];
  if (legacy) return validFutureReset(Number(legacy) * 1000, now);
  const iso = ISO_RESET_RE.exec(text)?.[1];
  if (iso) return validFutureReset(Date.parse(iso), now);
  const match = CLAUDE_RESET_RE.exec(text);
  if (!match) return undefined;
  const [, monthName, dayText, yearText, hourText, minuteText, meridiem, zone] = match;
  const hour12 = Number(hourText);
  const minute = minuteText ? Number(minuteText) : 0;
  if (hour12 < 1 || hour12 > 12 || minute > 59 || /^[+-]/.test(zone ?? "")) return undefined;
  const hour = (hour12 % 12) + (meridiem?.toLowerCase() === "pm" ? 12 : 0);
  try {
    const format = new Intl.DateTimeFormat("en-US", {
      ...(zone ? { timeZone: zone } : {}),
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
    });
    const today = zonedDate(format, now);
    const clock: WallClock = {
      year: yearText ? Number(yearText) : today.year,
      month: monthName ? MONTHS.indexOf(monthName.toLowerCase()) : today.month,
      day: dayText ? Number(dayText) : today.day,
      hour,
      minute,
    };
    if (clock.month < 0) return undefined;
    const wall = wallEpoch(clock);
    const next = zonedMatches(format, clock).find((at) => at > now);
    if (next !== undefined || monthName) return validFutureReset(next, now);
    const tomorrow = new Date(wall + DAY_MS);
    const rolled = zonedMatches(format, {
      year: tomorrow.getUTCFullYear(),
      month: tomorrow.getUTCMonth(),
      day: tomorrow.getUTCDate(),
      hour,
      minute,
    }).find((at) => at > now);
    return validFutureReset(rolled, now);
  } catch {
    return undefined;
  }
}

const RELATIVE_RESET_RE =
  /\b(?:resets?|try again|retry)\s+in\s+(?:(\d+)\s*d(?:ays?)?\s*)?(?:(\d+)\s*h(?:ours?|r|rs)?\s*)?(?:(\d+)\s*m(?:in(?:ute)?s?)?\s*)?(?:(\d+(?:\.\d+)?)\s*s(?:ec(?:ond)?s?)?)?\b/i;

export function parseRelativeResetWaitMs(text: string): number | undefined {
  const match = RELATIVE_RESET_RE.exec(text);
  if (!match) return undefined;
  const [, d, h, m, s] = match;
  if (!d && !h && !m && !s) return undefined;
  const totalMs =
    (Number(d || 0) * 86_400 +
      Number(h || 0) * 3_600 +
      Number(m || 0) * 60 +
      Number(s || 0)) *
    1_000;
  return totalMs > 0 && Number.isFinite(totalMs) ? Math.round(totalMs) : undefined;
}

export function deriveModelDemandScope(
  agentKind: SubscriptionQuotaAgentKind,
  model?: string | null,
): UsageLimitScope {
  const norm = typeof model === "string" ? model.trim().toLowerCase() : "";
  if (agentKind === "claude") {
    if (!norm) return "all";
    if (/(?:^|[-/.\s])fable(?=$|[-\s\d[])/i.test(norm)) return "fableWeekly";
    return "ordinaryWeekly";
  }
  if (agentKind === "agy") {
    if (!norm) return "all";
    if (/claude|sonnet|opus|haiku|anthropic|gpt|chatgpt|openai|(?:^|[-_/:.\s])(?:3p|o1|o3|o4)(?:$|[-_/:.\s])/.test(norm)) {
      return "3p";
    }
    if (norm.includes("carbon")) return "gemini-carbon";
    if (norm.includes("argon")) return "gemini-argon";
    if (/gemini|gemma|neon|^tab_/.test(norm)) return "gemini";
    return "all";
  }
  return "all";
}

const AGY_QUOTA_PATTERNS =
  /(?:individual|third-party|weekly|workspace|5-hour)\s+(?:third-party\s+)?(?:usage\s+|quota\s+)?(?:quota|limit)\s+reached|exhausted your (?:quota|capacity) on this model|prepaid balance is insufficient|usage limit has been reached|ai credits balance is too low|resource_exhausted|quota[\s_-]*(?:exceeded|exhausted)|额度已用尽|配额已耗尽/i;

const AGY_PREDICTION_DENIED_PATTERNS =
  /cloudaicompanion\.companions\.generate(?:Chat|Code)|permission\s+['"]?cloudaicompanion|does not have permission to access .*cloudaicompanion/i;

const GENERIC_QUOTA_PATTERNS =
  /usage[_\s-]*limit[_\s-]*(?:exceeded|reached)|quota[_\s-]*(?:exceeded|exhausted)|insufficient[_\s-]*quota|out of credits|credits? exhausted|rate[_\s-]*limit[_\s-]*(?:exceeded|reached)|\bhttp\s*429\b|\bstatus[:\s]+429\b|too many requests.*(?:quota|limit|plan|billing)/i;

const SIGN_OUT_PATTERNS =
  /authentication[_\s-]*failed|unauthenticated|invalid[_\s-]*grant|refresh[_\s-]*token.*(?:expired|revoked|invalid)|login\s+(?:expired|required)|please\s+(?:sign|log)\s+in|not\s+logged\s+in|登录已失效|需要重新登录|未登录/i;

export function detectSignOutFailure(errorText?: string | null, errorCode?: string | null): boolean {
  const combined = `${errorCode ?? ""}\n${errorText ?? ""}`.trim();
  if (!combined) return false;
  return SIGN_OUT_PATTERNS.test(combined);
}

/**
 * Classifies whether a turn failure / error diagnostic is a subscription usage limit
 * (rather than a transient network error, tool failure, or user cancellation).
 */
export function detectUsageLimitFailure(input: {
  agentKind: AgentKind;
  errorText?: string | null | undefined;
  errorCode?: string | null | undefined;
  model?: string | null | undefined;
  now?: number | undefined;
}): DetectedUsageLimit | null {
  const qk = subscriptionQuotaKindForAgent(input.agentKind);
  if (!qk) return null;
  const now = input.now ?? Date.now();
  const code = (input.errorCode ?? "").trim();
  const text = (input.errorText ?? "").trim();
  const combined = `${code}\n${text}`.trim();
  if (!combined) return null;
  // Never confuse authentication failures with quota limits.
  if (SIGN_OUT_PATTERNS.test(combined) && !/usage[_\s-]*limit|quota/i.test(code)) {
    return null;
  }

  if (qk === "codex") {
    const isTyped =
      code === "usageLimitExceeded" ||
      code === "usage_limit_exceeded" ||
      /\busageLimitExceeded\b|\busage_limit_exceeded\b/i.test(combined);
    const isCodexWords =
      /you(?:'|\u2019)?ve hit your usage limit|usage limit (?:has been )?(?:reached|exceeded)|rate limit reached for|try again at (?:[a-z]{3} \d{1,2}(?:st|nd|rd|th)?, \d{4} )?\d{1,2}:\d{2} [ap]m/i.test(
        text,
      );
    if (!isTyped && !isCodexWords && !GENERIC_QUOTA_PATTERNS.test(combined)) {
      return null;
    }
    const resetsAt =
      parseCodexResetFromText(text, now) ??
      (ISO_RESET_RE.exec(text)?.[1] ? validFutureReset(Date.parse(ISO_RESET_RE.exec(text)![1]!), now) : undefined) ??
      (parseRelativeResetWaitMs(text) ? validFutureReset(now + parseRelativeResetWaitMs(text)!, now) : undefined);
    return {
      kind: "quota",
      scope: "all",
      ...(resetsAt !== undefined ? { resetsAt } : {}),
      detail: text || code,
    };
  }

  if (qk === "claude") {
    const isLegacy = CLAUDE_LEGACY_LIMIT.test(text);
    const isPooled = CLAUDE_POOLED_LIMIT.test(text);
    const hitMatch = CLAUDE_HIT_LIMIT.exec(text);
    const isTyped =
      code === "usage_limit_reached" ||
      /\busage_limit_reached\b/i.test(combined) ||
      (code === "rate_limit" && (Boolean(hitMatch) || isLegacy || isPooled));
    if (!isTyped && !isLegacy && !isPooled && !hitMatch && !GENERIC_QUOTA_PATTERNS.test(combined)) {
      return null;
    }
    let scope: UsageLimitScope = deriveModelDemandScope("claude", input.model);
    const meterWord = hitMatch?.[1]?.trim().toLowerCase() ?? "";
    if (meterWord === "session") scope = "5h";
    else if (meterWord === "weekly") scope = "7d";
    else if (meterWord === "fable") scope = "fableWeekly";
    else if (meterWord === "opus" || meterWord === "sonnet") scope = "ordinaryWeekly";

    const resetsAt =
      parseClaudeResetFromText(text, now) ??
      (parseRelativeResetWaitMs(text) ? validFutureReset(now + parseRelativeResetWaitMs(text)!, now) : undefined);
    return {
      kind: "quota",
      scope,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
      detail: text || code,
    };
  }

  if (qk === "agy") {
    const isPredictionDenied = AGY_PREDICTION_DENIED_PATTERNS.test(combined);
    const isQuota = code === "quota_exhausted" || AGY_QUOTA_PATTERNS.test(combined);
    if (!isQuota && !isPredictionDenied) {
      return null;
    }
    let scope: UsageLimitScope = deriveModelDemandScope("agy", input.model);
    if (/third-party/i.test(text) && scope === "all") {
      scope = "3p";
    }
    const waitMs = parseRelativeResetWaitMs(text);
    const iso = ISO_RESET_RE.exec(text)?.[1];
    const resetsAt =
      (waitMs !== undefined ? validFutureReset(now + waitMs, now) : undefined) ??
      (iso ? validFutureReset(Date.parse(iso), now) : undefined);
    return {
      kind: isPredictionDenied && !isQuota ? "prediction_denied" : "quota",
      scope,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
      detail: text || code,
    };
  }

  // `pi` | `opencode` | `hermes` | `openclaw`
  if (!GENERIC_QUOTA_PATTERNS.test(combined) && !CLAUDE_HIT_LIMIT.test(text) && !AGY_QUOTA_PATTERNS.test(text)) {
    return null;
  }
  const waitMs = parseRelativeResetWaitMs(text);
  const resetsAt =
    parseClaudeResetFromText(text, now) ??
    parseCodexResetFromText(text, now) ??
    (waitMs !== undefined ? validFutureReset(now + waitMs, now) : undefined);
  return {
    kind: "quota",
    scope: "all",
    ...(resetsAt !== undefined ? { resetsAt } : {}),
    detail: text || code,
  };
}

// --- Cooldown key encoding & demand matching ---

export function encodeCooldownKey(accountId: string, scope: UsageLimitScope = "all"): string {
  return scope === "all" ? accountId : `${accountId}#${scope}`;
}

export function decodeCooldownKey(rawKey: string): { accountId: string; scope: UsageLimitScope } {
  const hashIdx = rawKey.lastIndexOf("#");
  if (hashIdx <= 0) return { accountId: rawKey, scope: "all" };
  const accountId = rawKey.slice(0, hashIdx);
  const scope = rawKey.slice(hashIdx + 1) as UsageLimitScope;
  return { accountId, scope };
}

export function cooldownScopeBlocksDemand(
  recordedScope: UsageLimitScope,
  demandScope: UsageLimitScope,
): boolean {
  if (recordedScope === "all" || demandScope === "all") return true;
  if (recordedScope === demandScope) return true;
  // Claude 5h or 7d account-wide limit blocks both ordinary & fable models
  if (recordedScope === "5h" || recordedScope === "7d") return true;
  // Antigravity general `gemini` pool blocks carbon/argon sub-demands
  if (recordedScope === "gemini" && (demandScope === "gemini-carbon" || demandScope === "gemini-argon")) {
    return true;
  }
  return false;
}

export function accountCooldownUntil(
  cooldowns: Readonly<Record<string, number>> | undefined,
  accountId: string,
  demandScope: UsageLimitScope,
  now: number,
): number | undefined {
  if (!cooldowns) return undefined;
  let latest = 0;
  for (const [rawKey, until] of Object.entries(cooldowns)) {
    if (typeof until !== "number" || !Number.isFinite(until) || until <= now) continue;
    const { accountId: keyAccount, scope } = decodeCooldownKey(rawKey);
    if (keyAccount !== accountId) continue;
    if (cooldownScopeBlocksDemand(scope, demandScope) && until > latest) {
      latest = until;
    }
  }
  return latest > now ? latest : undefined;
}

export function standbyHasRoomForDemand(
  agentKind: SubscriptionQuotaAgentKind,
  standby: EvaluatedStandbyAccountQuota,
  model?: string | null,
): { verdict: "room" | "unknown" | "spent"; resetsAt?: number } {
  if (standby.status === "not_probed" || standby.status === "error") {
    return { verdict: "unknown" };
  }
  if (standby.status === "unavailable") {
    return { verdict: "unknown" };
  }
  if (agentKind === "agy" && standby.pools && standby.pools.length > 0 && model && model.trim()) {
    const { matched } = resolveAgyTargetPools(model, standby.pools);
    const known = matched.filter((p) => p.level !== "unknown");
    if (known.length > 0) {
      if (known.every((p) => p.level === "exhausted")) {
        const resets = known.map((p) => p.resetsAt).filter((r): r is number => typeof r === "number" && r > 0);
        return {
          verdict: "spent",
          ...(resets.length > 0 ? { resetsAt: Math.min(...resets) } : {}),
        };
      }
      return { verdict: "room" };
    }
  }
  if (standby.exhausted) {
    return {
      verdict: "spent",
      ...(typeof standby.resetsAt === "number" && standby.resetsAt > 0 ? { resetsAt: standby.resetsAt } : {}),
    };
  }
  if (standby.level === "ok" || standby.level === "low") {
    return { verdict: "room" };
  }
  return { verdict: "unknown" };
}

function defaultPersistedState(): SubscriptionAutoSwitchPersistedState {
  return {
    version: 1,
    enabled: false,
    autoContinue: true,
    pausedAccounts: {},
    accountOrder: {},
    accountCooldowns: {},
    fallbackCooldowns: {},
    switchFloors: {},
    handledCuts: {},
  };
}

function sanitizePersistedState(raw: unknown): SubscriptionAutoSwitchPersistedState {
  const base = defaultPersistedState();
  if (!isObject(raw)) return base;
  if (typeof raw.enabled === "boolean") base.enabled = raw.enabled;
  if (typeof raw.autoContinue === "boolean") base.autoContinue = raw.autoContinue;

  for (const kind of SUBSCRIPTION_QUOTA_AGENTS) {
    if (isObject(raw.pausedAccounts) && Array.isArray(raw.pausedAccounts[kind])) {
      base.pausedAccounts[kind] = [
        ...new Set(
          (raw.pausedAccounts[kind] as unknown[])
            .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
            .map((v) => v.trim()),
        ),
      ];
    }
    if (isObject(raw.accountOrder) && Array.isArray(raw.accountOrder[kind])) {
      base.accountOrder[kind] = [
        ...new Set(
          (raw.accountOrder[kind] as unknown[])
            .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
            .map((v) => v.trim()),
        ),
      ];
    }
    if (isObject(raw.accountCooldowns) && isObject(raw.accountCooldowns[kind])) {
      const map: Record<string, number> = {};
      for (const [k, v] of Object.entries(raw.accountCooldowns[kind] as Obj)) {
        if (typeof v === "number" && Number.isFinite(v) && v > 0) map[k] = v;
      }
      if (Object.keys(map).length > 0) base.accountCooldowns[kind] = map;
    }
    if (isObject(raw.fallbackCooldowns) && isObject(raw.fallbackCooldowns[kind])) {
      const map: Record<string, number> = {};
      for (const [k, v] of Object.entries(raw.fallbackCooldowns[kind] as Obj)) {
        if (typeof v === "number" && Number.isFinite(v) && v > 0) map[k] = v;
      }
      if (Object.keys(map).length > 0) base.fallbackCooldowns[kind] = map;
    }
    if (isObject(raw.switchFloors)) {
      const floor = raw.switchFloors[kind];
      if (typeof floor === "number" && Number.isFinite(floor) && floor > 0) {
        base.switchFloors[kind] = floor;
      }
    }
    if (isObject(raw.handledCuts) && Array.isArray(raw.handledCuts[kind])) {
      base.handledCuts[kind] = (raw.handledCuts[kind] as unknown[])
        .filter((v): v is string => typeof v === "string" && v.length > 0)
        .slice(-MAX_HANDLED_CUTS_PER_AGENT);
    }
  }
  return base;
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const temp = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    await rename(temp, filePath);
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}

export type AutoSwitchCandidateInfo = {
  id: string;
  label: string;
  active: boolean;
  isNative?: boolean;
  needsSignIn?: boolean;
  upstreamProvider?: string;
  sameUpstream?: boolean;
  /** For AGY: `"oauth-personal"` shares `brain/` session history; `"oauth-business"` is isolated per account. */
  authMethod?: string;
};

export interface SubscriptionAutoSwitchDeps {
  stateDir: string;
  now?: () => number;
  /** Lists all known subscription accounts (active + standby) for `agentKind` in their saved roster order. */
  listCandidates: (agentKind: SubscriptionQuotaAgentKind) => Promise<AutoSwitchCandidateInfo[]>;
  /** Probes live + standby subscription quotas for `agentKind` (`includeStandby: true`). */
  queryAgentQuota: (agentKind: SubscriptionQuotaAgentKind) => Promise<RawSubscriptionQuotaResultItem | null>;
  /** Returns true if any non-foreman session on `agentKind` (excluding `excludeRuntimeId`) is currently running or awaiting local approval. */
  isAgentBusy?: (agentKind: SubscriptionQuotaAgentKind, excludeRuntimeId?: string) => boolean;
  /** Atomically switches `agentKind` to `targetAccountId`. */
  performSwitch: (
    agentKind: SubscriptionQuotaAgentKind,
    targetAccountId: string,
  ) => Promise<{ ok: boolean; accountId?: string; accountLabel?: string; error?: string }>;
  /** Optional hook to resume and continue an interrupted session after switching accounts. */
  continueSession?: (input: {
    runtimeId: string;
    sessionId?: string | null | undefined;
    agentKind: AgentKind;
    toAccountId: string;
    toAccountLabel: string;
  }) => Promise<boolean>;
  /** Optional callback fired whenever auto-switch settings/cooldowns or active account change. */
  onStateChanged?: (state: SubscriptionAutoSwitchPublicState) => void;
  log?: (line: string) => void;
}

export function skipReasonNoticeText(
  agentLabel: string,
  reason: AutomaticSwitchSkipReason,
  resetsAt?: number,
): string | undefined {
  const resetSuffix =
    typeof resetsAt === "number" && Number.isFinite(resetsAt) && resetsAt > 0
      ? `（最早预计 ${new Date(resetsAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} 重置）`
      : "";
  switch (reason) {
    case "all-cooling-down":
      return `${agentLabel} 已达订阅用量上限，其余备用账号均已耗尽或在冷却中${resetSuffix}`;
    case "all-paused":
      return `${agentLabel} 已达订阅用量上限，其余备用账号均已暂停自动切号`;
    case "not-signed-in":
      return `${agentLabel} 已达订阅用量上限，备用账号需重新登录后才能切换`;
    case "history-cannot-move":
      return `${agentLabel} 当前会话绑定独立企业工作区历史，无法跨隔离账号迁移已有上下文`;
    case "agent-busy-deferred":
      return `${agentLabel} 已达订阅用量上限，待同引擎其他运行中会话结束后自动切换备用账号`;
    default:
      return undefined;
  }
}

const AGENT_LABELS: Record<SubscriptionQuotaAgentKind, string> = {
  codex: "Codex",
  claude: "Claude Code",
  agy: "Antigravity",
  pi: "Pi",
  opencode: "OpenCode",
  hermes: "Hermes",
  openclaw: "OpenClaw",
};

export class SubscriptionAutoSwitchController {
  readonly #filePath: string;
  readonly #deps: SubscriptionAutoSwitchDeps;
  readonly #now: () => number;
  #state: SubscriptionAutoSwitchPersistedState | null = null;
  #ioQueue: Promise<unknown> = Promise.resolve();
  readonly #agentLocks = new Map<SubscriptionQuotaAgentKind, Promise<unknown>>();
  readonly #deferredCuts = new Map<SubscriptionQuotaAgentKind, RuntimeUsageLimitCutInput>();
  readonly #signedOutMarks = new Map<string, number>();
  readonly #sessionHops = new Map<string, { rootCutKey: string; fromAccountId: string; toAccountId: string; hops: number }>();

  constructor(deps: SubscriptionAutoSwitchDeps) {
    this.#deps = deps;
    this.#filePath = join(deps.stateDir, "subscription-auto-switch.json");
    this.#now = deps.now ?? Date.now;
  }

  #serializeIo<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#ioQueue.then(work, work);
    this.#ioQueue = next.catch(() => {});
    return next;
  }

  #serializeAgent<T>(kind: SubscriptionQuotaAgentKind, work: () => Promise<T>): Promise<T> {
    const prev = this.#agentLocks.get(kind) ?? Promise.resolve();
    const next = prev.then(work, work);
    this.#agentLocks.set(
      kind,
      next.catch(() => {}),
    );
    return next;
  }

  async #ensureLoaded(): Promise<SubscriptionAutoSwitchPersistedState> {
    if (this.#state) return this.#state;
    try {
      const raw = await readFile(this.#filePath, "utf8");
      this.#state = sanitizePersistedState(JSON.parse(raw));
    } catch (err) {
      if (!isObject(err) || err.code !== "ENOENT") {
        this.#deps.log?.(`读取自动切号配置失败，使用默认值: ${err instanceof Error ? err.message : String(err)}`);
      }
      this.#state = defaultPersistedState();
    }
    return this.#state;
  }

  async #persist(): Promise<void> {
    if (!this.#state) return;
    const snapshot = structuredClone(this.#state);
    await atomicWriteJson(this.#filePath, snapshot);
    this.#deps.onStateChanged?.(this.#toPublicState(snapshot, this.#now()));
  }

  #pruneExpiredCooldowns(state: SubscriptionAutoSwitchPersistedState, now: number): boolean {
    let changed = false;
    for (const kind of SUBSCRIPTION_QUOTA_AGENTS) {
      const cd = state.accountCooldowns[kind];
      if (cd) {
        for (const [k, until] of Object.entries(cd)) {
          if (until <= now) {
            delete cd[k];
            changed = true;
          }
        }
        if (Object.keys(cd).length === 0) delete state.accountCooldowns[kind];
      }
      const fb = state.fallbackCooldowns[kind];
      if (fb) {
        for (const [k, until] of Object.entries(fb)) {
          if (until <= now) {
            delete fb[k];
            changed = true;
          }
        }
        if (Object.keys(fb).length === 0) delete state.fallbackCooldowns[kind];
      }
    }
    return changed;
  }

  #toPublicState(state: SubscriptionAutoSwitchPersistedState, now: number): SubscriptionAutoSwitchPublicState {
    const agents = {} as Record<SubscriptionQuotaAgentKind, SubscriptionAutoSwitchPublicAgentState>;
    for (const kind of SUBSCRIPTION_QUOTA_AGENTS) {
      const activeCooldowns: Record<string, number> = {};
      for (const [k, until] of Object.entries(state.accountCooldowns[kind] ?? {})) {
        if (until > now) activeCooldowns[k] = until;
      }
      agents[kind] = {
        agentKind: kind,
        pausedAccountIds: [...(state.pausedAccounts[kind] ?? [])],
        accountOrder: [...(state.accountOrder[kind] ?? [])],
        cooldowns: activeCooldowns,
        switchFloor: state.switchFloors[kind] ?? 0,
      };
    }
    return {
      enabled: state.enabled,
      autoContinue: state.autoContinue,
      agents,
    };
  }

  async getState(): Promise<SubscriptionAutoSwitchPublicState> {
    return this.#serializeIo(async () => {
      const state = await this.#ensureLoaded();
      const now = this.#now();
      this.#pruneExpiredCooldowns(state, now);
      return this.#toPublicState(state, now);
    });
  }

  async isEnabled(): Promise<boolean> {
    const state = await this.getState();
    return state.enabled;
  }

  /**
   * Records that the user manually selected an account on `agentKind` (Orca `#57992`):
   * sets `switchFloors[kind] = now`, clears any pending deferred switch, and resets onward hop tracking.
   */
  async noteManualAccountSelection(agentKind: AgentKind | SubscriptionQuotaAgentKind): Promise<void> {
    const qk = isSubscriptionQuotaAgentKind(agentKind)
      ? agentKind
      : subscriptionQuotaKindForAgent(agentKind);
    if (!qk) return;
    this.#deferredCuts.delete(qk);
    await this.#serializeIo(async () => {
      const state = await this.#ensureLoaded();
      state.switchFloors[qk] = this.#now();
      await this.#persist();
    });
  }

  /** Marks an account as freshly signed-in so prior sign-out holds clear immediately (Orca `#59877`). */
  noteAccountSignedIn(agentKind: SubscriptionQuotaAgentKind, accountId: string): void {
    this.#signedOutMarks.delete(`${agentKind}:${accountId}`);
  }

  /** Drops the in-memory state cache so the next read reloads fresh persisted state from disk. */
  invalidateCache(): void {
    this.#state = null;
  }

  async updateSettings(patch: SubscriptionAutoSwitchUpdatePatch): Promise<SubscriptionAutoSwitchPublicState> {
    return this.#serializeIo(async () => {
      const state = await this.#ensureLoaded();
      const now = this.#now();
      this.#pruneExpiredCooldowns(state, now);

      if (typeof patch.enabled === "boolean") {
        const wasEnabled = state.enabled;
        state.enabled = patch.enabled;
        if (wasEnabled && !patch.enabled) {
          // Turning auto-switch off dismisses all cuts that occurred up to `now` across all agents.
          for (const kind of SUBSCRIPTION_QUOTA_AGENTS) {
            state.switchFloors[kind] = now;
            this.#deferredCuts.delete(kind);
          }
        }
      }
      if (typeof patch.autoContinue === "boolean") {
        state.autoContinue = patch.autoContinue;
      }

      const kind = patch.agentKind;
      if (kind && isSubscriptionQuotaAgentKind(kind)) {
        const paused = new Set(state.pausedAccounts[kind] ?? []);
        if (patch.pauseAccountId?.trim()) paused.add(patch.pauseAccountId.trim());
        if (patch.resumeAccountId?.trim()) paused.delete(patch.resumeAccountId.trim());
        if (Array.isArray(patch.setPausedAccountIds)) {
          paused.clear();
          for (const id of patch.setPausedAccountIds) {
            if (typeof id === "string" && id.trim()) paused.add(id.trim());
          }
        }
        if (paused.size > 0) state.pausedAccounts[kind] = [...paused];
        else delete state.pausedAccounts[kind];

        if (Array.isArray(patch.accountOrder)) {
          const clean = [
            ...new Set(patch.accountOrder.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim())),
          ];
          if (clean.length > 0) state.accountOrder[kind] = clean;
          else delete state.accountOrder[kind];
        }

        if (patch.moveAccountOrder && patch.moveAccountOrder.accountId.trim()) {
          const targetId = patch.moveAccountOrder.accountId.trim();
          const baseOrder =
            state.accountOrder[kind] && state.accountOrder[kind]!.length > 0
              ? [...state.accountOrder[kind]!]
              : [...(patch.moveAccountOrder.currentIds ?? [])];
          for (const id of patch.moveAccountOrder.currentIds ?? []) {
            if (id && !baseOrder.includes(id)) baseOrder.push(id);
          }
          const idx = baseOrder.indexOf(targetId);
          if (idx >= 0) {
            const nextIdx = Math.max(0, Math.min(baseOrder.length - 1, idx + patch.moveAccountOrder.delta));
            if (nextIdx !== idx) {
              baseOrder.splice(idx, 1);
              baseOrder.splice(nextIdx, 0, targetId);
              state.accountOrder[kind] = baseOrder;
            }
          }
        }

        if (patch.clearCooldowns === true) {
          delete state.accountCooldowns[kind];
          delete state.fallbackCooldowns[kind];
        }
      } else if (patch.clearCooldowns === true) {
        state.accountCooldowns = {};
        state.fallbackCooldowns = {};
      }

      await this.#persist();
      return this.#toPublicState(state, now);
    });
  }

  #recordCooldownInState(
    state: SubscriptionAutoSwitchPersistedState,
    kind: SubscriptionQuotaAgentKind,
    accountId: string,
    scope: UsageLimitScope,
    explicitResetsAt: number | undefined,
    now: number,
  ): number {
    const key = encodeCooldownKey(accountId, scope);
    const until =
      explicitResetsAt !== undefined && explicitResetsAt > now
        ? explicitResetsAt
        : now + DEFAULT_FALLBACK_COOLDOWN_MS;
    const cd = (state.accountCooldowns[kind] ??= {});
    cd[key] = Math.max(cd[key] ?? 0, until);
    if (explicitResetsAt === undefined) {
      const fb = (state.fallbackCooldowns[kind] ??= {});
      fb[key] = cd[key]!;
    }
    return cd[key]!;
  }

  /**
   * Clears fallback (guessed) cooldowns on accounts whose fresh quota probe now confirms available room
   * (Orca `#70036`: `clear recovered fallback cooldowns`).
   */
  #reconcileQuotaReadingsWithCooldowns(
    state: SubscriptionAutoSwitchPersistedState,
    kind: SubscriptionQuotaAgentKind,
    evaluated: EvaluatedAgentQuota | null,
    demandModel: string | null | undefined,
    demandScope: UsageLimitScope,
    now: number,
  ): void {
    if (!evaluated) return;
    const fb = state.fallbackCooldowns[kind];
    const cd = state.accountCooldowns[kind];

    const clearFallbackIfRecovered = (accountId: string) => {
      if (!fb || !cd) return;
      for (const [k, guessedUntil] of Object.entries(fb)) {
        const parsed = decodeCooldownKey(k);
        if (parsed.accountId !== accountId) continue;
        if (cd[k] === guessedUntil) {
          delete cd[k];
        }
        delete fb[k];
      }
    };

    for (const standby of evaluated.standbyAccounts ?? []) {
      const check = standbyHasRoomForDemand(kind, standby, demandModel);
      if (check.verdict === "room") {
        clearFallbackIfRecovered(standby.accountId);
      } else if (check.verdict === "spent") {
        this.#recordCooldownInState(state, kind, standby.accountId, demandScope, check.resetsAt, now);
      }
    }
  }

  /**
   * Proactive pre-dispatch hook for Orbis Bot `dispatch_worker`:
   * When `enabled === true` and the currently selected subscription account (or requested AGY model pool)
   * is confirmed at 0% (`exhausted`), automatically switches to the best eligible standby account
   * BEFORE creating a Git worktree or launching the worker.
   */
  async ensureQuotaBeforeDispatch(input: {
    agentKind: AgentKind;
    requestedModel?: string | null;
    currentEvaluation?: EvaluatedAgentQuota | null;
  }): Promise<SubscriptionAutoSwitchOutcome | null> {
    const qk = subscriptionQuotaKindForAgent(input.agentKind);
    if (!qk) return null;

    return this.#serializeAgent(qk, async () => {
      const state = await this.#serializeIo(async () => {
        const s = await this.#ensureLoaded();
        this.#pruneExpiredCooldowns(s, this.#now());
        return structuredClone(s);
      });
      if (!state.enabled) return null;

      if (this.#deps.isAgentBusy?.(qk)) {
        const notice = skipReasonNoticeText(AGENT_LABELS[qk], "agent-busy-deferred");
        return {
          switched: false,
          agentKind: qk,
          reason: "agent-busy-deferred",
          ...(notice !== undefined ? { notice } : {}),
        };
      }

      const now = this.#now();
      const rawQuota = await this.#deps.queryAgentQuota(qk).catch(() => null);
      const evaluated = rawQuota
        ? evaluateAgentQuota(rawQuota, now)
        : (input.currentEvaluation ?? null);
      const candidates = await this.#deps.listCandidates(qk).catch(() => []);
      const activeCandidate =
        candidates.find((c) => c.active) ??
        (evaluated?.activeAccountId
          ? { id: evaluated.activeAccountId, label: evaluated.activeAccountLabel ?? evaluated.activeAccountId, active: true }
          : undefined);

      const demandScope = deriveModelDemandScope(qk, input.requestedModel);

      // Record cooldown on the exhausted active account
      await this.#serializeIo(async () => {
        const liveState = await this.#ensureLoaded();
        if (activeCandidate) {
          let activeResetsAt: number | undefined;
          if (qk === "agy" && evaluated?.pools && input.requestedModel) {
            const { matched } = resolveAgyTargetPools(input.requestedModel, evaluated.pools);
            const resets = matched
              .filter((p) => p.level === "exhausted" && typeof p.resetsAt === "number")
              .map((p) => p.resetsAt!);
            if (resets.length > 0) activeResetsAt = Math.min(...resets);
          }
          activeResetsAt ??=
            typeof evaluated?.resetsAt === "number" && evaluated.resetsAt > now
              ? evaluated.resetsAt
              : undefined;
          this.#recordCooldownInState(liveState, qk, activeCandidate.id, demandScope, activeResetsAt, now);
        }
        this.#reconcileQuotaReadingsWithCooldowns(liveState, qk, evaluated, input.requestedModel, demandScope, now);
        await this.#persist();
      });

      return this.#pickAndCommitNextAccount({
        qk,
        activeCandidate,
        candidates,
        evaluated,
        requestedModel: input.requestedModel,
        demandScope,
        requireSharedHistory: false,
        hop: 1,
      });
    });
  }

  /**
   * Reactive runtime usage-limit handler:
   * Invoked when a live session or Bot worker turn fails due to a subscription usage limit
   * (or fails with sign-out immediately after an automatic switch onward hop).
   */
  async handleRuntimeUsageLimit(
    cut: RuntimeUsageLimitCutInput,
  ): Promise<SubscriptionAutoSwitchOutcome | null> {
    const qk = subscriptionQuotaKindForAgent(cut.agentKind);
    if (!qk) return null;

    const now = this.#now();
    const isOnwardSignOut = cut.onwardCause === "signed-out" && Boolean(cut.onwardFromAccountId);
    const detected = isOnwardSignOut
      ? { kind: "quota" as const, scope: deriveModelDemandScope(qk, cut.model), detail: cut.errorText ?? "signed-out" }
      : detectUsageLimitFailure({
          agentKind: cut.agentKind,
          errorText: cut.errorText,
          errorCode: cut.errorCode,
          model: cut.model,
          now,
        });

    // Check if this failure was an immediate sign-out on a session we just auto-switched!
    const sessionKey = cut.sessionId || cut.runtimeId;
    const priorHop = this.#sessionHops.get(sessionKey);
    if (!detected) {
      if (priorHop && detectSignOutFailure(cut.errorText, cut.errorCode)) {
        this.#signedOutMarks.set(`${qk}:${priorHop.toAccountId}`, now);
        if (priorHop.hops < MAX_ONWARD_SWITCH_HOPS) {
          return this.handleRuntimeUsageLimit({
            ...cut,
            onwardFromAccountId: priorHop.toAccountId,
            onwardCause: "signed-out",
          });
        }
      }
      return null;
    }

    return this.#serializeAgent(qk, async () => {
      const turnEndedAt = cut.turnEndedAt ?? now;
      const cutIdentity = `${sessionKey}:${cut.turnId}`;
      const hopNumber = priorHop && (isOnwardSignOut || priorHop.rootCutKey !== cutIdentity) ? priorHop.hops + 1 : 1;
      const handledKey = hopNumber > 1 ? `${cutIdentity}@hop${hopNumber}` : cutIdentity;

      const precheck = await this.#serializeIo(async () => {
        const state = await this.#ensureLoaded();
        this.#pruneExpiredCooldowns(state, now);
        if (!state.enabled) return { blocked: "disabled" as const, autoContinue: state.autoContinue };
        const floor = state.switchFloors[qk] ?? 0;
        if (turnEndedAt <= floor) {
          return { blocked: "superseded-by-manual-choice" as const, autoContinue: state.autoContinue };
        }
        const handled = new Set(state.handledCuts[qk] ?? []);
        if (handled.has(handledKey)) {
          return { blocked: "already-handled" as const, autoContinue: state.autoContinue };
        }
        return { blocked: null, autoContinue: state.autoContinue };
      });

      if (precheck.blocked) {
        return { switched: false, agentKind: qk, reason: precheck.blocked };
      }

      const candidates = await this.#deps.listCandidates(qk).catch(() => []);
      const activeCandidate = candidates.find((c) => c.active);

      // Always record proven source cooldown even if another session is currently busy!
      await this.#serializeIo(async () => {
        const state = await this.#ensureLoaded();
        if (activeCandidate && !isOnwardSignOut) {
          this.#recordCooldownInState(state, qk, activeCandidate.id, detected.scope, detected.resetsAt, now);
        }
        await this.#persist();
      });

      // Defer switching if another sibling session on this agent is mid-turn (Orca `#61080`).
      if (this.#deps.isAgentBusy?.(qk, cut.runtimeId)) {
        this.#deferredCuts.set(qk, { ...cut, turnEndedAt });
        const notice = skipReasonNoticeText(AGENT_LABELS[qk], "agent-busy-deferred");
        return {
          switched: false,
          agentKind: qk,
          reason: "agent-busy-deferred",
          ...(notice !== undefined ? { notice } : {}),
        };
      }

      if (hopNumber > MAX_ONWARD_SWITCH_HOPS) {
        return {
          switched: false,
          agentKind: qk,
          reason: "no-other-account",
        };
      }

      const rawQuota = await this.#deps.queryAgentQuota(qk).catch(() => null);
      const evaluated = rawQuota ? evaluateAgentQuota(rawQuota, now) : null;

      await this.#serializeIo(async () => {
        const state = await this.#ensureLoaded();
        this.#reconcileQuotaReadingsWithCooldowns(state, qk, evaluated, cut.model, detected.scope, now);
        const list = [...(state.handledCuts[qk] ?? []), handledKey].slice(-MAX_HANDLED_CUTS_PER_AGENT);
        state.handledCuts[qk] = list;
        await this.#persist();
      });

      const requireSharedHistory = precheck.autoContinue && Boolean(cut.sessionId);
      const outcome = await this.#pickAndCommitNextAccount({
        qk,
        activeCandidate,
        candidates,
        evaluated,
        requestedModel: cut.model,
        demandScope: detected.scope,
        requireSharedHistory,
        hop: hopNumber,
      });

      if (outcome.switched) {
        this.#deferredCuts.delete(qk);
        this.#sessionHops.set(sessionKey, {
          rootCutKey: cutIdentity,
          fromAccountId: outcome.fromAccountId ?? "",
          toAccountId: outcome.toAccountId,
          hops: hopNumber,
        });
        let continued = false;
        if (precheck.autoContinue && this.#deps.continueSession) {
          continued = await this.#deps
            .continueSession({
              runtimeId: cut.runtimeId,
              sessionId: cut.sessionId,
              agentKind: cut.agentKind,
              toAccountId: outcome.toAccountId,
              toAccountLabel: outcome.toAccountLabel,
            })
            .catch((err) => {
              this.#deps.log?.(
                `自动切号后续接会话失败 (${cut.runtimeId}): ${err instanceof Error ? err.message : String(err)}`,
              );
              return false;
            });
        }
        return {
          ...outcome,
          continued,
          notice: continued
            ? `${AGENT_LABELS[qk]} 额度已达上限，已自动切换至 ${outcome.toAccountLabel} 并继续任务`
            : `${AGENT_LABELS[qk]} 额度已达上限，已自动切换至备用订阅账号 ${outcome.toAccountLabel}`,
        };
      }

      return outcome;
    });
  }

  /** Clears hop tracking for a session once a turn completes normally on the switched account. */
  noteSessionTurnSucceeded(sessionKey: string): void {
    this.#sessionHops.delete(sessionKey);
  }

  /** Drains any deferred usage-limit switch for `agentKind` once sibling sessions become idle. */
  async drainDeferredIfIdle(agentKind: AgentKind | SubscriptionQuotaAgentKind): Promise<SubscriptionAutoSwitchOutcome | null> {
    const qk = isSubscriptionQuotaAgentKind(agentKind)
      ? agentKind
      : subscriptionQuotaKindForAgent(agentKind);
    if (!qk) return null;
    const deferred = this.#deferredCuts.get(qk);
    if (!deferred) return null;
    if (this.#deps.isAgentBusy?.(qk)) return null;
    this.#deferredCuts.delete(qk);
    return this.handleRuntimeUsageLimit(deferred);
  }

  async #pickAndCommitNextAccount(input: {
    qk: SubscriptionQuotaAgentKind;
    activeCandidate: AutoSwitchCandidateInfo | undefined;
    candidates: readonly AutoSwitchCandidateInfo[];
    evaluated: EvaluatedAgentQuota | null;
    requestedModel: string | null | undefined;
    demandScope: UsageLimitScope;
    requireSharedHistory: boolean;
    hop: number;
  }): Promise<SubscriptionAutoSwitchOutcome> {
    const { qk, activeCandidate, candidates, evaluated, requestedModel, demandScope, requireSharedHistory, hop } = input;
    const now = this.#now();
    const state = await this.#serializeIo(async () => structuredClone(await this.#ensureLoaded()));

    const orderedAfter = accountsAfterInOrder(
      candidates,
      activeCandidate?.id ?? null,
      state.accountOrder[qk],
    );

    if (orderedAfter.length === 0) {
      return { switched: false, agentKind: qk, reason: "no-other-account" };
    }

    const paused = new Set(state.pausedAccounts[qk] ?? []);
    const cooldowns = state.accountCooldowns[qk];
    const standbyById = new Map<string, EvaluatedStandbyAccountQuota>();
    for (const s of evaluated?.standbyAccounts ?? []) {
      standbyById.set(s.accountId, s);
    }

    const flags = {
      paused: false,
      coolingDown: false,
      notSignedIn: false,
      historyBlocked: false,
    };
    let earliestResetAt: number | undefined;
    const noteReset = (r?: number) => {
      if (typeof r === "number" && Number.isFinite(r) && r > now) {
        earliestResetAt = earliestResetAt === undefined ? r : Math.min(earliestResetAt, r);
      }
    };

    const tierRoomSameUpstream: AutoSwitchCandidateInfo[] = [];
    const tierRoomCrossUpstream: AutoSwitchCandidateInfo[] = [];
    const tierUnknownSameUpstream: AutoSwitchCandidateInfo[] = [];
    const tierUnknownCrossUpstream: AutoSwitchCandidateInfo[] = [];

    for (const candidate of orderedAfter) {
      if (candidate.active) continue;
      if (
        paused.has(candidate.id) ||
        (candidate.isNative && (paused.has("native") || paused.has("__native__")))
      ) {
        flags.paused = true;
        continue;
      }
      if (candidate.needsSignIn || this.#signedOutMarks.has(`${qk}:${candidate.id}`)) {
        flags.notSignedIn = true;
        continue;
      }
      // Antigravity enterprise profiles isolate their `brain/` session directory per account;
      // personal Google accounts share `orbis:agy:default` seamlessly.
      if (
        qk === "agy" &&
        requireSharedHistory &&
        activeCandidate &&
        (activeCandidate.authMethod === "oauth-business" || candidate.authMethod === "oauth-business") &&
        activeCandidate.id !== candidate.id
      ) {
        flags.historyBlocked = true;
        continue;
      }

      const cdUntil = accountCooldownUntil(cooldowns, candidate.id, demandScope, now);
      if (cdUntil !== undefined) {
        flags.coolingDown = true;
        noteReset(cdUntil);
        continue;
      }

      const standbyQuota = standbyById.get(candidate.id);
      const sameUp = candidate.sameUpstream !== false && standbyQuota?.sameUpstream !== false;
      if (standbyQuota) {
        if (standbyQuota.status === "unavailable" && /重新登录|失效/.test(standbyQuota.error ?? "")) {
          flags.notSignedIn = true;
          continue;
        }
        const roomCheck = standbyHasRoomForDemand(qk, standbyQuota, requestedModel);
        if (roomCheck.verdict === "spent") {
          flags.coolingDown = true;
          noteReset(roomCheck.resetsAt);
          continue;
        }
        if (roomCheck.verdict === "room") {
          if (sameUp) tierRoomSameUpstream.push(candidate);
          else tierRoomCrossUpstream.push(candidate);
          continue;
        }
      }

      if (sameUp) tierUnknownSameUpstream.push(candidate);
      else tierUnknownCrossUpstream.push(candidate);
    }

    // Two-tier selection matching Orca `#69729`:
    // Never switch to a known-spent account or an unknown one over one confirmed to have room;
    // within each tier, prefer same-upstream accounts over cross-upstream slots.
    const prioritized = [
      ...tierRoomSameUpstream,
      ...tierRoomCrossUpstream,
      ...tierUnknownSameUpstream,
      ...tierUnknownCrossUpstream,
    ];

    for (const chosen of prioritized) {
      const res: { ok: boolean; accountId?: string; accountLabel?: string; error?: string } =
        await this.#deps.performSwitch(qk, chosen.id).catch((err) => ({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        }));
      if (res.ok) {
        const toLabel = res.accountLabel || chosen.label || chosen.id;
        const toId = res.accountId || chosen.id;
        this.#deps.log?.(
          `[auto-switch] ${AGENT_LABELS[qk]} 自动切号成功: ${activeCandidate?.label ?? "当前账号"} -> ${toLabel} (${toId})`,
        );
        return {
          switched: true,
          agentKind: qk,
          ...(activeCandidate ? { fromAccountId: activeCandidate.id, fromAccountLabel: activeCandidate.label } : {}),
          toAccountId: toId,
          toAccountLabel: toLabel,
          hop,
          continued: false,
          notice: `${AGENT_LABELS[qk]} 额度已达上限，已自动切换至备用订阅账号 ${toLabel}`,
        };
      }
      // If switching to this candidate failed due to missing/expired credentials, mark & try next candidate!
      if (detectSignOutFailure(res.error)) {
        this.#signedOutMarks.set(`${qk}:${chosen.id}`, now);
        flags.notSignedIn = true;
        continue;
      }
      this.#deps.log?.(`[auto-switch] 切换到 ${chosen.label} 失败: ${res.error ?? "未知错误"}`);
    }

    const reason: AutomaticSwitchSkipReason = flags.historyBlocked
      ? "history-cannot-move"
      : flags.coolingDown
        ? "all-cooling-down"
        : flags.paused
          ? "all-paused"
          : flags.notSignedIn
            ? "not-signed-in"
            : prioritized.length > 0
              ? "switch-failed"
              : "no-other-account";

    // Also include active account's known reset in `earliestResetAt` when reporting all-cooling-down
    if (reason === "all-cooling-down" && activeCandidate) {
      const activeCd = accountCooldownUntil(state.accountCooldowns[qk], activeCandidate.id, demandScope, now);
      noteReset(activeCd);
    }

    const notice = skipReasonNoticeText(AGENT_LABELS[qk], reason, earliestResetAt);
    return {
      switched: false,
      agentKind: qk,
      reason,
      ...(earliestResetAt !== undefined ? { resetsAt: earliestResetAt } : {}),
      ...(notice !== undefined ? { notice } : {}),
    };
  }
}

/** Helper to turn a `RawStandbyAccountQuotaItem` list into `EvaluatedStandbyAccountQuota` items. */
export function evaluateStandbyList(
  items: readonly RawStandbyAccountQuotaItem[],
): EvaluatedStandbyAccountQuota[] {
  return items.map(evaluateStandbyAccountQuota);
}
